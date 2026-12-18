// @vitest-environment node
import { describe, it, expect } from 'vitest'
import express from 'express'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createMemoryGroupStore, createGroups, registerGroupRoutes } from '../server/groups.mjs'

const who = id => ({ kind: 'user', id, name: id })
const [a, b, c, outsider] = ['甲', '乙', '丙', '外人'].map(who)

function makeFixture() {
  const files = new Map([
    ['f-apk', { fileId: 'f-apk', fileName: 'dazi-android-1.0.2.apk', fileSize: 18_432_000, mime: 'application/vnd.android.package-archive' }],
    ['f-zip', { fileId: 'f-zip', fileName: 'release-bundle.zip', fileSize: 4_200_000, mime: 'application/zip' }],
    ['f-pdf', { fileId: 'f-pdf', fileName: '需求规格.pdf', fileSize: 320_000, mime: 'application/pdf' }],
    ['f-png', { fileId: 'f-png', fileName: 'ui-preview.png', fileSize: 120_000, mime: 'image/png' }],
    ['f-jpg', { fileId: 'f-jpg', fileName: 'bug-shot.jpg', fileSize: 88_000, mime: 'image/jpeg' }],
  ])
  const store = createMemoryGroupStore()
  store.remember(a.id, 'f-pdf')
  store.remember(a.id, 'f-zip')
  store.remember(a.id, 'f-jpg')
  store.remember(b.id, 'f-apk')
  store.remember(c.id, 'f-png')
  const identity = { getUser: async id => [a, b, c, outsider].find(p => p.id === id) }
  const groups = createGroups({
    store,
    identity,
    accessible: async () => [],
    projectMembers: async () => [],
    cards: async people => new Map(people.map(p => [p.id, { name: `${p.name}的 Agent`, avatar: '', bio: '', clients: [] }])),
    fileMeta: async fileId => files.get(fileId) || { fileId, fileName: `${fileId}.bin`, fileSize: 1024 },
    openFile: async () => ({}),
    readEntry: async () => ({}),
    share: async () => ({}),
  })
  return { groups, files }
}

const say = (extra = {}) => ({ body: '测试消息', requestId: randomUUID(), ...extra })

describe('群已了结历史任务分页与完整来回', () => {
  it('支持按群分页拉取已了结历史任务并回看跨页完整来回与附件', async () => {
    const { groups } = makeFixture()
    const { group } = await groups.create(a, { name: '研发群', memberIds: [b.id, c.id] })
    const gid = group.id

    // 创建 3 个历史任务，其中前 2 个结项，第 3 个保持进行中
    const t1 = (await groups.send(a, gid, say({
      kind: 'task', body: '任务一：打包安卓测试版', assignees: [b.id],
      attachments: [{ fileId: 'f-pdf' }],
    }))).message
    const t1Reply1 = (await groups.send(b, gid, say({
      body: '已出包，附件是 apk', replyToId: t1.id,
      attachments: [{ fileId: 'f-apk' }],
    }), 'agent')).message
    const t1SubTask = (await groups.send(c, gid, say({
      kind: 'task', body: '子任务：核对安装包签名', assignees: [b.id], replyToId: t1.id,
    }))).message
    const t1Reply2 = (await groups.send(a, gid, say({ body: '收到，已验过', replyToId: t1Reply1.id }))).message
    await groups.mutate(b, gid, t1.id, 'state', { state: 'done', note: '交付完成', requestId: randomUUID() }, 'human')

    const t2 = (await groups.send(a, gid, say({
      kind: 'task', body: '任务二：核对深色样式', assignees: [c.id],
    }))).message
    await groups.mutate(a, gid, t2.id, 'settle', { outcome: 'done', requestId: randomUUID() }, 'human')

    const t3 = (await groups.send(a, gid, say({
      kind: 'task', body: '任务三：进行中的任务', assignees: [b.id],
    }))).message

    // 插入 55 条普通聊天把 t1、t2 顶出首屏 50 条
    for (let i = 0; i < 55; i++) {
      await groups.send(b, gid, say({ body: `日常沟通 ${i}` }))
    }

    // 分页拉取已了结历史任务（limit=1）
    const p1 = await groups.historyTasks(a, gid, { status: 'settled', limit: 1 })
    expect(p1.tasks).toHaveLength(1)
    expect(p1.tasks[0].id).toBe(t2.id)
    expect(p1.tasks[0].settled).toBe(true)
    expect(p1.hasMore).toBe(true)
    expect(p1.nextBeforeSeq).toBe(t2.seq)

    const p2 = await groups.historyTasks(a, gid, { status: 'settled', limit: 1, beforeSeq: p1.nextBeforeSeq })
    expect(p2.tasks).toHaveLength(1)
    expect(p2.tasks[0].id).toBe(t1.id)
    expect(p2.tasks[0].replyCount).toBeGreaterThanOrEqual(2)
    expect(p2.hasMore).toBe(false)

    // status=all 应包含进行中的 t3 与回复追加的子任务 t1SubTask
    const all = await groups.historyTasks(a, gid, { status: 'all', limit: 10 })
    expect(all.tasks.map(x => x.id)).toEqual([t3.id, t2.id, t1SubTask.id, t1.id])

    // 拉取跨页历史任务 t1 的完整来回与附件（含回复追加的子任务）
    const thread = await groups.taskThread(a, gid, t1.id)
    expect(thread.root.id).toBe(t1.id)
    expect(thread.messages.map(m => m.id)).toContain(t1.id)
    expect(thread.messages.map(m => m.id)).toContain(t1Reply1.id)
    expect(thread.messages.map(m => m.id)).toContain(t1SubTask.id)
    expect(thread.messages.map(m => m.id)).toContain(t1Reply2.id)
    expect(thread.messages.some(m => m.attachments?.some(att => att.fileName === 'dazi-android-1.0.2.apk'))).toBe(true)

    // taskThread 支持 beforeSeq / limit 游标分页（首页含 root + 最近 limit 条回复，翻页取更早回复）
    const thPage1 = await groups.taskThread(a, gid, t1.id, { limit: 2 })
    expect(thPage1.messages).toHaveLength(3)
    expect(thPage1.messages[0].id).toBe(t1.id)
    expect(thPage1.hasMore).toBe(true)
    expect(thPage1.nextBeforeSeq).toBe(thPage1.messages[1].seq)
    const thPage2 = await groups.taskThread(a, gid, t1.id, { limit: 10, beforeSeq: thPage1.nextBeforeSeq })
    expect(thPage2.messages.some(m => m.id === t1Reply1.id)).toBe(true)
    expect(thPage2.hasMore).toBe(false)

    // 非群成员拒绝访问
    await expect(groups.historyTasks(outsider, gid, {})).rejects.toMatchObject({ statusCode: 404 })
    await expect(groups.taskThread(outsider, gid, t1.id)).rejects.toMatchObject({ statusCode: 404 })
  })
})

