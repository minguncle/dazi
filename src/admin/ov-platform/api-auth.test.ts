import { afterEach, expect, it, vi } from 'vitest'
import { api, download } from './api'
afterEach(() => vi.unstubAllGlobals())
it('sends management requests and downloads with the browser session and no credential of its own', async () => {
 const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}'))
 vi.stubGlobal('fetch', fetchMock)
 await api('/config', { headers: { 'X-Request-ID': 'a' } }); await download('/drive/skill')
 expect(fetchMock).toHaveBeenCalledTimes(2)
 for (const [, init] of fetchMock.mock.calls) expect(init?.credentials).toBe('same-origin')
 const headers = new Headers(fetchMock.mock.calls[0][1]?.headers)
 expect(headers.get('X-Request-ID')).toBe('a'); expect(headers.has('Authorization')).toBe(false); expect(headers.has('SH-Authorization')).toBe(false)
 expect(fetchMock.mock.calls[0][0]).toBe('/api/ov-platform/config')
})
