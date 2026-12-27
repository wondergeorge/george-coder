import type { ImageRef, ToolItem } from '@shared/types'
import type { ToolKind, ToolName } from '../modes'
import type { ProcessManager } from '../processes'
import type { CodebaseIndex } from '../../index/indexer'

/** The query part of the web_search tool; tests replace it, the app talks to the internet. */
export type WebSearchService = (query: string, apiKey?: string) => Promise<{ title: string; url: string; snippet: string }[]>

/** An error whose message is meant for the model: it explains what went wrong and what to do instead. */
export class ToolError extends Error {}

export interface ToolResult {
  /** What the model receives. */
  content: string
  isError?: boolean
  /** The user declined the action; the card shows "rejected" rather than an error. */
  rejected?: boolean
  /** One-line outcome for the tool card. */
  summary?: string
  /** Text for the expanded tool card. Defaults to nothing. */
  display?: string
  /** Images produced by the tool; they are shown in the chat and passed to the model. */
  images?: ImageRef[]
}

export type ShellApproval = 'run' | 'reject' | 'terminal'

export interface ToolContext {
  /** Canonical absolute path of the project folder. */
  workspace: string
  signal: AbortSignal
  processes: ProcessManager
  /** Record a file's current content before it is modified, so the turn can be undone. */
  recordBeforeWrite(absPath: string): Promise<void>
  /** Ask the user to approve a shell command. Resolves immediately for allowlisted commands. */
  requestApproval(request: { command: string; cwd: string; background: boolean }): Promise<ShellApproval>
  /** Update this call's card in the chat. */
  patchItem(patch: Partial<ToolItem>): void
  saveImage(data: Buffer, mime: string): Promise<ImageRef>
  /** Folder for temporary files (scripts handed to Terminal). */
  tempDir: string
  /** The semantic search index, when the app has one. May be null in tests. */
  index: CodebaseIndex | null
  /** Swaps out the real web search in tests. */
  webSearch?: WebSearchService
}

export interface JsonSchemaProperty {
  type: 'string' | 'number' | 'integer' | 'boolean'
  description: string
}

export interface ToolDef {
  name: ToolName
  kind: ToolKind
  description: string
  parameters: {
    type: 'object'
    properties: Record<string, JsonSchemaProperty>
    required: string[]
  }
  run(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult>
}

// ----------------------------------------------------------- arg helpers
// Small models are sloppy with argument types, so these coerce where it is safe.

export function stringArg(args: Record<string, unknown>, name: string): string {
  const value = args[name]
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  throw new ToolError(`Missing required argument "${name}" (a string).`)
}

export function optionalStringArg(args: Record<string, unknown>, name: string): string | undefined {
  const value = args[name]
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  throw new ToolError(`Argument "${name}" must be a string.`)
}

export function optionalNumberArg(args: Record<string, unknown>, name: string): number | undefined {
  const value = args[name]
  if (value === undefined || value === null || value === '') return undefined
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) throw new ToolError(`Argument "${name}" must be a number.`)
  return parsed
}

export function optionalBooleanArg(args: Record<string, unknown>, name: string): boolean | undefined {
  const value = args[name]
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  throw new ToolError(`Argument "${name}" must be true or false.`)
}

/** Keep the start and the end of long text; the end usually holds the error. */
export function truncateMiddle(text: string, maxChars: number, headShare = 0.3): string {
  if (text.length <= maxChars) return text
  const head = Math.floor(maxChars * headShare)
  const tail = maxChars - head
  const omitted = text.length - maxChars
  return `${text.slice(0, head)}\n[... ${omitted} characters omitted ...]\n${text.slice(text.length - tail)}`
}
