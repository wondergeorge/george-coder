import type { Mode } from '@shared/types'
import type { OllamaTool } from '../ollama'
import { TOOL_KINDS, isKnownTool, toolNamesForMode, type ToolName } from './modes'
import { ALL_TOOLS } from './tools'

export interface RolePlan {
  /** A different model edits files and runs commands. */
  code: boolean
  /** A different model checks the result. */
  check: boolean
}

export function rolePlan(
  settings: { coderModel: string | null; checkerModel: string | null },
  model: string,
  mode: Mode
): RolePlan {
  if (mode === 'plan') return { code: false, check: false }
  return {
    code: Boolean(settings.coderModel) && settings.coderModel !== model,
    check: Boolean(settings.checkerModel) && settings.checkerModel !== model
  }
}

const WRITE_CODE: OllamaTool = {
  type: 'function',
  function: {
    name: 'write_code',
    description:
      'Hand a coding task to the model that writes the code. It edits files and runs commands, then returns a summary. You do not edit files or run commands yourself.',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'What to build or change, in enough detail to do it without guessing.' }
      },
      required: ['task']
    }
  }
}

const CHECK_WORK: OllamaTool = {
  type: 'function',
  function: {
    name: 'check_work',
    description:
      'Ask the checking model whether the result matches what the user asked for. It can read files and reports what is still wrong.',
    parameters: {
      type: 'object',
      properties: {
        notes: { type: 'string', description: 'What was changed and how it was checked.' }
      },
      required: ['notes']
    }
  }
}

function asTools(names: readonly string[]): OllamaTool[] {
  const allowed = new Set(names)
  return ALL_TOOLS.filter((tool) => allowed.has(tool.name)).map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters }
  }))
}

/** Tools for the model that talks to the user, with the two hand-off tools when a job uses another model. */
export function toolsForTurn(mode: Mode, roles: RolePlan): OllamaTool[] {
  const names: ToolName[] = roles.code
    ? toolNamesForMode(mode).filter((name) => TOOL_KINDS[name] === 'read' || TOOL_KINDS[name] === 'look')
    : toolNamesForMode(mode)
  const tools = asTools(names)
  if (roles.code) tools.push(WRITE_CODE)
  if (roles.check) tools.push(CHECK_WORK)
  return tools
}

/** File and command tools for the coding model, or read-only tools for the checking model. */
export function workerTools(kind: 'code' | 'check'): OllamaTool[] {
  if (kind === 'check') return asTools(toolNamesForMode('plan'))
  return asTools(toolNamesForMode('develop').filter((name) => name !== 'screenshot_page'))
}

export function delegationNote(roles: RolePlan): string {
  const lines: string[] = []
  if (roles.code) {
    lines.push('You do not edit files or run commands yourself. Call write_code with the task, then use the summary it returns.')
  }
  if (roles.check) {
    lines.push('Before you tell the user the work is done, call check_work with what changed. If it reports something still wrong, hand that back to be fixed or say so.')
  }
  return lines.length > 0 ? `\n\n${lines.join('\n')}` : ''
}

export function blockedWhileHandedOff(name: string): boolean {
  return isKnownTool(name) && (TOOL_KINDS[name] === 'write' || TOOL_KINDS[name] === 'shell')
}
