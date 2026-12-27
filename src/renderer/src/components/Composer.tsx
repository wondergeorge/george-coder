import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type Dispatch,
  type KeyboardEvent,
  type SetStateAction
} from 'react'
import type { Mode, ModelInfo, NewFile, Settings } from '@shared/types'
import { useApp } from '../store'
import { ModeSelector } from './ModeSelector'
import { ModelPicker } from './ModelPicker'
import { CloseIcon, FileIcon, ImageIcon, SendIcon, StopIcon } from './icons'

interface Attachment {
  id: string
  dataBase64: string
  previewUrl: string
}

/** A document attached to the message: kept as base64 until the turn is sent. */
interface DocumentAttachment {
  id: string
  name: string
  size: number
  mime: string
  dataBase64: string
}

const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

function readAsBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).slice(String(reader.result).indexOf(',') + 1))
    reader.onerror = () => reject(new Error('The file could not be read.'))
    reader.readAsDataURL(file)
  })
}

/** Longest side of an attached image after downscaling; larger images only cost context. */
const MAX_IMAGE_SIDE = 1568
const MAX_ATTACHMENTS = 8
const ACCEPTED_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp']

const PLACEHOLDERS: Record<Mode, string> = {
  plan: 'What should we figure out first?',
  develop: 'What should we build?',
  debug: "What isn't working?"
}

/** The @-mention being typed: the path-like word after the last "@" that starts a token. */
function activeMention(text: string, caret: number): string | null {
  const before = text.slice(0, caret)
  const match = /(?:^|\s)@([\w.\-]*(?:\/[\w.\-]*)?)$/.exec(before)
  return match ? match[1] : null
}

/**
 * The file list behind the open @-mention. Kept here so the textarea can use
 * the same list for its arrow and Enter keys.
 */
function useMentionPaths(query: string | null): { paths: string[]; setSelected: Dispatch<SetStateAction<number>>; selected: number } {
  const searchFiles = useApp((state) => state.searchFiles)
  const [paths, setPaths] = useState<string[]>([])
  const [selected, setSelected] = useState(0)

  useEffect(() => {
    if (query === null) {
      setPaths([])
      return
    }
    let stale = false
    void searchFiles(query).then((found) => {
      if (!stale) {
        setPaths(found)
        setSelected(0)
      }
    })
    return () => {
      stale = true
    }
  }, [query, searchFiles])

  return { paths, selected, setSelected }
}

function FileMentionPicker({
  paths,
  selected,
  onPick,
  onHover
}: {
  paths: string[]
  selected: number
  onPick: (path: string) => void
  onHover: (index: number) => void
}) {
  if (paths.length === 0) return null
  return (
    <div className="mention-picker" role="listbox" aria-label="Files to mention">
      {paths.slice(0, 8).map((file, index) => (
        <button
          key={file}
          type="button"
          role="option"
          aria-selected={index === selected}
          className={index === selected ? 'active' : ''}
          title={file}
          onMouseDown={(event) => {
            event.preventDefault()
            onPick(file)
          }}
          onMouseEnter={() => onHover(index)}
        >
          @{file}
        </button>
      ))}
    </div>
  )
}

/** Every attachment is re-encoded as PNG, downscaled if needed, because that is what all vision models accept. */
async function toAttachment(file: Blob): Promise<Attachment> {
  const bitmap = await createImageBitmap(file)
  const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(bitmap.width * scale))
  canvas.height = Math.max(1, Math.round(bitmap.height * scale))
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Canvas is unavailable.')
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  bitmap.close()
  const previewUrl = canvas.toDataURL('image/png')
  return { id: crypto.randomUUID(), dataBase64: previewUrl.slice(previewUrl.indexOf(',') + 1), previewUrl }
}

/** What will happen to attached images with the selected model, mirroring the rule in the main process. */
function visionHint(model: string | null, models: ModelInfo[], settings: Settings): string | null {
  const selected = models.find((candidate) => candidate.name === model)
  if (!selected || selected.capabilities.includes('vision')) return null
  const usable = (candidate: ModelInfo | undefined): candidate is ModelInfo =>
    !!candidate && candidate.capabilities.includes('vision') && candidate.capabilities.includes('tools')
  const preferred = models.find((candidate) => candidate.name === settings.fallbackVisionModel)
  const fallback = usable(preferred) ? preferred : models.find(usable)
  if (fallback) return `${selected.name} cannot read images, so this turn will run on ${fallback.name}.`
  return `${selected.name} cannot read images and no installed model with vision and tools was found. The images will not be seen.`
}

