  async function renderSettings(tab = state.settingsTab) {
    const draw = ++settingsDraw, stale = () => draw !== settingsDraw
    state.settingsTab = tab
    // Another tab: the 客户端 tab's shortcut is no longer being recorded, nor its update looked for.
    if (tab !== 'client') { clientShortcutRecording = false; clearTimeout(clientUpdateWatch) }
    document.querySelectorAll('[data-settings-tab]').forEach(button => button.setAttribute('aria-selected', String(button.dataset.settingsTab === tab)))
    const host = $('settings-content')
    if (!host) return
    const topTab = tab === 'client' ? 'preferences' : tab === 'help' ? 'account' : tab
    for (const button of $('settings-tabs').querySelectorAll('[role=tab]')) {
      button.setAttribute('aria-selected', String(button.dataset.settingsTab === topTab))
    }
    if (tab === 'help') {
      const helpRow = (title, detail, action) => el('button', { type: 'button', class: 'settings-help-row', onclick: action }, el('span', { class: 'settings-row-main' }, el('strong', { text: title }), el('span', { text: detail })), icon('chevRight', 14))
      host.replaceChildren(
        helpRow(t('panel.c.help.install'), t('panel.c.help.installHint'), openInstallGuide),
        helpRow(t('panel.c.help.news'), PANEL_VERSION.startsWith('__') ? t('panel.c.help.newsReload') : t('panel.c.help.version', { version: PANEL_VERSION }), () => toast(t('panel.c.help.newsToast'))),
        helpRow(t('panel.c.help.report'), t('panel.c.help.reportHint'), openReportDialog),
      )
      return
    }
    host.replaceChildren(el('p', { class: 'settings-member-meta', text: t('panel.c.common.loading') }))
    try {
      if (tab === 'projects') {
        const data = await api('settings/projects')
        if (stale()) return
        const settingsProjects = projectsByHierarchy(normalizeSettingsProjects(data.projects))
        const memberCounts = new Map()
        await Promise.all(settingsProjects.filter(settingsProjectCanExpand).map(async project => {
          try {
            const members = await api(`settings/projects/${encodeURIComponent(project.id)}/members`)
            memberCounts.set(project.id, (members.members || []).length)
          } catch { /* The row remains usable when a count request is unavailable. */ }
        }))
        if (stale()) return
        const name = el('input', { class: 'settings-input', placeholder: t('panel.c.projects.name'), 'aria-label': t('panel.c.projects.name') })
        const client = el('input', { class: 'settings-input', placeholder: t('panel.c.projects.client'), 'aria-label': t('panel.c.projects.client') })
        const form = el('div', { class: 'settings-inline-form', hidden: true }, name, client, el('button', { type: 'button', class: 'primary', text: t('panel.c.projects.create'), onclick: guard(async () => { const result = await api('settings/projects', { method: 'POST', body: { name: name.value.trim(), client: client.value.trim(), industry: '', description: '' } }); toast(t('panel.c.projects.created', { name: result.project.name })); await renderSettings('projects') }) }))
        const create = el('button', { type: 'button', class: 'primary', text: t('panel.c.projects.new'), onclick: () => { form.hidden = !form.hidden; if (!form.hidden) name.focus() } })
        const rows = settingsProjects.map(project => {
          const role = inheritedProjectLabel(project) || (project.role === 'owner' ? t('panel.c.projects.roleOwner') : project.role === 'viewer' ? t('panel.c.projects.roleViewer') : t('panel.c.projects.roleMember'))
          if (project.personal) return settingsRow(project.name, t('panel.c.projects.personal'))
          // Read-only lines about where the project stands; filing and ending it is done from the command line.
          const title = `${projectIsListedChild(project, settingsProjects) ? '└ ' : ''}${project.name}`
          const above = project.parent ? t('panel.c.parent.current', { name: project.parent.name }) : ''
          if (!settingsProjectCanExpand(project)) return settingsRow(title, [project.client, role, above].filter(Boolean).join(' · '))
          const details = el('details', { class: 'settings-project' })
          const count = memberCounts.get(project.id)
          const summary = el('summary', { class: 'settings-row' }, el('span', { class: 'settings-row-main' }, el('strong', { text: title }), el('span', { text: [project.client, role, count == null ? '' : t('panel.c.projects.members', { count }), above].filter(Boolean).join(' · ') })), el('span', { class: 'settings-chevron' }, icon('chevRight', 14)))
          details.append(summary)
          details.addEventListener('toggle', () => { if (details.open && details.dataset.loaded !== '1') { details.dataset.loaded = '1'; guard(() => renderProjectMembers(project.id, details))() } else if (!details.open) details.dataset.loaded = '' })
          details.dataset.projectId = project.id
          return details
        })
        // Opens one project's row and brings it into view: after its hierarchy changed, or from the hint below.
        const openProjectRow = projectId => {
          const details = rows.find(row => row.dataset?.projectId === projectId)
          if (!details) return
          if (!details.open) { details.open = true; details.dataset.loaded = '1'; guard(() => renderProjectMembers(projectId, details))() }
          details.scrollIntoView?.({ block: 'nearest' })
        }
        // Requests to file a project under one of mine: said once at the top, only when there are any.
        const waitingRequests = await api('settings/project-parents/requests').then(found => found.incoming || [], () => [])
        if (stale()) return
        const waitingHint = waitingRequests.length ? el('div', { class: 'settings-link-row', 'data-parent-requests': String(waitingRequests.length) },
          el('span', { class: 'settings-member-meta', text: t('panel.c.projects.requests', { count: waitingRequests.length }) }),
          el('button', { type: 'button', class: 'act-link', text: t('panel.c.projects.handle'), onclick: () => openProjectRow(waitingRequests[0].parent.id) })) : ''
        host.replaceChildren(el('div', { class: 'settings-lead' }, el('span', { text: t('panel.c.projects.lead') }), create), form, waitingHint, ...rows, el('p', { class: 'settings-note', text: t('panel.c.projects.adminNote') }))
        if (state.settingsReopenProject) { const reopen = state.settingsReopenProject; state.settingsReopenProject = null; openProjectRow(reopen) }
        return
      }
      if (tab === 'apps') return await renderAppsSettings(host, stale)
      if (tab === 'client') return await renderClientSettings(host, stale)
      if (tab === 'duty') return await renderDutySettings(host, stale)
      if (tab === 'account') {
        const clients = (state.myAgent?.clients || []).map(clientLabel)
        host.replaceChildren(
          el('div', { class: 'settings-row' }, (() => { const node = avatar(state.myAgent?.avatar || 'lead', 44); node.classList.add('settings-account-avatar'); return node })(), el('span', { class: 'settings-row-main' }, el('strong', { text: state.me?.name || '' }), el('span', { text: [state.me?.enterprise, state.me?.login ? t('panel.c.account.login', { login: state.me.login }) : t('panel.c.account.dazi')].filter(Boolean).join(' · ') }))),
          settingsRow(t('panel.c.account.card'), t('panel.c.account.cardHint'), [el('button', { type: 'button', class: 'act-link', text: t('common.action.edit'), onclick: openAgentDialog })]),
          settingsRow(t('panel.c.account.assistants'), clients.length ? t('panel.c.account.assistantsList', { clients: fmt.list(clients) }) : t('panel.c.account.assistantsNone'), [el('button', { type: 'button', class: 'act-link', text: clients.length ? t('panel.c.account.installAnother') : t('panel.c.account.install'), onclick: openInstallGuide })]),
          ...(inClient() ? [] : [settingsRow(t('panel.c.account.password'), t('panel.c.account.passwordHint'), [el('button', { type: 'button', class: 'act-link', text: t('panel.c.account.passwordGo'), onclick: () => location.assign(signInUrl.replace(/\?panel=1$/, '?password=1')) })])]),
          settingsRow(t('panel.c.account.signOut'), inClient() ? t('panel.c.account.signOutClient') : t('panel.c.account.signOutBrowser'), [el('button', { type: 'button', class: 'act-link danger-link', text: t('panel.c.account.signOutGo'), onclick: () => $('logout').click() })]),
          el('p', { class: 'settings-note', text: t('panel.c.account.serverNote') })
        )
        return
      }
      if (tab === 'preferences') {
        const theme = el('div', { class: 'seg', role: 'group', 'aria-label': t('panel.c.prefs.theme') }, ...[['auto', t('panel.c.prefs.themeAuto')], ['light', t('panel.c.prefs.themeLight')], ['dark', t('panel.c.prefs.themeDark')]].map(([value, label]) => el('button', { type: 'button', 'aria-pressed': String(state.theme === value), text: label, onclick: () => { applyTheme(value); renderSettings('preferences') } })))
        const notify = el('button', { type: 'button', class: 'settings-switch', role: 'switch', 'aria-checked': String(notifyOn()), 'aria-label': t('panel.c.prefs.notify'), onclick: () => { if (notifyOn()) turnNotifyOff(); else turnNotifyOn(); renderSettings('preferences') } })
        const accent = el('div', { class: 'accent-pick', role: 'group', 'aria-label': t('panel.c.prefs.accent') }, ...ACCENTS.map(value => el('button', { type: 'button', 'data-accent': value, title: accentName(value), 'aria-label': accentName(value), 'aria-pressed': String(state.accent === value), onclick: () => { applyAccent(value); renderSettings('preferences') } })))
        // 语言：跟随浏览器 / 简体中文 / English. The two languages are named in their own words, whatever the page is in.
        const language = el('div', { class: 'seg', id: 'settings-language', role: 'group', 'aria-label': t('common.lang.label') }, ...[['auto', t('common.lang.auto')], ['zh-CN', t('common.lang.zh-CN')], ['en', t('common.lang.en')]].map(([value, label]) =>
          el('button', { type: 'button', 'data-locale': value, lang: value === 'auto' ? null : value, 'aria-pressed': String(I18N.setting === value), text: label, onclick: () => chooseLanguage(value) })))
        const level = document.documentElement.dataset.glass
        const percent = el('output', { text: level + '%', for: 'glass-level' })
        const slider = el('input', { id: 'glass-level', type: 'range', min: 0, max: 100, value: level,
          'aria-label': t('panel.c.prefs.glass'), oninput: e => {
            showGlass(e.currentTarget.value)
            percent.textContent = e.currentTarget.value + '%'
          }, onchange: guard(async e => {
            const value = e.currentTarget.value
            try { localStorage.setItem('dazi.glass', value) } catch {}
            const shell = clientSettingsShell()
            if (shell && window.__zhiyuanShell.glassSettings) await shell.write('glass', value)
          }) })
        const glass = el('div', { class: 'settings-inline-form' }, slider, percent)
        const agentRows = []
        if (state.agentPrefs) {
          for (const [key, choices] of [['primaryAgent', 'supportedPrimary'], ['dutyAgent', 'supportedDuty']]) {
            const label = t('panel.c.prefs.' + key)
            const select = el('select', { 'aria-label': label },
              el('option', { value: '', text: t('panel.c.prefs.agentAuto') }),
              ...state.agentPrefs[choices].map(id => el('option', { value: id, text: clientLabel(id) })))
            select.value = state.agentPrefs[key] || ''
            select.addEventListener('change', guard(async () => {
              select.disabled = true
              try { state.agentPrefs = await api('settings/agent-prefs', { method: 'PUT', body: { [key]: select.value || null } }) }
              finally { select.value = state.agentPrefs[key] || ''; select.disabled = false }
            }))
            agentRows.push(settingsRow(label, '', [select]))
          }
        }
        const accentNow = accentName(state.accent)
        host.replaceChildren(...agentRows, settingsRow(t('common.lang.label'), '', [language]), settingsRow(t('panel.c.prefs.theme'), '', [theme]), settingsRow(t('panel.c.prefs.glass'), '', [glass]), settingsRow(t('panel.c.prefs.accent'), state.accent === 'blue' ? t('panel.c.prefs.accentHintDefault', { color: accentNow }) : t('panel.c.prefs.accentHint', { color: accentNow }), [accent]), clientSettingsShell() ? settingsRow(t('panel.c.prefs.alerts'), t('panel.c.prefs.alertsHint'), [el('button', { type: 'button', class: 'act-link', text: t('panel.c.prefs.alertsGo'), onclick: () => renderSettings('client') })]) : settingsRow(t('panel.c.prefs.notify'), t('panel.c.prefs.notifyHint'), [notify]), settingsRow(t('panel.c.prefs.sync'), t('panel.c.prefs.syncHint'), [el('button', { type: 'button', class: 'act-link', text: t('panel.c.prefs.syncNow'), onclick: guard(async () => { await loadMessages(); toast(t('panel.c.prefs.synced')) }) })]), settingsRow(t('panel.c.prefs.report'), t('panel.c.prefs.reportHint'), [el('button', { type: 'button', class: 'act-link', text: t('panel.c.prefs.reportGo'), onclick: openReportDialog })]))
      }
    } catch (error) {
      if (error instanceof Expired) return gate(t('panel.c.common.sessionExpired'))
      if (stale()) return
      host.replaceChildren(el('p', { class: 'settings-member-meta', text: error.message || t('panel.c.settings.unavailable') }))
    }
  }

  // While an input method is putting characters together in a box under a message (pinyin not yet committed), the
  // conversation is not drawn again: drawing it would replace the box and end the composing, losing what was not yet
  // committed. The redraw is owed and done once the composing ends (or the box loses the focus, goes, or the page is
  // left). Only the conversation area waits; requests, state and toasts go on as usual.
  // One composing at a time, numbered: a timer of a round that is over does nothing, and only the box that is composing
  // moves this state (another box's composition events leave it alone).
  let composing = null, detailOwed = false, composingWatch = 0, composingRound = 0
  // Some input methods end without saying so (Esc, switching the method): eight seconds with no sign of composing and
  // it is taken as over.
  const COMPOSING_QUIET_MS = 8000
  // After compositionend some browsers send the last input in a later task: the redraw waits for that input, or this
  // long, whichever comes first, so the committed characters land in the box that stays on the page.
  const COMPOSING_TAIL_MS = 60
  const composingNow = round => Boolean(composing && composing.round === round)
  function watchComposing() {
    clearTimeout(composingWatch)
    const round = composing?.round
    composingWatch = setTimeout(() => { if (composingNow(round)) payOwedDetail() }, COMPOSING_QUIET_MS)
  }
  // The text a reply box holds goes into its draft before it is drawn anew, even if its last input event has not come.
  function keepReplyDraft(box) {
    const actKey = box?.isConnected && box.matches?.('.inline-reply-input') ? box.closest('[data-act-key]')?.dataset.actKey : ''
    if (actKey) state.wbDrafts.set(actKey, box.value)
  }
  function payOwedDetail() {
    const box = composing?.el
    if (composing?.tail) clearTimeout(composing.tail)
    composing = null
    clearTimeout(composingWatch)
    if (!detailOwed) return
    detailOwed = false
    // After this round of events, so that what was just committed is in the box's value first; a new composing begun
    // meanwhile keeps it owed.
    setTimeout(() => { keepReplyDraft(box); if (composing) { detailOwed = true; return } renderDetail() }, 0)
  }
  const isComposingBox = e => Boolean(composing && composing.el === e.target)
  document.addEventListener('compositionstart', e => {
    if (composing && composing.el !== e.target) {
      // Another box: only when the focus really went there is the first one let go, as if it had lost the focus.
      if (document.activeElement === composing.el) return
      payOwedDetail()
    } else if (composing) { if (composing.tail) clearTimeout(composing.tail) } // the next word in the same box: still owed
    composing = { el: e.target, current: state.current, round: ++composingRound, ending: false, tail: 0 }
    watchComposing()
  }, true)
  document.addEventListener('compositionupdate', e => { if (isComposingBox(e) && !composing.ending) watchComposing() }, true)
  // Composing has ended: still no redraw until its last input has come (or the short wait is over).
  document.addEventListener('compositionend', e => {
    if (!isComposingBox(e)) return
    clearTimeout(composingWatch)
    if (composing.tail) clearTimeout(composing.tail)
    composing.ending = true
    const round = composing.round
    composing.tail = setTimeout(() => { if (composingNow(round)) payOwedDetail() }, COMPOSING_TAIL_MS)
  }, true)
  // An input or a key that is not part of composing: the composing is over, whether or not it said so. Right after
  // compositionend, any input is the last one: its value is final.
  document.addEventListener('input', e => {
    if (!isComposingBox(e)) return
    if (composing.ending || !e.isComposing) payOwedDetail()
    else watchComposing()
  }, true)
  // A key while waiting for the last input is left to that input or the short wait.
  document.addEventListener('keydown', e => { if (isComposingBox(e) && !composing.ending && !e.isComposing && e.keyCode !== 229) payOwedDetail() }, true)
  document.addEventListener('focusout', e => { if (isComposingBox(e)) payOwedDetail() }, true)
  document.addEventListener('visibilitychange', () => { if (composing && document.hidden) payOwedDetail() })
  function composingInDetail() {
    if (!composing) return false
    // The box went, or another conversation was opened meanwhile: nothing to wait for.
    if (!composing.el.isConnected || composing.current !== state.current || !$('message-detail')?.contains(composing.el)) { composing = null; return false }
    return true
  }
