(() => {
  'use strict'
  const invoke = (cmd, args) => {
    try {
      return Promise.resolve(window.__TAURI_INTERNALS__.invoke(cmd, args || {}))
    } catch (err) {
      return Promise.reject(err)
    }
  }
  const $ = id => document.getElementById(id)

  let snapshot = { items: [], enterStyle: 'wiggle', soundEnabled: true, theme: 'light', accent: 'blue', seq: 0 }
  let lastPlayedSeq = -1
  let activeItemId = ''
  let busy = false
  const draftById = new Map()

  function waitText(iso) {
    const ms = Date.parse(iso || '')
    if (!Number.isFinite(ms)) return t('poke.now')
    const mins = Math.max(0, Math.floor((Date.now() - ms) / 60000))
    if (mins < 1) return t('poke.now')
    if (mins < 60) return t('poke.minutes', { n: mins })
    return t('poke.hours', { n: Math.floor(mins / 60) })
  }

  function triggerAnim(style) {
    const modal = $('pokeModal')
    if (!modal) return
    modal.classList.remove('anim-wiggle', 'anim-shake')
    void modal.offsetWidth
    modal.classList.add(style === 'shake' ? 'anim-shake' : 'anim-wiggle')
  }

  function currentItem() {
    return Array.isArray(snapshot.items) && snapshot.items.length ? snapshot.items[0] : null
  }

  function setSnoozeOpen(open) {
    const pop = $('snoozePop')
    const btn = $('btnToggleSnooze')
    if (!pop || !btn) return
    pop.hidden = !open
    btn.setAttribute('aria-expanded', String(Boolean(open)))
  }

  function showError(msg) {
    const banner = $('pmBanner')
    const textEl = $('pmBannerText')
    if (!banner || !textEl) return
    if (!msg) {
      banner.hidden = true
      textEl.textContent = ''
      return
    }
    textEl.textContent = String(msg)
    banner.hidden = false
  }

  function syncSendBtn() {
    const inp = $('pmQuickInput')
    const btn = $('btnSendQuick')
    if (!inp || !btn) return
    const has = Boolean(inp.value.trim())
    btn.disabled = !has || busy
    btn.classList.toggle('pri', has)
  }

  function renderContentWithLinks(container, rawText) {
    container.textContent = ''
    const raw = String(rawText || t('poke.pending'))
    const re = /(https?:\/\/[^\s<>"'`]+)/g
    let last = 0
    let m
    while ((m = re.exec(raw)) !== null) {
      if (m.index > last) container.append(raw.slice(last, m.index))
      const url = m[1].replace(/[),.;!?，。；！？】》]+$/, '')
      const trail = m[1].slice(url.length)
      const a = document.createElement('a')
      a.href = url
      a.textContent = url
      a.addEventListener('click', e => {
        e.preventDefault()
        void invoke('poke_open_url', { url }).catch(err => {
          showError(typeof err === 'string' ? err : err?.message || t('poke.linkError'))
        })
      })
      container.append(a)
      if (trail) container.append(trail)
      last = m.index + m[0].length
    }
    if (last < raw.length) container.append(raw.slice(last))
  }

  function render(data, playEffects = false) {
    if (data && typeof data === 'object') snapshot = data
    document.documentElement.setAttribute('data-theme', snapshot.theme === 'dark' ? 'dark' : 'light')
    document.documentElement.setAttribute('data-accent', snapshot.accent || 'blue')

    const items = Array.isArray(snapshot.items) ? snapshot.items : []
    const item = items[0]
    if (!item) return

    const switchedCard = activeItemId !== item.id
    if (switchedCard && activeItemId) {
      const inp = $('pmQuickInput')
      if (inp) draftById.set(activeItemId, inp.value)
    }
    activeItemId = item.id

    const stack = $('pokeStack')
    stack.classList.toggle('has-more', items.length > 1)
    stack.classList.toggle('has-many', items.length > 2)

    $('pmAvatar').textContent = (item.senderName || t('poke.avatar')).slice(0, 1)
    $('pmSender').textContent = item.isPreview ? t('poke.preview') : t('poke.sender', { name: item.senderName || t('poke.person') })
    const badge = $('pmStackBadge')
    if (items.length > 1) {
      badge.hidden = false
      badge.textContent = `1 / ${items.length}`
    } else {
      badge.hidden = true
    }

    $('pmSource').textContent = item.isPreview
      ? t('poke.previewHint')
      : item.sourceType === 'group' && item.groupName
        ? t('poke.group', { name: item.groupName, time: waitText(item.sourceSentAt || item.createdAt) })
        : t('poke.direct', { time: waitText(item.sourceSentAt || item.createdAt) })

    const noteEl = $('pmNote')
    if (item.note) {
      noteEl.hidden = false
      noteEl.textContent = item.isPreview ? item.note : t('poke.note', { note: item.note })
    } else {
      noteEl.hidden = true
      noteEl.textContent = ''
    }
    renderContentWithLinks($('pmContent'), item.summary || t('poke.pending'))
    $('pmUrgency').textContent = item.isPreview ? t('poke.pref') : t('poke.todo')
    $('btnClose').title = item.isPreview ? t('poke.closePreview') : t('poke.minHint')
    $('btnClose').setAttribute('aria-label', item.isPreview ? t('poke.closePreview') : t('poke.min'))

    if (switchedCard) {
      setSnoozeOpen(false)
      showError('')
      const inp = $('pmQuickInput')
      if (inp) inp.value = draftById.get(item.id) || ''
    }
    syncSendBtn()

    const shouldAnimate = playEffects || (snapshot.seq && snapshot.seq !== lastPlayedSeq)
    if (shouldAnimate) {
      lastPlayedSeq = snapshot.seq
      triggerAnim(snapshot.enterStyle)
      // 保护态下点开时壳只让动、不让响：声音只听壳明确说的，不跟着序号走
    }
  }

  async function act(cmd, args) {
    if (busy) return
    busy = true
    showError('')
    syncSendBtn()
    try {
      await invoke(cmd, args)
      if (args?.id) draftById.delete(args.id)
    } catch (err) {
      showError(typeof err === 'string' ? err : err?.message || t('poke.failed'))
    } finally {
      busy = false
      syncSendBtn()
    }
  }

  function collapseCurrent() {
    const item = currentItem()
    setSnoozeOpen(false)
    if (!item) return
    // 收起弹窗绝不因 busy 阻塞，确保任何时候点 × 或按 Esc 都能立刻关窗
    void invoke('poke_collapse', { id: item.id }).catch(err => {
      showError(typeof err === 'string' ? err : err?.message || t('poke.minError'))
    })
  }

  $('btnClose').addEventListener('click', collapseCurrent)
  $('btnForceClose').addEventListener('click', collapseCurrent)

  $('btnHandAi').addEventListener('click', () => {
    const item = currentItem()
    if (!item) return
    if (item.isPreview) { collapseCurrent(); return }
    void act('poke_handoff_ai', { id: item.id })
  })

  $('btnOpenChat').addEventListener('click', () => {
    const item = currentItem()
    if (!item) return
    if (item.isPreview) { collapseCurrent(); return }
    void act('poke_open_chat', { id: item.id })
  })

  $('btnToggleSnooze').addEventListener('click', e => {
    e.stopPropagation()
    setSnoozeOpen($('snoozePop').hidden)
  })

  for (const btn of document.querySelectorAll('[data-snooze]')) {
    btn.addEventListener('click', e => {
      e.stopPropagation()
      const item = currentItem()
      setSnoozeOpen(false)
      if (!item) return
      if (item.isPreview) { collapseCurrent(); return }
      const mode = btn.getAttribute('data-snooze')
      void act('poke_snooze', { id: item.id, mode })
    })
  }

  for (const btn of document.querySelectorAll('[data-quick]')) {
    btn.addEventListener('click', () => {
      const item = currentItem()
      if (!item) return
      if (item.isPreview) { collapseCurrent(); return }
      void act('poke_quick_reply', { id: item.id, text: btn.getAttribute('data-quick') })
    })
  }

  function submitInput() {
    const item = currentItem()
    if (!item) return
    const text = $('pmQuickInput').value.trim()
    if (!text) return
    if (item.isPreview) { collapseCurrent(); return }
    void act('poke_quick_reply', { id: item.id, text })
  }
  $('btnSendQuick').addEventListener('click', submitInput)
  $('pmQuickInput').addEventListener('input', () => {
    const item = currentItem()
    if (item) draftById.set(item.id, $('pmQuickInput').value)
    syncSendBtn()
  })
  $('pmQuickInput').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submitInput() }
  })

  // 点击输入框时显式聚焦，而不靠弹窗自动抢占焦点
  $('pmQuickInput').addEventListener('mousedown', () => {
    void invoke('poke_focus_input').catch(() => {})
  })

  // 点击弹窗内空白收起「稍后」弹层；维持点卡片外不误关
  document.addEventListener('click', () => {
    if (!$('snoozePop').hidden) setSnoozeOpen(false)
  })

  // Esc：先收「稍后」弹层，再立刻收起弹窗
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || e.isComposing) return
    e.preventDefault()
    if (!$('snoozePop').hidden) {
      setSnoozeOpen(false)
      return
    }
    collapseCurrent()
  })

  window.__pokeUpdate = (next, playEffects) => render(next, Boolean(playEffects))

  void invoke('get_poke_state').then(data => render(data, true)).catch(() => {})
})()
