// A web page kept as an entry's original, shown in the panel the way it looks. Three walls stand between the page and
// the person reading it:
// 1. The page is cleaned down to a list of harmless tags and attributes: no script, no frame, no form that could send
//    anything, no base or refresh that could move it, nothing fetched from anywhere.
// 2. What comes out is parsed again the way a browser parses it, and checked against that same list. A page the
//    cleaner and a browser would read differently (a </style/ ending, a <style> inside <svg>) is not shown at all.
// 3. It is served sandboxed without scripts in an origin of its own (HTML_PREVIEW_CSP), and the panel frames it with a
//    sandbox of its own, so even what got past the first two could not run, reach the panel or leave the frame.
// Cleaning runs in a worker thread with a time and memory limit of its own (htmlPreviewIsolated): a page built to be
// slow to clean costs that thread, never the server.
import { extname } from 'node:path'
import { Worker } from 'node:worker_threads'
import { JSDOM } from 'jsdom'
import sanitizeHtml from 'sanitize-html'
import { decodeHtml } from './static-html.mjs'

/** Larger pages are only offered for download: cleaning one holds all of it in memory at once. */
export const MAX_HTML_PREVIEW = 2 * 1024 * 1024

// No allow-scripts and no allow-same-origin: the page runs nothing and belongs to no site. Links open in a tab of their
// own. Styles, pictures and fonts come from the page itself only: an outside address would tell its owner who read the
// page and when, or have the reader's browser call an address inside the company.
export const HTML_PREVIEW_CSP = "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'"

export const isHtmlName = name => ['.html', '.htm'].includes(extname(String(name ?? '')).toLowerCase())
export const isHtmlPreviewable = (name, size) => isHtmlName(name) && Number.isFinite(Number(size)) && Number(size) >= 0 && Number(size) <= MAX_HTML_PREVIEW

/**
 * A page the cleaner and a browser read differently, or one too large or slow to clean: shown as a download only.
 * `reason` says which (`odd`, `tooLarge`, `tooComplex`): the reader is told it in their language by the code that
 * shows the page (PREVIEW_REFUSALS); the message is English, for the log, and what was wrong (`detail`) is for the log too.
 */
export class PreviewRefused extends Error {
  constructor(reason = 'odd', detail = '') {
    const known = Object.hasOwn(PREVIEW_REFUSALS, reason) ? reason : 'odd'
    super(`preview refused: ${known}`)
    this.reason = known
    if (detail) this.detail = detail
  }
}
/** Each refusal's error code (files.json): what the reader is told, and the one code clients may act on. */
export const PREVIEW_REFUSALS = Object.freeze({ odd: 'FILE_PREVIEW_REFUSED', tooLarge: 'FILE_PREVIEW_TOO_LARGE', tooComplex: 'FILE_PREVIEW_TOO_COMPLEX' })
const odd = detail => new PreviewRefused('odd', detail)

// The drawing tags a page may carry inline; no <use>, <image>, <foreignObject> or <a> with an address of its own.
const SVG_TAGS = ['svg', 'g', 'path', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'rect', 'text', 'tspan', 'defs', 'lineargradient', 'radialgradient', 'stop', 'desc']
const SVG_ATTRIBUTES = ['viewbox', 'xmlns', 'preserveaspectratio', 'd', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'points', 'transform',
  'fill', 'fill-opacity', 'fill-rule', 'clip-rule', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'opacity',
  'font-size', 'font-family', 'font-weight', 'text-anchor', 'dominant-baseline', 'offset', 'stop-color', 'stop-opacity', 'gradientunits', 'gradienttransform']
