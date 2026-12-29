  function groupTurnsShortcut(group, board) {
    if (!board || group.archived || group.canPost === false) return null
    const { mine = [], waiting = [] } = board
    if (!mine.length && !waiting.length) return null
    const mineTitle = t('panel.b.turns.mine', { count: mine.length })
    const waitingTitle = t('panel.b.turns.waiting', { count: waiting.length })
    const label = mine.length ? mineTitle : waitingTitle
    return el('button', { type: 'button', class: 'head-action', text: label, 'aria-haspopup': 'dialog', onclick: () => {
      const dialog = el('dialog', { class: 'group-announcement', 'aria-label': label })
      const list = el('div', { class: 'announcement-main' })
      for (const [title, turns] of [[mineTitle, mine], [waitingTitle, waiting]]) {
        if (!turns.length) continue
        list.append(el('h3', { text: title }))
        for (const row of turns) {
          const body = plainSnippet(row.body, 100) || t('panel.b.turns.files', { count: row.files })
          list.append(el('button', {
            type: 'button', class: 'drawer-item announcement-entry',
            onclick: () => {
              dialog.close()
              jumpToGroupMessage(group.id, row.messageId, { seq: row.seq })
            },
          }, el('strong', { text: row.from }), el('span', { text: body }), el('span', { 'aria-hidden': 'true', text: '›' })))
        }
      }
      dialog.append(list, el('div', { class: 'announcement-actions' },
        el('button', { type: 'button', class: 'meta-link', text: t('common.action.close'), onclick: () => dialog.close() })))
      dialog.addEventListener('close', () => dialog.remove(), { once: true })
      document.body.append(dialog)
      dialog.showModal()
    } })
  }
