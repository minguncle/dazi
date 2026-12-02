import { lookup as dnsLookup } from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createInflate, createBrotliDecompress } from 'node:zlib'
import { BlockList, isIP } from 'node:net'
import { appError } from './i18n/index.mjs'

/**
 * A minimal iCalendar (RFC 5545) reader for the `ics` plugin adapter: VEVENT with its common fields, times in UTC,
 * with a TZID (IANA names, plus a few common Windows names) or floating, all-day dates, and the everyday recurrence
 * rules. VTIMEZONE definitions are not read: a TZID is looked up by name. Anything it cannot expand is returned once,
 * marked `recurrence.expanded: false`, rather than guessed.
 */

const DAY_MS = 86400000
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']
const WINDOWS_ZONES = {
  'China Standard Time': 'Asia/Shanghai', 'Tokyo Standard Time': 'Asia/Tokyo', 'Korea Standard Time': 'Asia/Seoul',
  'Taipei Standard Time': 'Asia/Taipei', 'Singapore Standard Time': 'Asia/Singapore', 'India Standard Time': 'Asia/Kolkata',
  'AUS Eastern Standard Time': 'Australia/Sydney', 'GMT Standard Time': 'Europe/London', 'W. Europe Standard Time': 'Europe/Berlin',
  'Romance Standard Time': 'Europe/Paris', 'Central Europe Standard Time': 'Europe/Budapest', 'Eastern Standard Time': 'America/New_York',
  'Central Standard Time': 'America/Chicago', 'Mountain Standard Time': 'America/Denver', 'Pacific Standard Time': 'America/Los_Angeles',
  'UTC': 'UTC', 'Coordinated Universal Time': 'UTC',
}
const MAX_PERIODS = 50000, DESCRIPTION_MAX = 2000

const formatters = new Map()
function formatter(timeZone) {
  if (!formatters.has(timeZone)) formatters.set(timeZone, new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }))
  return formatters.get(timeZone)
}
/** The IANA zone a calendar names, or undefined when it names none this runtime knows. */
export function zoneName(name) {
  if (typeof name !== 'string' || !name.trim()) return undefined
  const text = name.trim().replace(/^"|"$/g, '').replace(/^\//, '')
  const candidate = WINDOWS_ZONES[text] ?? text
  try { formatter(candidate); return candidate } catch { return undefined }
}
function partsIn(ms, timeZone) {
  const parts = Object.fromEntries(formatter(timeZone).formatToParts(new Date(ms)).filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]))
  return { y: parts.year, m: parts.month, d: parts.day, h: parts.hour, mi: parts.minute, s: parts.second }
}
const offsetAt = (ms, timeZone) => { const p = partsIn(ms, timeZone); return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000 }
/**
 * A wall-clock time in a zone as an instant. As RFC 5545 says: a time skipped by a DST change is read with the offset
 * before the change (02:30 becomes 03:30), and a time that happens twice is the first of the two.
 */
export function zonedToUtc({ y, m, d, h = 0, mi = 0, s = 0 }, timeZone) {
  const wall = Date.UTC(y, m - 1, d, h, mi, s)
  // The offsets a day either side: around a DST change these are the two the zone switches between.
  const before = offsetAt(wall - DAY_MS, timeZone), after = offsetAt(wall + DAY_MS, timeZone)
  const valid = [before, after].map(offset => wall - offset).filter(t => wall - offsetAt(t, timeZone) === t)
  return valid.length ? Math.min(...valid) : wall - before
}
const pad = (n, w = 2) => String(n).padStart(w, '0')
/** An instant as local ISO 8601 text with its offset in the zone, e.g. 2026-12-01T09:00:00+08:00. */
export function formatInZone(ms, timeZone) {
  const p = partsIn(ms, timeZone), offset = Math.round(offsetAt(ms, timeZone) / 60000), sign = offset < 0 ? '-' : '+'
  return `${pad(p.y, 4)}-${pad(p.m)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}:${pad(p.s)}${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`
}
const dayNumber = ({ y, m, d }) => Math.floor(Date.UTC(y, m - 1, d) / DAY_MS)
const fromDayNumber = n => { const date = new Date(n * DAY_MS); return { y: date.getUTCFullYear(), m: date.getUTCMonth() + 1, d: date.getUTCDate() } }
const weekday = n => new Date(n * DAY_MS).getUTCDay()
const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate()
const dateText = ({ y, m, d }) => `${pad(y, 4)}-${pad(m)}-${pad(d)}`

