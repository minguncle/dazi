import { createServer } from 'node:http'
import { extname } from 'node:path'
import { assets, readAsset } from './shell-assets.mjs'

const port = Number(process.env.PORT || 18960)
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png' }

createServer(async (req, res) => {
  const path = req.url.split('?')[0]
  const name = path === '/' ? 'chrome.html' : path.slice(1)
  if (!assets.includes(name)) return res.writeHead(404).end()
  try {
    const body = await readAsset(name)
    res.writeHead(200, { 'Content-Type': mime[extname(name)], 'Cache-Control': 'no-store' }).end(body)
  } catch {
    res.writeHead(500).end('Unable to read shell resource')
  }
}).listen(port, '127.0.0.1', () => console.log(`Desktop shell at http://127.0.0.1:${port}`))
