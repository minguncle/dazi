
  document.addEventListener('click', e => {
    if (!e.target.isConnected) return
    const menuEl = $('msg-context-menu')
    if (menuEl && !menuEl.hidden && !menuEl.contains(e.target)) closeContextMenu()
    if (!$('profile-menu').hidden && !e.target.closest('.profile-menu-wrap')) $('profile-menu').hidden = true
    if ((state.composerPicker || state.composerMentionOpen) && !e.target.closest('#composer-pop-host') && !e.target.closest('.dock-circle-btn')) {
      state.composerPicker = false; state.composerMentionOpen = false; state.mentionIndex = 0
      $('composer-pop-host')?.replaceChildren()
      const convIn = $('conversation-input')
      if (convIn) {
        convIn.setAttribute('aria-expanded', 'false')
        convIn.removeAttribute('aria-activedescendant')
      }
    }
    if (state.drawerAvatarMenuGroupId && !e.target.closest('.drawer-avatar-wrap')) {
      state.drawerAvatarMenuGroupId = null
      renderContextDrawer()
    }
    if (state.reportAttachOpenKey && !e.target.closest('.inline-reply-pop') && !e.target.closest('.inline-plus-btn')) {
      state.reportAttachOpenKey = null
      renderDetail()
    }
    let closedPop = false
    if (state.openReceiptKey && !e.target.closest('.receipt-sheet') && !e.target.closest('.meta-pill.receipt')) {
      state.openReceiptKey = null; closedPop = true
    }
    if (state.openReactionKey && !e.target.closest('.react-pill-wrap')) {
      state.openReactionKey = null; closedPop = true
    }
    if (state.openEmojiPickerKey && !e.target.closest('.emoji-tool-wrap')) {
      state.openEmojiPickerKey = null; closedPop = true
    }
    if (state.openAckEmojiKey && !e.target.closest('.ack-split-wrap')) {
      state.openAckEmojiKey = null; closedPop = true
    }
    if (closedPop) renderDetail()
    if (state.kbLockTipOpen && !e.target.closest('.kb-lock-wrap')) {
      state.kbLockTipOpen = false
      renderKbReader()
    }
  })
  window.addEventListener('beforeunload', e => {
    if (isKbDirty()) {
      e.preventDefault()
      e.returnValue = ''
    }
  })
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return
    const openSendSlot = document.querySelector('.composer-send-slot.menu-open')
    if (openSendSlot) {
      const hadFocus = openSendSlot.contains(document.activeElement)
      openSendSlot.classList.remove('menu-open')
      if (hadFocus) $('conversation-input')?.focus()
      return
    }
    if (state.drawerAvatarMenuGroupId) { state.drawerAvatarMenuGroupId = null; renderContextDrawer(); return }
    if (state.openAckEmojiKey) { state.openAckEmojiKey = null; renderDetail(); return }
    if (state.openEmojiPickerKey) { state.openEmojiPickerKey = null; renderDetail(); return }
    if (state.openReactionKey) { state.openReactionKey = null; renderDetail(); return }
    if (state.openReceiptKey) { state.openReceiptKey = null; renderDetail(); return }
    if (agentMenu) { closeAgentMenu({ focus: true }); return }
    if (state.reportAttachOpenKey) { state.reportAttachOpenKey = null; renderDetail(); return }
    if (state.replyingKey) { state.replyingKey = null; renderDetail() }
  })

  start()
