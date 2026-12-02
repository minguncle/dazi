import { describe, expect, it } from 'vitest'
import { isGroupPilot, pilotUserIds } from '../server/group-pilot.mjs'

describe('pilot users', () => {
  it('parses ids with spaces and empty items', () => expect([...pilotUserIds(' a, ,b,, ')]).toEqual(['a', 'b']))
  it('includes listed active users and includes admins regardless of name', () => {
    const ids = pilotUserIds('pilot')
    expect(isGroupPilot({ id: 'pilot', name: '普通用户', disabled: 0 }, ids)).toBe(true)
    expect(isGroupPilot({ id: 'admin', name: '普通用户', isAdmin: true }, ids)).toBe(true)
    expect(isGroupPilot({ id: 'demo', name: '客户（演示）' }, ids)).toBe(false)
  })
  it('excludes unlisted and disabled users', () => {
    const ids = pilotUserIds('pilot')
    expect(isGroupPilot({ id: 'other', name: '普通用户' }, ids)).toBe(false)
    expect(isGroupPilot({ id: 'pilot', name: '普通用户', disabled: 1 }, ids)).toBe(false)
    expect(isGroupPilot({ id: 'other', name: '普通用户', disabled: 1, isAdmin: true }, ids)).toBe(false)
  })
  it('leaves unset configuration compatible', () => expect(isGroupPilot({ id: 'other', name: '普通用户' }, pilotUserIds())).toBe(false))
})
