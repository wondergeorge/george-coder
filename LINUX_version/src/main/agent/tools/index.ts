import type { Mode } from '@shared/types'
import type { OllamaTool } from '../../ollama'
import { toolNamesForMode, type ToolName } from '../modes'
import { codebaseTools } from './codebase'
import { fsTools } from './fs'
import { previewTools } from './preview'
import { searchTools } from './search'
import { shellTools } from './shell'
import type { ToolDef } from './types'
import { webTools } from './web'

export const ALL_TOOLS: ToolDef[] = [...fsTools, ...searchTools, ...codebaseTools, ...webTools, ...shellTools, ...previewTools]

const BY_NAME = new Map<string, ToolDef>(ALL_TOOLS.map((tool) => [tool.name, tool]))

export function getTool(name: string): ToolDef | undefined {
  return BY_NAME.get(name)
}

/** Tool definitions in the shape Ollama expects, limited to what the mode allows. */
export function ollamaToolsForMode(mode: Mode): OllamaTool[] {
  const allowed = new Set<ToolName>(toolNamesForMode(mode))
  return ALL_TOOLS.filter((tool) => allowed.has(tool.name)).map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters }
  }))
}
