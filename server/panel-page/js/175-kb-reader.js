
  function renderKbReader() {
    const box = $('tree-detail')
    const studio = $('files-tree')
    if (!box) return
    studio?.classList.toggle('mobile-detail-open', Boolean(state.kbMobileDetail && (state.kbDoc || state.kbDocLoading || state.kbDocError)))

    const mobileBackBtn = el('button', {
      type: 'button',
      class: 'kb-mobile-list-back ghost',
      onclick: () => guardKbUnsaved(() => {
        state.kbMobileDetail = false
        renderKbReader()
        $('tree')?.focus()
      }),
    }, icon('back', 14), el('span', { text: t('panel.c.kb.reader.backToList') }))

    if (state.kbDocLoading) {
      box.replaceChildren(el('div', { class: 'kb-reader-inner' },
        mobileBackBtn,
        el('div', { class: 'kb-state-box' }, el('strong', { text: t('panel.c.kb.reader.loading') }))))
      return
    }

    if (state.kbDocError) {
      box.replaceChildren(el('div', { class: 'kb-reader-inner' },
        mobileBackBtn,
        el('div', { class: 'kb-state-box' },
          el('strong', { text: t('panel.c.kb.reader.cantRead') }),
          el('p', { text: kbWords(state.kbDocError) }),
          kbRetryItem ? el('button', { type: 'button', class: 'meta-link', text: t('panel.c.kb.reader.retry'), onclick: () => { const retry = kbRetryItem; kbRetryItem = null; openKbEntry(retry) } }) : null)))
      return
    }

    const doc = state.kbDoc
    if (!doc) {
      box.replaceChildren(el('div', { class: 'chat-empty' },
        el('strong', { text: t('panel.c.kb.reader.pick') }),
        el('p', { text: t('panel.c.kb.reader.pickHint') })))
      return
    }

    if (state.kbEditing) {
      const ed = state.kbEditing
      const titleInput = el('input', {
        id: 'kb-edit-title',
        class: 'kb-edit-title',
        value: ed.title,
        maxlength: '120',
        placeholder: t('panel.c.kb.edit.titlePlaceholder'),
        'aria-label': t('panel.c.kb.edit.titleLabel'),
        ...(ed.saving ? { readonly: '' } : {}),
      })
      const bodyInput = el('textarea', {
        id: 'kb-edit-body',
        class: 'kb-edit-textarea',
        placeholder: t('panel.c.kb.edit.bodyPlaceholder'),
        'aria-label': t('panel.c.kb.edit.bodyLabel'),
        ...(ed.saving ? { readonly: '' } : {}),
      })
      bodyInput.value = ed.content

      titleInput.addEventListener('input', () => { ed.title = titleInput.value; syncKbEditorSaveState() })
      bodyInput.addEventListener('input', () => { ed.content = bodyInput.value; syncKbEditorSaveState() })

      const editorWrap = el('div', { class: 'kb-editor-wrap' },
        el('div', { class: 'kb-editor-bar' },
          el('div', { class: 'kb-editor-status' },
            el('strong', { id: 'kb-edit-dirty', text: isKbDirty() ? t('panel.c.kb.edit.dirty') : t('panel.c.kb.edit.editing') }),
            el('span', { class: 'kb-editor-hint', text: t('panel.c.kb.edit.keys') })),
          el('div', { class: 'kb-editor-actions' },
            el('button', {
              type: 'button',
              id: 'kb-edit-cancel',
              class: 'ghost',
              disabled: Boolean(ed.saving),
              text: t('common.action.cancel'),
              onclick: () => cancelKbEdit(),
            }),
            el('button', {
              type: 'button',
              id: 'kb-edit-save',
              class: 'primary',
              disabled: Boolean(ed.saving),
              text: ed.saving ? t('panel.c.kb.edit.savingButton') : t('common.action.save'),
              onclick: () => saveKbEdit(),
            }))),
        el('div', { class: 'kb-editor-body' },
          buildDocBreadcrumbs(doc),
          el('div', { id: 'kb-edit-alert-host', hidden: !ed.error }),
          titleInput,
          bodyInput))
      box.replaceChildren(editorWrap)
      renderKbEditAlert()
      return
    }

    const showLockBadge = doc.editable === false && Boolean(doc.editBlocked)
    const lockNode = showLockBadge
      ? el('span', { class: `kb-lock-wrap${state.kbLockTipOpen ? ' open' : ''}` },
          el('button', {
            type: 'button',
            class: 'kb-lock-pill',
            'aria-label': t('panel.c.kb.reader.lockedWhy', { reason: kbWords(doc.editBlocked) }),
            'aria-expanded': String(Boolean(state.kbLockTipOpen)),
            onclick: e => {
              e.stopPropagation()
              state.kbLockTipOpen = !state.kbLockTipOpen
              renderKbReader()
            },
          }, icon('lock', 12), el('span', { text: t('panel.c.kb.reader.readOnly') })),
          el('span', { class: 'kb-lock-tip', role: 'tooltip', text: kbWords(doc.editBlocked) }))
      : null

    const metaBits = [
      kbSpaceName(doc),
      doc.kind ? kindLabel(doc.kind) : doc.canClassify ? t('panel.c.kb.kind.none') : '',
      kbLongDate(doc.date),
      doc.author,
    ].filter(Boolean)

    const where = `project=${encodeURIComponent(doc.projectId)}`
    const toolButtons = [
      doc.editable === true ? el('button', {
        type: 'button',
        id: 'kb-btn-edit',
        class: 'primary',
        onclick: () => enterKbEdit(),
      }, icon('edit', 14), el('span', { text: t('common.action.edit') })) : null,
      doc.canClassify ? el('button', {
        type: 'button',
        class: 'ghost',
        'aria-pressed': String(Boolean(state.kbClassifying)),
        onclick: () => {
          state.kbClassifying = !state.kbClassifying
          state.kbClassifyDraft = kbKindGroup(doc.kind) ? '' : doc.kind || ''
          state.kbClassifyGroup = kbKindGroup(doc.kind) || '原料'
          renderKbReader()
          if (state.kbClassifying) requestAnimationFrame(() => document.querySelector('.kb-classify-bar button')?.focus())
        },
      }, icon('tag', 14), el('span', { text: t('panel.c.kb.reader.classify') })) : null,
      doc.fileId ? el('button', {
        type: 'button',
        class: 'ghost',
        onclick: withDownloadBusy(guard(async () => saveBlob(await api(`files/original?${where}&id=${encodeURIComponent(doc.fileId)}`, { raw: true }), doc.title))),
      }, icon('down', 14), el('span', { text: doc.original?.edited ? t('panel.c.kb.reader.downloadBefore') : t('panel.c.kb.reader.download') })) : null,
      doc.canDelete ? el('button', {
        type: 'button',
        class: 'ghost danger',
        onclick: async () => {
          const ok = await askKbConfirm({
            title: t('panel.c.kb.reader.deleteTitle'),
            message: t('panel.c.kb.reader.deleteMessage', { title: doc.title }),
            okText: t('panel.c.kb.reader.deleteOk'),
            cancelText: t('common.action.cancel'),
            danger: true,
          })
          if (!ok) return
          guard(async () => {
            await api('files/delete', { method: 'POST', body: { project: doc.projectId, uri: doc.uri } })
            removeDeletedKbEntry(doc.projectId, doc.uri)
            state.kbDoc = null
            state.kbSelectedKey = ''
            state.kbMobileDetail = false
            renderKbStudio()
            toast(t('panel.c.kb.reader.deleted'))
          })()
        },
      }, icon('trash', 14), el('span', { text: t('common.action.delete') })) : null,
    ].filter(Boolean)

    let classifyBar = null
    if (state.kbClassifying && doc.canClassify) {
      // 分类和来源一次只存一个；存的时候切到别的条目，回来的结果只改原来那条。
      const save = async (path, body, apply) => {
        if (state.kbClassifySaving) return null
        state.kbClassifySaving = true
        renderKbReader()
        try {
          const saved = await api(path, { method: 'POST', body: { project: doc.projectId, uri: doc.uri, ...body } })
          const same = e => e.uri === doc.uri
          apply(doc, saved)
          state.kbTagged = { key: doc.key, rev: doc.rev, at: Date.now(), set: path.endsWith('nature') ? { nature: doc.nature } : { kind: doc.kind } }
          // 切走又切回来的，打开的是重新读的那一份。
          const open = state.kbDoc
          if (open && open !== doc && open.projectId === doc.projectId && open.rev === doc.rev && same(open)) apply(open, saved)
          for (const f of state.files) if (f.project?.id === doc.projectId && same(f)) apply(f, saved)
          for (const [key, dir] of state.kbDirCache.entries()) {
            if (!key.startsWith(`${doc.projectId}::`) || !Array.isArray(dir.entries)) continue
            for (const e of dir.entries) if (same(e)) { apply(e, saved); dir.items = null }
          }
          return saved
        } finally {
          state.kbClassifySaving = false
          renderKbStudio()
        }
      }
      const saveKind = guard(async nextVal => {
        const val = String(nextVal ?? '').trim()
        if (!val) return toast(t('panel.c.kb.reader.kindNeeded'), 'warn')
        const saved = await save('files/classify', { kind: val }, (e, r) => { e.kind = r.kind || val })
        if (!saved) return
        if (state.kbDoc === doc) { state.kbClassifying = false; renderKbReader() }
        toast(t('panel.c.kb.reader.classified', { kind: kindLabel(saved.kind || val) }))
      })
      const saveNature = guard(async value => {
        if (doc.nature === value) return
        try {
          if (await save('files/nature', { nature: value, rev: doc.rev }, e => { e.nature = value })) toast(t(value === '原始' ? 'panel.c.kb.source.markedRaw' : 'panel.c.kb.source.markedAi'))
        } catch (error) { if (error.code !== 'PANEL_SIGN_IN_NEEDED') throw error; gate(t('panel.c.kb.source.login')) }
      })
      const kindInput = el('input', {
        id: 'kb-classify-input',
        class: 'kb-classify-input',
        value: state.kbClassifyDraft,
        maxlength: '20',
        placeholder: t('panel.c.kb.reader.kindPlaceholder'),
        'aria-label': t('panel.c.kb.reader.kindLabel'),
      })
      kindInput.addEventListener('input', () => { state.kbClassifyDraft = kindInput.value })
      kindInput.addEventListener('keydown', e => {
        if (e.isComposing || e.keyCode === 229) return
        if (e.key === 'Enter') { e.preventDefault(); saveKind(kindInput.value) }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); state.kbClassifying = false; renderKbReader() }
      })
      const seg = (label, choices, current, pick) => el('div', { class: 'seg', role: 'group', 'aria-label': label },
        ...choices.map(([value, text]) => el('button', { type: 'button', text, disabled: state.kbClassifySaving, 'aria-pressed': String(value === current), onclick: () => pick(value) })))
      classifyBar = el('div', { class: 'kb-classify-bar' },
        el('div', { class: 'kb-classify-line' },
          el('span', { class: 'kb-classify-label', text: t('panel.c.kb.source.label') }),
          seg(t('panel.c.kb.source.label'), [['原始', t('panel.c.kb.source.raw')], ['AI加工', t('panel.c.kb.source.ai')]], doc.nature, saveNature),
          el('span', { class: 'kb-classify-hint', text: t('panel.c.kb.source.hint') })),
        el('div', { class: 'kb-classify-line' },
          el('span', { class: 'kb-classify-label', text: t('panel.c.kb.source.kind') }),
          seg(t('panel.c.kb.source.group'), Object.keys(KB_KINDS).map(type => [type, kindLabel(type)]), state.kbClassifyGroup, type => { state.kbClassifyGroup = type; renderKbReader() })),
        el('div', { class: 'kb-classify-line' },
          el('span', { class: 'kb-classify-label' }),
          el('div', { class: 'kb-classify-chips' },
            ...KB_KINDS[state.kbClassifyGroup].map(k => el('button', {
              type: 'button',
              class: 'kb-classify-chip',
              disabled: state.kbClassifySaving,
              'aria-pressed': String(doc.kind === k),
              text: kindLabel(k),
              onclick: () => saveKind(k),
            })))),
        el('div', { class: 'kb-classify-line' },
          el('span', { class: 'kb-classify-label' }),
          kindInput,
          el('button', { type: 'button', class: 'primary', text: t('panel.c.kb.reader.saveKind'), disabled: state.kbClassifySaving, onclick: () => saveKind(kindInput.value) })))
    }

    // An entry kept with a web page as its original can be read as the page looks, or as the text that is searched.
    // One whose text has been changed opens on that text, unless the person chose otherwise here: its original is the
    // version from before.
    const showsPage = Boolean(doc.original?.preview), edited = Boolean(doc.original?.edited)
    const wanted = state.kbViewFor === doc.key ? state.kbView : edited ? 'text' : state.kbView
    const view = showsPage && wanted !== 'text' ? 'original' : 'text'
    const pick = next => () => { if (view !== next) { state.kbView = next; state.kbViewFor = doc.key; renderKbReader() } }
    const viewSwitch = showsPage ? el('span', { class: 'seg kb-view-seg', role: 'group', 'aria-label': t('panel.c.kb.reader.view') },
      el('button', { type: 'button', 'aria-pressed': String(view === 'original'), title: edited ? t('panel.c.kb.reader.originalBeforeTitle') : t('panel.c.kb.reader.originalTitle'), text: edited ? t('panel.c.kb.reader.originalBefore') : t('panel.c.kb.reader.original'), onclick: pick('original') }),
      el('button', { type: 'button', 'aria-pressed': String(view === 'text'), title: t('panel.c.kb.reader.textTitle'), text: t('panel.c.kb.reader.text'), onclick: pick('text') })) : null

    box.replaceChildren(el('div', { class: `kb-reader-inner${view === 'original' ? ' is-original' : ''}` },
      mobileBackBtn,
      buildDocBreadcrumbs(doc),
      el('header', { class: 'kb-doc-head' },
        el('div', { class: 'kb-doc-title-row' },
          el('h2', { class: 'kb-doc-title', text: doc.title }),
          lockNode),
        metaBits.length ? el('div', { class: 'kb-doc-meta', text: metaBits.join(' · ') }) : null,
        doc.nature === 'AI加工' ? el('div', { class: 'kb-doc-nature' }, el('span', { class: 'kb-ai', text: 'AI' }), el('span', { text: t('panel.c.kb.aiHint') })) : null,
        toolButtons.length || viewSwitch ? el('div', { class: 'kb-toolbar' }, ...toolButtons, viewSwitch) : null,
        classifyBar),
      view === 'original' ? renderKbOriginal(doc) : renderKbMarkdown(doc.content, doc.title),
      view === 'text' && doc.truncated ? el('div', { class: 'kb-truncated-tip', text: t('panel.c.kb.reader.truncated') }) : null))
  }

  // A web page kept as an entry's original, shown as it looks: the server hands out a short-lived address for a cleaned
  // copy, served sandboxed with no scripts in an origin of its own, so the page can never reach the panel or its session.
  // The frame always asks this page's own server, whatever address the server knows itself by.
  function kbPreviewSrc(url) {
    try {
      const u = new URL(url, location.href)
      const at = u.pathname.indexOf('/skill-api/preview/')
      if (at >= 0) return `${base}${u.pathname.slice(at + '/skill-api'.length)}${u.search}`
      return u.origin === location.origin ? u.href : ''
    } catch { return '' }
  }
  async function loadKbPreview(doc) {
    const key = `${doc.projectId}::${doc.original.id}`
    // Only the latest ask is answered: going away and back while one is out does not draw an older answer.
    const seq = (state.kbPreviewSeq = (state.kbPreviewSeq || 0) + 1)
    state.kbPreview = { key, loading: true, seq }
    let next
    try {
      const { url } = await api('files/original/view', { method: 'POST', body: { project: doc.projectId, id: doc.original.id } })
      const src = kbPreviewSrc(url)
      next = src ? { key, url, src, at: Date.now() } : { key, error: { key: 'panel.c.kb.preview.cantEmbed' } }
    } catch (err) {
      if (err instanceof Expired) return gate(t('panel.c.common.sessionExpired'))
      next = { key, error: err.message || { key: 'panel.c.kb.preview.failed' } }
    }
    if (state.kbPreview?.key !== key || state.kbPreview.seq !== seq) return
    state.kbPreview = next
    if (state.kbDoc?.original && `${state.kbDoc.projectId}::${state.kbDoc.original.id}` === key && !state.kbEditing) renderKbReader()
  }
  function openKbPreviewTab(doc) {
    // The client has no tabs: the original is shown large inside the panel, sandboxed as the small frame is.
    if (inClient()) return guard(async () => {
      const seq = ++previewSeq
      const { url } = await api('files/original/view', { method: 'POST', body: { project: doc.projectId, id: doc.original.id } })
      if (seq !== previewSeq) return
      const src = kbPreviewSrc(url)
      if (!src) return toast(t('panel.a.download.browser'), 'warn')
      showFrame(doc.original.name || doc.title, src, [], { sandbox: 'allow-popups allow-popups-to-escape-sandbox' })
    })()
    const tab = window.open('', '_blank')
    guard(async () => {
      try {
        const { url } = await api('files/original/view', { method: 'POST', body: { project: doc.projectId, id: doc.original.id } })
        if (tab) { tab.opener = null; tab.location.href = url } else toast(t('panel.c.kb.preview.allowPopups'), 'warn')
      } catch (err) { tab?.close(); throw err }
    })()
  }
  function renderKbOriginal(doc) {
    const key = `${doc.projectId}::${doc.original.id}`
    const p = state.kbPreview?.key === key ? state.kbPreview : null
    // The server keeps an address for five minutes; one older than four is asked for again before a frame loads it.
    const usable = p && p.src && Date.now() - p.at <= 4 * 60_000 ? p : null
    if (!usable && !p?.loading && !p?.error) loadKbPreview(doc)
    const stage = p?.error
      ? el('div', { class: 'kb-state-box' },
          el('strong', { text: t('panel.c.kb.preview.cantOpen') }),
          el('p', { text: kbWords(p.error) }),
          el('button', { type: 'button', class: 'ghost', text: t('panel.c.common.retry'), onclick: () => { state.kbPreview = null; renderKbReader() } }))
      // Sandboxed twice: by the page's own Content-Security-Policy, and by the frame, which also holds for anywhere the
      // frame might be taken next. No scripts, no origin of its own, no forms, no way out but a link opening a new tab.
      : usable
        ? el('iframe', { class: 'kb-original-frame', src: usable.src, sandbox: 'allow-popups allow-popups-to-escape-sandbox', referrerpolicy: 'no-referrer', title: t('panel.c.kb.preview.frameTitle', { name: doc.original.name || doc.title }) })
        : el('div', { class: 'kb-original-loading', text: t('panel.c.kb.preview.loading') })
    return el('div', { class: 'kb-original' },
      el('div', { class: 'kb-original-note' },
        el('span', { class: doc.original.edited ? 'is-before' : '', text: doc.original.edited
          ? t('panel.c.kb.preview.noteBefore')
          : t('panel.c.kb.preview.note') }),
        el('button', { type: 'button', class: 'meta-link', onclick: () => openKbPreviewTab(doc) }, icon('external', 12), el('span', { text: t('panel.c.kb.preview.newWindow') }))),
      stage)
  }

  function kbRowButton(row, idx, { depth = 0, open = false, flat = false, meta = '', ai = 0, onclick }) {
    const it = row.item, isFolder = row.kind === 'folder'
    if (!isFolder && it.nature === 'AI加工') ai = 1
    const selected = row.kind === 'entry' && state.kbSelectedKey === it.key
    return el('button', {
      type: 'button',
      class: `kb-row d${Math.min(depth, 8)} is-${row.kind}${it.root && !flat ? ' is-root' : ''}${flat ? ' is-flat' : ''}${it.auto ? ' is-auto' : ''}`,
      role: 'treeitem',
      'aria-level': String(depth + 1),
      ...(isFolder && !flat ? { 'aria-expanded': String(open) } : {}),
      ...(isFolder ? {} : { 'aria-current': String(selected), 'aria-selected': String(selected) }),
      title: it.abstract && !it.root && kbAbstract(it.abstract) ? `${it.title}\n${kbAbstract(it.abstract)}` : it.title,
      onclick,
    },
      flat ? null : el('span', { class: 'kb-row-chev' }, isFolder ? icon('chevRight', 12) : null),
      it.root && !flat ? null : icon(isFolder ? 'folder' : 'file', 14),
      el('span', { class: 'kb-row-title', text: it.title }),
      ai && !isFolder ? el('span', { class: 'kb-ai', title: t('panel.c.kb.aiTitle'), text: 'AI' }) : null,
      meta || (ai && isFolder) ? el('span', { class: 'kb-row-meta', ...(ai && isFolder ? { title: t('panel.c.poke.aiCount', { v0: ai }) } : {}), text: ai && isFolder ? `${meta ? meta + ' · ' : ''}AI ${ai}` : meta }) : null)
  }
  const kbNote = (text, action) => el('li', { class: 'kb-note', role: 'presentation' }, el('span', { text }), action || null)
  const kbAutoLabel = () => el('li', { class: 'kb-group', role: 'presentation', title: t('panel.c.kb.autoHint') },
    el('span', { class: 'kb-group-tag', text: t('panel.c.kb.auto') }))
  function kbMoreRow(rows, parent, countKey, shown, total, step) {
    const idx = rows.length, rest = total - shown
    rows.push({ kind: 'more', item: { title: '', uri: '' }, parent })
    return el('li', { role: 'presentation' }, el('button', {
      type: 'button',
      class: 'kb-row kb-more',
      text: t('panel.c.kb.tree.more', { count: Math.min(step, rest), rest }),
      onclick: () => { state.kbFocusIdx = idx; state.kbShown.set(countKey, shown + step); renderKbExplorer() },
    }))
  }

  /** The spaces and whatever is open under them, with the rows in the order the arrow keys walk them. */
  function buildKbTree() {
    const rows = []
    const branch = (proj, uri, depth, parent) => {
      const key = kbKey(proj.id, uri)
      if (!state.kbDirCache.has(key)) loadKbDir(proj.id, uri, { silent: true })
      const dir = state.kbDirCache.get(key)
      if (!dir || dir.status === 'loading') return [kbNote(t('panel.c.kb.tree.loading'))]
      if (dir.status === 'error') {
        return [kbNote(kbWords(dir.error) || t('panel.c.kb.tree.unreadable'), el('button', { type: 'button', class: 'meta-link', text: t('panel.c.common.retry'), onclick: () => { loadKbDir(proj.id, uri, { force: true, silent: true }); renderKbExplorer() } }))]
      }
      const items = kbItemsOf(proj, dir)
      if (!items.length) return [kbNote(dir.empty ? t('panel.c.kb.tree.nothingSaved') : t('panel.c.kb.tree.empty'))]
      const shown = state.kbShown.get(key) || KB_PAGE
      const out = items.slice(0, shown).flatMap((it, i, list) => it.auto && !list[i - 1]?.auto
        ? [kbAutoLabel(), node(proj, it, depth, parent)]
        : [node(proj, it, depth, parent)])
      if (items.length > shown) out.push(kbMoreRow(rows, parent, key, shown, items.length, KB_PAGE))
      else if ((dir.entries || []).length >= KB_SERVER_CAP) out.push(kbNote(t('panel.c.kb.tree.capped', { count: fmt.number(KB_SERVER_CAP) })))
      return out
    }
    const node = (proj, it, depth, parent) => {
      const idx = rows.length
      if (it.itemKind !== 'folder') {
        rows.push({ kind: 'entry', item: it, parent })
        return el('li', { role: 'presentation' }, kbRowButton(rows[idx], idx, {
          depth,
          meta: kbShortDate(it.date),
          onclick: () => { state.kbFocusIdx = idx; openKbEntry(it) },
        }))
      }
      const key = kbKey(proj.id, it.uri), open = state.kbOpen.has(key), listed = state.kbDirCache.get(key)
      rows.push({ kind: 'folder', item: it, parent, open })
      const meta = it.root ? (proj.inherited ? t('panel.c.kb.tree.inherited') : proj.role === 'viewer' ? t('panel.c.kb.reader.readOnly') : '') : (listed?.status === 'ready' && listed.entries.length ? fmt.number(listed.entries.length) : '')
      const li = el('li', { class: `kb-node${open ? ' open' : ''}`, role: 'presentation' },
        kbRowButton(rows[idx], idx, { depth, open, meta, ai: it.root || it.auto || listed?.status !== 'ready' ? 0 : listed.entries.filter(e => e.nature === 'AI加工').length, onclick: () => { state.kbFocusIdx = idx; toggleKbFolder(proj.id, it.uri) } }))
      if (open) li.append(el('ul', { class: 'kb-kids', role: 'group' }, ...branch(proj, it.uri, depth + 1, idx)))
      return li
    }
    const nodes = kbSpaces().map(proj => node(proj, kbRootItem(proj), projectIsListedChild(proj, state.projects) ? 1 : 0, -1))
    return { rows, nodes }
  }

  /** A plain list, for what was searched for and for what I stored myself: the same rows, with where each one is kept. */
  function buildKbFlat(items, metaOf) {
    const rows = [], shown = state.kbShown.get('flat') || KB_FLAT_PAGE
    const nodes = items.slice(0, shown).map(it => {
      const idx = rows.length, isFolder = it.itemKind === 'folder'
      rows.push({ kind: isFolder ? 'folder' : 'entry', item: it, parent: -1 })
      return el('li', { role: 'presentation' }, kbRowButton(rows[idx], idx, {
        flat: true,
        meta: metaOf(it),
        onclick: () => {
          state.kbFocusIdx = idx
          if (isFolder) revealKbEntry(it.projectId, it.uri, { openSelf: true })
          else openKbEntry(it)
        },
      }))
    })
    if (items.length > shown) nodes.push(kbMoreRow(rows, -1, 'flat', shown, items.length, KB_FLAT_PAGE))
    return { rows, nodes }
  }

  function renderKbExplorer() {
    const listEl = $('tree'), stateBox = $('kb-list-state')
    if (!listEl || !stateBox) return
    const qRaw = ($('file-search')?.value || '').trim(), q = qRaw.toLowerCase()
    const projFilter = $('file-project')?.value || ''
    if ($('kb-search-clear')) $('kb-search-clear').hidden = !qRaw
    const hadTreeFocus = listEl.contains(document.activeElement)
    const keepTop = listEl.scrollTop
    const clearSearch = () => { $('file-search').value = ''; state.kbSearch = null; state.kbShown.delete('flat'); renderKbExplorer() }

    renderKbFailedBanner()

    const say = (...kids) => {
      state.kbVisibleItems = []
      listEl.hidden = true
      listEl.replaceChildren()
      stateBox.hidden = false
      stateBox.replaceChildren(...kids.filter(Boolean))
    }
    const put = ({ rows, nodes }, tail) => {
      const tailNode = !tail ? null : typeof tail === 'string' ? kbNote(tail) : tail
      state.kbVisibleItems = rows
      if (state.kbFocusIdx >= rows.length) state.kbFocusIdx = Math.max(0, rows.length - 1)
      stateBox.hidden = true
      listEl.hidden = false
      listEl.replaceChildren(...nodes, ...(tailNode ? [tailNode] : []))
      listEl.scrollTop = keepTop
      syncKbHighlight()
      if (hadTreeFocus) listEl.focus({ preventScroll: true })
    }

    if (state.mode === 'mine') {
      if (state.myFiles === 'loading' && !state.files.length) {
        $('file-count').textContent = ''
        return say(el('strong', { text: t('panel.c.kb.mine.loading') }))
      }
      const items = state.files
        .filter(f => (!projFilter || f.project?.id === projFilter)
          && (!q || `${f.title} ${f.kind || ''} ${f.author || ''} ${f.directory || ''} ${f.project?.name || ''} ${f.date || ''}`.toLowerCase().includes(q)))
        .map(fileRowToKbItem)
      $('file-count').textContent = t('panel.c.kb.mine.count', { count: items.length })
      if (!items.length) {
        return say(
          el('strong', { text: q ? t('panel.c.kb.mine.noMatch', { q: qRaw }) : t('panel.c.kb.mine.none') }),
          el('p', { text: q ? t('panel.c.kb.mine.noMatchHint') : t('panel.c.kb.mine.noneHint') }),
          q ? el('button', { type: 'button', class: 'ghost', text: t('panel.c.kb.search.clear'), onclick: clearSearch }) : null)
      }
      return put(buildKbFlat(items, it => [kindLabel(it.kind), projFilter ? '' : kbSpaceName(it), kbShortDate(it.date)].filter(Boolean).join(' · ')))
    }

    if (!state.projects.length) {
      $('file-count').textContent = ''
      return say(el('strong', { text: t('panel.c.kb.noSpaces') }), el('p', { text: t('panel.c.kb.noSpacesHint') }))
    }

    if (q) {
      const byId = new Map(state.projects.map(p => [p.id, p])), seen = new Set(), local = []
      const add = it => {
        if (seen.has(it.key)) return
        if (!`${it.title} ${it.kind || ''} ${it.author || ''} ${it.directory || ''} ${it.date || ''}`.toLowerCase().includes(q)) return
        seen.add(it.key)
        local.push(it)
      }
      for (const [ck, dir] of state.kbDirCache.entries()) {
        const proj = byId.get(ck.slice(0, ck.indexOf('::')))
        if (proj && dir.status === 'ready') for (const it of kbItemsOf(proj, dir)) add(it)
      }
      for (const f of state.files) add(fileRowToKbItem(f))
      // A space can be found by its name, like anything in it.
      for (const proj of kbSpaces()) add(kbRootItem(proj))
      local.sort((a, b) => Number(Boolean(b.root)) - Number(Boolean(a.root)) || Number(a.itemKind === 'folder') - Number(b.itemKind === 'folder')
        || String(b.date || '').localeCompare(String(a.date || '')) || kbByName(a.title, b.title))

      const run = state.kbSearch?.q === qRaw ? state.kbSearch : null
      const found = (run?.hits || []).filter(h => !seen.has(h.key) && seen.add(h.key)).sort((a, b) => b.score - a.score)
      const all = [...local, ...found]
      const looking = Boolean(run && run.status !== 'ready')
      // Where it looked, said plainly, and the rest one press away.
      // Where it looked, said plainly: every space, one, or one and some more.
      const scope = !run ? 0 : run.all ? 0 : run.spaces.length > 1 ? 2 : 1
      const said = phase => t({
        looking: ['panel.c.kb.search.lookingAll', 'panel.c.kb.search.lookingOne', 'panel.c.kb.search.lookingSome'],
        done: ['panel.c.kb.search.doneAll', 'panel.c.kb.search.doneOne', 'panel.c.kb.search.doneSome'],
        partial: ['panel.c.kb.search.partialAll', 'panel.c.kb.search.partialOne', 'panel.c.kb.search.partialSome'],
      }[phase][scope], { name: run?.spaces?.[0] ? spaceNameOf(run.spaces[0]) : '', count: run?.spaces?.length || 0 })
      const widen = run && !run.all && !looking
        ? el('button', { type: 'button', class: 'meta-link', text: t('panel.c.kb.search.widen', { count: state.projects.length }), onclick: () => { scheduleKbSearch({ all: true }); renderKbExplorer() } })
        : null
      const tail = looking ? said('looking')
        : !run ? (qRaw.length < 2 ? t('panel.c.kb.search.typeMore') : '')
          : run.failed >= run.spaces.length ? t('panel.c.kb.search.allFailed')
            : said(run.failed ? 'partial' : 'done')
      $('file-count').textContent = all.length ? t('panel.c.kb.search.count', { count: all.length }) : ''
      if (!all.length) {
        return looking
          ? say(el('strong', { text: tail }))
          : say(el('strong', { text: t('panel.c.kb.search.notFound', { q: qRaw }) }), el('p', { text: tail || t('panel.c.kb.search.tryOther') }),
              widen ? el('button', { type: 'button', class: 'primary', text: t('panel.c.kb.search.widen', { count: state.projects.length }), onclick: () => { scheduleKbSearch({ all: true }); renderKbExplorer() } }) : null,
              el('button', { type: 'button', class: 'ghost', text: t('panel.c.kb.search.clear'), onclick: clearSearch }))
      }
      // 本项目 is how the server marks a hit from the space itself (programs read it); others name where they came from.
      return put(buildKbFlat(all, it => it.root ? t('panel.c.kb.space') : [
        it.origin && it.origin !== '本项目' ? it.origin : `${kbSpaceName(it)}${it.directory ? ` / ${it.directory}` : ''}`,
        kbShortDate(it.date),
      ].filter(Boolean).join(' · ')), tail ? kbNote(tail, widen) : null)
    }

    $('file-count').textContent = ''
    put(buildKbTree())
  }

  function renderKbStudio() {
    renderKbExplorer()
    renderKbReader()
  }

  function renderFiles() { renderKbStudio() }
  function renderTree() { renderKbStudio() }

  // The spaces what I stored is in, to look at one of them; drawn again in the other language, the choice kept.
