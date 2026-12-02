import { t } from '@/i18n'

export type MemberRole = 'owner' | 'member' | 'viewer'
/** A project's roles, highest first. They are stable values; memberRoleLabel says them in the language shown. */
export const MEMBER_ROLES: readonly MemberRole[] = ['owner', 'member', 'viewer']
const MEMBER_ROLE_KEYS: Record<MemberRole, string> = { owner: 'common.role.owner', member: 'common.role.member', viewer: 'common.role.viewer' }
export const memberRoleLabel = (role: MemberRole) => MEMBER_ROLE_KEYS[role] ? t(MEMBER_ROLE_KEYS[role]) : String(role)
export interface IdentityUser {
  id: string
  name: string
  /** 'manual': set by the person or an administrator and kept across logins; 'login': follows the OIDC provider. */
  nameSource?: 'login' | 'manual' | null
  enterprise: string | null
  departments: UserDepartment[]
  isAdmin: boolean
  disabled: boolean
  createdAt: string
  lastLoginAt: string | null
  /** How the person signs in; null for someone without a login name yet. Never the password. */
  account?: UserAccount | null
  projects: { id: string; name: string; role: MemberRole; direct: boolean }[]
}
export interface UserAccount { login: string; email: string | null; hasPassword: boolean; mustChangePassword: boolean }
export interface ProjectMember {
  userId: string
  role: MemberRole
  addedBy: string | null
  createdAt: string
  user: Pick<IdentityUser, 'id' | 'name' | 'enterprise'> | null
}
export interface ProjectInvite {
  id: string
  role: MemberRole
  expiresAt: string
  maxUses: number | null
  usedCount: number
  createdBy: string | null
  createdAt: string
}
export type ProjectScope = string[] | '*'
export interface SystemClient {
  id: string
  name: string
  readProjects: ProjectScope
  writeProjects: ProjectScope
  enabled: boolean
  createdAt: string
  updatedAt: string
  lastUsedAt: string | null
  rotating: boolean
}
export type DepartmentRole = 'head' | 'member'
/** A department's roles; departmentRoleLabel says them in the language shown. */
export const DEPARTMENT_ROLES: readonly DepartmentRole[] = ['head', 'member']
const DEPARTMENT_ROLE_KEYS: Record<DepartmentRole, string> = { head: 'common.role.head', member: 'common.role.member' }
export const departmentRoleLabel = (role: DepartmentRole) => DEPARTMENT_ROLE_KEYS[role] ? t(DEPARTMENT_ROLE_KEYS[role]) : String(role)
export interface Department { id: string; name: string; parentId: string | null; memberCount: number; heads: { id: string; name: string }[]; spaceProjectId: string | null }
export interface DepartmentMember { userId: string; role: DepartmentRole; user: { id: string; name: string; enterprise: string | null } }
export interface UserDepartment { id: string; name: string; role: DepartmentRole }
export type GrantSubject = 'user' | 'department'
export type GrantResource = 'project' | 'client'
export interface Grant { id: string; subjectType: GrantSubject; subjectId: string; subjectName: string; resourceType: GrantResource; resourceId: string; resourceName: string; role: MemberRole; createdAt: string }
export type AccessSourceType = 'admin' | 'direct' | 'department' | 'client' | 'department-space'
export interface AccessSource { type: AccessSourceType; role: MemberRole; label: string }
export interface AccessEntry { project: { id: string; name: string; client: string; departmentId: string | null }; role: MemberRole; sources: AccessSource[] }
export type PromotionStatus = 'pending' | 'approved' | 'rejected' | 'revoked'
export interface Promotion { id: string; projectId: string; projectName: string; uri: string; title: string; target: 'company' | 'department' | 'user'; userName?: string | null; departmentId: string | null; departmentName: string | null; status: PromotionStatus; requestedBy: { kind: 'user' | 'system'; id: string; name: string }; note: string; createdAt: string; decidedBy: { id: string; name: string } | null; decidedAt: string | null }
export interface IdentityProject { id: string; name: string; client?: string; departmentId?: string | null }
