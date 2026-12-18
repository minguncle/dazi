//! Where the floating bar's window sits, and which part of it takes the mouse. Pure geometry with tests; the
//! window itself is moved in lib.rs.
//!
//! The window never changes size: it is see-through and large enough for the bar's largest shape (the pull-down
//! card), and the bar changes shape inside it. Normally the bar hangs from the top of the window and grows
//! downwards; in the lower half of the screen it stands on the bottom of the window and grows upwards.
//! What is remembered is the bar's anchor: the top-centre point of the small pill, in physical pixels.

/// The window, in logical pixels (the same numbers are in tauri.conf.json and in island.html).
pub const WINDOW_W: f64 = 400.;
pub const WINDOW_H: f64 = 440.;
/// Room between the window's edge and the pill, for the bar's shadow.
pub const EDGE: f64 = 10.;
/// The small pill's height.
pub const PILL_H: f64 = 36.;
/// The pull-down card's width: the bar's widest shape.
pub const CARD_W: f64 = 360.;
/// How far below the top of the screen the bar sits when it has not been moved.
pub const DEFAULT_TOP: f64 = 10.;
/// The mouse counts as on the bar this far around it, so a press that starts on its edge is not lost.
pub const HIT_MARGIN: f64 = 6.;
/// 新款窄药丸灵动岛最大逻辑宽度（pt）：MacBook Pro 灵动岛约 59pt，传统刘海屏约 180~210pt。
pub const DYNAMIC_ISLAND_MAX_WIDTH_PT: f64 = 120.;
/// 窄药丸灵动岛融岛态胶囊距屏幕顶边的逻辑间距（pt）：使 39pt 胶囊覆盖 3..42pt，在 45pt 菜单栏中上下各留对称 3pt。
pub const ISLAND_DOCK_TOP_PT: f64 = 3.;
/// 清脆利落档二阶弹簧刚度与阻尼（小明 拍板）：高初速约 240ms 收敛，触顶零越界。
pub const SPRING_STIFFNESS: f64 = 520.;
pub const SPRING_DAMPING: f64 = 38.;

/// macOS 屏幕顶部停靠槽形态：新款窄灵动岛、老款宽刘海屏、无挖孔屏/外接大屏。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TopSlotKind {
    Island,
    Notch,
    Menubar,
}

/// 全系 Mac 屏幕顶部停靠槽（新款灵动岛、老款宽刘海或无挖孔顶栏）的几何描述。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TopCutout {
    /// 顶部停靠槽形态分级。
    pub kind: TopSlotKind,
    /// 屏幕整体物理矩形（含顶部菜单栏区）。
    pub screen: Rect,
    /// 屏幕左上角在 macOS 全局逻辑坐标系中的位置（pt，原点在主屏左上角）。
    pub screen_origin_pt: (f64, f64),
    /// 顶部停靠中心 X 坐标（物理像素）。
    pub center_x: i32,
    /// 顶部停靠中心 X 坐标（全局逻辑像素 pt）。
    pub center_x_pt: f64,
    /// 物理挖孔宽度（逻辑像素 pt；无挖孔屏为 0）。
    pub width_pt: f64,
    /// 顶部安全区高度（逻辑像素 pt；无挖孔屏为 0）。
    pub safe_top_pt: f64,
    /// 顶部菜单栏高度（逻辑像素 pt）。
    pub menu_bar_pt: f64,
    /// 菜单栏左右可用半宽上限（逻辑像素 pt，防止宽刘海窄屏撞到左右菜单图标；0 表示不额外收窄）。
    pub max_half_w_pt: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}
impl Rect {
    pub fn contains(&self, x: i32, y: i32) -> bool {
        x >= self.x && x < self.x + self.w && y >= self.y && y < self.y + self.h
    }
}

fn px(logical: f64, scale: f64) -> i32 {
    (logical * scale).round() as i32
}

/// The window's top-left corner for a pill anchored there.
pub fn origin(anchor: (i32, i32), up: bool, scale: f64) -> (i32, i32) {
    let x = anchor.0 - px(WINDOW_W / 2., scale);
    let y = if up { anchor.1 + px(PILL_H + EDGE, scale) - px(WINDOW_H, scale) } else { anchor.1 - px(EDGE, scale) };
    (x, y)
}

