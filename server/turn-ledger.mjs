// 「轮到谁」的账本：事项、待办行、流水三张新表，和发消息在同一次写入里记（口径卡第 45 条）。
// 面板的「等你」一叠牌、左栏件数和「在等谁」都读它（board、counts），别处不另算。规则在 turn-ledger-rules.mjs。
import { applyEvent, factsOf, newItem, openTodos, slotOf } from './turn-ledger-rules.mjs'

const SCOPE = 'group'
const date = v => v ? new Date(v) : null
// 「已办」给看几天、最多几件。
const DONE_DAYS = 7, DONE_LIMIT = 20
// 点了你、没说要做什么的不算「等你」。
const waits = t => t.need !== 'named'
const isPerson = (t, uid) => t.whoId === uid && !t.agent

export async function migrateTurnLedger(pool) {
  for (const sql of [
    `kb_turn_items (
      scope VARCHAR(16) NOT NULL, scope_id VARCHAR(64) NOT NULL, thread_id VARCHAR(80) NOT NULL,
      title VARCHAR(255) NOT NULL, starter_id VARCHAR(128) NOT NULL, starter_name VARCHAR(128) NOT NULL,
      state VARCHAR(16) NOT NULL, ended_by VARCHAR(128) NOT NULL, version INT NOT NULL, rev INT NOT NULL,
      updated_at DATETIME(3) NOT NULL, PRIMARY KEY(scope,scope_id,thread_id))`,
    `kb_turn_todos (
      scope VARCHAR(16) NOT NULL, scope_id VARCHAR(64) NOT NULL, thread_id VARCHAR(80) NOT NULL,
      who_id VARCHAR(128) NOT NULL, agent VARCHAR(32) NOT NULL, need VARCHAR(16) NOT NULL, slot VARCHAR(36) NOT NULL,
      who_name VARCHAR(128) NOT NULL, for_id VARCHAR(128) NOT NULL, ask VARCHAR(255) NOT NULL, options_json JSON,
      version INT NOT NULL, message_id VARCHAR(36) NOT NULL, opened_at DATETIME(3) NOT NULL,
      cleared_at DATETIME(3), cleared_by VARCHAR(128) NOT NULL, cleared_how VARCHAR(16) NOT NULL,
      human_seen_at DATETIME(3), ai_seen_at DATETIME(3),
      PRIMARY KEY(scope,scope_id,thread_id,who_id,agent,need,slot), INDEX(who_id,cleared_at))`,
    `kb_turn_flow (
      id BIGINT AUTO_INCREMENT PRIMARY KEY, scope VARCHAR(16) NOT NULL, scope_id VARCHAR(64) NOT NULL,
      thread_id VARCHAR(80) NOT NULL, at DATETIME(3) NOT NULL, action VARCHAR(16) NOT NULL,
      actor_id VARCHAR(128) NOT NULL, actor_kind VARCHAR(8) NOT NULL, message_id VARCHAR(36) NOT NULL,
      version INT NOT NULL, detail_json JSON NOT NULL, INDEX(scope,scope_id,thread_id,id))`,
  ]) await pool.query(`CREATE TABLE IF NOT EXISTS ${sql} ENGINE=InnoDB CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`)
}

