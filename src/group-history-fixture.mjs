import { expect } from 'vitest'
import { randomUUID } from 'node:crypto'

// Exercise the same history through both stores; the SQL test also meters the detail read.
export async function checkGroupHistory(writer, reader, [owner, mentioned, assignee], measure = read => read()) {
  const { group: { id } } = await writer.create(owner, { name: '长期协作', memberIds: [mentioned.id, assignee.id] })
  const send = input => writer.send(owner, id, { body: '进度', requestId: randomUUID(), ...input })
  const fileId = '2'.repeat(32)
  const uri = '共享资料'
  await writer.remember(owner.id, fileId)
  const original = await send({ attachments: [{ fileId }, { uri }] })
  for (let i = 1; i < 300; i++) await send({})
  const { message: task } = await send({ kind: 'task', assignees: [assignee.id], mentions: [mentioned.id] })
  for (let i = 0; i < 60; i++) await send({})

  const sidebar = (await reader.list(mentioned)).groups.find(g => g.id === id)
  expect(sidebar).toMatchObject({ unread: 361, mentions: 1, openTotal: 1 })
  expect((await reader.inbox(mentioned, { unread: true })).map(m => m.id)).toContain(task.id)
  // 本人在面板里翻到最新一页才算读了（AI 从命令行读不算，口径第 36 条）。
  const page = await measure(() => reader.detail(mentioned, id, {}, 'human'))
  expect(page.messages).toHaveLength(50)
  expect(page.hasMore).toBe(true)
  expect(page.messages[0].seq).toBe(312)
  expect(page.openTasks.map(m => m.id)).toEqual([task.id])
  expect(page.group).toMatchObject({ unread: 0, mentions: 0 })
  const earlier = await reader.detail(mentioned, id, { before: page.messages[0].seq })
  expect(earlier.messages.map(m => m.seq)).toEqual(Array.from({ length: 50 }, (_, i) => 262 + i))
  expect(earlier.messages.find(m => m.id === task.id).task.people).toEqual([
    expect.objectContaining({ id: assignee.id, state: 'unread' }),
  ])
  expect((await reader.inbox(assignee, { unread: true })).map(m => m.id)).toContain(task.id)
  expect(await reader.file(mentioned, id, fileId)).toHaveProperty('name')
  expect(await reader.file(mentioned, id, fileId, { messageId: original.message.id, checkOnly: true })).toBe(true)
  expect(await reader.entry(mentioned, id, original.message.id, uri)).toHaveProperty('content')

  // While working there is only a state row, without a report message to look up by file id.
  const resultFile = '3'.repeat(32)
  await writer.remember(assignee.id, resultFile)
  await writer.mutate(assignee, id, task.id, 'state', {
    state: 'working', requestId: randomUUID(), attachments: [{ fileId: resultFile }, { uri: '回报资料' }],
  })
  expect(await reader.file(mentioned, id, resultFile)).toHaveProperty('name')
  expect(await reader.entry(mentioned, id, task.id, '回报资料')).toHaveProperty('content')
}
