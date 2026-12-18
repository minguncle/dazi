import { extname } from 'node:path'
import JSZip from 'jszip'
import { JSDOM } from 'jsdom'
import { extractText, getMeta } from 'unpdf'
import { convertStaticHtml, decodeHtml } from './static-html.mjs'
import { DEFAULT_LOCALE, appError, t } from './i18n/index.mjs'

const MB = 1024 * 1024
// UNSUPPORTED is the code this refusal has always had (callers tell it from the others by it).
const unsupported = () => appError('UNSUPPORTED', 400)
const MAX_SIZE = 50 * 1024 * 1024
// A deck or report full of pictures may be large; only the XML that is read for text counts toward the zip-bomb limit.
const MAX_PARSE = 200 * 1024 * 1024
// Converting a page builds its DOM in memory, many times its size: past this it is not converted at all.
export const MAX_HTML_PARSE = 5 * 1024 * 1024

function xmlParagraphs(xml, paragraphTag) {
  const dom = new JSDOM(xml, { contentType: 'text/xml' })
  try { return [...dom.window.document.getElementsByTagName(paragraphTag)].map(p => p.textContent || '') } finally { dom.window.close() }
}
const xmlText = (xml, tag) => xmlParagraphs(xml, tag).join('\n')

/**
 * Local extraction only: no macros, scripts, links or external XML resources are executed. `bodyOnly`: the caller
 * files the text under a title and a line about the original of its own (Dazi's import, a message's attachment), so a
 * web page comes back without its file name as a heading and without the line saying where it came from. `locale`: the
 * language of the words the text gets of its own (a slide's heading), the language of whoever files it.
 */
export async function parseFile(buffer, name, { bodyOnly = false, locale = DEFAULT_LOCALE } = {}) {
  if (buffer.length > MAX_PARSE) throw appError('FILE_PARSE_TOO_LARGE', 400, { max: MAX_PARSE / MB })
  const ext = extname(name).toLowerCase()
  if (['.txt', '.md', '.csv', '.json'].includes(ext)) return buffer.toString('utf8')
  if (['.html', '.htm'].includes(ext)) {
    if (buffer.length > MAX_HTML_PARSE) throw appError('FILE_HTML_TOO_LARGE', 400, { max: MAX_HTML_PARSE / MB })
    // Only the whole page is used here, never parts of it.
    const converted = convertStaticHtml(decodeHtml(buffer), bodyOnly ? { filename: name, split: false, locale } : { title: name, split: false, locale })
    return bodyOnly ? converted.content : converted.markdown
  }
  if (ext === '.pdf') return (await extractText(new Uint8Array(buffer), { mergePages: true })).text
  if (!['.docx', '.pptx', '.xlsx'].includes(ext)) throw unsupported()
  const zip = await JSZip.loadAsync(buffer)
  let expanded = 0
  for (const file of Object.values(zip.files)) {
    if (/\/(media|embeddings)\//.test(file.name)) continue
    expanded += Number(file._data?.uncompressedSize || 0)
    if (expanded > MAX_SIZE) throw appError('FILE_PARSE_UNZIPPED_TOO_LARGE', 400, { max: MAX_SIZE / MB })
  }
  if (ext === '.docx') {
    const file = zip.file('word/document.xml')
    if (!file) throw appError('FILE_WORD_INVALID', 400)
    return xmlText(await file.async('string'), 'w:p')
  }
  if (ext === '.pptx') {
    const files = Object.keys(zip.files).filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a,b) => Number(a.match(/slide(\d+)/)[1]) - Number(b.match(/slide(\d+)/)[1]))
    return (await Promise.all(files.map(async (n, i) => `## ${t(locale, 'files.parse.slide', { number: i + 1 })}\n\n${xmlText(await zip.file(n).async('string'), 'a:p')}`))).join('\n\n')
  }
  const shared = zip.file('xl/sharedStrings.xml')
  const strings = shared ? xmlParagraphs(await shared.async('string'), 'si') : []
  const result = []
  for (const n of Object.keys(zip.files).filter(n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort()) {
    const dom = new JSDOM(await zip.file(n).async('string'), { contentType: 'text/xml' })
    try {
      result.push(`## ${n.split('/').at(-1)}`)
      for (const row of dom.window.document.querySelectorAll('row')) {
        result.push([...row.querySelectorAll('c')].map(cell => {
          const value = cell.querySelector('v')?.textContent || cell.querySelector('is')?.textContent || ''
          return `${cell.getAttribute('r')}: ${cell.getAttribute('t') === 's' ? strings[Number(value)] || '' : value}`
        }).join(' | '))
      }
    } finally { dom.window.close() }
  }
  return result.join('\n')
}


// Only producer fields count. Document text, author names in the body and ordinary browser printing do not.
export async function programGenerated(file) {
  if (!file?.buffer || file.archive) return false
  const marked = value => /\b(?:python-docx|python-pptx|pptxgenjs|reportlab|headlesschrome|chrome headless|puppeteer|playwright|wkhtmltopdf|weasyprint|fpdf|pdfkit)\b/i.test(value)
  try {
    if (/\.pdf$/i.test(file.name)) {
      const { info } = await getMeta(new Uint8Array(file.buffer))
      return marked(info.Producer) || marked(info.Creator)
    }
    if (/\.(docx|pptx)$/i.test(file.name)) {
      const zip = await JSZip.loadAsync(file.buffer)
      for (const path of ['docProps/core.xml', 'docProps/app.xml']) {
        const part = zip.file(path)
        if (!part || !(part._data?.uncompressedSize <= 256 * 1024)) continue
        const xml = await part.async('string')
        if ([...xml.matchAll(/<(?:\w+:)?(?:creator|lastModifiedBy|Application|description)\b[^>]*>([^<]*)</gi)].some(m => marked(m[1]))) return true
      }
    }
  } catch { /* Metadata is optional. */ }
  return false
}
