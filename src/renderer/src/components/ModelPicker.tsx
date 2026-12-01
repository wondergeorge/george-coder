import { LOCAL_RUNTIMES, type ModelInfo, type ProviderId } from '@shared/types'
import { isAgentModel, isSwitchedOn, useApp } from '../store'
import { Dropdown } from './Dropdown'
import { CheckIcon, ChevronDown, PlusIcon, RefreshIcon, Spinner, WarningIcon } from './icons'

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
  const runtime = useApp((state) => state.settings.localRuntime)
  const runtimeLabel = LOCAL_RUNTIMES.find((item) => item.id === runtime)?.label ?? 'Local AI'
  const setModel = useApp((state) => state.setModel)
  const refresh = useApp((state) => state.refreshModels)
  const enabled = useApp((state) => state.settings.enabledModelIds)
  const openModels = useApp((state) => state.setSettingsOpen)
  const shown = models.filter((option) => isSwitchedOn(option, enabled))
  const groups = groupModels(shown)

  const label = error ? (
    <>
      <WarningIcon size={13} />
      {runtimeLabel} not reachable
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
          {error && <div className="menu-note error">{error}</div>}
          {!error && shown.length === 0 && !loading && <div className="menu-note">No models are switched on.</div>}
          {!error && shown.length > 0 && !shown.some(isAgentModel) && (
            <div className="menu-note error">None of the switched-on models can call tools.</div>
          )}
          {groups.map((group) => (
            <div key={group.provider}>
              <div className="menu-group">{group.label}</div>
              {group.models.map((option) => {
                const usable = isAgentModel(option)
                return (
                  <button
                    key={option.name}
                    type="button"
                    role="menuitemradio"
                    aria-checked={option.name === model}
                    className="menu-item"
                    disabled={!usable}
                    title={usable ? undefined : 'This model cannot call tools.'}
                    onClick={() => {
                      setModel(option.name)
                      close()
                    }}
                  >
                    <span className="menu-item-text">
                      <span className="menu-item-title">{displayName(option)}</span>
                      {[option.parameterSize, option.quantization, formatSize(option.sizeBytes)].filter(Boolean).length > 0 && (
                        <span className="menu-item-sub">
                          {[option.parameterSize, option.quantization, formatSize(option.sizeBytes)].filter(Boolean).join(' · ')}
                        </span>
                      )}
                    </span>
                    <CapabilityBadges model={option} />
                    {option.name === model && <CheckIcon size={14} />}
                  </button>
                )
              })}
            </div>
          ))}
          <div className="menu-footer">
            <button type="button" className="link-button" onClick={() => void refresh()} disabled={loading}>
              {loading ? <Spinner size={12} /> : <RefreshIcon size={13} />}
              Refresh models
            </button>
            <button
              type="button"
              className="link-button"
              onClick={() => {
                openModels(true, 'models')
                close()
              }}
            >
              <PlusIcon size={13} />
              Add a model
            </button>
            <span className="menu-footer-host">{host}</span>
          </div>
        </div>
      )}
    </Dropdown>
  )
}

const PROVIDER_ORDER: ProviderId[] = ['ollama', 'openai', 'anthropic', 'deepseek', 'mistral', 'google', 'grok']
const PROVIDER_LABELS: Record<ProviderId, string> = {
  ollama: 'Local AI',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  deepseek: 'DeepSeek',
  mistral: 'Mistral',
  google: 'Google',
  grok: 'Grok'
}

function displayName(model: ModelInfo): string {
  const slash = model.name.indexOf('/')
  return slash > 0 ? model.name.slice(slash + 1) : model.name
}

function groupModels(models: ModelInfo[]): { provider: ProviderId; label: string; models: ModelInfo[] }[] {
  return PROVIDER_ORDER.map((provider) => ({
    provider,
    label: PROVIDER_LABELS[provider],
    models: models.filter((model) => (model.provider ?? 'ollama') === provider)
  })).filter((group) => group.models.length > 0)
}
