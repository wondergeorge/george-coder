import { useEffect, useState } from 'react'
import { useApp } from '../store'
import { CloseIcon, TrashIcon } from './icons'

const CONTEXT_SIZES = [8192, 16384, 32768, 65536, 131072]

export function Settings() {
  const open = useApp((state) => state.settingsOpen)
  const settings = useApp((state) => state.settings)
  const models = useApp((state) => state.models)
  const allowlist = useApp((state) => state.allowlist)
  const workspace = useApp((state) => state.workspace)
  const updateSettings = useApp((state) => state.updateSettings)
  const removeAllowlistEntry = useApp((state) => state.removeAllowlistEntry)
  const setOpen = useApp((state) => state.setSettingsOpen)

  const [host, setHost] = useState(settings.ollamaHost)
  const [maxSteps, setMaxSteps] = useState(String(settings.maxSteps))

  useEffect(() => {
    if (open) {
      setHost(settings.ollamaHost)
      setMaxSteps(String(settings.maxSteps))
    }
  }, [open, settings.ollamaHost, settings.maxSteps])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open, setOpen])

  if (!open) return null

  const visionModels = models.filter(
    (model) => model.capabilities.includes('vision') && model.capabilities.includes('tools')
  )
  const contextSizes = CONTEXT_SIZES.includes(settings.numCtx)
    ? CONTEXT_SIZES
    : [...CONTEXT_SIZES, settings.numCtx].sort((a, b) => a - b)
  const hostValid = /^https?:\/\/\S+$/.test(host.trim())

  return (
    <div className="modal-backdrop" onClick={() => setOpen(false)}>
      <div className="modal" role="dialog" aria-label="Settings" onClick={(event) => event.stopPropagation()}>
        <header className="modal-header">
          <h2>Settings</h2>
          <button type="button" className="icon-button" onClick={() => setOpen(false)} aria-label="Close settings">
            <CloseIcon size={14} />
          </button>
        </header>

        <div className="modal-body">
          <label className="field">
            <span className="field-label">Ollama address</span>
            <input
              type="text"
              value={host}
              spellCheck={false}
              onChange={(event) => setHost(event.target.value)}
              onBlur={() => {
                if (hostValid && host.trim() !== settings.ollamaHost) void updateSettings({ ollamaHost: host.trim() })
              }}
            />
            <span className={`field-help ${hostValid ? '' : 'error'}`}>
              {hostValid ? 'Where Ollama is listening. The default is http://localhost:11434.' : 'Enter an address that starts with http:// or https://.'}
            </span>
          </label>

          <label className="field">
            <span className="field-label">Context size</span>
            <select value={settings.numCtx} onChange={(event) => void updateSettings({ numCtx: Number(event.target.value) })}>
              {contextSizes.map((size) => (
                <option key={size} value={size}>
                  {size.toLocaleString()} tokens
                </option>
              ))}
            </select>
            <span className="field-help">
              How much of the conversation the model sees at once. Larger values let the agent keep more files in view but need more memory and are slower. Changing this reloads the model.
            </span>
          </label>

          <label className="field">
            <span className="field-label">Step limit per turn</span>
            <input
              type="number"
              min={1}
              max={200}
              value={maxSteps}
              onChange={(event) => setMaxSteps(event.target.value)}
              onBlur={() => {
                const value = Number(maxSteps)
                if (Number.isFinite(value) && value >= 1) void updateSettings({ maxSteps: value })
                else setMaxSteps(String(settings.maxSteps))
              }}
            />
            <span className="field-help">The agent pauses after this many model calls in one turn, so a confused model cannot run forever.</span>
          </label>

          <label className="field">
            <span className="field-label">Model for images</span>
            <select
              value={settings.fallbackVisionModel ?? ''}
              onChange={(event) => void updateSettings({ fallbackVisionModel: event.target.value || null })}
            >
              <option value="">Automatic (first installed model with vision and tools)</option>
              {visionModels.map((model) => (
                <option key={model.name} value={model.name}>
                  {model.name}
                </option>
              ))}
            </select>
            <span className="field-help">
              When a screenshot is involved and the selected model cannot read images, the turn runs on this model instead. Only models with both vision and tools are listed.
              {visionModels.length === 0 && ' None is installed right now.'}
            </span>
          </label>

          <div className="field">
            <span className="field-label">Commands allowed without asking</span>
            {!workspace && <span className="field-help">Open a project to see its list.</span>}
            {workspace && allowlist.length === 0 && (
              <span className="field-help">
                None. When the agent asks to run a command, choose "Always allow" to add its prefix here. The list applies to this project only.
              </span>
            )}
            {workspace && allowlist.length > 0 && (
              <ul className="allowlist">
                {allowlist.map((prefix) => (
                  <li key={prefix}>
                    <code>{prefix}</code>
                    <button
                      type="button"
                      className="icon-button small"
                      title="Ask again for this command"
                      aria-label={`Remove ${prefix} from the allowlist`}
                      onClick={() => void removeAllowlistEntry(prefix)}
                    >
                      <TrashIcon size={13} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
