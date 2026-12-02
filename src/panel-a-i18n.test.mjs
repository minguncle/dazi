// @vitest-environment node
// The panel's words, batch A (docs/i18n.md): the frame of the page, messages and the conversation with one person,
// attachments, the input box, the lists and the hand-over to one's AI. The Chinese the page has always shown is
// checked by the tests that were there, which fix zh-CN; these check the same parts in English (English words, not a
// key and not the Chinese), and that a change of language draws them again. People's names and words stay as written.
import { expect, test, vi } from 'vitest'
import { JSDOM, VirtualConsole } from 'jsdom'
import { openPanelFixture, PANEL } from './panel-open-fixture.mjs'
import { panelTemplate, t } from './test/i18n.mjs'

const PEOPLE = { lin: { id: 'u-lin', name: '林晓' }, chen: { id: 'u-chen', name: '陈屿' } }
// A case opens a real page or two, about a second each, and the gate's machines are slower.
vi.setConfig({ testTimeout: 30000 })
const HAN = /[\u4e00-\u9fff]/
const en = (key, params) => t('en', key, params)

async function world(t_) {
  const f = await openPanelFixture({ people: PEOPLE })
  t_.onTestFinished(f.close)
  return f
}

/** The real page in a browser whose language is `language`, with a panel session of the tab's own. */
async function openPage(t_, f, { session, language = 'en-US' }) {
  const url = `${f.origin}${PANEL}/app`
  const virtualConsole = new VirtualConsole()
  virtualConsole.on('jsdomError', error => { if (!/navigation/i.test(String(error?.message))) console.error(error) })
  const html = await (await fetch(url, { headers: { 'Accept-Language': language } })).text()
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole })
  const { window } = dom
  t_.onTestFinished(async () => { window.fetch = () => new Promise(() => {}); await new Promise(resolve => setTimeout(resolve, 450)); window.close() })
  const errors = [], copied = []
  window.addEventListener('error', event => errors.push(String(event.error?.message || event.message)))
  window.HTMLDialogElement.prototype.showModal ??= function () { this.open = true }
  window.HTMLDialogElement.prototype.close ??= function () { this.open = false }
  window.CSS ??= { escape: value => String(value).replace(/["\\]/g, '\\$&') }
  window.Element.prototype.scrollIntoView = function () {}
  Object.defineProperty(window.navigator, 'languages', { configurable: true, value: [language] })
  Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { writeText: async text => { copied.push(text) } } })
  window.fetch = (path, init) => fetch(new URL(path, url), init)
  const realInterval = window.setInterval.bind(window)
  window.setInterval = (fn, ms, ...rest) => ms === 5000 ? 0 : realInterval(fn, ms, ...rest)
  window.sessionStorage.setItem('potluck-panel-session', session)
  const script = window.document.querySelector('script[nonce]').textContent
  window.eval(script.replace('  start()\n})()', '  Object.assign(window, { __panel: { state, I18N, loadMessages, openConversation, show } })\n  start()\n})()'))
  const doc = window.document, $ = id => doc.getElementById(id)
  await vi.waitFor(() => expect($('app').hidden).toBe(false), { timeout: 8000 })
  const type = (box, value) => { box.value = value; box.dispatchEvent(new window.Event('input', { bubbles: true })) }
  const toasts = () => [...$('toast-host').children].map(node => node.textContent)
  const item = text => [...$('message-detail').querySelectorAll('.msg-item')].find(node => node.textContent.includes(text))
  return { window, doc, $, panel: window.__panel, errors, copied, type, toasts, item }
}

