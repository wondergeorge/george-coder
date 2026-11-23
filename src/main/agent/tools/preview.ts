import { existsSync, statSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { PathError, resolveInWorkspace } from '../../workspace'
import { ToolError, optionalBooleanArg, optionalNumberArg, stringArg, type ToolDef } from './types'

const LOAD_TIMEOUT_MS = 20_000
const MAX_CONSOLE_ENTRIES = 25
const MAX_CONSOLE_ENTRY_CHARS = 400
const OUTPUT_WIDTH = 1280
const MAX_FULL_PAGE_HEIGHT = 3000
const PREVIEW_PARTITION = 'preview'

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0'])

function isLocalHost(hostname: string): boolean {
  return LOCAL_HOSTS.has(hostname) || hostname.endsWith('.localhost')
}

/**
 * Decide what screenshot_page may open: pages served from this computer and
 * files inside the project. Anything else is refused, so the tool cannot be
 * used to send project data to an outside server.
 */
export function resolvePreviewTarget(workspace: string, target: string): string {
  const raw = target.trim()
  if (!raw) throw new ToolError('The url is empty. Give a local URL such as http://localhost:5173 or the path of an HTML file.')
  const notLocal =
    'screenshot_page only opens pages served from this computer (http://localhost:PORT/...) or HTML files inside the project folder.'

  let candidate = raw
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(candidate)) candidate = `http://${candidate}`

  if (/^https?:\/\//i.test(candidate)) {
    let url: URL
    try {
      url = new URL(candidate)
    } catch {
      throw new ToolError(`"${raw}" is not a valid URL.`)
    }
    if (!isLocalHost(url.hostname)) throw new ToolError(notLocal)
    return url.toString()
  }

  let filePath = candidate
  let suffix = ''
  if (/^file:\/\//i.test(candidate)) {
    try {
      const url = new URL(candidate)
      suffix = url.search + url.hash
      url.search = ''
      url.hash = ''
      filePath = fileURLToPath(url)
    } catch {
      throw new ToolError(`"${raw}" is not a valid file URL.`)
    }
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(candidate)) {
    throw new ToolError(notLocal)
  }

  let abs: string
  try {
    abs = resolveInWorkspace(workspace, filePath)
  } catch (error) {
    if (error instanceof PathError) throw new ToolError(notLocal)
    throw error
  }
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    throw new ToolError(`File not found: ${raw}. Give the path of an existing HTML file, or a local URL.`)
  }
  return pathToFileURL(abs).toString() + suffix
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)))
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const done = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

let sessionPrepared = false

