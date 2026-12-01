/**
 * Monaco setup for the read-only viewer. This module is loaded lazily, the
 * first time a file is opened, so the editor does not slow down app start.
 */
import * as monaco from 'monaco-editor'
import EditorWorker from 'monaco-editor/editor/editor.worker?worker'
import CssWorker from 'monaco-editor/language/css/css.worker?worker'
import HtmlWorker from 'monaco-editor/language/html/html.worker?worker'
import JsonWorker from 'monaco-editor/language/json/json.worker?worker'
import TsWorker from 'monaco-editor/language/typescript/ts.worker?worker'

self.MonacoEnvironment = {
  getWorker(_workerId: string, label: string): Worker {
    if (label === 'json') return new JsonWorker()
    if (label === 'css' || label === 'scss' || label === 'less') return new CssWorker()
    if (label === 'html' || label === 'handlebars' || label === 'razor') return new HtmlWorker()
    if (label === 'typescript' || label === 'javascript') return new TsWorker()
    return new EditorWorker()
  }
}

// The viewer shows single files without their project, so error squiggles would mostly be wrong.
monaco.typescript.typescriptDefaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: true })
monaco.typescript.javascriptDefaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: true })
monaco.json.jsonDefaults.setDiagnosticsOptions({ validate: false })

export const THEME_LIGHT = 'george-coder-light'
export const THEME_DARK = 'george-coder-dark'
/** Kept for callers that still want the light editor theme by name. */
export const THEME = THEME_LIGHT

monaco.editor.defineTheme(THEME_LIGHT, {
  base: 'vs',
  inherit: true,
  rules: [],
  colors: {
    'editor.background': '#ffffff',
    'editorGutter.background': '#ffffff',
    'editor.lineHighlightBackground': '#fff4f0',
    'editorLineNumber.foreground': '#b0b8c8',
    'diffEditor.insertedTextBackground': '#1c9a5f22',
    'diffEditor.removedTextBackground': '#d6455022',
    'scrollbarSlider.background': '#c5cedc88',
    'scrollbarSlider.hoverBackground': '#aeb8c9'
  }
})

monaco.editor.defineTheme(THEME_DARK, {
  base: 'vs-dark',
  inherit: true,
  rules: [],
  colors: {
    'editor.background': '#1c1f27',
    'editorGutter.background': '#1c1f27',
    'editor.lineHighlightBackground': '#fe330a14',
    'editorLineNumber.foreground': '#6d7586',
    'diffEditor.insertedTextBackground': '#3dbe7a33',
    'diffEditor.removedTextBackground': '#ff6b7433',
    'scrollbarSlider.background': '#4a516088',
    'scrollbarSlider.hoverBackground': '#6a7284'
  }
})

export function themeId(theme: 'light' | 'dark'): string {
  return theme === 'dark' ? THEME_DARK : THEME_LIGHT
}

export const SHARED_OPTIONS: monaco.editor.IEditorOptions = {
  readOnly: true,
  domReadOnly: true,
  readOnlyMessage: { value: 'Files are read-only here. Ask the agent to change them.' },
  automaticLayout: true,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  fontSize: 12.5,
  lineHeight: 19,
  fontFamily: "'SF Mono', Menlo, Monaco, 'Courier New', monospace",
  renderLineHighlight: 'line',
  contextmenu: false,
  wordWrap: 'off',
  padding: { top: 10, bottom: 10 },
  stickyScroll: { enabled: false },
  occurrencesHighlight: 'off',
  renderValidationDecorations: 'off'
}

/** Language id for a file path, from Monaco's registered extensions and file names. */
export function languageForPath(path: string): string {
  const name = path.split('/').pop()?.toLowerCase() ?? ''
  const dot = name.lastIndexOf('.')
  const extension = dot >= 0 ? name.slice(dot) : ''
  for (const language of monaco.languages.getLanguages()) {
    if (language.filenames?.some((filename) => filename.toLowerCase() === name)) return language.id
    if (extension && language.extensions?.some((candidate) => candidate.toLowerCase() === extension)) return language.id
  }
  return 'plaintext'
}

export { monaco }
