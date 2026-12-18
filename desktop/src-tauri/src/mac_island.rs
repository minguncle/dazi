use std::sync::{atomic::{AtomicBool, AtomicU64, Ordering}, Mutex};
use std::{cell::RefCell, ptr::NonNull, rc::Rc};
use objc2::{msg_send, rc::Retained, runtime::{AnyObject, NSObjectProtocol, ProtocolObject}, MainThreadMarker};
use objc2_app_kit::{NSEvent, NSEventMask, NSEventType, NSWindow};
use objc2_foundation::{ns_string, NSActivityOptions, NSProcessInfo, NSUserDefaults, NSEdgeInsets, NSPoint, NSRect};
use tauri::{AppHandle, Manager, Webview};
use super::panel;
use objc2_foundation::NSString;

static TOP_SLOTS: Mutex<Vec<(Option<String>, Option<String>, super::island::TopCutout)>> = Mutex::new(Vec::new());
/// 悬浮条窗口在 macOS 全局逻辑坐标系（左上角原点，单位 pt）下的最新原点缓存。
static ISLAND_WIN_PT: Mutex<Option<(f64, f64)>> = Mutex::new(None);
/// 120Hz 弹簧飞行帧主线程派发防积压标志。
static FLY_DISPATCHED: AtomicBool = AtomicBool::new(false);
/// 记录悬浮条窗口进入融岛态前的原始 collectionBehavior，脱钩时精确还原，普通无挖孔 Mac 不改动原行为。
static ISLAND_ORIG_BEHAVIOR: Mutex<Option<usize>> = Mutex::new(None);

// Owned on the polling thread. Ending the activity and releasing its retained token
// are paired both on hide and on thread exit.
struct IslandActivity {
    token: Retained<ProtocolObject<dyn NSObjectProtocol>>,
    notch: bool,
}

impl Drop for IslandActivity {
    fn drop(&mut self) {
        objc2::rc::autoreleasepool(|_| unsafe { NSProcessInfo::processInfo().endActivity(&self.token) });
    }
}

thread_local! {
    static ISLAND_ACTIVITY: RefCell<Option<IslandActivity>> = const { RefCell::new(None) };
    static NOTCH_INPUT: RefCell<Option<Rc<NotchInput>>> = const { RefCell::new(None) };
}

pub fn set_island_app_nap_disabled(visible: bool, notch: bool) {
    ISLAND_ACTIVITY.with_borrow_mut(|slot| {
        if !visible {
            *slot = None;
        } else if slot.as_ref().is_none_or(|activity| activity.notch != notch) {
            let mut options = NSActivityOptions::UserInitiatedAllowingIdleSystemSleep;
            if !notch { options |= NSActivityOptions::LatencyCritical; }
            let token = objc2::rc::autoreleasepool(|_| NSProcessInfo::processInfo()
                .beginActivityWithOptions_reason(options, ns_string!("Dazi floating island")));
            *slot = Some(IslandActivity { token, notch });
        }
    });
}

// NSEvent delivers both monitors on the main thread. The global monitor observes
// movement in other apps while our transparent window is passing clicks through.
struct NotchInput {
    native: Retained<NSWindow>,
    web: tauri::WebviewWindow,
    monitors: Vec<Retained<AnyObject>>,
}

impl Drop for NotchInput {
    fn drop(&mut self) {
        for token in &self.monitors { unsafe { NSEvent::removeMonitor(token) } }
    }
}

impl NotchInput {
    fn install(web: tauri::WebviewWindow) -> Option<Self> {
        let native = unsafe { Retained::retain(web.ns_window().ok()?.cast::<NSWindow>()) }?;
        let movement = NSEventMask::MouseMoved | NSEventMask::LeftMouseDragged;
        let global = NSEvent::addGlobalMonitorForEventsMatchingMask_handler(movement,
            &block2::RcBlock::new(|_: NonNull<NSEvent>| notch_event(None)));
        let local = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(
            movement | NSEventMask::LeftMouseDown,
            &block2::RcBlock::new(|event: NonNull<NSEvent>| {
                notch_event(Some(event.as_ref()));
                event.as_ptr()
            }),
        ) };
        Some(Self { native, web, monitors: global.into_iter().chain(local).collect() })
    }

    fn update(&self, event: Option<&NSEvent>, initial: bool) {
        let point = self.native.mouseLocationOutsideOfEventStream();
        let cursor = (point.x, super::island::WINDOW_H - point.y);
        let visible = self.native.isVisible();
        let (over, changed) = {
            let Ok(mut rt) = super::ISLAND.lock() else { return };
            if !rt.strict_hit || !rt.docked || rt.drag_away || rt.user_drag_at.is_some() || rt.flight.is_some() { return; }
            let over = visible && super::island::on_notch_hit(cursor, (0, 0), rt.hit, rt.notch_drop, 1.);
            let changed = rt.over != over;
            rt.over = over;
            (over, changed)
        };
        if changed || initial {
            self.native.setIgnoresMouseEvents(!over);
            if over {
                self.native.setAcceptsMouseMovedEvents(true);
                self.native.resetCursorRects();
            }
            let _ = self.web.eval(format!("window.__islandPointer&&window.__islandPointer({over})"));
        }
        // Make the window key on the actual local press before AppKit dispatches it
        // to the WebView. Hover never takes focus, and the original event is delivered once.
        if over && event.is_some_and(|e| e.r#type() == NSEventType::LeftMouseDown
            && e.windowNumber() == self.native.windowNumber()) && !self.native.isKeyWindow() {
            self.native.makeKeyWindow();
        }
    }
}

