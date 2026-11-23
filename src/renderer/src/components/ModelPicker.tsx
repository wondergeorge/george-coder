import type { ModelInfo } from '@shared/types'
import { isAgentModel, useApp } from '../store'
import { Dropdown } from './Dropdown'
import { CheckIcon, ChevronDown, RefreshIcon, Spinner, WarningIcon } from './icons'

const BADGES: { capability: string; label: string; title: string }[] = [
  { capability: 'tools', label: 'tools', title: 'Can call tools, so it can work as the agent' },
  { capability: 'vision', label: 'vision', title: 'Can read images and screenshots' },
  { capability: 'thinking', label: 'thinking', title: 'Reasons before it answers' }
]

export function formatSize(bytes: number): string {
  if (!bytes) return ''
  const gb = bytes / 1024 ** 3
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`
}

export function CapabilityBadges({ model }: { model: ModelInfo }) {
  return (
    <span className="badges">
      {BADGES.filter((badge) => model.capabilities.includes(badge.capability)).map((badge) => (
        <span key={badge.capability} className={`badge badge-${badge.capability}`} title={badge.title}>
          {badge.label}
        </span>
      ))}
    </span>
  )
}

export function ModelPicker({ disabled }: { disabled?: boolean }) {
  const models = useApp((state) => state.models)
  const model = useApp((state) => state.model)
  const loading = useApp((state) => state.modelsLoading)
  const error = useApp((state) => state.modelsError)
  const host = useApp((state) => state.ollamaHost)
  const setModel = useApp((state) => state.setModel)
  const refresh = useApp((state) => state.refreshModels)

  const label = error ? (
    <>
      <WarningIcon size={13} />
      Ollama not reachable
    </>
  ) : (
    <>
      {model ?? (loading ? 'Loading models' : 'No model')}
      <ChevronDown size={12} />
    </>
  )

  return (
    <Dropdown
      placement="up"
      disabled={disabled}
      title="Model"
      className={`pill ${error ? 'pill-error' : ''}`}
      label={label}
    >
      {(close) => (
        <div className="menu-list" style={{ width: 380 }}>
          {error && (
            <div className="menu-note error">
              {error}
              <div className="menu-note-sub">Start the Ollama app, or run "ollama serve" in a terminal, then refresh.</div>
            </div>
          )}
          {!error && models.length === 0 && !loading && (
            <div className="menu-note">
              No models are installed in Ollama at {host}.
              <div className="menu-note-sub">Install one that supports tools, for example: ollama pull qwen3.5</div>
            </div>
          )}
          {!error && models.length > 0 && !models.some(isAgentModel) && (
            <div className="menu-note error">
              None of the installed models can call tools, so none can work as the agent.
              <div className="menu-note-sub">Install one that can, for example: ollama pull qwen3.5</div>
            </div>
          )}
          {models.map((option) => {
            const usable = isAgentModel(option)
            return (
              <button
                key={option.name}
                type="button"
                role="menuitemradio"
                aria-checked={option.name === model}
                className="menu-item"
                disabled={!usable}
                title={usable ? undefined : 'This model cannot call tools, so it cannot work as the agent.'}
                onClick={() => {
                  setModel(option.name)
                  close()
                }}
              >
                <span className="menu-item-text">
                  <span className="menu-item-title">{option.name}</span>
                  <span className="menu-item-sub">
                    {[option.parameterSize, option.quantization, formatSize(option.sizeBytes)].filter(Boolean).join(' · ')}
                    {!usable && ' · no tool support'}
                  </span>
                </span>
                <CapabilityBadges model={option} />
                {option.name === model && <CheckIcon size={14} />}
              </button>
            )
          })}
          <div className="menu-footer">
            <button type="button" className="link-button" onClick={() => void refresh()} disabled={loading}>
              {loading ? <Spinner size={12} /> : <RefreshIcon size={13} />}
              Refresh models
            </button>
            <span className="menu-footer-host">{host}</span>
          </div>
        </div>
      )}
    </Dropdown>
  )
}
