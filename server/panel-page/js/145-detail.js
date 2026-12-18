
  function renderDetail() {
    if ($('lane-reader')?.open) drawLaneReader()
    if (composingInDetail()) { detailOwed = true; return }
    // An open agent menu follows its button once the conversation is drawn again, and goes when the button did.
    if (agentMenu) queueMicrotask(positionAgentMenu)
    // A reply being typed under a message is drawn anew with its text: the focus and the caret go with it.
    const typing = document.activeElement?.matches?.('#message-detail [data-act-key] .inline-reply-input') ? document.activeElement : null
    if (typing) {
      const actKey = typing.closest('[data-act-key]').dataset.actKey, from = typing.selectionStart, to = typing.selectionEnd
      queueMicrotask(() => {
        if (typing.isConnected || (document.activeElement && document.activeElement !== document.body)) return
        const again = document.querySelector(`#message-detail [data-act-key="${CSS.escape(actKey)}"] .inline-reply-input`)
        if (!again) return
        again.focus({ preventScroll: true })
        try { again.setSelectionRange(from, to) } catch { /* not every input keeps a selection */ }
      })
    }
    // What the page put the focus on for a hand-over, drawn anew: the focus goes to the new copy, only if it was still there.
    if (focusMark) {
      if (focusStillMarked()) {
        const mark = focusMark
        queueMicrotask(() => {
          if (focusMark !== mark) return
          if (document.activeElement && document.activeElement !== document.body) return
          focusAfterHandoff(mark.key, mark.anchorId && agentAnchor(mark.anchorId) ? mark.anchorId : '')
        })
      } else focusMark = null
    }
    const box = $('message-detail'), composerHost = $('conversation-composer'), ws = $('chat-workspace'), tools = $('chat-head-tools'), pinHost = $('group-pin-host'), headAv = $('chat-head-avatar'), titleEl = $('chat-title')
    if (!box) return
    // AI 值守中 beside the name: only in a conversation with a colleague whose AI is on duty (set below).
    const dutyTag = $('chat-duty-tag')
    if (dutyTag) dutyTag.hidden = true
    const inGroupView = Boolean(state.current?.startsWith('group:') && state.groupsOn)
    const laneHost = $('group-lanes')
    const sameLane = inGroupView && laneHost?.dataset.target === state.current
    const laneScroll = sameLane && !laneHost.hidden ? laneHost.scrollTop : null
    const laneAtEnd = laneScroll == null || laneHost.scrollHeight - laneHost.clientHeight - laneScroll < 24
    ws.classList.remove('lanes-open')
    if (laneHost) {
      laneHost.hidden = true
      laneHost.replaceChildren()
      laneHost.dataset.target = inGroupView ? state.current : ''
    }
    ws.classList.toggle('drawer-open', state.drawerOpen)
    if (pinHost && !inGroupView) { pinHost.hidden = true; pinHost.replaceChildren() }
    if (headAv && !inGroupView) { headAv.hidden = true; headAv.replaceChildren() }
    for (const headNode of [titleEl, headAv]) {
      if (!headNode) continue
      headNode.classList.toggle('is-group-trigger', inGroupView)
      if (inGroupView) {
        headNode.setAttribute('role', 'button')
        headNode.setAttribute('tabindex', '0')
        headNode.setAttribute('title', t('panel.c.stage.groupDetailsHint'))
      } else {
        headNode.removeAttribute('role')
        headNode.removeAttribute('tabindex')
        headNode.removeAttribute('title')
      }
    }

    const themeBtn = el('button', {
      type: 'button',
      id: 'btn-theme',
      class: 'icon-btn',
      title: t('panel.c.stage.theme'),
      'aria-label': t('panel.c.stage.theme'),
      onclick: toggleTheme,
    }, icon('moon', 15))

    // Opening any conversation is leaving the install guide.
    if (state.current) { state.installGuide = false; state.guideReturn = null }
    if (!state.current) {
      state.detailTarget = ''; state.composerTarget = ''
      $('chat-title').textContent = t('common.brand.name')
      $('chat-sub').textContent = ''
      tools.replaceChildren(themeBtn)
      composerHost.replaceChildren()
      if (state.installGuide) $('chat-title').textContent = t('panel.c.help.install')
      box.replaceChildren(state.installGuide
        ? renderOnboarding()
        : welcomeWanted()
          ? renderWelcome()
          : el('div', { class: 'chat-empty view-enter' },
            state.agentJustConnected ? renderConnectedNote() : null,
            el('strong', { text: t('panel.c.stage.emptyTitle') }),
            el('p', { text: state.groupsOn ? t('panel.c.stage.emptyGroups') : t('panel.c.stage.emptyNoGroups') }),
            el('button', { type: 'button', class: 'primary', text: state.groupsOn ? t('panel.c.stage.startGroups') : t('panel.c.stage.start'), onclick: () => openNewMessage() })))
      renderContextDrawer()
      return
    }

    if (state.current === 'conflicts') {
      renderConflictsListView(box, tools, composerHost, themeBtn)
      renderContextDrawer()
      return
    }

    if (state.current.startsWith('decision:')) {
      renderDecisionPage(box, tools, composerHost, themeBtn)
      renderContextDrawer()
      return
    }

    if (state.current.startsWith('task:')) {
      // Only arriving at the task plays the entrance; a refresh of what is already on screen must not fade it in again.
      const isSwitch = state.detailTarget !== state.current
      state.detailTarget = state.current; state.composerTarget = ''
      composerHost.replaceChildren(); tools.replaceChildren(themeBtn)
      const task = state.tasks.find(taskItem => taskItem.id === state.current.slice(5))
      if (task?.groupId && state.groupsOn) { openGroup(task.groupId); return }
      $('chat-title').textContent = t('panel.c.stage.task.title')
      const activeTaskTotal = task ? Math.max(0, (task.total || 0) - (task.cancelled || 0)) : 0
      const doneTaskSum = task ? (task.done || 0) + (task.replied || 0) : 0
      $('chat-sub').textContent = task
        ? (activeTaskTotal === 0 && (task.cancelled || 0) > 0 ? t('panel.c.stage.task.settled') : t('panel.c.stage.task.progress', { done: doneTaskSum, total: activeTaskTotal }))
        : ''
      if (!task) { box.replaceChildren(el('div', { class: 'chat-empty', text: t('panel.c.stage.task.missing') })); return }

      // The whole job as it was sent, what went with it, and what each person brought back: none of it is cut short.
      const headline = plainSnippet(task.body, 90) || t('panel.c.stage.task.fallback')
      const fullBody = String(task.body || '').trim()
      const firstMessage = task.people[0]?.message
      const sourceMessage = state.sent.find(m => m.id === firstMessage)
      const taskFiles = sourceMessage?.attachments?.length
        ? sourceMessage.attachments
        : (task.attachments || []).map(a => sourceMessage?.attachments?.find(x => (a.uri && x.uri === a.uri) || (a.fileId && x.fileId === a.fileId)) || a)
      const counts = [t('panel.c.stage.task.total', { count: task.total }), task.cancelled ? t('panel.c.stage.task.cancelled', { count: task.cancelled }) : '', task.declined ? t('panel.c.stage.task.declined', { count: task.declined }) : '', task.unread ? t('panel.c.stage.task.unread', { count: task.unread }) : ''].filter(Boolean).join(' · ')
      box.replaceChildren(el('div', { class: `task-detail${isSwitch ? ' view-enter' : ''}` },
        el('div', { class: 'chat-head-meta', text: t('panel.c.stage.task.sentAt', { at: when(task.sentAt), counts }) }),
        el('h2', { text: headline }),
        fullBody && fullBody.replace(/\s+/g, ' ') !== headline ? el('div', { class: 'task-full' }, ...renderRichBodyNodes(fullBody)) : null,
        firstMessage && taskFiles.length ? renderAttachList(firstMessage, taskFiles, `task:${task.id}`) : null,
        renderMissionCard(task.people, { receipts: true, taskObj: task, defaultExpanded: true }),
        el('div', { class: 'task-people' },
          ...task.people.map(p => {
            const isMe = Boolean(p.id && p.id === state.me?.id)
            const avId = isMe ? (state.myAgent?.avatar || 'lead') : contactFor(p.id || `name:${p.name}`).avatar
            const personMsg = p.message ? allDmMessages().find(x => x.id === p.message) : null
            const canClosePerson = Boolean(personMsg?.canClose && !isDmTaskSettled(personMsg))
            return el('div', { class: 'task-person' },
              avatar(avId, 32),
              el('div', {}, el('strong', { text: p.name }), p.note ? el('div', { class: 'mission-note' }, ...renderRichBodyNodes(p.note)) : null),
              el('span', { class: 'conv-side' },
                canClosePerson ? el('button', { type: 'button', class: 'ghost', disabled: state.submittingKeys.has(`dm-close:${personMsg.id}`), text: t('panel.c.stage.task.noReport'), onclick: () => closeDmTask(personMsg) }) : null,
                // What this person brought back, not yet taken note of.
                personMsg?.outcomeSeen === false ? el('button', { type: 'button', class: 'ghost', text: t('panel.c.common.gotIt'), onclick: () => { savePeerOutcome(personMsg, { done: true }); renderList(); renderDetail() } }) : null,
                p.id ? el('button', { type: 'button', class: 'ghost', text: t('panel.c.stage.task.openConversation'), onclick: () => openConversation(p.id) }) : null),
              p.message && p.results?.length ? renderAttachList(p.message, p.results, `task:${task.id}:${p.id || p.name}`) : null)
          }))))
      return
    }

    if (state.current.startsWith('group:')) {
      if (!state.groupsOn) {
        state.current = null
        state.detailTarget = ''
        state.composerTarget = ''
        renderDetail()
        return
      }
      const gid = state.current.slice(6)
      const detail = state.groupDetails.get(gid)
      const group = detail?.group || state.groups.find(g => g.id === gid)
      if (!group) { box.replaceChildren(el('div', { class: 'chat-empty', text: t('panel.c.common.loading') })); return }

      const subParts = [t('panel.c.stage.group.members', { count: group.memberCount || (detail?.members || []).length })]
      if (group.project?.name) subParts.push(t('panel.c.stage.group.project', { name: group.project.name }))
      if (group.archived) subParts.push(t('panel.c.stage.group.archived'))
      else if (group.canPost === false) subParts.push(t('panel.c.stage.group.viewer'))
      else if (group.settled) subParts.push(t('panel.c.stage.group.settled'))
      if (group.muted) subParts.push(t('panel.c.stage.group.muted'))

      $('chat-title').textContent = group.kind === 'project' ? `# ${group.name}` : group.name
      $('chat-sub').textContent = subParts.join(' · ')
      if (headAv) {
        headAv.hidden = false
        headAv.replaceChildren(renderGroupAvatar(group, 28))
      }
      if (!detail) { box.replaceChildren(el('div', { class: 'chat-empty', text: t('panel.c.common.loading') })); return }

      const isSwitch = state.detailTarget !== state.current
      state.detailTarget = state.current

      if (pinHost) {
        pinHost.hidden = false
        pinHost.replaceChildren(renderGroupPinBar(detail))
      }

      const visibleThreads = visibleLaneThreads(detail)
      const sideCount = state.groupViewFilter === 'all' ? new Set([...(detail.laneSnapshot || []), ...(detail.messages || [])].filter(m => m.lane === 'side' && !m.recalled && (!m.thread || visibleThreads.has(m.thread))).map(m => m.thread || m.id)).size : 0
      const threadLines = sideCount ? threadDeliveryLines(detail) : new Map()
      const turnCount = [...threadLines.values()].flat().filter(line => line.turn === state.me?.id).length
      const toggleTrace = () => {
        if (state.laneTraceGroups.has(gid)) state.laneTraceGroups.delete(gid)
        else state.laneTraceGroups.add(gid)
        renderDetail()
      }
      const lanesOpen = Boolean(sideCount && !state.drawerOpen && (state.laneVisibility.get(gid) ?? window.innerWidth >= 1080))
      const toggleLanes = () => {
        state.drawerOpen = false
        state.laneVisibility.set(gid, !lanesOpen)
        renderDetail()
      }
      if (laneHost && lanesOpen) {
        laneHost.hidden = false
        ws.classList.add('lanes-open')
        laneHost.replaceChildren(
          el('div', { class: 'group-lanes-head' }, el('strong', { text: t('panel.b.lanes.title') }),
            el('button', { type: 'button', class: 'head-action', text: t('common.action.close'), onclick: toggleLanes })),
          el('div', { class: 'chat-timeline' }, ...renderGroupItems(detail, 'side', threadLines)))
        laneHost.scrollTop = laneAtEnd ? laneHost.scrollHeight : laneScroll
      }
      const openTaskCount = (detail.openTasks || []).filter(taskItem => !taskItem.recalled && (taskItem.task ? taskItem.task.open > 0 : true)).length
      const mentionCount = (detail.messages || []).filter(m => !m.mine && !m.recalled && ((!(group.muted && m.mentionsAll) && (m.mentions || []).some(x => x.id === state.me?.id || x.id === 'all')) || (m.task?.mine && m.task.mine !== 'cancelled'))).length

      tools.replaceChildren(...[
        sideCount ? el('button', { type: 'button', class: 'head-action', 'aria-expanded': String(lanesOpen), 'aria-controls': 'group-lanes',
          text: t('panel.b.lanes.count', { count: sideCount }) + (turnCount ? ' · ' + t('panel.b.lanes.myTurns', { count: turnCount }) : ''), onclick: toggleLanes }) : null,
        sideCount ? el('button', { type: 'button', class: 'head-action lane-trace group-ai-all', text: t(state.laneTraceGroups.has(gid) ? 'panel.b.lanes.hideOriginal' : 'panel.b.lanes.original'),
          'aria-pressed': String(state.laneTraceGroups.has(gid)), onclick: toggleTrace }) : null,
        (openTaskCount > 0 || state.groupViewFilter === 'tasks') ? el('button', {
          type: 'button',
          class: 'head-action',
          'aria-pressed': String(state.groupViewFilter === 'tasks'),
          text: state.groupViewFilter === 'tasks' ? t('panel.c.stage.group.allMessages') : t('panel.c.stage.group.tasksOnly', { count: openTaskCount }),
          onclick: () => toggleGroupTasksOnly(group.id, state.groupViewFilter !== 'tasks'),
        }) : null,
        (mentionCount > 0 && state.groupViewFilter !== 'tasks') ? el('button', {
          type: 'button',
          class: 'head-action head-summarize',
          'aria-pressed': String(state.groupViewFilter === 'mentions'),
          text: state.groupViewFilter === 'mentions' ? t('panel.c.stage.group.showAll') : t('panel.c.stage.group.mineOnly', { count: mentionCount }),
          onclick: () => { state.groupViewFilter = state.groupViewFilter === 'mentions' ? 'all' : 'mentions'; renderDetail() },
        }) : null,
        themeBtn,
        el('button', {
          type: 'button',
          id: 'btn-drawer',
          class: 'icon-btn',
          title: t('panel.c.stage.group.drawer'),
          'aria-pressed': String(state.drawerOpen),
          onclick: () => { state.drawerOpen = !state.drawerOpen; renderDetail() },
        }, icon('drawer', 16)),
      ].filter(Boolean))

      // archived => read-only banner; canPost === false (project viewer) => hide composer completely!
      if (group.archived) {
        state.composerTarget = ''
        composerHost.replaceChildren(el('div', { class: 'readonly-banner', text: t('panel.c.stage.group.archivedBanner') }))
      } else if (group.canPost === false) {
        state.composerTarget = ''
        composerHost.replaceChildren()
      } else if (state.composerTarget !== state.current) {
        state.composerTarget = state.current
        getComposerDraft(state.current)
        composerHost.replaceChildren(renderComposer({ isGroup: true, group, target: state.current }))
      } else {
        syncComposerExtras()
      }
      syncSeatAskRow()

      box.replaceChildren(el('div', { class: `chat-timeline${isSwitch ? ' view-enter' : ''}` }, ...renderGroupItems(detail, sideCount ? 'main' : null, threadLines)))
      if (isSwitch) jumpToBottom()
      // 任一筛选下渲染出来的席位来信都算看过；普通未读的游标仍只在「全部」里动（见下）。
      reportSeatCallsShown(gid)
      if (detail.latestLoaded && state.groupViewFilter === 'all') {
        const latestSeq = (detail.messages || []).at(-1)?.seq ?? null
        if (latestSeq != null) state.renderedGroupLatest.set(gid, latestSeq)
        maybeMarkGroupRead(gid)
      }
      renderContextDrawer()
      return
    }

    // 1-on-1 or Self Conversation
    const pid = state.current.slice(7)
    const contact = contactFor(pid)
    const rows = allDmMessages().filter(m => dmConvId(m) === pid).sort((a, b) => +new Date(a.sentAt) - +new Date(b.sentAt))
    const isSwitch = state.detailTarget !== state.current
    state.detailTarget = state.current

    $('chat-title').textContent = contact.shown
    const peerOnDuty = pid !== 'self' && !nonPersonId(pid) && Boolean(dutyOf(pid))
    if (dutyTag) dutyTag.hidden = !peerOnDuty
    $('chat-sub').textContent = pid === 'self'
      ? [...new Set((contact.clients || []).map(clientLabel).filter(Boolean))].join(' · ')
      : peerOnDuty ? [contact.agentTag ? contact.realName : '', t('panel.c.stage.dm.peerOnDuty')].filter(Boolean).join(' · ')
      : [contact.agentTag ? contact.realName : '', contact.clients?.length ? contact.clients.map(clientLabel).join(' · ') : ''].filter(Boolean).join(' · ')

    tools.replaceChildren(
      themeBtn,
      el('button', {
        type: 'button',
        id: 'btn-drawer',
        class: 'icon-btn',
        title: t('panel.c.stage.dm.drawer'),
        'aria-pressed': String(state.drawerOpen),
        onclick: () => { state.drawerOpen = !state.drawerOpen; renderDetail() },
      }, icon('drawer', 16)))

    // An app's notices are answered with their buttons. An app that listens (it has a callback address) can be written
    // to as well: words only, handed to the app as they are.
    if (contact?.kind === 'app' || nonPersonId(contact?.id)) {
      const appId = String(contact.id || '').startsWith('app:') ? String(contact.id).slice(4) : ''
      const known = appId ? state.appSenders.get(appId) : null
      if (appId && (!known || Date.now() - known.at > 60_000)) loadAppSender(appId)
      const mode = known?.replies ? 'reply' : 'note', target = `${state.current}#${mode}`
      if (state.composerTarget !== target) {
        state.composerTarget = target
        composerHost.replaceChildren(mode === 'reply' ? renderAppComposer(contact, appId) : el('div', { class: 'composer-note' }, icon('spark', 13),
          el('span', { text: contact.kind === 'bot' ? t('panel.c.stage.dm.botNote', { name: contact.shown }) : t('panel.c.stage.dm.appNote', { name: contact.shown }) })))
      }
    } else if (state.composerTarget !== state.current) {
      state.composerTarget = state.current
      getComposerDraft(state.current)
      composerHost.replaceChildren(renderComposer({ isGroup: false, contact, target: state.current }))
    } else syncComposerExtras()

    box.replaceChildren(el('div', { class: `chat-timeline${isSwitch ? ' view-enter' : ''}` }, ...renderDmItems(rows)))
    if (isSwitch) jumpToBottom()
    renderContextDrawer()
  }
