// @vitest-environment node
import { expect, test } from 'vitest'
import { AVATARS, createAgentProfiles, createMemoryAgentProfileStore } from '../server/agent-profiles.mjs'
import { errorMessage } from '../server/i18n/index.mjs'
// The name of an agent nobody named is said in the language of whoever reads it: these tests read Chinese unless they say.
const zh = { locale: 'zh-CN' }

function setup() {
  let clock = Date.parse('2026-11-16T03:00:00Z')
  const users = [{ id: 'wang', name: '王小明' }, { id: 'li', name: '李小安' }, { id: 'lai', name: '赖小南' }, { id: 'new', name: '新人' }, { id: 'gone', name: '离职', disabled: true }]
  const identity = { listUsers: async () => users.filter(u => u.id !== 'lai'), getUser: async id => users.find(u => u.id === id) ?? null }
  const org = {
    listDepartments: async () => [{ id: 'ai', name: 'AI 解决方案', parentId: null }, { id: 'tech', name: '技术', parentId: 'ai' }, { id: 'empty', name: '空部门', parentId: null }],
    allDepartmentMembers: async () => [{ departmentId: 'tech', userId: 'wang', role: 'owner' }, { departmentId: 'tech', userId: 'lai', role: 'member' }, { departmentId: 'ai', userId: 'li', role: 'member' }, { departmentId: 'ai', userId: 'gone', role: 'member' }],
  }
  const store = createMemoryAgentProfileStore()
  const writes = []
  const see = store.see; store.see = async (...args) => { writes.push(args.slice(0, 2).join('|')); return see(...args) }
  const agents = createAgentProfiles({ store, identity, org, agents: ['claude', 'codex', 'dsh', 'antigravity'], now: () => clock })
  return { agents, users, writes, advance: ms => { clock += ms } }
}

test('everyone has a card before they set anything; naming the agent, picking its face and saying what it is for change it', async () => {
  const { agents, users } = setup()
  const wang = users[0]
  const fresh = await agents.mine(wang, zh)
  expect(fresh).toMatchObject({ name: '王小明的 Agent', bio: '', custom: false, clients: [] })
  // The face is picked from the id, so it is the same every time and one of those on offer.
  expect(AVATARS).toContain(fresh.avatar)
  expect((await agents.mine(wang, zh)).avatar).toBe(fresh.avatar)
  expect(await agents.save(wang, { name: '  小明的  搭子 ', avatar: 'strategist', bio: '搭伙、示例服务的事找我' }, zh)).toMatchObject({ name: '小明的 搭子', avatar: 'strategist', bio: '搭伙、示例服务的事找我', custom: true })
  // What is left out stays as it was.
  expect(await agents.save(wang, { bio: '' }, zh)).toMatchObject({ name: '小明的 搭子', avatar: 'strategist', bio: '' })
  await expect(agents.save(wang, { name: ' ' })).rejects.toMatchObject({ statusCode: 400, code: 'AGENT_NAME_INVALID' })
  await expect(agents.save(wang, { name: '字'.repeat(25) })).rejects.toMatchObject({ statusCode: 400 })
  await expect(agents.save(wang, { avatar: 'strategist-x' })).rejects.toMatchObject({ statusCode: 400 })
  await expect(agents.save(wang, { avatar: 'javascript:alert(1)' })).rejects.toMatchObject({ statusCode: 400 })
  await expect(agents.save(wang, { bio: '字'.repeat(81) })).rejects.toMatchObject({ statusCode: 400 })
  expect((await agents.mine(wang)).name).toBe('小明的 搭子')
})

test('the clients a person is seen working in show on their card, for a month, and seeing them is written down sparingly', async () => {
  const { agents, users, writes, advance } = setup()
  const li = users[1]
  await agents.seen('li', 'Codex'); await agents.seen('li', 'codex'); await agents.seen('li', 'claude'); await agents.seen('li', 'gpt'); await agents.seen('li', '')
  expect(writes).toEqual(['li|codex', 'li|claude'])
  expect((await agents.mine(li)).clients).toEqual(['claude', 'codex'])
  advance(11 * 60_000); await agents.seen('li', 'codex')
  expect(writes).toHaveLength(3)
  // Not seen in Claude for over a month: it drops off the card; Codex, seen since, stays.
  advance(29 * 24 * 60 * 60_000); await agents.seen('li', 'codex'); advance(2 * 24 * 60 * 60_000)
  expect((await agents.mine(li)).clients).toEqual(['codex'])
})

