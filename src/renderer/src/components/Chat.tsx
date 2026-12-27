import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { MODE_LABELS, MODES } from '@shared/types'
import type { AssistantItem, ChangesItem, ChatItem, NoticeItem, UserItem } from '@shared/types'
import { useApp } from '../store'
import { Composer } from './Composer'
import { Dropdown } from './Dropdown'
import { Logo } from './Logo'
import { Markdown } from './Markdown'
import { ToolCallCard } from './ToolCallCard'
import { ChevronDown, ChevronRight, FileIcon, HistoryIcon, InfoIcon, PlusIcon, Spinner, TrashIcon, UndoIcon, WarningIcon } from './icons'

function UserMessage({ item, imageUrl, onOpenImage }: { item: UserItem; imageUrl: (id: string) => string; onOpenImage: (url: string) => void }) {
  return (
    <div className="message user">
      {item.files && item.files.length > 0 && (
        <div className="message-files">
          {item.files.map((file) => (
            <span key={file.id} className="message-file" title={file.readable ? file.name : `${file.name} could not be read`}>
              <FileIcon size={12} />
              {file.name}
            </span>
          ))}
        </div>
      )}
      {item.images.length > 0 && (
        <div className="message-images">
          {item.images.map((image) => {
            const url = imageUrl(image.id)
            return (
              <button key={image.id} type="button" className="message-image" onClick={() => onOpenImage(url)} title="Click to enlarge">
                <img src={url} alt="Attached screenshot" />
              </button>
            )
          })}
        </div>
      )}
      {item.text && <div className="message-text">{item.text}</div>}
      <div className="message-meta">
        <span className={`mode-tag mode-${item.mode}`}>{MODE_LABELS[item.mode]}</span>
        {item.model}
      </div>
    </div>
  )
}

function Thinking({ text, active }: { text: string; active: boolean }) {
  const [open, setOpen] = useState(false)
  if (!text) return null
  return (
    <div className="thinking">
      <button type="button" className="thinking-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        {active ? 'Thinking' : 'Thought process'}
        {active && <Spinner size={11} />}
      </button>
      {open && <div className="thinking-text">{text}</div>}
    </div>
  )
}

