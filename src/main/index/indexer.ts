import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { ripgrepPath } from '../agent/tools/search'
import { looksBinary } from '../workspace'
import type { CodebaseIndexStatus } from '@shared/types'
import { MAX_INDEX_FILE_BYTES, chunkText, shouldIgnorePath, type CodeChunk } from './chunker'
import { findEmbeddingProvider, makeCustomProvider, type EmbeddingProvider } from './embedder'
import { deserializeIndex, retrieve, serializeIndex, termsOf, type IndexedChunk, type QueryHit } from './retriever'

/**
 * The codebase index: every text file of the project, split into chunks and
 * embedded by a local model. Rebuilt when the workspace changes, updated when
 * files change, and searched with cosine similarity. When no embedding model
 * can be reached the index stays off and the agent uses its text tools.
 */

const MAX_EMBED_ERRORS = 3
/** Files at most are indexed, so a huge folder cannot stall the app. */
const MAX_FILES = 6000
const SCAN_TIMEOUT_MS = 20_000
const EMBED_TIMEOUT_MS = 60_000

export interface IndexSettings {
  localRuntime: 'ollama' | 'lmstudio' | 'mlx'
  host: string
  embeddingModel: string | null
}

export interface IndexEvents {
  status(status: CodebaseIndexStatus): void
  /** Files that were added, changed or removed from the index. */
  filesChanged(changed: string[]): void
  /** A rebuild finished; the workspace watcher covers these files from now on. */
  indexed(): void
}

interface ScanResult {
  files: { path: string; text: string }[]
  complete: boolean
}

/** One workspace's indexed state, kept together so switching is a swap. */
interface WorkspaceIndex {
  chunksByPath: Map<string, IndexedChunk[]>
  /** Vectors as they were saved, reused when a file's lines did not change. */
  savedByPath: Map<string, IndexedChunk[]>
  /** Folders that were scanned; a scan only updates files inside them. */
  roots: Set<string>
  built: boolean
  /** True while the first full scan is running. */
  scanning: boolean
}

export class CodebaseIndex {
  private workspace: string | null = null
  private provider: EmbeddingProvider | null = null
  private providerKey: string | null = null
  private status: CodebaseIndexStatus = { state: 'off', message: 'Semantic search is off.' }
  private state: WorkspaceIndex = emptyState()
  private saveTimer: NodeJS.Timeout | null = null
  private dirtyTimer: NodeJS.Timeout | null = null
  private dirtyPaths = new Set<string>()
  private buildQueue: Promise<void> = Promise.resolve()
  private generation = 0

  constructor(
    private readonly settings: () => IndexSettings,
    private readonly events: IndexEvents,
    private readonly indexDir: string
  ) {}

  getStatus(): CodebaseIndexStatus {
    return this.status
  }

  private setStatus(status: CodebaseIndexStatus): void {
    this.status = status
    this.events.status(status)
  }

  private get indexFile(): string {
    const hash = createHash('sha1').update(this.workspace ?? '').digest('hex').slice(0, 12)
    return path.join(this.indexDir, `${path.basename(this.workspace ?? 'workspace')}-${hash}.json`)
  }

  /** The runtime and model that must serve the index right now. */
  private providerKeyFor(): string {
    const settings = this.settings()
    return `${settings.localRuntime}|${settings.host}|${settings.embeddingModel ?? ''}`
  }

  /** A workspace was opened: load its index and refresh it in the background. */
  async openWorkspace(workspace: string): Promise<void> {
    this.generation++
    await this.flushSaves()
    this.workspace = workspace
    this.state = emptyState()
    this.dirtyPaths = new Set()
    const key = this.providerKeyFor()
    const sameProvider = this.provider && key === this.providerKey
    if (!sameProvider) {
      this.provider = null
      this.providerKey = null
      void this.rebuild()
      return
    }
    void this.rebuild()
  }

  async closeWorkspace(): Promise<void> {
    this.generation++
    await this.flushSaves()
    this.workspace = null
    this.state = emptyState()
  }

