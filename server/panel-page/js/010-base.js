  // Strings and formatting (server/i18n/runtime.mjs, written in by the server when it sends the page; docs/i18n.md):
  // t(key, params) for words, fmt for dates, times, numbers, sizes, lists and sorting in the page's language, both
  // always in the language the page is in now. A node marked data-i18n="key" (or data-i18n-title, -aria-label,
  // -placeholder) is filled by the server and again on every switch; what a render function draws calls t() and is
  // drawn again by relocalize() below. Never name a local variable t or fmt: it would hide these.
  const I18N = __I18N_RUNTIME__
  const { t, fmt } = I18N
  // The same keys as the page before this one: a tab already open keeps its 30-day session across the upgrade, and
  // the client someone prefers and the replies they have already seen are not forgotten.
  const KEY = 'dazi-panel-session'
  const PREF_AGENT_KEY = 'dazi-preferred-agent'
  const PEER_OUTCOME_KEY = 'dazi-peer-outcome-v1'
  const THEME_KEY = 'zhiyuan.panel.themeMode'
  // 主题色: one of the five presets of the Dazi mark, shown on <html data-accent>. Blue when nothing was chosen. Their
  // names are said in the page's language where they are drawn (accentName).
  const ACCENT_KEY = 'zhiyuan.panel.accent'
  const ACCENTS = ['blue', 'teal', 'violet', 'olive', 'graphite']
  const isAccent = value => ACCENTS.includes(value)
  // The welcome card for someone who has not installed yet: once put away it stays away, in this browser, for this person.
  const WELCOME_KEY = 'dazi.panel.welcomeDismissed'
  const AVATAR_VERSION = '__AVATARS__'
  const REACTION_VERSION = '__REACTIONS__'
  const OWN_AVATAR = /^u-[0-9a-f]{24}$/
  // The ready-made faces, by what they stand for; their names are said in the page's language (avatarName).
  const AVATAR_LIST = ['strategist', 'copywriter', 'designer', 'director', 'photographer', 'media', 'analyst', 'engineer',
    'product', 'project', 'account', 'community', 'finance', 'people', 'research', 'lead']
  const AVATAR_IDS = new Set(AVATAR_LIST)
  const AGENTS = { doubao: 'Doubao', claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', dsh: 'DeepSeek Harness', workbuddy: 'WorkBuddy' }
  function renderOutcomeAgentTag(agent, mine) {
    if (!agent) return null
    const name = AGENT_SHORT[agent] || 'AI'
    return el('span', { class: 'msg-status', text: t(mine ? 'panel.a.dm.reportedByMine' : 'panel.a.dm.reportedBy', { name }) })
  }
  const AGENT_SHORT = { doubao: 'Doubao', claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', dsh: 'DeepSeek', workbuddy: 'WorkBuddy' }
  const SEAT_BADGE = { claude: 'CL', codex: 'CX', antigravity: 'AG', dsh: 'DS', workbuddy: 'WB' }
  const AGENT_ICON = { doubao: 'DB', claude: 'CL', codex: 'CX', antigravity: 'AG', dsh: 'DS', workbuddy: 'WB' }
  const agentIcon = agent => AGENT_ICON[agent]
    ? el('span', { class: 'agent-icon', 'aria-hidden': 'true', 'data-label': AGENT_ICON[agent] })
    : null
  const CLIENT_KEY = { doubao: 'doubao', 'claude-code': 'claude', claude: 'claude', codex: 'codex', antigravity: 'antigravity', dsh: 'dsh', 'deepseek-harness': 'dsh', workbuddy: 'workbuddy', 'workbuddy-ai': 'workbuddy' }
  const AGENT_LINKS = {
    codex: prompt => `codex://threads/new?prompt=${encodeURIComponent(prompt)}`,
    claude: prompt => `claude://code/new?q=${encodeURIComponent(prompt)}`,
    dsh: () => 'dsh://open',
    // Antigravity 2.34 起认 open?prompt=：回到首页把这句填进输入框，只填不发。更老的版本只是把应用带到前台。
    antigravity: prompt => `antigravity://open?prompt=${encodeURIComponent(prompt)}`,
    // WorkBuddy 自己的深链：开一个新任务，指令直接填好。
    workbuddy: prompt => `workbuddy://task?action=start&prompt=${encodeURIComponent(prompt)}`,
  }
  const base = /^\/app\/?$/.test(location.pathname) ? '/api/kb-projects/panel/skill-api' : location.pathname.replace(/\/app\/?$/, '')
  // Signing in happens on the home page: / on the own domain, the old /auth/login address under the long one.
  // What was typed into a card's inputs, carried over the one trip to the sign-in page a button of an app may ask for.
  const CARD_FORMS_KEY = 'dazi-panel-card-forms'
  // Only the one card, and only for the same person: whoever signs in next in this tab gets nothing of it.
  const restoreCardForm = userId => {
    try {
      const kept = JSON.parse(sessionStorage.getItem(CARD_FORMS_KEY) || 'null')
      sessionStorage.removeItem(CARD_FORMS_KEY)
      if (kept && kept.user === userId && typeof kept.message === 'string' && kept.form && typeof kept.form === 'object' && !Array.isArray(kept.form)) state.cardForms.set(kept.message, kept.form)
    } catch { /* typed again */ }
  }
  const signInUrl = /^\/app\/?$/.test(location.pathname) ? '/?panel=1' : base.startsWith('/api/ov-platform') ? '/api/ov-platform/auth/login?panel=1' : '/api/auth/login?panel=1'
  const $ = id => document.getElementById(id)

  const el = (tag, attrs = {}, ...kids) => {
    const node = document.createElement(tag)
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') node.className = v
      else if (k === 'text') node.textContent = v
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v)
      else if (v !== false && v != null) node.setAttribute(k, v === true ? '' : String(v))
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) node.append(kid)
    return node
  }

  // Inside the desktop client (it puts window.__zhiyuanShell on the page before this script runs) the session is kept
  // in localStorage as well, so reopening the client needs no new sign-in: the client's WebView storage is the app's
  // own data folder on this computer, not a browser profile shared with other sites' tabs. In an ordinary browser
  // nothing changes: the session lives in the tab only.
  const inClient = () => Boolean(window.__zhiyuanShell)
  if (inClient() && /Windows/i.test(navigator.userAgent)) document.documentElement.dataset.windowsClient = ''
  const keepSession = value => {
    try { sessionStorage.setItem(KEY, value) } catch { /* ignore */ }
    if (inClient()) try { localStorage.setItem(KEY, value) } catch { /* ignore */ }
  }
  // Both places, client or not: a copy left behind would send the client's welcome page straight back here.
  const dropSession = () => {
    try { sessionStorage.removeItem(KEY) } catch { /* ignore */ }
    try { localStorage.removeItem(KEY) } catch { /* ignore */ }
  }
  let token = null
  // Whether the page is signed in, by its own session (token) or by the browser's sign-in cookie.
  let live = false
  const auth = () => token ? { Authorization: `Bearer ${token}` } : {}
  try { token = sessionStorage.getItem(KEY) } catch { /* memory only */ }
  if (!token && inClient()) try { token = localStorage.getItem(KEY) } catch { /* memory only */ }
  const diagnosticEvents = []
  const noteDiagnosticEvent = value => { diagnosticEvents.push({ at: new Date().toISOString(), ...value }); while (diagnosticEvents.length > 200) diagnosticEvents.shift() }
  window.addEventListener('error', event => noteDiagnosticEvent({ error: String(event.error?.message || event.message || '页面错误').slice(0, 300), stack: String(event.error?.stack || '').slice(0, 500) }))
  window.addEventListener('unhandledrejection', event => noteDiagnosticEvent({ error: String(event.reason?.message || event.reason || '未处理的异步错误').slice(0, 300), stack: String(event.reason?.stack || '').slice(0, 500) }))
  window.addEventListener('online', () => noteDiagnosticEvent({ event: 'online' }))
  window.addEventListener('offline', () => noteDiagnosticEvent({ event: 'offline' }))
  document.addEventListener('visibilitychange', () => noteDiagnosticEvent({ event: document.hidden ? 'hidden' : 'visible' }))

  const loadJson = (key, fallback) => {
    try { return JSON.parse(localStorage.getItem(key) || '') || fallback } catch { return fallback }
  }
  const saveJson = (key, val) => {
    try { localStorage.setItem(key, JSON.stringify(val)) } catch { /* ignore */ }
  }

  const state = {
    inbox: [], sent: [], pendingSent: [], tasks: [], groups: [], groupDetails: new Map(), agents: {},
    current: null,
    sideFilter: 'all',
    groupViewFilter: 'all',
    laneVisibility: new Map(),
    strongPokesIncoming: [],
    strongPokesOutgoing: [],
    strongPokeCooldownUntil: 0,
    strongPokeCooldownMs: 15000,
    strongPokeClockOffset: 0,
    strongPokePickerKey: '',
    strongPokePickerPicked: new Set(),
    strongPokePickerNote: '',
    strongPokeSendingKey: '',
    strongPokeWebDismissed: new Set(),
    strongPokeWebShownIds: new Set(),
    strongPokeWebDrafts: new Map(),
    strongPokeWebCurrentId: '',
    strongPokeWebError: '',
    strongPokeWebSnoozeOpen: false,
    laneTraceGroups: new Set(),
    drawerOpen: false,
    settledOpen: false,
    sideScrollKey: '',
    sideScrollTops: new Map(),
    theme: (() => { try { return localStorage.getItem(THEME_KEY) || 'auto' } catch { return 'auto' } })(),
    accent: (() => { try { const saved = localStorage.getItem(ACCENT_KEY); return isAccent(saved) ? saved : 'blue' } catch { return 'blue' } })(),
    expandedAiCtx: new Set(),
    expandedAttach: new Set(),
    expandedTasks: new Set(),
    openProgress: new Set(),
    openReceiptKey: null,
    openReactionKey: null,
    openEmojiPickerKey: null,
    openAckEmojiKey: null,
    // The picker that is showing every face rather than the one quick row: the open picker's key, or the ack picker's.
    emojiExpandedKey: null,
    dmEmojis: [],
    emojiGroups: [],
    emojiLabels: new Map(),
    emojiArt: new Map(),
    emojiWords: new Set(),
    emojiQuick: [],
    confirmingRemoveKey: null,
    groupPinsOpen: null,
    confirmingLeaveGroupId: null,
    groupAvatarCache: new Map(),
    imageBlobCache: new Map(),
    cardForms: new Map(), cardBusy: new Set(), cardImageUrls: new Map(), appSenders: new Map(), appDrafts: new Map(),
    imageInflight: new Map(),
    failedImageKeys: new Set(),
    lightbox: { items: [], index: 0, actualSize: false, reqSeq: 0 },
    replyingKey: null,
    replyingMode: 'done',
    handoffs: new Map(),
    addingAssigneeKey: null,
    addAssigneeIds: new Set(),
    addAssigneeFilter: '',
    wbDrafts: new Map(),
    reportTrays: new Map(),
    reportReqIds: new Map(),
    reportAttachOpenKey: null,
    submittingKeys: new Set(),
    peerHistoryLoaded: new Set(), dmHistory: new Map(),
    prunedDmIds: new Set(),
    dialogSubmitting: false,
    editingGroupId: null,
    editingGroupField: null,
    editingGroupDraft: '',
    drawerAvatarMenuGroupId: null,
    addingMemberGroupId: null,
    memberCandidates: [],
    groupHandedLocal: new Map(), goalHandedLocal: new Map(),
    groupGoals: new Map(), groupGoalAt: new Map(), goalJoinAsked: new Map(), goalsOff: false, openTaskLines: new Set(), seatAskIndex: new Map(), seatCallsReporting: new Set(),
    groupRefreshSeq: new Map(),
    groupMutationEpoch: new Map(),
    renderedGroupLatest: new Map(),
    composerDrafts: new Map(),
    peerOutcomes: loadJson(PEER_OUTCOME_KEY, {}),
    files: [], failed: [], roots: [], picked: null, mode: 'tree',
    kbSpaceId: '',
    kbOpen: new Set(), kbShown: new Map(), kbSearch: null,
    kbDirCache: new Map(),
    kbVisibleItems: [],
    kbFocusIdx: 0,
    kbSelectedKey: '',
    kbDoc: null,
    kbDocLoading: false,
    kbDocError: '',
    kbEditing: null,
    kbClassifying: false,
    kbClassifyDraft: '',
    kbClassifyGroup: '',
    kbClassifySaving: false,
    kbTagged: null, // 刚改过分类或来源的那条：比它早发出去的读取，回来的是旧的
    kbLockTipOpen: false,
    // How an entry kept with a web page as its original is shown: 'original' (the page itself) or 'text' (what is
    // searched). The person's last choice holds for the next such entry.
    kbView: 'original',
    // The open entry, once the person chose a view on it: an entry whose text was changed opens on the text otherwise.
    kbViewFor: '',
    kbPreview: null,
    kbMobileDetail: false,
    kbReqSeq: 0,
    draft: null, dialogMode: 'dm', groupKindDraft: 'topic',
    composerPicker: false, composerMentionOpen: false, mentionFilter: '', mentionIndex: 0,
    selfAgent: '', groupsOn: false, seen: null,
    filesLoaded: false, myFiles: 'none', detailTarget: '', composerTarget: '',
    me: null, myAgent: null, projects: [], onboarding: false, welcomeDismissed: false, installGuide: false, guideReturn: null, agentJustConnected: false, readHold: null, autoPicked: false, settingsTab: 'projects', settingsProjectId: '', settingsLoading: false,
    directory: null, directoryLoaded: false, selectedPeople: [],
    fileLimits: { maxBytes: 50 * 1024 * 1024, singleMaxBytes: 50 * 1024 * 1024, largeUploads: false },
    conflictsAvailable: false,
    conflictsHasAny: false,
    conflictsOpen: [],
    conflictsAll: null,
    conflictsTab: 'open',
    conflictsLoading: false,
    conflictsPageLimit: 20,
    conflictsById: new Map(),
    conflictDrafts: new Map(),
    expandedConflictCards: new Set(),
    expandedConflictQuotes: new Set(),
    expandedConflictListIds: new Set(),
    conflictEventSynced: new Set(),
  }

  const ACTIVE_TASK_STATES = new Set(['unread', 'read', 'working'])
  let FILE_MAX = 50 * 1024 * 1024
  const canWriteGroup = group => Boolean(group && !group.archived && group.canPost !== false)

  const makeRequestId = () => (typeof crypto !== 'undefined' && crypto.randomUUID)
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

  const resolveRequestId = (prev, fingerprint) => (prev && prev.fingerprint === fingerprint && prev.requestId)
    ? prev
    : { fingerprint, requestId: makeRequestId() }

  function showGlass(value) {
    const presets = { soft: 0, regular: 50, clear: 100 }
    const level = /^\d{1,3}$/.test(value) ? Math.min(100, Number(value)) : (presets[value] ?? 50)
    const root = document.documentElement
    root.dataset.glass = String(level)
    root.style.setProperty('--glass-alpha', String(1 - level * .0028))
    root.style.setProperty('--glass-strength', level === 0 ? '0px' : (20 - level * .14) + 'px')
  }
  try { showGlass(localStorage.getItem('dazi.glass')) } catch { showGlass('regular') }

  function applyTheme(next) {
    state.theme = next
    document.documentElement.setAttribute('data-theme', next)
    try { localStorage.setItem(THEME_KEY, next) } catch { /* ignore */ }
  }
  applyTheme(state.theme)

  function applyAccent(next) {
    if (!isAccent(next)) return
    state.accent = next
    document.documentElement.setAttribute('data-accent', next)
    try { localStorage.setItem(ACCENT_KEY, next) } catch { /* ignore */ }
  }
  applyAccent(state.accent)
  // The desktop client changed it in its own settings: shown here at once, and in the settings if they are open.
  window.addEventListener('zhiyuan-set-accent', event => {
    if (!isAccent(event.detail) || event.detail === state.accent) return
    applyAccent(event.detail)
    if (document.querySelector('.accent-pick')) renderSettings('preferences')
  })

  function toggleTheme() {
    const cur = document.documentElement.getAttribute('data-theme') || state.theme
    const isDarkNow = cur === 'dark' || (cur === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches)
    applyTheme(isDarkNow ? 'light' : 'dark')
  }

  class Expired extends Error {}
  async function api(path, { method = 'GET', body, raw = false, signal, keepalive = false } = {}) {
    const started = performance.now(), requestMethod = String(method).toUpperCase(), requestPath = String(path).split('?')[0]
    const finished = (status, error) => noteDiagnosticEvent({ method: requestMethod, path: requestPath, status, ms: Math.max(0, Math.round(performance.now() - started)), ...(error ? { error: String(error).slice(0, 200) } : {}) })
    let response
    try {
      response = await fetch(`${base}/api/${path}`, {
        method, signal, keepalive,
        // A file kept in object storage is not sent through Dazi: asked this way, its signed address comes back instead.
        headers: { ...auth(), 'X-Dazi-Lang': I18N.locale, ...(raw ? { 'X-Dazi-Link': '1' } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
        credentials: 'same-origin',
        body: body ? JSON.stringify(body) : undefined,
        cache: 'no-store',
      })
    } catch (netErr) {
      finished(0, netErr?.message || '网络连接中断')
      throw Object.assign(new Error(t('panel.a.request.offline')), { status: 0, code: 'NETWORK_ERROR', transient: true, cause: netErr })
    }
    if (response.status === 401) { finished(response.status); throw new Expired() }
    // What the server said is shown as it came (in the page's language already); when it said nothing, the page's own
    // words, marked `unsaid` so that a caller with better words of its own can tell.
    if (raw) {
      if (!response.ok) {
        const data = await response.json().catch(() => ({}))
        const code = data.code || ''
        finished(response.status, data.error)
        throw Object.assign(new Error(data.error || ([502, 503, 504].includes(response.status) ? t('panel.a.request.gateway') : t('panel.a.request.downloadFailed'))), { status: response.status, code, transient: response.status >= 500 && code !== 'GROUP_UNAVAILABLE', unsaid: !data.error, details: data.details })
      }
      if (response.headers.get('x-dazi-file-link') === '1') {
        // Fetched from the bucket itself, with no credential of ours going along; the caller gets that answer as if from Dazi.
        const link = await response.json().catch(() => ({}))
        let stored
        try { stored = await fetch(link.url, { cache: 'no-store', credentials: 'omit' }) } catch (netErr) {
          finished(0, netErr?.message || '对象存储连不上')
          throw Object.assign(new Error(t('panel.a.request.storageOffline')), { status: 0, code: 'NETWORK_ERROR', transient: true, cause: netErr })
        }
        finished(stored.status)
        if (!stored.ok) throw Object.assign(new Error(t(stored.status === 403 ? 'panel.a.request.linkExpired' : 'panel.a.request.storageUnavailable')), { status: stored.status, transient: stored.status >= 500 })
        return stored
      }
      finished(response.status)
      return response
    }
    const data = await response.json().catch(() => ({}))
    if (!response.ok) {
      const code = data.code || ''
      finished(response.status, data.error)
      throw Object.assign(new Error(data.error || ([502, 503, 504].includes(response.status) ? t('panel.a.request.gateway') : t('panel.a.state.notDone'))), { status: response.status, code, transient: response.status >= 500 && code !== 'GROUP_UNAVAILABLE', unsaid: !data.error, details: data.details, cooldownUntil: data.cooldownUntil })
    }
    finished(response.status)
    return data
  }

  async function loadFileLimits() {
    try {
      const limits = await api('messages/files/limits')
      state.fileLimits = { maxBytes: Number(limits.maxBytes) || 50 * 1024 * 1024, singleMaxBytes: Number(limits.singleMaxBytes) || 50 * 1024 * 1024, largeUploads: Boolean(limits.largeUploads), largeFrom: Number(limits.largeFrom) || 20 * 1024 * 1024 }
    } catch { return }
    FILE_MAX = state.fileLimits.maxBytes
    document.querySelectorAll('[data-attach-limit]').forEach(node => { node.textContent = attachLimitText(node.dataset.shared === 'true', node.dataset.currentMessage === 'true') })
  }
  const attachLimitText = (shared, currentMessage = false) => [t(currentMessage ? 'panel.a.attach.limitCurrent' : 'panel.a.attach.limit', { size: fmt.bytes(FILE_MAX) }), shared ? t('panel.a.attach.sharedRead') : ''].filter(Boolean).join(' · ')

  function fetchGroupDetail(groupId, params = {}) {
    const search = new URLSearchParams({ peek: '1' })
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') search.set(k, String(v))
    }
    return api(`groups/${encodeURIComponent(groupId)}?${search.toString()}`)
  }

  function gate(text) {
    dropAllStickyReminds(true)
    if ($('lane-reader')?.open) $('lane-reader').close()
    token = null
    live = false
    dropSession()
    $('app').hidden = true; $('gate').hidden = false
    $('gate-title').textContent = text === t('panel.c.session.signedOut') ? t('panel.a.gate.bye')
      : [t('panel.c.common.sessionExpired'), t('panel.c.session.expired')].includes(text) ? t('panel.a.gate.expired') : t('panel.a.gate.again')
    if (text) $('gate-text').textContent = text
  }
  // In the desktop client signing in happens on its welcome page, not on the web home page.
  const signInPage = () => inClient() ? '/client' : signInUrl
  $('gate-login').addEventListener('click', () => location.replace(signInPage()))

  const SVG = 'http://www.w3.org/2000/svg'
  const svgNode = (tag, attrs) => {
    const node = document.createElementNS(SVG, tag)
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v))
    return node
  }
  const ICONS = {
    search: ['c11 11 6.8', 'M20 20l-3.6-3.6'],
    plus: ['M12 5v14', 'M5 12h14'],
    up: ['M12 19V5', 'M6 11l6-6 6 6'],
    down: ['M12 4v11', 'M7.5 10.5 12 15l4.5-4.5', 'M5 19h14'],
    x: ['M18 6 6 18', 'M6 6l12 12'],
    back: ['M15 18l-6-6 6-6'],
    file: ['M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z', 'M14 3v5h5'],
    book: ['M4 5.5A2.5 2.5 0 0 1 6.5 3H19v16H6.5A2.5 2.5 0 0 0 4 21.5z', 'M6.5 17H19'],
    tasks: ['M4 7l1.8 1.8L9 5.5', 'M4 15l1.8 1.8L9 13.5', 'M12.5 7H20', 'M12.5 15H20'],
    folder: ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'],
    upload: ['M12 15V4', 'M7.5 8.5 12 4l4.5 4.5', 'M4 17v1a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-1'],
    check: ['M5 12.5l4.2 4.2L19 7'],
    reply: ['M9 14 4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5V19'],
    sidebar: ['M4 5h16a1.5 1.5 0 0 1 1.5 1.5v11A1.5 1.5 0 0 1 20 19H4a1.5 1.5 0 0 1-1.5-1.5v-11A1.5 1.5 0 0 1 4 5z', 'M9 5v14'],
    drawer: ['M4 5h16a1.5 1.5 0 0 1 1.5 1.5v11A1.5 1.5 0 0 1 20 19H4a1.5 1.5 0 0 1-1.5-1.5v-11A1.5 1.5 0 0 1 4 5z', 'M15 5v14'],
    menu: ['M4 7h16', 'M4 12h16', 'M4 17h16'],
    settings: ['c12 12 3.1', 'M12 2.8v2.1', 'M12 19.1v2.1', 'M2.8 12h2.1', 'M19.1 12h2.1', 'M5.5 5.5l1.5 1.5', 'M17 17l1.5 1.5', 'M5.5 18.5L7 17', 'M17 7l1.5-1.5'],
    at: ['c12 12 4', 'M16 8v5a2 2 0 0 0 4 0v-1a8 8 0 1 0-3.2 6.4'],
    spark: ['M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z'],
    smile: ['c12 12 9', 'M8.5 14.5s1.3 1.8 3.5 1.8 3.5-1.8 3.5-1.8', 'M9 9.5h.01', 'M15 9.5h.01'],
    copy: ['M9 9h9a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z', 'M5 15H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1'],
    pat: ['c12 12 2.6', 'M8.2 8.2a5.4 5.4 0 0 1 7.6 0', 'M5.6 5.6a9 9 0 0 1 12.8 0'],
    undo: ['M9 14 4 9l5-5', 'M4 9h10a6 6 0 0 1 0 12h-3'],
    moon: ['M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z'],
    swap: ['M7 10l5-5 5 5', 'M17 14l-5 5-5-5'],
    settle: ['c12 12 8.5', 'M8.5 12h7'],
    image: ['M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z', 'c8.5 8.5 1.5', 'M20 15l-4.5-4.5L6 20'],
    chevLeft: ['M15 18l-6-6 6-6'],
    chevRight: ['M9 18l6-6-6-6'],
    external: ['M14 4h6v6', 'M10 14L20 4', 'M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5'],
    zoomIn: ['c11 11 6.8', 'M20 20l-3.6-3.6', 'M11 8v6', 'M8 11h6'],
    fit: ['M4 9V5h4', 'M20 9V5h-4', 'M4 15v4h4', 'M20 15v4h-4'],
    edit: ['M12 20h9', 'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z'],
    lock: ['M5 11h14v9a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1z', 'M8 11V7a4 4 0 0 1 8 0v4'],
    tag: ['M20.6 13.4l-7.2 7.2a2 2 0 0 1-2.8 0L3 13V4h9l8.6 8.6a2 2 0 0 1 0 2.8z', 'c7.5 7.5 1'],
    trash: ['M4 7h16', 'M10 11v6', 'M14 11v6', 'M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12', 'M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3'],
    refresh: ['M21 4v6h-6', 'M20.5 15a9 9 0 1 1-2.1-8.4L21 10'],
    vote: ['M4 13.5h16V20H4z', 'M8 9.2l2.6 2.6L16.2 6.2'],
    announcement: ['M3 9h5l11-5v16L8 15H3z', 'M8 9v6', 'M5 15l1.5 5h3L8 15', 'M21 10v4'],
    conflict: ['M12 3v18', 'M5 8h14', 'M7 8l-2.5 5.5a3 3 0 0 0 5 0L7 8z', 'M17 8l-2.5 5.5a3 3 0 0 0 5 0L17 8z'],
  }
  function icon(name, px = 16) {
    const svg = svgNode('svg', { viewBox: '0 0 24 24', width: px, height: px, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.75, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'ico' })
    for (const part of ICONS[name] || []) {
      if (part.startsWith('c')) {
        const [cx, cy, r] = part.slice(1).split(' ')
        svg.append(svgNode('circle', { cx, cy, r }))
      } else svg.append(svgNode('path', { d: part }))
    }
    return svg
  }

  // The page this tab loaded, as the server named it. When the server starts handing out another one, a card in the
  // corner says so and what changed; the reload is the person's to make (a half-written message is not thrown away).
  const PANEL_VERSION = '__PANEL_VERSION__'
  const SEEN_NEWS = 'dazi-news-seen'
  const newsPlatform = () => !inClient() ? 'web' : window.__zhiyuanMac ? 'mac' : 'win'
  const visibleNews = items => items.filter(item => !item.platforms || item.platforms.includes(newsPlatform()))
  const news = { seen: '', seenHistory: null, cloudSeen: null, pending: null }
  function rowsAfterNews(releases, seen, checkpoint) {
    // During a rolling deployment an older build can answer twice, including on the same day.
    const stop = releases.findIndex(row => row.id === seen || checkpoint?.ids.includes(row.id) ||
      (row.at || row.date) < (checkpoint?.at || checkpoint?.date))
    return stop < 0 ? releases : releases.slice(0, stop)
  }
  function newsCheckpoint(id, releases) {
    const index = releases.findIndex(row => row.id === id)
    return index < 0 ? null : { ids: releases.slice(index).map(row => row.id), at: releases[index].at || releases[index].date }
  }
  const accountNewsKey = () => SEEN_NEWS + ':' + state.me.id
  function readNewsCursor() {
    try {
      const legacy = loadJson(SEEN_NEWS + '-history', null)
      const local = loadJson(accountNewsKey(), null)
      if (local) {
        news.seen = local.ids[0]
        news.seenHistory = local
      } else if (!legacy?.owner || legacy.owner === state.me.id) {
        news.seen = localStorage.getItem(SEEN_NEWS) || ''
        if (news.seen) saveNewsCursor(news.seen, legacy?.ids?.[0] === news.seen ? legacy : { ids: [news.seen] })
      }
    } catch { /* private storage */ }
  }
  function saveNewsCursor(id, checkpoint) {
    news.seen = id
    news.seenHistory = { ...checkpoint, owner: state.me.id }
    try {
      saveJson(accountNewsKey(), news.seenHistory)
      localStorage.setItem(SEEN_NEWS, id)
      saveJson(SEEN_NEWS + '-history', news.seenHistory)
    } catch { /* This page still remembers. */ }
  }
  function advanceLocalNews(id, releases) {
    if (!id || id === news.seen || !rowsAfterNews(releases, news.seen, news.seenHistory).some(row => row.id === id)) return false
    saveNewsCursor(id, newsCheckpoint(id, releases))
    return true
  }
  // Bound this optional settings request so a stalled connection cannot hold up change polling.
  const newsSignal = () => AbortSignal.timeout?.(3000)
  async function uploadNewsCursor(releases) {
    const submitted = news.seen
    try {
      const { seen } = await api('settings/news-seen', { method: 'PUT', body: { seen: submitted }, keepalive: true, signal: newsSignal() })
      // A newer page may have written first. Ignore responses overtaken by another local action.
      if (!seen || news.seen !== submitted) return
      news.cloudSeen = seen
      if (seen !== submitted) saveNewsCursor(seen, newsCheckpoint(seen, releases) || { ids: [seen, ...(news.seenHistory?.ids || [submitted])] })
    } catch { /* The local cursor remains usable offline. */ }
  }
  async function syncNewsCursor(releases, opened = false) {
    let readCloud = false
    try {
      const { seen } = await api('settings/news-seen', { signal: newsSignal() })
      news.cloudSeen = seen
      readCloud = true
    } catch { /* A prior read may still cover this batch. */ }
    const remote = news.cloudSeen
    let history = releases
    // The open page and the changes endpoint each carry only 30 rows and may come from different builds.
    if (readCloud && [remote, news.seen].some(id => id && !releases.some(row => row.id === id))) {
      try {
        const full = (await api('news-history', { signal: newsSignal() })).releases
        if (Array.isArray(full) && releases.every(row => full.some(entry => entry.id === row.id))) history = full
      } catch { /* PUT can also compare cursors that this build cannot order. */ }
    }
    const canRankLocal = !news.seen || history.some(row => row.id === news.seen) || Boolean(news.seenHistory?.at || news.seenHistory?.date)
    if (canRankLocal) advanceLocalNews(remote, history)
    // Opening an installed build acknowledges it. Polling only initializes a missing cursor.
    if ((opened || !news.seen) && canRankLocal) advanceLocalNews(releases[0]?.id, history)
    if (readCloud && news.seen && news.seen !== remote) await uploadNewsCursor(history)
  }
  let pendingNewsWrite
  function markPendingNews() {
    const pending = news.pending
    if (pending && advanceLocalNews(pending.rows[0]?.id, pending.releases)) pendingNewsWrite = uploadNewsCursor(pending.releases)
    return pendingNewsWrite
  }
  function summarizeNews(rows) {
    const items = new Map()
    let fixes = 0
    for (const row of rows) {
      const visible = visibleNews(row.items)
      if (row.level === 'fix') fixes += row.items.length ? visible.length : 1
      if (row.level === 'feature') for (const item of visible) if (!items.has(updateNoteText(item.text))) items.set(updateNoteText(item.text), item)
    }
    return { items: [...items.values()], fixes }
  }

  let deferredNews
  function startNews() {
    readNewsCursor()
    const installed = JSON.parse($('installed-news')?.textContent?.startsWith('[') ? $('installed-news').textContent : '[]')
    if (installed.length) return syncNewsCursor(installed, true)
  }
  async function pollNews(panel) {
    if (!panel?.releases?.length || panel.releases[0].id === 'before-2026-12-09') return noticeUpdate(panel)
    if (!panel.version || panel.version === PANEL_VERSION || newerSeen !== panel.version) {
      newerSeen = panel.version === PANEL_VERSION ? '' : panel.version
      return
    }
    const releases = panel.releases
    await syncNewsCursor(releases)
    const rows = rowsAfterNews(releases, news.seen, news.seenHistory)
    const { items, fixes } = summarizeNews(rows)
    if (!items.length && !fixes) {
      if (updateShown?.version === panel.version) { $('update-notice')?.remove(); updateShown = null }
      deferNews(panel, panel.version)
      return
    }
    news.pending = { rows, releases }
    if (updateDismissed !== panel.version && !$('update-notice')) drawUpdateNotice({ ...panel, items, fixes }, panel.version)
  }
  function deferNews(panel, version) {
    deferredNews = { panel, version }
    const pill = $('news-pill')
    pill.hidden = false
    pill.textContent = t('panel.c.news.update')
    pill.onclick = () => { if (!$('update-notice')) drawUpdateNotice(deferredNews.panel, deferredNews.version) }
  }
  let newerSeen = '', updateDismissed = ''
  function noticeUpdate(panel) {
    const version = String(panel?.version || '')
    if (!version || PANEL_VERSION.startsWith('__') || version === PANEL_VERSION) { newerSeen = ''; return }
    // During a release two servers answer in turn for a moment: only a version heard twice running counts.
    if (newerSeen !== version) { newerSeen = version; return }
    if (updateDismissed === version || $('update-notice')) return
    drawUpdateNotice(panel, version)
  }
  // The card itself, drawn again in the other language while it is up. Each line of what changed comes in both
  // languages ({ "zh-CN": …, "en": … }, skill-assets/panel-news.json); a plain line is shown as it is.
  let updateShown = null
  const updateNoteText = note => note && typeof note === 'object' ? String(note[I18N.locale] || note.en || note['zh-CN'] || '') : String(note ?? '')
  function drawUpdateNotice(panel, version) {
    const notes = panel.items ? panel.items.map(item => [updateNoteText(item.where), updateNoteText(item.text)].filter(Boolean).join(' · ')) : (Array.isArray(panel.notes) ? panel.notes : []).map(updateNoteText).filter(Boolean).slice(0, 5)
    if (panel.fixes) notes.push(t('panel.c.news.fixes', { n: panel.fixes }))
    const card = el('div', { id: 'update-notice', class: 'update-notice', role: 'status' },
      el('strong', { text: t('panel.c.news.title') }),
      notes.length ? el('ul', {}, ...notes.map(note => el('li', { text: note }))) : el('ul', {}, el('li', { text: t('panel.c.news.reloadToApply') })),
      el('div', { class: 'row' },
        el('button', { type: 'button', text: t('panel.c.news.later'), onclick: () => { updateDismissed = version; updateShown = null; card.remove(); deferNews(panel, version); markPendingNews() } }),
        el('button', { type: 'button', class: 'primary', text: t('panel.c.news.reload'), onclick: async () => { await markPendingNews(); location.reload() } })))
    updateShown = { panel, version }
    $('notify-offer')?.remove()
    document.body.append(card)
  }
  I18N.onChange(() => {
    const up = $('update-notice')
    if (!up || !updateShown) return
    up.remove()
    drawUpdateNotice(updateShown.panel, updateShown.version)
  })
