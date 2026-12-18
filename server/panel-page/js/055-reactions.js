
  // ---- Shared Group & 1-on-1 Light Touch Components (Pat, Emoji Picker, Receipt & Ack+Emoji, Reaction Pills) ----
  function renderPatLine(m, domId) {
    const rawFrom = m.from || (m.mine ? state.me?.name : '') || t('panel.a.touch.member')
    const actor = m.fromAgent ? t('panel.a.contact.agentOf', { name: rawFrom }) : rawFrom
    const targetName = m.pat?.name || m.to || t('panel.a.touch.member')
    return el('div', { class: 'timeline-item msg-pat-line', 'data-dom-id': domId },
      el('span', { text: t('panel.a.touch.patLine', { actor, target: targetName }) }))
  }

  // Faces. Every picker opens on the same fixed row — the order the server designs, so a hand learns where each one
  // sits. Today that row is every face there is. Should the server's table grow past the row, a last button opens all
  // of it in the server's groups, each face with its Chinese name, and what this person used lately shows inside that
  // full view (最近使用), kept per person in this browser; nothing goes to the server.
  const emojiUseKey = () => `dazi_emoji_recent:${state.me?.id || ''}`
  // The name everyone reads a face with, in the page's language now: the server sends every language's (labelsIn), so a
  // change of language names the faces anew without asking again; a server from before sends the one language it was
  // asked in (labels).
  const inPageLanguage = names => names?.[I18N.locale] ?? names?.en ?? names?.fallback ?? ''
  const emojiLabel = em => inPageLanguage(state.emojiLabels.get(em)) || em
  // Each face is drawn with its own picture (skill-assets/reactions); the stored value stays the face itself. A face the
  // server sends no picture for falls back to the character, and a word without one to a small coloured tag.
  const emojiArt = em => state.emojiArt.get(em) || null
  const isWordArt = em => state.emojiWords.has(em)
  const isSticker = em => !emojiArt(em) && !/\p{Extended_Pictographic}/u.test(em)
  // The word tags whose letters are Chinese (收到, 搞定, 谢谢). In another language the tag says the face's name instead
  // (Got it, Done, Thanks), drawn by the page in the same colours, lean and height as the pictures (.word.lettered in
  // the styles); OK and 666 read the same in every language. What is stored is the same either way.
  const CHINESE_LETTERED_ART = new Set(['shoudao', 'gaoding', 'xiexie'])
  const emojiArtImg = (em, cls = 'emoji-art') => {
    const art = emojiArt(em)
    if (!art) return null
    const src = `${base}/reactions/${art}.webp?v=${REACTION_VERSION}`
    if (!isWordArt(em)) return el('img', { class: cls, src, alt: emojiLabel(em), draggable: 'false' })
    if (CHINESE_LETTERED_ART.has(art) && I18N.locale !== 'zh-CN') {
      return el('span', { class: `${cls} word lettered`, role: 'img', 'aria-label': emojiLabel(em), 'data-art': art }, el('span', { 'aria-hidden': 'true', text: emojiLabel(em) }))
    }
    // A word tag's picture is only the shape of its letters; the colour comes from the page (see [data-art] in the
    // styles), so it follows the light and dark themes without a second set of pictures.
    const tag = el('span', { class: `${cls} word`, role: 'img', 'aria-label': emojiLabel(em), 'data-art': art })
    tag.style.setProperty('--art', `url("${src}")`)
    return tag
  }
  // Noted once the server has taken the face — from any picker or by following someone's (the pill's own toggle): when
  // it was last used, so 最近使用 shows what this person put on lately, newest first, like the IM apps people know.
  function noteEmojiUse(em) {
    if (!state.me?.id) return
    const use = emojiUseCounts()
    use[em] = Date.now()
    saveJson(emojiUseKey(), use)
  }
  function emojiUseCounts() {
    if (!state.me?.id) return {}
    const use = loadJson(emojiUseKey(), {})
    return use && typeof use === 'object' ? use : {}
  }
  // The full list: the server's groups flattened. `emojis` alone is the old eight, for pages opened before the groups.
  function allowedEmojis(data) {
    if (Array.isArray(data?.emojiGroups) && data.emojiGroups.length) {
      return [...new Set(data.emojiGroups.flatMap(g => Array.isArray(g?.emojis) ? g.emojis : []).filter(x => typeof x === 'string' && x))]
    }
    return Array.isArray(data?.emojis) ? data.emojis.filter(x => typeof x === 'string' && x) : []
  }
  // Groups, names and the first row as the server sends them; kept once, used by every picker.
  function takeEmojiDesign(data) {
    if (!Array.isArray(data?.emojiGroups) || !data.emojiGroups.length) return
    state.emojiGroups = data.emojiGroups.filter(g => g && Array.isArray(g.emojis))
    // Faces the pickers no longer offer (emojiOld) are still on messages: named and drawn like the rest.
    const drawn = [...state.emojiGroups, ...(Array.isArray(data.emojiOld?.emojis) ? [data.emojiOld] : [])]
    const named = (g, i) => ({ ...Object.fromEntries(Object.entries(g.labelsIn && typeof g.labelsIn === 'object' ? g.labelsIn : {}).filter(([, list]) => Array.isArray(list) && list[i]).map(([lang, list]) => [lang, String(list[i])])), fallback: String(g.labels?.[i] || g.emojis[i]) })
    state.emojiLabels = new Map(drawn.flatMap(g => g.emojis.map((em, i) => [em, named(g, i)])))
    state.emojiArt = new Map(drawn.flatMap(g => g.emojis.map((em, i) => [em, /^[a-z0-9]+$/.test(String(g.art?.[i] || '')) ? g.art[i] : ''])).filter(([, a]) => a))
    state.emojiWords = new Set(state.emojiGroups.flatMap(g => g.emojis.filter((em, i) => g.words?.[i])))
    if (Array.isArray(data.emojiQuick)) state.emojiQuick = data.emojiQuick.filter(x => typeof x === 'string' && x)
  }
  function quickEmojis(all, n) {
    const allowed = new Set(all)
    const row = state.emojiQuick.filter(em => allowed.has(em))
    return (row.length ? row : all).slice(0, n)
  }
  // The faces in `all`, in the server's groups; a face the groups do not name lands in 其他 rather than vanishing.
  function emojiSections(all) {
    const allowed = new Set(all), placed = new Set()
    const sections = []
    const use = emojiUseCounts()
    const recent = all.filter(em => Number(use[em]) > 0).sort((a, b) => Number(use[b]) - Number(use[a])).slice(0, 8)  // newest first
    if (recent.length) sections.push({ name: t('panel.a.touch.recent'), emojis: recent, recent: true })
    for (const g of state.emojiGroups) {
      const list = g.emojis.filter(em => allowed.has(em) && !placed.has(em))
      list.forEach(em => placed.add(em))
      if (list.length) sections.push({ name: String(inPageLanguage({ ...(g.nameIn && typeof g.nameIn === 'object' ? g.nameIn : {}), fallback: g.name }) || ''), emojis: list })
    }
    const rest = all.filter(em => !placed.has(em))
    if (rest.length) sections.push({ name: t(sections.length ? 'panel.a.touch.other' : 'panel.a.touch.all'), emojis: rest })
    return sections
  }
  // One face button. `cls` is the picker's own button class, so the right-click menu keeps its keyboard highlight.
  function emojiButton(em, { cls = 'emoji-pick-btn', on = false, title, onPick, extra = {} }) {
    const art = emojiArtImg(em)
    return el('button', {
      type: 'button',
      class: `${cls}${isSticker(em) ? ' sticker' : ''}${art ? ' has-art' : ''}${art && isWordArt(em) ? ' word' : ''}`,
      'aria-pressed': String(on),
      'aria-label': emojiLabel(em),
      title: title || (on ? t('panel.a.touch.removeReaction', { emoji: emojiLabel(em) }) : emojiLabel(em)),
      ...(isSticker(em) ? { 'data-sticker': em } : {}),
      ...(art ? {} : { text: em }),
      ...extra,
      onclick: e => {
        e.stopPropagation()
        onPick(em, on)
      },
    }, art)
  }
  // The quick row (with the 更多 button when there is more) or, expanded, every face under its group title.
  function emojiPickerKids({ emojis, mineEmojiSet, expanded, quick = state.emojiQuick.length || 8, cls = 'emoji-pick-btn', titleFor, onPick, onExpand, extraFor }) {
    const make = em => {
      const on = Boolean(mineEmojiSet?.has(em))
      return emojiButton(em, { cls, on, title: titleFor?.(em, on), onPick, extra: extraFor?.(em) || {} })
    }
    if (!expanded) {
      const row = quickEmojis(emojis, quick)
      return [
        ...row.map(make),
        emojis.length > row.length ? el('button', {
          type: 'button',
          class: `${cls} more`,
          title: t('panel.a.touch.more'),
          'aria-label': t('panel.a.touch.more'),
          ...(extraFor?.(null) || {}),
          onclick: e => { e.stopPropagation(); onExpand() },
        }, icon('plus', 14)) : null,
      ]
    }
    // Faces sit in an eight-wide grid; word tags (and a 最近使用 that mixes both) flow in a row at their own widths.
    return emojiSections(emojis).flatMap(sec => [
      el('div', { class: 'emoji-sec-title', text: sec.name }),
      el('div', { class: sec.emojis.every(isWordArt) ? 'emoji-flow words' : sec.emojis.some(isWordArt) ? 'emoji-flow' : 'emoji-grid', role: 'group', 'aria-label': sec.name }, ...sec.emojis.map(make)),
    ])
  }
  // An expanded picker is tall: open it on whichever side of its button has room inside the scrolling message list.
  // Any picker, open or expanded, is also moved sideways to stay inside the list (the first row is wide on a phone).
  function placeEmojiPop(pop, { vertical = true } = {}) {
    requestAnimationFrame(() => {
      if (!pop.isConnected) return
      let box = pop.parentElement
      while (box && box !== document.body) {
        const oy = getComputedStyle(box).overflowY
        if (oy === 'auto' || oy === 'scroll') break
        box = box.parentElement
      }
      const area = (box && box !== document.body ? box : document.documentElement).getBoundingClientRect()
      const anchor = pop.parentElement.getBoundingClientRect()
      const need = pop.getBoundingClientRect().height + 8
      const below = Math.min(area.bottom, window.innerHeight) - anchor.bottom
      const above = anchor.top - Math.max(area.top, 0)
      if (vertical) {
        pop.classList.remove('up', 'down')
        pop.classList.add(below >= need || below >= above ? 'down' : 'up')
      }
      // Sideways too: on a narrow window a picker opened from the right edge would run past the list's left side.
      pop.style.transform = ''
      const r = pop.getBoundingClientRect()
      const left = Math.max(area.left, 0) + 4, right = Math.min(area.right, window.innerWidth) - 4
      const shift = r.left < left ? left - r.left : r.right > right ? Math.max(right - r.right, left - r.left) : 0
      if (shift) pop.style.transform = `translateX(${Math.round(shift)}px)`
    })
  }
  function emojiPop({ label, expanded, kids }) {
    const pop = el('div', { class: `emoji-picker-pop${expanded ? ' expanded' : ''}`, role: 'group', 'aria-label': label, onclick: e => e.stopPropagation() }, ...kids)
    placeEmojiPop(pop, { vertical: expanded })
    return pop
  }

  function renderEmojiMetaTool({ actKey, emojis, mineEmojiSet, onToggle }) {
    if (!Array.isArray(emojis) || !emojis.length) return null
    const pickerOpen = state.openEmojiPickerKey === actKey
    const expanded = pickerOpen && state.emojiExpandedKey === actKey
    return el('span', { class: 'emoji-tool-wrap' },
      el('button', {
        type: 'button',
        class: 'meta-link',
        'aria-expanded': String(pickerOpen),
        title: t('panel.a.touch.addReaction'),
        onclick: e => {
          e.stopPropagation()
          closeContextMenu()
          state.openAckEmojiKey = null
          state.emojiExpandedKey = null
          state.openEmojiPickerKey = pickerOpen ? null : actKey
          renderDetail()
        },
      }, icon('smile', 13), el('span', { text: t('panel.a.touch.reaction') })),
      pickerOpen ? emojiPop({
        label: t('panel.a.touch.pick'),
        expanded,
        kids: emojiPickerKids({
          emojis, mineEmojiSet, expanded,
          onPick: (em, on) => { state.openEmojiPickerKey = null; state.emojiExpandedKey = null; onToggle?.(em, on) },
          onExpand: () => { state.emojiExpandedKey = actKey; renderDetail() },
        }),
      }) : null)
  }

  function renderMessagePillsBlock(m, actKey, {
    showUrgent = false,
    showReceiptCount = false,
    groupId = '',
    canAck = false,
    ackBusy = false,
    onAck = null,
    canReact = false,
    emojis = [],
    onReact = null,
  } = {}) {
    const hasReceiptCount = Boolean(showReceiptCount && m.receipt && typeof m.receipt === 'object')
    const showAckCta = Boolean(canAck && onAck)
    const reactions = Array.isArray(m.reactions) ? m.reactions.filter(r => r && r.emoji && (r.count || 0) > 0) : []
    if (!showUrgent && !hasReceiptCount && !showAckCta && !reactions.length) return null

    const pills = []
    if (showUrgent) pills.push(el('span', { class: 'meta-pill urgent', text: t('panel.a.urgent') }))
    let sheetNode = null

    if (hasReceiptCount) {
      const rc = m.receipt
      const isOpen = state.openReceiptKey === actKey
      pills.push(el('button', {
        type: 'button',
        class: 'meta-pill receipt',
        'aria-expanded': String(isOpen),
        onclick: e => {
          e.stopPropagation()
          state.openReceiptKey = isOpen ? null : actKey
          renderDetail()
        },
      },
        el('span', { class: 'pill-prefix', text: t('panel.a.touch.ackPill') }),
        el('span', { text: `${rc.acked ?? 0}/${rc.total ?? 0}` })))

      if (isOpen) {
        const people = Array.isArray(rc.people) ? rc.people : []
        const humans = people.filter(p => p.by === 'human')
        const agentsOnly = people.filter(p => p.by === 'agent')
        const unseen = people.filter(p => !p.by)
        const buildGroupSection = (label, list, showTime) => el('div', { class: 'receipt-group' },
          el('div', { class: 'receipt-group-title' },
            el('span', { text: label }),
            el('span', { text: t('panel.a.touch.people', { count: list.length }) })),
          list.length
            ? el('div', { class: 'receipt-people' }, ...list.map(p => {
                const inf = groupId ? groupMemberInfo(groupId, p.id, p.name) : contactFor(p.id || `name:${p.name}`)
                return el('span', { class: 'receipt-person' },
                  avatar(inf.avatar, 18),
                  el('span', { text: p.name }),
                  showTime && p.at ? el('time', { text: when(p.at) }) : null)
              }))
            : el('div', { class: 'receipt-empty', text: t('panel.a.touch.none') }))
        sheetNode = el('div', { class: 'receipt-sheet', onclick: e => e.stopPropagation() },
          buildGroupSection(t('panel.a.touch.ackSection'), humans, true),
          buildGroupSection(t('panel.a.touch.agentRead'), agentsOnly, true),
          buildGroupSection(t('panel.a.touch.unseen'), unseen, false))
      }
    }

    if (showAckCta) {
      const ackEmojis = (canReact && Array.isArray(emojis) && onReact) ? emojis : []
      const ackPopOpen = ackEmojis.length > 0 && state.openAckEmojiKey === actKey && !ackBusy
      const hasEmojiTail = ackEmojis.length > 0 && !ackBusy
      pills.push(el('span', { class: 'ack-split-wrap' },
        el('span', { class: 'ack-split' },
          el('button', {
            type: 'button',
            class: `ack-split-main${hasEmojiTail ? '' : ' solo'}`,
            disabled: ackBusy,
            onclick: () => {
              state.openAckEmojiKey = null
              onAck()
            },
          }, icon('check', 12), el('span', { text: t(ackBusy ? 'panel.a.state.submitting' : 'panel.a.touch.ackButton') })),
          hasEmojiTail ? el('span', { class: 'ack-split-div', 'aria-hidden': 'true' }) : null,
          hasEmojiTail ? el('button', {
            type: 'button',
            class: 'ack-split-more',
            'aria-expanded': String(ackPopOpen),
            'aria-label': t('panel.a.touch.ackReactLabel'),
            title: t('panel.a.touch.ackReactTitle'),
            onclick: e => {
              e.stopPropagation()
              closeContextMenu()
              state.openEmojiPickerKey = null
              state.emojiExpandedKey = null
              state.openAckEmojiKey = ackPopOpen ? null : actKey
              renderDetail()
            },
          }, icon('smile', 12)) : null),
        ackPopOpen ? emojiPop({
          label: t('panel.a.touch.ackPick'),
          expanded: state.emojiExpandedKey === `ack:${actKey}`,
          kids: emojiPickerKids({
            emojis: ackEmojis,
            expanded: state.emojiExpandedKey === `ack:${actKey}`,
            titleFor: em => t('panel.a.touch.ackWith', { emoji: emojiLabel(em) }),
            onPick: em => { state.openAckEmojiKey = null; state.emojiExpandedKey = null; onReact(em, false) },
            onExpand: () => { state.emojiExpandedKey = `ack:${actKey}`; renderDetail() },
          }),
        }) : null))
    }

    for (const r of reactions) {
      const whoList = (Array.isArray(r.people) ? r.people : []).map(p => p.by === 'agent' ? t('panel.a.contact.agentOf', { name: p.name }) : p.name)
      // Who put it on and what it says: 「赵六、王五：收到」, so a face reads the same to everyone.
      const whoText = whoList.length ? t('panel.a.touch.who', { names: fmt.list(whoList, { style: 'narrow' }), emoji: emojiLabel(r.emoji) }) : ''
      const rKey = `${actKey}:${r.emoji}`
      const rOpen = state.openReactionKey === rKey
      // A face no picker offers any more can still be taken off by whoever put it on; nobody new joins it.
      const canToggleEmoji = Boolean(canReact && onReact && (!emojis.length || emojis.includes(r.emoji) || r.mine))

      pills.push(el('span', { class: `react-pill-wrap${rOpen ? ' open' : ''}` },
        el('button', {
          type: 'button',
          class: `meta-pill react${r.mine ? ' mine' : ''}`,
          title: whoText,
          onclick: e => {
            e.stopPropagation()
            state.openReactionKey = rOpen ? null : rKey
            renderDetail()
          },
        },
          emojiArtImg(r.emoji, 'react-art') || el('span', { ...(isSticker(r.emoji) ? { class: 'react-text', 'data-sticker': r.emoji } : {}), text: r.emoji }),
          el('span', { text: String(r.count) })),
        (whoText || canToggleEmoji) ? el('div', { class: 'react-who-pop', onclick: e => e.stopPropagation() },
          whoText ? el('span', { class: 'react-who-names', text: whoText }) : null,
          canToggleEmoji ? el('button', {
            type: 'button',
            class: 'react-who-toggle',
            text: t(r.mine ? 'common.action.cancel' : 'panel.a.touch.metoo'),
            onclick: () => { state.openReactionKey = null; onReact(r.emoji, Boolean(r.mine)) },
          }) : null) : null))
    }

    return el('div', { class: 'msg-pill-block' },
      el('div', { class: 'msg-pill-row' }, ...pills),
      sheetNode)
  }
