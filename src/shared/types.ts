/** Types shared by the main process, the preload bridge and the renderer. */

export type Mode = 'plan' | 'develop' | 'debug'

export const MODES: readonly Mode[] = ['plan', 'develop', 'debug']

export const MODE_LABELS: Record<Mode, string> = {
  plan: 'Plan',
  develop: 'Develop',
  debug: 'Debug'
}

export const MODE_DESCRIPTIONS: Record<Mode, string> = {
  plan: 'Look around and write a plan first. Nothing gets changed.',
  develop: 'Build what you describe, then check that it works.',
  debug: 'Find what is going wrong, then fix it.'
}

// ---------------------------------------------------------------- models

export type ProviderId = 'ollama' | 'openai' | 'anthropic' | 'deepseek' | 'mistral' | 'google' | 'grok'

/** A program on this Mac that serves local models. */
export type LocalRuntime = 'ollama' | 'lmstudio' | 'mlx'

export const LOCAL_RUNTIMES: readonly { id: LocalRuntime; label: string; host: string }[] = [
  { id: 'ollama', label: 'Ollama', host: 'http://localhost:11434' },
  { id: 'lmstudio', label: 'LM Studio', host: 'http://localhost:1234/v1' },
  { id: 'mlx', label: 'MLX', host: 'http://localhost:8080/v1' }
]

export const API_PROVIDERS: { id: Exclude<ProviderId, 'ollama'>; label: string }[] = [
  { id: 'openai', label: 'OpenAI' },
  { id: 'anthropic', label: 'Anthropic' },
  { id: 'deepseek', label: 'DeepSeek' },
  { id: 'mistral', label: 'Mistral' },
  { id: 'google', label: 'Google' },
  { id: 'grok', label: 'Grok' }
]

export interface ModelInfo {
  name: string
  /** Where the model runs. Missing means a local Ollama model. */
  provider?: ProviderId
  sizeBytes: number
  parameterSize: string
  quantization: string
  /** Capability names, e.g. "completion", "tools", "vision", "thinking". */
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
  /** Which local program serves the models on this Mac. */
  localRuntime: LocalRuntime
  /** Context window requested from Ollama, in tokens. */
  numCtx: number
  /** Maximum number of model calls in one turn before the agent pauses. */
  maxSteps: number
  /** Model used for a turn when images are involved and the selected model cannot read them. */
  fallbackVisionModel: string | null
  /**
   * Models the user has switched on, as stored names (`coder`, `openai/gpt-4.1`).
   * Null means every local Ollama model is on and no API model is.
   */
  enabledModelIds: string[] | null
  /** Model that writes code and runs commands. Null means the model that talks to you does it. */
  coderModel: string | null
  /** Model that checks the result against the request. Null means that separate check is skipped. */
  checkerModel: string | null
  /** Model used to embed the codebase for semantic search. Null means pick one automatically. */
  embeddingModel: string | null
  theme: 'light' | 'dark'
}

export const DEFAULT_SETTINGS: Settings = {
  ollamaHost: 'http://localhost:11434',
  localRuntime: 'ollama',
  // 128K, not more: compaction fires at 75% of this (~96K tokens), so the
  // original task stays in the model's context instead of being buried.
  numCtx: 131072,
  // 60 model calls per turn before the agent continues automatically (up to
  // 3 continuation rounds), then pauses and asks.
  maxSteps: 60,
  fallbackVisionModel: null,
  enabledModelIds: null,
  coderModel: null,
  checkerModel: null,
  embeddingModel: null,
  theme: 'light'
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

/** A document attached to a message; the app reads its text and shows it as a chip. */
export interface NewFile {
  name: string
  mime: string
  size: number
  dataBase64: string
}

/** An attached document as the chat shows it after the turn was sent. */
export interface AttachedFile {
  id: string
  name: string
  size: number
  /** False when the file could not be read; the chip then says why on hover. */
  readable: boolean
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
  /** Documents attached to the message. */
  files?: AttachedFile[]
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
  files?: NewFile[]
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

// ------------------------------------------------------------ codebase index

/** State of the semantic search index for the open project. */
export type CodebaseIndexStatus =
  | { state: 'off'; message: string }
  | { state: 'probing'; message: string }
  | { state: 'building'; done: number; total: number; message: string }
  | { state: 'ready'; done: number; total: number; message: string }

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
  | { type: 'index-status'; status: CodebaseIndexStatus }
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
  /** Which API providers have a key saved. The key itself never leaves the main process. */
  providerKeys: Partial<Record<ProviderId, boolean>>
}

export interface WorkspaceState {
  workspace: string
  chats: ChatMeta[]
  lastChatId: string | null
  allowlist: string[]
}
