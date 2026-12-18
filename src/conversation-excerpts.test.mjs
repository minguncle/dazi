import { describe, expect, it, vi } from 'vitest'
import { captureMode, destination, excerptsOf, paragraphsOf, privateReason } from '../server/conversation-excerpts.mjs'
import { createMemoryContextImportStore } from '../server/context-imports.mjs'
import { createHiddenNotes, followAddresses } from '../server/hidden-notes.mjs'
import { hiddenPool } from './hidden-pool.fixture.mjs'
import { createMemoryService } from '../server/memory-capture.mjs'

const places = new Map([
  { id: 'p1', name: '北山酒店', client: '北山' }, { id: 'p2', name: '南湖公寓', client: '南湖' }, { id: 'd1', name: 'AI解决方案部门', departmentId: 'dept' },
].map(p => [p.name, p]))
const earlier = '用户：北山酒店的私信接待什么时候切回来？\nAI：我去查。'
const text = 'AI：查了每日进线，11-22 是 0 段，11-23 是 764 段。\n\n这是另一段。\n用户：北山 11-23 已经切回甲工具了，以后报数从这天开始算。'
const quote = (p, more = {}) => ({ p, kind: '进展', head: '北山 11-23 切回甲工具', who: '', project: '北山酒店', reach: 'project', triggers: ['北山', '切回'], target: '', ...more })
const cut = (items, source = text) => excerptsOf({ quotes: items }, paragraphsOf(source, { earlier }), places, { author: '小明', day: '2026-12-14' })

it('段号照抄了「旧」字也认得：改口的新说法不能因此丢掉', () => {
  const paragraphs = paragraphsOf('用户：北山改一下，十点以后也转人工', { earlier: '用户：北山定了，十点以后不转人工' })
  const [item] = excerptsOf({ quotes: [{ p: ['1·旧', '[2]'], kind: '决策', head: '北山十点后也转人工', project: '北山酒店', reach: 'project', triggers: [] }] }, paragraphs, new Map([['北山酒店', { id: 'p1', name: '北山酒店' }]]), { author: '小明', day: '2026-12-14' })
  expect(item.pieces).toEqual(['北山定了，十点以后不转人工', '北山改一下，十点以后也转人工'])
})

describe('cutting paragraphs out of a conversation', () => {
  it('stores what was said word for word, with who said it, and takes nothing from the model but a title and a note', () => {
    const [one] = cut([quote([3, 5], { who: '第 3 段是 AI 查实的', body: '模型自己写的正文' })])
    expect(one).toMatchObject({ reach: 'project', project: '北山酒店', nature: 'AI加工' })
    expect(one.body).toContain('> 北山 11-23 已经切回甲工具了，以后报数从这天开始算。')
    expect(one.body).toContain('**小明：**')
    expect(one.body).toContain('**AI：**\n\n> 查了每日进线')
    expect(one.body).not.toContain('模型自己写的正文')
    expect(cut([quote([5])])[0].nature).toBe('原始')
  })

  it('keeps code and tables in one piece, and shows earlier turns without letting them stand alone', () => {
    const all = paragraphsOf('AI：做法\n```\na\n\nb\n```\n\n后面', { earlier })
    expect(all.map(p => [p.no, p.fresh])).toEqual([[1, false], [2, false], [3, true], [4, true]])
    expect(all[2].text).toContain('a\n\nb')
    expect(cut([quote([1])])).toEqual([])
  })

  it('leaves out what does not hold: wrong numbers, a decision no person made, too many pieces', () => {
    expect(cut([quote([99])])).toEqual([])
    expect(cut([quote([3], { kind: '决策' })])).toEqual([])
    // A paragraph nobody pointed at is never added, not even to show who decided: it may carry something private.
    expect(cut([quote([2], { kind: '决策' })], '用户：第二个选 A，就这么定。我妈住院了\nAI：北山夜间私信改为直接转人工').map(x => x.body).join()).not.toContain('住院')
    expect(cut([quote([1])], `用户：北山${'长'.repeat(1600)}`)).toEqual([])
    expect(cut([quote([3], { kind: '卡点' })])).toHaveLength(1)
  })

  it('never lets contact details, prices, secrets or private matters through, whatever the model says', () => {
    for (const line of ['电话 13812345678', '报价 3 万一篇', '返点 15%', '密码是 Abc12345', 'token: abcdefgh1234', `sk-${'abcd1234'.repeat(3)}`, '小王这次绩效考核不好', '他体检报告出来了', '邮箱 a.b@client.com']) { // secret-scan:allow 假样例
      expect(privateReason(line), line).not.toBe('')
      expect(cut([quote([1])], `用户：北山这边，${line}`), line).toEqual([])
      expect(excerptsOf({ quotes: [quote([1])] }, paragraphsOf(`用户：北山这边，${line}`), places, { author: '小明', day: 'x' }), line).toEqual([])
    }
    for (const line of ['报价单要法务审', '这个 token 用量太大', '绩效广告的点击率']) expect(privateReason(line), line).toBe('')
  })

  it('goes by what the paragraphs name, not by what the model thinks', () => {
    const where = (project, reach, said, around = said) => destination({ project, reach }, [{ text: said }], [{ text: around }], places).reach
    expect(where('北山酒店', 'project', '北山那边切回了')).toBe('project')
    expect(where('北山酒店', 'project', '切回了', '北山那边怎么样 切回了')).toBe('project')
    expect(where('北山酒店', 'project', '南湖那边切回了', '北山 南湖')).toBe('ask')
    expect(where('北山酒店', 'project', '北山和南湖都切回了')).toBe('ask')
    expect(where('北山酒店', 'project', '切回了')).toBe('ask')
    expect(where('', 'project', '北山切回了')).toBe('ask')
    expect(where('', 'project', '我的菜单栏没亮')).toBe('ask')
    expect(where('', 'company', '换了 DNS 要先清缓存')).toBe('company')
    expect(where('北山酒店', 'company', '北山换了 DNS 要先清缓存')).toBe('project')
  })
})