function unescapeText(value) {
  return value.replace(/\\([\\;,nN])/g, (_m, c) => c === 'n' || c === 'N' ? '\n' : c)
}
/** Splits one unfolded content line into name, parameters and value; quoted parameter values may hold ':' and ';'. */
function contentLine(line) {
  let i = 0, inQuote = false
  for (; i < line.length; i++) {
    const c = line[i]
    if (c === '"') inQuote = !inQuote
    else if (c === ':' && !inQuote) break
  }
  if (i >= line.length) return null
  const head = line.slice(0, i), value = line.slice(i + 1)
  const pieces = []
  let current = '', quoted = false
  for (const c of head) {
    if (c === '"') quoted = !quoted
    if (c === ';' && !quoted) { pieces.push(current); current = '' } else current += c
  }
  pieces.push(current)
  const params = {}
  for (const piece of pieces.slice(1)) {
    const at = piece.indexOf('=')
    if (at > 0) params[piece.slice(0, at).toUpperCase()] = piece.slice(at + 1).replace(/^"|"$/g, '')
  }
  return { name: pieces[0].toUpperCase(), params, value }
}

/** A DTSTART-like value: { date: true, day } for all-day, or { utc | tz | floating, parts }. */
function timeValue(property, calendarZone) {
  if (!property) return undefined
  const text = property.value.trim()
  const date = text.match(/^(\d{4})(\d{2})(\d{2})$/)
  if (date || property.params.VALUE === 'DATE') {
    if (!date) return undefined
    return { date: true, parts: { y: +date[1], m: +date[2], d: +date[3] } }
  }
  const time = text.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/)
  if (!time) return undefined
  const parts = { y: +time[1], m: +time[2], d: +time[3], h: +time[4], mi: +time[5], s: +time[6] }
  if (time[7]) return { parts, zone: 'UTC' }
  const zone = zoneName(property.params.TZID)
  return zone ? { parts, zone } : { parts, floating: true, zone: calendarZone }
}

/** Reads the VEVENTs of a calendar. Properties of components nested in an event (VALARM) are not the event's. */
export function parseIcs(text) {
  if (typeof text !== 'string' || !/^\s*BEGIN:VCALENDAR\b/im.test(text)) throw appError('PLUGIN_CALENDAR_INVALID', 502)
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '').split('\n')
  const calendar = { name: undefined, timezone: undefined, events: [] }
  const stack = []
  let event = null
  for (const raw of lines) {
    if (!raw.trim()) continue
    const line = contentLine(raw)
    if (!line) continue
    if (line.name === 'BEGIN') {
      const kind = line.value.trim().toUpperCase()
      stack.push(kind)
      if (kind === 'VEVENT' && stack.length === 2) event = { properties: {} }
      continue
    }
    if (line.name === 'END') {
      const kind = stack.pop()
      if (kind === 'VEVENT' && event) { calendar.events.push(event); event = null }
      continue
    }
    if (stack.length === 1 && stack[0] === 'VCALENDAR') {
      if (line.name === 'X-WR-CALNAME') calendar.name = unescapeText(line.value)
      if (line.name === 'X-WR-TIMEZONE') calendar.timezone = zoneName(line.value)
    } else if (event && stack.length === 2) (event.properties[line.name] ??= []).push(line)
  }
  return calendar
}

