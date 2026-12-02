import type { Problem } from '@/i18n/problem'
import type { ProjectSpaceCard } from './project-space-types'

export interface KnowledgeBaseProject {
  id: string
  name: string
  description: string | null
  client?: string
  industry?: string
  /** Where the project shows in the directory people ask to join from: department (default), company or hidden. */
  listing?: string
  revision: number
  departmentId?: string | null
  /** Entries under the project's 沉淀/; null until the server has counted them. */
  noteCount?: number | null
  count: number
  importedCount: number
  availableCount: number
  unimportedCount: number
  errorCount: number
}
export interface KnowledgeBaseQuery {
  kbProject: string
  kbQ: string
  kbState: string
}
export interface KnowledgeBaseQueryProps {
  queryMode?: 'native' | 'router'
  kbProject?: string
  kbQ?: string
  kbState?: string
}
/** A plugin's words in every language, as the server sends them beside the request's own (docs/plugins.md). */
export type PluginWords = Partial<Record<'zh-CN' | 'en', string>>
export interface ProjectPluginParam {
  type: 'string' | 'integer' | 'number' | 'boolean'; default?: unknown; minimum?: number; maximum?: number; secret?: boolean; optional?: boolean
  title?: string; titleIn?: PluginWords; description?: string; descriptionIn?: PluginWords
}
export interface ProjectPlugin {
  id: string
  name: string
  nameIn?: PluginWords
  description: string
  descriptionIn?: PluginWords
  owner?: string
  ownerIn?: PluginWords
  projectParams: Record<string, ProjectPluginParam>
  available: boolean
  reason?: string
  binding: { params: Record<string, unknown>; enabled: boolean } | null
}
export interface ProjectPluginSubmission { id: string; enabled: boolean; params: Record<string, unknown> }
export type ProjectDialog =
  | { kind: 'create' }
  | { kind: 'members'; project: KnowledgeBaseProject }
  | { kind: 'edit' | 'delete' | 'rotate'; project: KnowledgeBaseProject }
  | { kind: 'download'; project: KnowledgeBaseProject; members: ProjectSpaceCard[]; loading: boolean; changed: boolean; error: Problem }
  | { kind: 'bind'; space: ProjectSpaceCard }
  | { kind: 'bulk'; project: KnowledgeBaseProject; candidates: ProjectSpaceCard[] }
  | { kind: 'plugins'; project: KnowledgeBaseProject; loading: boolean; error: Problem; plugins: ProjectPlugin[] }
export interface ProjectDialogSubmission {
  name?: string
  description?: string
  client?: string
  industry?: string
  /** Where the project shows in the directory people ask to join from: department (default), company or hidden. */
  listing?: string
  projectIds?: string[]
  spaceIds?: string[]
  plugins?: ProjectPluginSubmission[]
}
