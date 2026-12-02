// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { acquireNamedLock, createDrain, createInstanceRuntime, LEADER_LOCK, startInstance, withNamedLock } from '../server/runtime-lifecycle.mjs'
import { createProjectOperationStore } from '../server/knowledge-base-project-operations.mjs'

/** The part of MySQL named locks the runtime relies on: held per session, freed when it ends. */
function lockServer() {
  const locks = new Map(), connections = [], stats = { instanceChecks: 0 }
  let nextId = 1
  const session = () => {
    const id = nextId++, state = { closed: false }, events = new EventEmitter()
    const free = () => { for (const [name, owner] of locks) if (owner === id) locks.delete(name) }
    const close = () => { if (state.closed) return; state.closed = true; free() }
    const item = {
      id, on: (...args) => events.on(...args),
      async query(sql, [name] = []) {
        if (sql.includes('CONNECTION_ID') && String(name).startsWith('ov-platform.instance.')) stats.instanceChecks++
        if (state.closed) throw new Error('connection closed')
        // MySQL rejects longer names (ER_USER_LOCK_WRONG_NAME); an instance id is a 36-character UUID.
        if (String(name).length > 64) throw new Error(`User-level lock name '${name}' should not exceed 64 characters.`)
        if (sql.includes('GET_LOCK')) {
          if (!locks.has(name)) locks.set(name, id)
          return [[{ got: locks.get(name) === id ? 1 : 0 }]]
        }
        if (sql.includes('CONNECTION_ID')) return [[{ mine: locks.get(name) === id ? 1 : 0 }]]
        if (sql.includes('IS_USED_LOCK')) return [[{ alive: locks.has(name) ? 1 : 0 }]]
        throw new Error(`unexpected query ${sql}`)
      },
      async end() { close() },
      destroy() {
        if (state.closed) return
        close()
        if (events.listenerCount('error')) events.emit('error', new Error('connection closed'))
      },
    }
    connections.push(item)
    return item
  }
  const pool = session()
  return { locks, connections, stats, connect: async () => session(), query: (...args) => pool.query(...args), disconnect: index => connections[index]?.destroy(), disconnectAll: () => connections.forEach(connection => connection.destroy()) }
}
function namedLockPool() {
  const locks = new Map(), connections = []
  let nextId = 1
  const connection = () => {
    const id = nextId++, released = { value: false }
    const waitForLock = async (name, seconds) => {
      const deadline = Date.now() + seconds * 1000
      while (locks.has(name) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 2))
      if (locks.has(name)) return 0
      locks.set(name, id)
      return 1
    }
    const item = {
      async query(sql, [name, seconds] = []) {
        if (sql.includes('GET_LOCK')) return [[{ got: await waitForLock(name, Number(seconds)) }]]
        if (sql.includes('RELEASE_LOCK')) { if (locks.get(name) === id) locks.delete(name); return [[{ released: 1 }]] }
        throw new Error(`unexpected query ${sql}`)
      },
      release() { released.value = true },
      released,
    }
    connections.push(item)
    return item
  }
  return { locks, connections, getConnection: async () => connection() }
}
const quiet = { info() {}, warn() {}, error() {} }
const until = async check => { for (let i = 0; i < 200; i++) { if (await check()) return; await new Promise(r => setTimeout(r, 5)) } throw new Error('timeout') }

