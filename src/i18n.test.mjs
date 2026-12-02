// @vitest-environment node
// The language framework itself (docs/i18n.md): which language a request is in, the dictionaries, errors with a
// stable code, and the runtime the pages share with the server (t, fmt, the marked nodes).
import { describe, expect, test } from 'vitest'
import { JSDOM } from 'jsdom'
import {
  DEFAULT_LOCALE, LANG_COOKIE, adoptUserLocale, appError, browserLocale, cliLocale, errorBody, errorKey, langCookie,
  localeOf, localizeTemplate, negotiateLocale, normalizeLocale, pageData, pageMessages, parseAcceptLanguage, renderMarks,
  requestLocale, t,
} from '../server/i18n/index.mjs'
import { createPotluckI18n, potluckTranslate } from '../server/i18n/runtime.mjs'
import { renderHomePage } from '../server/home-page.mjs'

// A request as express gives it to the routes, with only what the language is decided by.
const request = (headers = {}) => ({ headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) })

describe('the language of a request', () => {
  test('a language tag as Potluck knows it: any Chinese is zh-CN, any English is en, nothing else', () => {
    for (const tag of ['zh', 'zh-CN', 'zh-cn', 'zh-Hans', 'zh-Hant-TW', 'zh_TW', ' zh-SG ']) expect(normalizeLocale(tag)).toBe('zh-CN')
    for (const tag of ['en', 'en-US', 'en_GB', 'EN']) expect(normalizeLocale(tag)).toBe('en')
    for (const tag of ['ja', 'fr-FR', '*', '', null, undefined, 'auto', 'zhx', 'eng']) expect(normalizeLocale(tag)).toBeNull()
  })

  test('Accept-Language: the most wanted language Potluck has, nothing for none', () => {
    expect(parseAcceptLanguage('en;q=0.1, zh-CN;q=0.9, ja')).toEqual(['ja', 'zh-CN', 'en'])
    expect(negotiateLocale('zh-TW,zh;q=0.9,en;q=0.8')).toBe('zh-CN')
    expect(negotiateLocale('en-GB,en;q=0.9,zh;q=0.8')).toBe('en')
    expect(negotiateLocale('ja,zh;q=0.5,en;q=0.4')).toBe('zh-CN')
    expect(negotiateLocale('en;q=0.1, zh;q=0.9')).toBe('zh-CN')
    expect(negotiateLocale('zh;q=0, en')).toBe('en')
    for (const header of ['ja', 'fr-FR,de;q=0.9', '*', '', undefined]) expect(negotiateLocale(header)).toBeNull()
  })

  test('what decides it, in order: the caller says so, then the browser\'s own choice, then Accept-Language, then English', () => {
    const all = { 'X-Potluck-Lang': 'zh-CN', Cookie: `a=1; ${LANG_COOKIE}=en`, 'Accept-Language': 'zh-CN' }
    expect(requestLocale(request(all))).toEqual({ locale: 'zh-CN', source: 'header' })
    expect(requestLocale(request({ Cookie: all.Cookie, 'Accept-Language': 'zh-CN' }))).toEqual({ locale: 'en', source: 'cookie' })
    expect(requestLocale(request({ 'Accept-Language': 'zh-CN' }))).toEqual({ locale: 'zh-CN', source: 'browser' })
    // Node's own fetch says `Accept-Language: *`: no language, so English.
    expect(requestLocale(request({ 'Accept-Language': '*' }))).toEqual({ locale: DEFAULT_LOCALE, source: 'default' })
    expect(DEFAULT_LOCALE).toBe('en')
    // A header or cookie with something Potluck does not have is no choice at all.
    expect(requestLocale(request({ 'X-Potluck-Lang': 'ja', Cookie: `${LANG_COOKIE}=fr`, 'Accept-Language': 'en' }))).toEqual({ locale: 'en', source: 'browser' })
  })

  test('once the request is known to be someone\'s, their own choice wins, but not over what the caller says it shows', () => {
    const browser = request({ Cookie: `${LANG_COOKIE}=zh-CN`, 'Accept-Language': 'zh-CN' })
    expect(localeOf(browser)).toBe('zh-CN')
    expect(adoptUserLocale(browser, { id: 'u1', locale: 'en' })).toBe('en')
    expect([browser.locale, browser.localeSource]).toEqual(['en', 'account'])
    // Following the browser (no locale on the account) keeps what the request had.
    const follows = request({ 'Accept-Language': 'zh-CN' })
    expect(adoptUserLocale(follows, { id: 'u2' })).toBe('zh-CN')
    const page = request({ 'X-Potluck-Lang': 'zh-CN' })
    expect(adoptUserLocale(page, { id: 'u1', locale: 'en' })).toBe('zh-CN')
    expect(browserLocale(request({ 'Accept-Language': 'fr, zh;q=0.2' }))).toBe('zh-CN')
    expect(browserLocale(request())).toBe('en')
  })

  test('the command line: POTLUCK_LANG, then the system\'s language, then English', () => {
    expect(cliLocale({ POTLUCK_LANG: 'zh-CN', LANG: 'en_US.UTF-8' })).toBe('zh-CN')
    expect(cliLocale({ POTLUCK_LANG: 'auto', LANG: 'zh_CN.UTF-8' })).toBe('zh-CN')
    expect(cliLocale({ LC_ALL: 'en_GB.UTF-8', LANG: 'zh_CN.UTF-8' })).toBe('en')
  })

  test('the cookie a choice is kept in: a year, only for this site, gone again for "follow the browser"', () => {
    expect(langCookie(request(), 'en')).toBe(`${LANG_COOKIE}=en; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`)
    expect(langCookie(request({ 'X-Forwarded-Proto': 'https' }), 'zh-CN')).toBe(`${LANG_COOKIE}=zh-CN; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax; Secure`)
    expect(langCookie(request(), 'auto')).toBe(`${LANG_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`)
  })
})

