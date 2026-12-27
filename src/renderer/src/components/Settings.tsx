import { useEffect, useState, type ReactNode } from 'react'
import { API_PROVIDERS, LOCAL_RUNTIMES, type ModelInfo, type ProviderId, type Settings as SettingsState } from '@shared/types'
import { isAgentModel, isSwitchedOn, useApp } from '../store'
import { CloseIcon, EyeIcon, GearIcon, MoonIcon, PencilIcon, SunIcon, TerminalIcon } from './icons'
import { Logo } from './Logo'
import { ProviderLogo } from './ProviderLogo'

/**
 * Commands a coding agent runs. Each one can be allowed on its own.
 * Destructive commands (rm, mv, kill, push --force, drop, sudo, ...) are
 * deliberately missing: those always ask.
 */
const COMMANDS = [
  // Reading and listing
  'ls',
  'pwd',
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'wc',
  'file',
  'stat',
  'du',
  'df',
  'tree',
  'echo',
  'printf',
  'which',
  'whoami',
  'date',
  'env',
  'printenv',
  'uname',
  'hostname',
  'id',
  // Search
  'rg',
  'grep',
  'egrep',
  'fgrep',
  'find',
  'fd',
  'locate',
  'ack',
  'ag',
  // Git, read-only and everyday
  'git status',
  'git diff',
  'git log',
  'git show',
  'git branch',
  'git checkout',
  'git switch',
  'git add',
  'git commit',
  'git stash',
  'git tag',
  'git fetch',
  'git pull',
  'git push',
  'git remote',
  'git config',
  'git blame',
  'git ls-files',
  'git rev-parse',
  'git describe',
  'git shortlog',
  'git reflog',
  'git worktree',
  // Node and friends
  'pnpm test',
  'pnpm install',
  'pnpm build',
  'pnpm lint',
  'pnpm run',
  'pnpm exec',
  'pnpm dlx',
  'pnpm why',
  'pnpm list',
  'pnpm outdated',
  'npm test',
  'npm install',
  'npm ci',
  'npm run',
  'npm exec',
  'npm list',
  'npm outdated',
  'npx',
  'yarn',
  'bun',
  'node',
  'ts-node',
  'tsx',
  'deno',
  'vitest',
  'jest',
  'mocha',
  'eslint',
  'prettier',
  'tsc',
  'vite',
  'webpack',
  'rollup',
  'esbuild',
  'turbopack',
  // Python
  'python',
  'python3',
  'pip',
  'pip3',
  'pytest',
  'uv',
  'poetry',
  'ruff',
  'black',
  'flake8',
  'mypy',
  'jupyter',
  // Rust
  'cargo test',
  'cargo build',
  'cargo check',
  'cargo clippy',
  'cargo fmt',
  'cargo run',
  'rustc',
  // Go
  'go test',
  'go build',
  'go run',
  'go fmt',
  'go vet',
  'gofmt',
  // JVM
  'mvn test',
  'mvn install',
  'mvn compile',
  'gradle test',
  'gradle build',
  'java',
  'javac',
  'kotlinc',
  // Swift and Xcode
  'swift test',
  'swift build',
  'swift run',
  'xcodebuild',
  'swiftlint',
  // Other languages and tools
  'ruby',
  'bundle',
  'rake',
  'gem',
  'php',
  'composer',
  'dotnet build',
  'dotnet test',
  'dotnet run',
  'make',
  'cmake',
  'gcc',
  'clang',
  'g++',
  'docker compose',
  'docker ps',
  'docker logs',
  'docker build',
  'docker images',
  'kubectl get',
  'kubectl describe',
  'terraform plan',
  'ansible-playbook --check'
]

const CONTEXT_SIZES = [4096, 8192, 16384, 32768, 65536, 131072, 262144, 524288, 1048576]

function contextLabel(size: number): string {
  if (size >= 1048576 && size % 1048576 === 0) return `${size / 1048576}M`
  if (size >= 1024 && size % 1024 === 0) return `${size / 1024}k`
  return size.toLocaleString()
}

