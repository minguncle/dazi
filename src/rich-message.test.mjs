// @vitest-environment node
import { describe, expect, test } from 'vitest'
import { CARD_LIMITS, cardText, markdownToPlain, normalizeCard, parseInlineButtons, resolveCardAction } from '../server/rich-message.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

const id = 'a'.repeat(32)
const card = elements => normalizeCard({ elements }, { sender: 'app' })
const markdown = text => ({ type: 'markdown', text })
const actions = buttons => ({ type: 'actions', buttons })
const callback = { text: '回调', action: 'callback' }
const ai = { text: '交给 AI', action: 'ai', prompt: '请处理' }
const link = { text: '打开', action: 'link', url: 'https://example.com' }

// The words checked are what someone who reads Chinese is told (an error's own message is English, for logs).
function expectInvalid(value, field, message, options, locale = 'zh-CN') {
  try { normalizeCard(value, options) } catch (error) {
    expect(error.code).toBe('CARD_INVALID'); expect(error.statusCode).toBe(400); expect(error.field).toBe(field); expect(errorMessage(error, locale)).toContain(message); return
  }
  throw new Error('expected CARD_INVALID')
}

test('应用卡片支持全部元素和三种按钮，并填充默认值', () => {
  const result = normalizeCard({ header: { title: '标题' }, elements: [
    markdown('正文'), { type: 'fields', fields: [{ label: '标签', value: '值' }] }, { type: 'image', fileId: id },
    { type: 'divider' }, { type: 'note', text: '备注' }, actions([link, ai, callback]),
    { type: 'input', name: 'reason', label: '原因' }, { type: 'select', name: 'env', label: '环境', options: [{ label: '测试', value: 'test' }] },
  ] }, { sender: 'app' })
  expect(result.header).toEqual({ title: '标题', color: 'blue' })
  expect(result.elements[5].buttons[0].style).toBe('default')
  expect(result.elements[6]).toMatchObject({ multiline: false, required: false, maxLength: 500 })
  expect(result.elements[7]).toMatchObject({ required: false })
})

test('卡片文字版与决策样例逐字一致', () => {
  const result = normalizeCard({ header: { title: '【技能市场 工具发布】示例一站式视频工作室', subtitle: 'examples/video-studio', color: 'teal' }, elements: [
    markdown('新版本可以装了。点按钮，你的 AI 会装好并回报版本。'),
    { type: 'fields', fields: [{ label: '版本', value: '1.0.0' }, { label: '发布人', value: '彭小凡' }] },
    actions([{ text: '查看详情', action: 'link', url: 'https://skills.example.test/workspace/skills/examples/video-studio' }, { text: '交给我的 AI 安装', action: 'ai', style: 'primary', prompt: '帮我安装 examples/video-studio 1.0.0，装好回报版本号' }]),
    { type: 'note', text: '技能市场 · 发布通知' },
  ] })
  expect(cardText(result, { locale: 'zh-CN' })).toBe(`【技能市场 工具发布】示例一站式视频工作室（examples/video-studio）
新版本可以装了。点按钮，你的 AI 会装好并回报版本。
版本：1.0.0；发布人：彭小凡
按钮：
· 查看详情 → https://skills.example.test/workspace/skills/examples/video-studio
· 交给我的 AI 安装：帮我安装 examples/video-studio 1.0.0，装好回报版本号（交给 AI 的按钮，本人在面板点了才算交办）
技能市场 · 发布通知`)
})

