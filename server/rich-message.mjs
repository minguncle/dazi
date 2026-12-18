import { TextEncoder } from 'node:util'
import { DEFAULT_LOCALE, appError, t } from './i18n/index.mjs'

export const CARD_COLORS = ['blue', 'teal', 'green', 'orange', 'red', 'purple', 'grey']
export const CARD_SENDERS = ['person', 'app', 'bot']
export const CARD_LIMITS = Object.freeze({
  json: 32 * 1024, elements: 30, title: 100, subtitle: 100, markdown: 2000, note: 200,
  fields: 10, fieldLabel: 20, fieldValue: 200, alt: 100, buttons: 5, buttonText: 20,
  url: 2048, prompt: 1000, value: 2048, inputLabel: 40, placeholder: 100, inputMax: 2000,
  inputMaxDefault: 500, options: 20, optionLabel: 40, optionValue: 100, inlineButtons: 5, inlineLabel: 20,
})

const ACTIONS = ['link', 'ai', 'callback']
const STYLES = ['default', 'primary', 'danger']
const encoder = new TextEncoder()
const chars = value => [...value].length
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// CARD_INVALID, with the path of what is wrong (`field`, also in the words) and words of its own for what is wrong.
function invalid(path, key, params) {
  throw appError('CARD_INVALID', 400, { field: path, ...params }, { key, field: path })
}

function object(value, path) {
  if (!isObject(value)) invalid(path, 'messages.card.invalid.notObject')
  return value
}

function keys(value, allowed, path) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) invalid(path ? `${path}.${key}` : key, 'messages.card.invalid.unknownField')
}

function string(value, path, max, { min = 0, newline = false, empty = true } = {}) {
  if (typeof value !== 'string') invalid(path, 'messages.card.invalid.notString')
  value = value.replaceAll('\r\n', '\n')
  // After \r\n became \n, a carriage return left on its own is a control character like any other.
  const control = newline ? /[\u0000-\u0009\u000b-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/
  if (control.test(value)) invalid(path, 'messages.card.invalid.control')
  value = value.trim()
  if (!empty && value.length === 0) invalid(path, 'messages.card.invalid.empty')
  if (chars(value) < min) invalid(path, 'messages.card.invalid.empty')
  if (chars(value) > max) invalid(path, 'messages.card.invalid.tooLong', { max })
  return value
}

function integer(value, path, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) invalid(path, 'messages.card.invalid.integer', { min, max })
  return value
}

function url(value, path) {
  value = string(value, path, CARD_LIMITS.url, { min: 1, empty: false })
  let parsed
  try { parsed = new URL(value) } catch { invalid(path, 'messages.card.invalid.url') }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) invalid(path, 'messages.card.invalid.url')
  return value
}

function button(value, path, sender) {
  object(value, path); keys(value, ['text', 'action', 'style', 'url', 'prompt', 'value'], path)
  if (!Object.hasOwn(value, 'text')) invalid(`${path}.text`, 'messages.card.invalid.missing')
  if (!Object.hasOwn(value, 'action')) invalid(`${path}.action`, 'messages.card.invalid.missing')
  const result = {
    text: string(value.text, `${path}.text`, CARD_LIMITS.buttonText, { min: 1, empty: false }),
    action: value.action,
    style: value.style === undefined ? 'default' : value.style,
  }
  if (!ACTIONS.includes(result.action)) invalid(`${path}.action`, 'messages.card.invalid.value')
  if (!STYLES.includes(result.style)) invalid(`${path}.style`, 'messages.card.invalid.value')
  if (result.text.includes('\n')) invalid(`${path}.text`, 'messages.card.invalid.newline')
  if (result.action === 'link') {
    if (value.url === undefined) invalid(`${path}.url`, 'messages.card.invalid.missing')
    result.url = url(value.url, `${path}.url`)
    for (const field of ['prompt', 'value']) if (Object.hasOwn(value, field)) invalid(`${path}.${field}`, 'messages.card.invalid.unknownField')
  } else if (result.action === 'ai') {
    if (value.prompt === undefined) invalid(`${path}.prompt`, 'messages.card.invalid.missing')
    result.prompt = string(value.prompt, `${path}.prompt`, CARD_LIMITS.prompt, { min: 1, empty: false, newline: true })
    if (Object.hasOwn(value, 'url') || Object.hasOwn(value, 'value')) invalid(`${path}.${Object.hasOwn(value, 'url') ? 'url' : 'value'}`, 'messages.card.invalid.unknownField')
  } else {
    if (sender !== 'app') invalid(path, 'messages.card.invalid.callbackAppOnly')
    if (Object.hasOwn(value, 'url') || Object.hasOwn(value, 'prompt')) invalid(`${path}.${Object.hasOwn(value, 'url') ? 'url' : 'prompt'}`, 'messages.card.invalid.unknownField')
    if (Object.hasOwn(value, 'value')) {
      if (!isObject(value.value)) invalid(`${path}.value`, 'messages.card.invalid.plainObject')
      let json
      try { json = JSON.stringify(value.value) } catch { invalid(`${path}.value`, 'messages.card.invalid.serializable') }
      if (encoder.encode(json).byteLength > CARD_LIMITS.value) invalid(`${path}.value`, 'messages.card.invalid.bytes', { max: CARD_LIMITS.value })
      result.value = value.value
    }
  }
  return result
}

