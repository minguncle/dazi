import { createHash, randomUUID } from 'node:crypto'
import { appError, errorBody } from './i18n/index.mjs'

export async function migrateTaskThreads(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_task_threads (
    id CHAR(36) PRIMARY KEY, source_type ENUM('dm','group') NOT NULL, source_id CHAR(36),
    title TEXT NOT NULL, goal_criteria TEXT NOT NULL, status ENUM('open','waiting_human','done','cancelled') NOT NULL,
    summary TEXT, members_json JSON NOT NULL, ai_streak_count INT UNSIGNED NOT NULL DEFAULT 0,
    created_by VARCHAR(128) NOT NULL, closed_by VARCHAR(128), created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL, closed_at DATETIME(3), request_key CHAR(64),
    UNIQUE KEY task_thread_request (created_by, request_key)
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`)
}

const closed = row => row.status === 'done' || row.status === 'cancelled'
const member = (row, id) => row.members_json.some(p => p.id === id)
const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const copy = row => row ? structuredClone(row) : null

export function createMemoryTaskThreadStore() {
  const rows = new Map(), locks = new Map()
  return {
    async transaction(key, fn) {
      const prior = locks.get(key)
      let release
      const lock = new Promise(resolve => { release = resolve })
      locks.set(key, lock)
      await prior
      const staged = new Map()
      try {
        const result = await fn({
          get: id => copy(staged.get(id) ?? rows.get(id)),
          byRequest: (creator, request) => copy([...rows.values()].find(r => r.created_by === creator && r.request_key === request)),
          insert: row => { staged.set(row.id, copy(row)) },
          save: row => { staged.set(row.id, copy(row)) },
        })
        for (const [id, row] of staged) rows.set(id, row)
        return result
      } finally {
        release()
        if (locks.get(key) === lock) locks.delete(key)
      }
    },
    async list(id, all, prefix = '') {
      return [...rows.values()].filter(r => member(r, id) && (all || !closed(r)) && r.id.startsWith(prefix))
        .sort((a, b) => b.updated_at - a.updated_at || a.id.localeCompare(b.id)).map(copy)
    },
    async syncSettled(id, { outcome, summary, byId, at, people }) {
      const row = rows.get(id)
      if (!row || closed(row)) return false
      const creator = row.members_json.find(p => p.id === row.created_by) || { id: row.created_by, name: '' }
      const nextMembers = Array.isArray(people) ? participants(creator, people) : row.members_json.map(p => ({ ...p }))
      for (const p of nextMembers) if (p.id !== row.created_by && !terminal(p.state)) p.state = outcome
      row.members_json = nextMembers
      row.status = outcome
      row.summary = summary || row.summary
      row.closed_by = byId || row.closed_by
      row.updated_at = at || new Date()
      row.closed_at = at || new Date()
      return true
    },
    async syncReopened(id, { at, people }) {
      const row = rows.get(id)
      if (!row) return false
      const creator = row.members_json.find(p => p.id === row.created_by) || { id: row.created_by, name: '' }
      row.members_json = Array.isArray(people) ? participants(creator, people) : row.members_json
      row.status = 'open'
      row.summary = null
      row.closed_by = null
      row.closed_at = null
      row.updated_at = at || new Date()
      return true
    },
  }
}

const columns = ['id', 'source_type', 'source_id', 'title', 'goal_criteria', 'status', 'summary', 'members_json',
  'ai_streak_count', 'created_by', 'closed_by', 'created_at', 'updated_at', 'closed_at', 'request_key']
const mutable = ['status', 'summary', 'members_json', 'ai_streak_count', 'closed_by', 'updated_at', 'closed_at']
const values = (row, keys) => keys.map(key => key === 'members_json' ? JSON.stringify(row[key]) : row[key])
const decode = row => row ? { ...row, members_json: typeof row.members_json === 'string' ? JSON.parse(row.members_json) : row.members_json } : null

export function createTaskThreadStore(pool, connectDedicated) {
  return {
    async transaction(key, fn) {
      // The open request and a legacy task's first visit may both start without an existing row to lock.
      const connection = connectDedicated ? await connectDedicated() : await pool.getConnection()
      const lock = 'kb:task:' + digest(key).slice(0, 54)
      let acquired = false, reusable = true
      try {
        const [[result]] = await connection.query('SELECT GET_LOCK(?, 5) AS held', [lock])
        acquired = Number(result.held) === 1
        if (!acquired) throw appError('TASK_BUSY', 503)
        // Group reads follow the group lock. See roster changes committed while this transaction waited for it.
        await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
        await connection.beginTransaction()
        try {
          const one = async (where, args) => decode((await connection.query('SELECT * FROM kb_task_threads WHERE ' + where, args))[0][0])
          const result = await fn({
            connection, get: id => one('id=?', [id]),
            byRequest: (creator, request) => one('created_by=? AND request_key=?', [creator, request]),
            insert: row => connection.query(`INSERT INTO kb_task_threads (${columns.join(',')}) VALUES (?)`, [values(row, columns)]),
            save: row => connection.query(`UPDATE kb_task_threads SET ${mutable.map(k => k + '=?').join(',')} WHERE id=?`, [...values(row, mutable), row.id]),
          })
          await connection.commit()
          return result
        } catch (error) {
          try { await connection.rollback() } catch { reusable = false }
          throw error
        }
      } finally {
        if (acquired && reusable) {
          try { await connection.query('SELECT RELEASE_LOCK(?)', [lock]) } catch { reusable = false }
        }
        if (!reusable) connection.destroy()
        else if (connectDedicated) await connection.end()
        else connection.release()
      }
    },
    async list(id, all, prefix = '') {
      const [rows] = await pool.query(`SELECT * FROM kb_task_threads WHERE JSON_CONTAINS(members_json, JSON_OBJECT('id', ?))
        ${all ? '' : "AND status IN ('open','waiting_human')"} ${prefix ? 'AND id LIKE ?' : ''}
        ORDER BY updated_at DESC,id`, prefix ? [id, prefix + '%'] : [id])
      return rows.map(decode)
    },
    async syncSettled(id, { outcome, summary, byId, at, people }, connection = pool) {
      const [[raw]] = await connection.query('SELECT * FROM kb_task_threads WHERE id=? FOR UPDATE', [id])
      const row = decode(raw)
      if (!row || closed(row)) return false
      const creator = row.members_json.find(p => p.id === row.created_by) || { id: row.created_by, name: '' }
      const nextMembers = Array.isArray(people) ? participants(creator, people) : row.members_json.map(p => ({ ...p }))
      for (const p of nextMembers) if (p.id !== row.created_by && !terminal(p.state)) p.state = outcome
      const ts = at || new Date()
      await connection.query(
        'UPDATE kb_task_threads SET status=?, summary=?, members_json=?, closed_by=?, updated_at=?, closed_at=? WHERE id=? AND status IN (\'open\',\'waiting_human\')',
        [outcome, summary || row.summary || null, JSON.stringify(nextMembers), byId || row.closed_by || null, ts, ts, id]
      )
      return true
    },
    async syncReopened(id, { at, people }, connection = pool) {
      const [[raw]] = await connection.query('SELECT * FROM kb_task_threads WHERE id=? FOR UPDATE', [id])
      const row = decode(raw)
      if (!row) return false
      const creator = row.members_json.find(p => p.id === row.created_by) || { id: row.created_by, name: '' }
      const nextMembers = Array.isArray(people) ? participants(creator, people) : row.members_json
      const ts = at || new Date()
      await connection.query(
        'UPDATE kb_task_threads SET status=\'open\', summary=NULL, members_json=?, closed_by=NULL, updated_at=?, closed_at=NULL WHERE id=?',
        [JSON.stringify(nextMembers), ts, id]
      )
      return true
    },
  }
}

const missing = () => appError('TASK_NOT_FOUND', 404)
const forbidden = () => appError('TASK_FORBIDDEN', 403)
// Leave room in the existing message format for the result label and a nonempty conclusion.
const titleLimit = 4000 - '【任务完成】：'.length - 1
const terminal = state => ['done', 'cancelled', 'declined', 'replied'].includes(state)
const isGroup = row => row.source_type === 'group'
function view(row) {
  return {
    id: row.id, source: { type: row.source_type, id: row.source_id }, title: row.title, criteria: row.goal_criteria,
    status: row.status, summary: row.summary, members: row.members_json, thread: 'task:' + row.id,
    createdBy: row.created_by, closedBy: row.closed_by, createdAt: row.created_at, updatedAt: row.updated_at, closedAt: row.closed_at,
  }
}
function field(value, label, max = 4000) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw appError('TASK_INVALID', 400, { max }, { key: 'threads.field.' + label })
  return value.trim()
}
function participants(creator, people) {
  // A group can assign several agent seats to one person. An outstanding seat keeps that member active.
  const members = new Map([[creator.id, { id: creator.id, name: creator.name, state: 'member' }]])
  for (const { id, name, state = 'unread' } of people) {
    const previous = members.get(id)
    if (!previous || previous.state === 'member' || terminal(previous.state)) members.set(id, { id, name, state })
  }
  return [...members.values()]
}
function newRow({ id, type, groupId, title, criteria = '', creator, people, at = new Date(), request = null }) {
  return {
    id, source_type: type, source_id: groupId ?? null, title, goal_criteria: criteria, status: 'open', summary: null,
    members_json: participants(creator, people), ai_streak_count: 0, created_by: creator.id, closed_by: null,
    created_at: at, updated_at: at, closed_at: null, request_key: request,
  }
}

export function createTaskThreads({ store, groups, messages, identity, aiStreakLimit = 30 }) {
  groups?.onTaskSettled?.((info, conn) => store.syncSettled?.(info.id, info, conn))
  groups?.onTaskReopened?.((info, conn) => store.syncReopened?.(info.id, info, conn))
  async function enabled(me) {
    if (me?.kind !== 'user' || !me.id) throw forbidden()
    if (groups?.availableFor && !await groups.availableFor(me)) throw appError('TASK_UNAVAILABLE', 403)
  }
  async function resolvePeople(to) {
    const terms = Array.isArray(to) ? to : typeof to === 'string' ? to.split(/[,，、]/) : []
    if (!terms.length) throw appError('TASK_INVALID', 400, undefined, { key: 'threads.member' })
    const people = new Map()
    for (const term of new Set(terms)) {
      const q = field(term, 'member', 128)
      const user = await identity.getUser(q)
      let found = [user]
      if (user?.id !== q) {
        found = identity.usersNamed ? await identity.usersNamed(q) : (await identity.listUsers({ q })).filter(p => p.name === q && !p.disabled)
      }
      if (found.length !== 1 || found[0].disabled) {
        throw appError('TASK_MEMBER_INVALID', 400, { name: q }, found.length > 1 ? { key: 'threads.ambiguousMember' } : undefined)
      }
      const { id, name } = found[0]
      people.set(id, { id, name })
    }
    return [...people.values()]
  }

  async function fullId(me, input) {
    const id = String(input ?? '').trim().toLowerCase()
    if (/^[0-9a-f-]{36}$/.test(id)) return id
    if (!/^[0-9a-f-]{8,35}$/.test(id)) throw missing()
    const [groupIds, dmIds] = await Promise.all([groups.discussionIds(me, id), messages.discussionIds(me, id)])
    const matches = [...new Set([...groupIds, ...dmIds])]
    if (matches.length > 1) throw appError('TASK_INVALID', 400, undefined, { key: 'threads.prefix' })
    if (!matches.length) throw missing()
    return matches[0]
  }

  const sourceOf = (me, gid, id, conn) => gid ? groups.discussionSource(me, gid, id, conn) : messages.discussionSource(me, id, conn)

  function currentMembers(me, original) {
    if (!original) throw missing()
    const people = participants({ id: original.fromId, name: original.fromName }, original.people)
    if (!people.some(p => p.id === me.id)) throw forbidden()
    return people
  }

  async function load(me, id, tx) {
    const row = await tx.get(id)
    const gid = row ? row.source_id : await groups.locate(id)
    const original = await sourceOf(me, gid, id, tx.connection)
    const people = currentMembers(me, original)
    if (row) {
      // Preserve the final snapshot. While open, an old-style report, cancellation or extra assignment is visible here too.
      if (closed(row)) {
        if (!member(row, me.id)) throw forbidden()
      } else {
        const settledOutcome = original.settled?.outcome
        const allTerminal = original.people.length > 0 && original.people.every(p => terminal(p.state))
        const membersChanged = people.length !== row.members_json.length || people.some((p, i) => {
          const saved = row.members_json[i]
          return p.id !== saved.id || p.name !== saved.name || p.state !== saved.state
        })
        if (settledOutcome && allTerminal) {
          row.members_json = people
          row.status = settledOutcome
          row.summary = original.settled.note || row.summary
          row.closed_by = original.settled.byId || row.closed_by
          row.closed_at = original.settled.at ? new Date(original.settled.at) : new Date()
          row.updated_at = row.closed_at
          await tx.save(row)
        } else if (membersChanged) {
          row.members_json = people
          row.updated_at = new Date()
          await tx.save(row)
        }
      }
      return row
    }
    const imported = newRow({ id, type: gid ? 'group' : 'dm', groupId: gid, title: original.body?.split('\n')[0].slice(0, titleLimit) || '任务',
      creator: { id: original.fromId, name: original.fromName }, people: original.people, at: original.createdAt })
    if (original.people.length && original.people.every(p => terminal(p.state))) {
      imported.status = original.settled?.outcome || (original.people.every(p => p.state === 'cancelled') ? 'cancelled' : 'done')
      if (original.settled?.byId) imported.closed_by = original.settled.byId
      if (original.settled?.at) imported.closed_at = new Date(original.settled.at)
      if (original.settled?.note) imported.summary = original.settled.note
    }
    await tx.insert(imported)
    return imported
  }

  async function withTask(me, id, write, fn) {
    await enabled(me)
    const key = await fullId(me, id)
    return store.transaction(key, async tx => {
      const row = await load(me, key, tx)
      if (write && closed(row)) throw appError('TASK_CLOSED', 409)
      return fn(row, tx)
    })
  }

  const others = (row, me) => row.members_json.filter(p => p.id !== me.id)
  const post = (me, row, input, via, conn) => isGroup(row)
    ? groups.discussionPost(me, row.source_id, row.id, input, via, conn)
    : messages.discussionPost(me, row.id, others(row, me), input, via, conn)

  return {
    async open(me, input = {}, via = 'agent') {
      await enabled(me)
      const key = digest('open', me.id, field(input.requestId ?? randomUUID(), 'requestId', 128))
      return store.transaction(key, async tx => {
        const prior = await tx.byRequest(me.id, key)
        if (prior) {
          currentMembers(me, await sourceOf(me, prior.source_id, prior.id, tx.connection))
          return { task: view(prior) }
        }
        const { source } = input
        if (!['group', 'dm'].includes(source)) throw appError('TASK_INVALID', 400, undefined, { key: 'threads.source' })
        const title = field(input.title, 'title', titleLimit)
        const body = field(input.body || title, 'body')
        const criteria = input.criteria ? field(input.criteria, 'criteria') : ''
        const people = (await resolvePeople(input.to)).filter(p => p.id !== me.id)
        if (!people.length) throw appError('TASK_INVALID', 400, undefined, { key: 'threads.other' })
        const ids = people.map(p => p.id)
        let id, groupId = null
        if (source === 'group') {
          groupId = field(input.groupId, 'groupId', 36)
          const { message } = await groups.send(me, groupId, { kind: 'task', assignees: ids, body, requestId: key }, via, tx.connection)
          id = message.id
        } else {
          const sent = await messages.send({ principal: me }, { kind: 'task', to: ids, body }, { via, discussionPeople: people, connection: tx.connection })
          id = sent.task
        }
        const row = newRow({ id, type: source, groupId, title, criteria, creator: me, people, request: key })
        await tx.insert(row)
        return { task: view(row) }
      })
    },
    get(me, id) {
      return withTask(me, id, false, row => ({ task: view(row) }))
    },
    addMembers(me, id, { to } = {}, via) {
      return withTask(me, id, true, async (row, tx) => {
        const people = (await resolvePeople(to)).filter(p => !member(row, p.id))
        if (people.length) {
          if (isGroup(row)) await groups.discussionAssign(me, row.source_id, row.id, people, tx.connection)
          else await messages.discussionAssign(me, row.id, people, tx.connection)
          row.members_json.push(...people.map(p => ({ ...p, state: 'unread' })))
          row.updated_at = new Date()
          await tx.save(row)
        }
        return { task: view(row) }
      })
    },
    async reply(me, id, { body, requestId } = {}, via = 'agent') {
      const result = await withTask(me, id, true, async (row, tx) => {
        const input = { body: field(body, 'reply'), requestId: digest('reply', row.id, me.id, field(requestId ?? randomUUID(), 'requestId', 128)) }
        const prior = isGroup(row) ? await groups.discussionPrior(me, row.source_id, row.id, input, tx.connection)
          : await messages.discussionPrior(me, row.id, input, tx.connection)
        if (prior) return { task: view(row), message: prior }
        if (via === 'agent' && aiStreakLimit != null && row.ai_streak_count >= aiStreakLimit) {
          if (row.status !== 'waiting_human') {
            row.status = 'waiting_human'
            row.updated_at = new Date()
            await tx.save(row)
          }
          return { paused: true }
        }
        const message = await post(me, row, input, via, tx.connection)
        row.ai_streak_count = via === 'agent' ? row.ai_streak_count + 1 : 0
        row.status = 'open'
        row.updated_at = new Date()
        await tx.save(row)
        return { task: view(row), message }
      })
      if (result.paused) throw appError('TASK_AI_PAUSED', 429)
      return result
    },
    close(me, id, { outcome, summary } = {}, via = 'agent') {
      return withTask(me, id, true, async (row, tx) => {
        if (!['done', 'cancelled'].includes(outcome)) throw appError('TASK_INVALID', 400, undefined, { key: 'threads.outcome' })
        row.summary = field(summary, outcome === 'done' ? 'summary' : 'reason')
        const body = field(`【任务${outcome === 'done' ? '完成' : '取消'}】${row.title}：${row.summary}`, 'result')
        const card = await post(me, row, { body, requestId: digest('close', row.id), main: true }, via, tx.connection)
        if (isGroup(row)) await groups.discussionClose(me, row.source_id, row.id, outcome, row.summary, tx.connection)
        else await messages.discussionClose(me, row.id, outcome, row.summary, tx.connection)
        for (const p of row.members_json) if (!terminal(p.state)) p.state = outcome
        row.status = outcome
        row.closed_by = me.id
        row.closed_at = row.updated_at = new Date()
        await tx.save(row)
        return { task: view(row), card: card ?? { body, recipients: [] } }
      })
    },
    async mine(me, { all = false } = {}) {
      await enabled(me)
      const includeAll = all === true || all === '1'
      const tasks = []
      for (const row of await store.list(me.id, includeAll)) {
        try {
          const original = await sourceOf(me, row.source_id, row.id)
          const people = currentMembers(me, original)
          if (!closed(row) && original.settled?.outcome && original.people.length > 0 && original.people.every(p => terminal(p.state))) {
            if (!includeAll) continue
            tasks.push(view({ ...row, status: original.settled.outcome, closed_by: original.settled.byId || row.closed_by, closed_at: original.settled.at ? new Date(original.settled.at) : row.closed_at, members_json: people }))
            continue
          }
          tasks.push(view(closed(row) ? row : { ...row, members_json: people }))
        } catch (error) {
          if (!['TASK_FORBIDDEN', 'TASK_NOT_FOUND'].includes(error.code)) throw error
        }
      }
      return { tasks }
    },
  }
}

export function registerTaskThreadRoutes(app, base, threads, principal, via) {
  function route(method, path, action) {
    app[method](base + '/task-threads' + path, async (req, res) => {
      res.set('Cache-Control', 'no-store')
      try {
        const me = await principal(req)
        if (!threads) throw appError('TASK_UNAVAILABLE', 503)
        res.json(await action(me, req))
      } catch (error) {
        res.status(error.statusCode || 500).json(errorBody(req, error, { fallback: 'TASK_ERROR' }))
      }
    })
  }
  route('post', '', (me, req) => threads.open(me, req.body, typeof via === 'function' ? via(req) : via))
  route('get', '', (me, req) => threads.mine(me, { all: req.query.all === '1' }))
  route('get', '/:id', (me, req) => threads.get(me, req.params.id))
  route('post', '/:id/members', (me, req) => threads.addMembers(me, req.params.id, req.body, typeof via === 'function' ? via(req) : via))
  route('post', '/:id/replies', (me, req) => threads.reply(me, req.params.id, req.body, typeof via === 'function' ? via(req) : via))
  route('post', '/:id/close', (me, req) => threads.close(me, req.params.id, req.body, typeof via === 'function' ? via(req) : via))
}
