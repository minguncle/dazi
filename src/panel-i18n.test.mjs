// @vitest-environment node
// The panel's language (docs/i18n.md): sent in the viewer's language, switched in 设置 › 偏好 › 语言, kept with the
// account and in the browser, and the page drawn again in the new language without losing what the person was doing:
// the draft being typed, the conversation that is open, where the lists are scrolled to. The real page runs in JSDOM
// against the whole of Potluck in memory (src/panel-open-fixture.mjs). The panel's own words are moved to the
// dictionaries batch by batch; what is checked here is the page's footing, which every batch builds on.
import { expect, test, vi } from 'vitest'
import { JSDOM, VirtualConsole } from 'jsdom'
import { openPanelFixture, PANEL } from './panel-open-fixture.mjs'
import { t } from './test/i18n.mjs'

const PEOPLE = { lin: { id: 'u-lin', name: '林晓' }, chen: { id: 'u-chen', name: '陈屿' } }
// One case opens a real page or two, about a second each, and the gate's machines are slower.
vi.setConfig({ testTimeout: 30000 })

const langOf = html => /<html lang="([^"]+)"/.exec(html)?.[1]
const dataOf = html => JSON.parse(/<script type="application\/json" id="potluck-i18n">([\s\S]*?)<\/script>/.exec(html)[1])
/** How the page writes the time of a message sent today, in a language. */
const clock = (locale, at) => new Intl.DateTimeFormat(locale, { timeStyle: 'short' }).format(new Date(at))

async function world(t_) {
  const f = await openPanelFixture({ people: PEOPLE })
  t_.onTestFinished(f.close)
  return f
}

/**
 * The real page in a browser whose language is `language` (what it sends as Accept-Language and has in
 * navigator.languages). `session`: a panel session of the tab's own; `cookie`: the browser's sign-in. Calls the page
 * makes go to the real server; the cookies it is given back are kept in `setCookies`. `offline(call)`: true makes that
 * call fail the way a dropped connection does.
 */
