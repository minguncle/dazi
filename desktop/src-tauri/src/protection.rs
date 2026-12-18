//! 防投屏 / 全屏演示 / 系统专注模式 / 手动开会保护态检测。
//!
//! 当任一保护态命中时，桌面端自动拦截强力拍一拍的正中央强弹与外放咳嗽声，
//! 改为收进顶部灵动岛亮红点隐藏正文，并在退出保护态后立刻补弹正中央。

use serde::Serialize;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct ProtectionState {
    pub active: bool,
    pub reason: String,
    pub manual_meeting: bool,
    pub dnd_active: bool,
    pub screen_sharing: bool,
    pub focus_mode: bool,
    pub fullscreen_presentation: bool,
}

impl ProtectionState {
    pub fn evaluate(
        manual_meeting: bool,
        dnd_active: bool,
        screen_sharing: bool,
        focus_mode: bool,
        fullscreen_presentation: bool,
    ) -> Self {
        // 投屏排最前：勿扰或开会中又开始投屏时原因要变，已点开的催办才会重新收起。
        let reason = if screen_sharing {
            crate::i18n::t("poke.sharing")
        } else if manual_meeting {
            crate::i18n::t("poke.meetingProtection")
        } else if fullscreen_presentation {
            crate::i18n::t("poke.present")
        } else if focus_mode {
            crate::i18n::t("poke.focus")
        } else if dnd_active {
            crate::i18n::t("poke.dnd")
        } else {
            ""
        };
        Self {
            active: !reason.is_empty(),
            reason: reason.into(),
            manual_meeting,
            dnd_active,
            screen_sharing,
            focus_mode,
            fullscreen_presentation,
        }
    }
}

/// 解析 macOS Focus/勿扰 `Assertions.json` 文本：存在非空 `storeAssertionRecords` 即视为系统专注模式开启。
pub fn parse_macos_focus_assertions(raw: &str) -> bool {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(raw) else {
        return false;
    };
    let Some(data) = val.get("data").and_then(|v| v.as_array()) else {
        return false;
    };
    data.iter().any(|entry| {
        entry
            .get("storeAssertionRecords")
            .and_then(|v| v.as_array())
            .is_some_and(|arr| !arr.is_empty())
    })
}

/// 解析进程名列表，识别已知的录屏或共享屏幕进程。
///
/// 只认「开始共享才出现」的进程。AirPlayXPCHelper、AirPlayUIAgent 这类随系统常驻的不能列进来：
/// 它们每台 Mac 开机就在，列了等于永远判成投屏，强力催办一次也弹不出来。隔空播放镜像由屏幕镜像状态判断。
pub fn detect_screen_sharing_in_procs(proc_lines: &str) -> bool {
    for line in proc_lines.lines() {
        let lower = line.trim().to_ascii_lowercase();
        if lower.is_empty() {
            continue;
        }
        if lower.contains("screensharingagent")
            || lower.contains("screencapture")
            || lower.ends_with("/obs")
            || lower == "obs"
            || lower.contains("obs.app/contents/macos/obs")
            || lower.contains("loom.app/contents/macos/loom")
        {
            return true;
        }
    }
    false
}

