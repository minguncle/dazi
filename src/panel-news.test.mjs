// @vitest-environment node
import { expect, it } from 'vitest'
import { panelReleases } from '../server/panel.mjs'
import { createMemoryNewsSeenStore } from '../server/news-seen.mjs'
import { openPanelFixture } from './panel-open-fixture.mjs'

it('keeps both languages and filters unsupported platforms and levels', () => {
  const text = { en: 'Hello', 'zh-CN': '你好' }
  const valid = { id: 'r1', level: 'feature', items: [{ text, platforms: ['web', 'other'] }] }
  expect(panelReleases({ releases: [valid, { ...valid, level: 'unknown' }] })).toMatchObject([
    { id: 'r1', items: [{ text, platforms: ['web'] }] },
  ])
})

it('never moves the news cursor backwards', async () => {
  const store = createMemoryNewsSeenStore()
  await store.advance('a', 'r1', [])
  await store.advance('a', 'r2', ['r1'])
  expect(await store.advance('a', 'r1', [])).toBe('r2')
})

it('accepts only known releases and shares read state only with the same user', async () => {
  const f = await openPanelFixture({ newsSeen: createMemoryNewsSeenStore(), people: { lee: { id: 'li', name: 'Lee' }, sam: { id: 'sam', name: 'Sam' } } })
  try {
    const { session } = await f.webSignIn('lee')
    const path = 'settings/news-seen'
    expect((await f.call(null, 'GET', path)).status).toBe(401)
    expect((await f.call(session, 'PUT', path, { seen: 'made-up' })).status).toBe(400)
    const seen = (await f.call(session, 'GET', 'news-history')).data.releases[0].id
    expect(await f.call(session, 'PUT', path, { seen })).toMatchObject({ status: 200, data: { seen } })
    expect((await f.call((await f.webSignIn('lee')).session, 'GET', path)).data).toEqual({ seen })
    expect((await f.call((await f.webSignIn('sam')).session, 'GET', path)).data).toEqual({ seen: null })
  } finally { await f.close() }
})
