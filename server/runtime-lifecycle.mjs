import { randomUUID } from 'node:crypto'

/**
 * Zero-downtime releases briefly run an old and a new container side by side.
 * Background work (recovery, schedulers, notifications) runs only in the instance holding
 * the leader lock; HTTP is served by both. Each instance also holds a lock named after its id,
 * so others can tell whether the owner of a persisted task is still alive.
 */
// MySQL limits lock names to 64 characters; the instance name carries a 36-character id.
export const LEADER_LOCK = 'ov-platform.leader'
const instanceLockName = id => `ov-platform.instance.${id}`

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Disable leader-only schedulers while an independent instance is being validated. */
export function shouldRunBackgroundTasks(env = process.env) {
  return String(env.POTLUCK_BACKGROUND_ENABLED ?? 'true').trim().toLowerCase() !== 'false'
}

export function startInstance(instance, backgroundEnabled) {
  return backgroundEnabled ? instance.lead() : instance.attend()
}

export function createInstanceRuntime({
  connect, query, id = randomUUID(), retryMs = 2_000, keepaliveMs = 30_000, log = console, onLost = () => {},
}) {
  let connection = null, opening = null, leader = false, attending = false, stopped = false, keepalive = null, instanceKeepalive = null, instanceReconnect = null
  const tasks = []

  async function open() {
    if (connection) return connection
    if (opening) return opening
    opening = (async () => {
      const candidate = await connect()
      candidate.on?.('error', () => {
        if (candidate !== connection || !attending || stopped) return
        drop()
        void reconnectAttending()
      })
      try {
        const [[row]] = await candidate.query('SELECT GET_LOCK(?, 0) AS got', [instanceLockName(id)])
        if (Number(row.got) !== 1) throw new Error('instance lock unavailable')
      if (stopped) throw new Error('runtime stopped')
        connection = candidate
        return candidate
      } catch (error) {
        try { candidate.destroy?.() } catch {}
        throw error
      }
    })()
    try { return await opening } finally { opening = null }
  }
  function drop() {
    try { connection?.destroy() } catch {}
    connection = null
  }
  function startInstanceKeepalive() {
    if (instanceKeepalive) return
    instanceKeepalive = setInterval(() => { void verifyInstance() }, keepaliveMs)
    instanceKeepalive.unref?.()
  }
  async function reconnectAttending() {
    if (!attending || stopped) return false
    if (instanceReconnect) return instanceReconnect
    instanceReconnect = (async () => {
      while (attending && !stopped) {
        try {
          const opened = await open()
          if (opened && connection === opened) return true
        }
        catch (error) {
          drop()
          log.error('Potluck instance lock reconnect failed; retrying:', error.message)
          await sleep(retryMs)
        }
      }
      return false
    })()
    try { return await instanceReconnect } finally { instanceReconnect = null }
  }
  async function verifyInstance() {
    if (stopped || !attending) return
    if (!connection) { await reconnectAttending(); return }
    try {
      const [[row]] = await connection.query('SELECT IS_USED_LOCK(?) = CONNECTION_ID() AS mine', [instanceLockName(id)])
      if (Number(row.mine) === 1) return
    } catch {}
    drop()
    await reconnectAttending()
  }
  async function tryLeader() {
    const [[row]] = await (await open()).query('SELECT GET_LOCK(?, 0) AS got', [LEADER_LOCK])
    return Number(row.got) === 1
  }
  async function verify() {
    if (stopped || !leader) return
    try {
      const [[row]] = await connection.query('SELECT IS_USED_LOCK(?) = CONNECTION_ID() AS mine', [LEADER_LOCK])
      if (Number(row.mine) === 1) return
    } catch { drop() }
    // The session ended (the server then frees its locks). Keep leadership only if nobody took it meanwhile.
    for (;;) {
      if (stopped) return
      try {
        if (await tryLeader()) return
        leader = false
        log.error('Potluck lost the leader lock to another instance; shutting down')
        onLost()
        return
      } catch (error) {
        drop()
        log.error('Potluck leader lock check failed; retrying:', error.message)
        await sleep(retryMs)
      }
    }
  }

  return {
    id,
    isLeader: () => leader,
    /** Queues background work to start once this instance leads; order is kept. */
    whenLeader(task) { if (leader) void run(task); else tasks.push(task) },
    /** Retries until this instance leads (or stops), then runs queued tasks in order. */
    async lead() {
      while (!stopped && !leader) {
        try {
          if (await tryLeader()) { leader = true; break }
        } catch (error) {
          drop()
          log.error('Potluck leader lock unavailable; retrying:', error.message)
        }
        await sleep(retryMs)
      }
      if (!leader) return false
      log.info(`Potluck instance ${id} is the leader; starting background work`)
      keepalive = setInterval(() => { void verify() }, keepaliveMs)
      keepalive.unref?.()
      while (tasks.length) await run(tasks.shift())
      return true
    },
    /** Holds this instance's liveness lock without competing for the leader lock. */
    async attend() {
      attending = true
      const alive = await reconnectAttending()
      if (alive) startInstanceKeepalive()
      return alive
    },
    /** Whether the instance that wrote a persisted task still runs. Missing owner: a pre-release record. */
    async isAlive(owner) {
      if (!owner) return false
      if (owner === id) return true
      const [[row]] = await query('SELECT IS_USED_LOCK(?) IS NOT NULL AS alive', [instanceLockName(owner)])
      return Number(row.alive) === 1
    },
    async release() {
      stopped = true
      attending = false
      clearInterval(keepalive)
      clearInterval(instanceKeepalive)
      instanceKeepalive = null
      instanceReconnect = null
      leader = false
      const current = connection
      connection = null
      if (!current) return
      try { await current.end() } catch { try { current.destroy() } catch {} }
    },
  }

  async function run(task) {
    try { await task() } catch (error) { log.error('Potluck background start failed:', error?.message ?? error) }
  }
}

