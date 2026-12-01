import { useState, type ReactNode } from 'react'
import type { ToolItem } from '@shared/types'
import { useApp } from '../store'
import { ApprovalCard } from './ApprovalCard'
import {
  CheckIcon,
  ChevronDown,
  ChevronRight,
  CloseIcon,
  EyeIcon,
  FileIcon,
  FolderIcon,
  PencilIcon,
  SearchIcon,
  Spinner,
  TerminalIcon,
  TrashIcon,
  WarningIcon
} from './icons'

interface Description {
  icon: ReactNode
  /** Verb while the call is in progress and once it is done. */
  verbs: [string, string]
  target: string
  kind: 'path' | 'command' | 'text'
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
}

function describe(item: ToolItem): Description {
  const args = item.args
  switch (item.name) {
    case 'list_dir':
      return { icon: <FolderIcon size={14} />, verbs: ['Listing', 'Listed'], target: text(args.path) || 'project folder', kind: 'text' }
    case 'read_file':
      return { icon: <FileIcon size={14} />, verbs: ['Reading', 'Read'], target: text(args.path), kind: 'path' }
    case 'glob':
      return { icon: <SearchIcon size={14} />, verbs: ['Finding files', 'Found files'], target: text(args.pattern), kind: 'text' }
    case 'search':
      return { icon: <SearchIcon size={14} />, verbs: ['Searching for', 'Searched for'], target: text(args.pattern), kind: 'text' }
    case 'write_file':
      return { icon: <PencilIcon size={14} />, verbs: ['Writing', 'Wrote'], target: text(args.path), kind: 'path' }
    case 'edit_file':
      return { icon: <PencilIcon size={14} />, verbs: ['Editing', 'Edited'], target: text(args.path), kind: 'path' }
    case 'delete_file':
      return { icon: <TrashIcon size={14} />, verbs: ['Deleting', 'Deleted'], target: text(args.path), kind: 'text' }
    case 'run_command':
      return { icon: <TerminalIcon size={14} />, verbs: ['Running', 'Ran'], target: text(args.command), kind: 'command' }
    case 'start_background_command':
      return { icon: <TerminalIcon size={14} />, verbs: ['Starting', 'Started'], target: text(args.command), kind: 'command' }
    case 'read_command_output':
      return { icon: <TerminalIcon size={14} />, verbs: ['Reading output of', 'Read output of'], target: `command ${text(args.id)}`, kind: 'text' }
    case 'stop_command':
      return { icon: <TerminalIcon size={14} />, verbs: ['Stopping', 'Stopped'], target: `command ${text(args.id)}`, kind: 'text' }
    case 'screenshot_page':
      return { icon: <EyeIcon size={14} />, verbs: ['Looking at', 'Looked at'], target: text(args.url), kind: 'text' }
    case 'write_code':
      return { icon: <PencilIcon size={14} />, verbs: ['Writing the code', 'Wrote the code'], target: text(args.task), kind: 'text' }
    case 'check_work':
      return { icon: <CheckIcon size={14} />, verbs: ['Checking the work', 'Checked the work'], target: text(args.notes), kind: 'text' }
    default:
      return { icon: <WarningIcon size={14} />, verbs: ['Calling', 'Called'], target: item.name, kind: 'text' }
  }
}

function StatusIcon({ item }: { item: ToolItem }) {
  if (item.status === 'running' || item.processRunning) return <Spinner size={12} />
  if (item.status === 'awaiting-approval') return <span className="status-dot waiting" />
  if (item.status === 'error') return <WarningIcon size={13} className="status-error" />
  if (item.status === 'rejected') return <CloseIcon size={13} className="status-muted" />
  return <CheckIcon size={13} className="status-ok" />
}

export function ToolCallCard({
  item,
  imageUrl,
  onOpenImage
}: {
  item: ToolItem
  imageUrl: (imageId: string) => string
  onOpenImage: (url: string) => void
}) {
  const openFile = useApp((state) => state.openFile)
  const [userOpen, setUserOpen] = useState<boolean | null>(null)

  const description = describe(item)
  const isCommand = description.kind === 'command'
  const awaiting = item.status === 'awaiting-approval' && item.approval
  const inProgress = item.status === 'running' || item.status === 'awaiting-approval'
  const hasDetails = !!item.output || isCommand
  // Commands show their output while they run; everything else stays collapsed until asked for.
  const open = userOpen ?? (isCommand && (item.status === 'running' || !!item.processRunning))

  const verb = item.status === 'rejected' ? 'Rejected:' : item.status === 'awaiting-approval' ? 'Wants to run' : description.verbs[inProgress ? 0 : 1]
  const canOpenPath = description.kind === 'path' && item.status === 'done' && description.target

  return (
    <div className={`tool tool-${item.status}`}>
      <div className="tool-row">
        <span className="tool-status">
          <StatusIcon item={item} />
        </span>
        <span className="tool-icon">{description.icon}</span>
        <span className="tool-label">
          <span className="tool-verb">{verb}</span>{' '}
          {canOpenPath ? (
            <button type="button" className="tool-path" onClick={() => openFile(description.target)} title="Open in the viewer">
              {description.target}
            </button>
          ) : (
            <span className={isCommand ? 'tool-command' : 'tool-target'} title={description.target}>
              {description.target}
            </span>
          )}
        </span>
        {item.summary && <span className="tool-summary">{item.summary}</span>}
        {item.processRunning && item.processId && (
          <button
            type="button"
            className="button small"
            onClick={() => void window.api.stopProcess(item.processId!)}
            title="Stop this background command"
          >
            Stop
          </button>
        )}
        {hasDetails && !awaiting && (
          <button
            type="button"
            className="icon-button small"
            aria-expanded={open}
            aria-label={open ? 'Hide details' : 'Show details'}
            onClick={() => setUserOpen(!open)}
          >
            {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </button>
        )}
      </div>

      {awaiting && <ApprovalCard approval={item.approval!} />}

      {open && !awaiting && hasDetails && (
        <div className="tool-details">
          {isCommand && <pre className="command-block">{description.target}</pre>}
          {item.output ? (
            <pre className="tool-output">{item.output}</pre>
          ) : (
            isCommand && <div className="tool-output-empty">{inProgress ? 'Waiting for output...' : 'No output.'}</div>
          )}
          {isCommand && item.approval && !inProgress && (
            <button
              type="button"
              className="link-button"
              title="Run this command yourself in the Mac Terminal app"
              onClick={() => void window.api.openInTerminal(item.approval!.command, item.approval!.cwd)}
            >
              <TerminalIcon size={13} />
              Open in Terminal
            </button>
          )}
        </div>
      )}

      {item.images && item.images.length > 0 && (
        <div className="tool-images">
          {item.images.map((image) => {
            const url = imageUrl(image.id)
            return (
              <button key={image.id} type="button" className="tool-image" onClick={() => onOpenImage(url)} title="What the agent saw. Click to enlarge.">
                <img src={url} alt="Screenshot taken by the agent" />
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