function duration(text) {
  const match = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(String(text ?? '').trim())
  if (!match) return undefined
  const [, sign, w = 0, d = 0, h = 0, mi = 0, s = 0] = match
  const days = Number(w) * 7 + Number(d), ms = ((Number(h) * 60 + Number(mi)) * 60 + Number(s)) * 1000
  return { days: sign === '-' ? -days : days, ms: sign === '-' ? -ms : ms }
}

function parseRule(text) {
  const rule = {}
  for (const part of String(text).split(';')) {
    const [key, value] = part.split('=')
    if (key && value !== undefined) rule[key.trim().toUpperCase()] = value.trim().toUpperCase()
  }
  return rule
}

/**
 * The recurrence rules this reader expands: DAILY, WEEKLY, MONTHLY and YEARLY with INTERVAL, COUNT, UNTIL and the
 * BYDAY / BYMONTHDAY / BYMONTH parts calendars commonly write. Returns a function giving the dates of one period.
 */
function ruleDays(rule, start) {
  const supported = ['FREQ', 'INTERVAL', 'COUNT', 'UNTIL', 'BYDAY', 'BYMONTHDAY', 'BYMONTH', 'WKST']
  if (Object.keys(rule).some(key => !supported.includes(key))) return null
  if (rule.WKST && rule.WKST !== 'MO') return null
  const interval = rule.INTERVAL === undefined ? 1 : Number(rule.INTERVAL)
  if (!Number.isSafeInteger(interval) || interval < 1) return null
  const byDay = rule.BYDAY?.split(',').map(item => /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(item)).map(m => m && { n: m[1] ? Number(m[1]) : 0, day: WEEKDAYS.indexOf(m[2]) })
  const byMonthDay = rule.BYMONTHDAY?.split(',').map(Number)
  const byMonth = rule.BYMONTH?.split(',').map(Number)
  if (byDay?.some(item => !item) || byMonthDay?.some(n => !Number.isInteger(n) || n === 0 || n < -31 || n > 31) || byMonth?.some(n => !Number.isInteger(n) || n < 1 || n > 12)) return null
  const startDay = dayNumber(start)
  const monthDays = (y, m) => {
    const size = daysInMonth(y, m)
    if (byDay) {
      if (byMonthDay) return null
      const days = []
      for (const { n, day } of byDay) {
        const matching = []
        for (let d = 1; d <= size; d++) if (weekday(dayNumber({ y, m, d })) === day) matching.push(d)
        if (n === 0) days.push(...matching)
        else { const pick = n > 0 ? matching[n - 1] : matching[matching.length + n]; if (pick) days.push(pick) }
      }
      return days
    }
    return (byMonthDay ?? [start.d]).map(n => n > 0 ? n : size + n + 1).filter(d => d >= 1 && d <= size)
  }
  const unique = days => [...new Set(days)].sort((a, b) => a - b)
  const month = i => { const index = start.y * 12 + (start.m - 1) + i * interval; return { y: Math.floor(index / 12), m: index % 12 + 1 } }
  // first(i): the day period i begins on; period(i): its dates in order (null when the rule cannot be expanded).
  switch (rule.FREQ) {
    case 'DAILY':
      if (byMonthDay || byDay?.some(item => item.n)) return null
      return { first: i => startDay + i * interval, period: i => [startDay + i * interval].filter(n => (!byDay || byDay.some(item => item.day === weekday(n))) && (!byMonth || byMonth.includes(fromDayNumber(n).m))) }
    case 'WEEKLY': {
      if (byMonthDay || byDay?.some(item => item.n)) return null
      const monday = startDay - ((weekday(startDay) + 6) % 7)
      const days = byDay ? byDay.map(item => (item.day + 6) % 7) : [(weekday(startDay) + 6) % 7]
      return { first: i => monday + i * 7 * interval, period: i => unique(days.map(offset => monday + i * 7 * interval + offset)).filter(n => !byMonth || byMonth.includes(fromDayNumber(n).m)) }
    }
    case 'MONTHLY':
      return { first: i => dayNumber({ ...month(i), d: 1 }), period: i => {
        const { y, m } = month(i)
        if (byMonth && !byMonth.includes(m)) return []
        const days = monthDays(y, m)
        return days === null ? null : unique(days).map(d => dayNumber({ y, m, d }))
      } }
    case 'YEARLY':
      return { first: i => dayNumber({ y: start.y + i * interval, m: 1, d: 1 }), period: i => {
        const y = start.y + i * interval, out = []
        for (const m of byMonth ?? [start.m]) {
          const days = byDay || byMonthDay ? monthDays(y, m) : [start.d].filter(d => d <= daysInMonth(y, m))
          if (days === null) return null
          out.push(...days.map(d => dayNumber({ y, m, d })))
        }
        return unique(out)
      } }
    default:
      return null
  }
}

