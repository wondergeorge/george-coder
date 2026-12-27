import { create } from 'zustand'
import { DEFAULT_SETTINGS } from '@shared/types'
import type {
  AgentEvent,
  ApprovalDecision,
  AssistantItem,
  ChatItem,
  CodebaseIndexStatus,
  NewFile,
  ChatMeta,
  ChatSnapshot,
  DirEntry,
  Mode,
  ModelInfo,
  NewImage,
  ProviderId,
  Settings,
  WorkspaceState
} from '@shared/types'

export type ViewerTarget =
  | { type: 'file'; path: string }
  | { type: 'diff'; chatId: string; turnId: string; path: string }

interface AppState {
  ready: boolean
  settings: Settings
  workspace: string | null
  recentWorkspaces: string[]
  imageBaseUrl: string
  allowlist: string[]

  models: ModelInfo[]
  modelsLoading: boolean
  modelsError: string | null
  ollamaHost: string

  mode: Mode
  model: string | null

  chatList: ChatMeta[]
  chat: ChatSnapshot | null

  /** Loaded folder contents keyed by path relative to the project ('' is the root). */
  dirs: Record<string, DirEntry[]>
  expanded: Record<string, boolean>

  viewer: ViewerTarget | null
  /** Bumped when the file shown in the viewer changes on disk. */
  viewerVersion: number

  settingsOpen: boolean
  /** Which part of Settings to show, when opened from the model menu. */
  settingsSection: 'models' | null
  providerKeys: Partial<Record<ProviderId, boolean>>
  toast: string | null
  /** State of the semantic search index for the open project. */
  indexStatus: CodebaseIndexStatus

  init(): Promise<void>
  pickWorkspace(): Promise<void>
  openWorkspace(path: string): Promise<void>
  closeWorkspace(): Promise<void>
  refreshModels(): Promise<void>
  setMode(mode: Mode): void
  setModel(model: string): void
  updateSettings(patch: Partial<Settings>): Promise<void>
  setApiKey(provider: ProviderId, key: string): Promise<boolean>
  fetchProviderModels(provider: ProviderId): Promise<string | null>
  removeAllowlistEntry(prefix: string): Promise<void>
  setAllowlist(prefixes: string[]): Promise<void>
  newChat(): Promise<void>
  selectChat(chatId: string): Promise<void>
  deleteChat(chatId: string): Promise<void>
  send(text: string, images: NewImage[], modeOverride?: Mode, files?: NewFile[]): Promise<boolean>
  stop(): void
  respondApproval(approvalId: string, decision: ApprovalDecision): void
  revertTurn(turnId: string): Promise<void>
  toggleDir(path: string): void
  loadDir(path: string): Promise<void>
  openFile(path: string): void
  openDiff(turnId: string, path: string): void
  closeViewer(): void
  setSettingsOpen(open: boolean, section?: 'models' | null): void
  showToast(message: string | null): void
  searchFiles(query: string): Promise<string[]>
}

const api = window.api

/** Models that can act as the agent need tool calling. */
export function isAgentModel(model: ModelInfo): boolean {
  return model.capabilities.includes('tools')
}

/** Null means every local Ollama model is on. An explicit list is exactly those names. */
export function isSwitchedOn(model: ModelInfo, enabled: string[] | null): boolean {
  if (enabled === null) return (model.provider ?? 'ollama') === 'ollama'
  return enabled.includes(model.name)
}

function pickModel(models: ModelInfo[], ...preferred: (string | null)[]): string | null {
  const usable = models.filter(isAgentModel)
  for (const name of preferred) {
    if (name && usable.some((model) => model.name === name)) return name
  }
  return usable[0]?.name ?? null
}

function errorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  // Electron prefixes errors thrown in IPC handlers with the channel name.
  return text.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

function upsertMeta(list: ChatMeta[], meta: ChatMeta): ChatMeta[] {
  const next = list.filter((entry) => entry.id !== meta.id)
  next.push(meta)
  return next.sort((a, b) => b.updatedAt - a.updatedAt)
}

let initialised = false

