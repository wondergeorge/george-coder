import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { DEFAULT_SETTINGS, MODES } from '@shared/types'
import type { ChatMeta, ImageRef, Mode, ModelInfo, ProviderId, Settings } from '@shared/types'
import { isApiProvider, type ApiProviderId } from './providers/models'
import type { ChatData } from './chatTypes'

export interface ProjectState {
  /** Command prefixes the user chose to always allow in this project. */
  allowlist: string[]
  lastChatId: string | null
}

export interface PersistedState {
  settings: Settings
  recentWorkspaces: string[]
  lastWorkspace: string | null
  lastMode: Mode
  lastModel: string | null
  projects: Record<string, ProjectState>
  /** API keys. Kept in this file on the Mac; never sent to the window. */
  apiKeys: Partial<Record<ApiProviderId, string>>
  /** Models last returned by each provider, so the list is there after a restart. */
  modelCatalog: Partial<Record<ApiProviderId, ModelInfo[]>>
}

const CHAT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const IMAGE_ID = /^[0-9a-f-]{36}\.(png|jpg|webp|gif)$/

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif'
}
const EXT_TO_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif'
}

export function isSupportedImageMime(mime: string): boolean {
  return mime in MIME_TO_EXT
}

function defaultState(): PersistedState {
  return {
    settings: { ...DEFAULT_SETTINGS },
    recentWorkspaces: [],
    lastWorkspace: null,
    lastMode: 'develop',
    lastModel: null,
    projects: {},
    apiKeys: {},
    modelCatalog: {}
  }
}

/** Clamp settings read from disk or sent by the renderer to sane values. */
export function sanitizeSettings(input: Partial<Settings>, base: Settings): Settings {
  const out = { ...base }
  if (typeof input.ollamaHost === 'string' && /^https?:\/\/\S+$/.test(input.ollamaHost.trim())) {
    out.ollamaHost = input.ollamaHost.trim().replace(/\/+$/, '')
  }
  if (input.localRuntime === 'ollama' || input.localRuntime === 'lmstudio' || input.localRuntime === 'mlx') {
    out.localRuntime = input.localRuntime
  }
  if (typeof input.numCtx === 'number' && Number.isFinite(input.numCtx)) {
    out.numCtx = Math.min(1048576, Math.max(4096, Math.round(input.numCtx)))
  }
  if (typeof input.maxSteps === 'number' && Number.isFinite(input.maxSteps)) {
    out.maxSteps = Math.min(200, Math.max(1, Math.round(input.maxSteps)))
  }
  if (input.fallbackVisionModel === null || typeof input.fallbackVisionModel === 'string') {
    out.fallbackVisionModel = input.fallbackVisionModel || null
  }
  if (input.enabledModelIds === null) out.enabledModelIds = null
  if (Array.isArray(input.enabledModelIds)) {
    out.enabledModelIds = input.enabledModelIds.filter((id) => typeof id === 'string' && id.trim()).slice(0, 200)
  }
  if (input.coderModel === null || typeof input.coderModel === 'string') out.coderModel = input.coderModel || null
  if (input.checkerModel === null || typeof input.checkerModel === 'string') out.checkerModel = input.checkerModel || null
  if (input.embeddingModel === null || typeof input.embeddingModel === 'string') out.embeddingModel = input.embeddingModel || null
  if (input.theme === 'light' || input.theme === 'dark') out.theme = input.theme
  return out
}

function cleanKeys(value: unknown): Partial<Record<ApiProviderId, string>> {
  if (!value || typeof value !== 'object') return {}
  const out: Partial<Record<ApiProviderId, string>> = {}
  for (const [key, secret] of Object.entries(value)) {
    if (isApiProvider(key) && typeof secret === 'string' && secret.trim()) out[key] = secret.trim()
  }
  return out
}

function cleanCatalog(value: unknown): Partial<Record<ApiProviderId, ModelInfo[]>> {
  if (!value || typeof value !== 'object') return {}
  const out: Partial<Record<ApiProviderId, ModelInfo[]>> = {}
  for (const [key, models] of Object.entries(value)) {
    if (!isApiProvider(key) || !Array.isArray(models)) continue
    out[key] = models.filter((model) => model && typeof model === 'object' && typeof model.name === 'string')
  }
  return out
}

