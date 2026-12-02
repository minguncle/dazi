// @vitest-environment node
import { testDatabase } from './test/mysql-database.mjs'
import { it, expect } from 'vitest'
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { randomBytes } from 'node:crypto'
import { createGroupMembers, createGroupMessageFileSource, createMessageFileIndexStore, createMessageFileSources, migrateMessageFileIndex, MESSAGE_FILE_LEASE_MS } from '../server/message-file-index.mjs'
import { migrateMessages } from '../server/messages.mjs'
import { migrateGroups } from '../server/groups.mjs'
import { migrateIdentity } from '../server/identity-store.mjs'

it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('keeps the files of messages in MySQL: people of several messages end up on one row, one instance holds a file at a time, the sweep pages through real messages', async () => {
  if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
  const options = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const database = testDatabase('message_file_index_test')
  const admin = await mysql.createConnection(options)
  let pool
  try {
    await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`)
    pool = mysql.createPool({ ...options, database, connectionLimit: 8 })
    await migrateMessages(pool)
    await migrateGroups(pool)
    // Twice, as two instances starting together would: the tables and the two indexes on kb_messages are there once.
    await Promise.all([migrateMessageFileIndex(pool), migrateMessageFileIndex(pool)])
    await migrateMessageFileIndex(pool)
    const [indexes] = await pool.query("SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? AND INDEX_NAME IN ('idx_kb_messages_created','idx_kb_messages_outcome','idx_kb_group_messages_created','idx_kb_message_file_index_last') GROUP BY INDEX_NAME", [database])
    expect(indexes.map(row => row.INDEX_NAME).sort()).toEqual(['idx_kb_group_messages_created', 'idx_kb_message_file_index_last', 'idx_kb_messages_created', 'idx_kb_messages_outcome'])
    const store = createMessageFileIndexStore(pool)
    const lin = { id: 'u-lin', name: '王小明' }, fileId = 'a'.repeat(32), other = 'b'.repeat(32)
    const people = n => ({ id: `u-${n}`, name: `同事${n}` })
    const state = async id => (await pool.query('SELECT state, error, tries, claim, uri FROM kb_message_file_index WHERE file_id=?', [id]))[0][0]
    const first = new Date('2026-11-23T01:00:00Z')
    // Six messages carrying one file, read at the same moment: every recipient is kept.
    await Promise.all([1, 2, 3, 4, 5, 6].map(n => store.want({ fileId, sender: lin, note: n === 1 ? '第一条的说明' : '', sentAt: first, people: [people(n)] })))
    await store.want({ fileId: other, sender: lin, note: '更早的一份', sentAt: new Date('2026-11-22T01:00:00Z'), people: [] })
    // Each file that is due is taken by exactly one of several instances asking at once.
    const takes = (await Promise.all([1, 2, 3, 4].map(() => store.next()))).filter(Boolean)
    expect(takes.map(row => row.fileId).sort()).toEqual([fileId, other].sort())
    const older = takes.find(row => row.fileId === other), row = takes.find(row => row.fileId === fileId)
    expect(older).toMatchObject({ senderId: 'u-lin', senderName: '王小明', state: 'running', tries: 0, wanted: [], shared: [], note: '更早的一份' })
    expect(row.wanted.map(p => p.id).sort()).toEqual(['u-1', 'u-2', 'u-3', 'u-4', 'u-5', 'u-6'])
    expect(await store.next()).toBeNull()
    // Only its holder writes to a file that is held.
    expect(await store.save(fileId, 'not-the-holder00', { uri: 'viking://resources/wrong' })).toBe(false)
    expect(await store.finish(fileId, 'not-the-holder00', { state: 'done' }, row.wanted)).toBe(false)
    expect(await store.save(fileId, row.claim, { uri: 'viking://resources/x', shared: ['u-1'] })).toBe(true)
    expect(await store.finish(other, older.claim, { state: 'unsupported', error: '这种文件转不出文字' }, older.wanted)).toBe(true)
    // Put off after a failure: not due until its time.
    expect(await store.finish(fileId, row.claim, { state: 'pending', tries: 1, error: '搭伙存储暂时没响应', nextAt: new Date(Date.now() + 60_000) }, row.wanted)).toBe(true)
    expect(await store.next()).toBeNull()
    await pool.query('UPDATE kb_message_file_index SET next_at=? WHERE file_id=?', [new Date(Date.now() - 1000), fileId])
    const again = await store.next()
    expect(again).toMatchObject({ fileId, uri: 'viking://resources/x', shared: ['u-1'], tries: 1 })
    // Someone is added while it is held: ending it as done leaves it due again, for that person.
    await store.want({ fileId, sender: lin, note: '后来的说明', sentAt: new Date('2026-11-23T05:00:00Z'), people: [people(7)] })
    expect(await store.finish(fileId, again.claim, { state: 'done', error: null, shared: again.wanted.map(p => p.id) }, again.wanted)).toBe(true)
    expect(await state(fileId)).toMatchObject({ state: 'pending', claim: null })
    const third = await store.next()
    expect(third.wanted.map(p => p.id)).toContain('u-7')
    expect(third.note).toBe('第一条的说明')
    expect(await store.finish(fileId, third.claim, { state: 'done', error: null, shared: third.wanted.map(p => p.id) }, third.wanted)).toBe(true)
    expect(await state(fileId)).toMatchObject({ state: 'done', claim: null, error: null, uri: 'viking://resources/x' })
    // The same people again change nothing; someone new makes it due again, to be shared only.
    await store.want({ fileId, sender: lin, note: '', sentAt: new Date('2026-11-23T06:00:00Z'), people: [people(1)] })
    expect(await store.next()).toBeNull()
    await store.want({ fileId, sender: lin, note: '', sentAt: new Date('2026-11-23T06:30:00Z'), people: [people(8)] })
    const fourth = await store.next()
    expect(fourth).toMatchObject({ fileId, uri: 'viking://resources/x', tries: 0 })
    // A holder that went away: after the time a file may be held, another instance takes it over; the first can no longer end it.
    expect(await store.next()).toBeNull()
    await pool.query('UPDATE kb_message_file_index SET updated_at=? WHERE file_id=?', [new Date(Date.now() - MESSAGE_FILE_LEASE_MS - 60_000), fileId])
    const taken = await store.next()
    expect(taken.fileId).toBe(fileId)
    expect(taken.claim).not.toBe(fourth.claim)
    expect(await store.finish(fileId, fourth.claim, { state: 'failed', tries: 5, error: '太晚了' }, fourth.wanted)).toBe(false)
    expect(await store.finish(fileId, taken.claim, { state: 'failed', tries: 5, error: '试了五次' }, taken.wanted)).toBe(true)
    // What failed, or was skipped, starts over only when a later message carries the file, or one to someone new; one read again does not.
    await store.want({ fileId, sender: lin, note: '', sentAt: new Date('2026-11-23T06:30:00Z'), people: [people(8)] })
    expect(await state(fileId)).toMatchObject({ state: 'failed', tries: 5 })
    await store.want({ fileId, sender: lin, note: '', sentAt: new Date('2026-11-23T07:00:00Z'), people: [people(8)] })
    expect(await state(fileId)).toMatchObject({ state: 'pending', tries: 0, error: null })
    // A kind of file no text can be made of stays that way whoever it is sent to next.
    await store.want({ fileId: other, sender: lin, note: '', sentAt: new Date(), people: [people(9)] })
    expect(await state(other)).toMatchObject({ state: 'unsupported', error: '这种文件转不出文字' })
    // Where the sweep got to: it only moves forward.
    expect(await store.cursor('sent')).toBeNull()
    await store.setCursor('sent', new Date('2026-11-23T02:00:00.456Z'), 'message-in-the-middle')
    expect(await store.cursor('sent')).toEqual({ at: new Date('2026-11-23T02:00:00.456Z'), id: 'message-in-the-middle' })
    // An earlier time changes neither the time nor the message it stopped at.
    await store.setCursor('sent', new Date('2026-11-23T01:00:00.123Z'), 'an-older-one')
    expect(await store.cursor('sent')).toEqual({ at: new Date('2026-11-23T02:00:00.456Z'), id: 'message-in-the-middle' })
    // The same moment, the end reached: the message is forgotten.
    await store.setCursor('sent', new Date('2026-11-23T02:00:00.456Z'))
    expect(await store.cursor('sent')).toEqual({ at: new Date('2026-11-23T02:00:00.456Z'), id: '' })
    // Read from the messages table itself: five messages in one millisecond, three to a page.
    const at = new Date('2026-11-23T03:00:00.000Z'), ids = ['a', 'b', 'c', 'd', 'e'].map(c => `${c.repeat(8)}-1111-4111-8111-111111111111`)
    for (const [n, messageId] of ids.entries()) {
      await pool.query('INSERT INTO kb_messages (id, from_id, from_name, to_id, to_name, body, attachments_json, created_at) VALUES (?,?,?,?,?,?,?,?)',
        [messageId, 'u-lin', '王小明', 'u-1', '同事1', `第 ${n + 1} 条`, JSON.stringify(n === 1 ? [{ uri: 'viking://resources/y', fileId }] : [{ fileId, fileName: '初稿.docx' }, { uri: 'viking://resources/y' }]), at])
    }
    await pool.query('INSERT INTO kb_messages (id, from_id, from_name, to_id, to_name, body, attachments_json, created_at) VALUES (?,?,?,?,?,?,?,?)',
      ['ffffffff-2222-4222-8222-222222222222', 'u-lin', '王小明', 'u-1', '同事1', '没带文件', JSON.stringify([{ uri: 'viking://resources/z' }]), at])
    await pool.query('UPDATE kb_messages SET outcome=?, outcome_note=?, outcome_at=?, outcome_attachments_json=? WHERE id=?',
      ['done', '改好了', new Date('2026-11-23T04:00:00.000Z'), JSON.stringify([{ fileId: other, fileName: '改后.docx' }]), ids[0]])
    const [sent, answered] = createMessageFileSources(pool)
    const before = new Date(at.getTime() - 1)
    const one = await sent.since(before, '', 3)
    expect(one).toMatchObject({ rows: 3, last: { at, id: ids[2] } })
    // The second of them carries the file by address only: an entry already, left out, though the page counts it.
    expect(one.items.map(item => item.note)).toEqual(['第 1 条', '第 3 条'])
    expect(one.items[0]).toEqual({ at, sender: lin, people: [people(1)], note: '第 1 条', files: [fileId] })
    const two = await sent.since(one.last.at, one.last.id, 3)
    expect(two).toMatchObject({ rows: 2, last: { at, id: ids[4] } })
    expect(two.items.map(item => item.note)).toEqual(['第 4 条', '第 5 条'])
    expect(await sent.since(two.last.at, two.last.id, 3)).toEqual({ rows: 0, last: null, items: [] })
    expect(await answered.since(new Date('2026-11-01T00:00:00Z'), '', 10)).toEqual({ rows: 1, last: { at: new Date('2026-11-23T04:00:00.000Z'), id: ids[0] },
      items: [{ at: new Date('2026-11-23T04:00:00.000Z'), sender: people(1), people: [lin], note: '改好了', files: [other] }] })
    // Group messages: read from their table, the one taken back left out, the group's people asked for once.
    const group = '99999999-9999-4999-8999-999999999999', gat = new Date('2026-11-23T05:00:00.000Z')
    const say = (messageId, seq, attachments, recalled = null) => pool.query('INSERT INTO kb_group_messages (id, group_id, seq, from_id, from_name, kind, body, mentions_json, attachments_json, created_at, recalled_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [messageId, group, seq, 'u-lin', '王小明', 'message', `群里第 ${seq} 条`, '[]', JSON.stringify(attachments), gat, recalled])
    await say('aaaaaaaa-3333-4333-8333-333333333333', 1, [{ fileId, fileName: '周会.pptx', title: '周会', fileSize: 10 }])
    await say('bbbbbbbb-3333-4333-8333-333333333333', 2, [])
    await say('cccccccc-3333-4333-8333-333333333333', 3, [{ fileId: other, fileName: '撤回的.md', title: '撤回的', fileSize: 10 }], new Date())
    await say('dddddddd-3333-4333-8333-333333333333', 4, [{ uri: 'viking://resources/y', title: '条目' }])
    const asked = []
    const groups = createGroupMessageFileSource(pool, { membersOf: async groupId => { asked.push(groupId); return [lin, people(1), people(2)] } })
    expect(await groups.since(new Date(gat.getTime() - 1), '', 10)).toEqual({ rows: 2, last: { at: gat, id: 'dddddddd-3333-4333-8333-333333333333' },
      items: [{ at: gat, sender: lin, people: [people(1), people(2)], note: '群里第 1 条', files: [fileId] }] })
    expect(asked).toEqual([group])
    // Who is in a group, from the real tables: one who left and one whose account is off are not; a group that is gone has nobody.
    await migrateIdentity(pool)
    const joined = new Date('2026-11-20T00:00:00.000Z')
    for (const [userId, name, disabled] of [['u-lin', '王小明', 0], ['u-1', '同事1', 0], ['u-2', '同事2', 0], ['u-off', '停用的', 1]]) {
      await pool.query('INSERT INTO kb_users (id, name, is_admin, disabled, created_at, last_login_at) VALUES (?,?,?,?,?,?)', [userId, name, 0, disabled, joined, joined])
    }
    const room = (groupId, dissolved = null) => pool.query('INSERT INTO kb_groups (id, name, kind, project_id, purpose, created_by, created_name, created_at, last_seq, rev, dissolved_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [groupId, '周会', 'topic', null, '', 'u-lin', '王小明', joined, 0, 0, dissolved])
    const gone = '88888888-8888-4888-8888-888888888888'
    await room(group)
    await room(gone, new Date())
    for (const [groupId, userId, name, left] of [[group, 'u-lin', '王小明', null], [group, 'u-1', '同事1', null], [group, 'u-2', '同事2', new Date()], [group, 'u-off', '停用的', null], [gone, 'u-lin', '王小明', null]]) {
      await pool.query('INSERT INTO kb_group_members (group_id, user_id, user_name, role, muted, last_read_seq, joined_at, left_at) VALUES (?,?,?,?,?,?,?,?)', [groupId, userId, name, userId === 'u-lin' ? 'owner' : 'member', 0, 0, joined, left])
    }
    const membersOf = createGroupMembers({ pool, projects: async () => [], rosters: async () => new Map() })
    expect(await membersOf(group)).toEqual([people(1), lin])
    expect(await membersOf(gone)).toBeNull()
    expect(await membersOf('77777777-7777-4777-8777-777777777777')).toBeNull()
    // Either end of what is due can be asked for.
    const order = createMessageFileIndexStore(pool), early = randomBytes(16).toString('hex'), late = randomBytes(16).toString('hex')
    await pool.query("UPDATE kb_message_file_index SET state='done'")
    await order.want({ fileId: early, sender: lin, note: '', sentAt: new Date('2026-11-01T00:00:00Z'), people: [people(1)] })
    await order.want({ fileId: late, sender: lin, note: '', sentAt: new Date('2026-11-22T00:00:00Z'), people: [people(1)] })
    expect((await order.next({ oldest: true })).fileId).toBe(early)
    expect((await order.next()).fileId).toBe(late)
  } finally {
    await pool?.end()
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``)
    await admin.end()
  }
}, 120000)
