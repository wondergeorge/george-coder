import path from 'node:path'
import JSZip from 'jszip'
import * as XLSX from 'xlsx'
import { describe, expect, it } from 'vitest'
import { MAX_ATTACHMENT_CHARS, extractAttachment, isAttachable } from '../src/main/attachments'
import { tempDir } from './helpers'

/** A one-page PDF with the given text, built by hand so no fixture file is needed. */
function makePdf(text: string): Buffer {
  const stream = `BT /F1 24 Tf 20 100 Td (${text}) Tj ET`
  return Buffer.from(
    [
      '%PDF-1.4',
      '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
      '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
      '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj',
      `4 0 obj<</Length ${stream.length}>>stream\n${stream}\nendstream\nendobj`,
      '5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj',
      'trailer<</Root 1 0 R>>\n%%EOF'
    ].join('\n'),
    'latin1'
  )
}

async function makeXlsx(): Promise<Buffer> {
  const sheet = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(sheet, XLSX.utils.aoa_to_sheet([['name', 'score'], ['alpha', 1], ['beta', 2]]), 'data')
  return XLSX.write(sheet, { type: 'buffer', bookType: 'xlsx' }) as Buffer
}

async function makePptx(): Promise<Buffer> {
  const zip = new JSZip()
  zip.file('ppt/slides/slide1.xml', '<p:sld><a:p><a:r><a:t>First slide says hello</a:t></a:r></a:p></p:sld>')
  zip.file('ppt/slides/slide2.xml', '<p:sld><a:p><a:r><a:t>Second slide says goodbye</a:t></a:r></a:p></p:sld>')
  return zip.generateAsync({ type: 'nodebuffer' })
}

describe('which files can be attached', () => {
  it('refuses compressed archives', () => {
    for (const name of ['backup.zip', 'archive.tar.gz', 'disk.dmg', 'data.7z', 'movie.rar', 'x.zst']) {
      expect(isAttachable(name)).toBe(false)
    }
  })

  it('accepts documents, text and code', () => {
    for (const name of ['srs.md', 'spec.pdf', 'plan.xlsx', 'notes.docx', 'slides.pptx', 'readme.txt', 'app.ts', 'data.csv']) {
      expect(isAttachable(name)).toBe(true)
    }
  })
})

describe('extracting attachments', () => {
  it('reads markdown and plain text as they are', async () => {
    const result = await extractAttachment('srs.md', Buffer.from('# Requirements\n\nThe app shall be fast.'))
    expect(result.reason).toBeNull()
    expect(result.text).toContain('The app shall be fast.')
    expect(result.truncated).toBe(false)
  })

  it('reads a pdf page by page', async () => {
    const result = await extractAttachment('doc.pdf', makePdf('Hello Attachment World'))
    expect(result.reason).toBeNull()
    expect(result.text).toContain('[page 1]')
    expect(result.text).toContain('Hello Attachment World')
  })

  it('turns an xlsx sheet into a table', async () => {
    const result = await extractAttachment('data.xlsx', await makeXlsx())
    expect(result.reason).toBeNull()
    expect(result.text).toContain('[sheet: data]')
    expect(result.text).toContain('alpha,1')
  })

  it('reads pptx slide text', async () => {
    const result = await extractAttachment('slides.pptx', await makePptx())
    expect(result.reason).toBeNull()
    expect(result.text).toContain('[slide 1] First slide says hello')
    expect(result.text).toContain('[slide 2] Second slide says goodbye')
  })

  it('strips rtf control words', async () => {
    const result = await extractAttachment('note.rtf', Buffer.from('{\\rtf1\\ansi hello \\b world\\b  end}'))
    expect(result.reason).toBeNull()
    expect(result.text).toContain('hello')
    expect(result.text).toContain('world')
    expect(result.text).not.toContain('\\rtf')
  })

  it('caps long documents and says so', async () => {
    const result = await extractAttachment('long.md', Buffer.from('word '.repeat(MAX_ATTACHMENT_CHARS)))
    expect(result.truncated).toBe(true)
    expect(result.text.length).toBeLessThanOrEqual(MAX_ATTACHMENT_CHARS + 200)
  })

  it('refuses an archive with a clear reason', async () => {
    const result = await extractAttachment('stuff.zip', Buffer.from('PK\u0003\u0004'))
    expect(result.text).toBe('')
    expect(result.reason).toContain('compressed archive')
  })

  it('explains an empty file and a broken pdf', async () => {
    const empty = await extractAttachment('empty.txt', Buffer.alloc(0))
    expect(empty.reason).toContain('empty')
    const broken = await extractAttachment('broken.pdf', Buffer.from('not a pdf at all'))
    expect(broken.reason).toContain('could not be read')
  })
})

