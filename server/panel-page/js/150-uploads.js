
  // ---- Signature Grok Floating Sculptural Input Dock ----
  const ATTACH_MAX = 10
  let uploadSeq = 0
  const newTray = () => ({ files: [], entries: [] })
  const trayCount = tray => (tray?.files.length || 0) + (tray?.entries.length || 0)
  const trayBusy = tray => (tray?.files || []).some(f => f.state === 'uploading')
  const trayFailed = tray => (tray?.files || []).some(f => f.state === 'failed')
  // What was still going up for a message that will not be sent is stopped.
  const dropTray = tray => {
    for (const f of tray?.files || []) {
      f.xhr?.abort()
      if (f.previewUrl && !f.cachedGlobally) {
        try { URL.revokeObjectURL(f.previewUrl) } catch { /* ignore */ }
      }
    }
  }
  const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files')
  const pastedFiles = e => {
    const direct = [...(e.clipboardData?.files || [])].filter(Boolean)
    if (direct.length) return direct
    const out = []
    for (const item of [...(e.clipboardData?.items || [])]) {
      if (item.kind !== 'file') continue
      const f = item.getAsFile?.()
      if (f) out.push(f)
    }
    return out
  }
  const droppedFiles = e => {
    const items = [...(e.dataTransfer?.items || [])]
    if (items.length && items.some(it => typeof it.webkitGetAsEntry === 'function')) {
      const out = []
      let skippedDir = false
      for (const it of items) {
        if (it.kind !== 'file') continue
        const entry = it.webkitGetAsEntry?.()
        if (entry?.isDirectory) { skippedDir = true; continue }
        const f = it.getAsFile?.()
        if (f) out.push(f)
      }
      if (skippedDir) toast(t('panel.a.upload.folder'), 'warn')
      return out
    }
    return [...(e.dataTransfer?.files || [])]
  }
  /** Files dropped on this part of the page go up for whatever `take` says they are for, when it says it takes them. */
  function dropTarget(node, take) {
    let depth = 0
    node.addEventListener('dragenter', e => { if (!hasFiles(e) || !take()) return; e.preventDefault(); depth++; node.classList.add('dragging') })
    node.addEventListener('dragover', e => { if (!hasFiles(e) || !take()) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy' })
    node.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) node.classList.remove('dragging') })
    node.addEventListener('drop', e => { depth = 0; node.classList.remove('dragging'); if (!hasFiles(e) || !take()) return; e.preventDefault(); e.stopPropagation(); const files = droppedFiles(e); if (files.length) take(files) })
  }

  function startLocalUpload(tray, item, file, redraw) {
    item.state = 'uploading'
    item.error = ''
    item.progress = undefined
    const redrawProgress = (() => { let at = 0; return () => { const now = Date.now(); if (now - at < 1000) return; at = now; (tray.redraw || redraw)() } })()
    const waitOnline = signal => navigator.onLine === false
      ? new Promise((resolve, reject) => {
          let timer
          const cleanup = () => { clearTimeout(timer); window.removeEventListener('online', on); signal?.removeEventListener('abort', onAbort) }
          const on = () => { cleanup(); resolve() }
          const onAbort = () => { cleanup(); reject(new DOMException('The operation was aborted', 'AbortError')) }
          timer = setTimeout(() => { cleanup(); reject(new Error(t('panel.a.upload.offlineTimeout'))) }, 600000)
          window.addEventListener('online', on, { once: true })
          signal?.addEventListener('abort', onAbort, { once: true })
          if (signal?.aborted) onAbort()
        })
      : Promise.resolve()
    const large = state.fileLimits.largeUploads && file.size > (state.fileLimits.largeFrom || 20 * 1024 * 1024)
    // A large file: Dazi is asked to start it, and its answer says how the bytes go up. 'direct': each part to the
    // address given for it (object storage), with the method and headers given with it, three at a time; Dazi then
    // only records where the file is, and signs again a part whose address ran out. 'relay': to Dazi itself, in
    // chunks from wherever it got to (its own disk).
    const uploadLarge = async () => {
      const controller = new AbortController()
      // Wait for the upload ID even after cancellation so the server can release it.
      item.abortUpload = () => controller.abort()
      item.xhr = { abort: item.abortUpload }
      const response = await fetch(`${base}/api/messages/files/uploads`, { method: 'POST', headers: { ...auth(), 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ fileName: item.name, size: file.size }) })
      const started = await response.json().catch(() => ({}))
      if (response.status === 401) throw new Expired()
      if (!response.ok) throw Object.assign(new Error(started.error || t('panel.a.upload.uploadFailed')), { status: response.status, data: started })
      if (controller.signal.aborted) {
        // Called off just as it was begun: what was begun is called off as well.
        const stop = started.transport === 'direct' ? ['messages/files/direct-uploads/abort', { ticket: started.ticket }] : started.uploadPath ? [`${started.uploadPath}/abort`, {}] : null
        if (stop) fetch(`${base}/api/${stop[0]}`, { method: 'POST', headers: { ...auth(), 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(stop[1]) }).catch(() => {})
        throw new DOMException('The operation was aborted', 'AbortError')
      }
      if (started.transport === 'direct') return uploadDirect(started)
      if (started.transport === 'relay') return uploadRelay(started)
      throw new Error(t('panel.a.upload.unknownTransport'))
    }
    const uploadDirect = async started => {
      const controller = new AbortController()
      let ticket = '', aborted = false
      const request = async (path, body) => {
        const response = await fetch(`${base}/api/messages/files/${path}`, { method: 'POST', signal: controller.signal, headers: { ...auth(), 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(body) })
        const data = await response.json().catch(() => ({}))
        if (response.status === 401) throw new Expired()
        if (!response.ok) throw Object.assign(new Error(data.error || t('panel.a.upload.uploadFailed')), { status: response.status, data })
        return data
      }
      const abortUpload = () => { if (aborted) return; aborted = true; controller.abort(); if (ticket) fetch(`${base}/api/messages/files/direct-uploads/abort`, { method: 'POST', headers: { ...auth(), 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ ticket }) }).catch(() => {}) }
      item.abortUpload = abortUpload
      item.xhr = { abort: abortUpload }
      ticket = started.ticket
      const partBytes = Number(started.partBytes), urls = new Map(started.parts.map(part => [part.partNumber, part]))
      const sizeOf = n => Math.min(partBytes, file.size - (n - 1) * partBytes)
      let sent = 0
      const sendPart = async n => {
        for (let failures = 0; ;) {
          await waitOnline(controller.signal)
          try {
            const part = urls.get(n)
            const response = await fetch(part.url, { method: part.method || 'PUT', body: file.slice((n - 1) * partBytes, (n - 1) * partBytes + sizeOf(n)), headers: part.headers || {}, credentials: 'omit', signal: controller.signal })
            if (!response.ok) throw Object.assign(new Error(t('panel.a.upload.partRefused')), { status: response.status })
            sent += sizeOf(n); item.progress = file.size ? Math.min(1, sent / file.size) : 1; redrawProgress()
            return
          } catch (err) {
            if (err.name === 'AbortError' || err instanceof Expired) throw err
            failures++
            if (failures >= 5) throw err.status ? err : new Error(t('panel.a.upload.storageUnreachable'))
            await new Promise(resolve => setTimeout(resolve, [1000, 2000, 4000, 8000, 15000][failures - 1]))
            if (err.status === 403) { const { parts } = await request('direct-uploads/parts', { ticket, parts: [n] }); urls.set(n, parts[0]) }
          }
        }
      }
      const sendAll = async numbers => {
        const queue = [...numbers]
        await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async () => { while (queue.length) await sendPart(queue.shift()) }))
      }
      await sendAll([...urls.keys()])
      for (let round = 0; ; round++) {
        try { return await request('direct-uploads/complete', { ticket }) }
        catch (err) {
          if (err.name === 'AbortError' || err instanceof Expired) throw err
          // Parts that did not arrive after all: signed again and sent again, a few times at most.
          if (err.status === 409 && Array.isArray(err.data?.missing) && err.data.missing.length && round < 3) {
            const { parts } = await request('direct-uploads/parts', { ticket, parts: err.data.missing })
            parts.forEach(part => urls.set(part.partNumber, part))
            await sendAll(err.data.missing)
            continue
          }
          if ((err.status && err.status < 500) || round >= 4) throw err
          await new Promise(resolve => setTimeout(resolve, [1000, 2000, 4000, 8000, 15000][round]))
        }
      }
    }
    const uploadRelay = async started => {
      // The browser File is a selection-time snapshot; later source changes make reads fail, so no full-file hash is needed here.
      const controller = new AbortController()
      // Every address of this upload is under the one the answer gave (uploadPath, relative to the panel's API).
      const path = String(started.uploadPath || `messages/files/uploads/${encodeURIComponent(started.uploadId)}`)
      let aborted = false
      const abortUpload = () => { if (aborted) return; aborted = true; controller.abort(); fetch(`${base}/api/${path}/abort`, { method: 'POST', headers: auth(), credentials: 'same-origin' }).catch(() => {}) }
      item.abortUpload = abortUpload
      item.xhr = { abort: abortUpload }
      const request = async (path, options = {}) => {
        const response = await fetch(`${base}/api/${path}`, { ...options, signal: controller.signal, headers: { ...auth(), ...(options.headers || {}) }, credentials: 'same-origin' })
        const data = await response.json().catch(() => ({}))
        if (response.status === 401) throw new Expired()
        if (!response.ok) throw Object.assign(new Error(data.error || t('panel.a.upload.uploadFailed')), { status: response.status, data })
        return data
      }
      let offset = Number(started.offset || 0), failures = 0
      const chunkBytes = Number(started.chunkBytes || 8 * 1024 * 1024)
      const sendChunks = async () => {
        while (offset < file.size) {
          await waitOnline(controller.signal)
          try {
            const part = file.slice(offset, Math.min(file.size, offset + chunkBytes))
            const response = await fetch(`${base}/api/${path}/chunks?offset=${offset}`, { method: 'POST', body: part, signal: controller.signal, headers: { ...auth(), 'Content-Type': 'application/octet-stream' }, credentials: 'same-origin' })
            const data = await response.json().catch(() => ({}))
            if (response.status === 401) throw new Expired(data.error || t('panel.a.session.expiredShort'))
            if ([400, 403, 404, 413, 429].includes(response.status)) throw Object.assign(new Error(data.error || t('panel.a.upload.uploadFailed')), { permanent: true })
            if (!response.ok || typeof data.offset !== 'number') throw new Error(data.error || t('panel.a.upload.networkDropped'))
            offset = data.offset; failures = 0; item.progress = file.size ? offset / file.size : 1; redrawProgress()
          } catch (err) {
            // An expired session or a refusal will not get better by asking again.
            if (err.name === 'AbortError' || err instanceof Expired || err.permanent) throw err
            failures++
            if (failures >= 5) throw err
            await new Promise(resolve => setTimeout(resolve, [1000, 2000, 4000, 8000, 15000][failures - 1]))
            try { const stateNow = await request(path); if (stateNow.done) return stateNow.done; if (Number.isFinite(Number(stateNow.offset))) offset = Number(stateNow.offset) } catch { /* retry */ }
          }
        }
      }
      let completeFailures = 0, backfillRounds = 0
      let earlyDone = await sendChunks()
      if (earlyDone) return earlyDone
      while (true) {
        try { return await request(`${path}/complete`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }) }
        catch (err) {
          if (err.name === 'AbortError' || err instanceof Expired) throw err
          if (err.status === 409) {
            const reported = typeof err.data?.offset === 'number' ? err.data.offset : NaN
            if (Number.isInteger(reported) && reported < file.size) {
              backfillRounds++
              if (backfillRounds > 3) throw err
              offset = Math.max(0, reported); failures = 0
              const done = await sendChunks()
              if (done) return done
              continue
            }
            if (reported !== file.size) throw err
          } else if (err.status && err.status < 500) throw err
          completeFailures++; if (completeFailures >= 5) throw err
          await new Promise(resolve => setTimeout(resolve, [1000, 2000, 4000, 8000, 15000][completeFailures - 1]))
          try { const stateNow = await request(path); if (stateNow.done) return stateNow.done } catch { /* retry */ }
        }
      }
    }
    const settle = (ok, data) => {
      item.xhr = null
      // Taken off the message while it was going up: nothing to say about it any more.
      if (!tray.files.includes(item)) return
      if (ok) {
        item.retry = null
        Object.assign(item, { state: 'ready', fileId: data.fileId, size: data.fileSize ?? item.size })
        if (item.previewUrl && data.fileId) {
          state.imageBlobCache.set(data.fileId, { url: item.previewUrl, blob: file, width: 0, height: 0 })
          item.cachedGlobally = true
        }
      } else {
        Object.assign(item, { state: 'failed', error: uploadErrorText(data?.error) })
        item.retry = () => {
          if (!tray.files.includes(item) || item.state !== 'failed') return
          startLocalUpload(tray, item, file, redraw)
          ;(tray.redraw || redraw)()
        }
        toast(t('panel.a.upload.failedNamed', { name: item.displayName || item.name, error: item.error }), 'bad')
      }
      ;(tray.redraw || redraw)()
    }
    if (large) {
      uploadLarge().then(data => settle(true, data)).catch(err => {
        if (err?.name === 'AbortError') return
        if (err instanceof Expired) { item.abortUpload?.(); return gate(t('panel.a.session.expiredShort')) }
        item.abortUpload?.()
        settle(false, { error: uploadErrorText(err.message) })
      })
      return
    }
    const form = new FormData()
    form.append('meta', JSON.stringify({ fileName: item.name }))
    form.append('file', file, 'file')
    const xhr = new XMLHttpRequest()
    item.xhr = xhr
    xhr.open('POST', `${base}/api/messages/files`)
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`)
    xhr.withCredentials = true
    xhr.responseType = 'json'
    xhr.timeout = 60000
    xhr.upload?.addEventListener('progress', e => {
      if (e.lengthComputable && e.total > 0) {
        item.progress = Math.min(0.99, e.loaded / e.total)
        redrawProgress()
      }
    })
    xhr.addEventListener('load', () => {
      if (xhr.status === 401) return gate(t('panel.a.session.expiredShort'))
      const ok = xhr.status >= 200 && xhr.status < 300 && Boolean(xhr.response?.fileId)
      const fallbackError = xhr.status === 413 ? t('panel.a.upload.tooBig', { name: item.name, size: fmt.bytes(FILE_MAX) }) : [502, 503, 504].includes(xhr.status) ? t('panel.a.upload.unavailable') : t('panel.a.upload.uploadFailed')
      settle(ok, xhr.response || { error: fallbackError })
    })
    xhr.addEventListener('timeout', () => settle(false, { error: t('panel.a.upload.timeout') }))
    xhr.addEventListener('error', () => settle(false, { error: t('panel.a.upload.networkDropped') }))
    xhr.send(form)
  }

  function addLocalFiles(tray, list, redraw, { fromPaste = false } = {}) {
    for (const file of [...(list || [])]) {
      if (trayCount(tray) >= ATTACH_MAX) { toast(t('panel.a.upload.max', { max: fmt.number(ATTACH_MAX) }), 'warn'); break }
      if (file.size === 0) { toast(t('panel.a.upload.empty', { name: file.name || t('panel.a.upload.file') }), 'warn'); continue }
      if (file.size > FILE_MAX) { toast(t('panel.a.upload.tooBig', { name: file.name || t('panel.a.upload.file'), size: fmt.bytes(FILE_MAX) }), 'warn'); continue }
      const mimeExt = /^image\/jpeg$/i.test(file.type || '') ? '.jpg'
        : /^image\/webp$/i.test(file.type || '') ? '.webp'
        : /^image\/gif$/i.test(file.type || '') ? '.gif'
        : '.png'
      const rawName = (file.name && file.name !== 'blob') ? file.name : `${t(mimeExt === '.png' ? 'panel.a.file.screenshotName' : 'panel.a.file.imageName')}${mimeExt}`
      const isImg = IMAGE_EXT.test(rawName) || /^image\/(png|jpeg|webp|gif)$/i.test(file.type || '')
      let previewUrl = ''
      if (isImg) {
        try { previewUrl = URL.createObjectURL(file) } catch { previewUrl = '' }
      }
      const item = {
        key: `up-${++uploadSeq}`,
        name: rawName,
        displayName: formatComposerFileName(rawName, fromPaste),
        fromPaste,
        isImage: isImg,
        previewUrl,
        localBlob: isImg ? file : null,
        cachedGlobally: false,
        size: file.size,
        state: 'uploading',
        xhr: null,
      }
      tray.files.push(item)
      startLocalUpload(tray, item, file, redraw)
    }
    ;(tray.redraw || redraw)()
  }

  // An older server, still running for a few minutes while instances are replaced, makes no personal space at the web
  // sign-in and answers a file with "run dazi.py start": say what is really going on instead.
  function uploadErrorText(error) {
    const text = String(error || '')
    if (/个人空间|dazi\.py start/.test(text)) return t('panel.a.upload.spaceNotReady')
    return text || t('panel.a.upload.uploadFailed')
  }

  function ensureFiles(then) {
    if (state.myFiles !== 'none') return then()
    state.myFiles = 'loading'; then()
    guard(async () => { try { await loadFiles(); state.myFiles = 'ready' } catch (e) { state.myFiles = 'none'; throw e } finally { then() } })()
  }

  function buildAttachPanel(tray, redraw, onDone, { shareTip = false, inlineBanner = true } = {}) {
    const isShared = () => typeof shareTip === 'function' ? Boolean(shareTip()) : Boolean(shareTip)
    const picker = el('input', { type: 'file', multiple: true, hidden: true })
    const titleNode = el('strong', { text: t('panel.a.attach.uploadOrPaste') })
    const subNode = el('small', { 'data-role': 'attach-drop-sub', 'data-attach-limit': '', 'data-shared': String(isShared()), text: attachLimitText(isShared()) })
    let openingPicker = false, resetTimer = 0
    const resetOpening = () => {
      if (!openingPicker) return
      openingPicker = false
      clearTimeout(resetTimer)
      resetTimer = 0
      drop.classList.remove('is-opening')
      drop.removeAttribute('aria-busy')
      titleNode.textContent = t('panel.a.attach.uploadOrPaste')
    }
    picker.addEventListener('change', () => { resetOpening(); addLocalFiles(tray, picker.files, redraw); picker.value = ''; onDone?.() })
    picker.addEventListener('cancel', resetOpening)
    const drop = el('button', {
      type: 'button',
      class: 'dropzone',
      onclick: () => {
        if (openingPicker) return
        openingPicker = true
        drop.classList.add('is-opening')
        drop.setAttribute('aria-busy', 'true')
        titleNode.textContent = t('panel.a.upload.opening')
        // macOS WKWebView modal NSOpenPanel does not always emit `cancel` or `window.focus` when dismissed;
        // keep a brief 350ms double-click guard so repeated opens after cancel are never blocked.
        resetTimer = setTimeout(resetOpening, 350)
        picker.click()
      },
    },
      el('span', { class: 'dropzone-icon' }, icon('upload', 17)),
      el('span', {}, titleNode, subNode))
    const search = el('input', { type: 'search', class: 'sidebar-search', placeholder: t('panel.a.attach.searchEntries') })
    const results = el('ul', { class: 'entry-results' })
    const draw = () => {
      const q = search.value.trim().toLowerCase()
      if (!q) { results.replaceChildren(); return }
      if (state.myFiles !== 'ready') { results.replaceChildren(el('li', { class: 'chat-head-meta', text: t('panel.a.attach.loading') })); return }
      const rows = state.files.filter(f => `${f.title} ${f.project?.name || ''}`.toLowerCase().includes(q)).slice(0, 7)
      results.replaceChildren(...rows.map(f => {
        const on = tray.entries.some(e => e.uri === f.uri)
        const projName = f.project?.personal ? t('panel.a.attach.personalSpace') : (f.project?.name || '')
        return el('li', {}, el('button', {
          type: 'button',
          'aria-pressed': String(on),
          onclick: () => {
            if (on) tray.entries = tray.entries.filter(e => e.uri !== f.uri)
            else tray.entries.push({ uri: f.uri, title: f.title, project: projName })
            redraw(); draw()
          },
        }, icon(on ? 'check' : 'book', 13), el('span', { text: `${f.title}${projName ? ` · ${projName}` : ''}` })))
      }))
    }
    search.addEventListener('input', draw)
    search.addEventListener('focus', () => ensureFiles(draw))
    const bannerNode = inlineBanner ? el('div', { class: 'share-read-tip', 'data-role': 'attach-share-banner', hidden: !isShared(), text: t('panel.a.attach.sharedRead') }) : null
    return el('div', { class: 'attach-panel', onclick: e => e.stopPropagation() },
      bannerNode,
      picker, drop, search, results)
  }

  async function sendQuickDm(toId, toName, rawText, { actKey = '', m = null, prevDone = false, quoteLine = '' } = {}) {
    if (actKey && state.submittingKeys.has(actKey)) return
    const tray = actKey ? state.reportTrays.get(actKey) : null
    if (trayBusy(tray)) return toast(t('panel.a.upload.stillUploading'), 'warn')
    if (trayFailed(tray)) return toast(t('panel.a.upload.removeFailed'), 'warn')

    const cleanText = String(rawText || '').trim()
    const attachUris = tray ? tray.entries.map(e => e.uri) : []
    const fileIds = tray ? tray.files.filter(f => f.state === 'ready' && f.fileId).map(f => f.fileId) : []
    const optimisticAtt = trayToOptimisticAttachments(tray)
    if (!cleanText && !attachUris.length && !fileIds.length) return

    const body = quoteLine ? (cleanText ? `${quoteLine}\n\n${cleanText}` : `${quoteLine}\n\n`) : cleanText
    const savedTray = tray

    if (actKey) {
      state.submittingKeys.add(actKey)
      state.replyingKey = null
      if (state.reportAttachOpenKey === actKey) state.reportAttachOpenKey = null
      state.wbDrafts.delete(actKey)
      state.reportTrays.delete(actKey)
    }
    if (m) savePeerOutcome(m, { done: true })

    const pending = {
      id: `local-${Date.now()}`,
      from: state.me?.name || t('panel.a.contact.me'),
      to: toName,
      fromId: state.me?.id || 'me',
      toId: toId || '',
      body,
      kind: 'message',
      attachments: optimisticAtt,
      sentAt: new Date().toISOString(),
      read: false,
      mine: true,
      localState: 'sending',
    }
    state.pendingSent.push(pending)
    renderList(); renderDetail()
    requestAnimationFrame(() => scrollToBottom(true))
    try {
      const sent = await api('messages', {
        method: 'POST',
        body: {
          to: toName,
          body,
          kind: 'message',
          ...(attachUris.length ? { attach: attachUris } : {}),
          ...(fileIds.length ? { files: fileIds } : {}),
        },
      })
      if (actKey) state.submittingKeys.delete(actKey)
      state.pendingSent = state.pendingSent.filter(x => x !== pending)
      state.sent.unshift(sent)
      renderList(); renderDetail()
      loadMessages(true).catch(refreshErr => {
        if (refreshErr instanceof Expired) gate(t('panel.a.session.expired'))
      })
    } catch (err) {
      if (actKey) state.submittingKeys.delete(actKey)
      if (err instanceof Expired) return gate(t('panel.a.session.expired'))
      state.pendingSent = state.pendingSent.filter(x => x !== pending)
      if (m) savePeerOutcome(m, { done: prevDone })
      if (actKey) {
        state.wbDrafts.set(actKey, cleanText)
        if (savedTray && trayCount(savedTray) > 0) state.reportTrays.set(actKey, savedTray)
        state.replyingKey = actKey
      }
      renderList(); renderDetail()
      if (actKey) requestAnimationFrame(() => document.querySelector(`[data-act-key="${CSS.escape(actKey)}"] .inline-reply-input`)?.focus())
      toast(err.message || t('panel.a.composer.sendFailed'), 'bad')
    }
  }

  function clearSubmittedFromDraft(draft, input, target, { subText, subQuote, subMentionIds, subMentionAgentKeys, subMentionAppIds, subAssigneeIds, subFiles, subEntries }) {
    if (subMentionAppIds?.size) draft.mentionApps = (draft.mentionApps || []).filter(app => !subMentionAppIds.has(app.id))
    if (draft.text === subText) {
      draft.text = ''
    } else if (subText && draft.text.startsWith(subText)) {
      draft.text = draft.text.slice(subText.length).trimStart()
    }
    if (draft.quote === subQuote) draft.quote = null
    if (subMentionIds?.size) draft.mentions = draft.mentions.filter(m => !subMentionIds.has(m.id))
    if (subMentionAgentKeys?.size) draft.mentionAgents = (draft.mentionAgents || []).filter(m => !subMentionAgentKeys.has(`${m.id}:${m.agent}`))
    if (subAssigneeIds?.size && Array.isArray(draft.assignees)) draft.assignees = draft.assignees.filter(m => !subAssigneeIds.has(m.id))
    const subFileSet = new Set(subFiles || [])
    const subUriSet = new Set((subEntries || []).map(e => e.uri))
    draft.tray.files = draft.tray.files.filter(f => !subFileSet.has(f))
    draft.tray.entries = draft.tray.entries.filter(e => !subUriSet.has(e.uri))
    if (!draft.text && !draft.mentions.length && !(draft.mentionAgents?.length) && !(draft.mentionApps?.length) && !(draft.assignees?.length) && !trayCount(draft.tray)) {
      draft.kind = 'message'
    }
    if (state.composerTarget === target && input?.isConnected) {
      input.value = draft.text
      const lines = draft.text ? draft.text.split('\n').reduce((s, l) => s + Math.max(1, Math.ceil((l.length || 1) / 48)), 0) : 1
      input.rows = String(Math.min(6, Math.max(1, lines)))
    }
  }

  const SEND_OPTION_DEFS = {
    urgent: { labelKey: 'panel.a.composer.sendUrgent', needsPeople: true },
  }
  const canShowDesktopSendMenu = () => window.innerWidth > 860 && !window.matchMedia('(hover: none)').matches
