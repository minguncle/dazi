
  // ---- Smart Altruistic Layer Parser (`Quote` + `Human Summary` + `给你的 AI 看`) ----
  function parseMessageLayers(raw) {
    let text = String(raw || '')
    let quoteWho = '', quoteText = ''
    const applyQuoteLines = block => {
      const lines = block.split(/\r?\n/).map(l => l.replace(/^>[ \t]?/, '').trim()).filter(Boolean)
      const first = lines[0] || ''
      const colon = /^([^：:\n]{1,20})[：:]\s*(.+)$/.exec(first)
      if (colon) {
        quoteWho = colon[1]
        quoteText = [colon[2], ...lines.slice(1)].join(' ')
      } else {
        quoteWho = t('panel.a.quote.fallback')
        quoteText = lines.join(' ')
      }
    }
    const qMatch = /^((?:>[ \t]?[^\r\n]*\r?\n)+)\r?\n([\s\S]*)$/.exec(text)
    if (qMatch) {
      applyQuoteLines(qMatch[1])
      text = qMatch[2].trim()
    } else {
      const qOnly = /^((?:>[ \t]?[^\r\n]+(?:\r?\n|$))+)$/.exec(text.trim())
      if (qOnly) {
        applyQuoteLines(qOnly[1])
        text = ''
      }
    }
    let humanBody = text, aiContext = ''
    // The line that opens the part written for the reader's Agent: the Skill teaches 「—— 背景（给你的 AI 看）——」 in
    // Chinese and "—— Background (for your AI) ——" in English, and either is read whatever the page is in. Agents write
    // it with dashes around it or without (「背景（给你的 AI 看）：」「【背景，给你的 AI 看】」「【给 AI 的背景】」,
    // "Background (for your AI):", "**Background for your agent**"), sometimes with the text right after it on the same
    // line. Without the dashes the line has to say who it is for and end in a bracket, a colon or the line itself, so
    // that a paragraph which merely starts with 背景 or Background stays in the body.
    const aiSep = [
      /\n+\s*(?:——+|---+)\s*背景[^\n]*(?:——+|---+|）|\))?\s*\n+([\s\S]+)$/,
      /\n+\s*(?:——+|---+)\s*Background\b[^\n]*?(?:——+|---+|\))?\s*\n+([\s\S]+)$/i,
      /\n+[ \t]*[#*[(>]*[ \t]*Background[ \t([,:–—-]*(?:for|to) (?:your|the) (?:AI|agent)(?:[^\n)\]:]{0,12}[)\]])?[*—\- \t]*(?:[：:][ \t]*\n*|\n+)([\s\S]+)$/i,
      /\n+[ \t]*[#*【\[>]*[ \t]*背景[ \t（(，,：:]*给[^\n]{0,4}(?:AI|[Aa]gent)[^\n]{0,3}看(?:[^\n）)】\]：:]{0,12}[）)】\]])?[*—\- \t]*(?:[：:][ \t]*\n*|\n+)([\s\S]+)$/,
      /\n+[ \t]*[#*>]*[ \t]*(?:[【\[（(]给[^\n]{0,4}(?:AI|[Aa]gent)[^\n]{0,3}的背景[】\]）)][* \t]*[：:]?|给[^\n]{0,4}(?:AI|[Aa]gent)[^\n]{0,3}的背景[* \t]*[：:])[ \t]*\n*([\s\S]+)$/,
    ].map(rule => rule.exec(text)).filter(hit => hit && hit.index > 0).sort((a, b) => a.index - b.index)[0]
    if (aiSep) {
      humanBody = text.slice(0, aiSep.index).trim()
      aiContext = aiSep[1].trim()
    }
    return { quoteWho, quoteText, humanBody, aiContext }
  }

  const plainSnippet = (raw, maxLen = 72) => {
    const { humanBody } = parseMessageLayers(raw)
    const clean = chatPlain(humanBody)
    return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean
  }

  function splitTrailingUrlPunct(rawUrl) {
    let url = rawUrl
    let trail = ''
    const countChar = (s, ch) => {
      let n = 0
      for (let i = 0; i < s.length; i++) if (s[i] === ch) n++
      return n
    }
    while (url.length > 8) {
      const last = url[url.length - 1]
      if ('。，、；：！？）》】」』”’.,;:!?\'"'.includes(last)) {
        trail = last + trail
        url = url.slice(0, -1)
        continue
      }
      if (last === ')' && countChar(url, ')') > countChar(url, '(')) {
        trail = last + trail
        url = url.slice(0, -1)
        continue
      }
      if (last === ']' && countChar(url, ']') > countChar(url, '[')) {
        trail = last + trail
        url = url.slice(0, -1)
        continue
      }
      break
    }
    return { url, trail }
  }

  // Words that name everyone in a group, as the people who wrote them put them (the composer puts in its own language's).
  const ALL_MENTION_WORDS = new Set(['所有人', '全体成员', 'everyone'])
  // What an @ takes when no known name starts there: a run of characters up to a space or a punctuation mark.
  const MENTION_RUN = '[^\\s@，,。：:；;！!？?\\n]'
  // Names with a space in them (Mia Chen) that an @ may stand for: the people the text is known to name (a group
  // message's mentions), the person reading, and the members of the groups the page has loaded. The longest first, so
  // that "@Mia Chen Li" is not cut at "Mia Chen".
  function spacedNames(names = []) {
    const found = new Set()
    const add = name => { const s = String(name ?? '').trim(); if (/\s/.test(s)) found.add(s) }
    for (const name of names || []) add(typeof name === 'string' ? name : name?.name)
    add(state.me?.name)
    for (const detail of state.groupDetails.values()) for (const member of detail?.members || []) add(member?.name)
    return [...found].sort((a, b) => b.length - a.length)
  }
  // The name an @ at `at` stands for, and where it ends: a known name with a space in it when the words there are that
  // name (followed by nothing that makes it a longer word), with whatever is joined to it as the pattern would take it
  // (Mia Chen的Codex, Mia Chen's); otherwise what the pattern took.
  function mentionAt(str, at, taken, names) {
    const from = at + 1
    const name = spacedNames(names).find(candidate => str.startsWith(candidate, from) && !/[A-Za-z0-9_-]/.test(str[from + candidate.length] || ''))
    if (!name) return { who: taken, end: from + taken.length }
    const joined = new RegExp(`^${MENTION_RUN}{0,18}`).exec(str.slice(from + name.length))[0]
    return { who: name + joined, end: from + name.length + joined.length }
  }
  // `names`: the people this text is known to name (a group message's mentions), so that "@Mia Chen" stays one name.
  function renderRichBodyNodes(text, names = []) {
    const str = String(text || '')
    const nodes = []
    // A link ends where the Chinese begins: people write 「见 https://a.com/x。接着说」 with no space after it.
    const regex = new RegExp(`(https?:\\/\\/[^\\s<>"'\`\\u0080-\\uffff]+)|@(${MENTION_RUN}{1,18})`, 'g')
    let last = 0, match
    while ((match = regex.exec(str)) !== null) {
      if (match[1]) {
        if (match.index > last) nodes.push(document.createTextNode(str.slice(last, match.index)))
        const { url, trail } = splitTrailingUrlPunct(match[1])
        let validHttp = false
        try {
          const parsed = new URL(url)
          validHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:'
        } catch { /* invalid url */ }
        if (validHttp) {
          nodes.push(el('a', {
            class: 'body-link',
            href: url,
            target: '_blank',
            rel: 'noopener noreferrer',
            text: url,
            onclick: e => e.stopPropagation(),
          }))
          if (trail) nodes.push(document.createTextNode(trail))
        } else {
          nodes.push(document.createTextNode(match[1]))
        }
        last = match.index + match[0].length
        continue
      }
      const prevChar = match.index > 0 ? str[match.index - 1] : ''
      if (prevChar && /[a-zA-Z0-9._-]/.test(prevChar)) continue
      if (match.index > last) nodes.push(document.createTextNode(str.slice(last, match.index)))
      let { who, end } = mentionAt(str, match.index, match[2], names)
      regex.lastIndex = end
      // An Agent named the English way (@Dana's Codex): the Agent's name after the space belongs to the same chip.
      const agentAfter = /'s$/.test(who) ? Object.values(AGENT_SHORT).find(short => str.startsWith(` ${short}`, end) && !/[\w-]/.test(str[end + short.length + 1] || '')) : ''
      if (agentAfter) { who = `${who} ${agentAfter}`; end += agentAfter.length + 1; regex.lastIndex = end }
      const owner = agentAfter ? who.slice(0, -(agentAfter.length + 3)) : ''
      const isMe = Boolean((state.me?.name && (who === state.me.name || who.startsWith(`${state.me.name}的`) || owner === state.me.name)) || ALL_MENTION_WORDS.has(who.toLowerCase()))
      nodes.push(el('span', { class: `mention-chip${isMe ? ' me' : ''}`, text: `@${who}` }))
      last = end
    }
    if (last < str.length) nodes.push(document.createTextNode(str.slice(last)))
    return nodes.length ? nodes : [document.createTextNode(str)]
  }

  // ---- Rich text: a small, safe part of Markdown, built as nodes (never as HTML) ----
  // Every message reads this way: **加粗**、`代码`、[文字](https://…)、~~删除线~~、列表、引用、代码块、
  // 小标题、分隔线、`![说明](file:<文件编号>)` 一张随消息发来的图，和写成 [[文字 -> 链接或要 AI 做的事]] 的按钮。
  // A line break stays a line break, as in a chat. A message with none of the block forms is drawn inline, the way
  // messages always were, so plain words look as before. The rules for buttons are server/rich-message.mjs's
  // parseInlineButtons; the two are kept the same by hand.
  const INLINE_BUTTON_MAX = 5
  const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
  // A link the page opens: http or https, one that parses, no name or password before the host, at most 2048
  // characters counted the way the server counts them. Anything else is not drawn as a link (answers '').
  function safeHttpUrl(value) {
    const str = String(value ?? '').trim()
    if (!str || CONTROL_CHARS.test(str) || [...str].length > 2048 || !/^https?:\/\//i.test(str)) return ''
    try { const u = new URL(str); return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password ? str : '' } catch { return '' }
  }
  function inlineButtons(text) {
    const str = String(text || ''), found = []
    // The same pattern as the server's parseInlineButtons, so both find the same buttons in the same words.
    const re = /\[\[([^\[\]\n]*?)\s*(?:->|→)\s*((?:(?!\]\])[^\n])*)\]\]/g
    let m
    while (found.length < INLINE_BUTTON_MAX && (m = re.exec(str)) !== null) {
      const label = m[1].trim(), target = m[2].trim()
      if (!label || [...label].length > 20 || !target || CONTROL_CHARS.test(label + target)) continue
      if (/^https?:\/\//i.test(target)) {
        const url = safeHttpUrl(target)
        if (url) found.push({ text: label, action: 'link', url, index: m.index, length: m[0].length })
      } else if ([...target].length <= 1000) {
        found.push({ text: label, action: 'ai', prompt: target, index: m.index, length: m[0].length })
      }
    }
    return found
  }
  // The words without their marks, for a one-line preview (the list, a quote, a toast): a button reads 【文字】.
  function chatPlain(text) {
    let s = String(text || '')
    for (const b of inlineButtons(s).reverse()) s = `${s.slice(0, b.index)}【${b.text}】${s.slice(b.index + b.length)}`
    return s.replace(/^\s*```([^`\n]+)```\s*$/gm, '$1').replace(/^```.*$/gm, '').replace(/^#{1,4}\s+/gm, '').replace(/^>\s?/gm, '')
      .replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, () => t('panel.a.rich.imageTag')).replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1')
      .replace(/\*\*([^*\n]+?)\*\*/g, '$1').replace(/__([^_\n]+?)__/g, '$1').replace(/~~([^~\n]+?)~~/g, '$1').replace(/`([^`\n]+)`/g, '$1')
      .replace(/\\([*_`\[\]#\\~])/g, '$1').replace(/\s+/g, ' ').trim()
  }
  const CHAT_IMAGE_LINE = /^!\[([^\]\n]*)\]\(file:([0-9a-f]{32})\)\s*$/
  // The images a message's words actually render in place (skipping fenced code blocks); the list of attachments under it leaves only those out.
  const inlineImageIds = text => {
    const out = new Set()
    let inFence = false
    for (const line of String(text || '').split(/\r?\n/)) {
      if (/^\s*```/.test(line)) { inFence = !inFence; continue }
      if (inFence) continue
      const hit = CHAT_IMAGE_LINE.exec(line.trim())
      if (hit) out.add(hit[2])
    }
    return out
  }

  function renderChatButton(b, ctx) {
    if (b.action === 'link') {
      return el('a', { class: 'chat-btn', href: b.url, target: '_blank', rel: 'noopener noreferrer', title: b.url, onclick: e => e.stopPropagation() },
        el('span', { text: b.text }), icon('external', 12))
    }
    // An AI button is the reader's to press: it hands the message, with these words, to their own assistant.
    const usable = typeof ctx.onAi === 'function'
    return el('button', {
      type: 'button', class: 'chat-btn ai', title: usable ? t('panel.a.rich.aiButtonTitle', { prompt: b.prompt }) : t('panel.a.rich.aiButtonOther'),
      ...(usable ? {} : { disabled: true }),
      onclick: e => { e.stopPropagation(); if (usable) ctx.onAi(b.prompt, e.currentTarget) },
    }, icon('spark', 12), el('span', { text: b.text }))
  }

  // Inline marks inside one piece of text with no buttons in it; what is left goes to the links-and-names drawing.
  function renderChatMarks(text, ctx) {
    const str = String(text || ''), out = []
    const re = /(`[^`\n]+`)|(!\[([^\]\n]*)\]\(file:([0-9a-f]{32})\))|(\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\))|(\*\*([^*\n]+?)\*\*)|(__([^_\n]+?)__)|(~~([^~\n]+?)~~)|(\\([*_`\[\]#\\~]))/g
    let last = 0, m
    while ((m = re.exec(str)) !== null) {
      if (m.index > last) out.push(...renderRichBodyNodes(str.slice(last, m.index), ctx.names))
      if (m[1]) out.push(el('code', { class: 'chat-code', text: m[1].slice(1, -1) }))
      else if (m[2]) {
        const att = (ctx.attachments || []).find(a => a?.fileId === m[4])
        out.push(att ? el('button', { type: 'button', class: 'chat-img-chip', onclick: e => { e.stopPropagation(); openImageLightbox({ messageId: ctx.messageId, fileId: att.fileId, fileName: att.fileName || m[3] || t('panel.a.rich.image'), fileSize: att.fileSize, isGroup: Boolean(ctx.isGroup), groupId: ctx.groupId || '' }) } }, icon('image', 12), el('span', { text: m[3] || t('panel.a.rich.image') }))
          : document.createTextNode(m[3] ? t('panel.a.rich.imageTagNamed', { name: m[3] }) : t('panel.a.rich.imageTag')))
      } else if (m[5]) {
        // A link that fails the check stays as the words that were written.
        const url = safeHttpUrl(m[7])
        out.push(url ? el('a', { class: 'body-link', href: url, target: '_blank', rel: 'noopener noreferrer', text: m[6], onclick: e => e.stopPropagation() }) : document.createTextNode(m[0]))
      } else if (m[8]) out.push(el('strong', {}, ...renderChatMarks(m[9], ctx)))
      else if (m[10]) out.push(el('strong', {}, ...renderChatMarks(m[11], ctx)))
      else if (m[12]) out.push(el('s', {}, ...renderChatMarks(m[13], ctx)))
      else if (m[14]) out.push(document.createTextNode(m[15]))
      last = m.index + m[0].length
    }
    if (last < str.length) out.push(...renderRichBodyNodes(str.slice(last), ctx.names))
    return out
  }

  function renderChatInline(text, ctx = {}) {
    const str = String(text || ''), out = []
    let last = 0
    for (const b of inlineButtons(str)) {
      if (b.index > last) out.push(...renderChatMarks(str.slice(last, b.index), ctx))
      out.push(renderChatButton(b, ctx))
      last = b.index + b.length
    }
    if (last < str.length) out.push(...renderChatMarks(str.slice(last), ctx))
    return out.length ? out : [document.createTextNode(str)]
  }

  const CHAT_BLOCK = /^(?:#{1,4}\s|```|>\s?|(?:---+|\*\*\*+)\s*$|\s*[-*+]\s+|\s*\d+[.)]\s+)/
  // ctx: { messageId, attachments, isGroup, groupId, onAi(prompt, anchor), names (the people the words are known to
  // name: a group message's mentions) }. Answers the one element to put where the words go.
  function renderChatBody(text, ctx = {}) {
    const raw = String(text || '').replace(/\r\n?/g, '\n')
    const lines = raw.split('\n')
    const isBlock = line => CHAT_BLOCK.test(line) || CHAT_IMAGE_LINE.test(line.trim())
    if (!lines.some(isBlock)) return el('div', { class: 'msg-body' }, ...renderChatInline(raw, ctx))
    const wrap = el('div', { class: 'msg-body chat-md' })
    let i = 0
    while (i < lines.length) {
      const line = lines[i]
      if (!line.trim()) { i++; continue }
      // A code block opened and closed on one line keeps its words.
      const oneLineCode = /^```([^`\n]+)```$/.exec(line.trim())
      if (oneLineCode) { wrap.append(el('pre', { class: 'chat-pre', text: oneLineCode[1] })); i++; continue }
      if (/^```/.test(line.trim())) {
        const code = []
        i++
        while (i < lines.length && !/^```/.test(lines[i].trim())) code.push(lines[i++])
        if (i < lines.length) i++
        wrap.append(el('pre', { class: 'chat-pre', text: code.join('\n') }))
        continue
      }
      const image = CHAT_IMAGE_LINE.exec(line.trim())
      if (image) {
        const att = (ctx.attachments || []).find(a => a?.fileId === image[2])
        wrap.append(att && isImageAttachment(att) ? renderImageGallery(ctx.messageId, [att], { isGroup: Boolean(ctx.isGroup), groupId: ctx.groupId || '' })
          : el('p', { text: image[1] ? t('panel.a.rich.imageTagNamed', { name: image[1] }) : t('panel.a.rich.imageTag') }))
        i++
        continue
      }
      const heading = /^(#{1,4})\s+(.+)$/.exec(line)
      if (heading) {
        wrap.append(el('div', { class: `chat-h chat-h${heading[1].length}`, role: 'heading', 'aria-level': String(Math.min(6, heading[1].length + 2)) }, ...renderChatInline(heading[2].trim(), ctx)))
        i++
        continue
      }
      if (/^(?:---+|\*\*\*+)\s*$/.test(line.trim())) { wrap.append(el('hr', { class: 'chat-hr' })); i++; continue }
      if (/^>\s?/.test(line)) {
        const quoted = []
        while (i < lines.length && /^>\s?/.test(lines[i])) quoted.push(lines[i++].replace(/^>\s?/, ''))
        wrap.append(el('blockquote', { class: 'chat-quote' }, ...renderChatInline(quoted.join('\n'), ctx)))
        continue
      }
      const listKind = /^\s*[-*+]\s+/.test(line) ? 'ul' : /^\s*\d+[.)]\s+/.test(line) ? 'ol' : ''
      if (listKind) {
        const item = listKind === 'ul' ? /^\s*[-*+]\s+/ : /^\s*\d+[.)]\s+/
        const start = listKind === 'ol' ? Number(/^\s*(\d+)/.exec(line)[1]) : 1
        const list = el(listKind, { class: 'chat-list', ...(listKind === 'ol' && start !== 1 ? { start: String(start) } : {}) })
        while (i < lines.length && item.test(lines[i])) list.append(el('li', {}, ...renderChatInline(lines[i++].replace(item, ''), ctx)))
        wrap.append(list)
        continue
      }
      const para = []
      while (i < lines.length && lines[i].trim() && !isBlock(lines[i])) para.push(lines[i++])
      wrap.append(el('p', {}, ...renderChatInline(para.join('\n'), ctx)))
    }
    return wrap
  }

  // ---- Cards: what an app, a webhook bot or someone's AI sends as a card (server/rich-message.mjs checks the shape) ----
  // A header band in the card's colour, then each part in order: words (rich text), fields in a grid, a picture sent
  // with the message, a rule, buttons, a small note. Anything the page does not know is left out; the message's words
  // (the card as text) are what an older page shows instead.
  // The page allows no inline styles (its CSP), so a card's colour is a name the stylesheet knows.
  const CARD_TINTS = ['blue', 'teal', 'green', 'orange', 'red', 'purple', 'grey']
  const cardImageIds = card => new Set((card?.elements || []).filter(e => e?.type === 'image' && e.fileId).map(e => e.fileId))
  // What is typed into a card's inputs is kept by message, so that the page drawing itself again loses nothing.
  const cardFormOf = messageId => {
    let form = state.cardForms.get(messageId)
    if (!form) { form = {}; state.cardForms.set(messageId, form) }
    return form
  }
  const cardInputs = card => (card?.elements || []).filter(e => e && (e.type === 'input' || e.type === 'select'))
  // An AI button on a card with inputs hands over what was filled in along with the button's own words.
  function withCardForm(card, messageId, prompt) {
    const form = state.cardForms.get(messageId) || {}
    const filled = cardInputs(card).map(e => {
      const value = String(form[e.name] ?? '').trim()
      const shown = e.type === 'select' ? (e.options || []).find(o => o.value === value)?.label || '' : value
      return shown ? `- ${t('panel.a.card.field', { label: e.label, value: shown })}` : ''
    }).filter(Boolean)
    return filled.length ? `${prompt}\n\n${t('panel.a.card.filled')}\n${filled.join('\n')}` : prompt
  }
  // A picture an app or a bot put on its card: fetched with this page's own session, shown from memory.
  function renderCardImage(messageId, part) {
    const key = `${messageId}:${part.fileId}`, box = el('div', { class: 'msg-card-image' })
    const show = url => box.replaceChildren(el('img', { src: url, alt: part.alt || t('panel.a.rich.image'), title: part.alt || '' }))
    const cached = state.cardImageUrls.get(key)
    if (typeof cached === 'string') { show(cached); return box }
    box.append(el('p', { class: 'msg-card-note', text: part.alt ? t('panel.a.rich.imageTagNamed', { name: part.alt }) : t('panel.a.rich.imageTag') }))
    if (!String(messageId || '').startsWith('local-')) {
      // One fetch for a picture however often the page is drawn again while it loads; the oldest are let go past 60.
      const loading = cached || api(`messages/${encodeURIComponent(messageId)}/card-images/${encodeURIComponent(part.fileId)}`, { raw: true })
        .then(res => res.blob()).then(blob => {
          const url = URL.createObjectURL(blob)
          state.cardImageUrls.set(key, url)
          for (const [old, kept] of state.cardImageUrls) {
            if (state.cardImageUrls.size <= 60) break
            if (old !== key && typeof kept === 'string') { URL.revokeObjectURL(kept); state.cardImageUrls.delete(old) }
          }
          return url
        })
      if (!cached) { state.cardImageUrls.set(key, loading); loading.catch(() => state.cardImageUrls.delete(key)) }
      loading.then(show).catch(() => {})
    }
    return box
  }
  // A press of a button that calls the card's app back. What is filled in goes along; the app's line is shown, and the
  // card it answers with takes this one's place.
  function pressCardButton(m, card, element, button, { groupId = '' } = {}) {
    if (state.cardBusy.has(m.id)) return
    const form = {}, typed = state.cardForms.get(m.id) || {}
    for (const input of cardInputs(card)) {
      const value = String(typed[input.name] ?? '').trim()
      if (!value && input.required) { toast(t('panel.a.card.required', { label: input.label }), 'warn'); return }
      if (value) form[input.name] = value
    }
    guard(async () => {
      state.cardBusy.add(m.id); renderDetail()
      let out
      try {
        out = await api(`messages/${encodeURIComponent(m.id)}/card-action`, { method: 'POST', body: { element, button, form, text: card.elements?.[element]?.buttons?.[button]?.text } })
      } catch (error) {
        if (error?.code !== 'PANEL_SIGN_IN_NEEDED') throw error
        // This page was opened with a link from the Skill. Pressing an app's button is the person's own act, so they
        // sign in once; what they typed into the card is kept for when they are back.
        try { sessionStorage.setItem(CARD_FORMS_KEY, JSON.stringify({ user: state.me?.id, message: m.id, form: state.cardForms.get(m.id) || {} })) } catch { /* typed again */ }
        toast(t('panel.a.card.signIn'), 'warn')
        // The session kept here is the one that was refused: with it gone, the sign-in page asks, and does not send
        // the person straight back with the same session (the desktop client keeps it across restarts).
        setTimeout(() => { dropSession(); location.assign(signInPage()) }, 1200)
        return
      } finally {
        state.cardBusy.delete(m.id)
        renderDetail()
      }
      if (out?.toast?.text) toast(out.toast.text, out.toast.type === 'error' ? 'warn' : '')
      if (out?.message) {
        // A new card starts with empty inputs; the same card keeps what was typed.
        if (JSON.stringify(out.message.card) !== JSON.stringify(card)) state.cardForms.delete(m.id)
        if (groupId) recordGroupMutation(groupId, out.message); else updateDmMessageInState(out.message)
      }
      renderList(); renderDetail()
    })()
  }

  function renderCard(card, ctx = {}) {
    const tint = CARD_TINTS.includes(card?.header?.color) ? card.header.color : 'blue'
    const node = el('div', { class: 'msg-card', 'data-tint': tint })
    if (card?.header?.title) {
      node.append(el('div', { class: 'msg-card-head' },
        el('div', { class: 'msg-card-title', text: card.header.title }),
        card.header.subtitle ? el('div', { class: 'msg-card-sub', text: card.header.subtitle }) : null))
    }
    const body = el('div', { class: 'msg-card-body' })
    const elements = card?.elements || [], busy = state.cardBusy.has(ctx.messageId), fillable = typeof ctx.onCallback === 'function' || typeof ctx.onAi === 'function'
    for (let index = 0; index < elements.length; index++) {
      const part = elements[index]
      if (!part || typeof part !== 'object') continue
      if (part.type === 'markdown') body.append(renderChatBody(part.text, ctx))
      else if (part.type === 'fields') {
        body.append(el('div', { class: 'msg-card-fields' }, ...(part.fields || []).map(f => el('div', { class: 'msg-card-field' },
          el('span', { class: 'msg-card-label', text: f.label }), el('span', { class: 'msg-card-value', text: f.value })))))
      } else if (part.type === 'image') {
        const att = (ctx.attachments || []).find(a => a?.fileId === part.fileId)
        if (att) body.append(renderImageGallery(ctx.messageId, [{ ...att, title: part.alt || att.title }], { isGroup: Boolean(ctx.isGroup), groupId: ctx.groupId || '' }))
        else if (ctx.machine) body.append(renderCardImage(ctx.messageId, part))
        else body.append(el('p', { class: 'msg-card-note', text: part.alt ? t('panel.a.rich.imageTagNamed', { name: part.alt }) : t('panel.a.rich.imageTag') }))
      } else if (part.type === 'divider') body.append(el('hr', { class: 'msg-card-hr' }))
      else if (part.type === 'note') body.append(el('p', { class: 'msg-card-note', text: part.text }))
      else if (part.type === 'actions') {
        body.append(el('div', { class: 'msg-card-actions' }, ...(part.buttons || []).map((b, buttonIndex) => {
          const style = ['primary', 'danger'].includes(b.style) ? ` ${b.style}` : ''
          // The server checked the card; the page checks the link again before it opens anything.
          const url = b.action === 'link' ? safeHttpUrl(b.url) : ''
          if (url) {
            return el('a', { class: `card-btn${style}`, href: url, target: '_blank', rel: 'noopener noreferrer', title: url, onclick: e => e.stopPropagation() }, el('span', { text: b.text }), icon('external', 12))
          }
          if (b.action === 'ai') {
            const usable = typeof ctx.onAi === 'function'
            return el('button', { type: 'button', class: `card-btn ai${style}`, title: usable ? t('panel.a.rich.aiButtonTitle', { prompt: b.prompt }) : t('panel.a.rich.aiButtonOther'), ...(usable ? {} : { disabled: true }),
              onclick: e => { e.stopPropagation(); if (usable) ctx.onAi(withCardForm(card, ctx.messageId, b.prompt), e.currentTarget) } }, icon('spark', 12), el('span', { text: b.text }))
          }
          // A button that calls back the app that sent the card: whoever received the card presses it, here.
          const usable = typeof ctx.onCallback === 'function'
          return el('button', { type: 'button', class: `card-btn${style}`, ...(usable && !busy ? {} : { disabled: true }), title: usable ? '' : t('panel.a.card.callbackOther'),
            onclick: e => { e.stopPropagation(); if (usable) ctx.onCallback(index, buttonIndex) } }, el('span', { text: busy ? `${b.text}…` : b.text }))
        })))
      } else if (part.type === 'input' || part.type === 'select') {
        const form = cardFormOf(ctx.messageId), common = { 'aria-label': part.label, ...(fillable && !busy ? {} : { disabled: true }) }
        let field
        if (part.type === 'select') {
          field = el('select', common, el('option', { value: '', text: part.placeholder || t('panel.a.card.choose') }), ...(part.options || []).map(o => el('option', { value: o.value, text: o.label })))
          field.value = form[part.name] ?? ''
          field.addEventListener('change', () => { form[part.name] = field.value })
        } else {
          field = el(part.multiline ? 'textarea' : 'input', { ...common, ...(part.multiline ? {} : { type: 'text' }), maxlength: String(part.maxLength || 500), placeholder: part.placeholder || '' })
          field.value = form[part.name] ?? ''
          field.addEventListener('input', () => { form[part.name] = field.value })
        }
        field.addEventListener('click', e => e.stopPropagation())
        body.append(el('label', { class: 'msg-card-input' }, el('span', {}, document.createTextNode(part.label), part.required ? el('em', { text: '*' }) : null), field))
      }
    }
    if (body.childNodes.length) node.append(body)
    return node
  }

  const isIncoming = m => !m.mine || Boolean(m.toSelf)
  const dmConvId = m => m.toSelf ? 'self' : (m.mine ? (m.toId || `name:${m.to}`) : (m.fromId || `name:${m.from}`))
  // A message to oneself comes back in both the inbox and what was sent: it is shown once.
  const allDmMessages = () => [...state.inbox, ...state.sent, ...state.pendingSent].filter((m, i, rows) => rows.findIndex(x => x.id === m.id) === i)

  // An Agent its person never named goes by the person's name: 王小明的 Agent, Mia's agent (panel.a.contact.agentOf, the
  // same words the server names it with). The server says which names are the person's own (named); a server from
  // before does not, and a card fetched before a change of language is in the other language, so the default is known
  // in every language, whatever its case.
  const isDefaultAgentName = (name, personName) => Boolean(personName) && I18N.locales.some(lang => String(name || '').trim().toLowerCase() === I18N.tl(lang, 'panel.a.contact.agentOf', { name: personName }).toLowerCase())
  // The card's own name, to show beside its person's: none when it is that default or the person's name itself.
  const agentOwnName = (card, personName) => {
    const name = String(card?.name || '').trim()
    return !name || name === personName || card?.named === false || isDefaultAgentName(name, personName) ? '' : name
  }

  function contactFor(id) {
    if (id === 'self') {
      return { id: 'self', realName: t('panel.a.contact.self'), shown: t('panel.a.contact.self'), agentTag: '', avatar: state.myAgent?.avatar || 'lead', bio: t('panel.a.contact.selfBio'), clients: state.myAgent?.clients || [] }
    }
    const sample = allDmMessages().find(m => dmConvId(m) === id)
    // An app writing to this person: its name, its picture, and the line it was given; nobody to reply to here.
    if (nonPersonId(id)) {
      if (sample) rememberSender(sample)
      const card = senderCards.get(id) || {}
      const name = card.name || sample?.from || t('panel.a.contact.app')
      return { id, realName: name, shown: name, agentTag: '', avatar: id, bio: card.description || '', clients: [], kind: card.kind || 'app' }
    }
    const realName = sample ? (sample.mine ? sample.to : sample.from) : (state.directory?.departments?.flatMap(d => d.members || []).find(p => p.id === id)?.name || id.replace(/^name:/, ''))
    const card = state.agents[id] || { name: '', avatar: 'engineer', bio: '', clients: [] }
    const agentTag = agentOwnName(card, realName)
    // unnamed: nobody's name is known for it, and the word shown is the plain 同事 (Colleague).
    return { id, realName: realName || t('panel.a.contact.colleague'), shown: agentTag || realName || t('panel.a.contact.colleague'), agentTag, avatar: card.avatar || 'engineer', bio: card.bio || '', clients: card.clients || [], unnamed: !realName }
  }

  function groupMemberInfo(groupId, userId, fallbackName = '') {
    if (userId && userId === state.me?.id) {
      const myTitle = agentOwnName(state.myAgent, state.me.name)
      return {
        id: userId,
        realName: state.me.name,
        shown: myTitle || state.me.name,
        agentTag: myTitle,
        avatar: state.myAgent?.avatar || 'lead',
        bio: state.myAgent?.bio || '',
        clients: state.myAgent?.clients || [],
      }
    }
    const mem = groupId ? state.groupDetails.get(groupId)?.members?.find(x => x.id === userId) : null
    if (mem) {
      const realName = mem.name || fallbackName || t('panel.a.contact.colleague')
      const ag = mem.agent || {}
      const agentTag = agentOwnName(ag, realName)
      return {
        id: mem.id,
        realName,
        shown: agentTag || realName,
        agentTag,
        avatar: ag.avatar || 'engineer',
        bio: ag.bio || '',
        clients: ag.clients || [],
        role: mem.role,
      }
    }
    const baseContact = contactFor(userId || `name:${fallbackName}`)
    // Whoever is not in the group now (someone who has left, Dazi itself) is not in the address book either: the name
    // the message carries for them is the one to show, never their id.
    if (fallbackName && (baseContact.unnamed || baseContact.realName === userId)) {
      return { ...baseContact, realName: fallbackName, shown: baseContact.agentTag || fallbackName }
    }
    return baseContact
  }

  const TERMINAL_DM_STATES = new Set(['done', 'declined', 'cancelled', 'replied'])
  const isDmTaskSettled = m => Boolean(!m || TERMINAL_DM_STATES.has(m.outcome) || TERMINAL_DM_STATES.has(m.state))
  const isMultiPersonTask = taskItem => Boolean(taskItem && !taskItem.groupId && ((taskItem.total || 0) > 1 || (Array.isArray(taskItem.people) && taskItem.people.length > 1)))
  const taskOpen = task => (task.done || 0) + (task.declined || 0) + (task.cancelled || 0) + (task.replied || 0) < (task.total || 0)
  // Kept per reply (a changed reply is a new one to look at), in the shape the page before this one stored.
  const peerKey = m => `${m.id}:${m.outcomeAt || m.outcome || ''}`
  // 知道了 to how a message ended. Where the server keeps it (outcomeSeen) it holds on every device and the person's
  // agent stops bringing that ending up; an older server leaves it to this browser, as before.
  const peerOutcomeState = m => {
    const local = state.peerOutcomes[peerKey(m)] || {}
    return typeof m?.outcomeSeen === 'boolean' ? { ...local, done: m.outcomeSeen } : local
  }
  const savePeerOutcome = (m, patch) => {
    state.peerOutcomes[peerKey(m)] = { ...(state.peerOutcomes[peerKey(m)] || {}), ...patch }
    saveJson(PEER_OUTCOME_KEY, state.peerOutcomes)
    if (patch.done === true && m?.outcomeSeen === false) {
      for (const x of state.sent || []) if (x.id === m.id) x.outcomeSeen = true
      m.outcomeSeen = true
      api(`messages/${encodeURIComponent(m.id)}/outcome-seen`, { method: 'POST' }).catch(err => {
        if (err instanceof Expired) return gate(t('panel.a.session.expired'))
        // Not kept: it shows as not yet seen again straight away, and says why, so it can be pressed once more.
        for (const x of state.sent || []) if (x.id === m.id) x.outcomeSeen = false
        m.outcomeSeen = false
        renderList(); renderDetail()
        toast(err.message || t('panel.a.dm.seenFailed'), 'warn')
      })
    }
  }
  // Still this person's to look at: not seen by them, and not already passed on by their agent.
  const reportPending = m => !peerOutcomeState(m).done && !(m?.outcomeSeen === false && m.outcomeTold)

  // ---- Bespoke Tactile File Chips, Seamless Inline Image Gallery & In-Page Lightbox ----
  const OPENABLE = /\.(html?|pdf|png|jpe?g|gif|webp|svg|mp4|mov|webm|mp3|m4a|wav|txt|md|csv|json|log)$/i
  const STREAM_DOWNLOAD_FROM = 50 * 1024 * 1024
  async function downloadLargeFile(messageId, fileId, name) {
    const { url } = await api(`messages/${encodeURIComponent(messageId)}/files/${encodeURIComponent(fileId)}/view`, { method: 'POST' })
    const link = el('a', { href: `${url}${url.includes('?') ? '&' : '?'}dl=1`, download: name })
    document.body.append(link); link.click(); link.remove()
    noteDownloaded(name, { slow: true })
  }
  const IMAGE_EXT = /\.(png|jpe?g|webp|gif)$/i
  const IMAGE_AUTO_MAX_BYTES = 10 * 1024 * 1024
  const isImageAttachment = a => Boolean(a && a.fileId && IMAGE_EXT.test(String(a.fileName || '')))
  const isOversizedImage = a => isImageAttachment(a) && Number(a.fileSize || 0) > IMAGE_AUTO_MAX_BYTES
  const imageLoadKey = (messageId, fileId, { isGroup = false, groupId = '' } = {}) => `${isGroup ? `g:${groupId}` : `m:${messageId}`}:${fileId}`
  const formatBytes = bytes => fmt.bytes(bytes)
  // The words a picture that would not open says in the styles (a decision's option): drawn by the stylesheet from this.
  const syncImageWords = () => document.documentElement.style.setProperty('--label-broken', JSON.stringify(t('panel.a.image.cannotOpen')))
  syncImageWords()

  function formatComposerFileName(rawName, fromPaste = false) {
    const name = String(rawName || '').trim()
    const m = /^(.+)(\.(?:png|jpe?g|webp|gif))$/i.exec(name)
    if (!m) return name || t('panel.a.file.attachment')
    const stem = m[1], ext = m[2].toLowerCase()
    if ((fromPaste && /^(?:image|clipboard|paste|pasted[-_ ]?image|screenshot|屏幕截图|截屏|未命名)(?:[-_ ()\d]*)?$/i.test(stem))
      || /^(?:image|clipboard|pasted[-_ ]?image)(?:[-_ ()\d]*)?$/i.test(stem)) {
      return `${t(ext === '.png' ? 'panel.a.file.screenshotName' : 'panel.a.file.imageName')}${ext}`
    }
    const stripped = stem.replace(/[-_]/g, '')
    if (/^[0-9a-f]{16,}$/i.test(stripped)
      || /^(?:img|pic|photo|mmexport|wx[-_]?camera|temp|tmp)[-_]?[0-9a-f]{12,}$/i.test(stem)
      || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(stem)) {
      return `${t('panel.a.file.imageName')}${ext}`
    }
    return name
  }

  const probeImageUrl = objectUrl => new Promise(resolve => {
    const im = new Image()
    im.onload = () => resolve({ ok: im.naturalWidth > 0, width: im.naturalWidth, height: im.naturalHeight })
    im.onerror = () => resolve({ ok: false, width: 0, height: 0 })
    im.src = objectUrl
  })

  function fetchImageBlobEntry({ messageId, fileId, isGroup = false, groupId = '', force = false }) {
    if (!fileId) return Promise.resolve(null)
    const cached = state.imageBlobCache.get(fileId)
    if (cached?.url) return Promise.resolve(cached)
    const loadKey = imageLoadKey(messageId, fileId, { isGroup, groupId })
    if (!force && state.failedImageKeys.has(loadKey)) return Promise.resolve(null)
    if (String(messageId || '').startsWith('local-')) return Promise.resolve(null)
    if (isGroup && !groupId) return Promise.resolve(null)
    const existing = state.imageInflight.get(loadKey)
    if (existing) return existing

    const path = isGroup
      ? `groups/${encodeURIComponent(groupId)}/files/${encodeURIComponent(fileId)}`
      : `messages/${encodeURIComponent(messageId)}/files/${encodeURIComponent(fileId)}`
    const p = (async () => {
      try {
        const res = await api(path, { raw: true })
        const blob = await res.blob()
        const url = URL.createObjectURL(blob)
        const probed = await probeImageUrl(url)
        if (!probed.ok) {
          URL.revokeObjectURL(url)
          state.failedImageKeys.add(loadKey)
          return null
        }
        const entry = { url, blob, width: probed.width, height: probed.height }
        state.imageBlobCache.set(fileId, entry)
        state.failedImageKeys.delete(loadKey)
        return entry
      } catch (err) {
        if (err instanceof Expired) { gate(t('panel.a.session.expired')); return null }
        state.failedImageKeys.add(loadKey)
        return null
      } finally {
        state.imageInflight.delete(loadKey)
      }
    })()
    state.imageInflight.set(loadKey, p)
    return p
  }

  const thumbLoadTasks = new WeakMap()
  const thumbObserver = typeof IntersectionObserver !== 'undefined'
    ? new IntersectionObserver(entries => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          thumbObserver.unobserve(entry.target)
          thumbLoadTasks.get(entry.target)?.()
        }
      }, { root: null, rootMargin: '180px 0px', threshold: 0.01 })
    : null

  function collectConversationImages() {
    const out = []
    const seen = new Set()
    const pushItem = (a, ctx) => {
      if (!isImageAttachment(a)) return
      const lKey = imageLoadKey(ctx.messageId, a.fileId, ctx)
      if (state.failedImageKeys.has(lKey)) return
      const uniq = `${ctx.isGroup ? `g:${ctx.groupId}` : `m:${ctx.messageId}`}:${a.fileId}`
      if (seen.has(uniq)) return
      seen.add(uniq)
      out.push({
        key: uniq,
        loadKey: lKey,
        messageId: ctx.messageId,
        groupId: ctx.groupId || '',
        isGroup: Boolean(ctx.isGroup),
        fileId: a.fileId,
        fileName: a.fileName || a.title || t('panel.a.rich.image'),
        fileSize: a.fileSize || 0,
        sender: ctx.sender || '',
        at: ctx.at || '',
      })
    }

    if (state.current?.startsWith('person:')) {
      const pid = state.current.slice(7)
      const rows = allDmMessages().filter(m => dmConvId(m) === pid)
      const timeline = []
      rows.forEach((m, idx) => {
        if (m.pat && typeof m.pat === 'object') return
        const sentAt = +new Date(m.sentAt) || 0
        const incoming = isIncoming(m)
        timeline.push({ at: sentAt, order: idx * 2, m, list: [...(m.attachments || []), ...(m.toSelf ? (m.outcomeAttachments || []) : [])], sender: m.mine && !m.toSelf ? (state.me?.name || t('panel.a.contact.me')) : (m.from || ''), time: m.sentAt })
        if (incoming && m.outcome && m.outcome !== 'cancelled' && !m.toSelf && m.outcomeAttachments?.length) {
          timeline.push({ at: Math.max(sentAt + 1, +new Date(m.outcomeAt) || sentAt + 1), order: idx * 2 + 1, m, list: m.outcomeAttachments, sender: state.me?.name || t('panel.a.contact.me'), time: m.outcomeAt || m.sentAt })
        } else if (!incoming && m.outcome && m.outcome !== 'cancelled' && m.outcomeAttachments?.length) {
          timeline.push({ at: Math.max(sentAt + 1, +new Date(m.outcomeAt) || sentAt + 1), order: idx * 2 + 1, m, list: m.outcomeAttachments, sender: m.to || '', time: m.outcomeAt || m.sentAt })
        }
      })
      timeline.sort((a, b) => (a.at - b.at) || (a.order - b.order))
      for (const timelineItem of timeline) {
        for (const a of (timelineItem.list || [])) pushItem(a, { messageId: timelineItem.m.id, isGroup: false, sender: timelineItem.sender, at: timelineItem.time })
      }
      return out
    }

    if (state.current?.startsWith('group:')) {
      const gid = state.current.slice(6)
      const detail = state.groupDetails.get(gid)
      if (!detail) return out
      const reportByTaskAndUser = new Map()
      for (const item of detail.messages || []) {
        if (item.kind === 'report' && item.replyToId && item.fromId && !item.recalled) {
          const sub = reportByTaskAndUser.get(item.replyToId) || new Map()
          sub.set(item.fromId, item.id)
          reportByTaskAndUser.set(item.replyToId, sub)
        }
      }
      const list = state.groupViewFilter === 'tasks' ? buildTasksSourceList(detail) : (detail.messages || [])
      for (const m of list) {
        if (!m || m.recalled || (m.pat && typeof m.pat === 'object')) continue
        for (const a of (m.attachments || [])) {
          pushItem(a, { messageId: m.id, isGroup: true, groupId: gid, sender: m.from || '', at: m.sentAt })
        }
        if (m.kind === 'task' && Array.isArray(m.task?.people)) {
          const repMap = reportByTaskAndUser.get(m.id)
          for (const p of m.task.people) {
            const repMsgId = repMap?.get(p.id) || m.id
            for (const a of (p.attachments || [])) {
              pushItem(a, { messageId: repMsgId, isGroup: true, groupId: gid, sender: p.name || '', at: p.at || m.sentAt })
            }
          }
        }
      }
      return out
    }

    if (state.current?.startsWith('task:')) {
      const task = state.tasks.find(taskItem => taskItem.id === state.current.slice(5))
      if (!task) return out
      const firstMessage = task.people[0]?.message
      const sourceMessage = state.sent.find(m => m.id === firstMessage)
      const taskFiles = sourceMessage?.attachments?.length ? sourceMessage.attachments : (task.attachments || [])
      if (firstMessage) {
        for (const a of taskFiles) pushItem(a, { messageId: firstMessage, isGroup: false, sender: state.me?.name || t('panel.a.contact.me'), at: task.sentAt })
      }
      for (const p of (task.people || [])) {
        if (!p.message) continue
        for (const a of (p.results || [])) pushItem(a, { messageId: p.message, isGroup: false, sender: p.name || '', at: p.at || task.sentAt })
      }
      return out
    }
    return out
  }

  function syncLightboxZoomUi() {
    const dlg = $('image-lightbox'), zoomBtn = $('lightbox-zoom'), stage = $('lightbox-stage')
    if (!dlg || !zoomBtn) return
    // 头像是定好大小的一张图，没有「原始大小」这一档：点图、双击、快捷键切过来都拉回去。
    if (state.lightbox.items[state.lightbox.index]?.avatar) state.lightbox.actualSize = false
    const actual = Boolean(state.lightbox.actualSize)
    dlg.classList.toggle('zoom-actual', actual)
    dlg.classList.toggle('zoom-fit', !actual)
    zoomBtn.replaceChildren(icon(actual ? 'fit' : 'zoomIn', 14), el('span', { text: t(actual ? 'panel.a.lightbox.fit' : 'panel.a.lightbox.actual') }))
    if (!actual && stage) { stage.scrollLeft = 0; stage.scrollTop = 0 }
  }

  function showLightboxImage(imgEl, statusEl, url, name) {
    statusEl.hidden = true
    imgEl.hidden = false
    imgEl.classList.remove('lb-in')
    imgEl.src = url
    imgEl.alt = name || ''
    // Reading the box restarts the entrance for a picture swapped in place.
    void imgEl.offsetWidth
    imgEl.classList.add('lb-in')
  }

  // Under the picture: its name, who sent it and when.
  const lightboxCaption = cur => cur.caption || [cur.fileName, cur.sender, cur.at ? when(cur.at) : ''].filter(Boolean).join(' · ')
  async function renderLightboxFrame() {
    const lb = state.lightbox
    const dlg = $('image-lightbox'), imgEl = $('lightbox-img'), statusEl = $('lightbox-status'), counterEl = $('lightbox-counter'), captionEl = $('lightbox-caption'), prevBtn = $('lightbox-prev'), nextBtn = $('lightbox-next'), newTabBtn = $('lightbox-newtab'), dlBtn = $('lightbox-download')
    if (!dlg || !lb.items.length) return
    const cur = lb.items[lb.index]
    if (!cur) return
    const seq = ++lb.reqSeq

    counterEl.textContent = `${lb.index + 1} / ${lb.items.length}`
    captionEl.textContent = lightboxCaption(cur)
    prevBtn.hidden = lb.items.length <= 1
    nextBtn.hidden = lb.items.length <= 1
    newTabBtn.hidden = inClient() || Boolean(cur.localOnly && !cur.localUrl) || Boolean(cur.avatar)
    dlBtn.hidden = Boolean(cur.avatar) || Boolean(cur.localOnly && !cur.localUrl)
    dlg.classList.toggle('is-avatar', Boolean(cur.avatar))
    syncLightboxZoomUi()

    if (cur.localUrl) return showLightboxImage(imgEl, statusEl, cur.localUrl, cur.fileName)

    const cached = state.imageBlobCache.get(cur.fileId)
    if (cached?.url) return showLightboxImage(imgEl, statusEl, cached.url, cur.fileName)

    imgEl.hidden = true
    imgEl.removeAttribute('src')
    statusEl.hidden = false
    statusEl.dataset.status = 'loading'
    statusEl.textContent = t('panel.a.lightbox.loading')

    const loaded = await fetchImageBlobEntry({
      messageId: cur.messageId,
      fileId: cur.fileId,
      isGroup: cur.isGroup,
      groupId: cur.groupId,
      force: true,
    })
    if (lb.reqSeq !== seq || !dlg.open) return
    if (!loaded?.url) {
      statusEl.dataset.status = 'failed'
      statusEl.textContent = t('panel.a.lightbox.failed')
      renderDetail()
      return
    }
    showLightboxImage(imgEl, statusEl, loaded.url, cur.fileName)
  }

  // 点头像看大图：群成员行和消息旁的头像。用现成的看图浮层，只放这一张。消息旁的头像双击是拍一拍，所以单击等一小会儿，
  // 等到的是双击就不开。
  let avatarZoomTimer = 0
  // 等着开的头像作废：这期间用户已经去看别的图、换了会话或开了别的弹窗，就不再弹出来盖住它。
  const cancelAvatarZoom = () => { clearTimeout(avatarZoomTimer); avatarZoomTimer = 0 }
  function openAvatarZoom(img) {
    const dlg = $('image-lightbox'), url = img.currentSrc || img.src
    if (!dlg || !url) return
    const name = img.closest('[data-avatar-name]')?.dataset.avatarName || img.closest('[data-group-member]')?.dataset.groupMember || ''
    closeContextMenu()
    state.lightbox.items = [{ key: `avatar:${url}`, fileName: name || t('panel.c.zoom.avatar'), caption: name, localUrl: url, localOnly: true, avatar: true }]
    state.lightbox.index = 0
    state.lightbox.actualSize = false
    if (!dlg.open) dlg.showModal()
    renderLightboxFrame()
  }
  document.addEventListener('click', e => {
    const img = e.target instanceof Element ? e.target.closest('img.avatar-img') : null
    if (!img || e.button || e.defaultPrevented) return
    const spot = img.closest('.drawer-member[data-group-member],.msg-avatar')
    if (!spot || img.closest('button,a,label,[role="button"],[role="menuitem"],[role="option"]')) return
    cancelAvatarZoom()
    if (!spot.classList.contains('pat-ready')) return openAvatarZoom(img)
    const at = state.current
    avatarZoomTimer = setTimeout(() => {
      avatarZoomTimer = 0
      if (img.isConnected && state.current === at && !document.querySelector('dialog[open]')) openAvatarZoom(img)
    }, 260)
  })
  document.addEventListener('dblclick', e => {
    if (e.target instanceof Element && e.target.closest('.msg-avatar')) cancelAvatarZoom()
  }, true)

  // A set of pictures of their own, such as a decision's options side by side, rather than those of the conversation.
  function openImageSet(items, index = 0) {
    const dlg = $('image-lightbox')
    if (!dlg || !items.length) return
    cancelAvatarZoom()
    closeContextMenu()
    state.lightbox.items = items
    state.lightbox.index = Math.min(Math.max(0, index), items.length - 1)
    state.lightbox.actualSize = false
    if (!dlg.open) dlg.showModal()
    renderLightboxFrame()
  }

  function openImageLightbox(target) {
    const dlg = $('image-lightbox')
    if (!dlg) return
    cancelAvatarZoom()
    closeContextMenu()
    if (target.localUrl) {
      state.lightbox.items = [{
        key: `local:${target.fileName || 'img'}`,
        fileName: target.fileName || t('panel.a.rich.image'),
        localUrl: target.localUrl,
        localBlob: target.localBlob || null,
        localOnly: true,
      }]
      state.lightbox.index = 0
      state.lightbox.actualSize = false
      if (!dlg.open) dlg.showModal()
      renderLightboxFrame()
      return
    }
    const allImgs = collectConversationImages()
    const targetKey = `${target.isGroup ? `g:${target.groupId}` : `m:${target.messageId}`}:${target.fileId}`
    let idx = allImgs.findIndex(x => x.key === targetKey)
    if (idx < 0) {
      allImgs.push({
        key: targetKey,
        loadKey: imageLoadKey(target.messageId, target.fileId, target),
        messageId: target.messageId,
        groupId: target.groupId || '',
        isGroup: Boolean(target.isGroup),
        fileId: target.fileId,
        fileName: target.fileName || t('panel.a.rich.image'),
        fileSize: target.fileSize || 0,
        sender: '',
        at: '',
      })
      idx = allImgs.length - 1
    }
    state.lightbox.items = allImgs
    state.lightbox.index = idx
    state.lightbox.actualSize = false
    if (!dlg.open) dlg.showModal()
    renderLightboxFrame()
  }

  function closeImageLightbox() {
    const dlg = $('image-lightbox')
    if (!dlg?.open || dlg.classList.contains('closing')) return
    dlg.classList.add('closing')
    setTimeout(() => { dlg.classList.remove('closing'); if (dlg.open) dlg.close() }, 150)
  }

  // An open picture keeps its own nodes: its words and the time under it follow a change of language.
  I18N.onChange(() => {
    syncImageWords()
    const dlg = $('image-lightbox'), cur = state.lightbox.items[state.lightbox.index]
    if (!dlg?.open || !cur) return
    syncLightboxZoomUi()
    $('lightbox-caption').textContent = lightboxCaption(cur)
    const status = $('lightbox-status')
    if (status && !status.hidden && status.dataset.status) status.textContent = t(status.dataset.status === 'failed' ? 'panel.a.lightbox.failed' : 'panel.a.lightbox.loading')
  })

  function stepLightbox(delta) {
    const len = state.lightbox.items.length
    if (len <= 1) return
    state.lightbox.index = (state.lightbox.index + delta + len) % len
    state.lightbox.actualSize = false
    renderLightboxFrame()
  }

  const TEXT_PREVIEWABLE = /\.(txt|md|csv|json|log)$/i
  // A browser shows an original in a tab of its own. The desktop client has no tabs (it lets a page open only the
  // sign-in window), so there the original is shown inside the panel: text in the reader, a picture in the picture
  // viewer, anything else a browser can show (PDF, video, audio, a web page) in a frame. The frame loads the same
  // short-lived address a tab would, sandboxed by its own response and by the frame.
  function openOriginal(messageId, fileId, { name = '', size = 0 } = {}) {
    if (inClient()) return guard(() => previewOriginalInClient(messageId, fileId, name, size))()
    const tab = window.open('', '_blank')
    guard(async () => {
      try {
        const { url } = await api(`messages/${messageId}/files/${fileId}/view`, { method: 'POST' })
        if (tab) { tab.opener = null; tab.location.href = url } else toast(t('panel.a.file.allowPopups'), 'warn')
      } catch (err) { tab?.close(); throw err }
    })()
  }
  // The address the server gave, as this page may frame it: its own short-lived view address on this origin, with
  // its ticket, and nothing else.
  function sameOriginSrc(url) {
    try {
      if (!url) return ''
      const u = new URL(url, location.href)
      return u.origin === location.origin && /^https?:$/.test(u.protocol) && u.pathname.includes('/skill-api/view/') && u.searchParams.get('t') ? u.href : ''
    } catch { return '' }
  }
  // A file kept in object storage is answered by sending the browser on to the bucket, where this page may not put
  // a frame (and should not: what the bucket answers is not ours to vouch for). Asked first, without following.
  async function answersHere(src) {
    try { const res = await fetch(src, { method: 'HEAD', redirect: 'manual', cache: 'no-store', credentials: 'omit' }); return res.ok } catch { return false }
  }
  // Only the latest ask is shown: an answer that comes late, after another file was opened or the reader was closed,
  // opens nothing.
  let previewSeq = 0
  async function previewOriginalInClient(messageId, fileId, name, size) {
    const seq = ++previewSeq
    const stale = () => seq !== previewSeq
    const label = name || t('panel.a.upload.file')
    const download = () => size > STREAM_DOWNLOAD_FROM
      ? downloadLargeFile(messageId, fileId, label)
      : api(`messages/${messageId}/files/${fileId}`, { raw: true }).then(res => saveBlob(res, label))
    const dlBtn = () => el('button', { type: 'button', class: 'ghost', text: t('panel.a.file.downloadOriginal'), onclick: withDownloadBusy(guard(download)) })
    if (TEXT_PREVIEWABLE.test(label)) {
      const txt = await (await api(`messages/${messageId}/files/${fileId}`, { raw: true })).text()
      if (stale()) return
      return showText(label, txt.length > 200_000 ? `${txt.slice(0, 200_000)}\n\n${t('panel.a.download.truncated')}` : txt, [dlBtn()])
    }
    if (IMAGE_EXT.test(label)) return openImageLightbox({ messageId, fileId, fileName: label, fileSize: size })
    const { url } = await api(`messages/${messageId}/files/${fileId}/view`, { method: 'POST' })
    const src = sameOriginSrc(url)
    const here = src ? await answersHere(src) : false
    if (stale()) return
    if (!here) { toast(t('panel.a.download.fallback'), '', { duration: 2600 }); return download() }
    showFrame(label, src, [dlBtn()], /\.pdf$/i.test(label) ? { sandbox: null } : {})
  }

  function findGroupMessage(detail, msgId) {
    if (!detail || !msgId) return null
    for (const key of ['messages', 'openTasks', 'tasksOnlyMessages']) {
      const hit = (detail[key] || []).find(x => x.id === msgId)
      if (hit) return hit
    }
    return null
  }

  function renderFileChip(messageId, a, { isGroup = false, groupId = '', oversizedPreview = false, streamUnknownSize = false } = {}) {
    const label = a.fileName || a.title || (a.uri ? decodeURIComponent(String(a.uri).split('/').pop()) : t('panel.a.file.document'))
    const isEntry = Boolean(a.uri && !a.fileId)
    const canAct = !String(messageId).startsWith('local-')

    const unknownSize = streamUnknownSize && (a.fileSize == null || !Number.isFinite(Number(a.fileSize)))
    const canPreviewGroupText = !unknownSize && TEXT_PREVIEWABLE.test(label) && (Number(a.fileSize) || 0) <= STREAM_DOWNLOAD_FROM
    const opensGroupDownload = isGroup && canAct && groupId && a.fileId && (unknownSize || (!a.uri && !oversizedPreview && !canPreviewGroupText))
    const downloadGroupFile = async () => unknownSize || a.fileSize > STREAM_DOWNLOAD_FROM
      ? downloadLargeFile(messageId, a.fileId, label)
      : saveBlob(await api(`groups/${encodeURIComponent(groupId)}/files/${encodeURIComponent(a.fileId)}`, { raw: true }), label)

    const handleOpen = guard(async () => {
      if (!canAct) return
      if (oversizedPreview && a.fileId) {
        return openImageLightbox({ messageId, fileId: a.fileId, fileName: label, fileSize: a.fileSize, isGroup, groupId })
      }
      if (isGroup) {
        if (!groupId) return
        try {
          if (unknownSize && a.fileId) return await downloadGroupFile()
          if (a.uri) {
            const res = await api(`groups/${encodeURIComponent(groupId)}/messages/${encodeURIComponent(messageId)}/attachment?uri=${encodeURIComponent(a.uri)}`)
            return showText(
              label,
              res.content + (res.truncated ? `\n\n${t('panel.a.file.truncated')}` : ''),
              a.fileId ? [el('button', { type: 'button', class: 'ghost', text: t('panel.a.file.downloadOriginal'), onclick: withDownloadBusy(guard(async () => { try { await downloadGroupFile() } catch (e) { if (!handleGroupError(groupId, e, { messageScoped: true })) throw e } })) })] : []
            )
          }
          if (a.fileId) {
            if (TEXT_PREVIEWABLE.test(label) && a.fileSize <= STREAM_DOWNLOAD_FROM) {
              const rawRes = await api(`groups/${encodeURIComponent(groupId)}/files/${encodeURIComponent(a.fileId)}`, { raw: true })
              const txt = await rawRes.text()
              return showText(
                label,
                txt.length > 200_000 ? `${txt.slice(0, 200_000)}\n\n${t('panel.a.file.truncated')}` : txt,
                [el('button', { type: 'button', class: 'ghost', text: t('panel.a.file.downloadOriginal'), onclick: withDownloadBusy(guard(async () => { try { await downloadGroupFile() } catch (e) { if (!handleGroupError(groupId, e, { messageScoped: true })) throw e } })) })]
              )
            }
            return await downloadGroupFile()
          }
        } catch (err) {
          if (handleGroupError(groupId, err, { messageScoped: true })) return
          throw err
        }
        return
      }
      if (a.fileId && OPENABLE.test(a.fileName || '') && !(a.fileSize > STREAM_DOWNLOAD_FROM && TEXT_PREVIEWABLE.test(label))) return openOriginal(messageId, a.fileId, { name: label, size: a.fileSize })
      if (a.uri) {
        const res = await api(`messages/${messageId}/attachment?uri=${encodeURIComponent(a.uri)}`)
        return showText(label, res.content)
      }
      if (a.fileId) return a.fileSize > STREAM_DOWNLOAD_FROM
        ? downloadLargeFile(messageId, a.fileId, label)
        : saveBlob(await api(`messages/${messageId}/files/${a.fileId}`, { raw: true }), label)
    })

    return el('div', { class: 'file-chip-group' },
      el('button', {
        type: 'button',
        class: 'file-chip-main',
        title: oversizedPreview ? t('panel.a.file.previewTitle', { name: label, size: formatBytes(a.fileSize) }) : (a.project ? `${label} · ${a.project}` : label),
        onclick: opensGroupDownload ? withDownloadBusy(handleOpen) : handleOpen,
      },
        icon(oversizedPreview ? 'image' : isEntry ? 'book' : 'file', 14),
        el('span', { class: 'file-chip-title', text: label }),
        oversizedPreview ? el('span', { class: 'file-chip-sub', text: t('panel.a.file.previewSub', { size: formatBytes(a.fileSize) }) }) : null),
      canAct && a.fileId && (!isGroup || groupId)
        ? el('button', {
            type: 'button',
            class: 'file-chip-dl',
            title: t('panel.a.file.downloadTitle'),
            'aria-label': t('panel.a.file.downloadNamed', { name: label }),
            onclick: withDownloadBusy(guard(async () => {
              if (!isGroup) return a.fileSize > STREAM_DOWNLOAD_FROM
                ? downloadLargeFile(messageId, a.fileId, label)
                : saveBlob(await api(`messages/${messageId}/files/${a.fileId}`, { raw: true }), label)
              try { return await downloadGroupFile() } catch (err) {
                if (handleGroupError(groupId, err, { messageScoped: true })) return
                throw err
              }
            })),
          }, icon('down', 13))
        : null)
  }

  function renderImageGallery(messageId, images, opts = {}) {
    if (!images?.length) return null
    const count = images.length
    const layout = count === 1 ? '1' : count === 2 ? '2' : count === 3 ? '3' : '4'
    const shown = images.slice(0, 4)
    const extraCount = count > 4 ? count - 4 : 0

    const tiles = shown.map((a, idx) => {
      const label = a.fileName || a.title || t('panel.a.rich.image')
      const cached = state.imageBlobCache.get(a.fileId)
      const isSingle = count === 1
      const moreOverlay = (idx === 3 && extraCount > 0)
        ? el('span', { class: 'img-tile-more', text: `+${extraCount}` })
        : null

      const tile = el('button', {
        type: 'button',
        class: `img-tile ${isSingle ? 'single' : 'square'}${cached?.url ? '' : ' is-loading'}`,
        title: label,
        'aria-label': t('panel.a.file.previewImage', { name: label }),
        onclick: e => {
          e.stopPropagation()
          openImageLightbox({
            messageId,
            fileId: a.fileId,
            fileName: label,
            fileSize: a.fileSize,
            isGroup: Boolean(opts.isGroup),
            groupId: opts.groupId || '',
          })
        },
      },
        cached?.url ? el('img', { class: 'img-tile-pic', src: cached.url, alt: label }) : null,
        moreOverlay)

      if (!cached?.url) {
        const startLoad = () => {
          fetchImageBlobEntry({
            messageId,
            fileId: a.fileId,
            isGroup: Boolean(opts.isGroup),
            groupId: opts.groupId || '',
          }).then(entry => {
            if (!entry?.url) {
              if (tile.isConnected) renderDetail()
              return
            }
            tile.classList.remove('is-loading')
            if (!tile.querySelector('.img-tile-pic')) {
              const pic = el('img', { class: 'img-tile-pic', src: entry.url, alt: label })
              if (moreOverlay && moreOverlay.parentNode === tile) tile.insertBefore(pic, moreOverlay)
              else tile.append(pic)
            }
          })
        }
        if (thumbObserver && !String(messageId).startsWith('local-')) {
          thumbLoadTasks.set(tile, startLoad)
          thumbObserver.observe(tile)
        } else if (!String(messageId).startsWith('local-')) {
          startLoad()
        }
      }
      return tile
    })

    return el('div', { class: 'msg-gallery', 'data-layout': layout, 'data-total': String(count) }, ...tiles)
  }

  function renderAttachList(messageId, list, expandKey, opts = {}) {
    if (!list?.length) return null
    if (opts.chipsOnly) {
      const shownChips = list.slice(0, 8)
      return el('div', { class: 'attach-wrap' }, ...shownChips.map(a => renderFileChip(messageId, a, opts)))
    }
    const galleryImages = []
    const docItems = []
    for (const a of list) {
      if (!a) continue
      const loadKey = a.fileId ? imageLoadKey(messageId, a.fileId, opts) : ''
      if (isImageAttachment(a) && !state.failedImageKeys.has(loadKey)) {
        if (isOversizedImage(a)) docItems.push({ att: a, oversized: true })
        else galleryImages.push(a)
      } else {
        docItems.push({ att: a, oversized: false })
      }
    }

    const galleryNode = galleryImages.length ? renderImageGallery(messageId, galleryImages, opts) : null
    let docWrapNode = null
    if (docItems.length) {
      const expanded = state.expandedAttach.has(expandKey)
      const limit = 4
      const shown = expanded || docItems.length <= limit ? docItems : docItems.slice(0, limit)
      docWrapNode = el('div', { class: 'attach-wrap' },
        ...shown.map(({ att, oversized }) => renderFileChip(messageId, att, { ...opts, oversizedPreview: oversized })))
      if (docItems.length > limit) {
        docWrapNode.append(el('button', {
          type: 'button',
          class: 'attach-more-btn',
          text: expanded ? t('panel.a.file.collapse') : t('panel.a.file.moreDocs', { count: docItems.length - limit }),
          onclick: () => {
            if (expanded) state.expandedAttach.delete(expandKey)
            else state.expandedAttach.add(expandKey)
            renderDetail()
          },
        }))
      }
    }

    if (galleryNode && docWrapNode) return el('div', { class: 'attach-stack' }, galleryNode, docWrapNode)
    return galleryNode || docWrapNode
  }