/// 窗口元数据（供全屏演示检测纯函数使用，无需录屏权限即可由 CoreGraphics 读取）。
#[derive(Debug, Clone, PartialEq)]
pub struct PresentationWindowInfo {
    pub owner: String,
    /// `None` 表示系统未返回窗口标题（如未授录屏权限或无标题覆盖层）；`Some(s)` 为可读到的真实标题。
    pub name: Option<String>,
    pub layer: i32,
    pub alpha: f64,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DisplayBounds {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

fn is_slideshow_window_title(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    lower.contains("slide show")
        || lower.contains("slideshow")
        || lower.contains("presenter view")
        || name.contains("幻灯片放映")
        || name.contains("演示者视图")
        || name.contains("全屏播放")
}

/// 识别正在全屏放映演示文稿的窗口（Keynote / PowerPoint / WPS 演示）。
/// - 高于普通层的覆盖放映窗口（layer > 0 且覆盖 >= 85% 屏幕）直接判为放映；
/// - 普通层（layer == 0）全屏窗口：
///   - 若能读到非空文档标题且非放映标题（如 `Q4规划.pptx`），判为全屏编辑（不误伤）；
///   - 若标题明确匹配放映/演示者视图，或系统未返回标题（`None`/空串，如未授录屏权限时的 PowerPoint 放映），按隐私优先兜底判为保护态。
pub fn detect_fullscreen_presentation_windows(
    windows: &[PresentationWindowInfo],
    displays: &[DisplayBounds],
) -> bool {
    if displays.is_empty() {
        return false;
    }
    windows.iter().any(|win| {
        if win.alpha <= 0.01 || win.w < 300.0 || win.h < 200.0 {
            return false;
        }
        let owner = win.owner.trim().to_ascii_lowercase();
        let is_presenter = owner == "keynote"
            || owner == "microsoft powerpoint"
            || owner == "wpsoffice"
            || owner == "wps office"
            || owner == "wps presentation";
        if !is_presenter {
            return false;
        }
        displays.iter().any(|d| {
            let covers_full = d.w > 0.0
                && d.h > 0.0
                && (win.x - d.x).abs() <= 4.0
                && (win.y - d.y).abs() <= 4.0
                && win.w >= d.w - 4.0
                && win.h >= d.h - 4.0;
            let elevated_slideshow = win.layer > 0
                && d.w > 0.0
                && d.h > 0.0
                && win.w >= d.w * 0.85
                && win.h >= d.h * 0.85;
            if elevated_slideshow {
                return true;
            }
            if !covers_full {
                return false;
            }
            match win.name.as_deref().map(str::trim) {
                Some(title) if !title.is_empty() => is_slideshow_window_title(title),
                _ => true,
            }
        })
    })
}

/// 采集当前本机保护态（含手动开会态、搭子勿扰态与系统级投屏/专注/演示态）。
pub fn probe_system_protection(manual_meeting: bool, dnd_active: bool) -> ProtectionState {
    #[cfg(target_os = "macos")]
    {
        let focus = probe_macos_focus();
        // 单次进程表快照同时供录屏/共享与 Zoom 演示检测使用，彻底消除重复 fork `ps`。
        let proc_snapshot = snapshot_macos_process_paths();
        let sharing = probe_macos_mirroring() || detect_screen_sharing_in_procs(&proc_snapshot);
        let presentation = detect_zoom_caphost_in_procs(&proc_snapshot)
            || probe_macos_fullscreen_presentation_windows();
        return ProtectionState::evaluate(manual_meeting, dnd_active, sharing, focus, presentation);
    }
    #[cfg(target_os = "windows")]
    {
        let (sharing, presentation, focus) = probe_windows_quns();
        return ProtectionState::evaluate(manual_meeting, dnd_active, sharing, focus, presentation);
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        ProtectionState::evaluate(manual_meeting, dnd_active, false, false, false)
    }
}

#[cfg(target_os = "macos")]
fn probe_macos_focus() -> bool {
    let Ok(home) = std::env::var("HOME") else { return false };
    let path = std::path::PathBuf::from(home).join("Library/DoNotDisturb/DB/Assertions.json");
    let Ok(text) = std::fs::read_to_string(path) else { return false };
    parse_macos_focus_assertions(&text)
}

fn detect_zoom_caphost_in_procs(proc_lines: &str) -> bool {
    proc_lines.lines().any(|line| {
        let lower = line.trim().to_ascii_lowercase();
        lower.contains("caphost") && lower.contains("zoom")
    })
}

/// 进程内通过 macOS libproc 直接枚举运行中进程路径，替代反复 fork/exec 外部 `ps` 命令。
#[cfg(target_os = "macos")]
fn snapshot_macos_process_paths() -> String {
    extern "C" {
        fn proc_listallpids(buffer: *mut std::ffi::c_void, buffersize: i32) -> i32;
        fn proc_pidpath(pid: i32, buffer: *mut std::ffi::c_void, buffersize: u32) -> i32;
    }
    const MAX_PATH_BUF: usize = 4096;
    // macOS libproc 的 proc_listallpids(NULL, 0) 返回的是当前进程数量（而非字节数）；
    // 传入非空缓冲区时 buffersize 参数单位为字节，返回实际写入的进程数量。
    let initial_count = unsafe { proc_listallpids(std::ptr::null_mut(), 0) };
    if initial_count <= 0 {
        return String::new();
    }
    let mut cap = (initial_count as usize).saturating_add(128);
    let mut pids = Vec::new();
    let mut count = 0usize;
    for _ in 0..3 {
        pids.resize(cap, 0i32);
        let byte_len = match pids.len().checked_mul(std::mem::size_of::<i32>()).and_then(|n| i32::try_from(n).ok()) {
            Some(n) => n,
            None => return String::new(),
        };
        let ret = unsafe { proc_listallpids(pids.as_mut_ptr().cast(), byte_len) };
        if ret <= 0 {
            return String::new();
        }
        count = (ret as usize).min(pids.len());
        if count < pids.len() {
            break;
        }
        // 缓冲区被读满，说明并发期间有新进程产生，翻倍扩容重读。
        cap = cap.saturating_mul(2);
    }
    let mut out = String::with_capacity(count * 48);
    let mut path_buf = [0u8; MAX_PATH_BUF];
    for &pid in &pids[..count] {
        if pid <= 0 {
            continue;
        }
        let len = unsafe { proc_pidpath(pid, path_buf.as_mut_ptr().cast(), MAX_PATH_BUF as u32) };
        if len > 0 {
            let n = (len as usize).min(MAX_PATH_BUF);
            if let Ok(s) = std::str::from_utf8(&path_buf[..n]) {
                out.push_str(s);
                out.push('\n');
            }
        }
    }
    out
}

/// 有没有屏幕正在镜像（接投影仪、隔空播放镜像到电视都算；扩展屏不算）。
#[cfg(target_os = "macos")]
fn probe_macos_mirroring() -> bool {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGGetOnlineDisplayList(max: u32, displays: *mut u32, count: *mut u32) -> i32;
        fn CGDisplayIsInMirrorSet(display: u32) -> i32;
    }
    let mut ids = [0u32; 16];
    let mut count = 0u32;
    unsafe {
        CGGetOnlineDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) == 0
            && ids.iter().take(count as usize).any(|id| CGDisplayIsInMirrorSet(*id) != 0)
    }
}

