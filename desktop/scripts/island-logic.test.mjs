// node --test scripts/island-logic.test.mjs
// The floating bar's small decisions (src/island-logic.js): no page, no clock, no shell needed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const catalog = JSON.parse(fs.readFileSync(new URL("../src/locales/zh-CN.json", import.meta.url)))
const context = vm.createContext({ t: (id, args = {}) => catalog[id].replace(/\{(\w+)\}/g, (_, key) => args[key]),  Math, Date })
vm.runInContext(fs.readFileSync(new URL('../src/island-logic.js', import.meta.url), 'utf8'), context)
const L = context.IslandLogic
const plain = value => JSON.parse(JSON.stringify(value))

test('greets by the hour and says how things stand', () => {
  assert.deepEqual([0, 5, 6, 10, 11, 12, 13, 17, 18, 23].map(L.greeting), ['夜深了', '夜深了', '早上好', '早上好', '中午好', '中午好', '下午好', '下午好', '晚上好', '晚上好'])
  assert.deepEqual(plain(L.idleLine({ dnd: true, count: 3, assistants: 2 })), { rest: ' · 勿扰中，消息先替你收着', live: false })
  assert.deepEqual(plain(L.idleLine({ dnd: false, count: 3, assistants: 2 })), { rest: ' · 有 3 条在等你', live: true })
  assert.deepEqual(plain(L.idleLine({ dnd: false, count: 3, assistants: null })), { rest: ' · 有 3 条在等你', live: false })
  assert.deepEqual(plain(L.idleLine({ dnd: false, count: 0, assistants: 3 })), { rest: ' · 都处理完了，3 个助手待命', live: true })
  // How many assistants is left out when it is not known, or when none is in order.
  assert.deepEqual(plain(L.idleLine({ dnd: false, count: 0, assistants: null })), { rest: ' · 都处理完了', live: false })
  assert.deepEqual(plain(L.idleLine({ dnd: false, count: 0, assistants: 0 })), { rest: ' · 都处理完了', live: false })
})

test('the eyes move a little towards the mouse, never more than 1.6px', () => {
  assert.deepEqual(plain(L.eyeOffset(160, 0)), { x: 1.6, y: 0 })
  assert.deepEqual(plain(L.eyeOffset(-4000, 0)), { x: -1.6, y: 0 })
  assert.deepEqual(plain(L.eyeOffset(0, 80)), { x: 0, y: 0.8 })
  assert.deepEqual(plain(L.eyeOffset(0, 0)), { x: 0, y: 0 })
  for (const [dx, dy] of [[300, 400], [-9, 2], [1, -1000]]) { const o = L.eyeOffset(dx, dy); assert.ok(Math.hypot(o.x, o.y) <= 1.61, `${dx},${dy}`) }
})

test('dozes off after twenty minutes alone, and wakes when the mouse comes near', () => {
  const idle = { fun: true, state: 'idle', urgent: false, idleMs: 20 * 60 * 1000 }
  assert.equal(L.SLEEP_AFTER_MS, 1200000)
  assert.equal(L.shouldSleep(idle), true)
  assert.equal(L.shouldSleep({ ...idle, idleMs: 1199999 }), false)
  // Not during a strong reminder, not while it is showing something, not with the small expressions off.
  assert.equal(L.shouldSleep({ ...idle, urgent: true }), false)
  for (const state of ['hover', 'peek', 'open', 'menu']) assert.equal(L.shouldSleep({ ...idle, state }), false, state)
  assert.equal(L.shouldSleep({ ...idle, fun: false }), false)
  // Near is within 120px of the bar's middle, in any direction.
  assert.equal(L.comesNear(0, 0), true)
  assert.equal(L.comesNear(120, 0), true)
  assert.equal(L.comesNear(-72, 96), true)
  assert.equal(L.comesNear(121, 0), false)
  assert.equal(L.comesNear(90, 90), false)
})

test('one click opens after a short wait, a second one within it is a tease', () => {
  assert.equal(L.CLICK_DELAY_MS, 230)
  assert.equal(L.clickAction({ state: 'idle', detail: 1, fun: true }), 'open-later')
  assert.equal(L.clickAction({ state: 'hover', detail: 1, fun: true }), 'open-later')
  assert.equal(L.clickAction({ state: 'peek', detail: 1, fun: true }), 'open-later')
  assert.equal(L.clickAction({ state: 'idle', detail: 2, fun: true }), 'tease')
  assert.equal(L.clickAction({ state: 'idle', detail: 3, fun: true }), 'tease')
  // On the card or the menu any click closes, however many.
  for (const state of ['open', 'menu']) for (const detail of [1, 2]) assert.equal(L.clickAction({ state, detail, fun: true }), 'close')
  // With the small expressions off there is no tease and nothing to wait for.
  assert.equal(L.clickAction({ state: 'idle', detail: 1, fun: false }), 'open')
  assert.equal(L.clickAction({ state: 'idle', detail: 2, fun: false }), 'open')
  assert.equal(L.clickAction({ state: 'open', detail: 2, fun: false }), 'close')
})

test('teased, it says one of five lines and never the same twice running', () => {
  assert.deepEqual(plain(L.LINES), ['在呢', '今天辛苦了', '喝口水吧', '有事叫我，我盯着', '坐久了，起来走两步'])
  // The first time any of the five can come.
  assert.deepEqual([0, 0.2, 0.4, 0.6, 0.8, 0.999].map(r => L.nextLine(-1, r)), [0, 1, 2, 3, 4, 4])
  for (let last = 0; last < 5; last++) {
    const seen = new Set()
    for (let i = 0; i < 400; i++) { const next = L.nextLine(last, i / 400); assert.notEqual(next, last); assert.ok(next >= 0 && next < 5); seen.add(next) }
    assert.equal(seen.size, 4, 'each of the other four can come')
  }
  let last = -1
  for (let i = 0; i < 200; i++) { const next = L.nextLine(last, (i * 0.618) % 1); assert.notEqual(next, last); last = next }
})

