import type { OllamaMessage, OllamaTool, RawToolCall } from '../ollama'
import { asBase64, imageDataUrl } from './models'

interface Block {
  type: string
  text?: string
  id?: string
  name?: string
  input?: unknown
  source?: { type: string; media_type: string; data: string }
}

/** Anthropic keeps the system prompt separate and tool results inside a user turn. */
export function toAnthropic(messages: OllamaMessage[]): { system: string; messages: { role: string; content: unknown }[] } {
  const system = messages
    .filter((message) => message.role === 'system')
    .map((message) => message.content)
    .filter(Boolean)
    .join('\n\n')
  const out: { role: string; content: unknown }[] = []
  let pendingIds: string[] = []
  for (const message of messages) {
    if (message.role === 'system') continue
    if (message.role === 'assistant' && message.tool_calls?.length) {
      pendingIds = message.tool_calls.map((_, index) => `toolu_${out.length}_${index}`)
      const blocks: Block[] = []
      if (message.content) blocks.push({ type: 'text', text: message.content })
      message.tool_calls.forEach((call, index) => {
        blocks.push({ type: 'tool_use', id: pendingIds[index], name: call.function.name, input: call.function.arguments ?? {} })
      })
      out.push({ role: 'assistant', content: blocks })
      continue
    }
    if (message.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: pendingIds.shift() ?? `toolu_${out.length}`, content: message.content }
      const previous = out[out.length - 1]
      if (previous?.role === 'user' && Array.isArray(previous.content)) previous.content.push(block)
      else out.push({ role: 'user', content: [block] })
      continue
    }
    if (message.role === 'user' && message.images?.length) {
      const blocks: Block[] = []
      if (message.content) blocks.push({ type: 'text', text: message.content })
      for (const image of message.images) {
        const data = asBase64(image)
        const url = imageDataUrl(data)
        const match = /^data:([^;]+);base64,(.+)$/.exec(url)
        blocks.push({ type: 'image', source: { type: 'base64', media_type: match?.[1] ?? 'image/png', data: match?.[2] ?? data } })
      }
      out.push({ role: 'user', content: blocks })
      continue
    }
    out.push({ role: message.role === 'assistant' ? 'assistant' : 'user', content: message.content })
  }
  return { system, messages: out }
}

export function anthropicTools(tools: OllamaTool[] | undefined): unknown[] | undefined {
  if (!tools || tools.length === 0) return undefined
  return tools.map((tool) => ({
    name: tool.function.name,
    description: tool.function.description,
    input_schema: tool.function.parameters
  }))
}

/** Read an Anthropic event stream. */
export async function readAnthropicStream(
  body: AsyncIterable<Uint8Array>,
  onDelta?: (delta: { text: string; thinking: string }) => void
): Promise<{ content: string; toolCalls: RawToolCall[]; outputTokens: number }> {
  const blocks = new Map<number, { type: string; name: string; json: string }>()
  let content = ''
  let outputTokens = 0
  let buffer = ''
  let event = ''
  const consume = (line: string): void => {
    if (line.startsWith('event:')) {
      event = line.slice(6).trim()
      return
    }
    if (!line.startsWith('data:')) return
    let json: {
      type?: string
      index?: number
      content_block?: { type?: string; name?: string }
      delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string }
      usage?: { output_tokens?: number }
    }
    try {
      json = JSON.parse(line.slice(5).trim())
    } catch {
      return
    }
    const type = json.type || event
    if (type === 'content_block_start' && json.index !== undefined) {
      blocks.set(json.index, { type: json.content_block?.type ?? 'text', name: json.content_block?.name ?? '', json: '' })
    }
    if (type === 'content_block_delta' && json.index !== undefined) {
      const block = blocks.get(json.index)
      if (json.delta?.text) {
        content += json.delta.text
        onDelta?.({ text: json.delta.text, thinking: '' })
      }
      if (block && json.delta?.partial_json) block.json += json.delta.partial_json
    }
    if (json.usage?.output_tokens) outputTokens = json.usage.output_tokens
  }
  for await (const chunk of body) {
    buffer += Buffer.from(chunk).toString('utf8')
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) consume(line)
  }
  if (buffer.trim()) consume(buffer)
  const toolCalls: RawToolCall[] = [...blocks.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, block]) => block.type === 'tool_use' && block.name)
    .map(([, block]) => {
      let args: unknown = {}
      try {
        args = block.json ? JSON.parse(block.json) : {}
      } catch {
        args = block.json
      }
      return { name: block.name, arguments: args }
    })
  return { content, toolCalls, outputTokens }
}
