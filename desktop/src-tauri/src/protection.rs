//! 防投屏 / 通话 / 全屏演示 / 系统专注模式 / 手动开会保护态检测。
//!
//! 当任一保护态命中时，桌面端自动拦截加急的正中央强弹与外放咳嗽声，
//! 改为收进顶部灵动岛亮红点隐藏正文，并在退出保护态后立刻补弹正中央。

use serde::Serialize;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct ProtectionState {
    pub active: bool,
    pub reason: String,
    pub manual_meeting: bool,
    pub dnd_active: bool,
    pub screen_sharing: bool,
    pub in_call: bool,
    pub focus_mode: bool,
    pub fullscreen_presentation: bool,
}

impl ProtectionState {
    pub fn evaluate(
        manual_meeting: bool,
        dnd_active: bool,
        screen_sharing: bool,
        in_call: bool,
        focus_mode: bool,
        fullscreen_presentation: bool,
    ) -> Self {
        // 投屏排最前：勿扰或开会中又开始投屏时原因要变，已点开的催办才会重新收起。
        let reason = if screen_sharing {
            crate::i18n::t("poke.sharing")
        } else if in_call {
            crate::i18n::t("poke.call")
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
            in_call,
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

// ---- Windows：全屏、专注和「在会议里共享」----

/// Windows 上露着的一个窗口：是哪个程序的（完整路径，小写）、程序什么时候启动的（FILETIME，和下面的截屏记录是同一种钟；
/// 读不到记 0）、窗口类名、标题、宽高。
#[cfg(any(target_os = "windows", test))]
#[derive(Debug, Clone, Default, PartialEq)]
pub struct OpenWindow {
    pub exe: String,
    pub started: u64,
    pub class: String,
    pub title: String,
    pub w: i32,
    pub h: i32,
}

/// 系统记下的「哪个程序在截取屏幕」（设置 › 隐私 › 屏幕截图和录屏，和麦克风、摄像头的记录放在一起）。`app` 是记录的键名：
/// 普通程序是完整路径、分隔符换成 #；商店应用是「名字_发布者」。
#[cfg(any(target_os = "windows", test))]
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CaptureRecord {
    pub app: String,
    pub start: Option<u64>,
    pub stop: Option<u64>,
}

/// 常见的会议软件：Zoom、腾讯会议（国际版 VooV）、飞书（国际版 Lark）、钉钉、企业微信、Teams 新旧两版。
#[cfg(any(target_os = "windows", test))]
const MEETING_APPS: [&str; 9] = [
    "zoom.exe", "wemeetapp.exe", "voovmeetingapp.exe", "feishu.exe", "lark.exe", "dingtalk.exe", "wxwork.exe", "ms-teams.exe", "teams.exe",
];

#[cfg(any(target_os = "windows", test))]
pub fn is_meeting_app(exe: &str) -> bool {
    MEETING_APPS.contains(&exe.rsplit('\\').next().unwrap_or_default())
}

/// 会议软件共享时露出来的那条横条：Zoom 收成一条的悬浮工具条、Teams 的「Sharing control bar」、标题里写着正在共享或停止共享的窄条。
/// Zoom 那条在会议里没共享时可能也会露出来；分不清就当在共享，宁可散会后再弹。
/// 要窄条才算：聊天窗、文档窗的标题里也可能有「共享」两个字，看别人共享时的大窗口也不是本人在共享。
#[cfg(any(target_os = "windows", test))]
fn is_share_bar(window: &OpenWindow) -> bool {
    const WORDS: [&str; 7] = ["sharing control bar", "is sharing", "stop shar", "正在共享", "停止共享", "结束共享", "共享控制"];
    let bar = window.h > 0 && window.h <= 400 && window.w >= window.h * 2;
    let title = window.title.to_lowercase();
    window.class.eq_ignore_ascii_case("ZPFloatToolbarClass") || (bar && WORDS.iter().any(|word| title.contains(word)))
}

/// 这条截屏记录是不是这个程序此刻这次启动留下的。软件崩溃时系统来不及写「停了」，记录会一直停在「正在截」：
/// 比程序这次启动还早的就是残留，不算。
#[cfg(any(target_os = "windows", test))]
fn captured_by(record: &CaptureRecord, window: &OpenWindow) -> bool {
    if record.start.is_none_or(|start| start < window.started) {
        return false;
    }
    let app = record.app.to_lowercase();
    match app.rsplit_once('#') {
        // 截屏的常是同一个文件夹里的另一个程序（Zoom 的 CptHost.exe），所以认文件夹。
        Some((folder, _)) => window.exe.rsplit_once('\\').is_some_and(|(at, _)| at == folder.replace('#', "\\")),
        None => app.rsplit_once('_').is_some_and(|(name, publisher)| window.exe.contains(&format!("\\{name}_")) && window.exe.contains(&format!("__{publisher}\\"))),
    }
}

/// 从 Windows 看到的三件事：在共享屏幕（或会议里的一个窗口）、有程序占满全屏、系统的专注时段。
/// `user_state` 是 `SHQueryUserNotificationState` 的回答：2 有程序占满全屏、3 全屏游戏、4 演示模式、6 专注时段。
/// 占满全屏只说明在看视频、玩游戏或放映，不说明在共享；共享只认会议软件：软件只是开着、没在共享的不算，
/// 不然常驻的飞书、钉钉会让加急一次也弹不出来。
#[cfg(any(target_os = "windows", test))]
fn windows_state(user_state: i32, windows: &[OpenWindow], captures: &[CaptureRecord]) -> (bool, bool, bool) {
    let meeting: Vec<&OpenWindow> = windows.iter().filter(|window| is_meeting_app(&window.exe)).collect();
    let sharing = meeting.iter().any(|window| is_share_bar(window))
        || captures.iter().any(|record| capture_record_is_active(record.start, record.stop) && meeting.iter().any(|window| captured_by(record, window)));
    (sharing, matches!(user_state, 2..=4), user_state == 6)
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
        return ProtectionState::evaluate(manual_meeting, dnd_active, sharing, call::probe(), focus, presentation);
    }
    #[cfg(target_os = "windows")]
    {
        let (sharing, presentation, focus) = windows_state(user_notification_state(), &meeting_windows(), &call::screen_captures());
        return ProtectionState::evaluate(manual_meeting, dnd_active, sharing, call::probe(), focus, presentation);
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        ProtectionState::evaluate(manual_meeting, dnd_active, false, false, false, false)
    }
}

// 属性缺失、枚举受限或单个设备刚断开，都不能当成正在通话。
fn capture_is_active(microphone: Option<bool>, camera: Option<bool>) -> bool {
    microphone == Some(true) || camera == Some(true)
}

#[cfg(any(target_os = "windows", test))]
fn capture_record_is_active(start: Option<u64>, stop: Option<u64>) -> bool {
    start.is_some_and(|time| time > 0) && stop == Some(0)
}

#[cfg(target_os = "macos")]
mod call {
    use std::{ffi::c_void, mem::size_of, ptr::null};

    const fn fourcc(value: &[u8; 4]) -> u32 {
        u32::from_be_bytes(*value)
    }
    const SYSTEM: u32 = 1;
    const GLOBAL: u32 = fourcc(b"glob");
    const INPUT: u32 = fourcc(b"inpt");
    const OUTPUT: u32 = fourcc(b"outp");
    const DEVICES: u32 = fourcc(b"dev#");
    const STREAMS: u32 = fourcc(b"stm#");
    const RUNNING_SOMEWHERE: u32 = fourcc(b"gone");

    #[repr(C)]
    struct Address {
        selector: u32,
        scope: u32,
        element: u32,
    }

    #[link(name = "CoreAudio", kind = "framework")]
    extern "C" {
        fn AudioObjectGetPropertyDataSize(
            object: u32, address: &Address, qualifier_size: u32, qualifier: *const c_void,
            size: &mut u32,
        ) -> i32;
        fn AudioObjectGetPropertyData(
            object: u32, address: &Address, qualifier_size: u32, qualifier: *const c_void,
            size: &mut u32, data: *mut c_void,
        ) -> i32;
    }

    #[link(name = "CoreMediaIO", kind = "framework")]
    extern "C" {
        fn CMIOObjectGetPropertyDataSize(
            object: u32, address: &Address, qualifier_size: u32, qualifier: *const c_void,
            size: &mut u32,
        ) -> i32;
        fn CMIOObjectGetPropertyData(
            object: u32, address: &Address, qualifier_size: u32, qualifier: *const c_void,
            size: u32, used: &mut u32, data: *mut c_void,
        ) -> i32;
    }

    fn audio_size(object: u32, selector: u32, scope: u32) -> Option<u32> {
        let address = Address { selector, scope, element: 0 };
        let mut size = 0;
        (unsafe { AudioObjectGetPropertyDataSize(object, &address, 0, null(), &mut size) } == 0)
            .then_some(size)
    }

    fn audio_value(object: u32, selector: u32) -> Option<u32> {
        let address = Address { selector, scope: GLOBAL, element: 0 };
        let mut value = 0u32;
        let mut size = size_of::<u32>() as u32;
        let rc = unsafe {
            AudioObjectGetPropertyData(object, &address, 0, null(), &mut size, (&mut value as *mut u32).cast())
        };
        (rc == 0 && size as usize == size_of::<u32>()).then_some(value)
    }

    fn read_ids(size: u32, read: impl FnOnce(&mut u32, *mut c_void) -> i32) -> Option<Vec<u32>> {
        let unit = size_of::<u32>();
        let bytes = size as usize;
        if bytes % unit != 0 || bytes > 65_536 {
            return None;
        }
        let mut ids = vec![0u32; bytes / unit];
        if size != 0 {
            let mut used = size;
            if read(&mut used, ids.as_mut_ptr().cast()) != 0 || used > size || used as usize % unit != 0 {
                return None;
            }
            ids.truncate(used as usize / unit);
        }
        Some(ids)
    }

    fn audio_ids(selector: u32) -> Option<Vec<u32>> {
        let address = Address { selector, scope: GLOBAL, element: 0 };
        read_ids(audio_size(SYSTEM, selector, GLOBAL)?, |size, data| unsafe {
            AudioObjectGetPropertyData(SYSTEM, &address, 0, null(), size, data)
        })
    }

    fn microphone() -> Option<bool> {
        let devices = audio_ids(DEVICES)?;
        if devices.is_empty() { return None; }
        let inputs = devices.into_iter().filter(|&device| {
            audio_size(device, STREAMS, INPUT).is_some_and(|size| size > 0)
                && audio_value(device, RUNNING_SOMEWHERE) == Some(1)
        }).collect::<Vec<_>>();
        if inputs.is_empty() {
            return Some(false);
        }
        // 双向设备的 gone 也会因播放声音而置位。支持进程属性时只认其他进程的输入流，
        // 也因此不会把搭子自己的录音判作通话。旧系统只信明确没有输出流的设备。
        if let Some(processes) = audio_ids(fourcc(b"prs#")).filter(|ids| !ids.is_empty()) {
            return Some(processes.into_iter().any(|process| {
                audio_value(process, fourcc(b"piri")) == Some(1)
                    && audio_value(process, fourcc(b"ppid"))
                        .is_some_and(|pid| pid > 0 && pid != std::process::id())
            }));
        }
        Some(inputs.into_iter().any(|device| audio_size(device, STREAMS, OUTPUT) == Some(0)))
    }

    fn camera() -> Option<bool> {
        let address = Address { selector: DEVICES, scope: GLOBAL, element: 0 };
        let mut size = 0;
        if unsafe { CMIOObjectGetPropertyDataSize(SYSTEM, &address, 0, null(), &mut size) } != 0 {
            return None;
        }
        let devices = read_ids(size, |used, data| unsafe {
            CMIOObjectGetPropertyData(SYSTEM, &address, 0, null(), size, used, data)
        })?;
        if devices.is_empty() { return None; }
        let address = Address { selector: RUNNING_SOMEWHERE, ..address };
        Some(devices.into_iter().any(|device| {
            let mut running = 0u32;
            let mut used = 0;
            let size = size_of::<u32>() as u32;
            let rc = unsafe {
                CMIOObjectGetPropertyData(device, &address, 0, null(), size, &mut used, (&mut running as *mut u32).cast())
            };
            rc == 0 && used == size && running == 1
        }))
    }

    pub(super) fn probe() -> bool {
        let mic = microphone();
        let cam = camera();
        #[cfg(test)]
        println!("CoreAudio input={mic:?}, CoreMediaIO camera={cam:?}");
        super::capture_is_active(mic, cam)
    }
}

#[cfg(target_os = "windows")]
mod call {
    use std::ptr::null_mut;
    use windows_sys::Win32::{
        Foundation::{ERROR_MORE_DATA, ERROR_SUCCESS},
        System::Registry::{
            RegCloseKey, RegEnumKeyExW, RegGetValueW, RegOpenKeyExW, HKEY,
            HKEY_CURRENT_USER, KEY_READ, RRF_RT_REG_QWORD,
        },
    };

    struct Key(HKEY);
    impl Drop for Key {
        fn drop(&mut self) {
            unsafe { RegCloseKey(self.0) };
        }
    }

    impl Key {
        fn open(parent: HKEY, name: &str) -> Option<Self> {
            let name = name.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
            let mut key = null_mut();
            (unsafe { RegOpenKeyExW(parent, name.as_ptr(), 0, KEY_READ, &mut key) } == ERROR_SUCCESS)
                .then(|| Self(key))
        }

        fn qword(&self, subkey: &[u16], name: &str) -> Option<u64> {
            let name = name.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
            let mut value = 0u64;
            let mut size = std::mem::size_of::<u64>() as u32;
            let status = unsafe {
                RegGetValueW(self.0, subkey.as_ptr(), name.as_ptr(), RRF_RT_REG_QWORD,
                    null_mut(), (&mut value as *mut u64).cast(), &mut size)
            };
            (status == ERROR_SUCCESS && size == std::mem::size_of::<u64>() as u32).then_some(value)
        }

        /// The names of the keys under this one, each with the 0 it ends in.
        fn subkeys(&self) -> Vec<Vec<u16>> {
            let mut names = Vec::new();
            for index in 0.. {
                // Registry subkey names are at most 255 characters.
                let mut name = [0u16; 256];
                let mut len = name.len() as u32;
                let status = unsafe {
                    RegEnumKeyExW(self.0, index, name.as_mut_ptr(), &mut len,
                        null_mut(), null_mut(), null_mut(), null_mut())
                };
                if status == ERROR_MORE_DATA {
                    continue;
                }
                if status != ERROR_SUCCESS {
                    break;
                }
                names.push(name[..=len as usize].to_vec());
            }
            names
        }

        fn any_active(&self, own_exe: Option<&str>) -> bool {
            self.subkeys().iter().any(|subkey| {
                !own_exe.is_some_and(|exe| exe == key_name(subkey).to_lowercase())
                    && super::capture_record_is_active(
                        self.qword(subkey, "LastUsedTimeStart"),
                        self.qword(subkey, "LastUsedTimeStop"),
                    )
            })
        }

        fn records(&self) -> Vec<super::CaptureRecord> {
            self.subkeys().iter().map(|subkey| super::CaptureRecord {
                app: key_name(subkey),
                start: self.qword(subkey, "LastUsedTimeStart"),
                stop: self.qword(subkey, "LastUsedTimeStop"),
            }).collect()
        }
    }

    fn key_name(subkey: &[u16]) -> String {
        String::from_utf16_lossy(&subkey[..subkey.len() - 1])
    }

    fn consent_store(name: &str) -> Option<Key> {
        Key::open(HKEY_CURRENT_USER, &format!(
            r"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\{name}"
        ))
    }

    /// Which programs the system has down as capturing the screen: the whole of it or one window (Windows 10 1903
    /// and later; the second name is that of a capture without the yellow border).
    pub(super) fn screen_captures() -> Vec<super::CaptureRecord> {
        let mut found = Vec::new();
        for name in ["graphicsCaptureProgrammatic", "graphicsCaptureWithoutBorder"] {
            let Some(root) = consent_store(name) else { continue };
            found.extend(root.records());
            if let Some(unpackaged) = Key::open(root.0, "NonPackaged") { found.extend(unpackaged.records()); }
        }
        found
    }

    fn capability(name: &str, own_exe: Option<&str>) -> Option<bool> {
        let root = consent_store(name)?;
        // 包装应用直接在能力项下，普通桌面程序在 NonPackaged 下，键名的路径分隔符为 #。
        Some(root.any_active(None)
            || Key::open(root.0, "NonPackaged").is_some_and(|key| key.any_active(own_exe)))
    }

    pub(super) fn probe() -> bool {
        let own_exe = std::env::current_exe().ok().map(|path| {
            path.to_string_lossy()
                .trim_start_matches(r"\\?\").replace('\\', "#").to_lowercase()
        });
        super::capture_is_active(
            capability("microphone", own_exe.as_deref()),
            capability("webcam", own_exe.as_deref()),
        )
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

/// 系统此刻愿不愿意被打扰（`windows_state` 里的 `user_state`）。问不到时按 5「可以打扰」。
#[cfg(target_os = "windows")]
fn user_notification_state() -> i32 {
    use windows::Win32::UI::Shell::{
        SHQueryUserNotificationState, QUNS_ACCEPTS_NOTIFICATIONS, QUNS_BUSY, QUNS_PRESENTATION_MODE, QUNS_QUIET_TIME,
        QUNS_RUNNING_D3D_FULL_SCREEN,
    };
    // `windows_state` 里写的数就是这几个，对不上就编不过。
    const _: () = assert!(QUNS_BUSY.0 == 2 && QUNS_RUNNING_D3D_FULL_SCREEN.0 == 3 && QUNS_PRESENTATION_MODE.0 == 4 && QUNS_QUIET_TIME.0 == 6);
    unsafe { SHQueryUserNotificationState() }.unwrap_or(QUNS_ACCEPTS_NOTIFICATIONS).0
}

/// 会议软件露在桌面上的窗口。只读窗口的类名、标题、大小和程序路径，不看内容，不弹权限框。
#[cfg(target_os = "windows")]
fn meeting_windows() -> Vec<OpenWindow> {
    use windows::{
        core::{BOOL, PWSTR},
        Win32::{
            Foundation::{CloseHandle, FILETIME, HWND, LPARAM, RECT},
            System::Threading::{GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION},
            UI::WindowsAndMessaging::{EnumWindows, GetClassNameW, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible},
        },
    };
    unsafe extern "system" fn collect(window: HWND, list: LPARAM) -> BOOL {
        if unsafe { IsWindowVisible(window) }.as_bool() {
            unsafe { (*(list.0 as *mut Vec<HWND>)).push(window) };
        }
        true.into()
    }
    // 哪个程序的、什么时候启动的。
    let program = |window: HWND| unsafe {
        let mut pid = 0;
        GetWindowThreadProcessId(window, Some(&mut pid));
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let (mut name, mut length) = ([0u16; 1024], 1024);
        let read = QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, PWSTR(name.as_mut_ptr()), &mut length);
        let (mut created, mut exited, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
        let times = GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user);
        let _ = CloseHandle(process);
        read.ok()?;
        let started = if times.is_ok() { u64::from(created.dwHighDateTime) << 32 | u64::from(created.dwLowDateTime) } else { 0 };
        Some((String::from_utf16_lossy(&name[..length as usize]).to_lowercase(), started))
    };
    let mut handles: Vec<HWND> = Vec::new();
    // 半路报错也用已经列出来的那些。
    let _ = unsafe { EnumWindows(Some(collect), LPARAM(&mut handles as *mut _ as isize)) };
    handles.into_iter().filter_map(|window| {
        let (exe, started) = program(window).filter(|(exe, _)| is_meeting_app(exe))?;
        let (mut class, mut title, mut at) = ([0u16; 256], [0u16; 256], RECT::default());
        let (class_length, title_length) = unsafe {
            let _ = GetWindowRect(window, &mut at);
            (GetClassNameW(window, &mut class), GetWindowTextW(window, &mut title))
        };
        let text = |buffer: &[u16], length: i32| String::from_utf16_lossy(&buffer[..length.max(0) as usize]);
        Some(OpenWindow { exe, started, class: text(&class, class_length), title: text(&title, title_length), w: at.right - at.left, h: at.bottom - at.top })
    }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evaluates_priority_reasons() {
        let all = ProtectionState::evaluate(true, true, true, true, true, true);
        assert_eq!(all.reason, "正在共享屏幕或录屏");

        let m = ProtectionState::evaluate(true, true, false, false, true, true);
        assert!(m.active);
        assert_eq!(m.reason, "手动开启了「开会中」");

        let s = ProtectionState::evaluate(false, false, true, false, false, false);
        assert!(s.active);
        assert_eq!(s.reason, "正在共享屏幕或录屏");

        let p = ProtectionState::evaluate(false, false, false, false, false, true);
        assert!(p.active);
        assert_eq!(p.reason, "正在全屏演示");

        let f = ProtectionState::evaluate(false, false, false, false, true, false);
        assert!(f.active);
        assert_eq!(f.reason, "系统专注模式已开启");

        let clear = ProtectionState::evaluate(false, false, false, false, false, false);
        assert!(!clear.active);
        assert!(clear.reason.is_empty());
    }

    #[test]
    fn call_uses_either_capture_device_and_ranks_after_sharing() {
        assert!(capture_is_active(Some(true), None));
        assert!(capture_is_active(Some(false), Some(true)));
        assert!(!capture_is_active(None, Some(false)));
        assert!(!capture_is_active(None, None));
        let call = ProtectionState::evaluate(true, true, false, true, true, true);
        assert!(call.active && call.in_call);
        assert_eq!(call.reason, crate::i18n::t("poke.call"));
    }

    #[test]
    fn windows_capture_requires_started_and_explicitly_unstopped_record() {
        assert!(capture_record_is_active(Some(123), Some(0)));
        assert!(!capture_record_is_active(Some(123), Some(124)));
        assert!(!capture_record_is_active(Some(123), None));
        assert!(!capture_record_is_active(None, Some(0)));
        assert!(!capture_record_is_active(Some(0), Some(0)));
    }

    const WEMEET: &str = r"c:\program files\tencent\wemeet\3.30\wemeetapp.exe";
    const ZOOM: &str = r"c:\users\li\appdata\roaming\zoom\bin\zoom.exe";
    const TEAMS: &str = r"c:\program files\windowsapps\msteams_25275.2601.4002.2815_x64__8wekyb3d8bbwe\ms-teams.exe";
    fn window(exe: &str, class: &str, title: &str, w: i32, h: i32) -> OpenWindow {
        OpenWindow { exe: exe.into(), started: 1_000, class: class.into(), title: title.into(), w, h }
    }
    fn capture(app: &str, start: u64, stop: u64) -> CaptureRecord {
        CaptureRecord { app: app.into(), start: Some(start), stop: Some(stop) }
    }
    fn why(user_state: i32, windows: &[OpenWindow], captures: &[CaptureRecord]) -> String {
        let (sharing, fullscreen, focus) = windows_state(user_state, windows, captures);
        ProtectionState::evaluate(false, false, sharing, false, focus, fullscreen).reason
    }

    #[test]
    fn windows_full_screen_video_or_game_is_not_sharing() {
        // 5 是「可以打扰」，2、3、4 是占满全屏（浏览器全屏看视频、全屏游戏、演示模式），6 是专注时段。
        assert_eq!(why(5, &[], &[]), "");
        for full in [2, 3, 4] { assert_eq!(why(full, &[], &[]), "正在全屏演示", "{full}"); }
        assert_eq!(why(6, &[], &[]), "系统专注模式已开启");
        // 边开着飞书边全屏看视频，也不是共享。
        assert_eq!(why(2, &[window(r"c:\feishu\feishu.exe", "Chrome_WidgetWin_1", "飞书", 1200, 800)], &[]), "正在全屏演示");
    }

    #[test]
    fn windows_sharing_one_window_in_a_meeting_is_sharing() {
        // 腾讯会议正在截一个窗口（系统的记录里「停」是 0），麦克风静音、没有程序占满全屏。
        let wemeet = [window(WEMEET, "TXGuiFoundation", "腾讯会议", 1100, 700)];
        assert_eq!(why(5, &wemeet, &[capture(r"C:#Program Files#Tencent#WeMeet#3.30#wemeetapp.exe", 2_000, 0)]), "正在共享屏幕或录屏");
        // Zoom 截屏的是同一个文件夹里的另一个程序；新版 Teams 是商店应用，键名是「名字_发布者」。
        assert_eq!(why(5, &[window(ZOOM, "ZPContentViewWndClass", "Zoom Meeting", 1100, 700)], &[capture(r"C:#Users#li#AppData#Roaming#Zoom#bin#CptHost.exe", 2_000, 0)]), "正在共享屏幕或录屏");
        assert_eq!(why(5, &[window(TEAMS, "TeamsWebView", "周会 | Microsoft Teams", 1100, 700)], &[capture("MSTeams_8wekyb3d8bbwe", 2_000, 0)]), "正在共享屏幕或录屏");
        // 没有截屏记录时，靠共享才有的那条横条。
        for bar in [window(ZOOM, "ZPFloatToolbarClass", "", 700, 90), window(TEAMS, "TeamsWebView", "Sharing control bar | Microsoft Teams", 1920, 60), window(WEMEET, "x", "您正在共享屏幕", 500, 48)] {
            assert_eq!(why(5, &[bar.clone()], &[]), "正在共享屏幕或录屏", "{bar:?}");
        }
        // 一边共享一边占满全屏放映：先说共享，已经点开的加急才会重新收起来。
        assert_eq!(why(2, &wemeet, &[capture(r"C:#Program Files#Tencent#WeMeet#3.30#wemeetapp.exe", 2_000, 0)]), "正在共享屏幕或录屏");
    }

    #[test]
    fn windows_a_meeting_app_that_is_only_open_does_not_hold_urgent_back() {
        let open = [
            window(WEMEET, "TXGuiFoundation", "腾讯会议", 1100, 700),
            window(r"c:\feishu\feishu.exe", "Chrome_WidgetWin_1", "共享控制方案 - 飞书文档", 1400, 900),
            window(r"c:\program files\dingtalk\dingtalk.exe", "StandardFrame", "张三正在共享屏幕", 1600, 900),
        ];
        assert_eq!(why(5, &open, &[]), "");
        // 共享已经结束；软件上次崩溃留下的「正在截」（比这次启动还早）；软件根本没开着；别的程序在截屏。
        let key = r"C:#Program Files#Tencent#WeMeet#3.30#wemeetapp.exe";
        assert_eq!(why(5, &open, &[capture(key, 2_000, 3_000)]), "");
        assert_eq!(why(5, &open, &[capture(key, 900, 0)]), "");
        assert_eq!(why(5, &[], &[capture(key, 2_000, 0)]), "");
        assert_eq!(why(5, &open, &[capture(r"C:#Tools#HdrTray#tray.exe", 2_000, 0), capture("Microsoft.ScreenSketch_8wekyb3d8bbwe", 2_000, 0)]), "");
        // 别的程序也有写着「停止共享」的窄条（浏览器扩展、远程桌面）：不是会议软件，不算。
        assert_eq!(why(5, &[window(r"c:\tools\other.exe", "x", "停止共享", 400, 40)], &[]), "");
        // 程序什么时候启动的读不到：认不准就当在共享，宁可晚弹，也不当着开会的人弹出「谁在加急找你」。
        assert_eq!(why(5, &[OpenWindow { started: 0, ..open[0].clone() }], &[capture(key, 900, 0)]), "正在共享屏幕或录屏");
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
