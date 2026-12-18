// @vitest-environment node
// The dictionaries' consistency check (scripts/i18n-check.mjs, docs/i18n.md): the repository passes it, and it finds
// each kind of mistake it is there to find.
import { afterAll, expect, test } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ALLOWLIST_KINDS, SCANS, checkLiterals, checkSet, checkSkillBodies, discoverSets, fileLiterals, literalFiles, markupLiterals, prefixOf,
  pythonLiterals, runCheck, sameCommand, scriptLiterals, shadowedNames, skillOutline,
} from '../scripts/i18n-check.mjs'

const REPO = fileURLToPath(new URL('..', import.meta.url))

test('the repository\'s dictionaries pass: both languages the same keys and placeholders, nothing empty, every named key there', () => {
  const { sets, skill, problems } = runCheck()
  expect(problems).toEqual([])
  const server = sets.find(set => set.dir === 'server/i18n/locales')
  expect(server).toMatchObject({ layout: 'namespaces' })
  expect(server.keys).toBeGreaterThan(400)
  expect(server.codes).toBeGreaterThan(50)
  // The Skill's Python words, and its two bodies, are checked as well.
  expect(sets.find(set => set.dir === 'server/skill-assets/locales')).toMatchObject({ layout: 'files' })
  expect(SCANS.some(scan => scan.set === 'server/skill-assets/locales' && scan.extensions.includes('.py'))).toBe(true)
  expect(skill).toEqual({ dir: 'server/skill-assets/skill', files: 2 })
  // The management page's own set, with its code checked too (its line in SCANS).
  const admin = sets.find(set => set.dir === 'src/admin/i18n/locales')
  expect(admin).toMatchObject({ layout: 'namespaces', codes: 0 })
  expect(admin.keys).toBeGreaterThan(600)
  expect(SCANS).toContainEqual({ set: 'src/admin/i18n/locales', sources: ['src/admin'], extensions: ['.vue', '.ts'] })
})

const roots = []
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }) })
/** A little repository: `files` maps a path to its text (an object is written as JSON). */
function repo(files) {
  const root = mkdtempSync(join(tmpdir(), 'dazi-i18n-check-'))
  roots.push(root)
  const base = {
    'server/skill-assets/home.html': '<html><body><script nonce="__NONCE__">\nvar I18N = __I18N_RUNTIME__; var t = I18N.t;\n</script></body></html>',
    'server/panel-page/page.html': '<html><body><script nonce="__NONCE__">\n(() => { const I18N = __I18N_RUNTIME__; const { t, fmt } = I18N })()\n</script></body></html>',
    'server/i18n/locales/zh-CN/demo.json': { 'demo.ok': '好' },
    'server/i18n/locales/en/demo.json': { 'demo.ok': 'OK' },
  }
  const sources = { ...base, ...files }
  const panel = 'server/panel-page/page.html'
  const [head, ...lines] = sources[panel].split('\n')
  sources[panel] = '<style>\n__PANEL_CSS__\n</style>\n' + head + '\n__PANEL_JS__\n</script></body></html>\n'
  sources['server/panel-page/css/010-test.css'] = '\n'
  sources['server/panel-page/js/010-test.js'] = lines.join('\n').split('</script>')[0] + '\n'
  for (const [path, text] of Object.entries(sources)) {
    if (text === null) continue
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), typeof text === 'string' ? text : JSON.stringify(text))
  }
  return root
}

test('a key prefix comes from the file name, a dash read as a dot', () => {
  expect(prefixOf('auth.json')).toBe('auth.')
  expect(prefixOf('panel-a.json')).toBe('panel.a.')
})

