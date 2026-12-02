// A stand-in for one bucket of an S3-compatible service, for the tests: path-style addresses (/<bucket>/<key>),
// Signature V4 checked the way S3 checks it (in the Authorization header as the SDK sends it, and in the query of a
// presigned address, with its expiry), Content-MD5 checked where a request carries one, and only keys under the prefix
// the credentials may touch. The bucket is private: nothing is read without a signature. What it keeps is open to the
// test: objects, unfinished uploads and every request.
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'

const hmac = (key, value) => createHmac('sha256', key).update(value).digest()
const sha256Hex = value => createHash('sha256').update(value).digest('hex')
const md5 = data => createHash('md5').update(data)
const escape = value => encodeURIComponent(value).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
const xmlText = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const unxml = value => String(value).replace(/&(quot|apos|lt|gt|amp|#(\d+));/g, (_m, name, code) => code ? String.fromCharCode(Number(code)) : { quot: '"', apos: "'", lt: '<', gt: '>', amp: '&' }[name])
const tag = (xml, name) => { const found = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml); return found ? unxml(found[1]) : '' }
const NS = 'xmlns="http://s3.amazonaws.com/doc/2006-03-01/"'
const xmlError = (code, message) => `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${xmlText(message)}</Message><RequestId>fake-${randomBytes(4).toString('hex')}</RequestId></Error>`
const amzTime = value => Date.UTC(+value.slice(0, 4), +value.slice(4, 6) - 1, +value.slice(6, 8), +value.slice(9, 11), +value.slice(11, 13), +value.slice(13, 15))

export async function startFakeS3({ bucket = 'potluck-files-test', region = 'us-east-1', prefix = 'potluck/test/', accessKeyId = 'AKIA-test-id', secretAccessKey = 'test-secret', origins = [], now = () => Date.now() } = {}) {
  const objects = new Map(), uploads = new Map(), requests = []
  // What goes wrong next: part uploads ('reset', 500, 403, 'damaged': bytes changed on the way, so its Content-MD5 no
  // longer fits), downloads ('cut' halfway, 403), and a hook run on each part.
  const faults = { part: [], get: [], onPart: null }
  const send = (res, status, body = '', headers = {}) => { res.writeHead(status, { 'x-amz-request-id': 'fake', ...(body && !headers['Content-Type'] ? { 'Content-Type': 'application/xml' } : {}), ...headers }); res.end(body) }
  const signingKey = day => ['s3', 'aws4_request'].reduce(hmac, hmac(hmac(`AWS4${secretAccessKey}`, day), region))

  // The canonical request as S3 builds it: the path as sent, the query sorted and escaped, the signed headers only.
  function canonical(req, rawPath, query, signedHeaders, payload) {
    const pairs = query.map(([k, v]) => [escape(k), escape(v)]).sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    const headers = signedHeaders.map(name => `${name}:${String(req.headers[name] ?? '').trim().replace(/\s+/g, ' ')}\n`).join('')
    return `${req.method}\n${rawPath}\n${pairs.map(([k, v]) => `${k}=${v}`).join('&')}\n${headers}\n${signedHeaders.join(';')}\n${payload}`
  }
  function check(credential, date, signature, request) {
    const [id, day, signedRegion, service, terminator] = String(credential ?? '').split('/')
    if (id !== accessKeyId) return 'InvalidAccessKeyId'
    if (signedRegion !== region || service !== 's3' || terminator !== 'aws4_request' || String(date ?? '').slice(0, 8) !== day) return 'SignatureDoesNotMatch'
    const scope = `${day}/${region}/s3/aws4_request`
    const expected = hmac(signingKey(day), `AWS4-HMAC-SHA256\n${date}\n${scope}\n${sha256Hex(request)}`).toString('hex')
    return expected === signature ? '' : 'SignatureDoesNotMatch'
  }
  // '' when the request is signed right for this bucket and allowed; otherwise the S3 error code it gets.
  function verify(req, rawPath, url, key) {
    const all = [...url.searchParams.entries()]
    let denied
    if (url.searchParams.has('X-Amz-Signature')) {
      if (url.searchParams.get('X-Amz-Algorithm') !== 'AWS4-HMAC-SHA256') return 'AccessDenied'
      const date = url.searchParams.get('X-Amz-Date') ?? '', at = amzTime(date)
      if (!Number.isFinite(at) || now() > at + Number(url.searchParams.get('X-Amz-Expires')) * 1000) return 'AccessDenied'
      const signed = String(url.searchParams.get('X-Amz-SignedHeaders') ?? '').split(';')
      denied = check(url.searchParams.get('X-Amz-Credential'), date, url.searchParams.get('X-Amz-Signature'), canonical(req, rawPath, all.filter(([k]) => k !== 'X-Amz-Signature'), signed, 'UNSIGNED-PAYLOAD'))
    } else {
      const auth = /^AWS4-HMAC-SHA256 Credential=([^,]+),\s*SignedHeaders=([^,]+),\s*Signature=([0-9a-f]+)$/.exec(String(req.headers.authorization ?? ''))
      if (!auth) return 'AccessDenied'
      denied = check(auth[1], req.headers['x-amz-date'], auth[3], canonical(req, rawPath, all, auth[2].split(';'), String(req.headers['x-amz-content-sha256'] ?? '')))
    }
    if (denied) return denied
    return key.startsWith(prefix) ? '' : 'AccessDenied'
  }
  const readBody = req => new Promise((resolve, reject) => { const chunks = []; req.on('data', chunk => chunks.push(chunk)); req.on('end', () => resolve(Buffer.concat(chunks))); req.on('error', reject) })
  const badDigest = (req, data) => req.headers['content-md5'] !== undefined && req.headers['content-md5'] !== md5(data).digest('base64')
  const etagOf = data => `"${md5(data).digest('hex')}"`

  const server = createServer(async (req, res) => {
    try {
      const origin = req.headers.origin
      if (origin && origins.includes(origin)) res.setHeader('Access-Control-Allow-Origin', origin)
      const rawPath = req.url.split('?')[0]
      const url = new URL(req.url, 'http://fake')
      if (req.method === 'OPTIONS') {
        if (!origins.includes(origin)) return send(res, 403, xmlError('AccessForbidden', 'CORSResponse: This CORS request is not allowed.'))
        return send(res, 200, '', { 'Access-Control-Allow-Methods': 'GET, PUT, HEAD', 'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] ?? '', 'Access-Control-Max-Age': '600' })
      }
      if (!rawPath.startsWith(`/${bucket}/`)) return send(res, 404, xmlError('NoSuchBucket', 'The specified bucket does not exist.'))
      const key = decodeURIComponent(rawPath.slice(`/${bucket}/`.length))
      const denied = verify(req, rawPath, url, key)
      const data = denied ? Buffer.alloc(0) : await readBody(req)
      const q = url.searchParams
      requests.push({ method: req.method, key, query: Object.fromEntries(q), headers: req.headers, bytes: data.length, denied })
      if (denied) return send(res, 403, req.method === 'HEAD' ? '' : xmlError(denied, denied))
      if (req.method === 'POST' && q.has('uploads')) {
        const uploadId = randomBytes(12).toString('hex')
        uploads.set(uploadId, { key, parts: new Map(), contentType: req.headers['content-type'] ?? 'application/octet-stream' })
        return send(res, 200, `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult ${NS}><Bucket>${bucket}</Bucket><Key>${xmlText(key)}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`)
      }
      if (q.has('uploadId')) {
        const upload = uploads.get(q.get('uploadId'))
        if (!upload || upload.key !== key) return send(res, 404, req.method === 'HEAD' ? '' : xmlError('NoSuchUpload', 'The specified upload does not exist.'))
        if (req.method === 'PUT') {
          const fault = faults.part.shift()
          await faults.onPart?.(Number(q.get('partNumber')))
          if (fault === 'reset') return req.socket.destroy()
          if (fault === 500) return send(res, 500, xmlError('InternalError', 'try again'))
          if (fault === 403) return send(res, 403, xmlError('AccessDenied', 'Request has expired'))
          if (fault === 'damaged' || badDigest(req, data)) return send(res, 400, xmlError('BadDigest', 'The Content-MD5 you specified did not match what we received.'))
          const etag = etagOf(data)
          upload.parts.set(Number(q.get('partNumber')), { data, etag })
          return send(res, 200, '', { ETag: etag })
        }
        if (req.method === 'GET') {
          const max = Number(q.get('max-parts') ?? 1000), marker = Number(q.get('part-number-marker') ?? 0)
          const all = [...upload.parts.entries()].sort(([a], [b]) => a - b).filter(([n]) => n > marker)
          const page = all.slice(0, max), truncated = all.length > max
          return send(res, 200, `<?xml version="1.0" encoding="UTF-8"?><ListPartsResult ${NS}><Bucket>${bucket}</Bucket><Key>${xmlText(key)}</Key><UploadId>${q.get('uploadId')}</UploadId><PartNumberMarker>${marker}</PartNumberMarker>${truncated ? `<NextPartNumberMarker>${page.at(-1)[0]}</NextPartNumberMarker>` : ''}<MaxParts>${max}</MaxParts><IsTruncated>${truncated}</IsTruncated>${page.map(([n, part]) => `<Part><PartNumber>${n}</PartNumber><ETag>${xmlText(part.etag)}</ETag><Size>${part.data.length}</Size></Part>`).join('')}</ListPartsResult>`)
        }
        if (req.method === 'POST') {
          const listed = [...data.toString().matchAll(/<Part>([\s\S]*?)<\/Part>/g)].map(([, body]) => ({ n: Number(tag(body, 'PartNumber')), etag: tag(body, 'ETag') }))
          if (!listed.length || listed.some(({ n, etag }) => upload.parts.get(n)?.etag !== etag)) return send(res, 400, xmlError('InvalidPart', 'One or more of the specified parts could not be found.'))
          objects.set(key, { data: Buffer.concat(listed.map(({ n }) => upload.parts.get(n).data)), contentType: upload.contentType })
          uploads.delete(q.get('uploadId'))
          return send(res, 200, `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult ${NS}><Bucket>${bucket}</Bucket><Key>${xmlText(key)}</Key><ETag>"done"</ETag></CompleteMultipartUploadResult>`)
        }
        if (req.method === 'DELETE') { uploads.delete(q.get('uploadId')); return send(res, 204) }
      }
      const object = objects.get(key)
      if (req.method === 'PUT') {
        if (badDigest(req, data)) return send(res, 400, xmlError('BadDigest', 'The Content-MD5 you specified did not match what we received.'))
        objects.set(key, { data, contentType: req.headers['content-type'] ?? 'application/octet-stream' })
        return send(res, 200, '', { ETag: etagOf(data) })
      }
      if (req.method === 'DELETE') { objects.delete(key); return send(res, 204) }
      if (!object) return send(res, 404, req.method === 'HEAD' ? '' : xmlError('NoSuchKey', 'The specified key does not exist.'))
      const headers = { ETag: etagOf(object.data), 'Accept-Ranges': 'bytes', 'Content-Type': object.contentType, ...(q.get('response-content-disposition') ? { 'Content-Disposition': q.get('response-content-disposition') } : {}) }
      if (req.method === 'HEAD') { res.writeHead(200, { ...headers, 'Content-Length': String(object.data.length) }); return res.end() }
      const fault = faults.get.shift()
      if (fault === 403) return send(res, 403, xmlError('AccessDenied', 'Request has expired'))
      if (fault === 'cut') { res.writeHead(200, { ...headers, 'Content-Length': String(object.data.length) }); res.write(object.data.subarray(0, Math.floor(object.data.length / 2))); return setTimeout(() => res.destroy(), 20) }
      const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''))
      if (range) {
        const start = Number(range[1]), end = range[2] ? Math.min(Number(range[2]), object.data.length - 1) : object.data.length - 1
        return send(res, 206, object.data.subarray(start, end + 1), { ...headers, 'Content-Range': `bytes ${start}-${end}/${object.data.length}` })
      }
      return send(res, 200, object.data, headers)
    } catch (error) { send(res, 500, xmlError('InternalError', String(error?.message ?? error))) }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const endpoint = `http://127.0.0.1:${server.address().port}`
  return {
    endpoint, objects, uploads, requests, faults,
    config: { enabled: true, bucket, region, prefix, accessKeyId, secretAccessKey, endpoint, publicEndpoint: '', forcePathStyle: true },
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.() }),
  }
}