test('small idle acts: only when idle, awake and undisturbed; never the same twice running', () => {
  const ok = { fun: true, state: 'idle', urgent: false, sleepy: false, dnd: false, busy: false }
  assert.equal(L.canAct(ok), true)
  for (const off of [{ fun: false }, { state: 'hover' }, { state: 'open' }, { urgent: true }, { sleepy: true }, { dnd: true }, { busy: true }]) assert.equal(L.canAct({ ...ok, ...off }), false, JSON.stringify(off))
  // The first eleven, and the twelve of other kinds after them. Leafing through conversations needs something unread.
  const old = ['dispatch', 'learn', 'trade', 'read', 'code', 'coffee', 'music', 'fish', 'hands', 'peer', 'yawn']
  const kinds = { stretch: 'body', sneeze: 'body', pingpong: 'eyes', hide: 'eyes', fly: 'eyes', plane: 'visitor', paw: 'visitor', snake: 'visitor', noodle: 'clock', slack: 'clock', wish: 'clock', sprout: 'progress' }
  const newer = Object.keys(kinds), all = [...old, ...newer], byClock = ['noodle', 'slack', 'wish']
  assert.deepEqual(plain(L.ACT_NAMES), all)
  assert.equal(all.length, 23)
  for (const name of old) assert.equal(L.actKind(name), 'old', name)
  for (const name of newer) assert.equal(L.actKind(name), kinds[name], name)
  assert.equal(L.actKind(''), '')
  assert.equal(L.actKind('nothing'), '')
  // Tried out by hand any of them fits, whatever the time; only the two unread rules hold (leafing through
  // conversations needs something unread, the snake needs nothing unread), and the name must be one.
  for (const name of all) { assert.equal(L.actFits(name, true), name !== 'snake', name); assert.equal(L.actFits(name, false), name !== 'hands', name) }
  assert.equal(L.actFits('nothing', true), false)
  assert.equal(L.actFits('', true), false)
  // With nothing known about the time, the three by the clock stay out.
  const anyTime = all.filter(n => !byClock.includes(n))
  assert.deepEqual(plain(L.actPool(true, '')), anyTime.filter(n => n !== 'snake'))
  assert.deepEqual(plain(L.actPool(false, '')), anyTime.filter(n => n !== 'hands'))
  // Never the last one again; after a newer one, none of its kind either. One of the first eleven may follow another.
  assert.deepEqual(plain(L.actPool(true, 'fish')), anyTime.filter(n => !['fish', 'snake'].includes(n)))
  assert.deepEqual(plain(L.actPool(true, 'plane')), anyTime.filter(n => !['plane', 'paw', 'snake'].includes(n)))
  assert.deepEqual(plain(L.actPool(false, 'plane')), anyTime.filter(n => !['plane', 'paw', 'snake', 'hands'].includes(n)))
  assert.deepEqual(plain(L.actPool(true, 'sneeze')), anyTime.filter(n => !['sneeze', 'stretch', 'snake'].includes(n)))
  assert.deepEqual(plain(L.actPool(false, 'sneeze')), anyTime.filter(n => !['sneeze', 'stretch', 'hands'].includes(n)))
  // By the clock: noodles 11:45 to 13:00, a look at the phone 14:30 to 16:30, a wish from 20:00 to midnight.
  const at = (h, m) => h * 60 + m, noon = new Date(2026, 10, 25, 12, 0).getTime()
  const inPool = (name, when) => L.actPool(true, '', when).includes(name)
  for (const [name, from, to] of [['noodle', at(11, 45), at(13, 0)], ['slack', at(14, 30), at(16, 30)], ['wish', at(20, 0), at(24, 0)]]) {
    assert.equal(inPool(name, { minutes: from - 1, now: noon, played: {} }), false, name)
    assert.equal(inPool(name, { minutes: from, now: noon, played: {} }), true, name)
    assert.equal(inPool(name, { minutes: to - 1, now: noon, played: {} }), true, name)
    assert.equal(inPool(name, { minutes: to % 1440, now: noon, played: {} }), false, name)
    // Once a day: shown today, it does not come again, however long ago that was.
    assert.equal(inPool(name, { minutes: from, now: noon, played: { [name]: noon - 5 * 3600000 } }), false, name)
    for (const other of byClock) if (other !== name) assert.equal(inPool(other, { minutes: from, now: noon, played: {} }), false, `${other} during ${name}`)
  }
  // A newer one not by the clock comes again after an hour, not before. The first eleven are not held back.
  assert.equal(L.ACT_AGAIN_MS, 3600000)
  assert.equal(inPool('plane', { minutes: at(12, 0), now: noon, played: { plane: noon - 3599999 } }), false)
  assert.equal(inPool('plane', { minutes: at(12, 0), now: noon, played: { plane: noon - 3600000 } }), true)
  assert.equal(inPool('fish', { minutes: at(12, 0), now: noon, played: { fish: noon - 1000 } }), true)
  // After one of the first eleven a newer one comes, if any may; with none left it is one of the eleven again.
  const quiet = { minutes: at(10, 0), now: noon, played: {} }
  for (let i = 0; i < 50; i++) assert.equal(L.actKind(L.pickAct(true, 'fish', i / 50, quiet)) === 'old', false)
  assert.equal(L.pickAct(true, 'dispatch', 0, quiet), 'stretch')
  assert.equal(L.pickAct(false, '', 0.9999, quiet), 'sprout')
  const allShown = { ...quiet, played: Object.fromEntries(newer.map(n => [n, noon - 1000])) }
  assert.deepEqual(plain(L.actPool(true, 'fish', allShown)), old.filter(n => n !== 'fish'))
  assert.equal(L.pickAct(true, 'dispatch', 0, allShown), 'learn')
  assert.equal(L.pickAct(false, '', 0.9999, allShown), 'yawn')
  // A rare one (the snake, the wish) is drawn a fifth as often as another: of plane, paw and snake, 1 in 11.
  const onlyVisitors = { ...quiet, played: Object.fromEntries(newer.filter(n => kinds[n] !== 'visitor').map(n => [n, noon - 1000])) }
  const drawn = { plane: 0, paw: 0, snake: 0 }
  for (let i = 0; i < 1100; i++) drawn[L.pickAct(false, 'fish', (i + .5) / 1100, onlyVisitors)]++
  assert.deepEqual(drawn, { plane: 500, paw: 500, snake: 100 })
  // With something unread the snake stays out: only the other two are drawn.
  const withUnread = { plane: 0, paw: 0, snake: 0 }
  for (let i = 0; i < 1000; i++) withUnread[L.pickAct(true, 'fish', (i + .5) / 1000, onlyVisitors)]++
  assert.deepEqual(withUnread, { plane: 500, paw: 500, snake: 0 })
  // A whole day as the page lives it, one act every twenty seconds: never the same twice running, never two of a
  // newer kind running, each newer one at most once an hour, the ones by the clock once and in their own time.
  for (const unread of [false, true]) {
    let last = '', log = null
    const seen = new Set(), times = {}
    for (let i = 0; i < 24 * 180; i++) {
      const now = new Date(2026, 10, 25, 0, 0, i * 20), minutes = now.getHours() * 60 + now.getMinutes()
      const next = L.pickAct(unread, last, (i * 0.618) % 1, { minutes, now: now.getTime(), played: L.actLog(log, '2026-11-25').at })
      assert.notEqual(next, last)
      if (L.actKind(next) !== 'old') assert.notEqual(L.actKind(next), L.actKind(last), `${last} then ${next}`)
      if (L.actKind(next) === 'old' && L.actKind(last) === 'old') assert.deepEqual(plain(L.actPool(unread, last, { minutes, now: now.getTime(), played: log.at })).filter(n => kinds[n]), [], 'a newer one was due')
      if (kinds[next]) { assert.ok(!times[next] || now.getTime() - times[next].at(-1) >= 3600000, next); (times[next] ||= []).push(now.getTime()) }
      if (next === 'noodle') assert.ok(minutes >= at(11, 45) && minutes < at(13, 0))
      if (next === 'slack') assert.ok(minutes >= at(14, 30) && minutes < at(16, 30))
      if (next === 'wish') assert.ok(minutes >= at(20, 0))
      log = L.actLogPlus(log, '2026-11-25', next, now.getTime()); seen.add(next); last = next
    }
    assert.equal(seen.size, 22)
    assert.equal(seen.has('hands'), unread)
    assert.equal(seen.has('snake'), !unread)
    for (const name of byClock) assert.equal(times[name].length, 1, name)
    assert.ok(times.plane.length >= 20 && times.plane.length <= 24, 'about once an hour')
  }
  // One every fifteen to thirty seconds.
  assert.equal(L.actDelayMs(0), 15000)
  assert.ok(L.actDelayMs(0.9999) < 30000 && L.actDelayMs(0.9999) > 29000)
})

