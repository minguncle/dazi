// @vitest-environment node
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { get } from 'node:http'
import { gunzipSync } from 'node:zlib'
import { openPanelFixture, PANEL } from './panel-open-fixture.mjs'

let fixture, session, groupId

beforeAll(async () => {
  fixture = await openPanelFixture({ people: { alice: { id: 'a', name: 'Alice' }, bob: { id: 'b', name: 'Bob' } } })
  session = (await fixture.webSignIn('alice')).session
  await fixture.webSignIn('bob')
  for (let i = 0; i < 50; i++) {
    const body = Array.from({ length: 80 }, (_, j) => `Message ${i}, item ${j}: scheduled review of project records. `).join('')
    const sent = await fixture.call(session, 'POST', 'messages', { to: 'b', body: body.slice(0, 3500) })
    expect(sent.status).toBe(200)
  }
  const created = await fixture.call(session, 'POST', 'groups', { name: 'Review', memberIds: ['b'] })
  expect(created.status).toBe(200)
  groupId = created.data.group.id
  const sent = await fixture.call(session, 'POST', `groups/${groupId}/messages`, { body: 'Group discussion. '.repeat(100), requestId: 'group-gzip' })
  expect(sent.status).toBe(200)
})
afterAll(() => fixture?.close())

function raw(path, encoding, authenticated = true) {
  const headers = { 'Accept-Language': 'zh-CN' }
  if (authenticated) headers.Authorization = `Bearer ${session}`
  if (encoding) headers['Accept-Encoding'] = encoding
  return new Promise((resolve, reject) => {
    get(`${fixture.origin}${PANEL}/api/${path}`, { headers }, async res => {
      try {
        const chunks = []
        for await (const chunk of res) chunks.push(chunk)
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
      } catch (error) { reject(error) }
    }).on('error', reject)
  })
}

it.each(['messages', 'group detail'])('compresses %s with matching JSON and wire length', async name => {
  const path = name === 'messages' ? name : `groups/${groupId}?peek=1`
  const plain = await raw(path)
  const packed = await raw(path, 'br, GZIP;q=0.8')
  expect([plain.status, packed.status]).toEqual([200, 200])
  expect(plain.headers['content-encoding']).toBeUndefined()
  expect(plain.headers.vary.toLowerCase().split(/,\s*/)).toContain('accept-encoding')
  expect(plain.body.length).toBeGreaterThan(1024)
  expect(packed.headers['content-encoding']).toBe('gzip')
  expect(packed.headers.vary.toLowerCase().split(/,\s*/)).toEqual(expect.arrayContaining(['authorization', 'accept-encoding']))
  expect(packed.headers['content-type']).toBe('application/json; charset=utf-8')
  expect(Number(packed.headers['content-length'])).toBe(packed.body.length)
  expect(packed.body.length).toBeLessThan(plain.body.length / 2)
  expect(JSON.parse(gunzipSync(packed.body))).toEqual(JSON.parse(plain.body))
})

it.each(['gzip;q=0', 'br, gzip;q=0.000, *;q=1', 'x-gzip', '*'])('serves plain messages for %s', async encoding => {
  const response = await raw('messages', encoding)
  expect(response.status).toBe(200)
  expect(response.headers['content-encoding']).toBeUndefined()
  expect(response.headers.vary.toLowerCase().split(/,\s*/)).toContain('accept-encoding')
  expect(JSON.parse(response.body).sent).toHaveLength(50)
})

it('keeps the small tasks response plain', async () => {
  const response = await raw('tasks', 'gzip')
  expect(response.status).toBe(200)
  expect(response.body.length).toBeLessThan(1024)
  expect(response.headers['content-encoding']).toBeUndefined()
  expect(response.headers.vary.toLowerCase().split(/,\s*/)).toContain('accept-encoding')
  expect(JSON.parse(response.body).tasks).toEqual([])
})

it('returns the panel JSON error when group detail serialization fails', async () => {
  const detail = vi.spyOn(fixture.groups, 'detail').mockResolvedValueOnce({ value: 1n })
  try {
    const response = await raw(`groups/${groupId}?peek=1`, 'gzip')
    expect(response.status).toBe(500)
    expect(response.headers['content-encoding']).toBeUndefined()
    expect(response.headers.vary.toLowerCase().split(/,\s*/)).toContain('accept-encoding')
    expect(JSON.parse(response.body)).toEqual({ error: '操作未完成，请稍后重试' })
  } finally { detail.mockRestore() }
})

it('keeps changes plain regardless of stamp and release notes size', async () => {
  const response = await raw('changes', 'gzip')
  expect(response.status).toBe(200)
  expect(response.headers['content-encoding']).toBeUndefined()
  expect(JSON.parse(response.body).changed).toBe(true)
})

it.each([['messages', false, 401], ['groups/missing', true, 404]])('keeps %s errors plain', async (path, authenticated, status) => {
  const response = await raw(path, 'gzip', authenticated)
  expect(response.status).toBe(status)
  expect(response.headers['content-encoding']).toBeUndefined()
  expect(JSON.parse(response.body).error).toEqual(expect.any(String))
})