const CELL_ATTRIBUTES = ['colspan', 'rowspan', 'headers', 'scope', 'nowrap']
const ALLOWED_TAGS = [
  'html', 'head', 'body', 'title', 'style',
  'main', 'article', 'section', 'header', 'footer', 'aside', 'nav', 'div', 'span', 'p', 'br', 'hr', 'wbr',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'code', 'kbd', 'samp', 'var',
  'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del', 'ins', 'mark', 'small', 'big', 'sub', 'sup', 'abbr', 'cite', 'q', 'dfn', 'time', 'address', 'font', 'center',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'menu',
  'table', 'caption', 'colgroup', 'col', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  'a', 'img', 'figure', 'figcaption', 'details', 'summary', 'button', 'input',
  ...SVG_TAGS,
]
const ALLOWED_ATTRIBUTES = {
  '*': ['class', 'id', 'style', 'title', 'lang', 'dir', 'align', 'valign', 'width', 'height', 'bgcolor', 'color', 'border', 'role', 'aria-*', 'data-*'],
  a: ['href', 'name', 'target', 'rel'],
  img: ['src', 'alt', 'loading'],
  td: CELL_ATTRIBUTES, th: [...CELL_ATTRIBUTES, 'abbr'], col: ['span'], colgroup: ['span'], table: ['cellpadding', 'cellspacing', 'summary', 'frame', 'rules'],
  ol: ['start', 'type', 'reversed'], ul: ['type'], li: ['value', 'type'], details: ['open'], time: ['datetime'], font: ['face', 'size', 'color'],
  input: ['type', 'checked', 'disabled'],
  ...Object.fromEntries(SVG_TAGS.map(tag => [tag, SVG_ATTRIBUTES])),
}
// sanitize-html's exclusiveFilter copies everything written so far for each element it drops, so a page of thousands of
// fields would take time growing with their square: fields are turned into an empty <wbr> instead, which shows nothing.
// (Renaming them to a tag not on the list is no way out: sanitize-html then forgets to clear the new name, and the next
// element closing at the same depth comes out under it.) Only the rare <style> inside <svg> goes by exclusiveFilter.
const LINK = /^(?:https?|mailto|tel):/i
const PICTURE = /^data:image\//i

function cleanOptions() {
  let inSvg = 0
  return {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: ALLOWED_ATTRIBUTES,
    allowedSchemes: ['http', 'https', 'mailto', 'tel'],
    allowedSchemesByTag: { img: ['data'] },
    allowedSchemesAppliedToAttributes: ['href', 'src', 'cite'],
    allowProtocolRelative: false,
    // <style> is what makes the page look like itself. Nothing in it can run, nor fetch anything, under the CSP above.
    allowVulnerableTags: true,
    // Taken out with everything inside them.
    nonTextTags: ['script', 'style', 'textarea', 'option', 'noscript', 'select', 'template', 'iframe', 'object', 'embed', 'applet', 'frameset', 'noembed', 'noframes', 'datalist'],
    onOpenTag: name => { if (name === 'svg') inSvg += 1 },
    onCloseTag: name => { if (name === 'svg' && inSvg > 0) inSvg -= 1 },
    // Inside <svg> a browser reads <style> as markup, not as text: whatever it holds would become tags. It goes whole.
    exclusiveFilter: frame => frame.tag === 'style' && 'data-potluck-drop' in frame.attribs,
    transformTags: {
      style: (tagName, attribs) => ({ tagName, attribs: inSvg > 0 ? { 'data-potluck-drop': '' } : attribs }),
      // A page kept as a file has no address of its own: a link elsewhere opens in a new tab (the frame never leaves
      // the page), an anchor stays in the page, and an address relative to nothing is dropped.
      a: (tagName, attribs) => {
        const next = { ...attribs }, href = String(attribs.href ?? '').trim()
        if (LINK.test(href)) Object.assign(next, { target: '_blank', rel: 'noopener noreferrer' })
        else if (href.startsWith('#')) delete next.target
        else { delete next.href; delete next.target }
        return { tagName, attribs: next }
      },
      // Only a picture carried in the page itself; one from an address shows its alt text instead.
      img: (tagName, attribs) => {
        const next = { ...attribs }
        if (!PICTURE.test(String(attribs.src ?? '').trim())) delete next.src
        return { tagName, attribs: next }
      },
      // A ticked box shows as ticked and can be changed by no one; any field one could type into goes.
      input: (tagName, attribs) => ['checkbox', 'radio'].includes(String(attribs.type ?? '').trim().toLowerCase())
        ? { tagName, attribs: { type: String(attribs.type).trim().toLowerCase(), ...('checked' in attribs ? { checked: '' } : {}), disabled: '' } }
        : { tagName: 'wbr', attribs: {} },
    },
  }
}