function ContextMeter() {
  const usage = useApp((state) => state.chat?.usage)
  if (!usage || usage.numCtx <= 0) return null
  const percent = Math.min(100, Math.round((usage.promptTokens / usage.numCtx) * 100))
  return (
    <span
      className={`context-meter ${percent >= 75 ? 'high' : ''}`}
      title={`Context in use: about ${usage.promptTokens.toLocaleString()} of ${usage.numCtx.toLocaleString()} tokens. Older content is summarised automatically when it fills up.`}
    >
      {percent}%
    </span>
  )
}

export function Composer() {
  const mode = useApp((state) => state.mode)
  const model = useApp((state) => state.model)
  const models = useApp((state) => state.models)
  const settings = useApp((state) => state.settings)
  const running = useApp((state) => state.chat?.running ?? false)
  const chatId = useApp((state) => state.chat?.id)
  const send = useApp((state) => state.send)
  const stop = useApp((state) => state.stop)
  const showToast = useApp((state) => state.showToast)

  const [text, setText] = useState('')
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [documents, setDocuments] = useState<DocumentAttachment[]>([])
  const [dragging, setDragging] = useState(false)
  const [sending, setSending] = useState(false)
  const [mention, setMention] = useState<string | null>(null)
  const { paths: pickerPaths, selected: mentionSelected, setSelected: setMentionSelected } = useMentionPaths(mention)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const attachmentCount = useRef(0)
  attachmentCount.current = attachments.length + documents.length

  // Grow the textarea with its content, up to a limit.
  useEffect(() => {
    const element = textarea.current
    if (!element) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight, 220)}px`
  }, [text])

  useEffect(() => {
    textarea.current?.focus()
  }, [chatId])

  const addFiles = useCallback(
    async (files: File[]) => {
      const images = files.filter((file) => ACCEPTED_TYPES.includes(file.type))
      const docs = files.filter((file) => !ACCEPTED_TYPES.includes(file.type))
      if (images.length === 0 && docs.length === 0) return

      const room = MAX_ATTACHMENTS - attachmentCount.current
      const addedImages: Attachment[] = []
      for (const image of images.slice(0, room)) {
        try {
          addedImages.push(await toAttachment(image))
        } catch {
          showToast('One of the images could not be read.')
        }
      }
      const addedDocs: DocumentAttachment[] = []
      for (const doc of docs.slice(0, room - addedImages.length)) {
        if (doc.size > MAX_DOCUMENT_BYTES) {
          showToast(`"${doc.name}" is larger than 20 MB and was not attached.`)
          continue
        }
        try {
          const dataBase64 = await readAsBase64(doc)
          addedDocs.push({ id: crypto.randomUUID(), name: doc.name, size: doc.size, mime: doc.type || 'application/octet-stream', dataBase64 })
        } catch {
          showToast(`"${doc.name}" could not be read.`)
        }
      }
      if (images.length + docs.length > room) {
        showToast(`At most ${MAX_ATTACHMENTS} images and documents can be attached to one message.`)
      }
      if (addedImages.length > 0) setAttachments((current) => [...current, ...addedImages].slice(0, MAX_ATTACHMENTS))
      if (addedDocs.length > 0) setDocuments((current) => [...current, ...addedDocs].slice(0, MAX_ATTACHMENTS))
    },
    [showToast]
  )

  const canSend = !running && !sending && (text.trim().length > 0 || attachments.length > 0 || documents.length > 0)

  const submit = async (): Promise<void> => {
    if (!canSend) return
    setSending(true)
    const files: NewFile[] = documents.map((doc) => ({ name: doc.name, mime: doc.mime, size: doc.size, dataBase64: doc.dataBase64 }))
    const ok = await send(
      text,
      attachments.map((attachment) => ({ mime: 'image/png', dataBase64: attachment.dataBase64 })),
      undefined,
      files
    )
    setSending(false)
    if (ok) {
      setText('')
      setAttachments([])
      setDocuments([])
    }
  }

  const pickMention = (file: string): void => {
    const element = textarea.current
    const caret = element?.selectionStart ?? text.length
    const before = text.slice(0, caret).replace(/@[\w.\-\/]*$/, `@${file} `)
    setText(before + text.slice(caret))
    setMention(null)
    requestAnimationFrame(() => {
      element?.focus()
      element?.setSelectionRange(before.length, before.length)
    })
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    // While the @-menu is open, its keys choose a file instead of sending.
    if (mention !== null && pickerPaths.length > 0) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        setMentionSelected((value) =>
          event.key === 'ArrowDown' ? Math.min(value + 1, pickerPaths.length - 1) : Math.max(value - 1, 0)
        )
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        const picked = pickerPaths[mentionSelected]
        if (picked) {
          event.preventDefault()
          pickMention(picked)
        }
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setMention(null)
        return
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void submit()
    }
  }

  const onChangeText = (value: string): void => {
    setText(value)
    setMention(activeMention(value, textarea.current?.selectionStart ?? value.length))
  }

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    const files = [...event.clipboardData.files]
    if (files.length > 0) {
      event.preventDefault()
      void addFiles(files)
    }
  }

  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault()
    setDragging(false)
    void addFiles([...event.dataTransfer.files])
  }

  const hint = attachments.length > 0 ? visionHint(model, models, settings) : null

  return (
    <div
      className={`composer ${dragging ? 'dragging' : ''}`}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes('Files')) {
          event.preventDefault()
          setDragging(true)
        }
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
    >
      {(attachments.length > 0 || documents.length > 0) && (
        <div className="attachments">
          {attachments.map((attachment) => (
            <div key={attachment.id} className="attachment">
              <img src={attachment.previewUrl} alt="Attached screenshot" />
              <button
                type="button"
                className="attachment-remove"
                aria-label="Remove image"
                onClick={() => setAttachments((current) => current.filter((entry) => entry.id !== attachment.id))}
              >
                <CloseIcon size={10} />
              </button>
            </div>
          ))}
          {documents.map((doc) => (
            <div key={doc.id} className="document-chip" title={doc.name}>
              <FileIcon size={13} className="tree-icon" />
              <span className="document-chip-name">{doc.name}</span>
              <span className="document-chip-size">{formatBytes(doc.size)}</span>
              <button
                type="button"
                className="attachment-remove"
                aria-label={`Remove ${doc.name}`}
                onClick={() => setDocuments((current) => current.filter((entry) => entry.id !== doc.id))}
              >
                <CloseIcon size={10} />
              </button>
            </div>
          ))}
        </div>
      )}
      {hint && <div className="composer-hint">{hint}</div>}
      <div className="composer-input-wrap">
        {mention !== null && (
          <FileMentionPicker paths={pickerPaths} selected={mentionSelected} onPick={pickMention} onHover={setMentionSelected} />
        )}
        <textarea
          ref={textarea}
          className="composer-input"
          rows={2}
          value={text}
          placeholder={PLACEHOLDERS[mode]}
          onChange={(event) => onChangeText(event.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onClick={() => setMention(activeMention(text, textarea.current?.selectionStart ?? text.length))}
          onBlur={() => setMention(null)}
          aria-label="Message to the agent"
        />
      </div>
      <div className="composer-bar">
        <ModeSelector disabled={running} />
        <ModelPicker disabled={running} />
        <span className="spacer" />
        <ContextMeter />
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(event) => {
            void addFiles([...(event.target.files ?? [])])
            event.target.value = ''
          }}
        />
        <button
          type="button"
          className="icon-button"
          title="Attach a screenshot or a document (you can also paste or drop one)"
          aria-label="Attach image or document"
          onClick={() => fileInput.current?.click()}
        >
          <ImageIcon size={16} />
        </button>
        {running ? (
          <button type="button" className="send-button stop" onClick={stop} title="Stop the agent" aria-label="Stop">
            <StopIcon size={14} />
          </button>
        ) : (
          <button
            type="button"
            className="send-button"
            disabled={!canSend}
            onClick={() => void submit()}
            title="Send (Enter)"
            aria-label="Send"
          >
            <SendIcon size={15} />
          </button>
        )}
      </div>
    </div>
  )
}
