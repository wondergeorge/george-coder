import { realpathSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { watch, type FSWatcher } from 'chokidar'
import type { DirEntry, FileView } from '@shared/types'

/** Thrown when a path given by the model is unusable. The message is shown to the model. */
export class PathError extends Error {}

/** Directories whose contents are not watched or listed recursively. They still appear in the tree. */
export const HEAVY_DIRS = new Set([
  'node_modules',
  '.git',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  'target',
  '.cache'
])

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
}

const MAX_TEXT_VIEW_BYTES = 2 * 1024 * 1024
const MAX_IMAGE_VIEW_BYTES = 12 * 1024 * 1024

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

/**
 * Resolve symlinks for the part of `target` that exists, and append the rest unchanged.
 * This lets us check paths of files that are about to be created.
 */
function realpathOfExistingPart(target: string): string {
  const missing: string[] = []
  let current = target
  for (;;) {
    try {
      return path.join(realpathSync.native(current), ...missing.reverse())
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return target
      missing.push(path.basename(current))
      current = parent
    }
  }
}

/** Canonical form of a folder chosen as workspace. */
export function canonicalRoot(root: string): string {
  return realpathSync.native(path.resolve(root))
}

/**
 * The workspace guard: turn a model-supplied path into an absolute path and
 * refuse anything that ends up outside the project folder, including through
 * "..", absolute paths, "~" and symlinks.
 */
export function resolveInWorkspace(root: string, input: unknown): string {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new PathError('The path is missing. Give a path relative to the project folder.')
  }
  const raw = input.trim()
  if (raw.includes('\0')) throw new PathError('The path contains an invalid character.')
  const outside = `"${raw}" is outside the project folder. Only paths inside the project folder are allowed.`
  if (raw === '~' || raw.startsWith('~/')) throw new PathError(outside)

  const realRoot = canonicalRoot(root)
  const real = realpathOfExistingPart(path.resolve(realRoot, raw))
  if (!isInside(realRoot, real)) throw new PathError(outside)
  return real
}

/** Like `resolveInWorkspace`, for tools that modify files: also protects the project root and `.git`. */
export function resolveForWrite(root: string, input: unknown): string {
  const abs = resolveInWorkspace(root, input)
  const rel = toRelative(root, abs)
  if (rel === '.') throw new PathError('The path points at the project folder itself, not at a file.')
  if (rel === '.git' || rel.startsWith('.git/')) {
    throw new PathError('Files inside .git cannot be modified directly. Use git commands instead.')
  }
  return abs
}

/** Path relative to the workspace with forward slashes; "." for the root itself. */
export function toRelative(root: string, abs: string): string {
  const rel = path.relative(canonicalRoot(root), abs)
  return rel === '' ? '.' : rel.split(path.sep).join('/')
}

export async function listDirectory(root: string, relPath: string): Promise<DirEntry[]> {
  const abs = resolveInWorkspace(root, relPath || '.')
  const dirents = await fs.readdir(abs, { withFileTypes: true })
  const entries: DirEntry[] = []
  for (const dirent of dirents) {
    if (dirent.name === '.DS_Store') continue
    let isDir = dirent.isDirectory()
    if (dirent.isSymbolicLink()) {
      try {
        isDir = (await fs.stat(path.join(abs, dirent.name))).isDirectory()
      } catch {
        isDir = false
      }
    }
    entries.push({ name: dirent.name, path: toRelative(root, path.join(abs, dirent.name)), isDir })
  }
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  })
  return entries
}

/**
 * Paths of project files whose path contains `query`, for the @-mention menu.
 * Listed through ripgrep so .gitignore is honoured; binary-looking files are
 * filtered by the caller. Capped so the menu never waits on a huge folder.
 */