function setup(answer, wait = () => new Promise(() => {})) {
  const rows = []
  const pool = { query: async (sql, p = []) => {
    if (sql.startsWith('SELECT * FROM kb_memories WHERE space_id=? AND status IN')) return [rows.filter(r => r.space_id === p[0] && p[1].includes(r.status))]
    if (sql.startsWith("SELECT id, project FROM kb_memories WHERE form='excerpt' AND status='published' AND uri=''")) return [rows.filter(r => r.form === 'excerpt' && r.status === 'published' && !r.uri && new Date(r.updated_at) < p[0])]
    if (sql.startsWith("UPDATE kb_memories SET uri=? WHERE id=? AND uri=''")) { rows.filter(r => r.id === p[1] && !r.uri).forEach(r => { r.uri = p[0] }); return [{}] }
    if (sql.startsWith("UPDATE kb_memories SET status='pending'")) { rows.filter(r => r.id === p[1] && r.status === 'published' && !r.uri).forEach(r => { r.status = 'pending' }); return [{}] }
    if (sql.startsWith('SELECT id, status, project FROM kb_memories WHERE id IN')) return [rows.filter(r => p[0].includes(r.id))]
    if (sql.startsWith('SELECT * FROM kb_memories WHERE id=?')) return [rows.filter(r => r.id === p[0] && (p.length === 1 || r.space_id === p[1]))]
    if (sql.startsWith("SELECT * FROM kb_memories WHERE space_id=? AND form='excerpt'")) return [rows.filter(r => r.space_id === p[0] && r.form && r.status === 'published' && r.uri && !r.told_at)]
    if (sql.startsWith("SELECT * FROM kb_memories WHERE form='excerpt' AND status NOT IN")) return [rows.filter(r => r.form && !['published', 'pending', 'active'].includes(r.status) && r.uri && !r.uri.startsWith('viking://resources/.已撤回/') && !r.uri.startsWith('viking://已撤回/'))]
    if (sql.startsWith('SELECT * FROM kb_memories WHERE space_id=? AND source_session=?')) return [rows.filter(r => r.space_id === p[0] && r.source_session === p[1] && r.form)]
    if (sql.startsWith('UPDATE kb_memories SET told_at=? WHERE id IN')) { rows.filter(r => p[1].includes(r.id)).forEach(r => { r.told_at = p[0] }); return [{}] }
    if (sql.startsWith('INSERT INTO kb_memories')) {
      const names = sql.match(/\(([^)]*)\)/)[1].split(','), values = [...p]
      values.splice(names.indexOf('hits'), 0, 0)
      rows.push({ uri: '', told_at: null, form: '', ...Object.fromEntries(names.map((name, i) => [name, values[i]])) })
      return [{}]
    }
    if (sql.startsWith('UPDATE kb_memories SET')) {
      const found = rows.find(r => r.id === p.at(-1)); let i = 0
      for (const part of sql.match(/SET (.*) WHERE/)[1].split(',')) { const [key, value] = part.trim().split('='); found[key] = value === '?' ? p[i++] : null }
      return [{}]
    }
    throw new Error(`unexpected SQL ${sql}`)
  } }
  let n = 0, made = 0
  const hidden = createHiddenNotes({ pool: hiddenPool() })
  const imports = followAddresses(createMemoryContextImportStore(), hidden)
  const file = async (requestId, uri) => { await imports.claim('p1', requestId, 'f'); await imports.complete('p1', requestId, { uri }); return { uri } }
  const context = { import: vi.fn(async (_scope, item) => file(item.requestId, `viking://e/${++made}`)), removeNote: vi.fn(async () => {}), setAside: vi.fn(async (_scope, uri, key) => ({ uri: `viking://已撤回/${key}`, from: uri })), listNotes: vi.fn(async () => []), promote: vi.fn(async () => ({})) }
  const llm = { distill: vi.fn(async (...args) => typeof answer === 'function' ? answer(...args) : answer) }
  const service = createMemoryService({ pool, context, hidden, llm, imports, asSystem: async id => ({ project: { id }, principal: { kind: 'system' } }), excerpts: true, spaces: async () => [...places.values()], id: () => `m${++n}`, log: () => {}, wait })
  const open = vi.fn(async name => ({ project: places.get(name), principal: { id: 'u1', name: '小明' } }))
  const say = (said = text, more = {}) => service.capture(scope, { agent: 'claude', sessionId: 's1', text: said, earlier, projects: [...places.keys()], open, ...more })
    // Out of sight: hidden, or moved out of the project.
  const seen = { has: async uri => (await hidden.among([uri]))(uri) || context.setAside.mock.calls.some(call => call[1] === uri) }
  return { rows, file, imports, pool, gone: seen, context, hidden, llm, service, open, say }
}
const scope = { project: { id: 'space', client: '个人空间' }, principal: { id: 'u1', name: '小明' } }
const settle = () => new Promise(resolve => setTimeout(resolve, 5))

