// @vitest-environment jsdom
// A plugin's own words in both languages (docs/plugins.md): the management page shows the shipped examples in its
// language, and in the other one after a switch with nothing asked again; a plugin whose words are one string shows it
// in both.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import ElementPlus, { ElMessage } from 'element-plus'
import ProjectPluginsPanel from './ProjectPluginsPanel.vue'
import { api } from './api'
import type { ProjectPlugin } from './knowledge-base-project-types'
import { setLocale, t } from '../i18n'
// A manifest the server ships (server/plugins), answered the way the server's catalog answers it for the page: the
// words in the request's language, and in every language beside them (src/example-plugins.test.mjs checks the server).
import manifest from '../../../server/plugins/open-meteo-weather.json'
const asCatalog = (): ProjectPlugin => ({
  id: manifest.id, name: manifest.name.en, nameIn: manifest.name, description: manifest.description.en, descriptionIn: manifest.description, owner: manifest.owner.en, ownerIn: manifest.owner, available: true,
  projectParams: Object.fromEntries(Object.entries(manifest.projectParams).map(([key, spec]) => [key, { ...spec, title: spec.title.en, titleIn: spec.title, description: spec.description.en, descriptionIn: spec.description }])) as ProjectPlugin['projectParams'],
  binding: null,
})

vi.mock('./api', () => ({ api: vi.fn(), download: vi.fn() }))
let wrapper: ReturnType<typeof mount>
let plugins: ProjectPlugin[]

beforeEach(() => {
  setLocale('en')
  plugins = [
    { ...asCatalog(), binding: { enabled: true, params: { latitude: 31.23, longitude: 121.47, timezone: 'auto' } } },
    // An older manifest: one string for every language.
    { id: 'old', name: 'Old Plugin 老插件', description: 'Plain words 原样的字', owner: 'Ops', available: true, projectParams: { city: { type: 'string', description: 'City 城市' } }, binding: { enabled: true, params: { city: 'Lyon' } } },
  ]
  vi.mocked(api).mockImplementation(async path => {
    if (String(path).endsWith('/plugins')) return { plugins: structuredClone(plugins) }
    throw new Error(`no such test route: ${path}`)
  })
})
afterEach(() => { wrapper?.unmount(); ElMessage.closeAll(); document.body.innerHTML = ''; vi.clearAllMocks(); setLocale('zh-CN') })

it('shows a plugin\'s name, description, owner and parameters in the page\'s language, and again after a switch', async () => {
  wrapper = mount(ProjectPluginsPanel, { props: { projectId: 'p1', projectName: 'Launch' }, attachTo: document.body, global: { plugins: [ElementPlus] } })
  await flushPromises()
  const cards = () => wrapper.findAll('section.plugin-card')
  const shown = () => cards().map(card => ({
    name: card.get('h3').text(),
    words: card.findAll('header ~ p').map(p => p.text()),
    params: card.findAll('.param > label').map(label => label.text()),
    hints: card.findAll('.param > small.hint').map(small => small.text()),
  }))
  const [english, older] = shown()
  expect(english).toEqual({
    name: 'Open-Meteo Weather',
    words: [expect.stringMatching(/^Read-only weather for the project's location/), t('plugins.owner', { owner: 'Potluck examples' })],
    params: ['Latitude', 'Longitude', 'Time zone'],
    hints: ["Latitude of the project's site, e.g. 31.23.", "Longitude of the project's site, e.g. 121.47.", "IANA time zone for the answer's times, or auto for the location's own."],
  })
  expect(english.words.join(' ') + english.hints.join(' ')).not.toMatch(/\p{Script=Han}/u)
  expect(cards()[0]!.get('input#plugin-open-meteo-weather-latitude').attributes('aria-label')).toBe('Open-Meteo Weather Latitude')
  expect(older).toEqual({ name: 'Old Plugin 老插件', words: ['Plain words 原样的字', t('plugins.owner', { owner: 'Ops' })], params: ['city'], hints: ['City 城市'] })
  // Switched to Chinese: the same cards in Chinese, nothing asked of the server again.
  setLocale('zh-CN')
  await nextTick()
  const [chinese, again] = shown()
  expect(chinese).toEqual({
    name: 'Open-Meteo 天气',
    words: [expect.stringMatching(/^只读：按项目设置的经纬度/), t('plugins.owner', { owner: '搭伙示例插件' })],
    params: ['纬度', '经度', '时区'],
    hints: ['项目所在地的纬度，如 31.23', '项目所在地的经度，如 121.47', '回答里的时间用的 IANA 时区，auto 是当地的时区'],
  })
  // The older plugin's one string stays as it is; the page's own words around it are Chinese now.
  expect(again).toEqual({ ...older, words: ['Plain words 原样的字', t('plugins.owner', { owner: 'Ops' })] })
  expect(vi.mocked(api)).toHaveBeenCalledTimes(1)
})
