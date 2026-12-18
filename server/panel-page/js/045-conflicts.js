
  // ---- Fact Conflicts & System Sender (Dazi) ----
  const isSystemMsg = m => Boolean(m && (m.system === true || m.fromId === 'dazi'))

  function renderDaziAvatar(px = 28) {
    const svg = svgNode('svg', { viewBox: '0 0 24 24', width: Math.round(px * 0.62), height: Math.round(px * 0.62), fill: 'none', stroke: 'currentColor', 'stroke-width': 1.75, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'ico' })
    svg.append(svgNode('circle', { cx: 12, cy: 12, r: 8.5 }))
    svg.append(svgNode('path', { d: 'M12 6.8l1.6 3.6 3.6 1.6-3.6 1.6L12 17.2l-1.6-3.6-3.6-1.6 3.6-1.6z' }))
    return el('span', { class: 'sys-avatar', 'aria-hidden': 'true' }, svg)
  }

  // Panel-b's words (server/i18n/locales/<language>/panel-b.json) are looked up where they are drawn; what stays in
  // constants are keys. Names put in a row the way the language does it: 甲、乙、丙 / A, B, C.
  const nameList = names => fmt.list(names, { style: 'narrow' })
  // The first `max` names, then how many there are in all.
  const someNames = (people, max) => {
    const names = nameList(people.slice(0, max).map(p => p.name))
    return people.length > max ? t('panel.b.namesMore', { names, count: people.length }) : names
  }

  // The four answers the server takes (the codes stay as they are), each with its words.
  const CONFLICT_PICK_KEYS = {
    new: 'panel.b.conflict.pick.new',
    existing: 'panel.b.conflict.pick.existing',
    other: 'panel.b.conflict.pick.neither',
    not_conflict: 'panel.b.conflict.pick.notConflict',
  }
  const conflictPickLabel = pick => Object.prototype.hasOwnProperty.call(CONFLICT_PICK_KEYS, pick) ? t(CONFLICT_PICK_KEYS[pick]) : String(pick || '')

  const CONFLICT_EVENT_META = {
    nudge: { key: 'panel.b.conflict.event.nudge', dot: 'warn' },
    escalated: { key: 'panel.b.conflict.event.escalated', dot: 'warn' },
    settled: { key: 'panel.b.conflict.event.settled', dot: 'ok' },
    withdrawn: { key: 'panel.b.conflict.event.withdrawn', dot: '' },
  }

  // How long ago: just now, N minutes or hours ago, yesterday, N days ago, then the date.
  function formatConflictAge(iso) {
    return fmt.ago(iso)
  }

  function findMyConflictAnswer(conflict) {
    const myId = state.me?.id
    if (!myId || !Array.isArray(conflict?.answers)) return null
    return conflict.answers.find(a => a?.by?.id === myId) || null
  }

  function describeWaitingFor(conflict) {
    if (!conflict || conflict.status !== 'open') return ''
    if (conflict.mine === 'new') {
      const other = conflict.existing?.author?.name
      return other ? t('panel.b.conflict.waitingFor', { name: other }) : t('panel.b.conflict.waitingForOldAuthor')
    }
    if (conflict.mine === 'existing') {
      const other = conflict.new?.author?.name
      return other ? t('panel.b.conflict.waitingFor', { name: other }) : t('panel.b.conflict.waitingForNewAuthor')
    }
    return t('panel.b.conflict.waitingForOther')
  }

  function formatConflictResolution(conflict) {
    const r = conflict?.resolution || {}
    const who = r.by?.name || t('panel.b.conflict.resolved.someone')
    const pick = r.pick
    const newTitle = conflict?.new?.title ? t('panel.b.quote', { text: conflict.new.title }) : t('panel.b.conflict.theNewOne')
    const oldTitle = conflict?.existing?.title ? t('panel.b.quote', { text: conflict.existing.title }) : t('panel.b.conflict.theOldOne')
    let headline = t('panel.b.conflict.resolved.confirmed', { name: who })
    let expiredText = ''
    if (pick === 'new') {
      headline = t('panel.b.conflict.resolved.picked', { name: who, pick: conflictPickLabel(pick) })
      expiredText = conflict?.existing?.isClaim === false ? t('panel.b.conflict.resolved.oldEvidenceKept') : t('panel.b.conflict.resolved.expired', { items: oldTitle })
    } else if (pick === 'existing') {
      headline = t('panel.b.conflict.resolved.picked', { name: who, pick: conflictPickLabel(pick) })
      expiredText = conflict?.new?.isClaim === false ? t('panel.b.conflict.resolved.newEvidenceKept') : t('panel.b.conflict.resolved.expired', { items: newTitle })
    } else if (pick === 'other') {
      headline = t('panel.b.conflict.resolved.rewritten', { name: who, pick: conflictPickLabel(pick) })
      const expired = []
      if (conflict?.new?.isClaim !== false) expired.push(newTitle)
      if (conflict?.existing?.isClaim !== false) expired.push(oldTitle)
      expiredText = expired.length ? t('panel.b.conflict.resolved.expired', { items: nameList(expired) }) : ''
    } else if (pick === 'not_conflict') {
      headline = t('panel.b.conflict.resolved.picked', { name: who, pick: conflictPickLabel(pick) })
    }
    return {
      headline,
      expiredText,
      note: String(r.note || '').trim(),
      resultUri: String(r.resultUri || '').trim(),
    }
  }

  function upsertConflictCache(c) {
    if (!c?.id) return
    state.conflictsById.set(c.id, { status: 'ready', conflict: c })
    const replaceIn = list => {
      if (!Array.isArray(list)) return list
      const idx = list.findIndex(x => x.id === c.id)
      if (idx >= 0) {
        const next = [...list]
        next[idx] = c
        return next
      }
      return list
    }
    if (c.status === 'open') {
      const idx = state.conflictsOpen.findIndex(x => x.id === c.id)
      if (idx >= 0) {
        const next = [...state.conflictsOpen]
        next[idx] = c
        state.conflictsOpen = next
      } else if (state.conflictsAvailable) {
        state.conflictsOpen = [c, ...state.conflictsOpen]
      }
    } else {
      state.conflictsOpen = state.conflictsOpen.filter(x => x.id !== c.id)
    }
    if (Array.isArray(state.conflictsAll)) {
      const idx = state.conflictsAll.findIndex(x => x.id === c.id)
      if (idx >= 0) state.conflictsAll = replaceIn(state.conflictsAll)
      else state.conflictsAll = [c, ...state.conflictsAll]
    }
    state.conflictsHasAny = true
  }

  async function loadConflicts({ status = 'open', quiet = false } = {}) {
    const targetStatus = status === 'all' ? 'all' : 'open'
    if (!quiet) {
      state.conflictsLoading = true
      if (state.current === 'conflicts') renderDetail()
    }
    let res
    try {
      res = await api(`conflicts?status=${encodeURIComponent(targetStatus)}`)
    } catch (err) {
      if (!quiet) state.conflictsLoading = false
      if (err instanceof Expired) throw err
      if (err.status === 404) {
        state.conflictsAvailable = false
        state.conflictsHasAny = false
        state.conflictsOpen = []
        state.conflictsAll = null
        renderConflictSidebarEntry()
        if (state.current === 'conflicts') { state.current = null; renderDetail() }
        return
      }
      if (!quiet) {
        if (state.current === 'conflicts') renderDetail()
        throw err
      }
      return
    }
    if (!quiet) state.conflictsLoading = false
    if (res?.available === false) {
      state.conflictsAvailable = false
      state.conflictsHasAny = false
      state.conflictsOpen = []
      state.conflictsAll = null
      renderConflictSidebarEntry()
      if (state.current === 'conflicts') { state.current = null; renderDetail() }
      return
    }
    state.conflictsAvailable = true
    const list = Array.isArray(res?.conflicts) ? res.conflicts : []
    for (const c of list) if (c?.id) state.conflictsById.set(c.id, { status: 'ready', conflict: c })
    if (targetStatus === 'all') {
      state.conflictsAll = list
      state.conflictsOpen = list.filter(c => c.status === 'open')
      state.conflictsHasAny = list.length > 0
    } else {
      state.conflictsOpen = list
      if (list.length > 0) {
        state.conflictsHasAny = true
      } else if (state.conflictsAll === null) {
        try {
          const allRes = await api('conflicts?status=all')
          if (allRes?.available === false) {
            state.conflictsAvailable = false
            state.conflictsHasAny = false
          } else {
            const allList = Array.isArray(allRes?.conflicts) ? allRes.conflicts : []
            state.conflictsAll = allList
            for (const c of allList) if (c?.id) state.conflictsById.set(c.id, { status: 'ready', conflict: c })
            state.conflictsHasAny = allList.length > 0
          }
        } catch (allErr) {
          if (allErr instanceof Expired) throw allErr
        }
      } else {
        state.conflictsHasAny = state.conflictsAll.length > 0
      }
    }
    renderConflictSidebarEntry()
    if (state.current === 'conflicts' || state.current?.startsWith('group:')) renderDetail()
  }

  function fetchConflictById(id, { force = false } = {}) {
    if (!id) return
    const cur = state.conflictsById.get(id)
    if (!force && cur && (cur.status === 'loading' || cur.status === 'ready' || cur.status === 'forbidden')) return
    if (cur?.status === 'loading') return
    const prev = cur?.status === 'ready' ? cur : null
    if (!prev) state.conflictsById.set(id, { status: 'loading' })
    api(`conflicts/${encodeURIComponent(id)}`)
      .then(res => {
        if (res?.conflict?.id) {
          upsertConflictCache(res.conflict)
          renderConflictSidebarEntry()
          renderDetail()
        }
      })
      .catch(err => {
        if (err instanceof Expired) return gate(t('panel.b.sessionExpired'))
        if (err.status === 404) {
          state.conflictsById.set(id, { status: 'forbidden' })
          renderDetail()
          return
        }
        if (prev) return
        // The server's own words, or none: what is shown when nothing was said is drawn in the language of the moment.
        state.conflictsById.set(id, { status: 'error', error: err.message || '' })
        renderDetail()
      })
  }

  const openConflictEntry = guard(async (project, uri, title) => {
    if (!project?.id || !uri) return toast(t('panel.b.conflict.entry.noAddress'), 'warn')
    const label = title || leaf(uri) || t('panel.b.conflict.entry.untitled')
    const res = await api(`tree/read?project=${encodeURIComponent(project.id)}&uri=${encodeURIComponent(uri)}`)
    const content = (res.content || '') + (res.truncated ? `\n\n${t('panel.b.conflict.entry.truncated')}` : '')
    const canOpenInKb = state.projects.some(p => p.id === project.id)
    const foot = canOpenInKb ? [el('button', {
      type: 'button',
      class: 'ghost',
      text: t('panel.b.conflict.entry.openInKb'),
      onclick: () => {
        $('viewer').close()
        show('files')
        openKbEntry({
          key: `${project.id}::${res.uri || uri}`,
          projectId: project.id,
          projectName: project.name || '',
          uri: res.uri || uri,
          title: label,
          useFilesRead: String(res.uri || uri).includes('/沉淀/'),
        })
      },
    })] : []
    showText(label, content || t('panel.b.conflict.entry.empty'), foot)
  })

  const submitConflictAnswer = guard(async conflict => {
    if (!conflict?.id) return
    const lockKey = `conflict:${conflict.id}`
    if (state.submittingKeys.has(lockKey)) return
    const draft = state.conflictDrafts.get(conflict.id)
    const pick = draft?.pick
    if (!pick) return
    const statement = String(draft.statement || '').trim()
    const note = String(draft.note || '').trim()
    if (pick === 'other' && !statement) return toast(t('panel.b.conflict.answer.statementNeeded'), 'warn')
    if (pick === 'other' && statement.length > 500) return toast(t('panel.b.conflict.answer.statementTooLong', { max: 500 }), 'warn')
    if (pick === 'not_conflict' && !note) return toast(t('panel.b.conflict.answer.reasonNeeded'), 'warn')
    if (note.length > 1000) return toast(t('panel.b.conflict.answer.noteTooLong', { max: 1000 }), 'warn')

    state.submittingKeys.add(lockKey)
    renderDetail()
    let res
    try {
      res = await api(`conflicts/${encodeURIComponent(conflict.id)}/answer`, {
        method: 'POST',
        body: {
          pick,
          ...(note ? { note } : {}),
          ...(pick === 'other' ? { statement } : {}),
        },
      })
    } catch (err) {
      state.submittingKeys.delete(lockKey)
      if (err.status === 409 && err.code === 'FACT_CONFLICT_CLOSED') {
        state.conflictDrafts.delete(conflict.id)
        toast(t('panel.b.conflict.answer.closed'), 'warn')
        fetchConflictById(conflict.id, { force: true })
        loadConflicts({ status: state.conflictsTab === 'all' ? 'all' : 'open', quiet: true }).catch(() => {})
        renderDetail()
        return
      }
      renderDetail()
      throw err
    }
    state.submittingKeys.delete(lockKey)
    state.conflictDrafts.delete(conflict.id)
    if (res?.conflict?.id) upsertConflictCache(res.conflict)
    renderList()
    renderDetail()
    toast(res?.conflict?.status === 'resolved' ? t('panel.b.conflict.answer.resolved') : t('panel.b.conflict.answer.sent'))
    loadConflicts({ status: state.conflictsTab === 'all' ? 'all' : 'open', quiet: true }).catch(() => {})
  })

  function renderConflictSideBlock(conflict, sideKey) {
    const info = sideKey === 'new' ? conflict.new : conflict.existing
    if (!info) return null
    const isMine = conflict.mine === sideKey
    const isEvidence = info.isClaim === false
    const authorName = info.author?.name || t('panel.b.conflict.side.unknownAuthor')
    const timeText = info.time || info.stored || ''
    const metaText = [authorName, timeText].filter(Boolean).join(' · ')
    const quoteText = String(info.quote || '').trim()
    const quoteKey = `${conflict.id}:${sideKey}`
    const isLongQuote = quoteText.length > 64 || quoteText.includes('\n')
    const quoteExpanded = state.expandedConflictQuotes.has(quoteKey)
    const entryTitle = info.title || (info.uri ? leaf(info.uri) : t('panel.b.conflict.side.untitled'))

    return el('div', { class: `conflict-side${isMine ? ' is-mine' : ''}` },
      el('div', { class: 'conflict-side-head' },
        el('span', { class: 'conflict-side-tag', text: sideKey === 'new' ? t('panel.b.conflict.side.new') : t('panel.b.conflict.side.existing') }),
        isMine ? el('span', { class: 'conflict-mine-pill', text: t('panel.b.conflict.side.mine') }) : null,
        isEvidence ? el('span', { class: 'conflict-kind-pill', text: t('panel.b.conflict.side.evidence') }) : null),
      metaText ? el('div', { class: 'conflict-side-meta', text: metaText, title: metaText }) : null,
      info.uri ? el('button', {
        type: 'button',
        class: 'conflict-entry-btn',
        title: t('panel.b.conflict.side.openEntry', { title: entryTitle }),
        onclick: () => openConflictEntry(conflict.project, info.uri, entryTitle),
      }, icon('book', 12), el('span', { class: 'conflict-entry-title', text: entryTitle }))
        : el('div', { class: 'conflict-side-meta', text: entryTitle }),
      el('div', { class: 'conflict-quote-wrap' },
        el('p', {
          class: `conflict-quote${!quoteText ? ' is-empty' : (isLongQuote && !quoteExpanded ? ' is-clamped' : '')}`,
          text: quoteText ? t('panel.b.quote', { text: quoteText }) : t('panel.b.conflict.side.noQuote'),
        }),
        isLongQuote ? el('button', {
          type: 'button',
          class: 'conflict-quote-toggle',
          text: quoteExpanded ? t('panel.b.collapse') : t('panel.b.conflict.side.expandQuote'),
          onclick: () => {
            if (quoteExpanded) state.expandedConflictQuotes.delete(quoteKey)
            else state.expandedConflictQuotes.add(quoteKey)
            renderDetail()
          },
        }) : null))
  }

  function renderConflictAnswersList(conflict) {
    const answers = Array.isArray(conflict?.answers) ? conflict.answers : []
    if (!answers.length) return null
    return el('div', { class: 'conflict-answers' },
      ...answers.map(a => {
        const who = a.by?.name || t('panel.b.fallback.member')
        const pickText = conflictPickLabel(a.pick)
        const detailBits = []
        if (a.statement) detailBits.push(t('panel.b.quote', { text: a.statement }))
        if (a.note) detailBits.push(a.note)
        return el('div', { class: 'conflict-answer-row' },
          el('span', { class: 'conflict-answer-who', text: a.fromAgent ? t('panel.b.conflict.answer.byAgent', { name: who }) : who }),
          el('span', { class: 'conflict-answer-pick', text: t('panel.b.conflict.answer.picked', { pick: pickText }) }),
          detailBits.length ? el('span', { class: 'conflict-answer-note', text: `· ${detailBits.join(' · ')}` }) : null)
      }))
  }

  function renderConflictCard(conflict, { inList = false } = {}) {
    if (!conflict) return null
    const id = conflict.id
    const expanded = state.expandedConflictCards.has(id)

    if (conflict.status === 'withdrawn') {
      return el('div', { class: `conflict-card is-withdrawn${inList ? ' in-list' : ''}` },
        el('div', { class: 'conflict-summary-line' },
          el('div', { class: 'conflict-summary-main' },
            el('span', { class: 'conflict-status-dot muted' }),
            el('strong', { text: t('panel.b.conflict.state.withdrawn') }),
            conflict.question ? el('span', { text: conflict.question }) : null),
          el('button', {
            type: 'button',
            class: 'meta-link',
            'aria-expanded': String(expanded),
            text: expanded ? t('panel.b.conflict.card.collapse') : t('panel.b.conflict.card.expand'),
            onclick: () => {
              if (expanded) state.expandedConflictCards.delete(id)
              else state.expandedConflictCards.add(id)
              renderDetail()
            },
          })),
        expanded ? el('div', { class: 'conflict-sides' },
          renderConflictSideBlock(conflict, 'new'),
          renderConflictSideBlock(conflict, 'existing')) : null)
    }

    if (conflict.status === 'resolved') {
      const summary = formatConflictResolution(conflict)
      return el('div', { class: `conflict-card is-settled${inList ? ' in-list' : ''}` },
        el('div', { class: 'conflict-summary-line' },
          el('div', { class: 'conflict-summary-main' },
            el('span', { class: 'conflict-status-dot ok' }),
            el('strong', { text: summary.headline }),
            summary.expiredText ? el('span', { text: `· ${summary.expiredText}` }) : null,
            summary.resultUri ? el('button', {
              type: 'button',
              class: 'meta-link',
              text: t('panel.b.conflict.card.openResult'),
              onclick: () => openConflictEntry(conflict.project, summary.resultUri, t('panel.b.conflict.card.resultTitle')),
            }) : null),
          el('button', {
            type: 'button',
            class: 'meta-link',
            'aria-expanded': String(expanded),
            text: expanded ? t('panel.b.conflict.card.collapse') : t('panel.b.conflict.card.expand'),
            onclick: () => {
              if (expanded) state.expandedConflictCards.delete(id)
              else state.expandedConflictCards.add(id)
              renderDetail()
            },
          })),
        summary.note ? el('div', { class: 'conflict-summary-note', text: summary.note }) : null,
        expanded ? el('p', { class: 'conflict-question', text: conflict.question || '' }) : null,
        expanded ? el('div', { class: 'conflict-sides' },
          renderConflictSideBlock(conflict, 'new'),
          renderConflictSideBlock(conflict, 'existing')) : null,
        expanded ? renderConflictAnswersList(conflict) : null)
    }

    // Open conflict card
    const myAnswer = findMyConflictAnswer(conflict)
    const draft = state.conflictDrafts.get(id) || null
    const picks = Array.isArray(conflict.picks) ? conflict.picks.filter(p => Object.prototype.hasOwnProperty.call(CONFLICT_PICK_KEYS, p)) : []
    const canAnswer = Boolean(conflict.canAnswer && picks.length > 0)
    const showControls = canAnswer && (!myAnswer || Boolean(draft?.editing))
    const busy = state.submittingKeys.has(`conflict:${id}`)
    const ageText = formatConflictAge(conflict.createdAt)
    const srcLabel = conflict.source === 'scan' ? t('panel.b.conflict.card.fromSweep') : t('panel.b.conflict.card.label')

    const openEditorFor = pick => {
      const prev = state.conflictDrafts.get(id)
      if (prev && prev.pick === pick) {
        if (myAnswer) state.conflictDrafts.set(id, { ...prev, pick: '' })
        else state.conflictDrafts.delete(id)
      } else {
        state.conflictDrafts.set(id, {
          pick,
          statement: prev?.statement ?? (pick === 'other' ? (myAnswer?.statement || '') : ''),
          note: prev?.note ?? (myAnswer?.pick === pick ? (myAnswer?.note || '') : ''),
          editing: true,
        })
      }
      renderDetail()
    }

    let editorNode = null
    if (showControls && draft?.pick) {
      const p = draft.pick
      const isNewPick = p === 'new'
      const isExistingPick = p === 'existing'
      const isOtherPick = p === 'other'
      const isNotConflict = p === 'not_conflict'

      let consequenceNode = null
      if (isNewPick) {
        const text = conflict.existing?.isClaim === false
          ? t('panel.b.conflict.consequence.newKeepsEvidence')
          : conflict.existing?.title ? t('panel.b.conflict.consequence.newNamed', { title: conflict.existing.title }) : t('panel.b.conflict.consequence.new')
        consequenceNode = el('p', { class: 'conflict-consequence', text })
      } else if (isExistingPick) {
        const text = conflict.new?.isClaim === false
          ? t('panel.b.conflict.consequence.existingKeepsEvidence')
          : conflict.new?.title ? t('panel.b.conflict.consequence.existingNamed', { title: conflict.new.title }) : t('panel.b.conflict.consequence.existing')
        consequenceNode = el('p', { class: 'conflict-consequence', text })
      } else if (isOtherPick) {
        const text = conflict.existing?.isClaim === false
          ? t('panel.b.conflict.consequence.rewriteKeepsEvidence')
          : t('panel.b.conflict.consequence.rewrite')
        consequenceNode = el('p', { class: 'conflict-consequence', text })
      } else if (isNotConflict) {
        consequenceNode = el('p', { class: 'conflict-consequence', text: t('panel.b.conflict.consequence.notConflict') })
      }

      const submitBtn = el('button', {
        type: 'button',
        class: 'primary',
        disabled: busy || (isOtherPick && !String(draft.statement || '').trim()) || (isNotConflict && !String(draft.note || '').trim()),
        text: busy ? t('panel.b.conflict.editor.sending') : (isOtherPick ? t('panel.b.conflict.editor.sendStatement') : isNotConflict ? t('panel.b.conflict.editor.confirmNotConflict') : t('panel.b.conflict.editor.confirmPick', { pick: conflictPickLabel(p) })),
        onclick: () => submitConflictAnswer(conflict),
      })

      let statementField = null
      if (isOtherPick) {
        const stmtCount = el('span', { text: `${String(draft.statement || '').length} / 500` })
        const stmtArea = el('textarea', {
          rows: '3',
          maxlength: '500',
          placeholder: t('panel.b.conflict.editor.statementPlaceholder', { max: 500 }),
          disabled: busy,
        })
        stmtArea.value = draft.statement || ''
        stmtArea.addEventListener('input', () => {
          const cur = state.conflictDrafts.get(id)
          if (cur) cur.statement = stmtArea.value
          stmtCount.textContent = `${stmtArea.value.length} / 500`
          submitBtn.disabled = busy || !stmtArea.value.trim()
        })
        statementField = el('div', { class: 'conflict-field' },
          el('div', { class: 'conflict-field-head' }, el('span', { text: t('panel.b.conflict.editor.statementLabel') }), stmtCount),
          stmtArea)
      }

      const noteCount = el('span', { text: `${String(draft.note || '').length} / 1000` })
      const noteInput = el('textarea', {
        rows: isNotConflict ? '2' : '1',
        maxlength: '1000',
        placeholder: isNotConflict ? t('panel.b.conflict.editor.reasonPlaceholder') : t('panel.b.conflict.editor.notePlaceholder'),
        disabled: busy,
      })
      noteInput.value = draft.note || ''
      noteInput.addEventListener('input', () => {
        const cur = state.conflictDrafts.get(id)
        if (cur) cur.note = noteInput.value
        noteCount.textContent = `${noteInput.value.length} / 1000`
        if (isNotConflict) submitBtn.disabled = busy || !noteInput.value.trim()
      })
      const noteField = el('div', { class: 'conflict-field' },
        el('div', { class: 'conflict-field-head' },
          el('span', { text: isNotConflict ? t('panel.b.conflict.editor.reasonLabel') : t('panel.b.conflict.editor.noteLabel') }),
          noteCount),
        noteInput)

      editorNode = el('div', { class: 'conflict-editor' },
        consequenceNode,
        statementField,
        noteField,
        el('div', { class: 'conflict-editor-foot' },
          el('button', {
            type: 'button',
            class: 'ghost',
            disabled: busy,
            text: t('common.action.cancel'),
            onclick: () => { state.conflictDrafts.delete(id); renderDetail() },
          }),
          submitBtn))
    }

    const myBarNode = myAnswer ? el('div', { class: 'conflict-my-bar' },
      el('span', { text: t('panel.b.conflict.mine.picked', { pick: conflictPickLabel(myAnswer.pick), waiting: describeWaitingFor(conflict) }) }),
      canAnswer ? el('button', {
        type: 'button',
        class: 'meta-link',
        text: showControls ? t('panel.b.conflict.mine.closeEdit') : t('panel.b.conflict.mine.edit'),
        onclick: () => {
          if (showControls) state.conflictDrafts.delete(id)
          else state.conflictDrafts.set(id, { pick: '', statement: myAnswer.statement || '', note: myAnswer.note || '', editing: true })
          renderDetail()
        },
      }) : null) : null

    const actionsNode = showControls ? el('div', { class: 'conflict-actions', role: 'group', 'aria-label': t('panel.b.conflict.pickGroup') },
      ...picks.map(p => el('button', {
        type: 'button',
        class: 'conflict-pick-btn',
        'aria-pressed': String(draft?.pick === p),
        disabled: busy,
        text: conflictPickLabel(p),
        onclick: () => openEditorFor(p),
      }))) : null

    return el('div', { class: `conflict-card${inList ? ' in-list' : ''}` },
      !inList ? el('div', { class: 'conflict-top' },
        el('div', { class: 'conflict-top-left' },
          el('span', { class: 'conflict-status-dot' }),
          el('span', { class: 'conflict-status-label', text: srcLabel }),
          ageText ? el('span', { text: `· ${ageText}` }) : null),
        myAnswer ? el('div', { class: 'conflict-top-right' },
          el('span', { class: 'meta-pill', text: t('panel.b.conflict.answered') })) : null) : null,
      !inList ? el('p', { class: 'conflict-question', text: conflict.question || t('panel.b.conflict.defaultQuestion') }) : null,
      el('div', { class: 'conflict-sides' },
        renderConflictSideBlock(conflict, 'new'),
        renderConflictSideBlock(conflict, 'existing')),
      renderConflictAnswersList(conflict),
      myBarNode,
      actionsNode,
      editorNode)
  }

  // seq：已知目标在第几条时（席位来信），一页页往前翻，直到翻到它那一页或没有更早的；不知道时最多翻 3 页。
  const jumpToGroupMessage = guard(async (groupId, messageId, { seq = null, notFound = t('panel.b.conflict.jumpNotFound') } = {}) => {
    if (!groupId || !messageId) return
    const domId = `gmsg:${messageId}`
    if (state.current === `group:${groupId}` && document.querySelector(`[data-dom-id="${CSS.escape(domId)}"]`)) {
      flashTimelineNode(domId)
      return
    }
    if (state.current !== `group:${groupId}`) {
      await openGroup(groupId)
    }
    if (state.groupViewFilter !== 'all') {
      state.groupViewFilter = 'all'
      renderDetail()
    }
    if (document.querySelector(`[data-dom-id="${CSS.escape(domId)}"]`)) {
      requestAnimationFrame(() => flashTimelineNode(domId))
      return
    }
    function revealSideMessage() {
      if (state.groupDetails.get(groupId)?.messages?.some(m => m.id === messageId && m.lane === 'side')) {
        state.drawerOpen = false
        state.laneVisibility.set(groupId, true)
        renderDetail()
        requestAnimationFrame(() => flashTimelineNode(domId))
        return true
      }
      return false
    }
    if (revealSideMessage()) return
    const current = state.groupDetails.get(groupId)
    if (seq > 0 && current?.hasMore && current.messages?.[0]?.seq > seq + 50 && !current.seatCalls?.some(call => call.id === messageId)) {
      return showGroupHistoryWindow(groupId, messageId, seq, notFound)
    }
    // Load older pages to find the target card if it scrolled past the latest 50 messages.
    for (let i = 0; i < (seq != null ? 100 : 3); i++) {
      const d = state.groupDetails.get(groupId)
      if (!d?.hasMore) break
      if (seq != null && (d.messages?.[0]?.seq ?? Infinity) <= seq) break
      await loadOlderGroupMessages(groupId)
      // 翻页途中换到了别的群：这次跳转作废，不在别的群里提示没找到。
      if (state.current !== `group:${groupId}`) return
      if (revealSideMessage()) return
      if (document.querySelector(`[data-dom-id="${CSS.escape(domId)}"]`)) {
        requestAnimationFrame(() => flashTimelineNode(domId))
        return
      }
    }
    if (state.current !== `group:${groupId}`) return
    toast(notFound, 'warn')
  })

  function renderConflictEventRow(m, groupId) {
    const domId = `gmsg:${m.id}`
    const ev = m.conflict?.event || ''
    const meta = CONFLICT_EVENT_META[ev] || { key: 'panel.b.conflict.event.updated', dot: '' }
    const label = t(meta.key)
    const cached = m.conflict?.id ? state.conflictsById.get(m.conflict.id)?.conflict : null
    const targetMsgId = m.replyToId || cached?.group?.messageId || ''
    // The body is what the server wrote when it happened, shown as it is.
    const snippet = plainSnippet(m.body, 72) || label
    return el('div', { class: 'timeline-item conflict-event-row', 'data-dom-id': domId },
      el('button', {
        type: 'button',
        class: 'conflict-event-btn',
        title: String(m.body || '').trim() || label,
        disabled: !targetMsgId,
        onclick: () => { if (targetMsgId) jumpToGroupMessage(groupId, targetMsgId) },
      },
        el('span', { class: `conflict-event-dot${meta.dot ? ` ${meta.dot}` : ''}` }),
        el('span', { class: 'conflict-event-label', text: label }),
        el('span', { class: 'conflict-event-text', text: snippet }),
        m.sentAt ? el('span', { class: 'conflict-event-time', text: when(m.sentAt) }) : null,
        targetMsgId ? el('span', { class: 'conflict-event-jump', text: t('panel.b.conflict.event.view') }) : null))
  }

  function renderConflictSidebarEntry() {
    const wrap = $('side-conflict-wrap')
    const btn = $('side-conflict-btn')
    const sub = $('side-conflict-sub')
    const side = $('side-conflict-side')
    if (!wrap || !btn || !sub || !side) return
    const pendingCount = state.conflictsOpen.filter(c => Boolean(c.canAnswer) && !(c.answers || []).some(a => a.by?.id === state.me?.id)).length
    const hasAny = state.conflictsOpen.length > 0 || state.conflictsHasAny
    if (!state.conflictsAvailable || (pendingCount === 0 && !hasAny)) {
      wrap.hidden = true
      return
    }
    wrap.hidden = false
    btn.classList.toggle('has-pending', pendingCount > 0)
    btn.setAttribute('aria-current', String(state.current === 'conflicts'))
    sub.textContent = pendingCount > 0
      ? t('panel.b.conflict.sidebar.pending', { count: pendingCount })
      : (state.conflictsOpen.length > 0 ? t('panel.b.conflict.sidebar.open', { count: state.conflictsOpen.length }) : t('panel.b.conflict.sidebar.history'))
    side.replaceChildren(...[
      pendingCount > 0 ? el('span', { class: 'conv-await-tag conflict-count', text: String(pendingCount) }) : null,
      pendingCount > 0 ? el('span', { class: 'unread-dot mention', 'aria-hidden': 'true' }) : null,
    ].filter(Boolean))
  }

  const openConflictsView = guard(async (tab = null) => {
    if (!$('messages').classList.contains('on')) show('messages')
    closeContextMenu()
    state.drawerOpen = false
    state.replyingKey = state.addingAssigneeKey = null
    if (tab === 'open' || tab === 'all') state.conflictsTab = tab
    state.conflictsPageLimit = 20
    state.current = 'conflicts'
    $('app').classList.add('show-main')
    renderList()
    renderDetail()
    await loadConflicts({ status: state.conflictsTab, quiet: false })
  })

  function renderConflictsListView(box, tools, composerHost, themeBtn) {
    const isSwitch = state.detailTarget !== state.current
    state.detailTarget = state.current
    state.composerTarget = ''
    composerHost.replaceChildren()

    const list = state.conflictsTab === 'all'
      ? (Array.isArray(state.conflictsAll) ? state.conflictsAll : state.conflictsOpen)
      : state.conflictsOpen
    const pendingCount = state.conflictsOpen.filter(c => Boolean(c.canAnswer) && !(c.answers || []).some(a => a.by?.id === state.me?.id)).length

    $('chat-title').textContent = t('panel.b.conflict.list.title')
    $('chat-sub').textContent = pendingCount > 0
      ? t('panel.b.conflict.list.pending', { count: pendingCount })
      : (list.length ? t('panel.b.conflict.list.total', { count: list.length }) : t('panel.b.conflict.list.none'))

    const tabSeg = el('span', { class: 'seg', role: 'group', 'aria-label': t('panel.b.conflict.list.filter') },
      el('button', {
        type: 'button',
        'aria-pressed': String(state.conflictsTab === 'open'),
        text: t('panel.b.conflict.list.open'),
        onclick: () => {
          if (state.conflictsTab === 'open') return
          state.conflictsTab = 'open'
          state.conflictsPageLimit = 20
          renderDetail()
          guard(() => loadConflicts({ status: 'open', quiet: false }))()
        },
      }),
      el('button', {
        type: 'button',
        'aria-pressed': String(state.conflictsTab === 'all'),
        text: t('panel.b.conflict.list.all'),
        onclick: () => {
          if (state.conflictsTab === 'all') return
          state.conflictsTab = 'all'
          state.conflictsPageLimit = 20
          renderDetail()
          guard(() => loadConflicts({ status: 'all', quiet: false }))()
        },
      }))

    const refreshBtn = el('button', {
      type: 'button',
      class: 'icon-btn',
      title: t('panel.b.conflict.list.refresh'),
      'aria-label': t('panel.b.conflict.list.refresh'),
      onclick: guard(() => loadConflicts({ status: state.conflictsTab, quiet: false })),
    }, icon('refresh', 15))

    tools.replaceChildren(tabSeg, refreshBtn, themeBtn)

    if (state.conflictsLoading && !list.length) {
      box.replaceChildren(el('div', { class: 'chat-empty', text: t('panel.b.conflict.list.loading') }))
      return
    }
    if (!list.length) {
      box.replaceChildren(el('div', { class: `chat-empty${isSwitch ? ' view-enter' : ''}` },
        el('strong', { text: state.conflictsTab === 'open' ? t('panel.b.conflict.list.emptyOpen') : t('panel.b.conflict.list.emptyAll') }),
        el('p', { text: state.conflictsTab === 'open' ? t('panel.b.conflict.list.emptyOpenHint') : t('panel.b.conflict.list.emptyAllHint') })))
      return
    }

    const shown = list.slice(0, state.conflictsPageLimit)
    const remaining = Math.max(0, list.length - shown.length)

    const rows = shown.map(c => {
      const live = state.conflictsById.get(c.id)?.conflict || c
      const myAns = findMyConflictAnswer(live)
      const hasGroupJump = Boolean(live.group?.id && live.group?.messageId && state.groupsOn)
      const inlineExpanded = state.expandedConflictListIds.has(live.id)
      const newName = live.new?.author?.name || t('panel.b.conflict.list.unknown')
      const oldName = live.existing?.author?.name || t('panel.b.conflict.list.unknown')
      const authorsText = t('panel.b.conflict.list.authors', {
        newName: live.mine === 'new' ? t('panel.b.nameMe', { name: newName }) : newName,
        oldName: live.mine === 'existing' ? t('panel.b.nameMe', { name: oldName }) : oldName,
      })
      const ageText = formatConflictAge(live.createdAt)

      let stateText = t('panel.b.conflict.state.open')
      let stateCls = ''
      if (live.status === 'resolved') { stateText = t('panel.b.conflict.state.settled'); stateCls = ' ok' }
      else if (live.status === 'withdrawn') { stateText = t('panel.b.conflict.state.withdrawn') }
      else if (myAns) { stateText = t('panel.b.conflict.state.answered', { pick: conflictPickLabel(myAns.pick) }) }
      else if (live.canAnswer) { stateText = t('panel.b.conflict.state.toConfirm'); stateCls = ' warn' }

      return el('div', { class: 'conflict-list-item' },
        el('button', {
          type: 'button',
          class: 'conflict-list-trigger',
          'aria-expanded': hasGroupJump ? undefined : String(inlineExpanded),
          onclick: () => {
            if (hasGroupJump) {
              jumpToGroupMessage(live.group.id, live.group.messageId)
              return
            }
            if (inlineExpanded) state.expandedConflictListIds.delete(live.id)
            else state.expandedConflictListIds.add(live.id)
            renderDetail()
          },
        },
          el('div', { class: 'conflict-list-top' },
            el('div', { class: 'conflict-list-meta' },
              live.project?.name ? el('span', { class: 'conflict-proj-tag', text: live.project.name }) : null,
              el('span', { class: `conflict-status-label${stateCls}`, text: stateText }),
              ageText ? el('span', { text: `· ${ageText}` }) : null),
            el('span', {
              class: 'conflict-list-action',
              text: hasGroupJump ? t('panel.b.conflict.list.goToGroup') : (inlineExpanded ? t('panel.b.conflict.card.collapse') : t('panel.b.conflict.list.expand')),
            })),
          el('div', { class: 'conflict-list-q', text: live.question || t('panel.b.conflict.defaultQuestion') }),
          el('div', { class: 'conflict-list-foot' },
            el('span', { class: 'conflict-list-authors', text: authorsText }))),
        (!hasGroupJump && inlineExpanded) ? renderConflictCard(live, { inList: true }) : null)
    })

    const moreNode = remaining > 0 ? el('div', { class: 'history-more-wrap' },
      el('button', {
        type: 'button',
        class: 'history-more-btn',
        text: t('panel.b.conflict.list.more', { count: remaining }),
        onclick: () => {
          state.conflictsPageLimit += 20
          renderDetail()
        },
      })) : null

    box.replaceChildren(el('div', { class: `conflict-list-shell${isSwitch ? ' view-enter' : ''}` }, ...rows, moreNode))
    if (isSwitch) box.scrollTop = 0
  }
