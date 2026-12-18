
  function syncForwardTargets() {
    const veil = $('forward-modal')
    const panel = veil?.querySelector('.forward-modal-panel')
    const fm = state.forwardModal
    if (!panel || !fm) return
    if (fm.selected?.targetType === 'user') {
      const fresh = forwardPeopleIndex().people.find(p => p.id === fm.selected.id)
      if (fresh) fm.selected = fresh
    }
    const selLabel = panel.querySelector('.fwd-selected-label')
    if (selLabel) selLabel.textContent = fm.selected ? t('panel.a.forward.selected', { name: fm.selected.name + (fm.selected.sameName && fm.selected.dept ? ' (' + fm.selected.dept + ')' : '') }) : ''
    panel.querySelectorAll('.fwd-tab').forEach(btn => {
      const isAct = btn.dataset.tab === fm.tab
      btn.classList.toggle('is-active', isAct)
      btn.setAttribute('aria-selected', isAct ? 'true' : 'false')
      btn.disabled = fm.submitting
    })
    const searchEl = panel.querySelector('.fwd-search')
    if (searchEl) {
      searchEl.placeholder = fm.tab === 'user' ? t('panel.a.forward.people') : t('panel.a.forward.groups')
      searchEl.disabled = fm.submitting
    }
    const listEl = panel.querySelector('.fwd-target-list')
    if (!listEl) return
    // 部门一行：先点部门再挑人；「全部同事」和姓名搜索照旧。换部门、搜索都不动已经选好的收件人。
    const deptRow = panel.querySelector('.fwd-dept-row')
    if (deptRow) {
      const { depts } = fm.tab === 'user' ? forwardPeopleIndex() : { depts: [] }
      if (fm.dept && !depts.some(d => d.id === fm.dept)) fm.dept = ''
      deptRow.hidden = !depts.length
      const deptChip = (id, text, title = '') => el('button', {
        type: 'button',
        class: `fwd-dept-chip${fm.dept === id ? ' is-active' : ''}`,
        'aria-pressed': fm.dept === id ? 'true' : 'false',
        disabled: fm.submitting,
        ...(title ? { title } : {}),
        text,
        onclick: () => { if (fm.submitting) return; fm.dept = id; syncForwardTargets() },
      })
      deptRow.replaceChildren(deptChip('', t('panel.a.forward.all')), ...depts.map(d => deptChip(d.id, `${d.name} ${d.count}`, d.path)))
    }
    const candidates = collectForwardCandidates(fm.tab, fm.query)
    const deptName = fm.tab === 'user' && fm.dept ? (forwardPeopleIndex().depts.find(d => d.id === fm.dept)?.name || '') : ''
    const emptyNode = () => {
      if (fm.tab !== 'user') return [el('span', { class: 'quiet', text: fm.query ? t('panel.a.forward.noGroup') : t('panel.a.forward.none') })]
      if (fm.query && deptName) {
        return [
          el('span', { class: 'quiet', text: t('panel.a.forward.noPerson', { dept: deptName }) }),
          el('button', { type: 'button', class: 'meta-link', text: t('panel.a.forward.findAll'), onclick: () => { fm.dept = ''; syncForwardTargets() } }),
        ]
      }
      if (fm.query && fm.searchFailed) {
        return [
          el('span', { class: 'quiet', text: t('panel.a.forward.offline') }),
          el('button', { type: 'button', class: 'meta-link', text: t('panel.a.forward.retry'), onclick: () => searchForwardPeople(fm) }),
        ]
      }
      return [el('span', { class: 'quiet', text: fm.query ? t('panel.a.forward.missing') : t('panel.a.forward.noUser') })]
    }
    listEl.replaceChildren(...(candidates.length
      ? candidates.map(item => el('button', {
          type: 'button',
          class: `fwd-target-chip${fm.selected?.id === item.id && fm.selected?.targetType === item.targetType ? ' is-selected' : ''}`,
          disabled: fm.submitting,
          ...(item.dept ? { title: item.dept } : {}),
          onclick: () => {
            if (fm.submitting) return
            fm.selected = item
            fm.requestId = `fwd-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
            syncForwardTargets()
            syncForwardFoot()
          },
        },
        el('span', { text: item.name }),
        item.sameName && item.dept ? el('span', { class: 'fwd-chip-dept', text: item.dept }) : null))
      : emptyNode()))
  }

  function syncForwardPreview() {
    const veil = $('forward-modal')
    const panel = veil?.querySelector('.forward-modal-panel')
    const fm = state.forwardModal
    const slot = panel?.querySelector('.fwd-preview-slot')
    if (!slot || !fm) return
    const pv = fm.preview
    const atts = pv?.attachments || []
    const issues = atts.filter(a => a.status !== 'ok')
    const hasIssues = issues.length > 0
    const attStatusText = a => {
      if (a.status === 'ok') return a.willShare ? t('panel.a.forward.auto') : t('panel.a.forward.carry')
      if (a.status === 'no_permission') return t('panel.a.forward.restricted')
      return t('panel.a.forward.expired')
    }
    const nodes = []
    if (fm.loading) {
      nodes.push(el('div', { class: 'fwd-preview-box' }, el('span', { class: 'quiet', text: t('panel.a.forward.loading') })))
    } else if (fm.error && !pv) {
      nodes.push(el('div', { class: 'fwd-warn-banner', text: fm.error }))
    } else if (pv) {
      const src = pv.source || {}
      const previewText = src.card
        ? (src.card.title ? `${t('panel.a.forward.card')}${src.card.title}${src.humanBody ? `\n${src.humanBody}` : ''}` : (src.humanBody || t('panel.a.forward.rich')))
        : (src.humanBody || t('panel.a.forward.empty'))
      nodes.push(el('div', { class: 'fwd-preview-box' },
        el('div', { class: 'fwd-preview-meta' },
          el('strong', { text: t('panel.a.forward.author', { name: src.originAuthorName || t('panel.a.forward.person') }) + (src.originSentAt ? " · " + when(src.originSentAt) : "") }),
          el('span', { text: t('panel.a.forward.sender', { name: state.me?.name || t('panel.a.forward.me') }) })),
        el('div', { class: 'fwd-preview-text', text: previewText }),
        src.hasAiContext ? el('details', { class: 'fwd-preview-ai' },
          el('summary', { text: t('panel.a.forward.ai') }),
          el('div', { class: 'fwd-preview-ai-body', text: src.aiContext })) : null,
        atts.length ? el('div', { class: 'fwd-att-list' },
          ...atts.map(a => el('div', { class: `fwd-att-row${a.status !== 'ok' ? ' is-issue' : ''}` },
            el('div', { class: 'fwd-att-main' },
              el('span', { class: 'fwd-att-name', text: `${a.kind === 'kb' ? t('panel.a.forward.kb') : a.kind === 'image' ? t('panel.a.forward.image') : t('panel.a.forward.file')}${a.title || a.fileName || t('panel.a.forward.attachment')}` }),
              a.status !== 'ok' ? el('span', { class: 'fwd-att-reason', text: a.reason || t('panel.a.forward.unavailable') }) : null),
            el('span', { class: `fwd-att-badge ${a.status === 'ok' ? 'ok' : 'issue'}`, text: attStatusText(a) })))) : null))
      if (hasIssues) {
        nodes.push(el('div', {
          class: 'fwd-warn-banner',
          text: t('panel.a.forward.issues', { n: issues.length }),
        }))
      }
      if (fm.error) {
        nodes.push(el('div', { class: 'fwd-warn-banner', text: fm.error }))
      }
    }
    slot.replaceChildren(...nodes)
  }

  function syncForwardFoot() {
    const veil = $('forward-modal')
    const panel = veil?.querySelector('.forward-modal-panel')
    const fm = state.forwardModal
    const foot = panel?.querySelector('.fwd-foot')
    if (!panel || !foot || !fm) return
    const closeBtn = panel.querySelector('.lrm-close')
    if (closeBtn) closeBtn.disabled = fm.submitting
    const noteEl = panel.querySelector('.fwd-note-input')
    if (noteEl) noteEl.disabled = fm.submitting
    const pv = fm.preview
    const atts = pv?.attachments || []
    const issues = atts.filter(a => a.status !== 'ok')
    const hasIssues = issues.length > 0
    foot.replaceChildren(
      el('button', { type: 'button', class: 'ghost', disabled: fm.submitting, text: t('panel.a.forward.cancel'), onclick: () => closeForwardModal({ animate: true }) }),
      hasIssues
        ? el('button', {
            type: 'button',
            class: 'primary',
            disabled: fm.submitting || fm.loading || !pv || !fm.selected,
            text: fm.submitting ? t('panel.a.forward.sending') : t('panel.a.forward.skip'),
            onclick: () => submitForwardModal({ skipUnavailable: true }),
          })
        : el('button', {
            type: 'button',
            class: 'primary',
            disabled: fm.submitting || fm.loading || !pv || !fm.selected,
            text: fm.submitting ? t('panel.a.forward.sending') : t('panel.a.forward.confirm'),
            onclick: () => submitForwardModal({ skipUnavailable: false }),
          }))
  }
