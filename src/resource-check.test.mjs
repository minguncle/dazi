// @vitest-environment node
import { expect, test, vi } from 'vitest'
import { createResourceChecker } from '../server/resource-check.mjs'

const config = { openvikingUrl: 'https://ov.test' }
const slow = () => Object.assign(new Error('OpenViking 请求超时（OV_TIMEOUT）'), { code: 'OV_TIMEOUT', retryable: true })
const missing = () => Object.assign(new Error('RESOURCE_NOT_FOUND'), { code: 'OV_NOT_FOUND' })

test('a slow stat is retried instead of marking the library unreadable', async () => {
  const stat = vi.fn().mockRejectedValueOnce(slow()).mockResolvedValueOnce({ isDir: true })
  const check = createResourceChecker({ stat })
  expect(await check('viking://resources/a', config)).toEqual({ isDir: true })
  expect(stat).toHaveBeenCalledTimes(2)
  expect(stat).toHaveBeenLastCalledWith('viking://resources/a', config, { timeoutMs: 15_000 })
})

test('a library confirmed a moment ago is not stat-ed again, and survives a stalled network for a few minutes', async () => {
  let clock = 0
  const stat = vi.fn().mockResolvedValueOnce({ isDir: true })
  const check = createResourceChecker({ stat, now: () => clock })
  await check('viking://resources/a', config)
  clock = 30_000
  expect(await check('viking://resources/a', config)).toBe(true)
  expect(stat).toHaveBeenCalledTimes(1)
  // After a minute it is checked again; if the network stalls, the recent confirmation still counts.
  clock = 3 * 60_000
  stat.mockRejectedValue(slow())
  expect(await check('viking://resources/a', config)).toBe(true)
  expect(stat).toHaveBeenCalledTimes(3)
  // Too old to rely on: the failure is reported.
  clock = 9 * 60_000
  await expect(check('viking://resources/a', config)).rejects.toMatchObject({ code: 'OV_TIMEOUT' })
})

test('"not found" is believed at once, even for a library confirmed earlier', async () => {
  let clock = 0
  const stat = vi.fn().mockResolvedValueOnce({ isDir: true }).mockRejectedValue(missing())
  const check = createResourceChecker({ stat, now: () => clock })
  await check('viking://resources/a', config)
  clock = 2 * 60_000
  await expect(check('viking://resources/a', config)).rejects.toMatchObject({ message: 'RESOURCE_NOT_FOUND' })
  expect(stat).toHaveBeenCalledTimes(2) // no retry for a definite answer
  clock = 2 * 60_000 + 1
  stat.mockRejectedValue(slow())
  await expect(check('viking://resources/a', config)).rejects.toMatchObject({ code: 'OV_TIMEOUT' })
})

test('confirmations are kept per OpenViking address and per directory', async () => {
  const stat = vi.fn().mockResolvedValue({ isDir: true })
  const check = createResourceChecker({ stat })
  await check('viking://resources/a', config)
  await check('viking://resources/b', config)
  await check('viking://resources/a', { openvikingUrl: 'https://other.test' })
  expect(stat).toHaveBeenCalledTimes(3)
})