/// 通过 CoreGraphics 公开窗口元数据识别 Keynote / PowerPoint / WPS 全屏放映（不触发录屏或辅助功能权限弹窗）。
#[cfg(target_os = "macos")]
fn probe_macos_fullscreen_presentation_windows() -> bool {
    use objc2::{msg_send, runtime::AnyObject};
    use objc2_core_foundation::CGRect;
    use objc2_foundation::{ns_string, NSString};

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGGetOnlineDisplayList(max: u32, displays: *mut u32, count: *mut u32) -> i32;
        fn CGDisplayBounds(display: u32) -> CGRect;
        fn CGWindowListCopyWindowInfo(option: u32, relative_to: u32) -> *mut AnyObject;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *const std::ffi::c_void);
    }

    const OPT_ON_SCREEN_EXCLUDE_DESKTOP: u32 = (1 << 0) | (1 << 4);
    let mut ids = [0u32; 16];
    let mut count = 0u32;
    let displays: Vec<DisplayBounds> = unsafe {
        if CGGetOnlineDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) != 0 {
            Vec::new()
        } else {
            ids.iter()
                .take(count as usize)
                .map(|&id| {
                    let r = CGDisplayBounds(id);
                    DisplayBounds { x: r.origin.x, y: r.origin.y, w: r.size.width, h: r.size.height }
                })
                .collect()
        }
    };
    if displays.is_empty() {
        return false;
    }

    objc2::rc::autoreleasepool(|_| unsafe {
        let list = CGWindowListCopyWindowInfo(OPT_ON_SCREEN_EXCLUDE_DESKTOP, 0);
        if list.is_null() {
            return false;
        }
        let len: usize = msg_send![list, count];
        let mut windows = Vec::with_capacity(len.min(128));
        for i in 0..len {
            let dict: *mut AnyObject = msg_send![list, objectAtIndex: i];
            if dict.is_null() {
                continue;
            }
            let owner_obj: *mut NSString = msg_send![dict, objectForKey: ns_string!("kCGWindowOwnerName")];
            if owner_obj.is_null() {
                continue;
            }
            let owner = (*owner_obj).to_string();
            let name_obj: *mut NSString = msg_send![dict, objectForKey: ns_string!("kCGWindowName")];
            let name = if name_obj.is_null() { None } else { Some((*name_obj).to_string()) };
            let layer_obj: *mut AnyObject = msg_send![dict, objectForKey: ns_string!("kCGWindowLayer")];
            let layer: i32 = if layer_obj.is_null() { 0 } else { msg_send![layer_obj, intValue] };
            let alpha_obj: *mut AnyObject = msg_send![dict, objectForKey: ns_string!("kCGWindowAlpha")];
            let alpha: f64 = if alpha_obj.is_null() { 1.0 } else { msg_send![alpha_obj, doubleValue] };
            let bounds_obj: *mut AnyObject = msg_send![dict, objectForKey: ns_string!("kCGWindowBounds")];
            if bounds_obj.is_null() {
                continue;
            }
            let get_f64 = |k: &NSString| -> f64 {
                let n: *mut AnyObject = msg_send![bounds_obj, objectForKey: k];
                if n.is_null() { 0.0 } else { msg_send![n, doubleValue] }
            };
            windows.push(PresentationWindowInfo {
                owner,
                name,
                layer,
                alpha,
                x: get_f64(ns_string!("X")),
                y: get_f64(ns_string!("Y")),
                w: get_f64(ns_string!("Width")),
                h: get_f64(ns_string!("Height")),
            });
        }
        CFRelease(list.cast());
        detect_fullscreen_presentation_windows(&windows, &displays)
    })
}

