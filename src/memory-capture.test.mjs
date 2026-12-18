import { describe, expect, it, vi } from 'vitest'
import { createMemoryLlm, llmFallbacks, createMemoryService, nearTitle, normalizeItems } from '../server/memory-capture.mjs'
import { renderEvent } from '../server/system-events.mjs'
import { errorMessage } from '../server/i18n/index.mjs'
import { t } from './test/i18n.mjs'

/** A small in-memory kb_memories that understands the statements the service issues. */
function fakePool() {
  const rows = new Map(), tidied = new Map()
  const query = async (sql, params = []) => {
    if (sql.startsWith('SELECT * FROM kb_memories WHERE space_id=? AND status IN')) {
      const [space, statuses, limit = Infinity, offset = 0] = params
      return [[...rows.values()].filter(r => r.space_id === space && statuses.includes(r.status)).sort((a, b) => b.updated_at - a.updated_at).slice(offset, offset + limit)]
    }
    if (sql.startsWith('SELECT COUNT(*) AS n FROM kb_memories WHERE space_id=? AND status IN')) {
      const [space, statuses] = params
      return [[{ n: [...rows.values()].filter(r => r.space_id === space && statuses.includes(r.status)).length }]]
    }
    if (sql.startsWith('SELECT id FROM kb_memories WHERE space_id=? AND title=?')) { const [space, title, project] = params; return [[...rows.values()].filter(r => r.space_id === space && r.title === title && r.project === project && ['active', 'published'].includes(r.status))] }
    if (sql.startsWith('SELECT * FROM kb_memories WHERE id=?')) return [[...rows.values()].filter(r => r.id === params[0] && r.space_id === params[1])]
    if (sql.startsWith('INSERT INTO kb_memories')) {
      const [id, space_id, scope, project, kind, title, body, tier, triggers, directory, share, status, source_agent, source_session, created_at, updated_at] = params
      rows.set(id, { id, space_id, scope, project, kind, title, body, tier, triggers, directory, share, status, source_agent, source_session, hits: 0, created_at, updated_at })
      return [{}]
    }
    if (sql.startsWith('UPDATE kb_memories SET hits')) { for (const id of params[0]) rows.get(id).hits += 1; return [{}] }
    if (sql.startsWith('UPDATE kb_memories SET scope')) {
      const [scope, project, kind, title, body, tier, triggers, directory, share, status, source_agent, source_session, updated_at, id] = params
      Object.assign(rows.get(id), { scope, project, kind, title, body, tier, triggers, directory, share, status, source_agent, source_session, updated_at })
      return [{}]
    }
    if (sql.startsWith('UPDATE kb_memories SET title')) { const [title, body, tier, triggers, updated_at, id] = params; Object.assign(rows.get(id), { title, body, tier, triggers, updated_at }); return [{}] }
    if (sql.startsWith('SELECT id,title,body FROM kb_memories')) return [[...rows.values()].filter(r => r.tier === '' && r.status === 'active')]
    if (sql.startsWith('UPDATE kb_memories SET tier')) { const [tier, triggers, id] = params; if (rows.get(id).tier === '') Object.assign(rows.get(id), { tier, triggers }); return [{}] }
    if (sql.startsWith('UPDATE kb_memories SET status')) { const [status, updated_at, id] = params; Object.assign(rows.get(id), { status, updated_at }); return [{}] }
    if (sql.includes('GROUP BY status')) {
      const groups = {}
      for (const r of rows.values()) { groups[r.status] ??= { status: r.status, count: 0, hits: 0 }; groups[r.status].count += 1; groups[r.status].hits += r.hits }
      return [Object.values(groups)]
    }
    if (sql.includes('GROUP BY space_id')) {
      const groups = {}
      for (const r of rows.values()) if (r.status === 'active' && r.scope === 'personal') { groups[r.space_id] ??= { space_id: r.space_id, n: 0 }; groups[r.space_id].n += 1 }
      return [Object.values(groups)]
    }
    if (sql.startsWith('SELECT space_id, tidied_at FROM kb_memory_tidy')) return [[...tidied.values()]]
    if (sql.startsWith('INSERT INTO kb_memory_tidy')) { const [space_id, tidied_at, merged, conflicts] = params; tidied.set(space_id, { space_id, tidied_at, merged, conflicts }); return [{}] }
    if (sql.includes('GROUP BY source_agent')) {
      const groups = {}
      for (const r of rows.values()) { groups[r.source_agent] ??= { agent: r.source_agent, count: 0 }; groups[r.source_agent].count += 1 }
      return [Object.values(groups)]
    }
    throw new Error(`unexpected SQL ${sql}`)
  }
  return { query, rows, tidied }
}

// A person who reads Chinese (docs/i18n.md): what the model is told, and what is written for them, is in Chinese.
const scope = { project: { id: 'space', client: '个人空间', name: '我的个人空间' }, principal: { id: 'u1', name: '小明', locale: 'zh-CN' } }

function setup(items, spaces, wait = () => new Promise(() => {})) {
  const pool = fakePool()
  const context = { import: vi.fn(async () => ({ uri: 'viking://x' })), listNotes: vi.fn(async () => [{ uri: 'viking://notes/2026-11-05_报告必须用三段式' }, { uri: 'viking://notes/2026-11-05_别的规则' }]), removeNote: vi.fn(async () => {}), promote: vi.fn(async () => ({})) }
  const llm = { distill: vi.fn(async () => ({ items: typeof items === 'function' ? items() : items })) }
  const alerts = { report: vi.fn() }
  let n = 0, tick = 1000
  const service = createMemoryService({ pool, llm, context, alerts, spaces: spaces && (async () => spaces), id: () => `m${++n}`, now: () => new Date(tick += 1000), log: () => {}, wait })
  return { pool, context, llm, service, alerts }
}
const rule = { scope: 'personal', kind: '偏好', title: '报告必须用三段式', body: '用户说写报告必须用三段式', tier: 'scene', triggers: ['报告'], action: 'new', target: '' }
const spaces = [{ id: 'p1', name: '青禾科技小红书', client: '青禾科技' }, { id: 'd1', name: 'AI解决方案部门', departmentId: 'dept' }]
const blocker = { scope: 'project', project: '青禾科技小红书', kind: '卡点', domain: '投放', title: '查询含今天时离线报表报错', body: '现象：查询含今天报 502。原因：离线报表不支持当天。解法：改用实时报表。', confidence: 0.9, action: 'new', target: '' }
const talk = '用户：青禾科技的示例投放数据查不到今天的。助手：实测含今天报 502，离线报表不支持当天。'
const opener = () => vi.fn(async name => ({ project: { name }, principal: { id: 'u1', name: '小明' } }))

describe('a person editing their own rule from the admin page', () => {
  // The page has no personal token: the scope is built for the person in their own space, and no project is opened.
  const own = { config: {}, project: { id: 'space', client: '个人空间', name: '小明的个人空间', storageName: 'space' }, principal: { kind: 'user', id: 'u1', name: '小明', role: 'owner' } }
  it('rewrites the searchable copy on an edit and removes it on forget, like the Skill does', async () => {
    const { service, pool, context } = setup([rule])
    await service.capture(scope, { agent: 'claude', sessionId: 's', text: '用户：写报告必须用三段式' })
    const [memory] = [...pool.rows.values()]
    context.import.mockClear()
    expect(await service.act(own, memory.id, { action: 'update', title: '报告必须用三段式', body: '改成先结论后依据' })).toEqual({ id: memory.id, status: 'active', title: '报告必须用三段式' })
    await Promise.resolve(); await Promise.resolve()
    expect(pool.rows.get(memory.id)).toMatchObject({ body: '改成先结论后依据', tier: memory.tier, triggers: memory.triggers })
    expect(context.import).toHaveBeenCalledWith(own, expect.objectContaining({ title: '报告必须用三段式', author: '小明', requestId: `mem-${memory.id}`, content: expect.stringContaining('改成先结论后依据') }), undefined, { nature: 'AI加工' })
    expect(await service.act(own, memory.id, { action: 'forget' })).toMatchObject({ status: 'forgotten' })
    await vi.waitFor(() => expect(context.removeNote).toHaveBeenCalledWith(own, 'viking://notes/2026-11-05_报告必须用三段式'))
    expect((await service.listForSpace('space')).map(m => m.status)).toEqual(['forgotten'])
    // Somebody else's space id finds nothing, whatever id is asked for.
    await expect(service.act({ ...own, project: { ...own.project, id: 'other-space' } }, memory.id, { action: 'forget' })).rejects.toMatchObject({ statusCode: 404 })
  })
})

