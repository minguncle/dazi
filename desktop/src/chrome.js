(() => {
  'use strict'

  const invoke = (cmd, args = {}) => window.__TAURI_INTERNALS__?.invoke(cmd, args) ?? Promise.reject(new Error('Tauri IPC unavailable'))
  const $ = (id) => document.getElementById(id)
  // What the frame needs of the client's settings: its theme, 主题色, icon and whether the floating bar is on. The settings
  // themselves are a tab of the panel's own 设置 (客户端), which reads and writes them through the shell.
  let values = null
  const S = window.ShellLogic

  let receivedWindowState = false
  function showWindowState(maximized) {
    const button = $('maxButton')
    const key = maximized ? 'restoreWindow' : 'maximize'
    button.dataset.title = button.dataset.label = key
    button.title = t(key)
    button.setAttribute('aria-label', button.title)
    button.querySelector('.glyph').textContent = maximized ? '❐' : '□'
  }
  window.addEventListener('shell-maximized', event => {
    receivedWindowState = true
    showWindowState(event.detail === true)
  })

  function applyTheme() {
    const theme = values?.theme || 'system'
    const dark = theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches)
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    const glass = values?.glass
    const level = /^\d{1,3}$/.test(glass) ? Math.min(100, Number(glass)) : ({ soft: 0, clear: 100 }[glass] ?? 50)
    document.documentElement.dataset.glass = String(level)
    document.documentElement.style.setProperty('--glass-alpha', String(1 - level * .0022))
    document.documentElement.dataset.accent = S.accentOf(values?.accent)
    // The mark follows the client's own light or dark, which may differ from the system's.
    $('brandMark').src = S.markSrc(values?.icon, values?.accent, dark)
  }

  // ---- Updates ----
  // A newer version is fetched in the background without a word. Once it is ready a strip under the top bar says
  // so, with 重启更新 and 稍后; the panel's 设置 → 客户端 shows the same, and keeps showing it after 稍后.
  let updateState = { status: '' }, updateLater = '', updateBarUp = false
  const install = () => invoke('update_install').then(refreshUpdate).catch(error => { updateState = { ...updateState, status: 'failed', error: t('update.failed', { reason: error }) }; showUpdateBar() })
  function showUpdateBar() {
    const bar = S.updateBar(updateState, updateLater)
    $('updateBar').hidden = !bar.shown
    if (bar.shown) {
      $('updateTitle').textContent = bar.title
      $('updateNotes').textContent = bar.notes
      $('updateNotes').title = bar.full
      $('updateGo').textContent = bar.go
      $('updateGo').disabled = bar.busy
      $('updateLater').hidden = !bar.later
    }
    // The shell makes room for the strip (the page below moves down), or takes it back.
    if (bar.shown !== updateBarUp) { updateBarUp = bar.shown; invoke('set_update_bar', { shown: bar.shown }).catch(() => {}) }
  }
  async function refreshUpdate() {
    try { updateState = await invoke('get_update_state') } catch { return }
    showUpdateBar()
  }
  $('updateGo').onclick = install
  // 稍后: not again in this run for this version; the panel's 设置 → 客户端 still offers it.
  $('updateLater').onclick = () => { updateLater = updateState.version || ''; showUpdateBar() }
  window.addEventListener('shell-update', refreshUpdate)
  window.addEventListener('shell-review-update', () => {
    updateLater = ''
    refreshUpdate()
  })
  refreshUpdate()

  // ---- 设置 ----
  // The panel's 设置 is the only one: this button (and Ctrl+, / ⌘,) has the shell open it at its 客户端 tab. It is
  // there only while the page in the main view has that tab (the shell says so, shell-settings-ready); on the welcome
  // page, before signing in, there is nothing to open.
  const openSettings = () => invoke('open_settings').catch(() => {})
  $('serverButton').onclick = () => invoke('open_server_settings').catch(() => {})
  $('settingsButton').onclick = openSettings
  window.addEventListener('shell-settings-ready', (e) => { $('settingsButton').hidden = e.detail !== true })
  invoke('settings_ready').then((ready) => { $('settingsButton').hidden = ready !== true }).catch(() => {})

  // The floating bar's switch in the top bar. The shell shows or hides the bar and says so (shell-setting below),
  // whichever way it was switched: here, in the panel's 设置, or from the tray.
  function showIsland() {
    const on = Boolean(values?.island_enabled)
    $('islandButton').classList.toggle('on', on)
    $('islandButton').title = S.islandTitle(on)
  }
  $('islandButton').onclick = () => invoke('toggle_island').catch(() => {})
  // Nothing beside the name while the network is there; a small dot when it is gone.
  const showNetwork = () => { $('offline').hidden = navigator.onLine !== false }
  window.addEventListener('online', showNetwork)
  window.addEventListener('offline', showNetwork)
  showNetwork()

  // ---- The start screen: up from the first frame, gives way when the online page is there ----
  const splash = $('splash')
  let phase = 'loading', slowTimer = 0, fadeTimer = 0
  function drawSplash() {
    const view = S.splashView(phase)
    $('splashSay').textContent = view.say
    $('splashSay').hidden = !view.say
    $('splashRetry').hidden = !view.retry
    splash.classList.toggle('out', view.out)
    splash.hidden = view.hidden
    clearTimeout(slowTimer); clearTimeout(fadeTimer)
    if (view.waits) slowTimer = setTimeout(() => splashEvent('slow'), S.SLOW_AFTER_MS)
    if (phase === 'out') fadeTimer = setTimeout(() => splashEvent('faded'), S.FADE_MS)
  }
  function splashEvent(event) {
    const next = S.splashNext(phase, event)
    if (next === phase && event !== 'retry') return
    phase = next
    drawSplash()
    // The shell puts the online page in the start screen's place, and has it fade in.
    if (phase === 'gone') invoke('splash_done').catch(() => {})
  }
  drawSplash()
  window.addEventListener('shell-ready', () => splashEvent('ready'))
  window.addEventListener('shell-load-failed', () => splashEvent('failed'))
  $('splashRetry').onclick = () => { splashEvent('retry'); invoke('boot_retry').catch(() => splashEvent('failed')) }
  // The shell may have said it before this page was listening.
  invoke('boot_state').then((now) => { if (now !== 'loading') splashEvent(now) }).catch(() => {})
  $('drag').ondblclick = () => invoke('window_action', { action: 'max' })
  document.querySelectorAll('[data-window-action]').forEach((b) => { b.onclick = () => invoke('window_action', { action: b.dataset.windowAction }) })
  // Ctrl+, / ⌘, opens 设置: not with Alt (AltGr arrives as Ctrl+Alt, and some layouts type , with it), and not a key held down.
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.repeat && e.key === ',') { e.preventDefault(); openSettings() }
  })
  const syncIdle = () => document.documentElement.classList.toggle('idle', document.hidden || !document.hasFocus())
  document.addEventListener('visibilitychange', syncIdle)
  window.addEventListener('focus', syncIdle)
  window.addEventListener('blur', syncIdle)
  syncIdle()
  window.addEventListener('blur', () => $('topbar').classList.add('inactive'))
  window.addEventListener('focus', () => $('topbar').classList.remove('inactive'))
  matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', applyTheme)
  // A setting was changed (from the floating bar's menu, the tray or the panel's 设置): the frame shows it.
  window.addEventListener('shell-setting', (e) => {
    if (!values || !Array.isArray(e.detail)) return
    values[e.detail[0]] = e.detail[1]
    if (e.detail[0] === 'icon' || e.detail[0] === 'glass') applyTheme()
    else showIsland()
  })
  // The 主题色 was changed in the page's own settings: the frame shows it.
  window.addEventListener('shell-accent', (e) => {
    if (!values || S.accentOf(e.detail) !== e.detail) return
    values.accent = e.detail
    applyTheme()
  })
  // The page in the main view switched its theme: the frame follows.
  window.addEventListener('shell-theme', (e) => {
    if (!values || !['light', 'dark', 'system'].includes(e.detail)) return
    values.theme = e.detail
    applyTheme()
  })

  // On a Mac the top bar is dragged through Tauri's own drag region (which also does the double click); the CSS
  // way used on Windows does nothing there.
  const macDrag = (v) => { if (v.platform === 'macos') { $('drag').setAttribute('data-tauri-drag-region', ''); $('drag').ondblclick = null } }
  invoke('get_settings').then((v) => { values = v; if (!receivedWindowState) showWindowState(v.maximized); macDrag(v); applyTheme(); showIsland() }).catch(() => {})
})()
