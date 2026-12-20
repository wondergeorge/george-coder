import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Checkpoints } from '../src/main/checkpoints'
import { Store, sanitizeSettings } from '../src/main/store'
import { DEFAULT_SETTINGS } from '../src/shared/types'
import { tempDir } from './helpers'

describe('checkpoints', () => {
  let root: string
  let data: string
  let cleanups: (() => void)[] = []
  let checkpoints: Checkpoints
  const chatId = randomUUID()
  const file = (rel: string): string => path.join(root, rel)

  beforeEach(() => {
    const a = tempDir('lc-ws-')
    const b = tempDir('lc-data-')
    root = a.dir
    data = b.dir
    cleanups = [a.cleanup, b.cleanup]
    checkpoints = new Checkpoints(() => path.join(data, 'checkpoints'))
    writeFileSync(file('keep.txt'), 'original\n')
    writeFileSync(file('gone.txt'), 'to be deleted\n')
  })

  afterEach(() => cleanups.forEach((cleanup) => cleanup()))

  /** Simulate a turn: record each file before changing it, then finish. */
  async function turn(changes: Record<string, string | null>): Promise<{ turnId: string; changed: Awaited<ReturnType<Checkpoints['finish']>> }> {
    const turnId = randomUUID()
    checkpoints.begin(chatId, turnId, root)
    for (const [rel, content] of Object.entries(changes)) {
      await checkpoints.recordBefore(chatId, turnId, file(rel))
      if (content === null) rmSync(file(rel))
      else {
        mkdirSync(path.dirname(file(rel)), { recursive: true })
        writeFileSync(file(rel), content)
      }
    }
    return { turnId, changed: await checkpoints.finish(chatId, turnId) }
  }

  it('lists what a turn added, modified and deleted', async () => {
    const { changed } = await turn({ 'keep.txt': 'changed\n', 'new/file.txt': 'new\n', 'gone.txt': null })
    expect(changed).toEqual([
      { path: 'keep.txt', status: 'modified' },
      { path: 'new/file.txt', status: 'added' },
      { path: 'gone.txt', status: 'deleted' }
    ])
  })

  it('leaves out files that ended the turn unchanged', async () => {
    const { changed } = await turn({ 'keep.txt': 'original\n' })
    expect(changed).toEqual([])
  })

  it('keeps the first before-image when a file is edited several times in a turn', async () => {
    const turnId = randomUUID()
    checkpoints.begin(chatId, turnId, root)
    await checkpoints.recordBefore(chatId, turnId, file('keep.txt'))
    writeFileSync(file('keep.txt'), 'first edit\n')
    await checkpoints.recordBefore(chatId, turnId, file('keep.txt'))
    writeFileSync(file('keep.txt'), 'second edit\n')
    await checkpoints.finish(chatId, turnId)
    expect(await checkpoints.diff(chatId, turnId, 'keep.txt')).toEqual({
      path: 'keep.txt',
      before: 'original\n',
      after: 'second edit\n',
      binary: false
    })
  })

  it('reverts a turn: restores modified and deleted files and removes added ones', async () => {
    const { turnId } = await turn({ 'keep.txt': 'changed\n', 'new/file.txt': 'new\n', 'gone.txt': null })
    const restored = await checkpoints.revert(chatId, [turnId], root)
    expect(restored.sort()).toEqual(['gone.txt', 'keep.txt', 'new/file.txt'])
    expect(readFileSync(file('keep.txt'), 'utf8')).toBe('original\n')
    expect(readFileSync(file('gone.txt'), 'utf8')).toBe('to be deleted\n')
    expect(existsSync(file('new/file.txt'))).toBe(false)
  })

  it('reverts several turns newest first, back to the state before the oldest', async () => {
    const first = await turn({ 'keep.txt': 'after turn 1\n' })
    const second = await turn({ 'keep.txt': 'after turn 2\n', 'extra.txt': 'x\n' })
    await checkpoints.revert(chatId, [second.turnId, first.turnId], root)
    expect(readFileSync(file('keep.txt'), 'utf8')).toBe('original\n')
    expect(existsSync(file('extra.txt'))).toBe(false)
  })

  it('reverting only the latest turn keeps the earlier turn', async () => {
    await turn({ 'keep.txt': 'after turn 1\n' })
    const second = await turn({ 'keep.txt': 'after turn 2\n' })
    await checkpoints.revert(chatId, [second.turnId], root)
    expect(readFileSync(file('keep.txt'), 'utf8')).toBe('after turn 1\n')
  })

  it('reports binary files without decoding them', async () => {
    writeFileSync(file('image.bin'), Buffer.from([0, 255, 0, 255]))
    const { turnId } = await turn({ 'image.bin': 'now text\n' })
    expect(await checkpoints.diff(chatId, turnId, 'image.bin')).toEqual({ path: 'image.bin', before: null, after: null, binary: true })
    await checkpoints.revert(chatId, [turnId], root)
    expect(readFileSync(file('image.bin'))).toEqual(Buffer.from([0, 255, 0, 255]))
  })

  it('returns null for a file or turn it has no record of', async () => {
    const { turnId } = await turn({ 'keep.txt': 'changed\n' })
    expect(await checkpoints.diff(chatId, turnId, 'other.txt')).toBeNull()
    expect(await checkpoints.diff(chatId, randomUUID(), 'keep.txt')).toBeNull()
  })
})

