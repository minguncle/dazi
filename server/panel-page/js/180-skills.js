  function renderFileProjectOptions() {
    const select = $('file-project')
    if (!select) return
    const picked = select.value, seen = new Map(state.files.map(f => [f.project.id, spaceNameOf(f.project)]))
    select.replaceChildren(el('option', { value: '', text: t('panel.c.kb.allSpaces') }), ...[...seen].map(([id, name]) => el('option', { value: id, text: name })))
    if (picked && seen.has(picked)) select.value = picked
  }
  async function loadFiles() {
    const data = await api('files')
    state.files = data.files || []; state.failed = data.failed || []
    renderFileProjectOptions()
    // What I stored names its rows in the tree too.
    dropKbItems()
    if ($('files')?.classList.contains('on')) renderKbStudio()
  }

  function setFileMode(which) {
    guardKbUnsaved(() => {
      state.mode = which
      state.kbFocusIdx = 0
      state.kbShown.delete('flat')
      // What is already typed is looked for across everything as soon as the tree is back in view.
      scheduleKbSearch()
      $('mode-tree').setAttribute('aria-pressed', String(which === 'tree'))
      $('mode-mine').setAttribute('aria-pressed', String(which === 'mine'))
      $('file-project').hidden = which !== 'mine'
      if (which === 'mine' && state.myFiles === 'none') {
        state.myFiles = 'loading'
        guard(async () => {
          try { await loadFiles(); state.myFiles = 'ready' } catch (error) { state.myFiles = 'none'; throw error } finally { renderKbStudio() }
        })()
      }
      renderKbStudio()
    })
  }

  const VIEWER_FRAME_SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-downloads'
  function clearViewerFrame() {
    const frame = $('viewer-frame')
    frame.hidden = true
    frame.removeAttribute('src')
    $('viewer').classList.remove('is-frame')
    $('viewer-text').hidden = false
  }
  function showFrame(title, src, foot = [], { sandbox = VIEWER_FRAME_SANDBOX } = {}) {
    const frame = $('viewer-frame')
    $('viewer-title').textContent = title
    $('viewer-text').textContent = ''
    $('viewer-text').hidden = true
    // null: no sandbox on the frame (a PDF: the browser's viewer does not start inside one).
    if (sandbox === null) frame.removeAttribute('sandbox'); else frame.setAttribute('sandbox', sandbox)
    frame.setAttribute('title', title)
    frame.src = src
    frame.hidden = false
    $('viewer').classList.add('is-frame')
    const validFoot = foot.filter(Boolean)
    $('viewer-foot').replaceChildren(...validFoot)
    $('viewer-foot').hidden = !validFoot.length
    if (!$('viewer').open) $('viewer').showModal()
  }
  function showText(title, text, foot = []) {
    clearViewerFrame()
    $('viewer-title').textContent = title
    $('viewer-text').textContent = text
    const validFoot = foot.filter(Boolean)
    $('viewer-foot').replaceChildren(...validFoot)
    $('viewer-foot').hidden = !validFoot.length
    if (!$('viewer').open) $('viewer').showModal()
  }

  let settingsReturn = 'messages', settingsWasMain = true
  function closeSettings() {
    show(settingsReturn)
    if (!settingsWasMain) $('app').classList.remove('show-main')
  }
  function show(tab) {
    if (tab === 'settings' && !$('settings').classList.contains('on')) {
      settingsReturn = ['directory', 'files'].find(id => $(id).classList.contains('on')) || 'messages'
      settingsWasMain = $('app').classList.contains('show-main')
    }
    closeAgentMenu()
    const applySwitch = () => {
      for (const name of ['messages', 'directory', 'files', 'settings']) {
        $(name).classList.toggle('on', name === tab)
        $(`tab-${name}`)?.setAttribute('aria-selected', String(name === tab))
      }
      $('settings-trigger')?.setAttribute('aria-pressed', String(tab === 'settings'))
      // Out of 设置: the 客户端 tab's shortcut is no longer being recorded, nor its update looked for.
      if (tab !== 'settings') { clientShortcutRecording = false; clearTimeout(clientUpdateWatch) }
      $('app').classList.add('show-main')
      if (tab !== 'directory') $('directory-selection-bar').hidden = true
      if (tab === 'settings') renderSettings(state.settingsTab)
      renderList()
      if (tab === 'messages' && state.current?.startsWith('group:')) {
        renderDetail()
      }
      if (tab === 'directory') guard(loadDirectory)()
      if (tab === 'files') {
        if (!state.filesLoaded) {
          state.filesLoaded = true
          state.mode = 'tree'
          $('mode-tree').setAttribute('aria-pressed', 'true')
          $('mode-mine').setAttribute('aria-pressed', 'false')
          $('file-project').hidden = true
          restoreKbOpen()
          renderKbStudio()
          if (state.myFiles === 'none') {
            state.myFiles = 'loading'
            guard(async () => {
              try { await loadFiles(); state.myFiles = 'ready' } catch (error) { state.myFiles = 'none'; throw error } finally { if ($('files')?.classList.contains('on')) renderKbStudio() }
            })()
          }
        } else {
          renderKbStudio()
        }
      }
    }
    if ($('files')?.classList.contains('on') && tab !== 'files') {
      return guardKbUnsaved(applySwitch)
    }
    applySwitch()
  }
