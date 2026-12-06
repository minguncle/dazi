import { createHash, randomUUID } from 'node:crypto'
import { appError } from './i18n/index.mjs'
import { SYSTEM } from './system-identity.mjs'

const discussionHash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const discussionPostPrefix = (taskId, requestId, main) => `discussion-post:${discussionHash(taskId, requestId, main)}:`
export const groupDiscussionForbidden = () => appError('TASK_FORBIDDEN', 403)
const taskMissing = () => appError('TASK_NOT_FOUND', 404)

export function createGroupDiscussion({ withGroup, environment, allowed, store, requiredMembers, assign,
  messageView, holdAiStreak, append, settle, active, marksOf, sayOf, string, conflict, err, now }) {
  async function withDiscussionTask(me, gid, id, fn, connection, required = true) {
    let result
    try {
      result = await withGroup(me, gid, async (d, a) => {
        await d.load({ ids: [id] })
        const root = d.messages.find(m => m.id === id && m.kind === 'task' && !m.recalled_at)
        return root ? fn(d, a, root) : null
      }, undefined, true, connection, true)
    } catch (error) {
      if (!['GROUP_NOT_FOUND', 'GROUP_DISSOLVED'].includes(error.code)) throw error
      result = null
    }
    if (required && result === null) throw taskMissing()
    return result
  }
  function priorDiscussionPost(d, me, root, requestId, main) {
    const prior = d.messages.find(m => m.from_id === me.id && m.request_id === requestId)
    if (prior && (marksOf(prior).discussionTask !== root.id || marksOf(prior).discussionPost !== (main ? 'result' : 'reply'))) {
      throw conflict('groups.conflict.requestUsed')
    }
    return prior
  }
  return {
    // These methods are only called by the task service, after it checks discussion permissions.
    async discussionIds(me, prefix) {
      if (!/^[a-f\d-]{8,36}$/i.test(prefix) || !await allowed(me)) return []
      const env = await environment(me)
      return (await store.jobRefs(me.id, { prefix, limit: 2, projects: [...env.keys()], includeAssignee: true })).map(row => row.id)
    },
    discussionSource(me, gid, id, connection) {
      return withDiscussionTask(me, gid, id, (d, _a, root) => ({
        id, groupId: gid, body: root.body, fromId: root.from_id, fromName: root.from_name, createdAt: root.created_at,
        people: messageView(d, root, me).task.people,
        settled: marksOf(root).settled ?? null,
      }), connection, false)
    },
    discussionAssign(me, gid, id, people, connection) {
      return withDiscussionTask(me, gid, id, async (d, a, root) => {
        if (!a.canPost) throw groupDiscussionForbidden()
        const outside = people.find(p => !a.members.some(member => member.id === p.id))
        if (outside) throw appError('TASK_MEMBER_NOT_IN_GROUP', 400, { name: outside.name })
        const added = requiredMembers(a, people.map(p => p.id), 49, true)
        const live = d.states.filter(s => s.message_id === id && s.state !== 'cancelled')
        const newPeople = added.filter(p => !live.some(s => s.user_id === p.id))
        if (live.length + newPeople.length > 49) throw err('groups.invalid.tooManyAssignees')
        if (newPeople.length) {
          for (const p of newPeople) assign(d, root, p)
          d.group.settled_at = null
          d.group.rev++
        }
        return messageView(d, root, me)
      }, connection)
    },
    discussionClose(me, gid, id, outcome, summary, connection) {
      return withDiscussionTask(me, gid, id, async (d, a, root) => {
        if (!a.canPost) throw groupDiscussionForbidden()
        if (!['done', 'declined', 'cancelled'].includes(outcome)) throw err('groups.invalid.taskState')
        await d.load({ noticesOf: id, goal: true })
        const open = d.states.filter(s => s.message_id === id && active(s.state))
        const at = now(), note = [...String(summary ?? '')].slice(0, 1000).join('')
        for (const s of open) {
          Object.assign(s, { state: outcome, note, updated_at: at, wait_what: null, wait_ref: null })
          for (const n of d.notices) if (n.message_id === id && n.user_id === s.user_id && n.kind === 'task') n.read_at ??= at
        }
        if (open.length) { settle(d); d.group.rev++ }
        return messageView(d, root, me)
      }, connection)
    },
    discussionPrior(me, gid, id, { requestId, main = false }, connection) {
      return withDiscussionTask(me, gid, id, async (d, _a, root) => {
        await d.load({ request: { from: me.id, id: requestId } })
        const prior = priorDiscussionPost(d, me, root, requestId, main)
        return prior ? messageView(d, prior, me) : null
      }, connection, false)
    },
    discussionPost(me, gid, id, { requestId, body, main = false }, via = 'agent', connection) {
      return withDiscussionTask(me, gid, id, async (d, a, root) => {
        if (!a.canPost) throw groupDiscussionForbidden()
        const request = string(requestId, 128, true)
        await d.load({ request: { from: me.id, id: request } })
        const prior = priorDiscussionPost(d, me, root, request, main)
        if (prior) return messageView(d, prior, me)
        const by = via === 'human' ? 'human' : 'agent'
        const text = string(body, 4000, true)
        if (!main && by === 'agent') await holdAiStreak(d, me)
        const settled = d.group.settled_at
        const m = append(d, me, { kind: 'message', body: text, request_id: request, reply_to_id: main ? null : root.id,
          marks_json: { discussionTask: root.id, discussionPost: main ? 'result' : 'reply' },
        }, { by })
        if (main && by === 'human') {
          const { say, ...marks } = m.marks_json
          m.marks_json = { ...marks, lane: 'main' }
          d.group.settled_at = settled
        } else {
          m.marks_json.lane = 'side'
          m.marks_json.thread = `task:${id}`
          m.marks_json.say = sayOf(text)
          if (main) {
            m.marks_json.forPeople = true
            d.group.settled_at = settled
          }
        }
        return messageView(d, m, me)
      }, connection)
    },
  }
}

