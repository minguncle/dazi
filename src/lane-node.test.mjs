// @vitest-environment node
import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { t } from '../server/i18n/index.mjs'
import { classifyNode, nodeLabels } from '../server/lane-node.mjs'
import { createMemoryGroupStore, createGroups } from '../server/groups.mjs'

const { messages } = JSON.parse(await readFile(new URL('./fixtures/lane-node-sample.json', import.meta.url)))
const users = ['giver', 'worker', 'peer'].map(id => ({ kind: 'user', id, name: id, locale: 'zh-CN' }))
const [giver, worker, peer] = users
async function setup() {
  const groups = createGroups({ store: createMemoryGroupStore(), identity: { getUser: async id => users.find(p => p.id === id) } })
  const { group } = await groups.create(giver, { name: '核对分类', memberIds: [worker.id, peer.id] })
  let request = 0
  const send = (who, input, via = 'agent') => groups.send(who, group.id, { requestId: String(++request), ...input }, via).then(r => r.message)
  const detail = who => groups.detail(who, group.id, { peek: '1' })
  return { groups, id: group.id, send, detail }
}

it('逐条核对历史与新消息的节点、三人的未读、左栏时间和预览', async () => {
  const { groups, id, detail } = await setup()
  const unread = { giver: 0, worker: 0, peer: 0 }
  let latest
  for (const msg of messages) {
    expect(classifyNode(msg).node, msg.body).toBe(msg.expected.node)
    await groups.goalTransaction(giver, id, async ({ d, notify, changed }) => {
      const marks = { ...msg.marks, by: msg.by, lane: msg.lane, say: msg.say, call: msg.seatCall,
        own: msg.ownTalk, verdict: msg.verdict, humanNotice: msg.humanNotice, forPeople: msg.forPeople,
        reportMeta: msg.reportMeta, card: msg.card, nudge: msg.nudge, goalWhat: msg.goalWhat, goalEvent: msg.goalEvent, thread: msg.thread }
      const m = { id: msg.id, group_id: id, from_id: msg.fromId, from_name: msg.from, from_agent: msg.fromAgent, seq: ++d.group.last_seq,
        kind: msg.kind, reply_to_id: msg.replyToId, created_at: new Date(msg.sentAt), recalled_at: msg.recalled ? new Date(msg.sentAt) : null,
        body: msg.body, mentions_json: msg.mentions, marks_json: marks, attachments_json: msg.attachments || [] }
      d.messages.push(m)
      for (const p of msg.task?.people || []) {
        d.states.push({ message_id: msg.id, user_id: p.id, state: 'working', agent: '', attachments_json: [], updated_at: m.created_at })
        notify(m, p.id, 'task')
      }
      for (const p of msg.mentions.filter(p => !p.agents?.length)) notify(m, p.id, 'mention')
      if (msg.replyToId && ['stuck','deliver','decline'].includes(classifyNode(m).node) && msg.fromId === worker.id) notify(m, giver.id, 'outcome')
      changed()
    })
    // 12-08 起左栏时间跟最新一条真消息走：只有撤回、上下线、催办、跟自己 AI 的私下商量、干活中途的进度回报不算
    const noise = msg.recalled || msg.ownTalk || msg.marks?.own || msg.nudge || ['join', 'leave', 'offline'].includes(msg.goalWhat) ||
      (msg.kind === 'report' && msg.expected.node === 'process')
    if (!noise) latest = msg
    for (const who of users) {
      if (msg.expected.readers.includes(who.id)) unread[who.id]++
      const row = (await groups.list(who)).groups.find(row => row.id === id)
      expect(row.unread, msg.id + ' / ' + who.id).toBe(unread[who.id])
      expect(+new Date(row.lastAt), msg.body).toBe(Date.parse(latest.sentAt))
      let label = t('zh-CN', nodeLabels[latest.expected.node])
      if (latest.expected.node === 'ask' && who.id !== latest.fromId) label = '等' + latest.from + '定'
      if (latest.expected.node === 'decline') label = latest.marks?.laneAction === 'cancel' || latest.reportMeta?.state === 'cancelled' ? '取消' : '拒单'
      const prefix = latest.expected.node === 'process' ? '' : (latest.fromAgent ? 'Codex' : latest.from) + ' ' + label + '：'
      expect(row.lastSnippet).toBe(prefix + (latest.say || latest.body))
    }
    expect((await detail(peer)).messages.at(-1).marks.node).toBe(msg.expected.node)
  }
})

