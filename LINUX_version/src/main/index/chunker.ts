/**
 * Splits project files into chunks small enough to embed: about TARGET_LINES
 * lines each, starting a new chunk on a declaration line when one is found.
 */

/** Files larger than this are not indexed. */
export const MAX_INDEX_FILE_BYTES = 512 * 1024
const TARGET_LINES = 50

/** Folders that are never indexed. */
export const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'build',
  'out',
  'target',
  '.next',
  '.cache',
  '.idea',
  '.vscode',
  'coverage',
  '.turbo',
  'DerivedData'
])

/** Files that are never worth embedding. */
const IGNORED_FILES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'bun.lock',
  'Cargo.lock',
  'poetry.lock',
  'uv.lock',
  'Gemfile.lock',
  'go.sum',
  'composer.lock'
])

const BINARY_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'bmp', 'tiff', 'icns',
  'pdf', 'zip', 'gz', 'tar', 'bz2', 'xz', '7z', 'rar', 'dmg', 'exe', 'dll',
  'so', 'dylib', 'class', 'jar', 'wasm', 'mp3', 'mp4', 'wav', 'mov', 'ttf',
  'otf', 'woff', 'woff2', 'eot', 'pyc', 'pyo', 'o', 'a', 'obj', 'bin', 'db',
  'sqlite', 'sqlite3', 'parcel', 'node', 'DS_Store'
])

/** Files the search tool never returns; the index skips them too. */
export function shouldIgnorePath(relPath: string): boolean {
  const parts = relPath.split('/')
  if (parts.some((part) => IGNORED_DIRS.has(part))) return true
  if (IGNORED_FILES.has(parts[parts.length - 1])) return true
  return BINARY_EXTENSIONS.has(parts[parts.length - 1].split('.').pop()?.toLowerCase() ?? '')
}

export function looksBinary(buffer: Buffer): boolean {
  const end = Math.min(buffer.length, 8192)
  for (let i = 0; i < end; i++) if (buffer[i] === 0) return true
  return false
}

const DECLARATION =
  /^\s*(?:(?:export|declare|abstract|public|private|protected|static|async|final|sealed|open|data|pub)\s+)*(?:def|class|function|func|fn|interface|type|enum|struct|trait|impl|module|namespace|protocol|extension|route|service|component)\b/
const JS_FUNCTION = /^\s*(?:export\s+)?(?:async\s+)?function\s/
/** `const name = ...` counts only when it binds a function, arrow or class. */
const JS_BINDING = /^\s*(?:export\s+)?(?:const|let|var)\s+\w+\s*=\s*(?:async\s+)?(?:\([^)]*\)\s*=>|function\b|class\b)/

export function isDeclarationLine(line: string): boolean {
  return DECLARATION.test(line) || JS_FUNCTION.test(line) || JS_BINDING.test(line)
}

export interface CodeChunk {
  path: string
  /** 1-based line where the chunk starts. */
  startLine: number
  text: string
}

/**
 * Split text into chunks. A new chunk starts after roughly TARGET_LINES lines,
 * but when a declaration line appears in the second half of a chunk the split
 * moves there, so code blocks stay together.
 */
export function chunkText(path: string, text: string): CodeChunk[] {
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  const chunks: CodeChunk[] = []
  let start = 0

  const flush = (end: number): void => {
    const body = lines.slice(start, end)
    const content = body.join('\n').trim()
    if (content) chunks.push({ path, startLine: start + 1, text: content })
    start = end
  }

  let index = 0
  while (index < lines.length) {
    const targetEnd = Math.min(lines.length, index + TARGET_LINES)
    let cut = targetEnd

    if (targetEnd < lines.length) {
      // Prefer the first declaration at or after the target point.
      for (let i = targetEnd; i < Math.min(lines.length, targetEnd + 30); i++) {
        if (isDeclarationLine(lines[i])) {
          cut = i
          break
        }
      }
      // Otherwise move back to a declaration between half and the target, so
      // short chunks never appear when a nearby split would do.
      if (cut === targetEnd) {
        const half = index + Math.floor(TARGET_LINES / 2)
        for (let i = Math.max(half, index + 1); i < targetEnd; i++) {
          if (isDeclarationLine(lines[i])) {
            cut = i
            break
          }
        }
      }
    }

    flush(cut)
    index = cut
  }
  return chunks
}