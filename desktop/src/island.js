// The floating bar. Motion and looks follow the approved prototype: a spring drives the bar's width, height and
// corner radius (written to CSS variables every frame, so a change of mind mid-way carries on from where it is),
// and the layers of content fade in a little after the shape has started to move.
// The small decisions (what it says, when it dozes, one click or two, the clock) are in island-logic.js.
(function () {
  'use strict';
  var L = window.IslandLogic;
  var isle = document.getElementById('isle'), stage = document.getElementById('stage'), $ = function (id) { return document.getElementById(id); };
  var invoke = function (cmd, args) {
    try { return Promise.resolve(window.__TAURI_INTERNALS__.invoke(cmd, args || {})); } catch (e) { return Promise.reject(e); }
  };
  var quiet = function () {};
  var WIN_W = 400, WIN_H = 440, EDGE = 10;

  // What the shell last said, and what follows from it.
  var shell = { theme: 'system', accent: 'blue', icon: 'pill', count: 0, items: [], note: '', up: false, dnd_until: 0, sound: true, fun: true, clock: true, duty: false, working: null, assistants: null, alert: null, urgent: null, notch_available: false, notch_docked: false, notch_drag_away: false, notch_width: 0, notch_style: '', notch_safe_top: 0, notch_menu_bar: 0, notch_max_half_w: 0, natural_scroll: true, strong_poke_count: 0, strong_poke_protected: false, strong_poke_label: '', meeting_mode: false };
  var data = [], dismissed = {}, busyRows = {}, started = false, seenAlert = 0, seenNote = '', seenMark = '', seenNotchLogo = '', shownRows = '', saidUpdate = '', isDark = true;
  var state = 'idle', peekTimer = 0, hoverTimer = 0, hoverOutTimer = 0, clickTimer = 0, nudgeTimer = 0, diffTimer = 0, lastLine = -1, lastStir = Date.now(), up = false;
  var systemSlept = false, dndExpireTimer = 0, blinkTimer = 0, sleepTimer = 0, clockTimer = 0;
  var wantUp = null, dragAway = false, prevNotchSnap = null;
  function isVisualDocked() { return Boolean(shell.notch_docked) && !dragAway; }
  function notchMode() { return isVisualDocked() && shell.notch_style === 'notch'; }
  var dnd = function () { return shell.dnd_until * 1000 > Date.now(); };
  var urgent = function () { return isle.classList.contains('urgent'); };

  // ---- The day's count, and what the clock has already said: kept in this page's own storage ----
  function stored(key) { try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch (e) { return null; } }
  function store(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* storage is off */ } }
  var handled = function () { return L.handledToday(stored('zy.handled'), L.dayKey(new Date())); };
  var handledOneMore = function () { store('zy.handled', L.handledPlusOne(stored('zy.handled'), L.dayKey(new Date()))); };

  // ---- Spring: one each for width, height, radius and horizontal offset (non-notch) ----
  var cur = { w: 0, h: 36, r: 18, x: 0, nw: 217, nh: 32, nr: 10, nx: -16 }, vel = { w: 0, h: 0, r: 0, x: 0, nw: 0, nh: 0, nr: 0, nx: 0 }, to = { w: 0, h: 36, r: 18, x: 0, nw: 217, nh: 32, nr: 10, nx: -16 }, raf = 0, last = 0, K = 250, C = 21;
  // ---- Notch-mode real-time spring, fixed-box clip-path & content staging ----
  var nCur = { l: 75.5, r: 324.5, bh: 0, rad: 10, nh: 32 };
  var nVel = { l: 0, r: 0, bh: 0, rad: 0, nh: 0 };
  var nTo  = { l: 75.5, r: 324.5, bh: 0, rad: 10, nh: 32 };
  var nBox = { boxL: 75.5, boxR: 324.5, boxW: 249, boxH: 32 };
  var nSpringParams = L.NOTCH_SPRING.expand;
  var nAnimating = false, nReady = false;
  var nTopMeta = { cut: 185, iconSize: 20, contentW: 300, idleLeft: 32, openLeft: 57.5, restLogoX: 81.5, restRightCx: 308.5, targetTop: null };
  var nContent = { activeEl: null, activeU: 0, exitEl: null, exitU: 0, needGate: false, moreU: 0, idleRightU: 0, targetRightHasIdle: false };
  function easeOutPow(u, p) { var c = u <= 0 ? 0 : u >= 1 ? 1 : u; return 1 - Math.pow(1 - c, p); }
  function clearNotchLayerStyle(el) {
    if (!el) return;
    el.style.removeProperty('opacity');
    el.style.removeProperty('transform');
    el.style.removeProperty('pointer-events');
  }
  function applyNotchBox(box, topLay, view, contentW) {
    var cut = topLay.cut || 185;
    var cw = contentW || 300;
    var topW = topLay.left + cut + topLay.right;
    var topL = WIN_W / 2 - cut / 2 - topLay.left;
    stage.style.setProperty('--n-box-l', box.boxL.toFixed(2));
    stage.style.setProperty('--n-box-w', box.boxW.toFixed(2));
    stage.style.setProperty('--n-box-h', box.boxH.toFixed(2));
    stage.style.setProperty('--n-layer-x', ((WIN_W / 2 - box.boxL) - cw / 2).toFixed(2));
    stage.style.setProperty('--n-top-x', (topL - box.boxL).toFixed(2));
    stage.style.setProperty('--n-top-w', topW.toFixed(2));
    stage.style.setProperty('--n-left', topLay.left + 'px');
    stage.style.setProperty('--n-right', topLay.right + 'px');
    stage.style.setProperty('--n-icon', topLay.iconSize + 'px');
    stage.style.setProperty('--nh', String(nTo.nh));
    $('nTop').dataset.view = view;
    $('nLeft').classList.toggle('is-empty', topLay.left <= 0);
    $('nRight').classList.toggle('is-flush', topLay.right <= 0);
    var restPadL = view === 'idle'
      ? Math.max(0, (topLay.left - topLay.iconSize) / 2)
      : Math.max(0, Math.min(18, topLay.left - topLay.iconSize));
    nTopMeta.cut = cut;
    nTopMeta.iconSize = topLay.iconSize;
    nTopMeta.contentW = cw;
    nTopMeta.restLogoX = topL + restPadL;
    nTopMeta.restRightCx = (WIN_W / 2 + cut / 2) + topLay.right / 2;
  }
  function writeNotchFrame() {
    var cut = nTopMeta.cut || 185;
    var ins = L.notchClipInsets(nBox, nCur, WIN_W / 2, cut / 2);
    var surf = $('nSurface'), earL = $('nEarL'), earR = $('nEarR');
    var cp = 'inset(0px ' + ins.clipR.toFixed(2) + 'px ' + ins.clipB.toFixed(2) + 'px ' + ins.clipL.toFixed(2) + 'px round 0px 0px ' + ins.rad.toFixed(2) + 'px ' + ins.rad.toFixed(2) + 'px)';
    surf.style.clipPath = cp;
    earL.style.transform = 'translate3d(' + ins.earLX.toFixed(2) + 'px,0,0)';
    earR.style.transform = 'translate3d(' + ins.earRX.toFixed(2) + 'px,0,0)';
    earR.style.opacity = ins.earROpacity.toFixed(3);
    // Left logo glides smoothly with left wing via translate3d (zero width/padding reflow).
    var camL = WIN_W / 2 - cut / 2, camR = WIN_W / 2 + cut / 2;
    var curLW = Math.max(0, camL - ins.visL);
    var iconSize = nTopMeta.iconSize || 20;
    var idleLW = nTopMeta.idleLeft, openLW = nTopMeta.openLeft;
    var idlePadL = Math.max(0, (idleLW - iconSize) / 2);
    var openPadL = Math.max(0, Math.min(18, openLW - iconSize));
    var curPadL = openLW > idleLW + 0.5
      ? idlePadL + (openPadL - idlePadL) * Math.max(0, Math.min(1.06, (curLW - idleLW) / (openLW - idleLW)))
      : Math.max(0, (curLW - iconSize) / 2);
    var curLogoX = ins.visL + curPadL;
    $('nlogo').style.transform = 'translate3d(' + (curLogoX - nTopMeta.restLogoX).toFixed(2) + 'px,0,0)';
    // Right top indicators glide with right wing via translate3d + staged opacity.
    var curRW = Math.max(0, ins.visR - camR);
    var rShift = (camR + curRW / 2) - nTopMeta.restRightCx;
    var mp = easeOutPow(nContent.moreU, 2.2);
    $('nMoreBtn').style.opacity = mp.toFixed(3);
    $('nMoreBtn').style.transform = 'translate3d(' + rShift.toFixed(2) + 'px,0,0) scale(' + (0.88 + 0.12 * mp).toFixed(3) + ')';
    var ip = easeOutPow(nContent.idleRightU, 2.0);
    $('nRightIdle').style.opacity = ip.toFixed(3);
    // Content layers: opacity + 5px translateY + scale(.97 -> 1), zero blur.
    if (nContent.activeEl) {
      var ap = easeOutPow(nContent.activeU, 2.4);
      nContent.activeEl.style.opacity = ap.toFixed(3);
      nContent.activeEl.style.transform = 'translate3d(0,' + (-5 * (1 - ap)).toFixed(2) + 'px,0) scale(' + (0.97 + 0.03 * ap).toFixed(4) + ')';
    }
    if (nContent.exitEl && nContent.exitEl !== nContent.activeEl) {
      var eu = nContent.exitU <= 0 ? 0 : nContent.exitU >= 1 ? 1 : nContent.exitU;
      var ep = Math.pow(eu, 1.8);
      nContent.exitEl.style.opacity = ep.toFixed(3);
      nContent.exitEl.style.transform = 'translate3d(0,' + (-4 * (1 - ep)).toFixed(2) + 'px,0) scale(' + (0.975 + 0.025 * ep).toFixed(4) + ')';
      nContent.exitEl.style.pointerEvents = 'none';
    }
  }
  function stepNotchContent(dt) {
    var moving = false;
    var isWide = state === 'open' || state === 'menu';
    var moreTarget = isWide ? 1 : 0;
    var idleTarget = (state === 'idle' && nContent.targetRightHasIdle) ? 1 : 0;
    if (nContent.needGate && nTo.bh > 0) {
      if (nCur.bh / nTo.bh >= 0.30) nContent.needGate = false;
    } else if (nContent.needGate) {
      nContent.needGate = false;
    }
    if (nContent.activeEl) {
      if (!nContent.needGate && nContent.activeU < 1) {
        nContent.activeU = Math.min(1, nContent.activeU + dt / 0.200);
      }
      if (nContent.activeU < 1) moving = true;
    }
    if (nContent.exitEl && nContent.exitEl !== nContent.activeEl) {
      nContent.exitU = Math.max(0, nContent.exitU - dt / 0.085);
      if (nContent.exitU > 0) {
        moving = true;
      } else {
        clearNotchLayerStyle(nContent.exitEl);
        nContent.exitEl = null;
      }
    }
    if (moreTarget === 1) {
      if (!nContent.needGate && nContent.moreU < 1) nContent.moreU = Math.min(1, nContent.moreU + dt / 0.190);
      if (nContent.moreU < 1) moving = true;
    } else if (nContent.moreU > 0) {
      nContent.moreU = Math.max(0, nContent.moreU - dt / 0.085);
      if (nContent.moreU > 0) moving = true;
    }
    if (idleTarget === 1) {
      if (nCur.bh <= 24 && nContent.idleRightU < 1) nContent.idleRightU = Math.min(1, nContent.idleRightU + dt / 0.140);
      if (nContent.idleRightU < 1) moving = true;
    } else if (nContent.idleRightU > 0) {
      nContent.idleRightU = Math.max(0, nContent.idleRightU - dt / 0.085);
      if (nContent.idleRightU > 0) moving = true;
    }
    return moving;
  }
  function finishNotchAnim() {
    nCur = { l: nTo.l, r: nTo.r, bh: nTo.bh, rad: nTo.rad, nh: nTo.nh };
    nVel = { l: 0, r: 0, bh: 0, rad: 0, nh: 0 };
    nAnimating = false;
    stage.classList.remove('notch-animating');
    var targetTop = nTopMeta.targetTop;
    var restBox = L.notchClipBox(nTo, nTo, 0, 0, WIN_W, WIN_H, EDGE);
    nBox = restBox;
    if (targetTop) {
      applyNotchBox(restBox, targetTop, state, nTopMeta.contentW);
      stage.classList.toggle('notch-flush', targetTop.right <= 0);
    }
    var nw = nTo.r - nTo.l, nx = (nTo.l + nTo.r) / 2 - WIN_W / 2;
    stage.style.setProperty('--r', nTo.rad.toFixed(2));
    stage.style.setProperty('--nw', nw.toFixed(2));
    stage.style.setProperty('--nh', nTo.nh.toFixed(2));
    stage.style.setProperty('--nx', nx.toFixed(2));
    stage.style.setProperty('--h', nTo.bh.toFixed(2));
    stage.style.setProperty('--n-ear-l', '-6');
    stage.style.setProperty('--n-ear-r', (restBox.boxW - 1).toFixed(2));
    $('nSurface').style.removeProperty('clip-path');
    $('nEarL').style.removeProperty('transform');
    $('nEarR').style.removeProperty('transform');
    $('nEarR').style.removeProperty('opacity');
    $('nlogo').style.removeProperty('transform');
    $('nMoreBtn').style.removeProperty('transform');
    $('nMoreBtn').style.removeProperty('opacity');
    $('nRightIdle').style.removeProperty('opacity');
    clearNotchLayerStyle(isle.querySelector('.l-peek'));
    clearNotchLayerStyle(isle.querySelector('.l-open'));
    clearNotchLayerStyle(isle.querySelector('.l-menu'));
    nContent.exitEl = null; nContent.exitU = 0; nContent.needGate = false;
    nContent.activeEl = state === 'idle' ? null : isle.querySelector('.l-' + state);
    nContent.activeU = nContent.activeEl ? 1 : 0;
    nContent.moreU = (state === 'open' || state === 'menu') ? 1 : 0;
    nContent.idleRightU = (state === 'idle' && targetTop && targetTop.right > 0) ? 1 : 0;
    cur = { w: nw, h: nTo.bh, r: nTo.rad, x: 0, nw: nw, nh: nTo.nh, nr: targetTop ? targetTop.nr : 10, nx: nx };
    to = Object.assign({}, cur);
  }
  function write() {
    stage.style.setProperty('--w', cur.w.toFixed(2));
    stage.style.setProperty('--h', cur.h.toFixed(2));
    stage.style.setProperty('--r', cur.r.toFixed(2));
    stage.style.setProperty('--x', cur.x.toFixed(2));
  }
  function tick(now) {
    if (notchMode()) {
      var ndt = Math.min(.033, Math.max(.001, (now - last) / 1000 || .016));
      last = now;
      var springMoving = L.notchSpringStep(nCur, nVel, nTo, nSpringParams, ndt);
      var contentMoving = stepNotchContent(ndt);
      if (springMoving || contentMoving) {
        writeNotchFrame();
        raf = requestAnimationFrame(tick);
      } else {
        raf = 0;
        finishNotchAnim();
        reportNotchHit('settle');
      }
      return;
    }
    var dt = Math.min(.032, (now - last) / 1000 || .016); last = now; var moving = false;
    ['w', 'h', 'r', 'x', 'nw', 'nh', 'nr', 'nx'].forEach(function (k) {
      var a = -K * (cur[k] - to[k]) - C * vel[k];
      vel[k] += a * dt; cur[k] += vel[k] * dt;
      if (Math.abs(vel[k]) > .05 || Math.abs(cur[k] - to[k]) > .05) moving = true; else { cur[k] = to[k]; vel[k] = 0; }
    });
    write(); raf = moving ? requestAnimationFrame(tick) : 0;
  }
  function spring(target, stiff, damp) {
    to = { w: target.w, h: target.h, r: target.r, x: target.x || 0, nw: target.nw != null ? target.nw : cur.nw, nh: target.nh != null ? target.nh : cur.nh, nr: target.nr != null ? target.nr : cur.nr, nx: target.nx != null ? target.nx : cur.nx };
    K = stiff; C = damp;
    if (!raf) { last = performance.now(); raf = requestAnimationFrame(tick); }
  }
  function notchTiming(key, fallback) {
    try {
      var v = Number(localStorage.getItem(key));
      return isFinite(v) && v > 0 ? v : fallback;
    } catch (e) { return fallback; }
  }
  function resetNotchRuntime() {
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    nAnimating = false; nReady = false;
    prevNotchSnap = null;
    wheelSum = 0; wheelLocked = false; clearTimeout(wheelTimer); clearTimeout(wheelUnlockTimer);
    notchInside = false; rowsOwnWheel = false;
    clearTimeout(hoverTimer); hoverTimer = 0; clearTimeout(hoverOutTimer);
    $('nRight').removeAttribute('data-diff');
    clearTimeout(diffTimer);
    stage.classList.remove('notch-wide', 'notch-flush', 'notch-animating');
    ['--nw', '--nh', '--nx', '--n-box-l', '--n-box-w', '--n-box-h', '--n-top-x', '--n-top-w', '--n-ear-l', '--n-ear-r', '--n-layer-x'].forEach(function (p) { stage.style.removeProperty(p); });
    $('nSurface').style.removeProperty('clip-path');
    $('nEarL').style.removeProperty('transform');
    $('nEarR').style.removeProperty('transform');
    $('nEarR').style.removeProperty('opacity');
    $('nlogo').style.removeProperty('transform');
    $('nMoreBtn').style.removeProperty('transform');
    $('nMoreBtn').style.removeProperty('opacity');
    $('nRightIdle').style.removeProperty('opacity');
    clearNotchLayerStyle(isle.querySelector('.l-peek'));
    clearNotchLayerStyle(isle.querySelector('.l-open'));
    clearNotchLayerStyle(isle.querySelector('.l-menu'));
    lastNotchHit = '';
  }
  function syncNotchVisual() {
    var docked = isVisualDocked();
    var style = shell.notch_style || 'island';
    var nm = notchMode();
    isle.classList.toggle('docked', docked);
    isle.dataset.notch = docked ? style : '';
    isle.classList.toggle('has-assistants', typeof shell.assistants === 'number' && shell.assistants > 0);
    var rightBusy = !$('count').hidden || dnd() || $('act').classList.contains('on');
    isle.classList.toggle('wing-r-busy', rightBusy);
    if (docked) {
      if (style === 'menubar') {
        isle.style.setProperty('--dock-idle-h', '28px');
        isle.style.setProperty('--notch-pad', '10px');
      } else if (style === 'notch') {
        isle.style.removeProperty('--dock-idle-h');
        isle.style.removeProperty('--notch-pad');
      } else {
        var topPt = 3;
        var safeTop = shell.notch_safe_top || 40;
        var menuBar = shell.notch_menu_bar || 45;
        var bottomPt = Math.max(safeTop + 1, Math.min(menuBar - 2, Math.max(safeTop + 2, menuBar - 3)));
        var idleH = Math.max(38, Math.round(bottomPt - topPt));
        var pad = Math.max(idleH + 2, Math.ceil(safeTop - topPt + 3));
        isle.style.setProperty('--dock-idle-h', idleH + 'px');
        isle.style.setProperty('--notch-pad', pad + 'px');
      }
    } else {
      isle.style.removeProperty('--dock-idle-h');
      isle.style.removeProperty('--notch-pad');
    }
    if (nm && !stage.classList.contains('notch-mode')) {
      clearTimeout(actTimer); clearTimeout(emptyTimer); clearTimeout(hoverTimer); hoverTimer = 0;
      clearTimeout(hoverOutTimer);
    } else if (!nm && stage.classList.contains('notch-mode')) {
      resetNotchRuntime();
      scheduleAct();
    }
    stage.classList.toggle('notch-mode', nm);
    stage.classList.toggle('notch-wide', nm && (state === 'open' || state === 'menu'));
    stage.dataset.icon = ['pill', 'note', 'box', 'crystal'].indexOf(shell.icon) >= 0 ? shell.icon : 'pill';

  }
  function measureNotchTop(view) {
    var v = view || state;
    var snap = currentNotchSnap();
    var kind = L.notchRight(snap);
    var nr = $('nRight');
    if (nr.dataset.kind !== kind) nr.dataset.kind = kind;
    var bubble = L.notchBubble(snap.count);
    var svg = $('ncount');
    if (svg.dataset.text !== bubble.text) {
      svg.dataset.text = bubble.text;
      svg.style.setProperty('--bubble-width', bubble.width + 'px');
      svg.setAttribute('viewBox', '0 0 ' + bubble.width + ' 17.5');
      $('nShape').setAttribute('d', bubble.path);
      $('nRim').setAttribute('d', bubble.path);
      $('ncountNum').setAttribute('x', bubble.width / 2);
      $('ncountNum').setAttribute('y', snap.count ? 11.9 : 11.6);
      $('ncountNum').textContent = bubble.text;
    }
    if (v === 'peek') {
      var peekKind = snap.dnd ? (snap.count ? 'dnd-count' : 'dnd') : snap.count ? 'count' : shell.working ? 'working' : '';
      var preview = $('nPeekIndicator');
      if (preview.dataset.kind !== peekKind) preview.dataset.kind = peekKind;
      if ($('nPeekCount').textContent !== bubble.text) $('nPeekCount').textContent = bubble.text;
    }
    // Use the intrinsic width even when space on a scaled display limited the previous state.
    var idleIndicator = $('nRightIdle');
    var contentWidth = parseFloat(getComputedStyle(idleIndicator).width) || 0;
    var baseArgs = { cut: shell.notch_width || 185, safeTop: shell.notch_safe_top || 32, contentWidth: contentWidth, maxHalfW: shell.notch_max_half_w || 0, windowWidth: WIN_W };
    var lay = L.notchLayout(Object.assign({ view: v }, baseArgs));
    var idleLay = v === 'idle' ? lay : L.notchLayout(Object.assign({ view: 'idle' }, baseArgs));
    var inset = Math.min(6, Math.max(0, (idleLay.right - 20) / 2));
    idleIndicator.style.left = inset + 'px';
    idleIndicator.style.setProperty('--n-fit', contentWidth ? Math.min(1, (idleLay.right - 2 * inset) / contentWidth) : 1);
    var openLay = v !== 'idle' ? lay : L.notchLayout(Object.assign({ view: 'open' }, baseArgs));
    var nh = Math.max(30, Math.round(shell.notch_safe_top || 32));
    var isWide = v === 'open' || v === 'menu' || v === 'peek';
    if (isWide) stage.style.setProperty('--n-content', String(lay.w));
    else if (!stage.style.getPropertyValue('--n-content')) stage.style.setProperty('--n-content', String(openLay.w));
    var modeLabel = snap.rec ? t('rec.mode') : snap.dnd ? t('bar.dnd') : snap.duty ? t('bar.duty') : '';
    var label = v === 'menu' ? t('bar.back') : v === 'open' ? t('bar.quick') : modeLabel + t('bar.unread', { n: snap.count });
    if (nr.getAttribute('aria-label') !== label) nr.setAttribute('aria-label', label);
    var l = WIN_W / 2 + lay.x - lay.w / 2;
    var idleHitRight = v === 'open' ? WIN_W / 2 + idleLay.cut / 2 + idleLay.right : 0;
    return { nw: lay.w, nh: nh, nr: lay.radius, nx: lay.x, l: l, r: l + lay.w, left: lay.left, right: lay.right, cut: lay.cut, iconSize: lay.iconSize, kind: kind, idleLeft: idleLay.left, idleHitRight: idleHitRight, openLeft: openLay.left, contentW: openLay.w };
  }
  function measure(name) {
    var el = isle.querySelector('.l-' + name);
    if (notchMode()) {
      var topM = measureNotchTop(name);
      if (name === 'idle') return { w: topM.nw, h: 0, x: 0, top: topM };
      return { w: el.offsetWidth, h: el.offsetHeight, x: 0, top: topM };
    }
    if (name === 'idle' && isVisualDocked()) {
      syncNotchVisual();
      var style = shell.notch_style || 'island';
      if (style === 'menubar') {
        // 无挖孔 Mac / 外接大屏：中间无摄像头孔，保持紧凑 ~84px 迷你黑晶岛。
        isle.style.setProperty('--dock-pl', '14px');
        isle.style.setProperty('--dock-pr', '14px');
        isle.style.setProperty('--notch-gap', '0px');
      } else {
        isle.style.setProperty('--dock-pl', '15px');
        isle.style.setProperty('--dock-pr', '15px');
        isle.style.setProperty('--notch-gap', '0px');
        var leftEl = el.querySelector(shell.fun ? '.eyes' : '.mark');
        var leftSpan = leftEl ? (leftEl.offsetLeft + leftEl.offsetWidth) : 28;
        var baseW = el.offsetWidth;
        var rightSpan = Math.max(18, baseW - leftSpan - 9);
        var cutoutW = Math.ceil(shell.notch_width || 59);
        var wingW = Math.max(leftSpan + 12, rightSpan + 12);
        var targetW = wingW * 2 + cutoutW;
        isle.style.setProperty('--notch-gap', Math.max(20, targetW - baseW) + 'px');
      }
    } else if (name === 'idle') {
      isle.style.removeProperty('--dock-pl');
      isle.style.removeProperty('--dock-pr');
      isle.style.removeProperty('--notch-gap');
    }
    return { w: el.offsetWidth, h: el.offsetHeight, x: 0 };
  }

  // The shell is told where the bar is inside the window, so that only the bar takes the mouse.
  // In notch mode, hit rects are pure math: union at expand start, final at settle, idle immediately on collapse.
  var hitTimer = 0, lastNotchHit = '';
  function reportNotchHit(mode, fromState) {
    if (!notchMode()) return;
    var hit = L.notchHitMath(fromState || nCur, nTo, mode, EDGE, mode === 'expand' ? nBox : null);
    var d = hit.drop;
    var key = [
      state === 'idle',
      hit.x.toFixed(1), hit.y.toFixed(1), hit.w.toFixed(1), hit.h.toFixed(1),
      d ? [d.x.toFixed(1), d.y.toFixed(1), d.w.toFixed(1), d.h.toFixed(1)].join(',') : 'none'
    ].join('/');
    if (key === lastNotchHit) return;
    lastNotchHit = key;
    tellHit(hit.x, hit.y, hit.w, hit.h, d);
  }
  function tellHit(x, y, w, h, drop) {
    var clampedW = Math.max(1, Math.min(WIN_W, w));
    var clampedX = Math.max(0, Math.min(WIN_W - clampedW, x));
    if (notchMode()) {
      var payload = { x: clampedX, y: y, w: clampedW, h: h, idle: state === 'idle', strict: true };
      if (drop) {
        var dw = Math.max(1, Math.min(WIN_W, drop.w));
        var dx = Math.max(0, Math.min(WIN_W - dw, drop.x));
        var dh = Math.min(WIN_H - drop.y, drop.h);
        payload.dropX = dx; payload.dropY = drop.y; payload.dropW = dw; payload.dropH = dh;
      }
      invoke('island_hit', payload).catch(quiet);
      return;
    }
    // The bar is in the middle of the page as it really is. The shell is told that size and the page's pixel ratio
    // too: a window left at another screen's scale is not 400 wide in these pixels, and the bar is not where the
    // sums above put it.
    var vw = window.innerWidth || WIN_W, vh = window.innerHeight || WIN_H;
    var offX = (vw - WIN_W) / 2, offY = up ? vh - WIN_H : 0;
    // Only the part of the bar that is on the page counts.
    var x0 = Math.max(0, clampedX + offX), y0 = Math.max(0, y + offY);
    var x1 = Math.min(vw, clampedX + offX + clampedW), y1 = Math.min(vh, y + offY + h);
    invoke('island_hit', { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0), idle: state === 'idle', viewW: vw, viewH: vh, dpr: window.devicePixelRatio || 1 }).catch(quiet);
  }
  window.addEventListener('resize', function () { if (!notchMode()) reportHit(); });
  function reportHit() {
    if (notchMode()) {
      clearTimeout(hitTimer);
      reportNotchHit('settle');
      return;
    }
    var curLeft = (WIN_W - cur.w) / 2 + (cur.x || 0), curRight = curLeft + cur.w;
    var toLeft = (WIN_W - to.w) / 2 + (to.x || 0), toRight = toLeft + to.w;
    var left2 = Math.min(curLeft, toLeft), right2 = Math.max(curRight, toRight);
    var y = up ? WIN_H - EDGE - Math.min(WIN_H - EDGE, Math.max(cur.h, to.h)) : EDGE;
    tellHit(left2, y, right2 - left2, Math.min(WIN_H - EDGE, Math.max(cur.h, to.h)), null);
    clearTimeout(hitTimer); hitTimer = setTimeout(function () { tellHit((WIN_W - to.w) / 2 + (to.x || 0), up ? WIN_H - EDGE - Math.min(WIN_H - EDGE, to.h) : EDGE, to.w, Math.min(WIN_H - EDGE, to.h), null); }, 600);
  }

  function idleRadius(m) {
    if (!isVisualDocked()) return m.h / 2;
    if (shell.notch_style === 'notch') return m.top ? m.top.nr : 10;
    if (shell.notch_style === 'menubar') return 13;
    return m.h / 2;
  }

  function go(next) {
    if (next === 'idle' && recHeld()) next = 'rec';
    if (notchMode()) {
      if (!stage.classList.contains('notch-mode')) syncNotchVisual();
      var prevState = state;
      state = next === 'hover' ? 'open' : next;
      syncNotchLogo();
      stage.classList.toggle('notch-wide', state === 'open' || state === 'menu');
      if (state !== 'idle') { stir(); if (actBusy) actClear(); }
      var nm = measure(state);
      var top = nm.top;
      var radius = state === 'idle' ? top.nr : state === 'peek' ? 12 : 16;
      var target = { l: top.l, r: top.r, bh: nm.h, rad: radius, nh: top.nh, idleHitRight: top.idleHitRight };
      var fromSnap = nReady ? { l: nCur.l, r: nCur.r, bh: nCur.bh, rad: nCur.rad, nh: nCur.nh } : Object.assign({}, target);
      nTopMeta.targetTop = top;
      nTopMeta.idleLeft = top.idleLeft;
      nTopMeta.openLeft = top.openLeft;
      nTopMeta.contentW = top.contentW;
      nTo = target;
      isle.dataset.state = state;
      var reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
      var dist = Math.abs(fromSnap.l - target.l) + Math.abs(fromSnap.r - target.r) + Math.abs(fromSnap.bh - target.bh) + Math.abs(fromSnap.rad - target.rad) + Math.abs(fromSnap.nh - target.nh);
      if (!nReady || reduced || (dist < 0.4 && prevState === state && !nAnimating)) {
        if (raf) { cancelAnimationFrame(raf); raf = 0; }
        nReady = true;
        finishNotchAnim();
        reportNotchHit('settle');
        return;
      }
      var collapsing = state === 'idle' && (prevState !== 'idle' || (target.r - target.l) < (fromSnap.r - fromSnap.l));
      var expanding = state !== 'idle' && (prevState === 'idle' || fromSnap.bh < 1);
      nSpringParams = collapsing ? L.NOTCH_SPRING.collapse : expanding ? L.NOTCH_SPRING.expand : L.NOTCH_SPRING.morph;
      // Fix container once to max bounds (plus overshoot pad on expand/morph); keep existing box on reversal if it already covers target.
      var padX = collapsing ? 0 : 6, padY = collapsing ? 0 : 6;
      var needBox = L.notchClipBox(fromSnap, target, padX, padY, WIN_W, WIN_H, EDGE);
      var boxCovered = nAnimating && nBox.boxL <= needBox.boxL + 0.5 && nBox.boxR >= needBox.boxR - 0.5 && nBox.boxH >= needBox.boxH - 0.5;
      if (!boxCovered) {
        nBox = needBox;
        var camL = WIN_W / 2 - top.cut / 2, camR = WIN_W / 2 + top.cut / 2;
        var maxLeft = Math.max(top.left, Math.max(0, camL - fromSnap.l));
        var maxRight = Math.max(top.right, Math.max(0, fromSnap.r - camR));
        var boxView = (state !== 'idle' || prevState !== 'idle') ? (state === 'idle' ? prevState : state) : 'idle';
        applyNotchBox(nBox, { cut: top.cut, left: maxLeft, right: maxRight, iconSize: top.iconSize }, boxView, top.contentW);
      }
      // Configure content layer choreography (slow-in after ~30% open, 0ms fast-out on collapse).
      var nextEl = state === 'idle' ? null : isle.querySelector('.l-' + state);
      if (prevState !== state) {
        if (nContent.activeEl && nContent.activeEl !== nextEl) {
          if (nContent.exitEl && nContent.exitEl !== nContent.activeEl) clearNotchLayerStyle(nContent.exitEl);
          nContent.exitEl = nContent.activeEl;
          nContent.exitU = nContent.activeU;
        }
        if (nextEl && nContent.exitEl === nextEl) {
          nContent.activeEl = nextEl;
          nContent.activeU = nContent.exitU;
          nContent.exitEl = null;
          nContent.exitU = 0;
        } else {
          nContent.activeEl = nextEl;
          nContent.activeU = 0;
        }
        nContent.needGate = Boolean(nextEl && target.bh > 0 && (nCur.bh / target.bh) < 0.30);
      } else if (nextEl) {
        nContent.activeEl = nextEl;
        if (!nAnimating) nContent.activeU = 1;
        nContent.needGate = false;
      }
      nContent.targetRightHasIdle = state === 'idle' && top.right > 0;
      nAnimating = true;
      stage.classList.add('notch-animating');
      writeNotchFrame();
      // Only a real fold (card or menu back to the bar) gives the mouse back at once; idle-to-idle width changes keep
      // the larger shape until they settle, so a visible wing never counts as outside.
      reportNotchHit(state === 'idle' && prevState !== 'idle' ? 'collapse' : 'expand', fromSnap);
      if (!raf) { last = performance.now(); raf = requestAnimationFrame(tick); }
      return;
    }
    clearTimeout(hoverOutTimer);
    state = next; isle.dataset.state = next;
    stage.classList.toggle('notch-wide', false);
    if (next === 'hover') sayIdle();
    if (next !== 'idle') { stir(); if (actBusy) actClear(); }
    var m = measure(next);
    var r = next === 'open' ? 26 : next === 'menu' ? 20 : next === 'rec' ? Math.min(24, m.h / 2) : (isVisualDocked() && (next === 'hover' || next === 'peek') ? 20 : idleRadius(m));
    if (next === 'idle') {
      spring({ w: m.w, h: m.h, r: r, x: m.x || 0 }, 330, 34);
    } else {
      spring({ w: m.w, h: m.h, r: r, x: m.x || 0 }, 250, 21);
    }
    reportHit();
    if (wantUp !== null && (next === 'idle' || next === 'hover')) place();
    scheduleSleep();
    scheduleAct();
  }

  // ---- Small movements of the whole bar: position and scale only, never the spring's width and height ----
  function triggerNotchDiff(kind) {
    if (!notchMode() || state !== 'idle' || !kind || kind === 'none') return;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    var nr = $('nRight');
    clearTimeout(diffTimer);
    nr.removeAttribute('data-diff');
    void nr.offsetWidth;
    nr.setAttribute('data-diff', kind);
    diffTimer = setTimeout(function () { nr.removeAttribute('data-diff'); }, 320);
  }
  function drop() {
    if (notchMode()) {
      if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      var layer = isle.querySelector('.l-' + state);
      if (layer) layer.animate([{ transform: 'none' }, { transform: 'translateY(2.5px)', offset: .45 }, { transform: 'none' }], { duration: 320, easing: 'cubic-bezier(.3,.7,.3,1)' });
      return;
    }
    if (shell.notch_docked) {
      isle.animate([{ transform: 'translateZ(0)' }, { transform: 'translateZ(0) translateY(3px)', offset: .45 }, { transform: 'none' }], { duration: 360, easing: 'cubic-bezier(.3,.7,.3,1)' });
      return;
    }
    isle.animate([{ transform: 'translateY(' + (up ? 22 : -22) + 'px) scale(.86)' }, { transform: 'translateY(' + (up ? -5 : 5) + 'px) scale(1.03)', offset: .55 }, { transform: 'translateY(' + (up ? 2 : -2) + 'px) scale(1)', offset: .78 }, { transform: 'none' }], { duration: 520, easing: 'cubic-bezier(.3,.7,.3,1)' });
  }
  // (Each step keeps the bar on a layer of its own, like bump: going from no transform to one and back made the
  // browser redraw the ring and the glow, seen as a flash every time a strong reminder nodded.)
  function nod() {
    if (notchMode()) {
      if (menuHasUrgent() || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      var layer = isle.querySelector('.l-' + state);
      if (layer) layer.animate([{ transform: 'none' }, { transform: 'translateY(2px)', offset: .4 }, { transform: 'none' }], { duration: 300, easing: 'ease-in-out' });
      return;
    }
    if (shell.notch_docked) {
      isle.animate([{ transform: 'translateZ(0)' }, { transform: 'translateZ(0) translateY(2.5px)', offset: .4 }, { transform: 'translateZ(0)' }], { duration: 340, easing: 'ease-in-out' });
      return;
    }
    isle.animate([{ transform: 'translateZ(0)' }, { transform: 'translateZ(0) translateY(4px)', offset: .3 }, { transform: 'translateZ(0) translateY(-3px)', offset: .6 }, { transform: 'translateZ(0)' }], { duration: 380, easing: 'ease-in-out' });
  }
  function bump() { if (!notchMode()) isle.animate([{ transform: 'translateZ(0) scale(1)' }, { transform: 'translateZ(0) scale(1.07)' }, { transform: 'translateZ(0) scale(1)' }], { duration: 260, easing: 'cubic-bezier(.3,.7,.3,1)' }); }
  function confetti() {
    [[-34, -6], [0, 16], [34, -6]].forEach(function (v, i) {
      var d = document.createElement('i'); d.className = 'pop'; stage.appendChild(d);
      d.animate([{ opacity: 0, transform: 'translate(0,0) scale(.4)' }, { opacity: 1, transform: 'translate(' + v[0] * .6 + 'px,' + (v[1] * .6 + 6) + 'px) scale(1)', offset: .35 }, { opacity: 0, transform: 'translate(' + v[0] + 'px,' + (v[1] + 22) + 'px) scale(.6)' }], { duration: 700, delay: i * 60, easing: 'cubic-bezier(.2,.7,.3,1)' }).onfinish = function () { d.remove(); };
    });
  }
  // The strong reminder's sound: played natively in Rust (macOS NSSound / Windows PlaySoundW)
  // so this resident WebView never opens a long-lived AudioContext or holds coreaudiod awake.
  function chime() {
    if (!shell.sound || dnd()) return;
    invoke('island_play_chime').catch(quiet);
  }

  // ---- Idle: a greeting on hover, eyes, dozing off ----
  function sayIdle() {
    var el = $('say');
    var line = L.idleLine({ dnd: dnd(), count: data.length, assistants: shell.assistants });
    el.textContent = '';
    var b = document.createElement('b'); b.textContent = L.greeting(new Date().getHours()); el.appendChild(b);
    el.appendChild(document.createTextNode(line.rest));
    $('live').hidden = !line.live;
  }
  function stir() { lastStir = Date.now(); wakeMotion(); scheduleSleep(); }
  // ---- 省显卡：悬浮窗永远在最上层、不会被盖住，只要有一个动画在跑，WindowServer 就得每帧重画它 ----
  // 20 秒内没人碰、状态没变，就给 <html> 挂 zy-rest（island.html 里的规则让循环动画停在原地）；一有动静就摘掉。
  var REST_AFTER_MS = 20000, restTimer = 0, rootEl = document.documentElement;
  function stopBlink() { clearTimeout(blinkTimer); blinkTimer = 0; }
  function scheduleBlink() {
    stopBlink();
    if (document.hidden || rootEl.classList.contains('zy-rest') || isle.classList.contains('sleepy') || isle.classList.contains('happy') || notchMode()) return;
    blinkTimer = setTimeout(function () {
      blinkTimer = 0;
      if (document.hidden || rootEl.classList.contains('zy-rest') || isle.classList.contains('sleepy') || isle.classList.contains('happy') || notchMode()) return;
      document.querySelectorAll('.eyes').forEach(function (eyes) {
        eyes.classList.remove('blink'); void eyes.offsetWidth; eyes.classList.add('blink');
        setTimeout(function () { eyes.classList.remove('blink'); }, 450);
      });
      scheduleBlink();
    }, 5200);
  }
  function wakeMotion() {
    rootEl.classList.remove('zy-rest');
    clearTimeout(restTimer);
    restTimer = setTimeout(function () {
      rootEl.classList.add('zy-rest');
      stopBlink();
    }, REST_AFTER_MS);
    scheduleBlink();
  }
  function syncHidden() {
    rootEl.classList.toggle('zy-hidden', document.hidden);
    if (document.hidden) {
      stopBlink();
      clearTimeout(actTimer); actTimer = 0;
    } else {
      scheduleBlink();
      scheduleAct();
      scheduleClock();
      if (started) refresh();
    }
  }
  document.addEventListener('visibilitychange', syncHidden);
  window.addEventListener('online', function () { if (started) refresh(); });
  syncHidden();
  // 状态、表情、提醒一变就算有动静（只看 class 和 data-state，不看眼睛跟鼠标时改的内联样式）。
  // classList.add 加一个已有的 class 也会报一次变动，所以只认值真变了的。
  if (typeof MutationObserver === 'function') {
    var changed = new MutationObserver(function (records) {
      if (records.some(function (r) { return r.oldValue !== r.target.getAttribute(r.attributeName); })) wakeMotion();
    });
    changed.observe(isle, { attributes: true, attributeOldValue: true, attributeFilter: ['class', 'data-state'] });
    changed.observe(stage, { attributes: true, attributeOldValue: true, attributeFilter: ['class'] });
  }
  wakeMotion();
  function scheduleSleep() {
    clearTimeout(sleepTimer);
    sleepTimer = 0;
    if ((rec && rec.view) || !shell.fun || state !== 'idle' || urgent() || isle.classList.contains('sleepy')) return;
    var wait = Math.max(0, L.SLEEP_AFTER_MS - (Date.now() - lastStir));
    sleepTimer = setTimeout(function () {
      sleepTimer = 0;
      if (!(rec && rec.view) && L.shouldSleep({ fun: shell.fun, state: state, urgent: urgent(), idleMs: Date.now() - lastStir })) {
        isle.classList.add('sleepy');
        stopBlink();
        clearTimeout(actTimer); actTimer = 0;
      } else {
        scheduleSleep();
      }
    }, wait + 50);
  }
  function awake() {
    var wasSleepy = isle.classList.contains('sleepy');
    if (wasSleepy) { isle.classList.remove('sleepy'); if (state === 'idle') nod(); }
    stir();
    if (wasSleepy) scheduleAct();
  }
  // The shell says where the mouse is (in this window's pixels) a few times a second while the bar is idle: the
  // window itself lets the mouse through, so the page would not know.
  window.__islandCursor = function (x, y) {
    var r = isle.getBoundingClientRect(), dx = x - (r.left + r.width / 2), dy = y - (r.top + r.height / 2), look = L.eyeOffset(dx, dy);
    isle.style.setProperty('--ex', look.x); isle.style.setProperty('--ey', look.y);
    if (L.comesNear(dx, dy)) awake();
  };
  // Teased with a double click: a smile, a wobble, a word.
  function tease() {
    lastLine = L.nextLine(lastLine, Math.random());
    isle.classList.add('happy'); setTimeout(function () { isle.classList.remove('happy'); }, 1600);
    if (!shell.notch_docked) {
      isle.animate([{ transform: 'rotate(0)' }, { transform: 'rotate(-5deg)' }, { transform: 'rotate(4deg)' }, { transform: 'rotate(-2deg)' }, { transform: 'none' }], { duration: 460, easing: 'ease-in-out' });
    }
    peek(t('avatar'), L.LINES[lastLine], '', false, 1800);
  }

  // ---- Small idle acts, as in the prototype's table: the eyes plus one small thing beside them, and a look for
  // each. One at a time; the bar widens for it by the spring and goes back when it is over.
  var SPARK = '<g class="spark" stroke="#d97757" stroke-width="2.3" stroke-linecap="round"><path d="M30 3.5v15M22.5 11h15M24.7 5.7l10.6 10.6M35.3 5.7 24.7 16.3"/></g>';
  // For the other agents: a plain dot going round, no drawing of anybody's mark.
  var ORB = '<g class="spark"><circle cx="30" cy="11" r="6.5" fill="none" style="stroke:var(--isle-line)" stroke-width="1.6"/><circle cx="30" cy="4.5" r="2.4" style="fill:var(--isle-ink-2)"/></g>';
  var OK = '<g class="d-ok" style="transform-origin:36px 5px"><circle cx="36" cy="5" r="4.2" class="x-accent-fill"/><path d="M34 5l1.5 1.5L38 3.8" fill="none" class="x-on-accent-stroke" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></g>';
  // The sprout is drawn as far as today has got (0 to 3), growing there from where it was last seen (-1: not yet today).
  function sproutHtml(stage, prev) {
    var from = Math.min(prev, stage);
    return '<svg class="x-sprout x-sprout-s' + stage + ' x-sprout-p' + from + (from === stage ? ' x-sprout-same' : '') + '" width="26" height="22" viewBox="0 0 26 22"><ellipse class="x-sprout-soil" cx="13" cy="18.8" rx="6.2" ry="1.5"/><path class="x-sprout-pot" d="M8.5 18.5c2.8-.7 6.2-.7 9 0" fill="none" stroke-width="1.2" stroke-linecap="round"/><g class="x-sprout-crown"><g class="x-sprout-bud"><path d="M13 18.2v-2.6" fill="none" stroke="#10b981" stroke-width="1.7" stroke-linecap="round"/><path d="M13 16c-2.2-1.8-2.6-3.8-.7-4.5 1.3-.4 2.3 1.1.7 4.5z" fill="#34d399"/><path d="M13 16.2c2-1.5 2.4-3.2.8-3.8-1-.4-1.8.8-.8 3.8z" fill="#10b981"/></g><path class="x-sprout-stem1" d="M13 18.4c0-2.6-.3-5.2-.2-7.8" fill="none" stroke="#10b981" stroke-width="1.65" stroke-linecap="round"/><path class="x-sprout-leaf1" d="M12.7 13.8c-4.2-.4-6.4-2.8-5.4-4.6 1-1.7 4.1-.5 5.5 3.6z" fill="#22c55e"/><path class="x-sprout-stem2" d="M13 18.4c0-4.2.2-8.2.5-11.8" fill="none" stroke="#10b981" stroke-width="1.65" stroke-linecap="round"/><path class="x-sprout-leaf2" d="M13.3 11.4c4.2-.6 6.4-3 5.3-4.8-1.1-1.7-4.1-.4-5.4 3.8z" fill="#34d399"/><g class="x-sprout-flower"><circle cx="13.5" cy="3.1" r="1.75" fill="#fb7185"/><circle cx="15.8" cy="4.8" r="1.75" fill="#f43f5e"/><circle cx="14.9" cy="7.4" r="1.75" fill="#fb7185"/><circle cx="12.1" cy="7.4" r="1.75" fill="#f43f5e"/><circle cx="11.2" cy="4.8" r="1.75" fill="#fb7185"/><circle cx="13.5" cy="5.4" r="1.55" fill="#fbbf24"/></g><g class="x-sprout-spark" stroke="#fbbf24" stroke-width="1" stroke-linecap="round"><path d="M6.5 4.2v2.2M5.4 5.3h2.2M20.5 3.2v2.2M19.4 4.3h2.2"/></g></g></svg>';
  }
  var ACTS = {
    dispatch: { w: 40, dur: 3900, eyes: [[0, 'look'], [2700, 'squint']], html: '<svg width="40" height="22" viewBox="0 0 40 22">' + SPARK + '<g class="d-card"><rect x="1" y="6" width="11" height="9" rx="2" fill="#fff"/><path d="M3.5 9.5h6M3.5 12h3.5" stroke="#a1a1aa" stroke-width="1" stroke-linecap="round"/></g>' + OK + '</svg>' },
    learn: { w: 50, dur: 3800, eyes: [[0, 'scan'], [2400, 'wide']], html: '<span class="board"><b>E=mc<sup>2</sup></b></span><span class="star">✦</span>' },
    trade: { w: 42, dur: 3800, eyes: [[0, 'scan'], [1900, 'wide'], [2600, 'squint']], html: '<svg class="kline" width="42" height="22" viewBox="0 0 42 22"><rect x="3" y="12" width="3.4" height="6" rx="1" fill="#22c55e"/><rect x="10" y="9" width="3.4" height="8" rx="1" fill="#ef4444"/><rect x="17" y="11" width="3.4" height="5" rx="1" fill="#22c55e"/><rect x="24" y="6" width="3.4" height="9" rx="1" fill="#ef4444"/><rect x="31" y="3" width="3.4" height="8" rx="1" fill="#ef4444"/><path class="line" d="M2 17 9 13l7 2 8-6 9-5" fill="none" style="stroke:var(--isle-ink-2)" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/><path class="up" d="M38 9V3m0 0-2.4 2.6M38 3l2.4 2.6" fill="none" stroke="#ef4444" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>' },
    read: { w: 34, dur: 3600, eyes: [[0, 'scan']], html: '<svg class="book" width="32" height="22" viewBox="0 0 32 22"><path d="M3 5.5c4-1.6 8-1.6 12 0v12c-4-1.6-8-1.6-12 0z" fill="#fff"/><path class="page" d="M17 5.5c4-1.6 8-1.6 12 0v12c-4-1.6-8-1.6-12 0z" fill="#f4f4f5"/><path d="M5.5 8.5c2.4-.7 4.6-.7 7 0M5.5 11.5c2.4-.7 4.6-.7 7 0M19.5 8.5c2.4-.7 4.6-.7 7 0M19.5 11.5c2.4-.7 4.6-.7 7 0" fill="none" stroke="#a1a1aa" stroke-width=".9" stroke-linecap="round"/><path d="M16 5v13" stroke="#d4d4d8" stroke-width="1"/></svg>' },
    code: { w: 42, dur: 3900, eyes: [[0, 'dart']], html: '<span class="code"><i></i><i></i><i></i><u></u></span>' },
    coffee: { w: 28, dur: 3800, eyes: [[300, 'squint']], html: '<svg class="cup" width="26" height="22" viewBox="0 0 26 22"><path class="steam" d="M8 7c-1.4-1.6 1.4-2.4 0-4" fill="none" style="stroke:var(--isle-ink-2)" stroke-width="1.1" stroke-linecap="round"/><path class="steam" d="M13 7c-1.4-1.6 1.4-2.4 0-4" fill="none" style="stroke:var(--isle-ink-2)" stroke-width="1.1" stroke-linecap="round"/><path d="M4 9h13v5a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5z" fill="#fff"/><path d="M17 10.5h1.6a2.6 2.6 0 0 1 0 5.2H16.6" fill="none" stroke="#fff" stroke-width="1.6"/></svg>' },
    music: { w: 34, dur: 3800, eyes: [[0, 'squint']], cls: 'sway', html: '<span class="note">♪</span><span class="note">♫</span><span class="note">♪</span>' },
    fish: { w: 30, dur: 3600, eyes: [[0, 'look'], [1700, 'peer']], html: '<svg class="fish" width="26" height="22" viewBox="0 0 26 22"><path class="tail" d="M16 11l7-5v10z" fill="#f59e0b"/><ellipse cx="11" cy="11" rx="7.5" ry="4.8" fill="#fbbf24"/><path d="M9 6.6c1.6-2 4-2 5 .2" fill="#f59e0b"/><circle cx="7" cy="10" r="1.3" fill="#fff"/><circle cx="6.7" cy="10" r=".6" fill="#111"/></svg><i class="bubble"></i>' },
    hands: { w: 34, dur: 3500, eyes: [[0, 'scan']], html: '<svg class="hands" width="32" height="22" viewBox="0 0 32 22"><rect class="card" x="9" y="3" width="14" height="13" rx="2.5" fill="#fff" stroke="#d4d4d8" stroke-width=".8"/><rect class="card" x="9" y="3" width="14" height="13" rx="2.5" fill="#fff" stroke="#d4d4d8" stroke-width=".8"/><rect class="card" x="9" y="3" width="14" height="13" rx="2.5" fill="#fff" stroke="#d4d4d8" stroke-width=".8"/><rect x="9" y="3" width="14" height="13" rx="2.5" fill="#fff" stroke="#d4d4d8" stroke-width=".8"/><path d="M12 7.5h8M12 10.5h5" stroke="#a1a1aa" stroke-width="1.1" stroke-linecap="round"/><ellipse class="mitt" cx="8.5" cy="16" rx="3.6" ry="3" fill="#e4e4e7"/><ellipse class="mitt" cx="23.5" cy="16" rx="3.6" ry="3" fill="#e4e4e7"/></svg>' },
    peer: { w: 0, dur: 2300, eyes: [[0, 'peer']] },
    yawn: { w: 0, dur: 1600, eyes: [[300, 'squint']], yawn: true },
    // ---- The twelve below are of other kinds, so that the bar does not always do the same
    // sort of thing. Each wears a class of its own while it is on (cls); the styles are at the end of island.html, and
    // when each may come is in island-logic.js.
    // The bar itself moves (body: the steps, for isle.animate over the act's time).
    stretch: { w: 0, dur: 3600, eyes: [[220, 'squint'], [2650, 'look']], cls: 'a-stretch', body: [ { transform: 'translateZ(0) scale(1, 1)', offset: 0 }, { transform: 'translateZ(0) scale(1.38, .86)', offset: .24 }, { transform: 'translateZ(0) scale(1.42, .84)', offset: .54 }, { transform: 'translateZ(0) scale(.91, 1.07)', offset: .74 }, { transform: 'translateZ(0) scale(1.03, .98)', offset: .87 }, { transform: 'translateZ(0) scale(1, 1)', offset: 1 } ] },
    sneeze: { w: 18, dur: 3700, eyes: [[150, 'squint'], [1650, 'wide'], [2400, 'look']], cls: 'a-sneeze', html: '<span class="x-sneeze-stage"><i class="x-sneeze-dot x-sneeze-d1"></i><i class="x-sneeze-dot x-sneeze-d2"></i><i class="x-sneeze-dot x-sneeze-d3"></i></span>', body: [ { transform: 'translateZ(0) translateY(0) rotate(0deg) scale(1, 1)', offset: 0 }, { transform: 'translateZ(0) translateY(-2px) rotate(-3deg) scale(.96, 1.04)', offset: .14 }, { transform: 'translateZ(0) translateY(-3px) rotate(-4.5deg) scale(.94, 1.06)', offset: .25 }, { transform: 'translateZ(0) translateY(-4.5px) rotate(-6deg) scale(.92, 1.08)', offset: .33 }, { transform: 'translateZ(0) translateY(6.5px) rotate(4.5deg) scale(1.14, .86)', offset: .38 }, { transform: 'translateZ(0) translateY(-2.5px) rotate(-2deg) scale(.97, 1.03)', offset: .47 }, { transform: 'translateZ(0) translateY(1px) rotate(.8deg) scale(1.02, .99)', offset: .56 }, { transform: 'translateZ(0) translateY(0) rotate(0deg) scale(1, 1)', offset: .68 }, { transform: 'translateZ(0) translateY(0) rotate(0deg) scale(1, 1)', offset: 1 } ] },
    // The two eyes go their own ways.
    pingpong: { w: 32, dur: 3800, eyes: [], cls: 'a-pingpong', html: '<span class="x-pingpong-stage"><i class="x-pingpong-net"></i><i class="x-pingpong-ball"></i></span>' },
    hide: { w: 28, dur: 3700, eyes: [], cls: 'a-hide', html: '<span class="x-hide-stage"></span>' },
    fly: { w: 18, dur: 3800, eyes: [], cls: 'a-fly', html: '<span class="x-fly-stage"><svg class="x-fly-bug" width="12" height="10" viewBox="0 0 12 10"><ellipse class="x-fly-w1" cx="4.3" cy="3.4" rx="2.3" ry="1.3"/><ellipse class="x-fly-w2" cx="7.7" cy="3.4" rx="2.3" ry="1.3"/><circle class="x-fly-body" cx="6" cy="5.5" r="1.4"/></svg></span>' },
    // Something comes in from outside. The drawing lies over the whole pill, which is why it starts left of the stage.
    plane: { w: 28, dur: 3600, eyes: [[0, 'look'], [2650, 'wide']], cls: 'a-plane', html: '<svg class="x-plane-svg" width="85" height="36" viewBox="0 0 85 36"><path class="x-plane-trail" d="M-4 23 C 18 22, 26 13, 46 15 S 70 21, 90 11" fill="none" style="stroke:var(--isle-ink-2)" stroke-width="1" stroke-dasharray="2.5 3" stroke-linecap="round"/><g class="x-plane-craft"><path d="M2 15 L18 18 L5 23 L7.5 18.5 Z" fill="#fff" stroke="#a1a1aa" stroke-width=".75" stroke-linejoin="round"/><path d="M18 18 L7.5 18.5 L9.5 22 L12.5 19.3 Z" fill="#d4d4d8" stroke="#a1a1aa" stroke-width=".6" stroke-linejoin="round"/></g></svg>' },
    paw: { w: 32, dur: 3800, eyes: [[0, 'look'], [1150, 'wide'], [2600, 'squint']], cls: 'a-paw', html: '<svg class="x-paw-svg" width="89" height="36" viewBox="0 0 89 36"><g class="x-paw-fish"><path class="x-paw-tail" d="M61 18l7-5v10z" fill="#f59e0b"/><ellipse cx="56" cy="18" rx="7.5" ry="4.8" fill="#fbbf24"/><path d="M54 13.6c1.6-2 4-2 5 .2" fill="#f59e0b"/><circle cx="52" cy="17" r="1.3" fill="#fff"/><circle cx="51.7" cy="17" r=".6" fill="#111"/></g><circle class="x-paw-drop" cx="51" cy="12" r="1.3" style="fill:var(--isle-ink-2)"/><g class="x-paw-arm"><path d="M54 -8 V10.5 C54 15.2 66 15.2 66 10.5 V-8 Z" fill="#fff" stroke="#a1a1aa" stroke-width=".85" stroke-linejoin="round"/><circle cx="54.2" cy="10.8" r="2.3" fill="#fff" stroke="#a1a1aa" stroke-width=".75"/><circle cx="57.8" cy="13.2" r="2.4" fill="#fff" stroke="#a1a1aa" stroke-width=".75"/><circle cx="62.2" cy="13.2" r="2.4" fill="#fff" stroke="#a1a1aa" stroke-width=".75"/><circle cx="65.8" cy="10.8" r="2.3" fill="#fff" stroke="#a1a1aa" stroke-width=".75"/><ellipse cx="60" cy="8.2" rx="3.2" ry="2.4" fill="#f472b6"/><circle cx="54.5" cy="10.8" r="1.05" fill="#f472b6"/><circle cx="58" cy="13" r="1.1" fill="#f472b6"/><circle cx="62" cy="13" r="1.1" fill="#f472b6"/><circle cx="65.5" cy="10.8" r="1.05" fill="#f472b6"/></g></svg>' },
    snake: { w: 26, dur: 3700, eyes: [[0, 'scan'], [1850, 'wide'], [2700, 'peer']], cls: 'a-snake', html: '<svg class="x-snake-svg" width="83" height="36" viewBox="0 0 83 36"><rect class="x-snake-bean" x="42.5" y="30.5" width="4" height="4" rx=".8"/><rect class="x-snake-ring" x="41.5" y="29.5" width="6" height="6" rx="1.2"/><path class="x-snake-seg x-snake-b3" d="M 41.5 3.5 H 65 A 14.5 14.5 0 0 1 79.5 18 A 14.5 14.5 0 0 1 65 32.5 H 18 A 14.5 14.5 0 0 1 3.5 18 A 14.5 14.5 0 0 1 18 3.5 Z" pathLength="176"/><path class="x-snake-seg x-snake-b2" d="M 41.5 3.5 H 65 A 14.5 14.5 0 0 1 79.5 18 A 14.5 14.5 0 0 1 65 32.5 H 18 A 14.5 14.5 0 0 1 3.5 18 A 14.5 14.5 0 0 1 18 3.5 Z" pathLength="176"/><path class="x-snake-seg x-snake-b1" d="M 41.5 3.5 H 65 A 14.5 14.5 0 0 1 79.5 18 A 14.5 14.5 0 0 1 65 32.5 H 18 A 14.5 14.5 0 0 1 3.5 18 A 14.5 14.5 0 0 1 18 3.5 Z" pathLength="176"/><path class="x-snake-seg x-snake-head" d="M 41.5 3.5 H 65 A 14.5 14.5 0 0 1 79.5 18 A 14.5 14.5 0 0 1 65 32.5 H 18 A 14.5 14.5 0 0 1 3.5 18 A 14.5 14.5 0 0 1 18 3.5 Z" pathLength="176"/></svg>' },
    // By the clock, once a day each: noodles at lunch, a look at the phone in the afternoon, a wish at night.
    noodle: { w: 32, dur: 3800, eyes: [[0, 'look'], [1500, 'squint']], cls: 'a-noodle', html: '<svg class="x-noodle-svg" width="32" height="22" viewBox="0 0 32 22"><path class="x-noodle-steam" d="M13 8.5c-1.2-1.4 1.2-2.2 0-3.6" fill="none" style="stroke:var(--isle-ink-2)" stroke-width="1" stroke-linecap="round"/><path class="x-noodle-steam" d="M21 8.5c-1.2-1.4 1.2-2.2 0-3.6" fill="none" style="stroke:var(--isle-ink-2)" stroke-width="1" stroke-linecap="round"/><path d="M5 10.5l18-5.2M5 12.2l18-3.2" stroke="#d97706" stroke-width="1.2" stroke-linecap="round"/><path class="x-noodle-strand" d="M17 11.5C15 5 8 5 2 10.5S-5 15 -10 13.5" fill="none" stroke="#f59e0b" stroke-width="1.7" stroke-linecap="round"/><circle class="x-noodle-drop" cx="-8" cy="11.5" r="1.1" fill="#f59e0b"/><path d="M11 11.5c2-1.2 4-1.2 6 0s4 1.2 6 0" fill="none" stroke="#fbbf24" stroke-width="1.3" stroke-linecap="round"/><path d="M8 11.5h18a8 8 0 0 1-7.5 7.5h-3A8 8 0 0 1 8 11.5z" fill="#ef4444"/><path d="M8 11.5h18" stroke="#fca5a5" stroke-width="1.2" stroke-linecap="round"/><rect x="13.5" y="19" width="7" height="1.4" rx=".7" fill="#b91c1c"/></svg>' },
    slack: { w: 30, dur: 3800, eyes: [[0, 'look'], [1850, 'peer']], cls: 'a-slack', html: '<svg class="x-slack-svg" width="30" height="22" viewBox="0 0 30 22"><defs><clipPath id="x-slack-clip"><rect x="8.5" y="4.5" width="11" height="13.5" rx="1.5"/></clipPath></defs><g class="x-slack-phone"><rect x="7" y="2.5" width="14" height="17.5" rx="3" fill="#27272a" stroke="#71717a" stroke-width="1"/><rect x="8.5" y="4.5" width="11" height="13.5" rx="1.5" fill="#0f172a"/><g clip-path="url(#x-slack-clip)"><g class="x-slack-feed"><rect x="10" y="6" width="8" height="3.2" rx=".8" class="x-accent-fill"/><rect x="10" y="10.5" width="6" height="1.4" rx=".7" fill="#94a3b8"/><rect x="10" y="13" width="7.5" height="3" rx=".8" fill="#f59e0b"/><rect x="10" y="17.5" width="8" height="3.2" rx=".8" fill="#38bdf8"/><rect x="10" y="22" width="5.5" height="1.4" rx=".7" fill="#94a3b8"/><rect x="10" y="24.5" width="7.5" height="3" rx=".8" fill="#f43f5e"/></g></g><rect x="12" y="3.3" width="4" height=".8" rx=".4" fill="#52525b"/></g></svg><span class="x-slack-note">♪</span>' },
    wish: { w: 36, dur: 3800, eyes: [[0, 'look'], [1650, 'squint']], cls: 'a-wish', html: '<span class="x-wish-sky"></span><svg class="x-wish-svg" width="36" height="22" viewBox="0 0 36 22"><defs><linearGradient id="x-wish-tail" x1="0" y1="1" x2="1" y2="0"><stop offset="0%" stop-color="#f59e0b"/><stop offset="100%" stop-color="#38bdf8" stop-opacity="0"/></linearGradient></defs><circle class="x-wish-s1" cx="7" cy="5.5" r="1.1" fill="#0ea5e9"/><circle class="x-wish-s2" cx="29" cy="15.5" r="1.2" fill="#f59e0b"/><circle class="x-wish-s3" cx="21" cy="4.5" r=".95" fill="#38bdf8"/><g class="x-wish-meteor"><path d="M23 5L35 0" stroke="url(#x-wish-tail)" stroke-width="1.7" stroke-linecap="round"/><circle cx="23" cy="5" r="1.6" fill="#f59e0b"/><circle cx="23" cy="5" r=".85" fill="#fef08a"/></g><path class="x-wish-star" d="M-19 0l1 2.2 2.2 1-2.2 1-1 2.2-1-2.2-2.2-1 2.2-1z" fill="#f59e0b"/></svg>' },
    // The day's count of what was dealt with, as a plant.
    sprout: { w: 26, dur: 3700, eyes: [[0, 'look'], [1400, 'wide'], [2300, 'squint']], cls: 'a-sprout', html: sproutHtml }
  };
  var EYE = ['scan', 'peer', 'dart', 'wide', 'squint'], actTimer = 0, actEnd = 0, actBusy = false, lastAct = '', eyeTimers = [], workShown = '';
  var actCls = '', bodyAnim = null, showing = false;
  function eyes(mode) { EYE.forEach(function (c) { isle.classList.remove(c); }); isle.style.setProperty('--ex', mode === 'look' ? '1.6' : '0'); if (mode && mode !== 'look') { void isle.offsetWidth; isle.classList.add(mode); } }
  // Everything an act put on the bar comes off; the bar itself is not told to change shape here.
  function actClear() {
    clearTimeout(actEnd); eyeTimers.forEach(clearTimeout); eyeTimers = []; eyes('');
    var act = $('act'); act.classList.remove('on', 'hold', 'done'); act.innerHTML = ''; actBusy = false; workShown = '';
    if (actCls) { isle.classList.remove(actCls); actCls = ''; }
    // Cut short (the mouse came, a message arrived), the bar must not be left stretched or tilted.
    if (bodyAnim) { bodyAnim.cancel(); bodyAnim = null; }
  }
  function actOff() { actClear(); if (state === 'idle') go('idle'); }
  function playAct(name) {
    if (notchMode() || rec.view) return false;
    var a = ACTS[name];
    if (!a || !L.canAct({ fun: shell.fun, state: state, urgent: urgent(), sleepy: isle.classList.contains('sleepy'), dnd: dnd(), busy: actBusy })) return false;
    if (!L.actFits(name, data.length > 0, Boolean(shell.notch_docked))) return false;
    var act = $('act'), html = a.html, day = L.dayKey(new Date()), log = L.actLogPlus(stored('zy.acts'), day, name, Date.now());
    actBusy = true; lastAct = name;
    if (typeof html === 'function') { var grown = L.sproutStage(handled()); html = html(grown, log.sprout); log.sprout = grown; }
    // Kept so that a newer one does not come again within the hour, nor a once-a-day one twice (island-logic.js).
    if (L.actKind(name) !== 'old') store('zy.acts', log);
    if (a.w) { act.innerHTML = html; act.style.setProperty('--aw', a.w + 'px'); act.style.setProperty('--dur', a.dur / 1000 + 's'); act.classList.add('on'); go('idle'); }
    if (a.cls) { actCls = a.cls; isle.classList.add(a.cls); }
    // Not for someone who asked the system for less motion: the eyes and the small things still play, the bar stays put.
    if (!shell.notch_docked && a.body && !matchMedia('(prefers-reduced-motion: reduce)').matches) bodyAnim = isle.animate(a.body, { duration: a.dur, easing: 'ease-in-out' });
    if (!shell.notch_docked && a.yawn) isle.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.16, .9)', offset: .45 }, { transform: 'scale(.97, 1.04)', offset: .8 }, { transform: 'none' }], { duration: 1400, easing: 'ease-in-out' });
    eyeTimers = a.eyes.map(function (e) { return setTimeout(function () { eyes(e[1]); }, e[0]); });
    actEnd = setTimeout(actOff, a.dur);
    return true;
  }
  function scheduleAct() {
    clearTimeout(actTimer);
    actTimer = 0;
    if (document.hidden || !shell.fun || dnd() || shell.working || showing || isle.classList.contains('sleepy') || notchMode()) return;
    actTimer = setTimeout(function () {
      actTimer = 0;
      if (document.hidden || !shell.fun || dnd() || shell.working || showing || isle.classList.contains('sleepy') || notchMode()) return;
      var now = new Date(), when = { minutes: now.getHours() * 60 + now.getMinutes(), now: now.getTime(), played: L.actLog(stored('zy.acts'), L.dayKey(now)).at, docked: Boolean(shell.notch_docked) };
      playAct(L.pickAct(data.length > 0, lastAct, Math.random(), when));
      scheduleAct();
    }, L.actDelayMs(Math.random()));
  }
  scheduleAct();
  // An agent really is at work on something just handed over: the spark (a plain dot for the other agents) keeps
  // spinning until the result is in, then the tick.
  function showWork() {
    var agent = shell.working || '';
    if (notchMode()) {
      if (workShown) { workShown = ''; actClear(); }
      return;
    }
    var want = Boolean(agent) && shell.fun && state === 'idle' && !urgent() && !rec.view;
    if (want && !workShown) {
      if (actBusy) actClear();
      isle.classList.remove('sleepy'); actBusy = true; workShown = agent;
      var act = $('act'); act.innerHTML = '<svg width="40" height="22" viewBox="0 0 40 22">' + (agent === 'claude' ? SPARK : ORB) + OK + '</svg>';
      act.style.setProperty('--aw', '40px'); act.classList.add('on', 'hold'); eyes('look'); go('idle');
    } else if (!agent && workShown) {
      // Through: the tick, the eyes narrow for a moment, and then it goes (the result is said in a peek).
      $('act').classList.add('done'); eyes('squint');
      clearTimeout(actEnd); actEnd = setTimeout(actOff, 700);
      workShown = '';
    } else if (!want && workShown) actOff();
  }
  // For the pictures and for trying them out: window.__islandAct('dispatch' | 'learn' | 'trade' | ...). The times and
  // turns of island-logic.js are not asked here; what must hold for any act (idle, awake, undisturbed) still is.
  window.__islandAct = function (name) { isle.classList.remove('sleepy'); if (actBusy) actClear(); return playAct(name); };
  // A copy under test may be told to show them by itself, one after another and round again, to be looked at on a
  // real screen (DAZI_SELFTEST_ACTS: 'all', or names with commas between). The real client's shell never says so.
  function showOff(list) {
    if (showing || !list) return;
    showing = true;
    var names = list === 'all' ? L.ACT_NAMES : list.split(','), i = 0;
    (function next() { window.__islandAct(names[i++ % names.length]); setTimeout(next, 4600); })();
  }

  // ---- Peek: the pill widens to say one thing, then goes back ----
  function fillPeek(avatar, who, msg, dot) { $('pAva').textContent = avatar; $('pWho').textContent = who; $('pMsg').textContent = msg; $('pDot').hidden = !dot; $('pUrgTag').hidden = !(notchMode() && dot); }
  function peek(avatar, who, msg, dot, ms) {
    fillPeek(avatar, who, msg, dot);
    clearTimeout(peekTimer); go('peek'); peekTimer = setTimeout(function () { go('idle'); }, ms);
  }

  // ---- Recording: what the panel is doing with the microphone, shown on the same pill ----
  // Pushed by the shell a few times a second while recording (window.__islandRecording), asked once at the start.
  // A card (nobody has spoken for a while, saved, not sent) takes the place of the idle pill until it is answered or
  // has been up long enough; a message or the open list still comes over it.
  var rec = { phase: 'idle', view: null, last: null, asking: null, shown: '', cardUntil: 0, timer: 0 };
  scheduleSleep();
  function recHeld() { return Boolean(rec.view && rec.view.card) && Date.now() < rec.cardUntil && !notchMode(); }
  // asking: the recording a discard is being asked about ({ id }). The answer goes to that one; another that has started
  // meanwhile takes the question away.
  function recAct(action) {
    if (action === 'keep') { rec.asking = null; return recShow(rec.last); }
    if (action === 'discard' && !rec.asking && rec.last && rec.last.elapsedMs > 60000) { rec.asking = { id: rec.last.id || '' }; return recShow(rec.last); }
    var id = rec.asking ? rec.asking.id : rec.last && rec.last.id || '';
    rec.asking = null; rec.cardUntil = 0;
    invoke('island_recording_action', { action: action, id: id }).catch(function (err) { peek('!', t('rec.title'), String(err || t('rec.error')), false, 2600); });
    // A strong reminder that is open stays open: it is not this button's to put away.
    if (state !== 'idle' && !urgent()) go('idle');
  }
  function recPaint(r) {
    Array.prototype.forEach.call(document.querySelectorAll('.rec-text'), function (el) { if (el.textContent !== rec.view.text) el.textContent = rec.view.text; });
    if ($('nRecText').textContent !== rec.view.text) $('nRecText').textContent = rec.view.text;
    if (rec.view.card) { $('recTitle').textContent = rec.view.card.title; $('recSub').textContent = rec.view.card.sub; $('recCard').classList.toggle('ask', Boolean(rec.view.card.sub)); }
    if (!rec.view.live || document.hidden) return;
    var bars = L.recBars(r.phase === 'recording' ? r.level : 0, Math.random);
    Array.prototype.forEach.call(document.querySelectorAll('.rec-wave'), function (w) {
      if (w.offsetParent === null) return;
      bars.forEach(function (v, i) { w.children[i].style.transform = 'scaleY(' + v.toFixed(2) + ')'; });
    });
  }
  function recShow(r) {
    if (!r || (r.phase !== 'recording' && r.phase !== 'quiet') || (rec.asking && rec.asking.id !== (r.id || ''))) rec.asking = null;
    var view = rec.asking ? L.recAsk(r.elapsedMs) : L.recView(r), wide = rec.view ? rec.view.text.length : 0;
    rec.last = r; rec.phase = view ? r.phase : 'idle'; rec.view = view;
    var showing = rec.asking ? 'asking' : rec.phase, ended = rec.phase === 'saved' || rec.phase === 'failed';
    isle.classList.toggle('rec-on', Boolean(view)); isle.classList.toggle('rec-live', Boolean(view && view.live));
    $('recRow').hidden = !view;
    if (view) recPaint(r);
    if (showing === rec.shown) {
      if (view && view.text.length !== wide && (state === 'idle' || state === 'hover')) go(state);
      return;
    }
    rec.shown = showing;
    clearTimeout(rec.timer);
    if (actBusy) actClear();
    isle.classList.toggle('sleepy', showing === 'quiet'); isle.classList.toggle('happy', showing === 'saved'); isle.classList.toggle('wide', showing === 'failed');
    Array.prototype.forEach.call(document.querySelectorAll('.rec-acts'), function (box) {
      box.textContent = '';
      (view ? view.acts : []).forEach(function (a) {
        var b = document.createElement('button'); b.type = 'button'; b.textContent = a[1]; if (a[2]) b.className = a[2];
        b.addEventListener('click', function (e) { e.stopPropagation(); recAct(a[0]); }); box.appendChild(b);
      });
    });
    // A question stays until it is answered (or somebody speaks); how it ended is said for a while.
    var ms = rec.phase === 'failed' ? 15000 : 8000;
    rec.cardUntil = view && view.card ? (ended ? Date.now() + ms : Infinity) : 0;
    if (ended) rec.timer = setTimeout(function () { isle.classList.remove('happy', 'wide'); if (state === 'rec') go('idle'); }, ms + 100);
    stir();
    if (urgent()) return;
    if (notchMode()) {
      // The list, open, has the buttons; a notch is too small for them.
      if ((showing === 'quiet' || showing === 'asking') && state !== 'menu') openCard();
      else if (ended && state === 'idle') peek(t('avatar'), view.card.title, view.card.sub, false, 4000);
      else go(state);
    } else if (state === 'idle' || state === 'hover' || state === 'rec') {
      go('idle');
      if (showing === 'quiet') { nod(); chime(); }
    }
  }
  window.__islandRecording = recShow;
  // A button that takes the focus while the bar is still changing shape would scroll it out of place inside its own frame.
  isle.addEventListener('scroll', function () { isle.scrollTop = 0; isle.scrollLeft = 0; });
  invoke('island_recording').then(function (r) { if (r && !rec.last) recShow(r); }).catch(quiet);

  // ---- The card ----
  function visible() { return shell.items.filter(function (item) { return !dismissed[item.id]; }); }
  function shownCount() { return Math.max(0, shell.count - shell.items.filter(function (item) { return dismissed[item.id]; }).length); }
  function renderCounts() {
    var n = shownCount();
    var text = n > 99 ? '99+' : String(n);
    $('count').textContent = $('count2').textContent = text;
    $('count').hidden = $('count2').hidden = !n;
  }
  function syncNotchSubnote() {
    var extra = shownCount() - data.length;
    var overflow = notchMode() && data.length > 0 && extra > 0;
    var note = !overflow && notchMode() && data.length ? shell.note : '';
    $('nSubnote').hidden = !(overflow || note);
    $('nViewAll').hidden = !overflow;
    $('nViewAll').textContent = overflow ? t('island.notch.overflow', { count: extra }) : '';
    $('nLastNote').textContent = note || '';
  }
  function renderRows() {
    renderCounts();
    if (!data.length) {
      if (notchMode()) {
        var card = document.createElement('div'); card.className = 'n-empty-card';
        var st = document.createElement('div'); st.className = 'n-empty-status';
        var isDnd = dnd(), hasAssist = typeof shell.assistants === 'number' && shell.assistants > 0;
        var dot = document.createElement('i');
        dot.className = 'n-status-dot' + (isDnd ? ' is-dnd' : ' is-live');
        st.appendChild(dot);
        var msg = document.createElement('span');
        msg.textContent = isDnd ? L.formatDndUntil(shell.dnd_until) : (shell.working ? t('island.notch.working') : t('island.notch.empty'));
        st.appendChild(msg);
        if (hasAssist && !shell.working) {
          var sm = document.createElement('small'); sm.textContent = t('island.notch.online', { count: shell.assistants }); st.appendChild(sm);
        }
        card.appendChild(st);
        var acts = document.createElement('div'); acts.className = 'n-empty-acts';
        var btnOpen = document.createElement('button'); btnOpen.type = 'button'; btnOpen.className = 'n-empty-btn';
        btnOpen.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 9h18"/></svg><span>' + t('open.app') + '</span>';
        btnOpen.addEventListener('click', function (ev) { ev.stopPropagation(); invoke('island_open', {}).catch(quiet); settle(); });
        var btnDnd = document.createElement('button'); btnDnd.type = 'button'; btnDnd.className = 'n-empty-btn' + (isDnd ? ' is-on' : '');
        btnDnd.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg><span>' + (isDnd ? t('island.notch.dndOff') : t('dnd.hour')) + '</span>';
        btnDnd.addEventListener('click', function (ev) { ev.stopPropagation(); setDnd('hour'); });
        acts.appendChild(btnOpen); acts.appendChild(btnDnd);
        card.appendChild(acts);
        $('rows').replaceChildren(card);
        syncNotchSubnote();
        return;
      }
      var e = document.createElement('div'); e.className = 'empty'; e.textContent = t('empty'); $('rows').replaceChildren(e); syncNotchSubnote(); return;
    }
    var now = new Date(), nm = notchMode();
    $('rows').replaceChildren.apply($('rows'), data.map(function (d) {
      var hand = L.canHandOff(d), isBusy = nm && Boolean(busyRows[d.id]);
      var row = document.createElement('div');
      row.className = 'row' + (urgent() && d.id === shell.urgent ? ' hot' : '') + (hand ? ' is-hand' : '') + (isBusy ? ' is-busy' : '');
      if (nm && d.kind === 'group') row.classList.add('is-group');
      row.innerHTML = nm
        ? '<span class="avatar"></span><div class="row-text"><b></b><span></span></div><div class="row-acts"></div>'
        : '<span class="avatar"></span><div class="row-text"><b></b><span></span></div><div class="row-acts"><button type="button">' + t('open') + '</button></div>';
      row.querySelector('.avatar').textContent = Array.from(d.from)[0] || '';
      var b = row.querySelector('b');
      if (nm) {
        var from = document.createElement('span');
        from.className = 'ellipsis'; from.textContent = d.from; b.appendChild(from);
        if (d.confirm) { var ut = document.createElement('i'); ut.className = 'n-urg-tag'; ut.textContent = t('island.notch.confirm'); b.appendChild(ut); }
      } else {
        if (d.confirm) { var dot = document.createElement('i'); dot.className = 'dot'; b.appendChild(dot); }
        b.appendChild(document.createTextNode(d.from));
      }
      var t = document.createElement('time'); t.textContent = L.rowTime(d.at, now); b.appendChild(t);
      row.querySelector('.row-text > span').textContent = d.preview || t('preview.empty');
      var open = function (e) {
        e.stopPropagation();
        if (nm && busyRows[d.id]) return;
        invoke('island_open', { id: d.id }).catch(quiet);
        dealt(d.id);
      };
      row.addEventListener('click', open);
      // 交给 AI only where the shell can hand the message over: a message between two people.
      if (hand) {
        var ai = document.createElement('button'); ai.type = 'button'; ai.className = 'go';
        ai.textContent = isBusy ? t('island.notch.sending') : t('handoff.action');
        ai.disabled = isBusy;
        ai.addEventListener('click', function (e) {
          e.stopPropagation();
          if (nm) {
            if (busyRows[d.id]) return;
            busyRows[d.id] = true;
            row.classList.add('is-busy');
            ai.textContent = t('island.notch.sending');
            ai.disabled = true;
            // Start the command immediately; let a fast local acknowledgement leave
            // the busy label visible long enough to be read before removing the row.
            var feedback = new Promise(function (resolve) { setTimeout(resolve, 180); });
            Promise.all([invoke('island_handoff', { id: d.id }), feedback]).then(function () {
              delete busyRows[d.id];
              dealt(d.id);
            }).catch(function () {
              delete busyRows[d.id];
              renderRows();
            });
            return;
          }
          invoke('island_handoff', { id: d.id }).catch(quiet); dealt(d.id);
        });
        row.querySelector('.row-acts').appendChild(ai);
      }
      return row;
    }));
    syncNotchSubnote();
  }
  // One row was opened or handed over: it leaves the card; the last one leaving gets a small send-off.
  function syncNotchDiffNow() {
    if (!notchMode()) return;
    var snap = currentNotchSnap();
    var diff = L.notchDiff(prevNotchSnap, snap);
    prevNotchSnap = snap;
    if (diff.kind !== 'none') triggerNotchDiff(diff.kind);
  }
  function dealt(id) {
    dismissed[id] = true; handledOneMore();
    data = visible().slice(0, 5);
    // 常驻（口径第 32 条）：点开、转走的是另一行时，高亮着的那条还没处理，接着留着。
    if (!urgent() || shell.urgent === id) calm();
    shownRows = signature();
    renderRows();
    syncNotchDiffNow();
    if (notchMode() && state !== 'open') go(state);
    else if (data.length) go('open'); else finish();
  }
  function signature() {
    if (notchMode()) return JSON.stringify([data, urgent() ? shell.urgent : null, shownCount(), shell.note,
      data.length ? null : [dnd() && L.formatDndUntil(shell.dnd_until), shell.working, shell.assistants]]);
    return JSON.stringify([data, urgent() ? shell.urgent : null]);
  }
  function calm() {
    var was = urgent();
    isle.classList.remove('urgent'); stage.classList.remove('urgent'); clearInterval(nudgeTimer);
    // 带上卡片上那条的编号：这期间换上卡片的新一条不会被当成它处理掉。
    if (was) invoke('island_ack', { id: shell.urgent || null }).catch(quiet);
  }
  function menuHasUrgent() { return notchMode() && state === 'menu' && urgent(); }
  function settle() {
    if (menuHasUrgent()) { openCard(); return; }
    if (notchMode()) { clearTimeout(hoverTimer); hoverTimer = 0; }
    calm(); clearTimeout(peekTimer); clearTimeout(clickTimer); go('idle');
  }
  function finish() {
    calm(); fillPeek('✓', notchMode() ? '✓ ' + t('clear') : t('clear'), t('handled', { count: handled() }), false);
    clearTimeout(peekTimer); go('peek'); if (!notchMode()) confetti();
    if (!notchMode() && shell.fun) { isle.classList.add('happy'); setTimeout(function () { isle.classList.remove('happy'); }, 2000); }
    peekTimer = setTimeout(function () { go('idle'); }, 2200);
  }
  function openCard() {
    clearTimeout(peekTimer);
    var sig = signature();
    if (!notchMode() || shownRows !== sig) {
      renderRows();
      shownRows = sig;
    }
    go('open');
    if (!notchMode()) foldWhenEmpty(6000);
  }
  // An opened card with nothing left in it goes back to the pill by itself: soon after its last message was dealt
  // with somewhere else, a little later when it was opened with nothing in it. Not while the mouse is on it, the
  // menu is open or a strong reminder holds it.
  var emptyTimer = null;
  function foldWhenEmpty(after) {
    clearTimeout(emptyTimer);
    if (data.length) return;
    emptyTimer = setTimeout(function () {
      if (notchMode() || state !== 'open' || data.length || urgent()) return;
      if (isle.matches(':hover')) { foldWhenEmpty(2500); return; }
      settle();
    }, after);
  }

  // ---- A new message, by level ----
  function arrive(level, item) {
    awake();
    if (!notchMode()) {
      isle.style.setProperty('--ex', '1.6'); setTimeout(function () { if (!actBusy) isle.style.setProperty('--ex', '0'); }, 900);
    }
    // 卡片正为一条强提醒或常驻的展开着：普通的一条只进列表，不打断它（不收起，也不换成只露几秒）。
    if (level === 'peek' && (urgent() || (notchMode() && state === 'menu'))) return;
    if (level === 'quiet') { if (state === 'idle') { go('idle'); bump(); } return; }
    fillPeek(Array.from(item.from)[0] || '', item.from, item.preview || t('preview.empty'), item.confirm);
    clearTimeout(peekTimer); clearTimeout(clickTimer);
    if (level === 'peek') {
      if (state === 'open') { go('open'); return; }
      var peekMs = notchMode() ? notchTiming('zy.notchPeekMs', 3200) : 4000;
      go('peek'); nod(); peekTimer = setTimeout(function () { go('idle'); }, peekMs);
      return;
    }
    // Urgent: it drops in, sounds, opens into the card with the row highlighted, and stays until dealt with.
    isle.classList.remove('sleepy'); isle.classList.add('urgent'); stage.classList.add('urgent');
    renderRows(); shownRows = signature();
    if (!menuHasUrgent()) {
      go('peek'); drop();
      peekTimer = setTimeout(function () { go('open'); }, 900);
    }
    // 只因常驻才展开的（普通档的被 @、派给我；或处理掉新的一条后、旧的一条重新展开）：不响强提醒的铃。
    if (!item.hold) chime();
    clearInterval(nudgeTimer);
    nudgeTimer = setInterval(nod, 6000);
  }

  // ---- The menu ----
  var menuSettings = '';
  function notchMenuSettings() {
    return JSON.stringify([dnd() && L.formatDndUntil(shell.dnd_until), shell.sound, shell.update, shell.notch_available]);
  }
  function openMenu() {
    clearTimeout(peekTimer); clearTimeout(hoverTimer); hoverTimer = 0; clearTimeout(clickTimer);
    $('menuHead').textContent = L.greeting(new Date().getHours()) + ' · ' + t('handled', { count: handled() });
    var isDnd = dnd();
    if (notchMode()) {
      menuSettings = notchMenuSettings();
      var dndUntilStr = L.formatDndUntil(shell.dnd_until);
      $('dnd1Label').textContent = isDnd ? t('island.notch.dndOff') : t('dnd.hour');
      $('dndFlag').textContent = isDnd ? (dndUntilStr) : '';
      $('dndFlag').parentNode.classList.toggle('on', isDnd);
      $('menuDnd2').hidden = isDnd;
      $('soundFlag').textContent = shell.sound ? t('on') : t('off');
      $('soundFlag').parentNode.classList.toggle('on', shell.sound);
      if ($('meetingFlag')) { $('meetingFlag').textContent = shell.meeting_mode ? t('on') : t('off'); $('meetingFlag').parentNode.classList.toggle('on', Boolean(shell.meeting_mode)); }
      $('menuSetText').textContent = t('island.notch.moreSettings');
    } else {
      $('dnd1Label').textContent = t('dnd.hour');
      $('dndFlag').textContent = isDnd ? t('enabled') : '';
      $('dndFlag').parentNode.classList.toggle('on', isDnd);
      $('menuDnd2').hidden = false;
      $('soundFlag').textContent = shell.sound ? t('on') : t('off');
      $('soundFlag').parentNode.classList.toggle('on', shell.sound);
      if ($('meetingFlag')) { $('meetingFlag').textContent = shell.meeting_mode ? t('on') : t('off'); $('meetingFlag').parentNode.classList.toggle('on', Boolean(shell.meeting_mode)); }
      $('menuSetText').textContent = t('notifications');
    }
    // A newer version is waiting: one more line, which leads to 更新并重启 in the settings.
    $('menuNotch').hidden = !shell.notch_available;
    $('menuNotchText').textContent = L.notchMenuText(Boolean(shell.notch_docked), shell.notch_style, dragAway);
    $('menuUpdate').hidden = !shell.update; $('menuUpdateText').textContent = L.updateMenuText(shell.update);
    go('menu');
  }
  function setDnd(choice) {
    // Either line switches it off again while it is on.
    var want = dnd() ? 'off' : choice;
    invoke('island_set_dnd', { choice: want, offsetMinutes: new Date().getTimezoneOffset() }).then(function (until) {
      shell.dnd_until = until;
      isle.classList.toggle('dnd', dnd());
    isle.classList.toggle('has-poke', Number(shell.strong_poke_count || 0) > 0);
    if ($('pokeBanner')) {
      var hasPoke = Number(shell.strong_poke_count || 0) > 0;
      $('pokeBanner').hidden = !hasPoke;
      if (hasPoke && $('pokeBannerText')) {
        $('pokeBannerText').textContent = shell.strong_poke_label || (t('poke.count', { n: shell.strong_poke_count }));
      }
    }
      if (notchMode()) {
        syncNotchDiffNow();
        go(state);
      } else if (state === 'idle') {
        go('idle');
      }
    }).catch(quiet);
    if (menuHasUrgent()) openCard();
    else { calm(); go('idle'); }
  }
  $('menu').addEventListener('click', function (e) {
    e.stopPropagation(); var item = e.target.closest('.menu-item'); if (!item) return; var m = item.dataset.m;
    if (m === 'dnd1') return setDnd('hour');
    if (m === 'dnd2') return setDnd('morning');
    if (m === 'sound') { shell.sound = !shell.sound; invoke('island_set_sound', { on: shell.sound }).catch(quiet); openMenu(); if (shell.sound) chime(); return; }
    if (m === 'meeting') { shell.meeting_mode = !shell.meeting_mode; invoke('island_set_meeting_mode', { on: shell.meeting_mode }).then(refresh).catch(quiet); openMenu(); return; }
    if (menuHasUrgent()) openCard(); else go('idle');
    if (m === 'open') invoke('island_open', {}).catch(quiet);
    if (m === 'notch') {
      invoke('island_set_notch_docked', { on: !shell.notch_docked }).then(refresh).catch(function (err) {
        peek(t('avatar'), t('island.dock.switchFailed'), String(err || t('island.dock.retry')), false, 2800);
      });
    }
    if (m === 'set') invoke('island_open_settings', {}).catch(quiet);
    // The new version that is ready: to 关于 in the settings, where 重启更新 is.
    if (m === 'update') invoke('island_open_settings', { at: 'about' }).catch(quiet);
    if (m === 'quit') invoke('island_quit').catch(quiet);
  });

  // ---- Mouse: click, double click, pull, drag, hover ----
  var press = null, swallowClick = false;
  function startBarDrag() {
    invoke('island_begin_drag').catch(function (err) {
      peek('!', t('brand'), String(err || t('island.dock.dragFailed')), false, 2600);
    });
  }
  isle.addEventListener('mousedown', function (e) {
    swallowClick = false;
    if (notchMode() || e.button !== 0 || e.target.closest('button, .row, .menu-item, a')) return;
    press = { x: e.screenX, y: e.screenY };
  });
  $('nTop').addEventListener('mousedown', function (e) {
    if (!notchMode() || e.button !== 0) return;
    clearTimeout(hoverTimer); hoverTimer = 0;
    swallowClick = false;
  });
  window.addEventListener('mousemove', function (e) {
    if (!press || notchMode()) return;
    var dx = e.screenX - press.x, dy = e.screenY - press.y;
    if (Math.abs(dx) + Math.abs(dy) < 6) return;
    // 吸附在顶部灵动岛时，按住收起态往任意方向拽直接启动拖离手势；自由态保留原有的上下拉展/收手势。
    if (shell.notch_docked && state !== 'open' && state !== 'menu') {
      press = null; swallowClick = true;
      startBarDrag();
      return;
    }
    // Pulled towards where the card grows: it opens. Pushed back: it closes. Any other way: the bar is dragged.
    var towards = up ? -dy : dy, straight = Math.abs(dy) > Math.abs(dx) * 1.5;
    if (straight && Math.abs(dy) < 12) return;
    press = null; swallowClick = true;
    if (straight && towards > 0 && state !== 'open' && state !== 'menu') { clearTimeout(clickTimer); openCard(); return; }
    if (straight && towards < 0 && (state === 'open' || state === 'menu')) { settle(); return; }
    startBarDrag();
  });
  window.addEventListener('mouseup', function () { press = null; });
  isle.addEventListener('click', function (e) {
    clearTimeout(hoverTimer); hoverTimer = 0; awake();
    if (swallowClick) { swallowClick = false; return; }
    if (e.target.closest('.rec-acts')) return;
    clearTimeout(clickTimer);
    if (notchMode()) {
      if (state === 'peek') { openCard(); return; }
      return;
    }
    // A double click opens the main window, whatever the bar was showing.
    if (e.detail >= 2 && !e.target.closest('button, .row, .menu-item, a')) { invoke('island_open', {}).catch(quiet); settle(); return; }
    var act = L.clickAction({ state: state, detail: e.detail, fun: shell.fun });
    if (act === 'close') { settle(); return; }
    if (act === 'tease') { tease(); return; }
    if (act === 'open') { openCard(); return; }
    clickTimer = setTimeout(openCard, L.CLICK_DELAY_MS);
  });
  $('nLeft').addEventListener('click', function (e) {
    if (!notchMode()) return;
    e.stopPropagation();
    clearTimeout(hoverTimer); hoverTimer = 0; clearTimeout(clickTimer); awake();
    if (swallowClick) { swallowClick = false; return; }
    invoke('island_open', {}).catch(quiet);
    if (state !== 'idle') settle();
  });
  $('nMenuBack').addEventListener('click', function (e) {
    if (!notchMode()) return;
    e.stopPropagation();
    openCard();
  });
  function handleNotchCardClick(e) {
    if (!notchMode()) return;
    e.stopPropagation();
    if (swallowClick) { swallowClick = false; return; }
    clearTimeout(hoverTimer); hoverTimer = 0;
    if (e.currentTarget === $('nCut') && (state === 'open' || (urgent() && state === 'peek'))) settle();
    else if (e.currentTarget === $('nRight') && state === 'open') openMenu();
    else if (state !== 'open') openCard();
  }
  $('nCut').addEventListener('click', handleNotchCardClick);
  $('nRight').addEventListener('click', handleNotchCardClick);

  var wheelSum = 0, wheelTimer = 0, wheelUnlockTimer = 0, wheelLocked = false, notchInside = false;
  // Keep the list's wheel stream, including momentum at its boundary, until it goes quiet.
  var rowsOwnWheel = false;
  window.addEventListener('wheel', function (e) {
    if (!notchMode()) return;
    var rows = $('rows');
    if (rowsOwnWheel || (state === 'open' && rows.contains(e.target) && rows.scrollHeight > rows.clientHeight)) {
      rowsOwnWheel = true; wheelSum = 0;
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(function () { rowsOwnWheel = false; }, 320);
      return;
    }
    if (state === 'idle' && e.target && e.target.closest && e.target.closest('#nLeft')) return;
    if (Math.abs(e.deltaY) < Math.abs(e.deltaX) * 1.5) return;
    if (wheelLocked) {
      clearTimeout(wheelUnlockTimer);
      wheelUnlockTimer = setTimeout(function () { wheelLocked = false; wheelSum = 0; }, 280);
      return;
    }
    var fingerDown = shell.natural_scroll ? -e.deltaY : e.deltaY;
    clearTimeout(wheelTimer);
    if ((state !== 'open' && fingerDown < 0 && wheelSum > 0) || (state === 'open' && fingerDown > 0 && wheelSum < 0)) {
      wheelSum = 0;
    }
    wheelSum += fingerDown;
    wheelTimer = setTimeout(function () { wheelSum = 0; }, 320);
    if ((state === 'idle' || state === 'hover' || state === 'peek') && wheelSum >= 28) {
      wheelSum = 0;
      wheelLocked = true;
      clearTimeout(clickTimer);
      clearTimeout(wheelUnlockTimer);
      wheelUnlockTimer = setTimeout(function () { wheelLocked = false; wheelSum = 0; }, 280);
      openCard();
      return;
    }
    if ((state === 'open' || (urgent() && state === 'peek')) && wheelSum <= -28) {
      wheelSum = 0;
      wheelLocked = true;
      clearTimeout(wheelUnlockTimer);
      wheelUnlockTimer = setTimeout(function () { wheelLocked = false; wheelSum = 0; }, 280);
      settle();
    }
  }, { passive: true });
  function pointer(over) {
    if (notchMode()) {
      if (over) {
        clearTimeout(hoverOutTimer);
        var entered = !notchInside;
        notchInside = true;
        if (entered && (state === 'idle' || state === 'peek')) {
          hoverTimer = setTimeout(function () {
            hoverTimer = 0;
            if (notchMode() && notchInside && (state === 'idle' || state === 'peek')) openCard();
          }, 70);
        }
        stir();
      } else {
        notchInside = false;
        clearTimeout(hoverTimer); hoverTimer = 0;
        clearTimeout(hoverOutTimer);
        if (state === 'menu' || (state === 'open' && !urgent())) {
          hoverOutTimer = setTimeout(function () {
            if (notchMode() && !notchInside && (state === 'menu' || (state === 'open' && !urgent()))) settle();
          }, 150);
        }
      }
      return;
    }
    clearTimeout(hoverTimer); hoverTimer = 0;
    if (over) {
      clearTimeout(hoverOutTimer);
      awake();
      if (state === 'idle') hoverTimer = setTimeout(function () { hoverTimer = 0; if (state === 'idle') go('hover'); }, 220);
    } else {
      clearTimeout(hoverOutTimer);
      if (state === 'hover') go('idle');
    }
  }
  isle.addEventListener('mouseenter', function () { if (!notchMode()) pointer(true); });
  isle.addEventListener('mouseleave', function () { if (!notchMode()) pointer(false); });
  // The shell says so too: once the mouse has left the bar the window lets it through, and the page may not hear it leave.
  window.__islandPointer = pointer;
  $('nTop').addEventListener('contextmenu', function (e) { if (!notchMode()) return; e.preventDefault(); e.stopPropagation(); openMenu(); });
  isle.addEventListener('contextmenu', function (e) { e.preventDefault(); openMenu(); });
  document.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  $('more').addEventListener('click', function (e) { e.stopPropagation(); openMenu(); });
  $('fold').addEventListener('click', function (e) { e.stopPropagation(); settle(); });
  $('nViewAll').addEventListener('click', function (e) { e.stopPropagation(); invoke('island_open', {}).catch(quiet); settle(); });
  $('openMain').addEventListener('click', function (e) { e.stopPropagation(); invoke('island_open', {}).catch(quiet); settle(); });
  if ($('pokeBanner')) {
    $('pokeBanner').addEventListener('click', function (e) {
      e.stopPropagation();
      invoke('island_open_pokes', {}).catch(quiet);
      settle();
    });
  }
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') settle(); });
  // A click anywhere else takes the focus away: the card or the menu goes back, unless a strong reminder holds it open.
  window.addEventListener('blur', function () { if ((!notchMode() || !notchInside) && (state === 'open' || state === 'menu') && (!urgent() || menuHasUrgent())) settle(); });

  // ---- By the clock: lunch and going home (scheduled directly to the next due slot) ----
  var resumedAt = Date.now();
  function checkClockDue() {
    var now = Date.now(), d = new Date(now), said = stored('zy.clock') || {};
    var due = L.clockDue({ enabled: shell.clock, dnd: dnd(), urgent: urgent(), sinceResumeMs: now - resumedAt, minutes: d.getHours() * 60 + d.getMinutes(), day: L.dayKey(d), said: said });
    if (due) {
      said[due] = L.dayKey(d); store('zy.clock', said);
      if (state === 'idle' || state === 'hover') {
        var words = L.clockWords(due, data.length);
        awake(); peek(words.avatar, words.who, words.msg, false, 3600); nod();
      }
    }
    scheduleClock();
  }
  function scheduleClock() {
    clearTimeout(clockTimer);
    clockTimer = 0;
    if (!shell.clock || document.hidden) return;
    var now = Date.now(), d = new Date(now), said = stored('zy.clock') || {};
    var wait = L.nextClockDelayMs(d, said);
    if (wait === 0) {
      var resumeLeft = L.RESUME_QUIET_MS - (now - resumedAt);
      wait = resumeLeft > 0 ? resumeLeft + 250 : 1000;
    }
    clockTimer = setTimeout(checkClockDue, Math.min(wait, 2147483000));
  }
  function scheduleDndExpire() {
    clearTimeout(dndExpireTimer);
    dndExpireTimer = 0;
    if (!shell.dnd_until) return;
    var wait = shell.dnd_until * 1000 - Date.now();
    if (wait <= 0) return;
    dndExpireTimer = setTimeout(function () {
      dndExpireTimer = 0;
      refresh();
    }, Math.min(wait + 200, 2147483000));
  }
  window.__islandSystemPower = function (sleeping) {
    if (sleeping) {
      systemSlept = true;
      clearTimeout(clockTimer); clockTimer = 0;
    } else {
      resumedAt = Date.now();
      scheduleClock();
      refresh();
    }
  };
  scheduleClock();

  // ---- What the shell knows: asked once a second, and at once when the shell says something changed ----
  function syncNotchLogo() {
    var src = L.notchLogoPath(shell.icon, shell.accent, notchMode());
    if (src !== seenNotchLogo) {
      seenNotchLogo = src;
      $('nlogo').src = src;
    }
  }
  function currentNotchSnap() {
    return { count: shownCount(), dnd: dnd(), duty: shell.duty === true, rec: Boolean(rec.view && rec.view.live) };
  }
  function applyTheme() {
    isDark = shell.theme === 'dark' || (shell.theme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
    const glass = shell.glass
    const level = /^\d{1,3}$/.test(glass) ? Math.min(100, Number(glass)) : ({ soft: 0, clear: 100 }[glass] ?? 50)
    document.documentElement.dataset.glass = String(level)
    document.documentElement.style.setProperty('--glass-alpha', String(1 - level * .0022))
    document.documentElement.dataset.accent = ['blue', 'teal', 'violet', 'olive', 'graphite'].indexOf(shell.accent) >= 0 ? shell.accent : 'blue';
    const mark = 'brand/marks/pill-' + document.documentElement.dataset.accent + '-' + document.documentElement.dataset.theme + '.png';
    document.querySelectorAll('img.mark').forEach(img => { if (img.getAttribute('src') !== mark) img.src = mark; });
    syncNotchLogo();
  }
  function setUp(next) { up = next; stage.classList.toggle('up', up); }
  Array.prototype.forEach.call(document.querySelectorAll('.mark-img'), function (img) {
    img.addEventListener('load', function () { if (img.parentNode) img.parentNode.classList.add('has-img'); });
    img.addEventListener('error', function () { if (img.parentNode) img.parentNode.classList.remove('has-img'); });
  });
  function apply(next) {
    var prevDocked = isVisualDocked(), prevWasNotch = notchMode();
    var prevWidth = shell.notch_width || 0, prevStyle = shell.notch_style || '', prevSafe = shell.notch_safe_top || 0, prevMenu = shell.notch_menu_bar || 0, prevHalf = shell.notch_max_half_w || 0;
    shell = next;
    dragAway = Boolean(shell.notch_drag_away);
    applyTheme();
    var markSrc = L.markPath(shell.icon, shell.accent).replace('-dark.png', '-' + document.documentElement.dataset.theme + '.png');
    if (markSrc !== seenMark) {
      seenMark = markSrc;
      Array.prototype.forEach.call(document.querySelectorAll('.mark-img'), function (img) { img.src = markSrc; });
    }
    syncNotchLogo();
    isle.classList.toggle('dnd', dnd());
    isle.classList.toggle('has-poke', Number(shell.strong_poke_count || 0) > 0);
    if ($('pokeBanner')) {
      var hasPoke = Number(shell.strong_poke_count || 0) > 0;
      $('pokeBanner').hidden = !hasPoke;
      if (hasPoke && $('pokeBannerText')) {
        $('pokeBannerText').textContent = shell.strong_poke_label || (t('poke.count', { n: shell.strong_poke_count }));
      }
    }
    isle.classList.toggle('plain', !shell.fun);
    if (!shell.fun) isle.classList.remove('sleepy', 'happy');
    for (var id in dismissed) if (!shell.items.some(function (item) { return item.id === id; })) delete dismissed[id];
    for (var bid in busyRows) if (!shell.items.some(function (item) { return item.id === bid; })) delete busyRows[bid];
    data = visible().slice(0, 5);
    renderCounts();
    $('last').textContent = shell.note || '';
    syncNotchVisual();
    var slept = systemSlept;
    systemSlept = false;
    scheduleDndExpire();
    scheduleSleep();
    scheduleAct();
    scheduleClock();
    if (!started) {
      // What was there when the bar started is not announced again; a strong reminder still open is shown as such.
      started = true; seenAlert = shell.alert ? shell.alert.seq : 0; seenNote = shell.note || '';
      setUp(shell.up);
      renderRows(); shownRows = signature();
      syncNotchVisual();
      var m = measure('idle'); var r0 = idleRadius(m);
      if (notchMode()) {
        var t0 = m.top;
        nTo = { l: t0.l, r: t0.r, bh: 0, rad: t0.nr, nh: t0.nh };
        nCur = Object.assign({}, nTo);
        nVel = { l: 0, r: 0, bh: 0, rad: 0, nh: 0 };
        nTopMeta.targetTop = t0;
        nTopMeta.idleLeft = t0.idleLeft;
        nTopMeta.openLeft = t0.openLeft;
        nTopMeta.contentW = t0.contentW;
        nReady = true;
        prevNotchSnap = currentNotchSnap();
        finishNotchAnim();
        reportNotchHit('settle');
      } else {
        cur = { w: m.w, h: m.h, r: r0, x: m.x || 0, nw: 217, nh: 32, nr: 10, nx: -16 };
        to = { w: cur.w, h: cur.h, r: cur.r, x: cur.x, nw: 217, nh: 32, nr: 10, nx: -16 };
        write(); reportHit();
      }
      if (shell.urgent) { isle.classList.add('urgent'); stage.classList.add('urgent'); openCard(); nudgeTimer = setInterval(nod, 6000); }
      setTimeout(function () { showOff(shell.acts); }, 600);
      return;
    }
    if (notchMode() && actBusy && !workShown) actClear();
    if (isVisualDocked() && !prevDocked && actBusy && !workShown && !L.actFits(lastAct, data.length > 0, true)) {
      actClear();
    }
    var notchGeometryChanged = isVisualDocked() !== prevDocked || (shell.notch_width || 0) !== prevWidth || (shell.notch_style || '') !== prevStyle || (shell.notch_safe_top || 0) !== prevSafe || (shell.notch_menu_bar || 0) !== prevMenu || (shell.notch_max_half_w || 0) !== prevHalf;
    if (notchMode()) {
      var curSnap = currentNotchSnap();
      var diff = L.notchDiff(prevNotchSnap, curSnap);
      if (notchGeometryChanged || !prevNotchSnap || diff.kind !== 'none' || prevNotchSnap.count !== curSnap.count ||
          (state === 'peek' && !curSnap.count && !curSnap.dnd)) {
        var topM = measureNotchTop();
        var topSizeChanged = Math.abs(topM.l - nTo.l) > .2 || Math.abs(topM.r - nTo.r) > .2 || Math.abs(topM.nh - nTo.nh) > .2 || (state === 'idle' && Math.abs(topM.nr - nTo.rad) > .2);
        var hitChanged = state === 'open' && topM.idleHitRight !== nTo.idleHitRight;
        if (notchGeometryChanged || topSizeChanged || hitChanged) go(state);
      }
      if (prevWasNotch && !slept && diff.kind !== 'none') triggerNotchDiff(diff.kind);
      prevNotchSnap = curSnap;
    } else if (notchGeometryChanged) {
      go(state);
    }
    // The shell has the bar growing the other way (it can know only after the page first asked).
    if (shell.up !== up && wantUp === null) { wantUp = shell.up; place(); }
    // Dealt with somewhere else (read in the panel, say): the ring goes.
    if (urgent() && !shell.urgent) {
      isle.classList.remove('urgent'); stage.classList.remove('urgent'); clearInterval(nudgeTimer);
      if (notchMode()) {
        clearTimeout(peekTimer);
        if (state === 'peek') go(notchInside ? 'open' : 'idle');
        if (!notchInside) pointer(false);
      }
    }
    var fresh = shell.alert && shell.alert.seq !== seenAlert ? shell.alert : null;
    if (fresh) seenAlert = fresh.seq;
    if (fresh && fresh.level === 'urgent') { arrive('urgent', fresh); return; }
    if (state === 'menu' && (prevWasNotch !== notchMode() || (notchMode() && menuSettings !== notchMenuSettings()))) openMenu();
    if (signature() !== shownRows) { renderRows(); shownRows = signature(); if (state === 'open' || state === 'idle') go(state); if (!notchMode() && state === 'open') foldWhenEmpty(1800); }
    else if (notchMode() && state === 'open') { syncNotchSubnote(); }
    if (fresh) arrive(fresh.level, fresh);
    // A new version has been downloaded and is ready: said once, like an ordinary message.
    var version = shell.update || '';
    if (version !== saidUpdate) {
      var say = L.canSayUpdate({ version: version, said: saidUpdate, silent: shell.update_silent, dnd: dnd(), urgent: urgent(), state: state });
      saidUpdate = version;
      if (say) { var u = L.updateWords(version); awake(); peek(u.avatar, u.who, u.msg, false, L.UPDATE_PEEK_MS); nod(); return; }
    }
    // A hand-over or a wake has a result: said in a peek.
    var note = shell.note || '';
    if (note !== seenNote) {
      seenNote = note;
      if (note && (state === 'idle' || state === 'hover' || state === 'peek') && !urgent()) {
        var w = L.resultWords(note), wait = workShown ? 750 : 0;
        showWork();
        setTimeout(function () { if ((state === 'idle' || state === 'hover' || state === 'peek') && !urgent()) { awake(); peek(w.avatar, w.who, w.msg, false, notchMode() ? notchTiming('zy.notchPeekMs', 3200) : 3000); } }, wait);
      }
    }
  }
  var asking = false, refreshPending = false;
  function refresh() {
    if (asking) { refreshPending = true; return; }
    asking = true;
    refreshPending = false;
    invoke('get_island_state').then(apply).then(showWork).catch(quiet).then(function () {
      asking = false;
      if (refreshPending) { refreshPending = false; refresh(); }
    });
  }
  window.__islandRefresh = refresh;
  refresh();
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

  // The bar was dragged into the other half of the screen: it now grows the other way. The window has to jump for
  // that; the bar is hidden for that moment, and only while it is the idle pill.
  function place() {
    if (wantUp === null || (state !== 'idle' && state !== 'hover')) return;
    var next = wantUp; wantUp = null;
    isle.classList.add('away');
    requestAnimationFrame(function () {
      setUp(next);
      invoke('island_placed').catch(quiet).then(function () { reportHit(); requestAnimationFrame(function () { requestAnimationFrame(function () { isle.classList.remove('away'); }); }); });
    });
  }
  window.__islandPlace = function (next) { wantUp = Boolean(next); place(); };
  window.__islandSetDragAway = function (away) {
    var next = Boolean(away);
    if (dragAway === next) return;
    var leavingNotch = notchMode() && next;
    dragAway = next;
    syncNotchVisual();
    if (leavingNotch || state === 'idle') go('idle');
  };
  window.__islandPrepareFlyTop = function (fromUp) {
    wantUp = null;
    if (fromUp) {
      isle.classList.add('away');
      requestAnimationFrame(function () {
        setUp(false);
        dragAway = true;
        state = 'idle';
        isle.dataset.state = 'idle';
        syncNotchVisual();
        var m = measure('idle');
        cur = { w: m.w, h: m.h, r: m.h / 2, x: m.x || 0, nw: cur.nw || 241, nh: cur.nh || 32, nr: cur.nr || 9, nx: cur.nx || 0 };
        to = { w: m.w, h: m.h, r: m.h / 2, x: m.x || 0, nw: cur.nw, nh: cur.nh, nr: cur.nr, nx: cur.nx };
        write();
        reportHit();
        invoke('island_commit_fly_top').then(function () {
          requestAnimationFrame(function () { isle.classList.remove('away'); });
        }).catch(function (err) {
          dragAway = false;
          setUp(true);
          var m2 = measure('idle');
          var t2 = m2.top || { nw: cur.nw || 241, nh: cur.nh || 32, nr: cur.nr || 9, nx: cur.nx || 0 };
          cur = { w: m2.w, h: m2.h, r: idleRadius(m2), x: m2.x || 0, nw: t2.nw, nh: t2.nh, nr: t2.nr, nx: t2.nx };
          to = { w: cur.w, h: cur.h, r: cur.r, x: cur.x, nw: cur.nw, nh: cur.nh, nr: cur.nr, nx: cur.nx };
          write();
          reportHit();
          isle.classList.remove('away');
          refresh();
          peek('!', t('island.dock.topFailed'), String(err || t('island.dock.retry')), false, 2800);
        });
      });
      return;
    }
    setUp(false);
    dragAway = true;
    state = 'idle';
    isle.dataset.state = 'idle';
    syncNotchVisual();
    var m = measure('idle');
    cur = { w: m.w, h: m.h, r: m.h / 2, x: m.x || 0, nw: cur.nw || 241, nh: cur.nh || 32, nr: cur.nr || 9, nx: cur.nx || 0 };
    to = { w: m.w, h: m.h, r: m.h / 2, x: m.x || 0, nw: cur.nw, nh: cur.nh, nr: cur.nr, nx: cur.nx };
    write();
    reportHit();
  };
  window.__islandSaveError = function (msg) {
    peek('!', t('island.notch.unsaved'), String(msg || t('island.notch.unsavedDetail')), false, 3200);
  };
  window.__islandLandTop = function () {
    dragAway = false;
    wantUp = null;
    setUp(false);
    if (state !== 'idle') state = 'idle';
    isle.dataset.state = 'idle';
    go('idle');
    if (!notchMode() && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      isle.classList.remove('dock-kiss');
      void isle.offsetWidth;
      isle.classList.add('dock-kiss');
    }
    refresh();
  };
  window.__islandSnapTop = window.__islandLandTop;
})();