async function openPage(t_, f, { session = null, cookie = null, language = 'zh-CN', offline = null } = {}) {
  const url = `${f.origin}${PANEL}/app`
  const virtualConsole = new VirtualConsole()
  virtualConsole.on('jsdomError', error => { if (!/navigation/i.test(String(error?.message))) console.error(error) })
  const html = await (await fetch(url, { headers: { 'Accept-Language': language, ...(cookie ? { Cookie: cookie } : {}) } })).text()
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole })
  const { window } = dom
  t_.onTestFinished(async () => { window.fetch = () => new Promise(() => {}); await new Promise(resolve => setTimeout(resolve, 450)); window.close() })
  const errors = [], calls = [], setCookies = []
  window.addEventListener('error', event => errors.push(String(event.error?.message || event.message)))
  window.HTMLDialogElement.prototype.showModal ??= function () { this.open = true }
  window.HTMLDialogElement.prototype.close ??= function () { this.open = false }
  window.CSS ??= { escape: value => String(value).replace(/["\\]/g, '\\$&') }
  window.Element.prototype.scrollIntoView = function () {}
  Object.defineProperty(window.navigator, 'languages', { configurable: true, value: [language] })
  Object.defineProperty(window.navigator, 'language', { configurable: true, value: language })
  window.fetch = (path, init) => {
    const headers = new Headers(init?.headers)
    let body
    try { body = init?.body ? JSON.parse(init.body) : undefined } catch { body = init?.body }
    const call = { method: init?.method || 'GET', path: String(path).split('/api/').pop().split('?')[0], body, lang: headers.get('X-Potluck-Lang') }
    calls.push(call)
    if (offline?.(call)) return Promise.reject(new TypeError('Failed to fetch'))
    return (async () => {
      if (cookie) { headers.set('Cookie', cookie); headers.set('Sec-Fetch-Site', 'same-origin') }
      if (!headers.has('Accept-Language')) headers.set('Accept-Language', language)
      const real = await fetch(new URL(path, url), { ...init, headers })
      setCookies.push(...real.headers.getSetCookie())
      return real
    })()
  }
  // The page's own timers that ask the server every few seconds are left out; the test asks when it wants.
  const realInterval = window.setInterval.bind(window)
  window.setInterval = (fn, ms, ...rest) => ms === 5000 ? 0 : realInterval(fn, ms, ...rest)
  if (session) window.sessionStorage.setItem('potluck-panel-session', session)
  const script = window.document.querySelector('script[nonce]').textContent
  window.eval(script.replace('  start()\n})()', '  Object.assign(window, { __panel: { state, I18N, loadMessages, openConversation, renderSettings, show } })\n  start()\n})()'))
  const doc = window.document, $ = id => doc.getElementById(id), panel = window.__panel
  await vi.waitFor(() => expect($('app').hidden).toBe(false), { timeout: 8000 })
  const type = (box, value) => { box.value = value; box.dispatchEvent(new window.Event('input', { bubbles: true })) }
  const toasts = () => $('toast-host').textContent
  return { html, window, doc, $, panel, errors, calls, setCookies, type, toasts }
}

/** Opens 设置 › 偏好 and answers the language row once it is drawn. */
async function languageRow(page) {
  page.panel.state.settingsTab = 'preferences'
  page.panel.show('settings')
  await vi.waitFor(() => expect(page.$('settings-language')).not.toBeNull())
  return page.$('settings-language')
}
const pressed = row => [...row.querySelectorAll('button')].filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.dataset.locale)

test('the panel is sent in the viewer\'s language: their account\'s choice when the browser is signed in, then the cookie, then the browser', async t_ => {
  const f = await world(t_)
  const page = async headers => (await fetch(`${f.origin}${PANEL}/app`, { headers })).text()
  // Nobody known: the browser's language; a browser that asks for neither gets English.
  for (const [accept, locale] of [['zh-CN,zh;q=0.9', 'zh-CN'], ['en-US,en;q=0.8', 'en'], ['fr-FR', 'en'], ['zh-TW', 'zh-CN']]) {
    const html = await page({ 'Accept-Language': accept })
    expect([accept, langOf(html), dataOf(html).locale, dataOf(html).setting]).toEqual([accept, locale, locale, 'auto'])
  }
  // The language this browser saved wins over the browser's own.
  expect(langOf(await page({ 'Accept-Language': 'en', Cookie: 'potluck_lang=zh-CN' }))).toBe('zh-CN')
  // Signed in here: the account's choice wins over both, and the page knows it is a choice.
  const cookie = await f.signedIn('lin')
  await f.identity.setLocale(PEOPLE.lin.id, 'en')
  const signedIn = await page({ 'Accept-Language': 'zh-CN', Cookie: `${cookie}; potluck_lang=zh-CN` })
  expect([langOf(signedIn), dataOf(signedIn).locale, dataOf(signedIn).setting]).toEqual(['en', 'en', 'en'])
  // Both languages' words are in the page, so a switch needs no second load.
  const { messages } = dataOf(signedIn)
  expect(Object.keys(messages).sort()).toEqual(['en', 'zh-CN'])
  expect([messages.en['common.lang.label'], messages['zh-CN']['common.lang.label']]).toEqual(['Language', '语言'])
})

test('设置 › 语言 switches the page in place: the draft, the open conversation and the scroll stay; the choice is kept with the account and in the browser', async t_ => {
  const f = await world(t_)
  const lin = (await f.webSignIn('lin')).session, chen = (await f.webSignIn('chen')).session
  for (let i = 0; i < 3; i++) await f.call(chen, 'POST', 'messages', { to: PEOPLE.lin.id, body: `第 ${i + 1} 条：周五下午的评审改到四点` })
  const page = await openPage(t_, f, { session: lin, language: 'zh-CN' })
  expect(page.doc.documentElement.lang).toBe('zh-CN')
  await page.panel.openConversation(PEOPLE.chen.id)
  await vi.waitFor(() => expect(page.$('conversation-input')).not.toBeNull())
  // The messages are in and drawn before anything is done on the page (they come a moment after it shows itself).
  const first = () => page.panel.state.inbox.find(m => m.body?.startsWith('第 1 条'))
  await vi.waitFor(() => expect(first()).toBeTruthy())
  await vi.waitFor(() => expect(page.$('message-detail').textContent).toContain('第 1 条：周五下午的评审改到四点'))
  // Opening it, the page jumps to the newest message, once more on the next frame (jumpToBottom): that is over too.
  await vi.waitFor(() => expect(page.$('message-detail').classList.contains('instant-scroll')).toBe(false))
  // What the person is in the middle of: a half-written reply, the thread scrolled up, the list scrolled down.
  page.type(page.$('conversation-input'), '收到，我把议程')
  const thread = page.$('message-detail'), list = page.$('message-list').parentElement
  for (const [box, height] of [[thread, 3000], [list, 2000]]) {
    Object.defineProperty(box, 'scrollHeight', { configurable: true, get: () => height })
    Object.defineProperty(box, 'clientHeight', { configurable: true, get: () => 400 })
  }
  thread.scrollTop = 1234
  list.scrollTop = 321
  list.dispatchEvent(new page.window.Event('scroll'))
  // The time on a message is written the language's way.
  const sentAt = first().sentAt
  const times = () => [...thread.querySelectorAll('.msg-meta > span:not([class])')].map(node => node.textContent)
  expect(times()[0]).toBe(clock('zh-CN', sentAt))

  const row = await languageRow(page)
  expect(pressed(row)).toEqual(['auto'])
  expect([...row.querySelectorAll('button')].map(b => b.textContent)).toEqual(['跟随浏览器', '简体中文', 'English'])
  row.querySelector('[data-locale="en"]').click()
  await vi.waitFor(() => expect(page.doc.documentElement.lang).toBe('en'))

  // The page is in English and says so: the setting is drawn again with English pressed.
  expect([page.panel.I18N.locale, page.panel.I18N.setting]).toEqual(['en', 'en'])
  const again = page.$('settings-language')
  expect(pressed(again)).toEqual(['en'])
  expect([...again.querySelectorAll('button')].map(b => b.textContent)).toEqual(['Follow browser', '简体中文', 'English'])
  expect(again.closest('.settings-row').textContent).toContain('Language')
  expect(page.$('settings').classList.contains('on')).toBe(true)
  // Kept with the account, and in this browser for the next page it opens.
  expect((await f.identity.getUser(PEOPLE.lin.id)).locale).toBe('en')
  expect(page.calls.filter(call => call.path === 'preferences')).toEqual([{ method: 'PUT', path: 'preferences', body: { locale: 'en' }, lang: 'zh-CN' }])
  expect(page.setCookies.filter(line => line.startsWith('potluck_lang='))).toEqual(['potluck_lang=en; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax'])
  // What the person was doing is as they left it.
  expect(page.panel.state.current).toBe(`person:${PEOPLE.chen.id}`)
  expect(page.$('conversation-input').value).toBe('收到，我把议程')
  expect(thread.scrollTop).toBe(1234)
  expect(list.scrollTop).toBe(321)
  // The conversation was drawn again in English: the same messages (people's words are never translated), the times
  // the English way.
  expect(thread.textContent).toContain('第 1 条：周五下午的评审改到四点')
  expect(times()[0]).toBe(clock('en', sentAt))
  // Back to the conversation: the draft is still there to send.
  page.panel.show('messages')
  expect(page.$('conversation-input').value).toBe('收到，我把议程')
  expect(thread.scrollTop).toBe(1234)
  expect(page.errors).toEqual([])
})

test('"follow the browser" goes back to the browser\'s language and forgets the saved one', async t_ => {
  const f = await world(t_)
  const cookie = await f.signedIn('lin')
  await f.identity.setLocale(PEOPLE.lin.id, 'en')
  // Signed in with the browser's sign-in only: the page comes in the account's language at once.
  const page = await openPage(t_, f, { cookie, language: 'zh-CN' })
  expect([page.doc.documentElement.lang, page.panel.I18N.setting]).toEqual(['en', 'en'])
  const row = await languageRow(page)
  expect(pressed(row)).toEqual(['en'])
  row.querySelector('[data-locale="auto"]').click()
  await vi.waitFor(() => expect(page.doc.documentElement.lang).toBe('zh-CN'))
  expect([page.panel.I18N.locale, page.panel.I18N.setting]).toEqual(['zh-CN', 'auto'])
  expect(pressed(page.$('settings-language'))).toEqual(['auto'])
  expect((await f.identity.getUser(PEOPLE.lin.id)).locale).toBeUndefined()
  expect(page.setCookies.filter(line => line.startsWith('potluck_lang='))).toEqual(['potluck_lang=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax'])
  // Picking the language the page is already in changes nothing on screen, and is kept all the same.
  page.$('settings-language').querySelector('[data-locale="zh-CN"]').click()
  await vi.waitFor(() => expect(pressed(page.$('settings-language'))).toEqual(['zh-CN']))
  expect(page.doc.documentElement.lang).toBe('zh-CN')
  expect((await f.identity.getUser(PEOPLE.lin.id)).locale).toBe('zh-CN')
})

test('a tab with a session of its own comes in the browser\'s language and turns to the person\'s choice once it knows who is looking', async t_ => {
  const f = await world(t_)
  const { session } = await f.webSignIn('lin')
  await f.identity.setLocale(PEOPLE.lin.id, 'en')
  const page = await openPage(t_, f, { session, language: 'zh-CN' })
  // Sent before the page said who is looking: in the browser's language.
  expect(langOf(page.html)).toBe('zh-CN')
  // /api/me answered with the person's choice, and the page took it.
  expect([page.doc.documentElement.lang, page.panel.I18N.locale, page.panel.I18N.setting]).toEqual(['en', 'en', 'en'])
  expect(page.calls.find(call => call.path === 'me').lang).toBe('zh-CN')
  // Every later call says the page's language, so the server answers in it.
  await page.panel.loadMessages()
  expect(page.calls.filter(call => call.path !== 'me').every(call => call.lang === 'en')).toBe(true)
  // An account that follows the browser leaves the page as it came.
  await f.identity.setLocale(PEOPLE.lin.id, null)
  const other = await openPage(t_, f, { session: (await f.webSignIn('lin')).session, language: 'zh-CN' })
  expect([other.doc.documentElement.lang, other.panel.I18N.setting]).toEqual(['zh-CN', 'auto'])
})

test('a switch while typing keeps the caret where it was; a choice that cannot be kept still switches, and says so in the new language', async t_ => {
  const f = await world(t_)
  const lin = (await f.webSignIn('lin')).session, chen = (await f.webSignIn('chen')).session
  await f.call(chen, 'POST', 'messages', { to: PEOPLE.lin.id, body: '方案发你了' })
  const page = await openPage(t_, f, { session: lin, language: 'zh-CN', offline: call => call.path === 'preferences' })
  await page.panel.openConversation(PEOPLE.chen.id)
  await vi.waitFor(() => expect(page.$('conversation-input')).not.toBeNull())
  // The language changes under the person's hands (the same account switched in another tab).
  const box = page.$('conversation-input')
  page.type(box, '好的，明天上午看')
  box.focus()
  box.setSelectionRange(3, 5)
  page.panel.I18N.setLocale('en', { setting: 'en' })
  const now = page.$('conversation-input')
  expect(now).not.toBe(box)
  expect([page.doc.activeElement?.id, now.value, now.selectionStart, now.selectionEnd]).toEqual(['conversation-input', '好的，明天上午看', 3, 5])
  // Offline: the page changes all the same, and the warning is in the language just picked.
  const row = await languageRow(page)
  row.querySelector('[data-locale="zh-CN"]').click()
  await vi.waitFor(() => expect(page.doc.documentElement.lang).toBe('zh-CN'))
  expect(page.toasts()).toContain(t('zh-CN', 'common.lang.saveFailed'))
  expect(page.panel.I18N.setting).toBe('zh-CN')
  expect((await f.identity.getUser(PEOPLE.lin.id)).locale).toBeUndefined()
  expect(page.$('conversation-input').value).toBe('好的，明天上午看')
})

test('the language API of the panel: what the setting is, only the setting can be changed, and only to one of the three', async t_ => {
  const f = await world(t_)
  const { session } = await f.webSignIn('lin')
  expect(await f.call(session, 'GET', 'preferences')).toEqual({ status: 200, data: { locale: 'auto', resolved: 'en', locales: ['zh-CN', 'en'] } })
  for (const [body, code] of [[{ locale: 'fr' }, 'LOCALE_INVALID'], [{ locale: 'en', theme: 'dark' }, 'REQUEST_FIELDS_UNSUPPORTED']]) {
    const answer = await f.call(session, 'PUT', 'preferences', body)
    expect([answer.status, answer.data.code]).toEqual([400, code])
    expect(answer.data.error).toBe(t('en', `api.error.${code}`))
  }
  expect(await f.call(session, 'PUT', 'preferences', { locale: 'zh-CN' })).toEqual({ status: 200, data: { locale: 'zh-CN', resolved: 'zh-CN', locales: ['zh-CN', 'en'] } })
  expect((await f.call(session, 'GET', 'me')).data.locale).toBe('zh-CN')
  // The account's language is what a failure is said in, from then on.
  const failed = await f.call(session, 'PUT', 'preferences', { locale: 'xx' })
  expect([failed.data.code, failed.data.error]).toEqual(['LOCALE_INVALID', t('zh-CN', 'api.error.LOCALE_INVALID')])
  expect((await f.call(null, 'GET', 'preferences')).data.code).toBe('PANEL_SESSION_EXPIRED')
})