describe('群内分类搜索与空搜索文件/图片列表', () => {
  it('支持全部/文本/文件/图片切换、空搜直出文件与图片、撤回过滤与权限校验', async () => {
    const { groups } = makeFixture()
    const { group } = await groups.create(a, { name: '移动端群', memberIds: [b.id, c.id] })
    const gid = group.id

    const mApk = (await groups.send(b, gid, say({
      body: '发一下最新安卓包',
      attachments: [{ fileId: 'f-apk' }],
    }))).message
    const mImg = (await groups.send(c, gid, say({
      body: '界面预览截图',
      attachments: [{ fileId: 'f-png' }],
    }))).message
    const mMix = (await groups.send(a, gid, say({
      body: '文档和报错图一起放这',
      attachments: [{ fileId: 'f-zip' }, { fileId: 'f-jpg' }],
    }))).message
    const mText = (await groups.send(b, gid, say({ body: '明天下午三点同步发版节奏' }))).message
    const mRecalled = (await groups.send(a, gid, say({
      body: '撤回的安卓包记录',
      attachments: [{ fileId: 'f-pdf' }],
    }))).message
    await groups.mutate(a, gid, mRecalled.id, 'recall', {}, 'human')

    // 1. 空搜索词：all/text 返回空；file 直接列出所有非图片文件；image 直接列出所有图片
    expect((await groups.searchInGroup(a, gid, { type: 'all', q: '' })).items).toEqual([])
    expect((await groups.searchInGroup(a, gid, { type: 'text', q: '' })).items).toEqual([])

    const allFiles = await groups.searchInGroup(a, gid, { type: 'file', q: '' })
    expect(allFiles.items.map(x => x.id)).toEqual([mMix.id, mApk.id])
    expect(allFiles.items[0].matchedAttachments.map(x => x.fileName)).toEqual(['release-bundle.zip'])
    expect(allFiles.items[1].matchedAttachments.map(x => x.fileName)).toEqual(['dazi-android-1.0.2.apk'])

    const allImages = await groups.searchInGroup(a, gid, { type: 'image', q: '' })
    expect(allImages.items.map(x => x.id)).toEqual([mMix.id, mImg.id])
    expect(allImages.items[0].matchedAttachments.map(x => x.fileName)).toEqual(['bug-shot.jpg'])

    // 2. 关键词按文件名搜索 apk（大小写不敏感、已撤回的不命中）
    const apkHit = await groups.searchInGroup(a, gid, { type: 'file', q: 'APK' })
    expect(apkHit.items.map(x => x.id)).toEqual([mApk.id])

    // 仅文件名命中时，attachments 与 matchedAttachments 都只返回命中的附件，不混入同条消息的无关附件
    const zipOnlyHit = await groups.searchInGroup(a, gid, { type: 'all', q: 'release-bundle' })
    expect(zipOnlyHit.items.map(x => x.id)).toEqual([mMix.id])
    expect(zipOnlyHit.items[0].matchedAttachments.map(x => x.fileName)).toEqual(['release-bundle.zip'])
    expect(zipOnlyHit.items[0].attachments.map(x => x.fileName)).toEqual(['release-bundle.zip'])
    expect('sharedWith' in zipOnlyHit.items[0].matchedAttachments[0]).toBe(false)
    expect(zipOnlyHit.items[0].attachments.every(att => !('sharedWith' in att))).toBe(true)

    // 按 Unicode 码点计数：51 个「𠮷」允许通过，101 个普通字符或「𠮷」明确报错 400
    await expect(groups.searchInGroup(a, gid, { type: 'all', q: '𠮷'.repeat(51) })).resolves.toMatchObject({ items: [] })
    await expect(groups.searchInGroup(a, gid, { type: 'all', q: 'a'.repeat(101) })).rejects.toMatchObject({ statusCode: 400 })
    await expect(groups.searchInGroup(a, gid, { type: 'all', q: '𠮷'.repeat(101) })).rejects.toMatchObject({ statusCode: 400 })

    // 3. 文本搜索 & 发送人搜索
    const textHit = await groups.searchInGroup(a, gid, { type: 'text', q: '发版节奏' })
    expect(textHit.items.map(x => x.id)).toEqual([mText.id])

    const senderHit = await groups.searchInGroup(a, gid, { type: 'all', q: '丙' })
    expect(senderHit.items.map(x => x.id)).toEqual([mImg.id])

    // 4. 分页测试
    const page1 = await groups.searchInGroup(a, gid, { type: 'file', q: '', limit: 1 })
    expect(page1.items.map(x => x.id)).toEqual([mMix.id])
    expect(page1.hasMore).toBe(true)
    const page2 = await groups.searchInGroup(a, gid, { type: 'file', q: '', limit: 1, beforeSeq: page1.nextBeforeSeq })
    expect(page2.items.map(x => x.id)).toEqual([mApk.id])
    expect(page2.hasMore).toBe(false)

    // 5. 非群成员拒绝访问
    await expect(groups.searchInGroup(outsider, gid, { type: 'file', q: '' })).rejects.toMatchObject({ statusCode: 404 })
  })

  it('HTTP 路由正确暴露 /tasks、/tasks/:mid/thread、/search', async () => {
    const { groups } = makeFixture()
    const { group } = await groups.create(a, { name: '路由验证群', memberIds: [b.id] })
    const task = (await groups.send(a, group.id, say({ kind: 'task', body: '已结项测试任务', assignees: [b.id] }))).message
    await groups.mutate(b, group.id, task.id, 'state', { state: 'done', requestId: randomUUID() }, 'human')
    await groups.send(b, group.id, say({
      body: '安装包在这里',
      attachments: [{ fileId: 'f-apk' }],
    }))

    const app = express()
    app.use(express.json())
    registerGroupRoutes(app, '/api', groups, async () => a, 'human')
    const srv = app.listen(0)
    await once(srv, 'listening')
    const base = `http://127.0.0.1:${srv.address().port}/api`
    try {
      const rTasks = await fetch(`${base}/groups/${group.id}/tasks?status=settled`).then(r => r.json())
      expect(rTasks.tasks.map(t => t.id)).toEqual([task.id])

      const rThread = await fetch(`${base}/groups/${group.id}/tasks/${task.id}/thread`).then(r => r.json())
      expect(rThread.root.id).toBe(task.id)

      const rSearch = await fetch(`${base}/groups/${group.id}/search?type=file`).then(r => r.json())
      expect(rSearch.items).toHaveLength(1)
      expect(rSearch.items[0].matchedAttachments[0].fileName).toBe('dazi-android-1.0.2.apk')
    } finally {
      srv.close()
    }
  })

  it('面板 panel.html 满足顶栏常驻入口、抽屉结构与视觉规范边界', () => {
    const html = readFileSync('server/skill-assets/panel.html', 'utf8')
    expect(html).toContain('id="group-search-drawer"')
    expect(html).not.toMatch(/id="group-search-drawer"[^>]*context-drawer|context-drawer[^>]*id="group-search-drawer"/)
    expect(html).not.toContain('--rail-island-edge')
    expect(html).toContain("['tasks', 'panel.b.history.tasks', 'tasks']")
    expect(html).toContain("['search', 'panel.b.history.search', 'search']")
    expect(html).toContain('renderGroupTaskHistorySection')
    expect(html).toContain('renderGroupSearchDrawer')
    expect(html.split('#group-search-drawer{')[1].split('dialog#viewer{')[0]).not.toMatch(/color-mix\(/)
  })
})
