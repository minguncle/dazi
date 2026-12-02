// @vitest-environment jsdom
// The management page's languages (src/admin/i18n, docs/i18n.md): words, placeholders and plurals read the way the
// server and the other pages read theirs, formatting from the shared runtime, the document following the language,
// every request saying it, the server's language followed, and the words the page shares with the server kept equal.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import serverAdminZh from '../../../server/i18n/locales/zh-CN/admin.json'
import serverAdminEn from '../../../server/i18n/locales/en/admin.json'
import serverCommonZh from '../../../server/i18n/locales/zh-CN/common.json'
import serverCommonEn from '../../../server/i18n/locales/en/common.json'
import { elementLocale, elementPlusConfig, fill, fmt, i18n, locale, messageFunction, messages, setLocale, t } from './index'
import { LocalizedError, problemOf, say } from './problem'
import { chooseLanguage, followServerLanguage } from './language'
import { api } from '../ov-platform/api'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('words', () => {
  it('fills {name} placeholders as written and picks plurals by count, the same way the server does', () => {
    setLocale('en')
    expect(t('users.detail.title', { name: 'Dana' })).toBe("Dana's access")
    expect(t('projects.spaceCount', { count: 1 })).toBe('1 knowledge base')
    expect(t('projects.spaceCount', { count: 0 })).toBe('0 knowledge bases')
    expect(t('projects.spaceCount', { count: 3 })).toBe('3 knowledge bases')
    // A placeholder without a value stays as written; one with null or undefined too.
    expect(t('users.detail.title')).toBe("{name}'s access")
    expect(t('users.detail.title', { name: null })).toBe("{name}'s access")
    setLocale('zh-CN')
    expect(t('projects.spaceCount', { count: 1 })).toBe('1 个知识库')
    expect(t('projects.spaceCount', { count: 3 })).toBe('3 个知识库')
    expect(t('users.detail.title', { name: 'Dana' })).toBe('Dana的权限')
  })

  it('reads values as plain text: no vue-i18n message syntax, so @, | and braces in words or names are kept', () => {
    expect(fill('{a} @:linked | {b} {missing} {{x}}', { a: '@', b: '|' })).toBe('@ @:linked | | {missing} {{x}}')
    i18n.global.mergeLocaleMessage('en', { 'demo.mail': messageFunction('Write to {user}@example.com | or call {count}') })
    setLocale('en')
    expect(t('demo.mail', { user: 'dana' })).toBe('Write to dana@example.com | or call {count}')
    expect(t('users.detail.title', { name: 'ops@example.com | {team}' })).toBe("ops@example.com | {team}'s access")
  })

  it('a key Chinese lacks is said in English; a key nobody has comes back as itself', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    i18n.global.mergeLocaleMessage('en', { 'demo.onlyEnglish': messageFunction('Only in English') })
    setLocale('zh-CN')
    expect(t('demo.onlyEnglish')).toBe('Only in English')
    expect(t('demo.nobody.has.this')).toBe('demo.nobody.has.this')
  })

  it('the page\'s own problems are drawn again in the new language; what the server said stays as it came', () => {
    setLocale('en')
    const own = new LocalizedError('plugins.invalid.required', { plugin: 'Weather', key: 'latitude' })
    expect(own.message).toBe('latitude in “Weather” can\'t be empty.')
    const problem = problemOf(own), server = problemOf(new Error('The name is already taken.'))
    expect(say(problem)).toBe(own.message)
    setLocale('zh-CN')
    expect(say(problem)).toBe('「Weather」的 latitude 不能为空')
    expect(say(server)).toBe('The name is already taken.')
    expect(say('')).toBe('')
  })
})

describe('formatting', () => {
  const now = new Date(2026, 10, 28, 15, 0)
  const morning = new Date(2026, 10, 20, 9, 5)
  it('formats with the language shown, as the other pages do (docs/i18n.md, "Formatting")', () => {
    setLocale('en')
    expect(fmt.dateTime(morning, { now })).toBe('Nov 20, 9:05 AM')
    expect(fmt.date(new Date(2025, 10, 20), { now })).toBe('Nov 20, 2025')
    expect(fmt.number(12345.6)).toBe('12,345.6')
    expect(fmt.list(['Dana', 'Lee', 'Sam'], { style: 'narrow' })).toBe('Dana, Lee, Sam')
    expect(fmt.ago(new Date(2026, 10, 28, 14, 55), { now })).toBe('5 minutes ago')
    setLocale('zh-CN')
    expect(fmt.dateTime(morning, { now })).toBe('11月20日 09:05')
    expect(fmt.list(['Dana', 'Lee', 'Sam'], { style: 'narrow' })).toBe('Dana、Lee、Sam')
    expect(fmt.ago(new Date(2026, 10, 28, 14, 55), { now })).toBe('5分钟前')
  })

  it('a part of the page that only formats is drawn again when the language changes', async () => {
    setLocale('en')
    const wrapper = mount(defineComponent({ setup: () => () => h('p', fmt.date(morning, { now })) }))
    expect(wrapper.text()).toBe('Nov 20')
    setLocale('zh-CN')
    await nextTick()
    expect(wrapper.text()).toBe('11月20日')
    wrapper.unmount()
  })
})

