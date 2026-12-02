import { randomUUID } from 'node:crypto'
import { appError } from './i18n/index.mjs'
import { ROLES } from './identity-store.mjs'

/**
 * Organisation side of the permission model (how roles combine: docs/api.md, "Credentials"):
 * - departments form a tree; a person may belong to several, as head or member;
 * - a grant is subject (person or department) × role × resource (project or client);
 *   person × project grants stay in kb_project_members (identity store) and are not repeated here;
 * - a promotion widens who may read one entry (to a department or the whole company) after someone decides.
 */
export const DEPARTMENT_ROLES = Object.freeze(['head', 'member'])
export const GRANT_SUBJECTS = Object.freeze(['user', 'department'])
export const GRANT_RESOURCES = Object.freeze(['project', 'client'])
export const PROMOTION_TARGETS = Object.freeze(['company', 'department', 'user'])
export const PROMOTION_STATUSES = Object.freeze(['pending', 'approved', 'rejected', 'revoked'])

const now = () => new Date()
const departmentName = value => {
  const v = String(value ?? '').normalize('NFC').trim()
  if (!v || [...v].length > 64 || /[\u0000-\u001f/\\]/.test(v)) throw appError('DEPARTMENT_NAME_INVALID', 400, { max: 64 })
  return v
}
const departmentRole = value => { if (!DEPARTMENT_ROLES.includes(value)) throw appError('DEPARTMENT_ROLE_INVALID'); return value }
const grantRole = value => { if (!ROLES.includes(value)) throw appError('PROJECT_ROLE_INVALID'); return value }
const choice = (value, list, code) => { if (!list.includes(value)) throw appError(code); return value }
const shortText = (value, max) => { const v = String(value ?? '').normalize('NFC').trim(); return [...v].slice(0, max).join('') }
const resourceId = value => { const v = String(value ?? '').normalize('NFC').trim(); if (!v || v.length > 128) throw appError('GRANT_ID_INVALID'); return v }

/** The tree rules shared by both stores: unique names among siblings and no cycles. */
function checkPlacement(departments, { id = null, name, parentId }) {
  if (parentId !== null && !departments.some(d => d.id === parentId)) throw appError('DEPARTMENT_PARENT_NOT_FOUND', 404)
  for (let current = parentId; current; current = departments.find(d => d.id === current)?.parentId ?? null) {
    if (current === id) throw appError('DEPARTMENT_CYCLE', 409)
  }
  if (departments.some(d => d.id !== id && d.parentId === parentId && d.name === name)) throw appError('DEPARTMENT_NAME_TAKEN', 409)
}
const parentOf = value => value === undefined || value === null || value === '' ? null : String(value)

const promotionView = p => ({ ...p })