test('small idle acts: what was shown today is kept, and the sprout grows with the day\'s count', () => {
  const day = '2026-11-25', t = new Date(2026, 10, 25, 9, 0).getTime()
  assert.deepEqual(plain(L.actLog(null, day)), { day, at: {}, sprout: -1 })
  assert.deepEqual(plain(L.actLog({ day, at: { plane: t }, sprout: 2 }, day)), { day, at: { plane: t }, sprout: 2 })
  // A new day starts empty; what is not a time, a name or a stage is left out.
  assert.deepEqual(plain(L.actLog({ day: '2026-11-24', at: { plane: t }, sprout: 2 }, day)), { day, at: {}, sprout: -1 })
  assert.deepEqual(plain(L.actLog({ day, at: { plane: 'x', nothing: t, paw: t }, sprout: 7 }, day)), { day, at: { paw: t }, sprout: -1 })
  assert.deepEqual(plain(L.actLog({ day, at: null }, day)), { day, at: {}, sprout: -1 })
  // Shown: the newer ones are kept with their time, the first eleven are not (no rule asks about them).
  assert.deepEqual(plain(L.actLogPlus(null, day, 'plane', t)), { day, at: { plane: t }, sprout: -1 })
  assert.deepEqual(plain(L.actLogPlus({ day, at: { plane: t }, sprout: 1 }, day, 'paw', t + 5)), { day, at: { plane: t, paw: t + 5 }, sprout: 1 })
  assert.deepEqual(plain(L.actLogPlus({ day, at: { plane: t }, sprout: 1 }, day, 'fish', t + 5)), { day, at: { plane: t }, sprout: 1 })
  const kept = { day, at: { plane: t }, sprout: 1 }
  L.actLogPlus(kept, day, 'paw', t + 5)
  assert.deepEqual(kept, { day, at: { plane: t }, sprout: 1 }, 'what was passed in is not changed')
  // A tip, one leaf from the first one dealt with, two from the third, in flower from the sixth.
  assert.deepEqual([0, 1, 2, 3, 5, 6, 40].map(L.sproutStage), [0, 1, 1, 2, 2, 3, 3])
})