  /** Settings changed: rebuild when the runtime or the chosen embedding model moved. */
  async settingsChanged(): Promise<void> {
    if (!this.workspace) return
    if (this.providerKeyFor() === this.providerKey) return
    void this.rebuild()
  }

  /** One rebuild at a time; later calls replace the pending one. */
  private rebuild(): Promise<void> {
    const generation = this.generation
    const run = async (): Promise<void> => {
      if (generation !== this.generation || !this.workspace) return
      await this.rebuildNow(generation)
    }
    this.buildQueue = this.buildQueue.then(run, run)
    return this.buildQueue
  }

  private async rebuildNow(generation: number): Promise<void> {
    const workspace = this.workspace
    if (!workspace) return
    const settings = this.settings()
    const key = this.providerKeyFor()

    this.setStatus({ state: 'probing', message: 'Looking for an embedding model…' })
    let provider: EmbeddingProvider | null = null
    if (settings.embeddingModel) {
      // The user picked a model; verify it on the chosen runtime before trusting it.
      provider = await verifyCustomProvider(settings.embeddingModel, settings.host, settings.localRuntime)
    } else {
      provider = await findEmbeddingProvider({ host: settings.host, runtime: settings.localRuntime })
    }
    if (generation !== this.generation || this.workspace !== workspace) return

    if (!provider) {
      this.provider = null
      this.providerKey = null
      this.state = emptyState()
      this.setStatus({ state: 'off', message: embeddingFailureMessage(settings, provider) })
      return
    }
    this.provider = provider
    this.providerKey = key

    // A saved index of this workspace and model is loaded; new files are embedded.
    await this.load()
    if (generation !== this.generation) return

    const scan = await this.scan()
    if (generation !== this.generation || this.workspace !== workspace) return

    const total = scan.files.length
    this.setStatus({ state: 'building', done: 0, total, message: `Indexing ${total} files…` })
    let done = 0
    let errors = 0
    let indexed = 0
    for (const file of scan.files) {
      if (generation !== this.generation || this.workspace !== workspace) return
      const wanted = chunkText(file.path, file.text)
      const previous = this.state.chunksByPath.get(file.path)
      if (previous) {
        const reused = reuseVectors(wanted, previous)
        if (reused) {
          this.state.chunksByPath.set(file.path, reused)
          done++
          if (done % 25 === 0) this.setProgress(done, total)
          continue
        }
      }
      try {
        this.state.chunksByPath.set(file.path, await this.embedChunks(wanted, provider))
        indexed++
      } catch (error) {
        errors++
        // A few failures mean the endpoint is broken, not that the files are bad.
        if (errors >= MAX_EMBED_ERRORS) {
          this.provider = null
          this.providerKey = null
          const message = error instanceof Error ? error.message : String(error)
          this.setStatus({ state: 'off', message: `Embedding failed (${message.slice(0, 160)}). Semantic search is off.` })
          return
        }
      }
      done++
      if (done % 25 === 0) this.setProgress(done, total)
    }

    // Files that vanished from disk lose their chunks.
    for (const file of [...this.state.chunksByPath.keys()]) {
      if (!scan.files.some((entry) => entry.path === file)) this.state.chunksByPath.delete(file)
    }
    this.state.roots = new Set(scan.files.map((file) => path.posix.dirname(file.path)))
    this.state.built = true
    void indexed
    this.events.indexed()
    this.setStatus({
      state: 'ready',
      done: total,
      total,
      message: `Semantic search covers ${this.state.chunksByPath.size} files (${this.chunkCount()} chunks).`
    })
    void this.save()
  }

  private chunkCount(): number {
    let count = 0
    for (const chunks of this.state.chunksByPath.values()) count += chunks.length
    return count
  }

  private setProgress(done: number, total: number): void {
    this.setStatus({ state: 'building', done, total, message: `Indexing files… ${done}/${total}` })
  }

  private async embedChunks(chunks: CodeChunk[], provider: EmbeddingProvider): Promise<IndexedChunk[]> {
    const out: IndexedChunk[] = []
    for (const chunk of chunks) {
      out.push({ ...chunk, vector: await provider.embed(chunk.text, AbortSignal.timeout(EMBED_TIMEOUT_MS)), terms: termsOf(chunk.text) })
    }
    return out
  }