/// The other way round: where the pill is, for a window at that place.
pub fn anchor_of(origin: (i32, i32), up: bool, scale: f64) -> (i32, i32) {
    let x = origin.0 + px(WINDOW_W / 2., scale);
    let y = if up { origin.1 + px(WINDOW_H, scale) - px(PILL_H + EDGE, scale) } else { origin.1 + px(EDGE, scale) };
    (x, y)
}

/// Top centre of the screen's work area, a little below its edge.
pub fn default_anchor(work: Rect, scale: f64) -> (i32, i32) {
    (work.x + work.w / 2, work.y + px(DEFAULT_TOP, scale))
}

/// In the lower half of the screen the card grows upwards.
pub fn grows_up(anchor: (i32, i32), work: Rect, scale: f64) -> bool {
    anchor.1 + px(PILL_H / 2., scale) > work.y + work.h / 2
}

/// Kept on the screen: the whole card's width and the pill's height stay inside the work area.
pub fn clamp_anchor(anchor: (i32, i32), work: Rect, scale: f64) -> (i32, i32) {
    let half = px(CARD_W / 2., scale);
    let x = anchor.0.min(work.x + work.w - half).max(work.x + half);
    let y = anchor.1.min(work.y + work.h - px(PILL_H, scale)).max(work.y);
    (x, y)
}

/// Whether a remembered anchor is still on one of the screens (a screen may have been unplugged since).
pub fn on_a_screen(anchor: (i32, i32), screens: &[Rect]) -> bool {
    screens.iter().any(|s| s.contains(anchor.0, anchor.1))
}

/// 根据安全区高度与物理挖孔宽度判定顶部停靠槽形态。
pub fn classify_slot_kind(width_pt: f64, safe_top_pt: f64) -> TopSlotKind {
    if safe_top_pt.is_finite() && safe_top_pt >= 20. && width_pt.is_finite() && width_pt > 10. {
        if width_pt <= DYNAMIC_ISLAND_MAX_WIDTH_PT {
            TopSlotKind::Island
        } else {
            TopSlotKind::Notch
        }
    } else {
        TopSlotKind::Menubar
    }
}

/// 是否为新款窄药丸顶部灵动岛（区别于 180~210pt 宽的传统刘海屏与无挖孔屏）。
pub fn is_dynamic_island(cutout: &TopCutout) -> bool {
    cutout.kind == TopSlotKind::Island
}

/// 融岛样式标识：窄药丸返回 `"island"`，传统刘海返回 `"notch"`，无挖孔屏/外接大屏返回 `"menubar"`。
pub fn notch_style(cutout: &TopCutout) -> &'static str {
    match cutout.kind {
        TopSlotKind::Island => "island",
        TopSlotKind::Notch => "notch",
        TopSlotKind::Menubar => "menubar",
    }
}

/// 连续丢失顶部槽位多少拍（每秒一拍）才回退自由悬浮，避免休眠唤醒或外接屏切换的瞬时抖动误脱钩。
pub const SLOT_MISS_THRESHOLD: u8 = 3;

/// 1 秒屏幕拓扑巡检对顶部停靠态的状态转移决策。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TopDockAction {
    KeepDocked,
    ReDock,
    FallbackFloat,
    KeepFloat,
}

/// 结合持久化固定偏好、当前停靠态与瞬时丢槽计数决定巡检动作：
/// - 有可用槽位时：若此前处于停靠态则保持；若此前意外脱钩且用户未手动解锁（`None`/`Some(true)`），立即自动归位；
/// - 仅当用户显式解锁（`Some(false)`）时尊重自由态；
/// - 无槽位时，连续丢失达到 `SLOT_MISS_THRESHOLD` 才回退自由悬浮，过滤瞬时空列表抖动。
pub fn reconcile_top_dock(pinned_pref: Option<bool>, was_docked: bool, has_slot: bool, consecutive_misses: u8) -> TopDockAction {
    let want_docked = pinned_pref.unwrap_or(true);
    if has_slot {
        if was_docked {
            TopDockAction::KeepDocked
        } else if want_docked {
            TopDockAction::ReDock
        } else {
            TopDockAction::KeepFloat
        }
    } else if was_docked {
        if consecutive_misses >= SLOT_MISS_THRESHOLD {
            TopDockAction::FallbackFloat
        } else {
            TopDockAction::KeepDocked
        }
    } else {
        TopDockAction::KeepFloat
    }
}