export function createMemoryOrgStore() {
  const departments = new Map(), members = new Map(), grants = new Map(), promotions = new Map()
  const memberKey = (departmentId, userId) => `${departmentId}\u0000${userId}`
  const grantKey = g => [g.subjectType, g.subjectId, g.resourceType, g.resourceId].join('\u0000')
  const store = {
    async listDepartments() { return [...departments.values()].map(d => ({ ...d })) },
    async getDepartment(id) { const d = departments.get(String(id)); return d ? { ...d } : null },
    async createDepartment({ name, parentId } = {}) {
      const row = { id: randomUUID(), name: departmentName(name), parentId: parentOf(parentId), createdAt: now(), updatedAt: now() }
      checkPlacement([...departments.values()], row)
      departments.set(row.id, row)
      return { ...row }
    },
    async updateDepartment(id, input = {}) {
      const row = departments.get(String(id)); if (!row) throw appError('DEPARTMENT_NOT_FOUND', 404)
      const next = { ...row, ...(input.name !== undefined ? { name: departmentName(input.name) } : {}), ...(input.parentId !== undefined ? { parentId: parentOf(input.parentId) } : {}) }
      checkPlacement([...departments.values()], next)
      Object.assign(row, next, { updatedAt: now() })
      return { ...row }
    },
    async deleteDepartment(id) {
      const row = departments.get(String(id)); if (!row) throw appError('DEPARTMENT_NOT_FOUND', 404)
      if ([...departments.values()].some(d => d.parentId === row.id)) throw appError('DEPARTMENT_HAS_CHILDREN', 409)
      departments.delete(row.id)
      for (const [key, m] of members) if (m.departmentId === row.id) members.delete(key)
      for (const [key, g] of grants) if (g.subjectType === 'department' && g.subjectId === row.id) grants.delete(key)
      return { deleted: true }
    },
    async listDepartmentMembers(departmentId) { return [...members.values()].filter(m => m.departmentId === departmentId).map(m => ({ ...m })) },
    async allDepartmentMembers() { return [...members.values()].map(m => ({ ...m })) },
    async membershipsOf(userId) { return [...members.values()].filter(m => m.userId === userId).map(m => ({ departmentId: m.departmentId, role: m.role })) },
    async setDepartmentMember(departmentId, userId, memberRole) {
      if (!departments.has(departmentId)) throw appError('DEPARTMENT_NOT_FOUND', 404)
      const key = memberKey(departmentId, userId), prev = members.get(key)
      const row = { departmentId, userId: String(userId), role: departmentRole(memberRole), createdAt: prev?.createdAt ?? now() }
      members.set(key, row)
      return { ...row }
    },
    async removeDepartmentMember(departmentId, userId) {
      if (!members.delete(memberKey(departmentId, userId))) throw appError('DEPARTMENT_MEMBER_NOT_FOUND', 404)
      return { removed: true }
    },
    async setUserDepartments(userId, departmentIds) {
      const wanted = new Set(departmentIds)
      for (const id of wanted) if (!departments.has(id)) throw appError('DEPARTMENT_NOT_FOUND', 404)
      for (const [key, m] of members) if (m.userId === userId && !wanted.has(m.departmentId)) members.delete(key)
      for (const id of wanted) if (!members.has(memberKey(id, userId))) members.set(memberKey(id, userId), { departmentId: id, userId, role: 'member', createdAt: now() })
      return store.membershipsOf(userId)
    },

    async listGrants({ subjectType, subjectId, resourceType, resourceId: resource } = {}) {
      return [...grants.values()].filter(g => (!subjectType || g.subjectType === subjectType) && (!subjectId || g.subjectId === subjectId)
        && (!resourceType || g.resourceType === resourceType) && (!resource || g.resourceId === resource)).map(g => ({ ...g }))
    },
    async grantsForSubjects(subjects) {
      const wanted = new Set(subjects.map(s => `${s.type}\u0000${s.id}`))
      return [...grants.values()].filter(g => wanted.has(`${g.subjectType}\u0000${g.subjectId}`)).map(g => ({ ...g }))
    },
    async getGrant(id) { const g = [...grants.values()].find(x => x.id === id); return g ? { ...g } : null },
    async setGrant({ subjectType, subjectId, resourceType, resourceId: resource, role, createdBy } = {}) {
      const row = { subjectType: choice(subjectType, GRANT_SUBJECTS, 'GRANT_SUBJECT_INVALID'), subjectId: resourceId(subjectId), resourceType: choice(resourceType, GRANT_RESOURCES, 'GRANT_RESOURCE_INVALID'), resourceId: resourceId(resource), role: grantRole(role) }
      const prev = grants.get(grantKey(row))
      const saved = { id: prev?.id ?? randomUUID(), ...row, createdBy: shortText(createdBy, 128) || null, createdAt: prev?.createdAt ?? now(), updatedAt: now() }
      grants.set(grantKey(row), saved)
      return { ...saved }
    },
    async removeGrant(id) {
      const found = [...grants.entries()].find(([, g]) => g.id === id)
      if (!found) throw appError('GRANT_NOT_FOUND', 404)
      grants.delete(found[0])
      return { removed: true }
    },
    async removeResourceGrants(resourceType, resource) {
      for (const [key, g] of grants) if (g.resourceType === resourceType && g.resourceId === resource) grants.delete(key)
    },

    async createPromotion({ projectId, uri, title, target, departmentId = null, user = null, requestedBy, note = '' }) {
      choice(target, PROMOTION_TARGETS, 'SHARE_SCOPE_INVALID')
      const dept = target === 'department' ? String(departmentId ?? '') : null
      if (target === 'department' && !departments.has(dept)) throw appError('DEPARTMENT_NOT_FOUND', 404)
      const person = target === 'user' ? { id: String(user?.id ?? ''), name: shortText(user?.name ?? '', 128) } : null
      if (target === 'user' && !person.id) throw appError('SHARE_USER_MISSING')
      // Asking twice for the same thing keeps one open request.
      const open = [...promotions.values()].find(p => p.uri === uri && p.target === target && p.departmentId === dept && (p.user?.id ?? null) === (person?.id ?? null) && ['pending', 'approved'].includes(p.status))
      if (open) return promotionView(open)
      const row = { id: randomUUID(), projectId, uri, title: shortText(title, 200), target, departmentId: dept, user: person, status: 'pending', requestedBy, note: shortText(note, 500), createdAt: now(), decidedBy: null, decidedAt: null, decisionNote: '' }
      promotions.set(row.id, row)
      return promotionView(row)
    },
    async listPromotions({ status, projectId } = {}) {
      return [...promotions.values()].filter(p => (!status || p.status === status) && (!projectId || p.projectId === projectId))
        .sort((a, b) => b.createdAt - a.createdAt).map(promotionView)
    },
    async getPromotion(id) { const p = promotions.get(String(id)); return p ? promotionView(p) : null },
    async decidePromotion(id, { status, decidedBy, note = '' }) {
      const p = promotions.get(String(id)); if (!p) throw appError('SHARE_NOT_FOUND', 404)
      const allowed = { approved: ['pending'], rejected: ['pending'], revoked: ['approved'] }[status]
      if (!allowed) throw appError('SHARE_STATUS_INVALID')
      if (!allowed.includes(p.status)) throw appError('SHARE_STATUS_CONFLICT', 409, { current: p.status, next: status })
      Object.assign(p, { status, decidedBy, decidedAt: now(), decisionNote: shortText(note, 500) })
      return promotionView(p)
    },
  }
  return store
}

