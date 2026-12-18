// @vitest-environment node
// The panel's groups, group tasks, goals, decisions, fact conflicts and group details in English (the panel-b part of
// docs/i18n.md): the page's own words come from server/i18n/locales/en/panel-b.json, people's names and what they
// wrote stay as they are, and the words handed to an AI keep their commands and numbers in either language. Parts are
// drawn from the page's own functions in JSDOM; the last cases run the real page against the whole of Dazi in
// memory (src/panel-open-fixture.mjs) and switch its language in place.
import { expect, test, vi } from 'vitest'
import { JSDOM, VirtualConsole } from 'jsdom'
import { openPanelFixture, PANEL } from './panel-open-fixture.mjs'
import { pageI18n, panelTemplate, t as say } from './test/i18n.mjs'

vi.setConfig({ testTimeout: 30000 })
const CJK = /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/
const en = (key, params) => say('en', key, params)
const zh = (key, params) => say('zh-CN', key, params)

/** The page from disk in `locale`, its script run without starting; the functions a case draws with are put on window. */
async function panelPage(t_, { locale = 'en', answer = () => ({}) } = {}) {
  const html = (await panelTemplate({ locale }))
    .replaceAll('__NONCE__', 'n').replaceAll('__AVATARS__', 'v').replaceAll('__PANEL_VERSION__', 'v').replaceAll('__TAB_ICONS__', '')
  // An AI assistant's own link (claude://…) is not a page JSDOM can go to: that is all it says, and it is not a failure here.
  const virtualConsole = new VirtualConsole()
  virtualConsole.on('jsdomError', error => { if (!/navigation/i.test(String(error?.message))) console.error(error) })
  const dom = new JSDOM(html, { url: 'http://127.0.0.1/app', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole })
  t_.onTestFinished(() => dom.window.close())
  const { window } = dom, sent = [], copied = []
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
  window.HTMLDialogElement.prototype.showModal ??= function () { this.open = true }
  window.HTMLDialogElement.prototype.close ??= function () { this.open = false; this.dispatchEvent(new window.Event('close')) }
  Object.defineProperty(window.HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.isConnected ? this.parentNode : null } })
  Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { writeText: async text => { copied.push(text) } } })
  const script = window.document.querySelector('script[nonce]').textContent
  const exposed = 'state, I18N, renderDecisionCard, putDecision, decisionPayload, newDecisionDraft, openDecisionDialog, renderConflictCard, renderDetail, '
    + 'deliveryLines, lineViewKey, lineView, renderReturnCards, renderGroupItems, renderGoalTaskLine, foldGoalTasks, goalSeatChips, groupItemPrompt, goalPrompt, buildDmPrompt, acceptGoalInvite, sideRowBadge'
  expect(script).toContain('  start()\n})()')
  window.eval(script.replace('  start()\n})()', `  Object.assign(window, { ${exposed} })\n})()`))
  const toasts = () => [...window.document.querySelectorAll('#toast-host .toast')].map(n => n.textContent)
  return { window, document: window.document, sent, copied, toasts }
}
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 0)) }
const click = (window, node) => node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
const texts = (root, selector) => [...root.querySelectorAll(selector)].map(n => n.textContent.trim())
const button = (root, text) => [...root.querySelectorAll('button')].find(b => b.textContent === text)

// A decision as the server shows it (the same shape panel-decisions.test.mjs uses).
const asked = (extra = {}) => ({
  id: 'd1', question: '周五团建去哪？', detail: '', multi: false,
  options: [{ n: 1, label: '爬山', note: '周六上午出发' }, { n: 2, label: '密室逃脱', note: '' }, { n: 3, label: '聚餐', note: '' }],
  from: { id: 'wang', name: '王小明', agent: null }, target: 'group', group: { id: 'g1', name: '北山酒店排期', messageId: 'm1' }, messageId: null,
  state: 'open', dueAt: null, createdAt: '2026-11-26T03:00:00.000Z', closedAt: null, closedBy: null, conclusion: '', concludedAt: null,
  total: 3, voted: 1, isOwner: false, expected: true, mine: { choices: null, reason: '', at: null, by: null, agent: null },
  results: false, canVote: true, canClose: false, canConclude: false, canNudge: false, nudgeAfter: null, ballots: [], pending: [], ...extra,
})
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

