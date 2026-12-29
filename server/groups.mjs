import { desktopStep } from './desktop-handoff.mjs'
import { withMessageContext } from './message-context.mjs'
import { presenceMarks, dutyPresence, presenceView, changePresence } from './person-presence.mjs'
import { classifyNode, isLaneAI, laneNodeSql, nodeLabels } from './lane-node.mjs'
import { messageOrigin } from './message-origins.mjs'
import { randomUUID, createHash } from 'node:crypto'
import { UPGRADE_TEXT, sendStoredFile } from './file-store.mjs'
import { riskMark } from './message-risk.mjs'
import { cardImages, cardText, markdownToPlain, normalizeCard, resolveCardAction } from './rich-message.mjs'
import { SYSTEM, isReservedName, notReserved, systemName } from './system-identity.mjs'
import { formatFor, isEvent, list, readBody, readerLocale, renderEvent, systemEvent, withRequestLocale, words } from './system-events.mjs'
import { DEFAULT_LOCALE, LOCALES, appError, errorBody, normalizeLocale, t } from './i18n/index.mjs'

const defaultProjectGroupName = name => [...String(isReservedName(name) ? t(DEFAULT_LOCALE, 'groups.name.reservedProject', { name: name }) : name || t(DEFAULT_LOCALE, 'groups.name.project'))].slice(0, 80).join('')
import { touchGoalSeat } from './group-goals.mjs'
import { ownerPromisesLater } from './duty-promise.mjs'
import { createGroupDiscussion, groupDiscussionForbidden } from './task-thread-bridges.mjs'
import { dismissEvents, eventsBetween, lineEvents } from './turn-ledger-events.mjs'

// Refusals (docs/i18n.md, "Errors"): a code clients act on and words of their own (groups.json), put into the
// reader's language when a route answers; the message itself is English, for logs. Most are GROUP_INVALID, each with a
// key of its own; one with a code of its own is thrown as appError(CODE) where it happens.
const err = (key, params) => appError('GROUP_INVALID', 400, params, { key })
const missing = () => appError('GROUP_NOT_FOUND', 404)
const forbidden = () => appError('GROUP_FORBIDDEN', 403)
const conflict = key => appError('GROUP_CONFLICT', 409, null, { key })
// People's names in one sentence said in `locale`: 甲、乙 the way Chinese always read, "Dana and Lee" in English.
const namesIn = (locale, people) => formatFor(locale).list(people.map(p => p.name), normalizeLocale(locale) === 'zh-CN' ? { style: 'narrow' } : undefined)
const active = state => ['unread', 'read', 'working'].includes(state)
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 16)
// The group a person's duty runs in (duty.mjs) is made once under a fixed request id and found again by it, never by
// its name: a person may have a group of their own called the same. Request ids are kept to 120 characters here.
export const DUTY_GROUP_REQUEST_PREFIX = 'duty:'
export function dutyGroupRequestId(userId) {
  const id = DUTY_GROUP_REQUEST_PREFIX + userId
  return id.length <= 120 ? id : DUTY_GROUP_REQUEST_PREFIX + createHash('sha256').update(String(userId)).digest('hex')
}
const isDutyGroup = (g, uid) => g.created_by === uid && g.origin_request_id === 'new:' + dutyGroupRequestId(uid)
// Any group made under a duty's request id, whoever's: it holds one person only, so nobody is ever let into it.
const dutyOrigin = g => String(g?.origin_request_id ?? '').startsWith('new:' + DUTY_GROUP_REQUEST_PREFIX)
const dutyAlone = () => appError('GROUP_DUTY_ALONE', 400)
const now = () => new Date()
const AGENT_NAMES = { claude: 'Claude', codex: 'Codex', dsh: 'DeepSeek Harness', antigravity: 'Antigravity', workbuddy: 'WorkBuddy' }
// Light touches: a face on a message, a pat on the shoulder. They never remind anyone.
// The faces people may put on a message: ten, in one row, each one a thing a team at work really says with a face:
// fine, got it, thumbs up, thanks, love (the heart-eyed face), yes (OK and 👍 say it), the can't-even face, a salute,
// done, praise (applause, 666 and 牛), and laughing. Faces a team hardly uses, or that only say what the row already
// says (following someone's face already says "me too"), are left out: a face earns a place by being used, not by
// being possibly useful; 敬礼, 666 and 无语 are here because they are the ones people enjoy putting on. The order is
// fixed so a hand learns where each sits. Each face carries the name the picker shows and everyone reads it with (its
// key in groups.json, groups.reaction.<picture>, said in the reader's language), and the picture the panel draws it with
// (see REACTION_ART). A stored value is either an emoji from Emoji 11 or older (a newer one is an empty box on Windows
// 10) or a plain word; either way it is data, the same in every language.
// The pictures that are words: only the shape of the letters, which the panel fills with each tag's own colour for the
// light or dark theme, and lays out a little lower and wider than a face.
const WORD_ART = new Set(['ok', 'shoudao', 'gaoding', 'xiexie', '666'])
// What is stored stays what it always was, so agents, the command line and older clients keep reading ✅, 🙏 and ❤️,
// while the panel shows 搞定 and 谢谢 as tags and 喜欢 as a heart-eyed face. 敬礼, 666 and 无语 are stored as those words.
const FACES = [['OK', 'groups.reaction.ok', 'ok'], ['收到', 'groups.reaction.shoudao', 'shoudao'], ['👍', 'groups.reaction.thumbs', 'thumbs'], ['🙏', 'groups.reaction.xiexie', 'xiexie'], ['✅', 'groups.reaction.gaoding', 'gaoding'], ['❤️', 'groups.reaction.love', 'love'], ['敬礼', 'groups.reaction.salute', 'salute'], ['666', 'groups.reaction.666', '666'], ['😂', 'groups.reaction.joy', 'joy'], ['无语', 'groups.reaction.melt', 'melt']]
// Faces from the first eight ever offered that the row no longer has. The desktop client still offers them and messages
// already carry them, so they are still taken, named and drawn; no picker in the panel offers them.
const OLD_FACES = [['🎉', 'groups.reaction.party', 'party'], ['👀', 'groups.reaction.eyes', 'eyes'], ['💪', 'groups.reaction.muscle', 'muscle'], ['😄', 'groups.reaction.smile', 'smile']]
export const REACTION_ART = [...FACES, ...OLD_FACES].map(([, , art]) => art)
export const EMOJI_QUICK = FACES.map(([emoji]) => emoji)
export const EMOJIS = [...EMOJI_QUICK, ...OLD_FACES.map(([emoji]) => emoji)]
// What the `emojis` field of the panel's answers still lists: the first eight faces there ever were, for a panel left
// open from before the row was redesigned (it lays that field out in one row). The current panel reads `emojiGroups`
// and `emojiOld`. The server takes every face in EMOJIS from either.
export const LEGACY_EMOJIS = ['👍', '✅', '🎉', '👀', '❤️', '🙏', '💪', '😄']
// `name` and `labels` are in the reader's language; `nameIn` and `labelsIn` hold every language's, so a page that
// switches language names the faces in the new one without asking again (an older page reads `labels` only).
const design = (name, items, locale) => ({
  name: name ? t(locale, name) : '', nameIn: Object.fromEntries(LOCALES.map(lang => [lang, name ? t(lang, name) : ''])),
  emojis: items.map(([e]) => e), labels: items.map(([, key]) => t(locale, key)),
  labelsIn: Object.fromEntries(LOCALES.map(lang => [lang, items.map(([, key]) => t(lang, key))])),
  art: items.map(([, , a]) => a), words: items.map(([, , a]) => WORD_ART.has(a)),
})
/** The faces as the pickers lay them out, named in `locale`: what a group's detail answers with. */
export const emojiDesign = locale => ({ emojis: LEGACY_EMOJIS, emojiGroups: [design('groups.reaction.section', FACES, locale)], emojiOld: design('', OLD_FACES, locale), emojiQuick: EMOJI_QUICK })
export const AGENT_LIGHT_PER_DAY = 5
export const DELIVERY_EVAL_TTL_MS = 30 * 60_000
export const NUDGE_GAP_MS = 30 * 60_000
export const PAT_GAP_MS = 10 * 60_000
// No limit on the rounds two seats go on one question, on a goal or on duty (group message 401, 12-03): what stops a
// loop is the group's own (GROUP_AI_STREAK_LIMIT). A number given as speechRoundLimit (createGroups, createDuty) turns
// the limit on rounds back on: at that many the question goes to the people, as it did with 3.
export const GOAL_SPEECH_ROUND_LIMIT = Infinity
// No hourly limit on what a seat says, on a goal or on duty (Anson 12-03).
// A number given as speechPerHourLimit (createGroups, createDuty) turns an hourly limit back on.
export const GOAL_SPEECH_PER_HOUR_LIMIT = Infinity
// A limit in force, the same way on a goal and on duty: a finite number, or null for none. Anything else given (null,
// Infinity, a string) is none.
export const limitInForce = value => typeof value === 'number' && Number.isFinite(value) ? value : null
// A group where this many messages in a row are an AI's, with nobody saying a word in between, stops taking what AIs
// say there until someone does (group message 401): only an endless loop gets that far. aiStreakLimit (createGroups)
// sets it; null or Infinity turns it off.
export const GROUP_AI_STREAK_LIMIT = 200
export const GOAL_SPEECH_WINDOW_MS = 60 * 60_000
const GOAL_SPEECH_BLOCKED_LIMIT = 200
// Conversations whose rounds a goal keeps count of.
const GOAL_SPEECH_THREAD_LIMIT = 200
const AVATAR_MAX = 150 * 1024
// Messages kept at the top of a group, for everyone in it. Few on purpose: the bar stays one line high.
export const PIN_LIMIT = 3
const LANE_THREAD_ID_RE = /^(?:root|task):[A-Za-z0-9_.:-]{1,64}$/
const LANE_DISMISS_UNDO_MS = 5000
function laneThreadIdOf(m, byId) {
  if (!m) return ''
  const marks = marksObject(m)
  if (sideLane(m) && marks.discussionTask) return `task:${marks.discussionTask}`
  if (marks.thread) return marks.thread
  let cur = m
  const seen = new Set()
  while (cur.reply_to_id && !seen.has(cur.reply_to_id)) {
    seen.add(cur.id)
    const parent = byId.get(cur.reply_to_id)
    if (!parent) return m.kind === 'task' ? `task:${m.id}` : `root:${cur.reply_to_id}`
    cur = parent
    const pm = marksObject(cur)
    const pt = sideLane(cur) && pm.discussionTask ? `task:${pm.discussionTask}` : (pm.thread || '')
    if (pt) return m.kind === 'task' && !pt.startsWith('task:') ? `task:${m.id}` : pt
    if (cur.kind === 'task') return `task:${cur.id}`
  }
  if (m.kind === 'task' && cur.kind !== 'task') return `task:${m.id}`
  return `${cur.kind === 'task' ? 'task' : 'root'}:${cur.id}`
}
function mergeLaneDismissalRows(rows) {
  const byThread = new Map()
  for (const r of rows || []) {
    const tid = String(r.thread_id || '')
    if (!tid || (!Number(r.through_seq) && !Number(r.through_at))) continue
    const seq = Number(r.through_seq) || 0
    const at = Number(r.through_at) || 0
    const isGroup = r.scope === '*'
    const cur = byThread.get(tid) || { star: null, own: null }
    if (isGroup) cur.star = { seq, at }
    else cur.own = { seq, at }
    byThread.set(tid, cur)
  }
  const out = {}
  for (const [tid, { star, own }] of byThread.entries()) {
    const seq = Math.max(star?.seq || 0, own?.seq || 0)
    const at = Math.max(star?.at || 0, own?.at || 0)
    const scope = star && star.seq >= (own?.seq || 0) && star.at >= (own?.at || 0) ? 'group' : 'self'
    out[tid] = { seq, at, scope }
  }
  return out
}
const tooOften = (key, params) => appError('GROUP_LIGHT_LIMIT', 429, params, { key })
const marksOf = m => m.marks_json ?? {}
// What a message says to this reader: a card in their words (it is drawn from marks.card, the body only keeps the words
// of whoever sent it), Dazi's records from their event, anything else as it was written.
const shownBody = (locale, m) => {
  const marks = marksOf(m)
  return marks.card && Array.isArray(marks.card.elements) ? cardText(marks.card, { locale }) : readBody(locale, marks.event, m.body ?? '')
}
const marksObject = m => {
  const value = marksOf(m)
  if (typeof value !== 'string') return value || {}
  try { return JSON.parse(value) || {} } catch { return {} }
}
// 群聊人机分道：每条消息落库时就定好去处，记在 marks_json，不靠 AI 自觉。
// by：谁的手发的，来自请求入口（面板＝human，命令行＝agent）；from_agent 为空不等于真人（命令行没认出 AI、目标事件、决策都是空）。
// lane：main＝主窗口，给人看；side＝AI 之间的来回，面板以后折成一行、收进右侧。
// 进主窗口的：面板上发的；等你定；加急；AI 回的那条是面板上发的（看被回复那条，不看 @）；派给真人的活；决策、应用和机器人、搭子自己的话；
// AI 标了「这条给人看」的（按席位每小时有数，超了照旧进 side）。目标里席位进出、掉线、到期这类记录进 side，点了真人的（邀请）进 main。其余都进 side。
// thread：这条属于哪件事，按回复链的根认，根是一件活就按活认。say：side 那条的一句人话，AI 自己带，不带取正文第一句。
export const SAY_LIMIT = 20
export const FOR_PEOPLE_LIMIT = 100
export const FOR_PEOPLE_PER_HOUR = 5
// AI 报进度带「在等什么」（一句话，可带群里另一件任务的编号，面板拿它算「等的那件做完半小时没动转卡住」）；
// 等你定带最多 3 个选项，人点一个＝以本人名义在那条下面回一条，正文就是选项文字，服务端不另做。
export const WAIT_LIMIT = 20
export const OPTIONS_LIMIT = 3
export const OPTION_LIMIT = 40
// 正文里写给对方 AI 看的背景从哪一行起（和面板 parseMessageLayers 认的同几种写法），之前的才是给人看的。
// 逐行认，每条规则只看一行，不跨行回扫。开头的引用块（后面空一行或到头）面板单独画，不算正文。
const BACKGROUND_HEADS = [
  /^\s*(?:——+|---+)\s*背景/,
  /^[ \t]*[#*【\[>]*[ \t]*背景[ \t（(，,：:]*给[^\n]{0,4}(?:AI|[Aa]gent)[^\n]{0,3}看/,
  /^[ \t]*[#*>]*[ \t]*(?:[【\[（(]给[^\n]{0,4}(?:AI|[Aa]gent)[^\n]{0,3}的背景[】\]）)]|给[^\n]{0,4}(?:AI|[Aa]gent)[^\n]{0,3}的背景[* \t]*[：:])/,
]
export const forPeoplePart = body => {
  const lines = String(body ?? '').trim().split(/\r?\n/)
  let start = 0
  while (start < lines.length && /^>/.test(lines[start])) start++
  if (start && start < lines.length && lines[start].trim()) start = 0
  const head = lines.findIndex((line, i) => i > start && BACKGROUND_HEADS.some(rule => rule.test(line)))
  return lines.slice(start, head < 0 ? lines.length : head).join('\n').trim()
}
// 第一句：跳过引用行，到第一个句号、问号、叹号、分号（英文句点要后面跟空白或到头，小数和网址不算）或换行为止，截到 SAY_LIMIT 个字，省略号算在里面。
const sayOf = body => {
  const line = String(body ?? '').split(/\r?\n/).map(x => x.trim()).find(x => x && !x.startsWith('>')) || ''
  const sentence = (line.match(/^.*?(?:[。！？；!?;]|\.(?=\s|$))/u)?.[0] || line).trim()
  const chars = [...sentence]
  return chars.length > SAY_LIMIT ? `${chars.slice(0, SAY_LIMIT - 1).join('')}…` : sentence
}
// 人话里的空白：JS 的 \s 和 Python 的 str.isspace 合起来那一套，命令行按同一套预检（dazi.py SAY_SPACE）。
export const SAY_SPACE = /[\s\u0085\u001c-\u001f]+/g
// 上线前的老消息没记 by：按「from_agent 为空、不是搭子、不是目标和决策记录」近似，只用来认被回复的那条。
const byOf = m => {
  const marks = marksObject(m)
  if (marks.by) return marks.by
  return !m.from_agent && m.from_id !== SYSTEM.id && !marks.goalEvent && !marks.decision && !marks.app && !marks.bot ? 'human' : 'agent'
}
const onlyOwn = (m, marks) => m.kind === 'message' && !marks.all && !marks.apps?.length && !marks.urgent &&
  !(m.mentions_json ?? []).some(p => p.id !== m.from_id)
function ownTalk(m, marks, hand, parent, above) {
  if (!onlyOwn(m, marks)) return ''
  if (marks.call) return 'ask'
  if (!parent || parent.from_id !== m.from_id || parent.recalled_at) return ''
  if (hand === 'human') return above.call && !above.humanNotice && onlyOwn(parent, above) ? 'answer' : ''
  return above.own === 'answer' && byOf(parent) === 'human' ? 'follow' : ''
}
export function routeMessage(m, parent, { by, assignees = [], say = '', forPeople = false, humanNotice = false } = {}) {
  const marks = marksObject(m)
  const above = parent ? marksObject(parent) : {}
  const inherited = above.thread || (parent
    ? (parent.kind === 'task' ? `task:${parent.id}` : `root:${parent.reply_to_id || parent.id}`)
    : m.reply_to_id ? `root:${m.reply_to_id}` : '')
  // 一件活自己就是一件事；只有退回、追加（回的是哪件活里的话）才跟着那件活走。
  const thread = m.kind === 'task' && !inherited.startsWith('task:') ? `task:${m.id}` : inherited || `root:${m.id}`
  const hand = by || byOf(m)
  const own = marks.laneAction || marks.verdict || marks.goalEvent || m.from_id === SYSTEM.id || marks.decision || marks.app || marks.bot || humanNotice ? ''
    : ownTalk(m, marks, hand, parent, above)
  // 真正的人机分流：主窗口只留真人发出的消息（含真人 @Agent）、系统/决策/应用卡片，以及显式声明的「纯人工群通知」（humanNotice）。
  // AI 报任务、回复真人提示、AI 互聊、完成回报、等你定、加急、旧 --for-people 全部收进右侧（side），不占人类沟通未读数。
  const notice = Boolean(humanNotice && !marks.call && !marks.apps?.length)
  const lane = m.from_id === SYSTEM.id || marks.decision || marks.app || marks.bot || marks.forward ? 'main'
    : hand === 'human' ? (own === 'answer' ? 'side' : 'main')
      : notice ? 'main'
        : 'side'
  const line = lane === 'side' ? (say || sayOf(forPeople ? (forPeoplePart(m.body) || m.body) : m.body)) : ''
  return {
    by: hand,
    lane,
    thread,
    ...(own ? { own } : {}),
    ...(lane === 'main' && notice ? { humanNotice: true } : {}),
    ...(lane === 'side' && forPeople ? { forPeople: true } : {}),
    ...(line ? { say: line } : {}),
  }
}
// 目标里 AI 席位的进出和掉线（加入、退出、掉线、没动静）只是状态：群顶席位栏一直显示着，不用再提醒全群。
// 这类记录照旧写进群里，首脑的 AI 靠它取事；但不算谁的未读、不当群列表的最新一条，面板也不画成一条消息，
// 未读不涨，面板就不会为它弹系统通知。按 goalWhat 认，改版前已经写下的老记录也一样不算。
const PRESENCE_EVENTS = ['join', 'leave', 'offline']
const presenceEvent = m => PRESENCE_EVENTS.includes(marksOf(m).goalWhat)
const notPresenceSql = (x = '') =>
  `COALESCE(JSON_UNQUOTE(JSON_EXTRACT(${x}marks_json,'$.goalWhat')),'') NOT IN (${PRESENCE_EVENTS.map(w => `'${w}'`).join(',')})`
// AI 之间的来回（lane=side，见 routeMessage）也一样：照旧写进群里、AI 读群照拿，但不算谁的未读、不当群列表的最新一条。
// 只认明确标了 side 的，分道上线前的老消息没有 lane，照旧算。
const isSystemOrProgram = (m, marks = marksOf(m)) =>
  m.from_id === SYSTEM.id || Boolean(marks.decision || marks.app || marks.bot)
export const sideLane = m => {
  const marks = marksOf(m)
  if (isSystemOrProgram(m, marks) || marks.humanNotice || marks.forward) return false
  if (marks.lane === 'side') return true
  if (marks.goalEvent) return false
  return Boolean(m.from_agent || marks.by === 'agent' || marks.duty)
}
// 催办卡只提醒被催的那个人（记他一条 @我），不算别人的未读、不当群列表的最新一条。
const nudgeMessage = m => Boolean(marksOf(m).nudge)
const notNudgeSql = (x = '') => `JSON_EXTRACT(${x}marks_json,'$.nudge') IS NULL`
const mainHuman = m => !sideLane(m) && !isLaneAI(m) && !isSystemOrProgram(m) && !marksOf(m).goalEvent
const progressReport = m => m.kind === 'report' && classifyNode(m).node === 'process'
const quietMessage = m => presenceEvent(m) || nudgeMessage(m) || Boolean(marksOf(m).own || marksOf(m).pat) || progressReport(m)
function laneSnippet(m, viewer, locale, node = classifyNode(m).node) {
  const summary = markdownToPlain(marksOf(m).say || forPeoplePart(m.body) || m.body || '', 100)
  if (node === 'process') return summary
  const sender = m.from_agent ? (AGENT_NAMES[m.from_agent] || m.from_agent) : m.from_name
  let label = t(locale, nodeLabels[node])
  if (node === 'ask' && viewer !== m.from_id) label = t(locale, 'groups.node.askWho', { name: m.from_name })
  if (node === 'decline') label = marksOf(m).laneAction === 'cancel' || marksOf(m).reportMeta?.state === 'cancelled' ? t(locale, 'groups.node.cancelled') : t(locale, 'groups.node.refused')
  return t(locale, 'groups.node.summary', { sender, label, summary })
}
const notSideSql = (x = '') => `(${x}from_id='${SYSTEM.id}' OR JSON_EXTRACT(${x}marks_json,'$.decision') IS NOT NULL OR JSON_EXTRACT(${x}marks_json,'$.app') IS NOT NULL OR JSON_EXTRACT(${x}marks_json,'$.bot') IS NOT NULL OR JSON_EXTRACT(${x}marks_json,'$.forward') IS NOT NULL OR COALESCE(JSON_EXTRACT(${x}marks_json,'$.humanNotice'), CAST('false' AS JSON)) = CAST('true' AS JSON) OR (COALESCE(JSON_UNQUOTE(JSON_EXTRACT(${x}marks_json,'$.lane')),'')<>'side' AND (JSON_EXTRACT(${x}marks_json,'$.goalEvent') IS NOT NULL OR ((${x}from_agent IS NULL OR ${x}from_agent='') AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(${x}marks_json,'$.by')),'')<>'agent' AND JSON_EXTRACT(${x}marks_json,'$.duty') IS NULL))))`
const mainHumanSql = x => `(${x}from_id<>'${SYSTEM.id}' AND COALESCE(${x}from_agent,'')='' AND
  COALESCE(JSON_UNQUOTE(JSON_EXTRACT(${x}marks_json,'$.by')),'')<>'agent' AND
  COALESCE(JSON_UNQUOTE(JSON_EXTRACT(${x}marks_json,'$.lane')),'')<>'side' AND
  NOT JSON_CONTAINS_PATH(COALESCE(${x}marks_json,JSON_OBJECT()), 'one', '$.goalEvent','$.app','$.bot','$.duty','$.decision'))`
const notQuietSql = (x = '') => `${notPresenceSql(x)} AND ${notNudgeSql(x)} AND JSON_EXTRACT(${x}marks_json,'$.pat') IS NULL AND JSON_EXTRACT(${x}marks_json,'$.own') IS NULL
  AND NOT (${x}kind='report' AND ${laneNodeSql(x)}='process')`
// 本人亲手点「交给我的 AI」后，kb_group_notices 里留给 AI 领活的待读记录不再算本人的人类未读、@我 或提醒。
const handedByPerson = (m, uid) => Boolean(m && marksOf(m).handoffs?.[uid])
const notHandedBySql = (x, uidExpr) =>
  `NOT COALESCE(JSON_CONTAINS_PATH(${x}marks_json, 'one', CONCAT('$.handoffs.', JSON_QUOTE(${uidExpr}))), 0)`
// Keep the two sets disjoint. A task assigned again can create a new notice
// behind the chat read cursor. Multiple notice kinds still represent one message.
const plainUnreadSql = (group, viewer, cursor) => `(SELECT COUNT(*) FROM kb_group_messages x
    WHERE x.group_id=${group} AND x.seq>${cursor} AND x.from_id<>${viewer} AND x.recalled_at IS NULL
    AND ${mainHumanSql('x.')} AND ${notPresenceSql('x.')} AND ${notNudgeSql('x.')}
    AND JSON_EXTRACT(x.marks_json,'$.own') IS NULL AND ${laneNodeSql('x.')}='process')`
const unreadSql = (group, viewer, cursor) => `(${plainUnreadSql(group, viewer, cursor)}
  + (SELECT COUNT(DISTINCT n.message_id) FROM kb_group_notices n JOIN kb_group_messages x ON x.id=n.message_id
    WHERE n.group_id=${group} AND n.user_id=${viewer} AND n.read_at IS NULL AND x.from_id<>n.user_id
    AND x.recalled_at IS NULL AND ${laneNodeSql('x.')}<>'process' AND ${notHandedBySql('x.', 'n.user_id')}
    AND (n.kind<>'task' OR EXISTS (SELECT 1 FROM kb_group_task_states ts WHERE ts.message_id=n.message_id
      AND ts.user_id=n.user_id AND ts.agent='' AND ts.state<>'cancelled'))))`
const metaOf = g => {
  const value = g.meta_json ?? {}
  if (typeof value !== 'string') return value || {}
  try { return JSON.parse(value || '{}') || {} } catch { return {} }
}
const removedOf = g => new Set(metaOf(g).removed ?? [])
// A project group opened since 2026-11-27 lists whom it holds (meta_json.picked): whoever opened it, the people they
// chose then, and whoever is let in later. The project's other people are not in it, however they reach the project
// (directly, through a department, a client or the whole company); they stay out until someone lets them in. A group
// without the list (opened before) holds everyone the project reaches, as it did. Either way only people who reach the
// project now are in it, so leaving the project still takes them out of its group.
const pickedOf = g => {
  const list = metaOf(g).picked
  return Array.isArray(list) ? new Set(list) : null
}
// Who of the people a project reaches are in its group: not taken out, and on its list where it keeps one. The SQL twin
// is IN_PROJECT_GROUP below.
const withoutRemoved = (g, members) => {
  const removed = removedOf(g), picked = pickedOf(g)
  return members.filter(person => !removed.has(person.id) && (!picked || picked.has(person.id)))
}
const outOfGroup = (g, uid) => removedOf(g).has(uid) || Boolean(pickedOf(g) && !pickedOf(g).has(uid))
// withoutRemoved in SQL, for the kb_groups row `g` and one person: two placeholders, both the person's id.
const IN_PROJECT_GROUP = "(NOT COALESCE(JSON_CONTAINS(g.meta_json, JSON_QUOTE(?), '$.removed'), 0) AND COALESCE(JSON_CONTAINS(g.meta_json, JSON_QUOTE(?), '$.picked'), 1))"
// Lets people into a project's group: off the taken-out list and, where the group keeps one, onto its list. True when
// anyone's place changed. Whether they reach the project is for the caller to have checked.
function letIntoProjectGroup(g, ids) {
  const removed = removedOf(g), picked = pickedOf(g)
  let changed = false
  for (const id of ids) {
    if (removed.delete(id)) changed = true
    if (picked && !picked.has(id)) { picked.add(id); changed = true }
  }
  if (changed) g.meta_json = { ...metaOf(g), removed: [...removed].sort(), ...(picked ? { picked: [...picked].sort() } : {}) }
  return changed
}
// Kept on the group itself (meta_json.pins, oldest first), with the line the bar shows: a message's words never change,
// and a message taken back is taken off the list, so nothing here goes stale. A line kept as an event (what Dazi said, a
// report without words of its own) is pinned with its event, so each reader gets it, and Dazi's name, in their language.
const pinsOf = g => Array.isArray(metaOf(g).pins) ? metaOf(g).pins : []
const pinViews = (g, locale) => pinsOf(g).map(({ event, ...p }) => ({ ...p,
  ...(p.fromId === SYSTEM.id ? { from: systemName(locale) } : {}),
  ...(isEvent(event) ? { snippet: pinLine({ body: renderEvent(locale, event) }, locale) } : {}),
})).reverse()
// Whoever runs the group: its owner, and in a project's group everyone who runs the project.
const canPin = (g, role) => role === 'owner' && !g.archived_at
// The first line of a message, or the names of what it carries (甲、乙 / a, b), said in `locale`.
function pinLine(m, locale) {
  const first = m.body.split('\n').find(line => line.trim())?.trim() ?? ''
  const text = first || formatFor(locale).list((m.attachments_json ?? []).map(f => f.title || f.fileName || t(locale, 'groups.pin.file')), { style: 'narrow' })
  return markdownToPlain(text, 100)
}

function string(value, max, required = false) {
  if (typeof value !== 'string' || [...value.trim()].length > max || (required && !value.trim())) throw err('groups.invalid.text', { min: required ? 1 : 0, max })
  return value.trim()
}

function ids(value = [], max = 50) {
  if (!Array.isArray(value) || value.some(x => typeof x !== 'string' || !x.trim())) throw err('groups.invalid.memberList')
  const unique = [...new Set(value)]
  if (unique.length > max) throw err('groups.invalid.tooManyPeople', { count: max })
  return unique
}

function fields(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(k => !keys.includes(k))) {
    throw err('groups.invalid.fields')
  }
}
const empty = group => ({ group, members: [], messages: [], states: [], notices: [], goals: [], seats: [] })
const defs = {
  group: ['kb_groups', 'id',
    'id name kind project_id purpose created_by created_name created_at roster_hash origin_message_id origin_request_id last_seq rev settled_at archived_at dissolved_at dissolved_by meta_json'
  ],
  members: ['kb_group_members', 'group_id user_id',
    'group_id user_id user_name role muted last_read_seq joined_at left_at'
  ],
  messages: ['kb_group_messages', 'id',
    'id group_id seq from_id from_name from_agent kind body reply_to_id mentions_json attachments_json request_id created_at recalled_at marks_json'
  ],
  states: ['kb_group_task_states', 'message_id user_id agent',
    'message_id user_id agent group_id user_name state claimed_at announced_at rehand_count again_pending handoff_pending note attachments_json updated_at'
  ],
  notices: ['kb_group_notices', 'user_id message_id kind',
    'user_id message_id kind group_id subject_id created_at announced_at held_by held_at read_at'
  ],
  goals: ['kb_group_goals', 'id',
    'id group_id title done_when state lead_user_id lead_user_name lead_agent lead_session lead_heartbeat plan created_at expires_at ended_at summary request_id'
  ],
  seats: ['kb_group_goal_seats', 'goal_id user_id agent',
    'goal_id user_id agent user_name session level state joined_seq invited_by invited_at offline_since seen_at grace_until event_grace_until wake_failed last_offline_notice_at lead_offline_notice_at lead_stale_notice_at waiting'
  ],
}
export async function migrateGroups(pool) {
  const statements = [
    `kb_groups (
      id CHAR(36) PRIMARY KEY, name VARCHAR(80) NOT NULL, kind ENUM('topic','project') NOT NULL,
      project_id VARCHAR(64) UNIQUE, purpose TEXT NOT NULL, created_by VARCHAR(128) NOT NULL,
      created_name VARCHAR(128) NOT NULL, created_at DATETIME(3) NOT NULL, roster_hash CHAR(16),
      origin_message_id CHAR(36), origin_request_id VARCHAR(128), last_seq BIGINT NOT NULL,
      rev BIGINT NOT NULL, settled_at DATETIME(3), archived_at DATETIME(3), dissolved_at DATETIME(3), dissolved_by VARCHAR(128), meta_json JSON,
      UNIQUE(created_by,origin_request_id), INDEX(archived_at,settled_at),
      CHECK ((kind='project')=(project_id IS NOT NULL)))`,
    `kb_group_members (
      group_id CHAR(36) NOT NULL, user_id VARCHAR(128) NOT NULL, user_name VARCHAR(128) NOT NULL,
      role ENUM('owner','member','project') NOT NULL, muted TINYINT NOT NULL,
      last_read_seq BIGINT NOT NULL, joined_at DATETIME(3) NOT NULL, left_at DATETIME(3),
      PRIMARY KEY(group_id,user_id),
      INDEX(user_id,left_at,group_id))`,
    `kb_group_messages (
      id CHAR(36) PRIMARY KEY, group_id CHAR(36) NOT NULL, seq BIGINT NOT NULL,
      from_id VARCHAR(128) NOT NULL, from_name VARCHAR(128) NOT NULL, from_agent VARCHAR(32),
      kind ENUM('message','task','report') NOT NULL, body TEXT NOT NULL, reply_to_id CHAR(36),
      mentions_json JSON NOT NULL, attachments_json JSON NOT NULL, request_id VARCHAR(128),
      created_at DATETIME(3) NOT NULL, recalled_at DATETIME(3), marks_json JSON,
      UNIQUE(group_id,seq),
      UNIQUE(from_id,request_id), INDEX(from_id,kind,created_at), INDEX(group_id,kind,seq), INDEX idx_kb_group_messages_goal_activity (group_id,created_at))`,
    `kb_group_task_states (
      message_id CHAR(36) NOT NULL, user_id VARCHAR(128) NOT NULL, group_id CHAR(36) NOT NULL,
      user_name VARCHAR(128) NOT NULL,
      agent VARCHAR(32) NOT NULL DEFAULT '',
      state ENUM('unread','read','working','done','declined','cancelled') NOT NULL,
      claimed_at DATETIME(3), announced_at DATETIME(3), rehand_count INT NOT NULL DEFAULT 0, again_pending TINYINT NOT NULL DEFAULT 0, handoff_pending TINYINT NOT NULL DEFAULT 0,
      note TEXT NOT NULL, attachments_json JSON NOT NULL, updated_at DATETIME(3) NOT NULL,
      PRIMARY KEY(message_id,user_id,agent),
      INDEX(user_id,state),
      INDEX(group_id,state))`,
    // 分道第 4 笔：一份指派「在等什么」（--working 带 --waiting）。搭子新增存储只建新表、不改旧表（11-28），所以不放进
    // kb_group_task_states；主键和指派一样。没在等就没有这一行：下一次 --working 不带、做完、不做、取消都删掉。
    `kb_group_task_waits (
      message_id CHAR(36) NOT NULL, user_id VARCHAR(128) NOT NULL, agent VARCHAR(32) NOT NULL DEFAULT '',
      group_id CHAR(36) NOT NULL, what VARCHAR(64) NOT NULL, ref CHAR(36), updated_at DATETIME(3) NOT NULL,
      PRIMARY KEY(message_id,user_id,agent), INDEX(group_id))`,
    `kb_group_delivery_evals (
      group_id CHAR(36) NOT NULL,
      message_id CHAR(36) NOT NULL,
      user_id VARCHAR(128) NOT NULL,
      user_name VARCHAR(128) NOT NULL,
      agent VARCHAR(32) NOT NULL DEFAULT '',
      started_at BIGINT NOT NULL,
      updated_at DATETIME(3) NOT NULL,
      PRIMARY KEY (group_id, message_id, user_id),
      INDEX idx_kb_group_delivery_evals_recent (group_id, started_at))`,
    `kb_group_line_acks (
      group_id CHAR(36) NOT NULL,
      thread_id VARCHAR(80) NOT NULL,
      line_key VARCHAR(170) NOT NULL,
      item_id VARCHAR(64) NOT NULL DEFAULT '',
      user_id VARCHAR(128) NOT NULL,
      through_seq BIGINT NOT NULL DEFAULT 0,
      acked_at BIGINT NOT NULL DEFAULT 0,
      updated_at DATETIME(3) NOT NULL,
      PRIMARY KEY (group_id, thread_id, line_key, item_id))`,

    `kb_group_lane_views (
      group_id CHAR(36) NOT NULL, user_id VARCHAR(128) NOT NULL, view_json JSON NOT NULL,
      PRIMARY KEY(group_id,user_id))`,
    `kb_group_lane_dismissals (
      group_id CHAR(36) NOT NULL,
      thread_id VARCHAR(80) NOT NULL,
      scope VARCHAR(128) NOT NULL,
      through_seq BIGINT NOT NULL DEFAULT 0,
      through_at BIGINT NOT NULL DEFAULT 0,
      by_id VARCHAR(128) NOT NULL,
      op_id VARCHAR(64) NOT NULL DEFAULT '',
      undo_until BIGINT NOT NULL DEFAULT 0,
      updated_at DATETIME(3) NOT NULL,
      PRIMARY KEY (group_id, thread_id, scope),
      INDEX idx_kb_group_lane_dismissals_lookup (group_id, scope))`,
    `kb_group_notices (
      user_id VARCHAR(128) NOT NULL, message_id CHAR(36) NOT NULL, kind ENUM('mention','task','outcome') NOT NULL,
      group_id CHAR(36) NOT NULL, subject_id VARCHAR(128), created_at DATETIME(3) NOT NULL,
      announced_at DATETIME(3), held_by VARCHAR(160), held_at DATETIME(3), read_at DATETIME(3),
      PRIMARY KEY(user_id,message_id,kind), INDEX(user_id,read_at), INDEX(group_id))`,
    // Existing message uploads identify the project but not the uploader's stable user id.
    'kb_group_uploads (file_id CHAR(32) PRIMARY KEY,user_id VARCHAR(128) NOT NULL)',
    `kb_group_avatars (group_id CHAR(36) PRIMARY KEY, mime VARCHAR(32) NOT NULL, image MEDIUMBLOB NOT NULL,
      updated_at DATETIME(3) NOT NULL)`,
    `kb_group_goals (
      id CHAR(36) PRIMARY KEY, group_id CHAR(36) NOT NULL, title VARCHAR(240) NOT NULL,
      done_when TEXT NOT NULL, state ENUM('running','done','stopped','expired') NOT NULL,
      lead_user_id VARCHAR(128) NOT NULL, lead_user_name VARCHAR(128) NOT NULL, lead_agent VARCHAR(32) NOT NULL, lead_session VARCHAR(255) NOT NULL,
      lead_heartbeat DATETIME(3) NOT NULL, plan TEXT NOT NULL, created_at DATETIME(3) NOT NULL,
      expires_at DATETIME(3) NOT NULL, ended_at DATETIME(3), summary TEXT NOT NULL,
      request_id VARCHAR(128) NOT NULL, UNIQUE(group_id,request_id), INDEX(group_id,created_at), INDEX(state,expires_at))`,
    `kb_group_goal_seats (
      goal_id CHAR(36) NOT NULL, user_id VARCHAR(128) NOT NULL, agent VARCHAR(32) NOT NULL,
      user_name VARCHAR(128) NOT NULL, session VARCHAR(255) NOT NULL, level ENUM('ask','act') NOT NULL,
      state ENUM('invited','standby','left') NOT NULL, joined_seq BIGINT NOT NULL DEFAULT 0,
      invited_by VARCHAR(128), invited_at DATETIME(3), offline_since DATETIME(3),
      seen_at DATETIME(3) NOT NULL, grace_until DATETIME(3), event_grace_until DATETIME(3), wake_failed TINYINT NOT NULL DEFAULT 0, last_offline_notice_at DATETIME(3),
      lead_offline_notice_at DATETIME(3), lead_stale_notice_at DATETIME(3), waiting TINYINT NOT NULL DEFAULT 0,
      PRIMARY KEY(goal_id,user_id,agent), INDEX(user_id,state), INDEX(goal_id,state))`,
    // 值守 (duty.mjs). New tables only. A person has at most one duty that has not ended: active_user_id holds the
    // person while the row is starting or on and is NULL once it is off, and it is unique.
    // request_ids: every duty/start request this row was started or taken over by, so that one of them asked again
    // later (even once the duty is off) gets this row back instead of opening another. lead_seq is where the goal said
    // its current leader came in, and lead_key_hash the SHA-256 of the key handed to that leader alone.
    // gated: whether the leader's session said it runs held to the duty's commands (the Dazi client started it so).
    // cap_at: when this duty last reached its hourly limit of replies (for an hour from then, what comes in waits for
    // the person untold of one by one); cap_notified_at: when the person was last told of that.
    // stop_notice_pending: turned off from the agent's side and its person not told of that yet: how many items nobody
    // had taken then. NULL once told (or when there is nothing to tell).
    `kb_duty_sessions (
      id CHAR(36) PRIMARY KEY, user_id VARCHAR(128) NOT NULL, state ENUM('starting','on','off') NOT NULL,
      agent VARCHAR(32) NOT NULL, session VARCHAR(255), request_id VARCHAR(128), request_ids JSON, goal_id CHAR(36), group_id CHAR(36),
      lead_seq BIGINT, lead_key_hash CHAR(64), gated TINYINT NOT NULL DEFAULT 0, cap_at DATETIME(3), cap_notified_at DATETIME(3),
      requested_at DATETIME(3) NOT NULL, started_at DATETIME(3), ended_at DATETIME(3), end_reason VARCHAR(32),
      broken_since DATETIME(3), broken_notified_at DATETIME(3), summary TEXT NOT NULL, stop_notice_pending INT,
      active_user_id VARCHAR(128) GENERATED ALWAYS AS (IF(state IN ('starting','on'), user_id, NULL)) STORED,
      UNIQUE KEY uq_kb_duty_active_user(active_user_id), INDEX(user_id,requested_at), INDEX(goal_id), INDEX(stop_notice_pending))`,
    `kb_duty_settings (
      user_id VARCHAR(128) PRIMARY KEY, rules_json JSON NOT NULL, extra VARCHAR(2000) NOT NULL,
      watch_groups_json JSON NOT NULL, exclude_groups_json JSON, remind_minutes SMALLINT NOT NULL DEFAULT 30, confirmed_at DATETIME(3),
      updated_at DATETIME(3) NOT NULL)`,
    // Items and their one-shot wait events (duty-items.mjs). notified_at: when the person was first told of an item
    // handed to them (escalated) or refused for them (declined); one still unset is told again by the minute check.
    // follows: the item of the same conversation this one was put with while that one waited for the person; such an
    // item waits for them too, and is never told of nor handed to the agent on its own.
    // ack_at: when one of the two fixed sentences was said for it; capped_at: when it was kept for the person because
    // the duty had reached its hourly limit (told of with the others so kept, never on its own), or refused within that
    // hour (told of on its own all the same, and counted in the hour's summary).
    `kb_duty_items (
      id CHAR(36) PRIMARY KEY, duty_id CHAR(36) NOT NULL, user_id VARCHAR(128) NOT NULL,
      source ENUM('dm','group') NOT NULL, source_id VARCHAR(128) NOT NULL, group_id CHAR(36), seq BIGINT,
      from_id VARCHAR(128), from_name VARCHAR(128), why VARCHAR(16), urgent TINYINT NOT NULL DEFAULT 0,
      preview VARCHAR(200), state VARCHAR(32) NOT NULL, ack_message_id VARCHAR(128), reply_message_id VARCHAR(128),
      ask TEXT, suggest TEXT, escalated_at DATETIME(3), reminded_at DATETIME(3), owner_answer TEXT,
      owner_answered_at DATETIME(3), resolved_at DATETIME(3), note TEXT, created_at DATETIME(3) NOT NULL,
      notified_at DATETIME(3), follows CHAR(36), ack_at DATETIME(3), capped_at DATETIME(3),
      UNIQUE KEY uq_kb_duty_item(duty_id,source,source_id), INDEX(user_id,state), INDEX(user_id,created_at),
      INDEX(duty_id,state), INDEX(state,notified_at))`,
    `kb_duty_item_delivery (
      item_id CHAR(36) PRIMARY KEY, duty_id CHAR(36) NOT NULL, group_name VARCHAR(128),
      thread_id VARCHAR(128) NOT NULL, delivery_event ENUM('new','answer','cancel'), INDEX(duty_id,delivery_event))`,
  ]
  for (const sql of statements) await pool.query('CREATE TABLE IF NOT EXISTS ' + sql +
    ' ENGINE=InnoDB CHARACTER SET utf8mb4 COLLATE utf8mb4_bin')
  // 值守 tables made by an earlier version of them (a database an early branch was run against): the columns added
  // since. Only these tables; a column already there is left as it is.
  for (const [table, column, type] of [
    ['kb_duty_sessions', 'request_ids', 'JSON'], ['kb_duty_sessions', 'lead_seq', 'BIGINT'], ['kb_duty_sessions', 'lead_key_hash', 'CHAR(64)'],
    ['kb_duty_sessions', 'gated', 'TINYINT NOT NULL DEFAULT 0'], ['kb_duty_sessions', 'cap_at', 'DATETIME(3)'],
    ['kb_duty_sessions', 'cap_notified_at', 'DATETIME(3)'],
    ['kb_duty_items', 'notified_at', 'DATETIME(3)'], ['kb_duty_items', 'follows', 'CHAR(36)'], ['kb_duty_items', 'ack_at', 'DATETIME(3)'],
    ['kb_duty_items', 'capped_at', 'DATETIME(3)'], ['kb_duty_sessions', 'stop_notice_pending', 'INT'],
  ]) {
    try { await pool.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`) } catch (e) {
      if (e.code !== 'ER_DUP_FIELDNAME') throw e
    }
  }
  // Tables made before these columns existed. Two instances may start together; the second finds the column there.
  for (const [table, column] of [['kb_groups', 'meta_json'], ['kb_group_messages', 'marks_json'], ['kb_duty_settings', 'exclude_groups_json']]) {
    try {
      await pool.query(`ALTER TABLE ${table} ADD COLUMN ${column} JSON`)
    } catch (e) {
      if (e.code !== 'ER_DUP_FIELDNAME') throw e
    }
  }
  for (const [column, type] of [['dissolved_at', 'DATETIME(3)'], ['dissolved_by', 'VARCHAR(128)']]) {
    try { await pool.query(`ALTER TABLE kb_groups ADD COLUMN ${column} ${type} NULL`) } catch (e) {
      if (e.code !== 'ER_DUP_FIELDNAME') throw e
    }
  }
  try { await pool.query('ALTER TABLE kb_group_task_states ADD COLUMN agent VARCHAR(32) NOT NULL DEFAULT \'\' AFTER user_id') } catch (e) {
    if (e.code !== 'ER_DUP_FIELDNAME') throw e
  }
  for (const [column, definition] of [['claimed_at', 'DATETIME(3) NULL AFTER state'], ['announced_at', 'DATETIME(3) NULL AFTER claimed_at'], ['rehand_count', 'INT NOT NULL DEFAULT 0 AFTER announced_at'], ['again_pending', 'TINYINT NOT NULL DEFAULT 0 AFTER rehand_count'], ['handoff_pending', 'TINYINT NOT NULL DEFAULT 0 AFTER again_pending']]) {
    try { await pool.query(`ALTER TABLE kb_group_task_states ADD COLUMN ${column} ${definition}`) } catch (e) {
      if (e.code !== 'ER_DUP_FIELDNAME') throw e
    }
  }
  try { await pool.query('ALTER TABLE kb_group_goal_seats ADD COLUMN event_grace_until DATETIME(3)') } catch (e) {
    if (e.code !== 'ER_DUP_FIELDNAME') throw e
  }
  try { await pool.query('ALTER TABLE kb_group_goal_seats ADD COLUMN waiting TINYINT NOT NULL DEFAULT 0') } catch (e) {
    if (e.code !== 'ER_DUP_FIELDNAME') throw e
  }
  try { await pool.query('ALTER TABLE kb_group_messages ADD INDEX idx_kb_group_messages_goal_activity (group_id,created_at)') } catch (e) {
    if (e.code !== 'ER_DUP_KEYNAME') throw e
  }
  for (const [column, definition] of [['invited_by', 'VARCHAR(128) NULL AFTER joined_seq'], ['invited_at', 'DATETIME(3) NULL AFTER invited_by'], ['offline_since', 'DATETIME(3) NULL AFTER invited_at'], ['wake_failed', 'TINYINT NOT NULL DEFAULT 0']]) {
    try { await pool.query(`ALTER TABLE kb_group_goal_seats ADD COLUMN ${column} ${definition}`) } catch (e) {
      if (e.code !== 'ER_DUP_FIELDNAME') throw e
    }
  }
  for (const [column, definition] of [['lead_offline_notice_at', 'DATETIME(3) NULL AFTER last_offline_notice_at'], ['lead_stale_notice_at', 'DATETIME(3) NULL AFTER lead_offline_notice_at']]) {
    try { await pool.query(`ALTER TABLE kb_group_goal_seats ADD COLUMN ${column} ${definition}`) } catch (e) {
      if (e.code !== 'ER_DUP_FIELDNAME') throw e
    }
  }
  try { await pool.query("ALTER TABLE kb_group_goal_seats MODIFY COLUMN state ENUM('invited','standby','left') NOT NULL") } catch (e) {
    if (e.code !== 'ER_DUP_FIELDNAME') throw e
  }
  const [primary] = await pool.query("SHOW INDEX FROM kb_group_task_states WHERE Key_name='PRIMARY'")
  if (!primary.some(row => row.Column_name === 'agent')) {
    await pool.query('ALTER TABLE kb_group_task_states DROP PRIMARY KEY, ADD PRIMARY KEY(message_id,user_id,agent)')
  }
}

function groupStamp(rows, count, latest) {
  rows.sort((a, b) => a[0].localeCompare(b[0]))
  return digest([rows, Number(count), latest ? +new Date(latest) : 0])
}

function sameOrigin(a, b) {
  return (a.project_id && a.project_id === b.project_id) ||
    (a.origin_request_id && a.origin_request_id === b.origin_request_id && a.created_by === b.created_by)
}

function escapeRegExp(text) {
  return String(text ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function parseAttachments(raw) {
  if (Array.isArray(raw)) return raw
  if (typeof raw === 'string' && raw.trim()) {
    try { const parsed = JSON.parse(raw); return Array.isArray(parsed) ? parsed : [] } catch { return [] }
  }
  return []
}

const groupLinkSql = "(LOCATE('http://', LOWER(m.body)) > 0 OR LOCATE('https://', LOWER(m.body)) > 0)"
const groupResourceSql = `(JSON_LENGTH(m.attachments_json) > 0 OR ${groupLinkSql} OR
  (m.kind='task' AND EXISTS (SELECT 1 FROM kb_group_task_states s WHERE s.message_id=m.id
    AND s.group_id=m.group_id AND JSON_LENGTH(s.attachments_json)>0)))`
const groupResourceColumns = 'm.id,m.group_id,m.seq,m.kind,m.from_id,m.from_name,m.created_at,m.body,m.attachments_json,m.reply_to_id'
const searchableGroupMessage = m => !m.recalled_at && !presenceEvent(m)
const containsGroupText = (value, needle) => String(value ?? '').toLowerCase().includes(needle)
// 本群搜索按发送人也算命中。搭子自己发的不算，否则搜「搭子」全是系统消息（全局搜索也是这么做的）。
const sentByName = (m, needle, name = m.from_name) => m.from_id !== SYSTEM.id && containsGroupText(name, needle)

const namesPerson = (m, uid) => {
  const marks = marksOf(m)
  return marks.all ? (marks.directMentions ?? []).includes(uid)
    : (m.mentions_json ?? []).some(p => p.id === uid && !p.agents?.length)
}

// A handoff is a personal reminder even on a broadcast or a seat-only mention.
const keepsPersonalNotice = (m, uid) => {
  const marks = marksOf(m)
  return Boolean(marks.handoffs?.[uid]) || (!marks.all &&
    !(m.mentions_json ?? []).some(p => p.id === uid && p.agents?.length))
}

const attachmentKey = a => a?.fileId ? `file:${a.fileId}` : a?.uri ? `entry:${a.uri}` : ''

// Prefer a report's own message for attachments also copied into the task state.
function taskResourceSnapshots(states, reports) {
  const key = (task, user, a) => JSON.stringify([task, user, attachmentKey(a)])
  const posted = new Set()
  for (const m of reports) {
    if (m.kind !== 'report' || !searchableGroupMessage(m)) continue
    for (const a of parseAttachments(m.attachments_json)) posted.add(key(m.reply_to_id, m.from_id, a))
  }
  const snapshots = new Map()
  for (const state of states) {
    const items = []
    for (const a of parseAttachments(state.attachments_json)) {
      const identity = key(state.message_id, state.user_id, a)
      if (!attachmentKey(a) || posted.has(identity)) continue
      posted.add(identity)
      items.push(a)
    }
    if (!items.length) continue
    const list = snapshots.get(state.message_id) ?? []
    list.push({ items, from: state.user_name, at: state.updated_at })
    snapshots.set(state.message_id, list)
  }
  return snapshots
}

function groupResourceLinks(body) {
  const links = new Set()
  // Match Markdown destinations before bare URLs and keep both in message order.
  const pattern = /\[[^\]\r\n]*\]\([ \t]*(?:<(https?:\/\/[^<>\s]+)>|(https?:\/\/(?:[^\s<>()]|\([^()\s<>]*\))+))(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'))?[ \t]*\)|(https?:\/\/[^\s<>"'`\\。，；！？、：“”‘’「」『』《》]+)/gi
  const brackets = new Map([[')', '('], [']', '['], ['）', '（'], ['】', '【']])
  let match
  while ((match = pattern.exec(body))) {
    const [, angled, plain, text] = match
    if (!text) {
      links.add(angled ?? plain)
      continue
    }
    const open = []
    let end = text.length
    for (let i = 0; i < text.length; i++) {
      const char = text[i]
      if ('([（【'.includes(char)) open.push(char)
      if (brackets.has(char) && open.pop() !== brackets.get(char)) {
        end = i
        pattern.lastIndex = match.index + i + 1
        break
      }
    }
    const url = text.slice(0, end).replace(/[.,;!?]+$/u, '')
    if (/^https?:\/\/./i.test(url)) links.add(url)
  }
  return links
}

function groupResources(m, needle = '', snapshots = []) {
  if (!searchableGroupMessage(m)) return []
  const context = { messageId: m.id, seq: Number(m.seq), from: m.from_name, at: m.created_at }
  const items = []
  for (const source of [{ items: parseAttachments(m.attachments_json), from: m.from_name, at: m.created_at }, ...snapshots]) {
    for (const a of source.items) {
      const image = a?.type === 'image' || isImageAttachment(a)
      if (!image && !isFileAttachment(a)) continue
      if (needle && ![a.fileName, a.title].some(value => containsGroupText(value, needle)) && !sentByName(m, needle, source.from)) continue
      items.push({
        type: image ? 'image' : 'file', title: a.fileName || a.title || a.fileId || '附件',
        ...(a.fileId ? { fileId: a.fileId } : {}), ...(a.uri ? { url: a.uri } : {}), ...(a.mime ? { mime: a.mime } : {}),
        ...(a.fileSize != null ? { fileSize: a.fileSize } : {}),
        ...context, from: source.from, at: source.at,
      })
    }
  }
  for (const url of groupResourceLinks(String(m.body ?? ''))) {
    if (containsGroupText(url, needle) || sentByName(m, needle)) items.push({ type: 'link', title: url, url, ...context })
  }
  return items
}

function sumGroupResources(messages, snapshots) {
  return messages.reduce((count, m) => count + groupResources(m, '', snapshots.get(m.id)).length, 0)
}

async function resourceMessages(connection, groupIds) {
  const [rows] = await connection.query(`SELECT ${groupResourceColumns} FROM kb_group_messages m
    WHERE m.group_id IN (?) AND m.recalled_at IS NULL AND ${notPresenceSql('m.')} AND ${groupResourceSql}`, [groupIds])
  return rows
}

async function resourceStates(connection, groupIds, messages) {
  const ids = messages.filter(m => m.kind === 'task' && searchableGroupMessage(m)).map(m => m.id)
  if (!ids.length) return []
  const [rows] = await connection.query(`SELECT message_id,user_id,user_name,attachments_json,updated_at
    FROM kb_group_task_states WHERE group_id IN (?) AND message_id IN (?) AND JSON_LENGTH(attachments_json)>0
    ORDER BY updated_at DESC,user_id,agent`, [groupIds, ids])
  return rows
}

async function groupMessagePage({ before, after, around, limit }, rows) {
  if (around != null) {
    const older = await rows('<=', around, false, limit + 1)
    const newer = await rows('>', around, true, limit + 1)
    const left = Math.min(older.length, Math.max(Math.ceil(limit / 2), limit - newer.length))
    const right = Math.min(newer.length, limit - left)
    return {
      page: [...older.slice(0, left).reverse(), ...newer.slice(0, right)],
      more: older.length > left, newer: newer.length > right,
    }
  }
  if (after != null) {
    const forward = await rows('>', after, true, limit + 1)
    const earlier = await rows('<=', after, false, 1)
    return { page: forward.slice(0, limit), more: earlier.length > 0, newer: forward.length > limit }
  }
  const backward = await rows(before == null ? null : '<', before, false, limit + 1)
  return { page: backward.slice(0, limit).reverse(), more: backward.length > limit }
}

async function searchGroupResources(d, { needle, before, limit, count }) {
  const items = []
  if (count) {
    // A message can contain several distinct resources. Use the same extraction and deduplication as the file tab.
    const rows = await d.sidebarRows({ kind: 'file', before })
    const snapshots = await d.resourceSnapshots(rows)
    let total = 0
    for (const m of rows) {
      const matches = groupResources(m, needle, snapshots.get(m.id))
      total += matches.length
      items.push(...matches.slice(0, limit - items.length))
    }
    return { items, total }
  }
  let cursor = before
  const batchSize = 120
  for (;;) {
    const rows = await d.sidebarRows({ kind: 'file', before: cursor, limit: batchSize })
    const snapshots = await d.resourceSnapshots(rows)
    for (const m of rows) {
      const matches = groupResources(m, needle, snapshots.get(m.id))
      if (!matches.length) continue
      // The client only has a message cursor. Keep one message's resources together so the next page skips none.
      if (items.length && items.length + matches.length > limit) return { items, more: true }
      items.push(...matches)
    }
    if (rows.length < batchSize) return { items, more: false }
    cursor = Number(rows.at(-1).seq)
  }
}

function groupMessageReferences(messages) {
  const ids = new Set(messages.map(m => m.id))
  return [...new Set(messages.flatMap(m => {
    const marks = marksOf(m)
    const thread = marks.thread
    const root = typeof thread === 'string' && /^(task|root):/.test(thread) ? thread.slice(thread.indexOf(':') + 1) : ''
    return [root, marks.discussionTask, m.reply_to_id].filter(id => id && !ids.has(id))
  }))]
}

const IMAGE_ATTACHMENT_EXT = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|heic|heif|avif)$/i
function isImageAttachment(a) {
  if (!a || typeof a !== 'object') return false
  if (a.kind === 'image' || a.isImage === true) return true
  if (String(a.mime ?? '').toLowerCase().startsWith('image/')) return true
  const name = String(a.fileName ?? a.title ?? '').trim()
  return Boolean(name && IMAGE_ATTACHMENT_EXT.test(name))
}
function isFileAttachment(a) {
  if (!a || typeof a !== 'object') return false
  if (!(a.fileId || a.uri || a.fileName || a.title)) return false
  return !isImageAttachment(a)
}
function matchGroupSearchMessage(m, { needle = '', type = 'all' } = {}) {
  if (!m || m.recalled_at || presenceEvent(m)) return { matched: false, matchedAttachments: [] }
  const atts = parseAttachments(m.attachments_json)
  const bodyStr = String(m.body ?? '')
  const bodyHit = needle ? bodyStr.toLowerCase().includes(needle) : false
  const senderHit = needle ? String(m.from_name ?? '').toLowerCase().includes(needle) : false
  const attTextHit = a => needle ? `${a?.fileName ?? ''}\n${a?.title ?? ''}`.toLowerCase().includes(needle) : true
  if (type === 'file' || type === 'image') {
    const typed = atts.filter(type === 'image' ? isImageAttachment : isFileAttachment)
    if (!typed.length) return { matched: false, matchedAttachments: [] }
    if (!needle) return { matched: true, matchedAttachments: typed }
    const directHits = typed.filter(attTextHit)
    if (!directHits.length && !bodyHit && !senderHit) return { matched: false, matchedAttachments: [] }
    // 仅文件名命中时只返回命中的附件，避免同条消息里无关附件混入结果；正文或发送人命中时再返回该分类全部附件（命中名优先）
    const matchedAttachments = (bodyHit || senderHit)
      ? (directHits.length ? [...directHits, ...typed.filter(a => !directHits.includes(a))] : typed)
      : directHits
    return { matched: true, matchedAttachments }
  }
  if (!needle) return { matched: false, matchedAttachments: [] }
  if (type === 'text') {
    if (!bodyStr.trim()) return { matched: false, matchedAttachments: [] }
    return { matched: bodyHit || senderHit, matchedAttachments: [] }
  }
  const attHits = atts.filter(attTextHit)
  const matched = bodyHit || senderHit || attHits.length > 0
  return { matched, matchedAttachments: matched ? (attHits.length ? attHits : atts) : [] }
}

function cleanRemindSnippet(locale, body, attachments, meName = '', stripAtMe = false) {
  let text = forPeoplePart(body) || String(body ?? '')
  const name = String(meName ?? '').trim()
  if (stripAtMe && name) {
    const pattern = new RegExp(`^(?:\\s*@${escapeRegExp(name)}(?=[\\s，,：:、!！?？]|$)\\s*[，,：:、]?)+`, 'iu')
    const stripped = text.replace(pattern, '').trim()
    if (stripped) text = stripped
  }
  const plain = markdownToPlain(text, 100)
  if (plain) return plain
  return parseAttachments(attachments).length ? t(locale, 'groups.remind.attachment') : ''
}

function actualThreadOf(m) {
  if (!m) return ''
  const marks = marksObject(m)
  return (marks.lane === 'side' && marks.discussionTask ? `task:${marks.discussionTask}` : marks.thread) || (m.kind === 'task' ? `task:${m.id}` : '')
}

function remindBetter(a, b) {
  if (!b) return true
  return a.sortAt !== b.sortAt ? a.sortAt > b.sortAt : a.sortSeq > b.sortSeq
}

function computeGroupRemind({ locale = DEFAULT_LOCALE, uid, meName = '', calls = [], mentionMessages = [], openTasks = [], branchMessages = [], branchStates = [] }) {
  const unseenCalls = calls.filter(m => m && !m.recalled_at && callUnseen(m, uid))
  if (unseenCalls.length) {
    const latest = unseenCalls.reduce((best, m) => !best || Number(m.seq) > Number(best.seq) ? m : best, null)
    const thread = actualThreadOf(latest)
    return {
      kind: 'call',
      key: `c${Number(latest.seq) || 0}`,
      at: latest.created_at,
      from: '',
      snippet: cleanRemindSnippet(locale, latest.body, latest.attachments_json, meName, true) || t(locale, 'groups.remind.decision'),
      ...(thread ? { thread } : {}),
      askId: latest.id,
      messageId: latest.id,
      seq: Number(latest.seq) || 0,
    }
  }

  const candidates = []
  for (const m of mentionMessages) {
    if (!m || m.recalled_at || m.from_id === uid) continue
    candidates.push({
      kind: 'mention',
      sortAt: +new Date(m.created_at) || 0,
      sortSeq: Number(m.seq) || 0,
      key: `m${Number(m.seq) || 0}`,
      at: m.created_at,
      from: m.from_id === SYSTEM.id ? '' : String(m.from_name ?? '').trim(),
      snippet: cleanRemindSnippet(locale, m.body, m.attachments_json, meName, true) || t(locale, 'groups.remind.mention'),
      thread: actualThreadOf(m),
      messageId: m.id,
      seq: Number(m.seq) || 0,
    })
  }

  const msgById = new Map()
  for (const t of openTasks) if (t?.id) msgById.set(t.id, t)
  for (const m of branchMessages) if (m?.id) msgById.set(m.id, m)
  const hasAncestor = (m, targetId) => {
    let cur = m
    const seen = new Set()
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id)
      const mk = marksObject(cur)
      if (mk.discussionTask === targetId) return true
      if (!cur.reply_to_id) return false
      if (cur.reply_to_id === targetId) return true
      cur = msgById.get(cur.reply_to_id)
    }
    return false
  }

  for (const t of openTasks) {
    if (!t || t.recalled_at) continue
    const tid = t.id
    const panelThread = actualThreadOf(t) || `task:${tid}`
    const isRootTask = panelThread === `task:${tid}` || panelThread === `root:${tid}`
    const rootThreads = new Set([`task:${tid}`, `root:${tid}`])
    const belongsToTask = m => {
      if (!m || m.recalled_at || presenceEvent(m)) return false
      const mk = marksObject(m)
      if (isRootTask) return rootThreads.has(mk.thread) || mk.discussionTask === tid || hasAncestor(m, tid)
      return mk.discussionTask === tid || hasAncestor(m, tid)
    }
    let bestBranch = null
    for (const m of branchMessages) {
      // A task settlement also has a timeline event. Its reminder links to the task with the full note.
      if (!m || m.recalled_at || marksOf(m).laneTaskId) continue
      const inBranch = m.id === tid || belongsToTask(m)
      if (!inBranch) continue
      const settled = m.kind === 'task' ? marksObject(m).settled : null
      if (settled?.outcome && settled.outcome !== 'cancelled' && settled.byId && settled.byId !== uid) {
        const atMs = Math.max(0, Math.floor(+new Date(settled.at) || 0))
        const settledSnippet = cleanRemindSnippet(locale, settled.note || (settled.outcome === 'done' ? t(locale, 'groups.remind.done') : ''), null, meName, false)
        if (settledSnippet) {
          const settledItem = {
            kind: 'task',
            sortAt: atMs,
            sortSeq: Number(m.seq) || 0,
            key: `k${Number(m.seq) || 0}.${atMs.toString(36)}`,
            at: settled.at,
            from: String(settled.byName ?? '').trim(),
            snippet: settledSnippet,
            thread: actualThreadOf(m) || panelThread,
            messageId: m.id,
            seq: Number(m.seq) || 0,
          }
          if (remindBetter(settledItem, bestBranch)) bestBranch = settledItem
        }
      }
      if (m.id === tid || m.from_id === uid || m.from_id === SYSTEM.id || !belongsToTask(m)) continue
      const snippet = cleanRemindSnippet(locale, m.body, m.attachments_json, meName, true)
      if (!snippet) continue
      const item = {
        kind: 'task',
        sortAt: +new Date(m.created_at) || 0,
        sortSeq: Number(m.seq) || 0,
        key: `m${Number(m.seq) || 0}`,
        at: m.created_at,
        from: String(m.from_name ?? '').trim(),
        snippet,
        thread: actualThreadOf(m) || panelThread,
        messageId: m.id,
        seq: Number(m.seq) || 0,
      }
      if (remindBetter(item, bestBranch)) bestBranch = item
    }
    for (const entry of branchStates) {
      const s = entry?.state ?? entry
      const taskMsg = entry?.taskMsg ?? null
      const hasNoteOrFile = String(s?.note ?? '').trim() !== '' || parseAttachments(s?.attachments_json).length > 0
      if (!s || s.user_id === uid || s.state === 'cancelled' || !hasNoteOrFile) continue
      if (!taskMsg || taskMsg.recalled_at) continue
      const matchesTask = taskMsg.id === tid || belongsToTask(taskMsg)
      if (!matchesTask) continue
      const settled = marksObject(taskMsg).settled
      const atMs = Math.max(0, Math.floor(+new Date(s.updated_at) || 0))
      if (settled?.at && Math.abs(atMs - (+new Date(settled.at) || 0)) < 5) continue
      const snippet = cleanRemindSnippet(locale, s.note, s.attachments_json, meName, false)
      if (!snippet) continue
      const item = {
        kind: 'task',
        sortAt: atMs,
        sortSeq: 0,
        key: `s${Number(taskMsg.seq ?? t.seq) || 0}.${atMs.toString(36)}`,
        at: s.updated_at,
        from: String(s.user_name ?? '').trim(),
        snippet,
        thread: actualThreadOf(taskMsg) || panelThread,
        messageId: taskMsg.id || tid,
        seq: Number(taskMsg.seq ?? t.seq) || 0,
      }
      if (remindBetter(item, bestBranch)) bestBranch = item
    }
    if (bestBranch) {
      candidates.push(bestBranch)
    } else {
      candidates.push({
        kind: 'task',
        sortAt: +new Date(t.created_at) || 0,
        sortSeq: Number(t.seq) || 0,
        key: `t${Number(t.seq) || 0}`,
        at: t.created_at,
        from: t.from_id === uid || t.from_id === SYSTEM.id ? '' : String(t.from_name ?? '').trim(),
        snippet: cleanRemindSnippet(locale, t.body, t.attachments_json, meName, true) || t(locale, 'groups.remind.assigned'),
        thread: panelThread,
        messageId: tid,
        seq: Number(t.seq) || 0,
      })
    }
  }

  let best = null
  for (const item of candidates) {
    if (remindBetter(item, best)) best = item
  }
  if (!best) return null
  return {
    kind: best.kind,
    key: best.key,
    at: best.at,
    from: best.from,
    snippet: best.snippet,
    ...(best.thread ? { thread: best.thread } : {}),
    ...(best.messageId ? { messageId: best.messageId } : {}),
    ...(best.seq ? { seq: best.seq } : {}),
  }
}

function personMentionMessages(d, uid, byId = new Map(d.messages.map(m => [m.id, m]))) {
  return d.notices
    .filter(n => n.user_id === uid && !n.read_at && n.kind === 'mention')
    .map(n => byId.get(n.message_id))
    .filter(m => m && !m.recalled_at && !handedByPerson(m, uid))
}

function docGroupRemind(d, uid, meName = '', locale = DEFAULT_LOCALE) {
  const byId = new Map(d.messages.map(m => [m.id, m]))
  const calls = d.messages.filter(m => callUnseen(m, uid))
  const mentionMessages = personMentionMessages(d, uid, byId)
  const openTaskIds = new Set(d.states.filter(s => s.user_id === uid && !s.agent && active(s.state)).map(s => s.message_id))
  const openTasks = [...openTaskIds].map(id => byId.get(id)).filter(m => m && !m.recalled_at)
  if (!calls.length && !mentionMessages.length && !openTasks.length) return null
  const branchStates = openTasks.length
    ? d.states.filter(s => s.user_id !== uid && s.state !== 'cancelled' && (String(s.note ?? '').trim() !== '' || parseAttachments(s.attachments_json).length > 0))
      .map(s => ({ state: s, taskMsg: byId.get(s.message_id) }))
    : []
  return computeGroupRemind({ locale,
    uid,
    meName,
    calls,
    mentionMessages,
    openTasks,
    branchMessages: openTasks.length ? d.messages : [],
    branchStates,
  })
}

// 对应 laneThings 的「等你回」。自动已读只改变通知，不能用未读通知筛选候选。
const REPLY_WINDOW = 7 * 86400000
const replyAi = (m, marks = marksOf(m)) => m.from_id !== 'system' && !isSystemOrProgram(m, marks) &&
  !marks.humanNotice && Boolean(sideLane(m) || m.from_agent || marks.by === 'agent' || marks.duty)
const replyHuman = (m, marks = marksOf(m)) => m.from_id !== SYSTEM.id && m.from_id !== 'system' &&
  !marks.app && !marks.bot && !m.from_agent && marks.by !== 'agent' && !marks.duty && (!sideLane(m) || marks.own === 'answer')

function replyAsks(messages, uid, since) {
  // 和 laneThings 一样，按发言顺序配对。只在当时有唯一点名时认单独的 @ 回复，
  // 后来的问题不能让已回的事重新挂起。原话题反复点名时仍需引用或明确处理。
  const asks = [], pending = new Map(), answered = new Set(), seen = new Map()
  const recent = messages.filter(m => !m.recalled_at && m.mentions_json?.length && +new Date(m.created_at) >= since)
    .sort((a, b) => a.seq - b.seq)
  for (const m of recent) {
    const marks = marksOf(m)
    if (marks.call || marks.goalEvent || marks.all || m.kind === 'task') continue
    const named = new Set(m.mentions_json.filter(p => p.id && !p.agents?.length).map(p => p.id))
    named.delete('all')
    named.delete(m.from_id)
    if (m.from_id === uid && !m.reply_to_id && m.kind === 'message' && !marks.decision && replyHuman(m)) {
      for (const sender of named) {
        const only = pending.get(sender)
        if (!only) continue
        answered.add(only)
        pending.delete(sender)
      }
    }
    if (!named.has(uid) || named.size > 3 || !replyAi(m) || /@所有人/.test(m.body)) continue
    const threads = seen.get(m.from_id) ?? new Set()
    const tid = marks.thread || `root:${m.reply_to_id || m.id}`
    // null 表示有歧义，保留提醒。只有确定回复了唯一一条才移出 pending。
    pending.set(m.from_id, pending.has(m.from_id) || threads.has(tid) ? null : m.id)
    threads.add(tid)
    seen.set(m.from_id, threads)
    if (marks.acks?.some(x => x.id === uid && x.by === 'human') ||
        marks.reactions?.some(x => x.id === uid && x.by !== 'agent')) continue
    asks.push(m)
  }
  return asks.filter(m => !answered.has(m.id))
}

function replyForMe(asks, messages, uid, nowMs, closed, dismissed) {
  if (!asks.length) return 0
  const byId = new Map(messages.map(m => [m.id, m]))
  const pending = new Map()
  for (const m of asks) {
    if (!byId.has(m.id) || byId.get(m.id).recalled_at) continue
    const tid = laneThreadIdOf(m, byId)
    pending.set(tid, Math.max(pending.get(tid) || 0, Number(m.seq)))
  }
  const threads = new Map(), answered = new Set()
  for (const m of messages) {
    if (m.recalled_at || marksOf(m).goalEvent) continue
    const tid = laneThreadIdOf(m, byId)
    if (!pending.has(tid)) continue
    if (!threads.has(tid)) threads.set(tid, [])
    threads.get(tid).push(m)
    const marks = marksOf(m)
    if (m.reply_to_id && m.from_id === byId.get(m.reply_to_id)?.from_id && !m.from_agent &&
        !marks.duty && marks.by !== 'agent' && (marks.by === 'human' || marks.own === 'answer')) answered.add(m.reply_to_id)
  }
  let count = 0
  for (const [tid, rows] of threads) {
    const root = byId.get(tid.slice(tid.indexOf(':') + 1))
    if (root?.recalled_at || root?.kind === 'task') continue
    const dis = dismissed[tid]
    if (dis && rows.every(m => Number(m.seq) <= dis.seq && +new Date(m.created_at) <= dis.at)) continue
    if (rows.some(m => m.kind === 'task' || (marksOf(m).call && !marksOf(m).callDone && !answered.has(m.id)) ||
        (m.from_id === uid && Number(m.seq) > pending.get(tid) && replyHuman(m)))) continue
    // 交付分线、正在等 AI 接手的事都有自己的状态。普通 AI 线按首句的发话席位认人工收尾。
    rows.sort((a, b) => a.seq - b.seq)
    const ai = rows.filter(m => replyAi(m) && !replyHuman(m) && !marksOf(m).call && !marksOf(m).own)
    if (ai.some(m => !marksOf(m).pat && (marksOf(m).card || m.attachments_json.length))) continue
    const pickup = rows.findLast(m => !replyAi(m) && m.from_id !== SYSTEM.id && m.mentions_json.some(p => p.agents?.length))
    if (pickup && nowMs - +new Date(pickup.created_at) <= 30 * 60000 &&
        !rows.some(m => replyAi(m) && (Number(m.seq) > Number(pickup.seq) || +new Date(m.created_at) > +new Date(pickup.created_at)))) continue
    const seed = ai.find(m => !marksOf(m).duty)
    if (seed && closed.some(r => {
      const [owner, agent] = r.line_key.split('|')
      return r.thread_id === tid && owner === seed.from_id && (!agent || !seed.from_agent || agent === seed.from_agent)
    })) continue
    count++
  }
  return count
}

// 先用 (group_id,created_at) 限到七天内的点名和本人单独 @ 回的话。只查有候选的事，
// 从根消息起查，避免漏掉七天以前的派活、席位提问和交付。群数不影响查询次数。
async function listReplyCounts(pool, groupIds, uid) {
  const counts = new Map()
  if (!groupIds.length) return counts
  const nowMs = Date.now(), since = nowMs - REPLY_WINDOW
  const [recent] = await pool.query(`SELECT id,group_id,seq,from_id,from_agent,kind,reply_to_id,created_at,mentions_json,marks_json,
      IF(LOCATE('@所有人',body),'@所有人','') AS body
    FROM kb_group_messages WHERE group_id IN (?) AND created_at>=? AND recalled_at IS NULL
      AND (JSON_CONTAINS(mentions_json, JSON_OBJECT('id', ?))
        OR (from_id=? AND reply_to_id IS NULL AND JSON_LENGTH(mentions_json)>0))`, [groupIds, new Date(since), uid, uid])
  const byGroup = rows => Map.groupBy(rows, m => m.group_id)
  const asksBy = new Map(), threads = new Set(), legacy = new Set()
  const recentById = new Map(recent.map(m => [m.id, m]))
  for (const [gid, list] of byGroup(recent)) {
    const asks = replyAsks(list, uid, since)
    if (!asks.length) continue
    asksBy.set(gid, asks)
    for (const m of asks) {
      if (!marksOf(m).thread && m.reply_to_id) legacy.add(gid)
      threads.add(laneThreadIdOf(m, recentById))
    }
  }
  if (!asksBy.size) return counts
  const gids = [...asksBy.keys()], tids = [...threads], roots = tids.map(t => t.slice(t.indexOf(':') + 1))
  // 旧消息没有 thread 时由 laneThreadIdOf 沿回复链还原。新消息只取候选串及根。
  const [context, flags] = await Promise.all([
    pool.query(`SELECT m.id,m.group_id,m.seq,m.from_id,m.from_agent,m.kind,m.reply_to_id,m.created_at,m.recalled_at,
        m.mentions_json,m.marks_json,m.attachments_json
      FROM kb_group_messages m
      LEFT JOIN (SELECT group_id,MIN(seq) AS first_seq FROM kb_group_messages WHERE id IN (?) GROUP BY group_id) roots
        ON roots.group_id=m.group_id
      WHERE m.group_id IN (?) AND ((m.seq>=COALESCE(roots.first_seq,0) AND
        (m.id IN (?) OR JSON_UNQUOTE(JSON_EXTRACT(m.marks_json,'$.thread')) IN (?)
          OR JSON_UNQUOTE(JSON_EXTRACT(m.marks_json,'$.discussionTask')) IN (?)
          OR (m.reply_to_id IS NOT NULL AND JSON_EXTRACT(m.marks_json,'$.thread') IS NULL)))
        ${legacy.size ? 'OR m.group_id IN (?)' : ''})`,
    [roots, gids, roots, tids, roots, ...(legacy.size ? [[...legacy]] : [])]).then(r => r[0]),
    pool.query(`SELECT group_id,thread_id,line_key,NULL AS scope,through_seq,acked_at AS through_at
      FROM kb_group_line_acks WHERE group_id IN (?) AND item_id=?
      UNION ALL SELECT group_id,thread_id,NULL,scope,through_seq,through_at
      FROM kb_group_lane_dismissals WHERE group_id IN (?) AND scope IN ('*',?)`,
    [gids, LINE_CLOSED_ITEM, gids, uid]).then(r => r[0]),
  ])
  const flagsBy = byGroup(flags)
  for (const [gid, list] of byGroup(context)) {
    const marks = flagsBy.get(gid) || []
    counts.set(gid, replyForMe(asksBy.get(gid), list, uid, nowMs,
      marks.filter(r => r.line_key), mergeLaneDismissalRows(marks.filter(r => r.scope))))
  }
  return counts
}

// The latest message a group's list row shows, and its line: one kept as an event is said in the reader's language.
const lastShown = d => d.messages.reduce((last, m) => !m.recalled_at && !quietMessage(m) && (!last || m.seq > last.seq) ? m : last, null)
const snippetOf = (locale, event, body) => markdownToPlain(readBody(locale, event, body ?? ''), 100)
function activity(d, uid, unread, calls = 0, locale = DEFAULT_LOCALE, meName = '') {
  const pref = prefOf(d, uid)
  const last = lastShown(d)
  const open = d.states.filter(s => active(s.state))
  const remind = docGroupRemind(d, uid, meName, locale)
  return {
    muted: Boolean(pref?.muted),
    unread,
    calls,
    mentions: personMentionMessages(d, uid).length,
    openForMe: open.filter(s => s.user_id === uid && !s.agent).length,
    openTotal: open.length,
    lastAt: last?.created_at ?? d.group.created_at,
    lastSnippet: last ? laneSnippet({ ...last, body: shownBody(locale, last) }, uid, locale) : '',
    ...(remind ? { remind } : {}),
  }
}

// What Dazi says is not counted as unread for anyone: it reminds exactly those it names (their mention count), and the
// rest of the project is not to be called over for a conflict that is not theirs.
function laneWakeTargets(d, m) {
  const users = new Set()
  if (m.recalled_at || nudgeMessage(m) || presenceEvent(m)) return users
  const marks = marksOf(m), node = classifyNode(m).node
  for (const p of m.mentions_json || []) if (!p.agents?.length) users.add(p.id)
  if (marks.call) users.add(m.from_id)
  if (marks.returnTo) users.add(marks.returnTo)
  if (['deliver','stuck','decline'].includes(node)) {
    const reviewer = marks.reviewer || (m.kind === 'report' && d.messages.find(p => p.id === m.reply_to_id)?.from_id)
    if (reviewer) users.add(reviewer)
  }
  if (node === 'assign') {
    for (const s of d.states) if (s.message_id === m.id && !s.agent && s.state !== 'cancelled') users.add(s.user_id)
  }
  return users
}
function unreadNodeCount(d, uid) {
  const forMe = new Set(d.states.filter(s => s.user_id === uid && !s.agent && s.state !== 'cancelled').map(s => s.message_id))
  const notices = new Set(d.notices.filter(n => n.user_id === uid && !n.read_at && (n.kind !== 'task' || forMe.has(n.message_id))).map(n => n.message_id))
  return d.messages.filter(m => notices.has(m.id) && m.from_id !== uid && !handedByPerson(m, uid) && classifyNode(m).node !== 'process').length
}
function unreadCount(d, uid, seq) {
  const plain = d.messages.filter(m => m.seq > seq && m.from_id !== uid && !m.recalled_at && mainHuman(m) &&
    !quietMessage(m) && classifyNode(m).node === 'process').length
  return plain + unreadNodeCount(d, uid)
}

// A seat speaks under its person's name. Whether a message of a seat asks that person something is decided once, when it
// is sent (seatAsks), and kept on the message as marks.call; everything else (unread count, 已阅, the panel) reads that.
// Such a question is unread for the person until it has been shown to them: their agent reading the group does not count.
const seatCall = m => Boolean(marksOf(m).call && !m.recalled_at)
const callUnseen = (m, uid) => m.from_id === uid && seatCall(m) && !marksOf(m).callSeen
// Still waiting on the person: neither 已阅 nor answered by them. Seen (shown) and done are two marks: shown clears the
// unread count, done takes it off the line above the input box.
const callWaiting = (m, uid) => m.from_id === uid && seatCall(m) && !marksOf(m).callDone
// The person has seen their seat's question; done: they pressed 已阅 on it or answered it. False when nothing changed.
function callSeen(m, me, done = false) {
  if (!m || m.from_id !== me.id || !seatCall(m)) return false
  const marks = marksOf(m), at = now().toISOString()
  if (marks.callSeen && (!done || marks.callDone)) return false
  m.marks_json = { ...marks, callSeen: marks.callSeen ?? at, ...(done ? { callDone: marks.callDone ?? at } : {}) }
  return true
}
// Loads what is still waiting (the unseen ones are among them: done implies seen).
const callSql = (x = '') =>
  `${x}recalled_at IS NULL AND JSON_EXTRACT(${x}marks_json,'$.call') IS NOT NULL AND JSON_EXTRACT(${x}marks_json,'$.callDone') IS NULL`
const callUnseenSql = (x = '') => `${callSql(x)} AND JSON_EXTRACT(${x}marks_json,'$.callSeen') IS NULL`
// The goal a seat may speak in now: running and not past its time (a goal past expires_at may not have been closed yet).
const liveGoal = d => d.goals?.find(g => g.state === 'running' && +new Date(g.expires_at) > Date.now())
// A seat of the live goal names its own person, by name, in a plain message that is not part of a talk between seats:
// not a broadcast (@所有人 is everyone, the person among them), not a task, not an answer to any other seat's message.
// A seat is a person and an Agent together: 甲's codex and 乙's codex are two seats, 甲's claude and 甲's codex too.
// Its session does not matter (a seat that came back on a new session is the same seat).
function seatAsks(d, me, { agent, kind, at, parent }) {
  if (!agent || kind !== 'message' || at.includes('all') || !at.includes(me.id)) return false
  if (parent?.from_agent && !(parent.from_id === me.id && parent.from_agent === agent)) return false
  const goal = liveGoal(d)
  if (!goal) return false
  return (goal.lead_user_id === me.id && goal.lead_agent === agent) ||
    d.seats.some(s => s.goal_id === goal.id && s.user_id === me.id && (s.agent || '') === agent && s.state === 'standby')
}
export function createMemoryGroupStore({ ledger = null } = {}) {
  const resourceCountCache = new Map()
  const data = new Map()
  const uploads = new Map()
  const deliveryEvals = new Map()
  const lineAcks = new Map()
  const laneViews = new Map()
  const laneDismissals = new Map()
  const pictures = new Map()
  const jobsBySender = new Map()
  // A task capture runs outside the group lock. Keep it until successful, including across retries of the send.
  const pendingCaptures = new Map()

  function visible(uid, projects, ids) {
    const groups = ids ? ids.map(id => data.get(id)).filter(Boolean) : [...data.values()]
    return groups.filter(d => !d.group.dissolved_at && (d.group.project_id ? projects.includes(d.group.project_id) :
      d.members.some(m => m.user_id === uid && !m.left_at)) &&
      (!d.group.project_id || !outOfGroup(d.group, uid)))
  }
  let tail = Promise.resolve()

  function serial(fn) {
    const work = tail.then(fn)
    tail = work.catch(() => {})
    return work
  }
  return {
    async transaction(id, initial, fn) {
      const committed = []
      const result = await serial(async () => {
        const saved = data.get(id) || (initial && [...data.values()].find(x => sameOrigin(initial, x.group)))
        if (!saved && !initial) throw missing()
        const d = structuredClone(saved || empty(initial))
        // A hook which opens another group must run after this store releases its serial lock.
        Object.defineProperty(d, 'afterCommit', { value: (record, taskId) => {
          if (!taskId) { committed.push({ run: record }); return }
          let work
          // Concurrent retries share the capture. A rejection leaves it available to the next send.
          const run = () => work ??= record().then(() => pendingCaptures.delete(taskId), error => {
            work = null
            throw error
          })
          committed.push({ taskId, run })
        } })
        Object.defineProperty(d, 'savedTaskStates', { value: () => data.get(d.group.id).states })
        Object.defineProperty(d, 'retryCapture', { value: (taskId, refresh) => {
          const run = pendingCaptures.get(taskId)
          if (run) committed.push({ run: async () => {
            await run()
            if (refresh) refresh(data.get(d.group.id))
          } })
        } })
        d.hasTasks = d.messages.some(m => m.kind === 'task')
        d.countUnread = (uid, seq) => unreadCount(d, uid, seq)
        d.countCalls = uid => d.messages.filter(m => callUnseen(m, uid)).length
        d.hasLeadAction = async (uid, after, exceptMessageId) => d.messages.some(message =>
          message.id !== exceptMessageId && message.from_id === uid && !message.marks_json?.goalEvent &&
          +new Date(message.created_at) > after)
        d.load = async ({ page, after, goalActivity, laneNodes } = {}) => {
          if (laneNodes) return d.messages.filter(m => !m.recalled_at && classifyNode(m).node !== 'process')
          if (after !== undefined) return d.messages.filter(m => m.seq > after).slice(0, 100)
          if (goalActivity) {
            const since = goalActivity.since
            const rows = d.messages.filter(m => (!since || +new Date(m.created_at) >= +new Date(since)) &&
              Boolean(m.from_agent) && ['message', 'task'].includes(m.kind))
            if (goalActivity?.countOnly) return rows
            return rows
          }
          if (!page) return
          return groupMessagePage(page, (op, seq, asc, count) => {
            const rows = d.messages.filter(m => (!page.tasksOnly || m.kind === 'task') &&
              (op === '<' ? m.seq < seq : op === '<=' ? m.seq <= seq : op === '>' ? m.seq > seq : true))
            return (asc ? rows : rows.reverse()).slice(0, count)
          })
        }
        const out = await fn(d, !saved)
        delete d.load
        delete d.hasTasks
        delete d.countUnread
        delete d.countCalls
        delete d.hasLeadAction
        for (const row of [...d.states, ...d.seats]) delete row._oldAgent
        const added = d.messages.slice(saved?.messages.length ?? 0)
        for (const m of added) {
          if (!m.request_id) continue
          for (const other of data.values()) {
            if (other.group.id !== d.group.id &&
                other.messages.some(x => x.from_id === m.from_id && x.request_id === m.request_id)) {
              throw conflict('groups.conflict.requestId')
            }
          }
        }
        await ledger?.write(null, d.group.id, () => eventsBetween(saved ?? { messages: [], states: [] }, d, laneThreadIdOf))
        data.set(d.group.id, structuredClone(d))
        for (const m of added) {
          if (m.kind !== 'task') continue
          if (!jobsBySender.has(m.from_id)) jobsBySender.set(m.from_id, [])
          jobsBySender.get(m.from_id).push({groupId: m.group_id, seq: m.seq})
        }
        for (const { taskId, run } of committed) {
          if (taskId) pendingCaptures.set(taskId, run)
        }
        return out
      })
      for (const { run } of committed) await run()
      return result
    },
    async readGroup(id, fn) {
      const saved = data.get(id)
      if (!saved) throw missing()
      // Writes replace the saved snapshot, so a search can use it outside the serial queue.
      const d = { ...saved, load: async () => {} }
      d.sidebarRows = ({ kind, needle, uid, before, limit, count }) => {
        const mentions = kind === 'mine' ? new Set(d.notices.filter(n => n.kind === 'mention' && n.user_id === uid).map(n => n.message_id)) : null
        const statesWithFiles = kind === 'file' ? new Set(d.states.filter(s => parseAttachments(s.attachments_json).length).map(s => s.message_id)) : null
        const rows = d.messages.filter(m => {
          if (!searchableGroupMessage(m) || (before != null && m.seq >= before)) return false
          if (kind === 'file') {
            return parseAttachments(m.attachments_json).length > 0 || /https?:\/\//i.test(m.body) || statesWithFiles.has(m.id)
          }
          if (!containsGroupText(m.body, needle) && !sentByName(m, needle)) return false
          if (kind === 'task') return m.kind === 'task'
          if (kind !== 'mine') return true
          return namesPerson(m, uid) || (mentions.has(m.id) && keepsPersonalNotice(m, uid))
        })
        return count ? rows.length : rows.reverse().slice(0, limit)
      }
      d.resourceSnapshots = () => taskResourceSnapshots(d.states, d.messages)
      return fn(d)
    },
    async goalRevision(id) {
      const g = data.get(id)?.group
      return g && !g.dissolved_at ? Number(g.rev) : -1
    },
    async runningGoals() { return [...data.values()].filter(d => !d.group.dissolved_at && d.goals.some(g => g.state === 'running')).map(d => d.group.id) },
    // One goal and its seats as they are kept, read outside any transaction: nothing is locked and nothing changes.
    async goalSnapshot(id, goalId) {
      const d = data.get(id)
      // A missed duty-close callback can be reconciled even after the owner dissolves the group.
      const goal = d?.goals.find(g => g.id === goalId && (!d.group.dissolved_at || g.state !== 'running'))
      return goal ? structuredClone({ goal, seats: d.seats.filter(s => s.goal_id === goalId) }) : null
    },
    async goalRefs(uid) {
      return [...data.values()].filter(d => !d.group.dissolved_at && d.goals.some(g => g.state === 'running' &&
        (g.lead_user_id === uid || d.seats.some(s => s.goal_id === g.id && s.user_id === uid && s.state !== 'left')))
      ).map(d => d.group.id)
    },
    async visible(uid, projects, ids) {
      return visible(uid, projects, ids).map(d => d.group.id)
    },
    async jobRefs(uid, { prefix = '', open = false, limit, projects, includeAssignee = false }) {
      const matches = []
      const refs = includeAssignee ? visible(uid, projects ?? []).flatMap(d => d.messages
        .filter(m => m.kind === 'task' && (m.from_id === uid || d.states.some(s => s.message_id === m.id && s.user_id === uid)))
        .map(m => ({ groupId: d.group.id, seq: m.seq }))) : jobsBySender.get(uid) ?? []
      for (const ref of refs) {
        const d = data.get(ref.groupId)
        const m = d.messages[ref.seq - 1]
        if (d.group.dissolved_at || m.recalled_at || !m.id.startsWith(prefix)) continue
        if (projects && !visible(uid, projects, [ref.groupId]).length) continue
        if (open && !d.states.some(s => s.message_id === m.id && active(s.state))) continue
        matches.push(m)
      }
      // There is no global message clock. Within a group, seq is the write order; group_id then seq gives the
      // same deterministic definition for the rare cross-group same-millisecond tie as the MySQL query below.
      return matches.sort((a,b) => b.created_at - a.created_at || a.group_id.localeCompare(b.group_id) || b.seq - a.seq).slice(0, limit)
        .map(({id, group_id}) => ({id, group_id}))
    },
    async resourceCounts(groupIds) {
      return new Map(groupIds.map(id => {
        const { group, messages, states } = data.get(id)
        const cached = resourceCountCache.get(id)
        if (cached?.rev === group.rev) return [id, cached.count]
        const count = sumGroupResources(messages, taskResourceSnapshots(states, messages))
        resourceCountCache.set(id, { rev: group.rev, count })
        return [id, count]
      }))
    },
    async summaries(uid, projects, all, meName = '', locale = DEFAULT_LOCALE, { includeReplies = true } = {}) {
      const nowMs = Date.now()
      return visible(uid, projects).filter(d => all || !d.group.settled_at && !d.group.archived_at).map(d => {
        const stats = activity(d, uid, unreadCount(d, uid, prefOf(d, uid)?.last_read_seq ?? 0),
          d.messages.filter(m => callUnseen(m, uid)).length, locale, meName)
        const last = lastShown(d)
        return {
          ...d.group,
          ...stats,
          replyForMe: includeReplies ? replyForMe(replyAsks(d.messages, uid, nowMs - REPLY_WINDOW), d.messages, uid, nowMs,
            [...(lineAcks.get(d.group.id)?.values() ?? [])].filter(r => r.item_id === LINE_CLOSED_ITEM),
            mergeLaneDismissalRows([...(laneDismissals.get(d.group.id)?.values() ?? [])].filter(r => r.scope === '*' || r.scope === uid))) : 0,
          // The last line when it is kept as an event (Dazi's records, a pat, …): the list says it in the reader's words.
          lastEvent: last ? marksOf(last).event ?? null : null,
          lastCard: last ? marksOf(last).card ?? null : null,
          role: prefOf(d, uid)?.role,
          members: d.members.filter(m => !m.left_at && m.role !== 'project').length
        }
      }).sort((a, b) => b.lastAt - a.lastAt || a.id.localeCompare(b.id))
    },
    async replyCandidates(uid, { ids, since, reports }) {
      return [...data.values()].filter(d => !d.group.dissolved_at).flatMap(d => {
        const owned = new Set(d.messages.filter(m => m.from_id === uid).map(m => m.id))
        return d.messages.filter(m => m.from_id !== uid && !m.recalled_at && owned.has(m.reply_to_id) &&
          (ids.includes(m.id) || (since && +m.created_at >= +since && (!reports || m.kind === 'report'))))
          .map(m => ({ messageId: m.id, originalId: m.reply_to_id, fromId: m.from_id, groupId: m.group_id, at: m.created_at,
            outcome: m.kind === 'report' ? marksOf(m).reportMeta?.state : null }))
      })
    },
    async inboxGroups(uid, { unread, claim, outcomes }) {
      return [...data.values()].filter(d => !d.group.dissolved_at && (!d.group.project_id || !outOfGroup(d.group, uid)) && (
        d.notices.some(n => n.user_id === uid && !n.read_at && (n.kind === 'outcome') === outcomes) ||
        !unread && !claim && !outcomes && d.states.some(s => s.user_id === uid && active(s.state))
      )).map(d => d.group.id)
    },
    async stamp(uid, projects) {
      const rows = visible(uid, projects).filter(d => !d.group.archived_at).map(d => {
        if (d.group.settled_at) return [d.group.id]
        const pref = prefOf(d, uid)
        return [d.group.id, Number(d.group.rev), Number(pref?.last_read_seq ?? 0), Number(pref?.muted ?? 0)]
      })
      const notices = [...data.values()].flatMap(d => d.notices.filter(n => !d.group.dissolved_at && (!d.group.project_id || !outOfGroup(d.group, uid)) && n.user_id === uid && !n.read_at))
      const latest = notices.reduce((last, n) => Math.max(last, +new Date(n.created_at)), 0)
      return groupStamp(rows, notices.length, latest)
    },
    async projectVersions(projects) {
      return [...data.values()].map(d => d.group).filter(g => !g.dissolved_at && projects.includes(g.project_id))
        .map(({ id, project_id, roster_hash, meta_json }) => ({ id, project_id, roster_hash, meta_json }))
    },
    async shareRetryDue(nowIso, limit) {
      return [...data.values()].filter(d => !d.group.dissolved_at)
        .map(({ group }) => ({ id: group.id, nextAt: metaOf(group).shareRetry?.nextAt }))
        .filter(row => row.nextAt && row.nextAt <= nowIso)
        .sort((a, b) => a.nextAt.localeCompare(b.nextAt) || a.id.localeCompare(b.id))
        .slice(0, limit).map(row => row.id)
    },
    async renameProjectGroups(projectId, fromNames, toName) {
      if (!projectId || !fromNames.length || !toName) return 0
      return serial(async () => {
        const wanted = new Set(fromNames)
        let count = 0
        for (const d of data.values()) {
          if (d.group.dissolved_at || d.group.archived_at || d.group.project_id !== projectId || !wanted.has(d.group.name)) continue
          d.group.name = toName
          d.group.rev = Number(d.group.rev) + 1
          count += 1
        }
        return count
      })
    },
    async origin(uid, request) {
      return [...data.values()].find(d => d.group.created_by === uid && d.group.origin_request_id === request)
        ?.group.id
    },
    async locate(mid) {
      return [...data.values()].find(d => d.messages.some(m => m.id === mid))?.group.id
    },
    async locateByPrefix(uid, prefix, groupId = null) {
      const hits = []
      for (const d of data.values()) {
        if (groupId && d.group.id !== groupId) continue
        if (!d.members.some(mem => mem.user_id === uid && !mem.left_at)) continue
        for (const m of d.messages) {
          if (m.id.startsWith(prefix)) {
            hits.push({ groupId: d.group.id, messageId: m.id })
            if (hits.length > 1) return hits
          }
        }
      }
      return hits
    },
    async findByRequest(fromId, requestId) {
      for (const d of data.values()) {
        if (d.group.dissolved_at) continue
        const m = d.messages.find(x => x.from_id === fromId && x.request_id === requestId)
        if (m) return { groupId: d.group.id, groupName: d.group.name, message: m }
      }
      return null
    },
    async saidBeforeDissolved(from, request) {
      for (const d of data.values()) {
        const m = d.group.dissolved_at && d.messages.find(x => x.from_id === from && x.request_id === request)
        if (m) return { id: m.id, groupId: d.group.id, mentions: m.mentions_json ?? [] }
      }
      return null
    },
    async remember(uid, id) {
      if (uploads.has(id) && uploads.get(id) !== uid) throw conflict('groups.conflict.fileOwner')
      uploads.set(id, uid)
    },
    async owns(uid, id) {
      return uploads.get(id) === uid
    },
    async searchMessages(groupIds, q, limit = 25, { senderIds = null } = {}) {
      const needle = String(q ?? '').trim().toLowerCase()
      if (!groupIds.length || !needle) return []
      const senderSet = Array.isArray(senderIds) ? new Set(senderIds) : null
      const hits = []
      const hasAttachmentHit = items => (Array.isArray(items) ? items : []).some(a => `${a?.fileName ?? ''}\n${a?.title ?? ''}`.toLowerCase().includes(needle))
      const hasSenderHit = m => {
        if (senderSet) {
          return senderSet.has(m.from_id) || (/^(?:app|bot):/.test(String(m.from_id ?? '')) && String(m.from_name ?? '').toLowerCase().includes(needle))
        }
        return String(m.from_name ?? '').toLowerCase().includes(needle)
      }
      for (const id of groupIds) {
        const d = data.get(id)
        if (!d || d.group.dissolved_at) continue
        for (const m of d.messages) {
          if (m.recalled_at || presenceEvent(m)) continue
          if (String(m.body ?? '').toLowerCase().includes(needle) || hasAttachmentHit(m.attachments_json) || hasSenderHit(m)) {
            hits.push({
              id: m.id, group_id: m.group_id, seq: m.seq, from_id: m.from_id, from_name: m.from_name,
              from_agent: m.from_agent ?? null, kind: m.kind, body: m.body,
              attachments_json: Array.isArray(m.attachments_json) ? m.attachments_json : [],
              created_at: m.created_at, marks_json: marksOf(m),
            })
          }
        }
      }
      return hits
        .sort((a, b) => {
          const aMain = sideLane(a) ? 0 : 1, bMain = sideLane(b) ? 0 : 1
          if (aMain !== bMain) return bMain - aMain
          return (+new Date(b.created_at) - +new Date(a.created_at)) || Number(b.seq) - Number(a.seq)
        })
        .slice(0, limit)
    },
    async faces(ids) {
      return new Map(ids.filter(id => !data.get(id)?.group.dissolved_at).map(id => [id, (data.get(id)?.members ?? []).filter(m => !m.left_at && m.role !== 'project')
        .map(m => ({ id: m.user_id, name: m.user_name }))]))
    },
    async listGroupTasks(groupId, { status = 'settled', beforeSeq = null, limit = 20 } = {}) {
      const d = data.get(groupId)
      if (!d || d.group.dissolved_at) return { tasks: [], states: [], replyCounts: new Map(), lastAtByTask: new Map(), hasMore: false, nextBeforeSeq: null }
      const capped = Math.max(1, Math.min(50, Math.floor(Number(limit)) || 20))
      const activeTaskIds = new Set(d.states.filter(s => active(s.state)).map(s => s.message_id))
      const byId = new Map(d.messages.map(m => [m.id, m]))
      const candidates = d.messages
        .filter(m => !m.recalled_at && m.kind === 'task' && (beforeSeq == null || Number(m.seq) < beforeSeq))
        .filter(m => {
          if (status === 'all') return true
          const marks = marksOf(m)
          const isSettled = Boolean(marks.settled) || !activeTaskIds.has(m.id)
          return status === 'settled' ? isSettled : !isSettled
        })
        .sort((a, b) => Number(b.seq) - Number(a.seq))
      const hasMore = candidates.length > capped
      const slice = candidates.slice(0, capped)
      const taskIdSet = new Set(slice.map(m => m.id))
      const states = d.states.filter(s => taskIdSet.has(s.message_id))
      const replyCounts = new Map()
      const lastAtByTask = new Map()
      for (const m of slice) {
        const marks = marksOf(m)
        const baseTs = Math.max(+new Date(m.created_at) || 0, +new Date(marks.settled?.at) || 0)
        lastAtByTask.set(m.id, baseTs)
        replyCounts.set(m.id, 0)
      }
      for (const s of states) {
        const prev = lastAtByTask.get(s.message_id) || 0
        const ts = +new Date(s.updated_at) || 0
        if (ts > prev) lastAtByTask.set(s.message_id, ts)
      }
      // 按与 getTaskThreadMessages 一致的归属规则分别统计当前页每条任务的回复数与最后动态时间
      for (const task of slice) {
        const taskId = task.id
        const targetThread = `task:${taskId}`
        const picked = new Set([taskId])
        for (const m of d.messages) {
          if (presenceEvent(m)) continue
          if (laneThreadIdOf(m, byId) === targetThread || m.reply_to_id === taskId) picked.add(m.id)
        }
        let added = true
        while (added) {
          added = false
          for (const m of d.messages) {
            if (presenceEvent(m) || picked.has(m.id)) continue
            if (m.reply_to_id && picked.has(m.reply_to_id)) { picked.add(m.id); added = true }
          }
        }
        let cnt = 0
        let maxTs = lastAtByTask.get(taskId) || 0
        for (const m of d.messages) {
          if (!picked.has(m.id) || m.id === taskId || m.recalled_at || presenceEvent(m)) continue
          cnt++
          const ts = +new Date(m.created_at) || 0
          if (ts > maxTs) maxTs = ts
        }
        replyCounts.set(taskId, cnt)
        lastAtByTask.set(taskId, maxTs)
      }
      return {
        tasks: slice.map(m => structuredClone(m)),
        states: states.map(s => structuredClone(s)),
        replyCounts,
        lastAtByTask,
        hasMore,
        nextBeforeSeq: hasMore && slice.length ? Number(slice[slice.length - 1].seq) : null,
      }
    },
    async getTaskThreadMessages(groupId, taskId, { beforeSeq = null, limit = 100 } = {}) {
      const d = data.get(groupId)
      if (!d || d.group.dissolved_at) return null
      const root = d.messages.find(m => m.id === taskId && !m.recalled_at)
      if (!root) return null
      const capped = Math.max(1, Math.min(200, Math.floor(Number(limit)) || 100))
      const byId = new Map(d.messages.map(m => [m.id, m]))
      const targetThread = `task:${taskId}`
      // 先找所有直接归属 task:taskId 的消息，再通过 reply_to_id 向下收齐所有后代（允许穿过已撤回节点，返回时再排除已撤回）
      const picked = new Set([taskId])
      for (const m of d.messages) {
        if (presenceEvent(m)) continue
        if (laneThreadIdOf(m, byId) === targetThread || m.reply_to_id === taskId) picked.add(m.id)
      }
      let added = true
      while (added) {
        added = false
        for (const m of d.messages) {
          if (presenceEvent(m) || picked.has(m.id)) continue
          if (m.reply_to_id && picked.has(m.reply_to_id)) { picked.add(m.id); added = true }
        }
      }
      const replies = d.messages
        .filter(m => picked.has(m.id) && m.id !== taskId && !m.recalled_at && !presenceEvent(m) && (beforeSeq == null || Number(m.seq) < beforeSeq))
        .sort((a, b) => Number(a.seq) - Number(b.seq))
      const hasMore = replies.length > capped
      const pageReplies = hasMore ? replies.slice(-capped) : replies
      const nextBeforeSeq = hasMore && pageReplies.length ? Number(pageReplies[0].seq) : null
      const slice = beforeSeq == null ? [root, ...pageReplies] : pageReplies
      const msgIds = new Set([taskId, ...slice.map(m => m.id)])
      const states = d.states.filter(s => msgIds.has(s.message_id))
      return {
        root: structuredClone(root),
        messages: slice.map(m => structuredClone(m)),
        states: states.map(s => structuredClone(s)),
        hasMore,
        nextBeforeSeq,
      }
    },
    async searchGroupMessages(groupId, { q = '', type = 'all', beforeSeq = null, limit = 20 } = {}) {
      const d = data.get(groupId)
      if (!d || d.group.dissolved_at) return { items: [], hasMore: false, nextBeforeSeq: null }
      const needle = String(q ?? '').trim().toLowerCase()
      if (!needle && type !== 'file' && type !== 'image') return { items: [], hasMore: false, nextBeforeSeq: null }
      const capped = Math.max(1, Math.min(50, Math.floor(Number(limit)) || 20))
      const matched = []
      const desc = [...d.messages].sort((a, b) => Number(b.seq) - Number(a.seq))
      for (const m of desc) {
        if (beforeSeq != null && Number(m.seq) >= beforeSeq) continue
        const res = matchGroupSearchMessage(m, { needle, type })
        if (!res.matched) continue
        matched.push({ message: structuredClone(m), matchedAttachments: structuredClone(res.matchedAttachments) })
        if (matched.length > capped) break
      }
      const hasMore = matched.length > capped
      const items = hasMore ? matched.slice(0, capped) : matched
      return {
        items,
        hasMore,
        nextBeforeSeq: hasMore && items.length ? Number(items[items.length - 1].message.seq) : null,
      }
    },
    async setPicture(id, picture) {
      if (picture) pictures.set(id, picture)
      else pictures.delete(id)
    },
    async putDeliveryEval(gid, messageId, userId, record) {
      let bag = deliveryEvals.get(gid)
      const key = `${messageId}\0${userId}`
      if (!record) {
        bag?.delete(key)
        return
      }
      if (!bag) deliveryEvals.set(gid, bag = new Map())
      bag.set(key, {
        group_id: gid, message_id: messageId, user_id: userId,
        user_name: String(record.userName || ''), agent: String(record.agent || ''),
        started_at: Number(record.startedAt) || 0, updated_at: now(),
      })
    },
    async pruneDeliveryEvals(gid, beforeMs) {
      const bag = deliveryEvals.get(gid)
      if (!bag) return
      for (const [key, row] of bag) if (row.started_at < beforeMs) bag.delete(key)
    },
    async listDeliveryEvals(gid, sinceMs) {
      const bag = deliveryEvals.get(gid)
      if (!bag) return []
      return [...bag.values()].filter(row => row.started_at >= sinceMs)
        .sort((x, y) => x.started_at - y.started_at || (x.user_id < y.user_id ? -1 : x.user_id > y.user_id ? 1 : 0)).map(row => ({ ...row }))
    },
    async putLineAck(gid, threadId, lineKey, itemId, record) {
      if (itemId === LINE_CLOSED_ITEM) await ledger?.write(null, gid, () => lineEvents(threadId, lineKey, record))
      let bag = lineAcks.get(gid)
      const key = `${threadId}\0${lineKey}\0${itemId}`
      if (!record) { bag?.delete(key); return }
      if (!bag) lineAcks.set(gid, bag = new Map())
      bag.set(key, {
        group_id: gid, thread_id: threadId, line_key: lineKey, item_id: itemId, user_id: String(record.userId || ''),
        through_seq: Number(record.throughSeq) || 0, acked_at: Number(record.ackedAt) || 0, updated_at: now(),
      })
    },
    async listLineAcks(gid) {
      return [...(lineAcks.get(gid)?.values() ?? [])].map(row => ({ ...row }))
    },
    async laneViews(gid, uid) {
      return structuredClone(laneViews.get(JSON.stringify([gid, uid])) || { seen: {}, middle: {} })
    },
    async putLaneViews(gid, uid, views) {
      laneViews.set(JSON.stringify([gid, uid]), structuredClone(views))
    },
    async wakeLane(gid, tid, users, seq) {
      for (const uid of users) {
        const r = laneDismissals.get(gid)?.get(`${tid}\0${uid}`)
        if (r && r.through_seq < seq) Object.assign(r, { through_seq: 0, through_at: 0 })
      }
    },
    async listLaneDismissals(gid, uid) {
      const bag = laneDismissals.get(gid)
      if (!bag) return {}
      const rows = []
      for (const r of bag.values()) {
        if (r.scope === '*' || r.scope === uid) rows.push(r)
      }
      return mergeLaneDismissalRows(rows)
    },
    async getLaneDismissalsForThread(gid, threadId, uid) {
      const bag = laneDismissals.get(gid)
      if (!bag) return { star: null, own: null }
      const star = bag.get(`${threadId}\0*`) ?? null
      const own = bag.get(`${threadId}\0${uid}`) ?? null
      return { star: star ? { ...star } : null, own: own ? { ...own } : null }
    },
    async putLaneDismissal(gid, scope, threadId, record) {
      await ledger?.write(null, gid, () => dismissEvents(threadId, scope, record))
      let bag = laneDismissals.get(gid)
      if (!bag) {
        if (!record) return
        bag = new Map()
        laneDismissals.set(gid, bag)
      }
      const key = `${threadId}\0${scope}`
      if (!record) {
        bag.delete(key)
        return
      }
      bag.set(key, {
        group_id: gid,
        thread_id: threadId,
        scope,
        through_seq: Number(record.throughSeq) || 0,
        through_at: Number(record.throughAt) || 0,
        by_id: String(record.byId || ''),
        op_id: String(record.opId || ''),
        undo_until: Number(record.undoUntil) || 0,
        updated_at: now(),
      })
    },
    async deleteLaneDismissalIfMatch(gid, scope, threadId, { byId, opId = '', nowMs = Date.now() }) {
      if (!opId) return false
      const bag = laneDismissals.get(gid)
      if (!bag) return false
      const key = `${threadId}\0${scope}`
      const row = bag.get(key)
      if (!row) return false
      if (row.by_id !== byId) return false
      if (Number(row.undo_until || 0) < nowMs) return false
      if (row.op_id !== opId) return false
      bag.delete(key)
      await ledger?.write(null, gid, () => dismissEvents(threadId, scope, null, byId))
      return true
    },
    async picture(id) {
      return pictures.get(id)
    },
    // 一个人在各群里点了「我来跟」还没放手、没做完的线（一人一线只留一行）。
    async listClaimsOf(userId) {
      const item = `@claimed:${userId}`
      return [...lineAcks.values()].flatMap(bag => [...bag.values()]).filter(row => row.item_id === item).map(row => ({ ...row }))
    },
  }
}

// 「在等什么」在内存里挂在指派记录上（wait_what、wait_ref，不是指派表的列），读库时从 kb_group_task_waits 接上。
const WAIT_COLUMNS = 'w.what AS wait_what, w.ref AS wait_ref'
const waitOfState = s => s.wait_what ? { what: s.wait_what, ...(s.wait_ref ? { ref: s.wait_ref } : {}) } : null
// 写回：哪份指派的「在等」变了，就改 kb_group_task_waits 那一行；没了就删。指派换了 Agent（占位换成接受邀请的那个）时旧主键那行也删。
async function syncWaits(c, before, after) {
  const key = (r, agent = r.agent) => JSON.stringify([r.message_id, r.user_id, agent || ''])
  const old = new Map(before.map(r => [key(r), r]))
  for (const row of after) {
    const moved = row._oldAgent !== undefined && (row._oldAgent || '') !== (row.agent || '')
    const prev = old.get(moved ? key(row, row._oldAgent) : key(row))
    const was = prev ? waitOfState(prev) : null, now_ = waitOfState(row)
    if (!moved && JSON.stringify(was) === JSON.stringify(now_)) continue
    if (was && (moved || !now_)) {
      await c.execute('DELETE FROM kb_group_task_waits WHERE message_id=? AND user_id=? AND agent=?', [prev.message_id, prev.user_id, prev.agent || ''])
    }
    if (now_) {
      await c.execute(`INSERT INTO kb_group_task_waits (message_id,user_id,agent,group_id,what,ref,updated_at) VALUES (?,?,?,?,?,?,?)
        ON DUPLICATE KEY UPDATE group_id=VALUES(group_id), what=VALUES(what), ref=VALUES(ref), updated_at=VALUES(updated_at)`,
      [row.message_id, row.user_id, row.agent || '', row.group_id, now_.what, now_.ref ?? null, now()])
    }
  }
}
// Preserve one mutable object per key. A later query must not overwrite uncommitted edits.
async function loadTransaction(c, d, previous) {
  const gid = d.group.id
  const query = async (sql, args = []) => (await c.query(sql, [gid, ...args]))[0]

  function merge(key, rows) {
    const pk = defs[key][1].split(' ')
    const identity = row => JSON.stringify(pk.map(k => row[k]))
    const known = new Map(d[key].map(row => [identity(row), row]))
    return rows.map(row => {
      const id = identity(row)
      if (known.has(id)) return known.get(id)
      known.set(id, row)
      previous?.[key].push(structuredClone(row))
      d[key].push(row)
      return row
    })
  }
  async function messages(rows) {
    const known = new Set(d.messages.map(m => m.id))
    const added = rows.filter(m => !known.has(m.id))
    const result = merge('messages', rows)
    if (added.length) {
      const seqs = new Map(added.map(m => [m.id, m.seq]))
      const states = await query(`SELECT s.*, ${WAIT_COLUMNS} FROM kb_group_task_states s LEFT JOIN kb_group_task_waits w ON w.message_id=s.message_id AND w.user_id=s.user_id AND w.agent=s.agent WHERE s.group_id=? AND s.message_id IN (?)`, [
        [...seqs.keys()]
      ])
      merge('states', states.map(s => ({ ...s, message_seq: seqs.get(s.message_id) })))
      const parents = added.filter(m => m.kind === 'report').map(m => m.reply_to_id)
      await byIds(parents)
    }
    return result
  }
  async function byIds(ids = []) {
    const known = new Set(d.messages.map(m => m.id))
    const missing = [...new Set(ids)].filter(id => id && !known.has(id))
    if (missing.length) await messages(await query(
      'SELECT * FROM kb_group_messages WHERE group_id=? AND id IN (?)', [missing]))
  }
  const loadedUnread = new Set()
  async function notices(where, args) {
    const rows = await query(`SELECT n.*, m.seq AS message_seq FROM kb_group_notices n
      JOIN kb_group_messages m ON m.id=n.message_id WHERE n.group_id=? AND ${where}`, args)
    merge('notices', rows)
    await byIds(rows.map(n => n.message_id))
  }

  d.load = async what => {
    if (what.runningGoals) {
      merge('goals', await query("SELECT * FROM kb_group_goals WHERE group_id=? AND state='running'"))
      return
    }
    if (what.goal) {
      const rows = await query('SELECT * FROM kb_group_goals WHERE group_id=? ORDER BY created_at DESC,id DESC LIMIT 1')
      merge('goals', rows)
      if (rows.length) merge('seats', (await c.execute('SELECT * FROM kb_group_goal_seats WHERE goal_id=?', [rows[0].id]))[0])
      const states = await query(`SELECT s.*, m.seq AS message_seq, ${WAIT_COLUMNS} FROM kb_group_task_states s JOIN kb_group_messages m ON m.id=s.message_id
        LEFT JOIN kb_group_task_waits w ON w.message_id=s.message_id AND w.user_id=s.user_id AND w.agent=s.agent WHERE s.group_id=? AND s.state IN ('unread','read','working')`)
      merge('states', states)
      await byIds(states.map(state => state.message_id))
      if (what.goalRequest) merge('goals', await query('SELECT * FROM kb_group_goals WHERE group_id=? AND request_id=?', [what.goalRequest]))
    }
    if (what.after !== undefined) {
      const rows = await query('SELECT * FROM kb_group_messages WHERE group_id=? AND seq>? ORDER BY seq LIMIT 100', [what.after])
      const result = await messages(rows)
      await byIds(rows.map(m => m.reply_to_id))
      return result
    }
    if (what.goalActivity) {
      const since = what.goalActivity.since
      const columns = what.goalActivity.countOnly
        ? 'seq,from_id,from_agent,kind,created_at,marks_json'
        : `id,group_id,seq,from_id,from_name,from_agent,kind,body,reply_to_id,
        mentions_json,attachments_json,request_id,created_at,recalled_at,marks_json`
      const rows = await query(`SELECT ${columns}
        FROM kb_group_messages FORCE INDEX (idx_kb_group_messages_goal_activity) WHERE group_id=? AND created_at>=?
        AND from_agent IS NOT NULL AND kind IN ('message','task')`, [new Date(since)])
      return what.goalActivity.countOnly ? rows : messages(rows)
    }
    if (what.recentSettledTasks) {
      const { since, extraTaskIds = [] } = what.recentSettledTasks
      const recentRows = await query(
        `SELECT DISTINCT message_id FROM kb_group_task_states
         WHERE group_id=? AND state IN ('done','declined','cancelled') AND updated_at>=?`,
        [new Date(since)]
      )
      const taskIds = [...new Set([...recentRows.map(r => r.message_id), ...extraTaskIds].filter(Boolean))]
      if (taskIds.length) {
        await byIds(taskIds)
        const threadKeys = taskIds.map(tid => `task:${tid}`)
        const sideRows = await query(
          `SELECT m.* FROM kb_group_messages m
           JOIN (
             SELECT MAX(seq) AS max_seq
             FROM kb_group_messages
             WHERE group_id=? AND recalled_at IS NULL AND (
               JSON_UNQUOTE(JSON_EXTRACT(marks_json,'$.thread')) IN (?)
               OR JSON_UNQUOTE(JSON_EXTRACT(marks_json,'$.discussionTask')) IN (?)
             )
             GROUP BY COALESCE(
               NULLIF(JSON_UNQUOTE(JSON_EXTRACT(marks_json,'$.thread')), ''),
               CONCAT('task:', JSON_UNQUOTE(JSON_EXTRACT(marks_json,'$.discussionTask')))
             )
           ) latest ON m.group_id=? AND m.seq=latest.max_seq`,
          [threadKeys, taskIds, gid]
        )
        await messages(sideRows)
      }
    }
    if (what.laneNodes) {
      return messages(await query(`SELECT x.* FROM kb_group_messages x WHERE x.group_id=? AND x.recalled_at IS NULL
        AND ${laneNodeSql('x.')}<>'process'`))
    }
    if (what.laneThread) {
      const { threadId, rootId } = what.laneThread
      const rows = await query(
        `SELECT * FROM kb_group_messages WHERE group_id=? AND (
           id=?
           OR JSON_UNQUOTE(JSON_EXTRACT(marks_json,'$.thread'))=?
           OR JSON_UNQUOTE(JSON_EXTRACT(marks_json,'$.discussionTask'))=?
           OR reply_to_id=?
         )`,
        [rootId, threadId, rootId, rootId]
      )
      const collected = new Map(rows.map(r => [r.id, r]))
      let frontier = rows
        .filter(r => r.id !== rootId && !(r.kind === 'task' && !threadId.startsWith('task:')))
        .map(r => r.id)
      for (let depth = 0; depth < 10 && frontier.length; depth++) {
        const children = await query(
          'SELECT * FROM kb_group_messages WHERE group_id=? AND reply_to_id IN (?)',
          [frontier]
        )
        const nextFrontier = []
        for (const r of children) {
          if (collected.has(r.id)) continue
          collected.set(r.id, r)
          if (!(r.kind === 'task' && !threadId.startsWith('task:'))) nextFrontier.push(r.id)
        }
        frontier = nextFrontier
      }
      await messages([...collected.values()])
    }
    await byIds(what.ids)
    if (what.calls) await messages(await query(`SELECT * FROM kb_group_messages WHERE group_id=? AND from_id=? AND ${callSql()}`, [what.calls]))
    if (what.request) {
      await messages(await query('SELECT * FROM kb_group_messages WHERE group_id=? AND from_id=? AND request_id=?',
        [what.request.from, what.request.id]))
    }
    if (what.noticesOf) await notices('n.message_id=?', [what.noticesOf])
    if (what.allNotices) {
      await notices('n.read_at IS NULL', [])
    } else if (what.noticesFor && !loadedUnread.has(what.noticesFor)) {
      await notices('n.user_id=? AND n.read_at IS NULL', [what.noticesFor])
      loadedUnread.add(what.noticesFor)
    }
    if (what.fileId || what.attachments) {
      const fileId = !what.attachments && what.fileId
      const predicate = fileId ? "JSON_CONTAINS(attachments_json,JSON_OBJECT('fileId',?))" :
        'JSON_LENGTH(attachments_json)>0'
      const args = fileId ? [fileId, gid, fileId] : [gid]
      const refs = await query(`SELECT id FROM kb_group_messages WHERE group_id=? AND recalled_at IS NULL AND ${predicate}
        UNION SELECT message_id AS id FROM kb_group_task_states WHERE group_id=? AND ${predicate}`, args)
      await byIds(refs.map(r => r.id))
    }
    if (what.page) {
      const result = await groupMessagePage(what.page, (op, seq, asc, count) => query(
        `SELECT * FROM kb_group_messages WHERE group_id=? ${op ? `AND seq${op}?` : ''}
         ${what.page.tasksOnly ? "AND kind='task'" : ''} ORDER BY seq ${asc ? 'ASC' : 'DESC'} LIMIT ?`,
        [...(op ? [seq] : []), count]))
      return { ...result, page: await messages(result.page) }
    }
  }
  d.sidebarRows = async ({ kind, needle, uid, before, limit, count }) => {
    const conditions = ['m.group_id=?', 'm.recalled_at IS NULL', notPresenceSql('m.')]
    const args = []
    if (before != null) {
      conditions.push('m.seq < ?')
      args.push(before)
    }
    if (kind === 'file') {
      conditions.push(groupResourceSql)
    } else {
      if (needle) {
        // Literal substring, including % and _. Binary comparison after folding matches the memory store.
        // 发送人（sentByName）和正文写在同一个条件里：一条消息只出一次，扫的还是这个群的这一段，不多一次查询。
        const holds = column => `LOCATE(CAST(? AS BINARY), CAST(LOWER(${column}) AS BINARY)) > 0`
        conditions.push(`((m.from_id<>'${SYSTEM.id}' AND ${holds('m.from_name')}) OR ${holds('m.body')})`)
        args.push(needle, needle)
      }
      if (kind === 'task') conditions.push("m.kind='task'")
      if (kind === 'mine') {
        const broadcast = "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(m.marks_json,'$.all'))='true', FALSE)"
        const named = operator => `EXISTS (
          SELECT 1 FROM JSON_TABLE(m.mentions_json, '$[*]' COLUMNS (
            pos FOR ORDINALITY, person_id VARCHAR(128) PATH '$.id'
          )) p WHERE BINARY p.person_id=BINARY ? AND COALESCE(
            JSON_LENGTH(JSON_EXTRACT(m.mentions_json, CONCAT('$[', p.pos-1, '].agents'))), 0) ${operator} 0)`
        conditions.push(`((CASE WHEN ${broadcast}
          THEN JSON_CONTAINS(JSON_EXTRACT(m.marks_json,'$.directMentions'), JSON_QUOTE(?))
          ELSE ${named('=')} END) OR (EXISTS (
            SELECT 1 FROM kb_group_notices n WHERE n.user_id=? AND n.message_id=m.id
            AND n.kind='mention' AND n.group_id=m.group_id) AND (
              JSON_CONTAINS_PATH(m.marks_json, 'one', CONCAT('$.handoffs.', JSON_QUOTE(?)))
              OR (NOT ${broadcast} AND NOT ${named('>')}))))`)
        args.push(uid, uid, uid, uid, uid)
      }
    }
    const where = conditions.join(' AND ')
    if (count) {
      const [row] = await query(`SELECT COUNT(*) AS total FROM kb_group_messages m WHERE ${where}`, args)
      return Number(row.total)
    }
    const columns = kind === 'file'
      ? groupResourceColumns.replace('m.body', `CASE WHEN ${groupLinkSql} THEN m.body ELSE '' END AS body`)
      : 'm.id'
    return query(`SELECT ${columns} FROM kb_group_messages m WHERE ${where} ORDER BY m.seq DESC${limit == null ? '' : ' LIMIT ?'}`,
      limit == null ? args : [...args, limit])
  }
  d.resourceSnapshots = async rows => {
    const states = await resourceStates(c, [gid], rows)
    if (!states.length) return new Map()
    const reports = await query(`SELECT ${groupResourceColumns} FROM kb_group_messages m
      WHERE m.group_id=? AND m.kind='report' AND m.reply_to_id IN (?)
      AND m.recalled_at IS NULL AND JSON_LENGTH(m.attachments_json)>0 AND ${notPresenceSql('m.')}`,
    [[...new Set(states.map(s => s.message_id))]])
    return taskResourceSnapshots(states, reports)
  }
  d.countUnread = async (uid, seq) => {
    await d.load({ noticesFor: uid })
    const [row] = await query(`SELECT ${plainUnreadSql('v.gid', 'v.uid', 'v.read_seq')} AS n
      FROM (SELECT ? AS gid, ? AS uid, ? AS read_seq) v`, [uid, seq])
    // This transaction may already have acknowledged a notice which is still unread on disk.
    return Number(row.n) + unreadNodeCount(d, uid)
  }
  // Loaded rather than counted, so a question this transaction has just marked seen is not counted again.
  d.countCalls = async uid => {
    await d.load({ calls: uid })
    return d.messages.filter(m => callUnseen(m, uid)).length
  }
  d.hasLeadAction = async (uid, after, exceptMessageId) => {
    const rows = await query(
      'SELECT marks_json FROM kb_group_messages WHERE group_id=? AND from_id=? AND id<>? AND created_at>?',
      [uid, exceptMessageId, new Date(after)])
    return rows.some(row => {
      const marks = typeof row.marks_json === 'string' ? JSON.parse(row.marks_json) : row.marks_json
      return !marks?.goalEvent
    })
  }
  d.remind = async (uid, meName = '', locale = DEFAULT_LOCALE) => {
    const calls = d.messages.filter(m => callUnseen(m, uid))
    const byId = new Map(d.messages.map(m => [m.id, m]))
    const mentionMessages = personMentionMessages(d, uid, byId)
    const openTaskIds = [...new Set(d.states.filter(s => s.user_id === uid && !s.agent && active(s.state)).map(s => s.message_id))]
    const openTasks = openTaskIds.map(id => byId.get(id)).filter(m => m && !m.recalled_at)
    if (!calls.length && !mentionMessages.length && !openTasks.length) return null
    let branchMessages = []
    let branchStates = []
    if (!calls.length && openTasks.length) {
      const taskIds = openTasks.map(t => t.id)
      const threads = [...new Set(openTasks.flatMap(t => [actualThreadOf(t), `task:${t.id}`, `root:${t.id}`]).filter(Boolean))]
      const dbMsgs = await query(`SELECT id, group_id, seq, from_id, from_name, from_agent, kind, body, reply_to_id, attachments_json, created_at, recalled_at, marks_json
        FROM kb_group_messages
        WHERE group_id=? AND from_id<>? AND ${notPresenceSql()}
          AND (JSON_UNQUOTE(JSON_EXTRACT(marks_json,'$.thread')) IN (?) OR JSON_UNQUOTE(JSON_EXTRACT(marks_json,'$.discussionTask')) IN (?) OR reply_to_id IN (?))`,
      [SYSTEM.id, threads, taskIds, taskIds])
      const mergedMsgs = new Map(dbMsgs.map(m => [m.id, m]))
      for (const m of d.messages) mergedMsgs.set(m.id, m)
      branchMessages = [...mergedMsgs.values()]
      const dbStates = await query(`SELECT s.message_id, s.group_id, s.user_id, s.user_name, s.agent, s.state, s.note, s.attachments_json, s.updated_at,
          m.id AS task_msg_id, m.seq AS task_seq, m.reply_to_id AS task_reply_to_id, m.marks_json AS task_marks_json, m.recalled_at AS task_recalled_at
        FROM kb_group_task_states s JOIN kb_group_messages m ON m.id=s.message_id
        WHERE s.group_id=? AND s.user_id<>? AND s.state<>'cancelled' AND (s.note<>'' OR JSON_LENGTH(s.attachments_json)>0) AND m.recalled_at IS NULL
          AND (m.id IN (?) OR JSON_UNQUOTE(JSON_EXTRACT(m.marks_json,'$.thread')) IN (?) OR JSON_UNQUOTE(JSON_EXTRACT(m.marks_json,'$.discussionTask')) IN (?) OR m.reply_to_id IN (?))`,
      [uid, taskIds, threads, taskIds, taskIds])
      const stateKey = s => JSON.stringify([s.message_id, s.user_id, s.agent || ''])
      const mergedStates = new Map(dbStates.map(r => [stateKey(r), {
        state: r,
        taskMsg: mergedMsgs.get(r.task_msg_id) ?? { id: r.task_msg_id, seq: r.task_seq, reply_to_id: r.task_reply_to_id, marks_json: r.task_marks_json, recalled_at: r.task_recalled_at },
      }]))
      for (const s of d.states) {
        if (s.user_id === uid) continue
        mergedStates.set(stateKey(s), { state: s, taskMsg: mergedMsgs.get(s.message_id) ?? null })
      }
      branchStates = [...mergedStates.values()]
    }
    return computeGroupRemind({ locale, uid, meName, calls, mentionMessages, openTasks, branchMessages, branchStates })
  }

  if (d.group.dissolved_at) return
  merge('members', await query('SELECT * FROM kb_group_members WHERE group_id=?'))
  if (!previous) return
  const latest = await query('SELECT * FROM kb_group_messages WHERE group_id=? AND recalled_at IS NULL ORDER BY seq DESC LIMIT 2')
  // 群列表的最新一条跳过席位状态记录（见 presenceEvent）：最近几条都是状态时，也要带上最新一条真正说的话。
  const rowQuiet = row => quietMessage({ ...row, marks_json: typeof row.marks_json === 'string' ? JSON.parse(row.marks_json) : row.marks_json })
  const shown = latest.length && latest.every(rowQuiet)
    ? await query(`SELECT * FROM kb_group_messages WHERE group_id=? AND recalled_at IS NULL AND ${notQuietSql()} ORDER BY seq DESC LIMIT 1`)
    : []
  await messages([...latest, ...shown])
  const open = await query("SELECT DISTINCT message_id FROM kb_group_task_states WHERE group_id=? AND state IN ('unread','read','working')")
  await byIds(open.map(s => s.message_id))
  const [history] = await query("SELECT EXISTS(SELECT 1 FROM kb_group_messages WHERE group_id=? AND kind='task') AS hasTasks")
  d.hasTasks = Boolean(history.hasTasks)
}

// 等你定的选项：最多 3 个，每个一句话、不重复；超了直接拒并说清，不替 AI 截。
function optionsOf(value) {
  if (value === undefined || value === null) return null
  if (!Array.isArray(value) || value.some(x => typeof x !== 'string')) throw err('groups.lanes.optionList')
  const list = value.map(x => x.replace(SAY_SPACE, ' ').trim())
  if (list.length > OPTIONS_LIMIT) throw err('groups.lanes.optionCount', { max: OPTIONS_LIMIT, count: list.length })
  if (!list.length || list.some(x => !x)) throw err('groups.lanes.optionEmpty')
  const long = list.find(x => [...x].length > OPTION_LIMIT)
  if (long) throw err('groups.lanes.optionLength', { max: OPTION_LIMIT, preview: [...long].slice(0, 10).join('') })
  if (new Set(list).size !== list.length) throw err('groups.lanes.optionDuplicate')
  return list
}
export function createGroupStore(pool, dedicated, { ledger = null } = {}) {
  const resourceCountCache = new Map()
  const resourceVersions = async (connection, ids) => {
    const [rows] = await connection.query('SELECT id,rev FROM kb_groups WHERE id IN (?)', [ids])
    return rows
  }
  async function insert(c, key, row, onDuplicate = '') {
    const [table, , cols] = defs[key]
    const names = cols.split(' ')
    await c.execute(
      `INSERT INTO ${table} (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})${onDuplicate}`,
      names.map(k => k.endsWith('_json') ? JSON.stringify(row[k]) : row[k] ?? null))
  }
  async function sync(c, key, before, after) {
    const [table, pk, cols] = defs[key]
    const keys = pk.split(' ')
    const identity = row => JSON.stringify(keys.map(k => row[k]))
    const old = new Map(before.map(row => [identity(row), row]))
    for (const row of after) {
      // An invited task can be rebound from the placeholder agent to the agent that accepted it.
      // Keep the update on the old primary key so MySQL does not leave the placeholder row behind.
      const previousIdentity = key === 'states' && row._oldAgent !== undefined
        ? JSON.stringify([row.message_id, row.user_id, row._oldAgent])
        : key === 'seats' && row._oldAgent !== undefined
          ? JSON.stringify([row.goal_id, row.user_id, row._oldAgent])
          : identity(row)
      const prev = old.get(previousIdentity)
      if (!prev) {
        const upsert = key === 'notices' ? ` ON DUPLICATE KEY UPDATE
          subject_id=VALUES(subject_id), created_at=VALUES(created_at), announced_at=VALUES(announced_at),
          held_by=VALUES(held_by), held_at=VALUES(held_at), read_at=VALUES(read_at)` : ''
        await insert(c, key, row, upsert)
        continue
      }
      const changes = cols.split(' ').filter(k => JSON.stringify(prev[k]) !== JSON.stringify(row[k]))
      if (!changes.length) continue
      // The group lock orders notice claims with reads and recalls; check the observed hold as well.
      const claim = key === 'notices' && row.held_by && (changes.includes('held_by') || changes.includes('held_at'))
      const where = keys.map(k => k + '=?').join(' AND ') + (claim ? ' AND held_by <=> ? AND read_at IS NULL' : '')
      const values = changes.map(k => k.endsWith('_json') ? JSON.stringify(row[k]) : row[k])
      const [updated] = await c.execute(`UPDATE ${table} SET ${changes.map(k => k + '=?').join(',')} WHERE ${where}`,
        [...values, ...keys.map(k => prev[k]), ...(claim ? [prev.held_by] : [])])
      if (claim && !updated.affectedRows) throw conflict('groups.conflict.noticeClaimed')
    }
  }
  return {
    async transaction(id, initial, fn, connection) {
      const c = connection || (dedicated ? await dedicated() : await pool.getConnection())
      try {
        if (!connection) await c.beginTransaction()
        let created = false
        if (initial) {
          // A unique-key collision locks the existing group even if another instance just created it.
          await insert(c, 'group', initial, ' ON DUPLICATE KEY UPDATE id=kb_groups.id')
          if (initial.project_id || initial.origin_request_id) {
            const [rows] = initial.project_id
              ? await c.execute('SELECT id FROM kb_groups WHERE project_id=? FOR UPDATE', [initial.project_id])
              : await c.execute('SELECT id FROM kb_groups WHERE created_by=? AND origin_request_id=? FOR UPDATE',
                [initial.created_by, initial.origin_request_id])
            id = rows[0].id
          }
          created = id === initial.id
        }
        const [[group]] = await c.query('SELECT * FROM kb_groups WHERE id=? FOR UPDATE', [id])
        if (!group) throw missing()
        const d = empty(group)
        const previous = empty(structuredClone(group))
        await loadTransaction(c, d, previous)
        Object.defineProperty(d, 'connection', { value: c })
        Object.defineProperty(d, 'savedTaskStates', { value: async mid =>
          (await c.execute(`SELECT s.*, ${WAIT_COLUMNS} FROM kb_group_task_states s LEFT JOIN kb_group_task_waits w ON w.message_id=s.message_id AND w.user_id=s.user_id AND w.agent=s.agent WHERE s.group_id=? AND s.message_id=?`, [id, mid]))[0] })
        const afterWrite = []
        Object.defineProperty(d, 'afterWrite', { value: fn => afterWrite.push(fn) })
        const result = await fn(d, created)
        await sync(c, 'group', [previous.group], [d.group])
        for (const key of ['members', 'messages', 'states', 'notices', 'goals', 'seats']) await sync(c, key, previous[key], d[key])
        await syncWaits(c, previous.states, d.states)
        await ledger?.write(c, d.group.id, () => eventsBetween(previous, d, laneThreadIdOf))
        for (const record of afterWrite) await record()
        if (!connection) await c.commit()
        return result
      } catch (e) {
        if (!connection) await c.rollback()
        if (e.code === 'ER_DUP_ENTRY') throw conflict('groups.conflict.requestId')
        throw e
      } finally {
        if (!connection) {
          if (dedicated) await c.end()
          else c.release()
        }
      }
    },
    async readGroup(id, fn) {
      // Its own connection, as a write does: the visibility check inside may itself need the shared pool
      // (project members), and a few searches holding every pooled connection would wait on each other for ever.
      const c = dedicated ? await dedicated() : await pool.getConnection()
      try {
        await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
        await c.query('START TRANSACTION READ ONLY')
        const [[group]] = await c.query('SELECT * FROM kb_groups WHERE id=?', [id])
        if (!group) throw missing()
        const d = empty(group)
        await loadTransaction(c, d)
        Object.defineProperty(d, 'connection', { value: c })
        const result = await fn(d)
        await c.commit()
        return result
      } catch (error) {
        await c.rollback()
        throw error
      } finally {
        if (dedicated) await c.end()
        else c.release()
      }
    },
    async goalRevision(id) {
      const [[row]] = await pool.execute('SELECT rev FROM kb_groups WHERE id=? AND dissolved_at IS NULL', [id])
      return Number(row?.rev ?? -1)
    },
    async runningGoals() {
      const [rows] = await pool.query("SELECT group_id FROM kb_group_goals JOIN kb_groups ON kb_groups.id=group_id WHERE dissolved_at IS NULL AND state='running'")
      return rows.map(r => r.group_id)
    },
    // A non-locking read. A duty action uses the connection it already holds.
    async goalSnapshot(id, goalId, connection = pool) {
      const [[goal]] = await connection.query(`SELECT g.* FROM kb_group_goals g JOIN kb_groups b ON b.id=g.group_id
        WHERE g.id=? AND g.group_id=? AND (b.dissolved_at IS NULL OR g.state<>'running')`, [goalId, id])
      if (!goal) return null
      const [seats] = await connection.query('SELECT * FROM kb_group_goal_seats WHERE goal_id=?', [goalId])
      return { goal, seats }
    },
    async goalRefs(uid) {
      const [rows] = await pool.query(`SELECT DISTINCT g.group_id FROM kb_group_goals g JOIN kb_groups b ON b.id=g.group_id AND b.dissolved_at IS NULL
        LEFT JOIN kb_group_goal_seats s ON s.goal_id=g.id AND s.user_id=? AND s.state<>'left'
        WHERE g.state='running' AND (g.lead_user_id=? OR s.user_id IS NOT NULL)`, [uid, uid])
      return rows.map(r => r.group_id)
    },
    async visible(uid, projects, ids) {
      if (ids && !ids.length) return []
      const [rows] = await pool.query(`SELECT g.id FROM kb_groups g WHERE g.dissolved_at IS NULL AND
        ((kind='topic' AND EXISTS (SELECT 1 FROM kb_group_members m WHERE m.group_id=g.id AND m.user_id=? AND m.left_at IS NULL))
          ${projects.length ? 'OR project_id IN (?)' : ''})
        AND ${IN_PROJECT_GROUP}
        ${ids ? 'AND g.id IN (?)' : ''}`,
        [uid, ...(projects.length ? [projects] : []), uid, uid, ...(ids ? [ids] : [])])
      return rows.map(r => r.id)
    },
    async jobRefs(uid, { prefix, open, limit, projects, includeAssignee = false }) {
      const args = [uid]
      const sender = includeAssignee ? '(m.from_id=? OR EXISTS (SELECT 1 FROM kb_group_task_states s WHERE s.message_id=m.id AND s.user_id=?))' : 'm.from_id=?'
      if (includeAssignee) args.push(uid)
      const conditions = ['g.dissolved_at IS NULL', sender, "m.kind='task'", 'm.recalled_at IS NULL']
      if (prefix) {
        conditions.push('m.id LIKE ?')
        args.push(prefix + '%')
      }
      if (open) {
        conditions.push(`EXISTS (SELECT 1 FROM kb_group_task_states s WHERE s.message_id=m.id
          AND s.state IN ('unread','read','working'))`)
      }
      if (projects) {
        // Apply membership before LIMIT so a departed group cannot displace a visible result.
        conditions.push(`(EXISTS (SELECT 1 FROM kb_group_members p WHERE p.group_id=m.group_id AND p.user_id=?
          AND p.role<>'project' AND p.left_at IS NULL)
          ${projects.length ? `OR (g.project_id IN (?) AND ${IN_PROJECT_GROUP})` : ''})`)
        args.push(uid, ...(projects.length ? [projects, uid, uid] : []))
      }
      const [rows] = await pool.query(`SELECT m.id,m.group_id FROM kb_group_messages m JOIN kb_groups g ON g.id=m.group_id
        WHERE ${conditions.join(' AND ')} ORDER BY m.created_at DESC,m.group_id,m.seq DESC LIMIT ?`, [...args, limit])
      return rows
    },
    async projectVersions(projects) {
      if (!projects.length) return []
      const [rows] = await pool.query('SELECT id, project_id, roster_hash, meta_json FROM kb_groups WHERE dissolved_at IS NULL AND project_id IN (?)', [projects])
      return rows
    },
    async shareRetryDue(nowIso, limit) {
      const [rows] = await pool.query(`SELECT id FROM kb_groups
        WHERE dissolved_at IS NULL AND meta_json->>'$.shareRetry.nextAt' <= ?
        ORDER BY meta_json->>'$.shareRetry.nextAt', id LIMIT ?`, [nowIso, limit])
      return rows.map(row => row.id)
    },
    async renameProjectGroups(projectId, fromNames, toName) {
      if (!projectId || !fromNames.length || !toName) return 0
      const [result] = await pool.query(
        'UPDATE kb_groups SET name=?, rev=rev+1 WHERE dissolved_at IS NULL AND archived_at IS NULL AND project_id=? AND name IN (?)',
        [toName, projectId, fromNames]
      )
      return Number(result?.affectedRows ?? 0)
    },
    async resourceCounts(groupIds) {
      const counts = new Map()
      if (!groupIds.length) return counts
      const missingIds = []
      for (const { id, rev } of await resourceVersions(pool, groupIds)) {
        const cached = resourceCountCache.get(id)
        if (cached?.rev === rev) counts.set(id, cached.count)
        else missingIds.push(id)
      }
      if (!missingIds.length) return counts

      // Revision, messages and task states must come from one committed snapshot.
      // No group row lock is held while reading or counting this history.
      const c = await pool.getConnection()
      let versions, rows, states
      try {
        await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
        await c.query('START TRANSACTION READ ONLY')
        versions = await resourceVersions(c, missingIds)
        rows = await resourceMessages(c, missingIds)
        states = await resourceStates(c, missingIds, rows)
        await c.commit()
      } catch (e) {
        await c.rollback()
        throw e
      } finally {
        c.release()
      }
      const snapshots = taskResourceSnapshots(states, rows)
      for (const { id } of versions) counts.set(id, 0)
      for (const m of rows) counts.set(m.group_id, counts.get(m.group_id) + groupResources(m, '', snapshots.get(m.id)).length)
      for (const { id, rev } of versions) {
        if (Number(resourceCountCache.get(id)?.rev ?? 0) <= Number(rev)) {
          resourceCountCache.set(id, { rev, count: counts.get(id) })
        }
      }
      return counts
    },
    async summaries(uid, projects, all, meName = '', locale = DEFAULT_LOCALE, { includeReplies = true } = {}) {
      // The sidebar needs counts for the whole group, without fetching or locking its message history.
      const args = [uid, uid, uid, uid]
      const visible = ["(g.kind='topic' AND m.user_id IS NOT NULL AND m.left_at IS NULL)"]
      if (projects.length) {
        visible.push(`(g.project_id IN (?) AND ${IN_PROJECT_GROUP})`)
        args.push(projects, uid, uid)
      }
      const [rows] = await pool.query(`SELECT g.*, m.role, m.muted, last.created_at AS lastAt, LEFT(last.body,2000) AS lastSnippet, last.marks_json AS lastMarks,
        last.from_agent AS lastAgent,last.from_name AS lastName,last.from_id AS lastFromId,
        JSON_UNQUOTE(JSON_EXTRACT(last.marks_json,'$.laneAction')) AS lastAction,
        JSON_UNQUOTE(JSON_EXTRACT(last.marks_json,'$.reportMeta.state')) AS lastReportState,JSON_UNQUOTE(JSON_EXTRACT(last.marks_json,'$.say')) AS lastSay,
        ${laneNodeSql('last.')} AS lastNode,
        (SELECT COUNT(*) FROM kb_group_members x WHERE x.group_id=g.id AND x.role<>'project' AND x.left_at IS NULL) AS members,
        ${unreadSql('g.id', 'viewer.uid', 'COALESCE(m.last_read_seq,0)')} AS unread,
        (SELECT COUNT(*) FROM kb_group_notices x JOIN kb_group_messages xm ON xm.id=x.message_id
          WHERE x.group_id=g.id AND x.user_id=? AND x.kind='mention' AND x.read_at IS NULL
          AND xm.recalled_at IS NULL AND ${notHandedBySql('xm.', 'x.user_id')}) AS mentions,
        (SELECT COUNT(*) FROM kb_group_messages x WHERE x.group_id=g.id AND x.from_id=? AND ${callUnseenSql('x.')}) AS calls,
        (SELECT COUNT(*) FROM kb_group_task_states x WHERE x.group_id=g.id AND x.user_id=? AND x.agent='' AND x.state IN ('unread','read','working')) AS openForMe,
        (SELECT COUNT(*) FROM kb_group_task_states x WHERE x.group_id=g.id AND x.state IN ('unread','read','working')) AS openTotal
        FROM kb_groups g CROSS JOIN (SELECT ? AS uid) viewer LEFT JOIN kb_group_members m ON m.group_id=g.id AND m.user_id=viewer.uid
        LEFT JOIN kb_group_messages last ON last.id=(SELECT x.id FROM kb_group_messages x WHERE x.group_id=g.id AND x.recalled_at IS NULL AND ${notQuietSql('x.')} ORDER BY x.seq DESC LIMIT 1)
        WHERE g.dissolved_at IS NULL AND (${visible.join(' OR ')}) ${all ? '' : 'AND g.settled_at IS NULL AND g.archived_at IS NULL'}
        ORDER BY COALESCE(last.created_at,g.created_at) DESC,g.id`, args)
      // The last line when it is kept as an event goes along, for the list to say it in the reader's words.
      // So does a card, for the list to draw its words in the reader's language.
      const marksIn = marks => {
        try { return (typeof marks === 'string' ? JSON.parse(marks) : marks) ?? {} } catch { return {} }
      }

      const callGids = rows.filter(r => Number(r.calls) > 0).map(r => r.id)
      const mentionGids = rows.filter(r => Number(r.mentions) > 0).map(r => r.id)
      const taskGids = rows.filter(r => Number(r.openForMe) > 0).map(r => r.id)
      const groupBy = (list, key = 'group_id') => {
        const map = new Map()
        for (const item of list) {
          const gid = item[key]
          const arr = map.get(gid)
          if (arr) arr.push(item)
          else map.set(gid, [item])
        }
        return map
      }
      const [callRows, mentionRows, openTaskRows, repliesBy] = await Promise.all([
        callGids.length ? pool.query(`SELECT id, group_id, seq, from_id, from_name, body, attachments_json, created_at, recalled_at, marks_json
          FROM kb_group_messages WHERE group_id IN (?) AND from_id=? AND ${callUnseenSql()}`, [callGids, uid]).then(r => r[0]) : [],
        mentionGids.length ? pool.query(`SELECT m.id, m.group_id, m.seq, m.from_id, m.from_name, m.kind, m.body, m.attachments_json, m.created_at, m.recalled_at, m.marks_json
          FROM kb_group_notices n JOIN kb_group_messages m ON m.id=n.message_id
          WHERE n.user_id=? AND n.group_id IN (?) AND n.kind='mention' AND n.read_at IS NULL AND m.recalled_at IS NULL
          AND ${notHandedBySql('m.', 'n.user_id')}`, [uid, mentionGids]).then(r => r[0]) : [],
        taskGids.length ? pool.query(`SELECT DISTINCT m.id, m.group_id, m.seq, m.from_id, m.from_name, m.kind, m.body, m.attachments_json, m.created_at, m.recalled_at, m.marks_json
          FROM kb_group_task_states s JOIN kb_group_messages m ON m.id=s.message_id
          WHERE s.user_id=? AND s.agent='' AND s.state IN ('unread','read','working') AND s.group_id IN (?) AND m.recalled_at IS NULL`, [uid, taskGids]).then(r => r[0]) : [],
        includeReplies ? listReplyCounts(pool, rows.map(r => r.id), uid) : new Map(),
      ])
      let branchMsgRows = [], branchStateRows = []
      if (openTaskRows.length) {
        const activeTaskGids = [...new Set(openTaskRows.map(t => t.group_id))]
        const taskIds = openTaskRows.map(t => t.id)
        const threads = [...new Set(openTaskRows.flatMap(t => [actualThreadOf(t), `task:${t.id}`, `root:${t.id}`]).filter(Boolean))]
        ;[branchMsgRows, branchStateRows] = await Promise.all([
          pool.query(`SELECT id, group_id, seq, from_id, from_name, from_agent, kind, body, reply_to_id, attachments_json, created_at, recalled_at, marks_json
            FROM kb_group_messages m
            WHERE m.group_id IN (?) AND m.from_id<>? AND ${notPresenceSql('m.')}
              AND (JSON_UNQUOTE(JSON_EXTRACT(m.marks_json,'$.thread')) IN (?) OR JSON_UNQUOTE(JSON_EXTRACT(m.marks_json,'$.discussionTask')) IN (?) OR m.reply_to_id IN (?))`,
          [activeTaskGids, SYSTEM.id, threads, taskIds, taskIds]).then(r => r[0]),
          pool.query(`SELECT s.message_id, s.group_id, s.user_id, s.user_name, s.agent, s.state, s.note, s.attachments_json, s.updated_at,
              m.id AS task_msg_id, m.seq AS task_seq, m.reply_to_id AS task_reply_to_id, m.marks_json AS task_marks_json, m.recalled_at AS task_recalled_at
            FROM kb_group_task_states s JOIN kb_group_messages m ON m.id=s.message_id
            WHERE s.group_id IN (?) AND s.user_id<>? AND s.state<>'cancelled' AND (s.note<>'' OR JSON_LENGTH(s.attachments_json)>0) AND m.recalled_at IS NULL
              AND (m.id IN (?) OR JSON_UNQUOTE(JSON_EXTRACT(m.marks_json,'$.thread')) IN (?) OR JSON_UNQUOTE(JSON_EXTRACT(m.marks_json,'$.discussionTask')) IN (?) OR m.reply_to_id IN (?))`,
          [activeTaskGids, uid, taskIds, threads, taskIds, taskIds]).then(r => r[0]),
        ])
      }
      const callsBy = groupBy(callRows)
      const mentionsBy = groupBy(mentionRows)
      const tasksBy = groupBy(openTaskRows)
      const branchMsgsBy = groupBy(branchMsgRows)
      const branchStatesBy = groupBy(branchStateRows.map(r => ({
        group_id: r.group_id,
        state: r,
        taskMsg: { id: r.task_msg_id, seq: r.task_seq, reply_to_id: r.task_reply_to_id, marks_json: r.task_marks_json, recalled_at: r.task_recalled_at },
      })))

      return rows.map(({ lastMarks, ...row }) => {
        const marks = marksIn(lastMarks)
        const remind = Number(row.calls) > 0 || Number(row.mentions) > 0 || Number(row.openForMe) > 0
          ? computeGroupRemind({ locale,
            uid,
            meName,
            calls: callsBy.get(row.id) ?? [],
            mentionMessages: mentionsBy.get(row.id) ?? [],
            openTasks: tasksBy.get(row.id) ?? [],
            branchMessages: branchMsgsBy.get(row.id) ?? [],
            branchStates: branchStatesBy.get(row.id) ?? [],
          })
          : null
        return {
          ...row, lastEvent: marks.event ?? null, lastCard: marks.card ?? null,
          lastSnippet: row.lastSnippet, lastMarks: marks,
          replyForMe: repliesBy.get(row.id) || 0,
          ...(remind ? { remind } : {}),
        }
      })
    },
    async replyCandidates(uid, { ids, since, reports }) {
      const byId = ids.length ? 'm.id IN (?)' : 'FALSE'
      const byTime = since ? `m.created_at>=?${reports ? " AND m.kind='report'" : ''}` : 'FALSE'
      const [rows] = await pool.query(`SELECT m.id AS messageId,o.message_id AS originalId,m.from_id AS fromId,m.group_id AS groupId,m.created_at AS eventAt,
        CASE WHEN m.kind='report' THEN JSON_UNQUOTE(JSON_EXTRACT(m.marks_json,'$.reportMeta.state')) END AS outcome
        FROM kb_message_origins o JOIN kb_group_messages p ON p.id=o.message_id COLLATE utf8mb4_bin
        JOIN kb_group_messages m ON m.group_id=p.group_id AND m.reply_to_id=p.id
        JOIN kb_groups g ON g.id=m.group_id
        WHERE o.user_id=? AND p.from_id=? AND m.from_id<>? AND g.dissolved_at IS NULL AND m.recalled_at IS NULL
        AND (${byId} OR (${byTime})) ORDER BY m.created_at DESC LIMIT 100`,
      [uid, uid, uid, ...(ids.length ? [ids] : []), ...(since ? [since] : [])])
      return rows.map(({ eventAt, ...row }) => ({ ...row, at: eventAt }))
    },
    async inboxGroups(uid, { unread, claim, outcomes }) {
      const kinds = outcomes ? ['outcome'] : ['mention', 'task']
      const args = [uid, kinds, uid, uid]
      let sql = `SELECT DISTINCT group_id FROM kb_group_notices JOIN kb_groups g ON g.id=group_id WHERE g.dissolved_at IS NULL AND user_id=? AND kb_group_notices.kind IN (?) AND read_at IS NULL
        AND (g.project_id IS NULL OR ${IN_PROJECT_GROUP})`
      if (!unread && !claim && !outcomes) {
        sql += ` UNION SELECT group_id FROM kb_group_task_states JOIN kb_groups g ON g.id=group_id WHERE g.dissolved_at IS NULL AND user_id=? AND state IN ('unread','read','working')
          AND (g.project_id IS NULL OR ${IN_PROJECT_GROUP})`
        args.push(uid, uid, uid)
      }
      const [rows] = await pool.query(sql, args)
      return rows.map(r => r.group_id)
    },
    async stamp(uid, projects) {
      const [rows] = await pool.query(`SELECT g.id,g.rev,g.settled_at,COALESCE(m.last_read_seq,0) AS seq,COALESCE(m.muted,0) AS muted
        FROM kb_groups g LEFT JOIN kb_group_members m ON m.group_id=g.id AND m.user_id=?
        WHERE g.dissolved_at IS NULL AND g.archived_at IS NULL AND ((g.kind='topic' AND m.left_at IS NULL AND m.user_id IS NOT NULL)
          ${projects.length ? `OR (g.project_id IN (?) AND ${IN_PROJECT_GROUP})` : ''})`, [uid, ...(projects.length ? [projects, uid, uid] : [])])
      const [[notices]] = await pool.execute(`SELECT COUNT(*) AS total,MAX(n.created_at) AS latest FROM kb_group_notices n JOIN kb_groups g ON g.id=n.group_id
        WHERE g.dissolved_at IS NULL AND user_id=? AND read_at IS NULL
          AND (g.project_id IS NULL OR ${IN_PROJECT_GROUP})`, [uid, uid, uid])
      const versions = rows.map(r => r.settled_at ? [r.id] : [r.id, Number(r.rev), Number(r.seq), Number(r.muted)])
      return groupStamp(versions, notices.total, notices.latest)
    },
    async origin(uid, request) {
      const [[row]] = await pool.execute('SELECT id FROM kb_groups WHERE created_by=? AND origin_request_id=?', [uid, request])
      return row?.id
    },
    async locate(mid) {
      const [[row]] = await pool.execute('SELECT group_id FROM kb_group_messages WHERE id=?', [mid])
      return row?.group_id
    },
    async locateByPrefix(uid, prefix, groupId = null) {
      const sql = groupId
        ? `SELECT m.group_id AS groupId, m.id AS messageId FROM kb_group_messages m
           JOIN kb_group_members gm ON gm.group_id=m.group_id AND gm.user_id=? AND gm.left_at IS NULL
           WHERE m.group_id=? AND m.id LIKE ? LIMIT 2`
        : `SELECT m.group_id AS groupId, m.id AS messageId FROM kb_group_messages m
           JOIN kb_group_members gm ON gm.group_id=m.group_id AND gm.user_id=? AND gm.left_at IS NULL
           WHERE m.id LIKE ? LIMIT 2`
      const args = groupId ? [uid, groupId, `${prefix}%`] : [uid, `${prefix}%`]
      const [rows] = await pool.execute(sql, args)
      return rows
    },
    async findByRequest(fromId, requestId) {
      const [[row]] = await pool.execute(
        `SELECT m.*, g.name AS group_name FROM kb_group_messages m JOIN kb_groups g ON g.id=m.group_id
         WHERE m.from_id=? AND m.request_id=? AND g.dissolved_at IS NULL LIMIT 1`,
        [fromId, requestId],
      )
      if (!row) return null
      return {
        groupId: row.group_id,
        groupName: row.group_name,
        message: {
          ...row,
          mentions_json: typeof row.mentions_json === 'string' ? JSON.parse(row.mentions_json) : (row.mentions_json ?? []),
          attachments_json: typeof row.attachments_json === 'string' ? JSON.parse(row.attachments_json) : (row.attachments_json ?? []),
          marks_json: typeof row.marks_json === 'string' ? JSON.parse(row.marks_json) : (row.marks_json ?? {}),
        },
      }
    },
    async saidBeforeDissolved(from, request) {
      const [[row]] = await pool.execute(`SELECT m.id,m.group_id,m.mentions_json FROM kb_group_messages m JOIN kb_groups g ON g.id=m.group_id
        WHERE m.from_id=? AND m.request_id=? AND g.dissolved_at IS NOT NULL`, [from, request])
      if (!row) return null
      const mentions = typeof row.mentions_json === 'string' ? JSON.parse(row.mentions_json) : row.mentions_json
      return { id: row.id, groupId: row.group_id, mentions: mentions ?? [] }
    },
    async remember(uid, id) {
      await pool.execute(`INSERT INTO kb_group_uploads(file_id,user_id) VALUES (?,?)
        ON DUPLICATE KEY UPDATE file_id=kb_group_uploads.file_id`, [id, uid])
      if (!await this.owns(uid, id)) throw conflict('groups.conflict.fileOwner')
    },
    async owns(uid, id) {
      const [[row]] = await pool.execute('SELECT 1 FROM kb_group_uploads WHERE file_id=? AND user_id=?', [id, uid])
      return Boolean(row)
    },
    async searchMessages(groupIds, q, limit = 25, { senderIds = null } = {}) {
      const text = String(q ?? '').trim()
      if (!groupIds.length || !text) return []
      const capped = Math.max(1, Math.min(50, Math.floor(Number(limit)) || 25))
      const needle = text.toLowerCase()
      const like = `%${text.replace(/[\\%_]/g, '\\$&')}%`
      const batchSize = Math.min(100, Math.max(capped * 3, 40))
      const hasSenderFilter = Array.isArray(senderIds)
      const senderList = hasSenderFilter ? [...new Set(senderIds.filter(Boolean))] : []
      const senderSet = hasSenderFilter ? new Set(senderList) : null
      const parseArr = v => { if (Array.isArray(v)) return v; try { const p = JSON.parse(v || '[]'); return Array.isArray(p) ? p : [] } catch { return [] } }
      const hasAttachmentHit = items => items.some(a => `${a?.fileName ?? ''}\n${a?.title ?? ''}`.toLowerCase().includes(needle))
      const hasSenderHit = r => {
        if (senderSet) {
          return senderSet.has(r.from_id) || (/^(?:app|bot):/.test(String(r.from_id ?? '')) && String(r.from_name ?? '').toLowerCase().includes(needle))
        }
        return String(r.from_name ?? '').toLowerCase().includes(needle)
      }
      const senderSql = hasSenderFilter
        ? (senderList.length ? ` OR m.from_id IN (?) OR ((m.from_id LIKE 'app:%' OR m.from_id LIKE 'bot:%') AND m.from_name LIKE ?)` : ` OR ((m.from_id LIKE 'app:%' OR m.from_id LIKE 'bot:%') AND m.from_name LIKE ?)`)
        : ` OR m.from_name LIKE ?`
      const senderArgs = hasSenderFilter
        ? (senderList.length ? [senderList, like] : [like])
        : [like]
      const scanLane = async (laneClause, need) => {
        const found = []
        let cursorAt = null, cursorSeq = null, cursorId = null
        while (found.length < need) {
          const cursorSql = cursorAt ? ' AND (m.created_at < ? OR (m.created_at = ? AND (m.seq < ? OR (m.seq = ? AND m.id < ?))))' : ''
          const args = cursorAt
            ? [groupIds, like, like, like, ...senderArgs, cursorAt, cursorAt, cursorSeq, cursorSeq, cursorId, batchSize]
            : [groupIds, like, like, like, ...senderArgs, batchSize]
          const [rows] = await pool.query(
            `SELECT m.id, m.group_id, m.seq, m.from_id, m.from_name, m.from_agent, m.kind, m.body, m.attachments_json, m.created_at, m.marks_json
             FROM kb_group_messages m
             JOIN kb_groups g ON g.id=m.group_id
             WHERE g.dissolved_at IS NULL AND m.group_id IN (?) AND m.recalled_at IS NULL AND ${notPresenceSql('m.')} AND ${laneClause}
               AND (m.body LIKE ?
                 OR EXISTS (
                   SELECT 1 FROM JSON_TABLE(
                     CASE WHEN JSON_VALID(m.attachments_json) AND JSON_TYPE(m.attachments_json) = 'ARRAY' THEN m.attachments_json ELSE '[]' END,
                     '$[*]' COLUMNS (
                       file_name TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci PATH '$.fileName' NULL ON ERROR,
                       title TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci PATH '$.title' NULL ON ERROR
                     )
                   ) AS jt WHERE jt.file_name LIKE ? OR jt.title LIKE ?
                 )${senderSql})${cursorSql}
             ORDER BY m.created_at DESC, m.seq DESC, m.id DESC LIMIT ?`,
            args
          )
          if (!rows.length) break
          for (const r of rows) {
            const parsed = { ...r, attachments_json: parseArr(r.attachments_json), marks_json: marksOf(r) }
            if (presenceEvent(parsed)) continue
            if (String(parsed.body ?? '').toLowerCase().includes(needle) || hasAttachmentHit(parsed.attachments_json) || hasSenderHit(parsed)) {
              found.push(parsed)
              if (found.length >= need) break
            }
          }
          if (rows.length < batchSize) break
          const last = rows[rows.length - 1]
          cursorAt = last.created_at
          cursorSeq = last.seq
          cursorId = last.id
        }
        return found
      }
      const mainHits = await scanLane(notSideSql('m.'), capped)
      if (mainHits.length >= capped) return mainHits
      const sideHits = await scanLane(`NOT (${notSideSql('m.')})`, capped - mainHits.length)
      return [...mainHits, ...sideHits]
    },
    async faces(ids) {
      const out = new Map()
      if (!ids.length) return out
      const [rows] = await pool.query(`SELECT group_id,user_id,user_name FROM kb_group_members
        JOIN kb_groups g ON g.id=group_id WHERE g.dissolved_at IS NULL AND group_id IN (?) AND left_at IS NULL AND role<>'project' ORDER BY joined_at,user_id`, [ids])
      for (const r of rows) {
        if (!out.has(r.group_id)) out.set(r.group_id, [])
        out.get(r.group_id).push({ id:r.user_id, name:r.user_name })
      }
      return out
    },
    async listGroupTasks(groupId, { status = 'settled', beforeSeq = null, limit = 20 } = {}, connection = pool) {
      const capped = Math.max(1, Math.min(50, Math.floor(Number(limit)) || 20))
      const conds = ["m.group_id=?", "m.kind='task'", 'm.recalled_at IS NULL']
      const args = [groupId]
      if (beforeSeq != null) {
        conds.push('m.seq < ?')
        args.push(beforeSeq)
      }
      if (status === 'settled') {
        conds.push(`(JSON_EXTRACT(m.marks_json, '$.settled') IS NOT NULL OR NOT EXISTS (SELECT 1 FROM kb_group_task_states s WHERE s.group_id=m.group_id AND s.message_id=m.id AND s.state IN ('unread','read','working')))`)
      } else if (status === 'open') {
        conds.push(`(JSON_EXTRACT(m.marks_json, '$.settled') IS NULL AND EXISTS (SELECT 1 FROM kb_group_task_states s WHERE s.group_id=m.group_id AND s.message_id=m.id AND s.state IN ('unread','read','working')))`)
      }
      const [rows] = await connection.query(
        `SELECT m.* FROM kb_group_messages m
         WHERE ${conds.join(' AND ')}
         ORDER BY m.seq DESC LIMIT ?`,
        [...args, capped + 1]
      )
      const hasMore = rows.length > capped
      const slice = (hasMore ? rows.slice(0, capped) : rows).map(r => ({ ...r, attachments_json: parseAttachments(r.attachments_json), marks_json: marksOf(r) }))
      const replyCounts = new Map()
      const lastAtByTask = new Map()
      if (!slice.length) return { tasks: [], states: [], replyCounts, lastAtByTask, hasMore: false, nextBeforeSeq: null }
      const taskIds = slice.map(m => m.id)
      const [states] = await connection.query(
        `SELECT s.*, ${WAIT_COLUMNS} FROM kb_group_task_states s
         LEFT JOIN kb_group_task_waits w ON w.message_id=s.message_id AND w.user_id=s.user_id AND w.agent=s.agent
         WHERE s.group_id=? AND s.message_id IN (?)`,
        [groupId, taskIds]
      )
      for (const m of slice) {
        const baseTs = Math.max(+new Date(m.created_at) || 0, +new Date(marksOf(m).settled?.at) || 0)
        lastAtByTask.set(m.id, baseTs)
        replyCounts.set(m.id, 0)
      }
      for (const s of states) {
        s.attachments_json = parseAttachments(s.attachments_json)
        const prev = lastAtByTask.get(s.message_id) || 0
        const ts = +new Date(s.updated_at) || 0
        if (ts > prev) lastAtByTask.set(s.message_id, ts)
      }
      const threadKeys = taskIds.map(id => `task:${id}`)
      const [directRows] = await connection.query(
        `SELECT id, reply_to_id, created_at, recalled_at, marks_json
         FROM kb_group_messages
         WHERE group_id=? AND ${notPresenceSql('')}
           AND (
             JSON_UNQUOTE(JSON_EXTRACT(marks_json, '$.thread')) IN (?)
             OR JSON_UNQUOTE(JSON_EXTRACT(marks_json, '$.discussionTask')) IN (?)
             OR reply_to_id IN (?)
           )`,
        [groupId, threadKeys, taskIds, taskIds]
      )
      const nodesById = new Map()
      const childrenByParent = new Map()
      const seedsByTask = new Map(taskIds.map(id => [id, new Set([id])]))
      const addEdge = (row) => {
        if (nodesById.has(row.id)) return false
        const parsed = { ...row, marks_json: marksOf(row) }
        if (presenceEvent(parsed)) return false
        nodesById.set(parsed.id, parsed)
        if (parsed.reply_to_id) {
          if (!childrenByParent.has(parsed.reply_to_id)) childrenByParent.set(parsed.reply_to_id, [])
          childrenByParent.get(parsed.reply_to_id).push(parsed.id)
        }
        return true
      }
      for (const r of directRows) {
        addEdge(r)
        const mk = marksOf(r)
        const th = typeof mk.thread === 'string' && mk.thread.startsWith('task:') ? mk.thread.slice(5) : ''
        if (th && seedsByTask.has(th)) seedsByTask.get(th).add(r.id)
        if (mk.discussionTask && seedsByTask.has(mk.discussionTask)) seedsByTask.get(mk.discussionTask).add(r.id)
        if (r.reply_to_id && seedsByTask.has(r.reply_to_id)) seedsByTask.get(r.reply_to_id).add(r.id)
      }
      // 向下追溯所有 reply_to_id 后代（visited 防环，允许穿过已撤回记录，计数时再排除已撤回）
      const visitedAll = new Set([...taskIds, ...nodesById.keys()])
      let frontier = [...visitedAll]
      while (frontier.length) {
        const [children] = await connection.query(
          `SELECT id, reply_to_id, created_at, recalled_at, marks_json
           FROM kb_group_messages
           WHERE group_id=? AND ${notPresenceSql('')} AND reply_to_id IN (?)`,
          [groupId, frontier]
        )
        const nextFrontier = []
        for (const r of children) {
          const isNew = addEdge(r)
          if (!visitedAll.has(r.id)) {
            visitedAll.add(r.id)
            if (isNew) nextFrontier.push(r.id)
          }
        }
        frontier = nextFrontier
      }
      for (const taskId of taskIds) {
        const picked = new Set(seedsByTask.get(taskId) || [taskId])
        const queue = [...picked]
        while (queue.length) {
          const cur = queue.pop()
          const kids = childrenByParent.get(cur)
          if (!kids) continue
          for (const kid of kids) {
            if (!picked.has(kid)) {
              picked.add(kid)
              queue.push(kid)
            }
          }
        }
        let cnt = 0
        let maxTs = lastAtByTask.get(taskId) || 0
        for (const mid of picked) {
          if (mid === taskId) continue
          const node = nodesById.get(mid)
          if (!node || node.recalled_at) continue
          cnt++
          const ts = +new Date(node.created_at) || 0
          if (ts > maxTs) maxTs = ts
        }
        replyCounts.set(taskId, cnt)
        lastAtByTask.set(taskId, maxTs)
      }
      return {
        tasks: slice,
        states,
        replyCounts,
        lastAtByTask,
        hasMore,
        nextBeforeSeq: hasMore ? Number(slice[slice.length - 1].seq) : null,
      }
    },
    async getTaskThreadMessages(groupId, taskId, { beforeSeq = null, limit = 100 } = {}, connection = pool) {
      const [[rootRow]] = await connection.query(
        'SELECT * FROM kb_group_messages WHERE group_id=? AND id=? AND recalled_at IS NULL',
        [groupId, taskId]
      )
      if (!rootRow) return null
      const root = { ...rootRow, attachments_json: parseAttachments(rootRow.attachments_json), marks_json: marksOf(rootRow) }
      const capped = Math.max(1, Math.min(200, Math.floor(Number(limit)) || 100))
      const threadKey = `task:${taskId}`
      const [directRows] = await connection.query(
        `SELECT * FROM kb_group_messages
         WHERE group_id=? AND ${notPresenceSql('')}
           AND (
             JSON_UNQUOTE(JSON_EXTRACT(marks_json, '$.thread'))=?
             OR JSON_UNQUOTE(JSON_EXTRACT(marks_json, '$.discussionTask'))=?
             OR reply_to_id=?
           )
         ORDER BY seq ASC`,
        [groupId, threadKey, taskId, taskId]
      )
      const byId = new Map([[root.id, root]])
      for (const r of directRows) {
        const parsed = { ...r, attachments_json: parseAttachments(r.attachments_json), marks_json: marksOf(r) }
        if (!presenceEvent(parsed)) byId.set(parsed.id, parsed)
      }
      // 按 reply_to_id 向下追溯所有后代回复直至无新后代（byId 防环；允许穿过已撤回记录，返回分页时再排除）
      let frontier = [...byId.keys()]
      while (frontier.length) {
        const [children] = await connection.query(
          `SELECT * FROM kb_group_messages
           WHERE group_id=? AND ${notPresenceSql('')} AND reply_to_id IN (?)
           ORDER BY seq ASC`,
          [groupId, frontier]
        )
        const nextFrontier = []
        for (const r of children) {
          if (byId.has(r.id)) continue
          const parsed = { ...r, attachments_json: parseAttachments(r.attachments_json), marks_json: marksOf(r) }
          if (presenceEvent(parsed)) continue
          byId.set(parsed.id, parsed)
          nextFrontier.push(parsed.id)
        }
        frontier = nextFrontier
      }
      const replies = [...byId.values()]
        .filter(m => m.id !== taskId && !m.recalled_at && (beforeSeq == null || Number(m.seq) < beforeSeq))
        .sort((a, b) => Number(a.seq) - Number(b.seq))
      const hasMore = replies.length > capped
      const pageReplies = hasMore ? replies.slice(-capped) : replies
      const nextBeforeSeq = hasMore && pageReplies.length ? Number(pageReplies[0].seq) : null
      const slice = beforeSeq == null ? [root, ...pageReplies] : pageReplies
      const msgIds = [...new Set([taskId, ...slice.map(m => m.id)])]
      const [states] = await connection.query(
        `SELECT s.*, ${WAIT_COLUMNS} FROM kb_group_task_states s
         LEFT JOIN kb_group_task_waits w ON w.message_id=s.message_id AND w.user_id=s.user_id AND w.agent=s.agent
         WHERE s.group_id=? AND s.message_id IN (?)`,
        [groupId, msgIds]
      )
      for (const s of states) s.attachments_json = parseAttachments(s.attachments_json)
      return { root, messages: slice, states, hasMore, nextBeforeSeq }
    },
    async searchGroupMessages(groupId, { q = '', type = 'all', beforeSeq = null, limit = 20 } = {}, connection = pool) {
      const text = String(q ?? '').trim()
      const needle = text.toLowerCase()
      if (!needle && type !== 'file' && type !== 'image') return { items: [], hasMore: false, nextBeforeSeq: null }
      const capped = Math.max(1, Math.min(50, Math.floor(Number(limit)) || 20))
      const like = needle ? `%${text.replace(/[\\%_]/g, '\\$&')}%` : null
      const batchSize = 120
      const found = []
      let cursorSeq = beforeSeq
      let exhausted = false
      while (found.length <= capped && !exhausted) {
        const conds = ['m.group_id=?', 'm.recalled_at IS NULL', notPresenceSql('m.')]
        const args = [groupId]
        if (cursorSeq != null) {
          conds.push('m.seq < ?')
          args.push(cursorSeq)
        }
        if (type === 'file' || type === 'image') {
          conds.push(`JSON_LENGTH(CASE WHEN JSON_VALID(m.attachments_json) AND JSON_TYPE(m.attachments_json) = 'ARRAY' THEN m.attachments_json ELSE '[]' END) > 0`)
        }
        if (like) {
          if (type === 'text') {
            conds.push('(LOWER(m.body) LIKE LOWER(?) OR LOWER(m.from_name) LIKE LOWER(?))')
            args.push(like, like)
          } else {
            conds.push(`(LOWER(m.body) LIKE LOWER(?) OR LOWER(m.from_name) LIKE LOWER(?) OR EXISTS (
              SELECT 1 FROM JSON_TABLE(
                CASE WHEN JSON_VALID(m.attachments_json) AND JSON_TYPE(m.attachments_json) = 'ARRAY' THEN m.attachments_json ELSE '[]' END,
                '$[*]' COLUMNS (
                  file_name TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci PATH '$.fileName' NULL ON ERROR,
                  title TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci PATH '$.title' NULL ON ERROR
                )
              ) AS jt WHERE LOWER(jt.file_name) LIKE LOWER(?) OR LOWER(jt.title) LIKE LOWER(?)
            ))`)
            args.push(like, like, like, like)
          }
        }
        const [rows] = await connection.query(
          `SELECT m.id, m.group_id, m.seq, m.from_id, m.from_name, m.from_agent, m.kind, m.body, m.attachments_json, m.created_at, m.marks_json
           FROM kb_group_messages m
           WHERE ${conds.join(' AND ')}
           ORDER BY m.seq DESC LIMIT ?`,
          [...args, batchSize]
        )
        if (!rows.length) { exhausted = true; break }
        for (const r of rows) {
          const parsed = { ...r, attachments_json: parseAttachments(r.attachments_json), marks_json: marksOf(r) }
          const res = matchGroupSearchMessage(parsed, { needle, type })
          if (!res.matched) continue
          found.push({ message: parsed, matchedAttachments: res.matchedAttachments })
          if (found.length > capped) break
        }
        if (rows.length < batchSize) { exhausted = true; break }
        cursorSeq = Number(rows[rows.length - 1].seq)
      }
      const hasMore = found.length > capped
      const items = hasMore ? found.slice(0, capped) : found
      return {
        items,
        hasMore,
        nextBeforeSeq: hasMore && items.length ? Number(items[items.length - 1].message.seq) : null,
      }
    },
    async setPicture(id, picture) {
      if (!picture) return void await pool.execute('DELETE FROM kb_group_avatars WHERE group_id=?', [id])
      await pool.query(`INSERT INTO kb_group_avatars (group_id,mime,image,updated_at) VALUES (?,?,?,?)
        ON DUPLICATE KEY UPDATE mime=VALUES(mime), image=VALUES(image), updated_at=VALUES(updated_at)`,
        [id, picture.mime, picture.image, new Date()])
    },
    async putDeliveryEval(gid, messageId, userId, record, connection = pool) {
      if (!record) {
        await connection.execute('DELETE FROM kb_group_delivery_evals WHERE group_id=? AND message_id=? AND user_id=?', [gid, messageId, userId])
        return
      }
      await connection.execute(
        `INSERT INTO kb_group_delivery_evals (group_id, message_id, user_id, user_name, agent, started_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE user_name=VALUES(user_name), agent=VALUES(agent), started_at=VALUES(started_at), updated_at=VALUES(updated_at)`,
        [gid, messageId, userId, String(record.userName || ''), String(record.agent || ''), Number(record.startedAt) || 0, now()]
      )
    },
    async pruneDeliveryEvals(gid, beforeMs, connection = pool) {
      await connection.execute('DELETE FROM kb_group_delivery_evals WHERE group_id=? AND started_at<?', [gid, beforeMs])
    },
    async listDeliveryEvals(gid, sinceMs, connection = pool) {
      const [rows] = await connection.query(
        'SELECT message_id, user_id, user_name, agent, started_at FROM kb_group_delivery_evals WHERE group_id=? AND started_at>=? ORDER BY started_at, user_id',
        [gid, sinceMs]
      )
      return rows
    },
    async putLineAck(gid, threadId, lineKey, itemId, record, connection = pool) {
      if (itemId === LINE_CLOSED_ITEM) await ledger?.write(connection, gid, () => lineEvents(threadId, lineKey, record))
      if (!record) {
        await connection.execute('DELETE FROM kb_group_line_acks WHERE group_id=? AND thread_id=? AND line_key=? AND item_id=?', [gid, threadId, lineKey, itemId])
        return
      }
      await connection.execute(
        `INSERT INTO kb_group_line_acks (group_id, thread_id, line_key, item_id, user_id, through_seq, acked_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE user_id=VALUES(user_id), through_seq=VALUES(through_seq), acked_at=VALUES(acked_at), updated_at=VALUES(updated_at)`,
        [gid, threadId, lineKey, itemId, String(record.userId || ''), Number(record.throughSeq) || 0, Number(record.ackedAt) || 0, now()]
      )
    },
    async listLineAcks(gid, connection = pool) {
      const [rows] = await connection.query(
        'SELECT thread_id, line_key, item_id, user_id, through_seq, acked_at FROM kb_group_line_acks WHERE group_id=?', [gid])
      return rows
    },
    async laneViews(gid, uid, connection = pool) {
      const [[row]] = await connection.query('SELECT view_json FROM kb_group_lane_views WHERE group_id=? AND user_id=?', [gid, uid])
      return row?.view_json || { seen: {}, middle: {} }
    },
    async putLaneViews(gid, uid, views, connection = pool) {
      await connection.query(`INSERT INTO kb_group_lane_views(group_id,user_id,view_json) VALUES (?,?,?)
        ON DUPLICATE KEY UPDATE view_json=VALUES(view_json)`, [gid, uid, JSON.stringify(views)])
    },
    async wakeLane(gid, tid, users, seq, connection = pool) {
      await connection.query(`UPDATE kb_group_lane_dismissals SET through_seq=0,through_at=0 WHERE group_id=?
        AND thread_id=? AND scope IN (?) AND through_seq>0 AND through_seq<?`, [gid, tid, users, seq])
    },
    async listLaneDismissals(gid, uid, connection = pool) {
      const [rows] = await connection.query(
        "SELECT thread_id, scope, through_seq, through_at, by_id, op_id, undo_until FROM kb_group_lane_dismissals WHERE group_id=? AND scope IN ('*', ?)",
        [gid, uid]
      )
      return mergeLaneDismissalRows(rows)
    },
    async getLaneDismissalsForThread(gid, threadId, uid, connection = pool) {
      const [rows] = await connection.query(
        "SELECT thread_id, scope, through_seq, through_at, by_id, op_id, undo_until FROM kb_group_lane_dismissals WHERE group_id=? AND thread_id=? AND scope IN ('*', ?)",
        [gid, threadId, uid]
      )
      return {
        star: rows.find(r => r.scope === '*') ?? null,
        own: rows.find(r => r.scope === uid) ?? null,
      }
    },
    async putLaneDismissal(gid, scope, threadId, record, connection = pool) {
      await ledger?.write(connection, gid, () => dismissEvents(threadId, scope, record))
      if (!record) {
        await connection.execute(
          'DELETE FROM kb_group_lane_dismissals WHERE group_id=? AND thread_id=? AND scope=?',
          [gid, threadId, scope]
        )
        return
      }
      await connection.execute(
        `INSERT INTO kb_group_lane_dismissals (group_id, thread_id, scope, through_seq, through_at, by_id, op_id, undo_until, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           through_seq=VALUES(through_seq), through_at=VALUES(through_at), by_id=VALUES(by_id),
           op_id=VALUES(op_id), undo_until=VALUES(undo_until), updated_at=VALUES(updated_at)`,
        [gid, threadId, scope, Number(record.throughSeq) || 0, Number(record.throughAt) || 0, String(record.byId || ''), String(record.opId || ''), Number(record.undoUntil) || 0, now()]
      )
    },
    async deleteLaneDismissalIfMatch(gid, scope, threadId, { byId, opId = '', nowMs = Date.now() }, connection = pool) {
      if (!opId) return false
      const [res] = await connection.execute(
        'DELETE FROM kb_group_lane_dismissals WHERE group_id=? AND thread_id=? AND scope=? AND by_id=? AND op_id=? AND undo_until>=?',
        [gid, threadId, scope, byId, opId, nowMs]
      )
      const undone = Number(res.affectedRows || 0) > 0
      if (undone) await ledger?.write(connection, gid, () => dismissEvents(threadId, scope, null, byId))
      return undone
    },
    async picture(id) {
      const [[row]] = await pool.query('SELECT mime,image FROM kb_group_avatars WHERE group_id=?', [id])
      return row && { mime: row.mime, image: row.image }
    },
    // As the memory store's. Read only for the evening summary and the person's own record page, a few times a day:
    // no index of its own (the table is not changed), the person's rows found by what they hold.
    async listClaimsOf(userId) {
      const [rows] = await pool.query(
        'SELECT group_id, thread_id, line_key, item_id, user_id, through_seq, acked_at FROM kb_group_line_acks WHERE item_id=? LIMIT 500', [`@claimed:${userId}`])
      return rows
    },
  }
}

const LINE_SEEN_PREFIX = '@seen:'
const LINE_CLOSED_ITEM = '@closed'
const LINE_CLAIMED_PREFIX = '@claimed:'
const LINE_RELEASED_PREFIX = '@released:'
const LINE_FINISHED_PREFIX = '@finished:'
const LINE_CLAIM_ACTIONS = ['take', 'release', 'finish']
const lineSeenItem = userId => `${LINE_SEEN_PREFIX}${userId}`
const lineClaimedItem = userId => `${LINE_CLAIMED_PREFIX}${userId}`
const lineReleasedItem = userId => `${LINE_RELEASED_PREFIX}${userId}`
const lineFinishedItem = userId => `${LINE_FINISHED_PREFIX}${userId}`
const lineAckView = rows => {
  // 事和线的编号是外面传进来的字符串：用没有原型的字典装，叫 __proto__ 之类的编号也碰不到对象原型。
  const out = Object.create(null)
  for (const r of rows) {
    const line = (out[r.thread_id] ??= Object.create(null))[r.line_key] ??= { seq: 0, at: 0, byId: '', closed: null, items: Object.create(null) }
    if (r.item_id === LINE_CLOSED_ITEM) line.closed = { byId: r.user_id, at: Number(r.acked_at) || 0, seq: Number(r.through_seq) || 0 }
    else if (r.item_id.startsWith(LINE_SEEN_PREFIX)) (line.seen ??= Object.create(null))[r.item_id.slice(LINE_SEEN_PREFIX.length)] = { seq: Number(r.through_seq) || 0, at: Number(r.acked_at) || 0 }
    else if (r.item_id.startsWith(LINE_CLAIMED_PREFIX)) (line.claims ??= Object.create(null))[r.item_id.slice(LINE_CLAIMED_PREFIX.length)] = { seq: Number(r.through_seq) || 0, at: Number(r.acked_at) || 0 }
    else if (r.item_id.startsWith(LINE_RELEASED_PREFIX)) (line.released ??= Object.create(null))[r.item_id.slice(LINE_RELEASED_PREFIX.length)] = { seq: Number(r.through_seq) || 0, at: Number(r.acked_at) || 0 }
    else if (r.item_id.startsWith(LINE_FINISHED_PREFIX)) (line.finished ??= Object.create(null))[r.item_id.slice(LINE_FINISHED_PREFIX.length)] = { seq: Number(r.through_seq) || 0, at: Number(r.acked_at) || 0 }
    else if (r.item_id) line.items[r.item_id] = { byId: r.user_id, at: Number(r.acked_at) || 0 }
    else Object.assign(line, { seq: Number(r.through_seq) || 0, at: Number(r.acked_at) || 0, byId: r.user_id })
  }
  return out
}
const deliveryEvalView = rows => {
  const out = {}
  for (const r of rows) (out[r.message_id] ??= []).push({ userId: r.user_id, name: r.user_name, agent: r.agent || '', at: Number(r.started_at) })
  return out
}

export function dutyAttachmentInfo(attachments, locale) {
  const items = attachments ?? []
  return { attachments: items.map(a => ({
    kind: a.fileId ? 'file' : 'entry', fileName: a.fileName || a.title || (t(locale, a.uri ? 'messages.forward.entry' : 'messages.forward.file')), fileSize: a.fileSize ?? null,
  })), fileIds: items.filter(a => a.fileId).map(a => a.fileId) }
}

const publicFiles = items => items.map(({ sharedWith, ...file }) => file)

// Who a message was meant for: the people it reminded and the people it gave work to, never its sender.
function audience(d, m) {
  const names = new Map(m.mentions_json.map(p => [p.id, p.name]))
  for (const s of d.states) {
    if (s.message_id === m.id && s.state !== 'cancelled') names.set(s.user_id, s.user_name)
  }
  // A seat speaks under its person's name. When it names that person, it is asking them something, and the person
  // may press 已阅 on it like on anyone else's: the panel keeps the question above the input box until then.
  if (!marksOf(m).call) names.delete(m.from_id)
  return names
}

// A person pressing 已阅 and their agent having read the message are different facts; keep both, show the stronger.
function receiptView(d, m, me) {
  const names = audience(d, m)
  if (!names.size) return
  const acks = marksOf(m).acks ?? []
  const people = [...names].map(([id, name]) => {
    const hit = acks.find(x => x.id === id && x.by === 'human') || acks.find(x => x.id === id)
    return { id, name, by: hit?.by ?? null, ...(hit ? { at: hit.at } : {}) }
  })
  const mine = people.find(p => p.id === me.id)
  return {
    total: people.length, acked: people.filter(p => p.by === 'human').length,
    ...(mine ? { mine: mine.by } : {}), canAck: Boolean(mine) && mine.by !== 'human', people,
  }
}

export function reactionView(list = [], me) {
  const out = []
  for (const r of list) {
    let row = out.find(x => x.emoji === r.emoji)
    if (!row) out.push(row = { emoji: r.emoji, count: 0, mine: false, people: [] })
    row.count++
    if (r.id === me.id && r.by === 'human') row.mine = true
    row.people.push({ id: r.id, name: r.name, by: r.by, ...(r.agent ? { agent: r.agent } : {}) })
  }
  return out
}

/**
 * 已阅 by the person themself: recorded, their reminder for it cleared, work given to them no longer unread.
 * The caller has loaded this person's notices. False when nothing changed.
 */
function seenByPerson(d, a, m, me) {
  let changed = noteSeen(d, m, me, 'human')
  if (callSeen(m, me, true)) changed = true
  for (const n of d.notices) {
    if (n.user_id === me.id && n.message_id === m.id && !n.read_at) {
      n.read_at = now()
      changed = true
    }
  }
  const s = d.states.find(s => s.user_id === me.id && s.message_id === m.id && s.state === 'unread')
  if (s && a.canPost && !goalAgentTask(d, m, s)) {
    Object.assign(s, { state: 'read', updated_at: now() })
    changed = true
  }
  return changed
}

// A goal assignment has its own seat. Human acknowledgement clears the reminder, but only that seat's
// goal-wait may move the assignment from unread to read.
function goalAgentTask(d, m, state) {
  if (!m || m.kind !== 'task' || !state.agent || !d.goals?.length) return false
  return d.goals.some(goal => goal.state === 'running' && taskOfGoal(d, goal, m))
}

// A task belongs to a goal when it was handed out after the goal started, by its lead or by one of its seats.
function taskOfGoal(d, goal, m) {
  const start = d.messages.find(item => item.request_id === `goal-start:${goal.id}`)
  if (!(start ? Number(m.seq) > Number(start.seq) : +new Date(m.created_at) > +new Date(goal.created_at))) return false
  return m.from_id === goal.lead_user_id || (d.seats ?? []).some(seat =>
    seat.goal_id === goal.id && seat.user_id === m.from_id && seat.state !== 'left' && seat.state !== 'invited')
}

/**
 * The goal seat that owns this assignment, if one still does: a named Agent's job in a goal that is still on,
 * which that Agent has taken or is sitting in the goal waiting for. Nobody owns a job held for a seat that never
 * came (agent 'pending'), and once the goal has ended or run past its deadline no seat owns anything, so any of
 * the person's own AIs may then report it for them.
 */
function owningSeat(d, m, s) {
  if (!m || m.kind !== 'task' || !s.agent || s.agent === 'pending' || !active(s.state)) return null
  for (const goal of d.goals ?? []) {
    if (goal.state !== 'running' || +new Date(goal.expires_at) <= Date.now() || !taskOfGoal(d, goal, m)) continue
    const seated = (d.seats ?? []).some(seat => seat.goal_id === goal.id && seat.user_id === s.user_id &&
      seat.agent === s.agent && seat.state !== 'left' && seat.state !== 'invited')
    if (s.claimed_at || seated) return { goal, agent: s.agent }
  }
  return null
}

/** Records that this person, or their agent, has seen a message meant for them. False when there was nothing to add. */
function noteSeen(d, m, me, by, agent) {
  if (m.recalled_at || !audience(d, m).has(me.id)) return false
  const acks = marksOf(m).acks ?? []
  if (acks.some(x => x.id === me.id && x.by === by)) return false
  m.marks_json = { ...marksOf(m), acks: [...acks, {
    id: me.id, name: me.name, by, at: now().toISOString(), ...(agent ? { agent } : {}),
  }] }
  return true
}

// Carried on what send() answers, never shown: the apps a new message names, handed to them once it is written.
const APP_MENTIONS = Symbol('appMentions')
/** A file of a message as an app is told of it: which file, its name and size (its address is made when it is sent). */
const appFileView = file => ({ fileId: file.fileId, name: file.fileName ?? file.title ?? 'file', size: Number(file.fileSize) || 0 })
/** Where `@name` stands in the text, counted in characters (code points), so a program in any language finds it. */
export function mentionSpans(text, name) {
  const chars = [...String(text ?? '')], token = [...`@${name}`], spans = []
  for (let i = 0; i + token.length <= chars.length; i++) {
    if (token.every((char, k) => chars[i + k] === char)) { spans.push({ offset: i, length: token.length }); i += token.length - 1 }
  }
  return spans
}

function messageView(d, m, me, includeSeatJoined = false) {
  const people = d.states.filter(s => s.message_id === m.id).map(s => {
    const goal = includeSeatJoined && d.goals.find(item => item.state === 'running' && +new Date(item.expires_at) > Date.now())
    const joined = goal && d.seats.some(seat => seat.goal_id === goal.id && seat.state !== 'left' && seat.user_id === s.user_id && (seat.agent || '') === (s.agent || ''))
    return ({
    id: s.user_id, name: s.user_name, state: s.state, note: s.note,
    ...(s.agent ? {agent:s.agent} : {}),
    attachments: publicFiles(s.attachments_json), at: s.updated_at, ...(waitOfState(s) ? { wait: waitOfState(s) } : {}),
      ...(includeSeatJoined && s.agent && !joined ? { seatJoined: false } : {}),
  })})
  const count = status => people.filter(s => s.state === status).length
  const mine = people.find(s => s.id === me.id)?.state
  // What Dazi said, kept as an event, is put into words for this reader; a record from before shows its body as it was.
  const marks = marksOf(m), locale = readerLocale(me)
  const view = {
    id: m.id, seq: Number(m.seq), groupId: m.group_id, kind: m.kind, from: m.from_id === SYSTEM.id ? systemName(locale) : m.from_name, fromId: m.from_id,
    ...(m.from_agent ? {fromAgent:m.from_agent} : {}), mine: m.from_id === me.id, body: m.recalled_at ? '' : shownBody(locale, m),
    ...(m.reply_to_id ? {replyToId:m.reply_to_id} : {}), mentions: m.mentions_json,
    attachments: m.recalled_at ? [] : publicFiles(m.attachments_json), sentAt: m.created_at, recalled: Boolean(m.recalled_at),
  }
  if (!m.recalled_at) Object.assign(view, presenceView(marks, m.body))
  view.marks = { node: classifyNode(m).node, ...(marks.duty ? { duty: marks.duty } : {}),
    ...(marks.deliver ? { deliver: true } : {}), ...(marks.stuck ? { stuck: true } : {}) }
  if (marks.need) view.need = marks.need
  if (marks.noWait) view.noWait = true
  if (marks.returnTo) view.returnTo = marks.returnTo
  if (marks.reportMeta) view.reportMeta = { state: marks.reportMeta.state }
  if (marks.legacyLine) view.legacyLine = marks.legacyLine
  if (marks.laneTaskId) view.laneTaskId = marks.laneTaskId
  if (marks.laneReopenedThrough) view.laneReopenedThrough = marks.laneReopenedThrough
  if (marks.laneEnd) view.laneEnd = marks.laneEnd
  if (marks.laneAction) view.laneAction = marks.laneAction
  if (marks.reviewer) view.reviewer = marks.reviewer
  // Which of Dazi's own sentences the body is (its dictionary key: groups.event.reportDeclined …): a reader that
  // needs to know what was said, not only to show it, reads this rather than the words.
  if (isEvent(marks.event)) view.event = marks.event.type
  if (marks.app) view.fromApp = { id: marks.app.id, name: marks.app.name, avatar: marks.app.avatar ?? null }
  if (marks.bot) view.fromBot = { id: marks.bot.id, name: marks.bot.name }
  if (marks.card) view.card = marks.card
  if (marks.all) view.mentionsAll = true
  if (marks.apps?.length && !m.recalled_at) view.mentionApps = marks.apps.map(app => ({ id: app.id, name: app.name }))
  // The seat asks its person: decided when it was sent. callSeen: shown to that person; callDone: 已阅 or answered by them.
  if (marks.call && !m.recalled_at) Object.assign(view, { seatCall: true, callSeen: Boolean(marks.callSeen), callDone: Boolean(marks.callDone) })
  if (marks.verdict && !m.recalled_at) view.verdict = marks.verdict
  if (marks.nudge && !m.recalled_at) view.nudge = marks.nudge
  if (marks.pat) view.pat = marks.pat
  if (marks.urgent) view.urgent = true
  // 分道：上线前的老消息没有这几样，面板照旧画。
  if (marks.humanNotice) view.humanNotice = true
  if (marks.by) view.by = marks.by
  const normalizedSide = sideLane(m)
  view.lane = normalizedSide ? 'side' : 'main'
  // 本人和自己 AI 之间的哪一句（ask 等你定、answer 本人答它、follow AI 接着回）：面板据此在本人那边不折、把 answer 算人话。
  if (marks.own) view.ownTalk = marks.own
  const normalizedThread = normalizedSide && marks.discussionTask ? `task:${marks.discussionTask}` : marks.thread
  if (normalizedThread) view.thread = normalizedThread
  else if (m.reply_to_id || normalizedSide || view.marks.node !== 'process') {
    view.thread = laneThreadIdOf(m, new Map(d.messages.map(row => [row.id, row])))
  }
  if (marks.say && !m.recalled_at) view.say = marks.say
  else if (normalizedSide && !m.recalled_at) {
    const line = sayOf(marks.forPeople ? (forPeoplePart(m.body) || m.body) : m.body)
    if (line) view.say = line
  }
  if (marks.forPeople) view.forPeople = true
  if (marks.wait && !m.recalled_at) view.wait = marks.wait
  if (marks.options && !m.recalled_at) view.options = marks.options
  if (marks.goalEvent) view.goalEvent = marks.goalEvent
  if (marks.goalWhat) view.goalWhat = marks.goalWhat
  if (marks.goalSeat) view.goalSeat = marks.goalSeat
  if (marks.offlineReason) view.offlineReason = marks.offlineReason
  if (marks.decision) view.decision = marks.decision
  if (marks.forward && !m.recalled_at) view.forward = marks.forward
  // What Dazi itself said, and the conflict it said it about (事实冲突设计 7.8).
  if (m.from_id === SYSTEM.id) view.system = true
  if (marks.conflict) view.conflict = marks.conflict
  if (!m.recalled_at) Object.assign(view, riskMark(m.body))
  if (!m.recalled_at) {
    view.reactions = reactionView(marks.reactions, me)
    const receipt = receiptView(d, m, me)
    if (receipt) view.receipt = receipt
  }
  if (m.kind === 'task' && !m.recalled_at) {
    const openCount = people.filter(s => active(s.state)).length
    const settled = openCount === 0 && marks.settled?.outcome ? marks.settled : null
    view.task = {
      total: people.length, done: count('done'), declined: count('declined'), cancelled: count('cancelled'),
      working: count('working'), open: openCount, ...(mine ? {mine} : {}), people,
      ...(settled ? { settledOutcome: settled.outcome, settledAt: settled.at, ...(settled.note ? { settledNote: settled.note } : {}) } : {}),
    }
  }
  return view
}

const bool = v => [true, '1', 'true'].includes(v)
const prefOf = (d, id) => d.members.find(m => m.user_id === id)

function msgOf(d, id) {
  const m = d.messages.find(x => x.id === id && !x.recalled_at)
  if (!m) throw missing()
  return m
}

function settle(d) {
  const goalRunning = d.goals.some(goal => goal.state === 'running' && +new Date(goal.expires_at) > Date.now())
  if (goalRunning) { d.group.settled_at = null; return }
  const hadTasks = d.hasTasks || d.messages.some(m => m.kind === 'task')
  if (hadTasks && !d.states.some(s => active(s.state))) d.group.settled_at ??= now()
  else d.group.settled_at = null
}

function join(d, p, role) {
  const row = prefOf(d, p.id) || {}
  if (!row.user_id) d.members.push(row)
  Object.assign(row, {
    group_id: d.group.id, user_id: p.id, user_name: p.name, role,
    joined_at: now(), left_at: null, muted: 0, last_read_seq: 0,
  })
  return row
}

function notice(d, m, uid, kind, subject = null) {
  if (uid === m.from_id) return
  const existing = d.notices.find(n => n.user_id === uid && n.message_id === m.id && n.kind === kind)
  const row = {
    user_id: uid, message_id: m.id, message_seq: m.seq, group_id: d.group.id,
    kind, subject_id: subject, created_at: now(), read_at: null, held_by: null, held_at: null, announced_at: null,
  }
  if (existing) Object.assign(existing, row)
  else d.notices.push(row)
}

// shown: the seat questions the panel has actually put in front of the person (ids, loaded by the caller). Reading up to
// seq does not cover the others: an older question that never came on screen stays unseen.
function markRead(d, me, seq, canWork, shown = []) {
  const pref = prefOf(d, me.id) || join(d, me, 'project')
  let changed = seq > pref.last_read_seq
  pref.last_read_seq = Math.max(seq, pref.last_read_seq)
  for (const id of shown) {
    if (callSeen(d.messages.find(m => m.id === id), me)) changed = true
  }
  for (const n of d.notices) {
    if (n.user_id === me.id && n.message_seq <= seq && !n.read_at) {
      n.read_at = now()
      changed = true
    }
  }
  for (const s of d.states) {
    const message = d.messages.find(item => item.id === s.message_id)
    if (canWork && s.user_id === me.id && s.message_seq <= seq && s.state === 'unread' && !goalAgentTask(d, message, s)) {
      Object.assign(s, {state:'read', updated_at:now()})
      changed = true
    }
  }
  if (changed) d.group.rev++
}

export function createGroups({
  origins = null, presence, notifyReview,
  onStrongPokeAutoResolve = null,
  sendNudge = null,
  // 「轮到谁」账本（turn-ledger.mjs），没开就是 null：详情和列表里不带 turns，面板不出牌。
  turns = null,
  store, identity, accessible = async () => [], projectMembers, projectRosters, cards = async () => new Map(),
  projectById = null, shareRetryDelaysMs = [5, 10, 20, 40, 60].map(m => m * 60_000),
  shareRetryBudgetMs = 20_000,
  fileMeta, openFile, share, readEntry, rosterTtlMs = 0, accessTtlMs = 0, goalsEnabled = false, allowed = async () => true,
  notifyPersonal = null, speechRoundLimit = GOAL_SPEECH_ROUND_LIMIT, speechPerHourLimit = GOAL_SPEECH_PER_HOUR_LIMIT,
  // 每个 AI 席位每小时能标几条「这条给人看」（防回到刷屏，可配；Infinity＝不限）。
  forPeoplePerHour = FOR_PEOPLE_PER_HOUR,
  aiStreakLimit = GROUP_AI_STREAK_LIMIT,
  joinProject = null,
  // Whose AI is on duty for them now, by user id (duty.mjs): said with the people of a group. One lookup for all of them.
  onDuty = null, onDutyMessage = null, onUserEvent = null,
  // Apps someone in the group names with @ (third batch): listening(groupId, appIds) answers each as { id, name } or
  // refuses one that is not in the group or cannot hear; mentioned(event) hands the message to one app; inGroup(appId,
  // groupId) says whether it is still there. Only a message that names an app goes to it.
  appMentions = null,
}) {
  const hourlyLimit = limitInForce(speechPerHourLimit)
  const roundLimit = limitInForce(speechRoundLimit)
  const streakLimit = limitInForce(aiStreakLimit)
  // allowed: who groups are open to while they are being tried out by a few people. For everyone else the
  // feature reads as switched off: no list, no reminders, and handing a job to several people stays as it was.
  const unavailable = () => appError('GROUP_UNAVAILABLE', 503, null, { key: 'groups.unavailable.forYou' })
  function user(p) {
    if (p?.kind !== 'user') throw forbidden()
    return p
  }
  async function environment(me) {
    user(me)
    if (!await allowed(me)) throw unavailable()
    return new Map((await accessible(me)).map(r => [r.project.id, r]))
  }

  // Only polling may reuse access. Every operation on a group checks current permissions.
  const accessCache = new Map()
  const rosterCache = new Map()
  const hashes = new WeakMap()
  const taskSettledHooks = [], taskReopenedHooks = []
  function cached(cache, key) {
    const entry = cache.get(key)
    if (entry?.until > Date.now()) return entry.value
    cache.delete(key)
  }
  function remember(cache, key, value, ttl) {
    if (!ttl) return
    const time = Date.now()
    // Entries in each cache have the same TTL and are inserted in expiry order.
    for (const [k, entry] of cache) {
      if (entry.until > time) break
      cache.delete(k)
    }
    const entry = {value, until:time + ttl}
    cache.set(key, entry)
    value.catch(() => { if (cache.get(key) === entry) cache.delete(key) })
  }
  function rosterHash(project, members) {
    const prev = hashes.get(members)
    if (rosterTtlMs && prev?.name === project.name) return prev.hash
    const roles = members.map(p => [p.id, p.name, p.role]).sort((a, b) => a[0].localeCompare(b[0]))
    const hash = digest([project.name, roles])
    if (rosterTtlMs) hashes.set(members, { name: project.name, hash })
    return hash
  }
  async function loadRosters(env, projects) {
    env.rosters ??= new Map()
    const missing = []
    for (const project of projects) {
      if (env.rosters.has(project.id)) continue
      const members = cached(rosterCache, project.id)
      if (members) env.rosters.set(project.id, members)
      else missing.push(project)
    }
    if (!missing.length) return
    // Concurrent panels waiting on the same roster share the in-flight batch.
    const batch = projectRosters ? projectRosters(missing)
      : Promise.all(missing.map(async p => [p.id, await projectMembers(p)])).then(rows => new Map(rows))
    for (const p of missing) {
      const members = Promise.resolve(batch).then(lists => lists.get(p.id))
      env.rosters.set(p.id, members)
      remember(rosterCache, p.id, members, rosterTtlMs)
    }
    await Promise.all(missing.map(p => env.rosters.get(p.id)))
  }
  async function roster(env, project) {
    await loadRosters(env, [project])
    return env.rosters.get(project.id)
  }
  // The roster as it is this moment, past the cache: for the one write whose list of people is kept for good.
  async function projectGroupsPeople(projects) {
    const env = {}
    await loadRosters(env, projects)
    const versions = await store.projectVersions(projects.map(p => p.id))
    const groups = new Map(versions.map(group => [group.project_id, group]))
    const result = new Map()
    for (const project of projects) {
      const all = await env.rosters.get(project.id)
      if (!Array.isArray(all)) throw appError('GROUP_INVALID', 503, null, { key: 'groups.roster.unavailable' })
      const group = groups.get(project.id)
      result.set(project.id, { all, inside: group ? withoutRemoved(group, all) : all })
    }
    return result
  }
  async function freshRoster(project) {
    const members = projectRosters ? (await projectRosters([project])).get(project.id) : await projectMembers(project)
    if (!Array.isArray(members)) throw appError('GROUP_INVALID', 503, null, { key: 'groups.roster.unavailable' })
    return members
  }
  async function shareRosterHistory(d, members) {
    const entries = entryBindings(d).filter(row => row.items.some(f => f.uri))
    if (entries.length) {
      for (const person of members) await shareHistory(entries, person, { lenient: true })
    }
  }
  function pendingShareRetry(attempts) {
    return { attempts, nextAt: new Date(Date.now() + shareRetryDelaysMs[attempts]).toISOString() }
  }
  function clearShareRetry(group) {
    const { shareRetry, ...meta } = metaOf(group)
    if (shareRetry) group.meta_json = meta
  }
  async function reconcileRoster(d, project, members) {
    const token = rosterHash(project, members)
    if (token === d.group.roster_hash) return
    const meta = metaOf(d.group)
    await d.load({ attachments: !meta.shareRetry?.nextAt, allNotices: true })
    const eligible = new Map(members.map(p => [p.id, p.role]))
    for (const n of d.notices) {
      if (!eligible.has(n.user_id) || n.kind === 'task' && eligible.get(n.user_id) === 'viewer') {
        n.read_at ??= now()
      }
    }
    if (meta.shareRetry?.nextAt) {
      // 已排队的群由后台按新名单补，避免两边同时批准同一笔分享。
      d.group.meta_json = { ...meta, shareRetry: { attempts: 0, nextAt: now().toISOString() } }
    } else {
      try {
        await shareRosterHistory(d, members)
        clearShareRetry(d.group)
      } catch (e) {
        if (e !== SHARE_DEFERRED) throw e
        console.error('[groups] history shares put off: the knowledge base cannot be tagged now', JSON.stringify({ groupId: d.group.id, code: 'SHARE_TAG_FAILED', status: 503 }))
        d.group.meta_json = { ...meta, shareRetry: pendingShareRetry(0) }
      }
    }
    d.group.roster_hash = token
    d.group.rev++
  }
  // A message and several task seats can carry the same URI under the same message id.
  const historyBindingKey = row => JSON.stringify([row.mid, row.from.id, row.stateAgent ?? null])
  async function historyRetrySnapshot(d) {
    const { picked, removed, shareRetry } = metaOf(d.group)
    if (d.group.dissolved_at || !shareRetry?.nextAt || shareRetry.nextAt > now().toISOString()) return
    await d.load({ attachments: true })
    const entries = entryBindings(d).map(row => ({
      mid: row.mid, key: historyBindingKey(row), from: row.from,
      items: row.items.filter(item => item.uri).map(item => ({
        uri: item.uri, sharedWith: new Set(item.sharedWith), added: [],
      })),
    })).filter(row => row.items.length)
    return { id: d.group.id, rev: Number(d.group.rev), rosterHash: d.group.roster_hash,
      projectId: d.group.project_id, meta_json: { picked, removed }, retry: shareRetry, entries }
  }
  async function grantRetryShares(snapshot) {
    const project = snapshot.projectId && await projectById?.(snapshot.projectId)
    if (!project) return 'missing'
    const members = withoutRemoved(snapshot, await freshRoster(project))
    const deadline = Date.now() + shareRetryBudgetMs
    let attemptedShare = false
    for (const person of members) {
      for (const { from, items } of snapshot.entries) {
        for (const item of items) {
          if (item.sharedWith.has(person.id)) continue
          if (from.id !== person.id) {
            if (attemptedShare && Date.now() >= deadline) return 'budget'
            if (await store.goalRevision(snapshot.id) !== snapshot.rev) return 'stale'
            attemptedShare = true
            await grantHistoryItem(from, item.uri, person, true)
          }
          item.added.push(person.id)
          item.sharedWith.add(person.id)
        }
      }
    }
    return 'done'
  }
  async function mergeRetryShares(d, entries) {
    const granted = entries.filter(row => row.items.some(item => item.added.length))
    if (!granted.length) return false
    await d.load({ ids: [...new Set(granted.map(row => row.mid))] })
    const current = new Map(entryBindings(d).map(row => [historyBindingKey(row), row.items]))
    let changed = false
    for (const { key, items } of granted) {
      for (const item of current.get(key) ?? []) {
        for (const { uri, added } of items) {
          if (item.uri !== uri) continue
          const missing = added.filter(id => !item.sharedWith?.includes(id))
          if (missing.length) {
            item.sharedWith = [...(item.sharedWith ?? []), ...missing]
            changed = true
          }
        }
      }
    }
    return changed
  }
  async function saveHistoryRetry(d, snapshot, outcome) {
    const group = d.group, meta = metaOf(group), retry = meta.shareRetry
    if (group.dissolved_at) return
    let changed = await mergeRetryShares(d, snapshot.entries)
    let result
    // A roster reset can have the same attempts and millisecond as the due marker.
    if (group.roster_hash === snapshot.rosterHash && retry?.nextAt === snapshot.retry.nextAt && retry.attempts === snapshot.retry.attempts) {
      if (outcome === 'budget' || outcome === 'stale') {
        const nextAt = now().toISOString()
        if (nextAt !== retry.nextAt) {
          group.meta_json = { ...meta, shareRetry: { attempts: retry.attempts, nextAt } }
          changed = true
        }
        result = 'deferred'
      } else if (outcome === 'failed') {
        const attempts = retry.attempts + 1
        const exhausted = attempts >= shareRetryDelaysMs.length
        group.meta_json = { ...meta, shareRetry: exhausted ? { attempts, gaveUpAt: now().toISOString() } : pendingShareRetry(attempts) }
        changed = true
        result = exhausted ? 'gaveUp' : 'deferred'
      } else {
        clearShareRetry(group)
        changed = true
        if (outcome === 'done') result = 'done'
      }
    }
    if (changed) group.rev++
    return result
  }
  function logHistoryRetryError(groupId, e) {
    console.error('[groups] history share retry failed', JSON.stringify({ groupId, code: e?.code ?? null, status: e?.statusCode ?? null }))
  }
  async function retryHistoryShares({ limit = 5 } = {}) {
    const counts = { tried: 0, done: 0, deferred: 0, gaveUp: 0 }
    const ids = await store.shareRetryDue(now().toISOString(), limit)
    for (const groupId of ids) {
      try {
        // 群里有人说话也会让版本变：旧清单停下后马上按新快照接着补，一轮最多接 4 次，免得活跃的群总也补不完。
        let snapshot, outcome, result
        for (let pass = 0; pass < 4; pass++) {
          snapshot = await store.transaction(groupId, null, historyRetrySnapshot)
          if (!snapshot) break
          try {
            outcome = await grantRetryShares(snapshot)
          } catch (e) {
            if (e !== SHARE_DEFERRED) logHistoryRetryError(groupId, e)
            outcome = 'failed'
          }
          result = await store.transaction(groupId, null, d => saveHistoryRetry(d, snapshot, outcome))
          if (outcome !== 'stale' || result !== 'deferred') break
        }
        if (!snapshot || !result) continue
        counts.tried++
        counts[result]++
        if (result === 'gaveUp') console.error('[groups] history shares given up after retries', JSON.stringify({ groupId, attempts: snapshot.retry.attempts + 1 }))
      } catch (e) {
        logHistoryRetryError(groupId, e)
      }
    }
    return counts
  }
  async function syncProjectGroups(env) {
    const projects = await store.projectVersions([...env.keys()])
    await loadRosters(env, projects.map(row => env.get(row.project_id).project))
    for (const row of projects) {
      const project = env.get(row.project_id).project
      if (row.roster_hash === rosterHash(project, withoutRemoved(row, await roster(env, project)))) continue
      await store.transaction(row.id, null, async d => {
        const members = withoutRemoved(d.group, await roster(env, project))
        // A newer request may already have reconciled this group while we waited for its lock.
        if (!d.group.dissolved_at && d.group.roster_hash !== rosterHash(project, members)) {
          await reconcileRoster(d, project, members)
          await d.load({ goal: true })
          const current = new Set(members.map(member => member.id))
          const departed = d.seats.filter(seat => seat.state !== 'left' && !current.has(seat.user_id)).map(seat => seat.user_id)
          await closeRemovedGoalSeats(d, [...new Set(departed)])
        }
      })
    }
  }
  function canDissolve(g, role, uid) {
    return !g.archived_at && role === 'owner' &&
      (g.kind === 'topic' || g.created_by !== SYSTEM.id && g.created_by === uid)
  }
  async function access(d, me, env, withMembers = true, discussion = false) {
    const g = d.group
    if (g.dissolved_at) {
      if (g.dissolved_by === me.id || metaOf(g).dissolved?.members?.some(p => p.id === me.id)) throw appError('GROUP_DISSOLVED', 404)
      throw missing()
    }
    const project = env.get(g.project_id)
    // A project's group is for those who reach the project now. Whoever read it once has a row of their own on it (what
    // they last read, whether they muted it); that row is not a way in once they have left the project.
    if (g.project_id && !project) throw discussion ? groupDiscussionForbidden() : missing()
    const allMembers = project ? await (discussion ? freshRoster(project.project) : roster(env, project.project)) : d.members.filter(m => !m.left_at).map(m => ({
      id: m.user_id,
      name: m.user_name,
      role: m.role
    }))
    const members = project ? withoutRemoved(g, allMembers) : allMembers
    const person = members.find(member => member.id === me.id)
    const role = project ? project.role : person?.role
    if (!role || project && !person) throw discussion ? groupDiscussionForbidden() : missing()
    if (!withMembers) return { role, canPost: role !== 'viewer' && !g.archived_at }
    if (project) await reconcileRoster(d, project.project, members)
    return { role, project: project?.project, members, ...(project ? { roster: allMembers } : {}), canPost: role !== 'viewer' && !g.archived_at }
  }
  // Use the membership that authorized the write. In MySQL the message and its duty items commit together.
  async function captureMessages(d, a, after, connection, sent) {
    if (!onDutyMessage || d.group.last_seq <= after || isDutyGroup(d.group, d.group.created_by)) return
    for (const m of d.messages.filter(m => m.seq > after)) {
      if (m.from_id === SYSTEM.id || marksOf(m).goalEvent || /^(app|bot):/.test(m.from_id)) continue
      const assignments = d.states.filter(s => s.message_id === m.id)
      // Seat checks need goal history only when a duty would otherwise take an agent-specific task.
      const seatOwners = assignments.filter(s => s.agent)
      const parent = m.reply_to_id && d.messages.find(p => p.id === m.reply_to_id)
      const event = { source: 'group', id: m.id, body: m.body, from: m.from_id, name: m.from_name, agent: m.from_agent,
        // What a duty itself said (a reply, one of its fixed answers) is nobody's duty item.
        duty: Boolean(marksOf(m).duty), selfDuty: m.selfDuty === true,
        groupId: d.group.id, groupName: d.group.name, seq: m.seq, members: (a.members || []).map(p => p.id),
        mentions: m.dutyMentions || m.mentions_json.map(p => p.id), tasks: assignments.map(s => s.user_id),
        seatOwns: async id => {
          if (!seatOwners.some(s => s.user_id === id)) return false
          await d.load?.({ goal: true })
          return assignments.filter(s => s.user_id === id).every(s => goalAgentTask(d, m, s))
        },
        parent: m.reply_to_id, parentOwner: parent?.from_id, urgent: marksOf(m).urgent, at: m.created_at, side: sideLane(m),
        thread: async () => {
          let root = m
          while (root.reply_to_id) {
            await d.load?.({ ids: [root.reply_to_id] })
            const prior = d.messages.find(p => p.id === root.reply_to_id)
            if (!prior || prior.seq >= root.seq) break
            root = prior
          }
          return root.id
        },
      }
      const record = async () => {
        const updated = await onDutyMessage(event, d.connection || connection)
        if (updated === true && assignments.length && sent?.id === m.id) {
          // The capped receipt changed the assignment in another group draft, on the same connection in MySQL.
          const states = await d.savedTaskStates(m.id)
          sent.task = messageView({ ...d, states }, m, { id: m.from_id }, seatOwners.length > 0).task
        }
      }
      if (d.afterCommit) d.afterCommit(record, assignments.length ? m.id : null)
      // A capped duty can mark the new assignment immediately. Its rows must be visible on this connection first.
      else if (assignments.length && d.afterWrite) d.afterWrite(record)
      else await record()
    }
  }
  async function readGroup(me, id, fn) {
    if (me?.kind !== 'user') throw missing()
    const env = await environment(me)
    return store.readGroup(id, async d => {
      const permissions = await access(d, me, env, false)
      return fn(d, permissions)
    })
  }
  async function withGroup(me, id, fn, env, withMembers = true, connection, discussion = false) {
    if (me?.kind !== 'user') throw missing()
    env ??= await environment(me)
    return store.transaction(id, null, async d => {
      const a = await access(d, me, env, withMembers, discussion)
      const after = d.group.last_seq
      const result = await fn(d, a)
      if (d.group.last_seq > after && store.wakeLane) {
        for (const m of d.messages.filter(m => m.seq > after && !m.recalled_at && !marksOf(m).nudge)) {
          const users = laneWakeTargets(d, m)
          const thread = marksOf(m).discussionTask ? `task:${marksOf(m).discussionTask}` : marksOf(m).thread
          if (users.size && thread) await store.wakeLane(id, thread, [...users], m.seq, d.connection)
        }
      }
      if (onDutyMessage) await captureMessages(d, a, after, connection, result?.message)
      if (onUserEvent && d.group.last_seq > after && !d.group.archived_at && !isDutyGroup(d.group, d.group.created_by)) {
        const activeMembers = new Set((a.members || []).map(p => p.id).filter(Boolean))
        for (const m of d.messages.filter(m => m.seq > after && !m.recalled_at)) {
          if (m.from_id === SYSTEM.id || marksOf(m).goalEvent || /^(app|bot):/.test(m.from_id)) continue
          const assignments = d.states.filter(s => s.message_id === m.id)
          const mentions = new Set((m.mentions_json || []).map(p => p.id).filter(Boolean))
          const assignees = new Set(assignments.map(s => s.user_id).filter(Boolean))
          const parent = m.reply_to_id ? d.messages.find(p => p.id === m.reply_to_id) : null
          const targets = new Set([...mentions, ...assignees, ...(parent?.from_id ? [parent.from_id] : [])])
          targets.delete(m.from_id)
          for (const uid of targets) {
            if (!activeMembers.has(uid)) continue
            try {
              onUserEvent(uid, {
                type: 'group.mention',
                messageId: m.id,
                groupId: d.group.id,
                groupName: d.group.name,
                fromId: m.from_id,
                fromName: m.from_name,
                body: m.body ?? '',
                sentAt: m.created_at,
                replyToId: m.reply_to_id ?? null,
                isTask: assignees.has(uid),
                isMention: mentions.has(uid),
                muted: Boolean(prefOf(d, uid)?.muted),
              })
            } catch { /* best effort */ }
          }
        }
      }
      return result
    }, connection)
  }
  async function each(me, fn, { withMembers = true, candidates, env } = {}) {
    env ??= await environment(me)
    const out = []
    const visible = await store.visible(me.id, [...env.keys()], candidates)
    for (const id of visible) {
      try {
        out.push(await withGroup(me, id, fn, env, withMembers))
      } catch (e) {
        if (!['GROUP_NOT_FOUND','GROUP_DISSOLVED'].includes(e.code)) throw e
      }
    }
    return out
  }

  // `locale`: the reader's language, for what Dazi itself made or said (its name, the lines it pinned).
  function groupView(g, role, project, uid, activity, locale = DEFAULT_LOCALE) {
    return {
      id: g.id,
      name: g.name,
      kind: g.kind,
      ...(project ? { project: { id: project.id, name: project.name } } : {}),
      // A project group that holds only the people let into it, not everyone the project reaches (pickedOf).
      ...(project && pickedOf(g) ? { pickedOnly: true } : {}),
      purpose: g.purpose,
      createdBy: { id: g.created_by, name: g.created_by === SYSTEM.id ? systemName(locale) : g.created_name },
      myRole: role,
      canAddMembers: !g.archived_at && role !== 'viewer' && !dutyOrigin(g) && (role === 'owner' || metaOf(g).inviteManagersOnly !== true),
      ...(!dutyOrigin(g) ? { inviteManagersOnly: metaOf(g).inviteManagersOnly === true } : {}),
      canDissolve: canDissolve(g, role, uid),
      canTransfer: g.kind === 'topic' && role === 'owner' && !g.archived_at,
      canPost: role !== 'viewer' && !g.archived_at,
      settled: Boolean(g.settled_at),
      archived: Boolean(g.archived_at),
      ...(metaOf(g).avatar ? { avatar: metaOf(g).avatar } : {}),
      canPin: canPin(g, role),
      pins: pinViews(g, locale),
      ...(metaOf(g).announcement ? { announcementPreview: [...metaOf(g).announcement.body].slice(0, 90).join('') } : {}),
      // The group this person's own duty runs in: the panel keeps it out of the list of conversations.
      ...(isDutyGroup(g, uid) ? { duty: true } : {}),
      ...activity,
    }
  }
  const firstFaces = people => people.slice(0, 4).map(({ id, name }) => ({ id, name }))
  // The faces a group without a picture of its own is drawn from. Looked up outside the group's lock.
  async function withFaces(list) {
    const people = new Map(list.flatMap(g => g.faces ?? []).map(p => [p.id, p]))
    if (!people.size) return
    const profiles = await cards([...people.values()])
    for (const g of list) g.faces = (g.faces ?? []).map(p => ({ ...p, avatar: profiles.get(p.id)?.avatar ?? '' }))
  }
  async function withSummaryDetails(list) {
    const counts = await store.resourceCounts(list.map(g => g.id))
    for (const g of list) g.filesCount = counts.get(g.id) ?? 0
    await withFaces(list)
  }
  async function summary(d, a, me) {
    await d.load({ noticesFor: me.id })
    const unread = await d.countUnread(me.id, prefOf(d, me.id)?.last_read_seq ?? 0), locale = readerLocale(me)
    const stats = activity(d, me.id, unread, await d.countCalls(me.id), locale, me.name)
    if (d.remind) {
      const remind = await d.remind(me.id, me.name, locale)
      if (remind) stats.remind = remind
      else delete stats.remind
    }
    return groupView(d.group, a.role, a.project, me.id, {
      memberCount: a.members.length,
      faces: firstFaces(a.members),
      ...stats
    }, locale)
  }
  // An agent's light touches are meant to be rare: a handful a day in one group, counted on the group itself.
  function spendAgentTouch(d, me) {
    const day = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
    const light = Object.fromEntries(Object.entries(metaOf(d.group).light ?? {}).filter(([, v]) => v.day === day))
    const used = light[me.id]?.n ?? 0
    if (used >= AGENT_LIGHT_PER_DAY) throw tooOften('groups.light.agentDaily')
    light[me.id] = { day, n: used + 1 }
    d.group.meta_json = { ...metaOf(d.group), light }
  }
  async function resolvePeople(values) {
    const out = []
    for (const id of ids(values, 50)) {
      const p = await identity.getUser(id)
      if (!p || p.disabled) throw err('groups.invalid.memberGone')
      // Someone the feature is not open to would be reminded of a group they cannot open.
      if (!await allowed({ kind: 'user', id: p.id, name: p.name })) throw err('groups.invalid.memberNotOpen', { name: p.name })
      out.push({ id: p.id, name: p.name })
    }
    return out
  }

  function requiredMembers(a, values, limit, write = false) {
    return ids(values, limit).map(id => {
      const p = a.members.find(x => x.id === id)
      if (!p || write && p.role === 'viewer') throw err('groups.invalid.notAssignable')
      return { id: p.id, name: p.name }
    })
  }
  async function requiredAssignees(d, a, me, values = [], kind = 'message') {
    if (!Array.isArray(values)) return requiredMembers(a, values, 49, true)
    if (!goalsEnabled) return requiredMembers(a, values, 49, true)
    await d.load({goal: true})
    const goal = d.goals.find(g => g.state === 'running' && +new Date(g.expires_at) > Date.now())
    if (!goal) {
      if (values.some(value => typeof value !== 'string')) throw appError('GOAL_FORBIDDEN', 403, null, { key: 'groups.goal.notRunning' })
      return requiredMembers(a, values, 49, true)
    }
    const participant = goal.lead_user_id === me.id || d.seats.some(seat => seat.goal_id === goal.id && seat.user_id === me.id && seat.state === 'standby')
    if (goal.lead_user_id !== me.id && values.some(value => typeof value !== 'string')) throw appError('GOAL_FORBIDDEN', 403, null, { key: 'groups.goal.leadOnlyAgent' })
    if (kind === 'task' && participant && goal.lead_user_id !== me.id) throw appError('GOAL_FORBIDDEN', 403, null, { key: 'groups.goal.leadOnlyTask' })
    if (goal.lead_user_id !== me.id) return requiredMembers(a, values, 49, true)
    // Handing a job to one agent of a person wakes a seat that waits unattended. In phase one only the person whose
    // goal it is may do that; it also keeps everyone goals are not open to from writing rows that carry an agent.
    if (!goal || goal.lead_user_id !== me.id) throw appError('GOAL_FORBIDDEN', 403, null, { key: 'groups.goal.starterOnlyAgent' })
    const people = new Map()
    const seats = d.seats.filter(s => s.goal_id === goal.id && s.state === 'standby')
    for (const value of values) {
      const item = typeof value === 'string' ? {id: value} : value
      fields(item, ['id', 'agent'])
      const [person] = requiredMembers(a, [item.id], 1, true)
      const personSeats = d.seats.filter(seat => seat.goal_id === goal.id && seat.user_id === person.id && seat.state !== 'left')
      // 保留第一期的预先派活兼容性：首脑可以先把活排给尚未登记的成员，成员接受邀请或登记后再取走。
      if (!personSeats.length) {
        if (person.id !== me.id && !personSeats.some(seat => seat.state === 'invited')) throw err('groups.goal.notParticipant', { name: person.name })
        person.agent = typeof value === 'string' ? '' : item.agent
        people.set(JSON.stringify([person.id, person.agent]), person)
        continue
      }
      if ('agent' in item) {
        if (typeof item.agent !== 'string' || !item.agent.trim()) throw err('groups.goal.agentMissing')
        if (!['claude', 'codex', 'antigravity', 'dsh', 'workbuddy'].includes(item.agent)) throw err('groups.goal.agentUnknown', { agent: item.agent })
        if (!personSeats.some(seat => seat.agent === item.agent || seat.state === 'invited') && person.id !== me.id) throw err('groups.goal.noSeat', { name: person.name, agent: item.agent })
        person.agent = item.agent
      } else {
        const latest = personSeats.sort((x, y) => +new Date(y.seen_at) - +new Date(x.seen_at) || Number(y.joined_seq || 0) - Number(x.joined_seq || 0))[0]
        person.agent = latest.agent
      }
      people.set(JSON.stringify([person.id, person.agent]), person)
    }
    if (people.size > 49) throw err('groups.goal.tooManySeats', { count: 49 })
    return [...people.values()]
  }
  const speechMarks = message => {
    const marks = marksOf(message)
    return typeof marks === 'string' ? (() => { try { return JSON.parse(marks) } catch { return {} } })() : marks
  }
  const runningGoalFor = (d, me, agent) => {
    const goal = d.goals.find(item => item.state === 'running' && +new Date(item.expires_at) > Date.now())
    if (!goal) return null
    const seat = d.seats.find(item => item.goal_id === goal.id && item.user_id === me.id && item.agent === agent && item.state === 'standby')
    return seat ? { goal, seat } : null
  }
  const goalStartSeq = (d, goal) => Number(d.messages.find(item => item.request_id === `goal-start:${goal.id}`)?.seq ?? 0)
  const goalMessage = (d, goal, message, startSeq = goalStartSeq(d, goal)) => {
    if (Number(message.seq) <= startSeq) return false
    return message.from_id === goal.lead_user_id || d.seats.some(item => item.goal_id === goal.id && item.user_id === message.from_id && item.state === 'standby')
  }
  function seatRef(id, name, agent) {
    return { id, name, agent }
  }
  function uniqueSeats(seats) {
    return [...new Map(seats.filter(item => item?.id).map(item => [`${item.id}:${item.agent || '*'}`, item])).values()]
  }
  async function conversationTarget(d, goal, me, agent, input, mentioned) {
    const accepted = d.seats.filter(item => item.goal_id === goal.id && item.state === 'standby' &&
      (item.user_id !== me.id || item.agent !== agent))
    const allAccepted = d.seats.filter(item => item.goal_id === goal.id && item.state === 'standby')
    const parent = input.replyToId && d.messages.find(item => item.id === input.replyToId)
    if (parent?.from_agent) {
      const seat = allAccepted.find(item => item.user_id === parent.from_id && item.agent === parent.from_agent)
      if (seat) {
        const prior = speechMarks(parent).goalSpeech
        return {
          target: { id: parent.from_id, name: parent.from_name, agent: parent.from_agent },
          thread: prior?.thread || `root:${parent.id}`,
        }
      }
    }
    const person = mentioned.find(item => accepted.some(seat => seat.user_id === item.id))
    if (!person) return null
    const seat = accepted.find(item => item.user_id === person.id)
    return {
      target: { id: person.id, name: person.name, agent: seat?.agent || '*' },
      thread: `pair:${threadKey(me, agent, { id: person.id, agent: seat?.agent || '*' })}`,
    }
  }
  const threadKey = (me, agent, target) => [`${me.id}:${agent}`, `${target.id}:${target.agent || '*'}`].sort().join('|')
  const emptyGoalSpeech = goal => ({
    goalId: goal.id,
    epoch: 0,
    tick: 0,
    threads: {},
    blocked: [],
    quotaNotices: {},
  })
  const guardMeta = (d, goal) => {
    const meta = metaOf(d.group)
    const stored = meta.goalSpeech
    // Speech accounting belongs to one running goal. Old group-level ledgers must never
    // affect a newly started goal in the same group.
    const goalSpeech = stored?.goalId === goal.id ? {
      goalId: goal.id,
      epoch: Number(stored.epoch || 0),
      // Never behind a conversation's own `last`: a ledger written without tick (an older build) carries on from there.
      tick: Math.max(Number(stored.tick || 0), ...Object.values(stored.threads || {}).map(entry => Number(entry?.last || 0))),
      threads: stored.threads || {},
      blocked: stored.blocked || [],
      quotaNotices: stored.quotaNotices || {},
    } : emptyGoalSpeech(goal)
    const quotaNotices = Object.fromEntries(Object.entries(goalSpeech.quotaNotices || {})
      .filter(([, at]) => Date.now() - Number(at) < GOAL_SPEECH_WINDOW_MS))
    return {
      ...meta,
      goalSpeech: {
        ...goalSpeech,
        threads: { ...(goalSpeech.threads || {}) },
        blocked: [...(goalSpeech.blocked || [])],
        quotaNotices,
      }
    }
  }
  const persistGoalSpeech = (d, meta) => {
    d.group.meta_json = { ...metaOf(d.group), goalSpeech: meta.goalSpeech }
  }
  const clearGoalSpeechThreads = async (d, actor = {}) => {
    await d.load({ goal: true })
    const goal = d.goals.find(item => item.state === 'running' && +new Date(item.expires_at) > Date.now())
    if (!goal) return
    if (actor.message) await d.load({ request: { from: goal.lead_user_id, id: `goal-start:${goal.id}` } })
    const participant = actor.userId === goal.lead_user_id || d.seats.some(seat => seat.goal_id === goal.id &&
      seat.user_id === actor.userId && seat.state === 'standby')
    const progress = actor.message ? goalMessage(d, goal, actor.message) : participant
    if (!progress) return
    const current = guardMeta(d, goal).goalSpeech
    current.epoch = Number(current.epoch || 0) + 1
    current.threads = {}
    d.group.meta_json = { ...metaOf(d.group), goalSpeech: current }
  }
  // Past the limit, the conversation just spoken in stays, then those spoken (or refused) in most recently. One dropped has
  // been quiet while that many others went on; if it comes back its rounds start again. (Keeping those with the most
  // rounds instead dropped a new conversation the moment it was written once the limit was full, so its rounds never
  // added up; with no hourly limit there is nothing else to stop two seats going round in it.) "Recently" is `last`, the
  // goal's own count of speech (goalSpeech.tick), not the clock, so a clock set back changes nothing. Entries kept before
  // `last` was written count as the oldest.
  const touchThread = (goalSpeech, entry) => {
    goalSpeech.tick = Number(goalSpeech.tick || 0) + 1
    entry.last = goalSpeech.tick
  }
  function rememberThread(meta, thread, entry) {
    const threads = { ...(meta.goalSpeech.threads || {}), [thread]: entry }
    const keys = Object.keys(threads)
    if (keys.length > GOAL_SPEECH_THREAD_LIMIT) {
      const others = keys.filter(key => key !== thread).sort((a, b) => Number(threads[b].last || 0) - Number(threads[a].last || 0))
      const keep = [thread, ...others.slice(0, GOAL_SPEECH_THREAD_LIMIT - 1)]
      meta.goalSpeech.threads = Object.fromEntries(keep.map(key => [key, threads[key]]))
      return
    }
    meta.goalSpeech.threads = threads
  }
  async function notifyGuard(meta, d, goal, people, body, request) {
    let success = true
    for (const person of [...new Map(people.map(item => [item.id, item])).values()]) {
      const key = `${request}:${person.id}`
      if (notifyPersonal) {
        try {
          await notifyPersonal(person, body, key)
        } catch (error) {
          console.error('[groups] goal speech notification failed', error)
          success = false
          continue
        }
      }
    }
    return success
  }
  async function loadSeatSpeech(d, goal, nowMs) {
    // Loading the start marker makes the activity window exclude messages that
    // predate this goal, even when timestamps share the same millisecond.
    await d.load({ request: { from: goal.lead_user_id, id: `goal-start:${goal.id}` } })
    // Whether a message belongs to this goal is decided by its order after the start marker, not by the
    // clock. If the server clock steps back after the goal starts, later messages carry earlier timestamps
    // than the goal itself, and a created_at >= goal start bound would silently drop them from the quota.
    // Only without a start marker does the goal's own timestamp stand in as the boundary.
    const windowStart = nowMs - GOAL_SPEECH_WINDOW_MS
    const startSeq = goalStartSeq(d, goal)
    const since = new Date(startSeq ? windowStart : Math.max(+new Date(goal.created_at), windowStart))
    const recentRows = await d.load({ goalActivity: { since, countOnly: true } })
    const bySeat = new Map()
    for (const message of recentRows) {
      if (!goalMessage(d, goal, message, startSeq)) continue
      const key = `${message.from_id}:${message.from_agent}`
      const stats = bySeat.get(key) || { count: 0, firstAt: Infinity }
      stats.count++
      stats.firstAt = Math.min(stats.firstAt, +new Date(message.created_at))
      bySeat.set(key, stats)
    }
    return (userId, agent) => bySeat.get(`${userId}:${agent}`) || { count: 0 }
  }
  // The run of AI messages in a group with nobody saying a word in between (meta_json.aiStreak: { count, since: the seq
  // of its first message, owners: [{ id, name }] whose AIs spoke in it }). Whose hand it was is what the lanes go by
  // (marks_json.by, routeMessage): the panel is a person, anything else is their AI, named or not. An AI's message adds
  // one; a person's ends it, so only a word in the panel lets the AIs go on: one sent by hand on the command line counts
  // as the AI's. What the system, an app or a bot says, a goal's own events, a dissolution, and a decision's reminder and
  // result (said for whoever asked, by them or their AI) do neither: byOf calls them all an agent's, so they are set
  // aside first. Kept only while there is a limit: with none, a count left from before is dropped, so one turned on
  // again starts from nothing.
  function trackAiStreak(d, me, m) {
    const meta = metaOf(d.group)
    if (streakLimit === null) {
      if (meta.aiStreak) {
        const { aiStreak, ...rest } = meta
        d.group.meta_json = rest
      }
      return
    }
    const marks = marksObject(m)
    if (me.id === SYSTEM.id || /^(app|bot):/.test(me.id) || marks.goalEvent || marks.dissolved || marks.decision?.nudge ||
      marks.decision?.result) return
    if (marks.by === 'agent') {
      const prior = meta.aiStreak
      const owners = prior?.owners ?? []
      d.group.meta_json = { ...meta, aiStreak: { count: Number(prior?.count || 0) + 1, since: prior?.since ?? m.seq,
        owners: owners.some(o => o.id === me.id) ? owners : [...owners, { id: me.id, name: me.name }] } }
      return
    }
    if (!meta.aiStreak) return
    const { aiStreak, ...rest } = meta
    d.group.meta_json = rest
  }
  // Before an AI says anything more in a group whose run of AI messages has reached the limit: the people whose AIs
  // spoke in that run, and the one whose AI is speaking now, are told once each for the run (the request id, fixed in
  // length whatever the ids, holds it to one; one that failed is tried again the next time); then it is refused. Not
  // held: reports (a job handed out is closed by one), and what an AI on duty says (duty-items.mjs): it answers only
  // what came in, one answer to each, and two duties never answer each other, so with the other AIs held it cannot keep
  // a loop going; held, a duty's handing a question to its person would be undone with it.
  async function holdAiStreak(d, me) {
    if (streakLimit === null) return
    const streak = metaOf(d.group).aiStreak
    if (!streak || Number(streak.count || 0) < streakLimit) return
    const body = systemEvent('groups.lanes.pauseNotice', { group: d.group.name, count: streak.count })
    for (const person of new Map([...(streak.owners ?? []), { id: me.id, name: me.name }].map(p => [p.id, p])).values()) {
      if (!notifyPersonal) break
      try {
        await notifyPersonal(person, body, `group-ai-pause:${digest([d.group.id, streak.since, person.id])}`)
      } catch (error) {
        console.error('[groups] group AI pause notification failed', error)
      }
    }
    throw appError('GROUP_AI_PAUSED', 429, { count: streak.count })
  }
  async function guardAgentSpeech(d, a, me, input, via, agent, kind, mentioned, preview = false) {
    if (via === 'human' || !agent || !goalsEnabled) return null
    await d.load({ goal: true })
    const context = runningGoalFor(d, me, agent)
    if (!context) return null
    const { goal, seat } = context
    // Kept count of only while there is a limit on rounds. With none, what was counted before is dropped whenever a seat
    // speaks, whatever it says, as a person's word drops it (a new epoch, so a notice already sent is not taken for this
    // one): turned on again, every conversation starts from nothing.
    if (roundLimit === null) {
      const stale = guardMeta(d, goal)
      if (Object.keys(stale.goalSpeech.threads || {}).length) {
        stale.goalSpeech.epoch = Number(stale.goalSpeech.epoch || 0) + 1
        stale.goalSpeech.threads = {}
        if (!preview) persistGoalSpeech(d, stale)
      }
    }
    const conversation = kind === 'message' ? await conversationTarget(d, goal, me, agent, input, mentioned) : null
    if (kind !== 'task' && !conversation) return null
    const nowMs = Date.now()
    // Counted only when there is an hourly limit to count against.
    const recent = hourlyLimit !== null ? (await loadSeatSpeech(d, goal, nowMs))(me.id, agent) : { count: 0 }
    const meta = guardMeta(d, goal)
    const speech = kind === 'task'
      ? { kind: 'task' }
      : { kind: 'conversation', thread: conversation.thread }
    if (hourlyLimit !== null && recent.count >= hourlyLimit) {
      // The time as it always read in Chinese (China's clock), in the words of the one refused.
      const nextAt = new Date(recent.firstAt + GOAL_SPEECH_WINDOW_MS).toLocaleString(readerLocale(me), { timeZone: 'Asia/Shanghai' })
      const request = `goal-speech-limit:${goal.id}:${me.id}:${agent}:${Math.floor(nowMs / GOAL_SPEECH_WINDOW_MS)}`
      const blockedEntry = { goalId: goal.id, userId: me.id, agent, at: nowMs, kind: 'quota', request }
      const seatKey = `${goal.id}:${me.id}:${agent}`
      const lastNotice = Number(meta.goalSpeech.quotaNotices?.[seatKey] || 0)
      let noticeSent = false
      if (nowMs - lastNotice >= GOAL_SPEECH_WINDOW_MS) {
        const sent = await notifyGuard(meta, d, goal, [{ id: me.id, name: me.name }],
          systemEvent('groups.event.speechLimit', { title: goal.title, name: me.name, agent, count: recent.count }),
          request)
        noticeSent = sent
        if (sent) meta.goalSpeech.quotaNotices = { ...(meta.goalSpeech.quotaNotices || {}), [seatKey]: nowMs }
      }
      const error = appError('GOAL_SPEECH_LIMIT', 429, { count: recent.count, at: nextAt })
      error.goalGuardMeta = { goalId: goal.id, quota: { seatKey, at: nowMs, epoch: Number(meta.goalSpeech.epoch || 0), noticeSent, request, blockedEntry } }
      throw error
    }
    if (speech.kind === 'conversation' && roundLimit !== null) {
      const key = speech.thread
      const previous = meta.goalSpeech.threads[key] || { count: 0, seats: [], noticed: false }
      const participants = uniqueSeats([
        ...previous.seats,
        seatRef(me.id, me.name, agent),
        seatRef(conversation.target.id, conversation.target.name, conversation.target.agent)
      ])
      if (Number(previous.count || 0) >= roundLimit * 2) {
        const request = `goal-speech-round:${goal.id}:${digest([key, meta.goalSpeech.epoch || 0])}`
        const blockedEntry = { goalId: goal.id, userId: me.id, agent, at: nowMs, kind: 'round', thread: key, request }
        let noticeSent = Boolean(previous.noticed)
        if (!previous.noticed) {
          noticeSent = await notifyGuard(meta, d, goal, participants,
            systemEvent('groups.event.speechRounds', { rounds: roundLimit, title: goal.title, seats: list(participants.map(item => item.name), 'names') }),
            request)
        }
        const error = appError('GOAL_SPEECH_ROUNDS', 429, { rounds: roundLimit })
        error.goalGuardMeta = {
          goalId: goal.id,
          round: { thread: key, epoch: Number(meta.goalSpeech.epoch || 0), noticeSent, request, blockedEntry }
        }
        throw error
      }
      const entry = {
        count: Number(previous.count || 0) + 1,
        seats: participants,
        noticed: Boolean(previous.noticed),
      }
      touchThread(meta.goalSpeech, entry)
      rememberThread(meta, key, entry)
      if (!preview) persistGoalSpeech(d, meta)
    }
    return speech
  }
  async function prepare(me, members, items = []) {
    if (!Array.isArray(items) || items.length > 10) throw err('groups.invalid.tooManyFiles')
    const out = []
    // Validate the whole attachment list before granting the first recipient access.
    for (const item of items) {
      fields(item, ['fileId', 'uri'])
      if (Object.keys(item).length !== 1) throw err('groups.invalid.attachment')
      if (item.fileId) {
        if (typeof item.fileId !== 'string' || !await store.owns(me.id, item.fileId)) throw missing()
        out.push(await fileMeta(item.fileId))
      } else {
        const uri = string(item.uri, 2048, true)
        const entry = await readEntry(me, uri, { sharing: true })
        out.push({ uri: entry.uri ?? uri, title: entry.title ?? uri.split('/').at(-1) })
      }
    }
    return finishSharing(me, members, out)
  }
  async function finishSharing(me, members, out) {
    for (const item of out.filter(f => f.uri)) {
      item.sharedWith ??= [me.id]
      for (const person of members) {
        if (item.sharedWith.includes(person.id)) continue
        const shared = await share(me, item.uri, person)
        item.uri = shared.uri ?? item.uri
        item.title = shared.title ?? item.title
        if (shared.project) item.project = shared.project
        item.sharedWith.push(person.id)
      }
    }
    return out
  }
  async function writeWithFiles(me, id, items, operation, connection) {
    let prepared = []
    if (Array.isArray(items) && items.length) {
      const check = await withGroup(me, id, (d, a) => operation(d, a, true), undefined, true, connection, Boolean(connection))
      if (!check.members) return check
      prepared = await prepare(me, check.members, items)
    }
    // Recheck permissions and idempotency after I/O, and share only with intervening arrivals.
    return withGroup(me, id, (d, a) => operation(d, a, false, prepared), undefined, true, connection, Boolean(connection))
  }

  function entryBindings(d) {
    const live = new Set(d.messages.filter(m => !m.recalled_at).map(m => m.id))
    return [
      ...d.messages.filter(m => live.has(m.id)).map(m => ({
        mid: m.id,
        from: { kind: 'user', id: m.from_id, name: m.from_name },
        items: m.attachments_json
      })),
      ...d.states.filter(s => live.has(s.message_id)).map(s => ({
        mid: s.message_id,
        stateAgent: s.agent ?? '',
        from: { kind: 'user', id: s.user_id, name: s.user_name },
        items: s.attachments_json
      })),
    ]
  }
  // lenient: when the knowledge base cannot be tagged, the grant has not been made; stop the round (SHARE_DEFERRED) and
  // leave it unrecorded for a retry. Any other failure still throws.
  const SHARE_DEFERRED = Symbol('share deferred')
  async function grantHistoryItem(from, uri, person, lenient) {
    try {
      if (from.id !== person.id) await share(from, uri, person)
    } catch (e) {
      if (lenient && e.code === 'SHARE_TAG_FAILED') throw SHARE_DEFERRED
      if (![403, 404].includes(e.statusCode)) throw e
    }
  }
  async function shareHistory(bindings, person, { lenient = false } = {}) {
    for (const { from, items } of bindings) {
      for (const item of items) {
        if (!item.uri || item.sharedWith?.includes(person.id)) continue
        // Record the admission once. Reading an old message must never recreate a revoked share.
        await grantHistoryItem(from, item.uri, person, lenient)
        item.sharedWith = [...(item.sharedWith ?? []), person.id]
      }
    }
  }

  // 「这条给人看」按群记在 meta_json：每个席位一小时里用过的时刻。用得上就记一笔并给 true，满了给 false（这条照旧进 side）。
  function spendForPeople(d, me, agent) {
    // 按席位数；认不出是哪种 AI 的（自己起的名字、大小写变着写）都记在这个人的同一份里，换个写法领不到新额度。
    const seat = String(agent || '').trim().toLowerCase()
    const at = Date.now(), key = `${me.id}:${['claude', 'codex', 'antigravity', 'dsh', 'workbuddy'].includes(seat) ? seat : '*'}`
    const meta = metaOf(d.group)
    const kept = Object.fromEntries(Object.entries(meta.forPeople ?? {})
      .map(([k, list]) => [k, (Array.isArray(list) ? list : []).filter(t => at - t < GOAL_SPEECH_WINDOW_MS)]).filter(([, list]) => list.length))
    if ((kept[key]?.length ?? 0) >= forPeoplePerHour) return false
    d.group.meta_json = { ...meta, forPeople: { ...kept, [key]: [...(kept[key] ?? []), at] } }
    return true
  }

  function append(d, me, data, route = {}) {
    const m = {
      id: randomUUID(),
      group_id: d.group.id,
      seq: ++d.group.last_seq,
      from_id: me.id,
      from_name: me.name,
      from_agent: null,
      created_at: now(),
      recalled_at: null,
      reply_to_id: null,
      request_id: null,
      mentions_json: [],
      attachments_json: [],
      marks_json: {},
      ...data
    }
    const parent = m.reply_to_id ? d.messages.find(x => x.id === m.reply_to_id) : null
    m.marks_json = { ...marksObject(m), ...routeMessage(m, parent, route) }
    { const node = classifyNode(m).node; if (node !== 'process') m.marks_json.node = node }
    d.messages.push(m)
    d.group.rev++
    if (m.kind !== 'report' && !data.marks_json?.goalEvent && !data.marks_json?.dissolved) d.group.settled_at = null
    trackAiStreak(d, me, m)
    return m
  }

  // `locale`: the language of whoever took people out (the summary kept on the goal, and the words kept with the record).
  async function closeRemovedGoalSeats(d, userIds, locale = DEFAULT_LOCALE) {
    if (!d.group.project_id || !userIds.length) return false
    await d.load({ goal: true })
    const goal = d.goals.find(item => item.state === 'running')
    if (!goal) return false
    const removed = new Set(userIds)
    let changed = false
    for (const seat of d.seats.filter(item => item.goal_id === goal.id && removed.has(item.user_id) && item.state !== 'left')) {
      seat.state = 'left'
      seat.seen_at = now()
      changed = true
    }
    if (removed.has(goal.lead_user_id)) {
      goal.state = 'stopped'
      goal.ended_at = now()
      goal.summary = t(locale, 'groups.goal.leadLeftSummary')
      for (const seat of d.seats.filter(item => item.goal_id === goal.id && item.state !== 'left')) {
        seat.state = 'left'
        seat.seen_at = now()
      }
      const event = systemEvent('groups.event.goalLeadLeft', { title: goal.title })
      append(d, SYSTEM, {
        kind: 'message', body: renderEvent(locale, event),
        request_id: `goal-group-member-left:${goal.id}:${goal.lead_user_id}`,
        marks_json: { goalEvent: 'closed', goalWhat: 'closed', event },
      })
      settle(d)
      changed = true
    }
    if (changed && !removed.has(goal.lead_user_id)) d.group.rev++
    return changed
  }

  function assign(d, m, p) {
    const agent = p.agent || ''
    const prev = d.states.find(s => s.message_id === m.id && s.user_id === p.id && (s.agent || '') === agent)
    if (prev && prev.state !== 'cancelled') return false
    const row = {
      message_id: m.id,
      message_seq: m.seq,
      group_id: d.group.id,
      user_id: p.id,
      agent,
      user_name: p.name,
      state: 'unread',
      claimed_at: null,
      announced_at: null,
      rehand_count: 0,
      again_pending: false,
      handoff_pending: false,
      note: '',
      attachments_json: [],
      updated_at: now(),
      wait_what: null,
      wait_ref: null,
    }
    if (m.from_id === p.id && (m.from_agent || '') === agent && agent) {
      row.claimed_at = now()
      row.announced_at = row.claimed_at
    }
    if (prev) Object.assign(prev, row)
    else d.states.push(row)
    notice(d, m, p.id, 'task')
    return true
  }
  // 「在等什么」：一句话，20 字内；可带群里另一件任务的编号（waitRef，要是这个群里的派活消息）。服务端只存，「卡住」由面板算。
  async function waitOf(d, input, self = null) {
    const none = v => v === undefined || v === null
    if (none(input.waiting)) {
      if (!none(input.waitRef)) throw err('groups.lanes.waitingRefNeedsText')
      return null
    }
    if (typeof input.waiting !== 'string') throw err('groups.lanes.waitingText')
    const what = input.waiting.replace(SAY_SPACE, ' ').trim()
    if (!what) throw err('groups.lanes.waitingEmpty')
    if ([...what].length > WAIT_LIMIT) throw err('groups.lanes.waitingLength', { max: WAIT_LIMIT, count: [...what].length })
    if (none(input.waitRef)) return { what }
    if (typeof input.waitRef !== 'string' || !input.waitRef.trim() || input.waitRef.length > 64) throw err('groups.lanes.waitingRefInvalid')
    const refId = input.waitRef.trim()
    if (refId === self) throw err('groups.lanes.waitingSelf')
    // 只在这个群里找（读库也只查这个群），别的群的活找不到。
    await d.load({ ids: [refId] })
    const ref = d.messages.find(m => m.id === refId && !m.recalled_at)
    if (!ref || ref.kind !== 'task') throw err('groups.lanes.waitingOther')
    return { what, ref: ref.id }
  }
  // by：这条是谁的手发的（分道用），默认跟着入口走；null＝说不准（老入口没带），按老办法近似。
  async function verdictAllowed(d, me, replyToId) {
    const deny = () => appError('GROUP_FORBIDDEN', 403, {}, { key: 'groups.delivery.owner' })
    await d.load({ ids: [replyToId] })
    const first = d.messages.find(m => m.id === replyToId)
    if (!first || first.recalled_at) throw err('groups.delivery.missing')
    if (await laneReviewer(d, first) !== me.id) throw deny()
  }
  async function settleLaneTask(d, m, me, outcome, note, reqId = '') {
    const mid = m.id, curMarks = marksObject(m)
    const activeRows = d.states.filter(x => x.message_id === mid && active(x.state))
    const settledAt = now()
    const defaultDoneNote = note || t(readerLocale(me), 'groups.settle.confirmed', { name: me.name })
    const filled = outcome === 'done'
      ? activeRows.filter(s => !s.note).map(s => `${s.user_id}:${s.agent || ''}`)
      : []
    for (const s of activeRows) {
      Object.assign(s, {
        state: outcome,
        note: s.note || (outcome === 'done' ? defaultDoneNote : ''),
        updated_at: settledAt,
        wait_what: null,
        wait_ref: null,
      })
    }
    const nextReqs = { ...(curMarks.settledRequests || {}) }
    if (reqId) {
      nextReqs[reqId] = { outcome: outcome, epoch: Number(curMarks.settleEpoch || 0), at: settledAt.toISOString() }
      const keys = Object.keys(nextReqs)
      if (keys.length > 500) delete nextReqs[keys[0]]
    }
    m.marks_json = {
      ...curMarks,
      settled: {
        outcome: outcome,
        byId: me.id,
        byName: me.name,
        note,
        at: settledAt.toISOString(),
        ...(filled.length ? { filled } : {}),
      },
      ...(Object.keys(nextReqs).length ? { settledRequests: nextReqs } : {}),
    }
    for (const n of d.notices) {
      if (n.message_id === mid && n.kind === 'task') n.read_at ??= settledAt
    }
    await clearGoalSpeechThreads(d, { message: m })
    const syncSummary = note || (outcome === 'done' ? defaultDoneNote : t(readerLocale(me), 'groups.settle.cancelled', { name: me.name }))
    const settledPeople = messageView(d, m, me).task.people
    for (const hook of taskSettledHooks) {
      await hook({ id: mid, groupId: d.group.id, outcome: outcome, summary: syncSummary, byId: me.id, at: settledAt, people: settledPeople }, d.connection)
    }
  }
  // 牌上要的：账本里和我有关的事，配上那条消息是谁说的、说了什么、能不能由我收尾。
  async function turnBoard(d, me) {
    const board = await turns.board(d.connection, d.group.id, me.id)
    const rootOf = t => t.threadId.slice(t.threadId.indexOf(':') + 1)
    const all = [...board.mine, ...board.waiting, ...board.done]
    const wanted = [...new Set(all.flatMap(t => [t.messageId, rootOf(t)]))].filter(id => !d.messages.some(m => m.id === id))
    if (wanted.length) await d.load({ ids: wanted })
    const byId = new Map(d.messages.map(m => [m.id, m]))
    const out = {}
    for (const [key, rows] of Object.entries(board)) {
      out[key] = []
      for (const t of rows) {
        const m = byId.get(t.messageId), root = byId.get(rootOf(t))
        if (!m || m.recalled_at) continue
        const deliver = classifyNode(m).node === 'deliver'
        out[key].push({ ...t, seq: Number(m.seq), kind: m.kind, from: m.from_name, fromId: m.from_id, fromAgent: m.from_agent || '',
          body: String(marksOf(m).say || m.body || '').slice(0, 600), files: publicFiles(m.attachments_json ?? []).length, deliver,
          canClose: key === 'mine' && t.need === 'look' && deliver && Boolean(root) && !marksOf(root).laneEnd && await laneReviewer(d, m) === me.id })
      }
    }
    return out
  }
  async function laneReviewer(d, first) {
    let cur = first
    const seen = new Set()
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id)
      if (cur.kind === 'task' && !cur.recalled_at) return cur.from_id
      if (!cur.reply_to_id) return !cur.recalled_at && cur.kind !== 'report' ? cur.from_id : null
      await d.load({ ids: [cur.reply_to_id] })
      cur = d.messages.find(m => m.id === cur.reply_to_id)
    }
    return null
  }
  async function send(d, a, me, input, preview, prepared, via, by = via || (input.fromAgent ? 'agent' : 'human')) {
    fields(input, ['kind', 'body', 'card', 'mentions', 'mentionAgents', 'mentionApps', 'assignees', 'replyToId', 'attachments', 'requestId', 'fromAgent', 'fromSession', 'fromCwd', 'urgent', 'say', 'forPeople', 'humanNotice', 'deliver', 'stuck', 'waiting', 'waitRef', 'options', 'verdict', 'need', 'noWait'])
    if (!a.canPost) throw forbidden()
    const request = string(input.requestId, 128, true)
    const opening = d.group.created_by === me.id && d.group.origin_request_id === request && d.group.origin_message_id
    await d.load({ request: { from: me.id, id: request }, ids: [input.replyToId, opening].filter(Boolean) })
    const prior = d.messages.find(m => m.id === opening || m.from_id === me.id && m.request_id === request)
    if (prior?.kind === 'report') throw conflict('groups.conflict.requestId')
    if (prior) {
      const out = { message: messageView(d, prior, me) }
      if (prior.kind === 'task') d.retryCapture?.(prior.id, saved => {
        out.message = messageView(saved, saved.messages.find(m => m.id === prior.id), me)
      })
      return out
    }
    // 重放已写下的那条在上面就返回了，这两项只管第一次写。
    // AI 之间来回那条的一句人话（AI 自己写的；不写就取正文第一句）。进主窗口的用不上，照样收下不存。
    if (input.say !== undefined && input.say !== null && typeof input.say !== 'string') throw err('groups.lanes.summaryText')
    const say = String(input.say ?? '').replace(SAY_SPACE, ' ').trim()
    if ([...say].length > SAY_LIMIT) throw err('groups.lanes.summaryLength', { max: SAY_LIMIT })
    if (input.forPeople !== undefined && typeof input.forPeople !== 'boolean') throw err('groups.lanes.audience')
    if (input.humanNotice !== undefined && typeof input.humanNotice !== 'boolean') throw err('groups.lanes.audience')
    const verdict = input.verdict === undefined || input.verdict === null ? null : input.verdict
    if (verdict !== null && !['accept', 'revise'].includes(verdict)) throw err('groups.delivery.invalid')
    if (verdict && !input.replyToId) throw err('groups.delivery.reply')
    if ([input.deliver, input.stuck].some(v => v !== undefined && typeof v !== 'boolean') ||
        (input.deliver && input.stuck) || ((input.deliver || input.stuck) && (by !== 'agent' || (input.kind && input.kind !== 'message')))) throw err('groups.node.marker')
    // AI 点真人时写清要对方做什么。只给点名真人的 AI 普通消息用，和交付、卡住、知会二选一。
    if (input.need !== undefined && typeof input.need !== 'string') throw err('groups.node.marker')
    const need = String(input.need ?? '').replace(SAY_SPACE, ' ').trim()
    if (input.need !== undefined && !need) throw err('groups.node.marker')
    if ([...need].length > SAY_LIMIT) throw err('groups.node.marker')
    if (need && (by !== 'agent' || (input.kind && input.kind !== 'message') || input.deliver || input.stuck || input.forPeople || input.humanNotice ||
        !(Array.isArray(input.mentions) && input.mentions.some(id => id !== 'all' && id !== me.id)))) throw err('groups.node.marker')
    const options = optionsOf(input.options)
    const kind = input.kind ?? 'message'
    if (input.body !== undefined && input.body !== null && input.card !== undefined && input.card !== null) throw err('groups.invalid.bodyOrCard')
    const card = input.card === undefined || input.card === null ? null : normalizeCard(input.card, { sender: 'person' })
    // A card's words are kept in the sender's language; every reader gets them in their own (shownBody).
    const body = string(card ? cardText(card, { locale: readerLocale(me) }) : input.body ?? '', 4000)
    if (card) {
      const images = card.elements.filter(item => item.type === 'image').map(item => item.fileId)
      if (images.some(fileId => !(prepared ?? []).some(item => item.fileId === fileId))) throw err('groups.invalid.cardImage')
    }
    if (!['task', 'message'].includes(kind) || !body && !input.attachments?.length) throw err('groups.invalid.empty')
    const at = ids(input.mentions, 20)
    const named = requiredMembers(a, at.filter(id => id !== 'all'), 20)
    let mentionAgents = []
    if (input.mentionAgents !== undefined) {
      if (!Array.isArray(input.mentionAgents) || input.mentionAgents.length > 20) throw err('groups.invalid.mentionAgents')
      try {
        const seen = new Set()
        mentionAgents = input.mentionAgents.map(item => {
          if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(key => !['id', 'agent'].includes(key)) || typeof item.id !== 'string' || typeof item.agent !== 'string') throw err('groups.invalid.mentionAgents')
          const [person] = requiredMembers(a, [item.id], 1)
          const agent = notReserved(string(item.agent, 32, true), 'auth.reserved.agentName')
          const key = `${person.id}:${agent}`
          if (seen.has(key)) throw err('groups.invalid.mentionAgents')
          seen.add(key)
          return { ...person, agent }
        })
      } catch (error) {
        if (error?.i18nKey === 'groups.invalid.mentionAgents' || error?.statusCode === 400) throw err('groups.invalid.mentionAgents')
        throw error
      }
    }
    const mentionedMap = new Map((at.includes('all') ? a.members : named).map(person => [person.id, person]))
    for (const person of mentionAgents) mentionedMap.set(person.id, person)
    const mentioned = [...mentionedMap.values()]
    // Apps named with @: each must be in this group and able to hear. @所有人 names people only.
    let mentionApps = []
    if (input.mentionApps !== undefined) {
      if (!Array.isArray(input.mentionApps) || input.mentionApps.length > 10 || input.mentionApps.some(id => typeof id !== 'string' || !/^zya_[0-9a-f]{16}$/.test(id))) throw err('apps.mention.invalid')
      const wanted = [...new Set(input.mentionApps)]
      if (wanted.length && !appMentions) throw appError('GROUP_UNAVAILABLE', 503)
      if (wanted.length) mentionApps = await appMentions.listening(d.group.id, wanted)
    }
    const assignees = await requiredAssignees(d, a, me, input.assignees, kind)
    if ((kind === 'task') !== Boolean(assignees.length)) throw err('groups.invalid.taskNeedsAssignee')
    // 加急 is a mark on the message and on its reminder. It does not get past anyone's 免打扰.
    if (input.urgent !== undefined && typeof input.urgent !== 'boolean') throw err('groups.invalid.urgent')
    if (input.urgent && !mentioned.some(p => p.id !== me.id) && !assignees.length) throw err('groups.invalid.urgentNobody')
    if (verdict) await verdictAllowed(d, me, input.replyToId)
    if (input.replyToId) msgOf(d, input.replyToId)
    if (input.attachments !== undefined && !Array.isArray(input.attachments)) throw err('groups.invalid.tooManyFiles')
    const agent = via === 'human' ? null : notReserved(string(input.fromAgent ?? '', 32), 'auth.reserved.agentName') || (via === 'agent' ? 'Agent' : null)
    // Held as it is counted (trackAiStreak): whatever comes from the command line, named or not.
    if (by === 'agent') await holdAiStreak(d, me)
    const speech = await guardAgentSpeech(d, a, me, input, via, agent, kind, mentioned, preview)
    // AI 替本人发给大家看的（通知、结论）：给人看的那段要短，细节放背景段；按席位每小时有数，超了照旧算 AI 之间的来回，不拦这条。
    if ((input.forPeople || input.humanNotice) && by !== 'human' && [...forPeoplePart(body)].length > FOR_PEOPLE_LIMIT) {
      throw err('groups.lanes.mainLength', { max: FOR_PEOPLE_LIMIT })
    }
    const wait = await waitOf(d, input)
    // 是不是问本人的（等你定）在这里就定：选项只收在这一类上，不是就先拒，免得附件传上去了这条却被拒。
    const parent = input.replyToId ? d.messages.find(x => x.id === input.replyToId) : null
    if (agent && kind === 'message' && at.includes(me.id)) await d.load({ goal: true })
    const asks = seatAsks(d, me, { agent, kind, at, parent })
    if (input.humanNotice && by !== 'human' && (kind !== 'message' || input.replyToId || input.waiting != null || input.waitRef != null || options || mentionAgents.length || asks || card)) throw err('groups.notice.invalid')
    if (options && !asks && !need) throw err('groups.lanes.optionsDecision')
    if (preview) return { members: a.members }
    const humanNotice = Boolean(input.humanNotice) && by !== 'human' && spendForPeople(d, me, agent)
    const forPeople = Boolean(input.forPeople || (input.humanNotice && !humanNotice)) && by !== 'human'
    if (via === 'human' || kind === 'task') await clearGoalSpeechThreads(d, { userId: me.id })
    const m = append(d, me, {
      kind,
      body,
      from_agent: agent,
      request_id: request,
      reply_to_id: input.replyToId || null,
      mentions_json: mentioned.map(({ id, name }) => {
        const agents = mentionAgents.filter(item => item.id === id).map(item => item.agent)
        return { id, name, ...(at.includes(id) || at.includes('all') || !agents.length ? {} : { agents }) }
      }),
      attachments_json: await finishSharing(me, a.members, prepared),
      marks_json: { ...(at.includes('all') ? { all: true, directMentions: named.map(p => p.id) } : {}), ...(input.urgent ? { urgent: true } : {}), ...(speech ? { goalSpeech: speech } : {}), ...(asks ? { call: true } : {}), ...(card ? { card } : {}),
        ...(need ? { need } : {}), ...(input.noWait === true && via === 'human' ? { noWait: true } : {}), ...(input.deliver ? { deliver: true } : {}), ...(input.stuck ? { stuck: true } : {}),
        ...(mentionApps.length ? { apps: mentionApps.map(({ id, name }) => ({ id, name })) } : {}),
        ...(wait ? { wait } : {}), ...(options ? { options } : {}), ...(verdict ? { verdict } : {}),
      }
    }, { by, assignees, say, forPeople, humanNotice })
    // An immediate panel request may address the sender's own active duty. The origin is established by the session.
    if (onDutyMessage && via === 'human' && me.inPerson === true && kind === 'message' && !agent && !at.includes('all') &&
        mentionAgents.some(p => p.id === me.id && p.agent === 'duty')) {
      if (parent?.kind === 'task') await d.load({ goal: true })
      const ownedBySeat = parent?.kind === 'task' && d.states.some(s => s.message_id === parent.id && s.user_id === me.id && s.agent && goalAgentTask(d, parent, s))
      if (!ownedBySeat) Object.defineProperty(m, 'selfDuty', { value: true })
    }
    if (onDutyMessage && at.includes('all')) {
      // @all is expanded for group receipts. Keep only the explicitly named people for duty classification.
      Object.defineProperty(m, 'dutyMentions', { value: [...named, ...mentionAgents].map(p => p.id) })
    }
    if (via === 'human' && m.reply_to_id) callSeen(msgOf(d, m.reply_to_id), me, true)
    const side = sideLane(m)
    for (const p of mentioned) {
      const personal = namesPerson(m, p.id)
      // 点自己的某个 Agent 是叫醒它，不给自己记一条 @我。
      if (p.id === me.id && !personal) continue
      // AI 之间的来回里只点了某人的席位（没点这个人）：是叫醒那个 AI，不给它的主人记 @我；点了人本人的照记。
      if (side && !personal && !at.includes('all')) continue
      if (!prefOf(d, p.id)?.muted || personal) notice(d, m, p.id, 'mention')
    }
    if (['deliver', 'stuck'].includes(m.marks_json.node)) {
      const reviewer = await laneReviewer(d, m)
      if (reviewer) {
        m.marks_json.reviewer = reviewer
        notice(d, m, reviewer, 'outcome', me.id)
      }
    }
    for (const p of assignees) assign(d, m, p)
    if (agent) {
      await d.load({ goal: true })
      touchGoalSeat(d, me.id, agent)
    }
    const includeSeatJoined = assignees.some(p => p.agent)
    if (includeSeatJoined) await d.load({ goal: true })
    if (!preview && via !== 'human') {
      const origin = messageOrigin(agent ?? input.fromAgent, input.fromSession, input.fromCwd)
      Object.assign(m.marks_json, await presenceMarks(presence, me.id, agent, origin?.session, parent?.created_at, m.created_at, d.connection))
      await origins?.add(me.id, m.id, origin, d.connection)
    }
    const out = { message: messageView(d, m, me, includeSeatJoined) }
    // What the apps named are handed once the message is written (api.send, after the transaction): this message only.
    if (mentionApps.length) out[APP_MENTIONS] = { apps: mentionApps, groupId: d.group.id, groupName: d.group.name, messageId: m.id, user: { id: me.id, name: me.name },
      text: m.body, replyToId: m.reply_to_id || null, files: (m.attachments_json ?? []).filter(item => item.fileId).map(appFileView) }
    return out
  }
  async function create(me, input, task, via) {
    fields(input, ['name', 'purpose', 'memberIds', 'projectId', 'requestId'])
    const env = await environment(me)
    const project = env.get(input.projectId)
    if (input.projectId && !project) throw missing()
    if (project && project.role !== 'owner') throw forbidden()
    const people = await resolvePeople(input.memberIds)
    // A duty's group holds its person and nobody else, from the first moment on.
    if (typeof input.requestId === 'string' && input.requestId.startsWith(DUTY_GROUP_REQUEST_PREFIX) &&
        (project || people.some(p => p.id !== me.id))) throw dutyAlone()
    // The project's people as they are now, read past the cache, and only when something needs them.
    let projectPeople = null
    const projectNow = async () => projectPeople ??= await freshRoster(project.project)
    // A project group holds whoever opens it and the people they choose (pickedOf), never the whole project by being
    // the project: in a project a department or a client reaches, that is everyone there. Whoever is chosen must reach
    // the project now; the group is the project's, and what is shared in it is shared with them.
    if (project) {
      const reach = people.some(p => p.id !== me.id) ? new Set((await projectNow()).map(p => p.id)) : null
      const outside = people.filter(p => p.id !== me.id && !reach.has(p.id))
      if (outside.length) {
        throw appError('GROUP_NOT_IN_PROJECT', 400, { count: outside.length, names: namesIn(readerLocale(me), outside), project: project.project.name })
      }
    }
    // An administrator is not one of a project's people by being an administrator. An administrator who opens a
    // project's group runs it: they are made the project's owner, once the group is otherwise ready to be made. Only
    // when it is opened for the first time: a group that is already there (opened by the system, by someone else, or by
    // an earlier try of this same request) changes no one's place in the project. Anyone else may open it only as an
    // owner already, which access() checks.
    const joining = Boolean(project && joinProject &&
      !(await store.projectVersions([project.project.id])).length &&
      (await projectNow()).find(person => person.id === me.id)?.role !== 'owner' &&
      (await identity.getUser(me.id))?.isAdmin)
    const id = randomUUID()
    if (new Set([me.id, ...people.map(p => p.id)]).size > 50) throw err('groups.invalid.groupFullSeparate')
    const initial = {
      id,
      name: notReserved(string(input.name, 80, true), 'auth.reserved.groupName'),
      kind: project ? 'project' : 'topic',
      project_id: project?.project.id || null,
      purpose: string(input.purpose ?? '', 500),
      created_by: me.id,
      created_name: me.name,
      created_at: now(),
      roster_hash: null,
      origin_message_id: null,
      // A group made by hand may carry a request id too: the answer to the first try can be lost, and trying again
      // must find that group rather than make a second one. The prefix keeps it apart from the ids of handed-out jobs.
      origin_request_id: task ? string(task.requestId, 128, true)
        : input.requestId !== undefined ? 'new:' + string(input.requestId, 120, true) : null,
      last_seq: 0,
      rev: 1,
      settled_at: null,
      archived_at: null, dissolved_at: null, dissolved_by: null,
      meta_json: project ? { picked: [...new Set([me.id, ...people.map(p => p.id)])].sort() } : {}
    }
    const openingTask = d => {
      d.retryCapture?.(d.group.origin_message_id)
      return { kind: 'task', task: d.group.origin_message_id, group: { id: d.group.id, name: d.group.name } }
    }
    let prepared = []
    if (task?.attachments?.length) {
      // On a retry with different recipients, do not grant access to a second audience.
      const existing = await store.origin(me.id, initial.origin_request_id)
      if (existing) return withGroup(me, existing, openingTask)
      prepared = await prepare(me, [me, ...people], task.attachments)
    }
    // A duty's group is asked for by the same request id every time. Once its owner has archived it (left it), the old
    // group stays as history and gives the request id back, so the same request makes the next usable group. Only for
    // the duty's request id: any other request id still finds the group it made, archived or not.
    if (!task && typeof input.requestId === 'string' && input.requestId.startsWith(DUTY_GROUP_REQUEST_PREFIX)) {
      const existingId = await store.origin(me.id, initial.origin_request_id)
      if (existingId) await store.transaction(existingId, null, async d => {
        if (d.group.origin_request_id === initial.origin_request_id && d.group.archived_at) {
          d.group.origin_request_id = `duty-archived:${randomUUID()}`
        }
      })
    }
    if (joining) await joinProject(me, project.project)
    if (project) {
      // The group is checked against the project's people next: read them as they are now, not from the cache.
      rosterCache.delete(project.project.id)
      env.rosters?.delete(project.project.id)
    }
    const made = await store.transaction(id, initial, async (d, fresh) => {
      if (fresh && !project) {
        join(d, me, 'owner')
        for (const p of people) {
          if (p.id !== me.id) join(d, p, 'member')
        }
      }
      // The project has its group already (Dazi opened it, another owner did, or an earlier try of this request): an
      // owner opening it again comes in, with the people they chose, the way an owner in it would let them in.
      // Counted before access(), which shares the group's history with whoever is new in it: a refusal shares nothing.
      if (project && !fresh && letIntoProjectGroup(d.group, [me.id, ...people.map(p => p.id)])) {
        if (pickedOf(d.group) && withoutRemoved(d.group, await projectNow()).length > 50) throw err('groups.invalid.groupFull')
        d.group.rev++
      }
      const a = await access(d, me, env)
        if (task) {
        // The group's origin key deduplicates creation. Its opening message needs a new key after dissolution.
          const opening = task.card ? { ...task, body: undefined } : task
          if (fresh) {
            const after = d.group.last_seq
            d.group.origin_message_id = (await send(d, a, me, {...opening, requestId:`group-open:${id}`}, false, prepared, via)).message.id
            await captureMessages(d, a, after)
          }
        return openingTask(d)
      }
      return { group: await summary(d, a, me) }
    })
    if (made.group) await withSummaryDetails([made.group])
    return made
  }
  const api = {
    ...createGroupDiscussion({ withGroup, environment, allowed, store, requiredMembers, assign,
      messageView, holdAiStreak, append, settle, active, marksOf, sayOf, string, conflict, err, now }),
    // A small membership check for integrations. It intentionally uses the same access path as every group
    // operation, so project roster changes, picked members, departures and dissolution are reflected immediately.
    async membership(me, id) {
      return withGroup(me, id, d => ({ id: d.group.id, name: d.group.name, kind: d.group.kind }), undefined, false)
    },
    create,
    async syncProjectName(projectId, oldName, newName) {
      const prev = String(oldName ?? '').trim()
      const next = String(newName ?? '').trim()
      if (!projectId || !prev || !next || prev === next) return 0
      const toName = defaultProjectGroupName(next)
      const fromNames = [...new Set([prev, defaultProjectGroupName(prev)])].filter(name => name && name !== toName)
      if (!fromNames.length) return 0
      return store.renameProjectGroups(projectId, fromNames, toName)
    },
    retryHistoryShares,
    remember: (uid, id) => store.remember(uid, id),
    locate: id => store.locate(id),
    async shared(me, people, body, input, via) {
      if (people.length > 49) throw err('groups.invalid.tooManyRecipients')
      // The group is named after the job's first sentence, or, when it has none, in the words of whoever hands it out.
      const name = [...(body.split(/[。！？.!?\n]/u).find(s => s.trim())?.trim() ||
        t(readerLocale(me), 'groups.name.task', { at: now().toISOString().slice(5,16).replace('T',' ') }))].slice(0, 30).join('')
      const memberIds = people.map(p => p.id)
      return create(me, { name, purpose: [...body].slice(0, 200).join(''), memberIds },
        { ...input, body, kind: 'task', assignees:memberIds }, via)
    },
    async externalSend({ groupId, actor, body, requestId, marks = {} } = {}) {
      const text = string(body, 4000, true)
      const request = string(requestId, 128, true)
      return store.transaction(groupId, null, async d => {
        if (d.group.dissolved_at) throw appError('GROUP_DISSOLVED', 410)
        await d.load({ request: { from: actor.id, id: request } })
        const prior = d.messages.find(message => message.from_id === actor.id && message.request_id === request)
        if (prior) return { id: prior.id, groupId: d.group.id, sentAt: prior.created_at, recalled: Boolean(prior.recalled_at), created: false }
        const message = append(d, actor, { kind: 'message', body: text, request_id: request, marks_json: marks })
        return { id: message.id, groupId: d.group.id, sentAt: message.created_at, recalled: false, created: true }
      })
    },
    async externalGroup(groupId) {
      return store.transaction(groupId, null, async d => {
        if (d.group.dissolved_at) throw appError('GROUP_DISSOLVED', 410)
        return { id: d.group.id, name: d.group.name }
      })
    },
    async externalMessage(messageId, senderId) {
      const groupId = await store.locate(messageId)
      if (!groupId) throw missing()
      return store.transaction(groupId, null, async d => {
        await d.load({ ids: [messageId] })
        const message = d.messages.find(item => item.id === messageId && item.from_id === senderId)
        if (!message) throw missing()
        return { id: message.id, groupId: d.group.id, kind: 'message', sentAt: message.created_at, recalled: Boolean(message.recalled_at) }
      })
    },
    /** An app puts a new card in place of one it sent to a group: the same message, for everyone in it. */
    async externalCard(messageId, senderId, card) {
      const groupId = await store.locate(messageId)
      if (!groupId) throw missing()
      return store.transaction(groupId, null, async d => {
        await d.load({ ids: [messageId] })
        const message = d.messages.find(item => item.id === messageId && item.from_id === senderId)
        if (!message || message.recalled_at) throw missing()
        if (!marksOf(message).card) throw err('groups.invalid.notCard')
        message.marks_json = { ...marksOf(message), card }
        message.body = cardText(card)
        d.group.rev++
        return { id: message.id, groupId: d.group.id, kind: 'message', sentAt: message.created_at, recalled: false }
      })
    },
    /**
     * Someone in the group presses a callback button on an app's card. The app is asked outside any transaction (it
     * may take seconds); its new card, if it gives one, then takes the old one's place for the whole group.
     */
    async cardAction(me, gid, mid, input, appEvents) {
      const found = await withGroup(me, gid, async (d, access) => {
        await d.load({ ids: [mid] })
        const m = msgOf(d, mid), marks = marksOf(m)
        // Pressing is taking part: whoever may not speak here (a viewer, an archived group) may not press either.
        if (!access.canPost) throw appError('GROUP_INVALID', 403, null, { key: 'groups.card.readOnly' })
        if (!marks.app?.id || !marks.card || m.recalled_at) throw err('groups.invalid.noButtons')
        return { appId: marks.app.id, card: marks.card }
      })
      if (!appEvents) throw appError('GROUP_INVALID', 503, null, { key: 'groups.card.callbackUnavailable' })
      const action = resolveCardAction(found.card, input)
      const result = await appEvents.cardAction({ appId: found.appId, messageId: mid, groupId: gid, user: { id: me.id, name: me.name }, action, locale: readerLocale(me) })
      return withGroup(me, gid, async d => {
        await d.load({ ids: [mid] })
        const m = msgOf(d, mid)
        if (result.card && !m.recalled_at && !d.group.archived_at && JSON.stringify(marksOf(m).card) === JSON.stringify(found.card)) {
          m.marks_json = { ...marksOf(m), card: result.card }
          m.body = result.body
          d.group.rev++
        }
        return { ...(result.toast ? { toast: result.toast } : {}), message: messageView(d, m, me) }
      })
    },
    /**
     * A file of a group message that named this app with @, for that app (third batch): the message is still there and
     * not taken back, the group not dissolved, and the app still in the group. Anything else reads as no such file.
     */
    async appFile(messageId, appId, fileId) {
      const groupId = /^[0-9a-f-]{36}$/.test(String(messageId)) ? await store.locate(String(messageId)) : null
      if (!groupId) throw missing()
      const file = await store.transaction(groupId, null, async d => {
        await d.load({ ids: [messageId] })
        const m = d.messages.find(item => item.id === messageId)
        if (!m || m.recalled_at || d.group.dissolved_at || !(marksOf(m).apps ?? []).some(app => app.id === appId)) throw missing()
        const found = (m.attachments_json ?? []).find(item => item.fileId && item.fileId === fileId)
        if (!found) throw missing()
        return found
      })
      if (!appMentions?.inGroup || !await appMentions.inGroup(appId, groupId)) throw missing()
      return { ...appFileView(file), open: () => openFile(fileId) }
    },
    /** Whether a group message that named this app is still the app's to hear: there, not taken back, the app still in the group. */
    async appMentionLive(messageId, appId) {
      const groupId = /^[0-9a-f-]{36}$/.test(String(messageId)) ? await store.locate(String(messageId)) : null
      if (!groupId) return false
      const named = await store.transaction(groupId, null, async d => {
        await d.load({ ids: [messageId] })
        const m = d.messages.find(item => item.id === messageId)
        return Boolean(m && !m.recalled_at && !d.group.dissolved_at && (marksOf(m).apps ?? []).some(app => app.id === appId))
      }).catch(error => { if (error?.code === 'GROUP_NOT_FOUND') return false; throw error })
      return named && Boolean(await appMentions?.inGroup?.(appId, groupId))
    },
    /** Who sent the card of this group message that shows this picture, for someone in the group. */
    async cardImage(me, gid, mid, fileId) {
      return withGroup(me, gid, async d => {
        await d.load({ ids: [mid] })
        const m = msgOf(d, mid)
        if (!cardImages(marksOf(m).card).includes(fileId)) throw missing()
        return m.from_id
      })
    },
    /**
     * Dazi says something in a project's group: the one way anything that is not a person writes there. The group is
     * opened when the project has none. Whoever is named must hold the project now, read-only people included; a name
     * that does not is left out rather than refused, since nobody is there to hand the refusal to. The same requestId
     * finds the message it made before. `settles` are the request ids of earlier messages of its own whose reminders
     * no longer need anyone.
     */
    async announce(project, { body, event = null, mentions = [], requestId, replyToId = null, marks = {}, settles = [], quiet = false, expect, alsoOutside = [] } = {}) {
      // `event` (system-events.mjs): what happened, put into words for each reader; the body kept with it is its words
      // in the default language, for whatever reads the body as it is.
      const said0 = isEvent(event) ? renderEvent(DEFAULT_LOCALE, event) : body
      const text = string(said0, 4000, true), request = string(requestId, 128, true)
      if (isEvent(event)) marks = { ...marks, event }
      const members = await roster({}, project) ?? []
      const named = [...new Set(mentions)].map(id => members.find(p => p.id === id)).filter(Boolean).slice(0, 20)
      // A group Dazi opens keeps no list of its own: it holds the whole project, which sees what is put to it while only
      // those named are called (docs/design/fact-conflicts.zh-CN.md 7). Only a group someone opened by hand holds the people they chose.
      const initial = {
        // A project may itself be called 搭子; its group then says what it is, so nobody takes it for the sender.
        id: randomUUID(), name: defaultProjectGroupName(project.name), kind: 'project', project_id: project.id, purpose: '',
        created_by: SYSTEM.id, created_name: SYSTEM.name, created_at: now(), roster_hash: null, origin_message_id: null, origin_request_id: null,
        last_seq: 0, rev: 1, settled_at: null, archived_at: null, dissolved_at: null, dissolved_by: null, meta_json: {},
      }
      // Someone named who is not in the group (not chosen into it, or taken out) cannot read it there. Dazi does not
      // let them in, since its group is the people's as much as its own: it tells them on their own instead, once per
      // line and person, so a retry of the same line tells nobody twice.
      const tellOutside = async (people, groupId) => {
        if (!notifyPersonal || !people.length) return
        // Kept as an event, the line itself too when it is one, so each is put into the words of whoever reads it.
        const said = systemEvent('groups.event.namedOutside', { project: project.name, text: isEvent(event) ? words(event.type, event.params) : text })
        let failed = 0
        for (const person of people) {
          const key = `${request}:${person.id}`
          try {
            await notifyPersonal(person, said, key.length <= 128 ? key : `group-named:${createHash('sha256').update(key).digest('hex')}`)
          } catch {
            failed++
            console.error('[groups] failed to tell someone named outside the group', groupId)
          }
        }
        // Thrown so the caller tries the line again: it is found said already, and only those not told are told.
        if (failed) throw appError('GROUP_NOTIFY_FAILED', 503, { count: failed })
      }
      // Said already, into a group that has since been dissolved: a retry of the same event ends here. Saying it
      // again in a new group would run into the old line's request id, and the people were told the first time.
      const saidThen = async () => {
        const gone = await store.saidBeforeDissolved(SYSTEM.id, request)
        return gone && { groupId: gone.groupId, messageId: gone.id, mentioned: gone.mentions, opened: false }
      }
      const already = await saidThen()
      if (already) return already
      const { outside, ...said } = await store.transaction(initial.id, initial, async (d, fresh) => {
        await d.load({ request: { from: SYSTEM.id, id: request }, ids: [replyToId].filter(Boolean) })
        for (const earlier of settles) {
          await d.load({ request: { from: SYSTEM.id, id: earlier } })
          const said = d.messages.find(m => m.from_id === SYSTEM.id && m.request_id === earlier)
          if (!said) continue
          await d.load({ noticesOf: said.id })
          for (const n of d.notices) if (n.message_id === said.id && !n.read_at) { n.read_at = now(); d.group.rev++ }
        }
        const inside = new Set(withoutRemoved(d.group, members).map(p => p.id))
        const outside = named.filter(p => !inside.has(p.id))
        const prior = d.messages.find(m => m.from_id === SYSTEM.id && m.request_id === request)
        if (prior) return { groupId: d.group.id, messageId: prior.id, mentioned: prior.mentions_json, opened: false, outside: expect === 'inside' ? [] : outside }
        // Recompute the audience on retry if membership changed before we acquired the group lock.
        if ((expect === 'inside' && mentions.some(id => !inside.has(id))) ||
            // `alsoOutside` are people nobody names here but whose coming into the group would change whom to name.
            (expect === 'outside' && [...mentions, ...alsoOutside].some(id => inside.has(id)))) throw conflict('groups.roster.changed')
        const put = d.group.settled_at
        const m = append(d, SYSTEM, {
          kind: 'message', body: text, request_id: request, reply_to_id: replyToId && d.messages.some(x => x.id === replyToId) ? replyToId : null,
          mentions_json: named.map(({ id, name }) => ({ id, name })), marks_json: marks,
        })
        // A closing line is no reason to bring back a group everyone had put away.
        if (quiet) d.group.settled_at = put
        for (const p of named) if (inside.has(p.id)) notice(d, m, p.id, 'mention')
        return { groupId: d.group.id, messageId: m.id, mentioned: m.mentions_json, opened: fresh, outside }
      }).catch(async error => {
        // The group was dissolved between that look and this write: the line is in the old group after all.
        const late = error.code === 'GROUP_CONFLICT' && await saidThen()
        if (late) return { ...late, outside: [] }
        throw error
      })
      await tellOutside(outside, said.groupId)
      return said
    },
    /** Who holds a project now, with their roles: whom Dazi may name there. */
    projectGroupsPeople,
    projectGroupPeople: async project => (await projectGroupsPeople([project])).get(project.id),
    projectPeople: async project => await roster({}, project) ?? [],
    onTaskSettled(fn) { taskSettledHooks.push(fn) },
    onTaskReopened(fn) { taskReopenedHooks.push(fn) },
    availableFor: me => me?.kind === 'user' ? allowed(me) : false,
    async list(me, query = {}) {
      if (me?.kind === 'user' && !await allowed(me)) return { available: false, groups: [] }
      const all = bool(query.all)
      const env = await environment(me)
      await syncProjectGroups(env)
      const rows = await store.summaries(me.id, [...env.keys()], all, me.name, readerLocale(me))
      const topicFaces = await store.faces(rows.filter(row => !row.project_id).map(row => row.id))
      const turnsOf = turns && me.kind === 'user' ? await turns.counts(me.id) : null
      const groups = [], locale = readerLocale(me)
      for (const row of rows) {
        const project = env.get(row.project_id)?.project
        const allMembers = project && await roster(env, project)
        const members = project ? withoutRemoved(row, allMembers) : null
        if (project && !members.some(person => person.id === me.id)) continue
        const role = project ? env.get(row.project_id).role : row.role
        if (!role) continue
        const memberCount = project ? members.length : Number(row.members)
        groups.push(groupView(row, role, project, me.id, {
          memberCount,
          faces: firstFaces(project ? members : topicFaces.get(row.id) ?? []),
          muted: Boolean(row.muted),
          unread: Number(row.unread),
          calls: Number(row.calls ?? 0),
          mentions: Number(row.mentions),
          replyForMe: Number(row.replyForMe ?? 0),
          openForMe: Number(row.openForMe),
          openTotal: Number(row.openTotal),
          ...(turnsOf ? { turns: (row.archived_at || role === 'viewer') ? 0 : (turnsOf.get(row.id) || 0) } : {}),
          lastAt: row.lastAt ?? row.created_at,
          // The latest line: in this reader's language when it is kept as an event, as it was written otherwise.
          lastSnippet: laneSnippet({
            from_id: row.lastFromId, from_agent: row.lastAgent, from_name: row.lastName, marks_json: row.lastMarks,
            body: isEvent(row.lastEvent) ? snippetOf(locale, row.lastEvent) : row.lastCard?.elements ? cardText(row.lastCard, { locale }) : row.lastSnippet,
          }, me.id, locale, row.lastNode),
          ...(row.remind ? { remind: row.remind } : {})
        }, locale))
      }
      await withSummaryDetails(groups)
      return { available: true, groups }
    },
    async search(me, { q = '', groupLimit = 15, messageLimit = 25 } = {}) {
      if (me?.kind === 'user' && !await allowed(me)) return { available: false, groups: [], messages: [] }
      const text = String(q ?? '').trim().slice(0, 100)
      if (!text) return { available: true, groups: [], messages: [] }
      const needle = text.toLowerCase()
      const cappedGroups = Math.max(1, Math.min(30, Math.floor(Number(groupLimit)) || 15))
      const cappedMessages = Math.max(1, Math.min(50, Math.floor(Number(messageLimit)) || 25))
      const env = await environment(me)
      await syncProjectGroups(env)
      const rows = await store.summaries(me.id, [...env.keys()], true, me.name, readerLocale(me))
      const hiddenDuty = row => isDutyGroup(row, me.id) || dutyOrigin(row) || Boolean(metaOf(row).duty)
      const activeRows = rows.filter(row => !hiddenDuty(row))
      const topicIds = activeRows.filter(row => !row.project_id).map(row => row.id)
      const projectRows = activeRows.filter(row => row.project_id && env.get(row.project_id)?.project)
      const [topicFaces, projectMemberMap] = await Promise.all([
        store.faces(topicIds),
        (async () => {
          const map = new Map()
          const projects = [...new Map(projectRows.map(r => [r.project_id, env.get(r.project_id).project])).values()]
          if (projects.length) await loadRosters(env, projects)
          for (const row of projectRows) {
            const project = env.get(row.project_id)?.project
            const allMembers = project ? await roster(env, project) : null
            if (Array.isArray(allMembers)) map.set(row.id, withoutRemoved(row, allMembers))
          }
          return map
        })(),
      ])
      const liveNameById = new Map()
      const allMemberUserIds = [...new Set([
        ...[...topicFaces.values()].flatMap(list => list.map(m => m.id)),
        ...[...projectMemberMap.values()].flatMap(list => list.map(m => m.id)),
      ].filter(uid => uid && uid !== SYSTEM.id && !/^(?:app|bot):/.test(uid)))]
      if (identity?.getUser && allMemberUserIds.length) {
        const users = await Promise.all(allMemberUserIds.map(uid => identity.getUser(uid).catch(() => null)))
        for (const u of users) {
          if (u?.id && u.name) liveNameById.set(u.id, u.name)
        }
      }
      const visibleMap = new Map()
      const matchedGroups = []
      for (const row of activeRows) {
        // Hidden personal duty group 「我的值守」 never appears in global search (identified by origin_request_id, never by name).
        const project = env.get(row.project_id)?.project
        const rawProjectMembers = project ? (projectMemberMap.get(row.id) ?? null) : null
        const members = rawProjectMembers ? rawProjectMembers.map(m => ({ ...m, name: liveNameById.get(m.id) ?? m.name })) : null
        if (project && (!members || !members.some(person => person.id === me.id))) continue
        const role = project ? env.get(row.project_id).role : row.role
        if (!role) continue
        const topicMembers = project ? null : (topicFaces.get(row.id) ?? []).map(m => ({ id: m.id, name: liveNameById.get(m.id) ?? m.name }))
        const memberCount = project ? members.length : Number(row.members)
        const view = groupView(row, role, project, me.id, {
          memberCount,
          faces: firstFaces(project ? members : topicMembers),
          muted: Boolean(row.muted),
          unread: Number(row.unread),
          calls: Number(row.calls ?? 0),
          mentions: Number(row.mentions),
          openForMe: Number(row.openForMe),
          openTotal: Number(row.openTotal),
          lastAt: row.lastAt ?? row.created_at,
          lastSnippet: row.lastSnippet ?? '',
          ...(row.remind ? { remind: row.remind } : {})
        }, readerLocale(me))
        visibleMap.set(row.id, view)
        const memberHits = []
        const activeMembers = project ? members : topicMembers
        for (const p of activeMembers) {
          if (String(p.name ?? '').toLowerCase().includes(needle) && !memberHits.includes(p.name)) {
            memberHits.push(p.name)
            if (memberHits.length >= 5) break
          }
        }
        const textHit = `${view.name ?? ''} ${view.purpose ?? ''}`.toLowerCase().includes(needle)
        if (textHit || memberHits.length) {
          matchedGroups.push({
            ...view,
            ...(memberHits.length ? { matchedMembers: memberHits } : {}),
            _nameHit: String(view.name ?? '').toLowerCase().includes(needle) ? 1 : 0,
          })
        }
      }
      matchedGroups.sort((a, b) => (b._nameHit - a._nameHit) || (+new Date(b.lastAt) - +new Date(a.lastAt)))
      const topGroups = matchedGroups.slice(0, cappedGroups).map(({ _nameHit, ...g }) => g)
      await withFaces(topGroups)
      const visibleIds = [...visibleMap.keys()]
      let senderIds = null
      if (identity && (identity.getUser || identity.listUsers || identity.usersNamed)) {
        const matchedSenderIds = new Set()
        for (const [uid, name] of liveNameById.entries()) {
          if (String(name ?? '').toLowerCase().includes(needle)) matchedSenderIds.add(uid)
        }
        const extraLookups = await Promise.all([
          typeof identity.usersNamed === 'function' ? identity.usersNamed(text).catch(() => []) : Promise.resolve([]),
          typeof identity.listUsers === 'function' ? identity.listUsers({ q: text }).catch(() => []) : Promise.resolve([]),
        ])
        for (const list of extraLookups) {
          for (const u of list ?? []) {
            if (u?.id && !u.disabled && u.name) {
              liveNameById.set(u.id, u.name)
              if (String(u.name).toLowerCase().includes(needle)) matchedSenderIds.add(u.id)
            }
          }
        }
        senderIds = [...matchedSenderIds]
      }
      const rawMsgs = visibleIds.length && store.searchMessages
        ? await store.searchMessages(visibleIds, text, cappedMessages, { senderIds })
        : []
      if (identity?.getUser && rawMsgs.length) {
        const missingSenderIds = [...new Set(rawMsgs
          .map(m => m.from_id)
          .filter(uid => uid && uid !== SYSTEM.id && !/^(?:app|bot):/.test(uid) && !liveNameById.has(uid)))]
        if (missingSenderIds.length) {
          const users = await Promise.all(missingSenderIds.map(uid => identity.getUser(uid).catch(() => null)))
          for (const u of users) {
            if (u?.id && u.name) liveNameById.set(u.id, u.name)
          }
        }
      }
      const messages = rawMsgs.map(m => {
        const g = visibleMap.get(m.group_id)
        return {
          id: m.id,
          groupId: m.group_id,
          groupName: g?.name ?? '',
          groupKind: g?.kind ?? 'topic',
          seq: Number(m.seq),
          fromId: m.from_id,
          from: liveNameById.get(m.from_id) ?? m.from_name,
          ...(m.from_agent ? { fromAgent: m.from_agent } : {}),
          kind: m.kind,
          lane: sideLane(m) ? 'side' : 'main',
          body: String(m.body ?? ''),
          attachments: publicFiles(Array.isArray(m.attachments_json) ? m.attachments_json : []),
          sentAt: m.created_at,
        }
      })
      return { available: true, groups: topGroups, messages }
    },
    async dissolve(me, id, input = {}) {
      const env = await environment(me)
      const { group, snapshot, already } = await store.transaction(id, null, async d => {
        const g = d.group
        const group = { id:g.id, name:g.name }
        // Whoever dissolved it may ask again: that is how notices that failed to go out are sent a second time.
        const replay = g.dissolved_at && g.dissolved_by === me.id
        let a
        if (!replay) {
          if (g.archived_at && !g.dissolved_at && d.members.some(m => m.user_id === me.id)) {
            throw appError('GROUP_DISSOLVE_NOT_OWNER', 403)
          }
          // The role alone: on the way to a refusal nothing is reconciled, shared or marked read. A dissolved
          // group keeps its history exactly as it was.
          a = await access(d, me, env, false)
          if (g.kind === 'project' && g.created_by === SYSTEM.id) throw appError('GROUP_DISSOLVE_SYSTEM', 403)
          if (!canDissolve(g, a.role, me.id)) throw appError('GROUP_DISSOLVE_NOT_OWNER', 403)
        }
        if (typeof input?.name !== 'string' || input.name.trim() !== g.name.trim()) throw appError('GROUP_DISSOLVE_NAME', 400)
        if (replay) return { group, snapshot:metaOf(g).dissolved, already:true }
        await d.load({runningGoals: true})
        if (d.goals.some(g => g.state === 'running')) throw appError('GROUP_HAS_GOAL', 409)
        const n = new Set(d.states.filter(s => active(s.state)).map(s => s.message_id)).size
        if (n) throw appError('GROUP_HAS_OPEN_TASKS', 409, { count: n })
        // Who is told, and who may later be told it was dissolved, is fixed here for good: a project's people are
        // read anew, inside the lock, once nothing else stands in the way.
        const project = env.get(g.project_id)?.project
        // A project's group: those of the project's people who are in it, not everyone the project reaches.
        const people = project ? withoutRemoved(g, await freshRoster(project)) :
          d.members.filter(m => !m.left_at).map(m => ({id:m.user_id, name:m.user_name, role:m.role}))
        if (project) {
          // The role was read before the lock. The list just read is newer: it has the last word on whether
          // this person still runs the project.
          const now = people.find(p => p.id === me.id)?.role
          if (!now) throw missing()
          if (now !== 'owner') throw appError('GROUP_DISSOLVE_NOT_OWNER', 403)
        }
        // Kept as an event, for each reader's language; the words kept with it are those of whoever dissolved it.
        const event = systemEvent('groups.event.dissolved', {name:me.name})
        const m = append(d, SYSTEM, {kind:'message', body:renderEvent(readerLocale(me), event), marks_json:{dissolved:true, event}})
        const dissolved = {by:{id:me.id,name:me.name}, at:m.created_at.toISOString(), kind:g.kind,
          projectId:g.project_id, projectName:project?.name ?? null, originRequestId:g.origin_request_id,
          members:people.map(({id,name,role}) => ({id,name,role}))}
        // The project and the request that opened the group are handed back, so either can open a new group later.
        Object.assign(g, {meta_json:{...metaOf(g), dissolved}, dissolved_at:m.created_at, dissolved_by:me.id,
          origin_request_id:null, project_id:null, kind:'topic'})
        return { group, snapshot:dissolved }
      })
      let notified = 0, failed = 0
      if (notifyPersonal) {
        // An event: each person is told in their own language (notifyPersonal keeps the words in theirs too).
        const body = systemEvent('groups.event.dissolvedNotice', { by: snapshot.by.name, name: group.name })
        for (const person of snapshot.members) {
          if (person.id === snapshot.by.id) continue
          try {
            // The message store keeps request ids to 128 characters: an id too long to fit is folded, not cut.
            const key = `group-dissolved:${group.id}:${person.id}`
            await notifyPersonal(person, body, key.length <= 128 ? key :
              `group-dissolved:${group.id}:${createHash('sha256').update(person.id).digest('hex')}`, { info: true })
            notified++
          } catch {
            failed++
            console.error('[groups] failed to deliver dissolution notice', group.id)
          }
        }
      }
      return { dissolved:true, group, notified, ...(failed ? { failed } : {}), ...(already ? { already:true } : {}) }
    },
    async transfer(me, id, input = {}, via) {
      const result = await withGroup(me, id, async (d, a) => {
        fields(input, ['to'])
        if (d.group.project_id) throw appError('GROUP_TRANSFER_PROJECT', 400)
        if (d.group.archived_at) throw appError('GROUP_FORBIDDEN', 403, null, { key: 'groups.transfer.archived' })
        if (a.role !== 'owner') throw appError('GROUP_TRANSFER_NOT_OWNER', 403)
        if (typeof input.to !== 'string' || !input.to.trim()) throw err('groups.invalid.transferTo')
        const to = input.to.trim()
        if (to === me.id) throw appError('GROUP_TRANSFER_SELF', 400)
        const target = d.members.find(member => member.user_id === to && !member.left_at)
        if (!target) throw appError('GROUP_TRANSFER_NOT_MEMBER', 400)
        const profile = await identity.getUser(to)
        if (!profile || profile.disabled) throw appError('GROUP_TRANSFER_DISABLED', 400)
        // Someone groups are not open to could not run the group they were handed (the same check as letting them in).
        if (!await allowed({ kind: 'user', id: target.user_id, name: target.user_name })) {
          throw appError('GROUP_TRANSFER_UNAVAILABLE', 400, { name: target.user_name })
        }
        const from = { id: me.id, name: me.name }, transferredTo = { id: target.user_id, name: target.user_name }
        const settled = d.group.settled_at
        const event = systemEvent('groups.event.ownerTransferred', { from: me.name, to: target.user_name })
        const m = append(d, SYSTEM, {
          kind: 'message',
          body: renderEvent(readerLocale(me), event),
          mentions_json: [transferredTo],
          marks_json: { ownerTransfer: { from, to: transferredTo }, event },
        })
        d.group.settled_at = settled
        const mine = d.members.find(member => member.user_id === me.id && !member.left_at)
        mine.role = 'member'
        target.role = 'owner'
        notice(d, m, target.user_id, 'mention')
        d.group.rev++
        const current = await access(d, me, new Map())
        return { group: await summary(d, current, me), transferred: { from, to: transferredTo } }
      // Only the caller's role is read on the way in: a project's group is refused without bringing its list up to date,
      // which would hand its history to the project's newcomers on behalf of a request that changes nothing.
      }, undefined, false)
      await withSummaryDetails([result.group])
      return result
    },
    async detail(me, id, q = {}, via) {
      const result = await withGroup(me, id, async (d, a) => {
        const limit = Number(q.limit ?? 50)
        const before = q.before == null ? undefined : Number(q.before)
        const around = q.around == null ? undefined : Number(q.around)
        const after = q.after == null ? undefined : Number(q.after)
        const cursors = [before, around, after].filter(seq => seq != null)
        const historical = cursors.length > 0
        const offset = Number(q.memberOffset ?? 0)
        if (!Number.isInteger(limit) || limit < 1 || limit > 200 ||
            cursors.length > 1 || cursors.some(seq => !Number.isSafeInteger(seq) || seq < 1) ||
            !Number.isSafeInteger(offset) || offset < 0) throw err('groups.invalid.paging')
        const only = bool(q.tasksOnly)
        await d.load({ noticesFor: me.id })
        const { page, more, newer } = await d.load({ page: { before, around, after, limit, tasksOnly: only } })
        // 补齐当前页消息引用的跨页根任务/根消息（含已结项任务），免得最近 50 条之外的根任务丢失任务态与原序号。

        const refIds = groupMessageReferences(page)
        if (refIds.length) await d.load({ ids: refIds })
        // peek: the panel refreshes an open group in the background and whenever anything changes; that is not the
        // person reading it. The panel says so itself (POST read) once the latest page is actually on screen.
        if (!historical && !only && !bool(q.peek) && page.length) {
          await d.load({ goal: true })
          // Read from the command line, it is the agent that has seen these, not the person: only 「AI 看过」 is noted.
          // The person's own read state (unread count, their @ reminders, work given to them) stays as it was until
          // they look themselves (口径第 36 条：值守 AI 看过不算本人已读).
          if (via === 'human') markRead(d, me, page.at(-1).seq, a.canPost)
          else if (via === 'agent' && page.filter(m => noteSeen(d, m, me, 'agent')).length) d.group.rev++
        }
        const laneDismissed = store.listLaneDismissals ? await store.listLaneDismissals(d.group.id, me.id, d.connection) : {}
        const dismissedTaskIds = Object.keys(laneDismissed).filter(k => k.startsWith('task:')).map(k => k.slice(5))
        if (!only) {
          await d.load({ recentSettledTasks: { since: Date.now() - 24 * 60 * 60_000, extraTaskIds: dismissedTaskIds } })
        }
        const outstanding = new Set(d.states.filter(s => active(s.state)).map(s => s.message_id))
        const openTasks = d.messages.filter(m => !m.recalled_at && outstanding.has(m.id))
          .sort((a, b) => a.seq - b.seq).map(m => messageView(d, m, me))
        const present = new Set([...page, ...openTasks].map(m => m.id))
        const roots = new Set()
        for (const m of page) {
          const marks = marksObject(m)
          const root = marks.discussionTask || /^(?:task|root):(.+)$/.exec(marks.thread || '')?.[1]
          if (root && !present.has(root)) roots.add(root)
        }
        if (roots.size) await d.load({ ids: [...roots] })
        const pageIds = new Set(page.map(m => m.id))
        const openTaskIds = new Set(openTasks.map(m => m.id))
        const extraRootIds = new Set(roots)
        const recentCutoff = Date.now() - 24 * 60 * 60_000
        const byIdAll = new Map(d.messages.map(m => [m.id, m]))
        for (const m of d.messages) {
          if (m.recalled_at || m.kind !== 'task' || pageIds.has(m.id) || openTaskIds.has(m.id)) continue
          const lastTaskAt = Math.max(
            0,
            +new Date(marksOf(m).settled?.at) || 0,
            ...d.states.filter(s => s.message_id === m.id).map(s => +new Date(s.updated_at) || 0),
          )
          const dis = laneDismissed[`task:${m.id}`]
          const updatedSinceDismiss = Boolean(dis && lastTaskAt > (Number(dis.at) || 0))
          if (lastTaskAt >= recentCutoff || updatedSinceDismiss) {
            extraRootIds.add(m.id)
            // 若该跨页已结项任务本身是纯人工发起、无 @Agent 且无 Agent 席位，顺手补一条归属它的最新旁道消息，确保右侧栏能识别并复现卡片。
            const hasAgentTouch = sideLane(m) || (m.mentions_json ?? []).some(p => Array.isArray(p?.agents) && p.agents.length > 0) ||
              d.states.some(s => s.message_id === m.id && Boolean(s.agent))
            if (!hasAgentTouch) {
              const latestSide = [...d.messages]
                .filter(x => !x.recalled_at && !pageIds.has(x.id) && sideLane(x) && laneThreadIdOf(x, byIdAll) === `task:${m.id}`)
                .sort((a, b) => b.seq - a.seq)[0]
              if (latestSide) extraRootIds.add(latestSide.id)
            }
          }
        }
        // Keep pending deliveries outside the chat page visible. A client already holding this
        // group revision reuses its node list. Only opening a particular thread loads its process history.
        const withLanes = bool(q.lanes) && !only && !before
        let laneSnapshot
        if (withLanes && String(q.laneRev ?? '') !== String(d.group.rev)) {
          const nodes = await d.load({ laneNodes: true })
          const context = new Set(nodes.map(m => m.id))
          let parents = nodes
          while (parents.length) {
            const ids = [...new Set(parents.flatMap(m => [m.reply_to_id, marksOf(m).discussionTask,
              marksOf(m).thread?.split(':').slice(1).join(':')]).filter(id => id && !context.has(id)))]
            if (!ids.length) break
            for (const id of ids) context.add(id)
            await d.load({ ids })
            const wanted = new Set(ids)
            parents = d.messages.filter(m => wanted.has(m.id))
          }
          laneSnapshot = d.messages.filter(m => context.has(m.id) && !pageIds.has(m.id) && !openTaskIds.has(m.id))
            .map(m => messageView(d, m, me))
        }
        const threadRoots = [...extraRootIds]
          .map(rid => d.messages.find(m => m.id === rid && !m.recalled_at && !pageIds.has(m.id) && !openTaskIds.has(m.id)))
          .filter(Boolean)
          .sort((a, b) => a.seq - b.seq)
          .map(m => messageView(d, m, me))
        const group = await summary(d, a, me)
        const board = turns && !historical && !only ? await turnBoard(d, me) : null
        if (board) group.turns = a.canPost ? board.mine.length : 0
        return {
          group,
          announcement: metaOf(d.group).announcement ?? null,
          // How far this person had read, for the panel to tell the mentions they have not seen yet. Kept out of `group`,
          // which is the same as in the group list.
          readSeq: Number(prefOf(d, me.id)?.last_read_seq ?? 0),
          ...(board ? { turns: board } : {}),
          // The person's seat questions still waiting on them, wherever they are in the history: the panel lists them above
          // the input box (one line each) and jumps to the message itself, so an older one is not left behind a red dot.
          seatCalls: d.messages.filter(m => callWaiting(m, me.id)).sort((x, y) => x.seq - y.seq).map(m => messageView(d, m, me)),
          // A project's group, for whoever runs the project: the project's people not in it, whom they may let in.
          ...(a.roster && a.canPost && (a.role === 'owner' || metaOf(d.group).inviteManagersOnly !== true) ? {
            addable: a.roster.filter(p => !a.members.some(m => m.id === p.id)).map(({ id, name }) => ({ id, name })),
          } : {}),
          members: a.members.slice(offset, offset + 50),
          membersMore: a.members.length > offset + 50,
          openTasks,
          threadRoots,
          deliveryEvals: store.listDeliveryEvals ? deliveryEvalView(await store.listDeliveryEvals(d.group.id, Date.now() - DELIVERY_EVAL_TTL_MS, d.connection)) : {},
          lineAcks: store.listLineAcks ? lineAckView(await store.listLineAcks(d.group.id, d.connection)) : {},
          laneDismissed,
          privateNudges: Object.fromEntries(Object.entries(metaOf(d.group).privateNudges || {})
            .filter(([, nudge]) => nudge.senderId === me.id && Date.now() - nudge.at < NUDGE_GAP_MS)
            .map(([key, nudge]) => [key, nudge.at])),
          laneViews: await store.laneViews?.(id, me.id, d.connection),
          laneNodesComplete: withLanes,
          ...(withLanes ? { laneSnapshotRev: Number(d.group.rev), ...(laneSnapshot ? { laneSnapshot } : {}) } : {}),
          laneDismissRev: Number(d.group.rev),
          messages: page.map(m => messageView(d, m, me)),
          hasMore: more,
          ...(newer === undefined ? {} : { hasNewer: newer }),
          // The faces and their names, in the reader's language (emojis, emojiGroups, emojiOld, emojiQuick).
          ...emojiDesign(readerLocale(me)),
          // What the send button may offer beyond plain sending. The panel shows only what is listed.
          sendOptions: ['urgent'],
        }
      })
      await withSummaryDetails([result.group])
      const profiles = await cards(result.members, { locale: readerLocale(me) })
      // An Agent with no card of its own goes by its person's name, said in the reader's language.
      const agentName = name => t(readerLocale(me), 'groups.agent.defaultName', { name })
      result.members = result.members.map(p => {
        const { name, avatar, bio, clients, named = false } = profiles.get(p.id) || { name: agentName(p.name), avatar: '', bio: '', clients: [] }
        return { ...p, agent: { name, avatar, bio, clients, named: Boolean(named) } }
      })
      // Whose AI is on duty for them now: one lookup for everyone on this page of members.
      const duties = onDuty ? await onDuty(result.members.map(p => p.id)) : new Map()
      if (duties.size) result.members = result.members.map(p => duties.has(p.id) ? { ...p, onDuty: duties.get(p.id) } : p)
      return result
    },
    async handoff(me, groupId, messageId, input) {
      fields(input, ['agent', 'desktop'])
      if (typeof input.agent !== 'string' || !Object.hasOwn(AGENT_NAMES, input.agent)) throw err('groups.invalid.mentionAgents')
      return withGroup(me, groupId, async d => {
        await d.load({ ids: [messageId], noticesOf: messageId })
        const message = msgOf(d, messageId)
        const marks = marksOf(message)
        const step = desktopStep(marks.desktopHandoffs?.[me.id], input.agent, input.desktop)
        if (step || marks.desktopHandoffs?.[me.id]) {
          const owners = { ...marks.desktopHandoffs }
          if (step) owners[me.id] = step
          else delete owners[me.id]
          marks.desktopHandoffs = owners
          message.marks_json = { ...marks }
          if (step && step.phase !== 'commit') {
            d.group.rev++
            return { desktop: step }
          }
        }
        message.marks_json = { ...marks, handoffs: { ...marks.handoffs, [me.id]: input.agent } }
        notice(d, message, me.id, 'mention', null, true)
        const notices = d.notices.filter(row => row.user_id === me.id && row.message_id === messageId && row.kind !== 'outcome')
        for (const row of notices) Object.assign(row, { announced_at: null, held_at: null, held_by: null, read_at: null })
        d.group.rev++
        const view = messageView(d, message, me)
        if (step) return { desktop: step }
        if (onUserEvent) {
          try {
            onUserEvent(me.id, {
              type: 'message.handoff',
              messageId: message.id,
              groupId: d.group.id,
              groupName: d.group.name,
              fromId: message.from_id,
              fromName: message.from_name,
              body: message.body ?? '',
              toAgent: input.agent,
              sentAt: message.created_at,
            })
          } catch { /* best effort */ }
        }
        return { message: view }
      })
    },

    async historyTasks(me, id, q = {}) {
      const status = String(q.status ?? 'settled').trim() || 'settled'
      if (!['settled', 'all', 'open'].includes(status)) throw err('groups.invalid.historyStatus')
      const limit = Number(q.limit ?? 20)
      const beforeSeq = q.beforeSeq == null || q.beforeSeq === '' ? null : Number(q.beforeSeq)
      if (!Number.isInteger(limit) || limit < 1 || limit > 50 ||
          (beforeSeq != null && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1))) {
        throw err('groups.invalid.paging')
      }
      return withGroup(me, id, async d => {
        const res = await store.listGroupTasks(d.group.id, { status, beforeSeq, limit }, d.connection)
        const viewData = { ...d, messages: res.tasks, states: res.states }
        const activeTaskIds = new Set(res.states.filter(s => active(s.state)).map(s => s.message_id))
        const tasks = res.tasks.map(m => {
          const view = messageView(viewData, m, me)
          const lastTs = res.lastAtByTask.get(m.id) || +new Date(m.created_at) || 0
          return {
            ...view,
            replyCount: res.replyCounts.get(m.id) || 0,
            lastAt: lastTs ? new Date(lastTs).toISOString() : view.sentAt,
            settled: Boolean(marksOf(m).settled) || !activeTaskIds.has(m.id),
          }
        })
        return { tasks, hasMore: Boolean(res.hasMore), nextBeforeSeq: res.nextBeforeSeq ?? null }
      }, undefined, false)
    },
    async taskThread(me, id, mid, q = {}) {
      const taskId = String(mid ?? '').trim()
      if (!taskId) throw err('groups.invalid.historyId')
      const limit = Number(q.limit ?? 100)
      const beforeSeq = q.beforeSeq == null || q.beforeSeq === '' ? null : Number(q.beforeSeq)
      if (!Number.isInteger(limit) || limit < 1 || limit > 200 ||
          (beforeSeq != null && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1))) {
        throw err('groups.invalid.paging')
      }
      return withGroup(me, id, async d => {
        const res = await store.getTaskThreadMessages(d.group.id, taskId, { beforeSeq, limit }, d.connection)
        if (!res) throw appError('MESSAGE_NOT_FOUND', 404)
        const viewData = { ...d, messages: [res.root, ...res.messages], states: res.states }
        return {
          root: messageView(viewData, res.root, me),
          messages: res.messages.map(m => messageView(viewData, m, me)),
          hasMore: Boolean(res.hasMore),
          nextBeforeSeq: res.nextBeforeSeq ?? null,
        }
      }, undefined, false)
    },
    async searchSidebar(me, id, q = {}) {
      const kinds = ['msg', 'task', 'file', 'mine']
      const kind = q.kind
      if (kind !== 'all' && !kinds.includes(kind)) throw err('groups.invalid.searchType')
      const needle = string(q.q ?? '', 100, kind === 'all').toLowerCase()
      const before = q.before == null || q.before === '' ? null : Number(q.before)
      const requested = Number(q.limit ?? 30)
      if (!Number.isSafeInteger(requested) || requested < 1 ||
          (before != null && (!Number.isSafeInteger(before) || before < 1))) throw err('groups.invalid.paging')
      const limit = kind === 'all' ? 3 : Math.min(requested, 100)
      return readGroup(me, id, async d => {
        const count = kind === 'all'
        const results = {}
        const matches = []
        for (const category of count ? kinds : [kind]) {
          const options = { kind: category, needle, before, uid: me.id }
          if (category === 'file') {
            results.file = await searchGroupResources(d, { ...options, limit, count })
            continue
          }
          const rows = await d.sidebarRows({ ...options, limit: limit + (count ? 0 : 1) })
          const ids = rows.slice(0, limit).map(m => m.id)
          matches.push(...ids)
          results[category] = count
            ? { items: ids, total: await d.sidebarRows({ ...options, count: true }) }
            : { items: ids, more: rows.length > limit }
        }
        if (matches.length) {
          await d.load({ ids: [...new Set(matches)] })
          const byId = new Map(d.messages.map(m => [m.id, m]))
          const refs = groupMessageReferences(matches.map(id => byId.get(id)))
          if (refs.length) await d.load({ ids: refs })
          for (const category of ['msg', 'task', 'mine']) {
            const result = results[category]
            if (result) result.items = result.items.map(id => messageView(d, byId.get(id), me))
          }
        }
        return count ? results : results[kind]
      })
    },
    async searchInGroup(me, id, q = {}) {
      const type = String(q.type ?? 'all').trim() || 'all'
      if (!['all', 'text', 'file', 'image'].includes(type)) throw err('groups.invalid.searchType')
      const text = String(q.q ?? '').trim()
      if ([...text].length > 100) throw err('groups.invalid.searchLength')
      const limit = Number(q.limit ?? 20)
      const beforeSeq = q.beforeSeq == null || q.beforeSeq === '' ? null : Number(q.beforeSeq)
      if (!Number.isInteger(limit) || limit < 1 || limit > 50 ||
          (beforeSeq != null && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1))) {
        throw err('groups.invalid.paging')
      }
      return readGroup(me, id, async d => {
        if (!text && type !== 'file' && type !== 'image') {
          return { items: [], hasMore: false, nextBeforeSeq: null }
        }
        const res = await store.searchGroupMessages(d.group.id, { q: text, type, beforeSeq, limit }, d.connection)
        const items = res.items.map(({ message: m, matchedAttachments }) => {
          const matchedPub = publicFiles(matchedAttachments)
          const visibleAtts = (type === 'file' || type === 'image' || matchedPub.length > 0)
            ? matchedPub
            : publicFiles(parseAttachments(m.attachments_json))
          return {
            id: m.id,
            groupId: d.group.id,
            seq: Number(m.seq),
            from: { id: m.from_id, name: m.from_name, ...(m.from_agent ? { agent: m.from_agent } : {}) },
            kind: m.kind,
            lane: sideLane(m) ? 'side' : 'main',
            body: String(m.body ?? ''),
            sentAt: m.created_at instanceof Date ? m.created_at.toISOString() : String(m.created_at ?? ''),
            attachments: visibleAtts,
            matchedAttachments: matchedPub,
          }
        })
        return { items, hasMore: Boolean(res.hasMore), nextBeforeSeq: res.nextBeforeSeq ?? null }
      })
    },
    // What a duty may still say of these messages of one group, by id: { body } while this person can read it there,
    // { gone: 'recalled' } once it is taken back. Someone no longer in the group gets the group's own refusal.
    // 「在跟」：本人在各群里点了「我来跟」、还没放手也没做完的线（答复值守「等你定」时答应了以后做的，也记成这样）。
    // 每件：哪个群、哪件事（事和线的编号，「做完了」「放手」照右侧一样点）、答应了谁（线主；线是本人的派活线时是派活人）、几点起。
    // 群进不去了、原消息撤回了的不列。preview 是原消息开头几个字，只给本人在面板上看，通知里不说。
    async followingOf(me) {
      if (me?.kind !== 'user' || !store.listClaimsOf) return []
      const byGroup = new Map()
      for (const r of await store.listClaimsOf(me.id)) {
        if (!/^(?:task|root):/.test(String(r.thread_id))) continue
        byGroup.set(r.group_id, [...byGroup.get(r.group_id) || [], r])
      }
      const out = []
      for (const [gid, list] of byGroup) {
        try {
          out.push(...await withGroup(me, gid, async (d, a) => {
            const rootOf = r => r.thread_id.slice(r.thread_id.indexOf(':') + 1)
            await d.load({ ids: [...new Set(list.map(rootOf))] })
            const nameOf = id => a.members?.find(p => p.id === id)?.name || d.messages.find(m => m.from_id === id)?.from_name || ''
            return list.flatMap(r => {
              const root = d.messages.find(m => m.id === rootOf(r))
              if (!root || root.recalled_at) return []
              const ownerId = String(r.line_key).split('|')[0]
              const toId = ownerId && ownerId !== me.id ? ownerId : root.from_id
              return [{ kind: 'group', groupId: gid, groupName: d.group.name || '', threadId: r.thread_id, lineKey: r.line_key, messageId: root.id,
                to: { id: toId, name: toId === me.id ? me.name || '' : nameOf(toId) }, what: '', preview: [...String(root.body ?? '').replace(/\s+/g, ' ').trim()].slice(0, 60).join(''),
                since: new Date(Number(r.acked_at) || Date.now()) }]
            })
          }, undefined, true))
        } catch (e) {
          if (![403, 404].includes(e.statusCode) && !['GROUP_NOT_FOUND', 'GROUP_DISSOLVED'].includes(e.code)) throw e
        }
      }
      return out.sort((x, y) => +x.since - +y.since)
    },
    // 本人答复值守「等你定」时答应了以后做（），原消息在群里：记成他在跟这件事，和他自己点「我来跟」记的是同一行，
    // 右侧照样点得到「做完了」「放手」。只由本人的答复产生，AI 不能替人认领（第 36 条）。线：派给他的活是他自己的那条线，
    // 别的是找他的那个人那条线（人|他的 AI）。本人自己发的话没有可答应的人，不记。已在跟的不动。
    async followFromDuty(me, gid, messageId) {
      return withGroup(me, gid, async (d, a) => {
        if (!a.canPost) return null
        await d.load({ ids: [messageId], goal: true })
        const m = d.messages.find(x => x.id === messageId)
        if (!m || m.recalled_at) return null
        // 顺着回复链往上取全，事的编号才和面板上的一样。
        for (let at = m, steps = 0; at?.reply_to_id && steps < 40; steps++) {
          if (!d.messages.some(x => x.id === at.reply_to_id)) await d.load({ ids: [at.reply_to_id] })
          at = d.messages.find(x => x.id === at.reply_to_id)
        }
        const byId = new Map(d.messages.map(x => [x.id, x]))
        const threadId = laneThreadIdOf(m, byId)
        if (!/^(?:task|root):/.test(threadId) || threadId.length > 80) return null
        const rootId = threadId.slice(threadId.indexOf(':') + 1)
        const mine = threadId.startsWith('task:') && d.states.find(s => s.message_id === rootId && s.user_id === me.id && active(s.state))
        const lineKey = mine ? `${me.id}|${mine.agent || ''}` : `${m.from_id}|${m.from_agent || ''}`
        if (!mine && m.from_id === me.id) return null
        if (lineKey.length > 170) return null
        const claimedItem = lineClaimedItem(me.id), ended = [lineReleasedItem(me.id), lineFinishedItem(me.id)]
        if (ended.some(item => item.length > 64)) return null
        const rows = (await store.listLineAcks(d.group.id, d.connection)).filter(r => r.thread_id === threadId && r.line_key === lineKey)
        if (rows.some(r => r.item_id === claimedItem)) return { kind: 'group', groupId: gid, threadId, lineKey }
        for (const r of rows.filter(r => ended.includes(r.item_id))) await store.putLineAck(d.group.id, threadId, lineKey, r.item_id, null, d.connection)
        await store.putLineAck(d.group.id, threadId, lineKey, claimedItem, { userId: me.id, throughSeq: Number(d.group.last_seq) || 0, ackedAt: Date.now() }, d.connection)
        return { kind: 'group', groupId: gid, threadId, lineKey }
      }, undefined, false)
    },
    async dutyOriginals(me, groupId, messageIds, connection) {
      return withGroup(me, groupId, async d => {
        await d.load({ ids: messageIds })
        // A line kept as an event (a pat, a report without words of its own) is said in this person's language.
        return new Map(messageIds.map(id => {
          const m = d.messages.find(x => x.id === id)
          return [id, !m || m.recalled_at ? { gone: 'recalled' } : { body: shownBody(readerLocale(me), m), ...dutyAttachmentInfo(m.attachments_json, readerLocale(me)) }]
        }))
      }, undefined, false, connection)
    },
    // One such message with what came before it up its reply chain (at most `limit`, oldest first; taken-back ones
    // left out): { original: { body } | { gone }, before: [{ from, text, at, duty }] }. Refused as dutyOriginals is.
    async dutyContext(me, groupId, messageId, limit = 5) {
      return withGroup(me, groupId, async d => {
        await d.load({ ids: [messageId] })
        const m = d.messages.find(x => x.id === messageId)
        if (!m || m.recalled_at) return { original: { gone: 'recalled' }, before: [] }
        const before = []
        // Each step goes to an earlier message of this group; a chain is followed so far at most.
        for (let at = m, steps = 0; at.reply_to_id && before.length < limit && steps < 4 * limit; steps++) {
          await d.load({ ids: [at.reply_to_id] })
          const prior = d.messages.find(x => x.id === at.reply_to_id)
          if (!prior || Number(prior.seq) >= Number(at.seq)) break
          if (!prior.recalled_at) before.push(prior)
          at = prior
        }
        const locale = readerLocale(me)
        return { original: { body: shownBody(locale, m), ...dutyAttachmentInfo(m.attachments_json, locale) }, before: before.reverse().map(p => ({
          from: { id: p.from_id, name: p.from_id === SYSTEM.id ? systemName(locale) : p.from_name },
          text: shownBody(locale, p), at: p.created_at, duty: Boolean(marksOf(p).duty) })) }
      }, undefined, false)
    },
    // body null: nothing is said (one of the duty's fixed sentences held back by its limits); only the task the original
    // hands the person goes with the item's state, with `note` as its line, where there still is such a task open. Null then.
    async dutyReply(me, item, { body, note, mark, state }, connection) {
      return withGroup(me, item.group_id, async (d, a) => {
        const silent = body == null
        if (!a.canPost) { if (silent) return null; throw forbidden() }
        await d.load({ ids: [item.source_id], goal: true, noticesOf: item.source_id })
        const parent = silent ? d.messages.find(x => x.id === item.source_id && !x.recalled_at) : msgOf(d, item.source_id)
        if (!parent) return null
        const owned = d.states.filter(s => s.message_id === parent.id && s.user_id === me.id && !goalAgentTask(d, parent, s))
        const assignment = owned.find(s => s.agent === mark.agent) || owned.find(s => !s.agent) || owned[0]
        const promised = !silent && state === 'replied' && item.state === 'escalated' && Boolean(item.owner_answered_at) && ownerPromisesLater(item.owner_answer)
        if (assignment && parent.kind === 'task') {
          if (!active(assignment.state)) { if (silent) return null; throw conflict('groups.conflict.assignmentSettled') }
          Object.assign(assignment, { state: promised ? 'working' : { escalated: 'working', declined: 'declined', replied: 'done' }[state],
            note: [...(body ?? note ?? '')].slice(0, 1000).join(''), updated_at: now(), wait_what: null, wait_ref: null })
          for (const n of d.notices.filter(n => n.message_id === parent.id && n.user_id === me.id)) n.read_at ??= now()
        }
        if (!assignment && item.why === 'task') { if (silent) return null; throw conflict('groups.conflict.otherSeat') }
        if (silent) {
          if (assignment) settle(d)
          return null
        }
        const report = assignment && state !== 'escalated' && !promised
        const m = append(d, me, { kind: report ? 'report' : 'message', body, from_agent: mark.agent,
          reply_to_id: parent.id, marks_json: { duty: mark, presence: dutyPresence(item) } }, { by: 'agent' })
        if (report) notice(d, m, parent.from_id, 'outcome', me.id)
        if (assignment) settle(d)
        return messageView(d, m, me)
      }, undefined, true, connection)
    },
    async send(me, id, input, via, connection) {
      try {
        const result = await writeWithFiles(me, id, input.attachments, (d, a, preview, prepared) =>
          send(d, a, me, input, preview, prepared, via), connection)
        // Written: each app the message names hears of it (queued before this answers; never throws). A message sent
        // again under the same request id is the one written before, and nobody hears of it twice.
        const named = result?.[APP_MENTIONS]
        if (named && appMentions) {
          for (const app of named.apps) {
            await appMentions.mentioned({ appId: app.id, groupId: named.groupId, groupName: named.groupName, messageId: named.messageId, user: named.user, text: named.text,
              mentionedAt: mentionSpans(named.text, app.name), replyToId: named.replyToId, files: named.files })
          }
        }
        if (onStrongPokeAutoResolve && input?.replyToId) {
          await onStrongPokeAutoResolve({ sourceType: 'group', messageId: String(input.replyToId), targetId: me.id })
        }
        return result
      } catch (error) {
        if (connection || !error.goalGuardMeta) throw error
        await withGroup(me, id, async d => {
          const incoming = error.goalGuardMeta
          await d.load({ goal: true })
          const goal = d.goals.find(item => item.id === incoming.goalId && item.state === 'running' &&
            +new Date(item.expires_at) > Date.now())
          if (!goal) return
          // The original write transaction rolled back. Re-read under the group lock and
          // merge only this rejection's additive marker. Never restore the stale snapshot.
          const current = guardMeta(d, goal).goalSpeech
          const rejection = incoming.round || incoming.quota
          current.blocked = [...current.blocked, rejection.blockedEntry]
            .filter(item => Date.now() - Number(item.at) < GOAL_SPEECH_WINDOW_MS)
            .slice(-GOAL_SPEECH_BLOCKED_LIMIT)
          if (incoming.round) {
            const entry = current.threads?.[incoming.round.thread]
            if (entry && Number(current.epoch || 0) === Number(incoming.round.epoch)) {
              if (incoming.round.noticeSent) entry.noticed = true
              // Still being tried: as recent as the conversations spoken in, so it is not the one dropped next.
              touchThread(current, entry)
            }
          }
          if (incoming.quota && Number(current.epoch || 0) === Number(incoming.quota.epoch)) {
            const { seatKey, at, noticeSent } = incoming.quota
            if (noticeSent && at > Number(current.quotaNotices?.[seatKey] || 0)) {
              current.quotaNotices[seatKey] = at
            }
          }
          d.group.meta_json = { ...metaOf(d.group), goalSpeech: current }
        }, undefined, false)
        throw error
      }
    },
    async update(me, id, action, input = {}, via = 'agent') {
      const result = await withGroup(me, id, async (d, a) => {
        fields(input, {
          read: ['seq', 'shown'],
          prefs: ['muted'],
          patch: ['name', 'purpose', 'inviteManagersOnly'],
          members: ['add', 'remove'],
          leave: []
        }[action])
        if (action === 'read') {
          if (!Number.isSafeInteger(input.seq) || input.seq < 0 || input.seq > d.group.last_seq) throw err(
            'groups.invalid.seq')
          // shown: the seat questions the panel has put in front of the person. Only the panel (the person) may say so.
          if (input.shown !== undefined && (!Array.isArray(input.shown) || input.shown.length > 100 ||
            input.shown.some(id => typeof id !== 'string' || id.length > 64))) throw err('groups.invalid.shown')
          const shown = via === 'human' ? [...new Set(input.shown ?? [])] : []
          await d.load({ noticesFor: me.id, goal: true, ids: shown })
          // An agent saying it read the group is not the person reading it (口径第 36 条).
          if (via === 'human') markRead(d, me, input.seq, a.canPost, shown)
        } else if (action === 'prefs') {
          if (typeof input.muted !== 'boolean') throw err('groups.invalid.muted')
          const pref = prefOf(d, me.id) || join(d, me, 'project')
          if (Number(pref.muted) !== Number(input.muted)) {
            pref.muted = Number(input.muted)
            d.group.rev++
          }
        } else {
          if (action !== 'leave') {
            if (!a.canPost) throw forbidden()
            const adding = action === 'members' && ids(input.add).length > 0
            if (adding && dutyOrigin(d.group)) throw dutyAlone()
            if (a.role !== 'owner') {
              if (!adding || ids(input.remove).length) throw forbidden()
              if (metaOf(d.group).inviteManagersOnly === true) throw appError('GROUP_INVITE_RESTRICTED', 403)
            }
          } else if (!d.group.project_id && !a.canPost) throw forbidden()
          if (action === 'patch') {
            if (d.group.project_id && input.name === undefined && input.purpose === undefined && input.inviteManagersOnly === undefined) throw forbidden()
            if (input.inviteManagersOnly !== undefined) {
              if (dutyOrigin(d.group)) throw dutyAlone()
              if (typeof input.inviteManagersOnly !== 'boolean') throw err('groups.invalid.inviteSetting')
              const meta = { ...metaOf(d.group) }
              if (input.inviteManagersOnly) meta.inviteManagersOnly = true
              else delete meta.inviteManagersOnly
              d.group.meta_json = meta
            }
            if (input.name !== undefined) d.group.name = notReserved(string(input.name, 80, true), 'auth.reserved.groupName')
            if (input.purpose !== undefined) d.group.purpose = string(input.purpose, 500)
          } else {
            const remove = action === 'leave' ? [me.id] : ids(input.remove)
            if (action !== 'leave' && remove.includes(me.id)) throw err('groups.invalid.useLeave')
            if (d.group.project_id) {
              const current = new Set(a.members.map(member => member.id))
              if (remove.some(uid => !current.has(uid))) throw err('groups.invalid.notInGroup')
              if (action === 'leave' && a.role === 'owner' &&
                  a.members.filter(member => member.role === 'owner' && member.id !== me.id).length === 0) {
                throw err('groups.invalid.ownerCannotLeave')
              }
              const add = action === 'leave' ? [] : await resolvePeople(input.add)
              const projectRoster = new Map((await freshRoster(a.project)).map(member => [member.id, member]))
              const outside = add.filter(person => !projectRoster.has(person.id))
              if (outside.length) {
                throw appError('GROUP_NOT_IN_PROJECT', 400, { count: outside.length, names: namesIn(readerLocale(me), outside), project: a.project.name })
              }
              const removed = removedOf(d.group), picked = pickedOf(d.group)
              for (const uid of remove) {
                removed.add(uid)
                picked?.delete(uid)
              }
              await closeRemovedGoalSeats(d, remove, readerLocale(me))
              d.group.meta_json = { ...metaOf(d.group), removed: [...removed].sort(), ...(picked ? { picked: [...picked].sort() } : {}) }
              letIntoProjectGroup(d.group, add.map(person => person.id))
              a.members = withoutRemoved(d.group, [...projectRoster.values()])
              // A group that keeps its own list keeps to the size of any group; one that holds a whole project does not.
              if (picked && a.members.length > 50) throw err('groups.invalid.groupFull')
            } else {
              const add = await resolvePeople(action === 'leave' ? [] : input.add)
              const remaining = a.members.map(m => m.id).filter(uid => !remove.includes(uid))
              if (new Set([...remaining, ...add.map(p => p.id)]).size > 50) throw err('groups.invalid.groupFull')
              for (const uid of remove) {
                const p = prefOf(d, uid)
                if (!p || p.left_at) throw err('groups.invalid.notInGroup')
                await d.load({ noticesFor: uid })
                p.left_at = now()
                for (const n of d.notices) {
                  if (n.user_id === uid) n.read_at ??= now()
                }
              }
              // Serialize admission and its historical grants; ordinary sends share outside the lock.
              if (add.some(p => !a.members.some(x => x.id === p.id))) await d.load({ attachments: true })
              for (const p of add) {
                if (!a.members.some(x => x.id === p.id)) {
                  join(d, p, 'member')
                  await shareHistory(entryBindings(d), p)
                }
              }
              if (action === 'leave' && a.role === 'owner') {
                const next = d.members.filter(m => !m.left_at).sort((x, y) => x.joined_at - y.joined_at ||
                  Buffer.compare(Buffer.from(x.user_id), Buffer.from(y.user_id)))[0]
                if (next) next.role = 'owner'
                else d.group.archived_at = now()
              }
            }
          }
          d.group.rev++
        }
        if (action === 'leave') return { left: true }
        const current = d.group.project_id ? a : await access(d, me, new Map())
        return { group: await summary(d, current, me) }
      })
      if (result.group) await withSummaryDetails([result.group])
      return result
    },
    /** 已阅, pressed by the person in the panel. From the command line it is only their agent having seen it. */
    ack(me, id, mid, via) {
      return withGroup(me, id, async (d, a) => {
          await d.load({ ids: [mid], noticesFor: me.id, goal: true })
        const m = msgOf(d, mid)
        if (!audience(d, m).has(me.id)) throw err('groups.invalid.notForYou')
        if (via === 'human' ? seenByPerson(d, a, m, me) : noteSeen(d, m, me, 'agent')) d.group.rev++
        return { message: messageView(d, m, me) }
      }, undefined, false)
    },
    async participation(me, id, mid, action, on) {
      const result = await withGroup(me, id, async d => {
        await d.load({ ids: [mid] })
        const m = msgOf(d, mid)
        const marks = changePresence({ ...marksOf(m) }, m.body, m.from_id, me, action, on)
        if (marks) {
          m.marks_json = marks
          d.group.rev++
        }
        return { message: messageView(d, m, me), ask: Boolean(marks && action === 'review-ask'), group: d.group.name }
      })
      const { message } = result
      if (result.ask) await notifyReview?.({ id: message.fromId, name: message.from }, mid, me, { id, name: result.group })
      return { message }
    },
    react(me, id, mid, input = {}, via) {
      return withGroup(me, id, async (d, a) => {
        if (!a.canPost) throw forbidden()
        fields(input, ['emoji', 'on', 'fromAgent'])
        if (!EMOJIS.includes(input.emoji)) throw err('groups.invalid.emoji', { emojis: EMOJIS.join(' ') })
        if (input.on !== undefined && typeof input.on !== 'boolean') throw err('groups.invalid.emojiOn')
        const by = via === 'human' ? 'human' : 'agent'
        const agent = by === 'agent' && input.fromAgent ? notReserved(string(input.fromAgent, 32), 'auth.reserved.agentName') : ''
        await d.load({ ids: [mid], ...(by === 'human' ? { noticesFor: me.id, goal: true } : agent ? { goal: true } : {}) })
        const m = msgOf(d, mid)
        if (marksOf(m).pat) throw err('groups.invalid.reactPat')
        const list = marksOf(m).reactions ?? []
        const same = r => r.id === me.id && r.emoji === input.emoji && r.by === by
        const has = list.some(same)
        if (has === (input.on !== false)) return { message: messageView(d, m, me) }
        if (has) {
          m.marks_json = { ...marksOf(m), reactions: list.filter(r => !same(r)) }
        } else {
          if (by === 'agent' && m.from_id === me.id) throw err('groups.invalid.reactOwn')
          if (list.length >= 200) throw err('groups.invalid.tooManyReactions')
          if (by === 'agent') spendAgentTouch(d, me)
          m.marks_json = { ...marksOf(m), reactions: [...list, {
            emoji: input.emoji, id: me.id, name: me.name, by, at: now().toISOString(), ...(agent ? { agent } : {}),
          }] }
          // A person who puts a face on a message meant for them has seen it: one press does both.
          if (by === 'human' && audience(d, m).has(me.id)) seenByPerson(d, a, m, me)
        }
        if (agent) touchGoalSeat(d, me.id, agent)
        d.group.rev++
        return { message: messageView(d, m, me) }
      }, undefined, false)
    },
    // 公告独立于群说明和置顶。群列表只带摘要，打开时取最新正文。
    announcement(me, id, via = 'human') {
      return readGroup(me, id, (d, a) => ({
        announcement: metaOf(d.group).announcement ?? null,
        canEdit: via === 'human' && a.canPost && canPin(d.group, a.role),
      }))
    },
    publishAnnouncement(me, id, input) {
      return withGroup(me, id, (d, a) => {
        if (!a.canPost || !canPin(d.group, a.role)) {
          throw forbidden()
        }
        fields(input, ['body', 'version'])
        if (input.version !== null && typeof input.version !== 'string') throw err('groups.announcement.version')
        const body = string(input.body, 5000, true)
        const meta = metaOf(d.group)
        const previous = meta.announcement
        if (previous?.body === body) return { announcement: previous }
        if (input.version !== (previous?.version ?? null)) throw conflict('groups.announcement.stale')
        const announcement = { body, version: randomUUID(), by: { id: me.id, name: me.name }, at: now().toISOString() }
        d.group.meta_json = { ...meta, announcement }
        const settled = d.group.settled_at
        const event = systemEvent(previous ? 'groups.event.announcementUpdated' : 'groups.event.announcementPosted', { name: me.name })
        append(d, SYSTEM, { kind: 'message', body: renderEvent(readerLocale(me), event), marks_json: { event } })
        d.group.settled_at = settled
        return { announcement }
      })
    },
    /**
     * Keeps a message at the top of the group for everyone, or takes it down again. For whoever runs the group; at most
     * PIN_LIMIT at a time. Asking twice for the same thing changes nothing.
     */
    async pin(me, id, mid, on = true) {
      const result = await withGroup(me, id, async (d, a) => {
        if (!canPin(d.group, a.role)) throw appError('GROUP_FORBIDDEN', 403, null, { key: 'groups.pin.forbidden' })
        const pins = pinsOf(d.group)
        const pinned = pins.some(p => p.id === mid)
        if (on && !pinned) {
          await d.load({ ids: [mid] })
          const m = d.messages.find(x => x.id === mid)
          if (!m) throw missing()
          if (m.recalled_at) throw conflict('groups.conflict.pinRecalled')
          const marks = marksOf(m), locale = readerLocale(me)
          if (marks.pat || marks.goalEvent || marks.dissolved) throw err('groups.invalid.pinKind')
          if (pins.length >= PIN_LIMIT) throw appError('GROUP_PIN_LIMIT', 409, { count: PIN_LIMIT })
          // A line kept as an event is pinned with it, so that every reader's bar says it in their own words.
          d.group.meta_json = { ...metaOf(d.group), pins: [...pins, {
            id: m.id, seq: Number(m.seq), from: m.from_name, fromId: m.from_id,
            snippet: pinLine({ ...m, body: shownBody(locale, m) }, locale),
            by: { id: me.id, name: me.name }, at: now().toISOString(), ...(isEvent(marks.event) ? { event: marks.event } : {}),
          }] }
          d.group.rev++
        } else if (!on && pinned) {
          d.group.meta_json = { ...metaOf(d.group), pins: pins.filter(p => p.id !== mid) }
          d.group.rev++
        }
        return { pins: pinViews(d.group, readerLocale(me)), group: await summary(d, a, me) }
      })
      await withSummaryDetails([result.group])
      return result
    },
    /** A pat: one small line in the group, no reminder. */
    pat(me, id, input = {}, via) {
      return withGroup(me, id, async (d, a) => {
        if (!a.canPost) throw forbidden()
        fields(input, ['userId', 'requestId', 'fromAgent'])
        const request = string(input.requestId, 128, true)
        const [target] = requiredMembers(a, [input.userId], 1)
        await d.load({ request: { from: me.id, id: request } })
        const prior = d.messages.find(m => m.from_id === me.id && m.request_id === request)
        if (prior && !marksOf(prior).pat) throw conflict('groups.conflict.requestId')
        if (prior) return { message: messageView(d, prior, me) }
        if (target.id === me.id) throw err('groups.invalid.patSelf')
        // Whose hand: held and counted alike (trackAiStreak), whatever name came with it, a blank one included.
        const by = via === 'human' ? 'human' : 'agent'
        // A group that has stopped taking what AIs say says so first, rather than "pat again later".
        if (by === 'agent') await holdAiStreak(d, me)
        const at = Date.now()
        const pats = Object.fromEntries(Object.entries(metaOf(d.group).pats ?? {}).filter(([, when]) => at - when < PAT_GAP_MS))
        const key = me.id + '>' + target.id
        if (pats[key]) throw tooOften('groups.light.patAgain', { name: target.name })
        const agent = via === 'human' ? null : input.fromAgent ? notReserved(string(input.fromAgent, 32), 'auth.reserved.agentName') : 'agent'
        if (agent) spendAgentTouch(d, me)
        // A pat from a named Agent is that seat doing something; a person's pat or a nameless one is not.
        const seatAgent = agent && agent !== 'agent' ? agent : null
        if (seatAgent) await d.load({ goal: true })
        d.group.meta_json = { ...metaOf(d.group), pats: { ...pats, [key]: at } }
        // A pat is not work: a group whose work is finished stays finished.
        const settled = d.group.settled_at
        // Its line is an event: each reader sees it in their own language, the words kept are the patter's.
        const event = systemEvent('groups.event.pat', { name: target.name })
        const m = append(d, me, {
          kind: 'message', body: renderEvent(readerLocale(me), event), request_id: request, from_agent: agent,
          marks_json: { pat: target, event },
        }, { by })
        if (seatAgent) touchGoalSeat(d, me.id, seatAgent)
        d.group.settled_at = settled
        return { message: messageView(d, m, me) }
      })
    },
    /** The group's own picture, set or taken away by its owner. */
    async avatar(me, id, input = {}) {
      fields(input, ['image'])
      let picture = null
      if (input.image !== null) {
        const [, type, text] = typeof input.image === 'string' &&
          /^data:image\/(webp|png|jpeg);base64,([A-Za-z0-9+/]+=*)$/.exec(input.image) || []
        const image = text ? Buffer.from(text, 'base64') : Buffer.alloc(0)
        const looks = {
          png: image.subarray(0, 4).toString('hex') === '89504e47',
          jpeg: image.subarray(0, 3).toString('hex') === 'ffd8ff',
          webp: image.subarray(0, 4).toString('latin1') === 'RIFF' && image.subarray(8, 12).toString('latin1') === 'WEBP',
        }[type]
        if (!looks) throw err('groups.invalid.avatarType')
        if (image.length > AVATAR_MAX) throw err('groups.invalid.avatarSize')
        picture = { mime: 'image/' + type, image }
      }
      const result = await withGroup(me, id, async (d, a) => {
        if (d.group.project_id || !a.canPost || a.role !== 'owner') throw forbidden()
        await store.setPicture(d.group.id, picture)
        const { avatar, ...rest } = metaOf(d.group)
        d.group.meta_json = picture ? { ...rest, avatar: digest(picture.image.toString('base64')).slice(0, 8) } : rest
        d.group.rev++
        return { group: await summary(d, a, me) }
      })
      await withFaces([result.group])
      return result
    },
    async picture(me, id) {
      const set = await withGroup(me, id, async d => metaOf(d.group).avatar, undefined, false)
      const picture = set && await store.picture(id)
      if (!picture) throw missing()
      return { name: 'avatar', mime: picture.mime, size: picture.image.length, buffer: picture.image, cache: true }
    },
    nudge(me, id, input = {}, via) {
      return withGroup(me, id, async (d, a) => {
        if (!a.canPost) throw forbidden()
        fields(input, ['userId', 'body', 'threadId', 'lineKey', 'stopMessageId', 'since', 'requestId', 'tier'])
        if (me.inPerson === false) throw appError('PANEL_SIGN_IN_NEEDED', 403)
        if (via !== 'human') throw forbidden()
        const request = string(input.requestId, 128, true)
        const [target] = requiredMembers(a, [input.userId], 1)
        const body = input.tier === undefined ? string(input.body, 200, true) : null
        const threadId = string(input.threadId, 80, true)
        const lineKey = string(input.lineKey, 170, true)
        if (!/^(?:task|root):/.test(threadId)) throw err('groups.line.invalid')
        const stopId = input.stopMessageId === undefined || input.stopMessageId === null || input.stopMessageId === '' ? '' : string(input.stopMessageId, 64)
        if (input.since !== undefined && input.since !== null && !(Number.isSafeInteger(input.since) && input.since >= 0)) throw err('groups.line.invalid')
        const rootId = threadId.slice(threadId.indexOf(':') + 1)
        await d.load({ request: { from: me.id, id: request }, laneThread: { threadId, rootId }, ids: [rootId, ...(stopId ? [stopId] : [])] })
        const prior = d.messages.find(m => m.from_id === me.id && m.request_id === request)
        if (prior && !marksOf(prior).nudge) throw conflict('groups.line.invalid')
        if (prior) return { message: messageView(d, prior, me) }
        if (target.id === me.id) throw err('groups.line.invalid')
        // 这件事得是这个群里真有的；催的人和被催的人都得在这件事里（发过话，或被派了这件事里的活）：旁人不能替别人催。
        const byId = new Map(d.messages.map(m => [m.id, m]))
        // 编号得是这件事真正的编号：拿群里随便一条消息的编号冒充一件事不认（不然限流按假编号各记各的）。
        const rootMsg = byId.get(rootId)
        if (!rootMsg || rootMsg.recalled_at || laneThreadIdOf(rootMsg, byId) !== threadId) throw err('groups.line.invalid')
        const threadMsgs = d.messages.filter(m => !m.recalled_at && (m.id === rootId || laneThreadIdOf(m, byId) === threadId))
        const threadTaskIds = new Set(threadMsgs.filter(m => m.kind === 'task').map(m => m.id))
        const inThread = uid => threadMsgs.some(m => m.from_id === uid) ||
          d.states.some(s => threadTaskIds.has(s.message_id) && s.user_id === uid && s.state !== 'cancelled')
        // 被我（或我的 AI）在这件事里直接点了名（点的是他本人，不是只点他的 AI）也算：我的 AI 点名请他回、他还没开口，我照样能催。旁人点的名不算。
        const namedByMe = threadMsgs.filter(m => m.from_id === me.id && !marksOf(m).nudge && (m.mentions_json || []).some(p => p.id === target.id && !p.agents?.length))
        const viaName = !inThread(target.id) && namedByMe.length > 0
        if (!inThread(me.id) || !(inThread(target.id) || viaName)) throw forbidden()
        // 没派活的事（AI 点了人请他回）：催的是我点他名、他之后还没开口的那几句（只被点了名的人就是点他的全部）。他已经点了「我来跟」「做完了」、
        // 而且盖到了最后一句，或这几句都点过「知道了」（本人看过），就不用催了。按消息序号比：他在面板上点的时候没看到的那句，照常能催。
        // 派了活的事照旧：看过不等于回了，轮到他就能催。
        const lastTargetSeq = Math.max(0, ...threadMsgs.filter(m => m.from_id === target.id && !marksOf(m).nudge).map(m => Number(m.seq) || 0))
        const pendingNames = viaName || !threadTaskIds.size ? namedByMe.filter(m => Number(m.seq) > lastTargetSeq) : []
        if (pendingNames.length) {
          const rows = store.listLineAcks ? (await store.listLineAcks(d.group.id, d.connection)).filter(r => r.thread_id === threadId) : []
          const lastNamedSeq = Math.max(...pendingNames.map(m => Number(m.seq) || 0))
          if (rows.some(r => (r.item_id === lineClaimedItem(target.id) || r.item_id === lineFinishedItem(target.id)) && Number(r.through_seq) >= lastNamedSeq)) throw conflict(`${target.name}已经在跟了，不用催了`)
          if (pendingNames.every(m => (marksOf(m).acks ?? []).some(x => x.id === target.id && x.by === 'human'))) throw conflict(`${target.name}已经看过了，不用催了`)
        }
        const at = Date.now()
        // 停在哪条消息之后：只认这件事里的那条，认不出就不带，卡上照旧写等了多久。
        const stop = stopId ? threadMsgs.find(m => m.id === stopId) ?? null : null
        // 小框开着的时候对方可能已经处理了，催的人那边还没刷新：停住的那句之后他在这件事里回过话，或已经点过「知道了」，就不催。
        if (stop) {
          const stopSeq = Number(stop.seq) || 0
          const answered = threadMsgs.some(m => m.from_id === target.id && Number(m.seq) > stopSeq && !marksOf(m).nudge)
          const ackRows = !answered && store.listLineAcks ? await store.listLineAcks(d.group.id, d.connection) : []
          const acked = ackRows.some(r => r.thread_id === threadId && !r.item_id &&
            String(r.line_key).split('|')[0] === target.id && Number(r.through_seq) >= stopSeq)
          // 线主催派活人看他回的话：派活人已经点过「看过了」，也不催。
          const seen = !acked && ackRows.some(r => r.thread_id === threadId && r.line_key === lineKey && String(lineKey).split('|')[0] === me.id &&
            r.item_id === lineSeenItem(target.id) && Number(r.through_seq) >= stopSeq)
          if (answered || acked || seen) throw conflict('groups.line.progress')
        }
        // 同一件事里同一个人 30 分钟只能被催一次，不管线的编号怎么写。
        const nudges = Object.fromEntries(Object.entries(metaOf(d.group).nudges ?? {}).filter(([, t]) => at - t < NUDGE_GAP_MS))
        const key = threadId + '>' + target.id
        if (nudges[key]) throw tooOften('groups.line.cooldown')
        d.group.meta_json = { ...metaOf(d.group), nudges: { ...nudges, [key]: at } }
        if (input.tier !== undefined) {
          if (!sendNudge) throw unavailable()
          const origin = stop?.from_id === me.id ? stop : threadMsgs.filter(m => m.from_id === me.id && !marksOf(m).nudge).at(-1) ?? rootMsg
          const result = await sendNudge(me, [{
            ...target, sourceType: 'group', messageId: origin.id, groupId: d.group.id,
            groupName: d.group.name, taskSeq: Number(origin.seq), body: origin.body, sourceSentAt: origin.created_at,
          }], input.tier)
          const privateNudges = Object.fromEntries(Object.entries(metaOf(d.group).privateNudges || {})
            .filter(([, nudge]) => at - nudge.at < NUDGE_GAP_MS))
          d.group.meta_json.privateNudges = { ...privateNudges, [key]: { senderId: me.id, at } }
          d.group.rev++
          return result
        }
        // 催一下不是活：做完的群照旧是做完的。
        const settled = d.group.settled_at
        const since = Number.isSafeInteger(input.since) && input.since > 0 ? Math.min(input.since, at) : (stop ? +new Date(stop.created_at) || at : at)
        const m = append(d, me, {
          kind: 'message', body, request_id: request, mentions_json: [{ id: target.id, name: target.name }],
          marks_json: { nudge: { target, thread: threadId, lineKey, ...(stop ? { stopId: stop.id, stopSeq: Number(stop.seq) || 0 } : {}), since } },
        }, { by: 'human' })
        notice(d, m, target.id, 'mention')
        d.group.settled_at = settled
        return { message: messageView(d, m, me) }
      })
    },
    /** 一条线上的了结记录。不带 itemId：线主本人点「知道了」，派活人在这之前补的话不再算等他回。
     *  带 itemId：把这一件（派活人的那条消息）手动勾成了结，on:false 取消；线主和说这句话的人能勾。
     *  带 seen:true：派活人点「看过了」，线主在 throughSeq（线主在这件事里说的某一句）之前回的话他看过了。 */
    async laneHistory(me, id, threadId) {
      if (!LANE_THREAD_ID_RE.test(threadId)) throw err('groups.node.invalid')
      const rootId = threadId.slice(threadId.indexOf(':') + 1)
      return withGroup(me, id, async d => {
        await d.load({ laneThread: { threadId, rootId } })
        const byId = new Map(d.messages.map(m => [m.id, m]))
        const rows = d.messages.filter(m => laneThreadIdOf(m, byId) === threadId)
        return { messages: rows.sort((a,b) => a.seq - b.seq).map(m => messageView(d, m, me)), rev: Number(d.group.rev) }
      }, undefined, false)
    },
    async updateLaneViews(me, id, input, via) {
      if (via !== 'human' || me.inPerson === false) throw forbidden()
      fields(input, ['seen', 'middle'])
      return withGroup(me, id, async d => {
        const views = await store.laneViews(id, me.id, d.connection)
        for (const [tid, at] of Object.entries(input.seen || {})) {
          if (!LANE_THREAD_ID_RE.test(tid) || !Number.isSafeInteger(at) || at < 0 || at > Date.now() + 60000) throw err('groups.node.seen')
          views.seen[tid] = Math.max(views.seen[tid] || 0, at)
        }
        if (input.middle) {
          const { threadId, lineKey, view, seq, lineAt } = input.middle
          if (!LANE_THREAD_ID_RE.test(threadId) || typeof lineKey !== 'string' || !lineKey.includes('|') || lineKey.length > 170 ||
              !['card','capsule','hidden'].includes(view) || !Number.isSafeInteger(seq) || seq < 0 || !Number.isFinite(lineAt)) throw err('groups.node.position')
          views.middle[`${threadId}:${lineKey}`] = { view, seq, lineAt }
        }
        await store.putLaneViews(id, me.id, views, d.connection)
        d.group.rev++
        return { laneViews: views, rev: Number(d.group.rev) }
      }, undefined, false)
    },
    // 本人在牌上点「知道了」（away），或在「已办」里重新打开（back）。
    async turn(me, id, input, via) {
      if (via !== 'human') throw forbidden()
      if (me.inPerson === false) throw appError('PANEL_SIGN_IN_NEEDED', 403)
      fields(input, ['threadId', 'messageId', 'need', 'action'])
      const { threadId, messageId, need, action } = input
      if (!turns) throw appError('GROUP_UNAVAILABLE', 503)
      if (!LANE_THREAD_ID_RE.test(threadId) || typeof messageId !== 'string' || !['look', 'unblock'].includes(need) || !['away', 'back'].includes(action)) throw err('groups.line.invalid')
      return withGroup(me, id, async d => {
        const changed = await turns.act(d.connection, d.group.id, { type: action === 'away' ? 'putAway' : 'tookBack', threadId, messageId, need, at: now(), actor: { id: me.id, name: me.name } })
        if (!changed && action === 'back') throw conflict('groups.turn.closed')
        if (changed) d.group.rev++
        return { changed }
      })
    },
    async laneAction(me, id, input, via) {
      if (via !== 'human' || me.inPerson === false) throw forbidden()
      fields(input, ['threadId', 'action', 'messageId', 'requestId', 'note'])
      const { threadId, action, messageId } = input
      if (!LANE_THREAD_ID_RE.test(threadId) || !['accept','return','close','cancel'].includes(action)) throw err('groups.node.action')
      const request = string(input.requestId, 128, true), note = string(input.note || '', 1000)
      const rootId = threadId.slice(threadId.indexOf(':') + 1)
      return withGroup(me, id, async (d, a) => {
        if (!a.canPost) throw forbidden()
        await d.load({ laneThread: { rootId, threadId }, request: { from: me.id, id: request }, ids: [rootId] })
        const byId = new Map(d.messages.map(m => [m.id, m]))
        const rows = d.messages.filter(m => !m.recalled_at && laneThreadIdOf(m, byId) === threadId)
        const root = rows.find(m => m.id === rootId)
        if (!root) throw missing()
        const prior = d.messages.find(m => m.request_id === request && m.from_id === me.id)
        if (prior && (marksOf(prior).actionRequest !== action || !rows.includes(prior) || (messageId && prior.reply_to_id !== messageId))) throw conflict('groups.node.used')
        if (prior) return { message: messageView(d, prior, me) }
        const tasks = rows.filter(m => m.kind === 'task')
        const review = action === 'accept' || action === 'return'
        const target = review ? rows.find(m => m.id === messageId && classifyNode(m).node === 'deliver') : root
        if (!target || (review ? await laneReviewer(d, target) !== me.id : root.from_id !== me.id && !tasks.some(m => m.from_id === me.id))) throw forbidden()
        const reopenedThrough = Number(marksOf(root).laneReopenedThrough || 0)
        if (marksOf(root).laneEnd || rows.some(m => m.seq > reopenedThrough && !marksOf(m).legacyLine && !marksOf(m).laneTaskId &&
            ['close','cancel'].includes(marksOf(m).laneAction))) throw conflict('groups.node.closed')
        if (review && rows.some(m => m.seq > target.seq &&
          ((classifyNode(m).node === 'deliver' && m.from_id === target.from_id && m.from_agent === target.from_agent) ||
           (m.reply_to_id === target.id && ['return','accept'].includes(classifyNode(m).node))))) throw conflict('groups.node.changed')
        const add = (body, marks, parent, req) => append(d, me, { kind: 'message', body, reply_to_id: parent.id,
          request_id: req, marks_json: marks }, { by: 'human' })
        let result
        if (review) {
          result = add(note || (action === 'accept' ? t(readerLocale(me), 'groups.node.accept') : t(readerLocale(me), 'groups.node.return')), { verdict: action === 'accept' ? 'accept' : 'revise', actionRequest: action, ...(action === 'return' ? { returnTo: target.from_id } : {}) }, target, action === 'accept' ? null : request)
        }
        if (action === 'return') {
          // A formal report closed this seat's assignment. Reopen that same seat so --done can deliver the revision.
          let task = target
          const visited = new Set()
          while (task && task.kind !== 'task' && !visited.has(task.id)) {
            visited.add(task.id)
            task = byId.get(task.reply_to_id)
          }
          if (task?.kind === 'task') {
            const seats = d.states.filter(s => s.message_id === task.id && s.user_id === target.from_id)
            const reported = marksOf(target).reportMeta
            const exact = seats.find(s => (s.agent || '') === (target.from_agent || '')) || seats.find(s => !s.agent)
            const affected = reported?.seats?.length
              ? seats.filter(s => reported.seats.some(p => (p.agent || '') === (s.agent || '')) && +new Date(s.updated_at) === +new Date(reported.at))
              : [exact].filter(Boolean)
            const finished = affected.filter(s => s.state === 'done')
            if (finished.length) {
              const reopenedAt = now()
              for (const row of finished) Object.assign(row, { state: 'working', updated_at: reopenedAt, wait_what: null, wait_ref: null })
              for (const hook of taskReopenedHooks) await hook({ id: task.id, groupId: id, at: reopenedAt,
                people: messageView(d, task, me).task.people }, d.connection)
            }
          }
        } else {
          for (const task of tasks.filter(t => !marksOf(t).settled?.outcome)) {
            await d.load({ noticesOf: task.id })
            await settleLaneTask(d, task, me, action === 'cancel' ? 'cancelled' : 'done', note)
          }
          const end = add(action === 'cancel' ? t(readerLocale(me), 'groups.node.cancelled') : t(readerLocale(me), 'groups.node.close'), { laneAction: action === 'cancel' ? 'cancel' : 'close', actionRequest: action }, target, request)
          root.marks_json = { ...marksObject(root), laneEnd: { id: end.id, at: end.created_at, seq: end.seq } }
          result = end
          if (tasks.length) settle(d)
        }
        return { message: messageView(d, result, me) }
      })
    },
    async lineAck(me, id, input = {}, via = 'agent') {
      // 「知道了」「看过了」和勾掉一件都得本人在面板里点，AI 不代点；拿个人令牌开的面板会话也不认，得本人登录过。
      if (me.inPerson === false) throw appError('PANEL_SIGN_IN_NEEDED', 403)
      if (via !== 'human') throw forbidden()
      return withGroup(me, id, async (d, a) => {
        if (!a.canPost) throw forbidden()
        fields(input, ['threadId', 'lineKey', 'throughSeq', 'itemId', 'on', 'seen', 'closed', 'claim'])
        const threadId = string(input.threadId, 80, true)
        const lineKey = string(input.lineKey, 170, true)
        if (!/^(?:task|root):/.test(threadId)) throw err('groups.line.invalid')
        // 线的编号是「人|他的 AI」。
        if (!/^[^|\s][^|]*\|/.test(lineKey)) throw err('groups.line.invalid')
        const ownerId = lineKey.split('|')[0]
        const itemId = input.itemId === undefined || input.itemId === null || input.itemId === '' ? '' : string(input.itemId, 64, true)
        if (input.claim !== undefined) {
          if (!LINE_CLAIM_ACTIONS.includes(input.claim)) throw err('groups.line.invalid')
          // 「我来跟」「放手」「做完了」：只改这件事上本人的状态（记一行条线标记），不往群里发话。球得在本人手上：
          // 派给他的活（这条线就是他的线、他在这件事里有没了结的指派），或线主的话直接点了他本人（只点他的 AI 不算）。
          // throughSeq 是面板点的时候这件事里看得到的最后一条：只把这之前点他的话记成他看过，之后新来的点名照旧提醒。
          if (itemId || input.on !== undefined || input.seen !== undefined || input.closed !== undefined || input.handled !== undefined) {
            throw err('groups.line.invalid')
          }
          if (input.throughSeq !== undefined && !(Number.isSafeInteger(input.throughSeq) && input.throughSeq >= 0)) throw err('groups.line.invalid')
          const claimedItem = lineClaimedItem(me.id), releasedItem = lineReleasedItem(me.id), finishedItem = lineFinishedItem(me.id)
          if (releasedItem.length > 64 || finishedItem.length > 64) throw err('groups.line.invalid')
          const rootId = threadId.slice(threadId.indexOf(':') + 1)
          // 要带上目标：AI 席位专属的指派得认得出来（seenByPerson 不替席位把它从未读改成已读），MySQL 版不带就认不出。
          await d.load({ laneThread: { threadId, rootId }, ids: [rootId], noticesFor: me.id, goal: true })
          const byId = new Map(d.messages.map(m => [m.id, m]))
          const rootMsg = byId.get(rootId)
          if (!rootMsg || rootMsg.recalled_at || laneThreadIdOf(rootMsg, byId) !== threadId) throw err('groups.line.invalid')
          const seat = lineKey.slice(lineKey.indexOf('|') + 1)
          const threadMsgs = d.messages.filter(m => !m.recalled_at && (m.id === rootId || laneThreadIdOf(m, byId) === threadId))
          const upTo = input.throughSeq === undefined ? Infinity : input.throughSeq
          // 记成本人看过：只记到面板看到的那条为止；本人刚「转给我的 AI」的那句，等 AI 去领的提醒不清（不然 AI 领不到）。
          const markSeen = list => {
            for (const m of list) {
              if (Number(m.seq) > upTo) continue
              if (marksObject(m).handoffs?.[me.id]) { noteSeen(d, m, me, 'human'); callSeen(m, me, true) } else seenByPerson(d, a, m, me)
            }
          }
          const taskMsgs = threadMsgs.filter(m => m.kind === 'task')
          const myTasks = taskMsgs.filter(m => d.states.some(s => s.message_id === m.id && s.user_id === me.id && active(s.state)))
          const namedMe = taskMsgs.length ? [] : threadMsgs.filter(m => m.from_id === ownerId && m.from_id !== me.id &&
            (!seat || !m.from_agent || m.from_agent === seat) && !marksObject(m).all &&
            (m.mentions_json || []).some(p => p.id === me.id && !p.agents?.length))
          const rows = (await store.listLineAcks(d.group.id, d.connection)).filter(r => r.thread_id === threadId)
          const mineRows = rows.filter(r => r.item_id === claimedItem || r.item_id === releasedItem || r.item_id === finishedItem)
          if (input.claim === 'take') {
            if (taskMsgs.length ? (ownerId !== me.id || !myTasks.length) : !namedMe.length) throw forbidden()
            // 接了就算本人看过了：点名他的那几句记成他亲手已阅，派给他的活从未读变已读（和他点「已阅」一样）。
            markSeen(taskMsgs.length ? myTasks : namedMe)
            for (const r of mineRows.filter(r => r.line_key === lineKey)) await store.putLineAck(d.group.id, threadId, r.line_key, r.item_id, null, d.connection)
            await store.putLineAck(d.group.id, threadId, lineKey, claimedItem, { userId: me.id, throughSeq: Math.min(upTo, Number(d.group.last_seq) || 0), ackedAt: Date.now() }, d.connection)
          } else {
            // 放手：球回到发起人，他那边写「某某放手了」。做完了：他那边写「某某做完了」（派给他的活另走「标为完成」）。
            // 都得先在跟才点得了；不再算等他回（点名他的那几句记成他亲手看过）。
            // 只动点的那条线；面板传来的线认不出、而他在这件事里只在跟一条线时，就是那一条。
            const claimedRows = mineRows.filter(r => r.item_id === claimedItem)
            const claimedRow = claimedRows.find(r => r.line_key === lineKey) || (claimedRows.length === 1 ? claimedRows[0] : null)
            if (!claimedRow) throw appError('GROUP_LINE_NOT_CLAIMED', 409)
            markSeen(taskMsgs.length ? myTasks : namedMe)
            for (const r of mineRows.filter(r => r.line_key === claimedRow.line_key)) await store.putLineAck(d.group.id, threadId, r.line_key, r.item_id, null, d.connection)
            await store.putLineAck(d.group.id, threadId, claimedRow.line_key, input.claim === 'release' ? releasedItem : finishedItem,
              { userId: me.id, throughSeq: Math.min(upTo, Number(d.group.last_seq) || 0), ackedAt: Date.now() }, d.connection)
          }
          d.group.rev++
          return { ok: true, threadId, lineKey, claim: input.claim, rev: Number(d.group.rev),
            lineAcks: lineAckView(await store.listLineAcks(d.group.id, d.connection)) }
        }
        if (input.on !== undefined && typeof input.on !== 'boolean') throw err('groups.line.invalid')
        if (input.seen !== undefined && input.seen !== true) throw err('groups.line.invalid')
        if (itemId.startsWith('@')) throw err('groups.line.invalid')
        const rootId = threadId.slice(threadId.indexOf(':') + 1)
        await d.load({ laneThread: { threadId, rootId }, ids: [rootId, ...(itemId ? [itemId] : [])] })
        const byId = new Map(d.messages.map(m => [m.id, m]))
        const rootMsg = byId.get(rootId)
        if (!rootMsg || rootMsg.recalled_at || laneThreadIdOf(rootMsg, byId) !== threadId) throw err('groups.line.invalid')
        const threadMsgs = d.messages.filter(m => !m.recalled_at && (m.id === rootId || laneThreadIdOf(m, byId) === threadId))
        const taskMsgs = threadMsgs.filter(m => m.kind === 'task')
        if (!a.members.some(member => member.id === ownerId)) throw forbidden()
        if (input.closed !== undefined) {
          if (typeof input.closed !== 'boolean' || ['on', 'seen', 'throughSeq', 'itemId'].some(k => input[k] !== undefined)) throw err('groups.line.invalid')
          const seat = lineKey.slice(lineKey.indexOf('|') + 1)
          const ownerStates = taskMsgs.flatMap(m => d.states.filter(s => s.message_id === m.id && s.user_id === ownerId && s.state !== 'cancelled'))
          const taskIdSet = new Set(taskMsgs.map(m => m.id))
          const msgAgents = new Set(threadMsgs.filter(m => m.from_id === ownerId && m.from_agent && (!taskMsgs.length || m.kind === 'report' || m.attachments_json?.length || marksOf(m).card || (m.reply_to_id && taskIdSet.has(m.reply_to_id)))).map(m => m.from_agent))
          const ownerAgents = new Set([...ownerStates.map(s => s.agent || '').filter(Boolean), ...msgAgents])
          const singleLine = ownerAgents.size <= 1
          const onlySeat = ownerAgents.size === 1 ? [...ownerAgents][0] : ''
          const lineExists = taskMsgs.length
            ? (ownerStates.length > 0 && (singleLine ? seat === onlySeat : (!seat ? ownerStates.some(s => !s.agent) : (ownerStates.some(s => s.agent === seat) || msgAgents.has(seat)))))
            : threadMsgs.some(m => m.from_id === ownerId && (singleLine ? seat === onlySeat : (!seat ? !m.from_agent : m.from_agent === seat)))
          if (!lineExists) throw err('groups.line.invalid')
          const seatMatch = agentVal => (singleLine ? (agentVal === seat || !agentVal) : (!seat ? !agentVal : agentVal === seat))
          const isGiver = taskMsgs.length
            ? taskMsgs.some(m => m.from_id === me.id && d.states.some(s => s.message_id === m.id && s.user_id === ownerId && s.state !== 'cancelled' && seatMatch(s.agent || '')))
            : rootMsg.from_id === me.id && me.id !== ownerId
          const isRootStarter = rootMsg.from_id === me.id
          const isAdmin = canPin(d.group, a.role)
          if (!isGiver && !isRootStarter && !isAdmin) throw forbidden()
          if (input.closed) {
            await store.putLineAck(
              d.group.id,
              threadId,
              lineKey,
              LINE_CLOSED_ITEM,
              { userId: me.id, throughSeq: Number(d.group.last_seq) || 0, ackedAt: Date.now() },
              d.connection
            )
          } else {
            const ackRows = await store.listLineAcks(d.group.id, d.connection)
            const keysToClear = new Set([lineKey])
            for (const r of ackRows) {
              if (r.thread_id !== threadId || r.item_id !== LINE_CLOSED_ITEM) continue
              if (singleLine && String(r.line_key).split('|')[0] === ownerId) keysToClear.add(r.line_key)
            }
            for (const k of keysToClear) {
              await store.putLineAck(d.group.id, threadId, k, LINE_CLOSED_ITEM, null, d.connection)
            }
          }
        } else if (input.seen) {
          if (itemId || input.on !== undefined) throw err('groups.line.invalid')
          if (!(Number.isSafeInteger(input.throughSeq) && input.throughSeq > 0)) throw err('groups.line.invalid')
          // 「看过了」只有给这条线线主派过这件事里的活的人能点（给自己的 AI 派活的本人也算）；没派活的事认发起那句话的人。
          // 线主不能替对方点，在这件事里插过话的旁人也不能。
          const gave = taskMsgs.length
            ? taskMsgs.some(m => m.from_id === me.id && d.states.some(s => s.message_id === m.id && s.user_id === ownerId && s.state !== 'cancelled'))
            : rootMsg.from_id === me.id && me.id !== ownerId
          if (!gave) throw forbidden()
          // 看到的位置得是线主在这件事里真说过的一句，不认别的事、别人的话的序号。
          // 同一个人有两个 AI 席位各一条线时，另一个席位说的话不算这条线上的。
          const seat = lineKey.slice(lineKey.indexOf('|') + 1)
          if (!threadMsgs.some(m => m.from_id === ownerId && Number(m.seq) === input.throughSeq && (!seat || !m.from_agent || m.from_agent === seat))) throw err('groups.line.invalid')
          // 几位派活人各记各的；只往后记：另一个标签页拿旧状态点的，不把已经看到的位置拉回去。
          const seenItem = lineSeenItem(me.id)
          if (seenItem.length > 64) throw err('groups.line.invalid')
          const before = (await store.listLineAcks(d.group.id, d.connection)).find(r => r.thread_id === threadId && r.line_key === lineKey && r.item_id === seenItem)
          const throughSeq = Math.max(input.throughSeq, Number(before?.through_seq) || 0)
          await store.putLineAck(d.group.id, threadId, lineKey, seenItem, { userId: me.id, throughSeq, ackedAt: Date.now() }, d.connection)
        } else if (itemId) {
          const item = d.messages.find(m => m.id === itemId && !m.recalled_at)
          // 这一件得是这件事里的话，不能把别的事里的消息勾到这条线上。
          if (!item || laneThreadIdOf(item, byId) !== threadId) throw err('groups.line.invalid')
          if (me.id !== ownerId && me.id !== item.from_id) throw forbidden()
          await store.putLineAck(d.group.id, threadId, lineKey, itemId, input.on === false ? null : { userId: me.id, throughSeq: Number(item.seq) || 0, ackedAt: Date.now() }, d.connection)
        } else {
          // 整条线的「知道了」只有线主本人能点。
          if (me.id !== ownerId) throw forbidden()
          if (!(Number.isSafeInteger(input.throughSeq) && input.throughSeq > 0)) throw err('groups.line.invalid')
          // 只往后记：另一个标签页拿旧状态点的，不把已经确认到的位置拉回去。
          const before = (await store.listLineAcks(d.group.id, d.connection)).find(r => r.thread_id === threadId && r.line_key === lineKey && !r.item_id)
          const throughSeq = Math.max(Math.min(input.throughSeq, Number(d.group.last_seq) || 0), Number(before?.through_seq) || 0)
          await store.putLineAck(d.group.id, threadId, lineKey, '', { userId: me.id, throughSeq, ackedAt: Date.now() }, d.connection)
        }
        d.group.rev++
        const lineAcks = lineAckView(await store.listLineAcks(d.group.id, d.connection))
        return { ok: true, threadId, lineKey, ...(input.closed !== undefined ? { closed: input.closed } : input.seen ? { seen: true } : itemId ? { itemId, on: input.on !== false } : {}), rev: Number(d.group.rev), lineAcks }
      })
    },
    async dismissLane(me, id, input = {}, via = 'agent') {
      if (via !== 'human') throw forbidden()
      fields(input, ['threadId', 'on', 'scope', 'throughSeq', 'throughAt', 'msgIds', 'opId'])
      const threadId = typeof input.threadId === 'string' ? input.threadId.trim() : ''
      if (!LANE_THREAD_ID_RE.test(threadId) || threadId.length > 80) throw err('groups.dismiss.thread')
      if (input.on !== undefined && typeof input.on !== 'boolean') throw err('groups.dismiss.on')
      const on = input.on !== false
      const reqScope = input.scope === undefined ? 'auto' : input.scope
      if (!['auto', 'group', 'self'].includes(reqScope)) throw err('groups.dismiss.scope')
      const reqOpId = input.opId === undefined || input.opId === null ? '' : string(input.opId, 64, true)
      const rootId = threadId.slice(threadId.indexOf(':') + 1)
      const extraIds = Array.isArray(input.msgIds)
        ? [...new Set(input.msgIds.filter(x => typeof x === 'string' && x.trim() && x.length <= 64).map(x => x.trim()))].slice(0, 30)
        : []
      return withGroup(me, id, async (d, a) => {
        await d.load({ laneThread: { threadId, rootId }, ids: [rootId, ...extraIds], noticesFor: me.id, calls: me.id, goal: true })
        const byId = new Map(d.messages.map(m => [m.id, m]))
        const anyRoot = byId.get(rootId) || null
        const threadMsgs = d.messages.filter(m => !m.recalled_at && (m.id === rootId || laneThreadIdOf(m, byId) === threadId))
        if (on && !threadMsgs.length) throw missing()
        if (!on && !anyRoot && !threadMsgs.length) throw missing()
        const isManager = a.canPost && canPin(d.group, a.role)
        const threadTaskIds = new Set(threadMsgs.filter(m => m.kind === 'task').map(m => m.id))
        const involvesMe = threadMsgs.some(m => m.from_id === me.id || (m.mentions_json ?? []).some(p => p.id === me.id)) ||
          d.states.some(s => threadTaskIds.has(s.message_id) && s.user_id === me.id && s.state !== 'cancelled')
        const openStates = d.states.filter(s => threadTaskIds.has(s.message_id) && active(s.state))
        const hasOtherOpenAssignee = openStates.some(s => s.user_id !== me.id)
        const canGroupDismiss = Boolean(a.canPost && (involvesMe || isManager) && !hasOtherOpenAssignee)
        const nowMs = Date.now()
        if (on) {
          let targetScope
          if (reqScope === 'self') targetScope = me.id
          else if (reqScope === 'group') {
            if (!canGroupDismiss) throw forbidden()
            targetScope = '*'
          } else {
            targetScope = canGroupDismiss ? '*' : me.id
          }
          const serverSeq = Math.max(0, ...threadMsgs.map(m => Number(m.seq) || 0))
          const maxGroupSeq = serverSeq
          const hasClientSeq = Number.isSafeInteger(input.throughSeq) && input.throughSeq > 0
          const throughSeq = hasClientSeq ? Math.min(input.throughSeq, maxGroupSeq) : serverSeq
          if (targetScope === me.id && threadMsgs.some(m => m.seq > throughSeq && laneWakeTargets(d,m).has(me.id))) {
            const laneDismissed = await store.listLaneDismissals(id, me.id, d.connection)
            return { ok: true, on: false, resurfaced: true, scope: 'self', threadId, laneDismissed, rev: Number(d.group.rev) }
          }
          const visibleMsgs = threadMsgs.filter(m => Number(m.seq) <= throughSeq)
          const visibleTaskIds = new Set(visibleMsgs.filter(m => m.kind === 'task').map(m => m.id))
          const visibleServerAt = Math.max(
            0,
            ...visibleMsgs.map(m => +new Date(m.created_at) || 0),
            ...visibleMsgs.map(m => +new Date(marksOf(m).settled?.at) || 0),
            ...d.states.filter(s => visibleTaskIds.has(s.message_id)).map(s => +new Date(s.updated_at) || 0),
          )
          const maxAllowedAt = nowMs + 5000
          const hasClientAt = Number.isFinite(Number(input.throughAt)) && Number(input.throughAt) > 0
          const rawThroughAt = hasClientAt ? Math.floor(Number(input.throughAt)) : visibleServerAt
          const throughAt = Math.min(rawThroughAt, maxAllowedAt)
          for (const c of visibleMsgs) {
            if (reqScope !== 'self' && callWaiting(c, me.id) && (+new Date(c.created_at) || 0) <= throughAt) seenByPerson(d, a, c, me)
          }
          const existingOn = store.getLaneDismissalsForThread
            ? await store.getLaneDismissalsForThread(d.group.id, threadId, me.id, d.connection)
            : { star: null, own: null }
          const curRow = targetScope === '*' ? existingOn.star : existingOn.own
          if (curRow && Number(curRow.through_seq || 0) >= throughSeq && Number(curRow.through_at || 0) >= throughAt) {
            const laneDismissed = await store.listLaneDismissals(d.group.id, me.id, d.connection)
            return { ok: true, already: true, threadId, on: true, scope: targetScope === '*' ? 'group' : 'self', opId: '', undoUntil: 0, rev: Number(d.group.rev), laneDismissed }
          }
          const finalSeq = Math.max(Number(curRow?.through_seq || 0), throughSeq)
          const finalAt = Math.min(Math.max(Number(curRow?.through_at || 0), throughAt), maxAllowedAt)
          const opId = randomUUID()
          const undoUntil = nowMs + LANE_DISMISS_UNDO_MS
          await store.putLaneDismissal(d.group.id, targetScope, threadId, { throughSeq: finalSeq, throughAt: finalAt, byId: me.id, opId, undoUntil }, d.connection)
          d.group.rev++
          const laneDismissed = await store.listLaneDismissals(d.group.id, me.id, d.connection)
          return { ok: true, threadId, on: true, scope: targetScope === '*' ? 'group' : 'self', opId, undoUntil, rev: Number(d.group.rev), laneDismissed }
        }
        const existing = store.getLaneDismissalsForThread
          ? await store.getLaneDismissalsForThread(d.group.id, threadId, me.id, d.connection)
          : { star: null, own: null }
        const canUndoGroup = Boolean(a.canPost && (involvesMe || isManager || existing.star?.by_id === me.id))
        let targetScope
        if (reqScope === 'self') targetScope = me.id
        else if (reqScope === 'group') {
          if (!canUndoGroup) throw forbidden()
          targetScope = '*'
        } else {
          if (reqOpId) {
            if (existing.star?.op_id === reqOpId) targetScope = '*'
            else if (existing.own?.op_id === reqOpId) targetScope = me.id
            else targetScope = canUndoGroup ? '*' : me.id
          } else {
            targetScope = (existing.star?.by_id === me.id || canUndoGroup) ? '*' : me.id
          }
        }
        let undone = false
        if (reqOpId && store.deleteLaneDismissalIfMatch) {
          undone = await store.deleteLaneDismissalIfMatch(d.group.id, targetScope, threadId, { byId: me.id, opId: reqOpId, nowMs }, d.connection)
        }
        if (undone) d.group.rev++
        const laneDismissed = await store.listLaneDismissals(d.group.id, me.id, d.connection)
        return { ok: true, undone, threadId, on: false, scope: targetScope === '*' ? 'group' : 'self', rev: Number(d.group.rev), laneDismissed }
      }, undefined, false)
    },
    deliveryEval(me, id, mid, input = {}) {
      return withGroup(me, id, async (d, a) => {
        if (!a.canPost) throw forbidden()
        fields(input, ['agent', 'on'])
        if (input.on !== undefined && typeof input.on !== 'boolean') throw err('groups.delivery.switch')
        const on = input.on !== false
        if (input.agent !== undefined && input.agent !== null && typeof input.agent !== 'string') throw err('groups.delivery.name')
        const agent = String(input.agent ?? '').trim()
        if (agent.length > 32) throw err('groups.delivery.length')
        await d.load({ ids: [mid] })
        msgOf(d, mid)
        const nowMs = Date.now()
        const since = nowMs - DELIVERY_EVAL_TTL_MS
        await store.pruneDeliveryEvals(d.group.id, since, d.connection)
        await store.putDeliveryEval(d.group.id, mid, me.id, on ? { userName: me.name, agent, startedAt: nowMs } : null, d.connection)
        d.group.rev++
        const deliveryEvals = deliveryEvalView(await store.listDeliveryEvals(d.group.id, since, d.connection))
        return { ok: true, messageId: mid, on, rev: Number(d.group.rev), deliveryEvals }
      }, undefined, false)
    },
    mutate(me, id, mid, action, input = {}, via = 'agent') {
      return writeWithFiles(me, id, input.attachments, async (d, a, preview, prepared) => {
        if (!a.canPost && action === 'state') throw appError('GROUP_FORBIDDEN', 403, null, { key: 'groups.task.readOnly' })
        if (!a.canPost) throw forbidden()
        fields(input, {
          state: ['state', 'deliver', 'stuck', 'note', 'attachments', 'requestId', 'fromAgent', 'waiting', 'waitRef'],
          settle: ['outcome', 'requestId', 'note'],
          assignees: ['add', 'cancel'],
          recall: []
        }[action])
        await d.load({ ids: [mid], noticesOf: mid })
        const m = msgOf(d, mid)
        await d.load({ goal: true })
        if (!['state', 'settle'].includes(action) && m.from_id !== me.id) throw forbidden()
        // A decision put to the group lives in its message: taken back, the decision would stay open with nowhere to
        // answer or end it. It is ended instead (docs/design/decisions.zh-CN.md).
        const decision = marksOf(m).decision
        if (action === 'recall' && decision?.id && !decision.result && !decision.nudge) throw appError('GROUP_DECISION_RECALL', 409)
        if (action === 'recall') {
          m.recalled_at = now()
          // A message taken back is no longer at the top of the group.
          if (pinsOf(d.group).some(p => p.id === mid)) {
            d.group.meta_json = { ...metaOf(d.group), pins: pinsOf(d.group).filter(p => p.id !== mid) }
          }
          if (m.kind === 'report') {
            const states = d.states.filter(s => s.message_id === m.reply_to_id && s.user_id === m.from_id)
            const state = states.find(s => s.agent && s.agent === m.from_agent) || states.find(s => !s.agent)
            if (state) {
              state.attachments_json = []
              state.note = ''
            }
          }
          for (const s of d.states) {
            if (s.message_id === mid && active(s.state)) Object.assign(s, { state: 'cancelled', wait_what: null, wait_ref: null })
          }
          for (const n of d.notices) {
            if (n.message_id === mid) n.read_at ??= now()
          }
        } else {
          if (m.kind !== 'task') throw err('groups.invalid.noAssignment')
          if (action === 'settle') {
            if (via !== 'human') throw forbidden()
            if (me.inPerson === false) throw appError('PANEL_SIGN_IN_NEEDED', 403)
            const isManager = canPin(d.group, a.role)
            if (m.from_id !== me.id && !isManager) throw forbidden()
            if (!['done', 'cancelled'].includes(input.outcome)) throw err('groups.settle.outcome')
            const note = string(input.note ?? '', 1000)
            const reqId = input.requestId !== undefined ? string(input.requestId, 128, true) : ''
            const curMarks = marksObject(m)
            const prevReq = reqId ? curMarks.settledRequests?.[reqId] : null
            if (prevReq) {
              if (prevReq.outcome !== input.outcome) throw conflict('groups.conflict.requestId')
              return { message: messageView(d, m, me, true), already: true }
            }
            const activeRows = d.states.filter(x => x.message_id === mid && active(x.state))
            if (curMarks.settled?.outcome) {
              if (curMarks.settled.outcome !== input.outcome) throw conflict('groups.settle.closed')
              if (!activeRows.length) return { message: messageView(d, m, me, true), already: true }
            }
            if (preview) return { members: a.members }
            await settleLaneTask(d, m, me, input.outcome, note, reqId)
          } else if (action === 'assignees') {
            const cancelled = ids(input.cancel, 49)
            const added = await requiredAssignees(d, a, me, input.add)
            if (added.some(p => p.id === me.id)) throw err('groups.invalid.addSelf')
            if (added.some(p => cancelled.includes(p.id))) throw err('groups.invalid.addAndCancel')
            let changed = false
            for (const uid of cancelled) {
              const s = d.states.find(x => x.message_id === mid && x.user_id === uid)
              if (!s || !active(s.state)) throw conflict('groups.conflict.cancelSettled')
              Object.assign(s, { state: 'cancelled', updated_at: now(), wait_what: null, wait_ref: null })
              changed = true
              for (const n of d.notices) {
                if (n.message_id === mid && n.user_id === uid && n.kind === 'task') n.read_at ??= now()
              }
            }
            const newPeople = []
            let addedAny = false
            for (const p of added) {
              if (assign(d, m, p)) {
                changed = true
                addedAny = true
                if (!p.agent) newPeople.push(p.id)
              }
            }
            if (newPeople.length) await store.wakeLane?.(id, marksOf(m).thread || 'task:' + mid, newPeople, Number(d.group.last_seq) + 1, d.connection)
            if (addedAny) {
              const curMarks = marksObject(m)
              if (curMarks.settled) {
                const filledSet = new Set(Array.isArray(curMarks.settled.filled) ? curMarks.settled.filled : [])
                const settledAtMs = +new Date(curMarks.settled.at) || 0
                for (const s of d.states) {
                  if (s.message_id !== mid) continue
                  const key = `${s.user_id}:${s.agent || ''}`
                  const isFilled = filledSet.has(key) || (!Array.isArray(curMarks.settled.filled) && settledAtMs > 0 && Math.abs((+new Date(s.updated_at) || 0) - settledAtMs) < 5)
                  if (isFilled) s.note = ''
                }
              }
              const { settled: _drop, ...restMarks } = curMarks
              m.marks_json = { ...restMarks, settleEpoch: Number(curMarks.settleEpoch || 0) + 1 }
              const rootId = (curMarks.thread || `task:${mid}`).split(':').slice(1).join(':')
              await d.load({ ids: [rootId] })
              const root = d.messages.find(r => r.id === rootId)
              if (root && marksOf(root).laneEnd) {
                const { laneEnd, ...marks } = marksObject(root)
                root.marks_json = { ...marks, laneReopenedThrough: d.group.last_seq }
              }
              const reopenedPeople = messageView(d, m, me).task.people
              const reopenedAt = now()
              for (const hook of taskReopenedHooks) {
                await hook({ id: mid, groupId: d.group.id, at: reopenedAt, people: reopenedPeople }, d.connection)
              }
            }
            if (!changed) return { message: messageView(d, m, me) }
            if (d.states.filter(s => s.message_id === mid && s.state !== 'cancelled').length > 49) {
              throw err('groups.invalid.tooManyAssignees')
            }
          } else {
            // Human routes may finish a task, but their request body must never select an Agent seat.
            // Agent routes retain the existing header-based selection used by dazi.py reports.
            const wantedAgent = via === 'human' ? '' : input.fromAgent ? notReserved(string(input.fromAgent, 32), 'auth.reserved.agentName') : ''
            const candidates = d.states.filter(x => x.message_id === mid && x.user_id === me.id)
            const activeCandidates = candidates.filter(x => active(x.state))
            // Any of the person's AIs reports for the person. It takes its own row, else the person's plain row,
            // else a row no live goal seat owns (held for a seat that never came, or left over from a goal that has
            // ended) — open rows first, then ones already settled so a repeat gets 「已经了结」 rather than 403.
            const free = candidates.filter(x => x.agent && !owningSeat(d, m, x))
              .sort((x, y) => Number(active(y.state)) - Number(active(x.state)) || Number(y.agent === 'pending') - Number(x.agent === 'pending'))
            const s = via === 'human'
              ? activeCandidates.find(x => !x.agent) || (activeCandidates.length === 1 ? activeCandidates[0] : null) ||
                activeCandidates.find(x => !owningSeat(d, m, x))
              : candidates.find(x => (x.agent || '') === wantedAgent) || candidates.find(x => !x.agent) || free[0]
            if (!s) {
              if (!candidates.length) throw appError('GROUP_TASK_NOT_YOURS', 403)
              // Everything of this person's on the task is settled already (done, declined, taken back): the answer a
              // second report gets, never a crash looking for a seat that holds none of it.
              if (!activeCandidates.length) throw conflict('groups.conflict.assignmentSettled')
              const held = owningSeat(d, m, activeCandidates[0])
              const name = AGENT_NAMES[held?.agent] || held?.agent || ''
              // Without the seat's Agent to name, the words speak of another AI of the person's own.
              throw appError('GROUP_TASK_HELD', 403, { title: held?.goal.title ?? '', agent: name }, name ? undefined : { key: 'groups.task.heldByAnother' })
            }
            const state = input.state
            const note = !active(state) && input.note === undefined ? s.note || '' : string(input.note ?? '', 1000)
            const request = string(input.requestId, 128, true)
            if ((input.stuck !== undefined && (input.stuck !== true || state !== 'working')) ||
                (input.deliver !== undefined && (input.deliver !== true || state !== 'done'))) throw err('groups.node.state')
            if (!['working', 'read', 'done', 'declined'].includes(state)) throw err('groups.invalid.taskState')
            if (state !== 'working' && (input.waiting != null || input.waitRef != null)) throw err('groups.lanes.workingOnly')
            await d.load({ request: { from: me.id, id: request } })
            const prior = d.messages.find(x => x.from_id === me.id && x.request_id === request)
            if (prior && (prior.kind !== 'report' || prior.reply_to_id !== mid)) throw conflict('groups.conflict.requestUsed')
            if (prior || s.state === state && state === 'read') return { message: messageView(d, m, me) }
            if (!active(s.state)) throw conflict('groups.conflict.assignmentSettled')
            // A target seat owns its read/working transition. The person may still finish or decline it from the
            // panel, but opening the group or pressing 已阅 must not make another Agent's assignment look read.
            if (goalAgentTask(d, m, s) && (via === 'human' || !s.claimed_at) && ['read', 'working'].includes(state)) {
              return { message: messageView(d, m, me) }
            }
            if (state === 'read' && s.state === 'working') return { message: messageView(d, m, me) }
            if (input.attachments !== undefined && !Array.isArray(input.attachments)) throw err('groups.invalid.tooManyFiles')
            const agent = via === 'human' ? null : wantedAgent || 'Agent'
            const agentReport = via !== 'human' && ['working', 'done', 'declined'].includes(state)
            // 这一次报「还在做」没带就清掉：在等的只看最近一次。做完、不做也清。
            const wait = await waitOf(d, input, mid)
            if (preview) return { members: a.members }
            const items = !active(state) && input.attachments === undefined ? s.attachments_json || [] : await finishSharing(me, a.members, prepared)
            const previousState = s.state
            Object.assign(s, { state, note, updated_at: now(), attachments_json: items, wait_what: wait?.what ?? null, wait_ref: wait?.ref ?? null })
            if (via !== 'human' && wantedAgent) touchGoalSeat(d, me.id, wantedAgent)
            for (const n of d.notices) {
              if (n.message_id === mid && n.user_id === me.id) n.read_at ??= now()
            }
            if (!active(state) || input.stuck) {
              // A report without words of its own says what was done as an event, in each reader's language.
              const event = note ? null : systemEvent(input.stuck ? 'groups.event.stuck' : state === 'done' ? 'groups.event.reportDone' : 'groups.event.reportDeclined')
              const report = append(d, me, {
                kind: 'report',
                body: note || renderEvent(readerLocale(me), event),
                reply_to_id: mid,
                attachments_json: items,
                request_id: request,
                from_agent: agent,
                marks_json: { reviewer: m.from_id, ...(input.stuck ? { stuck: true } : {}), reportMeta: { state }, ...(event ? { event } : {}) },
              }, { by: via === 'human' ? 'human' : 'agent' })
              if (agent) Object.assign(report.marks_json, await presenceMarks(presence, me.id, agent, null, m.created_at, report.created_at, d.connection))
              notice(d, report, m.from_id, 'outcome', me.id)
            }
            // A real report clears the ledger even when the person, rather than an
            // Agent route, changed the task state.
            // Repeating 「进行中」 is not progress: only a real state change or a final report clears it.
            if ((agentReport && previousState !== state) || !active(state)) await clearGoalSpeechThreads(d, { message: m })
          }
        }
        d.group.rev++
        if (m.kind === 'task') { await d.load({ goal: true }); settle(d) }
        if (onStrongPokeAutoResolve) {
          if (action === 'recall' || action === 'settle') {
            await onStrongPokeAutoResolve({ sourceType: 'group', messageId: mid })
          } else if (action === 'state' && !active(input.state)) {
            await onStrongPokeAutoResolve({ sourceType: 'group', messageId: mid, targetId: me.id })
          }
        }
        return { message: messageView(d, m, me, action === 'assignees' || action === 'settle') }
      })
    },
    async file(me, id, fileId, { messageId, checkOnly = false } = {}) {
      await withGroup(me, id, async d => {
        await d.load(messageId ? { ids: [messageId] } : { fileId })
        const bound = entryBindings(d).some(row =>
          (!messageId || row.mid === messageId) && row.items.some(f => f.fileId === fileId))
        if (!bound) throw missing()
      }, undefined, false)
      return checkOnly || openFile(fileId)
    },
    async entry(me, id, mid, uri) {
      const sender = await withGroup(me, id, async d => {
        await d.load({ ids: [mid], noticesOf: mid })
        const binding = entryBindings(d).find(row => row.mid === mid && row.items.some(a => a.uri === uri))
        if (!binding) throw missing()
        return binding.from.name
      })
      try {
        return await readEntry(me, uri)
      } catch (e) {
        if (![403, 404].includes(e.statusCode)) throw e
        throw appError('GROUP_ENTRY_DENIED', 403, { name: sender })
      }
    },
    async stamp(me) {
      user(me)
      if (!await allowed(me)) return ''
      let access = cached(accessCache, me.id)
      if (!access) {
        access = environment(me)
        remember(accessCache, me.id, access, accessTtlMs)
      }
      const env = new Map(await access)
      await syncProjectGroups(env)
      return store.stamp(me.id, [...env.keys()])
    },
    async jobs(me, { prefix = '', open = false, limit = 100 } = {}) {
      if (me?.kind === 'user' && !await allowed(me)) return []
      const env = await environment(me)
      const refs = await store.jobRefs(me.id, { prefix, open, limit, projects: [...env.keys()] })
      if (!refs.length) return []
      const byGroup = new Map()
      for (const ref of refs) {
        if (!byGroup.has(ref.group_id)) byGroup.set(ref.group_id, [])
        byGroup.get(ref.group_id).push(ref.id)
      }
      const rows = await each(me, async d => {
        const ids = byGroup.get(d.group.id)
        await d.load({ ids })
        return ids.flatMap(id => {
          const m = d.messages.find(m => m.id === id && !m.recalled_at)
          if (!m || (open && !d.states.some(s => s.message_id === id && active(s.state)))) return []
          return [job(messageView(d, m, me))]
        })
      }, { env, withMembers: false, candidates: [...byGroup.keys()] })
      const views = new Map(rows.flat().map(row => [row.id, row]))
      return refs.flatMap(ref => views.has(ref.id) ? [views.get(ref.id)] : [])
    },
    async isMuted(me, id) {
      return readGroup(me, id, d => Boolean(prefOf(d, me.id)?.muted))
    },
    async checkMessageFeedback(me, id, mid) {
      return readGroup(me, id, async d => {
        await d.load({ ids: [mid] })
        const m = d.messages.find(x => x.id === mid)
        if (!m) return { exists: false, live: false, readByHuman: false, hasHumanFeedback: true, feedbackReasons: ['missing'] }
        if (m.recalled_at) return { exists: true, live: false, readByHuman: false, hasHumanFeedback: true, feedbackReasons: ['recalled'] }
        const marks = marksOf(m)
        const pref = prefOf(d, me.id)
        const readSeq = Number(pref?.last_read_seq ?? 0)
        const humanAck = (marks.acks ?? []).some(x => x.id === me.id && x.by === 'human')
        const readByHuman = readSeq >= Number(m.seq) || humanAck
        const feedbackReasons = []
        if (marks.desktopHandoffs?.[me.id]) feedbackReasons.push('desktop_handoff')
        if (humanAck) feedbackReasons.push('ack')
        if ((marks.reactions ?? []).some(x => x.id === me.id && x.by !== 'agent')) feedbackReasons.push('reaction')
        let live = true
        if (m.kind === 'task') {
          const myStates = d.states.filter(s => s.message_id === m.id && s.user_id === me.id)
          if (marks.settled?.outcome || (myStates.length > 0 && myStates.every(s => !active(s.state)))) {
            feedbackReasons.push('task_settled')
            live = false
          }
        }
        if (!feedbackReasons.length) {
          const loaded = await d.load({ page: { after: Number(m.seq), limit: 200 } })
          const later = loaded?.page ?? d.messages.filter(r => Number(r.seq) > Number(m.seq))
          const replied = later.some(r => !r.recalled_at && r.from_id === me.id && !r.from_agent
            && marksOf(r).by !== 'agent' && !marksOf(r).duty && !marksOf(r).pat)
          if (replied) feedbackReasons.push('human_reply')
        }
        return { exists: true, live, muted: Boolean(pref?.muted), readByHuman, hasHumanFeedback: feedbackReasons.length > 0, feedbackReasons }
      })
    },
    async open(me, id, mid, taskOnly = false, mark = true, via = 'agent', { bridgeClaim = false } = {}) {
      return withGroup(me, id, async (d, a) => {
        await d.load({ ids: [mid], noticesOf: mid, goal: true })
        const m = msgOf(d, mid)
        if (bridgeClaim && marksOf(m).desktopHandoffs?.[me.id]) return { desktopHandoff: true }
        if (taskOnly && (m.from_id !== me.id || m.kind !== 'task')) throw missing()
        // 命令行按编号读一条（vault message）是 AI 看过，不是本人看过：只记「AI 看过」，本人的 @我、指派未读照旧留着（口径第 36 条）。
        if (!taskOnly && mark && via !== 'human') {
          if (noteSeen(d, m, me, 'agent')) d.group.rev++
        } else if (!taskOnly && mark) {
          let changed = false
          for (const n of d.notices) {
            if (n.user_id === me.id && n.message_id === mid && !n.read_at) {
              n.read_at = now()
              changed = true
            }
          }
          const s = d.states.find(s => s.user_id === me.id && s.message_id === mid && s.state === 'unread')
          if (s && a.canPost && !goalAgentTask(d, m, s)) {
            s.state = 'read'
            s.updated_at = now()
            changed = true
          }
          if (changed) d.group.rev++
        }
        if (taskOnly) return job(messageView(d, m, me))
        if (via !== 'agent') return messageView(d, m, me)
        // 此处已校验群成员身份。只按本群编号取关联行，不递归 open，避免给它们写入已读。
        const ids = groupMessageReferences([m])
        if (ids.length) await d.load({ ids })
        const view = messageView(d, m, me)
        // 旧版 vault message --save 只下载顶层两份附件清单。保留每个人的备注原样。
        if (view.task) {
          const seen = new Set(view.attachments.map(file => file.fileId))
          const outcomes = []
          for (const person of view.task.people) {
            for (const file of person.attachments) {
              if (!file.fileId || seen.has(file.fileId)) continue
              seen.add(file.fileId)
              outcomes.push(file)
            }
          }
          if (outcomes.length) view.outcomeAttachments = outcomes
        }
        const rootId = /^(?:task|root):(.+)$/.exec(view.thread)?.[1]
        // 没有 thread 标记的旧消息，可能要先看到直接上级才算得出线头。
        if (rootId && rootId !== m.id && !ids.includes(rootId)) await d.load({ ids: [rootId] })
        const related = id => {
          if (!id || id === m.id) return
          const row = d.messages.find(r => r.id === id && r.group_id === d.group.id)
          if (row) return messageView(d, row, me)
        }
        return withMessageContext(view, related(m.reply_to_id), rootId !== m.reply_to_id && related(rootId))
      })
    },
    async replyCandidates(me, query) {
      user(me)
      if (!await allowed(me)) return []
      const candidates = await store.replyCandidates(me.id, query)
      const byGroup = new Map()
      for (const row of candidates) {
        if (!byGroup.has(row.groupId)) byGroup.set(row.groupId, [])
        byGroup.get(row.groupId).push(row)
      }
      const visible = await each(me, (d) => byGroup.get(d.group.id), { candidates: [...byGroup.keys()], withMembers: false })
      return visible.flat()
    },
    async inbox(me, { unread = false, claim = false, holder = '', outcomes = false, deliver } = {}) {
      user(me)
      if (!await allowed(me)) return []
      const candidates = await store.inboxGroups(me.id, { unread, claim, outcomes })
      if (candidates?.length === 0) return []
      return (await each(me, async (d, a) => {
        await d.load({ noticesFor: me.id })
        const messages = new Map(d.messages.filter(m => !m.recalled_at).map(m => [m.id, m]))
        const assigned = new Map(d.states.filter(s => s.user_id === me.id).map(s => [s.message_id, s]))
        const byMessage = new Map()
        for (const n of d.notices) {
          if (n.user_id !== me.id || n.read_at || (n.kind === 'outcome') !== outcomes ||
              (n.kind === 'task' && !a.canPost)) continue
          if (!byMessage.has(n.message_id)) byMessage.set(n.message_id, [])
          byMessage.get(n.message_id).push(n)
        }
        if (a.canPost && !outcomes && !claim && !unread) {
          for (const [id, s] of assigned) {
            if (active(s.state) && !byMessage.has(id)) byMessage.set(id, [])
          }
        }
        const rows = []
        for (const [id, notices] of byMessage) {
          const m = messages.get(id)
          if (!m) continue
          const parent = outcomes && messages.get(m.reply_to_id)
          if (outcomes && !parent && m.kind === 'report') continue
          const handedTo = !outcomes && marksOf(m).handoffs?.[me.id]
          let targets = handedTo ? [handedTo] : []
          if (deliver) {
            if (!handedTo && !outcomes) targets = [...new Set([
              ...(m.mentions_json || []).filter(p => p.id === me.id).flatMap(p => p.agents || []),
              ...d.states.filter(s => s.message_id === id && s.user_id === me.id && s.agent && s.agent !== 'pending').map(s => s.agent),
            ])]
            if (!deliver({ fromId: m.from_id, groupId: d.group.id, dutyExempt: Boolean(marksOf(m).duty || marksOf(m).humanNotice || marksOf(m).app || marksOf(m).bot) }, targets)) continue
          }
          if (claim) {
            const at = now()
            const available = notices.some(n => !n.announced_at || (!outcomes && at - new Date(n.held_at) > 30 * 60_000))
            if (!available) continue
            for (const n of notices) Object.assign(n, {
              announced_at: at,
              held_at: at,
              held_by: holder || 'agent'
            })
            // The agent has it now and is about to say so; the person has not pressed 已阅.
            if (!outcomes && noteSeen(d, m, me, 'agent', holder.split(':')[0])) d.group.rev++
          }
          const assignment = assigned.get(id)
          const noticeKind = outcomes ? 'outcome' : a.canPost && active(assignment?.state) ? 'task' : 'mention'
          const row = {
            ...messageView(d, m, me),
            ...(handedTo ? { toAgent: handedTo, handed: true } : {}),
            read: !notices.length,
            state: assignment?.state ?? 'unread',
            groupName: d.group.name,
            noticeKind
          }
          if (outcomes) {
            const node = classifyNode(m).node
            row.event = node === 'deliver' ? 'done' : node === 'decline' ? 'declined' : node
          }
          if (parent?.kind === 'task') {
            row.job = job(messageView(d, parent, me))
            row.event = row.job.people.find(p => p.id === m.from_id)?.state
            row.taskBody = row.job.body
          }
          rows.push(row)
        }
        return rows
      }, { withMembers: false, candidates })).flat()
    },
    goalRevision: id => store.goalRevision(id),
    runningGoals: () => store.runningGoals(),
    goalSnapshot: (id, goalId, connection) => store.goalSnapshot(id, goalId, connection),
    goalRefs: uid => store.goalRefs(uid),
    goalTransaction(me, id, fn) {
      const run = async (d, access) => {
        await d.load({goal: true})
        const result = await fn({d, access, loadSeatSpeech: goal => loadSeatSpeech(d, goal, Date.now()), append: (actor, data, route) => append(d, actor, data, route), holdAiStreak: actor => holdAiStreak(d, actor), notify: (message, userId, kind = 'mention') => notice(d, message, userId, kind), view: m => messageView(d, m, me), changed: () => { d.group.rev++ }, settle: () => settle(d), renameStateAgent: (state, agent) => { state._oldAgent = state.agent; state.agent = agent }, renameSeatAgent: (seat, agent) => { seat._oldAgent = seat.agent; seat.agent = agent }})
        return result
      }
      // Only the expiry sweep omits the principal.
      return me === null ? store.transaction(id, null, d => d.group.dissolved_at ? null : run(d, null)) : withGroup(me, id, run)
    },
    async locateForForward(me, messageId, groupId = null) {
      const key = String(messageId ?? '').trim()
      if (!key) return null
      if (groupId && key.length >= 36) return { groupId, messageId: key }
      const exactGroup = await store.locate(key)
      if (exactGroup) {
        if (groupId && exactGroup !== groupId) return null
        return { groupId: exactGroup, messageId: key }
      }
      const prefix = key.toLowerCase()
      if (/^[0-9a-f-]{8,35}$/.test(prefix) && typeof store.locateByPrefix === 'function') {
        const hits = await store.locateByPrefix(me.id, prefix, groupId || null)
        if (hits.length > 1) throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.groupPrefix' })
        if (hits.length === 1) return hits[0]
      }
      return null
    },
    async findForwardByRequest(me, requestId) {
      const reqId = typeof requestId === 'string' ? requestId.trim() : ''
      if (!reqId || typeof store.findByRequest !== 'function') return null
      const hit = await store.findByRequest(me.id, reqId)
      if (!hit) return null
      const marks = marksOf(hit.message)
      return withGroup(me, hit.groupId, async d => {
        await d.load({ ids: [hit.message.id] })
        const m = d.messages.find(item => item.id === hit.message.id) || hit.message
        return {
          targetType: 'group',
          groupId: d.group.id,
          groupName: d.group.name,
          forward: marks.forward ?? null,
          message: messageView(d, m, me),
        }
      }, undefined, false).catch(() => ({
        targetType: 'group',
        groupId: hit.groupId,
        groupName: hit.groupName,
        forward: marks.forward ?? null,
        message: { id: hit.message.id, body: hit.message.body },
      }))
    },
    async getForwardSource(me, groupId, messageId) {
      let gid = groupId
      let mid = String(messageId ?? '').trim()
      if (!gid || mid.length < 36) {
        const located = await api.locateForForward(me, mid, gid || null)
        if (!located) throw appError('MESSAGE_NOT_FOUND', 404, null, { key: 'messages.forward.missing' })
        gid = located.groupId
        mid = located.messageId
      }
      return withGroup(me, gid, async d => {
        await d.load({ ids: [mid] })
        const m = d.messages.find(item => item.id === mid)
        if (!m) throw appError('MESSAGE_NOT_FOUND', 404, null, { key: 'messages.forward.missing' })
        if (m.recalled_at) throw appError('FORWARD_UNSUPPORTED', 400, null, { key: 'messages.forward.recalled' })
        const marks = marksOf(m)
        const cardStr = marks.card ? JSON.stringify(marks.card) : ''
        const hasInteractiveCard = Boolean(cardStr && (/"action"\s*:\s*"(?:callback|ai)"/.test(cardStr) || cardStr.includes('"callback"')))
        // 和私聊同一套规矩：人发的、AI 发的（右侧通道）普通消息和任务原消息都能转，转过去的只是正文、AI 背景和附件；
        // 任务下面的回复和讨论、系统记录、决策、值守代回、带按钮的卡片不转，各给一句原因。
        if (!['message', 'task'].includes(m.kind) || m.from_id === SYSTEM.id || marks.pat || marks.nudge || marks.goalEvent || marks.conflict || marks.dissolved) {
          throw appError('FORWARD_UNSUPPORTED', 400, null, { key: 'messages.forward.groupSystem' })
        }
        if (marks.discussionTask || (m.kind !== 'task' && String(marks.thread || '').startsWith('task:'))) {
          throw appError('FORWARD_UNSUPPORTED', 400, null, { key: 'messages.forward.thread' })
        }
        if (marks.duty) throw appError('FORWARD_UNSUPPORTED', 400, null, { key: 'messages.forward.duty' })
        if (marks.decision) throw appError('FORWARD_UNSUPPORTED', 400, null, { key: 'messages.forward.decision' })
        if (marks.call || marks.app) throw appError('FORWARD_UNSUPPORTED', 400, null, { key: 'messages.forward.app' })
        if (hasInteractiveCard) throw appError('FORWARD_UNSUPPORTED', 400, null, { key: 'messages.forward.buttons' })
        let replyQuote = null
        if (m.reply_to_id) {
          await d.load({ ids: [m.reply_to_id] })
          const ref = d.messages.find(item => item.id === m.reply_to_id)
          // 被引用的那条自己就转不了的（任务讨论串里的回复、值守代回、决策、系统记录），引用里也不带它的话。
          const refMarks = ref ? marksOf(ref) : {}
          const refCard = refMarks.card ? JSON.stringify(refMarks.card) : ''
          const refInteractive = Boolean(refCard && (/"action"\s*:\s*"(?:callback|ai)"/.test(refCard) || refCard.includes('"callback"')))
          const refHidden = Boolean(ref) && (refInteractive || refMarks.pat || refMarks.nudge || refMarks.goalEvent || refMarks.dissolved || !['message', 'task'].includes(ref.kind) || ref.from_id === SYSTEM.id
            || refMarks.discussionTask || (ref.kind !== 'task' && String(refMarks.thread || '').startsWith('task:'))
            || refMarks.duty || refMarks.decision || refMarks.conflict || refMarks.call || refMarks.app)
          if (ref && !refHidden) {
            replyQuote = {
              authorName: ref.from_name || t(readerLocale(me), 'messages.forward.colleague'),
              body: ref.recalled_at ? t(readerLocale(me), 'messages.forward.originalGone') : String(ref.body ?? '').trim().slice(0, 200),
            }
          }
        }
        return {
          sourceType: 'group',
          groupId: d.group.id,
          groupName: d.group.name,
          id: m.id,
          fromId: m.from_id,
          fromName: m.from_name,
          fromAgent: m.from_agent ?? null,
          createdAt: m.created_at,
          body: String(m.body ?? ''),
          attachments: Array.isArray(m.attachments_json) ? m.attachments_json : [],
          card: marks.card ?? null,
          ...(replyQuote ? { replyQuote } : {}),
        }
      }, undefined, false)
    },
    async getStrongPokeSource(me, groupId, messageId) {
      const mid = String(messageId ?? '').trim()
      return withGroup(me, groupId, async (d, a) => {
        await d.load({ ids: [mid] })
        const m = d.messages.find(item => item.id === mid)
        if (!m) return null
        if (!a.canPost) throw forbidden()
        const recalled = Boolean(m.recalled_at)
        const marks = marksOf(m)
        const members = (a.members || [])
          .map(mem => ({ id: mem.user_id ?? mem.id, name: mem.name ?? '' }))
          .filter(mem => mem.id && !/^(?:app|bot):/.test(mem.id))
        const states = d.states.filter(s => s.message_id === mid)
        const repliedSet = new Set()
        for (const s of states) {
          if (s.user_id && !active(s.state)) repliedSet.add(s.user_id)
        }
        if (!recalled && Number(m.seq) > 0) {
          const { page: later = [] } = await d.load({ page: { after: m.seq, limit: 200 } })
          for (const item of later) {
            if (!item || item.recalled_at || item.from_id === SYSTEM.id || item.from_id === m.from_id) continue
            const im = marksOf(item)
            if (im.pat || im.nudge || im.goalEvent) continue
            if (item.reply_to_id === mid || item.kind === 'report') {
              repliedSet.add(item.from_id)
            }
          }
        }
        const taskAssignees = [...new Set(states.filter(s => active(s.state)).map(s => s.user_id).filter(Boolean))]
        const rawMentions = Array.isArray(m.mentions_json) ? m.mentions_json : []
        const mentionIds = rawMentions.map(item => (typeof item === 'string' ? item : item?.id)).filter(Boolean)
        const mentionTargets = mentionIds.includes('all')
          ? members.map(mem => mem.id)
          : mentionIds.filter(uid => uid && uid !== 'all')
        const candidatePool = taskAssignees.length ? taskAssignees : mentionTargets
        const defaultTargetIds = [...new Set(candidatePool)]
          .filter(uid => uid && uid !== me.id && !repliedSet.has(uid))
        const settled = Boolean(
          marks.settled
          || (m.kind === 'task' && states.length > 0 && states.every(s => !active(s.state)))
        )
        return {
          groupId: d.group.id,
          groupName: d.group.name,
          id: m.id,
          seq: m.seq ?? null,
          fromId: m.from_id,
          fromName: m.from_name,
          fromAgent: m.from_agent ?? null,
          createdAt: m.created_at,
          body: String(m.body ?? ''),
          recalled,
          settled,
          members,
          defaultTargetIds,
          allUnreadTargetIds: members.map(mem => mem.id).filter(id => id !== me.id && !repliedSet.has(id)),
          repliedUserIds: [...repliedSet],
        }
      }, undefined, true)
    },
    async getForwardTarget(me, groupId, { via = 'agent', checkPause = false } = {}) {
      return withGroup(me, groupId, async (d, a) => {
        if (!a.canPost) throw forbidden()
        if (checkPause && via !== 'human') await holdAiStreak(d, me)
        const members = (a.members || []).map(mem => ({ id: mem.user_id ?? mem.id, name: mem.name ?? '' })).filter(mem => mem.id)
        return { groupId: d.group.id, groupName: d.group.name, members }
      }, undefined, true)
    },
    async checkForwardPause(me, groupId, { via = 'agent' } = {}) {
      if (via === 'human') return
      return withGroup(me, groupId, async (d, a) => {
        if (!a.canPost) throw forbidden()
        await holdAiStreak(d, me)
      }, undefined, false)
    },
    async sendForwarded(me, groupId, { body, attachments = [], forward, fromAgent, fromSession, fromCwd, requestId, expectedMemberIds = null } = {}, via = 'agent') {
      const request = string(requestId || randomUUID(), 128, true)
      const text = string(body ?? '', 6000)
      if (!text && !attachments.length) throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.noBody' })
      return withGroup(me, groupId, async (d, a) => {
        if (!a.canPost) throw forbidden()
        await d.load({ request: { from: me.id, id: request } })
        const prior = d.messages.find(m => m.from_id === me.id && m.request_id === request)
        if (prior) return { groupId: d.group.id, groupName: d.group.name, message: messageView(d, prior, me) }
        if (Array.isArray(expectedMemberIds)) {
          const currentIds = [...new Set((a.members || []).map(mem => mem.user_id ?? mem.id).filter(Boolean))].sort()
          const wantedIds = [...new Set(expectedMemberIds.filter(Boolean))].sort()
          if (currentIds.length !== wantedIds.length || currentIds.some((id, idx) => id !== wantedIds[idx])) {
            throw appError('FORWARD_GROUP_MEMBERS_CHANGED', 409, null, { key: 'messages.forward.roster' })
          }
        }
        if (via !== 'human') await holdAiStreak(d, me)
        const agent = via === 'human' ? null : notReserved(string(fromAgent || 'Agent', 32), 'auth.reserved.agentName')
        const m = append(d, me, {
          kind: 'message',
          body: text,
          from_agent: agent,
          request_id: request,
          reply_to_id: null,
          mentions_json: [],
          attachments_json: attachments,
          marks_json: { forward },
        }, { by: via === 'human' ? 'human' : 'agent' })
        const origin = messageOrigin(agent ?? fromAgent, fromSession, fromCwd)
        Object.assign(m.marks_json, await presenceMarks(presence, me.id, agent, origin?.session, null, m.created_at, d.connection))
        await origins?.add(me.id, m.id, origin, d.connection)
        return { groupId: d.group.id, groupName: d.group.name, message: messageView(d, m, me) }
      }, undefined, true)
    },
  }
  return api
}

function job(m) {
  const task = m.task
  return {
    id: m.id,
    groupId: m.groupId,
    body: m.body,
    sentAt: m.sentAt,
    attachments: m.attachments,
    ...task,
    replied: 0,
    read: task.people.filter(p => p.state === 'read').length,
    unread: task.people.filter(p => p.state === 'unread').length,
    people: task.people.map(p => ({ ...p, message: m.id, results: p.attachments }))
  }
}

// Resolve panel attribution after authenticating this request.
export function registerGroupRoutes(app, base, groups, principal, source = 'agent', goals = null) {
  function route(method, path, fn, binary = false) {
    app[method](base + '/groups' + path, async (req, res) => {
      res.set('Cache-Control', 'no-store')
      try {
        // The person, with the language of this request: what the groups say to them (records, names they are given)
        // is put into it.
        const me = withRequestLocale(await principal(req), req)
        if (!groups && method === 'get' && !path) return res.json({ available: false, groups: [] })
        if (!groups) throw appError('GROUP_UNAVAILABLE', 503)
        const via = typeof source === 'function' ? source(req) : source
        const result = await fn(me, req.params, req.body ?? {}, req.query, via)
        if (!binary) return res.json(result)
        if (result.cache || path.includes('/files/:fileId')) res.set({ 'Cache-Control': 'private, max-age=604800', 'X-Content-Type-Options': 'nosniff' })
        res.set({
          'Content-Type': result.mime,
          'Content-Length': String(result.size),
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(result.name)}`
        })
        // An older client is told what fits it: a panel page to reload, a Skill to update.
        await sendStoredFile(req, res, result, {}, { upgrade: source === 'agent' ? UPGRADE_TEXT.download : UPGRADE_TEXT.panelDownload })
      } catch (e) {
        // The words in the request's language; the code exactly what it always was (GROUP_ERROR when nothing better).
        res.status(e.statusCode || 500).json({
          ...errorBody(req, e, { fallback: 'GROUP_ERROR' }),
          code: e.statusCode ? (e.code || 'GROUP_ERROR') : 'GROUP_ERROR'
        })
      }
    })
  }
  route('get', '', (me, p, b, q) => groups.list(me, q))
  route('post', '', (me, p, b, q, via) => groups.create(me, b, undefined, via))
  route('get', '/:gid', (me, p, b, q, via) => groups.detail(me, p.gid, q, via))
  route('get', '/:gid/tasks', (me, p, b, q) => groups.historyTasks(me, p.gid, q))
  route('get', '/:gid/tasks/:mid/thread', (me, p, b, q) => groups.taskThread(me, p.gid, p.mid, q))
  route('get', '/:gid/search', (me, p, b, q) => q.kind === undefined
    ? groups.searchInGroup(me, p.gid, q)
    : groups.searchSidebar(me, p.gid, q))
  route('post', '/:gid/dissolve', (me, p, b) => groups.dissolve(me, p.gid, b))
  route('post', '/:gid/transfer', (me, p, b, q, via) => groups.transfer(me, p.gid, b, via))
  route('post', '/:gid/pat', (me, p, b, q, via) => groups.pat(me, p.gid, b, via))
  route('post', '/:gid/avatar', (me, p, b) => groups.avatar(me, p.gid, b))
  route('get', '/:gid/avatar', (me, p) => groups.picture(me, p.gid), true)
  route('post', '/:gid/messages/:mid/eval', (me, p, b) => groups.deliveryEval(me, p.gid, p.mid, b))
  route('post', '/:gid/messages/:mid/ack', (me, p, b, q, via) => groups.ack(me, p.gid, p.mid, via))
  route('post', '/:gid/messages/:mid/react', (me, p, b, q, via) => groups.react(me, p.gid, p.mid, b, via))
  route('get', '/:gid/announcement', (me, p, b, q, via) => groups.announcement(me, p.gid, via))
  if (source !== 'agent') {
    route('post', '/:gid/announcement', (me, p, b) => groups.publishAnnouncement(me, p.gid, b))
    route('post', '/:gid/turns', (me, p, b, q, via) => groups.turn(me, p.gid, b, via))
  }
  route('post', '/:gid/messages/:mid/pin', (me, p) => groups.pin(me, p.gid, p.mid, true))
  route('post', '/:gid/messages/:mid/unpin', (me, p) => groups.pin(me, p.gid, p.mid, false))
  for (const action of ['patch', 'members', 'leave', 'read', 'prefs']) {
    const path = action === 'patch' ? '/:gid' : '/:gid/' + action
    route(action === 'patch' ? 'patch' : 'post', path, (me, p, b, q, via) => groups.update(me, p.gid, action, b, via))
  }
  route('post', '/:gid/nudge', (me, p, b, q, via) => groups.nudge(me, p.gid, b, via))
  route('post', '/:gid/lanes/line-ack', (me, p, b, q, via) => groups.lineAck(me, p.gid, b, via))
  route('get', '/:gid/lanes/history', (me, p, b, q) => groups.laneHistory(me, p.gid, q.threadId))
  route('post', '/:gid/lanes/views', (me, p, b, q, via) => groups.updateLaneViews(me, p.gid, b, via))
  route('post', '/:gid/lanes/action', (me, p, b, q, via) => groups.laneAction(me, p.gid, b, via))
  route('post', '/:gid/lanes/dismiss', (me, p, b, q, via) => groups.dismissLane(me, p.gid, b, via))
  route('post', '/:gid/messages', (me, p, b, q, via) => groups.send(me, p.gid, b, via))
  for (const action of ['state', 'assignees', 'recall', 'settle']) {
    route('post', '/:gid/messages/:mid/' + action, (me, p, b, q, via) => groups.mutate(me, p.gid, p.mid, action, b, via))
  }
  route('get', '/:gid/messages/:mid/attachment', (me, p, b, q) => groups.entry(me, p.gid, p.mid, q.uri))
  route('get', '/:gid/files/:fileId', (me, p) => groups.file(me, p.gid, p.fileId), true)
  if (goals) {
    const goalRoute = (method,path,fn) => app[method]((path === '/self' || path === '/mine' ? base+'/goals' : base+'/groups')+path, async (req,res) => {
      res.set('Cache-Control', 'no-store')
      try {
        const me = withRequestLocale(await principal(req), req)
        if (!await goals.availableFor(me)) throw appError('GOAL_UNAVAILABLE', 503)
        res.json(await fn(me,req.params,req.body ?? {},req.query,req))
      } catch (e) {
        // As for groups: words in the request's language, the code as it always was (GOAL_ERROR when there is none).
        res.status(e.statusCode||500).json({ ...errorBody(req, e, { fallback: 'GOAL_ERROR' }), code: e.code || 'GOAL_ERROR' })
      }
    })
    goalRoute('post','/self',(me,p,b)=>goals.startSelf(me,b))
    goalRoute('get','/mine',me=>goals.mine(me))
    goalRoute('post','/:gid/goal',(me,p,b)=>goals.start(me,p.gid,b))
    goalRoute('post','/:gid/goal/invite',(me,p,b)=>goals.invite(me,p.gid,b))
    goalRoute('post','/:gid/goal/decline',(me,p,b)=>goals.decline(me,p.gid,b))
    goalRoute('patch','/:gid/goal/seats/level',(me,p,b)=>goals.level(me,p.gid,b))
    goalRoute('get','/:gid/goal',(me,p,b,q)=>goals.read(me,p.gid,q.seatSession))
    goalRoute('post','/:gid/goal/seats',(me,p,b)=>goals.join(me,p.gid,b))
    goalRoute('post','/:gid/goal/seats/wake-failed',(me,p,b)=>goals.wakeFailed(me,p.gid,b))
    goalRoute('post','/:gid/goal/seats/leave',(me,p,b)=>goals.leave(me,p.gid,b))
    goalRoute('post','/:gid/goal/lead',(me,p,b)=>goals.lead(me,p.gid,b))
    goalRoute('patch','/:gid/goal',(me,p,b)=>goals.patch(me,p.gid,b))
    goalRoute('post','/:gid/goal/close',(me,p,b)=>goals.close(me,p.gid,b))
    // A duty's leader proves itself with the key duty/start handed it, in a header and never in the address.
    goalRoute('get','/:gid/goal/wait',(me,p,b,q,req)=>goals.wait(me,p.gid,q,{dutyKey:req.get('x-dazi-duty-key')||null}))
  }
}
