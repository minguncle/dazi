/**
 * Failed sign-ins, counted per source address and per login name, in this process only: each instance keeps its own
 * count and a restart forgets it, which is close enough for slowing down guessing. A login name that does not exist
 * is counted like one that does, so the limit says nothing about who has an account.
 *
 * Within a window of `windowMs`, `limit` failures stop further tries from that address, or for that login name, until
 * the window has passed. A sign-in that works clears the count for its login name (not for the address: an office
 * behind one address is not let off because one person got in).
 */
export const LOGIN_LIMITS = Object.freeze({ ip: { limit: 30, windowMs: 15 * 60_000 }, account: { limit: 10, windowMs: 15 * 60_000 } })

function failureWindow({ limit, windowMs }, now, maxKeys) {
  const seen = new Map()
  const live = (entry, at) => entry && at - entry.since < windowMs
  return {
    /** Seconds until this key may try again; 0 when it may now. */
    wait(key) {
      const at = now(), entry = seen.get(key)
      if (!live(entry, at) || entry.count < limit) return 0
      return Math.max(1, Math.ceil((entry.since + windowMs - at) / 1000))
    },
    fail(key) {
      const at = now(), entry = seen.get(key)
      if (live(entry, at)) { entry.count++; return }
      if (seen.size >= maxKeys) for (const [k, v] of seen) if (!live(v, at)) seen.delete(k)
      // Still full of live keys: start over rather than grow without bound.
      if (seen.size >= maxKeys) seen.clear()
      seen.set(key, { since: at, count: 1 })
    },
    clear(key) { seen.delete(key) },
  }
}

export function createLoginLimiter({ ip = LOGIN_LIMITS.ip, account = LOGIN_LIMITS.account, now = () => Date.now(), maxKeys = 20_000 } = {}) {
  const byIp = failureWindow(ip, now, maxKeys), byAccount = failureWindow(account, now, maxKeys)
  return {
    /** Seconds to wait before this address may try this login name again; 0 when it may try now. */
    wait(address, login) { return Math.max(byIp.wait(address), byAccount.wait(login)) },
    failed(address, login) { byIp.fail(address); byAccount.fail(login) },
    succeeded(login) { byAccount.clear(login) },
  }
}