test('by the clock: lunch and going home, each once a day, never late', () => {
  const at = (h, m) => h * 60 + m
  const base = { enabled: true, dnd: false, urgent: false, sinceResumeMs: 3600000, day: '2026-11-24', said: {} }
  assert.equal(L.clockDue({ ...base, minutes: at(11, 59) }), null)
  assert.equal(L.clockDue({ ...base, minutes: at(12, 0) }), 'lunch')
  assert.equal(L.clockDue({ ...base, minutes: at(12, 4) }), 'lunch')
  assert.equal(L.clockDue({ ...base, minutes: at(18, 29) }), null)
  assert.equal(L.clockDue({ ...base, minutes: at(18, 30) }), 'home')
  // Once a day each: said today, not again; said yesterday, again today. One does not stand in for the other.
  assert.equal(L.clockDue({ ...base, minutes: at(12, 1), said: { lunch: '2026-11-24' } }), null)
  assert.equal(L.clockDue({ ...base, minutes: at(12, 1), said: { lunch: '2026-11-23', home: '2026-11-24' } }), 'lunch')
  assert.equal(L.clockDue({ ...base, minutes: at(18, 31), said: { lunch: '2026-11-24' } }), 'home')
  assert.equal(L.clockDue({ ...base, minutes: at(18, 31), said: { home: '2026-11-24' } }), null)
  assert.equal(L.clockDue({ ...base, minutes: at(12, 0), said: null }), 'lunch')
  // Not during do-not-disturb, not during a strong reminder, not when switched off.
  for (const off of [{ dnd: true }, { urgent: true }, { enabled: false }]) assert.equal(L.clockDue({ ...base, ...off, minutes: at(12, 0) }), null, JSON.stringify(off))
  // Not within three minutes of the computer coming back from sleep...
  assert.equal(L.RESUME_QUIET_MS, 180000)
  assert.equal(L.clockDue({ ...base, minutes: at(12, 0), sinceResumeMs: 179999 }), null)
  assert.equal(L.clockDue({ ...base, minutes: at(12, 0), sinceResumeMs: 180000 }), 'lunch')
  // ...and not made up for later: asleep (or locked away) through the time, it is not said that day.
  assert.equal(L.CLOCK_WINDOW_MIN, 5)
  assert.equal(L.clockDue({ ...base, minutes: at(12, 5) }), null)
  assert.equal(L.clockDue({ ...base, minutes: at(14, 0) }), null)
  assert.equal(L.clockDue({ ...base, minutes: at(18, 35) }), null)
  assert.equal(L.clockDue({ ...base, minutes: at(23, 59) }), null)
  // A long gap between two looks at the clock means the computer slept.
  assert.equal(L.sleptBetween(30000), false)
  assert.equal(L.sleptBetween(90000), false)
  assert.equal(L.sleptBetween(90001), true)
  // The words, exactly.
  assert.deepEqual(plain(L.clockWords('lunch', 4)), { avatar: '饭', who: '该吃饭了', msg: '消息我先替你收着' })
  assert.deepEqual(plain(L.clockWords('home', 4)), { avatar: '归', who: '差不多该下班了', msg: '还有 4 条，可以交给助手' })
  assert.deepEqual(plain(L.clockWords('home', 0)), { avatar: '归', who: '差不多该下班了', msg: '今天都处理完了' })
  // Event-driven nextClockDelayMs computes exact wait until next unsaid lunch/home slot.
  assert.equal(L.nextClockDelayMs(new Date(2026, 10, 24, 11, 30, 0), {}), 30 * 60 * 1000)
  assert.equal(L.nextClockDelayMs(new Date(2026, 10, 24, 12, 2, 0), {}), 0)
  assert.equal(L.nextClockDelayMs(new Date(2026, 10, 24, 12, 2, 0), { lunch: '2026-11-24' }), (6 * 60 + 28) * 60 * 1000)
  assert.equal(L.nextClockDelayMs(new Date(2026, 10, 24, 19, 0, 0), { lunch: '2026-11-24', home: '2026-11-24' }), 17 * 60 * 60 * 1000)
})

test('the day\'s count starts again at midnight', () => {
  const day = L.dayKey(new Date(2026, 10, 24, 23, 59)), next = L.dayKey(new Date(2026, 10, 25, 0, 0))
  assert.deepEqual([day, next, L.dayKey(new Date(2026, 0, 5, 8))], ['2026-11-24', '2026-11-25', '2026-01-05'])
  assert.equal(L.handledToday(null, day), 0)
  assert.equal(L.handledToday({ day, n: 5 }, day), 5)
  assert.equal(L.handledToday({ day, n: 5 }, next), 0)
  assert.equal(L.handledToday({ day, n: -3 }, day), 0)
  assert.deepEqual(plain(L.handledPlusOne(null, day)), { day, n: 1 })
  assert.deepEqual(plain(L.handledPlusOne({ day, n: 5 }, day)), { day, n: 6 })
  assert.deepEqual(plain(L.handledPlusOne({ day, n: 5 }, next)), { day: next, n: 1 })
})

test('rows: the time shown, which ones can be handed over, and how a result reads', () => {
  const now = new Date(2026, 10, 24, 17, 30)
  assert.equal(L.rowTime(new Date(2026, 10, 24, 9, 5).getTime(), now), '09:05')
  assert.equal(L.rowTime(new Date(2026, 10, 23, 22, 40).getTime(), now), '11/23')
  assert.equal(L.rowTime(0, now), '')
  const id = '0b9d2c1e-5a4f-4c3b-9e2d-1f0a8b7c6d5e'
  assert.equal(L.canHandOff({ id, kind: 'direct' }), true)
  assert.equal(L.canHandOff({ id, kind: 'mention' }), false)
  assert.equal(L.canHandOff({ id: 'group:g-1:3:0:1:0', kind: 'group' }), false)
  assert.equal(L.canHandOff({ id: 'group:g-1:3:0:1:0', kind: 'direct' }), false)
  assert.equal(L.canHandOff({ id: id + 'x', kind: 'direct' }), false)
  assert.deepEqual(plain(L.resultWords('已交给 Claude · 已启动 Claude 新会话')), { avatar: 'C', who: '已交给 Claude', msg: '已启动 Claude 新会话' })
  assert.deepEqual(plain(L.resultWords('交给 Codex 失败：Codex 退出码 1：Not inside a trusted directory')), { avatar: 'C', who: '交给 Codex 失败：Codex 退出码 1：Not inside a trusted directory', msg: '' })
  assert.deepEqual(plain(L.resultWords('Antigravity 已打开，要你自己把话带过去')), { avatar: 'A', who: 'Antigravity 已打开，要你自己把话带过去', msg: '' })
  assert.deepEqual(plain(L.resultWords('无法查询进程，本轮跳过')), { avatar: '搭', who: '无法查询进程，本轮跳过', msg: '' })
})

