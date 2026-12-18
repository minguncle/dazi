
  // ---- System notifications while the page is open: Windows and macOS, through the browser ----
  // The browser asks the person once; after that the choice is theirs to turn off and on from the menu, and it is
  // kept in this browser. Nothing is shown to someone already looking at the page.
  const NOTIFY_KEY = 'dazi-notify-v1'
  const notifyCan = () => 'Notification' in window
  const notifyOn = () => notifyCan() && Notification.permission === 'granted' && loadJson(NOTIFY_KEY, '') !== 'off'
  function syncNotifyMenu() {
    const btn = $('notify')
    if (!btn) return
    btn.hidden = !notifyCan()
    // Once answered, here or in the browser's own prompt, the offer has nothing left to ask.
    if (!notifyCan() || Notification.permission !== 'default' || loadJson(NOTIFY_KEY, '')) $('notify-offer')?.remove()
    if (notifyCan()) btn.textContent = t(Notification.permission === 'denied' ? 'panel.a.notify.blocked' : notifyOn() ? 'panel.a.notify.turnOff' : 'panel.a.notify.turnOn')
  }
  function sendSystemNote(title, body, { tag = '', open = null, always = false } = {}) {
    if (!notifyOn() || (!always && !document.hidden && document.hasFocus())) return
    try {
      // One per conversation: a later message takes the place of the one before it instead of piling up.
      const note = new Notification(title, { body: body || '', ...(tag ? { tag, renotify: true } : {}) })
      note.onclick = () => { window.focus(); note.close(); open?.() }
    } catch { /* this browser only notifies from a service worker */ }
  }
  async function turnNotifyOn() {
    if (!notifyCan()) return
    if (Notification.permission === 'denied') return toast(t('panel.a.notify.blockedHelp'), 'warn')
    let granted = Notification.permission === 'granted'
    if (!granted) { try { granted = await Notification.requestPermission() === 'granted' } catch { granted = false } }
    syncNotifyMenu()
    if (!granted) return toast(t('panel.a.notify.denied'), 'warn')
    saveJson(NOTIFY_KEY, 'on')
    syncNotifyMenu()
    // One to show that it works, and where they will turn up.
    sendSystemNote(t('panel.a.notify.helloTitle'), t('panel.a.notify.helloBody'), { tag: 'dazi-hello', always: true })
    toast(t('panel.a.notify.on'))
  }
  function turnNotifyOff() {
    saveJson(NOTIFY_KEY, 'off')
    syncNotifyMenu()
    toast(t('panel.a.notify.off'))
  }
  /** Offered once, on a computer, to someone who has not answered before. */
  function offerNotify() {
    if (!notifyCan() || Notification.permission !== 'default' || loadJson(NOTIFY_KEY, '') || $('notify-offer') || $('update-notice')) return
    if (window.matchMedia?.('(pointer:coarse)').matches || window.innerWidth <= 860) return
    const card = el('div', { id: 'notify-offer', class: 'update-notice', role: 'status' },
      el('strong', { text: t('panel.a.notify.offerTitle') }),
      el('p', { text: t('panel.a.notify.offerBody') }),
      el('div', { class: 'row' },
        el('button', { type: 'button', text: t('panel.a.notify.offerNo'), onclick: () => { saveJson(NOTIFY_KEY, 'off'); card.remove(); syncNotifyMenu() } }),
        el('button', { type: 'button', class: 'primary', text: t('panel.a.notify.offerYes'), onclick: () => { card.remove(); turnNotifyOn() } })))
    document.body.append(card)
  }
  // The offer keeps its own nodes: drawn again in the new language when the page changes language.
  I18N.onChange(() => { if ($('notify-offer')) { $('notify-offer').remove(); offerNotify() } })
  /** What came in since the last look: messages and pats, what people brought back, and groups that moved. */
  // ---- Asking for attention from the page itself, with or without the browser's permission ----
  // The tab's name blinks with who it is from and its icon turns into a red dot until the page is looked at again;
  // the conversation it came into hops in the list. A web page cannot make the Dock icon jump: this is its nearest.
  let alertTimer = 0, alertText = '', alertIcon = null
  const plainTitle = () => state.baseTitle || t('common.brand.name')
  // The tab's own icons, and the mark in its two looks — as it is, and lit — for the tab to blink between.
  const tabIcons = [...document.querySelectorAll('link[rel="icon"]')]
  const plainMark = tabIcons.find(link => link.type === 'image/png')?.href ?? ''
  const litDrawing = new Image()
  litDrawing.src = tabIcons.find(link => link.dataset.lit)?.dataset.lit ?? ''
  let litMark = ''
  function litPicture() {
    if (litMark) return litMark
    try {
      if (!plainMark || !litDrawing.complete || !litDrawing.naturalWidth) return ''
      const c = document.createElement('canvas'); c.width = c.height = 64
      c.getContext('2d').drawImage(litDrawing, 0, 0, 64, 64)
      return litMark = c.toDataURL('image/png')
    } catch { return '' }
  }
  function stopAttention() {
    if (alertTimer) { clearInterval(alertTimer); alertTimer = 0 }
    if (alertIcon) { alertIcon.remove(); alertIcon = null; document.head.append(...tabIcons) }
    document.title = plainTitle()
  }
  function askAttention(text, targets) {
    if (targets.length) {
      state.hopping = new Set(targets)
      setTimeout(() => { state.hopping = null }, 3000)
    }
    if (!document.hidden && document.hasFocus()) return
    // 桌面端壳已经承接了系统通知、任务栏/Dock 提醒与顶部灵动岛，隐藏后不再每秒改写网页标题与图标。
    if (window.__zhiyuanShell) return
    alertText = text
    if (!alertIcon) {
      const href = litPicture()
      // A browser shows one icon per tab and may keep the mark if both are offered: the mark steps aside until this is seen.
      if (href) { tabIcons.forEach(link => link.remove()); alertIcon = el('link', { rel: 'icon', type: 'image/png', href }); document.head.append(alertIcon) }
    }
    if (alertTimer) return
    // The title and the icon blink together, once a second, until the person is back.
    let on = true
    alertTimer = setInterval(() => {
      on = !on
      document.title = on ? t('panel.a.attention.title', { text: alertText }) : plainTitle()
      if (alertIcon) alertIcon.href = on ? litPicture() : plainMark
    }, 1000)
    document.title = t('panel.a.attention.title', { text: alertText })
  }
  window.addEventListener('focus', stopAttention)
  // 回到面板：此刻画面里还摆着的席位来信，这时才算本人看过。从后台切回来但还没得到焦点的那一刻不算（函数里再查一遍）。
  const recheckSeatCalls = () => { if (state.current?.startsWith('group:')) reportSeatCallsShown(state.current.slice(6)) }
  window.addEventListener('focus', recheckSeatCalls)
  document.addEventListener('visibilitychange', recheckSeatCalls)
  document.addEventListener('visibilitychange', () => { if (!document.hidden && document.hasFocus()) stopAttention() })

  function notifyArrivals(fresh, reports, groupsBefore) {
    const said = []
    const systemNote = (title, body, how) => { said.push({ title, target: how.target }); sendSystemNote(title, body, how) }
    const openDm = id => { show('messages'); openConversation(id) }
    const bySender = new Map()
    for (const m of fresh) bySender.set(dmConvId(m), [...(bySender.get(dmConvId(m)) || []), m])
    for (const [id, list] of bySender) {
      const last = list.reduce((a, b) => (+new Date(b.sentAt) > +new Date(a.sentAt) ? b : a))
      const title = list.length > 1 ? t('panel.a.notify.dmMany', { name: last.from, count: list.length }) : last.kind === 'task' && !last.pat ? t('panel.a.notify.dmTask', { name: last.from }) : last.from
      systemNote(title, last.pat ? t('panel.a.notify.patYou') : plainSnippet(last.body, 120) || t('panel.a.notify.onlyAttachments'), { tag: `dazi-dm-${id}`, target: `person:${id}`, open: () => openDm(id) })
    }
    for (const m of reports) {
      const who = m.toSelf ? t('panel.a.notify.yourAgent', { agent: AGENT_SHORT[m.toAgent] || 'Agent' }) : m.to
      systemNote(t(m.outcome === 'done' ? 'panel.a.notify.reported' : 'panel.a.notify.declined', { who }), plainSnippet(m.outcomeNote, 120) || plainSnippet(m.body, 80), { tag: `dazi-out-${m.id}`, target: `person:${dmConvId(m)}`, open: () => openDm(dmConvId(m)) })
    }
    syncStickyReminds()
    for (const g of groupsBefore ? state.groups : []) {
      if (g.duty) continue
      const was = groupsBefore.get(g.id) || {}
      const asked = (g.calls || 0) > (was.calls || 0)
      const called = (g.mentions || 0) > (was.mentions || 0), handed = (g.openForMe || 0) > (was.openForMe || 0)
      // A muted group still speaks up when it names this person, hands them something, or their seat asks them.
      const more = (g.unread || 0) > (was.unread || 0) && !g.muted && !g.settled && !g.archived
      if (!asked && !called && !handed && !more) continue
      // 等你定只问本人、收在 AI 那一道，群列表最新一条是别的公开消息：通知正文用它自己那句；只在手上的群详情跟得上时用
      // （本人还没看过的等你定条数和服务端计数一样），缓存旧了会拿到上一条已看过的，那时只说有一件等你定。
      const det = state.groupDetails.get(g.id)
      const unseen = asked ? pendingSeatCalls(seatCallSource(det), state.me?.id).filter(m => !m.callSeen) : []
      const call = unseen.length && unseen.length === (g.calls || 0) ? unseen[unseen.length - 1] : null
      const callText = call ? plainSnippet(parseMessageLayers(call.body || '').humanBody || call.body, 120) : ''
      const remindText = g.remind?.snippet
        ? plainSnippet(g.remind.from ? `${g.remind.from}：${g.remind.snippet}` : g.remind.snippet, 120)
        : ''
      let noteBody = ''
      if (asked) {
        noteBody = callText || t('panel.a.sticky.askBody')
      } else if (called) {
        const hit = det && det.group?.mentions === g.mentions
          ? [...(det.messages || [])].reverse().find(m => m && !m.recalled && m.fromId !== state.me?.id && (m.mentions || []).some(p => p && p.id === state.me?.id && !('agents' in p)))
          : null
        const mentionRemind = g.remind?.kind === 'mention' ? remindText : ''
        noteBody = hit ? (plainSnippet(parseMessageLayers(hit.body || '').humanBody || hit.body, 120) || mentionRemind || t('panel.a.sticky.mentionBody')) : (mentionRemind || t('panel.a.sticky.mentionBody'))
      } else if (handed) {
        const myOpen = det && openForMeCount(det.openTasks, state.me?.id) === (g.openForMe || 0)
          ? (det.openTasks || []).filter(task => task && !task.recalled && (task.task?.people || []).some(p => p.id === state.me?.id && !p.agent && ACTIVE_TASK_STATES.has(p.state))).at(-1)
          : null
        const taskRemind = g.remind?.kind === 'task' && String(g.remind.key || '').startsWith('t') ? remindText : ''
        noteBody = taskRemind || (myOpen ? (plainSnippet(parseMessageLayers(myOpen.body || '').humanBody || myOpen.body, 120) || t('panel.a.sticky.taskBody')) : t('panel.a.sticky.taskBody'))
      } else {
        noteBody = g.lastSnippet || t('panel.a.sticky.new')
      }
      if (asked || called || handed) considerStickyRemind(g, { asked, called, handed, body: noteBody })
      const title = asked ? t('panel.a.notify.groupAsk', { group: g.name }) : called ? t('panel.a.notify.groupMention', { group: g.name }) : handed ? t('panel.a.notify.groupTask', { group: g.name }) : g.name
      systemNote(title, noteBody, { tag: `dazi-group-${g.id}`, target: `group:${g.id}`, open: () => { show('messages'); openGroup(g.id) } })
    }
    if (said.length) askAttention(said.length > 1 ? t('panel.a.notify.andMore', { title: said[0].title, count: said.length }) : said[0].title, said.map(x => x.target).filter(Boolean))
  }

  // A modal <dialog> (the picture viewer, confirmations) sits in the top layer, above #toast-host whatever its z-index:
  // while one is open, the note goes in a host of its own inside that dialog so it is seen.
  function openForMeCount(openTasks, meId) {
    const LIVE = new Set(['unread', 'read', 'working'])
    return (Array.isArray(openTasks) ? openTasks : []).filter(task => task && !task.recalled && (task.task?.people || []).some(p => p && p.id === meId && !p.agent && LIVE.has(p.state))).length
  }

  const stickyReminds = new Map()
  const STICKY_REMIND_KIND = { calls: t('panel.a.sticky.ask'), mentions: t('panel.a.sticky.mention'), openForMe: t('panel.a.sticky.task') }
  const STICKY_KIND_ORDER = ['calls', 'mentions', 'openForMe']
  const STICKY_REMIND_PLAIN = { calls: t('panel.a.sticky.askBody'), mentions: t('panel.a.sticky.mentionBody'), openForMe: t('panel.a.sticky.taskBody') }
  const REMIND_KIND_OF = { call: 'calls', mention: 'mentions', task: 'openForMe' }
  const shellHoldsReminds = kind => {
    const shell = window.__zhiyuanShell
    if (shell?.holdsReminds === true) return true
    try { return typeof shell?.remindQuiet === 'function' && shell.remindQuiet(kind) === true } catch { return false }
  }
  // 正看着这个群：和「标已读」同一个口径（maybeMarkGroupRead）：当前会话是它、在对话页、看的是「全部」不是只看任务、
  // 没暂缓已读、不是预览、页面没藏到后台、对话区真摆在屏幕上（窄屏回到列表时对话区是藏着的）、没有弹窗盖着。窗口没焦点但
  // 露在屏幕上也算：那时这个群照旧会被标成已读。
  const lookingAtGroup = gid => state.current === `group:${gid}` && !document.hidden && Boolean($('messages')?.classList.contains('on'))
    && state.groupViewFilter === 'all' && state.readHold !== `group:${gid}` && state.groupPreview?.gid !== gid
    && document.querySelector('.main')?.offsetParent != null && !document.querySelector('dialog[open]')
  // 客户端（桌面端桥接脚本）判断「正看着这个群」也用这一个，两边口径一致（连「只看任务」、预览、暂缓已读都算上）。
  try { Object.defineProperty(window, '__zhiyuanLookingAt', { value: gid => lookingAtGroup(String(gid)), configurable: true }) } catch {}
  // 还没处理的那几样：触发时记下的数，没回落的留下（@我 读掉清零、等你定看过减一、派给我的活做完减一）。
  const stickyLeft = (g, trig) => Object.fromEntries(Object.entries(trig).filter(([k, n]) => (g?.[k] || 0) > 0 && (g?.[k] || 0) >= n))
  // 卡片上写哪一样、点了去哪：服务端的 remind 指的那条（等你定优先，其次最新的 @我 和派给我的）正好是还没处理的那几样之一，
  // 就用它的人、话和位置；不是（比如同群还挂着一件旧的等你定、这次是新的 @），用这一样自己的那句话，点了打开这个群。
  function stickyView(g, left, bodies) {
    const r = g?.remind && typeof g.remind === 'object' ? g.remind : null
    const fromRemind = r && REMIND_KIND_OF[r.kind] && left[REMIND_KIND_OF[r.kind]] != null ? REMIND_KIND_OF[r.kind] : ''
    if (fromRemind && r.snippet) {
      const target = (typeof r.thread === 'string' && r.thread) || (typeof r.messageId === 'string' && r.messageId)
        ? { groupId: g.id, thread: r.thread || '', askId: r.askId || '', messageId: r.messageId || '', seq: r.seq || 0 }
        : null
      return { kind: fromRemind, text: plainSnippet(r.from ? `${r.from}：${r.snippet}` : r.snippet, 120), target }
    }
    const kind = STICKY_KIND_ORDER.find(k => left[k] != null) || 'mentions'
    return { kind, text: bodies[kind] || t('panel.a.sticky.open'), target: null }
  }
  // 常驻提醒自己一个容器：宽屏在右下角，但抬到输入框上方（它不走，不能一直压着输入框和发送键；输入框变高也跟着抬）；
  // 窄屏（手机）放在顶上。
  let remindHostWatch = null
  function placeRemindHost() {
    const host = $('remind-host')
    if (!host) return
    const shell = document.querySelector('#conversation-composer .composer-shell')
    const r = shell?.getClientRects().length ? shell.getBoundingClientRect() : null
    const covers = r && r.height > 0 && r.top < window.innerHeight && r.right > window.innerWidth - 26 - 380
    host.style.setProperty('--remind-bottom', `${covers ? Math.max(26, Math.round(window.innerHeight - r.top + 12)) : 26}px`)
  }
  function stickyRemindHost() {
    let host = $('remind-host')
    if (!host) {
      host = el('div', { id: 'remind-host', class: 'remind-host', 'aria-live': 'polite' })
      document.body.append(host)
      window.addEventListener('resize', placeRemindHost)
      const composer = $('conversation-composer')
      if (composer && typeof ResizeObserver === 'function') { remindHostWatch = new ResizeObserver(placeRemindHost); remindHostWatch.observe(composer) }
    }
    placeRemindHost()
    return host
  }
  function dropStickyRemind(gid, immediate = false) {
    const kept = stickyReminds.get(gid)
    if (!kept) return
    stickyReminds.delete(gid)
    dismissToastNode(kept.node, immediate)
  }
  function dropAllStickyReminds(immediate = false) {
    for (const gid of [...stickyReminds.keys()]) dropStickyRemind(gid, immediate)
  }
  // 群列表新到一版：在别处看过、处理过的那几样去掉；都处理完了、群没了、或正看着这个群，就收掉；还剩的，卡片换成剩下那一样
  // 的内容和去处（不挪位置）。
  function syncStickyReminds() {
    if (!stickyReminds.size) return
    const byId = new Map((state.groups || []).map(g => [g.id, g]))
    for (const [gid, kept] of [...stickyReminds]) {
      const g = byId.get(gid)
      const left = g ? stickyLeft(g, kept.trig) : {}
      if (!g || lookingAtGroup(gid) || !Object.keys(left).length) { dropStickyRemind(gid); continue }
      kept.trig = left
      paintStickyRemind(kept.node, g, stickyView(g, left, kept.bodies))
    }
    placeRemindHost()
  }
  // 点提醒：直达那条（卡片上写的那一样的位置），没有就打开那个群；真进了那个群才收（比如知识库里还有没存的改动、
  // 本人选了接着编辑，就还留着）。
  function openStickyRemind(gid) {
    const kept = stickyReminds.get(gid)
    const g = (state.groups || []).find(x => x.id === gid)
    const view = kept && g ? stickyView(g, stickyLeft(g, kept.trig), kept.bodies) : null
    try { window.focus() } catch { /* not allowed here */ }
    if (view?.target && (view.target.messageId || view.target.askId)) jumpToGroupMessage(gid, view.target.messageId || view.target.askId, { seq: view.target.seq })
    else {
      show('messages')
      openGroup(gid)
    }
    if (state.current === `group:${gid}`) dropStickyRemind(gid)
  }
  function paintStickyRemind(node, g, { kind, text }) {
    // 内容没变就不重画（键盘停在 × 上时，群列表一刷新焦点不丢）。
    const look = JSON.stringify([kind, text, g.name || ''])
    if (node.dataset.look === look) return
    node.dataset.look = look
    node.className = `toast remind-toast is-${kind}`
    node.setAttribute('aria-label', t('panel.a.sticky.label', { group: g.name, kind: STICKY_REMIND_KIND[kind], text }))
    node.replaceChildren(
      el('div', { class: `toast-ico is-remind is-${kind}`, 'aria-hidden': 'true' }, icon(kind === 'calls' ? 'vote' : kind === 'openForMe' ? 'tasks' : 'at', 13)),
      el('div', { class: 'remind-toast-text' },
        el('div', { class: 'remind-toast-head' },
          el('strong', { text: g.name || t('panel.a.sticky.group') }),
          el('span', { class: 'remind-toast-kind', text: STICKY_REMIND_KIND[kind] })),
        el('div', { class: 'remind-toast-body', text })),
      el('button', {
        type: 'button', class: 'remind-toast-x', title: t('panel.a.sticky.hide'), 'aria-label': t('panel.a.sticky.hide'),
        onclick: ev => { ev.stopPropagation(); dropStickyRemind(g.id) },
      }, icon('x', 12)))
  }
  function considerStickyRemind(g, { asked, called, handed, body }) {
    if (!g?.id) return
    const gid = g.id
    // 登录遮罩出来了（会话已失效，这是失效前发出的请求迟到的回答）：不挂。
    if ($('app')?.hidden) return
    const trig = {}
    if (asked) trig.calls = g.calls || 0
    if (called) trig.mentions = g.mentions || 0
    if (handed) trig.openForMe = g.openForMe || 0
    // 客户端的悬浮条接手了：网页不弹，这个群原先那张也收掉，免得两处都挂着。悬浮条关着、某一类在客户端里是静默或开着
    // 勿扰：那一类不算，别的照弹。
    if (window.__zhiyuanShell?.holdsReminds === true) { dropStickyRemind(gid); return }
    for (const k of Object.keys(trig)) if (shellHoldsReminds(k)) delete trig[k]
    if (!Object.keys(trig).length) return
    if ((!state.dutyOff && dutyState() === 'on' && !(state.duty?.excludeGroups || state.duty?.duty?.excludeGroups || []).includes(gid)) || lookingAtGroup(gid)) return
    const kept = stickyReminds.get(gid)
    // 同一个群：前面那张还没处理的那几样接着算，这次的内容排到最前。
    const before = kept ? stickyLeft(g, kept.trig) : {}
    const merged = { ...before, ...trig }
    // 通知正文说的是这次最要紧的那一样（等你定 > @我 > 派给我）；同一次一起来的另几样各用自己的一句通用话，不借它的正文。
    const bodies = { ...(kept?.bodies || {}) }
    const told = asked ? 'calls' : called ? 'mentions' : 'openForMe'
    for (const k of Object.keys(trig)) bodies[k] = k === told && body ? body : STICKY_REMIND_PLAIN[k]
    const node = el('div', {
      class: 'toast remind-toast', role: 'button', tabindex: '0', 'data-remind-group': gid,
      onclick: () => openStickyRemind(gid),
      // 只认卡片自己拿着焦点时的回车和空格；× 是自己的按钮，在它上面按回车只收起，不打开。
      onkeydown: ev => { if (ev.target === ev.currentTarget && (ev.key === 'Enter' || ev.key === ' ')) { ev.preventDefault(); openStickyRemind(gid) } },
    })
    paintStickyRemind(node, g, stickyView(g, merged, bodies))
    if (kept) { stickyReminds.delete(gid); kept.node.remove() }
    stickyReminds.set(gid, { node, trig: merged, bodies })
    stickyRemindHost()?.append(node)
  }
  // 回到面板、正看着的那个群有提醒：这就算看到了。
  const dropLookedAtRemind = () => { const gid = state.current?.startsWith('group:') ? state.current.slice(6) : ''; if (gid && lookingAtGroup(gid)) dropStickyRemind(gid) }
  window.addEventListener('focus', dropLookedAtRemind)
  document.addEventListener('visibilitychange', dropLookedAtRemind)

  function dismissToastNode(node, immediate = false) {
    if (!node || !node.isConnected) return
    if (immediate || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches)) {
      node.remove()
      return
    }
    if (node.classList.contains('is-leaving')) return
    node.classList.add('is-leaving')
    setTimeout(() => node.remove(), 190)
  }

  function toastHost() {
    let modal = null
    try { modal = [...document.querySelectorAll('dialog[open]')].reverse().find(d => d.matches(':modal')) || null } catch { /* no :modal */ }
    if (!modal) return $('toast-host')
    return modal.querySelector(':scope > .toast-host') || modal.appendChild(el('div', { class: 'toast-host', 'aria-live': 'polite' }))
  }
  function toast(message, tone = '', opts = {}) {
    const host = toastHost()
    if (!host || !message) return
    const acts = opts.actions || []
    const item = el('div', { class: 'toast' + (tone ? ' ' + tone : '') + (acts.length ? ' act-toast' : ''), role: 'status' }, el('span', { text: message }))
    if (acts.length) item.append(el('div', { class: 'row' }, ...acts.filter(Boolean).map(a => el('button', { type: 'button', class: 'ghost', text: a.label, onclick: a.onAction }))))
    host.append(item)
    setTimeout(() => item.remove(), opts.duration || (tone === 'warn' ? 4500 : 3200))
  }

  // A log is handed to one colleague, picked here; only that one is told, and can read it. Any colleague can be
  // picked, found by name the way the people a message is for are found. Opened from a conversation with someone,
  // that person is picked already; otherwise nobody is, and the log cannot be handed in until someone is picked.
  let reportTo = null
  function syncReportTo() {
    $('report-to-tag').replaceChildren(...(reportTo ? [el('span', { class: 'recipient-tag' }, el('span', { text: reportTo.name }),
      el('button', { type: 'button', 'aria-label': t('panel.a.report.change'), onclick: () => { reportTo = null; syncReportTo(); $('report-to-search').focus() } }, icon('x', 11)))] : []))
    $('report-to-search').hidden = Boolean(reportTo)
    $('report-to-search').value = ''
    $('report-to-suggestions').hidden = true
    $('report-to-hint').textContent = reportTo ? '' : t('panel.a.report.pick')
    $('report-submit').disabled = !reportTo
  }
  // The colleague of the conversation this was opened from, when it is one with a single real person.
  function reportPeer() {
    const id = state.current?.startsWith('person:') ? state.current.slice(7) : ''
    if (!id || id === 'self' || id.startsWith('name:') || id === state.me?.id) return null
    // Someone whose name the page does not know is not picked for the person: they search for whom they mean.
    try { const contact = contactFor(id), name = contact.realName; return name && name !== id && !contact.unnamed ? { id, name } : null } catch { return null }
  }
  function openReportDialog() {
    $('profile-menu').hidden = true
    $('report-note').value = ''
    reportTo = reportPeer()
    syncReportTo()
    $('report-dialog').showModal()
    $('report-note').focus()
  }
  async function searchReportTo() {
    const q = $('report-to-search').value.trim(), list = $('report-to-suggestions')
    if (!q || reportTo) { list.hidden = true; return }
    let people = []
    try { people = (await api(`people?q=${encodeURIComponent(q)}`)).people || [] } catch { /* no suggestions */ }
    // Answers come back in any order: only the one for what is in the box now is shown.
    if ($('report-to-search').value.trim() !== q || reportTo) return
    list.replaceChildren(...people.map(person => el('li', {}, el('button', { type: 'button', text: person.name, onclick: () => { reportTo = { id: person.id, name: person.name }; syncReportTo() } }))))
    list.hidden = !people.length
    $('report-to-hint').textContent = people.length ? t('panel.a.report.pick') : t('panel.a.report.notFound', { query: q })
  }

  // What the desktop client knows of itself (version, system, its last update and wake records), when this page runs
  // inside one that offers it. Three seconds at most; a client that fails or is slow never holds the report back.
  async function desktopDiagnostics() {
    const shell = window.__zhiyuanShell
    if (!shell || typeof shell.diagnostics !== 'function') return undefined
    let timer
    try {
      const value = await Promise.race([Promise.resolve().then(() => shell.diagnostics()), new Promise(resolve => { timer = setTimeout(() => resolve(undefined), 3000) })])
      return value && typeof value === 'object' ? value : undefined
    } catch { return undefined } finally { clearTimeout(timer) }
  }

  async function submitReport() {
    const button = $('report-submit')
    if (!reportTo) return syncReportTo()
    button.disabled = true
    try {
      const desktop = await desktopDiagnostics()
      const result = await api('report', { method: 'POST', body: { note: $('report-note').value, to: reportTo.id, client: {
        page: PANEL_VERSION, userAgent: navigator.userAgent, language: navigator.language,
        screen: `${screen.width}x${screen.height}`, online: navigator.onLine, events: diagnosticEvents.slice(),
        ...(desktop ? { desktop } : {}),
      } } })
      $('report-dialog').close()
      toast(t('panel.a.report.sent', { id: String(result.id || '').slice(0, 8) }))
    } catch (error) {
      toast(error.status === 429 ? t('panel.a.report.tooSoon') : error.message || t('panel.a.state.notDone'))
    } finally { button.disabled = !reportTo }
  }