describe('the dictionaries', () => {
  test('t() fills named placeholders, picks plural forms, falls back to English, and shows a missing key by its name', () => {
    expect(t('zh-CN', 'home.invite.joined', { project: '春茶' })).toBe('已加入「春茶」')
    expect(t('en', 'home.invite.joined', { project: 'Spring' })).toBe('You\'ve joined “Spring”')
    expect(t('en', 'auth.error.LOGIN_RATE_LIMITED', { count: 1 })).toBe('Too many failed attempts. Try again in 1 minute.')
    expect(t('en', 'auth.error.LOGIN_RATE_LIMITED', { count: 4 })).toBe('Too many failed attempts. Try again in 4 minutes.')
    expect(t('zh-CN', 'auth.error.LOGIN_RATE_LIMITED', { count: 4 })).toBe('失败次数太多，请 4 分钟后再试')
    // Any spelling of a language; a language Potluck does not have reads English.
    expect(t('zh-TW', 'common.lang.label')).toBe('语言')
    expect(t('fr', 'common.lang.label')).toBe('Language')
    expect(t('en', 'no.such.key')).toBe('no.such.key')
    // A placeholder nobody filled stays as written, so the gap is seen.
    expect(t('en', 'home.invite.joined')).toBe('You\'ve joined “{project}”')
    const messages = { 'zh-CN': { 'x.only': '只有英文' }, en: { 'x.only': 'English', 'x.en': 'only in English' } }
    expect(potluckTranslate(messages, 'zh-CN', 'x.en')).toBe('only in English')
  })

  test('a page gets the namespaces it shows, in both languages', () => {
    const home = pageMessages(['common', 'home'])
    expect(Object.keys(home)).toEqual(['zh-CN', 'en'])
    expect(Object.keys(home.en).every(key => key.startsWith('common.') || key.startsWith('home.'))).toBe(true)
    expect(Object.keys(home.en).length).toBe(Object.keys(home['zh-CN']).length)
    expect(home.en).not.toHaveProperty(['auth.error.LOGIN_FAILED'])
    const data = JSON.parse(pageData({ locale: 'zh', setting: 'nonsense', namespaces: ['common'] }))
    expect(data).toMatchObject({ locale: 'zh-CN', setting: 'auto' })
  })
})