/// 结合持久化偏好与屏幕硬件，决定当前是否应固定在顶部：
/// 全系 Mac（灵动岛、老刘海、无挖孔屏与外接大屏）未手动解锁时默认开启（true）；Windows 无顶部槽位恒为 false。
pub fn default_notch_docked(saved_pref: Option<bool>, cutout: Option<&TopCutout>) -> bool {
    if cutout.is_none() {
        return false;
    }
    saved_pref.unwrap_or(true)
}

/// 不同形态下胶囊顶边相对屏幕最上沿的逻辑间距（pt）：窄灵动岛留 3pt，老刘海与无挖孔迷你岛贴死顶边 0pt。
pub fn top_offset_pt(cutout: &TopCutout) -> f64 {
    match cutout.kind {
        TopSlotKind::Island => ISLAND_DOCK_TOP_PT,
        TopSlotKind::Notch | TopSlotKind::Menubar => 0.,
    }
}

/// 固定在顶部时的胶囊锚点（物理像素）。
pub fn notch_anchor(cutout: &TopCutout, scale: f64) -> (i32, i32) {
    (cutout.center_x, cutout.screen.y + px(top_offset_pt(cutout), scale))
}

/// 固定在顶部时的透明窗口左上角（全局逻辑坐标 pt），跨缩放比移窗时直接传给原生点坐标避免误缩放。
pub fn notch_window_origin_pt(cutout: &TopCutout) -> (f64, f64) {
    (cutout.center_x_pt - WINDOW_W / 2., cutout.screen_origin_pt.1 + top_offset_pt(cutout) - EDGE)
}

/// 右键「解锁位置（自由拖动）」时，悬浮条从顶部滑落到菜单栏正下方 12pt 处的窗口逻辑原点。
pub fn unlocked_drop_origin_pt(cutout: &TopCutout) -> (f64, f64) {
    let mb = if cutout.menu_bar_pt.is_finite() && cutout.menu_bar_pt >= 20. {
        cutout.menu_bar_pt
    } else {
        28.
    };
    (cutout.center_x_pt - WINDOW_W / 2., cutout.screen_origin_pt.1 + mb + 12. - EDGE)
}

/// 从下半屏（`was_up == true`，胶囊在窗口底部）切回上半屏向上飞回顶部前，补偿窗口原点 Y，确保胶囊屏幕位置零跳变。
pub fn normalize_up_origin_pt(origin_pt: (f64, f64), was_up: bool) -> (f64, f64) {
    if was_up {
        (origin_pt.0, origin_pt.1 + WINDOW_H - PILL_H - 2. * EDGE)
    } else {
        origin_pt
    }
}

/// 二维物理弹簧单步推进（逻辑坐标 pt），内部按 <= 8ms 子步做半隐式欧拉积分保证任何帧率波动下数值稳定。
/// `clamp_min_y` 飞向顶部合体时传 `Some(target.1)`，确保纵向绝不越过顶边漏出硬件挖孔底沿。
pub fn step_spring_2d(
    pos: (f64, f64),
    vel: (f64, f64),
    target: (f64, f64),
    dt_sec: f64,
    clamp_min_y: Option<f64>,
) -> ((f64, f64), (f64, f64), bool) {
    if ![pos.0, pos.1, vel.0, vel.1, target.0, target.1, dt_sec].iter().all(|v| v.is_finite()) {
        return (target, (0., 0.), true);
    }
    let dt = dt_sec.clamp(0.001, 0.032);
    let steps = (dt / 0.008).ceil().max(1.) as usize;
    let h = dt / steps as f64;
    let (mut x, mut y) = pos;
    let (mut vx, mut vy) = vel;
    for _ in 0..steps {
        let prev_y = y;
        let ax = -SPRING_STIFFNESS * (x - target.0) - SPRING_DAMPING * vx;
        let ay = -SPRING_STIFFNESS * (y - target.1) - SPRING_DAMPING * vy;
        vx += ax * h;
        vy += ay * h;
        x += vx * h;
        y += vy * h;
        if let Some(min_y) = clamp_min_y {
            if prev_y >= min_y && y < min_y {
                y = min_y;
                if vy < 0. {
                    vy = 0.;
                }
            }
        }
    }
    let dist = (x - target.0).hypot(y - target.1);
    let speed = vx.hypot(vy);
    if dist <= 0.35 && speed <= 4.0 {
        (target, (0., 0.), true)
    } else {
        ((x, y), (vx, vy), false)
    }
}

