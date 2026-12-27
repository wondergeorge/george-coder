import { statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { BrowserWindow, Menu, app, dialog, ipcMain, net, protocol, shell, type IpcMainInvokeEvent } from 'electron'
import { IPC_EVENT_CHANNEL, type Api } from '@shared/api'
import { MODES } from '@shared/types'
import type { AgentEvent, ApprovalDecision, Bootstrap, Mode, SendRequest, Settings, WorkspaceState } from '@shared/types'
import { derivePrefix } from './agent/allowlist'
import { Agent } from './agent/loop'
import { ProcessManager, createShellEnvResolver } from './agent/processes'
import { ChatManager } from './chats'
import { Checkpoints } from './checkpoints'
import { CodebaseIndex } from './index/indexer'
import { OllamaClient } from './ollama'
import { isApiProvider } from './providers/models'
import { ModelRouter } from './providers/router'
import { Store, providerKeySet, sanitizeSettings } from './store'
import { cleanTerminalScripts, openInTerminal } from './terminal'
import {
  WorkspaceWatcher,
  canonicalRoot,
  listDirectory,
  listMentionCandidates,
  readFileView,
  resolveInWorkspace
} from './workspace'

app.setName('George Coder')

// Tests point the app at a throwaway data folder so they never touch real chats and settings.
if (process.env.LOCAL_CURSOR_USER_DATA) {
  app.setPath('userData', path.resolve(process.env.LOCAL_CURSOR_USER_DATA))
}

const APP_SCHEME = 'app'
const RENDERER_HOST = 'renderer'
const IMAGE_HOST = 'chat-image'
const DEV_URL = process.env.ELECTRON_RENDERER_URL

// The UI is served from app://renderer instead of file:// so it has a real
// origin: the content security policy and web workers then behave as on the web.
protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }
])

let mainWindow: BrowserWindow | null = null
let workspace: string | null = null
let watcher: WorkspaceWatcher | null = null

let store: Store
let ollama: OllamaClient
let models: ModelRouter
let chats: ChatManager
let checkpoints: Checkpoints
let processes: ProcessManager
let agent: Agent
let index: CodebaseIndex
let tempDir: string

function emit(event: AgentEvent): void {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(IPC_EVENT_CHANNEL, event)
  }
}

function requireWorkspace(): string {
  if (!workspace) throw new Error('No project folder is open.')
  return workspace
}

function workspaceStateFor(root: string, chatList: WorkspaceState['chats']): WorkspaceState {
  const project = store.project(root)
  return { workspace: root, chats: chatList, lastChatId: project.lastChatId, allowlist: [...project.allowlist] }
}

async function openWorkspace(dir: string): Promise<WorkspaceState> {
  let root: string
  try {
    root = canonicalRoot(dir)
    if (!statSync(root).isDirectory()) throw new Error('not a folder')
  } catch {
    throw new Error(`"${dir}" is not a folder that can be opened.`)
  }
  // The agent may read and write everything in the project folder, so refuse folders that are far too broad.
  if (root === path.parse(root).root || root === canonicalRoot(os.homedir())) {
    throw new Error('Choose a project folder, not your home folder or the whole disk.')
  }

  if (root !== workspace) {
    agent.stopAll()
    processes.killAll()
    await watcher?.close()
    await index?.closeWorkspace()
    workspace = root
    watcher = new WorkspaceWatcher(root, (dirs, files) => {
      emit({ type: 'workspace-changed', dirs, files })
      index.onFilesChanged(files)
    })
    store.update((state) => {
      state.lastWorkspace = root
      state.recentWorkspaces = [root, ...state.recentWorkspaces.filter((entry) => entry !== root)].slice(0, 10)
    })
    void index.openWorkspace(root)
  }
  mainWindow?.setTitle(`${path.basename(root)} — George Coder`)
  return workspaceStateFor(root, await chats.list(root))
}

async function closeWorkspace(): Promise<void> {
  agent.stopAll()
  processes.killAll()
  await watcher?.close()
  watcher = null
  await index?.closeWorkspace()
  workspace = null
  store.update((state) => {
    state.lastWorkspace = null
  })
  mainWindow?.setTitle('George Coder')
}

