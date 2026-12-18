
  async function openForwardModal({ sourceType, messageId, groupId = '' }) {
    const veil = $('forward-modal')
    const panel = veil?.querySelector('.forward-modal-panel')
    if (!veil || !panel || !messageId) return
    clearTimeout(forwardCloseTimer)
    forwardCloseTimer = 0
    veil.classList.remove('is-closing')
    veil.inert = false
    const reqSeq = Date.now() + Math.random()
    state.forwardModal = {
      reqSeq,
      triggerEl: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      sourceType,
      messageId,
      groupId,
      tab: 'user',
      dept: '',
      found: [],
      searchTimer: 0,
      searchFailed: false,
      query: '',
      selected: null,
      note: '',
      loading: true,
      submitting: false,
      error: '',
      preview: null,
      requestId: `fwd-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`,
    }
    veil.hidden = false
    mountForwardModalShell()
    if (!state.directory) {
      loadDirectory().then(() => { if (state.forwardModal?.reqSeq === reqSeq) syncForwardTargets() }).catch(() => {})
    }
    try {
      const preview = await api('messages/forward/preview', {
        method: 'POST',
        body: { sourceType, messageId, ...(groupId ? { groupId } : {}) },
      })
      if (state.forwardModal?.reqSeq !== reqSeq) return
      state.forwardModal.loading = false
      state.forwardModal.preview = preview
      syncForwardPreview()
      syncForwardFoot()
    } catch (err) {
      if (state.forwardModal?.reqSeq !== reqSeq) return
      state.forwardModal.loading = false
      state.forwardModal.error = err?.message || t('panel.a.forward.previewFailed')
      syncForwardPreview()
      syncForwardFoot()
    }
  }