const screenshotPage: ToolDef = {
  name: 'screenshot_page',
  kind: 'look',
  description:
    'Open a page in a hidden browser window and take a screenshot so you can see your work. Accepts a local URL (http://localhost:PORT/...) or the path of an HTML file in the project. Returns the screenshot plus the page\'s console errors and warnings.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Local URL, or path of an HTML file relative to the project folder.' },
      wait_ms: { type: 'integer', description: 'Extra time to wait after the page has loaded before the screenshot, in milliseconds. Defaults to 1500.' },
      width: { type: 'integer', description: 'Viewport width in pixels. Defaults to 1280. Use about 390 to check a phone layout.' },
      height: { type: 'integer', description: 'Viewport height in pixels. Defaults to 800.' },
      full_page: { type: 'boolean', description: 'Capture the whole scrollable page instead of only the visible part. Defaults to false.' }
    },
    required: ['url']
  },
  async run(args, context) {
    const url = resolvePreviewTarget(context.workspace, stringArg(args, 'url'))
    const waitMs = clamp(optionalNumberArg(args, 'wait_ms') ?? 1500, 0, 15_000)
    const width = clamp(optionalNumberArg(args, 'width') ?? 1280, 320, 1920)
    const height = clamp(optionalNumberArg(args, 'height') ?? 800, 320, 2000)
    const fullPage = optionalBooleanArg(args, 'full_page') ?? false

    // Electron is imported lazily so the rest of the tools can be unit-tested under plain Node.
    const { BrowserWindow, nativeImage, session } = await import('electron')

    const previewSession = session.fromPartition(PREVIEW_PARTITION)
    if (!sessionPrepared) {
      sessionPrepared = true
      previewSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
      previewSession.setPermissionCheckHandler(() => false)
      previewSession.on('will-download', (event) => event.preventDefault())
    }
    // Pages opened from disk may only read other files inside the project.
    previewSession.webRequest.onBeforeRequest({ urls: ['file://*/*'] }, (details, callback) => {
      let allowed = false
      try {
        resolveInWorkspace(context.workspace, fileURLToPath(details.url.split(/[?#]/)[0]))
        allowed = true
      } catch {
        allowed = false
      }
      callback({ cancel: !allowed })
    })
    // Start every look from a clean slate, without letting a slow clean-up hold up the screenshot.
    await Promise.race([
      Promise.allSettled([previewSession.clearStorageData(), previewSession.clearCache()]),
      sleep(3000, context.signal)
    ])

    const window = new BrowserWindow({
      show: false,
      width,
      height,
      useContentSize: true,
      enableLargerThanScreen: true,
      webPreferences: {
        session: previewSession,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false
      }
    })
    const contents = window.webContents
    const consoleEntries: string[] = []
    const problems: string[] = []
    const dialogs: string[] = []

    const addConsole = (entry: string): void => {
      const text = entry.length > MAX_CONSOLE_ENTRY_CHARS ? `${entry.slice(0, MAX_CONSOLE_ENTRY_CHARS)}...` : entry
      if (consoleEntries[consoleEntries.length - 1] === text) return
      if (consoleEntries.length < MAX_CONSOLE_ENTRIES) consoleEntries.push(text)
    }

    try {
      contents.setAudioMuted(true)
      contents.setWindowOpenHandler(() => ({ action: 'deny' }))
      contents.on('console-message', (details) => {
        if (details.level !== 'error' && details.level !== 'warning') return
        // Electron's own advice about this app's hidden window says nothing about the user's page.
        if (details.message.includes('Electron Security Warning')) return
        const where = details.sourceId ? ` (${details.sourceId.split('/').pop()}:${details.lineNumber})` : ''
        addConsole(`[${details.level}] ${details.message}${where}`)
      })
      contents.on('did-fail-load', (_event, code, description, failedUrl, isMainFrame) => {
        // -3 is ERR_ABORTED, which fires for ordinary redirects and cancelled requests.
        if (code === -3) return
        problems.push(`${isMainFrame ? 'Page' : 'Frame'} failed to load: ${description} (${failedUrl})`)
      })
      contents.on('render-process-gone', (_event, details) => {
        problems.push(`The page crashed (${details.reason}).`)
      })

      const abort = new Promise<never>((_resolve, reject) => {
        const fail = (): void => reject(new ToolError('Stopped.'))
        if (context.signal.aborted) fail()
        else context.signal.addEventListener('abort', fail, { once: true })
      })
      // A losing promise must not surface as an unhandled rejection later.
      abort.catch(() => {})

      /**
       * No step may hang the turn: each one ends when the user presses Stop
       * and has its own time limit. `onTimeout` says what to report.
       */
      const bounded = async <T>(step: Promise<T>, ms: number, onTimeout: string): Promise<T> => {
        let timer: NodeJS.Timeout | undefined
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new ToolError(onTimeout)), ms)
        })
        step.catch(() => {})
        try {
          return await Promise.race([step, abort, timeout])
        } finally {
          clearTimeout(timer)
        }
      }

      // The DevTools connection answers alert/confirm/prompt (a hidden dialog
      // would block the page forever) and takes the screenshot. It only
      // responds once the window has loaded something, hence the blank page.
      let devtools = false
      try {
        await bounded(contents.loadURL('about:blank'), 5000, 'blank page timed out')
        contents.debugger.attach('1.3')
        contents.debugger.on('message', (_event, method, params) => {
          if (method !== 'Page.javascriptDialogOpening') return
          dialogs.push(`${params.type}: ${String(params.message).slice(0, 200)}`)
          contents.debugger.sendCommand('Page.handleJavaScriptDialog', { accept: true }).catch(() => {})
        })
        await bounded(contents.debugger.sendCommand('Page.enable'), 5000, 'DevTools timed out')
        devtools = true
      } catch {
        if (context.signal.aborted) throw new ToolError('Stopped.')
        // Without DevTools the screenshot still works for pages that show no dialogs.
      }

      try {
        await bounded(
          contents.loadURL(url),
          LOAD_TIMEOUT_MS,
          `The page did not finish loading within ${LOAD_TIMEOUT_MS / 1000} seconds: ${url}`
        )
      } catch (error) {
        if (error instanceof ToolError) throw error
        const message = error instanceof Error ? error.message : String(error)
        const hint = /ERR_CONNECTION_REFUSED/.test(message)
          ? ' Nothing is listening at that address. Check that the dev server is running and which port it uses (read_command_output).'
          : ''
        throw new ToolError(`Could not load ${url}: ${message}.${hint}`)
      }

      await sleep(waitMs, context.signal)
      if (context.signal.aborted) throw new ToolError('Stopped.')

      const captureFailed = 'Taking the screenshot took too long. Try again, or use a longer wait_ms.'
      let image: Electron.NativeImage | null = null
      if (devtools) {
        try {
          const options: Record<string, unknown> = { format: 'png' }
          if (fullPage) {
            const metrics = (await bounded(contents.debugger.sendCommand('Page.getLayoutMetrics'), 5000, captureFailed)) as {
              cssContentSize?: { width: number; height: number }
            }
            const pageHeight = clamp(metrics.cssContentSize?.height ?? height, height, MAX_FULL_PAGE_HEIGHT)
            options.captureBeyondViewport = true
            options.clip = { x: 0, y: 0, width, height: pageHeight, scale: 1 }
          }
          const shot = (await bounded(contents.debugger.sendCommand('Page.captureScreenshot', options), 15_000, captureFailed)) as {
            data: string
          }
          image = nativeImage.createFromBuffer(Buffer.from(shot.data, 'base64'))
        } catch {
          if (context.signal.aborted) throw new ToolError('Stopped.')
          image = null
        }
      }
      if (!image || image.isEmpty()) {
        // Fallback: Electron's own capture, which can fail for a window that was never shown.
        image = await bounded(contents.capturePage(), 10_000, captureFailed).catch((error: unknown) => {
          if (error instanceof ToolError) throw error
          throw new ToolError('The screenshot could not be taken. Try again with a longer wait_ms.')
        })
      }
      if (image.isEmpty()) throw new ToolError('The screenshot came back empty. Try again with a longer wait_ms.')
      if (image.getSize().width > OUTPUT_WIDTH) image = image.resize({ width: OUTPUT_WIDTH, quality: 'good' })

      const ref = await context.saveImage(image.toPNG(), 'image/png')
      const size = image.getSize()
      const title = contents.getTitle()
      const lines = [
        `Page: ${title || '(no title)'}`,
        `URL: ${contents.getURL() || url}`,
        `Screenshot: ${size.width}x${size.height} pixels, attached to the next message.`
      ]
      if (problems.length > 0) lines.push('Load problems:', ...problems.map((problem) => `- ${problem}`))
      if (dialogs.length > 0) lines.push('Dialogs the page opened (answered automatically):', ...dialogs.map((d) => `- ${d}`))
      lines.push(
        consoleEntries.length > 0
          ? `Console errors and warnings (${consoleEntries.length}):\n${consoleEntries.map((entry) => `- ${entry}`).join('\n')}`
          : 'Console: no errors or warnings.'
      )
      const report = lines.join('\n')
      const issueCount = consoleEntries.length + problems.length
      return {
        content: report,
        display: report,
        images: [ref],
        summary: issueCount === 0 ? 'no console errors' : `${issueCount} console ${issueCount === 1 ? 'issue' : 'issues'}`
      }
    } finally {
      try {
        if (contents.debugger.isAttached()) contents.debugger.detach()
      } catch {
        // The window may already be gone.
      }
      if (!window.isDestroyed()) window.destroy()
    }
  }
}

export const previewTools: ToolDef[] = [screenshotPage]
