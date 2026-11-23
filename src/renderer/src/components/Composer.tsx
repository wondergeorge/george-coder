import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react'
import type { Mode, ModelInfo, Settings } from '@shared/types'
import { useApp } from '../store'
import { ModeSelector } from './ModeSelector'
import { ModelPicker } from './ModelPicker'
import { CloseIcon, ImageIcon, SendIcon, StopIcon } from './icons'

interface Attachment {
  id: string
  dataBase64: string
  previewUrl: string
}

/** Longest side of an attached image after downscaling; larger images only cost context. */
const MAX_IMAGE_SIDE = 1568
const MAX_ATTACHMENTS = 8
const ACCEPTED_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp']

const PLACEHOLDERS: Record<Mode, string> = {
  plan: 'Describe what you want planned',
  develop: 'Describe what you want built',
  debug: 'Describe what goes wrong'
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
  const [dragging, setDragging] = useState(false)
  const [sending, setSending] = useState(false)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const attachmentCount = useRef(0)
  attachmentCount.current = attachments.length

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
    async (files: Blob[]) => {
      const images = files.filter((file) => ACCEPTED_TYPES.includes(file.type))
      if (images.length === 0) {
        if (files.length > 0) showToast('Only images can be attached (PNG, JPEG, WebP or GIF).')
        return
      }
      const added: Attachment[] = []
      for (const image of images) {
        try {
          added.push(await toAttachment(image))
        } catch {
          showToast('One of the images could not be read.')
        }
      }
      if (attachmentCount.current + added.length > MAX_ATTACHMENTS) {
        showToast(`At most ${MAX_ATTACHMENTS} images can be attached to one message.`)
      }
      setAttachments((current) => [...current, ...added].slice(0, MAX_ATTACHMENTS))
    },
    [showToast]
  )

  const canSend = !running && !sending && (text.trim().length > 0 || attachments.length > 0)

  const submit = async (): Promise<void> => {
    if (!canSend) return
    setSending(true)
    const ok = await send(
      text,
      attachments.map((attachment) => ({ mime: 'image/png', dataBase64: attachment.dataBase64 }))
    )
    setSending(false)
    if (ok) {
      setText('')
      setAttachments([])
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void submit()
    }
  }

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    const files = [...event.clipboardData.files]
    if (files.some((file) => file.type.startsWith('image/'))) {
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
      {attachments.length > 0 && (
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
        </div>
      )}
      {hint && <div className="composer-hint">{hint}</div>}
      <textarea
        ref={textarea}
        className="composer-input"
        rows={2}
        value={text}
        placeholder={PLACEHOLDERS[mode]}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        aria-label="Message to the agent"
      />
      <div className="composer-bar">
        <ModeSelector disabled={running} />
        <ModelPicker disabled={running} />
        <span className="spacer" />
        <ContextMeter />
        <input
          ref={fileInput}
          type="file"
          accept={ACCEPTED_TYPES.join(',')}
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
          title="Attach a screenshot (you can also paste or drop one)"
          aria-label="Attach image"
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
