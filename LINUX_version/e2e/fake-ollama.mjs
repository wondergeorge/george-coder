// A scripted stand-in for Ollama, so the app's whole agent flow can be tested
// in seconds and with the same result every time. It speaks the three Ollama
// endpoints the app uses: /api/tags, /api/show and /api/chat.
import http from 'node:http'

/**
 * `models` maps a model name to its capability list.
 * Each chat call is answered with the next entry of `script`: an object
 * { thinking, content, toolCalls: [{ name, arguments }], hang, drop,
 * silentBeforeMs, silentMidMs } or a function that receives the request body
 * and returns such an object.
 */
export async function startFakeOllama({ models }) {
  const script = []
  const requests = []
  const open = new Set()

  const readBody = (request) =>
    new Promise((resolve) => {
      let body = ''
      request.on('data', (chunk) => (body += chunk))
      request.on('end', () => resolve(body ? JSON.parse(body) : {}))
    })

  const server = http.createServer(async (request, response) => {
    const json = (status, value) => {
      response.writeHead(status, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify(value))
    }
    if (request.method === 'GET' && request.url === '/api/tags') {
      return json(200, {
        models: Object.keys(models).map((name, index) => ({
          name,
          model: name,
          size: 4_500_000_000 + index * 1_000_000_000,
          digest: `digest-${name}`,
          details: { parameter_size: '7.6B', quantization_level: 'Q4_K_M' }
        }))
      })
    }
    if (request.method === 'POST' && request.url === '/api/show') {
      const body = await readBody(request)
      const capabilities = models[body.model ?? body.name]
      if (!capabilities) return json(404, { error: 'model not found' })
      return json(200, { capabilities, details: {}, model_info: { 'fake.context_length': 32768 } })
    }
    if (request.method === 'POST' && request.url === '/api/chat') {
      const body = await readBody(request)
      requests.push(body)
      const next = script.shift()
      if (!next) return json(500, { error: 'The test script has no reply left for this model call.' })
      const reply = typeof next === 'function' ? await next(body) : next
      const line = (value) => response.write(`${JSON.stringify({ model: body.model, created_at: new Date().toISOString(), ...value })}\n`)

      if (body.stream === false) {
        return json(200, { model: body.model, message: { role: 'assistant', content: reply.content ?? '' }, done: true })
      }
      const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
      open.add(response)
      response.on('close', () => open.delete(response))
      // A slow machine can take minutes to load a model and read a long prompt before the first byte.
      if (reply.silentBeforeMs) await pause(reply.silentBeforeMs)
      if (response.destroyed) return
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson' })

      for (const piece of (reply.thinking ?? '').match(/.{1,24}/gs) ?? []) {
        line({ message: { role: 'assistant', content: '', thinking: piece }, done: false })
        await pause(15)
      }
      for (const piece of (reply.content ?? '').match(/.{1,24}/gs) ?? []) {
        line({ message: { role: 'assistant', content: piece }, done: false })
        await pause(15)
      }
      // The connection stays open without an answer, like a model that is still working.
      if (reply.hang) return
      // The connection breaks off, like Ollama quitting in the middle of an answer.
      if (reply.drop) return void response.destroy()
      // Ollama sends nothing while a model writes a tool call, however long that takes.
      if (reply.silentMidMs) await pause(reply.silentMidMs)
      if (response.destroyed) return
      if (reply.toolCalls?.length) {
        line({
          message: { role: 'assistant', content: '', tool_calls: reply.toolCalls.map((call) => ({ function: { name: call.name, arguments: call.arguments } })) },
          done: false
        })
      }
      line({ message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 2400 + requests.length * 350, eval_count: 120 })
      return response.end()
    }
    if (request.method === 'GET' && (request.url === '/' || request.url === '/api/version')) return json(200, { version: 'fake' })
    json(404, { error: 'not found' })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    host: `http://127.0.0.1:${port}`,
    script,
    requests,
    async close() {
      for (const response of open) response.destroy()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}

export const toolCall = (name, args) => ({ toolCalls: [{ name, arguments: args }] })
