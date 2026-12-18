import { describe, expect, it, vi } from 'vitest'
import { createResourceChat } from '../server/resource-chat.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

// The words these tests check are the Chinese ones (docs/i18n.md).
const zh = { locale: 'zh-CN' }
const refusedInChinese = promise => promise.then(() => { throw new Error('expected a refusal') }, error => errorMessage(error, 'zh-CN'))

const a = 'viking://resources/会议纪要'
const b = 'viking://resources/示例服务 AI 客服'
function fixture(hits = [{ uri: `${a}/文档/正文.md`, abstract: '资料' }]) {
  const call = vi.fn(async (_, action) => action === 'ls' ? [
    { uri: a, isDir: true }, { uri: b, isDir: true },
    { uri: `${a}/文档`, isDir: true }, { uri: 'viking://resources/文件.md', isDir: false },
  ] : { resources: hits })
  const answer = vi.fn(async (_, __, result) => ({ answer: '回答', sources: result.resources.map(r => r.uri) }))
  return { ...createResourceChat({ call, answer }), call, answer }
}
const messages = [{ role: 'user', content: '有哪些资料？' }]
describe('按资源库测试对话', () => {
  it('只列出真实的顶层资源库', async () => {
    const f = fixture()
    expect((await f.libraries({})).map(x => x.uri)).toEqual(expect.arrayContaining([a, b]))
    expect(await f.libraries({})).toHaveLength(2)
    expect(f.call).toHaveBeenCalledWith({}, 'ls', { uri: 'viking://resources', recursive: false })
  })
  it('将指定资源库传给检索，并剔除其他库及同名前缀结果', async () => {
    const f = fixture([{ uri: `${a}/正文.md` }, { uri: `${a}-旧/正文.md` }, { uri: `${b}/正文.md` }, { uri: `${a}/../秘密.md` }])
    const result = await f.chat({}, { messages, targetUri: a })
    expect(f.call).toHaveBeenCalledWith({}, 'search', { query: '有哪些资料？', targetUri: a })
    expect(result.sources).toEqual([`${a}/正文.md`])
    expect(f.answer.mock.calls[0][2].resources).toHaveLength(1)
  })
  it('默认保留全部资源检索', async () => {
    const f = fixture()
    await f.chat({}, { messages })
    expect(f.call).toHaveBeenCalledWith({}, 'search', { query: '有哪些资料？', targetUri: 'viking://resources' })
  })
  it.each(['viking://user', 'viking://resources-other/a', `${a}/%2e%2e`, null, ''])('拒绝非法范围 %s', async targetUri => {
    const f = fixture()
    expect(await refusedInChinese(f.chat({}, { messages, targetUri }, zh))).toContain('请选择有效的资源库')
    await expect(f.chat({}, { messages, targetUri })).rejects.toMatchObject({ statusCode: 400, code: 'REQUEST_INVALID' })
    expect(f.answer).not.toHaveBeenCalled()
  })
  it('已删除的资源库不能回退到全库检索', async () => {
    const f = fixture()
    expect(await refusedInChinese(f.chat({}, { messages, targetUri: 'viking://resources/已删除' }, zh))).toContain('已不存在')
    await expect(f.chat({}, { messages, targetUri: 'viking://resources/已删除' })).rejects.toMatchObject({ code: 'VIKING_LIBRARY_GONE' })
    expect(f.call).not.toHaveBeenCalledWith(expect.anything(), 'search', expect.anything())
  })
  it('没有库内命中时不调用模型或使用其他库资料', async () => {
    const f = fixture([{ uri: `${b}/正文.md` }])
    expect((await f.chat({}, { messages, targetUri: a }, zh)).answer).toContain('没有检索到')
    expect(f.answer).not.toHaveBeenCalled()
  })
  it('answers in the language of whoever asks, and tells the model which', async () => {
    const f = fixture([{ uri: `${b}/正文.md` }])
    expect((await f.chat({}, { messages, targetUri: a }, { locale: 'en' })).answer).toBe("Nothing relevant was found in the chosen resources, so there's no answer from the knowledge base for now. Try asking another way, or check that the library has finished syncing.")
    const g = fixture()
    await g.chat({}, { messages, targetUri: a }, { locale: 'en' })
    expect(g.answer.mock.calls[0][3]).toEqual({ locale: 'en' })
  })
  it('不列出、不检索已撤回的内容', async () => {
    const gone = 'viking://resources/.已撤回'
    const f = fixture([{ uri: `${gone}/p/say-1_原话/正文.md` }, { uri: `${a}/正文.md` }])
    f.call.mockImplementation(async (_, action) => action === 'ls' ? [{ uri: a, isDir: true }, { uri: gone, isDir: true }] : { resources: [{ uri: `${gone}/p/say-1_原话/正文.md` }, { uri: `${a}/正文.md` }] })
    expect((await f.libraries({})).map(x => x.uri)).toEqual([a])
    expect((await f.chat({}, { messages })).sources).toEqual([`${a}/正文.md`])
  })
})
