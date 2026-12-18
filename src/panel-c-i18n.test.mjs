// @vitest-environment node
// The panel's third part in English (docs/i18n.md, panel-c): the welcome card and the install guide, settings (projects,
// account, preferences, help, apps, the desktop client's tab), duty, the directory and the new-message dialog, the
// knowledge base, and the note that a newer panel is out. The real page runs in JSDOM against the whole of Dazi in
// memory (src/panel-open-fixture.mjs); the Chinese is checked by each area's own tests, which read the page in zh-CN.
// Here: the words are English (taken from the dictionaries, never copied), the words handed to an AI are the English
// ones with commands as they are, and a switch of language draws these parts again without losing what was going on.
import { expect, test, vi } from 'vitest'
import { JSDOM, VirtualConsole } from 'jsdom'
import { readFile } from 'node:fs/promises'
import { openPanelFixture, PANEL } from './panel-open-fixture.mjs'
import { t } from './test/i18n.mjs'

const PEOPLE = { dana: { id: 'u-dana', name: 'Dana Reyes' }, lee: { id: 'u-lee', name: 'Lee Park' } }
const en = (key, params) => t('en', key, params)
const zh = (key, params) => t('zh-CN', key, params)
const CJK = /[\u4e00-\u9fff]/
// One case opens a real page or two, about a second each, and the gate's machines are slower.
vi.setConfig({ testTimeout: 30000 })

/**
 * The real page in a browser that reads `language`. `session`: a panel session of the tab's own. `shell`: what the
 * desktop client puts on the page. `answer(call)`: a made-up answer for a call ({ status, data }), or nothing to ask the
 * server. Duty's own timers are left out (the test asks when it wants); what is copied is kept in `copied`.
 */
async function openPage(t_, f, { session, language = 'en', shell = null, answer = null } = {}) {
  const url = `${f.origin}${PANEL}/app`
  const virtualConsole = new VirtualConsole()
  virtualConsole.on('jsdomError', error => { if (!/navigation/i.test(String(error?.message))) console.error(error) })
  const html = await (await fetch(url, { headers: { 'Accept-Language': language } })).text()
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole })
  const { window } = dom
  t_.onTestFinished(async () => { window.fetch = () => new Promise(() => {}); await new Promise(resolve => setTimeout(resolve, 450)); window.close() })
  const errors = [], calls = [], copied = []
  window.addEventListener('error', event => errors.push(String(event.error?.message || event.message)))
  window.HTMLDialogElement.prototype.showModal ??= function () { this.open = true }
  window.HTMLDialogElement.prototype.close ??= function () { this.open = false }
  window.CSS ??= { escape: value => String(value).replace(/["\\]/g, '\\$&') }
  window.Element.prototype.scrollIntoView = function () {}
  Object.defineProperty(window.navigator, 'languages', { configurable: true, value: [language] })
  Object.defineProperty(window.navigator, 'language', { configurable: true, value: language })
  Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { writeText: async text => { copied.push(String(text)) } } })
  window.fetch = (path, init) => {
    let body
    try { body = init?.body ? JSON.parse(init.body) : undefined } catch { body = init?.body }
    const call = { method: init?.method || 'GET', path: String(path).split('/api/').pop().split('?')[0], query: String(path).split('?')[1] || '', body }
    calls.push(call)
    return (async () => {
      const fake = answer && await answer(call)
      if (fake) return new Response(JSON.stringify(fake.data), { status: fake.status ?? 200, headers: { 'Content-Type': 'application/json' } })
      return fetch(new URL(path, url), init)
    })()
  }
  const realTimeout = window.setTimeout.bind(window), realInterval = window.setInterval.bind(window)
  window.setTimeout = (fn, ms, ...rest) => fn?.name === 'dutyTick' ? 0 : realTimeout(fn, ms, ...rest)
  window.setInterval = (fn, ms, ...rest) => ms === 5000 ? 0 : realInterval(fn, ms, ...rest)
  if (shell) window.__zhiyuanShell = shell
  if (session) window.sessionStorage.setItem('dazi-panel-session', session)
  const script = window.document.querySelector('script[nonce]').textContent
  window.eval(script.replace('  start()\n})()', '  Object.assign(window, { __panel: { state, I18N, show, renderSettings, refreshDuty, openNewMessage, openKbEntry, noticeUpdate, loadMessages } })\n  start()\n})()'))
  const doc = window.document, $ = id => doc.getElementById(id), panel = window.__panel
  await vi.waitFor(() => expect($('app').hidden).toBe(false), { timeout: 8000 })
  const button = (scope, text) => [...scope.querySelectorAll('button')].find(b => b.textContent.trim() === text)
  const type = (box, value) => { box.value = value; box.dispatchEvent(new window.Event('input', { bubbles: true })) }
  const settings = async (tab, ready) => {
    panel.state.settingsTab = tab
    panel.show('settings')
    await vi.waitFor(() => expect(ready()).toBeTruthy())
    return $('settings-content')
  }
  return { html, window, doc, $, panel, errors, calls, copied, button, type, settings, toasts: () => $('toast-host').textContent }
}

