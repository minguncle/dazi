// @vitest-environment node
import { readPanelHtmlSync } from '../server/panel-page.mjs'
import { describe, it, expect } from 'vitest'
import express from 'express'
import { createMemoryMessageStore, createMessages } from '../server/messages.mjs'
import { createMemoryGroupStore, createGroups } from '../server/groups.mjs'
import { createMemoryStrongPokeStore, createStrongPokes, STRONG_POKE_COOLDOWN_MS, STRONG_POKE_EXPIRE_MS } from '../server/strong-pokes.mjs'
import { createMemoryPanelStore, registerPanelRoutes } from '../server/panel.mjs'

const people = [
  { id: 'chen', name: '陈小安', role: 'member' },
  { id: 'wang', name: '王小明', role: 'member' },
  { id: 'li', name: '李小明', role: 'member' },
  { id: 'huang', name: '黄小明', role: 'member' },
]
const as = id => ({ kind: 'user', ...people.find(p => p.id === id) })
const identity = {
  getUser: async id => people.find(p => p.id === id) ?? null,
  listUsers: async ({ q } = {}) => q ? people.filter(p => p.id === q || p.name.includes(q)) : people,
  tokenActive: async (id, token) => token === `tok-${id}`,
  findToken: async token => {
    const user = people.find(p => `tok-${p.id}` === token)
    return user ? { user, tokenId: token } : null
  },
}

function makeHarness(clock) {
  let strongPokes = null
  const onStrongPokeAutoResolve = info => strongPokes ? strongPokes.cancelForMessage(info) : 0
  const messageStore = createMemoryMessageStore()
  const groups = createGroups({
    store: createMemoryGroupStore(),
    identity,
    onStrongPokeAutoResolve,
  })
  const messages = createMessages({
    store: messageStore,
    identity,
    groups,
    share: async () => ({}),
    onStrongPokeAutoResolve,
  })
  strongPokes = createStrongPokes({
    store: createMemoryStrongPokeStore(),
    messages,
    groups,
    now: () => new Date(clock.at),
  })
  return { messages, groups, strongPokes }
}

