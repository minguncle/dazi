import { randomUUID } from 'node:crypto'
import { DEFAULT_LOCALE, appError, seenLocale, t, userLocale } from './i18n/index.mjs'
import { list, readerLocale, systemEvent, words } from './system-events.mjs'

/**
 * Agents send conversation text and the model distills it along two tracks with different bars.
 * Personal rules steer every future prompt, so they stay few and strict: the database row is the source of truth for
 * recall, so another agent sees a new rule on its next prompt instead of waiting for OpenViking to index it, and the
 * copy in the personal space keeps it searchable and browsable.
 * Team knowledge is what colleagues would want to find: know-how and blockers from real work go straight into the
 * project or department space they belong to, filed by kind and domain, so a lesson does not stay with whoever hit it.
 * Going wider than that space is a promotion. For now it is approved on the spot (reviewShares turns review back on), and
 * an admin can revoke it. An item that may be in the wrong place stays a suggestion for its author, and one carrying a
 * credential or a phone number is never shared.
 *
 * Recall discloses progressively: always-on rules go out in full, a scene rule only when the prompt carries one of
 * its triggers, and every other scene rule as a bare title the agent can open. Most prompts need few of them.
 */
const PERSONAL_CLIENT = '个人空间'
const MAX_TEXT = 60_000
const KINDS = { 偏好: '规范', 边界: '规范', 经验: '案例', 卡点: '案例', 决策: '决策', 产物: '案例', 进展: '实体' }
const RECALL_KINDS = ['偏好', '边界', '经验']
const HISTORY_KINDS = ['偏好', '边界', '经验']
const MAX_ALWAYS = 30, MAX_MATCHED = 8, MAX_INDEX = 60
/** Filed by domain only where a space collects many of them; decisions and deliverables stay one flat list by date. */
const DOMAIN_KINDS = ['经验', '卡点']
export const DOMAINS = ['投放', '内容', '达人', '数据', '客户', '流程', '工具', '其他']
export const NOTE_DIRECTORY = new RegExp(`^(偏好|边界|决策|产物|进展|(经验|卡点)(/(${DOMAINS.join('|')}))?)$`)
const SHARE_TARGETS = ['department', 'company']
const MIN_CONFIDENCE = 0.7, MAX_PUBLISH = 3
/** How much of the rules already in force the distiller sees, so it can tell a new rule from one it has. */
const MAX_KNOWN_RULES = 80, KNOWN_BODY = 120
/** A rewrite shorter than this share of the rule it replaces has most likely lost the rule. */
const MIN_REWRITE_SHARE = 0.4
const UNMIRROR_RETRIES = [60_000, 180_000, 600_000]
/** Does not hold the process open: a retry lost to a restart only leaves a copy behind. */
const pause = ms => new Promise(resolve => { setTimeout(resolve, ms).unref?.() })
// Shared spaces are read by a whole team and there is nobody between the model and the write, so these never go in.
const SENSITIVE = /LTAI[0-9A-Za-z]{12,}|AKIA[0-9A-Z]{16}|\bsk-[0-9A-Za-z_-]{20,}|\bghp_[0-9A-Za-z]{30,}|\bxox[abp]-[0-9A-Za-z-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY|(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|密码|口令|密钥)\s*[:：=是为]\s*\S{6,}|(?<!\d)1[3-9]\d{9}(?!\d)|(?:wechat|weixin|微信号?)\s*[:：=]?\s*[a-zA-Z][a-zA-Z0-9_-]{5,19}/i

/** A commercial term followed closely by a figure: 报价 3 万, 返点 15%, 合同金额 120 万. */
const COMMERCIAL = /(报价|合同金额|合同额|返点|返佣|结算价|刊例价|折扣|佣金|服务费)[^。；;\n]{0,12}\d/

/** How long a suggestion waits for its own conversation before any other may take it up. */
const BACKLOG_AFTER_MS = 30 * 60_000

/**
 * What the model is told when it distills a conversation (memory.prompt.distill) or tidies a person's rules
 * (memory.prompt.tidy) is in the owner's language: the titles, bodies and questions it writes are read by them. Both
 * versions ask for the same JSON, with the same kind and domain values (in Chinese: code compares them).
 */
const distillPrompt = (locale, mode) => t(locale, 'memory.prompt.distill') + (mode === 'history' ? `\n\n${t(locale, 'memory.prompt.history')}` : '')
const tidyPrompt = locale => t(locale, 'memory.prompt.tidy')
// What the distiller is shown (memory.input.*), named the way its prompt names them.
const distillInput = (locale, { projects, teams, titles, known, conversation }) => [
  t(locale, 'memory.input.projects', { list: JSON.stringify(projects) }),
  t(locale, 'memory.input.departments', { list: JSON.stringify(teams) }),
  t(locale, 'memory.input.titles', { list: JSON.stringify(titles) }),
  t(locale, 'memory.input.rules'),
  known || t(locale, 'memory.input.none'),
  '',
  t(locale, 'memory.input.conversation'),
  conversation,
].join('\n')

// Rules stored before tiers existed are classified once (backfillTiers). They are all from before rules could be
// written in English, so this prompt stays as it is; its output is read by code, and its trigger words are taken
// from the rules themselves.
const TIER_PROMPT = `输入是一组用户规则的 JSON 数组，每条有 id、title、body。给每条分层，只输出一个 JSON 对象，不要输出其他文字。

tier=always 只给任何任务都该遵守的工作方式，比如语言、沟通方式、推进方式、验收标准、不分场景的红线；只在某类任务或领域才用得上的都是 tier=scene，拿不准时选 scene。
tier=scene 要写 triggers：2 到 6 个短词，是用户做这类任务时提示里很可能出现的词；tier=always 的 triggers 写空数组。

输出格式：
{"items":[{"id":"","tier":"always|scene","triggers":[]}]}`

/** Rules are tidied once a week per person, a few people per run, and only where there are enough rules to tidy. */
const TIDY_EVERY_MS = 7 * 24 * 3_600_000, TIDY_MIN_RULES = 4, TIDY_MAX_MERGES = 10, TIDY_MIN_SHARE = 0.6

/**
 * The language to write in for the person whose memory it is: their own choice, else the language their last visit
 * came to, else the language of what they wrote (`sample`), so that someone Dazi has not seen in a language yet is
 * not answered in English about rules they wrote in Chinese.
 */
const ownerLocale = (principal, sample = '') => userLocale(principal) ?? seenLocale(principal) ?? (/[\u3400-\u9fff]/.test(String(sample)) ? 'zh-CN' : DEFAULT_LOCALE)
/** A tidied rule's title: 30 characters in Chinese, as many words in English take about twice the room. */
const TITLE_MAX = { 'zh-CN': 30, en: 60 }
// An error with a code and words (memory.json) but, as before, no HTTP status: whoever calls the model says how it ends.
const statusless = error => { delete error.statusCode; return error }

export async function migrateMemories(pool) {
  // When each person's rules were last tidied, and what came of it; a run that failed leaves no row, so it is tried again.
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_memory_tidy (
    space_id VARCHAR(64) NOT NULL PRIMARY KEY, tidied_at DATETIME NOT NULL,
    merged INT NOT NULL DEFAULT 0, conflicts INT NOT NULL DEFAULT 0) CHARACTER SET utf8mb4`)
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_memories (
    id CHAR(36) NOT NULL PRIMARY KEY,
    space_id VARCHAR(64) NOT NULL,
    scope VARCHAR(16) NOT NULL,
    project VARCHAR(190) NOT NULL DEFAULT '',
    kind VARCHAR(16) NOT NULL,
    title VARCHAR(190) NOT NULL,
    body TEXT NOT NULL,
    status VARCHAR(16) NOT NULL,
    source_agent VARCHAR(32) NOT NULL DEFAULT '',
    source_session VARCHAR(128) NOT NULL DEFAULT '',
    hits INT NOT NULL DEFAULT 0,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    INDEX kb_memories_space_status (space_id, status, updated_at)
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
  // An empty tier means not classified yet; backfillTiers fills it in.
  for (const column of ["tier VARCHAR(8) NOT NULL DEFAULT ''", "triggers VARCHAR(255) NOT NULL DEFAULT ''", "directory VARCHAR(32) NOT NULL DEFAULT ''", "share VARCHAR(16) NOT NULL DEFAULT ''"]) {
    await pool.query(`ALTER TABLE kb_memories ADD COLUMN ${column}`).catch(error => { if (error?.code !== 'ER_DUP_FIELDNAME') throw error })
  }
}

export function llmFallbacks({ baseUrl, apiKey, env = process.env } = {}) {
  if (!baseUrl || !apiKey || String(env.DAZI_LLM_FALLBACK || '').trim().toLowerCase() === 'off') return []
  const model = String(env.DAZI_LLM_FALLBACK_MODEL || '').trim()
  if (!model) return []
  const other = String(env.DAZI_LLM_FALLBACK_BASE_URL || '').trim()
  const key = String(env.DAZI_LLM_FALLBACK_API_KEY || '').trim() || apiKey
  const same = (a, b) => String(a).replace(/\/+$/, '') === String(b).replace(/\/+$/, '')
  return [{ baseUrl, apiKey: key, model }, ...(!other || same(other, baseUrl) ? [] : [{ baseUrl: other, apiKey: key, model }])]
}

// What a failure says about the route. retry: try this route again; next: give the next route a go; neither: the request
// itself is wrong, every route would say the same. Messages are fixed text: never the gateway's or the model's words.
class LlmError extends Error {
  constructor(error, kind, { retry = false, next = false, fault = false } = {}) { super(error.message); Object.assign(this, statusless(error)); this.kind = kind; this.retry = retry; this.next = next; this.fault = fault }
}
async function failureOf(response) {
  const code = response.status
  // The route cannot serve this model or key: another route may. A 400 is the request itself, whatever its text says.
  if ([401, 403, 404].includes(code)) return new LlmError(appError('MEMORY_MODEL_FAILED', 400, { status: code }), `http-${code}`, { next: true, fault: true })
  if (code === 408 || code === 429 || code >= 500) {
    // Only here does the body matter: a gateway with no channel for the model says so, and retrying it is pointless.
    let body = ''
    try { body = await response.text() } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return new LlmError(appError('MEMORY_MODEL_TIMEOUT'), 'timeout', { retry: true, next: true, fault: true })
    }
    const missing = /model_not_found|no available channel/i.test(body)
    return new LlmError(appError('MEMORY_MODEL_FAILED', 400, { status: code }), `http-${code}`, { retry: !missing, next: true, fault: true })
  }
  return new LlmError(appError('MEMORY_MODEL_FAILED', 400, { status: code }), `http-${code}`)
}

export function createMemoryLlm({ baseUrl, apiKey, model, fallbacks = [], fetchFn = fetch, timeoutMs = 90_000, retries = 1, maxConcurrent = 3,
  stickyMs = 10 * 60_000, now = Date.now, log = message => console.warn(message), sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  if (!baseUrl || !apiKey || !model) return null
  const routes = [{ baseUrl, apiKey, model }, ...fallbacks.filter(r => r?.baseUrl && r?.apiKey && r?.model)]
    .map(r => ({ ...r, url: `${String(r.baseUrl).replace(/\/+$/, '')}/chat/completions`, host: (() => { try { return new URL(r.baseUrl).host } catch { return '?' } })() }))
  let active = 0
  const waiting = []
  // Waits for a free place, but not past the caller's deadline.
  const slot = async deadline => {
    if (active >= maxConcurrent) {
      await new Promise((resolve, reject) => {
        const entry = () => { clearTimeout(timer); resolve(true) }
        const timer = Number.isFinite(deadline) ? setTimeout(() => {
          const at = waiting.indexOf(entry)
          if (at >= 0) waiting.splice(at, 1)
          reject(new LlmError(appError('MEMORY_MODEL_TIMEOUT'), 'timeout'))
        }, Math.max(0, deadline - now() - 1000)) : null
        waiting.push(entry)
      })
      return   // handed over by release: active already counts this call
    }
    active += 1
  }
  // The place goes straight to the first in line, so nobody arriving meanwhile can take it.
  const release = () => { const next = waiting.shift(); if (next) next(); else active -= 1 }
  // When the first model fails and a later route answers, calls start at that route until a fixed time (not renewed by
  // later successes), then the first model is tried again. gen guards against an older call undoing a newer choice.
  const state = { start: 0, until: 0, gen: 0 }
  async function once(route, system, user, ms) {
    let response
    try {
      response = await fetchFn(route.url, {
        method: 'POST', headers: { Authorization: `Bearer ${route.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: route.model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
        signal: AbortSignal.timeout(ms),
      })
    } catch (error) {
      const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      throw new LlmError(timeout ? appError('MEMORY_MODEL_TIMEOUT') : appError('MEMORY_MODEL_NETWORK'), timeout ? 'timeout' : 'network', { retry: true, next: true, fault: true })
    }
    if (!response.ok) throw await failureOf(response)
    let text
    try { text = await response.text() } catch (error) {
      const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      throw new LlmError(timeout ? appError('MEMORY_MODEL_TIMEOUT') : appError('MEMORY_MODEL_NETWORK'), timeout ? 'timeout' : 'network', { retry: true, next: true, fault: true })
    }
    let content = ''
    try { content = String(JSON.parse(text)?.choices?.[0]?.message?.content ?? '') } catch { throw new LlmError(appError('MEMORY_MODEL_RESPONSE'), 'bad-response', { retry: true, next: true }) }
    const json = content.match(/\{[\s\S]*\}/)?.[0]
    if (!json) throw new LlmError(appError('MEMORY_MODEL_NOT_JSON'), 'no-json', { retry: true, next: true })
    try { return JSON.parse(json) } catch { throw new LlmError(appError('MEMORY_MODEL_BAD_JSON'), 'bad-json', { retry: true, next: true }) }
  }
  return {
    model,
    /**
     * timeoutMs, when given, is the whole budget from the moment of the call: queueing, every route and every retry.
     * Each request then gets what is left, or attemptMs if that is smaller. Without it each request gets timeoutMs.
     */
    async distill(system, user, requestOptions = {}) {
      const deadline = requestOptions.timeoutMs ? now() + requestOptions.timeoutMs : Infinity
      await slot(deadline)
      try {
        const maxRetries = requestOptions.retries ?? retries
        const gen = state.gen
        const first = now() < state.until ? state.start : 0
        let lastError, faulted = false
        const giveUp = error => {
          // Only a call that saw the routes themselves fail resets the choice, and only if nobody chose since it began.
          if (faulted && state.gen === gen && state.until) { state.until = 0; state.gen += 1 }
          return error
        }
        for (let i = first; i < routes.length; i += 1) {
          const route = routes[i]
          for (let attempt = 0; ; attempt += 1) {
            const left = deadline - now()
            if (left < 1000) throw giveUp(lastError ?? new LlmError(appError('MEMORY_MODEL_TIMEOUT'), 'timeout'))
            const ms = Math.min(requestOptions.attemptMs ?? (requestOptions.timeoutMs ? left : timeoutMs), left)
            try {
              const result = await once(route, system, user, ms)
              // Only a call that began on the current choice may make a new one: an older call must not overwrite it.
              if (i > 0 && faulted && state.gen === gen && !(now() < state.until && state.start === i)) { state.start = i; state.until = now() + stickyMs; state.gen += 1 }
              return result
            } catch (error) {
              lastError = error
              faulted ||= Boolean(error.fault)
              if (!error.next) throw giveUp(error)
              if (!error.retry || attempt >= maxRetries) break
              const pause = Math.min(1000 * (attempt + 1), deadline - now() - 1000)
              if (pause < 0) break
              await sleep(pause)
            }
          }
          if (i + 1 < routes.length) log(`[llm] ${route.model}@${route.host} 失败（${lastError.kind}），换 ${routes[i + 1].model}@${routes[i + 1].host}`)
        }
        throw giveUp(lastError)
      } finally { release() }
    },
  }
}

