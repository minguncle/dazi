
  // ---- Bespoke Mission Card & Thin Progress Bar (Single vs Multi-Person Task Progress) ----
  function renderMissionCard(assignees, { receipts = false, groupId = '', taskMsg = null, taskObj = null, defaultExpanded = false, canManage = false, eligibleMembers = [], reportMsgByUser = null } = {}) {
    const taskMeta = taskMsg?.task || taskObj || null
    const people = assignees?.length ? assignees : (taskMeta?.people || [])
    if (!people.length && !taskMeta) return null

    const cancelledCount = taskMeta?.cancelled ?? people.filter(a => a.state === 'cancelled').length
    const rawTotal = taskMeta?.total ?? people.length
    const activeTotal = Math.max(0, rawTotal - cancelledCount)
    const doneCount = (taskMeta?.done ?? people.filter(a => a.state === 'done').length) + (taskMeta?.replied ?? people.filter(a => a.state === 'replied').length)
    const workingCount = taskMeta?.working ?? people.filter(a => a.state === 'working').length
    const declinedCount = taskMeta?.declined ?? people.filter(a => a.state === 'declined').length

    const statusText = s => t(s === 'done' ? 'panel.a.mission.state.done'
      : s === 'replied' ? 'panel.a.mission.state.replied'
      : s === 'working' ? 'panel.a.mission.state.working'
      : s === 'declined' ? 'panel.a.mission.state.declined'
      : s === 'cancelled' ? (groupId ? 'panel.a.mission.state.cancelled' : 'panel.a.mission.state.settled')
      : receipts ? (s === 'unread' ? 'panel.a.mission.state.unread' : 'panel.a.mission.state.read')
      : (s === 'read' ? 'panel.a.mission.state.read' : 'panel.a.mission.state.unread'))

    const isSingle = rawTotal <= 1 && people.length <= 1
    const singleState = people[0]?.state || (doneCount > 0 ? 'done' : declinedCount > 0 ? 'declined' : workingCount > 0 ? 'working' : cancelledCount > 0 ? 'cancelled' : 'unread')
    const singleTone = (singleState === 'done' || singleState === 'replied') ? ' done'
      : singleState === 'declined' ? ' declined'
      : singleState === 'cancelled' ? ' cancelled' : ''

    let summaryLabel = ''
    let progressNode = null
    if (isSingle) {
      summaryLabel = statusText(singleState)
    } else if (activeTotal === 0 && cancelledCount > 0) {
      summaryLabel = t(groupId ? 'panel.a.mission.allCancelled' : 'panel.a.mission.state.settled')
    } else {
      const segs = [t('panel.a.mission.progress', { done: doneCount, total: activeTotal })]
      if (workingCount > 0) segs.push(t('panel.a.mission.working', { count: workingCount }))
      if (declinedCount > 0) segs.push(t('panel.a.mission.declinedCount', { count: declinedCount }))
      summaryLabel = segs.join(' · ')

      const denom = Math.max(1, activeTotal)
      const doneW = Math.min(100, (doneCount / denom) * 100)
      const workW = Math.min(100 - doneW, (workingCount / denom) * 100)
      const declW = Math.min(100 - doneW - workW, (declinedCount / denom) * 100)
      const barSvg = svgNode('svg', { viewBox: '0 0 100 4', preserveAspectRatio: 'none', 'aria-hidden': 'true' })
      barSvg.append(svgNode('rect', { x: 0, y: 0, width: 100, height: 4, class: 'prog-bg' }))
      if (doneW > 0) barSvg.append(svgNode('rect', { x: 0, y: 0, width: doneW.toFixed(2), height: 4, class: 'prog-done' }))
      if (workW > 0) barSvg.append(svgNode('rect', { x: doneW.toFixed(2), y: 0, width: workW.toFixed(2), height: 4, class: 'prog-working' }))
      if (declW > 0) barSvg.append(svgNode('rect', { x: (doneW + workW).toFixed(2), y: 0, width: declW.toFixed(2), height: 4, class: 'prog-declined' }))
      progressNode = el('span', { class: 'mission-progress', 'aria-hidden': 'true' }, barSvg)
    }

    const detail = groupId ? state.groupDetails.get(groupId) : null
    const effectiveManage = Boolean(canManage && !taskMsg?.recalled && (!groupId || canWriteGroup(detail?.group)))
    const addKey = taskMsg ? `${groupId}:${taskMsg.id}` : ''
    const expandKey = taskMsg ? `gtask:${groupId}:${taskMsg.id}` : `task:${taskObj?.id || 'dm'}`
    const isAdding = Boolean(effectiveManage && addKey && state.addingAssigneeKey === addKey)
    const isExpanded = defaultExpanded || isAdding || state.expandedTasks.has(expandKey)
    const myId = state.me?.id
    const activeIds = new Set(people.filter(a => a.state !== 'cancelled').map(a => a.id))
    const addable = effectiveManage
      ? eligibleMembers.filter(m => m.id && m.id !== myId && m.role !== 'viewer' && !activeIds.has(m.id))
      : []
    const hasMoreMembers = Boolean(effectiveManage && detail?.membersMore)
    const assignLockKey = `assign:${groupId}:${taskMsg?.id || ''}`
    const assignBusy = state.submittingKeys.has(assignLockKey)

    const filterText = (state.addAssigneeFilter || '').trim().toLowerCase()
    const visibleAddable = filterText
      ? addable.filter(m => m.name.toLowerCase().includes(filterText))
      : addable

    let filterInput = null
    if (isAdding && (addable.length > 10 || state.addAssigneeFilter)) {
      filterInput = el('input', {
        type: 'search',
        class: 'sidebar-search mention-filter',
        placeholder: t('panel.a.mission.filter'),
        value: state.addAssigneeFilter || '',
      })
      filterInput.addEventListener('input', () => {
        state.addAssigneeFilter = filterInput.value
        renderDetail()
        requestAnimationFrame(() => {
          const elIn = document.querySelector('.add-assignee-box input.mention-filter')
          if (elIn) { elIn.focus(); elIn.setSelectionRange(elIn.value.length, elIn.value.length) }
        })
      })
    }

    const isUrgentTask = Boolean(taskMsg?.urgent || taskObj?.urgent)
    const urgentNode = isUrgentTask ? el('span', { class: 'meta-pill urgent', text: t('panel.a.urgent') }) : null

    return el('div', { class: 'mission-card' },
      el('div', { class: 'mission-top' },
        urgentNode,
        people.length ? el('button', {
          type: 'button',
          class: 'mission-summary-btn',
          'aria-expanded': String(isExpanded),
          onclick: () => {
            if (state.expandedTasks.has(expandKey)) state.expandedTasks.delete(expandKey)
            else state.expandedTasks.add(expandKey)
            renderDetail()
          },
        },
          progressNode,
          el('span', { class: `mission-label${isSingle ? singleTone : (activeTotal > 0 && doneCount === activeTotal ? ' done' : '')}`, text: summaryLabel }),
          el('span', { class: 'mission-chevron', text: isExpanded ? '▾' : '▸' }))
          : el('span', { class: 'mission-summary-btn' }, progressNode, el('span', { class: 'mission-label', text: summaryLabel })),
        effectiveManage && (addable.length > 0 || hasMoreMembers || isAdding) ? el('div', { class: 'mission-top-right' },
          el('button', {
            type: 'button',
            class: 'meta-link',
            text: t(isAdding ? 'panel.a.mission.addClose' : 'panel.a.mission.add'),
            onclick: () => {
              const nextOpen = !isAdding
              state.addingAssigneeKey = nextOpen ? addKey : null
              if (nextOpen) state.expandedTasks.add(expandKey)
              state.addAssigneeIds = new Set()
              state.addAssigneeFilter = ''
              renderDetail()
              if (nextOpen && detail?.membersMore) {
                guard(() => ensureAllGroupMembers(groupId))()
              }
            },
          })) : null),

      isAdding ? el('div', { class: 'add-assignee-box' },
        el('div', { class: 'field-label', text: t(detail?.loadingMembers ? 'panel.a.mission.loadingMembers' : 'panel.a.mission.pick') }),
        filterInput,
        visibleAddable.length ? el('div', { class: 'add-assignee-pills' },
          ...visibleAddable.map(mem => {
            const on = state.addAssigneeIds.has(mem.id)
            return el('button', {
              type: 'button',
              class: 'add-assignee-pill',
              'aria-pressed': String(on),
              disabled: assignBusy,
              text: mem.name,
              onclick: () => {
                if (mem.id === state.me?.id) return
                if (on) state.addAssigneeIds.delete(mem.id)
                else state.addAssigneeIds.add(mem.id)
                renderDetail()
              },
            })
          })) : el('div', { class: 'chat-head-meta', text: t(detail?.loadingMembers ? 'panel.a.mission.wait' : 'panel.a.mission.noneToAdd') }),
        el('div', { class: 'drawer-edit-actions' },
          el('button', { type: 'button', class: 'inline-btn cancel', disabled: assignBusy, text: t('common.action.cancel'), onclick: () => { state.addingAssigneeKey = null; state.addAssigneeFilter = ''; renderDetail() } }),
          el('button', {
            type: 'button',
            class: 'inline-btn send',
            disabled: assignBusy || state.addAssigneeIds.size === 0,
            text: t(assignBusy ? 'panel.a.state.submitting' : 'panel.a.mission.confirmAdd'),
            onclick: guard(async () => {
              if (state.submittingKeys.has(assignLockKey)) return
              const curDetail = state.groupDetails.get(groupId)
              const curGroup = curDetail?.group
              const curMsg = findGroupMessage(curDetail, taskMsg.id) || taskMsg
              if (!state.groupsOn || !curDetail) { evictGroup(groupId, t('panel.a.group.unavailable')); return }
              if (!canWriteGroup(curGroup) || curMsg.recalled) {
                state.addingAssigneeKey = null; renderDetail()
                return toast(t('panel.a.mission.cantAdd'), 'warn')
              }
              const viewerIds = new Set((curDetail.members || []).filter(m => m.role === 'viewer').map(m => m.id))
              const curActive = new Set((curMsg.task?.people || []).filter(p => p.state !== 'cancelled').map(p => p.id))
              const add = [...state.addAssigneeIds].filter(id => id && id !== state.me?.id && !viewerIds.has(id) && !curActive.has(id))
              if (!add.length) return toast(t('panel.a.mission.pickValid'), 'warn')
              if (curActive.size + add.length > 49) return toast(t('panel.a.mission.max', { max: fmt.number(49) }), 'warn')

              state.submittingKeys.add(assignLockKey)
              renderDetail()
              let res
              try {
                res = await api(`groups/${encodeURIComponent(groupId)}/messages/${encodeURIComponent(taskMsg.id)}/assignees`, { method: 'POST', body: { add } })
              } catch (err) {
                state.submittingKeys.delete(assignLockKey)
                renderDetail()
                if (handleGroupError(groupId, err, { messageScoped: true })) return
                throw err
              }
              state.submittingKeys.delete(assignLockKey)
              state.addingAssigneeKey = null
              state.addAssigneeIds = new Set()
              state.addAssigneeFilter = ''
              if (res?.message) recordGroupMutation(groupId, res.message)
              renderList(); renderDetail()
              toast(t('panel.a.mission.added'))
              try {
                await refreshGroupDetail(groupId, { markRead: false })
                await loadMessages(true)
              } catch (refreshErr) {
                if (refreshErr instanceof Expired) return gate(t('panel.a.session.expired'))
                toast(t('panel.a.mission.addedSyncLater'), 'warn')
              }
            }),
          }))) : null,

      isExpanded && people.length ? el('div', { class: 'mission-rows' },
        ...people.map(a => {
          const c = groupId ? groupMemberInfo(groupId, a.id, a.name) : (a.id === state.me?.id ? { avatar: state.myAgent?.avatar || 'lead', shown: state.me?.name || a.name } : contactFor(a.id || `name:${a.name}`))
          const cls = (a.state === 'done' || a.state === 'replied') ? 'done'
            : a.state === 'working' ? 'working'
            : a.state === 'declined' ? 'declined'
            : a.state === 'cancelled' ? 'cancelled' : ''
          const cancelLockKey = `cancel-assign:${groupId}:${taskMsg?.id || ''}:${a.id || ''}`
          const cancelBusy = state.submittingKeys.has(cancelLockKey)
          const canCancelOne = Boolean(effectiveManage && a.id && a.id !== state.me?.id && ACTIVE_TASK_STATES.has(a.state))
          const attachMsgId = (reportMsgByUser?.get(a.id)) || taskMsg?.id || ''

          return el('div', { class: 'mission-person-wrap' },
            el('div', { class: 'mission-person' },
              avatar(c.avatar, 20),
              el('span', { class: 'mission-who', text: a.name || c.shown, title: c.agentTag ? `${a.name} · ${c.agentTag}` : a.name }),
              el('span', { class: 'mission-note', title: a.note ? plainSnippet(a.note, 1000) : '' }, ...(a.note ? renderRichBodyNodes(a.note) : [])),
              el('span', { class: 'mission-state-wrap' },
                el('span', { class: `mission-state ${cls}`, text: statusText(a.state) }),
                canCancelOne ? el('button', {
                  type: 'button',
                  class: 'meta-link danger',
                  disabled: cancelBusy,
                  text: t(cancelBusy ? 'panel.a.mission.cancelling' : 'common.action.cancel'),
                  title: t('panel.a.mission.cancelTitle', { name: a.name }),
                  onclick: guard(async () => {
                    if (state.submittingKeys.has(cancelLockKey)) return
                    const curDetail = state.groupDetails.get(groupId)
                    const curGroup = curDetail?.group
                    const curMsg = findGroupMessage(curDetail, taskMsg.id) || taskMsg
                    const livePerson = (curMsg.task?.people || []).find(p => p.id === a.id)
                    if (!state.groupsOn || !curDetail) { evictGroup(groupId, t('panel.a.group.unavailable')); return }
                    if (!canWriteGroup(curGroup) || curMsg.recalled || !ACTIVE_TASK_STATES.has(livePerson?.state)) {
                      renderDetail()
                      return toast(t('panel.a.mission.cantCancel'), 'warn')
                    }
                    if (!confirm(t('panel.a.mission.confirmCancel', { name: a.name }))) return
                    state.submittingKeys.add(cancelLockKey)
                    renderDetail()
                    let res
                    try {
                      res = await api(`groups/${encodeURIComponent(groupId)}/messages/${encodeURIComponent(taskMsg.id)}/assignees`, { method: 'POST', body: { cancel: [a.id] } })
                    } catch (err) {
                      state.submittingKeys.delete(cancelLockKey)
                      renderDetail()
                      if (handleGroupError(groupId, err, { messageScoped: true })) return
                      throw err
                    }
                    state.submittingKeys.delete(cancelLockKey)
                    if (res?.message) recordGroupMutation(groupId, res.message)
                    renderList(); renderDetail()
                    toast(t('panel.a.mission.cancelled', { name: a.name }))
                    try {
                      await refreshGroupDetail(groupId, { markRead: false })
                      await loadMessages(true)
                    } catch (refreshErr) {
                      if (refreshErr instanceof Expired) return gate(t('panel.a.session.expired'))
                      toast(t('panel.a.mission.cancelledSyncLater'), 'warn')
                    }
                  }),
                }) : null)),
            a.attachments?.length && groupId && attachMsgId
              ? el('div', { class: 'mission-person-files' },
                  renderAttachList(attachMsgId, a.attachments, `gtask-att:${taskMsg?.id}:${a.id}`, { isGroup: true, groupId }))
              : null)
        })) : null)
  }

  // ---- Grok-Style Ghost Action Bar, Unified Reply Tray & Direct Client Picker ----
  function seedTrayFromList(list) {
    const tray = newTray()
    for (const a of (list || [])) {
      if (a.uri) {
        tray.entries.push({
          uri: a.uri,
          title: a.title || a.fileName || decodeURIComponent(String(a.uri).replace(/\/+$/, '').split('/').pop()),
          project: a.project || '',
          ...(a.fileId ? { fileId: a.fileId, fileName: a.fileName, fileSize: a.fileSize } : {}),
        })
      } else if (a.fileId) {
        const rawName = a.fileName || a.title || t('panel.a.file.attachment')
        tray.files.push({
          key: `kept-${a.fileId}`,
          name: rawName,
          displayName: formatComposerFileName(rawName, false),
          size: a.fileSize || 0,
          state: 'ready',
          fileId: a.fileId,
          isImage: IMAGE_EXT.test(rawName),
          xhr: null,
        })
      }
    }
    return tray
  }

  // How far a file has gone up, never rounded up to a whole that has not arrived yet.
  const uploadPercent = progress => fmt.percent(Math.floor(progress * 100) / 100)
  function renderTrayFileTag(f, { busy = false, onRemove } = {}) {
    const isImg = Boolean(f.isImage || f.previewUrl || IMAGE_EXT.test(f.name || ''))
    const shownName = f.displayName || formatComposerFileName(f.name || '', Boolean(f.fromPaste))
    if (isImg) {
      const src = f.previewUrl || (f.fileId ? state.imageBlobCache.get(f.fileId)?.url : '') || ''
      const stateText = f.state === 'uploading' ? (typeof f.progress === 'number' ? t('panel.a.upload.progress', { percent: uploadPercent(f.progress) }) : t('panel.a.upload.uploading')) : f.state === 'failed' ? t('panel.a.upload.failed') : ''
      const thumbNode = src
        ? el('button', {
            type: 'button',
            class: 'composer-img-thumb',
            title: t('panel.a.upload.previewTitle', { name: shownName }),
            onclick: e => {
              e.stopPropagation()
              openImageLightbox({ localUrl: src, localBlob: f.localBlob || null, fileName: shownName })
            },
          }, el('img', { src, alt: shownName }))
        : el('span', { class: 'composer-img-thumb' }, icon('image', 15))
      const retryBtn = f.state === 'failed' && typeof f.retry === 'function'
        ? el('button', { type: 'button', class: 'composer-retry-btn', disabled: busy, text: t('panel.a.upload.retry'), onclick: e => { e.stopPropagation(); f.retry() } })
        : null
      return el('span', { class: `composer-img-tag${f.state === 'uploading' ? ' is-uploading' : f.state === 'failed' ? ' is-failed' : ''}` },
        thumbNode,
        el('span', { class: 'composer-img-meta' },
          el('span', { class: 'composer-img-name', text: shownName, title: f.name || shownName }),
          stateText ? el('span', { class: 'composer-img-state', text: stateText }) : null),
        retryBtn,
        el('button', {
          type: 'button',
          class: 'composer-img-rm',
          disabled: busy,
          'aria-label': t('panel.a.upload.remove', { name: shownName }),
          onclick: onRemove,
        }, icon('x', 11)))
    }
    const retryBtn = f.state === 'failed' && typeof f.retry === 'function'
      ? el('button', { type: 'button', class: 'composer-retry-btn', disabled: busy, text: t('panel.a.upload.retry'), onclick: e => { e.stopPropagation(); f.retry() } })
      : null
    return el('span', { class: 'composer-file-tag' },
      el('span', { text: [f.name, f.state === 'uploading' ? (typeof f.progress === 'number' ? t('panel.a.upload.progress', { percent: uploadPercent(f.progress) }) : t('panel.a.upload.uploadingShort')) : f.state === 'failed' ? t('panel.a.upload.failed') : ''].filter(Boolean).join(' · ') }),
      retryBtn,
      el('button', {
        type: 'button',
        disabled: busy,
        'aria-label': t('panel.a.upload.remove', { name: f.name }),
        onclick: onRemove,
      }, icon('x', 11)))
  }

  function trayToOptimisticAttachments(tray) {
    if (!tray) return []
    return [
      ...tray.entries.map(e => ({
        uri: e.uri,
        title: e.title,
        project: e.project || '',
        ...(e.fileId ? { fileId: e.fileId, fileName: e.fileName, fileSize: e.fileSize } : {}),
      })),
      ...tray.files.filter(f => f.state === 'ready' && f.fileId).map(f => ({
        fileId: f.fileId,
        fileName: f.name,
        fileSize: f.size,
        title: (f.name || t('panel.a.file.attachment')).replace(/\.[^.]+$/, '') || t('panel.a.file.attachment'),
      })),
    ]
  }

  function cancelReplyDraft(key) {
    const tray = state.reportTrays.get(key)
    if (tray) { dropTray(tray); state.reportTrays.delete(key) }
    state.wbDrafts.delete(key)
    state.reportReqIds.delete(key)
    if (state.reportAttachOpenKey === key) state.reportAttachOpenKey = null
    if (state.replyingKey === key) state.replyingKey = null
  }

  // noFiles: the report goes to a program (an app or a webhook bot), which takes words only: no way to add a file.
  function renderInlineReplyBox({ key, draftText, placeholder, emptyLabel, activeLabel = t('common.action.send'), busy = false, shareTip = false, noFiles = false, onSubmit, onAi }) {
    let tray = state.reportTrays.get(key)
    if (!tray) { tray = newTray(); state.reportTrays.set(key, tray) }

    const wrap = el('div', { class: 'inline-reply-wrap' })
    const tagsHost = el('div', { class: 'composer-attachments' })
    const popHost = el('div', { class: 'inline-reply-pop', hidden: state.reportAttachOpenKey !== key })

    const input = el('textarea', {
      class: 'inline-reply-input',
      rows: '1',
      maxlength: '1000',
      placeholder,
      ...(busy ? { readonly: '' } : {}),
    })
    input.value = draftText || ''
    if (input.value) {
      const initLines = input.value.split('\n').reduce((s, l) => s + Math.max(1, Math.ceil((l.length || 1) / 38)), 0)
      input.rows = String(Math.min(4, Math.max(1, initLines)))
    }

    const computeLabel = () => busy ? t('panel.a.state.submitting') : ((input.value.trim() || trayCount(tray) > 0) ? activeLabel : emptyLabel)

    const plusBtn = el('button', {
      type: 'button',
      class: 'inline-plus-btn',
      'aria-pressed': String(state.reportAttachOpenKey === key),
      'aria-label': t('panel.a.attach.add'),
      title: t('panel.a.attach.addTitle'),
      disabled: busy,
      hidden: noFiles,
    }, icon('plus', 15))

    const sendBtn = el('button', {
      type: 'button',
      class: 'inline-btn send',
      disabled: busy || trayBusy(tray),
      text: computeLabel(),
    })

    const syncInline = () => {
      const count = trayCount(tray)
      tagsHost.replaceChildren(...[
        ...tray.files.map(f => renderTrayFileTag(f, {
          busy,
          onRemove: () => {
            f.xhr?.abort()
            if (f.previewUrl && !f.cachedGlobally) { try { URL.revokeObjectURL(f.previewUrl) } catch { /* ignore */ } }
            tray.files = tray.files.filter(x => x !== f)
            syncInline()
          },
        })),
        ...tray.entries.map(e => el('span', { class: 'composer-file-tag' },
          el('span', { text: e.title }),
          el('button', {
            type: 'button',
            disabled: busy,
            'aria-label': t('panel.a.upload.remove', { name: e.title }),
            onclick: () => { tray.entries = tray.entries.filter(x => x !== e); syncInline() },
          }, icon('x', 11)))),
        shareTip && count > 0 ? el('span', { class: 'share-read-tip', text: t('panel.a.attach.sharedRead') }) : null,
      ].filter(Boolean))
      sendBtn.disabled = busy || trayBusy(tray)
      sendBtn.textContent = computeLabel()
    }

    const redrawTray = () => {
      if (wrap.isConnected) syncInline()
      else renderDetail()
    }
    tray.redraw = redrawTray

    const closePop = () => {
      if (state.reportAttachOpenKey === key) state.reportAttachOpenKey = null
      plusBtn.setAttribute('aria-pressed', 'false')
      popHost.hidden = true
      popHost.replaceChildren()
    }

    const syncPop = () => {
      const open = state.reportAttachOpenKey === key && !busy
      plusBtn.setAttribute('aria-pressed', String(open))
      popHost.hidden = !open
      if (open && !popHost.firstElementChild) {
        popHost.replaceChildren(buildAttachPanel(tray, redrawTray, () => { closePop(); input.focus() }, { shareTip }))
      } else if (!open) {
        popHost.replaceChildren()
      }
    }

    plusBtn.addEventListener('click', e => {
      e.stopPropagation()
      if (busy) return
      const next = state.reportAttachOpenKey === key ? null : key
      if (next && (state.composerPicker || state.composerMentionOpen)) {
        state.composerPicker = false
        state.composerMentionOpen = false
        state.mentionIndex = 0
        $('composer-pop-host')?.replaceChildren()
      }
      state.reportAttachOpenKey = next
      syncPop()
    })

    const trySubmit = () => {
      if (busy) return
      if (trayBusy(tray)) return toast(t('panel.a.upload.stillUploading'), 'warn')
      if (trayFailed(tray)) return toast(t('panel.a.upload.removeFailed'), 'warn')
      state.wbDrafts.set(key, input.value)
      onSubmit(input.value.trim(), tray)
    }

    input.addEventListener('input', () => {
      state.wbDrafts.set(key, input.value)
      const lines = input.value.split('\n').reduce((s, l) => s + Math.max(1, Math.ceil((l.length || 1) / 38)), 0)
      input.rows = String(Math.min(4, Math.max(1, lines)))
      sendBtn.textContent = computeLabel()
    })
    input.addEventListener('keydown', e => {
      if (e.isComposing || e.keyCode === 229) return
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        if (busy || trayBusy(tray)) return
        trySubmit()
      }
      if (e.key === 'Escape' && !busy) {
        e.preventDefault()
        e.stopPropagation()
        if (state.reportAttachOpenKey === key) { closePop(); return }
        state.replyingKey = null
        renderDetail()
      }
    })
    input.addEventListener('paste', e => {
      if (busy) return
      const pasted = pastedFiles(e)
      if (pasted.length) {
        e.preventDefault()
        addLocalFiles(tray, pasted, redrawTray, { fromPaste: true })
      }
    })

    sendBtn.addEventListener('click', trySubmit)

    dropTarget(wrap, files => {
      if (busy || noFiles) return false
      if (files) addLocalFiles(tray, files, redrawTray)
      return true
    })

    const box = el('div', { class: 'inline-reply-box' },
      plusBtn,
      input,
      el('div', { class: 'inline-reply-actions' },
        sendBtn,
        agentButton({ key, slot: 'reply', cls: 'inline-btn ai', disabled: busy, run: onAi }),
        el('button', {
          type: 'button',
          class: 'inline-btn cancel',
          disabled: busy,
          text: t('common.action.cancel'),
          onclick: () => { cancelReplyDraft(key); renderDetail() },
        })))

    wrap.append(box, tagsHost, popHost)
    syncInline()
    syncPop()
    return wrap
  }

  function renderActionStrip(ctx) {
    const isReplying = state.replyingKey === ctx.key
    const busy = state.submittingKeys.has(ctx.key)

    const triggerAi = anchorId => {
      if (busy) return
      askAgent({ key: ctx.key, anchorId, handoff: agent => ctx.onHandoff(agent, state.wbDrafts.get(ctx.key) || '') })
    }

    if (isReplying) {
      return renderInlineReplyBox({
        key: ctx.key,
        draftText: state.wbDrafts.get(ctx.key) || '',
        placeholder: t('panel.a.reply.placeholder', { name: ctx.peerName }),
        emptyLabel: ctx.doneLabel,
        activeLabel: t('common.action.send'),
        busy,
        shareTip: false,
        noFiles: Boolean(ctx.noFiles),
        onSubmit: (text, tray) => ctx.onReplySubmit(text, tray),
        onAi: triggerAi,
      })
    }

    if (!ctx.needsMe) return null

    return el('div', { class: 'action-whisper' },
      el('button', {
        type: 'button',
        class: 'act-link',
        disabled: busy,
        onclick: () => {
          state.replyingKey = ctx.key
          renderDetail()
          requestAnimationFrame(() => document.querySelector(`[data-act-key="${CSS.escape(ctx.key)}"] .inline-reply-input`)?.focus())
        },
      }, icon('reply', 13), el('span', { text: t('panel.a.reply.reply') })),
      agentButton({ key: ctx.key, slot: 'strip', cls: 'act-link', withIcon: true, disabled: busy, run: triggerAi }),
      el('button', { type: 'button', class: 'act-link', disabled: busy, onclick: () => ctx.onQuickDone() }, icon('check', 13), el('span', { text: ctx.doneLabel })),
      ctx.canDecline ? el('button', { type: 'button', class: 'act-link', disabled: busy, text: t('panel.a.reply.decline'), onclick: () => ctx.onDecline() }) : null,
      ctx.onCloseTask ? el('button', { type: 'button', class: 'act-link', disabled: busy || Boolean(ctx.closeBusy), onclick: () => ctx.onCloseTask() }, icon('settle', 13), el('span', { text: t(ctx.closeBusy ? 'panel.a.reply.closing' : 'panel.a.reply.noReport') })) : null)
  }

  // Every way into group chats is shown only where the server keeps them (it says so with the list of groups).
  function syncGroupEntries() {
    const on = Boolean(state.groupsOn)
    const tasksLabel = $('filter-tasks-label')
    if (tasksLabel) tasksLabel.textContent = t(on ? 'panel.a.shell.filter.groupsTasks' : 'panel.a.shell.filter.tasks')
    $('dialog-mode-seg').hidden = !on
    $('directory-selection-group').hidden = !on
    $('new-message').title = t(on ? 'panel.a.shell.newTitleGroups' : 'panel.a.shell.newTitle')
    $('conversation-search').placeholder = t(on ? 'panel.a.shell.searchGroups' : 'panel.a.shell.searchPeople')
    if (!on && state.dialogMode === 'group') {
      state.dialogMode = 'dm'
      if (state.draft) state.draft.shared = false
      if ($('new-message-dialog')?.open) redrawDraft()
    }
  }

  // The marks on these nodes are filled again on a change of language; what depends on groups being on is said again here.
  I18N.onChange(() => syncGroupEntries())

  function disableGroupsFeature() {
    const wasOn = state.groupsOn || state.groups.length > 0 || state.groupDetails.size > 0 || state.current?.startsWith('group:') || state.dialogMode === 'group'
    state.groupsOn = false
    dropAllStickyReminds()
    state.groups = []
    state.groupDetails.clear()
    state.renderedGroupLatest.clear()
    for (const [k, d] of [...state.composerDrafts.entries()]) {
      if (k.startsWith('group:')) {
        dropTray(d.tray)
        state.composerDrafts.delete(k)
      }
    }
    for (const [k, trayItem] of [...state.reportTrays.entries()]) {
      if (k.startsWith('grp:')) {
        dropTray(trayItem)
        state.reportTrays.delete(k)
      }
    }
    if (state.current?.startsWith('group:')) {
      state.current = null
      state.detailTarget = ''
      state.composerTarget = ''
      state.replyingKey = state.reportAttachOpenKey = state.addingAssigneeKey = state.editingGroupId = state.editingGroupField = state.drawerAvatarMenuGroupId = state.addingMemberGroupId = null
      state.openReceiptKey = state.openReactionKey = state.openEmojiPickerKey = state.openAckEmojiKey = state.confirmingRemoveKey = state.confirmingLeaveGroupId = null
      closeContextMenu()
    }
    state.dialogMode = 'dm'
    if (state.draft) state.draft.shared = false
    syncGroupEntries()
    if ($('new-message-dialog')?.open) redrawDraft()
    if (wasOn) {
      renderList()
      renderDetail()
    }
  }

  function evictGroup(groupId, reason = '') {
    if (!groupId) return
    state.groupDetails.delete(groupId)
    state.renderedGroupLatest.delete(groupId)
    dropStickyRemind(groupId)
    state.groups = state.groups.filter(g => g.id !== groupId)
    const draft = state.composerDrafts.get(`group:${groupId}`)
    if (draft) {
      dropTray(draft.tray)
      state.composerDrafts.delete(`group:${groupId}`)
    }
    for (const [k, trayItem] of [...state.reportTrays.entries()]) {
      if (k.startsWith(`grp:${groupId}:`)) {
        dropTray(trayItem)
        state.reportTrays.delete(k)
      }
    }
    if (state.current === `group:${groupId}`) {
      state.current = null
      state.detailTarget = ''
      state.composerTarget = ''
      state.replyingKey = state.reportAttachOpenKey = state.addingAssigneeKey = state.editingGroupId = state.editingGroupField = state.drawerAvatarMenuGroupId = state.addingMemberGroupId = null
      state.openReceiptKey = state.openReactionKey = state.openEmojiPickerKey = state.openAckEmojiKey = state.confirmingRemoveKey = state.confirmingLeaveGroupId = null
      closeContextMenu()
    }
    renderList()
    renderDetail()
    if (reason) toast(reason, 'warn')
  }

  function handleGroupError(groupId, error, { messageScoped = false } = {}) {
    if (!error || error instanceof Expired) return false
    if (error.code === 'GROUP_UNAVAILABLE') {
      disableGroupsFeature()
      toast(error.message || t('panel.a.group.featureOff'), 'warn')
      return true
    }
    if (error.status === 404) {
      if (!messageScoped) {
        evictGroup(groupId, error.message || t('panel.a.group.gone'))
        return true
      }
      refreshGroupDetail(groupId, { markRead: false }).catch(() => {})
      toast(error.message || t('panel.a.group.messageGone'), 'warn')
      return true
    }
    return false
  }
