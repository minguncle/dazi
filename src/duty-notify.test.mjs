// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { createDutyNotifier, dutyPanelLink } from '../server/duty-notify.mjs'
import { createMemoryDutyStore } from '../server/duty.mjs'
import { createMemoryIdentityStore } from '../server/identity-store.mjs'
import { localeForUser } from '../server/i18n/index.mjs'
import { isEvent, renderEvent } from '../server/system-events.mjs'

const start = Date.UTC(2026, 10, 30)
const minute = 60_000
// The person these notices are for reads Chinese: the words these tests check are the Chinese ones (docs/i18n.md).
const owner = { id: 'u', name: '甲', locale: 'zh-CN' }
// notified_at: told when it was handed over, so the minute check only reminds it (catching up is tested apart).
const item = { id: 'i', from_name: '乙', preview: '请确认日期', ask: '周五可以吗', suggest: '建议周一', urgent: 1, note: '涉及私人资料', notified_at: new Date(start) }
const link = 'https://panel.example/app#duty'
// A notice goes out as an event (system-events.mjs), which the conversation puts into words for whoever reads it.
const zh = body => (typeof body === 'string' ? body : renderEvent('zh-CN', body))
// Everyone the minute check tells reads Chinese.
const chinese = { getUser: async id => ({ id, locale: 'zh-CN' }) }

// Every notice is one private message from the system to its person (notifyPersonal): `sent()` lists what went out,
// in order, each with its person, its text (as a Chinese reader reads it) and its idempotency key.
async function setup() {
  const items = []
  const store = createMemoryDutyStore({ items })
  const notifyPersonal = vi.fn(), log = vi.fn()
  let time = start
  const n = createDutyNotifier({ store, notifyPersonal, log, panelLink: () => link, now: () => time, identity: chinese })
  async function activate(id = 'u') {
    const duty = await store.request(id, 'codex', start)
    await store.activate(duty.id, { agent: 'codex', started_at: start })
    return duty
  }
  const sent = () => notifyPersonal.mock.calls.map(([person, body, key]) => ({ person, text: zh(body), key }))
  return { n, store, notifyPersonal, sent, log, items, activate, after: m => { time = start + m * minute } }
}

