import { randomUUID } from 'node:crypto'
import { MODE_LABELS } from '@shared/types'
import type {
  ApprovalDecision,
  AssistantItem,
  AttachedFile,
  ImageRef,
  Mode,
  ModelInfo,
  SendRequest,
  SendResult,
  ToolItem
} from '@shared/types'
import { extractAttachment, isAttachable } from '../attachments'
import type { ChatManager, ChatSession } from '../chats'
import type { ModelMessage, ModelToolCall } from '../chatTypes'
import type { Checkpoints } from '../checkpoints'
import { AbortedError, hasCapability, isTransientModelError, type ModelClient, type OllamaMessage, type RawToolCall } from '../ollama'
import { isSupportedImageMime, type Store } from '../store'
import { PathError, describeTopLevel, readFileView } from '../workspace'
import { derivePrefix, isAllowlisted } from './allowlist'
import {
  SUMMARY_SYSTEM_PROMPT,
  estimateRenderedTokens,
  estimateTextTokens,
  findSummaryCut,
  renderMessages,
  shortenOldToolResults,
  summaryMessage,
  transcriptForSummary,
  type RenderOptions
} from './context'
import { buildSystemPrompt, isKnownTool, isToolAllowed, toolNamesForMode } from './modes'
import type { ProcessManager } from './processes'
import { blockedWhileHandedOff, delegationNote, rolePlan, toolsForTurn, workerTools } from './roles'
import { getTool } from './tools'
import type { CodebaseIndex } from '../index/indexer'
import { ToolError, type ToolContext, type ToolResult, type WebSearchService } from './tools/types'
import { chooseTurnModel } from './vision'

const MAX_IMAGE_BYTES = 20 * 1024 * 1024
/** Images and documents together; more would fill the context before the turn starts. */
const MAX_ATTACHMENTS = 8
const MAX_FILE_BYTES = 20 * 1024 * 1024
/** Consecutive finished replies with no text and no tool call before the turn stops. */
export const MAX_EMPTY_REPLIES = 5
/** Consecutive dropped connections before the turn stops. A successful reply resets this. */
const MAX_STREAM_FAILURES = 3
/** Refuse the third identical call in a row; small models can get stuck repeating themselves. */
const MAX_IDENTICAL_CALLS = 3
/** Automatic continuation rounds when the step limit is reached, before the turn pauses. */
const MAX_CONTINUATION_ROUNDS = 3
/** How many recent tool calls the fuzzy repetition check looks at. */
const FUZZY_WINDOW = 10
/** Hits of the same call target within the window that make the app warn the model. */
const FUZZY_WARN_HITS = 3
/** Hits of the same call target within the window that stop the turn. */
const FUZZY_STOP_HITS = 5
/** Share of the context window the prompt may fill before older content is compacted. */
const CONTEXT_FILL_LIMIT = 0.75
const UI_OUTPUT_LIMIT = 30_000

interface ActiveTurn {
  abort: AbortController
  approvals: Map<string, (decision: ApprovalDecision) => void>
}

export interface AgentDeps {
  store: Store
  ollama: ModelClient
  chats: ChatManager
  checkpoints: Checkpoints
  processes: ProcessManager
  tempDir: string
  /** The semantic search index of the open project. */
  index?: CodebaseIndex | null
  /** Swaps out the real web search in tests. */
  webSearch?: WebSearchService
  /** Called when the project's allowlist changes. */
  onAllowlistChanged?: (workspace: string) => void
}

function normalizeArguments(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    } catch {
      // Not JSON: treated as no arguments, and the tool reports what is missing.
    }
    return {}
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>
  return {}
}

function normalizeToolCalls(raw: RawToolCall[]): ModelToolCall[] {
  return raw.map((call) => ({ name: call.name.trim(), arguments: normalizeArguments(call.arguments) }))
}

/** Time a tool gets to wind down after the user pressed Stop, before the turn ends without it. */
const STOP_GRACE_MS = 5000

const MAX_MENTION_CHARS = 30_000
const MAX_MENTIONS = 12

/**
 * Paths a message mentions with @path. At least one slash or dot is required,
 * so @everyone and @bob are no mention, while @src/a.ts and @notes.md are.
 */
export function mentionPaths(raw: string): string[] {
  return [...new Set([...raw.matchAll(/(?:^|\s)@((?:[\w\-]+\.)+[\w\-]+|[\w\-]+\/[\w.\-@]+(?:[/@][\w.\-@]+)*)/g)].map((match) => match[1]))].slice(0, MAX_MENTIONS)
}

/**
 * Read the files a message mentions with @path, so the model sees their
 * content without having to fetch it. Files that cannot be read are listed
 * as missing; the message itself is passed through unchanged.
 */
export async function expandMentionFiles(
  workspace: string,
  raw: string
): Promise<{ content: string; missing: string[] }> {
  const mentions = mentionPaths(raw)
  if (mentions.length === 0) return { content: '', missing: [] }
  const parts: string[] = []
  const missing: string[] = []
  for (const mention of mentions) {
    const view = await readFileView(workspace, mention)
    if (view.kind !== 'text') {
      missing.push(mention)
      continue
    }
    const body = view.content.length > MAX_MENTION_CHARS
      ? `${view.content.slice(0, MAX_MENTION_CHARS)}\n[... the rest of the file was left out ...]`
      : view.content
    parts.push(`--- ${mention} ---\n${body}`)
  }
  return { content: parts.join('\n\n'), missing }
}

