// End-to-end test of the whole agent flow in the real app, with a scripted
// stand-in for Ollama (see fake-ollama.mjs) so it is fast and repeatable.
// Covers: tool calls shown in chat, screenshot_page, the automatic switch to a
// vision model, command approval, the allowlist, background commands, changed
// files with diff and undo, Plan mode with "Build this plan", Stop, attached
// screenshots, and chat history after a restart.
// Run with "pnpm e2e:flow" after "pnpm build". Screenshots land in e2e/.tmp/.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { startFakeOllama, toolCall } from './fake-ollama.mjs'
import { check, launchApp, makePng, makeRunDir } from './launch.mjs'

const PAGE = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Tip calculator</title>
    <style>
      body { font-family: system-ui; background: #f3f5fa; display: grid; place-items: center; height: 100vh; margin: 0; }
      main { background: white; padding: 32px 40px; border-radius: 16px; box-shadow: 0 8px 30px #0002; }
      h1 { margin: 0 0 12px; color: #2b4eff; }
    </style>
  </head>
  <body>
    <main>
      <h1>Tip calculator</h1>
      <p>Bill, tip and people go here.</p>
    </main>
    <script>console.error('boom from page')</script>
  </body>
</html>
`

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

async function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1')
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}

const runDir = makeRunDir('flow')
const dataDir = path.join(runDir, 'data')
const project = path.join(runDir, 'project')
mkdirSync(project, { recursive: true })
mkdirSync(dataDir, { recursive: true })
const imageFile = path.join(runDir, 'attached.png')
// Larger than the app's size limit for attachments, so the downscaling is exercised too.
writeFileSync(imageFile, makePng(2400, 1200, [214, 48, 49]))

const ollama = await startFakeOllama({
  models: {
    coder: ['completion', 'tools', 'thinking'],
    eyes: ['completion', 'tools', 'vision'],
    plain: ['completion']
  }
})
// The app reads its Ollama address from its settings file.
writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ settings: { ollamaHost: ollama.host } }))

const shot = (page, name) => page.screenshot({ path: path.join(runDir, name) })
const send = async (page, text) => {
  await page.locator('.composer-input').fill(text)
  await page.locator('.composer-input').press('Enter')
}
const turnDone = async (page) => {
  await page.waitForSelector('.send-button:not(.stop)', { timeout: 30000 })
  await page.waitForTimeout(150)
}
const setMode = async (page, label) => {
  await page.locator('.composer-bar .dropdown').first().locator('button').first().click()
  await page.getByRole('menuitemradio', { name: new RegExp(`^${label}`) }).click()
}
const toolLabels = (page) => page.locator('.tool .tool-label').allTextContents()
const lastToolMessage = (body) => body.messages.filter((message) => message.role === 'tool').at(-1)?.content ?? ''
const systemPrompt = (body) => body.messages[0].content

let failed = false
let app
let page
let problems = []
try {
  ;({ app, page, problems } = await launchApp({ dataDir, workspace: project, finderLike: true }))
  await page.waitForFunction(() => document.querySelectorAll('.composer-bar .pill')[1]?.textContent?.includes('coder'), null, { timeout: 20000 })

  // ------------------------------------------------------------------
  console.log('Model picker')
  await page.locator('.composer-bar .dropdown').nth(1).locator('button').first().click()
  await page.waitForSelector('.menu-list [role=menuitemradio]')
  const options = page.locator('.menu-list [role=menuitemradio]')
  check((await options.count()) === 3, 'lists all installed models')
  check(await options.filter({ hasText: 'plain' }).isDisabled(), 'a model without tool support is listed but cannot be chosen')
  check((await options.filter({ hasText: 'eyes' }).locator('.badge').allTextContents()).join(',') === 'tools,vision', 'badges show what each model can do')
  await shot(page, '01-model-picker.png')
  await page.keyboard.press('Escape')
  await page.locator('.chat-title').click()

  // ------------------------------------------------------------------
  console.log('Develop: build, look, run a command')
  ollama.script.push(
    { thinking: 'The folder is empty. I will write the page first.', ...toolCall('write_file', { path: 'index.html', content: PAGE }) },
    toolCall('screenshot_page', { url: 'index.html' }),
    { content: 'The page renders. Let me run a quick check.', ...toolCall('run_command', { command: 'echo checked-ok' }) },
    toolCall('edit_file', { path: 'index.html', old_string: 'Bill, tip and people go here.', new_string: 'Enter the bill to begin.' }),
    { content: 'Built **index.html** and looked at it: the heading and card render.\n\n- One console error is left: `boom from page`.' }
  )
  await send(page, 'Build a tip calculator page')
  await page.waitForSelector('.approval', { timeout: 30000 })
  check(true, 'the agent asks before running a command')
  const buttons = (await page.locator('.approval button').allTextContents()).map((text) => text.trim())
  check(buttons.join(' | ') === 'Run | Reject | Always allow echo | Open in Terminal', `approval card offers: ${buttons.join(' | ')}`)
  check((await page.locator('.approval .command-block').textContent()) === 'echo checked-ok', 'the card shows the exact command')
  check(!existsSync(path.join(project, 'marker')), 'nothing runs before the user answers')

  const labels = await toolLabels(page)
  check(labels[0] === 'Wrote index.html' && labels[1] === 'Looked at index.html', `tool activity is shown in the chat (${labels.slice(0, 2).join(', ')})`)
  await page.waitForFunction(() => {
    const img = document.querySelector('.tool-images img')
    return img && img.complete && img.naturalWidth > 0
  })
  const size = await page.evaluate(() => {
    const img = document.querySelector('.tool-images img')
    return [img.naturalWidth, img.naturalHeight]
  })
  check(size[0] === 1280 && size[1] === 800, `the agent's screenshot is shown inline (${size.join('x')})`)
  const lookSummary = await page.locator('.tool', { hasText: 'Looked at' }).locator('.tool-summary').textContent()
  check(lookSummary === '1 console issue', `the screenshot tool reports console errors (${lookSummary})`)
  check(lastToolMessage(ollama.requests[2]).includes('boom from page'), 'the model receives the console error text')
  check(ollama.requests[1].model === 'coder' && ollama.requests[2].model === 'eyes', 'after the screenshot the turn continues on the vision model')
  check(ollama.requests[2].messages.some((message) => message.images?.length === 1), 'the vision model receives the screenshot')
  const notices = await page.locator('.notice').allTextContents()
  check(notices.some((text) => text.includes('Switched to eyes')), 'the switch is announced in the chat')
  check(await page.locator('.tree-row', { hasText: 'index.html' }).isVisible(), 'the new file appears in the file tree')
  await shot(page, '02-approval.png')

  await page.locator('.approval').getByRole('button', { name: 'Run', exact: true }).click()
  await turnDone(page)
  const command = page.locator('.tool', { hasText: 'echo checked-ok' })
  await command.getByRole('button', { name: 'Show details' }).click()
  check((await command.locator('.tool-output').textContent()).includes('checked-ok'), 'command output is shown in the chat')
  check(lastToolMessage(ollama.requests[3]).includes('checked-ok'), 'the model receives the command output')
  check(readFileSync(path.join(project, 'index.html'), 'utf8').includes('Enter the bill to begin.'), 'the edit was applied to the file')
  check((await page.locator('.message.assistant').last().textContent()).includes('Built index.html'), 'the final answer is shown')
  check((await page.locator('.changes-title').textContent()) === '1 file changed', 'the turn lists its changed files')
  check((await page.locator('.context-meter').textContent()).endsWith('%'), 'context use is shown')
  await shot(page, '03-develop-done.png')

  // ------------------------------------------------------------------
  console.log('Diff and undo')
  await page.locator('.changes-file').click()
  await page.waitForSelector('.viewer .monaco-diff-editor', { timeout: 20000 })
  // Monaco draws spaces as non-breaking spaces, so the check uses a word without any.
  await page.waitForFunction(() => document.querySelector('.viewer .monaco-diff-editor')?.textContent?.includes('doctype'))
  check((await page.locator('.viewer-tag').textContent()) === 'changes in this turn', 'clicking a changed file shows what changed')
  await shot(page, '04-diff.png')
  await page.locator('.changes').getByRole('button', { name: 'Undo' }).click()
  await page.locator('.changes').getByRole('button', { name: 'Undo changes' }).click()
  await page.waitForFunction(() => document.querySelector('.changes-title')?.textContent?.includes('(undone)'))
  check(!existsSync(path.join(project, 'index.html')), 'undo removes the file the turn created')
  await page.locator('.tree-row', { hasText: 'index.html' }).waitFor({ state: 'detached', timeout: 10000 })
  check(true, 'the file tree follows the undo')
  await page.getByRole('button', { name: 'Close viewer' }).click()

  // ------------------------------------------------------------------
  console.log('Always allow, and a background server')
  const port = await freePort()
  const serve = `node -e "require('http').createServer((q,s)=>s.end('<h1>served by node</h1>')).listen(${port},'127.0.0.1',()=>console.log('listening on ${port}'))"`
  ollama.script.push(
    toolCall('run_command', { command: 'echo first' }),
    toolCall('run_command', { command: 'echo second 2>&1' }),
    toolCall('start_background_command', { command: serve }),
    toolCall('screenshot_page', { url: `http://localhost:${port}/` }),
    (body) => {
      const id = /id "([0-9a-f]+)"/.exec(body.messages.filter((message) => message.role === 'tool').at(-2)?.content ?? '')?.[1]
      return toolCall('stop_command', { id })
    },
    { content: 'Served the page, looked at it, and stopped the server.' }
  )
  await send(page, 'Serve it and check')
  await page.waitForSelector('.approval')
  await page.locator('.approval').getByRole('button', { name: /^Always allow/ }).click()
  // "echo second" must now run without a question; the next card is for the server.
  await page.waitForFunction(() => document.querySelector('.approval .approval-title')?.textContent?.includes('keeps running'), null, { timeout: 20000 })
  check((await toolLabels(page)).some((label) => label.includes('echo second')), 'an allowed command runs without asking again')
  check((await page.locator('.approval .approval-title').textContent()).includes('keeps running'), 'a background command asks with its own wording')
  await page.locator('.approval').getByRole('button', { name: 'Run', exact: true }).click()
  await turnDone(page)
  const served = ollama.requests.at(-2).messages.filter((message) => message.role === 'tool').at(-1).content
  check(served.includes(`http://localhost:${port}/`) && !served.includes('Could not load'), 'the agent can look at a page served by its dev server')
  const serverCard = page.locator('.tool', { hasText: 'createServer' })
  check((await serverCard.locator('.tool-summary').textContent()).length > 0, `the server card shows its state (${await serverCard.locator('.tool-summary').textContent()})`)
  check(!(await portOpen(port)), 'stop_command really stops the server')
  await shot(page, '05-background.png')

  await page.getByRole('button', { name: 'Settings' }).click()
  await page.waitForSelector('.settings-page')
  await page.getByRole('button', { name: 'Commands', exact: true }).click()
  check((await page.locator('.allowlist').textContent()).includes('echo'), 'the allowed command is listed in Settings')
  await shot(page, '06-settings-allowlist.png')
  await page.getByRole('button', { name: 'Close settings' }).click()

  // ------------------------------------------------------------------
  console.log('Reject')
  ollama.script.push(toolCall('run_command', { command: 'touch should-not-exist.txt' }), { content: 'Understood, I did not run it.' })
  await send(page, 'Try something')
  await page.waitForSelector('.approval')
  await page.locator('.approval').getByRole('button', { name: 'Reject' }).click()
  await turnDone(page)
  check(!existsSync(path.join(project, 'should-not-exist.txt')), 'a rejected command does not run')
  check(lastToolMessage(ollama.requests.at(-1)).includes('rejected this command'), 'the model is told the user said no')

  // ------------------------------------------------------------------
  console.log('Stop')
  ollama.script.push({ content: 'Let me think about this for a while', hang: true })
  await send(page, 'Take your time')
  await page.waitForFunction(() => [...document.querySelectorAll('.message.assistant')].pop()?.textContent?.includes('for a while'))
  check(await page.locator('.send-button.stop').isVisible(), 'the answer streams in and Stop is offered')
  await page.locator('.send-button.stop').click()
  await turnDone(page)
  check((await page.locator('.notice').last().textContent()).includes('Stopped.'), 'Stop ends the turn')

  // ------------------------------------------------------------------
  console.log('Ollama quits in the middle of an answer')
  // A dropped connection is retried inside the same turn, so one more reply finishes it.
  ollama.script.push({ content: 'I will start by', drop: true }, { content: '…and here is the rest, after the retry.' })
  await send(page, 'Go on')
  await turnDone(page)
  check(
    (await page.locator('.message.assistant').last().textContent()).includes('the rest'),
    'the turn carries on and finishes after a dropped connection'
  )
  check(await page.locator('.composer-input').isEnabled(), 'the chat can be used again afterwards')

  // ------------------------------------------------------------------
  console.log('Plan mode and "Build this plan"')
  await page.getByRole('button', { name: 'New chat' }).click()
  await page.waitForSelector('.chat-empty')
  await setMode(page, 'Plan')
  ollama.script.push(toolCall('list_dir', { path: '.' }), {
    content: '## Plan\n\n1. Create `index.html` with the calculator.\n2. Look at it with a screenshot.\n\n**Files:** `index.html`'
  })
  await send(page, 'Plan a tip calculator')
  await turnDone(page)
  const planRequest = ollama.requests.at(-1)
  const offered = planRequest.tools.map((tool) => tool.function.name).sort()
  check(offered.join(',') === 'fetch_url,glob,list_dir,read_file,search,search_codebase,web_search', `Plan mode gives the model read-only tools (${offered.join(', ')})`)
  check(systemPrompt(planRequest).includes('Mode: Plan'), 'Plan mode has its own instructions')
  check(await page.getByRole('button', { name: 'Build this plan' }).isVisible(), 'the plan offers "Build this plan"')
  check((await page.locator('.changes').count()) === 0, 'planning changed no files')
  await shot(page, '07-plan.png')

  ollama.script.push(toolCall('write_file', { path: 'index.html', content: PAGE }), { content: 'Implemented the plan.' })
  await page.getByRole('button', { name: 'Build this plan' }).click()
  await turnDone(page)
  const buildRequest = ollama.requests.at(-1)
  check(systemPrompt(buildRequest).includes('Mode: Develop'), 'building the plan runs in Develop mode')
  check(buildRequest.messages.some((message) => message.role === 'assistant' && message.content.includes('## Plan')), 'the builder sees the plan')
  check(existsSync(path.join(project, 'index.html')), 'the plan was implemented')
  check((await page.locator('.composer-bar .pill').first().textContent()).includes('Develop'), 'the mode selector now shows Develop')
  check((await page.getByRole('button', { name: 'Build this plan' }).count()) === 0, 'the button goes away once the plan is being built')

  // ------------------------------------------------------------------
  console.log('Debug mode')
  await setMode(page, 'Debug')
  ollama.script.push(
    toolCall('glob', { pattern: '**/*.html' }),
    toolCall('search', { pattern: 'tip calculator' }),
    toolCall('read_file', { path: 'index.html' }),
    { content: 'Hypotheses: 1) wrong selector, 2) script runs too early.' }
  )
  await send(page, 'The total stays empty')
  await turnDone(page)
  const debugRequest = ollama.requests.at(-1)
  const [globbed, searched, read] = debugRequest.messages.filter((message) => message.role === 'tool').slice(-3).map((message) => message.content)
  check(globbed.includes('index.html') && !globbed.startsWith('Error'), 'the agent can find files by pattern')
  check(/index\.html:\d+:.*Tip calculator/.test(searched), 'the agent can search file contents')
  check(read.includes('<h1>Tip calculator</h1>'), 'the agent can read a file')
  check(systemPrompt(debugRequest).includes('Mode: Debug') && systemPrompt(debugRequest).includes('hypotheses'), 'Debug mode has its own instructions')
  check(debugRequest.tools.some((tool) => tool.function.name === 'run_command'), 'Debug mode can run commands')

  // ------------------------------------------------------------------
  console.log('Attached screenshot')
  await setMode(page, 'Develop')
  // Paste and drop are simulated with the same events the browser sends for a real screenshot.
  const smallPng = makePng(64, 48, [46, 160, 67]).toString('base64')
  const deliver = (kind) =>
    page.evaluate(
      ({ kind, base64 }) => {
        const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))
        const transfer = new DataTransfer()
        transfer.items.add(new File([bytes], 'screenshot.png', { type: 'image/png' }))
        if (kind === 'paste') {
          document.querySelector('.composer-input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
        } else {
          document.querySelector('.composer').dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }))
        }
      },
      { kind, base64: smallPng }
    )
  await deliver('paste')
  await page.waitForFunction(() => document.querySelectorAll('.attachment img').length === 1)
  check(true, 'a pasted screenshot is attached')
  await deliver('drop')
  await page.waitForFunction(() => document.querySelectorAll('.attachment img').length === 2)
  check(true, 'a dropped screenshot is attached')
  await page.getByRole('button', { name: 'Remove image' }).first().click()
  await page.getByRole('button', { name: 'Remove image' }).first().click()
  await page.waitForFunction(() => document.querySelectorAll('.attachment img').length === 0)
  check(true, 'attachments can be removed again')

  await page.locator('.composer input[type=file]').setInputFiles(imageFile)
  await page.waitForSelector('.attachment img')
  const hint = await page.locator('.composer-hint').textContent()
  check(hint.includes('coder cannot read images') && hint.includes('eyes'), `the composer says what will happen (${hint})`)
  await shot(page, '08-attachment.png')
  ollama.script.push({ content: 'I see a small red square.' })
  await send(page, 'What is in this picture?')
  await turnDone(page)
  const imageRequest = ollama.requests.at(-1)
  check(imageRequest.model === 'eyes', 'a message with a screenshot runs on the vision model')
  const withImage = imageRequest.messages.filter((message) => message.images?.length)
  check(withImage.length === 1 && withImage[0].images[0].length > 50, 'the screenshot is sent to the model')
  const sent = Buffer.from(withImage[0].images[0], 'base64')
  const sentSize = [sent.readUInt32BE(16), sent.readUInt32BE(20)]
  check(sentSize[0] === 1568 && sentSize[1] === 784, `a large screenshot is scaled down before it is sent (${sentSize.join('x')})`)
  await page.waitForFunction(() => {
    const img = document.querySelector('.message.user .message-image img')
    return img && img.complete && img.naturalWidth > 0
  })
  check(true, 'the attached screenshot is shown in the chat')
  check((await page.locator('.composer-bar .pill').nth(1).textContent()).includes('coder'), 'the selected model stays as chosen')

  check(problems.length === 0, `no errors in the window (${problems.join(' | ') || 'none'})`)
  check(ollama.script.length === 0, 'every scripted model reply was used')
  await app.close()
  app = null

  // ------------------------------------------------------------------
  console.log('After a restart')
  ;({ app, page, problems } = await launchApp({ dataDir, workspace: project }))
  await page.waitForSelector('.message.user')
  check((await page.locator('.message.user').last().textContent()).includes('What is in this picture?'), 'the last chat is reopened with its messages')
  await page.waitForFunction(() => {
    const img = document.querySelector('.message.user .message-image img')
    return img && img.complete && img.naturalWidth > 0
  })
  check(true, 'its images are still there')
  await page.getByTitle('Earlier chats in this project').click()
  const titles = await page.locator('.menu-list .menu-item-title').allTextContents()
  check(titles.includes('Build a tip calculator page') && titles.includes('Plan a tip calculator'), `earlier chats are listed (${titles.join(', ')})`)
  await page.locator('.menu-item', { hasText: 'Build a tip calculator page' }).click()
  await page.waitForFunction(() => document.querySelectorAll('.tool-images img').length === 2)
  await page.waitForFunction(() => [...document.querySelectorAll('.tool-images img')].every((img) => img.complete && img.naturalWidth > 0))
  check(true, "an earlier chat opens with the agent's screenshots")
  await shot(page, '09-restored.png')
  check(problems.length === 0, `no errors in the window (${problems.join(' | ') || 'none'})`)

  console.log(`\nFlow test passed. Screenshots: ${runDir}`)
} catch (error) {
  failed = true
  console.error(`\nFlow test FAILED: ${error.message}\nScreenshots: ${runDir}`)
  console.error(`Model calls made: ${ollama.requests.length}, scripted replies left: ${ollama.script.length}`)
  if (page) await shot(page, 'failure.png').catch(() => {})
} finally {
  if (app) await app.close().catch(() => {})
  await ollama.close()
}
process.exit(failed ? 1 : 0)
