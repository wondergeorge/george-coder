// Checks "Open in Terminal" for real: it opens a desktop terminal window,
// so it is not part of "pnpm e2e". Run with "pnpm e2e:terminal" on Linux.
// The terminal window it opens can be closed afterwards.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { startFakeOllama, toolCall } from './fake-ollama.mjs'
import { check, launchApp, makeRunDir } from './launch.mjs'

const runDir = makeRunDir('terminal')
const dataDir = path.join(runDir, 'data')
const project = path.join(runDir, 'project with space')
mkdirSync(project, { recursive: true })
mkdirSync(dataDir, { recursive: true })

const ollama = await startFakeOllama({ models: { coder: ['completion', 'tools'] } })
writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ settings: { ollamaHost: ollama.host } }))
const marker = path.join(project, 'terminal-marker.txt')

let failed = false
const { app, page } = await launchApp({ dataDir, workspace: project, finderLike: true })
try {
  await page.waitForFunction(() => document.querySelectorAll('.composer-bar .pill')[1]?.textContent?.includes('coder'), null, { timeout: 20000 })
  ollama.script.push(toolCall('run_command', { command: 'pwd > terminal-marker.txt; echo "Opened by the Local Cursor test. You can close this window."' }), {
    content: 'You ran it yourself, so I cannot see the result. What happened?'
  })
  await page.locator('.composer-input').fill('Run it')
  await page.locator('.composer-input').press('Enter')
  await page.waitForSelector('.approval')
  await page.locator('.approval').getByRole('button', { name: 'Open in Terminal' }).click()
  await page.waitForSelector('.send-button:not(.stop)', { timeout: 30000 })

  // Terminal can take a while to start when it was not running yet.
  const deadline = Date.now() + 90000
  while (!existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 250))
  check(existsSync(marker), 'the command ran in a terminal window')
  check(readFileSync(marker, 'utf8').trim().endsWith('project with space'), 'it ran in the project folder')
  const told = ollama.requests.at(-1).messages.filter((message) => message.role === 'tool').at(-1).content
  check(told.includes('terminal window') && told.includes('not visible to you'), 'the agent is told it cannot see the output')
  check((await page.locator('.tool .tool-summary').first().textContent()) === 'opened in Terminal', 'the chat shows the command was opened in Terminal')
  console.log('\nTerminal test passed.')
} catch (error) {
  failed = true
  console.error(`\nTerminal test FAILED: ${error.message}`)
  await page.screenshot({ path: path.join(runDir, 'failure.png') }).catch(() => {})
} finally {
  await app.close().catch(() => {})
  await ollama.close()
}
process.exit(failed ? 1 : 0)