const textOf = (event, name) => event.properties[name]?.[0] && unescapeText(event.properties[name][0].value)
function person(property) {
  if (!property) return undefined
  const email = property.value.replace(/^mailto:/i, '').trim()
  return { name: property.params.CN || undefined, email: email || undefined, ...(property.params.PARTSTAT ? { status: property.params.PARTSTAT.toLowerCase() } : {}) }
}

/** The occurrences of the calendar's events that overlap [fromMs, toMs), as rows, sorted by start. */
export function expandEvents(calendar, { fromMs, toMs, timezone }) {
  const calendarZone = calendar.timezone ?? timezone
  const occurrences = []
  const overrides = new Map()
  const events = calendar.events.map(event => ({ event, start: timeValue(event.properties.DTSTART?.[0], calendarZone), recurrenceId: timeValue(event.properties['RECURRENCE-ID']?.[0], calendarZone) }))
    .filter(item => item.start)
  const instant = value => value.date ? zonedToUtc(value.parts, timezone) : zonedToUtc(value.parts, value.zone)
  for (const item of events) if (item.recurrenceId) {
    const uid = textOf(item.event, 'UID') ?? ''
    if (!overrides.has(uid)) overrides.set(uid, new Set())
    overrides.get(uid).add(instant(item.recurrenceId))
  }
  for (const { event, start, recurrenceId } of events) {
    const uid = textOf(event, 'UID') ?? ''
    const end = timeValue(event.properties.DTEND?.[0], calendarZone)
    const length = duration(event.properties.DURATION?.[0]?.value)
    // The length of each occurrence, in days for an all-day event and in milliseconds otherwise.
    const span = start.date
      ? { days: end?.date ? Math.max(dayNumber(end.parts) - dayNumber(start.parts), 1) : Math.max(length?.days ?? 1, 1) }
      : { ms: end && !end.date ? Math.max(instant(end) - instant(start), 0) : length ? Math.max(length.days * DAY_MS + length.ms, 0) : 0 }
    const organizer = person(event.properties.ORGANIZER?.[0])
    const attendees = (event.properties.ATTENDEE ?? []).map(person).filter(Boolean)
    const categories = (event.properties.CATEGORIES ?? []).flatMap(p => p.value.split(/(?<!\\),/).map(unescapeText).map(s => s.trim())).filter(Boolean)
    const description = textOf(event, 'DESCRIPTION')
    const base = {
      uid: uid || undefined, summary: textOf(event, 'SUMMARY'), location: textOf(event, 'LOCATION'),
      description: description && description.length > DESCRIPTION_MAX ? `${description.slice(0, DESCRIPTION_MAX)}…` : description,
      status: textOf(event, 'STATUS')?.toLowerCase(), url: textOf(event, 'URL'), organizer, ...(attendees.length ? { attendees } : {}),
      ...(categories.length ? { categories } : {}),
    }
    // One occurrence on a given date: an all-day one covers whole days in the display zone, a timed one keeps the
    // event's wall-clock time in its own zone (so a 09:00 meeting stays at 09:00 across a DST change).
    const occurrence = parts => {
      const startMs = start.date ? zonedToUtc(parts, timezone) : zonedToUtc({ ...parts, h: start.parts.h, mi: start.parts.mi, s: start.parts.s }, start.zone)
      const endDay = start.date && fromDayNumber(dayNumber(parts) + span.days)
      return { startMs, endMs: start.date ? zonedToUtc(endDay, timezone) : startMs + span.ms,
        start: start.date ? dateText(parts) : formatInZone(startMs, timezone), end: start.date ? dateText(endDay) : formatInZone(startMs + span.ms, timezone) }
    }
    const row = (item, extra) => Object.fromEntries(Object.entries({ ...base, start: item.start, end: item.end, allDay: start.date === true, ...extra }).filter(([, value]) => value !== undefined))
    const push = (item, extra = {}) => {
      const { startMs, endMs } = item
      if (startMs < toMs && (endMs > fromMs || (endMs === startMs && startMs >= fromMs))) occurrences.push({ startMs, row: row(item, extra) })
    }
    const ruleText = event.properties.RRULE?.[0]?.value
    if (!ruleText || recurrenceId) {
      push(occurrence(start.parts), recurrenceId ? { recurrence: { occurrenceOf: uid || undefined } } : {})
      continue
    }
    const rule = parseRule(ruleText), days = ruleDays(rule, start.parts)
    const count = rule.COUNT === undefined ? Infinity : Number(rule.COUNT)
    const until = rule.UNTIL && timeValue({ value: rule.UNTIL, params: {} }, start.zone ?? timezone)
    if (!days || !(count >= 1) || (rule.UNTIL && !until)) {
      // Not a rule this reader expands: the series once, as written, so nothing is invented.
      const first = occurrence(start.parts)
      const seriesEnd = until ? instant(until) + (until.date ? DAY_MS : 0) : Infinity
      if (first.startMs < toMs && seriesEnd >= fromMs) occurrences.push({ startMs: first.startMs, row: row(first, { recurrence: { rule: ruleText, expanded: false } }) })
      continue
    }
    const excluded = new Set((event.properties.EXDATE ?? []).flatMap(p => p.value.split(',').map(value => timeValue({ value, params: p.params }, calendarZone))).filter(Boolean)
      .map(value => value.date ? dayNumber(value.parts) : instant(value)))
    const replaced = overrides.get(uid) ?? new Set()
    const startDay = dayNumber(start.parts), firstStart = occurrence(start.parts).startMs
    let produced = 0
    for (let i = 0; i < MAX_PERIODS && produced < count; i++) {
      // Periods are in order: once one begins (with two days to spare for zone offsets) after the window, stop.
      if ((days.first(i) - 2) * DAY_MS > toMs) break
      const list = days.period(i)
      if (list === null) break
      let past = false
      for (const n of list) {
        if (n < startDay) continue
        const item = occurrence(fromDayNumber(n))
        if (item.startMs < firstStart) continue
        if (until && (until.date ? n > dayNumber(until.parts) : item.startMs > instant(until))) { past = true; break }
        produced += 1
        if (produced > count || item.startMs >= toMs) { past = true; break }
        if (excluded.has(start.date ? n : item.startMs) || replaced.has(item.startMs)) continue
        push(item, { recurrence: { rule: ruleText, expanded: true } })
      }
      if (past) break
    }
  }
  return occurrences.sort((a, b) => a.startMs - b.startMs || String(a.row.summary ?? '').localeCompare(String(b.row.summary ?? ''))).map(item => item.row)
}

