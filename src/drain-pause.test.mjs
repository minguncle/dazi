// @vitest-environment node
import { expect, it } from 'vitest'
import { createDrain } from '../server/runtime-lifecycle.mjs'

const quiet = { info: () => {}, warn: () => {}, error: () => {} }

it('暂停后台：循环不再跑，等手上那一轮跑完才算停稳，请求照常进来', async () => {
  const drain = createDrain({ timeoutMs: 5_000, log: quiet })
  let ticks = 0, release
  const busy = new Promise(resolve => { release = resolve })
  drain.every(10, async () => { ticks++; if (ticks === 1) await busy })
  await new Promise(resolve => setTimeout(resolve, 40))
  expect(ticks).toBe(1)
  let settled = false
  const paused = drain.pauseLoops().then(value => { settled = true; return value })
  await new Promise(resolve => setTimeout(resolve, 40))
  expect(settled).toBe(false)
  release()
  expect(await paused).toBe(true)
  await new Promise(resolve => setTimeout(resolve, 40))
  expect(ticks).toBe(1)
  // Loops asked for after the pause never start; requests still pass the middleware.
  expect(drain.every(10, () => { ticks++ })).toBeNull()
  expect(drain.after(10, () => { ticks++ })).toBeNull()
  await new Promise(resolve => setTimeout(resolve, 40))
  expect(ticks).toBe(1)
  let passed = false
  const res = { once: () => {}, setHeader: () => {} }
  drain.middleware({}, res, () => { passed = true })
  expect(passed).toBe(true)
  expect(drain.isPaused()).toBe(true)
  expect(drain.isDraining()).toBe(false)
})

it('暂停后台也等请求发起的收尾工作；等不完到时间就放弃并回 false', async () => {
  const drain = createDrain({ timeoutMs: 5_000, log: quiet })
  void drain.track(new Promise(() => {}))
  expect(await drain.pauseLoops(50)).toBe(false)
})

it('暂停钩子（邮件这类自己跑的后台）在暂停时先停，关停时不再停第二次；只关停时也会停一次', async () => {
  const stops = []
  const paused = createDrain({ timeoutMs: 1_000, log: quiet })
  paused.onPause(() => { stops.push('paused') })
  expect(await paused.pauseLoops()).toBe(true)
  await paused.shutdown(null)
  expect(stops).toEqual(['paused'])
  const stopped = createDrain({ timeoutMs: 1_000, log: quiet })
  stopped.onPause(() => { stops.push('stopped') })
  await stopped.shutdown(null)
  expect(stops).toEqual(['paused', 'stopped'])
})

it('暂停钩子卡住时，暂停也按时间放弃，不会一直等', async () => {
  const drain = createDrain({ timeoutMs: 5_000, log: quiet })
  drain.onPause(() => new Promise(() => {}))
  expect(await drain.pauseLoops(50)).toBe(false)
})
