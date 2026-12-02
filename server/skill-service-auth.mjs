import { createHmac, timingSafeEqual } from 'node:crypto'

function accessError(statusCode, message) {
  const error = new Error(message)
  error.statusCode = statusCode
  return error
}

function secureEqual(actual, expected) {
  const left = Buffer.from(String(actual ?? ''))
  const right = Buffer.from(String(expected ?? ''))
  return left.length === right.length && timingSafeEqual(left, right)
}

function bearerToken(authorization) {
  return /^Bearer\s+(.+)$/i.exec(String(authorization ?? '').trim())?.[1]?.trim() ?? ''
}

/** Creates a write credential bound to exactly one knowledge base and OpenViking target. */
export function createBoundSkillToken(secret, { spaceId, targetUri }) {
  const signingSecret = String(secret ?? '').trim()
  const stableSpaceId = String(spaceId ?? '').trim()
  const stableTargetUri = String(targetUri ?? '').trim().replace(/\/$/, '')
  if (!signingSecret || !stableSpaceId || !stableTargetUri.startsWith('viking://resources/')) {
    throw new Error('Skill 服务凭证绑定参数无效')
  }
  return createHmac('sha256', signingSecret)
    .update(`knowledge-base-write\n${stableSpaceId}\n${stableTargetUri}`)
    .digest('base64url')
}

export function authorizeBoundSkill({ authorization, secret, spaceId, targetUri }) {
  const expected = createBoundSkillToken(secret, { spaceId, targetUri })
  if (!secureEqual(bearerToken(authorization), expected)) {
    throw accessError(401, 'Skill 调用凭证无效或与当前知识库不匹配。知识库迁到新目录或重置凭证后，请在搭伙重新下载该知识库的 Skill。')
  }
}

function normalizeApiBase(value) {
  let url
  try { url = new URL(String(value ?? '').trim()) } catch { throw new Error('Skill 平台服务地址格式无效') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Skill 平台服务地址格式无效')
  }
  return url.toString().replace(/\/$/, '')
}

/** Resolves the user-facing gateway URL so a downloaded Skill never depends on the internal 8787 address. */
export function resolvePlatformApiBaseUrl({ configuredUrl, referer, origin, forwardedProto, forwardedHost, protocol, host }) {
  if (String(configuredUrl ?? '').trim()) return normalizeApiBase(configuredUrl)
  for (const candidate of [referer, origin]) {
    if (!candidate) continue
    try { return normalizeApiBase(new URL('/api/ov-platform', candidate).toString()) } catch { /* try headers */ }
  }
  const resolvedHost = String(forwardedHost || host || '').split(',')[0].trim()
  const resolvedProtocol = String(forwardedProto || protocol || 'http').split(',')[0].trim()
  if (!resolvedHost) throw new Error('无法确定 Skill 平台服务地址，请配置 POTLUCK_PUBLIC_URL')
  return normalizeApiBase(`${resolvedProtocol}://${resolvedHost}/api/ov-platform`)
}