// What a browser would make of the cleaned page, checked against the same list: anything else means the cleaner was
// fooled, and nothing is shown.
const ALLOWED = new Set(ALLOWED_TAGS)
const attributeAllowed = (tag, name) => ALLOWED_ATTRIBUTES['*'].includes(name) || /^(?:aria|data)-[\w.:-]*$/.test(name) || (ALLOWED_ATTRIBUTES[tag] ?? []).includes(name)
function verify(html) {
  const dom = new JSDOM(html)
  try {
    for (const node of dom.window.document.querySelectorAll('*')) {
      const tag = node.localName.toLowerCase()
      if (!ALLOWED.has(tag)) throw odd(`tag ${tag}`)
      if (tag === 'style' && node.closest('svg')) throw odd('style inside svg')
      for (const { name, value } of node.attributes) {
        const attribute = name.toLowerCase()
        if (!attributeAllowed(tag, attribute)) throw odd(`attribute ${tag} ${attribute}`)
        if (attribute === 'href' && !(LINK.test(value.trim()) || value.trim().startsWith('#'))) throw odd(`href ${value.slice(0, 80)}`)
        if (attribute === 'src' && !PICTURE.test(value.trim())) throw odd(`src ${value.slice(0, 80)}`)
      }
      if (tag === 'a' && node.hasAttribute('href') && LINK.test(node.getAttribute('href').trim()) && node.getAttribute('target') !== '_blank') throw odd('link opening in the frame')
    }
  } finally { dom.window.close() }
}

/** The page cleaned for showing: decoded the way a browser would (GBK pages too), cleaned, then checked as above. */
export function htmlPreview(bytes) {
  if (bytes.length > MAX_HTML_PREVIEW) throw new PreviewRefused('tooLarge')
  // A browser ends a <style> at "</style" followed by a space or a slash as well; the cleaner only at "</style>".
  const page = decodeHtml(bytes).replace(/<\/style[\t\n\f\r /][^>]*>/gi, '</style>')
  const html = `<!doctype html>\n${sanitizeHtml(page, cleanOptions())}`
  verify(html)
  return html
}

// At most two pages are cleaned at a time; more wait their turn. Each one has a thread of its own.
const MAX_RUNNING = 2
let running = 0
const waiting = []
const turn = () => running < MAX_RUNNING ? (running += 1, Promise.resolve()) : new Promise(resolve => waiting.push(resolve))
const done = () => { const next = waiting.shift(); if (next) next(); else running -= 1 }

/** htmlPreview in a worker thread: a page that takes more than `timeoutMs` or `heapMb` to clean is refused. */
export async function htmlPreviewIsolated(bytes, { timeoutMs = 20_000, heapMb = 256 } = {}) {
  await turn()
  try {
    return await new Promise((resolve, reject) => {
      const copy = new Uint8Array(bytes.byteLength)
      copy.set(bytes)
      const worker = new Worker(new URL('./html-preview-worker.mjs', import.meta.url), {
        workerData: { bytes: copy }, transferList: [copy.buffer], resourceLimits: { maxOldGenerationSizeMb: heapMb, maxYoungGenerationSizeMb: 32 } })
      let settled = false
      const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); Promise.resolve(worker.terminate()).catch(() => {}).then(() => fn(value)) }
      const timer = setTimeout(() => finish(reject, new PreviewRefused('tooComplex')), timeoutMs)
      worker.once('message', message => message?.html !== undefined ? finish(resolve, message.html)
        : finish(reject, message?.refused ? new PreviewRefused(message.reason, message.detail) : new Error(message?.error ?? '清洗网页出错')))
      worker.once('error', error => finish(reject, error?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? new PreviewRefused('tooComplex') : error))
      worker.once('exit', code => finish(reject, new Error(`清洗网页的线程退出了（${code}）`)))
    })
  } finally { done() }
}
