// What the management page's component tests (src/admin/ov-platform/**) get before they run: the Element Plus
// adjustments, and a signed-in person who may do everything, which here is an administrator (the browser session's
// cookie needs nothing on the page). The sign-in tests (src/admin/auth, AdminApp) build their own.
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { afterAll, beforeAll, beforeEach, expect } from 'vitest'

const testPath = () => (expect.getState().testPath || '').replace(/\\/g, '/')
const inAdminPages = () => testPath().includes('/src/admin/ov-platform/')
// Only a test that mounts components loads Element Plus; the plain logic tests beside them stay light.
const mountsComponents = () => {
  if (typeof document === 'undefined' || !inAdminPages()) return false
  try { return /\.vue['"?]|from ['"]element-plus['"]/.test(readFileSync(testPath(), 'utf8')) } catch { return false }
}

/**
 * A clock that never reads earlier than it already has. Vue drops a DOM event whose timestamp is not later than
 * the moment its handler was attached (runtime-dom `invoker.attached`), and both are read from Date.now(). On a
 * machine whose wall clock is stepped back under load (seen in the local Docker gate: by 80 to 990 ms), a click
 * a test sends right after a render is thrown away and the test fails at random. Real time is otherwise untouched.
 */
export function monotonicClock(read: () => number): () => number {
  let latest = -Infinity
  return () => (latest = Math.max(latest, read()))
}
const steadied = Symbol.for('potluck.admin.test.steady-clock')

beforeAll(() => {
  if (!testPath().includes('/src/admin/')) return
  const clock = Date.now as typeof Date.now & { [steadied]?: true }
  if (clock[steadied]) return
  Date.now = Object.assign(monotonicClock(clock.bind(Date)), { [steadied]: true as const })
})

beforeAll(async () => {
  if (!mountsComponents()) return
  // jsdom does not define <dialog>'s methods (happy-dom does); the pages call them.
  for (const name of ['showModal', 'show'] as const) {
    if (typeof HTMLDialogElement.prototype[name] !== 'function') HTMLDialogElement.prototype[name] = function (this: HTMLDialogElement) { this.open = true }
  }
  if (typeof HTMLDialogElement.prototype.close !== 'function') HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) { this.open = false }
  // ElTag's old transition hook assumes an internal transition subtree that the test renderer is allowed to omit.
  // Static status tags do not need transition behavior in unit tests, so make the existing prop default to the stable path.
  const { ElTag } = await import('element-plus')
  if (ElTag.props) (ElTag.props as Record<string, unknown>).disableTransitions = { type: Boolean, default: true }
}, 60000)

afterAll(async () => {
  if (!mountsComponents()) return
  const { ElMessage, ElNotification } = await import('element-plus')
  ElMessage.closeAll()
  ElNotification.closeAll()
  // Element Plus releases its body scroll lock 200 ms after unmount. Drain that real timer before the document goes.
  await delay(250)
}, 60000)

beforeEach(async () => {
  if (!inAdminPages()) return
  const permissions = await import('./auth/permissions')
  permissions.clearPermissionContext()
  permissions.permissionState.status = 'ready'
  permissions.permissionState.user = { id: 'component-unit-test', name: '组件测试用户', isAdmin: true }
})