describe('team knowledge', () => {
  it('files a blocker into its project at once, by kind and domain, on the writer\'s own access', async () => {
    const { service, context } = setup([blocker], spaces)
    const open = opener()
    const result = await service.capture(scope, { agent: 'claude', sessionId: 's1', text: talk, projects: ['青禾科技小红书'], open })
    expect(result).toMatchObject({ saved: [], suggestions: [] })
    expect(result.published[0]).toMatchObject({ project: '青禾科技小红书', directory: '卡点/投放', title: blocker.title })
    await vi.waitFor(() => expect(context.import).toHaveBeenCalledTimes(1))
    expect(open).toHaveBeenCalledWith('青禾科技小红书')
    expect(context.import.mock.calls[0][0].project.name).toBe('青禾科技小红书')
    expect(context.import.mock.calls[0][1]).toMatchObject({ directory: '卡点/投放', type: '案例', kind: '卡点', author: '小明', requestId: 'mem-m1' })
    expect((await service.recall(scope, { query: 'x' })).memories).toEqual([])
  })

  it('files what the department can reuse into its department space', async () => {
    const item = { ...blocker, scope: 'team', project: 'AI解决方案部门', kind: '经验', domain: '工具', title: '发布后核镜像而不是看重启' }
    const { service, context, llm } = setup([item], spaces)
    const result = await service.capture(scope, { text: '用户：容器重启不算上线，这条部门同事都该知道。\nAI：好的。', projects: ['青禾科技小红书', 'AI解决方案部门'], open: opener() })
    expect(result.published[0]).toMatchObject({ project: 'AI解决方案部门', directory: '经验/工具' })
    await vi.waitFor(() => expect(context.import).toHaveBeenCalledTimes(1))
    expect(llm.distill.mock.calls[0][1]).toContain('部门空间：["AI解决方案部门"]')
    expect(llm.distill.mock.calls[0][1]).toContain('可写项目：["青禾科技小红书"]')
  })

  it('keeps department knowledge with its author unless the user said it is for the department or colleagues', async () => {
    const item = { ...blocker, scope: 'team', project: 'AI解决方案部门', kind: '卡点', domain: '工具', title: '发布后核镜像而不是看重启', share: 'company' }
    // The AI's own wording does not count, only the user's.
    for (const text of ['用户：容器重启不算上线。\nAI：这条经验团队同事都用得上。', '用户：容器重启不算上线。']) {
      const { service, context } = setup([item], spaces)
      const result = await service.capture(scope, { text, projects: ['青禾科技小红书', 'AI解决方案部门'], open: opener() })
      expect(result).toMatchObject({ published: [], suggestions: [] })
      expect(result.saved[0]).toMatchObject({ scope: 'personal', project: '', kind: '经验', directory: '经验' })
      await vi.waitFor(() => expect(context.import).toHaveBeenCalledTimes(1))
      expect(context.import.mock.calls[0][0]).toBe(scope)
      expect(context.promote).not.toHaveBeenCalled()
    }
    const unsure = setup([{ ...item, confidence: 0.4 }], spaces)
    expect(await unsure.service.capture(scope, { text: '用户：容器重启不算上线。', projects: ['AI解决方案部门'], open: opener() })).toMatchObject({ saved: [], published: [], suggestions: [] })
  })

  it('tries again when a copy written moments ago cannot be removed yet, and leaves a copy stored again since', async () => {
    const waits = []
    const { service, context, alerts } = setup([rule], undefined, ms => new Promise(resolve => waits.push({ ms, resolve })))
    await service.capture(scope, { text: 'a' })
    context.removeNote.mockRejectedValueOnce(Object.assign(new Error('still processing'), { code: 'RESOURCE_PROCESSING' }))
    await service.act(scope, 'm1', { action: 'forget' })
    await vi.waitFor(() => expect(waits).toHaveLength(1))
    expect(waits[0].ms).toBe(60_000)
    expect(alerts.report).not.toHaveBeenCalled()
    waits[0].resolve()
    await vi.waitFor(() => expect(context.removeNote).toHaveBeenCalledTimes(2))
    expect(waits).toHaveLength(1)

    const again = setup([rule], undefined, ms => new Promise(resolve => waits.push({ ms, resolve })))
    await again.service.capture(scope, { text: 'a' })
    again.context.removeNote.mockRejectedValueOnce(new Error('still processing'))
    await again.service.act(scope, 'm1', { action: 'forget' })
    await vi.waitFor(() => expect(waits).toHaveLength(2))
    await again.service.capture(scope, { text: 'a' })
    waits[1].resolve()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(again.context.removeNote).toHaveBeenCalledTimes(1)
  })

  it('shares what any client could use without review for now, and a failed share leaves the entry in place', async () => {
    const { service, context } = setup([{ ...blocker, share: 'company' }], spaces)
    context.import.mockResolvedValue({ uri: 'viking://entry' })
    context.promote.mockRejectedValue(new Error('没有部门'))
    await service.capture(scope, { text: talk, projects: ['青禾科技小红书'], open: opener() })
    await vi.waitFor(() => expect(context.promote).toHaveBeenCalledTimes(1))
    expect(context.promote.mock.calls[0][1]).toMatchObject({ uri: 'viking://entry', target: 'company' })
    expect(context.promote.mock.calls[0][2]).toEqual({ approvedBy: expect.objectContaining({ kind: 'system', name: '自动沉淀（未审核）' }) })
    expect((await service.list(scope)).memories[0]).toMatchObject({ status: 'published' })
  })

  it('leaves the share for a person to approve once review is switched back on', async () => {
    const pool = fakePool()
    const context = { import: vi.fn(async () => ({ uri: 'viking://entry' })), promote: vi.fn(async () => ({})) }
    const service = createMemoryService({ pool, context, reviewShares: true, llm: { distill: async () => ({ items: [{ ...blocker, share: 'department' }] }) }, spaces: async () => spaces, log: () => {} })
    await service.capture(scope, { text: talk, projects: ['青禾科技小红书'], open: opener() })
    await vi.waitFor(() => expect(context.promote).toHaveBeenCalledTimes(1))
    expect(context.promote.mock.calls[0][2]).toEqual({})
  })

  it('never shares a credential or a phone number, whatever the model says', async () => {
    // An access key in the shape of a cloud provider's, put together here so no secret scanner takes it for a real one.
    const accessKey = ['LTAI', '5tAAAAbbbbCCCCdddd00'].join('')
    for (const body of [`Key 是 ${accessKey}`, '密码：abc12345', '达人电话 13812345678', 'api_key=abcdef123456']) {
      const { service, context } = setup([{ ...blocker, body }], spaces)
      const result = await service.capture(scope, { text: talk, projects: ['青禾科技小红书'], open: opener() })
      expect(result).toMatchObject({ published: [], suggestions: [] })
      expect(context.import).not.toHaveBeenCalled()
    }
  })

  it('never files a price or a contract figure into a shared space, but still files what carries none', async () => {
    for (const body of ['客户报价 3 万一篇', '合同金额：120 万', '返点 15%，下季度不变', '服务费按 8% 结算']) {
      const { service, context } = setup([{ ...blocker, body }], spaces)
      const result = await service.capture(scope, { text: talk, projects: ['青禾科技小红书'], open: opener() })
      expect(result).toMatchObject({ published: [], suggestions: [] })
      expect(context.import).not.toHaveBeenCalled()
    }
    const { service, context } = setup([{ ...blocker, body: '报价单要走法务审核，周期约三天' }], spaces)
    await service.capture(scope, { text: talk, projects: ['青禾科技小红书'], open: opener() })
    expect(context.import).toHaveBeenCalledTimes(1)
  })

  it('asks the author when the conversation never names the project or the model is unsure', async () => {
    for (const [text, item] of [['用户：查不到今天的数据。', blocker], [talk, { ...blocker, confidence: 0.4 }]]) {
      const { service, context } = setup([item], spaces)
      const result = await service.capture(scope, { text, projects: ['青禾科技小红书'], open: opener() })
      expect(result.published).toEqual([])
      expect(result.suggestions[0].project).toBe('青禾科技小红书')
      expect(context.import).not.toHaveBeenCalled()
    }
  })

  it('does not write to a space it was not offered, such as the company-wide one', async () => {
    const { service, context } = setup([{ ...blocker, project: '公司共享知识' }], spaces)
    const result = await service.capture(scope, { text: `公司共享知识 ${talk}`, projects: ['公司共享知识'], open: opener() })
    expect(result.published).toEqual([])
    expect(context.import).not.toHaveBeenCalled()
  })

  it('falls back to asking when the write fails, so nothing is lost', async () => {
    const { service, context, alerts } = setup([blocker], spaces)
    context.import.mockRejectedValue(new Error('OV 超时'))
    await service.capture(scope, { text: talk, projects: ['青禾科技小红书'], open: opener() })
    await vi.waitFor(() => expect(alerts.report).toHaveBeenCalledWith('memory-publish', expect.any(String), 'OV 超时'))
    expect((await service.list(scope)).memories[0]).toMatchObject({ status: 'pending', directory: '卡点/投放' })
  })

  it('takes a published entry back out of the project when its author forgets it', async () => {
    const { service, context } = setup([blocker], spaces)
    const open = opener()
    await service.capture(scope, { text: talk, projects: ['青禾科技小红书'], open })
    context.listNotes.mockResolvedValue([{ uri: `viking://p/沉淀/卡点/投放/2026-11-06_${blocker.title}` }])
    await service.act(scope, 'm1', { action: 'forget', open })
    expect(context.removeNote.mock.calls[0][1]).toContain(blocker.title)
    expect(context.removeNote.mock.calls[0][0].project.name).toBe('青禾科技小红书')
  })

  it('replaces a shared entry when it is corrected, and asks again for every share it had', async () => {
    let next = [{ ...blocker, share: 'company' }]
    const { service, context } = setup(() => next, spaces)
    const open = opener()
    await service.capture(scope, { text: talk, projects: ['青禾科技小红书'], open })
    await vi.waitFor(() => expect(context.promote).toHaveBeenCalledTimes(1))
    context.import.mockResolvedValueOnce({ uri: 'viking://v2', withdrawn: [{ target: 'company', departmentId: null }, { target: 'department', departmentId: 'dept' }] })
    // The correction comes from a conversation that no longer names the client: the entry already lives there.
    next = [{ ...blocker, share: 'company', title: '查询含今天改用实时报表', action: 'update', target: blocker.title, confidence: 0.5 }]
    const result = await service.capture(scope, { text: '用户：上面那条改一下标题。', projects: ['青禾科技小红书'], open })
    expect(result.published[0]).toMatchObject({ id: 'm1', title: '查询含今天改用实时报表' })
    await vi.waitFor(() => expect(context.promote).toHaveBeenCalledTimes(3))
    expect(context.import.mock.calls[1][3]).toEqual({ replaceShared: true, nature: 'AI加工' })
    expect(context.import.mock.calls[1][1]).toMatchObject({ requestId: 'mem-m1' })
    expect(context.promote.mock.calls.slice(1).map(call => [call[1].uri, call[1].target, call[1].department])).toEqual([['viking://v2', 'company', undefined], ['viking://v2', 'department', 'dept']])
    expect(context.removeNote).not.toHaveBeenCalled()
  })

  it('takes the entry out of its project when a correction turns it into a personal rule', async () => {
    let next = [blocker]
    const { service, context } = setup(() => next, spaces)
    const open = opener()
    await service.capture(scope, { text: talk, projects: ['青禾科技小红书'], open })
    context.listNotes.mockResolvedValue([{ uri: `viking://p/沉淀/卡点/投放/2026-11-06_${blocker.title}` }])
    next = [{ ...rule, action: 'update', target: blocker.title }]
    expect((await service.capture(scope, { text: 'x', projects: ['青禾科技小红书'], open })).saved[0].id).toBe('m1')
    await vi.waitFor(() => expect(context.removeNote).toHaveBeenCalledTimes(1))
    expect(context.removeNote.mock.calls[0][0].project.name).toBe('青禾科技小红书')
  })

  it('rewrites a published entry in its project when edited by hand, never in the personal space', async () => {
    const { service, context } = setup([blocker], spaces)
    const open = opener()
    await service.capture(scope, { text: talk, projects: ['青禾科技小红书'], open })
    await vi.waitFor(() => expect(context.import).toHaveBeenCalledTimes(1))
    await service.act(scope, 'm1', { action: 'update', body: '解法：改用实时报表，离线报表只到昨天。', open })
    expect(context.import).toHaveBeenCalledTimes(2)
    expect(context.import.mock.calls[1][0].project.name).toBe('青禾科技小红书')
    expect(context.import.mock.calls[1][1]).toMatchObject({ directory: '卡点/投放', requestId: 'mem-m1', content: expect.stringContaining('只到昨天') })
  })

  it('keeps one conversation from flooding a space', async () => {
    const many = [1, 2, 3, 4, 5].map(n => ({ ...blocker, title: `卡点${n}` }))
    const { service } = setup(many, spaces)
    const result = await service.capture(scope, { text: talk, projects: ['青禾科技小红书'], open: opener() })
    expect(result.published).toHaveLength(3)
    expect(result.suggestions).toHaveLength(2)
  })

  it('files a personal rule by kind inside the personal space only', async () => {
    const { service, context } = setup([rule], spaces)
    await service.capture(scope, { text: '用户：以后写报告必须用三段式', projects: ['青禾科技小红书'], open: opener() })
    await vi.waitFor(() => expect(context.import).toHaveBeenCalledTimes(1))
    expect(context.import.mock.calls[0][0]).toBe(scope)
    expect(context.import.mock.calls[0][1].directory).toBe('偏好')
  })
})

