import type {
  AgentEvent,
  ApprovalDecision,
  Bootstrap,
  CodebaseIndexStatus,
  ChatMeta,
  ChatSnapshot,
  DirEntry,
  FileView,
  Mode,
  ModelListResult,
  ProviderId,
  SendRequest,
  SendResult,
  Settings,
  TurnDiff,
  WorkspaceState
} from './types'

/** The bridge exposed to the renderer as `window.api`. Every call goes over IPC to the main process. */
export interface Api {
  getBootstrap(): Promise<Bootstrap>

  /** Shows the folder picker. Resolves to null when the user cancels. */
  pickWorkspace(): Promise<WorkspaceState | null>
  openWorkspace(path: string): Promise<WorkspaceState>
  closeWorkspace(): Promise<void>
  listDir(relPath: string): Promise<DirEntry[]>
  readFile(relPath: string): Promise<FileView>

  /** State of the semantic search index for the open project. */
  getIndexStatus(): Promise<CodebaseIndexStatus>
  /** Project files whose path contains `query`, for @-mentions. */
  searchFiles(query: string): Promise<string[]>

  listModels(): Promise<ModelListResult>
  updateSettings(patch: Partial<Settings>): Promise<Settings>
  /** Save or clear an API key. The key is not returned. */
  setApiKey(provider: ProviderId, key: string): Promise<boolean>
  /** Fetch the models a saved key can use. */
  fetchProviderModels(provider: ProviderId): Promise<ModelListResult>
  rememberSelection(mode: Mode, model: string | null): Promise<void>
  removeAllowlistEntry(prefix: string): Promise<string[]>
  /** Replace the project's command allowlist. Each entry is stored as a safe prefix. */
  setAllowlist(prefixes: string[]): Promise<string[]>
  getAllowlist(): Promise<string[]>

  listChats(): Promise<ChatMeta[]>
  createChat(): Promise<ChatSnapshot>
  loadChat(chatId: string): Promise<ChatSnapshot | null>
  deleteChat(chatId: string): Promise<void>

  sendMessage(request: SendRequest): Promise<SendResult>
  stopTurn(chatId: string): Promise<void>
  respondApproval(approvalId: string, decision: ApprovalDecision): Promise<void>
  stopProcess(processId: string): Promise<void>
  openInTerminal(command: string, cwd: string): Promise<void>

  revertTurn(chatId: string, turnId: string): Promise<SendResult>
  getTurnDiff(chatId: string, turnId: string, path: string): Promise<TurnDiff | null>

  onEvent(listener: (event: AgentEvent) => void): () => void
}

export const IPC_EVENT_CHANNEL = 'agent:event'