export function providerKeySet(keys: Partial<Record<ProviderId, string>>): Partial<Record<ProviderId, boolean>> {
  const out: Partial<Record<ProviderId, boolean>> = {}
  for (const [key, secret] of Object.entries(keys)) {
    if (secret) out[key as ProviderId] = true
  }
  return out
}

/**
 * One-time migration for settings saved by older versions: 0.1.x shipped
 * numCtx 524288 / maxSteps 200, and those persisted values silently override
 * the tighter defaults (131072 / 60) that keep compaction and the
 * step-limit auto-continue working as designed. Only the exact legacy values
 * are rewritten, so deliberately custom settings are left alone.
 */
export function migrateLegacySettings(settings: Settings): Settings {
  const out = { ...settings }
  if (out.numCtx === 524288) out.numCtx = 131072
  if (out.maxSteps === 200) out.maxSteps = 60
  return out
}

/**
 * Settings and chat history, stored as JSON files under one directory
 * (the app's user-data folder in the real app, a temp folder in tests).
 */
export class Store {
  private data: PersistedState = defaultState()
  private saveTimer: NodeJS.Timeout | null = null
  private writeQueues = new Map<string, Promise<void>>()

  constructor(readonly dir: string) {
    mkdirSync(this.chatsRoot, { recursive: true })
    this.load()
  }

  private get stateFile(): string {
    return path.join(this.dir, 'state.json')
  }

  get chatsRoot(): string {
    return path.join(this.dir, 'chats')
  }

  get state(): PersistedState {
    return this.data
  }

  private load(): void {
    if (!existsSync(this.stateFile)) return
    try {
      const raw = JSON.parse(readFileSync(this.stateFile, 'utf8')) as Partial<PersistedState>
      const base = defaultState()
      const sanitized = sanitizeSettings(raw.settings ?? {}, base.settings)
      const migrated = migrateLegacySettings(sanitized)
      const migratedSettings = migrated.numCtx !== sanitized.numCtx || migrated.maxSteps !== sanitized.maxSteps
      this.data = {
        settings: migrated,
        recentWorkspaces: Array.isArray(raw.recentWorkspaces)
          ? raw.recentWorkspaces.filter((p) => typeof p === 'string')
          : [],
        lastWorkspace: typeof raw.lastWorkspace === 'string' ? raw.lastWorkspace : null,
        lastMode: MODES.includes(raw.lastMode as Mode) ? (raw.lastMode as Mode) : base.lastMode,
        lastModel: typeof raw.lastModel === 'string' ? raw.lastModel : null,
        projects: raw.projects && typeof raw.projects === 'object' ? raw.projects : {},
        apiKeys: cleanKeys(raw.apiKeys),
        modelCatalog: cleanCatalog(raw.modelCatalog)
      }
      if (migratedSettings) {
        // Persist the migrated settings now (this.data is set) so a restart never sees the legacy pair again.
        void this.flush().catch(() => {})
      }
    } catch (error) {
      // A corrupt state file must not stop the app from starting; keep it for inspection.
      console.error('Could not read state.json, starting with defaults:', error)
      // Moved aside before anything else happens, so the next save cannot collide with the move.
      try {
        renameSync(this.stateFile, `${this.stateFile}.corrupt-${Date.now()}`)
      } catch {
        // It stays where it is and the next save replaces it.
      }
    }
  }

