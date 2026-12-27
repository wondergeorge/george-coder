import type { DirEntry } from '@shared/types'
import { useApp } from '../store'
import { ChevronDown, ChevronRight, FileIcon, FolderIcon } from './icons'

const DIMMED = new Set(['node_modules', 'dist', 'out', 'build', 'target'])

function TreeRow({ entry, depth }: { entry: DirEntry; depth: number }) {
  const expanded = useApp((state) => !!state.expanded[entry.path])
  const active = useApp((state) => state.viewer?.type === 'file' && state.viewer.path === entry.path)
  const toggleDir = useApp((state) => state.toggleDir)
  const openFile = useApp((state) => state.openFile)
  const dimmed = entry.name.startsWith('.') || DIMMED.has(entry.name)

  return (
    <>
      <button
        type="button"
        className={`tree-row ${active ? 'active' : ''} ${dimmed ? 'dimmed' : ''}`}
        style={{ paddingLeft: 8 + depth * 14 }}
        title={entry.path}
        aria-expanded={entry.isDir ? expanded : undefined}
        onClick={() => (entry.isDir ? toggleDir(entry.path) : openFile(entry.path))}
      >
        <span className="tree-chevron">
          {entry.isDir ? expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} /> : null}
        </span>
        {entry.isDir ? <FolderIcon size={14} className="tree-icon folder" /> : <FileIcon size={14} className="tree-icon" />}
        <span className="tree-name">{entry.name}</span>
      </button>
      {entry.isDir && expanded && <TreeDir path={entry.path} depth={depth + 1} />}
    </>
  )
}

function TreeDir({ path, depth }: { path: string; depth: number }) {
  const entries = useApp((state) => state.dirs[path])
  if (!entries) return null
  if (entries.length === 0 && depth > 0) {
    return (
      <div className="tree-empty" style={{ paddingLeft: 30 + depth * 14 }}>
        empty
      </div>
    )
  }
  return (
    <>
      {entries.map((entry) => (
        <TreeRow key={entry.path} entry={entry} depth={depth} />
      ))}
    </>
  )
}

function IndexDot() {
  const status = useApp((state) => state.indexStatus)
  if (status.state === 'off') return null
  return (
    <span
      className={`index-dot ${status.state}`}
      title={status.message}
      role="status"
      aria-label={status.message}
    />
  )
}

export function FileTree() {
  const workspace = useApp((state) => state.workspace)
  const rootEntries = useApp((state) => state.dirs[''])
  if (!workspace) return null
  const name = workspace.split('/').filter(Boolean).pop() ?? workspace

  return (
    <aside className="sidebar" aria-label="Project files">
      <div className="sidebar-header" title={workspace}>
        {name}
        <IndexDot />
      </div>
      <div className="tree" role="tree">
        <TreeDir path="" depth={0} />
        {rootEntries && rootEntries.length === 0 && (
          <div className="tree-placeholder">This folder is empty. Files appear here as the agent creates them.</div>
        )}
      </div>
    </aside>
  )
}
