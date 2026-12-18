import { t, DEFAULT_LOCALE } from '../server/i18n/index.mjs'
// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createMemoryMessageStore, createMessages } from '../server/messages.mjs'
import { createMemoryGroupStore, createGroups } from '../server/groups.mjs'
import { createMessageForward, splitAiContext } from '../server/message-forward.mjs'
import { openPanelFixture, PANEL } from './panel-open-fixture.mjs'

function makeHarness({ aiStreakLimit = null } = {}) {
  const users = [
    { id: 'u-author', name: '张三', disabled: false },
    { id: 'u-alex', name: '李四', disabled: false },
    { id: 'u-recipient', name: '王五', disabled: false },
    { id: 'u-peer', name: '李小明', disabled: false },
  ]
  const identity = {
    async listUsers() { return users },
    async getUser(id) { return users.find(u => u.id === id) ?? null },
  }
  const org = {
    async listDepartments() { return [] },
    async allDepartmentMembers() { return [] },
  }
  const fileMap = new Map([
    ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', { fileId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', fileName: 'guide-cover.png', title: 'guide-cover.png', fileSize: 2048, mime: 'image/png', alive: true }],
    ['bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', { fileId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', fileName: '手册原件.pdf', title: '手册原件.pdf', fileSize: 4096, mime: 'application/pdf', alive: true }],
    ['cccccccccccccccccccccccccccccccc', { fileId: 'cccccccccccccccccccccccccccccccc', fileName: '已删草稿.docx', title: '已删草稿.docx', fileSize: 1024, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', alive: false }],
    ['dddddddddddddddddddddddddddddddd', { fileId: 'dddddddddddddddddddddddddddddddd', fileName: '第二份附件.pdf', title: '第二份附件.pdf', fileSize: 1024, mime: 'application/pdf', alive: true }],
  ])
  const kbEntries = new Map([
    ['viking://proj-guide/手册.md', { title: 'API 手册', project: '示例 API', shareableBy: new Set(['u-author', 'u-alex']), alive: true }],
    ['viking://proj-guide/补充清单.md', { title: '补充清单', project: '示例 API', shareableBy: new Set(['u-author', 'u-alex']), alive: true }],
    ['viking://proj-secret/机密报价.md', { title: '机密报价', project: '涉密项目', shareableBy: new Set(['u-author']), alive: true }],
    ['viking://proj-guide/已删条目.md', { title: '已删条目', project: '示例 API', shareableBy: new Set(['u-author', 'u-alex']), alive: false }],
  ])
  const activeGrants = new Map() // promotionId -> { uri, to }
  const shareCalls = []
  const revokedPromotionIds = []
  const recordedOrigins = []
  let nextPromo = 1
  const hooks = {
    transientCheckError: null,
    failShareUri: null,
  }

  const origins = {
    async add(userId, messageId, origin) {
      if (origin) recordedOrigins.push({ userId, messageId, origin })
    },
  }

  const groupStore = createMemoryGroupStore()
  const groups = createGroups({
    store: groupStore,
    identity,
    origins,
    aiStreakLimit,
    accessible: async () => [],
    readEntry: async (_me, uri) => {
      const e = kbEntries.get(uri)
      if (!e || !e.alive) throw Object.assign(new Error('条目不存在'), { statusCode: 404 })
      return { uri, title: e.title }
    },
    share: async (me, uri, person) => {
      const e = kbEntries.get(uri)
      if (!e || !e.alive) throw Object.assign(new Error('条目不存在'), { statusCode: 404 })
      if (!e.shareableBy.has(me.id)) throw Object.assign(new Error('没有分享权限'), { statusCode: 403 })
      shareCalls.push({ by: me.id, uri, to: person.id })
      return { uri, title: e.title, project: e.project }
    },
    fileMeta: async id => {
      const f = fileMap.get(id)
      if (!f || !f.alive) throw Object.assign(new Error('文件不存在'), { statusCode: 404 })
      return { fileId: f.fileId, fileName: f.fileName, title: f.title, fileSize: f.fileSize }
    },
    openFile: async id => {
      const f = fileMap.get(id)
      if (!f || !f.alive) throw Object.assign(new Error('文件不存在'), { statusCode: 404 })
      return { name: f.fileName, size: f.fileSize, mime: f.mime, buffer: Buffer.from('ok') }
    },
  })

  const messageStore = createMemoryMessageStore({ origins })
  const messages = createMessages({
    store: messageStore,
    groups,
    identity,
    org,
    share: async (_scope, uri, person) => {
      const e = kbEntries.get(uri)
      if (!e || !e.alive) throw Object.assign(new Error('条目不存在'), { statusCode: 404 })
      shareCalls.push({ by: _scope?.principal?.id ?? 'unknown', uri, to: person.id })
      return { uri, title: e.title, project: e.project }
    },
    keptFile: async (_scope, id) => {
      const f = fileMap.get(id)
      if (!f || !f.alive) throw Object.assign(new Error('文件不存在'), { statusCode: 404 })
      return { fileId: f.fileId, fileName: f.fileName, fileSize: f.fileSize }
    },
    openFile: async id => {
      const f = fileMap.get(id)
      if (!f || !f.alive) throw Object.assign(new Error('文件不存在'), { statusCode: 404 })
      return { name: f.fileName, size: f.fileSize, mime: f.mime, buffer: Buffer.from('ok') }
    },
  })

  const forward = createMessageForward({
    messages,
    groups,
    checkFile: async fileId => {
      if (hooks.transientCheckError) throw hooks.transientCheckError
      const f = fileMap.get(fileId)
      if (!f || !f.alive) return { ok: false, status: 'invalid', reason: '文件已失效或已被删除' }
      return { ok: true, status: 'ok', meta: { fileId: f.fileId, fileName: f.fileName, title: f.title, fileSize: f.fileSize, mime: f.mime } }
    },
    checkEntryShare: async (me, uri) => {
      if (hooks.transientCheckError) throw hooks.transientCheckError
      const e = kbEntries.get(uri)
      if (!e || !e.alive) return { ok: false, status: 'invalid', reason: '该知识库条目已删除或失效' }
      if (!e.shareableBy.has(me.id)) return { ok: false, status: 'no_permission', reason: '你没有该知识库条目的分享权限（受限条目，不会越权分享）' }
      if (e.fileId) {
        const f = fileMap.get(e.fileId)
        if (!f || !f.alive) return { ok: false, status: 'invalid', reason: '该知识库条目附带的原件已失效或丢失' }
      }
      return { ok: true, status: 'ok', willShare: true, entry: { uri, title: e.title, project: e.project } }
    },
    shareEntry: async (me, uri, person) => {
      if (hooks.failShareUri && uri === hooks.failShareUri) {
        throw Object.assign(new Error('该条目已失效'), { statusCode: 404 })
      }
      const e = kbEntries.get(uri)
      if (!e || !e.alive) throw Object.assign(new Error('条目不存在'), { statusCode: 404 })
      if (!e.shareableBy.has(me.id)) throw Object.assign(new Error('没有分享权限'), { statusCode: 403 })
      const already = [...activeGrants.values()].some(g => g.uri === uri && g.to === person.id)
      let createdPromotionId = null
      if (!already) {
        createdPromotionId = `promo-${nextPromo++}`
        activeGrants.set(createdPromotionId, { uri, to: person.id })
      }
      shareCalls.push({ by: me.id, uri, to: person.id, createdPromotionId })
      return { uri, title: e.title, project: e.project, createdPromotionId }
    },
    revokeEntryShare: async (_me, promotionId) => {
      revokedPromotionIds.push(promotionId)
      activeGrants.delete(promotionId)
    },
  })

  const me = id => {
    const u = users.find(item => item.id === id)
    return { kind: 'user', id: u.id, name: u.name, role: 'member' }
  }

  return { messages, groups, forward, messageStore, groupStore, fileMap, kbEntries, activeGrants, shareCalls, revokedPromotionIds, recordedOrigins, hooks, me }
}

describe('站内消息原生转发', () => {
  it('私聊普通单条消息转发给同事：完整保留正文、AI背景、图片、文件与知识库附件并自动分享', async () => {
    const h = makeHarness()
    const author = h.me('u-author')
    const alex = h.me('u-alex')
    const recipient = h.me('u-recipient')
    const fullBody = '这是 API 手册的最新版本，请查收。\n\n—— 背景（给你的 AI 看）——\n来源：示例项目第 3 轮评审，含投放口径和物料规范。'

    const orig = await h.messages.send(
      { principal: author, project: { name: '示例 API' } },
      {
        to: '李四',
        kind: 'message',
        body: fullBody,
        attach: ['viking://proj-guide/手册.md'],
        files: ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
      },
    )

    // 支持 8 位前缀预览
    const pv = await h.forward.preview(alex, { messageId: orig.id.slice(0, 8), targetType: 'user', to: '王五' })
    expect(pv.hasIssues).toBe(false)
    expect(pv.source.originAuthorName).toBe('张三')
    expect(pv.source.hasAiContext).toBe(true)
    expect(pv.source.humanBody).toContain('这是 API 手册的最新版本')
    expect(pv.source.aiContext).toContain('来源：示例项目第 3 轮评审')
    expect(pv.attachments.map(a => `${a.kind}:${a.status}:${a.willShare}`)).toEqual([
      'kb:ok:true',
      'image:ok:false',
      'file:ok:false',
    ])

    h.shareCalls.length = 0
    const res = await h.forward.forward(alex, {
      messageId: orig.id,
      targetType: 'user',
      to: '王五',
      note: '王五你看下这份 API 手册，完整背景和附件都在里面',
    }, { via: 'human' })

    expect(res.ok).toBe(true)
    expect(res.targetType).toBe('user')
    expect(res.message.kind).toBe('message')
    expect(res.message.task).toBeUndefined()
    expect(res.message.forward.originAuthorName).toBe('张三')
    expect(res.message.forward.forwardedByName).toBe('李四')
    expect(res.message.forward.note).toBe('王五你看下这份 API 手册，完整背景和附件都在里面')
    expect(res.message.forward.originalBody).toBe(fullBody)
    expect(res.message.attachments).toHaveLength(3)
    expect(h.shareCalls).toHaveLength(1)
    expect(h.shareCalls[0]).toMatchObject({ by: 'u-alex', uri: 'viking://proj-guide/手册.md', to: 'u-recipient' })

    const opened = await h.messages.open(recipient, res.message.id, 'human')
    expect(opened.forward.originalBody).toBe(fullBody)
    expect(opened.attachments).toHaveLength(3)
    const img = await h.messages.file(recipient, res.message.id, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
    expect(img.name).toBe('guide-cover.png')
  })

  it('私聊任务原消息、被标过处理中或已了结的消息照样能转：只带正文和附件，不带指派和进度', async () => {
    const h = makeHarness()
    const author = h.me('u-author')
    const alex = h.me('u-alex')
    const recipient = h.me('u-recipient')

    // 验收案例：Alex 发给张三的旧 API 手册消息，张三的 AI 标过「处理中」，张三要能把它转给王五。
    const guideBody = '小明发了 11 月版 API 手册，抽空扫一眼\n\n—— 背景（给你的 AI 看）——\n示例这边卡在绑号'
    const guide = await h.messages.send(
      { principal: alex, project: { name: '示例 API' } },
      { to: '张三', kind: 'message', body: guideBody, attach: ['viking://proj-guide/手册.md'] },
    )
    await h.messageStore.working(author.id, guide.id, '在看')
    const working = await h.forward.forward(author, { messageId: guide.id, targetType: 'user', to: '王五' }, { via: 'human' })
    expect(working.message.forward.originalBody).toBe(guideBody)
    expect(working.message.attachments).toHaveLength(1)
    expect(working.message.working).toBeUndefined()
    expect(working.message.outcome).toBeUndefined()

    await h.messageStore.outcome(author.id, guide.id, 'done', '看完了')
    const settled = await h.forward.preview(author, { messageId: guide.id })
    expect(settled.attachments).toHaveLength(1)
    const settledFwd = await h.forward.forward(alex, { messageId: guide.id, targetType: 'user', to: '王五' }, { via: 'human' })
    expect(settledFwd.message.forward.originalBody).toBe(guideBody)
    expect(settledFwd.message.outcome).toBeUndefined()

    const taskOrig = await h.messages.send(
      { principal: author, project: { name: '示例 API' } },
      { to: '李四', kind: 'task', body: '请处理这份任务' },
    )
    const taskFwd = await h.forward.forward(alex, { messageId: taskOrig.id, targetType: 'user', to: '王五' }, { via: 'human' })
    expect(taskFwd.message.kind).toBe('message')
    expect(taskFwd.message.task).toBeUndefined()
    expect(taskFwd.message.forward.originalBody).toBe('请处理这份任务')
    const opened = await h.messages.open(recipient, taskFwd.message.id, 'human')
    expect(opened.kind).toBe('message')
    expect(opened.forward.originAuthorName).toBe('张三')
  })

  it('私聊讨论串回复、值守代回、决策与交互卡片：预览与发送均明确拒绝并各给原因（400 FORWARD_UNSUPPORTED）', async () => {
    const h = makeHarness()
    const author = h.me('u-author')
    const alex = h.me('u-alex')

    const discussionRow = await h.messageStore.add({
      id: '22222222-2222-4222-8222-222222222222',
      fromId: author.id,
      fromName: author.name,
      toId: alex.id,
      toName: alex.name,
      body: '讨论串里的补充说明',
      marks: { discussionPost: true, thread: 'task:abc' },
    })
    const dutyRow = await h.messageStore.add({
      id: '33333333-3333-4333-8333-333333333333',
      fromId: author.id,
      fromName: author.name,
      toId: alex.id,
      toName: alex.name,
      body: '值守自动代回',
      marks: { duty: { itemId: 'd1' } },
    })
    const callbackCardRow = await h.messageStore.add({
      id: '44444444-4444-4444-8444-444444444444',
      fromId: author.id,
      fromName: author.name,
      toId: alex.id,
      toName: alex.name,
      body: '交互审批卡片',
      marks: { card: { title: '审批', blocks: [{ type: 'actions', buttons: [{ text: '同意', action: 'callback', value: 'yes' }] }] } },
    })
    const aiBtnCardRow = await h.messageStore.add({
      id: '44444444-4444-4444-8444-444444444445',
      fromId: author.id,
      fromName: author.name,
      toId: alex.id,
      toName: alex.name,
      body: '交给 AI 交互卡片',
      marks: { card: { title: '交办', blocks: [{ type: 'actions', buttons: [{ text: '交给 AI', action: 'ai', prompt: '处理一下' }] }] } },
    })

    const decisionRow = await h.messageStore.add({
      id: '66666666-6666-4666-8666-666666666666',
      fromId: author.id,
      fromName: author.name,
      toId: alex.id,
      toName: alex.name,
      body: '请拍板',
      marks: { decision: { id: 'dec-1' } },
    })

    for (const [badId, why] of [
      [discussionRow.id, t(DEFAULT_LOCALE, 'messages.forward.thread')],
      [dutyRow.id, t(DEFAULT_LOCALE, 'messages.forward.duty')],
      [decisionRow.id, t(DEFAULT_LOCALE, 'messages.forward.decision')],
      [callbackCardRow.id, t(DEFAULT_LOCALE, 'messages.forward.buttons')],
      [aiBtnCardRow.id, t(DEFAULT_LOCALE, 'messages.forward.buttons')],
    ]) {
      await expect(h.forward.preview(alex, { messageId: badId })).rejects.toMatchObject({
        statusCode: 400,
        code: 'FORWARD_UNSUPPORTED',
        message: why,
      })
      await expect(h.forward.forward(alex, { messageId: badId, targetType: 'user', to: '王五' }, { via: 'human' })).rejects.toMatchObject({
        statusCode: 400,
        code: 'FORWARD_UNSUPPORTED',
        message: why,
      })
    }

    // 纯展示型只读卡片支持转发并完整保留 originalCard
    const readOnlyCard = { title: '周报卡片', blocks: [{ type: 'text', text: '本周完成 3 项里程碑' }] }
    const cardRow = await h.messageStore.add({
      id: '55555555-5555-4555-8555-555555555555',
      fromId: author.id,
      fromName: author.name,
      toId: alex.id,
      toName: alex.name,
      body: '周报卡片摘要',
      marks: { card: readOnlyCard },
    })
    const fwdCard = await h.forward.forward(alex, { messageId: cardRow.id, targetType: 'user', to: '王五' }, { via: 'human' })
    expect(fwdCard.message.forward.originalCard).toEqual(readOnlyCard)
  })

  it('skipKeys 必须绑定到用户看到的不可用清单；新增失效项必须 409 重新确认，不静默丢弃', async () => {
    const h = makeHarness()
    const author = h.me('u-author')
    const alex = h.me('u-alex')

    const orig = await h.messageStore.add({
      id: '11111111-1111-4111-8111-111111111111',
      fromId: author.id,
      fromName: author.name,
      toId: alex.id,
      toName: alex.name,
      body: '同步两份资料和一张图',
      attachments: [
        { uri: 'viking://proj-secret/机密报价.md', title: '机密报价', project: '涉密项目' },
        { fileId: 'cccccccccccccccccccccccccccccccc', fileName: '已删草稿.docx', title: '已删草稿.docx', fileSize: 1024 },
        { fileId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', fileName: 'guide-cover.png', title: 'guide-cover.png', fileSize: 2048 },
      ],
    })

    const pv = await h.forward.preview(alex, { messageId: orig.id, targetType: 'user', to: '王五' })
    expect(pv.hasIssues).toBe(true)
    expect(pv.issueCount).toBe(2)

    // 未传 skipKeys 时即使传 skipUnavailable=true 也必须 409
    await expect(h.forward.forward(alex, {
      messageId: orig.id,
      targetType: 'user',
      to: '王五',
      skipUnavailable: true,
    }, { via: 'human' })).rejects.toMatchObject({ statusCode: 409, code: 'FORWARD_ATTACHMENTS_UNAVAILABLE' })

    // 只确认跳过其中 1 项，仍有未确认不可用项 → 409
    await expect(h.forward.forward(alex, {
      messageId: orig.id,
      targetType: 'user',
      to: '王五',
      skipUnavailable: true,
      skipKeys: ['kb:viking://proj-secret/机密报价.md'],
    }, { via: 'human' })).rejects.toMatchObject({ statusCode: 409, code: 'FORWARD_ATTACHMENTS_UNAVAILABLE' })

    // 确认清单覆盖全部不可用项 → 成功放行
    const res = await h.forward.forward(alex, {
      messageId: orig.id,
      targetType: 'user',
      to: '王五',
      skipUnavailable: true,
      skipKeys: ['kb:viking://proj-secret/机密报价.md', 'file:cccccccccccccccccccccccccccccccc'],
    }, { via: 'human' })
    expect(res.ok).toBe(true)
    expect(res.message.attachments).toHaveLength(1)
    expect(res.omittedAttachments).toHaveLength(2)
  })

  it('分享中途失败补偿撤销本次新增权限并保留既有授权；存储 503 返回可重试错误不误判失效', async () => {
    const h = makeHarness()
    const author = h.me('u-author')
    const alex = h.me('u-alex')

    // 预先存在既有授权：手册.md 原本已授权给王五
    h.activeGrants.set('existing-promo', { uri: 'viking://proj-guide/手册.md', to: 'u-recipient' })

    const orig = await h.messageStore.add({
      id: '66666666-6666-4666-8666-666666666666',
      fromId: author.id,
      fromName: author.name,
      toId: alex.id,
      toName: alex.name,
      body: '两份知识库资料',
      attachments: [
        { uri: 'viking://proj-guide/手册.md', title: 'API 手册' },
        { uri: 'viking://proj-guide/补充清单.md', title: '补充清单' },
      ],
    })

    // 模拟补充清单在实际分享阶段突然失效
    h.hooks.failShareUri = 'viking://proj-guide/补充清单.md'
    // 先把补充清单调到前面，让第一条新建授权、第二条失败
    const orig2 = await h.messageStore.add({
      id: '77777777-7777-4777-8777-777777777777',
      fromId: author.id,
      fromName: author.name,
      toId: alex.id,
      toName: alex.name,
      body: '两份知识库资料（顺序相反）',
      attachments: [
        { uri: 'viking://proj-guide/手册.md', title: 'API 手册' },
        { uri: 'viking://proj-guide/补充清单.md', title: '补充清单' },
      ],
    })
    // 给李小明发（李小明对两条都无既有授权）：第一条新建授权，第二条失败 → 第一条必须被撤销
    await expect(h.forward.forward(alex, {
      messageId: orig2.id,
      targetType: 'user',
      to: '李小明',
    }, { via: 'human' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'FORWARD_ATTACHMENTS_UNAVAILABLE',
    })
    expect(h.revokedPromotionIds.length).toBeGreaterThan(0)
    expect([...h.activeGrants.values()].some(g => g.to === 'u-peer')).toBe(false)
    // 原来给王五的既有授权完好保留
    expect(h.activeGrants.has('existing-promo')).toBe(true)

    // 用户确认跳过该分享阶段失败的条目后，再次提交应成功跳过而不再死循环 409
    const skippedRes = await h.forward.forward(alex, {
      messageId: orig2.id,
      targetType: 'user',
      to: '李小明',
      skipUnavailable: true,
      skipKeys: ['kb:viking://proj-guide/补充清单.md'],
    }, { via: 'human' })
    expect(skippedRes.ok).toBe(true)
    expect(skippedRes.message.attachments).toHaveLength(1)
    expect(skippedRes.omittedAttachments).toHaveLength(1)

    // 模拟瞬时 503 故障：不标 invalid，直接抛 503 FORWARD_CHECK_UNAVAILABLE
    h.hooks.failShareUri = null
    h.hooks.transientCheckError = Object.assign(new Error('OpenViking timeout'), { statusCode: 503 })
    await expect(h.forward.preview(alex, { messageId: orig.id })).rejects.toMatchObject({
      statusCode: 503,
      code: 'FORWARD_CHECK_UNAVAILABLE',
    })
    h.hooks.transientCheckError = null
  })

  it('requestId 幂等与跨目标/变内容防冲突，超长 requestId 明确拒绝', async () => {
    const h = makeHarness()
    const author = h.me('u-author')
    const alex = h.me('u-alex')
    const orig = await h.messages.send(
      { principal: author, project: { name: '示例 API' } },
      { to: '李四', kind: 'message', body: '幂等测试原文' },
    )

    // 超长 requestId 拒绝
    await expect(h.forward.forward(alex, {
      messageId: orig.id,
      targetType: 'user',
      to: '王五',
      requestId: 'x'.repeat(129),
    }, { via: 'human' })).rejects.toMatchObject({ statusCode: 400 })

    // 首次发送
    const first = await h.forward.forward(alex, {
      messageId: orig.id,
      targetType: 'user',
      to: '王五',
      note: '给王五',
      requestId: 'req-fwd-idem-1',
    }, { via: 'human' })

    // 同参数重试 → 幂等返回原消息
    const retry = await h.forward.forward(alex, {
      messageId: orig.id,
      targetType: 'user',
      to: '王五',
      note: '给王五',
      requestId: 'req-fwd-idem-1',
    }, { via: 'human' })
    expect(retry.message.id).toBe(first.message.id)

    // 重用相同 requestId 但更换收件人 → 409 FORWARD_REQUEST_ID_CONFLICT
    await expect(h.forward.forward(alex, {
      messageId: orig.id,
      targetType: 'user',
      to: '李小明',
      note: '给王五',
      requestId: 'req-fwd-idem-1',
    }, { via: 'human' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'FORWARD_REQUEST_ID_CONFLICT',
    })
  })

  it('带知识库附件的群聊普通消息转发给另一个群（8位前缀+成员分享+保留fromSession），且群停发 AI 时拦截 Agent 转发', async () => {
    const h = makeHarness({ aiStreakLimit: 1 })
    const author = h.me('u-author')
    const alex = h.me('u-alex')
    const recipient = h.me('u-recipient')
    const peer = h.me('u-peer')

    const { group: srcGroup } = await h.groups.create(author, { name: '源业务群', memberIds: [alex.id] })
    const { group: dstGroup } = await h.groups.create(alex, { name: '目标同步群', memberIds: [recipient.id, peer.id] })

    const plain = await h.groups.send(author, srcGroup.id, {
      body: '普通群通知：明天上午 10 点评审。\n\n—— 背景（给你的 AI 看）——\n议程见文档。',
      attachments: [{ uri: 'viking://proj-guide/手册.md' }],
      requestId: 'req-plain-kb-1',
    }, 'human')

    h.shareCalls.length = 0
    // 使用前 8 位编号转发给另一个群（带 fromSession 与 requestId）
    const fwdToGroup = await h.forward.forward(alex, {
      messageId: plain.message.id.slice(0, 8),
      targetType: 'group',
      targetGroupId: dstGroup.id,
      note: '同步评审与手册',
      fromAgent: 'claude',
      fromSession: 'sess-fwd-001',
      requestId: 'req-grp-idem-1',
    }, { via: 'agent' })

    expect(fwdToGroup.ok).toBe(true)
    expect(fwdToGroup.message.lane).toBe('main')
    expect(fwdToGroup.message.attachments).toHaveLength(1)
    // 两个非发件人成员都获得了知识库条目分享
    expect(h.shareCalls.map(s => s.to).sort()).toEqual(['u-peer', 'u-recipient'])
    // fromSession 已记录
    expect(h.recordedOrigins.some(o => o.messageId === fwdToGroup.message.id && o.origin?.session === 'sess-fwd-001')).toBe(true)

    // 即使此时已触发群停发阈值，用同一 requestId 幂等重放仍应成功取回原消息
    const replaySame = await h.forward.forward(alex, {
      messageId: plain.message.id.slice(0, 8),
      targetType: 'group',
      targetGroupId: dstGroup.id,
      note: '同步评审与手册',
      fromAgent: 'claude',
      requestId: 'req-grp-idem-1',
    }, { via: 'agent' })
    expect(replaySame.message.id).toBe(fwdToGroup.message.id)

    // 连续 AI 发言已触发停发阈值（streakLimit = 1），新的 agent 转发到同一群应被 429 GROUP_AI_PAUSED 拦截且不产生新分享
    h.shareCalls.length = 0
    await expect(h.forward.forward(alex, {
      messageId: plain.message.id,
      targetType: 'group',
      targetGroupId: dstGroup.id,
      fromAgent: 'claude',
    }, { via: 'agent' })).rejects.toMatchObject({
      statusCode: 429,
      code: 'GROUP_AI_PAUSED',
    })
    expect(h.shareCalls).toHaveLength(0)
  })

  it('群里 AI 发的普通消息和任务原消息能转；任务下面的回复不转并说明原因', async () => {
    const h = makeHarness()
    const author = h.me('u-author')
    const alex = h.me('u-alex')

    const { group } = await h.groups.create(author, { name: '源业务群', memberIds: [alex.id] })
    const aiBody = 'API 手册要点整理好了\n\n—— 背景（给你的 AI 看）——\n原文在知识库'
    const aiMsg = await h.groups.send(author, group.id, { body: aiBody, fromAgent: 'codex', say: '手册要点已整理', requestId: 'req-ai-1' }, 'agent')
    expect(aiMsg.message.lane).toBe('side')
    const aiFwd = await h.forward.forward(alex, { sourceType: 'group', groupId: group.id, messageId: aiMsg.message.id, targetType: 'user', to: '王五' }, { via: 'human' })
    expect(aiFwd.message.forward.originalBody).toBe(aiBody)
    expect(aiFwd.message.forward.originAuthorName).toBe('张三')

    const task = await h.groups.send(author, group.id, { body: '周五前交一版竞品分析', kind: 'task', assignees: [alex.id], requestId: 'req-task-1' }, 'human')
    expect(task.message.kind).toBe('task')
    const taskFwd = await h.forward.forward(alex, { sourceType: 'group', groupId: group.id, messageId: task.message.id, targetType: 'user', to: '王五' }, { via: 'human' })
    expect(taskFwd.message.kind).toBe('message')
    expect(taskFwd.message.forward.originalBody).toBe('周五前交一版竞品分析')

    const reply = await h.groups.send(alex, group.id, { body: '初稿在这', replyToId: task.message.id, requestId: 'req-reply-1' }, 'human')
    expect(String(reply.message.thread || '')).toBe(`task:${task.message.id}`)
    await expect(h.forward.preview(author, { sourceType: 'group', groupId: group.id, messageId: reply.message.id })).rejects.toMatchObject({
      statusCode: 400,
      code: 'FORWARD_UNSUPPORTED',
      message: t(DEFAULT_LOCALE, 'messages.forward.thread'),
    })

    // 从讨论串里的一条回复引用着另派一个任务：新任务能转，但被引用的那条回复转不了，它的话不能跟着带出去。
    const quoted = await h.groups.send(author, group.id, { body: '按这版再细化', kind: 'task', assignees: [alex.id], replyToId: reply.message.id, requestId: 'req-task-2' }, 'human')
    const quotedPv = await h.forward.preview(alex, { sourceType: 'group', groupId: group.id, messageId: quoted.message.id })
    expect(JSON.stringify(quotedPv)).not.toContain('初稿在这')
    const quotedFwd = await h.forward.forward(alex, { sourceType: 'group', groupId: group.id, messageId: quoted.message.id, targetType: 'user', to: '王五' }, { via: 'human' })
    expect(JSON.stringify(quotedFwd.message)).not.toContain('初稿在这')
    expect(quotedFwd.message.forward.originalBody).toBe('按这版再细化')

    // 引用的是一张带「交给 AI」按钮的卡片：卡片自己转不了，引用着它另派的任务转出去时也不带它的话。
    const aiCard = await h.groups.send(author, group.id, {
      card: { header: { title: 'tishici-buwaichuan' }, elements: [{ type: 'actions', buttons: [{ text: 'jiaogei-ai', action: 'ai', prompt: 'chuli-yixia-secret' }] }] },
      requestId: 'req-card-1',
    }, 'human')
    const overCard = await h.groups.send(author, group.id, { body: '照卡片办', kind: 'task', assignees: [alex.id], replyToId: aiCard.message.id, requestId: 'req-task-3' }, 'human')
    const overCardFwd = await h.forward.forward(alex, { sourceType: 'group', groupId: group.id, messageId: overCard.message.id, targetType: 'user', to: '王五' }, { via: 'human' })
    expect(JSON.stringify(overCardFwd.message)).not.toMatch(/tishici-buwaichuan|jiaogei-ai|chuli-yixia-secret/)
    expect(overCardFwd.message.forward.originalBody).toBe('照卡片办')
  })

  it('splitAiContext 正确拆分正文与 AI 背景段，且 panel.html 与 dazi.py 集成契约完整', () => {
    const parsed = splitAiContext('第一段\n\n—— 背景（给你的 AI 看）——\n背景细节 A\n背景细节 B')
    expect(parsed.humanBody).toBe('第一段')
    expect(parsed.aiContext).toBe('背景细节 A\n背景细节 B')

    const panelHtml = readFileSync(resolve(process.cwd(), 'server/skill-assets/panel.html'), 'utf8')
    expect(panelHtml).toContain('id="forward-modal"')
    expect(panelHtml).toContain('function openForwardModal(')
    expect(panelHtml).toContain('function renderForwardSurface(')
    expect(panelHtml).toContain('messages/forward/preview')
    expect(panelHtml).toContain('messages/forward')
    expect(panelHtml).toContain('skipKeys')
    // 入口闸门和服务端一套规矩：任务、处理中、已了结、AI 发的消息不再藏入口；转不了的点了给原因。
    expect(panelHtml).toContain('function dmForwardGate(')
    expect(panelHtml).toContain('function groupForwardGate(')
    expect(panelHtml).not.toMatch(/m\.taskId \|\| m\.task \|\| m\.outcome \|\| m\.working/)
    expect(panelHtml).not.toMatch(/function groupForwardGate[\s\S]{0,600}m\.lane === 'side'/)
    for (const why of ['panel.a.forward.thread', 'panel.a.forward.duty', 'panel.a.forward.decision', 'panel.a.forward.buttons']) {
      expect(panelHtml).toContain(why)
    }
    // 选人：先点部门再挑人，保留全部同事和搜索，不截断名单。
    expect(panelHtml).toContain('function searchForwardPeople(')
    expect(panelHtml).toContain('fwd-dept-row')
    expect(panelHtml).toContain('panel.a.forward.all')
    expect(panelHtml).not.toContain('candidates.slice(0, 40)')

    const pyHelp = execFileSync(process.platform === 'win32' ? 'python' : 'python3', [resolve(process.cwd(), 'server/skill-assets/dazi.py'), 'forward', '--help'], { encoding: 'utf8' })
    expect(pyHelp).toContain('--to')
    expect(pyHelp).toContain('--group')
    expect(pyHelp).toContain('--preview')
    expect(pyHelp).toContain('--skip-unavailable')
    expect(pyHelp).toContain('--skip-key')
  })

  it('网页面板接口端到端：POST /api/messages/forward/preview 与 /api/messages/forward 可正常走通', async () => {
    const f = await openPanelFixture({
      people: {
        wang: { id: 'u-wang', name: '小明' },
        alex: { id: 'u-alex', name: 'Alex' },
        chen: { id: 'u-chen', name: '陈一' },
      },
    })
    try {
      const wang = await f.webSignIn('wang')
      const alex = await f.webSignIn('alex')
      const chen = await f.webSignIn('chen')

      const sent = await f.call(wang.session, 'POST', 'messages', {
        to: 'Alex',
        kind: 'message',
        body: '面板转发端到端验证原文\n\n—— 背景（给你的 AI 看）——\n附完整背景。',
      })
      expect(sent.status).toBe(200)

      const pv = await f.call(alex.session, 'POST', 'messages/forward/preview', {
        sourceType: 'dm',
        messageId: sent.data.id,
        targetType: 'user',
        to: '陈一',
      })
      expect(pv.status).toBe(200)
      expect(pv.data.source.hasAiContext).toBe(true)

      const fwd = await f.call(alex.session, 'POST', 'messages/forward', {
        sourceType: 'dm',
        messageId: sent.data.id,
        targetType: 'user',
        to: '陈一',
        note: '陈一参考下',
      })
      expect(fwd.status).toBe(200)
      expect(fwd.data.message.forward.originAuthorName).toBe('小明')
      expect(fwd.data.message.forward.note).toBe('陈一参考下')

      const chenInbox = await f.call(chen.session, 'GET', 'messages')
      expect(chenInbox.status).toBe(200)
      expect(chenInbox.data.inbox.some(m => m.id === fwd.data.message.id && m.forward?.note === '陈一参考下')).toBe(true)
    } finally {
      await f.close()
    }
  })
})
