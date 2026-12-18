import { createHash } from 'node:crypto'
import { appError, localeForUser, t } from './i18n/index.mjs'

/**
 * 花名册: each person's own entry (name, post, the projects they look after) in the company knowledge base.
 * Written by the server on the person's behalf, since everyone only reads that project; a fixed requestId
 * per person means a new version replaces the old one. It is written in the person's language (`profile.locale`,
 * the language of the request that fills it in, else their own); its type and kind (实体, 花名册) are values the
 * knowledge base sorts by, the same in every language.
 */
export async function writeRosterEntry({ user, profile, projectName, projects, access, context }) {
  const project = projectName && (await projects()).find(p => p.name === projectName)
  if (!project) throw projectName ? appError('PROJECT_ROSTER_MISSING', 503, { name: projectName }) : appError('PROJECT_ROSTER_MISSING', 503, null, { key: 'projects.roster.noCompanyProject' })
  const locale = profile.locale ?? localeForUser(user)
  const scope = await access.serverScope(project.id, { kind: 'user', id: user.id, name: user.name, role: 'member', locale })
  const title = t(locale, 'projects.roster.title', { name: user.name }), unset = t(locale, 'projects.roster.unset')
  const content = [`# ${title}`, '', `- ${t(locale, 'projects.roster.name', { name: user.name })}`, `- ${t(locale, 'projects.roster.post', { post: profile.title || unset })}`,
    `- ${t(locale, 'projects.roster.account', { id: user.id })}`, '', `## ${t(locale, 'projects.roster.projects')}`, '', profile.intro || unset, ''].join('\n')
  const requestId = `roster-${createHash('sha256').update(String(user.id)).digest('hex').slice(0, 32)}`
  const result = await context.import(scope, { title, content, type: '实体', kind: '花名册', author: user.name, requestId }, undefined, { nature: '原始' })
  return { project: project.name, uri: result.uri }
}
