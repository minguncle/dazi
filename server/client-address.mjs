import { BlockList, isIP, SocketAddress } from 'node:net'

const warned = new Set()
function warnOnce(message) {
  if (!warned.has(message)) console.warn(message)
  warned.add(message)
}

function canonicalIp(value) {
  const ip = String(value ?? '').trim()
  if (ip.includes('%')) return null
  switch (isIP(ip)) {
    case 4: return ip
    case 6: return new SocketAddress({ address: ip, family: 'ipv6' }).address.replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/, '$1')
    default: return null
  }
}

export function clientAddress(env = process.env) {
  const ranges = { ipv4: new BlockList(), ipv6: new BlockList() }
  for (const part of (env.POTLUCK_TRUSTED_PROXIES ?? '127.0.0.0/8,::1/128').split(',')) {
    const item = part.trim()
    if (!item) continue
    const [host, prefix, ...extra] = item.split('/')
    const version = isIP(host), ip = canonicalIp(host)
    const bits = version === 6 ? 128 : 32
    const length = prefix === undefined ? bits : Number(prefix)
    if (!version || !ip || extra.length || (prefix !== undefined && !/^\d+$/.test(prefix)) || length > bits) {
      warnOnce(`Ignoring invalid POTLUCK_TRUSTED_PROXIES entry: ${JSON.stringify(item)}`)
      continue
    }
    // A subnet wholly inside the mapped /96 is equivalent to an IPv4 subnet. Wider IPv6 CIDRs stay IPv6.
    if (version === 6 && isIP(ip) === 4 && length >= 96) ranges.ipv4.addSubnet(ip, length - 96, 'ipv4')
    else if (version === 6) ranges.ipv6.addSubnet(host, length, 'ipv6')
    else ranges.ipv4.addSubnet(ip, length, 'ipv4')
  }
  const header = (env.POTLUCK_CLIENT_IP_HEADER ?? 'x-real-ip').trim().toLowerCase()
  if (!['x-real-ip', 'x-forwarded-for'].includes(header)) warnOnce('Invalid POTLUCK_CLIENT_IP_HEADER; using only the socket peer')
  const trusted = ip => {
    const family = isIP(ip) === 4 ? 'ipv4' : 'ipv6'
    return ranges[family].check(ip, family)
  }
  return req => {
    const peer = canonicalIp(req.socket?.remoteAddress)
    if (!peer) return 'unknown'
    if (!trusted(peer)) return peer
    if (header === 'x-real-ip') return canonicalIp(req.get(header)) ?? peer
    if (header !== 'x-forwarded-for') return peer
    const hops = String(req.get(header) ?? '').split(',').map(canonicalIp)
    if (hops.includes(null)) return peer
    for (let i = hops.length - 1; i >= 0; i--) if (!trusted(hops[i])) return hops[i]
    return hops[0]
  }
}

/** IPv6 privacy addresses on a single /64 share their limit. Keep the full client address outside counters. */
export function addressBucket(value) {
  const ip = canonicalIp(value)
  if (!ip || isIP(ip) === 4) return ip ?? value
  // URL writes a dotted IPv6 tail as two hex groups. Expand :: before taking the high 64 bits.
  const [left, right] = new URL(`http://[${ip}]`).hostname.slice(1, -1).split('::')
  const groups = left ? left.split(':') : []
  const tail = right ? right.split(':') : []
  if (right !== undefined) groups.push(...Array(8 - groups.length - tail.length).fill('0'), ...tail)
  return groups.slice(0, 4).join(':') + '::/64'
}
