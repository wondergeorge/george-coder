import { promises as fs } from 'node:fs'
import { openInTerminal } from '../../terminal'
import { resolveInWorkspace } from '../../workspace'
import {
  ToolError,
  optionalNumberArg,
  optionalStringArg,
  stringArg,
  truncateMiddle,
  type ToolContext,
  type ToolDef,
  type ToolResult
} from './types'

const DEFAULT_TIMEOUT_SECONDS = 120
const MAX_TIMEOUT_SECONDS = 900
const MAX_OUTPUT_FOR_MODEL = 12_000
const MAX_OUTPUT_FOR_UI = 30_000

const REJECTED: ToolResult = {
  content:
    'The user rejected this command, so it did not run. Do not run it again. Continue without it, or ask the user what they want instead.',
  isError: true,
  rejected: true,
  summary: 'rejected'
}

const HANDED_TO_TERMINAL: ToolResult = {
  content:
    'The user chose to run this command themselves in a terminal window. Its output is not visible to you. If you need the result, ask the user what happened.',
  summary: 'opened in Terminal'
}

function tailForUi(output: string): string {
  return output.length > MAX_OUTPUT_FOR_UI ? output.slice(output.length - MAX_OUTPUT_FOR_UI) : output
}

/** Call `fn` at most every `ms`, always delivering the latest value. */
function throttle<T>(fn: (value: T) => void, ms: number): { push(value: T): void; flush(): void } {
  let timer: NodeJS.Timeout | null = null
  let pending: { value: T } | null = null
  const flush = (): void => {
    if (timer) clearTimeout(timer)
    timer = null
    if (pending) {
      const { value } = pending
      pending = null
      fn(value)
    }
  }
  return {
    push(value) {
      pending = { value }
      if (!timer) timer = setTimeout(flush, ms)
    },
    flush
  }
}

async function resolveCwd(context: ToolContext, args: Record<string, unknown>): Promise<string> {
  const cwdArg = optionalStringArg(args, 'cwd') ?? '.'
  const cwd = resolveInWorkspace(context.workspace, cwdArg)
  const stat = await fs.stat(cwd).catch(() => null)
  if (!stat?.isDirectory()) throw new ToolError(`cwd "${cwdArg}" is not a folder in the project.`)
  return cwd
}

function commandArg(args: Record<string, unknown>): string {
  const command = stringArg(args, 'command').trim()
  if (!command) throw new ToolError('The command is empty.')
  return command
}

const runCommand: ToolDef = {
  name: 'run_command',
  kind: 'shell',
  description:
    'Run a shell command that finishes on its own (install, build, test, git) and return its output and exit code. Needs the user\'s approval. Not for servers or watchers, and never end a command with "&": use start_background_command for anything that keeps running.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The bash command to run.' },
      cwd: { type: 'string', description: 'Folder to run in, relative to the project folder. Defaults to the project folder.' },
      timeout_seconds: {
        type: 'integer',
        description: `Stop the command after this many seconds. Defaults to ${DEFAULT_TIMEOUT_SECONDS}, maximum ${MAX_TIMEOUT_SECONDS}.`
      }
    },
    required: ['command']
  },
  async run(args, context) {
    const command = commandArg(args)
    const cwd = await resolveCwd(context, args)
    const timeoutSeconds = Math.min(
      MAX_TIMEOUT_SECONDS,
      Math.max(1, Math.round(optionalNumberArg(args, 'timeout_seconds') ?? DEFAULT_TIMEOUT_SECONDS))
    )

    const decision = await context.requestApproval({ command, cwd, background: false })
    if (decision === 'reject') return REJECTED
    if (decision === 'terminal') {
      await openInTerminal(command, cwd, context.tempDir)
      return HANDED_TO_TERMINAL
    }

    const updates = throttle<string>((output) => context.patchItem({ output: tailForUi(output) }), 100)
    const result = await context.processes.runForeground({
      command,
      cwd,
      timeoutMs: timeoutSeconds * 1000,
      signal: context.signal,
      onOutput: (output) => updates.push(output)
    })
    updates.flush()
    context.patchItem({ output: tailForUi(result.output) })

    const output = truncateMiddle(result.output.trim(), MAX_OUTPUT_FOR_MODEL) || '(no output)'
    if (result.aborted) {
      return { content: `The user stopped the command.\nOutput so far:\n${output}`, isError: true, summary: 'stopped' }
    }
    if (result.timedOut) {
      return {
        content: `The command did not finish within ${timeoutSeconds} seconds and was stopped. If it is a server or a watcher, start it with start_background_command instead.\nOutput so far:\n${output}`,
        isError: true,
        summary: `timed out after ${timeoutSeconds}s`
      }
    }
    if (result.leftovers) {
      return {
        content: `The command left a process running in the background (for example with "&"). That process was stopped, because run_command only runs commands that finish on their own. To keep a server or watcher running, start it with start_background_command, without "&".\nOutput:\n${output}`,
        isError: true,
        summary: 'background process stopped'
      }
    }
    const exit = result.exitCode === null ? `killed by ${result.signal ?? 'a signal'}` : `exit code ${result.exitCode}`
    return {
      content: `${exit === 'exit code 0' ? 'Exit code 0' : `Failed: ${exit}`}\n${output}`,
      isError: result.exitCode !== 0,
      summary: result.exitCode === null ? 'killed' : `exit ${result.exitCode}`
    }
  }
}

