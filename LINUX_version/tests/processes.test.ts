import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { OutputBuffer, ProcessManager } from '../src/main/agent/processes'
import { tempDir } from './helpers'

const manager = new ProcessManager(async () => process.env)
const { dir: cwd, cleanup } = tempDir('lc-proc-')
afterAll(cleanup)

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitUntil(condition: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return condition()
}

function run(command: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}) {
  return manager.runForeground({
    command,
    cwd,
    timeoutMs: options.timeoutMs ?? 10_000,
    signal: options.signal ?? new AbortController().signal
  })
}

afterEach(async () => {
  await manager.shutdown(500)
})

describe('OutputBuffer', () => {
  it('removes colour codes and lets a carriage return overwrite the line', () => {
    const buffer = new OutputBuffer()
    buffer.push('\u001B[32mok\u001B[0m\n10%\r50%\r100%\n')
    expect(buffer.value).toBe('ok\n100%\n')
  })

  it('returns only what was produced after a cursor', () => {
    const buffer = new OutputBuffer()
    buffer.push('first\n')
    const cursor = buffer.length
    buffer.push('second\n')
    expect(buffer.since(cursor)).toBe('second\n')
  })
})

describe('runForeground', () => {
  it('returns output and exit code', async () => {
    const result = await run('echo out; echo err >&2; exit 3')
    expect(result.exitCode).toBe(3)
    expect(result.output).toContain('out')
    expect(result.output).toContain('err')
    expect(result.timedOut || result.aborted || result.leftovers).toBe(false)
  })

  it('runs in the given folder', async () => {
    const result = await run('pwd')
    expect(result.output.trim().endsWith(cwd.split('/').pop()!)).toBe(true)
  })

  it('stops a command that runs past its time limit', async () => {
    const started = Date.now()
    const result = await run('echo started; sleep 30', { timeoutMs: 300 })
    expect(result.timedOut).toBe(true)
    expect(result.output).toContain('started')
    expect(Date.now() - started).toBeLessThan(5000)
  })

  it('stops when the user stops the turn', async () => {
    const abort = new AbortController()
    setTimeout(() => abort.abort(), 200)
    const started = Date.now()
    const result = await run('sleep 30', { signal: abort.signal })
    expect(result.aborted).toBe(true)
    expect(Date.now() - started).toBeLessThan(5000)
  })

  it('finishes and stops what a command left running with "&"', async () => {
    const started = Date.now()
    const result = await run('sleep 30 & echo "pid=$!"')
    expect(Date.now() - started).toBeLessThan(5000)
    expect(result.leftovers).toBe(true)
    expect(result.timedOut).toBe(false)
    const pid = Number(/pid=(\d+)/.exec(result.output)?.[1])
    expect(pid).toBeGreaterThan(0)
    expect(await waitUntil(() => !isRunning(pid))).toBe(true)
  })

  it('stops a backgrounded job too when the time limit is reached', async () => {
    const result = await run('sleep 30 & echo "pid=$!"; sleep 30', { timeoutMs: 300 })
    expect(result.timedOut).toBe(true)
    const pid = Number(/pid=(\d+)/.exec(result.output)?.[1])
    expect(await waitUntil(() => !isRunning(pid))).toBe(true)
  })

  it('does not report leftovers for a job the command waited for', async () => {
    const result = await run('sleep 0.2 & wait; echo done')
    expect(result.leftovers).toBe(false)
    expect(result.exitCode).toBe(0)
    expect(result.output).toContain('done')
  })
})

describe('background commands', () => {
  it('streams output, reports the exit, and reads only new output', async () => {
    const started = await manager.startBackground({ command: 'echo one; sleep 0.3; echo two', cwd })
    const first = await manager.readNew(started.id, 2000)
    expect(first?.output).toContain('one')
    await manager.waitForExit(started.id, 5000)
    const second = await manager.readNew(started.id, 0)
    expect(second?.output).toContain('two')
    expect(second?.output).not.toContain('one')
    expect(second?.process.running).toBe(false)
    expect(second?.process.exitCode).toBe(0)
  })

  it('can be stopped', async () => {
    const started = await manager.startBackground({ command: 'echo "pid=$$"; exec sleep 30', cwd })
    const first = await manager.readNew(started.id, 2000)
    const pid = Number(/pid=(\d+)/.exec(first?.output ?? '')?.[1])
    expect(isRunning(pid)).toBe(true)
    manager.stop(started.id)
    await manager.waitForExit(started.id, 5000)
    expect(manager.get(started.id)?.running).toBe(false)
    expect(isRunning(pid)).toBe(false)
  })

  it('keeps tracking, and can stop, a server started with a trailing "&"', async () => {
    const started = await manager.startBackground({ command: 'sleep 30 & echo "pid=$!"', cwd })
    const first = await manager.readNew(started.id, 2000)
    const pid = Number(/pid=(\d+)/.exec(first?.output ?? '')?.[1])
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(manager.get(started.id)?.running).toBe(true)
    manager.stop(started.id)
    await manager.waitForExit(started.id, 5000)
    expect(manager.get(started.id)?.running).toBe(false)
    expect(await waitUntil(() => !isRunning(pid))).toBe(true)
  })

  it('stops everything when the app shuts down, even a command that ignores the request', async () => {
    const polite = await manager.startBackground({ command: 'echo "pid=$$"; exec sleep 30', cwd })
    const stubborn = await manager.startBackground({ command: 'trap "" TERM; echo "pid=$$"; sleep 30 & wait', cwd })
    const pids = [] as number[]
    for (const started of [polite, stubborn]) {
      const read = await manager.readNew(started.id, 2000)
      pids.push(Number(/pid=(\d+)/.exec(read?.output ?? '')?.[1]))
    }
    expect(pids.every(isRunning)).toBe(true)
    await manager.shutdown(400)
    expect(await waitUntil(() => !pids.some(isRunning))).toBe(true)
  })
})