function fieldItem(value, path) {
  object(value, path); keys(value, ['label', 'value'], path)
  if (!Object.hasOwn(value, 'label')) invalid(`${path}.label`, 'messages.card.invalid.missing')
  if (!Object.hasOwn(value, 'value')) invalid(`${path}.value`, 'messages.card.invalid.missing')
  const label = string(value.label, `${path}.label`, CARD_LIMITS.fieldLabel, { min: 1, empty: false })
  const fieldValue = string(value.value, `${path}.value`, CARD_LIMITS.fieldValue, { min: 1, empty: false })
  if (label.includes('\n')) invalid(`${path}.label`, 'messages.card.invalid.newline')
  if (fieldValue.includes('\n')) invalid(`${path}.value`, 'messages.card.invalid.newline')
  return { label, value: fieldValue }
}

function name(value, path) {
  value = string(value, path, 32, { min: 1, empty: false })
  if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(value)) invalid(path, 'messages.card.invalid.name')
  return value
}

function inputElement(value, path, sender, type) {
  const allowed = type === 'input' ? ['type', 'name', 'label', 'placeholder', 'multiline', 'required', 'maxLength'] : ['type', 'name', 'label', 'options', 'placeholder', 'required']
  keys(value, allowed, path)
  if (sender !== 'app') invalid(path, 'messages.card.invalid.inputAppOnly')
  for (const field of ['name', 'label']) if (!Object.hasOwn(value, field)) invalid(`${path}.${field}`, 'messages.card.invalid.missing')
  const result = { type, name: name(value.name, `${path}.name`), label: string(value.label, `${path}.label`, CARD_LIMITS.inputLabel, { min: 1, empty: false }) }
  if (result.label.includes('\n')) invalid(`${path}.label`, 'messages.card.invalid.newline')
  if (type === 'input') {
    if (value.placeholder !== undefined) {
      result.placeholder = string(value.placeholder, `${path}.placeholder`, CARD_LIMITS.placeholder)
      if (result.placeholder.includes('\n')) invalid(`${path}.placeholder`, 'messages.card.invalid.newline')
    }
    result.multiline = value.multiline === undefined ? false : value.multiline
    result.required = value.required === undefined ? false : value.required
    if (typeof result.multiline !== 'boolean') invalid(`${path}.multiline`, 'messages.card.invalid.boolean')
    if (typeof result.required !== 'boolean') invalid(`${path}.required`, 'messages.card.invalid.boolean')
    result.maxLength = value.maxLength === undefined ? CARD_LIMITS.inputMaxDefault : integer(value.maxLength, `${path}.maxLength`, 1, CARD_LIMITS.inputMax)
  } else {
    for (const field of ['placeholder']) if (value[field] !== undefined) {
      result[field] = string(value[field], `${path}.${field}`, CARD_LIMITS.placeholder)
      if (result[field].includes('\n')) invalid(`${path}.${field}`, 'messages.card.invalid.newline')
    }
    result.required = value.required === undefined ? false : value.required
    if (typeof result.required !== 'boolean') invalid(`${path}.required`, 'messages.card.invalid.boolean')
    if (!Array.isArray(value.options)) invalid(`${path}.options`, 'messages.card.invalid.array')
    if (value.options.length < 1 || value.options.length > CARD_LIMITS.options) invalid(`${path}.options`, 'messages.card.invalid.itemCount', { max: CARD_LIMITS.options })
    const seen = new Set()
    result.options = value.options.map((item, i) => {
      const p = `${path}.options[${i}]`; object(item, p); keys(item, ['label', 'value'], p)
      if (!Object.hasOwn(item, 'label')) invalid(`${p}.label`, 'messages.card.invalid.missing')
      if (!Object.hasOwn(item, 'value')) invalid(`${p}.value`, 'messages.card.invalid.missing')
      const label = string(item.label, `${p}.label`, CARD_LIMITS.optionLabel, { min: 1, empty: false })
      const optionValue = string(item.value, `${p}.value`, CARD_LIMITS.optionValue, { min: 1, empty: false })
      if (label.includes('\n') || optionValue.includes('\n')) invalid(`${p}.${label.includes('\n') ? 'label' : 'value'}`, 'messages.card.invalid.newline')
      if (seen.has(optionValue)) invalid(`${p}.value`, 'messages.card.invalid.optionDuplicate')
      seen.add(optionValue)
      return { label, value: optionValue }
    })
  }
  return result
}