export function createMysqlTurnStore(pool = null) {
  const itemsOf = (items, todos) => items.map(r => ({ threadId: r.thread_id, title: r.title, starterId: r.starter_id, starterName: r.starter_name,
    state: r.state, endedBy: r.ended_by, version: r.version, rev: r.rev,
    todos: todos.filter(t => t.thread_id === r.thread_id).map(t => ({ whoId: t.who_id, whoName: t.who_name, agent: t.agent, need: t.need, slot: t.slot,
      forId: t.for_id, ask: t.ask, options: t.options_json, version: t.version, messageId: t.message_id, openedAt: t.opened_at,
      clearedAt: t.cleared_at, clearedBy: t.cleared_by, clearedHow: t.cleared_how, humanSeenAt: t.human_seen_at, aiSeenAt: t.ai_seen_at })) }))
  const insert = (c, table, row, update) => c.query(`INSERT INTO ${table} SET ?${update ? ' ON DUPLICATE KEY UPDATE ?' : ''}`, update ? [row, row] : [row])
  return {
    async guard(c, work) {
      await c.query('SAVEPOINT turn_ledger')
      try { await work() } catch (error) {
        // 死锁和断线时整个事务已经没了，保存点退不回去，照常往外抛，由发消息那边处理。
        if (error.code === 'ER_LOCK_DEADLOCK' || error.fatal) throw error
        await c.query('ROLLBACK TO SAVEPOINT turn_ledger')
        throw Object.assign(error, { ledgerOnly: true })
      }
      await c.query('RELEASE SAVEPOINT turn_ledger')
    },
    async load(c, scopeId, threadIds) {
      const args = [SCOPE, scopeId, threadIds]
      const [items] = await c.query('SELECT * FROM kb_turn_items WHERE scope=? AND scope_id=? AND thread_id IN (?)', args)
      const [todos] = await c.query('SELECT * FROM kb_turn_todos WHERE scope=? AND scope_id=? AND thread_id IN (?)', args)
      return itemsOf(items, todos)
    },
    /** 一件事的开头那条，不在这次写入带的消息里时从库里取。 */
    async root(c, messageId) {
      const [[row]] = await c.query('SELECT id,seq,from_id,from_name,from_agent,kind,body,marks_json,created_at FROM kb_group_messages WHERE id=?', [messageId])
      return row ? factsOf(row) : null
    },
    /** 和这个人有关的事：等他的、他在等别人的、他最近办掉的。 */
    async around(c, scopeId, uid, since) {
      const [todos] = await c.query(`SELECT * FROM kb_turn_todos WHERE scope=? AND scope_id=? AND (who_id=? OR for_id=?) AND (cleared_at IS NULL OR cleared_at>=?)`,
        [SCOPE, scopeId, uid, uid, since])
      if (!todos.length) return []
      const [items] = await c.query('SELECT * FROM kb_turn_items WHERE scope=? AND scope_id=? AND thread_id IN (?)', [SCOPE, scopeId, [...new Set(todos.map(t => t.thread_id))]])
      return itemsOf(items, todos)
    },
    async counts(uid) {
      const [rows] = await pool.query(`SELECT t.scope_id id, COUNT(*) n FROM kb_turn_todos t JOIN kb_turn_items i USING(scope,scope_id,thread_id)
        WHERE t.who_id=? AND t.cleared_at IS NULL AND t.scope=? AND t.agent='' AND t.need<>'named' AND i.state='open' GROUP BY t.scope_id`, [uid, SCOPE])
      return new Map(rows.map(r => [r.id, Number(r.n)]))
    },
    async save(c, scopeId, item, flow) {
      const key = { scope: SCOPE, scope_id: scopeId, thread_id: item.threadId }
      await insert(c, 'kb_turn_items', { ...key, title: item.title, starter_id: item.starterId, starter_name: item.starterName,
        state: item.state, ended_by: item.endedBy, version: item.version, rev: item.rev, updated_at: new Date() }, true)
      for (const t of item.todos) {
        if (!flow.some(f => f.whoId === t.whoId && f.agent === t.agent && f.need === t.need) && !flow.some(f => f.action === 'reopen')) continue
        await insert(c, 'kb_turn_todos', { ...key, who_id: t.whoId, agent: t.agent, need: t.need, slot: slotOf(t), who_name: t.whoName, for_id: t.forId,
          ask: t.ask, options_json: t.options ? JSON.stringify(t.options) : null, version: t.version, message_id: t.messageId, opened_at: date(t.openedAt),
          cleared_at: date(t.clearedAt), cleared_by: t.clearedBy, cleared_how: t.clearedHow, human_seen_at: date(t.humanSeenAt), ai_seen_at: date(t.aiSeenAt) }, true)
      }
      for (const { action, at, messageId, actorId, actorKind, version, ...detail } of flow) {
        await insert(c, 'kb_turn_flow', { ...key, at: date(at), action, actor_id: actorId, actor_kind: actorKind, message_id: messageId, version, detail_json: JSON.stringify(detail) })
      }
    },
  }
}

