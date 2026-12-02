export interface BoundSkillIdentity {
  spaceId: string
  targetUri: string
}

export function createBoundSkillToken(secret: string, identity: BoundSkillIdentity): string

export function authorizeBoundSkill(input: BoundSkillIdentity & {
  authorization?: string
  secret: string
}): void

export function resolvePlatformApiBaseUrl(input: {
  configuredUrl?: string
  referer?: string
  origin?: string
  forwardedProto?: string
  forwardedHost?: string
  protocol?: string
  host?: string
}): string