it('普通交付、个人收起、再次轮到我、跨端看过与人工验收共用实际写入口', async () => {
  const { groups, id, send, detail } = await setup()
  const task = await send(giver, { kind: 'task', assignees: ['worker'], body: '核对口径' }, 'human')
  const deliver = await send(worker, { replyToId: task.id, body: '表格可用', deliver: true, fromAgent: 'codex' })
  expect(deliver.marks.node).toBe('deliver')
  expect((await detail(giver)).group.unread).toBe(1)
  expect((await detail(peer)).group.unread).toBe(0)
  await groups.dismissLane(giver, id, { threadId: task.thread, scope: 'self', throughSeq: deliver.seq }, 'human')
  expect((await detail(peer)).laneDismissed).toEqual({})
  await send(worker, { replyToId: task.id, body: '还在整理' })
  expect((await detail(giver)).laneDismissed[task.thread]).toBeTruthy()
  await send(worker, { replyToId: task.id, body: '请核对', mentions: [giver.id] })
  expect((await detail(giver)).laneDismissed[task.thread]).toBeUndefined()
  const stale = await groups.dismissLane(giver, id, { threadId: task.thread, scope: 'self', throughSeq: deliver.seq }, 'human')
  expect(stale).toMatchObject({ on: false, resurfaced: true })
  expect((await detail(giver)).laneDismissed[task.thread]).toBeUndefined()
  const middle = { threadId: task.thread, lineKey: 'worker|codex', view: 'hidden', seq: deliver.seq, lineAt: +new Date(deliver.sentAt) }
  await groups.updateLaneViews(giver, id, { middle, seen: { [task.thread]: middle.lineAt } }, 'human')
  await groups.updateLaneViews(giver, id, { seen: { [task.thread]: 1 } }, 'human')
  expect((await detail(giver)).laneViews.seen[task.thread]).toBe(middle.lineAt)
  expect((await detail(giver)).laneViews.middle[task.thread + ':worker|codex'].view).toBe('hidden')
  expect((await detail(peer)).laneViews.middle).toEqual({})
  const action = { action: 'accept', threadId: task.thread, messageId: deliver.id, requestId: 'decision' }
  await expect(groups.laneAction(giver, id, action, 'agent')).rejects.toMatchObject({ statusCode: 403 })
  await expect(groups.laneAction(peer, id, action, 'human')).rejects.toMatchObject({ statusCode: 403 })
  const first = await groups.laneAction(giver, id, action, 'human')
  expect((await groups.laneAction(giver, id, action, 'human')).message.id).toBe(first.message.id)
  const ended = await detail(peer)
  expect(ended.messages.slice(-2).map(m => m.marks.node)).toEqual(['accept','close'])
  expect(ended.messages.filter(m => m.marks.node === 'close')).toHaveLength(1)
  expect(ended.messages.find(m => m.id === task.id).task.open).toBe(0)
})

it('退回正式回报后执行人能用原任务再交，老版本与旁观者不能收尾新版', async () => {
  const { groups,id,send,detail } = await setup()
  const task = await send(giver, { kind: 'task', assignees: [worker.id], body: '核对工时' }, 'human')
  const report = async (requestId, state, extra = {}) => groups.mutate(worker,id,task.id,'state',
    { requestId, state, fromAgent: 'codex', note: requestId, ...extra }, 'agent')
  await report('waiting','working',{ stuck: true })
  await report('waiting','working',{ stuck: true })
  expect((await detail(peer)).messages.filter(m => m.marks.node === 'stuck')).toHaveLength(1)
  await report('first','done',{ deliver: true })
  const first = (await detail(peer)).messages.at(-1)
  const action = (who, type, target, req) => groups.laneAction(who,id,
    { action: type, messageId: target, threadId: task.thread, requestId: req }, 'human')
  await action(giver,'return',first.id,'please-revise')
  await report('second','done')
  const second = (await detail(peer)).messages.at(-1)
  expect(second.marks.node).toBe('deliver')
  await expect(action(giver,'accept',first.id,'stale')).rejects.toMatchObject({ statusCode: 409 })
  await expect(action(peer,'cancel',undefined,'peer-cancel')).rejects.toMatchObject({ statusCode: 403 })
  await expect(action({ ...giver, inPerson: false },'accept',second.id,'ai-token')).rejects.toMatchObject({ statusCode: 403 })
  await action(giver,'accept',second.id,'finish')
  expect((await detail(peer)).messages.map(m => m.marks.node)).toEqual(['assign','stuck','deliver','return','deliver','accept','close'])
})

it('跨页读群仍有文本交付、各版节点和完整的单件时间线', async () => {
  const { groups,id,send } = await setup()
  const root = await send(giver,{ body:'查预算', kind:'task', assignees: [worker.id] },'human')
  const result = await send(worker,{ body:'第一版', deliver:true, replyToId:root.id })
  for (let i=0;i<6;i++) await send(worker,{ body:'核对行号', replyToId:result.id })
  await send(worker,{ body:'另一件事情' })
  await send(worker,{ body:'这也无关' })
  const page = await groups.detail(peer,id,{ peek:'1',limit:2,lanes:'1' },'human')
  expect(page.messages.map(m => m.marks.node)).toEqual(['process','process'])
  expect(page.laneSnapshot.some(m => m.id === result.id && m.marks.node === 'deliver')).toBe(true)
  const timeline = await groups.laneHistory(peer,id,root.thread)
  expect(timeline.messages.map(m => m.seq)).toEqual(Array.from({length:8},(_,i) => i+1))
})
