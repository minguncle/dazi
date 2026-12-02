// @vitest-environment node
import { it, expect } from 'vitest'
import { readFile } from 'node:fs/promises'
import { JSDOM } from 'jsdom'
import { pageI18n, t as say } from './test/i18n.mjs'

// The panel's own functions, cut out of the page and run against a document: what the drawer shows the owner of a
// topic group at each step of handing it over. They draw their words with the page's t and fmt, in `locale` (Chinese
// unless a test says otherwise: docs/i18n.md).
async function load(locale = 'zh-CN') {
  const page = await readFile(new URL('../server/skill-assets/panel.html', import.meta.url), 'utf8')
  const cut = name => {
    const from = page.indexOf(`  function ${name}(`), to = page.indexOf('\n  }\n', from)
    expect(from).toBeGreaterThan(0)
    return page.slice(from, to + 4)
  }
  const elFrom = page.indexOf('  const el = (tag, attrs = {}, ...kids) => {'), elTo = page.indexOf('\n  }\n', elFrom)
  const dom = new JSDOM('<!doctype html><body></body>')
  const { t, fmt } = pageI18n(locale)
  const fns = new Function('document', 'Node', 't', 'fmt',
    `${page.slice(elFrom, elTo + 4)}\n${cut('groupTransferStep')}\n${cut('renderGroupTransfer')}\nreturn { el, groupTransferStep, renderGroupTransfer }`)(dom.window.document, dom.window.Node, t, fmt)
  return { page, dom, t, ...fns }
}
const people = n => Array.from({ length: n }, (_, i) => ({ id: 'u' + i, name: '成员' + i, role: i ? 'member' : 'owner' }))
const group = { id: 'g1', name: 'M+广告素材', kind: 'topic', myRole: 'owner', canTransfer: true }

it('转让群主分两步占同一个确认位：先选人，再点名确认；不能转的人什么都看不到', async () => {
  const { groupTransferStep } = await load()
  const members = people(3)
  // 没点开：两步都不在。
  expect(groupTransferStep(group, members, null, 'u0')).toMatchObject({ key: 'transfer:g1', can: true, picking: false, to: null })
  // 选人：只列群里除自己以外的人。
  const picking = groupTransferStep(group, members, 'transfer:g1', 'u0')
  expect(picking.picking).toBe(true)
  expect(picking.others.map(m => m.id)).toEqual(['u1', 'u2'])
  // 选了人：确认条认的是这个人。
  expect(groupTransferStep(group, members, 'transfer:g1:u2', 'u0')).toMatchObject({ picking: false, to: { id: 'u2' } })
  // 选的人这期间退群了、选的是自己、或者是别的群的确认位：确认条不在。
  expect(groupTransferStep(group, members.slice(0, 2), 'transfer:g1:u2', 'u0').to).toBe(null)
  expect(groupTransferStep(group, members, 'transfer:g1:u0', 'u0').to).toBe(null)
  expect(groupTransferStep(group, members, 'transfer:g2:u1', 'u0')).toMatchObject({ picking: false, to: null })
  // 退群、解散的确认位开着时，转让这边不出现。
  expect(groupTransferStep(group, members, 'g1', 'u0')).toMatchObject({ picking: false, to: null })
  expect(groupTransferStep(group, members, 'dissolve:g1:M+广告素材', 'u0')).toMatchObject({ picking: false, to: null })
  // 确认位还被转让占着、却已经没东西可画（选的人走了、选的是自己）：标成过期，抽屉据此放掉它；别人的确认位不算。
  expect(groupTransferStep(group, members.slice(0, 2), 'transfer:g1:u2', 'u0').stale).toBe(true)
  expect(groupTransferStep(group, members, 'transfer:g1:u0', 'u0').stale).toBe(true)
  for (const slot of [null, 'transfer:g1', 'transfer:g1:u2', 'transfer:g2:u1', 'transfer:g10', 'g1', 'dissolve:g1:M+广告素材']) {
    expect(groupTransferStep(group, members, slot, 'u0').stale).toBe(false)
  }
  // 服务端没说能转（普通成员、项目群、已归档、老服务端）：哪一步都不开。
  for (const g of [{ ...group, canTransfer: false }, { id: 'g1', kind: 'topic', myRole: 'owner' }, { ...group, canTransfer: 'true' }]) {
    expect(groupTransferStep(g, members, 'transfer:g1', 'u0')).toMatchObject({ can: false, picking: false, to: null })
    expect(groupTransferStep(g, members, 'transfer:g1:u1', 'u0')).toMatchObject({ can: false, picking: false, to: null })
    // 不再是群主时，开着的两步都过期。
    expect([groupTransferStep(g, members, 'transfer:g1', 'u0').stale, groupTransferStep(g, members, 'transfer:g1:u1', 'u0').stale]).toEqual([true, true])
  }
})

