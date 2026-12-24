import { LOCAL_RUNTIMES, type ModelInfo, type ModelListResult, type ProviderId } from '@shared/types'
import {
  AbortedError,
  heldFetch,
  isTransientModelError,
  waitUnlessAborted,
  type ChatOnceRequest,
  type ChatStreamRequest,
  type ChatStreamResult,
  type OllamaClient
} from '../ollama'
import type { Store } from '../store'
import { anthropicTools, readAnthropicStream, toAnthropic } from './anthropic'
import { API_PROVIDER_IDS, capabilitiesFor, describeApiModel, isApiProvider, parseModelRef, type ApiProviderId } from './models'
import { needsReasoningOff, openAIBody, readOpenAIStream } from './openai'

const ENDPOINTS: Record<ApiProviderId, { base: string; kind: 'openai' | 'anthropic' }> = {
  openai: { base: 'https://api.openai.com/v1', kind: 'openai' },
  deepseek: { base: 'https://api.deepseek.com/v1', kind: 'openai' },
  mistral: { base: 'https://api.mistral.ai/v1', kind: 'openai' },
  google: { base: 'https://generativelanguage.googleapis.com/v1beta/openai', kind: 'openai' },
  grok: { base: 'https://api.x.ai/v1', kind: 'openai' },
  anthropic: { base: 'https://api.anthropic.com/v1', kind: 'anthropic' }
}

async function readError(response: Response): Promise<string> {
  const text = await response.text().catch(() => '')
  try {
    const json = JSON.parse(text) as { error?: { message?: string } | string; message?: string }
    if (typeof json.error === 'string') return json.error
    if (json.error && typeof json.error === 'object' && json.error.message) return json.error.message
    if (json.message) return json.message
  } catch {
    // The body was not JSON.
  }
  return text.slice(0, 300) || `The provider answered with ${response.status}.`
}

/**
 * Sends each chat to the provider that owns the model. Ollama keeps its own client.
 * API keys and the saved model lists live in the store and are not shown to the window.
 */
export class ModelRouter {
  /** Models that only accept tool calls when reasoning is turned off. */
  private readonly reasoningOff = new Set<string>()
  /** Models from the last successful LM Studio or MLX listing. */
  private localModels: ModelInfo[] = []

  constructor(
    private readonly store: Store,
    private readonly ollama: OllamaClient
  ) {}

  get knownModels(): ModelInfo[] {
    const local = this.store.state.settings.localRuntime === 'ollama' ? this.ollama.knownModels : this.localModels
    return [...local.map((model) => ({ ...model, provider: 'ollama' as const })), ...this.cachedApiModels()]
  }

  private localLabel(): string {
    const runtime = this.store.state.settings.localRuntime
    return LOCAL_RUNTIMES.find((item) => item.id === runtime)?.label ?? 'Local AI'
  }

  private localBase(): string {
    return this.store.state.settings.ollamaHost.replace(/\/+$/, '')
  }

  private keyFor(provider: ApiProviderId): string | null {
    const key = this.store.state.apiKeys[provider]
    return typeof key === 'string' && key.trim() ? key.trim() : null
  }

  private cachedApiModels(): ModelInfo[] {
    return API_PROVIDER_IDS.flatMap((provider) => this.store.state.modelCatalog[provider] ?? [])
  }

  async listModels(): Promise<ModelListResult> {
    const local = this.store.state.settings.localRuntime === 'ollama' ? await this.ollama.listModels() : await this.listLocalCompatible()
    const localModels = local.models.map((model) => ({ ...model, provider: 'ollama' as const }))
    const models = [...localModels, ...this.cachedApiModels()]
    if (local.ok || models.length > localModels.length) return { ok: true, host: local.host, models }
    return { ...local, models }
  }

