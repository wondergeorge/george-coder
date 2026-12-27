import type { CodeChunk } from './chunker'

/**
 * Brute-force retrieval over the index. A project's chunks number in the
 * thousands at most, so cosine similarity over one flat Float32Array is a few
 * milliseconds — no vector database needed.
 */

export interface IndexedChunk {
  path: string
  startLine: number
  text: string
  vector: Float32Array
  /** Lower-cased words of the chunk, for the keyword boost. */
  terms: Set<string>
}

export interface StoredIndex {
  model: string
  chunks: IndexedChunk[]
}

export interface QueryHit {
  path: string
  startLine: number
  text: string
  score: number
}

/** Words of a query or chunk, lower-cased; short words carry no signal. */
export function termsOf(text: string): Set<string> {
  const words = text.toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter((word) => word.length >= 3)
  return new Set(words)
}

function cosine(a: Float32Array, b: Float32Array): number {
  const length = Math.min(a.length, b.length)
  let dot = 0
  for (let i = 0; i < length; i++) dot += a[i] * b[i]
  return dot
}

/** Exact-term overlap as a share of the chunk's words: names the embedding missed. */
function overlapScore(queryTerms: Set<string>, chunkTerms: Set<string>): number {
  if (queryTerms.size === 0) return 0
  let hits = 0
  for (const term of queryTerms) if (chunkTerms.has(term)) hits++
  return hits / queryTerms.size
}

/**
 * Rank chunks against a query vector. Exact word overlap gets a boost so that
 * identifiers and file names the embedding blurred still rank high.
 */
export function retrieve(
  index: StoredIndex,
  queryVector: Float32Array,
  queryText: string,
  limit: number
): QueryHit[] {
  if (index.chunks.length === 0) return []
  const queryTerms = termsOf(queryText)
  const scored: { chunk: IndexedChunk; score: number }[] = []
  for (const chunk of index.chunks) {
    const semantic = cosine(queryVector, chunk.vector)
    const boost = 0.45 * overlapScore(queryTerms, chunk.terms)
    scored.push({ chunk, score: semantic + boost })
  }
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, limit).map(({ chunk, score }) => ({
    path: chunk.path,
    startLine: chunk.startLine,
    text: chunk.text,
    score
  }))
}

export function serializeIndex(index: StoredIndex): { model: string; chunks: SerializedChunk[] } {
  return {
    model: index.model,
    chunks: index.chunks.map((chunk) => ({
      path: chunk.path,
      startLine: chunk.startLine,
      text: chunk.text,
      // Vector stored as plain numbers; JSON keeps the file human-debuggable.
      vector: Array.from(chunk.vector)
    }))
  }
}

interface SerializedChunk {
  path: string
  startLine: number
  text: string
  vector: number[]
}

export function deserializeIndex(raw: unknown): StoredIndex | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as { model?: unknown; chunks?: unknown }
  if (typeof record.model !== 'string' || !Array.isArray(record.chunks)) return null
  const chunks: IndexedChunk[] = []
  for (const entry of record.chunks) {
    if (!entry || typeof entry !== 'object') continue
    const chunk = entry as { path?: unknown; startLine?: unknown; text?: unknown; vector?: unknown }
    if (typeof chunk.path !== 'string' || typeof chunk.text !== 'string' || !Array.isArray(chunk.vector)) continue
    chunks.push({
      path: chunk.path,
      startLine: typeof chunk.startLine === 'number' ? chunk.startLine : 1,
      text: chunk.text,
      vector: Float32Array.from(chunk.vector as number[]),
      terms: termsOf(chunk.text)
    })
  }
  return { model: record.model, chunks }
}

/** The same chunks without their vectors, for bookkeeping and progress. */
export function chunkSummaries(chunks: readonly CodeChunk[]): { path: string; startLine: number }[] {
  return chunks.map((chunk) => ({ path: chunk.path, startLine: chunk.startLine }))
}