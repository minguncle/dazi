/**
 * 搭子 speaking to a person on a page of its own: an authorization just came back, a link ran out, an address leads
 * nowhere. The floating bar's dark pill with its two eyes says it, in plain words and with one way on. No script, no
 * outside resource. home.html and the panel keep their own pages; this one is for everything that used to be a bare line.
 */
import { localeOf, t, DEFAULT_LOCALE } from './i18n/index.mjs'
import { randomBytes } from 'node:crypto'
import { tabIcons } from './brand.mjs'

const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

const CSS = `
:root{color-scheme:light;--bg:#f4f3ef;--glow:#fff;--ink:#15151a;--ink-2:#5d5c63;--pill:#17171b;--eye:#fff;--pearl:#2dd4bf;--cta:#15151a;--cta-ink:#fff}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#0d0d10;--glow:#1a1a20;--ink:#f3f3f6;--ink-2:#a3a3ae;--pill:#24242b;--cta:#f3f3f6;--cta-ink:#101013}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:32px 24px 12vh;background:radial-gradient(60% 46% at 50% 38%,var(--glow),transparent) var(--bg);color:var(--ink);font:15px/1.75 -apple-system,BlinkMacSystemFont,"Inter","PingFang SC","Hiragino Sans GB","Microsoft YaHei UI",system-ui,sans-serif;-webkit-font-smoothing:antialiased;text-align:center}
main{max-width:420px;animation:in .5s cubic-bezier(.2,.8,.2,1) both}
.face{position:relative;display:flex;align-items:center;justify-content:center;gap:20px;width:136px;height:60px;margin:0 auto 30px;border-radius:30px;background:var(--pill);box-shadow:inset 0 1px 0 rgba(255,255,255,.12),0 16px 34px -12px rgba(0,0,0,.4)}
.face i{width:11px;height:22px;border-radius:6px;background:var(--eye);animation:blink 4.6s infinite}
.face b{position:absolute;right:15px;top:13px;width:8px;height:8px;border-radius:50%;background:var(--pearl)}
.happy i{width:22px;height:12px;border-radius:22px 22px 0 0;border:5px solid var(--eye);border-bottom:0;background:none;animation:bob 2.4s ease-in-out infinite}
.sleepy i{height:5px;margin-top:8px;animation:none}
.sleepy{animation:breathe 4s ease-in-out infinite}
.sleepy b{background:none;width:auto;height:auto;right:-16px;top:-20px;border-radius:0}
.sleepy b::after{content:"z";font:600 20px/1 ui-rounded,system-ui,sans-serif;color:var(--ink-2);opacity:.65}
.looking i{animation:look 5s ease-in-out infinite}
h1{margin:0 0 10px;font-size:24px;line-height:1.35;letter-spacing:-.01em;text-wrap:balance}
p{margin:0;color:var(--ink-2);text-wrap:balance}
a{display:inline-block;margin-top:26px;padding:11px 24px;border-radius:999px;background:var(--cta);color:var(--cta-ink);font-weight:600;text-decoration:none;transition:transform .15s}
a:hover{transform:translateY(-1px)}a:active{transform:none}a:focus-visible{outline:3px solid var(--pearl);outline-offset:3px}
@keyframes in{from{opacity:0;transform:translateY(10px)}}
@keyframes blink{0%,92%,100%{transform:none}96%{transform:scaleY(.12)}}
@keyframes bob{50%{transform:translateY(-2px)}}
@keyframes breathe{50%{transform:scale(1.03)}}
@keyframes look{0%,18%,100%{transform:none}28%,46%{transform:translateX(-6px)}58%,78%{transform:translateX(6px)}}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}`

/** mood: happy (it worked), sleepy (it ran out, or is not up), looking (could not find it, or the wrong place). `link` is { href, text }. */
export const noticePage = ({ mood = 'looking', title, text = '', link = null, nonce = '', locale = DEFAULT_LOCALE }) => `<!doctype html><html lang="${escape(locale)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)} · ${escape(t(locale, 'common.brand.name'))}</title>
${tabIcons}
<style${nonce ? ` nonce="${nonce}"` : ''}>${CSS}</style></head><body><main><div class="face ${mood}" aria-hidden="true"><i></i><i></i><b></b></div><h1>${escape(title)}</h1>${text ? `<p>${escape(text)}</p>` : ''}${link ? `<a href="${escape(link.href)}">${escape(link.text)}</a>` : ''}</main></body></html>`

export function sendNotice(res, notice) {
  const nonce = randomBytes(16).toString('base64')
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` })
    .type('html').send(noticePage({ locale: localeOf(res.req), ...notice, nonce }))
}

const refusal = (locale, status, said) => {
  const home = { href: '/', text: t(locale, 'common.notice.home') }
  if (status === 401) return { mood: 'sleepy', title: t(locale, 'common.notice.login'), text: t(locale, 'common.notice.loginReason'), link: { href: '/app', text: t(locale, 'common.notice.go') } }
  if (status === 403) return { mood: 'looking', title: t(locale, 'common.notice.denied'), text: said, link: home }
  if (status === 404) return { mood: 'looking', title: t(locale, 'common.notice.missing'), text: t(locale, 'common.notice.moved'), link: home }
  if (status >= 500) return { mood: 'sleepy', title: t(locale, 'common.notice.busy'), text: t(locale, 'common.notice.retry'), link: home }
  return { mood: 'looking', title: t(locale, 'common.notice.failed'), text: said, link: home }
}

/**
 * An address opened in a browser's own tab that is answered with an error: the person sees a page, not the JSON meant
 * for programs. Told by what the browser itself sends (Sec-Fetch-Dest: document); every other caller gets the JSON as before.
 */
export function refusalsAsPages(req, res, next) {
  if (req.method !== 'GET' || req.get('sec-fetch-dest') !== 'document') return next()
  const json = res.json.bind(res)
  res.json = body => {
    if (res.statusCode < 400) return json(body)
    res.json = json
    return sendNotice(res, refusal(localeOf(req), res.statusCode, typeof body?.error === 'string' ? body.error : ''))
  }
  next()
}