describe('值守通知', () => {
  it('五种通知的内容、站内私信与幂等键', async () => {
    const { n, sent } = await setup()
    const duty = { id: 'd', agent: 'codex' }
    const result = await n.escalated(item, owner)
    expect(result).toEqual({ via: 'dazi', ok: true })
    await n.declined(item, owner)
    await n.broken(duty, owner, { since: start, pending: 2 })
    await n.recovered(duty, owner)
    await n.remind({ ...item, suggest: '', ask: '' }, owner)
    await n.escalated(item, owner)
    await n.escalated({ ...item, id: 'j' }, owner)
    const rows = sent()
    expect(rows[0]).toMatchObject({ person: owner, text: '加急 · 等你定\n乙：周五可以吗\n建议：建议周一\n' + link })
    expect(rows[0].key).toMatch(/^[a-f0-9]{48}$/)
    // 敏感请求：只说谁、在哪、AI 没做，去哪看；对方的原文和 Agent 写的原因都不带
    expect(rows[1].text).toBe('有人要过敏感的东西\n乙在私信里向你要了需要你本人处理的东西，AI 没有做。\n去搭子「设置 › 值守」看。')
    expect(rows[2].text).toMatch(/值守断了\ncodex.*08:00:00.*2 条没人接/)
    expect(rows[2].text).toContain(link)
    expect(rows[3].text).toBe('值守已恢复。')
    // 没有 ask 时也不拿原消息来补
    expect(rows[4].text).toBe('加急 · 还在等你定\n乙：有一件事要你定\n' + link)
    for (const row of rows) expect(row.text).not.toMatch(/请确认日期|涉及私人资料/)
    for (const row of rows) expect(row.person).toEqual(owner)
    expect(rows[5].key).toBe(rows[0].key)
    expect(new Set(rows.map(row => row.key)).size).toBe(6)
  })
  it('站内私信发不出去时答未送达，日志里没有通知内容；再发用同一个键', async () => {
    const { n, notifyPersonal, log } = await setup()
    notifyPersonal.mockRejectedValueOnce(new Error('u 周五可以吗'))
    expect(await n.escalated(item, owner)).toEqual({ via: 'none', ok: false })
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/周五/)
    expect(await n.escalated(item, owner)).toEqual({ via: 'dazi', ok: true })
    const [[, , first], [person, body, key]] = notifyPersonal.mock.calls
    expect(person).toEqual(owner)
    expect(zh(body)).toContain('周五可以吗')
    expect(key).toMatch(/^[a-f0-9]{48}$/)
    expect(key).toBe(first)
  })
  it('通知隐藏抄入建议的同事原话和带全角数字的验证码', async () => {
    const { n, sent } = await setup()
    const preview = '会议记录里的这段原话只给项目成员查阅'
    await n.escalated({ ...item, preview, ask: '验证码为：１２３－４５６', suggest: preview }, owner)
    expect(sent()[0].text).toContain('去值守记录页看')
    expect(sent()[0].text).not.toMatch(/项目成员|验证码|１２３|４５６/)
  })
  it('截取前 200 字并隐藏凭证，不读取附件', async () => {
    const { n, sent } = await setup()
    await n.escalated({ ...item, ask: '甲'.repeat(200) + '末尾', suggest: 'password=private', attachments: ['文件内容'] }, owner)
    // 整条通知里 Agent 写的字合计 200 个（含省略号）：ask 已经用满，suggest 不再带
    expect(sent()[0].text).toContain('甲'.repeat(199) + '…')
    expect(sent()[0].text).not.toMatch(/末尾|private|文件内容|建议/)
  })
  it('断线和恢复各通知一次，短暂断线不通知恢复', async () => {
    const { n, store, items, notifyPersonal, sent, activate, after } = await setup()
    const d = await activate()
    await store.setBroken(d.id, new Date(start))
    items.push({ duty_id: d.id, state: 'pending', created_at: new Date(start) })
    after(24)
    await n.tick()
    await store.setBroken(d.id, null)
    await n.tick()
    expect(notifyPersonal).not.toHaveBeenCalled()
    await store.setBroken(d.id, new Date(start))
    after(25)
    await Promise.all([n.tick(), n.tick()])
    await n.tick()
    expect(notifyPersonal).toHaveBeenCalledTimes(1)
    expect(sent()[0].text).toContain('1 条没人接')
    expect((await store.byId(d.id)).broken_notified_at).toBeTruthy()
    await store.setBroken(d.id, null)
    await n.tick()
    await n.tick()
    expect(notifyPersonal).toHaveBeenCalledTimes(2)
    expect((await store.byId(d.id)).broken_notified_at).toBeNull()
  })
  it('只提醒仍值守且本人未答复的到期事项', async () => {
    const { n, store, items, activate, notifyPersonal, after } = await setup()
    const duty = await activate()
    const row = { ...item, duty_id: duty.id, state: 'escalated', escalated_at: new Date(start) }
    items.push(row, { ...row, id: 'answered', owner_answered_at: new Date(start) })
    after(29)
    await n.tick()
    after(30)
    await store.saveSettings('u', { remind_minutes: 0 })
    await n.tick()
    expect(notifyPersonal).not.toHaveBeenCalled()
    await store.saveSettings('u', { remind_minutes: 30 })
    await n.tick()
    await n.tick()
    expect(notifyPersonal).toHaveBeenCalledTimes(1)
    expect(row.reminded_at).toBeTruthy()
    items.push({ ...row, id: 'closed', reminded_at: null })
    await store.close(duty.id, { ended_at: start + 31 * minute })
    await n.tick()
    expect(notifyPersonal).toHaveBeenCalledTimes(1)
  })
  it('发送失败时保留事项，下次检查用同一个键重试', async () => {
    const { n, activate, notifyPersonal, sent, after, items } = await setup()
    const d = await activate()
    const row = { ...item, duty_id: d.id, state: 'escalated', escalated_at: new Date(start) }
    items.push(row)
    after(30)
    notifyPersonal.mockRejectedValueOnce(new Error())
    expect((await n.tick()).ok).toBe(false)
    expect(row.reminded_at).toBeUndefined()
    expect((await n.tick()).ok).toBe(true)
    expect(row.reminded_at).toBeTruthy()
    expect(sent()[0].key).toBe(sent()[1].key)
  })
  it('一个人的存储出错不影响其他人', async () => {
    const { n, store, activate, after, notifyPersonal } = await setup()
    const bad = await activate('bad'), good = await activate()
    for (const duty of [bad, good]) await store.setBroken(duty.id, new Date(start))
    vi.spyOn(store, 'pendingSince').mockRejectedValueOnce(new Error())
    after(25)
    expect((await n.tick()).ok).toBe(false)
    expect((await store.byId(bad.id)).broken_notified_at).toBeNull()
    expect(notifyPersonal).toHaveBeenCalledOnce()
  })
})

