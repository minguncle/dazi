// @vitest-environment node
// 决策在面板里的样子和点法：页面脚本原样跑在 JSDOM 里，网络请求只记下来、按用例回话。服务端的规矩（谁能看到什么、
// 能不能投）在 decisions.test.mjs；这里只看页面照服务端给的视图画得对不对、点了发出去的请求对不对。
import { openPanelDom, runPanelScript } from './test/panel-dom.mjs'
import { expect, test } from 'vitest'
import { readFile } from 'node:fs/promises'
import { panelTemplate } from './test/i18n.mjs'

async function panelPage(t, { answer = () => ({}) } = {}) {
  const html = (await panelTemplate({ locale: 'zh-CN' }))
    .replaceAll('__NONCE__', 'n').replaceAll('__AVATARS__', 'v').replaceAll('__PANEL_VERSION__', 'v').replaceAll('__TAB_ICONS__', '')
  const dom = openPanelDom(t.onTestFinished, html, { url: 'http://127.0.0.1/app', runScripts: 'outside-only', pretendToBeVisual: true })
  const { window } = dom, sent = []
  window.fetch = async (url, init = {}) => {
    const call = { url: String(url), method: init.method || 'GET', body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body ?? null }
    sent.push(call)
    const out = answer(call) ?? {}
    const [status, body] = Array.isArray(out) ? out : [200, out]
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  }
  window.Element.prototype.scrollIntoView ??= function () {}
  window.CSS ??= { escape: value => String(value).replace(/["\\]/g, '\\$&') }
  window.document.hasFocus = () => true
  // JSDOM 没有对话框的 showModal / close：这里只把 open 打开、关上，和浏览器一样发 close。
  window.HTMLDialogElement.prototype.showModal ??= function () { this.open = true }
  window.HTMLDialogElement.prototype.close ??= function () { this.open = false; this.dispatchEvent(new window.Event('close')) }
  Object.defineProperty(window.HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.isConnected ? this.parentNode : null } })
  const script = window.document.querySelector('script[nonce]').textContent
  const exposed = 'state, renderDecisionCard, putDecision, decisionPayload, newDecisionDraft, sideRowBadge, actionableCount, renderDmItems, decisionsWaitingBy, openDecisionDialog, decisionForTask, decisionNeedsMe, '
    + 'renderDecisionEditor, attachDecisionImage, decisionInLink, rememberDecisionToOpen, takeDecisionToOpen'
  expect(script).toContain('  start()\n})()')
  runPanelScript(dom, script.replace('  start()\n})()', `  Object.assign(window, { ${exposed} })\n})()`))
  return { window, document: window.document, sent }
}
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 0)) }
const click = (window, node) => node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
const typeInto = (window, node, text) => { node.value = text; node.dispatchEvent(new window.Event('input', { bubbles: true })) }
const texts = (root, selector) => [...root.querySelectorAll(selector)].map(n => n.textContent.trim())

// A decision as the server shows it to someone asked to vote who has not yet: no counts, no names.
const asked = (extra = {}) => ({
  id: 'd1', question: '周五团建去哪？', detail: '', multi: false,
  options: [{ n: 1, label: '爬山', note: '周六上午出发' }, { n: 2, label: '密室逃脱', note: '' }, { n: 3, label: '聚餐', note: '' }],
  from: { id: 'wang', name: '王小明', agent: null }, target: 'group', group: { id: 'g1', name: '北山酒店排期', messageId: 'm1' }, messageId: null,
  state: 'open', dueAt: null, createdAt: '2026-11-26T03:00:00.000Z', closedAt: null, closedBy: null, conclusion: '', concludedAt: null,
  total: 3, voted: 1, isOwner: false, expected: true, mine: { choices: null, reason: '', at: null, by: null, agent: null },
  results: false, canVote: true, canClose: false, canConclude: false, canNudge: false, nudgeAfter: null, ballots: [], pending: [], ...extra,
})
// The same decision with the votes in, as whoever may see them gets it.
const tallied = (extra = {}) => asked({
  voted: 2, results: true,
  options: [
    { n: 1, label: '爬山', note: '周六上午出发', votes: 1, share: 50, people: [{ id: 'li', name: '李四', by: 'agent', agent: 'claude' }] },
    { n: 2, label: '密室逃脱', note: '', votes: 1, share: 50, people: [{ id: 'qian', name: '钱七', by: 'human' }] },
    { n: 3, label: '聚餐', note: '', votes: 0, share: 0, people: [] },
  ],
  ballots: [
    { id: 'li', name: '李四', state: 'voted', choices: [1], reason: '他说想活动一下', at: '2026-11-26T03:05:00.000Z', by: 'agent', agent: 'claude', note: '' },
    { id: 'qian', name: '钱七', state: 'voted', choices: [2], reason: '下雨也不怕', at: '2026-11-26T03:06:00.000Z', by: 'human', agent: null, note: '' },
    { id: 'sun', name: '孙小', state: 'pending', choices: null, reason: '', at: null, by: null, agent: null, note: '' },
  ],
  pending: [{ id: 'sun', name: '孙小' }],
  ...extra,
})

