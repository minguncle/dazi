// @vitest-environment node
import { expect, test } from 'vitest'
import { resolveListenAddress } from '../server/listen-config.mjs'

test('the service-specific listener settings win over HOST and PORT', () => {
  expect(resolveListenAddress({ POTLUCK_HOST: '0.0.0.0', POTLUCK_PORT: '8787' })).toStrictEqual({ host: '0.0.0.0', port: 8787 })
  expect(resolveListenAddress({ POTLUCK_HOST: '0.0.0.0', POTLUCK_PORT: '8787', HOST: '127.0.0.1', PORT: '8092' })).toStrictEqual({ host: '0.0.0.0', port: 8787 })
})

test('HOST and PORT alone set the listener, and an invalid port is refused', () => {
  expect(resolveListenAddress({ HOST: '127.0.0.1', PORT: '9876' })).toStrictEqual({ host: '127.0.0.1', port: 9876 })
  expect(resolveListenAddress({})).toStrictEqual({ host: '127.0.0.1', port: 8787 })
  expect(() => resolveListenAddress({ POTLUCK_PORT: 'invalid' })).toThrow(/Invalid Potluck port/)
})
