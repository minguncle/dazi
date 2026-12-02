export function resolveListenAddress(env = process.env) {
  const host = env.POTLUCK_HOST || env.HOST || '127.0.0.1'
  const port = Number((env.POTLUCK_PORT || env.PORT) ?? 8787)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid Potluck port')
  return { host, port }
}
