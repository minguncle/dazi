// @vitest-environment node
// What the panel's server answers in the viewer's language (docs/i18n.md): the name of their personal space, the
// names of the faces, and the language their visit came to, kept for what is later sent to them with no request.
import { expect, it } from 'vitest'
import { openPanelFixture, PANEL } from './panel-open-fixture.mjs'

const PEOPLE = { li: { id: 'u-li', name: '李四' } }

it('names the personal space and the faces the way the viewer reads, and keeps the language of the visit', async t => {
  const f = await openPanelFixture({ people: PEOPLE })
  t.onTestFinished(f.close)
  // Signed in from a browser that reads Chinese: the space is made with its Chinese name.
  const { session } = await f.webSignIn('li')
  const get = async (path, lang) => (await fetch(`${f.origin}${PANEL}/api/${path}`, { headers: { Authorization: `Bearer ${session}`, 'X-Potluck-Lang': lang } })).json()
  const space = me => me.projects.find(project => project.personal)
  expect(space(await get('me', 'zh-CN')).name).toBe('李四的个人空间')
  const english = space(await get('me', 'en'))
  expect(english.name).toBe("李四's personal space")
  // Kept as it was made: only the words shown follow the reader.
  expect((await f.kb.snapshot()).projects.find(project => project.id === english.id).name).toBe('李四的个人空间')
  // The faces keep their stored values; their names follow the request.
  const [zh, en] = [await get('messages', 'zh-CN'), await get('messages', 'en')]
  expect(en.emojiGroups.flatMap(group => group.emojis)).toEqual(zh.emojiGroups.flatMap(group => group.emojis))
  expect(zh.emojiGroups[0].labels[zh.emojiGroups[0].emojis.indexOf('收到')]).toBe('收到')
  expect(en.emojiGroups[0].labels[en.emojiGroups[0].emojis.indexOf('收到')]).toBe('Got it')
  // Every language's names come along as well, whatever the request's, so a page that switches language names the
  // faces in the new one without asking again; the old faces too.
  for (const answer of [zh, en]) {
    const [group] = answer.emojiGroups, at = face => group.emojis.indexOf(face)
    expect(group.nameIn).toEqual({ 'zh-CN': '回应', en: 'Reactions' })
    expect([at('收到'), at('✅'), at('🙏')].map(i => [group.labelsIn['zh-CN'][i], group.labelsIn.en[i]])).toEqual([['收到', 'Got it'], ['搞定', 'Done'], ['谢谢', 'Thanks']])
    expect(answer.emojiOld.labelsIn.en[answer.emojiOld.emojis.indexOf('🎉')]).toBe('Congrats')
  }
  // The language the panel showed this person (who follows the browser) is kept for notices sent with no request.
  await expect.poll(async () => (await f.identity.getUser('u-li')).seenLocale).toBe('en')
  expect((await f.identity.getUser('u-li')).locale).toBeUndefined()
})
