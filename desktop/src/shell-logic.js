// The small decisions of the shell's own frame (the top bar and the start screen), kept apart from the page so they
// can be tested (scripts/shell-logic.test.mjs). Nothing here touches the page or the clock: chrome.js does that.
(function (root) {
  'use strict';

  // ---- The start screen ----
  // It is up from the first frame. `loading`: only the small animation. `slow`: the page has not come after a
  // while, so it says so and offers to try again (and still gives way if the page comes after all). `failed`: the
  // page did not load. `out`: the page is there and the screen is fading. `gone`: over, for good.
  var SLOW_AFTER_MS = 12000, FADE_MS = 240;
  var SLOW_WORDS = t('splash.slow');
  var FAILED_WORDS = t('splash.failed');
  // What happens to it: `ready` (the page is there), `failed`, `slow` (the wait is up), `retry` (the person
  // pressed 重试), `faded` (the fade is over), `shown` (the shell says the page is already being shown).
  function splashNext(phase, event) {
    if (phase === 'gone' || event === 'shown') return 'gone';
    if (phase === 'out') return event === 'faded' ? 'gone' : 'out';
    if (event === 'ready') return 'out';
    if (event === 'failed') return 'failed';
    if (event === 'retry') return 'loading';
    if (event === 'slow') return phase === 'loading' ? 'slow' : phase;
    return phase;
  }
  function splashView(phase) {
    return {
      say: phase === 'slow' ? SLOW_WORDS : phase === 'failed' ? FAILED_WORDS : '',
      retry: phase === 'slow' || phase === 'failed',
      out: phase === 'out' || phase === 'gone',
      hidden: phase === 'gone',
      // The wait before it speaks up runs only while it is quietly loading.
      waits: phase === 'loading',
    };
  }

  // ---- 主题色 ----
  // The five presets of the Dazi mark, blue first (the default). An unknown word counts as the default.
  var ACCENTS = [['blue', t('blue')], ['teal', t('teal')], ['violet', t('violet')], ['olive', t('olive')], ['graphite', t('graphite')]];
  function accentOf(value) {
    for (var i = 0; i < ACCENTS.length; i++) if (ACCENTS[i][0] === value) return value;
    return 'blue';
  }

  var ICONS = ['pill'];
  function iconOf(value) { return ICONS.includes(value) ? value : 'pill'; }
  function markSrc(icon, accent, dark) {
    return 'brand/marks/' + iconOf(icon) + '-' + accentOf(accent) + '-' + (dark ? 'dark' : 'light') + '.png';
  }

  // ---- The top bar ----
  // The floating bar's switch says in its tooltip how things are.
  function islandTitle(on) { return t(on ? 'island.on' : 'island.off'); }

  // ---- A new version ----
  // It is downloaded and its signature checked in the background, without a word. Only then does the main window
  // say so: a strip under the top bar with 重启更新 and 稍后. Nothing is installed without the press.
  var NOTES_MAX = 60;
  function cut(text, max) { var a = Array.from(String(text || '')); return a.length > max ? a.slice(0, max - 1).join('') + '…' : a.join(''); }
  // The strip. `u` is what the shell says about updates; `later` the version the person answered 稍后 to in this
  // run (it is not shown again for that one until the client is started again; a newer one is).
  function updateBar(u, later) {
    u = u || {};
    if (!u.ready || u.silent || !u.version || later === u.version) return { shown: false };
    var st = u.status;
    return {
      shown: true,
      title: t('update.ready', { version: u.version }),
      notes: st === 'installing' ? t('update.installing') : st === 'verified' ? t('update.verified') : st === 'failed' ? String(u.error || '') : cut(u.notes, NOTES_MAX),
      full: String(u.notes || ''),
      go: st === 'failed' ? t('retry') : t('update.install'),
      busy: st === 'installing' || st === 'verified',
      later: st !== 'installing',
    };
  }
  // The client's own settings, with the version running and 检查更新, are a tab of the panel's 设置 (客户端); the
  // panel words those lines the same way.

  root.ShellLogic = { ACCENTS: ACCENTS, accentOf: accentOf, ICONS: ICONS, iconOf: iconOf, markSrc: markSrc, splashNext: splashNext, splashView: splashView, islandTitle: islandTitle, updateBar: updateBar, cut: cut,
    SLOW_AFTER_MS: SLOW_AFTER_MS, FADE_MS: FADE_MS, SLOW_WORDS: SLOW_WORDS, FAILED_WORDS: FAILED_WORDS, NOTES_MAX: NOTES_MAX };
})(typeof window !== 'undefined' ? window : globalThis);