describe('the document and Element Plus', () => {
  it('<html lang>, the title and the description follow the language; anything not a language changes nothing', () => {
    document.head.innerHTML = '<meta name="description" content=""><title></title>'
    setLocale('en')
    // Any spelling of a language Potluck has: zh-TW is shown as zh-CN, the way the server reads it.
    expect(setLocale('zh-TW')).toBe(true)
    expect(document.documentElement.getAttribute('lang')).toBe('zh-CN')
    expect(document.title).toBe('搭伙管理 · Potluck')
    expect(document.querySelector('meta[name="description"]')!.getAttribute('content')).toBe(t('common.page.description'))
    expect(elementLocale.value.name).toBe('zh-cn')
    expect(elementPlusConfig.locale.name).toBe('zh-cn')
    expect(setLocale('zh-CN')).toBe(false)
    expect(setLocale('fr')).toBe(false)
    expect(locale.value).toBe('zh-CN')
    expect(setLocale('en-GB')).toBe(true)
    expect([document.documentElement.getAttribute('lang'), document.title, elementLocale.value.name, elementPlusConfig.locale.name]).toEqual(['en', 'Potluck admin', 'en', 'en'])
  })
})

describe('the server', () => {
  it('every request says the language the page shows, so the server answers in it', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => json(200, {}))
    vi.stubGlobal('fetch', fetchMock)
    setLocale('en')
    await api('/config')
    setLocale('zh-CN')
    await api('/config', { headers: { 'X-Request-ID': 'r1' } })
    expect(fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get('X-Potluck-Lang'))).toEqual(['en', 'zh-CN'])
    expect(new Headers(fetchMock.mock.calls[1]![1]?.headers).get('X-Request-ID')).toBe('r1')
  })

  it('follows the language the server says this person reads', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => json(200, { locale: 'zh-CN', resolved: 'zh-CN', locales: ['zh-CN', 'en'] }))
    vi.stubGlobal('fetch', fetchMock)
    setLocale('en')
    await followServerLanguage()
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/auth/preferences')
    expect(fetchMock.mock.calls[0]![1]?.method ?? 'GET').toBe('GET')
    expect(locale.value).toBe('zh-CN')
    // A server that cannot answer leaves the page as it is.
    vi.stubGlobal('fetch', vi.fn(async () => json(503, { error: 'down' })))
    await followServerLanguage()
    expect(locale.value).toBe('zh-CN')
  })

  it('a choice made on the page while the server is asked wins, and is kept with the server', async () => {
    let answer!: (response: Response) => void
    const calls: [string, RequestInit | undefined][] = []
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      calls.push([String(input), init])
      if (init?.method === 'PUT') return Promise.resolve(json(200, { locale: 'zh-CN', resolved: 'zh-CN', locales: ['zh-CN', 'en'] }))
      return new Promise<Response>(resolve => { answer = resolve })
    }))
    setLocale('en')
    const following = followServerLanguage()
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    expect(await chooseLanguage('zh-CN')).toBe(true)
    answer(json(200, { locale: 'en', resolved: 'en', locales: ['zh-CN', 'en'] }))
    await following
    expect(locale.value).toBe('zh-CN')
    const [path, init] = calls[1]!
    expect([path, init?.method, init?.credentials, JSON.parse(String(init?.body))]).toEqual(['/api/auth/preferences', 'PUT', 'same-origin', { locale: 'zh-CN' }])
    expect(new Headers(init?.headers).get('X-Potluck-Lang')).toBe('zh-CN')
  })

  it('a choice the server could not keep still changes the page, and says so', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(500, { error: 'nope' })))
    setLocale('zh-CN')
    expect(await chooseLanguage('en')).toBe(false)
    expect(locale.value).toBe('en')
  })
})

describe('the words the page shares with the server', () => {
  // The server writes the title and description into the page before the bundle runs (server/admin-page.mjs); the
  // time patterns are what the shared runtime's fmt reads. The same words in both places, so nothing changes on a switch.
  it('are the same in both languages', () => {
    for (const [lang, adminServer, commonServer] of [['zh-CN', serverAdminZh, serverCommonZh], ['en', serverAdminEn, serverCommonEn]] as const) {
      const page = messages[lang]
      expect([page['common.page.title'], page['common.page.description']]).toEqual([adminServer['admin.page.title'], adminServer['admin.page.description']])
      for (const key of ['common.time.justNow', 'common.time.dateTime', 'common.time.dayTime', 'common.brand.name', 'common.brand.alt', 'common.lang.switch', 'common.lang.zh-CN', 'common.lang.en'] as const) {
        expect(page[key], `${lang} ${key}`).toBe(commonServer[key])
      }
    }
  })
})