  /** Files to index, listed through ripgrep so .gitignore and hidden files behave like the search tool. */
  private async scan(): Promise<ScanResult> {
    const workspace = this.workspace
    if (!workspace) return { files: [], complete: true }
    const binary = await ripgrepPath()
    return await new Promise<ScanResult>((resolve) => {
      const child = spawn(binary, ['--files', '--hidden', '--sort', 'path', '--', '.'], {
        cwd: workspace,
        stdio: ['ignore', 'pipe', 'ignore']
      })
      let stdout = ''
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGKILL')
      }, SCAN_TIMEOUT_MS)
      child.stdout.on('data', (data: Buffer) => {
        if (stdout.length < 4 * 1024 * 1024) stdout += data.toString('utf8')
      })
      child.on('error', () => {
        clearTimeout(timer)
        resolve({ files: [], complete: false })
      })
      child.on('close', async () => {
        clearTimeout(timer)
        const paths = stdout
          .split('\n')
          .map((line) => line.replace(/^\.\//, ''))
          .filter((line) => line.length > 0 && !shouldIgnorePath(line))
          .slice(0, MAX_FILES)
        const files: { path: string; text: string }[] = []
        for (const rel of paths) {
          try {
            const abs = path.join(workspace, rel)
            const stat = await fs.stat(abs)
            if (!stat.isFile() || stat.size > MAX_INDEX_FILE_BYTES) continue
            const data = await fs.readFile(abs)
            if (looksBinary(data)) continue
            files.push({ path: rel, text: data.toString('utf8') })
          } catch {
            // The file went away mid-scan.
          }
        }
        resolve({ files, complete: !timedOut })
      })
    })
  }

  // ----------------------------------------------------------- file changes

  /** From the workspace watcher: queue files for re-indexing after a short pause. */
  onFilesChanged(changed: readonly string[]): void {
    if (!this.workspace || !this.provider || !this.state.built) return
    for (const rel of changed) {
      if (!rel || shouldIgnorePath(rel)) continue
      this.dirtyPaths.add(rel)
    }
    if (!this.dirtyTimer) {
      this.dirtyTimer = setTimeout(() => {
        this.dirtyTimer = null
        void this.refreshDirty()
      }, 1200)
    }
  }

  private async refreshDirty(): Promise<void> {
    const workspace = this.workspace
    const provider = this.provider
    if (!workspace || !provider || !this.state.built || this.dirtyPaths.size === 0) return
    const paths = [...this.dirtyPaths]
    this.dirtyPaths.clear()
    const changedFiles: string[] = []
    for (const rel of paths) {
      const abs = path.join(workspace, rel)
      let stat: Awaited<ReturnType<typeof fs.stat>> | null = null
      try {
        stat = await fs.stat(abs)
      } catch {
        stat = null
      }
      if (!stat?.isFile() || stat.size > MAX_INDEX_FILE_BYTES) {
        if (this.state.chunksByPath.delete(rel)) changedFiles.push(rel)
        this.state.savedByPath.delete(rel)
        continue
      }
      const data = await fs.readFile(abs).catch(() => null)
      if (!data || looksBinary(data)) continue
      const wanted = chunkText(rel, data.toString('utf8'))
      const previous = this.state.chunksByPath.get(rel)
      const reused = previous ? reuseVectors(wanted, previous) : null
      if (reused) {
        this.state.chunksByPath.set(rel, reused)
        changedFiles.push(rel)
        continue
      }
      try {
        this.state.chunksByPath.set(rel, await this.embedChunks(wanted, provider))
        changedFiles.push(rel)
      } catch {
        // Keep the old chunks; the next change retries.
      }
    }
    if (changedFiles.length > 0) this.events.filesChanged(changedFiles)
    void this.save()
  }

  // ----------------------------------------------------------------- search