describe('store', () => {
  let dir: string
  let cleanup: () => void

  beforeEach(() => {
    const temp = tempDir('lc-store-')
    dir = temp.dir
    cleanup = temp.cleanup
  })
  afterEach(() => cleanup())

  it('persists settings, allowlists and chats across restarts', async () => {
    const store = new Store(dir)
    store.update((state) => {
      state.settings.numCtx = 16384
      state.lastMode = 'debug'
    })
    store.project('/tmp/project').allowlist.push('pnpm test')
    await store.flush()
    const id = store.newChatId()
    await store.writeChat({
      meta: { id, title: 'Hello', workspace: '/tmp/project', createdAt: 1, updatedAt: 2 },
      mode: 'develop',
      model: 'm',
      items: [],
      messages: []
    })

    const reopened = new Store(dir)
    expect(reopened.state.settings.numCtx).toBe(16384)
    expect(reopened.state.lastMode).toBe('debug')
    expect(reopened.project('/tmp/project').allowlist).toEqual(['pnpm test'])
    expect((await reopened.listChatMetas('/tmp/project')).map((meta) => meta.title)).toEqual(['Hello'])
    expect(await reopened.listChatMetas('/tmp/other')).toEqual([])
    expect((await reopened.readChat(id))?.meta.title).toBe('Hello')
    await reopened.deleteChat(id)
    expect(await reopened.readChat(id)).toBeNull()
  })

  it('starts with defaults when the state file is corrupt', () => {
    writeFileSync(path.join(dir, 'state.json'), '{ not json')
    expect(new Store(dir).state.settings).toEqual(DEFAULT_SETTINGS)
  })

  it('stores images under validated ids only', async () => {
    const store = new Store(dir)
    const chatId = store.newChatId()
    const ref = await store.saveImage(chatId, Buffer.from('png-bytes'), 'image/png')
    expect(ref.id).toMatch(/^[0-9a-f-]{36}\.png$/)
    expect(await store.readImageBase64(chatId, ref.id)).toBe(Buffer.from('png-bytes').toString('base64'))
    expect(store.imagePath(chatId, '../../state.json')).toBeNull()
    expect(store.imagePath('../..', ref.id)).toBeNull()
    await expect(store.saveImage(chatId, Buffer.from('x'), 'image/svg+xml')).rejects.toThrow(/Unsupported/)
    expect(() => store.chatDir('../outside')).toThrow(/Invalid chat id/)
  })

  it('clamps settings to sane values and ignores junk', () => {
    const base = DEFAULT_SETTINGS
    expect(sanitizeSettings({ numCtx: 10 }, base).numCtx).toBe(4096)
    expect(sanitizeSettings({ numCtx: 1e9 }, base).numCtx).toBe(1048576)
    expect(sanitizeSettings({ maxSteps: 0 }, base).maxSteps).toBe(1)
    expect(sanitizeSettings({ ollamaHost: 'not a url' }, base).ollamaHost).toBe(base.ollamaHost)
    expect(sanitizeSettings({ ollamaHost: 'http://192.168.1.5:11434/' }, base).ollamaHost).toBe('http://192.168.1.5:11434')
    expect(sanitizeSettings({ numCtx: Number.NaN, maxSteps: 'x' as unknown as number }, base)).toEqual(base)
    expect(sanitizeSettings({ fallbackVisionModel: '' }, base).fallbackVisionModel).toBeNull()
    expect(sanitizeSettings({ enabledModelIds: ['ok', ''] }, base).enabledModelIds).toEqual(['ok'])
    expect(sanitizeSettings({ coderModel: '' }, base).coderModel).toBeNull()
    expect(sanitizeSettings({ localRuntime: 'mlx' }, base).localRuntime).toBe('mlx')
    expect(sanitizeSettings({ localRuntime: 'nope' as 'ollama' }, base).localRuntime).toBe('ollama')
  })
})
