import { captureMode } from './conversation-excerpts.mjs'
import JSZip from 'jszip'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_LOCALE, normalizeLocale, requestLocale, t, userLocale } from './i18n/index.mjs'

/**
 * The Skill packages (docs/i18n.md): a project's (with its credential) and the generic one (none; people sign in with
 * `dazi.py start`), each in Chinese or English. The body is the same template in both packages,
 * skill-assets/skill/<locale>/project.md, with stable placeholders the generator fills in for the kind of package:
 * {{TITLE}}, {{GENERIC_RULES}} (skill-assets/skill/<locale>/generic.md, the generic package's own rules), {{IDENTITY}}
 * and {{CREDENTIAL}}. The shorter words (description, title, the two sentences, agents/openai.yaml, the file name) are
 * in server/i18n/locales/<locale>/skill.json. The root file is always SKILL.md.
 */
const ASSETS = join(dirname(fileURLToPath(import.meta.url)), 'skill-assets')
const asset = name => readFile(join(ASSETS, name), 'utf8')
const DSH_PLUGIN_FILES = ['package.json', 'cordis.patch.yml', 'index.mjs']
// The Skill's own words in both languages (dazi_i18n.py and its dictionaries). They go into the package before the
// scripts that read them: an update writes the files in this order, so a run in between never misses them.
const I18N_FILES = ['dazi_i18n.py', 'locales/zh-CN.json', 'locales/en.json']
const validProjectId = value => value === 'general' || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)

export const GENERIC_VERSION = '1.39.0'

/** The language of a package: any zh or en tag; anything else is English. */
export const skillPackageLocale = value => normalizeLocale(value) ?? DEFAULT_LOCALE

/**
 * The language a Skill download is made in: `X-Dazi-Lang` (a command line with DAZI_LANG set), the downloader's
 * own setting when the request says who they are (`user`), the `lang` the link asks for (the home page and the panel
 * put the language they show), the `dazi_lang` cookie, `Accept-Language`, English.
 */
export function skillLocale(req, user = null) {
  const found = requestLocale(req)
  if (found.source === 'header') return found.locale
  const own = userLocale(user)
  if (own) return own
  const asked = req?.query?.lang
  const link = normalizeLocale(Array.isArray(asked) ? asked[0] : asked)
  if (link) return link
  return found.locale
}

// The words of each kind of package, by key, so that the dictionaries' check sees every one of them named.
const WORDS = {
  project: {
    description: 'skill.project.description', title: 'skill.project.title', identity: 'skill.project.identity', credential: 'skill.project.credential',
    displayName: 'skill.project.displayName', shortDescription: 'skill.project.shortDescription', defaultPrompt: 'skill.project.defaultPrompt', fileName: 'skill.project.fileName',
  },
  generic: {
    description: 'skill.generic.description', title: 'skill.generic.title', identity: 'skill.generic.identity', credential: 'skill.generic.credential',
    displayName: 'skill.generic.displayName', shortDescription: 'skill.generic.shortDescription', defaultPrompt: 'skill.generic.defaultPrompt', fileName: 'skill.generic.fileName',
  },
}
const PLACEHOLDER = /\{\{([A-Z_]+)\}\}/g

/**
 * The body template filled in. Every placeholder has to be there exactly once and get a value, and none may be left
 * over: a template that lost one (in a translation, say) fails the build instead of making a package that silently
 * lacks its credential note.
 */
export function fillSkillTemplate(template, values) {
  const counts = {}
  for (const [, name] of template.matchAll(PLACEHOLDER)) counts[name] = (counts[name] ?? 0) + 1
  for (const name of Object.keys(values)) if (counts[name] !== 1) throw new Error(`Skill template: {{${name}}} appears ${counts[name] ?? 0} times, not once`)
  for (const name of Object.keys(counts)) if (!Object.prototype.hasOwnProperty.call(values, name)) throw new Error(`Skill template: no value for {{${name}}}`)
  // A half-written placeholder ({{TITLE}, {{ TITLE }}) is a mistake too; what the values bring (a project's name) is not.
  if (template.replace(PLACEHOLDER, '').includes('{{')) throw new Error('Skill template: something like a placeholder is left over')
  return template.replace(PLACEHOLDER, (_whole, name) => values[name])
}

/** SKILL.md of `kind` ('project' or 'generic') in `locale`: the front matter, then the body. */
function captureRules(text, locale, mode) {
  if (mode !== 'excerpt') return text
  return text.split('\n').map(line => {
    if (/^   - (?:项目和团队的经验|Project and team experience)/.test(line)) return t(locale, 'skill.capture.share')
    if (/^- [*][*](?:对话原文不保存|Conversation text is not stored)/.test(line)) return t(locale, 'skill.capture.text')
    if (/^- [*][*](?:项目的只有项目成员能看|Project things only project members)/.test(line)) return t(locale, 'skill.capture.access')
    return line
  }).join('\n')
}