describe('leader lock', () => {
  it('starts background work only in the leading instance and hands over when it stops', async () => {
    const db = lockServer()
    const options = { connect: db.connect, query: db.query, retryMs: 5, keepaliveMs: 10_000, log: quiet }
    // Real ids are UUIDs; the lock names built from them must fit MySQL's limit.
    const old = createInstanceRuntime(options), fresh = createInstanceRuntime(options)
    const started = []
    old.whenLeader(() => started.push('old'))
    fresh.whenLeader(() => started.push('new-1'))
    fresh.whenLeader(async () => { started.push('new-2') })
    expect(await old.lead()).toBe(true)
    const waiting = fresh.lead()
    await new Promise(r => setTimeout(r, 30))
    expect(started).toEqual(['old'])
    expect(fresh.isLeader()).toBe(false)
    // Both instances are alive while they overlap, so neither treats the other's tasks as orphans.
    expect(await old.isAlive(fresh.id)).toBe(true)
    expect(await fresh.isAlive(old.id)).toBe(true)
    await old.release()
    expect(await waiting).toBe(true)
    expect(started).toEqual(['old', 'new-1', 'new-2'])
    expect(await fresh.isAlive(old.id)).toBe(false)
    expect(await fresh.isAlive('')).toBe(false)
    await fresh.release()
    expect(db.locks.size).toBe(0)
  })

  it('keeps leading after a dropped session when nobody else took over, and stops when someone did', async () => {
    const db = lockServer(), onLost = vi.fn()
    const leader = createInstanceRuntime({ connect: db.connect, query: db.query, id: 'a', retryMs: 5, keepaliveMs: 10, log: quiet, onLost })
    await leader.lead()
    db.locks.delete(LEADER_LOCK) // the server dropped the session's lock
    await until(() => db.locks.has(LEADER_LOCK))
    expect(leader.isLeader()).toBe(true)
    expect(onLost).not.toHaveBeenCalled()
    db.locks.set(LEADER_LOCK, 'someone-else')
    await until(() => onLost.mock.calls.length === 1)
    expect(leader.isLeader()).toBe(false)
    await leader.release()
  })

  it('reconnects a leader after a real connection loss when nobody takes over', async () => {
    const db = lockServer(), onLost = vi.fn()
    const leader = createInstanceRuntime({ connect: db.connect, query: db.query, retryMs: 2, keepaliveMs: 5, log: quiet, onLost })
    expect(await leader.lead()).toBe(true)
    const before = db.connections.length
    db.disconnect(before - 1)
    await until(() => db.connections.length === before + 1 && leader.isLeader() && db.locks.has(LEADER_LOCK))
    expect(onLost).not.toHaveBeenCalled()
    expect(db.stats.instanceChecks).toBe(0)
    expect(db.connections).toHaveLength(before + 1)
    await leader.release()
  })

  it('reports one loss when another instance takes the leader lock during a real connection loss', async () => {
    const db = lockServer(), onLost = vi.fn()
    const leader = createInstanceRuntime({ connect: db.connect, query: db.query, retryMs: 2, keepaliveMs: 5, log: quiet, onLost })
    expect(await leader.lead()).toBe(true)
    const before = db.connections.length
    db.disconnect(before - 1)
    const replacement = createInstanceRuntime({ connect: db.connect, query: db.query, retryMs: 2, keepaliveMs: 5, log: quiet })
    expect(await replacement.lead()).toBe(true)
    await until(() => onLost.mock.calls.length === 1)
    expect(leader.isLeader()).toBe(false)
    expect(onLost).toHaveBeenCalledTimes(1)
    expect(db.connections).toHaveLength(before + 2)
    await replacement.release()
    await leader.release()
  })

  it('reconnects an attending instance after a real connection loss without touching the leader lock', async () => {
    const db = lockServer(), onLost = vi.fn()
    const standby = createInstanceRuntime({ connect: db.connect, query: db.query, retryMs: 2, keepaliveMs: 30_000, log: quiet, onLost })
    const observer = createInstanceRuntime({ connect: db.connect, query: db.query, retryMs: 2, keepaliveMs: 5, log: quiet })
    expect(await standby.attend()).toBe(true)
    expect(await observer.isAlive(standby.id)).toBe(true)
    const before = db.connections.length
    db.disconnect(before - 1)
    await until(() => db.connections.length === before + 1 && db.locks.has(`ov-platform.instance.${standby.id}`))
    expect(await observer.isAlive(standby.id)).toBe(true)
    expect(standby.isLeader()).toBe(false)
    expect(db.locks.has(LEADER_LOCK)).toBe(false)
    expect(onLost).not.toHaveBeenCalled()
    expect(db.connections).toHaveLength(before + 1)
    await standby.release()
  })

  it('standby attends its own lock and never takes the leader lock', async () => {
    const db = lockServer()
    const leader = createInstanceRuntime({ connect: db.connect, query: db.query, retryMs: 5, keepaliveMs: 5, log: quiet })
    const standby = createInstanceRuntime({ connect: db.connect, query: db.query, retryMs: 5, keepaliveMs: 5, log: quiet })
    const replacement = createInstanceRuntime({ connect: db.connect, query: db.query, retryMs: 5, keepaliveMs: 5, log: quiet })
    expect(await startInstance(leader, true)).toBe(true)
    expect(await startInstance(standby, false)).toBe(true)
    expect(standby.isLeader()).toBe(false)
    expect(await leader.isAlive(standby.id)).toBe(true)
    const standbyLock = [...db.locks.keys()].find(name => name.includes(standby.id))
    db.locks.delete(standbyLock)
    await until(() => db.locks.get(standbyLock) !== undefined)
    expect(await leader.isAlive(standby.id)).toBe(true)
    const replacementWaiting = startInstance(replacement, true)
    await leader.release()
    expect(await replacementWaiting).toBe(true)
    expect(standby.isLeader()).toBe(false)
    expect(replacement.isLeader()).toBe(true)
    expect(await replacement.isAlive(standby.id)).toBe(true)
    await replacement.release()
    await standby.release()
  })

  it('a task that fails to start does not block the ones after it', async () => {
    const db = lockServer(), order = []
    const runtime = createInstanceRuntime({ connect: db.connect, query: db.query, retryMs: 5, log: quiet })
    runtime.whenLeader(() => { throw new Error('boom') })
    runtime.whenLeader(() => order.push('next'))
    await runtime.lead()
    runtime.whenLeader(() => order.push('late'))
    await until(() => order.length === 2)
    expect(order).toEqual(['next', 'late'])
    await runtime.release()
  })
})

