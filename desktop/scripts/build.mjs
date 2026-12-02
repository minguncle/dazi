import { mkdir, rm, writeFile } from 'node:fs/promises'
import { assets, readAsset } from './shell-assets.mjs'

const dist = new URL('../dist/', import.meta.url)
const output = await Promise.all(assets.map(readAsset))
await rm(dist, { recursive: true, force: true })
await mkdir(new URL('brand/marks/', dist), { recursive: true })
await Promise.all(assets.map((name, i) => writeFile(new URL(name, dist), output[i])))