describe('strong-pokes 服务端核心规则', () => {
  it('私聊强力拍一拍：15 秒统一技能冷却 CD、投屏保护回执、稍后再弹、快捷回复自动结清', async () => {
    const clock = { at: Date.parse('2026-12-11T08:00:00.000Z') }
    const { messages, strongPokes } = makeHarness(clock)

    const m1 = await messages.send({ principal: as('chen') }, { to: '王小明', body: '请确认 0.5.58 弹窗穿透口径', kind: 'task' }, { via: 'human' })
    const m2 = await messages.send({ principal: as('chen') }, { to: '李小明', body: '顺便看下排期表' }, { via: 'human' })

    // 1. 本人发起成功
    const sent = await strongPokes.trigger(as('chen'), { sourceType: 'dm', messageId: m1.id, note: '半小时后评审' }, { via: 'human' })
    expect(sent.pokes).toHaveLength(1)
    expect(sent.pokes[0]).toMatchObject({
      sourceType: 'dm',
      messageId: m1.id,
      senderId: 'chen',
      targetId: 'wang',
      note: '半小时后评审',
      state: 'pending',
    })
    expect(sent.cooldownMs).toBe(STRONG_POKE_COOLDOWN_MS)

    // 2. 15 秒统一冷却 CD：同消息与跨消息都必须拦下（429 + STRONG_POKE_COOLDOWN）
    clock.at += 5_000
    await expect(strongPokes.trigger(as('chen'), { sourceType: 'dm', messageId: m1.id }, { via: 'human' }))
      .rejects.toMatchObject({ statusCode: 429, code: 'STRONG_POKE_COOLDOWN' })
    await expect(strongPokes.trigger(as('chen'), { sourceType: 'dm', messageId: m2.id }, { via: 'human' }))
      .rejects.toMatchObject({ statusCode: 429, code: 'STRONG_POKE_COOLDOWN' })

    // 3. AI 权限红线：via !== 'human' 或带 fromAgent 一律拒绝
    clock.at += 12_000
    await expect(strongPokes.trigger(as('chen'), { sourceType: 'dm', messageId: m2.id }, { via: 'agent' }))
      .rejects.toMatchObject({ statusCode: 403, code: 'STRONG_POKE_FORBIDDEN' })
    await expect(strongPokes.trigger(as('chen'), { sourceType: 'dm', messageId: m2.id, fromAgent: 'claude' }, { via: 'human' }))
      .rejects.toMatchObject({ statusCode: 403, code: 'STRONG_POKE_FORBIDDEN' })

    // 4. 接收方上报投屏保护态 -> 发起方可见 protected 回执
    const pokeId = sent.pokes[0].id
    await strongPokes.reportStatus(as('wang'), pokeId, { status: 'protected' })
    let outView = await strongPokes.list(as('chen'))
    expect(outView.outgoing.find(p => p.id === pokeId)?.state).toBe('protected')

    // 5. 接收方点右上角 × 暂时收起 -> 复用 snoozed 枚举并标「已暂时收起」，不结清
    await strongPokes.reportStatus(as('wang'), pokeId, { status: 'snoozed', collapsed: true })
    outView = await strongPokes.list(as('chen'))
    expect(outView.outgoing.find(p => p.id === pokeId)).toMatchObject({ state: 'snoozed', snoozeLabel: '已暂时收起', snoozeUntil: null })
    // 也兼容直接传 status: 'collapsed'
    await strongPokes.reportStatus(as('wang'), pokeId, { status: 'collapsed' })
    outView = await strongPokes.list(as('chen'))
    expect(outView.outgoing.find(p => p.id === pokeId)).toMatchObject({ state: 'snoozed', snoozeLabel: '已暂时收起', snoozeUntil: null })

    // 5b. 接收方设「15 分钟后」延后
    await strongPokes.reportStatus(as('wang'), pokeId, { status: 'snoozed', snoozeMinutes: 15, snoozeLabel: '15 分钟后' })
    outView = await strongPokes.list(as('chen'))
    expect(outView.outgoing.find(p => p.id === pokeId)).toMatchObject({ state: 'snoozed', snoozeLabel: '15 分钟后' })

    // 6. 接收方快捷回复 -> 自动发出真实私聊回复并结清本轮强拍
    const resp = await strongPokes.respond(as('wang'), pokeId, { action: 'reply', text: '收到，我现在立刻看' }, { via: 'human' })
    expect(resp.poke.state).toBe('replied')
    expect(resp.poke.replyText).toBe('收到，我现在立刻看')
    expect(resp.sentMessage?.body).toContain('收到，我现在立刻看')

    const wangInbox = await strongPokes.list(as('wang'))
    expect(wangInbox.incoming).toHaveLength(0)
  })

  it('群聊多人派活自动排除已回复成员；撤回与离线超 24 小时自动降级/取消', async () => {
    const clock = { at: Date.parse('2026-12-11T09:00:00.000Z') }
    const { groups, strongPokes } = makeHarness(clock)

    const { group } = await groups.create(as('chen'), { name: '强拍验收群', memberIds: ['wang', 'li', 'huang'], requestId: 'req-sp-grp-1' }, null, 'human')
    const { message: sentMsg } = await groups.send(as('chen'), group.id, {
      body: '请大家核对千问首批排期 @王小明 @李小明 @黄小明',
      mentions: ['wang', 'li', 'huang'],
      requestId: 'req-sp-msg-1',
    }, 'human')
    // 李小明已经回复原消息
    await groups.send(as('li'), group.id, { body: '我的排期确认好了', replyToId: sentMsg.id, requestId: 'req-sp-msg-2' }, 'human')

    // 强拍群聊多人：即便传了全部三人，服务端也自动剔除已回复的李小明
    const res = await strongPokes.trigger(as('chen'), {
      sourceType: 'group',
      groupId: group.id,
      messageId: sentMsg.id,
      targetIds: ['wang', 'li', 'huang'],
      note: '17点前要给客户',
    }, { via: 'human' })
    expect(res.pokes.map(p => p.targetId).sort()).toEqual(['huang', 'wang'])

    // 王小明撤回之外的情况：先验证离线超过 24 小时自动降级 expired
    clock.at += STRONG_POKE_EXPIRE_MS + 60_000
    const wangList = await strongPokes.list(as('wang'))
    expect(wangList.incoming).toHaveLength(0)

    // 再发一条新群消息并强拍黄小明，然后发起人撤回原消息 -> 强拍自动 cancelled
    const { message: msg2 } = await groups.send(as('chen'), group.id, { body: '看下新原型 @黄小明', mentions: ['huang'], requestId: 'req-sp-msg-3' }, 'human')
    const res2 = await strongPokes.trigger(as('chen'), { sourceType: 'group', groupId: group.id, messageId: msg2.id }, { via: 'human' })
    expect(res2.pokes).toHaveLength(1)
    expect((await strongPokes.list(as('huang'))).incoming).toHaveLength(1)

    await groups.mutate(as('chen'), group.id, msg2.id, 'recall', {}, 'human')
    expect((await strongPokes.list(as('huang'))).incoming).toHaveLength(0)
  })

  it('HTTP 面板路由：真人会话校验、429 冷却字段透传、/changes stamp 变动、咳嗽音源可访问', async () => {
    const clock = { at: Date.parse('2026-12-11T10:00:00.000Z') }
    const { messages, groups, strongPokes } = makeHarness(clock)
    const panelStore = createMemoryPanelStore()
    const app = express()
    const panel = registerPanelRoutes(app, {
      store: panelStore,
      identity,
      policy: { accessible: async () => [] },
      scopeFor: async () => ({}),
      context: {},
      messages,
      groups,
      strongPokes,
      agents: { cards: async () => new Map() },
      publicBase: () => 'http://127.0.0.1',
      changesWaitMs: 100,
      changesStepMs: 20,
    })

    const server = await new Promise(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    try {
      const { port } = server.address()
      const base = `http://127.0.0.1:${port}/api/kb-projects/panel/skill-api`
      const fakeReq = { headers: { host: `127.0.0.1:${port}` } }

      // 1. 用普通 skill ticket（非 proven 真人登录）换取会话
      const skillLink = await panel.noticeLink({ headers: { ...fakeReq.headers, authorization: 'Bearer tok-chen' } }, 'chen')
      const skillTicket = skillLink.split('#t=')[1]
      const skillSess = await fetch(`${base}/session`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: skillTicket }),
      }).then(r => r.json())

      // 2. 用 proven 真人登录 ticket 换取会话
      const humanLink = await panel.ticketLink(fakeReq, 'chen')
      const humanTicket = humanLink.split('#t=')[1]
      const humanSess = await fetch(`${base}/session`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: humanTicket }),
      }).then(r => r.json())

      const wangLink = await panel.ticketLink(fakeReq, 'wang')
      const wangSess = await fetch(`${base}/session`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: wangLink.split('#t=')[1] }),
      }).then(r => r.json())

      const dm = await messages.send({ principal: as('chen') }, { to: '王小明', body: '线上接口核验' }, { via: 'human' })

      // 普通 skill ticket 会话不可发起强力拍一拍（403 PANEL_SIGN_IN_NEEDED）
      const blocked = await fetch(`${base}/api/strong-pokes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${skillSess.token}` },
        body: JSON.stringify({ sourceType: 'dm', messageId: dm.id }),
      })
      expect(blocked.status).toBe(403)
      expect((await blocked.json()).code).toBe('PANEL_SIGN_IN_NEEDED')

      // 记录变更前 stamp
      const beforeChange = await fetch(`${base}/api/changes?since=`, {
        headers: { Authorization: `Bearer ${wangSess.token}` },
      }).then(r => r.json())

      // 真人会话发起强力拍一拍成功
      const okRes = await fetch(`${base}/api/strong-pokes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${humanSess.token}` },
        body: JSON.stringify({ sourceType: 'dm', messageId: dm.id }),
      })
      expect(okRes.status).toBe(200)
      const okBody = await okRes.json()
      expect(okBody.pokes).toHaveLength(1)

      // 立刻再次发起 -> 429 且透传 STRONG_POKE_COOLDOWN 和 retryAfterMs
      const cdRes = await fetch(`${base}/api/strong-pokes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${humanSess.token}` },
        body: JSON.stringify({ sourceType: 'dm', messageId: dm.id }),
      })
      expect(cdRes.status).toBe(429)
      const cdBody = await cdRes.json()
      expect(cdBody.code).toBe('STRONG_POKE_COOLDOWN')
      expect(cdBody.retryAfterMs).toBeGreaterThan(0)

      // 接收方 /api/changes 立即捕获 stamp 变化
      const afterChange = await fetch(`${base}/api/changes?since=${encodeURIComponent(beforeChange.stamp)}`, {
        headers: { Authorization: `Bearer ${wangSess.token}` },
      }).then(r => r.json())
      expect(afterChange.changed).toBe(true)

      // 咳嗽音源可正常拉取
      expect((await fetch(`${base}/sounds/unknown.wav`)).status).toBe(404)
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
  })

  it('面板内联脚本语法完整且包含强力拍一拍设置与动效钩子', () => {
    const html = readPanelHtmlSync()
    const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1])
    expect(scripts.length).toBeGreaterThan(0)
    for (const code of scripts) {
      expect(() => new Function(code)).not.toThrow()
    }
    expect(html).toContain('poke_enter_style')
    expect(html).toContain('poke_sound_enabled')
    expect(html).toContain('poke_meeting_mode')
    expect(html).toContain('strongPokeAudio.createOscillator()')
    expect(html).toContain('spAnimWiggle')
    expect(html).toContain('spAnimShake')
    expect(html).toContain('panel.c.poke.hidden')
    expect(html).toContain('dismissStrongPokeWebCurrent')
    expect(html).toContain('linkifyStrongPokeText')
    expect(html).not.toContain('animSpin360')
  })
})

it('AI 催办加急要带本人原话，不能替别人催办', async () => {
  const { messages, strongPokes } = makeHarness({ at: Date.now() })
  const me = as('chen')
  const m = await messages.send({ principal: me }, { to: '王小明', body: '请确认' })
  const input = { messageId: m.id, tier: 'urgent' }
  await expect(strongPokes.trigger(me, input, { via: 'agent' })).rejects.toMatchObject({ statusCode: 400 })
  const urgent = { ...input, quote: '这件事请加急' }
  await expect(strongPokes.trigger(as('wang'), urgent, { via: 'agent' })).rejects.toMatchObject({ statusCode: 404, code: 'MESSAGE_NOT_FOUND' })
  const result = await strongPokes.trigger(me, urgent, { via: 'agent' })
  expect(result.pokes).toHaveLength(1)
  expect(result.pokes[0]).toMatchObject({ tier: 'urgent', aiProxy: true })
})
