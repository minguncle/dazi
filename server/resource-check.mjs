// Whether a library's OpenViking directory exists. The test deployment reaches OpenViking over a network hop that
// occasionally stalls for several seconds; a single slow stat must not mark a library unreadable, and a library
// confirmed a moment ago need not be stat-ed again on every call.
const isMissing = error => error?.message === 'RESOURCE_NOT_FOUND' || error?.code === 'OV_NOT_FOUND'

export function createResourceChecker({ stat, timeoutMs = 15_000, retries = 1, freshMs = 60_000, rememberMs = 5 * 60_000, now = Date.now }) {
  const confirmed = new Map() // `${openvikingUrl}\n${uri}` -> time it was last seen
  return async function check(uri, config, { timeoutMs: limit = timeoutMs } = {}) {
    const key = `${config?.openvikingUrl ?? ''}\n${uri}`
    const seen = confirmed.get(key)
    if (seen !== undefined && now() - seen < freshMs) return true
    let lastError
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const result = await stat(uri, config, { timeoutMs: limit })
        if (result === false) { confirmed.delete(key); return false }
        confirmed.set(key, now())
        return result
      } catch (error) {
        // "Not found" is an answer, not a network hiccup: forget it at once and report it.
        if (isMissing(error)) { confirmed.delete(key); throw error }
        lastError = error
      }
    }
    if (seen !== undefined && now() - seen < rememberMs) return true
    throw lastError
  }
}
