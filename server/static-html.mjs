import { JSDOM } from 'jsdom'
import TurndownService from 'turndown'
import ts from 'typescript'
import { DEFAULT_LOCALE, appError, t } from './i18n/index.mjs'

/**
 * What a conversion says and refuses (viking.json) is in `locale`, the language of whoever stores the page, since its
 * words are written into the entry. Refusals have a code and, as before, no HTTP status: whoever converts says how it ends.
 */
const statusless = error => { delete error.statusCode; return error }
const refused = (key, params) => statusless(appError('VIKING_HTML_REFUSED', 400, params, key ? { key } : undefined))
const notLiteral = key => statusless(appError('VIKING_HTML_LITERAL', 400, null, key ? { key } : undefined))

const MAX_HTML_BYTES = 10 * 1024 * 1024
const MAX_PARTS = 100
const DEFAULT_PART_CHARS = 20000

function webUrl(value, base) {
  try {
    // Without a base only an absolute address can be read. new URL(value, null) would take "null" for the base and
    // fail every time, which dropped each https link and picture of a page kept as a file.
    const url = base ? new URL(value, base) : new URL(value)
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null
  } catch { return null }
}

// Names a page may give its Chinese encoding by; all of them read as GB18030, the superset browsers use for them.
const GB_LABELS = /^(?:gb2312|gbk|x-gbk|csgb2312|chinese|gb_2312-80|iso-ir-58|csiso58gb231280|gb18030)$/

/**
 * A page's bytes as text, the way a browser picks the encoding: a byte order mark first, then a charset the page
 * declares near its start (pages saved from Chinese sites are often GBK), and UTF-8 otherwise.
 */