describe('nearTitle', () => {
  it('takes the same rule in other words as one, and different rules as different', () => {
    for (const [a, b] of [['报告必须用三段式', '报告必须使用三段式'], ['中文成稿须基于事实', '中文成稿要基于事实'], ['工作对话全程使用中文', '工作对话全程使用中文。'],
      ['默认用中文交流和提问', '默认用中文交流和提问（含汇报）']]) expect(nearTitle(a, b), `${a} / ${b}`).toBe(true)
    for (const [a, b] of [['报告必须用三段式', '周报沿用最新一版'], ['周报', '周报与早会须区分格式'], ['生产发布须先获明确批准', '推test和删数据须获批准'],
      ['选鼠标重视轻按键', '图片平铺浏览并在页内缩放'], ['', '报告']]) expect(nearTitle(a, b), `${a} / ${b}`).toBe(false)
  })
})

describe('normalizeItems for team knowledge', () => {
  it('needs a real home, a known domain and a real share target', () => {
    expect(normalizeItems({ items: [{ ...blocker, scope: 'team' }] }, ['青禾科技小红书'], [])).toEqual([])
    const [item] = normalizeItems({ items: [{ ...blocker, domain: '瞎编', share: 'everyone' }] }, ['青禾科技小红书'])
    expect(item).toMatchObject({ directory: '卡点/其他', share: '', tier: 'scene', triggers: '' })
    const [personal] = normalizeItems({ items: [{ ...blocker, scope: 'personal', project: '' }] }, [])
    expect(personal).toMatchObject({ kind: '经验', directory: '经验', project: '' })
    const team = { ...blocker, scope: 'team', project: 'AI解决方案部门' }
    expect(normalizeItems({ items: [{ ...team, share: 'department' }] }, [], ['AI解决方案部门'])[0].share).toBe('')
    expect(normalizeItems({ items: [{ ...team, share: 'company' }] }, [], ['AI解决方案部门'])[0].share).toBe('company')
  })
})

