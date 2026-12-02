export function resolveListenAddress(env = process.env) {
  const host = env.DAZI_HOST || env.HOST || '127.0.0.1'
  const port = Number((env.DAZI_PORT || env.PORT) ?? 8787)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid Dazi port')
  return { host, port }
}