test('it finds sets by their layout: namespace files, or one file per language', () => {
  const root = repo({ 'src/admin/i18n/locales/zh-CN/users.json': { 'users.title': '用户' }, 'src/admin/i18n/locales/en/users.json': { 'users.title': 'Users' },
    'server/skill-assets/locales/zh-CN.json': { 'cli.help': '帮助' }, 'server/skill-assets/locales/en.json': { 'cli.help': 'Help' } })
  expect(discoverSets(root).map(set => [set.dir.slice(root.length + 1).replaceAll('\\', '/'), set.layout]).sort()).toEqual([
    ['server/i18n/locales', 'namespaces'], ['server/skill-assets/locales', 'files'], ['src/admin/i18n/locales', 'namespaces']])
  expect(runCheck(root).problems).toEqual([])
})

test('it reports a key in one language only, an empty value, different placeholders and a missing plural form', () => {
  const root = repo({
    'server/i18n/locales/zh-CN/demo.json': { 'demo.ok': '好', 'demo.only': '只有中文', 'demo.empty': ' ', 'demo.hello': '你好 {name}', 'demo.files.one': '{count} 个' },
    'server/i18n/locales/en/demo.json': { 'demo.ok': 'OK', 'demo.empty': 'Empty', 'demo.hello': 'Hello {who}', 'demo.files.one': '{count} file' },
  })
  const { problems } = runCheck(root)
  expect(problems).toEqual(expect.arrayContaining([
    'server/i18n/locales/demo.json: demo.only is in zh-CN only',
    'server/i18n/locales/demo.json: demo.empty is empty in zh-CN',
    'server/i18n/locales/demo.json: demo.hello has placeholders {name} in zh-CN but {who} in en',
    'server/i18n/locales/demo.json: demo.files.one has no demo.files.other',
  ]))
})

test('it reports a file in one language only, a key outside its file\'s prefix, a key in two files and an error code given twice', () => {
  const root = repo({
    'server/i18n/locales/zh-CN/demo.json': { 'demo.ok': '好', 'other.key': '错位', 'demo.error.TWICE': '一' },
    'server/i18n/locales/en/demo.json': { 'demo.ok': 'OK', 'other.key': 'misplaced', 'demo.error.TWICE': 'one' },
    'server/i18n/locales/zh-CN/demo-b.json': { 'demo.b.x': '乙', 'demo.b.error.TWICE': '二' },
    'server/i18n/locales/en/demo-b.json': { 'demo.b.x': 'B', 'demo.b.error.TWICE': 'two' },
    'server/i18n/locales/zh-CN/lonely.json': { 'lonely.x': '孤' },
  })
  const { problems } = checkSet({ dir: join(root, 'server/i18n/locales'), layout: 'namespaces' }, root)
  expect(problems).toEqual(expect.arrayContaining([
    'server/i18n/locales: zh-CN/lonely.json has no en/lonely.json',
    'server/i18n/locales/demo.json: other.key does not start with demo.',
    'server/i18n/locales: error code TWICE is defined as both demo.b.error.TWICE and demo.error.TWICE',
  ]))
})

