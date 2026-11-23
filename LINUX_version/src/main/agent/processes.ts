import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ANSI_PATTERN =
  /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-ntqry=><~]))/g

const MAX_BUFFER_CHARS = 400_000

/**
 * Collects process output as plain text: colour codes are removed and a
 * carriage return overwrites the current line, as a terminal would show it,
 * so progress bars do not flood the transcript.
 */
export class OutputBuffer {
  private text = ''
  /** Number of characters dropped from the front because the buffer was full. */
  private dropped = 0

  push(chunk: string): void {
    const clean = chunk.replace(ANSI_PATTERN, '').replace(/\r\n/g, '\n')
    for (const piece of clean.split(/(\r)/)) {
      if (piece === '\r') {
        const lineStart = this.text.lastIndexOf('\n') + 1
        this.text = this.text.slice(0, lineStart)
      } else {
        this.text += piece
      }
    }
    if (this.text.length > MAX_BUFFER_CHARS) {
      const excess = this.text.length - MAX_BUFFER_CHARS
      this.text = this.text.slice(excess)
      this.dropped += excess
    }
  }

  get value(): string {
    return this.text
  }

  /** Total characters ever produced, including dropped ones; used as a read cursor. */
  get length(): number {
    return this.dropped + this.text.length
  }

  /** Text produced after absolute position `cursor`. */
  since(cursor: number): string {
    return this.text.slice(Math.max(0, cursor - this.dropped))
  }
}

/** How long output may keep arriving after a command's shell has exited. */
const DRAIN_MS = 300
/** How long a command gets to exit after it was told to stop, before it is reported as stopped anyway. */
const KILL_WAIT_MS = 3000

export interface ForegroundResult {
  output: string
  exitCode: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  aborted: boolean
  /** The command left processes running behind it (started with "&"); they were stopped. */
  leftovers: boolean
}

export interface BackgroundProcess {
  id: string
  command: string
  cwd: string
  running: boolean
  exitCode: number | null
  startedAt: number
}

interface ManagedProcess extends BackgroundProcess {
  child: ChildProcess
  buffer: OutputBuffer
  readCursor: number
  waiters: Set<() => void>
}

/**
 * Whether anything the command started is still running. Every command is the
 * leader of its own process group, and the group outlives the shell when the
 * command put something in the background with "&".
 */
function groupAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return
  try {
    process.kill(-child.pid, signal)
  } catch {
    try {
      child.kill(signal)
    } catch {
      // Already gone.
    }
  }
}

/**
 * Stop a command and everything it started. The shell having exited is not
 * enough to skip this: its background jobs may still be running.
 */
function killTree(child: ChildProcess): void {
  if (!groupAlive(child.pid)) return
  signalGroup(child, 'SIGTERM')
  setTimeout(() => {
    if (groupAlive(child.pid)) signalGroup(child, 'SIGKILL')
  }, 2000).unref()
}

/** The shell the agent runs commands in. bash is the usual one on Linux; sh is the fallback. */
export function agentShell(): string {
  if (existsSync('/bin/bash')) return '/bin/bash'
  return process.env.SHELL || '/bin/sh'
}

/** Runs the agent's shell commands: foreground ones that are awaited and background ones that keep running. */
export class ProcessManager {
  private background = new Map<string, ManagedProcess>()
  private foreground = new Set<ChildProcess>()

  constructor(private readonly resolveEnv: () => Promise<NodeJS.ProcessEnv>) {}

