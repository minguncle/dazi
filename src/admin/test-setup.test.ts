// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { monotonicClock } from './test-setup'

afterEach(() => vi.restoreAllMocks())

test('the steadied clock follows real time forward and never goes back', () => {
  const readings = [1000, 1005, 600, 990, 1004, 1006]
  const now = monotonicClock(() => readings.shift()!)
  expect([now(), now(), now(), now(), now(), now()]).toEqual([1000, 1005, 1005, 1005, 1005, 1006])
})

// The case from the gate: the handler is attached, then the machine's clock is stepped back before the click.
const Counter = defineComponent({
  setup() {
    const shown = ref(false), clicks = ref(0)
    return () => h('div', [
      h('button', { id: 'show', onClick: () => { shown.value = true } }, '显示'),
      shown.value ? h('button', { id: 'count', onClick: () => { clicks.value += 1 } }, `点了 ${clicks.value} 次`) : null,
    ])
  },
})

test('a click right after a render reaches its handler even when the wall clock was stepped back', async () => {
  let machine = 1_800_000_000_000
  const real = vi.spyOn(Date, 'now').mockImplementation(() => machine)
  // The same wrapper test-setup.ts puts around Date.now for every test under src/admin.
  Date.now = monotonicClock(real as unknown as () => number)
  const wrapper = mount(Counter)
  await wrapper.get('#show').trigger('click')
  machine -= 900
  await wrapper.get('#count').trigger('click')
  expect(wrapper.get('#count').text()).toBe('点了 1 次')
  wrapper.unmount()
})

test('without it Vue drops that click, which is what failed at random in the gate', async () => {
  let machine = 1_800_000_000_000
  vi.spyOn(Date, 'now').mockImplementation(() => machine)
  const wrapper = mount(Counter)
  await wrapper.get('#show').trigger('click')
  machine -= 900
  await wrapper.get('#count').trigger('click')
  expect(wrapper.get('#count').text()).toBe('点了 0 次')
  wrapper.unmount()
})

test('tests under src/admin run on the steadied clock', () => {
  expect((Date.now as unknown as Record<symbol, unknown>)[Symbol.for('potluck.admin.test.steady-clock')]).toBe(true)
})
