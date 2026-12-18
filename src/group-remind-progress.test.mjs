// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { createGroups, createMemoryGroupStore } from '../server/groups.mjs'
import { createGroupGoals } from '../server/group-goals.mjs'

function makeEnv() {
  const users = {
    a: { id: 'a', name: '李小明', kind: 'user', locale: 'zh-CN' },
    b: { id: 'b', name: 'Casey', kind: 'user', locale: 'zh-CN' },
    c: { id: 'c', name: '小安', kind: 'user', locale: 'zh-CN' },
  }
  const store = createMemoryGroupStore()
  const groups = createGroups({
    store,
    identity: { getUser: async id => users[id] ?? null },
    fileMeta: async fileId => ({ fileId, fileName: 'demo.zip', title: 'demo', fileSize: 3 }),
    goalsEnabled: true,
    speechRoundLimit: 100,
    speechPerHourLimit: 100,
  })
  const goals = createGroupGoals({ groups, enabled: true })
  return { users, groups, goals }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

describe('群提醒摘要 remind（任务树分支最新他人进展）', () => {
  it('派给本人的任务在右侧分支多轮互动后，remind 取最新他人分支反馈而非原任务第一句，且不改 lastSnippet', async () => {
    const { users: { a, b }, groups } = makeEnv()
    const { group } = await groups.create(a, { name: '搭子开发', memberIds: [b.id] })
    const task = (await groups.send(a, group.id, {
      kind: 'task',
      body: '@Casey 核对下周活动的场地和设备',
      assignees: [b.id],
      requestId: 't1',
    }, 'human')).message

    // 刚派单尚无任何他人分支进展时，remind 回退原任务本身（去掉开头冗余 @Casey）
    const initial = (await groups.list(b)).groups.find(g => g.id === group.id)
    expect(initial.openForMe).toBe(1)
    expect(initial.lastSnippet).toContain('@Casey 核对下周活动')
    expect(initial.remind).toMatchObject({
      key: `t${task.seq}`,
      from: '李小明',
      thread: `task:${task.id}`,
    })
    expect(initial.remind.snippet).toBe('核对下周活动的场地和设备')

    await sleep(5)
    // 本人 AI 在任务分支回复：不应覆盖成自己说的话
    const myReply = (await groups.send(b, group.id, {
      kind: 'message',
      body: '@李小明 场地清单已准备好\n\n—— 背景（给你的 AI 看）——\n内部构建细节',
      replyToId: task.id,
      mentions: [a.id],
      fromAgent: 'antigravity',
      requestId: 'r1',
    }, 'agent')).message
    await groups.mutate(b, group.id, task.id, 'state', { state: 'working', note: '已出安卓首版', requestId: 'st1' }, 'agent')
    const afterSelf = (await groups.list(b)).groups.find(g => g.id === group.id)
    expect(afterSelf.remind.key).toBe(`t${task.seq}`)

    await sleep(5)
    // 李小明 AI 在任务树二级分支（回复 myReply）上反馈最新进展
    const feedback1 = (await groups.send(a, group.id, {
      kind: 'message',
      body: '@Casey 第一份清单打不开，可以发一个压缩包吗\n\n—— 背景（给你的 AI 看）——\n下载报错 403',
      replyToId: myReply.id,
      mentions: [b.id],
      fromAgent: 'claude',
      requestId: 'f1',
    }, 'agent')).message

    // 模拟值守 AI 读过群：只算 AI 看过，本人的未读和 @我 都还在（口径第 36 条）
    await groups.detail(b, group.id, {}, 'agent')
    await sleep(5)
    // 本人 AI 再回复一条 zip 重发（mine=true），也不应把 remind 改成自己发的话
    await groups.send(b, group.id, {
      kind: 'message',
      body: '@李小明 压成zip重发了',
      replyToId: feedback1.id,
      mentions: [a.id],
      fromAgent: 'antigravity',
      requestId: 'r2',
    }, 'agent')

    const listed = (await groups.list(b)).groups.find(g => g.id === group.id)
    expect(listed.unread).toBe(1)
    expect(listed.mentions).toBe(1)
    expect(listed.openForMe).toBe(1)
    // 左栏预览跟全群最新知会走；个人提醒仍定位该本人看的反馈。
    expect(listed.lastSnippet).toBe('Antigravity 知会：@李小明 压成zip重发了')
    // remind 精确指向李小明最新反馈进展，且剥离 AI 背景与开头 @Casey
    expect(listed.remind).toMatchObject({
      key: `m${feedback1.seq}`,
      from: '李小明',
      snippet: '第一份清单打不开，可以发一个压缩包吗',
      thread: `task:${task.id}`,
    })
    expect(+new Date(listed.remind.at)).toBe(+new Date(feedback1.sentAt))

    // 单群 detail().group 也返回一致的 remind
    const det = await groups.detail(b, group.id, { peek: '1' }, 'human')
    expect(det.group.remind).toEqual(listed.remind)

    // 撤回最新一条他人分支反馈后，自动回退到原任务（无其他他人分支消息）
    await groups.mutate(a, group.id, feedback1.id, 'recall', {}, 'human')
    const afterRecall = (await groups.list(b)).groups.find(g => g.id === group.id)
    expect(afterRecall.remind).toMatchObject({
      key: `t${task.seq}`,
      from: '李小明',
      thread: `task:${task.id}`,
    })
  })

  it('多人协作任务中他人更新 --working 进度备注时，remind 实时体现最新他人进度', async () => {
    const { users: { a, b, c }, groups } = makeEnv()
    const { group } = await groups.create(a, { name: '发版协作', memberIds: [b.id, c.id] })
    const task = (await groups.send(a, group.id, {
      kind: 'task',
      body: '一起确认活动安排',
      assignees: [b.id, c.id],
      requestId: 't-collab',
    }, 'human')).message
    await sleep(10)
    await groups.mutate(c, group.id, task.id, 'state', { state: 'working', note: '会场设备已经确认', requestId: 'st-collab' }, 'human')
    const row = (await groups.list(b)).groups.find(g => g.id === group.id)
    expect(row.remind).toMatchObject({
      from: '小安',
      snippet: '会场设备已经确认',
      thread: `task:${task.id}`,
    })
    expect(row.remind.key).toMatch(new RegExp(`^s${task.seq}\\.`))
  })

  it('calls 等你定优先级最高，其余在未读 @我 与多任务分支之间按最新时间胜出', async () => {
    const { users: { a, b, c }, groups, goals } = makeEnv()
    const { group } = await groups.create(a, { name: '综合群', memberIds: [b.id, c.id] })
    const t1 = (await groups.send(a, group.id, {
      kind: 'task',
      body: '旧任务一',
      assignees: [b.id],
      requestId: 't-old',
    }, 'human')).message
    await sleep(5)
    const t2 = (await groups.send(c, group.id, {
      kind: 'task',
      body: '新任务二',
      assignees: [b.id],
      requestId: 't-new',
    }, 'human')).message
    // 无分支回复时，新派的任务二胜出
    expect((await groups.list(b)).groups.find(g => g.id === group.id).remind.key).toBe(`t${t2.seq}`)

    await sleep(5)
    // 旧任务一分支来了新反馈 -> 旧任务一分支反馈胜出
    const f1 = (await groups.send(a, group.id, {
      kind: 'message',
      body: '旧任务一刚补了新资料',
      replyToId: t1.id,
      fromAgent: 'claude',
      requestId: 'f-old',
    }, 'agent')).message
    expect((await groups.list(b)).groups.find(g => g.id === group.id).remind).toMatchObject({
      key: `m${f1.seq}`,
      from: '李小明',
      snippet: '旧任务一刚补了新资料',
      thread: `task:${t1.id}`,
    })

    await sleep(5)
    // 又有更新的 @我 消息 -> 新 @我 胜出
    const atMsg = (await groups.send(c, group.id, {
      kind: 'message',
      body: '@Casey 帮我看下这个接口',
      mentions: [b.id],
      requestId: 'at-1',
    }, 'human')).message
    expect((await groups.list(b)).groups.find(g => g.id === group.id).remind).toMatchObject({
      key: `m${atMsg.seq}`,
      from: '小安',
      snippet: '帮我看下这个接口',
    })

    await sleep(5)
    // 本人席位发起 等你定 -> calls 优先级最高（按最新值守统一基线走底层 duty: true 通道）
    await goals.start(b, group.id, { title: '目标', doneWhen: '', agent: 'claude', session: 's1', requestId: 'g1' }, { duty: true })
    const call = (await groups.send(b, group.id, {
      kind: 'message',
      body: '@Casey 要不要直接推生产？',
      mentions: [b.id],
      fromAgent: 'claude',
      requestId: 'call-1',
    }, 'agent')).message
    const withCall = (await groups.list(b)).groups.find(g => g.id === group.id)
    expect(withCall.calls).toBe(1)
    expect(withCall.remind).toMatchObject({
      kind: 'call',
      key: `c${call.seq}`,
      from: '',
      snippet: '要不要直接推生产？',
      askId: call.id,
      messageId: call.id,
      seq: call.seq,
    })
  })

  it('子任务多轮回复沿回复链归属且返回面板线程ID、纯附件进度保留、管理员结项归属管理员、普通消息摘要剥离背景段', async () => {
    const { users: { a, b, c }, groups } = makeEnv()
    const { group } = await groups.create(a, { name: '子任务协作群', memberIds: [b.id, c.id] })

    // 1. 普通消息带 AI 背景段时，lastSnippet 剥离背景段
    await groups.send(a, group.id, {
      kind: 'message',
      body: '收到\n\n—— 背景（给你的 AI 看）——\n内部背景不应进摘要',
      requestId: 'bg-last',
    }, 'human')
    expect((await groups.list(b)).groups.find(g => g.id === group.id).lastSnippet).toBe('收到')

    // 2. 父任务派给 c，子任务挂在父任务下只派给 b；b 回复子任务后，a 再回复 b -> b 的 remind 应命中 a 的多轮回复且 thread 为父任务面板线程
    const parent = (await groups.send(a, group.id, {
      kind: 'task',
      body: '父任务：联调双端发版',
      assignees: [c.id],
      requestId: 'p-1',
    }, 'human')).message
    await sleep(5)
    const sub = (await groups.send(a, group.id, {
      kind: 'task',
      body: '子任务：补齐签名脚本',
      assignees: [b.id],
      replyToId: parent.id,
      requestId: 's-1',
    }, 'human')).message
    await sleep(5)
    const bReply = (await groups.send(b, group.id, {
      kind: 'message',
      body: '我先起了一版脚本',
      replyToId: sub.id,
      fromAgent: 'codex',
      requestId: 'sr-1',
    }, 'agent')).message
    await sleep(5)
    const aFollow = (await groups.send(a, group.id, {
      kind: 'message',
      body: '脚本里还要加一下时间戳校验',
      replyToId: bReply.id,
      fromAgent: 'claude',
      requestId: 'sr-2',
    }, 'agent')).message
    const bRow = (await groups.list(b)).groups.find(g => g.id === group.id)
    expect(bRow.remind).toMatchObject({
      kind: 'task',
      key: `m${aFollow.seq}`,
      from: '李小明',
      snippet: '脚本里还要加一下时间戳校验',
      thread: `task:${parent.id}`,
      messageId: aFollow.id,
      seq: aFollow.seq,
    })

    // 3. 管理员/发起人结项子任务并写验收说明，父任务负责人 c 的提醒应署名发起人李小明而非被指派人 Casey
    await sleep(10)
    await groups.mutate(a, group.id, sub.id, 'settle', { outcome: 'done', note: '发起人验收通过', requestId: 'settle-sub' }, 'human')
    const cRowAfterSettle = (await groups.list(c)).groups.find(g => g.id === group.id)
    expect(cRowAfterSettle.remind).toMatchObject({
      kind: 'task',
      from: '李小明',
      snippet: '发起人验收通过',
      thread: `task:${parent.id}`,
      messageId: sub.id,
    })

    // 4. 只传附件、备注留空的进度状态保留，摘要为「发来附件」
    await sleep(10)
    const task2 = (await groups.send(a, group.id, {
      kind: 'task',
      body: '附件进度任务',
      assignees: [b.id, c.id],
      requestId: 'att-t1',
    }, 'human')).message
    await sleep(10)
    const fileId = 'f'.repeat(32)
    await groups.remember(c.id, fileId)
    await groups.mutate(c, group.id, task2.id, 'state', {
      state: 'working',
      note: '',
      attachments: [{ fileId }],
      requestId: 'att-st1',
    }, 'human')
    const bAttRow = (await groups.list(b)).groups.find(g => g.id === group.id)
    expect(bAttRow.remind).toMatchObject({
      kind: 'task',
      from: '小安',
      snippet: '发来附件',
      thread: `task:${task2.id}`,
      messageId: task2.id,
    })

    // 5. 子任务中间回复被撤回后，后续未撤回回复仍不断链归属到子任务；结项后追加指派重开不把管理员验收说明冒名原负责人
    await sleep(10)
    await groups.mutate(b, group.id, bReply.id, 'recall', {}, 'human')
    const subReopen = await groups.mutate(a, group.id, sub.id, 'assignees', { add: [c.id], cancel: [] }, 'human')
    expect(subReopen.message.task.open).toBeGreaterThan(0)
    const cReopenRow = (await groups.list(c)).groups.find(g => g.id === group.id)
    expect(cReopenRow.remind.from).not.toBe('Casey')
  })
})
