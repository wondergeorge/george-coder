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

  /**
   * A client whose every request is cancelled by `signal`, including while waiting for the first byte.
   * Requests go through `patientDispatcher`, so only `signal` ends a slow one.
   */
  private clientFor(signal: AbortSignal): Ollama {
    const patientFetch = ((input: Parameters<typeof undiciFetch>[0], init?: Parameters<typeof undiciFetch>[1]) => {
      const signals = init?.signal ? [init.signal, signal] : [signal]
      return undiciFetch(input, { ...init, signal: AbortSignal.any(signals), dispatcher: patientDispatcher })
    }) as unknown as typeof fetch
    return new Ollama({ host: this.host, fetch: patientFetch })
  }

  /** Models from the most recent successful `listModels` call. */
  get knownModels(): ModelInfo[] {
    return this.lastModels
  }

  async listModels(): Promise<ModelListResult> {
    const client = this.clientFor(AbortSignal.timeout(15000))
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
    }
  }

  /** Streaming chat call. Resolves with the complete assistant message. */
  async chatStream(request: ChatStreamRequest): Promise<ChatStreamResult> {
    const { signal } = request
    if (signal.aborted) throw new AbortedError()
    const result: ChatStreamResult = {
      content: '',
      thinking: '',
      toolCalls: [],
      promptTokens: 0,
      outputTokens: 0,
      doneReason: ''
    }
    try {
      const stream = await this.clientFor(signal).chat({
        model: request.model,
        messages: request.messages,
        tools: request.tools && request.tools.length > 0 ? request.tools : undefined,
        stream: true,
        options: { num_ctx: request.numCtx }
      })
      for await (const part of stream) {
        const message = part.message
        const text = message?.content ?? ''
        const thinking = message?.thinking ?? ''
        if (text || thinking) {
          result.content += text
          result.thinking += thinking
          request.onDelta?.({ text, thinking })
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
      if (signal.aborted) throw new AbortedError()
      throw new Error(describeError(error, this.host))
    }
  }

  /** Non-streaming chat call without tools; used for summarising old context. */
  async chatOnce(request: ChatOnceRequest): Promise<string> {
    if (request.signal.aborted) throw new AbortedError()
    const info = this.lastModels.find((model) => model.name === request.model)
    try {
      const response = await this.clientFor(request.signal).chat({
        model: request.model,
        messages: request.messages,
        stream: false,
        ...(request.disableThinking && hasCapability(info, 'thinking') ? { think: false } : {}),
        options: { num_ctx: request.numCtx }
      })
      return response.message?.content ?? ''
    } catch (error) {
      if (request.signal.aborted) throw new AbortedError()
      throw new Error(describeError(error, this.host))
    }
  }
}
