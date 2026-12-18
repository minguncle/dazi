
  // ---- 决策：请几个人在几个选项里拍板 ----
  // 发给几个人时每人收到一条带选项的任务，发到群里时群里一条决策消息；两种都挂着 decision.id。卡片读服务端给的决策视图
  // （decisions/<编号>）：谁能看到什么由服务端定（投之前看不到别人的票，投完或结束后看实名汇总，发起人一直能看）。
  // 页面只记本人正在点的选项、写了一半的理由和结论。
  const DECISION_MAX = { question: 200, detail: 1000, label: 60, note: 120, reason: 500, conclusion: 500, options: 10 }
  // decisionsOn: decisions are open to this person (answer what they are asked, follow their own); decisionsStart: they
  // may start one too (while a few people try decisions out, only those). Off, a decision's message is drawn as the
  // ordinary job or message an older client sees, with its usual ways to answer.
  Object.assign(state, { decisionsOn: false, decisionsStart: false, decisionWaiting: [], decisionMine: [], decisionVotedHere: new Set() })
  const decisionCache = new Map(), decisionUi = new Map()
  const decisionUiOf = id => {
    let ui = decisionUi.get(id)
    if (!ui) decisionUi.set(id, ui = { picks: null, reason: null, editing: false, closing: false, conclusion: '', busy: '', open: new Set() })
    return ui
  }
  const flipIn = (set, key) => { if (set.has(key)) set.delete(key); else set.add(key) }
  // The message that carries the decision itself: not a reminder about it, its result, or what Dazi said of it.
  const decisionMain = m => Boolean(state.decisionsOn && m?.decision?.id && !m.decision.result && !m.decision.nudge && !m.decision.event)
  const decisionPicks = (v, ui) => new Set(ui.picks ?? v.mine?.choices ?? [])
  const decisionView = res => (res?.decision?.id ? res.decision : res?.id ? res : null)
  const putDecision = view => { if (view?.id) decisionCache.set(view.id, { view, error: '', loading: false }) }

  // ---- An option's picture: put on the message the decision came in, so it is read the way any attachment there is ----
  const DECISION_IMAGE_MAX = 10 * 1024 * 1024
  const DECISION_IMAGE_EXT = /\.(png|jpe?g|webp|gif)$/i
  const decisionHasImages = v => (v?.options || []).some(o => o.image?.fileId)
  // In a group, through the group; between people, through the job this person got (the one who asked: one they sent).
  function decisionImageTarget(v, o) {
    const isGroup = v.target === 'group'
    return { isGroup, groupId: isGroup ? v.group?.id || '' : '', messageId: v.fileMessageId || (isGroup ? v.group?.messageId || '' : ''), fileId: o.image.fileId, fileName: o.image.fileName || t('panel.b.decision.image.untitled') }
  }
  function decisionThumb(v, o, size = '') {
    const target = decisionImageTarget(v, o)
    const img = el('img', { alt: '', decoding: 'async' })
    const box = el('button', { type: 'button', class: `decision-thumb${size ? ` ${size}` : ''}`, title: t('panel.b.decision.image.view'), 'aria-label': t('panel.b.decision.image.viewOption', { n: o.n, label: o.label }), 'data-decision-image': String(o.n),
      onclick: e => { e.stopPropagation(); openDecisionImages(v, o.n) } }, img)
    const cached = state.imageBlobCache.get(target.fileId)
    if (cached?.url) img.src = cached.url
    else fetchImageBlobEntry(target).then(entry => { if (entry?.url) img.src = entry.url; else box.classList.add('is-broken') })
    return box
  }
  // All of a decision's pictures in one viewer, in the order of its options, starting from the one clicked.
  function openDecisionImages(v, n) {
    const items = (v.options || []).filter(o => o.image?.fileId).map(o => {
      const imageTarget = decisionImageTarget(v, o)
      return { key: `${imageTarget.isGroup ? `g:${imageTarget.groupId}` : `m:${imageTarget.messageId}`}:${imageTarget.fileId}`, loadKey: imageLoadKey(imageTarget.messageId, imageTarget.fileId, imageTarget), messageId: imageTarget.messageId, groupId: imageTarget.groupId,
        isGroup: imageTarget.isGroup, fileId: imageTarget.fileId, fileName: imageTarget.fileName, fileSize: Number(o.image.fileSize || 0), caption: `${o.n}. ${o.label}`, sender: '', at: '', n: o.n }
    })
    openImageSet(items, items.findIndex(item => item.n === n))
  }
  // A picture picked for an option while starting one: kept in this person's own space the way any file for a message
  // is, and named in the decision by its id.
  async function uploadDecisionImage(file) {
    const form = new FormData()
    form.append('meta', JSON.stringify({ fileName: file.name }))
    form.append('file', file, 'file')
    const res = await fetch(`${base}/api/messages/files`, { method: 'POST', headers: auth(), credentials: 'same-origin', body: form })
    const data = await res.json().catch(() => ({}))
    if (res.status === 401) throw new Expired()
    if (!res.ok || !data.fileId) throw new Error(uploadErrorText(data.error))
    return { fileId: data.fileId, fileName: data.fileName || file.name, fileSize: Number(data.fileSize || file.size) }
  }
  async function attachDecisionImage(option, file, redraw) {
    if (!DECISION_IMAGE_EXT.test(file?.name || '')) return toast(t('panel.b.decision.image.badType'), 'warn')
    if (file.size > DECISION_IMAGE_MAX) return toast(t('panel.b.decision.image.tooBig'), 'warn')
    if (option.image?.localUrl) URL.revokeObjectURL(option.image.localUrl)
    const picked = { uploading: true, fileName: file.name, fileSize: file.size, localUrl: URL.createObjectURL(file) }
    option.image = picked
    redraw()
    try {
      const kept = await uploadDecisionImage(file)
      // Taken away or swapped for another while it went up: this one is no longer wanted.
      if (option.image !== picked) return
      option.image = { ...kept, localUrl: picked.localUrl }
    } catch (error) {
      if (option.image === picked) option.image = null
      URL.revokeObjectURL(picked.localUrl)
      if (error instanceof Expired) return gate(t('panel.b.sessionExpired'))
      toast(t('panel.b.decision.image.failed', { reason: error.message }), 'warn')
    }
    redraw()
  }
  // A time as people say it: 今天 18:00, Tomorrow 9:30 AM, otherwise the date and time.
  function decisionWhen(iso) {
    return fmt.dayTime(iso)
  }
  function applyDecisionList(data) {
    if (!data) return
    state.decisionsOn = data.available === true
    state.decisionsStart = state.decisionsOn && data.canStart === true
    // A list asked for before a vote made here can still name it as waiting: once voted, it never waits again.
    state.decisionWaiting = state.decisionsOn && Array.isArray(data.waiting) ? data.waiting.filter(d => !state.decisionVotedHere.has(d.id)) : []
    state.decisionMine = state.decisionsOn && Array.isArray(data.mine) ? data.mine : []
  }
  // Still waiting for this person's vote: as the card on screen says, or as the list from the server says. The one who
  // asked may vote too, but nothing waits on them: their own decision is never marked as waiting for them.
  function decisionNeedsMe(id) {
    const v = decisionCache.get(id)?.view
    return v ? Boolean(v.canVote && !v.isOwner && !v.mine?.choices?.length) : state.decisionWaiting.some(d => d.id === id)
  }
  // How many decisions wait for this person's vote in each conversation: a group by its id, a person by theirs.
  function decisionsWaitingBy() {
    const out = new Map()
    for (const d of state.decisionWaiting) {
      const key = d.target === 'group' ? `group:${d.group?.id || ''}` : `person:${d.from?.id || ''}`
      out.set(key, (out.get(key) || 0) + 1)
    }
    return out
  }
  // The decision a job handed to several people stands for: the server says so on the list, the sent messages carry it.
  function decisionForTask(task) {
    if (!task?.id) return null
    const listed = state.decisionMine.find(d => d.taskId && d.taskId === task.id)
    if (listed) return listed
    const sent = allDmMessages().find(m => m.task === task.id && decisionMain(m))
    return sent ? (state.decisionMine.find(d => d.id === sent.decision.id) || { id: sent.decision.id, question: '' }) : null
  }
  // 【决策】 or [Decision] opens the text the server writes for a decision's message (decisions.event.started, which an
  // older client reads), in the language of whoever reads it: not shown, taken off.
  const decisionQuestionOf = body => String(body || '').split('\n')[0].replace(/^(?:【决策】|\[Decision\])\s*/, '').trim()
  const decisionSnippet = d => d.state === 'closed'
    ? (d.conclusion ? t('panel.b.decision.snippet.closedWith', { conclusion: d.conclusion }) : t('panel.b.decision.snippet.closed'))
    : t('panel.b.decision.snippet.open', { voted: d.voted || 0, total: d.total || 0 })

  // One look at a decision. A newer answer from a vote or a close replaces the cached one, and a look still under way
  // when that happens is let go, so it cannot put the older state back.
  function fetchDecision(id, { force = false } = {}) {
    const had = decisionCache.get(id)
    if (had?.loading) {
      // Begun before the change that asks for this look: one more once it is back.
      if (force) had.again = true
      return had.promise
    }
    if (had && !force) return Promise.resolve(had.view)
    const entry = { view: had?.view || null, error: '', loading: true, promise: null }
    decisionCache.set(id, entry)
    entry.promise = api(`decisions/${encodeURIComponent(id)}`).then(view => {
      if (decisionCache.get(id) !== entry) return view
      putDecision(view)
      if (entry.again) fetchDecision(id, { force: true })
      renderDetail()
      return view
    }).catch(error => {
      if (error instanceof Expired) return gate(t('panel.b.sessionExpired'))
      if (decisionCache.get(id) !== entry) return null
      // Switched off meanwhile: from now on its messages are drawn as an older client draws them.
      if (error.code === 'DECISION_UNAVAILABLE') {
        decisionCache.delete(id)
        Object.assign(state, { decisionsOn: false, decisionsStart: false, decisionWaiting: [] })
        renderList(); renderDetail()
        return null
      }
      // The server's words, kept; with none, the card says so in the language it is drawn in.
      decisionCache.set(id, { view: entry.view, error: error.message || '', failed: true, gone: error.status === 404 || error.status === 403, loading: false })
      renderDetail()
      return null
    })
    return entry.promise
  }
  // The decisions on screen are looked at again whenever something changes: someone voted, it ended.
  function refreshVisibleDecisions() {
    const ids = new Set([...document.querySelectorAll('#message-detail [data-decision-id]')].map(node => node.dataset.decisionId))
    for (const id of ids) fetchDecision(id, { force: true })
  }
  // A box that had the focus when the card was drawn again gets it back, with the caret where it was.
  function keepDecisionFocus(input, key) {
    const was = document.activeElement
    if (!was?.isConnected || was.dataset?.decisionField !== key) return
    const from = was.selectionStart, to = was.selectionEnd
    queueMicrotask(() => {
      if (!input.isConnected || (document.activeElement && document.activeElement !== document.body)) return
      input.focus({ preventScroll: true })
      try { input.setSelectionRange(from, to) } catch { /* not every box keeps a selection */ }
    })
  }

  // The card: the question and what it is about, then either the options to pick from or how the votes fell, then what
  // this person can do now. Nothing in it opens a further layer except the form for ending it.
  function renderDecisionCard(id, { page = false, fallback = '' } = {}) {
    const entry = decisionCache.get(id)
    if (!entry) fetchDecision(id)
    const v = entry?.view
    if (!v) {
      const failed = Boolean(entry && !entry.loading && (entry.failed || entry.error))
      return el('div', { class: `decision-card is-quiet${page ? ' is-page' : ''}`, 'data-decision-id': id },
        el('div', { class: 'decision-note', text: failed ? (entry.gone ? t('panel.b.decision.gone') : t('panel.b.decision.loadFailedWith', { reason: entry.error || t('panel.b.decision.loadFailed') })) : t('panel.b.decision.loading') }),
        failed && fallback ? el('div', { class: 'decision-detail', text: fallback }) : null,
        failed && !entry.gone ? el('button', { type: 'button', class: 'act-link', text: t('panel.b.retry'), onclick: () => fetchDecision(id, { force: true }) }) : null)
    }
    const ui = decisionUiOf(id)
    const open = v.state === 'open'
    const voted = Boolean(v.mine?.choices?.length)
    const voting = Boolean(v.canVote && (!voted || ui.editing))
    const busy = Boolean(ui.busy)
    const dueSoon = Boolean(open && v.dueAt && +new Date(v.dueAt) - Date.now() < 2 * 3600_000)
    const top = el('div', { class: 'decision-top' },
      el('span', { class: 'decision-kind' }, icon('vote', 14), el('span', { text: v.multi ? t('panel.b.decision.kindMulti') : t('panel.b.decision.kindSingle') })),
      el('span', { class: 'decision-top-right' },
        open && v.dueAt ? el('span', { class: `decision-due${dueSoon ? ' soon' : ''}`, text: t('panel.b.decision.due', { time: decisionWhen(v.dueAt) }) }) : null,
        !open ? el('span', { class: 'decision-pill', text: v.closedBy === 'deadline' ? t('panel.b.decision.pill.deadline') : t('panel.b.decision.pill.closed') })
          : v.canVote && !voted && !v.isOwner ? el('span', { class: 'decision-pill ask', text: t('panel.b.decision.pill.yourVote') }) : null))
    const detailLong = [...String(v.detail || '')].length > 120
    const detail = v.detail ? el('div', { class: `decision-detail${detailLong && !ui.open.has('detail') ? ' clamped' : ''}` }, ...renderRichBodyNodes(v.detail)) : null
    const detailToggle = detailLong ? el('button', { type: 'button', class: 'decision-more', text: ui.open.has('detail') ? t('panel.b.decision.detailLess') : t('panel.b.decision.detailMore'), onclick: () => { flipIn(ui.open, 'detail'); renderDetail() } }) : null
    const conclusion = v.conclusion ? el('div', { class: 'decision-conclusion' },
      el('span', { class: 'decision-conclusion-label', text: t('panel.b.decision.conclusion') }),
      el('div', { class: 'decision-conclusion-text', text: v.conclusion })) : null

    let body = []
    // How far it got, and what this person can expect: drawn at the end, in one sentence.
    let progressKey = 'panel.b.decision.progress'
    const actions = []
    if (voting) {
      const picks = decisionPicks(v, ui)
      const reasonKey = `${id}:reason`
      const reason = el('input', { class: 'decision-reason', maxlength: String(DECISION_MAX.reason), placeholder: t('panel.b.decision.reasonPlaceholder'), autocomplete: 'off', 'data-decision-field': reasonKey })
      reason.value = ui.reason ?? v.mine?.reason ?? ''
      reason.addEventListener('input', () => { ui.reason = reason.value })
      keepDecisionFocus(reason, reasonKey)
      const sendBtn = el('button', { type: 'button', class: 'primary', 'data-decision-send': '', disabled: busy || !picks.size, text: ui.busy === 'vote' ? t('panel.b.decision.submitting') : voted ? t('panel.b.decision.saveChange') : t('panel.b.decision.vote'), onclick: () => submitDecisionVote(id) })
      reason.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); submitDecisionVote(id) } })
      // With pictures, each option has its picture to the left (an empty square where one has none), outside the button
      // that picks it, so looking at it large never picks it by accident.
      const pictured = decisionHasImages(v)
      const withThumb = (o, node) => pictured
        ? el('div', { class: 'decision-opt-line' }, o.image?.fileId ? decisionThumb(v, o) : el('span', { class: 'decision-thumb is-empty', 'aria-hidden': 'true' }), node)
        : node
      body = [
        el('div', { class: 'decision-options', role: v.multi ? 'group' : 'radiogroup', 'aria-label': v.question },
          ...(v.options || []).map(o => withThumb(o, el('button', {
            type: 'button',
            class: `decision-opt${v.multi ? ' multi' : ''}${v.results ? ' has-count' : ''}`,
            role: v.multi ? 'checkbox' : 'radio',
            'aria-checked': String(picks.has(o.n)),
            'data-n': String(o.n),
            disabled: busy,
            onclick: e => {
              const now = decisionPicks(v, ui)
              if (!v.multi) now.clear()
              if (v.multi && now.has(o.n)) now.delete(o.n); else now.add(o.n)
              ui.picks = [...now].sort((a, b) => a - b)
              const card = e.currentTarget.closest('.decision-card')
              card?.querySelectorAll('.decision-opt').forEach(b => b.setAttribute('aria-checked', String(now.has(Number(b.dataset.n)))))
              const send = card?.querySelector('[data-decision-send]')
              if (send) send.disabled = !now.size || Boolean(ui.busy)
            },
          },
            el('span', { class: 'decision-tick' }, icon('check', 12)),
            el('span', { class: 'decision-opt-main' },
              el('span', { class: 'decision-opt-label' }, el('span', { class: 'decision-n', text: String(o.n) }), el('span', { text: o.label })),
              o.note ? el('span', { class: 'decision-opt-note', text: o.note }) : null),
            // Whoever already sees how it stands (the one who asked, or someone changing their vote) keeps seeing it.
            v.results ? el('span', { class: 'decision-opt-count', text: t('panel.b.decision.votes', { count: o.votes || 0 }) }) : null)))),
        reason,
      ]
      const pendingNow = v.results ? v.pending || [] : []
      if (pendingNow.length) body.push(el('div', { class: 'decision-pending' }, el('b', { text: t('panel.b.decision.notYet') }),
        el('span', { text: someNames(pendingNow, 12) })))
      if (!v.results) progressKey = 'panel.b.decision.progressHidden'
      if (ui.editing) actions.push(el('button', { type: 'button', class: 'ghost', disabled: busy, text: t('panel.b.decision.keepVote'), onclick: () => { ui.editing = false; ui.picks = null; ui.reason = null; renderDetail() } }))
      actions.push(sendBtn)
    } else if (v.results) {
      const most = Math.max(0, ...(v.options || []).map(o => o.votes || 0))
      const ballots = new Map((v.ballots || []).map(b => [b.id, b]))
      body = [el('div', { class: 'decision-results' }, ...(v.options || []).map(o => {
        const people = o.people || [], key = `opt:${o.n}`
        const shown = ui.open.has(key) ? people : people.slice(0, 6)
        const lead = most > 0 && (o.votes || 0) === most
        const bar = svgNode('svg', { viewBox: '0 0 100 6', preserveAspectRatio: 'none', 'aria-hidden': 'true' })
        bar.append(svgNode('rect', { x: 0, y: 0, width: 100, height: 6, class: 'decision-bar-bg' }))
        if (o.share > 0) bar.append(svgNode('rect', { x: 0, y: 0, width: Math.min(100, Number(o.share) || 0), height: 6, class: 'decision-bar-fill' }))
        const parts = [
          el('div', { class: 'decision-res-head' },
            el('span', { class: 'decision-res-label' },
              el('span', { class: 'decision-n', text: String(o.n) }), el('span', { text: o.label }),
              (v.mine?.choices || []).includes(o.n) ? el('span', { class: 'decision-mine', text: t('panel.b.decision.yourPick') }) : null),
            el('span', { class: 'decision-res-count', text: o.votes ? t('panel.b.decision.votesShare', { count: o.votes, share: fmt.percent((Number(o.share) || 0) / 100) }) : t('panel.b.decision.votes', { count: 0 }) })),
          el('span', { class: 'decision-bar' }, bar),
          shown.length ? el('div', { class: 'decision-voters' }, ...shown.map(p => {
            const said = ballots.get(p.id)?.reason
            return el('div', { class: 'decision-voter' },
              el('b', { text: p.id === state.me?.id ? t('panel.b.nameMe', { name: p.name }) : p.name }),
              p.by === 'agent' ? el('span', { class: 'decision-agent', title: t('panel.b.decision.byAgentTitle', { agent: p.agent ? AGENT_SHORT[p.agent] || p.agent : 'Agent' }), text: t('panel.b.decision.byAgent') }) : null,
              said ? el('span', { class: 'decision-voter-reason', text: said }) : null)
          })) : null,
          people.length > 6 ? el('button', { type: 'button', class: 'decision-more', text: ui.open.has(key) ? t('panel.b.collapse') : t('panel.b.decision.morePeople', { count: people.length - 6 }), onclick: () => { flipIn(ui.open, key); renderDetail() } }) : null]
        // How it fell, with each option's picture beside its count.
        return o.image?.fileId
          ? el('div', { class: `decision-res has-thumb${lead ? ' lead' : ''}` }, decisionThumb(v, o, 'sm'), el('div', { class: 'decision-res-body' }, ...parts))
          : el('div', { class: `decision-res${lead ? ' lead' : ''}` }, ...parts)
      }))]
      const pending = v.pending || []
      const answered = (v.ballots || []).filter(b => b.state === 'replied' || b.state === 'declined')
      if (pending.length) {
        body.push(el('div', { class: 'decision-pending' }, el('b', { text: open ? t('panel.b.decision.notYet') : t('panel.b.decision.didNotVote') }), el('span', { text: someNames(pending, 12) })))
      }
      for (const b of answered) {
        body.push(el('div', { class: 'decision-pending' }, el('b', { text: b.state === 'replied' ? t('panel.b.decision.repliedInstead', { name: b.name }) : t('panel.b.decision.declined', { name: b.name }) }), b.note ? el('span', { text: t('panel.b.quote', { text: b.note }) }) : null))
      }
      if (v.canVote && voted) actions.push(el('button', { type: 'button', class: 'ghost', disabled: busy, text: t('panel.b.decision.changeVote'), onclick: () => { ui.editing = true; ui.picks = null; ui.reason = null; renderDetail() } }))
    } else {
      body = [el('div', { class: 'decision-options is-plain' }, ...(v.options || []).map(o => el('div', { class: `decision-opt is-plain${o.image?.fileId ? ' has-thumb' : ''}` },
        o.image?.fileId ? decisionThumb(v, o) : null,
        el('span', { class: 'decision-opt-main' },
          el('span', { class: 'decision-opt-label' }, el('span', { class: 'decision-n', text: String(o.n) }), el('span', { text: o.label })),
          o.note ? el('span', { class: 'decision-opt-note', text: o.note }) : null))))]
      if (!v.expected) progressKey = 'panel.b.decision.progressNotAsked'
    }

    if (v.isOwner && open && !ui.closing) {
      const later = v.nudgeAfter && +new Date(v.nudgeAfter) > Date.now()
      if (v.canNudge) actions.push(el('button', { type: 'button', class: 'ghost', disabled: busy || later, title: later ? t('panel.b.decision.nudgeLater', { time: decisionWhen(v.nudgeAfter) }) : t('panel.b.decision.nudgeTitle'), text: ui.busy === 'nudge' ? t('panel.b.decision.nudging') : later ? t('panel.b.decision.nudgedRecently') : t('panel.b.decision.nudge', { count: (v.ballots || []).filter(b => b.state === 'pending').length }), onclick: () => nudgeDecision(id) }))
      if (v.canClose) actions.push(el('button', { type: 'button', class: voting || v.pending?.length ? 'ghost' : 'primary', disabled: busy, text: t('panel.b.decision.close'), onclick: () => { ui.closing = true; renderDetail() } }))
    }
    if (v.isOwner && v.canConclude && !ui.closing) actions.push(el('button', { type: 'button', class: 'primary', disabled: busy, text: t('panel.b.decision.conclude'), onclick: () => { ui.closing = true; renderDetail() } }))

    let closeForm = null
    if (ui.closing && v.isOwner && (v.canClose || v.canConclude)) {
      const key = `${id}:conclusion`
      const box = el('textarea', { rows: '2', maxlength: String(DECISION_MAX.conclusion), placeholder: v.canClose ? t('panel.b.decision.conclusionOptional') : t('panel.b.decision.conclusionRequired'), 'data-decision-field': key })
      box.value = ui.conclusion
      box.addEventListener('input', () => { ui.conclusion = box.value })
      keepDecisionFocus(box, key)
      const left = (v.pending || []).length
      closeForm = el('div', { class: 'decision-close-form' },
        v.canClose && left ? el('div', { class: 'decision-note warn', text: t('panel.b.decision.closeWarn', { count: left }) }) : null,
        box,
        el('div', { class: 'decision-actions' },
          el('button', { type: 'button', class: 'ghost', disabled: busy, text: t('common.action.cancel'), onclick: () => { ui.closing = false; renderDetail() } }),
          el('button', { type: 'button', class: 'primary', disabled: busy, text: ui.busy === 'close' ? t('panel.b.decision.submitting') : v.canClose ? t('panel.b.decision.closeAndPublish') : t('panel.b.decision.publish'), onclick: () => closeDecision(id) })))
    }

    return el('div', { class: `decision-card${page ? ' is-page' : ''}${open ? '' : ' is-closed'}`, 'data-decision-id': id },
      top,
      el('h3', { class: 'decision-question', text: v.question }),
      detail, detailToggle, conclusion,
      ...body,
      el('div', { class: 'decision-foot' },
        el('span', { class: 'decision-progress', text: t(progressKey, { voted: v.voted || 0, total: v.total || 0 }) }),
        actions.length ? el('span', { class: 'decision-actions' }, ...actions) : null),
      closeForm)
  }

  const submitDecisionVote = guard(async id => {
    const v = decisionCache.get(id)?.view, ui = decisionUiOf(id)
    if (!v || ui.busy) return
    const picks = [...decisionPicks(v, ui)].sort((a, b) => a - b)
    if (!picks.length) return toast(v.multi ? t('panel.b.decision.pickAtLeastOne') : t('panel.b.decision.pickOne'), 'warn')
    const card = document.querySelector(`#message-detail [data-decision-id="${CSS.escape(id)}"] .decision-reason`)
    if (card) ui.reason = card.value
    const again = Boolean(v.mine?.choices?.length)
    ui.busy = 'vote'; renderDetail()
    let res
    try {
      res = await api(`decisions/${encodeURIComponent(id)}/vote`, { method: 'POST', body: { choices: picks, reason: String(ui.reason ?? v.mine?.reason ?? '').trim() } })
    } catch (error) {
      ui.busy = ''; renderDetail()
      if (error.code === 'DECISION_CLOSED') fetchDecision(id, { force: true })
      throw error
    }
    Object.assign(ui, { busy: '', editing: false, picks: null, reason: null })
    putDecision(decisionView(res))
    state.decisionVotedHere.add(id)
    state.decisionWaiting = state.decisionWaiting.filter(d => d.id !== id)
    toast(again ? t('panel.b.decision.voteChanged') : t('panel.b.decision.voted'))
    renderList(); renderDetail()
  })

  const nudgeDecision = guard(async id => {
    const ui = decisionUiOf(id)
    if (ui.busy) return
    ui.busy = 'nudge'; renderDetail()
    let res
    try { res = await api(`decisions/${encodeURIComponent(id)}/nudge`, { method: 'POST', body: {} }) } catch (error) {
      ui.busy = ''; renderDetail()
      if (error.status === 409 || error.status === 429) fetchDecision(id, { force: true })
      throw error
    }
    ui.busy = ''
    putDecision(decisionView(res))
    const nudged = res?.nudged || []
    toast(nudged.length ? t('panel.b.decision.nudged', { names: someNames(nudged, 6) }) : t('panel.b.decision.nudgedNone'))
    renderDetail()
  })

  const closeDecision = guard(async id => {
    const v = decisionCache.get(id)?.view, ui = decisionUiOf(id)
    if (!v || ui.busy) return
    const conclusion = ui.conclusion.trim()
    if (!v.canClose && !conclusion) return toast(t('panel.b.decision.conclusionNeeded'), 'warn')
    ui.busy = 'close'; renderDetail()
    let res
    try {
      res = await api(`decisions/${encodeURIComponent(id)}/close`, { method: 'POST', body: conclusion ? { conclusion } : {} })
    } catch (error) {
      ui.busy = ''; renderDetail()
      if (error.status === 409) fetchDecision(id, { force: true })
      throw error
    }
    Object.assign(ui, { busy: '', closing: false, conclusion: '' })
    putDecision(decisionView(res))
    toast(res?.pushed === false ? t('panel.b.decision.closedNotSent') : conclusion ? t('panel.b.decision.closedWithConclusion') : t('panel.b.decision.closedWithResult'))
    await loadMessages(true)
  })

  // Where a decision is: its card in the conversation on screen, its message in its group, or a page of its own.
  function goToDecision(id, { groupId = '' } = {}) {
    const here = document.querySelector(`#message-detail [data-decision-id="${CSS.escape(id)}"]`)?.closest('.timeline-item')
    if (here?.dataset.domId) return flashTimelineNode(here.dataset.domId)
    const v = decisionCache.get(id)?.view
    const gid = groupId || (v?.target === 'group' ? v.group?.id : '')
    const mid = v?.group?.messageId
    if (gid && state.groupsOn && state.groups.some(g => g.id === gid)) {
      return guard(async () => {
        await openGroup(gid)
        requestAnimationFrame(() => {
          if (mid && document.querySelector(`#message-detail [data-dom-id="gmsg:${CSS.escape(mid)}"] [data-decision-id]`)) flashTimelineNode(`gmsg:${mid}`)
          else openDecision(id)
        })
      })()
    }
    openDecision(id)
  }

  // The decision a link asked to open (#d=<number>, after a ticket as &d=<number>), kept for this tab only and taken once.
  const DECISION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
  const decisionInLink = hash => {
    const id = /[#&]d=([^&]*)/.exec(String(hash || ''))?.[1]?.toLowerCase() || ''
    return DECISION_ID.test(id) ? id : ''
  }
  const DECISION_TO_OPEN = 'dazi-open-decision'
  function rememberDecisionToOpen(id) {
    try { sessionStorage.setItem(DECISION_TO_OPEN, String(id).toLowerCase()) } catch { /* storage off: this load only */ }
  }
  function takeDecisionToOpen() {
    try {
      const id = sessionStorage.getItem(DECISION_TO_OPEN) || ''
      sessionStorage.removeItem(DECISION_TO_OPEN)
      return DECISION_ID.test(id) ? id : ''
    } catch { return '' }
  }

  function openDecision(id) {
    closeAgentMenu()
    state.readHold = null
    if (!$('messages').classList.contains('on')) show('messages')
    closeContextMenu()
    state.replyingKey = state.addingAssigneeKey = null
    state.current = `decision:${id}`
    $('app').classList.add('show-main')
    fetchDecision(id, { force: true })
    renderList(); renderDetail()
  }

  // A decision on a page of its own: one sent to several people, as the one who sent it follows it.
  function renderDecisionPage(box, tools, composerHost, themeBtn) {
    const id = state.current.slice(9)
    const isSwitch = state.detailTarget !== state.current
    state.detailTarget = state.current; state.composerTarget = ''
    composerHost.replaceChildren(); tools.replaceChildren(themeBtn)
    const v = decisionCache.get(id)?.view
    $('chat-title').textContent = t('panel.b.decision.title')
    $('chat-sub').textContent = v ? (v.state === 'closed' ? t('panel.b.decision.pill.closed') : t('panel.b.decision.progress', { voted: v.voted || 0, total: v.total || 0 })) : ''
    const origin = !v ? '' : v.target === 'group'
      ? t('panel.b.decision.origin.group', { group: v.group?.name || '', who: v.isOwner ? t('panel.b.decision.origin.me') : v.from?.name || '', time: when(v.createdAt) })
      : v.isOwner ? t('panel.b.decision.origin.mineToPeople', { count: Number(v.total) || 0, time: when(v.createdAt) })
        : t('panel.b.decision.origin.fromPerson', { name: v.from?.name || '', time: when(v.createdAt) })
    box.replaceChildren(el('div', { class: `task-detail decision-page${isSwitch ? ' view-enter' : ''}` },
      origin ? el('div', { class: 'chat-head-meta', text: origin }) : null,
      renderDecisionCard(id, { page: true })))
    if (isSwitch) box.scrollTop = 0
  }

  // In a conversation between two people: the decision as its card, on the side of whoever sent it.
  function renderDecisionTimelineItem(m, domId) {
    const incoming = isIncoming(m)
    const sender = incoming ? contactFor(m.fromId || `name:${m.from}`) : null
    const waiting = incoming && decisionNeedsMe(m.decision.id)
    return el('div', { class: `timeline-item msg-item decision-item${incoming ? '' : ' mine'}`, 'data-dom-id': domId, tabindex: '0' },
      incoming ? el('span', { class: 'msg-avatar', 'data-avatar-name': m.from || sender.realName || '' }, avatar(sender.avatar, 28)) : null,
      el('div', { class: 'msg-col' },
        el('div', { class: 'msg-meta' },
          waiting ? el('span', { class: 'state-dot' }) : null,
          incoming ? el('strong', { class: 'msg-author', text: sender.shown, title: sender.realName }) : null,
          el('span', { text: when(m.sentAt) }),
          el('span', { class: 'msg-status', text: [dmSentBy(m), incoming ? (waiting ? t('panel.b.decision.status.waiting') : t('panel.b.decision.title')) : t('panel.b.decision.status.sentTo', { name: m.to })].filter(Boolean).join(' · ') })),
        renderDecisionCard(m.decision.id, { fallback: m.body })))
  }

  // Under a reminder, a result or Dazi's word about a decision: one step to the decision itself.
  function renderDecisionLink(m, { groupId = '' } = {}) {
    const d = m?.decision
    if (!state.decisionsOn || !d?.id || decisionMain(m) || m.recalled) return null
    const label = d.nudge ? (!m.mine && decisionNeedsMe(d.id) ? t('panel.b.decision.link.vote') : t('panel.b.decision.link.view')) : t('panel.b.decision.link.result')
    return el('div', { class: `action-whisper${m.mine ? ' mine' : ''}` },
      el('button', { type: 'button', class: 'act-link', onclick: () => goToDecision(d.id, { groupId }) }, icon('vote', 13), el('span', { text: label })))
  }

  // ---- 发起决策：问题、2 到 10 个选项、单选还是多选、截止时间、背景 ----
  const blankOption = () => ({ label: '', note: '', noteOpen: false })
  const newDecisionDraft = (question = '') => ({ question, detail: '', detailOpen: false, options: [blankOption(), blankOption()], multi: false, due: 'none', customDue: '', request: null })
  // Times one click away. 今天 goes once the day's end is too near to be of use.
  function decisionDueChoices() {
    const now = new Date(), endToday = new Date(now); endToday.setHours(18, 0, 0, 0)
    const tomorrow = new Date(now); tomorrow.setDate(now.getDate() + 1); tomorrow.setHours(18, 0, 0, 0)
    const inThree = new Date(now); inThree.setDate(now.getDate() + 3); inThree.setHours(18, 0, 0, 0)
    return [['none', t('panel.b.decision.edit.dueNone')], ...(endToday - now > 30 * 60_000 ? [['today', fmt.dayTime(endToday)]] : []), ['tomorrow', fmt.dayTime(tomorrow)],
      ['three', fmt.dateTime(inThree)], ['custom', t('panel.b.decision.edit.dueCustom')]]
  }
  function decisionDueAt(draft) {
    const at = days => { const d = new Date(); d.setDate(d.getDate() + days); d.setHours(18, 0, 0, 0); return d }
    if (draft.due === 'today') return at(0)
    if (draft.due === 'tomorrow') return at(1)
    if (draft.due === 'three') return at(3)
    if (draft.due === 'custom') { const d = new Date(draft.customDue); return +d ? d : null }
    return null
  }
  const localInputTime = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  // What goes to the server, or the one thing still missing, said plainly.
  function decisionPayload(draft) {
    const question = draft.question.trim()
    if (!question) throw new Error(t('panel.b.decision.edit.questionNeeded'))
    const written = draft.options.map(o => ({ label: o.label.trim(), note: o.note.trim(), image: o.image || null }))
    if (written.some(o => o.image?.uploading)) throw new Error(t('panel.b.decision.edit.imageUploading'))
    const nameless = written.findIndex(o => o.image && !o.label)
    if (nameless >= 0) throw new Error(t('panel.b.decision.edit.imageNeedsLabel', { n: nameless + 1 }))
    const options = written.filter(o => o.label)
    if (options.length < 2) throw new Error(t('panel.b.decision.edit.twoOptions'))
    const seen = new Set()
    for (const o of options) {
      if (seen.has(o.label.toLowerCase())) throw new Error(t('panel.b.decision.edit.duplicate', { label: o.label }))
      seen.add(o.label.toLowerCase())
    }
    const due = decisionDueAt(draft)
    if (draft.due === 'custom' && !due) throw new Error(t('panel.b.decision.edit.dueNeeded'))
    if (due && +due < Date.now() + 5 * 60_000) throw new Error(t('panel.b.decision.edit.duePast'))
    if (due && +due > Date.now() + 30 * 86400_000) throw new Error(t('panel.b.decision.edit.dueTooFar'))
    return { question, ...(draft.detail.trim() ? { detail: draft.detail.trim() } : {}),
      options: options.map(o => ({ label: o.label, ...(o.note ? { note: o.note } : {}), ...(o.image?.fileId ? { image: { fileId: o.image.fileId } } : {}) })),
      multi: Boolean(draft.multi), ...(due ? { dueAt: due.toISOString() } : {}) }
  }
  function renderDecisionEditor(host, draft) {
    const redraw = focus => {
      renderDecisionEditor(host, draft)
      if (focus) requestAnimationFrame(() => host.querySelector(focus)?.focus())
    }
    const field = (label, ...kids) => el('div', { class: 'field' }, el('span', { class: 'field-label', text: label }), ...kids)
    const question = el('input', { class: 'decision-edit-question', maxlength: String(DECISION_MAX.question), placeholder: t('panel.b.decision.edit.questionPlaceholder'), autocomplete: 'off' })
    question.value = draft.question
    question.addEventListener('input', () => { draft.question = question.value })
    const rows = draft.options.map((o, i) => {
      const label = el('input', { maxlength: String(DECISION_MAX.label), placeholder: t('panel.b.decision.edit.option', { n: i + 1 }), autocomplete: 'off', 'data-option': String(i) })
      label.value = o.label
      label.addEventListener('input', () => { o.label = label.value })
      label.addEventListener('keydown', e => {
        if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return
        e.preventDefault()
        if (i < draft.options.length - 1) return host.querySelector(`[data-option="${i + 1}"]`)?.focus()
        if (draft.options.length < DECISION_MAX.options) { draft.options.push(blankOption()); redraw(`[data-option="${i + 1}"]`) }
      })
      const note = o.noteOpen ? el('input', { class: 'decision-edit-note', maxlength: String(DECISION_MAX.note), placeholder: t('panel.b.decision.edit.notePlaceholder'), autocomplete: 'off', 'data-option-note': String(i) }) : null
      if (note) { note.value = o.note; note.addEventListener('input', () => { o.note = note.value }) }
      // One picture an option, picked from this machine; it goes up at once, and the decision names it when sent.
      const pickImage = () => {
        const input = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', hidden: '', 'data-option-file': String(i) })
        input.addEventListener('change', () => { const file = input.files?.[0]; input.remove(); if (file) attachDecisionImage(o, file, redraw) })
        host.append(input)
        input.click()
      }
      const image = o.image
        ? el('span', { class: `decision-edit-img${o.image.uploading ? ' is-busy' : ''}` },
            el('img', { src: o.image.localUrl || '', alt: t('panel.b.decision.edit.imageAlt', { n: i + 1 }), title: t('panel.b.decision.image.view'), onclick: () => openImageLightbox({ localUrl: o.image.localUrl, fileName: o.image.fileName }) }),
            o.image.uploading ? el('span', { class: 'decision-edit-img-state', text: t('panel.b.decision.edit.uploading') }) : null,
            el('button', { type: 'button', class: 'decision-edit-img-x', 'aria-label': t('panel.b.decision.edit.removeImage', { n: i + 1 }), title: t('panel.b.decision.edit.removeImageTitle'),
              onclick: () => { if (o.image?.localUrl) URL.revokeObjectURL(o.image.localUrl); o.image = null; redraw() } }, icon('x', 10)))
        : el('button', { type: 'button', class: 'meta-link', text: t('panel.b.decision.edit.addImage'), 'data-option-image': String(i), onclick: pickImage })
      return el('div', { class: 'decision-edit-row' },
        el('span', { class: 'decision-edit-n', text: String(i + 1) }),
        label,
        el('span', { class: 'decision-edit-tools' },
          image,
          o.noteOpen ? null : el('button', { type: 'button', class: 'meta-link', text: t('panel.b.decision.edit.addNote'), onclick: () => { o.noteOpen = true; redraw(`[data-option-note="${i}"]`) } }),
          draft.options.length > 2 ? el('button', { type: 'button', class: 'icon-btn decision-edit-x', 'aria-label': t('panel.b.decision.edit.removeOption', { n: i + 1 }), title: t('panel.b.decision.edit.removeOptionTitle'),
            onclick: () => { const [gone] = draft.options.splice(i, 1); if (gone?.image?.localUrl) URL.revokeObjectURL(gone.image.localUrl); redraw() } }, icon('x', 13)) : null),
        note)
    })
    const add = draft.options.length < DECISION_MAX.options
      ? el('button', { type: 'button', class: 'decision-edit-add', onclick: () => { draft.options.push(blankOption()); redraw(`[data-option="${draft.options.length - 1}"]`) } }, icon('plus', 13), el('span', { text: t('panel.b.decision.edit.addOption') }))
      : el('div', { class: 'decision-note', text: t('panel.b.decision.edit.maxOptions', { max: DECISION_MAX.options }) })
    const pick = el('div', { class: 'seg' }, ...[[false, t('panel.b.decision.edit.single')], [true, t('panel.b.decision.edit.multi')]].map(([multi, text]) => el('button', { type: 'button', text, 'aria-pressed': String(draft.multi === multi), onclick: () => { draft.multi = multi; redraw() } })))
    const custom = draft.due === 'custom' ? el('input', { type: 'datetime-local', class: 'decision-edit-due', min: localInputTime(new Date(Date.now() + 10 * 60_000)) }) : null
    if (custom) { custom.value = draft.customDue; custom.addEventListener('input', () => { draft.customDue = custom.value }) }
    const choices = decisionDueChoices()
    if (!choices.some(([key]) => key === draft.due)) draft.due = 'none'
    const due = el('div', { class: 'decision-chips' }, ...choices.map(([key, text]) => el('button', { type: 'button', class: 'dept-pill', text, 'aria-pressed': String(draft.due === key), onclick: () => { draft.due = key; redraw(key === 'custom' ? '.decision-edit-due' : '') } })))
    let detail
    if (draft.detailOpen) {
      detail = el('textarea', { class: 'decision-edit-detail', rows: '3', maxlength: String(DECISION_MAX.detail), placeholder: t('panel.b.decision.edit.detailPlaceholder') })
      detail.value = draft.detail
      detail.addEventListener('input', () => { draft.detail = detail.value })
    }
    host.replaceChildren(
      field(t('panel.b.decision.edit.question'), question),
      field(t('panel.b.decision.edit.options'), el('div', { class: 'decision-edit-opts' }, ...rows, add)),
      field(t('panel.b.decision.edit.howToPick'), pick),
      field(t('panel.b.decision.edit.due'), due, custom),
      draft.detailOpen ? field(t('panel.b.decision.edit.detail'), detail) : el('button', { type: 'button', class: 'decision-edit-add', onclick: () => { draft.detailOpen = true; redraw('.decision-edit-detail') } }, icon('plus', 13), el('span', { text: t('panel.b.decision.edit.addDetail') })))
  }

  async function sendDecision(draft, target) {
    const payload = decisionPayload(draft)
    const body = { ...payload, ...(target.kind === 'group' ? { group: target.id } : { to: target.people.map(p => (String(p.id || '').startsWith('name:') || !p.id ? p.name : p.id)) }) }
    draft.request = resolveRequestId(draft.request, JSON.stringify(body))
    const res = await api('decisions', { method: 'POST', body: { ...body, requestId: draft.request.requestId } })
    putDecision(decisionView(res))
    return res
  }
  // After it went out: where it can be seen. In a group or with one person, the conversation it went to; sent to several
  // people, the decision's own page.
  async function afterDecisionSent(res, target) {
    const view = decisionView(res)
    try {
      await loadMessages(true)
      if (target.kind === 'group') { await openGroup(target.id); requestAnimationFrame(() => scrollToBottom(true)); return }
      if (target.people.length === 1 && target.people[0].id && !String(target.people[0].id).startsWith('name:')) {
        await openConversation(target.people[0].id); requestAnimationFrame(() => scrollToBottom(true)); return
      }
      if (view?.id) openDecision(view.id)
    } catch (error) {
      if (error instanceof Expired) return gate(t('panel.b.sessionExpired'))
      toast(t('panel.b.decision.sentRefreshLater'), 'warn')
    }
  }

  // The dialog opened from a conversation's input box: to that group, or to that person.
  let decisionDialog = null
  function syncDecisionDialog() {
    const busy = Boolean(decisionDialog?.busy)
    $('decision-dialog-send').disabled = busy
    $('decision-dialog-send').textContent = busy ? t('panel.b.decision.dialog.sending') : t('panel.b.decision.dialog.send')
  }
  // Whom it goes to, said in the dialog's head.
  function syncDecisionDialogTarget() {
    const target = decisionDialog?.target
    if (!target) return
    $('decision-dialog-target').textContent = target.kind === 'group'
      ? t('panel.b.decision.dialog.toGroup', { name: target.name })
      : t('panel.b.decision.dialog.toPeople', { names: nameList(target.people.map(p => p.name)) })
  }
  function openDecisionDialog(target, { question = '', onSent = null } = {}) {
    if (!state.decisionsStart) return toast(t('panel.b.decision.dialog.notOpen'), 'warn')
    decisionDialog = { target, draft: newDecisionDraft(question), busy: false, onSent }
    syncDecisionDialogTarget()
    renderDecisionEditor($('decision-dialog-fields'), decisionDialog.draft)
    syncDecisionDialog()
    $('decision-dialog').showModal()
    requestAnimationFrame(() => $('decision-dialog-fields').querySelector(question ? '[data-option="0"]' : '.decision-edit-question')?.focus())
  }
  // The dialog keeps its own drawing while it is open: in another language it is drawn again from its draft.
  I18N.onChange(() => {
    if (!decisionDialog || !$('decision-dialog').open) return
    syncDecisionDialogTarget()
    renderDecisionEditor($('decision-dialog-fields'), decisionDialog.draft)
    syncDecisionDialog()
  })
  const submitDecisionDialog = guard(async () => {
    const s = decisionDialog
    if (!s || s.busy) return
    try { decisionPayload(s.draft) } catch (error) { return toast(error.message, 'warn') }
    s.busy = true; syncDecisionDialog()
    let res
    try { res = await sendDecision(s.draft, s.target) } finally { s.busy = false; syncDecisionDialog() }
    decisionDialog = null
    $('decision-dialog').close()
    s.onSent?.()
    toast(t('panel.b.decision.sent'))
    await afterDecisionSent(res, s.target)
  })
  // From 发起协同, with 性质 set to 决策: to the people picked there.
  async function submitDecisionDraft(d) {
    if (d.departments.length) return toast(t('panel.b.decision.dialog.noDepartments'), 'warn')
    if (!d.people.length) return toast(t('panel.b.decision.dialog.pickPeople'), 'warn')
    try { decisionPayload(d.decision) } catch (error) { return toast(error.message, 'warn') }
    const target = { kind: 'people', people: d.people }
    state.dialogSubmitting = true
    redrawDraft()
    let res
    try { res = await sendDecision(d.decision, target) } finally { state.dialogSubmitting = false; redrawDraft() }
    $('new-message-dialog').close()
    show('messages')
    toast(t('panel.b.decision.sent'))
    await afterDecisionSent(res, target)
  }
  $('decision-dialog-close').replaceChildren(icon('x', 17))
  $('decision-dialog-close').addEventListener('click', () => $('decision-dialog').close())
  $('decision-dialog-cancel').addEventListener('click', () => $('decision-dialog').close())
  $('decision-dialog-send').addEventListener('click', () => submitDecisionDialog())
  $('decision-dialog').addEventListener('close', () => { if (!decisionDialog?.busy) decisionDialog = null })

  // What a person pastes to their own AI for a private message, in the language they read the panel in; the message's
  // number is the same in both.
  function buildDmPrompt(m, extra = '', isPeer = false) {
    const cleanExtra = String(extra || '').trim()
    if (isPeer) {
      const outcome = m.outcomeNote ? t('panel.b.quote', { text: m.outcomeNote.replace(/\s+/g, ' ').slice(0, 60) }) : (m.outcome === 'done' ? t('panel.b.prompt.dm.done') : t('panel.b.prompt.dm.declined'))
      return cleanExtra ? t('panel.b.prompt.dm.peerWithNote', { id: m.id, name: m.to, outcome, note: cleanExtra }) : t('panel.b.prompt.dm.peer', { id: m.id, name: m.to, outcome })
    }
    // The words the Skill itself tells people to say (“处理搭子消息 <编号>”), so every client takes them the same way.
    return cleanExtra ? t('panel.b.prompt.dm.handleWithNote', { id: m.id, note: cleanExtra }) : t('panel.b.prompt.dm.handle', { id: m.id })
  }