const toDate = value => value ? new Date(value) : null

export async function migrateOrg(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_departments (
    id CHAR(36) NOT NULL PRIMARY KEY, name VARCHAR(64) NOT NULL, parent_id CHAR(36) NULL,
    created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL, INDEX idx_kb_departments_parent (parent_id)) CHARACTER SET utf8mb4`)
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_department_members (
    department_id CHAR(36) NOT NULL, user_id VARCHAR(128) NOT NULL, role VARCHAR(16) NOT NULL, created_at DATETIME(3) NOT NULL,
    PRIMARY KEY (department_id, user_id), INDEX idx_kb_department_members_user (user_id)) CHARACTER SET utf8mb4`)
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_grants (
    id CHAR(36) NOT NULL PRIMARY KEY, subject_type VARCHAR(16) NOT NULL, subject_id VARCHAR(128) NOT NULL,
    resource_type VARCHAR(16) NOT NULL, resource_id VARCHAR(128) NOT NULL, role VARCHAR(16) NOT NULL, created_by VARCHAR(128) NULL,
    created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL,
    UNIQUE KEY uq_kb_grants (subject_type, subject_id, resource_type, resource_id), INDEX idx_kb_grants_resource (resource_type, resource_id)) CHARACTER SET utf8mb4`)
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_promotions (
    id CHAR(36) NOT NULL PRIMARY KEY, project_id VARCHAR(64) NOT NULL, uri VARCHAR(1024) NOT NULL, title VARCHAR(200) NOT NULL,
    target VARCHAR(16) NOT NULL, department_id CHAR(36) NULL, status VARCHAR(16) NOT NULL,
    requested_kind VARCHAR(16) NOT NULL, requested_id VARCHAR(128) NOT NULL, requested_name VARCHAR(128) NOT NULL, note VARCHAR(500) NOT NULL,
    decided_by_id VARCHAR(128) NULL, decided_by_name VARCHAR(128) NULL, decided_at DATETIME(3) NULL, decision_note VARCHAR(500) NOT NULL DEFAULT '',
    created_at DATETIME(3) NOT NULL, INDEX idx_kb_promotions_status (status), INDEX idx_kb_promotions_project (project_id)) CHARACTER SET utf8mb4`)
  // A share with one person (target=user) names them here.
  for (const column of ['user_id VARCHAR(128) NULL', 'user_name VARCHAR(128) NULL']) {
    await pool.query(`ALTER TABLE kb_promotions ADD COLUMN ${column}`).catch(error => { if (error?.code !== 'ER_DUP_FIELDNAME') throw error })
  }
  // The interim free-text department on people becomes a root department with them as members, once.
  const [[hasColumn]] = await pool.query("SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='kb_users' AND COLUMN_NAME='department'")
  if (!Number(hasColumn.n)) return
  const [names] = await pool.query("SELECT DISTINCT department AS name FROM kb_users WHERE department IS NOT NULL AND department<>''")
  for (const { name } of names) {
    const [[existing]] = await pool.query('SELECT id FROM kb_departments WHERE parent_id IS NULL AND name=? LIMIT 1', [name])
    const id = existing?.id ?? randomUUID()
    if (!existing) await pool.query('INSERT INTO kb_departments (id,name,parent_id,created_at,updated_at) VALUES (?,?,NULL,?,?)', [id, name, now(), now()])
    await pool.query("INSERT IGNORE INTO kb_department_members (department_id,user_id,role,created_at) SELECT ?, id, 'member', ? FROM kb_users WHERE department=?", [id, now(), name])
    await pool.query('UPDATE kb_users SET department=NULL WHERE department=?', [name])
  }
}