test('before voting the card shows the options only; picking one and voting sends it, with the reason, and then the votes show', async t => {
  const { window, document, sent } = await panelPage(t, {
    answer: call => call.url.endsWith('/api/decisions/d1/vote') ? tallied({ mine: { choices: [2], reason: '下雨也不怕', at: '2026-11-26T03:06:00.000Z', by: 'human', agent: null } }) : {},
  })
  window.state.me = { id: 'qian', name: '钱七' }
  window.putDecision(asked())
  const card = window.renderDecisionCard('d1')
  document.body.append(card)
  expect(card.querySelector('.decision-question').textContent).toBe('周五团建去哪？')
  expect(card.querySelector('.decision-pill.ask').textContent).toBe('等你投')
  const options = [...card.querySelectorAll('.decision-opt')]
  expect(options.map(o => o.getAttribute('role'))).toEqual(['radio', 'radio', 'radio'])
  expect(texts(card, '.decision-opt-note')).toEqual(['周六上午出发'])
  // Nobody's choice shows before this person has chosen: no counts, no names.
  expect(card.querySelector('.decision-results, .decision-voter, .decision-res-count')).toBeNull()
  expect(card.querySelector('.decision-progress').textContent).toBe('已投 1/3 · 投完能看到大家选了什么')
  const send = card.querySelector('[data-decision-send]')
  expect(send.disabled).toBe(true)
  click(window, options[0]); click(window, options[1])
  // One only: the second pick replaces the first.
  expect(options.map(o => o.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false'])
  expect(send.disabled).toBe(false)
  typeInto(window, card.querySelector('.decision-reason'), '下雨也不怕')
  click(window, send)
  await settle()
  expect(sent.find(c => c.url.endsWith('/api/decisions/d1/vote'))).toMatchObject({ method: 'POST', body: { choices: [2], reason: '下雨也不怕' } })
  // Drawn again from what the server answered: the votes, by name, the reasons, and an Agent's vote marked as one.
  const after = window.renderDecisionCard('d1')
  expect(after.querySelector('.decision-opt')).toBeNull()
  expect(texts(after, '.decision-res-count')).toEqual(['1 票 · 50%', '1 票 · 50%', '0 票'])
  expect(texts(after, '.decision-mine')).toEqual(['你选的'])
  expect(texts(after, '.decision-voter b')).toEqual(['李四', '钱七（我）'])
  expect(texts(after, '.decision-agent')).toEqual(['Agent 代记'])
  expect(texts(after, '.decision-voter-reason')).toEqual(['他说想活动一下', '下雨也不怕'])
  expect(texts(after, '.decision-pending')).toEqual(['还没投孙小'])
  // Changing one's vote opens the options again with the earlier choice and reason in place.
  click(window, [...after.querySelectorAll('button')].find(b => b.textContent === '改票'))
  const again = window.renderDecisionCard('d1')
  expect([...again.querySelectorAll('.decision-opt')].map(o => o.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false'])
  expect(again.querySelector('.decision-reason').value).toBe('下雨也不怕')
  expect(again.querySelector('[data-decision-send]').textContent).toBe('改好了')
})

test('several may be picked where the decision allows it; the vote carries them all, in order', async t => {
  const { window, document, sent } = await panelPage(t, { answer: call => call.url.endsWith('/vote') ? tallied({ multi: true, mine: { choices: [1, 3], reason: '', at: '2026-11-26T03:06:00.000Z', by: 'human', agent: null } }) : {} })
  window.state.me = { id: 'qian', name: '钱七' }
  window.putDecision(asked({ multi: true }))
  const card = window.renderDecisionCard('d1')
  document.body.append(card)
  const options = [...card.querySelectorAll('.decision-opt')]
  expect(options.map(o => o.getAttribute('role'))).toEqual(['checkbox', 'checkbox', 'checkbox'])
  click(window, options[2]); click(window, options[0]); click(window, options[1]); click(window, options[1])
  expect(options.map(o => o.getAttribute('aria-checked'))).toEqual(['true', 'false', 'true'])
  click(window, card.querySelector('[data-decision-send]'))
  await settle()
  expect(sent.find(c => c.url.endsWith('/vote')).body).toEqual({ choices: [1, 3], reason: '' })
})

test('the one who asked follows it: reminds those who have not voted, ends it with a conclusion, and writes one later', async t => {
  const { window, document, sent } = await panelPage(t, {
    answer: call => {
      if (call.url.endsWith('/nudge')) return { nudged: [{ id: 'sun', name: '孙小' }], decision: tallied({ isOwner: true, expected: false, mine: null, canNudge: true, canClose: true, canVote: false, nudgeAfter: '2099-01-01T00:00:00.000Z' }) }
      if (call.url.endsWith('/close')) return { decision: tallied({ isOwner: true, expected: false, mine: null, state: 'closed', closedBy: 'owner', conclusion: '去爬山', canVote: false }), pushed: true }
      return {}
    },
  })
  window.state.me = { id: 'wang', name: '王小明' }
  window.putDecision(tallied({ isOwner: true, expected: false, mine: null, canNudge: true, canClose: true, canVote: false }))
  let card = window.renderDecisionCard('d1')
  document.body.append(card)
  const button = (node, text) => [...node.querySelectorAll('button')].find(b => b.textContent === text)
  // Whoever asked sees all of it from the start, and what is left to do.
  expect(texts(card, '.decision-voter b')).toEqual(['李四', '钱七'])
  expect(button(card, '催一下（1）')).toBeTruthy()
  click(window, button(card, '催一下（1）'))
  await settle()
  expect(sent.find(c => c.url.endsWith('/api/decisions/d1/nudge'))).toMatchObject({ method: 'POST', body: {} })
  card = window.renderDecisionCard('d1')
  // Asked again within the half hour, the server would refuse: the page says so before anyone tries.
  expect(button(card, '刚催过').disabled).toBe(true)
  click(window, button(card, '结束投票'))
  card = window.renderDecisionCard('d1')
  document.body.replaceChildren(card)
  expect(card.querySelector('.decision-close-form .decision-note').textContent).toBe('还有 1 人没投，结束后就不能再投了')
  typeInto(window, card.querySelector('.decision-close-form textarea'), '去爬山')
  click(window, button(card, '结束并公布'))
  await settle()
  expect(sent.find(c => c.url.endsWith('/api/decisions/d1/close'))).toMatchObject({ method: 'POST', body: { conclusion: '去爬山' } })
  card = window.renderDecisionCard('d1')
  expect(card.querySelector('.decision-conclusion-text').textContent).toBe('去爬山')
  expect(card.querySelector('.decision-pill').textContent).toBe('已结束')
  expect(texts(card, '.decision-pending')).toEqual(['没投孙小'])
  // Ended by its time with no conclusion yet: one more line can still be put to everyone.
  window.putDecision(tallied({ isOwner: true, expected: false, mine: null, state: 'closed', closedBy: 'deadline', canVote: false, canConclude: true }))
  card = window.renderDecisionCard('d1')
  expect(card.querySelector('.decision-pill').textContent).toBe('已截止')
  expect(button(card, '写结论')).toBeTruthy()
})

test('the one who asked may vote like anyone: the same options, reason box and 投票, with how it stands beside each option; nothing marks it as waiting for them', async t => {
  const mineNow = { choices: [3], reason: '人多热闹', at: '2026-11-26T03:07:00.000Z', by: 'human', agent: null }
  const { window, document, sent } = await panelPage(t, {
    answer: call => call.url.endsWith('/vote') ? tallied({ isOwner: true, expected: true, mine: mineNow, voted: 3, total: 4, canNudge: true, canClose: true, canVote: true }) : {},
  })
  window.state.me = { id: 'wang', name: '王小明' }
  window.putDecision(tallied({ isOwner: true, expected: false, mine: null, canNudge: true, canClose: true, canVote: true }))
  let card = window.renderDecisionCard('d1')
  document.body.append(card)
  const button = (node, text) => [...node.querySelectorAll('button')].find(b => b.textContent === text)
  // What anyone asked gets: the options to pick, a reason, 投票. The one who asked keeps seeing how it stands meanwhile.
  expect(card.querySelectorAll('.decision-opt[role="radio"]')).toHaveLength(3)
  expect(card.querySelector('.decision-reason').placeholder).toBe('理由（可不填）')
  expect(button(card, '投票')).toBeTruthy()
  expect(texts(card, '.decision-opt-count')).toEqual(['1 票', '1 票', '0 票'])
  expect(texts(card, '.decision-pending')).toEqual(['还没投孙小'])
  // Following it as before: the reminder counts only those asked, ending is there; nothing says it waits for them.
  expect(button(card, '催一下（1）')).toBeTruthy()
  expect(button(card, '结束投票').className).toBe('ghost')
  expect(card.querySelector('.decision-pill')).toBeNull()
  expect(window.decisionNeedsMe('d1')).toBe(false)
  click(window, card.querySelector('.decision-opt[data-n="3"]'))
  typeInto(window, card.querySelector('.decision-reason'), '人多热闹')
  click(window, card.querySelector('[data-decision-send]'))
  await settle()
  expect(sent.find(c => c.url.endsWith('/api/decisions/d1/vote'))).toMatchObject({ method: 'POST', body: { choices: [3], reason: '人多热闹' } })
  card = window.renderDecisionCard('d1')
  expect(button(card, '改票')).toBeTruthy()
  expect(texts(card, '.decision-mine')).toEqual(['你选的'])
  expect(card.querySelector('.decision-opt-count')).toBeNull()
})

test('someone in the group who was not asked sees the options and how far it got, not the votes', async t => {
  const { window } = await panelPage(t)
  window.putDecision(asked({ expected: false, mine: null, canVote: false }))
  const card = window.renderDecisionCard('d1')
  expect(card.querySelector('[data-decision-send]')).toBeNull()
  expect(texts(card, '.decision-opt.is-plain .decision-opt-label')).toEqual(['1爬山', '2密室逃脱', '3聚餐'])
  expect(card.querySelector('.decision-progress').textContent).toBe('已投 1/3 · 这次没有请你投，结束后能看到结果')
})

test('what goes out when a decision is started, and the one thing missing when it cannot', async t => {
  const { window } = await panelPage(t)
  const draft = window.newDecisionDraft('  周五团建去哪？ ')
  draft.options = [{ label: '爬山', note: '周六上午', noteOpen: true }, { label: ' 密室逃脱 ', note: ' ', noteOpen: false }, { label: '', note: '', noteOpen: false }]
  expect(window.decisionPayload(draft)).toEqual({ question: '周五团建去哪？', options: [{ label: '爬山', note: '周六上午' }, { label: '密室逃脱' }], multi: false })
  draft.multi = true
  draft.detail = '预算人均 300'
  draft.due = 'tomorrow'
  const out = window.decisionPayload(draft)
  expect(out).toMatchObject({ multi: true, detail: '预算人均 300' })
  expect(new Date(out.dueAt).getHours()).toBe(18)
  const problem = change => { const d = { ...window.newDecisionDraft('定一下'), options: [{ label: 'A', note: '' }, { label: 'B', note: '' }], ...change }; try { window.decisionPayload(d); return '' } catch (error) { return error.message } }
  expect(problem({ question: ' ' })).toBe('先写要大家定什么')
  expect(problem({ options: [{ label: 'A', note: '' }, { label: ' ', note: '' }] })).toBe('至少要两个选项')
  expect(problem({ options: [{ label: '爬山', note: '' }, { label: '爬山 ', note: '' }] })).toBe('选项重复了：「爬山」')
  expect(problem({ due: 'custom', customDue: '' })).toBe('选一个截止时间，或者改成不设')
  expect(problem({ due: 'custom', customDue: '2020-01-01T10:00' })).toBe('截止时间要晚于现在')
})

test('started from a group\'s input box, it goes to that group with what the box held as its question', async t => {
  const { window, document, sent } = await panelPage(t, { answer: call => call.method === 'POST' && call.url.endsWith('/api/decisions') ? asked({ isOwner: true }) : {} })
  // Open to answer decisions but not to start them (while a few people try them out): nothing to fill in.
  window.state.decisionsOn = true
  window.openDecisionDialog({ kind: 'group', id: 'g1', name: '北山酒店排期' }, { question: '周五团建去哪？' })
  expect(document.getElementById('decision-dialog').open).toBeFalsy()
  window.state.decisionsStart = true
  window.openDecisionDialog({ kind: 'group', id: 'g1', name: '北山酒店排期' }, { question: '周五团建去哪？' })
  const fields = document.getElementById('decision-dialog-fields')
  expect(document.getElementById('decision-dialog-target').textContent).toBe('发到群「北山酒店排期」，群里其他人都能投')
  expect(fields.querySelector('.decision-edit-question').value).toBe('周五团建去哪？')
  typeInto(window, fields.querySelector('[data-option="0"]'), '爬山')
  click(window, document.getElementById('decision-dialog-send'))
  await settle()
  // One option is not a choice: nothing went out.
  expect(sent.some(c => c.method === 'POST' && c.url.endsWith('/api/decisions'))).toBe(false)
  typeInto(window, fields.querySelector('[data-option="1"]'), '聚餐')
  click(window, document.getElementById('decision-dialog-send'))
  await settle()
  const started = sent.find(c => c.method === 'POST' && c.url.endsWith('/api/decisions'))
  expect(started.body).toMatchObject({ question: '周五团建去哪？', options: [{ label: '爬山' }, { label: '聚餐' }], multi: false, group: 'g1' })
  expect(started.body.requestId).toEqual(expect.any(String))
  expect(document.getElementById('decision-dialog').open).toBe(false)
})

test('a decision waiting for this person marks the conversation it came in, ahead of @, and counts once', async t => {
  const { window } = await panelPage(t)
  const row = extra => ({ entryKind: 'group', unread: 0, calls: 0, mentions: 0, openForMe: 0, votes: 0, muted: false, settled: false, archived: false, ...extra })
  expect(window.sideRowBadge(row({ votes: 1, mentions: 1 }))).toMatchObject({ needsMe: true, dot: 'mention', tag: '待投票', bold: true })
  expect(window.sideRowBadge(row({ votes: 1, muted: true, settled: true }))).toMatchObject({ dot: 'mention', tag: '待投票' })
  expect(window.sideRowBadge(row({ votes: 1, calls: 1 }))).toMatchObject({ dot: 'ask', tag: '等你定' })
  // The unread mention that brought the decision is the same thing to do: not counted twice in a group.
  expect(window.actionableCount([{ unread: 0, votes: 1 }], [row({ votes: 1, mentions: 1 }), row({ votes: 2 })])).toBe(1 + 1 + 2)
  // Two waiting, one of whose mentions was read already: both still count.
  expect(window.actionableCount([], [row({ votes: 2, mentions: 1 })])).toBe(2)
  expect(window.actionableCount([], [row({ votes: 1, mentions: 3 })])).toBe(3)
  window.state.decisionWaiting = [
    { id: 'd1', target: 'group', group: { id: 'g1' }, from: { id: 'wang' } },
    { id: 'd2', target: 'people', group: null, from: { id: 'zhao' } },
    { id: 'd3', target: 'people', group: null, from: { id: 'zhao' } },
  ]
  expect(Object.fromEntries(window.decisionsWaitingBy())).toEqual({ 'group:g1': 1, 'person:zhao': 2 })
})

test('between two people the decision is its card: the vote it was answered with is not a reply of its own', async t => {
  const { window } = await panelPage(t)
  window.state.decisionsOn = true
  window.state.me = { id: 'li', name: '李四' }
  window.putDecision(tallied({ id: 'd2', target: 'people', group: null, messageId: 'msg1', mine: { choices: [1], reason: '', at: '2026-11-26T03:05:00.000Z', by: 'human', agent: null } }))
  const decision = { id: 'msg1', kind: 'task', from: '王小明', fromId: 'wang', to: '李四', toId: 'li', mine: false, read: true, body: '【决策】周五团建去哪？\n单选，选一个：\n1. 爬山\n2. 密室逃脱\n请在搭子面板里点选。', sentAt: '2026-11-26T03:00:00.000Z',
    taskId: 't1', decision: { id: 'd2' }, outcome: 'done', outcomeNote: '选了 1「爬山」', outcomeAt: '2026-11-26T03:05:00.000Z', attachments: [] }
  const nudge = { id: 'msg2', kind: 'message', from: '王小明', fromId: 'wang', to: '李四', toId: 'li', mine: false, read: true, body: '【决策提醒】「周五团建去哪？」还等你投票，请在搭子面板里点选。', sentAt: '2026-11-26T03:10:00.000Z', decision: { id: 'd2', nudge: true }, attachments: [] }
  const nodes = window.renderDmItems([decision, nudge])
  expect(nodes).toHaveLength(2)
  expect(nodes[0].classList.contains('decision-item')).toBe(true)
  expect(nodes[0].querySelector('.decision-card').dataset.decisionId).toBe('d2')
  expect(nodes[0].textContent).not.toContain('选了 1「爬山」')
  // A reminder stays a message, with one step to the decision; it is answered, so the step only shows it.
  expect(nodes[1].querySelector('.msg-body').textContent).toContain('【决策提醒】')
  expect(texts(nodes[1], '.action-whisper .act-link')).toContain('看决策')
})

test('decisions not open to this person: its message is the job an older client shows, answered the usual way', async t => {
  const { window } = await panelPage(t)
  window.state.me = { id: 'li', name: '李四' }
  const job = { id: 'msg1', kind: 'task', from: '王小明', fromId: 'wang', to: '李四', toId: 'li', mine: false, read: true, body: '【决策】周五团建去哪？\n单选，选一个：\n1. 爬山\n2. 密室逃脱\n请在搭子面板里点选。', sentAt: '2026-11-26T03:00:00.000Z',
    taskId: 't1', decision: { id: 'd2' }, attachments: [] }
  const nudge = { id: 'msg2', kind: 'message', from: '王小明', fromId: 'wang', to: '李四', toId: 'li', mine: false, read: true, body: '【决策提醒】「周五团建去哪？」还等你投票，请在搭子面板里点选。', sentAt: '2026-11-26T03:10:00.000Z', decision: { id: 'd2', nudge: true }, attachments: [] }
  const [first, second] = window.renderDmItems([job, nudge])
  expect([first, second].some(n => n.querySelector('.decision-card'))).toBe(false)
  expect(first.classList.contains('decision-item')).toBe(false)
  expect(first.textContent).toContain('【决策】周五团建去哪？')
  // The job is answered as any job is; the reminder brings no step to a decision that cannot be opened.
  expect(texts(first, '.action-whisper .act-link')).toEqual(['回复', '转给 AI', '完成', '不处理'])
  expect([...texts(first, '.act-link'), ...texts(second, '.act-link')]).not.toContain('看决策')
  expect(texts(second, '.act-link')).not.toContain('去投票')
})

test('the reminder button counts only those still to vote: not those who answered the old way or whose job was ended', async t => {
  const { window } = await panelPage(t)
  window.state.me = { id: 'wang', name: '王小明' }
  window.putDecision(tallied({ isOwner: true, expected: false, mine: null, canNudge: true, canClose: true, canVote: false,
    ballots: [
      { id: 'li', name: '李四', state: 'voted', choices: [1], reason: '', at: '2026-11-26T03:05:00.000Z', by: 'human', agent: null, note: '' },
      { id: 'qian', name: '钱七', state: 'replied', choices: null, reason: '', at: null, by: null, agent: null, note: '我觉得爬山好' },
      { id: 'sun', name: '孙小', state: 'pending', choices: null, reason: '', at: null, by: null, agent: null, note: '' },
      { id: 'zhao', name: '赵六', state: 'cancelled', choices: null, reason: '', at: null, by: null, agent: null, note: '' },
    ],
    pending: [{ id: 'sun', name: '孙小' }, { id: 'zhao', name: '赵六' }] }))
  const card = window.renderDecisionCard('d1')
  expect([...card.querySelectorAll('button')].map(b => b.textContent)).toContain('催一下（1）')
})

test('a decision sent to several people is found from its job, by the list or by the message that carries it', async t => {
  const { window } = await panelPage(t)
  window.state.decisionsOn = true
  window.state.decisionMine = [{ id: 'd9', taskId: 't9', question: '下周例会改到周几？', state: 'open', voted: 1, total: 3 }]
  expect(window.decisionForTask({ id: 't9' })).toMatchObject({ id: 'd9', question: '下周例会改到周几？' })
  window.state.decisionMine = []
  window.state.sent = [{ id: 'm1', task: 't8', mine: true, decision: { id: 'd8' }, body: '【决策】要不要换供应商？' }]
  expect(window.decisionForTask({ id: 't8' })).toMatchObject({ id: 'd8' })
  expect(window.decisionForTask({ id: 't7' })).toBeNull()
})

// Options with pictures, as the server shows them: each picture is read through the message the decision came in.
const pic = (n, fileName) => ({ fileId: String(n).repeat(32), fileName, fileSize: 2048 })
const pictured = options => options.map((o, i) => (i < 2 ? { ...o, image: pic(i + 1, `logo-${i + 1}.png`) } : o))

test('options with pictures: each beside its option, all opened large together in their order, and looking at one never picks it', async t => {
  const { window, document } = await panelPage(t)
  window.state.me = { id: 'qian', name: '钱七' }
  // Pictures already fetched once are shown from the page's cache, as the panel does.
  window.state.imageBlobCache.set(pic(1).fileId, { url: 'blob:logo-1' })
  window.state.imageBlobCache.set(pic(2).fileId, { url: 'blob:logo-2' })
  window.putDecision(asked({ options: pictured(asked().options), fileMessageId: 'm1' }))
  let card = window.renderDecisionCard('d1')
  document.body.append(card)
  // To vote: a square to the left of each option, an empty one where an option has no picture.
  expect(card.querySelectorAll('.decision-opt-line')).toHaveLength(3)
  expect([...card.querySelectorAll('.decision-opt-line .decision-thumb img')].map(img => img.getAttribute('src'))).toEqual(['blob:logo-1', 'blob:logo-2'])
  expect(card.querySelectorAll('.decision-thumb.is-empty')).toHaveLength(1)
  click(window, card.querySelector('[data-decision-image="2"]'))
  expect(document.getElementById('image-lightbox').open).toBe(true)
  expect(window.state.lightbox.index).toBe(1)
  expect(window.state.lightbox.items.map(item => item.caption)).toEqual(['1. 爬山', '2. 密室逃脱'])
  expect(window.state.lightbox.items[0]).toMatchObject({ isGroup: true, groupId: 'g1', messageId: 'm1', fileId: pic(1).fileId, fileName: 'logo-1.png' })
  expect(document.getElementById('lightbox-caption').textContent).toBe('2. 密室逃脱')
  expect([...card.querySelectorAll('.decision-opt')].map(b => b.getAttribute('aria-checked'))).toEqual(['false', 'false', 'false'])
  // How it fell, once this person has voted: the picture beside each count.
  window.putDecision(tallied({ options: pictured(tallied().options), fileMessageId: 'm1', mine: { choices: [2], reason: '', at: '2026-11-26T03:06:00.000Z', by: 'human', agent: null } }))
  card = window.renderDecisionCard('d1')
  expect(card.querySelectorAll('.decision-res.has-thumb .decision-thumb.sm')).toHaveLength(2)
  expect(texts(card, '.decision-res.has-thumb .decision-res-count')).toEqual(['1 票 · 50%', '1 票 · 50%'])
  // Someone who was not asked sees the options, with their pictures.
  window.putDecision(asked({ options: pictured(asked().options), fileMessageId: 'm1', expected: false, mine: null, canVote: false }))
  card = window.renderDecisionCard('d1')
  expect(card.querySelectorAll('.decision-opt.is-plain.has-thumb .decision-thumb')).toHaveLength(2)
  // Between two people: read through the job this person got.
  window.putDecision(asked({ options: pictured(asked().options), target: 'people', group: null, fileMessageId: 'job-qian' }))
  card = window.renderDecisionCard('d1')
  click(window, card.querySelector('[data-decision-image="1"]'))
  expect(window.state.lightbox.items.map(item => [item.isGroup, item.messageId, item.fileId])).toEqual([[false, 'job-qian', pic(1).fileId], [false, 'job-qian', pic(2).fileId]])
  expect(window.state.lightbox.index).toBe(0)
})

test('starting one, an option takes a picture: it goes up at once, the decision names it, and one still going up or with no name holds the send', async t => {
  const { window, document, sent } = await panelPage(t, {
    answer: call => (call.url.endsWith('/api/messages/files') ? { fileId: 'a'.repeat(32), fileName: 'C 灵动岛.png', fileSize: 4096 } : {}),
  })
  window.URL.createObjectURL = () => 'blob:local'
  window.URL.revokeObjectURL = () => {}
  const draft = window.newDecisionDraft('搭子客户端新 Logo 选哪个？')
  Object.assign(draft.options[0], { label: 'C 灵动岛' })
  Object.assign(draft.options[1], { label: 'E 折角签' })
  const host = document.createElement('div')
  document.body.append(host)
  const redraw = () => window.renderDecisionEditor(host, draft)
  redraw()
  expect(texts(host, '[data-option-image]')).toEqual(['加图', '加图'])
  // Not a picture, or too big: said at once, nothing goes up.
  await window.attachDecisionImage(draft.options[0], new window.File(['x'], '说明.pdf', { type: 'application/pdf' }), redraw)
  const big = new window.File(['x'], '大图.png', { type: 'image/png' })
  Object.defineProperty(big, 'size', { value: 11 * 1024 * 1024 })
  await window.attachDecisionImage(draft.options[0], big, redraw)
  expect(texts(document, '#toast-host .toast')).toEqual(['选项图片只能是 png、jpg、webp 或 gif', '选项图片最大 10 MB'])
  expect(sent.filter(c => c.url.endsWith('/api/messages/files'))).toEqual([])
  // A picture: up at once, kept in this person's space like any file for a message, shown small on its option.
  const going = window.attachDecisionImage(draft.options[0], new window.File(['png'], 'C 灵动岛.png', { type: 'image/png' }), redraw)
  expect(draft.options[0].image).toMatchObject({ uploading: true, fileName: 'C 灵动岛.png' })
  expect(() => window.decisionPayload(draft)).toThrow('图片还在上传，传完再发')
  expect(texts(host, '.decision-edit-img-state')).toEqual(['上传中…'])
  await going
  const upload = sent.find(c => c.url.endsWith('/api/messages/files'))
  expect(upload.method).toBe('POST')
  expect(JSON.parse(upload.body.get('meta'))).toEqual({ fileName: 'C 灵动岛.png' })
  expect(upload.body.get('file').size).toBe(3)
  expect(draft.options[0].image).toMatchObject({ fileId: 'a'.repeat(32), fileName: 'C 灵动岛.png', fileSize: 4096 })
  expect(host.querySelector('.decision-edit-img img').getAttribute('src')).toBe('blob:local')
  expect(window.decisionPayload(draft).options).toEqual([{ label: 'C 灵动岛', image: { fileId: 'a'.repeat(32) } }, { label: 'E 折角签' }])
  // A picture on an option with no name yet is not dropped without a word.
  draft.options[0].label = ''
  expect(() => window.decisionPayload(draft)).toThrow('第 1 个选项有图，还要写个名字')
  draft.options[0].label = 'C 灵动岛'
  // Taken off: the option goes back to having none.
  click(window, host.querySelector('[aria-label="去掉选项 1 的图"]'))
  expect(draft.options[0].image).toBeNull()
  expect(window.decisionPayload(draft).options).toEqual([{ label: 'C 灵动岛' }, { label: 'E 折角签' }])
})

test('a picture that does not go up is said so and leaves the option without one; one swapped mid-way keeps the last; an ended session signs in again', async t => {
  let answers = []
  const { window, document } = await panelPage(t, { answer: call => (call.url.endsWith('/api/messages/files') ? answers.shift() : {}) })
  window.URL.createObjectURL = () => 'blob:local'
  window.URL.revokeObjectURL = () => {}
  const draft = window.newDecisionDraft('Logo 选哪个？')
  const host = document.createElement('div')
  document.body.append(host)
  const redraw = () => window.renderDecisionEditor(host, draft)
  redraw()
  const png = name => new window.File(['png'], name, { type: 'image/png' })
  // Too big for the server, the server failing, an answer that is not a kept file: each said, nothing kept, 加图 again.
  answers = [[413, { error: '消息附件最大 50 MB；更大的文件请放网盘发链接' }], [500, '出错了'], [200, { ok: true }]]
  for (const name of ['a.png', 'b.png', 'c.png']) await window.attachDecisionImage(draft.options[0], png(name), redraw)
  expect(draft.options[0].image).toBeNull()
  expect(texts(document, '#toast-host .toast')).toEqual(['图片没传上去：消息附件最大 50 MB；更大的文件请放网盘发链接', '图片没传上去：上传失败', '图片没传上去：上传失败'])
  expect(texts(host, '[data-option-image]')).toEqual(['加图', '加图'])
  // Another picked while the first was still going up: the last one picked is the one the option keeps.
  answers = [[200, { fileId: '1'.repeat(32), fileName: 'first.png', fileSize: 3 }], [200, { fileId: '2'.repeat(32), fileName: 'second.png', fileSize: 3 }]]
  await Promise.all([window.attachDecisionImage(draft.options[1], png('first.png'), redraw), window.attachDecisionImage(draft.options[1], png('second.png'), redraw)])
  expect(draft.options[1].image).toMatchObject({ fileId: '2'.repeat(32), fileName: 'second.png' })
  // A session that has ended: the page asks to sign in again, and the option has no picture.
  answers = [[401, { error: '面板会话已过期' }]]
  await window.attachDecisionImage(draft.options[0], png('d.png'), redraw)
  expect(draft.options[0].image).toBeNull()
  expect(document.getElementById('gate').hidden).toBe(false)
  expect(document.getElementById('gate-text').textContent).toBe('面板会话已过期，请重新打开。')
})

test('a link straight to a decision is taken from the address, with or without a ticket, and opened once', async t => {
  const { window } = await panelPage(t)
  const id = 'B8F54826-0000-4000-8000-000000000001'
  expect(window.decisionInLink(`#d=${id}`)).toBe(id.toLowerCase())
  expect(window.decisionInLink(`#t=abc&d=${id}`)).toBe(id.toLowerCase())
  expect(window.decisionInLink('#t=abc')).toBe('')
  expect(window.decisionInLink(`#d=${id}x`)).toBe('')
  expect(window.decisionInLink(`#d=${'-'.repeat(36)}`)).toBe('')
  expect(window.decisionInLink(`#d=${id.replaceAll('-', '')}aaaa`)).toBe('')
  window.rememberDecisionToOpen(id)
  expect(window.takeDecisionToOpen()).toBe(id.toLowerCase())
  expect(window.takeDecisionToOpen()).toBe('')
})
