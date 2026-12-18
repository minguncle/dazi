// @vitest-environment node
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import express from 'express'
import { it, expect } from 'vitest'
import { createGroups, createMemoryGroupStore, registerGroupRoutes } from '../server/groups.mjs'

const [owner, member, viewer, outsider] = ['甲', '乙', '丙', '外人'].map(id => ({ id, name: id, kind: 'user' }))
const project = { id: 'p', name: '测试项目' }
const roles = new Map([[owner.id, 'owner'], [viewer.id, 'viewer']])

function fixture() {
  const store = createMemoryGroupStore()
  const groups = createGroups({
    store,
    identity: { getUser: async id => [owner, member, viewer, outsider].find(p => p.id === id) },
    accessible: async p => roles.has(p.id) ? [{ project, role: roles.get(p.id) }] : [],
    projectMembers: async () => [owner, viewer].map(p => ({ ...p, role: roles.get(p.id) })),
    fileMeta: async fileId => ({ fileId, fileName: fileId === 'image' ? '上线截图.png' : '上线清单.PDF',
      mime: fileId === 'image' ? 'image/png' : 'application/pdf',
      ...(fileId === 'doc' ? { fileSize: 64 * 1024 * 1024 } : {}) }),
  })
  const say = (who, gid, body, fields = {}) =>
    groups.send(who, gid, { body, requestId: randomUUID(), ...fields }, 'human').then(r => r.message)
  const topic = async (name = '协作群') => (await groups.create(owner, { name, memberIds: [member.id] })).group.id
  return { groups, store, say, topic }
}

it('群偏好沿用免打扰接口，个人会话置顶不写群成员记录', async () => {
  const { groups, store, say, topic } = fixture()
  const a = await topic('甲群')
  const b = await topic('乙群')
  await store.transaction(b, null, d => { d.group.created_at = new Date(0) })
  await say(owner, a, '最新活动')
  const stamp = await groups.stamp(owner)
  await groups.update(owner, b, 'prefs', { muted: true })
  expect(await groups.stamp(owner)).not.toBe(stamp)
  expect((await groups.list(owner)).groups.map(g => g.id)).toEqual([a, b])
  expect((await groups.detail(owner, b, { peek: true })).group.muted).toBe(true)
  expect((await groups.detail(member, b, { peek: true })).group.muted).toBe(false)
  await groups.update(owner, b, 'prefs', { muted: false })
  expect((await groups.detail(owner, b, { peek: true })).group.muted).toBe(false)
  for (const input of [{}, { pinned: true }, { pinned: 1 }, { muted: null, pinned: true }]) {
    await expect(groups.update(owner, b, 'prefs', input)).rejects.toMatchObject({ statusCode: 400 })
  }
  const pg = (await groups.create(owner, { name: '项目群', projectId: project.id, memberIds: [viewer.id] })).group.id
  await store.transaction(pg, null, d => { expect(d.members.some(m => m.user_id === viewer.id)).toBe(false) })
  await groups.update(viewer, pg, 'prefs', { muted: true })
  expect((await groups.detail(viewer, pg, { peek: true })).group).toMatchObject({ muted: true, myRole: 'viewer' })
  expect((await groups.detail(owner, pg, { peek: true })).group.muted).toBe(false)
})

