// @vitest-environment node
// 应用第二批落库的部分：回调记录表、图片表，以及私信换卡片（卡片和正文一起改）。
import { testDatabase } from './test/mysql-database.mjs'
import { expect, it } from 'vitest'
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { randomBytes, randomUUID } from 'node:crypto'
import { createAppCallbackStore, createAppImageReferences, migrateAppCallbacks } from '../server/app-callbacks.mjs'
import { createAppImageCleanup } from '../server/app-image-cleanup.mjs'
import { createMessageStore, migrateMessages } from '../server/messages.mjs'
import { migrateApps } from '../server/apps.mjs'
import { migrateGroups } from '../server/groups.mjs'

const databaseTest = it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')
async function withDatabase(check) {
  if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
  const options = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const db = testDatabase('app_callbacks_test'), admin = await mysql.createConnection(options), pools = []
  try {
    await admin.query(`CREATE DATABASE ${db} CHARACTER SET utf8mb4`)
    for (let i = 0; i < 2; i++) pools.push(mysql.createPool({ ...options, database: db, connectionLimit: 4 }))
    // Twice over: the migration is run on every start.
    for (const pool of pools) { await migrateAppCallbacks(pool); await migrateMessages(pool); await migrateApps(pool); await migrateGroups(pool) }
    await check(pools)
  } finally {
    await Promise.all(pools.map(pool => pool.end()))
    try { await admin.query(`DROP DATABASE IF EXISTS ${db}`) } finally { await admin.end() }
  }
}

databaseTest('回调记录、图片和换卡片在 MySQL 里跨连接池一致', () => withDatabase(async pools => {
  const first = createAppCallbackStore(pools[0]), second = createAppCallbackStore(pools[1])
  const appId = 'zya_0123456789abcdef', at = new Date('2026-11-30T02:00:00.000Z')
  await first.recordCallback({ id: randomUUID(), appId, type: 'card.action', messageId: randomUUID(), userId: 'u2', userName: '李四', status: 'ok', httpStatus: 200, tookMs: 120, error: null, createdAt: at })
  await first.recordCallback({ id: randomUUID(), appId, type: 'message.reply', messageId: null, userId: null, userName: null, status: 'failed', httpStatus: null, tookMs: 3001, error: '应用没有在限定时间内回答', createdAt: new Date(at.getTime() + 1000) })
  await first.recordCallback({ id: randomUUID(), appId: 'zya_ffffffffffffffff', type: 'card.action', status: 'ok', httpStatus: 200, tookMs: 1, createdAt: at })
  const listed = await second.listCallbacks(appId, 10)
  expect(listed.map(row => [row.type, row.status, row.httpStatus, row.userName, row.error])).toEqual([
    ['message.reply', 'failed', null, null, '应用没有在限定时间内回答'], ['card.action', 'ok', 200, '李四', null]])
  expect(await second.listCallbacks(appId, 1)).toHaveLength(1)

  const image = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(300 * 1024)])
  const id = randomBytes(16).toString('hex')
  await first.addImage({ id, senderId: `app:${appId}`, mime: 'image/png', size: image.length, image, createdAt: at })
  const got = await second.getImage(id)
  expect(got).toMatchObject({ senderId: `app:${appId}`, mime: 'image/png', size: image.length })
  expect(Buffer.from(got.image).equals(image)).toBe(true)
  expect(await second.imageOwner(id)).toBe(`app:${appId}`)
  expect(await second.imageOwner('0'.repeat(32))).toBeNull()
  expect(await second.getImage('0'.repeat(32))).toBeNull()
  expect(await second.countImagesSince(`app:${appId}`, new Date(at.getTime() - 1000))).toBe(1)
  expect(await second.countImagesSince(`app:${appId}`, new Date(at.getTime() + 1000))).toBe(0)
  // with a limit, counting and keeping are one step: of six uploads at once over two pools, only as many as fit are kept
  const since = new Date(at.getTime() - 1000), small = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const kept = await Promise.all([0, 1, 2, 3, 4, 5].map(i => (i % 2 ? first : second).addImage({ id: randomBytes(16).toString('hex'), senderId: `app:${appId}`, mime: 'image/png', size: small.length, image: small, createdAt: at }, { since, limit: 3 })))
  expect(kept.filter(Boolean)).toHaveLength(2)
  expect(await second.countImagesSince(`app:${appId}`, since)).toBe(3)
  // what was found wrong with an answer is put on the delivery's row afterwards
  const [row] = await second.listCallbacks(appId, 1)
  await first.noteCallback(row.id, '应用回的卡片没用上：缺 text')
  expect((await second.listCallbacks(appId, 1))[0]).toMatchObject({ id: row.id, status: row.status, error: '应用回的卡片没用上：缺 text' })

  const messages = createMessageStore(pools[0]), again = createMessageStore(pools[1]), messageId = randomUUID()
  const card = { elements: [{ type: 'markdown', text: '待审批' }] }, next = { header: { title: '已同意', color: 'green' }, elements: [{ type: 'markdown', text: '王小明 已同意' }] }
  await messages.add({ id: messageId, fromId: `app:${appId}`, fromName: '审批助手', toId: 'u2', toName: '李四', body: '待审批', attachments: [], marks: { app: { id: appId, name: '审批助手' }, card } })
  const updated = await again.setCard(messageId, next, '已同意\n王小明 已同意')
  expect(updated).toMatchObject({ body: '已同意\n王小明 已同意', marks: { app: { id: appId }, card: next } })
  expect(await messages.get(messageId)).toMatchObject({ body: '已同意\n王小明 已同意', marks: { card: next } })
  expect(await again.setCard(randomUUID(), next, 'x')).toBeNull()
}), 120000)