  /** Mutate persisted state; the write to disk is debounced. */
  update(mutate: (state: PersistedState) => void): void {
    mutate(this.data)
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      void this.flush()
    }, 150)
  }

  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    await this.writeJson(this.stateFile, this.data)
  }

  project(workspace: string): ProjectState {
    let project = this.data.projects[workspace]
    if (!project) {
      project = { allowlist: [], lastChatId: null }
      this.data.projects[workspace] = project
    }
    if (!Array.isArray(project.allowlist)) project.allowlist = []
    return project
  }

  // ----------------------------------------------------------------- chats

  private assertChatId(chatId: string): void {
    if (!CHAT_ID.test(chatId)) throw new Error(`Invalid chat id: ${chatId}`)
  }

  chatDir(chatId: string): string {
    this.assertChatId(chatId)
    return path.join(this.chatsRoot, chatId)
  }

  checkpointsDir(chatId: string): string {
    return path.join(this.chatDir(chatId), 'checkpoints')
  }

  newChatId(): string {
    return randomUUID()
  }

  async listChatMetas(workspace: string): Promise<ChatMeta[]> {
    let names: string[]
    try {
      names = await fs.readdir(this.chatsRoot)
    } catch {
      return []
    }
    const metas: ChatMeta[] = []
    await Promise.all(
      names
        .filter((name) => CHAT_ID.test(name))
        .map(async (name) => {
          try {
            const raw = await fs.readFile(path.join(this.chatsRoot, name, 'meta.json'), 'utf8')
            const meta = JSON.parse(raw) as ChatMeta
            if (meta.workspace === workspace) metas.push(meta)
          } catch {
            // Folder without readable metadata: not a chat we can list.
          }
        })
    )
    return metas.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async readChat(chatId: string): Promise<ChatData | null> {
    try {
      const raw = await fs.readFile(path.join(this.chatDir(chatId), 'chat.json'), 'utf8')
      return JSON.parse(raw) as ChatData
    } catch {
      return null
    }
  }

  async writeChat(chat: ChatData): Promise<void> {
    const dir = this.chatDir(chat.meta.id)
    await fs.mkdir(dir, { recursive: true })
    await this.writeJson(path.join(dir, 'chat.json'), chat)
    await this.writeJson(path.join(dir, 'meta.json'), chat.meta)
  }

  async deleteChat(chatId: string): Promise<void> {
    await fs.rm(this.chatDir(chatId), { recursive: true, force: true })
  }

  // ---------------------------------------------------------------- images

  async saveImage(chatId: string, data: Buffer, mime: string): Promise<ImageRef> {
    const ext = MIME_TO_EXT[mime]
    if (!ext) throw new Error(`Unsupported image type: ${mime}`)
    const dir = path.join(this.chatDir(chatId), 'images')
    await fs.mkdir(dir, { recursive: true })
    const id = `${randomUUID()}.${ext}`
    await fs.writeFile(path.join(dir, id), data)
    return { id, mime }
  }

  /** Absolute path of a stored chat image, or null when the ids are not well-formed. */
  imagePath(chatId: string, imageId: string): string | null {
    if (!CHAT_ID.test(chatId) || !IMAGE_ID.test(imageId)) return null
    return path.join(this.chatsRoot, chatId, 'images', imageId)
  }

  imageMime(imageId: string): string {
    return EXT_TO_MIME[imageId.split('.').pop() ?? ''] ?? 'application/octet-stream'
  }

  async readImageBase64(chatId: string, imageId: string): Promise<string | null> {
    const file = this.imagePath(chatId, imageId)
    if (!file) return null
    try {
      return (await fs.readFile(file)).toString('base64')
    } catch {
      return null
    }
  }

  // ----------------------------------------------------------- attachments

  /** Store an attached document under a UUID-prefixed name; the prefix keeps ids unique. */
  async saveFile(chatId: string, name: string, data: Buffer): Promise<string> {
    const safe = path.basename(name).replace(/[^\w.\- ]/g, '_').slice(0, 120) || 'attachment'
    const dir = path.join(this.chatDir(chatId), 'files')
    await fs.mkdir(dir, { recursive: true })
    const id = `${randomUUID()}-${safe}`
    await fs.writeFile(path.join(dir, id), data)
    return id
  }

  /** The stored name is the id without its UUID prefix, so no second lookup is needed. */
  async readFileBuffer(chatId: string, fileId: string): Promise<{ name: string; data: Buffer } | null> {
    if (!/^[0-9a-f-]{36}-[\w.\- ]{1,140}$/.test(fileId)) return null
    const dash = fileId.indexOf('-', 36)
    try {
      return { name: fileId.slice(dash + 1), data: await fs.readFile(path.join(this.chatDir(chatId), 'files', fileId)) }
    } catch {
      return null
    }
  }

  // --------------------------------------------------------------- helpers

  /** Write JSON atomically; writes to the same file are serialised. */
  async writeJson(file: string, value: unknown): Promise<void> {
    const previous = this.writeQueues.get(file) ?? Promise.resolve()
    const next = previous
      .catch(() => {})
      .then(async () => {
        const tmp = `${file}.${process.pid}.tmp`
        await fs.mkdir(path.dirname(file), { recursive: true })
        await fs.writeFile(tmp, JSON.stringify(value), 'utf8')
        await fs.rename(tmp, file)
      })
    this.writeQueues.set(file, next)
    try {
      await next
    } finally {
      if (this.writeQueues.get(file) === next) this.writeQueues.delete(file)
    }
  }
}
