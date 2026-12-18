// @vitest-environment node
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { panelParts, readPanelHtml, readPanelHtmlSync } from '../server/panel-page.mjs'

const cli = resolve('scripts/panel-page.mjs')
const skeleton = '<style>\n__PANEL_CSS__\n</style>\n<script>\n__PANEL_JS__\n</script>\n'
const js = '  function first() {\n    return 1\n  }\n'
const css = 'a { content: "$&" }\n'
let cwd, root
const put = (path, data) => writeFileSync(join(root, path), data)
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' })

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'panel-test-'))
  root = join(cwd, 'server/panel-page')
  for (const type of ['css', 'js']) mkdirSync(join(root, type), { recursive: true })
  put('page.html', skeleton)
  put('css/a.css', css)
  put('js/b.js', '  first()\n')
  put('js/a.js', js)
  put('js/ignore.txt', 'invalid')
})
afterEach(() => rmSync(cwd, { recursive: true, force: true }))

test('按文件名拼接，保留替换字符和行号', async () => {
  const html = '<style>\n' + css + '</style>\n<script>\n' + js + '  first()\n</script>\n'
  expect(await readPanelHtml(root)).toBe(html)
  expect(readPanelHtmlSync(root)).toBe(html)
  expect(run('build').stdout).toBe(html)
  expect(panelParts(root).find(p => p.path === 'js/a.js')).toMatchObject({ start: 5, lines: 3 })
  expect(run('where', '9').stdout.trim()).toBe('server/panel-page/page.html:6')
})

test('缺文件时指出目录或文件', async () => {
  rmSync(join(root, 'css/a.css'))
  expect(() => readPanelHtmlSync(root)).toThrow(/css/)
  put('css/a.css', css)
  rmSync(join(root, 'page.html'))
  await expect(readPanelHtml(root)).rejects.toThrow(/page.html/)
})

test.each([
  ['page.html', skeleton.replace('__PANEL_JS__', ''), 'JS'],
  ['page.html', '__PANEL_CSS__\n' + skeleton, 'CSS'],
  ['js/a.js', js.trimEnd(), '换行'],
  ['css/a.css', '\n'.repeat(1501), '1500'],
  ['js/a.js', 'function (\n', '语法'],
  ['js/a.js', 'import x from "x"\n', 'import'],
  ['js/a.js', 'export const x = 1\n', 'export'],
  ['js/b.js', '  async function first() {}\n', '重名']
])('check 拒绝 $0 的错误 $2', (path, text, reason) => {
  put(path, text)
  const result = run('check')
  expect(result.status).toBe(1)
  expect(result.stderr).toContain(path)
  expect(result.stderr).toContain(reason)
})

test('真实面板通过检查', () => {
  execFileSync(process.execPath, [cli, 'check'])
})

test('split 改写后整页逐字相同，支持 CRLF 和重复开头', () => {
  put('js/a.js', '// common\n' + js)
  put('js/b.js', '// common\n  first()\n')
  const html = readPanelHtmlSync(root).replace('return 1', 'return 2').replaceAll('\n', '\r\n')
  writeFileSync(join(cwd, 'input'), html)
  expect(run('split', 'input').status).toBe(0)
  expect(readPanelHtmlSync(root)).toBe(html)
  expect(readFileSync(join(root, 'js/b.js'), 'utf8')).toBe('// common\r\n  first()\r\n')
})

test.each(['js/a.js', 'js/b.js', 'css/a.css'])('split 使 %s 变空时不写入', path => {
  const html = readPanelHtmlSync(root)
  const body = html.replace(readFileSync(join(root, path), 'utf8'), '')
  writeFileSync(join(cwd, 'input'), body.replace('<style>', '<style id="changed">'))
  const result = run('split', 'input')
  expect(result.status).toBe(1)
  expect(result.stderr).toContain(path)
  expect(result.stderr).toContain('为空')
  expect(readPanelHtmlSync(root)).toBe(html)
})

// 只在临时仓库构造历史，HEAD 直接指向对象，不需要切换分支。
function history(target, conflict = false) {
  const git = (args, input) => execFileSync('git', args, { cwd, input, encoding: 'utf8' }).trim()
  git(['init', '-q'])
  git(['config', 'core.autocrlf', 'false'])
  const snapshot = (parent, path = 'server/skill-assets') => {
    git(['add', '-A', '--', path])
    const tree = git(['write-tree'])
    const who = 'Fixture <fixture@example.org> 1700000000 +0000'
    return git(['hash-object', '-w', '-t', 'commit', '--stdin'],
      'tree ' + tree + '\n' + (parent ? 'parent ' + parent + '\n' : '') +
      'author ' + who + '\ncommitter ' + who + '\n\nfixture\n')
  }
  const html = readPanelHtmlSync(root)
  const old = join(cwd, 'server/skill-assets/panel.html')
  mkdirSync(join(cwd, 'server/skill-assets'))
  writeFileSync(old, html)
  const base = snapshot()
  writeFileSync(old, target)
  const theirs = snapshot(base)
  rmSync(old)
  if (conflict) put('js/a.js', js.replace('return 1', 'return 3'))
  git(['update-ref', '--no-deref', 'HEAD', snapshot(base, '.')])
  return theirs
}