const inside = new BlockList()
for (const [base, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) inside.addSubnet(base, bits, 'ipv4')
for (const [base, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) inside.addSubnet(base, bits, 'ipv6')
export function privateAddress(address) {
  const family = isIP(address)
  return !family || inside.check(address, family === 4 ? 'ipv4' : 'ipv6')
}

const allowPrivate = env => ['1', 'true', 'yes'].includes(String(env?.POTLUCK_ICS_ALLOW_PRIVATE ?? '').toLowerCase())

const calendarDecoders = new Map([
  ['gzip', createGunzip], ['x-gzip', createGunzip], ['deflate', createInflate], ['br', createBrotliDecompress],
])

/** Fetches a calendar feed: http(s) or webcal, at most `maxBytes`, following at most three redirects. */
export async function fetchCalendar(address, { headers = {}, signal, env = {}, lookup = dnsLookup, maxBytes = 5 * 1024 * 1024 } = {}) {
  let url
  try { url = new URL(String(address).trim().replace(/^webcals?:/i, 'https:')) } catch { throw appError('PLUGIN_CALENDAR_ADDRESS_INVALID', 422) }
  const hasManifestHeaders = Object.keys(headers).length > 0
  let manifestHeaders = headers
  for (let hop = 0; ; hop++) {
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw appError('PLUGIN_CALENDAR_ADDRESS_INVALID', 422, null, { key: 'plugins.calendar.protocol' })
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const guarded = !allowPrivate(env)
    if (guarded && (/(^|\.)localhost\.?$/i.test(host) || (isIP(host) && privateAddress(host)))) throw appError('PLUGIN_CALENDAR_PRIVATE', 422)
    // As in the callback transport, the socket connects to an address returned by this guarded lookup.
    const response = await new Promise((resolve, reject) => {
      const transport = url.protocol === 'https:' ? https : http
      transport.get(url, { headers: { Accept: 'text/calendar, text/plain;q=0.8, */*;q=0.1', 'Accept-Encoding': 'gzip, deflate, br', ...manifestHeaders }, signal, agent: false,
        lookup: (name, options, done) => lookup(name, { ...options, all: true }, (err, answers) => {
          if (err || !answers?.length) return done(appError('PLUGIN_CALENDAR_UNRESOLVED', 502))
          if (guarded && answers.some(({ address }) => privateAddress(address))) return done(appError('PLUGIN_CALENDAR_PRIVATE', 422))
          return options.all ? done(null, answers) : done(null, answers[0].address, answers[0].family)
        }),
      }, resolve).on('error', reject)
    })
    const status = response.statusCode
    if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
      response.destroy()
      if (hop >= 3) throw appError('PLUGIN_CALENDAR_REDIRECTS', 502)
      const previous = url
      try { url = new URL(response.headers.location, previous) } catch { throw appError('PLUGIN_CALENDAR_REDIRECT_INVALID', 502) }
      if (hasManifestHeaders && previous.protocol === 'https:' && url.protocol === 'http:') {
        throw appError('PLUGIN_CALENDAR_INSECURE_REDIRECT', 422)
      }
      if (url.origin !== previous.origin) manifestHeaders = {}
      continue
    }
    if (status < 200 || status > 299) {
      response.destroy()
      throw Object.assign(new Error('上游请求失败'), { upstreamStatus: status, upstreamReason: '' })
    }
    const tooLarge = () => appError('PLUGIN_CALENDAR_TOO_LARGE', 502, { max: Math.round(maxBytes / 1024 / 1024) })
    if (Number(response.headers['content-length']) > maxBytes) { response.destroy(); throw tooLarge() }
    const encoding = (response.headers['content-encoding'] ?? 'identity').trim().toLowerCase()
    const decoder = calendarDecoders.get(encoding)
    if (!decoder && encoding !== 'identity') {
      response.destroy()
      throw appError('PLUGIN_CALENDAR_INVALID', 502)
    }
    async function* limited(stream) {
      let size = 0
      for await (const chunk of stream) {
        size += chunk.length
        if (size > maxBytes) throw tooLarge()
        yield chunk
      }
    }
    const decompress = decoder?.()
    const chunks = []
    try {
      await pipeline(response, limited, ...(decompress ? [decompress, limited] : []), async stream => {
        for await (const chunk of stream) chunks.push(chunk)
      })
    } catch (error) {
      if (decompress?.errored === error && !error.statusCode && !signal?.aborted) throw appError('PLUGIN_CALENDAR_INVALID', 502)
      throw error
    }
    return Buffer.concat(chunks).toString('utf8')
  }
}

const DATE_INPUT = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:\d{2})?)?$/
/** A from/to argument: a date (midnight) or a date-time, read in `timezone` unless it carries an offset. */
export function parseBoundary(text, timezone, name) {
  const match = DATE_INPUT.exec(String(text).trim())
  if (!match) throw appError('PLUGIN_CALENDAR_DATE_INVALID', 400, { name })
  const [, y, m, d, h = '0', mi = '0', s = '0', offset] = match
  const parts = { y: +y, m: +m, d: +d, h: +h, mi: +mi, s: +s }
  if (parts.m < 1 || parts.m > 12 || parts.d < 1 || parts.d > daysInMonth(parts.y, parts.m) || parts.h > 23 || parts.mi > 59 || parts.s > 59) throw appError('PLUGIN_CALENDAR_DATE_INVALID', 400, { name }, { key: 'plugins.calendar.notADate' })
  if (!offset) return zonedToUtc(parts, timezone)
  const wall = Date.UTC(parts.y, parts.m - 1, parts.d, parts.h, parts.mi, parts.s)
  if (offset === 'Z') return wall
  const sign = offset[0] === '-' ? -1 : 1, [oh, om] = offset.slice(1).split(':').map(Number)
  return wall - sign * (oh * 60 + om) * 60000
}

