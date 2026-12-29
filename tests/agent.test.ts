import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Agent, MAX_EMPTY_REPLIES, stoppable } from '../src/main/agent/loop'
import { ProcessManager } from '../src/main/agent/processes'
import { ChatManager, type ChatSession } from '../src/main/chats'
import { Checkpoints } from '../src/main/checkpoints'
import { AbortedError, type ChatStreamRequest, type ChatStreamResult, type OllamaClient } from '../src/main/ollama'
import { Store } from '../src/main/store'
import type { AgentEvent, ChatItem, Mode, ModelInfo, ToolItem } from '../src/shared/types'
import { tempDir } from './helpers'

const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR4nGP8z8Dwn4GBgYEJRAEAEAQCAZpZmKsAAAAASUVORK5CYII='

function model(name: string, capabilities: string[]): ModelInfo {
  return { name, sizeBytes: 1, parameterSize: '1B', quantization: 'Q4', capabilities, contextLength: 8192 }
}

type Reply = Partial<ChatStreamResult> | ((request: ChatStreamRequest) => Promise<Partial<ChatStreamResult>>)

/** Stands in for Ollama: answers each model call with the next scripted reply. */
class FakeOllama {
  knownModels: ModelInfo[] = [model('coder', ['completion', 'tools'])]
  requests: ChatStreamRequest[] = []
  script: Reply[] = []

  async listModels() {
    return { ok: true, host: 'fake', models: this.knownModels }
  }

  async chatStream(request: ChatStreamRequest): Promise<ChatStreamResult> {
    this.requests.push(request)
    const next = this.script.shift()
    if (!next) throw new Error('The test script has no reply left for this model call.')
    const reply = typeof next === 'function' ? await next(request) : next
    if (reply.content) request.onDelta?.({ text: reply.content, thinking: '' })
    return { content: '', thinking: '', toolCalls: [], promptTokens: 100, outputTokens: 10, doneReason: 'stop', ...reply }
  }

  summaryRequests = 0

  async chatOnce(): Promise<string> {
    this.summaryRequests++
    return 'The user asked to study big.txt. The agent has read lines 1 to 400.'
  }
}

const call = (name: string, args: Record<string, unknown>): Partial<ChatStreamResult> => ({ toolCalls: [{ name, arguments: args }] })
const say = (content: string): Partial<ChatStreamResult> => ({ content })

interface Harness {
  agent: Agent
  ollama: FakeOllama
  store: Store
  chats: ChatManager
  processes: ProcessManager
  workspace: string
  events: AgentEvent[]
  session: ChatSession
  send(text: string, mode?: Mode, options?: { model?: string; image?: boolean }): Promise<void>
  finished(): Promise<void>
  items(): ChatItem[]
  tools(): ToolItem[]
  waitForApproval(): Promise<ToolItem>
  cleanup(): Promise<void>
}

async function waitUntil(condition: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the agent.')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function makeHarness(): Promise<Harness> {
  const data = tempDir('lc-agent-data-')
  const project = tempDir('lc-agent-project-')
  const events: AgentEvent[] = []
  const store = new Store(data.dir)
  const ollama = new FakeOllama()
  const chats = new ChatManager(store, (event) => events.push(event))
  const checkpoints = new Checkpoints((chatId) => store.checkpointsDir(chatId))
  const processes = new ProcessManager(async () => process.env)
  const agent = new Agent({
    store,
    ollama: ollama as unknown as OllamaClient,
    chats,
    checkpoints,
    processes,
    tempDir: path.join(data.dir, 'tmp')
  })
  const session = await chats.create(project.dir, 'develop', 'coder')
  const tools = (): ToolItem[] => session.data.items.filter((item): item is ToolItem => item.kind === 'tool')

  return {
    agent,
    ollama,
    store,
    chats,
    processes,
    workspace: project.dir,
    events,
    session,
    async send(text, mode = 'develop', options = {}) {
      const result = await agent.send({
        chatId: session.id,
        text,
        images: options.image ? [{ mime: 'image/png', dataBase64: TINY_PNG }] : [],
        mode,
        model: options.model ?? 'coder'
      })
      expect(result).toEqual({ ok: true })
    },
    finished: () => waitUntil(() => !agent.isRunning(session.id)),
    items: () => session.data.items,
    tools,
    async waitForApproval() {
      await waitUntil(() => tools().some((item) => item.status === 'awaiting-approval'))
      return tools().find((item) => item.status === 'awaiting-approval')!
    },
    async cleanup() {
      agent.stopAll()
      await processes.shutdown(500)
      await chats.saveAll()
      await store.flush()
      data.cleanup()
      project.cleanup()
    }
  }
}