/// 处于融岛态时拖动松手，判断是否应主动脱钩变为自由悬浮条。
pub fn should_detach_from_notch(anchor: (i32, i32), cutout: &TopCutout, scale: f64) -> bool {
    let in_screen_x = anchor.0 >= cutout.screen.x && anchor.0 < cutout.screen.x + cutout.screen.w;
    let in_screen_y = anchor.1 >= cutout.screen.y - px(20., scale) && anchor.1 < cutout.screen.y + cutout.screen.h;
    if !in_screen_x || !in_screen_y {
        return true;
    }
    anchor.1 > cutout.screen.y + px(cutout.menu_bar_pt + 6., scale)
        || (anchor.0 - cutout.center_x).abs() > px(80., scale)
}

/// 脱钩后的安全落点：落在工作区内且距菜单栏下沿至少保留 DEFAULT_TOP 间距。
pub fn detached_anchor(anchor: (i32, i32), work: Rect, scale: f64) -> (i32, i32) {
    let clamped = clamp_anchor(anchor, work, scale);
    let min_y = work.y + px(DEFAULT_TOP, scale);
    (clamped.0, clamped.1.max(min_y))
}

/// 处于自由悬浮态时拖动松手，判断是否命中顶部灵动岛/刘海磁吸区。
/// 同时校验纵向上下界，防止排列在挖孔屏正上方的外接显示器落点误触发磁吸。
pub fn should_snap_to_notch(anchor: (i32, i32), cutout: &TopCutout, scale: f64) -> bool {
    anchor.0 >= cutout.screen.x
        && anchor.0 < cutout.screen.x + cutout.screen.w
        && (anchor.0 - cutout.center_x).abs() <= px(130., scale)
        && anchor.1 >= cutout.screen.y
        && anchor.1 <= cutout.screen.y + px(cutout.menu_bar_pt + 12., scale)
}

/// The bar's place inside the window as its page reports it (logical pixels), checked: finite, not negative, and
/// inside the window.
pub fn checked_hit(x: f64, y: f64, w: f64, h: f64) -> Option<(f64, f64, f64, f64)> {
    checked_hit_in(x, y, w, h, WINDOW_W, WINDOW_H)
}

/// The same check against the page's own size (CSS pixels), which is not the window's nominal size when the
/// window was left at another screen's scale.
pub fn checked_hit_in(x: f64, y: f64, w: f64, h: f64, view_w: f64, view_h: f64) -> Option<(f64, f64, f64, f64)> {
    let ok = [x, y, w, h].iter().all(|v| v.is_finite() && *v >= 0.) && x + w <= view_w + 1. && y + h <= view_h + 1.;
    ok.then_some((x, y, w, h))
}

/// The page's own size and pixel ratio, as it reports them with its bar's place; `None` when they cannot be right.
pub fn checked_view(view_w: f64, view_h: f64, dpr: f64) -> Option<(f64, f64, f64)> {
    let ok = [view_w, view_h, dpr].iter().all(|v| v.is_finite()) && (50. ..=4000.).contains(&view_w) && (50. ..=4000.).contains(&view_h) && (0.5..=6.).contains(&dpr);
    ok.then_some((view_w, view_h, dpr))
}

/// Whether the mouse is on the bar (with a small margin). Everywhere else the window lets the mouse through to
/// whatever is behind it.
pub fn on_bar(cursor: (f64, f64), window: (i32, i32), hit: (f64, f64, f64, f64), scale: f64) -> bool {
    let (x, y) = (cursor.0 - window.0 as f64, cursor.1 - window.1 as f64);
    let (left, top) = ((hit.0 - HIT_MARGIN) * scale, (hit.1 - HIT_MARGIN) * scale);
    let (right, bottom) = ((hit.0 + hit.2 + HIT_MARGIN) * scale, (hit.1 + hit.3 + HIT_MARGIN) * scale);
    x >= left && x < right && y >= top && y < bottom
}

