// Copies the packaged app to the Applications folder (or another folder) and
// signs it there. Run "pnpm package" first.
//
//   pnpm install-app              -> /Applications/Local Cursor.app
//   pnpm install-app --to DIR     -> DIR/Local Cursor.app
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const APP_NAME = 'Local Cursor.app'
const BUNDLE_ID = 'local.cursor.agent'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const args = process.argv.slice(2)
const toIndex = args.indexOf('--to')
const targetDir = path.resolve(toIndex >= 0 && args[toIndex + 1] ? args[toIndex + 1] : '/Applications')

function fail(message) {
  console.error(message)
  process.exit(1)
}

const run = (command, commandArgs) => execFileSync(command, commandArgs, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' })

const dist = path.join(root, 'dist')
const builds = existsSync(dist)
  ? readdirSync(dist)
      .filter((name) => name.startsWith('mac'))
      .map((name) => path.join(dist, name, APP_NAME))
      .filter((candidate) => existsSync(candidate))
  : []
if (builds.length === 0) fail('No packaged app found in dist/. Run "pnpm package" first.')
const source = builds[0]

if (!existsSync(targetDir)) fail(`The folder ${targetDir} does not exist.`)
const target = path.join(targetDir, APP_NAME)

if (existsSync(target)) {
  // Only an earlier copy of this same app is replaced, never something else with the same name.
  let existingId = ''
  try {
    existingId = run('/usr/bin/defaults', ['read', path.join(target, 'Contents/Info'), 'CFBundleIdentifier']).trim()
  } catch {
    existingId = ''
  }
  if (existingId !== BUNDLE_ID) fail(`${target} exists and is not an earlier copy of this app, so it was left alone. Remove it yourself, or use --to.`)
  rmSync(target, { recursive: true, force: true })
}

try {
  // Copy without Finder metadata, then sign: the signature must be made where the app will live.
  run('/usr/bin/ditto', ['--norsrc', '--noextattr', '--noqtn', source, target])
  run('/usr/bin/xattr', ['-cr', target])
  run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', target])
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', target])
} catch (error) {
  fail(`Installing failed: ${(error.stderr || error.message || '').toString().trim()}`)
}

console.log(`Installed ${target}`)
console.log(`Open it from Launchpad or Finder, or run: open "${target}"`)
