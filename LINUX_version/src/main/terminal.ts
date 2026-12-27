import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** The script handed to Terminal: run the command in the right folder, then leave a shell open. */
export function buildTerminalScript(command: string, cwd: string): string {
  return [
    '#!/bin/zsh',
    `cd ${shellQuote(cwd)} || exit 1`,
    'clear',
    command,
    'echo',
    'exec "${SHELL:-/bin/zsh}" -l',
    ''
  ].join('\n')
}

/**
 * Run a command in the Mac Terminal app. Uses a `.command` file opened with
 * Terminal, which needs no Automation permission (unlike AppleScript).
 */
export async function openInTerminal(command: string, cwd: string, tempDir: string): Promise<void> {
  await fs.mkdir(tempDir, { recursive: true })
  const file = path.join(tempDir, `run-${randomUUID().slice(0, 8)}.command`)
  await fs.writeFile(file, buildTerminalScript(command, cwd), { mode: 0o700 })
  await new Promise<void>((resolve, reject) => {
    execFile('/usr/bin/open', ['-a', 'Terminal', file], (error) => (error ? reject(error) : resolve()))
  })
}

/** Remove scripts left over from earlier sessions. */
export async function cleanTerminalScripts(tempDir: string): Promise<void> {
  try {
    const names = await fs.readdir(tempDir)
    await Promise.all(
      names.filter((name) => name.endsWith('.command')).map((name) => fs.rm(path.join(tempDir, name), { force: true }))
    )
  } catch {
    // Nothing to clean.
  }
}
