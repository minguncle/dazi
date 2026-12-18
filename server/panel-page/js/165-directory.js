
  // ---- Agent Card, Directory, Knowledge Base & Unified Dialog ----
  function renderMyAgent() {
    const agent = state.myAgent || { name: '', avatar: 'lead', bio: '' }
    setAvatar($('my-agent-avatar'), agent.avatar || 'lead', 26)
    setAvatar($('profile-trigger'), agent.avatar || 'lead', 24)
    $('my-real-name').textContent = state.me?.name || t('common.brand.name')
  }

  // The ready-made faces by what they stand for (AVATAR_LIST), in the page's language.
  const AVATAR_NAMES = { strategist: 'panel.c.agent.avatar.strategist', copywriter: 'panel.c.agent.avatar.copywriter', designer: 'panel.c.agent.avatar.designer', director: 'panel.c.agent.avatar.director',
    photographer: 'panel.c.agent.avatar.photographer', media: 'panel.c.agent.avatar.media', analyst: 'panel.c.agent.avatar.analyst', engineer: 'panel.c.agent.avatar.engineer',
    product: 'panel.c.agent.avatar.product', project: 'panel.c.agent.avatar.project', account: 'panel.c.agent.avatar.account', community: 'panel.c.agent.avatar.community',
    finance: 'panel.c.agent.avatar.finance', people: 'panel.c.agent.avatar.people', research: 'panel.c.agent.avatar.research', lead: 'panel.c.agent.avatar.lead' }
  const avatarName = id => Object.hasOwn(AVATAR_NAMES, id) ? t(AVATAR_NAMES[id]) : ''
  // Open while the language changes (a page that turns to the person's own language): the choices are drawn again.
  I18N.onChange(() => { if ($('agent-dialog')?.open) renderAgentChoices() })
  function renderAgentChoices() {
    const own = OWN_AVATAR.test(String(state.agentDraft ?? ''))
    const current = own || AVATAR_IDS.has(state.agentDraft) ? state.agentDraft : AVATAR_LIST[0]
    if (own) state.ownAvatar = state.agentDraft
    const label = id => OWN_AVATAR.test(id) ? t('panel.c.agent.ownAvatar') : AVATAR_IDS.has(id) ? avatarName(id) : ''
    $('agent-preview').replaceChildren(avatar(current, 68), el('strong', { text: label(current) }))
    const upload = el('button', { type: 'button', onclick: () => $('agent-avatar-file').click() },
      el('span', { class: 'upload-tile' }, icon('upload', 18)), el('span', { text: t('common.action.upload') }))
    const choices = [...(state.ownAvatar ? [[state.ownAvatar, t('panel.c.agent.myPicture')]] : []), ...AVATAR_LIST.map(id => [id, avatarName(id)])].map(([id, txt]) => el('button', {
      type: 'button',
      'aria-pressed': String(id === current),
      onclick: () => { state.agentDraft = id; renderAgentChoices() },
    }, avatar(id, 40), el('span', { text: txt })))
    $('agent-avatars').replaceChildren(upload, ...choices)
  }

  const readPicture = file => new Promise((resolve, reject) => {
    const dataUrlBytes = url => {
      const idx = url.indexOf(',')
      if (idx < 0) return Infinity
      const b64 = url.slice(idx + 1)
      const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
      return Math.floor((b64.length * 3) / 4) - pad
    }
    const reader = new FileReader()
    reader.onerror = () => reject(new Error(t('panel.c.agent.readFailed')))
    reader.onload = () => {
      const img = new Image()
      img.onerror = () => reject(new Error(t('panel.c.agent.badFormat')))
      img.onload = () => {
        const side = Math.min(img.naturalWidth, img.naturalHeight), canvas = document.createElement('canvas')
        const ctx = canvas.getContext('2d')
        const sx = (img.naturalWidth - side) / 2, sy = (img.naturalHeight - side) / 2
        let picked = ''
        for (const dim of [256, 192, 144]) {
          canvas.width = canvas.height = dim
          ctx.clearRect(0, 0, dim, dim)
          ctx.drawImage(img, sx, sy, side, side, 0, 0, dim, dim)
          for (const q of [0.86, 0.72, 0.56, 0.42]) {
            const webp = canvas.toDataURL('image/webp', q)
            const candidate = webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/jpeg', q)
            picked = candidate
            if (dataUrlBytes(candidate) <= 150 * 1024) return resolve(candidate)
          }
        }
        resolve(picked)
      }
      img.src = String(reader.result)
    }
    reader.readAsDataURL(file)
  })

  function openAgentDialog() {
    const agent = state.myAgent || { name: '', avatar: 'lead', bio: '' }
    state.agentDraft = agent.avatar || 'lead'
    state.ownAvatar = OWN_AVATAR.test(String(agent.avatar ?? '')) ? agent.avatar : null
    $('agent-name-input').value = agent.name || ''
    $('agent-bio-input').value = agent.bio || ''
    renderAgentChoices()
    $('agent-dialog').showModal()
  }

  const saveAgent = guard(async () => {
    // The name the card had by default (王小明的 Agent, Mia's agent) does not become the person's own by saving a face or
    // a line: left as it was shown, it is not sent, and the card keeps following the reader's language.
    const typed = $('agent-name-input').value
    const keepDefault = state.myAgent?.named === false && isDefaultAgentName(typed, state.me?.name)
    const data = await api('agent', { method: 'PUT', body: { ...(keepDefault ? {} : { name: typed }), avatar: state.agentDraft, bio: $('agent-bio-input').value } })
    state.myAgent = data.agent; state.directoryLoaded = false
    $('agent-dialog').close(); renderMyAgent(); renderDetail()
    toast(t('panel.c.agent.saved'))
  })

  function departmentPath(depts, id) {
    const byId = new Map(depts.map(d => [d.id, d])), path = [], seen = new Set()
    for (let cur = byId.get(id); cur && !seen.has(cur.id); cur = byId.get(cur.parentId)) { seen.add(cur.id); path.unshift(cur.name) }
    return path.join(' / ')
  }

  function renderDirectory() {
    const q = ($('directory-search')?.value || '').trim().toLowerCase()
    const depts = state.directory?.departments || [], groups = []
    for (const d of depts) {
      const path = departmentPath(depts, d.id)
      const members = (d.members || []).filter(p => `${p.name} ${p.agent?.name || ''} ${p.agent?.bio || ''} ${path}`.toLowerCase().includes(q))
      if (members.length) groups.push({ title: path, members })
    }
    const ungrouped = (state.directory?.ungrouped || []).filter(p => `${p.name} ${p.agent?.name || ''} ${p.agent?.bio || ''}`.toLowerCase().includes(q))
    if (ungrouped.length) groups.push({ title: t('panel.c.dir.others'), members: ungrouped })
    syncDirectorySelection()

    $('directory-list').replaceChildren(...groups.map(g => el('section', { class: 'directory-group' },
      el('h3', { text: `${g.title} · ${g.members.length}` }),
      el('div', { class: 'directory-grid' }, ...g.members.map(person => {
        const isMe = person.id === state.me?.id
        const selected = state.selectedPeople.some(x => x.id === person.id)
        const card = el('article', { class: 'directory-card' })
        card.append(el('button', {
          type: 'button',
          class: 'directory-open',
          onclick: () => { if (isMe) return openAgentDialog(); show('messages'); openConversation(person.id) },
        },
          avatar(person.agent?.avatar || 'engineer', 40),
          el('div', {},
            el('div', { class: 'person-real' }, person.name, person.onDuty && !isMe ? el('span', { class: 'duty-tag ai', text: t('panel.c.duty.peerTag') }) : null),
            agentOwnName(person.agent, person.name) ? el('div', { class: 'person-agent', text: person.agent.name }) : null,
            person.agent?.bio ? el('div', { class: 'person-bio', text: person.agent.bio }) : null,
            (person.clients || []).length ? el('div', { class: 'client-line', text: person.clients.map(clientLabel).join(' · ') }) : null)))
        if (!isMe) {
          const cb = el('input', { class: 'select-person', type: 'checkbox', checked: selected, 'aria-label': t('panel.c.dir.select', { name: person.name }) })
          cb.addEventListener('click', e => e.stopPropagation())
          cb.addEventListener('change', () => {
            if (cb.checked) state.selectedPeople.push(person)
            else state.selectedPeople = state.selectedPeople.filter(x => x.id !== person.id)
            const count = state.selectedPeople.length
            $('directory-selection-bar').hidden = !count
            syncDirectorySelection()
          })
          card.append(cb)
        }
        return card
      })))))
  }

  // How many people are picked, said on the bar at the bottom (drawn with the directory, so in its language).
  function syncDirectorySelection() {
    const count = state.selectedPeople.length
    if (count && $('directory-selection-count')) $('directory-selection-count').textContent = t('panel.c.dir.selected', { count })
  }

  async function loadDirectory() {
    if (!state.directoryLoaded) { state.directory = await api('directory'); state.directoryLoaded = true }
    renderDirectory()
  }

  function redrawDraft() {
    const d = state.draft
    if (!d) return
    if (!state.groupsOn && state.dialogMode === 'group') state.dialogMode = 'dm'
    const isGrp = state.dialogMode === 'group'
    const isProjGrp = isGrp && state.groupKindDraft === 'project'
    const canShareGroup = Boolean(state.groupsOn && !isGrp && d.kind === 'task' && d.people.length >= 2 && d.departments.length === 0)
    const shareGroupActive = Boolean(canShareGroup && d.shared)
    const busy = Boolean(state.dialogSubmitting)
    // 性质 决策: the question and its options take the place of the text, the files and the client to wake.
    const isDecision = !isGrp && d.kind === 'decision'
    const decisionHost = $('new-decision-fields')
    decisionHost.hidden = !isDecision
    if (isDecision && !decisionHost.childElementCount) renderDecisionEditor(decisionHost, d.decision)
    $('new-body-field').hidden = isDecision
    $('new-attach-field').hidden = isDecision
    $('dept-pills').hidden = isDecision

    for (const b of $('dialog-mode-seg').children) {
      b.disabled = busy
      b.setAttribute('aria-pressed', String(b.dataset.dmode === state.dialogMode))
    }
    for (const b of $('group-kind-seg').children) {
      b.disabled = busy
      b.setAttribute('aria-pressed', String(b.dataset.gkind === state.groupKindDraft))
    }
    for (const b of $('new-shared-seg').children) {
      b.disabled = busy
      b.setAttribute('aria-pressed', String((b.dataset.shared === 'true') === Boolean(d.shared)))
    }

    $('dialog-group-fields').hidden = !isGrp
    $('dialog-dm-fields').hidden = isGrp
    $('group-project-field').hidden = !isProjGrp
    // A project group holds whoever opens it and the people picked here, never the whole project; picking a whole
    // department at once is left to free groups, since in a project group that is the crowd nobody asked for.
    // A decision asks named people, so it has no department pills either.
    $('recipient-field-wrap').hidden = false
    $('dept-pills').hidden = isProjGrp || isDecision
    $('recipient-field-label').textContent = isProjGrp
      ? t('panel.c.compose.recipientsProject')
      : isGrp ? t('panel.c.compose.recipientsGroup') : isDecision ? t('panel.c.compose.recipientsDecision') : t('panel.c.compose.recipients')

    $('new-shared-field').hidden = !canShareGroup
    if (canShareGroup) {
      const hint = $('new-shared-hint')
      if (d.shared && d.people.length > 49) {
        hint.textContent = t('panel.c.compose.tooMany', { count: d.people.length })
        hint.classList.add('warn')
      } else if (d.shared) {
        hint.textContent = t('panel.c.compose.sharedHint')
        hint.classList.remove('warn')
      } else {
        hint.textContent = t('panel.c.compose.separateHint')
        hint.classList.remove('warn')
      }
    }

    const attachedTotal = trayCount(d.tray)
    $('new-agent-field').hidden = shareGroupActive || isDecision
    $('new-attach-share-tip').hidden = !shareGroupActive || attachedTotal > 0
    const panelSub = $('new-attach-panel')?.querySelector('[data-role="attach-drop-sub"]')
    if (panelSub) {
      panelSub.dataset.shared = String(shareGroupActive)
      panelSub.textContent = attachLimitText(shareGroupActive)
    }

    const sendBtn = $('new-message-send')
    sendBtn.disabled = busy || (!isGrp && trayBusy(d.tray))
    sendBtn.textContent = busy
      ? t('panel.c.compose.submitting')
      : isGrp
        ? (isProjGrp ? t('panel.c.compose.openProjectGroup') : t('panel.c.compose.createGroup'))
        : (isDecision ? t('panel.c.compose.sendDecision') : shareGroupActive ? t('panel.c.compose.sendGroupTask') : d.kind === 'task' ? t('panel.c.compose.sendTask') : t('common.action.send'))

    $('recipient-tags').replaceChildren(
      ...d.departments.map(dep => el('span', { class: 'recipient-tag' }, el('span', { text: dep.name }), el('button', { type: 'button', disabled: busy, onclick: () => { d.departments = d.departments.filter(x => x.id !== dep.id); redrawDraft() } }, icon('x', 11)))),
      ...d.people.map(p => el('span', { class: 'recipient-tag' }, el('span', { text: p.name }), el('button', { type: 'button', disabled: busy, onclick: () => { d.people = d.people.filter(x => x.id !== p.id); redrawDraft() } }, icon('x', 11)))))

    const depts = state.directory?.departments || []
    $('dept-pills').replaceChildren(...depts.map(dep => {
      const path = departmentPath(depts, dep.id)
      const on = d.departments.some(x => x.id !== undefined && x.id === dep.id)
      return el('button', {
        type: 'button',
        class: 'dept-pill',
        disabled: busy,
        'aria-pressed': String(on),
        text: path,
        onclick: () => {
          if (isGrp) {
            for (const m of dep.members || []) {
              if (m.id !== state.me?.id && !d.people.some(x => x.id === m.id)) d.people.push({ id: m.id, name: m.name })
            }
          } else {
            d.departments = on ? d.departments.filter(x => x.id !== dep.id) : [...d.departments, { id: dep.id, name: path, members: dep.members || [] }]
          }
          redrawDraft()
        },
      })
    }))

    $('new-attach-tags').replaceChildren(...[
      ...d.tray.files.map(f => renderTrayFileTag(f, {
        busy,
        onRemove: () => {
          f.xhr?.abort()
          if (f.previewUrl && !f.cachedGlobally) { try { URL.revokeObjectURL(f.previewUrl) } catch { /* ignore */ } }
          d.tray.files = d.tray.files.filter(x => x !== f)
          redrawDraft()
        },
      })),
      ...d.tray.entries.map(e => el('span', { class: 'composer-file-tag' },
        el('span', { text: e.title }),
        el('button', { type: 'button', disabled: busy, 'aria-label': t('panel.c.compose.removeEntry', { title: e.title }), onclick: () => { d.tray.entries = d.tray.entries.filter(x => x !== e); redrawDraft() } }, icon('x', 11)))),
      shareGroupActive && attachedTotal > 0 ? el('span', { class: 'share-read-tip', text: t('panel.c.compose.groupCanRead') }) : null,
    ].filter(Boolean))
  }

  // 性质: a plain message, a job to report back on, or a decision. Drawn from the draft, so a change of language while
  // the dialog is open draws it again with what was picked.
  function renderNewKindSwitch() {
    const kinds = [['message', t('panel.c.compose.kindMessage')], ['task', t('panel.c.compose.kindTask')], ...(state.decisionsStart ? [['decision', t('panel.c.compose.kindDecision')]] : [])]
    const kindSw = el('div', { class: 'seg' },
      ...kinds.map(([k, lbl]) => el('button', {
        type: 'button',
        'aria-pressed': String(k === state.draft?.kind),
        text: lbl,
        onclick: e => {
          if (state.dialogSubmitting || !state.draft) return
          state.draft.kind = k
          for (const b of kindSw.children) b.setAttribute('aria-pressed', String(b === e.currentTarget))
          redrawDraft()
        },
      })))
    $('new-kind-host').replaceChildren(kindSw)
  }
  I18N.onChange(() => {
    if (!$('new-message-dialog')?.open || !state.draft) return
    renderNewKindSwitch()
    const none = $('group-project-select')?.querySelector('option[data-none]')
    if (none) none.textContent = t('panel.c.compose.noProjects')
    redrawDraft()
  })
  function openNewMessage(preselected = [], mode = 'dm') {
    state.dialogSubmitting = false
    state.dialogMode = state.groupsOn ? mode : 'dm'
    const existingProjectIds = new Set(state.groups.filter(g => g.kind === 'project' && g.project?.id).map(g => g.project.id))
    const ownedProjects = state.projects.filter(p => !p.personal && p.role === 'owner' && !existingProjectIds.has(p.id))
    state.groupKindDraft = 'topic'
    const initPeople = (Array.isArray(preselected) ? preselected : []).map(p => ({ id: p.id, name: p.name || p.realName }))
    const initKind = state.dialogMode === 'dm' && state.groupsOn && initPeople.length >= 2 ? 'task' : 'message'

    state.draft = {
      people: initPeople,
      departments: [],
      kind: initKind,
      shared: true,
      pendingReq: null,
      tray: newTray(),
      decision: newDecisionDraft(),
    }
    $('new-decision-fields').replaceChildren()

    $('group-project-select').replaceChildren(...(ownedProjects.length
      ? ownedProjects.map(p => el('option', { value: p.id, text: p.name }))
      : [el('option', { value: '', text: t('panel.c.compose.noProjects'), 'data-none': '' })]))
    $('group-name-input').value = ''
    $('group-notice-input').value = ''
    $('recipient-search').value = ''; $('new-body').value = ''; $('new-agent').value = ''; $('recipient-suggestions').hidden = true

    const isDialogShared = () => {
      const cur = state.draft
      return Boolean(cur && state.groupsOn && state.dialogMode !== 'group' && cur.kind === 'task' && cur.people.length >= 2 && cur.departments.length === 0 && cur.shared)
    }

    renderNewKindSwitch()
    $('new-attach-panel').replaceChildren(buildAttachPanel(state.draft.tray, redrawDraft, undefined, { shareTip: isDialogShared, inlineBanner: false }))
    redrawDraft()
    $('new-message-dialog').showModal()
    if (!state.directoryLoaded) guard(async () => { state.directory = await api('directory'); state.directoryLoaded = true; redrawDraft() })()
  }

  const submitDialog = guard(async () => {
    const d = state.draft
    if (!d || state.dialogSubmitting) return

    if (state.dialogMode === 'group') {
      if (!state.groupsOn) {
        disableGroupsFeature()
        return toast(t('panel.c.compose.groupsOff'), 'warn')
      }
      const name = $('group-name-input').value.trim()
      const purpose = $('group-notice-input').value.trim()
      if (state.groupKindDraft === 'project') {
        const projId = $('group-project-select').value
        if (!projId) return toast(t('panel.c.compose.pickProject'), 'warn')
        const projObj = state.projects.find(p => p.id === projId)
        const finalName = name || projObj?.name || ''
        const memberIds = [...new Set(d.people.map(p => p.id).filter(id => id && id !== state.me?.id))]
        if (memberIds.length > 49) return toast(t('panel.c.compose.projectGroupMax'), 'warn')
        state.dialogSubmitting = true
        redrawDraft()
        let res
        try {
          res = await api('groups', {
            method: 'POST',
            body: {
              projectId: projId,
              ...(finalName ? { name: finalName } : {}),
              ...(purpose ? { purpose } : {}),
              memberIds,
            },
          })
        } catch (err) {
          state.dialogSubmitting = false
          redrawDraft()
          if (err.code === 'GROUP_UNAVAILABLE') {
            disableGroupsFeature()
            return toast(err.message || t('panel.c.compose.groupsOff'), 'warn')
          }
          if (err.status === 404) {
            state.projects = state.projects.filter(p => p.id !== projId)
            return toast(err.message || t('panel.c.compose.projectGone'), 'warn')
          }
          throw err
        }
        state.dialogSubmitting = false
        if (res.group) syncGroupSummaryFromDetail({ group: res.group })
        $('new-message-dialog').close()
        show('messages')
        toast(t('panel.c.compose.projectGroupOpened', { name: res.group.name, count: res.group.memberCount || memberIds.length + 1 }))
        try {
          await loadMessages(true)
          await openGroup(res.group.id)
        } catch (refreshErr) {
          if (refreshErr instanceof Expired) return gate(t('panel.c.common.sessionExpired'))
          toast(t('panel.c.compose.projectGroupSyncLater'), 'warn')
        }
        return
      }

      if (!name) return toast(t('panel.c.compose.groupNameNeeded'), 'warn')
      const memberIds = [...new Set(d.people.map(p => p.id).filter(id => id && id !== state.me?.id))]
      if (memberIds.length > 49) return toast(t('panel.c.compose.groupMax'), 'warn')

      d.groupReq = resolveRequestId(d.groupReq, JSON.stringify({ name, purpose, memberIds: [...memberIds].sort() }))
      state.dialogSubmitting = true
      redrawDraft()
      let res
      try {
        res = await api('groups', {
          method: 'POST',
          body: {
            name,
            ...(purpose ? { purpose } : {}),
            memberIds,
            requestId: d.groupReq.requestId,
          },
        })
      } catch (err) {
        state.dialogSubmitting = false
        redrawDraft()
        if (err.code === 'GROUP_UNAVAILABLE') {
          disableGroupsFeature()
          return toast(err.message || t('panel.c.compose.groupsOff'), 'warn')
        }
        throw err
      }
      state.dialogSubmitting = false
      if (res.group) syncGroupSummaryFromDetail({ group: res.group })
      $('new-message-dialog').close()
      show('messages')
      toast(t('panel.c.compose.groupCreated', { name: res.group.name }))
      try {
        await loadMessages(true)
        await openGroup(res.group.id)
      } catch (refreshErr) {
        if (refreshErr instanceof Expired) return gate(t('panel.c.common.sessionExpired'))
        toast(t('panel.c.compose.groupSyncLater'), 'warn')
      }
      return
    }

    if (d.kind === 'decision') return submitDecisionDraft(d)
    const body = $('new-body').value.trim()
    const names = d.people.map(p => p.name)
    if (!names.length && !d.departments.length) return toast(t('panel.c.compose.recipientsNeeded'), 'warn')
    if (!body && !trayCount(d.tray)) return toast(t('panel.c.compose.bodyNeeded'), 'warn')
    // A file still going up, or one that never arrived, would be left out of the message without a word.
    if (trayBusy(d.tray)) return toast(t('panel.c.compose.uploading'), 'warn')
    if (trayFailed(d.tray)) return toast(t('panel.c.compose.uploadFailed'), 'warn')

    const canShareGroup = Boolean(state.groupsOn && d.kind === 'task' && d.people.length >= 2 && d.departments.length === 0)
    const shareGroupActive = Boolean(canShareGroup && d.shared)
    if (shareGroupActive && d.people.length > 49) {
      return toast(t('panel.c.compose.tooManyShared'), 'warn')
    }

    const attachUris = d.tray.entries.map(e => e.uri)
    const fileIds = d.tray.files.filter(f => f.state === 'ready' && f.fileId).map(f => f.fileId)
    if (shareGroupActive) {
      const fp = JSON.stringify({ to: names, body, kind: d.kind, shared: true, attach: attachUris, files: fileIds })
      d.pendingReq = resolveRequestId(d.pendingReq, fp)
    }

    state.dialogSubmitting = true
    redrawDraft()
    let result
    try {
      result = await api('messages', {
        method: 'POST',
        body: {
          ...(names.length ? { to: names.length === 1 && !d.departments.length ? names[0] : names } : {}),
          ...(d.departments.length ? { departments: d.departments.map(x => x.id) } : {}),
          body,
          kind: d.kind,
          ...(shareGroupActive ? { shared: true, requestId: d.pendingReq.requestId } : {}),
          ...(!shareGroupActive && $('new-agent').value ? { agent: $('new-agent').value } : {}),
          attach: attachUris,
          files: fileIds,
        },
      })
    } catch (err) {
      state.dialogSubmitting = false
      redrawDraft()
      if (err.code === 'GROUP_UNAVAILABLE') {
        disableGroupsFeature()
        return toast(err.message || t('panel.c.compose.groupsOff'), 'warn')
      }
      throw err
    }
    state.dialogSubmitting = false
    d.pendingReq = null
    // Clear tray before dialog close handler so nothing already sent is aborted or left behind
    d.tray = newTray()
    $('new-message-dialog').close()
    show('messages')

    if (result.shared === false) {
      disableGroupsFeature()
    }
    if (result.shared === false && result.note) {
      toast(result.note, 'warn')
    } else {
      toast(result.group?.id ? t('panel.c.compose.groupTaskSent', { name: result.group.name }) : t('panel.c.compose.sent'))
    }

    try {
      await loadMessages(true)
      if (result.group?.id) await openGroup(result.group.id)
      else if (result.toId) await openConversation(result.toId)
      else if (result.task) openTask(result.task)
    } catch (refreshErr) {
      if (refreshErr instanceof Expired) return gate(t('panel.c.common.sessionExpired'))
      toast(t('panel.c.compose.sentSyncLater'), 'warn')
    }
  })