function element(value, index, sender) {
  const path = `elements[${index}]`; object(value, path)
  if (typeof value.type !== 'string') invalid(`${path}.type`, 'messages.card.invalid.notString')
  switch (value.type) {
    case 'markdown':
      keys(value, ['type', 'text'], path); if (!Object.hasOwn(value, 'text')) invalid(`${path}.text`, 'messages.card.invalid.missing')
      return { type: 'markdown', text: string(value.text, `${path}.text`, CARD_LIMITS.markdown, { min: 1, empty: false, newline: true }) }
    case 'fields':
      keys(value, ['type', 'fields'], path); if (!Array.isArray(value.fields)) invalid(`${path}.fields`, 'messages.card.invalid.array')
      if (value.fields.length < 1 || value.fields.length > CARD_LIMITS.fields) invalid(`${path}.fields`, 'messages.card.invalid.itemCount', { max: CARD_LIMITS.fields })
      return { type: 'fields', fields: value.fields.map((item, i) => fieldItem(item, `${path}.fields[${i}]`)) }
    case 'image':
      keys(value, ['type', 'fileId', 'alt'], path); if (!Object.hasOwn(value, 'fileId')) invalid(`${path}.fileId`, 'messages.card.invalid.missing')
      if (typeof value.fileId !== 'string' || !/^[0-9a-f]{32}$/.test(value.fileId)) invalid(`${path}.fileId`, 'messages.card.invalid.fileId')
      { const result = { type: 'image', fileId: value.fileId }; if (value.alt !== undefined) { result.alt = string(value.alt, `${path}.alt`, CARD_LIMITS.alt); if (result.alt.includes('\n')) invalid(`${path}.alt`, 'messages.card.invalid.newline') } return result }
    case 'divider': keys(value, ['type'], path); return { type: 'divider' }
    case 'note':
      keys(value, ['type', 'text'], path); if (!Object.hasOwn(value, 'text')) invalid(`${path}.text`, 'messages.card.invalid.missing')
      { const text = string(value.text, `${path}.text`, CARD_LIMITS.note, { min: 1, empty: false }); if (text.includes('\n')) invalid(`${path}.text`, 'messages.card.invalid.newline'); return { type: 'note', text } }
    case 'actions':
      keys(value, ['type', 'buttons'], path); if (!Array.isArray(value.buttons)) invalid(`${path}.buttons`, 'messages.card.invalid.array')
      if (value.buttons.length < 1 || value.buttons.length > CARD_LIMITS.buttons) invalid(`${path}.buttons`, 'messages.card.invalid.count', { max: CARD_LIMITS.buttons })
      return { type: 'actions', buttons: value.buttons.map((item, i) => button(item, `${path}.buttons[${i}]`, sender)) }
    case 'input': case 'select': return inputElement(value, path, sender, value.type)
    default: invalid(`${path}.type`, 'messages.card.invalid.type')
  }
}