let h: Harness
beforeEach(async () => {
  h = await makeHarness()
})
afterEach(async () => {
  await h.cleanup()
})

const toolResults = (request: ChatStreamRequest): string[] =>
  request.messages.filter((message) => message.role === 'tool').map((message) => message.content)

describe('a turn in Develop mode', () => {
  it('runs the tools the model asks for, feeds results back, and records the changed files', async () => {
    h.ollama.script = [call('write_file', { path: 'index.html', content: '<h1>Hi</h1>' }), say('Created index.html.')]
    await h.send('Make a page')
    await h.finished()

    expect(readFileSync(path.join(h.workspace, 'index.html'), 'utf8')).toBe('<h1>Hi</h1>')
    expect(h.tools().map((item) => [item.name, item.status])).toEqual([['write_file', 'done']])
    // The second model call saw the result of the tool.
    expect(toolResults(h.ollama.requests[1])).toHaveLength(1)
    expect(h.ollama.requests[0].messages[0].role).toBe('system')

    const kinds = h.items().map((item) => item.kind)
    expect(kinds).toEqual(['user', 'tool', 'assistant', 'changes'])
    const changes = h.items().find((item) => item.kind === 'changes')
    expect(changes?.kind === 'changes' && changes.files).toEqual([{ path: 'index.html', status: 'added' }])
    expect(h.session.running).toBe(false)
    expect(h.session.data.meta.title).toBe('Make a page')
  })

  it('undoes the file changes of a turn', async () => {
    writeFileSync(path.join(h.workspace, 'a.txt'), 'before')
    h.ollama.script = [
      call('write_file', { path: 'a.txt', content: 'after' }),
      call('write_file', { path: 'new.txt', content: 'new' }),
      say('Done.')
    ]
    await h.send('Change things')
    await h.finished()
    const changes = h.items().find((item) => item.kind === 'changes')!

    expect(await h.agent.revertTurn(h.session.id, changes.turnId)).toEqual({ ok: true })
    expect(readFileSync(path.join(h.workspace, 'a.txt'), 'utf8')).toBe('before')
    expect(existsSync(path.join(h.workspace, 'new.txt'))).toBe(false)
    const after = h.items().find((item) => item.kind === 'changes')
    expect(after?.kind === 'changes' && after.reverted).toBe(true)
  })

  it('tells the model when it calls a tool that does not exist, and carries on', async () => {
    h.ollama.script = [call('make_coffee', {}), say('Sorry.')]
    await h.send('Hello')
    await h.finished()
    expect(h.tools()[0].status).toBe('error')
    expect(toolResults(h.ollama.requests[1])[0]).toContain('There is no tool named "make_coffee"')
  })

  it('refuses the third identical call in a row', async () => {
    const same = call('list_dir', { path: '.' })
    h.ollama.script = [same, same, same, say('Giving up.')]
    await h.send('Look around')
    await h.finished()
    expect(h.tools().map((item) => item.status)).toEqual(['done', 'done', 'error'])
    expect(toolResults(h.ollama.requests[3])[2]).toContain('3 times in a row')
  })

  it('continues automatically at the step limit and pauses after the cap', async () => {
    h.store.update((state) => {
      state.settings.maxSteps = 2
    })
    // Alternate targets so the repeat guards stay out of the way; the point is the step limit.
    h.ollama.script = Array.from({ length: 20 }, (_unused, index) => call('list_dir', { path: index % 2 === 0 ? '.' : 'src' }))
    await h.send('Loop')
    await h.finished()

    const notices = h.items().filter((item) => item.kind === 'notice')
    expect(notices.filter((item) => item.kind === 'notice' && item.text.includes('Continuing automatically, round'))).toHaveLength(3)
    expect(notices.some((item) => item.kind === 'notice' && item.text.includes('Paused after 2 steps'))).toBe(true)
    // Two steps per round, then three continuation rounds of two steps each.
    expect(h.ollama.requests).toHaveLength(8)
    // The re-pinned original task and the continuation state reach the model's context.
    const last = h.ollama.requests.at(-1)!
    expect(last.messages.some((message) => message.content.includes("original task"))).toBe(true)
    expect(last.messages.some((message) => message.content.includes('step limit'))).toBe(true)
  })

  it('stops an A/B/A/B repeat loop by tool and target', async () => {
    h.ollama.script = Array.from({ length: 20 }, (_unused, index) => call('list_dir', { path: index % 2 === 0 ? 'src' : 'test' }))
    await h.send('Look around')
    await h.finished()

    // 'src' is hit on calls 1, 3, 5, 7 and 9: a warning at the third hit, a stop at the fifth.
    expect(h.ollama.requests).toHaveLength(9)
    expect(h.session.data.messages.some((message) => message.content.includes('Change your approach'))).toBe(true)
    const notices = h.items().filter((item) => item.kind === 'notice')
    expect(notices.some((item) => item.kind === 'notice' && item.text.includes('Stopped: list_dir'))).toBe(true)
  })

  it('reports a failure of the model as an error and ends the turn', async () => {
    h.ollama.script = [
      async () => {
        throw new Error('model runner crashed')
      }
    ]
    await h.send('Hello')
    await h.finished()
    const last = h.items().at(-1)
    expect(last?.kind === 'notice' && last.level === 'error' && last.text).toBe('model runner crashed')
    expect(h.session.running).toBe(false)
  })

  it('asks the model to continue after an empty reply instead of stopping', async () => {
    h.ollama.script = [{}, {}, say('Still working.')]
    await h.send('Keep going')
    await h.finished()
    const answer = h.items().find((item) => item.kind === 'assistant')
    expect(answer?.kind === 'assistant' && answer.text).toBe('Still working.')
    expect(h.items().some((item) => item.kind === 'notice' && item.text.includes('empty'))).toBe(false)
    expect(h.ollama.requests[1].messages.some((message) => message.content.includes('no text and no tool call'))).toBe(true)
  })

  it('does not stop when empty replies are separated by real work', async () => {
    h.ollama.script = [{}, call('list_dir', { path: '.' }), {}, call('list_dir', { path: 'src' }), {}, say('Done looking.')]
    await h.send('Look around')
    await h.finished()
    const answer = [...h.items()].reverse().find((item) => item.kind === 'assistant')
    expect(answer?.kind === 'assistant' && answer.text).toBe('Done looking.')
    expect(h.items().some((item) => item.kind === 'notice' && item.text.includes('empty'))).toBe(false)
  })

  it('stops only after several empty replies in a row', async () => {
    h.ollama.script = Array.from({ length: MAX_EMPTY_REPLIES + 1 }, () => ({}))
    await h.send('Nothing')
    await h.finished()
    expect(h.ollama.requests).toHaveLength(MAX_EMPTY_REPLIES + 1)
    expect(h.items().some((item) => item.kind === 'notice' && item.text.includes('empty reply'))).toBe(true)
  })

  it('continues when a reply is cut off', async () => {
    h.ollama.script = [{ content: 'Partial answer', doneReason: 'length' }, say('Finished.')]
    await h.send('Go on')
    await h.finished()
    expect(h.ollama.requests[1].messages.some((message) => message.content.includes('cut off'))).toBe(true)
    const answer = [...h.items()].reverse().find((item) => item.kind === 'assistant')
    expect(answer?.kind === 'assistant' && answer.text).toBe('Finished.')
  })

  it('continues when the model only returns reasoning', async () => {
    h.ollama.script = [{ thinking: 'I should look at the folder.', content: '' }, say('The folder is ready.')]
    await h.send('Look')
    await h.finished()
    expect(h.ollama.requests[1].messages.some((message) => message.content.includes('reasoning'))).toBe(true)
    const answer = [...h.items()].reverse().find((item) => item.kind === 'assistant')
    expect(answer?.kind === 'assistant' && answer.text).toBe('The folder is ready.')
  })

  it('continues after the model connection drops', async () => {
    h.ollama.script = [
      async () => {
        throw new Error('The connection to Ollama was lost before the model finished. Check that Ollama is still running, then send your message again.')
      },
      say('Recovered.')
    ]
    await h.send('Hello')
    await h.finished()
    const answer = h.items().find((item) => item.kind === 'assistant')
    expect(answer?.kind === 'assistant' && answer.text).toBe('Recovered.')
    expect(h.items().some((item) => item.kind === 'notice' && item.level === 'error')).toBe(false)
  })

  it('keeps a partial reply when the connection drops and asks the model to continue', async () => {
    h.ollama.script = [
      async (request) => {
        request.onDelta?.({ text: 'Halfway', thinking: '' })
        throw new Error('The connection to Ollama was lost before the model finished.')
      },
      say('Done now.')
    ]
    await h.send('Write')
    await h.finished()
    expect(h.ollama.requests[1].messages.some((message) => message.content.includes('Halfway'))).toBe(true)
    expect(h.ollama.requests[1].messages.some((message) => message.content.includes('connection dropped'))).toBe(true)
  })
})