test('a newcomer sees the welcome card and the install guide in English; the words to paste are the English ones, and a switch draws both again in Chinese', async t_ => {
  const f = await openPanelFixture({ people: PEOPLE })
  t_.onTestFinished(f.close)
  const { session } = await f.webSignIn('dana')
  const page = await openPage(t_, f, { session })
  await vi.waitFor(() => expect(page.$('welcome-card')).not.toBeNull())
  const card = page.$('welcome-card')
  expect(card.querySelector('.onboard-kicker').textContent).toBe(en('panel.c.welcome.kickerNamed', { name: 'Dana Reyes' }))
  expect(card.querySelector('h2').textContent).toBe(en('panel.c.welcome.title'))
  expect(page.$('welcome-send').textContent).toBe(en('panel.c.welcome.send'))
  expect(page.button(card, en('panel.c.install.copyPrompt'))).toBeTruthy()
  // What is pasted to one's own AI: the English words, the package asked for in English, the home page; the commands
  // the same as in Chinese.
  const prompt = card.querySelector('.prompt-box').textContent.split('\n')
  expect(prompt[0]).toBe(en('common.install.prompt.intro'))
  expect(prompt[2]).toBe(`${en('common.install.prompt.download')}${f.origin}/api/auth/skill?lang=en`)
  expect(prompt.at(-1)).toBe(`${en('common.install.prompt.home')}${f.origin}/api/auth/login`)
  expect(prompt.join('\n')).toContain('python scripts/dazi.py hooks install --client claude')
  expect(card.textContent).not.toMatch(CJK)
  // Settings › Help › How to install Dazi: the guide, in English.
  const help = await page.settings('help', () => page.$('settings-content').querySelector('.settings-help-row'))
  expect([...help.querySelectorAll('.settings-help-row strong')].map(node => node.textContent)).toEqual([en('panel.c.help.install'), en('panel.c.help.news'), en('panel.c.help.report')])
  help.querySelector('.settings-help-row').click()
  await vi.waitFor(() => expect(page.$('install-guide')).not.toBeNull())
  const guide = () => page.$('install-guide')
  expect(page.$('chat-title').textContent).toBe(en('panel.c.help.install'))
  expect(guide().querySelector('h2').textContent).toBe(en('panel.c.install.title'))
  expect([...guide().querySelectorAll('.onboard-step h3')].map(node => node.textContent)).toEqual([en('panel.c.install.step1'), en('panel.c.install.step2'), en('panel.c.install.step3')])
  expect(page.$('install-guide-close').textContent).toBe(en('common.action.back'))
  expect(guide().textContent).not.toMatch(CJK)
  // The same guide in Chinese at once, with the package now asked for in Chinese.
  page.panel.I18N.setLocale('zh-CN', { setting: 'zh-CN' })
  expect(guide().querySelector('h2').textContent).toBe(zh('panel.c.install.title'))
  expect(page.$('chat-title').textContent).toBe(zh('panel.c.help.install'))
  const zhPrompt = guide().querySelector('.prompt-box').textContent.split('\n')
  expect(zhPrompt[0]).toBe(zh('common.install.prompt.intro'))
  expect(zhPrompt[2]).toBe(`${zh('common.install.prompt.download')}${f.origin}/api/auth/skill?lang=zh-CN`)
  page.$('install-guide-close').click()
  await vi.waitFor(() => expect(page.$('welcome-card')).not.toBeNull())
  expect(page.$('welcome-card').querySelector('h2').textContent).toBe(zh('panel.c.welcome.title'))
  expect(page.errors).toEqual([])
})

