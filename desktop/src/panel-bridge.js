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
  // <html data-theme>. The shell is told which of the two it shows, whenever that changes; and when the theme is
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
    // The same theme is not reported twice, except when the system switched: then the shell checks itself again.
    if (theme === toldTheme && !again) return
    toldTheme = theme
    // A report the shell did not take (it can be too early while the page is still loading) is said again later.
    invoke('panel_report_theme', { theme }).catch(() => { if (toldTheme === theme) toldTheme = '' })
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
  // one the page brings. So the watch is put on whichever <html> is the document's now, each time it is looked at.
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
  setInterval(watchTheme, 5000)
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

  const seen = { direct: null, groups: null, agents: {} }
  const supported = { messages: false, groups: false, handoff: false }
  const requested = { messages: 0, groups: 0 }, applied = { messages: 0, groups: 0 }
  let entries = []

  function directEntries() {
    return (seen.direct || [])
      .filter(m => m && typeof m.id === 'string' && ITEM_ID.test(m.id) && !m.read && !m.mine && !m.toSelf && !m.pat)
      .sort((a, b) => (+new Date(b.sentAt) || 0) - (+new Date(a.sentAt) || 0))
      .map(m => ({
        at: +new Date(m.sentAt) || 0,
        item: { id: m.id, from: cut(m.from, MAX_NAME), preview: snippet(m.body), confirm: Array.isArray(m.risk) && m.risk.length > 0, kind: 'direct', at: Math.max(0, Math.floor(+new Date(m.sentAt) || 0)) },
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
      return [{
        at,
        item: { id, from: cut(g.name, MAX_NAME), preview, confirm: calls > 0, kind, at: Math.max(0, Math.floor(at)) },
        names: [g.name].filter(Boolean),
        groupId: g.id,
        thread: useRemind && typeof g.remind.thread === 'string' ? g.remind.thread : '',
        askId: useRemind && typeof g.remind.askId === 'string' ? g.remind.askId : '',
        messageId: useRemind && typeof g.remind.messageId === 'string' ? g.remind.messageId : '',
        seq: useRemind && Number(g.remind.seq) > 0 ? Math.floor(Number(g.remind.seq)) : 0,
      }]
    })
  }

  function report() {
    if (!seen.direct && !seen.groups) return
    // Newest first, whatever it is; the floating bar shows the first three.
    const all = [...directEntries(), ...groupEntries()].sort((a, b) => b.at - a.at)
    entries = all.slice(0, MAX_ITEMS)
    invoke('panel_report_inbox', { count: all.length, items: entries.map(e => e.item) }).catch(() => {})
  }

  let pending = 0
  const reportSoon = () => { clearTimeout(pending); pending = setTimeout(report, 300) }

  // Which of the panel's own requests this is, from its address alone.
  function kindOf(input, init) {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
    if (!raw) return ''
    const url = new URL(raw, location.href)
    if (url.origin !== location.origin) return ''
    const method = String(init?.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase()
    if (method !== 'GET') return ''
    if (/\/api\/messages$/.test(url.pathname) && !url.search) return 'messages'
    if (/\/api\/groups$/.test(url.pathname)) return 'groups'
    return ''
  }

  window.addEventListener('dazi-bridge-labels', e => {
    if (typeof e.detail?.message === 'string' && typeof e.detail?.login === 'string') labels = e.detail
  })

  function takeIn(kind, data) {
    if (!data || typeof data !== 'object') return
    if (kind === 'messages' && Array.isArray(data.inbox)) {
      supported.messages = true
      seen.direct = data.inbox
      seen.agents = data.agents && typeof data.agents === 'object' ? data.agents : {}
    } else if (kind === 'groups' && !data.transientError) {
      supported.groups = data.available !== false && Array.isArray(data.groups)
      seen.groups = data.available === false || !Array.isArray(data.groups) ? [] : data.groups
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
          takeIn(kind, data)
        }).catch(() => {})
      }).catch(() => {})
    }
    return answer
  }

  // The latest picture again every 30 seconds, so the shell's number is right even if one report was lost.
  setInterval(report, RESEND_MS)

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
    write: (key, value) => invoke('panel_set_client_setting', { key: String(key), value: String(value) }),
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
  document.addEventListener('keydown', event => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.repeat || event.key !== ',' || event.defaultPrevented || event.isComposing) return
    event.preventDefault()
    window.dispatchEvent(new CustomEvent('zhiyuan-open-settings', { detail: 'client' }))
  })
  Object.defineProperty(window, '__zhiyuanShell', { value: Object.freeze({ version: 1, glassSettings: true, capabilities: () => ({ ...supported }), authMethods, locate, setTheme, setAccent, handoff, reveal, openSignIn, signInWithBrowser, diagnostics, signOut, forgetSignIn, clientSettings, duty }) })
})()
