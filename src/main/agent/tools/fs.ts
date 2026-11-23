import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  HEAVY_DIRS,
  listDirectory,
  looksBinary,
  resolveForWrite,
  resolveInWorkspace,
  toRelative
} from '../../workspace'
import {
  ToolError,
  optionalBooleanArg,
  optionalNumberArg,
  optionalStringArg,
  stringArg,
  type ToolDef
} from './types'

const MAX_READ_BYTES = 5 * 1024 * 1024
const MAX_READ_LINES = 1200
const MAX_READ_CHARS = 50_000
const MAX_LIST_ENTRIES = 400
const MAX_LIST_DEPTH = 3

async function statOrNull(abs: string) {
  try {
    return await fs.stat(abs)
  } catch {
    return null
  }
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0
  let index = haystack.indexOf(needle)
  while (index !== -1) {
    count++
    index = haystack.indexOf(needle, index + needle.length)
  }
  return count
}

/**
 * The core of edit_file: replace an exact piece of text. Fails with an
 * explanation the model can act on when the text is missing or ambiguous.
 */
export function applyEdit(
  content: string,
  oldString: string,
  newString: string,
  replaceAll = false
): { content: string; replacements: number } {
  if (oldString === '') {
    throw new ToolError('old_string is empty. Give the exact text to replace, or use write_file to write a whole file.')
  }
  if (oldString === newString) {
    throw new ToolError('old_string and new_string are identical, so there is nothing to change.')
  }
  let target = oldString
  let replacement = newString
  let count = countOccurrences(content, target)
  if (count === 0 && content.includes('\r\n') && !oldString.includes('\r\n')) {
    // The file uses Windows line endings and the model sent Unix ones.
    target = oldString.replace(/\n/g, '\r\n')
    replacement = newString.replace(/\r?\n/g, '\r\n')
    count = countOccurrences(content, target)
  }
  if (count === 0) {
    throw new ToolError(
      'old_string was not found in the file. It must match the file exactly, including spaces and line breaks. Read the file again and copy the text from it.'
    )
  }
  if (count > 1 && !replaceAll) {
    throw new ToolError(
      `old_string appears ${count} times in the file. Include more surrounding lines so it matches one place only, or set replace_all to true.`
    )
  }
  if (replaceAll) {
    return { content: content.split(target).join(replacement), replacements: count }
  }
  const index = content.indexOf(target)
  return {
    content: content.slice(0, index) + replacement + content.slice(index + target.length),
    replacements: 1
  }
}

function lineCount(text: string): number {
  if (text === '') return 0
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
}

const listDir: ToolDef = {
  name: 'list_dir',
  kind: 'read',
  description:
    'List the files and folders in a folder of the project. Folders end with "/". Use depth 2 or 3 to see nested folders at once.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Folder to list, relative to the project folder. Defaults to the project folder.' },
      depth: { type: 'integer', description: 'How many levels to list, 1 to 3. Defaults to 1.' }
    },
    required: []
  },
  async run(args, context) {
    const target = optionalStringArg(args, 'path') ?? '.'
    const depth = Math.min(MAX_LIST_DEPTH, Math.max(1, Math.round(optionalNumberArg(args, 'depth') ?? 1)))
    const abs = resolveInWorkspace(context.workspace, target)
    const stat = await statOrNull(abs)
    if (!stat) throw new ToolError(`Folder not found: ${target}`)
    if (!stat.isDirectory()) throw new ToolError(`${target} is a file, not a folder. Use read_file to read it.`)

    const lines: string[] = []
    let truncated = false
    const walk = async (rel: string, level: number): Promise<void> => {
      const entries = await listDirectory(context.workspace, rel)
      for (const entry of entries) {
        if (lines.length >= MAX_LIST_ENTRIES) {
          truncated = true
          return
        }
        if (!entry.isDir) {
          lines.push(entry.path)
          continue
        }
        const skip = HEAVY_DIRS.has(entry.name)
        lines.push(skip && level < depth ? `${entry.path}/ (contents not listed)` : `${entry.path}/`)
        if (!skip && level < depth) await walk(entry.path, level + 1)
      }
    }
    await walk(toRelative(context.workspace, abs), 1)

    if (lines.length === 0) return { content: 'The folder is empty.', summary: 'empty' }
    const note = truncated ? `\n[Stopped after ${MAX_LIST_ENTRIES} entries. List a subfolder to see more.]` : ''
    const listing = lines.join('\n') + note
    return { content: listing, display: listing, summary: `${lines.length} entries` }
  }
}