export function normalizeCard(value, { sender = 'person' } = {}) {
  // A wrong `sender` is a fault of the server's own code, never of a card: no person is shown this.
  if (!CARD_SENDERS.includes(sender)) throw new Error(`未知 sender：${sender}`)
  object(value, 'card'); keys(value, ['header', 'elements'], '')
  if (!Array.isArray(value.elements)) invalid('elements', 'messages.card.invalid.array')
  if (value.elements.length < 1 || value.elements.length > CARD_LIMITS.elements) invalid('elements', 'messages.card.invalid.count', { max: CARD_LIMITS.elements })
  const result = { elements: value.elements.map((item, i) => element(item, i, sender)) }
  if (value.header !== undefined) {
    const header = value.header; object(header, 'header'); keys(header, ['title', 'subtitle', 'color'], 'header')
    if (!Object.hasOwn(header, 'title')) invalid('header.title', 'messages.card.invalid.missing')
    const title = string(header.title, 'header.title', CARD_LIMITS.title, { min: 1, empty: false }); if (title.includes('\n')) invalid('header.title', 'messages.card.invalid.newline')
    const normalized = { title, color: header.color === undefined ? 'blue' : header.color }
    if (!CARD_COLORS.includes(normalized.color)) invalid('header.color', 'messages.card.invalid.color')
    if (header.subtitle !== undefined) { const subtitle = string(header.subtitle, 'header.subtitle', CARD_LIMITS.subtitle); if (subtitle) { if (subtitle.includes('\n')) invalid('header.subtitle', 'messages.card.invalid.newline'); normalized.subtitle = subtitle } }
    result.header = normalized
  }
  const names = new Map(); let hasInput = false; let hasAction = false
  result.elements.forEach((item, i) => {
    if (item.type === 'input' || item.type === 'select') { hasInput = true; if (names.has(item.name)) invalid(`elements[${i}].name`, 'messages.card.invalid.inputNameDuplicate'); names.set(item.name, i) }
    if (item.type === 'actions' && item.buttons.some(item => item.action === 'callback' || item.action === 'ai')) hasAction = true
  })
  if (hasInput && !hasAction) invalid('elements', 'messages.card.invalid.inputNeedsAction')
  let json
  try { json = JSON.stringify(result) } catch { invalid('', 'messages.card.invalid.cardSerializable') }
  if (encoder.encode(json).byteLength > CARD_LIMITS.json) invalid('', 'messages.card.invalid.cardTooLarge')
  return result
}

function validInlineUrl(value) { try { url(value, 'url'); return true } catch { return false } }

export function parseInlineButtons(text) {
  if (typeof text !== 'string') return { buttons: [] }
  const buttons = []; const pattern = /\[\[([^\[\]\n]*?)\s*(?:->|→)\s*((?:(?!\]\])[^\n])*)\]\]/g
  let match
  while ((match = pattern.exec(text)) && buttons.length < CARD_LIMITS.inlineButtons) {
    const label = match[1].trim(); const target = match[2].trim()
    if (!label || chars(label) > CARD_LIMITS.inlineLabel || !target || /[\u0000-\u001f\u007f]/.test(label + target)) continue
    if (/^https?:\/\//i.test(target)) { if (!validInlineUrl(target)) continue; buttons.push({ text: label, action: 'link', url: target, index: match.index, length: match[0].length }) }
    else if (chars(target) <= CARD_LIMITS.prompt) buttons.push({ text: label, action: 'ai', prompt: target, index: match.index, length: match[0].length })
  }
  return { buttons }
}

/**
 * A card as words, for whoever cannot see the card itself (an agent, a list of conversations): in `locale`, the
 * language of whoever reads it. What the card's sender wrote stays as written; only what the server says around it
 * (buttons, inputs, a picture) is in the reader's language. A message keeps this in the sender's language as its body;
 * a reader is shown it in theirs, made again from the card (messages.mjs bodyFor).
 */
export function cardText(card, { maxLength = 4000, locale = DEFAULT_LOCALE } = {}) {
  const say = (key, params) => t(locale, key, params)
  const parts = []
  if (card.header) parts.push(card.header.subtitle ? say('messages.card.header', { title: card.header.title, subtitle: card.header.subtitle }) : card.header.title)
  for (const item of card.elements) {
    if (item.type === 'markdown' || item.type === 'note') parts.push(item.text)
    else if (item.type === 'fields') parts.push(item.fields.map(field => say('messages.card.field', { label: field.label, value: field.value })).join(say('messages.join.clauses')))
    else if (item.type === 'image') parts.push(item.alt ? say('messages.card.image', { alt: item.alt }) : say('messages.card.imageBare'))
    else if (item.type === 'divider') parts.push('——')
    else if (item.type === 'actions') parts.push([say('messages.card.buttons'), ...item.buttons.map(button => `· ${button.action === 'link' ? `${button.text} → ${button.url}` : button.action === 'ai' ? say('messages.card.button.ai', { text: button.text, prompt: button.prompt }) : say('messages.card.button.callback', { text: button.text })}`)].join('\n'))
    else if (item.type === 'input') parts.push(say(item.required ? 'messages.card.inputRequired' : 'messages.card.input', { label: item.label }))
    else if (item.type === 'select') parts.push(say(item.required ? 'messages.card.selectRequired' : 'messages.card.select', { label: item.label, options: item.options.map(option => option.label).join('/') }))
  }
  const result = parts.join('\n')
  if (result.length <= maxLength) return result
  const suffix = `\n${say('messages.card.more')}`
  if (maxLength <= suffix.length) return Array.from(suffix).slice(0, Math.max(0, maxLength)).join('')
  let prefix = ''; for (const char of Array.from(result)) { if ((prefix + char + suffix).length > maxLength) break; prefix += char }
  return prefix + suffix
}