/**
 * The window one call asks about, checked before the feed is fetched: from (default now) to (default a week later),
 * at most 366 days, read in the request's display time zone (default UTC).
 */
export function calendarWindow(request = {}, now = Date.now()) {
  const timezone = request.timezone === undefined || request.timezone === '' ? 'UTC' : zoneName(request.timezone)
  if (!timezone) throw appError('PLUGIN_CALENDAR_TIMEZONE_INVALID', 422, { timezone: String(request.timezone).slice(0, 60) })
  const fromMs = request.from === undefined ? now : parseBoundary(request.from, timezone, 'from')
  const toMs = request.to === undefined ? fromMs + 7 * DAY_MS : parseBoundary(request.to, timezone, 'to')
  if (toMs <= fromMs) throw appError('PLUGIN_CALENDAR_RANGE_INVALID', 400)
  if (toMs - fromMs > 366 * DAY_MS) throw appError('PLUGIN_CALENDAR_RANGE_INVALID', 400, null, { key: 'plugins.calendar.rangeTooLong' })
  return { timezone, fromMs, toMs }
}

/**
 * One `list_events` call: the feed's text and the request as the manifest's `request` rendered it
 * ({ from, to, query, limit, timezone }). Returns { calendar, timezone, from, to, total, events }.
 */
export function queryCalendar(text, request = {}, window = calendarWindow(request)) {
  const { timezone, fromMs, toMs } = window
  const calendar = parseIcs(text)
  let events = expandEvents(calendar, { fromMs, toMs, timezone })
  const query = typeof request.query === 'string' ? request.query.trim().toLowerCase() : ''
  if (query) events = events.filter(row => [row.summary, row.description, row.location].some(value => typeof value === 'string' && value.toLowerCase().includes(query)))
  const limit = Number.isSafeInteger(request.limit) && request.limit > 0 ? request.limit : 20
  return { calendar: calendar.name, timezone, from: formatInZone(fromMs, timezone), to: formatInZone(toMs, timezone), total: events.length, events: events.slice(0, limit) }
}
