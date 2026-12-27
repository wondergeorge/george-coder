import { describe, expect, it } from 'vitest'
import { MAX_INDEX_FILE_BYTES, chunkText, isDeclarationLine, shouldIgnorePath } from '../src/main/index/chunker'

describe('which files are indexed', () => {
  it('skips heavy folders, lock files and binaries', () => {
    expect(shouldIgnorePath('node_modules/react/index.js')).toBe(true)
    expect(shouldIgnorePath('src/node_modules/x.ts')).toBe(true)
    expect(shouldIgnorePath('dist/app.js')).toBe(true)
    expect(shouldIgnorePath('.git/config')).toBe(true)
    expect(shouldIgnorePath('pnpm-lock.yaml')).toBe(true)
    expect(shouldIgnorePath('package-lock.json')).toBe(true)
    expect(shouldIgnorePath('logo.png')).toBe(true)
    expect(shouldIgnorePath('archive.tar.gz')).toBe(true)
  })

  it('indexes source, docs and configs', () => {
    expect(shouldIgnorePath('src/main/index.ts')).toBe(false)
    expect(shouldIgnorePath('README.md')).toBe(false)
    expect(shouldIgnorePath('package.json')).toBe(false)
    expect(shouldIgnorePath('src/index.test.ts')).toBe(false)
  })

  it('has a size cap', () => {
    expect(MAX_INDEX_FILE_BYTES).toBe(512 * 1024)
  })
})

describe('declaration lines', () => {
  it('recognises declarations in common languages', () => {
    expect(isDeclarationLine('export function greet() {}')).toBe(true)
    expect(isDeclarationLine('const handler = async (x) => x * 2')).toBe(true)
    expect(isDeclarationLine('class Store {}')).toBe(true)
    expect(isDeclarationLine('def run():')).toBe(true)
    expect(isDeclarationLine('func (a *Agent) start() {}')).toBe(true)
    expect(isDeclarationLine('interface Api {}')).toBe(true)
  })

  it('does not fire on ordinary lines', () => {
    expect(isDeclarationLine('  return value')).toBe(false)
    expect(isDeclarationLine('// a comment about functions')).toBe(false)
    expect(isDeclarationLine('const x = 5')).toBe(false)
  })
})

describe('chunking', () => {
  it('keeps a small file in one chunk', () => {
    const text = 'line one\nline two\nline three'
    const chunks = chunkText('a.txt', text)
    expect(chunks).toHaveLength(1)
    expect(chunks[0].startLine).toBe(1)
    expect(chunks[0].text).toContain('line one')
  })

  it('splits long files near the target size', () => {
    const lines = Array.from({ length: 240 }, (_unused, i) => `line ${i}`)
    const chunks = chunkText('big.txt', lines.join('\n'))
    expect(chunks.length).toBeGreaterThanOrEqual(3)
    // Contiguous coverage, no gaps and no overlap.
    let expected = 1
    for (const chunk of chunks) {
      expect(chunk.startLine).toBe(expected)
      expected += chunk.text.split('\n').length
    }
  })

  it('starts a new chunk at a declaration near the target', () => {
    const lines: string[] = []
    for (let i = 0; i < 60; i++) lines.push(`filler ${i}`)
    lines.push('export function important(): void {}')
    for (let i = 0; i < 60; i++) lines.push(`tail ${i}`)
    const chunks = chunkText('code.ts', lines.join('\n'))
    const second = chunks.find((chunk) => chunk.startLine > 1)
    expect(second).toBeDefined()
    // The declaration is line 61; the chunk should start there or within the target window.
    expect(second!.startLine).toBeLessThanOrEqual(61)
    expect(chunks.some((chunk) => chunk.text.startsWith('export function important'))).toBe(true)
  })

  it('drops empty files', () => {
    expect(chunkText('empty.txt', '')).toHaveLength(0)
    expect(chunkText('blank.txt', '\n\n\n')).toHaveLength(0)
  })
})