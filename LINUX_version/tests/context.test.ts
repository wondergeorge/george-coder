import { describe, expect, it } from 'vitest'
import {
  IMAGE_TOKENS,
  SUMMARY_SYSTEM_PROMPT,
  estimateRenderedTokens,
  findSummaryCut,
  renderMessages,
  shortenOldToolResults,
  summaryMessage,
  transcriptForSummary
} from '../src/main/agent/context'
import type { ModelMessage } from '../src/main/chatTypes'

const user = (content: string, turnId = 't1', imageIds?: string[]): ModelMessage => ({ role: 'user', content, turnId, imageIds })
const assistantCall = (name: string, turnId = 't1'): ModelMessage => ({
  role: 'assistant',
  content: '',
  thinking: 'pondering',
  toolCalls: [{ name, arguments: { path: 'a.ts' } }],
  turnId
})
const tool = (content: string, turnId = 't1'): ModelMessage => ({ role: 'tool', toolName: 'read_file', content, turnId })

describe('rendering messages for the model', () => {
  it('passes images to a vision model and a placeholder to other models', () => {
    const messages = [user('look', 't1', ['a.png'])]
    expect(renderMessages(messages, { vision: true, currentTurnId: 't1' })[0].imageIds).toEqual(['a.png'])
    const blind = renderMessages(messages, { vision: false, currentTurnId: 't1' })[0]
    expect(blind.imageIds).toBeUndefined()
    expect(blind.content).toContain('An image was attached here, but the current model cannot read images.')
  })

  it('keeps only the most recent images, even for a vision model', () => {
    const messages = [1, 2, 3, 4, 5].map((n) => user(`shot ${n}`, 't1', [`${n}.png`, `${n}b.png`]))
    const rendered = renderMessages(messages, { vision: true, currentTurnId: 't1' })
    expect(rendered.map((message) => !!message.imageIds)).toEqual([false, false, true, true, true])
    expect(rendered[0].content).toContain('2 images were attached here earlier')
  })

  it('passes thinking back only for the turn in progress', () => {
    const messages = [assistantCall('read_file', 'old'), tool('x', 'old'), assistantCall('read_file', 'now'), tool('y', 'now')]
    const rendered = renderMessages(messages, { vision: false, currentTurnId: 'now' })
    expect(rendered[0].thinking).toBeUndefined()
    expect(rendered[2].thinking).toBe('pondering')
    expect(rendered[2].toolCalls?.[0].name).toBe('read_file')
    expect(rendered[3].toolName).toBe('read_file')
  })

  it('does not modify the stored messages', () => {
    const messages = [user('look', 't1', ['a.png'])]
    renderMessages(messages, { vision: false, currentTurnId: 't1' })
    expect(messages[0].content).toBe('look')
  })

  it('counts images when estimating tokens', () => {
    const withImage = renderMessages([user('x', 't1', ['a.png'])], { vision: true, currentTurnId: 't1' })
    const without = renderMessages([user('x')], { vision: true, currentTurnId: 't1' })
    expect(estimateRenderedTokens(withImage) - estimateRenderedTokens(without)).toBe(IMAGE_TOKENS)
  })
})

describe('making room in the context', () => {
  it('shortens old tool results but leaves recent ones and other messages alone', () => {
    const long = 'x'.repeat(5000)
    const messages = [user(long), assistantCall('read_file'), tool(long), assistantCall('read_file'), tool(long)]
    const result = shortenOldToolResults(messages, 2)
    expect(result.changed).toBe(true)
    expect(result.messages[0].content).toHaveLength(5000)
    expect(result.messages[2].content.length).toBeLessThan(600)
    expect(result.messages[2].content).toContain('removed to save context')
    expect(result.messages[4].content).toHaveLength(5000)
    expect(messages[2].content).toHaveLength(5000)
  })

  it('reports no change when nothing is long enough to shorten', () => {
    expect(shortenOldToolResults([user('a'), assistantCall('read_file'), tool('short')], 0).changed).toBe(false)
  })

  it('never cuts between a tool call and its results', () => {
    const big = 'y'.repeat(3000)
    const messages: ModelMessage[] = []
    for (let i = 0; i < 8; i++) messages.push(assistantCall('read_file'), tool(big), tool(big))
    const options = { vision: false, currentTurnId: 't1' }
    for (const keep of [200, 1000, 2500, 5000, 12000]) {
      const cut = findSummaryCut(messages, options, keep)
      expect(cut).toBeGreaterThan(0)
      expect(cut).toBeLessThan(messages.length)
      expect(messages[cut].role).not.toBe('tool')
    }
  })

  it('has nothing to summarise in a conversation of one message', () => {
    expect(findSummaryCut([user('hello')], { vision: false, currentTurnId: 't1' }, 10)).toBe(0)
  })

  it('writes a bounded transcript that names users, the agent and tool results', () => {
    const messages = [user('build a page'), assistantCall('write_file'), tool('Created index.html (10 lines).')]
    const transcript = transcriptForSummary(messages, 10_000)
    expect(transcript).toContain('USER: build a page')
    expect(transcript).toContain('[called write_file')
    expect(transcript).toContain('RESULT OF read_file: Created index.html')
    const huge = transcriptForSummary([user('z'.repeat(50_000)), tool('w'.repeat(50_000))], 2000)
    expect(huge.length).toBeLessThan(2200)
  })
})

describe('checkpoint summaries', () => {
  it('the summary prompt requires task, done, remaining, plan and the summary count', () => {
    for (const part of ['TASK:', 'DONE:', 'REMAINING:', 'PLAN:', 'SUMMARIES:']) {
      expect(SUMMARY_SYSTEM_PROMPT).toContain(part)
    }
    expect(SUMMARY_SYSTEM_PROMPT).toContain('verbatim')
    expect(SUMMARY_SYSTEM_PROMPT).toContain('Do not add advice or anything that did not happen.')
  })

  it('the stored summary carries the summarisation count forward', () => {
    const message = summaryMessage('  task and state  ', 't1', 3)
    expect(message.role).toBe('user')
    expect(message.synthetic).toBe('summary')
    expect(message.turnId).toBe('t1')
    expect(message.content).toContain('summary number 3')
    expect(message.content).toContain('task and state')
  })
})
