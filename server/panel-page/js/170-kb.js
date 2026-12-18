
  // ---- Full-Canvas Knowledge Studio & In-Place Entry Editor ----
  const LAST_SPACE_KEY = 'dazi.panel.lastSpace'
  // The kinds an entry is filed under are stored as they are (kind=原料 in its tags, and folders of the same name):
  // only what is shown is in the page's language. A kind someone typed is shown as typed.
  // 和 context-taxonomy.json 的 kinds 一致（用例核对），按分类分组。
  const KB_KINDS = {
    规范: ['brief', '审核规范', 'SOP', '做法卡', '项目说明', '岗位手册', '模板', '偏好', '边界'],
    决策: ['决策', '客户要求', '否掉的事', '热点采用记录'],
    实体: ['项目现状页', '项目脉络', '进展', '花名册', '平台规则', '产品手册', '公司介绍'],
    案例: ['经验', '卡点', '复盘', '产物', '投放验证', '数据分析报告', '调研报告'],
    原料: ['录音纪要', '会议纪要', '会议纪要原文', '逐字稿', '群聊', '邮件', 'AI 会话', '日报', '客户资料', '参考资料', '素材', '消息附件'],
  }
  const kbKindGroup = kind => Object.keys(KB_KINDS).find(type => KB_KINDS[type].includes(kind)) || ''
  const KB_KIND_KEYS = {
    规范: 'panel.c.kb.kind.norm', 决策: 'panel.c.kb.kind.decision', 案例: 'panel.c.kb.kind.case', 实体: 'panel.c.kb.kind.entity', 状态: 'panel.c.kb.kind.status', 原料: 'panel.c.kb.kind.raw', 偏好: 'panel.c.kb.kind.preference', 卡点: 'panel.c.kb.kind.blocker',
    'brief': 'panel.c.kb.kind.brief',
    '审核规范': 'panel.c.kb.kind.review',
    'SOP': 'panel.c.kb.kind.sop',
    '做法卡': 'panel.c.kb.kind.practice',
    '项目说明': 'panel.c.kb.kind.project',
    '岗位手册': 'panel.c.kb.kind.manual',
    '模板': 'panel.c.kb.kind.template',
    '边界': 'panel.c.kb.kind.boundary',
    '客户要求': 'panel.c.kb.kind.requirements',
    '否掉的事': 'panel.c.kb.kind.rejected',
    '热点采用记录': 'panel.c.kb.kind.trend',
    '项目现状页': 'panel.c.kb.kind.current',
    '项目脉络': 'panel.c.kb.kind.history',
    '进展': 'panel.c.kb.kind.progress',
    '花名册': 'panel.c.kb.kind.roster',
    '平台规则': 'panel.c.kb.kind.platform',
    '产品手册': 'panel.c.kb.kind.product',
    '公司介绍': 'panel.c.kb.kind.company',
    '经验': 'panel.c.kb.kind.experience',
    '复盘': 'panel.c.kb.kind.reviewSummary',
    '产物': 'panel.c.kb.kind.output',
    '投放验证': 'panel.c.kb.kind.validation',
    '数据分析报告': 'panel.c.kb.kind.analysis',
    '调研报告': 'panel.c.kb.kind.research',
    '录音纪要': 'panel.c.kb.kind.recording',
    '会议纪要': 'panel.c.kb.kind.minutes',
    '会议纪要原文': 'panel.c.kb.kind.minutesRaw',
    '逐字稿': 'panel.c.kb.kind.transcript',
    '群聊': 'panel.c.kb.kind.chat',
    '邮件': 'panel.c.kb.kind.email',
    'AI 会话': 'panel.c.kb.kind.aiSession',
    '日报': 'panel.c.kb.kind.daily',
    '客户资料': 'panel.c.kb.kind.client',
    '参考资料': 'panel.c.kb.kind.reference',
    '素材': 'panel.c.kb.kind.material',
    '消息附件': 'panel.c.kb.kind.attachment',
  }
  const kindLabel = kind => Object.hasOwn(KB_KIND_KEYS, kind) ? t(KB_KIND_KEYS[kind]) : String(kind || '')
  const leaf = uri => decodeURIComponent(String(uri || '').replace(/\/+$/, '').split('/').pop())
  const isEntry = name => /^\d{4}-\d{2}-\d{2}_/.test(name) && !/\.md$/i.test(name)
  const spaceNameOf = proj => proj ? (proj.personal ? t('panel.c.kb.personalSpace') : proj.name) : t('panel.c.kb.space')
  // The space a row or an entry is in, named when it is drawn (a personal space in the language of the moment).
  const kbSpaceName = item => {
    const proj = state.projects.find(p => p.id === item?.projectId) || (item?.personal ? { personal: true } : null)
    return proj ? spaceNameOf(proj) : String(item?.projectName || '')
  }
  // What went wrong with something the page keeps (a folder that could not be read, an entry, a save): the server's own
  // words as they are, or a key of the page's, said in the language of the moment when drawn.
  const kbWords = said => typeof said === 'string' ? said : said?.key ? t(said.key) : ''
  const mineAt = uri => state.files.find(f => f.uri === uri)

  let kbConfirmResolver = null
  function askKbConfirm({ title = t('panel.c.kb.confirm.title'), message = '', okText = t('panel.c.kb.confirm.ok'), cancelText = t('common.action.cancel'), danger = false } = {}) {
    const dlg = $('kb-confirm-dialog')
    if (!dlg) return Promise.resolve(confirm(message || title))
    if (kbConfirmResolver) { kbConfirmResolver(false); kbConfirmResolver = null }
    $('kb-confirm-title').textContent = title
    $('kb-confirm-body').textContent = message
    const okBtn = $('kb-confirm-ok'), cancelBtn = $('kb-confirm-cancel')
    okBtn.textContent = okText
    okBtn.className = danger ? 'danger ghost' : 'primary'
    cancelBtn.textContent = cancelText
    if (!dlg.open) dlg.showModal()
    return new Promise(resolve => { kbConfirmResolver = resolve })
  }
  function resolveKbConfirm(ans) {
    const dlg = $('kb-confirm-dialog')
    if (dlg?.open) dlg.close()
    const fn = kbConfirmResolver
    kbConfirmResolver = null
    fn?.(Boolean(ans))
  }

  function isKbDirty() {
    const ed = state.kbEditing
    if (!ed) return false
    return ed.title !== ed.origTitle || ed.content !== ed.origContent
  }

  function guardKbUnsaved(proceed) {
    if (state.kbEditing?.saving) {
      toast(t('panel.c.kb.edit.savingWait'), 'warn')
      return
    }
    if (!isKbDirty()) {
      if (state.kbEditing) state.kbEditing = null
      proceed()
      return
    }
    askKbConfirm({
      title: t('panel.c.kb.edit.unsavedTitle'),
      message: t('panel.c.kb.edit.unsavedMessage'),
      okText: t('panel.c.kb.edit.discard'),
      cancelText: t('panel.c.kb.edit.keepEditing'),
      danger: true,
    }).then(yes => {
      if (!yes) {
        $('kb-edit-body')?.focus()
        return
      }
      state.kbEditing = null
      proceed()
    })
  }

  function rememberKbSpace(projectId) {
    if (!projectId) return
    try { localStorage.setItem(LAST_SPACE_KEY, projectId) } catch { /* ignore */ }
  }
  function initialKbSpaceId() {
    if (!state.projects.length) return ''
    try {
      const saved = localStorage.getItem(LAST_SPACE_KEY)
      if (saved && state.projects.some(p => p.id === saved)) return saved
    } catch { /* ignore */ }
    return (state.projects.find(p => !p.personal) || state.projects[0])?.id || ''
  }

  function extractSubdirFromUri(uri) {
    const str = decodeURIComponent(String(uri || ''))
    const idx = str.indexOf('/沉淀/')
    if (idx < 0) return ''
    const rest = str.slice(idx + 4).replace(/\/+$/, '')
    const parts = rest.split('/')
    parts.pop()
    return parts.join('/')
  }

  const KB_NOTES_DIR = '沉淀'
  // The folders AI files into on its own (what it takes from work conversations, and the originals kept on import):
  // the kinds in memory-capture's NOTE_DIRECTORY, plus 原文件. Only right under 沉淀; a topic may name a subfolder 经验.
  const KB_AUTO_FOLDERS = ['经验', '卡点', '决策', '产物', '进展', '偏好', '边界', '原文件']
  const kbFolderTitle = seg => seg === KB_NOTES_DIR ? t('panel.c.kb.material') : seg
  function kbAutoFolder(uri) {
    const parts = normUri(uri).split('/')
    return parts.length > 1 && parts.at(-2) === KB_NOTES_DIR && KB_AUTO_FOLDERS.includes(parts.at(-1))
  }

  function parseKbTreeEntry(rawEntry, projObj) {
    const uri = String(rawEntry.uri || '')
    const seg = leaf(uri)
    const dated = /^(\d{4}-\d{2}-\d{2})_(.+)$/.exec(seg)
    const isDoc = !rawEntry.isDir || Boolean(dated && !/\.md$/i.test(seg))
    const pName = spaceNameOf(projObj)
    if (!isDoc) {
      return {
        itemKind: 'folder',
        key: `dir:${projObj.id}::${uri}`,
        projectId: projObj.id,
        projectName: pName,
        uri,
        title: kbFolderTitle(seg),
        auto: kbAutoFolder(uri),
        abstract: String(rawEntry.abstract || '').trim(),
      }
    }
    const own = state.files.find(f => f.uri === uri && (!f.project?.id || f.project.id === projObj.id)) || mineAt(uri)
    const cleanTitle = rawEntry.titleOverride || rawEntry.title || own?.title || (dated ? dated[2] : seg.replace(/\.md$/i, ''))
    const date = rawEntry.date || own?.date || (dated ? dated[1] : '')
    const dir = own?.directory ?? extractSubdirFromUri(uri)
    const isDatedNote = Boolean(dated && !/\.md$/i.test(seg) && String(uri).includes('/沉淀/'))
    return {
      itemKind: 'entry',
      key: `${projObj.id}::${uri}`,
      projectId: projObj.id,
      projectName: pName,
      personal: Boolean(projObj.personal),
      uri,
      title: cleanTitle,
      date,
      kind: rawEntry.kind || own?.kind || '',
      author: rawEntry.author || own?.author || '',
      directory: dir,
      fileId: rawEntry.fileId || own?.fileId || '',
      canWrite: own ? Boolean(own.canWrite) : (projObj.role !== 'viewer'),
      canDelete: Boolean(own || projObj.personal || projObj.role === 'owner'),
      useFilesRead: Boolean(own || isDatedNote),
      abstract: String(rawEntry.abstract || '').trim(),
      nature: String(rawEntry.nature || own?.nature || ''),
    }
  }

  function fileRowToKbItem(f) {
    const pObj = state.projects.find(p => p.id === f.project?.id) || f.project || { id: '', name: '' }
    return {
      itemKind: 'entry',
      key: `${f.project.id}::${f.uri}`,
      projectId: f.project.id,
      projectName: spaceNameOf(f.project),
      personal: Boolean(f.project.personal),
      uri: f.uri,
      title: f.title,
      date: f.date || '',
      kind: f.kind || '',
      author: f.author || '',
      directory: f.directory || '',
      fileId: f.fileId || '',
      canWrite: Boolean(f.canWrite),
      canDelete: Boolean(f.canWrite || f.mine || pObj.role === 'owner' || f.project.personal),
      useFilesRead: true,
      abstract: '',
      nature: String(f.nature || ''),
    }
  }

  // ---- The tree: spaces at the top, folders opened in place ----
  const KB_OPEN_KEY = 'dazi.panel.kbOpen'
  // A long folder comes a hundred at a time; the server itself hands over at most this many of one folder.
  const KB_PAGE = 100, KB_FLAT_PAGE = 200, KB_SERVER_CAP = 500
  // Typing looks through the spaces someone has open, a few at most: a person can be in dozens of spaces, and asking
  // every one of them on each word typed would be slow for them and heavy for the store. All of them is one press away.
  const KB_SEARCH_SPACES = 6
  const kbKey = (projectId, uri = '') => `${projectId}::${uri || ''}`
  // Names in the order a person counts them (报告_5 before 报告_50), and the way the page's language sorts them.
  const kbByName = (a, b) => fmt.compare(a, b)
  const normUri = uri => { const str = String(uri || '').replace(/\/+$/, ''); try { return decodeURIComponent(str) } catch { return str } }
  /** The person's own space first, the rest by name: with dozens of spaces the order is how one is found. */
  const kbSpaces = () => projectsByHierarchy([...state.projects].sort((a, b) => Number(Boolean(b.personal)) - Number(Boolean(a.personal)) || kbByName(spaceNameOf(a), spaceNameOf(b))))
  const kbRootItem = proj => ({ itemKind: 'folder', root: true, key: `dir:${proj.id}::`, projectId: proj.id, projectName: spaceNameOf(proj), uri: '', title: spaceNameOf(proj), abstract: '' })
  // A folder's summary can open with the store's own header block: that is not for a tooltip.
  const kbAbstract = text => plainSnippet(String(text || '').replace(/^\s*---[\s\S]*?\n---\s*/, ''), 120)
  // An entry's date (YYYY-MM-DD, a day of the calendar, not a moment): month and day this year, month and year before.
  const kbShortDate = date => {
    const [, y, m, d] = /^(\d{4})-(\d{2})(?:-(\d{2}))?/.exec(String(date || '')) || []
    if (!y) return String(date || '')
    const day = new Date(Number(y), Number(m) - 1, Number(d || 1))
    return d && Number(y) === new Date().getFullYear() ? fmt.date(day) : fmt.month(day)
  }

  // An entry's own date in full (the reader): the day, with the year.
  const kbLongDate = date => {
    const [, y, m, d] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || '')) || []
    return y ? fmt.date(new Date(Number(y), Number(m) - 1, Number(d)), { year: true }) : String(date || '')
  }

  /** One folder's listing, fetched once and shared by whoever asks while it is on its way. */
  function loadKbDir(projectId, uri = '', { silent = false, force = false } = {}) {
    if (!projectId) return Promise.resolve(null)
    const cacheKey = kbKey(projectId, uri)
    const cur = state.kbDirCache.get(cacheKey)
    if (!force && cur?.status === 'ready') return Promise.resolve(cur)
    if (!force && cur?.status === 'loading' && cur.pending) return cur.pending
    const showing = () => { if ($('files')?.classList.contains('on')) renderKbExplorer() }
    const pending = (async () => {
      try {
        const qs = `project=${encodeURIComponent(projectId)}${uri ? `&uri=${encodeURIComponent(uri)}` : ''}`
        const listed = await api(`tree?${qs}`)
        const next = {
          status: 'ready',
          uri: listed.uri || uri,
          abstract: String(listed.abstract || '').trim(),
          entries: Array.isArray(listed.entries) ? listed.entries.map(e => ({ ...e })) : [],
          empty: Boolean(listed.empty),
          error: '',
        }
        state.kbDirCache.set(cacheKey, next)
        // The two folders nearly everyone opens next are read ahead, so they open at once.
        if (!uri) for (const top of next.entries.filter(e => e.isDir && (leaf(e.uri) === '沉淀' || leaf(e.uri) === '知识库')).slice(0, 2)) loadKbDir(projectId, top.uri, { silent: true })
        showing()
        return next
      } catch (err) {
        if (err instanceof Expired) { gate(t('panel.c.common.sessionExpired')); return null }
        const failed = { status: 'error', uri, abstract: '', entries: [], empty: false, error: err.message || { key: 'panel.c.kb.tree.readFailed' } }
        state.kbDirCache.set(cacheKey, failed)
        showing()
        return failed
      }
    })()
    state.kbDirCache.set(cacheKey, { status: 'loading', uri, abstract: '', entries: [], empty: false, error: '', pending })
    if (!silent) showing()
    return pending
  }

  /** What a folder holds, folders first and then entries newest first; worked out once per listing. */
  function kbItemsOf(proj, dir) {
    if (!dir.items) {
      const parsed = (dir.entries || []).map(e => parseKbTreeEntry(e, proj))
      dir.items = [
        ...parsed.filter(x => x.itemKind === 'folder' && !x.auto).sort((a, b) => kbByName(a.title, b.title)),
        ...parsed.filter(x => x.itemKind === 'entry').sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || kbByName(a.title, b.title)),
        ...parsed.filter(x => x.auto).sort((a, b) => KB_AUTO_FOLDERS.indexOf(a.title) - KB_AUTO_FOLDERS.indexOf(b.title)),
      ]
    }
    return dir.items
  }
  const dropKbItems = () => { for (const dir of state.kbDirCache.values()) dir.items = null }
  // In the other language what a folder holds is worked out again (the order names sort in, a personal space's name),
  // and so is the list of spaces to pick from; relocalize() then draws the files view.
  I18N.onChange(() => { dropKbItems(); renderFileProjectOptions() })

  function saveKbOpen() { saveJson(KB_OPEN_KEY, [...state.kbOpen].slice(-60)) }
  /** The folders left open last time open again; with none, the space last used does. */
  function restoreKbOpen() {
    const saved = loadJson(KB_OPEN_KEY, []), mine = new Set(state.projects.map(p => p.id))
    state.kbOpen = new Set((Array.isArray(saved) ? saved : []).filter(k => typeof k === 'string' && mine.has(k.slice(0, k.indexOf('::')))))
    if (![...state.kbOpen].some(k => k.endsWith('::'))) {
      const first = initialKbSpaceId()
      if (first) state.kbOpen.add(kbKey(first))
    }
    state.kbSpaceId ||= initialKbSpaceId()
  }

  function toggleKbFolder(projectId, uri, open) {
    const key = kbKey(projectId, uri), next = open ?? !state.kbOpen.has(key)
    if (next) state.kbOpen.add(key)
    else state.kbOpen.delete(key)
    state.kbSpaceId = projectId
    rememberKbSpace(projectId)
    saveKbOpen()
    renderKbExplorer()
  }

  function showKbTreeMode() {
    const search = $('file-search')
    if (search?.value) { search.value = ''; state.kbSearch = null; state.kbShown.delete('flat') }
    state.mode = 'tree'
    $('mode-tree')?.setAttribute('aria-pressed', 'true')
    $('mode-mine')?.setAttribute('aria-pressed', 'false')
    if ($('file-project')) $('file-project').hidden = true
  }

  /** Opens the tree down to one entry or folder and puts it in view: where a thing found by search, or being read, is kept. */
  async function revealKbEntry(projectId, uri, { openSelf = false } = {}) {
    const proj = state.projects.find(p => p.id === projectId)
    if (!proj) return
    showKbTreeMode()
    const target = normUri(uri)
    let at = ''
    for (let depth = 0; depth < 16; depth++) {
      state.kbOpen.add(kbKey(projectId, at))
      const dir = await loadKbDir(projectId, at, { silent: true })
      if (!dir || dir.status !== 'ready') break
      const items = kbItemsOf(proj, dir)
      // The row on the way (or the target itself) may be past the first page: what AI files sits last, after everything
      // people stored. Show pages up to it, or the tree opens with the row out of sight.
      const onPath = items.findIndex(it => normUri(it.uri) === target || (it.itemKind === 'folder' && target.startsWith(`${normUri(it.uri)}/`)))
      const pageKey = kbKey(projectId, at)
      if (onPath >= (state.kbShown.get(pageKey) || KB_PAGE)) state.kbShown.set(pageKey, Math.ceil((onPath + 1) / KB_PAGE) * KB_PAGE)
      const down = items.filter(it => it.itemKind === 'folder' && (normUri(it.uri) === target ? openSelf : target.startsWith(`${normUri(it.uri)}/`)))
        .sort((a, b) => normUri(b.uri).length - normUri(a.uri).length)[0]
      if (!down) break
      at = down.uri
    }
    state.kbSpaceId = projectId
    rememberKbSpace(projectId)
    saveKbOpen()
    renderKbExplorer()
    const idx = state.kbVisibleItems.findIndex(r => r.item?.projectId === projectId && r.kind !== 'more' && normUri(r.item.uri) === target)
    if (idx < 0) return
    state.kbFocusIdx = idx
    if ($('tree')) $('tree').dataset.keys = '1'
    syncKbHighlight({ scroll: true, block: 'center' })
  }

  // What is typed is matched at once against what the page already holds, and a moment later looked for across every
  // space on the server: the folders someone has opened are a small part of what is kept.
  let kbSearchTimer = 0
  function kbSearchSpaces(all) {
    const order = kbSpaces().sort((a, b) => Number(b.id === state.kbSpaceId) - Number(a.id === state.kbSpaceId))
    if (all) return order
    const open = order.filter(p => p.id === state.kbSpaceId || state.kbOpen.has(kbKey(p.id)))
    return (open.length ? open : order.slice(0, 1)).slice(0, KB_SEARCH_SPACES)
  }
  function scheduleKbSearch({ all = false } = {}) {
    clearTimeout(kbSearchTimer)
    const q = ($('file-search')?.value || '').trim()
    if (state.mode !== 'tree' || q.length < 2) { state.kbSearch = null; return }
    if (state.kbSearch?.q === q && (state.kbSearch.all || !all)) return
    const spaces = kbSearchSpaces(all)
    state.kbSearch = { q, spaces, all: spaces.length >= state.projects.length, status: 'waiting', hits: [], failed: 0 }
    kbSearchTimer = setTimeout(() => runKbSearch(q), all ? 0 : 420)
  }
  async function runKbSearch(q) {
    const run = state.kbSearch
    if (!run || run.q !== q || run.status !== 'waiting') return
    run.status = 'loading'
    renderKbExplorer()
    const spaces = run.spaces
    let next = 0, expired = false
    const one = async proj => {
      try {
        const data = await api('search', { method: 'POST', body: { project: proj.id, q } })
        if (state.kbSearch !== run) return
        for (const r of data.results || []) run.hits.push({ ...parseKbTreeEntry({ uri: r.uri, isDir: false, abstract: r.abstract, nature: r.nature }, proj), origin: String(r.origin || ''), score: Number(r.score) || 0 })
      } catch (err) {
        if (err instanceof Expired) { expired = true; return }
        run.failed++
      }
      if (state.kbSearch === run) renderKbExplorer()
    }
    await Promise.all(Array.from({ length: Math.min(3, spaces.length) }, async () => { while (next < spaces.length && state.kbSearch === run && !expired) await one(spaces[next++]) }))
    if (expired) return gate(t('panel.c.common.sessionExpired'))
    if (state.kbSearch !== run) return
    run.status = 'ready'
    renderKbExplorer()
  }

  function syncKbHighlight({ scroll = false, block = 'nearest' } = {}) {
    const listEl = $('tree')
    if (!listEl) return
    listEl.querySelectorAll('.kb-row').forEach((b, idx) => {
      if (idx === state.kbFocusIdx) {
        b.setAttribute('data-kb-active', 'true')
        if (scroll) b.scrollIntoView({ block })
      } else {
        b.removeAttribute('data-kb-active')
      }
    })
  }

  function renderKbFailedBanner() {
    const banner = $('file-failed')
    if (!banner) return
    if (!state.failed.length) {
      banner.hidden = true
      banner.replaceChildren()
      return
    }
    banner.hidden = false
    banner.replaceChildren(
      el('span', {},
        el('strong', { text: t('panel.c.kb.failedSpaces') }),
        el('span', { text: fmt.list(state.failed) })),
      el('button', {
        type: 'button',
        class: 'ghost',
        onclick: () => {
          state.myFiles = 'loading'
          renderKbStudio()
          guard(async () => {
            try { await loadFiles(); state.myFiles = 'ready' } catch (e) { state.myFiles = 'none'; throw e } finally { renderKbStudio() }
          })()
        },
      }, icon('refresh', 13), el('span', { text: t('panel.c.common.retry') })))
  }

  function renderKbInlineNodes(text) {
    const str = String(text || '')
    const out = []
    // A picture is not loaded here (the page fetches nothing from other sites): it becomes a link to it.
    const re = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\))|(\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))/g
    let last = 0, m
    while ((m = re.exec(str)) !== null) {
      if (m.index > last) out.push(...renderRichBodyNodes(str.slice(last, m.index)))
      if (m[1]) {
        out.push(el('code', { class: 'kb-inline-code', text: m[1].slice(1, -1) }))
      } else if (m[2]) {
        out.push(el('strong', { text: m[2].slice(2, -2) }))
      } else if (m[3]) {
        out.push(el('a', { class: 'body-link', href: m[5], target: '_blank', rel: 'noopener noreferrer', text: m[4].trim() ? t('panel.c.kb.reader.image', { name: m[4].trim() }) : t('panel.c.kb.reader.imageOpen') }))
      } else if (m[6]) {
        out.push(el('a', { class: 'body-link', href: m[8], target: '_blank', rel: 'noopener noreferrer', text: m[7] }))
      }
      last = m.index + m[0].length
    }
    if (last < str.length) out.push(...renderRichBodyNodes(str.slice(last)))
    return out.length ? out : [document.createTextNode(str)]
  }

  // A Markdown table: a row of cells between pipes, then a line of dashes under it. Tables turned out of web pages,
  // spreadsheets and CSV files come this way; a pipe inside a cell is written \| and a line break inside it <br>.
  // The line of dashes is checked cell by cell, so a long line costs its length once.
  const KB_TABLE_RULE = /^:?-{3,}:?$/
  const isKbTableRule = line => {
    const s = String(line || '').trim()
    if (!s.includes('-') || s.length > 20000) return false
    return s.replace(/^\|/, '').replace(/\|$/, '').split('|').every(cell => KB_TABLE_RULE.test(cell.trim()))
  }
  const isKbTableStart = (lines, at) => /^\s*\|/.test(lines[at] || '') && isKbTableRule(lines[at + 1])
  // Past this a table would be more cells than a page can draw: it is shown as the text it is.
  const KB_TABLE_MAX_COLUMNS = 64, KB_TABLE_MAX_ROWS = 2000
  function splitKbTableRow(line) {
    let s = String(line).trim()
    if (s.startsWith('|')) s = s.slice(1)
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1)
    const cells = []
    let cur = ''
    for (let k = 0; k < s.length; k++) {
      if (s[k] === '\\' && s[k + 1] === '|') { cur += '|'; k++; continue }
      if (s[k] === '|') { cells.push(cur.trim()); cur = ''; continue }
      cur += s[k]
    }
    cells.push(cur.trim())
    return cells
  }
  function renderKbTable(head, rows) {
    let width = head.length
    for (const row of rows) width = Math.max(width, row.length)
    const cell = (tag, text) => el(tag, {}, ...String(text || '').split(/<br\s*\/?>/i).flatMap((part, n) => [...(n ? [el('br')] : []), ...(part ? renderKbInlineNodes(part) : [])]))
    const line = (tag, row) => el('tr', {}, ...Array.from({ length: width }, (_, n) => cell(tag, row[n])))
    return el('div', { class: 'kb-table-wrap' },
      el('table', {}, el('thead', {}, line('th', head)), el('tbody', {}, ...rows.map(row => line('td', row)))))
  }

  function renderKbMarkdown(rawContent, docTitle = '') {
    const wrap = el('div', { class: 'kb-prose' })
    const lines = String(rawContent || '').replace(/\r\n/g, '\n').split('\n')
    let i = 0
    // Skip redundant leading `# <Title>` when it matches the header title above
    while (i < lines.length && !lines[i].trim()) i++
    if (i < lines.length && /^#\s+/.test(lines[i])) {
      const h1Text = lines[i].replace(/^#\s+/, '').trim()
      if (docTitle && h1Text === docTitle.trim()) {
        i++
        while (i < lines.length && !lines[i].trim()) i++
      }
    }

    while (i < lines.length) {
      const line = lines[i]
      if (!line.trim()) { i++; continue }
      if (/^```/.test(line.trim())) {
        const codeLines = []
        i++
        while (i < lines.length && !/^```/.test(lines[i].trim())) {
          codeLines.push(lines[i])
          i++
        }
        if (i < lines.length) i++
        wrap.append(el('pre', { text: codeLines.join('\n') }))
        continue
      }
      if (isKbTableStart(lines, i)) {
        const start = i
        i += 2
        while (i < lines.length && /^\s*\|/.test(lines[i])) i++
        const head = splitKbTableRow(lines[start]), rows = lines.slice(start + 2, i).map(splitKbTableRow)
        let widest = head.length
        for (const row of rows) widest = Math.max(widest, row.length)
        wrap.append(widest > KB_TABLE_MAX_COLUMNS || rows.length > KB_TABLE_MAX_ROWS ? el('pre', { text: lines.slice(start, i).join('\n') }) : renderKbTable(head, rows))
        continue
      }
      const hMatch = /^(#{1,4})\s+(.+)$/.exec(line)
      if (hMatch) {
        const tag = `h${Math.min(4, hMatch[1].length)}`
        wrap.append(el(tag, {}, ...renderKbInlineNodes(hMatch[2].trim())))
        i++
        continue
      }
      if (/^(?:---+|\*\*\*+)$/.test(line.trim())) {
        wrap.append(el('hr'))
        i++
        continue
      }
      if (/^>\s?/.test(line)) {
        const qLines = []
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          qLines.push(lines[i].replace(/^>\s?/, ''))
          i++
        }
        wrap.append(el('blockquote', {}, ...renderKbInlineNodes(qLines.join('\n'))))
        continue
      }
      if (/^\s*[-*+]\s+/.test(line)) {
        const ul = el('ul')
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          ul.append(el('li', {}, ...renderKbInlineNodes(lines[i].replace(/^\s*[-*+]\s+/, ''))))
          i++
        }
        wrap.append(ul)
        continue
      }
      if (/^\s*\d+[.)]\s+/.test(line)) {
        // A numbered list broken by a nested one goes on with its own number ("2."), not from 1 again.
        const first = Number(/^\s*(\d+)/.exec(line)[1])
        const ol = el('ol', first > 1 ? { start: String(first) } : {})
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
          ol.append(el('li', {}, ...renderKbInlineNodes(lines[i].replace(/^\s*\d+[.)]\s+/, ''))))
          i++
        }
        wrap.append(ol)
        continue
      }
      // The line that got here always goes in: one that looks like a block but was not taken as one (an empty "# ")
      // would otherwise be looked at again and again, and the page would hang.
      const para = [lines[i++]]
      while (i < lines.length && lines[i].trim() && !/^(?:#{1,4}\s|```|>\s?|---+|\*\*\*+|\s*[-*+]\s+|\s*\d+[.)]\s+)/.test(lines[i]) && !isKbTableStart(lines, i)) {
        para.push(lines[i])
        i++
      }
      wrap.append(el('p', {}, ...renderKbInlineNodes(para.join('\n'))))
    }
    if (!wrap.firstElementChild) wrap.append(el('p', { class: 'chat-head-meta', text: t('panel.c.kb.reader.noContent') }))
    return wrap
  }

  // The kept original, when the server names it: a web page small enough can be shown as it looks, and `edited` says
  // the text has been changed since it was turned out of the original (which is then the version from before).
  const kbOriginalOf = res => res?.original && typeof res.original === 'object' && /^[0-9a-f]{32}$/.test(String(res.original.id || ''))
    ? { id: String(res.original.id), name: String(res.original.name || ''), size: Number(res.original.size) || 0, preview: res.original.preview === true, edited: res.original.edited === true }
    : null

  // The entry the reader last failed on, so its message can offer another try without the row being found again.
  let kbRetryItem = null
  /**
   * Where an entry is kept now: its folder is fetched again and the entry is found again by the address it had, or by
   * the day and title it carries when it was renamed. Null when it is no longer there at all.
   */
  async function refindKbEntry(item) {
    const parts = String(item.uri || '').replace(/\/+$/, '').split('/')
    const dir = await loadKbDir(item.projectId, parts.slice(0, -1).join('/'), { force: true })
    const entries = Array.isArray(dir?.entries) ? dir.entries : []
    if (entries.some(e => e.uri === item.uri)) return { uri: item.uri }
    const named = /^(\d{4}-\d{2}-\d{2})_(.+)$/.exec(leaf(item.uri))
    if (!named) return null
    const same = entries.find(e => {
      const other = /^(\d{4}-\d{2}-\d{2})_(.+)$/.exec(leaf(e.uri))
      return other && other[1] === named[1] && (other[2] === named[2] || other[2].startsWith(`${named[2]}-`))
    })
    return same ? { uri: same.uri } : null
  }

  async function openKbEntry(item, { skipUnsavedGuard = false } = {}) {
    const run = async () => {
      state.kbSelectedKey = item.key
      state.kbDocLoading = true
      state.kbDocError = ''
      state.kbEditing = null
      state.kbClassifying = false
      state.kbLockTipOpen = false
      state.kbPreview = null
      // A view chosen on an entry holds while it stays open: a changed entry opens on its text each time.
      state.kbViewFor = ''
      state.kbMobileDetail = true
      const reqId = ++state.kbReqSeq
      renderKbStudio()

      const where = `project=${encodeURIComponent(item.projectId)}`
      const fetchAt = async uri => {
        if (item.useFilesRead) {
          try {
            return await api(`files/read?${where}&uri=${encodeURIComponent(uri)}`)
          } catch (e) {
            if (e.status === 400 || e.status === 403 || e.status === 404) return await api(`tree/read?${where}&uri=${encodeURIComponent(uri)}`)
            throw e
          }
        }
        return api(`tree/read?${where}&uri=${encodeURIComponent(uri)}`)
      }
      const failed = message => {
        kbRetryItem = item
        state.kbDocLoading = false
        state.kbDocError = message || { key: 'panel.c.kb.reader.readFailed' }
        renderKbReader()
      }
      let res = null
      const askedAt = Date.now()
      try {
        res = await fetchAt(item.uri)
      } catch (err) {
        if (err instanceof Expired) return gate(t('panel.c.common.sessionExpired'))
        if (state.kbReqSeq !== reqId) return
        // What the page lists can be older than what is stored (an entry updated, renamed or deleted elsewhere). Being
        // told so is not the end of it: the folder is fetched again, and the entry opens where it is now — which also
        // puts the listing right, so the page never has to be reopened to see it.
        if (err.code !== 'NOTE_MOVED') return failed(err.message)
        const again = await refindKbEntry(item)
        if (state.kbReqSeq !== reqId) return
        if (!again) return failed(t('panel.c.kb.reader.gone'))
        if (again.uri !== item.uri) {
          item = { ...item, uri: again.uri, key: kbKey(item.projectId, again.uri) }
          state.kbSelectedKey = item.key
        }
        try {
          res = await fetchAt(again.uri)
        } catch (retryErr) {
          if (retryErr instanceof Expired) return gate(t('panel.c.common.sessionExpired'))
          if (state.kbReqSeq !== reqId) return
          return failed(retryErr.message)
        }
      }
      if (state.kbReqSeq !== reqId) return

      const tags = Array.isArray(res.tags) ? res.tags.map(String) : []
      const tagLookup = key => tags.find(tagText => tagText.startsWith(`${key}=`))?.slice(key.length + 1) || ''
      const own = state.files.find(f => f.uri === (res.uri || item.uri) && f.project?.id === item.projectId) || mineAt(res.uri || item.uri)
      const projObj = state.projects.find(p => p.id === item.projectId)
      const resolvedUri = res.uri || item.uri
      const seg = leaf(resolvedUri)
      const dated = /^(\d{4}-\d{2}-\d{2})_(.+)$/.exec(seg)
      const resolvedTitle = res.title || own?.title || item.title || (dated ? dated[2] : seg.replace(/\.md$/i, ''))
      const resolvedKind = own?.kind || item.kind || tagLookup('kind') || tagLookup('type') || ''
      const resolvedAuthor = own?.author || item.author || tagLookup('来源人') || ''
      const resolvedDate = own?.date || item.date || tagLookup('日期') || (dated ? dated[1] : '')
      const resolvedDir = own?.directory ?? item.directory ?? extractSubdirFromUri(resolvedUri)
      // The server names the original itself now; the 原文件 line may have been edited out of the text.
      // The original-file line the server writes into an entry (context.entry.original), in either language.
      const resolvedFileId = own?.fileId || item.fileId || kbOriginalOf(res)?.id || /(?:文件 ID|file ID) `([0-9a-f]{32})`/i.exec(res.content || '')?.[1] || ''
      const isDatedEntry = Boolean(dated && !/\.md$/i.test(seg) && String(resolvedUri).includes('/沉淀/'))
      const canWriteSpace = projObj ? projObj.role !== 'viewer' : Boolean(item.canWrite)

      state.kbDocLoading = false
      state.kbDocError = ''
      state.kbDoc = {
        key: `${item.projectId}::${resolvedUri}`,
        projectId: item.projectId,
        projectName: item.projectName || spaceNameOf(projObj),
        uri: resolvedUri,
        title: resolvedTitle,
        nature: String(res.nature || (Array.isArray(res.tags) ? res.tags : []).map(String).find(tag => /^性质=/.test(tag))?.slice(3).replace(/^ai/i, 'AI') || item.nature || ''),
        content: String(res.content ?? ''),
        truncated: Boolean(res.truncated),
        kind: resolvedKind,
        author: resolvedAuthor,
        date: resolvedDate,
        directory: resolvedDir,
        fileId: resolvedFileId,
        editable: typeof res.editable === 'boolean' ? res.editable : undefined,
        rev: typeof res.rev === 'string' ? res.rev : '',
        editBlocked: typeof res.editBlocked === 'string' ? res.editBlocked : '',
        original: kbOriginalOf(res),
        canClassify: Boolean(canWriteSpace && (own || isDatedEntry)),
        canDelete: Boolean((own && own.canWrite) || (canWriteSpace && isDatedEntry && (projObj?.role === 'owner' || projObj?.personal || own?.mine))),
        useFilesRead: Boolean(item.useFilesRead || own),
      }
      if (state.kbTagged?.key === state.kbDoc.key && state.kbTagged.rev === state.kbDoc.rev && state.kbTagged.at >= askedAt) Object.assign(state.kbDoc, state.kbTagged.set)
      state.kbSelectedKey = state.kbDoc.key
      if (resolvedKind || resolvedAuthor || resolvedDate) {
        for (const [ck, dir] of state.kbDirCache.entries()) {
          if (!ck.startsWith(`${item.projectId}::`) || !Array.isArray(dir.entries)) continue
          for (const e of dir.entries) {
            if (e.uri === resolvedUri) {
              dir.items = null
              if (resolvedKind) e.kind = resolvedKind
              if (resolvedAuthor) e.author = resolvedAuthor
              if (resolvedDate) e.date = resolvedDate
            }
          }
        }
      }
      renderKbStudio()
    }
    if (skipUnsavedGuard) {
      state.kbEditing = null
      return run()
    }
    guardKbUnsaved(run)
  }

  function syncRenamedKbEntry(projectId, oldUri, newUri, newTitle) {
    for (const f of state.files) {
      if (f.project?.id === projectId && f.uri === oldUri) {
        f.uri = newUri
        f.title = newTitle
      }
    }
    for (const [cacheKey, dir] of state.kbDirCache.entries()) {
      if (!cacheKey.startsWith(`${projectId}::`) || !Array.isArray(dir.entries)) continue
      for (const e of dir.entries) {
        if (e.uri === oldUri) {
          e.uri = newUri
          e.titleOverride = newTitle
          dir.items = null
        }
      }
    }
  }

  function removeDeletedKbEntry(projectId, targetUri) {
    state.files = state.files.filter(f => !(f.project?.id === projectId && f.uri === targetUri))
    for (const [cacheKey, dir] of state.kbDirCache.entries()) {
      if (!cacheKey.startsWith(`${projectId}::`) || !Array.isArray(dir.entries)) continue
      dir.entries = dir.entries.filter(e => e.uri !== targetUri)
      dir.items = null
    }
  }

  function enterKbEdit() {
    const doc = state.kbDoc
    if (!doc || doc.editable !== true) return
    state.kbClassifying = false
    state.kbEditing = {
      origTitle: doc.title,
      origContent: doc.content,
      title: doc.title,
      content: doc.content,
      saving: false,
      error: null,
    }
    renderKbReader()
    requestAnimationFrame(() => {
      const bodyEl = $('kb-edit-body')
      if (bodyEl) {
        bodyEl.focus()
        bodyEl.setSelectionRange(0, 0)
        bodyEl.scrollTop = 0
      }
    })
  }

  function cancelKbEdit() {
    if (!state.kbEditing || state.kbEditing.saving) return
    guardKbUnsaved(() => {
      state.kbEditing = null
      renderKbReader()
    })
  }

  async function saveKbEdit() {
    const doc = state.kbDoc, ed = state.kbEditing
    if (!doc || !ed || ed.saving) return
    const nextTitle = String(ed.title || '').trim()
    const nextContent = String(ed.content ?? '')
    if (!nextTitle) {
      ed.error = { kind: 'invalid', message: { key: 'panel.c.kb.edit.titleEmpty' } }
      renderKbEditAlert()
      $('kb-edit-title')?.focus()
      return
    }
    if (!nextContent.trim()) {
      ed.error = { kind: 'invalid', message: { key: 'panel.c.kb.edit.bodyEmpty' } }
      renderKbEditAlert()
      $('kb-edit-body')?.focus()
      return
    }

    ed.saving = true
    ed.error = null
    syncKbEditorSaveState()

    let updated
    try {
      updated = await api('files/update', {
        method: 'POST',
        body: {
          project: doc.projectId,
          uri: doc.uri,
          rev: doc.rev,
          ...(nextTitle !== doc.title ? { title: nextTitle } : {}),
          content: nextContent,
        },
      })
    } catch (err) {
      if (err instanceof Expired) return gate(t('panel.c.common.sessionExpired'))
      ed.saving = false
      if (err.status === 409 && err.code === 'NOTE_LOCKED') {
        const reason = err.message || { key: 'panel.c.kb.edit.locked' }
        doc.editable = false
        doc.editBlocked = reason
        state.kbEditing = null
        toast(kbWords(reason), 'warn')
        renderKbReader()
        return
      }
      if (err.status === 409 && err.code === 'NOTE_CHANGED') {
        ed.error = { kind: 'changed', message: err.message || { key: 'panel.c.kb.edit.changed' } }
      } else if (err.status === 403) {
        ed.error = { kind: 'forbidden', message: err.message || { key: 'panel.c.kb.edit.forbidden' } }
        toast(kbWords(ed.error.message), 'bad')
      } else {
        ed.error = { kind: 'invalid', message: err.message || { key: 'panel.c.kb.edit.saveFailed' } }
      }
      syncKbEditorSaveState()
      renderKbEditAlert()
      return
    }

    const oldUri = doc.uri
    const newUri = updated?.uri || oldUri
    const finalTitle = updated?.title || nextTitle
    doc.uri = newUri
    doc.title = finalTitle
    doc.content = updated?.content ?? nextContent
    doc.truncated = Boolean(updated?.truncated)
    if (typeof updated?.rev === 'string') doc.rev = updated.rev
    if (typeof updated?.editable === 'boolean') doc.editable = updated.editable
    if (typeof updated?.editBlocked === 'string') doc.editBlocked = updated.editBlocked
    // Whether a kept original is now the version from before is the answer's to say: the text saved as it was, or only
    // given a new title, leaves it as it was. An answer that does not say goes by whether the text was changed here.
    if (doc.original) doc.original = { ...doc.original, ...(kbOriginalOf(updated) ?? { edited: doc.original.edited || nextContent !== ed.origContent }) }
    doc.key = `${doc.projectId}::${newUri}`
    state.kbSelectedKey = doc.key

    syncRenamedKbEntry(doc.projectId, oldUri, newUri, finalTitle)
    state.kbEditing = null
    renderKbStudio()
    toast(t('panel.c.kb.edit.saved'))
  }

  function syncKbEditorSaveState() {
    const ed = state.kbEditing
    const saveBtn = $('kb-edit-save'), cancelBtn = $('kb-edit-cancel'), titleIn = $('kb-edit-title'), bodyIn = $('kb-edit-body'), statusTxt = $('kb-edit-dirty')
    if (!ed) return
    const dirty = isKbDirty()
    if (statusTxt) statusTxt.textContent = ed.saving ? t('common.state.saving') : (dirty ? t('panel.c.kb.edit.dirty') : t('panel.c.kb.edit.editing'))
    if (saveBtn) {
      saveBtn.disabled = Boolean(ed.saving)
      saveBtn.textContent = ed.saving ? t('panel.c.kb.edit.savingButton') : t('common.action.save')
    }
    if (cancelBtn) cancelBtn.disabled = Boolean(ed.saving)
    if (titleIn) titleIn.readOnly = Boolean(ed.saving)
    if (bodyIn) bodyIn.readOnly = Boolean(ed.saving)
  }

  function renderKbEditAlert() {
    const host = $('kb-edit-alert-host')
    const ed = state.kbEditing, doc = state.kbDoc
    if (!host) return
    if (!ed?.error) {
      host.hidden = true
      host.replaceChildren()
      return
    }
    host.hidden = false
    const isChanged = ed.error.kind === 'changed'
    host.replaceChildren(
      el('div', { class: `kb-edit-alert${isChanged ? ' warn' : ''}`, role: 'alert' },
        el('span', { text: kbWords(ed.error.message) }),
        isChanged && doc ? el('button', {
          type: 'button',
          class: 'primary',
          text: t('panel.c.kb.edit.reload'),
          onclick: () => openKbEntry({
            key: doc.key,
            projectId: doc.projectId,
            projectName: doc.projectName,
            uri: doc.uri,
            title: doc.title,
            date: doc.date,
            kind: doc.kind,
            author: doc.author,
            directory: doc.directory,
            fileId: doc.fileId,
            canWrite: doc.canClassify,
            useFilesRead: doc.useFilesRead,
          }, { skipUnsavedGuard: true }),
        }) : null))
  }

  function buildDocBreadcrumbs(doc) {
    const proj = state.projects.find(p => p.id === doc.projectId)
    const labels = [proj ? spaceNameOf(proj) : (doc.projectName || spaceNameOf(null))]
    const str = normUri(doc.uri)
    if (str.includes('/沉淀/')) {
      // Where the space lists what is under 沉淀 at its first level, the trail does too.
      const root = state.kbDirCache.get(kbKey(doc.projectId))
      const lifted = root?.status === 'ready' && !root.entries.some(e => leaf(e.uri) === KB_NOTES_DIR)
        && root.entries.some(e => normUri(e.uri).includes(`/${KB_NOTES_DIR}/`))
      labels.push(...(lifted ? [] : [t('panel.c.kb.material')]), ...String(doc.directory || '').split('/').filter(Boolean))
    } else {
      const cut = str.lastIndexOf('/'), parent = cut > 9 ? leaf(str.slice(0, cut)) : ''
      if (parent && parent !== doc.projectName) labels.push(parent)
    }
    // Where it is kept, and one press from seeing it there: the tree opens down to it.
    const locate = () => revealKbEntry(doc.projectId, doc.uri)
    const nodes = []
    labels.forEach((label, idx) => {
      if (idx > 0) nodes.push(el('span', { class: 'kb-crumb-sep', text: '/' }))
      nodes.push(el('button', { type: 'button', class: 'kb-crumb-btn', text: label, title: t('panel.c.kb.reader.locate'), onclick: locate }))
    })
    return el('nav', { class: 'kb-crumbs', 'aria-label': t('panel.c.kb.reader.where') }, ...nodes)
  }