export function createDirectDiscussion({ store, mine, answered, stateOf, view, awaited, discussionWrite, bodyMax, noteMax }) {
  const discussionForbidden = () => appError('TASK_FORBIDDEN', 403)
  const discussionRead = (fn, connection) => connection ? discussionWrite(fn, connection) : fn(store)
  async function discussionRows(db, me, id) {
    const rows = await db.byTask(id, { all: true })
    // Decisions and machine deliveries also use task_id, but carry their own voters or application authority.
    if (rows.some(row => row.marks?.decision || row.fromId === SYSTEM.id || /^(?:app|bot):/.test(row.fromId))) return []
    if (rows.length && !rows.some(row => row.fromId === me.id && !row.fromDeletedAt || row.toId === me.id && !row.toDeletedAt)) {
      throw discussionForbidden()
    }
    return rows
  }
  return {
    // The task service authorizes the discussion and supplies the destinations for these internal calls.
    discussionIds(principal, prefix) {
      if (!/^[a-f\d-]{8,36}$/i.test(prefix)) return []
      return store.discussionIds(mine(principal).id, prefix)
    },
    discussionSource(principal, id, connection) {
      const me = mine(principal)
      return discussionRead(async db => {
        const rows = await discussionRows(db, me, id), root = rows[0]
        if (!root) return null
        await answered(rows, db)
        return { id: root.taskId, body: root.body, fromId: root.fromId, fromName: root.fromName, createdAt: root.createdAt,
          people: rows.map(row => ({ id: row.toId, name: row.toName, state: stateOf(row) })) }
      }, connection)
    },
    discussionAssign(principal, id, people, connection) {
      const me = mine(principal)
      return discussionWrite(async db => {
        const rows = await discussionRows(db, me, id), root = rows[0]
        if (!root) throw taskMissing()
        const existing = new Set(rows.map(row => row.toId))
        for (const p of new Map(people.map(p => [p.id, p])).values()) {
          if (existing.has(p.id) || p.id === root.fromId) continue
          // Sent as the member who invited them, never in the originator's name; who started the task is kept beside it.
          await db.add({ id: randomUUID(), fromId: me.id, fromName: me.name, fromAgent: null, toId: p.id,
            toName: p.name, body: root.body, attachments: [], taskId: root.taskId,
            marks: { thread: `task:${root.taskId}`, taskOrigin: { id: root.fromId, name: root.fromName } },
            requestId: `discussion-add:${discussionHash(root.taskId, p.id)}` })
        }
      }, connection)
    },
    discussionClose(principal, id, outcome, summary, connection) {
      const me = mine(principal)
      if (!['done', 'declined', 'cancelled'].includes(outcome)) throw appError('TASK_INVALID', 400, undefined, { key: 'threads.state' })
      return discussionWrite(async db => {
        const rows = await discussionRows(db, me, id)
        if (!rows.length) throw taskMissing()
        const open = rows.filter(row => !row.outcome)
        await db.closeDiscussion(rows[0].taskId, open.map(row => row.id), outcome, [...String(summary ?? '')].slice(0, noteMax).join(''))
      }, connection)
    },
    discussionPrior(principal, id, { requestId, main = false }, connection) {
      const me = mine(principal)
      return discussionRead(async db => {
        const root = (await discussionRows(db, me, id))[0]
        if (!root) return null
        const prior = await db.byDiscussionRequest(me.id, discussionPostPrefix(root.taskId, requestId, main))
        return prior ? view(prior, me.id) : null
      }, connection)
    },
    discussionPost(principal, id, people, { requestId, body, main = false }, _via, connection) {
      const me = mine(principal)
      if (typeof requestId !== 'string' || !requestId.trim()) throw appError('TASK_INVALID', 400, undefined, { key: 'threads.request' })
      const text = typeof body === 'string' ? body.trim() : ''
      if (!text || text.length > bodyMax) throw appError('TASK_INVALID', 400, { max: bodyMax }, { key: 'threads.textLength' })
      const recipients = [...new Map(people.filter(p => p.id !== me.id).map(p => [p.id, p])).values()]
      return discussionWrite(async db => {
        const rows = await discussionRows(db, me, id), root = rows[0]
        if (!root) throw taskMissing()
        const eligible = new Set([root.fromId, ...rows.map(row => row.toId)])
        if (recipients.some(p => !eligible.has(p.id))) throw discussionForbidden()
        const prefix = discussionPostPrefix(root.taskId, requestId, main)
        const deliveries = recipients.map(person => ({ person, key: prefix + discussionHash(person.id).slice(0, 32) }))
          .sort((left, right) => left.key.localeCompare(right.key))
        let first
        for (const { person: p, key } of deliveries) {
          const row = await db.add({ id: randomUUID(), fromId: me.id, fromName: me.name, toId: p.id, toName: p.name, body: text,
            attachments: [],
            requestId: key,
            marks: { discussionPost: main ? 'result' : 'reply', ...(main ? {} : { thread: `task:${root.taskId}` }) },
          })
          first ??= row
        }
        return first ? view(first, me.id) : null
      }, connection)
    },
  }
}