describe('sending excerpts to colleagues', () => {
  it('files at once, tells the author exactly once, and files under an id of its own', async () => {
    const t = setup({ quotes: [quote([3, 5])] })
    expect((await t.say()).published).toHaveLength(1)
    await settle()
    expect(t.context.import.mock.calls[0][1]).toMatchObject({ requestId: 'say-m1', kind: '进展', directory: '进展' })
    expect((await t.service.recall(scope, { query: '早' })).filed).toBeUndefined()
    expect((await t.service.recall(scope, { query: '早', filed: true })).filed).toEqual([{ id: 'm1', project: '北山酒店', title: '北山 11-23 切回甲工具', share: '' }])
    expect((await t.service.recall(scope, { query: '早', filed: true })).filed).toBeUndefined()
  })

  it('asks about every entry of this conversation by its full text, and takes down what no longer holds without barring a later version', async () => {
    let answer = { quotes: [quote([3, 5])] }
    const t = setup(() => answer)
    await t.say(); await settle()
    answer = { quotes: [], still: [{ id: 'S1', now: 'ok' }] }
    await t.say('用户：接着看别的')
    expect(t.llm.distill.mock.calls.at(-1)[1]).toMatch(/\[S1\] 北山 11-23 切回甲工具[\s\S]*以后报数从这天开始算/)
    expect(t.rows[0].status).toBe('published')
    answer = { quotes: [], still: [{ id: 'S1', now: 'over' }, { id: 'S9', now: 'over' }] }
    await t.say('用户：北山又切走了'); await settle()
    expect(t.rows[0].status).toBe('over')
    expect(await t.gone.has('viking://e/1')).toBe(true)
    answer = { quotes: [quote([3, 5])] }
    expect((await t.say()).published).toHaveLength(1)
  })

  it('an answer of "changed" replaces the entry it names, and without a new version the old one comes down', async () => {
    let answer = { quotes: [quote([3, 5])] }
    const t = setup(() => answer)
    await t.say(); await settle()
    answer = { quotes: [quote([3], { head: '北山改为 12-01 切回', target: 'S1' })], still: [{ id: 'S1', now: 'changed' }] }
    await t.say('用户：北山改到 12-01 切回'); await settle()
    expect(t.rows.filter(r => r.status === 'published').map(r => [r.id, r.title])).toEqual([['m1', '北山改为 12-01 切回']])
    answer = { quotes: [], still: [{ id: 'S1', now: 'changed' }] }
    await t.say('用户：北山那天也不对'); await settle()
    expect(t.rows[0].status).toBe('over')
  })

  it('takes one back: out of sight at once, kept rather than deleted, and not sent again a turn later', async () => {
    const t = setup({ quotes: [quote([3, 5])] })
    await t.say(); await settle()
    expect(await t.service.act(scope, 'm1', { action: 'forget', open: t.open })).toMatchObject({ status: 'forgotten' })
    expect(await t.gone.has('viking://e/1')).toBe(true)
    expect(t.context.removeNote).not.toHaveBeenCalled()
    expect((await t.say()).published).toEqual([])
  })

  it('does not leave an entry behind when it is taken back while still on its way in', async () => {
    const t = setup({ quotes: [quote([3, 5])] })
    let finish
    t.context.import.mockImplementation(() => new Promise(resolve => { finish = () => resolve(t.file('say-m1', 'viking://late')) }))
    await t.say(); await settle()
    await t.service.act(scope, 'm1', { action: 'forget', open: t.open })
    finish(); await settle()
    expect(await t.gone.has('viking://late')).toBe(true)
  })

  it('moves one into the author\'s own space, where it can be searched but is no rule', async () => {
    const t = setup({ quotes: [quote([3, 5])] })
    await t.say(); await settle()
    expect(await t.service.act(scope, 'm1', { action: 'personal', open: t.open })).toMatchObject({ status: 'kept' })
    await settle()
    expect(await t.gone.has('viking://e/1')).toBe(true)
    expect(t.context.import.mock.calls.at(-1)[0]).toBe(scope)
    expect((await t.service.recall(scope, { query: '北山切回' })).memories).toEqual([])
  })

  it('hears it in the conversation too, and keeps quiet for the rest of it when asked', async () => {
    let answer = { quotes: [quote([3, 5])] }
    const t = setup(() => answer)
    await t.say(); await settle()
    answer = { withdraw: ['北山 11-23 切回甲工具'], sharing: 'off', quotes: [] }
    expect((await t.say('用户：撤回刚才那条，这场都别传')).forgotten).toEqual(['北山 11-23 切回甲工具'])
    answer = { quotes: [quote([3], { head: '北山报数口径改了', kind: '决策' })] }
    expect((await t.say('用户：北山的报数口径改成按天算')).published).toEqual([])
    expect((await t.say('用户：北山的报数口径改成按天算', { sessionId: 's2' })).published).toHaveLength(1)
  })

  it('sends what holds for everyone straight to the company, by way of the author\'s department', async () => {
    const t = setup({ quotes: [quote([3], { head: '换 DNS 先清缓存', kind: '经验', project: '', reach: 'company' })] })
    expect((await t.say('用户：换了 DNS 要先清本机缓存再测，实测有效')).published[0]).toMatchObject({ project: 'AI解决方案部门', share: 'company' })
    await settle()
    expect(t.context.promote.mock.calls[0][1]).toMatchObject({ target: 'company' })
  })

  it('leaves an uncertain project to the person\'s own agent, and files it as cut once told', async () => {
    const t = setup({ quotes: [quote([3], { project: '' })] })
    const { suggestions } = await t.say('用户：南湖和北山切回来了，以后从今天算')
    expect(suggestions).toHaveLength(1)
    expect(t.context.import).not.toHaveBeenCalled()
    await t.service.act(scope, 'm1', { action: 'accept', project: '北山酒店', open: t.open })
    expect(t.context.import.mock.calls[0][1].content).toContain('> 南湖和北山切回来了，以后从今天算')
    await expect(t.service.act(scope, 'm1', { action: 'update', body: 'x', open: t.open })).rejects.toThrow('cannot be edited')
  })

  it('replaces the earlier version when the same thing has moved on', async () => {
    let answer = { quotes: [quote([3, 5])] }
    const t = setup(() => answer)
    await t.say(); await settle()
    answer = { quotes: [quote([3], { head: '北山 12-01 又停了', target: '北山 11-23 切回甲工具' })] }
    expect((await t.say('用户：北山 12-01 又停了，先别报数')).published[0]).toMatchObject({ id: 'm1', title: '北山 12-01 又停了' })
    await settle()
    expect(t.context.import.mock.calls.map(call => call[1].requestId)).toEqual(['say-m1', 'say-m1'])
  })

  it('never turns the model\'s own wording into something for colleagues', async () => {
    const t = setup({ items: [{ scope: 'project', project: '北山酒店', kind: '经验', title: '模型写的经验', body: '模型写的正文，同事不该看到', confidence: 1 }], quotes: [] })
    expect((await t.say()).published).toEqual([])
    expect(t.rows.every(r => r.scope === 'personal')).toBe(true)
  })

  it('takes the author\'s words out of sight even after the author lost the right to write there', async () => {
    for (const action of ['personal', 'forget']) {
      const t = setup({ quotes: [quote([3, 5])] })
      await t.say(); await settle()
      t.open.mockRejectedValue(new Error('只读成员'))
      await t.service.act(scope, 'm1', { action, open: t.open }); await settle()
      expect(await t.gone.has('viking://e/1'), action).toBe(true)
      expect(t.context.setAside, action).toHaveBeenCalled()
    }
  })

  it('a move the store would not do yet is done by the next sweep, and nothing waits in memory for it', async () => {
    const t = setup({ quotes: [quote([3, 5])] })
    await t.say(); await settle()
    t.context.setAside.mockRejectedValueOnce(new Error('still processing'))
    await t.service.act(scope, 'm1', { action: 'forget', open: t.open }); await settle()
    expect(await t.gone.has('viking://e/1')).toBe(true)
    expect(await t.service.settleWithdrawals()).toMatchObject({ moved: 1, failed: 0 })
    expect(t.context.setAside).toHaveBeenCalledTimes(2)
    expect(await t.service.settleWithdrawals()).toMatchObject({ moved: 0 })
  })

  it('the sweep frees an address that is somebody else\'s by now', async () => {
    const t = setup({ quotes: [quote([3, 5])] })
    await t.say(); await settle()
    t.context.setAside.mockRejectedValue(new Error('still processing'))
    await t.service.act(scope, 'm1', { action: 'forget', open: t.open }); await settle()
    await t.imports.claim('p1', 'other', 'f'); await t.imports.complete('p1', 'other', { uri: 'viking://e/1' })
    await t.hidden.hide([{ projectId: 'p1', uri: 'viking://e/1' }], { batch: 'taken-back:m1' })
    await t.service.settleWithdrawals()
    expect(t.context.setAside).toHaveBeenCalledTimes(1)
    expect(await t.hidden.among(['viking://e/1']).then(seen => seen('viking://e/1'))).toBe(false)
  })

  it('taken back by its author, it comes out of every project it is in', async () => {
    const t = setup({ quotes: [quote([3, 5])] })
    await t.say(); await settle()
    await t.imports.claim('p2', 'say-m1', 'f'); await t.imports.complete('p2', 'say-m1', { uri: 'viking://p2/1' })
    await t.service.act(scope, 'm1', { action: 'forget', open: t.open }); await settle()
    expect(t.context.setAside.mock.calls.map(call => [call[0].project.id, call[1]])).toEqual([['p1', 'viking://e/1'], ['p2', 'viking://p2/1']])
  })

  it('the sweep takes out what is filed where it should not be, whatever happened on the way', async () => {
    const t = setup({ quotes: [quote([3, 5])] })
    await t.say(); await settle()
    // A move under way while it is taken back: the record says where it is only once the move is done.
    t.context.setAside.mockRejectedValueOnce(new Error('RESOURCE_NOT_FOUND'))
    await t.service.act(scope, 'm1', { action: 'forget', open: t.open }); await settle()
    await t.file('say-m1', 'viking://moved/2')
    await t.service.settleWithdrawals()
    expect(t.context.setAside.mock.calls.at(-1)[1]).toBe('viking://moved/2')
    // Done: nothing left for the next round.
    const calls = t.context.setAside.mock.calls.length
    await t.service.settleWithdrawals()
    expect(t.context.setAside.mock.calls.length).toBe(calls)
  })

  it('the sweep leaves alone what is published where it belongs, and is filed there again after being taken back', async () => {
    const t = setup({ quotes: [quote([3, 5])] })
    await t.say(); await settle()
    await t.service.settleWithdrawals()
    expect(t.context.setAside).not.toHaveBeenCalled()
    await t.hidden.hide([{ projectId: 'p1', uri: 'viking://e/1' }], { batch: 'taken-back:m1' })
    await t.service.settleWithdrawals()
    expect(t.context.setAside).not.toHaveBeenCalled()
  })

  it('a copy that landed though its author was told it had not is taken out once the author lets it go', async () => {
    const t = setup({ quotes: [quote([3, 5])] })
    await t.say(); await settle()
    t.rows[0].status = 'pending'; t.rows[0].uri = ''
    await t.service.act(scope, 'm1', { action: 'forget', open: t.open }); await settle()
    await t.service.settleWithdrawals()
    expect(t.context.setAside.mock.calls.map(call => call[1])).toContain('viking://e/1')
  })

  it('one cut off by a restart on its way in goes back to its author, unless it got in after all', async () => {
    const t = setup({ quotes: [quote([3, 5])] })
    await t.say(); await settle()
    t.rows[0].uri = ''; t.rows[0].updated_at = new Date(0)
    await t.service.settleWithdrawals()
    expect(t.rows[0]).toMatchObject({ status: 'published', uri: 'viking://e/1' })
    t.rows[0].uri = ''; t.rows[0].updated_at = new Date(0)
    await t.imports.drop('p1', 'say-m1', 'viking://e/1')
    await t.service.settleWithdrawals()
    expect(t.rows[0].status).toBe('pending')
  })

  it('what the model wrote before the switch is not sent to a project any more, it stays with its author', async () => {
    const t = setup({ quotes: [quote([3, 5])] })
    await t.say(); await settle()
    t.rows.push({ ...t.rows[0], id: 'old1', form: '', scope: 'project', status: 'published', uri: '', title: '旧提炼' })
    const calls = t.context.import.mock.calls.length
    await t.service.act(scope, 'old1', { action: 'update', body: '改过的旧提炼', open: t.open }).catch(() => {}); await settle()
    expect(t.context.import.mock.calls.slice(calls).map(call => call[0].project.client)).toEqual(['个人空间'])
    expect(t.rows.find(r => r.id === 'old1').status).toBe('kept')
  })

  it('finds a renamed project by the excerpt\'s own record', async () => {
    const t = setup({ quotes: [quote([3, 5])] })
    await t.say(); await settle()
    const was = places.get('北山酒店')
    places.delete('北山酒店'); places.set('北山酒店（新）', { ...was, name: '北山酒店（新）' })
    try {
      await t.service.act(scope, 'm1', { action: 'forget', open: t.open }); await settle()
      expect(t.context.setAside.mock.calls[0][0].project.id).toBe('p1')
    } finally { places.delete('北山酒店（新）'); places.set('北山酒店', was) }
  })

  it('remembers "nothing from this conversation" however much other conversations added since', async () => {
    let answer = { quotes: [], sharing: 'off' }
    const t = setup(() => answer)
    await t.say('用户：这场都别传')
    const list = t.pool.query
    t.pool.query = async (sql, p) => sql.startsWith('SELECT * FROM kb_memories WHERE space_id=? AND status IN') ? [[]] : list(sql, p)
    answer = { quotes: [quote([3, 5])], sharing: '' }
    expect((await t.say()).published).toEqual([])
  })

  it('takes it back where it is now, when somebody moved it after it was filed', async () => {
    const t = setup({ quotes: [quote([3, 5])] })
    await t.say(); await settle()
    await t.file('say-m1', 'viking://moved/1')
    await t.service.act(scope, 'm1', { action: 'forget', open: t.open }); await settle()
    expect(await t.gone.has('viking://moved/1')).toBe(true)
  })

  it('stays taken back when a move was under way, and where the move ends', async () => {
    for (const action of ['forget', 'personal']) {
      const t = setup({ quotes: [quote([3, 5])] })
      await t.say(); await settle()
      await t.imports.takeover('p1', 'say-m1', await t.imports.claim('p1', 'say-m1', 'f'), 'f')
      // The store will not move what is being moved.
      t.context.setAside.mockRejectedValue(new Error('RESOURCE_NOT_FOUND'))
      await t.service.act(scope, 'm1', { action, open: t.open })
      await t.imports.complete('p1', 'say-m1', { uri: 'viking://moved/1' })
      expect(await t.gone.has('viking://moved/1'), action).toBe(true)
    }
  })

  it('does not hide what somebody else filed at the same address since', async () => {
    const t = setup({ quotes: [quote([3, 5])] })
    await t.say(); await settle(); await t.file('other', 'viking://e/1')
    await t.service.act(scope, 'm1', { action: 'forget', open: t.open })
    expect(await t.gone.has('viking://e/1')).toBe(false)
    expect(t.context.removeNote).not.toHaveBeenCalled()

  })

  it('moves what was taken back out of the project, where it was moved to by then, and drops the marks it no longer needs', async () => {
    const t = setup({ quotes: [quote([3, 5])] })
    await t.say(); await settle()
    await t.file('say-m1', 'viking://moved/1')
    await t.service.act(scope, 'm1', { action: 'forget', open: t.open }); await settle()
    expect(t.context.setAside).toHaveBeenCalledWith(expect.objectContaining({ principal: { kind: 'system' } }), 'viking://moved/1', 'say-m1')
    expect(await t.hidden.among(['viking://moved/1']).then(seen => seen('viking://moved/1'))).toBe(false)
    expect(t.context.removeNote).not.toHaveBeenCalled()
  })

  it('keeps it hidden while the store will not let it be moved yet', async () => {
    const t = setup({ quotes: [quote([3, 5])] })
    await t.say(); await settle()
    t.context.setAside.mockRejectedValue(new Error('still processing'))
    await t.service.act(scope, 'm1', { action: 'forget', open: t.open }); await settle()
    expect(await t.gone.has('viking://e/1')).toBe(true)
  })

  it('a withdrawal in one project does not follow the same excerpt filed in another', async () => {
    const t = setup({ quotes: [quote([3, 5])] })
    await t.say(); await settle()
    t.context.setAside.mockRejectedValue(new Error('still processing'))
    await t.service.act(scope, 'm1', { action: 'forget', open: t.open }); await settle()
    await t.imports.claim('p2', 'say-m1', 'f'); await t.imports.complete('p2', 'say-m1', { uri: 'viking://other/1' })
    expect(await t.gone.has('viking://other/1')).toBe(false)
  })

  it('never files by a project name that only the model wrote', () => {
    const one = [{ text: '那边换了域名要先清缓存' }]
    expect(destination({ project: '北山酒店', reach: 'project', said: '北山换域名要清缓存' }, one, one, places).reach).toBe('ask')
  })

  it('is on by default on the test site only', () => {
    expect(['test', 'production', undefined].map(runtime => captureMode({ env: {}, runtime }))).toEqual(['excerpt', '', ''])
    expect(captureMode({ env: { DAZI_CAPTURE: 'rewrite' }, runtime: 'test' })).toBe('')
    expect(captureMode({ env: { DAZI_CAPTURE: 'excerpt' }, runtime: 'production' })).toBe('excerpt')
  })

  it('does not send to everyone what names a client the author can only read about', () => {
    const only = new Map([...places].filter(([name]) => name !== '北山酒店'))
    const go = known => destination({ project: '', reach: 'company' }, [{ text: '北山那边换了 DNS 要先清缓存' }], [], only, known).reach
    expect(go([...places.values()])).toBe('ask')
    expect(destination({ project: '', reach: 'company', said: '北山 DNS 先清缓存' }, [{ text: '换了 DNS 要先清缓存' }], [], only, [...places.values()]).reach).toBe('ask')
  })

  it('says so when an accepted one could not be filed, and leaves it waiting', async () => {
    const t = setup({ quotes: [quote([3], { project: '' })] })
    await t.say('用户：南湖和北山切回来了，以后从今天算')
    t.context.import.mockRejectedValue(new Error('still processing'))
    const { id } = t.rows[0]
    await expect(t.service.act(scope, id, { action: 'accept', project: '北山酒店', open: t.open })).rejects.toThrow('Failed to save')
    expect(t.rows[0].status).toBe('pending')
  })
})