test('settings in English: a project made and listed, the account, the preferences and the apps; nothing Chinese of the page\'s own', async t_ => {
  const f = await openPanelFixture({ people: PEOPLE })
  t_.onTestFinished(f.close)
  const { session } = await f.webSignIn('dana')
  // Apps are a module of their own: answered here as a server that has them would answer.
  const app = { id: 'zya_0123456789abcdef', name: 'Release notices', description: 'Posts when a release goes out', status: 'active', mine: true, lastUsedAt: null }
  const answer = call => call.path === 'apps' ? { data: { apps: [app], admin: false } }
    : call.path === `apps/${app.id}/sends` ? { data: { sends: [{ createdAt: new Date().toISOString(), kind: 'notice', targets: [{ kind: 'user' }, { kind: 'user' }, { kind: 'group', name: 'Launch' }], summary: 'v2.4 is out', status: 'ok' }] } }
      : null
  const page = await openPage(t_, f, { session, answer })
  // Projects: the personal space, then a project made from here.
  let host = await page.settings('projects', () => page.$('settings-content').querySelector('.settings-lead'))
  expect(host.querySelector('.settings-lead span').textContent).toBe(en('panel.c.projects.lead'))
  expect(host.textContent).toContain(en('panel.c.projects.personal'))
  page.button(host, en('panel.c.projects.new')).click()
  const [name, client] = host.querySelectorAll('.settings-inline-form input')
  expect([name.placeholder, client.placeholder]).toEqual([en('panel.c.projects.name'), en('panel.c.projects.client')])
  page.type(name, 'Spring launch'); page.type(client, 'Riverside Bakery')
  page.button(host, en('panel.c.projects.create')).click()
  await vi.waitFor(() => expect(page.toasts()).toContain(en('panel.c.projects.created', { name: 'Spring launch' })))
  await vi.waitFor(() => expect(page.$('settings-content').textContent).toContain('Spring launch'))
  host = page.$('settings-content')
  const row = [...host.querySelectorAll('summary.settings-row')].find(node => node.textContent.includes('Spring launch'))
  expect(row.querySelector('.settings-row-main span').textContent).toBe(['Riverside Bakery', en('panel.c.projects.roleOwner'), en('panel.c.projects.members', { count: 1 })].join(' · '))
  // Opened, its members in English.
  row.click()
  await vi.waitFor(() => expect(row.parentElement.querySelector('.settings-sub-label')).not.toBeNull())
  expect(row.parentElement.querySelector('.settings-sub-label').textContent).toBe(en('panel.c.members.label'))
  expect(row.parentElement.textContent).toContain(en('panel.c.members.you'))
  expect(row.parentElement.querySelector('input[type="search"]').placeholder).toBe(en('panel.c.members.addPlaceholder'))
  // The account.
  host = await page.settings('account', () => page.$('settings-content').querySelector('.settings-account-avatar'))
  expect([...host.querySelectorAll('.settings-row-main strong')].map(node => node.textContent)).toEqual(['Dana Reyes', en('panel.c.account.card'), en('panel.c.account.assistants'), en('panel.c.account.password'), en('panel.c.account.signOut')])
  // A local account the panel is not told the login name of is a Dazi account.
  expect(host.querySelector('.settings-row-main span').textContent).toBe(en('panel.c.account.dazi'))
  expect(host.textContent).toContain(en('panel.c.account.assistantsNone'))
  // The preferences: the accent colour named in English, the default said so.
  host = await page.settings('preferences', () => page.$('settings-language'))
  const accentRow = [...host.querySelectorAll('.settings-row')].find(node => node.querySelector('.accent-pick'))
  expect(accentRow.querySelector('.settings-row-main span').textContent).toBe(en('panel.c.prefs.accentHintDefault', { color: en('panel.c.prefs.accentBlue') }))
  expect([...accentRow.querySelectorAll('.accent-pick button')].map(b => b.getAttribute('aria-label'))).toEqual(['Blue', 'Teal', 'Violet', 'Olive', 'Graphite'].map(color => en(`panel.c.prefs.accent${color}`)))
  expect([...host.querySelector('[aria-label="Appearance"]').querySelectorAll('button')].map(b => b.textContent)).toEqual([en('panel.c.prefs.themeAuto'), en('panel.c.prefs.themeLight'), en('panel.c.prefs.themeDark')])
  // The apps: the row, its tag and state, and what it sent, worded in English (a list of who it went to included).
  host = await page.settings('apps', () => page.$('settings-content').querySelector('.app-row'))
  expect(host.querySelector('.settings-lead span').textContent).toBe(en('panel.c.apps.lead'))
  expect(host.querySelector('.app-row .sender-tag').textContent).toBe(en('panel.c.apps.tag'))
  expect(host.querySelector('.app-row .settings-row-main > span').textContent).toBe(`Posts when a release goes out · ${en('panel.c.apps.neverUsed')}`)
  const details = host.querySelector('.app-row')
  details.open = true
  details.dispatchEvent(new page.window.Event('toggle'))
  await vi.waitFor(() => expect(details.textContent).toContain('v2.4 is out'))
  expect(details.textContent).toContain(`${en('panel.c.apps.kindNotice')} · ${new Intl.ListFormat('en', { type: 'conjunction' }).format([en('panel.c.apps.people', { count: 2 }), en('panel.c.apps.group', { name: 'Launch' })])} · v2.4 is out`)
  expect(page.button(details, en('panel.c.apps.copyBrief'))).toBeTruthy()
  // What a colleague who writes the program is handed: in English, the secret never in it.
  page.button(details, en('panel.c.apps.copyBrief')).click()
  await vi.waitFor(() => expect(page.copied).toHaveLength(1))
  expect(page.copied[0].split('\n')).toEqual([en('panel.c.apps.brief.name', { name: app.name }), en('panel.c.apps.brief.id', { id: app.id }), en('panel.c.apps.brief.secret'),
    en('panel.c.apps.brief.token', { url: `${f.origin}/api/kb-projects/apps/skill-api/v1/token` }), en('panel.c.apps.brief.send', { url: `${f.origin}/api/kb-projects/apps/skill-api/v1/messages` }), en('panel.c.apps.brief.docs')])
  // Nothing of the page's own is left in Chinese. What is: the name the server gave the personal space (the space's own
  // name), and Chinese named in its own words in the language row.
  const ownSpace = (await f.live()).find(project => project.client === '个人空间').name
  for (const tab of ['projects', 'account', 'preferences', 'apps']) {
    await page.settings(tab, () => page.$('settings-content').querySelector('.settings-row, .settings-lead'))
    await vi.waitFor(() => expect(page.$('settings-content').textContent).not.toContain(en('panel.c.common.loading')))
    expect([tab, page.$('settings-content').textContent.replaceAll(ownSpace, '').replaceAll(en('common.lang.zh-CN'), '')]).toEqual([tab, expect.not.stringMatching(CJK)])
  }
  expect(page.errors).toEqual([])
})

