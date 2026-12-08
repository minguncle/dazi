// The floating bar's small decisions, kept apart from the page so they can be tested (scripts/island-logic.test.mjs):
// what it says, when it dozes off and wakes, one click or two, the two reminders by the clock, the day's count.
// Nothing here touches the page or the clock by itself: everything it needs is passed in.
(function (root) {
  'use strict';

  // ---- What it says when idle ----
  function greeting(hour) { return hour < 6 ? t('night') : hour < 11 ? t('morning') : hour < 13 ? t('noon') : hour < 18 ? t('afternoon') : t('evening'); }
  // The rest of the hover line, and whether the green dot shows (an assistant seat is in order).
  function idleLine(s) {
    if (s.dnd) return { rest: t('idle.muted'), live: false };
    if (s.count > 0) return { rest: t('idle.waiting', { count: s.count }), live: s.assistants > 0 };
    // How many assistants is only said when it is known.
    if (typeof s.assistants === 'number' && s.assistants > 0) return { rest: t('idle.standby', { count: s.assistants }), live: true };
    return { rest: t('idle.clear'), live: false };
  }

  // ---- Eyes ----
  // They move at most 1.6px towards the mouse; the full 1.6 from 160px away.
  function eyeOffset(dx, dy) {
    var d = Math.hypot(dx, dy) || 1, k = Math.min(1, d / 160) * 1.6;
    return { x: +(dx / d * k).toFixed(2), y: +(dy / d * k).toFixed(2) };
  }

  // ---- Dozing off ----
  var SLEEP_AFTER_MS = 20 * 60 * 1000;
  // The mouse counts as coming close within this many pixels of the bar's middle.
  var NEAR_PX = 120;
  // Asleep after twenty minutes of being the idle pill with nobody near; never during a strong reminder, never
  // with the small expressions switched off.
  function shouldSleep(s) { return Boolean(s.fun) && s.state === 'idle' && !s.urgent && s.idleMs >= SLEEP_AFTER_MS; }
  function comesNear(dx, dy) { return Math.hypot(dx, dy) <= NEAR_PX; }

  // ---- One click or two ----
  // A click on the pill opens the card, but only after this long, so that a second click can make it a tease.
  var CLICK_DELAY_MS = 230;
  // `detail` is the browser's click count. On the card or the menu any click closes; with the small expressions
  // off there is no tease, and so no wait.
  function clickAction(s) {
    if (s.state === 'open' || s.state === 'menu') return 'close';
    if (!s.fun) return 'open';
    return s.detail >= 2 ? 'tease' : 'open-later';
  }

  // ---- Teased ----
  var LINES = [t('line.here'), t('line.thanks'), t('line.water'), t('line.watch'), t('line.stretch')];
  // The next line: any but the one said last. `random` is a number in [0, 1).
  function nextLine(last, random) {
    var others = LINES.length - (last >= 0 && last < LINES.length ? 1 : 0);
    var i = Math.min(others - 1, Math.floor(random * others));
    return last >= 0 && last < LINES.length && i >= last ? i + 1 : i;
  }

  // ---- Small idle acts: one at a time, now and then ----
  // Only while it is the idle pill, awake, with no strong reminder and no do-not-disturb, and none already on.
  function canAct(s) { return Boolean(s.fun) && s.state === 'idle' && !s.urgent && !s.sleepy && !s.dnd && !s.busy; }
  // The first eleven are of one kind (the eyes, and mostly one small thing beside them). The twelve after them,
  // are of five other kinds, so that what the bar does keeps changing; some have a time of their own.
  var ACT_NAMES = ['dispatch', 'learn', 'trade', 'read', 'code', 'coffee', 'music', 'fish', 'hands', 'peer', 'yawn',
    'stretch', 'sneeze', 'pingpong', 'hide', 'fly', 'plane', 'paw', 'snake', 'noodle', 'slack', 'wish', 'sprout'];
  // The newer ones: the kind of each, the minutes of the day it keeps to (from, up to but not at `to`), whether it
  // comes once a day only, and whether it is a rare one.
  var ACT_RULES = {
    stretch: { kind: 'body' }, sneeze: { kind: 'body' },
    pingpong: { kind: 'eyes' }, hide: { kind: 'eyes' }, fly: { kind: 'eyes' },
    plane: { kind: 'visitor' }, paw: { kind: 'visitor' }, snake: { kind: 'visitor', rare: true },
    noodle: { kind: 'clock', from: 11 * 60 + 45, to: 13 * 60, daily: true },
    slack: { kind: 'clock', from: 14 * 60 + 30, to: 16 * 60 + 30, daily: true },
    wish: { kind: 'clock', from: 20 * 60, to: 24 * 60, daily: true, rare: true },
    sprout: { kind: 'progress' },
  };
  // A newer one is not shown again within the hour: seen more often they would stop being a small surprise.
  var ACT_AGAIN_MS = 60 * 60 * 1000;
  // A rare one is drawn a fifth as often as another.
  var ACT_RARE_WEIGHT = .2;
  function actKind(name) { return ACT_RULES[name] ? ACT_RULES[name].kind : ACT_NAMES.indexOf(name) < 0 ? '' : 'old'; }
  // What an act needs whenever it is shown, tried out by hand included: leafing through conversations needs
  // something unread. (When each comes by itself is the pool's business, below.)
  // Leafing through conversations needs something unread. The snake needs there to be nothing unread: it goes
  // round the edge of the pill, and with the count there it cuts across in front of it.
  // 融岛合体态下中间为物理摄像头孔，跳过 5 个会横跨或飞入摄像头留空区的动画，保留其余 18 个右翼动画。
  var NOTCH_SKIP_ACTS = { pingpong: true, plane: true, paw: true, snake: true, fly: true };
  function actFits(name, hasUnread, docked) {
    if (ACT_NAMES.indexOf(name) < 0) return false;
    if (docked && NOTCH_SKIP_ACTS[name]) return false;
    return (hasUnread || name !== 'hands') && (!hasUnread || name !== 'snake');
  }
  // Which ones there are to choose from now: never the last one again, and never two of a newer kind running.
  // `s` is { minutes, now, played, docked }: minutes since midnight on the person's own clock, the time in milliseconds,
  // when each newer one was last shown today ({ name: time }), and whether docked in the top cutout.
  function actPool(hasUnread, last, s) {
    var when = s || {}, played = when.played || {}, lastKind = actKind(last), docked = Boolean(when.docked);
    return ACT_NAMES.filter(function (name) {
      var rule = ACT_RULES[name], at = played[name] || 0;
      if (name === last || !actFits(name, hasUnread, docked)) return false;
      if (!rule) return true;
      if (rule.kind === lastKind) return false;
      if (rule.to && !(when.minutes >= rule.from && when.minutes < rule.to)) return false;
      if (!at) return true;
      return !rule.daily && when.now - at >= ACT_AGAIN_MS;
    });
  }
  // After one of the first eleven it is a newer one's turn, if any may come; otherwise all that may come are in one
  // draw. `random` is a number in [0, 1).
  function pickAct(hasUnread, last, random, s) {
    var pool = actPool(hasUnread, last, s), newer = pool.filter(function (name) { return ACT_RULES[name]; });
    if (newer.length && actKind(last) === 'old') pool = newer;
    var weights = pool.map(function (name) { return ACT_RULES[name] && ACT_RULES[name].rare ? ACT_RARE_WEIGHT : 1; });
    var left = random * weights.reduce(function (sum, w) { return sum + w; }, 0);
    for (var i = 0; i < pool.length; i++) { left -= weights[i]; if (left < 0) return pool[i]; }
    return pool[pool.length - 1];
  }
  // What was shown today and when, as the page keeps it: { day, at: { name: time }, sprout }. A new day starts empty;
  // `sprout` is how far the sprout had grown when it was last seen (-1: not yet today).
  function actLog(stored, day) {
    var log = { day: day, at: {}, sprout: -1 };
    if (!stored || stored.day !== day || !stored.at || typeof stored.at !== 'object') return log;
    ACT_NAMES.forEach(function (name) { if (stored.at[name] > 0) log.at[name] = stored.at[name]; });
    if ([0, 1, 2, 3].indexOf(stored.sprout) >= 0) log.sprout = stored.sprout;
    return log;
  }
  // The log after `name` was shown at `now`: only the newer ones are kept (the first eleven have no rule that asks).
  function actLogPlus(stored, day, name, now) {
    var log = actLog(stored, day);
    if (ACT_RULES[name]) log.at[name] = now;
    return log;
  }
  // The sprout grows with the day's count of what was dealt with: a tip, one leaf from the first, two leaves from
  // the third, in flower from the sixth.
  function sproutStage(handled) { return handled >= 6 ? 3 : handled >= 3 ? 2 : handled >= 1 ? 1 : 0; }
  // One every fifteen to thirty seconds: at forty to ninety, and asleep after five minutes, hardly anyone saw them.
  function actDelayMs(random) { return 15000 + Math.floor(random * 15000); }

  // ---- By the clock: lunch at 12:00, going home at 18:30, each once a day ----
  var CLOCK = [{ kind: 'lunch', at: 12 * 60 }, { kind: 'home', at: 18 * 60 + 30 }];
  // Said within this many minutes of the time, or not at all that day: a computer that was asleep or switched
  // off at the time does not say it late.
  var CLOCK_WINDOW_MIN = 5;
  var RESUME_QUIET_MS = 3 * 60 * 1000;
  // Which one is due now, if any. `said` is { lunch: day, home: day } with the day it was last said; `minutes`
  // is minutes since midnight on the person's own clock; `sinceResumeMs` how long ago the computer came back
  // from sleep (or the bar started).
  function clockDue(s) {
    if (!s.enabled || s.dnd || s.urgent || s.sinceResumeMs < RESUME_QUIET_MS) return null;
    for (var i = 0; i < CLOCK.length; i++) {
      var c = CLOCK[i];
      if (s.minutes >= c.at && s.minutes < c.at + CLOCK_WINDOW_MIN && (s.said || {})[c.kind] !== s.day) return c.kind;
    }
    return null;
  }
  function clockWords(kind, count) {
    if (kind === 'lunch') return { avatar: t('lunch.avatar'), who: t('lunch.title'), msg: t('lunch.body') };
    return { avatar: t('evening.avatar'), who: t('evening.title'), msg: count > 0 ? t('evening.waiting', { count }) : t('evening.clear') };
  }
  // The bar looks at the clock every half minute. A much longer gap between two looks means the computer slept.
  function sleptBetween(gapMs) { return gapMs > 90 * 1000; }

  // ---- The day's count of what was dealt with (opened, or handed to an agent) ----
  function dayKey(date) { return date.getFullYear() + '-' + ('0' + (date.getMonth() + 1)).slice(-2) + '-' + ('0' + date.getDate()).slice(-2); }
  // `stored` is what was kept ({ day, n }) or nothing; a new day starts from zero.
  function handledToday(stored, day) { return stored && stored.day === day && stored.n > 0 ? Math.floor(stored.n) : 0; }
  function handledPlusOne(stored, day) { return { day: day, n: handledToday(stored, day) + 1 }; }

  // ---- A row's time ----
  function rowTime(at, now) {
    if (!at) return '';
    var d = new Date(at), two = function (n) { return ('0' + n).slice(-2); };
    return dayKey(d) === dayKey(now) ? two(d.getHours()) + ':' + two(d.getMinutes()) : (d.getMonth() + 1) + '/' + d.getDate();
  }
  // 交给 AI is offered only for a message between two people whose number the shell can hand over (a UUID).
  var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  function canHandOff(item) { return item.kind === 'direct' && UUID.test(item.id); }
  // A result line from the shell ("已交给 Claude · 已启动 Claude 新会话") as a peek: who, the rest, and a letter.
  function resultWords(note) {
    var cut = note.indexOf(' · '), who = cut < 0 ? note : note.slice(0, cut), msg = cut < 0 ? '' : note.slice(cut + 3);
    var agent = /Claude|Codex|Antigravity/.exec(note);
    return { avatar: agent ? agent[0].charAt(0) : t('avatar'), who: who, msg: msg };
  }

  // ---- A new version is ready ----
  // Said once, the way an ordinary message is (a peek of a few seconds, no ring, no sound), and only when the bar
  // is free to say it and the person has not asked to be left alone. The button is in the main window.
  var UPDATE_PEEK_MS = 4000;
  function updateWords(version) { return { avatar: t('update.avatar'), who: t('update.version', { version }), msg: t('update.hint') }; }
  function canSayUpdate(s) { return Boolean(s.version) && s.version !== s.said && !s.dnd && !s.urgent && (s.state === 'idle' || s.state === 'hover'); }
  // The line in the bar's menu.
  function updateMenuText(version) { return version ? t('update.ready', { version }) : ''; }
  // 顶部固定态右键菜单项文案：已固定统一显示「解锁位置（自由拖动）」，未固定按当前 Mac 屏幕形态显示对应固定文案。
  function notchMenuText(docked, style, dragAway) {
    if (docked) return style === 'notch' && !dragAway ? t('island.notch.undock') : t('island.dock.unlock');
    if (style === 'notch') return t('island.dock.notch');
    if (style === 'menubar') return t('island.dock.menubar');
    return t('island.dock.dynamic');
  }
  function markPath(icon, accent) {
    var color = ['blue', 'teal', 'violet', 'olive', 'graphite'].includes(accent) ? accent : 'blue';
    return 'brand/marks/pill-' + color + '-dark.png';
  }
  function notchLogoPath(icon, accent) { return markPath(icon, accent); }
  function notchRight(s) {
    var x = s || {};
    if (x.count > 0 && x.dnd) return 'dnd-count';
    if (x.count > 0) return 'count';
    if (x.dnd) return 'dnd';
    if (x.working) return 'working';
    return 'flush';
  }
  function notchLayout(s) {
    var x = s || {};
    var cut = Math.max(0, Math.ceil(Number(x.cut) || 185));
    var safeTop = Number(x.safeTop) || 32;
    var badgeW = Number(x.badgeW) || 0;
    var maxHalfW = Number(x.maxHalfW) || 0;
    var view = x.view || 'idle';
    var rightKind = x.rightKind || 'flush';
    var iconSize = safeTop >= 35 ? 21 : 20;
    var radius = view === 'idle' ? 10 : 0;
    var budget = maxHalfW > 0 ? Math.max(0, Math.floor(maxHalfW - cut / 2 - 4)) : Infinity;

    if (view !== 'idle') {
      var openWing = (Math.max(300, cut + 64) - cut) / 2;
      var ow = budget >= 24 ? Math.min(openWing, budget) : 0;
      return { cut: cut, left: ow, right: ow, w: ow + cut + ow, x: 0, iconSize: iconSize, radius: radius };
    }
    var left = budget >= iconSize ? Math.min(32, budget) : 0;
    var needR = 0;
    if (rightKind === 'count' || rightKind === 'dnd-count') {
      needR = badgeW > 24 ? Math.ceil(badgeW + 10) : 32;
    } else if (rightKind === 'working' || rightKind === 'dnd') {
      needR = 32;
    }
    var right = needR > 0 && budget >= 20 ? Math.min(needR, budget) : 0;
    return { cut: cut, left: left, right: right, w: left + cut + right, x: (right - left) / 2, iconSize: iconSize, radius: radius };
  }
  function formatDndUntil(sec, now) {
    if (!(sec > 0)) return t('island.notch.quiet');
    var d = new Date(sec * 1000);
    if (isNaN(d.getTime())) return t('island.notch.quiet');
    var tomorrow = new Date(now == null ? Date.now() : now);
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(8, 0, 0, 0);
    if (d.getTime() === tomorrow.getTime()) return t('dnd.morning');
    return t('island.notch.quietUntil', { time: ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) });
  }
  // Bounding box of the single painted surface, in the same logical points as
  // NSWindow. Only the drop has a hit margin; the menu-bar edges stay exact.
  function notchHitFrame(rect, topHeight) {
    var h = Math.min(topHeight, rect.height);
    var body = rect.height - h;
    return { x: rect.left, y: rect.top, w: rect.width, h: h,
      drop: body > 0 ? { x: rect.left, y: rect.top + h, w: rect.width, h: body } : null };
  }
  function notchDiff(prev, next) {
    if (!prev || !next) return { kind: 'none' };
    var pDnd = Boolean(prev.dnd), nDnd = Boolean(next.dnd);
    if (pDnd !== nDnd) return { kind: 'dnd-fade' };
    var pCount = Math.max(0, Number(prev.count) || 0);
    var nCount = Math.max(0, Number(next.count) || 0);
    if (nDnd) return nCount !== pCount ? { kind: 'quiet-count' } : { kind: 'none' };
    if (pCount === 0 && nCount > 0) return { kind: 'first-unread' };
    if (pCount > 0 && nCount > pCount) return { kind: 'count-up' };
    if (pCount > 0 && nCount === 0) return { kind: 'cleared' };
    var pWork = Boolean(prev.working), nWork = Boolean(next.working);
    if (!pWork && nWork && next.rightKind === 'working') return { kind: 'work-start' };
    if (pWork && !nWork && nCount === 0) return { kind: 'work-end' };
    return { kind: 'none' };
  }

  root.IslandLogic = {
    greeting: greeting, idleLine: idleLine, eyeOffset: eyeOffset, shouldSleep: shouldSleep, comesNear: comesNear, clickAction: clickAction,
    nextLine: nextLine, clockDue: clockDue, clockWords: clockWords, sleptBetween: sleptBetween, dayKey: dayKey, handledToday: handledToday,
    handledPlusOne: handledPlusOne, canAct: canAct, actKind: actKind, actFits: actFits, actPool: actPool, pickAct: pickAct, actLog: actLog, actLogPlus: actLogPlus, sproutStage: sproutStage, actDelayMs: actDelayMs, rowTime: rowTime, canHandOff: canHandOff, resultWords: resultWords,
    updateWords: updateWords, canSayUpdate: canSayUpdate, updateMenuText: updateMenuText, notchMenuText: notchMenuText, markPath: markPath, notchLogoPath: notchLogoPath, notchRight: notchRight, notchLayout: notchLayout, notchHitFrame: notchHitFrame, notchDiff: notchDiff, formatDndUntil: formatDndUntil, UPDATE_PEEK_MS: UPDATE_PEEK_MS,
    LINES: LINES, ACT_NAMES: ACT_NAMES, ACT_AGAIN_MS: ACT_AGAIN_MS, SLEEP_AFTER_MS: SLEEP_AFTER_MS, NEAR_PX: NEAR_PX, CLICK_DELAY_MS: CLICK_DELAY_MS, CLOCK_WINDOW_MIN: CLOCK_WINDOW_MIN, RESUME_QUIET_MS: RESUME_QUIET_MS,
  };
})(typeof window !== 'undefined' ? window : globalThis);
