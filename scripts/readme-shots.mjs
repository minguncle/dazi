#!/usr/bin/env node
/**
 * The README's screenshots, taken again whenever the panel changes:
 *
 *   docs/img/readme-dm-<language>.png     a direct message: the other person's AI, on duty for them, asks for material;
 *                                         the reader hands it to their own AI (转给 AI / Send to AI), which answers with
 *                                         the file attached
 *   docs/img/readme-group-<language>.png  a group: someone gives a task, the assignee's AI takes it and reports it done
 *                                         with a file, and the person who gave it signs it off (the 搞定 / Done face)
 *
 * in English and in Chinese, 1440×900, light theme. Everything shown is made up: the people, the group and the words
 * are put into the panel fixture (src/panel-open-fixture.mjs, the whole server in memory), and the real page is
 * opened from it in headless Microsoft Edge, driven over the DevTools protocol. Nothing of the panel is changed.
 *
 *   node scripts/readme-shots.mjs [--out docs/img] [--only dm|group] [--locale en|zh-CN] [--edge <path to msedge>]
 *
 * Edge is looked for where Windows, macOS and Linux install it, or given with --edge (or EDGE_PATH). The fixture and
 * Edge each take a free port of their own; Edge runs with a profile of its own in the system's temporary folder,
 * removed afterwards, and only the Edge this script started is closed.
 */
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openPanelFixture } from '../src/panel-open-fixture.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const LOCALES = ['en', 'zh-CN']
export const SIZE = { width: 1440, height: 900 }
const sleep = ms => new Promise(done => setTimeout(done, ms))

/** A person as the services take them (the panel's own principalOf), speaking `locale`. */
export const principal = (person, locale) => ({ kind: 'user', id: person.id, name: person.name, role: 'member', locale })
/** A made-up file id, the 32 hex characters the services expect. */
export const fileId = () => randomBytes(16).toString('hex')

// Made-up people and words, one set per language: people's own words are never translated, so each language has its own.
// `me` is the person whose panel is shown.
export const STORIES = {
  en: {
    people: { me: { id: 'u-mia', name: 'Mia Chen' }, peer: { id: 'u-leo', name: 'Leo Park' }, third: { id: 'u-sara', name: 'Sara Lin' } },
    // What else is in the reader's list, from before: a colleague's message, and a group (each story has its own).
    earlier: 'The new menu photos are in the shared folder. The latte art ones came out best.',
    dm: {
      otherGroup: { name: 'Spring launch', body: 'Venue is confirmed for April 12. Doors at 6 pm.' },
      ask: 'Leo, can we lock the venue for the spring launch this week?',
      aiAsks: "Leo is at the supplier visit all day. Before he locks a venue he wants the shortlist with prices and capacity side by side. Could you send it? He'll decide tonight.",
      aiReply: "Here's the venue shortlist: three venues with prices, capacity and the dates they have free in April. Harbor Hall is the only one that fits 200 on April 12.",
      file: { name: 'Venue shortlist - spring launch.pdf', size: 286720 },
    },
    group: {
      otherGroup: { name: 'Menu tasting', body: 'Tasting moved to Friday 3 pm, same room.' },
      name: 'Spring launch',
      task: "Draft the launch-day run sheet from last year's and share it here by Thursday",
      claim: "On it: starting from last year's run sheet and the new venue's floor plan.",
      done: 'The run sheet is ready: timings, owners for each slot, and a rain plan for the terrace.',
      file: { name: 'Launch-day run sheet.xlsx', size: 48128 },
    },
  },
  'zh-CN': {
    people: { me: { id: 'u-mia', name: '林晓' }, peer: { id: 'u-leo', name: '王磊' }, third: { id: 'u-sara', name: '刘莎' } },
    earlier: '新菜单的照片放共享文件夹了，拉花那几张拍得最好。',
    dm: {
      otherGroup: { name: '春季新品发布', body: '场地确认了，4 月 12 日，晚上六点进场。' },
      ask: '王磊，新品发布会的场地这周能定下来吗？',
      aiAsks: '王磊今天一整天在供应商那边。他定场地之前想先看备选场地的对比，价格和能容纳多少人放在一起。麻烦发一份过来，他今晚定。',
      aiReply: '备选场地的对比在附件里：三个场地的价格、容量和四月的空档。4 月 12 日能坐 200 人的只有港湾会堂。',
      file: { name: '春季发布会备选场地.pdf', size: 286720 },
    },
    group: {
      otherGroup: { name: '新品试吃', body: '试吃改到周五下午三点，还是那间会议室。' },
      name: '春季新品发布',
      task: '照去年的版本起草发布当天的流程表，周四前发到群里',
      claim: '收到，按去年的流程表和新场地的平面图来排。',
      done: '流程表做好了：每个时段的时间和负责人都排上了，露台那段另备了下雨的方案。',
      file: { name: '发布当天流程表.xlsx', size: 48128 },
    },
  },
}