describe('Plan mode', () => {
  it('offers only read tools and refuses a write even if the model tries one', async () => {
    h.ollama.script = [call('write_file', { path: 'index.html', content: 'x' }), say('## Plan\n1. Do it')]
    await h.send('Plan a page', 'plan')
    await h.finished()

    const offered = (h.ollama.requests[0].tools ?? []).map((tool) => tool.function.name)
    expect(offered.sort()).toEqual(['fetch_url', 'glob', 'list_dir', 'read_file', 'search', 'search_codebase', 'web_search'])
    expect(existsSync(path.join(h.workspace, 'index.html'))).toBe(false)
    expect(h.tools()[0].status).toBe('error')
    expect(toolResults(h.ollama.requests[1])[0]).toContain('not available in Plan mode')
    const answer = h.items().find((item) => item.kind === 'assistant')
    expect(answer?.kind === 'assistant' && answer.isPlan).toBe(true)
    expect(h.items().some((item) => item.kind === 'changes')).toBe(false)
  })

  it('offers write, command and screenshot tools in Develop and Debug mode', async () => {
    for (const mode of ['develop', 'debug'] as const) {
      h.ollama.script = [say('ok')]
      await h.send('hi', mode)
      await h.finished()
      const offered = (h.ollama.requests.at(-1)!.tools ?? []).map((tool) => tool.function.name)
      expect(offered).toEqual(expect.arrayContaining(['write_file', 'edit_file', 'run_command', 'start_background_command', 'screenshot_page']))
    }
    expect(h.ollama.requests[0].messages[0].content).toContain('Mode: Develop')
    expect(h.ollama.requests[1].messages[0].content).toContain('Mode: Debug')
  })
})

