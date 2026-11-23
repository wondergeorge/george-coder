// electron-builder hook, run once the .app folder is assembled.
//
// The app is signed "ad hoc": a local signature that needs no certificate.
// Apple Silicon Macs refuse to start an app whose signature does not match
// its contents, and assembling the app changes the contents. No Developer ID
// is used, so the app is meant for this Mac; other Macs would warn about it.
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const run = (program, args) => execFileSync(program, args, { stdio: 'inherit' })

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return
  const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)

  // Signing fails when files carry Finder metadata, and in some folders (synced
  // ones, for example) macOS puts that metadata back within moments of it being
  // cleared. So a clean copy is signed in the temp folder and then copied back.
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-cursor-sign-'))
  const staged = path.join(workDir, path.basename(appPath))
  try {
    run('/usr/bin/ditto', ['--norsrc', '--noextattr', '--noqtn', appPath, staged])
    run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', staged])
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', staged])
    fs.rmSync(appPath, { recursive: true, force: true })
    run('/usr/bin/ditto', [staged, appPath])
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true })
  }
  // Not "--strict" here: metadata that macOS re-adds in the output folder would fail
  // the strict check. "pnpm install-app" copies the app to /Applications and checks it strictly there.
  run('/usr/bin/codesign', ['--verify', '--deep', appPath])
  console.log(`  • signed ad hoc  ${appPath}`)
}
