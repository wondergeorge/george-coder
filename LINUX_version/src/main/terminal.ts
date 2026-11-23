import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** The script handed to a terminal: run the command in the right folder, then leave a shell open. */
export function buildTerminalScript(command: string, cwd: string): string {
  return ['#!/bin/bash', `cd ${shellQuote(cwd)} || exit 1`, 'clear', command, 'echo', 'exec "${SHELL:-/bin/bash}" -l', ''].join('\n')
}

/** Desktop terminals, in the order they are tried. Each one is given the script to run. */
const TERMINALS: { command: string; args: (script: string) => string[] }[] = [
  { command: 'gnome-terminal', args: (script) => ['--', 'bash', script] },
  { command: 'konsole', args: (script) => ['-e', 'bash', script] },
  { command: 'xfce4-terminal', args: (script) => ['-e', `bash ${shellQuote(script)}`] },
  { command: 'kitty', args: (script) => ['bash', script] },
  { command: 'alacritty', args: (script) => ['-e', 'bash', script] },
  { command: 'foot', args: (script) => ['bash', script] },
  { command: 'x-terminal-emulator', args: (script) => ['-e', 'bash', script] },
  { command: 'xterm', args: (script) => ['-e', 'bash', script] }
]

/** The first of `commands` that exists on PATH. */
export function findOnPath(commands: string[], pathValue = process.env.PATH ?? ''): string | null {
  const dirs = pathValue.split(':').filter(Boolean)
  for (const command of commands) {
    for (const dir of dirs) {
      const candidate = path.join(dir, command)
      if (existsSync(candidate)) return command
    }
  }
  return null
}

/**
 * Run a command in the desktop's terminal and leave the window open.
 * The agent does not see that window's output.
 */
export async function openInTerminal(command: string, cwd: string, tempDir: string): Promise<void> {
  const name = findOnPath(TERMINALS.map((terminal) => terminal.command))
  const terminal = TERMINALS.find((candidate) => candidate.command === name)
  if (!terminal) {
    throw new Error('No terminal app found. Install one, for example gnome-terminal, konsole, kitty or xterm.')
  }
  await fs.mkdir(tempDir, { recursive: true })
  const file = path.join(tempDir, `run-${randomUUID().slice(0, 8)}.sh`)
  await fs.writeFile(file, buildTerminalScript(command, cwd), { mode: 0o700 })
  await new Promise<void>((resolve, reject) => {
    execFile(terminal.command, terminal.args(file), (error) => (error ? reject(error) : resolve()))
  })
}

/** Remove scripts left over from earlier sessions. */
export async function cleanTerminalScripts(tempDir: string): Promise<void> {
  try {
    const names = await fs.readdir(tempDir)
    await Promise.all(names.filter((name) => name.endsWith('.sh')).map((name) => fs.rm(path.join(tempDir, name), { force: true })))
  } catch {
    // Nothing to clean.
  }
}