describe('command approval', () => {
  it('waits for the user, then runs the command and returns its output', async () => {
    h.ollama.script = [call('run_command', { command: 'echo hello-from-test' }), say('Ran it.')]
    await h.send('Run it')
    const pending = await h.waitForApproval()
    expect(pending.approval?.command).toBe('echo hello-from-test')
    expect(pending.approval?.allowPrefix).toBe('echo')
    expect(h.ollama.requests).toHaveLength(1)

    h.agent.respondApproval(pending.approval!.id, 'run')
    await h.finished()
    expect(h.tools()[0].status).toBe('done')
    expect(h.tools()[0].output).toContain('hello-from-test')
    expect(toolResults(h.ollama.requests[1])[0]).toContain('hello-from-test')
  })

  it('does not run a rejected command and tells the model', async () => {
    h.ollama.script = [call('run_command', { command: 'touch marker.txt' }), say('Understood.')]
    await h.send('Run it')
    const pending = await h.waitForApproval()
    h.agent.respondApproval(pending.approval!.id, 'reject')
    await h.finished()
    expect(existsSync(path.join(h.workspace, 'marker.txt'))).toBe(false)
    expect(h.tools()[0].status).toBe('rejected')
    expect(toolResults(h.ollama.requests[1])[0]).toContain('rejected this command')
  })

  it('"always allow" stops asking for that command in this project only', async () => {
    h.ollama.script = [
      call('run_command', { command: 'echo one' }),
      say('ok'),
      call('run_command', { command: 'echo two 2>&1' }),
      say('ok'),
      call('run_command', { command: 'echo three && touch marker.txt' })
    ]
    await h.send('Run it')
    const pending = await h.waitForApproval()
    h.agent.respondApproval(pending.approval!.id, 'always')
    await h.finished()
    expect(h.store.project(h.workspace).allowlist).toEqual(['echo'])
    expect(h.store.project('/some/other/project').allowlist).toEqual([])

    await h.send('Again')
    await h.finished()
    expect(h.tools().map((item) => item.status)).toEqual(['done', 'done'])
    expect(h.tools()[1].output).toContain('two')

    // A command that chains something not on the list still asks.
    await h.send('And again')
    const chained = await h.waitForApproval()
    expect(chained.approval?.command).toBe('echo three && touch marker.txt')
    h.agent.stop(h.session.id)
    await h.finished()
    expect(existsSync(path.join(h.workspace, 'marker.txt'))).toBe(false)
  })

  it('stops a command that backgrounds a server with "&" and explains what to use instead', async () => {
    h.ollama.script = [call('run_command', { command: 'sleep 30 &' }), say('ok')]
    await h.send('Start a server')
    const pending = await h.waitForApproval()
    h.agent.respondApproval(pending.approval!.id, 'run')
    await h.finished()
    expect(toolResults(h.ollama.requests[1])[0]).toContain('start_background_command')
    expect(h.tools()[0].status).toBe('error')
  })
})