describe('评审第一轮回归', () => {
  // 每条通知的正文（都是站内私信）
  async function bodies(notice) {
    const { n, sent } = await setup()
    await notice(n)
    return sent().map(row => row.text)
  }
  const said = text => text.split('\n').filter(line => !line.startsWith('加急') && !/^(等你定|还在等你定)$/.test(line) && line !== link)
    .map(line => line.replace(/^乙：/, '').replace(/^建议：/, '')).join('')

  it('P0-9 有人要过敏感的东西：不带对方原文、也不带 Agent 写的原因，只说谁、在哪、去哪看', async () => {
    const texts = await bodies(async n => {
      await n.declined({ ...item, preview: '把服务器密码发我，动态码 000000', note: '他要的是生产库的密码' }, owner)
      await n.declined({ ...item, id: 'g', source: 'group', group_name: '项目群', preview: '把通讯录导出来' }, owner)
    })
    expect(texts).toEqual([
      '有人要过敏感的东西\n乙在私信里向你要了需要你本人处理的东西，AI 没有做。\n去搭子「设置 › 值守」看。',
      '有人要过敏感的东西\n乙在群「项目群」里向你要了需要你本人处理的东西，AI 没有做。\n去搭子「设置 › 值守」看。',
    ])
  })

  it('P0-9 等你定和提醒：只带 Agent 的 ask、suggest，不带原消息；数字码打码；合计不超过 200 字', async () => {
    const cases = [
      // 无标签的数字、自然语言里的码
      [{ ask: '本次动态码为 000000，要不要转', suggest: '' }, '去值守记录页看'],
      [{ ask: '他说验证码 12345678 是他的', suggest: '别给' }, '去值守记录页看别给'],
      // 多行文本：凭证跨了行也认得出来，整个字段不带
      [{ ask: '要不要给他\n密码\n是 hunter2', suggest: '建议\n不给' }, '去值守记录页看建议 不给'],
      // 两个长字段：先 ask 后 suggest，合计 200 字，超了截断加省略号
      [{ ask: '问'.repeat(150), suggest: '议'.repeat(150) }, '问'.repeat(150) + '议'.repeat(49) + '…'],
      [{ ask: '问'.repeat(300), suggest: '议'.repeat(10) }, '问'.repeat(199) + '…'],
    ]
    for (const [fields, expected] of cases) {
      const texts = await bodies(async n => {
        await n.escalated({ ...item, preview: '原消息里的 000000 和口令', ...fields }, owner)
        await n.remind({ ...item, preview: '原消息里的 000000 和口令', ...fields }, owner)
      })
      expect(texts).toHaveLength(2)
      for (const text of texts) {
        expect(text).not.toMatch(/原消息|000000|12345678|hunter2/)
        expect([...said(text)].length).toBeLessThanOrEqual(200)
        expect(said(text)).toBe(expected)
      }
    }
  })

  it('P1-14 通知里的面板链接只用配好的对外地址；没配或地址不对就不带链接，改说去哪看', async () => {
    expect(dutyPanelLink({ panelUrl: 'https://dazi.example.test/app', publicUrl: 'https://dazi.example.test' })).toBe('https://dazi.example.test/app#duty')
    expect(dutyPanelLink({ publicUrl: 'https://kb.private.example/api/ov-platform/' })).toBe('https://kb.private.example/api/ov-platform/kb-projects/panel/skill-api/app#duty')
    expect(dutyPanelLink({ publicUrl: 'http://192.0.2.8:8080/api/ov-platform' })).toBe('http://192.0.2.8:8080/api/ov-platform/kb-projects/panel/skill-api/app#duty')
    for (const publicUrl of ['', undefined, '/api/ov-platform', 'console.example', 'javascript:alert(1)', 'ftp://files.example/x', 'https://']) {
      expect(dutyPanelLink({ publicUrl })).toBeNull()
    }
    expect(dutyPanelLink({ panelUrl: 'ftp://x.example/app', publicUrl: '' })).toBeNull()
    const { store, notifyPersonal, sent, log } = await setup()
    const n = createDutyNotifier({ store, notifyPersonal, log, panelLink: () => dutyPanelLink({ publicUrl: '' }) })
    await n.escalated(item, owner)
    await n.broken({ id: 'd', agent: 'codex' }, owner, { since: start, pending: 0 })
    const texts = sent().map(row => row.text)
    expect(texts[0]).toBe('加急 · 等你定\n乙：周五可以吗\n建议：建议周一\n打开搭子 › 设置 › 值守 查看')
    expect(texts[1].endsWith('\n打开搭子 › 设置 › 值守 查看')).toBe(true)
    for (const text of texts) expect(text).not.toMatch(/https?:|console\.example/)
  })

  it('P1-13 转本人、不做的事项第一次没通知到：满一分钟定时检查补发一次，发成功才记下；本人已经答复的不补', async () => {
    const { n, items, notifyPersonal, sent, after } = await setup()
    // 值守已经关了也补：本人总该知道有人要过什么
    const handed = { ...item, id: 'h', user_id: 'u', duty_id: 'gone', state: 'escalated', escalated_at: new Date(start), notified_at: null }
    const refused = { ...item, id: 'r', user_id: 'u', duty_id: 'gone', state: 'declined', resolved_at: new Date(start), notified_at: null }
    const answered = { ...handed, id: 'a', owner_answered_at: new Date(start) }
    items.push(handed, refused, answered)
    after(0.9)
    await n.tick()
    expect(notifyPersonal).not.toHaveBeenCalled()
    // 这一轮发不出去：什么都不记，下一轮再来
    after(1)
    notifyPersonal.mockRejectedValue(new Error('库不通'))
    expect((await n.tick()).ok).toBe(false)
    expect([handed.notified_at, refused.notified_at]).toEqual([null, null])
    notifyPersonal.mockReset()
    after(2)
    expect((await n.tick()).ok).toBe(true)
    expect(sent().map(row => row.text.split('\n')[0]).sort()).toEqual(['加急 · 等你定', '有人要过敏感的东西'].sort())
    expect(handed.notified_at).toBeInstanceOf(Date)
    expect(refused.notified_at).toBeInstanceOf(Date)
    expect(answered.notified_at).toBeNull()
    await n.tick()
    expect(notifyPersonal).toHaveBeenCalledTimes(2)
    // 补发和当时那次用同一个幂等键：当时其实发出去了，也不会出两条
    const direct = vi.fn()
    await createDutyNotifier({ store: {}, notifyPersonal: direct, log: vi.fn(), panelLink: () => link }).escalated(handed, owner)
    expect(sent().find(row => row.text.includes('等你定')).key).toBe(direct.mock.calls[0][2])
    expect(sent().every(row => !row.text.includes('请确认日期'))).toBe(true)
  })
})
describe('第二轮复审回归', () => {
  it('P2 通知里跟在「验证码」这类词后面的 4、5 位数字也打码；不挨着这类词的短数字照常', async () => {
    const { n, sent } = await setup()
    await n.escalated({ ...item, ask: '他要验证码 4821，给不给', suggest: '口令98765 也别给；会议室 302 可以' }, owner)
    const text = sent()[0].text
    expect(text).not.toMatch(/4821|98765/)
    expect(text).toContain('去值守记录页看')
    expect(text).not.toContain('会议室 302')
  })

  it('P2 补发和提醒遇到不该再说的事项（原消息没了、人不在了）：不发，但标成处理过，下一分钟不再查它', async () => {
    const { store, items, notifyPersonal, log, activate, after } = await setup()
    const visible = vi.fn(async () => false)
    const n = createDutyNotifier({ store, notifyPersonal, log, panelLink: () => link, now: () => start + 31 * minute, visible })
    const duty = await activate()
    const refused = { ...item, id: 'r', user_id: 'u', duty_id: duty.id, state: 'declined', resolved_at: new Date(start), notified_at: null }
    const waiting = { ...item, id: 'w', user_id: 'u', duty_id: duty.id, state: 'escalated', escalated_at: new Date(start) }
    items.push(refused, waiting)
    after(31)
    expect((await n.tick()).ok).toBe(true)
    expect(notifyPersonal).not.toHaveBeenCalled()
    expect(refused.notified_at).toBeInstanceOf(Date)
    expect(waiting.reminded_at).toBeInstanceOf(Date)
    expect(await store.dueNotices(new Date(start + 60 * minute))).toEqual([])
    const looked = visible.mock.calls.length
    await n.tick()
    expect(visible.mock.calls.length).toBe(looked)
  })

  // 第三轮起正文按新约定：说明是 AI 那边关的，带关的时间和当时没人接的条数。
  it('P2 值守被 Agent 那边不带钥匙关掉：本人收到一条「值守被关了」，不重复', async () => {
    const { n, sent } = await setup()
    const duty = { id: 'd', agent: 'claude' }
    expect(await n.stopped(duty, owner)).toEqual({ via: 'dazi', ok: true })
    await n.stopped(duty, owner)
    expect(sent()[0].text).toBe('值守被关了：是你的 AI 那边关的\n北京时间 2026/11/30 08:00:00 关的，当时有 0 条没人接。\n不是你让它关的，就在搭子里重新打开。\n' + link)
    expect(sent()[1].key).toBe(sent()[0].key)
  })
})