export async function listMentionCandidates(root: string, query: string, limit = 300): Promise<string[]> {
  const { spawn } = await import('node:child_process')
  const { ripgrepPath } = await import('./agent/tools/search')
  const binary = await ripgrepPath()
  const needle = query.trim().toLowerCase()
  return await new Promise<string[]>((resolve) => {
    const child = spawn(binary, ['--files', '--hidden', '--sort', 'path', '--', '.'], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    let stdout = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
    child.stdout.on('data', (data: Buffer) => {
      if (stdout.length < 2 * 1024 * 1024) stdout += data.toString('utf8')
    })
    child.on('error', () => {
      clearTimeout(timer)
      resolve([])
    })
    child.on('close', () => {
      clearTimeout(timer)
      const paths = stdout
        .split('\n')
        .map((line) => line.replace(/^\.\//, ''))
        .filter((line) => line.length > 0 && line !== '.DS_Store')
      if (!needle) return resolve(paths.slice(0, limit))
      const matches: string[] = []
      for (const file of paths) {
        if (file.toLowerCase().includes(needle)) matches.push(file)
        if (matches.length >= limit) break
      }
      resolve(matches)
    })
  })
}

export function looksBinary(buffer: Buffer): boolean {
  const end = Math.min(buffer.length, 8192)
  for (let i = 0; i < end; i++) if (buffer[i] === 0) return true
  return false
}

/** Read a file for the read-only viewer. */
export async function readFileView(root: string, relPath: string): Promise<FileView> {
  let abs: string
  let size: number
  try {
    abs = resolveInWorkspace(root, relPath)
    const stat = await fs.stat(abs)
    if (!stat.isFile()) return { kind: 'missing', path: relPath }
    size = stat.size
  } catch {
    return { kind: 'missing', path: relPath }
  }
  const mime = IMAGE_MIME[path.extname(abs).toLowerCase()]
  if (mime) {
    if (size > MAX_IMAGE_VIEW_BYTES) return { kind: 'too-large', path: relPath, size }
    const data = await fs.readFile(abs)
    return { kind: 'image', path: relPath, size, dataUrl: `data:${mime};base64,${data.toString('base64')}` }
  }
  if (size > MAX_TEXT_VIEW_BYTES) return { kind: 'too-large', path: relPath, size }
  const data = await fs.readFile(abs)
  if (looksBinary(data)) return { kind: 'binary', path: relPath, size }
  return { kind: 'text', path: relPath, size, content: data.toString('utf8') }
}

/** Short listing of the project root, used in the system prompt. */
export async function describeTopLevel(root: string, limit = 60): Promise<string> {
  try {
    const entries = await listDirectory(root, '.')
    if (entries.length === 0) return '(the folder is empty)'
    const lines = entries.slice(0, limit).map((entry) => (entry.isDir ? `${entry.name}/` : entry.name))
    if (entries.length > limit) lines.push(`... and ${entries.length - limit} more`)
    return lines.join('\n')
  } catch {
    return '(could not list the folder)'
  }
}

/**
 * Watches the project folder and reports, debounced, which directories and
 * files changed so the tree and the viewer can refresh.
 */
export class WorkspaceWatcher {
  private watcher: FSWatcher
  private dirs = new Set<string>()
  private files = new Set<string>()
  private timer: NodeJS.Timeout | null = null

  constructor(
    private readonly root: string,
    private readonly onChange: (dirs: string[], files: string[]) => void
  ) {
    this.watcher = watch(root, {
      ignoreInitial: true,
      followSymlinks: false,
      ignored: (candidate: string) => this.isIgnored(candidate)
    })
    this.watcher.on('all', (_event, changed) => this.record(changed))
    this.watcher.on('error', (error) => console.error('File watcher error:', error))
  }

  /** Ignore everything *inside* heavy directories, but not the directories themselves. */
  private isIgnored(candidate: string): boolean {
    const rel = path.relative(this.root, candidate)
    if (rel === '' || rel.startsWith('..')) return false
    const parts = rel.split(path.sep)
    if (parts[parts.length - 1] === '.DS_Store') return true
    return parts.slice(0, -1).some((part) => HEAVY_DIRS.has(part))
  }

  private record(changed: string): void {
    const rel = path.relative(this.root, changed).split(path.sep).join('/')
    if (rel === '' || rel.startsWith('..')) return
    this.files.add(rel)
    const parent = path.posix.dirname(rel)
    this.dirs.add(parent === '.' ? '' : parent)
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      const dirs = [...this.dirs]
      const files = [...this.files]
      this.dirs.clear()
      this.files.clear()
      this.onChange(dirs, files)
    }, 120)
  }

  async close(): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    await this.watcher.close()
  }
}
