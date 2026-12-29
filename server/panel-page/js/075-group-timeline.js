
  function renderGroupItems(detail, lane, threadLines = new Map()) {
    const group = detail.group
    const allKnown = [...(detail.openTasks || []), ...(detail.tasksOnlyMessages || []), ...(detail.messages || [])]
    const msgMap = new Map()
    for (const item of allKnown) if (item?.id) msgMap.set(item.id, item)

    const reportByTaskAndUser = new Map()
    for (const item of detail.messages || []) {
      if (item.kind === 'report' && item.replyToId && item.fromId && !item.recalled) {
        const sub = reportByTaskAndUser.get(item.replyToId) || new Map()
        sub.set(item.fromId, item.id)
        reportByTaskAndUser.set(item.replyToId, sub)
      }
    }

    // Older lane nodes belong in the side list even when the corresponding main page is not loaded.
    const timeline = groupTimelineList(detail, state.groupViewFilter, state.me?.id)
    if (lane === 'side' && detail.laneSnapshot?.length && state.groupViewFilter === 'all') {
      const shown = new Set(timeline.map(m => m.id))
      for (const m of detail.laneSnapshot) {
        if (m.lane !== 'side' || m.recalled || goalPresence(m) || shown.has(m.id)) continue
        timeline.push(m)
        msgMap.set(m.id, m)
      }
      timeline.sort((a, b) => a.seq - b.seq)
    }
    const visible = lane === 'side' ? visibleLaneThreads(detail) : null
    const trace = lane === 'main' && state.laneTraceGroups.has(group.id)
    const filtered = trace ? timeline.filter(m => m.lane !== 'side' || !m.thread || threadLines.has(m.thread)) : lane ? timeline.filter(m => (m.lane === 'side') === (lane === 'side') && (!visible || !m.thread || visible.has(m.thread))) : timeline

    const moreNode = lane !== 'side' && state.groupViewFilter === 'all' && detail.hasMore
      ? el('div', { class: 'history-more-wrap' },
          el('button', {
            type: 'button',
            id: 'btn-load-older',
            class: 'history-more-btn',
            disabled: Boolean(detail.loadingMore),
            text: detail.loadingMore ? t('panel.b.timeline.loadingOlder') : t('panel.b.timeline.loadOlder'),
            onclick: () => loadOlderGroupMessages(group.id),
          }))
      : null

    const returns = lane === 'main' && !trace ? renderReturnCards(detail, filtered, threadLines) : new Map()
    // Use the same visibility and current-turn data as the side panel. One thread appears
    // once: a delivery card, a link on its human message, or a row among the AI updates.
    const bridges = new Map()
    if (lane === 'main' && !trace) {
      const lastHuman = new Map(), lastStep = new Map()
      for (const m of timeline) {
        if (!threadLines.has(m.thread) || m.recalled) continue
        if (m.lane === 'side') lastStep.set(m.thread, m)
        else if (!m.fromAgent && !isSystemMsg(m)) lastHuman.set(m.thread, m)
      }
      const sections = new Map()
      for (const [thread, last] of lastStep) {
        const lines = threadLines.get(thread)
        if (lines.some(line => line.delivery)) continue
        const human = lastHuman.get(thread)
        const pending = lines.find(line => line.turn === state.me.id) || lines.find(line => line.turn)
        const preview = parseMessageLayers(last.body || '').humanBody.slice(0, 80) || t('panel.b.lanes.read')
        const read = () => openLaneReader(group.id, thread)
        if (human && last.seq > human.seq) {
          bridges.set(human.id, el('button', { type: 'button', class: 'lane-human-bridge' + (pending?.turn === state.me.id ? ' is-urgent' : ''), onclick: read },
            el('span', { class: 'b-elbow', 'aria-hidden': 'true' }), el('span', { class: 'b-txt', text: preview }),
            pending ? el('span', { class: 'b-step', text: lineProgress(pending) }) : null))
          continue
        }
        const pos = filtered.findLastIndex(m => m.seq < last.seq)
        if (!sections.has(pos)) sections.set(pos, { mine: [], waiting: [], quiet: [] })
        const bucket = sections.get(pos)
        const mine = pending?.turn === state.me.id
        const active = pending && (mine || lines.some(line => line.person.id === state.me.id))
        const target = mine ? bucket.mine : active ? bucket.waiting : bucket.quiet
        target.push(el('button', { type: 'button', class: 'lane-ledger-row', onclick: read },
          el('span', { class: 'b-txt', text: preview }),
          pending ? el('span', { class: mine ? 'lane-ledger-stat-me' : 'b-step', text: lineProgress(pending) }) : null))
      }
      for (const [pos, part] of sections) {
        const quiet = part.quiet.length ? el('details', {},
          el('summary', { class: 'lane-ledger-quiet-btn', text: t('panel.b.lanes.quiet', { count: part.quiet.length }) }), ...part.quiet) : null
        const ledger = el('section', { class: 'timeline-item lane-fold-item is-ledger' },
          el('div', { class: 'lane-ledger' }, ...part.mine, ...part.waiting, quiet))
        returns.set(pos, [...(returns.get(pos) || []), ledger])
      }
    }
    if (!filtered.length && !returns.size) {
      return [
        moreNode,
        // 最近一页可能只有不画出来的席位状态记录（加入、退出、掉线），更早还有消息时不说「暂无消息」。
        el('div', { class: 'chat-empty' }, el('p', { text: state.groupViewFilter !== 'all' ? t('panel.b.timeline.emptyFilter') : moreNode ? t('panel.b.timeline.emptyRecent') : t('panel.b.timeline.empty') })),
      ].filter(Boolean)
    }

    const canReplyInRoom = canWriteGroup(group)
    const availableEmojis = allowedEmojis(detail)
    if (!state.emojiGroups.length) takeEmojiDesign(detail)
    // 有目标的群：派给 Agent 的活一件一行，自己席位说的话靠左。没有目标的群、只看任务和只看与我相关都照旧。
    const goalView = state.groupGoals.get(group.id) || null
    const goalFold = lane !== 'side' && goalView && state.groupViewFilter === 'all' ? foldGoalTasks(detail.messages || [], { seats: goalView.seats || [] }) : null
    const pendingCallIds = new Set(pendingSeatCalls(seatCallSource(detail), state.me?.id).map(m => m.id))

    const toggleGroupReaction = (m, emoji, currentlyMine) => guard(async () => {
      const lockKey = `react:${group.id}:${m.id}:${emoji}`
      if (state.submittingKeys.has(lockKey)) return
      const curDetail = state.groupDetails.get(group.id)
      if (!state.groupsOn || !curDetail) { evictGroup(group.id, t('panel.b.group.unavailable')); return }
      if (!canWriteGroup(curDetail.group || group) || m.recalled) return
      state.submittingKeys.add(lockKey)
      state.openEmojiPickerKey = null
      state.openAckEmojiKey = null
      let res
      try {
        res = await api(`groups/${encodeURIComponent(group.id)}/messages/${encodeURIComponent(m.id)}/react`, {
          method: 'POST',
          body: { emoji, on: !currentlyMine },
        })
      } catch (err) {
        state.submittingKeys.delete(lockKey)
        if (handleGroupError(group.id, err, { messageScoped: true })) return
        throw err
      }
      state.submittingKeys.delete(lockKey)
      if (res?.message) recordGroupMutation(group.id, res.message)
      if (!currentlyMine) noteEmojiUse(emoji)
      renderList(); renderDetail()
    })()

    const triggerGroupPat = targetUserId => guard(async () => {
      const lockKey = `pat:${group.id}:${targetUserId}`
      if (state.submittingKeys.has(lockKey)) return
      const curDetail = state.groupDetails.get(group.id)
      if (!state.groupsOn || !curDetail) { evictGroup(group.id, t('panel.b.group.unavailable')); return }
      if (!canWriteGroup(curDetail.group || group)) return
      state.submittingKeys.add(lockKey)
      let res
      try {
        res = await api(`groups/${encodeURIComponent(group.id)}/pat`, {
          method: 'POST',
          body: { userId: targetUserId, requestId: makeRequestId() },
        })
      } catch (err) {
        state.submittingKeys.delete(lockKey)
        if (isLightLimitError(err)) {
          toast(err.message || t('panel.b.timeline.patTooOften'), 'warn')
          return
        }
        if (handleGroupError(group.id, err)) return
        throw err
      }
      state.submittingKeys.delete(lockKey)
      if (res?.message) recordGroupMutation(group.id, res.message)
      renderList(); renderDetail()
      requestAnimationFrame(() => scrollToBottom(true))
    })()

    const triggerGroupAck = m => guard(async () => {
      const ackKey = `ack:${group.id}:${m.id}`
      if (state.submittingKeys.has(ackKey)) return
      const curDetail = state.groupDetails.get(group.id)
      if (!state.groupsOn || !curDetail) { evictGroup(group.id, t('panel.b.group.unavailable')); return }
      state.submittingKeys.add(ackKey)
      renderDetail()
      let res
      try {
        res = await api(`groups/${encodeURIComponent(group.id)}/messages/${encodeURIComponent(m.id)}/ack`, { method: 'POST', body: {} })
      } catch (err) {
        state.submittingKeys.delete(ackKey)
        renderDetail()
        if (handleGroupError(group.id, err, { messageScoped: true })) return
        throw err
      }
      state.submittingKeys.delete(ackKey)
      if (res?.message) recordGroupMutation(group.id, res.message)
      renderList(); renderDetail()
    })()

    const triggerGroupRecall = m => guard(async () => {
      const recallLockKey = `recall:${group.id}:${m.id}`
      if (state.submittingKeys.has(recallLockKey)) return
      const curDetail = state.groupDetails.get(group.id)
      const curGroup = curDetail?.group || group
      const curMsg = findGroupMessage(curDetail, m.id) || m
      if (!state.groupsOn || !curDetail) { evictGroup(group.id, t('panel.b.group.unavailable')); return }
      if (!canWriteGroup(curGroup) || curMsg.recalled) {
        renderDetail()
        return toast(t('panel.b.timeline.cannotRecall'), 'warn')
      }
      if (!confirm(t('panel.b.timeline.recallConfirm'))) return
      state.submittingKeys.add(recallLockKey)
      renderDetail()
      let res
      try {
        res = await api(`groups/${encodeURIComponent(group.id)}/messages/${encodeURIComponent(m.id)}/recall`, { method: 'POST', body: {} })
      } catch (err) {
        state.submittingKeys.delete(recallLockKey)
        renderDetail()
        if (handleGroupError(group.id, err, { messageScoped: true })) return
        throw err
      }
      state.submittingKeys.delete(recallLockKey)
      if (res?.message) recordGroupMutation(group.id, res.message)
      renderList(); renderDetail()
      toast(t('panel.b.timeline.recalled'))
      try {
        await refreshGroupDetail(group.id, { markRead: false })
        await loadMessages(true)
      } catch (refreshErr) {
        if (refreshErr instanceof Expired) return gate(t('panel.b.sessionExpired'))
        toast(t('panel.b.timeline.recalledSyncLater'), 'warn')
      }
    })()

    const renderGroupPillsBlock = (m, actKey, { omitUrgent = false, omitReceipt = false, omitCount = false } = {}) => renderMessagePillsBlock(m, actKey, {
      showUrgent: Boolean(m.urgent && !omitUrgent),
      showReceiptCount: !omitReceipt && !omitCount,
      groupId: group.id,
      canAck: !omitReceipt && Boolean(m.receipt?.canAck && canReplyInRoom && !m.recalled),
      ackBusy: state.submittingKeys.has(`ack:${group.id}:${m.id}`),
      onAck: () => triggerGroupAck(m),
      canReact: Boolean(canReplyInRoom && !m.recalled),
      emojis: availableEmojis,
      onReact: (em, on) => toggleGroupReaction(m, em, on),
    })

    const nodes = filtered.map(m => {
      const domId = `gmsg:${m.id}`
      const taskRoot = goalFold?.owner.get(m.id)
      if (taskRoot) return taskRoot === m.id ? { taskLine: goalFold.lines.get(taskRoot) } : null
      if (m.recalled) {
        const isTaskGone = m.kind === 'task'
        const said = m.mine
          ? t(isTaskGone ? 'panel.b.timeline.recalledLine.youTask' : 'panel.b.timeline.recalledLine.youMessage')
          : t(isTaskGone ? 'panel.b.timeline.recalledLine.otherTask' : 'panel.b.timeline.recalledLine.otherMessage', { name: m.from || t('panel.b.fallback.member') })
        return el('div', { class: 'timeline-item msg-recalled', 'data-dom-id': domId },
          `${said}${m.sentAt ? ` · ${when(m.sentAt)}` : ''}`)
      }
      if (m.pat && typeof m.pat === 'object') return renderPatLine(m, domId)
      // 目标开始、到期、结束、接管首脑这类记录，在目标群里只留一行小字（席位进出和掉线已在上面滤掉，只看群顶席位栏）。
      if (goalView && m.goalEvent && m.goalWhat !== 'invite') return renderGoalEventLine(m, domId, goalView.seats)

      const isSys = isSystemMsg(m)
      // A decision put to the group is its card; the card has its own ways to answer it.
      const decisionInfo = !isSys && decisionMain(m) ? m.decision : null
      const conflictInfo = (m.conflict && typeof m.conflict === 'object' && m.conflict.id) ? m.conflict : null
      if (isSys && conflictInfo && conflictInfo.event && conflictInfo.event !== 'opened') {
        if ((conflictInfo.event === 'settled' || conflictInfo.event === 'withdrawn') && !state.conflictEventSynced.has(m.id)) {
          state.conflictEventSynced.add(m.id)
          fetchConflictById(conflictInfo.id, { force: true })
        }
        return renderConflictEventRow(m, group.id)
      }

      // 自己的席位说的话像别人发来的一样靠左；它找主人、主人还没回的那条，左边带一道红条。
      const seatSide = Boolean(goalView && !isSys && m.mine && m.fromAgent)
      const callPending = seatSide && pendingCallIds.has(m.id)
      // An app or a webhook bot someone added to the group: its name, its picture and a tag saying what it is.
      const machine = isSys ? '' : rememberSender(m)
      // Dazi speaks for itself under the product's name, in the viewer's language.
      const sender = isSys
        ? { id: 'dazi', realName: t('common.brand.name'), shown: t('common.brand.name'), agentTag: '', avatar: '' }
        : machine
          ? { id: m.fromId, realName: m.from, shown: m.from, agentTag: '', avatar: m.fromId }
        : seatSide
          ? { id: m.fromId, realName: m.from, shown: t('panel.b.goal.mySeat', { agent: AGENT_SHORT[m.fromAgent] || m.fromAgent }), agentTag: '', avatar: '' }
          : groupMemberInfo(group.id, m.fromId, m.from)
      const { quoteWho, quoteText, humanBody, aiContext } = parseMessageLayers(m.body)
      const actKey = `grp:${group.id}:${m.id}`
      const recallLockKey = `recall:${group.id}:${m.id}`
      const recallBusy = state.submittingKeys.has(recallLockKey)
      const isTask = !isSys && m.kind === 'task'
      const isReport = !isSys && m.kind === 'report'
      const isCreator = !isSys && Boolean(m.mine || (state.me?.id && m.fromId === state.me.id))
      const mentionedMe = !m.mine && !(group.muted && m.mentionsAll) && (m.mentions || []).some(x => x.id === state.me?.id || (x.id === 'all' && !group.muted))
      const myTaskState = m.task?.mine ?? (m.task?.people || []).find(p => p.id === state.me?.id)?.state
      const needsMyTaskAction = Boolean(isTask && canReplyInRoom && ACTIVE_TASK_STATES.has(myTaskState))
      const handedAgent = state.groupHandedLocal.get(`${group.id}:${m.id}`)
      const mineEmojiSet = new Set((Array.isArray(m.reactions) ? m.reactions : []).filter(r => r?.mine).map(r => r.emoji))

      const isConflictOpenMsg = Boolean(isSys && conflictInfo?.event === 'opened' && conflictInfo.id)
      let conflictEntry = null
      if (isConflictOpenMsg) {
        conflictEntry = state.conflictsById.get(conflictInfo.id) || null
        if (!conflictEntry) {
          fetchConflictById(conflictInfo.id)
          conflictEntry = state.conflictsById.get(conflictInfo.id) || { status: 'loading' }
        }
      }
      const conflictObj = conflictEntry?.status === 'ready' ? conflictEntry.conflict : null
      const quoteSnippetText = conflictObj?.question || humanBody

      const canHandoffAi = Boolean(!isSys && !decisionInfo && !group.archived && !m.recalled && (needsMyTaskAction || !m.mine))
      noteHandoff(actKey, { ok: canHandoffAi, handedTo: handedAgent || '', alive: () => {
        const detailNow = state.groupDetails.get(group.id), cur = detailNow && findGroupMessage(detailNow, m.id)
        if (!state.groupsOn || !cur || cur.recalled || detailNow.group?.archived) return false
        if (isSystemMsg(cur)) return false
        return !cur.mine || (cur.kind === 'task' && ACTIVE_TASK_STATES.has(cur.task?.mine ?? (cur.task?.people || []).find(p => p.id === state.me?.id)?.state))
      } })
      const triggerGroupAi = (anchorId, point = null) => askAgent({ key: actKey, anchorId, point,
        handoff: agent => handoffGroupItem(group, m, agent, needsMyTaskAction ? (state.wbDrafts.get(actKey) || '') : '', needsMyTaskAction ? actKey : '') })

      const canPinNow = groupCanPinMessage(group, m)
      const isPinned = (group.pins || []).some(p => p.id === m.id)
      const fwdGateGrp = groupForwardGate(group, m)
      const metaTools = !group.archived ? el('span', { class: 'msg-meta-tools' },
        canReplyInRoom && availableEmojis.length > 0 ? renderEmojiMetaTool({ actKey, emojis: availableEmojis, mineEmojiSet, onToggle: (em, on) => toggleGroupReaction(m, em, on) }) : null,
        canReplyInRoom ? el('button', {
          type: 'button',
          class: 'meta-link',
          text: t('panel.b.timeline.quote'),
          onclick: () => setComposerQuote(isSys ? t('common.brand.name') : (m.fromAgent ? t('panel.b.agentOf', { name: m.from, agent: AGENT_SHORT[m.fromAgent] || m.fromAgent }) : m.from), quoteSnippetText, domId, m.id, !isSys && !machine && !m.mine && m.fromId ? { id: m.fromId, name: m.from } : null, { system: isSys }),
        }) : null,
        fwdGateGrp ? el('button', {
          type: 'button',
          class: `meta-link${fwdGateGrp.reason ? ' is-unavailable' : ''}`,
          text: t('panel.a.forward.action'),
          title: fwdGateGrp.reason || '',
          onclick: forwardEntryRun(fwdGateGrp, { sourceType: 'group', groupId: group.id, messageId: m.id }),
        }) : null,
        canHandoffAi && !needsMyTaskAction ? agentButton({ key: actKey, slot: 'meta', cls: 'meta-link', run: triggerGroupAi }) : null,
        canPinNow ? el('button', {
          type: 'button',
          class: 'meta-link',
          disabled: state.submittingKeys.has(`pin:${group.id}:${m.id}`),
          text: isPinned ? t('panel.b.pin.unpin') : t('panel.b.pin.pin'),
          onclick: () => toggleGroupPin(group.id, m.id, !isPinned),
        }) : null,
        (!isSys && canReplyInRoom && isCreator && !m.recalled && !decisionInfo) ? el('button', {
          type: 'button',
          class: 'meta-link danger',
          disabled: recallBusy,
          text: recallBusy ? t('panel.b.timeline.recalling') : t('panel.b.timeline.recall'),
          onclick: () => triggerGroupRecall(m),
        }) : null) : null

      const statusBits = []
      // What the AI on duty sent carries AI 代回 beside the name, which says the same.
      if (!isSys && m.fromAgent && !seatSide && !m.marks?.duty) {
        statusBits.push(m.mine
          ? t('panel.b.timeline.sentByMyAgent', { agent: AGENT_SHORT[m.fromAgent] || m.fromAgent })
          : t('panel.b.timeline.sentByAgent', { name: m.from }))
      }
      if (isReport) statusBits.push(t('panel.b.timeline.report'))
      if (isTask) statusBits.push(m.task?.open === 0 ? t('panel.b.timeline.taskSettled') : t('panel.b.timeline.task'))
      if (!m.recalled && m.mentionApps?.length) statusBits.push(t('panel.c.apps.sentToApps', { names: fmt.list(m.mentionApps.map(app => app.name)) }))
      if (handedAgent) statusBits.push(t('panel.b.timeline.handedTo', { agent: AGENT_SHORT[handedAgent] || handedAgent }))

      const meta = el('div', { class: 'msg-meta' },
        (decisionInfo ? decisionNeedsMe(decisionInfo.id) : (needsMyTaskAction || (mentionedMe && (!conflictObj || conflictObj.status === 'open')))) ? el('span', { class: 'state-dot' }) : null,
        el('strong', { class: 'msg-author', text: sender.shown, title: sender.realName }),
        isSys ? el('span', { class: 'sys-tag', text: t('panel.b.timeline.systemTag') }) : null,
        machine ? el('span', { class: 'sender-tag', text: machine === 'app' ? t('panel.b.app') : t('panel.b.bot') }) : null,
        participationTag(m),
        callPending ? el('span', { class: 'meta-pill urgent', text: t('panel.b.needsYou') }) : null,
        el('span', { text: when(m.sentAt) }),
        statusBits.length ? el('span', { class: `msg-status${(isTask && m.task?.open === 0) ? ' ok' : ''}`, text: statusBits.join(' · ') }) : null,
        lane === 'side' && m.thread && !m.recalled ? el('button', { type: 'button', class: 'meta-link', text: t('panel.b.lanes.dismiss'),
          onclick: guard(() => changeLaneVisibility(group.id, { threadId: m.thread, throughSeq: visible.get(m.thread)?.seq, throughAt: visible.get(m.thread)?.at })) }) : null,
        metaTools)

      let replyRef = null
      if (m.replyToId) {
        const ref = msgMap.get(m.replyToId)
        if (ref) {
          // A reminder or a result answering a decision quotes its question, not the whole text an older client reads.
          const refDecision = !ref.recalled && decisionMain(ref)
          const refWho = isSystemMsg(ref) ? t('common.brand.name') : ref.fromAgent ? t('panel.b.agentOf', { name: ref.from, agent: AGENT_SHORT[ref.fromAgent] || ref.fromAgent }) : ref.from
          replyRef = renderQuoteBlock(
            ref.recalled ? t('panel.b.timeline.original') : `${refWho}${refDecision ? ` · ${t('panel.b.decision.title')}` : ref.kind === 'task' ? ` · ${t('panel.b.timeline.task')}` : ''}`,
            ref.recalled ? t('panel.b.timeline.refRecalled') : refDecision ? decisionQuestionOf(ref.body) : plainSnippet(ref.body, 240),
            `gmsg:${ref.id}`
          )
        } else {
          replyRef = renderQuoteBlock(t('panel.b.timeline.quoted'), quoteText || t('panel.b.timeline.earlier'), `gmsg:${m.replyToId}`)
        }
      } else if (quoteWho) {
        replyRef = renderQuoteBlock(quoteWho, quoteText)
      }

      const showConflictCard = Boolean(conflictObj)
      const hasGrpSurface = !showConflictCard && !decisionInfo && Boolean(replyRef || humanBody)
      // An AI button in a group message hands it to the reader's own assistant, as 转给 AI does, with the button's words.
      const aiFromButton = canHandoffAi ? (prompt, button) => {
        const r = button.getBoundingClientRect()
        askAgent({ key: actKey, point: { x: r.left, y: r.bottom }, handoff: agent => handoffGroupItem(group, m, agent, prompt) })
      } : null
      const surface = m.forward && !showConflictCard && !decisionInfo
        ? el('div', { class: 'msg-surface has-forward' },
          replyRef,
          renderForwardSurface(m, { actKey, isGroup: true, groupId: group.id, onAi: aiFromButton }))
        : m.card && !showConflictCard && !decisionInfo
        ? el('div', { class: 'msg-surface has-card' }, replyRef, renderCard(m.card, { messageId: m.id, attachments: m.attachments, isGroup: true, groupId: group.id, onAi: aiFromButton, machine: Boolean(machine), onCallback: m.fromApp && canWriteGroup(group) ? (element, button) => pressCardButton(m, m.card, element, button, { groupId: group.id }) : null }))
        : hasGrpSurface ? el('div', { class: 'msg-surface' },
        replyRef,
        humanBody ? renderChatBody(humanBody, { messageId: m.id, attachments: m.attachments, isGroup: true, groupId: group.id, onAi: aiFromButton, names: m.mentions }) : null) : null

      let conflictCardNode = null
      if (showConflictCard) {
        conflictCardNode = renderConflictCard(conflictObj, { inList: false })
      } else if (isConflictOpenMsg && conflictEntry?.status === 'loading') {
        conflictCardNode = el('div', { class: 'conflict-loading-tip', text: t('panel.b.conflict.loadingOne') })
      } else if (isConflictOpenMsg && conflictEntry?.status === 'error') {
        conflictCardNode = el('div', { class: 'conflict-loading-tip' },
          el('span', { text: t('panel.b.conflict.notLoaded') }),
          el('button', {
            type: 'button',
            class: 'meta-link',
            text: t('panel.b.retry'),
            onclick: () => fetchConflictById(conflictInfo.id, { force: true }),
          }))
      }

      let actionNode = null
      // 邀请我加入目标的那条：我还没接受时，就地接受或不参加（和群顶自己的席位是同一件事）。
      // 只认这个目标开始之后发的邀请：同一个群以前的目标留下的旧邀请不再能点，免得点旧卡拒了新目标。
      const inviteOpen = Boolean(goalView && m.goalWhat === 'invite' && mentionedMe && canReplyInRoom && !group.archived && myInvitedSeat(goalView) &&
        Date.parse(m.sentAt || '') >= Date.parse(goalView.goal?.createdAt || ''))
      if (isTask) {
        actionNode = renderGroupTaskActions(group, m, actKey)
      } else if (inviteOpen) {
        const asked = goalJoinAskedAt(group.id, goalView.goal?.id)
        const declining = state.submittingKeys.has(`goal-decline:${group.id}:${goalView.goal?.id}`)
        actionNode = el('div', { class: 'action-whisper' },
          el('button', { type: 'button', class: 'act-link', 'aria-haspopup': 'menu', onclick: ev => { ev.stopPropagation(); openGoalInviteMenu(group, goalView, ev.currentTarget) } },
            icon('spark', 13), el('span', { text: asked ? t('panel.b.goal.invite.waiting') : t('panel.b.goal.invite.accept') })),
          el('button', { type: 'button', class: 'act-link', disabled: declining, onclick: guard(() => declineGoalInvite(group, goalView.goal)) },
            icon('undo', 13), el('span', { text: declining ? t('panel.b.goal.invite.declining') : t('panel.b.goal.decline') })))
      } else if (!isSys && !group.archived && mentionedMe && !decisionInfo) {
        actionNode = el('div', { class: 'action-whisper' },
          canReplyInRoom ? el('button', {
            type: 'button',
            class: 'act-link',
            onclick: () => setComposerQuote(m.fromAgent ? t('panel.b.agentOf', { name: m.from, agent: AGENT_SHORT[m.fromAgent] || m.fromAgent }) : m.from, humanBody, domId, m.id, m.fromId ? { id: m.fromId, name: m.from } : null),
          }, icon('reply', 13), el('span', { text: t('panel.b.timeline.reply') })) : null,
          agentButton({ key: actKey, slot: 'mention', cls: 'act-link', withIcon: true, run: triggerGroupAi }))
      }

      const taskCard = isTask && (m.task?.people?.length || m.task)
        ? renderMissionCard(m.task.people || [], {
            receipts: true,
            groupId: group.id,
            taskMsg: m,
            canManage: Boolean(isCreator && canReplyInRoom && !m.recalled),
            eligibleMembers: detail.members || [],
            reportMsgByUser: reportByTaskAndUser.get(m.id) || null,
          })
        : null

      const canPat = Boolean(!isSys && !machine && !m.mine && m.fromId && m.fromId !== state.me?.id && canReplyInRoom)
      const pillsBlock = renderGroupPillsBlock(m, actKey, { omitUrgent: Boolean(taskCard), omitReceipt: isSys || Boolean(decisionInfo), omitCount: seatSide })
      const copyableBody = String(humanBody || conflictObj?.question || '').trim()
      const canAckNow = Boolean(!isSys && m.receipt?.canAck && canReplyInRoom && !m.recalled)
      const canRecallNow = Boolean(!isSys && canReplyInRoom && isCreator && !m.recalled)

      const avatarNode = isSys
        ? el('span', { class: 'msg-avatar' }, renderDaziAvatar(28))
        : seatSide
          ? el('span', { class: 'msg-avatar is-seat' }, agentIcon(m.fromAgent) || el('span', { class: 'sys-avatar', text: SEAT_BADGE[m.fromAgent] || String(m.fromAgent).slice(0, 2).toUpperCase() }))
          : el('span', {
            class: `msg-avatar${canPat ? ' pat-ready' : ''}`,
            'data-avatar-name': m.from || sender.realName || '',
            ...(canPat ? {
              title: t('panel.b.timeline.patHint', { name: m.from || sender.realName }),
              ondblclick: e => { e.preventDefault(); triggerGroupPat(m.fromId) },
            } : {}),
          }, avatar(sender.avatar, 28))

      const grpStrongPokeTargets = (!isSys && !m.recalled && m.mine && canReplyInRoom) ? strongPokeGroupTargets(detail, m) : []
      const canStrongPokeGrp = grpStrongPokeTargets.length > 0
      const grpStrongPokeBlock = canStrongPokeGrp ? renderStrongPokeGroupBlock(group, m, grpStrongPokeTargets) : renderStrongPokeReceiptOnly('group', m.id)
      const grpItemNode = el('div', { class: `timeline-item msg-item${m.mine && !seatSide ? ' mine' : ''}${callPending ? ' calls-owner' : ''}${decisionInfo ? ' decision-item' : ''}`, 'data-dom-id': domId, 'data-act-key': actKey, tabindex: '0' },
        avatarNode,
        el('div', { class: 'msg-col' },
          meta,
          surface,
          participationActions({ ...m, groupId: group.id }),
          conflictCardNode,
          decisionInfo ? renderDecisionCard(decisionInfo.id, { fallback: humanBody }) : null,
          taskCard,
          m.forward ? null : renderAiAppendixBlock(aiContext, actKey),
          // A decision's attachments are its options' pictures, shown on its card.
          decisionInfo ? null : renderAttachList(m.id, (m.attachments || []).filter(a => !inlineImageIds(m.forward ? parseMessageLayers(m.forward.originalBody).humanBody : humanBody).has(a?.fileId) && !cardImageIds(m.forward ? m.forward.originalCard : m.card).has(a?.fileId)), actKey, { isGroup: true, groupId: group.id }),
          renderDecisionLink(m, { groupId: group.id }),
          pillsBlock,
          actionNode,
          grpStrongPokeBlock))

      msgContextConfigs.set(grpItemNode, () => ({
        emojis: (canReplyInRoom && !m.recalled && availableEmojis.length > 0) ? availableEmojis : [],
        mineEmojiSet,
        onEmoji: (em, on) => toggleGroupReaction(m, em, on),
        items: [
          (canReplyInRoom && !m.recalled) ? {
            label: t('panel.b.timeline.reply'),
            icon: 'reply',
            run: () => setComposerQuote(isSys ? t('common.brand.name') : (m.fromAgent ? t('panel.b.agentOf', { name: m.from, agent: AGENT_SHORT[m.fromAgent] || m.fromAgent }) : m.from), quoteSnippetText, domId, m.id, !isSys && !m.mine && m.fromId ? { id: m.fromId, name: m.from } : null, { system: isSys }),
          } : null,
          canStrongPokeGrp ? {
            label: grpStrongPokeTargets.length > 1 ? t('panel.c.poke.choose') : t('panel.c.poke.person', { v0: grpStrongPokeTargets[0].name }),
            icon: 'pat',
            run: () => grpStrongPokeTargets.length === 1
              ? triggerStrongPoke({ sourceType: 'group', groupId: group.id, messageId: m.id, targetIds: [grpStrongPokeTargets[0].id], targetName: grpStrongPokeTargets[0].name })
              : toggleStrongPokePicker(`group:${m.id}`, grpStrongPokeTargets),
          } : null,
          fwdGateGrp ? {
            label: t('panel.a.forward.action'),
            icon: 'reply',
            run: forwardEntryRun(fwdGateGrp, { sourceType: 'group', groupId: group.id, messageId: m.id }),
          } : null,
          copyableBody ? {
            label: t('panel.b.timeline.copyText'),
            icon: 'copy',
            run: () => copyText(copyableBody).then(ok => toast(ok ? t('panel.b.timeline.textCopied') : t('panel.b.copyFailed'), ok ? '' : 'warn')),
          } : null,
          canHandoffAi ? agentMenuItem(actKey, () => triggerGroupAi('', ctxMenuPoint)) : null,
          canAckNow ? {
            label: t('panel.b.timeline.ack'),
            icon: 'check',
            run: () => triggerGroupAck(m),
          } : null,
          canPat ? {
            label: t('panel.b.timeline.pat'),
            icon: 'pat',
            run: () => triggerGroupPat(m.fromId),
          } : null,
          canPinNow ? {
            label: isPinned ? t('panel.b.pin.unpin') : t('panel.b.pin.pin'),
            icon: 'up',
            run: () => toggleGroupPin(group.id, m.id, !isPinned),
          } : null,
          ...(isTask && m.task && !m.task.settledOutcome && canReplyInRoom && !m.recalled && (isCreator || group.canPin) ? ['done', 'cancelled'].map(outcome => ({
            label: t('panel.b.settle.' + outcome),
            icon: 'settle',
            run: guard(async () => {
              const note = window.prompt(t('panel.b.settle.' + outcome), '')
              if (note == null) return
              await api('groups/' + encodeURIComponent(group.id) + '/messages/' + encodeURIComponent(m.id) + '/settle',
                { method: 'POST', body: { outcome, note } })
              await refreshGroupDetail(group.id, { markRead: false })
            }),
          })) : []),
          canRecallNow ? {
            label: t('panel.b.timeline.recall'),
            icon: 'undo',
            danger: true,
            sepBefore: true,
            run: () => triggerGroupRecall(m),
          } : null,
        ].filter(Boolean),
      }))
      if (bridges.has(m.id)) grpItemNode.append(bridges.get(m.id))
      return grpItemNode
    })

    if (lane === 'side') {
      const threads = new Map()
      filtered.forEach((m, i) => {
        const key = m.thread || m.id
        const entries = threads.get(key) || []
        if (nodes[i]) entries.push({ m, node: nodes[i] })
        threads.set(key, entries)
      })
      return Array.from(threads.values()).filter(entries => entries.length)
        .sort((a, b) => a.at(-1).m.seq - b.at(-1).m.seq).map(entries => {
          const { m, node } = entries.at(-1)
          const history = entries.slice(0, -1)
          const lines = threadLines.get(m.thread) || []
          return el('section', { class: 'lane-thread-card' }, node,
            ...lines.map(line => el('div', { class: 'lane-side-line' },
              el('span', { text: deliveryLineLabel(line) }), el('span', { class: 'msg-meta', text: lineProgress(line) }),
              lineCloseButton(group, m.thread, line),
              line.delivery && lineView(group, m.thread, line).view !== 'card' ?
                lineViewButton(group, m.thread, line, 'card', t('panel.b.lanes.restore')) : null)),
            history.length ? el('details', { class: 'lane-thread-history' },
              el('summary', { text: t('panel.b.lanes.earlier', { count: history.length }) }), ...history.map(entry => entry.node)) : null,
            m.thread && visible.has(m.thread) ? el('button', { type: 'button', class: 'meta-link lane-read', text: t('panel.b.lanes.read'),
              onclick: () => openLaneReader(group.id, m.thread) }) : null)
        })
    }

    // 挨着的几件活放进同一块，块里一件一行。
    const flowNodes = [...(returns.get(-1) || [])]
    for (const node of nodes.flatMap((node, i) => [node, ...(returns.get(i) || [])])) {
      if (!node) continue
      if (!node.taskLine) { flowNodes.push(node); continue }
      const last = flowNodes.at(-1)
      const run = last?.classList?.contains('task-run') ? last : el('div', { class: 'timeline-item task-run' })
      if (run !== last) flowNodes.push(run)
      run.append(renderGoalTaskLine(group, node.taskLine, goalView))
    }
    const out = moreNode ? [moreNode, ...flowNodes] : flowNodes
    const listGroup = state.groups.find(g => g.id === group.id)
    const settledNote = getSettledTimelineNote(group, listGroup)
    if (lane !== 'side' && settledNote && detail.latestLoaded && state.groupViewFilter === 'all') {
      out.push(el('div', { class: 'settled-timeline-note' },
        el('span', { text: settledNote })))
    }
    return out
  }

  function jumpOrOpenGroupTask(groupId, taskId) {
    const domId = `gmsg:${taskId}`
    if (document.querySelector(`[data-dom-id="${CSS.escape(domId)}"]`)) {
      flashTimelineNode(domId)
      return
    }
    const detail = state.groupDetails.get(groupId)
    const fromOpen = (detail?.openTasks || []).find(taskItem => taskItem.id === taskId)
    if (fromOpen) {
      state.groupViewFilter = 'tasks'
      renderDetail()
      requestAnimationFrame(() => flashTimelineNode(domId))
      if (detail && !detail.tasksOnlyMessages) {
        toggleGroupTasksOnly(groupId, true, taskId)
      }
      return
    }
    toggleGroupTasksOnly(groupId, true, taskId)
  }

  window.addEventListener('dazi-locate-thread', event => {
    const { groupId, messageId, askId, seq } = event.detail || {}
    if (groupId && (messageId || askId)) jumpToGroupMessage(groupId, messageId || askId, { seq })
  })
  function executeLeaveGroup(group) {
    if (!canWriteGroup(group)) return
    const lockKey = `leave:${group.id}`
    if (state.submittingKeys.has(lockKey)) return
    guard(async () => {
      state.submittingKeys.add(lockKey)
      renderContextDrawer()
      try {
        await api(`groups/${encodeURIComponent(group.id)}/leave`, { method: 'POST', body: {} })
      } catch (err) {
        state.submittingKeys.delete(lockKey)
        renderContextDrawer()
        if (handleGroupError(group.id, err)) return
        throw err
      }
      state.submittingKeys.delete(lockKey)
      state.confirmingLeaveGroupId = null
      evictGroup(group.id)
      toast(t('panel.b.group.left', { name: group.name }))
      try { await loadMessages(true) } catch { /* ignore post-leave refresh blip */ }
    })()
  }

  // The owner closes the group for everyone. The name sent is the one the confirm bar was opened on, so the server
  // can refuse a mistaken id, and a group renamed in the meantime has to be confirmed again under its new name.
  function executeDissolveGroup(group, name, confirmKey) {
    if (group.canDissolve !== true) return
    const lockKey = `dissolve:${group.id}`
    if (state.submittingKeys.has(lockKey)) return
    // Only this group's own bar is closed when the answer comes back: another group's may have been opened since.
    const closeBar = () => { if (state.confirmingLeaveGroupId === confirmKey) state.confirmingLeaveGroupId = null }
    guard(async () => {
      state.submittingKeys.add(lockKey)
      renderContextDrawer()
      let res
      try {
        res = await api(`groups/${encodeURIComponent(group.id)}/dissolve`, { method: 'POST', body: { name } })
      } catch (err) {
        state.submittingKeys.delete(lockKey)
        closeBar()
        renderContextDrawer()
        if (handleGroupError(group.id, err)) return
        // A running goal, work not yet reported, or no longer the owner: the server's own words say what to do first.
        if ([400, 403, 409].includes(err.status)) { toast(err.message || t('panel.b.group.notDissolved'), 'warn'); return }
        throw err
      }
      state.submittingKeys.delete(lockKey)
      closeBar()
      evictGroup(group.id)
      if (res?.failed) toast(t('panel.b.group.dissolvedSomeUntold', { name, count: Number(res.failed) || 0 }), 'warn')
      else toast(t('panel.b.group.dissolved', { name }))
      try { await loadMessages(true) } catch { /* ignore post-dissolve refresh blip */ }
    })()
  }

  // Handing a group over takes two steps, both kept in the slot the leave and dissolve bars use, so only one of them is
  // ever open: whom (transfer:<group>), then a confirm bar that names them (transfer:<group>:<person>). Whoever has left
  // the group in between is no longer in the list, which closes the bar; `stale` says the slot is still held by a step
  // that can no longer be shown, so the drawer lets go of it and their coming back does not open the bar again.
  function groupTransferStep(group, members, slot, myId) {
    const key = `transfer:${group?.id}`
    const can = group?.canTransfer === true
    const others = (members || []).filter(m => m.id !== myId)
    const picking = can && slot === key
    const to = can ? others.find(m => slot === `${key}:${m.id}`) || null : null
    const mine = typeof slot === 'string' && (slot === key || slot.startsWith(`${key}:`))
    return { key, can, others, picking, to, stale: mine && !picking && !to }
  }
  function renderGroupTransfer(step, { nameOf, faceOf, busy, onPick, onCancel, onConfirm }) {
    // Two people shown under one name are told apart by the end of their ids, in the list and on the confirm bar alike.
    // Should even those ends be the same, the whole id is shown.
    const end = m => String(m.id).slice(-4)
    const tail = m => {
      const same = step.others.filter(other => nameOf(other) === nameOf(m))
      if (same.length < 2) return ''
      return same.filter(other => end(other) === end(m)).length > 1 ? t('panel.b.transfer.id', { id: m.id }) : t('panel.b.transfer.idEnd', { end: end(m) })
    }
    if (step.picking) {
      const rows = step.others.map(m => el('li', { 'data-name': nameOf(m).toLowerCase() },
        el('button', { type: 'button', onclick: () => onPick(m) }, faceOf(m), el('span', { text: nameOf(m) }),
          tail(m) ? el('small', { class: 'drawer-transfer-tail', text: tail(m) }) : null)))
      // A short list needs no search; a long one is narrowed in place, without drawing the drawer again.
      const filter = step.others.length > 8 ? el('input', { type: 'search', class: 'sidebar-search', placeholder: t('panel.b.transfer.search'), 'aria-label': t('panel.b.transfer.searchLabel') }) : null
      filter?.addEventListener('input', () => {
        const q = filter.value.trim().toLowerCase()
        for (const row of rows) row.hidden = Boolean(q) && !row.dataset.name.includes(q)
      })
      return el('div', { class: 'drawer-section' },
        el('div', { class: 'drawer-head' },
          el('span', { text: t('panel.b.transfer.pick') }),
          el('button', { type: 'button', class: 'meta-link', text: t('common.action.cancel'), onclick: onCancel })),
        step.others.length
          ? el('div', { class: 'drawer-add-box' }, filter, el('ul', { class: 'entry-results drawer-transfer-list' }, ...rows))
          : el('div', { class: 'drawer-note', text: t('panel.b.transfer.alone') }))
    }
    if (!step.to) return null
    // The sentence names the person in bold: its words come from the dictionary on either side of the name.
    const mark = '\u0001'
    const [before, after = ''] = t('panel.b.transfer.confirm', { name: mark, tail: tail(step.to) ? t('panel.b.transfer.tail', { tail: tail(step.to) }) : '' }).split(mark)
    return el('div', { class: 'drawer-section' },
      el('div', { class: 'drawer-confirm-bar stack' },
        el('span', {}, before, el('strong', { text: nameOf(step.to) }), after),
        el('span', { class: 'drawer-confirm-btns' },
          el('button', { type: 'button', class: 'meta-link', disabled: busy, text: t('common.action.cancel'), onclick: onCancel }),
          el('button', {
            type: 'button',
            class: 'meta-link danger',
            disabled: busy,
            text: busy ? t('panel.b.transfer.busy') : t('panel.b.transfer.confirmButton'),
            onclick: () => onConfirm(step.to),
          }))))
  }

  // The owner hands the group to one of its members and stays in it as a member. Who that is was named on the confirm
  // bar; the server has the last word on whether they are still in the group and whether I still own it.
  function executeTransferGroup(group, member, confirmKey) {
    if (group.canTransfer !== true) return
    const lockKey = `transfer:${group.id}`
    if (state.submittingKeys.has(lockKey)) return
    const closeBar = () => { if (state.confirmingLeaveGroupId === confirmKey) state.confirmingLeaveGroupId = null }
    guard(async () => {
      state.submittingKeys.add(lockKey)
      renderContextDrawer()
      let res
      try {
        res = await api(`groups/${encodeURIComponent(group.id)}/transfer`, { method: 'POST', body: { to: member.id } })
      } catch (err) {
        state.submittingKeys.delete(lockKey)
        closeBar()
        renderContextDrawer()
        if (handleGroupError(group.id, err)) return
        // No longer the owner, or they have left or been switched off since: the server's own words say which.
        if ([400, 403, 409].includes(err.status)) {
          toast(err.message || t('panel.b.transfer.notDone'), 'warn')
          try { await refreshGroupDetail(group.id, { markRead: false }) } catch { /* ignore */ }
          return
        }
        throw err
      }
      state.submittingKeys.delete(lockKey)
      closeBar()
      recordGroupMutation(group.id)
      const detail = state.groupDetails.get(group.id)
      if (res?.group && detail) { detail.group = res.group; syncGroupSummaryFromDetail(detail) }
      renderList(); renderDetail()
      toast(t('panel.b.transfer.done', { name: res?.transferred?.to?.name || member.name }))
      try {
        await refreshGroupDetail(group.id, { markRead: false })
        await loadMessages(true)
      } catch { /* ignore */ }
    })()
  }