// The plain text of a message as every part of Dazi makes it: the panel (panel-page/js/030-message-parts.js chatPlain) and the hooks
// (dazi_hooks.py plain_text) write [图片] and 【button】 the same way, and vault-hooks.test.mjs holds the hooks to
// this. The three change language together, with the command line's batch (docs/i18n.md), not this one alone.
export function markdownToPlain(text, max = Infinity) {
  if (typeof text !== 'string') return ''
  // A block opened and closed on one line (```x```) keeps its words; then the usual block, language name dropped.
  let result = text.replace(/```([^`\n]+)```/g, '$1').replace(/```[^\n]*\n?([\s\S]*?)```/g, '$1')
  result = result.replace(/^\s*#{1,4}\s+/gm, '').replace(/^\s*>\s?/gm, '')
  result = result.replace(/!\[[^\]]*\]\([^)]*\)/g, '[图片]').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  // Only the buttons parseInlineButtons finds (at most five, as the panel draws them) become 【文字】; the rest stay as written.
  for (const button of [...parseInlineButtons(result).buttons].reverse()) {
    result = `${result.slice(0, button.index)}【${button.text}】${result.slice(button.index + button.length)}`
  }
  // The same marks the panel draws (panel-page/js/030-message-parts.js chatPlain), strikethrough among them.
  result = result.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/__([^_]+)__/g, '$1').replace(/~~([^~]+)~~/g, '$1').replace(/`([^`]+)`/g, '$1')
  result = result.replace(/\\([*_`\[\]#\\~])/g, '$1').replace(/\s+/g, ' ').trim()
  if (chars(result) > max) return `${Array.from(result).slice(0, Math.max(0, max - 1)).join('')}…`
  return result
}

/**
 * One press of a callback button on a card, as the page reports it: which button (the element's place in the card and
 * the button's place in it) and what was typed into the card's inputs. Answers the button and the values to hand the
 * app: every input of the card by its name, '' where an optional one was left empty. Anything that does not fit the
 * card as stored is refused, so the app only ever hears of a press its own card allows.
 */
export function resolveCardAction(card, { element, button, form, text } = {}) {
  const fail = (key, params, field) => { throw appError('CARD_ACTION_INVALID', 400, params, { key, ...(field ? { field } : {}) }) }
  if (!isObject(card) || !Array.isArray(card.elements)) fail('messages.cardAction.noCard')
  const part = Number.isInteger(element) ? card.elements[element] : null
  const pressed = part?.type === 'actions' && Number.isInteger(button) ? part.buttons[button] : null
  if (!pressed || pressed.action !== 'callback') fail('messages.cardAction.noButton')
  // The page says which button the person saw. If the card was changed under them, the press is not passed on.
  if (text !== undefined && text !== pressed.text) throw appError('CARD_ACTION_STALE', 409)
  if (form !== undefined && !isObject(form)) fail('messages.cardAction.formNotObject')
  const given = form ?? {}, inputs = card.elements.filter(item => item.type === 'input' || item.type === 'select'), values = {}
  for (const key of Object.keys(given)) if (!inputs.some(item => item.name === key)) fail('messages.cardAction.unknownInput', null, key)
  for (const item of inputs) {
    const raw = Object.hasOwn(given, item.name) ? given[item.name] : undefined
    if (raw !== undefined && typeof raw !== 'string') fail('messages.cardAction.notText', { label: item.label }, item.name)
    const value = String(raw ?? '').replaceAll('\r\n', '\n').trim()
    if (!value) { if (item.required) fail('messages.cardAction.required', { label: item.label }, item.name); values[item.name] = ''; continue }
    if (item.type === 'select') {
      if (!item.options.some(option => option.value === value)) fail('messages.cardAction.notOption', { label: item.label }, item.name)
    } else {
      if (/[\u0000-\u0009\u000b-\u001f\u007f]/.test(value) || (!item.multiline && value.includes('\n'))) fail('messages.cardAction.badCharacters', { label: item.label }, item.name)
      if (chars(value) > item.maxLength) fail('messages.cardAction.tooLong', { label: item.label, count: item.maxLength }, item.name)
    }
    values[item.name] = value
  }
  return { button: { text: pressed.text, ...(pressed.value ? { value: pressed.value } : {}) }, form: values }
}

/** The pictures a card shows, by their ids. */
export const cardImages = card => (card?.elements ?? []).filter(item => item?.type === 'image').map(item => item.fileId)