describe('capture', () => {
  it('makes a personal rule recallable at once and mirrors it to the personal space', async () => {
    const { service, context } = setup([rule])
    const result = await service.capture(scope, { agent: 'codex', sessionId: 's1', text: '用户：以后写报告必须用三段式', projects: [] })
    expect(result.saved.map(m => m.title)).toEqual(['报告必须用三段式'])
    const recalled = await service.recall(scope)
    expect(recalled.memories[0]).toMatchObject({ title: '报告必须用三段式', kind: '偏好', sourceAgent: 'codex' })
    await vi.waitFor(() => expect(context.import).toHaveBeenCalledTimes(1))
    expect(context.import.mock.calls[0][1]).toMatchObject({ type: '规范', kind: '偏好', requestId: 'mem-m1' })
  })

  it('keeps project content as a pending suggestion, never as a standing rule', async () => {
    const { service, context } = setup([{ scope: 'project', project: '示例咖啡', kind: '产物', title: '双十一方案', body: '方案写完了，主投搜索', action: 'new' }])
    const result = await service.capture(scope, { text: '对话', projects: ['示例咖啡'] })
    expect(result.saved).toEqual([])
    expect(result.suggestions[0]).toMatchObject({ project: '示例咖啡', title: '双十一方案' })
    const recalled = await service.recall(scope)
    expect(recalled.memories).toEqual([])
    expect(recalled.suggestions[0].id).toBe('m1')
    expect(context.import).not.toHaveBeenCalled()
  })

  it('keeps nothing it cannot place, and history as personal only', async () => {
    for (const item of [{ scope: 'project', project: '不存在' }, { scope: 'unassigned', project: '' }]) {
      const unknown = setup([{ ...item, kind: '决策', title: '改日更', body: '下周起改日更', action: 'new' }])
      expect(await unknown.service.capture(scope, { text: 'x', projects: ['示例咖啡'] })).toMatchObject({ saved: [], suggestions: [] })
    }
    const history = setup([rule, { scope: 'project', project: '示例咖啡', kind: '产物', title: '方案', body: '一份旧方案内容', action: 'new' }])
    const result = await history.service.capture(scope, { text: 'x', projects: ['示例咖啡'], mode: 'history' })
    expect(result.saved).toHaveLength(1)
    expect(result.suggestions).toEqual([])
    expect(history.llm.distill.mock.calls[0][0]).toContain('过往多次对话')
  })

  it('stores a personal decision as something recall will actually read', async () => {
    const { service } = setup([{ scope: 'personal', kind: '决策', title: '公开注册不开放', body: '用户要求不要开放公开注册', action: 'new' }])
    await service.capture(scope, { text: 'x', projects: [] })
    expect((await service.recall(scope)).memories[0]).toMatchObject({ title: '公开注册不开放', kind: '边界' })
  })

  it('holds a new personal rule to the bar itself: not a guess, not a near copy, not a rewrite that loses the rule', async () => {
    let next = [rule]
    const { service, pool, llm } = setup(() => next)
    await service.capture(scope, { text: '用户：以后写报告必须用三段式' })
    // The distiller sees the rules already in force with how each starts, not only their titles.
    next = []
    await service.capture(scope, { text: 'x' })
    expect(llm.distill.mock.calls[1][1]).toContain('已有个人规则：\n- 报告必须用三段式｜用户说写报告必须用三段式')
    expect(llm.distill.mock.calls[1][0]).toContain('没有拍板的，不提取个人规则')
    // Not sure enough, and the same rule said again in other words: neither goes in.
    next = [{ ...rule, title: '同事沟通按紧急程度选渠道', body: '用户在想办法，提了个初步想法', confidence: 0.4 },
      { ...rule, title: '报告必须使用三段式', body: '换了说法的同一条' }]
    expect((await service.capture(scope, { text: 'y' })).saved).toEqual([])
    expect(pool.rows.size).toBe(1)
    // A sure, different rule still goes in at once.
    next = [{ ...rule, title: '周报沿用最新一版', body: '用户要求周报沿用最新一版，不另起', confidence: 0.9 }]
    expect((await service.capture(scope, { text: 'z' })).saved.map(m => m.title)).toEqual(['周报沿用最新一版'])
    // A correction that would keep a sliver of the rule leaves it as it was.
    const long = '用户说写报告必须用三段式：背景、做法、结论，每段不超过三句，结论放最前面'
    next = [{ ...rule, body: long, action: 'update', target: '报告必须用三段式' }]
    await service.capture(scope, { text: 'w' })
    next = [{ ...rule, body: '三段式', action: 'update', target: '报告必须用三段式' }]
    await service.capture(scope, { text: 'v' })
    expect([...pool.rows.values()].find(r => r.title === '报告必须用三段式').body).toBe(long)
  })

  it('applies a correction to the existing memory instead of adding a second one', async () => {
    let next = [rule]
    const { service, pool } = setup(() => next)
    await service.capture(scope, { text: 'a' })
    next = [{ ...rule, title: '报告用五段式', body: '其实要五段式', action: 'update', target: '报告必须用三段式' }]
    await service.capture(scope, { text: 'b' })
    expect(pool.rows.size).toBe(1)
    expect((await service.recall(scope)).memories[0].title).toBe('报告用五段式')
  })

  it('forgets on request and deletes the searchable copy', async () => {
    let next = [rule]
    const { service, context } = setup(() => next)
    await service.capture(scope, { text: 'a' })
    next = [{ action: 'forget', target: '报告必须用三段式' }]
    const result = await service.capture(scope, { text: 'b' })
    expect(result.forgotten).toEqual(['报告必须用三段式'])
    expect((await service.recall(scope)).memories).toEqual([])
    await vi.waitFor(() => expect(context.removeNote).toHaveBeenCalledTimes(1))
    expect(context.removeNote).toHaveBeenCalledWith(scope, 'viking://notes/2026-11-05_报告必须用三段式')
    expect(context.import).toHaveBeenCalledTimes(1)
  })

  it('still forgets when the searchable copy cannot be deleted, and reports it', async () => {
    const alerts = { report: vi.fn() }
    const service = createMemoryService({ pool: fakePool(), alerts, log: () => {}, wait: async () => {}, llm: { distill: async () => ({ items: [rule] }) }, context: { import: async () => ({}), listNotes: async () => { throw new Error('ov down') } } })
    await service.capture(scope, { text: 'x' })
    const { memories: [saved] } = await service.list(scope)
    await service.act(scope, saved.id, { action: 'forget' })
    expect((await service.list(scope)).memories).toEqual([])
    await vi.waitFor(() => expect(alerts.report).toHaveBeenCalledWith('memory-mirror', expect.any(String), 'ov down'))
  })

  it('reports a model failure and a failed mirror without losing the memory', async () => {
    const alerts = { report: vi.fn() }
    const pool = fakePool()
    const broken = createMemoryService({ pool, alerts, context: {}, llm: { distill: async () => { throw new Error('boom') } } })
    await expect(broken.capture(scope, { text: 'x' })).rejects.toMatchObject({ statusCode: 503 })
    expect(alerts.report).toHaveBeenCalledWith('memory-llm', expect.any(String), 'boom')
    const service = createMemoryService({ pool, alerts, context: { import: async () => { throw new Error('ov down') } }, llm: { distill: async () => ({ items: [rule] }) }, log: () => {} })
    await service.capture(scope, { text: 'x' })
    expect((await service.recall(scope)).memories).toHaveLength(1)
    await vi.waitFor(() => expect(alerts.report).toHaveBeenCalledWith('memory-mirror', expect.any(String), 'ov down'))
  })

  it('refuses work projects, project credentials and a missing model', async () => {
    const { service } = setup([])
    await expect(service.capture({ project: { id: 'p', client: '示例咖啡' }, principal: { id: 'u' } }, { text: 'x' })).rejects.toMatchObject({ statusCode: 400 })
    await expect(service.recall({ project: { id: 'p', client: '个人空间' } })).rejects.toMatchObject({ statusCode: 403 })
    const none = createMemoryService({ pool: fakePool(), context: {} })
    await expect(none.capture(scope, { text: 'x' })).rejects.toMatchObject({ statusCode: 503 })
  })
})