/** Acquires a server-wide named lock and returns a release function. */
export async function acquireNamedLock(pool, name, waitSeconds) {
  const connection = await pool.getConnection()
  let acquired = false
  try {
    const [[row]] = await connection.query('SELECT GET_LOCK(?, ?) AS got', [name, waitSeconds])
    acquired = Number(row.got) === 1
    if (!acquired) throw new Error(`lock ${name} is busy`)
    let released = false
    return async () => {
      if (released) return
      released = true
      await connection.query('SELECT RELEASE_LOCK(?)', [name]).catch(() => {})
      connection.release()
    }
  } catch (error) {
    if (acquired) await connection.query('SELECT RELEASE_LOCK(?)', [name]).catch(() => {})
    connection.release()
    throw error
  }
}

/** Holds a server-wide named lock for fn, waiting up to waitSeconds. */
export async function withNamedLock(pool, name, waitSeconds, fn) {
  const release = await acquireNamedLock(pool, name, waitSeconds)
  try { return await fn() } finally { await release() }
}

/**
 * Tracks in-flight requests and background loops so SIGTERM can drain them: stop loops,
 * close the listener (new connections then go to the other instance), wait, then exit.
 */
export function createDrain({ timeoutMs = 280_000, log = console } = {}) {
  let draining = false
  // Loops paused while requests are still served: background leadership temporarily suspended.
  let paused = false
  let inFlight = 0
  const timers = new Set()
  const running = new Set()
  const idleWaiters = new Set()
  const runningWaiters = new Set()
  const hooks = []
  // Background work that is not a loop here (the mail runtimes): stopped before anything is waited for, once.
  const pauseHooks = []
  let pauseHooksRan = false
  const extraWaits = []
  async function runPauseHooks() {
    if (pauseHooksRan) return
    pauseHooksRan = true
    for (const hook of pauseHooks) { try { await hook() } catch (error) { log.error('Potluck pause hook failed:', error?.message ?? error) } }
  }

  const settle = () => {
    if (!running.size) for (const resolve of runningWaiters) resolve()
    if (!inFlight && !running.size) for (const resolve of idleWaiters) resolve()
  }
  function track(promise) {
    const tracked = Promise.resolve(promise).finally(() => { running.delete(tracked); settle() })
    running.add(tracked)
    tracked.catch(() => {})
    return tracked
  }
  /** setInterval that skips overlapping runs, stops when draining and lets the drain wait for the current run. */
  function every(ms, fn, { immediately = false } = {}) {
    let busy = false
    const tick = () => {
      if (draining || paused || busy) return
      busy = true
      void track(Promise.resolve().then(fn)).catch(() => {}).finally(() => { busy = false })
    }
    if (paused || draining) return null
    const timer = setInterval(tick, ms)
    timer.unref?.()
    timers.add(timer)
    if (immediately) tick()
    return timer
  }
  function after(ms, fn) {
    if (paused || draining) return null
    const timer = setTimeout(() => { timers.delete(timer); if (!draining && !paused) void track(Promise.resolve().then(fn)).catch(() => {}) }, ms)
    timer.unref?.()
    timers.add(timer)
    return timer
  }

  return {
    every, after, track,
    isDraining: () => draining,
    isPaused: () => paused,
    /**
     * Stops the loops and waits (up to timeoutMs) for the background runs already going, including work a request
     * started; requests go on being served. Resolves to false if it gave up waiting.
     */
    async pauseLoops(waitMs = timeoutMs) {
      paused = true
      for (const timer of timers) { clearInterval(timer); clearTimeout(timer) }
      timers.clear()
      log.info(`Potluck pausing background work: ${running.size} run(s) in flight`)
      const quiet = Promise.all([
        runPauseHooks(),
        new Promise(resolve => { runningWaiters.add(resolve); settle() }),
        ...extraWaits.map(fn => Promise.resolve().then(fn).catch(() => {})),
      ]).then(() => true)
      const outcome = await Promise.race([quiet, sleep(waitMs).then(() => false)])
      if (!outcome) log.warn(`Potluck background runs still going after ${waitMs}ms: ${JSON.stringify(this.stats())}`)
      return outcome
    },
    onStop(fn) { hooks.push(fn) },
    /** Stops background work that runs on its own (not a loop of this drain); runs before the waiting, at pause or stop. */
    onPause(fn) { pauseHooks.push(fn) },
    /** Work outside requests and loops (e.g. syncs a request started) that the drain also waits for. */
    alsoWaitFor(fn) { extraWaits.push(fn) },
    middleware(_req, res, next) {
      inFlight++
      let done = false
      const end = () => { if (done) return; done = true; inFlight--; settle() }
      res.once('finish', end)
      res.once('close', end)
      if (draining) res.setHeader('Connection', 'close')
      next()
    },
    stats: () => ({ inFlight, background: running.size }),
    async shutdown(server) {
      if (draining) return
      draining = true
      for (const timer of timers) { clearInterval(timer); clearTimeout(timer) }
      timers.clear()
      log.info(`Potluck draining: ${inFlight} request(s), ${running.size} background run(s) in flight`)
      server?.close(() => {})
      const sweep = setInterval(() => server?.closeIdleConnections?.(), 1_000)
      sweep.unref?.()
      server?.closeIdleConnections?.()
      const idle = Promise.all([
        runPauseHooks(),
        new Promise(resolve => { idleWaiters.add(resolve); settle() }),
        ...extraWaits.map(fn => Promise.resolve().then(fn).catch(() => {})),
      ])
      const timeout = sleep(timeoutMs).then(() => 'timeout')
      const outcome = await Promise.race([idle, timeout])
      clearInterval(sweep)
      if (outcome === 'timeout') log.warn(`Potluck drain timed out after ${timeoutMs}ms: ${JSON.stringify(this.stats())}`)
      else log.info('Potluck drained')
      for (const hook of hooks) { try { await hook() } catch (error) { log.error('Potluck stop hook failed:', error?.message ?? error) } }
      server?.closeAllConnections?.()
    },
  }
}