export function createMemoryTurnStore() {
  const items = new Map(), flows = []
  const key = (scopeId, threadId) => JSON.stringify([scopeId, threadId])
  return {
    guard: (c, work) => work().catch(error => { throw Object.assign(error, { ledgerOnly: true }) }),
    load: async (c, scopeId, threadIds) => threadIds.flatMap(id => items.has(key(scopeId, id)) ? [structuredClone(items.get(key(scopeId, id)))] : []),
    save: async (c, scopeId, item, flow) => {
      items.set(key(scopeId, item.threadId), structuredClone(item))
      flows.push(...flow.map(row => ({ scopeId, threadId: item.threadId, ...row })))
    },
    root: async () => null,
    around: async (c, scopeId, uid, since) => [...items].filter(([k]) => JSON.parse(k)[0] === scopeId).map(([, item]) => ({ ...structuredClone(item),
      todos: item.todos.filter(t => (t.whoId === uid || t.forId === uid) && (!t.clearedAt || +new Date(t.clearedAt) >= +since)) })),
    counts: async uid => {
      const out = new Map()
      for (const [k, item] of items) {
        const n = openTodos(item).filter(t => isPerson(t, uid) && waits(t)).length
        if (n) out.set(JSON.parse(k)[0], (out.get(JSON.parse(k)[0]) || 0) + n)
      }
      return out
    },
    all: scopeId => [...items].filter(([k]) => JSON.parse(k)[0] === scopeId).map(([, item]) => structuredClone(item)),
    flow: scopeId => flows.filter(f => f.scopeId === scopeId),
  }
}

export function createTurnLedger(store, { log = line => console.warn(line) } = {}) {
  // 记账晚于开头的事：标题和发起人补成开头那条的。
  async function fresh(c, threadId, events) {
    const item = newItem(threadId)
    const root = events.find(e => e.root)?.root ?? await store.root(c, threadId.slice(threadId.indexOf(':') + 1))
    if (root) Object.assign(item, { starterId: root.fromId, starterName: root.fromName, title: root.title })
    return item
  }
  async function record(c, scopeId, events) {
    const threadIds = [...new Set(events.map(e => e.threadId))]
    if (!threadIds.length) return 0
    const items = new Map((await store.load(c, scopeId, threadIds)).map(item => [item.threadId, item]))
    let changed = 0
    for (const threadId of threadIds) {
      const mine = events.filter(e => e.threadId === threadId)
      const item = items.get(threadId) ?? await fresh(c, threadId, mine)
      const flow = mine.flatMap(e => applyEvent(item, e))
      if (!flow.length) continue
      item.rev = (item.rev || 0) + 1
      await store.save(c, scopeId, item, flow)
      changed++
    }
    return changed
  }
  const row = (item, t) => ({ threadId: item.threadId, title: item.title, need: t.need, messageId: t.messageId, ask: t.ask, options: t.options || null,
    whoId: t.whoId, whoName: t.whoName, agent: t.agent, forId: t.forId, version: t.version, at: t.openedAt })
  return {
    /** 在调用方的事务里记账。eventsOf 现算动作。账本自己出错时记日志、不挡发消息；那一笔没记上，牌就不会动。 */
    async write(c, scopeId, eventsOf) {
      try {
        await store.guard(c, () => record(c, scopeId, eventsOf()))
      } catch (error) {
        if (!error.ledgerOnly) throw error
        log(`[轮到谁账本] 群 ${scopeId} 这一笔没记上：${error.code || error.message}`)
      }
    },
    /** 本人在牌上点的：出错照常报给他。返回有没有变化。 */
    act: async (c, scopeId, event) => Boolean(await record(c, scopeId, [event])),
    /** 一个群里和这个人有关的：mine 等他的（先来的在前），waiting 他在等的，done 他这几天办掉的。 */
    async board(c, scopeId, uid) {
      const items = await store.around(c, scopeId, uid, new Date(Date.now() - DONE_DAYS * 86400_000))
      const open = items.flatMap(item => openTodos(item).filter(waits).map(t => row(item, t)))
      const byTime = (a, b) => +new Date(a.at) - +new Date(b.at)
      return {
        mine: open.filter(t => isPerson(t, uid)).sort(byTime),
        waiting: open.filter(t => !isPerson(t, uid)).sort(byTime),
        done: items.flatMap(item => item.todos.filter(t => t.clearedAt && isPerson(t, uid) && waits(t)).map(t => ({ ...row(item, t), at: t.clearedAt, how: t.clearedHow, closed: item.state !== 'open' })))
          .sort((a, b) => byTime(b, a)).slice(0, DONE_LIMIT),
      }
    },
    counts: uid => store.counts(uid),
  }
}
