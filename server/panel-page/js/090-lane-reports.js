  function loadAppSender(appId) {
    const prior = state.appSenders.get(appId)
    state.appSenders.set(appId, { replies: Boolean(prior?.replies), at: Date.now() })
    api(`app-senders/${encodeURIComponent(appId)}`).then(found => {
      const replies = Boolean(found?.app?.replies)
      state.appSenders.set(appId, { replies, at: Date.now() })
      // The conversation with an app is person:app:<id>; drawn again so the reply box comes up as soon as it is known.
      if (replies !== Boolean(prior?.replies) && state.current === `person:app:${appId}`) renderDetail()
    }).catch(() => {})
  }
  // Writing to an app: words and files (third batch), never entries of 搭子 (an app is not a person to share them
  // with). Files go up as they do for any message (picked, dropped, pasted) and the app is given each one's name and
  // an address to fetch it by. Enter sends, Shift+Enter breaks the line.
  function renderAppComposer(contact, appId) {
    const key = `app:${appId}`
    state.appTrays ||= new Map()
    if (!state.appTrays.has(key)) state.appTrays.set(key, newTray())
    const tray = state.appTrays.get(key)
    const input = el('textarea', { rows: '1', maxlength: '4000', placeholder: t('panel.b.appChat.placeholder', { name: contact.shown }), 'aria-label': t('panel.b.appChat.label', { name: contact.shown }) })
    input.value = state.appDrafts.get(key) || ''
    const fit = () => { input.rows = Math.min(6, Math.max(1, input.value.split('\n').length)) }
    const button = el('button', { type: 'button', class: 'primary', text: t('common.action.send') })
    const tags = el('div', { class: 'composer-attachments app-composer-files' })
    const picker = el('input', { type: 'file', multiple: true, hidden: true })
    const attach = el('button', { type: 'button', class: 'inline-plus-btn', title: t('panel.c.apps.fileButton'), 'aria-label': t('panel.c.apps.fileButton'), onclick: () => picker.click() }, icon('plus', 15))
    const syncTray = () => {
      tags.replaceChildren(...tray.files.map(f => renderTrayFileTag(f, { onRemove: () => {
        f.xhr?.abort()
        if (f.previewUrl && !f.cachedGlobally) { try { URL.revokeObjectURL(f.previewUrl) } catch { /* ignore */ } }
        tray.files = tray.files.filter(x => x !== f)
        syncTray()
      } })))
      button.disabled = Boolean(tray.sending) || trayBusy(tray)
    }
    tray.redraw = () => { if (tags.isConnected) syncTray(); else renderDetail() }
    const take = list => { addLocalFiles(tray, list, tray.redraw); syncTray() }
    picker.addEventListener('change', () => { take(picker.files); picker.value = '' })
    input.addEventListener('paste', e => {
      const pasted = pastedFiles(e)
      if (pasted.length) { e.preventDefault(); addLocalFiles(tray, pasted, tray.redraw, { fromPaste: true }); syncTray() }
    })
    const send = guard(async () => {
      const text = input.value.trim()
      if (trayBusy(tray)) return toast(t('panel.c.compose.uploading'), 'warn')
      if (trayFailed(tray)) return toast(t('panel.c.compose.uploadFailed'), 'warn')
      const ready = tray.files.filter(f => f.state === 'ready' && f.fileId)
      if ((!text && !ready.length) || button.disabled) return
      tray.sending = true; button.disabled = true
      try {
        const sent = await api('messages', { method: 'POST', body: { to: key, body: text, ...(ready.length ? { files: ready.map(f => f.fileId) } : {}) } })
        if ((state.appDrafts.get(key) || '').trim() === text) { state.appDrafts.delete(key); input.value = ''; fit() }
        tray.files = tray.files.filter(f => !ready.includes(f))
        state.sent.unshift(sent)
        renderList(); renderDetail()
      } finally {
        tray.sending = false; button.disabled = false
        tray.redraw?.()
      }
    })
    input.addEventListener('input', () => { state.appDrafts.set(key, input.value); fit() })
    input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send() } })
    button.addEventListener('click', send)
    fit()
    syncTray()
    const box = el('div', { class: 'app-composer' }, attach, picker, el('div', { class: 'app-composer-main' }, tags, input), button)
    // Files dropped anywhere on the conversation go up for this reply (the conversation pane asks for it below).
    state.appDrop = { node: box, take }
    return box
  }

  let forwardCloseTimer = 0
  function hasInteractiveCard(card) {
    if (!card || typeof card !== 'object') return false
    try {
      const s = JSON.stringify(card)
      return /"action"\s*:\s*"(?:callback|ai)"/.test(s) || s.includes('"callback"')
    } catch { return false }
  }

  // 转发入口的规矩（和服务端 getForwardSource 一一对应，改一边要改另一边）：
  // 返回 null 不放入口（系统通知、拍一拍、催办、已撤回、还没发出去的，本身没有可转的内容）；
  // 返回 { reason: '' } 能转；返回 { reason: '……' } 入口照样在，点了说明为什么这条转不了。
  // 任务原消息、被对方标过「处理中」或已了结的消息、AI 发的消息都能转：转过去的只是正文、AI 背景和附件。
  const FORWARD_WHY = {
    get thread() { return t('panel.a.forward.thread') },
    get duty() { return t('panel.a.forward.duty') },
    get decision() { return t('panel.a.forward.decision') },
    get app() { return t('panel.a.forward.app') },
    get card() { return t('panel.a.forward.buttons') },
  }
  function forwardWhyNot(m) {
    if (m.marks?.duty) return FORWARD_WHY.duty
    if (m.decision) return FORWARD_WHY.decision
    if (m.fromApp || m.seatCall) return FORWARD_WHY.app
    if (hasInteractiveCard(m.card)) return FORWARD_WHY.card
    return ''
  }
  function dmForwardGate(m) {
    if (!m || !m.id || m.localState || m.info || m.pat) return null
    if (m.fromId === 'system' || m.fromId === 'dazi-system' || m.fromId === 'dazi') return null
    if (m.discussionPost) return { reason: FORWARD_WHY.thread }
    return { reason: forwardWhyNot(m) }
  }
  function groupForwardGate(group, m) {
    if (!group || !m || !m.id || m.recalled || m.localState) return null
    if (!['message', 'task'].includes(m.kind)) return null
    if (isSystemMsg(m) || m.pat || m.nudge || m.goalEvent || m.conflict) return null
    if (m.discussionPost || (m.kind !== 'task' && String(m.thread || '').startsWith('task:'))) return { reason: FORWARD_WHY.thread }
    return { reason: forwardWhyNot(m) }
  }
  function forwardEntryRun(gate, source) {
    return () => { if (gate.reason) toast(gate.reason, 'warn'); else openForwardModal(source) }
  }

  function renderForwardSurface(m, { actKey = '', isGroup = false, groupId = '', onAi = null } = {}) {
    const fw = m?.forward
    if (!fw || typeof fw !== 'object') return null
    const noteText = String(fw.note || '').trim()
    const origRaw = String(fw.originalBody || '')
    const parsedOrig = parseMessageLayers(origRaw)
    const origQuoteWho = parsedOrig.quoteWho
    const origQuoteText = parsedOrig.quoteText
    const origHuman = parsedOrig.humanBody
    const origAi = parsedOrig.aiContext
    const origCard = fw.originalCard && typeof fw.originalCard === 'object' ? fw.originalCard : null
    const replyQuote = fw.replyQuote && typeof fw.replyQuote === 'object' ? fw.replyQuote : null
    const origTime = fw.originSentAt ? when(fw.originSentAt) : ''
    const omitted = Array.isArray(fw.omittedAttachments) ? fw.omittedAttachments : []
    const frag = document.createDocumentFragment()
    if (noteText) {
      frag.append(el('div', { class: 'forward-note-block' }, renderChatBody(noteText, { messageId: m.id, attachments: [], isGroup, groupId, onAi })))
    }
    const card = el('div', { class: 'forward-card' },
      el('div', { class: 'forward-card-head' },
        el('span', { class: 'forward-card-origin', text: t('panel.a.forward.from', { name: fw.originAuthorName || t('panel.a.forward.person') }) + (origTime ? " · " + origTime : "") }),
        el('span', { class: 'forward-card-by', text: t('panel.a.forward.by', { name: fw.forwardedByName || m.from || t('panel.a.forward.person') }) })),
      replyQuote ? renderQuoteBlock(replyQuote.authorName || t('panel.a.forward.quote'), replyQuote.body || '') : null,
      origQuoteWho ? renderQuoteBlock(origQuoteWho, origQuoteText) : null,
      origCard
        ? el('div', { class: 'forward-card-body' }, renderCard(origCard, { messageId: m.id, attachments: m.attachments, isGroup, groupId }))
        : (origHuman ? el('div', { class: 'forward-card-body' }, renderChatBody(origHuman, { messageId: m.id, attachments: m.attachments, isGroup, groupId })) : null),
      origAi ? renderAiAppendixBlock(origAi, `${actKey || m.id}:fwd`) : null,
      omitted.length ? el('div', { class: 'forward-card-omitted', text: t('panel.a.forward.omitted', { n: omitted.length, list: omitted.map(x => x.title || t('panel.a.forward.attachment')).join(', ') }) }) : null)
    frag.append(card)
    return frag
  }

  function closeForwardModal({ animate = false, force = false } = {}) {
    const prev = state.forwardModal
    if (prev?.submitting && !force) return
    const triggerEl = prev?.triggerEl || null
    state.forwardModal = null
    clearTimeout(forwardCloseTimer)
    forwardCloseTimer = 0
    const veil = $('forward-modal')
    if (!veil) return
    const restoreFocus = () => {
      if (triggerEl && typeof triggerEl.focus === 'function' && document.contains(triggerEl)) {
        try { triggerEl.focus({ preventScroll: true }) } catch { /* ignore */ }
      }
    }
    if (animate && !veil.hidden && veil.getAnimations?.().length) {
      veil.classList.add('is-closing')
      veil.inert = true
      if (veil.contains(document.activeElement)) { try { document.activeElement.blur() } catch { /* ignore */ } }
      restoreFocus()
      forwardCloseTimer = setTimeout(() => {
        forwardCloseTimer = 0
        veil.classList.remove('is-closing')
        veil.inert = false
        veil.hidden = true
        veil.querySelector('.forward-modal-panel')?.replaceChildren()
      }, 140)
      return
    }
    veil.classList.remove('is-closing')
    veil.inert = false
    veil.hidden = true
    veil.querySelector('.forward-modal-panel')?.replaceChildren()
    restoreFocus()
  }

  function collectForwardCandidates(tab, queryText) {
    const q = String(queryText || '').trim().toLowerCase()
    if (tab === 'group') {
      return (state.groups || [])
        .filter(g => g && !g.archived && g.kind !== 'duty' && canWriteGroup(g))
        .filter(g => !q || String(g.name || '').toLowerCase().includes(q))
        .map(g => ({ id: g.id, name: g.name || t('panel.a.forward.group'), sub: g.memberCount ? t('panel.a.forward.members', { n: g.memberCount }) : '', targetType: 'group' }))
    }
    const { people } = forwardPeopleIndex()
    const dept = state.forwardModal?.dept || ''
    return people
      .filter(p => !dept || p.deptIds.includes(dept))
      .filter(p => !q || String(p.name || '').toLowerCase().includes(q))
  }

  // 转发弹窗「同事」页的人和部门：通讯录里的人带上所在部门（一个人可以在几个部门），
  // 只在来往消息里出现过、通讯录里没有的人也收进来，只在「全部同事」里看得到。
  // 重名的人 sameName 为真，名字后面带上部门好分清。
  function forwardPeopleIndex() {
    const map = new Map()
    const usable = id => id && id !== state.me?.id && id !== 'self' && !String(id).startsWith('app:') && !String(id).startsWith('bot:')
    const addPerson = (id, name, deptId = '', deptName = '') => {
      if (!usable(id)) return
      if (!map.has(id)) map.set(id, { id, name: name || id, targetType: 'user', deptIds: [], deptNames: [] })
      const person = map.get(id)
      if (deptId && !person.deptIds.includes(deptId)) { person.deptIds.push(deptId); person.deptNames.push(deptName) }
    }
    const all = state.directory?.departments || []
    const byId = new Map(all.map(d => [d.id, d]))
    const pathOf = d => {
      const names = [], walked = new Set()
      for (let cur = d; cur && !walked.has(cur.id); cur = byId.get(cur.parentId)) { walked.add(cur.id); names.unshift(cur.name || '') }
      return names.filter(Boolean).join(' / ')
    }
    const nameCount = new Map()
    for (const d of all) nameCount.set(d.name, (nameCount.get(d.name) || 0) + 1)
    const depts = []
    for (const d of all) {
      const label = nameCount.get(d.name) > 1 ? pathOf(d) : (d.name || t('panel.a.forward.dept'))
      let count = 0
      for (const p of d.members || []) { if (usable(p.id)) count += 1; addPerson(p.id, p.name, d.id, label) }
      if (count) depts.push({ id: d.id, name: label, path: pathOf(d), count })
    }
    for (const p of state.directory?.ungrouped || []) addPerson(p.id, p.name)
    for (const p of state.forwardModal?.found || []) addPerson(p.id, p.name)
    for (const m of [...(state.inbox || []), ...(state.sent || [])]) {
      if (m.fromId && m.fromId !== state.me?.id) addPerson(m.fromId, m.from)
      if (m.toId && m.toId !== state.me?.id) addPerson(m.toId, m.to)
    }
    const people = [...map.values()]
    const seen = new Map()
    for (const p of people) seen.set(p.name, (seen.get(p.name) || 0) + 1)
    for (const p of people) {
      p.sameName = seen.get(p.name) > 1
      p.dept = p.deptNames.join('、')
    }
    return { people, depts }
  }

  // 通讯录一次只给有部门的人和最近登录的一批账号：搜姓名时再问一次服务端，名单之外的同事也找得到。
  // 搜到的人记在 fm.found 里（按编号去重，换搜索词不清掉，免得已选的人从名单里消失）。
  function searchForwardPeople(fm) {
    clearTimeout(fm.searchTimer)
    const q = String(fm.query || '').trim()
    if (fm.tab !== 'user' || !q) return
    fm.searchTimer = setTimeout(async () => {
      let people = []
      fm.searchFailed = false
      try { people = (await api(`people?q=${encodeURIComponent(q)}`)).people || [] }
      catch {
        // 没问到服务端：本地名单照常显示，名单是空的时候说明是没搜成，不说成查无此人。
        if (state.forwardModal === fm && String(fm.query || '').trim() === q) { fm.searchFailed = true; syncForwardTargets() }
        return
      }
      if (state.forwardModal !== fm) return
      const known = new Set((fm.found || []).map(p => p.id))
      fm.found = [...(fm.found || []), ...people.filter(p => p?.id && !known.has(p.id)).map(p => ({ id: p.id, name: p.name }))]
      if (String(fm.query || '').trim() === q) syncForwardTargets()
    }, 220)
  }
