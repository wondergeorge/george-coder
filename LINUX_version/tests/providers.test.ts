import { describe, expect, it } from 'vitest'
import { isTransientModelError } from '../src/main/ollama'
import { needsReasoningOff, openAIBody, readOpenAIStream } from '../src/main/providers/openai'
import { capabilitiesFor, describeApiModel, parseModelRef } from '../src/main/providers/models'
import { rolePlan } from '../src/main/agent/roles'

describe('model names', () => {
  it('keeps a local name whole and splits an API name', () => {
    expect(parseModelRef('qwen3.5:latest')).toEqual({ provider: 'ollama', name: 'qwen3.5:latest' })
    expect(parseModelRef('openai/gpt-4.1')).toEqual({ provider: 'openai', name: 'gpt-4.1' })
    expect(parseModelRef('grok/grok-4')).toEqual({ provider: 'grok', name: 'grok-4' })
    expect(parseModelRef('library/coder')).toEqual({ provider: 'ollama', name: 'library/coder' })
  })

  it('leaves out embedding and image models and marks vision from the name', () => {
    expect(capabilitiesFor('text-embedding-3-large')).toBeNull()
    expect(capabilitiesFor('dall-e-3')).toBeNull()
    expect(capabilitiesFor('gpt-4.1')).toContain('vision')
    expect(capabilitiesFor('deepseek-chat')).not.toContain('vision')
    expect(describeApiModel('anthropic', 'claude-sonnet-4-5')?.name).toBe('anthropic/claude-sonnet-4-5')
    expect(describeApiModel('grok', 'grok-2-image')).toBeNull()
    expect(capabilitiesFor('gpt-6-luna')).toContain('tools')
  })
})

describe('roles', () => {
  const settings = { coderModel: 'writer', checkerModel: null }

  it('does nothing when the talking model is the one that writes the code', () => {
    expect(rolePlan({ coderModel: 'coder', checkerModel: 'coder' }, 'coder', 'develop')).toEqual({ code: false, check: false })
    expect(rolePlan(settings, 'coder', 'plan')).toEqual({ code: false, check: false })
  })

  it('hands coding off only when that job uses a different model', () => {
    expect(rolePlan(settings, 'coder', 'develop')).toEqual({ code: true, check: false })
  })
})

describe('dropped model connections', () => {
  it('retries a cut-off stream and an empty body, and keeps a real model failure', () => {
    expect(isTransientModelError(new Error('Did not receive done or success response in stream.'))).toBe(true)
    expect(isTransientModelError(new Error('The provider returned an empty response.'))).toBe(true)
    expect(isTransientModelError(new Error('The connection to Ollama was lost before the model finished.'))).toBe(true)
    expect(isTransientModelError(new Error('Response object has been garbage collected'))).toBe(true)
    expect(isTransientModelError(new Error('model runner crashed'))).toBe(false)
    expect(isTransientModelError(new Error('invalid api key'))).toBe(false)
  })
})

describe('OpenAI tool calls', () => {
  it('turns reasoning off when a model refuses tools otherwise', () => {
    expect(needsReasoningOff("Function tools with reasoning_effort are not supported for gpt-6-luna in /v1/chat/completions.")).toBe(true)
    const body = openAIBody('gpt-6-luna', [{ role: 'user', content: 'hi' }], [{ type: 'function', function: { name: 'read_file', description: '', parameters: { type: 'object', properties: {} } } }], true, 'none')
    expect(body.reasoning_effort).toBe('none')
    expect(openAIBody('gpt-4.1', [{ role: 'user', content: 'hi' }], undefined, true).reasoning_effort).toBeUndefined()
  })
})

describe('OpenAI stream', () => {
  it('joins the text and the tool call as they arrive', async () => {
    const lines = [
      'data: {"choices":[{"delta":{"content":"Hi"}}]}',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"write_file","arguments":"{\\"path\\":\\"a.txt\\"}"}}]}}]}',
      'data: [DONE]'
    ]
    async function* body() {
      yield Buffer.from(lines.join('\n'))
    }
    const parsed = await readOpenAIStream(body())
    expect(parsed.content).toBe('Hi')
    expect(parsed.toolCalls).toEqual([{ name: 'write_file', arguments: { path: 'a.txt' } }])
  })
})
