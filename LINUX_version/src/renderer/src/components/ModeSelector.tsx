import { MODES, MODE_DESCRIPTIONS, MODE_LABELS } from '@shared/types'
import { useApp } from '../store'
import { Dropdown } from './Dropdown'
import { CheckIcon, ChevronDown } from './icons'

export function ModeSelector({ disabled }: { disabled?: boolean }) {
  const mode = useApp((state) => state.mode)
  const setMode = useApp((state) => state.setMode)

  return (
    <Dropdown
      placement="up"
      disabled={disabled}
      title="Mode"
      className={`pill mode-${mode}`}
      label={
        <>
          <span className="mode-dot" />
          {MODE_LABELS[mode]}
          <ChevronDown size={12} />
        </>
      }
    >
      {(close) => (
        <div className="menu-list" style={{ width: 300 }}>
          {MODES.map((option) => (
            <button
              key={option}
              type="button"
              role="menuitemradio"
              aria-checked={option === mode}
              className={`menu-item mode-${option}`}
              onClick={() => {
                setMode(option)
                close()
              }}
            >
              <span className="mode-dot" />
              <span className="menu-item-text">
                <span className="menu-item-title">{MODE_LABELS[option]}</span>
                <span className="menu-item-sub">{MODE_DESCRIPTIONS[option]}</span>
              </span>
              {option === mode && <CheckIcon size={14} />}
            </button>
          ))}
        </div>
      )}
    </Dropdown>
  )
}
