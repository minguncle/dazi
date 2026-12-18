
  async function submitForwardModal({ skipUnavailable = false } = {}) {
    const fm = state.forwardModal
    if (!fm || fm.submitting || fm.loading || !fm.preview) return
    if (!fm.selected) {
      toast(t('panel.a.forward.choose'), 'warn')
      return
    }
    const reqSeq = fm.reqSeq
    const selectedSnap = { ...fm.selected }
    const noteSnap = fm.note.trim()
    const skipKeys = skipUnavailable
      ? (fm.preview.attachments || []).filter(a => a.status !== 'ok' && a.key).map(a => a.key)
      : []
    fm.submitting = true
    fm.error = ''
    syncForwardTargets()
    syncForwardPreview()
    syncForwardFoot()
    try {
      const body = {
        sourceType: fm.sourceType,
        messageId: fm.messageId,
        ...(fm.groupId ? { groupId: fm.groupId } : {}),
        targetType: selectedSnap.targetType,
        ...(selectedSnap.targetType === 'user' ? { recipientId: selectedSnap.id, to: selectedSnap.name } : { targetGroupId: selectedSnap.id }),
        ...(noteSnap ? { note: noteSnap } : {}),
        skipUnavailable,
        ...(skipUnavailable ? { skipKeys } : {}),
        requestId: fm.requestId,
      }
      const res = await api('messages/forward', { method: 'POST', body })
      if (state.forwardModal?.reqSeq !== reqSeq) return res
      closeForwardModal({ animate: true, force: true })
      toast(t('panel.a.forward.sent', { name: selectedSnap.name }))
      loadMessages(true).catch(() => {})
      if (selectedSnap.targetType === 'group' && state.current === `group:${selectedSnap.id}`) {
        refreshGroupDetail(selectedSnap.id, { markRead: false }).catch(() => {})
      }
      return res
    } catch (err) {
      if (state.forwardModal?.reqSeq !== reqSeq) return
      state.forwardModal.submitting = false
      if (err?.code === 'FORWARD_ATTACHMENTS_UNAVAILABLE' && err?.details?.attachments) {
        state.forwardModal.preview = {
          ...state.forwardModal.preview,
          attachments: err.details.attachments,
          hasIssues: true,
          issueCount: (err.details.unavailable || []).length,
        }
      }
      state.forwardModal.error = err?.message || t('panel.a.forward.failed')
      syncForwardTargets()
      syncForwardPreview()
      syncForwardFoot()
    }
  }


  $('forward-modal').addEventListener('click', e => { if (e.target === $('forward-modal')) closeForwardModal() })
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || $('forward-modal').hidden || e.isComposing) return
    e.preventDefault()
    e.stopImmediatePropagation()
    closeForwardModal()
  }, true)