/// 老刘海顶部固定态的分段精确命中：
/// 顶部条不做 6pt 外扩，避免截走紧邻两翼的系统菜单栏；展开态通过 `drop` 接管下展卡片，
/// 卡片上沿无外扩但可由调用方从顶栏底边无缝衔接，左右和底边保留 2pt 容差防滑出闪烁。
pub fn on_notch_hit(
    cursor: (f64, f64),
    window: (i32, i32),
    top: (f64, f64, f64, f64),
    drop: Option<(f64, f64, f64, f64)>,
    scale: f64,
) -> bool {
    let (x, y) = (cursor.0 - window.0 as f64, cursor.1 - window.1 as f64);
    let in_top = x >= top.0 * scale
        && x < (top.0 + top.2) * scale
        && y >= (top.1 - 2.0) * scale
        && y < (top.1 + top.3) * scale;
    if in_top {
        return true;
    }
    if let Some(d) = drop {
        const DROP_MARGIN: f64 = 2.;
        let in_drop = x >= (d.0 - DROP_MARGIN) * scale
            && x < (d.0 + d.2 + DROP_MARGIN) * scale
            && y >= d.1 * scale
            && y < (d.1 + d.3 + DROP_MARGIN) * scale;
        if in_drop {
            return true;
        }
    }
    false
}

/// The mouse's place in the window's own (logical) pixels, whole numbers: what the bar's eyes look towards.
pub fn cursor_in_window(cursor: (f64, f64), window: (i32, i32), scale: f64) -> (i32, i32) {
    (((cursor.0 - window.0 as f64) / scale).round() as i32, ((cursor.1 - window.1 as f64) / scale).round() as i32)
}