fn notch_event(event: Option<&NSEvent>) {
    if let Some(input) = NOTCH_INPUT.with_borrow(Clone::clone) { input.update(event, false); }
}

// If either monitor is unavailable, retain a 25ms sampling fallback.
pub static NOTCH_MONITORED: AtomicBool = AtomicBool::new(false);

pub fn refresh_notch_input(app: &AppHandle, visible: bool) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let enabled = visible && super::ISLAND.lock().is_ok_and(|rt| rt.strict_hit && rt.docked && !rt.drag_away);
        if !visible { notch_event(None); }
        let initial = NOTCH_INPUT.with_borrow_mut(|slot| {
            let installing = enabled && slot.is_none();
            if !enabled { *slot = None; }
            else if slot.is_none() {
                *slot = handle.get_webview_window("island").filter(|web| web.is_visible().unwrap_or(false))
                    .and_then(NotchInput::install).map(Rc::new);
            }
            NOTCH_MONITORED.store(slot.as_ref().is_some_and(|s| s.monitors.len() == 2), Ordering::Relaxed);
            installing
        });
        if let Some(input) = NOTCH_INPUT.with_borrow(Clone::clone) { input.update(None, initial); }
    });
}

/// 切换悬浮条窗口鼠标穿透并在接管鼠标时立刻刷新指针区域，消除首次滑入点击无响应和指针延迟变手形问题。
pub fn set_island_ignore_mouse(app: &AppHandle, ignore: bool) {
    let on_main = app.clone();
    let _ = app.run_on_main_thread(move || {
        if super::ISLAND.lock().is_ok_and(|rt| rt.strict_hit && rt.docked && !rt.drag_away) { return; }
        let Some(window) = on_main.get_webview_window("island") else { return };
        let Ok(raw) = window.ns_window() else { return };
        let ns_window: *mut AnyObject = raw.cast();
        if ns_window.is_null() {
            return;
        }
        unsafe {
            let _: () = msg_send![ns_window, setIgnoresMouseEvents: ignore];
            if !ignore {
                let _: () = msg_send![ns_window, setAcceptsMouseMovedEvents: true];
                let _: () = msg_send![ns_window, resetCursorRects];
            }
        }
    });
}

static NATURAL_SCROLL_INIT: AtomicBool = AtomicBool::new(false);
static NATURAL_SCROLL: AtomicBool = AtomicBool::new(true);

fn read_natural_scroll_uncached() -> bool {
    let defaults = NSUserDefaults::standardUserDefaults();
    let key = ns_string!("com.apple.swipescrolldirection");
    if defaults.objectForKey(key).is_none() {
        return true;
    }
    defaults.boolForKey(key)
}

pub fn refresh_natural_scroll() -> bool {
    let val = read_natural_scroll_uncached();
    NATURAL_SCROLL.store(val, Ordering::Relaxed);
    NATURAL_SCROLL_INIT.store(true, Ordering::Release);
    val
}

/// 读取 macOS 系统“自然滚动”开关（启动后缓存，系统偏好变更或唤醒时刷新，避免反复读 NSUserDefaults）。
pub fn natural_scroll_enabled() -> bool {
    if !NATURAL_SCROLL_INIT.load(Ordering::Acquire) {
        return refresh_natural_scroll();
    }
    NATURAL_SCROLL.load(Ordering::Relaxed)
}

/// The main window went into or out of full screen (there are no traffic lights then, so the top bar gives their
pub fn clear_notch_input() {
    NOTCH_INPUT.with_borrow_mut(|slot| *slot = None);
    NOTCH_MONITORED.store(false, Ordering::Relaxed);
}

/// macOS 顶部灵动岛/刘海融岛态的窗口层级：高于 Menubar (24)、NSStatusWindowLevel (25) 与 macOS 27 MenuBarAgent (26)。
pub const ISLAND_NOTCH_WINDOW_LEVEL: isize = 27;
/// 普通自由悬浮态的置顶层级：与 tao `set_always_on_top(true)` 对齐。
pub const ISLAND_FLOAT_WINDOW_LEVEL: isize = 5;

