// @vitest-environment node
import { readFileSync } from 'node:fs'
import { expect, test, vi } from 'vitest'
import { clientAddress, addressBucket } from '../server/client-address.mjs'
import { createLoginLimiter } from '../server/login-limits.mjs'

const request = (peer, real, chain) => ({
  socket: { remoteAddress: peer },
  get: header => ({ 'x-real-ip': real, 'x-forwarded-for': chain })[header],
})

test('the Compose gateway accepts the real address; a standalone process only trusts loopback by default', () => {
  const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8')
  const proxies = compose.match(/POTLUCK_TRUSTED_PROXIES: "\$\{POTLUCK_TRUSTED_PROXIES:-(.*?)\}"/)[1]
  const req = request('::ffff:172.18.0.1', '192.0.2.17', '198.51.100.3')
  expect(clientAddress({ POTLUCK_TRUSTED_PROXIES: proxies })(req)).toBe('192.0.2.17')
  expect(clientAddress({})(req)).toBe('172.18.0.1')
  const standalone = clientAddress({})
  expect(standalone(request('127.255.0.1', '192.0.2.17', '198.51.100.3'))).toBe('192.0.2.17')
  for (const real of [undefined, 'invalid', '192.0.2.17, 198.51.100.3']) {
    expect(standalone(request('::1', real, '198.51.100.3'))).toBe('::1')
  }
})

test('XFF validates every hop and only trusts the configured IPv4 and IPv6 ranges', () => {
  const address = clientAddress({ POTLUCK_CLIENT_IP_HEADER: 'x-forwarded-for', POTLUCK_TRUSTED_PROXIES: '10.1.0.0/16,2001:db8:4::/48,::ffff:c000:200/120' })
  const from = chain => address(request('2001:db8:4::8', '203.0.113.9', chain))
  expect(from('203.0.113.8, 10.2.0.1, 10.1.0.1, 2001:db8:4:1::9')).toBe('10.2.0.1')
  expect(from('::ffff:192.0.2.22, 10.1.0.2')).toBe('192.0.2.22')
  for (const chain of [undefined, 'invalid, 10.2.0.1', '10.2.0.1,', ',10.1.0.1']) {
    expect(from(chain)).toBe('2001:db8:4::8')
  }
  expect(address(request('2001:db8:5::1', '192.0.2.2', '192.0.2.3'))).toBe('2001:db8:5::1')
})

test('invalid configured items are warned about and ignored', () => {
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const address = clientAddress({ POTLUCK_TRUSTED_PROXIES: '127.0.0.1,10.0.0.0/33,bad-host' })
    expect(warning).toHaveBeenCalledTimes(2)
    expect(address(request('10.0.0.1', '192.0.2.1'))).toBe('10.0.0.1')
    expect(address(request('127.0.0.1', '192.0.2.1'))).toBe('192.0.2.1')
  } finally { warning.mockRestore() }
})

test('IPv6 attempts (including pending checks) share a /64; mapped IPv4 uses one address', () => {
  const limiter = createLoginLimiter({ ip: { limit: 1, windowMs: 60000 } })
  const attempt = limiter.reserve('2001:db8::1', 'one')
  expect(limiter.reserve('2001:0db8:0:0:ab::2', 'two').wait).toBeGreaterThan(0)
  attempt.finish(false)
  expect(limiter.wait('2001:db8::ffff', 'two')).toBeGreaterThan(0)
  expect(limiter.wait('2001:db8:0:1::1', 'two')).toBe(0)
  expect(addressBucket('::1')).toBe(addressBucket('::192.0.2.1'))
  limiter.failed('::ffff:c000:205', 'three')
  expect(limiter.wait('192.0.2.5', 'four')).toBeGreaterThan(0)
  expect(limiter.wait('192.0.2.6', 'four')).toBe(0)
})

test('new sources and accounts can try when both tables are full; only the oldest window is evicted', () => {
  const window = { limit: 1, windowMs: 60000 }
  const limiter = createLoginLimiter({ ip: window, account: window, maxKeys: 2 })
  for (let i = 1; i <= 3; i++) {
    const attempt = limiter.reserve('192.0.2.' + i, 'account' + i)
    expect(attempt.wait).toBeUndefined()
    attempt.finish(false)
  }
  expect(limiter.wait('192.0.2.1', 'account1')).toBe(0)
  expect(limiter.wait('192.0.2.2', 'new')).toBeGreaterThan(0)
  expect(limiter.wait('192.0.2.4', 'account2')).toBeGreaterThan(0)
})