/** The workspace to reopen on start: the test override, else the last one used, if it still exists. */
function initialWorkspace(): string | null {
  const candidate = process.env.LOCAL_CURSOR_WORKSPACE || store.state.lastWorkspace
  if (!candidate) return null
  try {
    return statSync(candidate).isDirectory() ? candidate : null
  } catch {
    return null
  }
}

// ------------------------------------------------------------------- IPC

type Handlers = { [K in Exclude<keyof Api, 'onEvent'>]: Api[K] }

function registerIpc(): void {
  const handlers: Handlers = {
    async getBootstrap(): Promise<Bootstrap> {
      if (!workspace) {
        const initial = initialWorkspace()
        if (initial) await openWorkspace(initial).catch(() => {})
      }
      return {
        settings: store.state.settings,
        workspace,
        recentWorkspaces: store.state.recentWorkspaces,
        lastMode: store.state.lastMode,
        lastModel: store.state.lastModel,
        imageBaseUrl: `${APP_SCHEME}://${IMAGE_HOST}`,
        providerKeys: providerKeySet(store.state.apiKeys)
      }
    },

    async pickWorkspace() {
      if (!mainWindow) return null
      const result = await dialog.showOpenDialog(mainWindow, {
        title: 'Open project folder',
        properties: ['openDirectory', 'createDirectory']
      })
      if (result.canceled || result.filePaths.length === 0) return null
      return openWorkspace(result.filePaths[0])
    },

    openWorkspace: (dir: string) => openWorkspace(String(dir)),
    closeWorkspace,

    listDir: (relPath: string) => listDirectory(requireWorkspace(), String(relPath ?? '')),
    readFile: (relPath: string) => readFileView(requireWorkspace(), String(relPath)),

    getIndexStatus: async () => index.getStatus(),

    searchFiles: (query: string) => listMentionCandidates(requireWorkspace(), String(query ?? '')),



    listModels: () => models.listModels(),

    async setApiKey(provider, key) {
      if (!isApiProvider(provider)) return false
      const secret = typeof key === 'string' ? key.trim() : ''
      store.update((state) => {
        if (secret) state.apiKeys[provider] = secret
        else delete state.apiKeys[provider]
      })
      return Boolean(secret)
    },

    fetchProviderModels: (provider) => models.fetchProviderModels(provider),

    async updateSettings(patch: Partial<Settings>) {
      const next = sanitizeSettings(patch ?? {}, store.state.settings)
      store.update((state) => {
        state.settings = next
      })
      ollama.setHost(next.ollamaHost)
      mainWindow?.setBackgroundColor(next.theme === 'dark' ? '#14161c' : '#e7edf5')
      void index.settingsChanged()
      return next
    },

    async rememberSelection(mode: Mode, model: string | null) {
      store.update((state) => {
        if (MODES.includes(mode)) state.lastMode = mode
        state.lastModel = typeof model === 'string' ? model : null
      })
    },

    async getAllowlist() {
      return [...store.project(requireWorkspace()).allowlist]
    },

    async removeAllowlistEntry(prefix: string) {
      const root = requireWorkspace()
      store.update((state) => {
        const project = state.projects[root]
        if (project) project.allowlist = project.allowlist.filter((entry) => entry !== prefix)
      })
      return [...store.project(root).allowlist]
    },

    async setAllowlist(prefixes: string[]) {
      const root = requireWorkspace()
      const clean = [
        ...new Set(
          (Array.isArray(prefixes) ? prefixes : [])
            .filter((prefix): prefix is string => typeof prefix === 'string')
            .map((prefix) => derivePrefix(prefix))
            .filter((prefix): prefix is string => prefix !== null)
        )
      ].slice(0, 250)
      store.update((state) => {
        const project = (state.projects[root] ??= { allowlist: [], lastChatId: null })
        project.allowlist = clean
      })
      return [...store.project(root).allowlist]
    },

    listChats: () => chats.list(requireWorkspace()),

    async createChat() {
      const session = await chats.create(requireWorkspace(), store.state.lastMode, store.state.lastModel)
      return chats.snapshot(session)
    },

    async loadChat(chatId: string) {
      const root = requireWorkspace()
      const session = await chats.get(String(chatId))
      if (!session || session.data.meta.workspace !== root) return null
      store.update((state) => {
        ;(state.projects[root] ??= { allowlist: [], lastChatId: null }).lastChatId = session.id
      })
      return chats.snapshot(session)
    },

    async deleteChat(chatId: string) {
      const root = requireWorkspace()
      const session = await chats.get(String(chatId))
      if (!session || session.data.meta.workspace !== root) return
      agent.stop(session.id)
      await chats.delete(session.id)
      store.update((state) => {
        const project = state.projects[root]
        if (project?.lastChatId === session.id) project.lastChatId = null
      })
    },

    async sendMessage(request: SendRequest) {
      const root = requireWorkspace()
      const session = await chats.get(String(request?.chatId))
      if (!session || session.data.meta.workspace !== root) {
        return { ok: false, error: 'This chat does not belong to the open project.' }
      }
      if (!MODES.includes(request.mode)) return { ok: false, error: 'Unknown mode.' }
      store.update((state) => {
        state.lastMode = request.mode
        state.lastModel = request.model
        ;(state.projects[root] ??= { allowlist: [], lastChatId: null }).lastChatId = session.id
      })
      return agent.send({
        chatId: session.id,
        text: String(request.text ?? ''),
        images: Array.isArray(request.images) ? request.images : [],
        files: Array.isArray(request.files) ? request.files : [],
        mode: request.mode,
        model: String(request.model)
      })
    },

    async stopTurn(chatId: string) {
      agent.stop(String(chatId))
    },

    async respondApproval(approvalId: string, decision: ApprovalDecision) {
      if (!['run', 'always', 'reject', 'terminal'].includes(decision)) return
      agent.respondApproval(String(approvalId), decision)
    },

    async stopProcess(processId: string) {
      processes.stop(String(processId))
    },

    async openInTerminal(command: string, cwd: string) {
      // The folder comes from the renderer, so it is checked against the open project again.
      const safeCwd = resolveInWorkspace(requireWorkspace(), String(cwd))
      await openInTerminal(String(command), safeCwd, tempDir)
    },

    revertTurn: (chatId: string, turnId: string) => agent.revertTurn(String(chatId), String(turnId)),

    async getTurnDiff(chatId: string, turnId: string, relPath: string) {
      const session = await chats.get(String(chatId))
      if (!session || session.data.meta.workspace !== workspace) return null
      return checkpoints.diff(session.id, String(turnId), String(relPath))
    }
  }

  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      // Only the app's own window may call into the main process.
      if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error('Unauthorized IPC call.')
      return (handler as (...params: unknown[]) => unknown)(...args)
    })
  }
}

