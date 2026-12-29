
  function updateDmMessageInState(updated) {
    if (!updated?.id) return
    const mergeOne = x => x.id === updated.id
      ? { ...x, ...updated, ...(x.toSelf ? { mine: x.mine, toSelf: true } : {}) }
      : x
    noteDmChange(updated.id, mergeOne)
    state.inbox = state.inbox.map(mergeOne)
    state.sent = state.sent.map(mergeOne)
  }

  function toggleDmReaction(m, emoji, currentlyMine) {
    const lockKey = `dm-react:${m.id}:${emoji}`
    if (state.submittingKeys.has(lockKey)) return
    guard(async () => {
      state.submittingKeys.add(lockKey)
      state.openEmojiPickerKey = null
      state.openAckEmojiKey = null
      let res
      try {
        res = await api(`messages/${encodeURIComponent(m.id)}/react`, {
          method: 'POST',
          body: { emoji, on: !currentlyMine },
        })
      } finally {
        state.submittingKeys.delete(lockKey)
      }
      const updated = res?.message || res
      if (updated?.id) updateDmMessageInState(updated)
      if (!currentlyMine) noteEmojiUse(emoji)
      renderList(); renderDetail()
    })()
  }

  function triggerDmAck(m) {
    const ackKey = `dm-ack:${m.id}`
    if (state.submittingKeys.has(ackKey)) return
    guard(async () => {
      state.submittingKeys.add(ackKey)
      state.openAckEmojiKey = null
      renderDetail()
      let res
      try {
        res = await api(`messages/${encodeURIComponent(m.id)}/read`, { method: 'POST' })
      } finally {
        state.submittingKeys.delete(ackKey)
      }
      const updated = res?.message || res
      if (updated?.id) updateDmMessageInState(updated)
      else {
        m.read = true
        if (m.receipt) m.receipt = { ...m.receipt, canAck: false, mine: 'human', acked: Math.max(1, m.receipt.acked || 0) }
      }
      renderList(); renderDetail()
    })()
  }

  function triggerDmPat(targetUserId) {
    if (!targetUserId || targetUserId === 'self' || targetUserId.startsWith('name:') || targetUserId === state.me?.id) return
    const lockKey = `dm-pat:${targetUserId}`
    if (state.submittingKeys.has(lockKey)) return
    guard(async () => {
      state.submittingKeys.add(lockKey)
      let res
      try {
        res = await api('messages/pat', { method: 'POST', body: { to: targetUserId } })
      } catch (err) {
        state.submittingKeys.delete(lockKey)
        if (isLightLimitError(err)) {
          toast(err.message || t('panel.a.touch.patTooOften'), 'warn')
          return
        }
        throw err
      }
      state.submittingKeys.delete(lockKey)
      const patMsg = res?.message || res
      if (patMsg?.id && !state.sent.some(x => x.id === patMsg.id) && !state.inbox.some(x => x.id === patMsg.id)) {
        state.sent.unshift({ mine: true, read: true, ...patMsg })
      }
      renderList(); renderDetail()
      requestAnimationFrame(() => scrollToBottom(true))
    })()
  }

  function closeDmTask(m) {
    if (!m?.id || !m.canClose || isDmTaskSettled(m)) return
    const lockKey = `dm-close:${m.id}`
    if (state.submittingKeys.has(lockKey)) return
    guard(async () => {
      state.submittingKeys.add(lockKey)
      renderDetail()
      let res
      try {
        res = await api(`messages/${encodeURIComponent(m.id)}/close`, { method: 'POST', body: {} })
      } catch (err) {
        state.submittingKeys.delete(lockKey)
        renderDetail()
        if (err.status === 409) {
          toast(err.message || t('panel.a.dm.closeConflict'), 'warn')
          loadMessages(true).catch(() => {})
          return
        }
        throw err
      }
      state.submittingKeys.delete(lockKey)
      const updated = res?.message || res
      updateDmMessageInState({
        ...m,
        ...(updated && typeof updated === 'object' ? updated : {}),
        state: 'cancelled',
        outcome: 'cancelled',
        canClose: false,
      })
      for (const taskItem of state.tasks) {
        if (!taskItem || (taskItem.id !== m.task && !(taskItem.people || []).some(p => p.message === m.id))) continue
        let changed = false
        for (const p of (taskItem.people || [])) {
          if (p.message === m.id && !TERMINAL_DM_STATES.has(p.state)) {
            if (p.state === 'unread' && taskItem.unread > 0) taskItem.unread--
            else if (p.state === 'read' && taskItem.read > 0) taskItem.read--
            else if (p.state === 'working' && taskItem.working > 0) taskItem.working--
            p.state = 'cancelled'
            changed = true
          }
        }
        if (changed) taskItem.cancelled = (taskItem.cancelled || 0) + 1
      }
      renderList(); renderDetail()
      toast(t('panel.a.dm.closed'))
      loadMessages(true).catch(refreshErr => {
        if (refreshErr instanceof Expired) gate(t('panel.a.session.expired'))
      })
    })()
  }

  // ---- 1-on-1 Editorial Timeline ----
  // What an AI sent says whose AI sent it, in the status beside the time, as a group's timeline does
  // (panel.b.timeline.sentByAgent). What a duty answered already says AI 代回 beside the name, and a job handed to one of
  // one's own AIs names the one it came from where the name would be (panel.a.dm.handoffFrom): neither says it again.
  function dmSentBy(m) {
    if (!m?.fromAgent || m.toSelf || m.marks?.duty) return ''
    const agent = AGENT_SHORT[m.fromAgent] || m.fromAgent
    return m.mine ? t('panel.a.dm.sentByMyAgent', { agent }) : t('panel.a.dm.sentByAgent', { name: m.from, agent })
  }

  function isAiWorkingOnMine(m) {
    return Boolean(m && m.working && m.workingBy === 'agent' && isIncoming(m) && !m.toSelf && !m.outcome
      && m.state !== 'cancelled' && m.state !== 'replied')
  }

  function renderDmItems(rows) {
    const dmEmojis = state.dmEmojis.length ? state.dmEmojis : DEFAULT_EMOJIS
    const rawItems = []
    rows.forEach((m, idx) => {
      const sentAt = +new Date(m.sentAt) || 0
      const incoming = isIncoming(m)
      // A decision is its card: the vote it is answered with shows in the card, not as a reply of its own.
      if (decisionMain(m)) { rawItems.push({ kind: 'decision', m, at: sentAt, order: idx * 2, domId: `msg:${m.id}` }); return }
      rawItems.push({ kind: incoming ? 'incoming' : 'outgoing', m, at: sentAt, order: idx * 2, domId: `msg:${m.id}` })
      if (m.pat && typeof m.pat === 'object') return
      if (incoming && m.outcome && m.outcome !== 'cancelled' && !m.toSelf && (m.outcomeNote || m.outcomeAttachments?.length)) {
        rawItems.push({ kind: 'my-out', m, at: Math.max(sentAt + 1, +new Date(m.outcomeAt) || sentAt + 1), order: idx * 2 + 1, domId: `my-out:${m.id}` })
      } else if (!incoming && m.outcome && m.outcome !== 'cancelled') {
        rawItems.push({ kind: 'peer-out', m, at: Math.max(sentAt + 1, +new Date(m.outcomeAt) || sentAt + 1), order: idx * 2 + 1, domId: `peer-out:${m.id}` })
      }
    })
    rawItems.sort((a, b) => (a.at - b.at) || (a.order - b.order))

    let lastActionableIdx = -1
    rawItems.forEach((it, idx) => {
      if (it.m.pat && typeof it.m.pat === 'object') return
      if (it.kind === 'incoming' && !it.m.outcome && it.m.state !== 'cancelled') lastActionableIdx = idx
      else if (it.kind === 'peer-out' && reportPending(it.m)) lastActionableIdx = idx
      else if (it.kind === 'outgoing') lastActionableIdx = -1
    })

    return rawItems.map((it, idx) => {
      const m = it.m
      if (m.pat && typeof m.pat === 'object') return renderPatLine(m, it.domId)
      if (it.kind === 'decision') return renderDecisionTimelineItem(m, it.domId)
      const isFocus = idx === lastActionableIdx
      const hasDmTouch = Boolean(!m.toSelf && (state.dmEmojis.length > 0 || Array.isArray(m.reactions) || Boolean(m.receipt)))

      if (it.kind === 'incoming') {
        const sender = m.toSelf ? contactFor('self') : contactFor(m.fromId || `name:${m.from}`)
        const peerId = m.toSelf ? '' : (m.fromId || (state.current?.startsWith('person:') ? state.current.slice(7) : ''))
        // From an app (or a bot): no pat, no quote to reply with; what it asks is answered with its buttons.
        const machineKind = rememberSender(m)
        const fromApp = Boolean(machineKind)
        const canPatPeer = Boolean(!m.toSelf && !fromApp && peerId && peerId !== 'self' && !peerId.startsWith('name:') && peerId !== state.me?.id && hasDmTouch)
        const canReactDm = Boolean(!m.toSelf && !m.localState && Array.isArray(m.reactions))
        const mineEmojiSet = new Set((Array.isArray(m.reactions) ? m.reactions : []).filter(r => r?.mine).map(r => r.emoji))
        const canAckDm = Boolean(!m.toSelf && m.receipt?.canAck)
        const { quoteWho, quoteText, humanBody, aiContext } = parseMessageLayers(m.body)
        const isClosedSelfTask = m.outcome === 'cancelled' || m.state === 'cancelled'
        const unhandled = !m.outcome && !isClosedSelfTask
        const canCloseSelfTask = Boolean(m.toSelf && m.canClose && !isDmTaskSettled(m) && !m.localState)
        const isTask = m.kind === 'task' || Boolean(m.task)
        const statusParts = [dmSentBy(m)].filter(Boolean)
        if (m.outcome === 'done') statusParts.push(t('panel.a.dm.status.done'))
        else if (m.outcome === 'declined') statusParts.push(t('panel.a.dm.status.declined'))
        else if (isClosedSelfTask) statusParts.push(t(m.toSelf ? 'panel.a.mission.state.settled' : 'panel.a.dm.status.peerSettled'))
        else if (m.handed && m.toAgent) statusParts.push(t('panel.a.dm.status.handed', { agent: AGENT_SHORT[m.toAgent] || m.toAgent }))
        else if (m.working) statusParts.push(isAiWorkingOnMine(m) ? t('panel.a.dm.aiWorking') : m.workingNote ? t('panel.a.list.working', { note: m.workingNote }) : t('panel.a.dm.status.working'))
        else if (isTask && !m.toSelf) statusParts.push(t('panel.a.dm.status.needsReport'))

        const actKey = `dm:${m.id}`
        // 处理过的也能再转给 AI：原来怎么处理的、回报了什么都不动，AI 办完再报才会换。应用发来的处理过就定了，不转。
        const canHandDm = cur => Boolean(cur && !cur.toSelf && cur.outcome !== 'cancelled' && cur.state !== 'cancelled' && (!cur.outcome || !rememberSender(cur)))
        noteHandoff(actKey, { ok: canHandDm(m), handedTo: !m.outcome && m.handed && m.toAgent ? m.toAgent : '',
          alive: () => canHandDm(state.inbox.find(x => x.id === m.id)) })
        const fwdGateDmIn = dmForwardGate(m)
        const metaTools = el('span', { class: 'msg-meta-tools' },
          canReactDm ? renderEmojiMetaTool({ actKey, emojis: dmEmojis, mineEmojiSet, onToggle: (em, on) => toggleDmReaction(m, em, on) }) : null,
          !m.toSelf && !fromApp ? el('button', { type: 'button', class: 'meta-link', text: t('panel.a.dm.quote'), onclick: () => setComposerQuote(m.from, humanBody, it.domId, m.id) }) : null,
          fwdGateDmIn ? el('button', { type: 'button', class: `meta-link${fwdGateDmIn.reason ? ' is-unavailable' : ''}`, text: t('panel.a.forward.action'), title: fwdGateDmIn.reason || '', onclick: forwardEntryRun(fwdGateDmIn, { sourceType: 'dm', messageId: m.id }) }) : null,
          m.outcome && canHandDm(m) ? agentButton({ key: actKey, slot: 'meta', cls: 'meta-link', run: anchorId => askAgent({ key: actKey, anchorId, handoff: agent => doIncomingHandoff(agent, '') }) }) : null,
          (m.outcome && !isClosedSelfTask) ? el('button', {
            type: 'button',
            class: 'meta-link',
            text: t('panel.a.dm.reopen'),
            onclick: () => {
              if (!state.wbDrafts.has(actKey)) state.wbDrafts.set(actKey, m.outcomeNote || '')
              if (!state.reportTrays.has(actKey)) state.reportTrays.set(actKey, seedTrayFromList(m.outcomeAttachments))
              state.replyingKey = actKey
              renderDetail()
              requestAnimationFrame(() => document.querySelector(`[data-act-key="${CSS.escape(actKey)}"] .inline-reply-input`)?.focus())
            },
          }) : null,
          el('button', {
            type: 'button',
            class: 'meta-link danger',
            text: t('common.action.delete'),
            onclick: guard(async () => {
              if (!confirm(t('panel.a.dm.confirmDeleteIn'))) return
              await api(`messages/${m.id}/delete`, { method: 'POST' })
              cancelReplyDraft(actKey)
              rememberPrunedDmId(m.id)
              state.inbox = state.inbox.filter(x => x.id !== m.id)
              state.sent = state.sent.filter(x => x.id !== m.id)
              renderList(); renderDetail(); toast(t('panel.a.dm.deleted'))
            }),
          }))

        const meta = el('div', { class: 'msg-meta' },
          unhandled ? el('span', { class: 'state-dot' }) : null,
          el('strong', { class: 'msg-author', text: m.toSelf ? t('panel.a.dm.handoffFrom', { agent: AGENT_SHORT[m.fromAgent] || m.fromAgent || t('panel.a.dm.otherClient') }) : sender.shown }),
          fromApp ? el('span', { class: 'sender-tag', text: t(machineKind === 'bot' ? 'panel.a.dm.bot' : 'panel.a.contact.app') }) : null,
          participationTag(m),
          el('span', { text: when(m.sentAt) }),
          statusParts.length ? el('span', {
            class: `msg-status${m.outcome === 'done' ? ' ok' : isClosedSelfTask ? ' cancelled' : ''}${isAiWorkingOnMine(m) && !m.handed ? ' is-ai-working' : ''}`,
            ...(isAiWorkingOnMine(m) && !m.handed ? { title: t('panel.a.dm.aiHint', { action: t(isTask ? 'panel.a.dm.done' : 'panel.a.dm.status.done') }) } : {}),
            text: statusParts.join(' · '),
          }) : null,
          renderOutcomeAgentTag(m.outcomeAgent, true),
          metaTools)

        const hasInSurface = Boolean(m.forward || quoteWho || humanBody || (m.toSelf && m.outcomeNote) || aiContext)
        // An AI button in the words hands this message to the reader's own assistant, the button's words going along.
        const aiFromButton = unhandled && !m.toSelf ? (prompt, button) => {
          const r = button.getBoundingClientRect()
          askAgent({ key: actKey, point: { x: r.left, y: r.bottom }, handoff: agent => doIncomingHandoff(agent, prompt) })
        } : null
        const surface = m.forward ? el('div', { class: 'msg-surface has-forward' },
          quoteWho ? renderQuoteBlock(quoteWho, quoteText) : null,
          renderForwardSurface(m, { actKey, onAi: aiFromButton }))
          : m.card ? el('div', { class: 'msg-surface has-card' }, renderCard(m.card, { messageId: m.id, attachments: m.attachments, onAi: aiFromButton, machine: fromApp, onCallback: fromApp ? (element, button) => pressCardButton(m, m.card, element, button) : null }))
          : hasInSurface ? el('div', { class: 'msg-surface' },
          quoteWho ? renderQuoteBlock(quoteWho, quoteText) : null,
          humanBody ? renderChatBody(humanBody, { messageId: m.id, attachments: m.attachments, onAi: aiFromButton }) : null,
          m.toSelf && m.outcomeNote ? el('div', { class: 'ai-appendix-body' }, ...renderRichBodyNodes(m.outcomeNote)) : null,
          renderAiAppendixBlock(aiContext, actKey)) : null

        const submitOutcome = (outcome, noteText) => guard(async () => {
          if (state.submittingKeys.has(actKey)) return
          const tray = state.reportTrays.get(actKey)
          if (trayBusy(tray)) return toast(t('panel.a.upload.stillUploading'), 'warn')
          if (trayFailed(tray)) return toast(t('panel.a.upload.removeFailed'), 'warn')

          const attachUris = tray ? tray.entries.map(e => e.uri) : []
          const fileIds = tray ? tray.files.filter(f => f.state === 'ready' && f.fileId).map(f => f.fileId) : []
          const optimisticAtt = trayToOptimisticAttachments(tray)
          const cleanNote = String(noteText || '').trim()

          const prev = {
            outcome: m.outcome,
            outcomeNote: m.outcomeNote,
            outcomeAt: m.outcomeAt,
            hasAtt: Object.prototype.hasOwnProperty.call(m, 'outcomeAttachments'),
            outcomeAttachments: m.outcomeAttachments,
            read: m.read,
          }
          const savedTray = tray

          state.submittingKeys.add(actKey)
          state.replyingKey = null
          if (state.reportAttachOpenKey === actKey) state.reportAttachOpenKey = null
          state.wbDrafts.delete(actKey)
          state.reportTrays.delete(actKey)
          state.handoffs.delete(actKey)

          m.outcome = outcome
          m.outcomeNote = cleanNote
          m.outcomeAt = new Date().toISOString()
          m.read = true
          if (optimisticAtt.length) m.outcomeAttachments = optimisticAtt
          else delete m.outcomeAttachments
          renderList(); renderDetail()

          let updated
          try {
            updated = await api(`messages/${m.id}/outcome`, {
              method: 'POST',
              body: {
                outcome,
                note: cleanNote,
                ...(attachUris.length ? { attach: attachUris } : {}),
                ...(fileIds.length ? { files: fileIds } : {}),
              },
            })
          } catch (err) {
            state.submittingKeys.delete(actKey)
            m.outcome = prev.outcome
            m.outcomeNote = prev.outcomeNote
            m.outcomeAt = prev.outcomeAt
            m.read = prev.read
            if (prev.hasAtt && prev.outcomeAttachments?.length) m.outcomeAttachments = prev.outcomeAttachments
            else delete m.outcomeAttachments
            state.wbDrafts.set(actKey, cleanNote)
            if (savedTray && trayCount(savedTray) > 0) state.reportTrays.set(actKey, savedTray)
            state.replyingKey = actKey
            renderList(); renderDetail()
            requestAnimationFrame(() => document.querySelector(`[data-act-key="${CSS.escape(actKey)}"] .inline-reply-input`)?.focus())
            throw err
          }

          state.submittingKeys.delete(actKey)
          if (updated && typeof updated === 'object') {
            Object.assign(m, updated)
            if (!updated.outcomeAttachments?.length) delete m.outcomeAttachments
          }
          renderList(); renderDetail()
          toast(t((cleanNote || optimisticAtt.length) ? 'panel.a.dm.repliedClosed' : 'panel.a.dm.closedDone'))
          loadMessages(true).catch(refreshErr => {
            if (refreshErr instanceof Expired) gate(t('panel.a.session.expired'))
          })
        })()

        // How it went is shown on the button that asked (see runHandoff); only what needs reading goes in a toast.
        const doIncomingHandoff = async (agent, noteText) => {
          const prompt = buildDmPrompt(m, noteText, false), long = linkTooLong(agent, prompt, noteText), inApp = opensApp(agent, long)
          const hadAttach = trayCount(state.reportTrays.get(actKey)) > 0
          state.replyingKey = null
          if (state.reportAttachOpenKey === actKey) state.reportAttachOpenKey = null
          rememberAgent(agent)
          const copied = await copyText(prompt)
          if (long && !copied) { state.replyingKey = actKey; throw longNotCopied() }
          const note = String(noteText || '').trim()
          await api(`messages/${m.id}/handoff${inApp ? '?open=app' : ''}`, { method: 'POST', body: note ? { agent, note } : { agent } })
          updateDmMessageInState({ id: m.id, toAgent: agent, handed: true, ...(m.outcome ? {} : { working: true }) })
          renderList()
          if (await handoffToDesktop({ agent, messageId: m.id, note: long ? '' : note })) {
            if (hadAttach || long) warnHandoff(agent, long, hadAttach)
            return ''
          }
          const said = long ? LONG_NOTE_TEXT(agent) : t(copied ? 'panel.a.agent.handedCopied' : 'panel.a.agent.handed', { agent: AGENT_SHORT[agent] || agent })
          toast(hadAttach ? `${said} · ${t('panel.a.agent.attachLeft')}` : said, hadAttach || long ? 'warn' : '', long ? { duration: 12_000 } : undefined)
          const link = AGENT_LINKS[agent]?.(long ? buildDmPrompt(m, '', false) : prompt)
          if (link) setTimeout(() => { try { location.href = link } catch { /* ignore */ } }, 50)
          return copied ? t('panel.a.agent.pasteIt') : t('panel.a.agent.typeIt', { prompt })
        }

        const triggerIncomingAi = point => askAgent({ key: actKey, point, handoff: agent => doIncomingHandoff(agent, state.wbDrafts.get(actKey) || '') })

        const actionNode = renderActionStrip({
          key: actKey,
          needsMe: unhandled,
          peerName: m.toSelf ? t('panel.a.dm.yourself') : m.from,
          doneLabel: t(isTask || m.toSelf ? 'panel.a.dm.done' : 'panel.a.dm.handledButton'),
          canDecline: true,
          // What goes back to an app is the outcome and a few words; the server takes no files for it.
          noFiles: fromApp,
          closeBusy: state.submittingKeys.has(`dm-close:${m.id}`),
          onCloseTask: canCloseSelfTask ? () => closeDmTask(m) : null,
          // Changing the reply of a message already closed keeps how it ended: a declined one stays declined.
          onReplySubmit: text => submitOutcome(m.outcome || 'done', text),
          onQuickDone: () => submitOutcome('done', state.wbDrafts.get(actKey) || ''),
          onDecline: () => submitOutcome('declined', state.wbDrafts.get(actKey) || ''),
          onHandoff: doIncomingHandoff,
        })

        const dmInPills = !m.toSelf ? renderMessagePillsBlock(m, actKey, {
          canAck: canAckDm,
          ackBusy: state.submittingKeys.has(`dm-ack:${m.id}`),
          onAck: () => triggerDmAck(m),
          canReact: canReactDm,
          emojis: dmEmojis,
          onReact: (em, on) => toggleDmReaction(m, em, on),
        }) : null

        const copyableText = String(humanBody || (m.toSelf ? (m.outcomeNote || '') : '')).trim()
        const dmInNode = el('div', { class: `timeline-item msg-item${isClosedSelfTask ? ' task-settled' : ''}`, 'data-dom-id': it.domId, 'data-act-key': actKey, tabindex: '0' },
          el('span', {
            class: `msg-avatar${canPatPeer ? ' pat-ready' : ''}`,
            'data-avatar-name': m.from || sender.realName || '',
            ...(canPatPeer ? {
              title: t('panel.a.dm.patTitle', { name: m.from || sender.realName }),
              ondblclick: e => { e.preventDefault(); triggerDmPat(peerId) },
            } : {}),
          }, avatar(sender.avatar, 28)),
          el('div', { class: 'msg-col' },
            meta,
            surface,
            participationActions(m),
            renderAttachList(m.id, [...(m.attachments || []).filter(a => !inlineImageIds(m.forward ? parseMessageLayers(m.forward.originalBody).humanBody : humanBody).has(a?.fileId) && !cardImageIds(m.forward ? m.forward.originalCard : m.card).has(a?.fileId)), ...(m.toSelf ? (m.outcomeAttachments || []) : [])], actKey),
            dmInPills,
            renderDecisionLink(m),
            actionNode))
        msgContextConfigs.set(dmInNode, () => ({
          emojis: canReactDm ? dmEmojis : [],
          mineEmojiSet,
          onEmoji: (em, on) => toggleDmReaction(m, em, on),
          items: [
            !m.toSelf && !fromApp ? { label: t('panel.a.reply.reply'), icon: 'reply', run: () => setComposerQuote(m.from, humanBody, it.domId, m.id) } : null,
            copyableText ? { label: t('panel.a.menu.copyText'), icon: 'copy', run: () => copyText(copyableText).then(ok => toast(t(ok ? 'panel.a.menu.copied' : 'panel.a.menu.copyFailed'), ok ? '' : 'warn')) } : null,
            fwdGateDmIn ? { label: t('panel.a.forward.action'), icon: 'reply', run: forwardEntryRun(fwdGateDmIn, { sourceType: 'dm', messageId: m.id }) } : null,
            canHandDm(m) ? agentMenuItem(actKey, () => triggerIncomingAi(ctxMenuPoint)) : null,
            canAckDm ? { label: t('panel.a.touch.ackButton'), icon: 'check', run: () => triggerDmAck(m) } : null,
            canPatPeer ? { label: t('panel.a.menu.pat'), icon: 'pat', run: () => triggerDmPat(peerId) } : null,
            canCloseSelfTask ? { label: t('panel.a.reply.noReport'), icon: 'settle', sepBefore: true, run: () => closeDmTask(m) } : null,
          ].filter(Boolean),
        }))
        return dmInNode
      }

      if (it.kind === 'peer-out') {
        const peer = contactFor(m.toId || `name:${m.to}`)
        const peerId = m.toId || (state.current?.startsWith('person:') ? state.current.slice(7) : '')
        const canPatPeer = Boolean(peerId && peerId !== 'self' && !peerId.startsWith('name:') && peerId !== state.me?.id && hasDmTouch)
        const pState = peerOutcomeState(m)
        const openForMe = isFocus && !pState.done
        const actKey = `peer:${m.id}`
        noteHandoff(actKey, { ok: true, handedTo: pState.handed && pState.agent ? pState.agent : '',
          alive: () => state.sent.some(x => x.id === m.id && x.outcome && x.outcome !== 'cancelled') })
        const statusParts = [t(m.outcome === 'done' ? 'panel.a.dm.status.reported' : 'panel.a.dm.status.notNow')]
        if (pState.handed && pState.agent) statusParts.push(t('panel.a.dm.status.handed', { agent: AGENT_SHORT[pState.agent] || pState.agent }))
        // Every ending not yet seen can be seen, not only the last thing in the conversation; one the agent already
        // passed on says so and asks for nothing.
        const toldByAgent = m.outcomeSeen === false && Boolean(m.outcomeTold)
        if (toldByAgent) statusParts.push(t('panel.a.dm.status.agentTold'))
        const canSeeHere = m.outcomeSeen === false && !openForMe

        const metaTools = el('span', { class: 'msg-meta-tools' },
          canSeeHere ? el('button', { type: 'button', class: 'meta-link', text: t('panel.a.dm.gotIt'), onclick: () => { savePeerOutcome(m, { done: true }); renderList(); renderDetail() } }) : null,
          !openForMe ? el('button', { type: 'button', class: 'meta-link', text: t('panel.a.dm.followUp'), onclick: () => { state.replyingKey = actKey; renderDetail() } }) : null,
          el('button', { type: 'button', class: 'meta-link', text: t('panel.a.dm.quote'), onclick: () => setComposerQuote(m.to, m.outcomeNote || t('panel.a.dm.status.done'), it.domId) }))

        const meta = el('div', { class: 'msg-meta' },
          openForMe ? el('span', { class: 'state-dot' }) : null,
          el('strong', { class: 'msg-author', text: peer.shown }),
          renderOutcomeAgentTag(m.outcomeAgent, false),
          el('span', { text: when(m.outcomeAt || m.sentAt) }),
          el('span', { class: `msg-status${m.outcome === 'done' ? ' ok' : ''}`, text: statusParts.join(' · ') }),
          metaTools)

        const peerBodyText = m.outcomeNote || t('panel.a.dm.peerDone', { name: m.to })
        const surface = el('div', { class: 'msg-surface' },
          renderQuoteBlock(t(m.kind === 'task' || m.task ? 'panel.a.dm.aboutMyTask' : 'panel.a.dm.aboutMyMessage'), plainSnippet(m.body, 240), `msg:${m.id}`),
          renderChatBody(peerBodyText, { messageId: m.id, attachments: m.outcomeAttachments }))

        const doPeerHandoff = async (agent, noteText) => {
          const hadAttach = trayCount(state.reportTrays.get(actKey)) > 0
          state.replyingKey = null
          if (state.reportAttachOpenKey === actKey) state.reportAttachOpenKey = null
          rememberAgent(agent)
          const prompt = buildDmPrompt(m, noteText, true)
          const copied = await copyText(prompt)
          savePeerOutcome(m, { done: true, handed: true, agent })
          const said = copied ? t('panel.a.agent.handedCopied', { agent: AGENT_SHORT[agent] || agent }) : t('panel.a.agent.wokeType', { agent: AGENT_SHORT[agent] || agent, prompt })
          toast(hadAttach ? `${said} · ${t('panel.a.agent.attachLeft')}` : said, hadAttach || !copied ? 'warn' : '')
          const link = AGENT_LINKS[agent]?.(prompt)
          if (link) setTimeout(() => { try { location.href = link } catch { /* no such app on this machine */ } }, 50)
          return copied ? t('panel.a.agent.pasteIt') : ''
        }

        const triggerPeerAi = point => askAgent({ key: actKey, point, handoff: agent => doPeerHandoff(agent, state.wbDrafts.get(actKey) || '') })

        const actionNode = renderActionStrip({
          key: actKey,
          needsMe: openForMe,
          peerName: m.to,
          doneLabel: t('panel.a.dm.gotIt'),
          canDecline: false,
          onQuickDone: () => {
            const curTray = state.reportTrays.get(actKey)
            if (trayCount(curTray) > 0) {
              return sendQuickDm(m.toId, m.to, state.wbDrafts.get(actKey) || '', {
                actKey,
                m,
                prevDone: Boolean(pState.done),
                quoteLine: `> ${t('panel.a.quote.line', { name: m.to, text: plainSnippet(m.outcomeNote || t('panel.a.dm.status.done'), 56) })}`,
              })
            }
            savePeerOutcome(m, { done: true })
            cancelReplyDraft(actKey)
            renderDetail()
          },
          onReplySubmit: text => {
            const curTray = state.reportTrays.get(actKey)
            if (!text && !trayCount(curTray)) {
              savePeerOutcome(m, { done: true })
              cancelReplyDraft(actKey)
              renderDetail()
              return
            }
            sendQuickDm(m.toId, m.to, text, {
              actKey,
              m,
              prevDone: Boolean(pState.done),
              quoteLine: `> ${t('panel.a.quote.line', { name: m.to, text: plainSnippet(m.outcomeNote || t('panel.a.dm.status.done'), 56) })}`,
            })
          },
          onHandoff: doPeerHandoff,
        })

        const peerOutNode = el('div', { class: 'timeline-item msg-item', 'data-dom-id': it.domId, 'data-act-key': actKey, tabindex: '0' },
          el('span', {
            class: `msg-avatar${canPatPeer ? ' pat-ready' : ''}`,
            'data-avatar-name': m.to || peer.realName || '',
            ...(canPatPeer ? {
              title: t('panel.a.dm.patTitle', { name: m.to || peer.realName }),
              ondblclick: e => { e.preventDefault(); triggerDmPat(peerId) },
            } : {}),
          }, avatar(peer.avatar, 28)),
          el('div', { class: 'msg-col' }, meta, surface, renderAttachList(m.id, m.outcomeAttachments || [], actKey), actionNode))
        msgContextConfigs.set(peerOutNode, () => ({
          items: [
            { label: t('panel.a.reply.reply'), icon: 'reply', run: () => setComposerQuote(m.to, m.outcomeNote || t('panel.a.dm.status.done'), it.domId) },
            peerBodyText.trim() ? { label: t('panel.a.menu.copyText'), icon: 'copy', run: () => copyText(peerBodyText.trim()).then(ok => toast(t(ok ? 'panel.a.menu.copied' : 'panel.a.menu.copyFailed'), ok ? '' : 'warn')) } : null,
            agentMenuItem(actKey, () => triggerPeerAi(ctxMenuPoint)),
            canPatPeer ? { label: t('panel.a.menu.pat'), icon: 'pat', run: () => triggerDmPat(peerId) } : null,
          ].filter(Boolean),
        }))
        return peerOutNode
      }

      if (it.kind === 'my-out') {
        const meta = el('div', { class: 'msg-meta' },
          el('span', { text: when(m.outcomeAt || m.sentAt) }),
          el('span', { class: 'msg-status ok', text: t('panel.a.dm.status.repliedClosed') }))
        const surface = el('div', { class: 'msg-surface' },
          renderQuoteBlock(t('panel.a.dm.replyTo', { name: m.from }), plainSnippet(m.body, 240), `msg:${m.id}`),
          m.outcomeNote ? el('div', { class: 'msg-body' }, ...renderRichBodyNodes(m.outcomeNote)) : null)
        const myOutText = String(m.outcomeNote || '').trim()
        const myOutNode = el('div', { class: 'timeline-item msg-item mine', 'data-dom-id': it.domId, tabindex: '0' },
          el('div', { class: 'msg-col' }, meta, surface, renderAttachList(m.id, m.outcomeAttachments || [], `myout:${m.id}`)))
        if (myOutText) {
          msgContextConfigs.set(myOutNode, () => ({
            items: [
              { label: t('panel.a.menu.copyText'), icon: 'copy', run: () => copyText(myOutText).then(ok => toast(t(ok ? 'panel.a.menu.copied' : 'panel.a.menu.copyFailed'), ok ? '' : 'warn')) },
            ],
          }))
        }
        return myOutNode
      }

      const { quoteWho, quoteText, humanBody, aiContext } = parseMessageLayers(m.body)
      const isTask = m.kind === 'task' || Boolean(m.task)
      const isClosedOutTask = m.outcome === 'cancelled' || m.state === 'cancelled'
      const canCloseOutTask = Boolean(m.canClose && !isDmTaskSettled(m) && !m.localState)
      const closeOutBusy = state.submittingKeys.has(`dm-close:${m.id}`)
      const dmReadBy = (m.receipt && Array.isArray(m.receipt.people) && m.receipt.people.length > 0)
        ? m.receipt.people[0]?.by
        : undefined
      // What was written to an app is handed to its program: nobody reads it, so it says where it went.
      const readFallbackLabel = t(m.toApp ? 'panel.a.dm.status.toApp' : dmReadBy !== undefined
        ? (dmReadBy === 'human' ? 'panel.a.mission.state.read' : dmReadBy === 'agent' ? 'panel.a.touch.agentRead' : 'panel.a.mission.state.unread')
        : (m.read ? 'panel.a.mission.state.read' : 'panel.a.mission.state.unread'))
      const stLabel = m.localState === 'sending' ? t('panel.a.dm.status.sending')
        : m.localState === 'failed' ? t('panel.a.dm.status.sendFailed')
        : isClosedOutTask ? t('panel.a.mission.state.settled')
        : m.outcome === 'done' ? t('panel.a.dm.status.peerDone', { name: m.to })
        : m.outcome === 'declined' ? t('panel.a.dm.status.peerNotNow', { name: m.to })
        : m.state === 'replied' ? t('panel.a.dm.status.peerReplied', { name: m.to })
        : m.working ? t('panel.a.dm.status.peerWorking', { name: m.to })
        : readFallbackLabel

      const outActKey = `out:${m.id}`
      const canReactOut = Boolean(!m.toSelf && !m.localState && Array.isArray(m.reactions))
      const outMineEmojiSet = new Set((Array.isArray(m.reactions) ? m.reactions : []).filter(r => r?.mine).map(r => r.emoji))
      const unreadRecall = !m.outcome && !isClosedOutTask && (!m.read || (m.readBy === 'agent' && !m.seenAt && !m.working && !m.handed && !m.reply && Date.now() - Date.parse(m.sentAt) <= 120_000))
      const runDmDeleteOrRecall = guard(async () => {
        if (!confirm(t(unreadRecall ? 'panel.a.dm.confirmRecall' : 'panel.a.dm.confirmDeleteOut'))) return
        const r = await api(`messages/${m.id}/delete`, { method: 'POST', body: { mode: unreadRecall ? 'recall' : 'delete' } })
        rememberPrunedDmId(m.id)
        state.sent = state.sent.filter(x => x.id !== m.id)
        renderList(); renderDetail(); toast(t(r.recalled ? 'panel.a.dm.recalled' : 'panel.a.dm.deleted'))
      })
      const fwdGateDmOut = dmForwardGate(m)
      const metaTools = m.localState ? null : el('span', { class: 'msg-meta-tools' },
        canReactOut ? renderEmojiMetaTool({ actKey: outActKey, emojis: dmEmojis, mineEmojiSet: outMineEmojiSet, onToggle: (em, on) => toggleDmReaction(m, em, on) }) : null,
        el('button', { type: 'button', class: 'meta-link', text: t('panel.a.dm.quote'), onclick: () => setComposerQuote(t('panel.a.contact.me'), humanBody, it.domId) }),
        fwdGateDmOut ? el('button', { type: 'button', class: `meta-link${fwdGateDmOut.reason ? ' is-unavailable' : ''}`, text: t('panel.a.forward.action'), title: fwdGateDmOut.reason || '', onclick: forwardEntryRun(fwdGateDmOut, { sourceType: 'dm', messageId: m.id }) }) : null,
        el('button', {
          type: 'button',
          class: 'meta-link danger',
          text: t(unreadRecall ? 'panel.a.dm.recall' : 'common.action.delete'),
          onclick: runDmDeleteOrRecall,
        }))

      const meta = el('div', { class: 'msg-meta' },
        participationTag(m),
        el('span', { text: when(m.sentAt) }),
        el('span', { class: `msg-status${m.outcome === 'done' || m.state === 'replied' ? ' ok' : isClosedOutTask ? ' cancelled' : ''}`, text: [dmSentBy(m), isTask ? t('panel.a.list.task') : '', stLabel].filter(Boolean).join(' · ') }),
        metaTools)

      const hasOutSurface = Boolean(m.forward || quoteWho || humanBody)
      // What one sent: its AI buttons are the other person's to press, so here they only show.
      const surface = m.forward ? el('div', { class: 'msg-surface has-forward' },
          quoteWho ? renderQuoteBlock(quoteWho, quoteText) : null,
          renderForwardSurface(m, { actKey: outActKey }))
        : m.card ? el('div', { class: 'msg-surface has-card' }, renderCard(m.card, { messageId: m.id, attachments: m.attachments }))
        : hasOutSurface ? el('div', { class: 'msg-surface' },
        quoteWho ? renderQuoteBlock(quoteWho, quoteText) : null,
        humanBody ? renderChatBody(humanBody, { messageId: m.id, attachments: m.attachments }) : null) : null
      const progressNote = m.working && m.workingNote && !m.outcome && !isClosedOutTask && !m.localState ? String(m.workingNote).trim() : ''
      const progressLong = [...progressNote].length > 60 || progressNote.includes('\n')
      const progressOpen = state.openProgress.has(m.id)
      const progress = progressNote
        ? el('div', { class: 'msg-progress' },
            el('span', { class: 'msg-progress-tag', text: t('panel.a.dm.status.working') }),
            el('span', { class: `msg-progress-text${progressLong && !progressOpen ? ' is-clamped' : ''}`, text: progressNote }),
            progressLong ? el('button', { type: 'button', class: 'meta-link', text: t(progressOpen ? 'panel.a.file.collapse' : 'panel.a.dm.expand'), onclick: () => { if (progressOpen) state.openProgress.delete(m.id); else state.openProgress.add(m.id); renderDetail() } }) : null) : null

      const dmOutPills = !m.toSelf ? renderMessagePillsBlock(m, outActKey, {
        canReact: canReactOut,
        emojis: dmEmojis,
        onReact: (em, on) => toggleDmReaction(m, em, on),
      }) : null

      const outCloseAction = canCloseOutTask
        ? el('div', { class: 'action-whisper mine' },
            el('button', {
              type: 'button',
              class: 'act-link',
              disabled: closeOutBusy,
              onclick: () => closeDmTask(m),
            }, icon('settle', 13), el('span', { text: t(closeOutBusy ? 'panel.a.reply.closing' : 'panel.a.reply.noReport') })))
        : null

      const canStrongPokeDm = Boolean(!m.toSelf && !m.toApp && !m.localState && !m.pat && !m.outcome && !isClosedOutTask && m.state !== 'replied' && m.toId && m.toId !== state.me?.id)
      const dmStrongPokeBlock = canStrongPokeDm ? renderStrongPokeDmBlock(m) : renderStrongPokeReceiptOnly('dm', m.id)

      const copyableOut = String(humanBody || '').trim()
      const dmOutNode = el('div', { class: `timeline-item msg-item mine${isClosedOutTask ? ' task-settled' : ''}`, 'data-dom-id': it.domId, tabindex: '0' },
        el('div', { class: 'msg-col' },
          meta,
          surface,
          participationActions(m),
          progress,
          m.forward ? null : renderAiAppendixBlock(aiContext, outActKey),
          renderAttachList(m.id, (m.attachments || []).filter(a => !inlineImageIds(m.forward ? parseMessageLayers(m.forward.originalBody).humanBody : humanBody).has(a?.fileId) && !cardImageIds(m.forward ? m.forward.originalCard : m.card).has(a?.fileId)), outActKey),
          dmOutPills,
          renderDecisionLink(m),
          outCloseAction,
          dmStrongPokeBlock))
      if (!m.localState) {
        msgContextConfigs.set(dmOutNode, () => ({
          emojis: canReactOut ? dmEmojis : [],
          mineEmojiSet: outMineEmojiSet,
          onEmoji: (em, on) => toggleDmReaction(m, em, on),
          items: [
            !m.toSelf ? { label: t('panel.a.reply.reply'), icon: 'reply', run: () => setComposerQuote(t('panel.a.contact.me'), humanBody, it.domId) } : null,
            copyableOut ? { label: t('panel.a.menu.copyText'), icon: 'copy', run: () => copyText(copyableOut).then(ok => toast(t(ok ? 'panel.a.menu.copied' : 'panel.a.menu.copyFailed'), ok ? '' : 'warn')) } : null,
            canCloseOutTask ? { label: t('panel.a.reply.noReport'), icon: 'settle', sepBefore: true, run: () => closeDmTask(m) } : null,
            unreadRecall ? { label: t('panel.a.dm.recall'), icon: 'undo', danger: true, sepBefore: true, run: runDmDeleteOrRecall } : null,
            canStrongPokeDm ? { label: t('panel.c.poke.dm'), icon: 'pat', run: () => triggerStrongPoke({ sourceType: 'dm', messageId: m.id, targetName: m.to }) } : null,
            fwdGateDmOut ? { label: t('panel.a.forward.action'), icon: 'reply', run: forwardEntryRun(fwdGateDmOut, { sourceType: 'dm', messageId: m.id }) } : null,
          ].filter(Boolean),
        }))
      }
      return dmOutNode
    })
  }
