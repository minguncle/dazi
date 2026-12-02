import { beforeEach, describe, expect, it } from 'vitest'
import { setLocale } from '../i18n'
import { pluginFormRow, pluginParams, addScope, removeScope, toggleClear, paramPlaceholder } from './plugin-form'
import type { ProjectPlugin } from './knowledge-base-project-types'

const plugin = (overrides: Partial<ProjectPlugin> = {}): ProjectPlugin => ({
  id: 'data', name: '数据查询', description: '', available: true, binding: null,
  projectParams: { account: { type: 'string' }, limit: { type: 'integer', default: 10 }, ratio: { type: 'number', default: 0.5 }, active: { type: 'boolean' }, token: { type: 'string', secret: true } },
  ...overrides,
})
describe('插件表单参数', () => {
  // These cases check the Chinese words.
  beforeEach(() => { setLocale('zh-CN') })
  it('转换数字和布尔类型，保留默认值及原有必填提示', () => {
    const p = plugin(), row = pluginFormRow(p)
    expect(() => pluginParams(p, row)).toThrow('「数据查询」的 account 不能为空')
    row.values.account = ' a '; row.values.token = ' value '; row.values.limit = '12'; row.values.ratio = '1.25'; row.values.active = 'true'
    expect(pluginParams(p, row)).toEqual({ account: 'a', limit: 12, ratio: 1.25, active: true, token: 'value' })
    row.values.limit = '1.5'
    expect(() => pluginParams(p, row)).toThrow('「数据查询」的 limit 需要填数字')
    row.values.limit = ''; row.values.ratio = ''; row.values.active = ''
    expect(pluginParams(p, row)).toMatchObject({ limit: 10, ratio: 0.5, active: false })
  })
  it('已保存凭据不回显，空输入提交 $keep，新输入替换凭据', () => {
    const p = plugin({ binding: { enabled: true, params: { account: 'a', token: { $secret: true } } } })
    const row = pluginFormRow(p)
    expect(row.values.token).toBe(''); expect(row.saved.token).toBe(true)
    expect(pluginParams(p, row).token).toEqual({ $keep: true })
    row.values.token = ' new '
    expect(pluginParams(p, row).token).toBe('new')
  })
  it('范围名称必填，空参数继承公共参数，只提交填写的覆盖值', () => {
    const p = plugin({ binding: { enabled: true, params: { account: 'common', token: { $secret: true } } } })
    const row = pluginFormRow(p)
    addScope(row, p.projectParams)
    expect(pluginParams(p, row).scopes).toBeUndefined()
    row.scopes[0]!.values.account = 'other'
    expect(() => pluginParams(p, row)).toThrow('「数据查询」第 1 个范围需要名称')
    row.scopes[0]!.name = '账户二'
    expect(pluginParams(p, row).scopes).toEqual([{ name: '账户二', account: 'other' }])
    row.scopes[0]!.values.limit = 'bad'
    expect(() => pluginParams(p, row)).toThrow('「数据查询」范围「账户二」的 limit 需要填数字')
    removeScope(row, 0); expect(row.scopes).toEqual([])
  })
  it('选填参数可留空不提交；已保存的选填凭据可清除（提交 null）或撤销清除', () => {
    const p = plugin({ projectParams: { owner: { type: 'string' }, token: { type: 'string', secret: true, optional: true }, lat: { type: 'number' } } })
    const row = pluginFormRow(p)
    row.values.owner = 'octo'; row.values.lat = '-33.87'
    expect(pluginParams(p, row)).toEqual({ owner: 'octo', lat: -33.87 })
    expect(paramPlaceholder(p.projectParams.token!, false)).toBe('选填，可留空 / Optional')
    const bound = plugin({ projectParams: p.projectParams, binding: { enabled: true, params: { owner: 'octo', lat: 1, token: { $secret: true } } } })
    const saved = pluginFormRow(bound)
    expect(pluginParams(bound, saved).token).toEqual({ $keep: true })
    saved.values.token = 'typed'
    toggleClear(saved, 'token')
    expect(saved.values.token).toBe('')
    expect(paramPlaceholder(bound.projectParams.token!, true, true)).toBe('保存后清除 / Will be removed on save')
    expect(pluginParams(bound, saved).token).toBeNull()
    toggleClear(saved, 'token')
    expect(pluginParams(bound, saved).token).toEqual({ $keep: true })
    // A required credential cannot be cleared: blank keeps it.
    const required = plugin({ binding: { enabled: true, params: { account: 'a', token: { $secret: true } } } })
    const kept = pluginFormRow(required); kept.cleared.token = true
    expect(pluginParams(required, kept).token).toEqual({ $keep: true })
    expect(paramPlaceholder({ type: 'string', default: 'auto' }, false)).toBe('默认 auto')
  })
  it('范围自己的已保存凭据保留，含范围时不自动填充公共默认值', () => {
    const p = plugin({ binding: { enabled: false, params: { scopes: [{ name: '账户一', account: 'a', token: { $secret: true }, limit: 20 }] } } })
    const row = pluginFormRow(p)
    expect(row.values.limit).toBe('')
    expect(row.scopes[0]!.values.token).toBe('')
    expect(row.scopes[0]!.saved.token).toBe(true)
    expect(pluginParams(p, row)).toEqual({ scopes: [{ name: '账户一', account: 'a', limit: 20, token: { $keep: true } }] })
  })
})
