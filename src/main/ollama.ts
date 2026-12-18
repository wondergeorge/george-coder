import { Ollama } from 'ollama'
import type { Message, Tool } from 'ollama'
import { Agent as HttpAgent, fetch as undiciFetch } from 'undici'
import type { ModelInfo, ModelListResult } from '@shared/types'

export type OllamaMessage = Message
export type OllamaTool = Tool

/**
 * Connection settings without idle time limits. A local model can stay silent for many minutes
 * while it loads or writes a long tool call, and the default limits end the request after five.
 */
const patientDispatcher = new HttpAgent({ headersTimeout: 0, bodyTimeout: 0 })

/**
 * How long the model stays loaded after a call. The server default is five minutes, which is
 * shorter than a long command or an approval, and the next call then comes back empty.
 */
const MODEL_KEEP_ALIVE = '1h'
const STREAM_ATTEMPTS = 3

/** Thrown when a request was cancelled through its AbortSignal. */
export class AbortedError extends Error {
  constructor() {
    super('Stopped.')
    this.name = 'AbortedError'
  }
}

export interface RawToolCall {
  name: string
  arguments: unknown
}

export interface ChatStreamResult {
  content: string
  thinking: string
  toolCalls: RawToolCall[]
  promptTokens: number
  outputTokens: number
  doneReason: string
}

export interface ChatStreamRequest {
  model: string
  messages: OllamaMessage[]
  tools?: OllamaTool[]
  numCtx: number
  signal: AbortSignal
  onDelta?: (delta: { text: string; thinking: string }) => void
}

export interface ChatOnceRequest {
  model: string
  messages: OllamaMessage[]
  numCtx: number
  signal: AbortSignal
  /** Turn thinking off when the model supports it; used for cheap helper calls. */
  disableThinking?: boolean
}

/** What the agent needs from whoever serves the model. Ollama and the API router both provide it. */
export interface ModelClient {
  readonly knownModels: ModelInfo[]
  listModels(): Promise<ModelListResult>
  chatStream(request: ChatStreamRequest): Promise<ChatStreamResult>
  chatOnce(request: ChatOnceRequest): Promise<string>
}

export function hasCapability(model: ModelInfo | undefined, capability: string): boolean {
  return !!model && model.capabilities.includes(capability)
}

export interface HeldFetch {
  fetch: typeof fetch
  /** Drop the strong refs once the body has been read. */
  release(): void
}

/**
 * Fetch through the patient dispatcher, and keep every Response alive until `release()`.
 * Undici cancels a body when its Response is garbage-collected. The model client keeps only
 * the body stream, so a long reply dies part way through once the collector runs.
 */
export function heldFetch(outer?: AbortSignal): HeldFetch {
  const held = new Set<object>()
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const signals = [outer, init?.signal].filter((item): item is AbortSignal => item != null)
    const unique = [...new Set(signals)]
    const response = await undiciFetch(input as Parameters<typeof undiciFetch>[0], {
      ...(init as object),
      signal: unique.length > 0 ? AbortSignal.any(unique) : undefined,
      dispatcher: patientDispatcher
    } as Parameters<typeof undiciFetch>[1])
    held.add(response)
    return response as unknown as Response
  }) as typeof fetch
  return {
    fetch: fetchImpl,
    release: () => held.clear()
  }
}

/** Failures worth trying again: the request never got a finished reply. */
export function isTransientModelError(error: unknown): boolean {
  const parts: string[] = []
  const visit = (value: unknown, depth: number): void => {
    if (value == null || depth > 3) return
    if (typeof value === 'string') {
      parts.push(value)
      return
    }
    if (value instanceof Error) {
      parts.push(value.name, value.message)
      const code = (value as { code?: string }).code
      if (code) parts.push(code)
      visit((value as { cause?: unknown }).cause, depth + 1)
      return
    }
    if (typeof value === 'object') {
      const record = value as { code?: unknown; message?: unknown }
      if (typeof record.code === 'string') parts.push(record.code)
      if (typeof record.message === 'string') parts.push(record.message)
    }
  }
  visit(error, 0)
  const text = parts.join(' ')
  if (/unauthorized|invalid api key|\b401\b|\b403\b/i.test(text)) return false
  return /did not receive done|garbage collected|missing body|empty response|connection to Ollama was lost|Can't reach|ended before the reply was finished|terminated|premature close|other side closed|socket hang up|ECONNRESET|ECONNREFUSED|EPIPE|EAI_AGAIN|fetch failed|UND_ERR_|Body Timeout|Headers Timeout|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND/i.test(
    text
  )
}