test.each([false, true])('port 搬旧面板改动，冲突 %s', conflict => {
  const html = readPanelHtmlSync(root)
  const theirs = history(html.replace('return 1', 'return 2'), conflict)
  expect(run('port', 'HEAD').stderr).toContain('已经是拆分以后拉的')
  writeFileSync(join(cwd, 'dirty'), 'x')
  expect(run('port', theirs).stderr).toContain('工作区不干净')
  rmSync(join(cwd, 'dirty'))
  const result = run('port', theirs)
  expect(result.status, result.stderr).toBe(conflict ? 1 : 0)
  if (conflict) {
    expect(result.stderr).toContain('a.js')
    expect(readFileSync(join(root, 'js/a.js'), 'utf8')).toMatch(/<<<<<<<.*return 3.*=======.*return 2.*>>>>>>>/s)
  } else expect(readPanelHtmlSync(root)).toBe(html.replace('return 1', 'return 2'))
})

const second = '  function second() {\n    return 2\n  }\n'
const header = '  // 标题\n  // 说明\n'
const inserted = '  function extra() {}\n'

test.each([
  ['函数前加注释', second, header + second, 'js/b.js', header + second],
  ['改函数第一行', 'function second()', 'function renamed()', 'js/b.js', second.replace('second', 'renamed')],
  ['改函数体第一行', 'return 2', 'return 3', 'js/b.js', second.replace('2', '3')],
  ['交界处插入函数', second, inserted + second, 'js/b.js', inserted + second],
  ['样式开头改标题', '/* old */', '/* new */', 'css/b.css', '/* new */\nb {}\n'],
  ['跨过两份交界', '  }\n  function second() {', '  } // end\n  // begin\n  function next() {',
    'js/b.js', '  // begin\n' + second.replace('second', 'next')],
  ['删除开头两行', header, '', 'js/b.js', second],
  ['跨切口缩短到新块末尾', '    return 1\n  }\n  // 标题\n', '    return 4 }\n',
    'js/b.js', '  // 说明\n' + second],
  ['样式与脚本前分别插入', '<style>\n', '<style>\n/* 新增 */\n', 'css/a.css', '/* 新增 */\n' + css]
])('port 按行换算切口，%s', (kind, from, to, path, expected) => {
  put('css/b.css', '/* old */\nb {}\n')
  put('js/b.js', (from.includes('// 标题') ? header : '') + second)
  const html = readPanelHtmlSync(root)
  let target = html.replace(from, () => to)
  if (kind === '样式与脚本前分别插入') target = target.replace(js, header + js)
  expect(target).not.toBe(html)
  const result = run('port', history(target))
  expect(result.status, result.stderr).toBe(0)
  expect(readPanelHtmlSync(root)).toBe(target)
  expect(readFileSync(join(root, path), 'utf8')).toBe(expected)
  if (kind === '样式与脚本前分别插入') expect(readFileSync(join(root, 'js/a.js'), 'utf8')).toBe(header + js)
})

test('port 切在函数中间时保留写入结果，指出两份文件', () => {
  const target = readPanelHtmlSync(root).replace('  }\n  first()\n', '    // still inside\n  } // end\n  first(1)\n')
  const result = run('port', history(target))
  expect(result.status).toBe(1)
  expect(result.stderr).toMatch(/js\/a\.js 和 js\/b\.js 之间的切口/)
  expect(readPanelHtmlSync(root)).toBe(target)
})

test('split 写回带冲突标记的整页时列出文件，不当成功', () => {
  const html = readPanelHtmlSync(root).replace('    return 1\n', '<<<<<<< ours\n    return 1\n=======\n    return 2\n>>>>>>> theirs\n')
  writeFileSync(join(cwd, 'full.html'), html)
  const result = run('split', 'full.html')
  expect(result.status).toBe(1)
  expect(result.stderr.replaceAll('\\', '/')).toContain('server/panel-page/js/a.js')
  expect(readPanelHtmlSync(root)).toBe(html)
})
