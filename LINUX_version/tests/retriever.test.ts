import { describe, expect, it } from 'vitest'
import { deserializeIndex, retrieve, serializeIndex, termsOf, type IndexedChunk, type StoredIndex } from '../src/main/index/retriever'

function chunk(path: string, startLine: number, text: string, vector: number[]): IndexedChunk {
  return { path, startLine, text, vector: Float32Array.from(vector), terms: termsOf(text) }
}

describe('semantic retrieval', () => {
  const index: StoredIndex = {
    model: 'test',
    chunks: [
      chunk('src/store.ts', 10, 'the chat store keeps sessions and messages', [1, 0, 0]),
      chunk('src/agent.ts', 4, 'the agent loop calls the model and runs tools', [0, 1, 0]),
      chunk('src/web.ts', 1, 'fetches pages from the internet', [0.7, 0.7, 0])
    ]
  }

  it('ranks the closest vector first', () => {
    const hits = retrieve(index, Float32Array.from([0, 1, 0]), 'agent loop', 3)
    expect(hits[0].path).toBe('src/agent.ts')
  })

  it('boosts exact words the embedding blurred', () => {
    // Both vectors are equidistant, but only one chunk contains the exact word.
    const tie: StoredIndex = {
      model: 'test',
      chunks: [
        chunk('a.ts', 1, 'something else entirely', [0.707, 0.707, 0]),
        chunk('b.ts', 1, 'the tokenizer implementation', [0.707, 0.707, 0])
      ]
    }
    const hits = retrieve(tie, Float32Array.from([0.707, 0.707, 0]), 'tokenizer', 2)
    expect(hits[0].path).toBe('b.ts')
  })

  it('honours the limit and returns nothing for an empty index', () => {
    expect(retrieve(index, Float32Array.from([1, 0, 0]), 'store', 1)).toHaveLength(1)
    expect(retrieve({ model: 'test', chunks: [] }, Float32Array.from([1, 0, 0]), 'store', 5)).toHaveLength(0)
  })
})

describe('index storage', () => {
  it('round-trips through JSON', () => {
    const index: StoredIndex = { model: 'nomic-embed-text', chunks: [chunk('a.ts', 3, 'hello world', [0.5, 0.5])] }
    const restored = deserializeIndex(JSON.parse(JSON.stringify(serializeIndex(index))))
    expect(restored?.model).toBe('nomic-embed-text')
    expect(restored?.chunks).toHaveLength(1)
    expect(restored?.chunks[0].path).toBe('a.ts')
    expect(restored?.chunks[0].startLine).toBe(3)
    expect(Array.from(restored?.chunks[0].vector ?? [])).toEqual([0.5, 0.5])
  })

  it('refuses anything that is not a stored index', () => {
    expect(deserializeIndex(null)).toBeNull()
    expect(deserializeIndex({ model: 5 })).toBeNull()
    expect(deserializeIndex({ model: 'm', chunks: 'nope' })).toBeNull()
  })
})