describe('errors', () => {
  test('appError carries a stable code, a status and its words; the answer is in the request\'s language with the code', () => {
    const error = appError('LOGIN_FAILED', 401)
    expect(error).toMatchObject({ statusCode: 401, code: 'LOGIN_FAILED', i18nKey: 'auth.error.LOGIN_FAILED', message: 'The login name or password is incorrect.' })
    expect(errorKey('LOGIN_FAILED')).toBe('auth.error.LOGIN_FAILED')
    expect(errorBody(request({ 'Accept-Language': 'zh-CN' }), error)).toEqual({ error: '登录名或密码不对', code: 'LOGIN_FAILED' })
    expect(errorBody(request({ 'Accept-Language': 'en' }), error)).toEqual({ error: 'The login name or password is incorrect.', code: 'LOGIN_FAILED' })
    // With params, in each language.
    const limited = appError('PASSWORD_TOO_SHORT', 400, { min: 8 })
    expect(errorBody(request({ 'X-Potluck-Lang': 'zh-CN' }), limited)).toEqual({ error: '密码至少 8 位', code: 'PASSWORD_TOO_SHORT' })
    expect(errorBody(request(), limited)).toEqual({ error: 'The password must be at least 8 characters long.', code: 'PASSWORD_TOO_SHORT' })
    // Words of their own for one case under a code clients know; other fields go on the error as they are.
    const precise = appError('REQUEST_INVALID', 400, { min: 4 }, { key: 'auth.error.PASSWORD_TOO_SHORT', field: 'password' })
    expect(precise).toMatchObject({ code: 'REQUEST_INVALID', i18nKey: 'auth.error.PASSWORD_TOO_SHORT', field: 'password', message: 'The password must be at least 4 characters long.' })
    expect(precise).not.toHaveProperty('key')
    expect(errorBody(request({ 'Accept-Language': 'zh-CN' }), precise)).toEqual({ error: '密码至少 4 位', code: 'REQUEST_INVALID' })
  })

  test('an error from before keeps its words and its code; an unexpected one says only that the request was not valid', () => {
    const legacy = Object.assign(new Error('旧的中文报错'), { statusCode: 409, code: 'GROUP_CONFLICT' })
    expect(errorBody(request({ 'Accept-Language': 'en' }), legacy)).toEqual({ error: '旧的中文报错', code: 'GROUP_CONFLICT' })
    expect(errorBody(request(), Object.assign(new Error('x'), { statusCode: 400, code: 'PROJECT_ERROR' }))).toEqual({ error: 'x' })
    expect(errorBody(request({ 'Accept-Language': 'zh-CN' }), new TypeError('boom'))).toEqual({ error: '请求无效', code: 'REQUEST_INVALID' })
    expect(errorBody(request(), new TypeError('boom'), { fallback: 'SERVER_ERROR' })).toEqual({ error: 'That didn\'t work. Please try again later.', code: 'SERVER_ERROR' })
    // A code no dictionary has still has its code, and its name for words.
    expect(appError('NOT_A_KNOWN_CODE', 418)).toMatchObject({ code: 'NOT_A_KNOWN_CODE', message: 'NOT_A_KNOWN_CODE', i18nKey: null })
  })
})