/** MySQL implementation with the same contract as the memory store. */
export function createOrgStore(pool) {
  const all = async (sql, args) => (await pool.query(sql, args))[0]
  const one = async (sql, args) => (await all(sql, args))[0] ?? null
  const deptRow = r => r && { id: r.id, name: r.name, parentId: r.parent_id ?? null, createdAt: toDate(r.created_at), updatedAt: toDate(r.updated_at) }
  const memberRow = r => ({ departmentId: r.department_id, userId: r.user_id, role: r.role, createdAt: toDate(r.created_at) })
  const grantRow = r => r && { id: r.id, subjectType: r.subject_type, subjectId: r.subject_id, resourceType: r.resource_type, resourceId: r.resource_id, role: r.role, createdBy: r.created_by, createdAt: toDate(r.created_at), updatedAt: toDate(r.updated_at) }
  const promotionRow = r => r && { id: r.id, projectId: r.project_id, uri: r.uri, title: r.title, target: r.target, departmentId: r.department_id ?? null, user: r.user_id ? { id: r.user_id, name: r.user_name ?? '' } : null, status: r.status,
    requestedBy: { kind: r.requested_kind, id: r.requested_id, name: r.requested_name }, note: r.note, createdAt: toDate(r.created_at),
    decidedBy: r.decided_by_id ? { id: r.decided_by_id, name: r.decided_by_name } : null, decidedAt: toDate(r.decided_at), decisionNote: r.decision_note || '' }
  const store = {
    async listDepartments() { return (await all('SELECT * FROM kb_departments ORDER BY created_at, id')).map(deptRow) },
    async getDepartment(id) { return deptRow(await one('SELECT * FROM kb_departments WHERE id=?', [String(id)])) },
    async createDepartment({ name, parentId } = {}) {
      const row = { id: randomUUID(), name: departmentName(name), parentId: parentOf(parentId) }
      checkPlacement(await store.listDepartments(), row)
      await pool.query('INSERT INTO kb_departments (id,name,parent_id,created_at,updated_at) VALUES (?,?,?,?,?)', [row.id, row.name, row.parentId, now(), now()])
      return store.getDepartment(row.id)
    },
    async updateDepartment(id, input = {}) {
      const row = await store.getDepartment(id); if (!row) throw appError('DEPARTMENT_NOT_FOUND', 404)
      const next = { ...row, ...(input.name !== undefined ? { name: departmentName(input.name) } : {}), ...(input.parentId !== undefined ? { parentId: parentOf(input.parentId) } : {}) }
      checkPlacement(await store.listDepartments(), next)
      await pool.query('UPDATE kb_departments SET name=?, parent_id=?, updated_at=? WHERE id=?', [next.name, next.parentId, now(), row.id])
      return store.getDepartment(row.id)
    },
    async deleteDepartment(id) {
      const row = await store.getDepartment(id); if (!row) throw appError('DEPARTMENT_NOT_FOUND', 404)
      if (await one('SELECT id FROM kb_departments WHERE parent_id=? LIMIT 1', [row.id])) throw appError('DEPARTMENT_HAS_CHILDREN', 409)
      await pool.query('DELETE FROM kb_department_members WHERE department_id=?', [row.id])
      await pool.query("DELETE FROM kb_grants WHERE subject_type='department' AND subject_id=?", [row.id])
      await pool.query('DELETE FROM kb_departments WHERE id=?', [row.id])
      return { deleted: true }
    },
    async listDepartmentMembers(departmentId) { return (await all('SELECT * FROM kb_department_members WHERE department_id=? ORDER BY created_at', [departmentId])).map(memberRow) },
    async allDepartmentMembers() { return (await all('SELECT * FROM kb_department_members')).map(memberRow) },
    async membershipsOf(userId) { return (await all('SELECT department_id, role FROM kb_department_members WHERE user_id=?', [userId])).map(r => ({ departmentId: r.department_id, role: r.role })) },
    async setDepartmentMember(departmentId, userId, memberRole) {
      if (!await store.getDepartment(departmentId)) throw appError('DEPARTMENT_NOT_FOUND', 404)
      await pool.query('INSERT INTO kb_department_members (department_id,user_id,role,created_at) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE role=VALUES(role)', [departmentId, String(userId), departmentRole(memberRole), now()])
      return memberRow(await one('SELECT * FROM kb_department_members WHERE department_id=? AND user_id=?', [departmentId, String(userId)]))
    },
    async removeDepartmentMember(departmentId, userId) {
      const [result] = await pool.query('DELETE FROM kb_department_members WHERE department_id=? AND user_id=?', [departmentId, userId])
      if (!result.affectedRows) throw appError('DEPARTMENT_MEMBER_NOT_FOUND', 404)
      return { removed: true }
    },
    async setUserDepartments(userId, departmentIds) {
      const wanted = [...new Set(departmentIds)]
      if (wanted.length) {
        const found = await all('SELECT id FROM kb_departments WHERE id IN (?)', [wanted])
        if (found.length !== wanted.length) throw appError('DEPARTMENT_NOT_FOUND', 404)
        await pool.query('DELETE FROM kb_department_members WHERE user_id=? AND department_id NOT IN (?)', [userId, wanted])
        for (const id of wanted) await pool.query("INSERT IGNORE INTO kb_department_members (department_id,user_id,role,created_at) VALUES (?,?,'member',?)", [id, userId, now()])
      } else await pool.query('DELETE FROM kb_department_members WHERE user_id=?', [userId])
      return store.membershipsOf(userId)
    },

    async listGrants({ subjectType, subjectId, resourceType, resourceId: resource } = {}) {
      const where = [], args = []
      for (const [column, value] of [['subject_type', subjectType], ['subject_id', subjectId], ['resource_type', resourceType], ['resource_id', resource]]) if (value) { where.push(`${column}=?`); args.push(value) }
      return (await all(`SELECT * FROM kb_grants${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at`, args)).map(grantRow)
    },
    async grantsForSubjects(subjects) {
      if (!subjects.length) return []
      const clauses = subjects.map(() => '(subject_type=? AND subject_id=?)').join(' OR ')
      return (await all(`SELECT * FROM kb_grants WHERE ${clauses}`, subjects.flatMap(s => [s.type, s.id]))).map(grantRow)
    },
    async getGrant(id) { return grantRow(await one('SELECT * FROM kb_grants WHERE id=?', [String(id)])) },
    async setGrant({ subjectType, subjectId, resourceType, resourceId: resource, role, createdBy } = {}) {
      const row = [choice(subjectType, GRANT_SUBJECTS, 'GRANT_SUBJECT_INVALID'), resourceId(subjectId), choice(resourceType, GRANT_RESOURCES, 'GRANT_RESOURCE_INVALID'), resourceId(resource)]
      await pool.query(`INSERT INTO kb_grants (id,subject_type,subject_id,resource_type,resource_id,role,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)
        ON DUPLICATE KEY UPDATE role=VALUES(role), updated_at=VALUES(updated_at)`, [randomUUID(), ...row, grantRole(role), shortText(createdBy, 128) || null, now(), now()])
      return grantRow(await one('SELECT * FROM kb_grants WHERE subject_type=? AND subject_id=? AND resource_type=? AND resource_id=?', row))
    },
    async removeGrant(id) {
      const [result] = await pool.query('DELETE FROM kb_grants WHERE id=?', [String(id)])
      if (!result.affectedRows) throw appError('GRANT_NOT_FOUND', 404)
      return { removed: true }
    },
    async removeResourceGrants(resourceType, resource) { await pool.query('DELETE FROM kb_grants WHERE resource_type=? AND resource_id=?', [resourceType, resource]) },

    async createPromotion({ projectId, uri, title, target, departmentId = null, user = null, requestedBy, note = '' }) {
      choice(target, PROMOTION_TARGETS, 'SHARE_SCOPE_INVALID')
      const dept = target === 'department' ? String(departmentId ?? '') : null
      if (target === 'department' && !await store.getDepartment(dept)) throw appError('DEPARTMENT_NOT_FOUND', 404)
      const person = target === 'user' ? String(user?.id ?? '') : null
      if (target === 'user' && !person) throw appError('SHARE_USER_MISSING')
      const open = await one(`SELECT * FROM kb_promotions WHERE uri=? AND target=? AND ${dept ? 'department_id=?' : 'department_id IS NULL'} AND ${person ? 'user_id=?' : 'user_id IS NULL'} AND status IN ('pending','approved') LIMIT 1`, [uri, target, ...(dept ? [dept] : []), ...(person ? [person] : [])])
      if (open) return promotionRow(open)
      const id = randomUUID()
      await pool.query(`INSERT INTO kb_promotions (id,project_id,uri,title,target,department_id,user_id,user_name,status,requested_kind,requested_id,requested_name,note,created_at)
        VALUES (?,?,?,?,?,?,?,?,'pending',?,?,?,?,?)`, [id, projectId, uri, shortText(title, 200), target, dept, person, person ? shortText(user?.name ?? '', 128) : null, requestedBy.kind, requestedBy.id, shortText(requestedBy.name, 128), shortText(note, 500), now()])
      return store.getPromotion(id)
    },
    async listPromotions({ status, projectId } = {}) {
      const where = [], args = []
      if (status) { where.push('status=?'); args.push(status) }
      if (projectId) { where.push('project_id=?'); args.push(projectId) }
      return (await all(`SELECT * FROM kb_promotions${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC`, args)).map(promotionRow)
    },
    async getPromotion(id) { return promotionRow(await one('SELECT * FROM kb_promotions WHERE id=?', [String(id)])) },
    async decidePromotion(id, { status, decidedBy, note = '' }) {
      const allowed = { approved: ['pending'], rejected: ['pending'], revoked: ['approved'] }[status]
      if (!allowed) throw appError('SHARE_STATUS_INVALID')
      const current = await store.getPromotion(id); if (!current) throw appError('SHARE_NOT_FOUND', 404)
      const [result] = await pool.query(`UPDATE kb_promotions SET status=?, decided_by_id=?, decided_by_name=?, decided_at=?, decision_note=? WHERE id=? AND status IN (?)`,
        [status, decidedBy?.id ?? null, decidedBy?.name ?? null, now(), shortText(note, 500), current.id, allowed])
      if (!result.affectedRows) throw appError('SHARE_STATUS_CONFLICT', 409, { current: current.status, next: status })
      return store.getPromotion(current.id)
    },
  }
  return store
}
