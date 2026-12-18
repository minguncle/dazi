
  // ---- Wire Static Icons & Events ----
  $('sidebar-search-toggle').replaceChildren(icon('search', 15))
  $('new-message').replaceChildren(icon('plus', 16))
  $('collapse-sidebar').replaceChildren(icon('sidebar', 15))
  $('expand-sidebar').replaceChildren(icon('sidebar', 15))
  $('side-search-ico').replaceChildren(icon('search', 14))
  $('side-conflict-ico').replaceChildren(icon('conflict', 15))
  $('dir-search-ico').replaceChildren(icon('search', 14))
  $('settings-trigger').replaceChildren(icon('settings', 16))
  $('settings-trigger').addEventListener('click', () => { $('profile-menu').hidden = true; if ($('settings').classList.contains('on')) return closeSettings(); state.settingsTab = 'preferences'; show('settings') })
  $('settings-back').replaceChildren(icon('back', 18))
  $('chat-back').replaceChildren(icon('back', 18))
  $('dir-back').replaceChildren(icon('back', 18))
  $('files-back').replaceChildren(icon('back', 18))
  $('kb-search-ico').replaceChildren(icon('search', 14))
  $('kb-search-clear').replaceChildren(icon('x', 13))
  for (const id of ['viewer-close', 'new-message-close', 'agent-dialog-close', 'kb-confirm-close']) $(id).replaceChildren(icon('x', 17))
  $('lightbox-close').replaceChildren(icon('x', 17))
  $('lightbox-prev').replaceChildren(icon('chevLeft', 20))
  $('lightbox-next').replaceChildren(icon('chevRight', 20))
  // The words on two of the picture viewer's buttons, drawn again in the other language.
  const wireLightboxWords = () => {
    $('lightbox-download').replaceChildren(icon('down', 14), el('span', { text: t('panel.c.wire.downloadImage') }))
    $('lightbox-newtab').replaceChildren(icon('external', 14), el('span', { text: t('panel.c.wire.openInTab') }))
  }
  wireLightboxWords()
  I18N.onChange(wireLightboxWords)
  syncLightboxZoomUi()

  $('lightbox-close').addEventListener('click', () => closeImageLightbox())
  $('lightbox-prev').addEventListener('click', e => { e.stopPropagation(); stepLightbox(-1) })
  $('lightbox-next').addEventListener('click', e => { e.stopPropagation(); stepLightbox(1) })
  $('lightbox-zoom').addEventListener('click', e => {
    e.stopPropagation()
    state.lightbox.actualSize = !state.lightbox.actualSize
    syncLightboxZoomUi()
  })
  $('lightbox-img').addEventListener('click', e => {
    e.stopPropagation()
    if (!state.lightbox.actualSize) {
      state.lightbox.actualSize = true
      syncLightboxZoomUi()
    }
  })
  $('lightbox-img').addEventListener('dblclick', e => {
    e.stopPropagation()
    state.lightbox.actualSize = !state.lightbox.actualSize
    syncLightboxZoomUi()
  })
  $('lightbox-download').addEventListener('click', withDownloadBusy(guard(async e => {
    e.stopPropagation()
    const cur = state.lightbox.items[state.lightbox.index]
    if (!cur) return
    if (cur.localBlob || cur.localUrl) {
      const url = cur.localUrl
      const link = el('a', { href: url, download: cur.fileName || t('panel.c.wire.imageName') })
      document.body.append(link); link.click(); link.remove()
      noteDownloaded(cur.fileName || t('panel.c.wire.imageName'))
      return
    }
    const cached = state.imageBlobCache.get(cur.fileId)
    if (cached?.blob) {
      const dlUrl = URL.createObjectURL(cached.blob)
      const link = el('a', { href: dlUrl, download: cur.fileName || t('panel.c.wire.imageName') })
      document.body.append(link); link.click(); link.remove()
      setTimeout(() => URL.revokeObjectURL(dlUrl), 5000)
      noteDownloaded(cur.fileName || t('panel.c.wire.imageName'))
      return
    }
    if (cur.fileSize > STREAM_DOWNLOAD_FROM) return downloadLargeFile(cur.messageId, cur.fileId, cur.fileName || t('panel.c.wire.imageName'))
    const path = cur.isGroup
      ? `groups/${encodeURIComponent(cur.groupId)}/files/${encodeURIComponent(cur.fileId)}`
      : `messages/${encodeURIComponent(cur.messageId)}/files/${encodeURIComponent(cur.fileId)}`
    await saveBlob(await api(path, { raw: true }), cur.fileName || t('panel.c.wire.imageName'))
  })))
  $('lightbox-newtab').addEventListener('click', e => {
    e.stopPropagation()
    const cur = state.lightbox.items[state.lightbox.index]
    if (!cur) return
    if (!cur.isGroup && !cur.localOnly && cur.messageId && cur.fileId) {
      return openOriginal(cur.messageId, cur.fileId, { name: cur.fileName, size: cur.fileSize })
    }
    const blobUrl = cur.localUrl || state.imageBlobCache.get(cur.fileId)?.url || ''
    if (blobUrl) {
      const tab = window.open(blobUrl, '_blank')
      if (tab) tab.opener = null
    }
  })
  {
    const lbStage = $('lightbox-stage')
    let lbPan = null
    let lbMoved = false
    lbStage.addEventListener('pointerdown', e => {
      lbMoved = false
      if (!state.lightbox.actualSize || e.button !== 0) return
      lbPan = { id: e.pointerId, x: e.clientX, y: e.clientY, sl: lbStage.scrollLeft, st: lbStage.scrollTop }
    })
    lbStage.addEventListener('pointermove', e => {
      if (!lbPan || e.pointerId !== lbPan.id) return
      const dx = e.clientX - lbPan.x, dy = e.clientY - lbPan.y
      if (!lbMoved && Math.hypot(dx, dy) > 4) {
        lbMoved = true
        lbStage.classList.add('is-panning')
        try { lbStage.setPointerCapture(e.pointerId) } catch { /* ignore */ }
      }
      if (lbMoved) {
        lbStage.scrollLeft = lbPan.sl - dx
        lbStage.scrollTop = lbPan.st - dy
      }
    })
    const endPan = () => {
      lbPan = null
      lbStage.classList.remove('is-panning')
    }
    lbStage.addEventListener('pointerup', endPan)
    lbStage.addEventListener('pointercancel', endPan)
    lbStage.addEventListener('click', e => {
      if (lbMoved) { lbMoved = false; return }
      if (e.target === lbStage || e.target === $('lightbox-canvas')) closeImageLightbox()
    })
  }
  $('image-lightbox').addEventListener('cancel', e => {
    e.preventDefault()
    closeImageLightbox()
  })

  const sideResizer = $('side-resizer')
  const sideWidthKey = 'dazi.sidebar.width'
  function applySideWidth(width, persist = false) {
    const value = Math.max(220, Math.min(420, Math.round(width)))
    document.documentElement.style.setProperty('--side-width', value + 'px')
    sideResizer.setAttribute('aria-valuenow', String(value))
    if (persist) { try { localStorage.setItem(sideWidthKey, String(value)) } catch {} }
  }
  try {
    const saved = Number(localStorage.getItem(sideWidthKey))
    if (saved >= 220 && saved <= 420) applySideWidth(saved)
  } catch {}
  let resizeStart = null
  sideResizer.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary) return
    resizeStart = { id: event.pointerId, x: event.clientX, width: Number(sideResizer.getAttribute('aria-valuenow')) }
    sideResizer.setPointerCapture(event.pointerId)
  })
  sideResizer.addEventListener('pointermove', event => {
    if (resizeStart?.id === event.pointerId) applySideWidth(resizeStart.width + event.clientX - resizeStart.x)
  })
  sideResizer.addEventListener('lostpointercapture', event => {
    if (resizeStart?.id !== event.pointerId) return
    resizeStart = null
    applySideWidth(Number(sideResizer.getAttribute('aria-valuenow')), true)
  })
  sideResizer.addEventListener('dblclick', () => applySideWidth(256, true))
  sideResizer.addEventListener('keydown', event => {
    const width = Number(sideResizer.getAttribute('aria-valuenow'))
    const next = { ArrowLeft: width - 8, ArrowRight: width + 8, Home: 220, End: 420, Enter: 256 }[event.key]
    if (next === undefined) return
    event.preventDefault()
    applySideWidth(next, true)
  })
  $('collapse-sidebar').addEventListener('click', () => document.documentElement.classList.add('sidebar-collapsed'))
  $('expand-sidebar').addEventListener('click', () => document.documentElement.classList.remove('sidebar-collapsed'))
  $('theme-cycle').addEventListener('click', () => { $('profile-menu').hidden = true; toggleTheme() })

  for (const btn of document.querySelectorAll('.side-filter-btn')) {
    btn.addEventListener('click', () => { state.sideFilter = btn.dataset.filter; renderList() })
  }
  $('side-conflict-btn').addEventListener('click', () => openConflictsView())
  $('sidebar-search-toggle').addEventListener('click', () => {
    const wrap = $('side-search-wrap')
    wrap.hidden = !wrap.hidden
    if (!wrap.hidden) $('conversation-search').focus()
    else { $('conversation-search').value = ''; renderList() }
  })
  const quickDialog = $('global-search-dialog'), quickInput = $('global-query'), quickResults = $('global-results')
  let quickGeneration = 0, quickTimer