async function skillDocument(kind, locale, { skillName, name = '', mode }) {
  const words = WORDS[kind]
  const [template, generic] = await Promise.all([asset(`skill/${locale}/project.md`), kind === 'generic' ? asset(`skill/${locale}/generic.md`) : ''])
  if (/\{\{/.test(generic)) throw new Error('Skill template: generic.md must hold no placeholder')
  const body = fillSkillTemplate(template.replace(/\r\n/g, '\n'), {
    TITLE: kind === 'generic' ? t(locale, words.title) : t(locale, words.title, { name: JSON.stringify(name) }),
    // The generic rules come right after the title, before the shared part, three blank lines after them as always.
    GENERIC_RULES: kind === 'generic' ? captureRules(generic, locale, mode).replace(/\r\n/g, '\n').trimEnd() + '\n\n\n\n' : '',
    IDENTITY: t(locale, words.identity),
    CREDENTIAL: t(locale, words.credential),
  })
  const front = ['---', `name: ${skillName}`, `description: ${t(locale, words.description)}`, `version: ${GENERIC_VERSION}`, '---']
  return front.join('\n') + '\n\n' + body
}

function openaiYaml(kind, locale, { name = '', skillName }) {
  const words = WORDS[kind]
  return `interface:\n  display_name: ${JSON.stringify(t(locale, words.displayName, { name }))}\n  short_description: ${JSON.stringify(t(locale, words.shortDescription))}\n  default_prompt: ${JSON.stringify(t(locale, words.defaultPrompt, { skill: skillName }))}\n`
}

async function scripts() {
  const [i18n, client, vault, vaultMcp, vaultHooks, dshHistory, dshPlugin] = await Promise.all([
    Promise.all(I18N_FILES.map(asset)), asset('project-client.py'), asset('dazi.py'), asset('dazi_mcp.py'), asset('dazi_hooks.py'), asset('dsh_history.mjs'), Promise.all(DSH_PLUGIN_FILES.map(file => asset(`dsh-plugin/${file}`))),
  ])
  return root => {
    I18N_FILES.forEach((file, index) => root.file(`scripts/${file}`, i18n[index]))
    root.file('scripts/project_client.py', client, { unixPermissions: '755' })
    root.file('scripts/dazi.py', vault, { unixPermissions: '755' })
    root.file('scripts/dazi_mcp.py', vaultMcp, { unixPermissions: '755' })
    root.file('scripts/dazi_hooks.py', vaultHooks, { unixPermissions: '755' })
    root.file('scripts/dsh_history.mjs', dshHistory)
    DSH_PLUGIN_FILES.forEach((file, index) => root.file(`scripts/dsh-plugin/${file}`, dshPlugin[index]))
  }
}

const zipped = zip => zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX', compression: 'DEFLATE', compressionOptions: { level: 9 } })

function platformBase(value) {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) throw new Error('Invalid Dazi platform address')
  return url.toString().replace(/\/$/, '')
}

/** A project's Skill: its credential inside, so it is made for each download and never kept. */
export async function buildProjectSkillArchive(input) {
  const projectId = String(input?.projectId ?? '')
  const name = String(input?.name ?? '').trim()
  const credential = String(input?.credential ?? '')
  if (!validProjectId(projectId) || !name || /[\r\n\u0000-\u001f]/.test(name) || !credential || /[\r\n]/.test(credential)) throw new Error('Invalid project Skill configuration')
  const platformApiBaseUrl = platformBase(input.platformApiBaseUrl)
  const locale = skillPackageLocale(input?.locale)
  const skillName = `dazi-project-${projectId}`
  const [document, addScripts] = await Promise.all([skillDocument('project', locale, { skillName, name }), scripts()])
  const zip = new JSZip(), root = zip.folder(skillName)
  root.file('SKILL.md', document)
  root.file('agents/openai.yaml', openaiYaml('project', locale, { name: `${name}`, skillName }))
  root.file('config.json', JSON.stringify({ schemaVersion: 1, projectId, platformApiBaseUrl, credential }, null, 2) + '\n', { unixPermissions: '600' })
  addScripts(root)
  return { fileName: t(locale, WORDS.project.fileName, { name: name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-') }), buffer: await zipped(zip) }
}

// The generic package is the same for everyone with the same address, version and language, so a few are kept.
const GENERIC_KEPT = 8
const genericPackages = new Map()

async function makeGenericSkill(base, locale, mode) {
  const skillName = 'dazi'
  const [document, addScripts] = await Promise.all([skillDocument('generic', locale, { skillName, mode }), scripts()])
  const zip = new JSZip(), root = zip.folder(skillName)
  root.file('SKILL.md', document)
  root.file('agents/openai.yaml', openaiYaml('generic', locale, { skillName }))
  // The package's language: its auto-update asks for the same one unless the person chose another (dazi_hooks.py).
  root.file('config.json', JSON.stringify({ schemaVersion: 2, platformApiBaseUrl: base, locale }, null, 2) + '\n')
  addScripts(root)
  return { fileName: t(locale, WORDS.generic.fileName), buffer: await zipped(zip) }
}

/** A Skill with no credential at all: people sign in with `dazi.py login`. `locale`: any zh or en tag, else English. */
export async function buildGenericSkillArchive({ platformApiBaseUrl, locale } = {}) {
  const base = platformBase(platformApiBaseUrl), language = skillPackageLocale(locale)
  const mode = captureMode()
  const key = `generic|${mode}|${GENERIC_VERSION}|${language}|${base}`
  let made = genericPackages.get(key)
  if (!made) {
    if (genericPackages.size >= GENERIC_KEPT) genericPackages.delete(genericPackages.keys().next().value)
    made = makeGenericSkill(base, language, mode)
    genericPackages.set(key, made)
    made.catch(() => { if (genericPackages.get(key) === made) genericPackages.delete(key) })
  }
  const archive = await made
  return { ...archive }
}
