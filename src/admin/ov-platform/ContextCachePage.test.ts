// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import ContextCachePage from './ContextCachePage.vue'
import { api } from './api'
import { setLocale } from '../i18n'
vi.mock('./api', () => ({ api: vi.fn() }))
const sample = { id: 'c1', spaceId: 's1', scopeLabel: '会议纪要', title: '表格导入', project: '搭子', purpose: '继续验证', tags: ['项目'], summary: '授权已完成', content: '下一步验证文件', sessionRef: 'thread-1', revision: 3, updatedAt: '2026-09-07T06:00:00Z' }
let wrapper: ReturnType<typeof mount>
beforeEach(() => {
  // These cases check the Chinese words.
  setLocale('zh-CN')
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === '/context-caches') return { caches: [sample] }
    return { cache: init?.body ? { ...JSON.parse(String(init.body)), revision: 4 } : { ...sample } }
  })
})
afterEach(() => { wrapper?.unmount(); vi.clearAllMocks() })
it('lists and searches cached context without requesting OpenViking content', async () => {
  wrapper = mount(ContextCachePage, { global: { plugins: [ElementPlus] } }); await flushPromises()
  expect(wrapper.text()).toContain('表格导入'); expect(wrapper.text()).toContain('会议纪要')
  await wrapper.get('input[aria-label="搜索上下文"]').setValue('不存在的标题')
  expect(wrapper.findAll('.cache-card')).toHaveLength(0)
  expect(vi.mocked(api).mock.calls.map(call => call[0])).toEqual(['/context-caches'])
})
it('loads full content on demand and includes revision and confirmed labels when saving', async () => {
  // Keep ElTeleport real: the generic teleport stub also replaces Element Plus's
  // wrapper and drops the drawer content before the form can be exercised.
  wrapper = mount(ContextCachePage, { attachTo: document.body, global: { plugins: [ElementPlus], stubs: { ElSelect: true, ElOption: true } } }); await flushPromises()
  await wrapper.findAll('button').find(button => button.text() === '查看 / 编辑')!.trigger('click'); await flushPromises()
  expect(wrapper.findAll('textarea').some(area => (area.element as HTMLTextAreaElement).value === sample.content)).toBe(true)
  await wrapper.findAll('button').find(button => button.text() === '保存修改')!.trigger('click'); await flushPromises()
  const write = vi.mocked(api).mock.calls.find(([, init]) => init?.method === 'PUT')!
  expect(write[0]).toBe('/context-caches/c1')
  expect(JSON.parse(String(write[1]?.body))).toMatchObject({ revision: 3, labelsConfirmed: true, tags: ['项目'] })
})
it('shows request failure instead of reporting a successful empty list', async () => {
  vi.mocked(api).mockRejectedValue(new Error('搭子暂不可用'))
  wrapper = mount(ContextCachePage, { global: { plugins: [ElementPlus] } }); await flushPromises()
  expect(wrapper.text()).toContain('搭子暂不可用')
  expect(wrapper.text()).not.toContain('暂无上下文缓存')
})