  private async spawnShell(command: string, cwd: string): Promise<ChildProcess> {
    const env = await this.resolveEnv()
    return spawn(agentShell(), ['-c', command], {
      cwd,
      env: {
        ...env,
        // Keep output plain and make tools that would page or prompt behave non-interactively.
        TERM: 'dumb',
        NO_COLOR: '1',
        FORCE_COLOR: '0',
        PAGER: 'cat',
        GIT_PAGER: 'cat',
        GIT_TERMINAL_PROMPT: '0'
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true
    })
  }

  async runForeground(options: {
    command: string
    cwd: string
    timeoutMs: number
    signal: AbortSignal
    onOutput?: (output: string) => void
  }): Promise<ForegroundResult> {
    const child = await this.spawnShell(options.command, options.cwd)
    this.foreground.add(child)
    const buffer = new OutputBuffer()
    let timedOut = false
    let aborted = false
    let leftovers = false

    const onData = (data: Buffer): void => {
      buffer.push(data.toString('utf8'))
      options.onOutput?.(buffer.value)
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)

    return await new Promise<ForegroundResult>((resolve) => {
      let settled = false
      let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null
      const timers = new Set<NodeJS.Timeout>()
      const later = (fn: () => void, ms: number): void => {
        timers.add(setTimeout(fn, ms))
      }

      const finish = (): void => {
        if (settled) return
        settled = true
        for (const timer of timers) clearTimeout(timer)
        options.signal.removeEventListener('abort', onAbort)
        this.foreground.delete(child)
        // Whatever still holds the output pipes must not keep them, or this app, busy.
        child.stdout?.destroy()
        child.stderr?.destroy()
        resolve({ output: buffer.value, exitCode: exit?.code ?? null, signal: exit?.signal ?? null, timedOut, aborted, leftovers })
      }

      /** Stop the command, and report it as stopped even if something refuses to die. */
      const stop = (): void => {
        killTree(child)
        later(finish, KILL_WAIT_MS)
      }
      const onAbort = (): void => {
        aborted = true
        stop()
      }

      child.on('error', (error) => {
        buffer.push(`\n${error.message}\n`)
        finish()
      })
      // "close" comes once the shell has exited and nothing holds its output pipes any more.
      child.on('close', (code, signal) => {
        exit ??= { code, signal }
        finish()
      })
      // "exit" comes when the shell itself is done. A job it left running with "&"
      // keeps the pipes open, so "close" would never come: such a job is stopped,
      // because nothing would keep track of it afterwards.
      child.on('exit', (code, signal) => {
        exit = { code, signal }
        later(() => {
          if (settled) return
          if (groupAlive(child.pid)) {
            leftovers = true
            stop()
          } else {
            finish()
          }
        }, DRAIN_MS)
      })

      if (options.signal.aborted) onAbort()
      else options.signal.addEventListener('abort', onAbort, { once: true })
      later(() => {
        timedOut = true
        stop()
      }, options.timeoutMs)
    })
  }

  async startBackground(options: {
    command: string
    cwd: string
    onOutput?: (output: string) => void
    onExit?: (process: BackgroundProcess) => void
  }): Promise<BackgroundProcess> {
    const child = await this.spawnShell(options.command, options.cwd)
    const managed: ManagedProcess = {
      id: randomUUID().slice(0, 8),
      command: options.command,
      cwd: options.cwd,
      running: true,
      exitCode: null,
      startedAt: Date.now(),
      child,
      buffer: new OutputBuffer(),
      readCursor: 0,
      waiters: new Set()
    }
    const wake = (): void => {
      for (const waiter of managed.waiters) waiter()
    }
    const onData = (data: Buffer): void => {
      managed.buffer.push(data.toString('utf8'))
      options.onOutput?.(managed.buffer.value)
      wake()
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    const onExit = (code: number | null): void => {
      if (!managed.running) return
      managed.running = false
      managed.exitCode = code
      wake()
      options.onExit?.(this.describe(managed))
    }
    child.on('error', (error) => {
      managed.buffer.push(`\n${error.message}\n`)
      onExit(null)
    })
    child.on('close', (code) => onExit(code))
    this.background.set(managed.id, managed)
    return this.describe(managed)
  }

  private describe(managed: ManagedProcess): BackgroundProcess {
    return {
      id: managed.id,
      command: managed.command,
      cwd: managed.cwd,
      running: managed.running,
      exitCode: managed.exitCode,
      startedAt: managed.startedAt
    }
  }

  get(id: string): BackgroundProcess | null {
    const managed = this.background.get(id)
    return managed ? this.describe(managed) : null
  }

  list(): BackgroundProcess[] {
    return [...this.background.values()].map((managed) => this.describe(managed))
  }

  /**
   * Return output produced since the previous read. Waits up to `waitMs` for
   * new output (or for the process to exit) when there is none yet.
   */
  async readNew(id: string, waitMs: number, signal?: AbortSignal): Promise<{ output: string; process: BackgroundProcess } | null> {
    const managed = this.background.get(id)
    if (!managed) return null
    if (managed.running && managed.buffer.length === managed.readCursor && waitMs > 0 && !signal?.aborted) {
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer)
          managed.waiters.delete(done)
          signal?.removeEventListener('abort', done)
          resolve()
        }
        const timer = setTimeout(done, waitMs)
        managed.waiters.add(done)
        signal?.addEventListener('abort', done, { once: true })
      })
      // Give a burst of output a moment to arrive in full.
      if (managed.running) await new Promise((resolve) => setTimeout(resolve, 150))
    }
    const output = managed.buffer.since(managed.readCursor)
    managed.readCursor = managed.buffer.length
    return { output, process: this.describe(managed) }
  }

  stop(id: string): BackgroundProcess | null {
    const managed = this.background.get(id)
    if (!managed) return null
    if (managed.running) killTree(managed.child)
    return this.describe(managed)
  }

  /** Wait until a background process has exited, at most `timeoutMs`. */
  async waitForExit(id: string, timeoutMs: number): Promise<void> {
    const managed = this.background.get(id)
    if (!managed || !managed.running) return
    const deadline = Date.now() + timeoutMs
    await new Promise<void>((resolve) => {
      const check = (): void => {
        if (managed.running && Date.now() < deadline) return
        clearTimeout(timer)
        managed.waiters.delete(check)
        resolve()
      }
      const timer = setTimeout(check, timeoutMs)
      managed.waiters.add(check)
    })
  }

  killAll(): void {
    for (const managed of this.background.values()) {
      if (managed.running) killTree(managed.child)
    }
    for (const child of this.foreground) killTree(child)
  }

  /**
   * Stop every command and wait until they are gone, forcing the ones that
   * ignore the request. Used when the app quits, so nothing is left behind.
   */
  async shutdown(waitMs = 1500): Promise<void> {
    const children = [...[...this.background.values()].filter((managed) => managed.running).map((managed) => managed.child), ...this.foreground]
    const alive = (): ChildProcess[] => children.filter((child) => groupAlive(child.pid))
    for (const child of alive()) signalGroup(child, 'SIGTERM')
    const deadline = Date.now() + waitMs
    while (alive().length > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50))
    for (const child of alive()) signalGroup(child, 'SIGKILL')
  }
}

