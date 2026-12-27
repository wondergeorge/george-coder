import path from 'node:path'
import { truncateMiddle } from './agent/tools/types'

/**
 * Turns attached documents into text the model can read. Images never come
 * here (they travel as pixels); everything else is dispatched on its file
 * extension. Archives are refused outright.
 */

/** One attachment contributes at most this much text; the head and the tail survive. */
export const MAX_ATTACHMENT_CHARS = 30_000

/** Compressed files are never attachments: they hold many files and no readable text of their own. */
export const REFUSED_EXTENSIONS = new Set([
  'zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'dmg', 'iso', 'z', 'lz', 'lz4', 'zst'
])

/** Text read as it is: code, markup, data, logs. */
const PLAIN_TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'ndjson', 'xml', 'yaml', 'yml', 'toml',
  'ini', 'cfg', 'env', 'log', 'html', 'htm', 'svg', 'css', 'scss', 'less',
  'js', 'mjs', 'cjs', 'ts', 'mts', 'tsx', 'jsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts',
  'swift', 'c', 'h', 'cpp', 'hpp', 'cs', 'php', 'sh', 'zsh', 'bash', 'sql', 'graphql', 'vue', 'svelte'
])

export interface AttachmentExtraction {
  /** What the model receives. Empty when the file could not be read. */
  text: string
  /** True when the text was longer than the cap and parts were left out. */
  truncated: boolean
  /** Why the file could not be read, when it could not. Shown to the user and the model. */
  reason: string | null
}

const UNREADABLE: AttachmentExtraction = { text: '', truncated: false, reason: null }

function extensionOf(name: string): string {
  return path.extname(name).replace('.', '').toLowerCase()
}

/** True when the file type can be attached at all (archives are refused). */
export function isAttachable(name: string): boolean {
  return !REFUSED_EXTENSIONS.has(extensionOf(name))
}

function cap(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_ATTACHMENT_CHARS) return { text, truncated: false }
  return { text: truncateMiddle(text, MAX_ATTACHMENT_CHARS, 0.7), truncated: true }
}

function readAsText(buffer: Buffer): string {
  // Strip a UTF-8 byte-order mark; it would otherwise end up in the first line.
  return buffer.toString('utf8').replace(/^\uFEFF/, '')
}

async function extractPdf(buffer: Buffer): Promise<string> {
  // pdfjs-dist is imported lazily: it is large and only needed when a PDF is attached.
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const document = await getDocument({ data: new Uint8Array(buffer) }).promise
  const pages: string[] = []
  try {
    const count = Math.min(document.numPages, 200)
    for (let number = 1; number <= count; number++) {
      const page = await document.getPage(number)
      const content = await page.getTextContent()
      const text = content.items
        .map((item) => ('str' in item ? (item as { str: string }).str : ''))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (text) pages.push(`[page ${number}] ${text}`)
    }
  } finally {
    await (document as { cleanup?: () => Promise<void> }).cleanup?.().catch(() => {})
  }
  if (document.numPages > 200) pages.push(`[... ${document.numPages - 200} more pages were not read ...]`)
  return pages.join('\n')
}

async function extractXlsx(buffer: Buffer): Promise<string> {
  const XLSX = await import('xlsx')
  const workbook = XLSX.read(buffer, { type: 'buffer' })
  const parts: string[] = []
  for (const name of workbook.SheetNames.slice(0, 20)) {
    const sheet = workbook.Sheets[name]
    if (!sheet) continue
    // CSV keeps the table shape and stays small enough to read.
    const csv = XLSX.utils.sheet_to_csv(sheet)
    if (csv.trim()) parts.push(`[sheet: ${name}]\n${csv.trim()}`)
  }
  return parts.join('\n\n')
}

/** Pull the readable text out of an XML document: strip tags, collapse the runs. */
function xmlToText(xml: string): string {
  return xml
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

async function extractOfficeXml(buffer: Buffer, kind: 'docx' | 'pptx' | 'odt'): Promise<string> {
  const JSZip = (await import('jszip')).default
  const zip = await JSZip.loadAsync(buffer)

  if (kind === 'docx') {
    const mammoth = await import('mammoth')
    const result = await mammoth.extractRawText({ buffer })
    return result.value.trim()
  }

  if (kind === 'pptx') {
    const slides = Object.keys(zip.files)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .sort((a, b) => Number(a.match(/(\d+)\.xml$/)?.[1]) - Number(b.match(/(\d+)\.xml$/)?.[1]))
    const parts: string[] = []
    for (const name of slides.slice(0, 100)) {
      const xml = await zip.files[name].async('string')
      const text = xmlToText(xml)
      if (text) parts.push(`[slide ${parts.length + 1}] ${text}`)
    }
    return parts.join('\n')
  }

  // odt: the content is in content.xml.
  const content = zip.file('content.xml')
  if (!content) return ''
  return xmlToText(await content.async('string'))
}

/** RTF is tag soup; keep the words and drop the control commands. */
function rtfToText(rtf: string): string {
  return rtf
    .replace(/\\'([0-9a-f]{2})/gi, (_match, hex: string) => {
      const code = parseInt(hex, 16)
      // Code pages above 127 are single bytes; decoding them as latin-1 is close enough.
      return code >= 32 && code < 127 ? String.fromCharCode(code) : ' '
    })
    .replace(/\\[a-z]+-?\d*\s?/gi, ' ')
    .replace(/[{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Read an attached document. Never throws for a broken file: the reason comes
 * back so the user sees what happened and the model can carry on.
 */
export async function extractAttachment(name: string, buffer: Buffer): Promise<AttachmentExtraction> {
  const extension = extensionOf(name)
  if (REFUSED_EXTENSIONS.has(extension)) {
    return { ...UNREADABLE, reason: `"${name}" is a compressed archive, which cannot be attached.` }
  }
  if (buffer.length === 0) return { ...UNREADABLE, reason: `"${name}" is empty.` }

  try {
    let text: string
    if (extension === 'pdf') text = await extractPdf(buffer)
    else if (extension === 'xlsx' || extension === 'xls' || extension === 'ods') text = await extractXlsx(buffer)
    else if (extension === 'docx') text = await extractOfficeXml(buffer, 'docx')
    else if (extension === 'pptx') text = await extractOfficeXml(buffer, 'pptx')
    else if (extension === 'odt') text = await extractOfficeXml(buffer, 'odt')
    else if (extension === 'rtf') text = rtfToText(readAsText(buffer))
    else if (PLAIN_TEXT_EXTENSIONS.has(extension)) text = readAsText(buffer)
    else {
      // Unknown type: show it when the bytes are plainly text, and say so otherwise.
      const asText = readAsText(buffer)
      if (asText.includes('\u0000')) return { ...UNREADABLE, reason: `"${name}" is not a document type I can read.` }
      text = asText
    }

    if (!text.trim()) return { ...UNREADABLE, reason: `"${name}" contains no readable text.` }
    const capped = cap(text.trim())
    return { text: capped.text, truncated: capped.truncated, reason: null }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ...UNREADABLE, reason: `"${name}" could not be read: ${message.slice(0, 160)}` }
  }
}