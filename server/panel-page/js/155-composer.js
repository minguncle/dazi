
  function syncComposerExtras() {
    const activeTarget = state.composerTarget || state.current
    const draft = getComposerDraft(activeTarget)
    const tray = draft?.tray
    const input = $('conversation-input'), sendBtn = $('composer-send-btn'), sendMenuWrap = $('composer-send-menu-wrap'), ctxHost = $('composer-ctx-host'), tagsHost = $('composer-tags'), taskChip = $('composer-task-chip')
    if (!draft || !tray || !input) return
    const isSelf = activeTarget === 'person:self'
    const isGroup = activeTarget?.startsWith('group:')
    const attached = trayCount(tray)
    const busy = Boolean(draft.sending)
    input.readOnly = busy

    if (tagsHost) {
      tagsHost.replaceChildren(...[
        ...tray.files.map(f => renderTrayFileTag(f, {
          busy,
          onRemove: () => {
            f.xhr?.abort()
            if (f.previewUrl && !f.cachedGlobally) { try { URL.revokeObjectURL(f.previewUrl) } catch { /* ignore */ } }
            tray.files = tray.files.filter(x => x !== f)
            syncComposerExtras()
          },
        })),
        ...tray.entries.map(e => el('span', { class: 'composer-file-tag' },
          el('span', { text: e.title }),
          el('button', { type: 'button', disabled: busy, onclick: () => { tray.entries = tray.entries.filter(x => x !== e); syncComposerExtras() } }, icon('x', 11)))),
        isGroup && attached > 0 ? el('span', { class: 'share-read-tip', text: t('panel.a.attach.sharedRead') }) : null,
      ].filter(Boolean))
    }

    const chips = []
    if (draft.quote) {
      chips.push(el('span', { class: 'meta-pill' },
        el('span', { class: 'pill-prefix', text: t('panel.a.composer.quotePrefix') }),
        el('span', { text: t('panel.a.quote.line', { name: draft.quote.author, text: plainSnippet(draft.quote.snippet, 22) }) }),
        el('button', { type: 'button', class: 'pill-x', disabled: busy, 'aria-label': t('panel.a.composer.removeQuote'), onclick: () => { draft.quote = null; syncComposerExtras() } }, icon('x', 11))))
    }
    if (isGroup) {
      const gid = activeTarget.slice(6)
      const detail = state.groupDetails.get(gid)
      const g = detail?.group || state.groups.find(x => x.id === gid)
      const memList = detail?.members || []
      const hasMeInLoaded = memList.some(x => x.id === state.me?.id)
      const otherCount = detail?.allMembersLoaded
        ? memList.filter(x => x.id !== state.me?.id).length
        : Math.max(0, (g?.memberCount || memList.length) - (hasMeInLoaded || g?.memberCount ? 1 : 0))

      const assignList = draft.kind === 'task' ? (draft.assignees || []) : []
      const mentionList = draft.mentions || []
      const mentionAgentList = draft.mentionAgents || []

      if (assignList.length) {
        if (chips.length) chips.push(el('span', { class: 'composer-ctx-sep', 'aria-hidden': 'true' }))
        const assignGroup = el('span', { class: 'composer-ctx-group', 'data-role': 'assign-tags' },
          ...assignList.map(m => el('span', { class: 'meta-pill assign' },
            el('span', { class: 'pill-prefix', text: t('panel.a.composer.assignPrefix') }),
            el('span', { text: m.name }),
            el('button', {
              type: 'button',
              class: 'pill-x',
              disabled: busy,
              'aria-label': t('panel.a.composer.removeAssignee', { name: m.name }),
              onclick: () => { draft.assignees = (draft.assignees || []).filter(x => x.id !== m.id); syncComposerExtras() },
            }, icon('x', 11)))))
        chips.push(assignGroup)
      }

      if (mentionList.length) {
        if (chips.length) chips.push(el('span', { class: 'composer-ctx-sep', 'aria-hidden': 'true' }))
        const mentionGroup = el('span', { class: 'composer-ctx-group', 'data-role': 'mention-tags' },
          ...mentionList.map(m => {
            const labelText = m.id === 'all' ? t('panel.a.composer.mentionAll', { count: otherCount }) : m.name
            return el('span', { class: 'meta-pill mention' },
              el('span', { class: 'pill-prefix', text: t('panel.a.composer.mentionPrefix') }),
              el('span', { text: labelText }),
              el('button', {
                type: 'button',
                class: 'pill-x',
                disabled: busy,
                'aria-label': t('panel.a.composer.removeMention', { name: m.id === 'all' ? t('panel.a.mention.all') : m.name }),
                onclick: () => { draft.mentions = draft.mentions.filter(x => x.id !== m.id); syncComposerExtras() },
              }, icon('x', 11)))
          }))
        chips.push(mentionGroup)
      }

      if (mentionAgentList.length) {
        if (chips.length) chips.push(el('span', { class: 'composer-ctx-sep', 'aria-hidden': 'true' }))
        const mentionAgentGroup = el('span', { class: 'composer-ctx-group', 'data-role': 'mention-agent-tags' },
          ...mentionAgentList.map(m => {
            const labelText = m.id === state.me?.id && m.agent === 'duty' ? t('panel.a.mention.myDuty') : t('panel.a.mention.agentLabel', { name: m.name, agent: AGENT_SHORT[m.agent] || m.agent })
            return el('span', { class: 'meta-pill mention' },
              el('span', { class: 'pill-prefix', text: t('panel.a.composer.mentionPrefix') }),
              el('span', { text: labelText }),
              el('button', {
                type: 'button',
                class: 'pill-x',
                disabled: busy,
                'aria-label': t('panel.a.composer.removeMention', { name: labelText }),
                onclick: () => { draft.mentionAgents = (draft.mentionAgents || []).filter(x => x.id !== m.id || x.agent !== m.agent); syncComposerExtras() },
              }, icon('x', 11)))
          }))
        chips.push(mentionAgentGroup)
      }

      const mentionAppList = draft.kind === 'task' ? [] : (draft.mentionApps || [])
      if (mentionAppList.length) {
        if (chips.length) chips.push(el('span', { class: 'composer-ctx-sep', 'aria-hidden': 'true' }))
        chips.push(el('span', { class: 'composer-ctx-group', 'data-role': 'mention-app-tags' },
          ...mentionAppList.map(app => el('span', { class: 'meta-pill mention' },
            el('span', { class: 'pill-prefix', text: t('panel.c.apps.sendTo') }),
            el('span', { text: app.name }),
            el('span', { class: 'sender-tag', text: t('panel.c.apps.appTag') }),
            el('button', {
              type: 'button',
              class: 'pill-x',
              disabled: busy,
              'aria-label': t('panel.c.apps.removeApp', { name: app.name }),
              onclick: () => { draft.mentionApps = (draft.mentionApps || []).filter(x => x.id !== app.id); syncComposerExtras() },
            }, icon('x', 11))))))
      }
    }
    if (ctxHost) {
      ctxHost.hidden = !chips.length
      ctxHost.replaceChildren(...chips)
    }

    if (taskChip) {
      const blockedBySystemQuote = Boolean(isGroup && draft.quote?.system)
      if (blockedBySystemQuote && draft.kind === 'task') draft.kind = 'message'
      taskChip.disabled = busy || blockedBySystemQuote
      taskChip.title = blockedBySystemQuote
        ? t('panel.a.composer.taskBlocked')
        : t('panel.a.composer.taskTitle')
      taskChip.setAttribute('aria-pressed', String(draft.kind === 'task'))
    }

    if (isSelf) {
      const target = state.selfAgent || preferredAgent()
      input.placeholder = t('panel.a.composer.selfPlaceholder', { agent: AGENT_SHORT[target] || target })
      for (const p of document.querySelectorAll('#self-agent-pills button')) {
        p.setAttribute('aria-pressed', String(p.dataset.agent === target))
      }
    } else if (isGroup) {
      const g = state.groups.find(x => `group:${x.id}` === activeTarget)
      input.placeholder = t(draft.kind === 'task' ? 'panel.a.composer.groupTaskPlaceholder' : 'panel.a.composer.groupPlaceholder', { group: g?.name || t('panel.a.composer.group') })
    } else if (activeTarget?.startsWith('person:')) {
      const c = contactFor(activeTarget.slice(7))
      input.placeholder = t(draft.kind === 'task' ? 'panel.a.composer.taskPlaceholder' : 'panel.a.composer.placeholder', { name: c.realName })
    }
    const hasContent = Boolean(input.value.trim() || attached > 0)
    if (sendBtn) sendBtn.disabled = busy || !hasContent || trayBusy(tray)

    if (sendMenuWrap) {
      const sendSlot = sendMenuWrap.parentElement
      const gid = isGroup ? activeTarget.slice(6) : ''
      const detail = gid ? state.groupDetails.get(gid) : null
      const rawOpts = (isGroup && Array.isArray(detail?.sendOptions)) ? detail.sendOptions : []
      const validOpts = [...new Set(rawOpts.filter(k => Object.prototype.hasOwnProperty.call(SEND_OPTION_DEFS, k)))]
      if (!validOpts.length) {
        sendMenuWrap.hidden = true
        sendMenuWrap.dataset.optsKey = ''
        sendMenuWrap.replaceChildren()
        sendSlot?.classList.remove('menu-open')
      } else {
        const optsKey = validOpts.join(',')
        sendMenuWrap.hidden = false
        if (sendMenuWrap.dataset.optsKey !== optsKey) {
          sendMenuWrap.dataset.optsKey = optsKey
          const menuNode = el('div', { class: 'composer-send-menu', role: 'menu', 'aria-label': t('panel.a.composer.sendOptions') },
            ...validOpts.map(optId => {
              const def = SEND_OPTION_DEFS[optId]
              return el('button', {
                type: 'button',
                class: 'send-opt-btn',
                role: 'menuitem',
                'data-send-opt': optId,
                onclick: e => {
                  e.stopPropagation()
                  draft.submitOpt?.(optId)
                },
              },
                el('span', { class: 'opt-main' },
                  el('span', { class: 'opt-dot', 'aria-hidden': 'true' }),
                  el('span', { text: t(def.labelKey) })),
                el('span', { class: 'opt-hint', hidden: true }))
            }))
          sendMenuWrap.replaceChildren(menuNode)
        }
        const viewerIds = new Set((detail?.members || []).filter(m => m.role === 'viewer').map(m => m.id))
        const hasMentions = (draft.mentions || []).some(m => m.id === 'all' || (m.id && m.id !== state.me?.id))
        const hasAssignees = draft.kind === 'task' && (draft.assignees || []).some(m => m.id && m.id !== 'all' && m.id !== state.me?.id && !viewerIds.has(m.id))
        const hasPeople = hasMentions || hasAssignees
        for (const btn of sendMenuWrap.querySelectorAll('.send-opt-btn')) {
          const optId = btn.dataset.sendOpt
          const def = SEND_OPTION_DEFS[optId]
          const hintEl = btn.querySelector('.opt-hint')
          if (def?.needsPeople && !hasPeople) {
            btn.disabled = true
            btn.title = t('panel.a.composer.needPeople')
            if (hintEl) { hintEl.textContent = t('panel.a.composer.needPeople'); hintEl.hidden = false }
          } else if (busy || !hasContent || trayBusy(tray)) {
            btn.disabled = true
            btn.title = t(busy ? 'panel.a.composer.sending' : 'panel.a.composer.needContent')
            if (hintEl) { hintEl.textContent = ''; hintEl.hidden = true }
          } else {
            btn.disabled = false
            btn.removeAttribute('title')
            if (hintEl) { hintEl.textContent = ''; hintEl.hidden = true }
          }
        }
      }
    }
  }

  function renderComposer({ isGroup, group, contact, target }) {
    const convTarget = target || state.current
    const draft = getComposerDraft(convTarget)
    const isSelf = !isGroup && contact?.id === 'self'
    if (isSelf && !state.selfAgent) state.selfAgent = preferredAgent()
    const input = el('textarea', {
      id: 'conversation-input',
      rows: '1',
      maxlength: '4000',
      ...(isGroup ? {
        'aria-autocomplete': 'list',
        'aria-controls': 'mention-listbox',
        'aria-expanded': 'false',
      } : {}),
    })
    input.value = draft.text || ''
    if (draft.text) {
      const lines = draft.text.split('\n').reduce((s, l) => s + Math.max(1, Math.ceil((l.length || 1) / 48)), 0)
      input.rows = String(Math.min(6, Math.max(1, lines)))
    }
    const popHost = el('div', { id: 'composer-pop-host', class: 'composer-popover' })
    const ctxHost = el('div', { id: 'composer-ctx-host', class: 'composer-ctx-row', hidden: true })
    const tagsHost = el('div', { id: 'composer-tags', class: 'composer-attachments' })
    let mentionOptions = []
    let lastMentionPtrX = -1, lastMentionPtrY = -1

    const findAtTrigger = (value, caret) => {
      const before = String(value || '').slice(0, caret ?? value.length)
      const m = new RegExp(`@(${MENTION_RUN}{0,18})$`).exec(before)
      let start = m ? m.index : -1, query = m ? m[1] : ''
      // Still typing a name with a space in it (Mia C…): the words since the last @ are the start of a member's name.
      if (!m && group) {
        const at = before.lastIndexOf('@'), typed = at === -1 ? '' : before.slice(at + 1).toLowerCase()
        const members = state.groupDetails.get(group.id)?.members || []
        if (at !== -1 && /\s/.test(typed) && !/\n/.test(typed) && members.some(p => String(p.name || '').toLowerCase().startsWith(typed))) { start = at; query = before.slice(at + 1) }
      }
      if (start === -1) return null
      if (start > 0 && /[a-zA-Z0-9._-]/.test(before[start - 1])) return null
      return { start, end: before.length, query }
    }

    const syncMentionHighlight = ({ scroll = false } = {}) => {
      mentionOptions.forEach((btn, idx) => {
        const active = idx === state.mentionIndex
        btn.setAttribute('aria-selected', String(active))
        if (active && scroll) btn.scrollIntoView({ block: 'nearest' })
      })
      const activeId = (state.composerMentionOpen && mentionOptions[state.mentionIndex]?.id) || ''
      if (isGroup) {
        input.setAttribute('aria-expanded', String(Boolean(state.composerMentionOpen)))
        if (activeId) input.setAttribute('aria-activedescendant', activeId)
        else input.removeAttribute('aria-activedescendant')
      }
      const filterEl = popHost.querySelector('input.mention-filter')
      if (filterEl) {
        if (activeId) filterEl.setAttribute('aria-activedescendant', activeId)
        else filterEl.removeAttribute('aria-activedescendant')
      }
    }

    const closePops = () => {
      state.composerPicker = false; state.composerMentionOpen = false; state.mentionFilter = ''; state.mentionIndex = 0
      draft.atTrigger = null
      mentionOptions = []
      popHost.replaceChildren()
      if (isGroup) {
        input.setAttribute('aria-expanded', 'false')
        input.removeAttribute('aria-activedescendant')
      }
      sendSlot?.classList.remove('menu-open')
    }

    const handleMentionKeydown = e => {
      if (!state.composerMentionOpen) return false
      if (e.isComposing || e.keyCode === 229) return true
      if (e.key === 'ArrowDown') {
        e.preventDefault(); e.stopPropagation()
        if (mentionOptions.length) {
          state.mentionIndex = (state.mentionIndex + 1) % mentionOptions.length
          syncMentionHighlight({ scroll: true })
        }
        return true
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault(); e.stopPropagation()
        if (mentionOptions.length) {
          state.mentionIndex = (state.mentionIndex - 1 + mentionOptions.length) % mentionOptions.length
          syncMentionHighlight({ scroll: true })
        }
        return true
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault(); e.stopPropagation()
        if (mentionOptions.length) mentionOptions[state.mentionIndex]?.click()
        else closePops()
        return true
      }
      if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation()
        closePops()
        input.focus()
        return true
      }
      return false
    }

    const insertMentionToken = (tokenText, { dedupeToken = false } = {}) => {
      const liveTrig = draft.atTrigger || findAtTrigger(input.value, input.selectionStart ?? input.value.length)
      let nextValue = input.value
      let nextCaret = input.selectionStart ?? input.value.length
      if (liveTrig) {
        const left = input.value.slice(0, liveTrig.start)
        const right = input.value.slice(liveTrig.end)
        if (dedupeToken && (left.includes(tokenText) || right.includes(tokenText))) {
          nextValue = left + right
          nextCaret = left.length
        } else {
          const inserted = `${tokenText}${right.startsWith(' ') ? '' : ' '}`
          nextValue = left + inserted + right
          nextCaret = left.length + inserted.length
        }
      } else if (!(dedupeToken && input.value.includes(tokenText))) {
        const pos = input.selectionStart ?? input.value.length
        const left = input.value.slice(0, pos)
        const right = input.value.slice(pos)
        const prefix = left && !/[\s\n]$/.test(left) ? ' ' : ''
        const suffix = right.startsWith(' ') ? '' : ' '
        const inserted = `${prefix}${tokenText}${suffix}`
        nextValue = left + inserted + right
        nextCaret = left.length + inserted.length
      }
      input.value = nextValue
      draft.text = nextValue
      const lines = nextValue ? nextValue.split('\n').reduce((s, l) => s + Math.max(1, Math.ceil((l.length || 1) / 48)), 0) : 1
      input.rows = String(Math.min(6, Math.max(1, lines)))
      closePops()
      syncComposerExtras()
      input.focus()
      try { input.setSelectionRange(nextCaret, nextCaret) } catch { /* ignore */ }
    }

    const drawMentionPopover = ({ resetIndex = false } = {}) => {
      if (!isGroup || !group || !state.composerMentionOpen) return
      const detail = state.groupDetails.get(group.id)
      const otherMembers = (detail?.members || []).filter(m => m.id !== state.me?.id)
      const isTaskMode = draft.kind === 'task'
      const candidates = isTaskMode ? otherMembers.filter(m => m.role !== 'viewer') : otherMembers
      const q = (state.mentionFilter || '').trim().toLowerCase()
      const shownCandidates = q ? candidates.filter(m => m.name.toLowerCase().includes(q)) : candidates

      let filterInput = null
      if (!draft.atTrigger && (candidates.length > 8 || state.mentionFilter)) {
        filterInput = el('input', {
          type: 'search',
          class: 'sidebar-search mention-filter',
          placeholder: t('panel.a.mention.search'),
          value: state.mentionFilter || '',
          'aria-controls': 'mention-listbox',
        })
        filterInput.addEventListener('input', () => {
          state.mentionFilter = filterInput.value
          state.mentionIndex = 0
          drawMentionPopover({ resetIndex: true })
          requestAnimationFrame(() => {
            const boxIn = popHost.querySelector('input.mention-filter')
            if (boxIn) { boxIn.focus(); boxIn.setSelectionRange(boxIn.value.length, boxIn.value.length) }
          })
        })
        filterInput.addEventListener('keydown', e => {
          if (e.isComposing || e.keyCode === 229) return
          handleMentionKeydown(e)
        })
      }

      mentionOptions = []
      const items = []
      if (filterInput) items.push(filterInput)
      if (detail?.loadingMembers) {
        items.push(el('div', { class: 'chat-head-meta', text: t('panel.a.mission.loadingMembers') }))
      }

      const addMentionOption = (onPick, ...kids) => {
        const idx = mentionOptions.length
        const btn = el('button', {
          type: 'button',
          id: `mention-opt-${idx}`,
          role: 'option',
          'aria-selected': 'false',
          onmousedown: e => e.preventDefault(),
          onmousemove: ev => {
            if (ev.clientX === lastMentionPtrX && ev.clientY === lastMentionPtrY) return
            lastMentionPtrX = ev.clientX; lastMentionPtrY = ev.clientY
            if (state.mentionIndex !== idx) {
              state.mentionIndex = idx
              syncMentionHighlight({ scroll: false })
            }
          },
          onclick: onPick,
        }, ...kids)
        mentionOptions.push(btn)
        items.push(btn)
      }

      if ((!q || '所有人'.includes(q) || 'all'.includes(q) || t('panel.a.mention.allToken').toLowerCase().includes(q)) && !isTaskMode && otherMembers.length > 0) {
        const allNum = detail?.allMembersLoaded
          ? otherMembers.length
          : Math.max(otherMembers.length, (group.memberCount || 1) - 1)
        addMentionOption(() => {
          if (!draft.mentions.some(x => x.id === 'all')) draft.mentions.push({ id: 'all', name: t('panel.a.mention.all') })
          insertMentionToken(`@${t('panel.a.mention.allToken')}`, { dedupeToken: true })
        }, el('strong', { text: `@${t('panel.a.mention.allToken')}` }), el('span', { class: 'who', text: t('panel.a.mention.allWho', { count: allNum }) }))
      } else if (!q && isTaskMode && candidates.length >= 2) {
        addMentionOption(() => {
          if (!Array.isArray(draft.assignees)) draft.assignees = []
          for (const m of candidates) {
            if (!draft.assignees.some(x => x.id === m.id)) draft.assignees.push({ id: m.id, name: m.name })
          }
          if (draft.atTrigger) {
            const { start, end } = draft.atTrigger
            input.value = input.value.slice(0, start) + input.value.slice(end)
            draft.text = input.value
          }
          closePops(); syncComposerExtras(); input.focus()
        }, el('strong', { text: t('panel.a.mention.selectAll', { count: candidates.length }) }), el('span', { class: 'who', text: t('panel.a.mention.selectAllHint') }))
      }

      const ownDutyLabel = t('panel.a.mention.myDuty')
      if (!isTaskMode && dutyState() === 'on' && (!q || ownDutyLabel.toLowerCase().includes(q) || 'duty'.includes(q))) {
        addMentionOption(() => {
          if (!draft.mentionAgents.some(m => m.id === state.me.id && m.agent === 'duty')) {
            draft.mentionAgents.push({ id: state.me.id, name: state.me.name, agent: 'duty' })
          }
          insertMentionToken('@' + ownDutyLabel, { dedupeToken: true })
        }, el('strong', { text: '@' + ownDutyLabel }))
      }

      const goalState = state.groupGoals.get(group.id)
      if (!isTaskMode && goalState?.goal?.state === 'running') {
        const seatMap = new Map()
        for (const seat of (goalState.seats || [])) {
          if (seat.state === 'left' || seat.state === 'invited' || !seat.agent) continue
          seatMap.set(`${seat.userId}:${seat.agent}`, seat)
        }
        const lead = goalState.goal.lead
        if (lead?.userId && lead.agent && !seatMap.has(`${lead.userId}:${lead.agent}`)) seatMap.set(`${lead.userId}:${lead.agent}`, { userId: lead.userId, name: lead.name, agent: lead.agent, state: lead.online === false ? 'offline' : 'standby' })
        const agentSeats = [...seatMap.values()].filter(seat => {
          const short = AGENT_SHORT[seat.agent] || seat.agent
          return !q || `${seat.name || ''}${seat.agent}${short}`.toLowerCase().includes(q)
        })
        for (const seat of agentSeats) {
          const short = AGENT_SHORT[seat.agent] || seat.agent
          const label = t('panel.a.mention.agentLabel', { name: seat.name || seat.userId, agent: short })
          addMentionOption(() => {
            if (!Array.isArray(draft.mentionAgents)) draft.mentionAgents = []
            if (!draft.mentionAgents.some(item => item.id === seat.userId && item.agent === seat.agent)) {
              draft.mentionAgents.push({ id: seat.userId, name: seat.name || seat.userId, agent: seat.agent })
            }
            insertMentionToken(`@${label}`)
          }, el('strong', { text: `@${label}` }), el('span', { class: 'who', text: [t(seat.state === 'offline' ? 'panel.a.mention.offline' : 'panel.a.mention.online'), seat.level || ''].filter(Boolean).join(' · ') }))
        }
      }

      // Apps in this group that can hear (they have a callback address): named with @, the message goes to them; only
      // then. Shown before the people, marked 应用 the way their messages are. Not for a job: an app is not handed work here.
      if (!isTaskMode) {
        const machines = machinesOf(group.id)
        if (!machines) loadGroupMachines(group.id).then(() => { if (state.composerMentionOpen && popHost.isConnected) drawMentionPopover() })
        for (const app of (machines?.apps || []).filter(app => app.listens && (!q || app.name.toLowerCase().includes(q)))) {
          addMentionOption(() => {
            if (!Array.isArray(draft.mentionApps)) draft.mentionApps = []
            if (!draft.mentionApps.some(x => x.id === app.id)) draft.mentionApps.push({ id: app.id, name: app.name })
            insertMentionToken(`@${app.name}`)
          }, el('strong', { text: `@${app.name}` }), el('span', { class: 'sender-tag', text: t('panel.c.apps.appTag') }), el('span', { class: 'who', text: t('panel.c.apps.sharedWithApp') }))
        }
      }

      for (const m of shownCandidates) {
        const info = groupMemberInfo(group.id, m.id, m.name)
        addMentionOption(() => {
          if (isTaskMode) {
            if (!Array.isArray(draft.assignees)) draft.assignees = []
            if (!draft.assignees.some(x => x.id === m.id)) draft.assignees.push({ id: m.id, name: m.name })
          } else {
            if (!draft.mentions.some(x => x.id === m.id)) draft.mentions.push({ id: m.id, name: m.name })
          }
          insertMentionToken(`@${m.name}`)
        }, el('strong', { text: `@${m.name}` }), el('span', { class: 'who', text: [info.agentTag, m.role === 'viewer' ? t('panel.a.mention.viewer') : ''].filter(Boolean).join(' · ') }))
      }

      if (!mentionOptions.length && !detail?.loadingMembers) {
        items.push(el('div', { class: 'chat-head-meta', text: t(q ? 'panel.a.mention.noMatch' : (isTaskMode ? 'panel.a.mention.noAssignable' : 'panel.a.mention.noOthers')) }))
      }
      if (resetIndex || state.mentionIndex < 0 || state.mentionIndex >= mentionOptions.length) {
        state.mentionIndex = 0
      }
      popHost.replaceChildren(el('div', {
        id: 'mention-listbox',
        class: 'mention-popover',
        role: 'listbox',
        'aria-label': t(isTaskMode ? 'panel.a.mention.pickAssignee' : 'panel.a.mention.pickMention'),
        onclick: e => e.stopPropagation(),
      }, ...items))
      syncMentionHighlight({ scroll: false })
    }

    const openMentionPicker = ({ fromInput = false, trig = null } = {}) => {
      if (!isGroup || !group || draft.sending) return
      if (!fromInput && state.composerMentionOpen) { closePops(); input.focus(); return }
      closeContextMenu()
      draft.atTrigger = trig || findAtTrigger(input.value, input.selectionStart ?? input.value.length)
      state.composerMentionOpen = true; state.composerPicker = false
      state.mentionFilter = draft.atTrigger ? draft.atTrigger.query : ''
      state.mentionIndex = 0
      drawMentionPopover({ resetIndex: true })
      if (!fromInput) input.focus()
      const detail = state.groupDetails.get(group.id)
      if (detail?.membersMore) {
        guard(async () => {
          await ensureAllGroupMembers(group.id)
          if (state.composerMentionOpen && state.current === `group:${group.id}`) drawMentionPopover({ resetIndex: false })
        })()
      }
    }

    const toggleAttach = e => {
      e?.stopPropagation()
      if (draft.sending) return
      if (state.composerPicker) return closePops()
      closeContextMenu()
      if (state.reportAttachOpenKey) {
        state.reportAttachOpenKey = null
        document.querySelectorAll('.inline-reply-pop').forEach(p => { p.hidden = true; p.replaceChildren() })
        document.querySelectorAll('.inline-plus-btn[aria-pressed="true"]').forEach(b => b.setAttribute('aria-pressed', 'false'))
      }
      state.composerPicker = true; state.composerMentionOpen = false; state.mentionIndex = 0
      if (isGroup) {
        input.setAttribute('aria-expanded', 'false')
        input.removeAttribute('aria-activedescendant')
      }
      popHost.replaceChildren(buildAttachPanel(draft.tray, syncComposerExtras, closePops, { shareTip: Boolean(isGroup) }))
    }

    const submit = guard(async ({ urgent = false } = {}) => {
      if (draft.sending || draft.preparing) return
      const raw = input.value.trim(), tray = draft.tray
      draft.text = input.value
      if (!raw && !trayCount(tray)) return
      if (trayBusy(tray)) return toast(t('panel.a.upload.wait'), 'warn')
      if (trayFailed(tray)) return toast(t('panel.a.upload.removeFailed'), 'warn')
      const files = tray.files.filter(f => f.state === 'ready')
      const entries = [...tray.entries]
      const subText = draft.text
      const subQuote = draft.quote
      const subKind = draft.kind

      if (isGroup && group) {
        let curDetail = state.groupDetails.get(group.id)
        const curGroup = curDetail?.group || group
        if (!state.groupsOn || !curDetail) { evictGroup(group.id, t('panel.a.group.unavailable')); return }
        if (!canWriteGroup(curGroup)) return toast(t('panel.a.composer.readOnly'), 'warn')

        if (subKind === 'task' && curDetail.membersMore) {
          draft.preparing = true
          try { await ensureAllGroupMembers(group.id) } finally { draft.preparing = false }
          curDetail = state.groupDetails.get(group.id)
          if (!curDetail) return
          // What could be written a moment ago may not be now: the wait can outlast a removal or an archive.
          if (!state.groupsOn || !canWriteGroup(curDetail.group || group)) return toast(t('panel.a.composer.readOnly'), 'warn')
        }
        const members = curDetail?.members || []
        // Strictly use IDs from the tag groups (`mentions` vs `assignees`); body text never auto-generates either.
        const pickedMentionIds = [...new Set((draft.mentions || []).map(m => m.id).filter(Boolean))]
        const pickedMentionAgents = [...new Map((draft.mentionAgents || []).filter(m => m?.id && m?.agent).map(m => [`${m.id}:${m.agent}`, { id: m.id, agent: m.agent }])).values()]
        const pickedAssigneeIds = [...new Set((draft.assignees || []).map(m => m.id).filter(Boolean))]
        // Apps picked with @ while the message is a message (a job goes to people only).
        const pickedMentionApps = subKind === 'task' ? [] : [...new Set((draft.mentionApps || []).map(app => app.id).filter(Boolean))]
        const subMentionIds = new Set(pickedMentionIds)
        const subMentionAgentKeys = new Set(pickedMentionAgents.map(m => `${m.id}:${m.agent}`))
        const subAssigneeIds = subKind === 'task' ? new Set(pickedAssigneeIds) : null

        const mentions = pickedMentionIds.filter(id => id === 'all' || id !== state.me?.id)
        if (mentions.length > 20) return toast(t('panel.a.composer.maxMentions', { max: fmt.number(20) }), 'warn')

        let assignees = []
        if (subKind === 'task') {
          if (subQuote?.system) {
            return toast(t('panel.a.composer.taskBlocked'), 'warn')
          }
          const viewerIds = new Set(members.filter(m => m.role === 'viewer').map(m => m.id))
          assignees = pickedAssigneeIds.filter(id => id !== 'all' && id !== 'dazi' && id !== state.me?.id && !viewerIds.has(id))
          if (!assignees.length) {
            return toast(t('panel.a.composer.needAssignee'), 'warn')
          }
          if (assignees.length > 49) return toast(t('panel.a.composer.maxAssignees', { max: fmt.number(49) }), 'warn')
        }

        const allowUrgent = Boolean(urgent && Array.isArray(curDetail?.sendOptions) && curDetail.sendOptions.includes('urgent'))
        if (allowUrgent && !mentions.length && !assignees.length) {
          return toast(t('panel.a.composer.needPeople'), 'warn')
        }

        const attachments = [
          ...entries.map(e => ({ uri: e.uri })),
          ...files.map(f => ({ fileId: f.fileId })),
        ]
        const replyToId = subQuote?.replyId || undefined
        const fp = JSON.stringify({ target: convTarget, kind: subKind, body: raw, mentions, mentionAgents: pickedMentionAgents, mentionApps: pickedMentionApps, assignees, urgent: allowUrgent, replyToId: replyToId || '', attachments })
        draft.pendingReq = resolveRequestId(draft.pendingReq, fp)

        draft.sending = true
        closePops()
        syncComposerExtras()

        let res
        try {
          res = await api(`groups/${encodeURIComponent(group.id)}/messages`, {
            method: 'POST',
            body: {
              body: raw,
              kind: subKind,
              ...(mentions.length ? { mentions } : {}),
              ...(pickedMentionAgents.length ? { mentionAgents: pickedMentionAgents } : {}),
              ...(pickedMentionApps.length ? { mentionApps: pickedMentionApps } : {}),
              ...(subKind === 'task' ? { assignees } : {}),
              ...(allowUrgent ? { urgent: true } : {}),
              ...(replyToId ? { replyToId } : {}),
              ...(attachments.length ? { attachments } : {}),
              requestId: draft.pendingReq.requestId,
            },
          })
        } catch (err) {
          draft.sending = false
          syncComposerExtras()
          if (handleGroupError(group.id, err, { messageScoped: Boolean(replyToId) })) return
          throw err
        }

        draft.sending = false
        draft.pendingReq = null
        const runningGoal = state.groupGoals.get(group.id)
        if (runningGoal?.goal?.state === 'running') {
          const targets = []
          for (const target of pickedMentionAgents) targets.push({ ...target, kind: 'mention' })
          const replied = replyToId ? (curDetail?.messages || []).find(message => message.id === replyToId) : null
          if (replied?.fromAgent) targets.push({ id: replied.fromId, agent: replied.fromAgent, name: replied.from, kind: 'reply' })
          const lead = runningGoal.goal.lead
          const seatRows = [...(runningGoal.seats || []), ...(lead?.userId && lead.agent ? [{ userId: lead.userId, name: lead.name, agent: lead.agent, state: lead.online === false ? 'offline' : 'standby' }] : [])]
          const warnings = []
          const warned = new Set()
          for (const target of targets) {
            const seat = seatRows.find(item => item.userId === target.id && item.agent === target.agent)
            if (seat && seat.state !== 'offline') continue
            const name = seat?.name || target.name || members.find(member => member.id === target.id)?.name || target.id
            const short = AGENT_SHORT[target.agent] || target.agent
            const key = `${target.kind}:${target.id}:${target.agent}`
            if (warned.has(key)) continue
            warned.add(key)
            warnings.push(t(target.kind === 'reply' ? 'panel.a.composer.seatOfflineReply' : 'panel.a.composer.seatOfflineMention', { name, agent: short }))
          }
          if (warnings.length) toast(warnings.reduce((first, second) => t('panel.a.composer.warningsJoined', { first, second })), 'warn')
        }
        clearSubmittedFromDraft(draft, input, convTarget, { subText, subQuote, subMentionIds, subMentionAgentKeys, subMentionAppIds: new Set(pickedMentionApps), subAssigneeIds, subFiles: files, subEntries: entries })
        if (res?.message) recordGroupMutation(group.id, res.message)
        renderList(); renderDetail(); syncComposerExtras()
        requestAnimationFrame(() => {
          if (state.current === convTarget) { scrollToBottom(true); $('conversation-input')?.focus() }
        })

        try {
          await refreshGroupDetail(group.id)
          await loadMessages(true)
        } catch (refreshErr) {
          if (refreshErr instanceof Expired) return gate(t('panel.a.session.expired'))
          toast(t('panel.a.composer.sentSyncLater'), 'warn')
        }
        return
      }

      // A job for one's own AI assistant needs one installed; what was typed stays in the box.
      if (isSelf && agentNotInstalled()) return
      const quotePrefix = (!isSelf && subQuote) ? `> ${t('panel.a.quote.line', { name: subQuote.author, text: subQuote.snippet })}\n\n` : ''
      const bodyText = quotePrefix ? `${quotePrefix}${raw || t('panel.a.composer.seeAttachments')}` : raw
      const targetAgent = isSelf ? (state.selfAgent || preferredAgent()) : ''
      if (isSelf) rememberAgent(targetAgent)

      draft.sending = true
      closePops()
      syncComposerExtras()

      const outgoing = {
        // To one's own agent: the server takes 'self' as it takes 自己 (SELF_WORDS).
        to: isSelf ? 'self' : contact.realName,
        body: bodyText,
        kind: isSelf ? 'task' : subKind,
        ...(subQuote?.replyId && !isSelf ? { replyToId: subQuote.replyId } : {}),
        ...(targetAgent ? { agent: targetAgent } : {}),
        ...(entries.length ? { attach: entries.map(e => e.uri) } : {}),
        ...(files.length ? { files: files.map(f => f.fileId) } : {}),
      }
      draft.pendingReq = resolveRequestId(draft.pendingReq, JSON.stringify(outgoing))
      let sent
      try {
        sent = await api('messages', { method: 'POST', body: { ...outgoing, requestId: draft.pendingReq.requestId } })
        draft.pendingReq = null
      } catch (err) {
        draft.sending = false
        syncComposerExtras()
        throw err
      }

      draft.sending = false
      clearSubmittedFromDraft(draft, input, convTarget, { subText, subQuote, subMentionIds: null, subFiles: files, subEntries: entries })
      state.sent.unshift(sent)
      if (isSelf) state.inbox.unshift({ ...sent, mine: false })
      renderList(); renderDetail(); syncComposerExtras()
      requestAnimationFrame(() => {
        if (state.current === convTarget) { scrollToBottom(true); $('conversation-input')?.focus() }
      })

      try {
        await loadMessages(true)
      } catch (refreshErr) {
        if (refreshErr instanceof Expired) return gate(t('panel.a.session.expired'))
        toast(t('panel.a.composer.sentSyncLater'), 'warn')
      }
    })

    input.addEventListener('input', () => {
      draft.text = input.value
      const lines = input.value.split('\n').reduce((s, l) => s + Math.max(1, Math.ceil((l.length || 1) / 48)), 0)
      input.rows = String(Math.min(6, Math.max(1, lines)))
      if (isGroup) {
        const trig = findAtTrigger(input.value, input.selectionStart ?? input.value.length)
        if (trig) openMentionPicker({ fromInput: true, trig })
        else if (state.composerMentionOpen && draft.atTrigger) closePops()
      }
      syncComposerExtras()
    })
    input.addEventListener('keydown', e => {
      if (e.isComposing || e.keyCode === 229) return
      if (handleMentionKeydown(e)) return
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit() }
      if (e.key === 'Escape') closePops()
    })
    input.addEventListener('paste', e => {
      if (draft.sending) return
      const pasted = pastedFiles(e)
      if (pasted.length) { e.preventDefault(); addLocalFiles(draft.tray, pasted, syncComposerExtras, { fromPaste: true }) }
    })

    // 决策：请这个群、或者这位同事在几个选项里拍板。框里打了字再点，字就是问题；发出后框清空。
    const decisionChip = state.decisionsStart && !isSelf && (isGroup ? canWriteGroup(group) : Boolean(contact?.id))
      ? el('button', {
        type: 'button',
        id: 'composer-decision-chip',
        class: 'dock-mode-pill',
        title: t(isGroup ? 'panel.a.composer.decisionGroupTitle' : 'panel.a.composer.decisionPersonTitle'),
        onclick: () => {
          if (draft.sending) return
          const typed = input.value.trim()
          openDecisionDialog(isGroup ? { kind: 'group', id: group.id, name: group.name } : { kind: 'people', people: [{ id: contact.id, name: contact.realName }] }, {
            question: [...typed].length <= DECISION_MAX.question && !typed.includes('\n') ? typed : '',
            onSent: () => {
              if (!typed || !input.isConnected || input.value.trim() !== typed) return
              input.value = ''
              input.dispatchEvent(new Event('input'))
            },
          })
        },
      }, icon('vote', 13), el('span', { text: t('panel.a.list.decision') }))
      : null
    // Rich text is for everyone: the marks, put in for whoever never wrote Markdown. What is selected is
    // wrapped; with nothing selected a word to type over is put in and selected.
    const formatInput = kind => {
      const v = input.value, s = input.selectionStart ?? v.length, e = input.selectionEnd ?? s, picked = v.slice(s, e)
      let next = v, from = s, to = e
      const wrap = (l, r, holder) => { const insertText = picked || holder; next = v.slice(0, s) + l + insertText + r + v.slice(e); from = s + l.length; to = from + insertText.length }
      const prefixLines = numbered => {
        const lineStart = v.lastIndexOf('\n', s - 1) + 1
        const lines = v.slice(lineStart, e).split('\n').map((line, i) => `${numbered ? `${i + 1}. ` : '- '}${line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')}`)
        const text = lines.join('\n')
        next = v.slice(0, lineStart) + text + v.slice(e); from = lineStart + text.length; to = from
      }
      if (kind === 'bold') wrap('**', '**', t('panel.a.format.boldText'))
      else if (kind === 'code') { if (picked.includes('\n')) wrap('```\n', '\n```', t('panel.a.format.codeText')); else wrap('`', '`', t('panel.a.format.codeText')) }
      else if (kind === 'list') prefixLines(false)
      else if (kind === 'olist') prefixLines(true)
      else if (kind === 'link') wrap('[', '](https://)', t('panel.a.format.linkText'))
      // A button reads best on a line of its own.
      else if (kind === 'button') wrap(`${s > 0 && v[s - 1] !== '\n' ? '\n' : ''}[[`, ' -> https://]]', t('panel.a.format.buttonText'))
      else if (kind === 'ai') wrap(`${s > 0 && v[s - 1] !== '\n' ? '\n' : ''}[[${t('panel.a.format.aiButtonLabel')} -> `, ']]', t('panel.a.format.aiButtonTask'))
      input.value = next
      input.focus()
      input.setSelectionRange(from, to)
      input.dispatchEvent(new Event('input'))
    }
    const formatBtn = el('button', {
      type: 'button', class: 'dock-circle-btn fmt-btn', title: t('panel.a.format.title'), 'aria-label': t('panel.a.format.label'), 'aria-haspopup': 'menu',
      onmousedown: e => e.preventDefault(),
      onclick: e => {
        e.stopPropagation()
        const r = e.currentTarget.getBoundingClientRect()
        openContextMenu(r.left, r.top, { items: [
          { label: t('panel.a.format.bold'), icon: 'edit', run: () => formatInput('bold') },
          { label: t('panel.a.format.list'), icon: 'menu', run: () => formatInput('list') },
          { label: t('panel.a.format.olist'), icon: 'tasks', run: () => formatInput('olist') },
          { label: t('panel.a.format.code'), icon: 'file', run: () => formatInput('code') },
          { label: t('panel.a.format.link'), icon: 'external', run: () => formatInput('link') },
          { label: t('panel.a.format.button'), icon: 'external', sepBefore: true, run: () => formatInput('button') },
          { label: t('panel.a.format.aiButton'), icon: 'spark', run: () => formatInput('ai') },
        ] })
      },
    }, el('span', { class: 'fmt-glyph', text: 'Aa' }))
    const leftTools = isSelf
      ? el('div', { id: 'self-agent-pills', class: 'composer-bar-left' },
          el('button', { type: 'button', class: 'dock-circle-btn', onclick: toggleAttach, title: t('panel.a.attach.add') }, icon('plus', 16)),
          ...myClients().map(c => el('button', {
            type: 'button',
            class: 'dock-mode-pill',
            'data-agent': c,
            'aria-pressed': String(c === (state.selfAgent || preferredAgent())),
            onclick: () => { state.selfAgent = c; rememberAgent(c); syncComposerExtras(); input.focus() },
          }, agentIcon(c), el('span', { text: AGENT_SHORT[c] || c }))))
      : el('div', { class: 'composer-bar-left' },
          el('button', { type: 'button', class: 'dock-circle-btn', onclick: toggleAttach, title: t('panel.a.attach.addTitle'), 'aria-label': t('panel.a.attach.add') }, icon('plus', 16)),
          isGroup ? el('button', { type: 'button', id: 'composer-at-btn', class: 'dock-circle-btn', onmousedown: e => e.preventDefault(), onclick: e => { e.stopPropagation(); openMentionPicker() }, title: t('panel.a.composer.atTitle'), 'aria-label': t('panel.a.composer.atLabel') }, icon('at', 15)) : null,
          formatBtn,
          el('button', {
            type: 'button',
            id: 'composer-task-chip',
            class: 'dock-mode-pill',
            'aria-pressed': String(draft.kind === 'task'),
            title: t('panel.a.composer.taskTitle'),
            onclick: () => {
              if (draft.sending) return
              if (isGroup && draft.quote?.system) {
                toast(t('panel.a.composer.taskBlocked'), 'warn')
                return
              }
              draft.kind = draft.kind === 'task' ? 'message' : 'task'
              if (isGroup && draft.kind === 'task') {
                const detail = state.groupDetails.get(group.id)
                const viewerIds = new Set((detail?.members || []).filter(m => m.role === 'viewer').map(m => m.id))
                draft.assignees = (draft.assignees || []).filter(m => m.id !== 'all' && !viewerIds.has(m.id))
                if (detail?.membersMore) guard(() => ensureAllGroupMembers(group.id))()
              }
              if (state.composerMentionOpen) {
                state.mentionIndex = 0
                drawMentionPopover({ resetIndex: true })
              }
              syncComposerExtras(); input.focus()
            },
          }, icon('tasks', 13), el('span', { text: t('panel.a.composer.taskChip') })),
          decisionChip)

    const sendBtn = el('button', { type: 'button', id: 'composer-send-btn', class: 'comp-send-circle', disabled: true, title: t('panel.a.composer.sendTitle'), 'aria-label': t('common.action.send'), onclick: () => submit() }, icon('up', 17))
    const sendMenuWrap = el('div', { id: 'composer-send-menu-wrap', class: 'composer-send-menu-wrap', hidden: true })
    const sendSlot = el('div', { class: 'composer-send-slot' }, sendBtn, sendMenuWrap)
    draft.submitOpt = optId => {
      sendSlot.classList.remove('menu-open')
      if (optId === 'urgent') submit({ urgent: true })
    }
    sendSlot.addEventListener('mouseenter', () => {
      if (!draft.sending && !sendMenuWrap.hidden && canShowDesktopSendMenu()) {
        closeContextMenu()
        sendSlot.classList.add('menu-open')
      }
    })
    sendSlot.addEventListener('mouseleave', () => {
      sendSlot.classList.remove('menu-open')
    })
    sendSlot.addEventListener('focusin', () => {
      if (!draft.sending && !sendMenuWrap.hidden && canShowDesktopSendMenu()) sendSlot.classList.add('menu-open')
    })
    sendSlot.addEventListener('focusout', e => {
      if (!sendSlot.contains(e.relatedTarget) && !sendSlot.matches(':hover')) sendSlot.classList.remove('menu-open')
    })

    const shell = el('div', { class: 'composer-shell' },
      isGroup ? el('div', { id: 'composer-ask-host', hidden: true }) : null,
      ctxHost,
      tagsHost,
      input,
      el('div', { class: 'composer-bar' },
        leftTools,
        sendSlot))

    const wrap = el('div', { class: 'composer' }, el('div', { class: 'composer-inner' }, popHost, shell))
    requestAnimationFrame(syncComposerExtras)
    return wrap
  }

  function jumpToBottom() {
    const box = $('message-detail')
    if (!box) return
    box.classList.add('instant-scroll')
    box.scrollTop = box.scrollHeight
    requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; box.classList.remove('instant-scroll') })
  }
  function scrollToBottom(smooth = true) {
    const box = $('message-detail')
    if (!box) return
    if (smooth) box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' })
    else jumpToBottom()
  }