#[cfg(test)]
mod tests {
    use super::*;
    const WORK: Rect = Rect { x: 0, y: 0, w: 1920, h: 1040 };
    #[test]
    fn starts_at_the_top_centre_and_the_window_follows_the_pill() {
        assert_eq!(default_anchor(WORK, 1.), (960, 10));
        assert_eq!(default_anchor(Rect { x: 1920, y: -200, w: 2560, h: 1400 }, 1.5), (1920 + 1280, -200 + 15));
        // Hanging from the top of the window: the pill is 10 below its top edge, in the middle.
        assert_eq!(origin((960, 10), false, 1.), (760, 0));
        assert_eq!(origin((960, 10), false, 1.5), (960 - 300, 10 - 15));
        // Standing on its bottom: the pill's lower edge is 10 above the window's.
        assert_eq!(origin((960, 900), true, 1.), (760, 900 + 36 + 10 - 440));
        assert_eq!(origin((960, 900), true, 2.), (960 - 400, 900 + 92 - 880));
        // There and back, whichever way and whatever the scale.
        for up in [false, true] {
            for scale in [1., 1.25, 1.5, 2.] {
                for anchor in [(960, 10), (5, 700), (-1500, 333)] {
                    assert_eq!(anchor_of(origin(anchor, up, scale), up, scale), anchor, "{anchor:?} {up} {scale}");
                }
            }
        }
    }
    #[test]
    fn grows_up_only_in_the_lower_half() {
        assert!(!grows_up((960, 10), WORK, 1.));
        assert!(!grows_up((960, 502), WORK, 1.), "the pill's middle is exactly on the half-way line");
        assert!(grows_up((960, 503), WORK, 1.));
        assert!(grows_up((960, 1000), WORK, 1.));
        // The half-way line is the screen's own: a screen that starts elsewhere, at another scale.
        let second = Rect { x: 1920, y: -400, w: 1280, h: 800 };
        assert!(!grows_up((2500, -100), second, 2.));
        assert!(grows_up((2500, -30), second, 2.));
    }
    #[test]
    fn stays_on_the_screen_and_knows_when_its_screen_is_gone() {
        assert_eq!(clamp_anchor((960, 10), WORK, 1.), (960, 10));
        assert_eq!(clamp_anchor((-50, -50), WORK, 1.), (180, 0));
        assert_eq!(clamp_anchor((5000, 5000), WORK, 1.), (1920 - 180, 1040 - 36));
        assert_eq!(clamp_anchor((5000, 5000), WORK, 1.5), (1920 - 270, 1040 - 54));
        let second = Rect { x: 1920, y: -400, w: 1280, h: 800 };
        assert_eq!(clamp_anchor((1900, -500), second, 1.), (1920 + 180, -400));
        assert!(on_a_screen((960, 10), &[WORK, second]));
        assert!(on_a_screen((2500, -300), &[WORK, second]));
        assert!(!on_a_screen((2500, -300), &[WORK]));
        assert!(!on_a_screen((1920, 10), &[WORK]), "the right edge itself is the next screen");
        assert!(!on_a_screen((10, 10), &[]));
    }
    #[test]
    fn the_mouse_is_taken_only_on_the_bar() {
        // The small pill, 100 wide, in the middle of the window's top.
        let hit = (150., 10., 100., 36.);
        let window = (760, 0);
        assert!(on_bar((760. + 200., 28.), window, hit, 1.));
        assert!(on_bar((760. + 145., 5.), window, hit, 1.), "within the margin");
        assert!(!on_bar((760. + 143., 28.), window, hit, 1.));
        assert!(!on_bar((760. + 257., 28.), window, hit, 1.));
        assert!(!on_bar((760. + 200., 53.), window, hit, 1.));
        assert!(!on_bar((760. + 200., 300.), window, hit, 1.), "the see-through rest of the window");
        assert!(!on_bar((100., 28.), window, hit, 1.));
        // Scaled: the report is in logical pixels, the mouse in physical ones.
        assert!(on_bar((760. + 300., 42.), window, hit, 1.5));
        assert!(!on_bar((760. + 200., 28.), window, hit, 1.5));
        // The card.
        let card = (20., 10., 360., 300.);
        assert!(on_bar((760. + 30., 250.), window, card, 1.));
        assert!(!on_bar((760. + 30., 320.), window, card, 1.));
        // For the eyes: the mouse in the window's own pixels, wherever on the screens it is.
        assert_eq!(cursor_in_window((760. + 300., 150.), window, 1.5), (200, 100));
        assert_eq!(cursor_in_window((0., -90.), window, 2.), (-380, -45));
        // What the page reports is checked.
        assert_eq!(checked_hit(150., 10., 100., 36.), Some(hit));
        assert!(checked_hit(20., 10., 360., 430.).is_some());
        for bad in [(f64::NAN, 0., 1., 1.), (0., 0., f64::INFINITY, 1.), (-1., 0., 10., 10.), (0., 0., 500., 10.), (300., 0., 200., 10.), (0., 400., 10., 100.)] {
            assert!(checked_hit(bad.0, bad.1, bad.2, bad.3).is_none(), "{bad:?}");
        }
        // A window left at twice its size (it came from a screen at 200% to one at 100%): the page is 800 wide,
        // its pill is in the middle of that, and the page's own pixel ratio says how big a pixel of it is.
        assert_eq!(checked_hit_in(350., 10., 100., 36., 800., 880.), Some((350., 10., 100., 36.)));
        assert!(checked_hit_in(750., 10., 100., 36., 800., 880.).is_none());
        assert_eq!(checked_view(800., 880., 1.), Some((800., 880., 1.)));
        for bad in [(f64::NAN, 440., 1.), (400., 440., 0.), (400., 440., 9.), (0., 440., 1.), (400., 99999., 1.)] {
            assert!(checked_view(bad.0, bad.1, bad.2).is_none(), "{bad:?}");
        }
        let wide = (350., 10., 100., 36.);
        assert!(on_bar((760. + 400., 28.), window, wide, 1.));
        assert!(!on_bar((760. + 200., 28.), window, wide, 1.), "where the pill would be in a window of the nominal size");
    }