databaseTest('回调重试队列：两个连接池同时取，每个事件只给一个；租期、改期、结束只认拿着它的；投递记录带第几次', () => withDatabase(async pools => {
  const first = createAppCallbackStore(pools[0]), second = createAppCallbackStore(pools[1])
  const appId = 'zya_0123456789abcdef', at = new Date('2026-12-01T01:00:00.000Z'), user = { id: 'u2', name: '李四' }
  const events = Array.from({ length: 30 }, (_, i) => ({ eventId: randomUUID(), appId, type: 'message.reply', messageId: randomUUID(), user, occurredAt: at,
    payload: { user, text: `第 ${i} 句` }, attempts: 1, nextAt: new Date(at.getTime() - 1000 + i), claim: null, leaseUntil: null }))
  for (const event of events) await first.queueEvent(event)
  // one not due yet, and the same event twice is refused
  const later = { ...events[0], eventId: randomUUID(), nextAt: new Date(at.getTime() + 3_600_000) }
  await second.queueEvent(later)
  await expect(first.queueEvent(events[0])).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' })
  // three takers at once, over two pools: every due event goes to exactly one of them
  const lease = new Date(at.getTime() + 120_000)
  const taken = await Promise.all([first.claimDue(at, 'claim-a-00000001', lease, 12), second.claimDue(at, 'claim-b-00000002', lease, 12), first.claimDue(at, 'claim-c-00000003', lease, 12)])
  const ids = taken.flat().map(row => row.eventId)
  expect(ids).toHaveLength(30)
  expect(new Set(ids).size).toBe(30)
  expect(ids).not.toContain(later.eventId)
  const got = taken.flat().find(row => row.eventId === events[3].eventId)
  expect(got).toMatchObject({ appId, type: 'message.reply', messageId: events[3].messageId, user, payload: { user, text: '第 3 句' }, attempts: 1 })
  expect(got.occurredAt).toEqual(at)
  // held events are not taken again while the hold runs; once it ran out (the taker went away) they are
  expect(await second.claimDue(at, 'claim-d-00000004', lease, 50)).toEqual([])
  const after = new Date(lease.getTime() + 1)
  const retaken = await second.claimDue(after, 'claim-e-00000005', new Date(after.getTime() + 120_000), 50)
  expect(retaken.map(row => row.eventId).sort()).toEqual([...events.map(row => row.eventId)].sort())
  // only the one holding it may put it back or finish it
  const [one, two] = retaken
  await first.rescheduleEvent(one.eventId, 'claim-a-00000001', { attempts: 9, nextAt: at })
  await first.finishEvent(two.eventId, 'claim-a-00000001')
  expect((await second.queuedEvents(appId)).find(row => row.eventId === one.eventId)).toMatchObject({ attempts: 1, claim: 'claim-e-00000005' })
  expect((await second.queuedEvents(appId)).some(row => row.eventId === two.eventId)).toBe(true)
  const nextAt = new Date(after.getTime() + 300_000)
  await first.rescheduleEvent(one.eventId, 'claim-e-00000005', { attempts: 2, nextAt })
  await first.finishEvent(two.eventId, 'claim-e-00000005')
  const left = await second.queuedEvents(appId)
  expect(left).toHaveLength(30)
  expect(left.find(row => row.eventId === one.eventId)).toMatchObject({ attempts: 2, nextAt, claim: null, leaseUntil: null })
  expect(left.some(row => row.eventId === two.eventId)).toBe(false)
  expect(await second.queuedEvents('zya_ffffffffffffffff')).toEqual([])

  // a delivery's row says which event and which try it was, and when the next is due
  const eventId = randomUUID()
  await first.recordCallback({ id: randomUUID(), appId, type: 'message.reply', messageId: null, userId: 'u2', userName: '李四', status: 'failed', httpStatus: 503, tookMs: 20, error: '应用回了 HTTP 503', eventId, attempt: 2, nextAt, final: false, createdAt: at })
  await first.recordCallback({ id: randomUUID(), appId, type: 'message.reply', messageId: null, userId: 'u2', userName: '李四', status: 'failed', httpStatus: 503, tookMs: 20, error: '应用回了 HTTP 503', eventId, attempt: 6, nextAt: null, final: true, createdAt: new Date(at.getTime() + 1) })
  await first.recordCallback({ id: randomUUID(), appId, type: 'card.action', status: 'ok', httpStatus: 200, tookMs: 5, createdAt: new Date(at.getTime() + 2) })
  const [plain, last, earlier] = await second.listCallbacks(appId, 3)
  expect(plain).not.toHaveProperty('attempt')
  expect(last).toMatchObject({ eventId, attempt: 6, nextAt: null, final: true })
  expect(earlier).toMatchObject({ eventId, attempt: 2, nextAt, final: false })
}), 120000)