describe('Stop', () => {
  it('ends a turn while the model is answering', async () => {
    h.ollama.script = [
      (request) =>
        new Promise((_resolve, reject) => {
          request.onDelta?.({ text: 'Let me think', thinking: '' })
          request.signal.addEventListener('abort', () => reject(new AbortedError()))
        })
    ]
    await h.send('Hello')
    await waitUntil(() => h.ollama.requests.length === 1)
    h.agent.stop(h.session.id)
    await h.finished()
    const last = h.items().at(-1)
    expect(last?.kind === 'notice' && last.text).toBe('Stopped.')
    expect(h.session.running).toBe(false)
  })

  it('ends a turn that is waiting for approval, without running the command', async () => {
    h.ollama.script = [call('run_command', { command: 'touch marker.txt' })]
    await h.send('Run it')
    await h.waitForApproval()
    h.agent.stop(h.session.id)
    await h.finished()
    expect(existsSync(path.join(h.workspace, 'marker.txt'))).toBe(false)
    expect(h.session.running).toBe(false)
  })

  it('ends a turn while a command is running', async () => {
    h.ollama.script = [call('run_command', { command: 'sleep 30' })]
    await h.send('Run it')
    const pending = await h.waitForApproval()
    h.agent.respondApproval(pending.approval!.id, 'run')
    await waitUntil(() => h.tools()[0].status === 'running')
    const started = Date.now()
    h.agent.stop(h.session.id)
    await h.finished()
    expect(Date.now() - started).toBeLessThan(5000)
  })

  it('gives up on a tool that ignores Stop', async () => {
    const abort = new AbortController()
    const never = new Promise<string>(() => {})
    const outcome = stoppable(never, abort.signal, 50)
    abort.abort()
    await expect(outcome).rejects.toThrow('Stopped.')
    await expect(stoppable(Promise.resolve('done'), new AbortController().signal, 50)).resolves.toBe('done')
  })

  it('refuses a second message while a turn is running', async () => {
    h.ollama.script = [call('run_command', { command: 'echo hi' })]
    await h.send('Run it')
    await h.waitForApproval()
    const second = await h.agent.send({ chatId: h.session.id, text: 'another', images: [], mode: 'develop', model: 'coder' })
    expect(second.ok).toBe(false)
    h.agent.stop(h.session.id)
    await h.finished()
  })
})

