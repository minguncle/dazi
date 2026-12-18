
  // ---- CSP-Compliant Message Right-Click Menu (Positioned via CSSOM insertRule on Nonced Sheet) ----
  const msgContextConfigs = new WeakMap()
  const mainStyleSheet = document.querySelector('style')?.sheet || null
  let ctxMenuRuleIdx = -1
  let ctxMenuState = null

  function setContextMenuPosition(x, y) {
    if (!mainStyleSheet) return
    if (ctxMenuRuleIdx >= 0 && ctxMenuRuleIdx < mainStyleSheet.cssRules.length) {
      mainStyleSheet.deleteRule(ctxMenuRuleIdx)
      ctxMenuRuleIdx = -1
    }
    ctxMenuRuleIdx = mainStyleSheet.insertRule(
      `#msg-context-menu{left:${Math.round(x)}px;top:${Math.round(y)}px}`,
      mainStyleSheet.cssRules.length
    )
  }

  function closeContextMenu() {
    const menuEl = $('msg-context-menu')
    ctxMenuState = null
    if (menuEl && !menuEl.hidden) {
      menuEl.hidden = true
      menuEl.replaceChildren()
    }
    if (mainStyleSheet && ctxMenuRuleIdx >= 0 && ctxMenuRuleIdx < mainStyleSheet.cssRules.length) {
      mainStyleSheet.deleteRule(ctxMenuRuleIdx)
      ctxMenuRuleIdx = -1
    }
  }

  function syncContextMenuHighlight() {
    if (!ctxMenuState) return
    ctxMenuState.emojiBtns.forEach((b, i) => {
      if (ctxMenuState.zone === 'emoji' && ctxMenuState.emojiIdx === i) { b.setAttribute('data-active', 'true'); b.scrollIntoView({ block: 'nearest' }) }
      else b.removeAttribute('data-active')
    })
    ctxMenuState.itemBtns.forEach((b, i) => {
      if (ctxMenuState.zone === 'item' && ctxMenuState.itemIdx === i) b.setAttribute('data-active', 'true')
      else b.removeAttribute('data-active')
    })
  }

  // Up or down one row in the expanded faces of the right-click menu: the nearest button, by position, in the next row
  // that way. Rows differ in length between groups, so this goes by where the buttons sit, not by counting. -1: none.
  function emojiGridStep(btns, idx, dir) {
    const cur = btns[idx]?.getBoundingClientRect()
    if (!cur) return -1
    const mid = cur.left + cur.width / 2
    let best = -1, bestRow = null, bestDx = Infinity
    btns.forEach((b, i) => {
      const r = b.getBoundingClientRect()
      const ahead = dir > 0 ? r.top > cur.top + 4 : r.top < cur.top - 4
      if (!ahead) return
      if (bestRow === null || (dir > 0 ? r.top < bestRow - 4 : r.top > bestRow + 4)) { bestRow = r.top; best = -1; bestDx = Infinity }
      if (Math.abs(r.top - bestRow) > 4) return
      const dx = Math.abs(r.left + r.width / 2 - mid)
      if (dx < bestDx) { bestDx = dx; best = i }
    })
    return best
  }

  // Where the last context menu was opened: 转给 AI chosen in it opens the agent menu at that same spot.
  let ctxMenuPoint = null
  function openContextMenu(clientX, clientY, spec) {
    const menuEl = $('msg-context-menu')
    if (!menuEl || !spec) return
    ctxMenuPoint = { x: clientX, y: clientY }
    closeAgentMenu()
    const emojis = Array.isArray(spec.emojis) ? spec.emojis : []
    const items = Array.isArray(spec.items) ? spec.items.filter(Boolean) : []
    if (!emojis.length && !items.length) return

    closeContextMenu()
    if ($('profile-menu') && !$('profile-menu').hidden) {
      $('profile-menu').hidden = true
      $('profile-trigger')?.setAttribute('aria-expanded', 'false')
    }
    if (state.composerPicker || state.composerMentionOpen) {
      state.composerPicker = false
      state.composerMentionOpen = false
      state.mentionFilter = ''
      state.mentionIndex = 0
      $('composer-pop-host')?.replaceChildren()
      const convIn = $('conversation-input')
      if (convIn) {
        convIn.setAttribute('aria-expanded', 'false')
        convIn.removeAttribute('aria-activedescendant')
      }
    }
    if (state.openEmojiPickerKey || state.openAckEmojiKey || state.openReactionKey || state.drawerAvatarMenuGroupId) {
      state.openEmojiPickerKey = null
      state.openAckEmojiKey = null
      state.openReactionKey = null
      state.drawerAvatarMenuGroupId = null
      renderDetail()
    }
    document.querySelector('.composer-send-slot.menu-open')?.classList.remove('menu-open')

    let lastPtrX = clientX, lastPtrY = clientY
    const emojiBtns = []
    const itemBtns = []
    const kids = []

    if (emojis.length) {
      const mineSet = spec.mineEmojiSet || new Set()
      const expanded = Boolean(spec.emojiExpanded)
      // The same first row as every other picker, then 更多, which redraws this menu at the same spot with every face.
      const faceKids = emojiPickerKids({
        emojis, mineEmojiSet: mineSet, expanded, cls: 'ctx-emoji-btn',
        onPick: (em, on) => { closeContextMenu(); spec.onEmoji?.(em, on) },
        onExpand: () => openContextMenu(clientX, clientY, { ...spec, emojiExpanded: true }),
        extraFor: em => ({
          role: em === null ? 'menuitem' : 'menuitemcheckbox',
          ...(em === null ? {} : { 'aria-checked': String(mineSet.has(em)) }),
          onmousemove: ev => {
            if (ev.clientX === lastPtrX && ev.clientY === lastPtrY) return
            lastPtrX = ev.clientX; lastPtrY = ev.clientY
            if (!ctxMenuState) return
            const idx = emojiBtns.indexOf(ev.currentTarget)
            if (idx < 0) return
            ctxMenuState.zone = 'emoji'; ctxMenuState.emojiIdx = idx
            syncContextMenuHighlight()
          },
        }),
      })
      const row = expanded
        ? el('div', { class: 'ctx-emoji-grid', role: 'group', 'aria-label': t('panel.a.menu.reactions') }, ...faceKids)
        : el('div', { class: 'ctx-emoji-row', role: 'group', 'aria-label': t('panel.a.menu.reactions') }, ...faceKids)
      emojiBtns.push(...row.querySelectorAll('.ctx-emoji-btn'))
      kids.push(row)
      if (items.length) kids.push(el('div', { class: 'ctx-sep', role: 'separator' }))
    }

    items.forEach((it, idx) => {
      if (it.sepBefore && idx > 0) kids.push(el('div', { class: 'ctx-sep', role: 'separator' }))
      const btn = el('button', {
        type: 'button',
        class: `ctx-item${it.danger ? ' danger' : ''}`,
        role: 'menuitem',
        onmousemove: ev => {
          if (ev.clientX === lastPtrX && ev.clientY === lastPtrY) return
          lastPtrX = ev.clientX; lastPtrY = ev.clientY
          if (!ctxMenuState) return
          ctxMenuState.zone = 'item'; ctxMenuState.itemIdx = idx
          syncContextMenuHighlight()
        },
        onclick: ev => {
          ev.stopPropagation()
          closeContextMenu()
          it.run?.()
        },
      }, (it.agent && agentIcon(it.agent)) || (it.icon ? icon(it.icon, 14) : null), el('span', { text: it.label }))
      itemBtns.push(btn)
      kids.push(btn)
    })

    menuEl.onmouseleave = () => {
      if (!ctxMenuState) return
      ctxMenuState.zone = null
      syncContextMenuHighlight()
    }
    menuEl.replaceChildren(...kids)
    ctxMenuState = { zone: null, emojiIdx: 0, itemIdx: 0, emojiBtns, itemBtns, emojiGrid: Boolean(spec.emojiExpanded && emojis.length) }
    setContextMenuPosition(clientX, clientY)
    menuEl.hidden = false

    const rect = menuEl.getBoundingClientRect()
    const pad = 8
    const vw = window.innerWidth, vh = window.innerHeight
    const clampedX = Math.max(pad, Math.min(clientX, vw - rect.width - pad))
    const clampedY = Math.max(pad, Math.min(clientY, vh - rect.height - pad))
    setContextMenuPosition(clampedX, clampedY)
  }