/** The page from disk, in `locale`, its script run but not started: the functions that draw are handed out to call. */
async function livePage(t_, locale) {
  const html = (await panelTemplate({ locale }))
    .replaceAll('__NONCE__', 'n').replaceAll('__AVATARS__', 'v').replaceAll('__REACTIONS__', 'v').replaceAll('__PANEL_VERSION__', 'v').replaceAll('__TAB_ICONS__', '')
  const dom = new JSDOM(html, { url: 'http://127.0.0.1/app', runScripts: 'outside-only', pretendToBeVisual: true })
  t_.onTestFinished(() => dom.window.close())
  const { window } = dom
  window.fetch = async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
  window.Element.prototype.scrollIntoView ??= function () {}
  window.CSS ??= { escape: value => String(value).replace(/["\\]/g, '\\$&') }
  const exposed = 'state, I18N, renderCard, withCardForm, parseMessageLayers, getSettledTimelineNote, renderMissionCard, renderRichBodyNodes, chatPlain, renderChatBody, renderAttachList, renderMessagePillsBlock, formatComposerFileName, syncNotifyMenu, renderTrayFileTag, attachLimitText, renderAiAppendixBlock, renderQuoteBlock, renderPatLine, renderDmItems, putDecision'
  const script = window.document.querySelector('script[nonce]').textContent
  window.eval(script.replace('  start()\n})()', `  Object.assign(window, { ${exposed} })\n})()`))
  return { window, document: window.document }
}

test('the frame of the panel comes in English: menu, tabs, filters, dialogs and the sign-in screen, and none of it is left in Chinese', async t_ => {
  const f = await world(t_)
  const html = await (await fetch(`${f.origin}${PANEL}/app`, { headers: { 'Accept-Language': 'en-US,en;q=0.8' } })).text()
  expect(html).toContain('<html lang="en"')
  expect(html).toContain('<title data-i18n="common.brand.name">Potluck</title>')
  // Everything before the script, its words and its attributes. The duty pill alone is drawn by its own code (in the
  // settings › duty part of the page) before it is ever shown.
  const frame = html.slice(html.indexOf('<body>'), html.indexOf('<script nonce=')).replace(/<button id="duty-pill"[^>]*>[^<]*<\/button>/, '')
  expect(frame.match(/[\u4e00-\u9fff]+/g)).toBeNull()
  const { document } = new JSDOM(html).window
  const texts = selector => [...document.querySelectorAll(selector)].map(node => node.textContent)
  expect(texts('#profile-menu button')).toEqual(['Settings', 'Switch between light and dark', 'Edit my agent card', 'Sync latest messages', 'Turn on notifications', 'Send a log', 'Sign out'])
  expect(texts('#side-filters .side-filter-btn')).toEqual(['All', 'Unread', 'Tasks'])
  expect(texts('.nav-links button')).toEqual(['Chats', 'People', 'Library'])
  expect(texts('#settings-tabs button')).toEqual(['Projects & members', 'Account', 'Apps', `${en('panel.a.shell.settings.duty')}${en('panel.a.shell.beta')}`, 'Preferences', 'Desktop app', 'Help'])
  expect(document.getElementById('gate-text').textContent).toBe('This link has already been used or has expired.')
  expect(document.getElementById('gate-login').textContent).toBe('Sign in')
  expect(document.getElementById('conversation-search').getAttribute('placeholder')).toBe('Search people, groups or messages…')
  expect(document.getElementById('sidebar-search-toggle').getAttribute('aria-label')).toBe(t('en', 'common.action.search'))
  expect(document.getElementById('report-note').getAttribute('placeholder')).toBe(en('panel.a.report.notePlaceholder'))
  expect(document.querySelector('#report-dialog .foot').textContent).toBe(`${t('en', 'common.action.cancel')}Send`)
  expect(document.getElementById('lightbox-prev').getAttribute('aria-label')).toBe('Previous')
  expect(document.querySelector('#new-agent option[value=""]').textContent).toBe(en('panel.a.dialog.new.agentAny'))
  // The same page for a Chinese browser has the words it always had.
  const zh = new JSDOM(await (await fetch(`${f.origin}${PANEL}/app`, { headers: { 'Accept-Language': 'zh-CN' } })).text()).window.document
  expect([...zh.querySelectorAll('#profile-menu button')].map(node => node.textContent)).toEqual(['设置', '切换深浅色外观', '编辑我的 Agent 名片', '同步最新消息', '开启消息通知', '提交日志', '退出登录'])
  expect(zh.getElementById('conversation-search').getAttribute('placeholder')).toBe('搜索联系人、群聊或消息…')
})

test('a conversation with a colleague in English: what each message says of itself, the buttons to answer it, the right-click menu and the reply box', async t_ => {
  const f = await world(t_)
  const lin = (await f.webSignIn('lin')).session, chen = (await f.webSignIn('chen')).session
  await f.identity.setLocale(PEOPLE.lin.id, 'en')
  await f.call(chen, 'POST', 'messages', { to: PEOPLE.lin.id, body: '周五前把评审材料发我', kind: 'task' })
  await f.call(lin, 'POST', 'messages', { to: PEOPLE.chen.id, body: '收到，我先看下议程' })
  const page = await openPage(t_, f, { session: lin })
  expect(page.doc.documentElement.lang).toBe('en')
  await page.panel.openConversation(PEOPLE.chen.id)
  await vi.waitFor(() => expect(page.item('周五前把评审材料发我')).toBeTruthy())
  const incoming = () => page.item('周五前把评审材料发我')
  // The task from the colleague waits for a report, with the buttons to give one.
  expect(incoming().querySelector('.msg-meta .msg-status').textContent).toBe('Report needed')
  const strip = () => [...incoming().querySelectorAll('.action-whisper button')].map(b => b.textContent.trim())
  expect(strip()).toEqual(['Reply', 'Send to AI', 'Done', 'Decline'])
  // What I sent has not been read yet; the box below names whom a message goes to.
  expect(page.item('收到，我先看下议程').querySelector('.msg-meta .msg-status').textContent).toBe('Unread')
  expect(page.$('conversation-input').placeholder).toBe('Message 陈屿…')
  // Apart from people's names and words, the conversation is English.
  const shown = page.$('message-detail').textContent.replace('周五前把评审材料发我', '').replace('收到，我先看下议程', '').replaceAll('陈屿', '').replaceAll('林晓', '')
  expect(shown).not.toMatch(HAN)
  // The right-click menu: its lines, and copying says so.
  incoming().dispatchEvent(new page.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 200 }))
  const lines = [...page.$('msg-context-menu').querySelectorAll('.ctx-item')]
  expect(lines.map(b => b.textContent)).toEqual(expect.arrayContaining(['Reply', 'Copy text', 'Send to AI']))
  expect(lines.map(b => b.textContent).join(' ')).not.toMatch(HAN)
  expect(page.$('msg-context-menu').getAttribute('aria-label')).toBe('Message actions')
  lines.find(b => b.textContent === 'Copy text').click()
  await vi.waitFor(() => expect(page.toasts()).toContain('Text copied'))
  expect(page.copied).toEqual(['周五前把评审材料发我'])
  // Replying: the box says whom it answers and what an empty answer does; sending it closes the task.
  ;[...incoming().querySelectorAll('.action-whisper button')].find(b => b.textContent.trim() === 'Reply').click()
  const box = incoming().querySelector('.inline-reply-input')
  expect(box.placeholder).toBe('Reply to 陈屿 (blank closes it)…')
  expect(incoming().querySelector('.inline-btn.send').textContent).toBe('Done')
  page.type(box, '好的，周四给你')
  expect(incoming().querySelector('.inline-btn.send').textContent).toBe('Send')
  incoming().querySelector('.inline-btn.send').click()
  await vi.waitFor(() => expect(page.toasts()).toContain('Replied and closed.'))
  await vi.waitFor(() => expect(incoming().querySelector('.msg-meta .msg-status').textContent).toBe('Handled'))
  const answer = [...page.$('message-detail').querySelectorAll('.msg-item.mine')].find(node => node.textContent.includes('好的，周四给你'))
  expect(answer.querySelector('.msg-status').textContent).toBe('Replied and closed')
  expect(answer.querySelector('.quote-who').textContent).toBe('Reply to 陈屿')
  expect(page.errors).toEqual([])
})

test('what an AI sent in a conversation says whose AI sent it beside the time, in English and in Chinese; what a person wrote says nothing of it, and what a duty answered only AI replied', async t_ => {
  const { window } = await livePage(t_, 'en')
  window.state.me = { id: 'u-lin', name: '林晓' }
  window.state.decisionsOn = true
  const at = minute => `2026-12-01T01:${String(minute).padStart(2, '0')}:00.000Z`
  // Rows as the server sends them to 林晓 (messages.mjs, view): 陈屿's to her, which she has read; hers to 陈屿, not read yet.
  const theirs = (id, minute, more = {}) => ({ id, kind: 'message', state: 'read', from: '陈屿', to: '林晓', fromId: 'u-chen', toId: 'u-lin', mine: false, read: true,
    body: `${id} 的正文`, attachments: [], sentAt: at(minute), reactions: [], receipt: { total: 1, acked: 1, mine: 'human', canAck: false, people: [{ id: 'u-lin', name: '林晓', by: 'human', at: at(minute) }] }, ...more })
  const mine = (id, minute, more = {}) => ({ id, kind: 'message', state: 'unread', from: '林晓', to: '陈屿', fromId: 'u-lin', toId: 'u-chen', mine: true, read: false,
    body: `${id} 的正文`, attachments: [], sentAt: at(minute), reactions: [], receipt: { total: 1, acked: 0, canAck: false, people: [{ id: 'u-chen', name: '陈屿', by: null }] }, ...more })
  // What a duty answered carries the duty's mark and the message it answers.
  const duty = replyToId => ({ fromAgent: 'claude', marks: { duty: { id: 'duty-1', item: 'item-1', agent: 'claude' } }, replyToId })
  const rows = [
    theirs('their-ai', 1, { fromAgent: 'codex' }),
    theirs('their-own', 2),
    theirs('their-duty', 3, duty('my-own')),
    mine('my-ai', 4, { fromAgent: 'claude', kind: 'task', task: 't-1', canClose: true }),
    mine('my-own', 5),
    mine('my-duty', 6, duty('their-own')),
    // A job her Claude handed to her own Codex: where the name goes, it already says which AI it came from.
    { id: 'to-self', kind: 'task', state: 'unread', from: '林晓', to: '林晓', fromId: 'u-lin', toId: 'u-lin', mine: true, read: false, toSelf: true, fromAgent: 'claude', toAgent: 'codex',
      body: 'to-self 的正文', attachments: [], sentAt: at(7), task: 't-2', taskId: 't-2', canClose: true },
    // A decision each one's AI asked for: its card, with the same words beside the time.
    theirs('their-decision', 8, { kind: 'task', fromAgent: 'codex', decision: { id: 'd-their' }, taskId: 't-3' }),
    mine('my-decision', 9, { kind: 'task', fromAgent: 'claude', decision: { id: 'd-mine' }, task: 't-4' }),
  ]
  const decision = (id, more) => ({ id, question: '周五团建去哪？', detail: '', multi: false, options: [{ n: 1, label: '爬山', note: '' }, { n: 2, label: '聚餐', note: '' }],
    target: 'people', group: null, state: 'open', dueAt: null, createdAt: at(8), closedAt: null, closedBy: null, conclusion: '', concludedAt: null,
    total: 1, voted: 0, results: false, canClose: false, canConclude: false, canNudge: false, nudgeAfter: null, ballots: [], pending: [], ...more })
  window.putDecision(decision('d-their', { from: { id: 'u-chen', name: '陈屿', agent: 'codex' }, messageId: 'their-decision', isOwner: false, expected: true, canVote: true, mine: { choices: null, reason: '', at: null, by: null, agent: null } }))
  window.putDecision(decision('d-mine', { from: { id: 'u-lin', name: '林晓', agent: 'claude' }, messageId: 'my-decision', isOwner: true, expected: false, canVote: false, mine: null }))
  window.state.inbox = rows.filter(m => !m.mine || m.toSelf)
  window.state.sent = rows.filter(m => m.mine)
  const drawn = () => {
    const nodes = window.renderDmItems(rows)
    // The words are on the page, in the line with the time: a screen reader reads them with it.
    for (const node of nodes) expect(node.querySelector('.msg-meta .msg-status')?.closest('[aria-hidden="true"]') ?? null).toBeNull()
    return Object.fromEntries(nodes.map(node => [node.dataset.domId.replace(/^msg:/, ''), {
      author: node.querySelector('.msg-meta .msg-author')?.textContent ?? null,
      status: node.querySelector('.msg-meta .msg-status')?.textContent ?? null,
      tags: [...node.querySelectorAll('.msg-meta .duty-tag')].map(tag => tag.textContent),
    }]))
  }
  // The other person's AI and one's own say whose they are; what someone wrote by hand says nothing, what a duty answered
  // only AI replied, and a hand-over to one's own AI only where it came from.
  expect(drawn()).toEqual({
    'their-ai': { author: '陈屿', status: "Sent by 陈屿's Codex", tags: [] },
    'their-own': { author: '陈屿', status: null, tags: [] },
    'their-duty': { author: '陈屿', status: null, tags: ['AI replied'] },
    'my-ai': { author: null, status: 'Sent by my Claude · Task · Unread', tags: [] },
    'my-own': { author: null, status: 'Unread', tags: [] },
    'my-duty': { author: null, status: 'Unread', tags: ['AI replied'] },
    'to-self': { author: 'Handed over from Claude', status: null, tags: [] },
    'their-decision': { author: '陈屿', status: "Sent by 陈屿's Codex · Your call", tags: [] },
    'my-decision': { author: null, status: 'Sent by my Claude · Decision · Sent to 陈屿', tags: [] },
  })
  window.I18N.setLocale('zh-CN')
  expect(drawn()).toEqual({
    'their-ai': { author: '陈屿', status: '由陈屿的 Codex 发出', tags: [] },
    'their-own': { author: '陈屿', status: null, tags: [] },
    'their-duty': { author: '陈屿', status: null, tags: ['AI 代回'] },
    'my-ai': { author: null, status: '由我的 Claude 发出 · 任务 · 未读', tags: [] },
    'my-own': { author: null, status: '未读', tags: [] },
    'my-duty': { author: null, status: '未读', tags: ['AI 代回'] },
    'to-self': { author: '自 Claude 交接', status: null, tags: [] },
    'their-decision': { author: '陈屿', status: '由陈屿的 Codex 发出 · 请你拍板', tags: [] },
    'my-decision': { author: null, status: '由我的 Claude 发出 · 决策 · 发给 陈屿', tags: [] },
  })
})

test('on the real page, what each one\'s AI sent in a conversation says whose it was, in English and again in Chinese once the language changes', async t_ => {
  const f = await world(t_)
  const lin = (await f.webSignIn('lin')).session, chen = (await f.webSignIn('chen')).session
  await f.identity.setLocale(PEOPLE.lin.id, 'en')
  // What an AI sends goes through the Skill, which says which AI it is (potluck.py send); the rest is typed in the panel.
  const as = person => ({ principal: { kind: 'user', id: person.id, name: person.name, role: 'member' } })
  await f.messages.send(as(PEOPLE.chen), { to: PEOPLE.lin.id, body: '排期表我让 Codex 更新好了', fromAgent: 'codex' })
  await f.call(chen, 'POST', 'messages', { to: PEOPLE.lin.id, body: '这条是陈屿自己写的' })
  await f.messages.send(as(PEOPLE.lin), { to: PEOPLE.chen.id, body: '预算表 Claude 帮你核过了，周五前看一下', kind: 'task', fromAgent: 'claude' })
  await f.call(lin, 'POST', 'messages', { to: PEOPLE.chen.id, body: '这条是林晓自己写的' })
  const page = await openPage(t_, f, { session: lin })
  await page.panel.openConversation(PEOPLE.chen.id)
  await vi.waitFor(() => expect(page.item('这条是林晓自己写的')).toBeTruthy())
  const said = ['排期表我让 Codex 更新好了', '这条是陈屿自己写的', '预算表 Claude 帮你核过了，周五前看一下', '这条是林晓自己写的']
  const statuses = () => said.map(text => page.item(text).querySelector('.msg-meta .msg-status')?.textContent ?? null)
  expect(statuses()).toEqual(["Sent by 陈屿's Codex", null, 'Sent by my Claude · Task · Unread', 'Unread'])
  page.panel.I18N.setLocale('zh-CN', { setting: 'zh-CN' })
  await vi.waitFor(() => expect(statuses()).toEqual(['由陈屿的 Codex 发出', null, '由我的 Claude 发出 · 任务 · 未读', '未读']))
  expect(page.errors).toEqual([])
})

test('handing a message to one\'s own AI in English: the menu, how it went on the button and in the status, and the toast', async t_ => {
  const f = await world(t_)
  const chen = (await f.webSignIn('chen')).session
  await f.installSkill('lin')
  for (const agent of ['claude', 'codex']) await f.agents.seen(PEOPLE.lin.id, agent)
  const lin = (await f.webSignIn('lin')).session
  await f.identity.setLocale(PEOPLE.lin.id, 'en')
  const dm = (await f.call(chen, 'POST', 'messages', { to: PEOPLE.lin.id, body: '帮我整理下周的排期', kind: 'task' })).data
  const page = await openPage(t_, f, { session: lin })
  await page.panel.openConversation(PEOPLE.chen.id)
  await vi.waitFor(() => expect(page.item('帮我整理下周的排期')).toBeTruthy())
  const button = () => page.item('帮我整理下周的排期').querySelector(`[data-agent-anchor="dm:${dm.id}|strip"]`)
  expect(button().textContent).toBe('Send to AI')
  button().dispatchEvent(new page.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
  const menu = page.$('agent-pick-menu')
  expect(menu.hidden).toBe(false)
  expect(menu.getAttribute('aria-label')).toBe('Choose an AI assistant')
  expect(menu.querySelector('.agent-menu-cap').textContent).toBe('Hand it to your AI assistant')
  expect([...menu.querySelectorAll('[role="menuitem"]')].map(row => row.textContent)).toEqual(['Claude Code', 'Codex'])
  ;[...menu.querySelectorAll('[role="menuitem"]')].find(row => row.dataset.agent === 'claude').click()
  await vi.waitFor(() => expect(page.toasts()).toContain('Sent to Claude. The instruction is copied.'))
  await vi.waitFor(() => expect(page.item('帮我整理下周的排期').querySelector('.msg-meta .msg-status').textContent).toBe('With Claude'))
  expect(button().textContent).toBe('Send again')
  expect(page.copied.at(-1)).toContain(dm.id)
  // Asked again: the menu says where it is now and marks the current one.
  button().click()
  expect(menu.querySelector('.agent-menu-cap').textContent).toBe('With Claude · send again or pick another')
  expect([...menu.querySelectorAll('.agent-current')].map(node => node.textContent)).toEqual(['Current'])
  expect(page.errors).toEqual([])
})

test('the list of conversations in English: the first screen, a task waiting for its report, an empty filter, the tab title', async t_ => {
  const f = await world(t_)
  const lin = (await f.webSignIn('lin')).session
  await f.identity.setLocale(PEOPLE.lin.id, 'en')
  const fresh = await openPage(t_, f, { session: lin })
  // The list is drawn once the messages are in, a moment after the page shows itself.
  await vi.waitFor(() => expect(fresh.$('message-list').textContent).toBe(`${en('panel.a.list.emptyTitle')}${en('panel.a.list.emptyHint')}`))
  expect(fresh.$('message-list').textContent).toContain('No conversations yet.')
  expect(fresh.doc.title).toBe('Potluck')
  await f.webSignIn('chen')
  await f.call(lin, 'POST', 'messages', { to: PEOPLE.chen.id, body: '把下周的排期发我', kind: 'task' })
  const page = await openPage(t_, f, { session: lin })
  await vi.waitFor(() => expect(page.$('message-list').textContent).toContain('陈屿'))
  const tag = page.$('message-list').querySelector('.conv-await-tag')
  expect([tag.textContent, tag.title]).toEqual(['1 awaiting', '1 task you sent is waiting for a report'])
  page.$('side-filters').querySelector('[data-filter="unread"]').click()
  await vi.waitFor(() => expect(page.$('message-list').textContent).toBe('Nothing unread'))
  expect(page.errors).toEqual([])
})

test('a change of language draws this part again: the lists, the buttons, the box, the frame the script keeps and the sign-in sentence', async t_ => {
  const f = await world(t_)
  const lin = (await f.webSignIn('lin')).session, chen = (await f.webSignIn('chen')).session
  await f.call(chen, 'POST', 'messages', { to: PEOPLE.lin.id, body: '方案发你了，看下', kind: 'task' })
  const page = await openPage(t_, f, { session: lin, language: 'zh-CN' })
  await page.panel.openConversation(PEOPLE.chen.id)
  await vi.waitFor(() => expect(page.item('方案发你了，看下')).toBeTruthy())
  const words = () => ({
    filters: [...page.$('side-filters').querySelectorAll('.side-filter-btn')].map(b => b.textContent),
    search: page.$('conversation-search').placeholder,
    newTitle: page.$('new-message').title,
    box: page.$('conversation-input').placeholder,
    strip: [...page.item('方案发你了，看下').querySelectorAll('.action-whisper button')].map(b => b.textContent.trim()),
    status: page.item('方案发你了，看下').querySelector('.msg-meta .msg-status').textContent,
    gate: page.$('gate-reopen').textContent,
    command: page.$('gate-reopen').querySelector('code')?.textContent,
    drop: page.doc.querySelector('.drop-veil .mission-note').textContent,
    title: page.doc.title,
  })
  // The groups are on in this server: the third filter and the search say so.
  expect(words()).toEqual({
    filters: ['全部', '待看', '群与任务'], search: '搜索联系人、群或消息…', newTitle: '发起对话、派活成群或手动拉群', box: '发消息给 陈屿…',
    strip: ['回复', '转给 AI', '完成', '不处理'], status: '需回报', gate: '跟你的 Agent 说“打开搭伙面板”，或在终端运行 potluck.py panel，会重新打开。', command: 'potluck.py panel',
    drop: '随当前消息原件直传 · 最大 50.0 MB', title: '搭伙',
  })
  page.panel.I18N.setLocale('en', { setting: 'en' })
  // The input box is made anew and says whom it writes to on the next frame, as when a conversation is opened.
  await vi.waitFor(() => expect(words()).toEqual({
    filters: ['All', 'Unread', 'Groups & tasks'], search: 'Search people, groups or messages…', newTitle: 'Start a conversation, a group task or a group', box: 'Message 陈屿…',
    strip: ['Reply', 'Send to AI', 'Done', 'Decline'], status: 'Report needed', gate: 'To open it again, ask your agent to “open the Potluck panel”, or run potluck.py panel in a terminal.', command: 'potluck.py panel',
    drop: 'Sent with this message as the original · up to 50.0 MB', title: 'Potluck',
  }))
  page.panel.I18N.setLocale('zh-CN', { setting: 'zh-CN' })
  expect(words().filters).toEqual(['全部', '待看', '群与任务'])
  await vi.waitFor(() => expect(words().box).toBe('发消息给 陈屿…'))
  expect(page.errors).toEqual([])
})

test('what the page draws for messages, cards, files, tasks and the input box, in English', async t_ => {
  const { window, document } = await livePage(t_, 'en')
  window.state.me = { id: 'u-dana', name: 'Dana' }
  // Names in words: an Agent named the English way is one chip, and so is everyone.
  const chips = text => window.renderRichBodyNodes(text).filter(node => node.classList?.contains('mention-chip')).map(node => [node.textContent, node.classList.contains('me')])
  expect(chips("@Dana's Codex please look, @Lee and @everyone")).toEqual([["@Dana's Codex", true], ['@Lee', false], ['@everyone', true]])
  expect(chips('@冯小青的Codex 请看')).toEqual([['@冯小青的Codex', false]])
  // A picture in words, a quote without a name, the note of a settled group, a long background for the AI.
  expect(window.chatPlain(`见图 ![排班](file:${'a'.repeat(32)})`)).toBe('见图 [Image]')
  expect(window.renderChatBody(`![排班](file:${'b'.repeat(32)})`).textContent).toBe('[Image: 排班]')
  expect(window.parseMessageLayers('> 先看附件\n\n好的').quoteWho).toBe('Quote')
  expect(window.getSettledTimelineNote({ settled: true, canPost: true })).toBe(en('panel.a.settled.noteWritable'))
  expect(window.renderAiAppendixBlock('x'.repeat(12), 'k').textContent).toBe('▸ Background for AI (12 characters)')
  // A card with inputs: the empty choice, and what is filled in goes to the AI with the button's words.
  const card = { header: { title: 'Leave request' }, elements: [{ type: 'input', name: 'comment', label: 'Comment' }, { type: 'select', name: 'who', label: 'Hand over to', options: [{ label: 'Lee', value: 'lee' }] }] }
  const drawn = window.renderCard(card, { messageId: 'm1', onAi: () => {} })
  expect(drawn.querySelector('select option').textContent).toBe('Choose…')
  window.state.cardForms.set('m1', { comment: 'OK', who: 'lee' })
  expect(window.withCardForm(card, 'm1', 'Check this')).toBe('Check this\n\nWhat I filled in on the card:\n- Comment: OK\n- Hand over to: Lee')
  // A task for several people: how far it has got.
  const people = [{ id: 'a', name: 'Ann', state: 'done' }, { id: 'b', name: 'Ben', state: 'working' }, { id: 'c', name: 'Cy', state: 'declined' }]
  expect(window.renderMissionCard(people, { taskObj: { id: 't1' } }).querySelector('.mission-label').textContent).toBe('1/3 done · 1 in progress · 1 declined')
  // Files: more documents than shown, a pasted picture's name, a file going up, the attach panel's limit.
  const docs = n => Array.from({ length: n }, (_, i) => ({ fileId: String(i).padStart(32, 'f'), fileName: `notes-${i}.txt`, fileSize: 2048 }))
  expect(window.renderAttachList('m2', docs(5), 'k5').querySelector('.attach-more-btn').textContent).toBe('+1 document')
  expect(window.renderAttachList('m3', docs(7), 'k7').querySelector('.attach-more-btn').textContent).toBe('+3 documents')
  expect([window.formatComposerFileName('image.png', true), window.formatComposerFileName('IMG_20261201_abcdef123456.jpg')]).toEqual(['Screenshot.png', 'IMG_20261201_abcdef123456.jpg'])
  expect(window.renderTrayFileTag({ name: 'plan.pdf', state: 'uploading', progress: 0.426 }).textContent).toBe('plan.pdf · Uploading 42%')
  expect(window.attachLimitText(true)).toBe('Sent as the original · up to 50.0 MB · Everyone in the group can read it')
  // Who has seen a message, who put a face on it.
  const m = { receipt: { total: 2, acked: 1, people: [{ id: 'a', name: 'Ann', by: 'human' }, { id: 'b', name: 'Ben', by: null }] }, reactions: [] }
  window.state.openReceiptKey = 'r1'
  const pills = window.renderMessagePillsBlock(m, 'r1', { showReceiptCount: true })
  expect(pills.querySelector('.meta-pill.receipt').textContent).toBe('Seen1/2')
  expect([...pills.querySelectorAll('.receipt-group-title')].map(node => node.textContent)).toEqual(['Seen1 person', 'Read by agent0 people', 'Not yet1 person'])
  expect(window.renderPatLine({ from: 'Lee', fromAgent: 'codex', pat: { name: 'Dana' } }, 'p1').textContent).toBe("Lee's agent nudged Dana")
  // The notifications line of the menu, for a browser that blocked them.
  window.Notification = { permission: 'denied' }
  window.syncNotifyMenu()
  expect(document.getElementById('notify').textContent).toBe('Notifications blocked by the browser')
  // The whole of it, switched to Chinese, says what it always said.
  window.I18N.setLocale('zh-CN')
  expect(window.renderMissionCard(people, { taskObj: { id: 't1' } }).querySelector('.mission-label').textContent).toBe('1/3 完成 · 1 人在做 · 1 人不做')
  expect(window.withCardForm(card, 'm1', '帮我看看')).toBe('帮我看看\n\n我在卡片里填的：\n- Comment：OK\n- Hand over to：Lee')
  expect(window.attachLimitText(true)).toBe('原件直传 · 最大 50.0 MB · 群里所有人都能读')
})