describe('长度上限', () => {
  test.each([
    ['title', CARD_LIMITS.title, value => ({ header: { title: value }, elements: [markdown('x')] })],
    ['markdown', CARD_LIMITS.markdown, value => ({ elements: [markdown(value)] })],
    ['button text', CARD_LIMITS.buttonText, value => ({ elements: [actions([{ ...ai, text: value }])] })],
    ['prompt', CARD_LIMITS.prompt, value => ({ elements: [actions([{ ...ai, prompt: value }])] })],
  ])('%s 刚好到上限能过，多一个字报错', (_, limit, make) => {
    expect(() => normalizeCard(make('字'.repeat(limit)), { sender: 'app' })).not.toThrow()
    expect(() => normalizeCard(make('字'.repeat(limit + 1)), { sender: 'app' })).toThrow()
  })
  test('elements、fields、buttons、options 的数量上限', () => {
    expect(() => normalizeCard({ elements: Array.from({ length: 30 }, () => markdown('x')) })).not.toThrow()
    expect(() => normalizeCard({ elements: Array.from({ length: 31 }, () => markdown('x')) })).toThrow()
    const fields = Array.from({ length: 10 }, () => ({ label: 'a', value: 'b' }))
    expect(() => card([{ type: 'fields', fields }])).not.toThrow(); expect(() => card([{ type: 'fields', fields: [...fields, { label: 'a', value: 'b' }] }])).toThrow()
    const buttons = Array.from({ length: 5 }, (_, i) => ({ ...ai, text: `a${i}` }))
    expect(() => card([actions(buttons)])).not.toThrow(); expect(() => card([actions([...buttons, ai])])).toThrow()
    const options = Array.from({ length: 20 }, (_, i) => ({ label: `${i}`, value: `${i}` }))
    expect(() => card([{ type: 'select', name: 'x', label: 'x', options }, actions([ai])])).not.toThrow()
    expect(() => card([{ type: 'select', name: 'x', label: 'x', options: [...options, { label: 'x', value: 'x' }] }, actions([ai])])).toThrow()
  })
})

test('报错包含状态、代码、路径和中文说明', () => {
  expectInvalid({ elements: [{ type: 'markdown', text: 'x', foo: true }] }, 'elements[0].foo', '不认识的字段')
  expectInvalid({ elements: [{ type: 'markdown', text: 1 }] }, 'elements[0].text', '必须是字符串')
  expectInvalid({ elements: [{ type: 'markdown' }] }, 'elements[0].text', '缺少必填字段')
  expectInvalid({ elements: [{ type: 'markdown', text: '' }] }, 'elements[0].text', '不能为空')
})

test('sender 约束和输入项约束', () => {
  for (const sender of ['person', 'bot']) {
    expectInvalid({ elements: [actions([callback])] }, 'elements[0].buttons[0]', '回调按钮只有应用能用', { sender })
    expectInvalid({ elements: [{ type: 'input', name: 'x', label: 'x' }, actions([ai])] }, 'elements[0]', '输入框只有应用能用', { sender })
  }
  expect(() => normalizeCard({ elements: [actions([callback])] }, { sender: 'app' })).not.toThrow()
  expect(() => normalizeCard({ elements: [markdown('x')] }, { sender: 'bad' })).toThrowError(/未知 sender/)
  expectInvalid({ elements: [{ type: 'input', name: 'x', label: 'x' }, { type: 'select', name: 'x', label: 'y', options: [{ label: 'a', value: 'a' }] }, actions([ai])] }, 'elements[1].name', '不能重复', { sender: 'app' })
  expectInvalid({ elements: [{ type: 'input', name: 'x', label: 'x' }, actions([link])] }, 'elements', '有输入框的卡片要带一个回调按钮或交给 AI 的按钮', { sender: 'app' })
  expect(() => normalizeCard({ elements: [{ type: 'input', name: 'x', label: 'x' }, actions([ai])] }, { sender: 'app' })).not.toThrow()
})

