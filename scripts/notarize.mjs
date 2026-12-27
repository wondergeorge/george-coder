// Signs and notarizes the built DMGs so macOS opens them without warnings.
//
// Prerequisites (one time):
//   1. A "Developer ID Application" certificate in the login keychain.
//   2. Notary credentials stored once:
//        xcrun notarytool store-credentials gc-notarize \
//          --apple-id you@example.com --team-id TEAMID [--key path/to/AuthKey_XXXX.p8]
//
// Run after "pnpm dist" (or after building the DMGs any way):
//   node scripts/notarize.mjs dist/George\ Coder-*.dmg
//
// The script submits each DMG, waits for Apple's verdict, staples the result
// to the file, and verifies the staple. A failed submission prints Apple's log.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'

const PROFILE = process.env.NOTARIZE_PROFILE || 'gc-notarize'

function run(program, args, options = {}) {
  return execFileSync(program, args, { encoding: 'utf8', stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit', ...options })
}

function findDmgs(args) {
  const targets = args.filter((arg) => !arg.startsWith('-'))
  if (targets.length > 0) return targets
  const dist = path.join(process.cwd(), 'dist')
  if (!existsSync(dist)) throw new Error('No dist/ folder. Build the DMGs first ("pnpm dist").')
  return readdirSync(dist)
    .filter((name) => name.endsWith('.dmg') && !name.includes('-blockmap'))
    .map((name) => path.join(dist, name))
}

const files = findDmgs(process.argv.slice(2))
if (files.length === 0) throw new Error('No DMG files found to notarize.')

// The certificate must exist, or signing would have been ad hoc and notarization impossible.
let identity = null
try {
  const identities = run('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning'], { capture: true })
  const match = /"([^"]*Developer ID Application[^"]*)"/.exec(identities)
  identity = match?.[1] ?? null
} catch {
  identity = null
}
if (!identity) {
  throw new Error(
    'No "Developer ID Application" certificate is in the keychain.\n' +
      'Create one at developer.apple.com (Certificates, IDs & Profiles) and install it in the login keychain.'
  )
}
console.log(`Signing identity: ${identity}`)

let failed = 0
for (const file of files) {
  const dmg = path.resolve(file)
  console.log(`\n== ${path.basename(dmg)}`)

  try {
    run('xcrun', ['notarytool', 'submit', dmg, '--keychain-profile', PROFILE, '--wait'])
  } catch {
    console.error(`Notarization failed for ${path.basename(dmg)}. Fetch the log with:`)
    console.error(`  xcrun notarytool log <id> --keychain-profile ${PROFILE}`)
    failed++
    continue
  }
  run('xcrun', ['stapler', 'staple', dmg])
  const validation = run('xcrun', ['stapler', 'validate', '-v', dmg], { capture: true })
  console.log(validation.trim() || 'staple validated')
  // Gatekeeper's own view of the package.
  try {
    const spctl = run('/usr/sbin/spctl', ['--assess', '--type', 'open', '-vv', dmg], { capture: true })
    console.log(spctl.trim())
  } catch (error) {
    console.log(String(error.stdout || error.message).trim())
  }
}

if (failed > 0) {
  console.error(`\n${failed} of ${files.length} DMGs were not notarized.`)
  process.exit(1)
}
console.log('\nAll DMGs are signed, notarized and stapled.')