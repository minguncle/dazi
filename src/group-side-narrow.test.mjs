// @vitest-environment node
import { it, expect } from 'vitest'
import { readFile } from 'node:fs/promises'

// 群信息侧栏只有三百来像素宽。JSDOM 不排版，量不出溢出，这里只守住页面里那几条防溢出的写法：
// 少了任何一条，12-11 王小雨截图里的错位（链接撑出卡片、入口行被压扁、值守名单出横向滚动条）就会回来。
const page = await readFile(new URL('../server/skill-assets/panel.html', import.meta.url), 'utf8')

it('资料页的链接靠左、最多两行、带整条地址的悬停提示', () => {
  expect(page).toContain("class: 'meta-link group-material-link', href: item.url, title: item.url,")
  const rule = page.match(/\.gsearch-item>\.group-material-link\{([^}]*)\}/)?.[1] ?? ''
  expect(rule).toContain('justify-content:flex-start')
  expect(rule).toContain('white-space:normal')
  expect(rule).toContain('min-width:0')
  const text = page.match(/\.gsearch-item>\.group-material-link>span\{([^}]*)\}/)?.[1] ?? ''
  for (const part of ['display:-webkit-box', '-webkit-box-orient:vertical', '-webkit-line-clamp:2', 'overflow:hidden', 'min-width:0']) expect(text).toContain(part)
})

it('滚动区里的按钮卡片不被压扁，分页的第一张卡片标题不当顶栏', () => {
  expect(page).toContain('#context-drawer .drawer-section{flex:none;height:auto;')
  expect(page).toContain("class: 'drawer-section drawer-page-section', 'data-group-info': 'files'")
  expect(page).toContain("t('panel.b.drawer.files'")
  expect(page).toContain("class: 'drawer-section drawer-page-section', 'data-group-info': 'members'")
  expect(page).toMatch(/#context-drawer \.drawer-page-section>\.drawer-head\{height:auto;[^}]*margin:0 0 8px;[^}]*border-bottom:0/)
})

it('值守名单和三段选择放不下时折行，不撑宽、不出横向滚动条', () => {
  expect(page).toContain('.head-duty-list{grid-template-columns:minmax(0,1fr);overflow-x:hidden}')
  expect(page).toContain('.head-duty-row{flex-wrap:wrap;')
  expect(page).toMatch(/\.head-duty-meta\{flex:0 1 auto;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis\}/)
  expect(page).toContain('.drawer-duty-card{grid-template-columns:minmax(0,1fr)}')
  expect(page).toMatch(/\.group-duty-seg button\{height:auto;min-height:28px;[^}]*white-space:normal/)
})