test('a decision card in English: before voting, the vote, how it fell, and what the one who asked can do', async t_ => {
  const { window, document, toasts } = await panelPage(t_, {
    answer: call => call.url.endsWith('/vote') ? tallied({ mine: { choices: [2], reason: '下雨也不怕', at: '2026-11-26T03:06:00.000Z', by: 'human', agent: null } }) : {},
  })
  window.state.me = { id: 'qian', name: '钱七' }
  window.putDecision(asked())
  let card = window.renderDecisionCard('d1')
  document.body.append(card)
  expect(card.querySelector('.decision-kind').textContent).toBe('Decision · Pick one')
  expect(card.querySelector('.decision-pill.ask').textContent).toBe('Your vote')
  expect(card.querySelector('.decision-progress').textContent).toBe('1/3 voted · Vote to see what everyone picked')
  expect(card.querySelector('.decision-reason').placeholder).toBe('Reason (optional)')
  expect(card.querySelector('[data-decision-send]').textContent).toBe('Vote')
  // What people wrote is shown as they wrote it.
  expect(card.querySelector('.decision-question').textContent).toBe('周五团建去哪？')
  click(window, card.querySelectorAll('.decision-opt')[1])
  click(window, card.querySelector('[data-decision-send]'))
  await settle()
  expect(toasts()).toEqual([en('panel.b.decision.voted')])
  card = window.renderDecisionCard('d1')
  expect(texts(card, '.decision-res-count')).toEqual(['1 vote · 50%', '1 vote · 50%', '0 votes'])
  expect(texts(card, '.decision-mine')).toEqual(['Your pick'])
  expect(texts(card, '.decision-voter b')).toEqual(['李四', '钱七 (me)'])
  expect(texts(card, '.decision-agent')).toEqual(['Via Agent'])
  expect(card.querySelector('.decision-agent').title).toBe('Recorded by Claude as the person said')
  expect(texts(card, '.decision-pending')).toEqual(['Not voted yet孙小'])
  expect(button(card, 'Change vote')).toBeTruthy()
  click(window, button(card, 'Change vote'))
  expect(window.renderDecisionCard('d1').querySelector('[data-decision-send]').textContent).toBe('Update vote')

  // The one who asked: the reminder counts those still to vote, ending warns how many have not, in the right number.
  window.state.me = { id: 'wang', name: '王小明' }
  const owner = extra => tallied({ isOwner: true, expected: false, mine: null, canNudge: true, canClose: true, canVote: false, ...extra })
  window.putDecision(owner())
  card = window.renderDecisionCard('d1')
  expect(button(card, 'Remind (1)').title).toBe(en('panel.b.decision.nudgeTitle'))
  click(window, button(card, 'End voting'))
  card = window.renderDecisionCard('d1')
  expect(card.querySelector('.decision-close-form .decision-note').textContent).toBe('1 person hasn\'t voted. Once it ends, nobody can vote.')
  expect(card.querySelector('.decision-close-form textarea').placeholder).toBe(en('panel.b.decision.conclusionOptional'))
  expect(texts(card, '.decision-close-form button')).toEqual(['Cancel', 'End and announce'])
  window.putDecision(owner({ pending: [{ id: 'sun', name: '孙小' }, { id: 'zhou', name: '周八' }] }))
  card = window.renderDecisionCard('d1')
  expect(card.querySelector('.decision-close-form .decision-note').textContent).toBe('2 people haven\'t voted. Once it ends, nobody can vote.')
  click(window, button(card, 'Cancel'))
  // Ended: by its time, then with the conclusion written later; a reminder sent a moment ago cannot be sent again yet.
  window.putDecision(owner({ state: 'closed', closedBy: 'deadline', canClose: false, canNudge: false, canConclude: true }))
  card = window.renderDecisionCard('d1')
  expect([card.querySelector('.decision-pill').textContent, texts(card, '.decision-pending')]).toEqual(['Past deadline', ['Didn\'t vote孙小']])
  expect(button(card, 'Write conclusion')).toBeTruthy()
  window.putDecision(owner({ state: 'open', nudgeAfter: '2099-01-01T00:00:00.000Z' }))
  expect(button(window.renderDecisionCard('d1'), 'Just reminded').disabled).toBe(true)
  // Someone in the group who was not asked.
  window.putDecision(asked({ expected: false, mine: null, canVote: false }))
  expect(window.renderDecisionCard('d1').querySelector('.decision-progress').textContent).toBe('1/3 voted · You weren\'t asked this time; you\'ll see the result when it ends')
  // Nothing of the page's own is left in Chinese on the card on screen: its kind, its state, how far it got, what to press.
  const own = [...document.querySelectorAll('.decision-card .decision-kind, .decision-card .decision-pill, .decision-card .decision-progress, .decision-card .decision-actions button')]
  expect(own.length).toBeGreaterThan(3)
  for (const node of own) expect(node.textContent).not.toMatch(CJK)
})