databaseTest('图片清理落库：登记、在用、宽限期、条件删除；按表核对消息还显示不显示（撤回、删了、换卡、发件人删了；停用的不算）', () => withDatabase(async ([pool, other]) => {
  const store = createAppCallbackStore(pool), again = createAppCallbackStore(other), references = createAppImageReferences(pool)
  const day = 24 * 3_600_000, start = new Date('2026-12-01T00:00:00.000Z'), png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const live = 'zya_00000000000000aa', stopped = 'zya_00000000000000bb', bot = 'zyb_00000000000000cc', gone = 'zyb_00000000000000dd', deletedApp = 'zya_00000000000000ee'
  const secret = { secret_sealed: '{}', secret_hash: 'h'.repeat(64) }
  for (const [id, status] of [[live, 'active'], [stopped, 'disabled'], [deletedApp, 'active']]) await pool.query('INSERT INTO kb_apps SET ?', [{ id, name: `应用${id.slice(-2)}`, description: '', owner_id: 'u1', owner_name: '周一鸣', ...secret, status, created_at: start, updated_at: start }])
  for (const [id, removed] of [[bot, null], [gone, start]]) await pool.query('INSERT INTO kb_webhook_bots SET ?', [{ id, group_id: randomUUID(), name: `机器人${id.slice(-2)}`, description: '', key_sealed: '{}', key_hash: 'k'.repeat(64), created_by: 'u1', created_name: '周一鸣', created_at: start, updated_at: start, removed_at: removed }])
  const image = n => String(n).padStart(32, 'a')
  const add = (n, senderId) => store.addImage({ id: image(n), senderId, mime: 'image/png', size: 8, image: png, createdAt: new Date(start.getTime() - 2 * day) })
  const card = id => ({ elements: [{ type: 'image', fileId: id }] })
  const messages = createMessageStore(pool)
  const dm = async (senderId, id, extra = {}) => (await messages.add({ id: randomUUID(), fromId: senderId, fromName: '应用', toId: 'u2', toName: '林小禾', body: '图', attachments: [], marks: { card: card(id) }, ...extra })).id
  const group = async (senderId, id, recalled = null) => {
    const messageId = randomUUID()
    await pool.query('INSERT INTO kb_group_messages SET ?', [{ id: messageId, group_id: randomUUID(), seq: 1, from_id: senderId, from_name: '机器人', kind: 'message', body: '图', mentions_json: '[]', attachments_json: '[]', created_at: start, recalled_at: recalled, marks_json: JSON.stringify({ card: card(id) }) }])
    return messageId
  }
  // 1 shown in a message to a person; 2 in a recalled group message and in one the person deleted; 3 by a stopped app;
  // 4 by a removed bot; 5 by a bot that is still there; 6 in a card replaced since; 8 by an app that is gone
  for (const [n, sender] of [[1, `app:${live}`], [2, `app:${live}`], [3, `app:${stopped}`], [4, `bot:${gone}`], [5, `bot:${bot}`], [6, `app:${live}`], [8, `app:${deletedApp}`]]) await add(n, sender)
  const shown = await dm(`app:${live}`, image(1))
  const recalled = await group(`app:${live}`, image(2), start), deleted = await dm(`app:${live}`, image(2))
  await pool.query('UPDATE kb_messages SET to_deleted_at=? WHERE id=?', [start, deleted])
  const byStopped = await dm(`app:${stopped}`, image(3)), byGone = await group(`bot:${gone}`, image(4)), byBot = await group(`bot:${bot}`, image(5))
  const replaced = await dm(`app:${live}`, image(6)), byDeleted = await dm(`app:${deletedApp}`, image(8))
  await pool.query('DELETE FROM kb_apps WHERE id=?', [deletedApp])
  await messages.setCard(replaced, { elements: [{ type: 'markdown', text: '换了' }] }, '换了')
  const uses = [[1, shown, 'dm'], [2, recalled, 'group'], [2, deleted, 'dm'], [3, byStopped, 'dm'], [4, byGone, 'group'], [5, byBot, 'group'], [6, replaced, 'dm'], [8, byDeleted, 'dm']]
    .map(([n, messageId, place]) => ({ imageId: image(n), messageId, place, createdAt: start }))
  await store.noteImageUses(uses)
  await again.noteImageUses(uses.slice(0, 2))
  expect(await again.imageUses([image(2)])).toHaveLength(2)
  const owners = { 1: `app:${live}`, 2: `app:${live}`, 3: `app:${stopped}`, 4: `bot:${gone}`, 5: `bot:${bot}`, 6: `app:${live}`, 8: `app:${deletedApp}` }
  const showing = await references.live(uses.map(use => ({ ...use, senderId: owners[Number(use.imageId.replace(/^a+/, ''))] })))
  // a stopped app's message still shows its picture; a gone app's does not
  expect([...showing].sort()).toEqual([`${image(1)}:${shown}`, `${image(3)}:${byStopped}`, `${image(5)}:${byBot}`].sort())
  // someone else's message never counts for a picture, even naming it
  expect(await references.live([{ imageId: image(1), messageId: shown, place: 'dm', senderId: `app:${stopped}` }])).toEqual(new Set())
  // the sender's own messages looked over again: found by its index, recalled and deleted ones only as "seen"
  expect(await references.scan(`app:${live}`, image(1))).toMatchObject({ live: [{ imageId: image(1), messageId: shown, place: 'dm' }], seen: true })
  expect(await references.scan(`app:${live}`, image(2))).toEqual({ live: [], seen: true })
  expect(await references.scan(`app:${live}`, image(9))).toEqual({ live: [], seen: false })
  expect(await references.scan(`app:${live}`, "x' OR 1=1")).toEqual({ live: [], seen: false })

  // the sweep over real tables: 1, 3 (stopped app) and 5 stay; 2, 4, 6, 8 wait out the week; then they go; 7 was never sent
  await add(7, `app:${live}`)
  const at = { t: start.getTime() }, logs = []
  const sweep = createAppImageCleanup({ store, references, mode: 'on', now: () => new Date(at.t), log: line => logs.push(JSON.parse(line)) })
  expect(await sweep.tick()).toMatchObject({ scanned: 8, kept: 3, graceStarted: 4, orphans: 1, deleted: 1 })
  expect(await store.getImage(image(7))).toBeNull()
  const listed = await again.imagesAfter('', 10)
  expect(listed.map(row => row.id)).toEqual([1, 2, 3, 4, 5, 6, 8].map(image))
  expect(listed.find(row => row.id === image(2))).toMatchObject({ unusedSince: start, usedAt: null, size: 8 })
  expect(listed[0]).not.toHaveProperty('image')
  // sent again in a card during the week (from the other pool): the mark is gone and it is not deleted
  await again.touchImages([image(6)], new Date(start.getTime() + day))
  at.t += 7 * day + 1
  expect(await sweep.tick()).toMatchObject({ kept: 3, unused: 3, deleted: 3 })
  expect((await Promise.all([1, 2, 3, 4, 5, 6, 8].map(n => store.getImage(image(n))))).map(row => Boolean(row))).toEqual([true, false, true, false, true, true, false])
  expect(await store.imageUses([image(2), image(4), image(8)])).toEqual([])
  // stopped for over a week, still kept; started again, its card shows the picture as before
  await pool.query("UPDATE kb_apps SET status='active' WHERE id=?", [stopped])
  expect(Buffer.from((await again.getImage(image(3))).image).equals(png)).toBe(true)
  expect(await references.live([{ imageId: image(3), messageId: byStopped, place: 'dm', senderId: `app:${stopped}` }])).toEqual(new Set([`${image(3)}:${byStopped}`]))
  // a delete that no longer fits what was found does nothing
  await store.markUnused(image(6), new Date(at.t))
  expect(await store.deleteImage(image(6), { unusedSince: new Date(at.t - 1) })).toBe(false)
  expect(await store.deleteImage(image(1), { orphan: true })).toBe(false)
  await again.clearUnused(image(6))
  expect((await store.imagesAfter(image(5), 5))[0]).toMatchObject({ id: image(6), unusedSince: null })
  expect(logs.filter(line => line.event === 'app.image.deleted').map(line => line.reason).sort()).toEqual(['orphan', 'unused', 'unused', 'unused'])
}), 120000)
