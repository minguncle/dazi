
  async function watchChanges() {
    let stamp = ''
    while (live) {
      // A page out of sight keeps listening: its tab is where it says that something came in.
      try {
        const data = await api(`changes?since=${encodeURIComponent(stamp)}`)
        if (stamp && data.changed) await guard(loadMessages)(true)
        if (data.membership && state.membership && data.membership !== state.membership) await guard(refreshProjects)()
        stamp = data.stamp
        await pollNews(data.panel)
      } catch (err) {
        if (err instanceof Expired) return gate(t('panel.c.common.sessionExpired'))
        await new Promise(r => setTimeout(r, 8000))
      }
    }
  }

  // Added to a project, taken out of one or given another role while the page is open: the server's version of the
  // project list moved, so the list is read again and the knowledge base shows it, without a reload.
  async function refreshProjects() {
    applyMe(await api('me'))
    if ($('files')?.classList.contains('on')) renderKbExplorer()
  }

  function applyMe(me) {
    state.me = me.user
    state.membership = me.membership || ''
    restoreCardForm(me.user?.id)
    state.agentPrefs = me.agentPrefs || null
    state.myAgent = me.agent || { name: '', named: false, avatar: 'lead', bio: '', clients: [] }
    state.projects = me.projects || []
    state.onboarding = me.onboarding === undefined ? !(state.myAgent.clients || []).length : Boolean(me.onboarding)
    state.welcomeDismissed = readWelcomeDismissed()
    // A personal space is named where it is drawn, in the page's language (spaceNameOf); here it keeps its stored name.
    state.roots = state.projects.map(p => ({ root: true, project: p.id, name: p.name, personal: p.personal, role: p.role, isDir: true }))
    renderMyAgent()
    // The person's own language (docs/i18n.md): a page sent before it knew who was looking (a session of the tab's
    // own, the desktop client) turns to it now; "follow the browser" keeps the language the page came in.
    if (me.locale === 'zh-CN' || me.locale === 'en') I18N.setLocale(me.locale, { setting: me.locale })
    else if (me.locale === 'auto') I18N.setLocale(I18N.locale, { setting: 'auto' })
  }

  // Settings › 语言: kept with the account and in this browser, then the whole page in that language. Not kept
  // (offline, an older server): the page changes all the same, and says so in the language just picked.
  async function chooseLanguage(value) {
    let answer, kept = true
    try { answer = await api('preferences', { method: 'PUT', body: { locale: value } }) } catch (error) {
      if (error instanceof Expired) return gate(t('panel.c.common.sessionExpired'))
      answer = { locale: value, resolved: I18N.resolve(value) }
      kept = false
    }
    if (!I18N.setLocale(answer.resolved, { setting: answer.locale })) renderSettings('preferences')
    if (!kept) toast(t('common.lang.saveFailed'), 'warn')
  }
  // The page in another language: what is on screen is drawn again from state, the way a refresh draws it, so a draft
  // being typed, the open conversation and where each list is scrolled to stay as they were. Marked nodes the runtime
  // has filled already. A part of the page that keeps its own drawing (a dialog that is open) listens with
  // I18N.onChange itself.
  function relocalize() {
    if (!live) return
    const focused = document.activeElement, focusId = focused?.id || ''
    const from = focused?.selectionStart, to = focused?.selectionEnd
    // The composer is made anew only when its conversation changes: asked for here, its text kept with the draft.
    const typing = $('conversation-input')
    if (typing && state.composerTarget && state.composerDrafts.has(state.composerTarget)) state.composerDrafts.get(state.composerTarget).text = typing.value
    state.composerTarget = ''
    renderMyAgent()
    renderList()
    renderDetail()
    if ($('settings')?.classList.contains('on')) renderSettings(state.settingsTab)
    if ($('files')?.classList.contains('on')) renderKbStudio()
    if ($('directory')?.classList.contains('on')) renderDirectory()
    syncNotifyMenu()
    if (focusId && focused && !focused.isConnected) {
      const again = $(focusId)
      again?.focus({ preventScroll: true })
      try { if (typeof from === 'number') again?.setSelectionRange(from, to) } catch { /* not every field keeps a selection */ }
    }
  }
  I18N.onChange(relocalize)

  async function start() {
    const ticket = /[#&]t=([^&]+)/.exec(location.hash)?.[1]
    // A link straight to one decision (an agent's card points at one whose options have pictures), with or without a
    // ticket: remembered in this tab, so it is still opened after a sign-in has taken the page elsewhere and back.
    const askedDecision = decisionInLink(location.hash)
    if (askedDecision) rememberDecisionToOpen(askedDecision)
    // A notice from 值守 links here with #duty: remembered the same way, and opened once the page is up.
    const askedDuty = dutyInLink(location.hash)
    if (askedDuty) rememberDutyToOpen()
    if (ticket || askedDecision || askedDuty) history.replaceState(null, '', location.pathname)
    if (ticket) {
      try {
        const res = await fetch(`${base}/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }), cache: 'no-store' })
        if (!res.ok) return gate(t('panel.c.session.linkUsed'))
        token = (await res.json()).token
        keepSession(token)
      } catch { return gate(t('panel.c.session.linkUsed')) }
    }
    // The desktop client keeps a session of its own and signs in on its welcome page.
    if (!token && inClient()) return location.replace(signInPage())
    let me
    try { me = await api('me') } catch (err) {
      // Not signed in in this browser either: to the sign-in page, which comes back here.
      if (err instanceof Expired && !token) return location.replace(signInPage())
      // The client reopened with a session that has since ended: forget it and go back to its welcome page, which
      // then finds nothing kept and stays put.
      if (err instanceof Expired && inClient()) { token = null; dropSession(); return location.replace('/client') }
      return gate(err instanceof Expired ? t('panel.c.session.expired') : t('panel.c.session.connectFailed', { error: err.message }))
    }
    live = true
    applyMe(me)
    loadFileLimits()
    const dutyKnown = refreshDuty()
    $('app').hidden = false
    // On a phone the list comes first; someone new sees the welcome card first, and the list is one tap back.
    if (welcomeWanted() && window.innerWidth <= 860) $('app').classList.add('show-main')
    await guard(loadMessages)()
    const decisionToOpen = takeDecisionToOpen()
    if (decisionToOpen && state.decisionsOn) openDecision(decisionToOpen)
    if (takeDutyToOpen()) { await dutyKnown; openDutyRecord() }
    syncNotifyMenu()
    setTimeout(offerNotify, 2500)
    // A slow refresh stays as a safety net in case waiting on the server keeps failing; a tab shown again catches up.
    setInterval(() => { if (live && !document.hidden) guard(loadMessages)(true) }, 120000)
    // Asked only while someone without an AI assistant is looking at the way to install one, to say when it connects.
    setInterval(async () => {
      if (!live || document.hidden || !state.onboarding || !(welcomeWanted() || state.installGuide)) return
      try {
        applyMe(await api('me'))
        if (!state.onboarding) {
          state.agentJustConnected = true
          toast(t('panel.c.connected.title'))
          renderDetail(); renderList()
        }
      } catch (error) { if (error instanceof Expired) gate(t('panel.c.common.sessionExpired')) }
    }, 5000)
    document.addEventListener('visibilitychange', () => {
      if (!live || document.hidden) return
      if (state.current?.startsWith('group:')) maybeMarkGroupRead(state.current.slice(6))
      guard(loadMessages)(true)
    })
    await startNews()
    watchChanges()
  }
