export type ProjectSpaceStatus = 'unimported' | 'importing' | 'imported' | 'imported-unverified' | 'error'

export interface ProjectSpaceCard {
  projectIds?: string[]
  projectNames?: string[]
  projectId?: string | null
  projectName?: string
  bindingRevision?: number
  fixedProject?: boolean
  spaceId: string
  name: string
  description: string | null
  status: ProjectSpaceStatus
  targetUri: string | null
  resourceCheck: 'exists' | 'missing' | 'unknown'
}

/** How a knowledge base's import status is shown: the words' key (shown with t()) and the tag's colour. */
export function spaceStatusPresentation(status: ProjectSpaceStatus) {
  if (status === 'unimported') return { key: 'projects.status.unimported', type: 'info' as const }
  if (status === 'importing') return { key: 'projects.status.importing', type: 'warning' as const }
  if (status === 'error') return { key: 'projects.status.error', type: 'danger' as const }
  return { key: 'projects.status.imported', type: 'success' as const }
}

export function spaceProjectIds(space: ProjectSpaceCard): string[] {
  return space.projectIds ?? (space.projectId ? [space.projectId] : [])
}
export function spaceInProject(space: ProjectSpaceCard, projectId: string): boolean {
  const ids = spaceProjectIds(space)
  return projectId === 'general' ? !ids.length : ids.includes(projectId)
}
