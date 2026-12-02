// The Skill's scripts copied into a test's own Skill directory, with what they need next to them: potluck.py imports
// potluck_i18n, which reads the dictionaries in locales/ beside it (docs/i18n.md), as in a real package.
import { copyFile, cp, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SKILL_ASSETS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'server', 'skill-assets')

/** Copies `names` (potluck.py, potluck_mcp.py …) from server/skill-assets into `scripts`, with the words module and its dictionaries. */
export async function copySkillScripts(scripts, names) {
  await mkdir(scripts, { recursive: true })
  for (const name of [...new Set([...names, 'potluck_i18n.py'])]) await copyFile(join(SKILL_ASSETS, name), join(scripts, name))
  await cp(join(SKILL_ASSETS, 'locales'), join(scripts, 'locales'), { recursive: true })
}