/// 纯几何解析：从 AppKit `NSScreen` 的 frame / visibleFrame / safeAreaInsets / auxiliaryTopLeftArea / RightArea
/// 计算 `(center_offset_pt, cutout_w_pt, safe_top_pt, menu_bar_pt)`。
#[allow(clippy::too_many_arguments)]
pub fn parse_screen_cutout(
    frame_x: f64,
    frame_y: f64,
    frame_w: f64,
    frame_h: f64,
    visible_y: f64,
    visible_h: f64,
    safe_top: f64,
    aux_l_x: f64,
    aux_l_w: f64,
    aux_r_x: f64,
    aux_r_w: f64,
) -> Option<(f64, f64, f64, f64)> {
    let all = [frame_x, frame_y, frame_w, frame_h, visible_y, visible_h, safe_top, aux_l_x, aux_l_w, aux_r_x, aux_r_w];
    if !all.iter().all(|v| v.is_finite()) {
        return None;
    }
    if frame_w <= 0.0 || frame_h <= 0.0 || safe_top < 20.0 || aux_l_w <= 0.0 || aux_r_w <= 0.0 {
        return None;
    }
    let left_pt = (aux_l_x - frame_x) + aux_l_w;
    let right_pt = aux_r_x - frame_x;
    let cutout_w_pt = right_pt - left_pt;
    if cutout_w_pt <= 10.0 || cutout_w_pt >= frame_w * 0.6 {
        return None;
    }
    let center_offset_pt = (left_pt + right_pt) * 0.5;
    let visible_top_offset = (visible_y - frame_y) + visible_h;
    let menu_bar_pt = (frame_h - visible_top_offset).max(safe_top);
    Some((center_offset_pt, cutout_w_pt, safe_top, menu_bar_pt))
}

/// 读取最近一次主线程缓存的顶部停靠槽：优先按指定显示器物理起点匹配，其次按物理显示器唯一键，再次按显示器名，最后回退主屏幕。
pub fn cached_top_cutout_for(preferred_monitor: Option<&str>, screen_pos: Option<(i32, i32)>) -> Option<super::island::TopCutout> {
    let slots = TOP_SLOTS.lock().ok()?;
    if let Some((sx, sy)) = screen_pos {
        if let Some((_, _, c)) = slots.iter().find(|(_, _, c)| c.screen.x == sx && c.screen.y == sy) {
            return Some(*c);
        }
    }
    if let Some(pref) = preferred_monitor.filter(|s| !s.is_empty()) {
        if let Some((_, _, c)) = slots.iter().find(|(_, dk, _)| dk.as_deref() == Some(pref)) {
            return Some(*c);
        }
        if let Some((_, _, c)) = slots.iter().find(|(n, _, _)| n.as_deref() == Some(pref)) {
            return Some(*c);
        }
    }
    slots.first().map(|(_, _, c)| *c)
}

/// 按物理显示器起点查询能区分同型号多屏的唯一键（如 `display:<CGDirectDisplayID>`）。
pub fn screen_key_for_pos(screen_pos: (i32, i32)) -> Option<String> {
    let slots = TOP_SLOTS.lock().ok()?;
    slots
        .iter()
        .find(|(_, _, c)| c.screen.x == screen_pos.0 && c.screen.y == screen_pos.1)
        .and_then(|(_, dk, _)| dk.clone())
}

/// 精确按物理显示器唯一键（或显示器名）查找仍在线的顶部停靠槽，不做主屏兜底。
pub fn slot_for_key(key: &str) -> Option<super::island::TopCutout> {
    if key.is_empty() {
        return None;
    }
    let slots = TOP_SLOTS.lock().ok()?;
    if let Some((_, _, c)) = slots.iter().find(|(_, dk, _)| dk.as_deref() == Some(key)) {
        return Some(*c);
    }
    slots
        .iter()
        .find(|(mn, _, _)| mn.as_deref() == Some(key))
        .map(|(_, _, c)| *c)
}

/// 校验起飞时锁定的目标槽是否仍在线，在线则返回该屏最新的槽位几何。
pub fn resolve_live_slot(slot: &super::island::TopCutout) -> Option<super::island::TopCutout> {
    let slots = TOP_SLOTS.lock().ok()?;
    slots
        .iter()
        .find(|(_, _, c)| {
            (c.screen.x == slot.screen.x && c.screen.y == slot.screen.y)
                || ((c.screen_origin_pt.0 - slot.screen_origin_pt.0).abs() < 2.0
                    && (c.screen_origin_pt.1 - slot.screen_origin_pt.1).abs() < 2.0)
        })
        .map(|(_, _, c)| *c)
}

/// 读取最近一次主线程同步的悬浮条窗口全局逻辑原点（pt）。
pub fn cached_island_window_origin_pt() -> Option<(f64, f64)> {
    ISLAND_WIN_PT.lock().ok().and_then(|g| *g)
}

