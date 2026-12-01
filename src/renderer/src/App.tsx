import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { useApp } from './store'
import { Chat } from './components/Chat'
import { FileTree } from './components/FileTree'
import { Logo } from './components/Logo'
import { Settings } from './components/Settings'
import { Viewer } from './components/Viewer'
import { CloseIcon, FolderIcon, GearIcon, MoonIcon, SunIcon } from './components/icons'

function TitleBar() {
  const workspace = useApp((state) => state.workspace)
  const pickWorkspace = useApp((state) => state.pickWorkspace)
  const setSettingsOpen = useApp((state) => state.setSettingsOpen)
  const theme = useApp((state) => state.settings.theme)
  const updateSettings = useApp((state) => state.updateSettings)
  const name = workspace?.split('/').filter(Boolean).pop()

  return (
    <header className="titlebar">
      <span className="titlebar-brand">
        <Logo height={16} />
        <span className="titlebar-title">George Coder</span>
        <span className="titlebar-byline">by Wonder George</span>
      </span>
      {name && <span className="titlebar-project">{name}</span>}
      <span className="spacer" />
      <button type="button" className="titlebar-button" onClick={() => void pickWorkspace()} title="Open a project folder (Cmd+O)">
        <FolderIcon size={14} />
        Open folder
      </button>
      <button
        type="button"
        className="icon-button"
        title={theme === 'dark' ? 'Use the light theme' : 'Use the dark theme'}
        aria-label={theme === 'dark' ? 'Use the light theme' : 'Use the dark theme'}
        onClick={() => void updateSettings({ theme: theme === 'dark' ? 'light' : 'dark' })}
      >
        {theme === 'dark' ? <SunIcon size={15} /> : <MoonIcon size={15} />}
      </button>
      <button type="button" className="icon-button" onClick={() => setSettingsOpen(true)} title="Settings (Cmd+,)" aria-label="Settings">
        <GearIcon size={15} />
      </button>
    </header>
  )
}

function Welcome() {
  const recent = useApp((state) => state.recentWorkspaces)
  const pickWorkspace = useApp((state) => state.pickWorkspace)
  const openWorkspace = useApp((state) => state.openWorkspace)

  return (
    <div className="welcome">
      <div className="welcome-card">
        <Logo height={72} />
        <p className="welcome-byline">Wonder George</p>
        <h1>George Coder</h1>
        <p>Tell George what you want. He looks at the project, builds it, and checks that it works. You don't have to edit the files yourself.</p>
        <button type="button" className="button primary large" onClick={() => void pickWorkspace()}>
          Open a project folder
        </button>
        {recent.length > 0 && (
          <div className="welcome-recent">
            <div className="welcome-recent-title">Recent projects</div>
            {recent.map((path) => (
              <button key={path} type="button" className="welcome-recent-item" onClick={() => void openWorkspace(path)} title={path}>
                <FolderIcon size={14} />
                <span className="welcome-recent-name">{path.split('/').filter(Boolean).pop()}</span>
                <span className="welcome-recent-path">{path}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function Toast() {
  const toast = useApp((state) => state.toast)
  const showToast = useApp((state) => state.showToast)

  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => showToast(null), 8000)
    return () => clearTimeout(timer)
  }, [toast, showToast])

  if (!toast) return null
  return (
    <div className="toast" role="alert">
      <span>{toast}</span>
      <button type="button" className="icon-button small" onClick={() => showToast(null)} aria-label="Dismiss">
        <CloseIcon size={12} />
      </button>
    </div>
  )
}

/** A draggable divider that resizes the pane next to it. */
function Splitter({ onDrag }: { onDrag: (deltaX: number) => void }) {
  const last = useRef(0)
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    last.current = event.clientX
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
    onDrag(event.clientX - last.current)
    last.current = event.clientX
  }
  return <div className="splitter" onPointerDown={onPointerDown} onPointerMove={onPointerMove} role="separator" aria-orientation="vertical" />
}

export function App() {
  const ready = useApp((state) => state.ready)
  const workspace = useApp((state) => state.workspace)
  const viewerOpen = useApp((state) => state.viewer !== null)
  const init = useApp((state) => state.init)
  const [sidebarWidth, setSidebarWidth] = useState(250)
  const [chatWidth, setChatWidth] = useState(560)

  const theme = useApp((state) => state.settings.theme)

  useEffect(() => {
    void init()
  }, [init])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])

  const resizeSidebar = useCallback((delta: number) => setSidebarWidth((width) => Math.min(480, Math.max(160, width + delta))), [])
  const resizeChat = useCallback((delta: number) => setChatWidth((width) => Math.min(1100, Math.max(400, width + delta))), [])

  return (
    <div className="app">
      <TitleBar />
      {!ready ? (
        <div className="welcome" />
      ) : !workspace ? (
        <Welcome />
      ) : (
        <div className="panes">
          <div className="pane-sidebar" style={{ width: sidebarWidth }}>
            <FileTree />
          </div>
          <Splitter onDrag={resizeSidebar} />
          <div className="pane-chat" style={viewerOpen ? { width: chatWidth, flex: 'none' } : undefined}>
            <Chat />
          </div>
          {viewerOpen && (
            <>
              <Splitter onDrag={resizeChat} />
              <div className="pane-viewer">
                <Viewer />
              </div>
            </>
          )}
        </div>
      )}
      <Settings />
      <Toast />
    </div>
  )
}