test('starting a decision in English: what is missing is said in English, and an open dialog is drawn again when the language changes', async t_ => {
  const { window, document } = await panelPage(t_, { locale: 'zh-CN' })
  window.state.decisionsOn = window.state.decisionsStart = true
  window.openDecisionDialog({ kind: 'group', id: 'g1', name: '北山酒店排期' }, { question: '周五团建去哪？' })
  const fields = document.getElementById('decision-dialog-fields')
  const labels = () => texts(fields, '.field-label')
  expect(document.getElementById('decision-dialog-target').textContent).toBe(zh('panel.b.decision.dialog.toGroup', { name: '北山酒店排期' }))
  expect(labels()).toEqual(['问题', '选项', '怎么选', '截止时间'])
  fields.querySelector('[data-option="0"]').value = '爬山'
  fields.querySelector('[data-option="0"]').dispatchEvent(new window.Event('input', { bubbles: true }))
  // The person reads English now: the dialog says the same in English, and what was typed stays.
  window.I18N.setLocale('en')
  expect(document.getElementById('decision-dialog-target').textContent).toBe('To the group “北山酒店排期”; everyone else in it can vote')
  expect(labels()).toEqual(['Question', 'Options', 'How to vote', 'Deadline'])
  expect(document.getElementById('decision-dialog-send').textContent).toBe('Send decision')
  expect([fields.querySelector('.decision-edit-question').value, fields.querySelector('[data-option="0"]').value]).toEqual(['周五团建去哪？', '爬山'])
  expect([fields.querySelector('[data-option="1"]').placeholder, texts(fields, '.seg button')]).toEqual(['Option 2', ['Pick one', 'Pick any']])
  const due = texts(fields, '.decision-chips button')
  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1); tomorrow.setHours(18, 0, 0, 0)
  expect([due[0], due.at(-1)]).toEqual(['None', 'Custom'])
  expect(due).toContain(pageI18n('en').fmt.dayTime(tomorrow))
  expect(texts(fields, '[data-option-image]')).toEqual(['Add picture', 'Add picture'])
  // What is still missing, one thing at a time.
  const problem = change => { const d = { ...window.newDecisionDraft('定一下'), options: [{ label: 'A', note: '' }, { label: 'B', note: '' }], ...change }; try { window.decisionPayload(d); return '' } catch (error) { return error.message } }
  expect(problem({ question: ' ' })).toBe('First write what everyone should decide.')
  expect(problem({ options: [{ label: 'A', note: '' }, { label: ' ', note: '' }] })).toBe('Give at least two options.')
  expect(problem({ options: [{ label: '爬山', note: '' }, { label: '爬山 ', note: '' }] })).toBe('Two options are the same: “爬山”.')
  expect(problem({ due: 'custom', customDue: '' })).toBe('Pick a deadline, or choose None.')
  expect(problem({ options: [{ label: '', note: '', image: { fileId: 'f' } }, { label: 'B', note: '' }, { label: 'C', note: '' }] })).toBe('Option 1 has a picture but needs a name too.')
})

// A fact conflict as the server shows it to someone asked to settle it.
const conflictOf = (extra = {}) => ({
  id: 'c1', status: 'open', source: 'scan', question: '报价含不含税？', createdAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  project: { id: 'p1', name: '北山酒店' }, canAnswer: true, picks: ['new', 'existing', 'other', 'not_conflict'], mine: null, answers: [],
  new: { title: '报价口径', author: { name: '李四' }, time: '2026-11-20', quote: '含税价', uri: 'viking://p1/沉淀/a', isClaim: true },
  existing: { title: '旧报价', author: { name: '王五' }, time: '2026-10-01', quote: '不含税', uri: 'viking://p1/沉淀/b', isClaim: true },
  ...extra,
})