/** Where Edge is: --edge / EDGE_PATH, else where each system installs it. */
export function edgePath(given = process.env.EDGE_PATH) {
  if (given) return given
  const places = process.platform === 'win32'
    ? ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe']
    : process.platform === 'darwin' ? ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
      : ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable', '/opt/microsoft/msedge/msedge']
  const found = places.find(place => existsSync(place))
  if (!found) throw new Error('Microsoft Edge was not found: give its path with --edge <path> or EDGE_PATH')
  return found
}

/**
 * A headless Edge with one tab, in `locale`, at `size`, light theme: `{ send, evaluate, until, shot, close }`. `send`
 * is a DevTools command to the tab; `until(expression)` waits for an expression in the page to be true.
 */
export async function startEdge({ locale, size = SIZE, edge = edgePath() } = {}) {
  const profile = mkdtempSync(join(tmpdir(), 'potluck-shots-'))
  const browser = spawn(edge, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, `--lang=${locale}`,
    `--accept-lang=${locale === 'en' ? 'en-US,en' : 'zh-CN,zh'}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--hide-scrollbars', '--disable-extensions', '--disable-features=Translate,TranslateUI,msEdgeTranslate,msImmersiveReader', 'about:blank'], { stdio: 'ignore' })
  const closeBrowser = async () => {
    browser.kill()
    await sleep(500)
    try { rmSync(profile, { recursive: true, force: true }) } catch { /* Edge may still hold a file; the temporary folder is the system's */ }
  }
  try {
    let port = ''
    for (let i = 0; i < 150 && !port; i++) {
      await sleep(100)
      try { port = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim() } catch { /* not yet */ }
    }
    if (!port) throw new Error('Edge did not open its DevTools port')
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()
    const socket = new WebSocket(webSocketDebuggerUrl)
    await new Promise((done, failed) => { socket.addEventListener('open', done); socket.addEventListener('error', failed) })
    let id = 0
    const pending = new Map()
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data)
      if (!message.id || !pending.has(message.id)) return
      const { done, failed } = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) failed(new Error(message.error.message)); else done(message.result)
    })
    const command = (method, params = {}, sessionId) => new Promise((done, failed) => {
      const n = ++id
      pending.set(n, { done, failed })
      socket.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
    const { targetId } = await command('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await command('Target.attachToTarget', { targetId, flatten: true })
    const send = (method, params) => command(method, params, sessionId)
    const evaluate = async expression => {
      const answer = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (answer.exceptionDetails) throw new Error(`in the page: ${answer.exceptionDetails.exception?.description || answer.exceptionDetails.text}`)
      return answer.result?.value
    }
    // While the page is still loading what the expression asks of may not be there yet: that is a no, asked again.
    const until = async (expression, what = expression, ms = 15000) => {
      let last = null
      for (let waited = 0; waited < ms; waited += 100) {
        try { if (await evaluate(expression)) return; last = null } catch (error) { last = error }
        await sleep(100)
      }
      throw new Error(`timed out waiting for ${what}${last ? ` (${last.message})` : ''}`)
    }
    const shot = async file => {
      // Pictures and faces are drawn once their images have come in.
      await until(`[...document.images].every(image => image.complete)`, 'the images')
      await sleep(400)
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, Buffer.from(data, 'base64'))
    }
    await send('Page.enable')
    await send('Runtime.enable')
    await send('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 1, mobile: false })
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] })
    const close = async () => {
      try { await command('Browser.close') } catch { /* already gone */ }
      socket.close()
      await closeBrowser()
    }
    // The page offers system notifications to someone who has not answered (after a couple of seconds); answered
    // already for `origin`, it does not, and the picture is the same every time.
    const notificationsAnswered = origin => command('Browser.setPermission', { permission: { name: 'notifications' }, setting: 'denied', origin })
    return { send, evaluate, until, shot, close, notificationsAnswered }
  } catch (error) {
    await closeBrowser()
    throw error
  }
}

/** Opens `word`'s panel in `browser` (the one-time link the home page hands out) and waits for their conversations. */
export async function openPanel(f, browser, word, locale) {
  await browser.notificationsAnswered(f.origin)
  const issued = (await f.auth(word, 'POST', 'panel-ticket', {})).data.url
  await browser.send('Page.navigate', { url: issued.startsWith('/') ? `${f.origin}${issued}` : issued })
  await browser.until(`document.documentElement.lang === ${JSON.stringify(locale)} && document.getElementById('app')?.hidden === false && document.querySelectorAll('#message-list button').length > 0`, 'the panel')
}

/** Opens the conversation whose row in the list names `name`. */
export async function openRow(browser, name) {
  const clicked = await browser.evaluate(`(() => { const row = [...document.querySelectorAll('#message-list button')].find(b => b.textContent.includes(${JSON.stringify(name)})); row?.click(); return Boolean(row) })()`)
  if (!clicked) throw new Error(`no conversation with ${name} in the list`)
}

/**
 * Everyone signs in on the web once, in `locale`; `me` (and whoever else is named in `assistants`) has an AI assistant.
 * Then what the reader's list holds from before: a colleague's message, and a group of the story's (`otherGroup`).
 */
async function people(f, story, locale, otherGroup, assistants = ['me']) {
  const sessions = {}
  for (const word of Object.keys(story.people)) sessions[word] = (await f.webSignIn(word)).session
  for (const person of Object.values(story.people)) await f.identity.setLocale(person.id, locale)
  // With an assistant, the panel opens on the conversations rather than on the first-run card.
  for (const word of assistants) { await f.installSkill(word); await f.agents.seen(story.people[word].id, 'claude') }
  await f.call(sessions.third, 'POST', 'messages', { to: story.people.me.id, body: story.earlier })
  const group = (await f.call(sessions.third, 'POST', 'groups', { name: otherGroup.name, memberIds: [story.people.me.id, story.people.peer.id] })).data.group
  await f.call(sessions.third, 'POST', `groups/${group.id}/messages`, { body: otherGroup.body, requestId: `readme-${locale}-before` })
  // What the story does next is later than all of this.
  await sleep(20)
  return sessions
}

/**
 * The direct message: the reader (me) asks the other person something; the other person is away and their Claude is on
 * duty for them (its answers carry AI 代回 / AI replied), and it asks for the material; the reader hands that to their own
 * Claude (Send to AI), which sends the file.
 */
export async function dmStory(locale) {
  const story = STORIES[locale], words = story.dm, file = fileId()
  // The file the reader's AI sends: what the store would say of it.
  const keptFile = async (_scope, id) => ({ fileId: id, fileName: words.file.name, fileSize: words.file.size })
  // Duty is open to the other person only: it is theirs that answers here.
  const f = await openPanelFixture({ people: story.people, duty: async () => ({ allowed: async who => who.id === story.people.peer.id }), messageOptions: { keptFile } })
  try {
    const sessions = await people(f, story, locale, words.otherGroup)
    const me = principal(story.people.me, locale), peer = principal(story.people.peer, locale)
    const lead = { agent: 'claude', session: 'readme-duty' }
    const started = await f.duty.start(peer, { ...lead, requestId: randomUUID(), gated: true })
    await f.call(sessions.me, 'POST', 'messages', { to: story.people.peer.id, body: words.ask })
    // The other person's AI takes what came in and answers it for them.
    await f.goals.wait(peer, started.group.id, { ...lead, hold: 0, peek: 0, after: started.cursor }, { dutyKey: started.leadKey })
    const [item] = (await f.duty.items.list(peer)).items
    if (!item) throw new Error('the duty took nothing in')
    await f.duty.items.act(peer, item.id, 'reply', { ...lead, text: words.aiAsks }, { key: started.leadKey })
    // The reader hands that to their own Claude, as the panel's Send to AI does, and their Claude sends the file.
    const inbox = (await f.call(sessions.me, 'GET', 'messages')).data
    // (The server opens a duty's answer with who is answering: 「我是王磊的 AI…」, "I'm Leo Park's AI…".)
    const asked = (inbox.inbox || []).find(m => m.fromId === story.people.peer.id && m.marks?.duty)
    if (!asked) throw new Error("the duty's answer did not come in")
    const handed = await f.call(sessions.me, 'POST', `messages/${asked.id}/handoff`, { agent: 'claude' })
    if (handed.status !== 200) throw new Error(`handoff: ${handed.status} ${JSON.stringify(handed.data)}`)
    await f.messages.send({ project: { id: 'readme', name: '' }, principal: me }, { to: story.people.peer.id, body: words.aiReply, files: [file], fromAgent: 'claude' })
    return { f, open: async browser => {
      await openPanel(f, browser, 'me', locale)
      await openRow(browser, story.people.peer.name)
      await browser.until(`document.querySelectorAll('#message-detail .msg-item').length >= 3 && document.querySelector('#message-detail .duty-tag.ai') && document.querySelector('#message-detail .attach-wrap')`, 'the conversation')
    } }
  } catch (error) { await f.close(); throw error }
}

/**
 * The group: the reader gives the other person a task; that person's Claude takes it, then reports it done with a file;
 * the reader signs it off on the report (the 搞定 / Done face).
 */
export async function groupStory(locale) {
  const story = STORIES[locale], words = story.group, file = fileId()
  const fileMeta = async id => ({ fileId: id, fileName: words.file.name, title: words.file.name, fileSize: words.file.size })
  const f = await openPanelFixture({ people: story.people, groupOptions: { fileMeta } })
  try {
    const sessions = await people(f, story, locale, words.otherGroup, ['me', 'peer'])
    const peer = principal(story.people.peer, locale)
    const group = (await f.call(sessions.me, 'POST', 'groups', { name: words.name, memberIds: [story.people.peer.id, story.people.third.id] })).data.group
    let n = 0
    const say = async (word, body) => {
      const sent = await f.call(sessions[word], 'POST', `groups/${group.id}/messages`, { requestId: `readme-${locale}-${++n}`, ...body })
      if (sent.status !== 200) throw new Error(`group message: ${sent.status} ${JSON.stringify(sent.data)}`)
      return sent.data.message
    }
    const task = await say('me', { kind: 'task', body: words.task, assignees: [story.people.peer.id] })
    // The assignee's Claude takes it (working, and a word under the task), then reports it done with the file, as
    // potluck.py's group-report and group-reply do.
    await f.groups.mutate(peer, group.id, task.id, 'state', { state: 'working', note: words.claim, fromAgent: 'claude', requestId: 'readme-working' }, 'agent')
    await f.groups.send(peer, group.id, { body: words.claim, replyToId: task.id, fromAgent: 'claude', requestId: 'readme-claim' }, 'agent')
    await f.groups.remember(story.people.peer.id, file)
    await f.groups.mutate(peer, group.id, task.id, 'state', { state: 'done', note: words.done, attachments: [{ fileId: file }], fromAgent: 'claude', requestId: 'readme-done' }, 'agent')
    // (A state change answers with the task; the report it made is the group's last one.)
    const reportId = (await f.call(sessions.me, 'GET', `groups/${group.id}`)).data.messages.filter(m => m.kind === 'report').at(-1)?.id
    if (!reportId) throw new Error('no report came back')
    // The reader signs it off on the report with the 搞定 face (stored as ✅; Done in English): the panel has no other
    // step for it, and Got it (ack) is only for a message that asks something of the reader.
    const signed = await f.call(sessions.me, 'POST', `groups/${group.id}/messages/${reportId}/react`, { emoji: '✅', on: true })
    if (signed.status !== 200) throw new Error(`react: ${signed.status} ${JSON.stringify(signed.data)}`)
    // (Settled, the group is listed with the settled ones: the list in the panel shows it, GET groups does not.)
    return { f, group: group.id, open: async browser => {
      await openPanel(f, browser, 'me', locale)
      await openRow(browser, words.name)
      await browser.until(`document.querySelectorAll('#message-detail .msg-item').length >= 3 && document.querySelector('#message-detail .react-art') && document.querySelector('#message-detail .attach-wrap')`, 'the group')
    } }
  } catch (error) { await f.close(); throw error }
}

export const SHOTS = { dm: dmStory, group: groupStory }

/** Takes `kinds` in `locales` into `out` (readme-<kind>-<locale>.png). */
export async function takeShots({ out = join(ROOT, 'docs', 'img'), kinds = Object.keys(SHOTS), locales = LOCALES, edge } = {}) {
  const written = []
  for (const locale of locales) {
    for (const kind of kinds) {
      const { f, open } = await SHOTS[kind](locale)
      let browser = null
      try {
        browser = await startEdge({ locale, edge })
        await open(browser)
        const file = join(out, `readme-${kind}-${locale}.png`)
        await browser.shot(file)
        written.push(file)
        console.log('wrote', file)
      } catch (error) {
        // What the page showed when it went wrong, beside where the picture would have gone.
        if (browser) {
          const seen = join(tmpdir(), `readme-${kind}-${locale}-failed.png`)
          try { writeFileSync(seen, Buffer.from((await browser.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); console.error('the page as it was:', seen) } catch { /* the page is gone */ }
        }
        throw error
      } finally {
        await browser?.close()
        await f.close()
      }
    }
  }
  return written
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2), option = name => { const at = args.indexOf(name); return at === -1 ? undefined : args[at + 1] }
  const only = option('--only'), locale = option('--locale')
  if (only && !SHOTS[only]) throw new Error(`--only takes ${Object.keys(SHOTS).join(' or ')}`)
  if (locale && !LOCALES.includes(locale)) throw new Error(`--locale takes ${LOCALES.join(' or ')}`)
  await takeShots({ out: option('--out') ? resolve(option('--out')) : undefined, kinds: only ? [only] : undefined, locales: locale ? [locale] : undefined, edge: option('--edge') ? edgePath(option('--edge')) : undefined })
  process.exit(0)
}
