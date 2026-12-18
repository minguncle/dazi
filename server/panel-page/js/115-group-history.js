
  function renderGroupMaterial(gid, item) {
    if (item.type === 'link') return el('div', { class: 'gsearch-item' }, el('a', { class: 'meta-link group-material-link', href: item.url, title: item.url, target: '_blank', rel: 'noopener noreferrer' }, el('span', { text: item.title })))
    return renderFileChip(item.messageId, { fileName: item.title, fileId: item.fileId, fileSize: item.fileSize, uri: item.url },
      { isGroup: true, groupId: gid, streamUnknownSize: true })
  }
  // A separate window avoids joining disjoint pages or advancing the live read cursor.
  async function showGroupHistoryWindow(gid, id, seq, notFound) {
    const drawer = $('group-search-drawer')
    const list = el('div', { 'aria-live': 'polite' })
    const button = (label, onclick) => el('button', { type: 'button', class: 'ghost', text: t('panel.b.history.' + label), onclick })
    const older = button('earlier', () => load('before'))
    const newer = button('later', () => load('after'))
    let page
    const load = guard(async cursor => {
      older.disabled = newer.disabled = true
      try {
        const edge = cursor === 'before' ? page.messages[0]?.seq : cursor === 'after' ? page.messages.at(-1)?.seq : seq
        const result = await fetchGroupDetail(gid, { [cursor]: edge, limit: 40 })
        if (!drawer.open || !drawer.contains(list)) return
        const hit = result.messages.find(m => m.id === id && !m.recalled)
        if (cursor === 'around' && !hit) { drawer.close(); toast(notFound, 'warn'); return }
        if (!result.messages.length) return
        page = result
        older.hidden = !page.hasMore
        newer.hidden = cursor !== 'before' && !page.hasNewer
        list.replaceChildren(...page.messages.map(m => {
          const row = el('article', { class: 'group-search-hit' },
            el('strong', { text: [m.from, m.fromAgent, when(m.sentAt)].filter(Boolean).join(' · ') }),
            el('p', { text: m.body }))
          if (m === hit) row.classList.add('history-target')
          return row
        }))
        list.querySelector('.history-target')?.scrollIntoView({ block: 'center' })
      } finally { older.disabled = newer.disabled = false }
    })
    drawer.replaceChildren(el('div', { class: 'row' }, el('strong', { id: 'group-search-title', text: t('panel.b.history.context') }),
      older, newer, button('close', () => drawer.close())), list)
    drawer.showModal()
    await load('around')
  }
  function groupSearchHit(gid, kind, item, q) {
    if (kind === 'file') return renderGroupMaterial(gid, item)
    return el('button', { type: 'button', class: 'ghost group-search-hit',
      text: [item.from, when(item.sentAt), plainSnippet(item.body, 180) || item.attachments?.[0]?.fileName].filter(Boolean).join(' · '),
      onclick: () => {
        $('group-search-drawer').close()
        jumpToGroupMessage(gid, item.id, { seq: item.seq })
      } })
  }
  function renderGroupTaskHistorySection(gid, task, inspect) {
    return el('div', { class: 'row' }, groupSearchHit(gid, 'task', task),
      el('button', { type: 'button', class: 'ghost', text: t('panel.b.history.thread'), onclick: () => inspect(task) }))
  }
  function renderGroupSearchDrawer(gid, initial) {
    const drawer = $('group-search-drawer')
    const query = el('input', { type: 'search', maxLength: 100, placeholder: t('panel.b.history.search') })
    const results = el('div', { 'aria-live': 'polite' })
    const button = (label, onclick) => el('button', { type: 'button', class: 'ghost', text: t('panel.b.history.' + label), onclick })
    let kind = initial === 'tasks' ? 'settled' : 'msg'
    let task = null, generation = 0
    const base = 'groups/' + encodeURIComponent(gid)
    const load = guard(async (before = null) => {
      const version = ++generation
      const history = kind === 'settled'
      const path = task ? '/tasks/' + encodeURIComponent(task.id) + '/thread' : history ? '/tasks' : '/search'
      const q = new URLSearchParams(history || task ? {} : { kind, q: query.value.trim() })
      if (before) q.set(history || task ? 'beforeSeq' : 'before', String(before))
      if (!before) results.replaceChildren()
      const page = await api(base + path + '?' + q)
      if (version !== generation || !drawer.open || !drawer.contains(results)) return
      const items = task ? page.messages : history ? page.tasks : page.items
      if (!before && task) results.append(groupSearchHit(gid, 'task', page.root))
      for (const item of items) {
        const row = history && !task ? renderGroupTaskHistorySection(gid, item, selected => { task = selected; load() })
          : groupSearchHit(gid, kind, item, query.value)
        results.append(row)
      }
      if (!items.length && !before && !task) results.append(el('p', { text: t('panel.b.history.empty') }))
      const cursor = page.nextBeforeSeq ?? items.at(-1)?.seq
      if ((page.more || page.hasMore) && cursor) {
        const more = button('more', async () => { more.disabled = true; await load(cursor); more.remove() })
        results.append(more)
      }
    })
    const tabs = ['settled', 'task', 'msg', 'mine', 'file'].map(k => button(k, () => {
      kind = k; task = null; query.disabled = k === 'settled'; load()
    }))
    query.disabled = kind === 'settled'
    query.addEventListener('input', () => { task = null; load() })
    drawer.replaceChildren(el('div', { class: 'row' },
      el('strong', { id: 'group-search-title', text: t('panel.b.history.' + initial) }), query, button('close', () => drawer.close())),
      el('div', { class: 'row' }, ...tabs), results)
    drawer.showModal()
    if (!query.disabled) query.focus()
    load()
  }

  function renderContextDrawer() {
    const drawer = $('context-drawer')
    if (!drawer || !state.current || state.current === 'conflicts' || state.current.startsWith('task:') || state.current.startsWith('decision:')) { drawer?.replaceChildren(); return }

    if (state.current.startsWith('group:')) {
      const gid = state.current.slice(6)
      const detail = state.groupDetails.get(gid)
      const group = detail?.group || state.groups.find(g => g.id === gid)
      if (!group) { drawer.replaceChildren(); return }

      const members = detail?.members || []
      const msgs = detail?.messages || []
      const openTasks = (detail?.openTasks || []).filter(taskItem => !taskItem.recalled && (taskItem.task ? taskItem.task.open > 0 : true))
      const isTopic = group.kind === 'topic'
      const isTopicOwner = isTopic && group.myRole === 'owner' && canWriteGroup(group)
      const canEditGroupInfo = isTopicOwner || (group.kind === 'project' && group.myRole === 'owner' && canWriteGroup(group))
      const activeEditField = (canEditGroupInfo && state.editingGroupId === group.id) ? state.editingGroupField : null
      const hadInlineFocus = Boolean(activeEditField && drawer.querySelector('.drawer-inline-input') === document.activeElement)
      // 话题群是群主管人；项目群是项目负责人管人（拉项目里的人、移人）。
      const canManageMem = isTopicOwner || groupCanAddToProject(group, detail)
      // 话题群和选人开的项目群最多 50 人；以前开的按项目权限算人的项目群不设上限。
      const capped = isTopic || Boolean(group.pickedOnly)
      const canInvite = group.canAddMembers ?? canManageMem
      const isAddingMem = canInvite && state.addingMemberGroupId === group.id
      const hasV21Avatar = Boolean(group.avatar || Array.isArray(group.faces))
      const totalMembers = group.memberCount || members.length

      const seenDocKeys = new Set()
      const uniqueDocs = []
      for (const m of [...openTasks, ...msgs]) {
        if (m.recalled) continue
        for (const a of m.attachments || []) {
          const k = a.uri || a.fileId
          if (!k || seenDocKeys.has(k)) continue
          seenDocKeys.add(k)
          uniqueDocs.push({ ...a, msgId: m.id })
        }
      }

      let avatarSlot = null
      if (isTopicOwner) {
        const avLock = `gavatar:${group.id}`
        const avBusy = state.submittingKeys.has(avLock)
        const menuOpen = state.drawerAvatarMenuGroupId === group.id && Boolean(group.avatar) && !avBusy
        const fileIn = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', hidden: true })
        fileIn.addEventListener('change', guard(async () => {
          const file = fileIn.files?.[0]
          fileIn.value = ''
          if (!file || state.submittingKeys.has(avLock)) return
          if (!state.groupsOn || !state.groupDetails.has(group.id)) { evictGroup(group.id, t('panel.b.group.unavailable')); return }
          const dataUrl = await readPicture(file)
          state.submittingKeys.add(avLock)
          state.drawerAvatarMenuGroupId = null
          renderContextDrawer()
          let res
          try {
            res = await api(`groups/${encodeURIComponent(group.id)}/avatar`, { method: 'POST', body: { image: dataUrl } })
          } catch (err) {
            state.submittingKeys.delete(avLock)
            renderContextDrawer()
            if (handleGroupError(group.id, err)) return
            throw err
          }
          state.submittingKeys.delete(avLock)
          if (res?.group) {
            if (res.group.avatar) state.groupAvatarCache.set(`${group.id}:${res.group.avatar}`, { status: 'ready', dataUrl })
            if (detail) { detail.group = res.group; syncGroupSummaryFromDetail(detail) }
          }
          renderList(); renderDetail()
          toast(t('panel.b.drawer.avatarUpdated'))
        }))

        const removeGroupAvatar = guard(async () => {
          if (state.submittingKeys.has(avLock)) return
          if (!state.groupsOn || !state.groupDetails.has(group.id)) { evictGroup(group.id, t('panel.b.group.unavailable')); return }
          state.submittingKeys.add(avLock)
          state.drawerAvatarMenuGroupId = null
          renderContextDrawer()
          let res
          try {
            res = await api(`groups/${encodeURIComponent(group.id)}/avatar`, { method: 'POST', body: { image: null } })
          } catch (err) {
            state.submittingKeys.delete(avLock)
            renderContextDrawer()
            if (handleGroupError(group.id, err)) return
            throw err
          }
          state.submittingKeys.delete(avLock)
          if (res?.group && detail) { detail.group = res.group; syncGroupSummaryFromDetail(detail) }
          renderList(); renderDetail()
          toast(t('panel.b.drawer.avatarReset'))
        })

        avatarSlot = el('span', { class: 'drawer-avatar-wrap' },
          fileIn,
          el('button', {
            type: 'button',
            class: 'drawer-avatar-btn',
            disabled: avBusy,
            'aria-label': group.avatar ? t('panel.b.drawer.avatarChangeLabel') : t('panel.b.drawer.avatarUploadLabel'),
            'aria-expanded': group.avatar ? String(menuOpen) : undefined,
            onclick: e => {
              e.stopPropagation()
              if (avBusy) return
              closeContextMenu()
              if (!group.avatar) {
                fileIn.click()
                return
              }
              state.drawerAvatarMenuGroupId = menuOpen ? null : group.id
              renderContextDrawer()
            },
          },
            renderGroupAvatar(group, 44),
            el('span', { class: 'drawer-avatar-scrim', 'aria-hidden': 'true', text: avBusy ? '…' : t('panel.b.drawer.avatarChange') })),
          menuOpen ? el('div', { class: 'drawer-avatar-menu', role: 'menu', onclick: e => e.stopPropagation() },
            el('button', {
              type: 'button',
              role: 'menuitem',
              text: t('panel.b.drawer.avatarChange'),
              onclick: () => {
                state.drawerAvatarMenuGroupId = null
                renderContextDrawer()
                fileIn.click()
              },
            }),
            el('button', {
              type: 'button',
              role: 'menuitem',
              class: 'danger',
              text: t('panel.b.drawer.avatarRemove'),
              onclick: () => removeGroupAvatar(),
            })) : null)
      } else {
        avatarSlot = renderGroupAvatar(group, 44)
      }

      const patchKey = `patch:${group.id}`
      const patchBusy = state.submittingKeys.has(patchKey)
      const cancelInlineEdit = () => {
        state.editingGroupId = null
        state.editingGroupField = null
        state.editingGroupDraft = ''
        renderContextDrawer()
      }
      const saveInlineField = async (field, rawVal) => {
        if (state.submittingKeys.has(patchKey)) return
        if (!state.groupsOn || !state.groupDetails.has(group.id)) { evictGroup(group.id, t('panel.b.group.unavailable')); return }
        const trimmed = String(rawVal ?? '').trim()
        if (field === 'name' && !trimmed) {
          toast(t('panel.b.drawer.nameEmpty'), 'warn')
          return
        }
        const orig = String((field === 'name' ? group.name : group.purpose) || '').trim()
        if (trimmed === orig) {
          cancelInlineEdit()
          return
        }
        state.submittingKeys.add(patchKey)
        renderContextDrawer()
        let res
        try {
          res = await api(`groups/${encodeURIComponent(group.id)}`, {
            method: 'PATCH',
            body: { [field]: trimmed },
          })
        } catch (err) {
          state.submittingKeys.delete(patchKey)
          cancelInlineEdit()
          if (handleGroupError(group.id, err)) return
          if (err instanceof Expired) { gate(t('panel.b.sessionExpired')); return }
          toast(err.message || t('panel.b.drawer.saveFailed'), 'bad')
          return
        }
        state.submittingKeys.delete(patchKey)
        state.editingGroupId = null
        state.editingGroupField = null
        state.editingGroupDraft = ''
        recordGroupMutation(group.id)
        if (res?.group && detail) { detail.group = res.group; syncGroupSummaryFromDetail(detail) }
        renderList(); renderDetail()
        toast(field === 'name' ? t('panel.b.drawer.nameSaved') : t('panel.b.drawer.purposeSaved'))
        try {
          await refreshGroupDetail(group.id, { markRead: false })
          await loadMessages(true)
        } catch { /* ignore transient sync error */ }
      }

      let nameNode
      if (activeEditField === 'name') {
        const nameIn = el('input', {
          class: 'drawer-inline-input name',
          value: state.editingGroupDraft,
          maxlength: '80',
          placeholder: t('panel.b.drawer.namePlaceholder'),
          'aria-label': t('panel.b.drawer.nameLabel'),
          ...(patchBusy ? { readonly: '' } : {}),
        })
        nameIn.addEventListener('input', () => { state.editingGroupDraft = nameIn.value })
        nameIn.addEventListener('keydown', e => {
          if (e.isComposing || e.keyCode === 229) return
          if (e.key === 'Enter') { e.preventDefault(); saveInlineField('name', nameIn.value) }
          if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelInlineEdit() }
        })
        nameNode = nameIn
      } else if (canEditGroupInfo) {
        nameNode = el('button', {
          type: 'button',
          class: 'drawer-inline-trigger name',
          title: t('panel.b.drawer.nameEdit'),
          text: group.name,
          onclick: () => {
            state.drawerAvatarMenuGroupId = null
            state.editingGroupId = group.id
            state.editingGroupField = 'name'
            state.editingGroupDraft = group.name || ''
            renderContextDrawer()
            requestAnimationFrame(() => {
              const elIn = drawer.querySelector('.drawer-inline-input.name')
              if (elIn) { elIn.focus(); elIn.select() }
            })
          },
        })
      } else {
        nameNode = el('div', { class: 'drawer-hero-name', text: group.kind === 'project' ? `# ${group.name}` : group.name })
      }

      const heroNode = el('div', { class: 'drawer-hero' },
        avatarSlot,
        el('div', { class: 'drawer-hero-copy' },
          nameNode,
          el('div', { class: 'drawer-hero-sub', text: [t('panel.b.drawer.memberCount', { count: Number(totalMembers) || 0 }),
            group.kind === 'project' ? (group.pickedOnly ? t('panel.b.drawer.pickedOnly') : t('panel.b.drawer.projectSynced')) : (group.myRole === 'owner' ? t('panel.b.drawer.youOwn') : '')].filter(Boolean).join(' · ') })))

      let metaBody
      if (activeEditField === 'purpose') {
        const purposeIn = el('textarea', {
          class: 'drawer-inline-input purpose',
          rows: '3',
          maxlength: '500',
          placeholder: t('panel.b.drawer.purposePlaceholder'),
          'aria-label': t('panel.b.drawer.purposeLabel'),
          ...(patchBusy ? { readonly: '' } : {}),
        })
        purposeIn.value = state.editingGroupDraft
        purposeIn.addEventListener('input', () => { state.editingGroupDraft = purposeIn.value })
        purposeIn.addEventListener('keydown', e => {
          if (e.isComposing || e.keyCode === 229) return
          if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); saveInlineField('purpose', purposeIn.value) }
          if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelInlineEdit() }
        })
        metaBody = el('div', { class: 'drawer-note' },
          purposeIn,
          group.archived ? el('div', { class: 'chat-head-meta', text: t('panel.b.drawer.archived') }) : null)
      } else if (canEditGroupInfo) {
        metaBody = el('div', { class: 'drawer-note' },
          el('button', {
            type: 'button',
            class: `drawer-inline-trigger purpose${group.purpose ? '' : ' placeholder'}`,
            title: t('panel.b.drawer.purposeEdit'),
            text: group.purpose || t('panel.b.drawer.purposeAdd'),
            onclick: () => {
              state.drawerAvatarMenuGroupId = null
              state.editingGroupId = group.id
              state.editingGroupField = 'purpose'
              state.editingGroupDraft = group.purpose || ''
              renderContextDrawer()
              requestAnimationFrame(() => {
                const elIn = drawer.querySelector('.drawer-inline-input.purpose')
                if (elIn) { elIn.focus(); elIn.setSelectionRange(elIn.value.length, elIn.value.length) }
              })
            },
          }),
          group.archived ? el('div', { class: 'chat-head-meta', text: t('panel.b.drawer.archived') }) : null)
      } else {
        const projectName = group.project?.name || group.name
        metaBody = el('div', { class: 'drawer-note' },
          el('div', { text: group.purpose || (group.kind === 'project' ? (group.pickedOnly ? t('panel.b.drawer.projectPickedNote', { name: projectName }) : t('panel.b.drawer.projectSyncedNote', { name: projectName })) : t('panel.b.drawer.sharedContext')) }),
          group.archived ? el('div', { class: 'chat-head-meta', text: t('panel.b.drawer.archived') }) : null)
      }

      let addMemberBox = null
      if (isAddingMem) {
        const searchIn = el('input', { type: 'search', class: 'sidebar-search', placeholder: isTopic ? t('panel.b.drawer.addSearchTopic') : t('panel.b.drawer.addSearchProject') })
        const candList = el('ul', { class: 'entry-results' })
        const renderCandidates = list => {
          candList.replaceChildren(...renderGroupAddRows(groupAddCandidates(group, detail, list, state.me?.id), p => guard(async () => {
              const lockKey = `add-mem:${group.id}:${p.id}`
              if (state.submittingKeys.has(lockKey)) return
              if (!state.groupsOn || !state.groupDetails.has(group.id)) { evictGroup(group.id, t('panel.b.group.unavailable')); return }
              if (capped && (group.memberCount || members.length) >= 50) return toast(isTopic ? t('panel.b.drawer.topicFull') : t('panel.b.drawer.groupFull'), 'warn')
              state.submittingKeys.add(lockKey)
              try {
                await api(`groups/${encodeURIComponent(group.id)}/members`, { method: 'POST', body: { add: [p.id] } })
              } catch (err) {
                state.submittingKeys.delete(lockKey)
                if (handleGroupError(group.id, err)) return
                throw err
              }
              state.submittingKeys.delete(lockKey)
              recordGroupMutation(group.id)
              toast(t('panel.b.drawer.added', { name: p.name }))
              try {
                await refreshGroupDetail(group.id, { markRead: false })
                await loadMessages(true)
              } catch { /* ignore */ }
            })()))
        }
        if (!isTopic) {
          const ready = (detail?.addable || []).slice(0, 8)
          if (ready.length) renderCandidates(ready)
          else candList.replaceChildren(el('li', {}, el('div', { class: 'drawer-hero-sub', text: t('panel.b.drawer.allIn') })))
        } else if (state.directoryLoaded) {
          const allDir = [
            ...(state.directory?.departments || []).flatMap(d => d.members || []),
            ...(state.directory?.ungrouped || []),
          ]
          renderCandidates(allDir.slice(0, 8))
        }
        searchIn.addEventListener('input', guard(async () => {
          const q = searchIn.value.trim()
          if (!q) { candList.replaceChildren(); return }
          const res = await api(`people?q=${encodeURIComponent(q)}`)
          renderCandidates(res.people || [])
        }))
        addMemberBox = el('div', { class: 'drawer-add-box' }, searchIn, candList)
      }

      const leaveConfirming = state.confirmingLeaveGroupId === group.id
      const leaveBusy = state.submittingKeys.has(`leave:${group.id}`)
      // Handing the group over is the owner's alone, in a topic group; the server says so (canTransfer). An older
      // server does not, and then there is no button.
      const canTransfer = group.canTransfer === true
      const leavePromptText = group.myRole === 'owner'
        ? (totalMembers <= 1 ? t('panel.b.drawer.leaveLast')
          : canTransfer ? t('panel.b.drawer.leaveOwnerCanTransfer') : t('panel.b.drawer.leaveOwner'))
        : t('panel.b.drawer.leaveMember')
      // Dissolving is the owner's alone; the server says who that is. It shares the leave confirm's slot under its
      // own key, so only one of the two bars is ever open and everything that closes one closes the other.
      const canLeave = isTopic && canWriteGroup(group)
      const canDissolve = group.canDissolve === true
      // The key carries the name the bar was opened on: a rename arriving in between closes the bar.
      const dissolveKey = `dissolve:${group.id}:${group.name}`
      const dissolveConfirming = state.confirmingLeaveGroupId === dissolveKey
      const dissolveBusy = state.submittingKeys.has(`dissolve:${group.id}`)
      // Handing over shares the leave confirm's slot too: whom first, then a bar that names them.
      let transferStep = groupTransferStep(group, members, state.confirmingLeaveGroupId, state.me?.id)
      // Only once the group's people are here: before that the list is empty and nobody would be found in it.
      if (detail && transferStep.stale) {
        state.confirmingLeaveGroupId = null
        transferStep = groupTransferStep(group, members, null, state.me?.id)
      }
      const setTransferSlot = key => { state.confirmingLeaveGroupId = key; renderContextDrawer() }
      const transferSection = renderGroupTransfer(transferStep, {
        nameOf: m => {
          const shown = groupMemberInfo(group.id, m.id, m.name).shown || m.name || t('panel.b.fallback.colleague')
          return m.name && !shown.toLowerCase().includes(m.name.toLowerCase()) ? t('panel.b.drawer.nameWithReal', { shown, real: m.name }) : shown
        },
        faceOf: m => avatar(groupMemberInfo(group.id, m.id, m.name).avatar, 24),
        busy: state.submittingKeys.has(`transfer:${group.id}`),
        onPick: m => setTransferSlot(`${transferStep.key}:${m.id}`),
        onCancel: () => setTransferSlot(null),
        onConfirm: m => executeTransferGroup(group, m, `${transferStep.key}:${m.id}`),
      })

      drawer.replaceChildren(...[
        el('div', { class: 'drawer-section' },
          el('div', { class: 'drawer-head' },
            el('span', { text: group.kind === 'project' ? t('panel.b.drawer.projectHead', { name: group.project?.name || group.name }) : t('panel.b.drawer.head') }),
            el('span', { class: 'group-pin-actions' },
              !group.archived ? el('button', {
                type: 'button',
                class: 'meta-link',
                text: group.muted ? t('panel.b.drawer.unmute') : t('panel.b.drawer.mute'),
                onclick: guard(async () => {
                  const muteKey = `mute:${group.id}`
                  if (state.submittingKeys.has(muteKey)) return
                  if (!state.groupsOn || !state.groupDetails.has(group.id)) { evictGroup(group.id, t('panel.b.group.unavailable')); return }
                  const nextMuted = !group.muted
                  state.submittingKeys.add(muteKey)
                  let res
                  try {
                    res = await api(`groups/${encodeURIComponent(group.id)}/prefs`, { method: 'POST', body: { muted: nextMuted } })
                  } catch (err) {
                    state.submittingKeys.delete(muteKey)
                    if (handleGroupError(group.id, err)) return
                    throw err
                  }
                  state.submittingKeys.delete(muteKey)
                  recordGroupMutation(group.id)
                  if (res?.group && detail) { detail.group = res.group; syncGroupSummaryFromDetail(detail) }
                  renderList(); renderDetail()
                  toast(nextMuted ? t('panel.b.drawer.muted') : t('panel.b.drawer.unmuted'))
                  try {
                    await refreshGroupDetail(group.id, { markRead: false })
                    await loadMessages(true)
                  } catch { /* ignore */ }
                }),
              }) : null)),
          heroNode,
          metaBody),

        el('div', { class: 'drawer-section' },
          el('div', { class: 'drawer-head' }, el('span', { text: t('panel.b.openWork', { count: openTasks.length }) })),
          ...(openTasks.length ? openTasks.map(taskItem => {
            const activeDenom = Math.max(0, (taskItem.task?.total || 0) - (taskItem.task?.cancelled || 0))
            return el('button', {
              type: 'button',
              class: 'drawer-item',
              onclick: () => jumpOrOpenGroupTask(group.id, taskItem.id),
            },
              el('strong', { text: plainSnippet(taskItem.body, 42) }),
              el('span', { text: t('panel.b.drawer.taskProgress', { name: taskItem.from, done: taskItem.task?.done || 0, total: activeDenom }) }))
          }) : [el('div', { class: 'drawer-note', text: t('panel.b.drawer.noOpenWork') })])),

        el('div', { class: 'drawer-section drawer-page-section', 'data-group-info': 'files' },
          el('div', { class: 'drawer-head' }, el('span', { text: t('panel.b.drawer.files', { count: uniqueDocs.length }) })),
          uniqueDocs.length
            ? el('div', { class: 'attach-wrap' }, ...uniqueDocs.slice(0, 10).map(a => renderFileChip(a.msgId, a, { isGroup: true, groupId: group.id })))
            : el('div', { class: 'drawer-note', text: t('panel.b.drawer.noFiles') })),

        el('div', { class: 'drawer-section drawer-page-section', 'data-group-info': 'members' },
          el('div', { class: 'drawer-head' },
            el('span', { text: t('panel.b.drawer.members', { n: `${totalMembers}${capped ? ' / 50' : ''}` }) }),
            canInvite && (!capped || totalMembers < 50) ? el('button', {
              type: 'button',
              class: 'meta-link',
              text: isAddingMem ? t('panel.b.collapse') : t('panel.b.drawer.addPeople'),
              onclick: () => { state.addingMemberGroupId = isAddingMem ? null : group.id; renderContextDrawer() },
            }) : null),
          canManageMem && typeof group.inviteManagersOnly === 'boolean' ? el('label', { class: 'drawer-note' },
            el('input', { type: 'checkbox', ...(group.inviteManagersOnly ? { checked: 'checked' } : {}),
              onchange: guard(async event => {
                const input = event.currentTarget
                input.disabled = true
                try {
                  await api('groups/' + encodeURIComponent(group.id), { method: 'PATCH', body: { inviteManagersOnly: input.checked } })
                  recordGroupMutation(group.id)
                  await refreshGroupDetail(group.id, { markRead: false })
                } catch (error) {
                  input.checked = group.inviteManagersOnly
                  throw error
                } finally { input.disabled = false }
              }),
            }), t('panel.b.drawer.limitInvites')) : null,
          addMemberBox,
          ...members.map(m => {
            const info = groupMemberInfo(group.id, m.id, m.name)
            // A project group takes its roles from the project, where several people may run it: the one who opened
            // the group is its owner, the rest of them are the project's managers.
            const ownsGroup = isTopic ? m.role === 'owner' : Boolean(group.createdBy?.id && m.id === group.createdBy.id)
            const roleTag = ownsGroup ? t('panel.b.role.owner') : m.role === 'owner' ? t('panel.b.role.admin') : m.role === 'viewer' ? t('panel.b.role.viewer') : ''
            const canRemove = Boolean(canManageMem && m.id !== state.me?.id)
            const rmKey = `rm-mem:${group.id}:${m.id}`
            const rmBusy = state.submittingKeys.has(rmKey)
            const rmConfirming = state.confirmingRemoveKey === rmKey
            const shown = info.shown || m.name || t('panel.b.fallback.colleague')
            const real = m.name || ''
            const needsReal = Boolean(real && !shown.toLowerCase().includes(real.toLowerCase()))
            const displayName = needsReal ? t('panel.b.drawer.nameWithReal', { shown, real }) : shown
            const clientLabels = [...new Set((info.clients || []).map(clientLabel).filter(Boolean))]
            const clientsSummary = clientLabels.length > 1 ? `${clientLabels[0]} +${clientLabels.length - 1}` : (clientLabels[0] || '')
            const clientsFull = clientLabels.join(' · ')
            const fullName = real && shown !== real ? t('panel.b.drawer.nameWithReal', { shown, real }) : displayName
            const rowTitle = [fullName, roleTag, clientsFull].filter(Boolean).join(' · ')
            return el('div', { class: 'drawer-member', 'data-group-member': displayName, title: rowTitle },
              avatar(info.avatar, 24),
              el('span', { class: 'drawer-member-name', text: displayName }),
              roleTag ? el('span', { class: ownsGroup ? 'drawer-role-tag is-owner' : 'drawer-role-tag', text: roleTag }) : null,
              canRemove || clientsSummary ? el('span', { class: 'clients', title: !canRemove && clientsFull ? clientsFull : null },
                canRemove
                  ? (rmConfirming
                      ? el('span', { class: 'drawer-confirm-btns' },
                          el('button', {
                            type: 'button',
                            class: 'meta-link danger',
                            disabled: rmBusy,
                            text: rmBusy ? t('panel.b.drawer.removing') : t('panel.b.confirmRemove'),
                            onclick: guard(async () => {
                              if (state.submittingKeys.has(rmKey)) return
                              if (!state.groupsOn || !state.groupDetails.has(group.id)) { evictGroup(group.id, t('panel.b.group.unavailable')); return }
                              state.submittingKeys.add(rmKey)
                              renderContextDrawer()
                              try {
                                await api(`groups/${encodeURIComponent(group.id)}/members`, { method: 'POST', body: { remove: [m.id] } })
                              } catch (err) {
                                state.submittingKeys.delete(rmKey)
                                renderContextDrawer()
                                if (handleGroupError(group.id, err)) return
                                throw err
                              }
                              state.submittingKeys.delete(rmKey)
                              state.confirmingRemoveKey = null
                              recordGroupMutation(group.id)
                              toast(t('panel.b.drawer.removed', { name: m.name }))
                              try {
                                await refreshGroupDetail(group.id, { markRead: false })
                                await loadMessages(true)
                              } catch { /* ignore */ }
                            }),
                          }),
                          el('button', {
                            type: 'button',
                            class: 'meta-link',
                            disabled: rmBusy,
                            text: t('common.action.cancel'),
                            onclick: () => { state.confirmingRemoveKey = null; renderContextDrawer() },
                          }))
                      : el('button', {
                          type: 'button',
                          class: 'meta-link danger',
                          text: t('panel.b.remove'),
                          onclick: () => { state.confirmingRemoveKey = rmKey; renderContextDrawer() },
                        }))
                  : document.createTextNode(clientsSummary)) : null)
          }),
          detail?.membersMore ? el('button', {
            type: 'button',
            id: 'btn-load-more-members',
            class: 'drawer-more-btn',
            disabled: Boolean(detail.loadingMembers),
            text: detail.loadingMembers
              ? t('panel.b.drawer.loadingMembers')
              : t('panel.b.drawer.moreMembers', { shown: members.length, total: group.memberCount || '…' }),
            onclick: () => guard(() => loadMoreGroupMembers(group.id, { all: false }))(),
          }) : null),

        renderGroupMachines(group),

        transferSection ? transferSection : canLeave || canDissolve || canTransfer ? el('div', { class: 'drawer-section' },
          leaveConfirming
            ? el('div', { class: 'drawer-confirm-bar' },
                el('span', { text: leavePromptText }),
                el('span', { class: 'drawer-confirm-btns' },
                  el('button', {
                    type: 'button',
                    class: 'meta-link',
                    disabled: leaveBusy,
                    text: t('common.action.cancel'),
                    onclick: () => { state.confirmingLeaveGroupId = null; renderContextDrawer() },
                  }),
                  el('button', {
                    type: 'button',
                    class: 'meta-link danger',
                    disabled: leaveBusy,
                    text: leaveBusy ? t('panel.b.drawer.leaving') : t('panel.b.drawer.confirmLeave'),
                    onclick: () => executeLeaveGroup(group),
                  })))
            : dissolveConfirming
            ? el('div', { class: 'drawer-confirm-bar' },
                el('span', { text: t('panel.b.drawer.dissolveWarn') }),
                el('span', { class: 'drawer-confirm-btns' },
                  el('button', {
                    type: 'button',
                    class: 'meta-link',
                    disabled: dissolveBusy,
                    text: t('common.action.cancel'),
                    onclick: () => { state.confirmingLeaveGroupId = null; renderContextDrawer() },
                  }),
                  el('button', {
                    type: 'button',
                    class: 'meta-link danger',
                    disabled: dissolveBusy,
                    text: dissolveBusy ? t('panel.b.drawer.dissolving') : t('panel.b.drawer.confirmDissolve'),
                    onclick: () => executeDissolveGroup(group, group.name, dissolveKey),
                  })))
            : el('div', { class: 'drawer-danger-row' },
                canTransfer ? el('button', {
                  type: 'button',
                  class: 'ghost',
                  text: t('panel.b.drawer.transfer'),
                  onclick: () => setTransferSlot(transferStep.key),
                }) : null,
                canLeave ? el('button', {
                  type: 'button',
                  class: 'ghost danger',
                  text: t('panel.b.drawer.leave'),
                  onclick: () => { state.confirmingLeaveGroupId = group.id; renderContextDrawer() },
                }) : null,
                canDissolve ? el('button', {
                  type: 'button',
                  class: 'ghost danger',
                  text: t('panel.b.drawer.dissolve'),
                  onclick: () => { state.confirmingLeaveGroupId = dissolveKey; renderContextDrawer() },
                }) : null)) : null,
      ].filter(Boolean))
      if (hadInlineFocus) {
        const reIn = drawer.querySelector('.drawer-inline-input')
        if (reIn) {
          reIn.focus()
          try { reIn.setSelectionRange(reIn.value.length, reIn.value.length) } catch { /* ignore */ }
        }
      }
      return
    }

    if (state.current.startsWith('person:')) {
      const pid = state.current.slice(7)
      const contact = contactFor(pid)
      const rows = allDmMessages().filter(m => dmConvId(m) === pid)
      const openRows = rows.filter(m => !m.pat && ((isIncoming(m) && !m.outcome && m.state !== 'cancelled') || (!isIncoming(m) && (m.kind === 'task' || Boolean(m.task)) && !isDmTaskSettled(m))))
      const attaches = rows.flatMap(m => [...(m.attachments || []), ...(m.outcomeAttachments || [])].map(a => ({ ...a, msgId: m.id })))

      drawer.replaceChildren(
        el('div', { class: 'drawer-section' },
          el('div', { class: 'drawer-head' }, el('span', { text: t('panel.b.drawer.contact') })),
          el('div', { class: 'drawer-note' },
            el('strong', { text: `${contact.realName}${contact.agentTag ? ` · ${contact.agentTag}` : ''}` }),
            el('div', { text: contact.bio || t('panel.b.drawer.contactBio') }))),
        el('div', { class: 'drawer-section' },
          el('div', { class: 'drawer-head' }, el('span', { text: t('panel.b.drawer.openItems', { count: openRows.length }) })),
          ...(openRows.length ? openRows.map(m => el('button', {
            type: 'button',
            class: 'drawer-item',
            onclick: () => flashTimelineNode(`msg:${m.id}`),
          }, el('strong', { text: plainSnippet(m.body, 42) }), el('span', { text: m.mine ? t('panel.b.drawer.sentTask') : t('panel.b.drawer.awaitingMe') }))) : [el('div', { class: 'drawer-note', text: t('panel.b.drawer.allClosed') })])),
        el('div', { class: 'drawer-section' },
          el('div', { class: 'drawer-head' }, el('span', { text: t('panel.b.drawer.sharedDocs', { count: attaches.length }) })),
          el('div', { class: 'attach-wrap' }, ...attaches.slice(0, 8).map(a => renderFileChip(a.msgId, a)))))
    }
  }