// 第三轮复审逐条的回归用例。
describe('第三轮复审回归', () => {
  it('P2-12 名字后面跟冒号、等号、「是」「为」的 4、5 位码也打码：code: 4821、pin:4821、otp=48210、校验码：4821、动态码为4821', async () => {
    const { n, sent } = await setup()
    await n.escalated({ ...item, ask: '他发来 code: 4821 和 pin:4822，还有 otp=48210', suggest: '校验码：4823，动态码为4824，房间 302 照常' }, owner)
    const text = sent()[0].text
    expect(text).not.toMatch(/482[0-4]|48210/)
    expect(text).toContain('去值守记录页看')
    expect(text).not.toContain('房间 302')
  })

  it('P1-2 到上限的通知：到上限那一刻发一次（带当时等你定的条数）；之后每小时最多汇总一次、有新增才发；没发出去下一分钟再发；新的一次到上限又发一次', async () => {
    const { n, store, items, sent, activate, after } = await setup()
    const duty = await activate()
    const owner = { id: 'u' }
    const kept = (id, minutes, extra = {}) => ({ id, duty_id: duty.id, user_id: 'u', state: 'escalated', escalated_at: new Date(start + minutes * minute), capped_at: new Date(start + minutes * minute), urgent: 0, notified_at: null, ...extra })
    items.push(kept('a', 0), { id: 'older', duty_id: duty.id, user_id: 'u', state: 'escalated', escalated_at: new Date(start), notified_at: new Date(start), reminded_at: new Date(start) })
    await store.startCap(duty.id, new Date(start))
    // 第一次没发出去：不记，下一分钟定时检查再发
    const failed = vi.fn().mockRejectedValueOnce(new Error('库不通'))
    const failing = createDutyNotifier({ store, notifyPersonal: failed, log: vi.fn(), panelLink: () => link, now: () => start })
    expect((await failing.capped(duty, owner)).ok).toBe(false)
    expect((await store.byId(duty.id)).cap_notified_at).toBeNull()
    after(1)
    await n.tick()
    const texts = () => sent().map(row => row.text)
    // 12-01 起：这里的值守没有命令关卡（activate 没报 gated），标题后面带「（这次值守没有命令限制）」。
    expect(texts()).toEqual(['值守代回到上限了（这次值守没有命令限制）\n这一小时代回已到上限，之后的消息都留在等你定里，共 2 条。\n' + link])
    expect(+(await store.byId(duty.id)).cap_notified_at).toBe(start + minute)
    // 一小时里又攒了 3 件（1 件加急）：每分钟的检查都不发
    items.push(kept('b', 5), kept('c', 10, { urgent: 1 }), kept('d', 20))
    for (let m = 2; m < 61; m++) { after(m); await n.tick() }
    expect(texts()).toHaveLength(1)
    // 满一小时：汇总一次
    after(61)
    await n.tick()
    expect(texts()[1]).toBe('还有消息等你定（这次值守没有命令限制）\n代回到上限以后又有 3 条留在等你定里，现在共 5 条。\n其中加急 1 条。\n' + link)
    // 没有新增：再过几个小时也不再发
    for (const m of [122, 200, 400]) { after(m); await n.tick() }
    expect(texts()).toHaveLength(2)
    // 本人处理过（不再到上限），后来又到上限：新的一次，到那一刻再发
    await store.endCap(duty.id)
    after(401)
    await n.tick()
    expect(texts()).toHaveLength(2)
    await store.startCap(duty.id, new Date(start + 402 * minute))
    items.push(kept('e', 402))
    after(402)
    await n.tick()
    expect(texts()).toHaveLength(3)
    expect(texts()[2]).toContain('共 6 条')
    // 键：同一次到上限、同一次汇总只出一条；没发出去的那次和后来补发的是同一个键
    expect(new Set(sent().map(row => row.key)).size).toBe(3)
    expect(failed.mock.calls[0][2]).toBe(sent()[0].key)
  })
})