/** Wait, and reject as soon as the turn is stopped. */
export function waitUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new AbortedError())
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new AbortedError())
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function blankStream(): ChatStreamResult {
  return { content: '', thinking: '', toolCalls: [], promptTokens: 0, outputTokens: 0, doneReason: '' }
}

function describeError(error: unknown, host: string): string {
  const err = error as { name?: string; message?: string; cause?: { code?: string; message?: string } }
  const code = err?.cause?.code
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH' || code === 'ECONNRESET') {
    return `Can't reach Ollama at ${host}. Make sure Ollama is running.`
  }
  if (err?.message === 'fetch failed') {
    return `Can't reach Ollama at ${host}. Make sure Ollama is running.`
  }
  // The connection dropped in the middle of an answer, for example because Ollama quit or restarted.
  if (err?.message === 'terminated' || code === 'UND_ERR_SOCKET') {
    return 'The connection to Ollama was lost before the model finished. Check that Ollama is still running, then send your message again.'
  }
  if (/did not receive done|garbage collected|missing body/i.test(err?.message ?? '')) {
    return 'The connection to the model ended before the reply was finished.'
  }
  return err?.message || String(error)
}

function contextLengthOf(modelInfo: unknown): number | null {
  if (!modelInfo || typeof modelInfo !== 'object') return null
  const entries = modelInfo instanceof Map ? [...modelInfo.entries()] : Object.entries(modelInfo)
  for (const [key, value] of entries) {
    if (typeof key === 'string' && key.endsWith('.context_length') && typeof value === 'number') return value
  }
  return null
}

export class OllamaClient {
  private host: string
  /** Capability lookups are cached per model digest: they only change when the model is re-pulled. */
  private infoCache = new Map<string, ModelInfo>()
  private lastModels: ModelInfo[] = []

  constructor(host: string) {
    this.host = host
  }

  setHost(host: string): void {
    if (host === this.host) return
    this.host = host
    this.infoCache.clear()
    this.lastModels = []
  }

  getHost(): string {
    return this.host
  }

  /** Models from the most recent successful `listModels` call. */
  get knownModels(): ModelInfo[] {
    return this.lastModels
  }

  async listModels(): Promise<ModelListResult> {
    const session = heldFetch(AbortSignal.timeout(15000))
    const client = new Ollama({ host: this.host, fetch: session.fetch })
    try {
      const { models } = await client.list()
      const infos = await Promise.all(
        models.map(async (model): Promise<ModelInfo> => {
          const cacheKey = `${model.name}@${model.digest}`
          const cached = this.infoCache.get(cacheKey)
          if (cached) return cached
          const info: ModelInfo = {
            name: model.name,
            sizeBytes: model.size ?? 0,
            parameterSize: model.details?.parameter_size ?? '',
            quantization: model.details?.quantization_level ?? '',
            capabilities: [],
            contextLength: null
          }
          try {
            const shown = await client.show({ model: model.name })
            info.capabilities = Array.isArray(shown.capabilities) ? shown.capabilities : []
            info.contextLength = contextLengthOf(shown.model_info)
            this.infoCache.set(cacheKey, info)
          } catch {
            // Keep the model listed even if its details can't be read; it will show without capabilities.
          }
          return info
        })
      )
      infos.sort((a, b) => {
        const aTools = a.capabilities.includes('tools')
        const bTools = b.capabilities.includes('tools')
        if (aTools !== bTools) return aTools ? -1 : 1
        return a.name.localeCompare(b.name)
      })
      this.lastModels = infos
      return { ok: true, host: this.host, models: infos }
    } catch (error) {
      return { ok: false, host: this.host, models: [], error: describeError(error, this.host) }
    } finally {
      session.release()
    }
  }

