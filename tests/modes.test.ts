import { describe, expect, it } from 'vitest'
import { ALL_TOOL_NAMES, TOOL_KINDS, buildSystemPrompt, isKnownTool, isToolAllowed, toolNamesForMode } from '../src/main/agent/modes'
import { ALL_TOOLS, getTool, ollamaToolsForMode } from '../src/main/agent/tools'

describe('mode tool filtering', () => {
  it('offers only read tools in Plan mode', () => {
    expect(toolNamesForMode('plan').sort()).toEqual(['fetch_url', 'glob', 'list_dir', 'read_file', 'search', 'search_codebase', 'web_search'])
    for (const name of toolNamesForMode('plan')) expect(TOOL_KINDS[name]).toBe('read')
  })

  it('offers every tool in Develop and Debug mode', () => {
    expect(toolNamesForMode('develop').sort()).toEqual([...ALL_TOOL_NAMES].sort())
    expect(toolNamesForMode('debug').sort()).toEqual([...ALL_TOOL_NAMES].sort())
  })

  it('refuses write, shell and screenshot tools in Plan mode even when the model calls them anyway', () => {
    for (const name of ['write_file', 'edit_file', 'delete_file', 'run_command', 'start_background_command', 'stop_command', 'screenshot_page']) {
      expect(isToolAllowed('plan', name)).toBe(false)
      expect(isToolAllowed('develop', name)).toBe(true)
      expect(isToolAllowed('debug', name)).toBe(true)
    }
    expect(isToolAllowed('plan', 'read_file')).toBe(true)
  })

  it('does not treat unknown or inherited names as tools', () => {
    expect(isKnownTool('rm_rf')).toBe(false)
    expect(isKnownTool('toString')).toBe(false)
    expect(isKnownTool('constructor')).toBe(false)
    expect(isToolAllowed('develop', 'toString')).toBe(false)
    expect(isToolAllowed('develop', '')).toBe(false)
  })

  it('has an implementation for every declared tool, with a matching kind', () => {
    expect(ALL_TOOLS.map((tool) => tool.name).sort()).toEqual([...ALL_TOOL_NAMES].sort())
    for (const tool of ALL_TOOLS) {
      expect(tool.kind).toBe(TOOL_KINDS[tool.name])
      expect(getTool(tool.name)).toBe(tool)
      for (const required of tool.parameters.required) {
        expect(Object.keys(tool.parameters.properties)).toContain(required)
      }
    }
  })

  it('sends the model only the tools of the mode', () => {
    const planTools = ollamaToolsForMode('plan').map((tool) => tool.function.name)
    expect(planTools.sort()).toEqual(['fetch_url', 'glob', 'list_dir', 'read_file', 'search', 'search_codebase', 'web_search'])
    expect(ollamaToolsForMode('develop')).toHaveLength(ALL_TOOL_NAMES.length)
    for (const tool of ollamaToolsForMode('debug')) {
      expect(tool.type).toBe('function')
      expect(tool.function.description).toBeTruthy()
    }
  })

  it('builds a prompt that names the mode and the project, without leftover placeholders', () => {
    const input = { workspace: '/tmp/proj $1', topLevel: 'src/\nREADME.md', date: 'Sat Nov 21 2026' }
    for (const mode of ['plan', 'develop', 'debug'] as const) {
      const prompt = buildSystemPrompt({ ...input, mode })
      expect(prompt).toContain('/tmp/proj $1')
      expect(prompt).toContain('README.md')
      expect(prompt).not.toMatch(/\{(workspace|date|listing)\}/)
    }
    expect(buildSystemPrompt({ ...input, mode: 'plan' })).toContain('Mode: Plan')
    expect(buildSystemPrompt({ ...input, mode: 'plan' })).not.toContain('run_command is for')
    // The read tools are explained in every mode, Plan included.
    for (const mode of ['plan', 'develop', 'debug'] as const) {
      expect(buildSystemPrompt({ ...input, mode })).toContain('search_codebase')
      expect(buildSystemPrompt({ ...input, mode })).toContain('fetch_url')
    }
    expect(buildSystemPrompt({ ...input, mode: 'develop' })).toContain('screenshot_page')
    expect(buildSystemPrompt({ ...input, mode: 'debug' })).toContain('hypotheses')
  })
})