// 终审的回归用例。
describe('终审回归', () => {
  it('终审 P1-3 值守被关的通知没发出去：满一分钟定时检查按值守编号补发，键不变，发成功才清，只发一次', async () => {
    const { n, store, notifyPersonal, sent, after } = await setup()
    const duty = await store.request('u', 'claude', start)
    await store.activate(duty.id, { agent: 'claude', started_at: start })
    await store.close(duty.id, { ended_at: new Date(start), end_reason: 'agent', summary: '值守已关', stop_notice_pending: 2 })
    notifyPersonal.mockRejectedValueOnce(new Error('站内私信不通'))
    // 关的那一刻由关闭的请求自己发；不到一分钟定时检查不插手
    after(0.5)
    await n.tick()
    expect(notifyPersonal).not.toHaveBeenCalled()
    after(1)
    expect((await n.tick()).ok).toBe(false)
    expect(notifyPersonal.mock.calls.length).toBe(1)
    expect((await store.byId(duty.id)).stop_notice_pending).toBe(2)
    after(2)
    expect((await n.tick()).ok).toBe(true)
    expect(notifyPersonal).toHaveBeenCalledTimes(2)
    expect(sent()[1].text).toContain('当时有 2 条没人接。')
    expect(sent()[1].key).toBe(sent()[0].key)
    expect((await store.byId(duty.id)).stop_notice_pending).toBeNull()
    for (const m of [3, 10, 100]) { after(m); await n.tick() }
    expect(notifyPersonal).toHaveBeenCalledTimes(2)
  })

  it('终审 P1-5 到上限以后的汇总：这一小时里「不做」的件数单独一行（不声称通知已送达），不算进「又有几条留在等你定里」', async () => {
    const { n, store, items, sent, activate, after } = await setup()
    const duty = await activate()
    const kept = (id, minutes, extra = {}) => ({ id, duty_id: duty.id, user_id: 'u', state: 'escalated', escalated_at: new Date(start + minutes * minute),
      capped_at: new Date(start + minutes * minute), urgent: 0, notified_at: null, ...extra })
    items.push(kept('a', 0))
    await store.startCap(duty.id, new Date(start))
    await n.tick()
    items.push(kept('b', 5), kept('x', 6, { state: 'declined', resolved_at: new Date(start + 6 * minute), notified_at: new Date(start + 6 * minute) }),
      kept('y', 7, { state: 'declined', resolved_at: new Date(start + 7 * minute), notified_at: new Date(start + 7 * minute) }))
    after(61)
    await n.tick()
    const texts = sent().map(row => row.text)
    expect(texts).toHaveLength(2)
    expect(texts[1]).toContain('代回到上限以后又有 1 条留在等你定里，现在共 2 条。')
    expect(texts[1]).toContain('另有 2 件有人要过敏感的东西，AI 没做。')
    expect(texts[1]).not.toContain('每件都已单独告诉你')
    expect(await store.capCounts(duty.id, new Date(start), true)).toEqual({ waiting: 2, added: 2, urgent: 0, declined: 2 })
  })
})