test('a fact conflict in English: the two sides, the four answers, what each one leads to, the settled line and the list', async t_ => {
  const { window, document } = await panelPage(t_)
  window.state.me = { id: 'zhao', name: '赵六' }
  let card = window.renderConflictCard(conflictOf())
  expect(card.querySelector('.conflict-status-label').textContent).toBe('Conflict found in a sweep')
  expect(card.querySelector('.conflict-top-left').textContent).toContain('5 minutes ago')
  expect(texts(card, '.conflict-side-tag')).toEqual(['New', 'Original'])
  expect(texts(card, '.conflict-quote')).toEqual(['“含税价”', '“不含税”'])
  expect(card.querySelector('.conflict-entry-btn').title).toBe('Open the entry “报价口径”')
  expect(card.querySelector('.conflict-actions').getAttribute('aria-label')).toBe('Choose which is right')
  expect(texts(card, '.conflict-pick-btn')).toEqual(['The new one is right', 'The original is right', 'Neither is right', 'Not a conflict'])
  // Each answer says what it does before it is sent.
  window.state.conflictDrafts.set('c1', { pick: 'new', statement: '', note: '', editing: true })
  card = window.renderConflictCard(conflictOf())
  expect(card.querySelector('.conflict-consequence').textContent).toBe('Once this is settled, the original, “旧报价”, will be marked as outdated.')
  expect(texts(card, '.conflict-editor-foot button')).toEqual(['Cancel', 'Confirm “The new one is right”'])
  window.state.conflictDrafts.set('c1', { pick: 'other', statement: '', note: '', editing: true })
  card = window.renderConflictCard(conflictOf({ existing: { ...conflictOf().existing, isClaim: false } }))
  expect(card.querySelector('.conflict-consequence').textContent).toBe(en('panel.b.conflict.consequence.rewriteKeepsEvidence'))
  expect([card.querySelector('.conflict-field-head span').textContent, card.querySelector('.conflict-field textarea').placeholder])
    .toEqual(['Correct statement (required)', 'Write the correct current statement (required, up to 500 characters)'])
  expect(button(card, 'Send new statement').disabled).toBe(true)
  window.state.conflictDrafts.delete('c1')
  // Settled: who settled it, what that did, and the answers given, by whom.
  const settled = conflictOf({ status: 'resolved', resolution: { by: { name: '赵六' }, pick: 'new', note: '以合同为准' },
    answers: [{ by: { id: 'li', name: '李四' }, pick: 'new', fromAgent: 'claude', note: '合同第 3 条' }] })
  card = window.renderConflictCard(settled)
  expect(card.querySelector('.conflict-summary-main strong').textContent).toBe('赵六 confirmed “The new one is right”')
  expect(card.querySelector('.conflict-summary-main > span:not(.conflict-status-dot)').textContent).toBe('· Marked as outdated: “旧报价”')
  expect(button(card, 'Show the quotes ▸')).toBeTruthy()
  window.state.expandedConflictCards.add('c1')
  card = window.renderConflictCard(settled)
  expect([card.querySelector('.conflict-answer-who').textContent, card.querySelector('.conflict-answer-pick').textContent]).toEqual(['李四 (answered by an Agent)', 'chose “The new one is right”'])
  expect(window.renderConflictCard(conflictOf({ status: 'withdrawn' })).querySelector('strong').textContent).toBe('Withdrawn')
  // The list of conflicts, as the main view shows it.
  Object.assign(window.state, { conflictsAvailable: true, conflictsOpen: [conflictOf({ mine: 'new' })], conflictsTab: 'open', current: 'conflicts' })
  window.renderDetail()
  expect([document.getElementById('chat-title').textContent, document.getElementById('chat-sub').textContent]).toEqual(['Fact conflicts', '1 to confirm'])
  const list = document.getElementById('message-detail')
  expect(texts(list, '.conflict-list-meta .conflict-status-label')).toEqual(['To confirm'])
  expect(texts(list, '.conflict-list-authors')).toEqual(['New: 李四 (me) · Original: 王五'])
  expect(texts(list, '.conflict-list-action')).toEqual(['Handle here ▸'])
  expect(texts(document.getElementById('chat-head-tools'), '.seg button')).toEqual(['Open', 'All'])
})

