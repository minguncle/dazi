// @vitest-environment node
import { it, expect } from 'vitest'
import { readFile } from 'node:fs/promises'

// 点头像看大图（王小雨 12-09 提）：群成员行和消息旁的头像，用现成的看图浮层。这里守住页面里的几处约定；
// 真实点击（成员行直接开、消息旁等一小会儿、双击拍一拍不弹）在本机样机上用浏览器验过。
const page = await readFile(new URL('../server/skill-assets/panel.html', import.meta.url), 'utf8')
const cut = (from, to) => { const a = page.indexOf(from); expect(a).toBeGreaterThan(0); return page.slice(a, page.indexOf(to, a)) }

it('只认群成员行和消息旁的头像，按钮和链接里的头像不抢点击', () => {
  const handler = cut("  let avatarZoomTimer = 0", "  // A set of pictures of their own")
  expect(handler).toContain("e.target.closest('img.avatar-img')")
  expect(handler).toContain("img.closest('.drawer-member[data-group-member],.msg-avatar')")
  expect(handler).toContain(`img.closest('button,a,label,[role="button"],[role="menuitem"],[role="option"]')`)
})

it('能拍一拍的头像单击先等一会儿，双击到了就取消，不弹大图', () => {
  const handler = cut("  let avatarZoomTimer = 0", "  // A set of pictures of their own")
  expect(handler).toMatch(/if \(!spot\.classList\.contains\('pat-ready'\)\) return openAvatarZoom\(img\)/)
  expect(handler).toMatch(/avatarZoomTimer = setTimeout\([^]*?, 260\)/)
  expect(handler).toMatch(/addEventListener\('dblclick', e => \{\s*if \([^)]*closest\('\.msg-avatar'\)\) cancelAvatarZoom\(\)/)
  // 等的这一会儿里换了会话、开了别的弹窗或别的图，就不再弹。
  expect(handler).toContain("if (img.isConnected && state.current === at && !document.querySelector('dialog[open]')) openAvatarZoom(img)")
  expect(cut('  function openImageSet(items, index = 0) {', '\n  }\n')).toContain('cancelAvatarZoom()')
  expect(cut('  function openImageLightbox(target) {', 'const allImgs')).toContain('cancelAvatarZoom()')
})

it('浮层里只放头像这一张：不显示计数、下载、新标签和原始大小', () => {
  const open = cut('  function openAvatarZoom(img) {', '\n  }\n')
  expect(open).toContain('localOnly: true, avatar: true')
  const frame = cut('  async function renderLightboxFrame() {', '\n  }\n')
  expect(frame).toContain("newTabBtn.hidden = inClient() || Boolean(cur.localOnly && !cur.localUrl) || Boolean(cur.avatar)")
  expect(frame).toContain("dlBtn.hidden = Boolean(cur.avatar) ||")
  expect(frame).toContain("dlg.classList.toggle('is-avatar', Boolean(cur.avatar))")
  expect(cut('  function syncLightboxZoomUi() {', '\n  }\n')).toContain('?.avatar) state.lightbox.actualSize = false')
  expect(page).toContain('dialog#image-lightbox.is-avatar .lb-counter,dialog#image-lightbox.is-avatar #lightbox-zoom{display:none}')
})

it('消息旁的头像带上名字，浮层标题用它', () => {
  expect(page.split("'data-avatar-name':").length - 1).toBeGreaterThanOrEqual(4)
  expect(cut('  function openAvatarZoom(img) {', '\n  }\n')).toContain("img.closest('[data-avatar-name]')?.dataset.avatarName || img.closest('[data-group-member]')?.dataset.groupMember")
})
