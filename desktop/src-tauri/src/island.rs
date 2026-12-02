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

/// The bar's place inside the window as its page reports it (logical pixels), checked: finite, not negative, and
/// inside the window.
pub fn checked_hit(x: f64, y: f64, w: f64, h: f64) -> Option<(f64, f64, f64, f64)> {
    let ok = [x, y, w, h].iter().all(|v| v.is_finite() && *v >= 0.) && x + w <= WINDOW_W + 1. && y + h <= WINDOW_H + 1.;
    ok.then_some((x, y, w, h))
}

/// Whether the mouse is on the bar (with a small margin). Everywhere else the window lets the mouse through to
/// whatever is behind it.
pub fn on_bar(cursor: (f64, f64), window: (i32, i32), hit: (f64, f64, f64, f64), scale: f64) -> bool {
    let (x, y) = (cursor.0 - window.0 as f64, cursor.1 - window.1 as f64);
    let (left, top) = ((hit.0 - HIT_MARGIN) * scale, (hit.1 - HIT_MARGIN) * scale);
    let (right, bottom) = ((hit.0 + hit.2 + HIT_MARGIN) * scale, (hit.1 + hit.3 + HIT_MARGIN) * scale);
    x >= left && x < right && y >= top && y < bottom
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
    }
}
