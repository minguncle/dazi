// What the fact-conflict tests share: one project, its people, and a world in which the real services run on stores in memory.
import { vi } from 'vitest'
import { createFactConflictService, createMemoryFactConflictStore } from '../server/fact-conflicts.mjs'
import { createProjectContext, oneHitPerEntry } from '../server/context-api.mjs'
import { createMemoryContextImportStore } from '../server/context-imports.mjs'

const project = { id: 'p1', name: '项目甲', client: '客户甲' }
const root = 'viking://resources/客户/客户甲/项目甲', notes = `${root}/沉淀`
// They chose Chinese for themselves (docs/i18n.md): what the checks, the conflicts and the panel say to them is Chinese.
const writer = { id: 'u-new', name: '新作者', role: 'member', locale: 'zh-CN' }, earlier = { id: 'u-old', name: '旧作者', role: 'member', locale: 'zh-CN' }
const owner = { id: 'u-owner', name: '负责人', role: 'owner', locale: 'zh-CN' }, bystander = { id: 'u-other', name: '路人', role: 'member', locale: 'zh-CN' }
const as = (person, space = project) => ({ project: space, config: {}, principal: { kind: 'user', ...person } })
// What a person's Agent pushes: a statement of how things stand, long enough to be checked.
const entry = { title: '私信接待工具现状', content: '项目的私信接待已经全部换成乙工具，对外统一按这个口径说。', type: '决策', author: '新作者' }
const claimAgainst = (no, object = '私信接待工具') => ({ object, statement: '已换成乙工具', time: '现状', verdict: 'conflict', reason: '已有说法是还在用甲工具，新条目没给依据',
  conflict: { question: '私信现在用甲工具还是乙工具？', new_quote: '已经全部换成乙工具', existing_no: no, existing_quote: '暂时还用甲工具', existing_time: '现状' } })
const conflict = (...numbers) => ({ claims: (numbers.length ? numbers : [1]).map((no, at) => claimAgainst(no, at ? `私信接待工具${at}` : undefined)) })
const agrees = { claims: [{ object: '私信接待工具', statement: '已换成乙工具', time: '现状', verdict: 'consistent', basis: [1], reason: '一致' }] }