#[cfg(target_os = "windows")]
fn probe_windows_quns() -> (bool, bool, bool) {
    use windows::Win32::UI::Shell::{
        SHQueryUserNotificationState, QUNS_BUSY, QUNS_PRESENTATION_MODE, QUNS_QUIET_TIME,
        QUNS_RUNNING_D3D_FULL_SCREEN,
    };
    let state = unsafe { SHQueryUserNotificationState() };
    let Ok(state) = state else { return (false, false, false) };
    let presentation = state == QUNS_PRESENTATION_MODE || state == QUNS_RUNNING_D3D_FULL_SCREEN;
    let sharing = state == QUNS_BUSY;
    let focus = state == QUNS_QUIET_TIME;
    (sharing, presentation, focus)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evaluates_priority_reasons() {
        let all = ProtectionState::evaluate(true, true, true, true, true);
        assert_eq!(all.reason, "正在共享屏幕或录屏");

        let m = ProtectionState::evaluate(true, true, false, true, true);
        assert!(m.active);
        assert_eq!(m.reason, "手动开启了「开会中」");

        let s = ProtectionState::evaluate(false, false, true, false, false);
        assert!(s.active);
        assert_eq!(s.reason, "正在共享屏幕或录屏");

        let p = ProtectionState::evaluate(false, false, false, false, true);
        assert!(p.active);
        assert_eq!(p.reason, "正在全屏演示");

        let f = ProtectionState::evaluate(false, false, false, true, false);
        assert!(f.active);
        assert_eq!(f.reason, "系统专注模式已开启");

        let clear = ProtectionState::evaluate(false, false, false, false, false);
        assert!(!clear.active);
        assert!(clear.reason.is_empty());
    }

    #[test]
    fn parses_macos_focus_assertions() {
        assert!(!parse_macos_focus_assertions("{}"));
        assert!(!parse_macos_focus_assertions(r#"{"data":[{"storeAssertionRecords":[]}]}"#));
        assert!(parse_macos_focus_assertions(
            r#"{"data":[{"storeAssertionRecords":[{"assertionDetails":{"assertionModeIdentifier":"com.apple.donotdisturb.mode.default"}}]}]}"#
        ));
    }

    #[test]
    fn detects_sharing_processes() {
        assert!(detect_screen_sharing_in_procs("/System/Library/CoreServices/ScreenSharingAgent\n"));
        assert!(detect_screen_sharing_in_procs("/Applications/OBS.app/Contents/MacOS/OBS\n"));
        assert!(!detect_screen_sharing_in_procs("/Applications/Feishu.app/Contents/MacOS/Feishu\n"));
    }

    #[test]
    fn always_running_system_daemons_are_not_sharing() {
        // 没投屏的 Mac 上 `ps -axo comm=` 的真实输出
        assert!(!detect_screen_sharing_in_procs(
            "/usr/libexec/AirPlayXPCHelper\n\
             /System/Library/CoreServices/AirPlayUIAgent.app/Contents/MacOS/AirPlayUIAgent\n\
             /System/Library/CoreServices/AirPlay Receiver.app/Contents/MacOS/AirPlay Receiver\n\
             /System/Library/PrivateFrameworks/RemoteManagement.framework/XPCServices/ScreenSharingSubscriber.xpc/Contents/MacOS/ScreenSharingSubscriber\n"
        ));
    }

    #[test]
    fn detects_keynote_and_powerpoint_fullscreen_presentations() {
        let display = [DisplayBounds { x: 0.0, y: 0.0, w: 1512.0, h: 982.0 }];
        // 普通编辑窗口（留出菜单栏高度，不覆盖全屏）不误判为放映
        let editor = [PresentationWindowInfo {
            owner: "Keynote".into(),
            name: Some("Q4汇报.key".into()),
            layer: 0,
            alpha: 1.0,
            x: 0.0,
            y: 38.0,
            w: 1512.0,
            h: 944.0,
        }];
        assert!(!detect_fullscreen_presentation_windows(&editor, &display));

        // 同尺寸系统全屏编辑窗口（可读到普通文档标题）不误判为放映
        let fullscreen_edit_ppt = [PresentationWindowInfo {
            owner: "Microsoft PowerPoint".into(),
            name: Some("Q4规划.pptx".into()),
            layer: 0,
            alpha: 1.0,
            x: 0.0,
            y: 0.0,
            w: 1512.0,
            h: 982.0,
        }];
        assert!(!detect_fullscreen_presentation_windows(&fullscreen_edit_ppt, &display));

        // 未授录屏权限时读不到窗口标题（None）：隐私优先，全屏演示软件兜底启用保护
        let ppt_no_title = [PresentationWindowInfo {
            owner: "Microsoft PowerPoint".into(),
            name: None,
            layer: 0,
            alpha: 1.0,
            x: 0.0,
            y: 0.0,
            w: 1512.0,
            h: 982.0,
        }];
        assert!(detect_fullscreen_presentation_windows(&ppt_no_title, &display));

        // 同尺寸 Keynote 全屏放映（高层级覆盖窗口 layer > 0）命中
        let keynote_show = [PresentationWindowInfo {
            owner: "Keynote".into(),
            name: None,
            layer: 1000,
            alpha: 1.0,
            x: 0.0,
            y: 0.0,
            w: 1512.0,
            h: 982.0,
        }];
        assert!(detect_fullscreen_presentation_windows(&keynote_show, &display));

        // 同尺寸 PowerPoint 普通层放映窗口（标题明确为幻灯片放映）命中
        let ppt_show = [PresentationWindowInfo {
            owner: "Microsoft PowerPoint".into(),
            name: Some("PowerPoint 幻灯片放映 - [Q4规划.pptx]".into()),
            layer: 0,
            alpha: 1.0,
            x: 0.0,
            y: 0.0,
            w: 1512.0,
            h: 982.0,
        }];
        assert!(detect_fullscreen_presentation_windows(&ppt_show, &display));

        // 浏览器全屏不是演示工具，不误判
        let browser = [PresentationWindowInfo {
            owner: "Microsoft Edge".into(),
            name: Some("Slide Show".into()),
            layer: 1000,
            alpha: 1.0,
            x: 0.0,
            y: 0.0,
            w: 1512.0,
            h: 982.0,
        }];
        assert!(!detect_fullscreen_presentation_windows(&browser, &display));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_process_snapshot_does_not_truncate_current_process() {
        let snap = snapshot_macos_process_paths();
        let exe = std::env::current_exe().expect("current exe");
        let name = exe.file_name().and_then(|s| s.to_str()).expect("exe name");
        assert!(
            snap.lines().any(|line| line.contains(name)),
            "process snapshot should include current test binary ({name}), got {} lines",
            snap.lines().count()
        );
    }

    /// 在没投屏、没开专注的真机上手动跑：cargo test live_probe -- --ignored --nocapture
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore]
    fn live_probe_on_idle_mac_is_clear() {
        let state = probe_system_protection(false, false);
        println!("{state:?}");
        assert!(!state.active);
    }
}
