#!/usr/bin/env node
/**
 * The dictionaries' consistency check (docs/i18n.md). Run it after touching any dictionary; the test suite runs it too
 * (src/i18n-check.test.mjs).
 *
 *   node scripts/i18n-check.mjs            every problem found, and exit 1 if there is one
 *   node scripts/i18n-check.mjs --unused   also lists keys nothing in the code names (for information)
 *
 * What it checks, in every dictionary set it finds (a directory called `locales` that holds `zh-CN` and `en`, either
 * as directories of namespace files or as `zh-CN.json` and `en.json`):
 * - both languages have the same files, each a JSON object of strings (nested objects are read as dotted keys);
 * - every file has the same keys in both languages, no value is empty, and each key has the same {placeholders};
 * - a key with plural forms has its `.other` form;
 * - in a set of namespace files, every key starts with its file's prefix (`auth.json` → `auth.`, `panel-a.json` →
 *   `panel.a.`), no key is in two files, and no error code (`<prefix>error.<CODE>`) is defined twice.
 * And in the code (the sets listed in SCANS below):
 * - every `appError('CODE', …)` in server/ names a code the server dictionaries define;
 * - every key the code names as a literal ('auth.login.failed', data-i18n="…", t('cli.lang.now') in the Skill's
 *   Python) exists in its set; a literal that only looks like a key (a file name such as 'cli.log') is left out by the
 *   scan's `skip` pattern;
 * - the two pages' scripts never declare their own `t` or `fmt`, which would hide the translation functions.
 * And the Skill's two bodies (server/skill-assets/skill/zh-CN/*.md and en/*.md, see checkSkillBodies): the same files,
 * the same headings (their levels, in order), the same {{PLACEHOLDERS}} as often, and the same command lines in the
 * code blocks (a trailing `# comment` aside).
 * A new dictionary set needs no change here: put it in a `locales` directory laid out the same way. To have its keys
 * checked against the code that names them as well, add a line to SCANS.
 */
import { readPanelHtmlSync } from '../server/panel-page.mjs'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

export const LOCALES = ['zh-CN', 'en']
const SKIP_DIRS = new Set(['node_modules', '.git', '.claude', '.worktrees', 'dist', 'runtime', 'data', '.codex_tmp', '.cc-duet'])
const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g
const PLURAL = /\.(zero|one|two|few|many|other)$/
const ERROR_CODE = /^[A-Z][A-Z0-9_]*$/
/** Key prefix of a namespace file: its name, a dash read as a dot. */
export const prefixOf = file => `${basename(file, '.json').replace(/-/g, '.')}.`

function flatten(value, path, out, problems, where) {
  for (const [key, inner] of Object.entries(value)) {
    const name = path ? `${path}.${key}` : key
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) flatten(inner, name, out, problems, where)
    else if (typeof inner !== 'string') problems.push(`${where}: ${name} is not a string`)
    else if (Object.prototype.hasOwnProperty.call(out, name)) problems.push(`${where}: ${name} is given twice`)
    else out[name] = inner
  }
  return out
}
function readDictionary(file, problems, root) {
  const where = relative(root, file).split(sep).join('/')
  let parsed
  try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch (error) { problems.push(`${where}: not valid JSON (${error.message})`); return null }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { problems.push(`${where}: must be a JSON object`); return null }
  return flatten(parsed, '', {}, problems, where)
}
const placeholders = text => [...new Set([...String(text).matchAll(PLACEHOLDER)].map(m => m[1]))].sort().join(',')

/** Every dictionary set under `root`: `{ dir, layout: 'namespaces' | 'files' }`. */
export function discoverSets(root) {
  const sets = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue
      const path = join(dir, entry.name)
      if (entry.name === 'locales') {
        if (LOCALES.every(locale => existsSync(join(path, locale)) && statSync(join(path, locale)).isDirectory())) sets.push({ dir: path, layout: 'namespaces' })
        else if (LOCALES.every(locale => existsSync(join(path, `${locale}.json`)))) sets.push({ dir: path, layout: 'files' })
      }
      walk(path)
    }
  }
  walk(root)
  return sets
}

