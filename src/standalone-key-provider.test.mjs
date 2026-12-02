// @vitest-environment node
import { expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { access, chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPluginKeyProvider } from '../server/plugin-secrets.mjs'

it('共享密钥文件存在时插件 provider 都读取原文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'potluck-keys-'))
  try {
    const plugin = randomBytes(32)
    await writeFile(join(dir, 'plugin-secrets.key'), plugin, { mode: 0o600 })
    await chmod(dir, 0o500)
    await expect(createPluginKeyProvider(join(dir, 'plugin-secrets.key'))()).resolves.toEqual(plugin)
  } finally {
    await chmod(dir, 0o700)
    await rm(dir, { recursive: true, force: true })
  }
})

it.skipIf(process.platform === 'win32')('只读密钥目录缺文件时报错且不生成新文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'potluck-keys-readonly-'))
  const readonlyDir = process.platform === 'linux' ? '/proc' : dir
  try {
    if (readonlyDir === dir) await chmod(dir, 0o500)
    const pluginPath = join(readonlyDir, 'potluck-plugin-secrets.key')
    await expect(createPluginKeyProvider(pluginPath)()).rejects.toMatchObject({ statusCode: 503 })
    await expect(access(pluginPath)).rejects.toThrow()
  } finally {
    await chmod(dir, 0o700)
    await rm(dir, { recursive: true, force: true })
  }
})