it('群内四类搜索保留原消息序号和任务状态，资料计数与分页一致', async () => {
  const { groups, store, say, topic } = fixture()
  const gid = await topic()
  await groups.remember(owner.id, 'doc')
  await groups.remember(member.id, 'image')
  const task = await say(owner, gid, '上线任务', { kind: 'task', assignees: [member.id] })
  await groups.mutate(member, gid, task.id, 'state', { state: 'working', requestId: randomUUID(),
    attachments: [{ fileId: 'image' }], note: '任务回报' }, 'human')
  expect((await groups.searchSidebar(owner, gid, { kind: 'file' })).items).toEqual([
    expect.objectContaining({ messageId: task.id, seq: task.seq, fileId: 'image', from: member.name }),
  ])
  expect((await groups.detail(owner, gid, { peek: true })).group.filesCount).toBe(1)
  await groups.mutate(member, gid, task.id, 'state', { state: 'done', requestId: randomUUID() }, 'human')
  const cancelled = await say(owner, gid, '上线演习', { kind: 'task', assignees: [member.id] })
  await groups.mutate(owner, gid, cancelled.id, 'settle', { outcome: 'cancelled', requestId: randomUUID() }, 'human')
  const named = await say(owner, gid, '上线 50%_OK [入口](https://example.test/Release)。', { mentions: [member.id], attachments: [{ fileId: 'doc' }] })
  const plain = await say(owner, gid, '上线 50xxOK')
  const gone = await say(owner, gid, '上线 撤回 https://example.test/private', { mentions: [member.id] })
  await groups.mutate(owner, gid, gone.id, 'recall')
  const presence = await say(owner, gid, '上线 下线记录 https://example.test/offline')
  await store.transaction(gid, null, async d => {
    d.messages.find(m => m.id === presence.id).marks_json.goalWhat = 'offline'
    d.notices.push({ kind: 'mention', user_id: member.id, message_id: plain.id, read_at: new Date() })
  })
  const search = q => groups.searchSidebar(member, gid, q)

  for (const q of ['50%_ok', '%', '_']) {
    const res = await search({ kind: 'msg', q })
    expect(res).toEqual({ items: [expect.objectContaining({ id: named.id, seq: named.seq, from: owner.name })], more: false })
  }
  await say(owner, gid, '广播', { mentions: ['all'] })
  const directBroadcast = await say(owner, gid, '广播并点名', { mentions: ['all', member.id] })
  expect((await search({ kind: 'mine' })).items.map(m => m.id)).toEqual([directBroadcast.id, plain.id, named.id])
  const tasks = await search({ kind: 'task', q: '上线' })
  expect(tasks.items.map(m => [m.id, m.task.open, m.task.done, m.task.cancelled]))
    .toEqual([[cancelled.id, 0, 0, 1], [task.id, 0, 1, 0]])
  const files = await search({ kind: 'file', limit: 1 })
  expect(files.items).toEqual([
    expect.objectContaining({ type: 'file', title: '上线清单.PDF', fileId: 'doc', messageId: named.id }),
    expect.objectContaining({ type: 'link', url: 'https://example.test/Release', seq: named.seq }),
  ])
  expect(files.more).toBe(true)
  const older = await search({ kind: 'file', before: named.seq, limit: 1 })
  expect(older).toEqual({ items: [expect.objectContaining({ type: 'image', fileId: 'image', from: member.name })], more: false })
  expect((await search({ kind: 'file', q: 'rELEase' })).items.map(x => x.type)).toEqual(['link'])
  const all = await search({ kind: 'all', q: '上线' })
  expect(all.msg).toMatchObject({ items: [expect.anything(), expect.anything(), expect.anything()], total: 4 })
  expect([all.task.total, all.file.total, all.mine.total]).toEqual([2, 2, 2])
  expect((await search({ kind: 'msg', q: '撤回' })).items).toEqual([])
  await expect(search({ kind: 'all', q: '' })).rejects.toMatchObject({ statusCode: 400 })
  await expect(search({ kind: 'msg', q: '文'.repeat(101) })).rejects.toMatchObject({ statusCode: 400 })
  await expect(groups.searchSidebar(outsider, gid, { kind: 'file' })).rejects.toMatchObject({ statusCode: 404 })
  const detail = await groups.detail(member, gid, { peek: true })
  expect(detail.group.filesCount).toBe(3)
  expect((await groups.list(member, { all: true })).groups.find(g => g.id === gid).filesCount).toBe(3)
})

it('HTTP 省略 kind 沿用旧搜索，显式选择新搜索，双向翻页不改变未读', async () => {
  const { groups, say, topic } = fixture()
  const gid = await topic()
  const seqs = []
  const sent = []
  for (let i = 1; i <= 7; i++) {
    const m = await say(owner, gid, '行 ' + i)
    sent.push(m)
    seqs.push(m.seq)
  }
  const app = express()
  app.use(express.json())
  registerGroupRoutes(app, '/api', groups, async () => member, 'human')
  const srv = app.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  const url = `http://127.0.0.1:${srv.address().port}/api/groups/${gid}`
  try {
    const pref = await fetch(url + '/prefs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"muted":true}' })
    expect(pref.status).toBe(200)
    const mutedGroup = (await pref.json()).group
    expect(mutedGroup.muted).toBe(true)
    expect(mutedGroup).not.toHaveProperty('pinned')
    const query = async qs => fetch(url + '/search' + qs).then(r => r.json())
    const q = '?q=' + encodeURIComponent('行')
    const legacy = await query(q)
    expect(legacy).toEqual({
      items: sent.slice().reverse().map((m, i) => ({
        id: m.id, groupId: gid, seq: m.seq, from: { id: owner.id, name: owner.name },
        kind: 'message', lane: 'main', body: '行 ' + (7 - i), sentAt: new Date(m.sentAt).toISOString(),
        attachments: [], matchedAttachments: [],
      })),
      hasMore: false, nextBeforeSeq: null,
    })
    expect(await query(q + '&type=all')).toEqual(legacy)
    expect(await query('')).toEqual({ items: [], hasMore: false, nextBeforeSeq: null })
    expect((await query(q + '&kind=all')).msg).toMatchObject({ total: 7 })
    const detail = qs => fetch(url + qs).then(r => r.json())
    const sequences = res => res.messages.map(m => m.seq)
    const around = await detail(`?around=${seqs[3]}&limit=3`)
    expect(sequences(around)).toEqual(seqs.slice(2, 5))
    expect(around).toMatchObject({ hasMore: true, hasNewer: true, group: { unread: 7 } })
    const older = await detail(`?before=${seqs[2]}&limit=2`)
    expect(sequences(older)).toEqual(seqs.slice(0, 2))
    expect(older.hasMore).toBe(false)
    const after = await detail(`?after=${seqs[4]}&limit=1`)
    expect(sequences(after)).toEqual(seqs.slice(5, 6))
    expect(after).toMatchObject({ hasMore: true, hasNewer: true, group: { unread: 7 } })
    const latest = await detail(`?after=${seqs[5]}&limit=3`)
    expect(sequences(latest)).toEqual(seqs.slice(6))
    expect(latest).toMatchObject({ hasNewer: false, group: { unread: 7 } })
  } finally {
    srv.close()
  }
})