    #[test]
    fn notch_segmented_hit_passes_adjacent_menubar_through_and_bridges_drop_card() {
        let win = (556, 0);
        // 顶部 241pt 居于 400pt 窗口中央：x=79.5..320.5, y=10..42
        let top = (79.5, 10., 241., 32.);
        let drop = (20., 42., 360., 260.);
        // 顶部条左、右 1px 外的菜单栏与耳尖外侧必须穿透
        assert!(!on_notch_hit((556. + 78.5, 20.), win, top, Some(drop), 1.));
        assert!(!on_notch_hit((556. + 321.5, 20.), win, top, Some(drop), 1.));
        // 即使卡片已展开，顶部左右透明菜单栏区依旧穿透
        assert!(!on_notch_hit((556. + 30., 24.), win, top, Some(drop), 1.));
        assert!(!on_notch_hit((556. + 370., 24.), win, top, Some(drop), 1.));
        // 顶栏本体与下展卡片（含屏幕顶边 2pt 容差及交界 seam）连续命中
        assert!(on_notch_hit((556. + 80., 24.), win, top, Some(drop), 1.));
        assert!(on_notch_hit((556. + 200., 9.), win, top, None, 1.));
        assert!(!on_notch_hit((556. + 78.5, 9.), win, top, None, 1.));
        assert!(on_notch_hit((556. + 200., 42.), win, top, Some(drop), 1.));
        assert!(on_notch_hit((556. + 30., 120.), win, top, Some(drop), 1.));
        // 2x Retina 缩放一致
        assert!(!on_notch_hit((556. + 78. * 2., 40.), win, top, None, 2.));
        assert!(on_notch_hit((556. + 85. * 2., 40.), win, top, None, 2.));
    }

    #[test]
    fn notch_hit_tracks_the_visible_edge_and_seam_during_growth_and_reversal() {
        for scale in [1.0, 2.0] {
            for (x, w, body) in [(75.5, 217., 0.), (70.25, 238., 12.5),
                                  (50., 300., 98.), (50., 300., 310.), (64.5, 258., 38.)] {
                let top = (x, EDGE, w, 32.);
                let drop = (body > 0.).then_some((x, EDGE + 32., w, body));
                let hit = |px: f64, py: f64| on_notch_hit((px * scale, py * scale), (0, 0), top, drop, scale);
                assert!(hit(x, EDGE - 2.));
                assert!(!hit(x + w, EDGE));
                assert!(!hit(x - 0.5, EDGE + 20.));
                assert!(hit(x + 1., EDGE + 31.5));
                assert_eq!(hit(x + 1., EDGE + 32.), body > 0.);
                assert!(!hit(x + 1., EDGE + 32. + body + 2.));
            }
        }
    }