it('选人列表：一人一行、点了回报选中的人、能取消；群里没别人时说明先拉人', async () => {
  const { el, groupTransferStep, renderGroupTransfer } = await load()
  const picked = [], calls = []
  const hooks = {
    nameOf: m => m.name, faceOf: m => el('span', { class: 'face', text: m.name[0] }), busy: false,
    onPick: m => picked.push(m.id), onCancel: () => calls.push('cancel'), onConfirm: m => calls.push('confirm:' + m.id),
  }
  // 两步都没开：不画。
  expect(renderGroupTransfer(groupTransferStep(group, people(3), null, 'u0'), hooks)).toBe(null)
  const section = renderGroupTransfer(groupTransferStep(group, people(3), 'transfer:g1', 'u0'), hooks)
  expect(section.className).toBe('drawer-section')
  expect(section.querySelector('.drawer-head span').textContent).toBe('把群主转给谁')
  const rows = [...section.querySelectorAll('ul.entry-results.drawer-transfer-list > li')]
  expect(rows.map(row => row.querySelector('button span:last-child').textContent)).toEqual(['成员1', '成员2'])
  expect(rows.every(row => row.querySelector('button .face'))).toBe(true)
  // 人少不出搜索框。
  expect(section.querySelector('input')).toBe(null)
  rows[1].querySelector('button').click()
  expect(picked).toEqual(['u2'])
  section.querySelector('.drawer-head button.meta-link').click()
  expect(calls).toEqual(['cancel'])
  // 群里只有自己。
  const alone = renderGroupTransfer(groupTransferStep(group, people(1), 'transfer:g1', 'u0'), hooks)
  expect(alone.querySelector('ul')).toBe(null)
  expect(alone.querySelector('.drawer-note').textContent).toBe('群里还没有别人：先把人拉进群，再转让')
})

it('超过 8 个人时有搜索框，按显示的名字就地筛，不分大小写', async () => {
  const { dom, el, groupTransferStep, renderGroupTransfer } = await load()
  const members = [...people(10), { id: 'x', name: 'Alice', role: 'member' }]
  const section = renderGroupTransfer(groupTransferStep(group, members, 'transfer:g1', 'u0'), {
    nameOf: m => m.id === 'u3' ? `阿三（${m.name}）` : m.name, faceOf: () => el('span', {}), busy: false,
    onPick() {}, onCancel() {}, onConfirm() {},
  })
  const input = section.querySelector('input.sidebar-search')
  expect([input.type, input.placeholder]).toEqual(['search', '搜索群成员…'])
  const rows = [...section.querySelectorAll('li')]
  expect(rows).toHaveLength(10)
  const visible = () => rows.filter(row => !row.hidden).map(row => row.textContent)
  const type = value => { input.value = value; input.dispatchEvent(new dom.window.Event('input')) }
  type('alice')
  expect(visible()).toEqual(['Alice'])
  type('阿三')
  expect(visible()).toEqual(['阿三（成员3）'])
  type(' 成员3 ')
  expect(visible()).toEqual(['阿三（成员3）'])
  type('')
  expect(visible()).toHaveLength(10)
})

