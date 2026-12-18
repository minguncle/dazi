
  // ---- 转给 AI: one menu for every way in, opened beside the button (or the right-click) that asked for it ----
  // Shown with the context menu's look and positioned the same way (a rule on the page's own sheet: no inline style).
  let agentMenu = null
  let agentMenuRuleIdx = -1
  function setAgentMenuPosition(x, y) {
    if (!mainStyleSheet) return
    if (agentMenuRuleIdx >= 0 && agentMenuRuleIdx < mainStyleSheet.cssRules.length) mainStyleSheet.deleteRule(agentMenuRuleIdx)
    agentMenuRuleIdx = mainStyleSheet.insertRule(`#agent-pick-menu{left:${Math.round(x)}px;top:${Math.round(y)}px}`, mainStyleSheet.cssRules.length)
  }
  // Where a menu of this size goes beside this rectangle: under its left edge, above it when there is no room under,
  // pulled in from either side of the window. Kept apart from the page so it can be checked on its own.
  function placeBeside(anchor, size, view, gap = 6, pad = 8) {
    let x = anchor.left, y = anchor.bottom + gap, flipped = false
    if (y + size.height > view.height - pad && anchor.top - gap - size.height >= pad) { y = anchor.top - gap - size.height; flipped = true }
    y = Math.max(pad, Math.min(y, view.height - size.height - pad))
    x = Math.max(pad, Math.min(x, view.width - size.width - pad))
    return { x, y, flipped }
  }
  const agentAnchor = id => id ? document.querySelector(`[data-agent-anchor="${CSS.escape(id)}"]`) : null
  // What a message says about handing it over, noted as it is drawn: whether it can be handed over now (handoffOk) and
  // to whom it already went (handedTo, from the server or this page). A menu open for a message that can no longer be
  // handed over (recalled, settled, out of sight) goes.
  const handoffNotes = new Map()
  // alive: asked of the current state (not of what is on screen, which may be waiting to be drawn again) whether the
  // message can still be handed over.
  const noteHandoff = (key, { ok = true, handedTo = '', alive = null } = {}) => handoffNotes.set(key, { ok: Boolean(ok), handedTo: handedTo || '', alive })
  function handoffAlive(key) {
    const note = handoffNotes.get(key)
    if (!note) return false
    try { return note.alive ? Boolean(note.alive()) : note.ok } catch { return false }
  }
  // A button still on screen for a message recalled or settled meanwhile: nothing is copied, marked or sent.
  function refuseStaleHandoff() {
    closeAgentMenu()
    toast(t('panel.a.agent.stale'), 'warn')
    renderDetail()
  }
  // Who this message went to: this page's last hand-over that went through, or what it was drawn with.
  function handedToOf(key) {
    const s = state.handoffs.get(key)
    if (s?.phase === 'done') return s.agent
    // Going to another one: until it gets there, it is still with the one it was with.
    if (s?.phase === 'busy') return s.prior || ''
    if (s?.phase === 'failed') return ''
    return handoffNotes.get(key)?.handedTo || ''
  }
  const messageNode = key => key ? document.querySelector(`#message-detail [data-act-key="${CSS.escape(key)}"], #group-pin-host [data-act-key="${CSS.escape(key)}"]`) : null
  const handoffStillOk = key => Boolean(messageNode(key)) && handoffNotes.get(key)?.ok !== false
  function closeAgentMenu({ focus = false } = {}) {
    const was = agentMenu
    agentMenu = null
    const menuEl = $('agent-pick-menu')
    if (menuEl && !menuEl.hidden) { menuEl.hidden = true; menuEl.replaceChildren() }
    if (menuEl) { delete menuEl.dataset.anchor; delete menuEl.dataset.flipped; delete menuEl.dataset.key }
    if (mainStyleSheet && agentMenuRuleIdx >= 0 && agentMenuRuleIdx < mainStyleSheet.cssRules.length) mainStyleSheet.deleteRule(agentMenuRuleIdx)
    agentMenuRuleIdx = -1
    if (!was) return
    const anchorEl = agentAnchor(was.anchorId)
    anchorEl?.setAttribute('aria-expanded', 'false')
    if (focus) anchorEl?.focus()
  }
  // Also after the conversation is drawn again: the menu follows its button, and goes when the button is gone.
  // 菜单开着的时候这条被别处处理掉了（别的窗口、自己的 AI）：收掉，别把刚办完的又转一遍。
  const handoffSettled = key => Boolean(key.startsWith('dm:') && state.inbox.find(x => x.id === key.slice(3))?.outcome)
  function positionAgentMenu() {
    if (!agentMenu) return
    if (agentMenu.key && (handoffSettled(agentMenu.key) !== agentMenu.settled || !handoffStillOk(agentMenu.key) || !handoffAlive(agentMenu.key))) return closeAgentMenu()
    const menuEl = $('agent-pick-menu')
    const anchorEl = agentMenu.point ? null : agentAnchor(agentMenu.anchorId)
    if (!agentMenu.point && !anchorEl) return closeAgentMenu()
    const rect = agentMenu.point ? { left: agentMenu.point.x, right: agentMenu.point.x, top: agentMenu.point.y, bottom: agentMenu.point.y } : anchorEl.getBoundingClientRect()
    const size = menuEl.getBoundingClientRect()
    const spot = placeBeside(rect, { width: size.width, height: size.height }, { width: window.innerWidth, height: window.innerHeight })
    setAgentMenuPosition(spot.x, spot.y)
    menuEl.dataset.flipped = String(spot.flipped)
    anchorEl?.setAttribute('aria-expanded', 'true')
  }
  let agentMenuByPointer = false
  function openAgentMenu({ key = '', anchorId = '', point = null, current = '', onPick }) {
    if (agentMenu && !point && agentMenu.anchorId === anchorId) return closeAgentMenu({ focus: true })
    closeAgentMenu()
    const menuEl = $('agent-pick-menu')
    if (!menuEl) return
    // The same choice as before: the assistants seen on this person's machine, or the usual three when none was.
    // Those in use come first and say so; the one picked last time leads.
    const seen = new Set((state.myAgent?.clients || []).map(c => CLIENT_KEY[c]).filter(Boolean))
    const last = preferredAgent()
    // Handing it over again: the one it is with now goes last and says so.
    const clients = [...myClients()].sort((a, b) => (Number(a === current) - Number(b === current)) || (Number(seen.has(b)) - Number(seen.has(a))) || (Number(b === last) - Number(a === last)))
    const items = clients.map(c => el('button', {
      type: 'button', class: 'ctx-item', role: 'menuitem', 'data-agent': c,
      onmousemove: ev => { if (document.activeElement !== ev.currentTarget) ev.currentTarget.focus() },
      onclick: ev => {
        ev.stopPropagation()
        // A row of a menu that has been closed in the meantime (its message went, another conversation opened) is no
        // longer a choice; nor is one whose message cannot be handed over any more.
        const live = agentMenu?.items === items && (!key || (agentMenu.key === key && handoffSettled(key) === agentMenu.settled))
        closeAgentMenu({ focus: true })
        if (!live || (key && !handoffStillOk(key))) return
        if (key && !handoffAlive(key)) return refuseStaleHandoff()
        onPick(c)
      },
    }, AGENT_ICON[c] ? el('span', { class: 'agent-badge has-icon', 'aria-hidden': 'true' }, agentIcon(c)) : el('span', { class: 'agent-badge', 'aria-hidden': 'true', text: SEAT_BADGE[c] || String(c).slice(0, 2).toUpperCase() }),
      el('span', { text: AGENTS[c] || c }),
      c === current ? el('span', { class: 'agent-current', text: t('panel.a.agent.current') }) : null))
    menuEl.replaceChildren(el('div', { class: 'agent-menu-cap', text: current ? t('panel.a.agent.capHanded', { agent: AGENT_SHORT[current] || current }) : t('panel.a.agent.cap') }), ...items)
    menuEl.dataset.anchor = point ? 'point' : anchorId
    menuEl.dataset.key = key
    menuEl.classList.toggle('by-pointer', Boolean(point) || agentMenuByPointer)
    agentMenu = { key, anchorId: point ? '' : anchorId, point, items, settled: handoffSettled(key) }
    setAgentMenuPosition(0, 0)
    menuEl.hidden = false
    positionAgentMenu()
    items[0]?.focus()
  }
  // The 转给 AI button, wherever it sits. While a hand-over is under way, or after one failed, it says so on the button
  // that was pressed (a failed one is tried again from there). Once done it stays, as 再转一次: the same assistant can
  // be asked again (the first try did not get there) or another one picked; the title row's 已转给 X says where it is.
  function agentButton({ key, slot, cls, withIcon = false, disabled = false, run }) {
    const anchorId = `${key}|${slot}`
    const s = state.handoffs.get(key), who = s ? (AGENT_SHORT[s.agent] || s.agent) : ''
    // Only the button that was pressed shows how it is going; another way into the same message stays as it was.
    const mine = s && s.anchorId === anchorId && s.phase !== 'done' ? s : null
    const busy = mine?.phase === 'busy'
    const label = busy ? t('panel.a.agent.sending', { agent: who }) : mine ? t('panel.a.agent.retry') : handedToOf(key) ? t('panel.a.agent.again') : t('panel.a.agent.hand')
    return el('button', {
      type: 'button', class: `${cls} agent-trigger${mine ? ` is-${mine.phase}` : ''}`, 'data-agent-anchor': anchorId,
      'aria-haspopup': 'menu', 'aria-controls': 'agent-pick-menu', 'aria-expanded': String(agentMenu?.anchorId === anchorId),
      // Under way it cannot be pressed, without the faded look of a button that cannot be used.
      'aria-busy': String(busy), 'aria-disabled': String(busy || disabled), disabled: disabled && !busy,
      title: mine?.phase === 'failed' ? t('panel.a.agent.failedTitle', { error: mine.error }) : '',
      onclick: ev => { ev.stopPropagation(); if (busy || state.handoffs.get(key)?.phase === 'busy') return; agentMenuByPointer = ev.detail > 0; run(anchorId) },
    }, withIcon && !busy ? icon('spark', 13) : null, el('span', { text: label }))
  }
  // 转给 Claude、Codex 默认打开它们的应用、把指令填进新对话，由人回车。0.5.63 起客户端自己会这么办（没装应用还能退回命令行），
  // 交给它。再早的客户端会截下不带参数的转交请求、在后台起命令行：地址带上参数它就不截，走面板接着打开的链接。
  // 悬浮条「交给 AI」是老客户端替人点的，它在等自己截到的那一下，等不到会自己再起一份，所以那种照旧：
  // 是不是人点的，只看正在处理的这一下是不是真的鼠标、键盘动作（菜单里按回车是由它再代点，同一下之内），所以要在点下去的当时问。
  let byPerson = false
  for (const type of ['keydown', 'click']) document.addEventListener(type, event => { if (event.isTrusted) { byPerson = true; setTimeout(() => { byPerson = false }, 0) } }, true)
  // 链接太长系统不给开（Windows 上约两千个字符）：应用里只填主指令，带补充说明的整句在剪贴板里，让人粘贴，不悄悄截掉一截。
  // 客户端自己办的也只带得下 500 字说明。
  const APP_LINK_MAX = 1900, APP_NOTE_MAX = 500
  const linkTooLong = (agent, prompt, note = '') => {
    const link = AGENT_LINKS[agent]?.(prompt) || ''
    return link.includes('prompt=') || link.includes('?q=') ? link.length > APP_LINK_MAX || String(note || '').trim().length > APP_NOTE_MAX : false
  }
  const opensApp = (agent, long) => byPerson && (agent === 'claude' || agent === 'codex') && (!window.__zhiyuanShell?.handoffOpensApp || long)
  const longNotCopied = () => Object.assign(new Error(t('panel.a.agent.copyRequired')), { say: true })
  const LONG_NOTE_TEXT = agent => t('panel.a.agent.longNote', { agent: AGENT_SHORT[agent] || agent })
  // What every 转给 AI does: without an assistant it says so; a failed one is tried again with the same assistant;
  // with one assistant there is nothing to choose; otherwise the menu opens beside the button, or at the right-click.
  function askAgent({ key, anchorId = '', point = null, handoff }) {
    if (agentNotInstalled()) return
    if (!handoffAlive(key)) return refuseStaleHandoff()
    const s = state.handoffs.get(key)
    if (s?.phase === 'busy') return
    if (s?.phase === 'failed' && !point && s.anchorId === anchorId) return runHandoff(key, s.agent, handoff, anchorId)
    // Already with one of them: it can go to that one again (the first try did not get there) or to another. The
    // server keeps one assistant per message, so the others stop bringing it up.
    const current = handedToOf(key)
    const clients = myClients()
    if (clients.length === 1 && (!state.agentPrefs?.primaryAgent || state.agentPrefs.primaryAgent === clients[0])) return runHandoff(key, clients[0], handoff, anchorId)
    openAgentMenu({ key, anchorId, point, current, onPick: agent => runHandoff(key, agent, handoff, anchorId) })
  }
  // The right-click menu's line for it: 转给 AI, or 再转一次 once it went to one; none while it is going.
  function agentMenuItem(key, run) {
    if (state.handoffs.get(key)?.phase === 'busy') return null
    return { label: t(handedToOf(key) ? 'panel.a.agent.again' : 'panel.a.agent.hand'), icon: 'spark', run }
  }
  // After a pick the conversation is drawn again and the button is a new one: the focus goes to it, or when there is
  // none (a pick from the right-click menu on a message without a button), to the message itself; never back to the top.
  // The one element the page put the focus on for a hand-over (the button that is going, or the message once it went).
  // A redraw puts the focus back on its new copy only while the focus is still there; anywhere else (the page, a reply
  // box, another button) it is left alone, and the mark is dropped.
  let focusMark = null
  function focusAfterHandoff(key, anchorId) {
    const target = (anchorId && agentAnchor(anchorId)) || messageNode(key)
    if (!target) { focusMark = null; return }
    focusMark = { key, anchorId, el: target }
    target.focus({ preventScroll: true })
  }
  const focusStillMarked = () => Boolean(focusMark && document.activeElement === focusMark.el)
  // anchorId: the button that asked; one from the right-click menu has none and is shown on the message's own button.
  async function runHandoff(key, agent, handoff, anchorId = '') {
    // Once more right before anything is copied, marked or sent: the message may have gone since the menu opened.
    if (!handoffAlive(key)) return refuseStaleHandoff()
    const shownOn = anchorId || document.querySelector(`[data-agent-anchor^="${CSS.escape(key)}|"]`)?.dataset.agentAnchor || ''
    // Who it was with before this request, as the page knows it (this page's hand-overs, or what the message came with):
    // a failed request to another one leaves it with that one.
    const prior = handedToOf(key)
    // Picked just now: the menu closed back to its button, or (from the right-click) to nothing.
    const picked = !document.activeElement || document.activeElement === document.body || document.activeElement.dataset?.agentAnchor === shownOn
    state.handoffs.set(key, { phase: 'busy', agent, prior, anchorId: shownOn })
    renderDetail()
    if (picked) focusAfterHandoff(key, shownOn)
    let failed = null
    try {
      const note = await handoff(agent)
      state.handoffs.set(key, { phase: 'done', agent, anchorId: shownOn, note: note || '' })
    } catch (error) {
      if (error instanceof Expired) return gate(t('panel.a.session.expired'))
      failed = error
      if (prior) state.handoffs.set(key, { phase: 'done', agent: prior, anchorId: shownOn, note: '' })
      else state.handoffs.set(key, { phase: 'failed', agent, anchorId: shownOn, error: error?.message || t('panel.a.agent.failed') })
    }
    const keep = focusStillMarked() && focusMark.key === key
    renderDetail()
    if (keep) focusAfterHandoff(key, shownOn)
    if (failed && prior) {
      const words = prior === agent ? (failed.message ? 'panel.a.agent.keptWithReason' : 'panel.a.agent.keptWith') : (failed.message ? 'panel.a.agent.notChangedReason' : 'panel.a.agent.notChanged')
      toast(t(words, { agent: AGENT_SHORT[prior] || prior, reason: failed.message || '' }), 'warn')
    }
    else if (failed && (failed.say || !agentAnchor(shownOn))) toast(failed.message ? t('panel.a.agent.failedWhy', { reason: failed.message }) : t('panel.a.agent.notSent'), 'warn')
  }

  const DEFAULT_EMOJIS = ['👍', '✅', '🎉', '👀', '❤️', '🙏', '💪', '😄']
  const isLightLimitError = err => Boolean(err && (err.code === 'GROUP_LIGHT_LIMIT' || err.code === 'MESSAGE_LIGHT_LIMIT' || err.status === 429))

  const guard = fn => async (...args) => {
    try { return await fn(...args) } catch (error) {
      if (error instanceof Expired) return gate(t('panel.a.session.expired'))
      toast(error.message || t('panel.a.state.failed'), isLightLimitError(error) ? 'warn' : 'bad')
    }
  }

  const avatarSrc = id => OWN_AVATAR.test(String(id ?? '')) ? `${base}/avatars/u/${id}` : `${base}/avatars/${AVATAR_IDS.has(id) ? id : AVATAR_LIST[0]}.svg?v=${AVATAR_VERSION}`
  const initials = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null
  // Apps and webhook bots met in messages, by sender id ('app:zya_…', 'bot:zyb_…'): their names and pictures. An app's
  // picture is a rounded square, so it is never taken for a colleague's.
  const senderCards = new Map()
  const rememberSender = m => {
    if (m?.fromApp?.id) senderCards.set(`app:${m.fromApp.id}`, { kind: 'app', ...m.fromApp })
    if (m?.fromBot?.id) senderCards.set(`bot:${m.fromBot.id}`, { kind: 'bot', ...m.fromBot })
    return m?.fromApp ? 'app' : m?.fromBot ? 'bot' : ''
  }
  const nonPersonId = id => typeof id === 'string' && /^(app|bot):/.test(id)
  // The server names an app's picture with its version (…/avatars/app/<id>?v=<version>); the page asks for it under its
  // own address, which differs between the short address (/api/…) and the long one (/api/ov-platform/…).
  const appAvatarSrc = card => {
    const src = String(card?.avatar || '')
    if (!src || !card?.id) return ''
    const version = /[?&]v=([^&#]+)/.exec(src)?.[1] || src
    return `${base}/api/avatars/app/${encodeURIComponent(card.id)}?v=${encodeURIComponent(decodeURIComponent(version))}`
  }
  const senderAvatar = (id, px = 28) => {
    const card = senderCards.get(id) || { kind: id.startsWith('bot:') ? 'bot' : 'app', name: '' }
    const src = card.kind === 'app' ? appAvatarSrc(card) : ''
    if (src) return el('img', { class: 'avatar-img app-avatar', src, alt: '', width: String(px), height: String(px) })
    const name = String(card.name || t(card.kind === 'bot' ? 'panel.a.avatar.botInitial' : 'panel.a.avatar.appInitial')).trim()
    const first = (initials ? initials.segment(name).containing(0)?.segment : [...name][0]) || t('panel.a.avatar.appInitial')
    return el('span', { class: 'avatar-initial app-avatar', text: first })
  }
  const avatar = (id, px = 28, fallbackName) => {
    if (nonPersonId(id)) return senderAvatar(id, px)
    if (!id && fallbackName !== undefined) {
      const name = (fallbackName ?? '').trim()
      const first = initials ? initials.segment(name).containing(0)?.segment : [...name][0]
      return el('span', { class: 'avatar-initial', text: first || '?' })
    }
    return el('img', { class: 'avatar-img', src: avatarSrc(id), alt: '', width: String(px), height: String(px) })
  }
  function setAvatar(host, id, px = 28) {
    if (!host) return
    const key = `${id || ''}:${px}`
    if (host.dataset.avatarKey === key && host.firstElementChild) return
    host.dataset.avatarKey = key
    host.replaceChildren(avatar(id, px))
  }

  function fetchGroupAvatarIntoCache(groupId, version) {
    const cacheKey = `${groupId}:${version}`
    if (state.groupAvatarCache.has(cacheKey)) return
    state.groupAvatarCache.set(cacheKey, { status: 'loading', dataUrl: '' })
    api(`groups/${encodeURIComponent(groupId)}/avatar?v=${encodeURIComponent(version)}`, { raw: true })
      .then(res => res.blob())
      .then(blob => new Promise((resolve, reject) => {
        const r = new FileReader()
        r.onerror = () => reject(new Error('bad blob'))
        r.onload = () => resolve(String(r.result || ''))
        r.readAsDataURL(blob)
      }))
      .then(dataUrl => {
        if (!dataUrl.startsWith('data:image/')) throw new Error('not image')
        state.groupAvatarCache.set(cacheKey, { status: 'ready', dataUrl })
        for (const node of document.querySelectorAll(`[data-gavatar="${CSS.escape(cacheKey)}"]`)) {
          node.classList.remove('group-collage')
          node.removeAttribute('data-count')
          node.replaceChildren(el('img', { class: 'g-avatar-img', src: dataUrl, alt: '' }))
        }
      })
      .catch(() => {
        state.groupAvatarCache.set(cacheKey, { status: 'error', dataUrl: '' })
      })
  }

  function renderGroupAvatar(group, px = 28) {
    const sizeCls = px >= 40 ? 's44' : 's28'
    const buildFallbackOrCollage = () => {
      const faces = Array.isArray(group?.faces) ? group.faces.slice(0, 4) : null
      if (faces && faces.length > 0) {
        return {
          collage: true,
          count: faces.length,
          kids: faces.map(f => el('span', { class: 'collage-cell' }, avatar(f.avatar || 'engineer', px))),
        }
      }
      return {
        collage: false,
        count: 0,
        kids: [group?.kind === 'project'
          ? document.createTextNode('#')
          : icon('tasks', px >= 40 ? 18 : 14)],
      }
    }

    if (group?.avatar) {
      const ver = String(group.avatar)
      if (ver.startsWith('data:image/')) {
        return el('span', { class: `g-avatar ${sizeCls}` }, el('img', { class: 'g-avatar-img', src: ver, alt: '' }))
      }
      const cacheKey = `${group.id}:${ver}`
      const cached = state.groupAvatarCache.get(cacheKey)
      if (cached?.status === 'ready' && cached.dataUrl) {
        return el('span', { class: `g-avatar ${sizeCls}`, 'data-gavatar': cacheKey },
          el('img', { class: 'g-avatar-img', src: cached.dataUrl, alt: '' }))
      }
      if (!cached) fetchGroupAvatarIntoCache(group.id, ver)
      const fb = buildFallbackOrCollage()
      return el('span', {
        class: `g-avatar ${sizeCls}${fb.collage ? ' group-collage' : ''}`,
        ...(fb.collage ? { 'data-count': String(fb.count) } : {}),
        'data-gavatar': cacheKey,
      }, ...fb.kids)
    }

    const fb = buildFallbackOrCollage()
    if (fb.collage) {
      return el('span', { class: `g-avatar ${sizeCls} group-collage`, 'data-count': String(fb.count) }, ...fb.kids)
    }
    return el('span', { class: `conv-avatar hash${px >= 40 ? ' s44' : ''}` }, ...fb.kids)
  }

  // When something happened, as lists show it: the time today, otherwise the date and time.
  const when = value => fmt.stamp(value)
  const clientLabel = id => ({ 'claude-code': 'Claude Code', claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', dsh: 'DeepSeek Harness', workbuddy: 'WorkBuddy', 'workbuddy-ai': 'WorkBuddy', doubao: t('panel.a.client.doubao') })[id] || id

  function myClients() {
    const seen = (state.myAgent?.clients || []).map(c => CLIENT_KEY[c]).filter(c => c && AGENTS[c])
    const unique = [...new Set(seen)]
    return unique.length ? unique : ['claude', 'codex', 'antigravity']
  }
  // Handing a message to one's own AI assistant needs Dazi installed on it. Without that, say so in plain words.
  // The same words wherever a message or a job would go to one's own AI assistant (the server says the same).
  function agentNotInstalled() {
    if (!state.onboarding) return false
    toast(t('panel.a.agent.notInstalled'), 'warn')
    return true
  }
  const preferredAgent = () => {
    const list = myClients()
    if (list.includes(state.agentPrefs?.primaryAgent)) return state.agentPrefs.primaryAgent
    try {
      const saved = localStorage.getItem(PREF_AGENT_KEY)
      if (saved && list.includes(saved)) return saved
    } catch { /* ignore */ }
    return list[0]
  }
  const rememberAgent = agent => {
    if (!AGENTS[agent]) return
    try { localStorage.setItem(PREF_AGENT_KEY, agent) } catch { /* ignore */ }
  }

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true } catch {
      // A textarea takes its text from .value; a value attribute leaves it empty and nothing would be copied.
      const box = el('textarea', { class: 'copy-buffer', readonly: '', 'aria-hidden': 'true', tabindex: '-1' })
      box.value = text
      document.body.append(box); box.select()
      try { return document.execCommand('copy') } catch { return false } finally { box.remove() }
    }
  }
  async function saveBlob(response, fallback) {
    const blob = await response.blob()
    const match = /filename\*=UTF-8''([^;]+)/i.exec(response.headers.get('content-disposition') || '')
    const url = URL.createObjectURL(blob)
    const name = match ? decodeURIComponent(match[1]) : fallback
    const link = el('a', { href: url, download: name })
    document.body.append(link); link.click(); link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 5000)
    noteDownloaded(name)
  }
  // A download saves straight into the Downloads folder with nothing on screen (the desktop client shows no
  // download bar), so people clicked again and again and got 06_行业_金融 (1)…(22).md. Every download says so here.
  // The page only knows it handed the file over (a browser may ask where to save, or be cancelled), so it says 开始下载.
  // A client that tells the page when a file is down (window.__zhiyuanShell.downloads, with the zhiyuan-download
  // event) gets a notice then, with 打开 and 在文件夹中显示. A file the page already holds is down at once, so
  // nothing is said before that; when the client stays silent (a kind of download it does not see), the page says
  // what it always said. A large file streams for a while: 开始下载 first, the client's notice when it is there.
  const shellDownloads = () => {
    const d = inClient() ? window.__zhiyuanShell.downloads : null
    return d && typeof d.open === 'function' && typeof d.reveal === 'function' ? d : null
  }
  // Each download waits for its own notice: one from the client settles the oldest wait only, so two files asked
  // for one after the other, with the client speaking of one, still leave the other its 开始下载.
  const shellDownloadWaits = []
  const SHELL_DOWNLOAD_WAIT_MS = 2500
  function noteDownloaded(name, { slow = false } = {}) {
    const shown = String(name || '').trim() || t('panel.a.upload.file')
    const said = () => toast(t('panel.a.download.start', { name: shown }), '', { duration: 4200 })
    if (!shellDownloads()) return said()
    if (slow) return toast(t('panel.a.download.slow', { name: shown }), '', { duration: 4200 })
    const wait = { timer: 0 }
    wait.timer = setTimeout(() => { const at = shellDownloadWaits.indexOf(wait); if (at >= 0) shellDownloadWaits.splice(at, 1); said() }, SHELL_DOWNLOAD_WAIT_MS)
    shellDownloadWaits.push(wait)
  }
  function noteShellDownload(detail) {
    const shell = shellDownloads()
    if (!shell || !detail || typeof detail.id !== 'string') return
    const settled = shellDownloadWaits.shift()
    if (settled) clearTimeout(settled.timer)
    const shown = String(detail.name || '').trim() || t('panel.a.upload.file')
    if (!detail.ok) return toast(t('panel.a.download.fail', { name: shown }), 'warn')
    const act = (fn, id) => () => Promise.resolve().then(() => fn(id)).catch(err => toast(err?.message || t('panel.a.download.missing'), 'warn'))
    toast(t('panel.a.download.done', { name: shown }), '', {
      duration: 9000,
      actions: [
        detail.canOpen ? { label: t('panel.a.download.open'), onAction: act(shell.open, detail.id) } : null,
        { label: t('panel.a.download.reveal'), onAction: act(shell.reveal, detail.id) },
      ].filter(Boolean),
    })
  }
  window.addEventListener('zhiyuan-download', event => noteShellDownload(event.detail))
  // While a download button's file is on its way, the button says 下载中… and takes no more clicks.
  const busyDownloads = new WeakSet()
  const withDownloadBusy = fn => async event => {
    const btn = event?.currentTarget
    if (btn && busyDownloads.has(btn)) return
    const label = btn?.querySelector('span') || (btn && !btn.children.length ? btn : null)
    const text = label?.textContent
    if (btn) {
      busyDownloads.add(btn)
      btn.disabled = true
      btn.setAttribute('aria-busy', 'true')
      if (label) label.textContent = t('panel.a.download.busy')
    }
    try { return await fn(event) } finally {
      if (btn) {
        busyDownloads.delete(btn)
        btn.disabled = false
        btn.removeAttribute('aria-busy')
        if (label) label.textContent = text
      }
    }
  }

  // ---- Pure Settled Group Partitioner & Timeline Note Helpers ----
  function partitionSettledGroups(groupEntries, currentTarget, nowMs = Date.now(), { recentMs = 24 * 60 * 60 * 1000, recentLimit = 3 } = {}) {
    const normalizeTs = value => {
      if (typeof value === 'number') return Number.isFinite(value) ? value : 0
      const parsed = +new Date(value)
      return Number.isFinite(parsed) ? parsed : 0
    }
    const compareItems = (a, b) => {
      const diff = normalizeTs(b.lastAt) - normalizeTs(a.lastAt)
      if (diff !== 0) return diff
      return String(a.id ?? a.target ?? '').localeCompare(String(b.id ?? b.target ?? ''))
    }
    const items = (groupEntries || []).map(g => {
      const archived = Boolean(g.archived)
      const settled = Boolean(g.settled && !archived)
      const target = g.target || `group:${g.id}`
      const lastAt = normalizeTs(g.lastAt)
      const needsMe = ((g.mentions || 0) + (g.openForMe || 0)) > 0
      const isCurrent = Boolean(currentTarget) && currentTarget === target
      return { raw: g, id: g.id, target, archived, settled, lastAt, pinned: settled && (needsMe || isCurrent) }
    })
    const recentIds = new Set(
      items
        .filter(x => x.settled && !x.archived && !x.pinned && x.lastAt > 0 && x.lastAt <= nowMs && (nowMs - x.lastAt) < recentMs)
        .sort(compareItems)
        .slice(0, recentLimit)
        .map(x => x.id)
    )
    const mainWrapped = []
    const foldedWrapped = []
    const visibleSettledIds = new Set()
    const foldedIds = new Set()
    for (const x of items) {
      if (x.archived) {
        foldedWrapped.push(x)
        foldedIds.add(x.id)
      } else if (!x.settled) {
        mainWrapped.push(x)
      } else if (x.pinned || recentIds.has(x.id)) {
        mainWrapped.push(x)
        visibleSettledIds.add(x.id)
      } else {
        foldedWrapped.push(x)
        foldedIds.add(x.id)
      }
    }
    mainWrapped.sort(compareItems)
    foldedWrapped.sort(compareItems)
    return {
      main: mainWrapped.map(x => x.raw),
      folded: foldedWrapped.map(x => x.raw),
      foldedCount: foldedWrapped.length,
      visibleSettledIds,
      foldedIds,
    }
  }

  function getSettledTimelineNote(group, listGroup) {
    const isSettledGroup = Boolean((group?.settled || listGroup?.settled) && !group?.archived && !listGroup?.archived)
    if (!isSettledGroup) return ''
    const canPost = group?.canPost !== false && listGroup?.canPost !== false
    return canPost
      ? t('panel.a.settled.noteWritable')
      : t('panel.a.settled.note')
  }

  function saveSideScrollTop(cache, key, top, maxEntries = 20) {
    if (!cache || !key) return
    const val = Math.max(0, Number(top) || 0)
    if (cache.has(key)) cache.delete(key)
    cache.set(key, val)
    while (cache.size > maxEntries) {
      const oldestKey = cache.keys().next().value
      cache.delete(oldestKey)
    }
  }

  function readSideScrollTop(cache, key, maxTop = Infinity) {
    const raw = cache && key && cache.has(key) ? (Number(cache.get(key)) || 0) : 0
    const upper = Math.max(0, Number.isFinite(maxTop) ? maxTop : raw)
    return Math.max(0, Math.min(raw, upper))
  }
