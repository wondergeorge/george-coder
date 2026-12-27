/**
 * The per-project command allowlist. Entries are command prefixes such as
 * "pnpm test" or "git status". A command runs without asking only when every
 * part of it starts with an allowlisted prefix and it uses no shell feature
 * that could smuggle in something else.
 */

/** Programs whose first argument is a subcommand worth including in the prefix. */
const SUBCOMMAND_PROGRAMS = new Set([
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'npx',
  'git',
  'cargo',
  'go',
  'docker',
  'make',
  'pip',
  'pip3',
  'uv',
  'poetry',
  'brew',
  'swift',
  'dotnet',
  'gradle',
  'mvn',
  'kubectl',
  'terraform',
  'deno',
  'ansible-playbook'
])

/** Subcommands that themselves take a script or package name, e.g. "npm run build". */
const NESTED_SUBCOMMANDS = new Set(['run', 'exec', 'dlx', 'x'])

const SIMPLE_WORD = /^[A-Za-z0-9_@./:=+-]+$/

/** Split on shell operators. Quotes are not interpreted, which only ever makes the check stricter. */
function splitSegments(command: string): string[] {
  return command
    .split(/&&|\|\||[;|&\n]/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0)
}

/**
 * "2>&1" only merges error output into normal output, and agents append it all
 * the time, so it is removed before the command is judged.
 */
function withoutStderrMerge(command: string): string {
  return command.replace(/\s*2>&1/g, ' ').trim()
}

/** Shell features that make a command impossible to judge by its prefix. */
function hasUnsafeSyntax(command: string): boolean {
  return /[`<>]|\$\(|\$\{/.test(command)
}

/**
 * Commands that stay destructive even when a safe prefix is allowlisted:
 * they always ask. "git push" being allowed must not sneak "git push
 * --force" through, and standalone wrecking balls never match a prefix.
 */
function isDestructive(segment: string): boolean {
  const text = segment.trim()
  if (/^(rm|mv|sudo|chmod|chown|kill|killall|pkill|shutdown|reboot|halt|dd|mkfs|diskutil|shred)\b/.test(text)) return true
  // Git: the subcommands that lose work or rewrite history. --force-with-lease is safe.
  if (
    /\bgit\s+(reset\s+--hard|clean|checkout\s+--|restore|branch\s+-[a-zA-Z]*D|tag\s+-d|stash\s+(drop|clear))/.test(text) ||
    (/\bgit\s+push\b/.test(text) && /--force\b|\s-f(\s|$)/.test(text) && !/--force-with-lease/.test(text))
  )
    return true
  // Package removals and system-level changes.
  if (/^(brew|pip3?|npm|pnpm|yarn|cargo|gem|apt|apt-get|yum|dnf)\s+(uninstall|remove|autoremove)\b/.test(text)) return true
  return false
}

function words(segment: string): string[] {
  return segment.split(/\s+/).filter((word) => word.length > 0)
}

/**
 * The prefix that "Always allow" would store for this command, or null when the
 * command is too complex to allowlist (several commands chained, redirects, ...).
 */
export function derivePrefix(command: string): string | null {
  const trimmed = withoutStderrMerge(command)
  if (!trimmed || hasUnsafeSyntax(trimmed)) return null
  const segments = splitSegments(trimmed).filter((segment) => !isChangeDirectory(segment))
  if (segments.length !== 1) return null
  const parts = words(segments[0])
  if (parts.length === 0 || !SIMPLE_WORD.test(parts[0]) || parts[0].includes('=')) return null
  const prefix = [parts[0]]
  if (SUBCOMMAND_PROGRAMS.has(parts[0]) && parts[1] && SIMPLE_WORD.test(parts[1]) && !parts[1].startsWith('-')) {
    prefix.push(parts[1])
    if (NESTED_SUBCOMMANDS.has(parts[1]) && parts[2] && SIMPLE_WORD.test(parts[2]) && !parts[2].startsWith('-')) {
      prefix.push(parts[2])
    }
  }
  return prefix.join(' ')
}

/** `cd` into a subfolder is harmless on its own; `cd` to anywhere else is treated as a normal command. */
function isChangeDirectory(segment: string): boolean {
  const parts = words(segment)
  if (parts[0] !== 'cd' || parts.length !== 2) return false
  const target = parts[1]
  return SIMPLE_WORD.test(target) && !target.startsWith('/') && !target.split('/').includes('..')
}

function matchesPrefix(segment: string, prefix: string): boolean {
  const normalized = words(segment).join(' ')
  return normalized === prefix || normalized.startsWith(`${prefix} `)
}

/** True when the command may run without asking the user. */
export function isAllowlisted(command: string, allowlist: readonly string[]): boolean {
  const trimmed = withoutStderrMerge(command)
  if (!trimmed || allowlist.length === 0 || hasUnsafeSyntax(trimmed)) return false
  const segments = splitSegments(trimmed).filter((segment) => !isChangeDirectory(segment))
  if (segments.length === 0) return false
  // A destructive segment always asks, whatever the allowlist says.
  if (segments.some(isDestructive)) return false
  return segments.every((segment) => allowlist.some((prefix) => matchesPrefix(segment, prefix)))
}