describe('progressive recall', () => {
  const always = { ...rule, title: '默认用中文', body: '全程中文', tier: 'always' }
  const weekly = { ...rule, title: '周报沿用最新稿', body: '周报要接着本人最新修改稿写', tier: 'scene', triggers: ['周报', 'Weekly'] }
  const mouse = { ...rule, title: '选鼠标看按键力度', body: '右手无名指容易酸', tier: 'scene', triggers: ['鼠标'] }

  it('sends always-on rules in full, opens only the scene rules this prompt touches and lists the rest by title', async () => {
    const { service } = setup([always, weekly, mouse])
    await service.capture(scope, { text: 'x' })
    const recalled = await service.recall(scope, { query: '帮我写这周的周报' })
    expect(recalled.memories.map(m => m.title).sort()).toEqual(['周报沿用最新稿', '默认用中文'].sort())
    expect(recalled.index).toEqual(['选鼠标看按键力度'])
  })

  it('matches triggers regardless of case and keeps every scene rule closed when nothing matches', async () => {
    const { service } = setup([weekly])
    await service.capture(scope, { text: 'x' })
    expect((await service.recall(scope, { query: 'draft my weekly' })).memories).toHaveLength(1)
    expect((await service.recall(scope, { query: '周 报写一下' })).memories).toHaveLength(1)
    const quiet = await service.recall(scope, { query: '修一下登录页' })
    expect(quiet.memories).toEqual([])
    expect(quiet.index).toEqual(['周报沿用最新稿'])
  })

  it('counts a hit only when a scene rule was matched to a task', async () => {
    const { service, pool } = setup([always, weekly])
    await service.capture(scope, { text: 'x' })
    await service.recall(scope, { query: '无关的问题' })
    await service.recall(scope, { query: '周报' })
    const hits = Object.fromEntries([...pool.rows.values()].map(r => [r.title, r.hits]))
    expect(hits).toEqual({ 默认用中文: 0, 周报沿用最新稿: 1 })
  })

  it('asks about a suggestion only in the conversation it came from', async () => {
    const { service, pool } = setup([{ scope: 'project', project: '示例咖啡', kind: '决策', title: '改日更', body: '下周起改日更', action: 'new' }])
    await service.capture(scope, { agent: 'claude', sessionId: 's1', text: 'x', projects: ['示例咖啡'] })
    expect((await service.recall(scope, { query: '无关', sessionId: 's2' })).suggestions).toEqual([])
    expect((await service.recall(scope, { query: '无关' })).suggestions).toEqual([])
    expect((await service.recall(scope, { query: '无关', sessionId: 's1' })).suggestions.map(s => s.title)).toEqual(['改日更'])
    // Left undecided, it is handed to another conversation only once its own has had its chance, and only to a client that asks.
    expect(await service.recall(scope, { query: '无关', sessionId: 's2', backlog: true })).not.toHaveProperty('backlog')
    for (const row of pool.rows.values()) row.updated_at = new Date(-31 * 60_000)
    expect((await service.recall(scope, { query: '无关', sessionId: 's2', backlog: true })).backlog.map(s => s.title)).toEqual(['改日更'])
    expect(await service.recall(scope, { query: '无关', sessionId: 's2' })).not.toHaveProperty('backlog')
    expect(await service.recall(scope, { query: '无关', sessionId: 's1', backlog: true })).not.toHaveProperty('backlog')
  })

  it('gives a client without a query every rule, as before', async () => {
    const { service } = setup([always, weekly])
    await service.capture(scope, { text: 'x' })
    const recalled = await service.recall(scope)
    expect(recalled.memories).toHaveLength(2)
    expect(recalled.index).toBeUndefined()
  })

  it('treats an unclassified rule as always-on until the backfill reaches it', async () => {
    const { service, pool, llm } = setup([rule])
    await service.capture(scope, { text: 'x' })
    pool.rows.get('m1').tier = ''
    expect((await service.recall(scope, { query: '无关' })).memories).toHaveLength(1)
    llm.distill.mockResolvedValueOnce({ items: [{ id: 'm1', tier: 'scene', triggers: ['报告'] }, { id: 'other', tier: 'always' }] })
    expect(await service.backfillTiers()).toBe(1)
    expect(pool.rows.get('m1')).toMatchObject({ tier: 'scene', triggers: '报告' })
    expect((await service.recall(scope, { query: '无关' })).memories).toEqual([])
  })

  it('lets a rule be moved between tiers by hand', async () => {
    const { service, pool } = setup([weekly])
    await service.capture(scope, { text: 'x' })
    await service.act(scope, 'm1', { action: 'update', tier: 'scene', triggers: '报告，日报' })
    expect(pool.rows.get('m1').triggers).toBe('报告,日报')
    await service.act(scope, 'm1', { action: 'update', tier: 'always' })
    expect(pool.rows.get('m1')).toMatchObject({ tier: 'always', triggers: '' })
  })
})

describe('memory actions and stats', () => {
  it('accepts, dismisses, updates and reports quality numbers', async () => {
    const { service, pool } = setup([rule, { scope: 'project', project: '示例咖啡', kind: '决策', title: '改日更', body: '下周起改日更', action: 'new' }])
    await service.capture(scope, { agent: 'claude', text: 'x', projects: ['示例咖啡'] })
    await service.recall(scope, { query: '报告怎么写' })
    await service.act(scope, 'm2', { action: 'accept' })
    await service.act(scope, 'm1', { action: 'update', body: '新的内容' })
    expect(pool.rows.get('m1').body).toBe('新的内容')
    await expect(service.act(scope, 'nope', { action: 'forget' })).rejects.toMatchObject({ statusCode: 404 })
    await expect(service.act(scope, 'm1', { action: 'explode' })).rejects.toMatchObject({ statusCode: 400 })
    expect(await service.stats(scope)).toMatchObject({ statuses: { active: 1, accepted: 1 }, agents: { claude: 2 }, recallHits: 1, acceptRate: 1, forgetRate: 0 })
  })
})

describe('a backlog older than one page', () => {
  // Items beyond the first page must still be accessible by id.
  it('pages through every pending item with a total, and opens any one of them by id however old', async () => {
    const { service, pool } = setup([])
    for (let n = 0; n < 250; n += 1) pool.rows.set(`p${n}`, { id: `p${n}`, space_id: 'space', scope: 'personal', project: '', kind: '偏好', title: `规则${n}`, body: 'x', tier: '', triggers: '', directory: '', status: 'pending', hits: 0, updated_at: new Date(1000 + n) })
    pool.rows.set('a1', { ...pool.rows.get('p0'), id: 'a1', status: 'active' })
    pool.rows.set('mine-not', { ...pool.rows.get('p0'), id: 'mine-not', space_id: 'other' })
    const first = await service.list(scope, { status: 'pending' })
    expect(first).toMatchObject({ total: 250, offset: 0, limit: 200 })
    expect(first.memories).toHaveLength(200)
    expect(first.memories.map(m => m.id)).not.toContain('p0')
    const rest = await service.list(scope, { status: 'pending', limit: '200', offset: '200' })
    expect(rest.memories.map(m => m.id)).toEqual(Array.from({ length: 50 }, (_, n) => `p${49 - n}`))
    expect((await service.list(scope, { status: 'pending', limit: 99999 })).limit).toBe(500)
    expect((await service.list(scope)).total).toBe(251)
    expect(await service.get(scope, 'p0')).toMatchObject({ memory: { id: 'p0', status: 'pending', title: '规则0' } })
    await expect(service.get(scope, 'mine-not')).rejects.toMatchObject({ statusCode: 404 })
    await expect(service.get(scope, 'nope')).rejects.toMatchObject({ statusCode: 404 })
    expect(await service.act(scope, 'p0', { action: 'dismiss' })).toMatchObject({ status: 'dismissed' })
    expect((await service.list(scope, { status: 'pending' })).total).toBe(249)
  })
})

describe('rules in force under a long history', () => {
  // Published excerpts must not displace active rules or pending items.
  it('recalls an old rule and recognises it when said again, however many newer rows there are', async () => {
    const { service, pool } = setup([rule])
    const base = { space_id: 'space', scope: 'personal', project: '', kind: '偏好', body: 'x', tier: 'scene', triggers: '其他', directory: '', share: '', hits: 0, source_agent: 'claude', source_session: '' }
    pool.rows.set('old', { ...base, id: 'old', title: '报告必须用三段式', triggers: '报告', status: 'active', updated_at: new Date(10) })
    for (let n = 0; n < 210; n += 1) pool.rows.set(`r${n}`, { ...base, id: `r${n}`, title: `别的规则${n}`, status: 'active', updated_at: new Date(100 + n) })
    for (let n = 0; n < 250; n += 1) pool.rows.set(`e${n}`, { ...base, id: `e${n}`, scope: 'project', project: '示例咖啡', title: `原话${n}`, status: 'published', form: 'excerpt', updated_at: new Date(1000 + n) })
    expect((await service.recall(scope, { query: '报告怎么写' })).memories.map(m => m.id)).toEqual(['old'])
    await service.capture(scope, { agent: 'claude', text: '用户：写报告必须用三段式' })
    expect([...pool.rows.values()].filter(r => r.title === '报告必须用三段式').map(r => r.id)).toEqual(['old'])
    expect((await service.listForSpace('space')).some(m => m.id === 'old')).toBe(true)
  })
})

describe('normalizeItems', () => {
  it('drops malformed entries and strips path characters from titles', () => {
    expect(normalizeItems({ items: [{ kind: '未知', title: 'x', body: 'y' }, { kind: '偏好', title: '', body: 'y' }, { action: 'forget' }] }, [])).toEqual([])
    expect(normalizeItems({ items: [{ kind: '偏好', scope: 'personal', title: 'a/b', body: 'y' }] }, [])[0].title).toBe('a b')
    expect(normalizeItems(null, [])).toEqual([])
    expect(normalizeItems({ items: [{ kind: '偏好', scope: 'personal', title: 'a', body: 'y', tier: '乱写', triggers: ['甲,乙', '  ', 3] }] }, [])[0]).toMatchObject({ tier: 'scene', triggers: '甲 乙,3' })
    expect(normalizeItems({ items: [{ kind: '偏好', scope: 'personal', title: 'a', body: 'y', tier: 'always', triggers: ['甲'] }] }, [])[0]).toMatchObject({ tier: 'always', triggers: '' })
  })
})