describe('startup migration lock', () => {
  it('acquires, waits, rejects on timeout, and releases after errors', async () => {
    const pool = namedLockPool()
    const first = await acquireNamedLock(pool, 'ov-platform.startup', 0)
    // The waiter's budget is far longer than the test may run: it is released after 10 ms, and what is
    // checked is that it then gets the lock. With a 1 s budget it timed out whenever the machine stalled
    // for a second (seen once in the local gate on a busy machine), failing with an unhandled rejection.
    const waiting = acquireNamedLock(pool, 'ov-platform.startup', 60)
    await new Promise(resolve => setTimeout(resolve, 10))
    await first()
    const second = await waiting
    await second()

    const held = await acquireNamedLock(pool, 'ov-platform.startup', 0)
    await expect(acquireNamedLock(pool, 'ov-platform.startup', 0)).rejects.toThrow('lock ov-platform.startup is busy')
    await held()

    await expect(withNamedLock(pool, 'ov-platform.startup', 0, async () => { throw new Error('migration failed') })).rejects.toThrow('migration failed')
    const afterFailure = await acquireNamedLock(pool, 'ov-platform.startup', 0)
    await afterFailure()
    expect(pool.locks.size).toBe(0)
    expect(pool.connections.every(item => item.released.value)).toBe(true)
  })
})

describe('drain', () => {
  const fakeServer = () => ({ close: vi.fn(), closeIdleConnections: vi.fn(), closeAllConnections: vi.fn() })
  const request = drain => {
    const res = Object.assign(new EventEmitter(), { headers: {}, setHeader(name, value) { this.headers[name] = value } })
    drain.middleware({}, res, () => {})
    return res
  }

  it('closes the listener at once, waits for in-flight requests and loops, then runs stop hooks', async () => {
    const drain = createDrain({ timeoutMs: 5_000, log: quiet }), server = fakeServer(), order = []
    let finishLoop
    drain.every(5, () => new Promise(resolve => { finishLoop = resolve }))
    await until(() => finishLoop)
    const inFlight = request(drain)
    drain.onStop(() => order.push('hook'))
    drain.alsoWaitFor(async () => { order.push('extra') })
    const stopped = drain.shutdown(server).then(() => order.push('stopped'))
    expect(server.close).toHaveBeenCalled()
    expect(drain.isDraining()).toBe(true)
    // A request that still arrives on a kept-alive connection is served, and told to close the connection.
    const late = request(drain)
    expect(late.headers.Connection).toBe('close')
    late.emit('finish')
    await new Promise(r => setTimeout(r, 20))
    expect(order).toEqual(['extra'])
    inFlight.emit('finish'); inFlight.emit('close')
    await new Promise(r => setTimeout(r, 20))
    expect(order).toEqual(['extra'])
    finishLoop()
    await stopped
    expect(order).toEqual(['extra', 'hook', 'stopped'])
    expect(drain.stats()).toEqual({ inFlight: 0, background: 0 })
  })

  it('stops scheduling loops and gives up waiting after the timeout', async () => {
    const drain = createDrain({ timeoutMs: 30, log: quiet }), tick = vi.fn()
    drain.every(5, tick)
    drain.after(5, tick)
    request(drain) // never finishes
    await drain.shutdown(fakeServer())
    const calls = tick.mock.calls.length
    await new Promise(r => setTimeout(r, 30))
    expect(tick.mock.calls.length).toBe(calls)
  })

  it('does not overlap runs of one loop', async () => {
    const drain = createDrain({ log: quiet })
    let running = 0, peak = 0, release
    drain.every(2, async () => { running++; peak = Math.max(peak, running); await new Promise(r => { release = r }); running-- }, { immediately: true })
    await new Promise(r => setTimeout(r, 30))
    expect(peak).toBe(1)
    release()
    await drain.shutdown(fakeServer())
  })
})

describe('work owned by another live instance is not treated as interrupted', () => {
  it('operation recovery leaves operations this process claimed and has not finished', async () => {
    const queries = []
    const pool = { query: async (sql, params) => {
      queries.push([sql, params])
      if (sql.startsWith('INSERT')) return [{ affectedRows: 1 }]
      if (sql.startsWith('SELECT')) return [[{ id: params.at(-1) === 'k1' ? 'op-1' : 'op-2', state: 'running', result: null }]]
      return [{}]
    } }
    const store = createProjectOperationStore(pool)
    await store.claim({ id: 'op-1', scope: 's', key: 'k1', hash: 'h', kind: 'k', spaceId: 'sp' })
    await store.claim({ id: 'op-2', scope: 's', key: 'k2', hash: 'h', kind: 'k', spaceId: 'sp' })
    await store.update('s', 'op-2', 'completed', {})
    await store.recover()
    const [sql, params] = queries.at(-1)
    expect(sql).toContain('AND id NOT IN (?)')
    expect(params).toEqual([['op-1']])
    await store.update('s', 'op-1', 'completed', {})
    await store.recover()
    expect(queries.at(-1)[0]).not.toContain('NOT IN')
  })

})
