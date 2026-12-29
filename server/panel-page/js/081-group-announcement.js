  function groupAnnouncementShortcut(group) {
    if (group.archived && !group.announcementPreview) return null
    const label = !group.announcementPreview && group.canPin && !group.archived ? t('panel.b.group.publish') : t('panel.b.group.title')
    return el('button', {
      type: 'button', class: 'announcement-shortcut', 'aria-haspopup': 'dialog',
      'aria-label': label, title: label, onclick: () => openGroupAnnouncement(group),
    }, icon('announcement', 16), el('span', { class: 'announcement-label', text: label }))
  }

  // 打开时重新读取权限和版本，避免从旧的群列表覆盖别人的公告。
  async function openGroupAnnouncement(group) {
    const path = 'groups/' + encodeURIComponent(group.id) + '/announcement'
    const dialog = el('dialog', { class: 'group-announcement', 'aria-labelledby': 'announcement-title' })
    const main = el('div', { class: 'announcement-main', text: t('panel.b.group.loading') })
    const errorBox = el('div', { class: 'announcement-error', role: 'alert', hidden: true })
    const footer = el('div', { class: 'announcement-actions' })
    const button = (text, onclick, primary = false) => el('button', { type: 'button', class: primary ? 'primary' : 'meta-link', text, onclick })
    const setError = text => { errorBox.textContent = text || ''; errorBox.hidden = !text }
    let announcement, canEdit, editor, saving = false
    const close = () => {
      if (saving) return
      if (editor && editor.value.trim() !== (announcement?.body || '')) {
        footer.replaceChildren(button(t('panel.b.group.continue'), editActions), button(t('panel.b.group.discard'), () => dialog.close()))
        footer.firstElementChild.focus()
        return
      }
      dialog.close()
    }
    dialog.append(el('div', { class: 'announcement-head' },
      el('strong', { id: 'announcement-title', text: group.name + t('panel.b.group.group') }), button(t('panel.b.group.close'), close)), main, errorBox, footer)
    dialog.addEventListener('cancel', e => { e.preventDefault(); close() })
    dialog.addEventListener('close', () => dialog.remove(), { once: true })
    document.body.append(dialog)
    dialog.showModal()

    function view() {
      editor = null
      setError('')
      if (announcement) {
        const { by, at, body } = announcement
        const info = groupMemberInfo(group.id, by.id, by.name)
        main.replaceChildren(el('div', { class: 'announcement-author' },
          avatar(info.avatar, 38, by.name),
          el('div', {}, el('strong', { text: by.name }),
            el('time', { datetime: at, text: new Date(at).toLocaleString(I18N.locale, { hour12: false }) }))),
        el('div', { class: 'announcement-body' }, ...renderRichBodyNodes(body)))
      } else main.textContent = t('panel.b.group.none')
      footer.replaceChildren(canEdit ? button(announcement ? t('panel.b.group.edit') : t('panel.b.group.publish'), edit, true)
        : el('span', { text: group.archived ? t('panel.b.group.archived') : t('panel.b.group.admin') }))
    }
    function edit() {
      setError('')
      editor = el('textarea', { class: 'announcement-editor', rows: '10', 'aria-label': t('panel.b.group.body'), placeholder: t('panel.b.group.placeholder') })
      editor.value = announcement?.body || ''
      editor.addEventListener('input', editActions)
      main.replaceChildren(editor)
      editActions()
      editor.focus()
    }
    function editActions() {
      const count = [...editor.value.trim()].length
      const publish = button(t('panel.b.group.post'), save, true)
      publish.disabled = !count || count > 5000 || editor.value.trim() === announcement?.body
      footer.replaceChildren(el('span', { text: count + t('panel.b.group.limit') }), button(t('panel.b.group.cancel'), close), publish)
    }
    async function save() {
      if (saving) return
      saving = editor.readOnly = true
      setError('')
      footer.textContent = t('panel.b.group.posting')
      try {
        const result = await api(path, { method: 'POST', body: { body: editor.value.trim(), version: announcement?.version ?? null } })
        announcement = result.announcement
      } catch (err) {
        editor.readOnly = false
        if (typeof Expired === 'function' && err instanceof Expired) { dialog.close(); return typeof gate === 'function' ? gate(t('panel.b.group.expired')) : undefined }
        if (typeof handleGroupError === 'function' && handleGroupError(group.id, err)) { dialog.close(); return }
        editActions()
        setError(err.message || t('panel.b.group.failed'))
        return
      } finally { saving = false }
      view()
      recordGroupMutation(group.id)
      try { await refreshGroupDetail(group.id, { markRead: false, preserveHistorical: true }) }
      catch { toast(t('panel.b.group.refresh'), 'warn') }
    }
    try {
      const result = await api(path)
      if (!dialog.open) return
      announcement = result.announcement
      canEdit = result.canEdit
      view()
    } catch (err) {
      if (typeof Expired === 'function' && err instanceof Expired) { dialog.close(); return typeof gate === 'function' ? gate(t('panel.b.group.expired')) : undefined }
      if (typeof handleGroupError === 'function' && handleGroupError(group.id, err)) { dialog.close(); return }
      main.textContent = err.message || t('panel.b.group.loadFailed')
    }
  }
