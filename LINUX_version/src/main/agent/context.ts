import type { ModelMessage, ModelToolCall } from '../chatTypes'
import { truncateMiddle } from './tools/types'

/** Rough cost of one image for a vision model. */
export const IMAGE_TOKENS = 1500
const CHARS_PER_TOKEN = 3.3
const MESSAGE_OVERHEAD_TOKENS = 6

/** Images are only sent for the most recent messages that carry them. */
const MAX_IMAGE_MESSAGES = 3
const OLD_TOOL_RESULT_KEEP_CHARS = 400
const OLD_TOOL_RESULT_MIN_CHARS = 900

export function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN)
}

/** A message in the shape sent to the model, before images are loaded from disk. */
export interface RenderedMessage {
  role: 'user' | 'assistant' | 'tool'
  content: string
  thinking?: string
  toolCalls?: ModelToolCall[]
  toolName?: string
  imageIds?: string[]
}

export interface RenderOptions {
  /** Whether the model that will receive the messages can read images. */
  vision: boolean
  /** Thinking text is only passed back for the turn in progress. */
  currentTurnId: string
}

/**
 * Turn stored messages into what the model receives. Images become text
 * placeholders when the model cannot read them or when they are old.
 */
export function renderMessages(messages: readonly ModelMessage[], options: RenderOptions): RenderedMessage[] {
  const imageIndexes = messages.map((message, index) => (message.imageIds?.length ? index : -1)).filter((i) => i >= 0)
  const keepImages = new Set(imageIndexes.slice(-MAX_IMAGE_MESSAGES))

  return messages.map((message, index) => {
    const rendered: RenderedMessage = { role: message.role, content: message.content }
    if (message.toolCalls?.length) rendered.toolCalls = message.toolCalls
    if (message.toolName) rendered.toolName = message.toolName
    if (message.thinking && message.turnId === options.currentTurnId) rendered.thinking = message.thinking

    const count = message.imageIds?.length ?? 0
    if (count > 0) {
      const subject = count === 1 ? 'An image was' : `${count} images were`
      if (!options.vision) {
        rendered.content += `\n[${subject} attached here, but the current model cannot read images.]`
      } else if (!keepImages.has(index)) {
        rendered.content += `\n[${subject} attached here earlier and removed to save context.]`
      } else {
        rendered.imageIds = message.imageIds
      }
    }
    return rendered
  })
}

export function estimateRenderedTokens(messages: readonly RenderedMessage[]): number {
  let total = 0
  for (const message of messages) {
    total += MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(message.content)
    if (message.thinking) total += estimateTextTokens(message.thinking)
    if (message.toolCalls) total += estimateTextTokens(JSON.stringify(message.toolCalls))
    if (message.imageIds) total += message.imageIds.length * IMAGE_TOKENS
  }
  return total
}

/**
 * First, cheap stage of making room: shorten tool results that are no longer
 * recent. The model has already acted on them.
 */
export function shortenOldToolResults(
  messages: readonly ModelMessage[],
  keepRecent: number
): { messages: ModelMessage[]; changed: boolean } {
  let changed = false
  const cutoff = messages.length - keepRecent
  const result = messages.map((message, index) => {
    if (index >= cutoff || message.role !== 'tool' || message.content.length < OLD_TOOL_RESULT_MIN_CHARS) return message
    changed = true
    return {
      ...message,
      content: `${message.content.slice(0, OLD_TOOL_RESULT_KEEP_CHARS)}\n[... the rest of this older tool result was removed to save context ...]`
    }
  })
  return { messages: result, changed }
}

/**
 * Find where to cut the history for summarising: everything before the
 * returned index is summarised, the rest is kept verbatim. The cut never
 * lands on a tool result, so tool calls stay together with their results.
 * Returns 0 when there is nothing sensible to summarise.
 */
export function findSummaryCut(
  messages: readonly ModelMessage[],
  options: RenderOptions,
  keepTailTokens: number
): number {
  const rendered = renderMessages(messages, options)
  let tail = 0
  let cut = messages.length
  for (let index = messages.length - 1; index >= 0; index--) {
    tail += estimateRenderedTokens([rendered[index]])
    if (tail > keepTailTokens) break
    if (messages[index].role !== 'tool') cut = index
  }
  // Always keep at least the last message that starts a step.
  if (cut === messages.length) {
    for (let index = messages.length - 1; index > 0; index--) {
      if (messages[index].role !== 'tool') {
        cut = index
        break
      }
    }
  }
  return cut >= messages.length ? 0 : cut
}

/** Plain-text transcript of messages, as input for the summarising call. */
export function transcriptForSummary(messages: readonly ModelMessage[], maxChars: number): string {
  const parts = messages.map((message) => {
    const body = truncateMiddle(message.content.trim(), 1500, 0.6)
    if (message.role === 'user') {
      const label = message.synthetic === 'summary' ? 'EARLIER SUMMARY' : 'USER'
      const images = message.imageIds?.length ? ` [attached ${message.imageIds.length} image(s)]` : ''
      return `${label}:${images} ${body}`
    }
    if (message.role === 'tool') return `RESULT OF ${message.toolName ?? 'tool'}: ${body}`
    const calls = (message.toolCalls ?? [])
      .map((call) => `[called ${call.name} ${truncateMiddle(JSON.stringify(call.arguments), 300, 0.7)}]`)
      .join(' ')
    return `AGENT: ${[body, calls].filter(Boolean).join(' ')}`
  })
  return truncateMiddle(parts.join('\n\n'), maxChars, 0.4)
}

export const SUMMARY_SYSTEM_PROMPT = `You compress the history of a session between a user and a coding agent so the agent can continue with less text. The summary is a checkpoint: the agent resumes from it, often after the original messages are gone, so it must carry everything needed to continue without guessing. Write these five parts, in this order, as plain text, at most 400 words in total:
1. TASK: the user's original request, as close to verbatim as you can, with its exact requirements and preferences.
2. DONE: what has been completed so far: files created or changed and what each contains, commands run and their results.
3. REMAINING: what still has to be done for the task. List every unfinished item.
4. PLAN: the single next step the agent should take to make progress.
5. SUMMARIES: how many times the conversation has been summarised so far. If you cannot know it, write the highest number you saw in an earlier summary, plus one.
Be specific: keep file paths, command names, ports, ids of running background commands and error messages. Do not add advice or anything that did not happen.`

/**
 * The stored checkpoint summary. The count of summarisations is carried
 * forward so the next summary can keep counting.
 */
export function summaryMessage(summary: string, turnId: string, count: number): ModelMessage {
  return {
    role: 'user',
    synthetic: 'summary',
    turnId,
    content: `[Summary of the earlier conversation, written automatically because the context window was full. This is summary number ${count} for this conversation.]\n${summary.trim()}`
  }
}