// ---------------------------------------------------------------- window

function registerProtocol(): void {
  const rendererRoot = path.join(__dirname, '../renderer')
  protocol.handle(APP_SCHEME, async (request) => {
    const url = new URL(request.url)
    if (url.host === RENDERER_HOST) {
      const relative = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)
      const file = path.normalize(path.join(rendererRoot, relative))
      if (!file.startsWith(rendererRoot + path.sep)) return new Response('Forbidden', { status: 403 })
      return net.fetch(pathToFileURL(file).toString())
    }
    if (url.host === IMAGE_HOST) {
      const [, chatId, imageId] = url.pathname.split('/')
      const file = store.imagePath(chatId ?? '', imageId ?? '')
      if (!file) return new Response('Not found', { status: 404 })
      return net.fetch(pathToFileURL(file).toString())
    }
    return new Response('Not found', { status: 404 })
  })
}

function isExternalUrl(url: string): boolean {
  return /^https?:\/\//i.test(url) && !(DEV_URL && url.startsWith(DEV_URL))
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 940,
    minHeight: 600,
    show: false,
    title: 'George Coder',
    backgroundColor: store.state.settings.theme === 'dark' ? '#14161c' : '#e7edf5',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 14, y: 15 },
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  const window = mainWindow
  window.webContents.on('did-finish-load', () => {
    const theme = store.state.settings.theme === 'dark' ? 'dark' : 'light'
    void window.webContents.executeJavaScript(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`)
  })
  window.once('ready-to-show', () => {
    if (process.env.LOCAL_CURSOR_HIDDEN !== '1') window.show()
  })
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = null
  })
  // Links in chat messages open in the user's browser; the app window never navigates away.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalUrl(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event, url) => {
    if (DEV_URL && url.startsWith(DEV_URL)) return
    event.preventDefault()
    if (isExternalUrl(url)) void shell.openExternal(url)
  })

  if (DEV_URL) void window.loadURL(DEV_URL)
  else void window.loadURL(`${APP_SCHEME}://${RENDERER_HOST}/index.html`)
}

function buildMenu(): void {
  const send = (action: 'open-folder' | 'new-chat' | 'settings') => () => emit({ type: 'menu', action })
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: app.name,
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { label: 'Settings...', accelerator: 'CmdOrCtrl+,', click: send('settings') },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' }
        ]
      },
      {
        label: 'File',
        submenu: [
          { label: 'Open Folder...', accelerator: 'CmdOrCtrl+O', click: send('open-folder') },
          { label: 'New Chat', accelerator: 'CmdOrCtrl+N', click: send('new-chat') },
          { type: 'separator' },
          { role: 'close' }
        ]
      },
      { role: 'editMenu' },
      { role: 'viewMenu' },
      { role: 'windowMenu' }
    ])
  )
}