describe('the runtime the pages run', () => {
  // A fixed moment, made in this machine's own time zone so the calendar days below are the same everywhere.
  const now = new Date(2026, 10, 28, 15, 0, 0)
  const zh = createPotluckI18n({ locale: 'zh-CN', messages: pageMessages(['common']) })
  const en = createPotluckI18n({ locale: 'en', messages: pageMessages(['common']) })
  const ago = minutes => new Date(now.getTime() - minutes * 60_000)

  test('relative time: just now, minutes, hours, yesterday, days, then the date', () => {
    expect([zh, en].map(i18n => i18n.fmt.ago(ago(0.5), { now }))).toEqual(['刚刚', 'just now'])
    expect([zh, en].map(i18n => i18n.fmt.ago(ago(5), { now }))).toEqual([new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' }).format(-5, 'minute'), '5 minutes ago'])
    expect(en.fmt.ago(ago(1), { now })).toBe('1 minute ago')
    expect(en.fmt.ago(ago(180), { now })).toBe('3 hours ago')
    expect([zh, en].map(i18n => i18n.fmt.ago(ago(26 * 60), { now }))).toEqual(['昨天', 'yesterday'])
    expect(en.fmt.ago(ago(3 * 24 * 60), { now })).toBe('3 days ago')
    expect(en.fmt.ago(new Date(2026, 8, 1), { now })).toBe('Sep 1')
    // A clock a little ahead reads as just now, never as "in a minute".
    expect(en.fmt.ago(new Date(now.getTime() + 30_000), { now })).toBe('just now')
    expect(en.fmt.ago('not a date', { now })).toBe('')
    expect(en.fmt.ago(null, { now })).toBe('')
  })

  test('dates and times in each language\'s own way, with the year only when it is not this year', () => {
    const at = new Date(2026, 10, 28, 9, 5)
    expect([zh, en].map(i18n => i18n.fmt.date(at, { now }))).toEqual([
      new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' }).format(at), 'Nov 28'])
    expect(en.fmt.date(new Date(2025, 0, 2), { now })).toBe('Jan 2, 2025')
    expect([zh, en].map(i18n => i18n.fmt.time(at))).toEqual([
      new Intl.DateTimeFormat('zh-CN', { timeStyle: 'short' }).format(at), new Intl.DateTimeFormat('en', { timeStyle: 'short' }).format(at)])
    expect(zh.fmt.time(at)).toBe('09:05')
    expect(en.fmt.dateTime(at, { now })).toBe(`Nov 28, ${en.fmt.time(at)}`)
    expect(zh.fmt.dateTime(at, { now })).toBe(`${zh.fmt.date(at, { now })} 09:05`)
    // Lists: the time today, the date and time otherwise (or the date alone).
    expect(en.fmt.stamp(new Date(2026, 10, 28, 8, 0), { now })).toBe(en.fmt.time(new Date(2026, 10, 28, 8, 0)))
    expect(en.fmt.stamp(new Date(2026, 10, 27, 8, 0), { now })).toBe(`Nov 27, ${en.fmt.time(new Date(2026, 10, 27, 8, 0))}`)
    expect(en.fmt.stamp(new Date(2026, 10, 27, 8, 0), { now, dateOnly: true })).toBe('Nov 27')
    // As people say it: today, tomorrow, yesterday, then the date.
    expect([zh, en].map(i18n => i18n.fmt.day(new Date(2026, 10, 29), { now }))).toEqual(['明天', 'tomorrow'])
    expect(zh.fmt.dayTime(new Date(2026, 10, 28, 18, 0), { now })).toBe('今天 18:00')
    expect(en.fmt.dayTime(new Date(2026, 10, 29, 18, 0), { now })).toBe(`Tomorrow ${en.fmt.time(new Date(2026, 10, 29, 18, 0))}`)
    expect(en.fmt.dayTime(new Date(2026, 11, 3, 18, 0), { now })).toBe(`Dec 3, ${en.fmt.time(new Date(2026, 11, 3, 18, 0))}`)
    expect(en.fmt.month(new Date(2025, 10, 1))).toBe('Nov 2025')
  })

  test('numbers, file sizes, lists and sorting follow the language', () => {
    expect(en.fmt.number(1234567.5)).toBe('1,234,567.5')
    expect(en.fmt.percent(0.42)).toBe('42%')
    expect([0, 1, 12 * 1024, 1024 * 1024 * 1.25, 50 * 1024 * 1024, 3.5 * 1024 ** 3].map(en.fmt.bytes)).toEqual(['1 KB', '1 KB', '12 KB', '1.3 MB', '50.0 MB', '3.5 GB'])
    expect(en.fmt.list(['Sam', 'Jo', 'Max'])).toBe('Sam, Jo, and Max')
    expect(zh.fmt.list(['甲', '乙', '丙'])).toBe('甲、乙和丙')
    expect(en.fmt.list(['Sam', 'Jo'], { type: 'disjunction' })).toBe('Sam or Jo')
    const names = ['报告_50', 'b', '报告_5', 'A']
    expect([...names].sort(zh.fmt.compare)).toEqual([...names].sort(new Intl.Collator('zh-CN', { numeric: true }).compare))
    expect([...names].sort(en.fmt.compare)).toEqual(['A', 'b', '报告_5', '报告_50'])
  })

  test('switching: <html lang>, every marked node and its attributes, then whoever listens', () => {
    const dom = new JSDOM('<!doctype html><html lang="en"><body><h1 data-i18n="common.lang.label">x</h1><button data-i18n-title="common.lang.auto" data-i18n-aria-label="common.lang.switch"></button><p data-i18n="common.install.prompt.home" data-i18n-params=\'{"unused":1}\'></p></body></html>')
    const { document } = dom.window
    const i18n = createPotluckI18n({ locale: 'en', setting: 'auto', messages: pageMessages(['common']) }, { document })
    i18n.apply()
    expect(document.querySelector('h1').textContent).toBe('Language')
    const heard = []
    i18n.onChange(locale => heard.push(locale))
    expect(i18n.setLocale('zh-CN', { setting: 'zh-CN' })).toBe(true)
    expect([document.documentElement.lang, i18n.locale, i18n.setting, heard]).toEqual(['zh-CN', 'zh-CN', 'zh-CN', ['zh-CN']])
    expect(document.querySelector('h1').textContent).toBe('语言')
    expect(document.querySelector('button').getAttribute('title')).toBe('跟随浏览器')
    expect(document.querySelector('button').getAttribute('aria-label')).toBe('界面语言')
    // The same language again changes nothing; a language Potluck does not have is refused.
    expect(i18n.setLocale('zh')).toBe(false)
    expect(i18n.setLocale('fr')).toBe(false)
    expect(heard).toEqual(['zh-CN'])
    expect(i18n.resolve('en')).toBe('en')
    dom.window.close()
  })
})

describe('pages', () => {
  test('the server fills every marked node the same way the runtime does on a switch, and a marked node holds text only', async () => {
    for (const locale of ['zh-CN', 'en']) {
      const html = await renderHomePage({ nonce: 'n', locale, login: { oidc: { label: '' }, signup: { enabled: false } } })
      const dom = new JSDOM(html)
      const { document } = dom.window
      expect(document.documentElement.lang).toBe(locale)
      const marked = [...document.querySelectorAll('[data-i18n]')]
      expect(marked.length).toBeGreaterThan(150)
      for (const node of marked) {
        expect(node.children.length, node.getAttribute('data-i18n')).toBe(0)
        const params = node.getAttribute('data-i18n-params')
        expect(node.textContent).toBe(t(locale, node.getAttribute('data-i18n'), params ? JSON.parse(params) : undefined))
      }
      for (const name of ['title', 'aria-label', 'placeholder', 'content']) {
        for (const node of document.querySelectorAll(`[data-i18n-${name}]`)) expect(node.getAttribute(name)).toBe(t(locale, node.getAttribute(`data-i18n-${name}`)))
      }
      expect(document.title).toBe(t(locale, 'home.meta.title'))
      dom.window.close()
    }
  })

  test('renderMarks leaves scripts, styles and comments alone and writes attributes that were not there', () => {
    const page = '<html lang="x"><head><style>[data-i18n="common.lang.label"]{}</style></head><body><!-- data-i18n="common.lang.label" --><script>var s = \'<b data-i18n="common.lang.label">\'</script><input data-i18n-placeholder="common.lang.auto"/><b data-i18n="common.time.justNow" title="old" data-i18n-title="common.lang.en">stale</b></body></html>'
    const out = renderMarks(page, 'zh-CN')
    expect(out).toContain('<style>[data-i18n="common.lang.label"]{}</style>')
    expect(out).toContain('<!-- data-i18n="common.lang.label" -->')
    expect(out).toContain('var s = \'<b data-i18n="common.lang.label">\'')
    expect(out).toContain('<input data-i18n-placeholder="common.lang.auto" placeholder="跟随浏览器" />')
    expect(out).toContain('<b data-i18n="common.time.justNow" title="English" data-i18n-title="common.lang.en">刚刚</b>')
    const ready = localizeTemplate('<html lang="zh-CN"><script>const I18N = __I18N_RUNTIME__</script></html>', 'en')
    expect(ready).toContain('<html lang="en">')
    expect(ready).toContain('function createPotluckI18n(')
    expect(ready).not.toContain('export ')
  })
})
