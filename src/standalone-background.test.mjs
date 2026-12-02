// @vitest-environment node
import { expect, it } from 'vitest'
import { createNoteCounts } from '../server/knowledge-base-projects.mjs'
import { shouldRunBackgroundTasks, startInstance } from '../server/runtime-lifecycle.mjs'

it('独立实例后台任务开关默认开启', () => {
  expect(shouldRunBackgroundTasks({})).toBe(true)
})

it('独立实例后台任务开关显式 false 时关闭', () => {
  expect(shouldRunBackgroundTasks({ POTLUCK_BACKGROUND_ENABLED: 'false' })).toBe(false)
})

it('独立实例后台任务开关的其他值保持开启', () => {
  expect(shouldRunBackgroundTasks({ POTLUCK_BACKGROUND_ENABLED: '0' })).toBe(true)
})

it('后台关闭时只参加实例锁，后台开启时才申请主锁', async () => {
  const calls = []
  const runtime = {
    attend: async () => { calls.push('attend') },
    lead: async () => { calls.push('lead') },
  }
  await startInstance(runtime, false)
  await startInstance(runtime, true)
  expect(calls).toEqual(['attend', 'lead'])
})

it('后台任务关闭时，项目笔记数量仍由每个实例启动自己的刷新', async () => {
  expect(shouldRunBackgroundTasks({ POTLUCK_BACKGROUND_ENABLED: 'false' })).toBe(false)
  let calls = 0
  const counts = createNoteCounts({
    projects: async () => [{ id: 'p1', name: '项目' }],
    count: async () => { calls++; return 7 },
    everyMs: 60_000,
  })
  counts.start()
  try {
    for (let i = 0; i < 20 && calls === 0; i++) await new Promise(resolve => setTimeout(resolve, 5))
    expect(calls).toBe(1)
    expect(counts.get('p1')).toBe(7)
  } finally { counts.stop() }
})
