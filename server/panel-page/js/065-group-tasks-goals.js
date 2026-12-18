
  // ---- Group Task Assignee Action Strip & Editorial Stream ----
  // What a person pastes to their own AI for a group's message or task, in the language they read the panel in; the
  // group's name, its number and the message's number are the same in both.
  function groupItemPrompt(group, m, extra = '') {
    const cleanExtra = String(extra || '').trim()
    const mine = m.task?.mine ?? (m.task?.people || []).find(p => p.id === state.me?.id)?.state
    const where = { group: group.name, shortId: group.id.slice(0, 8), id: m.id }
    if (m.kind === 'task' && ACTIVE_TASK_STATES.has(mine)) return cleanExtra ? t('panel.b.prompt.groupTaskWithNote', { ...where, note: cleanExtra }) : t('panel.b.prompt.groupTask', where)
    const said = { ...where, name: m.from, snippet: plainSnippet(m.body, 56) }
    if (m.kind === 'task') return cleanExtra ? t('panel.b.prompt.followTaskWithNote', { ...said, note: cleanExtra }) : t('panel.b.prompt.followTask', said)
    return cleanExtra ? t('panel.b.prompt.groupMessageWithNote', { ...said, note: cleanExtra }) : t('panel.b.prompt.groupMessage', said)
  }

  // What a hand-over says once the words are on their way: copied (and the assistant opened), or to be typed in.
  const handoffSaid = (agent, prompt, copied) => copied
    ? t('panel.b.handoff.copied', { agent: AGENT_SHORT[agent] || agent })
    : t('panel.b.handoff.typeIt', { agent: AGENT_SHORT[agent] || agent, prompt })

  async function handoffToDesktop(payload) {
    const shell = window.__zhiyuanShell
    if (typeof shell?.handoff !== 'function') return false
    try { return (await shell.handoff(payload))?.ok === true } catch { return false }
  }

  function warnHandoff(agent, long, hadAttach) {
    const said = long ? LONG_NOTE_TEXT(agent) : t('panel.a.agent.handed', { agent: AGENT_SHORT[agent] || agent })
    toast(hadAttach ? t('panel.b.handoff.attachDropped', { said }) : said, 'warn', long ? { duration: 12_000 } : undefined)
  }

  async function handoffGroupItem(group, m, agent, extra = '', actKey = '') {
    const hadAttach = actKey ? trayCount(state.reportTrays.get(actKey)) > 0 : false
    state.replyingKey = null
    if (actKey && state.reportAttachOpenKey === actKey) state.reportAttachOpenKey = null
    rememberAgent(agent)
    const cleanExtra = String(extra || '').trim()
    const prompt = groupItemPrompt(group, m, cleanExtra)
    const long = linkTooLong(agent, prompt, cleanExtra), early = long && await copyText(prompt)
    if (long && !early) { if (actKey) state.replyingKey = actKey; throw longNotCopied() }
    await api(`groups/${group.id}/messages/${m.id}/handoff`, { method: 'POST', body: { agent } })
    state.groupHandedLocal.set(`${group.id}:${m.id}`, agent)
    if (await handoffToDesktop({ agent, groupId: group.id, messageId: m.id, note: long ? '' : cleanExtra })) {
      if (hadAttach || long) warnHandoff(agent, long, hadAttach)
      return ''
    }
    const copied = early || await copyText(prompt)
    const said = long ? LONG_NOTE_TEXT(agent) : handoffSaid(agent, prompt, copied)
    toast(hadAttach ? t('panel.b.handoff.attachDropped', { said }) : said, hadAttach || !copied || long ? 'warn' : '', long ? { duration: 12_000 } : undefined)
    const link = AGENT_LINKS[agent]?.(long ? groupItemPrompt(group, m) : prompt)
    if (link) setTimeout(() => { try { location.href = link } catch { /* ignore */ } }, 50)
    return copied ? t('panel.b.handoff.pasteHint') : ''
  }

  // ---- 目标邀请：接受或不参加 ----
  // 席位就是本人 AI 助手里的一个对话：网页自己入不了位，接受＝在选中的助手里新开一个对话、运行 goal-join。
  // 打开后那个对话就专门用来待命；运行完席位从「邀请中」变成「待命」。不参加在这里直接办。
  const goalInviteKey = (groupId, goalId) => `${groupId}:${goalId}`
  const GOAL_JOIN_WAIT_MS = 3 * 60 * 1000
  function goalJoinAskedAt(groupId, goalId) {
    const key = goalInviteKey(groupId, goalId), at = state.goalJoinAsked.get(key) || 0
    if (at && Date.now() - at > GOAL_JOIN_WAIT_MS) { state.goalJoinAsked.delete(key); return 0 }
    return at
  }
  const myInvitedSeat = goalView => (goalView?.seats || []).find(s => s && s.userId === state.me?.id && s.state === 'invited') || null
  // 能在席位上等活的助手：Claude 后台等待、Codex 消息叫醒、Antigravity 一轮结束钩子。DeepSeek 登记得上但没人叫醒它，不列。
  const SEAT_AGENTS = ['claude', 'codex', 'antigravity', 'workbuddy']
  // What each level lets the seat do, said to the AI in the words that take it into the goal.
  const LEVEL_WORDS = { ask: 'panel.b.prompt.level.ask', act: 'panel.b.prompt.level.act' }
  async function acceptGoalInvite(group, goal, agent, level = 'ask') {
    rememberAgent(agent)
    const name = AGENT_SHORT[agent] || agent
    // 指令认的是群：先核对群里正在进行的还是这个目标、我还没入位，免得旧指令进了新目标，或换个助手又入一次。
    // The commands and their options are the same in both languages; only the words around them change.
    const words = { group: group.name, groupId: group.id, title: goal.title, level, levelWords: t(LEVEL_WORDS[level] || LEVEL_WORDS.ask) }
    const prompt = goal.lead?.name ? t('panel.b.prompt.goalJoin', { ...words, lead: goal.lead.name }) : t('panel.b.prompt.goalJoinNoLead', words)
    const copied = await copyText(prompt)
    state.goalJoinAsked.set(goalInviteKey(group.id, goal.id), Date.now())
    renderDetail()
    const link = AGENT_LINKS[agent]?.(prompt)
    // Claude、Codex、WorkBuddy、Antigravity 打开时新对话（任务）里已经带上这句；DeepSeek 只能打开应用，要本人新开一个对话粘贴。
    const prefilled = agent === 'claude' || agent === 'codex' || agent === 'workbuddy' || agent === 'antigravity'
    // 打不打得开这台电脑说了算，网页不知道：只说正在打开，指令另外复制一份。
    toast(prefilled
      ? (copied ? t('panel.b.goal.join.prefilledCopied', { agent: name }) : t('panel.b.goal.join.prefilled', { agent: name }))
      : copied ? t('panel.b.goal.join.copied', { agent: name }) : t('panel.b.goal.join.typeIt', { agent: name, prompt }), prefilled || copied ? '' : 'warn')
    if (link) setTimeout(() => { try { location.href = link } catch { /* ignore */ } }, 50)
    // 入位是那个对话做的，这边看不到：隔一阵问一次席位，变了就刷新。
    for (const ms of [10000, 25000, 60000, 120000, GOAL_JOIN_WAIT_MS + 1000]) setTimeout(() => refreshGroupGoal(group.id, { force: true }), ms)
  }
  async function declineGoalInvite(group, goal) {
    const lock = `goal-decline:${group.id}:${goal.id}`
    if (state.submittingKeys.has(lock)) return
    state.submittingKeys.add(lock)
    try {
      await api(`groups/${encodeURIComponent(group.id)}/goal/decline`, { method: 'POST', body: {} })
      toast(t('panel.b.goal.declined', { name: goal.lead?.name || t('panel.b.goal.leadFallback') }))
    } catch (err) {
      if (err?.code === 'GOAL_INVITE_NOT_FOUND') toast(t('panel.b.goal.inviteGone'), 'warn')
      else if (!handleGroupError(group.id, err)) throw err
    } finally {
      state.submittingKeys.delete(lock)
    }
    state.goalJoinAsked.delete(goalInviteKey(group.id, goal.id))
    await refreshGroupGoal(group.id, { force: true })
    try { await loadMessages(true) } catch { /* the next poll brings it */ }
  }
  // 点「接受」弹出的小菜单：每个装了搭子的 AI 助手一行，最后是不参加。
  // 没装助手的也能从这里不参加；选助手入位时才提示先装搭子。默认 ask 档，常用的那个助手多一行 act 档。
  function openGoalInviteMenu(group, goalView, anchor) {
    const goal = goalView?.goal
    if (!goal || !myInvitedSeat(goalView)) { toast(t('panel.b.goal.inviteGone'), 'warn'); return }
    const accept = (agent, level) => guard(() => { if (!agentNotInstalled()) return acceptGoalInvite(group, goal, agent, level) })
    const agents = myClients().filter(c => SEAT_AGENTS.includes(c))
    const pref = agents.includes(preferredAgent()) ? preferredAgent() : agents[0]
    const r = anchor.getBoundingClientRect()
    openContextMenu(r.left, r.bottom + 4, { items: [
      ...agents.map(agent => ({ label: t('panel.b.goal.menu.join', { agent: AGENT_SHORT[agent] || agent }), agent, icon: 'spark', run: accept(agent, 'ask') })),
      pref ? { label: t('panel.b.goal.menu.joinAct', { agent: AGENT_SHORT[pref] || pref }), agent: pref, icon: 'spark', run: accept(pref, 'act') } : null,
      agents.length ? null : { label: t('panel.b.goal.menu.noSeatAgent'), icon: 'spark', run: () => toast(t('panel.b.goal.menu.noSeatAgentHint'), 'warn') },
      { label: t('panel.b.goal.decline'), icon: 'undo', danger: true, sepBefore: true, run: guard(() => declineGoalInvite(group, goal)) },
    ] })
  }

  // What the lead, or someone working on a goal, pastes to their own AI; the commands are the same in both languages.
  function goalPrompt(group, goal, isLead) {
    const words = { group: group.name, shortId: group.id.slice(0, 8), groupId: group.id, title: goal.title }
    return isLead ? t('panel.b.prompt.goalLead', words) : t('panel.b.prompt.goalMine', words)
  }

  async function handoffGoal(group, goal, isLead, agent) {
    const goalKey = `goal:${group.id}:${goal.id}`
    rememberAgent(agent)
    state.goalHandedLocal.set(goalKey, agent)
    const prompt = goalPrompt(group, goal, isLead)
    const copied = await copyText(prompt)
    toast(handoffSaid(agent, prompt, copied), copied ? '' : 'warn')
    const link = AGENT_LINKS[agent]?.(prompt)
    if (link) setTimeout(() => { try { location.href = link } catch { /* ignore */ } }, 50)
    return copied ? t('panel.b.handoff.pasteHint') : ''
  }

  function renderGroupTaskActions(group, m, actKey) {
    if (!canWriteGroup(group) || m.recalled) return null
    const myEntry = (m.task?.people || []).find(p => p.id === state.me?.id)
    const myState = m.task?.mine ?? myEntry?.state
    // Only an assigned person whose state is still active (unread / read / working) sees report controls.
    if (!ACTIVE_TASK_STATES.has(myState)) return null

    const isReplying = state.replyingKey === actKey
    const busy = state.submittingKeys.has(actKey)
    const triggerAi = anchorId => {
      if (busy) return
      askAgent({ key: actKey, anchorId, handoff: agent => handoffGroupItem(group, m, agent, state.wbDrafts.get(actKey) || '', actKey) })
    }

    if (isReplying) {
      const mode = state.replyingMode || 'done'
      const draftText = state.wbDrafts.get(actKey) ?? (myEntry?.note || '')
      if (!state.reportTrays.has(actKey)) {
        state.reportTrays.set(actKey, myEntry?.attachments?.length ? seedTrayFromList(myEntry.attachments) : newTray())
      }

      const placeholder = mode === 'working'
        ? t('panel.b.groupTask.reply.workingPlaceholder')
        : mode === 'declined'
          ? t('panel.b.groupTask.reply.declinedPlaceholder')
          : t('panel.b.groupTask.reply.donePlaceholder')
      const emptyLabel = mode === 'working' ? t('panel.b.groupTask.reply.update') : mode === 'declined' ? t('panel.b.groupTask.reply.decline') : t('panel.b.groupTask.done')
      const activeLabel = mode === 'working' ? t('panel.b.groupTask.reply.update') : mode === 'declined' ? t('panel.b.groupTask.reply.decline') : t('common.action.send')

      const submitState = (note, tray) => guard(async () => {
        if (state.submittingKeys.has(actKey)) return
        const curDetail = state.groupDetails.get(group.id)
        const curGroup = curDetail?.group || group
        const curMsg = findGroupMessage(curDetail, m.id) || m
        const curMyState = curMsg?.task?.mine ?? (curMsg?.task?.people || []).find(p => p.id === state.me?.id)?.state
        if (!state.groupsOn || !curDetail) { evictGroup(group.id, t('panel.b.group.unavailable')); return }
        if (!canWriteGroup(curGroup)) {
          state.replyingKey = null; renderDetail()
          return toast(t('panel.b.groupTask.readOnly'), 'warn')
        }
        if (curMsg?.recalled) {
          state.replyingKey = null; renderDetail()
          return toast(t('panel.b.groupTask.recalled'), 'warn')
        }
        if (!ACTIVE_TASK_STATES.has(curMyState)) {
          state.replyingKey = null; renderDetail()
          return toast(t('panel.b.groupTask.settled'), 'warn')
        }
        if (trayBusy(tray)) return toast(t('panel.b.groupTask.uploading'), 'warn')
        if (trayFailed(tray)) return toast(t('panel.b.groupTask.uploadFailed'), 'warn')

        const readyFiles = tray.files.filter(f => f.state === 'ready' && f.fileId)
        const pickedEntries = [...tray.entries]
        const attachments = [
          ...pickedEntries.map(e => ({ uri: e.uri })),
          ...readyFiles.map(f => ({ fileId: f.fileId })),
        ]
        const fp = JSON.stringify({ gid: group.id, mid: m.id, state: mode, note, attachments })
        const reqEntry = resolveRequestId(state.reportReqIds.get(actKey), fp)
        state.reportReqIds.set(actKey, reqEntry)

        state.submittingKeys.add(actKey)
        renderDetail()

        let res
        try {
          res = await api(`groups/${encodeURIComponent(group.id)}/messages/${encodeURIComponent(m.id)}/state`, {
            method: 'POST',
            body: {
              state: mode,
              ...(note ? { note } : {}),
              ...(attachments.length ? { attachments } : {}),
              requestId: reqEntry.requestId,
            },
          })
        } catch (err) {
          state.submittingKeys.delete(actKey)
          renderDetail()
          if (handleGroupError(group.id, err, { messageScoped: true })) return
          throw err
        }

        state.submittingKeys.delete(actKey)
        state.reportReqIds.delete(actKey)
        if (res?.message) recordGroupMutation(group.id, res.message)
        state.replyingKey = null
        state.reportAttachOpenKey = null
        state.wbDrafts.delete(actKey)
        const subFileSet = new Set(readyFiles)
        const subUriSet = new Set(pickedEntries.map(e => e.uri))
        tray.files = tray.files.filter(f => !subFileSet.has(f))
        tray.entries = tray.entries.filter(e => !subUriSet.has(e.uri))
        if (!trayCount(tray)) state.reportTrays.delete(actKey)
        renderList(); renderDetail()
        toast(mode === 'working' ? t('panel.b.groupTask.sent.working') : mode === 'declined' ? t('panel.b.groupTask.sent.declined') : t('panel.b.groupTask.sent.done'))

        try {
          await refreshGroupDetail(group.id, { markRead: false })
          await loadMessages(true)
        } catch (refreshErr) {
          if (refreshErr instanceof Expired) return gate(t('panel.b.sessionExpired'))
          toast(t('panel.b.groupTask.syncLater'), 'warn')
        }
      })()

      return renderInlineReplyBox({
        key: actKey,
        draftText,
        placeholder,
        emptyLabel,
        activeLabel,
        busy,
        shareTip: true,
        onSubmit: submitState,
        onAi: triggerAi,
      })
    }

    const openMode = nextMode => {
      if (busy) return
      state.replyingKey = actKey
      state.replyingMode = nextMode
      renderDetail()
      requestAnimationFrame(() => document.querySelector(`[data-act-key="${CSS.escape(actKey)}"] .inline-reply-input`)?.focus())
    }

    return el('div', { class: 'action-whisper' },
      el('button', { type: 'button', class: 'act-link', disabled: busy, onclick: () => openMode('working') }, el('span', { text: t('panel.b.groupTask.working') })),
      el('button', { type: 'button', class: 'act-link', disabled: busy, onclick: () => openMode('done') }, icon('check', 13), el('span', { text: t('panel.b.groupTask.done') })),
      el('button', { type: 'button', class: 'act-link', disabled: busy, text: t('panel.b.groupTask.decline'), onclick: () => openMode('declined') }),
      agentButton({ key: actKey, slot: 'task', cls: 'act-link', withIcon: true, disabled: busy, run: triggerAi }))
  }

  function buildTasksSourceList(detail) {
    const merged = new Map()
    for (const m of (detail.messages || [])) if (m?.kind === 'task') merged.set(m.id, m)
    for (const m of (detail.tasksOnlyMessages || [])) if (m?.id) merged.set(m.id, m)
    for (const m of (detail.openTasks || [])) if (m?.id) merged.set(m.id, m)
    return [...merged.values()].sort((a, b) => (a.seq || 0) - (b.seq || 0))
  }
