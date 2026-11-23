import { useEffect, useRef, useState, type ReactNode } from 'react'

interface DropdownProps {
  /** Content of the button that opens the menu. */
  label: ReactNode
  title?: string
  className?: string
  /** Where the menu opens relative to the button. */
  placement?: 'up' | 'down'
  align?: 'left' | 'right'
  disabled?: boolean
  children: (close: () => void) => ReactNode
}

/** A button with a pop-up menu that closes on outside click or Escape. */
export function Dropdown({ label, title, className, placement = 'down', align = 'left', disabled, children }: DropdownProps) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      if (root.current && !root.current.contains(event.target as Node)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  return (
    <div className="dropdown" ref={root}>
      <button
        type="button"
        className={`dropdown-button ${className ?? ''}`}
        title={title}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {label}
      </button>
      {open && (
        <div className={`dropdown-menu ${placement} ${align}`} role="menu">
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  )
}
