import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PathError, listDirectory, readFileView, resolveForWrite, resolveInWorkspace, toRelative } from '../src/main/workspace'
import { tempDir } from './helpers'

describe('workspace path guard', () => {
  let root: string
  let outside: string
  let cleanups: (() => void)[] = []

  beforeEach(() => {
    const a = tempDir('lc-root-')
    const b = tempDir('lc-outside-')
    root = a.dir
    outside = b.dir
    cleanups = [a.cleanup, b.cleanup]
    mkdirSync(path.join(root, 'src'))
    writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 1\n')
    writeFileSync(path.join(outside, 'secret.txt'), 'secret')
  })

  afterEach(() => cleanups.forEach((cleanup) => cleanup()))

  it('resolves relative paths inside the project', () => {
    expect(resolveInWorkspace(root, 'src/a.ts')).toBe(path.join(root, 'src', 'a.ts'))
    expect(resolveInWorkspace(root, './src/../src/a.ts')).toBe(path.join(root, 'src', 'a.ts'))
    expect(resolveInWorkspace(root, '.')).toBe(root)
  })

  it('accepts absolute paths that are inside the project', () => {
    expect(resolveInWorkspace(root, path.join(root, 'src', 'a.ts'))).toBe(path.join(root, 'src', 'a.ts'))
  })

  it('accepts paths of files that do not exist yet', () => {
    expect(resolveInWorkspace(root, 'new/deep/file.ts')).toBe(path.join(root, 'new', 'deep', 'file.ts'))
  })

  it('refuses paths that climb out with ".."', () => {
    expect(() => resolveInWorkspace(root, '../x')).toThrow(PathError)
    expect(() => resolveInWorkspace(root, 'src/../../x')).toThrow(PathError)
    expect(() => resolveInWorkspace(root, `../${path.basename(outside)}/secret.txt`)).toThrow(PathError)
  })

  it('refuses absolute paths outside the project', () => {
    expect(() => resolveInWorkspace(root, path.join(outside, 'secret.txt'))).toThrow(PathError)
    expect(() => resolveInWorkspace(root, '/etc/passwd')).toThrow(PathError)
    expect(() => resolveInWorkspace(root, os.homedir())).toThrow(PathError)
  })

  it('refuses a sibling folder whose name starts with the project name', () => {
    expect(() => resolveInWorkspace(root, `${root}-evil/file`)).toThrow(PathError)
  })

  it('refuses home-relative paths, empty paths and non-strings', () => {
    expect(() => resolveInWorkspace(root, '~/.ssh/id_rsa')).toThrow(PathError)
    expect(() => resolveInWorkspace(root, '~')).toThrow(PathError)
    expect(() => resolveInWorkspace(root, '')).toThrow(PathError)
    expect(() => resolveInWorkspace(root, '   ')).toThrow(PathError)
    expect(() => resolveInWorkspace(root, undefined)).toThrow(PathError)
    expect(() => resolveInWorkspace(root, 42)).toThrow(PathError)
    expect(() => resolveInWorkspace(root, 'a\0b')).toThrow(PathError)
  })

  it('refuses to follow a symlink that leads out of the project', () => {
    symlinkSync(outside, path.join(root, 'link'))
    expect(() => resolveInWorkspace(root, 'link/secret.txt')).toThrow(PathError)
    expect(() => resolveInWorkspace(root, 'link/new-file.txt')).toThrow(PathError)
    symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'file-link'))
    expect(() => resolveInWorkspace(root, 'file-link')).toThrow(PathError)
  })

  it('follows a symlink that stays inside the project', () => {
    symlinkSync(path.join(root, 'src'), path.join(root, 'alias'))
    expect(resolveInWorkspace(root, 'alias/a.ts')).toBe(path.join(root, 'src', 'a.ts'))
  })

  it('protects .git and the project root from the write tools', () => {
    expect(() => resolveForWrite(root, '.git/config')).toThrow(PathError)
    expect(() => resolveForWrite(root, '.git')).toThrow(PathError)
    expect(() => resolveForWrite(root, '.')).toThrow(PathError)
    expect(resolveForWrite(root, '.gitignore')).toBe(path.join(root, '.gitignore'))
    expect(resolveForWrite(root, 'src/b.ts')).toBe(path.join(root, 'src', 'b.ts'))
  })

  it('reports paths relative to the project with forward slashes', () => {
    expect(toRelative(root, path.join(root, 'src', 'a.ts'))).toBe('src/a.ts')
    expect(toRelative(root, root)).toBe('.')
  })

  it('lists folders before files and hides .DS_Store', async () => {
    writeFileSync(path.join(root, 'README.md'), '# hi')
    writeFileSync(path.join(root, '.DS_Store'), '')
    const entries = await listDirectory(root, '')
    expect(entries.map((entry) => entry.path)).toEqual(['src', 'README.md'])
    expect(entries[0].isDir).toBe(true)
    await expect(listDirectory(root, '../')).rejects.toThrow(PathError)
  })

  it('classifies files for the viewer', async () => {
    writeFileSync(path.join(root, 'bin.dat'), Buffer.from([1, 2, 0, 3]))
    writeFileSync(path.join(root, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    expect((await readFileView(root, 'src/a.ts')).kind).toBe('text')
    expect((await readFileView(root, 'bin.dat')).kind).toBe('binary')
    expect((await readFileView(root, 'pic.png')).kind).toBe('image')
    expect((await readFileView(root, 'missing.txt')).kind).toBe('missing')
    expect((await readFileView(root, '../outside.txt')).kind).toBe('missing')
  })
})
