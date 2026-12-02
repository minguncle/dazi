import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createAlerts, createHealthWatch, validAlertWebhook } from '../server/alerts.mjs'
import { words } from '../server/system-events.mjs'

const hook = 'https://hooks.example/events/test'
// The channel these tests read is set to Chinese (POTLUCK_ALERT_LANG=zh-CN): the words they check are the Chinese ones.
function harness(options = {}) {
  const sent = [], clock = { at: Date.UTC(2026, 10, 4, 7) }
  const fetchFn = async (_url, init) => { sent.push(JSON.parse(init.body).text); return new Response('{"code":0}') }
  const alerts = createAlerts({ webhookUrl: hook, fetchFn, now: () => clock.at, log: () => {}, locale: 'zh-CN', ...options })
  return { sent, clock, alerts }
}

describe('alerts', () => {
  it('accepts only credential-free HTTPS webhooks and stays disabled otherwise', async () => {
    expect(validAlertWebhook(hook)).toBe(true)
    expect(validAlertWebhook('http://hooks.example/events/x')).toBe(false)
    expect(validAlertWebhook('https://user@example.org/events')).toBe(false)
    expect(validAlertWebhook(undefined)).toBe(false)
    let called = 0
    const alerts = createAlerts({ webhookUrl: '', fetchFn: async () => { called++; return new Response('{}') } })
    expect(await alerts.report('k', '标题', '详情')).toBe(false)
    expect(called).toBe(0)
  })

  it('keeps one-off reports quiet during the cooldown and strips addresses and keys', async () => {
    const { alerts, sent, clock } = harness()
    await alerts.report('llm', '提炼失败', 'POST https://new-api.example/v1 failed with sk-abc123 and Bearer xyz')
    await alerts.report('llm', '提炼失败', '又失败')
    expect(sent).toHaveLength(1)
    expect(sent[0]).not.toContain('new-api.example')
    expect(sent[0]).not.toContain('abc123')
    expect(sent[0]).not.toContain('xyz')
    clock.at += 3_600_000
    await alerts.report('llm', '提炼失败', '又失败')
    expect(sent).toHaveLength(2)
  })

  it('never throws when the webhook is down or rejects the message', async () => {
    const down = createAlerts({ webhookUrl: hook, fetchFn: async () => { throw new Error('network') }, log: () => {} })
    expect(await down.send('x')).toBe(false)
    const rejected = createAlerts({ webhookUrl: hook, fetchFn: async () => new Response('', { status: 403 }), log: () => {} })
    expect(await rejected.send('x')).toBe(false)
  })
})

describe('health watch', () => {
  const setup = (run, options) => {
    const h = harness()
    const watch = createHealthWatch({ alerts: h.alerts, now: () => h.clock.at, checks: [{ name: 'OV 检索', run, impact: '检索不可用' }], ...options })
    return { ...h, watch }
  }
  const minute = 60_000

  it('stays silent for a blip and alerts on the third consecutive failure', async () => {
    let healthy = false
    const { watch, sent, clock } = setup(async () => { if (!healthy) throw new Error('503') })
    await watch.tick(); clock.at += minute
    await watch.tick(); clock.at += minute
    healthy = true
    await watch.tick(); clock.at += minute
    healthy = false
    await watch.tick(); clock.at += minute
    await watch.tick(); clock.at += minute
    expect(sent).toHaveLength(0)
    await watch.tick()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('OV 检索异常')
    expect(sent[0]).toContain('连续失败 3 次')
    expect(sent[0]).toContain('检索不可用')
  })

  it('reminds hourly while failing and reports the recovery with its duration', async () => {
    let healthy = false
    const { watch, sent, clock } = setup(async () => { if (!healthy) throw new Error('503') })
    for (let i = 0; i < 3; i++) { await watch.tick(); clock.at += minute }
    expect(sent).toHaveLength(1)
    for (let i = 0; i < 59; i++) { await watch.tick(); clock.at += minute }
    expect(sent).toHaveLength(1)
    await watch.tick(); clock.at += minute
    expect(sent).toHaveLength(2)
    expect(sent[1]).toContain('仍未恢复')
    healthy = true
    await watch.tick()
    expect(sent[2]).toContain('已恢复')
    expect(sent[2]).toContain('1 小时')
    await watch.tick()
    expect(sent).toHaveLength(3)
  })

  it('treats a hanging check as a failure', async () => {
    const { watch, sent } = setup(() => new Promise(() => {}), { timeoutMs: 5, failAfter: 1 })
    await watch.tick()
    expect(sent[0]).toContain('没有响应')
  })

  it('runs slower checks only on their own ticks', async () => {
    let fast = 0, slow = 0
    const h = harness()
    const watch = createHealthWatch({ alerts: h.alerts, checks: [{ name: 'a', run: async () => { fast++ } }, { name: 'b', everyTicks: 2, run: async () => { slow++ } }] })
    for (let i = 0; i < 4; i++) await watch.tick()
    expect([fast, slow]).toEqual([4, 2])
  })
})