  /** Ask one provider which models the saved key can use, and remember the list. */
  async fetchProviderModels(provider: ProviderId): Promise<ModelListResult> {
    if (provider === 'ollama') return this.listModels()
    if (!isApiProvider(provider)) return { ok: false, host: provider, models: [], error: 'Unknown provider.' }
    const key = this.keyFor(provider)
    if (!key) return { ok: false, host: provider, models: [], error: 'Add an API key first.' }
    const endpoint = ENDPOINTS[provider]
    try {
      const response = await fetch(`${endpoint.base}/models`, {
        headers:
          endpoint.kind === 'anthropic'
            ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
            : { Authorization: `Bearer ${key}` }
      })
      if (!response.ok) return { ok: false, host: provider, models: [], error: await readError(response) }
      const body = (await response.json()) as { data?: { id?: string; name?: string }[]; models?: { id?: string; name?: string }[] }
      const models = (body.data ?? body.models ?? [])
        .map((entry) => describeApiModel(provider, entry.id || entry.name || ''))
        .filter((model): model is ModelInfo => model !== null)
        .sort((a, b) => a.name.localeCompare(b.name))
      this.store.update((state) => {
        state.modelCatalog[provider] = models
      })
      return { ok: true, host: provider, models }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, host: provider, models: [], error: message }
    }
  }

  async chatStream(request: ChatStreamRequest): Promise<ChatStreamResult> {
    const parsed = parseModelRef(request.model)
    if (parsed.provider === 'ollama') return this.localChat(parsed.name, request)
    return this.apiChat(parsed.provider, parsed.name, request)
  }

  async chatOnce(request: ChatOnceRequest): Promise<string> {
    const parsed = parseModelRef(request.model)
    if (parsed.provider === 'ollama' && this.store.state.settings.localRuntime === 'ollama') {
      return this.ollama.chatOnce({ ...request, model: parsed.name })
    }
    if (parsed.provider === 'ollama') {
      const result = await this.localChat(parsed.name, { ...request, tools: undefined, onDelta: undefined })
      return result.content
    }
    const result = await this.apiChat(parsed.provider, parsed.name, { ...request, tools: undefined, onDelta: undefined })
    return result.content
  }

  /** LM Studio and MLX speak the OpenAI chat API on this Mac, with no key. */
  private async listLocalCompatible(): Promise<ModelListResult> {
    const host = this.store.state.settings.ollamaHost
    const base = this.localBase()
    try {
      const response = await fetch(`${base}/models`, { signal: AbortSignal.timeout(15000) })
      if (!response.ok) return { ok: false, host, models: [], error: await readError(response) }
      const body = (await response.json()) as {
        data?: { id?: string; name?: string; model_type?: string }[]
        models?: { id?: string; name?: string; model_type?: string }[]
      }
      const models = (body.data ?? body.models ?? [])
        .map((entry): ModelInfo | null => {
          const id = entry.id || entry.name || ''
          const capabilities = capabilitiesFor(id)
          if (!id || !capabilities) return null
          // omlx reports model_type "vlm" for vision models; trust it over the name guess.
          if (entry.model_type === 'vlm' && !capabilities.includes('vision')) capabilities.push('vision')
          return { name: id, provider: 'ollama', sizeBytes: 0, parameterSize: '', quantization: '', capabilities, contextLength: null }
        })
        .filter((model): model is ModelInfo => model !== null)
        .sort((a, b) => a.name.localeCompare(b.name))
      this.localModels = models
      return { ok: true, host, models }
    } catch {
      return { ok: false, host, models: [], error: `Can't reach ${this.localLabel()} at ${host}. Make sure it is running.` }
    }
  }

  private async localChat(model: string, request: ChatStreamRequest): Promise<ChatStreamResult> {
    if (this.store.state.settings.localRuntime === 'ollama') {
      return this.ollama.chatStream({ ...request, model })
    }
    try {
      return await this.openAIChat(this.localBase(), '', model, request)
    } catch (error) {
      if (request.signal.aborted) throw new AbortedError()
      if (error instanceof AbortedError) throw error
      const message = error instanceof Error ? error.message : String(error)
      if (/fetch failed|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH/i.test(message)) {
        throw new Error(`Can't reach ${this.localLabel()} at ${this.store.state.settings.ollamaHost}. Make sure it is running.`)
      }
      throw error instanceof Error ? error : new Error(message)
    }
  }

  private async apiChat(provider: ApiProviderId, model: string, request: ChatStreamRequest): Promise<ChatStreamResult> {
    if (request.signal.aborted) throw new AbortedError()
    const key = this.keyFor(provider)
    if (!key) throw new Error(`No API key is saved for ${provider}. Add one in Settings.`)
    const endpoint = ENDPOINTS[provider]
    try {
      if (endpoint.kind === 'anthropic') return await this.anthropicChat(endpoint.base, key, model, request)
      return await this.openAIChat(endpoint.base, key, model, request)
    } catch (error) {
      if (request.signal.aborted) throw new AbortedError()
      if (error instanceof AbortedError) throw error
      throw new Error(error instanceof Error ? error.message : String(error))
    }
  }

  private async openAIChat(base: string, key: string, model: string, request: ChatStreamRequest): Promise<ChatStreamResult> {
    const reasoningOff = this.reasoningOff.has(model)
    try {
      return await this.postOpenAI(base, key, model, request, reasoningOff)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!reasoningOff && request.tools?.length && needsReasoningOff(message)) {
        this.reasoningOff.add(model)
        return await this.postOpenAI(base, key, model, request, true)
      }
      throw error
    }
  }

  /**
   * Run one chat request on a connection that does not idle out, and try again when the
   * body never arrives. A reply that already started streaming is not sent a second time.
   */
  private async attemptModelCall(
    signal: AbortSignal,
    onDelta: ChatStreamRequest['onDelta'],
    run: (doFetch: typeof fetch, onDelta: ChatStreamRequest['onDelta']) => Promise<ChatStreamResult>
  ): Promise<ChatStreamResult> {
    let emitted = false
    const wrapped: ChatStreamRequest['onDelta'] = onDelta
      ? (delta) => {
          if (delta.text || delta.thinking) emitted = true
          onDelta(delta)
        }
      : undefined
    let lastError: Error | null = null
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (signal.aborted) throw new AbortedError()
      const session = heldFetch(signal)
      let retry = false
      try {
        return await run(session.fetch, wrapped)
      } catch (error) {
        if (signal.aborted || error instanceof AbortedError) throw new AbortedError()
        const wrappedError = error instanceof Error ? error : new Error(String(error))
        retry = !emitted && attempt < 3 && isTransientModelError(wrappedError)
        if (!retry) throw wrappedError
        lastError = wrappedError
      } finally {
        session.release()
      }
      if (retry) await waitUnlessAborted(400 * attempt, signal)
    }
    throw lastError ?? new Error('The provider returned an empty response.')
  }

  private async postOpenAI(base: string, key: string, model: string, request: ChatStreamRequest, reasoningOff: boolean): Promise<ChatStreamResult> {
    return this.attemptModelCall(request.signal, request.onDelta, async (doFetch, onDelta) => {
      const response = await doFetch(`${base}/chat/completions`, {
        method: 'POST',
        signal: request.signal,
        headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify(openAIBody(model, request.messages, request.tools, true, reasoningOff ? 'none' : undefined))
      })
      if (!response.ok) throw new Error(await readError(response))
      if (!response.body) throw new Error('The provider returned an empty response.')
      const parsed = await readOpenAIStream(response.body, onDelta)
      return { content: parsed.content, thinking: '', toolCalls: parsed.toolCalls, promptTokens: parsed.promptTokens, outputTokens: parsed.outputTokens, doneReason: 'stop' }
    })
  }

  private async anthropicChat(base: string, key: string, model: string, request: ChatStreamRequest): Promise<ChatStreamResult> {
    const shaped = toAnthropic(request.messages)
    return this.attemptModelCall(request.signal, request.onDelta, async (doFetch, onDelta) => {
      const response = await doFetch(`${base}/messages`, {
        method: 'POST',
        signal: request.signal,
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          max_tokens: 8192,
          stream: true,
          system: shaped.system || undefined,
          messages: shaped.messages,
          tools: anthropicTools(request.tools)
        })
      })
      if (!response.ok) throw new Error(await readError(response))
      if (!response.body) throw new Error('The provider returned an empty response.')
      const parsed = await readAnthropicStream(response.body, onDelta)
      return { content: parsed.content, thinking: '', toolCalls: parsed.toolCalls, promptTokens: 0, outputTokens: parsed.outputTokens, doneReason: 'stop' }
    })
  }
}