it('资料链接识别 Markdown、中文、空格、全角标点和成对括号', async () => {
  const { groups, say, topic } = fixture()
  const gid = await topic()
  await say(owner, gid, '[方案](https://x/y)了解详情 https://x/z 中文 https://x/s 后续 https://x/p：标点 https://x/b)尾巴 https://x/(ok))尾巴')
  const result = await groups.searchSidebar(member, gid, { kind: 'file' })
  expect(result.items.map(item => item.url)).toEqual([
    'https://x/y', 'https://x/z', 'https://x/s', 'https://x/p', 'https://x/b', 'https://x/(ok)',
  ])
  expect((await groups.detail(member, gid, { peek: true })).group.filesCount).toBe(6)
})

it('群资料返回附件记录的文件大小，旧附件没有大小时省略字段', async () => {
  const { groups, say, topic } = fixture()
  const gid = await topic()
  await groups.remember(owner.id, 'doc')
  await groups.remember(owner.id, 'image')
  await say(owner, gid, '资料', { attachments: [{ fileId: 'doc' }, { fileId: 'image' }] })
  const { items } = await groups.searchSidebar(member, gid, { kind: 'file' })
  expect(items.find(item => item.fileId === 'doc')).toHaveProperty('fileSize', 64 * 1024 * 1024)
  expect(items.find(item => item.fileId === 'image')).not.toHaveProperty('fileSize')
})

it('裸链接保留中文路径、查询参数和无分隔的中文', async () => {
  const { groups, say, topic } = fixture()
  const gid = await topic()
  const url = 'https://docs.example.com/方案.pdf'
  const query = 'https://docs.example.com/查看（方案）?q=中文'
  await say(owner, gid, `查看${url}。说明 ${query}）https://x/z中文、后续 https://x/结束！`)
  const result = await groups.searchSidebar(member, gid, { kind: 'file' })
  expect(result.items.map(item => item.url)).toEqual([url, query, 'https://x/z中文', 'https://x/结束'])
  const all = await groups.searchSidebar(member, gid, { kind: 'all', q: '方案' })
  expect(all.file.items.map(item => item.url)).toEqual([url, query])
  expect(all.file.total).toBe(2)
})

it('中文引号包着的网址不把引号和后文拼进去', async () => {
  const { groups, say, topic } = fixture()
  const gid = await topic()
  await say(owner, gid, '请打开“https://docs.example.com/方案.pdf”查看。还有「https://x/y」和‘https://x/z’')
  const result = await groups.searchSidebar(member, gid, { kind: 'file' })
  expect(result.items.map(item => item.url)).toEqual(['https://docs.example.com/方案.pdf', 'https://x/y', 'https://x/z'])
})

it('侧栏 @我 收录本人点名与个人提醒，跳过只点 AI 席位的消息', async () => {
  const { groups, say, topic } = fixture()
  const gid = await topic()
  const mentionAgents = [{ id: member.id, agent: 'codex' }]
  const side = await groups.send(owner, gid, {
    body: '检查 AI 席位', fromAgent: 'claude', mentionAgents, requestId: randomUUID(),
  }, 'agent')
  await say(owner, gid, '检查主窗口 AI 席位', { mentionAgents })
  await say(owner, gid, '检查广播和 AI 席位', { mentions: ['all'], mentionAgents })
  const search = () => groups.searchSidebar(member, gid, { kind: 'mine' })
  expect((await search()).items).toEqual([])
  const person = await say(owner, gid, '检查本人点名', { mentions: [member.id], mentionAgents })
  const all = await groups.searchSidebar(member, gid, { kind: 'all', q: '检查' })
  expect(all.mine.items.map(m => m.id)).toEqual([person.id])
  expect(all.mine.total).toBe(1)
  await groups.handoff(member, gid, side.message.id, { agent: 'claude' })
  expect((await search()).items.map(m => m.id)).toEqual([person.id, side.message.id])
})

it('详情读取资料计数时群事务已释放，发消息可继续', async () => {
  const { groups, store, say, topic } = fixture()
  const gid = await topic()
  await say(owner, gid, 'https://x/old')
  const count = store.resourceCounts
  let onCount, resumeCount
  const started = new Promise(resolve => { onCount = resolve })
  const paused = new Promise(resolve => { resumeCount = resolve })
  store.resourceCounts = async ids => {
    onCount()
    await paused
    return count(ids)
  }
  const detail = groups.detail(member, gid, { peek: true })
  await Promise.race([started, detail])
  try {
    await say(owner, gid, 'https://x/new')
  } finally {
    resumeCount()
  }
  expect((await detail).group.filesCount).toBe(2)
  expect((await groups.list(member)).groups[0].filesCount).toBe(2)
})
