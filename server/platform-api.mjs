/**
 * The management page's platform calls under /api: the deployment's settings as the page may see them, the
 * OpenViking resources, a resource's sync interval and the resource chat (application.mjs registers them where they
 * always were, behind the management guard). Refusals are said in the request's language (platform.json PLATFORM_*);
 * errors made elsewhere without a status of their own (OpenViking's, the resource chat's) keep their words and answer
 * 400, as the page has always shown them.
 */
import { appError, errorBody, errorMessage, isAppError, localeOf, publicCode } from './i18n/index.mjs'

/** Explicit allowlist prevents OAuth tokens and future server-only settings from reaching the browser. */
export function clientConfig(config) {
  return {
    openvikingUrl: config.openvikingUrl ?? '',
    userApiKey: '',
    modelProxyUrl: config.modelProxyUrl ?? '',
    modelApiKey: '',
    modelName: config.modelName ?? '',
    hasUserApiKey: Boolean(config.userApiKey),
    hasModelApiKey: Boolean(config.modelApiKey),
  }
}

/** A route's handler with its errors answered: in the request's language, the status the error has or 400. */
export function platformGuard(handler) {
  return async (req, res) => {
    try { await handler(req, res) } catch (error) {
      // OpenViking's errors have words of their own (viking.json) but no status: they too are said, in the request's language.
      const unplaced = !error?.statusCode && isAppError(error) ? { error: errorMessage(error, localeOf(req)), ...(publicCode(error) ? { code: publicCode(error) } : {}) } : null
      res.status(error?.statusCode || 400).json(unplaced ?? (error?.statusCode || isAppError(error) ? errorBody(req, error) : { error: String(error?.message ?? error) }))
    }
  }
}

/**
 * `config()` the deployment's settings, `viking(config, action, payload)` OpenViking, `resourceSettings` a resource's
 * sync interval, `chat` the resource chat, `modelReady()` whether a chat model is set up.
 */
export function registerPlatformApiRoutes(app, { config, viking, resourceSettings, chat, modelReady }) {
  const guard = platformGuard
  const resourceUri = value => typeof value === 'string' && value.startsWith('viking://resources')
  app.get('/api/config', guard(async (_, res) => res.json({ config: clientConfig(await config()) })))
  app.put('/api/config', (req, res) => res.status(409).json(errorBody(req, appError('PLATFORM_CONFIG_READ_ONLY', 409))))
  app.get('/api/resources', guard(async (_, res) => { const rows = await viking(await config(), 'ls'); res.json({ resources: rows.filter((row) => row.uri !== 'viking://resources').map((row) => ({ uri: row.uri, name: row.name || row.uri.split('/').pop(), isDir: row.isDir, updated: row.modTime })) }) }))
  app.get('/api/resources/stat', guard(async (req, res) => { if (!resourceUri(req.query.uri)) throw appError('PLATFORM_RESOURCE_URI_INVALID'); res.json(await viking(await config(), 'stat', { uri: req.query.uri })) }))
  app.get('/api/resources/content', guard(async (req, res) => { if (!resourceUri(req.query.uri)) throw appError('PLATFORM_RESOURCE_URI_INVALID'); res.json(await viking(await config(), 'read', { uri: req.query.uri, offset: Number(req.query.offset ?? 0), limit: Number(req.query.limit ?? -1) })) }))
  app.post('/api/resources/find', guard(async (req, res) => { if (!String(req.body.query ?? '').trim()) throw appError('PLATFORM_QUERY_MISSING'); res.json(await viking(await config(), 'find', { query: req.body.query, targetUri: req.body.targetUri, limit: Number(req.body.limit ?? 10) })) }))
  app.post('/api/resources/search', guard(async (req, res) => { if (!String(req.body.query ?? '').trim()) throw appError('PLATFORM_QUERY_MISSING'); res.json(await viking(await config(), 'search', { query: req.body.query, targetUri: req.body.targetUri, limit: Number(req.body.limit ?? 10) })) }))
  app.get('/api/resource-settings', guard(async (req, res) => { if (!req.query.uri) throw appError('PLATFORM_RESOURCE_URI_MISSING'); res.json(await resourceSettings.get(req.query.uri)) }))
  app.put('/api/resource-settings', guard(async (req, res) => { const { uri, intervalMinutes } = req.body; if (!resourceUri(uri) || !Number.isInteger(intervalMinutes) || intervalMinutes < 1) throw appError('PLATFORM_RESOURCE_SETTINGS_INVALID'); await resourceSettings.save(uri, intervalMinutes); res.json({ ok: true }) }))
  app.get('/api/chat/resource-libraries', guard(async (_, res) => res.json({ libraries: await chat.libraries(await config()) })))
  app.post('/api/chat', guard(async (req, res) => {
    if (!modelReady()) return res.status(503).json(errorBody(req, appError('PLATFORM_MODEL_UNAVAILABLE', 503)))
    res.json(await chat.chat(await config(), req.body, { locale: localeOf(req) }))
  }))
}