test('a goal group in English: one line per job and what it says, the seats, and the sidebar\'s tags', async t_ => {
  const { window } = await panelPage(t_)
  window.state.me = { id: 'wang', name: '王小明' }
  let seq = 0
  const at = minute => new Date(Date.UTC(2026, 10, 23, 1, minute)).toISOString()
  const msg = extra => ({ id: `m${++seq}`, seq, fromId: 'wang', from: '王小明', mentions: [], sentAt: at(seq), kind: 'message', ...extra })
  const task = (body, people, extra = {}) => msg({ kind: 'task', body, fromAgent: 'claude', task: { people }, ...extra })
  const seat = (agent, state, extra = {}) => ({ id: 'wang', name: '王小明', agent, state, at: at(40), ...extra })
  const done = task('被收起的群要找得到', [seat('antigravity', 'done', { at: at(59) })])
  const doneReport = msg({ kind: 'report', body: '三轮评审过了，已上生产', fromAgent: 'antigravity', replyToId: done.id })
  const declined = task('把生产库导一份出来', [seat('antigravity', 'declined')])
  const declinedReport = msg({ kind: 'report', body: '凭证类不做，请本人处理', fromAgent: 'antigravity', replyToId: declined.id })
  const queued = task('服务端：主人指挥自己的 Agent', [{ id: 'li', name: '李四', agent: 'codex', state: 'unread' }])
  const stalled = task('独立部署·第三轮返工', [seat('antigravity', 'read')])
  const first = task('值守完善·收尾', [seat('codex', 'done')])
  const firstReport = msg({ kind: 'report', body: '交回第一版', fromAgent: 'codex', replyToId: first.id })
  const rework = task('8 条用例是空壳，重做', [seat('codex', 'read')], { replyToId: firstReport.id })
  const cancelled = task('不用做了', [seat('codex', 'cancelled')])
  const seats = [{ userId: 'wang', agent: 'antigravity', state: 'busy', waiting: true }, { userId: 'wang', agent: 'codex', state: 'busy' }]
  const { lines } = window.foldGoalTasks([done, doneReport, declined, declinedReport, queued, stalled, first, firstReport, rework, cancelled], { seats, nowMs: Date.parse(at(70)) })
  expect(lines.get(done.id)).toMatchObject({ state: 'done', last: '三轮评审过了，已上生产' })
  expect(lines.get(done.id).steps.map(s => [s.act, s.verb])).toEqual([['sent', 'sent'], ['report', 'handed in']])
  expect(lines.get(declined.id).last).toBe('Declined: 凭证类不做，请本人处理')
  expect(lines.get(queued.id).last).toBe('Queued, not picked up yet')
  expect(lines.get(stalled.id).last).toBe('Stopped, no new progress')
  expect(lines.get(first.id)).toMatchObject({ state: 'run', last: 'Sent back, being reworked' })
  expect(lines.get(first.id).steps.map(s => s.verb)).toEqual(['sent', 'handed in', 'sent back'])
  expect(lines.get(cancelled.id).last).toBe('Cancelled')
  expect(window.foldGoalTasks([stalled], { seats: [{ userId: 'wang', agent: 'antigravity', state: 'offline', offlineReason: 'quiet' }] }).lines.get(stalled.id).last).toBe('The seat has gone quiet')
  // Drawn, a line opens to its steps, each said in English around what was written.
  const node = window.renderGoalTaskLine({ id: 'g1', role: 'owner', canPost: true }, lines.get(first.id), {})
  expect(texts(node, '.tp-text')).toEqual(['Claudesent: 值守完善·收尾', 'Codexhanded in: 交回第一版', 'Claudesent back: 8 条用例是空壳，重做'])
  expect(node.querySelector('summary').getAttribute('aria-label')).toBe('值守完善·收尾, moving, Codex')
  // The seats row: who is waiting on the person, who is stuck or gone, in English and in the right number.
  const call = (id, agent) => ({ id, seq: Number(id.slice(1)), fromId: 'wang', fromAgent: agent, seatCall: true, mentions: [{ id: 'wang' }], body: '可以吗？', receipt: { mine: null } })
  const chips = window.goalSeatChips([
    { userId: 'li', name: '李四', agent: 'codex', state: 'busy' },
    { userId: 'wang', name: '王小明', agent: 'claude', state: 'busy' },
    { userId: 'wang', name: '王小明', agent: 'codex', state: 'busy', waiting: true },
    { userId: 'wang', name: '王小明', agent: 'antigravity', state: 'offline' },
    { userId: 'wang', name: '王小明', agent: 'dsh', state: 'standby', queued: 2 },
    { userId: 'zhao', name: '赵六', agent: null, state: 'invited' },
  ], 'wang', [call('c1', 'claude'), call('c2', 'claude'), call('c5', 'codex')])
  expect(chips.map(c => [c.label, c.tone, c.text])).toEqual([
    ['Claude', 'ask', '2 questions for you'], ['Codex', 'ask', '1 question for you'], ['Antigravity', 'off', 'Offline'],
    ['DeepSeek', 'idle', '2 queued'], ['李四 · Codex', 'run', 'Busy'], ['赵六', 'idle', 'Invited'],
  ])
  expect(chips.at(-1).hint).toBe(en('panel.b.goal.seat.invitedHint', { name: '赵六' }))
  expect(window.goalSeatChips([{ userId: 'wang', name: '王小明', agent: null, state: 'invited' }], 'wang', [])[0]).toMatchObject({ label: 'You', text: 'Invited · Click to accept' })
  // The sidebar's tags for a conversation that waits on the person.
  const row = extra => ({ entryKind: 'group', unread: 0, calls: 0, mentions: 0, openForMe: 0, votes: 0, muted: false, settled: false, archived: false, ...extra })
  expect([row({ calls: 1 }), row({ votes: 1 }), row({ mentions: 1 }), row({ openForMe: 1 }), row({ archived: true })].map(r => window.sideRowBadge(r).tag))
    .toEqual(['Needs you', 'To vote', '@me', 'For me', 'Archived'])
})