test('the desktop client\'s tab in English: levels, intervals and icons by their English names, the values written as they are', async t_ => {
  const f = await openPanelFixture({ people: PEOPLE })
  t_.onTestFinished(f.close)
  const { session } = await f.webSignIn('dana')
  const kept = { autostart: true, close_action: 'tray', shortcut: 'Alt+Shift+Space', handoff_agent: 'claude', island_enabled: true, notify_sound: true, clock_reminders: false, island_fun: true,
    notify_confirm: 'strong', notify_personal: 'normal', notify_other: 'silent', wake_enabled: true, wake_claude: true, wake_codex: true, wake_antigravity: false, wake_interval_secs: 60, wake_dry_run: false, icon: 'pill' }
  const written = []
  const shell = { clientSettings: {
    read: async () => ({ values: { ...kept }, platform: 'windows', version: '0.5.19', update: { status: 'downloading', version: '0.5.20', percent: 42 } }),
    write: async (key, value) => { written.push([key, value]); kept[key] = value },
    wake: async () => ({ enabled: true, paused: false, dry_run_forced: false, last_check_utc: '2026-11-29 12:00:00', seats: [], recent: [] }),
    checkUpdate: async () => {}, installUpdate: async () => {}, wakeNow: async () => {}, ready: async () => {},
  } }
  const page = await openPage(t_, f, { session, shell })
  const host = await page.settings('client', () => page.$('settings-content').querySelector('[data-client-setting="notify_confirm"]'))
  const seg = key => [...host.querySelector(`[data-client-setting="${key}"]`).querySelectorAll('button')].map(b => b.textContent)
  expect(seg('notify_confirm')).toEqual([en('panel.c.client.level.strong'), en('panel.c.client.level.normal'), en('panel.c.client.level.silent')])
  expect(seg('wake_interval_secs')).toEqual(['30 seconds', '1 minute', '2 minutes', '5 minutes'])
  expect(seg('icon')).toEqual(['Island', 'Folded note', 'Lidded box', 'Twin crystals'])
  expect(host.querySelector('#client-settings-about .settings-row-main').textContent).toBe(`${en('panel.c.client.update.current', { version: '0.5.19' })}${en('panel.c.client.update.downloadingPct', { version: '0.5.20', percent: '42%' })}`)
  expect(host.textContent).toContain(en('panel.c.client.shortcutHint', { keys: `Alt + Shift + ${en('panel.c.client.key.space')}` }))
  // Picking is writing the value the client knows, whatever the words.
  host.querySelector('[data-client-setting="notify_other"]').querySelector('button').click()
  await vi.waitFor(() => expect(written).toEqual([['notify_other', 'strong']]))
  expect(page.$('settings-content').textContent).not.toMatch(CJK)
  expect(page.errors).toEqual([])
})