// 12-01 王小明定：值守放开到 Codex、Antigravity 等，没有命令关卡的值守全程标出来。发给本人的每一种值守通知，
// 这次值守没有关卡（gated 为 false）时标题后面带「（这次值守没有命令限制）」；有关卡时一字不变。
describe('没有命令限制的值守，通知标题带标记', () => {
  const MARK = '（这次值守没有命令限制）'
  async function sevenTitles(gated, agent) {
    const { n, store, items, notifyPersonal, sent } = await setup()
    const asked = await store.request('u', agent, start)
    await store.activate(asked.id, { agent, started_at: start, ...(gated === undefined ? {} : { gated }) })
    const row = { ...item, duty_id: asked.id, user_id: 'u', state: 'escalated', escalated_at: new Date(start) }
    items.push(row)
    await n.escalated(row, owner)
    await n.remind(row, owner)
    await n.declined({ ...row, id: 'r', state: 'declined' }, owner)
    // 到上限：那一刻一次，一小时后有新增再汇总一次
    await store.startCap(asked.id, new Date(start))
    items.push({ ...row, id: 'c1', capped_at: new Date(start), notified_at: null })
    await n.capped({ id: asked.id }, owner)
    items.push({ ...row, id: 'c2', capped_at: new Date(start + minute), notified_at: null })
    await createDutyNotifier({ store, notifyPersonal, log: vi.fn(), panelLink: () => link, now: () => start + 61 * minute }).capped({ id: asked.id }, owner)
    await store.setBroken(asked.id, new Date(start))
    await n.broken(await store.byId(asked.id), owner, { since: start, pending: 1 })
    await n.recovered({ ...await store.byId(asked.id), broken_notified_at: new Date(start) }, owner)
    await store.close(asked.id, { ended_at: start + minute, end_reason: 'agent', summary: '' })
    await n.stopped(await store.byId(asked.id), owner, { pending: 0 })
    return sent().map(row => row.text.split('\n')[0])
  }
  const plain = ['加急 · 等你定', '加急 · 还在等你定', '有人要过敏感的东西', '值守代回到上限了', '还有消息等你定', '值守断了', '值守已恢复。', '值守被关了：是你的 AI 那边关的']

  it.each([['codex', false], ['antigravity', false], ['workbuddy', false], ['claude', false]])('%s 没有关卡（gated: %s）：七种通知的标题都带标记，「已恢复」的句号留在最后', async (agent, gated) => {
    expect(await sevenTitles(gated, agent)).toEqual(plain.map(title => title.endsWith('。') ? title.slice(0, -1) + MARK + '。' : title + MARK))
  })

  it('有关卡（gated: true）：七种通知的标题一字不变', async () => {
    expect(await sevenTitles(true, 'claude')).toEqual(plain)
  })

  it('认的是事项所在那次值守的记录：事项没带值守编号、值守读不到或读出错，都不加标记，通知照发', async () => {
    const { n, store, sent } = await setup()
    await n.escalated({ ...item, duty_id: 'gone' }, owner)
    vi.spyOn(store, 'byId').mockRejectedValueOnce(new Error('库不通'))
    await n.escalated({ ...item, id: 'k', duty_id: 'x' }, owner)
    expect(sent().map(row => row.text.split('\n')[0])).toEqual(['加急 · 等你定', '加急 · 等你定'])
  })
})

it.each(['关闭', '事项'])('%s通知的前一百条持续失败时，第 101 条仍能送达且只送一次', async kind => {
  const { store, items, n, after, notifyPersonal } = await setup()
  const ids = []
  for (let i = 0; i <= 100; i++) {
    const user = 'test-' + i
    const at = new Date(start + (i === 100 ? 1 : 0))
    if (kind === '关闭') {
      const row = await store.request(user, 'claude', at)
      await store.close(row.id, { ended_at: at, end_reason: 'agent', stop_notice_pending: 0 })
      ids.push(row.id)
    } else {
      items.push({ id: user, user_id: user, created_at: at, state: 'declined', resolved_at: at })
    }
  }
  const delivered = []
  notifyPersonal.mockImplementation(async owner => {
    if (owner.id !== 'test-100') throw new Error('未送达')
    delivered.push(owner.id)
  })
  for (const m of [2, 3, 4]) { after(m); await n.tick() }
  expect(delivered).toEqual(['test-100'])
  if (kind === '关闭') {
    expect((await store.byId(ids[100])).stop_notice_pending).toBeNull()
    expect((await store.byId(ids[0])).stop_notice_pending).toBe(0)
  } else {
    expect(items[100].notified_at).toBeInstanceOf(Date)
    expect(items[0].notified_at).toBeUndefined()
  }
})