it('确认条说清后果并点名对方；确认才回报，提交中两个按钮都不能点', async () => {
  const { el, groupTransferStep, renderGroupTransfer } = await load()
  const calls = []
  const hooks = busy => ({
    nameOf: m => m.name, faceOf: () => el('span', {}), busy,
    onPick() {}, onCancel: () => calls.push('cancel'), onConfirm: m => calls.push('confirm:' + m.id),
  })
  const step = groupTransferStep(group, people(3), 'transfer:g1:u1', 'u0')
  const bar = renderGroupTransfer(step, hooks(false)).querySelector('.drawer-confirm-bar.stack')
  expect(bar.firstElementChild.textContent).toBe('把群主转让给 成员1？转让后由对方拉人、移人、改群名、置顶和解散群；你变成普通成员，仍留在群里。')
  expect(bar.querySelector('strong').textContent).toBe('成员1')
  const [cancel, confirm] = bar.querySelectorAll('.drawer-confirm-btns button')
  expect([cancel.textContent, confirm.textContent, confirm.className]).toEqual(['取消', '确认转让', 'meta-link danger'])
  expect([cancel.disabled, confirm.disabled]).toEqual([false, false])
  cancel.click()
  expect(calls).toEqual(['cancel'])
  confirm.click()
  expect(calls).toEqual(['cancel', 'confirm:u1'])
  const busy = renderGroupTransfer(step, hooks(true)).querySelectorAll('.drawer-confirm-btns button')
  expect([...busy].map(button => [button.textContent, button.disabled])).toEqual([['取消', true], ['转让中…', true]])
})

it('两个人显示成同一个名字时，列表和确认条都带上编号尾号，不重名的不带', async () => {
  const { el, groupTransferStep, renderGroupTransfer } = await load()
  const members = [
    { id: 'u0', name: '我', role: 'owner' }, { id: '9000000000000001195', name: '李明', role: 'member' },
    { id: '9000000000000000679', name: '李明', role: 'member' }, { id: 'u3', name: '王芳', role: 'member' },
  ]
  const hooks = { nameOf: m => m.name, faceOf: () => el('span', {}), busy: false, onPick() {}, onCancel() {}, onConfirm() {} }
  const rows = [...renderGroupTransfer(groupTransferStep(group, members, 'transfer:g1', 'u0'), hooks).querySelectorAll('li')]
  expect(rows.map(row => row.querySelector('.drawer-transfer-tail')?.textContent ?? null)).toEqual(['编号尾号 1195', '编号尾号 0679', null])
  expect(rows.map(row => row.dataset.name)).toEqual(['李明', '李明', '王芳'])
  const text = slot => renderGroupTransfer(groupTransferStep(group, members, slot, 'u0'), hooks).querySelector('.drawer-confirm-bar').firstElementChild.textContent
  expect(text('transfer:g1:9000000000000000679')).toBe('把群主转让给 李明（编号尾号 0679）？转让后由对方拉人、移人、改群名、置顶和解散群；你变成普通成员，仍留在群里。')
  expect(text('transfer:g1:u3')).toBe('把群主转让给 王芳？转让后由对方拉人、移人、改群名、置顶和解散群；你变成普通成员，仍留在群里。')
  // 连尾号都一样：给整个编号。
  const alike = [members[0], { id: 'a-0001', name: '张伟', role: 'member' }, { id: 'b-0001', name: '张伟', role: 'member' }, { id: 'c-0002', name: '张伟', role: 'member' }]
  const tails = [...renderGroupTransfer(groupTransferStep(group, alike, 'transfer:g1', 'u0'), hooks).querySelectorAll('.drawer-transfer-tail')].map(node => node.textContent)
  expect(tails).toEqual(['编号 a-0001', '编号 b-0001', '编号尾号 0002'])
  const alikeBar = slot => renderGroupTransfer(groupTransferStep(group, alike, slot, 'u0'), hooks).querySelector('.drawer-confirm-bar').firstElementChild.textContent
  expect(alikeBar('transfer:g1:b-0001')).toBe('把群主转让给 张伟（编号 b-0001）？转让后由对方拉人、移人、改群名、置顶和解散群；你变成普通成员，仍留在群里。')
  expect(alikeBar('transfer:g1:c-0002')).toBe('把群主转让给 张伟（编号尾号 0002）？转让后由对方拉人、移人、改群名、置顶和解散群；你变成普通成员，仍留在群里。')
})