function AssistantMessage({ item, showBuild, onBuild }: { item: AssistantItem; showBuild: boolean; onBuild: () => void }) {
  const text = item.text.trim()
  if (!text && !item.thinking) return null
  return (
    <div className="message assistant">
      <Thinking text={item.thinking} active={item.streaming && !text} />
      {text && <Markdown text={text} />}
      {showBuild && (
        <div className="plan-actions">
          <button type="button" className="button primary" onClick={onBuild}>
            Build this plan
          </button>
        </div>
      )}
    </div>
  )
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`
}

/** "The model is working" row with the time since the turn started. */
function Working({ model, since }: { model: string | null; since: number | null }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  return (
    <div className="working" role="status">
      <Spinner size={13} />
      <span>{model ? `${model} is working` : 'Working'}</span>
      {since !== null && <span className="working-time">{formatElapsed(now - since)}</span>}
    </div>
  )
}

function Notice({ item }: { item: NoticeItem }) {
  return (
    <div className={`notice notice-${item.level}`} role={item.level === 'error' ? 'alert' : 'status'}>
      {item.level === 'info' ? <InfoIcon size={13} /> : <WarningIcon size={13} />}
      <span>{item.text}</span>
    </div>
  )
}

const STATUS_LETTER = { added: 'A', modified: 'M', deleted: 'D' } as const

function ChangesCard({ item, laterTurns, disabled }: { item: ChangesItem; laterTurns: number; disabled: boolean }) {
  const openDiff = useApp((state) => state.openDiff)
  const revertTurn = useApp((state) => state.revertTurn)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const count = item.files.length

  return (
    <div className={`changes ${item.reverted ? 'reverted' : ''}`}>
      <div className="changes-header">
        <span className="changes-title">
          {count} {count === 1 ? 'file' : 'files'} changed{item.reverted ? ' (undone)' : ''}
        </span>
        <span className="spacer" />
        {!item.reverted && !confirming && (
          <button
            type="button"
            className="button small"
            disabled={disabled}
            title={disabled ? 'Stop the agent before undoing changes' : 'Put these files back to how they were before this turn'}
            onClick={() => setConfirming(true)}
          >
            <UndoIcon size={13} />
            Undo
          </button>
        )}
        {confirming && (
          <span className="changes-confirm">
            {laterTurns > 0
              ? `This also undoes the file changes of the ${laterTurns} later ${laterTurns === 1 ? 'turn' : 'turns'}.`
              : 'Put these files back to how they were?'}
            <button
              type="button"
              className="button small danger"
              disabled={busy}
              onClick={async () => {
                setBusy(true)
                await revertTurn(item.turnId)
                setBusy(false)
                setConfirming(false)
              }}
            >
              Undo changes
            </button>
            <button type="button" className="button small" disabled={busy} onClick={() => setConfirming(false)}>
              Cancel
            </button>
          </span>
        )}
      </div>
      <div className="changes-files">
        {item.files.map((file) => (
          <button key={file.path} type="button" className="changes-file" onClick={() => openDiff(item.turnId, file.path)} title="Show what changed">
            <span className={`change-status ${file.status}`}>{STATUS_LETTER[file.status]}</span>
            <span className="changes-path">{file.path}</span>
          </button>
        ))}
      </div>
      {!item.reverted && <div className="changes-note">Undo covers edits made with the agent's file tools, not changes made by commands it ran.</div>}
    </div>
  )
}

function ChatHeader() {
  const chat = useApp((state) => state.chat)
  const chatList = useApp((state) => state.chatList)
  const newChat = useApp((state) => state.newChat)
  const selectChat = useApp((state) => state.selectChat)
  const deleteChat = useApp((state) => state.deleteChat)

  return (
    <header className="chat-header">
      <span className="chat-title" title={chat?.title}>
        {chat?.title ?? 'New chat'}
      </span>
      <span className="spacer" />
      <Dropdown
        align="right"
        title="Earlier chats in this project"
        className="icon-button"
        label={<HistoryIcon size={15} />}
      >
        {(close) => (
          <div className="menu-list" style={{ width: 320 }}>
            {chatList.length === 0 && <div className="menu-note">No earlier chats in this project.</div>}
            {chatList.map((meta) => (
              <div key={meta.id} className={`menu-item-row ${meta.id === chat?.id ? 'current' : ''}`}>
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    void selectChat(meta.id)
                    close()
                  }}
                >
                  <span className="menu-item-text">
                    <span className="menu-item-title">{meta.title}</span>
                    <span className="menu-item-sub">{new Date(meta.updatedAt).toLocaleString()}</span>
                  </span>
                </button>
                <button
                  type="button"
                  className="icon-button small"
                  title="Delete this chat"
                  aria-label={`Delete chat ${meta.title}`}
                  onClick={() => void deleteChat(meta.id)}
                >
                  <TrashIcon size={13} />
                </button>
              </div>
            ))}
          </div>
        )}
      </Dropdown>
      <button type="button" className="icon-button" onClick={() => void newChat()} title="New chat" aria-label="New chat">
        <PlusIcon size={15} />
      </button>
    </header>
  )
}

function EmptyChat() {
  return (
    <div className="chat-empty">
      <Logo height={40} />
      <h1>What should we build?</h1>
      <div className="chat-empty-modes">
        {MODES.map((mode) => (
          <div key={mode} className={`chat-empty-mode mode-${mode}`}>
            <span className="mode-dot" />
            <strong>{MODE_LABELS[mode]}</strong>
          </div>
        ))}
      </div>
    </div>
  )
}

export function Chat() {
  const chat = useApp((state) => state.chat)
  const imageBaseUrl = useApp((state) => state.imageBaseUrl)
  const send = useApp((state) => state.send)
  const [lightbox, setLightbox] = useState<string | null>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const stickToBottom = useRef(true)

  const chatId = chat?.id
  const items: ChatItem[] = chat?.items ?? []
  const running = chat?.running ?? false

  const imageUrl = useMemo(() => (imageId: string) => `${imageBaseUrl}/${chatId}/${imageId}`, [imageBaseUrl, chatId])

  // Follow new output only while the user is at the bottom; scrolling up to read stops the following.
  useLayoutEffect(() => {
    const element = scroller.current
    if (element && stickToBottom.current) element.scrollTop = element.scrollHeight
  }, [items, running])

  useEffect(() => {
    stickToBottom.current = true
    const element = scroller.current
    if (element) element.scrollTop = element.scrollHeight
  }, [chatId])

  useEffect(() => {
    if (!lightbox) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setLightbox(null)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [lightbox])

  // "Build this plan" belongs to the newest plan, and only while nothing was sent after it.
  const lastUserIndex = items.findLastIndex((item) => item.kind === 'user')
  const lastPlanIndex = items.findLastIndex((item) => item.kind === 'assistant' && item.isPlan === true)
  const buildablePlan = !running && lastPlanIndex > lastUserIndex ? lastPlanIndex : -1

  const changeItems = items.filter((item): item is ChangesItem => item.kind === 'changes')
  const lastItem = items[items.length - 1]
  // Shown for the whole time the model has the turn, also after it has written some text:
  // a local model can stay silent for minutes while it writes a tool call.
  const waitingForModel = running && !(lastItem?.kind === 'tool' && (lastItem.status === 'running' || lastItem.status === 'awaiting-approval'))

  return (
    <section className="chat" aria-label="Chat with the agent">
      <ChatHeader />
      <div
        className="chat-scroll"
        ref={scroller}
        onScroll={(event) => {
          const element = event.currentTarget
          stickToBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 60
        }}
      >
        <div className="chat-column">
          {items.length === 0 && <EmptyChat />}
          {items.map((item, index) => {
            switch (item.kind) {
              case 'user':
                return <UserMessage key={item.id} item={item} imageUrl={imageUrl} onOpenImage={setLightbox} />
              case 'assistant':
                return (
                  <AssistantMessage
                    key={item.id}
                    item={item}
                    showBuild={index === buildablePlan}
                    onBuild={() => void send('Build this plan.', [], 'develop')}
                  />
                )
              case 'tool':
                return <ToolCallCard key={item.id} item={item} imageUrl={imageUrl} onOpenImage={setLightbox} />
              case 'notice':
                return <Notice key={item.id} item={item} />
              case 'changes': {
                const position = changeItems.indexOf(item)
                const laterTurns = changeItems.slice(position + 1).filter((later) => !later.reverted).length
                return <ChangesCard key={item.id} item={item} laterTurns={laterTurns} disabled={running} />
              }
            }
          })}
          {waitingForModel && <Working model={chat?.activeModel ?? null} since={chat?.runningSince ?? null} />}
        </div>
      </div>
      <div className="chat-composer">
        <div className="chat-column">
          <Composer />
        </div>
      </div>
      {lightbox && (
        <div className="lightbox" onClick={() => setLightbox(null)} role="dialog" aria-label="Enlarged image">
          <img src={lightbox} alt="Enlarged screenshot" />
        </div>
      )}
    </section>
  )
}
