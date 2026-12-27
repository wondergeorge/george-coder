import { AbortedError, heldFetch } from '../ollama'
import type { LocalRuntime } from '@shared/types'

/**
 * Embeddings for the codebase index. Ollama serves them through /api/embed,
 * oMLX and LM Studio through the OpenAI-compatible /v1/embeddings. A project
 * without a reachable embedding model simply has no semantic search; nothing
 * here ever blocks the agent.
 */

/** Text longer than this is embedded in pieces, because models cap the input. */
export const MAX_INPUT_CHARS = 2000
/** At most this many pieces per chunk; the rest is dropped. */
const MAX_PIECES = 12
const REQUEST_TIMEOUT_MS = 120_000
const MAX_PROBE_CHARS = 200

export interface EmbeddingProvider {
  /** True when an embedding model could be reached and used. */
  available: boolean
  /** Message that explains why it is unavailable, for the index status. */
  reason: string | null
  /** The model that will do the embedding, once chosen. */
  model: string | null
  /** Embed one text; throws when the request failed. */
  embed(text: string, signal: AbortSignal): Promise<Float32Array>
}

export function isEmbeddingModelName(id: string): boolean {
  return /embed|e5-|bge-|nomic-|minilm|snowflake-arctic/i.test(id)
}

/** Split long text into overlapping-ish pieces; most chunks fit in one. */
export function embedPieces(text: string): string[] {
  const trimmed = text.trim()
  if (trimmed.length <= MAX_INPUT_CHARS) return [trimmed]
  const pieces: string[] = []
  let start = 0
  while (start < trimmed.length && pieces.length < MAX_PIECES) {
    pieces.push(trimmed.slice(start, start + MAX_INPUT_CHARS))
    start += MAX_INPUT_CHARS
  }
  return pieces
}

export function averageVectors(vectors: Float32Array[]): Float32Array {
  if (vectors.length === 1) return vectors[0]
  const dimension = vectors[0].length
  const sum = new Float64Array(dimension)
  for (const vector of vectors) {
    for (let i = 0; i < dimension; i++) sum[i] += vector[i]
  }
  const out = new Float32Array(dimension)
  for (let i = 0; i < dimension; i++) out[i] = sum[i] / vectors.length
  return out
}

function normalizedVector(input: number[]): Float32Array {
  const vector = new Float32Array(input)
  let norm = 0
  for (let i = 0; i < vector.length; i++) norm += vector[i] * vector[i]
  norm = Math.sqrt(norm)
  if (norm > 0) for (let i = 0; i < vector.length; i++) vector[i] /= norm
  return vector
}

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text().catch(() => '')
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function errorText(body: unknown): string {
  if (body && typeof body === 'object') {
    const record = body as { error?: { message?: string } | string; message?: string }
    if (typeof record.error === 'string') return record.error.slice(0, MAX_PROBE_CHARS)
    if (record.error && typeof record.error === 'object' && record.error.message) return record.error.message.slice(0, MAX_PROBE_CHARS)
    if (record.message) return record.message.slice(0, MAX_PROBE_CHARS)
  }
  return 'The request failed.'
}

interface LocalEndpoints {
  host: string
  runtime: LocalRuntime
}

/**
 * Probe the local runtime for an embedding model and return a provider for it.
 * The probe is one small embedding request, so a working provider is confirmed
 * by use, not just by the model list.
 */
export async function findEmbeddingProvider(endpoints: LocalEndpoints): Promise<EmbeddingProvider> {
  const { host, runtime } = endpoints
  const base = host.replace(/\/+$/, '')
  const label = runtime === 'ollama' ? 'Ollama' : runtime === 'mlx' ? 'oMLX' : 'LM Studio'

  const unavailable = (reason: string): EmbeddingProvider => ({ available: false, reason, model: null, embed: async () => { throw new Error(reason) } })

  let names: string[] = []
  const session = heldFetch(AbortSignal.timeout(10_000))
  try {
    if (runtime === 'ollama') {
      const response = await session.fetch(`${base}/api/tags`)
      if (!response.ok) return unavailable(`${label} at ${host} did not answer (${response.status}).`)
      const body = (await readBody(response)) as { models?: { name?: string }[] } | null
      names = (body?.models ?? []).map((model) => model.name ?? '').filter(Boolean)
    } else {
      const response = await session.fetch(`${base}/models`)
      if (!response.ok) return unavailable(`${label} at ${host} did not answer (${response.status}).`)
      const body = (await readBody(response)) as { data?: { id?: string }[] } | null
      names = (body?.data ?? []).map((model) => model.id ?? '').filter(Boolean)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|fetch failed|terminated/i.test(message)) {
      return unavailable(`Can't reach ${label} at ${host}. Start it, or pick another runtime in Settings.`)
    }
    return unavailable(`${label} at ${host} could not be read: ${message.slice(0, MAX_PROBE_CHARS)}`)
  } finally {
    session.release()
  }

  const candidates = names.filter(isEmbeddingModelName)
  if (candidates.length === 0) {
    return unavailable(
      `No embedding model is installed on ${label}. Install one to switch semantic search on (for Ollama: "ollama pull nomic-embed-text").`
    )
  }

  // Prefer a well-known model, then the first one the runtime offers.
  const preferred = candidates.find((name) => /nomic-embed-text/.test(name)) ?? candidates[0]
  return makeProvider(base, runtime, preferred)
}

function makeProvider(base: string, runtime: LocalRuntime, model: string): EmbeddingProvider {
  const provider: EmbeddingProvider = {
    available: true,
    reason: null,
    model,
    async embed(text, signal) {
      if (signal.aborted) throw new AbortedError()
      const pieces = embedPieces(text)
      const vectors: Float32Array[] = []
      for (const piece of pieces) {
        vectors.push(await requestVector(base, runtime, model, piece, signal))
      }
      return averageVectors(vectors)
    }
  }
  return provider
}

/** A provider for a model the user chose by name; it must be verified before use. */
export function makeCustomProvider(model: string, host: string, runtime: LocalRuntime): EmbeddingProvider {
  return makeProvider(host.replace(/\/+$/, ''), runtime, model)
}

async function requestVector(base: string, runtime: LocalRuntime, model: string, text: string, signal: AbortSignal): Promise<Float32Array> {
  const isOllama = runtime === 'ollama'
  const url = isOllama ? `${base}/api/embed` : `${base}/embeddings`
  const body = isOllama ? { model, input: text } : { model, input: text, encoding_format: 'float' }
  const session = heldFetch(AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]))
  try {
    const response = await session.fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    })
    const parsed = await readBody(response)
    if (!response.ok) throw new Error(errorText(parsed))
    // Ollama answers with "embeddings": number[][]; the OpenAI shape with "data" or "embeddings".
    const record = parsed as { embeddings?: unknown; data?: unknown } | null
    const list = Array.isArray(record?.embeddings) ? (record.embeddings as unknown[]) : Array.isArray(record?.data) ? (record.data as unknown[]) : []
    const vectors = list
      .map((entry) => (Array.isArray(entry) ? (entry as number[]) : ((entry as { embedding?: number[] }).embedding ?? null)))
      .filter((entry): entry is number[] => Array.isArray(entry) && entry.length > 0)
    if (vectors.length === 0) throw new Error(`${model} returned no embedding.`)
    return normalizedVector(vectors[0])
  } finally {
    session.release()
  }
}