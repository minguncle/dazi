
  // ---- 目标群：一件活一行（以下几个判断不碰页面，用例从页面里原样取出来跑） ----
  // 席位找主人：只认服务端发消息时定下的 seatCall（在跑目标里的席位、普通消息、明确点名本人；广播、席位之间、派活都不算）。
  function isSeatCall(m) {
    return Boolean(m && !m.recalled && m.seatCall)
  }

  // 还等主人回的席位来信：主人没按已阅、也没亲自回复过的。按发出先后排，同一条只算一次。
  function pendingSeatCalls(messages, meId) {
    const list = Array.isArray(messages) ? messages : []
    const answered = new Set(list.filter(r => r && !r.recalled && r.fromId === meId && !r.fromAgent && r.replyToId).map(r => r.replyToId))
    // 同一条有好几份（页里的、服务端另给的）：只要有一份已撤回或已答完，它就不再等人，哪怕别的那份还旧。
    const seen = new Set(list.filter(m => m && (m.recalled || m.callDone)).map(m => m.id))
    return list.filter(m => isSeatCall(m) && m.fromId === meId && !m.callDone && m.receipt?.mine !== 'human' && !answered.has(m.id) && !seen.has(m.id) && seen.add(m.id))
      .sort((a, b) => (a.seq || 0) - (b.seq || 0))
  }

  // 一个群里能找到的席位来信：当前页里的，加上服务端另给的、还没展示给本人的（可能在更早的页里）。
  function seatCallSource(detail) {
    return [...(detail?.seatCalls || []), ...(detail?.messages || [])]
  }

  // 这次真的展示给本人的、还没记成看过的席位来信。isShown(id)：这条此刻在本人眼前（时间线里渲染出来了，或在输入框上方那行）。
  function seatCallsShown(messages, meId, isShown) {
    const ids = new Set()
    for (const m of Array.isArray(messages) ? messages : []) {
      if (isSeatCall(m) && m.fromId === meId && !m.callSeen && isShown(m.id)) ids.add(m.id)
    }
    return [...ids]
  }

  // 群顶「未了结的活」：有目标的群里，派给 Agent 的活只有在时间线上已经有它那一行时才不重复列；不在当前页的仍列在这里。
  function pinOpenTasks(openTasks, { goal = false, shownIds = new Set() } = {}) {
    return (Array.isArray(openTasks) ? openTasks : []).filter(taskItem => taskItem && !taskItem.recalled && (taskItem.task ? taskItem.task.open > 0 : true) &&
      !(goal && (taskItem.task?.people || []).length && taskItem.task.people.every(p => p.agent) && shownIds.has(taskItem.id)))
  }

  // 侧栏一行的标记：席位等你定（红）> @我 / 派给我（橙）> 普通未读（黑，免打扰灰）。席位等你定不受免打扰、已收起影响。
  function sideRowBadge(item) {
    const asksMe = (item.calls || 0) > 0
    const needsMe = asksMe || (item.mentions || 0) + (item.openForMe || 0) + (item.votes || 0) > 0
    const dot = asksMe ? 'ask' : needsMe ? 'mention' : ((item.unread > 0 && !item.settled) || item.openTask) ? (item.muted ? 'muted' : 'plain') : ''
    const tag = asksMe ? t('panel.b.needsYou') : item.votes > 0 ? t('panel.b.side.vote') : item.mentions > 0 ? t('panel.b.side.mention') : item.openForMe > 0 ? t('panel.b.side.assigned') : item.archived ? t('panel.b.side.archived') : ''
    const bold = needsMe || (item.unread > 0 && !item.muted && !item.settled) || Boolean(item.openTask)
    return { asksMe, needsMe, dot, tag, bold }
  }

  // 侧栏「待看」和标题里的数：席位等你定、@我、派给我都算；普通未读在免打扰、已收起、已归档的群里不算。
  // 群里待投的决策在打开群之前也是一条 @我：@我 和待投两样取大的，不重复算。
  function actionableCount(dmEntries, groupEntries) {
    return (dmEntries || []).reduce((s, x) => s + (x.unread || 0) + (x.votes || 0), 0) +
      (groupEntries || []).reduce((s, x) => s + (x.calls || 0) + Math.max(x.mentions || 0, x.votes || 0) + (x.openForMe || 0) +
        (!x.muted && !x.settled && !x.archived ? (x.unread || 0) : 0), 0)
  }

  // 把派给 Agent 的活收成一行。一件活 = 一条派活消息，加上回复链挂在它下面的回报、退回、Agent 的过程话；
  // 人说的话、席位找主人的话、搭子的话不收，留在时间线上。返回每件活的一行，以及每条被收走的消息归哪件活。
  function foldGoalTasks(messages, { seats = [], nowMs = Date.now(), freshMs = 30 * 60 * 1000 } = {}) {
    const NAMES = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', dsh: 'DeepSeek', workbuddy: 'WorkBuddy' }
    const OPEN = new Set(['unread', 'read', 'working'])
    // What each step is (act, what the folding goes by) and the word its line shows (verb).
    const VERBS = { sent: 'panel.b.goal.step.sent', back: 'panel.b.goal.step.back', more: 'panel.b.goal.step.more', report: 'panel.b.goal.step.report', decline: 'panel.b.goal.step.decline', progress: 'panel.b.goal.step.progress' }
    const verbOf = act => VERBS[act] ? t(VERBS[act]) : ''
    const list = (Array.isArray(messages) ? messages : []).filter(Boolean).slice().sort((a, b) => (a.seq || 0) - (b.seq || 0))
    const lines = new Map(), owner = new Map(), byId = new Map(list.map(m => [m.id, m]))
    const agentName = a => NAMES[a] || a || ''
    const seatOf = p => seats.find(s => s && s.userId === p.id && (s.agent || '') === (p.agent || ''))
    const firstLine = text => String(text || '').split('\n').map(x => x.trim()).find(Boolean) || ''
    const isCall = m => Boolean(m.seatCall)
    const layer = m => typeof parseMessageLayers === 'function' ? parseMessageLayers(m.body || '').humanBody : (m.body || '')
    const fullOf = m => ({ body: String(layer(m) || '').trim(), attachments: Array.isArray(m.attachments) ? m.attachments : [] })
    const agentTask = m => m.kind === 'task' && !m.recalled && (m.task?.people || []).length > 0 && m.task.people.every(p => p.agent)
    const folds = m => !m.recalled && !m.system && m.fromId !== 'dazi' && !isCall(m) && (m.kind === 'report' || m.kind === 'task' || Boolean(m.fromAgent))
    for (const m of list) {
      const root = m.replyToId && owner.get(m.replyToId)
      if (root && folds(m)) {
        const line = lines.get(root)
        owner.set(m.id, root)
        const parent = byId.get(m.replyToId)
        let act = ''
        if (m.kind === 'report') {
          const reporter = (parent?.task?.people || []).find(p => p.id === m.fromId && (p.agent || '') === (m.fromAgent || '')) ||
            (parent?.task?.people || []).find(p => p.id === m.fromId)
          act = reporter?.state === 'declined' ? 'decline' : 'report'
        } else if (m.kind === 'task') {
          act = parent?.kind === 'report' ? 'back' : 'more'
          line.current = m
        }
        line.steps.push({ id: m.id, at: m.sentAt || '', fromId: m.fromId || '', agent: m.fromAgent || '', who: m.fromAgent ? agentName(m.fromAgent) : (m.from || ''), act, verb: verbOf(act), text: firstLine(m.body) || (m.kind === 'report' ? t('panel.b.goal.step.reportEmpty') : ''), event: m.event || '', ...fullOf(m) })
        continue
      }
      if (agentTask(m) && !owner.has(m.id)) {
        owner.set(m.id, m.id)
        lines.set(m.id, { id: m.id, seq: m.seq || 0, title: firstLine(m.body) || t('panel.b.goal.untitled'), from: m.fromAgent ? agentName(m.fromAgent) : (m.from || ''), current: m,
          steps: [{ id: m.id, at: m.sentAt || '', fromId: m.fromId || '', agent: m.fromAgent || '', who: m.fromAgent ? agentName(m.fromAgent) : (m.from || ''), act: 'sent', verb: verbOf('sent'), text: firstLine(m.body), ...fullOf(m) }] })
      }
    }
    for (const line of lines.values()) {
      const people = (line.current.task?.people || []).filter(p => p.state !== 'cancelled')
      const open = people.filter(p => OPEN.has(p.state))
      const shown = people.length ? people : (line.current.task?.people || [])
      line.who = fmt.list([...new Set(shown.map(p => p.agent ? agentName(p.agent) : (p.name || '')))], { style: 'narrow' })
      line.people = shown.map(p => ({ id: p.id, name: p.name || '', agent: p.agent || '', state: p.state || '' }))
      const lastStep = line.steps[line.steps.length - 1]
      // 进行中的回报（group-reply --working）记在各人的指派上，不是一条消息：每个在做的人一步，带上它附的文件。
      // 文件挂在这件活的派活消息上，打开时按那条消息的编号去取。
      const progress = open.filter(p => p.state === 'working' && (p.note || (p.attachments || []).length))
        .sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')))
      const working = progress.filter(p => p.note).at(-1)
      for (const p of progress) {
        line.steps.push({ id: `${line.current.id}:note:${p.id}:${p.agent || ''}`, attachMsgId: line.current.id, at: p.at || '', fromId: p.id, agent: p.agent || '',
          who: p.agent ? agentName(p.agent) : (p.name || ''), act: 'progress', verb: verbOf('progress'), text: firstLine(p.note), body: String(p.note || '').trim(), attachments: Array.isArray(p.attachments) ? p.attachments : [] })
      }
      if (!people.length) { line.state = 'cancel'; line.last = t('panel.b.goal.last.cancelled') }
      else if (!open.length) {
        const report = [...line.steps].reverse().find(s => s.act === 'report' || s.act === 'decline')
        if (people.some(p => p.state === 'done')) { line.state = 'done'; line.last = report?.act === 'report' ? report.text : t('panel.b.goal.last.done') }
        // A decline that came without a word is the server's own sentence (groups.event.reportDeclined, 不处理 / Declined,
        // said in the reader's language): not repeated after 不做. A record from before events is that sentence in Chinese.
        else { const unsaid = !report?.text || report.event === 'groups.event.reportDeclined' || report.text === '不处理'; line.state = 'declined'; line.last = unsaid ? t('panel.b.goal.last.declined') : t('panel.b.goal.last.declinedWith', { reason: report.text }) }
        const doneAt = Date.parse(people.map(p => p.at || '').sort().pop() || '')
        line.fresh = line.state === 'done' && Number.isFinite(doneAt) && nowMs - doneAt < freshMs
      } else {
        const states = open.map(p => seatOf(p))
        const gone = states.find(s => s && s.state === 'offline')
        if (gone) { line.state = 'stall'; line.last = gone.offlineReason === 'quiet' ? t('panel.b.goal.last.seatQuiet') : t('panel.b.goal.last.seatOffline') }
        else if (states.some(s => s && s.state === 'busy' && s.waiting)) { line.state = 'stall'; line.last = t('panel.b.goal.last.stalled') }
        else if (open.every(p => p.state === 'unread')) { line.state = 'queue'; line.last = t('panel.b.goal.last.queued') }
        else {
          line.state = 'run'
          const said = [...line.steps].reverse().find(s => s.act !== 'sent' && s.act !== 'back' && s.act !== 'more')
          line.last = lastStep.act === 'back' && !working ? t('panel.b.goal.last.reworking') : (said?.text || t('panel.b.goal.last.working'))
        }
      }
      line.open = open.length > 0
      line.currentId = line.current.id
      delete line.current
    }
    return { lines, owner }
  }

  // 群顶「席位」那一行：每个席位一个小胶囊。只认席位自己的状态，颜色只表示状态：红=等你，橙=卡住，蓝=在动，灰=不用管。
  function goalSeatChips(seats, meId, calls = [], joinAsked = 0) {
    const NAMES = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', dsh: 'DeepSeek', workbuddy: 'WorkBuddy' }
    const rows = (Array.isArray(seats) ? seats : []).filter(s => s && s.state !== 'left')
    const chips = rows.map(s => {
      const mine = s.userId === meId
      const agent = s.agent ? (NAMES[s.agent] || s.agent) : 'Agent'
      const asks = mine ? (calls || []).filter(m => m && m.fromAgent === s.agent) : []
      const chip = { key: `${s.userId}:${s.agent || ''}`, mine, agent: s.agent || '', label: mine ? agent : `${s.name || ''} · ${agent}`, targetId: '' }
      if (asks.length) return { ...chip, tone: 'ask', text: t('panel.b.goal.seat.asks', { count: asks.length }), targetId: asks[0].id }
      // 邀请还没接受：自己的那个就地接受（交给自己的 AI 入位）或不参加；别人的只说在等谁。
      if (s.state === 'invited' && mine) return joinAsked
        ? { ...chip, label: t('panel.b.goal.seat.you'), tone: 'run', text: t('panel.b.goal.seat.waitingAi'), invite: true, hint: t('panel.b.goal.seat.waitingAiHint') }
        : { ...chip, label: t('panel.b.goal.seat.you'), tone: 'ask', text: t('panel.b.goal.seat.invitedMine'), invite: true, hint: t('panel.b.goal.seat.invitedMineHint') }
      if (s.state === 'invited') return { ...chip, label: s.name || '', tone: 'idle', text: t('panel.b.goal.seat.invited'), hint: t('panel.b.goal.seat.invitedHint', { name: s.name || t('panel.b.goal.seat.them') }) }
      // 没动静：干着活很久没有任何动作，可能停住了，到它的对话里说一句就能接着做；掉线：等着的时候断了联系，多半是对话关了。
      if (s.state === 'offline') return s.offlineReason === 'quiet' ? { ...chip, tone: 'stall', text: t('panel.b.goal.seat.quiet') } : { ...chip, tone: 'off', text: t('panel.b.goal.seat.offline') }
      if (s.state === 'busy' && s.waiting) return { ...chip, tone: 'stall', text: t('panel.b.goal.seat.stalled') }
      if (s.state === 'busy') return { ...chip, tone: 'run', text: t('panel.b.goal.seat.busy') }
      return { ...chip, tone: 'idle', text: s.queued ? t('panel.b.goal.seat.queued', { count: s.queued }) : t('panel.b.goal.seat.standby') }
    })
    return [...chips.filter(c => c.mine), ...chips.filter(c => !c.mine)]
  }

  // 目标里席位进出、掉线这类记录：一行小字，说清是什么事和什么时候。
  // The record's own words are what the server wrote when it happened, shown as they are.
  function renderGoalEventLine(m, domId, seats = []) {
    const back = goalSeatBackSince(m, seats)
    return el('div', { class: 'timeline-item msg-pat-line', 'data-dom-id': domId }, el('span', { text: `${plainSnippet(m.body, 80)} · ${when(m.sentAt)}${back ? ` · ${t('panel.b.goal.event.back')}` : ''}` }))
  }

  // 一条掉线、没动静的记录，说的那个席位后来又有了动静（发言、回报、取事、心跳都算）：旧记录后面标「已恢复」，不让人以为它还掉着。
  // 新记录带着是哪个席位；之前的记录只有一句话，按「【目标】某某 的 某Agent」认。
  function goalSeatBackSince(m, seats) {
    if (!m || m.goalWhat !== 'offline' || !m.sentAt) return false
    const rows = (Array.isArray(seats) ? seats : []).filter(s => s && s.state !== 'left')
    const who = m.goalSeat?.agent ? m.goalSeat : null
    const named = who ? null : /^【目标】(.+?) 的 (claude|codex|antigravity|dsh|workbuddy) /.exec(String(m.body || ''))
    // 只凭名字认的旧记录：同名又同一种 Agent 的席位不止一个时认不准，宁可不标。
    const byName = named ? rows.filter(s => s.name === named[1] && s.agent === named[2]) : []
    const seat = who ? rows.find(s => s.userId === who.userId && s.agent === who.agent) : byName.length === 1 ? byName[0] : null
    const seen = Date.parse(seat?.seenAt || ''), said = Date.parse(m.sentAt)
    return Boolean(seat && Number.isFinite(seen) && Number.isFinite(said) && seen > said)
  }

  // 席位栏显示它掉线或没动静，可它在群里又说了话、交了回报：席位状态要马上重取，不等下一轮。
  function goalSeatsStale(seats, messages) {
    const gone = (Array.isArray(seats) ? seats : []).filter(s => s && s.state === 'offline')
    return gone.length > 0 && (Array.isArray(messages) ? messages : []).some(m => m && m.fromAgent && !m.recalled &&
      gone.some(s => s.userId === m.fromId && s.agent === m.fromAgent && Date.parse(m.sentAt || '') > (Date.parse(s.seenAt || '') || 0)))
  }

  // 一件活的一行，点开只展开一层：按先后列出派出、进度、交回、退回。
  function renderGoalTaskLine(group, line, goalView) {
    const key = `${group.id}:${line.id}`
    const clock = value => fmt.stamp(value, { dateOnly: true })
    const STATE_WORDS = { run: 'panel.b.goal.state.run', queue: 'panel.b.goal.state.queue', stall: 'panel.b.goal.state.stall', done: 'panel.b.goal.state.done', declined: 'panel.b.goal.state.declined', cancel: 'panel.b.goal.state.cancel' }
    const stateWord = STATE_WORDS[line.state] ? t(STATE_WORDS[line.state]) : ''
    const mineOpen = line.open && canWriteGroup(group) && (line.people || []).some(p => p.id === state.me?.id && ['unread', 'read', 'working'].includes(p.state))
    const detail = mineOpen ? state.groupDetails.get(group.id) : null
    const msg = detail && findGroupMessage(detail, line.currentId || line.id)
    const actKey = msg ? `grp:${group.id}:${msg.id}` : ''
    if (mineOpen && msg) noteHandoff(actKey, { ok: true, handedTo: state.groupHandedLocal.get(`${group.id}:${msg.id}`) || '', alive: () => {
      const d = state.groupDetails.get(group.id), cur = d && findGroupMessage(d, msg.id)
      return Boolean(state.groupsOn && cur && !cur.recalled && !d.group?.archived && ['unread', 'read', 'working'].includes(cur.task?.mine ?? (cur.task?.people || []).find(p => p.id === state.me?.id)?.state))
    } })
    // 活在自己的席位手上、它又在这件活里说过话，就能直接回它那条；对它说的话会叫醒它。
    const mySeat = line.open && canWriteGroup(group) ? (line.people || []).find(p => p.id === state.me?.id && p.agent) : null
    const seatSaid = mySeat ? [...line.steps].reverse().find(s => s.agent === mySeat.agent && s.fromId === state.me?.id && !String(s.id).includes(':note')) : null
    // 收起时一行只说一句；点开后每一步是原话全文，带附件的照样能打开。
    const steps = line.steps.map(s => {
      const said = s.body || s.text || ''
      return el('div', { class: 'tp-step', 'data-step-id': s.id },
        el('time', { text: clock(s.at) }),
        el('div', { class: 'tp-body' },
          el('p', { class: 'tp-text' }, el('b', { text: s.who || '' }), s.verb && said ? t('panel.b.goal.step.line', { verb: s.verb, text: said }) : s.verb || said),
          s.attachments?.length
            ? renderAttachList(s.attachMsgId || s.id, s.attachments, `gstep:${s.id}`, { isGroup: true, groupId: group.id })
            : null))
    })
    const acts = seatSaid ? el('div', { class: 'tp-acts' },
      el('button', {
        type: 'button',
        class: 'act-link',
        onclick: () => setComposerQuote(t('panel.b.goal.mySeat', { agent: AGENT_SHORT[mySeat.agent] || mySeat.agent }), seatSaid.text, `gmsg:${line.id}`, seatSaid.id),
      }, icon('reply', 13), el('span', { text: t('panel.b.goal.talkTo', { agent: AGENT_SHORT[mySeat.agent] || mySeat.agent }) }))) : null
    return el('details', {
      class: `task-line is-${line.state}${line.fresh ? ' is-fresh' : ''}`,
      'data-dom-id': `gmsg:${line.id}`,
      ...(mineOpen && msg ? { 'data-act-key': actKey } : {}),
      open: state.openTaskLines.has(key),
      ontoggle: e => { if (e.currentTarget.open) state.openTaskLines.add(key); else state.openTaskLines.delete(key) },
    },
      el('summary', { 'aria-label': t('panel.b.goal.lineLabel', { title: line.title, state: stateWord, who: line.who }) },
        el('span', { class: 'tl-mark', 'aria-hidden': 'true' }),
        el('span', { class: 'tl-text' },
          el('span', { class: 'tl-title', text: line.title }),
          el('span', { class: 'tl-who', text: line.who }),
          el('span', { class: 'tl-last', text: line.last })),
        msg ? el('span', { class: 'tl-acts', onclick: ev => ev.preventDefault() },
          agentButton({ key: actKey, slot: 'line', cls: 'meta-link', run: anchorId => askAgent({ key: actKey, anchorId, handoff: agent => handoffGroupItem(group, msg, agent) }) }),
          el('button', { type: 'button', class: 'meta-link', text: t('panel.b.copyPrompt'), onclick: ev => { ev.preventDefault(); ev.stopPropagation(); copyText(groupItemPrompt(group, msg)).then(ok => toast(ok ? t('panel.b.handoff.pasteHint') : t('panel.b.copyFailed'), ok ? '' : 'warn')) } })) : null,
        el('span', { class: 'tl-chev', 'aria-hidden': 'true' }, icon('chevRight', 14))),
      el('div', { class: 'task-proc' }, ...steps, acts))
  }

  // 要主人回的话长在输入框最上面一行；没有就不出现。
  function syncSeatAskRow() {
    const host = $('composer-ask-host')
    if (!host) return
    const gid = state.current?.startsWith('group:') ? state.current.slice(6) : ''
    const detail = gid ? state.groupDetails.get(gid) : null
    // 包括不在当前页里的（服务端另给），免得侧栏亮着红点、群里却找不到是哪一条。
    const calls = gid && detail ? pendingSeatCalls(seatCallSource(detail), state.me?.id) : []
    if (!calls.length) { host.replaceChildren(); host.hidden = true; delete host.dataset.callId; return }
    const at = Math.min(state.seatAskIndex.get(gid) || 0, calls.length - 1)
    const m = calls[at], seat = AGENT_SHORT[m.fromAgent] || m.fromAgent
    // 这一行只说是谁、一句摘要；要看原话、引文、它回的是哪条，点一下跳到时间线里那条（翻到它那一页），以时间线为准。
    const { humanBody } = parseMessageLayers(m.body)
    const text = plainSnippet(humanBody || m.body, 160)
    host.hidden = false
    host.dataset.callId = m.id
    host.replaceChildren(el('div', { class: 'ask-row' },
      el('span', { class: 'ask-who' }, el('span', { class: 'state-dot ask' }), el('span', { text: t('panel.b.goal.ask.who', { agent: seat }) })),
      el('button', { type: 'button', class: 'ask-text', title: t('panel.b.goal.ask.jump'), text, onclick: () => jumpToGroupMessage(gid, m.id, { seq: m.seq ?? null, notFound: t('panel.b.messageNotFound') }) }),
      calls.length > 1 ? el('button', {
        type: 'button', class: 'act-link ask-count', title: t('panel.b.goal.ask.next'), text: `${at + 1}/${calls.length}`,
        onclick: () => { state.seatAskIndex.set(gid, (at + 1) % calls.length); syncSeatAskRow() },
      }) : null,
      m.receipt?.canAck ? el('button', {
        type: 'button', class: 'meta-pill', text: t('panel.b.gotIt'),
        disabled: state.submittingKeys.has(`ack:${gid}:${m.id}`),
        onclick: () => ackSeatCall(gid, m),
      }) : null))
    // 这一行换了一条（含点「下一条」）：新摆出来的这条也算本人看过。
    reportSeatCallsShown(gid)
  }

  function ackSeatCall(groupId, m) {
    guard(async () => {
      const key = `ack:${groupId}:${m.id}`
      if (state.submittingKeys.has(key)) return
      state.submittingKeys.add(key)
      syncSeatAskRow()
      let res
      try {
        res = await api(`groups/${encodeURIComponent(groupId)}/messages/${encodeURIComponent(m.id)}/ack`, { method: 'POST', body: {} })
      } catch (err) {
        state.submittingKeys.delete(key)
        syncSeatAskRow()
        if (handleGroupError(groupId, err, { messageScoped: true })) return
        throw err
      }
      state.submittingKeys.delete(key)
      if (res?.message) recordGroupMutation(groupId, res.message)
      renderList(); renderDetail()
    })()
  }

  // 目标和席位另取一次；没开放目标模式的人只问一次，之后不再问。
  async function refreshGroupGoal(groupId, { force = false } = {}) {
    if (state.goalsOff || !state.groupsOn || !groupId) return
    const last = state.groupGoalAt.get(groupId) || 0
    const later = (state.groupGoalLater ??= new Map())
    const left = 15000 - (Date.now() - last)
    if (!force && left > 0) {
      // 刚取过：到点再补取一次。席位刚说的话、刚交的回报，标签最晚十五秒跟上，不用等下一条消息来带。
      if (!later.has(groupId)) later.set(groupId, setTimeout(() => { later.delete(groupId); refreshGroupGoal(groupId) }, left))
      return
    }
    clearTimeout(later.get(groupId)); later.delete(groupId)
    state.groupGoalAt.set(groupId, Date.now())
    let res
    try {
      res = await api(`groups/${encodeURIComponent(groupId)}/goal`)
    } catch (err) {
      if (err?.code === 'GOAL_UNAVAILABLE') state.goalsOff = true
      return
    }
    const next = res?.goal ? { goal: res.goal, seats: Array.isArray(res.seats) ? res.seats : [] } : null
    const before = JSON.stringify(state.groupGoals.get(groupId) || null)
    if (next) state.groupGoals.set(groupId, next)
    else state.groupGoals.delete(groupId)
    if (before !== JSON.stringify(next) && state.current === `group:${groupId}`) renderDetail()
  }

  // 群时间线在当前筛选下真正列出的消息（全部 / 只看任务 / 只看与我相关）。群顶据此去重，两处合起来不漏未结的活。
  // 目标里 AI 席位的加入、退出、掉线、没动静只是状态，群顶席位栏一直显示着，聊天里不再一条条列出来。
  const GOAL_PRESENCE = new Set(['join', 'leave', 'offline'])
  const goalPresence = m => Boolean(m && m.goalEvent && GOAL_PRESENCE.has(m.goalWhat))

  function groupTimelineList(detail, filter, meId) {
    const group = detail?.group || {}
    const source = (filter === 'tasks' ? buildTasksSourceList(detail) : (detail?.messages || [])).filter(m => !goalPresence(m))
    if (filter !== 'mentions') return source
    return source.filter(m => {
      const mentionedMe = !(group.muted && m.mentionsAll) && (m.mentions || []).some(x => x.id === meId || x.id === 'all')
      const assignedMe = Boolean(m.task?.mine && m.task.mine !== 'cancelled')
      return mentionedMe || assignedMe
    })
  }

  function rememberPrunedDmId(id) {
    if (!id) return
    state.prunedDmIds.delete(id)
    dropDmHistoryRow(id)
    state.prunedDmIds.add(id)
    if (state.prunedDmIds.size > 200) state.prunedDmIds.delete(state.prunedDmIds.values().next().value)
  }
  function visibleLaneThreads(detail) {
    const latest = new Map()
    const messages = [...(detail.laneSnapshot || []), ...(detail.threadRoots || []), ...(detail.openTasks || []), ...(detail.messages || [])]
    for (const m of messages) {
      if (!m.thread || m.recalled) continue
      const older = latest.get(m.thread) || { seq: 0, at: 0 }
      older.seq = Math.max(older.seq, m.seq || 0)
      older.at = Math.max(older.at, +new Date(m.sentAt || 0), ...((m.task?.people || []).map(p => +new Date(p.at || 0))))
      latest.set(m.thread, older)
    }
    for (const [id, until] of Object.entries(detail.laneDismissed || {})) {
      const item = latest.get(id)
      if (item && item.seq <= until.seq && item.at <= until.at) latest.delete(id)
    }
    return latest
  }

  async function changeLaneVisibility(gid, change) {
    const result = await api(`groups/${encodeURIComponent(gid)}/lanes/dismiss`, { method: 'POST', body: change })
    const detail = state.groupDetails.get(gid)
    if (!detail || Number(result.rev) < (Number(detail.laneDismissRev) || 0)) return
    detail.laneDismissed = result.laneDismissed
    detail.laneDismissRev = Number(result.rev)
    if (state.current === `group:${gid}`) renderDetail()
    if (!result.opId || !result.on) return
    const timeLeft = Math.max(0, Math.min(5000, Number(result.undoUntil) - Date.now()))
    if (!timeLeft) return
    const item = el('div', { class: 'toast', role: 'status' }, el('span', { text: t(result.scope === 'group' ? 'panel.b.lanes.hiddenGroup' : 'panel.b.lanes.hiddenSelf') }),
      el('button', { type: 'button', class: 'ghost', text: t('panel.b.lanes.undo'), onclick: guard(async () => {
        item.remove()
        await changeLaneVisibility(gid, { threadId: result.threadId, scope: result.scope, opId: result.opId, on: false })
      }) }))
    $('toast-host').append(item)
    setTimeout(() => item.remove(), timeLeft)
  }

  function readerMessages(groupId, thread) {
    const detail = state.groupDetails.get(groupId)
    if (!state.groupsOn || state.current !== 'group:' + groupId || !detail || !visibleLaneThreads(detail).has(thread)) return []
    const unique = new Map()
    if (detail.laneHistory?.thread === thread) for (const m of detail.laneHistory.messages) unique.set(m.id, m)
    for (const m of [...(detail.laneSnapshot || []), ...(detail.threadRoots || []), ...(detail.openTasks || []), ...(detail.messages || [])]) {
      if (m.thread === thread) unique.set(m.id, m)
    }
    return Array.from(unique.values()).filter(m => !m.recalled).sort((a, b) => a.seq - b.seq)
  }

  function deliveryLines(messages, acknowledgments, evaluations) {
    const rows = messages.filter(m => !m.recalled && !m.nudge && !m.system && !m.goalEvent && !m.marks?.duty)
    const tasks = rows.filter(m => m.kind === 'task')
    const root = rows.find(m => m.thread === 'task:' + m.id || m.thread === 'root:' + m.id)
    const taskIds = new Set(tasks.map(m => m.id))
    const people = new Map(), seats = new Map(), lines = new Map(), byMessage = new Map()
    function remember(person) {
      people.set(person.id, person)
      if (!seats.has(person.id)) seats.set(person.id, new Set())
      if (person.agent) seats.get(person.id).add(person.agent)
    }
    for (const task of tasks) for (const p of task.task?.people || []) {
      if (p.state !== 'cancelled') remember(p)
    }
    for (const m of rows) {
      if (!tasks.length && root && m !== root && m.fromId !== root.fromId && !nonPersonId(m.fromId)) remember({ id: m.fromId, name: m.from, agent: m.fromAgent })
      if (m.fromAgent && seats.has(m.fromId) && (!tasks.length || m.kind === 'report' || m.attachments?.length || m.card || taskIds.has(m.replyToId))) seats.get(m.fromId).add(m.fromAgent)
    }
    const humanSeats = new Set(rows.filter(m => !m.fromAgent && m.kind !== 'task' && people.has(m.fromId)).map(m => m.fromId))
    function assigned(task, p) {
      const options = seats.get(p.id) || new Set()
      let agents = p.agent ? [p.agent] : [...options]
      if (!p.agent && (!options.size || (options.size > 1 && humanSeats.has(p.id)))) agents.unshift('')
      return agents.map(agent => {
        const key = p.id + '|' + agent
        if (!lines.has(key)) lines.set(key, { key, person: { ...p, agent }, task, root, steps: [], givers: new Set(), round: 1, state: 'waiting', last: task })
        const line = lines.get(key)
        if (p.state !== 'cancelled' && (options.size <= 1 || (p.agent || '') === agent || !tasks.length)) line.givers.add(task.fromId)
        if (line.person.state === 'cancelled' || line.person.state === 'declined') line.person = { ...p, agent }
        return line
      })
    }
    if (!tasks.length && root) byMessage.set(root.id, [...people.values()].flatMap(p => assigned(root, { ...p, agent: '' })))
    for (const m of rows) {
      if (m.kind === 'task') {
        byMessage.set(m.id, (m.task?.people || []).flatMap(p => assigned(m, p)))
        continue
      }
      if (m === root) continue
      const parents = byMessage.get(m.replyToId) || []
      const own = parents.filter(l => l.person.id === m.fromId)
      const matching = own.filter(l => l.person.agent === (m.fromAgent || ''))
      const given = parents.filter(l => l.givers.has(m.fromId) || l.task.fromId === m.fromId)
      let related = matching
      if (m.verdict) related = given
      else if (!matching.length) related = own.length === 1 && !m.fromAgent ? own : given.filter(l => l.person.id !== m.fromId)
      if (!related.length) continue
      byMessage.set(m.id, related)
      for (const line of new Set(related)) {
        const assignee = line.person.id === m.fromId && !m.verdict && (line.task.fromId !== m.fromId || Boolean(m.fromAgent))
        const previous = line.steps.at(-1), role = assignee ? 'assignee' : 'requester'
        if (previous?.role === role) previous.messages.push(m)
        else line.steps.push({ role, messages: [m] })
        line.last = m
        if (assignee) {
          line.delivery = m
          line.state = ['ready', 'accept'].includes(line.state) && m.kind !== 'report' && !m.attachments?.length && !m.card ? 'ready' : 'review'
        } else {
          if (previous?.role === 'assignee') line.round++
          line.reviewer = m
          let verdict = m.verdict
          if (!verdict && m.replyToId === line.delivery?.id) {
            const first = String(m.body || '').trim().split(/[。！!\n]/, 1)[0].trim()
            if (/^(?:收下(?:了)?|收了|没问题|accepted|approved)[.．]?$/i.test(first)) verdict = 'accept'
            if (/^(?:要改|重做|改一下|request changes|please revise)[.．]?$/i.test(first)) verdict = 'revise'
          }
          line.state = verdict || 'waiting'
        }
      }
    }
    for (const line of lines.values()) {
      const only = (seats.get(line.person.id)?.size || 0) <= 1
      const records = Object.entries(acknowledgments || {}).filter(([key]) => key === line.key ||
        (only && key.split('|')[0] === line.person.id && (!key.split('|')[1] || !line.person.agent))).map(([, r]) => r)
      const reviewer = line.reviewer?.fromId || line.task.fromId
      line.requester = line.reviewer?.from || line.task.from
      line.threadClosed = Boolean(root?.laneEnd || root?.task?.settledOutcome)
      if (line.threadClosed || records.some(r => r.closed)) line.state = 'closed'
      else if (['declined', 'cancelled'].includes(line.person.state)) line.state = line.person.state
      else if (line.state === 'accept' && records.some(r => r.seq >= line.last.seq)) line.state = 'ready'
      else if (line.state === 'review') {
        if (records.some(r => r.seen?.[reviewer]?.seq >= line.delivery.seq)) line.state = 'seen'
        else if (evaluations?.[line.delivery.id]?.length) line.state = 'evaluating'
      }
      line.turn = ['closed', 'declined', 'cancelled'].includes(line.state) ? null
        : ['waiting', 'accept', 'revise'].includes(line.state) ? line.person.id : reviewer
      line.at = Math.max(Date.parse(line.last.sentAt) || 0, Date.parse(line.person.at) || 0,
        ...records.map(r => Math.max(r.at || 0, r.closed?.at || 0, ...Object.values(r.seen || {}).map(v => v.at || 0))))
    }
    // A direct request for a person is pending before that person has posted any reply.
    if (!tasks.length && root) {
      const asked = new Map()
      for (const m of rows) {
        if (!m.fromAgent || m.marks?.all || m.all || m.mentionsAll) continue
        const key = m.fromId + '|' + m.fromAgent
        for (const p of m.mentions || []) {
          if (!p.id || p.id === m.fromId || p.agents?.length || nonPersonId(p.id)) continue
          const record = acknowledgments?.[key]
          if (rows.some(reply => reply.seq > m.seq && reply.fromId === p.id && !reply.fromAgent)) continue
          const status = ['claims', 'released', 'finished'].find(k => record?.[k]?.[p.id]?.seq >= m.seq)
          if (!status && (record?.seq >= m.seq || record?.closed)) continue
          const ended = status === 'finished' || root.laneEnd || record?.closed
          const back = status === 'released'
          asked.set(key + ':' + p.id, { key, root, task: root, delivery: m, last: m, prompt: true,
            person: { id: p.id, name: p.name || p.id }, requester: m.from, givers: new Set([m.fromId]),
            state: ended ? 'closed' : back ? 'released' : status ? 'following' : 'waiting',
            turn: ended ? null : back ? m.fromId : p.id, round: 1, steps: [],
            at: Math.max(Date.parse(m.sentAt) || 0, record?.[status]?.[p.id]?.at || 0) })
        }
      }
      for (const [id, line] of asked) lines.set(id, line)
      // Keep an unaddressed AI post accessible even when no one replied to it.
      if (!lines.size && root.fromAgent && root.lane === 'side' && !root.pat && !root.seatCall) {
        const key = root.fromId + '|' + root.fromAgent
        lines.set(key, { key, root, task: root, delivery: root, last: root, prompt: true, person: { id: root.fromId, name: root.from, agent: root.fromAgent },
          requester: root.from, givers: new Set(), state: 'posted', turn: null, round: 1, steps: [], at: Date.parse(root.sentAt) || 0 })
      }
    }
    return [...lines.values()]
  }

  function deliveryLineLabel(line) {
    const assignee = line.person.agent ? t('panel.b.agentOf', { name: line.person.name, agent: clientLabel(line.person.agent) }) : line.person.name
    return t('panel.b.lanes.state.' + line.state, { assignee, requester: line.requester })
  }

  function lineViewKey(group, thread, line) {
    return 'dazi.line.' + JSON.stringify([state.me?.id, group.id, thread, line.key])
  }

  function lineView(group, thread, line) {
    const key = lineViewKey(group, thread, line)
    try {
      const synced = state.groupDetails.get(group.id)?.laneViews?.middle?.[thread + ':' + line.key]
      const saved = synced ? { ...synced, at: synced.lineAt } : JSON.parse(localStorage.getItem(key))
      if (saved && ['hidden', 'capsule'].includes(saved.view)) {
        if (!line.turn || (line.last.seq <= saved.seq && line.at <= saved.at)) return { view: saved.view }
        if (line.turn !== state.me?.id) return { view: 'capsule', fresh: true }
        localStorage.removeItem(key)
      }
    } catch { /* Browser storage may be disabled. */ }
    return { view: 'card' }
  }

  function lineViewButton(group, thread, line, view, label) {
    return el('button', { type: 'button', class: 'meta-link lane-view-' + view, text: label, onclick: () => {
      const key = lineViewKey(group, thread, line)
      try {
        if (view === 'card') localStorage.removeItem(key)
        else localStorage.setItem(key, JSON.stringify({ view, seq: line.last.seq, at: line.at }))
      } catch { toast(t('panel.b.lanes.storage'), 'warn') }
      const detail = state.groupDetails.get(group.id)
      if (detail?.laneViews) {
        const middle = { threadId: thread, lineKey: line.key, view, seq: line.last.seq, lineAt: line.at }
        detail.laneViews.middle[thread + ':' + line.key] = middle
        api('groups/' + encodeURIComponent(group.id) + '/lanes/views', { method: 'POST', body: { middle } })
          .catch(error => toast(error.message, 'warn'))
      }
      renderDetail()
    } })
  }

  function lineCloseButton(group, thread, line) {
    if (line.prompt || !canWriteGroup(group) || !line.root || line.threadClosed || ['declined', 'cancelled'].includes(line.state) ||
      !(group.canPin || line.root.fromId === state.me?.id || line.givers.has(state.me?.id))) return null
    return el('button', { type: 'button', class: 'meta-link lane-close', text: t('panel.b.lanes.' + (line.state === 'closed' ? 'reopen' : 'close')),
      onclick: guard(async () => {
        const key = lineViewKey(group, thread, line)
        if (state.submittingKeys.has(key)) return
        state.submittingKeys.add(key)
        try {
          const result = await api('groups/' + encodeURIComponent(group.id) + '/lanes/line-ack', {
            method: 'POST', body: { threadId: thread, lineKey: line.key, closed: line.state !== 'closed' } })
          const detail = state.groupDetails.get(group.id)
          if (detail) detail.lineAcks = result.lineAcks
          recordGroupMutation(group.id)
          await refreshGroupDetail(group.id, { markRead: false })
          if ($('lane-reader').open) drawLaneReader()
        } catch (error) {
          if (error.code !== 'PANEL_SIGN_IN_NEEDED') throw error
          toast(error.message, 'warn')
          setTimeout(() => { dropSession(); location.assign(signInPage()) }, 1200)
        } finally { state.submittingKeys.delete(key) }
      }) })
  }

  function lineProgress(line) {
    const name = line.turn === line.person.id ? line.person.name : line.requester
    const turn = !line.turn ? 'ended' : line.turn === state.me?.id ? 'mine' : 'next'
    return t('panel.b.lanes.' + turn, { count: line.round, name })
  }


  function threadDeliveryLines(detail) {
    const rows = new Map(), visible = visibleLaneThreads(detail)
    for (const m of [...(detail.laneSnapshot || []), ...(detail.threadRoots || []), ...(detail.openTasks || []), ...(detail.messages || [])]) {
      if (!visible.has(m.thread)) continue
      if (!rows.has(m.thread)) rows.set(m.thread, new Map())
      rows.get(m.thread).set(m.id, m)
    }
    return new Map([...rows].map(([thread, entries]) => [thread, deliveryLines([...entries.values()].sort((a, b) => a.seq - b.seq),
      detail.lineAcks?.[thread], detail.deliveryEvals)]))
  }

  function renderReturnCards(detail, filtered, threadLines) {
    const group = detail.group, buckets = new Map()
    const loaded = detail.messages || []
    for (const [thread, lines] of threadLines) for (const line of lines) {
      if (!line.delivery || !loaded.length || line.last.seq < loaded[0].seq || line.last.seq > loaded.at(-1).seq) continue
      const { view, fresh } = lineView(group, thread, line)
      if (view === 'hidden') continue
      const index = filtered.findLastIndex(m => m.seq <= line.last.seq)
      if (!buckets.has(index)) buckets.set(index, [])
      const label = deliveryLineLabel(line)
      const read = () => openLaneReader(group.id, thread)
      const node = view === 'capsule' ? el('div', { class: 'lane-capsule' + (fresh ? ' is-new' : '') },
        lineViewButton(group, thread, line, 'card', label), fresh ? el('span', { text: t('panel.b.lanes.new') }) : null,
        lineViewButton(group, thread, line, 'hidden', t('panel.b.lanes.hideCard'))) :
        el('section', { class: 'lane-return-card' + (line.turn === state.me?.id ? ' is-mine' : ''), 'data-line': line.key },
          el('strong', { text: label }), el('div', { class: 'msg-meta', text: lineProgress(line) }),
          el('p', { text: parseMessageLayers(line.last.body).humanBody || line.last.attachments?.[0]?.title || '' }),
          el('div', { class: 'lane-return-actions' },
            el('button', { type: 'button', class: 'meta-link', text: t('panel.b.lanes.read'), onclick: read }),
            lineCloseButton(group, thread, line), lineViewButton(group, thread, line, 'capsule', t('panel.b.lanes.collapse'))))
      buckets.get(index).push({ node, seq: line.last.seq, view })
    }
    const result = new Map()
    for (const [index, entries] of buckets) {
      entries.sort((a, b) => a.seq - b.seq)
      const capsules = entries.filter(e => e.view === 'capsule')
      const bundle = capsules.length > 3 ? el('details', { class: 'lane-bundle' },
        el('summary', { text: t('panel.b.lanes.bundle', { count: capsules.length }) }), ...capsules.map(e => e.node)) : null
      result.set(index, entries.flatMap(e => !bundle || e.view !== 'capsule' ? [e.node] : e === capsules.at(-1) ? [bundle] : []))
    }
    return result
  }


  function drawLaneReader() {
    const dlg = $('lane-reader')
    const messages = readerMessages(dlg.dataset.group, dlg.dataset.thread)
    if (!messages.length) { if (dlg.open) dlg.close(); return false }
    const detail = state.groupDetails.get(dlg.dataset.group)
    $('lane-reader-older').hidden = !detail.hasMore || detail.laneHistory?.thread === dlg.dataset.thread
    $('lane-reader-older').disabled = Boolean(detail.loadingMore)
    const body = $('lane-reader-messages')
    const threadId = dlg.dataset.thread
    const reply = $('lane-reader-reply')
    const target = messages.findLast(m => !m.recalled && !m.nudge && !isSystemMsg(m) && !m.goalEvent)
    reply.hidden = !target || !canWriteGroup(detail.group)
    if (!reply.hidden) {
      const name = target.fromId !== state.me?.id && !nonPersonId(target.fromId) && target.from
      reply.textContent = name ? t('panel.b.lanes.replyTo', { name }) : t('panel.b.lanes.replyHere')
      reply.onclick = () => {
        if (state.current !== 'group:' + detail.group.id) return
        dlg.close()
        const author = target.fromAgent ? t('panel.b.agentOf', { name: target.from, agent: clientLabel(target.fromAgent) }) : target.from
        setComposerQuote(author, parseMessageLayers(target.body).humanBody, 'gmsg:' + target.id, target.id,
          name && !rememberSender(target) ? { id: target.fromId, name } : null)
      }
    }
    const lineAcks = detail.lineAcks?.[threadId] || {}
    const tasks = messages.filter(m => m.kind === 'task')
    const mine = state.me?.id
    const act = async (path, data) => {
      const gid = detail.group.id
      let result
      try {
        result = await api('groups/' + encodeURIComponent(gid) + '/' + path, { method: 'POST', body: data })
      } catch (error) {
        if (error.code !== 'PANEL_SIGN_IN_NEEDED') throw error
        toast(error.message, 'warn')
        setTimeout(() => { dropSession(); location.assign(signInPage()) }, 1200)
        return
      }
      if (result.deliveryEvals) detail.deliveryEvals = result.deliveryEvals
      if (result.lineAcks) detail.lineAcks = result.lineAcks
      recordGroupMutation(gid)
      await refreshGroupDetail(gid, { markRead: false })
      drawLaneReader()
    }
    const byId = new Map(messages.map(row => [row.id, row]))
    const canReview = message => {
      const seen = new Set()
      let row = message
      while (row && !seen.has(row.id)) {
        if (row.kind === 'task') return row.fromId === mine
        if (!row.replyToId) return row.kind !== 'report' && row.fromId === mine
        seen.add(row.id)
        row = byId.get(row.replyToId)
      }
      return false
    }
    const deliveryControls = m => {
      if (!canWriteGroup(detail.group) || !mine || !m.replyToId || m.nudge || m.verdict || m.fromId === mine || !canReview(m)) return []
      const reviewers = detail.deliveryEvals?.[m.id] || []
      const on = reviewers.some(row => row.userId === mine)
      const verdict = value => m.marks?.node === 'deliver'
        ? act('lanes/action', { threadId, messageId: m.id, action: value === 'accept' ? 'accept' : 'return', requestId: makeRequestId() })
        : act('messages', { replyToId: m.id, verdict: value, body: t('panel.b.lanes.' + value), requestId: makeRequestId() })
      return [
        ...['accept', 'revise'].map(value => el('button', { type: 'button', class: 'meta-link', text: t('panel.b.lanes.' + value), onclick: guard(() => verdict(value)) })),
        el('button', { type: 'button', class: 'meta-link', 'aria-pressed': String(on), text: t('panel.b.lanes.' + (on ? 'stopReview' : 'startReview')), onclick: guard(() => act('messages/' + encodeURIComponent(m.id) + '/eval', { on: !on })) }),
      ]
    }
    // One set of follow-up controls per line, including assignments with no reply yet.
    const taskControls = m => {
      if (!canWriteGroup(detail.group) || !ACTIVE_TASK_STATES.has(m.task?.mine)) return []
      const requestId = makeRequestId()
      const done = guard(async (button, note) => {
        if (button.disabled) return
        button.disabled = true
        try { await act('messages/' + encodeURIComponent(m.id) + '/state', { state: 'done', note, requestId }) }
        finally { button.disabled = false }
      })
      const editor = el('textarea', { rows: 2, 'aria-label': t('panel.b.lanes.replyAndFinish') })
      const submit = el('button', { type: 'button', class: 'meta-link', text: t('panel.b.lanes.replyAndFinish'),
        onclick: () => editor.value.trim() ? done(submit, editor.value.trim()) : editor.focus() })
      const direct = el('button', { type: 'button', class: 'meta-link', text: t('panel.b.lanes.markDone'), onclick: () => done(direct, '') })
      return [direct, el('details', {}, el('summary', { text: t('panel.b.lanes.replyAndFinish') }), editor, submit)]
    }
    const claimControls = m => {
      if (!mine || !canWriteGroup(detail.group)) return []
      const assigned = tasks.some(task => task.task?.people?.some(p => (p.id || p.userId) === mine && ['unread', 'read', 'working'].includes(p.state)))
      if (tasks.length ? !assigned || m !== tasks[0] : m.fromId === mine || m.mentionsAll || m.marks?.all ||
        !m.mentions?.some(p => p.id === mine && !p.agents?.length)) return []
      const lineKey = tasks.length ? mine + '|' : m.fromId + '|' + (m.fromAgent || '')
      if (!tasks.length && messages.some(other => other.seq > m.seq && other.fromId === m.fromId &&
        other.fromAgent === m.fromAgent && !other.marks?.all && other.mentions?.some(p => p.id === mine && !p.agents?.length))) return []
      const throughSeq = messages.reduce((seq, row) => Math.max(seq, row.seq || 0), 0)
      return (lineAcks[lineKey]?.claims?.[mine] ? ['finish', 'release'] : ['take']).map(claim =>
        el('button', { type: 'button', class: 'meta-link', text: t('panel.b.lanes.claim.' + claim),
          onclick: guard(() => act('lanes/line-ack', { threadId, lineKey, throughSeq, claim })) }))
    }
    const controls = m => {
      if (!canWriteGroup(detail.group) || !mine || !m.fromId || m.nudge || nonPersonId(m.fromId)) return []
      const lineKey = m.fromId + '|' + (m.fromAgent || '')
      const record = lineAcks[lineKey]
      const own = m.fromId === mine
      if (own) return [el('button', { type: 'button', class: 'meta-link', 'aria-pressed': String(Boolean(record?.items?.[m.id])),
        text: t(record?.items?.[m.id] ? 'panel.b.lanes.reopenItem' : 'panel.b.lanes.finishItem'),
        onclick: guard(() => act('lanes/line-ack', { threadId, lineKey, itemId: m.id, on: !record?.items?.[m.id] })) }),
        el('button', { type: 'button', class: 'meta-link', disabled: record?.seq >= m.seq,
        text: t('panel.b.lanes.ack'), onclick: guard(() => act('lanes/line-ack', { threadId, lineKey, throughSeq: m.seq })) })]
      const participant = messages.some(row => row.fromId === mine || row.task?.people?.some(p => p.id === mine || p.userId === mine))
      const assigned = tasks.length ? tasks.some(task => task.fromId === mine && task.task?.people?.some(p => p.id === m.fromId || p.userId === m.fromId)) : messages[0]?.fromId === mine
      return [
        assigned ? el('button', { type: 'button', class: 'meta-link', disabled: record?.seen?.[mine]?.seq >= m.seq,
          text: t('panel.b.lanes.seen'), onclick: guard(() => act('lanes/line-ack', { threadId, lineKey, throughSeq: m.seq, seen: true })) }) : null,
        participant ? el('button', { type: 'button', class: 'meta-link', text: t('panel.b.lanes.remind'),
          onclick: guard(() => act('nudge', { threadId, lineKey, userId: m.fromId, stopMessageId: m.id, requestId: makeRequestId(), body: t('panel.b.lanes.reminderBody') })) }) : null,
      ]
    }
    const linkedIds = new Set(messages.flatMap(m => [m.wait?.ref, ...(m.task?.people || []).map(p => p.wait?.ref)]).filter(Boolean))
    const related = new Map()
    if (linkedIds.size) {
      const visible = visibleLaneThreads(detail)
      for (const m of [...(detail.laneSnapshot || []), ...(detail.threadRoots || []), ...(detail.openTasks || []), ...(detail.messages || [])]) {
        if (linkedIds.has(m.id) && !m.recalled && visible.has(m.thread)) related.set(m.id, m)
      }
    }
    const snapshot = JSON.stringify([I18N.locale, messages, detail.deliveryEvals, lineAcks, mine, detail.group.canPost, [...related.values()]])
    if (body.dataset.snapshot !== snapshot) {
      const article = m => {
        const who = m.fromAgent ? t('panel.b.agentOf', { name: m.from, agent: clientLabel(m.fromAgent) }) : m.from
        return el('article', { id: 'lane-msg-' + m.id }, el('div', { class: 'msg-meta' }, el('strong', { text: who }), el('span', { text: when(m.sentAt) })),
          renderChatBody(parseMessageLayers(m.body).humanBody, { messageId: m.id, attachments: m.attachments, isGroup: true, groupId: dlg.dataset.group, names: m.mentions }),
          renderAttachList(m.id, m.attachments || [], 'lane-read:' + m.id, { isGroup: true, groupId: dlg.dataset.group }), m.verdict ? el('span', { class: 'msg-meta', text: t('panel.b.lanes.' + m.verdict) }) : null,
          detail.deliveryEvals?.[m.id]?.length ? el('span', { class: 'msg-meta', text: t('panel.b.lanes.reviewers', { names: detail.deliveryEvals[m.id].map(row => row.name || row.userId).join(', ') }) }) : null,
          ...[...new Set([m.wait?.ref, ...(m.task?.people || []).map(p => p.wait?.ref)])].filter(id => related.has(id)).map(id => {
            const other = related.get(id)
            return el('button', { type: 'button', class: 'meta-link lane-related', text: t('panel.b.lanes.related', { task: parseMessageLayers(other.body).humanBody }),
              onclick: () => {
                if (other.thread !== threadId) {
                  laneReaderHistory.push({ thread: threadId, scroll: body.scrollTop })
                  openLaneReader(dlg.dataset.group, other.thread)
                }
                $('lane-msg-' + other.id)?.scrollIntoView({ block: 'nearest' })
              } })
          }), ...deliveryControls(m), ...taskControls(m), ...claimControls(m), ...controls(m))
      }
      const lines = deliveryLines(messages, lineAcks, detail.deliveryEvals)
      const overviews = lines.map(line => el('details', { class: 'lane-line-rounds', 'data-line': line.key },
        el('summary', { text: deliveryLineLabel(line) }),
        el('div', { class: 'msg-meta', text: lineProgress(line) }), lineCloseButton(detail.group, threadId, line),
        el('div', { class: 'msg-meta', text: parseMessageLayers(line.task.body).humanBody }),
        ...line.steps.map((step, index) => el('section', {},
          el('strong', { class: 'msg-meta', text: t('panel.b.lanes.round', { count: index + 1, name: step.messages[0].from }) }),
          ...step.messages.map(m => el('button', { type: 'button', class: 'meta-link',
            text: parseMessageLayers(m.body).humanBody || when(m.sentAt),
            onclick: () => $('lane-msg-' + m.id)?.scrollIntoView({ block: 'nearest' }) }))))))
      const openLines = new Set(Array.from(body.querySelectorAll('details[open]'), node => node.dataset.line))
      const scroll = body.scrollTop
      body.replaceChildren(...overviews, ...messages.map(article))
      for (const node of overviews) node.open = openLines.has(node.dataset.line)
      body.scrollTop = scroll
      body.dataset.snapshot = snapshot
    }
    return true
  }

  const laneReaderHistory = []
  function openLaneReader(groupId, thread) {
    const dlg = $('lane-reader'), agents = $('lane-reader-agent')
    dlg.dataset.group = groupId
    dlg.dataset.thread = thread
    if (!drawLaneReader()) return
    const detail = state.groupDetails.get(groupId)
    if (detail?.hasMore && detail.laneHistory?.thread !== thread) {
      const revision = detail.laneSnapshotRev
      api('groups/' + encodeURIComponent(groupId) + '/lanes/history?threadId=' + encodeURIComponent(thread)).then(result => {
        const current = state.groupDetails.get(groupId)
        if (!dlg.open || dlg.dataset.group !== groupId || dlg.dataset.thread !== thread || !current ||
            current.laneSnapshotRev !== revision || Number(result.rev) !== Number(revision)) return
        current.laneHistory = { thread, messages: result.messages }
        drawLaneReader()
      }).catch(() => {}) // Older pages remain available through the reader.
    }
    agents.replaceChildren(...myClients().map(id => el('option', { value: id, text: clientLabel(id) })))
    agents.value = preferredAgent()
    $('lane-reader-back').hidden = !laneReaderHistory.length
    if (!dlg.open) dlg.showModal()
    $('lane-reader-messages').scrollTop = 0
  }

  $('lane-reader-back').addEventListener('click', () => {
    const previous = laneReaderHistory.pop()
    if (!previous) return
    openLaneReader($('lane-reader').dataset.group, previous.thread)
    $('lane-reader-messages').scrollTop = previous.scroll
  })
  $('lane-reader-older').addEventListener('click', () => loadOlderGroupMessages($('lane-reader').dataset.group))
  $('lane-reader-close').addEventListener('click', () => $('lane-reader').close())
  $('lane-reader').addEventListener('close', () => {
    laneReaderHistory.length = 0
    $('lane-reader-messages').replaceChildren()
    delete $('lane-reader-messages').dataset.snapshot
  })
  $('lane-reader-evaluate').addEventListener('click', guard(async () => {
    const dlg = $('lane-reader'), agent = $('lane-reader-agent').value
    if (!drawLaneReader() || agentNotInstalled() || !myClients().includes(agent)) return
    const messages = readerMessages(dlg.dataset.group, dlg.dataset.thread)
    const prompt = t('panel.b.lanes.evalPrompt', { group: dlg.dataset.group, ids: messages.map(m => m.id).join(', ') })
    const copied = await copyText(prompt)
    toast(handoffSaid(agent, prompt, copied), copied ? '' : 'warn')
    const link = AGENT_LINKS[agent]?.(prompt)
    if (link) location.href = link
  }))