test('duty in English: the pill, the first card, the card before pasting and the sentence that starts it; the card is drawn again in Chinese while it is up', async t_ => {
  const f = await openPanelFixture({ people: PEOPLE, duty: async () => ({ allowed: async () => true }) })
  t_.onTestFinished(f.close)
  const { session } = await f.webSignIn('dana')
  const page = await openPage(t_, f, { session })
  const pill = page.$('duty-pill'), card = page.$('duty-card')
  await vi.waitFor(() => expect(pill.hidden).toBe(false))
  expect(pill.textContent).toBe(`${en('panel.c.duty.pillOff')}${en('panel.c.duty.beta')}`)
  expect(pill.getAttribute('aria-label')).toBe(en('panel.c.duty.pill.off'))
  // The first time: who, what, how the person is reached, and the limit this AI would or would not have.
  pill.click()
  await vi.waitFor(() => expect(card.hidden).toBe(false))
  expect(card.querySelector('strong').textContent).toBe(`${en('panel.c.duty.card.title')}${en('panel.c.duty.beta')}`)
  expect([...card.querySelectorAll('dt')].map(node => node.textContent)).toEqual([en('panel.c.duty.card.who'), en('panel.c.duty.card.what'), en('panel.c.duty.card.unsure')])
  expect([...card.querySelectorAll('dd')].map(node => node.textContent)).toEqual(['Claude', en('panel.c.duty.card.takes'), en('panel.c.duty.card.unsureHow')])
  expect(card.querySelector('p').textContent).toBe(en('panel.c.duty.card.ungated', { who: 'Claude' }))
  // Started from a browser: the card that says what pasting leaves open, before anything is copied.
  page.button(card, en('panel.c.duty.card.begin')).click()
  await vi.waitFor(() => expect(card.querySelector('strong')?.textContent).toBe(en('panel.c.duty.open.title')))
  expect([...card.querySelectorAll('p')].map(node => node.textContent)).toEqual([en('panel.c.duty.open.web'), en('panel.c.duty.openRisk')])
  expect(pill.textContent).toBe(en('panel.c.duty.pillStarting'))
  expect(page.copied).toEqual([])
  // The language changes while the card waits: the same card, in Chinese, with the same two choices.
  page.panel.I18N.setLocale('zh-CN', { setting: 'zh-CN' })
  expect(card.hidden).toBe(false)
  expect([card.querySelector('strong').textContent, ...[...card.querySelectorAll('p')].map(node => node.textContent)]).toEqual([zh('panel.c.duty.open.title'), zh('panel.c.duty.open.web'), zh('panel.c.duty.openRisk')])
  expect([...card.querySelectorAll('button')].map(b => b.textContent)).toEqual([zh('panel.c.duty.notNow'), zh('panel.c.duty.open.go')])
  expect(pill.textContent).toBe(zh('panel.c.duty.pillStarting'))
  // Back in English, 「Continue」 copies the English sentence; the Skill and its hooks take it as they take the Chinese one.
  page.panel.I18N.setLocale('en', { setting: 'en' })
  page.button(card, en('panel.c.duty.open.go')).click()
  await vi.waitFor(() => expect(page.copied).toEqual([en('panel.c.duty.phrase')]))
  expect(page.copied).toEqual(['Start Dazi duty'])
  await vi.waitFor(() => expect(page.doc.querySelector('.duty-toast span')?.textContent).toBe(en('panel.c.duty.copiedNote')))
  expect(page.doc.querySelector('.duty-toast code').textContent).toBe('Start Dazi duty')
  // The agent takes it: the pill, the line under it and the record, in English.
  const me = { kind: 'user', id: PEOPLE.dana.id, name: PEOPLE.dana.name }
  await f.duty.start(me, { agent: 'claude', session: 'duty-en', requestId: 'r-duty-en', gated: true })
  await page.panel.refreshDuty()
  await vi.waitFor(() => expect(pill.textContent).toBe(en('panel.c.duty.pillOn')))
  expect(page.toasts()).toContain(en('panel.c.duty.started', { who: 'Claude' }))
  expect(page.$('duty-line').textContent).toBe(`${en('panel.c.duty.onDuty', { who: 'Claude' })}${en('panel.c.duty.repliedCount', { count: 0 })}`)
  const log = await page.settings('duty', () => page.$('settings-content').querySelector('.duty-log'))
  expect(log.querySelector('.duty-beta-note').textContent).toBe(`${en('panel.c.duty.beta')}${en('panel.c.duty.betaNote')}`)
  expect(log.querySelector('.settings-lead span').textContent).toBe(en('panel.c.duty.page.on', { who: 'Claude' }))
  expect([...log.querySelectorAll('.settings-lead .seg button')].map(b => b.textContent)).toEqual([en('panel.c.duty.tab.log'), en('panel.c.duty.tab.rules')])
  expect(log.textContent).toContain(en('panel.c.duty.page.empty'))
  // The rules: the server's own sections as they are, the page's words around them in English.
  page.panel.state.dutyTab = 'rules'
  await page.panel.renderSettings('duty')
  const rules = page.$('settings-content')
  await vi.waitFor(() => expect(rules.querySelector('.duty-rule-locked')).not.toBeNull())
  expect(rules.querySelector('.settings-lead span').textContent).toBe(en('panel.c.duty.rules.lead'))
  expect(rules.querySelector('.duty-rule-head .duty-tag').textContent).toBe(en('panel.c.duty.rules.locked'))
  expect([...rules.querySelector('[aria-label="Remind me when I haven\'t replied for"]').querySelectorAll('button')].map(b => b.textContent)).toEqual(['15 minutes', '30 minutes', '1 hour', en('panel.c.duty.rules.noRemind')])
  expect(page.errors).toEqual([])
})

