import '@testing-library/dom'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const isolatedHome = mkdtempSync(join(tmpdir(), 'zy-vitest-'))
process.env.POTLUCK_HOME = isolatedHome
for (const key of ['POTLUCK_TOKEN', 'POTLUCK_URL', 'POTLUCK_PROJECT', 'POTLUCK_SESSION_ID']) delete process.env[key]
// The Skill's command line, hooks and MCP server speak the language POTLUCK_LANG names, else the person's setting, else
// the system's (docs/i18n.md). Their tests assert the Chinese words, so every child process speaks Chinese unless the
// test names another language (POTLUCK_LANG: 'en'): none depends on the machine's language.
process.env.POTLUCK_LANG = 'zh-CN'

// Hook code also checks client configuration and transcript locations. Keep those reads inside the same
// disposable home while leaving per-test explicit paths and Python's executable lookup untouched.
process.env.HOME = isolatedHome
process.env.USERPROFILE = isolatedHome
process.env.APPDATA = join(isolatedHome, 'AppData', 'Roaming')
process.env.LOCALAPPDATA = join(isolatedHome, 'AppData', 'Local')
process.env.XDG_CONFIG_HOME = join(isolatedHome, '.config')
process.env.CLAUDE_CONFIG_DIR = join(isolatedHome, '.claude')
process.env.CODEX_HOME = join(isolatedHome, '.codex')
process.env.ANTIGRAVITY_CONFIG_DIR = join(isolatedHome, '.gemini', 'config')
process.env.DSH_HOME = join(isolatedHome, '.dsh')
process.env.CLAUDE_DESKTOP_CONFIG = join(isolatedHome, 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json')
