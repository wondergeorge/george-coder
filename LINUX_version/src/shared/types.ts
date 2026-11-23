/** Types shared by the main process, the preload bridge and the renderer. */

export type Mode = 'plan' | 'develop' | 'debug'

export const MODES: readonly Mode[] = ['plan', 'develop', 'debug']

export const MODE_LABELS: Record<Mode, string> = {
  plan: 'Plan',
  develop: 'Develop',
  debug: 'Debug'
}

export const MODE_DESCRIPTIONS: Record<Mode, string> = {
  plan: 'Reads the project and writes a plan. Changes nothing.',
  develop: 'Builds what you ask for, then checks its own work.',
  debug: 'Finds the cause of a bug with evidence before fixing it.'
}

// ---------------------------------------------------------------- models

export interface ModelInfo {
  name: string
  sizeBytes: number
  parameterSize: string
  quantization: string
  /** Ollama capability names, e.g. "completion", "tools", "vision", "thinking". */
  capabilities: string[]
  contextLength: number | null
}

export interface ModelListResult {
  ok: boolean
  host: string
  models: ModelInfo[]
  error?: string
}

// -------------------------------------------------------------- settings

export interface Settings {
  ollamaHost: string
  /** Context window requested from Ollama, in tokens. */
  numCtx: number
  /** Maximum number of model calls in one turn before the agent pauses. */
  maxSteps: number
  /** Model used for a turn when images are involved and the selected model cannot read them. */
  fallbackVisionModel: string | null
}

export const DEFAULT_SETTINGS: Settings = {
  ollamaHost: 'http://localhost:11434',
  numCtx: 32768,
  maxSteps: 40,
  fallbackVisionModel: null
}

// ------------------------------------------------------------- workspace

export interface DirEntry {
  name: string
  /** Path relative to the project folder, with forward slashes. */
  path: string
  isDir: boolean
}

export type FileView =
  | { kind: 'text'; path: string; content: string; size: number }
  | { kind: 'image'; path: string; dataUrl: string; size: number }
  | { kind: 'binary'; path: string; size: number }
  | { kind: 'too-large'; path: string; size: number }
  | { kind: 'missing'; path: string }

// ------------------------------------------------------------------ chat

export interface ImageRef {
  id: string
  mime: string
}

export interface NewImage {
  mime: string
  dataBase64: string
}

export type ToolStatus = 'running' | 'awaiting-approval' | 'done' | 'error' | 'rejected'

export type ApprovalDecision = 'run' | 'always' | 'reject' | 'terminal'

export interface ApprovalInfo {
  id: string
  command: string
  /** Absolute working directory the command will run in. */
  cwd: string
  background: boolean
  /** Command prefix that "Always allow" would add to the project's allowlist, if one can be derived. */
  allowPrefix: string | null
}

export interface UserItem {
  kind: 'user'
  id: string
  turnId: string
  text: string
  images: ImageRef[]
  mode: Mode
  model: string
}

export interface AssistantItem {
  kind: 'assistant'
  id: string
  turnId: string
  text: string
  thinking: string
  model: string
  mode: Mode
  streaming: boolean
  /** Set on the final answer of a Plan-mode turn; the UI offers "Build this plan". */
  isPlan?: boolean
}

export interface ToolItem {
  kind: 'tool'
  id: string
  turnId: string
  name: string
  args: Record<string, unknown>
  status: ToolStatus
  /** One-line outcome, e.g. "exit 0" or "42 lines". */
  summary?: string
  /** Text shown when the card is expanded (command output, search hits, ...). */
  output?: string
  images?: ImageRef[]
  approval?: ApprovalInfo
  /** Set for background commands. */
  processId?: string
  processRunning?: boolean
}

export interface NoticeItem {
  kind: 'notice'
  id: string
  turnId?: string
  level: 'info' | 'warn' | 'error'
  text: string
}

export interface ChangedFile {
  path: string
  status: 'added' | 'modified' | 'deleted'
}

export interface ChangesItem {
  kind: 'changes'
  id: string
  turnId: string
  files: ChangedFile[]
  reverted: boolean
}

export type ChatItem = UserItem | AssistantItem | ToolItem | NoticeItem | ChangesItem

export interface Usage {
  promptTokens: number
  numCtx: number
}

export interface ChatMeta {
  id: string
  title: string
  workspace: string
  createdAt: number
  updatedAt: number
}

export interface ChatSnapshot extends ChatMeta {
  mode: Mode
  model: string | null
  items: ChatItem[]
  running: boolean
  /** Model actually running the current turn (may differ from the selected one after a vision switch). */
  activeModel: string | null
  /** When the turn in progress started (ms since epoch); null while idle. */
  runningSince: number | null
  usage: Usage | null
}

export interface SendRequest {
  chatId: string
  text: string
  images: NewImage[]
  mode: Mode
  model: string
}

export interface SendResult {
  ok: boolean
  error?: string
}

export interface TurnDiff {
  path: string
  before: string | null
  after: string | null
  binary: boolean
}

// ---------------------------------------------------------------- events

export type AgentEvent =
  | { type: 'item-added'; chatId: string; item: ChatItem }
  | { type: 'item-patched'; chatId: string; id: string; patch: Partial<ChatItem> }
  | { type: 'item-removed'; chatId: string; id: string }
  | { type: 'assistant-delta'; chatId: string; id: string; text: string; thinking: string }
  | { type: 'turn-state'; chatId: string; running: boolean; activeModel: string | null; runningSince: number | null }
  | { type: 'usage'; chatId: string; usage: Usage }
  | { type: 'chat-meta'; meta: ChatMeta }
  | { type: 'workspace-changed'; dirs: string[]; files: string[] }
  | { type: 'menu'; action: 'open-folder' | 'new-chat' | 'settings' }

// ------------------------------------------------------------- bootstrap

export interface Bootstrap {
  settings: Settings
  workspace: string | null
  recentWorkspaces: string[]
  lastMode: Mode
  lastModel: string | null
  /** Base URL for chat images, e.g. "app://chat-image". */
  imageBaseUrl: string
}

export interface WorkspaceState {
  workspace: string
  chats: ChatMeta[]
  lastChatId: string | null
  allowlist: string[]
}