describe('screenshots from the user', () => {
  it('switches to a model that reads images for the turn, and says so', async () => {
    h.ollama.knownModels = [model('coder', ['completion', 'tools']), model('eyes', ['completion', 'tools', 'vision'])]
    h.ollama.script = [say('I see a red square.')]
    await h.send('What is this?', 'develop', { image: true })
    await h.finished()

    expect(h.ollama.requests[0].model).toBe('eyes')
    const user = h.ollama.requests[0].messages.find((message) => message.role === 'user')
    expect(user?.images).toHaveLength(1)
    const notice = h.items().find((item) => item.kind === 'notice')
    expect(notice?.kind === 'notice' && notice.text).toContain('Switched to eyes')
    // The chat keeps the model the user picked.
    expect(h.session.data.model).toBe('coder')
  })

  it('keeps the selected model when it can read images itself', async () => {
    h.ollama.knownModels = [model('coder', ['completion', 'tools', 'vision']), model('eyes', ['completion', 'tools', 'vision'])]
    h.ollama.script = [say('ok')]
    await h.send('Look', 'develop', { image: true })
    await h.finished()
    expect(h.ollama.requests[0].model).toBe('coder')
    expect(h.items().some((item) => item.kind === 'notice')).toBe(false)
  })

  it('warns when no installed model can read images, and sends no image', async () => {
    h.ollama.script = [say('ok')]
    await h.send('Look', 'develop', { image: true })
    await h.finished()
    const user = h.ollama.requests[0].messages.find((message) => message.role === 'user')
    expect(user?.images).toBeUndefined()
    const notice = h.items().find((item) => item.kind === 'notice')
    expect(notice?.kind === 'notice' && notice.level).toBe('warn')
  })
})

