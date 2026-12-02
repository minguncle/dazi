import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { appError } from './i18n/index.mjs'

// What the caller sent cannot be used: an invalid request (api.json), each case with words of its own (viking.json).
const invalid = key => appError('REQUEST_INVALID', 400, null, { key })

export function validateNewDocument({ title, content } = {}) {
  if (typeof title !== 'string' || !title.trim() || title.trim().length > 180) {
    throw invalid('viking.document.title')
  }
  if (typeof content !== 'string' || !content.trim()) throw invalid('viking.document.content')
  if (Buffer.byteLength(content, 'utf8') > 400_000) throw invalid('viking.document.tooLong')
  return { title: title.trim(), content }
}

export function isPrivateAddress(address) {
  if (!address) return true
  address = address.toLowerCase()
  // IPv4-mapped IPv6 (::ffff:10.0.0.1) must be judged as the IPv4 address it carries.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(address)
  if (mapped) address = mapped[1]
  if (address === '::1' || address === '::' || address.startsWith('fe80:') || address.startsWith('fc') || address.startsWith('fd') || address.startsWith('::ffff:')) return true
  const parts = address.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return false
  return parts[0] === 10
    || parts[0] === 127
    || (parts[0] === 169 && parts[1] === 254)
    || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
    || (parts[0] === 192 && parts[1] === 168)
    || (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127)
    || parts[0] === 0
    || parts[0] >= 224
}

export async function validatePublicWebUrl(value, lookupFn = lookup) {
  let url
  try { url = new URL(String(value ?? '').trim()) } catch { throw invalid('viking.pageUrl.format') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw invalid('viking.pageUrl.notPublic')
  }
  const hostname = url.hostname.toLowerCase()
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
    throw invalid('viking.pageUrl.private')
  }
  const addresses = isIP(hostname)
    ? [{ address: hostname.replace(/^\[|\]$/g, '') }]
    : await lookupFn(hostname, { all: true, verbatim: true })
  if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) {
    throw invalid('viking.pageUrl.private')
  }
  return url
}