/** Problems in one set, and what it holds: `{ problems, keys: Map<key, file>, codes: Map<code, key> }`. */
export function checkSet(set, root = set.dir) {
  const problems = [], keys = new Map(), codes = new Map()
  const name = relative(root, set.dir).split(sep).join('/') || '.'
  const compare = (file, dicts) => {
    const [first, second] = LOCALES.map(locale => dicts[locale])
    if (!first || !second) return
    for (const locale of LOCALES) {
      const own = dicts[locale], other = dicts[LOCALES.find(l => l !== locale)]
      for (const [key, text] of Object.entries(own)) {
        if (!Object.prototype.hasOwnProperty.call(other, key)) problems.push(`${name}/${file}: ${key} is in ${locale} only`)
        if (!text.trim()) problems.push(`${name}/${file}: ${key} is empty in ${locale}`)
      }
    }
    for (const [key, text] of Object.entries(first)) {
      if (Object.prototype.hasOwnProperty.call(second, key) && placeholders(text) !== placeholders(second[key])) problems.push(`${name}/${file}: ${key} has placeholders {${placeholders(text)}} in ${LOCALES[0]} but {${placeholders(second[key])}} in ${LOCALES[1]}`)
      if (PLURAL.test(key) && !Object.prototype.hasOwnProperty.call(first, key.replace(PLURAL, '.other'))) problems.push(`${name}/${file}: ${key} has no ${key.replace(PLURAL, '.other')}`)
    }
  }
  if (set.layout === 'files') {
    const dicts = Object.fromEntries(LOCALES.map(locale => [locale, readDictionary(join(set.dir, `${locale}.json`), problems, root)]))
    compare('', dicts)
    for (const key of Object.keys(dicts[LOCALES[0]] ?? {})) keys.set(key, `${LOCALES[0]}.json`)
    return { problems, keys, codes }
  }
  const files = Object.fromEntries(LOCALES.map(locale => [locale, readdirSync(join(set.dir, locale)).filter(file => file.endsWith('.json')).sort()]))
  for (const locale of LOCALES) for (const file of files[locale]) {
    const other = LOCALES.find(l => l !== locale)
    if (!files[other].includes(file)) problems.push(`${name}: ${locale}/${file} has no ${other}/${file}`)
  }
  for (const file of files[LOCALES[0]].filter(file => files[LOCALES[1]].includes(file))) {
    const dicts = Object.fromEntries(LOCALES.map(locale => [locale, readDictionary(join(set.dir, locale, file), problems, root)]))
    compare(file, dicts)
    const prefix = prefixOf(file)
    for (const key of Object.keys(dicts[LOCALES[0]] ?? {})) {
      if (!key.startsWith(prefix)) problems.push(`${name}/${file}: ${key} does not start with ${prefix}`)
      if (keys.has(key)) problems.push(`${name}: ${key} is in both ${keys.get(key)} and ${file}`)
      else keys.set(key, file)
      if (key.startsWith(`${prefix}error.`)) {
        const base = key.replace(PLURAL, ''), code = base.slice(`${prefix}error.`.length)
        if (!ERROR_CODE.test(code)) problems.push(`${name}/${file}: ${key}: an error code is UPPER_SNAKE (A-Z, 0-9, _)`)
        else if (codes.has(code) && codes.get(code) !== base) problems.push(`${name}: error code ${code} is defined as both ${codes.get(code)} and ${base}`)
        else codes.set(code, base)
      }
    }
  }
  return { problems, keys, codes }
}

const read = file => posix(file).endsWith('server/panel-page/page.html')
  ? readPanelHtmlSync(dirname(file)) : readFileSync(file, 'utf8')
function filesUnder(dir, test) {
  const out = []
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) out.push(...filesUnder(path, test)) }
    else if (test(entry.name)) out.push(path)
  }
  return out
}

/**
 * The literal keys a source names: quoted strings that look like keys of the given namespaces, and data-i18n marks.
 * The name of a log event (`event: 'panel.login.ticket'`) only looks like one: logs are not translated.
 */
export function namedKeys(source, namespaces) {
  const names = new Set(), prefixes = new Set()
  const pattern = new RegExp(`(['"\`])((?:${namespaces.join('|')})\\.[A-Za-z0-9_.-]*)\\1`, 'g')
  for (const match of source.matchAll(pattern)) {
    const key = match[2]
    if (/\.(json|mjs|js|html|md)$/.test(key)) continue
    // A log's event name ({ event: 'panel.login.ticket' }) looks like a key of the panel's namespace but is not one:
    // logs are never translated.
    if (/\bevent:\s*$/.test(source.slice(Math.max(0, match.index - 16), match.index))) continue
    if (key.endsWith('.')) prefixes.add(key)
    else names.add(key)
  }
  for (const [, key] of source.matchAll(/data-i18n(?:-[a-z-]+)?="([a-z][\w-]*(?:\.[\w-]+)+)"/g)) names.add(key)
  return { names, prefixes }
}

