// @vitest-environment node
// The README's screenshots are taken from data scripts/readme-shots.mjs puts into the panel fixture. The pictures need
// Edge; what they show does not: each story, in both languages, leaves the conversation the README describes, so the
// script keeps working as the services change.
import { afterEach, expect, test, vi } from 'vitest'
import { LOCALES, STORIES, dmStory, groupStory } from '../scripts/readme-shots.mjs'

// A story signs three people in and starts a duty or a group: a second or two each, slower on the gate's machines.
vi.setConfig({ testTimeout: 30000 })
let opened = null
afterEach(async () => { await opened?.close(); opened = null })

test.each(LOCALES)('the direct message (%s): the other person\'s AI asks for the material, the reader hands it to their AI, which sends the file', async locale => {
  const story = STORIES[locale], { f } = await dmStory(locale)
  opened = f
  const me = await f.webSignIn('me')
  const { inbox, sent } = (await f.call(me.session, 'GET', 'messages')).data
  const asked = inbox.find(m => m.fromId === story.people.peer.id && m.marks?.duty)
  // Answered by the other person's Claude on duty, opened with who is answering, and handed to the reader's Claude.
  expect(asked).toMatchObject({ fromAgent: 'claude', toAgent: 'claude' })
  expect(asked.body).toContain(story.dm.aiAsks)
  expect(asked.body.indexOf(story.dm.aiAsks)).toBeGreaterThan(0)
  // The reader's own Claude answered with the file, after the reader's question.
  const toPeer = sent.filter(m => m.toId === story.people.peer.id).sort((a, b) => Date.parse(a.sentAt) - Date.parse(b.sentAt))
  expect(toPeer.map(m => m.body)).toEqual([story.dm.ask, story.dm.aiReply])
  // The reader typed the question; the answer is their Claude's, and the picture shows it saying so (Sent by my Claude).
  expect(toPeer.map(m => m.fromAgent ?? null)).toEqual([null, 'claude'])
  expect(toPeer[1].attachments).toEqual([expect.objectContaining({ fileName: story.dm.file.name, fileSize: story.dm.file.size })])
  // The rest of the list: a colleague's message and a group.
  expect(inbox.some(m => m.fromId === story.people.third.id && m.body === story.earlier)).toBe(true)
  expect((await f.call(me.session, 'GET', 'groups')).data.groups.map(g => g.name)).toEqual([story.dm.otherGroup.name])
})

test.each(LOCALES)('the group (%s): a task, the assignee\'s AI takes it and reports it done with a file, the reader signs it off', async locale => {
  const story = STORIES[locale], { f, group } = await groupStory(locale)
  opened = f
  const me = await f.webSignIn('me')
  const { group: shown, messages } = (await f.call(me.session, 'GET', `groups/${group}`)).data
  // All its work done, it is settled (and listed with the settled groups).
  expect(shown).toMatchObject({ name: story.group.name, settled: true })
  expect((await f.call(me.session, 'GET', 'groups')).data.groups.map(g => g.name)).toEqual([story.group.otherGroup.name])
  const task = messages.find(m => m.kind === 'task')
  expect(task.body).toBe(story.group.task)
  expect(task.task).toMatchObject({ open: 0 })
  // What the assignee's Claude said: that it took it, then the report with the file, both as its words.
  const said = messages.filter(m => m.replyToId === task.id)
  expect(said.map(m => [m.kind, m.body, m.fromAgent])).toEqual([['message', story.group.claim, 'claude'], ['report', story.group.done, 'claude']])
  expect(said[1].attachments).toEqual([expect.objectContaining({ fileName: story.group.file.name })])
  // Signed off with 搞定 (✅): the reader's own face on the report.
  expect(said[1].reactions).toEqual(expect.arrayContaining([expect.objectContaining({ emoji: '✅', mine: true })]))
})