/// 在主线程读取悬浮条窗口真实全局逻辑原点（pt，与 NSScreen.frame 同源，不受混合 DPI 换算偏差影响）。
fn read_island_origin_pt_on_main(app: &AppHandle) -> Option<(f64, f64)> {
    let window = app.get_webview_window("island")?;
    let ns_window: *mut AnyObject = window.ns_window().ok()?.cast();
    if ns_window.is_null() {
        return None;
    }
    unsafe {
        let screens: *mut AnyObject = msg_send![objc2::class!(NSScreen), screens];
        if screens.is_null() {
            return None;
        }
        let count: usize = msg_send![screens, count];
        if count == 0 {
            return None;
        }
        let first: *mut AnyObject = msg_send![screens, objectAtIndex: 0usize];
        let primary_frame: NSRect = msg_send![first, frame];
        let wf: NSRect = msg_send![ns_window, frame];
        Some((wf.origin.x, primary_frame.size.height - (wf.origin.y + wf.size.height)))
    }
}

/// 刷新悬浮条窗口真实全局逻辑原点缓存（主线程同步写，后台线程异步派发）。
pub fn refresh_island_window_origin_pt(app: &AppHandle) {
    if MainThreadMarker::new().is_some() {
        if let Some(pt) = read_island_origin_pt_on_main(app) {
            if let Ok(mut g) = ISLAND_WIN_PT.lock() {
                *g = Some(pt);
            }
        }
        return;
    }
    let on_main = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(pt) = read_island_origin_pt_on_main(&on_main) {
            if let Ok(mut g) = ISLAND_WIN_PT.lock() {
                *g = Some(pt);
            }
        }
    });
}