/** A project with a store that keeps tags and text in memory, the import records, a model that answers `w.answer`, and the two services wired as the server wires them. */
function world({ mode = 'on', answer = conflict(), pilotClients } = {}) {
  const w = { tags: new Map(), texts: new Map(), hits: [], legacy: [], answer, failTags: 0, indexNew: false, clock: Date.parse('2026-11-19T02:00:00Z') }
  const now = () => new Date(w.clock)
  w.imports = createMemoryContextImportStore()
  w.viking = vi.fn(async (_config, action, payload) => {
    if (action === 'find') return { resources: payload.limit === 5 ? w.legacy : payload.targetUri === root ? w.hits : [] }
    if (action === 'read') { if (!w.texts.has(payload.uri)) throw new Error('RESOURCE_NOT_FOUND'); return w.texts.get(payload.uri) }
    if (action === 'attrs') { if (!w.tags.has(payload.uri)) throw new Error('RESOURCE_NOT_FOUND'); return { attrs: { tags: w.tags.get(payload.uri) } } }
    if (action === 'set_tags') { if (w.failTags-- > 0) throw new Error('store away'); w.tags.set(payload.uri, payload.tags); return {} }
    const under = (keys, uri) => [...keys].filter(key => key.startsWith(`${uri}/`))
    if (action === 'rm') { w.tags.delete(payload.uri); for (const file of under(w.texts.keys(), payload.uri)) w.texts.delete(file); return {} }
    if (action === 'ls') {
      const folders = under(w.tags.keys(), payload.uri).map(uri => ({ uri, isDir: true }))
      if (payload.recursive) return [...folders, ...under(w.texts.keys(), payload.uri).map(uri => ({ uri, isDir: false }))]
      if (!w.tags.has(payload.uri) && !folders.length) throw new Error('RESOURCE_NOT_FOUND')
      return folders
    }
    return {}
  })
  w.addMarkdown = vi.fn(async (_config, { fileName, parent, tags, content }) => {
    const uri = `${parent}/${fileName.replace(/\.md$/, '')}`
    w.tags.set(uri, tags); w.texts.set(`${uri}/${fileName}`, content)
    // The real store finds an entry soon after it is written; a test that needs that turns it on.
    if (w.indexNew) w.hits.push({ uri: `${uri}/${fileName}`, score: 0.99, abstract: content.slice(0, 30) })
    return { root_uri: uri }
  })
  w.llm = { model: 'fake-model', distill: vi.fn(async () => w.answer) }
  // The alert channel of a Chinese deployment (DAZI_ALERT_LANG=zh-CN; createAlerts gives it as `locale`).
  w.alerts = { report: vi.fn(), locale: 'zh-CN' }
  w.rows = new Map()
  w.answers = new Map()
  w.store = createMemoryFactConflictStore({ now, rows: w.rows, answers: w.answers })
  w.projects = null
  // How often the service said that something changed for whoever tells the project's group.
  w.changes = 0
  w.logged = []; w.traced = []
  w.facts = createFactConflictService({ changed: () => { w.changes += 1; w.onChange?.() }, store: w.store, viking: w.viking, llm: w.llm, mode, imports: w.imports, oneHitPerEntry, alerts: w.alerts, log: line => w.logged.push(line), trace: line => w.traced.push(JSON.parse(line)), now,
    context: () => w.context, scopeFor: async (id, principal) => ({ project: { ...project, id }, config: {}, principal }),
    requireWrite: scope => { if (scope.principal.role === 'viewer') throw Object.assign(new Error('只读成员不能写入'), { statusCode: 403 }) },
    groupPeopleOfAll: projects => w.groups?.projectGroupsPeople(projects),
    projectsOf: async me => w.projects ?? [{ project, role: w.roles?.get(me.id) ?? me.role }], ...(pilotClients ? { pilotClients } : {}) })
  w.context = createProjectContext({ viking: w.viking, addMarkdown: w.addMarkdown, imports: w.imports, factConflicts: w.facts })
  /** An entry that is already in the project, with its import record: what a new write is compared against. */
  w.seed = async ({ name = '2026-11-10_私信接待口径', tags = ['type=决策', 'kind=口径汇总', '来源人=旧作者', '状态=有效'], by = 'u-old', text = '私信暂时还用甲工具接待，活动结束后再评估。', score = 0.9, place = notes } = {}) => {
    const uri = `${place}/${name}`, id = `seed-record-${w.hits.length + 1}`
    w.tags.set(uri, tags); w.texts.set(`${uri}/${name}.md`, text); w.hits.push({ uri: `${uri}/${name}.md`, score, abstract: text.slice(0, 30) })
    await w.imports.claim(project.id, id, 'f'); await w.imports.complete(project.id, id, { uri, tags, ...(by ? { by } : {}) })
    return uri
  }
  w.status = uri => w.tags.get(uri)?.find(tag => tag.startsWith('状态='))?.slice(3)
  w.open = () => w.store.listOpen(project.id)
  /** The usual start of a conflict: an entry is there, a contradicting one is pushed with `confirmConflicts`. */
  w.dispute = async (seed = {}, person = writer) => {
    const existing = await w.seed(seed), saved = await w.context.import(as(person), { ...entry, confirmConflicts: true })
    return { existing, saved, id: saved.conflicts[0].id }
  }
  return w
}

export { project, root, notes, writer, earlier, owner, bystander, as, entry, claimAgainst, conflict, agrees, world }

// Seed a pre-release reply without changing the open ticket.
export function legacyAnswer({ rows, answers }, id, person, pick, { note = '', statement = '', fromAgent = null } = {}) {
  const at = rows.get(id).createdAt
  answers.get(id).set(person.id, { userId: person.id, userName: person.name, pick, note, statement, fromAgent, createdAt: at, updatedAt: at })
}