test('the address book: the departments as they are kept, each with its people and their agents, and those in none at the end', async () => {
  const { agents, users, advance } = setup()
  await agents.save(users[1], { name: '小安的脑暴搭子', avatar: 'copywriter', bio: '方案、脑暴找我' })
  await agents.seen('wang', 'claude')
  const book = await agents.directory(zh)
  expect(book.departments.map(d => [d.id, d.parentId, d.members.map(m => m.name)])).toEqual([['ai', null, ['李小安']], ['tech', 'ai', ['王小明', '赖小南']], ['empty', null, []]])
  // Whoever runs the department comes first; a member found only through the department is there too; one who left is not.
  expect(book.departments[1].members[0]).toMatchObject({ id: 'wang', name: '王小明', role: 'owner', agent: { name: '王小明的 Agent', bio: '' }, clients: ['claude'] })
  expect(book.departments[0].members[0]).toEqual({ id: 'li', name: '李小安', role: 'member', agent: { name: '小安的脑暴搭子', avatar: 'copywriter', bio: '方案、脑暴找我', named: true }, clients: [] })
  expect(book.ungrouped.map(m => m.name)).toEqual(['新人'])
  // Gathered once a minute for everyone; a card just changed shows at once.
  await agents.seen('new', 'codex')
  expect((await agents.directory(zh)).ungrouped[0].clients).toEqual([])
  await agents.save(users[3], { name: '新人的 Agent' })
  expect((await agents.directory(zh)).ungrouped[0].clients).toEqual(['codex'])
  advance(61_000)
  expect((await agents.directory(zh)).departments).toHaveLength(3)
})

test('an agent nobody named is called after its person in the reader\'s language, also once its face or line was saved', async () => {
  const { agents, users } = setup()
  const [wang, li] = users
  // Read by someone else, in their language; read by the person themself, in their own (their choice, else English).
  expect((await agents.cards([wang], { locale: 'en' })).get('wang').name).toBe("王小明's agent")
  expect((await agents.cards([wang], zh)).get('wang').name).toBe('王小明的 Agent')
  expect((await agents.mine(wang)).name).toBe("王小明's agent")
  expect((await agents.mine({ ...wang, locale: 'zh-CN' })).name).toBe('王小明的 Agent')
  // Saving only a face or a line keeps no name of its own: the card still follows whoever reads it.
  expect(await agents.save(wang, { avatar: 'designer', bio: '找我画图' }, { locale: 'en' })).toMatchObject({ name: "王小明's agent", avatar: 'designer', bio: '找我画图', custom: true, named: false })
  expect((await agents.mine(wang, zh)).name).toBe('王小明的 Agent')
  expect((await agents.directory({ locale: 'en' })).departments[1].members[0].agent).toEqual({ name: "王小明's agent", avatar: 'designer', bio: '找我画图', named: false })
  expect((await agents.directory(zh)).departments[1].members[0].agent.name).toBe('王小明的 Agent')
  // A name given is the person's own, the same in every language.
  await agents.save(li, { name: '小安的脑暴搭子' })
  expect((await agents.cards([li], { locale: 'en' })).get('li')).toMatchObject({ name: '小安的脑暴搭子', named: true })
  // Refusals in either language, with the same code.
  const long = await agents.save(wang, { name: '字'.repeat(25) }).catch(error => error)
  expect(long).toMatchObject({ statusCode: 400, code: 'AGENT_NAME_INVALID' })
  expect(errorMessage(long, 'zh-CN')).toBe('Agent 的名字要 1–24 个字')
  expect(errorMessage(long, 'en')).toBe("An Agent's name must be 1–24 characters.")
  const reserved = await agents.save(wang, { name: '搭伙' }).catch(error => error)
  expect(reserved).toMatchObject({ statusCode: 400, code: 'NAME_RESERVED' })
  expect(errorMessage(reserved, 'zh-CN')).toBe('「搭伙」是系统保留的 Agent 名字，请换一个')
  expect(errorMessage(reserved, 'en')).toBe('“Potluck” is an Agent name the system keeps for itself. Please choose another.')
})

test('a picture of one\'s own: checked by its bytes, kept under a name from its content, usable only by whoever uploaded it', async () => {
  const { agents, users } = setup()
  const [wang, li] = users
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(20, 7)])
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20, 3)])
  const { avatar } = await agents.upload(wang, `data:image/webp;base64,${webp.toString('base64')}`)
  expect(avatar).toMatch(/^u-[0-9a-f]{24}$/)
  // Uploading alone changes nothing; saving the card with it does.
  expect((await agents.mine(wang)).avatar).not.toBe(avatar)
  expect(await agents.save(wang, { avatar })).toMatchObject({ avatar, custom: true })
  expect(await agents.picture(avatar)).toEqual({ mime: 'image/webp', image: webp })
  // The same picture again has the same name; someone else cannot put it on their card.
  expect((await agents.upload(wang, webp.toString('base64'))).avatar).toBe(avatar)
  await expect(agents.save(li, { avatar })).rejects.toMatchObject({ statusCode: 400 })
  await expect(agents.save(wang, { avatar: 'u-000000000000000000000000' })).rejects.toMatchObject({ statusCode: 400 })
  // Not a picture, too big, or not text at all: refused.
  for (const bad of [Buffer.from('<svg onload=alert(1)>').toString('base64'), Buffer.alloc(151 * 1024, 1).toString('base64'), '', 'not base64!', 42]) {
    await expect(agents.upload(wang, bad)).rejects.toMatchObject({ statusCode: 400 })
  }
  // A later upload, not yet saved, keeps the face in use; the one before it that was never used is let go.
  const second = (await agents.upload(wang, png.toString('base64'))).avatar
  const third = (await agents.upload(wang, Buffer.concat([png, Buffer.from([1])]).toString('base64'))).avatar
  expect(await agents.picture(avatar)).not.toBeNull()
  expect(await agents.picture(second)).toBeNull()
  expect((await agents.picture(third)).mime).toBe('image/png')
  expect(await agents.picture('../etc/passwd')).toBeNull()
})
