import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OutputBuffer } from '../src/main/agent/processes'
import { getTool } from '../src/main/agent/tools'
import { resolvePreviewTarget } from '../src/main/agent/tools/preview'
import { ToolError, truncateMiddle, type ToolResult } from '../src/main/agent/tools/types'
import { buildTerminalScript, findOnPath } from '../src/main/terminal'
import { PathError } from '../src/main/workspace'
import { makeContext, tempDir, type TestContext } from './helpers'

let root: string
let cleanup: () => void
let context: TestContext

async function call(name: string, args: Record<string, unknown>, ctx: TestContext = context): Promise<ToolResult> {
  const tool = getTool(name)
  if (!tool) throw new Error(`no tool ${name}`)
  return tool.run(args, ctx)
}

beforeEach(() => {
  const temp = tempDir('lc-tools-')
  root = temp.dir
  cleanup = temp.cleanup
  context = makeContext(root)
  mkdirSync(path.join(root, 'src'))
  writeFileSync(path.join(root, 'src', 'app.ts'), 'export function greet() {\n  return "hello"\n}\n')
  writeFileSync(path.join(root, 'README.md'), '# Demo\n')
})

afterEach(() => cleanup())

describe('file tools', () => {
  it('writes a new file, creating folders, and records it for undo first', async () => {
    const result = await call('write_file', { path: 'web/css/site.css', content: 'body { margin: 0 }\n' })
    expect(result.isError).toBeFalsy()
    expect(result.content).toBe('Created web/css/site.css (1 lines).')
    expect(readFileSync(path.join(root, 'web/css/site.css'), 'utf8')).toBe('body { margin: 0 }\n')
    expect(context.recorded).toEqual([path.join(root, 'web/css/site.css')])
  })

  it('serialises an object passed as content, as small models do for JSON files', async () => {
    await call('write_file', { path: 'package.json', content: { name: 'demo', private: true } })
    expect(JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))).toEqual({ name: 'demo', private: true })
  })

  it('refuses to write outside the project, into .git, or without content', async () => {
    await expect(call('write_file', { path: '../escape.txt', content: 'x' })).rejects.toThrow(PathError)
    await expect(call('write_file', { path: '/tmp/escape.txt', content: 'x' })).rejects.toThrow(PathError)
    await expect(call('write_file', { path: '.git/hooks/pre-commit', content: 'x' })).rejects.toThrow(PathError)
    await expect(call('write_file', { path: 'a.txt' })).rejects.toThrow(ToolError)
    expect(context.recorded).toEqual([])
  })

  it('reads whole files and line ranges', async () => {
    expect((await call('read_file', { path: 'src/app.ts' })).content).toBe('export function greet() {\n  return "hello"\n}')
    const part = await call('read_file', { path: 'src/app.ts', start_line: 2, end_line: 2 })
    expect(part.content).toBe('[Lines 2-2 of 3 in src/app.ts. Call read_file with start_line and end_line to read other parts.]\n  return "hello"')
    const coerced = await call('read_file', { path: 'src/app.ts', start_line: '3' })
    expect(coerced.content).toContain('[Lines 3-3 of 3 in src/app.ts.]')
  })

  it('explains read failures in a way the model can act on', async () => {
    await expect(call('read_file', { path: 'src/nope.ts' })).rejects.toThrow(/File not found.*list_dir or glob/)
    await expect(call('read_file', { path: 'src' })).rejects.toThrow(/is a folder/)
    await expect(call('read_file', {})).rejects.toThrow(/Missing required argument "path"/)
    await expect(call('read_file', { path: 'src/app.ts', start_line: 99 })).rejects.toThrow(/past the end/)
    writeFileSync(path.join(root, 'blob.bin'), Buffer.from([0, 1, 2]))
    expect((await call('read_file', { path: 'blob.bin' })).content).toContain('binary file')
  })

  it('truncates very long files and says how to read the rest', async () => {
    writeFileSync(path.join(root, 'big.txt'), Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`).join('\n'))
    const result = await call('read_file', { path: 'big.txt' })
    expect(result.content).toMatch(/^\[Lines 1-1200 of 5000 in big\.txt\. Call read_file/)
    expect(result.content).toContain('line 1200')
    expect(result.content).not.toContain('line 1201')
  })

  it('edits a file in place and records it for undo', async () => {
    const result = await call('edit_file', { path: 'src/app.ts', old_string: '"hello"', new_string: '"hi"' })
    expect(result.content).toBe('Edited src/app.ts (1 place).')
    expect(readFileSync(path.join(root, 'src/app.ts'), 'utf8')).toContain('return "hi"')
    expect(context.recorded).toEqual([path.join(root, 'src/app.ts')])
  })

  it('leaves the file untouched and unrecorded when an edit cannot be applied', async () => {
    await expect(call('edit_file', { path: 'src/app.ts', old_string: 'missing', new_string: 'x' })).rejects.toThrow(/not found/)
    await expect(call('edit_file', { path: 'src/new.ts', old_string: 'a', new_string: 'b' })).rejects.toThrow(/Use write_file/)
    expect(readFileSync(path.join(root, 'src/app.ts'), 'utf8')).toContain('"hello"')
    expect(context.recorded).toEqual([])
  })

  it('deletes files but not folders', async () => {
    expect((await call('delete_file', { path: 'README.md' })).content).toBe('Deleted README.md.')
    expect(existsSync(path.join(root, 'README.md'))).toBe(false)
    await expect(call('delete_file', { path: 'src' })).rejects.toThrow(/is a folder/)
    await expect(call('delete_file', { path: 'README.md' })).rejects.toThrow(/File not found/)
    expect(existsSync(path.join(root, 'src'))).toBe(true)
  })

  it('lists folders, optionally nested, without descending into heavy folders', async () => {
    mkdirSync(path.join(root, 'node_modules/pkg'), { recursive: true })
    writeFileSync(path.join(root, 'node_modules/pkg/index.js'), '')
    expect((await call('list_dir', {})).content).toBe('node_modules/\nsrc/\nREADME.md')
    const nested = (await call('list_dir', { depth: 2 })).content
    expect(nested).toContain('src/app.ts')
    expect(nested).toContain('node_modules/ (contents not listed)')
    expect(nested).not.toContain('pkg')
    await expect(call('list_dir', { path: 'README.md' })).rejects.toThrow(/is a file/)
    await expect(call('list_dir', { path: '..' })).rejects.toThrow(PathError)
  })
})

describe('search tools', () => {
  it('finds files by glob', async () => {
    writeFileSync(path.join(root, 'src', 'util.ts'), 'export const x = 1\n')
    expect((await call('glob', { pattern: '*.ts' })).content).toBe('src/app.ts\nsrc/util.ts')
    expect((await call('glob', { pattern: '*.md' })).content).toBe('README.md')
    expect((await call('glob', { pattern: '*.py' })).content).toBe('No files match "*.py".')
  })

  it('searches file contents and reports path, line and text', async () => {
    const result = await call('search', { pattern: 'greet' })
    expect(result.content).toBe('src/app.ts:1:export function greet() {')
    expect((await call('search', { pattern: 'GREET' })).content).toContain('No matches')
    expect((await call('search', { pattern: 'GREET', case_insensitive: true })).content).toContain('src/app.ts:1:')
    expect((await call('search', { pattern: 'Demo', glob: '*.ts' })).content).toContain('No matches')
  })

  it('skips node_modules and .git, and explains an invalid pattern', async () => {
    mkdirSync(path.join(root, 'node_modules/pkg'), { recursive: true })
    writeFileSync(path.join(root, 'node_modules/pkg/index.js'), 'function greet() {}\n')
    mkdirSync(path.join(root, '.git'))
    writeFileSync(path.join(root, '.git/description'), 'greet\n')
    expect((await call('search', { pattern: 'greet' })).content).toBe('src/app.ts:1:export function greet() {')
    await expect(call('search', { pattern: 'greet(' })).rejects.toThrow(/search failed/)
    await expect(call('search', { pattern: 'x', path: '../' })).rejects.toThrow(PathError)
  })
})

describe('shell tools', () => {
  it('runs an approved command in the project folder and returns output and exit code', async () => {
    const result = await call('run_command', { command: 'pwd && echo done' })
    expect(context.approvalsAsked).toEqual(['pwd && echo done'])
    expect(result.isError).toBe(false)
    expect(result.content).toBe(`Exit code 0\n${root}\ndone`)
    expect(result.summary).toBe('exit 0')
  })

  it('reports failures with the exit code and the output', async () => {
    const result = await call('run_command', { command: 'echo oops >&2; exit 3' })
    expect(result.isError).toBe(true)
    expect(result.content).toBe('Failed: exit code 3\noops')
  })

  it('does not run a rejected command', async () => {
    const rejecting = makeContext(root, { approval: 'reject' })
    const result = await call('run_command', { command: 'touch should-not-exist' }, rejecting)
    expect(result.rejected).toBe(true)
    expect(result.content).toContain('rejected')
    expect(existsSync(path.join(root, 'should-not-exist'))).toBe(false)
  })

  it('stops a command that exceeds its timeout and points to background commands', async () => {
    const result = await call('run_command', { command: 'echo start; sleep 30', timeout_seconds: 1 })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('did not finish within 1 seconds')
    expect(result.content).toContain('start_background_command')
    expect(result.content).toContain('start')
  })

  it('refuses a working folder outside the project', async () => {
    await expect(call('run_command', { command: 'ls', cwd: '/tmp' })).rejects.toThrow(PathError)
    await expect(call('run_command', { command: 'ls', cwd: 'README.md' })).rejects.toThrow(/not a folder/)
    await expect(call('run_command', { command: '   ' })).rejects.toThrow(/empty/)
    expect(context.approvalsAsked).toEqual([])
  })

  it('starts, reads and stops a background command', async () => {
    const started = await call('start_background_command', { command: 'echo ready; sleep 30' })
    expect(started.content).toContain('It is still running.')
    expect(started.content).toContain('ready')
    const id = /id "([0-9a-f]+)"/.exec(started.content)?.[1]
    expect(id).toBeTruthy()
    expect(context.patches).toContainEqual({ processId: id, processRunning: true })

    const read = await call('read_command_output', { id, wait_seconds: 0 })
    expect(read.content).toBe('Status: still running\nNew output:\n(no new output)')

    const stopped = await call('stop_command', { id })
    expect(stopped.content).toBe('The command was stopped.')
    expect(context.processes.get(id!)?.running).toBe(false)
    expect((await call('stop_command', { id })).content).toBe('The command had already exited.')
    await expect(call('read_command_output', { id: 'nope' })).rejects.toThrow(/no background command with id "nope"/)
  })

  it('reports a background command that fails immediately', async () => {
    const result = await call('start_background_command', { command: 'echo cannot start >&2; exit 1' })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('exited right away with exit code 1')
    expect(result.content).toContain('cannot start')
  })
})

describe('helpers', () => {
  it('collapses carriage-return progress output and strips colour codes', () => {
    const buffer = new OutputBuffer()
    buffer.push('Downloading 10%\rDownloading 50%\rDownloading 100%\n')
    buffer.push('\u001b[32mdone\u001b[0m\r\n')
    expect(buffer.value).toBe('Downloading 100%\ndone\n')
  })

  it('returns only output produced after a cursor', () => {
    const buffer = new OutputBuffer()
    buffer.push('one\n')
    const cursor = buffer.length
    buffer.push('two\n')
    expect(buffer.since(cursor)).toBe('two\n')
  })

  it('keeps the start and end of long output', () => {
    const text = `START${'x'.repeat(10_000)}END`
    const result = truncateMiddle(text, 1000)
    expect(result.startsWith('START')).toBe(true)
    expect(result.endsWith('END')).toBe(true)
    expect(result).toContain('characters omitted')
    expect(truncateMiddle('short', 1000)).toBe('short')
  })

  it('quotes the folder in the script handed to Terminal', () => {
    const script = buildTerminalScript('pnpm dev', "/Users/me/it's here")
    expect(script.startsWith('#!/bin/bash\n')).toBe(true)
    expect(script).toContain("cd '/Users/me/it'\\''s here' || exit 1")
    expect(script).toContain('\npnpm dev\n')
  })

  it('picks the first terminal that is actually installed', () => {
    expect(findOnPath(['not-a-terminal', 'bash'], '/bin:/usr/bin')).toBe('bash')
    expect(findOnPath(['not-a-terminal'], '/bin:/usr/bin')).toBeNull()
  })
})

describe('screenshot targets', () => {
  it('accepts local URLs and adds the scheme when it is missing', () => {
    expect(resolvePreviewTarget(root, 'http://localhost:5173/')).toBe('http://localhost:5173/')
    expect(resolvePreviewTarget(root, 'localhost:3000/about')).toBe('http://localhost:3000/about')
    expect(resolvePreviewTarget(root, 'http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080/')
    expect(resolvePreviewTarget(root, 'http://[::1]:8080/x')).toBe('http://[::1]:8080/x')
  })

  it('accepts HTML files inside the project', () => {
    writeFileSync(path.join(root, 'index.html'), '<h1>hi</h1>')
    expect(resolvePreviewTarget(root, 'index.html')).toBe(`file://${root}/index.html`)
    expect(resolvePreviewTarget(root, `file://${root}/index.html#top`)).toBe(`file://${root}/index.html#top`)
  })

  it('refuses outside servers, outside files and other schemes', () => {
    expect(() => resolvePreviewTarget(root, 'https://example.com')).toThrow(/only opens pages served from this computer/)
    expect(() => resolvePreviewTarget(root, 'http://localhost.evil.com/')).toThrow(ToolError)
    expect(() => resolvePreviewTarget(root, 'http://evil.com/?localhost')).toThrow(ToolError)
    expect(() => resolvePreviewTarget(root, 'file:///etc/passwd')).toThrow(ToolError)
    expect(() => resolvePreviewTarget(root, '../outside.html')).toThrow(ToolError)
    expect(() => resolvePreviewTarget(root, 'javascript:alert(1)')).toThrow(ToolError)
    expect(() => resolvePreviewTarget(root, 'missing.html')).toThrow(/File not found/)
    expect(() => resolvePreviewTarget(root, '')).toThrow(/empty/)
  })
})
