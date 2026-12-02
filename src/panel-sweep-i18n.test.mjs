// @vitest-environment node
// The panel's words, the last sweep (docs/i18n.md): what the three batches left between them. The page's own errors
// when the server says nothing, the names an @ stands for when they have a space in them, the marks of the static
// frame, in English and in Chinese.
import { expect, test, vi } from 'vitest'
import { JSDOM, VirtualConsole } from 'jsdom'
import { openPanelFixture, PANEL } from './panel-open-fixture.mjs'
import { panelTemplate, t } from './test/i18n.mjs'
import { emojiDesign } from '../server/groups.mjs'

// A case opens a real page or two, about a second each, and the gate's machines are slower.
vi.setConfig({ testTimeout: 30000 })
const en = (key, params) => t('en', key, params)
const zh = (key, params) => t('zh-CN', key, params)

/** The page from disk, in `locale`, its script run but not started: the functions named in `exposed` are handed out. */
async function livePage(t_, locale, exposed) {
  const html = (await panelTemplate({ locale }))
    .replaceAll('__NONCE__', 'n').replaceAll('__AVATARS__', 'v').replaceAll('__REACTIONS__', 'v').replaceAll('__PANEL_VERSION__', 'v').replaceAll('__TAB_ICONS__', '')
  const dom = new JSDOM(html, { url: 'http://127.0.0.1/app', runScripts: 'outside-only', pretendToBeVisual: true })
  t_.onTestFinished(() => dom.window.close())
  const { window } = dom
  window.fetch = async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
  window.Element.prototype.scrollIntoView ??= function () {}
  window.CSS ??= { escape: value => String(value).replace(/["\\]/g, '\\$&') }
  const script = window.document.querySelector('script[nonce]').textContent
  window.eval(script.replace('  start()\n})()', `  Object.assign(window, { ${exposed} })\n})()`))
  return { window, document: window.document, html }
}

/** The real page in a browser whose language is `language`, with a panel session of the tab's own. */
async function openPage(t_, f, { session, language = 'en' }) {
  const url = `${f.origin}${PANEL}/app`
  const virtualConsole = new VirtualConsole()
  virtualConsole.on('jsdomError', error => { if (!/navigation/i.test(String(error?.message))) console.error(error) })
  const html = await (await fetch(url, { headers: { 'Accept-Language': language } })).text()
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole })
  const { window } = dom
  t_.onTestFinished(async () => { window.fetch = () => new Promise(() => {}); await new Promise(resolve => setTimeout(resolve, 450)); window.close() })
  const errors = []
  window.addEventListener('error', event => errors.push(String(event.error?.message || event.message)))
  window.HTMLDialogElement.prototype.showModal ??= function () { this.open = true }
  window.HTMLDialogElement.prototype.close ??= function () { this.open = false }
  window.CSS ??= { escape: value => String(value).replace(/["\\]/g, '\\$&') }
  window.Element.prototype.scrollIntoView = function () {}
  // JSDOM has no element scrollTo; the page uses it to glide to a message just sent.
  window.Element.prototype.scrollTo ??= function () {}
  Object.defineProperty(window.navigator, 'languages', { configurable: true, value: [language] })
  window.fetch = (path, init) => fetch(new URL(path, url), init)
  const realInterval = window.setInterval.bind(window)
  window.setInterval = (fn, ms, ...rest) => ms === 5000 ? 0 : realInterval(fn, ms, ...rest)
  window.sessionStorage.setItem('potluck-panel-session', session)
  const script = window.document.querySelector('script[nonce]').textContent
  window.eval(script.replace('  start()\n})()', '  Object.assign(window, { __panel: { state, I18N, openGroup, openConversation, renderDetail } })\n  start()\n})()'))
  const doc = window.document, $ = id => doc.getElementById(id)
  await vi.waitFor(() => expect($('app').hidden).toBe(false), { timeout: 8000 })
  await vi.waitFor(() => expect($('message-list').children.length).toBeGreaterThan(0), { timeout: 8000 })
  const type = (box, value) => { box.value = value; box.setSelectionRange?.(value.length, value.length); box.dispatchEvent(new window.Event('input', { bubbles: true })) }
  const item = text => [...$('message-detail').querySelectorAll('.msg-item')].find(node => node.textContent.includes(text))
  return { window, doc, $, errors, type, item, panel: window.__panel }
}
const chipsOf = nodes => [...nodes].flatMap(node => node.classList?.contains('mention-chip') ? [node] : [...(node.querySelectorAll?.('.mention-chip') || [])]).map(node => [node.textContent, node.classList.contains('me')])

test('an @ before a name with a space in it takes the whole name, in English and in Chinese', async t_ => {
  const { window } = await livePage(t_, 'en', 'state, renderRichBodyNodes, renderChatBody')
  window.state.me = { id: 'u-mia', name: 'Mia Chen' }
  window.state.groupDetails.set('g1', { members: [{ id: 'u-mia', name: 'Mia Chen' }, { id: 'u-lee', name: 'Lee Wong' }, { id: 'u-li', name: 'Mia Chen Li' }, { id: 'u-ou', name: '欧阳 娜娜' }, { id: 'u-wang', name: '王小明' }] })
  const chips = (text, names) => chipsOf(window.renderRichBodyNodes(text, names))
  // The members of the groups the page has: the whole name, and the person reading is told it is them.
  expect(chips('@Mia Chen please check, @Lee Wong too')).toEqual([['@Mia Chen', true], ['@Lee Wong', false]])
  expect(window.renderRichBodyNodes('@Mia Chen please check').map(node => node.textContent)).toEqual(['@Mia Chen', ' please check'])
  // The longest name that is there wins; a name that goes on with letters is another word.
  expect(chips('@Mia Chen Li, can you')).toEqual([['@Mia Chen Li', false]])
  expect(chips('@Mia Chenko, can you')).toEqual([['@Mia', false]])
  // Someone's agent, the English way and the Chinese way.
  expect(chips("@Mia Chen's Codex take a look")).toEqual([["@Mia Chen's Codex", true]])
  expect(chips('@Mia Chen的Codex 看一下')).toEqual([['@Mia Chen的Codex', true]])
  // Names the words are known to name (a group message's mentions), not met in any group the page has.
  expect(chips('@Sam Taylor 你看下')).toEqual([['@Sam', false]])
  expect(chips('@Sam Taylor 你看下', [{ id: 'u-sam', name: 'Sam Taylor' }])).toEqual([['@Sam Taylor', false]])
  expect(chipsOf([window.renderChatBody('**@Sam Taylor** 你看下', { names: [{ id: 'u-sam', name: 'Sam Taylor' }] })])).toEqual([['@Sam Taylor', false]])
  // Chinese names as they always were, and one with a space in it.
  expect(chips('@王小明 请看，@欧阳 娜娜 也看下')).toEqual([['@王小明', false], ['@欧阳 娜娜', false]])
  expect(chips('@所有人 下午开会，@everyone')).toEqual([['@所有人', true], ['@everyone', true]])
  // An address or a mail is no mention.
  expect(chips('mia@Mia Chen.example')).toEqual([])
})

test('when the server says nothing, the page says it in its own language; what the server said is shown as it came', async t_ => {
  for (const [locale, say] of [['en', en], ['zh-CN', zh]]) {
    const { window } = await livePage(t_, locale, 'api, avatarSrc, applyAccent')
    const answer = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
    const failing = async (reply, options) => {
      window.fetch = async (...args) => reply(...args)
      try { await window.api('messages', options); return null } catch (error) { return { message: error.message, unsaid: Boolean(error.unsaid), code: error.code ?? '' } }
    }
    expect(await failing(() => { throw new TypeError('Failed to fetch') })).toEqual({ message: say('panel.a.request.offline'), unsaid: false, code: 'NETWORK_ERROR' })
    expect(await failing(() => answer(500, {}))).toEqual({ message: say('panel.a.state.notDone'), unsaid: true, code: '' })
    expect(await failing(() => answer(409, { error: 'Said by the server', code: 'GROUP_TASK_SETTLED' }))).toEqual({ message: 'Said by the server', unsaid: false, code: 'GROUP_TASK_SETTLED' })
    expect(await failing(() => answer(500, {}), { raw: true })).toEqual({ message: say('panel.a.request.downloadFailed'), unsaid: true, code: '' })
    // A file kept in object storage: the bucket refuses an address that ran out, or cannot be reached.
    const viaBucket = bucket => (path, init) => String(path).startsWith('https://bucket.example/') ? bucket() : answer(200, { url: 'https://bucket.example/f' }, { 'X-Potluck-File-Link': '1' })
    expect((await failing(viaBucket(() => new Response('', { status: 403 })), { raw: true })).message).toBe(say('panel.a.request.linkExpired'))
    expect((await failing(viaBucket(() => new Response('', { status: 503 })), { raw: true })).message).toBe(say('panel.a.request.storageUnavailable'))
    expect((await failing(viaBucket(() => { throw new TypeError('Failed to fetch') }), { raw: true })).message).toBe(say('panel.a.request.storageOffline'))
    // The faces and the colours are kept by name: an unknown face is the first one, an unknown colour changes nothing.
    expect(window.avatarSrc('nobody')).toContain('/avatars/strategist.svg')
    window.applyAccent('teal'); window.applyAccent('nope')
    expect(window.document.documentElement.dataset.accent).toBe('teal')
  }
})

test('the frame the page is sent with has the duty pill in the page\'s language, and nothing of it is left in Chinese', async () => {
  const frame = html => html.slice(html.indexOf('<body>'), html.indexOf('<script nonce='))
  const english = await panelTemplate({ locale: 'en' })
  expect(frame(english)).not.toMatch(/\p{Script=Han}/u)
  expect(english).toContain(`aria-label="${en('panel.c.duty.pill.off')}" data-i18n-aria-label="panel.c.duty.pill.off" data-i18n="panel.c.duty.pillOff" hidden>${en('panel.c.duty.pillOff')}</button>`)
  const chinese = await panelTemplate({ locale: 'zh-CN' })
  expect(chinese).toContain(`aria-label="${zh('panel.c.duty.pill.off')}" data-i18n-aria-label="panel.c.duty.pill.off" data-i18n="panel.c.duty.pillOff" hidden>${zh('panel.c.duty.pillOff')}</button>`)
})

test('the word tags whose letters are Chinese say their names in English, drawn by the page; switching back shows the pictures', async t_ => {
  const { window, html } = await livePage(t_, 'en', 'I18N, takeEmojiDesign, emojiArtImg, emojiButton, emojiLabel, emojiSections')
  window.takeEmojiDesign(emojiDesign('en'))
  const drawn = face => {
    const node = window.emojiArtImg(face)
    return { tag: node.tagName.toLowerCase(), lettered: node.classList.contains('lettered'), art: node.dataset.art ?? '', text: node.textContent, label: node.getAttribute('aria-label') ?? node.getAttribute('alt') }
  }
  // 收到, 搞定, 谢谢 (stored as 收到, ✅, 🙏): the face's name in letters, in the tag's colours; OK and 666 keep their pictures.
  expect(['收到', '✅', '🙏'].map(drawn)).toEqual([
    { tag: 'span', lettered: true, art: 'shoudao', text: 'Got it', label: 'Got it' },
    { tag: 'span', lettered: true, art: 'gaoding', text: 'Done', label: 'Done' },
    { tag: 'span', lettered: true, art: 'xiexie', text: 'Thanks', label: 'Thanks' },
  ])
  expect(['OK', '666'].map(drawn)).toEqual([
    { tag: 'span', lettered: false, art: 'ok', text: '', label: 'OK' },
    { tag: 'span', lettered: false, art: '666', text: '', label: 'Impressive' },
  ])
  expect(drawn('👍')).toMatchObject({ tag: 'img', label: 'Like' })
  // The picker names them in the page's language, and its section too.
  const button = face => window.emojiButton(face, { onPick: () => {} })
  expect([button('收到').title, button('🙏').getAttribute('aria-label')]).toEqual(['Got it', 'Thanks'])
  expect(window.emojiSections(['OK', '收到']).map(section => section.name)).toEqual(['Reactions'])
  // Switched to Chinese with nothing asked of the server: the pictures, and the Chinese names.
  window.I18N.setLocale('zh-CN')
  expect(drawn('收到')).toEqual({ tag: 'span', lettered: false, art: 'shoudao', text: '', label: '收到' })
  expect([button('🙏').title, window.emojiLabel('✅'), window.emojiSections(['OK']).map(section => section.name)]).toEqual(['谢谢', '搞定', ['回应']])
  window.I18N.setLocale('en')
  expect(drawn('✅')).toMatchObject({ lettered: true, text: 'Done' })
  // An older server sends one language's names only: those are the names, whatever the page is in.
  const older = emojiDesign('zh-CN')
  for (const group of [...older.emojiGroups, older.emojiOld]) { delete group.labelsIn; delete group.nameIn }
  window.takeEmojiDesign(older)
  expect(window.emojiLabel('✅')).toBe('搞定')
  // The styles: the word leans as the pictures do and is filled with the tag's colours, with the same shade under it.
  const css = html.match(/<style[^>]*>([\s\S]*?)<\/style>/)[1]
  expect(css).toMatch(/\.word\.lettered>span\{[^}]*transform:skewX\(-8deg\)[^}]*-webkit-background-clip:text;background-clip:text/)
  expect(css).toContain('.word.lettered::before{content:none}')
  expect(css).toMatch(/\.emoji-art\.word,\.react-art\.word\{[^}]*filter:drop-shadow/)
})

test('an Agent nobody named is known for one in every language: as the server says it now, before a switch, or as an older server did', async t_ => {
  const { window, document } = await livePage(t_, 'en', 'state, I18N, groupMemberInfo, agentOwnName, saveAgent')
  window.HTMLDialogElement.prototype.close ??= function () { this.open = false }
  window.state.me = { id: 'u-mia', name: 'Mia Chen' }
  window.state.myAgent = { name: "Mia Chen's agent", named: false, avatar: 'lead', bio: '', clients: [] }
  window.state.groupDetails.set('g1', { members: [
    { id: 'u-wang', name: '王小明', agent: { name: '王小明的 Agent' } },             // fetched while the page was in Chinese, from an older server
    { id: 'u-lee', name: 'Lee Wong', agent: { name: "Lee Wong's Agent" } },          // an older server's English
    { id: 'u-ann', name: 'Ann', agent: { name: "Ann's agent", named: false } },     // as the server says it now
    { id: 'u-bo', name: 'Bo', agent: { name: 'Bo 的旧名字', named: false } },        // the server says it is no name of Bo's own
    { id: 'u-sam', name: 'Sam', agent: { name: 'Sam的搭子', named: true } },          // a name of the person's own
  ] })
  const tags = () => ['u-mia', 'u-wang', 'u-lee', 'u-ann', 'u-bo', 'u-sam'].map(id => window.groupMemberInfo('g1', id).agentTag)
  expect(tags()).toEqual(['', '', '', '', '', 'Sam的搭子'])
  expect(window.groupMemberInfo('g1', 'u-wang').shown).toBe('王小明')
  window.I18N.setLocale('zh-CN')
  expect(tags()).toEqual(['', '', '', '', '', 'Sam的搭子'])
  // Saving one's card with the name it had by default does not make those words the person's own.
  const sent = []
  window.fetch = async (path, init) => { sent.push(JSON.parse(init.body)); return new Response(JSON.stringify({ agent: { name: 'x', avatar: 'designer', bio: '', named: false } }), { status: 200, headers: { 'Content-Type': 'application/json' } }) }
  window.state.agentDraft = 'designer'
  document.getElementById('agent-name-input').value = "Mia Chen's agent"
  await window.saveAgent()
  document.getElementById('agent-name-input').value = 'Mia 的搭子'
  window.state.myAgent = { name: "Mia Chen's agent", named: false }
  await window.saveAgent()
  expect(sent).toEqual([{ avatar: 'designer', bio: '' }, { name: 'Mia 的搭子', avatar: 'designer', bio: '' }])
})

test('what the page reads out of the server\'s own sentences is known in either language', async t_ => {
  const { window } = await livePage(t_, 'en', 'foldGoalTasks, decisionQuestionOf, dutySummaryRest')
  // A task an Agent declined: with a word of its own, that word is the line's; without one the server writes its own
  // sentence (Declined / 不处理), which is not repeated. A record from before events has the Chinese sentence only.
  const task = { id: 't1', seq: 1, kind: 'task', body: 'Draft the launch post', task: { people: [{ id: 'u-lee', name: 'Lee Wong', agent: 'codex', state: 'declined', at: '2026-12-02T01:00:00Z' }] } }
  const declined = (body, event) => window.foldGoalTasks([task, { id: 'r1', seq: 2, kind: 'report', replyToId: 't1', fromId: 'u-lee', fromAgent: 'codex', body, ...(event ? { event } : {}) }]).lines.get('t1').last
  expect(declined('Declined', 'groups.event.reportDeclined')).toBe(en('panel.b.goal.last.declined'))
  expect(declined('不处理', 'groups.event.reportDeclined')).toBe(en('panel.b.goal.last.declined'))
  expect(declined('不处理')).toBe(en('panel.b.goal.last.declined'))
  expect(declined('Not this week, the copy is not ready')).toBe(en('panel.b.goal.last.declinedWith', { reason: 'Not this week, the copy is not ready' }))
  // A decision's message opens with the server's mark, in the reader's language.
  expect(window.decisionQuestionOf('[Decision] Which venue for the offsite?\nPick one')).toBe('Which venue for the offsite?')
  expect(window.decisionQuestionOf('【决策】团建去哪儿？\n单选')).toBe('团建去哪儿？')
  // A duty's summary, kept in its person's language when it was turned off: what follows its opening words.
  expect(window.dutySummaryRest('Duty is off: 2 replied for you, 1 waiting for you')).toBe('2 replied for you, 1 waiting for you')
  expect(window.dutySummaryRest('值守已关：代回 2，等你定 1')).toBe('代回 2，等你定 1')
  expect(window.dutySummaryRest('Duty is off')).toBe('')
})

test('the part of a message written for the reader\'s AI opens with the English line too, and is folded whatever the page is in', async t_ => {
  for (const locale of ['en', 'zh-CN']) {
    const { window } = await livePage(t_, locale, 'parseMessageLayers')
    const said = 'Mia, please open the mp3 upload and tell me once it is done', background = 'Repo example-group/example-app, read on the release branch.\n1. The upload side has no audio suffix.'
    for (const opening of ['—— Background (for your AI) ——', '——Background (for your AI)——', '--- Background ---', '—— Background (for your AI, the details) ——', 'Background (for your AI):', 'Background (for your AI)',
      '**Background for your AI**', '## Background (for your agent)', '[Background for the AI]', 'Background, for your AI:', '—— 背景（给你的 AI 看）——']) {
      expect(window.parseMessageLayers(`${said}\n\n${opening}\n${background}`), opening).toMatchObject({ humanBody: said, aiContext: background })
    }
    expect(window.parseMessageLayers(`${said}\n\nBackground (for your AI): ${background}`)).toMatchObject({ humanBody: said, aiContext: background })
    // A body that only talks about the background, or has nothing but that part, is all for the person.
    for (const body of [`${said}\n\nBackground: last week's release broke the install.\nSo it changes.`, `${said}\nBackground for your AI is in the attachment\nhave a look`,
      `—— Background (for your AI) ——\n${background}`, `${said}\nBackground (for your AI)`]) {
      expect(window.parseMessageLayers(body), body).toMatchObject({ humanBody: body, aiContext: '' })
    }
  }
})

test('where the server\'s English words name a button of the panel, they are the button\'s own words', () => {
  for (const [said, button, params = {}] of [
    ['goals.event.invited', 'panel.b.goal.invite.accept', { by: 'Lee', name: 'Mia', title: 'Launch', doneWhen: 'live' }], ['goals.event.invited', 'panel.b.goal.decline', { by: 'Lee', name: 'Mia', title: 'Launch', doneWhen: 'live' }],
    ['groups.error.GROUP_DECISION_RECALL', 'panel.b.decision.close'],
    ['groups.error.GROUP_TASK_HELD', 'panel.b.groupTask.done', { title: 'Launch', agent: 'Codex' }], ['groups.error.GROUP_TASK_HELD', 'panel.b.groupTask.decline', { title: 'Launch', agent: 'Codex' }],
    ['groups.task.heldByAnother', 'panel.b.groupTask.done', { title: 'Launch' }], ['groups.task.heldByAnother', 'panel.b.groupTask.decline', { title: 'Launch' }],
  ]) expect(en(said, params), `${said} names ${button}`).toContain(`“${en(button)}”`)
})

// ---- The real page, against the whole of Potluck in memory ----
const PEOPLE = { mia: { id: 'u-mia', name: 'Mia Chen' }, lee: { id: 'u-lee', name: 'Lee Wong' }, wang: { id: 'u-wang', name: '王小明' } }

test('in a group, "@Mia Chen" is one name on the page, and the input box finds Lee Wong after "@Lee W"', async t_ => {
  const f = await openPanelFixture({ people: PEOPLE })
  t_.onTestFinished(f.close)
  const mia = await f.webSignIn('mia'), lee = await f.webSignIn('lee'), wang = await f.webSignIn('wang')
  await f.identity.setLocale(PEOPLE.mia.id, 'en')
  const group = (await f.call(mia.session, 'POST', 'groups', { name: 'Launch crew', memberIds: ['u-lee', 'u-wang'] })).data.group
  const asked = (await f.call(lee.session, 'POST', `groups/${group.id}/messages`, { body: '@Mia Chen can you check the launch notes? @王小明 也看下', mentions: ['u-mia', 'u-wang'], requestId: 'sweep-at' })).data.message
  // Faces on it: 收到 and 搞定 (stored as 收到 and ✅), and OK.
  for (const [session, emoji] of [[wang.session, '收到'], [lee.session, '✅'], [wang.session, 'OK']]) expect((await f.call(session, 'POST', `groups/${group.id}/messages/${asked.id}/react`, { emoji, on: true })).status).toBe(200)
  const page = await openPage(t_, f, { session: mia.session, language: 'en' })
  await page.panel.openGroup(group.id)
  await vi.waitFor(() => expect(page.item('can you check the launch notes')).toBeTruthy())
  // The members' Agents nobody named: called the English way, and said to be no name of their own.
  expect(page.panel.state.groupDetails.get(group.id).members.map(m => [m.name, m.agent.name, m.agent.named])).toEqual(expect.arrayContaining([['Lee Wong', "Lee Wong's agent", false], ['王小明', "王小明's agent", false]]))
  expect(chipsOf([page.item('can you check the launch notes').querySelector('.msg-body')])).toEqual([['@Mia Chen', true], ['@王小明', false]])
  const faces = () => [...page.item('can you check the launch notes').querySelectorAll('.meta-pill.react')].map(pill => {
    const art = pill.querySelector('.react-art')
    return [art?.dataset.art, art?.classList.contains('lettered') ? art.textContent : '', pill.getAttribute('title') ?? '']
  })
  expect(faces()).toEqual([['shoudao', 'Got it', expect.stringContaining('Got it')], ['gaoding', 'Done', expect.stringContaining('Done')], ['ok', '', expect.stringContaining('OK')]])
  expect(faces().map(([, , title]) => title).join(' ')).not.toMatch(/收到|搞定/)
  // In Chinese the same faces are the pictures, named in Chinese, with nothing asked of the server again.
  page.panel.I18N.setLocale('zh-CN', { setting: 'zh-CN' })
  expect(faces()).toEqual([['shoudao', '', expect.stringContaining('收到')], ['gaoding', '', expect.stringContaining('搞定')], ['ok', '', expect.stringContaining('好的')]])
  page.panel.I18N.setLocale('en', { setting: 'en' })
  expect(faces().map(([art, words]) => [art, words])).toEqual([['shoudao', 'Got it'], ['gaoding', 'Done'], ['ok', '']])
  // Typing a name with a space in it: the list of members stays open on the way, and picking puts the whole name in.
  const box = page.$('conversation-input')
  page.type(box, 'Thanks @Lee W')
  await vi.waitFor(() => expect([...page.doc.querySelectorAll('#mention-listbox [role="option"] strong')].map(node => node.textContent)).toEqual(['@Lee Wong']))
  page.doc.querySelector('#mention-listbox [role="option"]').click()
  expect(box.value).toBe('Thanks @Lee Wong ')
  expect(page.errors).toEqual([])
  void wang
})

test('a job for one\'s own Agent goes to the server as self, a word it takes whatever the page is in, and arrives there', async t_ => {
  const f = await openPanelFixture({ people: PEOPLE })
  t_.onTestFinished(f.close)
  const mia = await f.webSignIn('mia')
  await f.installSkill('mia')
  for (const language of ['en', 'zh-CN']) {
    await f.identity.setLocale(PEOPLE.mia.id, language)
    const page = await openPage(t_, f, { session: mia.session, language })
    const sent = [], fetching = page.window.fetch
    page.window.fetch = (path, init) => {
      if (/\/api\/messages$/.test(String(path)) && init?.method === 'POST') sent.push(JSON.parse(init.body))
      return fetching(path, init)
    }
    await page.panel.openConversation('self')
    const job = `Tidy up the launch schedule (${language})`
    page.type(page.$('conversation-input'), job)
    await vi.waitFor(() => expect(page.$('composer-send-btn').disabled).toBe(false))
    page.$('composer-send-btn').click()
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]).toMatchObject({ to: 'self', body: job })
    await vi.waitFor(() => expect(page.item(job)).toBeTruthy())
    expect(page.errors).toEqual([])
  }
  // The server kept both as Mia's own, for her own Agent.
  const own = (await f.call(mia.session, 'GET', 'messages')).data
  const jobs = [...(own.inbox || []), ...(own.sent || []), ...(own.messages || [])].filter(m => /^Tidy up the launch schedule/.test(m.body || ''))
  expect(jobs.length).toBeGreaterThanOrEqual(2)
  expect(jobs.every(m => m.fromId === 'u-mia' && m.toId === 'u-mia')).toBe(true)
})
