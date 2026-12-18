// Redraws the pictures in server/skill-assets/reactions (see the README there). Not part of the build: run it by hand
// when a face is added or the lettering changes, in a folder where @resvg/resvg-js and sharp are installed:
//   node reaction-art.mjs <checkout of microsoft/fluentui-emoji> <SourceHanSansCN-Bold.otf> <output folder>
// Faces: the Fluent Emoji "Color" drawing, 96×96. Word tags: only the letters' shape, white on clear, 64 high and as wide
// as the word needs — the panel fills it with the tag's colour. After adding a word, copy the width ÷ height it prints
// into the [data-art] rules of server/panel-page/css/040-tasks-pills.css.
import { Resvg } from '@resvg/resvg-js'
import sharp from 'sharp'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const [fluent, fontFile, out] = process.argv.slice(2)
const FACES = {
  thumbs: 'Thumbs up/Default/Color/thumbs_up_color_default.svg', love: 'Smiling face with heart-eyes/Color/smiling_face_with_heart-eyes_color.svg',
  salute: 'Saluting face/Color/saluting_face_color.svg', joy: 'Face with tears of joy/Color/face_with_tears_of_joy_color.svg',
  melt: 'Melting face/Color/melting_face_color.svg',
  // No longer offered, still drawn where older clients put them on:
  party: 'Party popper/Color/party_popper_color.svg', eyes: 'Eyes/Color/eyes_color.svg',
  muscle: 'Flexed biceps/Default/Color/flexed_biceps_color_default.svg', smile: 'Grinning face with smiling eyes/Color/grinning_face_with_smiling_eyes_color.svg',
}
const WORDS = { ok: 'OK', shoudao: '收到', gaoding: '搞定', xiexie: '谢谢', 666: '666' }
// INK: how much of the height the letters fill. Digits are all full height, so 666 is set a little lower to weigh the same.
const HEIGHT = 64, INK = 0.84, INK_OF = { 666: 0.76 }, LEAN = 8, TRACKING = -0.02

for (const [name, file] of Object.entries(FACES)) {
  const png = new Resvg(readFileSync(join(fluent, 'assets', file), 'utf8'), { fitTo: { mode: 'width', value: 96 } }).render().asPng()
  await sharp(png).webp({ lossless: true }).toFile(join(out, `${name}.webp`))
}
for (const [name, text] of Object.entries(WORDS)) {
  // Drawn large, leaning a little to the right, then cut to the ink and scaled so the letters fill INK of the height.
  const size = 200
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size * 4}" height="${size * 2}"><g transform="translate(${size * 0.6} ${size * 1.35}) skewX(${-LEAN})">` +
    `<text font-family="Source Han Sans CN" font-weight="700" font-size="${size}" letter-spacing="${TRACKING * size}" fill="#fff">${text}</text></g></svg>`
  const drawn = new Resvg(svg, { font: { fontFiles: [fontFile], loadSystemFonts: false, defaultFontFamily: 'Source Han Sans CN' } }).render().asPng()
  const { data, info } = await sharp(drawn).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  let left = info.width, top = info.height, right = -1, bottom = -1
  for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) {
    if (data[(y * info.width + x) * 4 + 3] <= 8) continue
    left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y)
  }
  const ink = Math.round(HEIGHT * (INK_OF[name] ?? INK)), width = Math.round((right - left + 1) * ink / (bottom - top + 1)), pad = Math.round(HEIGHT * 0.04)
  const letters = await sharp(drawn).extract({ left, top, width: right - left + 1, height: bottom - top + 1 }).resize(width, ink, { kernel: 'lanczos3' }).png().toBuffer()
  await sharp({ create: { width: width + pad * 2, height: HEIGHT, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 0 } } })
    .composite([{ input: letters, left: pad, top: Math.round((HEIGHT - ink) / 2) }]).webp({ lossless: true }).toFile(join(out, `${name}.webp`))
  console.log(name, 'width ÷ height =', ((width + pad * 2) / HEIGHT).toFixed(4))
}
