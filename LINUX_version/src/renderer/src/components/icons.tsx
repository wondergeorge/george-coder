import type { ReactNode, SVGProps } from 'react'

type IconProps = SVGProps<SVGSVGElement> & { size?: number }

function Icon({ size = 16, children, ...rest }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...rest}
    >
      {children}
    </svg>
  )
}

export const ChevronRight = (props: IconProps) => (
  <Icon {...props}>
    <path d="M6 3.5 10.5 8 6 12.5" />
  </Icon>
)

export const ChevronDown = (props: IconProps) => (
  <Icon {...props}>
    <path d="M3.5 6 8 10.5 12.5 6" />
  </Icon>
)

export const FolderIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M1.8 4.2c0-.6.5-1 1-1h3l1.4 1.5h6c.6 0 1 .5 1 1v6.100c0 .6-.4 1-1 1H2.800c-.5 0-1-.4-1-1z" />
  </Icon>
)

export const FileIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M4 1.800h5l3.200 3.200v8.200c0 .5-.4 1-1 1H4c-.6 0-1-.5-1-1V2.800c0-.6.4-1 1-1z" />
    <path d="M9 1.800V5h3.200" />
  </Icon>
)

export const SendIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M8 13V3.200M3.800 7.200 8 3l4.200 4.200" />
  </Icon>
)

export const StopIcon = (props: IconProps) => (
  <Icon {...props}>
    <rect x="4" y="4" width="8" height="8" rx="1.500" fill="currentColor" stroke="none" />
  </Icon>
)

export const ImageIcon = (props: IconProps) => (
  <Icon {...props}>
    <rect x="1.800" y="2.800" width="12.400" height="10.400" rx="1.500" />
    <circle cx="5.500" cy="6.300" r="1.100" />
    <path d="m2.200 11.500 3.300-3 2.500 2.200 2.500-2.700 3.500 3.500" />
  </Icon>
)

export const PlusIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M8 3v10M3 8h10" />
  </Icon>
)

export const HistoryIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M2.500 8a5.500 5.500 0 1 0 1.700-4" />
    <path d="M2.300 2.300v2.200h2.200M8 5v3.200l2 1.300" />
  </Icon>
)

export const GearIcon = (props: IconProps) => (
  <Icon {...props}>
    <circle cx="8" cy="8" r="2" />
    <path d="M8 1.800v1.600M8 12.600v1.600M1.800 8h1.600M12.600 8h1.600M3.600 3.600l1.100 1.100M11.300 11.300l1.100 1.100M3.600 12.400l1.100-1.100M11.300 4.700l1.100-1.100" />
  </Icon>
)

export const CloseIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="m4 4 8 8M12 4l-8 8" />
  </Icon>
)

export const CheckIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="m3.200 8.400 3 3 6.600-6.800" />
  </Icon>
)

export const TerminalIcon = (props: IconProps) => (
  <Icon {...props}>
    <rect x="1.800" y="2.800" width="12.400" height="10.400" rx="1.500" />
    <path d="m4.500 6 2.200 2-2.200 2M8.500 10h3" />
  </Icon>
)

export const EyeIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M1.500 8S4 3.500 8 3.500 14.500 8 14.500 8 12 12.500 8 12.500 1.500 8 1.500 8z" />
    <circle cx="8" cy="8" r="1.800" />
  </Icon>
)

export const PencilIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="m10.800 2.700 2.500 2.500-7.600 7.600-3.200.7.700-3.200z" />
  </Icon>
)

export const SearchIcon = (props: IconProps) => (
  <Icon {...props}>
    <circle cx="7" cy="7" r="4.200" />
    <path d="m10.200 10.200 3.300 3.300" />
  </Icon>
)

export const TrashIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M2.800 4.200h10.400M6.200 4.200V2.800h3.600v1.400M4.200 4.200l.6 9h6.400l.6-9" />
  </Icon>
)

export const WarningIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M8 2.200 14.300 13H1.700z" />
    <path d="M8 6.500v3M8 11.300v.2" />
  </Icon>
)

export const RefreshIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M13.500 8a5.500 5.500 0 1 1-1.700-4" />
    <path d="M13.700 2.300v2.200h-2.200" />
  </Icon>
)

export const UndoIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M3 6.500h6.500a3.300 3.300 0 0 1 0 6.600H6" />
    <path d="M5.500 4 3 6.500 5.500 9" />
  </Icon>
)

export const InfoIcon = (props: IconProps) => (
  <Icon {...props}>
    <circle cx="8" cy="8" r="6" />
    <path d="M8 7.300v3.500M8 5.200v.2" />
  </Icon>
)

export function Spinner({ size = 14 }: { size?: number }) {
  return <span className="spinner" style={{ width: size, height: size }} role="status" aria-label="Working" />
}
