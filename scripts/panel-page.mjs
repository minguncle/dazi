import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Script } from 'node:vm'
import { assemble, panelParts, readPanelHtmlSync } from '../server/panel-page.mjs'

const LIMIT = 1500
const root = 'server/panel-page'
const old = 'server/skill-assets/panel.html'

function check(parts) {
  const functions = new Map()
  const pageLines = parts.filter(p => p.path === 'page.html').reduce((n, p) => n + p.lines, 2)
  for (const { path, lines, text } of parts) {
    if ((path === 'page.html' ? pageLines : lines) > LIMIT) {
      throw Error(path + ' 超过 ' + LIMIT + ' 行，请按功能拆成更小的文件')
    }
    if (!path.endsWith('.js')) continue
    try {
      new Script(text, { filename: path })
    } catch (e) {
      throw Error(e.stack.split('\n')[0] + ' ' + e.message + '，请修正语法，面板脚本共用作用域，不能写 import/export 语句')
    }
    for (const [, name] of text.matchAll(/^  (?:async\s+)?function\b\s*\*?\s*([$\w\p{ID_Continue}]+)/gmu)) {
      if (functions.has(name)) throw Error(path + ' 和 ' + functions.get(name) + ' 函数重名 ' + name + '，请改名')
      functions.set(name, path)
    }
  }
}

function changes(before, after) {
  const dir = mkdtempSync(join(tmpdir(), 'panel-diff-'))
  try {
    writeFileSync(join(dir, 'before'), before)
    writeFileSync(join(dir, 'after'), after)
    let diff
    try {
      execFileSync('git', ['-c', 'core.autocrlf=false', 'diff', '--no-index', '--no-color', '--unified=0', '--ignore-cr-at-eol',
        '--no-ext-diff', '--text', 'before', 'after'], { cwd: dir, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
      return []
    } catch (e) {
      if (e.status !== 1) throw e
      diff = e.stdout
    }
    // 统一换成从 0 开始的行间位置。长度为 0 时，Git 给的是前一行的行号。
    const hunks = []
    for (const [, a, n = '1', b, m = '1'] of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
      hunks.push({ from: Number(a) - (n === '0' ? 0 : 1), removed: Number(n),
        to: Number(b) - (m === '0' ? 0 : 1), added: Number(m) })
    }
    if (!hunks.length) throw Error('无法识别 Git 的行号，未写入')
    return hunks
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function split(html) {
  const parts = panelParts(root)
  const raw = html.match(/[^\n]*\n|[^\n]+$/g) || []
  const hunks = changes(parts.map(p => p.text).join(''), html)
  const crossed = new Set()
  const starts = parts.map(({ start }, i) => {
    const cut = start - 1
    let shift = 0
    for (const { from, removed, to, added } of hunks) {
      if (cut < from) break
      // 切口处新增的行归后一份。跨切口时沿用旧偏移，最多到新块末尾。
      if (cut === from) return to
      if (cut < from + removed) {
        crossed.add(i)
        return to + Math.min(cut - from, added)
      }
      shift += added - removed
    }
    return cut + shift
  })
  starts.push(raw.length)
  const [head, , tail] = parts.filter(p => p.path === 'page.html')
  const files = new Map()
  const newline = html.includes('\r\n') ? '\r\n' : '\n'
  let page = ''
  parts.forEach((p, i) => {
    if (starts[i] > starts[i + 1]) throw Error(p.path + ' 切口顺序不对，未写入')
    if (starts[i] === starts[i + 1] && p.lines) throw Error(p.path + ' 切分后为空，未写入')
    const text = raw.slice(starts[i], starts[i + 1]).join('')
    if (p.path !== 'page.html') files.set(p.path, text)
    else {
      page += text
      if (p !== tail) page += (p === head ? '__PANEL_CSS__' : '__PANEL_JS__') + newline
    }
  })
  files.set('page.html', page)
  if (assemble(files).html !== html) throw Error('重拼结果与输入不同，请检查切口，未写入')
  const conflicts = []
  for (const [path, text] of files) {
    const file = join(root, path)
    if (readFileSync(file, 'utf8') !== text) writeFileSync(file, text)
    if (/^(?:<<<<<<< |=======\r?$|>>>>>>> )/m.test(text)) conflicts.push(file)
  }
  try {
    check(panelParts(root))
  } catch (e) {
    if (conflicts.length) return conflicts
    const i = parts.findIndex(p => p.path.endsWith('.js') && e.message.startsWith(p.path + ':'))
    if (i < 0) throw e
    const boundary = crossed.has(i) || parts[i + 1].path === 'page.html' ? i : i + 1
    throw Error(e.message + '\n已保留写入结果，请手动调整 ' + parts[boundary - 1].path + ' 和 ' + parts[boundary].path + ' 之间的切口')
  }
  return conflicts
}

function writeBack(html) {
  const conflicts = split(html)
  if (conflicts.length) throw Error('合并有冲突，请处理以下文件中的标记\n' + conflicts.join('\n'))
}

function port(ref) {
  const git = (...args) => execFileSync('git', args, {
    encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']
  })
  if (git('status', '--porcelain', '--untracked-files=all')) throw Error('工作区不干净，请先保存改动')
  const theirs = git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim()
  const base = git('merge-base', 'HEAD', theirs).trim()
  const ours = readPanelHtmlSync(root)
  function previous(rev) {
    if (!git('ls-tree', rev, '--', old)) {
      throw Error(rev + ' 没有 ' + old + '，这个分支没动过旧面板，或者已经是拆分以后拉的')
    }
    return git('show', rev + ':' + old).replace(/\r?\n/g, ours.includes('\r\n') ? '\r\n' : '\n')
  }
  const dir = mkdtempSync(join(tmpdir(), 'panel-port-'))
  try {
    writeFileSync(join(dir, 'ours'), ours)
    writeFileSync(join(dir, 'base'), previous(base))
    writeFileSync(join(dir, 'theirs'), previous(theirs))
    try {
      git('-C', dir, 'merge-file', 'ours', 'base', 'theirs')
    } catch (e) {
      if (!(e.status >= 1 && e.status <= 127)) throw e
      process.exitCode = 1
    }
    writeBack(readFileSync(join(dir, 'ours'), 'utf8'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const [, , command, arg] = process.argv
try {
  if (command === 'build') process.stdout.write(readPanelHtmlSync(root))
  else if (command === 'check') check(panelParts(root))
  else if (command === 'where') {
    const n = Number(arg)
    const p = panelParts(root).find(p => n >= p.start && n < p.start + p.lines)
    if (!p || !Number.isInteger(n)) throw Error('请输入整页范围内的正整数行号')
    console.log(root + '/' + p.path + ':' + (n - p.start + p.line))
  } else if (command === 'split' && arg) writeBack(readFileSync(arg, 'utf8'))
  else if (command === 'port' && arg) port(arg)
  else throw Error('用法：build | check | where <行号> | split <整页文件> | port <分支或提交>')
} catch (e) {
  console.error(e.code === 'ENOENT' ? '找不到 ' + e.path + '，请检查路径并恢复缺少的文件' : e.message)
  process.exitCode = 1
}
