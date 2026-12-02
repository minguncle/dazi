import { describe, it, expect } from 'vitest'
import { createMemoryKnowledgeBaseProjectStore, normalizeProjectInput, migrateKnowledgeBaseProjects } from '../server/knowledge-base-project-store.mjs'

const setup = () => createMemoryKnowledgeBaseProjectStore({ spaces: [{ spaceId: 'a', name: '会议' }, { spaceId: 'b', name: '方案' }], identityHash: 'identity' })
describe('knowledge base project storage', () => {
  it('starts with unbound general members and stable catalogue identity', async () => {
    const store = setup()
    expect((await store.snapshot()).bindings).toEqual([])
    expect(await store.catalogueIdentity()).toBe('identity')
  })
  it('normalizes names, rejects duplicate/reserved/oversized input', async () => {
    const store = setup()
    expect(normalizeProjectInput({ name: ' Cafe\u0301 ' }).name).toBe('Café')
    await store.create({ name: 'Café' })
    await expect(store.create({ name: ' CAFÉ ' })).rejects.toMatchObject({ statusCode: 409 })
    for (const name of ['全部', '通用项目', '', 'x'.repeat(81)]) await expect(store.create({ name })).rejects.toMatchObject({ statusCode: 400 })
  })
  it('counts Unicode characters and rejects equivalent case variants', async () => {
    const store = setup()
    await store.create({ name: 'ΟΣ' })
    await expect(store.create({ name: 'οσ' })).rejects.toMatchObject({ statusCode: 409 })
    await store.create({ name: 'Straße' })
    await expect(store.create({ name: 'STRASSE' })).rejects.toMatchObject({ statusCode: 409 })
    await expect(store.create({ name: 'STRAẞE' })).rejects.toMatchObject({ statusCode: 409 })
    expect(normalizeProjectInput({ name: '😀'.repeat(80), description: '😀'.repeat(500) }).name).toBe('😀'.repeat(80))
  })
  it('atomically changes membership and preserves revisions through unbinding (ABA)', async () => {
    const store = setup(), p = await store.create({ name: '项目 A' }), q = await store.create({ name: '项目 B' })
    expect(await store.bind({ spaceId: 'a', projectId: p.id, expectedRevision: 0 })).toMatchObject({ revision: 1, projectId: p.id })
    await expect(store.bind({ spaceId: 'a', projectId: q.id, expectedRevision: 0 })).rejects.toMatchObject({ statusCode: 409 })
    await store.bind({ spaceId: 'a', projectId: q.id, expectedRevision: 1 })
    expect(await store.bind({ spaceId: 'a', projectId: null, expectedRevision: 2 })).toMatchObject({ revision: 3, projectId: null })
    await expect(store.bind({ spaceId: 'a', projectId: p.id, expectedRevision: 0 })).rejects.toMatchObject({ statusCode: 409 })
  })
  it('rolls back a whole batch if any member conflicts or is invisible', async () => {
    const store = setup(), p = await store.create({ name: 'A' })
    await store.bind({ spaceId: 'b', projectId: p.id, expectedRevision: 0 })
    await expect(store.bindMany(p.id, [{ spaceId: 'a', expectedRevision: 0 }, { spaceId: 'b', expectedRevision: 1 }])).rejects.toMatchObject({ statusCode: 409 })
    expect((await store.snapshot()).bindings.some(b => b.spaceId === 'a')).toBe(false)
    await expect(store.bind({ spaceId: 'invisible', projectId: p.id, expectedRevision: 0 })).rejects.toMatchObject({ statusCode: 404 })
  })
  it('soft-deletes projects, releases members and names, but never reuses the ID', async () => {
    const store = setup(), p = await store.create({ name: 'A' })
    await store.bind({ spaceId: 'a', projectId: p.id, expectedRevision: 0 })
    await expect(store.remove(p.id, 9)).rejects.toMatchObject({ statusCode: 409 })
    await store.remove(p.id, p.revision)
    expect((await store.snapshot()).bindings[0]).toMatchObject({ projectId: null, revision: 2 })
    await expect(store.bind({ spaceId: 'a', projectId: p.id, expectedRevision: 2 })).rejects.toMatchObject({ statusCode: 404 })
    expect((await store.create({ name: 'A' })).id).not.toBe(p.id)
  })
  it('renames a project without moving its content, and keeps the old directory name taken', async () => {
    const store = setup(), space = await store.create({ name: '示例用户甲的个人空间', client: '个人空间', description: '旧说明' })
    expect(space.storageName).toBeNull()
    const renamed = await store.rename(space.id, { name: '王小明的个人空间', description: '新说明' })
    expect(renamed).toMatchObject({ id: space.id, name: '王小明的个人空间', description: '新说明', storageName: '示例用户甲的个人空间', client: '个人空间', revision: 2 })
    // The same name again changes nothing; a second rename keeps the first directory.
    expect((await store.rename(space.id, { name: '王小明的个人空间', description: '新说明' })).revision).toBe(2)
    expect(await store.rename(space.id, { name: 'alice的个人空间' })).toMatchObject({ name: 'alice的个人空间', description: '新说明', storageName: '示例用户甲的个人空间', revision: 3 })
    expect((await store.snapshot()).projects.find(p => p.id === space.id).storageName).toBe('示例用户甲的个人空间')
    // Its content still lives under the first name, so nobody else may be created as, or renamed to, that name.
    await expect(store.create({ name: ' 示例用户甲的个人空间 ', client: '个人空间' })).rejects.toMatchObject({ statusCode: 409 })
    const other = await store.create({ name: '别人的个人空间', client: '个人空间' })
    await expect(store.rename(other.id, { name: '示例用户甲的个人空间' })).rejects.toMatchObject({ statusCode: 409 })
    await expect(store.update(other.id, { name: '示例用户甲的个人空间', expectedRevision: 1 })).rejects.toMatchObject({ statusCode: 409 })
    await expect(store.rename(other.id, { name: 'alice的个人空间' })).rejects.toMatchObject({ statusCode: 409 })
    // The freed display name is available again, and the owner may take the first name back.
    expect((await store.create({ name: '王小明的个人空间', client: '个人空间' })).storageName).toBeNull()
    expect(await store.rename(space.id, { name: '示例用户甲的个人空间' })).toMatchObject({ name: '示例用户甲的个人空间', storageName: '示例用户甲的个人空间' })
    // Once the content has been moved to the id directory the old name is only an alias and is free for others.
    const moved = await store.relocate(space.id, space.id)
    expect(moved).toMatchObject({ storageName: space.id, storageAlias: '示例用户甲的个人空间' })
    expect((await store.relocate(space.id, space.id)).revision).toBe(moved.revision)
    expect(await store.rename(space.id, { name: '小明的个人空间' })).toMatchObject({ name: '小明的个人空间', storageName: space.id, storageAlias: '示例用户甲的个人空间' })
    expect(await store.rename(other.id, { name: '示例用户甲的个人空间' })).toMatchObject({ storageName: '别人的个人空间' })
    await expect(store.relocate(other.id, space.id)).rejects.toMatchObject({ statusCode: 409 })
    await expect(store.relocate(other.id, 'a/b')).rejects.toMatchObject({ statusCode: 400 })
    const byId = await store.create({ name: '新人的个人空间', client: '个人空间', storageById: true })
    expect(byId.storageName).toBe(byId.id)
    await expect(store.rename('general', { name: 'x' })).rejects.toMatchObject({ statusCode: 400 })
    await expect(store.rename(space.id, { name: '' })).rejects.toMatchObject({ statusCode: 400 })
  })
  it('keeps catalogue refresh separate from bindings and epochs', async () => {
    const store = setup(), p = await store.create({ name: 'A' })
    await store.bind({ spaceId: 'a', projectId: p.id, expectedRevision: 0 })
    await store.replaceCatalogue([{ spaceId: 'b', name: '方案' }], 'identity2')
    expect((await store.snapshot()).bindings[0].projectId).toBe(p.id)
    expect(await store.catalogueIdentity()).toBe('identity2')
    expect(await store.rotate('general')).toMatchObject({ credentialEpoch: 2 })
    expect((await store.get(p.id)).credentialEpoch).toBe(1)
  })
  it('requires valid revisions and protects general/all from edits', async () => {
    const store = setup(), p = await store.create({ name: 'A' })
    await expect(store.update(p.id, { name: 'B' })).rejects.toMatchObject({ statusCode: 400 })
    expect(await store.update(p.id, { name: 'B', expectedRevision: 1 })).toMatchObject({ name: 'B', revision: 2 })
    for (const id of ['general', 'all']) await expect(store.remove(id, 1)).rejects.toMatchObject({ statusCode: 400 })
  })
  it('has idempotent non-destructive migrations', async () => {
    const statements = []
    const pool = { query: async sql => { statements.push(sql); return [[]] } }
    await migrateKnowledgeBaseProjects(pool); await migrateKnowledgeBaseProjects(pool)
    // Six tables now, each asked for on both runs: kb_project_parent_requests came with 项目上下级.
    expect(statements.filter(sql => /CREATE TABLE IF NOT EXISTS/.test(sql)).length).toBe(12)
    expect(statements.filter(sql => /ADD COLUMN parent_id/.test(sql)).length).toBe(2)
    expect(statements.join('\n')).not.toMatch(/DROP |DELETE |lark_sources/i)
  })
})