const startBackgroundCommand: ToolDef = {
  name: 'start_background_command',
  kind: 'shell',
  description:
    'Start a long-running shell command such as a dev server and return right away with its id and first output. Write the command without a trailing "&". Needs the user\'s approval. Read later output with read_command_output and stop it with stop_command.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The bash command to start.' },
      cwd: { type: 'string', description: 'Folder to run in, relative to the project folder. Defaults to the project folder.' }
    },
    required: ['command']
  },
  async run(args, context) {
    const command = commandArg(args)
    const cwd = await resolveCwd(context, args)

    const decision = await context.requestApproval({ command, cwd, background: true })
    if (decision === 'reject') return REJECTED
    if (decision === 'terminal') {
      await openInTerminal(command, cwd, context.tempDir)
      return HANDED_TO_TERMINAL
    }

    const updates = throttle<string>((output) => context.patchItem({ output: tailForUi(output) }), 150)
    const started = await context.processes.startBackground({
      command,
      cwd,
      onOutput: (output) => updates.push(output),
      onExit: (process) => {
        updates.flush()
        context.patchItem({
          processRunning: false,
          summary: process.exitCode === null ? 'stopped' : `exited with code ${process.exitCode}`
        })
      }
    })
    context.patchItem({ processId: started.id, processRunning: true })

    // Give the command a moment to print its first lines or to fail fast.
    const first = await context.processes.readNew(started.id, 4000, context.signal)
    const output = truncateMiddle((first?.output ?? '').trim(), MAX_OUTPUT_FOR_MODEL) || '(no output yet)'
    const state = first?.process ?? started
    if (!state.running) {
      return {
        content: `The command exited right away with ${state.exitCode === null ? 'a signal' : `exit code ${state.exitCode}`}.\nOutput:\n${output}`,
        isError: state.exitCode !== 0,
        summary: state.exitCode === null ? 'stopped' : `exited with code ${state.exitCode}`
      }
    }
    return {
      content: `Started in the background with id "${started.id}". It is still running.\nOutput so far:\n${output}\nUse read_command_output with this id to see more output, and stop_command when you no longer need it.`,
      summary: `running, id ${started.id}`
    }
  }
}

function knownIds(context: ToolContext): string {
  const ids = context.processes.list().map((process) => `"${process.id}"`)
  return ids.length > 0 ? `Known ids: ${ids.join(', ')}.` : 'No background commands have been started.'
}

const readCommandOutput: ToolDef = {
  name: 'read_command_output',
  kind: 'shell',
  description:
    'Read the output a background command has produced since you last read it, and whether it is still running.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The id returned by start_background_command.' },
      wait_seconds: { type: 'integer', description: 'Wait up to this many seconds for new output. Defaults to 2, maximum 30.' }
    },
    required: ['id']
  },
  async run(args, context) {
    const id = stringArg(args, 'id').trim()
    const waitSeconds = Math.min(30, Math.max(0, optionalNumberArg(args, 'wait_seconds') ?? 2))
    const read = await context.processes.readNew(id, waitSeconds * 1000, context.signal)
    if (!read) throw new ToolError(`There is no background command with id "${id}". ${knownIds(context)}`)
    const status = read.process.running
      ? 'still running'
      : `exited with ${read.process.exitCode === null ? 'a signal' : `code ${read.process.exitCode}`}`
    const output = truncateMiddle(read.output.trim(), MAX_OUTPUT_FOR_MODEL) || '(no new output)'
    return { content: `Status: ${status}\nNew output:\n${output}`, display: output, summary: status }
  }
}

const stopCommand: ToolDef = {
  name: 'stop_command',
  kind: 'shell',
  description: 'Stop a background command started with start_background_command.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The id returned by start_background_command.' }
    },
    required: ['id']
  },
  async run(args, context) {
    const id = stringArg(args, 'id').trim()
    const before = context.processes.stop(id)
    if (!before) throw new ToolError(`There is no background command with id "${id}". ${knownIds(context)}`)
    if (!before.running) return { content: 'The command had already exited.', summary: 'already exited' }
    await context.processes.waitForExit(id, 4000)
    const after = context.processes.get(id)
    if (after?.running) {
      return { content: 'A stop signal was sent, but the command has not exited yet.', isError: true, summary: 'stopping' }
    }
    return { content: 'The command was stopped.', summary: 'stopped' }
  }
}

export const shellTools: ToolDef[] = [runCommand, startBackgroundCommand, readCommandOutput, stopCommand]