/// 以原生 AppKit `[nsWindow setFrameOrigin:]` 将悬浮条移至全局逻辑原点 `(x_pt, y_pt)`。
/// `force == false` 时若上一帧主线程派发尚未完成则跳帧防队列积压，保证 120Hz 弹簧流畅不拖尾。
/// `flight_guard` 传入 `(原子代数计数器, 期望代数)`，若飞行已被新拖拽或解锁取消则在主线程直接跳过旧帧。
pub fn set_island_window_origin_pt(
    app: &AppHandle,
    x_pt: f64,
    y_pt: f64,
    force: bool,
    flight_guard: Option<(&'static AtomicU64, u64)>,
) {
    if !x_pt.is_finite() || !y_pt.is_finite() {
        return;
    }
    if !force && FLY_DISPATCHED.swap(true, Ordering::SeqCst) {
        return;
    }
    let on_main = app.clone();
    let res = app.run_on_main_thread(move || {
        let stale = flight_guard.is_some_and(|(gen, expected)| gen.load(Ordering::SeqCst) != expected);
        if !stale {
            if let Some(window) = on_main.get_webview_window("island") {
                if let Ok(raw) = window.ns_window() {
                    let ns_window: *mut AnyObject = raw.cast();
                    if !ns_window.is_null() {
                        unsafe {
                            let screens: *mut AnyObject = msg_send![objc2::class!(NSScreen), screens];
                            if !screens.is_null() {
                                let count: usize = msg_send![screens, count];
                                if count > 0 {
                                    let first: *mut AnyObject = msg_send![screens, objectAtIndex: 0usize];
                                    let primary_frame: NSRect = msg_send![first, frame];
                                    let wf: NSRect = msg_send![ns_window, frame];
                                    let cocoa_origin = NSPoint::new(x_pt, primary_frame.size.height - y_pt - wf.size.height);
                                    let _: () = msg_send![ns_window, setFrameOrigin: cocoa_origin];
                                    if let Ok(mut g) = ISLAND_WIN_PT.lock() {
                                        *g = Some((x_pt, y_pt));
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        FLY_DISPATCHED.store(false, Ordering::SeqCst);
    });
    if res.is_err() {
        FLY_DISPATCHED.store(false, Ordering::SeqCst);
    }
}

/// 当前物理鼠标左键是否处于按下状态（供拖拽结算防止中途停顿半秒误判松手）。
pub fn mouse_left_down() -> bool {
    unsafe {
        let mask: usize = msg_send![objc2::class!(NSEvent), pressedMouseButtons];
        (mask & 1) != 0
    }
}

fn compute_top_slots_on_main(app: &AppHandle, _mtm: MainThreadMarker) -> Vec<(Option<String>, Option<String>, super::island::TopCutout)> {
    let monitors = app.available_monitors().unwrap_or_default();
    if monitors.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    unsafe {
        let screens: *mut AnyObject = msg_send![objc2::class!(NSScreen), screens];
        if screens.is_null() {
            return out;
        }
        let count: usize = msg_send![screens, count];
        if count == 0 {
            return out;
        }
        let first: *mut AnyObject = msg_send![screens, objectAtIndex: 0usize];
        let first_frame: NSRect = msg_send![first, frame];
        let primary_h = first_frame.size.height;

        for idx in 0..count {
            let screen: *mut AnyObject = msg_send![screens, objectAtIndex: idx];
            if screen.is_null() {
                continue;
            }
            let frame: NSRect = msg_send![screen, frame];
            let visible: NSRect = msg_send![screen, visibleFrame];
            if frame.size.width <= 0.0 || frame.size.height <= 0.0 {
                continue;
            }
            let cg_x_pt = frame.origin.x;
            let cg_y_pt = primary_h - (frame.origin.y + frame.size.height);
            let matched = monitors
                .iter()
                .filter(|m| {
                    let s = m.scale_factor();
                    if s <= 0.0 {
                        return false;
                    }
                    let mw = m.size().width as f64 / s;
                    let mh = m.size().height as f64 / s;
                    (mw - frame.size.width).abs() < 2.5 && (mh - frame.size.height).abs() < 2.5
                })
                .min_by(|a, b| {
                    let dist = |m: &tauri::Monitor| {
                        let s = m.scale_factor();
                        let dx = (m.position().x as f64 / s) - cg_x_pt;
                        let dy = (m.position().y as f64 / s) - cg_y_pt;
                        dx * dx + dy * dy
                    };
                    dist(a).total_cmp(&dist(b))
                });
            let Some(m) = matched else {
                continue;
            };

            let has_safe: bool = msg_send![screen, respondsToSelector: objc2::sel!(safeAreaInsets)];
            let has_aux_l: bool = msg_send![screen, respondsToSelector: objc2::sel!(auxiliaryTopLeftArea)];
            let has_aux_r: bool = msg_send![screen, respondsToSelector: objc2::sel!(auxiliaryTopRightArea)];
            let cutout_parsed = if has_safe && has_aux_l && has_aux_r {
                let safe: NSEdgeInsets = msg_send![screen, safeAreaInsets];
                let aux_l: NSRect = msg_send![screen, auxiliaryTopLeftArea];
                let aux_r: NSRect = msg_send![screen, auxiliaryTopRightArea];
                parse_screen_cutout(
                    frame.origin.x,
                    frame.origin.y,
                    frame.size.width,
                    frame.size.height,
                    visible.origin.y,
                    visible.size.height,
                    safe.top,
                    aux_l.origin.x,
                    aux_l.size.width,
                    aux_r.origin.x,
                    aux_r.size.width,
                )
                .map(|(center_offset_pt, width_pt, safe_top_pt, menu_bar_pt)| {
                    let max_half = (aux_l.size.width.min(aux_r.size.width) + width_pt * 0.5 - 16.0).max(width_pt * 0.5);
                    (center_offset_pt, width_pt, safe_top_pt, menu_bar_pt, max_half)
                })
            } else {
                None
            };

            let (kind, center_offset_pt, width_pt, safe_top_pt, menu_bar_pt, max_half_w_pt) =
                if let Some((co, w, st, mb, mh)) = cutout_parsed {
                    (super::island::classify_slot_kind(w, st), co, w, st, mb, mh)
                } else {
                    let visible_top = (visible.origin.y - frame.origin.y) + visible.size.height;
                    let raw_mb = frame.size.height - visible_top;
                    let mb = if raw_mb.is_finite() && raw_mb >= 20.0 { raw_mb } else { 28.0 };
                    let mh = (frame.size.width * 0.5 - 120.0).max(80.0);
                    (super::island::TopSlotKind::Menubar, frame.size.width * 0.5, 0.0, 0.0, mb, mh)
                };

            let desc: *mut AnyObject = msg_send![screen, deviceDescription];
            let display_key: Option<String> = if !desc.is_null() {
                let key = ns_string!("NSScreenNumber");
                let num: *mut AnyObject = msg_send![desc, objectForKey: key];
                if !num.is_null() {
                    let id: u32 = msg_send![num, unsignedIntValue];
                    if id != 0 { Some(format!("display:{id}")) } else { None }
                } else {
                    None
                }
            } else {
                None
            };

            let scale = m.scale_factor();
            let pos = m.position();
            let size = m.size();
            out.push((
                m.name().cloned(),
                display_key,
                super::island::TopCutout {
                    kind,
                    screen: super::island::Rect {
                        x: pos.x,
                        y: pos.y,
                        w: size.width as i32,
                        h: size.height as i32,
                    },
                    screen_origin_pt: (cg_x_pt, cg_y_pt),
                    center_x: pos.x + (center_offset_pt * scale).round() as i32,
                    center_x_pt: cg_x_pt + center_offset_pt,
                    width_pt,
                    safe_top_pt,
                    menu_bar_pt,
                    max_half_w_pt,
                },
            ));
        }
    }
    out
}

/// 刷新全系 Mac 顶部停靠槽缓存：在主线程时同步写入，在后台线程时异步派发主线程避免阻塞死锁。
pub fn refresh_top_cutout_sync_if_main(app: &AppHandle) {
    if let Some(mtm) = MainThreadMarker::new() {
        let next = compute_top_slots_on_main(app, mtm);
        if let Ok(mut guard) = TOP_SLOTS.lock() {
            *guard = next;
        }
        if let Some(pt) = read_island_origin_pt_on_main(app) {
            if let Ok(mut g) = ISLAND_WIN_PT.lock() {
                *g = Some(pt);
            }
        }
        return;
    }
    let on_main = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(mtm) = MainThreadMarker::new() else { return };
        let next = compute_top_slots_on_main(&on_main, mtm);
        if let Ok(mut guard) = TOP_SLOTS.lock() {
            *guard = next;
        }
        if let Some(pt) = read_island_origin_pt_on_main(&on_main) {
            if let Ok(mut g) = ISLAND_WIN_PT.lock() {
                *g = Some(pt);
            }
        }
    });
}

/// 同步悬浮条窗口的 macOS 原生层级与空间行为：
/// 融岛态提升至 27（高于系统菜单栏 24 与 MenuBarAgent 26），自由悬浮态保持普通置顶层 5。
pub fn sync_island_window_level(app: &AppHandle, docked_in_notch: bool) {
    sync_island_window_level_guarded(app, docked_in_notch, None);
}

/// 带飞行代数守卫的层级同步：若主线程执行时该次飞行已被新拖拽或解锁取消，则跳过层级修改。
pub fn sync_island_window_level_guarded(
    app: &AppHandle,
    docked_in_notch: bool,
    flight_guard: Option<(&'static AtomicU64, u64)>,
) {
    let on_main = app.clone();
    let _ = app.run_on_main_thread(move || {
        if flight_guard.is_some_and(|(gen, expected)| gen.load(Ordering::SeqCst) != expected) {
            return;
        }
        let Some(window) = on_main.get_webview_window("island") else { return };
        let Ok(ns_window) = window.ns_window() else { return };
        let ns_window: *mut AnyObject = ns_window.cast();
        if ns_window.is_null() {
            return;
        }
        let level: isize = if docked_in_notch {
            ISLAND_NOTCH_WINDOW_LEVEL
        } else {
            ISLAND_FLOAT_WINDOW_LEVEL
        };
        // CanJoinAllSpaces (1<<0) | Stationary (1<<4) | IgnoresCycle (1<<6) | FullScreenAuxiliary (1<<8)
        const CAN_JOIN_ALL_SPACES: usize = 1 << 0;
        const STATIONARY: usize = 1 << 4;
        const IGNORES_CYCLE: usize = 1 << 6;
        const FULL_SCREEN_AUXILIARY: usize = 1 << 8;
        unsafe {
            let _: () = msg_send![ns_window, setLevel: level];
            let _: () = msg_send![ns_window, setAcceptsMouseMovedEvents: true];
            if docked_in_notch {
                let current: usize = msg_send![ns_window, collectionBehavior];
                if let Ok(mut orig) = ISLAND_ORIG_BEHAVIOR.lock() {
                    if orig.is_none() {
                        *orig = Some(current);
                    }
                }
                let next = current | CAN_JOIN_ALL_SPACES | STATIONARY | IGNORES_CYCLE | FULL_SCREEN_AUXILIARY;
                let _: () = msg_send![ns_window, setCollectionBehavior: next];
            } else if let Ok(orig) = ISLAND_ORIG_BEHAVIOR.lock() {
                if let Some(saved) = *orig {
                    let _: () = msg_send![ns_window, setCollectionBehavior: saved];
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parse_screen_cutout_handles_dynamic_island_legacy_notch_and_plain_screen() {
        // 本机 Mac17,13 实测参数：1512x993，safe_top=40，auxL=(0, 726.5)，auxR=(785.5, 726.5)，visible=(72, 876)。
        let island = parse_screen_cutout(0.0, 0.0, 1512.0, 993.0, 72.0, 876.0, 40.0, 0.0, 726.5, 785.5, 726.5);
        assert_eq!(island, Some((756.0, 59.0, 40.0, 45.0)));

        // 老款刘海屏 MacBook Pro 14：1512x982，safe_top=37，auxL=(0, 660)，auxR=(852, 660)，visible=(70, 874)。
        let legacy = parse_screen_cutout(0.0, 0.0, 1512.0, 982.0, 70.0, 874.0, 37.0, 0.0, 660.0, 852.0, 660.0);
        assert_eq!(legacy, Some((756.0, 192.0, 37.0, 38.0)));

        // 无挖孔外接显示器：safe_top=0，返回 None。
        assert_eq!(parse_screen_cutout(1512.0, 0.0, 2560.0, 1440.0, 0.0, 1415.0, 0.0, 0.0, 0.0, 0.0, 0.0), None);
        // 异常 NaN 或过宽挖孔均拒绝。
        assert_eq!(parse_screen_cutout(0.0, 0.0, 1512.0, 993.0, 72.0, 876.0, f64::NAN, 0.0, 726.5, 785.5, 726.5), None);
        assert_eq!(parse_screen_cutout(0.0, 0.0, 1512.0, 993.0, 72.0, 876.0, 40.0, 0.0, 100.0, 1412.0, 100.0), None);
    }
}

pub fn show_poke_non_activating(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(window) = handle.get_webview_window("poke") else { return };
        let already_visible = window.is_visible().unwrap_or(false);
        if !already_visible {
            let _ = window.center();
        }
        let Ok(ns_window) = window.ns_window() else {
            let _ = window.show();
            return;
        };
        let ns_window: *mut AnyObject = ns_window.cast();
        if ns_window.is_null() {
            let _ = window.show();
            return;
        }
        const CAN_JOIN_ALL_SPACES: usize = 1 << 0;
        const FULL_SCREEN_AUXILIARY: usize = 1 << 8;
        let level: isize = ISLAND_FLOAT_WINDOW_LEVEL + 2;
        unsafe {
            let _: () = msg_send![ns_window, setLevel: level];
            let current: usize = msg_send![ns_window, collectionBehavior];
            let next = current | CAN_JOIN_ALL_SPACES | FULL_SCREEN_AUXILIARY;
            let _: () = msg_send![ns_window, setCollectionBehavior: next];
            let _: () = msg_send![ns_window, setHidesOnDeactivate: false];
            let _: () = msg_send![ns_window, orderFrontRegardless];
        }
    });
}

/// 在主线程彻底隐藏 macOS 强力拍一拍浮窗（`orderOut` + Tauri `hide` 双保险）。
pub fn hide_poke_window(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(window) = handle.get_webview_window("poke") else { return };
        if let Ok(ns_window) = window.ns_window() {
            let ns_window: *mut AnyObject = ns_window.cast();
            if !ns_window.is_null() {
                unsafe {
                    let nil: *const AnyObject = std::ptr::null();
                    let _: () = msg_send![ns_window, orderOut: nil];
                }
            }
        }
        let _ = window.hide();
    });
}

/// 仅当用户在强力拍一拍卡片内主动点击输入框时，才显式聚焦该浮窗以接受键盘输入。
pub fn focus_poke_window(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(window) = handle.get_webview_window("poke") else { return };
        let _ = window.set_focus();
    });
}
pub fn install_recording_permissions(panel: &Webview) {
    use objc2::runtime::{AnyClass, ClassBuilder, Sel};
    use objc2_web_kit::{WKFrameInfo, WKMediaCaptureType, WKPermissionDecision, WKSecurityOrigin, WKWebView};
    type Decision = block2::Block<dyn Fn(WKPermissionDecision)>;
    type Request = unsafe extern "C" fn(*const AnyObject, Sel, *const WKWebView, *const WKSecurityOrigin,
        *const WKFrameInfo, WKMediaCaptureType, *const Decision);

    unsafe extern "C" fn decide(_: *const AnyObject, _: Sel, view: *const WKWebView, origin: *const WKSecurityOrigin,
        frame: *const WKFrameInfo, kind: WKMediaCaptureType, reply: *const Decision) {
        let origin = &*origin;
        let allowed = kind == WKMediaCaptureType::Microphone
            && matches!(origin.port(), 0 | 443) && origin.protocol().to_string() == "https"
            && (*view).URL().and_then(|url| url.absoluteString()).is_some_and(|page| {
                let request = format!("https://{}", origin.host());
                super::recording::microphone_allowed(super::panel_url(), &request, &page.to_string(), (*frame).isMainFrame())
            });
        (*reply).call((if allowed { WKPermissionDecision::Grant } else { WKPermissionDecision::Prompt },));
    }

    // Keep Wry's window and dialog callbacks. Only this view's delegate gets the
    // override, with identical object layout and no additional instance data.
    let _ = panel.with_webview(|platform| unsafe {
        let view: *mut AnyObject = platform.inner().cast();
        let delegate: *mut AnyObject = msg_send![view, UIDelegate];
        let Some(delegate) = delegate.as_ref() else { return };
        let name = c"DaziPanelUIDelegate";
        let class = if let Some(class) = AnyClass::get(name) { class } else {
            let Some(mut builder) = ClassBuilder::new(name, delegate.class()) else { return };
            builder.add_method(objc2::sel!(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:), decide as Request);
            builder.register()
        };
        AnyObject::set_class(delegate, class);
        // WebKit caches which optional delegate methods are implemented.
        let _: () = msg_send![view, setUIDelegate: std::ptr::null_mut::<AnyObject>()];
        let _: () = msg_send![view, setUIDelegate: delegate];
    });
}
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGMainDisplayID() -> u32;
    fn CGDisplayIsAsleep(display: u32) -> i32;
}

fn main_display_is_asleep() -> bool {
    unsafe {
        let id = CGMainDisplayID();
        id != 0 && CGDisplayIsAsleep(id) != 0
    }
}

thread_local! {
    static POWER_OBSERVERS: RefCell<Vec<Retained<AnyObject>>> = const { RefCell::new(Vec::new()) };
}

fn dispatch_system_power(app: &AppHandle, sleeping: bool, reason: &'static str) {
    if let Some(view) = app.get_webview("panel") {
        let _ = view.eval(panel::system_power_script(sleeping, reason));
    }
    if let Some(bar) = app.get_webview_window("island") {
        let _ = bar.eval(format!("window.__islandSystemPower&&window.__islandSystemPower({sleeping})"));
    }
    if !sleeping {
        refresh_natural_scroll();
        super::on_system_wake(app);
    }
}

/// 订阅 macOS 系统休眠、亮屏唤醒、屏幕拓扑变更、工作区切换和滚动偏好变更通知：
/// 休眠时立刻暂停面板的值守长轮询，睡眠期 DarkWake（主屏未亮）保持静默，真亮屏唤醒后立刻恢复；
/// 同时以系统事件取代灵动岛每秒屏幕枚举和自然滚动轮询。
pub fn install_power_observers(app: AppHandle) {
    let on_main = app.clone();
    let _ = app.run_on_main_thread(move || {
        let already = POWER_OBSERVERS.with(|slot| !slot.borrow().is_empty());
        if already {
            return;
        }
        let guard = std::sync::Arc::new(Mutex::new(panel::SystemPowerGuard::default()));
        unsafe {
            let workspace = objc2_app_kit::NSWorkspace::sharedWorkspace();
            let center: *mut AnyObject = msg_send![&*workspace, notificationCenter];
            if center.is_null() {
                return;
            }
            let nil_obj: *mut AnyObject = std::ptr::null_mut();
            let nil_queue: *mut AnyObject = std::ptr::null_mut();

            let mut tokens: Vec<Retained<AnyObject>> = Vec::with_capacity(6);
            let specs: [(&NSString, u8); 3] = [
                (ns_string!("NSWorkspaceWillSleepNotification"), 0),
                (ns_string!("NSWorkspaceDidWakeNotification"), 1),
                (ns_string!("NSWorkspaceScreensDidWakeNotification"), 2),
            ];
            for (name, kind) in specs {
                let app_cb = on_main.clone();
                let guard_cb = std::sync::Arc::clone(&guard);
                let block = block2::RcBlock::new(move |_note: NonNull<AnyObject>| {
                    let change = {
                        let Ok(mut st) = guard_cb.lock() else { return };
                        match kind {
                            0 => st.on_will_sleep(),
                            1 => st.on_did_wake(main_display_is_asleep()),
                            _ => st.on_screens_did_wake(),
                        }
                    };
                    if let Some((sleeping, reason)) = change {
                        dispatch_system_power(&app_cb, sleeping, reason);
                    }
                });
                let token: *mut AnyObject = msg_send![
                    center,
                    addObserverForName: name,
                    object: nil_obj,
                    queue: nil_queue,
                    usingBlock: &*block
                ];
                if let Some(retained) = Retained::retain(token) {
                    tokens.push(retained);
                }
            }

            // 切工作区 / 全屏空间：触发灵动岛拓扑与位置复核，无需每秒轮询。
            {
                let block = block2::RcBlock::new(move |_note: NonNull<AnyObject>| {
                    super::wake_island_worker(true);
                });
                let token: *mut AnyObject = msg_send![
                    center,
                    addObserverForName: ns_string!("NSWorkspaceActiveSpaceDidChangeNotification"),
                    object: nil_obj,
                    queue: nil_queue,
                    usingBlock: &*block
                ];
                if let Some(retained) = Retained::retain(token) {
                    tokens.push(retained);
                }
            }

            // 外接显示器插拔、分辨率/缩放变更、合盖开盖：触发灵动岛拓扑复核。
            let def_cls = objc2::class!(NSNotificationCenter);
            let def_center: *mut AnyObject = msg_send![def_cls, defaultCenter];
            if !def_center.is_null() {
                let block = block2::RcBlock::new(move |_note: NonNull<AnyObject>| {
                    super::wake_island_worker(true);
                });
                let token: *mut AnyObject = msg_send![
                    def_center,
                    addObserverForName: ns_string!("NSApplicationDidChangeScreenParametersNotification"),
                    object: nil_obj,
                    queue: nil_queue,
                    usingBlock: &*block
                ];
                if let Some(retained) = Retained::retain(token) {
                    tokens.push(retained);
                }
            }

            // 系统“自然滚动”方向切换：刷新缓存并通知灵动岛。
            let dist_cls = objc2::class!(NSDistributedNotificationCenter);
            let dist_center: *mut AnyObject = msg_send![dist_cls, defaultCenter];
            if !dist_center.is_null() {
                let app_cb = on_main.clone();
                let block = block2::RcBlock::new(move |_note: NonNull<AnyObject>| {
                    refresh_natural_scroll();
                    super::notify_island(&app_cb);
                });
                let token: *mut AnyObject = msg_send![
                    dist_center,
                    addObserverForName: ns_string!("AppleSwipeScrollDirection"),
                    object: nil_obj,
                    queue: nil_queue,
                    usingBlock: &*block
                ];
                if let Some(retained) = Retained::retain(token) {
                    tokens.push(retained);
                }
            }

            POWER_OBSERVERS.with(|slot| *slot.borrow_mut() = tokens);
        }
    });
}
