
  // ---- Main Stage Renderer ----
  const authPath = path => (base.startsWith('/api/ov-platform') ? '/api/ov-platform/auth/' : '/api/auth/') + path

  // ---- Welcome card, install guide and the note when an AI assistant first connects ----
  // Signing in is enough to use the panel: nothing here stands in the way of the list or of messages.
  const welcomeKey = () => `${WELCOME_KEY}.${state.me?.id || ''}`
  const readWelcomeDismissed = () => { try { return localStorage.getItem(welcomeKey()) === '1' } catch { return false } }
  // Someone without an AI assistant who has not put the card away yet.
  const welcomeWanted = () => Boolean(state.onboarding && !state.welcomeDismissed)
  function dismissWelcome() {
    state.welcomeDismissed = true
    try { localStorage.setItem(welcomeKey(), '1') } catch { /* this browser only forgets it */ }
    renderDetail()
  }
  // The same install steps, opened by hand from settings: a page of its own until its person leaves it.
  function openInstallGuide() {
    if (!state.installGuide) state.guideReturn = state.current || null
    state.installGuide = true
    state.current = null
    show('messages')
    $('app').classList.add('show-main')
    renderList(); renderDetail()
  }
  // Leaving the guide puts back the screen that was there, as it was: no conversation is opened anew, so nothing is
  // reported read on the person's behalf and every draft, reply box and edit in progress is where it was left.
  // What came in meanwhile stays unread until they open that conversation themselves.
  function closeInstallGuide() {
    const back = state.guideReturn
    state.installGuide = false; state.guideReturn = null
    state.current = back || null
    state.readHold = back?.startsWith('person:') || back?.startsWith('group:') ? back : null
    if (back) $('app').classList.add('show-main')
    renderList(); renderDetail()
    if (back?.startsWith('group:')) refreshGroupDetail(back.slice(6), { markRead: false }).catch(() => {})
  }

  // One way to install, as on the home page: the words to copy to one's own AI assistant. The package address is in
  // them (no credential anywhere); nothing here offers a package to download and unpack by hand.
  function installCard(promptId) {
    const prompt = installPrompt()
    return el('div', { class: 'mini-path' },
      el('div', { class: 'mini-path-desc', text: t('panel.c.install.copyLead') }),
      el('div', { class: 'prompt-box', id: promptId, text: prompt }),
      el('div', { class: 'mini-path-row' }, el('button', { type: 'button', class: 'primary', text: t('panel.c.install.copyPrompt'), onclick: () => copyAndSay(prompt) })))
  }

  // Shown on the right, only while nothing is open, to someone who has not installed: messages first, installing later.
  function renderWelcome() {
    const userName = state.me?.name || ''
    return el('div', { class: 'onboard welcome view-enter', id: 'welcome-card' },
      el('p', { class: 'onboard-kicker', text: userName ? t('panel.c.welcome.kickerNamed', { name: userName }) : t('panel.c.welcome.kicker') }),
      el('h2', { text: t('panel.c.welcome.title') }),
      el('p', { class: 'onboard-lead', text: t('panel.c.welcome.lead') }),
      el('div', { class: 'welcome-try' },
        el('button', { type: 'button', class: 'primary', id: 'welcome-send', text: t('panel.c.welcome.send'), onclick: () => openNewMessage() })),
      el('section', { class: 'welcome-later' },
        el('h3', {}, t('panel.c.welcome.laterTitle'), el('span', { class: 'tag-later', text: t('panel.c.welcome.laterTag') })),
        el('p', { text: t('panel.c.welcome.laterLead') }),
        installCard('welcome-prompt'),
        el('span', { class: 'onboard-status', text: t('panel.c.welcome.laterStatus') })),
      el('div', { class: 'onboard-foot' },
        el('span', { text: t('panel.c.welcome.footHint') }),
        el('button', { type: 'button', class: 'meta-link', id: 'welcome-dismiss', text: t('panel.c.common.gotIt'), onclick: dismissWelcome })))
  }

  // A small note, not a page: the AI assistant has just signed in for the first time.
  function renderConnectedNote() {
    const first = state.myAgent?.clients?.[0]
    const project = state.projects.find(p => !p.personal)?.name
    return el('div', { class: 'connected-note', id: 'connected-note', role: 'status' },
      el('strong', { text: t('panel.c.connected.title') }),
      el('span', { text: first ? t('panel.c.connected.leadNamed', { client: clientLabel(first) }) : t('panel.c.connected.lead') }),
      el('ul', {},
        el('li', { text: project ? t('panel.c.connected.tryProject', { project }) : t('panel.c.connected.tryProjects') }),
        el('li', { text: t('panel.c.connected.tryMessage') })),
      el('button', { type: 'button', class: 'meta-link', text: t('panel.c.common.gotIt'), onclick: () => { state.agentJustConnected = false; renderDetail() } }))
  }

  // The words a person pastes to their own AI assistant, line for line the home page's (the same keys, in common.json):
  // where the package is (no credential in it, and in the page's language), the Skill's own first-run check, and the
  // home page. The addresses are this page's own, so they work at the short address and the long one.
  const homeUrl = () => location.origin + (base.startsWith('/api/ov-platform') ? '/api/ov-platform/auth/login' : /^\/app\/?$/.test(location.pathname) ? '/' : '/api/auth/login')
  const skillUrl = () => `${location.origin}${authPath('skill')}?lang=${encodeURIComponent(I18N.locale)}`
  const installPrompt = () => [
    t('common.install.prompt.intro'),
    t('common.install.prompt.python'),
    `${t('common.install.prompt.download')}${skillUrl()}`,
    t('common.install.prompt.unzip'),
    t('common.install.prompt.start'),
    t('common.install.prompt.check'),
    `${t('common.install.prompt.home')}${homeUrl()}`,
  ].join('\n')

  // 设置 → 帮助 → 怎么装搭子: the three steps, for a first AI assistant or one more.
  function renderOnboarding() {
    const connected = !state.onboarding
    const step = (number, title, body, content, current = false) => el('li', { class: `onboard-step${current ? ' is-current' : ' is-wait'}` },
      el('span', { class: 'onboard-num', text: String(number) }),
      el('div', {}, el('h3', { text: title }), body ? el('p', { text: body }) : null, content))
    const waiting = connected
      ? el('span', { class: 'onboard-status', text: state.agentJustConnected ? t('panel.c.install.justConnected') : t('panel.c.install.connectedHint') })
      : el('span', { class: 'onboard-status' }, el('span', { class: 'onboard-pulse', 'aria-hidden': 'true' }), t('panel.c.install.waiting'))
    return el('div', { class: 'onboard', id: 'install-guide' },
      el('p', { class: 'onboard-kicker', text: t('panel.c.install.kicker') }),
      el('h2', { text: connected ? t('panel.c.install.titleMore') : t('panel.c.install.title') }),
      el('p', { class: 'onboard-lead', text: t('panel.c.install.lead') }),
      el('ol', { class: 'onboard-steps' },
        step(1, t('panel.c.install.step1'), t('panel.c.install.step1Body'), installCard('install-prompt'), true),
        step(2, t('panel.c.install.step2'), t('panel.c.install.step2Body')),
        step(3, connected ? t('panel.c.install.step3Done') : t('panel.c.install.step3'), '', waiting)),
      el('div', { class: 'onboard-foot' },
        el('span', { class: 'onboard-status', text: t('panel.c.install.footHint') }),
        el('button', { type: 'button', class: 'meta-link', id: 'install-guide-close', text: t('common.action.back'), onclick: closeInstallGuide })))
  }

  // Copies and says so. (A second copyText used to stand here: being declared later it replaced the one above for the
  // whole page, so every caller got no answer and the hand-over to an AI assistant always thought copying had failed.)
  const copyAndSay = value => copyText(String(value)).then(ok => toast(ok ? t('common.action.copied') : t('panel.c.copy.failed'), ok ? '' : 'warn'))

  function settingsRow(title, detail, actions = []) {
    return el('div', { class: 'settings-row' },
      el('div', { class: 'settings-row-main' }, el('strong', { text: title }), detail ? el('span', { text: detail }) : null),
      actions.length ? el('div', { class: 'settings-actions' }, ...actions) : null)
  }

  async function renderProjectMembers(projectId, details, freshInvite = null) {
    const body = el('div', { class: 'settings-project-body' }, el('p', { class: 'settings-member-meta', text: t('panel.c.members.loading') }))
    details.append(body)
    renderProjectParent(projectId, details)
    try {
      const data = await api(`settings/projects/${encodeURIComponent(projectId)}/members`)
      state.settingsProjectId = projectId
      const members = data.members || [], invites = data.invites || []
      const inviteLink = item => item.url || ''
      const roleLabel = { owner: t('panel.c.role.owner'), member: t('panel.c.role.member'), viewer: t('panel.c.role.viewer') }
      const memberRows = members.map(member => {
        const name = member.user?.name || member.userId
        const role = el('select', { class: 'settings-role', 'aria-label': t('panel.c.members.roleOf', { name }) },
          ...Object.entries(roleLabel).map(([value, label]) => el('option', { value, text: label, selected: member.role === value })))
        role.addEventListener('change', guard(async () => {
          await api(`settings/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(member.userId)}`, { method: 'PUT', body: { role: role.value } })
          toast(t('panel.c.members.roleUpdated'))
        }))
        const actions = []
        if (member.userId !== state.me?.id) actions.push(role, el('button', { type: 'button', class: 'act-link danger-link', text: t('panel.c.members.remove'), onclick: guard(async () => { await api(`settings/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(member.userId)}`, { method: 'DELETE' }); details.dataset.loaded = ''; details.replaceChildren(details.firstElementChild); await renderProjectMembers(projectId, details) }) }))
        else actions.push(el('span', { class: 'settings-member-meta', text: t('panel.c.members.you') }))
        return el('div', { class: 'settings-member' }, avatar(member.user?.avatar, 26, member.user?.name ?? ''), el('span', { class: 'settings-member-name', text: name }), ...actions)
      })
      const q = el('input', { class: 'settings-input', type: 'search', placeholder: t('panel.c.members.addPlaceholder'), 'aria-label': t('panel.c.members.addLabel') })
      const found = el('div')
      const find = el('button', { type: 'button', class: 'ghost', text: t('panel.c.members.add'), onclick: guard(async () => {
        const result = await api(`settings/users?q=${encodeURIComponent(q.value.trim())}`)
        found.replaceChildren(...(result.users || []).map(user => el('div', { class: 'settings-member' }, avatar(user.avatar, 26, user.name ?? ''), el('span', { class: 'settings-member-name', text: user.name }), el('button', { type: 'button', class: 'act-link', text: t('panel.c.members.add'), onclick: guard(async () => { await api(`settings/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(user.id)}`, { method: 'PUT', body: { role: 'member' } }); details.dataset.loaded = ''; details.replaceChildren(details.firstElementChild); await renderProjectMembers(projectId, details) }) }))))
        if (!(result.users || []).length) found.append(el('p', { class: 'settings-member-meta', text: t('panel.c.members.notFound') }))
      }) })
      const inviteRole = el('select', { class: 'settings-role', 'aria-label': t('panel.c.members.inviteRole') }, ...Object.entries(roleLabel).filter(([value]) => value !== 'owner').map(([value, label]) => el('option', { value, text: label })))
      const invite = el('button', { type: 'button', class: 'ghost', text: t('panel.c.members.invite'), onclick: guard(async () => {
        const result = await api(`settings/projects/${encodeURIComponent(projectId)}/invites`, { method: 'POST', body: { role: inviteRole.value, expiresInDays: 7 } })
        await copyText(result.url)
        toast(t('panel.c.members.inviteCopied'))
        details.dataset.loaded = ''; details.replaceChildren(details.firstElementChild); await renderProjectMembers(projectId, details, result)
      }) })
      const revokeInvite = item => el('button', { type: 'button', class: 'act-link danger-link', text: t('panel.c.members.revoke'), onclick: guard(async () => { await api(`settings/projects/${encodeURIComponent(projectId)}/invites/${encodeURIComponent(item.id)}`, { method: 'DELETE' }); details.dataset.loaded = ''; details.replaceChildren(details.firstElementChild); await renderProjectMembers(projectId, details) }) })
      const inviteMeta = item => {
        const used = item.usedCount ?? 0
        const usage = item.maxUses == null ? t('panel.c.members.used', { count: used }) : t('panel.c.members.usedOf', { count: used, max: item.maxUses })
        const creator = !item.createdBy ? '' : item.createdAt ? t('panel.c.members.createdBy', { by: item.createdBy, at: fmt.dateTime(item.createdAt) }) : t('panel.c.members.createdByUnknown', { by: item.createdBy })
        const expires = item.expiresAt ? t('panel.c.members.expires', { date: fmt.date(item.expiresAt, { year: true }) }) : t('panel.c.members.expiresUnknown')
        return [roleLabel[item.role] || item.role, expires, usage, creator].filter(Boolean).join(' · ')
      }
      const ordinaryInvites = invites.filter(item => item.id !== freshInvite?.id)
      const freshInviteRow = freshInvite ? el('div', { class: 'settings-invite-fresh' },
        el('div', { class: 'settings-link-row' }, el('code', { text: inviteLink(freshInvite) }), el('button', { type: 'button', class: 'icon-btn', 'aria-label': t('panel.c.members.copyInvite'), onclick: () => copyAndSay(inviteLink(freshInvite)) }, icon('copy', 14)), revokeInvite(freshInvite)),
        el('div', { class: 'settings-member-meta', text: t('panel.c.members.inviteOnce') })) : '' // replaceChildren would print a null as "null"
      const inviteRows = ordinaryInvites.map(item => el('div', { class: 'settings-link-row' }, el('span', { class: 'settings-member-meta', text: inviteMeta(item) }), revokeInvite(item)))
      const addRow = el('div', { class: 'settings-add-row' }, q, find)
      const inviteForm = el('div', { class: 'settings-add-row' }, inviteRole, invite)
      if (invites.length) {
        const regenerate = el('button', { type: 'button', class: 'act-link', text: t('panel.c.members.inviteAgain'), onclick: () => { regenerate.hidden = true; inviteForm.hidden = false } })
        inviteForm.hidden = true
        body.replaceChildren(el('div', { class: 'settings-sub-label', text: t('panel.c.members.label') }), ...memberRows, addRow, found, el('div', { class: 'settings-sub-label', text: t('panel.c.members.inviteLabel') }), freshInviteRow, ...inviteRows, el('div', { class: 'settings-add-row' }, regenerate), inviteForm)
      } else {
        body.replaceChildren(el('div', { class: 'settings-sub-label', text: t('panel.c.members.label') }), ...memberRows, addRow, found, el('div', { class: 'settings-sub-label', text: t('panel.c.members.inviteLabel') }), freshInviteRow, inviteForm)
      }
    } catch (error) {
      body.replaceChildren(el('p', { class: 'settings-member-meta', text: error.message || t('panel.c.members.loadFailed') }))
    }
  }

  // ---- 项目上下级 in an opened project: where it is filed, filing it under a parent, ending that, answering requests ----
  // One block under the members. Everything is said in place (no dialog): the picker, what a link opens up before it
  // is confirmed, and the second step before a link is ended. A server from before this simply leaves the block out.
  const parentApi = (projectId, tail = '', options) => api(`settings/projects/${encodeURIComponent(projectId)}/parent${tail}`, options)
  const parentRequestApi = (requestId, action, body = {}) => api(`settings/project-parents/requests/${encodeURIComponent(requestId)}/${action}`, { method: 'POST', body })
  // The list is drawn again when the hierarchy changed, with the project that was being looked at opened again.
  const reopenSettingsProject = async projectId => { state.settingsReopenProject = projectId; await renderSettings('projects') }
  async function renderProjectParent(projectId, details) {
    const block = el('div', { class: 'settings-project-body', 'data-parent-block': projectId })
    details.append(block)
    const row = (text, ...actions) => el('div', { class: 'settings-member' }, el('span', { class: 'settings-member-name', text }), ...actions)
    const note = text => el('p', { class: 'settings-parent-note', text })
    const link = (text, onclick, danger = false) => el('button', { type: 'button', class: danger ? 'act-link danger-link' : 'act-link', text, onclick })
    const label = text => el('div', { class: 'settings-sub-label', text })
    const draw = async () => {
      let data
      try { data = await parentApi(projectId) } catch { block.replaceChildren(); return }
      if (data.excluded) { block.replaceChildren(); return }
      const name = data.project.name, parts = []
      const asked = (data.pending || []).find(r => r.child.id === projectId)
      const waiting = (data.pending || []).filter(r => r.parent.id === projectId)
      if (data.parent) {
        // Ending it takes a second step, which says what stops.
        const line = row(t('panel.c.parent.current', { name: data.parent.name }))
        if (data.canUnlink) {
          const confirmBox = el('div', { hidden: true }, note(t('panel.c.parent.unlinkWarning', { child: name, parent: data.parent.name })),
            el('div', { class: 'settings-add-row' },
              el('button', { type: 'button', class: 'danger ghost', text: t('panel.c.parent.confirmUnlink'), onclick: guard(async () => { await parentApi(projectId, '/clear', { method: 'POST', body: {} }); toast(t('panel.c.parent.unlinked', { parent: data.parent.name })); await reopenSettingsProject(projectId) }) }),
              el('button', { type: 'button', class: 'ghost', text: t('common.action.cancel'), onclick: () => { confirmBox.hidden = true } })))
          line.append(link(t('panel.c.parent.unlink'), () => { confirmBox.hidden = false }, true))
          parts.push(label(t('panel.c.parent.label')), line, confirmBox)
        } else parts.push(label(t('panel.c.parent.label')), line)
      } else if (asked) {
        parts.push(label(t('panel.c.parent.label')), row(t('panel.c.parent.asked', { parent: asked.parent.name }),
          link(t('panel.c.parent.withdraw'), guard(async () => { await parentRequestApi(asked.id, 'cancel'); toast(t('panel.c.parent.withdrawn')); await draw() }))))
      } else if (data.canLink) {
        const picker = el('div', { hidden: true })
        const openPicker = guard(async () => {
          const found = await parentApi(projectId, '/candidates')
          const all = found.candidates || []
          const q = el('input', { class: 'settings-input', type: 'search', placeholder: t('panel.c.parent.searchPlaceholder'), 'aria-label': t('panel.c.parent.searchLabel') })
          const list = el('div'), confirmBox = el('div')
          const choose = guard(async candidate => {
            const preview = await parentApi(projectId, '/preview', { method: 'POST', body: { parent: candidate.id } })
            confirmBox.replaceChildren(note(preview.warning),
              note(preview.direct ? t('panel.c.parent.direct', { parent: candidate.name }) : t('panel.c.parent.needsApproval', { parent: candidate.name })),
              el('div', { class: 'settings-add-row' },
                el('button', { type: 'button', class: 'primary', text: preview.direct ? t('panel.c.parent.confirmLink', { parent: candidate.name }) : t('panel.c.parent.sendRequest'), onclick: guard(async () => {
                  const result = await parentApi(projectId, '', { method: 'POST', body: { parent: candidate.id } })
                  if (result.status === 'linked') { toast(t('panel.c.parent.linked', { parent: candidate.name })); await reopenSettingsProject(projectId) }
                  else { toast(t('panel.c.parent.asked', { parent: candidate.name })); await draw() }
                }) }),
                el('button', { type: 'button', class: 'ghost', text: t('common.action.cancel'), onclick: () => confirmBox.replaceChildren() })))
          })
          const show = () => {
            const term = q.value.trim().toLowerCase()
            const shown = all.filter(c => !term || c.name.toLowerCase().includes(term) || String(c.client || '').toLowerCase().includes(term)).slice(0, 30)
            list.replaceChildren(...(shown.length ? shown.map(c => el('div', { class: 'settings-member' }, el('span', { class: 'settings-member-name', text: c.name }), el('span', { class: 'settings-member-meta', text: c.client || '' }), link(t('panel.c.parent.pick'), () => choose(c))))
              : [el('p', { class: 'settings-member-meta', text: all.length ? t('panel.c.parent.noMatch') : t('panel.c.parent.noCandidates') })]))
          }
          q.addEventListener('input', show)
          picker.replaceChildren(el('div', { class: 'settings-add-row' }, q, el('button', { type: 'button', class: 'ghost', text: t('panel.c.parent.hidePicker'), onclick: () => { picker.hidden = true } })), list, confirmBox)
          picker.hidden = false
          show()
          q.focus()
        })
        parts.push(label(t('panel.c.parent.label')), row(t('panel.c.parent.none'), link(t('panel.c.parent.link'), openPicker)), picker)
      }
      if ((data.children || []).length) {
        // The owner of a parent ends a link from here too, with the same second step.
        parts.push(label(t('panel.c.parent.children')))
        for (const child of data.children) {
          const confirmBox = el('div', { hidden: true }, note(t('panel.c.parent.unlinkWarning', { child: child.name, parent: name })),
            el('div', { class: 'settings-add-row' },
              el('button', { type: 'button', class: 'danger ghost', text: t('panel.c.parent.confirmUnlink'), onclick: guard(async () => { await parentApi(child.id, '/clear', { method: 'POST', body: {} }); toast(t('panel.c.parent.childUnlinked', { child: child.name })); await reopenSettingsProject(projectId) }) }),
              el('button', { type: 'button', class: 'ghost', text: t('common.action.cancel'), onclick: () => { confirmBox.hidden = true } })))
          parts.push(row(child.name, link(t('panel.c.parent.unlink'), () => { confirmBox.hidden = false }, true)), confirmBox)
        }
      }
      for (const request of waiting) {
        const by = request.requestedBy?.name || ''
        parts.push(label(t('panel.c.parent.waiting')), row(t('panel.c.parent.request', { child: request.child.name }),
          link(t('panel.c.parent.approve'), guard(async () => { await parentRequestApi(request.id, 'approve'); toast(t('panel.c.parent.approved', { child: request.child.name })); await reopenSettingsProject(projectId) })),
          link(t('panel.c.parent.reject'), guard(async () => { await parentRequestApi(request.id, 'reject'); toast(t('panel.c.parent.rejected')); await reopenSettingsProject(projectId) }), true)),
          note(request.reason ? t('panel.c.parent.requestedByWithReason', { name: by, reason: request.reason }) : t('panel.c.parent.requestedBy', { name: by })), note(request.warning || ''))
      }
      block.replaceChildren(...parts)
    }
    await draw()
  }

  function normalizeSettingsProjects(projects) {
    return (Array.isArray(projects) ? projects : []).map(project => ({
      ...project,
      personal: Boolean(project.personal || project.personalSpace),
    }))
  }
  function settingsProjectCanExpand(project) {
    return project?.role === 'owner' && !project.personal
  }
  // 项目上下级: a project filed under a parent project is listed right below it. `parent` and `inherited` come with
  // each project; a parent that is only read through a child project is read-only here and says where from.
  function projectsByHierarchy(list) {
    const ids = new Set(list.map(project => project.id))
    return list.filter(project => !(project.parent && ids.has(project.parent.id)))
      .flatMap(project => [project, ...list.filter(child => child.parent?.id === project.id)])
  }
  function projectIsListedChild(project, list) {
    return Boolean(project?.parent && list.some(other => other.id === project.parent.id))
  }
  function inheritedProjectLabel(project) {
    return project?.inherited ? t('panel.c.parent.inherited', { projects: fmt.list((project.inherited.from || []).map(child => child.name)) }) : ''
  }
