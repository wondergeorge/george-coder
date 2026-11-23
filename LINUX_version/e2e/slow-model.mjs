// Checks that a slow model is not cut off. On modest hardware a model can be
// silent for many minutes: before its first byte (loading, reading a long
// prompt) and while it writes a tool call (Ollama sends nothing until the call
// is complete). HTTP clients commonly give up after 5 silent minutes.
//
// This test waits through two silences of 5 minutes 20 seconds each, so it
// takes about 11 minutes and is not part of "pnpm e2e". Run: pnpm e2e:slow
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { startFakeOllama, toolCall } from './fake-ollama.mjs'
import { check, launchApp, makeRunDir } from './launch.mjs'

const SILENCE_MS = Number(process.env.SILENCE_SECONDS ?? 320) * 1000

const runDir = makeRunDir('slow')
const dataDir = path.join(runDir, 'data')
const project = path.join(runDir, 'project')
mkdirSync(project, { recursive: true })
mkdirSync(dataDir, { recursive: true })

const ollama = await startFakeOllama({ models: { coder: ['completion', 'tools'] } })
writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ settings: { ollamaHost: ollama.host } }))

const lastNotice = (page) => page.evaluate(() => [...document.querySelectorAll('.notice')].pop()?.textContent ?? '')
// The margin is wide because a window hidden for over 5 minutes only lets the test look once a minute.
const turnDone = (page) => page.waitForSelector('.send-button:not(.stop)', { timeout: SILENCE_MS + 180000 })
const send = async (page, text) => {
  await page.locator('.composer-input').fill(text)
  await page.locator('.composer-input').press('Enter')
  await page.waitForSelector('.send-button.stop')
}

let failed = false
const { app, page } = await launchApp({ dataDir, workspace: project })
try {
  await page.waitForFunction(() => document.querySelectorAll('.composer-bar .pill')[1]?.textContent?.includes('coder'), null, { timeout: 20000 })

  console.log(`Silent for ${SILENCE_MS / 1000}s while writing a tool call`)
  ollama.script.push(
    { content: 'Let me write the file:', silentMidMs: SILENCE_MS, ...toolCall('write_file', { path: 'index.html', content: '<h1>slow but done</h1>' }) },
    { content: 'Wrote it.' }
  )
  let started = Date.now()
  await send(page, 'Write a page')
  await page.waitForFunction(() => [...document.querySelectorAll('.message.assistant')].pop()?.textContent?.includes('Let me write the file:'))
  await page.waitForTimeout(3000)
  const workingText = await page.evaluate(() => document.querySelector('.working')?.textContent ?? '')
  await turnDone(page)
  let seconds = Math.round((Date.now() - started) / 1000)
  check(existsSync(path.join(project, 'index.html')), `the tool call arrived after ${seconds}s of waiting (notice: "${await lastNotice(page)}")`)
  check(/working/.test(workingText) && /\d+s/.test(workingText), `during the silence the chat showed that the model was still working ("${workingText}")`)

  console.log(`Silent for ${SILENCE_MS / 1000}s before the first byte`)
  ollama.script.push({ silentBeforeMs: SILENCE_MS, content: 'Sorry for the wait.' })
  started = Date.now()
  await send(page, 'Anything else?')
  await turnDone(page)
  seconds = Math.round((Date.now() - started) / 1000)
  const answer = await page.evaluate(() => [...document.querySelectorAll('.message.assistant')].pop()?.textContent ?? '')
  check(answer.includes('Sorry for the wait.'), `the answer arrived after ${seconds}s of waiting (notice: "${await lastNotice(page)}")`)

  console.log('\nSlow model test passed.')
} catch (error) {
  failed = true
  console.error(`\nSlow model test FAILED: ${error.message}`)
  await page.screenshot({ path: path.join(runDir, 'failure.png') }).catch(() => {})
} finally {
  await app.close().catch(() => {})
  await ollama.close()
}
process.exit(failed ? 1 : 0)