/** `t`/`fmt` declared anywhere in a page's script but the one place that takes them from I18N. */
export function shadowedNames(script, fileName = 'page.js') {
  const ts = createRequire(import.meta.url)('typescript')
  const source = ts.createSourceFile(fileName, script, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS)
  const found = []
  const fromI18n = node => {
    let decl = node.parent
    while (decl && !ts.isVariableDeclaration(decl) && !ts.isParameter(decl)) decl = decl.parent
    return Boolean(decl && ts.isVariableDeclaration(decl) && decl.initializer && /^I18N\b/.test(decl.initializer.getText(source)))
  }
  const visit = node => {
    if (ts.isIdentifier(node) && (node.text === 't' || node.text === 'fmt')) {
      const p = node.parent
      const declared = (ts.isParameter(p) && p.name === node) || (ts.isVariableDeclaration(p) && p.name === node) || (ts.isBindingElement(p) && p.name === node) || (ts.isFunctionDeclaration(p) && p.name === node)
      if (declared && !fromI18n(node)) found.push({ name: node.text, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1 })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

const PAGES = ['server/skill-assets/home.html', 'server/panel-page/page.html']
/**
 * Where each set's keys are named in code. `set`: the set's directory; `sources`: files, or directories whose files
 * ending in one of `extensions` are read (all from the repository root); `except`: files left out. `appError`: the
 * set defines the server's error codes, which every `appError('CODE')` in the sources must name. `skip`: literals that
 * look like keys of the set but are not (file names), left out. `requiredBy`: the set has to be there when this file
 * is (otherwise the line is not for this repository and is passed over); without it a missing set is always reported.
 * A batch with a set of its own adds one line here.
 */
export const SCANS = [
  // The framework itself (server/i18n/index.mjs) only talks about keys; the code that uses them is everything else.
  // index.html is the management page's shell: the server fills its marked title and description (admin.json).
  { set: 'server/i18n/locales', sources: ['server', ...PAGES, 'index.html'], extensions: ['.mjs'], except: ['server/i18n/index.mjs'], appError: true },
  // The management page (src/admin, docs/i18n.md): its own dictionaries, named by its components, composables and modules.
  { set: 'src/admin/i18n/locales', sources: ['src/admin'], extensions: ['.vue', '.ts'] },
  // The Skill's command line, hooks, MCP server and project client: dazi_i18n.py reads this set. Their log files
  // ('cli.log', 'cli.log.1', 'hooks.log') are named like keys.
  { set: 'server/skill-assets/locales', sources: ['server/skill-assets'], extensions: ['.py'], skip: /\.(?:log|py|txt|ya?ml|zip|lock|tmp)(?:\.\d+)?$/, requiredBy: 'server/skill-assets/dazi_i18n.py' },
]

/** Where the Skill's bodies are, one directory per language with the same files (knowledge-base-project-skill.mjs). */
export const SKILL_BODIES = 'server/skill-assets/skill'
const SKILL_PLACEHOLDER = /\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g

/** One body's outline: its headings' levels and words, its placeholders and the command lines of its code blocks. */
export function skillOutline(text) {
  const headings = [], commands = [], placeholders = {}
  let fenced = false
  for (const line of String(text).replace(/\r\n/g, '\n').split('\n')) {
    if (/^\s*```/.test(line)) { fenced = !fenced; continue }
    if (fenced) {
      // A trailing comment is words; the command before it is not.
      const command = line.replace(/\s+#\s.*$/, '').trim()
      if (command && !command.startsWith('#')) commands.push(command)
      continue
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) headings.push({ level: heading[1].length, text: heading[2].trim() })
  }
  for (const [, name] of String(text).matchAll(SKILL_PLACEHOLDER)) placeholders[name] = (placeholders[name] ?? 0) + 1
  return { headings, commands, placeholders }
}

const HAN_WORD = /\p{Script=Han}/u
/** A command line's words: a quoted string is one word, and so is a <placeholder> with a space in it. */
const commandWords = line => String(line).match(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|<[^<>\n]*>\S*|\S+/g) ?? []
/**
 * Whether the English command line says the same command as the Chinese one. Word for word the same, except where the
 * Chinese word is an example written in Chinese (a name, a <placeholder>, a quoted sentence): the English one may be an
 * English example there. Options are never changed; neither is a bare word given to an option (`--role 只读`,
 * `--type 规范`: words the command line reads), except a quoted one. In key=value the key never changes, and the value may
 * only where the key is a project's own word in Chinese (`产品=标准版`, not `type=规范`, whose values are the taxonomy's).
 */
export function sameCommand(zh, en) {
  const a = commandWords(zh), b = commandWords(en)
  if (a.length !== b.length) return false
  return a.every((word, i) => {
    const other = b[i]
    if (word === other) return true
    if (!HAN_WORD.test(word) || /^-/.test(word) || /^-/.test(other)) return false
    const quoted = /^["']/.test(word), placeholder = /<[^<>]*\p{Script=Han}[^<>]*>/u.test(word)
    const pair = /^([^="'<]+)=(.*)$/.exec(word), otherPair = /^([^="'<]+)=(.*)$/.exec(other)
    if (pair) return Boolean(otherPair) && pair[1] === otherPair[1] && HAN_WORD.test(pair[1]) && HAN_WORD.test(pair[2])
    return quoted || placeholder || !(i > 0 && /^-/.test(a[i - 1]))
  })
}

/**
 * The two languages' Skill bodies against each other (`dir` holds zh-CN/ and en/ with the same .md files): the same
 * files; in each, the same sequence of heading levels, the same placeholders as often, and the same command lines in
 * the code blocks, in the same order (sameCommand: the English examples may be English). Answers the problems found.
 */
export function checkSkillBodies(dir, root = dir) {
  const problems = []
  const name = posix(relative(root, dir)) || '.'
  if (!LOCALES.every(locale => existsSync(join(dir, locale)))) return [`${name}: needs ${LOCALES.join(' and ')}`]
  const files = Object.fromEntries(LOCALES.map(locale => [locale, readdirSync(join(dir, locale)).filter(file => file.endsWith('.md')).sort()]))
  for (const locale of LOCALES) for (const file of files[locale]) {
    const other = LOCALES.find(l => l !== locale)
    if (!files[other].includes(file)) problems.push(`${name}: ${locale}/${file} has no ${other}/${file}`)
  }
  for (const file of files[LOCALES[0]].filter(file => files[LOCALES[1]].includes(file))) {
    const [a, b] = LOCALES.map(locale => skillOutline(readFileSync(join(dir, locale, file), 'utf8')))
    const [la, lb] = LOCALES
    const levels = outline => outline.headings.map(h => h.level).join(',')
    if (levels(a) !== levels(b)) {
      const at = a.headings.findIndex((h, i) => h.level !== b.headings[i]?.level)
      const where = at === -1 ? a.headings.length : at
      const shown = heading => heading ? '#'.repeat(heading.level) + ' ' + heading.text : 'none'
      problems.push(`${name}/${file}: ${a.headings.length} headings in ${la} but ${b.headings.length} in ${lb}; they differ from heading ${where + 1} (${la}: ${shown(a.headings[where])}; ${lb}: ${shown(b.headings[where])})`)
    }
    const counts = outline => Object.entries(outline.placeholders).sort(([x], [y]) => x.localeCompare(y)).map(([key, count]) => `${key}×${count}`).join(', ')
    if (counts(a) !== counts(b)) problems.push(`${name}/${file}: placeholders {${counts(a)}} in ${la} but {${counts(b)}} in ${lb}`)
    if (a.commands.length !== b.commands.length || a.commands.some((line, i) => !sameCommand(line, b.commands[i]))) {
      const onlyA = a.commands.filter(line => !b.commands.some(other => sameCommand(line, other))), onlyB = b.commands.filter(line => !a.commands.some(other => sameCommand(other, line)))
      const detail = [...onlyA.slice(0, 3).map(line => `only in ${la}: ${line}`), ...onlyB.slice(0, 3).map(line => `only in ${lb}: ${line}`)]
      problems.push(`${name}/${file}: the code blocks' command lines differ (${a.commands.length} in ${la}, ${b.commands.length} in ${lb})${detail.length ? ': ' + detail.join(' | ') : ': the same lines in another order'}`)
    }
  }
  return problems
}
const posix = path => path.split(sep).join('/')

// ---- Chinese written into the code (docs/i18n.md, "The consistency check") ----
// Words people read live in the dictionaries. What is left in Chinese in the code is what a program reads (a marker
// it parses, a stored folder or value, a word another program sends), logs, and the few names said in their own
// language; each such literal is on the allowlist with its reason. Anything else Chinese in these files is a new word
// that was not put into the dictionaries, and the check fails on it.
const HAN = /\p{Script=Han}/u
/** Where Chinese literals are looked for: the two pages, the management page's code (not its tests), the Skill's Python. */
export const LITERAL_TARGETS = [
  { files: ['server/panel-page/page.html', 'server/skill-assets/home.html'] },
  // Tests and their setup keep Chinese test data (docs/i18n.md, "Tests"): they are not what a person reads.
  { dir: 'src/admin', extensions: ['.vue', '.ts'], except: /(?:\.test\.ts|[\\/]test-setup\.ts)$/ },
  { dir: 'server/skill-assets', extensions: ['.py'], depth: 1 },
]
export const ALLOWLIST_FILE = 'scripts/i18n-allowlist.json'
/** The kinds of reasons a Chinese literal may stay in the code. */
export const ALLOWLIST_KINDS = Object.freeze({
  marker: 'a marker code parses or recognises (in what people, agents or an older server wrote)',
  stored: 'a stored value, folder or tag name that programs compare',
  protocol: 'a word another program sends or accepts as it is',
  compat: 'recognises what an older server says in Chinese',
  name: 'a name said in its own language whatever the page is in',
  log: 'a log line or diagnostic record; logs are not translated',
  decoration: 'a picture drawn with characters, the same in both languages',
})

const typescript = () => createRequire(import.meta.url)('typescript')
/** The Chinese string, template and regular-expression literals (and Chinese names) of a script, with the calls they sit in. */
export function scriptLiterals(code, { fileName = 'page.js', line = 1, typescript: isTs = false } = {}) {
  const ts = typescript()
  const source = ts.createSourceFile(fileName, code, ts.ScriptTarget.ES2022, true, isTs ? ts.ScriptKind.TS : ts.ScriptKind.JS)
  const out = []
  const callsOf = node => {
    const names = []
    for (let up = node.parent; up; up = up.parent) {
      if (!ts.isCallExpression(up) && !ts.isNewExpression(up)) continue
      const callee = up.expression
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : ''
      if (name) names.push(name)
    }
    return names
  }
  const visit = node => {
    let text = null
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) || ts.isRegularExpressionLiteral(node) || ts.isIdentifier(node)) text = node.text
    if (text !== null && HAN.test(text)) out.push({ text, line: line + source.getLineAndCharacterOfPosition(node.getStart(source)).line, calls: callsOf(node) })
    ts.forEachChild(node, visit)
  }
  visit(source)
  return out
}

/**
 * The Chinese string literals of Python source, with the calls they sit in. Comments are not literals, and neither is
 * a string that is a statement of its own (a docstring): both only explain the code.
 */
export function pythonLiterals(code) {
  const out = [], brackets = []
  let i = 0, line = 1, lineStart = true, last = ''
  const startsStatement = () => lineStart && !brackets.length
  while (i < code.length) {
    const c = code[i]
    if (c === '\n') { line++; i++; if (!brackets.length) lineStart = true; continue }
    if (c === '#') { while (i < code.length && code[i] !== '\n') i++; continue }
    if (c === '\\' && code[i + 1] === '\n') { i += 2; line++; continue }
    if (c === ' ' || c === '\t' || c === '\r' || c === '\f') { i++; continue }
    const quote = /^([rRbBuUfF]{0,2})('''|"""|'|")/.exec(code.slice(i, i + 5))
    if (quote) {
      const statement = startsStatement(), at = line, mark = quote[2]
      let j = i + quote[0].length
      const begin = j
      while (j < code.length && !code.startsWith(mark, j)) {
        if (code[j] === '\\') { if (code[j + 1] === '\n') line++; j += 2; continue }
        if (code[j] === '\n') { if (mark.length === 1) break; line++ }
        j++
      }
      const text = code.slice(begin, j)
      i = Math.min(code.length, j + mark.length)
      // A string alone on its line at the top level of a statement is a docstring (or an unused expression).
      let k = i
      while (k < code.length && (code[k] === ' ' || code[k] === '\t' || code[k] === '\r')) k++
      const alone = statement && (k >= code.length || code[k] === '\n' || code[k] === '#')
      if (!alone && HAN.test(text)) out.push({ text, line: at, calls: brackets.filter(Boolean).reverse() })
      lineStart = false; last = '"'
      continue
    }
    const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(code.slice(i, i + 80))
    if (word) { last = word[0]; i += word[0].length; lineStart = false; continue }
    if (c === '(' || c === '[' || c === '{') brackets.push(c === '(' && /^[A-Za-z_]/.test(last) && !['if', 'elif', 'while', 'for', 'in', 'not', 'and', 'or', 'return', 'yield', 'lambda', 'else', 'assert', 'with', 'is'].includes(last) ? last : '')
    else if (c === ')' || c === ']' || c === '}') brackets.pop()
    last = c; lineStart = false; i++
  }
  return out
}

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr'])
const quotedStrings = (text, base) => [...String(text).matchAll(/(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)].filter(m => HAN.test(m[2])).map(m => ({ text: m[2], line: base }))
/**
 * The Chinese of a page or a Vue template: text between tags, attribute values, what its scripts and styles hold
 * (`vue`: attributes bound to code and {{ }} are read as code). Each text literal says the elements it is inside
 * (`within`: their ids as #id and classes as .class), comments are left out.
 */
export function markupLiterals(markup, { vue = false, fileName = 'page.html', line: first = 1 } = {}) {
  const out = [], open = []
  const lineAt = index => first + (markup.slice(0, index).match(/\n/g)?.length ?? 0)
  const pattern = /<!--[\s\S]*?-->|<(\/?)([A-Za-z][\w:.-]*)((?:\s+[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+|<)/g
  let match
  while ((match = pattern.exec(markup)) !== null) {
    const [whole, closing, rawTag, attributes = '', selfClosing, text] = match
    if (whole.startsWith('<!--')) continue
    if (text !== undefined) {
      const within = open.flatMap(el => [...(el.id ? [`#${el.id}`] : []), ...el.classes.map(name => `.${name}`)])
      const at = lineAt(match.index)
      if (vue) {
        for (const part of text.split(/(\{\{[\s\S]*?\}\})/)) {
          if (part.startsWith('{{')) out.push(...quotedStrings(part, at).map(hit => ({ ...hit, within })))
          else if (HAN.test(part)) out.push({ text: part.replace(/\s+/g, ' ').trim(), line: at, within })
        }
      } else if (HAN.test(text)) out.push({ text: text.replace(/\s+/g, ' ').trim(), line: at, within })
      continue
    }
    const tag = rawTag.toLowerCase(), at = lineAt(match.index)
    if (closing) {
      const index = open.map(el => el.tag).lastIndexOf(tag)
      if (index !== -1) open.length = index
      continue
    }
    const attrs = {}
    for (const [, name, value] of attributes.matchAll(/([^\s=>/]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s>]+))?/g)) {
      const raw = value === undefined ? '' : /^["']/.test(value) ? value.slice(1, -1) : value
      attrs[name] = raw
      if (!HAN.test(raw)) continue
      if (vue && /^(?::|@|#|v-)/.test(name)) out.push(...quotedStrings(raw, at))
      else out.push({ text: raw, line: at, attribute: name })
    }
    if (tag === 'script' || tag === 'style') {
      const end = markup.indexOf(`</${tag}`, pattern.lastIndex)
      const body = markup.slice(pattern.lastIndex, end === -1 ? markup.length : end)
      const bodyLine = lineAt(pattern.lastIndex)
      if (tag === 'script' && !/json/i.test(attrs.type || '')) out.push(...scriptLiterals(body, { fileName, line: bodyLine, typescript: /^ts/i.test(attrs.lang || '') }))
      if (tag === 'style') {
        const css = body.replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\n]/g, ' '))
        for (const [, , words] of css.matchAll(/(['"])((?:\\.|(?!\1)[^\\])*)\1/g)) if (HAN.test(words)) out.push({ text: words, line: bodyLine })
        const bare = css.replace(/(['"])(?:\\.|(?!\1)[^\\])*\1/g, '')
        if (HAN.test(bare)) out.push({ text: bare.match(/[^\s;{}]*\p{Script=Han}[^\s;{}]*/u)[0], line: bodyLine })
      }
      pattern.lastIndex = end === -1 ? markup.length : end
      continue
    }
    if (!selfClosing && !VOID_TAGS.has(tag)) open.push({ tag, id: attrs.id || '', classes: String(attrs.class || '').split(/\s+/).filter(Boolean) })
  }
  return out
}

/** The Chinese literals of one file of the code, by its kind. */
export function fileLiterals(text, file) {
  const source = String(text).replace(/\r\n/g, '\n')
  if (file.endsWith('.py')) return pythonLiterals(source)
  if (file.endsWith('.ts')) return scriptLiterals(source, { fileName: basename(file), typescript: true })
  if (file.endsWith('.vue')) {
    // A component: its template is markup with code in it, its script TypeScript, its style CSS.
    const template = /^<template[^>]*>([\s\S]*)<\/template>/m.exec(source)
    const rest = template ? source.slice(0, template.index) + source.slice(template.index).replace(template[0], match => match.replace(/[^\n]/g, ' ')) : source
    const line = template ? source.slice(0, template.index).split('\n').length : 1
    return [...(template ? markupLiterals(template[1], { vue: true, fileName: basename(file), line }) : []), ...markupLiterals(rest, { fileName: basename(file) })]
  }
  return markupLiterals(source, { fileName: basename(file) })
}

/** The files the check reads for Chinese literals, from the repository root. */
export function literalFiles(root, targets = LITERAL_TARGETS) {
  const found = []
  for (const target of targets) {
    for (const file of target.files || []) if (existsSync(join(root, file))) found.push(join(root, file))
    if (!target.dir || !existsSync(join(root, target.dir))) continue
    const walk = (dir, depth) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name) && entry.name !== 'locales' && (!target.depth || depth + 1 < target.depth)) walk(path, depth + 1); continue }
        if (target.extensions.some(ext => entry.name.endsWith(ext)) && !target.except?.test(path)) found.push(path)
      }
    }
    walk(join(root, target.dir), 0)
  }
  return [...new Set(found)].sort()
}

/** Whether an allowlist entry takes in a literal: its words (`text`, or `match` for a pattern), and where it sits (`call`, `within`). */
function covers(entry, literal) {
  if (entry.text !== undefined && entry.text !== literal.text) return false
  if (entry.match !== undefined && !new RegExp(`^(?:${entry.match})$`, 'u').test(literal.text)) return false
  if (entry.call !== undefined && !(literal.calls || []).includes(entry.call)) return false
  if (entry.within !== undefined && !(literal.within || []).includes(entry.within)) return false
  return true
}

/**
 * Every Chinese literal of the code against the allowlist (`{ "<file>": [{ text | match, call?, within?, kind, why }] }`):
 * the problems (a literal no entry takes in, an entry without a reason, an entry nothing needs any more), and what was
 * found: `{ problems, files, literals, entries, kinds }`.
 */
export function checkLiterals(root, { targets = LITERAL_TARGETS, allowlist } = {}) {
  const problems = []
  if (allowlist === undefined) {
    const file = join(root, ALLOWLIST_FILE)
    try { allowlist = existsSync(file) ? JSON.parse(read(file)) : {} } catch (error) { problems.push(`${ALLOWLIST_FILE}: not valid JSON (${error.message})`); allowlist = {} }
  }
  const files = literalFiles(root, targets).map(file => posix(relative(root, file)))
  const kinds = {}, used = new Set()
  let literals = 0, entries = 0
  for (const [file, list] of Object.entries(allowlist)) {
    if (file.startsWith('$')) continue
    if (!files.includes(file)) problems.push(`${ALLOWLIST_FILE}: ${file} is not one of the files the check reads`)
    if (!Array.isArray(list)) { problems.push(`${ALLOWLIST_FILE}: ${file} must be a list of entries`); continue }
    list.forEach((entry, index) => {
      entries++
      const name = `${ALLOWLIST_FILE}: ${file} entry ${index + 1}${entry?.text !== undefined ? ` (${JSON.stringify(entry.text)})` : entry?.call ? ` (in ${entry.call}())` : ''}`
      if (!entry || typeof entry !== 'object' || ['text', 'match', 'call', 'within'].every(field => entry[field] === undefined)) problems.push(`${name}: says neither the words (text, match) nor where they are (call, within)`)
      if (!Object.hasOwn(ALLOWLIST_KINDS, entry?.kind)) problems.push(`${name}: kind must be one of ${Object.keys(ALLOWLIST_KINDS).join(', ')}`)
      else kinds[entry.kind] = (kinds[entry.kind] ?? 0) + 1
      if (typeof entry?.why !== 'string' || !entry.why.trim()) problems.push(`${name}: has no reason (why)`)
      if (entry?.match !== undefined) try { new RegExp(entry.match, 'u') } catch { problems.push(`${name}: match is not a regular expression`) }
    })
  }
  for (const file of files) {
    const list = Array.isArray(allowlist[file]) ? allowlist[file] : []
    for (const literal of fileLiterals(read(join(root, file)), file)) {
      literals++
      const taking = list.map((entry, index) => { try { return entry && typeof entry === 'object' && covers(entry, literal) ? index : -1 } catch { return -1 } }).filter(index => index !== -1)
      for (const index of taking) used.add(`${file}#${index}`)
      if (!taking.length) problems.push(`${file}:${literal.line}: Chinese in the code, ${JSON.stringify(literal.text)}: put the words in the dictionaries and call t(), or, if a program reads it, add it to ${ALLOWLIST_FILE} with the reason`)
    }
  }
  for (const [file, list] of Object.entries(allowlist)) {
    if (file.startsWith('$') || !Array.isArray(list) || !files.includes(file)) continue
    list.forEach((entry, index) => { if (!used.has(`${file}#${index}`)) problems.push(`${ALLOWLIST_FILE}: ${file} entry ${index + 1}${entry?.text !== undefined ? ` (${JSON.stringify(entry.text)})` : ''} takes in nothing any more; remove it`) })
  }
  return { problems, files: files.length, literals, entries, kinds }
}


/** The whole check: `{ sets, problems, unused }`. */
export function runCheck(root = join(dirname(fileURLToPath(import.meta.url)), '..'), { scans = SCANS, targets = LITERAL_TARGETS } = {}) {
  const problems = [], unused = []
  const sets = discoverSets(root)
  const results = sets.map(set => ({ set, ...checkSet(set, root) }))
  for (const result of results) problems.push(...result.problems)
  const setAt = dir => results.find(result => posix(relative(root, result.set.dir)) === dir)
  if (!setAt('server/i18n/locales')) problems.push('server/i18n/locales: not found')
  for (const scan of scans) {
    const found = setAt(scan.set)
    if (!found) {
      // A line whose code is there but whose dictionaries are not (moved or renamed) is a mistake; a repository
      // without that code at all (a test's little one) has nothing for the line to check. `requiredBy` narrows "its
      // code" to the one file that reads the set (the Skill's Python set: dazi_i18n.py, not every Skill asset).
      const codeThere = scan.requiredBy ? existsSync(join(root, scan.requiredBy)) : scan.sources.some(path => existsSync(join(root, path)))
      if (scan.set !== 'server/i18n/locales' && codeThere) problems.push(`${scan.set}: not found`)
      continue
    }
    const defined = key => found.keys.has(key) || found.keys.has(`${key}.other`)
    const namespaces = [...new Set([...found.keys.keys()].map(key => key.split('.')[0]))]
    const named = new Set(), prefixes = new Set()
    const sources = scan.sources.flatMap(path => {
      const full = join(root, path)
      if (!existsSync(full)) return []
      return statSync(full).isDirectory() ? filesUnder(full, name => scan.extensions.some(ext => name.endsWith(ext))) : [full]
    }).filter(file => !(scan.except || []).includes(posix(relative(root, file))))
    for (const file of [...new Set(sources)]) {
      const source = read(file), where = posix(relative(root, file))
      if (scan.appError) for (const [, code] of source.matchAll(/\bappError\(\s*['"]([^'"]+)['"]/g)) if (!found.codes.has(code)) problems.push(`${where}: appError('${code}') has no <namespace>.error.${code} in ${scan.set}`)
      const keys = namedKeys(source, namespaces)
      for (const key of keys.names) {
        if (scan.skip?.test(key)) continue
        named.add(key)
        if (!defined(key)) problems.push(`${where}: ${key} is not in the dictionaries`)
      }
      for (const prefix of keys.prefixes) prefixes.add(prefix)
    }
    // Error codes are reached through appError, and keys under a prefix the code builds on ('home.login.error.' + code)
    // through that prefix; the rest nothing names is listed for information only.
    for (const key of found.keys.keys()) {
      const base = key.replace(PLURAL, '')
      if (named.has(key) || named.has(base) || /\.error\.[A-Z]/.test(key) || [...prefixes].some(prefix => key.startsWith(prefix))) continue
      unused.push(key)
    }
  }
  for (const page of PAGES) {
    if (!existsSync(join(root, page))) continue
    const html = read(join(root, page))
    const script = /<script nonce="__NONCE__">\n([\s\S]*?)<\/script>/.exec(html.slice(html.lastIndexOf('<script nonce="__NONCE__">\n')))?.[1] ?? ''
    for (const hit of shadowedNames(script, basename(page))) problems.push(`${page}: the script declares its own ${hit.name} (script line ${hit.line}); rename it, it hides the translation function`)
  }
  const bodies = join(root, SKILL_BODIES)
  const skill = existsSync(bodies) ? { dir: SKILL_BODIES, files: readdirSync(join(bodies, LOCALES[0])).filter(file => file.endsWith('.md')).length } : null
  if (skill) problems.push(...checkSkillBodies(bodies, root))
  const { problems: literalProblems, ...literals } = checkLiterals(root, { targets })
  problems.push(...literalProblems)
  return { sets: results.map(result => ({ dir: posix(relative(root, result.set.dir)), layout: result.set.layout, keys: result.keys.size, codes: result.codes.size })), skill, literals, problems, unused }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { sets, skill, literals, problems, unused } = runCheck()
  for (const set of sets) console.log(`${set.dir}: ${set.keys} keys per language${set.codes ? `, ${set.codes} error codes` : ''}`)
  if (skill) console.log(`${skill.dir}: ${skill.files} Skill bodies per language`)
  console.log(`Chinese in the code: ${literals.literals} literals in the ${literals.files} files read, ${literals.entries} allowlist entries (${Object.entries(literals.kinds).map(([kind, count]) => `${kind} ${count}`).join(', ') || 'none'})`)
  if (process.argv.includes('--unused')) for (const key of unused) console.log(`unused: ${key}`)
  for (const problem of problems) console.error(`problem: ${problem}`)
  console.log(problems.length ? `${problems.length} problem(s)` : 'ok')
  process.exit(problems.length ? 1 : 0)
}
