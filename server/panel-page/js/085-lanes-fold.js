
  // ---- Minimalist Side Peek Context Drawer ----
  // ---- 群信息 · 应用和机器人：群里任何人都能拉应用进来、加 Webhook 机器人，也都能移出 ----
  // An app writes here once someone in the group let it in. A webhook bot is a fixed address that writes into this
  // group only, for a script that just pushes. What is here is asked for once per group and kept until changed.
  const machinesOf = gid => state.groupMachines?.get(gid)
  async function loadGroupMachines(gid) {
    state.groupMachines ||= new Map()
    state.groupMachines.set(gid, { ...(machinesOf(gid) || {}), status: 'loading' })
    try {
      const data = await api(`groups/${encodeURIComponent(gid)}/apps`)
      state.groupMachines.set(gid, { status: 'ready', at: Date.now(), apps: data.apps || [], bots: data.bots || [] })
    } catch (error) {
      if (error instanceof Expired) return gate(t('panel.b.sessionExpired'))
      // The server's words, kept as they came; with none, the drawer says so in the language it is drawn in.
      state.groupMachines.set(gid, { status: 'error', at: Date.now(), error: error.message || '', apps: [], bots: [] })
    }
    if (typeof document !== 'undefined' && document && state.current === `group:${gid}`) renderContextDrawer()
  }
  // The address of a bot, shown once asked for, with a line a script can copy. The server may give it from the root of
  // this site (/api/ov-platform/…): a script needs the whole address.
  function renderBotAddress(given) {
    const found = { ...given, url: String(given.url || '').startsWith('/') ? `${location.origin}${given.url}` : String(given.url || '') }
    // The command is the same in both languages; the words it posts are the reader's. JSON-escaped, so any words fit.
    const sample = `curl -X POST '${found.url}' -H 'Content-Type: application/json' -d '${JSON.stringify({ text: t('panel.b.machines.sampleText') }).replace(/'/g, "'\\''")}'`
    return el('div', { class: 'machine-address' },
      el('div', { class: 'settings-sub-label', text: t('panel.b.machines.address') }),
      el('div', { class: 'settings-link-row' }, el('code', { text: found.url }), el('button', { type: 'button', class: 'icon-btn', 'aria-label': t('panel.b.machines.copyAddress'), onclick: () => copyAndSay(found.url) }, icon('copy', 14))),
      found.signSecret ? el('div', { class: 'settings-sub-label', text: t('panel.b.machines.secret') }) : null,
      found.signSecret ? el('div', { class: 'settings-link-row' }, el('code', { text: found.signSecret }), el('button', { type: 'button', class: 'icon-btn', 'aria-label': t('panel.b.machines.copySecret'), onclick: () => copyAndSay(found.signSecret) }, icon('copy', 14))) : null,
      el('div', { class: 'settings-sub-label', text: t('panel.b.machines.try') }),
      el('div', { class: 'settings-link-row' }, el('code', { text: sample }), el('button', { type: 'button', class: 'icon-btn', 'aria-label': t('panel.b.machines.copyTry'), onclick: () => copyAndSay(sample) }, icon('copy', 14))))
  }
  function renderGroupMachines(group) {
    const gid = group.id
    if (!state.groupsOn || group.archived) return null
    const got = machinesOf(gid)
    // Someone else may have let an app in meanwhile: what was fetched a minute ago is fetched again, quietly.
    if (got && got.status !== 'loading' && Date.now() - (got.at || 0) > 60_000) loadGroupMachines(gid)
    if (!got || (got.status === 'loading' && !got.apps)) {
      if (!got) loadGroupMachines(gid)
      return el('div', { class: 'drawer-section' }, el('div', { class: 'drawer-head' }, el('span', { text: t('panel.b.machines.title') })), el('div', { class: 'drawer-note', text: t('panel.b.loading') }))
    }
    const ui = state.machineUi?.gid === gid ? state.machineUi : { gid, mode: '' }
    const setUi = next => { state.machineUi = { gid, ...next }; renderContextDrawer() }
    // What is typed survives the drawer being drawn again (a new message arriving redraws it).
    const keep = (input, key, prop = 'value') => {
      if (ui[key] !== undefined) input[prop] = ui[key]
      input.addEventListener(prop === 'checked' ? 'change' : 'input', () => { if (state.machineUi?.gid === gid) state.machineUi[key] = input[prop] })
      return input
    }
    const total = (got.apps || []).length + (got.bots || []).length
    const head = el('div', { class: 'drawer-head' },
      el('span', { text: total ? t('panel.b.machines.titleCount', { count: total }) : t('panel.b.machines.title') }),
      el('button', { type: 'button', class: 'meta-link', text: ui.mode ? t('panel.b.collapse') : t('panel.b.machines.add'), onclick: () => setUi({ mode: ui.mode ? '' : 'choose' }) }))
    const parts = [head]
    if (ui.mode === 'choose') {
      parts.push(el('div', { class: 'machine-choose' },
        el('button', { type: 'button', class: 'machine-choice', onclick: () => setUi({ mode: 'add-app', results: null }) },
          el('strong', { text: t('panel.b.machines.addApp') }), el('span', { text: t('panel.b.machines.addAppHint') })),
        el('button', { type: 'button', class: 'machine-choice', onclick: () => setUi({ mode: 'add-bot' }) },
          el('strong', { text: t('panel.b.machines.addBot') }), el('span', { text: t('panel.b.machines.addBotHint') }))))
    } else if (ui.mode === 'add-app') {
      const q = keep(el('input', { class: 'settings-input', type: 'search', placeholder: t('panel.b.machines.searchPlaceholder'), 'aria-label': t('panel.b.machines.searchLabel') }), 'q')
      const search = guard(async () => {
        const found = await api(`apps/search?q=${encodeURIComponent(q.value.trim())}`)
        setUi({ mode: 'add-app', results: Array.isArray(found) ? found : (found.apps || []), q: q.value })
      })
      q.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); search() } })
      const inGroup = new Set((got.apps || []).map(a => a.id))
      parts.push(el('div', { class: 'settings-add-row' }, q, el('button', { type: 'button', class: 'ghost', text: t('panel.b.machines.searchButton'), onclick: search })))
      if (Array.isArray(ui.results)) {
        parts.push(...(ui.results.length ? ui.results.map(app => el('div', { class: 'drawer-member' },
          (() => { senderCards.set(`app:${app.id}`, { kind: 'app', ...app }); return avatar(`app:${app.id}`, 24) })(),
          el('span', { class: 'drawer-member-name', text: app.name, title: app.description || '' }),
          inGroup.has(app.id) ? el('span', { class: 'drawer-role-tag', text: t('panel.b.machines.inGroup') })
            : el('button', { type: 'button', class: 'meta-link', text: t('panel.b.machines.addToGroup'), onclick: guard(async () => {
              await api(`groups/${encodeURIComponent(gid)}/apps`, { method: 'POST', body: { appId: app.id } })
              toast(t('panel.b.machines.appAdded', { name: app.name })); state.machineUi = { gid, mode: '' }; await loadGroupMachines(gid)
            }) })))
          : [el('div', { class: 'drawer-note', text: t('panel.b.machines.noApp') })]))
      }
    } else if (ui.mode === 'add-bot') {
      const nameIn = keep(el('input', { class: 'settings-input', placeholder: t('panel.b.machines.botName'), maxlength: '40', 'aria-label': t('panel.b.machines.botNameLabel') }), 'botName')
      const descIn = keep(el('input', { class: 'settings-input', placeholder: t('panel.b.machines.botDesc'), maxlength: '200', 'aria-label': t('panel.b.machines.botDescLabel') }), 'botDesc')
      const sign = keep(el('input', { type: 'checkbox', id: `bot-sign-${gid}` }), 'botSign', 'checked')
      parts.push(el('div', { class: 'machine-form' }, nameIn, descIn,
        el('label', { class: 'machine-check', for: `bot-sign-${gid}` }, sign, el('span', { text: t('panel.b.machines.signing') })),
        el('div', { class: 'settings-add-row' }, el('button', { type: 'button', class: 'primary', text: t('panel.b.machines.create'), onclick: guard(async () => {
          const made = await api(`groups/${encodeURIComponent(gid)}/bots`, { method: 'POST', body: { name: nameIn.value.trim(), description: descIn.value.trim(), signing: sign.checked } })
          toast(t('panel.b.machines.botAdded', { name: made.bot?.name || nameIn.value.trim() }))
          state.machineUi = { gid, mode: `address:${made.bot?.id}`, address: { url: made.url, signSecret: made.signSecret } }
          await loadGroupMachines(gid)
        }) }))))
    }
    for (const app of got.apps || []) {
      senderCards.set(`app:${app.id}`, { kind: 'app', ...app })
      const confirming = ui.mode === `remove-app:${app.id}`
      parts.push(el('div', { class: 'drawer-member', title: [app.name, app.description, app.addedBy?.name ? t('panel.b.machines.addedBy', { name: app.addedBy.name }) : ''].filter(Boolean).join(' · ') },
        avatar(`app:${app.id}`, 24),
        el('span', { class: 'drawer-member-name', text: app.name }),
        el('span', { class: 'drawer-role-tag', text: t('panel.b.app') }),
        el('span', { class: 'clients' }, confirming
          ? el('span', { class: 'drawer-confirm-btns' },
            el('button', { type: 'button', class: 'meta-link danger', text: t('panel.b.confirmRemove'), onclick: guard(async () => {
              await api(`groups/${encodeURIComponent(gid)}/apps/${encodeURIComponent(app.id)}`, { method: 'DELETE' })
              toast(t('panel.b.machines.appRemoved', { name: app.name })); state.machineUi = { gid, mode: '' }; await loadGroupMachines(gid)
            }) }),
            el('button', { type: 'button', class: 'meta-link', text: t('common.action.cancel'), onclick: () => setUi({ mode: '' }) }))
          : el('button', { type: 'button', class: 'meta-link danger', text: t('panel.b.remove'), onclick: () => setUi({ mode: `remove-app:${app.id}` }) }))))
    }
    for (const bot of got.bots || []) {
      senderCards.set(`bot:${bot.id}`, { kind: 'bot', ...bot })
      const confirming = ui.mode === `remove-bot:${bot.id}`, showing = ui.mode === `address:${bot.id}`
      parts.push(el('div', { class: 'drawer-member', title: [bot.name, bot.description, bot.createdBy?.name ? t('panel.b.machines.createdBy', { name: bot.createdBy.name }) : ''].filter(Boolean).join(' · ') },
        avatar(`bot:${bot.id}`, 24),
        el('span', { class: 'drawer-member-name', text: bot.name }),
        el('span', { class: 'drawer-role-tag', text: t('panel.b.bot') }),
        el('span', { class: 'clients' }, confirming
          ? el('span', { class: 'drawer-confirm-btns' },
            el('button', { type: 'button', class: 'meta-link danger', text: t('panel.b.machines.confirmDelete'), onclick: guard(async () => {
              await api(`groups/${encodeURIComponent(gid)}/bots/${encodeURIComponent(bot.id)}`, { method: 'DELETE' })
              toast(t('panel.b.machines.botDeleted', { name: bot.name })); state.machineUi = { gid, mode: '' }; await loadGroupMachines(gid)
            }) }),
            el('button', { type: 'button', class: 'meta-link', text: t('common.action.cancel'), onclick: () => setUi({ mode: '' }) }))
          : el('span', { class: 'drawer-confirm-btns' },
            el('button', { type: 'button', class: 'meta-link', text: showing ? t('panel.b.collapse') : t('panel.b.machines.addressButton'), onclick: guard(async () => {
              if (showing) return setUi({ mode: '' })
              const found = await api(`groups/${encodeURIComponent(gid)}/bots/${encodeURIComponent(bot.id)}/address`)
              setUi({ mode: `address:${bot.id}`, address: found })
            }) }),
            el('button', { type: 'button', class: 'meta-link danger', text: t('common.action.delete'), onclick: () => setUi({ mode: `remove-bot:${bot.id}` }) })))))
      if (showing && ui.address?.url) {
        parts.push(renderBotAddress(ui.address), el('div', { class: 'settings-add-row' },
          el('button', { type: 'button', class: 'act-link danger-link', text: t('panel.b.machines.rotate'), onclick: guard(async () => {
            const found = await api(`groups/${encodeURIComponent(gid)}/bots/${encodeURIComponent(bot.id)}/rotate`, { method: 'POST', body: {} })
            toast(t('panel.b.machines.rotated')); setUi({ mode: `address:${bot.id}`, address: found })
          }) })))
      }
    }
    // The program behind an app names this group by its number; nowhere else in the panel shows it.
    if ((got.apps || []).length) {
      parts.push(el('div', { class: 'machine-gid' },
        el('span', { text: t('panel.b.machines.groupId') }),
        el('span', { class: 'machine-gid-row' }, el('code', { class: 'chat-code', text: gid, title: gid }),
          el('button', { type: 'button', class: 'meta-link', text: t('common.action.copy'), onclick: () => copyAndSay(gid) }))))
    }
    if (got.status === 'error') parts.push(el('div', { class: 'drawer-note', text: got.error || t('panel.b.machines.loadFailed') }))
    else if (!total && !ui.mode) parts.push(el('div', { class: 'drawer-note', text: t('panel.b.machines.none') }))
    return el('div', { class: 'drawer-section' }, ...parts)
  }

  // Whether an app takes replies is asked of the server, once a minute at most while its conversation is open.