export const useApp = create<AppState>((set, get) => {
  async function enterWorkspace(state: WorkspaceState): Promise<void> {
    set({
      workspace: state.workspace,
      chatList: state.chats,
      allowlist: state.allowlist,
      dirs: {},
      expanded: {},
      viewer: null,
      chat: null,
      recentWorkspaces: [state.workspace, ...get().recentWorkspaces.filter((entry) => entry !== state.workspace)]
    })
    void get().loadDir('')
    const last = state.lastChatId ? await api.loadChat(state.lastChatId) : null
    set({ chat: last ?? (await api.createChat()) })
    void api.getIndexStatus().then((status) => set({ indexStatus: status })).catch(() => {})
  }

  function patchChat(chatId: string, update: (chat: ChatSnapshot) => ChatSnapshot): void {
    const chat = get().chat
    if (!chat || chat.id !== chatId) return
    set({ chat: update(chat) })
  }

  function handleEvent(event: AgentEvent): void {
    switch (event.type) {
      case 'item-added':
        patchChat(event.chatId, (chat) => ({ ...chat, items: [...chat.items, event.item] }))
        break
      case 'item-patched':
        patchChat(event.chatId, (chat) => ({
          ...chat,
          items: chat.items.map((item) => (item.id === event.id ? ({ ...item, ...event.patch } as ChatItem) : item))
        }))
        break
      case 'item-removed':
        patchChat(event.chatId, (chat) => ({ ...chat, items: chat.items.filter((item) => item.id !== event.id) }))
        break
      case 'assistant-delta':
        patchChat(event.chatId, (chat) => ({
          ...chat,
          items: chat.items.map((item) =>
            item.id === event.id && item.kind === 'assistant'
              ? ({ ...item, text: item.text + event.text, thinking: item.thinking + event.thinking } as AssistantItem)
              : item
          )
        }))
        break
      case 'turn-state':
        patchChat(event.chatId, (chat) => ({ ...chat, running: event.running, activeModel: event.activeModel, runningSince: event.runningSince }))
        break
      case 'usage':
        patchChat(event.chatId, (chat) => ({ ...chat, usage: event.usage }))
        break
      case 'chat-meta': {
        if (event.meta.workspace !== get().workspace) break
        set({ chatList: upsertMeta(get().chatList, event.meta) })
        patchChat(event.meta.id, (chat) => ({ ...chat, title: event.meta.title, updatedAt: event.meta.updatedAt }))
        break
      }
      case 'index-status':
        set({ indexStatus: event.status })
        break
      case 'workspace-changed': {
        const { dirs, viewer } = get()
        for (const dir of event.dirs) {
          if (dir in dirs) void get().loadDir(dir)
        }
        if (viewer?.type === 'file' && event.files.includes(viewer.path)) {
          set({ viewerVersion: get().viewerVersion + 1 })
        }
        break
      }
      case 'menu':
        if (event.action === 'open-folder') void get().pickWorkspace()
        else if (event.action === 'new-chat') void get().newChat()
        else set({ settingsOpen: true })
        break
    }
  }

  return {
    ready: false,
    settings: DEFAULT_SETTINGS,
    workspace: null,
    recentWorkspaces: [],
    imageBaseUrl: '',
    allowlist: [],
    models: [],
    modelsLoading: false,
    modelsError: null,
    ollamaHost: DEFAULT_SETTINGS.ollamaHost,
    mode: 'develop',
    model: null,
    chatList: [],
    chat: null,
    dirs: {},
    expanded: {},
    viewer: null,
    viewerVersion: 0,
    settingsOpen: false,
    settingsSection: null,
    providerKeys: {},
    toast: null,
    indexStatus: { state: 'off', message: 'Semantic search is off.' },

    async init() {
      if (initialised) return
      initialised = true
      api.onEvent(handleEvent)
      const bootstrap = await api.getBootstrap()
      set({
        settings: bootstrap.settings,
        recentWorkspaces: bootstrap.recentWorkspaces,
        imageBaseUrl: bootstrap.imageBaseUrl,
        providerKeys: bootstrap.providerKeys,
        mode: bootstrap.lastMode,
        model: bootstrap.lastModel,
        ollamaHost: bootstrap.settings.ollamaHost
      })
      void get().refreshModels()
      if (bootstrap.workspace) {
        try {
          await enterWorkspace(await api.openWorkspace(bootstrap.workspace))
        } catch (error) {
          set({ toast: errorMessage(error) })
        }
      }
      set({ ready: true })
    },

    async pickWorkspace() {
      try {
        const state = await api.pickWorkspace()
        if (state) await enterWorkspace(state)
      } catch (error) {
        set({ toast: errorMessage(error) })
      }
    },

    async openWorkspace(path) {
      try {
        await enterWorkspace(await api.openWorkspace(path))
      } catch (error) {
        set({ toast: errorMessage(error) })
      }
    },

    async closeWorkspace() {
      await api.closeWorkspace()
      set({ workspace: null, chat: null, chatList: [], dirs: {}, expanded: {}, viewer: null })
    },

    async searchFiles(query: string) {
      try {
        return await api.searchFiles(query)
      } catch {
        return []
      }
    },

    async refreshModels() {
      set({ modelsLoading: true })
      const result = await api.listModels()
      set({
        modelsLoading: false,
        models: result.models,
        modelsError: result.ok ? null : (result.error ?? 'Ollama could not be reached.'),
        ollamaHost: result.host,
        // Keep the remembered model while Ollama is unreachable; it may come back.
        model: result.ok ? pickModel(result.models, get().model) : get().model
      })
    },

    setMode(mode) {
      set({ mode })
      void api.rememberSelection(mode, get().model)
    },

    setModel(model) {
      set({ model })
      void api.rememberSelection(get().mode, model)
    },

    async updateSettings(patch) {
      const previousHost = get().settings.ollamaHost
      const previousRuntime = get().settings.localRuntime
      const settings = await api.updateSettings(patch)
      set({ settings })
      if (settings.ollamaHost !== previousHost || settings.localRuntime !== previousRuntime) await get().refreshModels()
    },

    async setApiKey(provider, key) {
      const saved = await api.setApiKey(provider, key)
      set({ providerKeys: { ...get().providerKeys, [provider]: saved } })
      return saved
    },

    async fetchProviderModels(provider) {
      const result = await api.fetchProviderModels(provider)
      if (!result.ok) return result.error ?? 'The model list could not be loaded.'
      await get().refreshModels()
      return null
    },

    async removeAllowlistEntry(prefix) {
      set({ allowlist: await api.removeAllowlistEntry(prefix) })
    },

    async setAllowlist(prefixes) {
      set({ allowlist: await api.setAllowlist(prefixes) })
    },

    async newChat() {
      if (!get().workspace) return
      set({ chat: await api.createChat() })
    },

    async selectChat(chatId) {
      const chat = await api.loadChat(chatId)
      if (chat) set({ chat })
      else set({ toast: 'That chat could not be opened.', chatList: get().chatList.filter((meta) => meta.id !== chatId) })
    },

    async deleteChat(chatId) {
      await api.deleteChat(chatId)
      set({ chatList: get().chatList.filter((meta) => meta.id !== chatId) })
      if (get().chat?.id === chatId) set({ chat: await api.createChat() })
    },

    async send(text, images, modeOverride, files) {
      const state = get()
      if (!state.workspace) return false
      if (!state.model) {
        set({ toast: 'Choose a model first.' })
        return false
      }
      const mode = modeOverride ?? state.mode
      if (modeOverride && modeOverride !== state.mode) get().setMode(modeOverride)
      try {
        let chat = state.chat
        if (!chat) {
          chat = await api.createChat()
          set({ chat })
        }
        const result = await api.sendMessage({ chatId: chat.id, text, images, files: files ?? [], mode, model: state.model })
        if (!result.ok) set({ toast: result.error ?? 'The message could not be sent.' })
        return result.ok
      } catch (error) {
        set({ toast: errorMessage(error) })
        return false
      }
    },

    stop() {
      const chat = get().chat
      if (chat) void api.stopTurn(chat.id)
    },

    respondApproval(approvalId, decision) {
      void api.respondApproval(approvalId, decision).then(async () => {
        if (decision === 'always') set({ allowlist: await api.getAllowlist() })
      })
    },

    async revertTurn(turnId) {
      const chat = get().chat
      if (!chat) return
      const result = await api.revertTurn(chat.id, turnId)
      if (!result.ok) set({ toast: result.error ?? 'The changes could not be reverted.' })
      else set({ viewerVersion: get().viewerVersion + 1 })
    },

    toggleDir(path) {
      const open = !get().expanded[path]
      set({ expanded: { ...get().expanded, [path]: open } })
      if (open) void get().loadDir(path)
    },

    async loadDir(path) {
      try {
        const entries = await api.listDir(path)
        set({ dirs: { ...get().dirs, [path]: entries } })
      } catch {
        // The folder is gone: forget it; its parent is refreshed by the same change event.
        const dirs = { ...get().dirs }
        const expanded = { ...get().expanded }
        delete dirs[path]
        delete expanded[path]
        set({ dirs, expanded })
      }
    },

    openFile(path) {
      set({ viewer: { type: 'file', path }, viewerVersion: get().viewerVersion + 1 })
    },

    openDiff(turnId, path) {
      const chat = get().chat
      if (chat) set({ viewer: { type: 'diff', chatId: chat.id, turnId, path } })
    },

    closeViewer() {
      set({ viewer: null })
    },

    setSettingsOpen(open, section = null) {
      set({ settingsOpen: open, settingsSection: open ? section : null })
      if (open) void api.getAllowlist().then((allowlist) => set({ allowlist })).catch(() => {})
    },

    showToast(message) {
      set({ toast: message })
    }
  }
})
