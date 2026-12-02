// @vitest-environment node
import { testDatabase } from './test/mysql-database.mjs'
import { it, expect } from 'vitest'
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { createKnowledgeBaseProjectStore, migrateKnowledgeBaseProjects } from '../server/knowledge-base-project-store.mjs'
import { migrateProjectOperations, createProjectOperationStore, createProjectOperations } from '../server/knowledge-base-project-operations.mjs'

it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('persists revisions, rollback and identity in an isolated MySQL database', async () => {
  if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
  const options = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const database = testDatabase('kb_project_test')
  const admin = await mysql.createConnection(options)
  let pool
  try {
    await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`)
    pool = mysql.createPool({ ...options, database, connectionLimit: 3 })
    await migrateKnowledgeBaseProjects(pool)
    await migrateKnowledgeBaseProjects(pool)
    const store = createKnowledgeBaseProjectStore(pool), p = await store.create({ name: '项目 A' })
    await pool.end()
    pool = mysql.createPool({ ...options, database, connectionLimit: 3 })
    const persisted = createKnowledgeBaseProjectStore(pool)
    Object.assign(store, persisted)
    const library = await persisted.create({ name: '共享库', client: '客户' })
    const consumer = await persisted.create({ name: '使用方', client: '客户' })
    const personal = await persisted.create({ name: '个人库', client: '个人空间' })
    await expect(persisted.bind({spaceId: personal.id, projectId: consumer.id, expectedRevision: 0})).rejects.toMatchObject({statusCode: 403})
    const edits = await Promise.allSettled([1, 2].map(() => persisted.bind({
      spaceId: library.id, projectIds: [library.id, consumer.id], expectedRevision: 0,
    })))
    expect(edits.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    const reopened = createKnowledgeBaseProjectStore(pool)
    expect(new Set((await reopened.snapshot()).bindings.find(b => b.spaceId === library.id).projectIds)).toEqual(new Set([library.id, consumer.id]))
    await reopened.remove(consumer.id, consumer.revision)
    expect((await store.snapshot()).bindings.find(b => b.spaceId === library.id)).toMatchObject({projectIds:[library.id], revision:2})
    const tagged = await persisted.create({ name: '项目 标签', client: '示例咖啡', industry: '咖啡' })
    expect(await persisted.get(tagged.id)).toMatchObject({ client: '示例咖啡', industry: '咖啡' })
    expect(await persisted.update(tagged.id, { client: '', expectedRevision: tagged.revision })).toMatchObject({ client: '', industry: '咖啡' })
    await store.remove(p.id, p.revision)
    expect((await store.create({ name: '项目 A' })).id).not.toBe(p.id)
    const r = await store.create({ name: '共享项目 C' })
    // 项目上下级: the link and its requests persist, and deleting a parent releases what was filed under it.
    const top = await store.create({ name: '上级项目', client: '客户' }), sub = await store.create({ name: '下级项目', client: '客户' })
    const asked = await store.requestParent({ childId: sub.id, parentId: top.id, by: { id: 'u1', name: '甲' }, reason: '同一个客户' })
    expect((await createKnowledgeBaseProjectStore(pool).listParentRequests({ status: 'pending' })).map(item => item.id)).toEqual([asked.id])
    await expect(store.requestParent({ childId: sub.id, parentId: top.id, by: { id: 'u1', name: '甲' } })).rejects.toMatchObject({ statusCode: 409 })
    await store.decideParentRequest(asked.id, { status: 'approved', by: { id: 'u2', name: '乙' } })
    expect((await createKnowledgeBaseProjectStore(pool).parentOf(sub.id)).id).toBe(top.id)
    expect(await createKnowledgeBaseProjectStore(pool).getParentRequest(asked.id)).toMatchObject({ status: 'approved', decidedBy: 'u2', childName: '下级项目', parentName: '上级项目' })
    await expect(store.setParent(top.id, r.id)).rejects.toMatchObject({ statusCode: 409 })
    await store.remove(top.id, (await store.get(top.id)).revision)
    expect((await createKnowledgeBaseProjectStore(pool).get(sub.id)).parentId).toBeNull()
    await migrateProjectOperations(pool);await migrateProjectOperations(pool)
    const operationStore=createProjectOperationStore(pool),operations=createProjectOperations(operationStore)
    let writes=0
    const request={scope:'kbproject:p:identity',key:'request-12345678',kind:'ov-add',spaceId:'a',body:{content:'private body'}}
    const result=await operations.execute(request,async mark=>{writes++;await mark('created',{openviking:{resourceUri:'viking://resources/a/n'}});throw new Error('unknown')})
    expect(result).toMatchObject({state:'partial',result:{openviking:{resourceUri:'viking://resources/a/n'}}})
    const replay=await createProjectOperations(createProjectOperationStore(pool)).execute(request,async()=>{writes++})
    expect(replay).toMatchObject({replayed:true,state:'partial'});expect(writes).toBe(1)
    const [rows]=await pool.query('SELECT * FROM kb_project_operations');expect(JSON.stringify(rows)).not.toContain('private body')
    await pool.query("UPDATE kb_project_operations SET state='running', result_json=NULL")
    await operationStore.recover();expect(await operations.get(request.scope,result.id)).toMatchObject({state:'unknown'})
  } finally {
    await pool?.end()
    // Only the freshly generated, exclusively test-owned database is removed.
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``)
    await admin.end()
  }
  // Idle this takes about three seconds, most of it the first migration making the tables. In the CI job the other
  // files make theirs at the same moment; on a busy build machine it took 8 to 15 seconds and was cut off at the 15 it
  // had (11-27). Sixty seconds, as identity-store gives its tests that make their own database.
}, 60_000)
