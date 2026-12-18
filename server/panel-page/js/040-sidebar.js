
  // ---- Whisper-Quiet Sidebar Renderer ----
  function renderList() {
    const query = ($('conversation-search')?.value || '').trim().toLowerCase()
    // The list is always this person's own, whether or not an AI assistant is installed and whatever the right side shows.
    $('side-filters').hidden = false
    const dmMap = new Map()
    const awaitingByConv = new Map()
    const seenTaskIds = new Set()
    const addAwaiting = (cid, key) => {
      if (!cid || !key) return
      let set = awaitingByConv.get(cid)
      if (!set) { set = new Set(); awaitingByConv.set(cid, set) }
      set.add(key)
    }

    for (const m of allDmMessages()) {
      const id = dmConvId(m)
      const row = dmMap.get(id) || { id, contact: contactFor(id), messages: [], unread: 0 }
      row.messages.push(m)
      if (isIncoming(m) && !m.pat && !m.read && !m.outcome && m.state !== 'cancelled' && !decisionMain(m) && !(m.decision?.nudge && decisionNeedsMe(m.decision.id))) row.unread++
      if (isAiWorkingOnMine(m)) row.aiWorking = (row.aiWorking || 0) + 1
      if ((m.mine || m.toSelf) && !m.pat && !m.localState && (m.kind === 'task' || Boolean(m.task)) && !isDmTaskSettled(m)) {
        addAwaiting(id, m.id)
        if (typeof m.task === 'string' && m.task) seenTaskIds.add(m.task)
      }
      dmMap.set(id, row)
    }

    for (const taskItem of state.tasks) {
      if (!taskItem || taskItem.groupId || isMultiPersonTask(taskItem) || !taskOpen(taskItem)) continue
      const p = taskItem.people?.[0]
      if (!p) continue
      const cid = (state.me?.id && p.id === state.me.id) ? 'self' : (p.id || (p.name ? `name:${p.name}` : ''))
      if (!cid) continue
      if (!dmMap.has(cid)) {
        dmMap.set(cid, {
          id: cid,
          contact: contactFor(cid),
          messages: [{ id: p.message || taskItem.id, body: taskItem.body || '', sentAt: taskItem.sentAt, mine: true, kind: 'task', to: p.name || '', toId: p.id || '', ...(cid === 'self' ? { toSelf: true } : {}) }],
          unread: 0,
        })
      }
      if (!seenTaskIds.has(taskItem.id) && !(p.message && awaitingByConv.get(cid)?.has(p.message))) {
        addAwaiting(cid, p.message || taskItem.id)
      }
    }

    const latestDmAt = m => Math.max(+new Date(m.sentAt) || 0, (m.outcome && m.outcome !== 'cancelled' && m.outcomeAt) ? (+new Date(m.outcomeAt) || 0) : 0)
    const aiWorkingBadge = item => item.aiWorking > 0
      ? el('span', { class: 'conv-ai-working', title: t('panel.a.dm.aiCount', { count: item.aiWorking }) }, el('span', { class: 'ai-working-dot', 'aria-hidden': 'true' }), el('span', { text: t('panel.a.dm.aiWorking') }))
      : null
    const dmEntries = [...dmMap.values()].map(r => {
      const sorted = [...r.messages].sort((a, b) => latestDmAt(b) - latestDmAt(a))
      const last = sorted[0]
      const outcomeLatest = Boolean(last.outcome && last.outcome !== 'cancelled' && last.outcomeAt && +new Date(last.outcomeAt) >= +new Date(last.sentAt))
      const snippet = outcomeLatest
        ? plainSnippet(last.outcomeNote || t(last.outcome === 'done' ? 'panel.a.dm.status.done' : 'panel.a.dm.status.declined'), 38)
        : last.mine && last.working && last.workingNote && !last.outcome
          ? plainSnippet(t('panel.a.list.working', { note: last.workingNote }), 38)
          : plainSnippet(last.body, 38) || (last.pat ? t('panel.a.list.patted', { name: last.pat.name || r.contact.realName }) : (last.attachments?.length ? (last.attachments.every(isImageAttachment) ? (last.attachments.length > 1 ? t('panel.a.list.images', { count: last.attachments.length }) : t('panel.a.rich.imageTag')) : t('panel.a.list.docs', { count: last.attachments.length })) : ''))
      return {
        entryKind: r.id === 'self' ? 'self' : 'dm',
        target: `person:${r.id}`,
        id: r.id,
        title: r.contact.shown,
        realName: r.contact.realName,
        snippet,
        searchBlob: `${r.contact.shown} ${r.contact.realName} ${snippet}`.toLowerCase(),
        lastAt: latestDmAt(last),
        unread: r.unread,
        awaitingCount: awaitingByConv.get(r.id)?.size || 0,
        aiWorking: r.aiWorking || 0,
        mentions: 0,
        openForMe: 0,
        muted: false,
        settled: false,
        contact: r.contact,
      }
    })

    // The group a person's own duty runs in is the AI's working room: it is not listed (nor searched, nor counted).
    // Reached some other way, it opens like any group.
    const groupEntries = state.groupsOn ? state.groups.filter(g => !g.duty).map(g => {
      const snip = g.remind?.snippet || g.lastSnippet || g.purpose || (g.project?.name ? t('panel.a.list.projectContext', { project: g.project.name }) : t('panel.a.list.sharedContext'))
      return {
        entryKind: 'group',
        groupKind: g.kind,
        target: `group:${g.id}`,
        id: g.id,
        title: g.name,
        snippet: snip,
        searchBlob: `${g.name} ${g.purpose || ''} ${g.project?.name || ''} ${snip}`.toLowerCase(),
        lastAt: +new Date(g.lastAt) || 0,
        unread: g.unread || 0,
        calls: g.calls || 0,
        mentions: g.mentions || 0,
        openForMe: g.openForMe || 0,
        muted: Boolean(g.muted),
        settled: Boolean(g.settled && !g.archived),
        archived: Boolean(g.archived),
        group: g,
      }
    }) : []

    // A decision waiting for this person's vote marks the conversation it came in, until they vote or it ends.
    const votesBy = decisionsWaitingBy()
    for (const entry of [...dmEntries, ...groupEntries]) entry.votes = votesBy.get(entry.target) || 0

    const actionableTotal = actionableCount(dmEntries, groupEntries)

    $('filter-unread-dot').hidden = !actionableTotal
    $('unread-badge').hidden = !actionableTotal
    state.baseTitle = actionableTotal ? `(${fmt.number(actionableTotal)}) ${t('common.brand.name')}` : t('common.brand.name')
    if (!alertTimer) document.title = state.baseTitle

    for (const btn of document.querySelectorAll('.side-filter-btn')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.filter === state.sideFilter))
    }
    renderConflictSidebarEntry()

    const listNode = $('message-list')
    const scrollBox = listNode?.parentElement
    const scrollKey = `${state.sideFilter}|${query}|${state.settledOpen ? '1' : '0'}`
    if (scrollBox && state.sideScrollKey) {
      saveSideScrollTop(state.sideScrollTops, state.sideScrollKey, scrollBox.scrollTop)
    }
    const isSameScrollKey = state.sideScrollKey === scrollKey
    const currentScrollTop = scrollBox ? scrollBox.scrollTop : 0
    state.sideScrollKey = scrollKey
    const restoreScroll = () => {
      if (!scrollBox) return
      const maxTop = Math.max(0, scrollBox.scrollHeight - scrollBox.clientHeight)
      if (isSameScrollKey) {
        saveSideScrollTop(state.sideScrollTops, scrollKey, currentScrollTop)
      }
      const nextTop = readSideScrollTop(state.sideScrollTops, scrollKey, maxTop)
      scrollBox.scrollTop = nextTop
      saveSideScrollTop(state.sideScrollTops, scrollKey, nextTop)
    }
    listNode.replaceChildren()
    try {
    // Nothing at all yet: say where the first conversation comes from, instead of "nothing matches".
    if (!query && state.sideFilter === 'all' && !dmEntries.length && !groupEntries.length && !state.tasks.length) {
      listNode.append(el('li', { class: 'side-empty' }, el('span', { text: t('panel.a.list.emptyTitle') }), el('span', { text: t('panel.a.list.emptyHint') })))
      return
    }
    // When server has available: false, preserve exact online behavior untouched.
    if (!state.groupsOn) {
      if (state.sideFilter === 'tasks') {
        const sortedTasks = [...state.tasks]
          .sort((a, b) => (Number(taskOpen(b)) - Number(taskOpen(a))) || (+new Date(b.sentAt) - +new Date(a.sentAt)))
          .filter(taskItem => !query || taskItem.body.toLowerCase().includes(query))
        if (!sortedTasks.length) {
          listNode.append(el('li', { class: 'chat-empty', text: t('panel.a.list.noTasks') }))
          return
        }
        for (const task of sortedTasks) {
          const activeTotal = Math.max(0, (task.total || 0) - (task.cancelled || 0))
          const doneSum = (task.done || 0) + (task.replied || 0)
          const snip = activeTotal === 0 && (task.cancelled || 0) > 0 ? t('panel.a.mission.state.settled') : t('panel.a.list.taskProgress', { done: doneSum, total: activeTotal })
          listNode.append(el('li', {}, el('button', {
            type: 'button',
            class: `conv-btn${taskOpen(task) ? ' has-unread' : ''}`,
            'aria-current': String(state.current === `task:${task.id}`),
            onclick: () => openTask(task.id),
          },
            el('span', { class: 'conv-avatar hash' }, icon('tasks', 15)),
            el('span', { class: 'conv-copy' },
              el('span', { class: 'conv-name', text: plainSnippet(task.body, 22) || t('panel.a.list.task') }),
              el('span', { class: 'conv-snippet', text: snip })),
            taskOpen(task) ? el('span', { class: 'unread-dot' }) : null)))
        }
        return
      }

      const dmsOnline = dmEntries.filter(item => {
        if (query && !item.searchBlob.includes(query)) return false
        if (state.sideFilter === 'unread') return item.unread > 0
        return true
      }).sort((a, b) => b.lastAt - a.lastAt)

      const openTasks = state.sideFilter === 'all' && !query ? state.tasks.filter(taskItem => taskOpen(taskItem) && isMultiPersonTask(taskItem)) : []
      if (!dmsOnline.length && !openTasks.length) {
        listNode.append(el('li', { class: 'chat-empty', text: t('panel.a.list.noMatch') }))
        return
      }
      if (openTasks.length) {
        const taskItem = openTasks[0]
        listNode.append(el('li', {}, el('button', {
          type: 'button',
          class: 'conv-btn',
          'aria-current': String(state.current?.startsWith('task:')),
          onclick: () => openTask(taskItem.id),
        },
          el('span', { class: 'conv-avatar hash' }, icon('tasks', 14)),
          el('span', { class: 'conv-copy' },
            el('span', { class: 'conv-name', text: t('panel.a.list.myTasks') }),
            el('span', { class: 'conv-snippet', text: t('panel.a.list.openTasks', { count: openTasks.length, snippet: plainSnippet(taskItem.body, 18) }) })))))
      }
      for (const d of dmsOnline) {
        listNode.append(el('li', {}, el('button', {
          type: 'button',
          class: `conv-btn${d.unread ? ' has-unread' : ''}`,
          'aria-current': String(state.current === d.target),
          onclick: () => openConversation(d.id),
        },
          d.entryKind === 'self' ? el('span', { class: 'conv-avatar hash' }, icon('swap', 14)) : el('span', { class: 'conv-avatar' }, avatar(d.contact.avatar, 28)),
          el('span', { class: 'conv-copy' },
            el('span', { class: 'conv-name', text: d.title }),
            el('span', { class: 'conv-snippet', text: d.snippet })),
          el('span', { class: 'conv-side' },
            aiWorkingBadge(d),
            d.awaitingCount > 0 ? el('span', { class: 'conv-await-tag', title: t('panel.a.list.awaitTitle', { count: d.awaitingCount }), text: t('panel.a.list.await', { count: d.awaitingCount }) }) : null,
            d.unread ? el('span', { class: 'unread-dot' }) : null))))
      }
      return
    }

    // ---- Groups Enabled (`available: true`): Unified Groups + Tasks + Conversations ----
    const knownGroupIds = new Set(groupEntries.map(g => g.id))
    const taskEntries = state.tasks
      .filter(taskItem => !(taskItem.groupId && knownGroupIds.has(taskItem.groupId)))
      .map(taskItem => {
        const activeTotal = Math.max(0, (taskItem.total || 0) - (taskItem.cancelled || 0))
        const doneSum = (taskItem.done || 0) + (taskItem.replied || 0)
        const open = taskOpen(taskItem)
        const title = plainSnippet(taskItem.body, 24) || t('panel.a.list.sentTask')
        const snippet = activeTotal === 0 && (taskItem.cancelled || 0) > 0 ? t('panel.a.mission.state.settled') : t('panel.a.list.taskProgress', { done: doneSum, total: activeTotal })
        // A decision sent to several people: its question, how many have voted, and its own page.
        const decision = taskItem.groupId ? null : decisionForTask(taskItem)
        if (decision) {
          const question = decision.question || decisionQuestionOf(taskItem.body)
          const live = decision.state ? decision.state === 'open' : open
          return {
            entryKind: 'task', isDecision: true, groupKind: 'topic', target: `decision:${decision.id}`, id: taskItem.id, taskId: taskItem.id, decisionId: decision.id,
            isMulti: isMultiPersonTask(taskItem), title: plainSnippet(question, 24) || t('panel.a.list.decision'),
            snippet: decision.state ? decisionSnippet(decision) : t('panel.a.list.decisionVotes', { done: doneSum, total: activeTotal }),
            searchBlob: `${question} ${snippet}`.toLowerCase(), lastAt: +new Date(taskItem.sentAt) || 0,
            unread: 0, awaitingCount: 0, mentions: 0, openForMe: 0, openTask: live, muted: false, settled: !live, archived: false,
          }
        }
        return {
          entryKind: taskItem.groupId ? 'group' : 'task',
          groupKind: 'topic',
          target: taskItem.groupId ? `group:${taskItem.groupId}` : `task:${taskItem.id}`,
          id: taskItem.groupId || taskItem.id,
          taskId: taskItem.id,
          isMulti: Boolean(taskItem.groupId || isMultiPersonTask(taskItem)),
          title,
          snippet,
          searchBlob: `${title} ${taskItem.body || ''} ${snippet}`.toLowerCase(),
          lastAt: +new Date(taskItem.sentAt) || 0,
          unread: 0,
          awaitingCount: 0,
          mentions: 0,
          openForMe: 0,
          openTask: open,
          muted: false,
          settled: !open,
          archived: false,
        }
      })

    const { foldedIds: foldedGroupIds } = partitionSettledGroups(groupEntries, state.current, Date.now())
    const isFoldedItem = item => {
      if (item.entryKind === 'group') return foldedGroupIds.has(item.id)
      if (item.archived) return true
      return Boolean(item.settled)
    }

    const renderUnifiedRow = (item, { inFold = false } = {}) => {
      const avNode = item.entryKind === 'group'
        ? renderGroupAvatar(item.group || { kind: item.groupKind }, 28)
        : item.entryKind === 'task'
          ? el('span', { class: 'conv-avatar hash' }, icon(item.isDecision ? 'vote' : 'tasks', 14))
          : item.entryKind === 'self'
            ? el('span', { class: 'conv-avatar hash' }, icon('swap', 14))
            : el('span', { class: 'conv-avatar' }, avatar(item.contact.avatar, 28))

      const { asksMe, needsMe, dot, tag, bold } = sideRowBadge(item)
      const awaitNode = item.awaitingCount > 0
        ? el('span', { class: 'conv-await-tag', title: t('panel.a.list.awaitTitle', { count: item.awaitingCount }), text: t('panel.a.list.await', { count: item.awaitingCount }) })
        : null
      const settledTagNode = item.entryKind === 'group' && item.settled && !item.archived && !inFold
        ? el('span', { class: 'conv-settled-tag', title: t('panel.a.list.settledTagTitle'), text: t('panel.a.list.settled') })
        : null
      // 红=自己的席位在等你定（免打扰、已收起都挡不住）；橙=@我 / 派给我；黑=普通未读，免打扰灰。
      const dotNode = dot
        ? el('span', {
          class: { ask: 'unread-dot ask', mention: 'unread-dot mention', muted: 'unread-dot muted', plain: 'unread-dot' }[dot],
          ...(dot === 'ask' ? { title: t('panel.a.list.askTitle', { count: item.calls }) } : dot === 'mention' ? { title: t(item.mentions > 0 ? 'panel.a.list.mentionTitle' : 'panel.a.list.taskTitle') } : {}),
        })
        : null

      const snippetKids = []
      if (tag) snippetKids.push(el('span', { class: asksMe ? 'at-tag ask' : 'at-tag', text: tag }))
      snippetKids.push(document.createTextNode(item.snippet || ''))

      const isCalmSettled = !item.archived && ((inFold && item.settled) || (item.entryKind === 'group' && item.settled && !needsMe))
      return el('li', {}, el('button', {
        type: 'button',
        class: `conv-btn${bold ? ' has-unread' : ''}${isCalmSettled ? ' is-settled-row' : ''}${state.hopping?.has(item.target) ? ' is-hopping' : ''}`,
        'aria-current': String(state.current === item.target),
        onclick: () => {
          if (item.entryKind === 'group') return openGroup(item.id)
          if (item.isDecision) return openDecision(item.decisionId)
          if (item.entryKind === 'task') return openTask(item.taskId || item.id)
          return openConversation(item.id)
        },
      },
        avNode,
        el('span', { class: 'conv-copy' },
          el('span', { class: 'conv-name', text: item.title }),
          el('span', { class: 'conv-snippet' }, ...snippetKids)),
        el('span', { class: 'conv-side' }, aiWorkingBadge(item), awaitNode, settledTagNode, dotNode)))
    }

    const renderSettledFold = (items, label = t('panel.a.list.settled')) => {
      if (!items.length) return
      listNode.append(el('li', { class: `settled-wrap${state.settledOpen ? '' : ' is-collapsed'}` },
        el('button', {
          type: 'button',
          class: 'settled-toggle',
          'aria-expanded': String(state.settledOpen),
          onclick: () => { state.settledOpen = !state.settledOpen; renderList() },
        },
          el('span', { class: 'settled-toggle-l', text: `${state.settledOpen ? '▾' : '▸'} ${label}` }),
          el('span', { class: 'settled-toggle-r' },
            el('span', { class: 'settled-count', text: String(items.length) }),
            el('span', { text: t(state.settledOpen ? 'panel.a.list.foldClose' : 'panel.a.list.foldOpen') })))))
      if (state.settledOpen) for (const item of items) listNode.append(renderUnifiedRow(item, { inFold: true }))
    }

    const byTime = (a, b) => (b.lastAt - a.lastAt) || String(a.id ?? a.target ?? '').localeCompare(String(b.id ?? b.target ?? ''))

    if (query) {
      const pool = state.sideFilter === 'tasks'
        ? [...groupEntries, ...taskEntries]
        : state.sideFilter === 'unread'
          ? [...groupEntries, ...dmEntries].filter(x => x.calls > 0 || x.mentions > 0 || x.openForMe > 0 || (x.unread > 0 && !x.muted))
          : [...groupEntries, ...taskEntries.filter(taskItem => taskItem.isMulti), ...dmEntries]
      const matched = pool.filter(x => x.searchBlob.includes(query)).sort(byTime)
      if (!matched.length) {
        listNode.append(el('li', { class: 'chat-empty', text: t('panel.a.list.noMatchGroups') }))
        return
      }
      for (const item of matched) listNode.append(renderUnifiedRow(item))
      return
    }

    if (state.sideFilter === 'unread') {
      const unreadItems = [...groupEntries, ...dmEntries]
        .filter(x => (x.entryKind === 'group' && !x.archived && state.current === x.target)
          || x.calls > 0 || x.mentions > 0 || x.openForMe > 0 || x.votes > 0 || (x.unread > 0 && !x.muted && !x.settled && !x.archived))
        .sort(byTime)
      if (!unreadItems.length) {
        listNode.append(el('li', { class: 'chat-empty', text: t('panel.a.list.noUnread') }))
        return
      }
      for (const item of unreadItems) listNode.append(renderUnifiedRow(item))
      return
    }

    if (state.sideFilter === 'tasks') {
      const allWork = [...groupEntries, ...taskEntries]
      const activeWork = allWork.filter(x => !isFoldedItem(x)).sort(byTime)
      const settledWork = allWork.filter(x => isFoldedItem(x)).sort(byTime)
      if (!activeWork.length && !settledWork.length) {
        listNode.append(el('li', { class: 'chat-empty', text: t('panel.a.list.noActive') }))
        return
      }
      for (const item of activeWork) listNode.append(renderUnifiedRow(item))
      renderSettledFold(settledWork, t('panel.a.list.settled'))
      return
    }

    // Default `all` tab: single-person tasks live strictly inside their person/self conversation row (`待回报 N`);
    // multi-person tasks still span conversations so they retain a row here.
    const activeMain = [
      ...groupEntries.filter(g => !isFoldedItem(g)),
      ...taskEntries.filter(taskItem => taskItem.isMulti && !taskItem.settled),
      ...dmEntries,
    ].sort(byTime)
    const settledGroups = groupEntries.filter(g => isFoldedItem(g)).sort(byTime)

    if (!activeMain.length && !settledGroups.length) {
      listNode.append(el('li', { class: 'chat-empty', text: t('panel.a.list.noMatch') }))
      return
    }
    for (const item of activeMain) listNode.append(renderUnifiedRow(item))
    renderSettledFold(settledGroups, t('panel.a.list.settledGroups'))
    } finally {
      restoreScroll()
    }
  }

  // ---- Shared Quote & Grok "Thought-Style" AI Context Renderers ----
  function flashTimelineNode(domId) {
    if (!domId) return
    const target = document.querySelector(`[data-dom-id="${CSS.escape(domId)}"]`)
    if (!target) return
    const history = target.closest('.lane-thread-history')
    if (history) history.open = true
    target.scrollIntoView({ behavior: 'smooth', block: 'center' })
    target.classList.remove('flash-target')
    requestAnimationFrame(() => {
      target.classList.add('flash-target')
      setTimeout(() => target.classList.remove('flash-target'), 1400)
    })
  }

  function renderQuoteBlock(who, snippet, targetDomId = '') {
    if (!who && !snippet) return null
    return el('div', {
      class: 'quote-ref',
      ...(targetDomId ? {
        role: 'button',
        tabindex: '0',
        onclick: () => flashTimelineNode(targetDomId),
        onkeydown: e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            flashTimelineNode(targetDomId)
          }
        },
      } : {}),
    },
      el('span', { class: 'quote-who', text: who || t('panel.a.quote.fallback') }),
      el('span', { class: 'quote-snippet' }, ...renderRichBodyNodes(snippet || '')))
  }

  function renderAiAppendixBlock(aiContext, key) {
    if (!aiContext) return null
    const open = state.expandedAiCtx.has(key)
    return el('div', { class: 'ai-appendix' },
      el('button', {
        type: 'button',
        class: 'ai-appendix-toggle',
        onclick: () => {
          if (open) state.expandedAiCtx.delete(key)
          else state.expandedAiCtx.add(key)
          renderDetail()
        },
      },
        el('span', { text: `${open ? '▾' : '▸'} ${t('panel.a.aiContext.toggle', { count: aiContext.length })}` })),
      open ? el('div', { class: 'ai-appendix-body' }, ...renderRichBodyNodes(aiContext)) : null)
  }

  function getComposerDraft(target) {
    if (!target) return null
    let d = state.composerDrafts.get(target)
    if (!d) {
      d = { text: '', quote: null, mentions: [], mentionAgents: [], mentionApps: [], assignees: [], kind: 'message', tray: newTray(), sending: false, pendingReq: null }
      state.composerDrafts.set(target, d)
    }
    return d
  }

  function setComposerQuote(author, snippet, domId, replyId = '', mentionUser = null, { system = false } = {}) {
    const d = getComposerDraft(state.current)
    if (!d) return
    // Quoting someone does not name them. A quote used to add its author to the people named, and in a job that
    // made them an assignee nobody had picked; only the @ picker names or assigns.
    void mentionUser
    d.quote = { author, snippet: plainSnippet(snippet, 240) || t('panel.a.file.document'), domId, replyId, system: Boolean(system) }
    if (d.quote.system && d.kind === 'task') d.kind = 'message'
    syncComposerExtras()
    $('conversation-input')?.focus()
  }
