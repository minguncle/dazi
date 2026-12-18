
  function mountForwardModalShell() {
    const veil = $('forward-modal')
    const panel = veil?.querySelector('.forward-modal-panel')
    const fm = state.forwardModal
    if (!veil || !panel || !fm) return
    const noteCountEl = el('span', { class: 'fwd-note-count', text: `${[...fm.note].length}/1000` })
    const head = el('div', { class: 'fwd-head' },
      el('h3', { id: 'forward-modal-title', class: 'fwd-title', text: t('panel.a.forward.title') }),
      el('button', { type: 'button', class: 'lrm-close', 'aria-label': t('panel.a.forward.close'), onclick: () => closeForwardModal({ animate: true }) }, icon('x', 14)))
    const searchInput = el('input', {
      type: 'search',
      class: 'fwd-search',
      placeholder: t('panel.a.forward.people'),
      value: fm.query,
      oninput: e => {
        fm.query = e.target.value
        syncForwardTargets()
        searchForwardPeople(fm)
      },
    })
    const body = el('div', { class: 'fwd-body' },
      el('div', {},
        el('div', { class: 'fwd-sec-label' },
          el('span', { text: t('panel.a.forward.to') }),
          el('span', { class: 'fwd-selected-label', text: '' })),
        el('div', { class: 'fwd-target-bar' },
          el('div', { class: 'fwd-tabs', role: 'tablist' },
            el('button', {
              type: 'button',
              role: 'tab',
              'data-tab': 'user',
              class: 'fwd-tab is-active',
              text: t('panel.a.forward.person'),
              onclick: () => { if (fm.submitting) return; fm.tab = 'user'; syncForwardTargets() },
            }),
            el('button', {
              type: 'button',
              role: 'tab',
              'data-tab': 'group',
              class: 'fwd-tab',
              text: t('panel.a.forward.group'),
              onclick: () => { if (fm.submitting) return; fm.tab = 'group'; syncForwardTargets() },
            })),
          searchInput),
        el('div', { class: 'fwd-dept-row', role: 'group', 'aria-label': t('panel.a.forward.filter'), hidden: true }),
        el('div', { class: 'fwd-target-list' })),
      el('div', {},
        el('div', { class: 'fwd-sec-label' },
          el('span', { text: t('panel.a.forward.note') }),
          noteCountEl),
        el('textarea', {
          class: 'fwd-note-input',
          maxlength: '1000',
          placeholder: t('panel.a.forward.placeholder'),
          oninput: e => {
            fm.note = e.target.value
            noteCountEl.textContent = `${[...fm.note].length}/1000`
          },
        }, fm.note)),
      el('div', { class: 'fwd-preview-slot' }))
    const foot = el('div', { class: 'fwd-foot' })
    panel.replaceChildren(head, body, foot)
    panel.onkeydown = e => {
      if (e.key !== 'Tab') return
      const focusable = [...panel.querySelectorAll('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])')]
        .filter(node => node.offsetParent !== null)
      if (!focusable.length) return
      const first = focusable[0], last = focusable[focusable.length - 1]
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
    }
    syncForwardTargets()
    syncForwardPreview()
    syncForwardFoot()
    requestAnimationFrame(() => {
      if (state.forwardModal?.reqSeq === fm.reqSeq) {
        try { searchInput.focus({ preventScroll: true }) } catch { /* ignore */ }
      }
    })
  }