const readFile: ToolDef = {
  name: 'read_file',
  kind: 'read',
  description:
    'Read a text file from the project. For long files, pass start_line and end_line to read a part of it.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File to read, relative to the project folder.' },
      start_line: { type: 'integer', description: 'First line to read, starting at 1. Optional.' },
      end_line: { type: 'integer', description: 'Last line to read, inclusive. Optional.' }
    },
    required: ['path']
  },
  async run(args, context) {
    const target = stringArg(args, 'path')
    const abs = resolveInWorkspace(context.workspace, target)
    const stat = await statOrNull(abs)
    if (!stat) throw new ToolError(`File not found: ${target}. Use list_dir or glob to find the right path.`)
    if (stat.isDirectory()) throw new ToolError(`${target} is a folder. Use list_dir to see what is in it.`)
    if (stat.size > MAX_READ_BYTES) {
      throw new ToolError(`${target} is too large to read (${stat.size} bytes). Use search to find the relevant part.`)
    }
    const data = await fs.readFile(abs)
    if (looksBinary(data)) {
      return { content: `${target} is a binary file (${stat.size} bytes) and cannot be shown as text.`, summary: 'binary' }
    }
    const text = data.toString('utf8')
    const lines = text.split('\n')
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
    const total = lines.length

    const startArg = optionalNumberArg(args, 'start_line')
    const endArg = optionalNumberArg(args, 'end_line')
    const start = Math.max(1, Math.round(startArg ?? 1))
    let end = Math.min(total, Math.round(endArg ?? total))
    if (start > total && total > 0) {
      throw new ToolError(`start_line ${start} is past the end of the file, which has ${total} lines.`)
    }
    if (end < start) end = Math.min(total, start)
    end = Math.min(end, start + MAX_READ_LINES - 1)

    let body = lines.slice(start - 1, end).join('\n')
    let shownEnd = end
    if (body.length > MAX_READ_CHARS) {
      body = body.slice(0, MAX_READ_CHARS)
      shownEnd = start + body.split('\n').length - 1
    }
    const partial = start > 1 || shownEnd < total
    if (!partial) return { content: body === '' ? '(the file is empty)' : body, summary: `${total} lines` }
    const more = shownEnd < total ? ' Call read_file with start_line and end_line to read other parts.' : ''
    return {
      content: `[Lines ${start}-${shownEnd} of ${total} in ${target}.${more}]\n${body}`,
      summary: `lines ${start}-${shownEnd} of ${total}`
    }
  }
}

const writeFile: ToolDef = {
  name: 'write_file',
  kind: 'write',
  description:
    'Create a file or replace its whole content. Missing folders are created. Use edit_file instead for small changes to an existing file.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File to write, relative to the project folder.' },
      content: { type: 'string', description: 'The complete new content of the file.' }
    },
    required: ['path', 'content']
  },
  async run(args, context) {
    const target = stringArg(args, 'path')
    const raw = args.content
    let content: string
    if (typeof raw === 'string') content = raw
    else if (raw !== null && typeof raw === 'object') content = `${JSON.stringify(raw, null, 2)}\n`
    else if (typeof raw === 'number' || typeof raw === 'boolean') content = String(raw)
    else throw new ToolError('Missing required argument "content" (the full text of the file).')

    const abs = resolveForWrite(context.workspace, target)
    const stat = await statOrNull(abs)
    if (stat?.isDirectory()) throw new ToolError(`${target} is a folder, so it cannot be written as a file.`)
    await context.recordBeforeWrite(abs)
    await fs.mkdir(path.dirname(abs), { recursive: true })
    await fs.writeFile(abs, content, 'utf8')
    const lines = lineCount(content)
    const verb = stat ? 'Replaced' : 'Created'
    return { content: `${verb} ${toRelative(context.workspace, abs)} (${lines} lines).`, summary: `${lines} lines` }
  }
}

const editFile: ToolDef = {
  name: 'edit_file',
  kind: 'write',
  description:
    'Change part of an existing file by replacing old_string with new_string. old_string must match the file exactly and, unless replace_all is true, must occur exactly once. Read the file first.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File to edit, relative to the project folder.' },
      old_string: { type: 'string', description: 'The exact text to replace, copied from the file.' },
      new_string: { type: 'string', description: 'The text to put in its place. May be empty to delete the text.' },
      replace_all: { type: 'boolean', description: 'Replace every occurrence instead of exactly one. Defaults to false.' }
    },
    required: ['path', 'old_string', 'new_string']
  },
  async run(args, context) {
    const target = stringArg(args, 'path')
    const oldString = stringArg(args, 'old_string')
    const newString = typeof args.new_string === 'string' ? args.new_string : stringArg(args, 'new_string')
    const replaceAll = optionalBooleanArg(args, 'replace_all') ?? false

    const abs = resolveForWrite(context.workspace, target)
    const stat = await statOrNull(abs)
    if (!stat) throw new ToolError(`File not found: ${target}. Use write_file to create a new file.`)
    if (stat.isDirectory()) throw new ToolError(`${target} is a folder, not a file.`)
    const data = await fs.readFile(abs)
    if (looksBinary(data)) throw new ToolError(`${target} is a binary file and cannot be edited as text.`)

    const result = applyEdit(data.toString('utf8'), oldString, newString, replaceAll)
    await context.recordBeforeWrite(abs)
    await fs.writeFile(abs, result.content, 'utf8')
    const places = result.replacements === 1 ? '1 place' : `${result.replacements} places`
    return { content: `Edited ${toRelative(context.workspace, abs)} (${places}).`, summary: places }
  }
}

const deleteFile: ToolDef = {
  name: 'delete_file',
  kind: 'write',
  description: 'Delete one file from the project. Folders cannot be deleted with this tool.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File to delete, relative to the project folder.' }
    },
    required: ['path']
  },
  async run(args, context) {
    const target = stringArg(args, 'path')
    const abs = resolveForWrite(context.workspace, target)
    const stat = await statOrNull(abs)
    if (!stat) throw new ToolError(`File not found: ${target}. Nothing was deleted.`)
    if (stat.isDirectory()) {
      throw new ToolError(`${target} is a folder. delete_file only deletes single files.`)
    }
    await context.recordBeforeWrite(abs)
    await fs.unlink(abs)
    return { content: `Deleted ${toRelative(context.workspace, abs)}.`, summary: 'deleted' }
  }
}

export const fsTools: ToolDef[] = [listDir, readFile, writeFile, editFile, deleteFile]
