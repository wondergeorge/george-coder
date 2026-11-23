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

export const THEME = 'local-cursor-dark'

monaco.editor.defineTheme(THEME, {
  base: 'vs-dark',
  inherit: true,
  rules: [],
  colors: {
    'editor.background': '#1b1c21',
    'editorGutter.background': '#1b1c21',
    'editor.lineHighlightBackground': '#22242b',
    'editorLineNumber.foreground': '#555a68',
    'diffEditor.insertedTextBackground': '#3fb95033',
    'diffEditor.removedTextBackground': '#f8514933',
    'scrollbarSlider.background': '#ffffff1a',
    'scrollbarSlider.hoverBackground': '#ffffff2a'
  }
})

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
