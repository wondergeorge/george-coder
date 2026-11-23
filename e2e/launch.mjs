// Shared helpers for the end-to-end scripts: they start the built app with a
// throwaway data folder, so real chats and settings are never touched.
import { mkdirSync, mkdtempSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { _electron as electron } from 'playwright-core'

const require = createRequire(import.meta.url)

export const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const tmpRoot = path.join(projectRoot, 'e2e', '.tmp')

export function makeRunDir(prefix) {
  mkdirSync(tmpRoot, { recursive: true })
  return mkdtempSync(path.join(tmpRoot, `${prefix}-`))
}

/**
 * Starts the app. `workspace` is opened on start when given.
 * Set LOCAL_CURSOR_APP to the binary inside a packaged .app to test that instead of the build output.
 */
export async function launchApp({ dataDir, workspace, hidden = true, finderLike = false }) {
  const packaged = process.env.LOCAL_CURSOR_APP
  const env = { ...process.env, LOCAL_CURSOR_USER_DATA: dataDir }
  // An app opened from Finder gets this bare PATH, without Homebrew, node or ripgrep.
  // Starting the app this way proves it finds its own tools and the user's shell setup.
  if (finderLike) env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin'
  if (workspace) env.LOCAL_CURSOR_WORKSPACE = workspace
  else delete env.LOCAL_CURSOR_WORKSPACE
  if (hidden) env.LOCAL_CURSOR_HIDDEN = '1'
  delete env.ELECTRON_RENDERER_URL
  delete env.ELECTRON_RUN_AS_NODE

  const app = await electron.launch({
    executablePath: packaged || require('electron'),
    args: packaged ? [] : [projectRoot],
    env
  })
  const page = await app.firstWindow()
  const problems = []
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(`console: ${message.text()}`)
  })
  page.on('pageerror', (error) => problems.push(`page error: ${error.message}`))
  await page.waitForSelector('.titlebar')
  return { app, page, problems }
}

/** A valid PNG of one solid colour, for tests that need a real image file. */
export function makePng(width, height, [red, green, blue]) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(zlib.crc32(body), body.length + 4)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 2, 0, 0, 0], 8) // 8 bits per channel, RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, Buffer.from([red, green, blue]))])
  const pixels = Buffer.concat(Array.from({ length: height }, () => row))
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

export function check(condition, message) {
  if (!condition) throw new Error(`Check failed: ${message}`)
  console.log(`  ok  ${message}`)
}