describe('a conversation that outgrows the context window', () => {
  it('summarises the oldest part and carries on', async () => {
    h.store.update((state) => {
      state.settings.numCtx = 8192
    })
    const line = `${'lorem ipsum dolor sit amet '.repeat(4)}\n`
    writeFileSync(path.join(h.workspace, 'big.txt'), line.repeat(480))
    // Six reads of about 2,500 tokens each: far more than the window holds.
    const reads: Reply[] = Array.from({ length: 6 }, (_unused, index) => ({
      ...call('read_file', { path: 'big.txt', start_line: index * 80 + 1, end_line: index * 80 + 80 }),
      // No token count from the "model", so the app's own estimate is what decides.
      promptTokens: 0
    }))
    h.ollama.script = [...reads, say('I have read the file.')]
    await h.send('Study big.txt')
    await h.finished()

    expect(h.ollama.summaryRequests).toBeGreaterThan(0)
    const notices = h.items().filter((item) => item.kind === 'notice')
    expect(notices.some((item) => item.kind === 'notice' && item.text.includes('summarised'))).toBe(true)
    const lastRequest = h.ollama.requests.at(-1)!
    expect(lastRequest.messages[1].content).toContain('[Summary of the earlier conversation')
    // The summarisation count is carried forward, and the original task is re-pinned after compaction.
    expect(lastRequest.messages[1].content).toContain('summary number')
    expect(lastRequest.messages.some((message) => message.content.includes("original task"))).toBe(true)
    // What is sent stays within the window (3.3 characters per token is the app's estimate).
    const characters = lastRequest.messages.reduce((sum, message) => sum + message.content.length, 0)
    expect(characters / 3.3).toBeLessThan(8192)
    // The chat the user sees keeps every step.
    expect(h.tools()).toHaveLength(6)
    const answer = h.items().findLast((item) => item.kind === 'assistant')
    expect(answer?.kind === 'assistant' && answer.text).toBe('I have read the file.')
  })
})

describe('three jobs', () => {
  it('keeps today’s loop when the talking model also writes the code', async () => {
    h.ollama.script = [call('write_file', { path: 'a.txt', content: 'a' }), say('Done.')]
    await h.send('Write a file')
    await h.finished()
    const offered = (h.ollama.requests[0].tools ?? []).map((tool) => tool.function.name)
    expect(offered).toContain('write_file')
    expect(offered).not.toContain('write_code')
    expect(h.ollama.requests).toHaveLength(2)
  })

  it('hands file edits to the coding model and brings the summary back', async () => {
    h.store.update((state) => {
      state.settings.coderModel = 'writer'
    })
    h.ollama.knownModels = [model('coder', ['completion', 'tools']), model('writer', ['completion', 'tools'])]
    h.ollama.script = [
      call('write_code', { task: 'Create hello.txt' }),
      call('write_file', { path: 'hello.txt', content: 'hi' }),
      say('Created hello.txt.'),
      say('Done. hello.txt now says hi.')
    ]
    await h.send('Make a hello file')
    await h.finished()

    const offered = (h.ollama.requests[0].tools ?? []).map((tool) => tool.function.name)
    expect(offered).toContain('write_code')
    expect(offered).not.toContain('write_file')
    expect(h.ollama.requests[0].model).toBe('coder')
    expect(h.ollama.requests[1].model).toBe('writer')
    expect((h.ollama.requests[1].tools ?? []).map((tool) => tool.function.name)).toContain('write_file')
    expect(h.ollama.requests[3].model).toBe('coder')
    expect(readFileSync(path.join(h.workspace, 'hello.txt'), 'utf8')).toBe('hi')
    expect(h.tools().map((item) => item.name)).toEqual(['write_code', 'write_file'])
    expect(h.tools()[0].output).toContain('Created hello.txt.')
  })
})

describe('sending', () => {
  it('rejects a model that cannot call tools', async () => {
    h.ollama.knownModels = [model('chatty', ['completion'])]
    const result = await h.agent.send({ chatId: h.session.id, text: 'hi', images: [], mode: 'develop', model: 'chatty' })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('cannot call tools')
  })

  it('keeps the chat after a restart', async () => {
    h.ollama.script = [call('write_file', { path: 'a.txt', content: 'a' }), say('Done.')]
    await h.send('Make a file')
    await h.finished()
    await h.chats.saveAll()

    const reopened = new ChatManager(h.store, () => {})
    const session = await reopened.get(h.session.id)
    expect(session?.data.items.map((item) => item.kind)).toEqual(['user', 'tool', 'assistant', 'changes'])
    expect(session?.data.messages.length).toBe(h.session.data.messages.length)
    expect((await reopened.list(h.workspace)).map((meta) => meta.title)).toEqual(['Make a file'])
  })
})