    #[test]
    fn all_mac_top_slots_default_pinned_and_spring_converges_cleanly() {
        // 本机 Mac17,13 实测：1512x993 @2x，59pt 窄药丸灵动岛，安全区 40pt，菜单栏 45pt。
        let island_cutout = TopCutout {
            kind: classify_slot_kind(59., 40.),
            screen: Rect { x: 0, y: 0, w: 3024, h: 1986 },
            screen_origin_pt: (0., 0.),
            center_x: 1512,
            center_x_pt: 756.,
            width_pt: 59.,
            safe_top_pt: 40.,
            menu_bar_pt: 45.,
            max_half_w_pt: 420.,
        };
        let legacy_notch = TopCutout {
            kind: classify_slot_kind(192., 37.),
            screen: Rect { x: 0, y: 0, w: 3024, h: 1964 },
            screen_origin_pt: (0., 0.),
            center_x: 1512,
            center_x_pt: 756.,
            width_pt: 192.,
            safe_top_pt: 37.,
            menu_bar_pt: 38.,
            max_half_w_pt: 360.,
        };
        let flat_menubar = TopCutout {
            kind: classify_slot_kind(0., 0.),
            screen: Rect { x: 0, y: 0, w: 2560, h: 1440 },
            screen_origin_pt: (0., 0.),
            center_x: 1280,
            center_x_pt: 1280.,
            width_pt: 0.,
            safe_top_pt: 0.,
            menu_bar_pt: 25.,
            max_half_w_pt: 520.,
        };

        assert!(is_dynamic_island(&island_cutout));
        assert_eq!(notch_style(&island_cutout), "island");
        assert_eq!(notch_style(&legacy_notch), "notch");
        assert_eq!(notch_style(&flat_menubar), "menubar");

        // 全系 Mac 默认固定顶部（None -> true），仅显式解锁（Some(false)）或无槽位（Windows）为 false。
        assert!(!default_notch_docked(None, None));
        assert!(!default_notch_docked(Some(true), None));
        assert!(default_notch_docked(None, Some(&island_cutout)));
        assert!(!default_notch_docked(Some(false), Some(&island_cutout)));
        assert!(default_notch_docked(None, Some(&legacy_notch)));
        assert!(!default_notch_docked(Some(false), Some(&legacy_notch)));
        assert!(default_notch_docked(None, Some(&flat_menubar)));
        assert!(!default_notch_docked(Some(false), Some(&flat_menubar)));

        // 锚点与窗口原点：窄灵动岛距顶 3pt (6px)，老刘海与无挖孔屏贴顶 0px。
        assert_eq!(notch_anchor(&island_cutout, 2.), (1512, 6));
        assert_eq!(notch_anchor(&legacy_notch, 2.), (1512, 0));
        assert_eq!(notch_anchor(&flat_menubar, 1.), (1280, 0));
        assert_eq!(notch_window_origin_pt(&island_cutout), (556., -7.));
        assert_eq!(notch_window_origin_pt(&legacy_notch), (556., -10.));
        assert_eq!(notch_window_origin_pt(&flat_menubar), (1080., -10.));
        assert_eq!(unlocked_drop_origin_pt(&island_cutout), (556., 47.));
        assert_eq!(unlocked_drop_origin_pt(&flat_menubar), (1080., 27.));

        // 下半屏翻转补偿：确保胶囊在屏幕上绝对 Y 零跳变。
        assert_eq!(normalize_up_origin_pt((556., 500.), false), (556., 500.));
        assert_eq!(normalize_up_origin_pt((556., 500.), true), (556., 884.));

        // 120Hz 弹簧回吸收敛测试：从右下角 (1100, 720) 飞回 (556, -7)，在 320ms 内收敛且全程不越过 target.1。
        let mut p = (1100., 720.);
        let mut v = (0., 0.);
        let target = (556., -7.);
        let mut settled_at_ms = None;
        for step in 1..=60 {
            let (np, nv, done) = step_spring_2d(p, v, target, 0.008, Some(target.1));
            assert!(np.1 >= target.1, "must never overshoot above top target: {}", np.1);
            p = np;
            v = nv;
            if done {
                settled_at_ms = Some(step * 8);
                break;
            }
        }
        let ms = settled_at_ms.expect("spring should settle within 480ms");
        assert!(ms <= 420, "spring should feel snappy, settled in {ms}ms");
        assert_eq!(p, target);

        // 从上方屏（y = -600）飞向下方屏（target.1 = -10）：首帧不可瞬移，应连续向下接近并稳态落位。
        let upper_target = (556., -10.);
        let (up1, uv1, udone1) = step_spring_2d((556., -600.), (0., 0.), upper_target, 0.008, Some(upper_target.1));
        assert!(!udone1);
        assert!(up1.1 < -550., "upper-to-lower first step must not teleport: {up1:?}");
        assert!(uv1.1 > 0., "velocity should point downward toward target: {uv1:?}");
        let (mut up, mut uv) = (up1, uv1);
        let mut usettled = false;
        for _ in 0..90 {
            let (np, nv, done) = step_spring_2d(up, uv, upper_target, 0.008, Some(upper_target.1));
            up = np;
            uv = nv;
            if done {
                usettled = true;
                break;
            }
        }
        assert!(usettled, "upper-to-lower spring should settle smoothly");
        assert_eq!(up, upper_target);
    }

    #[test]
    fn top_dock_reconcile_ignores_transient_blips_and_redocks_unless_unlocked() {
        // 停靠中瞬时丢槽 1~2 拍不脱钩，达到阈值才回退自由态
        assert_eq!(reconcile_top_dock(None, true, false, 1), TopDockAction::KeepDocked);
        assert_eq!(reconcile_top_dock(None, true, false, 2), TopDockAction::KeepDocked);
        assert_eq!(reconcile_top_dock(None, true, false, SLOT_MISS_THRESHOLD), TopDockAction::FallbackFloat);
        // 槽位恢复且用户未手动解锁：自动吸回顶部
        assert_eq!(reconcile_top_dock(None, false, true, 0), TopDockAction::ReDock);
        assert_eq!(reconcile_top_dock(Some(true), false, true, 0), TopDockAction::ReDock);
        // 用户显式解锁：槽位恢复后依旧保持自由悬浮
        assert_eq!(reconcile_top_dock(Some(false), false, true, 0), TopDockAction::KeepFloat);
        // 停靠中有槽保持；Windows 无槽未固定保持自由
        assert_eq!(reconcile_top_dock(None, true, true, 0), TopDockAction::KeepDocked);
        assert_eq!(reconcile_top_dock(None, false, false, 5), TopDockAction::KeepFloat);
    }
}