/**
 * The environment of the user's login shell. Apps started from a menu get a
 * minimal PATH without nvm, cargo and friends, so commands like `pnpm`
 * would not be found without this.
 */
export function createShellEnvResolver(): () => Promise<NodeJS.ProcessEnv> {
  let cached: Promise<NodeJS.ProcessEnv> | null = null
  const fallback = (): NodeJS.ProcessEnv => {
    const extra = ['/usr/local/bin', path.join(os.homedir(), '.local/bin'), '/usr/bin']
    const current = (process.env.PATH ?? '').split(':').filter(Boolean)
    const merged = [...current, ...extra.filter((dir) => !current.includes(dir))]
    return { ...process.env, PATH: merged.join(':') }
  }
  const resolve = (): Promise<NodeJS.ProcessEnv> =>
    new Promise((done) => {
      const shell = process.env.SHELL || agentShell()
      const marker = `__ENV_${randomUUID()}__`
      let output = ''
      let settled = false
      const finish = (env: NodeJS.ProcessEnv): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        done(env)
      }
      const child = spawn(shell, ['-ilc', `printf '%s' '${marker}'; /usr/bin/env -0; printf '%s' '${marker}'`], {
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: true
      })
      const timer = setTimeout(() => {
        killTree(child)
        finish(fallback())
      }, 8000)
      child.stdout?.on('data', (data: Buffer) => {
        output += data.toString('utf8')
      })
      child.on('error', () => finish(fallback()))
      child.on('close', () => {
        const parts = output.split(marker)
        if (parts.length < 3) return finish(fallback())
        const env: NodeJS.ProcessEnv = {}
        for (const entry of parts[1].split('\0')) {
          const index = entry.indexOf('=')
          if (index > 0) env[entry.slice(0, index)] = entry.slice(index + 1)
        }
        finish(env.PATH ? env : fallback())
      })
    })
  return () => {
    cached ??= resolve()
    return cached
  }
}