  /** Streaming chat call. Resolves with the complete assistant message. */
  async chatStream(request: ChatStreamRequest): Promise<ChatStreamResult> {
    const { signal } = request
    if (signal.aborted) throw new AbortedError()
    let emitted = false
    const onDelta = request.onDelta
      ? (delta: { text: string; thinking: string }) => {
          if (delta.text || delta.thinking) emitted = true
          request.onDelta?.(delta)
        }
      : undefined

    let lastError: Error | null = null
    for (let attempt = 1; attempt <= STREAM_ATTEMPTS; attempt++) {
      if (signal.aborted) throw new AbortedError()
      const result = blankStream()
      const session = heldFetch(signal)
      let retry = false
      try {
        const stream = await new Ollama({ host: this.host, fetch: session.fetch }).chat({
          model: request.model,
          messages: request.messages,
          tools: request.tools && request.tools.length > 0 ? request.tools : undefined,
          stream: true,
          keep_alive: MODEL_KEEP_ALIVE,
          options: { num_ctx: request.numCtx }
        })
        for await (const part of stream) {
          const message = part.message
          const text = message?.content ?? ''
          const thinking = message?.thinking ?? ''
          if (text || thinking) {
            result.content += text
            result.thinking += thinking
            onDelta?.({ text, thinking })
          }
          for (const call of message?.tool_calls ?? []) {
            if (call?.function?.name) {
              result.toolCalls.push({ name: call.function.name, arguments: call.function.arguments })
            }
          }
          if (part.done) {
            result.promptTokens = part.prompt_eval_count ?? 0
            result.outputTokens = part.eval_count ?? 0
            result.doneReason = part.done_reason ?? ''
          }
        }
        return result
      } catch (error) {
        if (signal.aborted || error instanceof AbortedError) throw new AbortedError()
        const raw = error instanceof Error ? error.message : String(error)
        // The done chunk is sometimes dropped after a full reply. Keep what arrived.
        if (/did not receive done/i.test(raw) && (result.content || result.thinking || result.toolCalls.length > 0)) {
          // The tail of the stream was lost, so this reply is unfinished.
          if (!result.doneReason) result.doneReason = 'length'
          return result
        }
        const wrapped = new Error(describeError(error, this.host))
        retry = !emitted && attempt < STREAM_ATTEMPTS && (isTransientModelError(error) || isTransientModelError(wrapped))
        if (!retry) throw wrapped
        lastError = wrapped
      } finally {
        session.release()
      }
      if (retry) await waitUnlessAborted(400 * attempt, signal)
    }
    throw lastError ?? new Error('The model returned an empty response.')
  }

  /** Non-streaming chat call without tools; used for summarising old context. */
  async chatOnce(request: ChatOnceRequest): Promise<string> {
    if (request.signal.aborted) throw new AbortedError()
    const info = this.lastModels.find((model) => model.name === request.model)
    let lastError: Error | null = null
    for (let attempt = 1; attempt <= STREAM_ATTEMPTS; attempt++) {
      if (request.signal.aborted) throw new AbortedError()
      const session = heldFetch(request.signal)
      let retry = false
      try {
        const response = await new Ollama({ host: this.host, fetch: session.fetch }).chat({
          model: request.model,
          messages: request.messages,
          stream: false,
          keep_alive: MODEL_KEEP_ALIVE,
          ...(request.disableThinking && hasCapability(info, 'thinking') ? { think: false } : {}),
          options: { num_ctx: request.numCtx }
        })
        const text = response.message?.content ?? ''
        if (!text.trim() && attempt < STREAM_ATTEMPTS) {
          retry = true
        } else {
          return text
        }
      } catch (error) {
        if (request.signal.aborted || error instanceof AbortedError) throw new AbortedError()
        const wrapped = new Error(describeError(error, this.host))
        retry = attempt < STREAM_ATTEMPTS && (isTransientModelError(error) || isTransientModelError(wrapped))
        if (!retry) throw wrapped
        lastError = wrapped
      } finally {
        session.release()
      }
      if (retry) await waitUnlessAborted(400 * attempt, request.signal)
    }
    throw lastError ?? new Error('The model returned an empty response.')
  }
}
