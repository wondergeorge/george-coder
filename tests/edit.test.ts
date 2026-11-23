import { describe, expect, it } from 'vitest'
import { applyEdit } from '../src/main/agent/tools/fs'
import { ToolError } from '../src/main/agent/tools/types'

describe('applyEdit (edit_file)', () => {
  const source = 'const a = 1\nconst b = 2\nconst c = a + b\n'

  it('replaces text that occurs exactly once', () => {
    const result = applyEdit(source, 'const b = 2', 'const b = 20')
    expect(result.content).toBe('const a = 1\nconst b = 20\nconst c = a + b\n')
    expect(result.replacements).toBe(1)
  })

  it('can delete text by replacing it with nothing', () => {
    expect(applyEdit(source, 'const b = 2\n', '').content).toBe('const a = 1\nconst c = a + b\n')
  })

  it('handles multi-line old and new strings', () => {
    const result = applyEdit(source, 'const a = 1\nconst b = 2', 'const a = 1\nconst b = 2\nconst d = 4')
    expect(result.content).toContain('const d = 4\nconst c = a + b')
  })

  it('fails when the text is not in the file', () => {
    expect(() => applyEdit(source, 'const z = 9', 'x')).toThrow(ToolError)
    expect(() => applyEdit(source, 'const z = 9', 'x')).toThrow(/not found/)
  })

  it('fails when the text is ambiguous, and says how often it occurs', () => {
    expect(() => applyEdit(source, 'const', 'let')).toThrow(/appears 3 times/)
  })

  it('replaces every occurrence with replace_all', () => {
    const result = applyEdit(source, 'const', 'let', true)
    expect(result.content).toBe('let a = 1\nlet b = 2\nlet c = a + b\n')
    expect(result.replacements).toBe(3)
  })

  it('rejects an empty old_string and a no-op edit', () => {
    expect(() => applyEdit(source, '', 'x')).toThrow(ToolError)
    expect(() => applyEdit(source, 'const a = 1', 'const a = 1')).toThrow(/identical/)
  })

  it('treats "$" sequences in the replacement literally', () => {
    expect(applyEdit('price = X', 'X', '$1 $& $$').content).toBe('price = $1 $& $$')
    expect(applyEdit('a X b X', 'X', '$&', true).content).toBe('a $& b $&')
  })

  it('does not match overlapping occurrences twice', () => {
    expect(() => applyEdit('aaa', 'aa', 'b')).not.toThrow()
    expect(applyEdit('aaa', 'aa', 'b').content).toBe('ba')
  })

  it('matches Unix line endings from the model against a Windows file', () => {
    const windows = 'line one\r\nline two\r\nline three\r\n'
    const result = applyEdit(windows, 'line one\nline two', 'line 1\nline 2')
    expect(result.content).toBe('line 1\r\nline 2\r\nline three\r\n')
  })

  it('is exact about whitespace', () => {
    expect(() => applyEdit('  indented()\n', 'indented() ', 'x')).toThrow(/not found/)
    expect(applyEdit('  indented()\n', '  indented()', 'x').content).toBe('x\n')
  })
})
