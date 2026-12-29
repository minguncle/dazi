  function participationUi(m) {
    if (!m.presence || m.lane === 'side' || m.recalled || m.toSelf) return null
    const clock = at => {
      const d = new Date(at)
      return [d.getHours(), d.getMinutes()].map(n => String(n).padStart(2, '0')).join(':')
    }
    const { kind, at } = m.presence
    const duty = Boolean(m.marks?.duty)
    const alone = kind === 'alone'
    if (m.endorsed) return {
      tone: 'approved', text: t('panel.b.presence.confirmed', { time: clock(m.endorsed.at) }),
      tip: t('panel.b.presence.confirmHint'),
      hover: m.mine ? t('panel.b.presence.undo') : '', buttons: [],
    }
    const badge = m.reviewAsk
      ? ['asked', t('panel.b.presence.asked'), t('panel.b.presence.askedHint')]
      : kind === 'answered'
        ? ['present', t('panel.b.presence.answered'), t('panel.b.presence.answeredHint')]
        : alone
          ? ['alone', duty ? t('panel.b.presence.duty') : t('panel.b.presence.alone'),
            duty ? t('panel.b.presence.dutyHint') : t('panel.b.presence.aloneHint')]
          : ['present', t('panel.b.presence.present'), t('panel.b.presence.time', { time: clock(at) })]
    return {
      tone: badge[0], text: badge[1], tip: badge[2],
      hover: m.mine ? '' : !m.reviewAsk ? t('panel.b.presence.request') : '',
      buttons: m.mine && (alone || m.reviewAsk) ? [t('panel.b.presence.approve')] : [],
    }
  }

  function participationTag(m) {
    const ui = participationUi(m)
    return ui && !m.marks?.duty ? el('span', { class: 'presence-tag ' + ui.tone, title: ui.tip, text: ui.text }) : dutyReplyTag(m)
  }

  async function saveParticipation(m, on) {
    const group = m.groupId ? 'groups/' + encodeURIComponent(m.groupId) + '/' : ''
    const path = group + 'messages/' + encodeURIComponent(m.id) + (on == null ? '/review-ask' : '/endorse')
    const res = await api(path, { method: 'POST', body: on == null ? {} : { on } })
    if (m.groupId) recordGroupMutation(m.groupId, res.message)
    else updateDmMessageInState({ endorsed: null, ...res })
  }

  function participationActions(m) {
    const ui = participationUi(m)
    const text = ui?.hover || ui?.buttons[0]
    if (!text) return null
    const key = 'presence:' + m.id
    return el('div', { class: 'presence-actions' }, el('button', {
      type: 'button', text, title: ui.tip,
      onclick: guard(async () => {
        if (state.submittingKeys.has(key)) return
        state.submittingKeys.add(key)
        try {
          await saveParticipation(m, m.mine ? !m.endorsed : null)
          renderDetail()
        } finally { state.submittingKeys.delete(key) }
      }),
    }))
  }
