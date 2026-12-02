import type { Department } from './identity-types'

// One ordering for the tree and all selectors; ancestors also exclude invalid move targets.
export function departmentOptions(departments: Department[]) {
  const rows: { id: string; name: string; label: string; ancestors: string[] }[] = []
  const visited = new Set<string>()
  function visit(department: Department, ancestors: string[], names: string[]) {
    if (visited.has(department.id)) return
    visited.add(department.id)
    rows.push({ id: department.id, name: department.name, label: [...names, department.name].join(' / '), ancestors })
    for (const child of departments.filter(d => d.parentId === department.id)) visit(child, [...ancestors, department.id], [...names, department.name])
  }
  for (const department of departments.filter(d => !d.parentId || !departments.some(p => p.id === d.parentId))) visit(department, [], [])
  return rows
}
