import { dutyFollowToldAt, dutyTellNowSince } from './duty.mjs'
import { createHash } from 'node:crypto'
import { redactDiagnostics } from './diagnostics.mjs'
import { dutySaidKey } from './duty-items.mjs'
import { localeForUser, t } from './i18n/index.mjs'
import { readerLocale, systemEvent, words } from './system-events.mjs'

// Patterns of what people type: they stay as they are, in every language.
const credentialAssignment = /(?:密码|密钥|验证码|口令|令牌|password|passwd|token|secret|api[_ -]?key|cookie|authorization)["']?\s*(?:[=:：]|是(?!否)|为)/i
const credentialValue = /-----BEGIN .*PRIVATE KEY-----|\b(?:sk-|ghp_|github_pat_|glpat-|xox[abp]-|zy[usildp]_|AKIA|LTAI)[\w-]{10,}|\bBearer\s+[\w.~+/-]{16,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|[a-z]+:\/\/[^\s/@:]+:[^\s/@]+@/i
// Four digits or more right after what names them (验证码 4821, code: 4821, otp=48210, 动态码为4821, 动态码是：4821),
// also in groups (验证码 123 456, 动态码：123－456): a field with one looks like a credential, and what is left of them
// after the six-digit rule is never said as it is either. Groups count only here, after the name: alone, 2026-12-03
// is a date. The English names are whole words (Barcode 123456 names no code).
const namedCode = /((?:验证码|校验码|动态码|短信码|确认码|口令|密码|\b(?:pin|otp|code))\s*(?:[:：=]\s*|(?:是|为)\s*[:：]?\s*)?)\d(?:[ \-－]?\d){3,}/gi
// Six digits or more in a row, also when written in groups of them (123 456): a code or a number never said as it is.
const longDigits = /\d(?: ?\d){5,}/g
// Digits written in another width or style (１２３４, 𝟙𝟚𝟛) as plain ones, so the rules above see them; the rest of a field,
// its own punctuation included, stays as it was written.
const plainDigits = value => String(value ?? '').replace(/\p{Nd}/gu, digit => {
  const plain = digit.normalize('NFKC')
  return /^\d$/.test(plain) ? plain : digit
})
// After the notice that a duty reached its hourly limit, what it kept since is told at most this often.
const CAP_AGAIN_MS = 60 * 60_000
// A time as the notices have always said it, Beijing time, in the reader's language (2026/11/30 08:00:00;
// Nov 30, 2026, 8:00:00 AM).
const TIME_FORMATS = { 'zh-CN': { hour12: false }, en: { dateStyle: 'medium', timeStyle: 'medium' } }
const beijing = (at, locale) => new Date(at).toLocaleString(locale, { timeZone: 'Asia/Shanghai', ...(TIME_FORMATS[locale] ?? TIME_FORMATS.en) })
// What the agent wrote into one notice, all of it together: so many characters at most.
const SAID_MAX = 200
const NAME_MAX = 40
// Every notice of a duty whose leader runs without the duty's command gate (duty.mjs gated) says so after its title:
// a client no Dazi client can hold yet, or one the person started themselves. Known from the duty's own row only.
const ungated = duty => duty != null && duty.gated !== undefined && duty.gated !== null && !Number(duty.gated)
// A title as it is told (words, system-events.mjs): with that mark for such a duty.
const titled = (title, duty) => !ungated(duty) ? title : words('duty.notice.ungated', { title })

// One field as a notice may carry it: on one line, a field that looks like a credential omitted whole (including what
// was on several lines, said in the reader's words), and any run of six digits or more (a code, a number) never said
// as it is. What is left of it is what someone wrote, kept as written.
export function credentialLike(value) {
  const text = checkable(value)
  if (!text) return false
  namedCode.lastIndex = 0
  const coded = namedCode.test(text)
  namedCode.lastIndex = 0
  return credentialAssignment.test(text) || credentialValue.test(text) || redactDiagnostics(text) !== text || coded
}

// A field as the credential rules look at it: full-width letters, digits and signs as their plain forms (密码＝…,
// １２３４, ｓｋ－…), on one line. Only looked at, never said this way.
function checkable(value) {
  return plainDigits(value).normalize('NFKC').replace(/\s+/g, ' ').trim()
}

function masked(value, locale) {
  const text = plainDigits(value).replace(/\s+/g, ' ').trim()
  if (!text) return ''
  if (credentialAssignment.test(checkable(text)) || credentialValue.test(checkable(text))) return words('duty.notice.credentialHidden')
  return redactDiagnostics(text, t(locale, 'health.redacted')).replace(longDigits, '••••••').replace(namedCode, '$1••••')
}
// A field cut to `max` characters; words of our own are never cut.
const fit = (text, max) => {
  if (typeof text !== 'string') return text
  const chars = [...text]
  return chars.length <= max ? text : max > 1 ? chars.slice(0, max - 1).join('') + '…' : ''
}
const length = (text, locale) => [...(typeof text === 'string' ? text : t(locale, text.key, text.params))].length
// The agent's question and suggestion, the question first, within SAID_MAX characters between them. An ask the system
// wrote (an item kept by the hourly limit, a follow-up let go) is said in the reader's words.
// This many characters in a row of the colleague's own words (the item's preview), spaces aside: the agent retold the
// original instead of saying what is to be decided.
const COPIED_RUN = 15
function copies(said, original) {
  const words = [...String(said ?? '').replace(/\s+/g, '')], from = String(original ?? '').replace(/\s+/g, '')
  if (words.length < COPIED_RUN || [...from].length < COPIED_RUN) return false
  for (let i = 0; i + COPIED_RUN <= words.length; i++) if (from.includes(words.slice(i, i + COPIED_RUN).join(''))) return true
  return false
}
function agentWords({ ask, suggest, preview }, locale) {
  const noticeField = value => credentialLike(value) || copies(value, preview)
    ? words('duty.notice.recordOnly') : masked(value, locale)
  const own = dutySaidKey(ask)
  const question = own ? words(own) : fit(noticeField(ask), SAID_MAX)
  const left = SAID_MAX - length(question, locale)
  return { question, suggestion: left > 1 ? fit(noticeField(suggest), left) : '' }
}

/**
 * Where a notice may send its person to see their duty: the panel at an address this deployment was given, never
 * one guessed, and only an absolute http(s) one. Null when there is none: the notice then says where to look instead.
 */
export function dutyPanelLink({ panelUrl = null, publicUrl = '' } = {}) {
  const absolute = value => {
    try {
      const url = new URL(String(value ?? '').trim())
      return ['http:', 'https:'].includes(url.protocol) && url.host ? url : null
    } catch { return null }
  }
  if (panelUrl && absolute(panelUrl)) return String(panelUrl).trim() + '#duty'
  if (!absolute(publicUrl)) return null
  return String(publicUrl).trim().replace(/\/+$/, '') + '/kb-projects/panel/skill-api/app#duty'
}

/**
 * The person's own notices of their duty, each a private message in the app from the system's own identity
 * (`notifyPersonal(owner, event, key)`, the key the same every time the same notice is tried, so it never arrives
 * twice). `visible(owner, item)` says whether an item may still be told of (its original is still there for them); one
 * that may not is never told. A notice that went out is marked so (store.markNotified, markReminded, markBrokenNotice)
 * only once it went out; the minute check tells again what was not.
 *
 * Nobody asks for these: each is said in the language of the person it is for (`identity.getUser`: their choice, else
 * the language their last visit came to, else English; without `identity`, the owner object's own). It goes out as an
 * event (system-events.mjs `duty.event.*`), which the conversation puts into words for whoever reads it; what is filled
 * in when it is sent (the time, a masked field) is in the person's language then.
 */
const DAY_MS = 24 * 60 * 60_000
// Older replies were made before duty summaries were announced.
const DUTY_EVENING_FROM = Date.UTC(2026, 11, 8, 10, 30)
// Business day in UTC+8; never send a late summary after midnight.
export function dutyEveningCutoff(at) {
  const offset = 8 * 60 * 60_000
  const local = +new Date(at) + offset
  const today = Math.floor(local / DAY_MS) * DAY_MS + (18 * 60 + 30) * 60_000
  return local >= today ? new Date(today - offset) : null
}

export function createDutyNotifier({ store, following, notifyPersonal, panelLink, visible = async () => true, identity = null, now = Date.now, log = console.warn }) {
  const none = () => ({ via: 'none', ok: false })
  async function languageOf(owner) {
    if (identity?.getUser && owner?.id) {
      const user = await Promise.resolve().then(() => identity.getUser(owner.id)).catch(() => null)
      if (user) return localeForUser(user)
    }
    return readerLocale(owner)
  }
  // Where to see it: the panel's address, or, without one this deployment was given, where to look.
  async function linkLine(owner) {
    try { return await panelLink(owner) || words('duty.notice.noLink') } catch { return words('duty.notice.noLink') }
  }
  // The duty an item came in under, as kept: for whether it runs without the command gate. One that cannot be read
  // says nothing either way.
  async function dutyOf(item) {
    const id = item?.duty_id ?? item?.dutyId
    if (!id) return null
    try { return await store.byId?.(id) ?? null } catch { return null }
  }
  // `event`: what is said (systemEvent), the same every time the same notice is tried.
  async function deliver(kind, row, owner, event, episode = '') {
    try {
      const key = createHash('sha256').update(JSON.stringify([kind, row.id, episode])).digest('hex').slice(0, 48)
      await notifyPersonal(owner, event, key)
      return { via: 'dazi', ok: true }
    } catch {
      // Never the error itself, nor the notice: either may carry what the notice says.
      log('[值守通知] 本次通知未送达')
      return none()
    }
  }
  // An item is told of only while its original is still there for its person.
  const seen = fn => async (item, owner) => await visible(owner, item) ? fn(item, owner) : { via: 'none', ok: false, gone: true }
  const sender = (item, locale) => fit(masked(item.from_name || item.fromName || item.from?.name || item.from_id, locale), NAME_MAX) || words('duty.notice.colleague')
  // Waiting on the person: what the agent asks and suggests, never anything of what the colleague wrote.
  async function decision(kind, type, title, item, owner) {
    const locale = await languageOf(owner)
    const { question, suggestion } = agentWords(item, locale)
    return deliver(kind, item, owner, systemEvent(type, {
      title: titled(item.urgent ? words('duty.notice.urgent', { title: words(title) }) : words(title), await dutyOf(item)),
      sender: sender(item, locale), question: question || words('duty.notice.noQuestion'),
      suggestion: suggestion ? words('duty.notice.suggestion', { text: suggestion }) : '',
      link: await linkLine(owner),
    }))
  }
  const escalated = seen((item, owner) => decision('escalated', 'duty.event.escalated', 'duty.notice.title.escalated', item, owner))
  const remind = seen((item, owner) => decision('remind', 'duty.event.reminded', 'duty.notice.title.reminded', item, owner))
  // Something only the person may do: who asked and where, and nothing of what was asked for, not even in the agent's words.
  const declined = seen(async (item, owner) => {
    const locale = await languageOf(owner), who = sender(item, locale)
    const group = (item.source ?? 'dm') === 'dm' ? null : fit(masked(item.group_name || item.groupName || '', locale), NAME_MAX)
    const detail = (item.source ?? 'dm') === 'dm' ? words('duty.notice.declined.dm', { sender: who })
      : group ? words('duty.notice.declined.group', { sender: who, group }) : words('duty.notice.declined.someGroup', { sender: who })
    return deliver('declined', item, owner, systemEvent('duty.event.declined', { title: titled(words('duty.notice.title.declined'), await dutyOf(item)), detail }))
  })
  async function broken(duty, owner, { since, pending }) {
    const locale = await languageOf(owner)
    return deliver('broken', duty, owner, systemEvent('duty.event.broken', {
      title: titled(words('duty.notice.title.broken'), duty), agent: duty.agent, time: beijing(since, locale), count: Number(pending) || 0,
      link: await linkLine(owner),
    }), +new Date(since))
  }
  // Its title ends in a full stop, and the mark goes before it.
  const recovered = (duty, owner) => deliver('recovered', duty, owner, systemEvent('duty.event.recovered', {
    title: words(ungated(duty) ? 'duty.notice.title.recoveredUngated' : 'duty.notice.title.recovered'),
  }), +new Date(duty.broken_notified_at || 0))
  // Turned off from the agent's side, by its leader or anything else, never by the person on the panel (duty.mjs
  // stop): once per duty, with when, and how many nobody had taken then.
  async function stopped(duty, owner, { pending = 0 } = {}) {
    const locale = await languageOf(owner)
    return deliver('stopped', duty, owner, systemEvent('duty.event.stopped', {
      title: titled(words('duty.notice.title.stopped'), duty), time: beijing(duty.ended_at || now(), locale), count: Number(pending) || 0,
      link: await linkLine(owner),
    }))
  }
  // A duty reached its hourly limit of replies (duty-items.mjs DUTY_CAP_MS): told once at that moment, with how many
  // wait for the person then; after that, what it kept since is told at most once an hour, and only when there is
  // some. Kept as told (cap_notified_at) only once it went out; the minute check tells it otherwise. What was refused
  // within that hour is counted regardless of whether its individual notice has reached the person.
  async function capped(duty, owner) {
    const skipped = { via: 'none', ok: true, skipped: true }
    const at = new Date(now())
    const row = (await store.byId?.(duty.id)) ?? duty
    if (row?.state !== 'on' || !row.cap_at) return skipped
    const first = !row.cap_notified_at || +new Date(row.cap_notified_at) < +new Date(row.cap_at)
    if (!first && +at - +new Date(row.cap_notified_at) < CAP_AGAIN_MS) return skipped
    const n = await store.capCounts(row.id, first ? row.cap_at : row.cap_notified_at, first)
    if (first ? !n.waiting : !n.added) {
      if (first) await store.markCapNotice(row, at)
      return skipped
    }
    const told = await deliver('capped', row, owner, systemEvent(first ? 'duty.event.capped' : 'duty.event.cappedMore', {
      title: titled(words(first ? 'duty.notice.title.capped' : 'duty.notice.title.cappedMore'), row),
      count: Number(n.waiting), ...(first ? {} : { added: Number(n.added) }),
      // Lines that are there only when there is something to say: each brings its own line break.
      urgent: n.urgent ? words('duty.notice.cappedUrgent', { count: Number(n.urgent) }) : '',
      declined: n.declined ? words('duty.notice.cappedDeclined', { count: Number(n.declined) }) : '',
      link: await linkLine(owner),
    }), first ? 'start:' + +new Date(row.cap_at) : 'more:' + +new Date(row.cap_notified_at))
    if (told.ok) await store.markCapNotice(row, at)
    return told
  }

  // A failed notice remains due. Page past the last row attempted, including failures and equal timestamps.
  async function* dueNotices(read, before) {
    const limit = 100
    let after = null
    if (!read) return
    for (;;) {
      const page = await read.call(store, before, after, limit) ?? []
      yield* page
      if (page.length < limit) return
      after = page.at(-1)
    }
  }

  async function instant(item, owner) {
    const note = String(item.note || '').trim()
    const resolved = item.resolved_at ?? item.resolvedAt
    const since = dutyTellNowSince(await store.settings?.(owner.id))
    if (!since || !resolved || +new Date(resolved) < +since || !note || item.owner_answered_at || item.ownerAnsweredAt) return { ok: true, skipped: true }
    if (!await visible(owner, item, 'replied') || credentialLike(note)) {
      await store.markInstant(item.id, new Date(now()))
      return { ok: true, gone: true }
    }
    const locale = await languageOf(owner)
    const told = await deliver('instant', item, owner, systemEvent('duty.event.instant', {
      sender: sender(item, locale), note: fit(note, 200), link: await linkLine(owner),
    }))
    if (told.ok) await store.markInstant(item.id, new Date(now()))
    return told
  }
  let followPass = null
  async function evening({ user_id, items = [] }, cutoff) {
    const owner = { id: user_id }
    const replies = []
    for (const item of items) {
      if (await visible(owner, item, 'replied')) replies.push(item)
    }
    let pending = [], followMissed = false
    try {
      if (following && +dutyFollowToldAt(await store.settings(user_id)) < +cutoff) {
        const list = await following(owner)
        if (list?.complete === false) followMissed = true
        else pending = list?.items ?? []
      }
    } catch { followMissed = true }
    if (!items.length && !pending.length) return { ok: true, skipped: true, followMissed }
    const locale = await languageOf(owner)
    const lines = replies.slice(0, 8).map(item => {
      const note = item.note && !credentialLike(item.note) ? fit(item.note, 80) : ''
      const name = sender(item, locale)
      return '• ' + (typeof name === 'string' ? name : t(locale, name.key)) + (note ? ' — ' + note : '')
    })
    const link = await linkLine(owner)
    if (+dutyEveningCutoff(now()) !== +cutoff) return { ok: true, skipped: true }
    const follow = pending.length ? words('duty.notice.follow', {
      total: pending.length, names: pending.slice(0, 8).map(row => fit(masked(row.to?.name || '', locale), NAME_MAX)).join(', '),
    }) : ''
    const result = replies.length || pending.length ? await deliver(replies.length ? 'evening' : 'follow', owner, owner, systemEvent('duty.event.evening', {
      count: replies.length, follow, lines: lines.join('\n'), link,
    }), cutoff.toISOString()) : { ok: true, gone: true }
    if (result.ok) {
      if (items.length) await store.markEvening(items.map(item => item.id), new Date(now()))
      if (pending.length) await store.saveSettings(user_id, { rules: { set: { followToldAt: cutoff.toISOString() }, remove: [] } })
    }
    return { ...result, followMissed }
  }

  async function check() {
    const at = new Date(now())
    let result = { via: 'none', ok: true }
    let failed = false
    const counted = told => {
      if (told.gone) return
      result = told
      if (!told.ok) failed = true
    }
    // What was handed to or refused for someone and never reached them (the first notice failed, or the server went
    // away before it went out): told once now, a minute on. One that may no longer be told of (its original gone, its
    // person gone) is not owed either: it is marked so, or it would be looked at again every minute and, a hundred
    // of them, hold up every notice after them.
    try {
      for await (const item of dueNotices(store.dueNotices, new Date(+at - 60_000))) {
        try {
          const owner = { id: item.user_id }
          const told = await (item.state === 'declined' ? declined : escalated)(item, owner)
          counted(told)
          if (told.ok || told.gone) await store.markNotified(item.id, at)
        } catch {
          failed = true
          log('[值守通知] 补发通知未完成')
        }
      }
    } catch {
      failed = true
      log('[值守通知] 读取待补发的通知失败')
    }
    // A duty turned off from the agent's side whose notice of that never reached its person (both ways failed, or the
    // server went away right after): told now, a minute on, by the duty's own id (the same key every time), with how
    // many nobody had taken then. Owed until it went out.
    try {
      for await (const duty of dueNotices(store.dueStopNotices, new Date(+at - 60_000))) {
        try {
          const told = await stopped(duty, { id: duty.user_id }, { pending: Number(duty.stop_notice_pending) || 0 })
          counted(told)
          if (told.ok) await store.markStopNotice(duty.id)
        } catch {
          failed = true
          log('[值守通知] 补发值守被关的通知未完成')
        }
      }
    } catch {
      failed = true
      log('[值守通知] 读取待补发的值守被关通知失败')
    }
    try {
      for (const duty of await store.open()) {
        if (duty.state !== 'on') continue
        const owner = { id: duty.user_id }
        try {
          if (duty.broken_since && !duty.broken_notified_at && at - new Date(duty.broken_since) >= 25 * 60_000) {
            result = await broken(duty, owner, { since: duty.broken_since, pending: await store.pendingSince(duty.id, duty.broken_since) })
            if (result.ok) await store.markBrokenNotice(duty, at)
            else failed = true
          } else if (!duty.broken_since && duty.broken_notified_at) {
            result = await recovered(duty, owner)
            if (result.ok) await store.markBrokenNotice(duty, null)
            else failed = true
          }
          for (const item of await store.dueReminders(duty, at)) {
            const told = await remind(item, owner)
            counted(told)
            if (told.ok || told.gone) await store.markReminded(item.id, at)
          }
          // What the hourly limit kept: the notice of its moment if that did not go out, else what it kept since.
          if (duty.cap_at && store.capCounts) {
            const told = await capped(duty, owner)
            if (!told.skipped) counted(told)
          }
        } catch {
          failed = true
          log('[值守通知] 本人的定时检查未完成')
        }
      }
    } catch {
      failed = true
      log('[值守通知] 读取值守列表失败')
    }
    try {
      const cutoff = dutyEveningCutoff(at)
      if (cutoff && store.dueEvening) {
        const read = (before, after, limit) => store.dueEvening(before, new Date(Math.max(+before - 7 * DAY_MS, DUTY_EVENING_FROM)), limit, after?.user_id)
        const seen = new Set()
        let complete = true
        const summarize = async batch => {
          seen.add(batch.user_id)
          try {
            const told = await evening(batch, cutoff)
            if (!told.skipped) counted(told)
            if (!told.ok || told.followMissed) complete = false
          } catch { failed = true; complete = false }
        }
        for await (const batch of dueNotices(read, cutoff)) await summarize(batch)
        if (following && store.dutyPeople && followPass !== +cutoff) {
          for (const user_id of await store.dutyPeople()) {
            if (+dutyEveningCutoff(now()) !== +cutoff) { complete = false; break }
            if (!seen.has(user_id)) await summarize({ user_id })
          }
          if (complete) followPass = +cutoff
        }
      }
      if (store.dueInstant) {
        const read = (before, after, limit) => store.dueInstant(before, new Date(+before - DAY_MS), after, limit)
        for await (const item of dueNotices(read, at)) counted(await instant(item, { id: item.user_id }))
      }
    } catch {
      failed = true
      log('[duty] reply notices unavailable')
    }
    return failed ? none() : result
  }
  let running
  function tick() {
    running ??= check().finally(() => { running = null })
    return running
  }
  return { escalated, declined, broken, recovered, remind, stopped, capped, instant, tick }
}