it('抽屉里的接线：入口只看服务端给的 canTransfer，转让走 /transfer，退群提示指路', async () => {
  const { page, t } = await load()
  expect(page).toContain('const canTransfer = group.canTransfer === true')
  expect(page).toContain("canTransfer ? el('button', {\n                  type: 'button',\n                  class: 'ghost',\n                  text: t('panel.b.drawer.transfer'),")
  expect(page).toContain('transferSection ? transferSection : canLeave || canDissolve || canTransfer ?')
  expect(page).toContain("res = await api(`groups/${encodeURIComponent(group.id)}/transfer`, { method: 'POST', body: { to: member.id } })")
  expect(page).toContain(": canTransfer ? t('panel.b.drawer.leaveOwnerCanTransfer') : t('panel.b.drawer.leaveOwner'))")
  expect(page).toContain("toast(t('panel.b.transfer.done', { name: res?.transferred?.to?.name || member.name }))")
  // 这几处的字从词典里取，中文还是原来的话：能转让时退群提示多指一句路。
  expect(t('panel.b.drawer.transfer')).toBe('转让群主')
  expect(t('panel.b.drawer.leaveOwner')).toBe('退出后群主将自动移交给最早加入的成员')
  expect(t('panel.b.drawer.leaveOwnerCanTransfer')).toBe('退出后群主将自动移交给最早加入的成员；想指定人，先取消，再点「转让群主」')
  expect(t('panel.b.transfer.done', { name: '成员1' })).toBe('已把群主转让给 成员1')
  // 选的人走了以后放掉确认位，要等群成员到了才判断。
  expect(page).toContain("if (detail && transferStep.stale) {\n        state.confirmingLeaveGroupId = null")
})

// The click itself, run with the page's own executeTransferGroup, guard and handleGroupError; everything they reach
// for is stood in for and writes down what it was asked. Their words are the page's, in `locale`.
async function wired({ respond, locale = 'zh-CN' } = {}) {
  const page = await readFile(new URL('../server/skill-assets/panel.html', import.meta.url), 'utf8')
  const cut = head => {
    const from = page.indexOf(head), to = page.indexOf('\n  }\n', from)
    expect(from).toBeGreaterThan(0)
    return page.slice(from, to + 4)
  }
  const log = []
  const detail = { group: { ...group }, members: people(3) }
  const state = { submittingKeys: new Set(), confirmingLeaveGroupId: 'transfer:g1:u1', groupDetails: new Map([['g1', detail]]) }
  class Expired extends Error {}
  const { t, fmt } = pageI18n(locale)
  const world = {
    state, Expired, t, fmt,
    api: async (path, options) => { log.push(['api', path, options, [...state.submittingKeys]]); return respond() },
    toast: (text, tone) => log.push(['toast', text, tone]),
    renderContextDrawer: () => log.push(['drawer', state.confirmingLeaveGroupId, [...state.submittingKeys]]),
    renderList: () => log.push(['list']), renderDetail: () => log.push(['detail']),
    refreshGroupDetail: async (id, options) => { log.push(['refresh', id, options]) },
    loadMessages: async () => { log.push(['messages']) },
    recordGroupMutation: id => log.push(['mutated', id]),
    syncGroupSummaryFromDetail: () => log.push(['summary']),
    evictGroup: (id, why) => log.push(['evict', id, why]),
    disableGroupsFeature: () => log.push(['groups off']),
    gate: text => log.push(['gate', text]),
    isLightLimitError: () => false,
  }
  const names = Object.keys(world)
  const executeTransferGroup = new Function(...names,
    `${cut('  const guard = fn => async')}\n${cut('  function handleGroupError(')}\n${cut('  function executeTransferGroup(')}\nreturn executeTransferGroup`)(...names.map(name => world[name]))
  const settle = () => new Promise(resolve => setTimeout(resolve, 0))
  return { executeTransferGroup, state, detail, log, settle, only: kind => log.filter(entry => entry[0] === kind) }
}
const refusal = (status, message, code) => Object.assign(new Error(message), { status, code })
const u1 = { id: 'u1', name: '成员1' }

it('点确认：只发一次 /transfer，提交中锁着，成了就收起确认条、换上服务端给的群并说一声', async () => {
  const after = { ...group, myRole: 'member', canTransfer: false }
  const w = await wired({ respond: () => ({ group: after, transferred: { to: { id: 'u1', name: '成员1' } } }) })
  w.executeTransferGroup(group, { id: 'u1', name: '旧名字' }, 'transfer:g1:u1')
  // 还没回来就再点一次：不再发。
  w.executeTransferGroup(group, { id: 'u1', name: '旧名字' }, 'transfer:g1:u1')
  await w.settle()
  expect(w.only('api')).toEqual([['api', 'groups/g1/transfer', { method: 'POST', body: { to: 'u1' } }, ['transfer:g1']]])
  expect(w.log[0]).toEqual(['drawer', 'transfer:g1:u1', ['transfer:g1']])
  expect([w.state.confirmingLeaveGroupId, [...w.state.submittingKeys]]).toEqual([null, []])
  expect(w.detail.group).toBe(after)
  expect(w.only('toast')).toEqual([['toast', '已把群主转让给 成员1', undefined]])
  expect(w.only('refresh')).toEqual([['refresh', 'g1', { markRead: false }]])
  expect(w.only('mutated')).toEqual([['mutated', 'g1']])
})

