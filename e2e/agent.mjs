// Drives a real agent turn against the local Ollama and reports what happened.
//
//   node e2e/agent.mjs --mode develop --prompt "Build a ..." [options]
//
// Options:
//   --mode plan|develop|debug   mode to send the message in (default develop)
//   --prompt TEXT               the message
//   --run DIR                   reuse a run folder (keeps the project, chats and settings)
//   --approve run|always|reject|terminal   answer for command approval cards (default run)
//   --image FILE                attach an image to the message
//   --build-plan                press "Build this plan" instead of sending a message
//   --timeout SECONDS           give up after this long (default 900)
//   --name NAME                 prefix for the screenshots (default the mode)
//   --show                      show the window while it runs
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { launchApp, makeRunDir } from './launch.mjs'

function parseArgs(argv) {
  const options = { mode: 'develop', approve: 'run', timeout: 900 }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--build-plan') options.buildPlan = true
    else if (arg === '--show') options.show = true
    else if (arg.startsWith('--')) options[arg.slice(2)] = argv[++i]
  }
  options.timeout = Number(options.timeout)
  return options
}

const options = parseArgs(process.argv.slice(2))
if (!options.prompt && !options.buildPlan) {
  console.error('Give a --prompt, or --build-plan.')
  process.exit(2)
}

const runDir = options.run ? path.resolve(options.run) : makeRunDir('agent')
const dataDir = path.join(runDir, 'data')
const project = path.join(runDir, 'project')
mkdirSync(project, { recursive: true })
const name = options.name ?? options.mode
const APPROVE_BUTTON = { run: 'Run', always: 'Always allow', reject: 'Reject', terminal: 'Open in Terminal' }[options.approve]

console.log(`Run folder: ${runDir}`)
const { app, page, problems } = await launchApp({ dataDir, workspace: project, hidden: !options.show })
let exitCode = 0

