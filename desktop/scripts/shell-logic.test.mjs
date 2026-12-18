// node --test scripts/shell-logic.test.mjs
// The decisions of the shell's own frame (src/shell-logic.js): the start screen and the top bar. No page, no clock.
// Also here: two things about the local pages that only show when they are drawn, checked from their source.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const read = name => fs.readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8')
const catalog = JSON.parse(fs.readFileSync(new URL("../src/locales/zh-CN.json", import.meta.url)))
const context = vm.createContext({ t: (id, args = {}) => catalog[id].replace(/\{(\w+)\}/g, (_, key) => args[key]), })
vm.runInContext(read('shell-logic.js'), context)
const S = context.ShellLogic
const plain = value => JSON.parse(JSON.stringify(value))
const walk = (...events) => events.reduce((phase, event) => S.splashNext(phase, event), 'loading')

test('the start screen is up at once and gives way when the page is there', () => {
  assert.deepEqual(plain(S.splashView('loading')), { say: '', retry: false, out: false, hidden: false, waits: true })
  assert.equal(walk('ready'), 'out')
  assert.deepEqual(plain(S.splashView('out')), { say: '', retry: false, out: true, hidden: false, waits: false })
  assert.equal(walk('ready', 'faded'), 'gone')
  assert.deepEqual(plain(S.splashView('gone')), { say: '', retry: false, out: true, hidden: true, waits: false })
  // The fade is short, and is over before the shell stops waiting for it (1.5 s there).
  assert.ok(S.FADE_MS >= 150 && S.FADE_MS <= 400)
  // Once it has gone it does not come back, whatever is said later.
  for (const event of ['ready', 'failed', 'slow', 'retry', 'faded', 'shown', 'nonsense']) assert.equal(S.splashNext('gone', event), 'gone', event)
  // While it fades, nothing but the end of the fade changes it.
  for (const event of ['failed', 'slow', 'retry', 'ready']) assert.equal(S.splashNext('out', event), 'out', event)
  // The shell says the page is already being shown (this page was late): gone without a fade.
  assert.equal(walk('shown'), 'gone')
  assert.equal(walk('nonsense'), 'loading')
})

test('after ten-odd seconds it says so in plain words and offers to try again', () => {
  assert.ok(S.SLOW_AFTER_MS >= 10000 && S.SLOW_AFTER_MS <= 15000)
  assert.equal(walk('slow'), 'slow')
  assert.deepEqual(plain(S.splashView('slow')), { say: S.SLOW_WORDS, retry: true, out: false, hidden: false, waits: false })
  assert.match(S.SLOW_WORDS, /慢/)
  assert.match(S.SLOW_WORDS, /重试/)
  // The page comes after all: it still gives way.
  assert.equal(walk('slow', 'ready'), 'out')
  // 重试: back to quietly waiting, and the wait starts again.
  assert.equal(walk('slow', 'retry'), 'loading')
  assert.equal(walk('slow', 'retry', 'slow'), 'slow')
})

test('a page that did not load is said as such, and can be tried again', () => {
  assert.equal(walk('failed'), 'failed')
  assert.deepEqual(plain(S.splashView('failed')), { say: S.FAILED_WORDS, retry: true, out: false, hidden: false, waits: false })
  assert.match(S.FAILED_WORDS, /没连上/)
  assert.match(S.FAILED_WORDS, /重试/)
  // The wait being up changes nothing about a failure; a retry or the page itself does.
  assert.equal(walk('failed', 'slow'), 'failed')
  assert.equal(walk('slow', 'failed'), 'failed')
  assert.equal(walk('failed', 'retry'), 'loading')
  assert.equal(walk('failed', 'retry', 'failed'), 'failed')
  assert.equal(walk('failed', 'ready', 'faded'), 'gone')
})

test('the floating bar\'s switch says how things are', () => {
  assert.equal(S.islandTitle(true), '悬浮条：已开启，点击切换')
  assert.equal(S.islandTitle(false), '悬浮条：已关闭，点击切换')
})

