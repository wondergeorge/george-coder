// Makes the app's images from the logo in build/logo.png:
//
//   build/icon.png                    1024x1024 Mac app icon: the logo on a
//                                     light rounded square in the standard
//                                     macOS icon shape. electron-builder turns
//                                     it into the icon of the packaged app.
//   src/renderer/src/assets/logo.png  the logo alone, trimmed to its shape on
//                                     a transparent background, shown in the app.
//
// Run with: pnpm icon   (again after replacing build/logo.png)
const { app, BrowserWindow } = require('electron')
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '..')
const source = path.join(root, 'build/logo.png')
const iconFile = path.join(root, 'build/icon.png')
const logoFile = path.join(root, 'src/renderer/src/assets/logo.png')

// Runs inside a hidden page, where a canvas is available.
async function render(logoUrl) {
  const image = new Image()
  image.src = logoUrl
  await image.decode()

  const full = document.createElement('canvas')
  full.width = image.naturalWidth
  full.height = image.naturalHeight
  const fullContext = full.getContext('2d')
  fullContext.drawImage(image, 0, 0)
  const pixels = fullContext.getImageData(0, 0, full.width, full.height)
  const data = pixels.data

  // A logo saved on a solid background gets that background removed: every
  // pixel becomes the logo colour, as see-through as it was close to the background.
  if (data[3] > 250) {
    const background = [data[0], data[1], data[2]]
    const distance = (i) => Math.hypot(data[i] - background[0], data[i + 1] - background[1], data[i + 2] - background[2])
    let farthest = 0
    let colour = background
    for (let i = 0; i < data.length; i += 4) {
      const d = distance(i)
      if (d > farthest) {
        farthest = d
        colour = [data[i], data[i + 1], data[i + 2]]
      }
    }
    for (let i = 0; i < data.length; i += 4) {
      const alpha = farthest === 0 ? 0 : Math.min(1, distance(i) / farthest)
      data[i] = colour[0]
      data[i + 1] = colour[1]
      data[i + 2] = colour[2]
      data[i + 3] = Math.round(alpha * 255)
    }
    fullContext.putImageData(pixels, 0, 0)
  }

  // The box around the visible part of the logo.
  let left = full.width
  let top = full.height
  let right = -1
  let bottom = -1
  for (let y = 0; y < full.height; y++) {
    for (let x = 0; x < full.width; x++) {
      if (data[(y * full.width + x) * 4 + 3] > 8) {
        if (x < left) left = x
        if (x > right) right = x
        if (y < top) top = y
        if (y > bottom) bottom = y
      }
    }
  }
  if (right < 0) throw new Error('build/logo.png has nothing visible in it.')
  const width = right - left + 1
  const height = bottom - top + 1

  const drawLogo = (context, x, y, w, h) => {
    context.imageSmoothingEnabled = true
    context.imageSmoothingQuality = 'high'
    context.drawImage(full, left, top, width, height, x, y, w, h)
  }

  // The logo alone, at most 512px on its longer side.
  const scale = Math.min(1, 512 / Math.max(width, height))
  const logo = document.createElement('canvas')
  logo.width = Math.round(width * scale)
  logo.height = Math.round(height * scale)
  drawLogo(logo.getContext('2d'), 0, 0, logo.width, logo.height)

  // The Mac icon. Standard shape: an 824px rounded square centred on a 1024px canvas.
  const SIZE = 1024
  const BODY = 824
  const RADIUS = 186
  const MARK = 590
  const icon = document.createElement('canvas')
  icon.width = SIZE
  icon.height = SIZE
  const context = icon.getContext('2d')
  const offset = (SIZE - BODY) / 2
  const body = context.createLinearGradient(0, offset, 0, offset + BODY)
  body.addColorStop(0, '#ffffff')
  body.addColorStop(1, '#f0f0f3')
  context.save()
  context.shadowColor = 'rgba(0, 0, 0, 0.28)'
  context.shadowBlur = 26
  context.shadowOffsetY = 12
  context.fillStyle = body
  context.beginPath()
  context.roundRect(offset, offset, BODY, BODY, RADIUS)
  context.fill()
  context.restore()
  const fit = MARK / Math.max(width, height)
  const markWidth = width * fit
  const markHeight = height * fit
  drawLogo(context, (SIZE - markWidth) / 2, (SIZE - markHeight) / 2, markWidth, markHeight)

  return { icon: icon.toDataURL('image/png'), logo: logo.toDataURL('image/png'), logoSize: [logo.width, logo.height] }
}

const toBuffer = (dataUrl) => Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64')

app.dock?.hide()

app.whenReady().then(async () => {
  let exitCode = 0
  try {
    const logoUrl = `data:image/png;base64,${readFileSync(source).toString('base64')}`
    const window = new BrowserWindow({ show: false, width: 400, height: 300 })
    await window.loadURL('data:text/html,<html><body></body></html>')
    const result = await window.webContents.executeJavaScript(`(${render.toString()})(${JSON.stringify(logoUrl)})`)
    mkdirSync(path.dirname(logoFile), { recursive: true })
    writeFileSync(iconFile, toBuffer(result.icon))
    writeFileSync(logoFile, toBuffer(result.logo))
    console.log(`Wrote ${path.relative(root, iconFile)} (1024x1024)`)
    console.log(`Wrote ${path.relative(root, logoFile)} (${result.logoSize.join('x')})`)
  } catch (error) {
    console.error(error)
    exitCode = 1
  }
  app.exit(exitCode)
})
