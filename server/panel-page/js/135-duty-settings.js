  function dutyQuietWords(who, since) {
    const minutes = Math.floor((Date.now() - new Date(since)) / 60000)
    if (!(minutes >= 1)) return t('panel.c.duty.quiet', { who })
    return minutes < 60 ? t('panel.c.duty.quietMinutes', { who, count: minutes }) : t('panel.c.duty.quietHours', { who, count: Math.floor(minutes / 60) })
  }
  // The card that waits for a decision (dutyHeld) stays until one of its two buttons is pressed.
  function closeDutyPops() {
    for (const id of dutyHeld ? ['duty-menu'] : ['duty-menu', 'duty-card']) if ($(id)) $(id).hidden = true
    $('duty-pill')?.setAttribute('aria-expanded', 'false')
  }
  function closeDutyHold() {
    if (!dutyHeld) return
    dutyHeld = ''
    if ($('duty-card')) $('duty-card').hidden = true
  }
  function closeDutyNote() {
    if (!dutyNote) return
    clearTimeout(dutyNote.timer); dutyNote.node.remove(); dutyNote = null
  }
  // A word about the sentence that starts a duty: stays longer than a toast, with one thing to do about it.
  function showDutyNote(text, action, phrase = dutyPhrase(), duration = 45000) {
    closeDutyNote()
    const node = el('div', { class: 'toast duty-toast', role: 'status' },
      el('span', { text }), phrase ? el('code', { text: phrase }) : null,
      el('div', { class: 'row' }, action, el('button', { type: 'button', text: t('panel.c.common.gotIt'), onclick: closeDutyNote })))
    $('toast-host')?.append(node)
    dutyNote = { node, timer: setTimeout(closeDutyNote, duration) }
  }
  // The sentence is copied, for the person to paste into their AI, and they are told so. Only ever after they chose to
  // on a card that says what that way of starting leaves open (copyDutyPhrase). `copying`: the copy already begun.
  async function dutyCopyNote(copying) {
    const copied = await copying
    const again = el('button', { type: 'button', text: t('panel.c.duty.copyAgain'), onclick: async () => {
      again.textContent = await copyText(dutyPhrase()) ? t('common.action.copied') : t('panel.c.duty.copyFailedShort')
      setTimeout(() => { again.textContent = t('panel.c.duty.copyAgain') }, 1600)
    } })
    showDutyNote(copied ? t('panel.c.duty.copiedNote') : t('panel.c.duty.copyFailedNote'), again)
  }

  function renderDuty() {
    const pill = $('duty-pill'), line = $('duty-line'), top = pill?.closest('.side-top')
    if (!pill || !line || !top) return
    const known = Boolean(state.duty) && !state.dutyOff
    const tab = document.querySelector('[data-settings-tab="duty"]')
    if (tab) tab.hidden = !known
    pill.hidden = !known
    top.classList.toggle('has-duty', known)
    const st = dutyState(), running = known && (st === 'on' || st === 'broken')
    line.hidden = !running
    top.classList.toggle('has-duty-line', running)
    if (!known) { closeDutyPops(); return }
    const who = dutyAgentName(state.duty.duty?.agent)
    pill.className = `duty-pill${st === 'on' ? ' is-on' : st === 'broken' ? ' is-broken' : ''}`
    pill.disabled = st === 'starting' || (st === 'off' && dutyBusy)
    pill.setAttribute('aria-pressed', String(running))
    pill.setAttribute('aria-label', { off: t('panel.c.duty.pill.off'), starting: t('panel.c.duty.pill.starting', { who }), on: t('panel.c.duty.pill.on', { who }), broken: t('panel.c.duty.pill.broken', { who }) }[st])
    // Where it is turned on (off), the pill says it is an experiment. Running or starting, the row has no room for that
    // word beside a three-character name; the card that turned it on and its settings page say it.
    pill.replaceChildren(...(running ? [el('span', { class: 'duty-dot' }), st === 'on' ? t('panel.c.duty.pillOn') : t('panel.c.duty.pillBroken')]
      : st === 'starting' ? [t('panel.c.duty.pillStarting')] : [t('panel.c.duty.pillOff'), el('span', { class: 'duty-beta', text: t('panel.c.duty.beta') })]))
    if (!running) { $('duty-menu').hidden = true; line.replaceChildren(); return }
    if (!dutyHeld) $('duty-card').hidden = true
    // No limit on the AI's commands (gated false: it was not started by the Dazi client, or the limit did not hold):
    // said right after who is on duty, before the counts. A server from before gated says nothing of it. Such a line
    // may take two rows: the second starts under the words, not under the dot.
    const open = !isDispatchDuty() && state.duty.duty?.gated === false
    line.className = `duty-line${st === 'broken' ? ' is-broken' : ''}${open ? ' is-open' : ''}`
    const waiting = Number(state.duty.counts.escalated) || 0, replied = Number(state.duty.counts.replied) || 0
    const dot = () => el('span', { class: 'quiet sep', text: '·' })
    const unheld = open ? [dot(), el('span', { class: 'open', text: t('panel.c.duty.noLimit') })] : []
    const main = el('button', { type: 'button', class: 'duty-line-main', title: t('panel.c.duty.lineTitle'), onclick: () => openDutyPage('log') }, el('span', { class: 'duty-dot' }),
      ...(st !== 'on' ? [el('span', { text: dutyQuietWords(who, state.duty.duty?.brokenSince) }), ...unheld]
        : open ? [el('span', { text: t('panel.c.duty.onDuty', { who }) }), ...unheld, el('span', { class: 'quiet', 'data-replied': '', text: t('panel.c.duty.repliedCount', { count: replied }) }),
          ...(waiting ? [dot(), el('span', { class: 'wait', text: t('panel.c.duty.waitingCount', { count: waiting }) })] : [])]
        : [el('span', { text: t('panel.c.duty.onDuty', { who }) }), el('span', { class: 'quiet', text: `${t('panel.c.duty.repliedCount', { count: replied })}${waiting ? ' ·' : ''}` }), waiting ? el('span', { class: 'wait', text: t('panel.c.duty.waitingCount', { count: waiting }) }) : null]))
    const takeover = dutyDispatchTakeoverMessage()
    line.replaceChildren(takeover ? el('span', { text: takeover }) : main,
      ...(st === 'on' && !isDispatchDuty() && canDispatchDuty() ? [el('button', { type: 'button', class: 'duty-line-act',
        text: t('panel.c.duty.toBackground'), disabled: dutyBusy, onclick: guard(() => startDutyDispatch(false, false, true)) })] : []),
      ...((st === 'broken' || takeover) && (!isDispatchDuty() || canDispatchDuty()) ? [el('button', { type: 'button', class: 'duty-line-act', text: t('panel.c.duty.restart'), disabled: dutyBusy, onclick: guard(() => isDispatchDuty() ? startDutyDispatch(false, Boolean(takeover)) : wakeDuty()) })] : []))
    if (open) fitDutyLine(main)
  }
  // The line is one row where it fits. Where it does not, 没有命令限制 and what waits for me stay and what was answered
  // gives way; a dot left at the end of a row is not shown.
  function fitDutyLine(main) {
    const words = () => [...main.children].filter(node => !node.classList.contains('duty-dot'))
    const rows = () => new Set(words().map(node => node.offsetTop)).size
    if (rows() > 1) main.querySelector('[data-replied]')?.remove()
    for (const node of main.querySelectorAll('.sep')) node.classList.toggle('is-end', Boolean(node.nextElementSibling) && node.nextElementSibling.offsetTop > node.offsetTop)
  }

  // Looked at again every three seconds while an AI is being started (until one has taken it or it was given up, three
  // and a half minutes at most), every twenty while one is on duty and the page is in sight. Off, nothing is asked:
  // the page looks once when it opens and when it comes back into sight. The same while a card waits for the person.
  function scheduleDuty() {
    clearTimeout(dutyTimer)
    const st = dutyState()
    if (st === 'starting' && !dutyFastUntil) dutyFastUntil = Date.now() + DUTY_START_WAIT_MS
    if (st === 'on' || st === 'off') dutyFastUntil = 0
    if (dutyFastUntil && Date.now() < dutyFastUntil) dutyTimer = setTimeout(dutyTick, 3000)
    else if ((st === 'on' || st === 'broken') && !document.hidden) dutyTimer = setTimeout(dutyTick, 20000)
  }
  // The record on screen follows what changed, unless an answer is being written in it.
  const dutyLogIdle = () => state.settingsTab === 'duty' && state.dutyTab !== 'rules' && Boolean($('settings')?.classList.contains('on'))
    && ![...document.querySelectorAll('#settings-content input')].some(box => box.value.trim() || box === document.activeElement)
  async function dutyTick() {
    const seen = () => JSON.stringify([state.duty?.state, state.duty?.counts, state.duty?.duty?.gated])
    const before = seen()
    await refreshDuty()
    if (before !== seen() && dutyLogIdle()) renderSettings('duty')
  }
  function applyDuty(data) {
    const was = dutyState()
    state.duty = { state: ['starting', 'on', 'broken'].includes(data.state) ? data.state : 'off', duty: data.duty || null, counts: data.counts || {} }
    const now = state.duty.state, who = dutyAgentName(state.duty.duty?.agent)
    // The duty moved on while a card was waiting for a decision about it: the card goes.
    const held = Boolean(dutyHeld)
    if (held && now !== dutyHeld) closeDutyHold()
    if (was === 'starting' && now === 'on') { closeDutyNote(); toast(t('panel.c.duty.started', { who })) }
    else if (was === 'broken' && now === 'on') { closeDutyNote(); toast(t('panel.c.duty.recovered')) }
    // Nobody took it in time (the card that was up went with it, above): the person may try pasting, and is told first
    // what that leaves open. Nothing is copied, nor is that card put up, until they ask.
    else if (was === 'starting' && now === 'off' && state.duty.duty?.endReason === 'not_started') {
      const agent = state.duty.duty.agent
      showDutyNote(t('panel.c.duty.notStarted'), el('button', { type: 'button', text: t('panel.c.duty.copyPhrase'), onclick: () => { closeDutyNote(); showDutyCopyCard(() => t('panel.c.duty.couldNotStart', { who: dutyAgentName(agent) }), agent) } }))
    }
    renderDuty()
    syncDutyDispatch()
    scheduleDuty()
  }
  // An answer asked earlier that comes back after a later one is set aside, as with the messages.
  async function refreshDuty() {
    // Signed in by the page's own session or by the browser's sign-in cookie (live), as every other call here.
    if (state.dutyOff || !live) return
    const asked = ++dutyAsked
    let data
    try { data = await api('duty') } catch (error) {
      if (error instanceof Expired) return gate(t('panel.c.common.sessionExpired'))
      // Not opened for this person, or a server from before 值守: no pill, and not asked again.
      if (/_UNAVAILABLE$/.test(error.code || '') || error.status === 404) { state.dutyOff = true; state.duty = null; clearTimeout(dutyTimer); renderDuty() }
      else scheduleDuty()
      return
    }
    if (asked < dutyTaken) return
    dutyTaken = asked
    if (typeof data?.state !== 'string' || data.available === false) { state.dutyOff = true; state.duty = null; clearTimeout(dutyTimer); return renderDuty() }
    applyDuty(data)
  }

  // Asks for a duty, then has the desktop client start the AI in the background. Where nothing can start it (a
  // browser, a client from before this, a start the client could not make), the person may paste a sentence into their
  // own AI instead, once they have read what that leaves open. An AI no limit of Dazi's would hold (anything but Claude
  // started by the client) is not started before a card has said so, every time. `agent`: the one chosen; left out, the
  // one that was on duty and went quiet (重新开始), else the one chosen in the client.
  // The duty the panel has just asked for (POST duty/request): the client starts its session for that one alone, by its
  // number (dutyId), so that a start that comes after the person turned it off starts nothing else.
  let dutyAskedId = null
  async function wakeDuty(agent) {
    if (dutyBusy) return
    closeDutyPops()
    dutyBusy = true; renderDuty()
    try {
      const st = dutyState()
      agent ||= ((st === 'on' || st === 'broken') && state.duty.duty?.agent) || await dutyAgentChoice()
      let asked
      try { asked = await api('duty/request', { method: 'POST', body: { agent } }) } catch (error) {
        if (error?.code !== 'DUTY_AGENT_UNSUPPORTED') throw error
        // An AI 值守 is not given to (one that cannot wait to be woken): said as the server says it, and nothing else
        // happens. No card, nothing copied; the pill stays off. When the server gave no words of its own (unsaid), the
        // page says which AI it is.
        toast(error.message && !error.unsaid ? error.message : t('panel.c.duty.agentUnsupported', { who: dutyAgentName(agent) }), 'warn')
        return
      }
      dutyAskedId = typeof asked?.duty?.id === 'string' ? asked.duty.id : null
      dutyFastUntil = Date.now() + DUTY_START_WAIT_MS
      await refreshDuty()
      // A duty already open (重新开始) is given back as it is, with the AI it has.
      const given = asked?.duty?.agent || agent
      if (!dutyAgentGated(given)) return showDutyOpenCard(given)
      await callDutyBridge(given)
    } finally { dutyBusy = false; renderDuty() }
  }
  // Has the client start the AI. `opts` is only passed on a second try ({ acceptWide: true }, see below). The answer:
  // what the client said, or null where there is no client to start it.
  const startDutyAgent = (agent, opts) => {
    const start = window.__zhiyuanShell?.duty?.start
    // The duty asked for goes along every time (an older client leaves it out, as it leaves out what it does not know).
    const said = { ...(opts || {}), ...(dutyAskedId ? { dutyId: dutyAskedId } : {}) }
    return typeof start === 'function' ? Promise.resolve().then(() => Object.keys(said).length ? start(agent, said) : start(agent)).catch(() => ({ ok: false, reason: 'failed' })) : Promise.resolve(null)
  }
  // Claude in the client: started, or else the card that says why not and what pasting the sentence leaves open.
  async function callDutyBridge(agent, opts) {
    const woke = await startDutyAgent(agent, opts)
    if (woke?.ok === true) return
    if (woke?.reason === 'wide_allow' && !opts?.acceptWide) return showDutyWideCard(woke.detail, agent)
    const who = dutyAgentName(agent), reason = woke?.reason
    showDutyCopyCard(() => reason === 'untrusted' ? t('panel.c.duty.untrusted', { who })
      : reason === 'too_long' ? t('panel.c.duty.pathTooLong')
      : t('panel.c.duty.couldNotStart', { who }), agent)
  }
  // A card that waits for the person's decision: it stays until one of its two buttons is pressed, or until the duty
  // it was put up for has moved on (applyDuty). 「先不开」 is the same on both cards: only a duty just asked for is
  // closed; one that had been running and went quiet (重新开始) stays as it is.
  function holdDutyCard(title, lines, proceed) {
    dutyHeld = dutyState()
    // The duty the card was put up for: the one 「先不开」 closes, and no other asked for since.
    const shown = state.duty?.duty?.id
    closeDutyNote()
    const later = el('button', { type: 'button', class: 'primary', text: t('panel.c.duty.notNow'), onclick: guard(async () => {
      closeDutyHold()
      if (dutyState() === 'starting') await stopShownDuty(shown)
      dutyFastUntil = 0
      await refreshDuty()
    }) })
    $('duty-card').replaceChildren(el('strong', { text: title }), ...lines.map(text => el('p', { text })), el('div', { class: 'row' }, later, proceed))
    $('duty-card').setAttribute('aria-label', title)
    $('duty-card').hidden = false
  }
  // The client did not start the AI because the person's Claude settings let any command run (wide_allow, with the
  // rule it found): the AI on duty would not be held to Dazi's commands. Not now, or start all the same.
  function showDutyWideCard(detail, agent) {
    dutyCardAgain = () => showDutyWideCard(detail, agent)
    const rule = [...String(detail ?? '').trim()].slice(0, 80).join('')
    holdDutyCard(t('panel.c.duty.wide.title'), [rule ? t('panel.c.duty.wide.body', { rule }) : t('panel.c.duty.wide.bodyNoRule')],
      el('button', { type: 'button', class: 'ghost', text: t('panel.c.duty.wide.anyway'), onclick: guard(async () => {
        closeDutyHold()
        scheduleDuty()
        await callDutyBridge(agent, { acceptWide: true })
      }) }))
  }
  // The duty the card was put up for was given up meanwhile (nobody took it in time), as the server says now: it ends
  // one like that when it is read. Read in turn with the clock's looks, so an earlier look that comes back later is set
  // aside, and applied by whoever asks next.
  async function dutyGivenUp() {
    const givenUp = data => data?.state === 'off' && data.duty?.endReason === 'not_started'
    const asked = ++dutyAsked
    const data = await api('duty').catch(() => null)
    // Not read, or a later look is already on the page: what the page knows.
    if (!data || asked < dutyTaken) return givenUp(state.duty)
    dutyTaken = asked
    return givenUp(data)
  }
  // The sentence that starts a duty, copied for `agent`. Called in the click itself, with nothing awaited before it, the
  // copy is begun right there (some browsers allow it only so); the sentence is fixed, so what comes after does not
  // change it. Then the duty is looked at: one given up while a card was up (nobody took it in time) is asked for
  // again, so the pill says it is being started and is looked at.
  async function copyDutyPhrase(agent, copying = copyText(dutyPhrase())) {
    closeDutyHold()
    const again = await dutyGivenUp()
    if (again) {
      await api('duty/request', { method: 'POST', body: { agent } })
      dutyFastUntil = Date.now() + DUTY_START_WAIT_MS
    } else scheduleDuty()
    await dutyCopyNote(copying)
    if (again) await refreshDuty()
  }
  // The AI can only be started by pasting the sentence into a session of the person's own, which keeps all it is
  // allowed there: the limit on a duty's commands does not reach it. Said before anything is copied. `why`: the
  // sentence on why the client did not start it; `agent`: the AI the sentence is for.
  // `why` is a function, so the card can be drawn again in the other language.
  function showDutyCopyCard(why, agent) {
    dutyCardAgain = () => showDutyCopyCard(why, agent)
    holdDutyCard(t('panel.c.duty.open.title'), [why(), dutyOpenRisk()],
      el('button', { type: 'button', class: 'ghost', text: t('panel.c.duty.copyPhrase'), onclick: guard(() => copyDutyPhrase(agent)) }))
  }
  // An AI no limit of Dazi's would hold (gated, above): before it is started, every time, the card says so. 「继续」 has
  // the client start it where it can; where that does not come off, or there is no client (a browser), the sentence is
  // copied at once for the person to paste, with no second card.
  function showDutyOpenCard(agent) {
    dutyCardAgain = () => showDutyOpenCard(agent)
    const who = dutyAgentName(agent), advice = dutyAgentAdvice(agent)
    holdDutyCard(t('panel.c.duty.open.title'), [!inClient() ? t('panel.c.duty.open.web') : advice ? t('panel.c.duty.open.noLimitAdvice', { who, advice }) : t('panel.c.duty.open.noLimit', { who }), dutyOpenRisk()],
      el('button', { type: 'button', class: 'ghost', text: t('panel.c.duty.open.go'), onclick: guard(async () => {
        if (typeof window.__zhiyuanShell?.duty?.start !== 'function') return copyDutyPhrase(agent)
        closeDutyHold()
        scheduleDuty()
        if ((await startDutyAgent(agent))?.ok !== true) await copyDutyPhrase(agent)
      }) }))
  }
  // The first time, a card says who will be on duty, for what, and how the person is found; after that one click starts
  // it. What limits the AI on duty is said as it will be for the one chosen.
  function showDutyCard(settings, agent) {
    dutyCardAgain = () => showDutyCard(settings, agent)
    const watched = (settings?.watchGroups || []).length, who = dutyAgentName(agent), advice = dutyAgentAdvice(agent)
    const begin = el('button', { type: 'button', class: 'primary', text: t('panel.c.duty.card.begin'), onclick: guard(async () => {
      begin.disabled = true
      try { await api('duty/settings', { method: 'PUT', body: { confirmed: true } }) } finally { begin.disabled = false }
      await wakeDuty(agent)
    }) })
    $('duty-card').replaceChildren(
      el('strong', {}, t('panel.c.duty.card.title'), el('span', { class: 'duty-tag', text: t('panel.c.duty.beta') })),
      el('dl', {},
        el('dt', { text: t('panel.c.duty.card.who') }), el('dd', { text: who }),
        el('dt', { text: t('panel.c.duty.card.what') }), el('dd', { text: watched ? t('panel.c.duty.card.takesGroups', { count: watched }) : t('panel.c.duty.card.takes') }),
        el('dt', { text: t('panel.c.duty.card.unsure') }), el('dd', { text: t('panel.c.duty.card.unsureHow') })),
      el('p', { text: dutyAgentGated(agent) ? t('panel.c.duty.card.gated')
        : advice ? t('panel.c.duty.card.ungatedAdvice', { who, advice }) : t('panel.c.duty.card.ungated', { who }) }),
      el('div', { class: 'row' }, begin, el('button', { type: 'button', class: 'ghost', text: t('panel.c.duty.card.rules'), onclick: () => openDutyPage('rules') })))
    $('duty-card').setAttribute('aria-label', t('panel.c.duty.card.title'))
    $('duty-card').hidden = false
  }
  function showDutyDispatchUndo(text, undo) {
    showDutyNote(text, el('button', { type: 'button', text: t('panel.c.duty.dispatch.undo'), onclick: guard(() => {
      closeDutyNote()
      return undo()
    }) }), null, 8000)
  }
  async function startDutyDispatch(fromPill = false, reclaim = false, takeLead = false) {
    closeDutyPops()
    dutyBusy = true; renderDuty()
    try {
      const userId = state.me.id
      const before = await api('duty')
      if (state.me?.id !== userId) return true
      // A stale panel can still show the switch as off. The start endpoint also returns an already active duty.
      if (!reclaim && before.duty?.mode === 'dispatch' && before.state !== 'off' &&
          (before.state !== 'broken' || !ownsDutyDispatch(userId, before.duty.id))) {
        dutyTaken = ++dutyAsked
        applyDuty(before)
        return true
      }
      const agent = before.state !== 'off' ? before.duty?.dispatchAgent : state.agentPrefs?.effectiveDutyAgent
      const { duty } = await api('duty/dispatch/start', { method: 'POST', body: { device: dutyDispatchDevice(), ...(takeLead ? { takeLead: true } : {}),
        ...(['claude', 'codex', 'antigravity'].includes(agent) ? { agent } : {}) } })
      if (state.me?.id !== userId) return true
      if (duty?.mode === 'dispatch' && duty.state === 'on') {
        rememberDutyDispatchOwner(userId, duty.id)
        state.dutyTaken = null
      }
      dutyDispatchDenied = ''
      if (dutyState() === 'broken') haltDutyDispatch()
      // A refresh sent before this write may still have the former duty.
      dutyTaken = ++dutyAsked
      const counts = state.duty?.duty?.id === duty?.id ? state.duty.counts : {}
      applyDuty({ state: duty?.state, duty, counts })
      if (fromPill) showDutyDispatchUndo(t('panel.c.duty.dispatch.started'), () => {
        if (isDispatchDuty() && state.duty.duty.id === duty.id && dutyState() !== 'off') return stopDutyDispatch(duty.id, false)
      })
    } catch (error) {
      if ([404, 405, 501].includes(error?.status)) {
        dutyDispatchUnsupported = true
        if (fromPill) return false
      }
      if (error?.status === 403 && error.code === 'PANEL_SIGN_IN_NEEDED') gate(t('panel.c.duty.dispatch.signIn'))
      else if (error?.status === 409 && error.code === 'DUTY_MODE_CONFLICT') {
        await refreshDuty()
        toast(error.message, 'warn')
      } else toast(t('panel.c.duty.dispatch.startFailed'), 'warn')
    } finally { dutyBusy = false; renderDuty() }
    return true
  }
  async function stopDutyDispatch(id, undo = true) {
    if (!id || dutyDispatchStopping) return
    const stoppedRun = dutyDispatchRun
    dutyDispatchStopping = true
    closeDutyNote()
    haltDutyDispatch()
    try {
      const { duty, stale } = await api('duty/stop', { method: 'POST', body: { dutyId: id } })
      dutyTaken = ++dutyAsked
      dutyFastUntil = 0
      if (stale) {
        await refreshDuty()
        if (dutyLogIdle()) renderSettings('duty')
        return
      }
      await cancelDutyDispatchSessions(stoppedRun, state.me?.id, id)
      applyDuty({ state: 'off', duty })
      if (undo && canDispatchDuty()) showDutyDispatchUndo(t('panel.c.duty.dispatch.stopped'), () => {
        if (dutyState() === 'off' && !dutyBusy) return startDutyDispatch()
      })
      else toast(t('panel.c.duty.dispatch.stopped'))
      if (dutyLogIdle()) renderSettings('duty')
    } catch (error) {
      if (error?.status === 403 && error.code === 'PANEL_SIGN_IN_NEEDED') {
        dutyDispatchDenied = shownDutyDispatchKey()
        gate(t('panel.c.duty.dispatch.signIn'))
      } else {
        toast(error?.code === 'DUTY_MODE_CONFLICT' ? error.message : t('panel.c.duty.dispatch.stopFailed'), 'warn')
        await refreshDuty()
      }
    } finally {
      dutyDispatchStopping = false
      syncDutyDispatch()
    }
  }
  const onDutyPill = guard(async () => {
    const st = dutyState()
    if (st === 'on' || st === 'broken') {
      const opening = $('duty-menu').hidden
      closeDutyPops()
      $('duty-menu').hidden = !opening
      $('duty-pill').setAttribute('aria-expanded', String(opening))
      return
    }
    if (st !== 'off' || dutyBusy) return
    if (!$('duty-card').hidden) return closeDutyPops()
    if (canDispatchDuty() && await startDutyDispatch(true)) return
    dutyBusy = true; renderDuty()
    let settings, agent
    try { [settings, agent] = await Promise.all([api('duty/settings'), dutyAgentChoice()]) } finally { dutyBusy = false; renderDuty() }
    if (settings?.confirmed) return wakeDuty(agent)
    await showDutyCard(settings, agent)
  })
  // Turns off the duty the page showed (`id`, its duty.id) and no other: one begun since is left as it is. Answers
  // whether it was still that one (the server says stale otherwise).
  async function stopShownDuty(id) {
    const out = await api('duty/stop', { method: 'POST', ...(id ? { body: { dutyId: id } } : {}) })
    return out?.stale !== true
  }
  // The duty shown is turned off. Where another had begun meanwhile, nothing is said: the page shows what is there now.
  const stopDuty = guard(async () => {
    closeDutyPops()
    if (isDispatchDuty()) return stopDutyDispatch(state.duty.duty.id)
    const stopped = await stopShownDuty(state.duty?.duty?.id)
    dutyFastUntil = 0; closeDutyNote()
    if (stopped) toast(t('panel.c.duty.stopped'))
    await refreshDuty()
    if (dutyLogIdle()) renderSettings('duty')
  })
  function openDutyPage(part) {
    closeDutyPops()
    state.dutyTab = part
    state.settingsTab = 'duty'
    show('settings')
  }
  // The record asked for by a link (#duty, after a ticket as &duty): kept for this tab only and taken once, so it is
  // still opened after a sign-in has taken the page elsewhere and back. Someone 值守 is not open to stays where they are.
  const DUTY_TO_OPEN = 'dazi-open-duty'
  const dutyInLink = hash => /(?:^#|&)duty(?:&|$)/.test(String(hash || ''))
  function rememberDutyToOpen() {
    try { sessionStorage.setItem(DUTY_TO_OPEN, '1') } catch { /* storage off: this load only */ }
  }
  function takeDutyToOpen() {
    try {
      const asked = sessionStorage.getItem(DUTY_TO_OPEN) === '1'
      sessionStorage.removeItem(DUTY_TO_OPEN)
      return asked
    } catch { return false }
  }
  function openDutyRecord() {
    if (state.duty && !state.dutyOff) openDutyPage('log')
  }

  // A duty's summary is kept as words in its person's language when it was turned off (duty.summary.*: 值守已关：… /
  // Duty is off: …): the record shows what follows those opening words, in either language.
  const dutySummaryRest = summary => String(summary || '').trim().replace(/^(?:值守已关|Duty is off)[：:.]?\s*/, '')
  // Said at the top of both parts of 设置 › 值守: it is an experiment.
  const dutyBetaNote = () => el('p', { class: 'duty-beta-note' }, el('span', { class: 'duty-tag', text: t('panel.c.duty.beta') }), el('span', { text: t('panel.c.duty.betaNote') }))
  // A sentence with one part drawn as its own node: the words around it come from the key, which names the part {part}.
  const dutySentence = (key, node) => { const [before, after = ''] = t(key).split('{part}'); return [before, node, after].filter(piece => piece !== '') }
  // In the other language the pill and the line under it are drawn again, and so is the card that is up.
  I18N.onChange(() => {
    renderDuty()
    if (dutyCardAgain && $('duty-card') && !$('duty-card').hidden) dutyCardAgain()
  })
  // 设置 › 值守: 记录 (what the AI took, what waits for me first) and 规则和设置.
  // What an item of the record is: urgent or not, the group it came in, and the start of the message.
  function dutyItemWhat(item) {
    const text = plainSnippet(item.preview || '', 90), group = item.groupName
    if (item.urgent) return group ? t('panel.c.duty.item.urgentInGroup', { group, text }) : t('panel.c.duty.item.urgentText', { text })
    return group ? t('panel.c.duty.item.inGroup', { group, text }) : text
  }
  async function renderDutySettings(host, stale) {
    const part = state.dutyTab === 'rules' ? 'rules' : 'log'
    const pick = el('div', { class: 'seg', role: 'group', 'aria-label': t('panel.c.duty.tabsLabel') }, ...[['log', t('panel.c.duty.tab.log')], ['rules', t('panel.c.duty.tab.rules')]].map(([value, text]) =>
      el('button', { type: 'button', 'aria-pressed': String(part === value), text, onclick: () => { state.dutyTab = value; renderSettings('duty') } })))
    if (part === 'rules') return renderDutyRules(host, stale, pick)
    restoreDutyAnswer()
    const [, found, tracking] = await Promise.all([refreshDuty(), api('duty/items'), api('duty/following').catch(() => null)])
    if (stale()) return
    const st = dutyState(), who = dutyAgentName(state.duty?.duty?.agent), ended = state.duty?.duty
    const waits = item => item.state === 'escalated' && !item.ownerAnsweredAt
    // An answer is carried by the AI on duty, and only for what this duty took: what an earlier one left is the person's to reply to.
    const carried = item => (st === 'on' || st === 'broken') && Boolean(item.dutyId) && item.dutyId === ended?.id
    // The conversation the thing came in, at the message itself where it is still on the page.
    const openSource = guard(async item => {
      if (item.source === 'group' && item.groupId) return jumpToGroupMessage(item.groupId, item.messageId, { notFound: t('panel.c.duty.olderMessage') })
      if (!item.fromId) return
      await openConversation(item.fromId)
      if (item.messageId) requestAnimationFrame(() => flashTimelineNode(`msg:${item.messageId}`))
    })
    // What came later in a conversation that still waited for the person was put with the item that waits (follows):
    // it is listed right under that one, oldest first, and the two go up the list together.
    const listed = found.items || [], known = new Set(listed.map(item => item.id)), at = item => +new Date(item.createdAt) || 0
    const under = item => item.follows && known.has(item.follows) ? item.follows : ''
    const tails = new Map()
    for (const item of listed) if (under(item)) tails.set(under(item), [...(tails.get(under(item)) || []), item].sort((a, b) => at(a) - at(b)))
    const tail = item => tails.get(item.id) || []
    const waiting = item => waits(item) || tail(item).some(waits)
    const items = listed.filter(item => !under(item)).sort((a, b) => Number(waiting(b)) - Number(waiting(a)) || at(b) - at(a)).flatMap(item => [item, ...tail(item)])
    const row = item => {
      const from = item.fromName || t('panel.c.duty.colleague')
      const answered = item.state === 'escalated' && !waits(item)
      // Answered, and the AI has not said it under the original yet (answerUndelivered): it waits to be said, by the AI
      // on duty while that one runs, by the person once it is off. A server from before says 你已答复.
      const unsaid = answered && item.answerUndelivered === true
      const tag = DUTY_ITEM_TAGS[item.state]
      const [label, tone] = unsaid ? [t('panel.c.duty.item.unsaid'), ''] : answered ? [t('panel.c.duty.item.answered'), ''] : tag ? [t(tag[0]), tag[1]] : [String(item.state || ''), '']
      const more = []
      if (item.state === 'escalated') {
        if (item.follows) more.push(el('div', {}, el('b', { text: t('panel.c.duty.item.ask') }), t('panel.c.duty.item.follow')))
        else if (item.ask) more.push(el('div', {}, el('b', { text: t('panel.c.duty.item.ask') }), item.ask))
        if (item.suggest) more.push(el('div', {}, el('b', { text: t('panel.c.duty.item.suggest') }), item.suggest))
        if (tail(item).length) more.push(el('div', {}, el('b', { text: tail(item).every(next => next.fromId === item.fromId) ? t('panel.c.duty.item.moreSame', { count: tail(item).length }) : t('panel.c.duty.item.more', { count: tail(item).length }) })))
        if (answered && item.ownerAnswer) more.push(el('div', {}, el('b', { text: t('panel.c.duty.item.yourAnswer') }), item.ownerAnswer))
        if (unsaid) more.push(el('div', { text: carried(item) ? t('panel.c.duty.item.notSaidYet') : st === 'off' ? t('panel.c.duty.item.offReply') : t('panel.c.duty.item.otherDuty') }))
      }
      if (item.state === 'skipped' && item.note) more.push(el('div', { text: item.note }))
      if (item.state === 'declined' && item.note) more.push(el('div', {}, el('b', { text: t('panel.c.duty.item.whyNot') }), item.note))
      if (waits(item) && !carried(item)) more.push(el('div', { text: st === 'off' ? t('panel.c.duty.item.offReplyThis') : t('panel.c.duty.item.otherDuty') }))
      else if (waits(item)) {
        const box = el('input', { class: 'settings-input', type: 'text', maxlength: '500', placeholder: t('panel.c.duty.item.answerPlaceholder'), 'aria-label': t('panel.c.duty.item.answerLabel', { name: from }) })
        const send = el('button', { type: 'button', class: 'primary', text: t('panel.c.duty.item.answer'), disabled: true, onclick: guard(async () => {
          const text = box.value.trim()
          if (!text) return
          send.disabled = true
          try { await api(`duty/items/${encodeURIComponent(item.id)}/answer`, { method: 'POST', body: { text } }) } catch (error) {
            send.disabled = false
            if (error?.code !== 'PANEL_SIGN_IN_NEEDED') throw error
            // This page was opened with a link from the Skill. Answering is the person's own decision, so they sign in
            // once; what they wrote is kept, and the record is opened again, for when they are back.
            try { sessionStorage.setItem(DUTY_ANSWER_KEY, JSON.stringify({ user: state.me?.id, item: item.id, text: box.value })) } catch { /* typed again */ }
            rememberDutyToOpen()
            toast(t('panel.c.duty.item.signInFirst'), 'warn')
            // The session kept here is the one that was refused: with it gone, the sign-in page asks (see pressCardButton).
            setTimeout(() => { dropSession(); location.assign(signInPage()) }, 1200)
            return
          }
          dutyAnswers.delete(item.id)
          toast(t('panel.c.duty.item.answeredToast'))
          await renderSettings('duty')
        }) })
        if (dutyAnswers.get(item.id)) { box.value = dutyAnswers.get(item.id); send.disabled = !box.value.trim() }
        box.addEventListener('input', () => { dutyAnswers.set(item.id, box.value); send.disabled = !box.value.trim() })
        box.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); send.click() } })
        more.push(el('div', { class: 'settings-inline-form' }, box, send))
      }
      return el('div', { class: `duty-item${under(item) ? ' is-follow' : ''}`, 'data-duty-item': item.id, ...(isDispatchDuty() && ['pending', 'claimed'].includes(item.state) ? { 'data-duty-dispatch-open': '' } : {}) },
        el('div', { class: 'duty-item-head' },
          el('time', { text: when(item.createdAt) }),
          el('button', { type: 'button', class: 'duty-item-what', title: t('panel.c.duty.item.open'), onclick: () => openSource(item) },
            el('strong', { text: from }), dutyItemWhat(item)),
          el('span', { class: `duty-tag${tone ? ` ${tone}` : ''}`, 'data-duty-label': label, text: label })),
        more.length ? el('div', { class: 'duty-item-more' }, ...more) : null)
    }
    // Off, with a duty behind it: what that one came to, said first.
    const sums = dutySummaryRest(ended?.summary)
    const summary = st === 'off' && sums ? el('div', { class: 'duty-item' }, el('div', { class: 'duty-item-head' },
      el('time', { text: when(ended.endedAt) }), el('span', {}, el('strong', { text: t('panel.c.duty.summary') }), t('panel.c.duty.summaryText', { text: sums })), el('span', { class: 'duty-tag', text: t('panel.c.duty.ended') }))) : null
    const today = new Date().toDateString()
    const dated = [...items.map(item => item.createdAt), summary ? ended.endedAt : null].some(at => at && new Date(at).toDateString() !== today)
    // A duty running with no limit on its commands says so right under that, and how to have one (the status line says
    // it too).
    const open = (st === 'on' || st === 'broken') && !isDispatchDuty() && ended?.gated === false
    host.replaceChildren(
      dutyBetaNote(),
      el('div', { class: 'settings-lead' }, el('span', { text: { on: t('panel.c.duty.page.on', { who }), broken: t('panel.c.duty.page.broken', { who }), starting: t('panel.c.duty.page.starting', { who }), off: t('panel.c.duty.page.off') }[st] }), pick),
      ...(open ? [el('p', { class: 'duty-open-note' }, ...dutySentence('panel.c.duty.page.open', el('span', { text: t('panel.c.duty.page.openTitle') })))] : []),
      ...(tracking?.items?.length ? [el('h3', { text: t('panel.c.duty.following') }), ...tracking.items.map(entry => {
        const action = value => el('button', { type: 'button', class: 'ghost', text: t('panel.c.duty.' + value), onclick: guard(async () => {
          const { kind, messageId, threadId, lineKey, groupId } = entry
          await api('duty/following', { method: 'POST', body: { action: value, kind, messageId, threadId, lineKey, groupId } })
          await renderSettings('duty')
        }) })
        return el('div', { class: 'duty-item' }, el('div', { class: 'duty-item-head' },
          el('time', { text: when(entry.since) }), el('span', { text: [entry.groupName, entry.to?.name, entry.what || entry.preview].filter(Boolean).join(' · ') }),
          el('span', {}, action('finish'), action('release'))))
      })] : []),
      el('div', { class: `duty-log${dated ? ' has-dates' : ''}` }, summary, ...items.map(row)),
      ...(items.length ? [] : [el('p', { class: 'settings-note', text: t('panel.c.duty.page.empty') })]))
    if (isDispatchDuty()) paintDutyDispatchFailures(readDutyDispatchRecords(shownDutyDispatchKey()))
  }

  async function renderDutyRules(host, stale, pick) {
    const [, found] = await Promise.all([refreshDuty(), api('duty/settings')])
    if (stale()) return
    // What is being changed stays while the person looks at the record and comes back; saved or put back, it starts anew.
    const draft = dutyDraft ??= { rules: {}, extra: String(found.extra || ''), watch: new Set(found.watchGroups || []), excluded: new Set(found.excludeGroups || []), tellDecided: found.tellDecided || 'evening', remind: Number(found.remindMinutes ?? 30) }
    const again = () => state.settingsTab === 'duty' && $('settings')?.classList.contains('on') ? renderSettings('duty') : undefined
    const rows = text => Math.min(14, Math.max(2, String(text).split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(line.length / 44)), 0)))
    const rules = (found.rules || []).map(rule => {
      const head = el('div', { class: 'duty-rule-head' }, el('span', { text: rule.title }),
        rule.locked ? el('span', { class: 'duty-tag', text: t('panel.c.duty.rules.locked') }) : null,
        !rule.locked && rule.changed ? el('button', { type: 'button', class: 'act-link', text: t('panel.c.duty.rules.resetOne'), onclick: guard(async () => {
          await api('duty/settings/reset', { method: 'POST', body: { key: rule.key } })
          delete draft.rules[rule.key]
          toast(t('panel.c.duty.rules.resetOneDone'))
          await again()
        }) }) : null)
      if (rule.locked) return el('div', { class: 'duty-rule' }, head, el('div', { class: 'duty-rule-locked', text: rule.text }))
      const text = draft.rules[rule.key] ?? rule.text ?? ''
      const box = el('textarea', { rows: String(rows(text)), maxlength: '4000', 'aria-label': rule.title, 'data-duty-rule': rule.key })
      box.value = text
      box.addEventListener('input', () => { draft.rules[rule.key] = box.value })
      return el('div', { class: 'duty-rule' }, head, box)
    })
    const extra = el('textarea', { rows: '3', maxlength: '2000', placeholder: t('panel.c.duty.rules.extraPlaceholder'), 'aria-label': t('panel.c.duty.rules.extra') })
    extra.value = draft.extra
    const count = el('span', { class: 'duty-count', text: `${draft.extra.length} / 2000` })
    extra.addEventListener('input', () => { draft.extra = extra.value; count.textContent = `${extra.value.length} / 2000` })
    // The groups this person is in; the one the duty itself runs in is not for picking.
    const groups = (state.groupsOn ? state.groups : []).filter(g => !g.archived && !g.duty)
    const watch = groups.map(g => {
      const mode = el('select', { 'aria-label': g.name },
        ...['default', 'all', 'off'].map(value => el('option', { value, text: t('panel.c.duty.rules.groupMode.' + value) })))
      mode.value = draft.excluded.has(g.id) ? 'off' : draft.watch.has(g.id) ? 'all' : 'default'
      mode.addEventListener('change', () => {
        draft.watch.delete(g.id)
        draft.excluded.delete(g.id)
        if (mode.value === 'all') draft.watch.add(g.id)
        if (mode.value === 'off') draft.excluded.add(g.id)
      })
      return el('label', {}, el('span', { text: g.kind === 'project' ? `# ${g.name}` : g.name }), mode)
    })
    const tell = el('input', { type: 'checkbox', onchange: event => { draft.tellDecided = event.target.checked ? 'now' : 'evening' } })
    tell.checked = draft.tellDecided === 'now'
    tell.setAttribute('aria-label', t('panel.c.duty.rules.tell'))
    const remind = el('div', { class: 'seg', role: 'group', 'aria-label': t('panel.c.duty.rules.remind') }, ...[[15, t('panel.c.client.minutes', { count: 15 })], [30, t('panel.c.client.minutes', { count: 30 })], [60, t('panel.c.duty.rules.hours', { count: 1 })], [0, t('panel.c.duty.rules.noRemind')]].map(([value, text]) =>
      el('button', { type: 'button', 'aria-pressed': String(draft.remind === value), text, onclick: event => { draft.remind = value; for (const b of remind.children) b.setAttribute('aria-pressed', String(b === event.currentTarget)) } })))
    const save = el('button', { type: 'button', class: 'primary', text: t('common.action.save'), onclick: guard(async () => {
      save.disabled = true
      try {
        await api('duty/settings', { method: 'PUT', body: { rules: Object.entries(draft.rules).map(([key, text]) => ({ key, text })), extra: draft.extra, watchGroups: [...draft.watch], excludeGroups: [...draft.excluded], remindMinutes: draft.remind, ...(found.tellDecided ? { tellDecided: draft.tellDecided } : {}) } })
      } finally { save.disabled = false }
      dutyDraft = null
      toast(t('panel.c.duty.rules.saved'))
      await again()
    }) })
    const reset = el('button', { type: 'button', class: 'act-link', text: t('panel.c.duty.rules.resetAll'), onclick: guard(async () => {
      if (!await askKbConfirm({ title: t('panel.c.duty.rules.resetAll'), message: t('panel.c.duty.rules.resetAllMessage'), okText: t('panel.c.duty.rules.resetAllOk'), danger: true })) return
      await api('duty/settings/reset', { method: 'POST' })
      dutyDraft = null
      toast(t('panel.c.duty.rules.resetAllDone'))
      await again()
    }) })
    host.replaceChildren(
      dutyBetaNote(),
      el('div', { class: 'settings-lead' }, el('span', { text: t('panel.c.duty.rules.lead') }), pick),
      ...rules,
      el('div', { class: 'duty-rule' }, el('div', { class: 'duty-rule-head' }, el('span', { text: t('panel.c.duty.rules.extra') })), extra, count),
      el('p', { class: 'settings-sub-label', text: t('panel.c.duty.rules.watchLabel') }),
      el('p', { class: 'settings-parent-note', text: t('panel.c.duty.rules.watchNote') }),
      watch.length ? el('div', { class: 'duty-groups' }, ...watch) : el('p', { class: 'settings-parent-note', text: t('panel.c.duty.rules.noGroups') }),
      ...(found.tellDecided ? [settingsRow(t('panel.c.duty.rules.tell'), t('panel.c.duty.rules.tellHint'), [tell])] : []),
      settingsRow(t('panel.c.duty.rules.remind'), t('panel.c.duty.rules.remindHint'), [remind]),
      el('div', { class: 'duty-foot' }, save, reset))
  }

  // Opening 设置 draws its tab and a click on a tab draws again, while the project list is a few requests away. Only the
  // draw started last is put on the page: one that comes back after it would close a project opened in the newer list
  // meanwhile, or put the project list under another tab.
  let settingsDraw = 0
  // 主题色 by name, in the page's language (the colours themselves are ACCENTS).
  const accentName = value => t({ blue: 'panel.c.prefs.accentBlue', teal: 'panel.c.prefs.accentTeal', violet: 'panel.c.prefs.accentViolet', olive: 'panel.c.prefs.accentOlive', graphite: 'panel.c.prefs.accentGraphite' }[value] || 'panel.c.prefs.accentBlue')