test('a new version that is ready is said once, like an ordinary message', () => {
  assert.deepEqual(plain(L.updateWords('0.5.3')), { avatar: '新', who: '搭子 0.5.3 已准备好', msg: '打开搭子，重启更新' })
  assert.equal(L.UPDATE_PEEK_MS, 4000, 'as long as an ordinary message peeks')
  const free = { version: '0.5.3', said: '', dnd: false, urgent: false, state: 'idle' }
  assert.equal(L.canSayUpdate(free), true)
  assert.equal(L.canSayUpdate({ ...free, silent: true }), false)
  assert.equal(L.canSayUpdate({ ...free, state: 'hover' }), true)
  // Once per version; nothing to say when there is none.
  assert.equal(L.canSayUpdate({ ...free, said: '0.5.3' }), false)
  assert.equal(L.canSayUpdate({ ...free, said: '0.5.2' }), true)
  assert.equal(L.canSayUpdate({ ...free, version: '' }), false)
  // Not while the person asked to be left alone, a strong reminder is on, or the bar is showing something else.
  assert.equal(L.canSayUpdate({ ...free, dnd: true }), false)
  assert.equal(L.canSayUpdate({ ...free, urgent: true }), false)
  for (const state of ['peek', 'open', 'menu']) assert.equal(L.canSayUpdate({ ...free, state }), false, state)
  assert.equal(L.updateMenuText('0.5.3'), '新版本 0.5.3 已准备好')
  assert.equal(L.updateMenuText(''), '')
  assert.equal(L.updateMenuText(null), '')
})

test('top cutout docked mode skips cross-pill acts and picks right menu wording', () => {
  for (const name of ['pingpong', 'plane', 'paw', 'snake', 'fly']) {
    assert.equal(L.actFits(name, false, true), false, `${name} skipped when docked`)
    assert.equal(L.actFits(name, true, true), false, `${name} skipped when docked with unread`)
  }
  for (const name of ['coffee', 'code', 'noodle', 'sprout', 'stretch', 'sneeze', 'hide']) {
    assert.equal(L.actFits(name, false, true), true, `${name} allowed when docked`)
  }
  const poolDocked = L.actPool(false, '', { docked: true })
  assert.ok(!poolDocked.includes('pingpong') && !poolDocked.includes('plane') && !poolDocked.includes('paw') && !poolDocked.includes('snake') && !poolDocked.includes('fly'))
  assert.ok(poolDocked.includes('coffee') && poolDocked.includes('sprout'))
  assert.equal(L.notchMenuText(true, 'island'), '解锁位置（自由拖动）')
  assert.equal(L.notchMenuText(false, 'island'), '固定回顶部灵动岛')
  assert.equal(L.notchMenuText(true, 'notch'), '脱离刘海自由拖动')
  assert.equal(L.notchMenuText(true, 'notch', true), '解锁位置（自由拖动）')
  assert.equal(L.notchMenuText(false, 'notch'), '固定回顶部刘海栏')
  assert.equal(L.notchMenuText(true, 'menubar'), '解锁位置（自由拖动）')
  assert.equal(L.notchMenuText(false, 'menubar'), '固定回屏幕顶部')
})

test('notch icons use a shipped Dazi mark for every accent and legacy icon preference', () => {
  for (const accent of ['blue', 'teal', 'violet', 'olive', 'graphite']) {
    for (const icon of ['pill', 'note', 'box', 'crystal', 'unknown']) {
      const file = L.notchLogoPath(icon, accent)
      assert.equal(file, L.markPath('pill', accent))
      const idle = L.notchLogoPath(icon, accent, true)
      assert.equal(idle, 'brand/marks/pill-' + accent + '-idle.png')
      assert.ok(fs.existsSync(new URL('../src/' + idle, import.meta.url)))
      assert.ok(fs.existsSync(new URL('../src/' + file, import.meta.url)))
    }
  }
  assert.equal(L.notchLogoPath(null, 'unknown'), 'brand/marks/pill-blue-dark.png')
})