// Alerts go to a channel, not to a person: they are said in the deployment's POTLUCK_ALERT_LANG (English by default).
describe('the channel\'s language', () => {
  it('says alerts, reminders and the recovery in English unless the deployment chose Chinese, with Beijing time', async () => {
    const minute = 60_000
    for (const [locale, expected] of [[undefined, 'en'], ['en', 'en'], ['zh-CN', 'zh-CN'], ['fr', 'en']]) {
      const { alerts } = harness({ locale })
      expect(alerts.locale).toBe(expected)
    }
    let healthy = false
    const { alerts, sent, clock } = harness({ locale: 'en', environment: 'production' })
    const watch = createHealthWatch({ alerts, now: () => clock.at, checks: [{ name: 'OV search', impact: 'Searches fail.', run: async () => { if (!healthy) throw new Error('POST https://ov.example/find with sk-abc123 failed') } }] })
    for (let i = 0; i < 3; i++) { await watch.tick(); clock.at += minute }
    for (let i = 0; i < 60; i++) { await watch.tick(); clock.at += minute }
    healthy = true
    await watch.tick()
    expect(sent).toHaveLength(3)
    expect(sent[0]).toMatch(/^\[Potluck alert · production\] OV search is failing\nSince: Nov 4, 2026, 3:00:00\sPM GMT\+8 \(3 failures in a row\)\nError: POST <address> with <key> failed\nImpact: Searches fail\.$/)
    expect(sent[1]).toMatch(/^\[Potluck alert · production\] OV search is still failing\n/)
    expect(sent[2]).toMatch(/^\[Potluck recovered · production\] OV search is back\nTime: .+\nLasted: about 1 hour 3 minutes$/)
    // A one-off report: a title of the caller's own stays as it is; a dictionary key or words(...) is said in the channel's language.
    await alerts.report('k1', 'Import failed', 'see https://x.example')
    await alerts.report('k2', words('health.report.noNote'), 'x')
    expect(sent[3]).toMatch(/^\[Potluck alert · production\] Import failed\nTime: .+\nDetails: see <address>$/)
    expect(sent[4].split('\n')[0]).toBe('[Potluck alert · production] No note')
    // A check that never answers says so in the same language.
    const slow = harness({ locale: 'en' })
    await createHealthWatch({ alerts: slow.alerts, checks: [{ name: 'Potluck database', run: () => new Promise(() => {}) }], timeoutMs: 1000, failAfter: 1 }).tick()
    expect(slow.sent[0]).toContain('Error: No response for more than 1 second.')
  })

  it('the server hands the alerts POTLUCK_ALERT_LANG, and names its health checks in that language', async () => {
    const source = await readFile(join(process.cwd(), 'server', 'application.mjs'), 'utf8')
    expect(source).toMatch(/createAlerts\(\{[^)]*locale: process\.env\.POTLUCK_ALERT_LANG/)
    for (const key of ['platform.health.ovService', 'platform.health.ovSearch', 'platform.health.database']) expect(source).toContain(`said('${key}')`)
    expect(source).toContain('const said = key => t(alerts.locale, key)')
  })
})
