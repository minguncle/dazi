import { randomUUID } from 'node:crypto'
import { addMarkdownResource } from './openviking.mjs'
import { verifyImportedContent } from './content-readiness.mjs'
import { isProjectUriWithin } from './knowledge-base-project-access.mjs'
import { appError } from './i18n/index.mjs'

// Codes and words of their own (viking.json) and, as before, no HTTP status: the operation running the write records how it ended.
const statusless = error => { delete error.statusCode; return error }

export function createProjectContentWriter({ addMarkdown = addMarkdownResource, saveMapping, verifyContent = verifyImportedContent }) {
  return async (input, source, config) => {
    if (input.kind !== 'ov-add') throw statusless(appError('VIKING_WRITE_UNSUPPORTED'))
    await config.authorizationGuard?.()
    const result = await addMarkdown(config, {
      tags: ['性质=AI加工'], content: input.content, fileName: input.title, parent: source.targetUri,
      targetUri: `${source.targetUri}/project-upload-${randomUUID()}`,
    })
    const uri = result.root_uri ?? result.uri
    if (!isProjectUriWithin(uri, source.targetUri) || isProjectUriWithin(source.targetUri, uri)) {
      throw statusless(appError('VIKING_RESOURCE_URI_INVALID'))
    }
    const created = { title: input.title, openviking: { state: 'created', resourceUri: uri, targetUri: source.targetUri } }
    await config.onCreated?.(created)
    await config.authorizationGuard?.()
    await saveMapping(source.id, randomUUID(), uri)
    await verifyContent(uri, config)
    await config.authorizationGuard?.()
    return { ...created, openviking: { ...created.openviking, state: 'ready' } }
  }
}