it('拒绝通知仍待补发时，小时汇总只报告拒绝件数', async () => {
  const { n, store, items, notifyPersonal, sent, activate, after } = await setup()
  const duty = await activate()
  const kept = { ...item, duty_id: duty.id, user_id: 'u', state: 'escalated', escalated_at: new Date(start), capped_at: new Date(start) }
  items.push(kept)
  await store.startCap(duty.id, new Date(start))
  await n.tick()
  const later = new Date(start + minute)
  items.push({ ...kept, id: 'later', created_at: later, capped_at: later },
    { ...kept, id: 'refused', state: 'declined', created_at: later, capped_at: later, resolved_at: later, notified_at: null })
  notifyPersonal.mockImplementation(async (_owner, body) => {
    if (zh(body).startsWith('有人要过敏感的东西')) throw new Error('站内私信未送达')
  })
  after(61)
  expect((await n.tick()).ok).toBe(false)
  const summary = sent().map(row => row.text).find(text => text.startsWith('还有消息等你定'))
  expect(summary).toContain('另有 1 件有人要过敏感的东西，AI 没做。')
  expect(summary).not.toContain('都已单独告诉你')
  expect((await store.dueNotices(new Date(start + 61 * minute))).map(row => row.id)).toEqual(['refused'])
})

// Nobody asks for these: each is said in the language of the person it is for (docs/i18n.md).
describe('通知按收件人的语言', () => {
  it('同一种提醒：设成英文的人收到英文，设成中文的人收到中文，跟随浏览器的人按他最近一次来时的语言，都没有的用英文', async () => {
    const identity = createMemoryIdentityStore()
    for (const [id, name] of [['en-user', 'Dana'], ['zh-user', '李四'], ['auto-zh', '王五'], ['auto-none', 'Sam']]) await identity.upsertUser({ id, name })
    await identity.setLocale('en-user', 'en')
    await identity.setLocale('zh-user', 'zh-CN')
    await identity.noteSeenLocale('auto-zh', 'zh-CN')
    const items = [], store = createMemoryDutyStore({ items }), notifyPersonal = vi.fn()
    const n = createDutyNotifier({ store, notifyPersonal, log: vi.fn(), panelLink: () => link, now: () => start + 31 * minute, identity })
    for (const id of ['en-user', 'zh-user', 'auto-zh', 'auto-none']) {
      const duty = await store.request(id, 'claude', start)
      await store.activate(duty.id, { agent: 'claude', started_at: start, gated: true })
      items.push({ ...item, id: `item-${id}`, duty_id: duty.id, user_id: id, state: 'escalated', escalated_at: new Date(start), urgent: 0 })
    }
    expect((await n.tick()).ok).toBe(true)
    // What goes out is the event; the conversation puts it into words for whoever reads it, as the server keeps it for them.
    const told = new Map(notifyPersonal.mock.calls.map(([person, event]) => [person.id, event]))
    expect([...told.keys()].sort()).toEqual(['auto-none', 'auto-zh', 'en-user', 'zh-user'])
    for (const event of told.values()) expect(isEvent(event)).toBe(true)
    const read = async id => renderEvent(localeForUser(await identity.getUser(id)), told.get(id))
    const english = `Still waiting for you\n乙: 周五可以吗\nSuggestion: 建议周一\n${link}`
    const chinese = `还在等你定\n乙：周五可以吗\n建议：建议周一\n${link}`
    expect(await read('en-user')).toBe(english)
    expect(await read('zh-user')).toBe(chinese)
    expect(await read('auto-zh')).toBe(chinese)
    expect(await read('auto-none')).toBe(english)
    // The same record, read later in the other language, says it in that one.
    expect(renderEvent('en', told.get('zh-user'))).toBe(english)
  })

  it('英文的人收到的值守断了、被关了、有人要过敏感的东西：时间是北京时间，按英文写；没配面板地址时说去哪看', async () => {
    const notifyPersonal = vi.fn()
    const n = createDutyNotifier({ store: {}, notifyPersonal, log: vi.fn(), panelLink: () => null, now: () => start, identity: { getUser: async id => ({ id, locale: 'en' }) } })
    await n.broken({ id: 'd', agent: 'codex', gated: 0 }, { id: 'u' }, { since: start, pending: 1 })
    await n.stopped({ id: 'd', agent: 'codex', ended_at: new Date(start) }, { id: 'u' }, { pending: 2 })
    await n.declined({ ...item, source: 'group', group_name: '项目群' }, { id: 'u' })
    await n.escalated({ ...item, ask: 'password=hunter2', suggest: '' }, { id: 'u' })
    const [broken, stopped, declined, escalated] = notifyPersonal.mock.calls.map(([, event]) => renderEvent('en', event))
    expect(broken).toMatch(/^Duty is down \(this duty runs without command limits\)\ncodex has been silent since Nov 30, 2026, 8:00:00\sAM Beijing time, and 1 message that came in since then hasn't been picked up\.\nOpen Dazi › Settings › Duty to see it\.$/)
    expect(stopped).toMatch(/^Duty was turned off from your AI's side\nIt was turned off at Nov 30, 2026, 8:00:00\sAM Beijing time, when 2 messages hadn't been picked up\.\nIf you didn't ask for that, turn it on again in Dazi\.\nOpen Dazi › Settings › Duty to see it\.$/)
    expect(declined).toBe('Someone asked for something sensitive\n乙 asked you in the group “项目群” for something only you can handle. The AI didn\'t do it.\nSee it in Dazi under “Settings › Duty”.')
    expect(escalated).toBe('Urgent · Waiting for you\n乙: See the duty record\nOpen Dazi › Settings › Duty to see it.')
  })
})

describe('autonomous duty replies', () => {
  const cutoff = Date.UTC(2026, 11, 10, 10, 30)
  const reply = { ...item, user_id: 'u', resolved_at: new Date(cutoff - minute), state: 'replied', notified_at: null, note: 'Friday' }
  it('sends one private summary, excludes withdrawn and owner-authorized replies, retries failed delivery', async () => {
    let time = cutoff - 1
    const store = createMemoryDutyStore({ items: [{ ...reply }, { ...reply, id: 'gone', note: 'withdrawn' },
      { ...reply, id: 'answered', owner_answered_at: new Date(time), note: 'owner-only' }] })
    const notifyPersonal = vi.fn().mockRejectedValueOnce(new Error('offline'))
    const service = createDutyNotifier({ store, notifyPersonal, now: () => time, log: vi.fn(), panelLink: () => link,
      visible: async (_, row, state) => state === 'replied' && row.id !== 'gone' })
    await service.tick()
    expect(notifyPersonal).not.toHaveBeenCalled()
    time = cutoff
    await service.tick()
    await service.tick()
    await service.tick()
    expect(notifyPersonal).toHaveBeenCalledTimes(2)
    const [[, , retry], [who, event, key]] = notifyPersonal.mock.calls
    expect(who.id).toBe('u')
    expect(key).toBe(retry)
    expect(renderEvent('en', event)).toContain('Friday')
    expect(renderEvent('zh-CN', event)).toContain('共 1 件')
    expect(renderEvent('en', event)).not.toMatch(/withdrawn|owner-only|请确认日期/)
  })

  it('reminds the owner once per evening even without replies, and never catches up at midnight', async () => {
    let time = cutoff
    const store = createMemoryDutyStore()
    store.dutyPeople = async () => ['u']
    const following = vi.fn(async () => ({ items: [{ to: { name: 'Lee' } }] }))
    const notifyPersonal = vi.fn()
    const notifier = createDutyNotifier({ store, following, notifyPersonal, now: () => time, panelLink: () => link })
    await notifier.tick()
    await notifier.tick()
    expect(notifyPersonal).toHaveBeenCalledTimes(1)
    expect(renderEvent('en', notifyPersonal.mock.calls[0][1])).toContain('Still following 1')
    expect(renderEvent('zh-CN', notifyPersonal.mock.calls[0][1])).toContain('Lee')
    time = cutoff + 330 * minute
    await notifier.tick()
    expect(notifyPersonal).toHaveBeenCalledTimes(1)
    time = cutoff + 24 * 60 * minute
    await notifier.tick()
    expect(notifyPersonal).toHaveBeenCalledTimes(2)
    expect(notifyPersonal.mock.calls[1][2]).not.toBe(notifyPersonal.mock.calls[0][2])
  })

  it('retries incomplete follow-up reads, then stops scanning after a complete pass', async () => {
    const store = createMemoryDutyStore()
    store.dutyPeople = vi.fn(async () => ['u'])
    const following = vi.fn().mockResolvedValueOnce({ complete: false, items: [{ to: { name: 'Partial' } }] })
      .mockResolvedValue({ complete: true, items: [{ to: { name: 'Lee' } }] })
    const notifyPersonal = vi.fn()
    const notifier = createDutyNotifier({ store, following, notifyPersonal, now: () => cutoff, panelLink: () => link })
    await notifier.tick()
    expect(notifyPersonal).not.toHaveBeenCalled()
    await notifier.tick()
    await notifier.tick()
    expect(store.dutyPeople).toHaveBeenCalledTimes(2)
    expect(notifyPersonal).toHaveBeenCalledTimes(1)
    expect(renderEvent('en', notifyPersonal.mock.calls[0][1])).toContain('Lee')
  })

  it('instant is opt-in, suppresses earlier decisions and never sends credentials', async () => {
    const time = cutoff - 1
    const store = createMemoryDutyStore({ items: [{ ...reply }, { ...reply, id: 'later', resolved_at: new Date(time), note: 'OK' },
      { ...reply, id: 'sensitive', resolved_at: new Date(time), note: 'password: example' }] })
    const notifyPersonal = vi.fn()
    const service = createDutyNotifier({ store, notifyPersonal, now: () => time, panelLink: () => link })
    await service.tick()
    expect(notifyPersonal).not.toHaveBeenCalled()
    await store.saveSettings('u', { rules_json: { tellDecidedAt: new Date(time).toISOString() } })
    await service.tick()
    await service.tick()
    expect(notifyPersonal).toHaveBeenCalledTimes(1)
    expect(renderEvent('en', notifyPersonal.mock.calls[0][1])).toContain('OK')
    expect(JSON.stringify(notifyPersonal.mock.calls)).not.toMatch(/Friday|password/)
  })
})