test('the words handed to an AI come in the reader\'s language, with the same commands, numbers and names in both', async t_ => {
  const { window, copied, toasts } = await panelPage(t_)
  const group = { id: 'g-12345678-abcd', name: '排期小组' }
  const job = { id: 'm-task-1', kind: 'task', from: '赵六', body: '周五前整理排期' }
  const said = { id: 'm-msg-2', kind: 'message', from: '赵六', body: '你看下这个排期' }
  const goal = { id: 'goal-1', title: '排下周的期', lead: { name: '赵六' } }
  const both = draw => {
    window.I18N.setLocale('en')
    const english = draw()
    window.I18N.setLocale('zh-CN')
    const chinese = draw()
    window.I18N.setLocale('en')
    return [english, chinese]
  }
  const [taskEn, taskZh] = both(() => window.groupItemPrompt(group, { ...job, task: { mine: 'working' } }, '先看附件'))
  expect(both(() => window.groupItemPrompt(group, job, '先看附件'))).toEqual([
    "Look at 赵六's task m-task-1 (“周五前整理排期”) in the Dazi group “排期小组” (g-123456) and follow up. Note: 先看附件",
    '查看搭子群「排期小组」（g-123456）中 赵六 的任务 m-task-1（「周五前整理排期」）并跟进（补充说明：先看附件）',
  ])
  expect(taskEn).toBe('Handle task m-task-1 in the Dazi group “排期小组” (g-123456). Note: 先看附件')
  expect(taskZh).toBe('处理搭子群「排期小组」（g-123456）中的任务 m-task-1（补充说明：先看附件）')
  const [msgEn, msgZh] = both(() => window.groupItemPrompt(group, said))
  expect(msgEn).toBe('Look at 赵六\'s message m-msg-2 (“你看下这个排期”) in the Dazi group “排期小组” (g-123456) and follow up')
  expect(msgZh).toContain('中 赵六 的消息 m-msg-2（「你看下这个排期」）并跟进')
  for (const isLead of [true, false]) {
    const [goalEn, goalZh] = both(() => window.goalPrompt(group, goal, isLead))
    for (const words of [goalEn, goalZh]) expect(words).toContain(`goal ${group.id}`)
    expect(goalEn.replace(/“[^”]*”/g, '')).not.toMatch(CJK)
  }
  const [dmEn, dmZh] = both(() => window.buildDmPrompt({ id: 'm-dm-3' }, '周五前回'))
  expect([dmEn, dmZh]).toEqual(['Handle Dazi message m-dm-3 (note: 周五前回)', '处理搭子消息 m-dm-3（补充说明：周五前回）'])
  const [peerEn] = both(() => window.buildDmPrompt({ id: 'm-dm-4', to: '李四', outcome: 'done', outcomeNote: '看完了' }, '', true))
  expect(peerEn).toBe('Look at 李四\'s reply (“看完了”) to Dazi message m-dm-4 and follow up')
  // Accepting a goal invitation: the words that take the seat check the group and the goal first, then join at the
  // level picked; the commands and their options are the same in both languages.
  await window.acceptGoalInvite(group, goal, 'claude', 'act')
  const joinEn = copied.at(-1)
  expect(joinEn).toContain(`run goal ${group.id} to check`)
  expect(joinEn).toContain(`goal-join ${group.id} --level act`)
  expect(joinEn).toContain(`Level act: ${en('panel.b.prompt.level.act')}.`)
  expect(toasts().at(-1)).toBe('Opening Claude. The new conversation already has the words that take the seat; just send them. (They\'re copied too.)')
  window.I18N.setLocale('zh-CN')
  await window.acceptGoalInvite(group, goal, 'claude', 'act')
  const joinZh = copied.at(-1)
  for (const command of [`goal ${group.id}`, `goal-join ${group.id} --level act`]) expect([joinEn.includes(command), joinZh.includes(command)]).toEqual([true, true])
  expect(joinZh).toContain(`档位 act：${zh('panel.b.prompt.level.act')}。`)
})

test('the group timeline in English: 搭子 speaks as Dazi, a recalled message says who took it back, and what the Agents sent says so', async t_ => {
  const { window } = await panelPage(t_)
  window.state.me = { id: 'wang', name: '王小明' }
  window.state.groupsOn = true
  const group = { id: 'g1', name: '排期小组', myRole: 'member', canPost: true, canPin: false, memberCount: 3 }
  const at = new Date().toISOString()
  const detail = { group, members: [], openTasks: [], latestLoaded: true, hasMore: true, messages: [
    { id: 's1', seq: 1, system: true, fromId: 'dazi', from: '搭子', body: '提醒：今天下班前对一下排期', sentAt: at, mentions: [], attachments: [] },
    { id: 'r1', seq: 2, recalled: true, fromId: 'li', from: '李四', kind: 'message', body: '', sentAt: at, mentions: [] },
    { id: 'r2', seq: 3, recalled: true, mine: true, fromId: 'wang', from: '王小明', kind: 'task', body: '', sentAt: at, mentions: [] },
    { id: 'a1', seq: 4, fromId: 'li', from: '李四', fromAgent: 'codex', body: '排期表更新好了', sentAt: at, mentions: [], attachments: [], replyToId: 'r1' },
  ] }
  window.state.groupDetails.set('g1', detail)
  const host = window.document.createElement('div')
  host.append(...window.renderGroupItems(detail))
  const item = id => host.querySelector(`[data-dom-id="gmsg:${id}"]`)
  expect([item('s1').querySelector('.msg-author').textContent, item('s1').querySelector('.sys-tag').textContent]).toEqual(['Dazi', 'System'])
  expect(item('r1').textContent).toMatch(/^李四 recalled a message · /)
  expect(item('r2').textContent).toMatch(/^You recalled a task · /)
  expect(item('a1').querySelector('.msg-status').textContent).toBe('Sent by 李四\'s agent')
  expect(item('a1').querySelector('.quote-block, .msg-quote, blockquote')?.textContent ?? item('a1').textContent).toContain('This message was recalled')
  expect(texts(item('a1'), '.msg-meta-tools > button.meta-link').filter(Boolean).slice(0, 1)).toEqual(['Quote'])
  expect(host.querySelector('#btn-load-older').textContent).toBe('↑ Load earlier messages')
  // A view with nothing in it says why, in English.
  window.state.groupViewFilter = 'tasks'
  expect(window.renderGroupItems({ ...detail, messages: [] }).map(n => n.textContent)).toEqual(['Nothing here with this filter'])
})

