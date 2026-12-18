
  document.addEventListener('contextmenu', e => {
    const menuEl = $('msg-context-menu')
    if (menuEl && menuEl.contains(e.target)) {
      e.preventDefault()
      return
    }
    closeContextMenu()
    if (e.shiftKey) return
    if (e.pointerType === 'touch' || window.matchMedia?.('(hover: none) and (pointer: coarse)').matches) return
    const sel = window.getSelection?.()
    if (sel && !sel.isCollapsed && String(sel.toString()).length > 0) return
    if (!e.target || typeof e.target.closest !== 'function') return
    if (e.target.closest('a, input, textarea, select, [contenteditable="true"], img, .attach-wrap, .msg-gallery, .file-chip-group, .composer-file-tag, .composer-img-tag')) return
    if (e.target.closest('.msg-pat-line, .msg-recalled')) return
    const msgNode = e.target.closest('.msg-item')
    if (!msgNode) return
    const buildSpec = msgContextConfigs.get(msgNode)
    const spec = typeof buildSpec === 'function' ? buildSpec() : buildSpec
    if (!spec) return
    const hasEmojis = Array.isArray(spec.emojis) && spec.emojis.length > 0
    const hasItems = Array.isArray(spec.items) && spec.items.some(Boolean)
    if (!hasEmojis && !hasItems) return
    e.preventDefault()
    openContextMenu(e.clientX, e.clientY, spec)
  })

  document.addEventListener('mousedown', e => {
    const menuEl = $('msg-context-menu')
    if (menuEl && !menuEl.hidden && !menuEl.contains(e.target)) closeContextMenu()
    // The agent menu goes on a click anywhere else; a click on its own button is that button's (it closes it).
    if (agentMenu && !$('agent-pick-menu').contains(e.target) && !(agentMenu.anchorId && e.target.closest?.(`[data-agent-anchor="${CSS.escape(agentMenu.anchorId)}"]`))) closeAgentMenu()
  })
  document.addEventListener('scroll', e => {
    const menuEl = $('msg-context-menu')
    if (menuEl && !menuEl.hidden && !(e.target instanceof Node && menuEl.contains(e.target))) closeContextMenu()
    if (agentMenu && !(e.target instanceof Node && $('agent-pick-menu').contains(e.target))) closeAgentMenu()
  }, true)
  window.addEventListener('blur', () => { closeContextMenu(); closeAgentMenu() })
  window.addEventListener('resize', () => { closeContextMenu(); closeAgentMenu() })
  document.addEventListener('visibilitychange', () => { if (document.hidden) { closeContextMenu(); closeAgentMenu() } })
  $('agent-pick-menu').addEventListener('keydown', e => {
    if (!agentMenu) return
    // From the first key on, the row the keys are on shows its ring.
    $('agent-pick-menu').classList.remove('by-pointer')
    const items = agentMenu.items, at = items.indexOf(document.activeElement)
    const go = i => { e.preventDefault(); items[(i + items.length) % items.length]?.focus() }
    if (e.key === 'ArrowDown') return go(at + 1)
    if (e.key === 'ArrowUp') return go(at < 0 ? items.length - 1 : at - 1)
    if (e.key === 'Home') return go(0)
    if (e.key === 'End') return go(items.length - 1)
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); return closeAgentMenu({ focus: true }) }
    if (e.key === 'Tab') { e.preventDefault(); return closeAgentMenu({ focus: true }) }
  })
  document.addEventListener('focusin', e => { if (focusMark && e.target !== focusMark.el) focusMark = null })
  document.addEventListener('mousedown', e => { if (focusMark && !focusMark.el.contains(e.target)) focusMark = null }, true)
  $('agent-pick-menu').addEventListener('focusin', e => {
    for (const b of agentMenu?.items || []) { if (b === e.target) b.setAttribute('data-active', 'true'); else b.removeAttribute('data-active') }
  })

  document.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229) return
    const lbDlg = $('image-lightbox')
    if (lbDlg?.open) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeImageLightbox(); return }
      if (e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); stepLightbox(-1); return }
      if (e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); stepLightbox(1); return }
      if (e.key === '0' || e.key === ' ') {
        e.preventDefault(); e.stopPropagation()
        state.lightbox.actualSize = !state.lightbox.actualSize
        syncLightboxZoomUi()
        return
      }
      return
    }
    if ($('files')?.classList.contains('on') && !document.querySelector('dialog[open]')) {
      if (state.kbEditing) {
        if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
          e.preventDefault(); e.stopPropagation()
          saveKbEdit()
          return
        }
        if (e.key === 'Escape') {
          e.preventDefault(); e.stopPropagation()
          cancelKbEdit()
          return
        }
        return
      }
      if (!e.target?.closest?.('.kb-classify-bar') && e.target?.tagName !== 'SELECT') {
        // The arrows walk the list only from the list or the search box: in what is being read they scroll it.
        const inKbList = document.activeElement === $('tree') || Boolean($('tree')?.contains(document.activeElement))
        const inKbSearch = document.activeElement === $('file-search')
        if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && state.kbVisibleItems.length > 0 && (inKbList || inKbSearch || document.activeElement === document.body)) {
          e.preventDefault(); e.stopPropagation()
          const step = e.key === 'ArrowDown' ? 1 : -1
          state.kbFocusIdx = Math.max(0, Math.min(state.kbVisibleItems.length - 1, state.kbFocusIdx + step))
          if (!inKbSearch) $('tree')?.focus({ preventScroll: true })
          if ($('tree')) $('tree').dataset.keys = '1'
          syncKbHighlight({ scroll: true })
          return
        }
        // Right opens a folder and then steps into it; left closes it, or goes up to the folder a row is in.
        if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && inKbList && state.mode === 'tree' && !($('file-search')?.value || '').trim()) {
          const at = state.kbVisibleItems[state.kbFocusIdx]
          if (!at) return
          e.preventDefault(); e.stopPropagation()
          $('tree').dataset.keys = '1'
          const opening = e.key === 'ArrowRight'
          if (at.kind === 'folder' && Boolean(at.open) !== opening) { toggleKbFolder(at.item.projectId, at.item.uri, opening); return }
          if (opening && at.kind === 'folder') state.kbFocusIdx = Math.min(state.kbVisibleItems.length - 1, state.kbFocusIdx + 1)
          else if (!opening && at.parent >= 0) state.kbFocusIdx = at.parent
          syncKbHighlight({ scroll: true })
          return
        }
        if (e.key === 'Enter' && state.kbVisibleItems.length > 0 && (document.activeElement === $('tree') || document.activeElement === $('file-search') || document.activeElement?.classList?.contains('kb-row'))) {
          e.preventDefault(); e.stopPropagation()
          const listEl = $('tree')
          const activeRow = listEl?.querySelector('.kb-row[data-kb-active="true"]') || listEl?.querySelectorAll('.kb-row')?.[state.kbFocusIdx]
          activeRow?.click()
          return
        }
        if (e.key === 'Escape') {
          e.preventDefault(); e.stopPropagation()
          if (state.kbClassifying) { state.kbClassifying = false; renderKbReader(); return }
          if (state.kbLockTipOpen) { state.kbLockTipOpen = false; renderKbReader(); return }
          if (document.activeElement === $('file-search') && $('file-search').value) {
            $('file-search').value = ''
            state.kbFocusIdx = 0
            renderKbExplorer()
            return
          }
          state.kbMobileDetail = false
          renderKbReader()
          $('tree')?.focus({ preventScroll: true })
          syncKbHighlight({ scroll: true })
          return
        }
      }
    }
    const menuEl = $('msg-context-menu')
    if (!menuEl || menuEl.hidden || !ctxMenuState) return
    const { emojiBtns, itemBtns } = ctxMenuState
    const hasEmojis = emojiBtns.length > 0
    const hasItems = itemBtns.length > 0
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation()
      closeContextMenu()
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault(); e.stopPropagation()
      if (ctxMenuState.zone === null) {
        if (hasEmojis) { ctxMenuState.zone = 'emoji'; ctxMenuState.emojiIdx = 0 }
        else if (hasItems) { ctxMenuState.zone = 'item'; ctxMenuState.itemIdx = 0 }
      } else if (ctxMenuState.zone === 'emoji') {
        const below = ctxMenuState.emojiGrid ? emojiGridStep(emojiBtns, ctxMenuState.emojiIdx, 1) : -1
        if (below >= 0) ctxMenuState.emojiIdx = below
        else if (hasItems) { ctxMenuState.zone = 'item'; ctxMenuState.itemIdx = 0 }
      } else if (ctxMenuState.zone === 'item') {
        if (ctxMenuState.itemIdx + 1 < itemBtns.length) ctxMenuState.itemIdx++
        else if (hasEmojis) ctxMenuState.zone = 'emoji'
        else ctxMenuState.itemIdx = 0
      }
      syncContextMenuHighlight()
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault(); e.stopPropagation()
      if (ctxMenuState.zone === null) {
        if (hasItems) { ctxMenuState.zone = 'item'; ctxMenuState.itemIdx = itemBtns.length - 1 }
        else if (hasEmojis) { ctxMenuState.zone = 'emoji'; ctxMenuState.emojiIdx = emojiBtns.length - 1 }
      } else if (ctxMenuState.zone === 'emoji') {
        const above = ctxMenuState.emojiGrid ? emojiGridStep(emojiBtns, ctxMenuState.emojiIdx, -1) : -1
        if (above >= 0) ctxMenuState.emojiIdx = above
        else if (hasItems) { ctxMenuState.zone = 'item'; ctxMenuState.itemIdx = itemBtns.length - 1 }
      } else if (ctxMenuState.zone === 'item') {
        if (ctxMenuState.itemIdx > 0) ctxMenuState.itemIdx--
        else if (hasEmojis) ctxMenuState.zone = 'emoji'
        else ctxMenuState.itemIdx = itemBtns.length - 1
      }
      syncContextMenuHighlight()
      return
    }
    if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && hasEmojis) {
      e.preventDefault(); e.stopPropagation()
      if (ctxMenuState.zone !== 'emoji') {
        ctxMenuState.zone = 'emoji'
        ctxMenuState.emojiIdx = e.key === 'ArrowLeft' ? emojiBtns.length - 1 : 0
      } else {
        const step = e.key === 'ArrowRight' ? 1 : -1
        ctxMenuState.emojiIdx = (ctxMenuState.emojiIdx + step + emojiBtns.length) % emojiBtns.length
      }
      syncContextMenuHighlight()
      return
    }
    if (e.key === 'Enter') {
      if (ctxMenuState.zone === 'emoji' && emojiBtns[ctxMenuState.emojiIdx]) {
        e.preventDefault(); e.stopPropagation()
        emojiBtns[ctxMenuState.emojiIdx].click()
      } else if (ctxMenuState.zone === 'item' && itemBtns[ctxMenuState.itemIdx]) {
        e.preventDefault(); e.stopPropagation()
        itemBtns[ctxMenuState.itemIdx].click()
      }
    }
  }, true)