export function decodeHtml(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input ?? '')
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return bytes.subarray(3).toString('utf8')
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2))
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2))
  const declared = (/<meta\b[^>]*?charset\s*=\s*["']?\s*([A-Za-z0-9_.:-]+)/i.exec(bytes.subarray(0, 4096).toString('latin1'))?.[1] ?? '').toLowerCase()
  const label = GB_LABELS.test(declared) ? 'gb18030' : declared
  // A page that calls itself UTF-16 but has no byte order mark is read as UTF-8, as the HTML standard says.
  if (!label || label.startsWith('utf-16') || /^(?:utf-?8|unicode-1-1-utf-8)$/.test(label)) return bytes.toString('utf8').replace(/^﻿/, '')
  // A page saved again as UTF-8 often keeps its old GBK line. Its Chinese then reads as valid UTF-8, three bytes a
  // character; GBK read as UTF-8 almost never does. So Chinese that is valid UTF-8 is taken as UTF-8.
  if (label === 'gb18030') {
    try {
      const utf8 = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      if (/[㐀-鿿]/.test(utf8)) return utf8
    } catch { /* not UTF-8: read as declared */ }
  }
  try { return new TextDecoder(label).decode(bytes) } catch { return bytes.toString('utf8') }
}

function literal(node, depth = 0) {
  if (!node || depth > 100) throw notLiteral('viking.literal.unsafe')
  if (ts.isParenthesizedExpression(node)) return literal(node.expression, depth + 1)
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isNumericLiteral(node)) {
    const value = Number(node.text)
    if (!Number.isFinite(value)) throw notLiteral('viking.literal.number')
    return value
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false
  if (node.kind === ts.SyntaxKind.NullKeyword) return null
  if (ts.isPrefixUnaryExpression(node) && [ts.SyntaxKind.MinusToken, ts.SyntaxKind.PlusToken].includes(node.operator) && ts.isNumericLiteral(node.operand)) {
    return (node.operator === ts.SyntaxKind.MinusToken ? -1 : 1) * literal(node.operand, depth + 1)
  }
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(item => literal(item, depth + 1))
  if (ts.isObjectLiteralExpression(node)) {
    const entries = node.properties.map(property => {
      if (!ts.isPropertyAssignment(property) || ![ts.SyntaxKind.Identifier, ts.SyntaxKind.StringLiteral, ts.SyntaxKind.NumericLiteral].includes(property.name.kind)) throw notLiteral('viking.literal.object')
      return [property.name.text, literal(property.initializer, depth + 1)]
    })
    return Object.fromEntries(entries)
  }
  throw notLiteral()
}

function extractLiterals(document, warnings, locale) {
  const values = []
  const scripts = [...document.querySelectorAll('script')]
  for (const [index, script] of scripts.entries()) {
    const type = script.getAttribute('type')?.trim().toLowerCase() || ''
    if (type === 'application/json' || type === 'application/ld+json') {
      try { values.push({ name: script.id || `json-script-${index + 1}`, value: JSON.parse(script.textContent) }) }
      catch { warnings.push(t(locale, 'viking.html.jsonBlock', { n: index + 1 })) }
      continue
    }
    if (script.src || (type && !['module', 'text/javascript', 'application/javascript'].includes(type))) continue
    const source = ts.createSourceFile(`script-${index + 1}.js`, script.textContent, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
    if (source.parseDiagnostics.length) {
      warnings.push(t(locale, 'viking.html.scriptError', { n: index + 1 }))
      continue
    }
    // Walk syntax only. Neither the DOM nor the parser executes page JavaScript.
    function visit(node) {
      if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) {
        try { values.push({ name: node.name.text, value: literal(node.initializer) }) }
        catch { warnings.push(t(locale, 'viking.html.runtimeVariable', { name: node.name.text })) }
      }
    }
    for (const statement of source.statements) if (ts.isVariableStatement(statement)) statement.declarationList.declarations.forEach(visit)
  }
  if (scripts.length) warnings.unshift(t(locale, 'viking.html.staticOnly'))
  return values
}

// JSON Pointer identifies every leaf in nested datasets without losing its parent context.
function dataRows(value, path = '', depth = 0, limits = { rows: 0, chars: 0 }) {
  if (depth > 100) throw refused('viking.html.depth')
  if (value && typeof value === 'object' && Object.keys(value).length && !Object.values(value).every(item => item === null || typeof item !== 'object')) {
    return Object.entries(value).flatMap(([key, child]) => dataRows(child, `${path}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, depth + 1, limits))
  }
  const row = JSON.stringify({ path: path || '/', value })
  limits.rows += 1
  limits.chars += row.length
  if (limits.rows > 100000 || limits.chars > 2500000) throw refused('viking.html.expanded')
  return [row]
}

function escapeLabel(value) { return String(value).replace(/[\\`*_[\]<>$~]/g, '\\$&').replace(/[\r\n]/g, ' ') }

function renderData(name, value, locale) {
  const rows = dataRows(value).map(row => JSON.parse(row))
  // A label and its value, the way the language writes them (`**a**：b`, `**a**: b`).
  const pair = (label, text) => t(locale, 'viking.html.pair', { label: `**${escapeLabel(label)}**`, value: text })
  return `## ${t(locale, 'viking.html.data', { name: escapeLabel(name) })}\n\n` + rows.map(({ path, value: item }) => {
    const context = `${name}${path}`
    if (Array.isArray(item) && item.every(v => typeof v === 'string' && !/[\r\n]/.test(v))) {
      return `- ${pair(context, item.length ? item.map(escapeLabel).join(' → ') : '[]')}`
    }
    if (item && !Array.isArray(item) && typeof item === 'object') {
      return `**${escapeLabel(context)}**\n${Object.entries(item).map(([key, v]) => `- ${pair(key, escapeLabel(JSON.stringify(v)))}`).join('\n')}`
    }
    return `\`\`\`json\n${JSON.stringify({ name, path, value: item })}\n\`\`\``
  }).join('\n\n')
}

function splitContent(content, budget) {
  const units = []
  const lines = content.split('\n')
  for (let i = 0; i < lines.length;) {
    const line = lines[i]
    if (/^`{3,}/.test(line)) {
      const fence = line.match(/^`+/)[0]
      const block = []
      i += 1
      while (i < lines.length && !lines[i].startsWith(fence)) block.push(lines[i++])
      i += 1
      let current = []
      for (const row of block) {
        if (row.length + line.length + fence.length + 3 > budget) throw refused('viking.html.recordRaise')
        if ([line, ...current, row, fence].join('\n').length > budget) { units.push([line, ...current, fence].join('\n')); current = [] }
        current.push(row)
      }
      units.push([line, ...current, fence].join('\n'))
    } else if (line.startsWith('|') && /^\|[\s:|-]+\|$/.test(lines[i + 1] || '')) {
      const header = `${line}\n${lines[i + 1]}`
      i += 2
      let current = header
      if (header.length > budget) throw refused('viking.html.header')
      while (i < lines.length && lines[i].startsWith('|')) {
        const row = lines[i++]
        if (header.length + row.length + 1 > budget) throw refused('viking.html.row')
        if (current.length + row.length + 1 > budget) { units.push(current); current = header }
        current += `\n${row}`
      }
      units.push(current)
    } else {
      // Keep paragraphs/records together, including their dataset/JSON Pointer context.
      const paragraph = [line]
      i += 1
      while (line && i < lines.length && lines[i] && !/^`{3,}|^\|/.test(lines[i])) paragraph.push(lines[i++])
      const text = paragraph.join('\n')
      if (text.length > budget && /^\*\*|^- \*\*/.test(text)) throw refused('viking.html.record')
      if (!text) units.push('')
      for (let offset = 0; offset < text.length;) {
        let end = Math.min(text.length, offset + budget)
        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end -= 1
        units.push(text.slice(offset, end))
        offset = end
      }
    }
  }
  const chunks = []
  let current = ''
  for (const unit of units) {
    if (current && current.length + unit.length + 1 > budget) { chunks.push(current); current = '' }
    current += `${current ? '\n' : ''}${unit}`
  }
  if (current) chunks.push(current)
  if (chunks.length > MAX_PARTS) throw refused('viking.html.parts', { max: MAX_PARTS })
  return chunks
}

const isCell = node => node.tagName === 'TD' || node.tagName === 'TH'
// An element's own elements, walked one sibling to the next. jsdom's `children` looks the whole list over for each
// thing asked of it (its length on every step of a loop), which made a table of 10,000 rows take seconds.
const elementsIn = node => {
  const out = []
  for (let child = node.firstElementChild; child; child = child.nextElementSibling) out.push(child)
  return out
}
const spanOf = (value, most) => {
  const n = Number.parseInt(value ?? '', 10)
  return Number.isFinite(n) && n >= 1 ? Math.min(n, most) : 1
}

/** This table's own rows in document order, with whether each sits in its head: rows of a table nested in a cell are not its rows. */
function tableRows(table) {
  const rows = []
  for (const child of elementsIn(table)) {
    if (child.tagName === 'TR') rows.push({ row: child, head: false })
    else if (['THEAD', 'TBODY', 'TFOOT'].includes(child.tagName)) {
      for (const row of elementsIn(child)) if (row.tagName === 'TR') rows.push({ row, head: child.tagName === 'THEAD' })
    }
  }
  return rows
}

/**
 * A table as one Markdown table. Merged cells are spread over every place they cover, the same text in each, so a row
 * read on its own (as search finds it) still says what it belongs to. Markdown has one header row: where a table has
 * several, each column's header joins its labels from the top down ("消耗（元） / 本周").
 */
// A table spread out is at most this large: past it (a page with rowspan="0" colspan="50" in every cell, say) its rows
// are given one line each, as they are, so a few kilobytes of page cannot turn into millions of cells.
const MAX_TABLE_COLUMNS = 100
const MAX_TABLE_CELLS = 200_000

function markdownTable(node, cellText) {
  const rows = tableRows(node)
  if (!rows.length) return ''
  let cells = 0, widest = 0
  rows.forEach(({ row }, r) => {
    let width = 0
    for (const cell of elementsIn(row)) {
      if (!isCell(cell)) continue
      const across = spanOf(cell.getAttribute('colspan'), 50)
      const down = cell.getAttribute('rowspan')?.trim() === '0' ? rows.length - r : spanOf(cell.getAttribute('rowspan'), rows.length - r)
      width += across
      cells += across * down
    }
    widest = Math.max(widest, width)
  })
  const asLines = () => {
    const lines = rows.map(({ row }) => elementsIn(row).filter(isCell).map(cellText).join(' | ')).filter(line => line.trim())
    return lines.length ? `\n\n${lines.join('\n\n')}\n\n` : ''
  }
  if (widest > MAX_TABLE_COLUMNS || cells > MAX_TABLE_CELLS || rows.length * widest > MAX_TABLE_CELLS) return asLines()
  const grid = rows.map(() => [])
  for (const [r, { row }] of rows.entries()) {
    let c = 0
    for (const cell of elementsIn(row)) {
      if (!isCell(cell)) continue
      while (grid[r][c] !== undefined) c += 1
      // rowspan="0" reaches to the end of the table; anything else is held to the rows that are there.
      const down = cell.getAttribute('rowspan')?.trim() === '0' ? rows.length - r : spanOf(cell.getAttribute('rowspan'), rows.length - r)
      const across = spanOf(cell.getAttribute('colspan'), 50)
      // Cells pushed right by merged cells above them can still make the table too wide.
      if (c + across > MAX_TABLE_COLUMNS) return asLines()
      const value = cellText(cell)
      for (let dr = 0; dr < down; dr += 1) for (let dc = 0; dc < across; dc += 1) grid[r + dr][c + dc] = value
      c += across
    }
  }
  let width = 0
  for (const row of grid) width = Math.max(width, row.length)
  if (!width || rows.length * width > MAX_TABLE_CELLS) return width ? asLines() : ''
  let heads = 0
  while (heads < rows.length) {
    const cells = elementsIn(rows[heads].row).filter(isCell)
    if (!rows[heads].head && !(cells.length && cells.every(cell => cell.tagName === 'TH'))) break
    heads += 1
  }
  heads = Math.max(heads, 1)
  const at = (row, c) => row[c] ?? ''
  const header = Array.from({ length: width }, (_, c) => {
    const labels = []
    for (let r = 0; r < heads; r += 1) {
      const label = at(grid[r], c).trim()
      if (label && label !== labels.at(-1)) labels.push(label)
    }
    return labels.join(' / ')
  })
  const line = cells => `| ${cells.join(' | ')} |`
  const body = grid.slice(heads).map(row => line(Array.from({ length: width }, (_, c) => at(row, c))))
  const caption = elementsIn(node).find(child => child.tagName === 'CAPTION')?.textContent.replace(/\s+/g, ' ').trim()
  return `\n\n${caption ? `**${escapeLabel(caption)}**\n\n` : ''}${line(header)}\n${line(Array(width).fill('---'))}${body.length ? `\n${body.join('\n')}` : ''}\n\n`
}

/**
 * Turndown takes a button, a folded section and its title for words in a line, so the spaces between them survive as a
 * line of their own. Outside code, a line of nothing but spaces is an empty line, and empty lines come one at a time.
 */
function tidyBlankLines(markdown) {
  const out = []
  let fence = '', blank = 0
  for (const line of markdown.split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1] ?? ''
    if (fence) {
      out.push(line)
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = ''
      continue
    }
    if (marker) { fence = marker; blank = 0; out.push(line); continue }
    if (!line.trim()) { blank += 1; if (blank === 1) out.push(''); continue }
    blank = 0
    out.push(line)
  }
  return out.join('\n')
}

// Controls with nothing to read in them, and the site's own menus. Buttons stay (as a line of their own): on some pages
// a button holds a question whose answer opens under it.
const NOT_CONTENT = 'script,style,template,noscript,iframe,object,embed,select,datalist,nav,[role="navigation"]'

function extractBody(document, baseUrl, warnings, locale) {
  document.querySelectorAll(NOT_CONTENT).forEach(node => node.remove())
  document.querySelectorAll('input').forEach(node => { if (!/^(?:checkbox|radio)$/i.test(node.getAttribute('type')?.trim() ?? '')) node.remove() })
  const unresolved = []
  // The page's own head (its stylesheets, icons) is not converted, so nothing there is worth a word.
  ;(document.body ?? document).querySelectorAll('[href], [src]').forEach(node => {
    for (const attribute of ['href', 'src']) {
      if (!node.hasAttribute(attribute)) continue
      const value = node.getAttribute(attribute)
      // Without the page's own address an in-page anchor leads nowhere: its words are kept, without a note.
      if (!baseUrl && attribute === 'href' && value.trim().startsWith('#')) { node.removeAttribute(attribute); continue }
      const resolved = webUrl(value, baseUrl)
      if (resolved) node.setAttribute(attribute, resolved)
      else {
        node.removeAttribute(attribute)
        if (value.trim() && !/^\s*(javascript|data|vbscript):/i.test(value)) unresolved.push(value.trim())
      }
    }
  })
  // One note for all of them: a page saved with its files beside it has dozens, and a list of each says nothing more.
  if (unresolved.length) {
    const shown = [...new Set(unresolved)].slice(0, 5).map(value => [...value].length > 80 ? `${[...value].slice(0, 80).join('')}…` : value)
    warnings.push(t(locale, unresolved.length > 5 ? 'viking.html.unresolvedMore' : 'viking.html.unresolved', { count: unresolved.length, list: shown.join(t(locale, 'viking.html.listJoin')) }))
  }
  const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' })
  const cellText = cell => turndown.turndown(cell.innerHTML).replace(/\|/g, '\\|').replace(/\n+/g, '<br>')
  // A table already turned into Markdown (below) is an empty <table> carrying it; a table met inside a cell's own
  // conversion is turned here.
  turndown.addRule('table', { filter: 'table', replacement: (_content, node) => node.hasAttribute('data-potluck-md') ? node.getAttribute('data-potluck-md') : markdownTable(node, cellText) })
  // A picture shows nothing in text: a web address is kept as one, and otherwise what it is of, if the page says. A
  // picture that is itself a link (a logo) becomes the link's words: brackets of its own would break the link.
  turndown.addRule('image', {
    filter: 'img',
    replacement(_content, node) {
      const alt = String(node.getAttribute('alt') ?? '').replace(/\s+/g, ' ').trim(), src = node.getAttribute('src') ?? ''
      if (node.parentNode?.closest?.('a[href]')) return alt ? t(locale, 'viking.html.image', { alt: escapeLabel(alt) }) : ''
      if (/^https?:\/\//i.test(src)) return `![${escapeLabel(alt)}](${src.replace(/\(/g, '%28').replace(/\)/g, '%29')})`
      return alt ? `[${t(locale, 'viking.html.image', { alt: escapeLabel(alt) })}]` : ''
    },
  })
  // A highlight is the page saying "this matters": kept as bold, never doubled where it already is.
  turndown.addRule('mark', {
    filter: 'mark',
    replacement(content, node) {
      const text = content.trim()
      if (!text || text.includes('**') || node.parentNode?.closest?.('strong,b')) return content
      // The spaces around it are cut by length, not by a pattern that would go back over a long run of them.
      return `${content.slice(0, content.length - content.trimStart().length)}**${text}**${content.slice(content.trimEnd().length)}`
    },
  })
  // The line a folded section opens with is its title. Its parts (a title and a tag floated to the right, say) are
  // set apart, or they would run into one word.
  turndown.addRule('summary', {
    filter: 'summary',
    replacement(_content, node) {
      const parts = [...node.childNodes].map(child => String(child.textContent ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean)
      return parts.length ? `\n\n**${escapeLabel(parts.join(' '))}**\n\n` : ''
    },
  })
  turndown.addRule('folded', { filter: 'details', replacement: content => `\n\n${content}\n\n` })
  turndown.addRule('control', { filter: ['button', 'textarea'], replacement: content => content.trim() ? `\n\n${content.trim()}\n\n` : '' })
  turndown.addRule('checkbox', {
    filter: node => node.nodeName === 'INPUT' && /^(?:checkbox|radio)$/i.test(node.getAttribute('type')?.trim() ?? ''),
    replacement: (_content, node) => node.hasAttribute('checked') ? '[x] ' : '[ ] ',
  })
  // Tables are turned into Markdown before the rest. Turndown would otherwise first go through every row and cell of a
  // table as text, one after another, and that grows with the square of their number: a page of 50,000 empty rows took
  // minutes. What is left in their place is an empty <table> (Turndown keeps an empty table, it drops an empty unknown
  // tag) holding the Markdown in an attribute, which survives Turndown copying the page.
  for (const table of [...(document.body?.querySelectorAll('table') ?? [])].filter(table => !table.parentElement?.closest('table'))) {
    const holder = document.createElement('table')
    holder.setAttribute('data-potluck-md', markdownTable(table, cellText))
    table.replaceWith(holder)
  }
  return tidyBlankLines(turndown.turndown(document.body)).trim()
}

/** `options.locale`: the language the page's notes and labels are written in, the storing person's (English without one). */
export function convertStaticHtml(html, options = {}) {
  const locale = options.locale ?? DEFAULT_LOCALE
  if (Buffer.byteLength(html) > MAX_HTML_BYTES) throw refused('viking.html.tooBig')
  const sourceUrl = options.sourceUrl ? webUrl(options.sourceUrl) : null
  const finalUrl = options.finalUrl ? webUrl(options.finalUrl) : sourceUrl
  if ((options.sourceUrl && !sourceUrl) || (options.finalUrl && !finalUrl)) throw refused('viking.html.sourceUrl')
  const dom = new JSDOM(html)
  try {
    const warnings = []
    const title = String(options.title || dom.window.document.title || options.filename || t(locale, 'viking.html.untitled')).trim()
    const literals = extractLiterals(dom.window.document, warnings, locale)
    const body = extractBody(dom.window.document, finalUrl, warnings, locale)
    if (!body && !literals.length) throw refused()
    const link = url => `[${escapeLabel(url)}](${url})`
    const provenance = sourceUrl
      ? `> ${t(locale, 'viking.html.page', { link: link(sourceUrl) })}${finalUrl !== sourceUrl ? `\n> ${t(locale, 'viking.html.finalPage', { link: link(finalUrl) })}` : ''}`
      : `> ${t(locale, 'viking.html.localFile', { name: escapeLabel(options.filename || t(locale, 'viking.html.localName')) })}`
    const data = literals.map(({ name, value }) => renderData(name, value, locale)).join('\n\n')
    const warningText = warnings.length ? `## ${t(locale, 'viking.html.notes')}\n\n${warnings.map(w => `- ${escapeLabel(w)}`).join('\n')}` : ''
    const content = [body, data, warningText].filter(Boolean).join('\n\n')
    const markdown = `# ${escapeLabel(title)}\n\n${provenance}\n\n${content}\n`
    const maxPartChars = options.maxPartChars ?? DEFAULT_PART_CHARS
    const source = { kind: sourceUrl ? 'web' : 'local-file', sourceUrl, finalUrl, name: options.filename || null }
    // A caller that keeps the page whole (Potluck's own import) needs no parts, nor the limits that only parts have: one
    // very long line (a minified JSON in a <pre>) is no reason to turn the page away. The whole of it is held to what
    // the parts allowed altogether.
    if (options.split === false) {
      // Its words (viking.html.tooLong) say what MAX_PARTS × DEFAULT_PART_CHARS is: 2,000,000 characters.
      if (markdown.length > MAX_PARTS * DEFAULT_PART_CHARS) throw refused('viking.html.tooLong')
      return { title, markdown, provenance, content, literals, warnings, maxPartChars, source, parts: [{ title, markdown }] }
    }
    if (!Number.isInteger(maxPartChars) || maxPartChars < 1000 || maxPartChars > 25000) throw refused('viking.html.partSize')
    const prefix = `# ${escapeLabel(title)}\n\n${provenance}\n\n`
    const budget = maxPartChars - prefix.length - 40
    if (budget < 100) throw refused('viking.html.prefix')
    const chunks = splitContent(content, budget)
    const parts = chunks.map((chunk, index) => ({ title: chunks.length > 1 ? t(locale, 'viking.html.partTitle', { title, part: index + 1, parts: chunks.length }) : title, markdown: `${prefix}${chunks.length > 1 ? `> ${t(locale, 'viking.html.part', { part: index + 1, parts: chunks.length })}\n\n` : ''}${chunk}\n` }))
    return { title, markdown, provenance, content, literals, warnings, maxPartChars, source, parts }
  } finally { dom.window.close() }
}