describe('llm', () => {
  it('needs full configuration, retries once and parses fenced JSON', async () => {
    expect(createMemoryLlm({ baseUrl: '', apiKey: 'k', model: 'm' })).toBeNull()
    const fetchFn = vi.fn().mockRejectedValueOnce(new Error('reset')).mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '```json\n{"items":[]}\n```' } }] })))
    const llm = createMemoryLlm({ baseUrl: 'https://x.test/v1/', apiKey: 'k', model: 'm', fetchFn, sleep: async () => {} })
    expect(await llm.distill('s', 'u')).toEqual({ items: [] })
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(fetchFn.mock.calls[0][0]).toBe('https://x.test/v1/chat/completions')
  })

  const ok = body => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(body) } }] }))
  const status = (code, body = '{"error":{}}') => new Response(body, { status: code })
  const sent = call => ({ url: call[0], model: JSON.parse(call[1].body).model, key: call[1].headers.Authorization })
  const GPT = 'https://gw.test/v1/chat/completions', LOCAL = 'https://fallback.example/v1/chat/completions'
  function setup(fetchFn, extra = {}) {
    const clock = { t: 0 }, logged = []
    const fallbacks = llmFallbacks({ baseUrl: 'https://gw.test/v1', apiKey: 'k1', env: { DAZI_LLM_FALLBACK_MODEL: 'deepseek-v4.1-flash', DAZI_LLM_FALLBACK_BASE_URL: 'https://fallback.example/v1' } })
    const llm = createMemoryLlm({ baseUrl: 'https://gw.test/v1', apiKey: 'k1', model: 'gpt-6.2-sol', fallbacks, fetchFn, sleep: async () => {}, now: () => clock.t, log: m => logged.push(m), ...extra })
    return { llm, clock, logged }
  }

  it('goes gpt, deepseek on the same gateway, deepseek on a second gateway, all with the same key; logs no key or content', async () => {
    expect(llmFallbacks({ baseUrl: 'https://gw.test/v1', apiKey: 'k1', env: {} })).toEqual([])
    expect(llmFallbacks({ baseUrl: 'https://gw.test/v1', apiKey: 'k1', env: { DAZI_LLM_FALLBACK_MODEL: 'deepseek-v4.1-flash', DAZI_LLM_FALLBACK_BASE_URL: 'https://fallback.example/v1' } })).toEqual([
      { baseUrl: 'https://gw.test/v1', apiKey: 'k1', model: 'deepseek-v4.1-flash' },
      { baseUrl: 'https://fallback.example/v1', apiKey: 'k1', model: 'deepseek-v4.1-flash' },
    ])
    expect(llmFallbacks({ baseUrl: 'https://gw.test/v1', apiKey: 'k1', env: { DAZI_LLM_FALLBACK_MODEL: 'deepseek-v4.1-flash', DAZI_LLM_FALLBACK_BASE_URL: 'https://fallback.example/v1',  DAZI_LLM_FALLBACK: 'off' } })).toEqual([])
    expect(llmFallbacks({ baseUrl: 'https://fallback.example/v1/', apiKey: 'k1', env: { DAZI_LLM_FALLBACK_MODEL: 'deepseek-v4.1-flash', DAZI_LLM_FALLBACK_BASE_URL: 'https://fallback.example/v1' } })).toHaveLength(1)
    // deepseek has a key of its own when one is set: the gpt key has no deepseek channel.
    expect(llmFallbacks({ baseUrl: 'https://gw.test/v1', apiKey: 'k1', env: { DAZI_LLM_FALLBACK_MODEL: 'deepseek-v4.1-flash', DAZI_LLM_FALLBACK_BASE_URL: 'https://fallback.example/v1',  DAZI_LLM_FALLBACK_API_KEY: ' k2 ' } }).map(r => r.apiKey)).toEqual(['k2', 'k2'])
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(status(429)).mockResolvedValueOnce(status(500, '{"error":{"code":"server_is_overloaded","message":"秘密内容"}}'))
      .mockResolvedValueOnce(status(503, '{"error":{"code":"model_not_found","message":"No available channel"}}'))
      .mockResolvedValueOnce(ok({ items: [1] }))
    const { llm, logged } = setup(fetchFn)
    expect(await llm.distill('s', 'u')).toEqual({ items: [1] })
    // gpt and its one retry; deepseek on the same gateway has no channel, so no retry there.
    expect(fetchFn.mock.calls.map(sent)).toEqual([
      { url: GPT, model: 'gpt-6.2-sol', key: 'Bearer k1' }, { url: GPT, model: 'gpt-6.2-sol', key: 'Bearer k1' },
      { url: GPT, model: 'deepseek-v4.1-flash', key: 'Bearer k1' }, { url: LOCAL, model: 'deepseek-v4.1-flash', key: 'Bearer k1' },
    ])
    expect(logged).toEqual(['[llm] gpt-6.2-sol@gw.test 失败（http-500），换 deepseek-v4.1-flash@gw.test', '[llm] deepseek-v4.1-flash@gw.test 失败（http-503），换 deepseek-v4.1-flash@fallback.example'])
  })

  it('stays on the route that answered for ten minutes from the switch, not renewed by later answers, then tries gpt again', async () => {
    const fetchFn = vi.fn(async (url, init) => JSON.parse(init.body).model === 'gpt-6.2-sol' ? status(429) : ok({ items: [] }))
    const { llm, clock } = setup(fetchFn)
    await llm.distill('s', 'u')
    expect(fetchFn).toHaveBeenCalledTimes(3)
    clock.t = 9 * 60_000; fetchFn.mockClear()
    await llm.distill('s', 'u')
    expect(fetchFn.mock.calls.map(c => sent(c).model)).toEqual(['deepseek-v4.1-flash'])
    clock.t = 10 * 60_000 + 1; fetchFn.mockClear()
    await llm.distill('s', 'u')
    expect(sent(fetchFn.mock.calls[0]).model).toBe('gpt-6.2-sol')
  })

  it('an older call that fails late does not undo a newer choice; a call that fails from the chosen route starts over at gpt', async () => {
    let releaseOld
    const fetchFn = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { releaseOld = () => resolve(status(503)) }))   // old call, gpt, hangs
      .mockResolvedValueOnce(status(429)).mockResolvedValueOnce(status(429))                              // new call: gpt twice
      .mockResolvedValueOnce(ok({ items: ['new'] }))                                                      // deepseek answers
    const { llm, clock } = setup(fetchFn, { retries: 0 })
    const old = llm.distill('s', 'u')
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1))
    expect(await llm.distill('s', 'u', { retries: 1 })).toEqual({ items: ['new'] })
    fetchFn.mockResolvedValue(status(503))
    releaseOld()
    await expect(old).rejects.toThrow('The model service answered 503.')
    fetchFn.mockReset(); fetchFn.mockResolvedValueOnce(ok({ items: ['stuck'] }))
    expect(await llm.distill('s', 'u')).toEqual({ items: ['stuck'] })
    expect(sent(fetchFn.mock.calls[0]).model).toBe('deepseek-v4.1-flash')
    // The chosen route and the one after it fail: the next call goes back to gpt.
    fetchFn.mockReset(); fetchFn.mockResolvedValue(status(503))
    await expect(llm.distill('s', 'u')).rejects.toThrow()
    clock.t = 60_000; fetchFn.mockReset(); fetchFn.mockResolvedValueOnce(ok({}))
    await llm.distill('s', 'u')
    expect(sent(fetchFn.mock.calls[0]).model).toBe('gpt-6.2-sol')
  })

  it('a request that is itself wrong (400) is not retried or sent elsewhere; bad JSON is retried but does not move later calls', async () => {
    const fetchFn = vi.fn().mockResolvedValue(status(400))
    const { llm, logged } = setup(fetchFn)
    await expect(llm.distill('s', 'u')).rejects.toThrow('The model service answered 400.')
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const bad = new Response(JSON.stringify({ choices: [{ message: { content: '{"秘密标记": 不是 JSON}' } }] }))
    fetchFn.mockReset(); fetchFn.mockResolvedValueOnce(bad).mockResolvedValueOnce(bad.clone()).mockResolvedValueOnce(ok({ items: [] })).mockResolvedValueOnce(ok({ n: 2 }))
    expect(await llm.distill('s', 'u')).toEqual({ items: [] })
    expect(logged.join('\n')).not.toContain('秘密标记')
    expect(logged.at(-1)).toContain('bad-json')
    expect(await llm.distill('s', 'u')).toEqual({ n: 2 })
    expect(sent(fetchFn.mock.calls[3]).model).toBe('gpt-6.2-sol')
  })

  it('a caller budget counts from the call, queue included; without attemptMs each request may use what is left', async () => {
    const clock = { t: 0 }
    const fetchFn = vi.fn(async (url, init) => { clock.t += 4000; return status(429) })
    const fallbacks = llmFallbacks({ baseUrl: 'https://gw.test/v1', apiKey: 'k1', env: { DAZI_LLM_FALLBACK_MODEL: 'deepseek-v4.1-flash', DAZI_LLM_FALLBACK_BASE_URL: 'https://fallback.example/v1' } })
    const llm = createMemoryLlm({ baseUrl: 'https://gw.test/v1', apiKey: 'k1', model: 'gpt', fallbacks, fetchFn, sleep: async () => {}, now: () => clock.t, log: () => {}, timeoutMs: 90_000 })
    await expect(llm.distill('s', 'u', { timeoutMs: 7500, retries: 0 })).rejects.toThrow('The model service answered 429.')
    expect(fetchFn).toHaveBeenCalledTimes(2)
    // A background check with 120 seconds is not cut at the default 90.
    clock.t = 0; const seen = []
    fetchFn.mockReset(); fetchFn.mockImplementation(async (url, init) => { seen.push(init.signal); return ok({}) })
    const spy = vi.spyOn(AbortSignal, 'timeout')
    await llm.distill('s', 'u', { timeoutMs: 120_000, retries: 0 })
    expect(spy).toHaveBeenLastCalledWith(120_000)
    await llm.distill('s', 'u', { timeoutMs: 140_000, attemptMs: 60_000 })
    expect(spy).toHaveBeenLastCalledWith(60_000)
    spy.mockRestore()
    // Waiting in the queue uses up the budget: three calls hold the slots past it, the fourth gives up without asking.
    const gates = []
    const queued = createMemoryLlm({ baseUrl: 'https://gw.test/v1', apiKey: 'k1', model: 'gpt', fetchFn: vi.fn(() => new Promise(r => gates.push(() => r(ok({}))))), now: () => clock.t, log: () => {}, maxConcurrent: 1 })
    const holder = queued.distill('s', 'u')
    const late = queued.distill('s', 'u', { timeoutMs: 5000 })
    await vi.waitFor(() => expect(gates).toHaveLength(1))
    clock.t += 6000; gates[0]()
    await holder
    await expect(late).rejects.toThrow('The model request timed out.')
  })

  it('an older call that answers late from a later route does not overwrite a newer choice', async () => {
    let releaseOld
    const calls = []
    const fetchFn = vi.fn(async (url, init) => {
      const { model } = JSON.parse(init.body); calls.push([url, model])
      if (calls.length === 1) return status(429)                                                   // old: gpt
      if (calls.length === 2) return new Promise(r => { releaseOld = () => r(ok({ who: 'old' })) })  // old: deepseek same gateway, slow
      if (model === 'gpt-6.2-sol') return status(429)                                              // new: gpt
      if (url === GPT) return status(503, '{"error":{"code":"model_not_found"}}')                 // new: deepseek same gateway gone
      return ok({ who: 'new' })                                                                    // new: local
    })
    const { llm } = setup(fetchFn, { retries: 0 })
    const old = llm.distill('s', 'u')
    await vi.waitFor(() => expect(releaseOld).toBeTypeOf('function'))
    expect(await llm.distill('s', 'u')).toEqual({ who: 'new' })
    releaseOld()
    expect(await old).toEqual({ who: 'old' })
    calls.length = 0
    fetchFn.mockImplementation(async (url, init) => { calls.push([url, JSON.parse(init.body).model]); return ok({}) })
    await llm.distill('s', 'u')
    expect(calls[0][0]).toBe(LOCAL)
  })

  it('a call waiting for a free place gives up at its deadline while the place is still held', async () => {
    vi.useFakeTimers()
    try {
      let t = 0
      const queued = createMemoryLlm({ baseUrl: 'https://gw.test/v1', apiKey: 'k1', model: 'gpt', fetchFn: vi.fn(() => new Promise(() => {})), now: () => t, log: () => {}, maxConcurrent: 1 })
      queued.distill('s', 'u').catch(() => {})
      const late = queued.distill('s', 'u', { timeoutMs: 3000 })
      const settled = expect(late).rejects.toThrow('The model request timed out.')
      t = 2500; await vi.advanceTimersByTimeAsync(2500)
      await settled
    } finally { vi.useRealTimers() }
  })

  it('a 400 whose text mentions a channel is still the request itself; a body that times out is a timeout, not bad JSON', async () => {
    const fetchFn = vi.fn().mockResolvedValue(status(400, '{"error":{"code":"invalid_request","message":"no available channel for this input"}}'))
    const { llm, logged } = setup(fetchFn, { retries: 0 })
    await expect(llm.distill('s', 'u')).rejects.toThrow('The model service answered 400.')
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const slow = { ok: true, status: 200, text: async () => { throw Object.assign(new Error('aborted'), { name: 'TimeoutError' }) } }
    fetchFn.mockReset(); fetchFn.mockResolvedValueOnce(slow).mockResolvedValueOnce(ok({ items: [] }))
    expect(await llm.distill('s', 'u')).toEqual({ items: [] })
    expect(logged.at(-1)).toContain('（timeout）')
  })

  it('a freed place goes to the one waiting, not to a call that arrives meanwhile', async () => {
    let inFlight = 0, most = 0
    const gates = []
    const fetchFn = vi.fn(() => { inFlight += 1; most = Math.max(most, inFlight); return new Promise(r => gates.push(() => { inFlight -= 1; r(ok({})) })) })
    const llm = createMemoryLlm({ baseUrl: 'https://gw.test/v1', apiKey: 'k1', model: 'gpt', fetchFn, log: () => {}, maxConcurrent: 1 })
    const a = llm.distill('s', 'u'), b = llm.distill('s', 'u')
    await vi.waitFor(() => expect(gates).toHaveLength(1))
    gates[0]()
    const c = llm.distill('s', 'u')
    await vi.waitFor(() => expect(gates).toHaveLength(2))
    gates[1](); await vi.waitFor(() => expect(gates).toHaveLength(3)); gates[2]()
    await Promise.all([a, b, c])
    expect(most).toBe(1)
  })

  it('a 400 does not wait for its body; a 503 whose body times out is a timeout', async () => {
    const never = { ok: false, status: 400, text: () => new Promise(() => {}) }
    const fetchFn = vi.fn().mockResolvedValue(never)
    const { llm } = setup(fetchFn, { retries: 0 })
    await expect(llm.distill('s', 'u')).rejects.toThrow('The model service answered 400.')
    const stalled = { ok: false, status: 503, text: async () => { throw Object.assign(new Error('aborted'), { name: 'TimeoutError' }) } }
    const { llm: other, logged } = setup(vi.fn().mockResolvedValueOnce(stalled).mockResolvedValueOnce(ok({ items: [] })), { retries: 0 })
    expect(await other.distill('s', 'u')).toEqual({ items: [] })
    expect(logged[0]).toContain('（timeout）')
  })
})

