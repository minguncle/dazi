
  // ---- 群置顶：群主和管理员放在顶上给所有人看的消息（服务端给 group.pins，最新的在前；group.canPin 说我能不能动） ----
  // 顶栏只多一行：默认只列最新一条，其余收在「还有 N 条置顶」里。
  function groupPinLines(group, open) {
    const pins = Array.isArray(group?.pins) ? group.pins : []
    return { shown: open ? pins : pins.slice(0, 1), more: open ? 0 : Math.max(0, pins.length - 1), total: pins.length }
  }
  function groupCanPinMessage(group, m) {
    return Boolean(group?.canPin === true && m && !m.recalled && !m.pat && !m.goalEvent)
  }
  function renderGroupPins(group, { open = false, busy = () => false, onJump, onToggle, onUnpin } = {}) {
    const { shown, more, total } = groupPinLines(group, open)
    return shown.map((p, i) => el('div', { class: 'pin-tasks-row pin-msg-row' },
      el('span', { class: 'pin-tasks-label', text: t('panel.b.pin.label') }),
      el('button', { type: 'button', class: 'pin-task-chip pin-msg', title: t('panel.b.pin.title', { name: p.from || '', text: p.snippet || '' }), onclick: () => onJump(p) },
        el('b', { text: p.from || t('panel.b.fallback.member') }),
        el('span', { class: 'title', text: p.snippet || t('panel.b.pin.noText') })),
      group.canPin === true ? el('button', { type: 'button', class: 'meta-link', disabled: busy(p.id), text: t('panel.b.pin.unpin'), onclick: () => onUnpin(p) }) : null,
      i === 0 && more ? el('button', { type: 'button', class: 'meta-link', text: t('panel.b.pin.more', { count: more }), onclick: onToggle }) : null,
      i === 0 && open && total > 1 ? el('button', { type: 'button', class: 'meta-link', text: t('panel.b.collapse'), onclick: onToggle }) : null))
  }
  function toggleGroupPin(groupId, messageId, on) {
    const key = `pin:${groupId}:${messageId}`
    if (state.submittingKeys.has(key)) return
    guard(async () => {
      state.submittingKeys.add(key)
      renderDetail()
      let res
      try {
        res = await api(`groups/${encodeURIComponent(groupId)}/messages/${encodeURIComponent(messageId)}/${on ? 'pin' : 'unpin'}`, { method: 'POST', body: {} })
      } catch (err) {
        state.submittingKeys.delete(key)
        renderDetail()
        if (handleGroupError(groupId, err, { messageScoped: true })) return
        // 满 3 条、已撤回、不再是群主或管理员：服务端的话已经说明白了。
        if ([400, 403, 409].includes(err.status)) { toast(err.message || (on ? t('panel.b.pin.notPinned') : t('panel.b.pin.notUnpinned')), 'warn'); return }
        throw err
      }
      state.submittingKeys.delete(key)
      const detail = state.groupDetails.get(groupId)
      if (res?.group && detail) { detail.group = res.group; syncGroupSummaryFromDetail(detail) }
      recordGroupMutation(groupId)
      renderList(); renderDetail()
      toast(on ? t('panel.b.pin.pinned') : t('panel.b.pin.unpinned'))
    })()
  }

  // ---- Group Pinned Top Context Bar (Purpose + Members + Open Tasks) ----
  function renderGroupPinBar(detail) {
    const group = detail.group
    const members = detail.members || []
    // 有目标的群：原来放「未了结的活」的那一行改放席位；派给 Agent 的活已经在时间线上一件一行，这里只留派给人的。
    const goalView = state.groupGoals.get(group.id) || null
    const goal = goalView?.goal
    const isGoalLead = Boolean(goal && goal.lead?.userId === state.me?.id)
    const isGoalParticipant = Boolean(goal?.participants?.some(p => p.userId === state.me?.id && p.state !== 'left' && p.state !== 'invited'))
    let goalActions = null
    if (goal && goal.state === 'running' && canWriteGroup(group) && (isGoalLead || isGoalParticipant)) {
      const goalKey = `goal:${group.id}:${goal.id}`
      noteHandoff(goalKey, { ok: true, handedTo: state.goalHandedLocal.get(goalKey) || '', alive: () => state.groupGoals.get(group.id)?.goal?.id === goal.id && state.groupGoals.get(group.id)?.goal?.state === 'running' })
      goalActions = el('span', { class: 'pin-goal-acts', 'data-act-key': goalKey },
        agentButton({ key: goalKey, slot: 'pin', cls: 'meta-link', run: anchorId => askAgent({ key: goalKey, anchorId, handoff: agent => handoffGoal(group, goal, isGoalLead, agent) }) }),
        el('button', { type: 'button', class: 'meta-link', text: t('panel.b.copyPrompt'), title: t('panel.b.copyPromptTitle'), onclick: () => copyText(goalPrompt(group, goal, isGoalLead)).then(ok => toast(ok ? t('panel.b.handoff.pasteHint') : t('panel.b.copyFailed'), ok ? '' : 'warn')) }))
    }
    const seatChips = goalView ? goalSeatChips(goalView.seats || [], state.me?.id, pendingSeatCalls(seatCallSource(detail), state.me?.id), goalJoinAskedAt(group.id, goalView.goal?.id)) : []
    // 时间线上已经有它那一行的才不重复列；更早、不在当前页的未结的活仍列在这里，点了能跳过去。
    const onTimeline = groupTimelineList(detail, state.groupViewFilter, state.me?.id).filter(m => !m.recalled)
    const openTasks = pinOpenTasks(detail.openTasks, { goal: Boolean(goalView), shownIds: new Set(onTimeline.map(m => m.id)) })

    const purposeText = group.purpose
      || (group.kind === 'project' ? t('panel.b.pinBar.projectPurpose', { name: group.project?.name || group.name }) : t('panel.b.pinBar.purpose'))

    const memberAvatars = members.slice(0, 4).map(m => avatar(m.agent?.avatar || 'engineer', 18))
    const totalMembers = group.memberCount || members.length

    return el('div', { class: 'group-pin-bar' },
      el('div', { class: 'group-pin-row' },
        el('div', { class: 'group-purpose' },
          el('span', { class: 'tag', text: t('panel.b.pinBar.purposeTag') }),
          el('span', { class: 'txt', text: purposeText })),
        el('div', { class: 'group-pin-actions' },
          goalActions,
          ...[['tasks', 'panel.b.history.tasks', 'tasks'], ['search', 'panel.b.history.search', 'search']].map(([kind, label, glyph]) =>
            el('button', { type: 'button', class: 'ghost', title: t(label), 'aria-label': t(label),
              onclick: () => renderGroupSearchDrawer(group.id, kind) }, icon(glyph, 16), t(label))),
          el('button', {
            type: 'button',
            class: 'group-member-pill',
            title: t('panel.b.pinBar.membersTitle'),
            onclick: () => { state.drawerOpen = !state.drawerOpen; renderDetail() },
          },
            memberAvatars.length ? el('span', { class: 'avatar-stack' }, ...memberAvatars) : null,
            el('span', { text: t('panel.b.pinBar.members', { n: `${totalMembers}${detail.membersMore ? '+' : ''}` }) })))),

      ...renderGroupPins(group, {
        open: state.groupPinsOpen === group.id,
        busy: id => state.submittingKeys.has(`pin:${group.id}:${id}`),
        onJump: p => jumpToGroupMessage(group.id, p.id, { seq: p.seq ?? null, notFound: t('panel.b.messageNotFound') }),
        onToggle: () => { state.groupPinsOpen = state.groupPinsOpen === group.id ? null : group.id; renderDetail() },
        onUnpin: p => toggleGroupPin(group.id, p.id, false),
      }),

      seatChips.length ? el('div', { class: 'pin-tasks-row seat-row' },
        el('span', { class: 'pin-tasks-label', text: t('panel.b.pinBar.seats') }),
        ...seatChips.map(c => el(c.targetId || (c.invite && canWriteGroup(group)) ? 'button' : 'span', {
          ...(c.targetId ? { type: 'button', title: t('panel.b.pinBar.seatJump'), onclick: () => flashTimelineNode(`gmsg:${c.targetId}`) }
            : c.invite && canWriteGroup(group) ? { type: 'button', title: c.hint, 'aria-haspopup': 'menu', onclick: ev => { ev.stopPropagation(); openGoalInviteMenu(group, goalView, ev.currentTarget) } }
            : c.hint ? { title: c.hint } : {}),
          class: `pin-task-chip seat is-${c.tone}`,
        },
          // 席位用它自家的图标，状态点挂在图标右下角；还没定 Agent 的（邀请中）只有状态点。
          AGENT_ICON[c.agent]
            ? el('span', { class: `seat-icon ${c.tone}` }, agentIcon(c.agent), el('span', { class: `state-dot ${c.tone}` }))
            : el('span', { class: `state-dot ${c.tone}` }),
          el('b', { text: c.label }),
          el('span', { class: 'title', text: c.text })))) : null,

      openTasks.length ? el('div', { class: 'pin-tasks-row' },
        el('span', { class: 'pin-tasks-label', text: t('panel.b.openWork', { count: openTasks.length }) }),
        ...openTasks.slice(0, 5).map(taskItem => {
          const mineOpen = Boolean(taskItem.task?.mine && ACTIVE_TASK_STATES.has(taskItem.task.mine))
          const activeDenom = Math.max(0, (taskItem.task?.total || 0) - (taskItem.task?.cancelled || 0))
          return el('button', {
            type: 'button',
            class: `pin-task-chip${mineOpen ? ' mine-open' : ''}`,
            title: plainSnippet(taskItem.body, 100),
            onclick: () => jumpOrOpenGroupTask(group.id, taskItem.id),
          },
            mineOpen ? el('span', { class: 'tiny-dot' }) : null,
            el('span', { class: 'title', text: plainSnippet(taskItem.body, 34) || t('panel.b.pinBar.taskFallback') }),
            el('span', { class: 'prog', text: `${taskItem.task?.done || 0}/${activeDenom}` }))
        })) : null)
  }

  // 项目群「+ 加人」和「移出」：只有项目负责人有（服务端在群详情里给他 addable：项目里还没进群的人）。
  function groupCanAddToProject(group, detail) {
    return Boolean(group?.kind === 'project' && group.myRole === 'owner' && canWriteGroup(group) && Array.isArray(detail?.addable))
  }
  // 选人列表：去掉自己和已在群里的。项目群里拉不了的人（不在项目里）照样列出来，带一句为什么（blocked），不等点了才报错。
  function groupAddCandidates(group, detail, list, meId) {
    const inGroup = new Set((detail?.members || []).map(m => m.id))
    const rows = (list || []).filter(p => p.id !== meId && !inGroup.has(p.id)).map(p => ({ id: p.id, name: p.name }))
    if (group?.kind !== 'project') return rows
    const ok = new Set((detail?.addable || []).map(p => p.id))
    return rows.map(p => ok.has(p.id) ? p : { ...p, blocked: t('panel.b.drawer.notInProject') })
  }
  function renderGroupAddRows(rows, onAdd) {
    return rows.map(p => el('li', {},
      el('button', { type: 'button', disabled: Boolean(p.blocked), text: p.blocked ? p.name : `+ ${p.name}`, ...(p.blocked ? {} : { onclick: () => onAdd(p) }) }),
      p.blocked ? el('div', { class: 'drawer-hero-sub', text: p.blocked }) : null))
  }