const clip = (value, limit) => [...String(value ?? '').trim()].slice(0, limit).join('')

/** Triggers are stored joined; a comma inside one word would split it, so it is dropped. */
function joinTriggers(value) {
  const words = (Array.isArray(value) ? value : []).map(word => clip(String(word).replaceAll(',', ' ').replaceAll('，', ' '), 16)).filter(Boolean)
  let joined = ''
  for (const word of words.slice(0, 8)) if (`${joined},${word}`.length <= 255) joined = joined ? `${joined},${word}` : word
  return joined
}
const tierOf = value => (value === 'always' ? 'always' : 'scene')
/** Where an entry is filed under 沉淀/. A personal space has few entries, so it goes by kind alone. */
const directoryOf = (kind, domain) => DOMAIN_KINDS.includes(kind) && domain ? `${kind}/${domain}` : kind

export function normalizeItems(result, projects, teams = []) {
  const known = new Set(projects), departments = new Set(teams)
  return (Array.isArray(result?.items) ? result.items : []).flatMap(item => {
    const title = clip(item?.title, 60).replace(/[/\\\u0000-\u001f]/g, ' ').trim()
    const action = ['new', 'update', 'forget'].includes(item?.action) ? item.action : 'new'
    const target = clip(item?.target, 190)
    if (action === 'forget') return target ? [{ action, target }] : []
    if (!title || !KINDS[item?.kind] || !clip(item?.body, 10)) return []
    const scope = ['personal', 'team'].includes(item?.scope) ? item.scope : 'project'
    const project = clip(item?.project, 190)
    // Nobody can answer "which project?" later without being interrupted, so an item with no home is not kept.
    if (scope === 'project' && !known.has(project)) return []
    if (scope === 'team' && !departments.has(project)) return []
    // Recall never reads 决策, so a personal one would be stored and then never used; a blocker of one's own is experience.
    const kind = scope === 'personal' && item.kind === '决策' ? '边界' : scope === 'personal' && item.kind === '卡点' ? '经验' : item.kind
    const shared = scope !== 'personal'
    const tier = shared ? 'scene' : tierOf(item?.tier)
    const domain = DOMAINS.includes(item?.domain) ? item.domain : '其他'
    return [{ action, target, scope, project: shared ? project : '', kind, title, body: clip(item?.body, 2000), tier,
      triggers: tier === 'always' || shared ? '' : joinTriggers(item?.triggers), directory: directoryOf(kind, shared ? domain : ''),
      // A department space is already the department's, so only the company is wider than it.
      share: shared && SHARE_TARGETS.includes(item?.share) && !(scope === 'team' && item.share === 'department') ? item.share : '', confidence: Number(item?.confidence) }]
  })
}

