// @vitest-environment node
// The home page in English and in Chinese (docs/i18n.md): sent in the visitor's language from the first paint, the
// switch at the top changing it in place and saving the choice, and every card it opens following along.
import { expect, test, vi } from 'vitest'
import { JSDOM, VirtualConsole } from 'jsdom'
import { renderHomePage } from '../server/home-page.mjs'
import { t } from './test/i18n.mjs'

const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)) }

/** The page in JSDOM against a stand-in server that answers in whatever language the page says it shows. */
async function page({ url = 'https://potluck.example/', query = '', locale = 'en', login = null, needsAdmin = false, signedIn = false, routes = {} } = {}) {
  const html = await renderHomePage({ nonce: 'n', locale, login, needsAdmin })
  const navigations = [], virtualConsole = new VirtualConsole()
  virtualConsole.on('jsdomError', error => { if (/navigation/i.test(error.message)) navigations.push(error.message) })
  const dom = new JSDOM(html, { url: url + query, runScripts: 'outside-only', virtualConsole })
  const requests = [], server = { signedIn }
  dom.window.fetch = vi.fn(async (path, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null, short = String(path).replace('/api/auth/', ''), lang = init.headers?.['X-Potluck-Lang']
    requests.push({ path: short, method: init.method ?? 'GET', body, lang })
    if (routes[short]) return routes[short](body, lang)
    if (short === 'session') return server.signedIn ? json({ user: { id: 'u1', name: 'Dana' } }) : json({ error: t(lang, 'auth.error.SIGN_IN_NEEDED'), code: 'SIGN_IN_NEEDED' }, 401)
    if (short === 'login') return json({ error: t(lang, 'auth.error.LOGIN_FAILED'), code: 'LOGIN_FAILED' }, 401)
    if (short === 'preferences') return json({ locale: body.locale, resolved: body.locale === 'auto' ? 'en' : body.locale, locales: ['zh-CN', 'en'] })
    if (short.startsWith('device?')) return json({ label: 'Dana\'s laptop', userCode: 'BCDF-2345', kind: 'cli' })
    if (short === 'invites/describe') return json({ projectName: 'Spring launch', role: 'member', expiresAt: '2027-01-01T12:00:00Z' })
    throw new Error(`unexpected request ${path}`)
  })
  dom.window.eval([...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(m => m[1]).find(text => text.includes('function signIn')))
  await flush()
  const $ = id => dom.window.document.getElementById(id)
  return { dom, html, window: dom.window, document: dom.window.document, $, requests, navigations, close: () => dom.window.close() }
}
// What a person can read: the body without scripts, and without the desktop client's card (hidden on this page).
const shown = document => {
  const body = document.body.cloneNode(true)
  body.querySelectorAll('script, #clientGate').forEach(node => node.remove())
  return body.textContent
}
const CJK = /[一-鿿]/g
const lang = p => p.$('langSwitch').querySelector('[aria-pressed="true"]').getAttribute('data-lang')

test('sent in English, it is English from the first paint: language, title, words, attributes; only the Chinese name stays', async t_ => {
  const p = await page(); t_.onTestFinished(p.close)
  expect(p.document.documentElement.lang).toBe('en')
  expect(p.document.title).toBe(t('en', 'home.meta.title'))
  expect(p.document.querySelector('meta[name="description"]').getAttribute('content')).toBe(t('en', 'home.meta.description'))
  expect(p.$('heroTitle').textContent).toBe(t('en', 'home.hero.title'))
  expect(p.$('topLogin').textContent).toBe('Open the web panel')
  expect(p.$('themeToggle').getAttribute('aria-label')).toBe('Switch light or dark')
  expect(lang(p)).toBe('en')
  // The words a person reads: English, but for the product's Chinese name next to its English one.
  expect([...new Set(shown(p.document).match(CJK) || [])].join('')).toBe('搭伙中')
  // The features name what the open-source version has, and nothing it does not.
  expect([...p.document.querySelectorAll('.ft-tab b')].map(b => b.textContent)).toEqual(['Team memory', 'Messages & groups', 'Tasks', 'Goals & duty'])
  expect([...p.document.querySelectorAll('.ft-more-item h3')].map(h => h.textContent)).toEqual(['Hand it to your AI', 'Plugins', 'Desktop client'])
  expect(shown(p.document)).not.toMatch(/Feishu|Lark|飞书/)
  expect(p.$('trustRow').textContent).toContain('Apache-2.0')
})

test('the English install words keep every command, and the package they fetch is the English one', async t_ => {
  const p = await page(); t_.onTestFinished(p.close)
  const words = p.$('installPrompt').textContent, lines = words.split('\n')
  expect(lines).toHaveLength(7)
  expect(lines[0]).toBe(t('en', 'common.install.prompt.intro'))
  expect(lines[2]).toBe(`${t('en', 'common.install.prompt.download')}https://potluck.example/api/auth/skill?lang=en`)
  expect(lines[6]).toBe('Potluck home page: https://potluck.example/')
  expect([...words.matchAll(/python[^\s，。]* scripts\/potluck\.py (\w[\w-]*)( \w+)?/g)].map(m => m[1] + (m[2] || ''))).toEqual(['start', 'hooks status', 'hooks ensure', 'hooks install'])
  for (const command of ['winget install -e --id Python.Python.3.12', 'brew install python', 'hooks install --client claude']) expect(words).toContain(command)
  expect(words).not.toMatch(CJK)
  const copied = []
  Object.defineProperty(p.window.navigator, 'clipboard', { value: { writeText: async text => { copied.push(text) } }, configurable: true })
  p.$('copyPrompt').click()
  expect(copied).toEqual([words])
  expect(p.$('copyPromptLabel').textContent).toBe('Copied. Now send it to your AI assistant')
})

test('中 / EN changes the whole page in place, keeps its state, and saves the choice in the language just picked', async t_ => {
  const p = await page(); t_.onTestFinished(p.close)
  p.$('promptFoldBtn').click()
  expect(p.$('promptFoldLabel').textContent).toBe('Show less')
  p.$('langSwitch').querySelector('[data-lang="zh-CN"]').click()
  await flush()
  expect(p.document.documentElement.lang).toBe('zh-CN')
  expect(p.document.title).toBe(t('zh-CN', 'home.meta.title'))
  expect(p.$('heroTitle').textContent).toBe(t('zh-CN', 'home.hero.title'))
  expect(p.$('themeToggle').getAttribute('aria-label')).toBe('切换浅色或深色')
  expect(lang(p)).toBe('zh-CN')
  // What the script draws follows too, in the state it was in: unfolded stays unfolded.
  expect(p.$('promptFoldLabel').textContent).toBe('收起')
  expect(p.$('installPrompt').textContent.split('\n')[2].endsWith('：https://potluck.example/api/auth/skill?lang=zh-CN')).toBe(true)
  expect(p.$('nextStepContent').textContent).toBe(t('zh-CN', 'home.install.next.idle'))
  expect(p.requests).toEqual([{ path: 'preferences', method: 'PUT', body: { locale: 'zh-CN' }, lang: 'zh-CN' }])
  // And back.
  p.$('langSwitch').querySelector('[data-lang="en"]').click()
  await flush()
  expect(p.document.documentElement.lang).toBe('en')
  expect(p.$('heroTitle').textContent).toBe(t('en', 'home.hero.title'))
  expect(p.$('promptFoldLabel').textContent).toBe('Show less')
  // The language it already is in: nothing happens, nothing is sent.
  p.$('langSwitch').querySelector('[data-lang="en"]').click()
  expect(p.requests.filter(r => r.path === 'preferences')).toHaveLength(2)
})

test('the sign-in card in English: its own words, the server\'s answer as it comes, the default single sign-on button', async t_ => {
  const p = await page({ query: '?panel=1', login: { oidc: { label: '' }, signup: { enabled: false } } }); t_.onTestFinished(p.close)
  const card = p.$('sheetCard')
  expect(card.querySelector('h2').textContent).toBe('Sign in to Potluck')
  expect(card.querySelector('label').textContent).toBe('Login name or email')
  expect(p.$('oidcGo').textContent).toBe('Sign in with single sign-on')
  expect(card.querySelector('.sheet-close').getAttribute('aria-label')).toBe('Close')
  expect(card.querySelector('.sheet-foot').textContent).toBe(`${t('en', 'home.login.foot')} · ${t('en', 'home.login.noAccount')}`)
  p.$('loginForm').dispatchEvent(new p.window.Event('submit', { cancelable: true })); await flush()
  expect(p.$('msg').textContent).toBe('Enter your login name and password.')
  p.$('loginName').value = 'dana'; p.$('loginPassword').value = 'wrong'
  p.$('loginForm').dispatchEvent(new p.window.Event('submit', { cancelable: true })); await flush()
  expect(p.$('msg').textContent).toBe('The login name or password is incorrect.')
  expect(p.requests.find(r => r.path === 'login').lang).toBe('en')
  // An open card follows a switch as well: its words were drawn from their keys.
  p.$('langSwitch').querySelector('[data-lang="zh-CN"]').click(); await flush()
  expect(card.querySelector('h2').textContent).toBe('登录搭伙')
  expect(p.$('oidcGo').textContent).toBe('用单点登录账号登录')
})

test('with no administrator yet, the card says how to make the first one instead of sending people to find one', async t_ => {
  for (const [locale, title] of [['en', 'Sign in to Potluck'], ['zh-CN', '登录搭伙']]) {
    const p = await page({ query: '?panel=1', locale, needsAdmin: true }); t_.onTestFinished(p.close)
    expect(p.$('sheetCard').querySelector('h2').textContent).toBe(title)
    expect(p.$('firstAdmin').textContent).toBe(t(locale, 'home.login.firstAdmin'))
    expect(p.$('firstAdmin').textContent).toContain('POTLUCK_ADMIN_EMAIL')
    expect(p.$('sheetCard').textContent).not.toContain(t(locale, 'home.login.noAccount'))
  }
  const usual = await page({ query: '?panel=1' }); t_.onTestFinished(usual.close)
  expect(usual.$('firstAdmin')).toBeNull()
})

test('the command-line and invitation cards in English, with the date in English', async t_ => {
  const device = await page({ query: '?code=BCDF-2345' }); t_.onTestFinished(device.close)
  expect(device.$('sheetCard').querySelector('h2').textContent).toBe('Your AI assistant is asking to sign in')
  expect(device.$('sheetCard').textContent).toContain('Dana\'s laptop')
  expect(device.document.querySelector('.code-big').textContent).toBe('BCDF-2345')
  expect(device.$('go').textContent).toBe('It\'s me, confirm')
  const invite = await page({ query: '?invite=zyi_x' }); t_.onTestFinished(invite.close)
  const rows = [...invite.document.querySelectorAll('.kv div')].map(row => [...row.children].map(cell => cell.textContent))
  expect(rows).toEqual([['Project', 'Spring launch'], ['Your role', 'Member'], ['Link valid until', new Intl.DateTimeFormat('en', { year: 'numeric', month: 'short', day: 'numeric' }).format(new Date('2027-01-01T12:00:00Z'))]])
  expect(invite.$('go').textContent).toBe('Sign in and join')
})

test('back from single sign-on with an error, it is said in the page\'s language', async t_ => {
  for (const [locale, code] of [['en', 'oidc_state'], ['en', 'something-else'], ['zh-CN', 'oidc_denied']]) {
    const p = await page({ query: `?login_error=${code}`, locale }); t_.onTestFinished(p.close)
    expect(p.$('msg').textContent).toBe(t(locale, code.startsWith('oidc') ? `home.login.error.${code}` : 'home.login.error.default'))
  }
})
