// Installs the packaged AppImage for the current user and adds it to the
// desktop's application list. Run "pnpm package" on Linux first.
//
//   pnpm install-app
//
// A .deb in dist/ can instead be installed for every user with:
//   sudo apt install ./dist/local-cursor_*.deb
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function fail(message) {
  console.error(message)
  process.exit(1)
}

const dist = path.join(root, 'dist')
const images = existsSync(dist) ? readdirSync(dist).filter((name) => name.endsWith('.AppImage')) : []
if (images.length === 0) fail('No AppImage found in dist/. On Linux, run "pnpm package" first.')
const source = path.join(dist, images[0])

const home = os.homedir()
const binDir = path.join(home, '.local/bin')
const appDir = path.join(home, '.local/share/applications')
const iconDir = path.join(home, '.local/share/icons/hicolor/512x512/apps')
mkdirSync(binDir, { recursive: true })
mkdirSync(appDir, { recursive: true })
mkdirSync(iconDir, { recursive: true })

const target = path.join(binDir, 'local-cursor.AppImage')
copyFileSync(source, target)
chmodSync(target, 0o755)

const icon = path.join(root, 'build/icon.png')
if (existsSync(icon)) copyFileSync(icon, path.join(iconDir, 'local-cursor.png'))

const desktop = `[Desktop Entry]
Name=Local Cursor
Comment=A local coding agent that runs on Ollama
Exec=${target}
Icon=local-cursor
Terminal=false
Type=Application
Categories=Development;
StartupWMClass=local-cursor
`
writeFileSync(path.join(appDir, 'local-cursor.desktop'), desktop)
try {
  execFileSync('update-desktop-database', [appDir], { stdio: 'ignore' })
} catch {
  // The desktop picks the new file up on its own.
}

console.log(`Installed ${target}`)
console.log('Open it from the applications menu, or run: local-cursor.AppImage')
console.log('If the command is not found, add ~/.local/bin to PATH.')