describe('weekly tidy of personal rules', () => {
  const owner = { project: { id: 'space', client: '个人空间', name: '我的个人空间' }, principal: { kind: 'user', id: 'u1', name: '小明', role: 'owner', locale: 'zh-CN' } }
  const seed = (pool, list) => list.forEach(([id, title, body], i) => pool.rows.set(id, { id, space_id: 'space', scope: 'personal', project: '', kind: '偏好', title, body,
    tier: 'scene', triggers: '写作', directory: '偏好', share: '', status: 'active', source_agent: 'codex', source_session: 's', hits: 0, created_at: new Date(1000 + i), updated_at: new Date(1000 + i) }))
  function tidySetup(result, { scopeFor = async () => owner } = {}) {
    const pool = fakePool(), clock = { t: Date.UTC(2026, 10, 26) }
    const context = { import: vi.fn(async () => ({ uri: 'viking://x' })), listNotes: vi.fn(async () => []), removeNote: vi.fn(async () => {}) }
    const llm = { distill: vi.fn(async () => typeof result === 'function' ? result() : result) }
    const notify = vi.fn(async () => {}), alerts = { report: vi.fn() }
    const service = createMemoryService({ pool, llm, context, alerts, log: () => {}, now: () => new Date(clock.t), spaceScope: scopeFor, notify })
    seed(pool, [['a', '中文成稿须基于事实', '用户要求中文成稿只用给定事实，不编造'], ['b', '中文定稿只用任务给出的事实', '用户说定稿只用任务里给的事实'],
      ['c', '中文成稿要像靠谱真人同事', '用户要求成稿像靠谱同事写的，不要模型腔'], ['d', '回复先说结论', '用户要求先说结论再给依据'], ['e', '回复先铺垫背景再说结论', '用户说先讲背景再给结论']])
    return { pool, llm, notify, alerts, service, clock, context }
  }
  const merged = { keep: 'a', drop: ['b', 'c'], title: '中文成稿只用给定事实、像真人同事', body: '用户要求中文成稿只用任务给定的事实、不编造，写得像靠谱的真人同事，不要模型腔。适用范围：所有中文成稿。', tier: 'scene', triggers: ['成稿', '文案'] }
  const fight = { ids: ['d', 'e'], question: '一条要先说结论，一条要先铺垫背景' }

  it('merges what says the same thing, puts what says the opposite to the person, and tells them', async () => {
    const { pool, llm, notify, service } = tidySetup({ merges: [merged], conflicts: [fight] })
    expect(await service.tidyTick()).toBe(1)
    expect(llm.distill.mock.calls[0][0]).toContain('不要自己判谁对')
    expect(pool.rows.get('a')).toMatchObject({ title: merged.title, body: merged.body, status: 'active', triggers: '成稿,文案' })
    expect(['b', 'c'].map(x => pool.rows.get(x).status)).toEqual(['forgotten', 'forgotten'])
    // The two that say the opposite are left as they are, for the person to decide.
    expect(['d', 'e'].map(x => pool.rows.get(x).status)).toEqual(['active', 'active'])
    expect(notify).toHaveBeenCalledTimes(2)
    // What was merged is a system event, put into words for whoever reads it (here in Chinese).
    expect(notify.mock.calls[0]).toEqual(['u1', { type: 'memory.event.tidyMerged', params: expect.any(Object) }, 'memory-tidy:space:2026-11-26', { info: true }])
    expect(renderEvent('zh-CN', notify.mock.calls[0][1])).toContain('3 条合并成了 1 条（「中文成稿只用给定事实、像真人同事」）')
    expect(renderEvent('en', notify.mock.calls[0][1])).toContain('merged 3 rules that said the same thing into 1 (“中文成稿只用给定事实、像真人同事”)')
    expect(notify.mock.calls[1][1]).toContain('「回复先说结论」 和 「回复先铺垫背景再说结论」：一条要先说结论，一条要先铺垫背景')
    expect(notify.mock.calls[1]).toHaveLength(3)
    expect(pool.tidied.get('space')).toMatchObject({ merged: 1, conflicts: 1 })
    // Not again within the week.
    expect(await service.tidyTick()).toBe(0)
    expect(llm.distill).toHaveBeenCalledTimes(1)
  })

  it('applies nothing that does not hold up', async () => {
    const bad = [
      { ...merged, drop: ['zz'] },
      { ...merged, keep: 'a', drop: ['a'] },
      { ...merged, body: '只用事实' },
      { ...merged, title: '一'.repeat(31) },
      { ...merged, drop: [] },
    ]
    for (const merge of bad) {
      const { pool, notify, service } = tidySetup({ merges: [merge], conflicts: [] })
      await service.tidy('space')
      expect([...pool.rows.values()].every(r => r.status === 'active'), JSON.stringify(merge)).toBe(true)
      expect(pool.rows.get('a').title).toBe('中文成稿须基于事实')
      expect(notify).not.toHaveBeenCalled()
    }
    // One rule is in one group at most: the second group reusing it is left out.
    const { pool, service } = tidySetup({ merges: [merged, { ...merged, keep: 'b', drop: ['d'] }], conflicts: [] })
    await service.tidy('space')
    expect(pool.rows.get('d').status).toBe('active')
  })

  it('counts a run only when it went through, and leaves a space with no owner or too few rules alone', async () => {
    const failing = tidySetup(() => { throw new Error('model down') })
    expect(await failing.service.tidyTick()).toBe(0)
    expect(failing.pool.tidied.size).toBe(0)
    // The alert's title is a key, said in the alert channel's language (alerts.mjs).
    expect(failing.alerts.report).toHaveBeenCalledWith('memory-tidy', 'memory.alert.tidy', 'model down')
    expect(t('zh-CN', 'memory.alert.tidy')).toBe('个人规则整理失败')
    const garbled = tidySetup({ merges: 'x' })
    expect(await garbled.service.tidy('space')).toBe(false)
    expect(garbled.pool.tidied.size).toBe(0)
    const orphan = tidySetup({ merges: [merged], conflicts: [] }, { scopeFor: async () => null })
    expect(await orphan.service.tidy('space')).toBe(false)
    expect(orphan.llm.distill).not.toHaveBeenCalled()
    const few = tidySetup({ merges: [], conflicts: [] })
    for (const x of ['b', 'c']) few.pool.rows.get(x).status = 'forgotten'
    expect(await few.service.tidy('space')).toBe(false)
    // A week on, a tidied person is due again.
    const again = tidySetup({ merges: [], conflicts: [] })
    expect(await again.service.tidyTick()).toBe(1)
    again.clock.t += 7 * 24 * 3_600_000 + 1
    expect(await again.service.tidyTick()).toBe(1)
    expect(again.notify).not.toHaveBeenCalled()
  })

  it('tidies an English reader\'s rules in English: the model is told in English, the contradictions are put in English', async () => {
    const english = { ...owner, principal: { ...owner.principal, locale: 'en' } }
    const { llm, notify, service } = tidySetup({ merges: [{ ...merged, title: 'Write only from the facts given, like a real colleague' }], conflicts: [fight] }, { scopeFor: async () => english })
    expect(await service.tidyTick()).toBe(1)
    expect(llm.distill.mock.calls[0][0]).toBe(t('en', 'memory.prompt.tidy'))
    // An English title may be longer than a Chinese one: 60 characters.
    expect(renderEvent('en', notify.mock.calls[0][1])).toContain('(“Write only from the facts given, like a real colleague”)')
    expect(notify.mock.calls[1][1]).toBe('Dazi found 1 set of your personal rules that say opposite things:\n- “回复先说结论” and “回复先铺垫背景再说结论”: 一条要先说结论，一条要先铺垫背景\nTell your Agent which to keep and how to change it; it will use memory update / memory forget.')
  })
})