test('URL 和控制字符校验', () => {
  for (const url of ['javascript:alert(1)', 'ftp://x', 'https://user:pass@x.com', 'not a url', `https://x/${'a'.repeat(2048)}`]) expect(() => card([actions([{ text: 'x', action: 'link', url }])])).toThrow()
  expect(() => card([actions([{ text: 'x', action: 'link', url: 'http://x' }])])).not.toThrow()
  expect(() => normalizeCard({ header: { title: 'a\n' }, elements: [markdown('x')] })).toThrow()
  expect(() => normalizeCard({ elements: [markdown('a\n b')] })).not.toThrow()
  expect(() => normalizeCard({ elements: [markdown('a\tb')] })).toThrow(); expect(() => normalizeCard({ elements: [markdown('a\u0007b')] })).toThrow()
  expect(normalizeCard({ elements: [markdown('a\r\nb')] }).elements[0].text).toBe('a\nb')
  // A carriage return on its own is not a line break.
  expectInvalid({ elements: [markdown('a\rb')] }, 'elements[0].text', '控制字符')
})

test('字段文字、链接长度刚好到上限能过', () => {
  const field = (label, value) => ({ elements: [{ type: 'fields', fields: [{ label, value }] }] })
  expect(() => normalizeCard(field('字'.repeat(CARD_LIMITS.fieldLabel), '值'))).not.toThrow()
  expectInvalid(field('字'.repeat(CARD_LIMITS.fieldLabel + 1), '值'), 'elements[0].fields[0].label', '不能超过')
  expect(() => normalizeCard(field('签', '字'.repeat(CARD_LIMITS.fieldValue)))).not.toThrow()
  expectInvalid(field('签', '字'.repeat(CARD_LIMITS.fieldValue + 1)), 'elements[0].fields[0].value', '不能超过')
  const longUrl = `https://x.com/${'a'.repeat(CARD_LIMITS.url - 'https://x.com/'.length)}`
  expect(longUrl.length).toBe(CARD_LIMITS.url)
  expect(() => normalizeCard({ elements: [actions([{ text: 'x', action: 'link', url: longUrl }])] })).not.toThrow()
})

test('总 JSON 大小限制', () => {
  expectInvalid({ elements: Array.from({ length: 30 }, () => markdown('字'.repeat(2000))) }, '', '卡片太大')
})

test('cardText 截断不切开 emoji', () => {
  const text = cardText({ elements: [markdown('前面😀后面'.repeat(10))] }, { maxLength: 40, locale: 'zh-CN' })
  expect(text.length).toBeLessThanOrEqual(40); expect(text.endsWith('）')).toBe(true); expect(text).not.toContain('�')
})