// ------------------------------------------------------------- lifecycle

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  void app.whenReady().then(() => {
    app.setAboutPanelOptions({
      applicationName: 'George Coder',
      applicationVersion: app.getVersion(),
      copyright: 'Wonder George',
      version: ''
    })
    const userData = app.getPath('userData')
    tempDir = path.join(userData, 'tmp')
    store = new Store(userData)
    ollama = new OllamaClient(store.state.settings.ollamaHost)
    models = new ModelRouter(store, ollama)
    chats = new ChatManager(store, emit)
    checkpoints = new Checkpoints((chatId) => store.checkpointsDir(chatId))
    const resolveEnv = createShellEnvResolver()
    processes = new ProcessManager(resolveEnv)
    index = new CodebaseIndex(
      () => ({
        localRuntime: store.state.settings.localRuntime,
        host: store.state.settings.ollamaHost,
        embeddingModel: store.state.settings.embeddingModel
      }),
      {
        status: (status) => emit({ type: 'index-status', status }),
        filesChanged: (files) => emit({ type: 'workspace-changed', dirs: [], files }),
        // Files the index just covered are watched from now on; the watcher is
        // already running, so nothing extra is needed here.
        indexed: () => {}
      },
      path.join(userData, 'index')
    )
    agent = new Agent({ store, ollama: models, chats, checkpoints, processes, tempDir, index })
    // Warm up the shell environment so the first command does not wait for it.
    void resolveEnv()
    void cleanTerminalScripts(tempDir)

    // The packaged app gets its Dock icon from the app bundle. Run from source, it would show Electron's.
    if (!app.isPackaged && process.env.LOCAL_CURSOR_HIDDEN !== '1') {
      try {
        app.dock?.setIcon(path.join(__dirname, '../../build/icon.png'))
      } catch {
        // No icon file: the default icon stays.
      }
    }

    registerProtocol()
    registerIpc()
    buildMenu()
    createWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  // One window, one project: closing it ends the session and its background commands.
  app.on('window-all-closed', () => app.quit())

  let cleanedUp = false
  app.on('before-quit', (event) => {
    if (cleanedUp || !store) return
    event.preventDefault()
    cleanedUp = true
    agent.stopAll()
    // Commands are stopped for certain before the app goes away, so no server is left running unseen.
    void Promise.allSettled([processes.shutdown(), chats.saveAll(), store.flush(), watcher?.close()]).finally(() => app.quit())
  })
}
