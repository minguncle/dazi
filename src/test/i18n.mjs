// Tests and the two pages' languages (docs/i18n.md). A page read from disk has no words and no runtime yet: the
// server writes them in when it sends the page. Tests that run a page from disk in JSDOM go through these, with the
// language they assert in, so a test never depends on the machine's language or on the default.
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localizeTemplate, messages, pageData, pageMessages, t } from '../../server/i18n/index.mjs'
import { createPotluckI18n } from '../../server/i18n/runtime.mjs'

export { t, messages }

/**
 * panel.html prepared for `locale` the way the server prepares it (its words, the runtime, `<html lang>`); the
 * page's other placeholders (__NONCE__, __AVATARS__ …) are left for the test to fill as it always has. Made once per
 * language and setting in a test file: a case that opens the panel several times reads and fills the megabyte once.
 */
const preparedPanels = new Map()
export function panelTemplate({ locale = 'zh-CN', setting = 'auto' } = {}) {
  const id = `${locale}|${setting}`
  if (!preparedPanels.has(id)) {
    preparedPanels.set(id, readFile(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'server', 'skill-assets', 'panel.html'), 'utf8').then(raw =>
      localizeTemplate(raw.replaceAll('\r\n', '\n'), locale).replace('__I18N_DATA__', () => pageData({ locale, setting, namespaces: ['common', 'panel'] }))))
    preparedPanels.get(id).catch(() => preparedPanels.delete(id))
  }
  return preparedPanels.get(id)
}

/**
 * The runtime a page has, for code cut out of a page and run on its own: `{ t, fmt, ... }` in `locale`, with the
 * strings of `namespaces`. Hand `t` and `fmt` to the function the test builds.
 */
export function pageI18n(locale = 'zh-CN', { namespaces = ['common', 'panel', 'home'], document = null } = {}) {
  return createPotluckI18n({ locale, messages: pageMessages(namespaces) }, { document })
}
