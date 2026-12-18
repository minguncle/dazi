import { describe, expect, it, vi } from 'vitest'
import { BRIEF_REQUEST, createProjectBrief } from '../server/project-brief.mjs'

const text = '北山酒店社交平台私信接待。负责人李雷。进线和留资当天去甲工具查，不看这里。客户要求：不承诺退款（张三，2026-11-02）。'
function setup() {
  let stored = null
  const context = {
    import: vi.fn(async (scope, input) => { stored = { content: input.content, tags: [...input.tags, `来源人=${input.author}`] }; return { uri: 'viking://brief' } }),
    noteContent: vi.fn(async () => ({ content: stored.content })),
  }
  const imports = { results: async () => stored ? [{ requestId: BRIEF_REQUEST, uri: 'viking://brief', tags: stored.tags }] : [] }
  let at = new Date('2026-12-14T04:00:00Z')
  return { context, brief: createProjectBrief({ context, imports, now: () => at }), later: days => { at = new Date(at.getTime() + days * 86_400_000) } }
}
const as = (role, name = '李雷') => ({ project: { id: 'p' }, principal: { kind: 'user', id: name, name, role } })

describe('项目说明：一个项目一份', () => {
  it('还没有时，项目里谁先写都行；有了以后只有负责人能改，别人被告知找谁', async () => {
    const { brief, context } = setup()
    expect(await brief.read(as('member'))).toEqual({ exists: false, mayWrite: true })
    await brief.write(as('member', '韩梅梅'), { content: text, confirmed: true })
    const now = await brief.read(as('member', '韩梅梅'))
    expect(now).toMatchObject({ exists: true, by: '韩梅梅', updated: '2026-12-14', mayWrite: false })
    await expect(brief.write(as('member', '韩梅梅'), { content: text + '改', confirmed: true, basedOn: now.version })).rejects.toMatchObject({ code: 'BRIEF_OWNER_ONLY' })
    await brief.write(as('owner'), { content: text + '改', confirmed: true, basedOn: now.version })
    expect(context.import.mock.calls.map(call => call[1].requestId)).toEqual([BRIEF_REQUEST, BRIEF_REQUEST])
  })
  it('两个负责人同时改：后存的那位拿到最新一份去合，不会悄悄盖掉', async () => {
    const { brief } = setup()
    await brief.write(as('owner'), { content: text, confirmed: true })
    const { version } = await brief.read(as('owner'))
    await brief.write(as('owner', '甲'), { content: text + '甲改的', confirmed: true, basedOn: version })
    await expect(brief.write(as('owner', '乙'), { content: text + '乙改的', confirmed: true, basedOn: version })).rejects.toMatchObject({ code: 'BRIEF_CHANGED', details: { content: text + '甲改的' } })
  })
  it('AI 没给本人看过、太长、只读成员，都存不进去', async () => {
    const { brief, context } = setup()
    await expect(brief.write(as('owner'), { content: text })).rejects.toMatchObject({ code: 'BRIEF_UNCONFIRMED' })
    await expect(brief.write(as('owner'), { content: '字'.repeat(4001), confirmed: true })).rejects.toThrow('4000')
    await expect(brief.write(as('viewer'), { content: text, confirmed: true })).rejects.toThrow('Read-only')
    expect(context.import).not.toHaveBeenCalled()
  })
  it('放久了会自己说过时，让看的人以新说法和业务系统为准', async () => {
    const { brief, later } = setup()
    await brief.write(as('owner'), { content: text, confirmed: true })
    expect((await brief.read(as('member'))).stale).toBeUndefined()
    later(45)
    expect((await brief.read(as('member'))).stale).toContain('45 天没更新')
  })
  it('两位负责人同一刻存：只有一位成功，另一位被要求先看最新', async () => {
    const { brief } = setup()
    await brief.write(as('owner'), { content: text, confirmed: true })
    const { version } = await brief.read(as('owner'))
    const both = await Promise.allSettled(['甲', '乙'].map(name => brief.write(as('owner', name), { content: text + name, confirmed: true, basedOn: version })))
    expect(both.map(one => one.status)).toEqual(['fulfilled', 'rejected'])
    expect(both[1].reason.code).toBe('BRIEF_CHANGED')
  })
})
