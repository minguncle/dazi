  function openQuickSearch() {
    if (!quickDialog.open) quickDialog.showModal()
    quickInput.focus()
    quickInput.select()
  }
  function searchRow(text, open) {
    return el('button', { type: 'button', text, onclick: guard(async () => { quickDialog.close(); await open() }) })
  }
  async function openSearchPeer(peerId, messageId) {
    const path = 'messages/peer/' + encodeURIComponent(peerId)
    const found = await api(path + (messageId ? '?check=' + encodeURIComponent(messageId) : ''))
    if (messageId && !found.checked) return toast(t('panel.a.search.gone'), 'warn')
    for (const m of [...(found.messages || []), found.checked].filter(Boolean)) {
      if (state.prunedDmIds.has(m.id)) continue
      const list = m.mine ? state.sent : state.inbox
      if (!list.some(row => row.id === m.id)) list.push(m)
    }
    await openConversation(peerId)
    if (messageId && found.checked && openDmPeer() === peerId) {
      await loadDmHistoryTo(peerId, found.checked)
      if (openDmPeer() !== peerId) return
      renderDetail()
    }
    if (messageId) requestAnimationFrame(() => flashTimelineNode('msg:' + messageId))
  }
  function queueQuickSearch() {
    const q = quickInput.value.trim(), generation = ++quickGeneration
    clearTimeout(quickTimer)
    quickResults.replaceChildren()
    if (!q) return
    quickTimer = setTimeout(async () => {
      try {
        const found = await api('global-search', { method: 'POST', body: { q } })
        if (generation !== quickGeneration || !quickDialog.open) return
        const section = (key, rows) => {
          if (rows?.length) quickResults.append(el('h3', { text: t(key) }), ...rows)
        }
        section('panel.a.search.people', found.contacts.map(p => searchRow(p.name, () => openConversation(p.id))))
        section('panel.a.search.chats', [...found.groups.map(g => searchRow(g.name, () => openGroup(g.id))), ...found.conversations.map(c => searchRow(c.peerName, () => openSearchPeer(c.peerId)))])
        section('panel.a.search.messages', found.messages.map(m => searchRow([m.groupName || m.peerName, plainSnippet((m.hitOn === 'outcome' ? m.outcomeNote : m.body) || m.attachments?.[0]?.fileName || '', 120)].filter(Boolean).join(' · '), () => m.chatType === 'group' ? jumpToGroupMessage(m.groupId, m.id, { seq: m.seq }) : openSearchPeer(m.peerId, m.id))))
        section('panel.a.search.files', found.files.map(f => searchRow(f.title, () => openConflictEntry(f.project, f.uri, f.title))))
        if (!quickResults.childElementCount) quickResults.textContent = t('panel.a.search.empty')
        if (['partial', 'timeout', 'error'].includes(found.filesStatus) || ['partial', 'error'].includes(found.contactsStatus)) quickResults.append(el('p', { text: t('panel.a.search.partial') }))
      } catch {
        if (generation === quickGeneration) quickResults.textContent = t('panel.a.search.failed')
      }
    }, 180)
  }
  quickInput.addEventListener('input', queueQuickSearch)
  quickDialog.addEventListener('close', () => { ++quickGeneration; clearTimeout(quickTimer); quickInput.value = ''; quickResults.replaceChildren() })
  $('global-search-open').addEventListener('click', openQuickSearch)
  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k' && state.me) { e.preventDefault(); openQuickSearch() }
  })
  $('conversation-search').addEventListener('input', renderList)
  $('new-message').addEventListener('click', () => openNewMessage([], 'dm'))
  $('dialog-mode-seg').addEventListener('click', e => {
    const b = e.target.closest('button[data-dmode]')
    if (b) { state.dialogMode = b.dataset.dmode; redrawDraft() }
  })
  $('group-kind-seg').addEventListener('click', e => {
    const b = e.target.closest('button[data-gkind]')
    if (b) {
      state.groupKindDraft = b.dataset.gkind
      if (state.groupKindDraft === 'project') {
        const p = state.projects.find(x => x.id === $('group-project-select').value)
        if (p && !$('group-name-input').value.trim()) $('group-name-input').value = p.name
      }
      redrawDraft()
    }
  })
  $('new-shared-seg').addEventListener('click', e => {
    const b = e.target.closest('button[data-shared]')
    if (b && state.draft) { state.draft.shared = b.dataset.shared === 'true'; redrawDraft() }
  })
  $('group-project-select').addEventListener('change', e => {
    const p = state.projects.find(x => x.id === e.target.value)
    if (p) $('group-name-input').value = p.name
  })
  $('recipient-search').addEventListener('input', guard(async () => {
    const q = $('recipient-search').value.trim(), list = $('recipient-suggestions'), d = state.draft
    if (!q || !d) { list.hidden = true; return }
    const data = await api(`people?q=${encodeURIComponent(q)}`)
    const people = (data.people || []).filter(p => !d.people.some(x => x.id === p.id))
    list.replaceChildren(...people.map(p => el('li', {}, el('button', {
      type: 'button',
      text: p.name,
      onclick: () => { d.people.push(p); $('recipient-search').value = ''; list.hidden = true; redrawDraft() },
    }))))
    list.hidden = !people.length
  }))
  $('new-message-send').addEventListener('click', submitDialog)
  // Closing the dialog drops what was going up for it.
  $('new-message-dialog').addEventListener('close', () => { state.dialogSubmitting = false; dropTray(state.draft?.tray); state.draft = null; $('recipient-suggestions').hidden = true })
  $('new-body').addEventListener('paste', e => {
    const pasted = pastedFiles(e)
    if (!pasted.length || !state.draft || state.dialogSubmitting) return
    e.preventDefault(); addLocalFiles(state.draft.tray, pasted, redrawDraft, { fromPaste: true })
  })
  dropTarget($('new-message-content'), files => { if (!state.draft || state.dialogSubmitting) return false; if (files) addLocalFiles(state.draft.tray, files, redrawDraft); return true })
  const canDropComposer = () => {
    const d = getComposerDraft(state.composerTarget)
    if (!$('conversation-input') || !d?.tray || d.sending) return null
    if (state.composerTarget?.startsWith('group:')) {
      const gid = state.composerTarget.slice(6)
      const grp = state.groupDetails.get(gid)?.group || state.groups.find(g => g.id === gid)
      if (!state.groupsOn || !grp || !canWriteGroup(grp)) return null
    }
    return d
  }
  dropTarget($('chat-pane'), files => {
    // A conversation with an app that takes replies has its own box: files go to that reply.
    if (!$('conversation-input') && state.appDrop?.node?.isConnected) { if (files) state.appDrop.take(files); return true }
    const d = canDropComposer()
    if (!d) return false
    if (files) addLocalFiles(d.tray, files, syncComposerExtras)
    return true
  })
  // Pasting a screenshot routes by event target first (dialog > inline reply popover > main composer popover),
  // ignores ordinary editable inputs outside popovers, and falls back to open popover or focused chat pane.
  document.addEventListener('paste', e => {
    if (e.defaultPrevented) return
    const pasted = pastedFiles(e)
    if (!pasted.length) return
    const target = e.target instanceof Element ? e.target : null
    const acceptReport = () => {
      const tray = state.reportAttachOpenKey ? state.reportTrays.get(state.reportAttachOpenKey) : null
      if (!tray || state.submittingKeys.has(state.reportAttachOpenKey)) return false
      e.preventDefault()
      addLocalFiles(tray, pasted, tray.redraw || renderDetail, { fromPaste: true })
      state.reportAttachOpenKey = null
      renderDetail()
      return true
    }
    const acceptComposer = ({ closePop = false } = {}) => {
      const d = canDropComposer()
      if (!d) return false
      e.preventDefault()
      addLocalFiles(d.tray, pasted, syncComposerExtras, { fromPaste: true })
      if (closePop) {
        state.composerPicker = false
        $('composer-pop-host')?.replaceChildren()
        $('conversation-input')?.focus()
      }
      return true
    }
    const openDialog = target?.closest?.('dialog[open]')
    if (openDialog) {
      if (openDialog.id === 'new-message-dialog' && state.draft && !state.dialogSubmitting) {
        e.preventDefault()
        addLocalFiles(state.draft.tray, pasted, redrawDraft, { fromPaste: true })
      }
      return
    }
    if (target?.closest?.('.inline-reply-pop')) { acceptReport(); return }
    if (target?.closest?.('#composer-pop-host')) { acceptComposer({ closePop: true }); return }
    if (target?.closest?.('input, textarea, [contenteditable]:not([contenteditable="false"])')) return
    if ($('new-message-dialog')?.open) {
      if (!state.draft || state.dialogSubmitting) return
      e.preventDefault()
      addLocalFiles(state.draft.tray, pasted, redrawDraft, { fromPaste: true })
      return
    }
    if (document.querySelector('dialog[open]')) return
    if (state.reportAttachOpenKey && acceptReport()) return
    if (state.composerPicker && acceptComposer({ closePop: true })) return
    if (target?.closest?.('#chat-pane')) {
      if (!$('conversation-input') && state.appDrop?.node?.isConnected) { e.preventDefault(); state.appDrop.take(pasted); return }
      acceptComposer()
    }
  })
  // A file dropped beside the places that take one is not opened in place of the panel.
  for (const type of ['dragover', 'drop']) window.addEventListener(type, e => { if (hasFiles(e)) e.preventDefault() })
  $('new-message-close').addEventListener('click', () => $('new-message-dialog').close())
  $('new-message-cancel').addEventListener('click', () => $('new-message-dialog').close())

  $('tab-messages').addEventListener('click', () => show('messages'))
  $('tab-directory').addEventListener('click', () => show('directory'))
  $('tab-files').addEventListener('click', () => show('files'))
  $('settings-back').addEventListener('click', closeSettings)
  // Esc 退出设置，回到进设置前的那一页。先于各处自己的 Esc 看一眼：有浮层开着、正在录快捷键、正在框里打字或有展开的
  // 小面板时不管，那一下归它们；都没有才退出。
  window.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey || e.altKey) return
    if (!$('settings').classList.contains('on') || clientShortcutRecording || state.quickOpen) return
    if (document.querySelector('dialog[open]') || ['msg-context-menu', 'agent-pick-menu', 'profile-menu', 'head-pop', 'duty-card', 'lane-report-modal', 'lane-eval-modal', 'forward-modal', 'quick-open-backdrop'].some(id => $(id) && !$(id).hidden)) return
    if (e.target?.closest?.('input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=button]), textarea, select, [contenteditable="true"]')) return
    if ($('settings').querySelector('[aria-expanded="true"]')) return
    // 焦点在「?」说明上：这一下只收起说明。焦点在行内编辑那一块里（比如刚 Tab 到「保存」）：不退，免得丢了没存的字。
    const help = e.target?.closest?.('.settings-help')
    if (help) { e.preventDefault(); e.stopImmediatePropagation(); document.activeElement?.blur?.(); return }
    if (e.target?.closest?.('.settings-inline-form, form')) return
    // 这一下归设置了：不再往下传，别的页（知识库阅读、群详情）不跟着收。
    e.preventDefault()
    e.stopImmediatePropagation()
    closeSettings()
  }, true)
  document.querySelectorAll('[data-settings-tab]').forEach(button => button.addEventListener('click', () => renderSettings(button.dataset.settingsTab)))
  // The row the arrow keys are on is marked only while the keys are in use.
  $('tree').addEventListener('pointermove', () => { delete $('tree').dataset.keys })
  $('kb-search-clear').addEventListener('click', () => {
    $('file-search').value = ''
    state.kbSearch = null
    state.kbShown.delete('flat')
    state.kbFocusIdx = 0
    renderKbExplorer()
    $('file-search').focus()
  })
  $('kb-confirm-ok').addEventListener('click', () => resolveKbConfirm(true))
  $('kb-confirm-cancel').addEventListener('click', () => resolveKbConfirm(false))
  $('kb-confirm-close').addEventListener('click', () => resolveKbConfirm(false))
  $('kb-confirm-dialog').addEventListener('cancel', e => {
    e.preventDefault()
    resolveKbConfirm(false)
  })
  $('kb-confirm-dialog').addEventListener('click', e => {
    if (e.target === $('kb-confirm-dialog')) resolveKbConfirm(false)
  })

  for (const id of ['chat-back', 'dir-back']) {
    $(id).addEventListener('click', () => $('app').classList.remove('show-main'))
  }
  $('files-back').addEventListener('click', () => {
    if (state.kbMobileDetail) {
      guardKbUnsaved(() => {
        state.kbMobileDetail = false
        renderKbReader()
      })
      return
    }
    guardKbUnsaved(() => {
      show('messages')
      $('app').classList.remove('show-main')
    })
  })
  $('my-agent-card').addEventListener('click', openAgentDialog)
  // 值守: the pill, its small menu, and what closes them; the state is looked at again when the page comes back into sight.
  $('duty-pill').addEventListener('click', () => onDutyPill())
  $('duty-open-log').addEventListener('click', () => openDutyPage('log'))
  $('duty-stop').addEventListener('click', () => stopDuty())
  document.addEventListener('click', e => { if (!e.target.closest?.('.side-me')) closeDutyPops() })
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeDutyPops() })
  document.addEventListener('visibilitychange', () => { if (live && state.me && !document.hidden) refreshDuty() })
  // The link of a notice followed in a page that is already open.
  window.addEventListener('hashchange', () => {
    if (!dutyInLink(location.hash)) return
    history.replaceState(null, '', location.pathname)
    openDutyRecord()
  })
  $('open-agent-edit').addEventListener('click', () => { $('profile-menu').hidden = true; openAgentDialog() })
  $('open-settings').addEventListener('click', () => { $('profile-menu').hidden = true; show('settings') })
  // Inside the desktop client: its own settings are the 客户端 tab here. The client's 设置 buttons (top bar, tray,
  // floating bar) open it (detail `client`, or `client:notify` for the reminders), and the client is told this page
  // has it, so those buttons lead here and not to nothing.
  if (clientSettingsShell()) {
    const clientTab = document.querySelector('[data-settings-tab="client"]')
    if (clientTab) clientTab.hidden = false
    window.addEventListener('zhiyuan-open-settings', event => {
      const [what, part] = String(event?.detail || 'client').split(':')
      if (what !== 'client') return
      state.settingsTab = 'client'
      state.clientSettingsPart = part || ''
      show('settings')
    })
    try { Promise.resolve(clientSettingsShell().ready?.()).catch(() => {}) } catch { /* an older client: its buttons keep their own page */ }
  }
  $('open-report').addEventListener('click', openReportDialog)
  $('report-close').addEventListener('click', () => $('report-dialog').close())
  $('report-cancel').addEventListener('click', () => $('report-dialog').close())
  $('report-submit').addEventListener('click', submitReport)
  $('report-to-search').addEventListener('input', () => { searchReportTo() })
  $('agent-dialog-close').addEventListener('click', () => $('agent-dialog').close())
  $('agent-dialog-cancel').addEventListener('click', () => $('agent-dialog').close())
  $('agent-dialog-save').addEventListener('click', saveAgent)
  $('agent-avatar-file').addEventListener('change', guard(async () => {
    const file = $('agent-avatar-file').files?.[0]
    $('agent-avatar-file').value = ''
    if (!file) return
    const data = await api('agent/avatar', { method: 'POST', body: { image: await readPicture(file) } })
    state.ownAvatar = data.avatar; state.agentDraft = data.avatar
    renderAgentChoices(); toast(t('panel.c.agent.avatarUploaded'))
  }))

  $('profile-agent-pref').querySelector('select').addEventListener('change', guard(async event => {
    const select = event.currentTarget
    select.disabled = true
    try { state.agentPrefs = await api('settings/agent-prefs', { method: 'PUT', body: { primaryAgent: select.value || null } }) }
    finally { select.value = state.agentPrefs?.primaryAgent || ''; select.disabled = false }
    if (state.settingsTab === 'preferences' && !$('settings').hidden) renderSettings('preferences')
  }))
  $('profile-trigger').addEventListener('click', e => {
    const pref = $('profile-agent-pref')
    pref.hidden = !state.agentPrefs
    if (state.agentPrefs) {
      const select = pref.querySelector('select')
      select.replaceChildren(el('option', { value: '', text: t('panel.c.prefs.agentAuto') }),
        ...state.agentPrefs.supportedPrimary.map(id => el('option', { value: id, text: clientLabel(id) })))
      select.value = state.agentPrefs.primaryAgent || ''
    }

    e.stopPropagation()
    const menu = $('profile-menu')
    menu.hidden = !menu.hidden
    $('profile-trigger').setAttribute('aria-expanded', String(!menu.hidden))
  })
  $('refresh').addEventListener('click', guard(async () => { $('profile-menu').hidden = true; await loadMessages(); toast(t('panel.c.prefs.synced')) }))
  $('notify').addEventListener('click', () => {
    $('profile-menu').hidden = true
    if (notifyOn()) turnNotifyOff()
    else turnNotifyOn()
  })
  $('logout').addEventListener('click', async () => { try { await api('logout', { method: 'POST' }) } catch { /* ignore */ }
    // In the desktop client: forget the session in both places. A client that can wipe its WebView (signOut) wipes it
    // and brings the window back to the welcome page itself; an older client, or a wipe that failed, goes back from here.
    if (inClient()) {
      token = null; dropSession();
      if (typeof window.__zhiyuanShell.signOut === 'function') {
        try { await window.__zhiyuanShell.signOut(); return } catch { /* fall back to the page's own way back */ }
      }
      return location.replace('/client')
    }
    gate(t('panel.c.session.signedOut'))
  })

  $('directory-search').addEventListener('input', renderDirectory)
  $('directory-selection-send').addEventListener('click', () => { const list = [...state.selectedPeople]; state.selectedPeople = []; $('directory-selection-bar').hidden = true; renderDirectory(); openNewMessage(list, 'dm') })
  $('directory-selection-group').addEventListener('click', () => { const list = [...state.selectedPeople]; state.selectedPeople = []; $('directory-selection-bar').hidden = true; renderDirectory(); openNewMessage(list, 'group') })

  $('mode-tree').addEventListener('click', () => setFileMode('tree'))
  $('mode-mine').addEventListener('click', () => setFileMode('mine'))
  $('file-search').addEventListener('input', () => { state.kbFocusIdx = 0; state.kbShown.delete('flat'); scheduleKbSearch(); renderKbExplorer() })
  $('file-project').addEventListener('change', () => { state.kbFocusIdx = 0; renderKbExplorer() })
  $('viewer-close').addEventListener('click', () => $('viewer').close())
  // A frame left loading would go on playing its video or sound behind the closed reader.
  $('viewer').addEventListener('close', () => { previewSeq++; clearViewerFrame() })

  const openGroupDrawerFromHead = e => {
    if (!state.current?.startsWith('group:') || !state.groupsOn) return
    if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return
    if (e.type === 'keydown') e.preventDefault()
    if (!state.drawerOpen) {
      state.drawerOpen = true
      renderDetail()
    }
  }
  for (const headId of ['chat-title', 'chat-head-avatar']) {
    $(headId)?.addEventListener('click', openGroupDrawerFromHead)
    $(headId)?.addEventListener('keydown', openGroupDrawerFromHead)
  }
