// @vitest-environment node
import { expect, test } from 'vitest'
import { openPanelFixture } from './panel-open-fixture.mjs'

test('history search requires a session and honours the viewer and their deleted messages', async t => {
  const people = { alice: { id: 'alice', name: 'Alice' }, bob: { id: 'bob', name: 'Bob' }, carol: { id: 'carol', name: 'Carol' } }
  const f = await openPanelFixture({ people })
  t.onTestFinished(() => f.close())
  const sessions = {}
  for (const key of Object.keys(people)) sessions[key] = (await f.webSignIn(key)).session
  const as = id => ({ kind: 'user', ...people[id] })
  const { id } = await f.messages.send({ principal: as('alice') }, { to: 'Bob', body: 'April invoice' })
  const search = session => f.call(session, 'POST', 'global-search', { q: 'invoice' })
  expect((await search(null)).status).toBe(401)
  const visible = await search(sessions.bob)
  expect(visible.status).toBe(200)
  expect(visible.data.messages.map(m => m.id)).toContain(id)
  expect((await search(sessions.carol)).data.messages).toEqual([])
  const open = (session, peer) => f.call(session, 'GET', 'messages/peer/' + peer + '?check=' + id)
  expect((await open(sessions.bob, 'alice')).data.checked.id).toBe(id)
  expect((await open(sessions.carol, 'alice')).data.checked).toBeNull()
  await f.messages.remove(as('bob'), id, { mode: 'delete' })
  expect((await open(sessions.bob, 'alice')).data.checked).toBeNull()
  expect((await search(sessions.bob)).data.messages).toEqual([])
  expect((await search(sessions.alice)).data.messages.map(m => m.id)).toContain(id)
})
