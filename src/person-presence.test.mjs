// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { createMemoryPersonPresence, recordPresence, presenceMarks } from '../server/person-presence.mjs'
import { createMemoryMessageStore, createMessages } from '../server/messages.mjs'

const user = id => ({ kind: 'user', id, name: id })
const a = user('甲'), b = user('乙'), c = user('丙')
const input = { agent: 'claude', sessionId: 's', query: '仅本人可见' }
const origin = { fromAgent: 'claude', fromSession: 's' }
function fixture() {
  const presence = createMemoryPersonPresence(), notifyReview = vi.fn()
  let time = Date.now()
  const store = createMemoryMessageStore({ presence, now: () => new Date(time) })
  const identity = { listUsers: async ({ q }) => [a,b,c].filter(u => u.id === q) }
  const messages = createMessages({ store, identity, notifyReview })
  const send = (from, to, extra) => messages.send({ principal: from }, { to: to.id, body: '正文', ...extra })
  const record = () => recordPresence(presence, a, input, new Date(time))
  return { messages, store, notifyReview, record, send, advance: ms => { time += ms } }
}

it('只记个人真实输入的时间，排除值守开场、空输入、未知 AI 和空会话', async () => {
  const store = { record: vi.fn() }
  for (const patch of [{ agent: 'unknown' }, { sessionId: '  ' }, { query: ' ' }, { query: null },
    { agent: 'doubao', query: '' }, { query: ' 处理搭子值守事项 123' }]) {
    await recordPresence(store, a, { ...input, ...patch })
  }
  await recordPresence(store, { kind: 'app', id: a.id }, input)
  expect(store.record).not.toHaveBeenCalled()
  await recordPresence(store, a, input)
  expect(store.record).toHaveBeenCalledWith(a.id, 'claude', 's', expect.any(Date))
})

it('Claude 桌面端：钩子带来的宿主会话编号也记一份，AI 用宿主编号发出的消息能认出本人在场', async () => {
  const store = { record: vi.fn() }
  await recordPresence(store, a, { ...input, hostSessionId: 'local_abc' })
  expect(store.record.mock.calls.map(c => c[2])).toEqual(['s', 'local_abc'])
  store.record.mockClear()
  await recordPresence(store, a, { ...input, hostSessionId: 's' })
  expect(store.record.mock.calls.map(c => c[2])).toEqual(['s'])
  const presence = createMemoryPersonPresence(), now = new Date()
  await recordPresence(presence, a, { ...input, hostSessionId: 'local_abc' }, now)
  expect((await presenceMarks(presence, a.id, 'claude', 'local_abc', null, now)).presence.kind).toBe('with')
})

it('按同人同 AI 同会话判定，缺会话才回退，两个下限含等号，老消息不补标', async () => {
  const { send, record, advance, messages } = fixture()
  const old = await send(a,b,origin)
  expect(old.presence).toBeUndefined()
  await record()
  expect((await send(a,b)).presence).toBeUndefined()
  expect((await messages.send({principal:a}, {to:b.id,body:'本人发的',...origin}, {via:'human'})).presence).toBeUndefined()
  expect((await send(a,b,{ fromAgent:'doubao' })).presence).toBeUndefined()
  expect((await send(b,a,origin)).presence).toBeUndefined()
  expect((await send(a,b,origin)).presence.kind).toBe('with')
  expect((await send(a,b,{ ...origin, fromSession:'other' })).presence.kind).toBe('alone')
  advance(1)
  await send(b,a)
  expect((await send(a,b,origin)).presence.kind).toBe('alone')
  await record()
  advance(7200_000)
  expect((await send(a,b,{ fromAgent:'claude' })).presence.kind).toBe('with')
  advance(1)
  expect((await send(a,b,origin)).presence.kind).toBe('alone')
  expect((await messages.sent(a)).find(m => m.id === old.id).presence).toBeUndefined()
  advance(31 * 86400_000)
  expect((await send(a,b,origin)).presence).toBeUndefined()
  expect(await presenceMarks({ latest: async () => { throw Error() } }, a.id, 'claude')).toEqual({})
})

it('值守答过和未答分开，私信只提醒一次，认可绑定本人和这一版正文', async () => {
  const { send, messages, store, notifyReview } = fixture()
  const source = await send(b,a)
  const reply = at => messages.dutyReply(a, { source_id: source.id, owner_answered_at: at },
    { mark: { agent:'claude' }, state:'replied', body:'值守回话' })
  expect((await reply(new Date())).presence.kind).toBe('answered')
  const { id } = await reply(null)
  expect((await messages.inbox(b)).find(m => m.id === id)).toMatchObject({ presence:{ kind:'alone' }, marks:{ duty:{ agent:'claude' } } })
  const act = (who, on) => messages.participation(who, id, on == null ? 'review-ask' : 'endorse', on)
  await expect(act(b,true)).rejects.toThrow()
  await expect(act(a)).rejects.toThrow()
  await expect(act(c)).rejects.toThrow()
  const [first, second] = await Promise.all([act(b), act(b)])
  expect(first.reviewAsk.byId).toBe(b.id)
  expect(second.reviewAsk).toEqual(first.reviewAsk)
  expect(notifyReview).toHaveBeenCalledTimes(1)
  expect(await messages.pendingReviews(a,b.id)).toEqual([{ id, asked:true }])
  expect((await act(a,true)).endorsed.at).toBeTruthy()
  expect(await messages.pendingReviews(a,b.id)).toEqual([])
  await expect(act(b)).rejects.toMatchObject({ code: 'MESSAGE_CONFLICT', statusCode: 409 })
  await expect(act(b,false)).rejects.toThrow()
  expect((await act(a,false)).endorsed).toBeUndefined()
  await act(a,true)
  await store.setCard(id, {}, '改了正文')
  expect((await messages.sent(a)).find(m => m.id === id).endorsed).toBeUndefined()
  expect(await messages.pendingReviews(a,b.id)).toHaveLength(1)
})
