  // ---- 私聊按人翻历史 ----
  // 收件、发件列表各只有最近 100 条，不分人。打开一个私聊时按人取最近一页，滚到顶再往前翻，做法照群聊主窗的
  // loadOlderGroupMessages（js/160-sync.js）。每个私聊一份 { rows, from, hasMore, loaded }：
  // from 是已经连着取到的最早位置，比它更早的先不画（列表里零星有几条，中间会缺话），翻到了再接上。
  const DM_HISTORY_PAGE = 50
  // 只有名字、没有编号的对方取不了。自己、同事、应用和机器人都行。
  const canFetchDmHistory = pid => Boolean(pid) && !pid.startsWith('name:')
  // 同一毫秒里的几条再按编号排，和服务端翻页的次序一致。
  const compareDm = (a, b) => (+new Date(a.sentAt) - +new Date(b.sentAt)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  const inDmRange = (h, m) => !h?.loaded || !h.hasMore || compareDm(m, h.from) >= 0
  const openDmPeer = () => state.current?.startsWith('person:') ? state.current.slice(7) : ''
  const dmWindowIds = () => new Set([...state.inbox, ...state.sent].map(m => m.id))

  // 为打开的私聊补进收件、发件列表的那些条（列表本来没有的），换会话时拿走。
  const dmFilledIds = new Set()
  let dmFilledPeer = ''
  // 收件、发件两张列表都还完整的最早位置：比它新的，和谁的都在列表里。
  let dmWindowFrom = null
  // 本机刚改过的消息（已读、表情、回报）：比这次改动更早发出的请求，带回的旧样子不覆盖它。
  let dmChange = 0
  const dmChangedAt = new Map()

  function noteDmChange(id, merge) {
    dmChangedAt.set(id, ++dmChange)
    for (const h of state.dmHistory.values()) if (h.rows.has(id)) h.rows.set(id, merge(h.rows.get(id)))
  }

  function dropDmHistoryRow(id) {
    for (const h of state.dmHistory.values()) h.rows.delete(id)
  }

  // 列表里属于这个私聊、又在已取范围里的，记进它的历史：之后被新消息挤出列表也还在。
  // 离开过、取来的已经不全的（peerHistoryLoaded 没有它）不记：列表里的和以前翻的中间可能缺一段。
  function absorbDmHistory(pid) {
    const h = state.dmHistory.get(pid)
    if (!h?.loaded || !state.peerHistoryLoaded.has(pid)) return
    for (const m of allDmMessages()) if (dmConvId(m) === pid && !m.localState && inDmRange(h, m)) h.rows.set(m.id, m)
  }

  function unfillDmHistory() {
    if (!dmFilledIds.size) return
    state.inbox = state.inbox.filter(m => !dmFilledIds.has(m.id))
    state.sent = state.sent.filter(m => !dmFilledIds.has(m.id))
    dmFilledIds.clear()
  }

  function fillDmHistory(pid) {
    if (dmFilledIds.size && dmFilledPeer !== pid) state.peerHistoryLoaded.delete(dmFilledPeer)
    unfillDmHistory()
    dmFilledPeer = pid
    const known = dmWindowIds()
    const extra = [...(state.dmHistory.get(pid)?.rows.values() || [])].filter(m => !known.has(m.id) && !state.prunedDmIds.has(m.id))
    for (const m of extra) dmFilledIds.add(m.id)
    state.inbox = [...state.inbox, ...extra.filter(isIncoming).filter(m => !m.toSelf)]
    state.sent = [...state.sent, ...extra.filter(m => m.mine || m.toSelf)]
  }

  // 收件、发件列表整个换新以后：打开着的私聊，已经翻出来的接回去。
  function refillDmHistory(inbox, sent) {
    dmFilledIds.clear()
    const oldest = [inbox.at(-1), sent.at(-1)].filter(Boolean).map(m => +new Date(m.sentAt))
    // 正好在边上那一毫秒的可能没给全，从下一毫秒算起。
    dmWindowFrom = oldest.length ? { sentAt: Math.max(...oldest) + 1, id: '0' } : null
    if (openDmPeer()) fillDmHistory(openDmPeer())
  }

  const fetchDmPage = (pid, before) => api(`messages/peer/${encodeURIComponent(pid)}?limit=${DM_HISTORY_PAGE}` +
    (before ? `&before=${+new Date(before.sentAt)}_${encodeURIComponent(before.id)}` : ''))

  // 取这个人最近的一页，和已经翻出来的接上。撤回、删掉的随之拿走。
  async function syncDmHistory(pid) {
    if (!canFetchDmHistory(pid)) return
    if (!state.dmHistory.has(pid)) state.dmHistory.set(pid, { rows: new Map(), from: null, hasMore: false, loaded: false, loading: null, syncing: 0, asked: 0, taken: 0, marks: 0 })
    const h = state.dmHistory.get(pid), ask = ++h.asked, change = dmChange, marks = h.marks, wasFull = state.peerHistoryLoaded.has(pid)
    h.syncing++
    let page
    try { page = await fetchDmPage(pid) } finally { h.syncing-- }
    // 退出登录后才回来的、比后一次还晚回来的，都不要。
    if (state.dmHistory.get(pid) !== h || ask < h.taken) return
    h.taken = ask
    const latest = page.messages
    const oldest = latest.at(-1)
    const newest = [...h.rows.values()].reduce((a, b) => a && compareDm(a, b) > 0 ? a : b, null)
    const local = new Map([...h.rows].filter(([id]) => (dmChangedAt.get(id) || 0) > change))
    if (h.loaded && page.hasMore && oldest && newest && compareDm(oldest, newest) <= 0) {
      const known = new Set([...latest.map(m => m.id), ...[...dmWindowIds()].filter(id => !dmFilledIds.has(id))])
      for (const [id, m] of h.rows) if (!known.has(id) && compareDm(m, oldest) >= 0) h.rows.delete(id)
    } else {
      // 头一次取、整个会话就这一页，或离开太久和以前翻的接不上：从这一页重新算起。
      h.rows = new Map()
      h.hasMore = page.hasMore
      h.from = oldest || null
      if (h.hasMore && dmWindowFrom && h.from && compareDm(dmWindowFrom, h.from) < 0) h.from = dmWindowFrom
    }
    for (const m of latest) if (!state.prunedDmIds.has(m.id)) h.rows.set(m.id, local.get(m.id) || m)
    h.loaded = true
    // 等的时候切走了：不算取全，下次打开重新取。
    if (openDmPeer() !== pid) return
    // 请求在路上时被判为不全的（原来算全、或途中别的请求刚标过全，现在标记没了），不因为这份早先要的又算全：下次点开照样重取。
    if (state.peerHistoryLoaded.has(pid) || (!wasFull && h.marks === marks)) { state.peerHistoryLoaded.add(pid); h.marks++ }
    unfillDmHistory()
    absorbDmHistory(pid)
    fillDmHistory(pid)
  }

  // 往前翻一页。同时来的几次共用一个请求。
  function loadOlderDmPage(pid) {
    const h = state.dmHistory.get(pid)
    if (!h?.loaded || !h.hasMore) return
    const from = h.from, change = dmChange
    return h.loading ??= (async () => {
      try {
        const page = await fetchDmPage(pid, from)
        // 等的时候整段重新算起了：这一页接不上，不要。
        if (state.dmHistory.get(pid) !== h || h.from !== from) return
        for (const m of page.messages) {
          if (state.prunedDmIds.has(m.id) || (h.rows.has(m.id) && (dmChangedAt.get(m.id) || 0) > change)) continue
          h.rows.set(m.id, m)
        }
        h.hasMore = page.hasMore
        h.from = page.messages.at(-1) || from
        if (openDmPeer() === pid) fillDmHistory(pid)
      } finally {
        h.loading = null
      }
    })()
  }

  // 一直往前翻到这一条露出来为止：从搜索点一条很早的，看到的也是连着的记录。
  async function loadDmHistoryTo(pid, target) {
    let steps = 0
    while (openDmPeer() === pid && !inDmRange(state.dmHistory.get(pid), target)) {
      const before = state.dmHistory.get(pid)
      const prevFrom = before?.from
      await loadOlderDmPage(pid)
      const after = state.dmHistory.get(pid)
      if (!after?.hasMore || after.from === prevFrom || ++steps >= 30) break
    }
  }

  function canReadOpenDm(pid, openedByUser = false) {
    return Boolean(pid && openDmPeer() === pid && state.readHold !== state.current && !document.hidden &&
      (openedByUser || typeof document.hasFocus !== 'function' || document.hasFocus()) &&
      $('messages').classList.contains('on') && (openedByUser || $('main').offsetParent !== null) && !document.querySelector('dialog[open]'))
  }

  // 新取出来的来信里还没读的，补报已读。
  async function readLoadedDm(pid, options) {
    if (!canReadOpenDm(pid, options?.openedByUser)) return
    const needRead = allDmMessages().filter(m => dmConvId(m) === pid && isIncoming(m) && !m.pat && (!m.read || Boolean(m.receipt?.canAck)))
    await Promise.all(needRead.map(async m => {
      const key = 'dm-read:' + m.id
      if (state.submittingKeys.has(key)) return
      state.submittingKeys.add(key)
      try {
        const res = await api(`messages/${encodeURIComponent(m.id)}/read`, { method: 'POST' })
        updateDmMessageInState(res?.message || res)
      } catch (err) {
        if (err instanceof Expired) gate(t('panel.b.group.expired'))
      } finally { state.submittingKeys.delete(key) }
    }))
    if (needRead.length && openDmPeer() === pid) { renderList(); renderDetail() }
  }

  // 打开私聊时取最近一页。上次取的都还在手上（只是来回切了一下）就不再取。没取到时提示一句。
  // dmOpening 只合并请求还在路上的几次点开；取回来以后（补报已读还没完）再点开，该重取照样重取。
  const dmOpening = new Map()
  function openDmHistory(pid) {
    if (!canFetchDmHistory(pid) || state.peerHistoryLoaded.has(pid)) return
    if (!dmOpening.has(pid)) dmOpening.set(pid, fetchOpenedDm(pid))
    return dmOpening.get(pid)
  }
  async function fetchOpenedDm(pid) {
    try {
      await syncDmHistory(pid)
    } catch (err) {
      if (err instanceof Expired) { return gate(t('panel.b.group.expired')) }
      if (openDmPeer() === pid) renderDetail()
      toast(err.message || t('panel.b.group.historyError'), 'warn')
      return
    } finally {
      dmOpening.delete(pid)
    }
    if (openDmPeer() !== pid) return
    const box = $('message-detail'), atEnd = box.scrollHeight - box.clientHeight - box.scrollTop < 2
    renderList(); renderDetail()
    if (atEnd) jumpToBottom()
    await readLoadedDm(pid, { quiet: true })
  }

  const loadOlderDmMessages = guard(async pid => {
    const h = state.dmHistory.get(pid)
    if (!h || h.loading || (h.loaded && !h.hasMore)) return
    const button = () => openDmPeer() === pid && $('btn-load-older')
    if (button()) { button().disabled = true; button().textContent = t('panel.b.group.historyBusy') }
    try {
      await (h.loaded ? loadOlderDmPage(pid) : syncDmHistory(pid))
    } finally {
      if (button()) { button().disabled = false; button().textContent = t('panel.b.group.historyLoad') }
    }
    // 切走后只留在缓存里；保留读者在响应回来时的位置。
    if (openDmPeer() !== pid) return
    if (composingInDetail()) { renderDetail(); return }
    renderDetail(true, 'up')
    await readLoadedDm(pid, { quiet: true })
  })

  // 时间线最上面那一行：能往前翻的按钮，或者到头了。
  function renderDmHistoryTop(pid, hasRows) {
    const h = state.dmHistory.get(pid)
    if (!h) return null
    if (h.loaded && !h.hasMore) return hasRows ? el('div', { class: 'msg-pat-line dm-history-end', text: t('panel.b.group.historyEnd') }) : null
    const busy = Boolean(h.loading) || (!h.loaded && h.syncing > 0)
    return el('div', { class: 'history-more-wrap' },
      el('button', {
        type: 'button',
        id: 'btn-load-older',
        class: 'history-more-btn',
        disabled: busy,
        text: busy ? t('panel.b.group.historyBusy') : t('panel.b.group.historyLoad'),
        onclick: () => loadOlderDmMessages(pid),
      }))
  }
