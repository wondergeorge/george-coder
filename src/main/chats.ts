import type {
  AgentEvent,
  AssistantItem,
  ChatItem,
  ChatMeta,
  ChatSnapshot,
  Mode,
  ToolItem,
  Usage
} from '@shared/types'
import type { ChatData } from './chatTypes'
import type { Store } from './store'

const DELTA_FLUSH_MS = 40
const SAVE_DEBOUNCE_MS = 1500

/** A chat held in memory: the persisted data plus the state of a turn in progress. */
export class ChatSession {
  running = false
  activeModel: string | null = null
  runningSince: number | null = null
  usage: Usage | null = null
  /** Ratio of real prompt tokens to our estimate, learned from the last response. */
  calibration = 1

  constructor(public data: ChatData) {}

  get id(): string {
    return this.data.meta.id
  }
}

/** Repair a chat that was saved while a turn was in progress (the app quit or crashed). */
function sanitizeLoaded(data: ChatData): ChatData {
  data.items = (data.items ?? []).map((item): ChatItem => {
    if (item.kind === 'assistant' && item.streaming) return { ...item, streaming: false }
    if (item.kind === 'tool') {
      const interrupted = item.status === 'running' || item.status === 'awaiting-approval'
      return {
        ...item,
        status: interrupted ? 'error' : item.status,
        summary: interrupted ? 'interrupted' : item.summary,
        processRunning: false
      }
    }
    return item
  })
  data.messages = data.messages ?? []
  return data
}

/**
 * Owns the open chats. Every change to a chat's transcript goes through here
 * so it is both kept in memory and announced to the renderer.
 */
export class ChatManager {
  private sessions = new Map<string, ChatSession>()
  private pendingDeltas = new Map<string, { chatId: string; id: string; text: string; thinking: string }>()
  private deltaTimer: NodeJS.Timeout | null = null
  private saveTimers = new Map<string, NodeJS.Timeout>()

  constructor(
    private readonly store: Store,
    private readonly emit: (event: AgentEvent) => void
  ) {}

  list(workspace: string): Promise<ChatMeta[]> {
    return this.store.listChatMetas(workspace)
  }

  async create(workspace: string, mode: Mode, model: string | null): Promise<ChatSession> {
    const now = Date.now()
    const session = new ChatSession({
      meta: { id: this.store.newChatId(), title: 'New chat', workspace, createdAt: now, updatedAt: now },
      mode,
      model,
      items: [],
      messages: []
    })
    this.sessions.set(session.id, session)
    return session
  }

  async get(chatId: string): Promise<ChatSession | null> {
    const existing = this.sessions.get(chatId)
    if (existing) return existing
    const data = await this.store.readChat(chatId)
    if (!data) return null
    const session = new ChatSession(sanitizeLoaded(data))
    this.sessions.set(chatId, session)
    return session
  }

  async delete(chatId: string): Promise<void> {
    const timer = this.saveTimers.get(chatId)
    if (timer) clearTimeout(timer)
    this.saveTimers.delete(chatId)
    this.sessions.delete(chatId)
    await this.store.deleteChat(chatId)
  }

  snapshot(session: ChatSession): ChatSnapshot {
    return {
      ...session.data.meta,
      mode: session.data.mode,
      model: session.data.model,
      items: session.data.items,
      running: session.running,
      activeModel: session.activeModel,
      runningSince: session.runningSince,
      usage: session.usage
    }
  }

  // ------------------------------------------------------------ transcript

  addItem(session: ChatSession, item: ChatItem): void {
    this.flushDeltas()
    session.data.items.push(item)
    this.emit({ type: 'item-added', chatId: session.id, item })
  }

  patchItem(session: ChatSession, id: string, patch: Partial<ChatItem>): void {
    this.flushDeltas()
    const index = session.data.items.findIndex((item) => item.id === id)
    if (index === -1) return
    session.data.items[index] = { ...session.data.items[index], ...patch } as ChatItem
    this.emit({ type: 'item-patched', chatId: session.id, id, patch })
    // Background commands keep patching their card after the turn has ended.
    if (!session.running) this.scheduleSave(session)
  }

  patchTool(session: ChatSession, id: string, patch: Partial<ToolItem>): void {
    this.patchItem(session, id, patch)
  }

  removeItem(session: ChatSession, id: string): void {
    this.flushDeltas()
    const index = session.data.items.findIndex((item) => item.id === id)
    if (index === -1) return
    session.data.items.splice(index, 1)
    this.emit({ type: 'item-removed', chatId: session.id, id })
  }

  /** Append streamed text to an assistant item. Events to the renderer are batched. */
  appendAssistant(session: ChatSession, id: string, delta: { text: string; thinking: string }): void {
    const item = session.data.items.find((candidate) => candidate.id === id) as AssistantItem | undefined
    if (!item || item.kind !== 'assistant') return
    item.text += delta.text
    item.thinking += delta.thinking
    const key = `${session.id}/${id}`
    const pending = this.pendingDeltas.get(key)
    if (pending) {
      pending.text += delta.text
      pending.thinking += delta.thinking
    } else {
      this.pendingDeltas.set(key, { chatId: session.id, id, text: delta.text, thinking: delta.thinking })
    }
    this.deltaTimer ??= setTimeout(() => this.flushDeltas(), DELTA_FLUSH_MS)
  }

  private flushDeltas(): void {
    if (this.deltaTimer) clearTimeout(this.deltaTimer)
    this.deltaTimer = null
    if (this.pendingDeltas.size === 0) return
    for (const delta of this.pendingDeltas.values()) {
      this.emit({ type: 'assistant-delta', ...delta })
    }
    this.pendingDeltas.clear()
  }

  // ----------------------------------------------------------------- state

  setRunning(session: ChatSession, running: boolean, activeModel: string | null): void {
    // The model can change during a turn (vision switch); the turn's start time stays.
    session.runningSince = running ? (session.runningSince ?? Date.now()) : null
    session.running = running
    session.activeModel = running ? activeModel : null
    this.emit({ type: 'turn-state', chatId: session.id, running, activeModel: session.activeModel, runningSince: session.runningSince })
  }

  setUsage(session: ChatSession, usage: Usage): void {
    session.usage = usage
    this.emit({ type: 'usage', chatId: session.id, usage })
  }

  setTitle(session: ChatSession, title: string): void {
    session.data.meta.title = title
    this.emit({ type: 'chat-meta', meta: session.data.meta })
  }

  // ----------------------------------------------------------- persistence

  async save(session: ChatSession): Promise<void> {
    const timer = this.saveTimers.get(session.id)
    if (timer) clearTimeout(timer)
    this.saveTimers.delete(session.id)
    // A chat nobody has written in is not worth keeping.
    if (session.data.items.length === 0) return
    if (!this.sessions.has(session.id)) return
    session.data.meta.updatedAt = Date.now()
    await this.store.writeChat(session.data)
    this.emit({ type: 'chat-meta', meta: session.data.meta })
  }

  private scheduleSave(session: ChatSession): void {
    if (this.saveTimers.has(session.id)) return
    this.saveTimers.set(
      session.id,
      setTimeout(() => {
        this.saveTimers.delete(session.id)
        void this.save(session).catch((error) => console.error('Could not save chat:', error))
      }, SAVE_DEBOUNCE_MS)
    )
  }

  async saveAll(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((session) => this.save(session).catch(() => {})))
  }
}