/**
 * Tools end themselves when the user presses Stop. This is the safety net for
 * one that does not: the Stop button must always work.
 */
export async function stoppable<T>(work: Promise<T>, signal: AbortSignal, graceMs = STOP_GRACE_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  let onAbort: (() => void) | undefined
  const gaveUp = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      timer = setTimeout(() => reject(new ToolError('Stopped.')), graceMs)
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  // If the tool fails after the turn already moved on, that failure has nowhere to go.
  work.catch(() => {})
  try {
    return await Promise.race([work, gaveUp])
  } finally {
    clearTimeout(timer)
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

export /** What to tell the model after a finished reply that did no work. */
function emptyReplyNote(doneReason: string, thinking: string): string {
  if (doneReason === 'length') {
    return 'Your previous reply was cut off before it finished. Continue from there with the next tool call or the rest of the answer.'
  }
  if (thinking) {
    return 'You wrote reasoning but no answer and no tool call. Continue the task: call the next tool, or answer the user.'
  }
  return 'Your previous reply had no text and no tool call. Continue the task: call the next tool, or answer the user.'
}

function titleFromMessage(text: string, hasImages: boolean): string {
  const firstLine = text.trim().split('\n')[0]?.trim() ?? ''
  if (!firstLine) return hasImages ? 'Screenshot' : 'New chat'
  return firstLine.length > 60 ? `${firstLine.slice(0, 57)}...` : firstLine
}

/** Read-only tools: the same target with different arguments (another line range, pattern or directory) is progress, not a loop. */
const READ_ONLY_TOOLS = new Set(['read_file', 'list_dir', 'search_codebase', 'glob', 'search', 'fetch_url', 'web_search'])

/**
 * A key identifying what a tool call acts on: the tool name plus its primary
 * target (the path argument). Tools without a path fall back to their whole
 * arguments, so near-identical edits of the same file still count as repeats
 * while unrelated calls never do. Read-only tools keep their whole arguments
 * in the key: reading the same file at different line ranges is forward
 * progress, and the byte-identical guard still catches the same read coming back.
 */
export function fuzzyCallKey(call: ModelToolCall): string {
  const target = call.arguments.path
  if (!READ_ONLY_TOOLS.has(call.name) && typeof target === 'string' && target.trim()) {
    return `${call.name} ${target.trim()}`
  }
  return `${call.name} ${JSON.stringify(call.arguments)}`
}

/**
 * The user's original request for the session. Taken from the stored
 * messages; when compaction has summarised them away, from the first user
 * bubble, which the UI transcript never drops.
 */
export function originalTask(session: ChatSession): string | null {
  const message = session.data.messages.find((candidate) => candidate.role === 'user' && !candidate.synthetic)
  if (message && message.content.trim()) return message.content
  const item = session.data.items.find((candidate) => candidate.kind === 'user')
  return item?.kind === 'user' ? item.text : null
}

/** Re-pin the original task into the model's context, so compaction or a continuation cannot bury it. */
function pushTaskPin(session: ChatSession, turnId: string): void {
  const task = originalTask(session)
  if (!task) return
  const trimmed = task.length > 2000 ? `${task.slice(0, 2000)}... [truncated]` : task
  session.data.messages.push({
    role: 'user',
    synthetic: 'note',
    turnId,
    content: `[Note from the app: The user's original task, unchanged: "${trimmed}". Stay on this task; do not drift into other work.]`
  })
}

/** What the model is told when the step limit is reached and the turn continues on its own. */
function continuationNote(session: ChatSession, maxSteps: number): string {
  const summary = [...session.data.messages].reverse().find((candidate) => candidate.synthetic === 'summary')
  const state = summary
    ? `Checkpoint state from the latest summary:\n${summary.content}`
    : `No checkpoint summary yet: ${session.data.messages.filter((message) => message.role === 'tool').length} tool calls have run since the conversation started.`
  return `[Note from the app: You reached the ${maxSteps}-step limit for this turn. The turn continues automatically — you are not done. ${state}
Do this: finish the REMAINING items of the task, starting with the PLAN's next step. If everything is done, reply with the final answer.]`
}

/**
 * The agent: runs a turn by calling the model, executing the tools it asks
 * for, feeding the results back, and repeating until the model answers
 * without a tool call.
 */
export class Agent {
  private turns = new Map<string, ActiveTurn>()

  constructor(private readonly deps: AgentDeps) {}

  isRunning(chatId: string): boolean {
    return this.turns.has(chatId)
  }

  stop(chatId: string): void {
    this.turns.get(chatId)?.abort.abort()
  }

  stopAll(): void {
    for (const turn of this.turns.values()) turn.abort.abort()
  }

  respondApproval(approvalId: string, decision: ApprovalDecision): void {
    for (const turn of this.turns.values()) {
      const resolve = turn.approvals.get(approvalId)
      if (resolve) {
        resolve(decision)
        return
      }
    }
  }

  private async models(): Promise<ModelInfo[]> {
    const known = this.deps.ollama.knownModels
    if (known.length > 0) return known
    return (await this.deps.ollama.listModels()).models
  }

  /** Validate a message and start the turn. Resolves as soon as the turn has started. */
  async send(request: SendRequest): Promise<SendResult> {
    const { chats, store } = this.deps
    const session = await chats.get(request.chatId)
    if (!session) return { ok: false, error: 'This chat no longer exists.' }
    if (session.running || this.turns.has(session.id)) {
      return { ok: false, error: 'The agent is still working. Stop it first or wait until it is done.' }
    }
    const expanded = await expandMentionFiles(session.data.meta.workspace, request.text)
    const text = request.text.trim()
    const attachments = request.files ?? []
    if (!text && request.images.length === 0 && attachments.length === 0) return { ok: false, error: 'The message is empty.' }
    if (request.images.length + attachments.length > MAX_ATTACHMENTS) {
      return { ok: false, error: `At most ${MAX_ATTACHMENTS} images and documents can be attached to one message.` }
    }
    for (const file of attachments) {
      if (!isAttachable(file.name)) {
        return { ok: false, error: `"${file.name}" is a compressed archive. Unzip it and attach the documents inside.` }
      }
      const size = Buffer.from(file.dataBase64, 'base64').length
      if (size === 0 || size > MAX_FILE_BYTES) {
        return { ok: false, error: `"${file.name}" is empty or larger than 20 MB.` }
      }
    }

    let models = this.deps.ollama.knownModels
    if (!models.some((model) => model.name === request.model)) {
      const listed = await this.deps.ollama.listModels()
      if (!listed.ok) return { ok: false, error: listed.error ?? 'Ollama could not be reached.' }
      models = listed.models
    }
    const info = models.find((model) => model.name === request.model)
    if (!info) return { ok: false, error: `The model "${request.model}" is not available.` }
    if (!hasCapability(info, 'tools')) {
      return { ok: false, error: `The model "${request.model}" cannot call tools, so it cannot work as an agent.` }
    }

    const images: ImageRef[] = []
    for (const image of request.images) {
      if (!isSupportedImageMime(image.mime)) return { ok: false, error: `Unsupported image type: ${image.mime}` }
      const data = Buffer.from(image.dataBase64, 'base64')
      if (data.length === 0 || data.length > MAX_IMAGE_BYTES) {
        return { ok: false, error: 'An attached image is empty or larger than 20 MB.' }
      }
      images.push(await store.saveImage(session.id, data, image.mime))
    }

    // Documents are stored and read before the turn starts, so a broken file
    // is explained right away instead of halfway through the work.
    const attached: AttachedFile[] = []
    const fileTexts: { name: string; text: string; truncated: boolean }[] = []
    const unreadable: string[] = []
    for (const file of attachments) {
      const data = Buffer.from(file.dataBase64, 'base64')
      const id = await store.saveFile(session.id, file.name, data)
      const extraction = await extractAttachment(file.name, data)
      attached.push({ id, name: file.name, size: data.length, readable: extraction.reason === null })
      if (extraction.reason === null) fileTexts.push({ name: file.name, text: extraction.text, truncated: extraction.truncated })
      else unreadable.push(extraction.reason)
    }

    session.data.mode = request.mode
    session.data.model = request.model
    const turn: ActiveTurn = { abort: new AbortController(), approvals: new Map() }
    this.turns.set(session.id, turn)
    chats.setRunning(session, true, request.model)

    void this.runTurn(session, turn, {
      text,
      images,
      files: attached,
      fileTexts,
      unreadable,
      mode: request.mode,
      model: request.model,
      expandedContent: expanded.content,
      expandedMissing: expanded.missing
    }).catch((error) => {
      console.error('Turn failed unexpectedly:', error)
    })
    return { ok: true }
  }

  private notice(session: ChatSession, turnId: string, level: 'info' | 'warn' | 'error', text: string): void {
    this.deps.chats.addItem(session, { kind: 'notice', id: randomUUID(), turnId, level, text })
  }

  private async runTurn(
    session: ChatSession,
    turn: ActiveTurn,
    input: {
      text: string
      images: ImageRef[]
      files?: AttachedFile[]
      fileTexts?: { name: string; text: string; truncated: boolean }[]
      unreadable?: string[]
      mode: Mode
      model: string
      expandedContent?: string
      expandedMissing?: string[]
    }
  ): Promise<void> {
    const { chats, checkpoints } = this.deps
    const turnId = randomUUID()
    const workspace = session.data.meta.workspace

    try {
      const isFirstMessage = !session.data.items.some((item) => item.kind === 'user')
      chats.addItem(session, {
        kind: 'user',
        id: randomUUID(),
        turnId,
        text: input.text,
        images: input.images,
        files: input.files && input.files.length > 0 ? input.files : undefined,
        mode: input.mode,
        model: input.model
      })
      session.data.messages.push({
        role: 'user',
        content: input.text || (input.images.length > 0 ? 'See the attached image.' : 'See the attached files.'),
        imageIds: input.images.length > 0 ? input.images.map((image) => image.id) : undefined,
        turnId
      })
      // Document contents go to the model as app notes, like @-mentions.
      for (const file of input.fileTexts ?? []) {
        session.data.messages.push({
          role: 'user',
          synthetic: 'note',
          turnId,
          content: `Content of the document "${file.name}" attached by the user${file.truncated ? ' (long parts were left out)' : ''}:\n${file.text}`
        })
      }
      for (const reason of input.unreadable ?? []) {
        session.data.messages.push({ role: 'user', synthetic: 'note', turnId, content: `[Note from the app: ${reason}]` })
      }
      if (isFirstMessage) chats.setTitle(session, titleFromMessage(input.text, input.images.length > 0))
      // @-mentioned files are shown to the model but not pasted into the bubble.
      if (input.expandedContent) {
        session.data.messages.push({
          role: 'user',
          synthetic: 'note',
          turnId,
          content: `Content of the files the user mentioned with @:\n${input.expandedContent}`
        })
      }
      if (input.expandedMissing && input.expandedMissing.length > 0) {
        session.data.messages.push({
          role: 'user',
          synthetic: 'note',
          turnId,
          content: `[Note from the app: the mentioned files ${input.expandedMissing.map((file) => `"${file}"`).join(', ')} could not be read (missing, binary or too large). Ask about them with your file tools if you need them.]`
        })
      }
      await chats.save(session)

      checkpoints.begin(session.id, turnId, workspace)
      let model = input.model
      if (input.images.length > 0) model = await this.applyVisionRule(session, turnId, model)

      await this.stepLoop(session, turn, turnId, input.mode, model)
    } catch (error) {
      if (error instanceof AbortedError || turn.abort.signal.aborted) {
        this.notice(session, turnId, 'info', 'Stopped.')
      } else {
        this.notice(session, turnId, 'error', error instanceof Error ? error.message : String(error))
      }
    } finally {
      try {
        const changed = await checkpoints.finish(session.id, turnId)
        if (changed.length > 0) {
          chats.addItem(session, { kind: 'changes', id: randomUUID(), turnId, files: changed, reverted: false })
        }
      } catch (error) {
        console.error('Could not record the checkpoint:', error)
      }
      this.turns.delete(session.id)
      chats.setRunning(session, false, null)
      await chats.save(session).catch((error) => console.error('Could not save chat:', error))
    }
  }

  /** Apply the vision-switch rule after images entered the conversation. Returns the model to continue with. */
  private async applyVisionRule(session: ChatSession, turnId: string, current: string): Promise<string> {
    const decision = chooseTurnModel({
      current,
      hasNewImages: true,
      models: await this.models(),
      fallback: this.deps.store.state.settings.fallbackVisionModel
    })
    if (decision.switched) {
      this.notice(
        session,
        turnId,
        'info',
        `Switched to ${decision.model} for the rest of this turn because ${current} cannot read images.`
      )
      this.deps.chats.setRunning(session, true, decision.model)
      return decision.model
    }
    if (!decision.canSeeImages) {
      this.notice(
        session,
        turnId,
        'warn',
        `${current} cannot read images, and no installed model has both vision and tools. The image was not shown to the model. Install a model that has both (for example "ollama pull qwen3.5").`
      )
    }
    return current
  }

  private async stepLoop(
    session: ChatSession,
    turn: ActiveTurn,
    turnId: string,
    mode: Mode,
    startModel: string
  ): Promise<void> {
    const { chats, ollama, store } = this.deps
    const signal = turn.abort.signal
    const workspace = session.data.meta.workspace
    const settings = store.state.settings
    const baseSystem = buildSystemPrompt({
      mode,
      workspace,
      topLevel: await describeTopLevel(workspace),
      date: new Date().toDateString()
    })

    let model = startModel
    let emptyReplies = 0
    let streamFailures = 0
    let lastCallKey = ''
    let identicalCalls = 0
    let continuations = 0
    /** Fuzzy repetition window: the targets of the most recent tool calls. */
    const callKeys: string[] = []

    for (let step = 1; ; step++) {
      if (signal.aborted) throw new AbortedError()
      if (step > settings.maxSteps) {
        if (continuations >= MAX_CONTINUATION_ROUNDS) {
          this.notice(
            session,
            turnId,
            'warn',
            `Paused after ${settings.maxSteps} steps and ${MAX_CONTINUATION_ROUNDS} automatic continuations. Send "continue" to let the agent keep going, or raise the step limit in Settings.`
          )
          return
        }
        // The task is not finished and the step limit is not a dead end: re-pin
        // the original task, hand the model the checkpoint state, and keep going.
        continuations++
        this.notice(
          session,
          turnId,
          'info',
          `Step limit reached. Continuing automatically, round ${continuations}/${MAX_CONTINUATION_ROUNDS}...`
        )
        pushTaskPin(session, turnId)
        session.data.messages.push({ role: 'user', synthetic: 'note', turnId, content: continuationNote(session, settings.maxSteps) })
        await chats.save(session)
        step = 0
        continue
      }

      const roles = rolePlan(settings, model, mode)
      const tools = toolsForTurn(mode, roles)
      const system = baseSystem + delegationNote(roles)
      const fixedTokens = estimateTextTokens(system) + estimateTextTokens(JSON.stringify(tools))
      const models = await this.models()
      const renderOptions: RenderOptions = {
        vision: hasCapability(models.find((candidate) => candidate.name === model), 'vision'),
        currentTurnId: turnId
      }
      await this.fitContext(session, turnId, model, renderOptions, fixedTokens, signal)

      // fitContext may replace the message list, so it is read from the session each time.
      const rendered = renderMessages(session.data.messages, renderOptions)
      const estimated = fixedTokens + estimateRenderedTokens(rendered)
      const requestMessages: OllamaMessage[] = [{ role: 'system', content: system }]
      for (const message of rendered) {
        const out: OllamaMessage = { role: message.role, content: message.content }
        if (message.thinking) out.thinking = message.thinking
        if (message.toolCalls) {
          out.tool_calls = message.toolCalls.map((call) => ({ function: { name: call.name, arguments: call.arguments } }))
        }
        if (message.toolName) out.tool_name = message.toolName
        if (message.imageIds) {
          const loaded = await Promise.all(message.imageIds.map((id) => store.readImageBase64(session.id, id)))
          const present = loaded.filter((data): data is string => data !== null)
          if (present.length > 0) out.images = present
        }
        requestMessages.push(out)
      }

      // The assistant bubble is created when the first text arrives, so tool-only steps add no empty bubble.
      let assistantId: string | null = null
      const ensureAssistant = (): string => {
        if (assistantId) return assistantId
        assistantId = randomUUID()
        const item: AssistantItem = {
          kind: 'assistant',
          id: assistantId,
          turnId,
          text: '',
          thinking: '',
          model,
          mode,
          streaming: true
        }
        chats.addItem(session, item)
        return assistantId
      }

      let partialText = ''
      let partialThinking = ''
      let result
      try {
        result = await ollama.chatStream({
          model,
          messages: requestMessages,
          tools,
          numCtx: settings.numCtx,
          signal,
          onDelta: (delta) => {
            partialText += delta.text
            partialThinking += delta.thinking
            chats.appendAssistant(session, ensureAssistant(), delta)
          }
        })
      } catch (error) {
        if (assistantId) chats.patchItem(session, assistantId, { streaming: false })
        const aborted = error instanceof AbortedError || signal.aborted
        // A dropped connection is not the end of the task. Keep any partial reply and ask the model to continue.
        if (!aborted && isTransientModelError(error) && streamFailures < MAX_STREAM_FAILURES) {
          streamFailures++
          if (partialText.trim() || partialThinking.trim()) {
            session.data.messages.push({
              role: 'assistant',
              content: partialText,
              thinking: partialThinking || undefined,
              turnId
            })
            session.data.messages.push({
              role: 'user',
              synthetic: 'note',
              turnId,
              content: 'The connection dropped while you were answering. Continue from where you left off.'
            })
          }
          continue
        }
        if (partialText.trim() || partialThinking.trim()) {
          session.data.messages.push({
            role: 'assistant',
            content: partialText,
            thinking: partialThinking || undefined,
            turnId
          })
        }
        throw error
      }
      streamFailures = 0

      if (result.promptTokens > 0) {
        session.calibration = Math.min(2.5, Math.max(0.5, result.promptTokens / Math.max(1, estimated)))
        chats.setUsage(session, { promptTokens: result.promptTokens + result.outputTokens, numCtx: settings.numCtx })
      }

      const text = result.content.trim()
      const thinking = result.thinking.trim()
      const calls = normalizeToolCalls(result.toolCalls)
      if (assistantId) {
        if (!text && !thinking) chats.removeItem(session, assistantId)
        else chats.patchItem(session, assistantId, { text, thinking, streaming: false })
      }

      if (calls.length === 0 && !text) {
        emptyReplies++
        if (emptyReplies > MAX_EMPTY_REPLIES) {
          this.notice(
            session,
            turnId,
            'warn',
            'The model returned an empty reply several times in a row. Send the message again, or choose another model.'
          )
          return
        }
        // A blank completion repeated on the same prompt tends to stay blank. Record it and ask the model to continue.
        session.data.messages.push({
          role: 'assistant',
          content: thinking || '(no reply)',
          thinking: result.thinking || undefined,
          turnId
        })
        session.data.messages.push({
          role: 'user',
          synthetic: 'note',
          turnId,
          content: emptyReplyNote(result.doneReason, thinking)
        })
        continue
      }

      session.data.messages.push({
        role: 'assistant',
        content: result.content,
        thinking: result.thinking || undefined,
        toolCalls: calls.length > 0 ? calls : undefined,
        turnId
      })

      if (calls.length === 0 && result.doneReason === 'length') {
        emptyReplies++
        if (emptyReplies > MAX_EMPTY_REPLIES) {
          this.notice(
            session,
            turnId,
            'warn',
            'The reply was cut off several times in a row. Raise the context size in Settings, or send "continue".'
          )
          return
        }
        session.data.messages.push({
          role: 'user',
          synthetic: 'note',
          turnId,
          content: emptyReplyNote('length', thinking)
        })
        continue
      }
      emptyReplies = 0

      if (calls.length === 0) {
        if (mode === 'plan' && assistantId) chats.patchItem(session, assistantId, { isPlan: true })
        return
      }

      const stepImages: ImageRef[] = []
      for (const [index, call] of calls.entries()) {
        if (signal.aborted) {
          // Every tool call needs a result, or the stored conversation would be malformed.
          session.data.messages.push({ role: 'tool', toolName: call.name, content: 'Not run: the user stopped the turn.', turnId })
          continue
        }
        const key = `${call.name} ${JSON.stringify(call.arguments)}`
        identicalCalls = key === lastCallKey ? identicalCalls + 1 : 1
        lastCallKey = key
        const repeated = identicalCalls >= MAX_IDENTICAL_CALLS && call.name !== 'read_command_output'

        const outcome = await this.executeTool(session, turn, turnId, mode, call, repeated, roles.code)
        session.data.messages.push({ role: 'tool', toolName: call.name, content: outcome.content, turnId })
        if (outcome.images) stepImages.push(...outcome.images)

        // Fuzzy loop detection: the byte-identical check above only sees exact
        // repeats of the previous call. This one sees the same tool acting on
        // the same target coming back, even as an A/B/A/B alternation.
        // Polling a background command with the same arguments is waiting, not looping.
        if (call.name === 'read_command_output') continue
        const targetKey = fuzzyCallKey(call)
        callKeys.push(targetKey)
        if (callKeys.length > FUZZY_WINDOW) callKeys.shift()
        const hits = callKeys.filter((entry) => entry === targetKey).length
        if (hits >= FUZZY_STOP_HITS) {
          for (const rest of calls.slice(index + 1)) {
            session.data.messages.push({
              role: 'tool',
              toolName: rest.name,
              content: 'Not run: the agent kept repeating this call and the turn was stopped.',
              turnId
            })
          }
          this.notice(
            session,
            turnId,
            'warn',
            `Stopped: ${call.name} has been called on ${targetKey.slice(call.name.length).trim() || 'the same target'} ${hits} times in the last ${FUZZY_WINDOW} calls without moving the task forward. Tell the user what is blocking you, or change approach in your next message.`
          )
          await chats.save(session)
          return
        }
        if (hits === FUZZY_WARN_HITS) {
          session.data.messages.push({
            role: 'user',
            synthetic: 'note',
            turnId,
            content: `[Note from the app: You have called ${call.name} on the same target ${hits} times in the last ${FUZZY_WINDOW} calls and the task is not moving. Change your approach, or state clearly what is blocking you.]`
          })
        }
      }

      if (stepImages.length > 0 && !signal.aborted) {
        session.data.messages.push({
          role: 'user',
          synthetic: 'images',
          content:
            'This is the screenshot from screenshot_page. Look at it carefully and compare it with what the user asked for before you continue.',
          imageIds: stepImages.map((image) => image.id),
          turnId
        })
        model = await this.applyVisionRule(session, turnId, model)
      }

      await chats.save(session)
    }
  }

  private async executeTool(
    session: ChatSession,
    turn: ActiveTurn,
    turnId: string,
    mode: Mode,
    call: ModelToolCall,
    repeated: boolean,
    handsOffCode = false
  ): Promise<ToolResult> {
    const { chats, checkpoints, processes, store } = this.deps
    const workspace = session.data.meta.workspace
    const signal = turn.abort.signal
    const itemId = randomUUID()
    const item: ToolItem = { kind: 'tool', id: itemId, turnId, name: call.name, args: call.arguments, status: 'running' }
    chats.addItem(session, item)

    const context: ToolContext = {
      workspace,
      signal,
      processes,
      tempDir: this.deps.tempDir,
      index: this.deps.index ?? null,
      webSearch: this.deps.webSearch,
      recordBeforeWrite: (absPath) => checkpoints.recordBefore(session.id, turnId, absPath),
      patchItem: (patch) => chats.patchTool(session, itemId, patch),
      saveImage: (data, mime) => store.saveImage(session.id, data, mime),
      requestApproval: async ({ command, cwd, background }) => {
        const approvalId = randomUUID()
        if (isAllowlisted(command, store.project(workspace).allowlist)) {
          // No question is asked, but the card still records what ran and where.
          chats.patchTool(session, itemId, { approval: { id: approvalId, command, cwd, background, allowPrefix: null } })
          return 'run'
        }
        if (signal.aborted) return 'reject'
        const allowPrefix = derivePrefix(command)
        chats.patchTool(session, itemId, {
          status: 'awaiting-approval',
          approval: { id: approvalId, command, cwd, background, allowPrefix }
        })
        const decision = await new Promise<ApprovalDecision>((resolve) => {
          turn.approvals.set(approvalId, resolve)
          signal.addEventListener('abort', () => resolve('reject'), { once: true })
        })
        turn.approvals.delete(approvalId)
        if (decision === 'always' && allowPrefix) {
          store.update((state) => {
            const project = (state.projects[workspace] ??= { allowlist: [], lastChatId: null })
            if (!project.allowlist.includes(allowPrefix)) project.allowlist.push(allowPrefix)
          })
          this.deps.onAllowlistChanged?.(workspace)
        }
        chats.patchTool(session, itemId, { status: decision === 'reject' ? 'rejected' : 'running' })
        return decision === 'always' ? 'run' : decision
      }
    }

    let result: ToolResult
    try {
      if (call.name === 'write_code' || call.name === 'check_work') {
        result = await this.runDelegated(session, turn, turnId, call)
      } else {
        if (!isKnownTool(call.name)) {
          throw new ToolError(`There is no tool named "${call.name}". The available tools are: ${toolNamesForMode(mode).join(', ')}.`)
        }
        if (handsOffCode && blockedWhileHandedOff(call.name)) {
          throw new ToolError('You do not edit files or run commands yourself. Call write_code with the task.')
        }
        if (!isToolAllowed(mode, call.name)) {
          throw new ToolError(
            `${call.name} is not available in ${MODE_LABELS[mode]} mode. Only these tools can be used now: ${toolNamesForMode(mode).join(', ')}.`
          )
        }
        if (repeated) {
          throw new ToolError(
            `You have now made this exact ${call.name} call ${MAX_IDENTICAL_CALLS} times in a row. It was not run again. Use what you already know, try a different approach, or tell the user what is blocking you.`
          )
        }
        const tool = getTool(call.name)
        if (!tool) throw new ToolError(`The tool "${call.name}" is not implemented.`)
        result = await stoppable(tool.run(call.arguments, context), signal)
      }
    } catch (error) {
      if (error instanceof AbortedError) throw error
      if (error instanceof ToolError || error instanceof PathError) {
        result = { content: `Error: ${error.message}`, isError: true }
      } else {
        const message = error instanceof Error ? error.message : String(error)
        result = { content: `Error: ${call.name} failed: ${message}`, isError: true }
      }
    }

    const current = session.data.items.find((candidate) => candidate.id === itemId) as ToolItem | undefined
    const patch: Partial<ToolItem> = {
      status: result.rejected ? 'rejected' : result.isError ? 'error' : 'done'
    }
    // A background command reports its own state later; don't overwrite a summary it already set.
    if (result.summary && !(current?.processId && current.processRunning === false)) patch.summary = result.summary
    if (result.display !== undefined) patch.output = result.display.slice(0, UI_OUTPUT_LIMIT)
    else if (result.isError && !result.rejected && !current?.output) patch.output = result.content
    if (result.images?.length) patch.images = result.images
    chats.patchTool(session, itemId, patch)
    return result
  }

  /**
   * Run a short loop on the coding or checking model. Its tool calls show up as cards.
   * Its own messages stay here and are not added to the conversation the user sees.
   */
  private async runDelegated(session: ChatSession, turn: ActiveTurn, turnId: string, call: ModelToolCall): Promise<ToolResult> {
    const kind = call.name === 'write_code' ? 'code' : 'check'
    const settings = this.deps.store.state.settings
    const model = kind === 'code' ? settings.coderModel : settings.checkerModel
    const notes = typeof call.arguments.task === 'string' ? call.arguments.task : typeof call.arguments.notes === 'string' ? call.arguments.notes : ''
    if (!model) return { content: 'Error: No model is assigned to that job. Choose one in Settings.', isError: true }
    if (!notes.trim()) return { content: `Error: ${call.name} needs a description of the work.`, isError: true }

    const request = [...session.data.messages].reverse().find((message) => message.role === 'user' && !message.synthetic)
    const touched = session.data.items
      .filter((item): item is ToolItem => item.kind === 'tool' && item.turnId === turnId && item.status === 'done')
      .map((item) => item.args.path)
      .filter((filePath): filePath is string => typeof filePath === 'string')
    const prompt =
      kind === 'code'
        ? notes.trim()
        : `The user asked:\n${request?.content ?? ''}\n\nWhat changed:\n${notes.trim()}${touched.length > 0 ? `\n\nFiles touched this turn: ${touched.join(', ')}` : ''}`
    const system =
      kind === 'code'
        ? 'You write and run code in the project folder. Do the task with the tools. When you are finished, reply with a short summary of the files you changed and the commands you ran.'
        : 'You check whether the work matches what the user asked for. You can read files. Reply with what matches and what is still wrong. If nothing is wrong, say that it matches.'
    const tools = workerTools(kind)
    const workerMode: Mode = kind === 'code' ? 'develop' : 'plan'
    const messages: OllamaMessage[] = [
      { role: 'system', content: system },
      { role: 'user', content: prompt }
    ]
    const limit = kind === 'code' ? 8 : 4
    let summary = ''
    let blanks = 0
    try {
      for (let step = 1; step <= limit; step++) {
        if (turn.abort.signal.aborted) throw new AbortedError()
        let result
        try {
          result = await this.deps.ollama.chatStream({
            model,
            messages,
            tools,
            numCtx: settings.numCtx,
            signal: turn.abort.signal
          })
        } catch (error) {
          if (error instanceof AbortedError || turn.abort.signal.aborted) throw error
          if (!isTransientModelError(error) || blanks >= MAX_EMPTY_REPLIES) throw error
          blanks++
          step--
          continue
        }
        const calls = normalizeToolCalls(result.toolCalls)
        summary = result.content.trim() || result.thinking.trim()
        if (calls.length === 0 && !summary) {
          blanks++
          if (blanks > MAX_EMPTY_REPLIES) break
          messages.push({ role: 'assistant', content: '(no reply)' })
          messages.push({ role: 'user', content: 'Your previous reply was empty. Continue the task, then summarise what you did.' })
          step--
          continue
        }
        if (calls.length === 0 && result.doneReason === 'length') {
          blanks++
          if (blanks > MAX_EMPTY_REPLIES) break
          messages.push({ role: 'assistant', content: result.content || summary })
          messages.push({ role: 'user', content: 'Your previous reply was cut off. Continue from where it stopped.' })
          step--
          continue
        }
        blanks = 0
        messages.push({
          role: 'assistant',
          content: result.content,
          tool_calls: calls.length > 0 ? calls.map((inner) => ({ function: { name: inner.name, arguments: inner.arguments } })) : undefined
        })
        if (calls.length === 0) break
        for (const inner of calls) {
          if (turn.abort.signal.aborted) throw new AbortedError()
          const outcome = await this.executeTool(session, turn, turnId, workerMode, inner, false, false)
          messages.push({ role: 'tool', content: outcome.content, tool_name: inner.name })
        }
        if (step === limit && calls.length > 0) summary = summary || 'Stopped: this job reached its step limit.'
      }
    } catch (error) {
      if (error instanceof AbortedError) throw error
      const message = error instanceof Error ? error.message : String(error)
      return { content: `Error: ${message}`, isError: true }
    }
    const text = summary || (kind === 'code' ? 'The coding model finished without a summary.' : 'The checking model finished without a report.')
    return { content: text, display: text }
  }

  /**
   * Keep the prompt inside the context window: first shorten old tool
   * results, then replace the oldest part of the conversation by a summary.
   */
  private async fitContext(
    session: ChatSession,
    turnId: string,
    model: string,
    renderOptions: RenderOptions,
    fixedTokens: number,
    signal: AbortSignal
  ): Promise<void> {
    const { ollama, store } = this.deps
    const numCtx = store.state.settings.numCtx
    const budget = Math.floor(numCtx * CONTEXT_FILL_LIMIT)
    const estimate = (messages: readonly ModelMessage[]): number =>
      Math.ceil((fixedTokens + estimateRenderedTokens(renderMessages(messages, renderOptions))) * session.calibration)

    if (estimate(session.data.messages) <= budget) return

    const shortened = shortenOldToolResults(session.data.messages, 8)
    if (shortened.changed) session.data.messages = shortened.messages
    if (estimate(session.data.messages) <= budget) return

    const keepTailTokens = Math.floor((budget * 0.4) / session.calibration)
    const cut = findSummaryCut(session.data.messages, renderOptions, keepTailTokens)
    if (cut <= 0) return
    const old = session.data.messages.slice(0, cut)
    const recent = session.data.messages.slice(cut)

    let summary = ''
    try {
      summary = await ollama.chatOnce({
        model,
        numCtx,
        signal,
        disableThinking: true,
        messages: [
          { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
          { role: 'user', content: transcriptForSummary(old, Math.floor(numCtx * 0.5 * 3)) }
        ]
      })
    } catch (error) {
      if (error instanceof AbortedError) throw error
      summary = ''
    }
    if (summary.trim()) {
      const count = session.data.messages.filter((message) => message.synthetic === 'summary').length + 1
      session.data.messages = [summaryMessage(summary, turnId, count), ...recent]
      // The compaction may have summarised the original request away: pin it back.
      pushTaskPin(session, turnId)
      this.notice(session, turnId, 'info', "Older parts of this conversation were summarised to fit the model's context window.")
    } else {
      // Summarising failed; dropping the oldest messages is better than letting Ollama cut the prompt blindly.
      session.data.messages = recent
      pushTaskPin(session, turnId)
      this.notice(session, turnId, 'warn', "Older parts of this conversation were dropped to fit the model's context window.")
    }
  }

  /** Undo the file edits of a turn and of every later turn. */
  async revertTurn(chatId: string, turnId: string): Promise<SendResult> {
    const { chats, checkpoints } = this.deps
    const session = await chats.get(chatId)
    if (!session) return { ok: false, error: 'This chat no longer exists.' }
    if (session.running) return { ok: false, error: 'Stop the agent before reverting changes.' }

    const changeItems = session.data.items.filter((item) => item.kind === 'changes')
    const index = changeItems.findIndex((item) => item.turnId === turnId)
    if (index === -1) return { ok: false, error: 'There are no recorded changes for this turn.' }
    // Later turns built on this one, so their edits are undone too, newest first.
    const targets = changeItems.slice(index).filter((item) => !item.reverted).reverse()
    if (targets.length === 0) return { ok: true }

    try {
      const restored = await checkpoints.revert(
        chatId,
        targets.map((item) => item.turnId),
        session.data.meta.workspace
      )
      for (const item of targets) chats.patchItem(session, item.id, { reverted: true })
      session.data.messages.push({
        role: 'user',
        synthetic: 'note',
        turnId,
        content: `[Note from the app: the user reverted earlier file changes. These files are back to the state they had before: ${restored.join(', ')}. Read them again before relying on their content.]`
      })
      await chats.save(session)
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
}