export function createMemoryDiscussionStore(rows, now) {
  return {
    async discussionTransaction(fn, connection) {
      const store = this
      const inserted = []
      try {
        return await fn({ ...store, async add(row) {
          try { return await store.add(row, connection) }
          finally { if (rows.some(saved => saved.id === row.id)) inserted.push(row.id) }
        } })
      } catch (error) {
        for (const id of inserted) await store.purge(id)
        throw error
      }
    },
    async discussionIds(userId, prefix) {
      return [...new Set(rows.filter(r => r.taskId?.startsWith(prefix) &&
        (r.fromId === userId && !r.fromDeletedAt || r.toId === userId && !r.toDeletedAt)).map(r => r.taskId))].slice(0, 2)
    },
    async byDiscussionRequest(fromId, prefix) {
      const row = rows.filter(r => r.fromId === fromId && r.requestId?.startsWith(prefix))
        .sort((left, right) => left.requestId.localeCompare(right.requestId))[0]
      return row ? { ...row } : null
    },
    async closeDiscussion(taskId, ids, outcome, note) {
      const selected = new Set(ids), at = now()
      for (const r of rows) if (r.taskId === taskId && selected.has(r.id) && !r.outcome) {
        Object.assign(r, { outcome, outcomeNote: note, outcomeAt: at, outcomeToldAt: at })
      }
    },
  }
}

export function createSqlDiscussionStore(pool, view, connectStore) {
  return {
    async discussionTransaction(fn, connection) {
      const c = connection || await pool.getConnection()
      try {
        if (!connection) await c.beginTransaction()
        const result = await fn(connectStore(c))
        if (!connection) await c.commit()
        return result
      } catch (error) {
        if (!connection) await c.rollback()
        throw error
      } finally {
        if (!connection) c.release()
      }
    },
    async discussionIds(userId, prefix) {
      const [rows] = await pool.query(`SELECT DISTINCT task_id FROM kb_messages WHERE task_id LIKE ? AND
        ((from_id=? AND from_deleted_at IS NULL) OR (to_id=? AND to_deleted_at IS NULL)) LIMIT 2`, [`${prefix}%`, userId, userId])
      return rows.map(row => row.task_id)
    },
    async byDiscussionRequest(fromId, prefix) {
      const [rows] = await pool.query('SELECT * FROM kb_messages WHERE from_id=? AND request_id LIKE ? ORDER BY request_id LIMIT 1', [fromId, `${prefix}%`])
      return rows[0] ? view(rows[0]) : null
    },
    async closeDiscussion(taskId, ids, outcome, note) {
      if (!ids.length) return
      const at = new Date()
      await pool.query('UPDATE kb_messages SET outcome=?,outcome_note=?,outcome_at=?,outcome_told_at=? WHERE task_id=? AND id IN (?) AND outcome IS NULL',
        [outcome, note, at, at, taskId, ids])
    },
  }
}
