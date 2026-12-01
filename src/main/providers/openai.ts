import type { OllamaMessage, OllamaTool, RawToolCall } from '../ollama'
import { asBase64, imageDataUrl } from './models'

export interface OpenAIMessage {
  role: string
  content: unknown
  tool_calls?: unknown
  tool_call_id?: string
}

/** Turn the conversation the agent stores into OpenAI chat messages. */
export function toOpenAIMessages(messages: OllamaMessage[]): OpenAIMessage[] {
  const out: OpenAIMessage[] = []
  let pendingIds: string[] = []
  for (const message of messages) {
    if (message.role === 'assistant' && message.tool_calls?.length) {
      pendingIds = message.tool_calls.map((_, index) => `call_${out.length}_${index}`)
      out.push({
        role: 'assistant',
        content: message.content || null,
        tool_calls: message.tool_calls.map((call, index) => ({
          id: pendingIds[index],
          type: 'function',
          function: {
            name: call.function.name,
            arguments: typeof call.function.arguments === 'string' ? call.function.arguments : JSON.stringify(call.function.arguments ?? {})
          }
        }))
      })
      continue
    }
    if (message.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: pendingIds.shift() ?? `call_${out.length}`, content: message.content })
      continue
    }
    if (message.role === 'user' && message.images?.length) {
      out.push({
        role: 'user',
        content: [
          ...(message.content ? [{ type: 'text', text: message.content }] : []),
          ...message.images.map((image) => ({ type: 'image_url', image_url: { url: imageDataUrl(asBase64(image)) } }))
        ]
      })
      continue
    }
    out.push({ role: message.role, content: message.content })
  }
  return out
}

export function openAIBody(
  model: string,
  messages: OllamaMessage[],
  tools: OllamaTool[] | undefined,
  stream: boolean,
  reasoningEffort?: 'none'
): Record<string, unknown> {
  return {
    model,
    messages: toOpenAIMessages(messages),
    tools: tools && tools.length > 0 ? tools : undefined,
    stream,
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {})
  }
}

/** Some models refuse tool calls unless reasoning is explicitly turned off. */
export function needsReasoningOff(message: string): boolean {
  return /reasoning_effort/i.test(message)
}

/** Read an OpenAI chat stream and collect the text and tool calls. */
export async function readOpenAIStream(
  body: AsyncIterable<Uint8Array> | NodeJS.ReadableStream,
  onDelta?: (delta: { text: string; thinking: string }) => void
): Promise<{ content: string; toolCalls: RawToolCall[]; promptTokens: number; outputTokens: number }> {
  const calls = new Map<number, { name: string; arguments: string }>()
  let content = ''
  let promptTokens = 0
  let outputTokens = 0
  let buffer = ''
  const consume = (line: string): void => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) return
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === '[DONE]') return
    let json: {
      choices?: { delta?: { content?: string; tool_calls?: { index: number; function?: { name?: string; arguments?: string } }[] } }[]
      usage?: { prompt_tokens?: number; completion_tokens?: number }
    }
    try {
      json = JSON.parse(payload)
    } catch {
      return
    }
    const delta = json.choices?.[0]?.delta
    if (delta?.content) {
      content += delta.content
      onDelta?.({ text: delta.content, thinking: '' })
    }
    for (const call of delta?.tool_calls ?? []) {
      const current = calls.get(call.index) ?? { name: '', arguments: '' }
      if (call.function?.name) current.name += call.function.name
      if (call.function?.arguments) current.arguments += call.function.arguments
      calls.set(call.index, current)
    }
    if (json.usage) {
      promptTokens = json.usage.prompt_tokens ?? promptTokens
      outputTokens = json.usage.completion_tokens ?? outputTokens
    }
  }
  for await (const chunk of body as AsyncIterable<Uint8Array>) {
    buffer += Buffer.from(chunk).toString('utf8')
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) consume(line)
  }
  if (buffer.trim()) consume(buffer)
  const toolCalls: RawToolCall[] = [...calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, call]) => call.name)
    .map(([, call]) => {
      let args: unknown = call.arguments
      try {
        args = JSON.parse(call.arguments)
      } catch {
        // Leave the raw string; the loop reports missing arguments.
      }
      return { name: call.name, arguments: args }
    })
  return { content, toolCalls, promptTokens, outputTokens }
}