test('cardText and the refusals in English: the server\'s words are the reader\'s, what the card says stays as written', () => {
  const result = normalizeCard({ header: { title: '周报', subtitle: '第 48 周' }, elements: [
    markdown('数据见下'), { type: 'fields', fields: [{ label: '版本', value: '1.0.0' }, { label: '发布人', value: '彭小凡' }] }, { type: 'image', fileId: id, alt: '趋势图' }, { type: 'image', fileId: id },
    actions([link, ai, callback]), { type: 'input', name: 'reason', label: '意见', required: true }, { type: 'select', name: 'env', label: '环境', options: [{ label: '测试', value: 'test' }, { label: '生产', value: 'prod' }] },
  ] }, { sender: 'app' })
  expect(cardText(result, { locale: 'en' })).toBe(`周报 (第 48 周)
数据见下
版本: 1.0.0; 发布人: 彭小凡
[Image: 趋势图]
[Image]
Buttons:
· 打开 → https://example.com
· 交给 AI: 请处理 (a button that hands this to the AI; it only counts once the person presses it in the panel)
· 回调 (the app's button, pressed in the panel)
Fill in: 意见 (required, in the panel)
Choose: 环境 (测试/生产, in the panel)`)
  expect(cardText(result)).toBe(cardText(result, { locale: 'en' }))
  expect(cardText({ elements: [markdown('x'.repeat(60))] }, { maxLength: 50, locale: 'en' })).toMatch(/… \(the card is long; see all of it in the panel\)$/)
  expectInvalid({ elements: [{ type: 'markdown', text: 'x', foo: true }] }, 'elements[0].foo', "elements[0].foo: this field isn't recognized.", undefined, 'en')
  expectInvalid({ elements: [actions([callback])] }, 'elements[0].buttons[0]', 'elements[0].buttons[0]: only apps can use callback buttons.', { sender: 'person' }, 'en')
  expectInvalid({ elements: Array.from({ length: 31 }, () => markdown('x')) }, 'elements', 'elements: must have 1 to 30 of them.', undefined, 'en')
  // A press the card does not allow: CARD_ACTION_INVALID with the input's own name, in either language.
  const form = normalizeCard({ elements: [{ type: 'input', name: 'reason', label: '意见', required: true, maxLength: 1 }, actions([callback])] }, { sender: 'app' })
  for (const [given, zh, en] of [[{}, '请填写「意见」', 'Please fill in “意见”.'], [{ reason: '太长了' }, '「意见」最多 1 字', '“意见” can be at most 1 character.']]) {
    const error = (() => { try { resolveCardAction(form, { element: 1, button: 0, form: given }) } catch (e) { return e } })()
    expect(error).toMatchObject({ statusCode: 400, code: 'CARD_ACTION_INVALID', field: 'reason' })
    expect([errorMessage(error, 'zh-CN'), errorMessage(error, 'en')]).toEqual([zh, en])
  }
  const stale = (() => { try { resolveCardAction(form, { element: 1, button: 0, text: '旧按钮' }) } catch (e) { return e } })()
  expect(stale).toMatchObject({ statusCode: 409, code: 'CARD_ACTION_STALE' })
  expect(errorMessage(stale, 'zh-CN')).toBe('卡片已经更新，请看一下新的卡片再点')
})

test('正文内联按钮解析', () => {
  const text = 'a [[ 查看 -> https://example.com ]] b [[交给 AI → 安装技能]] [[坏 -> https://user:pass@example.com]] [[普通 [[ 文本]]'
  const result = parseInlineButtons(text)
  expect(result.buttons).toHaveLength(2); expect(result.buttons[0]).toMatchObject({ text: '查看', action: 'link', index: 2, length: 31 })
  expect(result.buttons[1]).toMatchObject({ text: '交给 AI', action: 'ai' }); expect(result.buttons[1].length).toBe(16)
  expect(parseInlineButtons(`[[${'字'.repeat(21)} -> x]]`).buttons).toEqual([])
  expect(parseInlineButtons(Array.from({ length: 6 }, (_, i) => `[[${i} -> x]]`).join(' ')).buttons).toHaveLength(5)
})

test('markdownToPlain 覆盖格式、按钮和截断', () => {
  expect(markdownToPlain('```js\nconst x = 1\n```\n# 标题\n> 引用\n**粗体** __字__ `代码` ![图](x) [链接](url) [[按钮 -> 做事]] \\* \\_ \\` \\[ \\] \\# \\\\')).toBe('const x = 1 标题 引用 粗体 字 代码 [图片] 链接 【按钮】 * _ ` [ ] # \\')
  expect(markdownToPlain('abcdef', 4)).toBe('abc…')
  expect(markdownToPlain('~~旧的~~ 新的 \\~')).toBe('旧的 新的 ~')
  // a block opened and closed on one line keeps its words; a normal block after it is untouched
  expect(markdownToPlain('```x```')).toBe('x')
  // only the five buttons the panel draws become 【文字】; a sixth, or one that is not a button, stays as written
  expect(markdownToPlain('[[1 -> a]] [[2 -> b]] [[3 -> c]] [[4 -> d]] [[5 -> e]] [[6 -> f]] [[坏 -> https://u:p@a.example]]'))
    .toBe('【1】 【2】 【3】 【4】 【5】 [[6 -> f]] [[坏 -> https://u:p@a.example]]')
  expect(markdownToPlain('前 ```npm test``` 后\n```sh\nnpm ci\n```')).toBe('前 npm test 后 npm ci')
})