try {
  await page.waitForSelector('.composer')
  // Wait until the model list has loaded and a model is selected.
  await page.waitForFunction(() => {
    const pill = document.querySelectorAll('.composer-bar .pill')[1]
    return pill && !/Loading models|No model|not reachable/.test(pill.textContent ?? '')
  }, null, { timeout: 30000 })
  const model = (await page.locator('.composer-bar .pill').nth(1).textContent()).trim()
  console.log(`Model: ${model}`)

  const started = Date.now()
  if (options.buildPlan) {
    await page.getByRole('button', { name: 'Build this plan' }).click()
  } else {
    const label = { plan: 'Plan', develop: 'Develop', debug: 'Debug' }[options.mode]
    if (!label) throw new Error(`Unknown mode: ${options.mode}`)
    await page.locator('.composer-bar .dropdown').first().locator('button').first().click()
    await page.getByRole('menuitemradio', { name: new RegExp(`^${label}`) }).click()
    if (options.image) {
      await page.locator('.composer input[type=file]').setInputFiles(path.resolve(options.image))
      await page.waitForSelector('.attachment img')
    }
    await page.locator('.composer-input').fill(options.prompt)
    if (options.image) await page.screenshot({ path: path.join(runDir, `${name}-0-composed.png`) })
    await page.locator('.composer-input').press('Enter')
  }
  await page.waitForSelector('.send-button.stop', { timeout: 15000 })

  // Follow the turn: print each tool call once, and answer approval cards.
  let seenTools = 0
  let approvals = 0
  let midShot = false
  for (;;) {
    const state = await page.evaluate(() => ({
      running: !!document.querySelector('.send-button.stop'),
      tools: [...document.querySelectorAll('.tool .tool-label')].map((element) => element.textContent?.trim() ?? ''),
      approval: !!document.querySelector('.approval')
    }))
    for (; seenTools < state.tools.length; seenTools++) console.log(`  [${Math.round((Date.now() - started) / 1000)}s] ${state.tools[seenTools]}`)
    if (state.approval) {
      if (approvals === 0) await page.screenshot({ path: path.join(runDir, `${name}-1-approval.png`) })
      approvals++
      const command = (await page.locator('.approval .command-block').first().textContent()) ?? ''
      console.log(`  approval asked for: ${command.trim()} -> ${APPROVE_BUTTON}`)
      await page.locator('.approval').first().getByRole('button', { name: new RegExp(`^${APPROVE_BUTTON}`) }).click()
      await page.waitForTimeout(300)
      continue
    }
    if (!midShot && state.tools.length >= 2 && state.running) {
      midShot = true
      await page.screenshot({ path: path.join(runDir, `${name}-2-working.png`) })
    }
    if (!state.running) break
    if (Date.now() - started > options.timeout * 1000) {
      console.log('  timeout reached, pressing Stop')
      await page.locator('.send-button.stop').click()
      await page.waitForSelector('.send-button:not(.stop)', { timeout: 20000 })
      exitCode = 3
      break
    }
    await page.waitForTimeout(500)
  }
  const seconds = Math.round((Date.now() - started) / 1000)
  await page.waitForTimeout(600)
  await page.screenshot({ path: path.join(runDir, `${name}-3-done.png`) })

  // Scroll through the chat for a full record.
  const pages = await page.evaluate(() => {
    const scroller = document.querySelector('.chat-scroll')
    return Math.ceil(scroller.scrollHeight / scroller.clientHeight)
  })
  for (let index = 0; index < Math.min(pages, 6); index++) {
    await page.evaluate((i) => {
      const scroller = document.querySelector('.chat-scroll')
      scroller.scrollTop = i * scroller.clientHeight * 0.9
    }, index)
    await page.waitForTimeout(250)
    await page.screenshot({ path: path.join(runDir, `${name}-4-scroll-${index}.png`) })
  }

  const summary = await page.evaluate(() => ({
    notices: [...document.querySelectorAll('.notice')].map((element) => element.textContent?.trim()),
    toolErrors: [...document.querySelectorAll('.tool.tool-error .tool-label')].map((element) => element.textContent?.trim()),
    screenshots: document.querySelectorAll('.tool-images img').length,
    changedFiles: [...document.querySelectorAll('.changes:last-of-type .changes-path')].map((element) => element.textContent?.trim()),
    buildPlanButton: !!document.querySelector('.plan-actions'),
    lastAnswer: [...document.querySelectorAll('.message.assistant')].pop()?.textContent?.trim().slice(0, 1500) ?? '',
    context: document.querySelector('.context-meter')?.textContent ?? ''
  }))
  console.log(`\nFinished in ${seconds}s. Tool calls: ${seenTools}. Approvals asked: ${approvals}.`)
  console.log(`Notices: ${JSON.stringify(summary.notices)}`)
  console.log(`Tool errors: ${JSON.stringify(summary.toolErrors)}`)
  console.log(`Screenshots taken by the agent: ${summary.screenshots}`)
  console.log(`Changed files (last turn): ${JSON.stringify(summary.changedFiles)}`)
  console.log(`"Build this plan" offered: ${summary.buildPlanButton}`)
  console.log(`Context meter: ${summary.context}`)
  console.log(`Window errors: ${JSON.stringify(problems)}`)
  console.log(`Project files: ${existsSync(project) ? readdirSync(project, { recursive: true }).filter((file) => !String(file).includes('node_modules')).join(', ') : ''}`)
  console.log(`\nLast answer:\n${summary.lastAnswer}`)
} catch (error) {
  exitCode = 1
  console.error(`FAILED: ${error.stack ?? error}`)
  await page.screenshot({ path: path.join(runDir, `${name}-failure.png`) }).catch(() => {})
} finally {
  await app.close().catch(() => {})
}

// The saved chat is the full record of what the model was told and what it did.
const chatsDir = path.join(dataDir, 'chats')
if (existsSync(chatsDir)) {
  for (const id of readdirSync(chatsDir)) {
    const file = path.join(chatsDir, id, 'chat.json')
    if (existsSync(file)) {
      const chat = JSON.parse(readFileSync(file, 'utf8'))
      console.log(`\nSaved chat ${id}: ${chat.items.length} items, ${chat.messages.length} model messages, title "${chat.meta.title}"`)
    }
  }
}
process.exit(exitCode)
