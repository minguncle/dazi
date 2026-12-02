// @vitest-environment node
import http from 'node:http'
import https from 'node:https'
import { gzipSync, deflateSync, brotliCompressSync } from 'node:zlib'
import { expect, test, vi } from 'vitest'
import express from 'express'
import { calendarWindow, fetchCalendar, formatInZone, parseIcs, privateAddress, queryCalendar, zoneName, zonedToUtc } from '../server/plugin-ics.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

const ics = (...events) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', ...events.flat(), 'END:VCALENDAR', ''].join('\r\n')
const event = (...lines) => ['BEGIN:VEVENT', ...lines, 'END:VEVENT']
const list = (text, request) => queryCalendar(text, { limit: 50, ...request })
const starts = result => result.events.map(row => row.start)
// A refusal, to look at what it carries and at its words as someone reading Chinese is told them (docs/i18n.md).
const thrown = fn => { try { fn() } catch (error) { return error } throw new Error('not refused') }
const refusal = promise => promise.then(() => { throw new Error('not refused') }, error => error)
const zh = error => errorMessage(error, 'zh-CN')

async function listen(t, app) {
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  return `http://127.0.0.1:${server.address().port}`
}

test('reads folded lines, escaped text, quoted parameters and calendar fields; nested components are not the event', () => {
  const text = ics('X-WR-CALNAME:Team\\, Ops', event(
    'UID:one@example.org', 'SUMMARY:Design review\\; round 2', 'DTSTART:20261201T020000Z', 'DTEND:20261201T030000Z',
    'DESCRIPTION:First line\\nsecond line with a long text that is folded', '  across two lines', 'LOCATION:Room "A"',
    'ORGANIZER;CN="Wang, Fang";ROLE=CHAIR:mailto:fang@example.org', 'ATTENDEE;CN=Li Lei;PARTSTAT=ACCEPTED:mailto:lei@example.org',
    'CATEGORIES:review,design', 'STATUS:CONFIRMED', 'URL:https://meet.example.org/abc',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Reminder text', 'TRIGGER:-PT15M', 'END:VALARM'))
  expect(parseIcs(text)).toMatchObject({ name: 'Team, Ops', events: [expect.any(Object)] })
  expect(list(text, { from: '2026-12-01', to: '2026-12-02', timezone: 'Asia/Shanghai' }).events).toEqual([{
    uid: 'one@example.org', summary: 'Design review; round 2', location: 'Room "A"',
    description: 'First line\nsecond line with a long text that is folded across two lines', status: 'confirmed', url: 'https://meet.example.org/abc',
    organizer: { name: 'Wang, Fang', email: 'fang@example.org' }, attendees: [{ name: 'Li Lei', email: 'lei@example.org', status: 'accepted' }],
    categories: ['review', 'design'], start: '2026-12-01T10:00:00+08:00', end: '2026-12-01T11:00:00+08:00', allDay: false,
  }])
  const notCalendar = thrown(() => parseIcs('<html>not a calendar</html>'))
  expect(notCalendar).toMatchObject({ statusCode: 502, code: 'PLUGIN_CALENDAR_INVALID' })
  expect(zh(notCalendar)).toBe('订阅地址返回的不是 ICS 日历')
  expect(errorMessage(notCalendar, 'en')).toBe("The subscription address didn't return an ICS calendar.")
})

test('times in UTC, with an IANA or Windows TZID, floating, and all-day dates are placed correctly', () => {
  const text = ics('X-WR-TIMEZONE:Asia/Tokyo',
    event('UID:utc', 'SUMMARY:utc', 'DTSTART:20261201T000000Z', 'DURATION:PT30M'),
    event('UID:iana', 'SUMMARY:iana', 'DTSTART;TZID=America/New_York:20261201T090000', 'DTEND;TZID=America/New_York:20261201T100000'),
    event('UID:windows', 'SUMMARY:windows', 'DTSTART;TZID="China Standard Time":20261201T090000', 'DURATION:PT1H'),
    // No zone, or one this reader does not know: the calendar's own zone (X-WR-TIMEZONE).
    event('UID:floating', 'SUMMARY:floating', 'DTSTART:20261201T090000'),
    event('UID:unknown', 'SUMMARY:unknown', 'DTSTART;TZID=Mars/Olympus:20261201T100000'),
    event('UID:allday', 'SUMMARY:allday', 'DTSTART;VALUE=DATE:20261201', 'DTEND;VALUE=DATE:20261203'))
  const rows = Object.fromEntries(list(text, { from: '2026-11-30', to: '2026-12-03', timezone: 'UTC' }).events.map(row => [row.uid, [row.start, row.end, row.allDay]]))
  expect(rows).toEqual({
    utc: ['2026-12-01T00:00:00+00:00', '2026-12-01T00:30:00+00:00', false],
    iana: ['2026-12-01T14:00:00+00:00', '2026-12-01T15:00:00+00:00', false],
    windows: ['2026-12-01T01:00:00+00:00', '2026-12-01T02:00:00+00:00', false],
    floating: ['2026-12-01T00:00:00+00:00', '2026-12-01T00:00:00+00:00', false],
    unknown: ['2026-12-01T01:00:00+00:00', '2026-12-01T01:00:00+00:00', false],
    // End is exclusive: the 1st and the 2nd.
    allday: ['2026-12-01', '2026-12-03', true],
  })
  expect(zoneName('W. Europe Standard Time')).toBe('Europe/Berlin')
  expect(zoneName('Nowhere/Land')).toBeUndefined()
})

test('wall-clock conversion follows RFC 5545 at DST changes', () => {
  const at = (parts, zone) => formatInZone(zonedToUtc(parts, zone), zone)
  // Skipped: read with the offset before the change. Repeated: the first of the two.
  expect(at({ y: 2026, m: 3, d: 8, h: 2, mi: 30 }, 'America/New_York')).toBe('2026-03-08T03:30:00-04:00')
  expect(at({ y: 2026, m: 11, d: 1, h: 1, mi: 30 }, 'America/New_York')).toBe('2026-11-01T01:30:00-04:00')
  expect(at({ y: 2026, m: 3, d: 29, h: 2, mi: 30 }, 'Europe/Berlin')).toBe('2026-03-29T03:30:00+02:00')
  expect(at({ y: 2026, m: 10, d: 25, h: 2, mi: 30 }, 'Europe/Berlin')).toBe('2026-10-25T02:30:00+02:00')
  expect(at({ y: 2026, m: 6, d: 1, h: 9 }, 'Asia/Kolkata')).toBe('2026-06-01T09:00:00+05:30')
})

test('recurring events expand: weekly by day with COUNT and EXDATE, kept at local time across DST', () => {
  const text = ics(event('UID:standup', 'SUMMARY:Standup', 'DTSTART;TZID=America/New_York:20261026T090000', 'DTEND;TZID=America/New_York:20261026T091500',
    'RRULE:FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6', 'EXDATE;TZID=America/New_York:20261102T090000'))
  const result = list(text, { from: '2026-10-01', to: '2026-12-31', timezone: 'America/New_York' })
  // Six occurrences counted from DTSTART; the excluded one still counts.
  expect(starts(result)).toEqual(['2026-10-26T09:00:00-04:00', '2026-10-29T09:00:00-04:00', '2026-11-05T09:00:00-05:00', '2026-11-09T09:00:00-05:00', '2026-11-12T09:00:00-05:00'])
  expect(result.events[0]).toMatchObject({ end: '2026-10-26T09:15:00-04:00', recurrence: { rule: 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6', expanded: true } })
})

test('daily with INTERVAL and UNTIL, monthly by weekday or by day, yearly, and moved occurrences', () => {
  const text = ics(
    event('UID:daily', 'SUMMARY:daily', 'DTSTART:20261201T080000Z', 'RRULE:FREQ=DAILY;INTERVAL=2;UNTIL=20261207T080000Z'),
    event('UID:lastfri', 'SUMMARY:lastfri', 'DTSTART:20260130T080000Z', 'RRULE:FREQ=MONTHLY;BYDAY=-1FR'),
    event('UID:secondtue', 'SUMMARY:secondtue', 'DTSTART:20260113T080000Z', 'RRULE:FREQ=MONTHLY;BYDAY=2TU;COUNT=12'),
    // The 31st exists only in some months; those without it are skipped, not moved.
    event('UID:day31', 'SUMMARY:day31', 'DTSTART:20261031T080000Z', 'RRULE:FREQ=MONTHLY;BYMONTHDAY=31'),
    event('UID:birthday', 'SUMMARY:birthday', 'DTSTART;VALUE=DATE:20201215', 'RRULE:FREQ=YEARLY'),
    // The occurrence of the 5th was moved to the 6th: the original is gone, the moved one is listed.
    event('UID:moved', 'SUMMARY:moved', 'DTSTART:20261201T100000Z', 'RRULE:FREQ=DAILY;COUNT=10'),
    event('UID:moved', 'SUMMARY:moved (new time)', 'RECURRENCE-ID:20261205T100000Z', 'DTSTART:20261206T150000Z'))
  const result = list(text, { from: '2026-12-01', to: '2027-02-01', timezone: 'UTC' })
  const byUid = uid => result.events.filter(row => row.uid === uid).map(row => row.start)
  expect(byUid('daily')).toEqual(['2026-12-01T08:00:00+00:00', '2026-12-03T08:00:00+00:00', '2026-12-05T08:00:00+00:00', '2026-12-07T08:00:00+00:00'])
  expect(byUid('lastfri')).toEqual(['2026-12-25T08:00:00+00:00', '2027-01-29T08:00:00+00:00'])
  expect(byUid('secondtue')).toEqual(['2026-12-08T08:00:00+00:00'])
  expect(byUid('day31')).toEqual(['2026-12-31T08:00:00+00:00', '2027-01-31T08:00:00+00:00'])
  expect(result.events.find(row => row.uid === 'birthday')).toMatchObject({ start: '2026-12-15', end: '2026-12-16', allDay: true })
  expect(result.events.filter(row => row.uid === 'moved').map(row => [row.summary, row.start])).toEqual([
    ...['01', '02', '03', '04'].map(d => ['moved', `2026-12-${d}T10:00:00+00:00`]), ['moved (new time)', '2026-12-06T15:00:00+00:00'],
    ...['06', '07', '08', '09', '10'].map(d => ['moved', `2026-12-${d}T10:00:00+00:00`]),
  ].sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0])))
  expect(result.events.find(row => row.summary === 'moved (new time)').recurrence).toEqual({ occurrenceOf: 'moved' })
})

test('a rule this reader does not expand is listed once, as written, and only while the series may still run', () => {
  const text = ics(
    event('UID:setpos', 'SUMMARY:setpos', 'DTSTART:20261102T080000Z', 'RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1'),
    event('UID:ended', 'SUMMARY:ended', 'DTSTART:20250102T080000Z', 'RRULE:FREQ=HOURLY;UNTIL=20250103T000000Z'))
  expect(list(text, { from: '2026-12-01', to: '2026-12-31', timezone: 'UTC' }).events).toEqual([expect.objectContaining({
    uid: 'setpos', start: '2026-11-02T08:00:00+00:00', recurrence: { rule: 'FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1', expanded: false } })])
})

test('the window keeps events that overlap it; query filters; limit keeps the first and total counts them all', () => {
  const text = ics(
    event('UID:long', 'SUMMARY:Offsite', 'DTSTART:20261130T090000Z', 'DTEND:20261202T090000Z', 'LOCATION:Lake house'),
    event('UID:before', 'SUMMARY:Before', 'DTSTART:20261130T090000Z', 'DTEND:20261130T100000Z'),
    event('UID:edge', 'SUMMARY:Ends at the start', 'DTSTART:20261130T230000Z', 'DTEND:20261201T000000Z'),
    ...Array.from({ length: 30 }, (_x, i) => event(`UID:m${i}`, `SUMMARY:Meeting ${i}`, `DTSTART:202612${String(1 + (i % 28)).padStart(2, '0')}T0${i % 10}0000Z`)))
  const all = list(text, { from: '2026-12-01', to: '2027-01-01', timezone: 'UTC' })
  expect(all.events[0]).toMatchObject({ uid: 'long', start: '2026-11-30T09:00:00+00:00' })
  expect(all.events.map(row => row.uid)).not.toContain('before')
  expect(all.events.map(row => row.uid)).not.toContain('edge')
  expect(all.total).toBe(31)
  const limited = queryCalendar(text, { from: '2026-12-01', to: '2027-01-01', timezone: 'UTC', limit: 5 })
  expect(limited).toMatchObject({ total: 31, timezone: 'UTC', from: '2026-12-01T00:00:00+00:00', to: '2027-01-01T00:00:00+00:00' })
  expect(limited.events).toHaveLength(5)
  expect(starts(limited)).toEqual([...starts(limited)].sort())
  expect(list(text, { from: '2026-12-01', to: '2027-01-01', timezone: 'UTC', query: 'LAKE' }).events.map(row => row.uid)).toEqual(['long'])
  // Long descriptions are cut, not dropped.
  const long = list(ics(event('UID:d', 'DTSTART:20261201T000000Z', `DESCRIPTION:${'x'.repeat(5000)}`)), { from: '2026-12-01', to: '2026-12-02' })
  expect(long.events[0].description).toHaveLength(2001)
})

test('the window is checked: dates, order, one year at most, and a real time zone; defaults to the next 7 days', () => {
  const now = Date.UTC(2026, 11, 1, 12)
  expect(calendarWindow({}, now)).toEqual({ timezone: 'UTC', fromMs: now, toMs: now + 7 * 86400000 })
  expect(calendarWindow({ from: '2026-12-01T09:00', timezone: 'Asia/Shanghai' }, now).fromMs).toBe(Date.UTC(2026, 11, 1, 1))
  expect(calendarWindow({ from: '2026-12-01T09:00+09:00', timezone: 'Asia/Shanghai' }, now).fromMs).toBe(Date.UTC(2026, 11, 1, 0))
  for (const [request, status] of [[{ from: 'tomorrow' }, 400], [{ from: '2026-02-30' }, 400], [{ from: '2026-12-02', to: '2026-12-01' }, 400],
    [{ from: '2026-01-01', to: '2027-01-03' }, 400], [{ timezone: 'Not/AZone' }, 422]]) {
    expect(() => calendarWindow(request, now)).toThrow(expect.objectContaining({ statusCode: status }))
  }
})

test('feeds are fetched over http(s) or webcal, size-capped, redirects followed, private addresses refused unless allowed', async t => {
  const app = express(), body = ics(event('UID:x', 'DTSTART:20261201T000000Z'))
  app.get('/cal.ics', (_req, res) => res.type('text/calendar').send(body))
  app.get('/moved.ics', (_req, res) => res.redirect(302, '/cal.ics'))
  app.get('/loop.ics', (_req, res) => res.redirect(302, '/loop.ics'))
  app.get('/big.ics', (_req, res) => res.type('text/calendar').send('BEGIN:VCALENDAR\r\n' + 'X'.repeat(4096)))
  app.get('/missing.ics', (_req, res) => res.status(404).send('<html>no</html>'))
  const base = await listen(t, app), allow = { env: { POTLUCK_ICS_ALLOW_PRIVATE: '1' } }
  expect(await fetchCalendar(`${base}/cal.ics`, allow)).toBe(body)
  expect(await fetchCalendar(`${base}/moved.ics`, allow)).toBe(body)
  const loop = await refusal(fetchCalendar(`${base}/loop.ics`, allow))
  expect(loop).toMatchObject({ statusCode: 502, code: 'PLUGIN_CALENDAR_REDIRECTS' })
  expect(zh(loop)).toBe('日历订阅地址跳转次数过多')
  const big = await refusal(fetchCalendar(`${base}/big.ics`, { ...allow, maxBytes: 1024 }))
  expect(big).toMatchObject({ statusCode: 502, code: 'PLUGIN_CALENDAR_TOO_LARGE' })
  expect(zh(big)).toContain('日历文件超过')
  await expect(fetchCalendar(`${base}/missing.ics`, allow)).rejects.toMatchObject({ upstreamStatus: 404 })
  // This server's own network is off limits by default: loopback, private ranges, and names for them.
  for (const address of [`${base}/cal.ics`, 'http://localhost:1/x.ics', 'webcal://10.0.0.8/x.ics', 'http://[::1]:1/x.ics']) {
    const refused = await refusal(fetchCalendar(address))
    expect(refused).toMatchObject({ statusCode: 422, code: 'PLUGIN_CALENDAR_PRIVATE' })
    expect(zh(refused)).toBe('日历订阅地址不能指向本机或内网')
  }
  for (const address of ['ftp://example.org/x.ics', 'not a url', 'https://user:pass@example.org/x.ics']) {
    await expect(fetchCalendar(address)).rejects.toMatchObject({ statusCode: 422 })
  }
  expect(['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.1.1', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1'].filter(a => !privateAddress(a))).toEqual([])
  expect(['8.8.8.8', '1.1.1.1', '172.32.0.1', '2001:4860::8888'].filter(privateAddress)).toEqual([])
})

test('calendar redirects retain manifest headers only within the original origin', async t => {
  const requests = []
  const feed = ics()
  const original = express(), other = express()
  for (const app of [original, other]) app.use((req, _res, next) => {
    requests.push({ path: req.path, key: req.get('X-Calendar-Key'), authorization: req.get('Authorization'), accept: req.get('Accept') })
    next()
  })
  const first = await listen(t, original), second = await listen(t, other)
  original.get('/start', (_req, res) => res.redirect('/same'))
  original.get('/same', (_req, res) => res.redirect(second + '/other'))
  other.get('/other', (_req, res) => res.redirect(first + '/end'))
  original.get('/end', (_req, res) => res.send(feed))
  const options = { env: { POTLUCK_ICS_ALLOW_PRIVATE: '1' }, headers: { 'X-Calendar-Key': 'test-key', Authorization: 'test-auth', Accept: 'text/plain' } }
  expect(await fetchCalendar(first + '/start', options)).toBe(feed)
  expect(requests.map(r => [r.path, r.key, r.authorization])).toEqual([
    ['/start','test-key','test-auth'], ['/same','test-key','test-auth'], ['/other',undefined,undefined], ['/end',undefined,undefined],
  ])
  expect(requests[2].accept).toContain('text/calendar')
})

test('a calendar with manifest headers refuses an HTTPS downgrade before the next connection', async t => {
  const app = express(), base = await listen(t, app)
  let hits = 0
  app.get('/start', (_req, res) => res.redirect(base + '/end'))
  app.get('/end', (_req, res) => { hits++; res.send(ics()) })
  // Serve the first HTTPS response via the local fixture, keeping the requested origin for redirect policy.
  const stub = vi.spyOn(https, 'get').mockImplementation((url, options, cb) => http.get(base + url.pathname, options, cb))
  try {
    const url = base.replace('http:', 'https:') + '/start', env = { POTLUCK_ICS_ALLOW_PRIVATE: '1' }
    await expect(fetchCalendar(url, { env, headers: { 'X-Calendar-Key': 'test-key' } })).rejects.toMatchObject({ code: 'PLUGIN_CALENDAR_INSECURE_REDIRECT' })
    expect(hits).toBe(0)
    expect(await fetchCalendar(url, { env })).toBe(ics())
    expect(hits).toBe(1)
  } finally { stub.mockRestore() }
})

test('reads compressed calendars and bounds both wire and decoded bytes', async t => {
  const body = ics(event('UID:x', 'DTSTART:20261201T000000Z')), app = express()
  const env = { POTLUCK_ICS_ALLOW_PRIVATE: '1' }, base = await listen(t, app)
  const feeds = new Map([['gzip',gzipSync(body)], ['x-gzip',gzipSync(body)], ['deflate',deflateSync(body)], ['br',brotliCompressSync(body)], ['identity',Buffer.from(body)]])
  feeds.set('oversized', gzipSync('a'.repeat(16384)))
  feeds.set('wire-limit', gzipSync('x'))
  feeds.set('truncated', gzipSync(body).subarray(0, 12))
  feeds.set('unknown', Buffer.from(body))
  app.get('/:format', (req, res) => {
    const format = req.params.format
    if (req.get('Accept-Encoding') !== 'gzip, deflate, br') return res.sendStatus(406)
    res.set('Content-Encoding', ['oversized','wire-limit','truncated'].includes(format) ? 'gzip' : format)
    res.write(feeds.get(format)); res.end() // Chunked transfer exercises the wire limit without Content-Length.
  })
  for (const format of ['gzip','x-gzip','deflate','br','identity']) {
    expect(parseIcs(await fetchCalendar(base + '/' + format, { env })).events).toHaveLength(1)
  }
  await expect(fetchCalendar(base + '/oversized', { env, maxBytes: 128 })).rejects.toMatchObject({ code: 'PLUGIN_CALENDAR_TOO_LARGE' })
  // Only the compressed representation exceeds this limit.
  await expect(fetchCalendar(base + '/wire-limit', { env, maxBytes: 2 })).rejects.toMatchObject({ code: 'PLUGIN_CALENDAR_TOO_LARGE' })
  await expect(fetchCalendar(base + '/truncated', { env })).rejects.toMatchObject({ code: 'PLUGIN_CALENDAR_INVALID' })
  await expect(fetchCalendar(base + '/unknown', { env })).rejects.toMatchObject({ code: 'PLUGIN_CALENDAR_INVALID' })
})

test('each connection uses the checked DNS answer, including a redirect to the same hostname', async t => {
  const hits = [], lookups = []
  const app = express().use((req, res) => {
    hits.push(req.path)
    res.redirect(req.path === '/literal' ? 'http://[::ffff:7f00:1]/denied' : '/denied')
  })
  const base = await listen(t, app)
  const original = http.get
  // Route the simulated public IP to the local upstream only after the connection's lookup accepts it.
  const stub = vi.spyOn(http, 'get').mockImplementation((url, options, receive) => {
    return original(url, { ...options, lookup: (host, opts, done) => options.lookup(host, opts, (err, accepted) => {
      if (err) return done(err)
      expect(opts.all ? accepted[0].address : accepted).toBe('8.8.8.8')
      return opts.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4)
    }) }, receive)
  })
  try {
    for (const path of ['/rebind', '/literal']) {
      const lookup = (host, _opts, done) => {
        lookups.push(host)
        done(null, [{ address: lookups.length === 1 ? '8.8.8.8' : '127.0.0.1', family: 4 }])
      }
      lookups.length = 0
      await expect(fetchCalendar(base.replace('127.0.0.1', 'feed.test') + path, { lookup })).rejects.toMatchObject({ code: 'PLUGIN_CALENDAR_PRIVATE' })
      expect(lookups).toEqual(path === '/rebind' ? ['feed.test', 'feed.test'] : ['feed.test'])
    }
    expect(hits).toEqual(['/rebind', '/literal'])
  } finally { stub.mockRestore() }
  for (const host of ['::ffff:127.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:FFFF:7F00:0001']) {
    expect(privateAddress(host)).toBe(true)
    await expect(fetchCalendar('http://[' + host + ']/')).rejects.toMatchObject({ code: 'PLUGIN_CALENDAR_PRIVATE' })
  }
})
