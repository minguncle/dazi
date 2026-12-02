import { addressBucket } from './client-address.mjs'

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
    wait(key, pending = 0) {
      const at = now(), entry = seen.get(key)
      if (pending >= limit) return 1
      if (!live(entry, at) || entry.count + pending < limit) return 0
      return Math.max(1, Math.ceil((entry.since + windowMs - at) / 1000))
    },
    fail(key) {
      const at = now(), entry = seen.get(key)
      if (live(entry, at)) { entry.count++; return }
      seen.delete(key)
      if (seen.size >= maxKeys) seen.delete(seen.keys().next().value)
      seen.set(key, { since: at, count: 1 })
    },
    clear(key) { seen.delete(key) },
  }
}

export function createLoginLimiter({ ip = LOGIN_LIMITS.ip, account = LOGIN_LIMITS.account, now = () => Date.now(), maxKeys = 20_000 } = {}) {
  const byIp = failureWindow(ip, now, maxKeys), byAccount = failureWindow(account, now, maxKeys)
  const addresses = new Map(), accounts = new Map()
  let total = 0
  function release(map, key) {
    const count = map.get(key) - 1
    if (count) map.set(key, count)
    else map.delete(key)
  }
  return {
    reserve(source, login) {
      const address = addressBucket(source)
      const ipPending = addresses.get(address) || 0, userPending = accounts.get(login) || 0
      const wait = Math.max(byIp.wait(address, ipPending), byAccount.wait(login, userPending))
      if (wait || userPending >= 4 || total >= 32) return { wait: wait || 1 }
      addresses.set(address, ipPending + 1)
      accounts.set(login, userPending + 1)
      total++
      return { finish(success) {
        release(addresses, address)
        release(accounts, login)
        total--
        if (success) byAccount.clear(login)
        else { byIp.fail(address); byAccount.fail(login) }
      } }
    },
    /** Seconds to wait before this address may try this login name again; 0 when it may try now. */
    wait(address, login) { return Math.max(byIp.wait(addressBucket(address)), byAccount.wait(login)) },
    failed(address, login) { byIp.fail(addressBucket(address)); byAccount.fail(login) },
    succeeded(login) { byAccount.clear(login) },
  }
}
