
  // ---- Navigation, Upward Paging (`before=seq`), Member Paging, Read Seq & Sync ----
  // A sentence with a node in it (a command, a link): the words around the node come from the dictionary, in the order
  // the language puts them, and the node itself is made here.
  function sentenceNodes(key, nodes) {
    const marked = t(key, Object.fromEntries(Object.keys(nodes).map(name => [name, `\u0000${name}\u0000`])))
    return marked.split('\u0000').map((part, i) => i % 2 ? (nodes[part] ?? document.createTextNode(part)) : document.createTextNode(part)).filter(node => node.nodeType !== 3 || node.textContent)
  }
  // Words of the frame that the script draws rather than the marks (the sign-in screen's sentence with a command in it,
  // the attachment limits as the server last said them): now, and again whenever the page changes language.
  function drawShellWords() {
    $('gate-reopen')?.replaceChildren(...sentenceNodes('panel.a.gate.reopen', { command: el('code', { text: 'dazi.py panel' }) }))
    document.querySelectorAll('[data-attach-limit]').forEach(node => { node.textContent = attachLimitText(node.dataset.shared === 'true', node.dataset.currentMessage === 'true') })
  }
  drawShellWords()
  I18N.onChange(drawShellWords)
  function syncGroupSummaryFromDetail(detail) {
    if (!detail?.group) return
    const idx = state.groups.findIndex(g => g.id === detail.group.id)
    if (idx >= 0) state.groups[idx] = detail.group
    else state.groups.unshift(detail.group)
  }

  function mergeMessagesById(baseList, incomingList, optimisticMap, startMutEpoch, { allowOlderOptimistic = false } = {}) {
    const byId = new Map()
    let minSeq = Infinity
    for (const m of (baseList || [])) {
      if (!m?.id) continue
      const opt = optimisticMap?.get(m.id)
      const resolved = (opt && opt.mutEpoch > startMutEpoch) ? opt.msg : m
      byId.set(m.id, resolved)
      if (resolved?.seq != null && resolved.seq < minSeq) minSeq = resolved.seq
    }
    for (const m of (incomingList || [])) {
      if (!m?.id) continue
      const opt = optimisticMap?.get(m.id)
      const resolved = (opt && opt.mutEpoch > startMutEpoch) ? opt.msg : m
      byId.set(m.id, resolved)
      if (resolved?.seq != null && resolved.seq < minSeq) minSeq = resolved.seq
    }
    if (optimisticMap) {
      for (const [id, opt] of optimisticMap.entries()) {
        if (opt.mutEpoch > startMutEpoch && opt.msg && !byId.has(id)) {
          // Never prepend an unpaged older task into a contiguous message window and create a seq gap!
          if (allowOlderOptimistic || minSeq === Infinity || (opt.msg.seq || 0) >= minSeq) {
            byId.set(id, opt.msg)
          }
        }
      }
    }
    return [...byId.values()].sort((a, b) => (a.seq || 0) - (b.seq || 0))
  }

  function recordGroupMutation(groupId, updatedMessage = null) {
    const mutEpoch = (state.groupMutationEpoch.get(groupId) || 0) + 1
    state.groupMutationEpoch.set(groupId, mutEpoch)
    const detail = state.groupDetails.get(groupId)
    if (!detail || !updatedMessage?.id) return
    if (!(detail.optimisticMessages instanceof Map)) detail.optimisticMessages = new Map()
    detail.optimisticMessages.set(updatedMessage.id, { msg: updatedMessage, mutEpoch })
    // 页外的席位来信（按了知道了、撤回了）也换成最新的样子，输入框上方那行随之更新。
    if ((detail.seatCalls || []).some(m => m.id === updatedMessage.id)) {
      detail.seatCalls = detail.seatCalls.map(m => m.id === updatedMessage.id ? updatedMessage : m)
    }

    const curMsgs = detail.messages || []
    const minWindowSeq = curMsgs.length ? (curMsgs[0].seq ?? 0) : 0
    const msgMap = new Map(curMsgs.map(m => [m.id, m]))
    // Update in place if already in current window, or append if at/after window start; never create a gap before earliestSeq!
    if (msgMap.has(updatedMessage.id) || !curMsgs.length || (updatedMessage.seq || 0) >= minWindowSeq) {
      msgMap.set(updatedMessage.id, updatedMessage)
      detail.messages = [...msgMap.values()].sort((a, b) => (a.seq || 0) - (b.seq || 0))
    }

    if (updatedMessage.kind === 'task' || (detail.openTasks || []).some(taskItem => taskItem.id === updatedMessage.id)) {
      const openMap = new Map((detail.openTasks || []).map(taskItem => [taskItem.id, taskItem]))
      if (updatedMessage.kind === 'task' && !updatedMessage.recalled && (updatedMessage.task?.open || 0) > 0) {
        openMap.set(updatedMessage.id, updatedMessage)
      } else {
        openMap.delete(updatedMessage.id)
      }
      detail.openTasks = [...openMap.values()].sort((a, b) => (a.seq || 0) - (b.seq || 0))
      if (detail.group) {
        detail.group.openTotal = detail.openTasks.reduce((s, taskItem) => s + (taskItem.task?.open || 0), 0)
        detail.group.openForMe = detail.openTasks.filter(taskItem => ACTIVE_TASK_STATES.has(taskItem.task?.mine)).length
        syncGroupSummaryFromDetail(detail)
      }
    }

    if (Array.isArray(detail.tasksOnlyMessages) && updatedMessage.kind === 'task') {
      const tMap = new Map(detail.tasksOnlyMessages.map(taskItem => [taskItem.id, taskItem]))
      tMap.set(updatedMessage.id, updatedMessage)
      detail.tasksOnlyMessages = [...tMap.values()].sort((a, b) => (a.seq || 0) - (b.seq || 0))
    }
  }

  async function loadMoreGroupMembers(groupId, { all = false } = {}) {
    const runSingleLoop = async () => {
      for (;;) {
        const detail = state.groupDetails.get(groupId)
        if (!detail || !detail.membersMore || !state.groupsOn) break
        const offset = (detail.members || []).length
        let res
        try {
          res = await fetchGroupDetail(groupId, { memberOffset: offset, limit: 1 })
        } catch (err) {
          if (handleGroupError(groupId, err)) return
          throw err
        }
        const live = state.groupDetails.get(groupId)
        if (!live || !state.groupsOn) return
        const incoming = res.members || []
        if (!incoming.length) {
          live.membersMore = false
          live.allMembersLoaded = true
          break
        }
        const seen = new Set((live.members || []).map(m => m.id))
        const merged = [...(live.members || [])]
        for (const m of incoming) {
          if (!seen.has(m.id)) { seen.add(m.id); merged.push(m) }
        }
        live.members = merged
        live.membersMore = Boolean(res.membersMore)
        live.allMembersLoaded = !live.membersMore
        if (res.group) { live.group = res.group; syncGroupSummaryFromDetail(live) }
        if (!all || !live.membersMore) break
      }
    }

    const initial = state.groupDetails.get(groupId)
    if (!initial || !initial.membersMore) return
    if (initial.memberLoadPromise) {
      await initial.memberLoadPromise
      if (!all) return
      const after = state.groupDetails.get(groupId)
      if (!after?.membersMore) return
    }
    const targetDetail = state.groupDetails.get(groupId)
    if (!targetDetail) return
    targetDetail.loadingMembers = true
    renderContextDrawer()
    const p = (async () => {
      try {
        await runSingleLoop()
      } finally {
        const d = state.groupDetails.get(groupId)
        if (d) { d.loadingMembers = false; d.memberLoadPromise = null }
        renderDetail()
      }
    })()
    targetDetail.memberLoadPromise = p
    return p
  }

  async function ensureAllGroupMembers(groupId) {
    return loadMoreGroupMembers(groupId, { all: true })
  }

  // 席位找你的话：凡是此刻真的摆在本人眼前的（任一筛选下时间线里渲染出来的、输入框上方那行正显示的），就报给服务端记成
  // 看过；没渲染的一条也不报。和普通未读的游标分开：游标只在「全部」且最新一页上屏时才动，这里不受筛选限制。
  // 每次一批最多 100 条；报失败就把本地的「看过」退回去，下次展示时再报。
  // 只在页面可见并且窗口有焦点时报：窗口露在另一块屏幕上、人在别处干活时画出来的，先不算；窗口重新得到焦点时
  // （见下面 focus / visibilitychange）再按那一刻还在画面里的报。
  function reportSeatCallsShown(groupId) {
    if (!state.groupsOn || state.readHold === `group:${groupId}` || state.current !== `group:${groupId}` || !$('messages')?.classList.contains('on') || document.hidden || !document.hasFocus()) return
    if (document.querySelector('.main')?.offsetParent === null || document.querySelector('dialog[open]')) return
    const detail = state.groupDetails.get(groupId)
    if (!detail?.group) return
    const box = $('message-detail'), askHost = $('composer-ask-host')
    const onScreen = new Set([...(box?.querySelectorAll('[data-dom-id]') || [])].map(n => n.dataset.domId))
    const pending = state.seatCallsReporting
    const shown = seatCallsShown(seatCallSource(detail), state.me?.id, id => !pending.has(id) &&
      (onScreen.has(`gmsg:${id}`) || Boolean(askHost && !askHost.hidden && askHost.dataset.callId === id)))
    if (!shown.length) return
    const setSeen = (ids, seen) => {
      const set = new Set(ids), live = state.groupDetails.get(groupId)
      if (!live) return
      const mark = list => (list || []).map(m => set.has(m.id) ? { ...m, callSeen: seen } : m)
      live.messages = mark(live.messages)
      live.seatCalls = mark(live.seatCalls)
      live.group.calls = Math.max(0, (live.group.calls || 0) + (seen ? -ids.length : ids.length))
      syncGroupSummaryFromDetail(live)
    }
    for (let i = 0; i < shown.length; i += 100) {
      const batch = shown.slice(i, i + 100)
      for (const id of batch) pending.add(id)
      setSeen(batch, true)
      // seq 0：只记这几条看过，不动普通未读的游标（服务端取较大值）。
      api(`groups/${encodeURIComponent(groupId)}/read`, { method: 'POST', body: { seq: 0, shown: batch } })
        .then(() => { for (const id of batch) pending.delete(id) })
        .catch(err => {
          for (const id of batch) pending.delete(id)
          setSeen(batch, false)
          renderList()
          handleGroupError(groupId, err)
        })
    }
    renderList()
  }

  function maybeMarkGroupRead(groupId) {
    if (state.readHold === `group:${groupId}`) return
    reportSeatCallsShown(groupId)
    // Report read ONLY when: (1) #messages tab is visible & group is active, (2) viewing 'all' messages,
    // (3) latest page has been rendered into DOM, and (4) page is in the foreground (!document.hidden).
    if (!state.groupsOn) return
    if (!$('messages')?.classList.contains('on') || state.current !== `group:${groupId}`) return
    if (state.groupViewFilter !== 'all') return
    if (document.hidden) return
    // On a narrow screen the conversation is hidden while the list shows; a dialog covers it on any screen.
    if (document.querySelector('.main')?.offsetParent === null || document.querySelector('dialog[open]')) return
    const detail = state.groupDetails.get(groupId)
    if (!detail?.group || !detail.latestLoaded) return
    const latestSeq = (detail.messages || []).at(-1)?.seq ?? null
    if (latestSeq == null) return
    if (state.renderedGroupLatest.get(groupId) !== latestSeq) return

    // 目标群里派给自己席位的活由席位自己取走，主人打开群不算读过（服务端也这样认）。
    const goalOn = state.groupGoals.has(groupId)
    const unreadForMe = p => p.id === state.me?.id && p.state === 'unread' && !(goalOn && p.agent)
    const hasUnreadTaskForMe = [...(detail.openTasks || []), ...(detail.messages || [])].some(m =>
      !m.recalled && (m.seq || 0) <= latestSeq && (
        (m.task?.mine === 'unread' && !(m.task?.people || []).length) ||
        (m.task?.people || []).some(unreadForMe)
      )
    )
    const shouldReport = (detail.group.unread || 0) > 0
      || (detail.group.mentions || 0) > 0
      || hasUnreadTaskForMe
      || detail.ackedReadSeq == null
      || latestSeq > detail.ackedReadSeq

    if (!shouldReport || detail.inFlightReadSeq === latestSeq) return

    detail.inFlightReadSeq = latestSeq
    const hadBadge = (detail.group.unread || 0) > 0 || (detail.group.mentions || 0) > 0
    detail.group.unread = 0
    detail.group.mentions = 0
    if (canWriteGroup(detail.group) && hasUnreadTaskForMe) {
      const flipUnreadToRead = list => (list || []).map(m => {
        if (m.recalled || m.kind !== 'task' || (m.seq || 0) > latestSeq || !m.task) return m
        const people = (m.task.people || []).map(p => unreadForMe(p) ? { ...p, state: 'read' } : p)
        const mine = m.task.mine === 'unread' && !people.some(p => p.id === state.me?.id && p.state === 'unread') ? 'read' : m.task.mine
        return { ...m, task: { ...m.task, ...(mine ? { mine } : {}), people } }
      })
      detail.messages = flipUnreadToRead(detail.messages)
      detail.openTasks = flipUnreadToRead(detail.openTasks)
    }
    syncGroupSummaryFromDetail(detail)
    if (hadBadge) renderList()

    api(`groups/${encodeURIComponent(groupId)}/read`, { method: 'POST', body: { seq: latestSeq } })
      .then(() => {
        const live = state.groupDetails.get(groupId)
        if (!live) return
        if (live.inFlightReadSeq === latestSeq) live.inFlightReadSeq = null
        live.ackedReadSeq = Math.max(live.ackedReadSeq ?? -1, latestSeq)
      })
      .catch(err => {
        const live = state.groupDetails.get(groupId)
        if (live && live.inFlightReadSeq === latestSeq) live.inFlightReadSeq = null
        handleGroupError(groupId, err)
      })
  }

  async function refreshGroupDetail(groupId, { markRead = true } = {}) {
    const reqSeq = (state.groupRefreshSeq.get(groupId) || 0) + 1
    state.groupRefreshSeq.set(groupId, reqSeq)
    const startMutEpoch = state.groupMutationEpoch.get(groupId) || 0

    let fresh
    try {
      const prior = state.groupDetails.get(groupId)
      fresh = await fetchGroupDetail(groupId, { lanes: 1, laneRev: prior?.laneSnapshotRev })
      if (!fresh.laneSnapshot && fresh.laneSnapshotRev != null && fresh.laneSnapshotRev === prior?.laneSnapshotRev) {
        fresh.laneSnapshot = prior.laneSnapshot
        fresh.laneHistory = prior.laneHistory
      }
    } catch (err) {
      if (handleGroupError(groupId, err)) return null
      if (!state.groupDetails.has(groupId) && state.current === `group:${groupId}`) {
        state.current = null
        state.detailTarget = ''
        state.composerTarget = ''
        renderList(); renderDetail()
      }
      throw err
    }

    if (!state.groupsOn || state.groupRefreshSeq.get(groupId) !== reqSeq) return null

    let cur = state.groupDetails.get(groupId)
    const collectActiveOpt = detailObj => {
      const keep = new Map()
      for (const [id, entry] of (detailObj?.optimisticMessages || new Map()).entries()) {
        if (entry.mutEpoch > startMutEpoch) keep.set(id, entry)
      }
      return keep
    }

    let optMap = collectActiveOpt(cur)
    const applyOpt = (m, map = optMap) => {
      const opt = map.get(m.id)
      return (opt && opt.mutEpoch > startMutEpoch) ? opt.msg : m
    }

    const freshMsgsRaw = fresh.messages || []
    const freshMsgIds = new Set(freshMsgsRaw.map(m => m.id))
    const freshOpenIds = new Set((fresh.openTasks || []).map(taskItem => taskItem.id))

    // Detect cached older tasks (outside latest page) that were previously open but are no longer in openTasks
    const oldOpenCandidates = new Map()
    for (const m of [...(cur?.messages || []), ...(cur?.tasksOnlyMessages || [])]) {
      if (!m?.id || m.kind !== 'task' || m.recalled) continue
      const wasOpen = (m.task?.open || 0) > 0 || (cur?.openTasks || []).some(taskItem => taskItem.id === m.id)
      if (wasOpen && !freshMsgIds.has(m.id) && !freshOpenIds.has(m.id) && !optMap.has(m.id)) {
        oldOpenCandidates.set(m.id, m)
      }
    }

    const refetchedById = new Map()
    if (oldOpenCandidates.size > 0) {
      const refetches = await Promise.all([...oldOpenCandidates.values()].map(m =>
        fetchGroupDetail(groupId, m.seq != null ? { before: m.seq + 1, limit: 1 } : { tasksOnly: 1, limit: 200 }).catch(() => null)
      ))
      if (!state.groupsOn || state.groupRefreshSeq.get(groupId) !== reqSeq) return null
      for (const r of refetches) {
        for (const msg of (r?.messages || [])) {
          if (msg?.id) refetchedById.set(msg.id, msg)
        }
      }
    }

    let fetchedTasksOnly = null
    if ((cur?.tasksOnlyMessages || state.groupViewFilter === 'tasks') && state.current === `group:${groupId}` && state.groupViewFilter === 'tasks') {
      fetchedTasksOnly = await fetchGroupDetail(groupId, { tasksOnly: 1 }).catch(() => null)
      if (!state.groupsOn || state.groupRefreshSeq.get(groupId) !== reqSeq) return null
    }

    // Re-read live cache right before committing so any concurrent before=seq or mutation that finished during await is preserved!
    cur = state.groupDetails.get(groupId)
    optMap = collectActiveOpt(cur)

    const openTasksMap = new Map()
    for (const taskItem of (fresh.openTasks || [])) {
      const resolved = applyOpt(taskItem, optMap)
      if (resolved && !resolved.recalled && (resolved.task?.open || 0) > 0) openTasksMap.set(resolved.id, resolved)
    }
    for (const [id, entry] of optMap.entries()) {
      const msg = entry.msg
      if (msg?.kind === 'task') {
        if (!msg.recalled && (msg.task?.open || 0) > 0) openTasksMap.set(id, msg)
        else openTasksMap.delete(id)
      }
    }
    const nextOpenTasks = [...openTasksMap.values()].sort((a, b) => (a.seq || 0) - (b.seq || 0))
    const openById = new Map(nextOpenTasks.map(taskItem => [taskItem.id, taskItem]))

    const freshMsgs = freshMsgsRaw.map(m => applyOpt(m, optMap))
    const updatedCurMsgs = (cur?.messages || []).map(m => applyOpt(openById.get(m.id) || refetchedById.get(m.id) || m, optMap))

    let mergedMessages
    let nextHasMore = Boolean(fresh.hasMore)
    if (updatedCurMsgs.length && freshMsgs.length) {
      const maxCurSeq = updatedCurMsgs.at(-1).seq ?? 0
      const minFreshSeq = freshMsgs[0].seq ?? 0
      if (minFreshSeq <= maxCurSeq + 1) {
        mergedMessages = mergeMessagesById(updatedCurMsgs, freshMsgs, optMap, startMutEpoch)
        nextHasMore = (updatedCurMsgs[0].seq ?? minFreshSeq) < minFreshSeq ? Boolean(cur.hasMore) : Boolean(fresh.hasMore)
      } else {
        mergedMessages = mergeMessagesById([], freshMsgs, optMap, startMutEpoch)
        nextHasMore = Boolean(fresh.hasMore)
      }
    } else {
      mergedMessages = mergeMessagesById(updatedCurMsgs, freshMsgs, optMap, startMutEpoch)
      nextHasMore = updatedCurMsgs.length && !freshMsgs.length ? Boolean(cur?.hasMore) : Boolean(fresh.hasMore)
    }

    // Preserve extra member pages loaded via memberOffset
    const nextMembers = [...(fresh.members || [])]
    let nextMembersMore = Boolean(fresh.membersMore)
    let allMembersLoaded = !nextMembersMore
    if (nextMembersMore && cur?.members?.length > nextMembers.length) {
      const seenMem = new Set(nextMembers.map(m => m.id))
      for (const m of cur.members) {
        if (!seenMem.has(m.id)) { seenMem.add(m.id); nextMembers.push(m) }
      }
      if (cur.allMembersLoaded && nextMembers.length >= (fresh.group?.memberCount || 0)) {
        nextMembersMore = false
        allMembersLoaded = true
      } else {
        nextMembersMore = Boolean(cur.membersMore)
        allMembersLoaded = !nextMembersMore
      }
    }

    let nextTasksOnly = cur?.tasksOnlyMessages
      ? mergeMessagesById(
          cur.tasksOnlyMessages.map(m => openById.get(m.id) || refetchedById.get(m.id) || m),
          [...freshMsgs.filter(m => m.kind === 'task'), ...(fetchedTasksOnly?.messages || [])],
          optMap,
          startMutEpoch,
          { allowOlderOptimistic: true }
        ).filter(m => m.kind === 'task')
      : (fetchedTasksOnly?.messages
          ? mergeMessagesById([], fetchedTasksOnly.messages, optMap, startMutEpoch, { allowOlderOptimistic: true }).filter(m => m.kind === 'task')
          : undefined)

    const nextGroup = (optMap.size > 0 && cur?.group && (state.groupMutationEpoch.get(groupId) || 0) > startMutEpoch)
      ? {
          ...fresh.group,
          openTotal: nextOpenTasks.reduce((s, taskItem) => s + (taskItem.task?.open || 0), 0),
          openForMe: nextOpenTasks.filter(taskItem => ACTIVE_TASK_STATES.has(taskItem.task?.mine)).length,
        }
      : fresh.group

    const nextDetail = {
      ...fresh,
      group: nextGroup,
      members: nextMembers,
      membersMore: nextMembersMore,
      allMembersLoaded,
      openTasks: nextOpenTasks,
      messages: mergedMessages,
      hasMore: nextHasMore,
      ...(nextTasksOnly ? { tasksOnlyMessages: nextTasksOnly } : {}),
      latestLoaded: true,
      optimisticMessages: optMap,
      ackedReadSeq: cur?.ackedReadSeq ?? null,
      inFlightReadSeq: cur?.inFlightReadSeq ?? null,
      loadingMore: Boolean(cur?.loadingMore),
      pagingSeq: cur?.pagingSeq || 0,
      loadingMembers: Boolean(cur?.loadingMembers),
      memberLoadPromise: cur?.memberLoadPromise || null,
    }

    if (Number(cur?.laneDismissRev) > (Number(nextDetail.laneDismissRev) || 0)) {
      nextDetail.laneDismissRev = cur.laneDismissRev
      nextDetail.laneDismissed = cur.laneDismissed
    }
    state.groupDetails.set(groupId, nextDetail)
    syncGroupSummaryFromDetail(nextDetail)
    refreshGroupGoal(groupId, { force: goalSeatsStale(state.groupGoals.get(groupId)?.seats, mergedMessages) })
    // Refresh conflict cards when the group reloads or receives settled/withdrawn replies.
    const conflictRefreshIds = new Set()
    for (const m of mergedMessages) {
      if (!m?.conflict?.id) continue
      const ev = m.conflict.event
      if ((ev === 'settled' || ev === 'withdrawn') && !state.conflictEventSynced.has(m.id)) {
        state.conflictEventSynced.add(m.id)
        conflictRefreshIds.add(m.conflict.id)
      } else if (ev === 'opened') {
        const cached = state.conflictsById.get(m.conflict.id)
        if (cached?.status === 'ready' && cached.conflict?.status === 'open') {
          conflictRefreshIds.add(m.conflict.id)
        }
      }
    }
    for (const cid of conflictRefreshIds) fetchConflictById(cid, { force: true })
    renderList()
    renderDetail()
    if (markRead) maybeMarkGroupRead(groupId)
    return nextDetail
  }

  const loadOlderGroupMessages = guard(async groupId => {
    const detail = state.groupDetails.get(groupId)
    if (!detail || !detail.hasMore || detail.loadingMore || !state.groupsOn) return
    const earliestSeq = detail.messages?.[0]?.seq
    if (earliestSeq == null) return
    const pageReq = (detail.pagingSeq || 0) + 1
    detail.pagingSeq = pageReq
    detail.loadingMore = true
    const startMutEpoch = state.groupMutationEpoch.get(groupId) || 0
    const startRefreshSeq = state.groupRefreshSeq.get(groupId) || 0
    renderDetail()
    const box = $('message-detail')
    const prevHeight = box ? box.scrollHeight : 0
    const prevTop = box ? box.scrollTop : 0
    try {
      // Paging older history via peek=1&before=seq never advances last_read_seq
      let older
      try {
        older = await fetchGroupDetail(groupId, { before: earliestSeq, limit: 50 })
      } catch (err) {
        if (handleGroupError(groupId, err)) return
        throw err
      }
      const live = state.groupDetails.get(groupId)
      if (!live || !state.groupsOn || live.pagingSeq !== pageReq) return
      const optMap = live.optimisticMessages instanceof Map ? live.optimisticMessages : new Map()
      live.messages = mergeMessagesById(live.messages || [], older.messages || [], optMap, startMutEpoch)
      const curEarliest = live.messages[0]?.seq
      if (curEarliest == null || curEarliest <= earliestSeq) {
        live.hasMore = Boolean(older.hasMore)
      }
      // Only adopt summary/openTasks from older response if no newer refresh or write superseded it
      if ((state.groupRefreshSeq.get(groupId) || 0) === startRefreshSeq && (state.groupMutationEpoch.get(groupId) || 0) === startMutEpoch) {
        if (older.openTasks) live.openTasks = older.openTasks
        if (older.group) { live.group = older.group; syncGroupSummaryFromDetail(live) }
      }
    } finally {
      const live = state.groupDetails.get(groupId)
      if (live && live.pagingSeq === pageReq) live.loadingMore = false
    }
    // 翻到的是旧群的更早消息：数据照样并进它的缓存，但不重画、不动当前群的滚动位置。
    if (state.current !== `group:${groupId}`) return
    renderDetail()
    if (box && state.current === `group:${groupId}`) {
      box.scrollTop = Math.max(0, box.scrollHeight - prevHeight + prevTop)
    }
  })

  const toggleGroupTasksOnly = guard(async (groupId, turnOn, focusTaskId = '') => {
    if (!turnOn) {
      state.groupViewFilter = 'all'
      renderDetail()
      return
    }
    state.groupViewFilter = 'tasks'
    renderDetail()
    const detail = state.groupDetails.get(groupId)
    if (detail && !detail.tasksOnlyMessages) {
      const startMutEpoch = state.groupMutationEpoch.get(groupId) || 0
      let res
      try {
        res = await fetchGroupDetail(groupId, { tasksOnly: 1 })
      } catch (err) {
        if (handleGroupError(groupId, err)) return
        throw err
      }
      const live = state.groupDetails.get(groupId)
      if (!live || !state.groupsOn) return
      const optMap = live.optimisticMessages instanceof Map ? live.optimisticMessages : new Map()
      live.tasksOnlyMessages = mergeMessagesById(live.tasksOnlyMessages || [], res.messages || res.openTasks || [], optMap, startMutEpoch, { allowOlderOptimistic: true }).filter(m => m.kind === 'task')
    }
    renderDetail()
    if (focusTaskId) requestAnimationFrame(() => flashTimelineNode(`gmsg:${focusTaskId}`))
  })

  const openTask = taskId => {
    closeAgentMenu()
    state.readHold = null
    const task = state.tasks.find(taskItem => taskItem.id === taskId)
    if (task?.groupId && state.groupsOn) return openGroup(task.groupId)
    const decision = task ? decisionForTask(task) : null
    if (decision) return openDecision(decision.id)
    if (!$('messages').classList.contains('on')) show('messages')
    closeContextMenu()
    state.replyingKey = state.addingAssigneeKey = null
    state.current = `task:${taskId}`
    $('app').classList.add('show-main')
    renderList(); renderDetail()
  }

  const openConversation = guard(async rawId => {
    closeAgentMenu()
    state.readHold = null
    const id = (state.me?.id && rawId === state.me.id) ? 'self' : rawId
    if (!$('messages').classList.contains('on')) show('messages')
    closeContextMenu()
    state.replyingKey = state.addingAssigneeKey = null
    state.openReceiptKey = state.openReactionKey = state.openEmojiPickerKey = state.openAckEmojiKey = null
    state.editingGroupId = state.editingGroupField = state.drawerAvatarMenuGroupId = null
    state.current = `person:${id}`
    const needRead = allDmMessages().filter(m => dmConvId(m) === id && isIncoming(m) && !m.pat && (!m.read || Boolean(m.receipt?.canAck)))
    for (const m of needRead) m.read = true
    $('app').classList.add('show-main')
    renderList(); renderDetail()
    if (needRead.length) {
      await Promise.all(needRead.map(m =>
        api(`messages/${encodeURIComponent(m.id)}/read`, { method: 'POST' })
          .then(res => {
            const updated = res?.message || res
            if (updated?.id) updateDmMessageInState(updated)
          })
          .catch(() => {})
      ))
      renderList(); renderDetail()
    }
  })

  const openGroup = guard(async groupId => {
    dropStickyRemind(groupId)
    closeAgentMenu()
    state.readHold = null
    if (!state.groupsOn) {
      evictGroup(groupId, t('panel.a.group.featureOff'))
      return
    }
    if (!$('messages').classList.contains('on')) show('messages')
    closeContextMenu()
    state.replyingKey = state.addingAssigneeKey = null
    state.editingGroupId = null; state.editingGroupField = null; state.drawerAvatarMenuGroupId = null; state.addingMemberGroupId = null
    state.openReceiptKey = state.openReactionKey = state.openEmojiPickerKey = state.openAckEmojiKey = state.confirmingRemoveKey = state.confirmingLeaveGroupId = null
    state.groupViewFilter = 'all'
    state.current = `group:${groupId}`
    $('app').classList.add('show-main')
    renderList()
    if (!state.groupDetails.has(groupId)) renderDetail()
    await refreshGroupDetail(groupId, { markRead: true })
  })

  // Refreshes overlap: a push from the server, the person's own action, the slow safety net. One asked earlier that
  // answers after a later one has been taken in would put back what was there before (and announce again what had
  // already come in), so it is set aside: the later one has the newer state.
  let messagesAsked = 0, messagesTaken = 0
  async function loadMessages(quiet = false) {
    const asked = ++messagesAsked
    const [msgData, taskData, groupData, decisionData] = await Promise.all([
      api('messages'),
      api('tasks'),
      api('groups?all=1').catch(error => {
        if (error instanceof Expired) throw error
        // Preserve last known group state on transient network / 5xx errors; only explicit unavailable or 404 turns groups off.
        if (error.transient) {
          return { groups: state.groups, available: state.groupsOn, transientError: true }
        }
        return { groups: [], available: false }
      }),
      api('decisions').catch(error => {
        if (error instanceof Expired) throw error
        return null
      }),
    ])
    if (asked < messagesTaken) return
    messagesTaken = asked
    // What is new since the last look, for the system notification: nothing on the first load, which only sets the mark.
    const firstLoad = !state.seen
    const fresh = firstLoad ? [] : (msgData.inbox || []).filter(m => !state.prunedDmIds.has(m.id) && !state.seen.has(m.id) && (m.pat || !m.read))
    const reportedBefore = new Set(state.sent.filter(m => m.outcome).map(peerKey))
    const groupsBefore = firstLoad || !state.groupsOn ? null : new Map(state.groups.map(g => [g.id, { unread: g.unread, calls: g.calls, mentions: g.mentions, openForMe: g.openForMe }]))
    state.inbox = (msgData.inbox || []).filter(m => !state.prunedDmIds.has(m.id))
    state.sent = (msgData.sent || []).filter(m => !state.prunedDmIds.has(m.id))
    const reports = firstLoad ? [] : state.sent.filter(m => (m.outcome === 'done' || m.outcome === 'declined') && m.outcomeSeen !== true && !reportedBefore.has(peerKey(m)))
    state.agents = msgData.agents || {}
    state.dmEmojis = allowedEmojis(msgData)
    takeEmojiDesign(msgData)
    state.tasks = taskData.tasks || []
    applyDecisionList(decisionData)
    state.seen = new Set(state.inbox.map(m => m.id))

    if (groupData.available === false) {
      disableGroupsFeature()
    } else if (!groupData.transientError) {
      state.groupsOn = groupData.available === true
      state.groups = groupData.groups || []
      const visibleIds = new Set(state.groups.map(g => g.id))
      const openGid = state.current?.startsWith('group:') ? state.current.slice(6) : ''
      for (const cachedGid of [...state.groupDetails.keys()]) {
        if (!visibleIds.has(cachedGid) && cachedGid !== openGid) {
          state.groupDetails.delete(cachedGid)
          state.renderedGroupLatest.delete(cachedGid)
        }
      }
      syncGroupEntries()
    } else {
      syncGroupEntries()
    }

    // What arrives in the conversation that is open has been seen: it is read here as it is for the sender.
    const openId = state.current?.startsWith('person:') && state.readHold !== state.current ? state.current.slice(7) : ''
    if (openId && !document.hidden && $('messages').classList.contains('on')) {
      for (const m of state.inbox.filter(x => dmConvId(x) === openId && !x.pat && (!x.read || Boolean(x.receipt?.canAck)))) {
        m.read = true
        api(`messages/${encodeURIComponent(m.id)}/read`, { method: 'POST' })
          .then(res => {
            const updated = res?.message || res
            if (updated?.id) { updateDmMessageInState(updated); renderList(); renderDetail() }
          })
          .catch(() => {})
      }
    }
    notifyArrivals(fresh, reports, groupData.available === false || groupData.transientError ? null : groupsBefore)
    if (state.current?.startsWith('group:') && state.groupsOn) {
      const gid = state.current.slice(6)
      await refreshGroupDetail(gid, { markRead: !document.hidden && $('messages').classList.contains('on') }).catch(() => {})
    }
    await loadConflicts({ status: (state.current === 'conflicts' && state.conflictsTab === 'all') ? 'all' : 'open', quiet: true }).catch(err => {
      if (err instanceof Expired) throw err
    })
    await refreshStrongPokes({ quiet: true }).catch(err => {
      if (err instanceof Expired) throw err
    })
    // The newest conversation is opened once, when the message page is first shown with nothing chosen. Later refreshes,
    // pushes and time spent in settings or the install guide only bring new data: they never change what is on screen.
    // The welcome card and the connected note keep the right side too.
    const firstShow = !state.autoPicked && $('messages').classList.contains('on')
    if (firstShow) state.autoPicked = true
    if (firstShow && !state.current && !state.installGuide && !welcomeWanted() && !state.agentJustConnected && window.innerWidth > 860) {
      const activeGroups = state.groupsOn ? state.groups.filter(g => !g.duty && !g.archived && (!g.settled || (g.mentions || 0) > 0 || (g.openForMe || 0) > 0)) : []
      const candidates = [
        ...activeGroups.map(g => ({ kind: 'group', id: g.id, at: +new Date(g.lastAt) || 0 })),
        ...[...state.inbox, ...state.sent].map(m => ({ kind: 'dm', id: dmConvId(m), at: Math.max(+new Date(m.sentAt) || 0, +new Date(m.outcomeAt) || 0) })),
      ].sort((a, b) => b.at - a.at)
      if (candidates[0]?.kind === 'group') { await openGroup(candidates[0].id); return }
      if (candidates[0]?.kind === 'dm') { await openConversation(candidates[0].id); return }
    }
    renderList(); renderDetail()
    refreshVisibleDecisions()
    void quiet
  }