it('服务端不让转（已不是群主、对方走了或停用）：照它的话提醒，收起确认条、放开锁、重新取群，不当成出错', async () => {
  for (const [status, message, code] of [
    [403, '只有群主能转让群主', 'GROUP_TRANSFER_NOT_OWNER'], [400, '只能转给群里的成员', 'GROUP_TRANSFER_NOT_MEMBER'],
    [400, '对方账号已停用，不能接手群主', 'GROUP_TRANSFER_DISABLED'], [409, '', undefined],
  ]) {
    const w = await wired({ respond: () => { throw refusal(status, message, code) } })
    w.executeTransferGroup(group, u1, 'transfer:g1:u1')
    await w.settle()
    expect(w.only('toast')).toEqual([['toast', message || '没有转让', 'warn']])
    expect([w.state.confirmingLeaveGroupId, [...w.state.submittingKeys]]).toEqual([null, []])
    expect(w.only('refresh')).toEqual([['refresh', 'g1', { markRead: false }]])
    expect(w.detail.group.canTransfer).toBe(true)
    expect(w.only('mutated')).toEqual([])
    // 锁放开了：能再点。
    w.executeTransferGroup(group, u1, 'transfer:g1:u1')
    await w.settle()
    expect(w.only('api')).toHaveLength(2)
  }
})

it('群没了或我已不在群里：按群不可用收走；别的错误照常报错，锁和确认条一样放开', async () => {
  const gone = await wired({ respond: () => { throw refusal(404, '该群不存在或你已不在群内') } })
  gone.executeTransferGroup(group, u1, 'transfer:g1:u1')
  await gone.settle()
  expect(gone.only('evict')).toEqual([['evict', 'g1', '该群不存在或你已不在群内']])
  expect([gone.only('toast'), gone.only('refresh')]).toEqual([[], []])
  expect([gone.state.confirmingLeaveGroupId, [...gone.state.submittingKeys]]).toEqual([null, []])

  const off = await wired({ respond: () => { throw refusal(503, '群功能当前不可用', 'GROUP_UNAVAILABLE') } })
  off.executeTransferGroup(group, u1, 'transfer:g1:u1')
  await off.settle()
  expect(off.only('groups off')).toHaveLength(1)
  expect(off.only('toast')).toEqual([['toast', '群功能当前不可用', 'warn']])

  const broken = await wired({ respond: () => { throw refusal(500, '服务器开小差了') } })
  broken.executeTransferGroup(group, u1, 'transfer:g1:u1')
  await broken.settle()
  expect(broken.only('toast')).toEqual([['toast', '服务器开小差了', 'bad']])
  expect([broken.only('refresh'), broken.only('evict')]).toEqual([[], []])
  expect([broken.state.confirmingLeaveGroupId, [...broken.state.submittingKeys]]).toEqual([null, []])
})

it('不能转的群点了也不发；回来时确认位已被别的条占着就不去动它', async () => {
  const none = await wired({ respond: () => ({}) })
  none.executeTransferGroup({ ...group, canTransfer: false }, u1, 'transfer:g1:u1')
  await none.settle()
  expect(none.log).toEqual([])
  expect(none.state.confirmingLeaveGroupId).toBe('transfer:g1:u1')

  for (const respond of [() => ({ group: { ...group, canTransfer: false } }), () => { throw refusal(403, '只有群主能转让群主') }]) {
    const w = await wired({ respond: () => { w.state.confirmingLeaveGroupId = 'dissolve:g1:M+广告素材'; return respond() } })
    w.executeTransferGroup(group, u1, 'transfer:g1:u1')
    await w.settle()
    expect(w.state.confirmingLeaveGroupId).toBe('dissolve:g1:M+广告素材')
    expect([...w.state.submittingKeys]).toEqual([])
  }
})

