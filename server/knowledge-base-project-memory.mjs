import { DEFAULT_LOCALE, t } from './i18n/index.mjs'

/**
 * How a context cache's space reads to a person, in `locale`. The general project keeps the name the project store
 * gives it (通用项目, a name the store reserves and compares); a project that is gone is named in the reader's words.
 */
export function projectScopePresentation(scope, state, locale = DEFAULT_LOCALE) {
  const match=/^kbproject:(general|[a-f0-9-]{36}):[a-f0-9]{64}$/.exec(String(scope||''))
  if(!match)return null
  const project=match[1]==='general'?{id:'general',name:'通用项目'}:state.projects.find(p=>p.id===match[1])
  const projectDeleted=!project||Boolean(project.deletedAt)
  const name=project?.name||t(locale,'context.scope.deletedProject')
  return{projectId:match[1],project:name,projectDeleted,scopeLabel:t(locale,projectDeleted?'context.scope.labelDeleted':'context.scope.label',{name})}
}
/**
 * Presentation only: never rewrite historical conversation bodies or scope keys. Each call may end with `{ locale }`,
 * the language its labels are put in (the reader's); without it they are in the default language.
 */
export function createProjectContextRepository(repository,store) {
  async function decorate(row,state,locale){if(!row)return null;return{...row,...projectScopePresentation(row.spaceId,state,locale)}}
  return {
    ...repository,
    async list(input,{locale}={}){const rows=await repository.list(input),state=await store.snapshot();return Promise.all(rows.map(row=>decorate(row,state,locale)))},
    async get(id,scope,{locale}={}){return decorate(await repository.get(id,scope),await store.snapshot(),locale)},
    async save(input,key,id,revision,{locale}={}){return decorate(await repository.save(input,key,id,revision),await store.snapshot(),locale)},
  }
}