type PageId = 'general' | 'models' | 'jobs' | 'commands'

const PAGES: { id: PageId; label: string; icon: ReactNode }[] = [
  { id: 'general', label: 'General', icon: <GearIcon size={18} /> },
  { id: 'models', label: 'Models', icon: <EyeIcon size={18} /> },
  { id: 'jobs', label: 'Jobs', icon: <PencilIcon size={18} /> },
  { id: 'commands', label: 'Commands', icon: <TerminalIcon size={18} /> }
]

export function Settings() {
  const open = useApp((state) => state.settingsOpen)
  const settings = useApp((state) => state.settings)
  const models = useApp((state) => state.models)
  const talker = useApp((state) => state.model)
  const setModel = useApp((state) => state.setModel)
  const allowlist = useApp((state) => state.allowlist)
  const workspace = useApp((state) => state.workspace)
  const updateSettings = useApp((state) => state.updateSettings)
  const setAllowlist = useApp((state) => state.setAllowlist)
  const setOpen = useApp((state) => state.setSettingsOpen)
  const section = useApp((state) => state.settingsSection)
  const providerKeys = useApp((state) => state.providerKeys)
  const setApiKey = useApp((state) => state.setApiKey)
  const fetchProviderModels = useApp((state) => state.fetchProviderModels)

  const [maxSteps, setMaxSteps] = useState(String(settings.maxSteps))
  const [page, setPage] = useState<PageId>('general')

  useEffect(() => {
    if (open) {
      setMaxSteps(String(settings.maxSteps))
      setPage(section === 'models' ? 'models' : 'general')
    }
  }, [open, section, settings.maxSteps])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open, setOpen])

  if (!open) return null

  const current = PAGES.find((item) => item.id === page) ?? PAGES[0]
  const visionModels = models.filter((model) => model.capabilities.includes('vision') && model.capabilities.includes('tools'))
  const contextSizes = CONTEXT_SIZES.includes(settings.numCtx) ? CONTEXT_SIZES : [...CONTEXT_SIZES, settings.numCtx].sort((a, b) => a - b)
  const switchedOn = models.filter((model) => isSwitchedOn(model, settings.enabledModelIds) && isAgentModel(model))
  const embeddingModels = models.filter((model) => (model.provider ?? 'ollama') === 'ollama' && /embed/i.test(model.name))
  const commands = [...COMMANDS, ...allowlist.filter((prefix) => !COMMANDS.includes(prefix))]
  const allCommandsOn = workspace !== null && commands.every((prefix) => allowlist.includes(prefix))

  const toggleModel = (name: string): void => {
    const ollamaNames = models.filter((model) => (model.provider ?? 'ollama') === 'ollama').map((model) => model.name)
    const base = settings.enabledModelIds ?? ollamaNames
    const next = base.includes(name) ? base.filter((id) => id !== name) : [...base, name]
    const onlyLocal = next.length === ollamaNames.length && ollamaNames.every((id) => next.includes(id))
    void updateSettings({ enabledModelIds: onlyLocal ? null : next })
  }

  return (
    <div className="settings-page" role="dialog" aria-label="Settings">
      <nav className="settings-rail" aria-label="Settings sections">
        {PAGES.map((item) => (
          <button
            key={item.id}
            type="button"
            className={page === item.id ? 'active' : ''}
            aria-label={item.label}
            aria-current={page === item.id ? 'page' : undefined}
            onClick={() => setPage(item.id)}
          >
            {item.icon}
            <span>{item.label}</span>
          </button>
        ))}
        <button type="button" className="settings-rail-close" onClick={() => setOpen(false)} aria-label="Close settings">
          <CloseIcon size={16} />
          <span>Close</span>
        </button>
      </nav>

      <div className="settings-main">
        <header className="settings-hero">
          <p className="settings-kicker">Settings</p>
          <h2>{current.label}</h2>
        </header>

        {page === 'general' && (
          <div className="settings-canvas">
            <div className="settings-grid">
              <div className="settings-card field">
                <span className="field-label">Appearance</span>
                <div className="theme-choice">
                  <button type="button" className={settings.theme === 'light' ? 'active' : ''} onClick={() => void updateSettings({ theme: 'light' })}>
                    <SunIcon size={15} />
                    Light
                  </button>
                  <button type="button" className={settings.theme === 'dark' ? 'active' : ''} onClick={() => void updateSettings({ theme: 'dark' })}>
                    <MoonIcon size={15} />
                    Dark
                  </button>
                </div>
              </div>

              <label className="settings-card field">
                <span className="field-label">Model for images</span>
                <select value={settings.fallbackVisionModel ?? ''} onChange={(event) => void updateSettings({ fallbackVisionModel: event.target.value || null })}>
                  <option value="">Automatic</option>
                  {visionModels.map((model) => (
                    <option key={model.name} value={model.name}>
                      {model.name}
                    </option>
                  ))}
                </select>
              </label>

              <label className="settings-card field">
                <span className="field-label">Context size</span>
                <select value={settings.numCtx} onChange={(event) => void updateSettings({ numCtx: Number(event.target.value) })}>
                  {contextSizes.map((size) => (
                    <option key={size} value={size}>
                      {contextLabel(size)}
                    </option>
                  ))}
                </select>
              </label>

              <label className="settings-card field">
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
              </label>
            </div>
          </div>
        )}

        {page === 'models' && (
          <div className="settings-canvas" id="settings-models">
            <div className="provider-grid">
              <LocalFold
                settings={settings}
                models={models.filter((model) => (model.provider ?? 'ollama') === 'ollama')}
                enabled={settings.enabledModelIds}
                onToggle={toggleModel}
                onUpdate={updateSettings}
              />

              {API_PROVIDERS.map((provider) => (
                <ProviderBlock
                  key={provider.id}
                  id={provider.id}
                  label={provider.label}
                  saved={Boolean(providerKeys[provider.id])}
                  models={models.filter((model) => model.provider === provider.id)}
                  enabled={settings.enabledModelIds}
                  onToggle={toggleModel}
                  onSaveKey={setApiKey}
                  onCheck={fetchProviderModels}
                />
              ))}
            </div>
          </div>
        )}

        {page === 'jobs' && (
          <div className="settings-canvas">
            <div className="settings-grid jobs">
              <JobMenu
                label="Talks to you"
                value={talker}
                models={switchedOn.filter((model) => model.capabilities.includes('vision') || model.name === talker)}
                empty="Choose a model"
                allowEmpty={talker === null}
                onChange={(value) => value && setModel(value)}
              />
              <JobMenu
                label="Writes the code"
                value={settings.coderModel}
                models={switchedOn}
                empty="Same as the model that talks to you"
                allowEmpty
                onChange={(value) => void updateSettings({ coderModel: value })}
              />
              <JobMenu
                label="Checks the work"
                value={settings.checkerModel}
                models={switchedOn}
                empty="No separate check"
                allowEmpty
                onChange={(value) => void updateSettings({ checkerModel: value })}
              />
              <JobMenu
                label="Semantic search (embeddings)"
                value={settings.embeddingModel}
                models={embeddingModels}
                empty="Automatic"
                allowEmpty
                onChange={(value) => void updateSettings({ embeddingModel: value })}
              />
            </div>
            <p className="settings-note">
              Semantic search turns the project into vectors with a local embedding model so the agent can find code by
              meaning. When no embedding model is installed it stays off and the agent uses text search instead.
            </p>
          </div>
        )}

        {page === 'commands' && (
          <div className="settings-canvas">
            <div className="settings-card field">
              <div className="card-head">
                <span className="field-label">Commands allowed without asking</span>
                <button type="button" className="button" disabled={!workspace || allCommandsOn} onClick={() => void setAllowlist(commands)}>
                  Select all
                </button>
              </div>
              <ul className="allowlist">
                {commands.map((prefix) => {
                  const on = allowlist.includes(prefix)
                  return (
                    <li key={prefix}>
                      <span className="command-mark">
                        <TerminalIcon size={15} />
                      </span>
                      <code>{prefix}</code>
                      <span className={`switch ${on ? 'on' : ''}`}>
                        <input
                          type="checkbox"
                          checked={on}
                          disabled={!workspace}
                          aria-label={`Allow ${prefix}`}
                          onChange={() => {
                            const next = on ? allowlist.filter((entry) => entry !== prefix) : [...allowlist, prefix]
                            void setAllowlist(next)
                          }}
                        />
                        <i />
                      </span>
                    </li>
                  )
                })}
              </ul>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

const PROVIDER_LABELS: Record<ProviderId, string> = {
  ollama: 'Local AI',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  deepseek: 'DeepSeek',
  mistral: 'Mistral',
  google: 'Google',
  grok: 'Grok'
}

function chosenCount(models: ModelInfo[], enabled: string[] | null): number {
  return models.filter((model) => isSwitchedOn(model, enabled)).length
}

function shortName(model: ModelInfo): string {
  const slash = model.name.indexOf('/')
  return slash > 0 ? model.name.slice(slash + 1) : model.name
}

function JobMenu({
  label,
  value,
  models,
  empty,
  allowEmpty,
  onChange
}: {
  label: string
  value: string | null
  models: ModelInfo[]
  empty: string
  allowEmpty: boolean
  onChange: (value: string | null) => void
}) {
  return (
    <label className="settings-card field job-card">
      <span className="field-label">{label}</span>
      <select value={value ?? ''} onChange={(event) => onChange(event.target.value || null)}>
        {allowEmpty && <option value="">{empty}</option>}
        {models.map((model) => (
          <option key={model.name} value={model.name}>
            {PROVIDER_LABELS[model.provider ?? 'ollama']} · {shortName(model)}
          </option>
        ))}
      </select>
    </label>
  )
}

function ModelToggle({ model, on, onToggle }: { model: ModelInfo; on: boolean; onToggle: (name: string) => void }) {
  return (
    <label className="model-row">
      <span className="model-mark">{shortName(model).slice(0, 1).toUpperCase()}</span>
      <span className="model-name">{shortName(model)}</span>
      <span className={`switch ${on ? 'on' : ''}`}>
        <input type="checkbox" checked={on} onChange={() => onToggle(model.name)} aria-label={`Switch ${shortName(model)} ${on ? 'off' : 'on'}`} />
        <i />
      </span>
    </label>
  )
}

function LocalFold({
  settings,
  models,
  enabled,
  onToggle,
  onUpdate
}: {
  settings: SettingsState
  models: ModelInfo[]
  enabled: string[] | null
  onToggle: (name: string) => void
  onUpdate: (patch: Partial<SettingsState>) => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [host, setHost] = useState(settings.ollamaHost)
  useEffect(() => setHost(settings.ollamaHost), [settings.ollamaHost])
  const hostValid = /^https?:\/\/\S+$/.test(host.trim())
  return (
    <ProviderFold
      id="ollama"
      label="Local AI"
      logo={<Logo height={28} />}
      chosen={chosenCount(models, enabled)}
      available={models.length}
      open={open}
      onToggle={() => setOpen((value) => !value)}
      extra={<span className="key-pill">100% FREE</span>}
    >
      <div className="runtime-choice">
        {LOCAL_RUNTIMES.map((runtime) => (
          <button
            key={runtime.id}
            type="button"
            className={settings.localRuntime === runtime.id ? 'active' : ''}
            onClick={() => void onUpdate({ localRuntime: runtime.id, ollamaHost: runtime.host })}
          >
            {runtime.label}
          </button>
        ))}
      </div>
      <label className="field">
        <span className="field-label">Address</span>
        <input
          type="text"
          className={hostValid ? '' : 'invalid'}
          value={host}
          spellCheck={false}
          onChange={(event) => setHost(event.target.value)}
          onBlur={() => {
            if (hostValid && host.trim() !== settings.ollamaHost) void onUpdate({ ollamaHost: host.trim() })
          }}
        />
      </label>
      {models.length > 0 && (
        <div className="model-list">
          {models.map((model) => (
            <ModelToggle key={model.name} model={model} on={isSwitchedOn(model, enabled)} onToggle={onToggle} />
          ))}
        </div>
      )}
    </ProviderFold>
  )
}

function ProviderFold({
  id,
  label,
  logo,
  chosen,
  available,
  open,
  onToggle,
  extra,
  children
}: {
  id: ProviderId
  label: string
  logo?: ReactNode
  chosen: number
  available: number
  open: boolean
  onToggle: () => void
  extra?: ReactNode
  children: ReactNode
}) {
  return (
    <div className={`provider-card ${open ? 'open' : ''}`}>
      <div className="provider-card-face">
        <button type="button" className="provider-card-hit" aria-expanded={open} onClick={onToggle}>
          <span className="provider-logo">{logo ?? <ProviderLogo id={id} />}</span>
          <span className="provider-card-copy">
            <span className="field-label">{label}</span>
            <span className="provider-count" title={`${chosen} chosen of ${available}`}>
              {chosen}
              <span>/{available}</span>
            </span>
          </span>
          {!open && extra}
        </button>
        {open && extra}
        {open && (
          <button type="button" className="icon-button provider-close" aria-label={`Close ${label}`} onClick={onToggle}>
            <CloseIcon size={16} />
          </button>
        )}
      </div>
      {open && <div className="provider-fold-body">{children}</div>}
    </div>
  )
}

function ProviderBlock({
  id,
  label,
  saved,
  models,
  enabled,
  onToggle,
  onSaveKey,
  onCheck
}: {
  id: ProviderId
  label: string
  saved: boolean
  models: ModelInfo[]
  enabled: string[] | null
  onToggle: (name: string) => void
  onSaveKey: (provider: ProviderId, key: string) => Promise<boolean>
  onCheck: (provider: ProviderId) => Promise<string | null>
}) {
  const [key, setKey] = useState('')
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(false)

  return (
    <ProviderFold
      id={id}
      label={label}
      chosen={chosenCount(models, enabled)}
      available={models.length}
      open={open}
      onToggle={() => setOpen((value) => !value)}
      extra={saved ? <span className="key-pill">Key saved</span> : undefined}
    >
      <div className="key-line">
        <input
          type="password"
          value={key}
          placeholder={saved ? 'Paste a new key to replace it' : 'API key'}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => setKey(event.target.value)}
        />
        <button
          type="button"
          className="button small"
          disabled={!key.trim()}
          onClick={() => {
            void onSaveKey(id, key.trim()).then(() => setKey(''))
          }}
        >
          Save key
        </button>
        <button
          type="button"
          className="button small primary"
          disabled={!saved || busy}
          onClick={() => {
            setBusy(true)
            setStatus('')
            void onCheck(id).then((error) => {
              setBusy(false)
              setStatus(error ?? '')
              if (!error) setOpen(true)
            })
          }}
        >
          {busy ? 'Checking…' : 'Check models'}
        </button>
      </div>
      {saved && (
        <button type="button" className="link-button" onClick={() => void onSaveKey(id, '')}>
          Remove saved key
        </button>
      )}
      {status && <span className="field-help error">{status}</span>}
      {models.length > 0 && (
        <div className="model-list">
          {models.map((model) => (
            <ModelToggle key={model.name} model={model} on={isSwitchedOn(model, enabled)} onToggle={onToggle} />
          ))}
        </div>
      )}
    </ProviderFold>
  )
}