const row = r => ({ id: r.id, scope: r.scope, project: r.project, kind: r.kind, title: r.title, body: r.body, tier: r.tier ?? '', triggers: r.triggers ?? '', directory: r.directory ?? '', status: r.status, sourceAgent: r.source_agent, hits: r.hits, updatedAt: r.updated_at })
const comparable = text => String(text ?? '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

/**
 * Two titles that say the same thing: their two-character pieces mostly overlap (Jaccard 0.6 or more), or one holds
 * the other whole and the shorter still has six characters (a bare word like "周报" inside a longer title is not one).
 */
export function nearTitle(a, b) {
  const x = [...comparable(a)], y = [...comparable(b)]
  if (!x.length || !y.length) return false
  const [short, long] = x.length <= y.length ? [x.join(''), y.join('')] : [y.join(''), x.join('')]
  if (short.length >= 6 && long.includes(short)) return true
  const pairs = chars => new Set(chars.length < 2 ? [chars.join('')] : chars.slice(1).map((c, i) => chars[i] + c))
  const p = pairs(x), q = pairs(y)
  const shared = [...p].filter(piece => q.has(piece)).length
  return shared / (p.size + q.size - shared) >= 0.6
}

const TEAM_WORDS = ['部门', '团队', '同事', '组里', '全组']
/** What the user said, without the AI's replies. Text with no speaker marks is taken whole. */
const spoken = text => {
  const turns = text.split(/^(?=(?:用户|AI|助手)：)/m)
  return turns.some(turn => /^(?:AI|助手)：/.test(turn)) ? turns.filter(turn => turn.startsWith('用户：')).join('\n') : text
}
/**
 * A project is named, or its client is, somewhere in the conversation. A department space takes whatever its members
 * write, so the user must have said it is for the department or for colleagues: the AI's own wording does not count.
 */
const belongs = (text, place) => place.departmentId
  ? [place.name, ...TEAM_WORDS].some(word => spoken(text).includes(word))
  : [place.name, place.client].some(word => word && text.includes(word))
/** Department knowledge nobody asked to share stays with its author, as experience of their own. */
const keptPersonal = item => {
  const kind = item.kind === '决策' ? '边界' : item.kind === '卡点' ? '经验' : item.kind
  return { ...item, scope: 'personal', project: '', kind, directory: directoryOf(kind, ''), share: '', tier: 'scene', triggers: '' }
}

export function createMemoryService({ pool, llm, context, alerts, spaces = async () => [], reviewShares = false, now = () => new Date(), id = randomUUID, log = console.error, wait = pause, spaceScope = async () => null, notify = null }) {
  // The name an unreviewed share is approved under is kept with the share, in the language of whoever it is from.
  const shareOptions = locale => reviewShares ? {} : { approvedBy: { kind: 'system', id: 'memory-capture', name: t(locale, 'memory.share.approver') } }
  const spaceOf = scope => {
    if (scope.project?.client !== PERSONAL_CLIENT) throw appError('MEMORY_PERSONAL_SPACE_ONLY', 400)
    if (!scope.principal?.id) throw appError('MEMORY_USER_NEEDED', 403)
    return scope.project.id
  }
  const listRows = async (space, statuses) => {
    const [rows] = await pool.query('SELECT * FROM kb_memories WHERE space_id=? AND status IN (?) ORDER BY updated_at DESC LIMIT 200', [space, statuses])
    return rows
  }
  // The searchable copy is a convenience: recall never depends on it, so a slow OpenViking cannot delay an agent.
  // What the copy says of its own is in its owner's language. (Alert titles are keys: alerts.mjs says them in the channel's.)
  const mirror = (scope, memory) => {
    const day = new Date(now().getTime() + 8 * 3_600_000).toISOString().slice(0, 10)
    const locale = ownerLocale(scope.principal, `${memory.title}${memory.body}`)
    return Promise.resolve().then(() => context.import(scope, {
      title: memory.title, content: `# ${memory.title}\n\n${memory.body}\n\n${t(locale, 'memory.mirror.id', { id: memory.id })}`, type: KINDS[memory.kind], kind: memory.kind,
      author: scope.principal.name || t(locale, 'memory.author.self'), tags: [`日期=${day}`], requestId: `mem-${memory.id}`, confirmConflicts: true, directory: memory.directory || memory.kind,
    })).catch(error => {
      log(`Memory mirror failed: ${error.message}`)
      return alerts?.report('memory-mirror', 'memory.alert.mirror', error.message)
    })
  }
  /**
   * Writes team knowledge into its space. If that fails the author is asked instead, so a slow OpenViking loses nothing.
   * A corrected entry replaces the earlier version even when that one was shared: the shares move to the new version
   * (asked again, so under review they wait for a person once more).
   */
  const publish = async (scope, memory, open) => {
    const day = new Date(now().getTime() + 8 * 3_600_000).toISOString().slice(0, 10)
    const locale = ownerLocale(scope.principal, `${memory.title}${memory.body}`)
    try {
      const target = await open(memory.project)
      const saved = await context.import(target, {
        title: memory.title, content: `# ${memory.title}\n\n${memory.body}\n`, type: KINDS[memory.kind], kind: memory.kind,
        author: scope.principal.name || t(locale, 'memory.author.self'), tags: [`日期=${day}`], requestId: `mem-${memory.id}`, confirmConflicts: true, directory: memory.directory,
      }, undefined, { replaceShared: true })
      const asks = new Map((saved.withdrawn ?? []).map(p => [`${p.target}:${p.departmentId ?? ''}`, { target: p.target, department: p.departmentId ?? undefined }]))
      if (memory.share && ![...asks.values()].some(ask => ask.target === memory.share)) asks.set(memory.share, { target: memory.share })
      // A share that cannot be filed still leaves the entry in its own space, so it is not worth undoing the write.
      for (const ask of asks.values()) {
        await Promise.resolve(context.promote?.(target, { uri: saved.uri, ...ask, note: t(locale, 'memory.share.note') }, shareOptions(locale)))
          .catch(error => log(`Memory share request failed: ${error.message}`))
      }
    } catch (error) {
      log(`Memory publish failed: ${error.message}`)
      await pool.query('UPDATE kb_memories SET status=?, updated_at=? WHERE id=?', ['pending', now(), memory.id])
      await alerts?.report('memory-publish', 'memory.alert.publish', error.message)
    }
  }
  /**
   * Removes the searchable copy; its directory is named <date>_<title>, punctuation aside. A failure must not undo the forget.
   * A copy written moments ago is still being indexed and cannot be listed or removed yet, so the removal is tried again
   * in the background, and only the last failure is reported.
   */
  const unmirror = async (scope, memory, attempt = 0) => {
    // Taken before anything is awaited: the caller may be about to rename the row it passed.
    const before = { title: memory.title, space_id: memory.space_id, project: memory.project }
    const wanted = comparable(before.title)
    let failure, removed = 0
    try {
      const entries = await context.listNotes(scope)
      for (const entry of entries.filter(e => comparable(e.uri.split('/').pop()).endsWith(wanted))) { await context.removeNote(scope, entry.uri); removed += 1 }
    } catch (error) { failure = error }
    if (removed && !failure) return
    if (attempt < UNMIRROR_RETRIES.length) {
      void wait(UNMIRROR_RETRIES[attempt]).then(async () => {
        // Stored again under the same title in the meantime: that copy is a new one and stays.
        const [live] = await pool.query("SELECT id FROM kb_memories WHERE space_id=? AND title=? AND project=? AND status IN ('active','published') LIMIT 1", [before.space_id, before.title, before.project])
        if (!live.length) await unmirror(scope, before, attempt + 1)
      }).catch(error => log(`Memory mirror removal retry failed: ${error.message}`))
      return
    }
    if (!failure) return
    log(`Memory mirror removal failed: ${failure.message}`)
    await alerts?.report('memory-mirror', 'memory.alert.unmirror', failure.message)
  }
  /** Takes a published entry out of its project; removing it there withdraws its shares too. */
  const unpublish = (memory, open) => {
    const before = { ...memory }
    return Promise.resolve(before.project).then(open).then(target => unmirror(target, before), error => log(`Memory unpublish failed: ${error.message}`))
  }
  return {
    spaces,
    async capture(scope, { agent, sessionId, text, projects = [], mode = 'turn', open } = {}) {
      const space = spaceOf(scope)
      if (!llm) throw appError('MEMORY_UNAVAILABLE', 503)
      if (typeof text !== 'string' || !text.trim()) throw appError('REQUEST_INVALID', 400, null, { key: 'memory.invalid.text' })
      if (!['turn', 'history'].includes(mode)) throw appError('REQUEST_INVALID', 400, null, { key: 'memory.invalid.mode' })
      const names = Array.isArray(projects) ? projects.filter(p => typeof p === 'string').slice(0, 100) : []
      const existing = await listRows(space, ['active', 'pending', 'published'])
      const places = new Map((await spaces()).filter(place => names.includes(place.name)).map(place => [place.name, place]))
      const teams = [...places.values()].filter(place => place.departmentId).map(place => place.name)
      const conversation = text.slice(-MAX_TEXT)
      // The rules already in force, with the start of each: without it a rule said again in other words looks new.
      const rules = existing.filter(r => r.status === 'active' && r.scope === 'personal')
        .sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at)).slice(0, MAX_KNOWN_RULES)
      // The model is told in the owner's language, so what it writes (titles, bodies) is in it: their choice, the
      // language of their last visit, or else the language they speak in here.
      const locale = ownerLocale(scope.principal, spoken(conversation))
      const known = rules.map(r => `- ${t(locale, 'memory.input.rule', { title: r.title, body: clip(String(r.body ?? '').replace(/\s+/g, ' '), KNOWN_BODY) })}`).join('\n')
      const input = distillInput(locale, { projects: names.filter(name => !teams.includes(name)), teams, titles: existing.map(r => r.title), known, conversation })
      let result
      try { result = await llm.distill(distillPrompt(locale, mode), input, { timeoutMs: 140_000, attemptMs: 60_000 }) } catch (error) {
        await alerts?.report('memory-llm', 'memory.alert.distill', error.message)
        throw appError('MEMORY_DISTILL_FAILED', 503)
      }
      const at = now(), saved = [], suggestions = [], forgotten = [], published = [], source = [clip(agent, 32), clip(sessionId, 128)]
      for (const found of normalizeItems(result, names, teams)) {
        const home = places.get(found.project)
        const unasked = found.scope === 'team' && home && !belongs(conversation, home)
        if (unasked && found.confidence < MIN_CONFIDENCE) continue
        const item = unasked ? keptPersonal(found) : found
        const earlier = existing.find(r => r.title === (item.action === 'new' ? item.title : item.target))
        // Personal rules take effect at once, so the bar is held here and not left to the model alone.
        if (item.scope === 'personal' && item.action === 'new' && !earlier) {
          // A missing confidence counts as sure enough, as it does for shared items below.
          if (item.confidence < MIN_CONFIDENCE) { log(`Memory rule left out, not sure enough (${item.confidence}): ${item.title}`); continue }
          const twin = existing.find(r => r.scope === 'personal' && r.status === 'active' && nearTitle(r.title, item.title))
          if (twin) { log(`Memory rule left out, it repeats 「${twin.title}」: ${item.title}`); continue }
        }
        if (item.scope === 'personal' && item.action === 'update' && earlier?.scope === 'personal' &&
            [...String(item.body ?? '')].length < [...String(earlier.body ?? '')].length * MIN_REWRITE_SHARE) {
          log(`Memory rule kept as it was, the rewrite would lose most of it: ${earlier.title}`); continue
        }
        if (item.action === 'forget') {
          if (!earlier) continue
          const wasActive = earlier.status === 'active', wasPublished = earlier.status === 'published'
          await pool.query('UPDATE kb_memories SET status=?, updated_at=? WHERE id=?', ['forgotten', at, earlier.id])
          forgotten.push(earlier.title)
          if (wasActive) void unmirror(scope, earlier)
          if (wasPublished && open) void unpublish(earlier, open)
          continue
        }
        if (mode === 'history' && (item.scope !== 'personal' || !HISTORY_KINDS.includes(item.kind))) continue
        const shared = item.scope !== 'personal'
        if (shared && SENSITIVE.test(`${item.title}\n${item.body}`)) { log(`Memory kept out of ${item.project}: it looks like a credential or contact`); continue }
        // Prices and contract terms are the user's to file by hand; nothing distilled may carry a figure into a shared space.
        if (shared && COMMERCIAL.test(`${item.title}\n${item.body}`)) { log(`Memory kept out of ${item.project}: it carries a price or contract figure`); continue }
        const place = places.get(item.project)
        // Correcting an entry already published in that project needs no fresh judgement of where it belongs.
        const correcting = earlier?.status === 'published' && earlier.project === item.project
        const direct = shared && open && place && (correcting || (belongs(conversation, place) && !(item.confidence < MIN_CONFIDENCE))) && published.length < MAX_PUBLISH
        const status = shared ? (direct ? 'published' : 'pending') : 'active'
        const memory = { ...item, id: earlier?.id ?? id(), status }
        // A correction that moves the entry elsewhere leaves no copy behind where it was.
        if (earlier?.status === 'active' && status !== 'active') void unmirror(scope, earlier)
        if (earlier?.status === 'published' && !(status === 'published' && earlier.project === memory.project) && open) void unpublish(earlier, open)
        if (earlier) await pool.query('UPDATE kb_memories SET scope=?, project=?, kind=?, title=?, body=?, tier=?, triggers=?, directory=?, share=?, status=?, source_agent=?, source_session=?, updated_at=? WHERE id=?', [memory.scope, memory.project, memory.kind, memory.title, memory.body, memory.tier, memory.triggers, memory.directory, memory.share, status, ...source, at, earlier.id])
        else await pool.query('INSERT INTO kb_memories (id,space_id,scope,project,kind,title,body,tier,triggers,directory,share,status,source_agent,source_session,hits,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)', [memory.id, space, memory.scope, memory.project, memory.kind, memory.title, memory.body, memory.tier, memory.triggers, memory.directory, memory.share, status, ...source, at, at])
        const brief = { id: memory.id, scope: memory.scope, project: memory.project, kind: memory.kind, title: memory.title, body: memory.body, directory: memory.directory }
        if (status === 'active') { saved.push(brief); void mirror(scope, memory) }
        else if (status === 'published') { published.push(brief); void publish(scope, memory, open) }
        else suggestions.push(brief)
      }
      return { saved, suggestions, forgotten, published }
    },
    /**
     * What an agent loads before it starts. Without a query (a client older than 1.6.1) every rule goes out as before.
     * Rules not classified yet count as always-on, so nothing goes quiet before backfillTiers reaches them.
     * hits counts only rules matched to a task: always-on rules go out every turn, so counting them says nothing.
     * A suggestion is asked about only in the conversation it came from; in any other it is an unrelated interruption.
     */
    async recall(scope, { query, sessionId, backlog = false } = {}) {
      const space = spaceOf(scope)
      const rows = await listRows(space, ['active', 'pending'])
      const active = rows.filter(r => r.status === 'active' && RECALL_KINDS.includes(r.kind))
      const session = clip(sessionId, 128)
      const suggestions = rows.filter(r => r.status === 'pending' && (query === undefined || (session && r.source_session === session))).slice(0, 5).map(row)
      // What nobody decided in the conversation it came from: left a while for that conversation to settle it, then
      // handed to whichever agent the person talks to next, to decide or to bring up. Only for a client that asks.
      const stale = backlog && query !== undefined
        ? rows.filter(r => r.status === 'pending' && !(session && r.source_session === session) && now() - new Date(r.updated_at) > BACKLOG_AFTER_MS).slice(0, 5).map(row) : []
      if (query === undefined) {
        const memories = [...active.filter(r => r.kind !== '经验').slice(0, 40), ...active.filter(r => r.kind === '经验').slice(0, 10)]
        return { memories: memories.map(row), suggestions }
      }
      // Spacing differs between people ("Go 测试" / "Go测试"), so neither side keeps any.
      const squeeze = text => text.normalize('NFC').toLowerCase().replace(/\s+/g, '')
      const prompt = squeeze(String(query))
      const isScene = r => r.tier === 'scene'
      const matches = r => String(r.triggers ?? '').split(',').some(word => squeeze(word) && prompt.includes(squeeze(word)))
      const always = active.filter(r => !isScene(r)).slice(0, MAX_ALWAYS)
      const matched = active.filter(r => isScene(r) && matches(r)).slice(0, MAX_MATCHED)
      const shown = new Set(matched.map(r => r.id))
      if (matched.length) await pool.query('UPDATE kb_memories SET hits=hits+1 WHERE id IN (?)', [matched.map(r => r.id)])
      return {
        memories: [...always, ...matched].map(row),
        index: active.filter(r => isScene(r) && !shown.has(r.id)).slice(0, MAX_INDEX).map(r => r.title),
        ...(stale.length ? { backlog: stale } : {}), suggestions,
      }
    },
    /**
     * Tidies the people whose rules are due: at least TIDY_MIN_RULES rules in force, and a week since they were last
     * tidied (or never). Oldest first, a few per run, so one run never waits on many model calls.
     */
    async tidyTick({ limit = 3 } = {}) {
      if (!llm) return 0
      const [counts] = await pool.query("SELECT space_id, COUNT(*) AS n FROM kb_memories WHERE status='active' AND scope='personal' GROUP BY space_id")
      const [done] = await pool.query('SELECT space_id, tidied_at FROM kb_memory_tidy')
      const last = new Map(done.map(r => [r.space_id, new Date(r.tidied_at).getTime()]))
      const due = counts.filter(r => Number(r.n) >= TIDY_MIN_RULES && !(now().getTime() - (last.get(r.space_id) ?? 0) < TIDY_EVERY_MS))
        .sort((a, b) => (last.get(a.space_id) ?? 0) - (last.get(b.space_id) ?? 0)).slice(0, limit)
      let tidied = 0
      for (const r of due) if (await this.tidy(r.space_id)) tidied++
      return tidied
    },
    /**
     * One person's rules: what says the same thing becomes one rule, what says the opposite is put to them. The merged
     * rule is rewritten in place; the others are forgotten, their rows kept. Nothing the model returns is applied
     * unless it holds up: only this person's rule ids, each in one group at most, and a merged text no thinner than
     * the fullest rule it replaces. Returns whether the run counted (a failure is tried again next time).
     */
    async tidy(space) {
      const rules = (await listRows(space, ['active'])).filter(r => r.scope === 'personal' && RECALL_KINDS.includes(r.kind))
      if (rules.length < TIDY_MIN_RULES) return false
      const scope = await spaceScope(space)
      if (!scope) { log(`Memory tidy skipped ${space}: no owner to write as`); return false }
      // Nobody asked for this run: the owner's own language, else their last visit's, else the one their rules are in.
      const locale = ownerLocale(scope.principal, rules.map(r => `${r.title}${r.body}`).join('\n'))
      let result
      try {
        result = await llm.distill(tidyPrompt(locale), JSON.stringify(rules.map(r => ({ id: r.id, kind: r.kind, title: r.title, body: r.body, tier: r.tier, triggers: r.triggers ? String(r.triggers).split(',') : [] }))))
      } catch (error) {
        await alerts?.report('memory-tidy', 'memory.alert.tidy', error.message)
        return false
      }
      if (!result || !Array.isArray(result.merges ?? []) || !Array.isArray(result.conflicts ?? [])) {
        await alerts?.report('memory-tidy', 'memory.alert.tidyFormat', JSON.stringify(result).slice(0, 300))
        return false
      }
      const byId = new Map(rules.map(r => [r.id, r])), used = new Set(), merges = []
      for (const m of result.merges ?? []) {
        const drop = Array.isArray(m?.drop) ? [...new Set(m.drop.map(String))] : []
        const group = [String(m?.keep ?? ''), ...drop]
        const title = clip(m?.title, 60).replace(/[/\\\u0000-\u001f]/g, ' ').trim(), body = clip(m?.body, 2000)
        const fullest = Math.max(...group.map(x => [...String(byId.get(x)?.body ?? '')].length))
        const sound = drop.length > 0 && group.every(x => byId.has(x) && !used.has(x)) && !drop.includes(group[0]) &&
          title && [...title].length <= TITLE_MAX[locale] && [...body].length >= fullest * TIDY_MIN_SHARE
        if (!sound) { log(`Memory tidy left a merge out in ${space}: ${JSON.stringify(m).slice(0, 200)}`); continue }
        if (merges.length >= TIDY_MAX_MERGES) break
        group.forEach(x => used.add(x))
        merges.push({ keep: byId.get(group[0]), drop: drop.map(x => byId.get(x)), title, body, tier: tierOf(m?.tier) })
        merges.at(-1).triggers = merges.at(-1).tier === 'always' ? '' : joinTriggers(m?.triggers)
      }
      const conflicts = (result.conflicts ?? []).map(c => ({ ids: Array.isArray(c?.ids) ? c.ids.map(String).filter(x => byId.has(x)) : [], question: clip(c?.question, 120) }))
        .filter(c => c.ids.length >= 2 && c.question).slice(0, 10)
      for (const { keep, drop, title, body, tier, triggers } of merges) {
        const at = now()
        await pool.query('UPDATE kb_memories SET title=?, body=?, tier=?, triggers=?, updated_at=? WHERE id=?', [title, body, tier, triggers, at, keep.id])
        void mirror(scope, { ...row(keep), title, body, tier, triggers })
        for (const gone of drop) {
          await pool.query('UPDATE kb_memories SET status=?, updated_at=? WHERE id=?', ['forgotten', at, gone.id])
          void unmirror(scope, gone)
        }
      }
      const day = new Date(now().getTime() + 8 * 3_600_000).toISOString().slice(0, 10)
      try {
        // What was merged is a system event (system-events.mjs), put into words for whoever reads it; the titles are
        // the person's own.
        if (notify && merges.length) await notify(scope.principal.id,
          systemEvent(merges.length > 5 ? 'memory.event.tidyMergedMore' : 'memory.event.tidyMerged', { total: merges.reduce((n, m) => n + m.drop.length + 1, 0), merged: merges.length, titles: list(merges.slice(0, 5).map(m => words('memory.quoted', { title: m.title }))) }),
          `memory-tidy:${space}:${day}`, { info: true })
        // What contradicts itself is told in the owner's language, which the model wrote each question in.
        const quoted = title => t(locale, 'memory.quoted', { title })
        if (notify && conflicts.length) await notify(scope.principal.id,
          t(locale, 'memory.notice.conflicts', { count: conflicts.length, lines: conflicts.map(c => `- ${t(locale, 'memory.notice.conflictLine', { rules: c.ids.map(x => quoted(byId.get(x).title)).join(t(locale, 'memory.notice.ruleJoin')), question: c.question })}`).join('\n') }),
          `memory-tidy-conflicts:${space}:${day}`)
      } catch (error) {
        log(`Memory tidy notice failed for ${space}: ${error.message}`)
      }
      await pool.query('INSERT INTO kb_memory_tidy (space_id, tidied_at, merged, conflicts) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE tidied_at=VALUES(tidied_at), merged=VALUES(merged), conflicts=VALUES(conflicts)',
        [space, now(), merges.length, conflicts.length])
      return true
    },
    /** Classifies rules stored before tiers existed. Unclassified rows just stay always-on, so a failure can wait for the next start. */
    async backfillTiers() {
      if (!llm) return 0
      const [rows] = await pool.query("SELECT id,title,body FROM kb_memories WHERE tier='' AND status='active' AND kind IN (?) LIMIT 200", [RECALL_KINDS])
      let done = 0
      for (let i = 0; i < rows.length; i += 40) {
        const batch = rows.slice(i, i + 40)
        const result = await llm.distill(TIER_PROMPT, JSON.stringify(batch.map(r => ({ id: r.id, title: r.title, body: r.body }))))
        const known = new Set(batch.map(r => r.id))
        for (const item of Array.isArray(result?.items) ? result.items : []) {
          if (!known.has(item?.id)) continue
          const tier = tierOf(item.tier)
          await pool.query("UPDATE kb_memories SET tier=?, triggers=? WHERE id=? AND tier=''", [tier, tier === 'always' ? '' : joinTriggers(item.triggers), item.id])
          done += 1
        }
      }
      return done
    },
    /** How much one person's agents remember, for an administrator following adoption: counts and dates, never the rules themselves. */
    async summaryForSpace(spaceId) {
      const [rows] = await pool.query('SELECT status, COUNT(*) AS count, COALESCE(SUM(hits),0) AS hits, MAX(updated_at) AS latest FROM kb_memories WHERE space_id=? GROUP BY status', [String(spaceId)])
      const latest = rows.map(r => r.latest).filter(Boolean).sort((a, b) => new Date(b) - new Date(a))[0] ?? null
      return { counts: Object.fromEntries(rows.map(r => [r.status, Number(r.count)])), hits: rows.reduce((sum, r) => sum + Number(r.hits), 0), latest }
    },
    /** One person's rules, for that person looking at their own row in the admin pages; nobody else is handed these. */
    async listForSpace(spaceId) {
      return (await listRows(String(spaceId), ['active', 'pending', 'published', 'forgotten'])).map(row)
    },
    async list(scope, { status } = {}) {
      return { memories: (await listRows(spaceOf(scope), status ? [String(status)] : ['active', 'pending', 'published'])).map(row) }
    },
    async act(scope, memoryId, { action, title, body, tier, triggers, open } = {}) {
      const space = spaceOf(scope)
      const [[memory]] = await pool.query('SELECT * FROM kb_memories WHERE id=? AND space_id=?', [memoryId, space])
      if (!memory) throw appError('MEMORY_NOT_FOUND', 404)
      const at = now()
      if (action === 'update') {
        const nextTitle = clip(title ?? memory.title, 60), nextBody = clip(body ?? memory.body, 2000)
        if (!nextTitle || !nextBody) throw appError('REQUEST_INVALID', 400, null, { key: 'memory.invalid.titleBody' })
        const nextTier = tier === undefined ? memory.tier : tierOf(tier)
        const nextTriggers = nextTier === 'always' ? '' : triggers === undefined ? memory.triggers : joinTriggers(String(triggers).split(/[,，]/).map(word => word.trim()))
        await pool.query('UPDATE kb_memories SET title=?, body=?, tier=?, triggers=?, updated_at=? WHERE id=?', [nextTitle, nextBody, nextTier, nextTriggers, at, memory.id])
        // Each copy is rewritten where it lives: a rule in the personal space, team knowledge in its project.
        const next = { ...memory, title: nextTitle, body: nextBody }
        if (memory.status === 'active') void mirror(scope, next)
        if (memory.status === 'published' && open) await publish(scope, next, open)
        return { id: memory.id, status: memory.status, title: nextTitle }
      }
      const status = { forget: 'forgotten', accept: 'accepted', dismiss: 'dismissed' }[action]
      if (!status) throw appError('REQUEST_INVALID', 400, null, { key: 'memory.invalid.action' })
      const wasActive = memory.status === 'active', wasPublished = memory.status === 'published'
      await pool.query('UPDATE kb_memories SET status=?, updated_at=? WHERE id=?', [status, at, memory.id])
      if (action === 'forget' && wasActive) void unmirror(scope, memory)
      if (action === 'forget' && wasPublished && open) await unmirror(await open(memory.project), memory)
      return { id: memory.id, status, title: memory.title }
    },
    /** P3 quality loop: how much is captured, kept, corrected and actually used. */
    async stats(scope) {
      const space = spaceOf(scope)
      const [byStatus] = await pool.query('SELECT status, COUNT(*) AS count, COALESCE(SUM(hits),0) AS hits FROM kb_memories WHERE space_id=? GROUP BY status', [space])
      const [byAgent] = await pool.query('SELECT source_agent AS agent, COUNT(*) AS count FROM kb_memories WHERE space_id=? GROUP BY source_agent', [space])
      const count = name => Number(byStatus.find(r => r.status === name)?.count ?? 0)
      const decided = count('accepted') + count('dismissed')
      const kept = count('active') + count('forgotten')
      return {
        statuses: Object.fromEntries(byStatus.map(r => [r.status, Number(r.count)])),
        // Conversations whose agent was not said are counted under a word in the reader's language.
        agents: Object.fromEntries(byAgent.map(r => [r.agent || t(readerLocale(scope.principal), 'memory.stats.unknownAgent'), Number(r.count)])),
        recallHits: byStatus.reduce((sum, r) => sum + Number(r.hits), 0),
        acceptRate: decided ? Number((count('accepted') / decided).toFixed(2)) : null,
        forgetRate: kept ? Number((count('forgotten') / kept).toFixed(2)) : null,
      }
    },
  }
}