test('the knowledge base in English: a personal space by its English name, kinds shown in English and stored as they are, and an edit that outlasts a switch', async t_ => {
  const uriOf = space => `viking://resources/客户/个人空间/${space.name}/沉淀/2026-11-26_Launch checklist`
  let space = null
  const kinds = [], texts = new Map()
  const context = {
    keepFile: async () => { throw Object.assign(new Error('not kept here'), { statusCode: 503 }) },
    myNotes: async scope => ({ entries: space && scope.project.id === space.id ? [{ uri: uriOf(space), title: 'Launch checklist', date: '2026-11-26', directory: '', kind: '决策', author: 'Dana Reyes', mine: true }] : [], truncated: false, all: true }),
    browse: async (scope, { uri } = {}) => ({ uri: uri ?? `viking://resources/客户/个人空间/${scope.project.name}`, abstract: '', entries: [] }),
    read: async (scope, { uri }) => ({ uri, content: texts.get(uri) ?? '# Launch checklist\n\nWho signs off the copy' }),
    noteContent: async (scope, uri) => ({ uri, title: 'Launch checklist', content: texts.get(uri) ?? '# Launch checklist\n\nWho signs off the copy', tags: ['kind=决策'], editable: true, rev: 'r1', editBlocked: '' }),
    updateNote: async (scope, uri, input) => { texts.set(uri, input.content); return { uri, title: 'Launch checklist', content: input.content, editable: true, rev: 'r2', editBlocked: '' } },
    setNoteKind: async (scope, uri, kind) => { kinds.push(kind); return { uri, kind } },
  }
  const f = await openPanelFixture({ people: PEOPLE, context })
  t_.onTestFinished(f.close)
  const { session } = await f.webSignIn('dana')
  space = (await f.live()).find(project => project.client === '个人空间')
  const page = await openPage(t_, f, { session })
  page.panel.show('files')
  // The tree: the space at the top, named in English.
  await vi.waitFor(() => expect(page.$('tree').querySelector('.kb-row.is-root')).not.toBeNull())
  expect(page.$('tree').querySelector('.kb-row.is-root .kb-row-title').textContent).toBe(en('panel.c.kb.personalSpace'))
  expect(page.$('tree-detail').querySelector('strong').textContent).toBe(en('panel.c.kb.reader.pick'))
  // What I stored: the kind and the space in English, the date the English way.
  page.$('mode-mine').click()
  await vi.waitFor(() => expect(page.$('tree').querySelector('.kb-row-meta')).not.toBeNull())
  expect(page.$('tree').querySelector('.kb-row-meta').textContent).toBe([en('panel.c.kb.kind.decision'), en('panel.c.kb.personalSpace'), new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', ...(new Date().getFullYear() === 2026 ? {} : { year: 'numeric' }) }).format(new Date(2026, 10, 26))].join(' · '))
  expect(page.$('file-count').textContent).toBe(en('panel.c.kb.mine.count', { count: 1 }))
  // The reader: where it is kept and what it is, in English.
  await page.panel.openKbEntry({ key: `${space.id}::${uriOf(space)}`, projectId: space.id, uri: uriOf(space), title: 'Launch checklist', useFilesRead: true })
  const reader = () => page.$('tree-detail')
  await vi.waitFor(() => expect(reader().querySelector('.kb-doc-title')?.textContent).toBe('Launch checklist'))
  expect(reader().querySelector('.kb-doc-meta').textContent).toBe([en('panel.c.kb.personalSpace'), en('panel.c.kb.kind.decision'), 'Nov 26, 2026', 'Dana Reyes'].join(' · '))
  expect(reader().querySelector('.kb-crumbs').getAttribute('aria-label')).toBe(en('panel.c.kb.reader.where'))
  // Filed under another kind from the chips: the chips are English, what is stored is the kind's own name.
  page.button(reader(), en('panel.c.kb.reader.classify')).click()
  const choices = () => [...reader().querySelectorAll('.kb-classify-chip')]
  const labels = keys => keys.map(kind => en(`panel.c.kb.kind.${kind}`))
  expect(choices().map(chip => chip.textContent)).toEqual(labels(['decision', 'requirements', 'rejected', 'trend']))
  page.button(reader(), en('panel.c.kb.kind.norm')).click()
  const chips = choices()
  expect(chips.map(chip => chip.textContent)).toEqual(labels(['brief', 'review', 'sop', 'practice', 'project', 'manual', 'template', 'preference', 'boundary']))
  chips.find(chip => chip.textContent === en('panel.c.kb.kind.preference')).click()
  await vi.waitFor(() => expect(kinds).toEqual(['偏好']))
  await vi.waitFor(() => expect(page.toasts()).toContain(en('panel.c.kb.reader.classified', { kind: en('panel.c.kb.kind.preference') })))
  // An edit in English, then the language changes under it: the text typed stays, the editor speaks Chinese.
  reader().querySelector('#kb-btn-edit').click()
  await vi.waitFor(() => expect(page.$('kb-edit-body')).not.toBeNull())
  expect(page.$('kb-edit-dirty').textContent).toBe(en('panel.c.kb.edit.editing'))
  expect(reader().querySelector('.kb-editor-hint').textContent).toBe(en('panel.c.kb.edit.keys'))
  page.type(page.$('kb-edit-body'), '# Launch checklist\n\nDana signs off the copy')
  expect(page.$('kb-edit-dirty').textContent).toBe(en('panel.c.kb.edit.dirty'))
  page.panel.I18N.setLocale('zh-CN', { setting: 'zh-CN' })
  expect(page.$('kb-edit-body').value).toBe('# Launch checklist\n\nDana signs off the copy')
  expect(page.$('kb-edit-dirty').textContent).toBe(zh('panel.c.kb.edit.dirty'))
  expect(page.$('kb-edit-save').textContent).toBe(zh('common.action.save'))
  expect(page.$('tree').querySelector('.kb-row-meta').textContent.startsWith(`${zh('panel.c.kb.kind.preference')} · ${zh('panel.c.kb.personalSpace')} · `)).toBe(true)
  page.$('kb-edit-save').click()
  await vi.waitFor(() => expect(page.toasts()).toContain(zh('panel.c.kb.edit.saved')))
  expect(texts.get(uriOf(space))).toBe('# Launch checklist\n\nDana signs off the copy')
  expect(page.errors).toEqual([])
})

test('the new-message dialog and the directory in English; a switch while the dialog is open keeps the draft and what was picked', async t_ => {
  const f = await openPanelFixture({ people: PEOPLE })
  t_.onTestFinished(f.close)
  await f.webSignIn('lee')
  const { session } = await f.webSignIn('dana')
  const page = await openPage(t_, f, { session })
  // The directory: nobody is in a department here, so everyone is under 「Other people」.
  page.panel.show('directory')
  await vi.waitFor(() => expect(page.$('directory-list').querySelector('h3')).not.toBeNull())
  expect(page.$('directory-list').querySelector('h3').textContent).toBe(`${en('panel.c.dir.others')} · 2`)
  const pick = page.$('directory-list').querySelector('.select-person')
  expect(pick.getAttribute('aria-label')).toBe(en('panel.c.dir.select', { name: 'Lee Park' }))
  pick.click()
  expect(page.$('directory-selection-count').textContent).toBe(en('panel.c.dir.selected', { count: 1 }))
  // The dialog: what it is (a message, or a job to report back on), who it goes to, and the button that sends it.
  page.panel.openNewMessage([{ id: PEOPLE.lee.id, name: 'Lee Park' }])
  const dialog = page.$('new-message-dialog')
  expect(dialog.open).toBe(true)
  const kinds = () => [...page.$('new-kind-host').querySelectorAll('button')].map(b => `${b.textContent}:${b.getAttribute('aria-pressed')}`)
  expect(kinds().slice(0, 2)).toEqual([`${en('panel.c.compose.kindMessage')}:true`, `${en('panel.c.compose.kindTask')}:false`])
  expect(page.$('recipient-field-label').textContent).toBe(en('panel.c.compose.recipients'))
  expect(page.$('new-message-send').textContent).toBe(en('common.action.send'))
  page.$('new-kind-host').querySelectorAll('button')[1].click()
  expect(page.$('new-message-send').textContent).toBe(en('panel.c.compose.sendTask'))
  page.$('new-body').value = 'Check the launch copy by Friday'
  // The language changes with the dialog open: the same choices in Chinese, the task still picked, the text still there.
  page.panel.I18N.setLocale('zh-CN', { setting: 'zh-CN' })
  expect(kinds().slice(0, 2)).toEqual([`${zh('panel.c.compose.kindMessage')}:false`, `${zh('panel.c.compose.kindTask')}:true`])
  expect(page.$('new-message-send').textContent).toBe(zh('panel.c.compose.sendTask'))
  expect(page.$('new-body').value).toBe('Check the launch copy by Friday')
  expect(page.$('directory-selection-count').textContent).toBe(zh('panel.c.dir.selected', { count: 1 }))
  dialog.close()
  expect(page.errors).toEqual([])
})

test('a newer panel is out: the note says what changed in the viewer\'s language, from both languages the server hands out, and follows a switch', async t_ => {
  const f = await openPanelFixture({ people: PEOPLE })
  t_.onTestFinished(f.close)
  const { session } = await f.webSignIn('dana')
  const written = JSON.parse(await readFile(new URL('../server/skill-assets/panel-news.json', import.meta.url), 'utf8')).notes
  const served = (await f.call(session, 'GET', 'changes')).data.panel
  expect(served.notes).toEqual(written)
  const page = await openPage(t_, f, { session })
  // A version heard twice running is a newer page.
  const newer = { ...served, version: 'f00dfeedbeef' }
  page.panel.noticeUpdate(newer); page.panel.noticeUpdate(newer)
  const note = () => page.$('update-notice')
  expect(note().querySelector('strong').textContent).toBe(en('panel.c.news.title'))
  expect([...note().querySelectorAll('li')].map(node => node.textContent)).toEqual(written.map(line => line.en))
  expect([...note().querySelectorAll('button')].map(b => b.textContent)).toEqual([en('panel.c.news.later'), en('panel.c.news.reload')])
  page.panel.I18N.setLocale('zh-CN', { setting: 'zh-CN' })
  expect(note().querySelector('strong').textContent).toBe(zh('panel.c.news.title'))
  expect([...note().querySelectorAll('li')].map(node => node.textContent)).toEqual(written.map(line => line['zh-CN']))
  // Put away, it does not come back for that version.
  page.button(note(), zh('panel.c.news.later')).click()
  expect(note()).toBeNull()
  page.panel.noticeUpdate(newer)
  expect(note()).toBeNull()
  expect(page.errors).toEqual([])
})