// The same steps for someone who reads the panel in English: the page's words in English, people's names as they are.
const CJK = /[㐀-鿿　-〿＀-￯]/
it('in English: whom to hand the group to, told apart by the end of their ids, then a bar that names them and says what follows', async () => {
  const { el, groupTransferStep, renderGroupTransfer } = await load('en')
  const hooks = busy => ({ nameOf: m => m.name, faceOf: () => el('span', {}), busy, onPick() {}, onCancel() {}, onConfirm() {} })
  const members = [...people(9), { id: '9000000000000001195', name: '李明', role: 'member' }, { id: '9000000000000000679', name: '李明', role: 'member' }]
  const picker = renderGroupTransfer(groupTransferStep(group, members, 'transfer:g1', 'u0'), hooks(false))
  expect(picker.querySelector('.drawer-head span').textContent).toBe('Transfer ownership to')
  expect(picker.querySelector('.drawer-head button').textContent).toBe(say('en', 'common.action.cancel'))
  const search = picker.querySelector('input.sidebar-search')
  expect([search.placeholder, search.getAttribute('aria-label')]).toEqual([say('en', 'panel.b.transfer.search'), say('en', 'panel.b.transfer.searchLabel')])
  expect([...picker.querySelectorAll('.drawer-transfer-tail')].map(node => node.textContent)).toEqual(['ID ending in 1195', 'ID ending in 0679'])
  // The bar: the person in bold inside an English sentence, their tail in brackets, and the two buttons.
  const bar = renderGroupTransfer(groupTransferStep(group, members, 'transfer:g1:9000000000000000679', 'u0'), hooks(false)).querySelector('.drawer-confirm-bar')
  expect(bar.firstElementChild.textContent).toBe(say('en', 'panel.b.transfer.confirm', { name: '李明', tail: ' (ID ending in 0679)' }))
  expect(bar.firstElementChild.textContent).toMatch(/^Transfer ownership to 李明 \(ID ending in 0679\)\? They will /)
  expect(bar.querySelector('strong').textContent).toBe('李明')
  expect([...bar.querySelectorAll('.drawer-confirm-btns button')].map(b => b.textContent)).toEqual(['Cancel', 'Transfer'])
  const busy = renderGroupTransfer(groupTransferStep(group, members, 'transfer:g1:9000000000000000679', 'u0'), hooks(true))
  expect([...busy.querySelectorAll('.drawer-confirm-btns button')].map(b => [b.textContent, b.disabled])).toEqual([['Cancel', true], ['Transferring…', true]])
  // Nobody else in the group, and a name only one person has: no tail.
  expect(renderGroupTransfer(groupTransferStep(group, people(1), 'transfer:g1', 'u0'), hooks(false)).querySelector('.drawer-note').textContent)
    .toBe(say('en', 'panel.b.transfer.alone'))
  const plain = renderGroupTransfer(groupTransferStep(group, people(3), 'transfer:g1:u2', 'u0'), hooks(false)).querySelector('.drawer-confirm-bar').firstElementChild.textContent
  expect(plain).toBe(say('en', 'panel.b.transfer.confirm', { name: '成员2', tail: '' }))
  expect(plain.replace('成员2', '')).not.toMatch(CJK)
})

it('in English: done is said in English, and a refusal still says the server\'s own words', async () => {
  const after = { ...group, myRole: 'member', canTransfer: false }
  const w = await wired({ locale: 'en', respond: () => ({ group: after, transferred: { to: { id: 'u1', name: '成员1' } } }) })
  w.executeTransferGroup(group, u1, 'transfer:g1:u1')
  await w.settle()
  expect(w.only('toast')).toEqual([['toast', '成员1 now owns the group.', undefined]])
  // The server said nothing: the page's own word, in English. The server said why: that, as it came.
  for (const [message, said] of [['', say('en', 'panel.b.transfer.notDone')], ['Only the owner can transfer the group', 'Only the owner can transfer the group']]) {
    const refused = await wired({ locale: 'en', respond: () => { throw refusal(403, message, 'GROUP_TRANSFER_NOT_OWNER') } })
    refused.executeTransferGroup(group, u1, 'transfer:g1:u1')
    await refused.settle()
    expect(refused.only('toast')).toEqual([['toast', said, 'warn']])
  }
  expect(say('en', 'panel.b.transfer.notDone')).not.toMatch(CJK)
})
