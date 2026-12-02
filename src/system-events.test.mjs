// @vitest-environment node
// What the server says and keeps for later is stored as an event and put into words for whoever reads it
// (docs/i18n.md, "System events and stored text"); work no request asks for speaks the person's language.
import { describe, expect, it } from 'vitest'
import { isEvent, list, noteVisitLocale, personLanguage, readBody, readerLocale, renderEvent, say, systemEvent, withRequestLocale, words } from '../server/system-events.mjs'
import { localeForUser } from '../server/i18n/index.mjs'
import { createMemoryIdentityStore } from '../server/identity-store.mjs'

const request = headers => ({ headers: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value])) })
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

describe('a stored event', () => {
  it('is put into words in each reader\'s language, from the type that names its words', () => {
    const dissolved = systemEvent('groups.event.dissolved', { name: '王小明' })
    expect(isEvent(dissolved)).toBe(true)
    expect(renderEvent('zh-CN', dissolved)).toBe('王小明 解散了这个群')
    expect(renderEvent('en', dissolved)).toBe('王小明 dissolved this group.')
    // Any spelling of a language; anything else is English.
    expect(renderEvent('zh-TW', dissolved)).toBe('王小明 解散了这个群')
    expect(renderEvent('fr', dissolved)).toBe('王小明 dissolved this group.')
  })

  it('takes params that are words of their own, or lists joined the reader\'s way', () => {
    expect(say('zh-CN', 'groups.event.dissolved', { name: list(['甲', '乙', '丙']) })).toBe('甲、乙和丙 解散了这个群')
    expect(say('en', 'groups.event.dissolved', { name: list(['Dana', 'Lee', 'Sam']) })).toBe('Dana, Lee, and Sam dissolved this group.')
    expect(say('en', 'groups.event.dissolved', { name: list(['Dana', 'Lee'], 'or') })).toBe('Dana or Lee dissolved this group.')
    // Words inside words follow the same language.
    expect(say('zh-CN', 'groups.event.dissolved', { name: words('common.brand.name') })).toBe('搭伙 解散了这个群')
    expect(say('en', 'groups.event.dissolved', { name: words('common.brand.name') })).toBe('Potluck dissolved this group.')
  })

  it('leaves a record from before, with only its body, as it was; an unknown type is no event', () => {
    expect(readBody('en', undefined, '张三 解散了这个群')).toBe('张三 解散了这个群')
    expect(readBody('en', { type: 'groups.event.nothingLikeThis', params: {} }, '原文')).toBe('原文')
    expect(isEvent({ type: 'groups.event.nothingLikeThis' })).toBe(false)
    expect(renderEvent('en', null)).toBeNull()
    expect(readBody('zh-CN', systemEvent('groups.event.dissolved', { name: '甲' }), 'A dissolved this group.')).toBe('甲 解散了这个群')
  })
})

describe('the language of work no request asks for', () => {
  it('is the person\'s choice, else the language their last visit came to, else English', () => {
    expect(localeForUser({ locale: 'zh-CN', seenLocale: 'en' })).toBe('zh-CN')
    expect(localeForUser({ seenLocale: 'zh-CN' })).toBe('zh-CN')
    expect(localeForUser({ seenLocale: 'fr' })).toBe('en')
    expect(localeForUser({})).toBe('en')
    expect(localeForUser(null)).toBe('en')
  })

  it('keeps what a visit came to, only when it said something and only when it changed', async () => {
    const identity = createMemoryIdentityStore()
    const user = await identity.upsertUser({ id: 'u1', name: 'Dana Lee' })
    const writes = []
    const counting = { noteSeenLocale: async (id, locale) => { writes.push(locale); return identity.noteSeenLocale(id, locale) } }
    // A request that says nothing about language changes nothing.
    noteVisitLocale(counting, user, request({ 'Accept-Language': '*' })); await settle()
    expect(writes).toEqual([]); expect((await identity.getUser('u1')).seenLocale).toBeUndefined()
    // The browser's language, then what the page says it shows, which comes first.
    noteVisitLocale(counting, user, request({ 'Accept-Language': 'zh-CN,zh;q=0.9' })); await settle()
    expect((await identity.getUser('u1')).seenLocale).toBe('zh-CN')
    noteVisitLocale(counting, await identity.getUser('u1'), request({ 'X-Potluck-Lang': 'en', 'Accept-Language': 'zh-CN' })); await settle()
    expect((await identity.getUser('u1')).seenLocale).toBe('en')
    // The same again is not written again.
    noteVisitLocale(counting, await identity.getUser('u1'), request({ 'X-Potluck-Lang': 'en' })); await settle()
    expect(writes).toEqual(['zh-CN', 'en'])
    expect(localeForUser(await identity.getUser('u1'))).toBe('en')
    // A store that cannot keep it, or no person, is left alone.
    expect(() => noteVisitLocale({}, user, request({ 'Accept-Language': 'en' }))).not.toThrow()
    expect(() => noteVisitLocale(counting, null, request({ 'Accept-Language': 'en' }))).not.toThrow()
    expect(await identity.noteSeenLocale('u1', 'fr')).toBe(false)
    expect(await identity.noteSeenLocale('nobody', 'en')).toBe(false)
  })
})

describe('a principal\'s language', () => {
  it('carries the person\'s choice and the language of their last visit, the fields a person has', () => {
    expect(personLanguage({ locale: 'zh-CN', seenLocale: 'en' })).toEqual({ locale: 'zh-CN', seenLocale: 'en' })
    expect(personLanguage({ seenLocale: 'zh-CN' })).toEqual({ seenLocale: 'zh-CN' })
    expect(personLanguage({})).toEqual({})
    // Given the language this request came to, that is what it is spoken to in.
    expect(personLanguage({ locale: 'zh-CN' }, 'en')).toEqual({ locale: 'en' })
    expect(readerLocale({ kind: 'user', id: 'u1', ...personLanguage({ seenLocale: 'zh-CN' }) })).toBe('zh-CN')
  })

  it('is refined by a route from its request: the caller\'s own language first, then the person\'s choice, then the browser\'s', () => {
    const me = { kind: 'user', id: 'u1', name: 'Dana', role: 'member' }
    expect(withRequestLocale({ ...me, locale: 'zh-CN' }, request({ 'X-Potluck-Lang': 'en' }))).toMatchObject({ id: 'u1', locale: 'en' })
    expect(withRequestLocale({ ...me, locale: 'zh-CN' }, request({ 'Accept-Language': 'en' }))).toMatchObject({ locale: 'zh-CN' })
    expect(withRequestLocale(me, request({ 'Accept-Language': 'zh-CN' }))).toMatchObject({ locale: 'zh-CN' })
    expect(withRequestLocale(me, request({}))).toMatchObject({ locale: 'en' })
    expect(withRequestLocale(null, request({}))).toBeNull()
    // The principal handed in is not changed.
    const given = { ...me }
    withRequestLocale(given, request({ 'X-Potluck-Lang': 'zh-CN' }))
    expect(given).toEqual(me)
  })
})