test('it reports an appError code no dictionary has, a key the code names that is not there, and a page that hides t', () => {
  const root = repo({
    'server/i18n/locales/zh-CN/demo.json': { 'demo.ok': '好', 'demo.error.KNOWN': '知道' },
    'server/i18n/locales/en/demo.json': { 'demo.ok': 'OK', 'demo.error.KNOWN': 'Known' },
    'server/routes.mjs': "throw appError('KNOWN', 400)\nthrow appError('UNKNOWN_ONE')\nconst x = t(locale, 'demo.missing')\nconst y = t(locale, 'demo.ok')\nconst prefix = 'demo.dynamic.' + name",
    'server/panel-page/page.html': '<html><body><b data-i18n="demo.absent"></b><script nonce="__NONCE__">\n(() => { const I18N = __I18N_RUNTIME__; const { t, fmt } = I18N; const list = [1].map(t => t + 1) })()\n</script></body></html>',
  })
  const { problems } = runCheck(root)
  expect(problems).toEqual(expect.arrayContaining([
    "server/routes.mjs: appError('UNKNOWN_ONE') has no <namespace>.error.UNKNOWN_ONE in server/i18n/locales",
    'server/routes.mjs: demo.missing is not in the dictionaries',
    'server/panel-page/page.html: demo.absent is not in the dictionaries',
  ]))
  expect(problems.some(problem => problem.startsWith('server/panel-page/page.html: the script declares its own t'))).toBe(true)
  expect(problems.join('\n')).not.toMatch(/KNOWN'\)|demo\.ok|demo\.dynamic/)
})

test('a log event named like a key is not taken for one; the same words in a call still are', () => {
  const root = repo({ 'server/routes.mjs': "console.info(JSON.stringify({ event: 'demo.login.ticket', userId }))\nconst said = t(locale, 'demo.login.ticket')" })
  expect(runCheck(root).problems).toEqual(['server/routes.mjs: demo.login.ticket is not in the dictionaries'])
  const logOnly = repo({ 'server/routes.mjs': "log({ event: \"demo.sync.done\" })\nconsole.info(JSON.stringify({ event:'demo.sync.failed' }))" })
  expect(runCheck(logOnly).problems).toEqual([])
})

test('a set with a line in SCANS has the keys its code names checked too; without one, only its dictionaries are', () => {
  const root = repo({
    'src/admin/i18n/locales/zh-CN/users.json': { 'users.title': '用户' }, 'src/admin/i18n/locales/en/users.json': { 'users.title': 'Users' },
    'src/admin/UsersPage.vue': "<template><h1>{{ $t('users.title') }}</h1><p>{{ $t('users.missing') }}</p></template>",
  })
  // SCANS has the management page's line since it moved to its own dictionaries; without that line, only its dictionaries are checked.
  const without = SCANS.filter(scan => scan.set !== 'src/admin/i18n/locales')
  expect(runCheck(root, { scans: without }).problems).toEqual([])
  const scans = [...without, { set: 'src/admin/i18n/locales', sources: ['src/admin'], extensions: ['.vue', '.ts'] }]
  expect(runCheck(root, { scans }).problems).toEqual(['src/admin/UsersPage.vue: users.missing is not in the dictionaries'])
  expect(runCheck(root).problems).toEqual(['src/admin/UsersPage.vue: users.missing is not in the dictionaries'])
  expect(runCheck(root, { scans: [...scans, { set: 'src/nowhere/locales', sources: ['src'], extensions: ['.ts'] }] }).problems).toContain('src/nowhere/locales: not found')
})

test('the Skill\'s Python names keys of its own set: a missing one is reported, a log file named like a key is not', () => {
  const python = "from dazi_i18n import t\nprint(t('cli.ok'))\nprint(t('cli.nope', name=x))\nlog = home() / 'cli.log'\nold = 'cli.log.1'\nmore = 'hooks.log'\nprint(t('cli.dyn.' + kind))\n"
  const root = repo({
    'server/skill-assets/dazi_i18n.py': '# the module\n',
    'server/skill-assets/locales/zh-CN.json': { 'cli.ok': '好', 'cli.dyn.a': '甲', 'hooks.x': '钩' },
    'server/skill-assets/locales/en.json': { 'cli.ok': 'OK', 'cli.dyn.a': 'A', 'hooks.x': 'Hook' },
    'server/skill-assets/dazi.py': python,
  })
  const { problems, unused } = runCheck(root)
  expect(problems).toEqual(['server/skill-assets/dazi.py: cli.nope is not in the dictionaries'])
  // A key under a prefix the code builds on is reached through it; the rest nothing names is listed for information.
  expect(unused).toContain('hooks.x')
  for (const key of ['cli.ok', 'cli.dyn.a']) expect(unused).not.toContain(key)
  // Where the Skill has its words module, its dictionaries have to be there too.
  const bare = repo({ 'server/skill-assets/dazi_i18n.py': '# the module\n', 'server/skill-assets/dazi.py': python })
  expect(runCheck(bare).problems).toContain('server/skill-assets/locales: not found')
})

test('the two Skill bodies: the same files, headings, placeholders and command lines in both languages', () => {
  const zh = '# {{TITLE}}\n\n{{GENERIC_RULES}}说明 {{IDENTITY}}\n\n## 第一节\n\n```bash\n# 整行注释不算命令\npython scripts/dazi.py start          # 首次自检\npython scripts/dazi.py add 张三 --role 只读\n```\n\n### 小节\n\n- {{CREDENTIAL}}\n'
  const en = '# {{TITLE}}\n\n{{GENERIC_RULES}}Words {{IDENTITY}}\n\n## Section one\n\n```bash\n# a whole-line comment is no command\npython scripts/dazi.py start   # first-time check\npython scripts/dazi.py add 张三 --role 只读\n```\n\n### A subsection\n\n- {{CREDENTIAL}}\n'
  expect(skillOutline(zh)).toEqual({
    headings: [{ level: 1, text: '{{TITLE}}' }, { level: 2, text: '第一节' }, { level: 3, text: '小节' }],
    commands: ['python scripts/dazi.py start', 'python scripts/dazi.py add 张三 --role 只读'],
    placeholders: { TITLE: 1, GENERIC_RULES: 1, IDENTITY: 1, CREDENTIAL: 1 },
  })
  const bodies = files => { const root = repo(files); return [join(root, 'server/skill-assets/skill'), root] }
  expect(checkSkillBodies(...bodies({ 'server/skill-assets/skill/zh-CN/project.md': zh, 'server/skill-assets/skill/en/project.md': en }))).toEqual([])
  // A heading dropped in translation.
  const dropped = checkSkillBodies(...bodies({ 'server/skill-assets/skill/zh-CN/project.md': zh, 'server/skill-assets/skill/en/project.md': en.replace('### A subsection\n\n', '') }))
  expect(dropped).toEqual(['server/skill-assets/skill/project.md: 3 headings in zh-CN but 2 in en; they differ from heading 3 (zh-CN: ### 小节; en: none)'])
  // A command line changed, and a placeholder lost.
  const changed = checkSkillBodies(...bodies({ 'server/skill-assets/skill/zh-CN/project.md': zh, 'server/skill-assets/skill/en/project.md': en.replace('add 张三 --role 只读', 'add Dana --role viewer').replace('- {{CREDENTIAL}}', '- The credential.') }))
  expect(changed).toEqual([
    'server/skill-assets/skill/project.md: placeholders {CREDENTIAL×1, GENERIC_RULES×1, IDENTITY×1, TITLE×1} in zh-CN but {GENERIC_RULES×1, IDENTITY×1, TITLE×1} in en',
    'server/skill-assets/skill/project.md: the code blocks\' command lines differ (2 in zh-CN, 2 in en): only in zh-CN: python scripts/dazi.py add 张三 --role 只读 | only in en: python scripts/dazi.py add Dana --role viewer',
  ])
  // A body in one language only.
  expect(checkSkillBodies(...bodies({ 'server/skill-assets/skill/zh-CN/project.md': zh, 'server/skill-assets/skill/en/project.md': en, 'server/skill-assets/skill/zh-CN/generic.md': '## 只有中文\n' })))
    .toEqual(['server/skill-assets/skill: zh-CN/generic.md has no en/generic.md'])
  // runCheck takes the bodies in: a repository whose English body lost a heading does not pass.
  const root = repo({ 'server/skill-assets/skill/zh-CN/project.md': zh, 'server/skill-assets/skill/en/project.md': en.replace('## Section one', 'Section one') })
  expect(runCheck(root).problems).toEqual([expect.stringMatching(/^server\/skill-assets\/skill\/project\.md: 3 headings in zh-CN but 2 in en/)])
})

test('a log line\'s event name is not taken for a key, however much it looks like one', () => {
  const root = repo({
    'server/routes.mjs': "console.info(JSON.stringify({ event: 'demo.login.ticket', userId }))\nconsole.info(JSON.stringify({ event:'demo.login.code' }))\nconst x = t(locale, 'demo.gone')",
  })
  expect(runCheck(root).problems).toEqual(['server/routes.mjs: demo.gone is not in the dictionaries'])
})

test('the pages may take t and fmt from I18N, and nothing else may be called that', () => {
  expect(shadowedNames('const I18N = make(); const { t, fmt } = I18N; var t2 = 1')).toEqual([])
  expect(shadowedNames('var I18N = x; var t = I18N.t, fmt = I18N.fmt;')).toEqual([])
  expect(shadowedNames('const go = (a, t) => t\nfor (const fmt of list) {}\nfunction t() {}').map(hit => hit.name)).toEqual(['t', 'fmt', 't'])
})

test('a SCANS line is said to point nowhere only where its code is there to be checked', () => {
  // A repository without the management page: its line has nothing to check.
  expect(runCheck(repo({})).problems).toEqual([])
  // The page's code without its dictionaries: the line points nowhere.
  expect(runCheck(repo({ 'src/admin/UsersPage.vue': "<template><h1>{{ t('users.title') }}</h1></template>" })).problems).toEqual(['src/admin/i18n/locales: not found'])
})

test('in the English Skill an example written in Chinese may be an English one; the command, its options and the words they take stay', () => {
  const py = 'python scripts/dazi.py'
  for (const [zh, en] of [
    [`${py} send 赵六 "周五前交一版竞品分析" --task`, `${py} send Sam "A competitor analysis by Friday" --task`],
    [`${py} conflict <编号> --pick new`, `${py} conflict <id> --pick new`],
    [`${py} read "<检索返回的精确URI>"`, `${py} read "<exact URI from search>"`],
    [`${py} search "审核口径" --tag type=规范 --tag 产品=标准版`, `${py} search "review guidelines" --tag type=规范 --tag 产品=Standard`],
    [`${py} new-project 示例咖啡双十一 --client "示例咖啡" --owner "李四"`, `${py} new-project "Maple Coffee Singles Day" --client "Maple Coffee" --owner "Lee"`],
    [`${py} add 张三 --role 只读`, `${py} add Dana --role 只读`],
  ]) expect(sameCommand(zh, en), en).toBe(true)
  for (const [zh, en] of [
    [`${py} add 张三 --role 只读`, `${py} add Dana --role viewer`],                 // the word an option takes
    [`${py} import - --type 决策`, `${py} import - --type decision`],
    [`${py} search "x" --tag type=规范`, `${py} search "x" --tag type=standard`],   // a taxonomy value
    [`${py} search "x" --tag 产品=标准版`, `${py} search "x" --tag product=Standard`], // a key
    [`${py} send 赵六 "收到"`, `${py} send Sam "Got it" --task`],                     // a word more
    [`${py} conflict <编号> --pick new`, `${py} conflict <id> --choose new`],          // an option
    [`${py} search "x" --limit 20`, `${py} search "x" --limit 10`],                    // nothing Chinese there to stand in for
    [`${py} new-project 示例咖啡 --client 示例咖啡`, `${py} new-project Maple --client Maple`], // a bare word given to an option
  ]) expect(sameCommand(zh, en), en).toBe(false)
  // The bodies are compared that way: English examples pass, a changed option word does not.
  const zh = '# {{TITLE}}\n\n{{GENERIC_RULES}}{{IDENTITY}}\n\n- {{CREDENTIAL}}\n\n```bash\npython scripts/dazi.py add 张三 --role 只读   # 加人\npython scripts/dazi.py send 赵六 "日报做完了"\n```\n'
  const en = zh.replace('add 张三 --role 只读   # 加人', 'add Dana --role 只读   # add someone').replace('send 赵六 "日报做完了"', 'send Sam "The daily report is done"')
  const root = repo({ 'server/skill-assets/skill/zh-CN/project.md': zh, 'server/skill-assets/skill/en/project.md': en })
  expect(checkSkillBodies(join(root, 'server/skill-assets/skill'), root)).toEqual([])
  const changed = repo({ 'server/skill-assets/skill/zh-CN/project.md': zh, 'server/skill-assets/skill/en/project.md': en.replace('--role 只读', '--role viewer') })
  expect(checkSkillBodies(join(changed, 'server/skill-assets/skill'), changed)).toEqual(['server/skill-assets/skill/project.md: the code blocks\' command lines differ (2 in zh-CN, 2 in en): only in zh-CN: python scripts/dazi.py add 张三 --role 只读 | only in en: python scripts/dazi.py add Dana --role viewer'])
})

// ---- Chinese written into the code (scripts/i18n-allowlist.json) ----

test('the repository\'s Chinese in the code is all in the dictionaries or on the allowlist, each entry with its kind and a reason', () => {
  const { literals, problems } = runCheck()
  expect(problems).toEqual([])
  expect(literals.literals).toBeGreaterThan(0)
  expect(literals.entries).toBeGreaterThan(0)
  expect(Object.keys(literals.kinds).every(kind => Object.hasOwn(ALLOWLIST_KINDS, kind))).toBe(true)
  // What is read: both pages, the management page's code without its tests, the Skill's Python beside it.
  const read = literalFiles(REPO).map(file => relative(REPO, file).replaceAll('\\', '/'))
  expect(read).toEqual(expect.arrayContaining(['server/panel-page/page.html', 'server/skill-assets/home.html', 'server/skill-assets/dazi.py',
    'server/skill-assets/dazi_hooks.py', 'src/admin/components/LanguageSwitch.vue', 'src/admin/i18n/runtime.ts']))
  expect(read.filter(file => /\.test\.ts$|test-setup\.ts$|[\\/]locales[\\/]/.test(file))).toEqual([])
  expect(literals.files).toBe(read.length)
})

test('in a script: strings, the parts of a template, regular expressions and names are read, with the calls they sit in; comments are not', () => {
  expect(scriptLiterals([
    '// 注释里的中文不算',
    "const said = '中文'",
    'log(`前${x}后`, other)',
    'const rule = /背景/u',
    'const kinds = { 规范: 1 }',
    "/* 块注释 */ const ok = 'plain English'",
  ].join('\n'))).toEqual([
    { text: '中文', line: 2, calls: [] },
    { text: '前', line: 3, calls: ['log'] },
    { text: '后', line: 3, calls: ['log'] },
    { text: '/背景/u', line: 4, calls: [] },
    { text: '规范', line: 5, calls: [] },
  ])
  // Every call around it is named, innermost first, a method by its own name.
  expect(scriptLiterals("el('p', { text: String(x || '兜底').slice(0, 9) })")).toEqual([{ text: '兜底', line: 1, calls: ['String', 'slice', 'el'] }])
})

test('in Python: comments and docstrings only explain the code; every other string is read, with the calls it sits in', () => {
  expect(pythonLiterals([
    'def f():',
    '    """说明文字，不算"""',
    '    # 注释',
    "    log(f'日志 {x}')",
    "    x = '值'",
    "    '单独一行的字符串'",
    "    y = ('续行'",
    "         '第二段')",
    '    z = """多行',
    '文字"""',
    "    w = r'\\1[已隐藏]'",
    "    v = 'plain'",
  ].join('\n'))).toEqual([
    { text: '日志 {x}', line: 4, calls: ['log'] },
    { text: '值', line: 5, calls: [] },
    // Inside brackets a string on a line of its own is part of the expression, not a docstring.
    { text: '续行', line: 7, calls: [] },
    { text: '第二段', line: 8, calls: [] },
    { text: '多行\n文字', line: 9, calls: [] },
    { text: '\\1[已隐藏]', line: 11, calls: [] },
  ])
  expect(pythonLiterals("raise ValueError(t('cli.x'), '补充')\nif ('值' in s):\n    pass\n").map(hit => [hit.text, hit.calls])).toEqual([['补充', ['ValueError']], ['值', []]])
})

test('in a page: text says the elements it is inside, attributes, scripts and styles are read, comments are not; a component\'s template gives the words of its code', () => {
  expect(markupLiterals([
    '<!-- 注释 -->',
    '<div id="box" class="card wide"><p>正文<b>粗体</b></p></div>',
    '<img alt="图片说明" src="a.png">',
    '<span title="提示">x</span>后面',
    '<script>const said = "脚本里"</script>',
    "<style>.x::before { content: '样式里' }</style>",
  ].join('\n'))).toEqual([
    { text: '正文', line: 2, within: ['#box', '.card', '.wide'] },
    { text: '粗体', line: 2, within: ['#box', '.card', '.wide'] },
    { text: '图片说明', line: 3, attribute: 'alt' },
    { text: '提示', line: 4, attribute: 'title' },
    { text: '后面', line: 4, within: [] },
    { text: '脚本里', line: 5, calls: [] },
    { text: '样式里', line: 6 },
  ])
  expect(fileLiterals([
    '<template>',
    '  <div class="tags">',
    "    <el-tag v-if=\"tagValue(tags, '来源人')\">{{ t('notes.source', { name: tagValue(tags, '来源人') }) }}</el-tag>",
    '    <p>模板里的字</p>',
    '    <!-- 模板注释 -->',
    "    <el-button :title=\"x ? '是' : 'no'\">{{ t('ok') }}</el-button>",
    '  </div>',
    '</template>',
    '<script setup lang="ts">',
    "const KINDS = ['会议纪要']",
    '// 脚本注释',
    '</script>',
  ].join('\n'), 'src/admin/Demo.vue')).toEqual([
    { text: '来源人', line: 3 },
    { text: '来源人', line: 3, within: ['.tags'] },
    { text: '模板里的字', line: 4, within: ['.tags'] },
    { text: '是', line: 6 },
    { text: '会议纪要', line: 10, calls: [] },
  ])
})

test('the allowlist takes in a literal by its words and where it sits; an entry needs a kind and a reason, and one nothing needs any more is reported', () => {
  const root = repo({
    'server/panel-page/page.html': [
      '<html><body><div id="art" aria-hidden="true">字</div><script nonce="__NONCE__">',
      '(() => { const I18N = __I18N_RUNTIME__; const { t, fmt } = I18N',
      '  const head = /^【决策】/',
      "  noteDiagnosticEvent({ error: '日志' })",
      "  const shown = '新的话'",
      '})()',
      '</script></body></html>',
    ].join('\n'),
  })
  const problemsWith = allowlist => checkLiterals(root, { allowlist }).problems
  const unlisted = (line, text) => `server/panel-page/page.html:${line}: Chinese in the code, ${JSON.stringify(text)}: put the words in the dictionaries and call t(), or, if a program reads it, add it to scripts/i18n-allowlist.json with the reason`
  expect(problemsWith({})).toEqual([unlisted(4, '字'), unlisted(6, '/^【决策】/'), unlisted(7, '日志'), unlisted(8, '新的话')])
  const good = [
    { within: '#art', kind: 'decoration', why: 'A picture drawn with a character.' },
    { match: '/\\^【决策】/', kind: 'marker', why: 'The head the server writes.' },
    { call: 'noteDiagnosticEvent', kind: 'log', why: 'A diagnostic record.' },
  ]
  expect(problemsWith({ 'server/panel-page/page.html': good })).toEqual([unlisted(8, '新的话')])
  expect(checkLiterals(root, { allowlist: { 'server/panel-page/page.html': [...good, { text: '新的话', kind: 'name', why: 'Said as it is.' }] } }))
    .toEqual({ problems: [], files: 2, literals: 4, entries: 4, kinds: { decoration: 1, marker: 1, log: 1, name: 1 } })
  // Words and place both hold: the same words elsewhere, or other words in the same place, are not taken in.
  expect(problemsWith({ 'server/panel-page/page.html': [...good, { text: '新的话', call: 'noteDiagnosticEvent', kind: 'log', why: 'x' }] }))
    .toEqual([unlisted(8, '新的话'), 'scripts/i18n-allowlist.json: server/panel-page/page.html entry 4 ("新的话") takes in nothing any more; remove it'])
  expect(problemsWith({ 'server/panel-page/page.html': [...good, { match: '新的', kind: 'name', why: 'x' }] }))
    .toEqual([unlisted(8, '新的话'), 'scripts/i18n-allowlist.json: server/panel-page/page.html entry 4 takes in nothing any more; remove it'])
  // An entry without its reason, with a kind not on the list, with a pattern that is none, with neither words nor place, and a file not read.
  const bad = problemsWith({
    'server/panel-page/page.html': [
      { within: '#art', kind: 'decoration' },
      { text: '/^【决策】/', kind: 'words', why: 'x' },
      { match: '(', call: 'noteDiagnosticEvent', kind: 'log', why: 'x' },
      { kind: 'name', why: 'Everything.' },
    ],
    'server/elsewhere.mjs': [],
    '$about': 'A note, not a file.',
  })
  expect(bad).toEqual(expect.arrayContaining([
    'scripts/i18n-allowlist.json: server/panel-page/page.html entry 1: has no reason (why)',
    `scripts/i18n-allowlist.json: server/panel-page/page.html entry 2 ("/^【决策】/"): kind must be one of ${Object.keys(ALLOWLIST_KINDS).join(', ')}`,
    'scripts/i18n-allowlist.json: server/panel-page/page.html entry 3 (in noteDiagnosticEvent()): match is not a regular expression',
    'scripts/i18n-allowlist.json: server/panel-page/page.html entry 4: says neither the words (text, match) nor where they are (call, within)',
    'scripts/i18n-allowlist.json: server/elsewhere.mjs is not one of the files the check reads',
  ]))
  expect(bad.join('\n')).not.toMatch(/\$about/)
  // The file itself has to be JSON.
  const broken = repo({ 'scripts/i18n-allowlist.json': '{ not json' })
  expect(checkLiterals(broken).problems).toEqual([expect.stringMatching(/^scripts\/i18n-allowlist\.json: not valid JSON/)])
})

test('a new Chinese word in a page, the management page or the Skill\'s Python fails the check until it is in the dictionaries or listed; tests and dictionaries are not read', () => {
  const files = {
    'src/admin/i18n/locales/zh-CN/demo.json': { 'demo.title': '标题' }, 'src/admin/i18n/locales/en/demo.json': { 'demo.title': 'Title' },
    'src/admin/DemoPage.vue': "<template>\n<h1>{{ t('demo.title') }}</h1>\n<p>新加的一句</p>\n</template>",
    'src/admin/DemoPage.test.ts': "expect(text).toContain('测试里的中文')",
    'src/admin/test-setup.ts': "export const sample = '测试数据'",
    'server/skill-assets/dazi.py': "print('命令行里的一句')\n",
    'server/skill-assets/tests/helper.py': "x = '下一层的不读'\n",
  }
  const { problems, literals } = runCheck(repo(files))
  expect(problems).toEqual([
    expect.stringMatching(/^server\/skill-assets\/dazi\.py:1: Chinese in the code, "命令行里的一句"/),
    expect.stringMatching(/^src\/admin\/DemoPage\.vue:3: Chinese in the code, "新加的一句"/),
  ])
  expect(literals).toMatchObject({ literals: 2, entries: 0, kinds: {} })
  // In the dictionaries instead, it passes; listed with its reason, so does what a program reads.
  const fixed = repo({ ...files,
    'src/admin/DemoPage.vue': "<template>\n<h1>{{ t('demo.title') }}</h1>\n<p>{{ t('demo.title') }}</p>\n</template>",
    'scripts/i18n-allowlist.json': { 'server/skill-assets/dazi.py': [{ call: 'print', kind: 'log', why: 'A line of a log.' }] },
  })
  expect(runCheck(fixed)).toMatchObject({ problems: [], literals: { literals: 1, entries: 1, kinds: { log: 1 } } })
})