
  // ---- 值守: an AI answers for me while I am away ----
  // The pill beside the name turns it on and off, and the line under it says who is on duty and what waits for me.
  // What the AI took is listed in 设置 › 值守, with the rules it keeps to. Someone the server has not opened this for
  // sees none of it: the first answer says so, and nothing is asked again.
  // The sentence that starts a duty, in the page's language: the Skill and its hooks take either one as the same
  // (dazi.py DUTY_START_PHRASE). Commands and the rest of what an agent is told stay as they are.
  const dutyPhrase = () => t('panel.c.duty.phrase')
  const DUTY_START_WAIT_MS = 210000
  // The tag of an item in the record, by its state: the words (a key) and the tone.
  const DUTY_ITEM_TAGS = { pending: ['panel.c.duty.item.pending', ''], claimed: ['panel.c.duty.item.claimed', 'ai'], replied: ['panel.c.duty.item.replied', 'ai'], escalated: ['panel.c.duty.item.escalated', 'wait'], declined: ['panel.c.duty.item.declined', 'no'], skipped: ['panel.c.duty.item.skipped', ''], owner_handled: ['panel.c.duty.item.ownerHandled', ''] }
  let dutyAsked = 0, dutyTaken = 0, dutyTimer = 0, dutyBusy = false, dutyFastUntil = 0, dutyNote = null, dutyDraft = null
  // Held: a card that asks the person to decide is up (the client found a rule in their Claude settings that lets any
  // command run; or the AI can only be started by pasting, where no limit on commands holds). Its value is the state
  // the duty was in when the card came up. The clock goes on looking meanwhile, saying nothing: once the duty has moved
  // on, the card goes.
  let dutyHeld = ''
  // What draws the card that is up (the first-time card, or one waiting for a decision), to draw it again in the other
  // language (I18N.onChange, under dutyBetaNote).
  let dutyCardAgain = null
  // What is being written as an answer, by item: it stays through a redraw of the record, and through the one trip
  // to the sign-in page an answer may ask for.
  const dutyAnswers = new Map()
  const DUTY_ANSWER_KEY = 'dazi-duty-answer'
  // Only the one answer, and only for the same person: whoever signs in next in this tab gets nothing of it.
  function restoreDutyAnswer() {
    try {
      const kept = JSON.parse(sessionStorage.getItem(DUTY_ANSWER_KEY) || 'null')
      sessionStorage.removeItem(DUTY_ANSWER_KEY)
      if (kept && kept.user === state.me?.id && typeof kept.item === 'string' && typeof kept.text === 'string') dutyAnswers.set(kept.item, kept.text)
    } catch { /* typed again */ }
  }
  const dutyState = () => state.duty?.state || 'off'
  const dutyAgentName = agent => AGENT_SHORT[agent] || 'AI'
  // Who is put on duty: the AI chosen in the client for handing work over (转给 AI 时默认用谁); Claude where that is not
  // to be read (a browser, a client from before its settings). Whether the server takes that one, it says (wakeDuty).
  async function dutyAgentChoice() {
    if (state.agentPrefs?.effectiveDutyAgent) return state.agentPrefs.effectiveDutyAgent
    const picked = (await Promise.resolve().then(() => clientSettingsShell()?.read()).catch(() => null))?.values?.handoff_agent
    return typeof picked === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(picked) ? picked : 'claude'
  }
  // Whether the AI would be held to Dazi's commands, as far as can be told before it starts: only Claude started by
  // the Dazi client is. Once a duty runs, the server says (duty.gated).
  const dutyAgentGated = agent => agent === 'claude' && inClient()
  // Said after what limits the AI, for one that is not to be put on duty if it can be helped.
  const DUTY_AGENT_ADVICE = { antigravity: 'panel.c.duty.advice.antigravity' }
  const dutyAgentAdvice = agent => Object.hasOwn(DUTY_AGENT_ADVICE, agent) ? t(DUTY_AGENT_ADVICE[agent]) : ''
  // The second sentence of both cards that say a duty would run with no limit on its commands.
  const dutyOpenRisk = () => t('panel.c.duty.openRisk')
  // Whether a colleague's AI is on duty for them now: said with their card in the messages, or in the directory for
  // someone no message has been exchanged with.
  const dutyOf = id => (state.agents[id]
    ? state.agents[id].onDuty
    : [...(state.directory?.departments || []).flatMap(d => d.members || []), ...(state.directory?.ungrouped || [])].find(p => p.id === id)?.onDuty) || null
  // On a message the AI on duty sent in its person's name.
  const dutyReplyTag = m => m?.marks?.duty ? el('span', { class: 'duty-tag ai', text: t('panel.c.duty.replyTag') }) : null
  const DUTY_DISPATCH_WAIT_S = 25
  const DUTY_DISPATCH_LEASE_MS = 20000
  const DUTY_DISPATCH_RENEW_MS = 5000
  const DUTY_DISPATCH_BACKOFF_MS = [1000, 2000, 5000, 15000, 30000]
  const DUTY_DISPATCH_FALLBACK = () => t('panel.c.duty.dispatch.fallback')
  const DUTY_DISPATCH_WIDE_REASON = 'wide_allow_unconfirmed'
  const DUTY_DISPATCH_WIDE_QUESTION = () => t('panel.c.duty.dispatch.wide')
  const DUTY_DISPATCH_WIDE_CONFIRM_FAILED = () => t('panel.c.duty.dispatch.confirmFailed')
  // Words shown for dispatch states, kept here alone: the duty display is being restyled elsewhere and will replace them.
  // The taken-over sentence is the server's own (duty/dispatch/events message); only the tag on an item left here is ours.
  const DUTY_DISPATCH_LEFT_TAG = () => t('panel.c.duty.dispatch.left')
  const DUTY_DISPATCH_EVENT_ORDER = { 'duty-unclaimed': 1, duty: 2, 'duty-answer': 3, 'duty-cancel': 4 }
  const DUTY_DISPATCH_DEVICE_KEY = 'dazi-duty-device'
  const DUTY_DISPATCH_TAKEN_OVER_PREFIX = 'taken_over:'
  // Sleep / DarkWake guard: pause polling while the OS sleeps, and after an unexpected wall-clock jump (>90s)
  // require continuous wakefulness (~35s) before resuming so 2–26s macOS DarkWake bursts never touch the server.
  const DUTY_DISPATCH_SLEEP_TICK_MS = 5000
  const DUTY_DISPATCH_SLEEP_GAP_MS = 90000
  const DUTY_DISPATCH_DARK_WAKE_SETTLE_TICKS = 7
  const DUTY_DISPATCH_SETTLE_MAX_TICK_MS = 15000
  let dutyDispatchRun = null, dutyDispatchUnsupported = false, dutyDispatchStopping = false
  let dutyDispatchDenied = '', dutyDispatchPageHidden = false, dutyDispatchSaved = null
  let dutyDispatchLocalOwner = null, dutyDispatchDeviceId = ''
  let dutyDispatchSystemSleeping = false, dutyDispatchWakeSettleTicks = 0
  let dutyDispatchLastClockAt = 0, dutyDispatchClockTimer = null
  const isDispatchDuty = () => state.duty?.duty?.mode === 'dispatch'
  const dutyDispatchBridge = () => {
    const duty = window.__zhiyuanShell?.duty
    return typeof duty?.pick === 'function' && typeof duty?.dispatch === 'function' ? duty : null
  }
  const canDispatchDuty = () => !dutyDispatchUnsupported && Boolean(dutyDispatchBridge())
  const dutyDispatchLockName = userId => `dazi-duty-dispatch:${userId}`
  const dutyDispatchOwnerKey = userId => `dazi-duty-dispatch-owner:${encodeURIComponent(userId)}`
  const dutyDispatchRecordKey = (userId, dutyId, epoch = null) => `dazi-duty-dispatch:${encodeURIComponent(userId)}:${dutyId}` + (epoch ? ':' + epoch : '')
  const shownDutyDispatchKey = () => isDispatchDuty() && state.me?.id ? dutyDispatchRecordKey(state.me.id, state.duty.duty.id, state.duty.duty.dispatchEpoch) : ''
  function dutyDispatchDevice() {
    if (dutyDispatchDeviceId) return dutyDispatchDeviceId
    try {
      const stored = localStorage.getItem(DUTY_DISPATCH_DEVICE_KEY)
      if (stored && /^[\x21-\x7e]{1,128}$/.test(stored)) return dutyDispatchDeviceId = stored
    } catch { /* use this page's copy */ }
    dutyDispatchDeviceId = crypto.randomUUID?.() || String(crypto.getRandomValues(new Uint32Array(4)))
    try { localStorage.setItem(DUTY_DISPATCH_DEVICE_KEY, dutyDispatchDeviceId) } catch { /* use this page's copy */ }
    return dutyDispatchDeviceId
  }
  function readDutyDispatchOwner(userId) {
    if (!userId) return ''
    if (dutyDispatchLocalOwner?.userId === userId) return dutyDispatchLocalOwner.value
    try { return localStorage.getItem(dutyDispatchOwnerKey(userId)) || '' } catch { return '' }
  }
  const ownsDutyDispatch = (userId, dutyId) => Boolean(dutyId) && readDutyDispatchOwner(userId) === dutyId
  function writeDutyDispatchOwner(userId, value) {
    dutyDispatchLocalOwner = null
    try { localStorage.setItem(dutyDispatchOwnerKey(userId), value) } catch { dutyDispatchLocalOwner = { userId, value } }
  }
  const rememberDutyDispatchOwner = (userId, id) => writeDutyDispatchOwner(userId, id)
  function dutyDispatchTakeoverMessage() {
    const st = dutyState()
    if (!isDispatchDuty() || (st !== 'on' && st !== 'broken')) return ''
    const prefix = `${DUTY_DISPATCH_TAKEN_OVER_PREFIX}${state.duty.duty.id}:`
    const owner = readDutyDispatchOwner(state.me?.id)
    return owner.startsWith(prefix) ? owner.slice(prefix.length) : ''
  }
  function readDutyDispatchRecords(key) {
    const stored = loadJson(key, null)
    if (!stored && dutyDispatchSaved?.key === key) return dutyDispatchSaved.records
    return new Map(Object.entries(stored || {}))
  }
  async function cancelDutyDispatchSessions(run, userId, dutyId) {
    if (!userId || state.me?.id !== userId) return
    const bridge = dutyDispatchBridge()
    if (typeof bridge?.cancel !== 'function') return
    const records = [...(run?.records?.values() || [])]
    if (userId && dutyId) {
      const epoch = run?.epoch ?? (state.duty?.duty?.id === dutyId ? state.duty.duty.dispatchEpoch : null)
      records.push(...readDutyDispatchRecords(dutyDispatchRecordKey(userId, dutyId, epoch)).values())
    }
    const threads = new Set(records.map(record => record.threadKey).filter(Boolean))
    for (const threadKey of threads) {
      try { await bridge.cancel(threadKey) } catch { /* an older client */ }
    }
  }
  function writeDutyDispatchRecords(run, itemId, entry) {
    const { key, records } = run
    records.delete(itemId)
    records.set(itemId, entry)
    if (records.size > 500) records.delete(records.keys().next().value)
    try { localStorage.setItem(key, JSON.stringify(Object.fromEntries(records))) } catch { /* keep this page's copy */ }
    const row = document.querySelector(`.duty-log [data-duty-item="${CSS.escape(itemId)}"]`)
    if (row) renderDutyDispatchFailure(row, entry.message)
  }
  function renderDutyDispatchFailure(row, message) {
    if (!row.hasAttribute('data-duty-dispatch-open')) return
    const note = row.querySelector('.duty-dispatch-failure')
    const tag = row.querySelector('.duty-tag')
    tag.dataset.dutyClass ??= tag.className
    if (message) { tag.textContent = DUTY_DISPATCH_LEFT_TAG(); tag.className = 'duty-tag no' }
    else if (note) { tag.textContent = tag.dataset.dutyLabel; tag.className = tag.dataset.dutyClass }
    if (!message) {
      if (!note) return
      const more = note.parentElement
      note.remove()
      if (!more.childElementCount) more.remove()
      return
    }
    if (note) { note.textContent = message; return }
    const more = row.querySelector('.duty-item-more') || row.appendChild(el('div', { class: 'duty-item-more' }))
    more.append(el('div', { class: 'duty-dispatch-failure', text: message }))
  }
  function paintDutyDispatchFailures(records) {
    for (const row of document.querySelectorAll('.duty-log [data-duty-item]')) {
      renderDutyDispatchFailure(row, records?.get(row.dataset.dutyItem)?.message)
    }
  }
  window.addEventListener('storage', event => {
    if (live && state.me?.id && canDispatchDuty() && event.key === dutyDispatchOwnerKey(state.me.id)) {
      if (dutyDispatchLocalOwner?.userId === state.me.id) dutyDispatchLocalOwner = null
      syncDutyDispatch()
      renderDuty()
      if (!dutyDispatchRun && event.newValue) refreshDuty()
    }
    if (event.key && event.key === shownDutyDispatchKey()) paintDutyDispatchFailures(readDutyDispatchRecords(event.key))
  })

  // Each run owns a generation. A late bridge or HTTP answer cannot act on the next duty, even with the same id.
  const dutyDispatchCurrent = run => dutyDispatchRun === run && live && state.me?.id === run.userId
    && shownDutyDispatchKey() === run.key && ownsDutyDispatch(run.userId, run.id)
    && !dutyDispatchSystemSleeping && dutyDispatchWakeSettleTicks === 0
    && ['on', 'broken'].includes(dutyState()) && (!run.ownsLease || run.ownsLease())
  function syncDutyDispatchClockTimer() {
    const need = Boolean(dutyDispatchRun || dutyDispatchWakeSettleTicks > 0) && !dutyDispatchSystemSleeping && !dutyDispatchPageHidden
    if (need) {
      if (!dutyDispatchLastClockAt) dutyDispatchLastClockAt = Date.now()
      if (!dutyDispatchClockTimer) dutyDispatchClockTimer = setInterval(observeDutyDispatchClock, DUTY_DISPATCH_SLEEP_TICK_MS)
      return
    }
    if (dutyDispatchClockTimer) {
      clearInterval(dutyDispatchClockTimer)
      dutyDispatchClockTimer = null
    }
  }
  function observeDutyDispatchClock() {
    if (dutyDispatchSystemSleeping) return true
    const now = Date.now()
    if (!dutyDispatchLastClockAt) {
      dutyDispatchLastClockAt = now
      return dutyDispatchWakeSettleTicks > 0
    }
    const delta = now - dutyDispatchLastClockAt
    dutyDispatchLastClockAt = now
    if (delta > DUTY_DISPATCH_SLEEP_GAP_MS) {
      dutyDispatchWakeSettleTicks = DUTY_DISPATCH_DARK_WAKE_SETTLE_TICKS
      haltDutyDispatch()
      syncDutyDispatchClockTimer()
      return true
    }
    if (dutyDispatchWakeSettleTicks > 0) {
      if (delta >= 0 && delta <= DUTY_DISPATCH_SETTLE_MAX_TICK_MS) {
        dutyDispatchWakeSettleTicks -= 1
      }
      if (dutyDispatchWakeSettleTicks === 0) {
        syncDutyDispatchClockTimer()
        if (canDispatchDuty() && token) {
          syncDutyDispatch()
          refreshDuty()
        }
        return false
      }
      return true
    }
    return false
  }
  function setDutyDispatchSystemPower(detail) {
    const sleeping = Boolean(detail?.sleeping)
    if (sleeping) {
      dutyDispatchSystemSleeping = true
      dutyDispatchWakeSettleTicks = 0
      haltDutyDispatch()
      syncDutyDispatchClockTimer()
      return
    }
    const wasPaused = dutyDispatchSystemSleeping || dutyDispatchWakeSettleTicks > 0
    dutyDispatchSystemSleeping = false
    dutyDispatchWakeSettleTicks = 0
    dutyDispatchLastClockAt = 0
    syncDutyDispatchClockTimer()
    if (wasPaused && canDispatchDuty() && token) {
      syncDutyDispatch()
      refreshDuty()
    }
  }
  function haltDutyDispatch() {
    const run = dutyDispatchRun
    dutyDispatchRun = null
    if (run?.wideNote && run.wideNote === dutyNote) closeDutyNote()
    run?.controller.abort()
    syncDutyDispatchClockTimer()
  }
  function askDutyDispatchWide(run, bridge) {
    if (typeof bridge?.confirmWide !== 'function' || run.confirmingWide || run.resendWide
      || (run.wideNote && run.wideNote === dutyNote)) return
    const action = el('button', { type: 'button', text: t('panel.c.duty.dispatch.continue'), onclick: async () => {
      if (!dutyDispatchCurrent(run) || run.confirmingWide || run.wideNote !== dutyNote) return
      run.confirmingWide = true
      action.disabled = true
      let result
      try { result = await bridge.confirmWide() } catch { /* show the fallback below */ }
      run.confirmingWide = false
      if (!dutyDispatchCurrent(run)) return
      if (result?.reason === DUTY_DISPATCH_WIDE_REASON) {
        // A reload or a rule change invalidated the original prompt. Ask the client for a fresh one.
        closeDutyNote()
        run.resendWide = true
        run.interruptPoll?.()
        return
      }
      if (result?.ok !== true) {
        const message = typeof result?.message === 'string' && result.message.trim()
        showDutyNote(message ? result.message : DUTY_DISPATCH_WIDE_CONFIRM_FAILED(), null, null)
        return
      }
      if (run.wideNote === dutyNote) closeDutyNote()
      run.resendWide = true
      run.interruptPoll?.()
    } })
    showDutyNote(DUTY_DISPATCH_WIDE_QUESTION(), action, null)
    run.wideNote = dutyNote
  }
  function waitForDutyDispatch(ms, signal) {
    if (signal.aborted || ms <= 0) return Promise.resolve()
    return new Promise(resolve => {
      const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve() }
      const timer = setTimeout(finish, ms)
      signal.addEventListener('abort', finish, { once: true })
    })
  }
  // Dispatch requests can be cancelled and their payloads stay out of diagnostics, including failed replies.
  async function dutyDispatchRequest(path, signal, body) {
    const response = await fetch(`${base}/api/${path}`, {
      method: body ? 'POST' : 'GET', signal, cache: 'no-store', credentials: 'same-origin',
      headers: { ...auth(), 'X-Dazi-Lang': I18N.locale, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })
    if (!response.ok) throw Object.assign(new Error(t('panel.c.duty.dispatch.retry')), { status: response.status })
    return response.json()
  }
  async function pollDutyDispatch(cursor, run) {
    const { signal } = run.controller
    const query = new URLSearchParams({ wait: String(DUTY_DISPATCH_WAIT_S), device: dutyDispatchDevice() })
    if (cursor) query.set('since', cursor)
    const poll = new AbortController()
    const abort = () => poll.abort()
    run.interruptPoll = abort
    signal.addEventListener('abort', abort, { once: true })
    const timeout = setTimeout(abort, 40000)
    try { return await dutyDispatchRequest(`duty/dispatch/events?${query}`, poll.signal) } finally {
      run.interruptPoll = null
      clearTimeout(timeout)
      signal.removeEventListener('abort', abort)
    }
  }
  async function deliverDutyDispatchEvent(run, event, since, resend = false) {
    const { type, itemId, threadKey } = event
    const previous = run.records.get(itemId)
    const entry = { stage: type, threadKey: threadKey || previous?.threadKey, retries: previous?.retries || 0, routedAt: previous?.routedAt || null, message: null }
    if (type === 'duty-cancel') {
      if (previous?.stage !== type) writeDutyDispatchRecords(run, itemId, entry)
      return
    }
    if (previous?.message || previous?.stage === 'duty-cancel' || previous?.retry?.at > Date.now()) return
    if (!resend && type === 'duty-unclaimed') {
      if (!event.stale || !event.routedAt || (entry.routedAt && +new Date(event.routedAt) <= +new Date(entry.routedAt))) return
      entry.stage = previous?.stage || type
      entry.routedAt = event.routedAt
      if (entry.retries >= 3) {
        entry.message = DUTY_DISPATCH_FALLBACK()
        writeDutyDispatchRecords(run, itemId, entry)
        return
      }
      entry.retries++
    } else if (type === 'duty' ? previous?.stage : previous?.stage === type) return

    const fail = (message, details) => {
      if (!dutyDispatchCurrent(run)) return
      entry.message = typeof message === 'string' && message.trim() ? message : DUTY_DISPATCH_FALLBACK()
      writeDutyDispatchRecords(run, itemId, { ...entry, ...details })
    }
    const retry = () => {
      if (!dutyDispatchCurrent(run)) return
      const attempts = (previous?.retry?.attempts || 0) + 1
      const delay = DUTY_DISPATCH_BACKOFF_MS[Math.min(attempts - 1, DUTY_DISPATCH_BACKOFF_MS.length - 1)]
      writeDutyDispatchRecords(run, itemId, { ...previous, retry: { at: Date.now() + delay, attempts, since } })
    }
    const bridge = dutyDispatchBridge()
    let pick
    const origin = event.originalId && event.origin?.agent === 'claude' && event.origin.session ? event.origin : null
    const assignedAgent = origin?.agent || event.agent || state.duty?.duty?.dispatchAgent || state.agentPrefs?.effectiveDutyAgent
    try { pick = assignedAgent ? await bridge.pick(threadKey, assignedAgent) : await bridge.pick(threadKey) } catch { return retry() }
    if (!dutyDispatchCurrent(run)) return
    if (pick?.ok === false) return fail(pick.message)
    if (!pick?.ok || !pick.agent) return retry()
    const { agent } = pick
    // Only the bridge receives the key. Answer and retry events carry less context than the route's item record.
    let routed
    try {
      routed = await dutyDispatchRequest(`duty/items/${encodeURIComponent(itemId)}/route`, run.controller.signal, { agent, ...(run.epoch ? { dispatchEpoch: run.epoch, device: dutyDispatchDevice() } : {}) })
    } catch (error) {
      if (!error.status || error.status >= 500) return retry()
      if (dutyDispatchCurrent(run)) writeDutyDispatchRecords(run, itemId, entry)
      return
    }
    if (!dutyDispatchCurrent(run)) return
    const { itemKey, item } = routed || {}
    if (typeof itemKey !== 'string' || !itemKey) return retry()
    writeDutyDispatchRecords(run, itemId, entry)
    const messageId = event.messageId ?? item?.messageId
    const from = event.from?.name ?? item?.fromName
    try {
      const delivered = await bridge.dispatch({ itemId, itemKey, threadKey, agent, messageId, from, preview: event.preview ?? item?.preview,
        ...(origin && agent === origin.agent ? { originalId: event.originalId, originSession: origin.session } : {}) })
      if (delivered?.ok === false) {
        if (!dutyDispatchCurrent(run)) return
        const message = delivered?.message
        const reason = delivered.reason
        const needsConfirmation = reason === DUTY_DISPATCH_WIDE_REASON
        fail(typeof message === 'string' && !message.includes(itemKey) ? message : null,
          needsConfirmation ? { reason, threadKey, messageId, from } : undefined)
        if (needsConfirmation) askDutyDispatchWide(run, bridge)
      }
    } catch { /* An unclaimed item can be tried again once the server marks it stale. */ }
  }
  async function runDutyDispatch(run) {
    const { signal } = run.controller
    let cursor = '', failures = 0, loaded = false
    while (dutyDispatchCurrent(run)) {
      const started = performance.now()
      if (run.resendWide) {
        // Resend in the polling loop so an item can't be routed by both paths at once.
        for (const [itemId, record] of [...run.records]) {
          if (!dutyDispatchCurrent(run)) return
          if (record.reason !== DUTY_DISPATCH_WIDE_REASON) continue
          const { stage, threadKey, messageId, from, retries, routedAt } = record
          writeDutyDispatchRecords(run, itemId, { retries, routedAt })
          await deliverDutyDispatchEvent(run, { type: stage, itemId, threadKey, messageId, from: { name: from } }, cursor, true)
        }
        run.resendWide = false
        if (!dutyDispatchCurrent(run)) return
        if ([...run.records.values()].some(record => record.reason === DUTY_DISPATCH_WIDE_REASON)) {
          askDutyDispatchWide(run, dutyDispatchBridge())
        }
      }
      // Keep the original cursor for an answer that may stop appearing in newer polls after a failed route.
      const retrying = [...(run.records || [])].filter(([, record]) => record.retry)
      let since = cursor
      for (const [, { retry }] of retrying) if (retry.since < since) since = retry.since
      let data
      if (observeDutyDispatchClock() || !dutyDispatchCurrent(run)) return
      try {
        data = await pollDutyDispatch(since, run)
        if (data?.on !== false && (data?.on !== true || !Array.isArray(data.events) || typeof data.cursor !== 'string')) throw new Error()
      } catch (error) {
        if (observeDutyDispatchClock() || !dutyDispatchCurrent(run)) return
        if (error.status === 403) {
          dutyDispatchDenied = run.key
          haltDutyDispatch()
          showDutyNote(t('panel.c.duty.dispatch.signIn'), null, null)
          return
        }
        if (error.status === 401) { haltDutyDispatch(); gate(t('panel.c.common.sessionExpired')); return }
        if (run.resendWide) continue
        await waitForDutyDispatch(DUTY_DISPATCH_BACKOFF_MS[Math.min(failures++, DUTY_DISPATCH_BACKOFF_MS.length - 1)], signal)
        continue
      }
      if (!dutyDispatchCurrent(run)) return
      if (data.on === false && data.state === 'taken_over') {
        // Clear ownership before releasing the lock so waiting pages on this computer stop as well.
        writeDutyDispatchOwner(run.userId, `${DUTY_DISPATCH_TAKEN_OVER_PREFIX}${data.dutyId}:${data.message}`)
        haltDutyDispatch()
        if (data.dutyId === run.id) renderDuty()
        else await refreshDuty()
        return
      }
      if (data.on === false || data.dutyId !== run.id) {
        if (data.on === false && data.state !== 'taken_over') await cancelDutyDispatchSessions(run, run.userId, run.id)
        if (data.state === 'taken_over') {
          dutyDispatchDenied = run.key
          state.dutyTaken = { message: data.message }
          renderDuty()
        }
        haltDutyDispatch()
        await refreshDuty()
        return
      }
      failures = 0
      if (!loaded) {
        // Only the owner of the lock, after the server confirms this duty, removes earlier duties' records.
        const prefix = dutyDispatchRecordKey(run.userId, '')
        run.records = readDutyDispatchRecords(run.key)
        dutyDispatchSaved = { key: run.key, records: run.records }
        try {
          for (const key of Object.keys(localStorage)) if (key.startsWith(prefix) && key !== run.key) localStorage.removeItem(key)
        } catch { /* storage unavailable */ }
        loaded = true
        if ([...run.records.values()].some(record => record.reason === DUTY_DISPATCH_WIDE_REASON)) {
          askDutyDispatchWide(run, dutyDispatchBridge())
        }
      }
      const next = new Map()
      for (const event of data.events) {
        const rank = DUTY_DISPATCH_EVENT_ORDER[event.type] || 0
        if (event.itemId && rank > (DUTY_DISPATCH_EVENT_ORDER[next.get(event.itemId)?.type] || 0)) next.set(event.itemId, event)
      }
      for (const [itemId, { retry, ...record }] of retrying) {
        if (!next.has(itemId)) writeDutyDispatchRecords(run, itemId, record)
      }
      for (const event of next.values()) {
        if (!dutyDispatchCurrent(run)) return
        await deliverDutyDispatchEvent(run, event, since)
      }
      cursor = data.cursor
      if (run.resendWide) continue
      // The server can immediately repeat an unclaimed item or one left in the panel.
      await waitForDutyDispatch(1000 - (performance.now() - started), signal)
    }
  }
  async function withDutyDispatchLock(run, work) {
    const { signal } = run.controller
    const name = dutyDispatchLockName(run.userId)
    if (typeof navigator.locks?.request === 'function') return navigator.locks.request(name, { signal }, work)
    if (dutyDispatchLocalOwner?.userId === run.userId) return work()

    const key = `dazi-duty-dispatch-lease:${run.userId}`
    const owner = crypto.randomUUID?.() || String(crypto.getRandomValues(new Uint32Array(4)))
    const read = () => loadJson(key, null)
    const owns = lease => lease?.owner === owner && lease.expires > Date.now()
    const renew = () => {
      try { localStorage.setItem(key, JSON.stringify({ owner, expires: Date.now() + DUTY_DISPATCH_LEASE_MS })) } catch { return false }
      return owns(read())
    }
    while (dutyDispatchCurrent(run)) {
      const lease = read()
      if (!(lease?.expires > Date.now()) && renew()) {
        run.ownsLease = () => owns(read())
        const release = () => {
          clearInterval(timer)
          try { if (read()?.owner === owner) localStorage.removeItem(key) } catch { /* expires on its own */ }
        }
        const timer = setInterval(() => {
          if (dutyDispatchCurrent(run) && renew()) return
          if (dutyDispatchRun === run) { haltDutyDispatch(); syncDutyDispatch() }
        }, DUTY_DISPATCH_RENEW_MS)
        signal.addEventListener('abort', release, { once: true })
        try {
          // Let a simultaneous claimant's write land before making the first request.
          await waitForDutyDispatch(1, signal)
          await work()
          if (dutyDispatchRun === run && !run.ownsLease()) { haltDutyDispatch(); syncDutyDispatch() }
        } finally { signal.removeEventListener('abort', release); release() }
        return
      }
      await waitForDutyDispatch(DUTY_DISPATCH_RENEW_MS, signal)
    }
  }
  function syncDutyDispatch() {
    if (canDispatchDuty() && dutyDispatchLastClockAt) observeDutyDispatchClock()
    if (dutyDispatchRun && !dutyDispatchCurrent(dutyDispatchRun)) {
      if (dutyState() === 'off' && state.me?.id === dutyDispatchRun.userId) void cancelDutyDispatchSessions(dutyDispatchRun, dutyDispatchRun.userId, dutyDispatchRun.id)
      haltDutyDispatch()
    }
    if (dutyDispatchRun || dutyDispatchPageHidden || dutyDispatchStopping || dutyDispatchSystemSleeping || dutyDispatchWakeSettleTicks > 0 || !canDispatchDuty() || !live || dutyState() !== 'on') return
    const key = shownDutyDispatchKey()
    if (!key || dutyDispatchDenied === key || !ownsDutyDispatch(state.me.id, state.duty.duty.id)) return
    dutyDispatchDenied = ''
    const run = dutyDispatchRun = { key, id: state.duty.duty.id, epoch: state.duty.duty.dispatchEpoch, userId: state.me.id, controller: new AbortController() }
    syncDutyDispatchClockTimer()
    const { signal } = run.controller
    withDutyDispatchLock(run, async () => {
      if (!dutyDispatchCurrent(run)) return
      // Release promptly even if the client's pick or dispatch has not answered yet.
      const stopped = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      await Promise.race([runDutyDispatch(run), stopped])
    }).catch(() => { /* a cancelled lock request or an unavailable lock */ }).finally(() => {
      if (dutyDispatchRun === run) haltDutyDispatch()
    })
  }
  window.addEventListener('dazi-system-power', event => setDutyDispatchSystemPower(event?.detail))
  window.addEventListener('pagehide', () => { dutyDispatchPageHidden = true; dutyDispatchWakeSettleTicks = 0; dutyDispatchSystemSleeping = false; dutyDispatchLastClockAt = 0; haltDutyDispatch() })
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return
    dutyDispatchPageHidden = false
    if (canDispatchDuty()) refreshDuty()
  })