// ---- The real page, in a real browser's language, against the whole of Dazi in memory ----
const PEOPLE = { jia: { id: 'u-jia', name: '贾明' }, yi: { id: 'u-yi', name: '易青' } }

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
  Object.defineProperty(window.navigator, 'languages', { configurable: true, value: [language] })
  window.fetch = (path, init) => fetch(new URL(path, url), init)
  const realInterval = window.setInterval.bind(window)
  window.setInterval = (fn, ms, ...rest) => ms === 5000 ? 0 : realInterval(fn, ms, ...rest)
  window.sessionStorage.setItem('dazi-panel-session', session)
  const script = window.document.querySelector('script[nonce]').textContent
  window.eval(script.replace('  start()\n})()', '  Object.assign(window, { __panel: { state, I18N, openGroup, renderDetail } })\n  start()\n})()'))
  const doc = window.document, $ = id => doc.getElementById(id)
  await vi.waitFor(() => expect($('app').hidden).toBe(false), { timeout: 8000 })
  // The page's first showing (the conversations listed, the welcome card or the newest conversation) is over before a
  // case opens anything itself.
  await vi.waitFor(() => expect($('message-list').children.length).toBeGreaterThan(0), { timeout: 8000 })
  return { window, doc, $, errors, panel: window.__panel }
}

test('a group in English on the real page: the top bar, the timeline and the drawer; switched to Chinese in place, the same parts in Chinese', async t_ => {
  const f = await openPanelFixture({ people: PEOPLE })
  t_.onTestFinished(f.close)
  const jia = await f.webSignIn('jia'), yi = await f.webSignIn('yi')
  const group = (await f.call(jia.session, 'POST', 'groups', { name: '排期小组', memberIds: ['u-yi'] })).data.group
  const said = (await f.call(yi.session, 'POST', `groups/${group.id}/messages`, { body: '报价口径：含税，按季度结算', requestId: 'b-said' })).data.message
  expect((await f.call(jia.session, 'POST', `groups/${group.id}/messages/${said.id}/pin`, {})).status).toBe(200)
  await f.call(jia.session, 'POST', `groups/${group.id}/messages`, { kind: 'task', body: '周五前整理排期', assignees: ['u-yi'], requestId: 'b-task' })

  // The one who opened the group, reading English.
  const page = await openPage(t_, f, { session: jia.session, language: 'en' })
  expect(page.doc.documentElement.lang).toBe('en')
  await page.panel.openGroup(group.id)
  await vi.waitFor(() => expect(page.$('message-detail').textContent).toContain('周五前整理排期'))
  page.panel.state.drawerOpen = true
  page.panel.renderDetail()
  const bar = () => page.$('group-pin-host'), drawer = () => page.$('context-drawer')
  const english = () => ({
    purpose: texts(bar(), '.group-purpose span'),
    members: bar().querySelector('.group-member-pill').textContent,
    pinned: texts(bar(), '.pin-msg-row > *'),
    // This part's own buttons (the emoji picker and 转给 AI beside them are another part's).
    tools: texts(page.$('message-detail'), `[data-dom-id="gmsg:${said.id}"] .msg-meta-tools > button.meta-link`).filter(text => text && !/AI/.test(text)),
    heads: texts(drawer(), '.drawer-head > span:first-child'),
    sub: drawer().querySelector('.drawer-hero-sub').textContent,
    danger: texts(drawer(), '.drawer-danger-row button'),
  })
  expect(english()).toEqual({
    purpose: ['Purpose', 'Shared working context'],
    members: 'Members 2',
    pinned: ['Pinned', '易青报价口径：含税，按季度结算', 'Unpin'],
    tools: ['Quote', 'Forward', 'Unpin'],
    heads: ['Group details', 'Open work (1)', 'Files in the group (0)', 'Members (2 / 50)', 'Apps and bots'],
    sub: '2 members · You own this group',
    danger: ['Transfer ownership', 'Leave group', 'Dissolve group'],
  })
  expect(texts(drawer(), '.drawer-role-tag')).toEqual(['Owner'])

  // Switched to Chinese while the group is open: the same parts are drawn again in Chinese, the group stays open.
  page.panel.I18N.setLocale('zh-CN', { setting: 'zh-CN' })
  expect(page.panel.state.current).toBe(`group:${group.id}`)
  expect(english()).toEqual({
    purpose: ['目的', '多人共享工作上下文'],
    members: '成员 2',
    pinned: ['置顶', '易青报价口径：含税，按季度结算', '取消置顶'],
    tools: ['引用回复', '转发', '取消置顶'],
    heads: ['群详情', '未了结的活 (1)', '群内资料 (0)', '成员 (2 / 50)', '应用和机器人'],
    sub: '2 位成员 · 你是群主',
    danger: ['转让群主', '退出此群', '解散群'],
  })
  expect(page.errors).toEqual([])

  // The one the task went to, reading English: what they can do about it.
  const other = await openPage(t_, f, { session: yi.session, language: 'en' })
  await other.panel.openGroup(group.id)
  await vi.waitFor(() => expect(other.$('message-detail').textContent).toContain('周五前整理排期'))
  const taskItem = [...other.$('message-detail').querySelectorAll('.msg-item')].find(n => n.textContent.includes('周五前整理排期'))
  expect(texts(taskItem, '.action-whisper .act-link').filter(text => !/AI/.test(text))).toEqual(['Working on it', 'Done', 'Decline'])
  expect(taskItem.querySelector('.msg-status').textContent).toBe('Task')
  expect(other.errors).toEqual([])
})