describe('the owner\'s language', () => {
  const english = { ...scope, principal: { ...scope.principal, locale: 'en' } }
  it('tells the model in English for someone who reads English, with the same JSON and the same kind values', async () => {
    const { service, llm, context } = setup([{ ...rule, title: 'Reports use three parts', body: 'The user said reports use three parts' }])
    await service.capture(english, { text: 'User: from now on reports use three parts', projects: [] })
    const [prompt, input] = llm.distill.mock.calls[0]
    expect(prompt).toBe(t('en', 'memory.prompt.distill'))
    expect(prompt).toContain('(kind=偏好)')
    expect(input).toContain('Writable projects: []\nDepartment spaces: []\nExisting entry titles: []\nExisting personal rules:\n(none)\n\nConversation:\n')
    await vi.waitFor(() => expect(context.import).toHaveBeenCalledTimes(1))
    // The searchable copy says its number in the owner's language.
    expect(context.import.mock.calls[0][1].content).toBe('# Reports use three parts\n\nThe user said reports use three parts\n\nID: m1')
    await service.capture(english, { text: 'x', mode: 'history' })
    expect(llm.distill.mock.calls[1][0]).toBe(`${t('en', 'memory.prompt.distill')}\n\n${t('en', 'memory.prompt.history')}`)
  })

  it('goes by what someone wrote when Dazi has not seen their language yet', async () => {
    const unknown = { ...scope, principal: { id: 'u1', name: '小明' } }
    const chinese = setup([])
    await chinese.service.capture(unknown, { text: '用户：以后写报告必须用三段式' })
    expect(chinese.llm.distill.mock.calls[0][0]).toBe(t('zh-CN', 'memory.prompt.distill'))
    const english = setup([])
    await english.service.capture(unknown, { text: 'User: reports use three parts' })
    expect(english.llm.distill.mock.calls[0][0]).toBe(t('en', 'memory.prompt.distill'))
    // The language a person's last visit came to comes first.
    const seen = setup([])
    await seen.service.capture({ ...scope, principal: { id: 'u1', name: '小明', seenLocale: 'en' } }, { text: '用户：以后写报告必须用三段式' })
    expect(seen.llm.distill.mock.calls[0][0]).toBe(t('en', 'memory.prompt.distill'))
  })

  it('refuses with stable codes, in the words of whoever reads them', async () => {
    const { service } = setup([])
    const refused = await service.capture({ project: { id: 'p', client: '示例咖啡' }, principal: { id: 'u' } }, { text: 'x' }).catch(e => e)
    expect(refused).toMatchObject({ statusCode: 400, code: 'MEMORY_PERSONAL_SPACE_ONLY' })
    expect(errorMessage(refused, 'zh-CN')).toBe('个人记忆只能写在个人空间里')
    expect(errorMessage(refused, 'en')).toBe('Personal memories can only be kept in a personal space.')
    const missing = await service.act(scope, 'nope', { action: 'forget' }).catch(e => e)
    expect(missing).toMatchObject({ statusCode: 404, code: 'MEMORY_NOT_FOUND' })
    expect(await service.act(scope, 'nope', { action: 'explode' }).catch(e => e)).toMatchObject({ statusCode: 404 })
  })
})
