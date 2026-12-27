// electron-builder hook, run once the .app folder is assembled.
//
// Two modes:
// 1. A "Developer ID Application" certificate is available (or CSC_NAME names
//    an identity): the app is signed with it, with the hardened runtime and a
//    timestamp, so it can be notarized. Nested code (Electron helpers,
//    frameworks, binaries) is signed first, inside out, each with the
//    entitlements it needs.
// 2. No certificate: the app is signed "ad hoc", a local signature that needs
//    no certificate. Apple Silicon Macs refuse to start an app whose signature
//    does not match its contents, and assembling the app changes them. An ad
//    hoc app is meant for the Mac that built it; other Macs would warn.
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const run = (program, args) => execFileSync(program, args, { stdio: 'inherit' })
const quiet = (program, args) => execFileSync(program, args, { encoding: 'utf8' })

/** The identity to sign with: CSC_NAME when set, else a Developer ID certificate. */
function findIdentity() {
  if (process.env.CSC_NAME) return process.env.CSC_NAME
  try {
    const identities = quiet('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning'])
    const match = /"([^"]*Developer ID Application[^"]*)"/.exec(identities)
    return match ? match[1] : null
  } catch {
    return null
  }
}

/** Every Mach-O or bundle inside the app that needs its own signature. */
function collectNested(appPath) {
  const found = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name.endsWith('.app') || entry.name.endsWith('.framework') || entry.name.endsWith('.xpc')) {
          found.push(full)
        } else {
          walk(full)
        }
      } else if (entry.isFile()) {
        const head = fs.readFileSync(full).subarray(0, 4)
        // Mach-O: 32/64-bit little or big endian, and fat binaries.
        if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca].includes(head.readUInt32BE(0))) {
          found.push(full)
        }
      }
    }
  }
  walk(appPath)
  return found
}

const ENTITLEMENTS_DIR = path.join(__dirname)

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return
  const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)

  // Signing fails when files carry Finder metadata, and in some folders (synced
  // ones, for example) macOS puts that metadata back within moments of it being
  // cleared. So a clean copy is signed in the temp folder and then copied back.
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-cursor-sign-'))
  const staged = path.join(workDir, path.basename(appPath))
  const identity = findIdentity()
  try {
    run('/usr/bin/ditto', ['--norsrc', '--noextattr', '--noqtn', appPath, staged])
    if (identity) {
      console.log(`  • signing with ${identity}`)
      const flags = ['--force', '--options', 'runtime', '--timestamp']
      // Nested code first: Electron helper apps need the JIT and memory entitlements.
      for (const nested of collectNested(staged)) {
        const args = ['--sign', identity, ...flags]
        if (nested.endsWith('.app')) args.push('--entitlements', path.join(ENTITLEMENTS_DIR, 'entitlements.helper.plist'))
        run('/usr/bin/codesign', [...args, nested])
      }
      run('/usr/bin/codesign', ['--sign', identity, ...flags, '--entitlements', path.join(ENTITLEMENTS_DIR, 'entitlements.mac.plist'), staged])
      run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--entitlements', path.join(ENTITLEMENTS_DIR, 'entitlements.mac.plist'), staged])
    } else {
      console.log('  • no Developer ID certificate found, signing ad hoc')
      run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', staged])
      run('/usr/bin/codesign', ['--verify', '--deep', '--strict', staged])
    }
    fs.rmSync(appPath, { recursive: true, force: true })
    run('/usr/bin/ditto', [staged, appPath])
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true })
  }
  // Not "--strict" here: metadata that macOS re-adds in the output folder would fail
  // the strict check. "pnpm install-app" copies the app to /Applications and checks it strictly there.
  run('/usr/bin/codesign', ['--verify', '--deep', appPath])
  console.log(`  • signed  ${appPath}`)
}