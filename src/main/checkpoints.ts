import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { ChangedFile, TurnDiff } from '@shared/types'
import { looksBinary, resolveForWrite, toRelative } from './workspace'

interface CheckpointFile {
  /** Path relative to the project folder. */
  path: string
  /** Base64 content before the turn; null when the file did not exist. */
  before: string | null
  /** Base64 content at the end of the turn; null when the file was deleted. */
  after: string | null
}

interface CheckpointData {
  turnId: string
  workspace: string
  files: CheckpointFile[]
}

interface OpenTurn {
  workspace: string
  /** Before-images keyed by relative path, in the order the files were first touched. */
  before: Map<string, Buffer | null>
}

async function readOrNull(abs: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(abs)
  } catch {
    return null
  }
}

/**
 * Per-turn checkpoints. Before the agent's file tools modify a file for the
 * first time in a turn, its content is saved, so the turn's edits can be
 * listed, diffed and undone. Changes made by shell commands are not tracked.
 */
export class Checkpoints {
  private open = new Map<string, OpenTurn>()

  constructor(private readonly dirForChat: (chatId: string) => string) {}

  private key(chatId: string, turnId: string): string {
    return `${chatId}/${turnId}`
  }

  private file(chatId: string, turnId: string): string {
    if (!/^[0-9a-f-]{36}$/.test(turnId)) throw new Error(`Invalid turn id: ${turnId}`)
    return path.join(this.dirForChat(chatId), `${turnId}.json`)
  }

  begin(chatId: string, turnId: string, workspace: string): void {
    this.open.set(this.key(chatId, turnId), { workspace, before: new Map() })
  }

  /** Save a file's current content the first time it is about to change in this turn. */
  async recordBefore(chatId: string, turnId: string, absPath: string): Promise<void> {
    const turn = this.open.get(this.key(chatId, turnId))
    if (!turn) return
    const rel = toRelative(turn.workspace, absPath)
    if (turn.before.has(rel)) return
    turn.before.set(rel, await readOrNull(absPath))
  }

  /** Close the turn: work out what actually changed and persist it. */
  async finish(chatId: string, turnId: string): Promise<ChangedFile[]> {
    const key = this.key(chatId, turnId)
    const turn = this.open.get(key)
    this.open.delete(key)
    if (!turn || turn.before.size === 0) return []

    const files: CheckpointFile[] = []
    const changed: ChangedFile[] = []
    for (const [rel, before] of turn.before) {
      const after = await readOrNull(path.join(turn.workspace, rel))
      if (before === null && after === null) continue
      if (before !== null && after !== null && before.equals(after)) continue
      files.push({
        path: rel,
        before: before ? before.toString('base64') : null,
        after: after ? after.toString('base64') : null
      })
      changed.push({ path: rel, status: before === null ? 'added' : after === null ? 'deleted' : 'modified' })
    }
    if (files.length === 0) return []
    const data: CheckpointData = { turnId, workspace: turn.workspace, files }
    const file = this.file(chatId, turnId)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, JSON.stringify(data), 'utf8')
    return changed
  }

  private async load(chatId: string, turnId: string): Promise<CheckpointData | null> {
    try {
      return JSON.parse(await fs.readFile(this.file(chatId, turnId), 'utf8')) as CheckpointData
    } catch {
      return null
    }
  }

  /**
   * Put the files of the given turns back to how they were before each turn.
   * `turnIds` must be ordered newest first so later edits are undone before
   * earlier ones. Returns the paths that were restored.
   */
  async revert(chatId: string, turnIds: string[], workspace: string): Promise<string[]> {
    const restored = new Set<string>()
    for (const turnId of turnIds) {
      const data = await this.load(chatId, turnId)
      if (!data) continue
      for (const entry of data.files) {
        // Paths come from disk, so they go through the workspace guard again.
        const abs = resolveForWrite(workspace, entry.path)
        if (entry.before === null) {
          await fs.rm(abs, { force: true })
        } else {
          await fs.mkdir(path.dirname(abs), { recursive: true })
          await fs.writeFile(abs, Buffer.from(entry.before, 'base64'))
        }
        restored.add(entry.path)
      }
    }
    return [...restored]
  }

  /** Before and after content of one file in one turn, for the diff view. */
  async diff(chatId: string, turnId: string, relPath: string): Promise<TurnDiff | null> {
    const data = await this.load(chatId, turnId)
    const entry = data?.files.find((file) => file.path === relPath)
    if (!entry) return null
    const before = entry.before === null ? null : Buffer.from(entry.before, 'base64')
    const after = entry.after === null ? null : Buffer.from(entry.after, 'base64')
    const binary = (before !== null && looksBinary(before)) || (after !== null && looksBinary(after))
    return {
      path: relPath,
      before: binary || before === null ? null : before.toString('utf8'),
      after: binary || after === null ? null : after.toString('utf8'),
      binary
    }
  }
}