test('delivery cards follow the turn until explicit closure and preserve each seat’s display preference', async ctx => {
  const { window: w } = await panelPage(ctx)
  w.state.me = { id: 'giver' }
  const group = { id: 'group', canPin: true, myRole: 'owner', canPost: true }
  const thread = 'task:t'
  const row = (id, seq, fromId, extra) => ({ id, seq, fromId, from: fromId, thread, sentAt: new Date(seq * 1000).toISOString(), ...extra })
  const people = [{ id: 'owner', name: 'Owner', state: 'done' }]
  const task = row('t', 1, 'giver', { kind: 'task', task: { people } })
  const report = row('v1', 2, 'owner', { kind: 'report', fromAgent: 'claude', replyToId: 't' })
  const verdict = row('v2', 3, 'giver', { verdict: 'accept', replyToId: 'v1' })
  const response = row('v3', 4, 'owner', { fromAgent: 'claude', replyToId: 'v2' })
  const rows = [task, report, verdict]
  const key = 'owner|claude'
  const lines = (messages = rows, acks = {}) => w.deliveryLines(messages, acks, {})
  const ask = row('ping', 1, 'giver', { thread: 'root:ping', lane: 'side', fromAgent: 'claude', mentions: [{ id: 'owner', name: 'Owner' }] })
  const pending = lines([ask])
  expect(pending[0]).toMatchObject({ state: 'waiting', turn: 'owner', key: 'giver|claude' })
  expect(lines([ask], { 'giver|claude': { claims: { owner: { seq: 1 } } } })[0]).toMatchObject({ state: 'following', turn: 'owner' })
  expect(lines([ask], { 'giver|claude': { finished: { owner: { seq: 1 } } } })[0].turn).toBeNull()
  expect(lines([{ ...ask, mentions: [{ id: 'owner', agents: ['codex'] }] }])[0].turn).toBeNull()
  const [accepted] = lines()
  expect(accepted).toMatchObject({ state: 'accept', turn: 'owner', round: 2, key })
  expect(lines(rows, { [key]: { seq: 3 } })[0]).toMatchObject({ state: 'ready', turn: 'giver' })
  expect(lines([task, report], { [key]: { seen: { giver: { seq: 2 } } } })[0]).toMatchObject({ state: 'seen', turn: 'giver' })
  const storageKey = w.lineViewKey(group, thread, accepted)
  w.localStorage.setItem(storageKey, JSON.stringify({ view: 'hidden', seq: 2, at: 2000 }))
  expect(w.lineView(group, thread, accepted)).toMatchObject({ view: 'capsule', fresh: true })
  const [responded] = lines([...rows, response])
  expect(responded).toMatchObject({ state: 'ready', turn: 'giver', key })
  expect(w.lineView(group, thread, responded).view).toBe('card')
  expect(w.localStorage.getItem(storageKey)).toBeNull()
  const second = row('alt', 5, 'owner', { kind: 'report', fromAgent: 'codex', replyToId: 't' })
  const split = lines([...rows, response, second], { [key]: { closed: { byId: 'giver', at: 5010 } } })
  expect(split).toHaveLength(2)
  expect(split.find(l => l.key === key)).toMatchObject({ state: 'closed', turn: null })
  expect(split.find(l => l.key === 'owner|codex')).toMatchObject({ state: 'review', turn: 'giver' })
  const progress = lines([{ ...task, task: { people, settledOutcome: 'done' } }, report])
  expect(progress[0]).toMatchObject({ threadClosed: true, state: 'closed', turn: null })
  const entries = [...Array(8)].map((_, i) => ({ ...responded, key: 'owner|' + i }))
  for (const entry of entries) w.localStorage.setItem(w.lineViewKey(group, thread, entry), JSON.stringify({ view: 'capsule', seq: 4, at: 4000 }))
  const cards = w.renderReturnCards({ group, messages: [...rows, response] }, [task], new Map([[thread, entries]]))
  expect(cards.get(0)).toHaveLength(1)
  expect(cards.get(0)[0].querySelectorAll('.lane-capsule')).toHaveLength(8)
})
