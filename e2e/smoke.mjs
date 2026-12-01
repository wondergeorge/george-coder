// Checks the app's own UI without needing a model: start-up, file tree, file
// viewer, live tree updates, mode and model menus, and settings.
// Run with "pnpm e2e" after "pnpm build". Screenshots land in e2e/.tmp/.
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { check, launchApp, makePng, makeRunDir } from './launch.mjs'

const runDir = makeRunDir('smoke')
const dataDir = path.join(runDir, 'data')
const project = path.join(runDir, 'project')
mkdirSync(path.join(project, 'src'), { recursive: true })
writeFileSync(path.join(project, 'README.md'), '# Demo project\n\nUsed by the smoke test.\n')
writeFileSync(path.join(project, 'src/app.ts'), 'export function greet(name: string): string {\n  return `Hello, ${name}`\n}\n')
writeFileSync(path.join(project, 'data.json'), '{ "answer": 42 }\n')
writeFileSync(path.join(project, 'logo.png'), makePng(240, 160, [83, 132, 245]))

const shot = (page, name) => page.screenshot({ path: path.join(runDir, name) })
let failed = false

try {
  console.log('Start without a project')
  {
    const { app, page, problems } = await launchApp({ dataDir })
    await page.waitForSelector('.welcome-card')
    check(await page.getByRole('button', { name: 'Open a project folder' }).isVisible(), 'welcome screen offers to open a folder')
    await shot(page, '01-welcome.png')
    check(problems.length === 0, `no errors in the window (${problems.join(' | ') || 'none'})`)
    await app.close()
  }

  console.log('Start with a project')
  const { app, page, problems } = await launchApp({ dataDir, workspace: project })
  try {
    await page.waitForSelector('.tree-row')
    const names = await page.locator('.tree-name').allTextContents()
    check(names.includes('README.md') && names.includes('src') && names.includes('logo.png'), `file tree lists the project (${names.join(', ')})`)
    check(names.indexOf('src') < names.indexOf('README.md'), 'folders are listed before files')
    check(await page.locator('.chat-empty').isVisible(), 'an empty chat is ready')

    await page.locator('.tree-row', { hasText: 'src' }).click()
    await page.locator('.tree-row', { hasText: 'app.ts' }).click()
    await page.waitForSelector('.viewer-editor .view-lines', { timeout: 20000 })
    await page.waitForFunction(() => document.querySelector('.viewer-editor .view-lines')?.textContent?.includes('greet'))
    check(true, 'a code file opens in the read-only viewer')
    // Syntax colours come from Monaco's tokenizer; more than one colour class means it is running.
    await page.waitForFunction(() => new Set([...document.querySelectorAll('.viewer-editor .view-lines span span')].map((el) => el.className)).size > 1)
    check(true, 'code is syntax highlighted')
    await page.locator('.viewer-editor .view-lines').click()
    await page.keyboard.type('zzz')
    const afterTyping = await page.locator('.viewer-editor .view-lines').textContent()
    check(!afterTyping.includes('zzz'), 'typing in the viewer changes nothing')
    await shot(page, '02-code-viewer.png')

    await page.locator('.tree-row', { hasText: 'data.json' }).click()
    await page.waitForFunction(() => document.querySelector('.viewer-editor .view-lines')?.textContent?.includes('answer'))
    check(true, 'switching files updates the viewer')

    await page.locator('.tree-row', { hasText: 'logo.png' }).click()
    await page.waitForSelector('.viewer-image img')
    const imageLoaded = await page.waitForFunction(() => {
      const img = document.querySelector('.viewer-image img')
      return img && img.complete && img.naturalWidth === 240
    })
    check(!!imageLoaded, 'an image file is shown as an image')

    writeFileSync(path.join(project, 'added-later.txt'), 'made while the app was open\n')
    await page.locator('.tree-row', { hasText: 'added-later.txt' }).waitFor({ timeout: 10000 })
    check(true, 'a file created on disk appears in the tree by itself')

    await page.locator('.composer-bar .dropdown').first().locator('button').first().click()
    await page.getByRole('menuitemradio', { name: /Plan/ }).click()
    check((await page.locator('.composer-bar .pill').first().textContent()).includes('Plan'), 'mode can be switched to Plan')
    await page.locator('.composer-bar .dropdown').first().locator('button').first().click()
    await page.waitForSelector('.menu-list')
    const modes = await page.locator('.menu-list .menu-item-title').allTextContents()
    check(modes.join(',') === 'Plan,Develop,Debug', `mode menu offers Plan, Develop and Debug (${modes.join(', ')})`)
    await shot(page, '03-mode-menu.png')
    await page.getByRole('menuitemradio', { name: /Develop/ }).click()

    await page.locator('.composer-bar .dropdown').nth(1).locator('button').first().click()
    await page.waitForSelector('.menu-list')
    await page.waitForFunction(() => !document.querySelector('.menu-footer .link-button')?.hasAttribute('disabled'))
    const modelCount = await page.locator('.menu-list [role=menuitemradio]').count()
    const ollamaError = await page.locator('.menu-note.error').count()
    check(modelCount > 0 || ollamaError > 0 || (await page.locator('.menu-note').count()) > 0, `model menu shows ${modelCount} model(s) or explains why there are none`)
    await shot(page, '04-model-menu.png')
    await page.keyboard.press('Escape')
    await page.locator('.chat-title').click()

    await page.getByRole('button', { name: 'Settings' }).click()
    await page.waitForSelector('.settings-page')
    const labels = await page.locator('.settings-page .field-label').allTextContents()
    check(labels.includes('Context size') && labels.includes('Model for images'), `settings show ${labels.join(', ')}`)
    await shot(page, '05-settings.png')
    await page.getByRole('button', { name: 'Close settings' }).click()

    check(problems.length === 0, `no errors in the window (${problems.join(' | ') || 'none'})`)
  } catch (error) {
    await shot(page, 'failure.png').catch(() => {})
    throw error
  } finally {
    await app.close()
  }
  console.log(`\nSmoke test passed. Screenshots: ${runDir}`)
} catch (error) {
  failed = true
  console.error(`\nSmoke test FAILED: ${error.message}\nScreenshots: ${runDir}`)
}
process.exit(failed ? 1 : 0)
