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
  // Exact wait in ms until the next unsaid lunch/home clock slot (0 if due right now; tomorrow's first slot if done).
  function nextClockDelayMs(date, said) {
    var d = date instanceof Date ? date : new Date(date);
    var day = dayKey(d);
    var secOfDay = d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
    var ms = d.getMilliseconds();
    var saidMap = said || {};
    var best = null;
    for (var i = 0; i < CLOCK.length; i++) {
      var c = CLOCK[i];
      if (saidMap[c.kind] === day) continue;
      var startSec = c.at * 60;
      var endSec = (c.at + CLOCK_WINDOW_MIN) * 60;
      if (secOfDay >= startSec && secOfDay < endSec) return 0;
      if (secOfDay < startSec) {
        var wait = (startSec - secOfDay) * 1000 - ms;
        if (best === null || wait < best) best = wait;
      }
    }
    if (best !== null) return Math.max(1000, best);
    var tomorrowFirstSec = (24 * 60 + CLOCK[0].at) * 60;
    return Math.max(1000, (tomorrowFirstSec - secOfDay) * 1000 - ms);
  }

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
  function canSayUpdate(s) { return !s.silent && Boolean(s.version) && s.version !== s.said && !s.dnd && !s.urgent && (s.state === 'idle' || s.state === 'hover'); }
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
  function notchLogoPath(icon, accent, docked) {
    const mark = markPath(icon, accent);
    return docked ? mark.replace('-dark.png', '-idle.png') : mark;
  }
  function notchRight(s) {
    var x = s || {};
    // Recording comes before everything: that the microphone is on has to be seen without opening the bar.
    if (x.rec) return 'rec';
    if (x.dnd) return x.count > 0 ? 'dnd-count' : 'dnd';
    if (x.duty) return x.count > 0 ? 'duty-count' : 'duty';
    return x.count > 0 ? 'count' : 'zero';
  }
  function notchBubble(count) {
    var text = count > 99 ? '99+' : String(count || 0);
    var width = 20 + (text.length - 1) * 5.5;
    return { text: text, width: width,
      path: 'M5.5 .5h' + (width - 11) + 'a5 5 0 0 1 5 5v4a5 5 0 0 1-5 5H8.6l-2.5 1.75c-.42.3-.98-.06-.88-.56l.24-1.3A5 5 0 0 1 .5 9.5v-4a5 5 0 0 1 5-5z' };
  }
  function notchLayout(s) {
    var x = s || {};
    var cut = Math.max(0, Math.ceil(Number(x.cut) || 185));
    var safeTop = Number(x.safeTop) || 32;
    var contentWidth = Number(x.contentWidth) || 0;
    var maxHalfW = Number(x.maxHalfW) || 0;
    var view = x.view || 'idle';
    var iconSize = safeTop >= 35 ? 21 : 20;
    var radius = view === 'idle' ? 10 : 0;
    var budget = maxHalfW > 0 ? Math.max(0, Math.floor(maxHalfW - cut / 2 - 4)) : Infinity;

    if (view !== 'idle') {
      var openWing = (Math.max(300, cut + 64) - cut) / 2;
      var ow = budget >= 24 ? Math.min(openWing, budget) : 0;
      return { cut: cut, left: ow, right: ow, w: ow + cut + ow, x: 0, iconSize: iconSize, radius: radius };
    }
    // Leave the outer ear inside the fixed, transparent window on scaled displays.
    if (x.windowWidth > 0) budget = Math.min(budget, Math.floor((x.windowWidth - cut) / 2 - 7));
    var left = budget >= iconSize ? Math.min(32, budget) : 0;
    var needR = Math.max(32, Math.ceil(contentWidth + 12));
    var right = budget >= 20 ? Math.min(needR, budget) : 0;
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
  function notchHitFrame(rect, topHeight, idleHitRight) {
    var h = Math.min(topHeight, rect.height);
    var body = rect.height - h;
    // Keep a stationary pointer on the idle bubble inside the open list's top bar.
    var w = idleHitRight > rect.left + rect.width ? idleHitRight - rect.left : rect.width;
    return { x: rect.left, y: rect.top, w: w, h: h,
      drop: body > 0 ? { x: rect.left, y: rect.top + h, w: rect.width, h: body } : null };
  }
  function notchDiff(prev, next) {
    if (!prev || !next) return { kind: 'none' };
    if (Boolean(prev.dnd) !== Boolean(next.dnd) ||
        (!next.dnd && Boolean(prev.duty) !== Boolean(next.duty))) return { kind: 'mode' };
    if (Math.min(100, prev.count) !== Math.min(100, next.count)) return { kind: 'count' };
    return { kind: 'none' };
  }

  // ---- Notch-mode spring physics, clip-path silhouette, ear tracking & math hit rects ----
  // Expand: width stiffer than height (widens horizontally first, then drops down),
  // damping ratio 0.79 (x) / 0.826 (h) -> settles ~430-480ms with overshoot <= 3px.
  // Collapse: faster (~280-320ms), damping ratio ~1.025 -> zero overshoot, height retracts first.
  var NOTCH_SPRING = {
    expand:   { x: { k: 420, c: 32.4 }, h: { k: 325, c: 29.6 }, r: { k: 350, c: 35.0 } },
    collapse: { x: { k: 960, c: 63.5 }, h: { k: 1120, c: 68.5 }, r: { k: 1000, c: 65.0 } },
    morph:    { x: { k: 420, c: 32.4 }, h: { k: 360, c: 31.6 }, r: { k: 380, c: 36.5 } },
  };
  var NOTCH_SPRING_KEYS = ['l', 'r', 'bh', 'rad', 'nh'];
  function notchSpringParam(params, k) {
    if (k === 'l' || k === 'r') return params.x;
    if (k === 'rad') return params.r;
    return params.h;
  }
  function notchSpringStep(cur, vel, to, params, dtSec) {
    var dt = Math.max(0.001, Math.min(0.033, Number(dtSec) || 0.016));
    var steps = Math.max(1, Math.ceil(dt / 0.002));
    var h = dt / steps;
    var i, s, k, p, a;
    for (s = 0; s < steps; s++) {
      for (i = 0; i < NOTCH_SPRING_KEYS.length; i++) {
        k = NOTCH_SPRING_KEYS[i];
        p = notchSpringParam(params, k);
        a = -p.k * (cur[k] - to[k]) - p.c * vel[k];
        vel[k] += a * h;
        cur[k] += vel[k] * h;
      }
    }
    var moving = false;
    for (i = 0; i < NOTCH_SPRING_KEYS.length; i++) {
      k = NOTCH_SPRING_KEYS[i];
      if (Math.abs(vel[k]) > 3.5 || Math.abs(cur[k] - to[k]) > 0.35) {
        moving = true;
      } else {
        cur[k] = to[k];
        vel[k] = 0;
      }
    }
    return moving;
  }
  function notchClipBox(cur, to, padX, padY, winW, winH, edge) {
    var px = padX || 0, py = padY || 0;
    var wMax = winW || 400, hMax = (winH || 440) - (edge == null ? 10 : edge);
    var minL = Math.min(cur.l, to.l), maxR = Math.max(cur.r, to.r);
    var maxH = Math.max(cur.nh + cur.bh, to.nh + to.bh);
    var boxL = px > 0 ? Math.max(6, minL - px) : Math.max(0, minL);
    var boxR = px > 0 ? Math.min(wMax - 6, maxR + px) : Math.min(wMax, maxR);
    var boxH = Math.min(hMax, maxH + py);
    return { boxL: boxL, boxR: boxR, boxW: Math.max(1, boxR - boxL), boxH: Math.max(1, boxH) };
  }
  function notchClipInsets(box, cur, cutCenter, cutHalf) {
    var camL = cutCenter - cutHalf, camR = cutCenter + cutHalf;
    // Camera cutout must stay 100% covered on every frame, including violent mid-flight reversals.
    var visL = Math.max(box.boxL, Math.min(cur.l, camL));
    var visR = Math.min(box.boxR, Math.max(cur.r, camR));
    var visH = Math.min(box.boxH, Math.max(cur.nh, cur.nh + cur.bh));
    var clipL = Math.max(0, visL - box.boxL);
    var clipR = Math.max(0, box.boxR - visR);
    var clipB = Math.max(0, box.boxH - visH);
    var rad = Math.max(0, Math.min(cur.rad, visH / 2, (visR - visL) / 2));
    var rightWing = Math.max(0, visR - camR);
    var earROpacity = Math.max(0, Math.min(1, (rightWing - 0.5) / 8));
    return {
      visL: visL, visR: visR, visW: visR - visL, visH: visH,
      clipL: clipL, clipR: clipR, clipB: clipB, rad: rad,
      earLX: visL - box.boxL - 6,
      earRX: visR - box.boxL - 1,
      earROpacity: earROpacity,
    };
  }
  // While the shape moves (expand mode) the spring may overshoot both shapes; the fixed container box always holds
  // what is visible, so it is merged in when given. Collapse and settle report the final shape only.
  function notchHitMath(from, to, mode, edge, box) {
    var topY = edge == null ? 10 : edge;
    if (mode === 'collapse' || mode === 'settle') {
      return notchHitFrame({ left: to.l, top: topY, width: to.r - to.l, height: to.nh + to.bh }, to.nh, to.idleHitRight);
    }
    var left = Math.min(from.l, to.l);
    var right = Math.max(from.r, to.r);
    var height = Math.max(from.nh + from.bh, to.nh + to.bh);
    if (box && box.boxW > 0) {
      left = Math.min(left, box.boxL);
      right = Math.max(right, box.boxR);
      height = Math.max(height, box.boxH);
    }
    return notchHitFrame({ left: left, top: topY, width: right - left, height: height }, to.nh, to.idleHitRight);
  }

  // ---- Recording ----
  // What the panel says of a recording (phase, elapsedMs, quietMinutes, error) as the bar shows it: the words on the
  // pill, the buttons that come with the mouse, and, where the person has to decide or is told how it ended, a card.
  function recClock(ms) {
    var s = Math.max(0, Math.floor((Number(ms) || 0) / 1000)), h = Math.floor(s / 3600), two = function (n) { return (n < 10 ? '0' : '') + n; };
    return h ? h + ':' + two(Math.floor(s / 60) % 60) + ':' + two(s % 60) : two(Math.floor(s / 60)) + ':' + two(s % 60);
  }
  function recView(r) {
    var phase = r && r.phase, time = recClock(r && r.elapsedMs);
    if (phase === 'recording') return { text: time, live: true, acts: [['discard', t('rec.discard'), 'plain'], ['stop', t('rec.stop'), 'go']], card: null };
    if (phase === 'quiet') return { text: time, live: true, acts: [['continue', t('rec.continue'), ''], ['stop', t('rec.save'), 'go']],
      card: { title: t('rec.quiet', { n: Number(r.quietMinutes) || 5 }), sub: t('rec.question', { time }) } };
    if (phase === 'sending') return { text: t('rec.sending'), live: false, acts: [], card: null };
    if (phase === 'saved') return { text: t('rec.saved'), live: false, acts: [['open', t('rec.open'), '']], card: { title: t('rec.savedTo'), sub: '' } };
    if (phase === 'failed') return { text: t('rec.failed'), live: false, acts: [['retry', t('rec.retry'), 'go']], card: { title: t('rec.local'), sub: '' } };
    return null;
  }
  // 「不要了」 on something longer than a minute is asked once more, on the bar itself.
  function recAsk(elapsedMs) {
    var time = recClock(elapsedMs);
    return { text: time, live: true, acts: [['keep', t('rec.keep'), ''], ['discard', t('rec.delete'), 'plain']], card: { title: t('rec.confirm'), sub: t('rec.irreversible', { time }) } };
  }
  // The height of each bar of the wave for a loudness of 0 to 1: the middle ones reach higher, and no two ticks are alike.
  function recBars(level, random) {
    var v = Math.max(0, Math.min(1, Number(level) || 0)), out = [];
    for (var i = 0; i < 7; i++) out.push(Math.max(.2, Math.min(1, (.22 + .9 * v) * (1 - Math.abs(i - 3) * .12) * (.6 + .4 * random()))));
    return out;
  }

  root.IslandLogic = {
    recClock: recClock, recView: recView, recAsk: recAsk, recBars: recBars,
    greeting: greeting, idleLine: idleLine, eyeOffset: eyeOffset, shouldSleep: shouldSleep, comesNear: comesNear, clickAction: clickAction,
    nextLine: nextLine, clockDue: clockDue, clockWords: clockWords, nextClockDelayMs: nextClockDelayMs, sleptBetween: sleptBetween, dayKey: dayKey, handledToday: handledToday,
    handledPlusOne: handledPlusOne, canAct: canAct, actKind: actKind, actFits: actFits, actPool: actPool, pickAct: pickAct, actLog: actLog, actLogPlus: actLogPlus, sproutStage: sproutStage, actDelayMs: actDelayMs, rowTime: rowTime, canHandOff: canHandOff, resultWords: resultWords,
    updateWords: updateWords, canSayUpdate: canSayUpdate, updateMenuText: updateMenuText, notchMenuText: notchMenuText, markPath: markPath, notchLogoPath: notchLogoPath, notchRight: notchRight, notchBubble: notchBubble, notchLayout: notchLayout, notchHitFrame: notchHitFrame, notchDiff: notchDiff, formatDndUntil: formatDndUntil, UPDATE_PEEK_MS: UPDATE_PEEK_MS,
    NOTCH_SPRING: NOTCH_SPRING, notchSpringStep: notchSpringStep, notchClipBox: notchClipBox, notchClipInsets: notchClipInsets, notchHitMath: notchHitMath,
    LINES: LINES, ACT_NAMES: ACT_NAMES, ACT_AGAIN_MS: ACT_AGAIN_MS, SLEEP_AFTER_MS: SLEEP_AFTER_MS, NEAR_PX: NEAR_PX, CLICK_DELAY_MS: CLICK_DELAY_MS, CLOCK_WINDOW_MIN: CLOCK_WINDOW_MIN, RESUME_QUIET_MS: RESUME_QUIET_MS,
  };
})(typeof window !== 'undefined' ? window : globalThis);
