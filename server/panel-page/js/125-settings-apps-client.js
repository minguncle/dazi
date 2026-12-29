  // ---- 设置 · 应用：用自己的名字给同事、群发通知和卡片的程序身份 ----
  // 人人能建，管理员能停用任何应用；密钥建它的人随时能看、能重置；建好就能私信全公司。
  // 写程序的同事拿应用编号和密钥换两小时的调用凭证；不写程序的人在这里建、看、停就够了。
  const appApi = (path = '', options) => api(`apps${path}`, options)
  const appsApiBase = () => `${location.origin}${base.replace(/\/kb-projects\/panel\/skill-api$/, '')}/kb-projects/apps/skill-api`
  const shortTime = iso => fmt.dateTime(iso)
  const callbackKind = row => row.type === 'card.action' ? t('panel.c.apps.cbPressed') : row.type === 'message.reply' ? t('panel.c.apps.cbReplied') : row.type === 'message.mention' ? t('panel.c.apps.cbMention') : row.type
  const callbackOutcome = row => {
    const parts = [row.status === 'ok' ? (row.error ? t('panel.c.apps.cbDeliveredBut', { error: row.error }) : t('panel.c.apps.cbDelivered', { ms: fmt.number(row.tookMs) })) : row.error ? t('panel.c.apps.cbFailed', { error: row.error }) : t('panel.c.apps.cbNoAnswer')]
    if (row.attempt) parts.push(t('panel.c.apps.cbAttempt', { count: fmt.number(row.attempt) }))
    if (row.nextAt) parts.push(t('panel.c.apps.cbNext', { at: shortTime(row.nextAt) }))
    if (row.final) parts.push(t('panel.c.apps.cbFinal'))
    return parts.join(' · ')
  }
  const appStatusText = app => app.status === 'disabled' ? (app.disabledByAdmin ? t('panel.c.apps.disabledByAdmin') : t('panel.c.apps.disabled')) : app.lastUsedAt ? t('panel.c.apps.lastUsed', { at: shortTime(app.lastUsedAt) }) : t('panel.c.apps.neverUsed')
  const appRowAvatar = (app, px = 32) => { senderCards.set(`app:${app.id}`, { kind: 'app', ...app }); return avatar(`app:${app.id}`, px) }
  // stale: a newer draw of 设置 has started since this one (another tab clicked meanwhile); then this one draws nothing.
  async function renderAppsSettings(host, stale = () => false) {
    const data = await appApi(state.appsAll ? '?all=1' : '')
    if (stale()) return
    const apps = Array.isArray(data) ? data : (data.apps || [])
    const admin = Boolean(data.admin)
    const name = el('input', { class: 'settings-input', placeholder: t('panel.c.apps.namePlaceholder'), 'aria-label': t('panel.c.apps.nameLabel'), maxlength: '40' })
    const desc = el('input', { class: 'settings-input', placeholder: t('panel.c.apps.descPlaceholder'), 'aria-label': t('panel.c.apps.descLabel'), maxlength: '200' })
    const form = el('div', { class: 'settings-inline-form', hidden: true }, name, desc, el('button', { type: 'button', class: 'primary', text: t('panel.c.apps.create'), onclick: guard(async () => {
      const made = await appApi('', { method: 'POST', body: { name: name.value.trim(), description: desc.value.trim() } })
      state.settingsOpenApp = made.app?.id || ''
      toast(t('panel.c.apps.created', { name: made.app?.name || name.value.trim() }))
      await renderSettings('apps')
    }) }))
    const create = el('button', { type: 'button', class: 'primary', text: t('panel.c.apps.new'), onclick: () => { form.hidden = !form.hidden; if (!form.hidden) name.focus() } })
    const scope = admin ? el('div', { class: 'seg', role: 'group', 'aria-label': t('panel.c.apps.scopeLabel') }, ...[[false, t('panel.c.apps.scopeMine')], [true, t('panel.c.apps.scopeAll')]].map(([all, label]) => el('button', { type: 'button', 'aria-pressed': String(Boolean(state.appsAll) === all), text: label, onclick: () => { state.appsAll = all; renderSettings('apps') } }))) : ''
    const rows = apps.map(app => renderAppRow(app))
    host.replaceChildren(
      el('div', { class: 'settings-lead' }, el('span', { text: t('panel.c.apps.lead') }), create),
      form, scope,
      ...(rows.length ? rows : [el('p', { class: 'settings-note', text: state.appsAll ? t('panel.c.apps.noneAll') : t('panel.c.apps.none') })]),
      el('p', { class: 'settings-note', text: t('panel.c.apps.groupNote') }))
    if (state.settingsOpenApp) {
      const open = rows.find(row => row.dataset.appId === state.settingsOpenApp)
      state.settingsOpenApp = ''
      if (open) { open.open = true; open.scrollIntoView?.({ block: 'nearest' }) }
    }
  }
  function renderAppRow(app) {
    const details = el('details', { class: 'settings-project app-row', 'data-app-id': app.id })
    const meta = [app.mine === false && app.owner?.name ? t('panel.c.apps.owner', { name: app.owner.name }) : '', appStatusText(app)].filter(Boolean).join(' · ')
    details.append(el('summary', { class: 'settings-row' },
      appRowAvatar(app, 32),
      // The tag is an <em>, so the row's grey rule for its <span>s leaves the name and the tag alone.
      el('span', { class: 'settings-row-main' }, el('strong', {}, app.name, el('em', { class: 'sender-tag', text: t('panel.c.apps.tag') })), el('span', { text: [app.description, meta].filter(Boolean).join(' · ') })),
      el('span', { class: 'settings-chevron' }, icon('chevRight', 14))))
    details.addEventListener('toggle', () => { if (details.open && details.dataset.loaded !== '1') { details.dataset.loaded = '1'; guard(() => renderAppBody(app, details))() } })
    return details
  }
  async function renderAppBody(app, details) {
    const body = el('div', { class: 'settings-project-body app-body' })
    details.append(body)
    const mine = app.mine !== false
    const redraw = async () => { const fresh = await appApi(`/${encodeURIComponent(app.id)}`); const next = renderAppRow(fresh.app || fresh); details.replaceWith(next); next.open = true }
    const label = text => el('div', { class: 'settings-sub-label', text })
    const line = (...kids) => el('div', { class: 'settings-link-row' }, ...kids)
    const parts = []
    if (mine) {
      parts.push(label(t('panel.c.apps.idLabel')), line(el('code', { text: app.id }), el('button', { type: 'button', class: 'icon-btn', 'aria-label': t('panel.c.apps.copyId'), onclick: () => copyAndSay(app.id) }, icon('copy', 14))))
      // The secret is the owner's to look at any time; it is fetched only when asked for, and never kept by the page.
      const secretCode = el('code', { class: 'app-secret', text: '••••••••••••••••••••••••' })
      let shown = ''
      const fetchSecret = async () => (await appApi(`/${encodeURIComponent(app.id)}/secret`)).appSecret
      const toggle = el('button', { type: 'button', class: 'act-link', text: t('panel.c.apps.show'), onclick: guard(async () => {
        if (shown) { shown = ''; secretCode.textContent = '••••••••••••••••••••••••'; toggle.textContent = t('panel.c.apps.show'); return }
        shown = await fetchSecret(); secretCode.textContent = shown; toggle.textContent = t('panel.c.apps.hide')
      }) })
      const confirmReset = el('div', { class: 'app-confirm', hidden: true })
      const resetChoice = el('select', { class: 'settings-role', 'aria-label': t('panel.c.apps.resetChoiceLabel') },
        el('option', { value: 'grace', text: t('panel.c.apps.resetGrace') }), el('option', { value: 'now', text: t('panel.c.apps.resetNow') }))
      confirmReset.append(el('p', { class: 'settings-parent-note', text: t('panel.c.apps.resetNote') }), el('div', { class: 'settings-add-row' }, resetChoice,
        el('button', { type: 'button', class: 'danger ghost', text: t('panel.c.apps.confirmReset'), onclick: guard(async () => {
          const result = await appApi(`/${encodeURIComponent(app.id)}/secret/rotate`, { method: 'POST', body: { revokeNow: resetChoice.value === 'now' } })
          shown = result.appSecret; secretCode.textContent = shown; toggle.textContent = t('panel.c.apps.hide'); confirmReset.hidden = true
          toast(resetChoice.value === 'now' ? t('panel.c.apps.resetDoneNow') : t('panel.c.apps.resetDoneGrace'))
        }) }),
        el('button', { type: 'button', class: 'ghost', text: t('common.action.cancel'), onclick: () => { confirmReset.hidden = true } })))
      parts.push(label(t('panel.c.apps.secretLabel')), line(secretCode, toggle,
        el('button', { type: 'button', class: 'icon-btn', 'aria-label': t('panel.c.apps.copySecret'), onclick: guard(async () => copyAndSay(shown || await fetchSecret())) }, icon('copy', 14)),
        el('button', { type: 'button', class: 'act-link danger-link', text: t('panel.c.apps.reset'), onclick: () => { confirmReset.hidden = !confirmReset.hidden } })), confirmReset)
    }
    // One row of what can be done to it; stopping it sits apart on the right.
    const actions = el('div', { class: 'settings-add-row app-actions' })
    const boxes = [], callbackParts = []
    if (mine) {
      // What a colleague who writes the program needs, without the secret: that one they read here or are handed in person.
      const brief = () => [t('panel.c.apps.brief.name', { name: app.name }), t('panel.c.apps.brief.id', { id: app.id }), t('panel.c.apps.brief.secret'), t('panel.c.apps.brief.token', { url: `${appsApiBase()}/v1/token` }), t('panel.c.apps.brief.send', { url: `${appsApiBase()}/v1/messages` }), t('panel.c.apps.brief.docs')].join('\n')
      const nameIn = el('input', { class: 'settings-input', value: app.name, maxlength: '40', 'aria-label': t('panel.c.apps.nameLabel') })
      const descIn = el('input', { class: 'settings-input', value: app.description || '', maxlength: '200', placeholder: t('panel.c.apps.descPlaceholder'), 'aria-label': t('panel.c.apps.descLabel') })
      const editBox = el('div', { class: 'settings-inline-form', hidden: true }, nameIn, descIn, el('button', { type: 'button', class: 'primary', text: t('common.action.save'), onclick: guard(async () => {
        await appApi(`/${encodeURIComponent(app.id)}`, { method: 'PATCH', body: { name: nameIn.value.trim(), description: descIn.value.trim() } })
        toast(t('common.state.saved')); await redraw()
      }) }))
      const fileIn = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', hidden: true })
      fileIn.addEventListener('change', guard(async () => {
        const file = fileIn.files?.[0]; fileIn.value = ''
        if (!file) return
        await appApi(`/${encodeURIComponent(app.id)}/avatar`, { method: 'POST', body: { image: await readPicture(file) } })
        toast(t('panel.c.apps.avatarUpdated')); await redraw()
      }))
      actions.append(el('button', { type: 'button', class: 'ghost', text: t('panel.c.apps.copyBrief'), onclick: () => copyAndSay(brief()) }),
        el('button', { type: 'button', class: 'act-link', text: t('panel.c.apps.edit'), onclick: () => { editBox.hidden = !editBox.hidden; if (!editBox.hidden) nameIn.focus() } }),
        el('button', { type: 'button', class: 'act-link', text: t('panel.c.apps.changeAvatar'), onclick: () => fileIn.click() }), fileIn)
      boxes.push(editBox)
      // Where the app hears back: presses of its cards' buttons, and replies people write to it.
      const cbIn = el('input', { class: 'settings-input', value: app.callbackUrl || '', maxlength: '2048', placeholder: t('panel.c.apps.callbackPlaceholder'), 'aria-label': t('panel.c.apps.callbackLabel') })
      callbackParts.push(label(t('panel.c.apps.callbackLabel')), el('div', { class: 'settings-add-row' }, cbIn, el('button', { type: 'button', class: 'ghost', text: t('common.action.save'), onclick: guard(async () => {
        const value = cbIn.value.trim()
        await appApi(`/${encodeURIComponent(app.id)}`, { method: 'PATCH', body: { callbackUrl: value || null } })
        toast(value ? t('panel.c.apps.callbackSaved') : t('panel.c.apps.callbackRemoved')); await redraw()
      }) })), el('p', { class: 'settings-parent-note', text: t('panel.c.apps.callbackNote') }))
    }
    const reason = el('input', { class: 'settings-input', maxlength: '200', placeholder: t('panel.c.apps.reasonPlaceholder'), 'aria-label': t('panel.c.apps.reasonLabel') })
    const stopBox = el('div', { class: 'app-confirm', hidden: true }, el('p', { class: 'settings-parent-note', text: t('panel.c.apps.disableNote') }),
      el('div', { class: 'settings-add-row' }, reason, el('button', { type: 'button', class: 'danger ghost', text: t('panel.c.apps.confirmDisable'), onclick: guard(async () => {
        await appApi(`/${encodeURIComponent(app.id)}/disable`, { method: 'POST', body: { reason: reason.value.trim() } }); toast(t('panel.c.apps.disabled')); await redraw()
      }) })))
    actions.append(el('span', { class: 'app-actions-gap' }), app.status === 'disabled'
      ? el('button', { type: 'button', class: 'act-link', text: t('panel.c.apps.enable'), onclick: guard(async () => { await appApi(`/${encodeURIComponent(app.id)}/enable`, { method: 'POST', body: {} }); toast(t('panel.c.apps.enabled')); await redraw() }) })
      : el('button', { type: 'button', class: 'act-link danger-link', text: t('panel.c.apps.disable'), onclick: () => { stopBox.hidden = !stopBox.hidden } }))
    if (app.status === 'disabled') parts.unshift(el('p', { class: 'settings-parent-note app-stopped', text: app.disabledReason ? t('panel.c.apps.stoppedWhy', { reason: app.disabledReason }) : t('panel.c.apps.stopped') }))
    // What it sent lately: to whom, what about, and whether it went out.
    const sendsHost = el('div', {}, el('p', { class: 'settings-member-meta', text: t('panel.c.common.loading') }))
    const callbacksHost = el('div', {})
    parts.push(actions, ...boxes, stopBox, ...callbackParts, label(t('panel.c.apps.recentSends')), sendsHost, ...(app.callbackUrl ? [label(t('panel.c.apps.recentCallbacks')), callbacksHost] : []))
    body.replaceChildren(...parts)
    try {
      const found = await appApi(`/${encodeURIComponent(app.id)}/sends?limit=10`)
      const sends = Array.isArray(found) ? found : (found.sends || [])
      const target = s => {
        const list = Array.isArray(s.targets) ? s.targets : []
        const people = list.filter(listItem => listItem.kind === 'user').length, groups = list.filter(listItem => listItem.kind === 'group'), depts = list.filter(listItem => listItem.kind === 'department')
        const who = [people ? t('panel.c.apps.people', { count: people }) : '', ...groups.map(g => t('panel.c.apps.group', { name: g.name || g.id })), ...depts.map(d => t('panel.c.apps.dept', { name: d.name || d.id }))].filter(Boolean)
        return who.length ? fmt.list(who) : t('panel.c.apps.messages', { count: s.messageCount || 0 })
      }
      sendsHost.replaceChildren(...(sends.length ? sends.map(s => el('div', { class: 'settings-member' },
        el('span', { class: 'settings-member-meta', text: shortTime(s.createdAt) }),
        el('span', { class: 'settings-member-name', text: `${s.kind === 'task' ? t('panel.c.apps.kindTask') : t('panel.c.apps.kindNotice')} · ${target(s)} · ${s.summary || ''}` }),
        el('span', { class: `settings-member-meta${s.status === 'failed' ? ' is-bad' : ''}`, text: s.status !== 'failed' ? t('panel.c.apps.sent') : s.error ? t('panel.c.apps.sendFailedWhy', { error: s.error }) : t('panel.c.apps.sendFailed') })))
        : [el('p', { class: 'settings-member-meta', text: t('panel.c.apps.noSends') })]))
    } catch (error) {
      sendsHost.replaceChildren(el('p', { class: 'settings-member-meta', text: error.message || t('panel.c.apps.sendsFailed') }))
    }
    if (app.callbackUrl) {
      try {
        const rows = (await appApi(`/${encodeURIComponent(app.id)}/callbacks?limit=10`)).callbacks || []
        callbacksHost.replaceChildren(...(rows.length ? rows.map(row => el('div', { class: 'settings-member' },
          el('span', { class: 'settings-member-meta', text: shortTime(row.createdAt) }),
          el('span', { class: 'settings-member-name', text: `${callbackKind(row)}${row.user?.name ? ` · ${row.user.name}` : ''}` }),
          el('span', { class: `settings-member-meta${row.status === 'ok' && !row.error ? '' : ' is-bad'}`, text: callbackOutcome(row) })))
          : [el('p', { class: 'settings-member-meta', text: t('panel.c.apps.noCallbacks') })]))
      } catch (error) {
        callbacksHost.replaceChildren(el('p', { class: 'settings-member-meta', text: error.message || t('panel.c.apps.callbacksFailed') }))
      }
    }
  }

  // ---- 客户端: the desktop client's own settings ----
  // Inside the desktop client this 设置 is the only one: the client's own options (开机自启, 提醒, 悬浮条, 快捷键, 更新,
  // 主动唤起) are a tab here, read and written through the client (window.__zhiyuanShell.clientSettings). They stay in
  // the client's settings file on this computer; none of it goes to the server. A browser, or a client from before
  // this, shows no such tab. The client's own 设置 buttons (top bar, tray, floating bar) open this tab
  // (zhiyuan-open-settings below).
  const clientSettingsShell = () => {
    const s = window.__zhiyuanShell?.clientSettings
    return s && typeof s.read === 'function' && typeof s.write === 'function' ? s : null
  }
  // Worded when they are drawn, in the page's language of the moment.
  const CLIENT_LEVELS = () => [['strong', t('panel.c.client.level.strong')], ['normal', t('panel.c.client.level.normal')], ['silent', t('panel.c.client.level.silent')]]
  const CLIENT_AGENTS = [['claude', 'Claude'], ['codex', 'Codex'], ['antigravity', 'Antigravity']]
  const WAKE_INTERVALS = () => [[30, t('panel.c.client.seconds', { count: 30 })], [60, t('panel.c.client.minutes', { count: 1 })], [120, t('panel.c.client.minutes', { count: 2 })], [300, t('panel.c.client.minutes', { count: 5 })]]
  // The Dazi marks a client from 0.5.19 on carries, for 图标: what the client calls each, what people call it, and a small
  // picture to tell them apart by shape (one colouring each; the client draws the chosen one in the 主题色).
  const CLIENT_ICONS = [
    ['pill', 'panel.c.client.icon.pill', 'data:image/webp;base64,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'],
    ['note', 'panel.c.client.icon.note', 'data:image/webp;base64,UklGRsYGAABXRUJQVlA4WAoAAAAQAAAATwAATwAAQUxQSHIBAAABkGPbkiI5PyOHRTZLOxhYhZgZ9sC4DmZGj9FjZmvYHVes6oiML6YKXxExAfhpBtCz9frgO+U/be+Hr2/tAZDxmymjacn1z6zp5xvLmpHTLwkw/QlJK/7veTGSz2cC8guC1l2kmbOmbkbuaIX8RDDxNkthrUvhrfGQHwgm91NZe2XfFAiAJKNfUBmg8uUYSUDGMTYYYoMnkJExl8oglfOQU1uflyiKD7QnrKYxTOMa4LZH4ndSV8VQq84ttEiMm85Hc6GXHomz/y2DfafRKP/7VqPRt7E43/TRY+m9QovEeHl7NFs7K4ZadaY7bnGY305Yw0i4Bqm930sUxfvaUsY8ahTKucjIOESNQXkAGUgy6jk1ggafjpIEQDBlkFo/5dAkCL4XTH1KK/UqxnvTkPHjjHFHSDOvi5uRe9oh+LkA81+TNCv+r3kxI/l6HiD41SRoXX7zE2v6+cayVuSE38wAutaeezxS/VvVyOOza7sAZPwUVlA4IC4FAAAwGgCdASpQAFAAPj0YikOiIaET2q7wIAPEsYBbBgBJRM56n23RqAHSg/s5+wHtYXjh+G5c0/I/WcQO8Q/lv+Fx2f+q8FvU16ivOU5JWJ7/nf1L16/ED2K/P//Z9w7+X/0X/Y/m13kPRY/XkTV/2IviYUxAOeac9ySAMxqeu7gEnwupSYc1iX7fjzpevjQjOgDi8UIA+OMKN3UU8sChbztfM8+z4wpmV5ep9+4vlfYuRK5D0QsxP5w1TaPEPlmb1+e2lzpAds/D/ZLmf3PG8Iv96L6P8gEeHFtKwAD+/1cL0wKwhGsVKNbLcyv4UBoGrS+vyOEAXiAV1uyavfzjKfJxaPvhy4X558wb4vb/k9+OvUteeA5dTdJFqDwqjzNkqf6I8b+ic0bzyXR+DaKlYh6lh4hS9ogx7vqYqhmEuN6vNtMiVYtkHll92mLno/ykhamc2QtlSdMN60vXYyY3j/o/iTRVUpIE9ZsoxVwzFHNCtBmn+5jmqv+7ngveYPXR7Vp0KW57Hbd/9QDI5ExE16sp/cWYk2yEMzc39vUgNKHPC85UrkrB9Srf5h5OyrXcOAPPwYSU12bvgz1xsHMs+Uv9F7/CA5+5H/G6hZ80SkffwnJ/sB61T+3Mr4s6f9FHP0OtVKsuQDIxHOj/f7iP80/+Oy98uXp20h4bX9UP8GjNd7/UmrUmW7X7e/eL9FhGI0UXrIr0+iWfVdwOSszRGjs6+iGYg6P083/KOHBFTZo4+Cd7fcUjY4fJ3t/7p3V8f+SW7fybuYv/Eige7xnLzXbwIDWGHp90qEWtb2WSGXDrSZNzVp0VrLW75+I4pdHNdvn8dy9Vs7uawpxg/z8C3e1UJoCdy1DxcsctRYu7e6msC7GOd07CoKOR/dsaezQ9K6F/Zmdatg/zQX/xUEYX7P8DTyWCkg/abo7bZ1Ops3ZC/6K//uF3ab2rr8/mnbwj/yMwRAwvibPwQlHJw6MnzYxinf7aM/Fgk4bAmQUI5zn7MLHox/nOzQYD8KK6v8w3D8skRY5B6WrD+7cMS87wbPqvLnwj81sksIromb6dMagKVab+kwuaiSSkxeuZ1oE1N02NZwMe4JW63tHjmR9iFzGYRjJJO+RvSokmOLNG8cZWnlqoUxi3Zaoz8def40GY/U9Wg4l3FJ4rTiEr0plH/2pch9FslAB+0a1nIrFhHbVaEWOz6nvA3mnDmBUbwZnS3BJgJZSDhjVLkQZelplkDBMwey5+vfO/9k0kR3SEaRC/+xr7KF605ABgtab1bYGFtuR5EbrHyRe4f/7T0FfnmASPFeEX0ag02VQe0lV71rzrGxzb55cJW4UgJ9s46oXmLo+rwjUpap9Nk5wKdbqn+Deo5/TW7fU8Z3PogY3cd7yvm1SuTBTeZCgD5uWLR0z7vsaRAK8Gg20HofwDhR73rKaCMH7NDBuoyu+1SL2yL/VUx0Vu0zg3tuIaTpr9NnHlYtseyb1qPD4Ar//RjLnWDL+rUZae0EoMofnVaZROn/X8Nb4KG/xbvMDaMmmKfmqUpJ99MdeCRXE0u9WqPegutecQ5TSwnRl48QK4L23vA9J3sun+IindNqt+HyJyYS/I89bQya4ZR39xNShiqFwsGJooQf9bP0k3gnL7L7HR6uVEGv55B5mpOKCHa7eEThNFTHgUrrguKca0XEE08Ci3zEreldszYbLUK5tbWWLFEAt69EJW778vwpcar7SoHrISRJUA01vQi3hXdqRfNEj7ims4DwcfXqLwNXjUOZiuAAA='],
    ['box', 'panel.c.client.icon.box', 'data:image/webp;base64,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'],
    ['crystal', 'panel.c.client.icon.crystal', 'data:image/webp;base64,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'],
  ]
  let clientShortcutRecording = false, clientUpdateWatch = 0
  // Whether the 客户端 tab is the one on the screen. What the client finishes late (a write, 检查更新) redraws the tab
  // only then: it never takes the person back to it from another tab, or draws it while 设置 is not open.
  const clientTabShown = () => state.settingsTab === 'client' && Boolean($('settings')?.classList.contains('on'))
  // A client that will not do something says why in words (a Tauri command's error), not as an Error: they are shown
  // as said, not as 操作失败.
  const fromClient = async call => {
    try { return await call() } catch (error) { throw error instanceof Error ? error : new Error(String(error || t('panel.c.client.failed'))) }
  }
  // The two lines about updates, worded as the client words them: the version running with 检查更新, and once a package
  // is ready, the one with 重启更新.
  function clientUpdateLines(u, running) {
    u = u || {}
    const st = u.status
    const said = st === 'checking' ? t('panel.c.client.update.checking')
      : st === 'downloading' ? (u.percent == null ? t('panel.c.client.update.downloading', { version: u.version }) : t('panel.c.client.update.downloadingPct', { version: u.version, percent: fmt.percent(Number(u.percent) / 100) }))
      : st === 'failed' && !u.ready ? String(u.error || '')
      : st === 'none' ? t('panel.c.client.update.latest')
      : t('panel.c.client.update.auto')
    const lines = { check: { title: running ? t('panel.c.client.update.current', { version: running }) : t('panel.c.client.update.currentUnknown'), hint: said, busy: st === 'checking' || st === 'downloading' || st === 'installing' }, ready: null }
    if (u.ready && u.version) {
      lines.ready = {
        title: t('panel.c.client.update.ready', { version: u.version }),
        hint: st === 'installing' ? t('panel.c.client.update.installing') : st === 'failed' ? String(u.error || '') : (u.notes || t('panel.c.client.update.verified')),
        go: st === 'failed' ? t('panel.c.common.retry') : t('panel.c.client.update.restart'),
        busy: st === 'installing' || st === 'verified' || st === 'checking',
      }
    }
    return lines
  }
  // A shortcut as the client keeps it (Alt+Shift+KeyZ), and as a person reads it: the signs on a Mac's keys, else
  // Alt + Shift + Z.
  function clientShortcutWords(shortcut, mac) {
    const space = t('panel.c.client.key.space')
    const names = mac ? { Ctrl: '⌃', Control: '⌃', Alt: '⌥', Shift: '⇧', Super: '⌘', Meta: '⌘', Space: space } : { Super: 'Win', Meta: 'Win', Space: space }
    const parts = String(shortcut || '').split('+').filter(Boolean).map(part => names[part] ?? part.replace(/^Key(?=[A-Z]$)/, '').replace(/^Digit(?=\d$)/, ''))
    return parts.join(mac ? ' ' : ' + ')
  }
  // The key pressed while recording, in the client's way. It holds Ctrl, Alt or the Windows / ⌘ key (Shift alone is
  // typing a capital): a key taken for the whole computer would be lost to typing everywhere else. The client holds
  // to the same when it is written.
  function clientShortcutOf(event) {
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(event.key)) return null
    if (!event.ctrlKey && !event.altKey && !event.metaKey) return null
    const parts = []
    if (event.ctrlKey) parts.push('Ctrl')
    if (event.altKey) parts.push('Alt')
    if (event.shiftKey) parts.push('Shift')
    if (event.metaKey) parts.push('Super')
    parts.push(event.code || event.key)
    return parts.join('+')
  }
  // While an update is being looked for or fetched, the tab looks again every two seconds, for a minute at most.
  function watchClientUpdate() {
    clearTimeout(clientUpdateWatch)
    let rounds = 0
    const look = async () => {
      const shell = clientSettingsShell()
      if (!shell || !clientTabShown()) return
      const got = await shell.read().catch(() => null)
      const st = got?.update?.status
      if (st !== 'checking' && st !== 'downloading') return renderSettings('client')
      if (++rounds < 30) clientUpdateWatch = setTimeout(look, 2000)
    }
    clientUpdateWatch = setTimeout(look, 2000)
  }

  function strongPokeWebPref(key, fallback) {
    try {
      const v = localStorage.getItem(`zy_sp_${key}`)
      return v == null ? fallback : v
    } catch { return fallback }
  }
  function setStrongPokeWebPref(key, val) {
    try { localStorage.setItem(`zy_sp_${key}`, String(val)) } catch {}
  }
  function clientStrongPokeCard({ shell, controls }) {
    const hasNative = Boolean(controls && typeof controls.value('poke_enter_style') === 'string')
    const previewBtn = el('button', {
      type: 'button',
      class: 'act-link',
      text: t('panel.c.poke.preview'),
      'data-client-action': 'preview-strong-poke',
      onclick: guard(async () => {
        if (typeof window.__zhiyuanShell?.strongPoke?.preview === 'function') {
          await fromClient(() => window.__zhiyuanShell.strongPoke.preview())
        } else {
          openStrongPokeWebPreview()
        }
      }),
    })
    let styleGroup
    let soundCtrl
    let meetingCtrl
    if (hasNative) {
      const { choose, toggle } = controls
      styleGroup = choose('poke_enter_style', t('panel.c.poke.animation'), [
        ['wiggle', t('panel.c.poke.wiggle')],
        ['shake', t('panel.c.poke.shake')],
      ], 'wiggle')
      soundCtrl = toggle('poke_sound_enabled', t('panel.c.poke.sound'))
      meetingCtrl = toggle('poke_meeting_mode', t('panel.c.poke.focus'))
    } else {
      let curStyle = strongPokeWebPref('enter_style', 'wiggle') === 'shake' ? 'shake' : 'wiggle'
      const styleButtons = [['wiggle', t('panel.c.poke.wiggle')], ['shake', t('panel.c.poke.shake')]].map(([val, label]) => {
        const b = el('button', {
          type: 'button',
          'data-choice-value': val,
          'aria-pressed': String(curStyle === val),
          text: label,
          onclick: () => {
            curStyle = val
            setStrongPokeWebPref('enter_style', val)
            for (const x of styleButtons) x.setAttribute('aria-pressed', String(x.dataset.choiceValue === val))
          },
        })
        return b
      })
      styleGroup = el('div', { class: 'seg', role: 'group', 'aria-label': t('panel.c.poke.animation') }, ...styleButtons)
      const makeSwitch = (prefKey, label, defOn) => {
        let on = strongPokeWebPref(prefKey, defOn ? '1' : '0') === '1'
        const sw = el('button', {
          type: 'button',
          class: 'settings-switch',
          role: 'switch',
          'aria-checked': String(on),
          'aria-label': label,
          onclick: () => {
            on = !on
            setStrongPokeWebPref(prefKey, on ? '1' : '0')
            if (prefKey === 'meeting_mode') renderStrongPokeWebModal({ force: true })
            sw.setAttribute('aria-checked', String(on))
          },
        })
        return sw
      }
      soundCtrl = makeSwitch('sound_enabled', t('panel.c.poke.sound'), true)
      meetingCtrl = makeSwitch('meeting_mode', t('panel.c.poke.focus'), false)
    }
    return [el('p', { class: 'settings-sub-label', id: 'client-settings-strong-poke', text: t('panel.c.poke.title') }),
      settingsRow(t('panel.c.poke.enter'), t('panel.c.poke.enterHint'), [styleGroup, previewBtn]),
      settingsRow(t('panel.c.poke.sound'), t('panel.c.poke.soundHint'), [soundCtrl]),
      settingsRow(t('panel.c.poke.meeting'), t(hasNative ? 'panel.c.poke.meetingHint' : 'panel.c.poke.webMeetingHint'), [meetingCtrl])]
  }

  // ==== 强力拍一拍（催他干活）：发起、冷却、回执、网页降级弹窗与桌面端双向桥接 ====
  const STRONG_POKE_AUTO_EXPOSE_MS = 15 * 60 * 1000
  let strongPokeCdTimer = 0
  let strongPokeOverlayEl = null
  let strongPokeAudio = null

  const strongPokeServerNow = () => Date.now() + (state.strongPokeClockOffset || 0)
  const strongPokeRemainingMs = () => Math.max(0, (state.strongPokeCooldownUntil || 0) - strongPokeServerNow())

  function playStrongPokeCoughSound() {
    try {
      if (strongPokeWebPref('sound_enabled', '1') !== '1') return
      if (!window.AudioContext) return
      strongPokeAudio ??= new AudioContext()
      const tone = strongPokeAudio.createOscillator(), volume = strongPokeAudio.createGain()
      tone.connect(volume).connect(strongPokeAudio.destination)
      volume.gain.value = 0.1
      tone.start()
      tone.stop(strongPokeAudio.currentTime + 0.2)
    } catch { /* 浏览器自动播放策略拦截时不报错 */ }
  }

  function syncStrongPokeCooldownButtons() {
    const remMs = strongPokeRemainingMs()
    const totalMs = state.strongPokeCooldownMs || 15000
    const sec = Math.ceil(remMs / 1000)
    const pct = remMs > 0 ? Math.max(0, Math.min(100, ((totalMs - remMs) / totalMs) * 100)) : 0
    for (const btn of document.querySelectorAll('.sp-btn[data-sp-trigger="1"]')) {
      const span = btn.querySelector('span')
      const baseLabel = btn.dataset.spLabel || t('panel.c.poke.action')
      if (remMs > 0) {
        btn.classList.add('cooling')
        btn.style.setProperty('--cd-pct', `${pct.toFixed(1)}%`)
        btn.setAttribute('aria-disabled', 'true')
        if (span) span.textContent = t('panel.c.poke.cooldown', { v0: sec })
      } else {
        btn.classList.remove('cooling')
        btn.style.removeProperty('--cd-pct')
        btn.removeAttribute('aria-disabled')
        if (span) span.textContent = baseLabel
      }
    }
    if (remMs > 0 && !strongPokeCdTimer) {
      strongPokeCdTimer = setInterval(() => {
        if (strongPokeRemainingMs() <= 0) {
          clearInterval(strongPokeCdTimer)
          strongPokeCdTimer = 0
        }
        syncStrongPokeCooldownButtons()
      }, 250)
    } else if (remMs <= 0 && strongPokeCdTimer) {
      clearInterval(strongPokeCdTimer)
      strongPokeCdTimer = 0
    }
  }

  function strongPokeReceiptInfo(poke) {
    if (!poke) return null
    const who = poke.targetName || t('panel.c.poke.peer')
    switch (poke.state) {
      case 'pending': return { tone: 'warn', text: t('panel.c.poke.offline', { v0: who }) }
      case 'delivered': return { tone: 'accent', text: t('panel.c.poke.waiting', { v0: who }) }
      case 'protected': return { tone: 'warn', text: t('panel.c.poke.protected', { v0: who }) }
      case 'snoozed': return { tone: 'accent', text: poke.snoozeLabel === '已暂时收起' ? t('panel.c.poke.hidden', { v0: who }) : t('panel.c.poke.snoozed', { v0: who, v1: poke.snoozeLabel || t('panel.c.poke.later') }) }
      case 'handed_ai': return { tone: 'ok', text: t('panel.c.poke.given', { v0: who }) }
      case 'replied': return { tone: 'ok', text: poke.replyText ? t('panel.c.poke.replyText', { v0: who, v1: poke.replyText }) : t('panel.c.poke.replyOk', { v0: who }) }
      case 'opened': return { tone: 'ok', text: t('panel.c.poke.opened', { v0: who }) }
      case 'expired': return { tone: '', text: t('panel.c.poke.expired', { v0: who }) }
      default: return null
    }
  }

  function outgoingStrongPokesFor(sourceType, messageId) {
    const byTarget = new Map()
    for (const p of state.strongPokesOutgoing || []) {
      if (p.sourceType !== sourceType || p.messageId !== messageId) continue
      if (p.state === 'cancelled') continue
      if (!byTarget.has(p.targetId)) byTarget.set(p.targetId, p)
    }
    return [...byTarget.values()]
  }

  function renderStrongPokeReceiptOnly(sourceType, messageId) {
    const list = outgoingStrongPokesFor(sourceType, messageId)
    if (!list.length) return null
    const items = list.map(p => {
      const info = strongPokeReceiptInfo(p)
      return info ? el('span', { class: `sp-receipt${info.tone ? ` is-${info.tone}` : ''}`, text: info.text }) : null
    }).filter(Boolean)
    return items.length ? el('div', { class: 'sp-receipt-list' }, ...items) : null
  }

  function strongPokeTriggerButton(label, onClick) {
    const remMs = strongPokeRemainingMs()
    const totalMs = state.strongPokeCooldownMs || 15000
    const sec = Math.ceil(remMs / 1000)
    const pct = remMs > 0 ? Math.max(0, Math.min(100, ((totalMs - remMs) / totalMs) * 100)) : 0
    const btn = el('button', {
      type: 'button',
      class: `sp-btn${remMs > 0 ? ' cooling' : ''}`,
      'data-sp-trigger': '1',
      'data-sp-label': label,
      ...(remMs > 0 ? { 'aria-disabled': 'true' } : {}),
      onclick: () => {
        const left = strongPokeRemainingMs()
        if (left > 0) {
          toast(t('panel.c.poke.seconds', { v0: Math.max(1, Math.ceil(left / 1000)) }), 'warn')
          return
        }
        onClick()
      },
    }, el('span', { text: remMs > 0 ? t('panel.c.poke.cooldown', { v0: sec }) : label }))
    if (remMs > 0) btn.style.setProperty('--cd-pct', `${pct.toFixed(1)}%`)
    return btn
  }

  function renderStrongPokeDmBlock(m) {
    const sentMs = Date.parse(m.sentAt || m.createdAt || '') || 0
    const over15m = sentMs > 0 && (Date.now() - sentMs >= STRONG_POKE_AUTO_EXPOSE_MS)
    const receipts = renderStrongPokeReceiptOnly('dm', m.id)
    if (!over15m && !receipts) return null
    const btn = strongPokeTriggerButton(t('panel.c.poke.action'), () => triggerStrongPoke({ sourceType: 'dm', messageId: m.id, targetName: m.to }))
    return el('div', { class: 'sp-wrap' },
      el('div', { class: 'sp-foot' }, btn),
      receipts)
  }

  function strongPokeGroupTargets(detail, m) {
    if (!detail || !m) return []
    const members = Array.isArray(detail.members) ? detail.members : []
    const byId = new Map(members.map(mem => [mem.id, mem.name || mem.id]))
    const msgs = Array.isArray(detail.messages) ? detail.messages : []
    const replied = new Set()
    const states = Array.isArray(m.states) ? m.states : []
    for (const s of states) {
      if (s?.userId && !['pending', 'working'].includes(s.state)) replied.add(s.userId)
    }
    const baseSeq = Number(m.seq || 0)
    for (const other of msgs) {
      if (!other || other.recalled || other.fromId === m.fromId) continue
      if (baseSeq > 0 && Number(other.seq || 0) <= baseSeq) continue
      if (other.replyToId === m.id || other.kind === 'report') replied.add(other.fromId)
    }
    const assignees = states.filter(s => ['pending', 'working'].includes(s.state)).map(s => s.userId).filter(Boolean)
    const rawMentions = Array.isArray(m.mentions)
      ? m.mentions.map(item => (typeof item === 'string' ? item : item?.id)).filter(Boolean)
      : []
    const mentions = rawMentions.includes('all')
      ? members.map(mem => mem.id)
      : rawMentions.filter(id => id && id !== 'all')
    const pool = assignees.length ? assignees : mentions
    return [...new Set(pool)]
      .filter(uid => uid && uid !== state.me?.id && !replied.has(uid) && byId.has(uid))
      .map(uid => ({ id: uid, name: byId.get(uid) }))
  }

  function toggleStrongPokePicker(key, targets) {
    if (state.strongPokePickerKey === key) {
      state.strongPokePickerKey = ''
      state.strongPokePickerNote = ''
    } else {
      state.strongPokePickerKey = key
      state.strongPokePickerPicked = new Set(targets.map(target => target.id))
      state.strongPokePickerNote = ''
    }
    renderDetail()
  }

  function renderStrongPokeGroupBlock(group, m, targets) {
    const pickerKey = `group:${m.id}`
    const pickerOpen = state.strongPokePickerKey === pickerKey
    const sentMs = Date.parse(m.sentAt || m.createdAt || '') || 0
    const over15m = sentMs > 0 && (Date.now() - sentMs >= STRONG_POKE_AUTO_EXPOSE_MS)
    const receipts = renderStrongPokeReceiptOnly('group', m.id)
    if (!over15m && !receipts && !pickerOpen) return null
    const label = targets.length > 1 ? t('panel.c.poke.count', { v0: targets.length }) : t('panel.c.poke.name', { v0: targets[0].name })
    const triggerBtn = strongPokeTriggerButton(label, () => {
      if (targets.length === 1) {
        triggerStrongPoke({ sourceType: 'group', groupId: group.id, messageId: m.id, targetIds: [targets[0].id], targetName: targets[0].name })
      } else {
        toggleStrongPokePicker(pickerKey, targets)
      }
    })
    let pickerEl = null
    if (pickerOpen) {
      const chips = targets.map(target => {
        const picked = state.strongPokePickerPicked.has(target.id)
        return el('button', {
          type: 'button',
          class: 'sp-chip',
          'aria-pressed': String(picked),
          text: target.name,
          onclick: () => {
            if (state.strongPokePickerPicked.has(target.id)) state.strongPokePickerPicked.delete(target.id)
            else state.strongPokePickerPicked.add(target.id)
            renderDetail()
          },
        })
      })
      const noteInput = el('input', {
        type: 'text',
        class: 'sp-picker-input',
        maxlength: '200',
        placeholder: t('panel.c.poke.note'),
        value: state.strongPokePickerNote || '',
        oninput: e => { state.strongPokePickerNote = e.target.value },
      })
      const sendBtn = el('button', {
        type: 'button',
        class: 'sp-btn pri',
        text: t('panel.c.poke.now'),
        onclick: () => {
          const ids = [...state.strongPokePickerPicked]
          if (!ids.length) return toast(t('panel.c.poke.select'), 'warn')
          const names = targets.filter(target => ids.includes(target.id)).map(target => target.name).join('、')
          const note = (state.strongPokePickerNote || '').trim()
          state.strongPokePickerKey = ''
          state.strongPokePickerNote = ''
          triggerStrongPoke({ sourceType: 'group', groupId: group.id, messageId: m.id, targetIds: ids, targetName: names, note })
        },
      })
      pickerEl = el('div', { class: 'sp-picker' },
        el('div', { class: 'sp-picker-head' },
          el('span', { text: t('panel.c.poke.only') }),
          el('button', { type: 'button', class: 'meta-link', text: t('panel.c.poke.cancel'), onclick: () => { state.strongPokePickerKey = ''; renderDetail() } })),
        el('div', { class: 'sp-picker-chips' }, ...chips),
        el('div', { class: 'sp-picker-row' }, noteInput, sendBtn))
    }
    return el('div', { class: 'sp-wrap' },
      el('div', { class: 'sp-foot' }, triggerBtn),
      pickerEl,
      receipts)
  }

  async function triggerStrongPoke({ sourceType, groupId = null, messageId, targetIds = null, targetName = '', note = '' }) {
    const left = strongPokeRemainingMs()
    if (left > 0) {
      toast(t('panel.c.poke.seconds', { v0: Math.max(1, Math.ceil(left / 1000)) }), 'warn')
      return
    }
    const key = `${sourceType}:${messageId}`
    if (state.strongPokeSendingKey === key) return
    state.strongPokeSendingKey = key
    try {
      const payload = {
        sourceType,
        messageId,
        ...(groupId ? { groupId } : {}),
        ...(Array.isArray(targetIds) ? { targetIds } : {}),
        ...(note ? { note } : {}),
      }
      const res = await api('strong-pokes', { method: 'POST', body: payload })
      if (Number(res?.serverNow) > 0) state.strongPokeClockOffset = Number(res.serverNow) - Date.now()
      state.strongPokeCooldownMs = Number(res?.cooldownMs) || 15000
      state.strongPokeCooldownUntil = Number(res?.cooldownUntil) || (strongPokeServerNow() + state.strongPokeCooldownMs)
      if (Array.isArray(res?.pokes)) {
        const ids = new Set(res.pokes.map(p => p.id))
        state.strongPokesOutgoing = [...res.pokes, ...(state.strongPokesOutgoing || []).filter(p => !ids.has(p.id))]
      }
      toast(targetName ? t('panel.c.poke.sentTo', { v0: targetName }) : t('panel.c.poke.sent'))
      renderDetail()
      syncStrongPokeCooldownButtons()
    } catch (err) {
      if (err?.code === 'PANEL_SIGN_IN_NEEDED') {
        if (err?.code === 'PANEL_SIGN_IN_NEEDED') return gate(t('panel.c.poke.signIn'))
      }
      if (err?.code === 'STRONG_POKE_COOLDOWN' && Number(err?.cooldownUntil) > 0) {
        state.strongPokeCooldownUntil = Number(err.cooldownUntil)
        syncStrongPokeCooldownButtons()
      }
      toast(err?.message || t('panel.c.poke.failed'), 'warn')
    } finally {
      if (state.strongPokeSendingKey === key) state.strongPokeSendingKey = ''
    }
  }

  function waitDurationLabel(isoStr) {
    const ms = Date.parse(isoStr || '')
    if (!Number.isFinite(ms)) return t('panel.c.poke.just')
    const mins = Math.max(0, Math.floor((Date.now() - ms) / 60000))
    if (mins < 1) return t('panel.c.poke.just')
    if (mins < 60) return t('panel.c.poke.minutes', { v0: mins })
    const hrs = Math.floor(mins / 60)
    return t('panel.c.poke.hours', { v0: hrs })
  }

  function locateStrongPokeOrigin(poke) {
    if (!poke) return
    show('messages')
    if (poke.sourceType === 'group' && poke.groupId) {
      jumpToGroupMessage(poke.groupId, poke.messageId, { seq: poke.taskSeq || 0 })
    } else if (poke.senderId) {
      openSearchPeer(poke.senderId, poke.messageId)
    }
  }

  async function executeStrongPokeAction(detail) {
    const pokeId = String(detail?.id || '').trim()
    const kind = String(detail?.kind || '').trim()
    if (!pokeId || !kind) return
    const poke = (state.strongPokesIncoming || []).find(p => p.id === pokeId) || detail.poke || null
    if (kind === 'status') {
      await api(`strong-pokes/${encodeURIComponent(pokeId)}/status`, {
        method: 'POST',
        body: {
          status: detail.status,
          ...(detail.collapsed ? { collapsed: true } : {}),
          ...(detail.snoozeMinutes ? { snoozeMinutes: detail.snoozeMinutes } : {}),
          ...(detail.afterMeeting ? { afterMeeting: true } : {}),
          ...(detail.snoozeLabel ? { snoozeLabel: detail.snoozeLabel } : {}),
        },
      }).catch(() => {})
      await refreshStrongPokes({ quiet: true }).catch(() => {})
      return
    }
    if (kind === 'reply') {
      await api(`strong-pokes/${encodeURIComponent(pokeId)}/respond`, {
        method: 'POST',
        body: { action: 'reply', text: detail.text },
      })
      state.strongPokesIncoming = (state.strongPokesIncoming || []).filter(p => p.id !== pokeId)
      state.strongPokeWebDrafts.delete(pokeId)
      state.strongPokeWebError = ''
      renderStrongPokeWebModal()
      toast(t('panel.c.poke.replied'))
      await loadMessages(true, { skipSame: true }).catch(() => {})
      return
    }
    if (kind === 'handoff_ai') {
      await api(`strong-pokes/${encodeURIComponent(pokeId)}/respond`, {
        method: 'POST',
        body: { action: 'handoff_ai', ...(detail.agent ? { agent: detail.agent } : {}) },
      })
      state.strongPokesIncoming = (state.strongPokesIncoming || []).filter(p => p.id !== pokeId)
      state.strongPokeWebDrafts.delete(pokeId)
      state.strongPokeWebError = ''
      renderStrongPokeWebModal()
      toast(t('panel.c.poke.handed'))
      await loadMessages(true, { skipSame: true }).catch(() => {})
      return
    }
    if (kind === 'open') {
      await api(`strong-pokes/${encodeURIComponent(pokeId)}/respond`, {
        method: 'POST',
        body: { action: 'open' },
      }).catch(() => {})
      state.strongPokesIncoming = (state.strongPokesIncoming || []).filter(p => p.id !== pokeId)
      state.strongPokeWebDrafts.delete(pokeId)
      state.strongPokeWebError = ''
      renderStrongPokeWebModal()
      if (poke) locateStrongPokeOrigin(poke)
      await refreshStrongPokes({ quiet: true }).catch(() => {})
    }
  }

  function linkifyStrongPokeText(text) {
    const frag = document.createDocumentFragment()
    const raw = String(text || '')
    const re = /(https?:\/\/[^\s<>"'`]+)/g
    let last = 0
    let match
    while ((match = re.exec(raw)) !== null) {
      if (match.index > last) frag.append(raw.slice(last, match.index))
      const url = match[1].replace(/[),.;!?，。；！？】》]+$/, '')
      const trail = match[1].slice(url.length)
      const a = el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', text: url })
      frag.append(a)
      if (trail) frag.append(trail)
      last = match.index + match[0].length
    }
    if (last < raw.length) frag.append(raw.slice(last))
    return frag
  }

  function openStrongPokeWebPreview() {
    state.strongPokeWebPreview = {
      id: '__preview__',
      sourceType: 'dm',
      senderName: t('panel.c.poke.sample'),
      note: t('panel.c.poke.sampleTitle'),
      summary: t('panel.c.poke.sampleBody'),
      sourceSentAt: new Date(Date.now() - 18 * 60 * 1000).toISOString(),
      createdAt: new Date().toISOString(),
      state: 'delivered',
      isPreview: true,
    }
    state.strongPokeWebShownIds.delete('__preview__')
    state.strongPokeWebSnoozeOpen = false
    state.strongPokeWebError = ''
    renderStrongPokeWebModal({ force: true })
  }

  function dismissStrongPokeWebCurrent() {
    if (state.strongPokeWebPreview) {
      state.strongPokeWebPreview = null
      state.strongPokeWebSnoozeOpen = false
      state.strongPokeWebError = ''
      state.strongPokeWebCurrentId = ''
      renderStrongPokeWebModal({ force: true })
      return true
    }
    const curId = state.strongPokeWebCurrentId
    if (!curId) return false
    state.strongPokeWebDismissed.add(curId)
    state.strongPokeWebSnoozeOpen = false
    state.strongPokeWebError = ''
    renderStrongPokeWebModal({ force: true })
    void executeStrongPokeAction({ id: curId, kind: 'status', status: 'snoozed', collapsed: true, snoozeLabel: '已暂时收起' })
    return true
  }

  function renderStrongPokeWebModal({ force = false } = {}) {
    // 桌面端客户端会通过原生置顶浮窗承接，面板不再重复叠第二张卡。
    if (typeof window.__zhiyuanShell?.strongPoke?.sync === 'function') {
      if (strongPokeOverlayEl) strongPokeOverlayEl.hidden = true
      state.strongPokeWebCurrentId = ''
      return
    }
    const nowMs = strongPokeServerNow()
    const realQueue = strongPokeWebPref('meeting_mode', '0') === '1' ? [] : (state.strongPokesIncoming || []).filter(p => {
      if (state.strongPokeWebDismissed.has(p.id)) return false
      if (p.state === 'snoozed') {
        if (!p.snoozeUntil) return false
        return Date.parse(p.snoozeUntil) <= nowMs
      }
      return true
    })
    const queue = state.strongPokeWebPreview ? [state.strongPokeWebPreview] : realQueue
    if (!queue.length) {
      if (strongPokeOverlayEl) strongPokeOverlayEl.hidden = true
      state.strongPokeWebCurrentId = ''
      state.strongPokeWebError = ''
      state.strongPokeWebSnoozeOpen = false
      return
    }
    if (!strongPokeOverlayEl) {
      strongPokeOverlayEl = el('div', { class: 'sp-overlay', role: 'dialog', 'aria-modal': 'false', 'aria-label': t('panel.c.poke.dialog') })
      document.body.append(strongPokeOverlayEl)
    }
    const current = queue[0]
    const isPreview = Boolean(current.isPreview)
    // 轮询期间如果当前正在看的还是同一张卡且没有显式强制重绘，保留用户输入和焦点不打断
    if (!force && !strongPokeOverlayEl.hidden && state.strongPokeWebCurrentId === current.id) {
      const tagEl = strongPokeOverlayEl.querySelector('.sp-modal-tag')
      if (tagEl) {
        tagEl.hidden = queue.length <= 1
        if (queue.length > 1) tagEl.textContent = `1 / ${queue.length}`
      }
      return
    }
    state.strongPokeWebCurrentId = current.id
    const isNewArrival = !state.strongPokeWebShownIds.has(current.id)
    if (isNewArrival) {
      state.strongPokeWebShownIds.add(current.id)
      playStrongPokeCoughSound()
      if (!isPreview && current.state === 'pending') {
        void executeStrongPokeAction({ id: current.id, kind: 'status', status: 'delivered' })
      }
    }
    const enterStyle = strongPokeWebPref('enter_style', 'wiggle') === 'shake' ? 'shake' : 'wiggle'
    const closePreview = () => { state.strongPokeWebPreview = null; state.strongPokeWebSnoozeOpen = false; state.strongPokeWebError = ''; state.strongPokeWebCurrentId = ''; renderStrongPokeWebModal({ force: true }) }
    const stackClass = `sp-stack${queue.length > 1 ? ' has-more' : ''}${queue.length > 2 ? ' has-many' : ''}`
    const sourceText = isPreview
      ? t('panel.c.poke.effect', { v0: enterStyle === 'shake' ? t('panel.c.poke.shake') : t('panel.c.poke.wiggle') })
      : (current.sourceType === 'group' && current.groupName
        ? t('panel.c.poke.group', { v0: current.groupName, v1: waitDurationLabel(current.sourceSentAt || current.createdAt) })
        : t('panel.c.poke.direct', { v0: waitDurationLabel(current.sourceSentAt || current.createdAt) }))
    const draft = state.strongPokeWebDrafts.get(current.id) || ''
    const inputEl = el('input', {
      type: 'text',
      class: 'sp-reply-input',
      maxlength: '500',
      placeholder: t('panel.c.poke.reply'),
      value: draft,
    })
    const sendBtn = el('button', {
      type: 'button',
      class: `sp-btn${draft.trim() ? ' pri' : ''}`,
      text: t('panel.c.poke.send'),
      disabled: !draft.trim(),
    })
    const sendQuick = text => guard(async () => {
      if (isPreview) { closePreview(); toast(t('panel.c.poke.end')); return }
      const val = String(text || '').trim()
      if (!val) return toast(t('panel.c.poke.empty'), 'warn')
      try {
        await executeStrongPokeAction({ id: current.id, kind: 'reply', text: val, poke: current })
      } catch (err) {
        state.strongPokeWebError = err?.message || t('panel.c.poke.retry')
        renderStrongPokeWebModal({ force: true })
      }
    })()
    inputEl.addEventListener('input', () => {
      state.strongPokeWebDrafts.set(current.id, inputEl.value)
      const has = Boolean(inputEl.value.trim())
      sendBtn.disabled = !has
      sendBtn.classList.toggle('pri', has)
    })
    inputEl.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); sendQuick(inputEl.value) }
    })
    sendBtn.onclick = () => sendQuick(inputEl.value)

    const snoozeMenu = el('div', { class: 'sp-snooze-pop', hidden: !state.strongPokeWebSnoozeOpen },
      el('button', { type: 'button', class: 'sp-snooze-opt', text: t('panel.c.poke.delay15'), onclick: guard(async () => { state.strongPokeWebSnoozeOpen = false; if (isPreview) { closePreview(); return } state.strongPokeWebDismissed.add(current.id); renderStrongPokeWebModal({ force: true }); await executeStrongPokeAction({ id: current.id, kind: 'status', status: 'snoozed', snoozeMinutes: 15, snoozeLabel: t('panel.c.poke.in15') }) }) }),
      el('button', { type: 'button', class: 'sp-snooze-opt', text: t('panel.c.poke.delay60'), onclick: guard(async () => { state.strongPokeWebSnoozeOpen = false; if (isPreview) { closePreview(); return } state.strongPokeWebDismissed.add(current.id); renderStrongPokeWebModal({ force: true }); await executeStrongPokeAction({ id: current.id, kind: 'status', status: 'snoozed', snoozeMinutes: 60, snoozeLabel: t('panel.c.poke.in60') }) }) }))

    const bodyEl = el('div', { class: 'sp-modal-body' })
    bodyEl.append(linkifyStrongPokeText(current.summary || t('panel.c.poke.pending')))

    const modal = el('div', { class: `sp-modal${isNewArrival ? ` anim-${enterStyle}` : ''}` },
      el('div', { class: 'sp-modal-head' },
        el('div', { class: 'sp-modal-sender' },
          el('div', { class: 'sp-modal-avatar', text: (current.senderName || t('panel.c.poke.initial')).slice(0, 1) }),
          el('div', {},
            el('div', { class: 'sp-modal-title' },
              el('span', { text: t('panel.c.poke.sender', { v0: current.senderName || t('panel.c.poke.colleague') }) }),
              el('span', { class: 'sp-modal-tag', text: `1 / ${queue.length}`, hidden: queue.length <= 1 })),
            el('div', { class: 'sp-modal-sub', text: sourceText }))),
        el('div', { class: 'sp-modal-head-act' },
          el('button', { type: 'button', class: 'sp-btn', text: t('panel.c.poke.snooze'), onclick: e => { e.stopPropagation(); state.strongPokeWebSnoozeOpen = !state.strongPokeWebSnoozeOpen; renderStrongPokeWebModal({ force: true }) } }),
          el('button', { type: 'button', class: 'sp-btn sp-close', text: '×', title: isPreview ? t('panel.c.poke.closePreview') : t('panel.c.poke.dismiss'), 'aria-label': isPreview ? t('panel.c.poke.closePreview') : t('panel.c.poke.hide'), onclick: () => { if (isPreview) { closePreview(); return } dismissStrongPokeWebCurrent() } }),
          snoozeMenu)),
      state.strongPokeWebError
        ? el('div', { class: 'sp-modal-banner' },
            el('span', { text: state.strongPokeWebError }),
            el('button', { type: 'button', class: 'sp-btn', text: t('panel.c.poke.close'), onclick: () => dismissStrongPokeWebCurrent() }))
        : null,
      el('div', { class: 'sp-modal-box' },
        current.note ? el('div', { class: 'sp-modal-note', text: t('panel.c.poke.noteLine', { v0: current.note }) }) : null,
        bodyEl,
        el('div', { class: 'sp-modal-meta' },
          el('span', { class: 'sp-modal-status', text: isPreview ? t('panel.c.poke.demo') : t('panel.c.poke.wait') }),
          el('span', { text: t('panel.c.poke.attached') }))),
      el('div', { class: 'sp-reply-wrap' },
        el('div', { class: 'sp-reply-bar' }, inputEl, sendBtn),
        el('div', { class: 'sp-quick-chips' },
          el('button', { type: 'button', class: 'sp-btn', text: t('panel.c.poke.seen'), onclick: () => sendQuick(t('panel.c.poke.seenBody')) }),
          el('button', { type: 'button', class: 'sp-btn', text: t('panel.c.poke.busy'), onclick: () => sendQuick(t('panel.c.poke.busyBody')) }),
          el('button', { type: 'button', class: 'sp-btn', text: t('panel.c.poke.done'), onclick: () => sendQuick(t('panel.c.poke.doneBody')) }))),
      el('div', { class: 'sp-modal-actions' },
        el('div', { class: 'sp-modal-actions-g' },
          el('button', { type: 'button', class: 'sp-btn pri', text: t('panel.c.poke.ai'), onclick: guard(async () => { if (isPreview) { closePreview(); return } try { await executeStrongPokeAction({ id: current.id, kind: 'handoff_ai', poke: current }) } catch (err) { state.strongPokeWebError = err?.message || t('panel.c.poke.aiFail'); renderStrongPokeWebModal({ force: true }) } }) }),
          el('button', { type: 'button', class: 'sp-btn', text: t('panel.c.poke.open'), onclick: guard(() => isPreview ? closePreview() : executeStrongPokeAction({ id: current.id, kind: 'open', poke: current })) }))))

    modal.addEventListener('click', () => {
      if (state.strongPokeWebSnoozeOpen) {
        state.strongPokeWebSnoozeOpen = false
        renderStrongPokeWebModal({ force: true })
      }
    })
    strongPokeOverlayEl.replaceChildren(el('div', { class: stackClass }, modal))
    strongPokeOverlayEl.hidden = false
  }

  async function refreshStrongPokes({ quiet = false } = {}) {
    if (!token) return
    let data
    try {
      data = await api('strong-pokes?normal=1')
    } catch (err) {
      if (err instanceof Expired) throw err
      if (err?.status === 404 || err?.status === 503) return
      if (!quiet) throw err
      return
    }
    if (!data || typeof data !== 'object') return
    if (Number(data.serverNow) > 0) state.strongPokeClockOffset = Number(data.serverNow) - Date.now()
    if (Number(data.cooldownMs) > 0) state.strongPokeCooldownMs = Number(data.cooldownMs)
    state.strongPokeCooldownUntil = Number(data.cooldownUntil) || 0
    const reminders = Array.isArray(data.reminders) ? data.reminders : []
    const previous = state.nudgeReminders || new Set()
    state.nudgeReminders = new Set(reminders.map(p => p.id))
    for (const poke of reminders) {
      if (previous.has(poke.id)) continue
      const open = guard(() => executeStrongPokeAction({ kind: 'open', id: poke.id, poke }))
      const title = t('panel.c.poke.reminder', { name: poke.senderName })
      toast(title, '', { duration: 8000, actions: [{ label: t('common.action.open'), onAction: open }] })
      if (document.hidden) sendSystemNote(title, '', { tag: 'dazi-nudge-' + poke.id, open })
    }
    const prevOutJson = JSON.stringify(state.strongPokesOutgoing || [])
    state.strongPokesIncoming = Array.isArray(data.incoming) ? data.incoming : []
    state.strongPokesOutgoing = Array.isArray(data.outgoing) ? data.outgoing : []
    if (typeof window.__zhiyuanShell?.strongPoke?.sync === 'function') {
      void Promise.resolve(window.__zhiyuanShell.strongPoke.sync(state.strongPokesIncoming)).catch(() => {})
    } else {
      renderStrongPokeWebModal()
    }
    syncStrongPokeCooldownButtons()
    if (JSON.stringify(state.strongPokesOutgoing) !== prevOutJson && $('messages')?.classList.contains('on')) {
      renderDetail()
    }
  }

  window.addEventListener('dazi-strong-poke-action', event => {
    void executeStrongPokeAction(event?.detail).catch(err => {
      toast(err?.message || t('panel.c.poke.error'), 'warn')
    })
  })
  window.addEventListener('dazi-strong-poke-locate', event => {
    locateStrongPokeOrigin(event?.detail)
  })
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
    if (!strongPokeOverlayEl || strongPokeOverlayEl.hidden) return
    if (state.strongPokeWebSnoozeOpen) {
      event.preventDefault()
      state.strongPokeWebSnoozeOpen = false
      renderStrongPokeWebModal({ force: true })
      return
    }
    if (dismissStrongPokeWebCurrent()) {
      event.preventDefault()
    }
  })
  async function renderClientSettings(host, stale) {
    const shell = clientSettingsShell()
    if (!shell) { host.replaceChildren(el('p', { class: 'settings-member-meta', text: t('panel.c.client.onlyInClient') }), ...clientStrongPokeCard({})); return }
    const [got, wake] = await Promise.all([fromClient(() => shell.read()), typeof shell.wake === 'function' ? shell.wake().catch(() => null) : null])
    if (stale()) return
    const values = got?.values || {}, mac = got?.platform === 'macos'
    const redraw = () => clientTabShown() ? renderSettings('client') : undefined
    const write = (key, value) => guard(async () => { await fromClient(() => shell.write(key, String(value))); await redraw() })
    const on = key => values[key] === true
    // `forced`: on whatever the setting says, and not to be switched here (演练模式 forced by the client's environment).
    const toggle = (key, label, forced = false) => el('button', { type: 'button', class: 'settings-switch', role: 'switch', 'aria-checked': String(forced || on(key)), 'aria-label': label, 'data-client-setting': key, disabled: forced, onclick: write(key, !on(key)) })
    const choose = (key, label, choices) => el('div', { class: 'seg', role: 'group', 'aria-label': label, 'data-client-setting': key },
      ...choices.map(([value, text]) => el('button', { type: 'button', 'aria-pressed': String(String(values[key]) === String(value)), text, onclick: write(key, value) })))
    const label = text => el('p', { class: 'settings-sub-label', text })
    // 图标: only a client that says which mark it shows has the choice (0.5.19 on); an older one has no such row.
    const iconRows = typeof values.icon !== 'string' ? [] : [
      label(t('panel.c.client.iconLabel')),
      settingsRow(t('panel.c.client.iconTitle'), mac ? t('panel.c.client.iconHintMac') : t('panel.c.client.iconHint'), [el('div', { class: 'icon-pick', role: 'group', 'aria-label': t('panel.c.client.iconTitle'), 'data-client-setting': 'icon' },
        ...CLIENT_ICONS.map(([value, name, picture]) => el('button', { type: 'button', 'aria-pressed': String(values.icon === value), onclick: write('icon', value) },
          el('img', { src: picture, alt: '', width: '40', height: '40' }), el('span', { text: t(name) }))))]),
      el('p', { class: 'settings-parent-note', text: mac ? t('panel.c.client.iconNoteMac') : t('panel.c.client.iconNote') }),
    ]

    const keyButton = el('button', { type: 'button', class: 'act-link', 'data-client-setting': 'shortcut', text: clientShortcutRecording ? t('panel.c.client.shortcutRecording') : t('panel.c.client.shortcutChange'),
      onclick: () => { clientShortcutRecording = true; renderSettings('client') } })

    const lines = clientUpdateLines(got?.update, got?.version)
    const check = el('button', { type: 'button', class: 'act-link', text: t('panel.c.client.update.check'), disabled: lines.check.busy, 'data-client-action': 'check-update',
      onclick: guard(async () => { await fromClient(() => shell.checkUpdate()); if (!clientTabShown()) return; await renderSettings('client'); watchClientUpdate() }) })
    const updateRows = [settingsRow(lines.check.title, lines.check.hint, [check])]
    updateRows[0].id = 'client-settings-about'
    if (lines.ready) updateRows.push(settingsRow(lines.ready.title, lines.ready.hint, [el('button', { type: 'button', class: 'primary', text: lines.ready.go, disabled: lines.ready.busy, 'data-client-action': 'install-update',
      onclick: guard(async () => { await fromClient(() => shell.installUpdate()); await redraw() }) })]))

    const wakeRows = []
    if (wake) {
      const status = !wake.enabled ? t('panel.c.client.wake.off') : wake.paused ? t('panel.c.client.wake.paused') : t('panel.c.client.wake.running')
      const last = wake.last_check_utc ? t('panel.c.client.wake.lastCheck', { at: wake.last_check_utc }) : ''
      const now = el('button', { type: 'button', class: 'act-link', text: t('panel.c.client.wake.now'), 'data-client-action': 'wake-now',
        onclick: guard(async () => { await fromClient(() => shell.wakeNow()); setTimeout(redraw, 1500) }) })
      wakeRows.push(settingsRow(status, [last, ...(wake.seats || []).map(s => t('panel.c.client.wake.seat', { agent: s.agent, verdict: s.verdict }))].filter(Boolean).join(' · '), [now]))
      for (const record of (wake.recent || []).slice(0, 3)) {
        wakeRows.push(settingsRow([record.at_utc && `${record.at_utc} UTC`, record.agent].filter(Boolean).join(' · '), [record.reason, record.result, record.dry_run ? t('panel.c.client.wake.dryRun') : ''].filter(Boolean).join(' · ')))
      }
    }

    host.replaceChildren(
      el('div', { class: 'settings-lead' }, el('span', { text: t('panel.c.client.lead') })),
      label(t('panel.c.client.general')),
      settingsRow(t('panel.c.client.autostart'), mac ? t('panel.c.client.autostartHintMac') : t('panel.c.client.autostartHint'), [toggle('autostart', t('panel.c.client.autostart'))]),
      settingsRow(t('panel.c.client.close'), t('panel.c.client.closeHint'), [choose('close_action', t('panel.c.client.close'), [['tray', t('panel.c.client.closeTray')], ['quit', t('panel.c.client.closeQuit')]])]),
      settingsRow(t('panel.c.client.shortcut'), clientShortcutWords(values.shortcut, mac) ? t('panel.c.client.shortcutHint', { keys: clientShortcutWords(values.shortcut, mac) }) : t('panel.c.client.shortcutNone'), [keyButton]),
      settingsRow(t('panel.c.client.handoff'), t('panel.c.client.handoffHint'), [choose('handoff_agent', t('panel.c.client.handoff'), got?.handoff_agents?.map(id => [id, got?.installed_agents?.includes(id) ? t('panel.c.client.installedAgent', { name: AGENT_SHORT[id] || id }) : AGENT_SHORT[id] || id]) || CLIENT_AGENTS)]),
      ...updateRows,
      ...iconRows,
      el('p', { class: 'settings-sub-label', id: 'client-settings-notify', text: t('panel.c.client.notifyLabel') }),
      settingsRow(t('panel.c.client.notifyConfirm'), t('panel.c.client.notifyConfirmHint'), [choose('notify_confirm', t('panel.c.client.notifyConfirm'), CLIENT_LEVELS())]),
      settingsRow(t('panel.c.client.notifyPersonal'), t('panel.c.client.notifyPersonalHint'), [choose('notify_personal', t('panel.c.client.notifyPersonal'), CLIENT_LEVELS())]),
      settingsRow(t('panel.c.client.notifyOther'), t('panel.c.client.notifyOtherHint'), [choose('notify_other', t('panel.c.client.notifyOther'), CLIENT_LEVELS())]),
      el('p', { class: 'settings-parent-note', text: mac ? t('panel.c.client.levelsNoteMac') : t('panel.c.client.levelsNote') }),
      label(t('panel.c.client.island')),
      settingsRow(t('panel.c.client.islandOn'), t('panel.c.client.islandOnHint'), [toggle('island_enabled', t('panel.c.client.islandOn'))]),
      settingsRow(t('panel.c.client.sound'), t('panel.c.client.soundHint'), [toggle('notify_sound', t('panel.c.client.sound'))]),
      settingsRow(t('panel.c.client.clock'), t('panel.c.client.clockHint'), [toggle('clock_reminders', t('panel.c.client.clock'))]),
      settingsRow(t('panel.c.client.fun'), t('panel.c.client.funHint'), [toggle('island_fun', t('panel.c.client.fun'))]),
      ...clientStrongPokeCard({ shell, controls: { toggle, choose, value: key => values[key] } }),
      label(t('panel.c.client.wakeLabel')),
      settingsRow(t('panel.c.client.wakeLabel'), t('panel.c.client.wakeHint'), [toggle('wake_enabled', t('panel.c.client.wakeLabel'))]),
      settingsRow(t('panel.c.client.wakeClaude'), t('panel.c.client.wakeClaudeHint'), [toggle('wake_claude', t('panel.c.client.wakeClaude'))]),
      settingsRow(t('panel.c.client.wakeCodex'), t('panel.c.client.wakeCodexHint'), [toggle('wake_codex', t('panel.c.client.wakeCodex'))]),
      settingsRow(t('panel.c.client.wakeAntigravity'), t('panel.c.client.wakeAntigravityHint'), [toggle('wake_antigravity', t('panel.c.client.wakeAntigravity'))]),
      settingsRow(t('panel.c.client.interval'), '', [choose('wake_interval_secs', t('panel.c.client.interval'), WAKE_INTERVALS())]),
      settingsRow(t('panel.c.client.dryRun'), wake?.dry_run_forced ? t('panel.c.client.dryRunForced') : t('panel.c.client.dryRunHint'), [toggle('wake_dry_run', t('panel.c.client.dryRun'), Boolean(wake?.dry_run_forced))]),
      ...wakeRows,
    )
    const part = { notify: 'client-settings-notify', about: 'client-settings-about' }[state.clientSettingsPart]
    if (part) $(part)?.scrollIntoView?.({ block: 'start' })
    state.clientSettingsPart = ''
  }
  // Recording the shortcut: the next key pressed with Ctrl, Alt or ⌘/Win is it; Esc leaves it as it was. Only while
  // the 客户端 tab is on the screen: gone from it, the key is the page's again. Written or refused, the row is drawn
  // again (a refusal also says why).
  document.addEventListener('keydown', event => {
    if (!clientShortcutRecording) return
    if (!clientTabShown()) { clientShortcutRecording = false; return }
    event.preventDefault(); event.stopPropagation()
    if (event.key === 'Escape') { clientShortcutRecording = false; renderSettings('client'); return }
    const shortcut = clientShortcutOf(event)
    if (!shortcut) return
    clientShortcutRecording = false
    guard(async () => {
      try { await fromClient(() => clientSettingsShell()?.write('shortcut', shortcut)) } finally { if (clientTabShown()) renderSettings('client') }
    })()
  }, true)
