import type { ChatItem, ChatMeta, Mode } from '@shared/types'

export interface ModelToolCall {
  name: string
  arguments: Record<string, unknown>
}

/**
 * One message of the conversation as the model sees it. Kept separately from the
 * UI transcript (`ChatItem`) so context trimming can rewrite it without touching
 * what the user sees.
 */
export interface ModelMessage {
  role: 'user' | 'assistant' | 'tool'
  content: string
  thinking?: string
  toolCalls?: ModelToolCall[]
  /** For role "tool": the name of the tool that produced this result. */
  toolName?: string
  /** Ids of images stored with the chat; resolved to base64 when the request is built. */
  imageIds?: string[]
  turnId: string
  /** Marks messages inserted by the app rather than typed by the user. */
  synthetic?: 'summary' | 'images' | 'note'
}

export interface ChatData {
  meta: ChatMeta
  mode: Mode
  model: string | null
  items: ChatItem[]
  messages: ModelMessage[]
}