describe('the send path stores and reads attachments', () => {
  it('round-trips a document through the store', async () => {
    const { Store } = await import('../src/main/store')
    const { dir, cleanup } = tempDir('lc-attachments-')
    try {
      const store = new Store(dir)
      const id = await store.saveFile('11111111-2222-3333-4444-555555555555', 'my srs (final).md', Buffer.from('# hi'))
      // Spaces survive; only characters that could break the id or the path are replaced.
      expect(id).toMatch(/^[0-9a-f-]{36}-my srs _final_\.md$/)
      const read = await store.readFileBuffer('11111111-2222-3333-4444-555555555555', id)
      expect(read?.name).toBe('my srs _final_.md')
      expect(read?.data.toString()).toBe('# hi')
      // Ids from elsewhere are refused.
      expect(await store.readFileBuffer('11111111-2222-3333-4444-555555555555', '../etc/passwd')).toBeNull()
    } finally {
      cleanup()
    }
  })
})

describe('agent injection of attached documents', () => {
  it('puts the document text into the conversation as a note', async () => {
    const { Agent } = await import('../src/main/agent/loop')
    const { ChatManager } = await import('../src/main/chats')
    const { Checkpoints } = await import('../src/main/checkpoints')
    const { ProcessManager } = await import('../src/main/agent/processes')
    const { Store } = await import('../src/main/store')

    const data = tempDir('lc-agent-files-')
    const project = tempDir('lc-agent-files-project-')
    try {
      const store = new Store(data.dir)
      const chats = new ChatManager(store, () => {})
      const session = await chats.create(project.dir, 'develop', 'coder')
      const requests: unknown[] = []
      const fakeOllama = {
        knownModels: [{ name: 'coder', sizeBytes: 1, parameterSize: '', quantization: '', capabilities: ['completion', 'tools'], contextLength: 8192 }],
        listModels: async () => ({ ok: true, host: 'fake', models: [] }),
        chatStream: async (request: { onDelta?: (delta: { text: string; thinking: string }) => void }) => {
          requests.push(request)
          request.onDelta?.({ text: 'Got it.', thinking: '' })
          return { content: 'Got it.', thinking: '', toolCalls: [], promptTokens: 10, outputTokens: 2, doneReason: 'stop' }
        },
        chatOnce: async () => ''
      }
      const agent = new Agent({
        store,
        ollama: fakeOllama as never,
        chats,
        checkpoints: new Checkpoints((chatId) => store.checkpointsDir(chatId)),
        processes: new ProcessManager(async () => process.env),
        tempDir: path.join(data.dir, 'tmp'),
        index: null
      })

      const result = await agent.send({
        chatId: session.id,
        text: 'Review this spec',
        images: [],
        files: [{ name: 'spec.md', mime: 'text/markdown', size: 30, dataBase64: Buffer.from('# Spec\nThe widget must glow.').toString('base64') }],
        mode: 'develop',
        model: 'coder'
      })
      expect(result).toEqual({ ok: true })

      // Wait for the turn to finish.
      const deadline = Date.now() + 8000
      while (agent.isRunning(session.id) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))

      const sent = requests[0] as { messages: { role: string; content: string }[] }
      const note = sent.messages.find((message) => message.content.includes('attached by the user'))
      expect(note?.content).toContain('The widget must glow.')
      const bubble = session.data.items.find((item) => item.kind === 'user')
      expect(bubble?.kind === 'user' && bubble.files?.[0]?.name).toBe('spec.md')
      expect(bubble?.kind === 'user' && bubble.files?.[0]?.readable).toBe(true)

      // The file is stored under the chat.
      const stored = await store.readFileBuffer(session.id, bubble?.kind === 'user' ? bubble.files![0].id : 'x')
      expect(stored?.data.toString()).toContain('The widget must glow.')
    } finally {
      data.cleanup()
      project.cleanup()
    }
  })

  it('refuses an archive before the turn starts', async () => {
    const { Agent } = await import('../src/main/agent/loop')
    const { ChatManager } = await import('../src/main/chats')
    const { Checkpoints } = await import('../src/main/checkpoints')
    const { ProcessManager } = await import('../src/main/agent/processes')
    const { Store } = await import('../src/main/store')

    const data = tempDir('lc-agent-zip-')
    const project = tempDir('lc-agent-zip-project-')
    try {
      const store = new Store(data.dir)
      const chats = new ChatManager(store, () => {})
      const session = await chats.create(project.dir, 'develop', 'coder')
      const agent = new Agent({
        store,
        ollama: { knownModels: [], listModels: async () => ({ ok: true, host: 'f', models: [] }), chatStream: async () => { throw new Error('no call expected') }, chatOnce: async () => '' } as never,
        chats,
        checkpoints: new Checkpoints((chatId) => store.checkpointsDir(chatId)),
        processes: new ProcessManager(async () => process.env),
        tempDir: path.join(data.dir, 'tmp'),
        index: null
      })
      const result = await agent.send({
        chatId: session.id,
        text: 'look at this',
        images: [],
        files: [{ name: 'bundle.zip', mime: 'application/zip', size: 4, dataBase64: Buffer.from('PK').toString('base64') }],
        mode: 'develop',
        model: 'coder'
      })
      expect(result.ok).toBe(false)
      expect(result.error).toContain('compressed archive')
    } finally {
      data.cleanup()
      project.cleanup()
    }
  })
})