  /** Embed the query and rank the stored chunks. Null when the index cannot answer. */
  async query(queryText: string, limit: number, signal: AbortSignal): Promise<QueryHit[] | null> {
    const provider = this.provider
    if (!provider || !this.state.built || this.status.state !== 'ready') return null
    const chunks: IndexedChunk[] = []
    for (const indexed of this.state.chunksByPath.values()) chunks.push(...indexed)
    if (chunks.length === 0) return null
    const vector = await provider.embed(queryText, signal)
    return retrieve({ model: provider.model ?? 'unknown', chunks }, vector, queryText, limit)
  }

  // -------------------------------------------------------------- storage

  private async load(): Promise<void> {
    const file = this.indexFile
    if (!existsSync(file)) return
    try {
      const stored = deserializeIndex(JSON.parse(await fs.readFile(file, 'utf8')))
      const settings = this.settings()
      // A saved index only counts when the chosen model matches what built it.
      if (!stored || stored.chunks.length === 0) return
      const expected = settings.embeddingModel ?? this.provider?.model
      if (expected && stored.model !== expected) return
      const byPath = new Map<string, IndexedChunk[]>()
      for (const chunk of stored.chunks) {
        const list = byPath.get(chunk.path) ?? []
        list.push(chunk)
        byPath.set(chunk.path, list)
      }
      this.state.savedByPath = byPath
    } catch {
      // A corrupt index is rebuilt from scratch.
    }
  }

  private async save(): Promise<void> {
    if (!this.workspace || this.state.chunksByPath.size === 0 || !this.provider) return
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      void this.saveNow()
    }, 1500)
  }

  private async saveNow(): Promise<void> {
    if (!this.workspace || !this.provider) return
    const chunks: IndexedChunk[] = []
    for (const indexed of this.state.chunksByPath.values()) chunks.push(...indexed)
    const data = serializeIndex({ model: this.provider.model ?? 'unknown', chunks })
    try {
      await fs.mkdir(this.indexDir, { recursive: true })
      const file = this.indexFile
      const tmp = `${file}.${process.pid}.tmp`
      await fs.writeFile(tmp, JSON.stringify(data), 'utf8')
      await fs.rename(tmp, file)
    } catch (error) {
      console.error('Could not save the codebase index:', error)
    }
  }

  private async flushSaves(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    if (this.dirtyTimer) {
      clearTimeout(this.dirtyTimer)
      this.dirtyTimer = null
    }
    await this.buildQueue
    await this.saveNow()
  }
}

function emptyState(): WorkspaceIndex {
  return { chunksByPath: new Map(), savedByPath: new Map(), roots: new Set(), built: false, scanning: false }
}

/**
 * Keep stored vectors for chunks whose text is unchanged. Returns null when
 * any chunk changed, so the caller embeds the file from scratch.
 */
function reuseVectors(wanted: readonly CodeChunk[], previous: readonly IndexedChunk[]): IndexedChunk[] | null {
  const leftovers = [...previous]
  const out: IndexedChunk[] = []
  for (const chunk of wanted) {
    const at = leftovers.findIndex((entry) => entry.startLine === chunk.startLine && entry.text === chunk.text)
    if (at === -1) return null
    out.push(leftovers.splice(at, 1)[0])
  }
  return out
}

async function verifyCustomProvider(
  model: string,
  host: string,
  runtime: 'ollama' | 'lmstudio' | 'mlx'
): Promise<EmbeddingProvider | null> {
  const provider = makeCustomProvider(model, host, runtime)
  try {
    const vector = await provider.embed('embedding check', AbortSignal.timeout(EMBED_TIMEOUT_MS))
    return vector.length > 0 ? provider : null
  } catch {
    return null
  }
}

function embeddingFailureMessage(settings: IndexSettings, provider: EmbeddingProvider | null): string {
  if (provider) return provider.reason ?? 'Semantic search is off.'
  if (settings.embeddingModel) {
    return `The embedding model "${settings.embeddingModel}" could not be reached on ${settings.localRuntime}. Pick another one, or set it to Automatic.`
  }
  return 'No embedding model is available, so semantic search is off.'
}