test('the top bar: no dot beside the name while all is well, and the bar\'s switch is an icon like its neighbours', () => {
  const html = read('chrome.html')
  const brand = /<div class="brand">(.*?)<\/div>/s.exec(html)[1]
  assert.ok(!/class="online"/.test(html), 'the green dot is gone')
  // What is left beside the name shows only when the network is gone, and says what it means.
  assert.match(brand, /<span class="offline" id="offline" data-title="offline" hidden><\/span>/)
  const button = /<button class="([^"]*)" id="islandButton"[^>]*title="([^"]*)"[^>]*>(.*?)<\/button>/s.exec(html)
  assert.equal(button[1], 'bar-button', 'the same class as the gear, no colour of its own')
  assert.equal(catalog[button[2]], S.islandTitle(true))
  assert.match(button[3], /^<svg [^>]*>.*<rect [^>]*rx=.*<circle class="lit".*<\/svg>$/s)
  assert.ok(!/[\u4e00-\u9fff]/.test(button[3]), 'an icon, no words')
  assert.ok(!/\.bar-button\.toggle/.test(html))
})

test('the start screen keeps moving whatever the system says about animations', () => {
  const html = read('chrome.html')
  const splash = /<section class="splash" id="splash">(.*?)<\/section>/s.exec(html)[1]
  // The shared catalog supplies the localized product name.
  assert.match(splash, /<span class="type"[^>]*data-msg="brand"><\/span>/)
  assert.ok(!/class="mark"/.test(splash))
  assert.match(splash, /id="splashSay"[^>]*hidden/)
  assert.match(splash, /id="splashRetry"[^>]*hidden/)
  // It loops, and no rule switches it off for people who turned the system's animations off.
  assert.match(html, /\.type \{[^}]*animation:type-press [\d.]+s linear infinite/)
  assert.match(html, /\.roller \{[^}]*animation:press-roll [\d.]+s [^;]* infinite/)
  assert.ok(!/prefers-reduced-motion/.test(html))
  // Its colours come from the theme the page was started with, light and dark.
  assert.match(html, /\[data-theme="dark"\] \.splash \{/)
})

test('the idle pill: the eyes are in the middle when nothing follows them', () => {
  const css = read('island.html')
  // The row is laid out with a gap, and the stage for the small acts is an (empty) item of it: unless its gap is
  // taken back, it is left over on the right of the eyes. These rules go together with the gap, by the same amount.
  const gap = /\.l-idle \{[^}]*?gap: (\d+)px;/.exec(css)[1]
  const left = /\.l-idle \{[^}]*?padding: 0 (\d+)px;/.exec(css)[1]
  assert.ok(Number(gap) > 0 && Number(left) > 0, 'the same room left and right of the row')
  assert.ok(css.includes(`.isle:not(.plain) .act:not(.on) { margin-right: -${gap}px; }`))
  // What does follow (the moon, the number) stands where it stood.
  assert.ok(css.includes(`.isle:not(.plain) .act:not(.on) + .moon { margin-left: ${gap}px; }`))
  assert.ok(css.includes(`.isle:not(.plain):not(.dnd) .act:not(.on) ~ .count { margin-left: ${gap}px; }`))
  // The order in the row these rules rely on: eyes, the stage, the moon, the number.
  assert.match(css, /<div class="layer l-idle"><span class="mark"><img class="mark-img"[^>]*>.*?<\/span><span class="eyes">.*?<\/span><span class="act" id="act"><\/span><svg class="moon".*?<\/svg><span class="count" id="count" hidden><\/span><\/div>/)
})

test('a new version is said only once it is downloaded and checked, in a strip with two buttons', () => {
  const ready = { status: 'ready', ready: true, version: '0.5.3', notes: '修了两处小问题', percent: 100, error: '' }
  // Nothing while it is only found or being fetched, or when there is none: all of that happens without a word.
  for (const quiet of [undefined, {}, { status: '' }, { status: 'checking' }, { status: 'none' }, { status: 'available', version: '0.5.3' }, { status: 'downloading', version: '0.5.3', percent: 40 }, { status: 'failed', version: '0.5.3', error: '下载或校验没通过：x' }]) {
    assert.deepEqual(plain(S.updateBar(quiet, '')), { shown: false }, JSON.stringify(quiet))
  }
  assert.deepEqual(plain(S.updateBar(ready, '')), { shown: true, title: '新版本 0.5.3 已准备好', notes: '修了两处小问题', full: '修了两处小问题', go: '重启更新', busy: false, later: true })
  assert.deepEqual(plain(S.updateBar({ ...ready, silent: true }, '')), { shown: false })
  // 稍后: not again in this run for that version; a newer one is said.
  assert.deepEqual(plain(S.updateBar(ready, '0.5.3')), { shown: false })
  assert.equal(S.updateBar({ ...ready, version: '0.5.4' }, '0.5.3').shown, true)
  // It stays while a look is made again, and through pressing the button.
  assert.equal(S.updateBar({ ...ready, status: 'checking' }, '').shown, true)
  assert.deepEqual(plain(S.updateBar({ ...ready, status: 'installing' }, '')), { shown: true, title: '新版本 0.5.3 已准备好', notes: '正在安装，装完会自己重启…', full: '修了两处小问题', go: '重启更新', busy: true, later: false })
  // Installing did not work: it says why and can be pressed again.
  const failed = S.updateBar({ ...ready, status: 'failed', error: '没装成：磁盘满了' }, '')
  assert.deepEqual([failed.notes, failed.go, failed.busy, failed.later], ['没装成：磁盘满了', '重试', false, true])
  // Long notes are cut to one short line (the whole of it is in the tooltip).
  const long = S.updateBar({ ...ready, notes: '说'.repeat(200) }, '')
  assert.equal(Array.from(long.notes).length, S.NOTES_MAX)
  assert.ok(long.notes.endsWith('…'))
  assert.equal(long.full.length, 200)
  assert.equal(S.cut('短', 60), '短')
})

test('one 设置: the top bar has no settings of its own; its button opens the panel\'s, and shows only when the page has them', () => {
  const html = read('chrome.html'), js = read('chrome.js')
  // No page of settings in the frame any more: the panel's 设置 → 客户端 is the only one.
  for (const gone of ['id="settings"', 'id="settingsPane"', 'id="settingsNav"', 'id="closeSettings"']) assert.ok(!html.includes(gone), gone)
  for (const gone of ['renderSettings', 'set_shell_mode', "invoke('set_setting'", "invoke('sign_out')", 'open-client-settings']) assert.ok(!js.includes(gone), gone)
  // The button (and Ctrl+, / ⌘,) asks the shell to open the panel's 设置, and is hidden until the page has them.
  assert.match(html, /<button class="bar-button" id="settingsButton" data-title="settings" hidden>/)
  assert.match(html, /\.bar-button\[hidden\] \{ display:none; \}/)
  assert.equal(js.split("invoke('open_settings')").length - 1, 1)
  assert.match(js, /\$\('settingsButton'\)\.onclick = openSettings/)
  // Not with Alt (AltGr arrives as Ctrl+Alt, and some layouts type , with it), and not a key held down: the same
  // conditions as the panel's own listener (panel-bridge.js). Checked from the source, as the rest of the frame here.
  assert.match(js, /if \(\(e\.ctrlKey \|\| e\.metaKey\) && !e\.altKey && !e\.repeat && e\.key === ','\) \{ e\.preventDefault\(\); openSettings\(\) \}/)
  assert.equal(js.split("e.key === ','").length - 1, 1)
  assert.match(js, /window\.addEventListener\('shell-settings-ready', \(e\) => \{ \$\('settingsButton'\)\.hidden = e\.detail !== true \}\)/)
  assert.match(js, /invoke\('settings_ready'\)\.then\(\(ready\) => \{ \$\('settingsButton'\)\.hidden = ready !== true \}\)/)
  // The shell: the tray's 设置 and the floating bar's menu go the same way, and the page is told to open 客户端.
  const lib = fs.readFileSync(new URL('../src-tauri/src/lib.rs', import.meta.url), 'utf8')
  assert.match(lib, /"settings" => open_panel_settings\(app, ""\),/)
  assert.match(lib, /open_panel_settings\(&app, if at\.as_deref\(\) == Some\("about"\) \{ "about" \} else \{ "notify" \}\);/)
  assert.match(lib, /CustomEvent\('zhiyuan-open-settings',\{\{detail:'\{detail\}'\}\}\)/)
  assert.ok(!lib.includes('SETTINGS_OPEN'))
})

test('the strip under the top bar: one line, two buttons, nothing else', () => {
  const html = read('chrome.html')
  const bar = /<div class="update-bar" id="updateBar"[^>]*hidden>(.*?)<\/div>/s.exec(html)[1]
  assert.match(bar, /<strong id="updateTitle"><\/strong><span class="update-notes" id="updateNotes"><\/span>/)
  assert.match(bar, /<button class="update-go" id="updateGo" type="button" data-msg="update.install"><\/button><button class="update-later" id="updateLater" type="button" data-msg="later"><\/button>/)
  // It comes after the top bar and is 40px high, which is the room the shell makes for it.
  assert.ok(html.indexOf('id="updateBar"') > html.indexOf('id="topbar"'))
  assert.match(html, /\.update-bar \{ height:40px;/)
  assert.match(fs.readFileSync(new URL('../src-tauri/src/lib.rs', import.meta.url), 'utf8'), /const UPDATE_BAR_HEIGHT: f64 = 40\.0;/)
})

test('主题色: five presets, blue by default', () => {
  assert.deepEqual(Array.from(S.ACCENTS, ([value]) => value), ['blue', 'teal', 'violet', 'olive', 'graphite'])
  for (const [value] of S.ACCENTS) assert.equal(S.accentOf(value), value)
  for (const bad of [undefined, '', 'red', 'Blue']) assert.equal(S.accentOf(bad), 'blue')
})

test('主题色: the local pages carry the same five colours as the Dazi mark', () => {
  const pairs = { teal: ['#0FA596', '#2DD4BF'], violet: ['#7A4FF0', '#A78BFA'], olive: ['#64805C', '#9DB894'], graphite: ['#1B1E22', '#F2F4F3'] }
  for (const page of ['chrome.html', 'island.html']) {
    const html = read(page)
    assert.ok(html.includes('#2F6FF2') && html.includes('#5C9BFF'), `${page} blue`)
    for (const [name, [light, dark]] of Object.entries(pairs)) assert.match(html, new RegExp(`\\[data-accent="${name}"\\] \\{ --accent-l: ?${light}; --accent-d: ?${dark}; \\}`), `${page} ${name}`)
    // Nothing is left in the old fixed teal.
    assert.doesNotMatch(html, /#0d9488|rgba\(13,148,136/i, page)
  }
})

test('the top bar has a picture for every icon, preset and mode', () => {
  assert.deepEqual(Array.from(S.ICONS), ['pill'])
  for (const icon of S.ICONS) {
    for (const [accent] of S.ACCENTS) {
      for (const dark of [false, true]) {
        const src = S.markSrc(icon, accent, dark)
        assert.equal(src, `brand/marks/${icon}-${accent}-${dark ? 'dark' : 'light'}.png`)
        assert.ok(fs.statSync(new URL(`../src/${src}`, import.meta.url)).isFile(), src)
      }
    }
  }
  assert.equal(S.markSrc('unknown', 'teal', true), 'brand/marks/pill-teal-dark.png')
  assert.equal(S.markSrc('box', 'unknown', false), 'brand/marks/pill-blue-light.png')
  const html = read('chrome.html')
  assert.match(html, /<img class="mark" id="brandMark" alt="" draggable="false">/)
  assert.doesNotMatch(html, /ZY-MARK|<svg class="zy-logo/)
})

test('panel WebView 关闭 Tauri 原生拖放拦截，把文件拖入交给页面 HTML5 dropTarget 处理', () => {
  const rust = fs.readFileSync(new URL('../src-tauri/src/lib.rs', import.meta.url), 'utf8')
  const panelBlock = rust.match(/WebviewBuilder::new\("panel"[\s\S]*?\.initialization_script/)
  assert.ok(panelBlock, 'lib.rs 应创建 panel WebviewBuilder')
  assert.match(panelBlock[0], /\.disable_drag_drop_handler\(\)/)
})
