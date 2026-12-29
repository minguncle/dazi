// Injected by the desktop shell into the view that shows the online panel. It only runs on the permitted panel origins.
//
// It never signs anyone in or reads the unified login component's state. Identity follows the panel's own session,
// which comes from the person's browser sign-in. Before sign-out or switching to QR sign-in, the shell clears the
// entire WebView data store on this computer.
// It does not ask the server anything for this bookkeeping: it watches the answers to the requests
// the panel itself makes (its message list and its group list), works out what is unread, and hands the shell
// only: how many, and for each its number, who sent it, the first 40 characters, and whether it needs the person's
// own decision, and which kind it is (between two people, a group that names the person, another group message).
// Nothing is marked as read by this.
//
// When the person presses 转给 AI on a message and the server has taken it, the shell is told the message number
// and the agent picked, so it can start the conversation on this computer.
(() => {
  'use strict'
  let labels = __DAZI_BRIDGE_LABELS__
  const trustedOrigin = __CONFIGURED_ORIGIN__
  if (window.top !== window || !['https:', 'http:'].includes(location.protocol) || location.origin !== trustedOrigin) return
  const path = location.pathname.replace(/\/+$/, '')
  if (path.endsWith('/auth/login') || path.startsWith('/api/auth/')) return
  if (window.__zhiyuanShell) return

  if (/Mac/.test(globalThis.navigator?.platform || '')) {
    const showMaterial = () => {
      if (document.querySelector('#sidebar')) document.documentElement.dataset.nativeMaterial = 'macos'
    }
    if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', showMaterial, { once: true })
    else showMaterial()
  }

  // Older instances may serve their login and panel at the root.
  if (location.pathname === '/client' && performance.getEntriesByType('navigation')[0]?.responseStatus === 404) {
    location.replace('/')
    return
  }

  // The page's scroll bars, made thin so the system's wide one does not sit beside the shell's own frame. Done
  // through the style object model: the page itself is not changed, and its content policy allows no added tags.
  try {
    const thin = new CSSStyleSheet()
    thin.replaceSync('* { scrollbar-width: thin; scrollbar-color: rgba(128, 128, 128, .45) transparent; }')
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, thin]
  } catch { /* an older WebView2 keeps its usual scroll bars */ }

  // ---- The page's own "turn on notifications" ----
  // In a browser the panel asks for the browser's notification permission. Inside the shell that question never
  // reaches anyone (the WebView turns it down without showing it), so the page kept offering a switch that did
  // nothing. The shell reminds by itself (the floating bar and the system's notifications), so the page is told
  // that notifications are already allowed, and what it would show is dropped: the shell has shown it already.
  try {
    class ShellNotification extends EventTarget {
      static get permission() { return 'granted' }
      static requestPermission(done) { if (typeof done === 'function') done('granted'); return Promise.resolve('granted') }
      constructor(title, options = {}) { super(); this.title = String(title); this.body = options.body || ''; this.tag = options.tag || ''; this.data = options.data ?? null; this.onclick = this.onclose = this.onerror = this.onshow = null }
      close() {}
    }
    Object.defineProperty(window, 'Notification', { value: ShellNotification, configurable: true, writable: true })
    const query = navigator.permissions?.query?.bind(navigator.permissions)
    if (query) navigator.permissions.query = descriptor => descriptor?.name === 'notifications' ? Promise.resolve({ state: 'granted', name: 'notifications', onchange: null, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false } }) : query(descriptor)
  } catch { /* a WebView that does not allow this keeps the page's own prompt */ }

  const invoke = (cmd, args) => {
    try { return Promise.resolve(window.__TAURI_INTERNALS__.invoke(cmd, args)) } catch (error) { return Promise.reject(error) }
  }

  // ---- The shell's start screen gives way to this page ----
  // The shell shows its own start screen until this page says that it has been read in (not before: there would
  // be nothing to look at yet). Said again a few times if the shell did not take it. A page the server answered
  // with an error does not say it: the start screen then offers to try again instead of giving way to error text.
  let answered = 0
  try { answered = performance.getEntriesByType('navigation')[0]?.responseStatus || 0 } catch { /* not told: taken as fine */ }
  let readyTries = 0
  function tellReady() {
    invoke('panel_ready').catch(() => { if (++readyTries < 8) setTimeout(tellReady, 400) })
  }
  function readIn() {
    tellReady()
  }
  if (answered < 400) {
    if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', readIn, { once: true })
    else readIn()
  }
  // The start screen has just gone: the page fades in instead of appearing all at once. (Asked for by the shell;
  // done with the page's own animation call, so nothing is added to the page.)
  function reveal() {
    try { document.documentElement.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 240, easing: 'ease-out' }) } catch { return false }
    return true
  }

  // ---- One theme for the page, the shell's frame and the floating bar ----
  // The page keeps its choice itself (localStorage zhiyuan.panel.themeMode: light / dark / auto) and shows it on
  // <html data-theme>. The shell is told both its mode and which theme it shows, whenever either changes; when the theme is
  // changed in the client's settings, the page is switched through its own button where it has one.
  const THEME_KEY = 'zhiyuan.panel.themeMode'
  const systemDark = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : { matches: false }
  const systemTheme = () => (systemDark.matches ? 'dark' : 'light')
  const shownTheme = () => {
    const shown = document.documentElement?.getAttribute('data-theme')
    return shown === 'dark' || shown === 'light' ? shown : systemTheme()
  }
  let toldTheme = ''
  function tellTheme(again) {
    if (!document.documentElement) return
    const theme = shownTheme()
    let mode = ''
    try { mode = localStorage.getItem(THEME_KEY) || '' } catch { /* storage is off */ }
    if (!['auto', 'light', 'dark'].includes(mode)) mode = document.documentElement.getAttribute('data-theme') === 'auto' ? 'auto' : theme
    const report = `${theme}:${mode}`
    // The same theme and mode are not reported twice, except when the system switched.
    if (report === toldTheme && !again) return
    toldTheme = report
    // A report the shell did not take (it can be too early while the page is still loading) is said again later.
    invoke('panel_report_theme', { theme, mode }).catch(() => { if (toldTheme === report) toldTheme = '' })
  }
  // ---- One 主题色 for the page, the shell's frame, the floating bar and the icon ----
  // The page keeps its choice itself (localStorage zhiyuan.panel.accent) and shows it on <html data-accent>. The
  // shell is told when that changes; a page without 主题色 (no data-accent) says nothing. When it is changed in the
  // client's settings, the page is asked to switch (its own handler re-draws its settings) and the choice is stored
  // the page's way, so a reload keeps it.
  const ACCENT_KEY = 'zhiyuan.panel.accent'
  const ACCENTS = ['blue', 'teal', 'violet', 'olive', 'graphite']
  let toldAccent = '', heardFromShell = false
  // The shell's setting is the one in force: it gives it to every page as it finishes loading (setAccent below).
  // Until then what the page shows is only what it remembered from before (a choice made in the client's settings
  // while the page was not there would be undone), so nothing is said; after that every change is the person's own.
  function tellAccent() {
    if (!heardFromShell) return
    const accent = document.documentElement?.getAttribute('data-accent') || ''
    if (!ACCENTS.includes(accent) || accent === toldAccent) return
    toldAccent = accent
    invoke('panel_report_accent', { accent }).catch(() => { if (toldAccent === accent) toldAccent = '' })
  }
  function setAccent(accent) {
    const root = document.documentElement
    if (!root || !ACCENTS.includes(accent)) return false
    // Counted as told: the shell already has it, so the change it makes on <html> is not reported back.
    toldAccent = accent
    heardFromShell = true
    try { window.dispatchEvent(new CustomEvent('zhiyuan-set-accent', { detail: accent })) } catch { /* written directly below */ }
    try { if (localStorage.getItem(ACCENT_KEY) !== accent) localStorage.setItem(ACCENT_KEY, accent) } catch { /* storage is off */ }
    if (root.getAttribute('data-accent') !== accent) root.setAttribute('data-accent', accent)
    return true
  }

  // This script starts before the page is read in: <html> may not be there yet, or may still be replaced by the
  // one the page brings. So the watch is put on whichever <html> is the document's now, via MutationObserver and load events.
  let watched = null
  const themeWatch = new MutationObserver(() => { tellTheme(false); tellAccent() })
  function watchTheme() {
    const root = document.documentElement
    if (root && root !== watched) {
      themeWatch.disconnect()
      themeWatch.observe(root, { attributes: true, attributeFilter: ['data-theme', 'data-accent'] })
      watched = root
    }
    tellTheme(false)
    tellAccent()
  }
  watchTheme()
  document.addEventListener('DOMContentLoaded', watchTheme)
  window.addEventListener('load', watchTheme)
  window.addEventListener('storage', watchTheme)
  // 同页改写 localStorage 不会触发本页 storage 事件；拦截主题/强调色写入，确保旧版面板只改存储也能即时同步外壳，且零轮询。
  try {
    const storageTarget = typeof Storage === 'function' && Storage.prototype ? Storage.prototype : localStorage
    if (storageTarget && typeof storageTarget.setItem === 'function') {
      const origSetItem = storageTarget.setItem
      storageTarget.setItem = function (key, value) {
        const res = origSetItem.apply(this, arguments)
        if (this === localStorage && (key === THEME_KEY || key === ACCENT_KEY)) Promise.resolve().then(watchTheme)
        return res
      }
    }
    if (storageTarget && typeof storageTarget.removeItem === 'function') {
      const origRemoveItem = storageTarget.removeItem
      storageTarget.removeItem = function (key) {
        const res = origRemoveItem.apply(this, arguments)
        if (this === localStorage && (key === THEME_KEY || key === ACCENT_KEY)) Promise.resolve().then(watchTheme)
        return res
      }
    }
  } catch { /* storage prototype is locked */ }

  systemDark.addEventListener?.('change', () => tellTheme(true))
  function setTheme(mode) {
    const root = document.documentElement
    if (!root || !['light', 'dark', 'auto'].includes(mode)) return false
    const want = mode === 'auto' ? systemTheme() : mode
    const ownSwitch = document.getElementById('themeToggle') || document.getElementById('theme-cycle')
    // The page's own switch flips between light and dark and remembers the choice the page's way.
    if (mode !== 'auto' && shownTheme() !== want) { try { ownSwitch?.click() } catch { /* written directly below */ } }
    let saved = ''
    try { saved = localStorage.getItem(THEME_KEY) || '' } catch { /* storage is off */ }
    if (saved !== mode) { try { localStorage.setItem(THEME_KEY, mode) } catch { /* storage is off */ } }
    // Following the system, the panel itself writes `auto` on <html>; the home and welcome pages write the theme
    // that comes to.
    const keepsAuto = root.getAttribute('data-theme') === 'auto' || Boolean(document.getElementById('theme-cycle'))
    const attribute = mode === 'auto' && keepsAuto ? 'auto' : want
    if (root.getAttribute('data-theme') !== attribute) root.setAttribute('data-theme', attribute)
    tellTheme(false)
    return true
  }


  const MAX_ITEMS = 50, MAX_NAME = 40, MAX_PREVIEW = 40, RESEND_MS = 30000
  const HANDOFF = /\/api\/messages\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/handoff$/
  const AGENTS = ['claude', 'codex', 'antigravity', 'workbuddy', 'dsh', 'doubao']
  const HANDOFF_ID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
  const ITEM_ID = /^[A-Za-z0-9_.:-]{1,80}$/
  const REMIND_KEY = /^[A-Za-z0-9_.-]{1,24}$/
  const BACKGROUND_HEADS = [
    /^\s*(?:——+|---+)\s*背景/,
    /^[ \t]*[#*【\[>]*[ \t]*背景[ \t（(，,：:]*给[^\n]{0,4}(?:AI|[Aa]gent)[^\n]{0,3}看/,
    /^[ \t]*[#*>]*[ \t]*(?:[【\[（(]给[^\n]{0,4}(?:AI|[Aa]gent)[^\n]{0,3}的背景[】\]）)]|给[^\n]{0,4}(?:AI|[Aa]gent)[^\n]{0,3}的背景[* \t]*[：:])/,
  ]
  const FLAT_BACKGROUND_TAIL = /(\S)\s+(?:(?:——+|---+)\s*背景[（(]给[^\n]{0,8}(?:AI|[Aa]gent)[^\n]{0,6}看[）)]|[【\[（(]给[^\n]{0,4}(?:AI|[Aa]gent)[^\n]{0,3}的背景[】\]）)]|给[^\n]{0,4}(?:AI|[Aa]gent)[^\n]{0,3}的背景[* \t]*[：:])[\s\S]*$/
  const cut = (text, max) => Array.from(String(text ?? '')).slice(0, max).join('')
  function stripBackground(body) {
    const lines = String(body ?? '').replace(/^(?:>[^\n]*(?:\r?\n|$))+/, '').split(/\r?\n/)
    const head = lines.findIndex((line, i) => i > 0 && BACKGROUND_HEADS.some(rule => rule.test(line)))
    return (head < 0 ? lines : lines.slice(0, head)).join('\n')
  }
  // One line of the person's own words: a leading quoted block and AI background block are dropped, line breaks become spaces.
  const snippet = body => cut(stripBackground(body).replace(/\s+/g, ' ').trim(), MAX_PREVIEW)
  const flatSnippet = body => cut(stripBackground(body).replace(/\s+/g, ' ').trim().replace(FLAT_BACKGROUND_TAIL, '$1').trim(), MAX_PREVIEW)
  function groupRemindPreview(remind) {
    if (!remind || typeof remind !== 'object') return ''
    const text = stripBackground(remind.snippet).replace(/\s+/g, ' ').trim()
    if (!text) return ''
    const who = typeof remind.from === 'string' ? remind.from.replace(/\s+/g, ' ').trim() : ''
    const shortWho = who ? (Array.from(who).length > 12 ? `${cut(who, 11)}…` : who) : ''
    return cut(shortWho ? `${shortWho}：${text}` : text, MAX_PREVIEW)
  }

  const seen = { direct: null, groups: null, agents: {}, duty: null }
  const supported = { messages: false, groups: false, handoff: false }
  const requested = { messages: 0, groups: 0, duty: 0, dutyRules: 0 }, applied = { messages: 0, groups: 0, duty: 0, dutyRules: 0 }
  let reportedDuty = false
  let entries = []

  // 常驻（口径第 32 条）：群里被 @、派给我、等你定，本人没开值守（或这个群设了本群不值守）、此刻也没在看这个群时，
  // 悬浮条展开到处理完（hold），不再只露几秒；档位和勿扰照客户端设置。开着值守、正看着那个群时照旧。
  // 值守开没开，看面板自己问的 /api/duty 的回答；正看着哪个群，看面板左栏标着「当前」的那一行和页面在不在前台。
  const dutyCovers = gid => Boolean(seen.duty?.on) && !seen.duty.exclude.includes(gid)
  // 悬浮条开着没（每次上报客户端都回一句；没回过当开着）：开着由它常驻，关了就让面板自己弹常驻提醒。客户端还回一句哪几类
  // 此刻是静默（档位选了静默，或开着勿扰）：悬浮条关着时，这几类面板也不弹。
  let islandOn = true
  let quietKinds = { confirm: false, personal: false }
  // 设置每存一次加一：存之前问出去的上报，回答不再拿来改上面两项。
  let settingsEpoch = 0
  // 正看着这个群：和面板「标已读」同一个口径：左栏当前是它、在对话页、页面没藏到后台、对话区真摆在屏幕上（窄屏回到列表、
  // 切到设置页都不算）、没有弹窗盖着。窗口没焦点但露在屏幕上也算：那时面板照旧把这个群标成已读。
  function lookingAt(gid) {
    try {
      // 面板自己给了判断（和它挂常驻提醒用的同一个，连「只看任务」、预览、暂缓已读都算上）就用它；旧面板没有，照下面看页面。
      const pageSays = window.__zhiyuanLookingAt
      if (typeof pageSays === 'function') return pageSays(gid) === true
      if (document.hidden) return false
      if (!document.getElementById('messages')?.classList.contains('on')) return false
      if (document.querySelector('.main')?.offsetParent == null || document.querySelector('dialog[open]')) return false
      return document.querySelector('.conv-btn[aria-current="true"]')?.getAttribute('data-target') === `group:${gid}`
    } catch { return false }
  }

  function directEntries() {
    return (seen.direct || [])
      .filter(m => m && typeof m.id === 'string' && ITEM_ID.test(m.id) && !m.read && !m.mine && !m.toSelf && !m.pat)
      .sort((a, b) => (+new Date(b.sentAt) || 0) - (+new Date(a.sentAt) || 0))
      .map(m => ({
        at: +new Date(m.sentAt) || 0,
        item: { id: m.id, from: cut(m.from, MAX_NAME), preview: snippet(m.body), confirm: Array.isArray(m.risk) && m.risk.length > 0, kind: 'direct', at: Math.max(0, Math.floor(+new Date(m.sentAt) || 0)), hold: false },
        // The names its conversation may go by in the panel's list.
        names: [seen.agents?.[m.fromId]?.name, m.from].filter(Boolean),
      }))
  }

  function groupEntries() {
    return (seen.groups || []).flatMap(g => {
      if (!g || typeof g.id !== 'string') return []
      const unread = g.unread || 0, calls = g.calls || 0, mentions = g.mentions || 0, handed = g.openForMe || 0
      // As the panel does: a muted or settled group still counts when it names this person or waits for them.
      if (!(calls > 0 || mentions > 0 || handed > 0 || (unread > 0 && !g.muted && !g.settled && !g.archived))) return []
      const useRemind = Boolean((calls > 0 || mentions > 0 || handed > 0) && g.remind && typeof g.remind === 'object')
      const baseId = `group:${g.id}:${unread}:${calls}:${mentions}:${handed}`
      const rKey = useRemind && typeof g.remind.key === 'string' && REMIND_KEY.test(g.remind.key) ? g.remind.key : ''
      const stableId = rKey ? `group:${g.id}:r:${rKey}` : ''
      const id = stableId && ITEM_ID.test(stableId) ? stableId : baseId
      if (!ITEM_ID.test(id)) return []
      // A group is one entry: it names this person (or handed them something) or it only has other new messages.
      const kind = mentions > 0 || handed > 0 ? 'mention' : 'group'
      const remindAt = useRemind && g.remind.at ? (+new Date(g.remind.at) || 0) : 0
      const at = remindAt > 0 ? remindAt : (+new Date(g.lastAt) || 0)
      const preview = (useRemind && groupRemindPreview(g.remind)) || flatSnippet(g.lastSnippet) || labels.message
      const hold = (calls > 0 || mentions > 0 || handed > 0) && !dutyCovers(g.id) && !lookingAt(g.id)
      return [{
        at,
        item: { id, from: cut(g.name, MAX_NAME), preview, confirm: calls > 0, kind, at: Math.max(0, Math.floor(at)), hold },
        names: [g.name].filter(Boolean),
        groupId: g.id,
        thread: useRemind && typeof g.remind.thread === 'string' ? g.remind.thread : '',
        askId: useRemind && typeof g.remind.askId === 'string' ? g.remind.askId : '',
        messageId: useRemind && typeof g.remind.messageId === 'string' ? g.remind.messageId : '',
        seq: useRemind && Number(g.remind.seq) > 0 ? Math.floor(Number(g.remind.seq)) : 0,
      }]
    })
  }

  let retryReportTimer = 0
  function report() {
    if (!seen.direct && !seen.groups) return
    // Newest first, whatever it is; the floating bar shows the first three.
    const all = [...directEntries(), ...groupEntries()].sort((a, b) => b.at - a.at)
    entries = all.slice(0, MAX_ITEMS)
    const epoch = settingsEpoch
    const payload = { count: all.length, items: entries.map(e => e.item) }
    invoke('panel_report_inbox', payload)
      .then(answer => {
        // 问出去以后设置又改过：这份回答是改之前的，不拿它盖掉刚存的开关和档位（改完那一下会再问一次）。
        if (epoch !== settingsEpoch) return
        clearTimeout(retryReportTimer)
        retryReportTimer = 0
        if (typeof answer?.island === 'boolean') islandOn = answer.island
        if (answer?.quiet && typeof answer.quiet === 'object') quietKinds = { confirm: answer.quiet.confirm === true, personal: answer.quiet.personal === true }
      })
      .catch(() => {
        if (!retryReportTimer) {
          retryReportTimer = setTimeout(() => { retryReportTimer = 0; report() }, RESEND_MS)
        }
      })
  }

  let pending = 0
  const reportSoon = () => { clearTimeout(pending); pending = setTimeout(report, 300) }
  // 客户端设置改过（悬浮条开关、提醒档位）：马上再问一次，下一条提醒照新设置走，不等下一次轮询。
  const settingsChanged = () => { settingsEpoch += 1; report() }

  // Which of the panel's own requests this is, from its address alone.
  function kindOf(input, init) {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
    if (!raw) return ''
    const url = new URL(raw, location.href)
    if (url.origin !== location.origin) return ''
    const method = String(init?.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase()
    // 面板改「本群值守 / 本群不值守」：回答里是改完的两张名单，拿来更新值守看的范围。
    if (method === 'PUT' && /\/api\/duty\/settings$/.test(url.pathname) && !url.search) return 'dutyRules'
    if (method !== 'GET') return ''
    if (/\/api\/messages$/.test(url.pathname) && !url.search) return 'messages'
    if (/\/api\/groups$/.test(url.pathname)) return 'groups'
    if (/\/api\/duty$/.test(url.pathname) && !url.search) return 'duty'
    return ''
  }

  window.addEventListener('dazi-bridge-labels', e => {
    if (typeof e.detail?.message === 'string' && typeof e.detail?.login === 'string') labels = e.detail
  })

  function takeIn(kind, data, seq) {
    if (!data || typeof data !== 'object') return
    if (kind === 'messages' && Array.isArray(data.inbox)) {
      supported.messages = true
      seen.direct = data.inbox
      seen.agents = data.agents && typeof data.agents === 'object' ? data.agents : {}
    } else if (kind === 'groups' && !data.transientError) {
      supported.groups = data.available !== false && Array.isArray(data.groups)
      seen.groups = data.available === false || !Array.isArray(data.groups) ? [] : data.groups
    } else if (kind === 'duty') {
      if (seq) applied.duty = seq
      // 没开放值守的服务端（或不认这个回答）：当没开。
      seen.duty = typeof data.state === 'string' && data.available !== false
        // 回答里没带名单（服务端一时核不了）：沿用上一次的，不当成清空。
        ? { on: data.state === 'on', exclude: Array.isArray(data.excludeGroups) ? data.excludeGroups.filter(x => typeof x === 'string') : (seen.duty?.exclude || []) }
        : null
      const on = Boolean(seen.duty?.on)
      if (reportedDuty !== on) {
        reportedDuty = on
        invoke('panel_report_duty', { on }).catch(() => { if (reportedDuty === on) reportedDuty = null })
      }
      return
    } else if (kind === 'dutyRules') {
      if (seq) applied.dutyRules = seq
      if (seen.duty && Array.isArray(data.excludeGroups)) seen.duty = { ...seen.duty, exclude: data.excludeGroups.filter(x => typeof x === 'string') }
      return
    } else return
    reportSoon()
  }

  // The panel's own hand-over request (转给 AI on a message between two people): its message number and agent.
  function handoffOf(input, init) {
    if (typeof input !== 'string' || String(init?.method || '').toUpperCase() !== 'POST' || typeof init?.body !== 'string') return null
    const url = new URL(input, location.href)
    const messageId = url.origin === location.origin && !url.search ? HANDOFF.exec(url.pathname)?.[1] : ''
    if (!messageId) return null
    const body = JSON.parse(init.body)
    const agent = body?.agent
    const request = { messageId }
    if (typeof body?.note === "string") request.note = body.note
    // The agent picked in the panel goes along; when the panel named none, the client uses its own default.
    // One the client cannot start (not one of the three) is left to the panel's own link, as before.
    if (agent === undefined || agent === null || agent === '') return request
    return AGENTS.includes(agent) ? { ...request, agent } : null
  }
  // Told before the panel goes on (it opens the agent's own link 50 ms later, which the shell then drops), but
  // never holding the panel up for long.
  const tellHandoff = handoff => Promise.race([
    invoke('panel_handoff', handoff).catch(() => {}),
    new Promise(resolve => setTimeout(resolve, 1500)),
  ])

  const nativeFetch = window.fetch
  const dispatchUnavailable = () => ({ ok: false, reason: 'failed', message: labels.dispatchUnavailable })
  const brief = text => typeof text === 'string' && text ? Array.from(text).slice(0, 40).join('') : ''

  window.fetch = function (input, init) {
    const answer = nativeFetch.apply(this, arguments)
    let handoff = null
    try { handoff = handoffOf(input, init) } catch { /* not a hand-over */ }
    if (handoff) return answer.then(async response => {
      if (response.url && new URL(response.url).origin !== trustedOrigin) return response
      if (response.ok) { supported.handoff = true; await tellHandoff(handoff) }
      else if ([404, 405, 501].includes(response.status)) supported.handoff = false
      return response
    })
    let kind = ''
    try { kind = kindOf(input, init) } catch { /* not one of the panel's lists */ }
    if (kind) {
      const seq = ++requested[kind]
      answer.then(response => {
        if (response.url && new URL(response.url).origin !== trustedOrigin) return
        if (seq < applied[kind]) return
        if (kind === "duty" && [401,403,404].includes(response.status)) return takeIn(kind, {available:false}, seq)
        if ([404, 405, 501].includes(response.status)) {
          applied[kind] = seq
          if (!supported[kind]) return
          supported[kind] = false
          if (kind === 'messages') seen.direct = []
          else seen.groups = []
          reportSoon()
        } else if (response.ok) response.clone().json().then(data => {
          if (seq < applied[kind]) return
          applied[kind] = seq
          takeIn(kind, data, seq)
        }).catch(() => {})
      }).catch(() => {})
    }
    return answer
  }

  // Retry happens on demand after a failed report (via retryReportTimer), with zero idle polling when unchanged.

  // Asked by the shell after a click on a notification or on the floating bar: open the conversation that message
  // is in. The panel has no address for a single message, so this presses the conversation's own row in its list.
  function locate(id) {
    const found = entries.find(e => e.item.id === id)
    if (!found) return false
    const canFireThread = Boolean(found.groupId && (found.thread || found.messageId))
    const fireThread = () => {
      if (canFireThread) {
        try {
          window.dispatchEvent(new CustomEvent('dazi-locate-thread', {
            detail: { groupId: found.groupId, thread: found.thread || '', askId: found.askId || '', messageId: found.messageId || '', seq: found.seq || 0 },
          }))
        } catch { /* older WebView */ }
      }
    }
    if (found.groupId && typeof document.querySelector === 'function') {
      const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(`group:${found.groupId}`) : `group:${found.groupId}`
      const directRow = document.querySelector(`.conv-btn[data-target="${escaped}"]`)
      if (directRow) { directRow.click(); fireThread(); return true }
      if (canFireThread) { fireThread(); return true }
    }
    const names = found.names || []
    if (!names.length) return false
    for (const row of document.querySelectorAll('.conv-btn')) {
      const name = row.querySelector('.conv-name')?.textContent?.trim()
      if (name && names.includes(name)) { row.click(); fireThread(); return true }
    }
    return false
  }

  // Asked by the shell when 交给 AI was pressed on the floating bar: do what a person does in the panel. Open the
  // conversation, press the message's own 转给 AI, and pick the agent if the panel asks which. The panel then
  // records the hand-over with the server itself, and its request starts the agent like any other.
  // (Opening the conversation marks it as read, as it does for a person.)
  function handoff(id, agent) {
    if (!HANDOFF_ID.test(id) || !AGENTS.includes(agent)) return false
    locate(id)
    let tries = 0
    const timer = setInterval(() => {
      const button = document.querySelector(`[data-act-key="dm:${id}"] .agent-trigger`)
      if (!button && ++tries < 24) return
      clearInterval(timer)
      if (!button) return
      button.click()
      setTimeout(() => {
        const menu = document.getElementById('agent-pick-menu')
        if (!menu || menu.hidden) return
        // The agent of the client's setting if the panel offers it, else the first it offers.
        const pick = menu.querySelector(`[data-agent="${agent}"]`) || menu.querySelector('[data-agent]')
        pick?.click()
      }, 80)
    }, 150)
    return true
  }

  // 登录 on the welcome page: the confirmation page opens in the person's own browser (the shell checks that it
  // is one of Dazi's own). And for 上报日志: what the client itself knows, to go with the page's report.
  // Discovery is lazy and bounded. A missing or newer manifest leaves ordinary panel login available.
  let discovery
  function authMethods() {
    if (!discovery) discovery = (async () => {
      try {
        const response = await nativeFetch.call(window, '/api/auth/methods', {
          credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(3000),
        })
        if (response.ok) {
          const data = await response.json()
          if (data?.version === 1 && Array.isArray(data.methods) && data.methods.includes('browser')) {
            return Object.freeze(['panel', 'browser'])
          }
        }
      } catch { /* unsupported or unavailable */ }
      return Object.freeze(['panel'])
    })()
    return discovery
  }
  // Login discovery must never delay the page-ready notification.
  Promise.resolve().then(authMethods)
  async function browserLogin(cmd, url) {
    if (!(await authMethods()).includes('browser')) throw new Error(labels.login)
    return invoke(cmd, { url: String(url) })
  }
  const openSignIn = url => browserLogin('panel_open_sign_in', url)
  const signInWithBrowser = url => browserLogin('panel_sign_in_with_browser', url)
  const diagnostics = () => invoke('panel_diagnostics')
  const recordingListeners = new Set()
  let pendingRecording
  let recordingAvailable = false
  let availabilityRequest = 0
  const flushRecordingCommand = () => {
    if (!pendingRecording || !recordingListeners.size) return
    const { action, id, at } = pendingRecording
    if (action === 'toggle' && !recordingAvailable) return
    pendingRecording = null
    if (Date.now() - at <= 10000) {
      for (const fn of recordingListeners) fn(action === 'toggle' ? { action } : { action, id })
    }
  }
  const recordingCommand = ({ action, id } = {}) => {
    if (!['toggle', 'stop', 'discard', 'continue', 'retry', 'open'].includes(action)) return
    const validId = typeof id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(id)
    pendingRecording = { action, id: validId ? id : '', at: Date.now() }
    flushRecordingCommand()
  }
  const recording = Object.freeze({
    async available(on) {
      const request = ++availabilityRequest
      if (on !== true) {
        recordingAvailable = false
        if (pendingRecording?.action === 'toggle') pendingRecording = null
      }
      await invoke('panel_recording_available', { on: on === true })
      if (request !== availabilityRequest) return
      recordingAvailable = on === true
      flushRecordingCommand()
    },
    showWindow: () => invoke('panel_recording_show_window'),
    report: state => invoke('panel_report_recording', { state }),
    onCommand(fn) {
      if (typeof fn !== 'function') return () => {}
      recordingListeners.add(fn)
      flushRecordingCommand()
      return () => recordingListeners.delete(fn)
    },
  })
  const downloaded = info => {
    if (!info || typeof info !== 'object' || typeof info.id !== 'string' || typeof info.name !== 'string') return
    const { id, name, ok, canOpen } = info
    window.dispatchEvent(new CustomEvent('zhiyuan-download', { detail: { id, name, ok: Boolean(ok), canOpen: Boolean(canOpen) } }))
  }
  const downloadCommand = (cmd, id) => invoke(cmd, { id }).catch(error => { throw new Error(String(error?.message || error)) })
  const downloads = Object.freeze({
    open: id => downloadCommand('panel_download_open', id),
    reveal: id => downloadCommand('panel_download_reveal', id),
  })
  // 值守 (duty mode, experimental): the page asks for duty to be started on this computer and names the agent and the
  // duty it asked the server for (opts.dutyId), nothing more (the sentence the agent is started with is the client's
  // own). Resolves with the shell's answer as it is: { ok: true }, or { ok: false, reason, detail? } with reason one of
  // unsupported, not_found, untrusted, failed, dry_run, busy, wide_allow, too_long (see docs/panel-protocol.md). A shell
  // that could not be asked at all is a failure like any other, so the page has one shape to read.
  // After wide_allow (the person's own Claude settings let any command through; detail is the rule), the page asks
  // the person and, if they say to go ahead, calls start(agent, { acceptWide: true, dutyId }). Only a true is passed on;
  // the second argument may be left out, as before.
  const duty = Object.freeze({
    start: (agent, opts) => invoke('panel_duty_start', {
      agent: String(agent),
      ...((opts && opts.acceptWide) === true ? { acceptWide: true } : {}),
      // The duty the panel asked for: the client checks its form and hands it to the session it starts, nowhere else.
      ...(opts && typeof opts.dutyId === 'string' ? { dutyId: opts.dutyId } : {}),
    })
      .catch(error => ({ ok: false, reason: 'failed', detail: String((error && error.message) || error).slice(0, 200) })),
    // Choose an installed agent for this threadKey before routing the item. Answers { ok: true, agent }.
    pick: (threadKey, preferredAgent) => invoke('panel_duty_pick', { threadKey: String(threadKey), ...(preferredAgent ? { preferredAgent: String(preferredAgent) } : {}) }).catch(dispatchUnavailable),
    // Send the routed item with its itemKey. Only these fields cross the bridge.
    // Answers { ok: true, agent, how } (resumed, new, queued) or { ok: false, reason, message, agent? }.
    dispatch: item => {
      const from = brief(typeof item?.from === 'string' ? item.from : item?.from?.name)
      const preview = brief(item?.preview)
      return invoke('panel_duty_dispatch', {
        item: {
          itemId: String(item?.itemId),
          ...(typeof item?.originalId === 'string' && typeof item?.originSession === 'string'
            ? { originalId: item.originalId, originSession: item.originSession } : {}),
          itemKey: String(item?.itemKey),
          threadKey: String(item?.threadKey),
          agent: String(item?.agent),
          ...(typeof item?.messageId === 'string' ? { messageId: item.messageId } : {}),
          ...(from ? { from } : {}),
          ...(preview ? { preview } : {}),
        },
      }).catch(dispatchUnavailable)
    },
    cancel: threadKey => invoke('panel_duty_cancel', { threadKey: String(threadKey) }).catch(dispatchUnavailable),
    confirmWide: () => invoke('panel_duty_confirm_wide', {}).catch(dispatchUnavailable),
  })
  const signOut = () => invoke('panel_sign_out')
  const forgetSignIn = () => invoke('panel_forget_sign_in')
  // 客户端: the client's own settings, as a tab of the panel's 设置 (the only 设置 there is). The page reads and
  // writes them through these, and says it has that tab (ready), so the client's own 设置 buttons open it there.
  // The values stay in the client's settings file on this computer.
  const clientSettings = Object.freeze({
    read: () => invoke('panel_client_settings'),
    // 在设置页里开关悬浮条：写成了就记下，下一条提醒马上按新的开关走（不等下一次上报的回答）。
    write: (key, value) => invoke('panel_set_client_setting', { key: String(key), value: String(value) }).then(done => {
      if (String(key) === 'island_enabled') islandOn = String(value) === 'true'
      settingsChanged()
      return done
    }),
    ...(__UPDATES_ENABLED__ ? {
      checkUpdate: () => invoke('panel_update_check'),
      installUpdate: () => invoke('panel_update_install'),
    } : {}),
    wake: () => invoke('panel_wake_status'),
    wakeNow: () => invoke('panel_wake_check_now'),
    ready: () => invoke('panel_settings_ready'),
  })
  // Ctrl+, (⌘, on a Mac) opens that tab, as it does from the top bar: the focus is nearly always in this page,
  // which fills the window. Heard on the way back up (not captured), so a key the page took first stays its own:
  // recording a new shortcut in that tab takes every key. A page without the tab does not listen for it.
  // Not with Alt (AltGr arrives as Ctrl+Alt, and some layouts type , with it), and not a key held down.
  const panelApp = () => document.querySelector('body > .app#app')
  function isPanelSignedInVisible() {
    const app = panelApp()
    return Boolean(app && !app.hidden)
  }

  let lastZoomReady = false
  function reportZoomReady(force = false) {
    const ready = isPanelSignedInVisible()
    if (!force && lastZoomReady === ready) return
    lastZoomReady = ready
    invoke('panel_report_zoom_ready', { ready }).catch(() => {
      if (lastZoomReady === ready) lastZoomReady = null
    })
  }

  let zoomBody
  let zoomApp
  const zoomReadyObserver = new MutationObserver(watchZoomReadiness)
  function watchZoomReadiness() {
    const body = document.body
    const app = panelApp()
    if (body !== zoomBody || app !== zoomApp) {
      zoomReadyObserver.disconnect()
      zoomBody = body
      zoomApp = app
      if (body) zoomReadyObserver.observe(body, { childList: true })
      if (app) zoomReadyObserver.observe(app, { attributes: true, attributeFilter: ['hidden'] })
    }
    reportZoomReady()
  }
  watchZoomReadiness()
  if (!document.body && document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', watchZoomReadiness, { once: true })
  }
  window.addEventListener('pageshow', watchZoomReadiness)
  // Native can reset readiness at document commit or recover a cancelled load.
  window.addEventListener('shell-panel-zoom-probe', () => reportZoomReady(true))

  const isMacHost = /Macintosh|Mac OS X|MacIntel/i.test(String(window.navigator?.userAgent || window.navigator?.platform || ''))
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.altKey) return
    if ((event.ctrlKey || event.metaKey) && !event.repeat && event.key === ',') {
      event.preventDefault()
      window.dispatchEvent(new CustomEvent('zhiyuan-open-settings', { detail: 'client' }))
      return
    }
    if (!isPanelSignedInVisible()) return
    if (!(isMacHost ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return
    const { key, code, shiftKey } = event
    let action
    if (key === '+' || key === '=' || code === 'Equal' || code === 'NumpadAdd') action = 'in'
    else if (key === '-' || key === '_' || code === 'Minus' || code === 'NumpadSubtract') action = 'out'
    else if (!shiftKey && (key === '0' || code === 'Digit0' || code === 'Numpad0')) action = 'reset'
    else return
    event.preventDefault()
    event.stopImmediatePropagation()
    invoke('panel_zoom_step', { action }).catch(() => {})
  })

  const island = Object.freeze({
    get: () => invoke('panel_client_settings').then(now => now?.values?.island_enabled),
    set: on => invoke('panel_set_client_setting', { key: 'island_enabled', value: String(on === true) }).then(done => { islandOn = on === true; settingsChanged(); return done }),
  })
  const strongPoke = Object.freeze({
    sync: items => invoke('panel_sync_strong_pokes', { items: Array.isArray(items) ? items : [] }).catch(() => {}),
    preview: () => invoke('panel_preview_strong_poke').catch(() => {}),
  })
  const remindQuiet = kind => (kind === 'calls' ? quietKinds.confirm : quietKinds.personal) === true
  Object.defineProperty(window, '__zhiyuanShell', { value: Object.freeze({ version: 1, glassSettings: true, capabilities: () => ({ ...supported }), authMethods, recording, recordingCommand, downloaded, downloads, island, strongPoke, remindQuiet, get holdsReminds() { return islandOn }, handoffOpensApp: true, locate, setTheme, setAccent, handoff, reveal, openSignIn, signInWithBrowser, diagnostics, signOut, forgetSignIn, clientSettings, duty }) })
})()
