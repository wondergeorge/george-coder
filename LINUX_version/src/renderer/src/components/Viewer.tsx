import { useEffect, useRef, useState } from 'react'
import type { FileView, TurnDiff } from '@shared/types'
import { useApp, type ViewerTarget } from '../store'
import { formatSize } from './ModelPicker'
import { CloseIcon, Spinner } from './icons'

type MonacoModule = typeof import('../monaco')

let monacoPromise: Promise<MonacoModule> | null = null
function loadMonaco(): Promise<MonacoModule> {
  monacoPromise ??= import('../monaco')
  return monacoPromise
}

/** Read-only Monaco editor showing one file. */
function CodeView({ path, content }: { path: string; content: string }) {
  const theme = useApp((state) => state.settings.theme)
  const themeRef = useRef(theme)
  themeRef.current = theme
  const container = useRef<HTMLDivElement>(null)
  const handle = useRef<{ show(path: string, content: string): void; dispose(): void } | null>(null)
  const latest = useRef({ path, content })
  latest.current = { path, content }
  const [failed, setFailed] = useState(false)

  // The editor is created once and reused, so the scroll position survives
  // when the agent rewrites the file that is being viewed.
  useEffect(() => {
    let disposed = false
    loadMonaco()
      .then(({ monaco, themeId, SHARED_OPTIONS, languageForPath }) => {
        if (disposed || !container.current) return
        const editor = monaco.editor.create(container.current, { ...SHARED_OPTIONS, theme: themeId(themeRef.current) })
        let shownPath: string | null = null
        const show = (nextPath: string, nextContent: string): void => {
          const current = editor.getModel()
          if (current && nextPath === shownPath) {
            if (current.getValue() === nextContent) return
            const viewState = editor.saveViewState()
            current.setValue(nextContent)
            if (viewState) editor.restoreViewState(viewState)
            return
          }
          editor.setModel(monaco.editor.createModel(nextContent, languageForPath(nextPath)))
          current?.dispose()
          shownPath = nextPath
        }
        show(latest.current.path, latest.current.content)
        handle.current = {
          show,
          dispose: () => {
            editor.getModel()?.dispose()
            editor.dispose()
          }
        }
      })
      .catch(() => setFailed(true))
    return () => {
      disposed = true
      handle.current?.dispose()
      handle.current = null
    }
  }, [])

  useEffect(() => {
    void loadMonaco().then(({ monaco, themeId }) => monaco.editor.setTheme(themeId(theme)))
  }, [theme])

  useEffect(() => {
    handle.current?.show(path, content)
  }, [path, content])

  if (failed) return <pre className="viewer-plain">{content}</pre>
  return <div className="viewer-editor" ref={container} />
}

/** Read-only side-by-side diff of a file before and after a turn. */
function DiffView({ path, before, after }: { path: string; before: string; after: string }) {
  const theme = useApp((state) => state.settings.theme)
  const themeRef = useRef(theme)
  themeRef.current = theme
  const container = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let disposed = false
    let dispose = (): void => {}
    void loadMonaco().then(({ monaco, themeId, SHARED_OPTIONS, languageForPath }) => {
      if (disposed || !container.current) return
      const language = languageForPath(path)
      const original = monaco.editor.createModel(before, language)
      const modified = monaco.editor.createModel(after, language)
      const editor = monaco.editor.createDiffEditor(container.current, {
        ...SHARED_OPTIONS,
        theme: themeId(themeRef.current),
        originalEditable: false,
        renderSideBySide: true,
        useInlineViewWhenSpaceIsLimited: true,
        hideUnchangedRegions: { enabled: true }
      })
      editor.setModel({ original, modified })
      dispose = () => {
        editor.dispose()
        original.dispose()
        modified.dispose()
      }
    })
    return () => {
      disposed = true
      dispose()
    }
  }, [path, before, after])

  useEffect(() => {
    void loadMonaco().then(({ monaco, themeId }) => monaco.editor.setTheme(themeId(theme)))
  }, [theme])

  return <div className="viewer-editor" ref={container} />
}

function FileBody({ path, version }: { path: string; version: number }) {
  const [view, setView] = useState<FileView | null>(null)

  useEffect(() => {
    let cancelled = false
    window.api
      .readFile(path)
      .then((result) => {
        if (!cancelled) setView(result)
      })
      .catch(() => {
        if (!cancelled) setView({ kind: 'missing', path })
      })
    return () => {
      cancelled = true
    }
  }, [path, version])

  if (!view || view.path !== path) {
    return (
      <div className="viewer-message">
        <Spinner />
      </div>
    )
  }
  switch (view.kind) {
    case 'text':
      return <CodeView path={path} content={view.content} />
    case 'image':
      return (
        <div className="viewer-image">
          <img src={view.dataUrl} alt={path} />
        </div>
      )
    case 'binary':
      return <div className="viewer-message">This is a binary file ({formatSize(view.size) || `${view.size} bytes`}) and cannot be shown as text.</div>
    case 'too-large':
      return <div className="viewer-message">This file is too large to show here ({formatSize(view.size)}).</div>
    case 'missing':
      return <div className="viewer-message">This file no longer exists.</div>
  }
}

function DiffBody({ target }: { target: Extract<ViewerTarget, { type: 'diff' }> }) {
  const [diff, setDiff] = useState<TurnDiff | null | 'missing'>(null)

  useEffect(() => {
    let cancelled = false
    setDiff(null)
    window.api
      .getTurnDiff(target.chatId, target.turnId, target.path)
      .then((result) => {
        if (!cancelled) setDiff(result ?? 'missing')
      })
      .catch(() => {
        if (!cancelled) setDiff('missing')
      })
    return () => {
      cancelled = true
    }
  }, [target.chatId, target.turnId, target.path])

  if (diff === null) {
    return (
      <div className="viewer-message">
        <Spinner />
      </div>
    )
  }
  if (diff === 'missing') return <div className="viewer-message">The recorded change for this file is no longer available.</div>
  if (diff.binary) return <div className="viewer-message">This is a binary file, so its changes cannot be shown.</div>
  return <DiffView path={diff.path} before={diff.before ?? ''} after={diff.after ?? ''} />
}

export function Viewer() {
  const viewer = useApp((state) => state.viewer)
  const version = useApp((state) => state.viewerVersion)
  const close = useApp((state) => state.closeViewer)
  const openFile = useApp((state) => state.openFile)
  if (!viewer) return null

  return (
    <section className="viewer" aria-label="File viewer">
      <header className="viewer-header">
        <span className="viewer-path" title={viewer.path}>
          {viewer.path}
        </span>
        {viewer.type === 'diff' ? (
          <>
            <span className="viewer-tag">changes in this turn</span>
            <button type="button" className="link-button" onClick={() => openFile(viewer.path)}>
              Show current file
            </button>
          </>
        ) : (
          <span className="viewer-tag">read-only</span>
        )}
        <button type="button" className="icon-button" onClick={close} title="Close" aria-label="Close viewer">
          <CloseIcon size={14} />
        </button>
      </header>
      <div className="viewer-body">
        {viewer.type === 'file' ? <FileBody path={viewer.path} version={version} /> : <DiffBody target={viewer} />}
      </div>
    </section>
  )
}