test('expanded handoff text retains small-text contrast in every palette', () => {
  const css = fs.readFileSync(new URL('../src/island.html', import.meta.url), 'utf8')
  const luminance = hex => hex.match(/../g).map(pair => parseInt(pair, 16) / 255)
    .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0)
  const pairs = [...css.matchAll(/--nb-bg: #([0-9A-F]{6}); --nb-fg: #([0-9A-F]{6})/gi)]
  assert.equal(pairs.length, 6) // five accents plus the crystal olive variant
  for (const [, bg, fg] of pairs) assert.ok((luminance(fg) + 0.05) / (luminance(bg) + 0.05) >= 4.5, bg)
})

test('collapsed bubble gradients and ink use the approved theme mixes', () => {
  const css = fs.readFileSync(new URL('../src/island.html', import.meta.url), 'utf8')
  const palette = { blue: '3F8CFF', teal: '14B8A6', violet: '8F5CF7', olive: '34C48B', crystal: '8FC27A', graphite: 'AEB6C2' }
  for (const [variant, color] of Object.entries(palette)) {
    const selector = variant === 'blue' ? '.stage.notch-mode'
      : variant === 'crystal' ? '[data-accent="olive"] .stage.notch-mode[data-icon="crystal"]' : `[data-accent="${variant}"] .stage.notch-mode`
    const rgb = Buffer.from(color, 'hex')
    const mix = f => '#' + Buffer.from(Array.from(rgb, c => Math.floor(f(c)))).toString('hex').toUpperCase()
    const white = k => mix(c => c + (255 - c) * k)
    const ink = variant === 'graphite' ? '#2B2F36' : mix(c => c * (['blue', 'violet'].includes(variant) ? .6 : .42))
    assert.ok(css.includes(selector + ` { --bubble-mid: ${white(.82)}; --bubble-bottom: ${white(.5)}; --bubble-ink: ${ink};`), variant)
  }
})

test('notch right follows DND, duty and unread, independently of handoff or assistant availability', () => {
  for (const [dnd, duty, empty, unread] of [
    [false, false, 'zero', 'count'], [false, true, 'duty', 'duty-count'],
    [true, false, 'dnd', 'dnd-count'], [true, true, 'dnd', 'dnd-count'],
  ]) {
    for (const working of [null, 'codex']) {
      assert.equal(L.notchRight({ dnd, duty, working, count: 0 }), empty)
      assert.equal(L.notchRight({ dnd, duty, working, count: 3 }), unread)
    }
  }
  assert.equal(L.notchRight(null), 'zero')
})

test('bubble widths and right wing grow away from the camera; default wings are 32pt', () => {
  const idle = contentWidth => plain(L.notchLayout({ cut: 185, safeTop: 32, view: 'idle', contentWidth }))
  for (const [count, text, width] of [[0, '0', 20], [3, '3', 20], [12, '12', 25.5], [99, '99', 25.5], [100, '99+', 31], [120, '99+', 31]]) {
    const bubble = L.notchBubble(count)
    assert.equal(bubble.text, text)
    assert.equal(bubble.width, width)
    const lay = idle(bubble.width)
    assert.equal(lay.left, 32)
    assert.equal(lay.right, Math.ceil(width + 12))
    assert.equal(lay.x - lay.w / 2 + lay.left + lay.cut, 92.5)
  }
  assert.deepEqual(idle(20), { cut: 185, left: 32, right: 32, w: 249, x: 0, iconSize: 20, radius: 10 })
  const duty = idle(11.5 + 3.5 + 36.6 + 4 + 31 * .86)
  assert.equal(duty.right, 95)
  assert.equal(duty.w, 312)
  const wideCut = L.notchLayout({ cut: 225, contentWidth: 83, windowWidth: 400, maxHalfW: 650 })
  assert.equal(wideCut.right, 80)
  assert.ok(200 + wideCut.x + wideCut.w / 2 + 7 <= 400)
  const wideIdle = { l: 75.5, r: 75.5 + duty.w, bh: 0, nh: 32 }
  const expanded = { l: 50, r: 350, bh: 100, nh: 32 }
  const hit = L.notchHitMath(wideIdle, expanded, 'expand', 10)
  assert.equal(hit.x + hit.w, wideIdle.r)
  assert.equal(L.notchHitMath(expanded, wideIdle, 'collapse', 10).w, duty.w)
  const expandedWithDuty = { ...expanded, idleHitRight: wideIdle.r }
  const settled = plain(L.notchHitMath(expanded, expandedWithDuty, 'settle', 10))
  assert.equal(settled.x + settled.w, wideIdle.r, 'stationary pointer on the idle bubble stays inside after settling')
  assert.deepEqual(settled.drop, { x: 50, y: 42, w: 300, h: 100 })
  for (const view of ['peek', 'open', 'menu']) {
    const expanded = plain(L.notchLayout({ cut: 185, safeTop: 32, contentWidth: 83, view, maxHalfW: 660 }))
    assert.deepEqual(expanded, { cut: 185, left: 57.5, right: 57.5, w: 300, x: 0, iconSize: 20, radius: 0 })
  }

  const m16 = plain(L.notchLayout({ cut: 188, safeTop: 37, contentWidth: 20, view: 'idle', maxHalfW: 660 }))
  assert.deepEqual(m16, { cut: 188, left: 32, right: 32, w: 252, x: 0, iconSize: 21, radius: 10 })

  // Extremely tight menu bar: budget = floor(120 - 92.5 - 4) = 23
  const tight = plain(L.notchLayout({ cut: 185, safeTop: 32, contentWidth: 28, view: 'idle', maxHalfW: 120 }))
  assert.deepEqual(tight, { cut: 185, left: 23, right: 23, w: 231, x: 0, iconSize: 20, radius: 10 })

  // Too narrow for wings -> drops gracefully to 0
  const cramped = plain(L.notchLayout({ cut: 185, safeTop: 32, contentWidth: 20, view: 'idle', maxHalfW: 112 }))
  assert.deepEqual(cramped, { cut: 185, left: 0, right: 0, w: 185, x: 0, iconSize: 20, radius: 10 })
})

test('notch hit rectangles follow the measured surface through opening, reversal and menu resizing', () => {
  const frame = (left, width, height) => L.notchHitFrame({ left, top: 10, width, height }, 32)
  assert.deepEqual(plain(frame(75.5, 249, 32)), { x: 75.5, y: 10, w: 249, h: 32, drop: null })
  for (const [x, w, h] of [[72, 235, 34.5], [61, 267, 71], [50, 300, 120], [50, 300, 325], [69, 250, 45]]) {
    const { drop, ...top } = plain(frame(x, w, h))
    assert.equal(top.x, drop.x)
    assert.equal(top.w, drop.w)
    assert.equal(top.y + top.h, drop.y)
    assert.equal(drop.y + drop.h, 10 + h)
  }
  assert.equal(L.formatDndUntil(0), '勿扰中')
  const until = new Date(2026, 11, 7, 15, 30).getTime() / 1000
  assert.equal(L.formatDndUntil(until), '勿扰至 15:30')
  const morning = new Date(2027, 0, 1, 8)
  assert.equal(L.formatDndUntil(+morning / 1000, new Date(2026, 11, 31, 23)), '勿扰到明早 8 点')
  assert.equal(L.formatDndUntil(+morning / 1000, new Date(2027, 0, 1, 1)), '勿扰至 08:00')
})

test('only visible mode or count changes replay a notch transition', () => {
  const base = { count: 0, duty: false, dnd: false }
  const change = (prev, next) => L.notchDiff(prev && { ...base, ...prev }, { ...base, ...next }).kind
  assert.equal(change(null, { duty: true }), 'none')
  assert.equal(change({}, { duty: true }), 'mode')
  assert.equal(change({ duty: true }, { dnd: true, duty: true }), 'mode')
  assert.equal(change({ dnd: true }, { dnd: true, duty: true }), 'none')
  assert.equal(change({}, { working: 'codex' }), 'none')
  for (const mode of [{}, { dnd: true }, { duty: true }]) {
    assert.equal(change(mode, { ...mode, count: 3 }), 'count')
    assert.equal(change({ ...mode, count: 3 }, mode), 'count')
    assert.equal(change({ ...mode, count: 120 }, { ...mode, count: 121 }), 'none')
  }
})

test('NOTCH_SPRING and notchSpringStep deliver width-first expand, zero-overshoot collapse, dt clamping, and continuous reversal', () => {
  const { expand, collapse } = L.NOTCH_SPRING
  const zeta = p => p.c / (2 * Math.sqrt(p.k))
  assert.ok(expand.x.k > expand.h.k, 'expand width spring should be stiffer than height')
  assert.ok(zeta(expand.x) >= 0.78 && zeta(expand.x) <= 0.85)
  assert.ok(zeta(expand.h) >= 0.78 && zeta(expand.h) <= 0.85)
  assert.ok(zeta(collapse.x) >= 1.0 && zeta(collapse.h) >= 1.0, 'collapse should be critically/over-damped')

  const run = (from, to, params) => {
    const cur = { ...from }, vel = { l: 0, r: 0, bh: 0, rad: 0, nh: 0 }
    let t = 0, maxW = 0, minW = Infinity, maxH = 0, minH = Infinity, at64 = null
    while (t < 1500) {
      const moving = L.notchSpringStep(cur, vel, to, params, 0.016)
      t += 16
      const w = cur.r - cur.l
      maxW = Math.max(maxW, w); minW = Math.min(minW, w)
      maxH = Math.max(maxH, cur.bh); minH = Math.min(minH, cur.bh)
      if (t === 64) at64 = { wPct: (w - (from.r - from.l)) / ((to.r - to.l) - (from.r - from.l)), hPct: (cur.bh - from.bh) / (to.bh - from.bh) }
      if (!moving) break
    }
    return { t, cur, maxW, minW, maxH, minH, at64 }
  }
  const idle = { l: 75.5, r: 324.5, bh: 0, rad: 10, nh: 32 }
  const open = { l: 50, r: 350, bh: 95, rad: 16, nh: 32 }
  const exp = run(idle, open, expand)
  assert.ok(exp.t >= 380 && exp.t <= 480, `expand settle ${exp.t}ms`)
  assert.ok(exp.maxW - 300 <= 3 && exp.maxH - 95 <= 3, 'expand overshoot <= 3px')
  assert.ok(exp.at64.wPct > exp.at64.hPct, 'width should lead height during expand')

  const col = run(open, idle, collapse)
  assert.ok(col.t >= 260 && col.t <= 320, `collapse settle ${col.t}ms`)
  assert.ok(col.minW >= 249 - 0.01 && col.minH >= -0.01, 'collapse should have zero overshoot/undershoot')

  // Clamping huge dt (> 33ms) matches a 33ms step identically.
  const c1 = { ...idle }, v1 = { l: 0, r: 0, bh: 0, rad: 0, nh: 0 }
  const c2 = { ...idle }, v2 = { l: 0, r: 0, bh: 0, rad: 0, nh: 0 }
  L.notchSpringStep(c1, v1, open, expand, 0.25)
  L.notchSpringStep(c2, v2, open, expand, 0.033)
  assert.deepEqual(c1, c2)

  // Mid-flight reversal starts from current position and momentum without jumping.
  const revCur = { ...idle }, revVel = { l: 0, r: 0, bh: 0, rad: 0, nh: 0 }
  for (let i = 0; i < 6; i++) L.notchSpringStep(revCur, revVel, open, expand, 0.016)
  const beforeRev = { ...revCur }
  L.notchSpringStep(revCur, revVel, idle, collapse, 0.016)
  assert.ok(Math.abs((revCur.r - revCur.l) - (beforeRev.r - beforeRev.l)) < 18, 'no abrupt jump on reversal')
  assert.ok(Math.abs(revCur.bh - beforeRev.bh) < 18, 'no abrupt height jump on reversal')
})

test('notchClipBox, notchClipInsets and notchHitMath preserve camera coverage, 1px ear overlap and math-only hit rects', () => {
  const idle = { l: 75.5, r: 324.5, bh: 0, rad: 10, nh: 32 }
  const open = { l: 50, r: 350, bh: 120, rad: 16, nh: 32 }
  const box = plain(L.notchClipBox(idle, open, 6, 6, 400, 440, 10))
  assert.deepEqual(box, { boxL: 44, boxR: 356, boxW: 312, boxH: 158 })

  // Even if spring state transiently crossed inside camera bounds [107.5, 292.5], cutout remains 100% covered.
  const insCut = plain(L.notchClipInsets(box, { l: 120, r: 280, bh: 0, rad: 10, nh: 32 }, 200, 92.5))
  assert.equal(insCut.visL, 107.5)
  assert.equal(insCut.visR, 292.5)
  assert.equal(insCut.earROpacity, 0)
  assert.equal(insCut.earLX, insCut.visL - box.boxL - 6)
  assert.equal(insCut.earRX, insCut.visR - box.boxL - 1)

  const insOpen = plain(L.notchClipInsets(box, open, 200, 92.5))
  assert.equal(insOpen.visW, 300)
  assert.equal(insOpen.visH, 152)
  assert.equal(insOpen.earROpacity, 1)
  assert.equal(insOpen.earLX, 0)
  assert.equal(insOpen.earRX, 305)

  // Hit math: union at expand start, immediate idle on collapse, exact final on settle.
  assert.deepEqual(plain(L.notchHitMath(idle, open, 'expand', 10)), { x: 50, y: 10, w: 300, h: 32, drop: { x: 50, y: 42, w: 300, h: 120 } })
  assert.deepEqual(plain(L.notchHitMath(open, idle, 'collapse', 10)), { x: 75.5, y: 10, w: 249, h: 32, drop: null })
  assert.deepEqual(plain(L.notchHitMath(idle, open, 'settle', 10)), { x: 50, y: 10, w: 300, h: 32, drop: { x: 50, y: 42, w: 300, h: 120 } })
  const cbox = { boxL: 44, boxR: 356, boxW: 312, boxH: 160 }
  const withBox = plain(L.notchHitMath(idle, open, 'expand', 10, cbox))
  assert.ok(withBox.x <= 44 && withBox.x + withBox.w >= 356, 'expand hit covers the whole container box (spring overshoot)')
  assert.ok(withBox.h + (withBox.drop ? withBox.drop.h : 0) >= 160, 'expand hit reaches the container bottom')
  assert.deepEqual(plain(L.notchHitMath(open, idle, 'collapse', 10, cbox)), { x: 75.5, y: 10, w: 249, h: 32, drop: null }, 'collapse ignores the box')
})


test('notch logo: spring-owned transform never transitions (no sideways replay at settle)', async () => {
  const { readFile } = await import('node:fs/promises')
  const html = await readFile(new URL('../src/island.html', import.meta.url), 'utf8')
  const rule = html.match(/\.nlogo\s*\{([^}]*)\}/)
  assert.ok(rule, '.nlogo rule present')
  const transition = (rule[1].match(/transition:\s*([^;]+);/) || [, ''])[1]
  assert.doesNotMatch(transition, /\b(transform|all)\b/)
  assert.doesNotMatch(html, /:(hover|active) \.nlogo \{ transform:/)
})

test('recording: words, buttons and card for each phase', () => {
  assert.equal(L.recClock(728_000), '12:08')
  assert.equal(L.recClock(3_725_000), '1:02:05')
  assert.equal(L.recView({ phase: 'idle' }), null)
  assert.equal(L.recView({ phase: 'nonsense' }), null)
  const on = plain(L.recView({ phase: 'recording', elapsedMs: 728_000 }))
  assert.equal(on.text, '12:08'); assert.equal(on.live, true); assert.equal(on.card, null)
  assert.deepEqual(on.acts.map(a => a[0]), ['discard', 'stop'])
  const quiet = plain(L.recView({ phase: 'quiet', elapsedMs: 2_840_000, quietMinutes: 5 }))
  assert.deepEqual(quiet.acts.map(a => a[0]), ['continue', 'stop'])
  assert.match(quiet.card.title, /5 分钟没人说话/)
  assert.deepEqual(plain(L.recView({ phase: 'sending' })).acts, [])
  assert.deepEqual(plain(L.recView({ phase: 'saved' })).acts.map(a => a[0]), ['open'])
  assert.deepEqual(plain(L.recView({ phase: 'failed' })).acts.map(a => a[0]), ['retry'])
})
test('recording: throwing away is asked again, and the notch shows the microphone is on', () => {
  const ask = plain(L.recAsk(728_000))
  assert.deepEqual(ask.acts.map(a => a[0]), ['keep', 'discard'])
  assert.match(ask.card.sub, /12:08/)
  assert.equal(L.notchRight({ rec: true, dnd: true, count: 3 }), 'rec')
})
test('recording: the wave stays inside its box', () => {
  for (const level of [-1, 0, .5, 1, 9, NaN]) {
    const bars = plain(L.recBars(level, () => 1))
    assert.equal(bars.length, 7)
    assert.ok(bars.every(v => v >= .2 && v <= 1))
  }
})

test('island.js boots cleanly without TypeError and registers all shell callbacks', async () => {
  const { readFile } = await import('node:fs/promises')
  const logicSrc = await readFile(new URL('../src/island-logic.js', import.meta.url), 'utf8')
  const islandSrc = await readFile(new URL('../src/island.js', import.meta.url), 'utf8')
  const makeEl = () => {
    const classes = new Set()
    const el = {
      dataset: {},
      style: { setProperty() {}, removeProperty() {} },
      classList: {
        add: (...c) => c.forEach(x => classes.add(x)),
        remove: (...c) => c.forEach(x => classes.delete(x)),
        toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (f ? classes.add(c) : classes.delete(c))),
        contains: c => classes.has(c),
      },
      hidden: false,
      textContent: '',
      innerHTML: '',
      offsetWidth: 100,
      offsetHeight: 36,
      scrollWidth: 100,
      scrollHeight: 36,
      getBoundingClientRect: () => ({ left: 100, top: 10, right: 200, bottom: 46, width: 100, height: 36 }),
      addEventListener() {},
      removeEventListener() {},
      setAttribute() {},
      removeAttribute() {},
      getAttribute: () => null,
      querySelector: () => makeEl(),
      querySelectorAll: () => [],
      closest: () => null,
      contains: () => false,
      animate: () => ({ onfinish: null, cancel() {} }),
      focus() {},
      blur() {},
    }
    return el
  }
  const byId = new Map()
  const getEl = id => { if (!byId.has(id)) byId.set(id, makeEl()); return byId.get(id) }
  const docEl = makeEl()
  const win = {
    innerWidth: 400,
    innerHeight: 440,
    devicePixelRatio: 2,
    location: { search: '' },
    navigator: { userAgent: 'Macintosh' },
    __TAURI_INTERNALS__: { invoke: () => Promise.resolve({ visible: true, fun: true, unread: 0, items: [] }) },
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
  }
  win.window = win
  const ctx = vm.createContext({ t: context.t,
    window: win,
    document: {
      documentElement: docEl,
      body: makeEl(),
      hidden: false,
      visibilityState: 'visible',
      getElementById: getEl,
      querySelector: () => makeEl(),
      querySelectorAll: () => [],
      createElement: () => makeEl(),
      addEventListener() {},
      removeEventListener() {},
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    navigator: win.navigator,
    matchMedia: win.matchMedia,
    getComputedStyle: win.getComputedStyle,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    performance: { now: () => 0 },
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => { throw new Error('unexpected idle setInterval during island.js boot') },
    clearInterval() {},
    Date,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Promise,
    console,
  })
  vm.runInContext(logicSrc, ctx)
  vm.runInContext(islandSrc, ctx)
  assert.equal(typeof win.__islandRefresh, 'function')
  assert.equal(typeof win.__islandPointer, 'function')
  assert.equal(typeof win.__islandCursor, 'function')
  assert.equal(typeof win.__islandRecording, 'function')
  assert.equal(typeof win.__islandSystemPower, 'function')
})
