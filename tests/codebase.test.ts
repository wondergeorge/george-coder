import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ALL_TOOLS } from '../src/main/agent/tools'
import { makeContext, tempDir } from './helpers'
import type { CodebaseIndex } from '../src/main/index/indexer'

/** A fake index that answers with fixed hits, or nothing when disabled. */
function fakeIndex(ready: boolean, hits: { path: string; startLine: number; text: string; score: number }[] = []): CodebaseIndex {
  return {
    getStatus: () => (ready ? { state: 'ready', done: 1, total: 1, message: 'ready' } : { state: 'off', message: 'no model' }),
    query: async () => (ready ? hits : null)
  } as unknown as CodebaseIndex
}

const tool = ALL_TOOLS.find((item) => item.name === 'search_codebase')!

describe('search_codebase', () => {
  it('returns the hits as path:startLine with the code', async () => {
    const { dir, cleanup } = tempDir()
    try {
      const context = makeContext(dir)
      context.index = fakeIndex(true, [
        { path: 'src/store.ts', startLine: 12, text: 'export function saveChat() {}', score: 0.9 }
      ])
      const result = await tool.run({ query: 'where chats are saved' }, context)
      expect(result.isError).toBeFalsy()
      expect(result.content).toContain('src/store.ts:12')
      expect(result.content).toContain('export function saveChat()')
      expect(result.summary).toBe('1 matches')
    } finally {
      cleanup()
    }
  })

  it('explains what to do instead when the index is not ready', async () => {
    const { dir, cleanup } = tempDir()
    try {
      const context = makeContext(dir)
      try {
        await tool.run({ query: 'anything' }, context)
        expect.unreachable('the tool should have refused')
      } catch (error) {
        expect((error as Error).message).toContain('glob, search and read_file')
      }
    } finally {
      cleanup()
    }
  })

  it('needs a query', async () => {
    const { dir, cleanup } = tempDir()
    try {
      const context = makeContext(dir)
      context.index = fakeIndex(true)
      await expect(tool.run({}, context)).rejects.toThrow(/query/i)
    } finally {
      cleanup()
    }
  })

  it('is a read tool, so Plan mode can use it', async () => {
    const { isToolAllowed } = await import('../src/main/agent/modes')
    expect(isToolAllowed('plan', 'search_codebase')).toBe(true)
    expect(isToolAllowed('plan', 'fetch_url')).toBe(true)
    expect(isToolAllowed('plan', 'web_search')).toBe(true)
  })
})

describe('@-mention expansion', () => {
  it('reads the mentioned files and lists the ones it could not read', async () => {
    const { expandMentionFiles } = await import('../src/main/agent/loop')
    const { dir, cleanup } = tempDir()
    try {
      writeFileSync(path.join(dir, 'notes.md'), '# Notes\nall good')
      const expanded = await expandMentionFiles(dir, 'check @notes.md and @gone.txt please')
      expect(expanded.content).toContain('--- notes.md ---')
      expect(expanded.content).toContain('# Notes')
      expect(expanded.missing).toEqual(['gone.txt'])
    } finally {
      cleanup()
    }
  })

  it('ignores @-words without a path and repeats', async () => {
    const { mentionPaths } = await import('../src/main/agent/loop')
    expect(mentionPaths('hello @everyone and @bob')).toEqual([])
    expect(mentionPaths('see @src/a.ts and @src/a.ts again')).toEqual(['src/a.ts'])
    // The @ in an email address is not at the start of a token, so it is no mention.
    expect(mentionPaths('email me at bob@example.com and @src/b.ts')).toEqual(['src/b.ts'])
  })

  it('returns nothing when there are no mentions', async () => {
    const { expandMentionFiles } = await import('../src/main/agent/loop')
    const { dir, cleanup } = tempDir()
    try {
      const expanded = await expandMentionFiles(dir, 'plain message')
      expect(expanded).toEqual({ content: '', missing: [] })
    } finally {
      cleanup()
    }
  })
})