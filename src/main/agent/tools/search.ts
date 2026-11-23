import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolveInWorkspace, toRelative } from '../../workspace'
import { ToolError, optionalBooleanArg, optionalStringArg, stringArg, type ToolDef } from './types'

const MAX_GLOB_RESULTS = 200
const MAX_SEARCH_LINES = 150
const MAX_STDOUT_BYTES = 512 * 1024

/** Folders that are never worth searching, even in projects without a .gitignore. */
const EXCLUDES = ['!**/.git/**', '!**/node_modules/**']

let cachedRgPath: Promise<string> | null = null

/** Path of the bundled ripgrep binary, falling back to `rg` on the PATH. */
export function ripgrepPath(): Promise<string> {
  cachedRgPath ??= (async () => {
    try {
      const { rgPath } = await import('@vscode/ripgrep')
      // Binaries cannot be executed from inside an asar archive; the packaged app unpacks them.
      const unpacked = rgPath.replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked')
      if (existsSync(unpacked)) return unpacked
      if (existsSync(rgPath)) return rgPath
    } catch {
      // Fall through to the PATH lookup.
    }
    return 'rg'
  })()
  return cachedRgPath
}

interface RgResult {
  stdout: string
  stderr: string
  code: number | null
  truncated: boolean
}

async function runRipgrep(args: string[], cwd: string, signal: AbortSignal): Promise<RgResult> {
  const binary = await ripgrepPath()
  return await new Promise<RgResult>((resolve, reject) => {
    const child = spawn(binary, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let truncated = false
    const onAbort = (): void => {
      child.kill('SIGKILL')
    }
    signal.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (data: Buffer) => {
      if (truncated) return
      stdout += data.toString('utf8')
      if (stdout.length > MAX_STDOUT_BYTES) {
        truncated = true
        child.kill('SIGKILL')
      }
    })
    child.stderr.on('data', (data: Buffer) => {
      if (stderr.length < 4000) stderr += data.toString('utf8')
    })
    child.on('error', (error) => {
      signal.removeEventListener('abort', onAbort)
      reject(new ToolError(`Search is unavailable: ${error.message}`))
    })
    child.on('close', (code) => {
      signal.removeEventListener('abort', onAbort)
      resolve({ stdout, stderr, code, truncated })
    })
  })
}

function searchRoot(workspace: string, pathArg: string | undefined): string {
  if (!pathArg) return '.'
  const abs = resolveInWorkspace(workspace, pathArg)
  if (!existsSync(abs)) throw new ToolError(`Path not found: ${pathArg}`)
  return toRelative(workspace, abs)
}

const glob: ToolDef = {
  name: 'glob',
  kind: 'read',
  description:
    'Find files by name pattern, for example "*.ts", "src/**/*.test.tsx" or "**/package.json". Returns matching file paths. Files ignored by .gitignore are skipped.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Glob pattern for the file path.' },
      path: { type: 'string', description: 'Folder to look in, relative to the project folder. Defaults to the whole project.' }
    },
    required: ['pattern']
  },
  async run(args, context) {
    const pattern = stringArg(args, 'pattern').trim()
    if (!pattern) throw new ToolError('The pattern is empty.')
    const root = searchRoot(context.workspace, optionalStringArg(args, 'path'))
    const rgArgs = ['--files', '--hidden', '--sort', 'path', '-g', pattern, ...EXCLUDES.flatMap((g) => ['-g', g]), '--', root]
    const result = await runRipgrep(rgArgs, context.workspace, context.signal)
    if (result.code !== null && result.code > 1) {
      throw new ToolError(`The pattern could not be used: ${result.stderr.trim() || 'unknown error'}`)
    }
    const files = result.stdout
      .split('\n')
      .map((line) => line.replace(/^\.\//, ''))
      .filter((line) => line.length > 0)
    if (files.length === 0) return { content: `No files match "${pattern}".`, summary: 'no matches' }
    const shown = files.slice(0, MAX_GLOB_RESULTS)
    const note = files.length > shown.length ? `\n[${files.length - shown.length} more files not shown. Use a narrower pattern.]` : ''
    const listing = shown.join('\n') + note
    return { content: listing, display: listing, summary: `${files.length} files` }
  }
}

const search: ToolDef = {
  name: 'search',
  kind: 'read',
  description:
    'Search the contents of the project\'s files with a regular expression (ripgrep). Returns matching lines as path:line:text. Files ignored by .gitignore are skipped.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regular expression to search for. Escape special characters to search for them literally.' },
      path: { type: 'string', description: 'File or folder to search, relative to the project folder. Defaults to the whole project.' },
      glob: { type: 'string', description: 'Only search files whose path matches this glob, for example "*.ts". Optional.' },
      case_insensitive: { type: 'boolean', description: 'Ignore upper and lower case. By default, case is ignored only when the pattern is all lower case.' }
    },
    required: ['pattern']
  },
  async run(args, context) {
    const pattern = stringArg(args, 'pattern')
    if (!pattern) throw new ToolError('The pattern is empty.')
    const root = searchRoot(context.workspace, optionalStringArg(args, 'path'))
    const fileGlob = optionalStringArg(args, 'glob')
    const insensitive = optionalBooleanArg(args, 'case_insensitive')

    const rgArgs = [
      '--line-number',
      '--no-heading',
      '--color',
      'never',
      '--hidden',
      '--sort',
      'path',
      '--max-columns',
      '300',
      '--max-columns-preview',
      insensitive ? '--ignore-case' : '--smart-case',
      ...(fileGlob ? ['-g', fileGlob] : []),
      ...EXCLUDES.flatMap((g) => ['-g', g]),
      '-e',
      pattern,
      '--',
      root
    ]
    const result = await runRipgrep(rgArgs, context.workspace, context.signal)
    if (result.code !== null && result.code > 1 && !result.truncated) {
      throw new ToolError(
        `The search failed: ${result.stderr.trim() || 'unknown error'}. If you meant to search for the text literally, escape its special characters.`
      )
    }
    const lines = result.stdout
      .split('\n')
      .map((line) => line.replace(/^\.\//, ''))
      .filter((line) => line.length > 0)
    if (lines.length === 0) return { content: `No matches for "${pattern}".`, summary: 'no matches' }
    const shown = lines.slice(0, MAX_SEARCH_LINES)
    const more = lines.length > shown.length || result.truncated
    const note = more ? `\n[More matches were found than shown. Narrow the pattern, or set path or glob.]` : ''
    const listing = shown.join('\n') + note
    return {
      content: listing,
      display: listing,
      summary: more ? `${shown.length}+ matches` : `${lines.length} matches`
    }
  }
}

export const searchTools: ToolDef[] = [glob, search]
