mod dispatch;
use dispatch::{DispatchItem, DispatchResult};
mod i18n;
mod appearance;
mod boot;
mod codex_item;
mod island;
mod panel;
#[cfg(target_os = "macos")]
mod mac_relaunch;
#[cfg(target_os = "macos")]
mod mac_island;
mod recording;
mod protection;
mod sound;
mod strong_poke;

mod update;
mod wake;
mod wake_runtime;
use wake_runtime::{Awaited, DutyResult, Handoff, Runtime, WakeStatus};
use std::{
    fs,
    path::Path,
    process::Command,
    sync::{atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering}, Condvar, Mutex, OnceLock},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, Webview, WebviewBuilder},
    window::{Color, WindowBuilder},
    AppHandle, Manager, PhysicalPosition, UserAttentionType, WebviewUrl, WindowEvent,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_updater::UpdaterExt;
#[cfg(windows)]
use windows_core::Interface;

mod server;


static PANEL_URL: OnceLock<url::Url> = OnceLock::new();
static ISLAND_WAKE: OnceLock<(Mutex<(u64, u8)>, Condvar)> = OnceLock::new();
static POKE_WAKE: OnceLock<(Mutex<u64>, Condvar)> = OnceLock::new();
static UPDATE_WAKE: OnceLock<(Mutex<u64>, Condvar)> = OnceLock::new();

fn island_wake_pair() -> &'static (Mutex<(u64, u8)>, Condvar) {
    ISLAND_WAKE.get_or_init(|| (Mutex::new((0, 3)), Condvar::new()))
}

pub(crate) fn wake_island_worker(rescan_topology: bool) {
    let (lock, cv) = island_wake_pair();
    if let Ok(mut st) = lock.lock() {
        st.0 = st.0.wrapping_add(1);
        if rescan_topology {
            st.1 = st.1.max(3);
        }
        cv.notify_all();
    }
}

fn wake_poke_worker() {
    let (lock, cv) = POKE_WAKE.get_or_init(|| (Mutex::new(0), Condvar::new()));
    if let Ok(mut seq) = lock.lock() {
        *seq = seq.wrapping_add(1);
        cv.notify_all();
    }
}

#[allow(dead_code)]
fn wake_update_worker() {
    let (lock, cv) = UPDATE_WAKE.get_or_init(|| (Mutex::new(0), Condvar::new()));
    if let Ok(mut seq) = lock.lock() {
        *seq = seq.wrapping_add(1);
        cv.notify_all();
    }
}

pub(crate) fn notify_island(app: &AppHandle) {
    if let Some(bar) = app.get_webview_window("island") {
        if bar.is_visible().unwrap_or(false) {
            let _ = bar.eval("window.__islandRefresh&&window.__islandRefresh()");
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn on_system_wake(app: &AppHandle) {
    wake_island_worker(true);
    wake_poke_worker();
    wake_update_worker();

    if let Some(rt) = app.try_state::<Runtime>() {
        rt.wake_loop();
    }
}
fn panel_url() -> &'static url::Url { PANEL_URL.get().expect("panel initialized in setup") }

const CHROME_HEIGHT: f64 = 32.0;
/// The strip under the top bar that says a new version is ready; the page moves down by as much while it shows.
const UPDATE_BAR_HEIGHT: f64 = 40.0;
static UPDATE_BAR_UP: AtomicBool = AtomicBool::new(false);
static ALLOW_EXIT: AtomicBool = AtomicBool::new(false);
/// The page in the main view has the 客户端 tab of its own 设置 (it said so: panel_settings_ready), so the client's
/// 设置 buttons open it there. False again whenever the main view starts loading another page.
static PANEL_SETTINGS: AtomicBool = AtomicBool::new(false);
static WIPING: AtomicBool = AtomicBool::new(false);
static THEME_SEED: AtomicBool = AtomicBool::new(false);
static BLANK_LOADED: Mutex<Option<std::sync::mpsc::Sender<()>>> = Mutex::new(None);
static FLIGHT_GEN: AtomicU64 = AtomicU64::new(1);
fn bump_flight_gen() -> u64 { FLIGHT_GEN.fetch_add(1, Ordering::SeqCst) + 1 }
fn current_flight_gen() -> u64 { FLIGHT_GEN.load(Ordering::SeqCst) }

/// The floating bar's window as the shell keeps track of it. The window never changes size; the bar changes shape
struct IslandFlight {
    id: u64,
    pos_pt: (f64, f64),
    vel_pt: (f64, f64),
    target_pt: (f64, f64),
    target_key: Option<String>,
    target_slot: Option<island::TopCutout>,
    clamp_min_y: Option<f64>,
    dock_on_arrive: bool,
    land_notified: bool,
    started_at: Instant,
    last_step: Instant,
}

/// inside it, and only the bar takes the mouse.
struct IslandRt {
    /// Where the bar is inside the window, as its page last said (logical pixels).
    hit: (f64, f64, f64, f64),
    /// The page's own width in its own pixels, when it said so with `hit`. The window's real width over this is
    /// how many physical pixels a pixel of `hit` is; the window's scale is used without it.
    hit_view_w: Option<f64>,
    /// 老刘海顶部精确命中模式下，下展内容的逻辑范围（为空表示仅顶部收起条可交互）。
    notch_drop: Option<(f64, f64, f64, f64)>,
    /// 是否使用老刘海分段无外扩命中。
    strict_hit: bool,
    /// The mouse is on the bar (so the window takes it); elsewhere it goes through to what is behind.
    over: bool,
    /// The bar is the small pill doing nothing: only then is it told where the mouse is, for its eyes.
    idle: bool,
    told_cursor: (i32, i32),
    /// The bar stands on the bottom of the window and grows upwards (it is in the lower half of the screen).
    up: bool,
    last_pos: (i32, i32),
    moved_at: Option<Instant>,
    /// A change of direction waiting for the page to hide the bar for the moment the window jumps.
    pending: Option<((i32, i32), bool)>,
    /// 当前是否处于顶部固定态（全系 Mac 默认 true；仅右键解锁后为 false）。
    docked: bool,
    /// 锁定态下被鼠标临时拖离顶部或飞回途中（尚未着陆展开）时为 true，供前端收窄成小机器人。
    drag_away: bool,
    /// 当前机器是否存在可用的顶部停靠槽（所有 Mac 为 true，Windows 为 false）。
    notch_available: bool,
    /// 顶部物理挖孔逻辑宽度（pt；无挖孔屏为 0）。
    notch_width: f64,
    /// 顶部停靠样式："" | "island" | "notch" | "menubar"。
    notch_style: &'static str,
    /// 顶部安全区逻辑高度（pt；无挖孔屏为 0）。
    notch_safe_top: f64,
    /// 所在屏幕菜单栏逻辑高度（pt）。
    notch_menu_bar: f64,
    /// 菜单栏左右可用半宽上限（pt）。
    notch_max_half_w: f64,
    /// 最近一次收到前端显式发起拖拽的时间，用于区分用户手动拖拽与系统搬窗。
    user_drag_at: Option<Instant>,
    /// 当前正在进行的 120Hz 原生窗口弹簧飞行状态（松手回吸 / 右键飞回 / 解锁滑落）。
    flight: Option<IslandFlight>,
    /// 从下半屏（up=true）起飞前等待页面隐身翻转完成再同步搬窗起飞的待执行飞行。
    pending_fly: Option<IslandFlight>,
}
static ISLAND: Mutex<IslandRt> = Mutex::new(IslandRt { hit: (0., 0., 0., 0.), hit_view_w: None, notch_drop: None, strict_hit: false, over: false, idle: false, told_cursor: (i32::MIN, i32::MIN), up: false, last_pos: (i32::MIN, i32::MIN), moved_at: None, pending: None, docked: false, drag_away: false, notch_available: false, notch_width: 0., notch_style: "", notch_safe_top: 0., notch_menu_bar: 0., notch_max_half_w: 0., user_drag_at: None, flight: None, pending_fly: None });
/// `DAZI_SELFTEST=1`: a copy started only to be checked by a script. Its windows are kept off the screen, it
/// never takes the focus, and it shows no system notification and asks for no attention (it writes a line to its
/// log instead), so it does not get in the way of whoever is using the computer.
/// `DAZI_SELFTEST_ISLAND=x,y` puts the floating bar's pill at that point instead (physical pixels); `x,y,up`
/// also makes it grow upwards, as it does in the lower half of a screen.
/// Such a copy counts as an application of its own (see `run`): starting the real client does not end it, and it
/// is not ended as "a second start" of the real client. Two such copies with the same `DAZI_SELFTEST_INSTANCE`
/// (or both without) are one application to each other, which is how "only one running copy" is checked.
fn selftest() -> bool { std::env::var("DAZI_SELFTEST").as_deref() == Ok("1") }
const OFF_SCREEN: i32 = -30000;
fn selftest_island() -> ((i32, i32), bool) {
    std::env::var("DAZI_SELFTEST_ISLAND").ok().and_then(|text| {
        let mut parts = text.split(',').map(str::trim);
        let at = (parts.next()?.parse().ok()?, parts.next()?.parse().ok()?);
        Some((at, parts.next() == Some("up")))
    }).unwrap_or(((OFF_SCREEN, OFF_SCREEN), false))
}
/// `DAZI_SELFTEST_ACTS=all` (or names with commas between: `plane,paw`), in a copy under test only: the floating
/// bar shows its small idle acts one after another and round again, so that they can be looked at on a real
/// screen without waiting for each to come by itself. The real client never says this to the page.
fn selftest_acts() -> Option<String> {
    if !selftest() { return None }
    std::env::var("DAZI_SELFTEST_ACTS").ok().filter(|text| !text.is_empty() && text.len() <= 400 && text.chars().all(|c| c.is_ascii_lowercase() || c == ','))
}
/// What is known about updates, and the package that is ready (kept so that 重启更新 installs exactly that one).
#[derive(Default)]
struct Updates {
    view: Mutex<update::View>,
    /// A newer version, downloaded and its signature checked: waiting for the person to press 重启更新.
    ready: Mutex<Option<(tauri_plugin_updater::Update, Vec<u8>)>>,
    /// A look of the client's own failed: the next one comes sooner than the usual interval.
    retry_soon: AtomicBool,
}
fn set_update(app: &AppHandle, next: update::View) {
    let ready = next.status == "ready";
    if let Ok(mut view) = app.state::<Updates>().view.lock() { *view = next; }
    if let Some(frame) = app.get_webview("chrome") { let _ = frame.eval("window.dispatchEvent(new Event('shell-update'))"); }
    // The floating bar says it once too (it asks again at once instead of waiting for its next look).
    if ready { if let Some(bar) = app.get_webview_window("island") { let _ = bar.eval("window.__islandRefresh&&window.__islandRefresh()"); } }
}
fn update_view(app: &AppHandle) -> update::View {
    app.state::<Updates>().view.lock().map(|v| v.clone()).unwrap_or_default()
}
/// What is shown while a package is ready and nothing else is going on; none when no package is.
fn ready_view(app: &AppHandle) -> Option<update::View> {
    app.state::<Updates>().ready.lock().ok()?.as_ref().map(|(offer, _)| update::View::ready(&offer.version, offer.body.as_deref()))
}
/// One line in the client's own update log (in its data folder): what it did by itself, and what went wrong.
fn update_log(app: &AppHandle, line: &str) {
    eprintln!("[dazi-desktop] 更新：{line}");
    let Some(path) = server::instance(app).map(|dir| dir.join("update-log.txt")) else { return };
    if let Some(parent) = path.parent() { let _ = fs::create_dir_all(parent); }
    // Kept short: started afresh once it has grown past a few hundred lines' worth.
    if fs::metadata(&path).is_ok_and(|m| m.len() > 64 * 1024) { let _ = fs::remove_file(&path); }
    use std::io::Write;
    if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(&path) { let _ = writeln!(file, "{} {line}", unix_now()); }
}
fn update_cache_dir(app: &AppHandle) -> Option<std::path::PathBuf> { data_dir(app).map(|dir| dir.join("update-cache")) }
/// How the updater talks to the server, for the look and for the download alike: it gives up on a server it
/// cannot reach or that stops answering, and it follows a redirect only to where the package is kept.
fn update_client(client: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    client.connect_timeout(update::CONNECT_TIMEOUT).read_timeout(update::STALL_TIMEOUT).redirect(reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= update::MAX_REDIRECTS { return attempt.error(update::TOO_MANY_REDIRECTS) }
        if update::channel().is_some_and(|c| c.redirect_allowed(attempt.url())) { attempt.follow() } else { attempt.error(update::REDIRECT_REFUSED) }
    }))
}
fn updater(app: &AppHandle) -> Result<tauri_plugin_updater::Updater, String> {
    let channel = update::channel().ok_or(crate::i18n::t("update.disabled"))?;
    app.updater_builder().endpoints(vec![channel.endpoint.clone()]).map_err(|e| e.to_string())?
        .timeout(update::CHECK_TIMEOUT).configure_client(update_client).build().map_err(|e| e.to_string())
}
/// A look or a download failed. One the person asked for says why, where they asked. One the client made by
/// itself says nothing: it is written to the log and tried again sooner than the usual interval.
fn update_failed(app: &AppHandle, manual: bool, what: &str, why: impl std::fmt::Display) {
    update_log(app, &crate::i18n::render("update.reason", &[("what", &what), ("why", &why)]));
    let base = ready_view(app).unwrap_or_default();
    if manual { return set_update(app, base.failed(what, why)) }
    app.state::<Updates>().retry_soon.store(true, Ordering::SeqCst);
    set_update(app, base);
}
/// Asks the server whether there is a newer version and, when there is, downloads it at once and checks its
/// signature, all in the background. Only when the package is ready does the main window say so (see `View`).
/// `manual`: the person pressed 检查更新. The look itself always ends within `update::CHECK_LIMIT`.
fn look_for_update(app: &AppHandle, manual: bool) {
    let Some(channel) = update::channel() else { return };
    let before = update_view(app);
    if before.busy() { return }
    set_update(app, before.checking());
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let look = async { updater(&app)?.check().await.map_err(|e| update::error_chain(&e)) };
        // The request has its own time limit; this one holds whatever else gets stuck on the way.
        let found = tokio::time::timeout(update::CHECK_LIMIT, look).await.unwrap_or_else(|_| Err(update::TIMED_OUT.into()));
        let updates = app.state::<Updates>();
        let offer = match found {
            Err(why) => return update_failed(&app, manual, crate::i18n::t("update.checkFailed"), update::plain_reason(&why)),
            Ok(Some(offer)) if update::newer(&offer.current_version, &offer.version) => offer,
            // Nothing newer on the server: a package that is ready stays ready.
            Ok(_) => { updates.retry_soon.store(false, Ordering::SeqCst); return set_update(&app, ready_view(&app).unwrap_or_else(update::View::none)) }
        };
        if !channel.asset_allowed(&offer.download_url) { return update_failed(&app, manual, crate::i18n::t("update.checkFailed"), crate::i18n::t("update.untrustedAsset")) }
        // That very version is downloaded already and waiting.
        if updates.ready.lock().is_ok_and(|ready| ready.as_ref().is_some_and(|(have, _)| have.version == offer.version)) {
            updates.retry_soon.store(false, Ordering::SeqCst);
            return set_update(&app, ready_view(&app).unwrap_or_default());
        }
        let going = update::View::available(&offer.version, offer.body.as_deref()).downloading(0, None);
        set_update(&app, going.clone());
        let mut shown = None;
        let bytes = download_update(&offer, |done, total| {
            let now = update::percent(done, total);
            if now != shown { shown = now; set_update(&app, going.downloading(done, total)); }
        }).await;
        let bytes = match bytes {
            Ok(bytes) => bytes,
            Err(why) => return update_failed(&app, manual, crate::i18n::t("update.downloadFailed"), update::plain_reason(&why)),
        };
        // Kept on disk as well, so that the next start can say at once that it is ready.
        if let Some(dir) = update_cache_dir(&app) {
            if let Err(why) = update::cache_write(&dir, &offer.raw_json, &bytes) { update_log(&app, &crate::i18n::render("update.cacheWriteFailed", &[("why", &why)])); }
        }
        update_log(&app, &crate::i18n::render("update.downloadVerified", &[("version", &offer.version)]));
        let view = update::View::ready(&offer.version, offer.body.as_deref());
        if let Ok(mut ready) = updates.ready.lock() { *ready = Some((offer, bytes)); }
        updates.retry_soon.store(false, Ordering::SeqCst);
        set_update(&app, view);
    });
}
async fn download_update(offer: &tauri_plugin_updater::Update, mut progress: impl FnMut(u64, Option<u64>)) -> Result<Vec<u8>, String> {
    let client = update_client(reqwest::Client::builder()).user_agent("Dazi-Desktop").build().map_err(|e| e.to_string())?;
    let mut response = client.get(offer.download_url.clone()).send().await.and_then(|r| r.error_for_status())
        .map_err(|e| update::error_chain(&e.without_url()))?;
    let total = response.content_length();
    let too_large = crate::i18n::t("update.tooLarge");
    if total.is_some_and(|n| n > update::MAX_PACKAGE_BYTES) { return Err(too_large.into()) }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| e.without_url().to_string())? {
        let done = bytes.len() as u64 + chunk.len() as u64;
        if done > update::MAX_PACKAGE_BYTES { return Err(too_large.into()) }
        bytes.extend_from_slice(&chunk);
        progress(done, total);
    }
    offer.verify(&bytes).map_err(|e| update::error_chain(&e))?;
    Ok(bytes)
}

/// At the start: a package downloaded during an earlier run and not installed yet. Its signature is checked
/// again (what is on disk is not taken on trust), and it has to be newer than what is running; then it is ready,
/// and the main window says so without anything being downloaded. Anything else that was kept is thrown away.
fn restore_ready_update(app: &AppHandle) {
    let Some(dir) = update_cache_dir(app) else { return };
    let Some((release, bytes)) = update::cache_read(&dir) else { return update::cache_clear(&dir) };
    let kept = updater(app).ok().and_then(|updater| updater.restore_update(release).ok().flatten())
        .filter(|offer| update::newer(&offer.current_version, &offer.version) && update::channel().is_some_and(|c| c.asset_allowed(&offer.download_url)) && offer.verify(&bytes).is_ok());
    let Some(offer) = kept else { update_log(app, crate::i18n::t("update.discardCache")); return update::cache_clear(&dir) };
    update_log(app, &crate::i18n::render("update.cacheVerified", &[("version", &offer.version)]));
    let view = update::View::ready(&offer.version, offer.body.as_deref());
    if let Ok(mut ready) = app.state::<Updates>().ready.lock() { *ready = Some((offer, bytes)); }
    set_update(app, view);
}
/// 重启更新: installs the package that is ready (its signature is checked once more by the installer step). On
/// Windows the installer takes over and starts the new version; elsewhere the client restarts itself. Only ever
/// from a press by the person.
fn install_update(app: &AppHandle) -> Result<(), String> {
    update::channel().ok_or(crate::i18n::t("update.disabled"))?;
    let before = update_view(app);
    if before.busy() { return Err(crate::i18n::t("update.busy").into()) }
    let (offer, bytes) = app.state::<Updates>().ready.lock().map_err(|_| crate::i18n::t("update.stateMissing").to_string())?.clone().ok_or(crate::i18n::t("update.notReady"))?;
    // Run from where nothing can be replaced (a Mac that opened it straight from the download): said at once, in
    // words that say what to do, instead of trying and failing.
    if let Some(say) = std::env::current_exe().ok().as_deref().and_then(update::install_trouble) { update_log(app, crate::i18n::t("update.moveFromDownloads")); return Err(say.into()) }
    #[cfg(target_os = "macos")]
    let bundle = if selftest() { None } else {
        Some(mac_relaunch::current_app_bundle(app).ok_or(crate::i18n::t("update.appBundleRequired"))?)
    };
    set_update(app, before.step("installing"));
    let app = app.clone();
    std::thread::spawn(move || {
        // A copy under test stops here: nothing is installed.
        if selftest() { update_log(&app, &crate::i18n::render("update.testSkip", &[("version", &offer.version)])); return set_update(&app, update_view(&app).step("verified")) }
        update_log(&app, &crate::i18n::render("update.installVersion", &[("version", &offer.version)]));
        ALLOW_EXIT.store(true, Ordering::SeqCst);
        match offer.install(bytes) {
            Err(why) => { ALLOW_EXIT.store(false, Ordering::SeqCst); update_log(&app, &crate::i18n::render("update.installFailed", &[("why", &why)])); set_update(&app, update_view(&app).failed(crate::i18n::t("update.failure"), update::install_failure_words(&why.to_string()))) }
            Ok(()) => {
                #[cfg(target_os = "macos")]
                if let Some(bundle) = bundle.as_deref() {
                    let log_file = server::instance(&app).map(|dir| dir.join("update-log.txt"));
                    mac_relaunch::restart_after_update(&app, bundle, log_file.as_deref());
                    return;
                }
                app.restart();
            }
        }
    });
    Ok(())
}
#[tauri::command]
fn get_update_state(webview: Webview, app: AppHandle) -> Result<update::View, String> {
    ensure_chrome(&webview)?;
    Ok(update_view(&app))
}
#[tauri::command]
fn update_check_now(webview: Webview, app: AppHandle) -> Result<(), String> {
    ensure_chrome(&webview)?;
    update::channel().ok_or(crate::i18n::t("update.disabled"))?;
    look_for_update(&app, true);
    Ok(())
}
#[tauri::command]
fn update_install(webview: Webview, app: AppHandle) -> Result<(), String> {
    ensure_chrome(&webview)?;
    install_update(&app)
}
fn unix_now() -> u64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) }
fn unix_now_ms() -> u64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0) }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
struct Settings {
    #[serde(default = "default_panel_zoom", deserialize_with = "deserialize_panel_zoom")]
    panel_zoom: u16,
    language: Option<String>,
    autostart: bool,
    close_action: String,
    theme: String,
    glass: String,
    /// 主题色: one of the five presets in `appearance` (blue by default).
    accent: String,
    /// Icon style identifier retained for compatibility with older panels.
    #[serde(default = "default_icon")]
    icon: String,
    shortcut: String,
    record_shortcut: String,
    island_enabled: bool,
    /// Where the floating bar was left: the top-centre point of its small pill, in physical pixels. None: top
    /// centre of the main screen.
    island_at: Option<(i32, i32)>,
    /// 记住自由悬浮条所在显示器标识（display:<id> 或显示器名），避免混合缩放双屏工作区重叠或双屏换位时落回错误屏幕。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    island_monitor: Option<String>,
    /// 自由悬浮条相对所在显示器工作区左上角的屏内坐标（物理像素），双屏互换排列后仍能恢复原屏相对位置。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    island_rel_at: Option<(i32, i32)>,
    /// 旧版 0.5.36/0.5.37 遗留字段，仅保留反序列化兼容。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    island_notch_docked: Option<bool>,
    /// macOS 全系顶部固定偏好：None 默认全系 Mac 固定在顶部（true），仅右键解锁/固定时写入 Some(false/true)。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    island_top_pinned: Option<bool>,
    /// 勿扰 until then (seconds since 1970); 0 when off.
    dnd_until: u64,
    /// The two short notes of a strong reminder.
    notify_sound: bool,
    /// 小表情: the bar's eyes, its dozing off and what it says when teased.
    island_fun: bool,
    /// 到点提醒我吃饭和下班.
    clock_reminders: bool,
    /// 消息提醒: the level (strong / normal / silent) for each of the three kinds of message.
    notify_confirm: String,
    notify_personal: String,
    notify_other: String,
    wake_enabled: bool,
    wake_dry_run: bool,
    wake_claude: bool,
    wake_codex: bool,
    wake_antigravity: bool,
    wake_interval_secs: u64,
    /// 活怎么交给 AI: the agent a message handed over in the panel goes to.
    handoff_agent: String,
    /// 强力拍一拍弹窗入场动效：wiggle（默认：弹入转一转）或 shake（经典抖一抖）。
    #[serde(default = "default_poke_enter_style")]
    poke_enter_style: String,
    /// 强力拍一拍提示音开关：默认播放双音提示（支持静音）。
    #[serde(default = "default_true")]
    poke_sound_enabled: bool,
    /// 手动「开会中」防投屏保护态开关：开启时拦截正中央强弹并收进灵动岛，关闭后立刻补弹。
    #[serde(default)]
    poke_meeting_mode: bool,
    version: String,
    /// Which revision of the settings this file was written by. A file without it comes from before 0.5.0's
    /// defaults: what it says about wakes was that version's default, not the person's choice.
    #[serde(default = "unmarked")]
    settings_revision: u32,
}

const SETTINGS_REVISION: u32 = 1;
fn unmarked() -> u32 { 0 }
fn default_icon() -> String { appearance::DEFAULT_ICON.into() }
fn default_poke_enter_style() -> String { strong_poke::POKE_STYLE_WIGGLE.into() }
fn default_true() -> bool { true }

/// Brings a settings file written by an older client up to date; says whether anything changed. A file without
/// the mark gets wakes switched on (the old default was off, and nobody could tell that apart from a choice) and
/// the mark; from then on what the person sets is kept.
fn migrate_settings(mut settings: Settings) -> (Settings, bool) {
    if settings.settings_revision >= SETTINGS_REVISION { return (settings, false) }
    settings.wake_enabled = true;
    settings.settings_revision = SETTINGS_REVISION;
    (settings, true)
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            language: None,
            panel_zoom: default_panel_zoom(),
            autostart: false,
            close_action: "tray".into(),
            theme: "system".into(),
            glass: "regular".into(),
            accent: appearance::DEFAULT_ACCENT.into(),
            icon: appearance::DEFAULT_ICON.into(),
            shortcut: "Alt+Shift+KeyZ".into(),
            record_shortcut: if cfg!(target_os = "macos") { "Cmd+Alt+R" } else { "Ctrl+Alt+R" }.into(),
            island_enabled: true,
            island_at: None,
            island_monitor: None,
            island_rel_at: None,
            island_notch_docked: None,
            island_top_pinned: None,
            dnd_until: 0,
            notify_sound: true,
            island_fun: true,
            clock_reminders: true,
            notify_confirm: "strong".into(),
            notify_personal: "normal".into(),
            notify_other: "silent".into(),
            version: env!("CARGO_PKG_VERSION").into(),
            settings_revision: SETTINGS_REVISION,
            wake_enabled: true,
            wake_dry_run: false,
            wake_claude: true,
            wake_codex: true,
            wake_antigravity: true,
            wake_interval_secs: 60,
            handoff_agent: "claude".into(),
            poke_enter_style: strong_poke::POKE_STYLE_WIGGLE.into(),
            poke_sound_enabled: true,
            poke_meeting_mode: false,
        }
    }
}

type SharedSettings = Mutex<Settings>;
type SharedStrongPokes = Mutex<strong_poke::StrongPokeRuntime>;

/// What the panel page last reported about unread messages. Kept in memory only.
#[derive(Default)]
struct PanelState {
    inbox: panel::Inbox,
    duty: bool,
    count: u32,
    /// The unread messages as last reported, newest first; the floating bar shows the first three.
    items: Vec<panel::InboxItem>,
    /// The message of the last system notification, for a click on it.
    notified: Option<String>,
    /// The last thing the floating bar was asked to show for a new message; `seq` goes up with each one.
    alert: Option<IslandAlert>,
    /// The message of a strong reminder nobody has dealt with yet: its row stays highlighted and the bar keeps its
    /// ring until the person opens it, hands it over or closes the card.
    urgent: Option<String>,
    /// Every message that opened the card and is not dealt with yet, oldest first (口径第 32 条: each stays until it is
    /// dealt with). A newer one takes the card; when that one is dealt with, or read somewhere else, the newest one
    /// still waiting takes it again (`resurface_held`).
    held: Vec<String>,
}

/// The card is free and something that opened it earlier is still waiting: the newest such message opens it again,
/// without the strong reminder's chime (`hold`). Messages no longer reported (read somewhere else) are dropped, and
/// so are those whose kind the person has since set to 静默 (the level as it is now, not as it was when it came).
fn resurface_held(st: &mut PanelState, levels: &panel::Levels) -> bool {
    if st.urgent.is_some() { return false }
    while let Some(id) = st.held.last().cloned() {
        let item = st.items.iter().find(|item| item.id == id).cloned();
        if let Some(item) = item.filter(|item| levels.of(panel::categorize(item)) != panel::Level::Silent) {
            st.urgent = Some(id);
            let seq = st.alert.as_ref().map_or(0, |a| a.seq) + 1;
            st.alert = Some(IslandAlert { seq, level: panel::Show::Urgent, item: panel::InboxItem { hold: true, ..item } });
            return true;
        }
        st.held.pop();
    }
    false
}

/// The person has dealt with this message (opened it, handed it over, closed its card): it no longer waits.
fn deal_with(st: &mut PanelState, id: &str) {
    st.held.retain(|held| held != id);
    if st.urgent.as_deref() == Some(id) { st.urgent = None; }
}

#[derive(Clone, Serialize)]
struct IslandAlert {
    seq: u64,
    level: panel::Show,
    #[serde(flatten)]
    item: panel::InboxItem,
}
type SharedPanel = Mutex<PanelState>;

#[derive(Debug, Serialize)]
struct SettingsView {
    maximized: bool,
    #[serde(flatten)]
    settings: Settings,
    panel_url: String,
    /// `macos`, `windows` or `linux`: the settings say Dock or taskbar accordingly.
    platform: &'static str,
}

/// Where the client keeps its settings and its wake log. `DAZI_DESKTOP_DATA_DIR` moves it, so a second copy
/// started for a check does not touch the real one's files.
fn data_dir(app: &AppHandle) -> Option<std::path::PathBuf> {
    match std::env::var("DAZI_DESKTOP_DATA_DIR") {
        Ok(dir) if !dir.trim().is_empty() => Some(dir.into()),
        // The client's own folder, by its real name: a copy under test goes by another name (see `run`), and
        // without the variable above it reads the same files as before.
        _ => match APP_ID.get() {
            Some(id) => app.path().config_dir().ok().map(|dir| dir.join(id)),
            None => app.path().app_config_dir().ok(),
        },
    }
}
/// The application's identifier as it is in tauri.conf.json.
static APP_ID: OnceLock<String> = OnceLock::new();

fn settings_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    data_dir(app).map(|dir| dir.join("settings.json"))
}

fn load_settings(app: &AppHandle) -> Settings {
    let Some(path) = settings_path(app) else { return Settings::default() };
    let (settings, migrated) = load_settings_file(&path);
    // Written back at once, so the mark is there the next time and a later choice is kept.
    if migrated { if let Err(error) = write_settings_file(&path, &settings) { eprintln!("[dazi-desktop] 设置升级后没写回去：{error}"); } }
    settings
}

fn save_settings(app: &AppHandle, settings: &Settings) -> Result<(), String> {
    let path = settings_path(app).ok_or_else(|| crate::i18n::t("settings.noDirectory").to_string())?;
    write_settings_file(&path, settings)
}

/// The settings in that file, brought up to date, and whether that changed them. No file, or one that cannot be
/// read: the defaults.
fn load_settings_file(path: &std::path::Path) -> (Settings, bool) {
    match fs::read_to_string(path).ok().and_then(|text| serde_json::from_str::<Settings>(&text).ok()) {
        Some(settings) => {
            // The version is the running client's, never the one the file was first written by: 关于 showed
            // 「当前版本 0.5.0」 on a client that had long been updated.
            let (mut settings, mut changed) = migrate_settings(settings);
            if settings.version != env!("CARGO_PKG_VERSION") { settings.version = env!("CARGO_PKG_VERSION").into(); changed = true; }
            settings.panel_zoom = normalize_panel_zoom(settings.panel_zoom);
            settings.icon = appearance::icon_or_default(&settings.icon).into();
            settings.poke_enter_style = strong_poke::poke_style_or_default(&settings.poke_enter_style).into();
            (settings, changed)
        }
        None => (Settings::default(), false),
    }
}

#[cfg(test)]
fn read_settings_file(path: &std::path::Path) -> Settings {
    load_settings_file(path).0
}

fn write_settings_file(path: &std::path::Path, settings: &Settings) -> Result<(), String> {
    if let Some(parent) = path.parent() { fs::create_dir_all(parent).map_err(|e| e.to_string())?; }
    let payload = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
    let tmp = path.with_extension(format!("json.tmp.{}", std::process::id()));
    if let Err(err) = fs::write(&tmp, payload) {
        let _ = fs::remove_file(&tmp);
        return Err(err.to_string());
    }
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(err.to_string());
    }
    Ok(())
}

fn update_autostart(identifier: &str, enabled: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Without a console window of its own (CREATE_NO_WINDOW): the client has none to lend it, and making one
        // takes seconds and flashes a window.
        const NO_WINDOW: u32 = 0x08000000;
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let mut command = Command::new("reg.exe");
        command.creation_flags(NO_WINDOW);
        command.args(["ADD", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run", "/f", "/v", identifier]);
        if enabled {
            command.args(["/t", "REG_SZ", "/d"]).arg(exe);
            let status = command.status().map_err(|e| e.to_string())?;
            return if status.success() { Ok(()) } else { Err(i18n::render("autostart.registryError", &[("status", &status)])) };
        }
        let status = Command::new("reg.exe").creation_flags(NO_WINDOW).args(["DELETE", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run", "/f", "/v", identifier]).status().map_err(|e| e.to_string())?;
        if status.success() { Ok(()) } else { Err(i18n::render("autostart.registryError", &[("status", &status)])) }
    }
    // macOS: a launch agent of the person's own (~/Library/LaunchAgents), which starts the client at login.
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var_os("HOME").ok_or_else(|| crate::i18n::t("system.noHome").to_string())?;
        let plist = std::path::PathBuf::from(home).join("Library/LaunchAgents").join(format!("{identifier}.plist"));
        if !enabled {
            return match fs::remove_file(&plist) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
                _ => Ok(()),
            };
        }
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        if let Some(parent) = plist.parent() { fs::create_dir_all(parent).map_err(|e| e.to_string())?; }
        fs::write(&plist, launch_agent_plist(identifier, &exe.to_string_lossy())).map_err(|e| e.to_string())
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    { let _ = (identifier, enabled); Err(crate::i18n::t("settings.autostartUnsupported").into()) }
}

/// The launch agent that starts the client when the person logs in to a Mac.
#[cfg(any(target_os = "macos", test))]
fn launch_agent_plist(identifier: &str, exe: &str) -> String {
    let exe = exe.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\">\n<dict>\n  <key>Label</key><string>{identifier}</string>\n  <key>ProgramArguments</key><array><string>{exe}</string></array>\n  <key>RunAtLoad</key><true/>\n  <key>ProcessType</key><string>Interactive</string>\n</dict>\n</plist>\n")
}

fn system_is_dark() -> bool {
    // Read straight from the registry. It used to be asked of reg.exe: the installed client has no console, so
    // Windows made one for reg.exe each time, which took five to six seconds on a machine whose consoles open in
    // Windows Terminal. That happened on the main thread: once before the main window was made, and again whenever
    // the page reported its theme while the setting follows the system. This is what made starting slow.
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
        let wide = |text: &str| text.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
        let (key, name) = (wide(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"), wide("AppsUseLightTheme"));
        let (mut light, mut size) = (1u32, std::mem::size_of::<u32>() as u32);
        let status = unsafe { RegGetValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), (&mut light as *mut u32).cast(), &mut size) };
        return status == 0 && light == 0;
    }
    // macOS says "Dark" when the dark appearance is on, and has nothing to say when it is light.
    #[cfg(target_os = "macos")]
    { return Command::new("defaults").args(["read", "-g", "AppleInterfaceStyle"]).output().ok().map(|out| String::from_utf8_lossy(&out.stdout).contains("Dark")).unwrap_or(false); }
    #[cfg(not(any(windows, target_os = "macos")))]
    { false }
}

/// Windows: whether the taskbar is dark (its own setting, apart from the apps' light or dark), for the tray icon.
#[cfg(windows)]
fn taskbar_is_dark() -> bool {
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
    let wide = |text: &str| text.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let (key, name) = (wide(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"), wide("SystemUsesLightTheme"));
    let (mut light, mut size) = (1u32, std::mem::size_of::<u32>() as u32);
    let status = unsafe { RegGetValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), (&mut light as *mut u32).cast(), &mut size) };
    status == 0 && light == 0
}
#[cfg(all(not(windows), not(target_os = "macos")))]
fn taskbar_is_dark() -> bool { system_is_dark() }

fn ensure_chrome(webview: &Webview) -> Result<(), String> {
    if webview.label() == "chrome" { Ok(()) } else { Err(crate::i18n::t("security.chrome").into()) }
}

fn ensure_island(webview: &Webview) -> Result<(), String> {
    if webview.label() == "island" { Ok(()) } else { Err(crate::i18n::t("security.island").into()) }
}

fn ensure_poke(webview: &Webview) -> Result<(), String> {
    if webview.label() == "poke" { Ok(()) } else { Err(crate::i18n::t("poke.only").into()) }
}

/// Check the active top-level view as well as the runtime capability on every remote command.
fn ensure_panel(webview: &Webview) -> Result<(), String> {
    if !server::SWITCHING.load(Ordering::SeqCst) && webview.url().is_ok_and(|url| panel::panel_command_allowed(panel_url(), webview.label(), &url)) { Ok(()) } else { Err(crate::i18n::t("security.panel").into()) }
}

/// The person is looking at the panel: the main window is shown and in front.
fn panel_in_front(app: &AppHandle) -> bool {
    app.get_window("main").is_some_and(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false) && w.is_focused().unwrap_or(false))
}

/// Asks the panel page to open the conversation of that message. The number was checked when the page reported it.
fn locate_in_panel(app: &AppHandle, id: &str) {
    if !panel::is_item_id(id) { return }
    if let (Some(view), Ok(literal)) = (app.get_webview("panel"), serde_json::to_string(id)) {
        let _ = view.eval(format!("window.__zhiyuanShell&&window.__zhiyuanShell.locate({literal})"));
    }
}

#[cfg(windows)]
fn theme_preference(value: &str) -> Option<tauri::Theme> {
    match value { "dark" => Some(tauri::Theme::Dark), "light" => Some(tauri::Theme::Light), _ => None }
}

#[cfg(windows)]
fn apply_window_appearance(window: &tauri::Window, theme: &str, change_preference: bool) {
    if window.label() == "island" { return }
    if change_preference { let _ = window.set_theme(theme_preference(theme)); }
    let dark = shown_dark(theme);
    let bg = if dark { Color(9, 9, 11, 255) } else { Color(241, 241, 243, 255) };
    let _ = window.set_background_color(Some(bg));
    if window.label() == "main" {
        if let Some(panel) = window.app_handle().get_webview("panel") { let _ = panel.set_background_color(Some(bg)); }
    }
    if let Ok(hwnd) = window.hwnd() {
        use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND};
        for (attribute, value) in [(DWMWA_USE_IMMERSIVE_DARK_MODE, i32::from(dark)), (DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND)] {
            unsafe { DwmSetWindowAttribute(hwnd.0, attribute as u32, (&value as *const i32).cast(), std::mem::size_of_val(&value) as u32); }
        }
    }
}

#[cfg(windows)]
fn initialize_window_appearance(app: &AppHandle, label: &str) {
    let theme = app.state::<SharedSettings>().lock().ok().map(|s| s.theme.clone());
    if let (Some(theme), Some(window)) = (theme, app.get_window(label)) { apply_window_appearance(&window, &theme, true); }
}

/// The theme changed (the page said so): the shell's own frame and the floating bar are told at once.
fn push_theme_to_shell(app: &AppHandle, theme: &str) {
    if let (Some(frame), Ok(literal)) = (app.get_webview("chrome"), serde_json::to_string(theme)) {
        let _ = frame.eval(format!("window.dispatchEvent(new CustomEvent('shell-theme',{{detail:{literal}}}))"));
    }
    if let Some(bar) = app.get_webview_window("island") { let _ = bar.eval("window.__islandRefresh&&window.__islandRefresh()"); }
    #[cfg(windows)]
    for window in app.windows().values() { apply_window_appearance(window, theme, true); }
    #[cfg(not(any(windows, target_os = "macos")))]
    let dark = shown_dark(theme);
    #[cfg(not(any(windows, target_os = "macos")))]
    if let Some(main) = app.get_window("main") { let _ = main.set_background_color(Some(if dark { Color(9, 9, 11, 255) } else { Color(241, 241, 243, 255) })); }
    // Tauri's window setter does not restore WebView2's Auto preference; set the profiles too.
    #[cfg(windows)]
    for label in ["panel", "chrome"] {
        use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2_13, COREWEBVIEW2_PREFERRED_COLOR_SCHEME_AUTO, COREWEBVIEW2_PREFERRED_COLOR_SCHEME_LIGHT, COREWEBVIEW2_PREFERRED_COLOR_SCHEME_DARK};
        let scheme = match theme_preference(theme) {
            Some(tauri::Theme::Dark) => COREWEBVIEW2_PREFERRED_COLOR_SCHEME_DARK,
            Some(tauri::Theme::Light) => COREWEBVIEW2_PREFERRED_COLOR_SCHEME_LIGHT,
            _ => COREWEBVIEW2_PREFERRED_COLOR_SCHEME_AUTO,
        };
        if let Some(view) = app.get_webview(label) {
            let _ = view.with_webview(move |platform| {
                let result = (|| unsafe {
                    platform.controller().CoreWebView2()?.cast::<ICoreWebView2_13>()?.Profile()?.SetPreferredColorScheme(scheme)
                })();
                if let Err(error) = result { eprintln!("[dazi-desktop] {label} 主题更新失败：{error}"); }
            });
        }
    }
    refresh_app_icon(app);
    refresh_poke_appearance(app);
}

/// The theme was changed in the client's own settings: the page in the main view follows (through its own switch
/// where it has one), and the floating bar is told.
fn push_theme_to_page(app: &AppHandle, theme: &str) {
    #[cfg(windows)]
    for window in app.windows().values() { apply_window_appearance(window, theme, true); }
    if let Some(view) = app.get_webview("panel") {
        let _ = view.eval(format!("window.__zhiyuanShell&&window.__zhiyuanShell.setTheme('{}')", panel::page_theme_mode(theme)));
    }
    if let Some(bar) = app.get_webview_window("island") { let _ = bar.eval("window.__islandRefresh&&window.__islandRefresh()"); }
    refresh_app_icon(app);
    refresh_poke_appearance(app);
}

/// Whether the theme the shell shows now is the dark one.
fn shown_dark(theme: &str) -> bool { theme == "dark" || (theme != "light" && system_is_dark()) }

/// The 主题色 changed (in the client's settings, or the page said so): the shell's frame, the floating bar and the
/// application icon follow; the page is told too when it was not the one that changed it.
fn push_accent(app: &AppHandle, accent: &str, to_page: bool) {
    let Ok(literal) = serde_json::to_string(appearance::accent_or_default(accent)) else { return };
    if to_page {
        if let Some(view) = app.get_webview("panel") { let _ = view.eval(format!("window.__zhiyuanShell&&window.__zhiyuanShell.setAccent&&window.__zhiyuanShell.setAccent({literal})")); }
    }
    if let Some(frame) = app.get_webview("chrome") { let _ = frame.eval(format!("window.dispatchEvent(new CustomEvent('shell-accent',{{detail:{literal}}}))")); }
    if let Some(bar) = app.get_webview_window("island") { let _ = bar.eval("window.__islandRefresh&&window.__islandRefresh()"); }
    refresh_app_icon(app);
    refresh_poke_appearance(app);
}

/// The application icon in the 主题色 and the theme shown now: the Dock icon on a Mac (while the client runs; when
/// it is not running the Dock and the Finder show the icon it was installed with: the pill in 薄荷青), the window's
/// and the taskbar's icon on Windows. The tray icon is the chosen mark in one colour: on Windows by the taskbar's own
/// light or dark, on a Mac the ink one as a template, which the system colours for the menu bar.
fn refresh_app_icon(app: &AppHandle) {
    let Some((icon, accent, theme)) = app.try_state::<SharedSettings>().and_then(|s| s.lock().ok().map(|s| (appearance::icon_or_default(&s.icon), s.accent.clone(), s.theme.clone()))) else { return };
    let png = appearance::app_icon(icon, &accent, shown_dark(&theme));
    #[cfg(target_os = "macos")]
    { let _ = app.run_on_main_thread(move || set_dock_icon(png)); }
    #[cfg(not(target_os = "macos"))]
    {
        if let (Some(main), Ok(image)) = (app.get_window("main"), tauri::image::Image::from_bytes(png)) { let _ = main.set_icon(image); }
    }
    #[cfg(target_os = "macos")]
    let dark_bar = false;
    #[cfg(not(target_os = "macos"))]
    let dark_bar = taskbar_is_dark();
    if let (Some(tray), Ok(image)) = (app.tray_by_id("dazi-tray"), tauri::image::Image::from_bytes(appearance::tray_icon(icon, dark_bar))) {
        // A Mac's plain `set_icon` puts the picture up as it is: no longer a template, so black on a dark menu bar.
        let _ = tray.set_icon_with_as_template(Some(image), cfg!(target_os = "macos"));
    }
}

/// A Mac keeps one icon for a running application in the Dock (and the app switcher); this replaces it until the
/// client quits. Must run on the main thread.
#[cfg(target_os = "macos")]
fn set_dock_icon(png: &'static [u8]) {
    use objc2::AllocAnyThread;
    use objc2_app_kit::{NSApplication, NSImage};
    let Some(main_thread) = objc2::MainThreadMarker::new() else { return };
    let data = objc2_foundation::NSData::with_bytes(png);
    let Some(image) = NSImage::initWithData(NSImage::alloc(), &data) else { return };
    unsafe { NSApplication::sharedApplication(main_thread).setApplicationIconImage(Some(&image)) };
}

/// Tells the page in the main view the 主题色 in the client's settings (see `main_view_loaded`).
fn give_page_accent(app: &AppHandle) {
    let Some(accent) = app.try_state::<SharedSettings>().and_then(|s| s.lock().ok().map(|s| appearance::accent_or_default(&s.accent))) else { return };
    let Ok(literal) = serde_json::to_string(accent) else { return };
    if let Some(view) = app.get_webview("panel") { let _ = view.eval(format!("window.__zhiyuanShell&&window.__zhiyuanShell.setAccent&&window.__zhiyuanShell.setAccent({literal})")); }
}

/// Brings the main window to the front and, when there is an unread message to go to, opens its conversation.
fn show_main_at_unread(app: &AppHandle, from_notification: bool) {
    show_and_focus_main(app);
    let target = app.state::<SharedPanel>().lock().ok().and_then(|mut st| {
        let notified = st.notified.take();
        if from_notification { notified } else { notified.or_else(|| st.items.first().map(|item| item.id.clone())) }
    });
    if let Some(id) = target { locate_in_panel(app, &id); }
}

fn show_and_focus_main(app: &AppHandle) {
    if selftest() { return }
    if let Some(window) = app.get_window("main") { let _ = window.show(); let _ = window.unminimize(); let _ = window.set_focus(); }
}

fn toggle_main_visibility(app: &AppHandle) -> &'static str {
    if let Some(window) = app.get_window("main") {
        if window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false) { let _ = window.hide(); "hidden" } else { show_and_focus_main(app); "shown" }
    } else { "missing" }
}

/// The floating bar switched on or off, from wherever (the top bar's button, the settings, the tray): the choice
/// is remembered, the bar is shown or hidden at once, and the top bar and the settings are told.
fn set_island_enabled(app: &AppHandle, on: bool) -> Result<(), String> {
    {
        let state = app.state::<SharedSettings>();
        let mut settings = state.lock().map_err(|_| crate::i18n::t("settings.unavailable").to_string())?;
        if settings.island_enabled != on {
            let mut next = settings.clone();
            next.island_enabled = on;
            save_settings(app, &next)?;
            *settings = next;
        }
    }
    show_island(app, on || recording::active(app));
    if let Some(frame) = app.get_webview("chrome") { let _ = frame.eval(format!("window.dispatchEvent(new CustomEvent('shell-setting',{{detail:['island_enabled',{on}]}}))")); }
    Ok(())
}

fn show_island(app: &AppHandle, on: bool) {
    if let Some(window) = app.get_webview_window("island") {
        if on {
            let _ = window.show();
            let _ = window.set_always_on_top(true);
            let docked = ISLAND.lock().map(|rt| rt.docked).unwrap_or(false);
            sync_island_level(app, docked);
        } else {
            let _ = window.hide();
        }
    }
    #[cfg(target_os = "macos")]
    mac_island::refresh_notch_input(app, on);
    wake_island_worker(on);
    if on {
        notify_island(app);
    }
}

fn toggle_island_enabled(app: &AppHandle) -> Result<&'static str, String> {
    let on = !app.state::<SharedSettings>().lock().map_err(|_| crate::i18n::t("settings.unavailable").to_string())?.island_enabled;
    set_island_enabled(app, on)?;
    Ok(if on { "shown" } else { "hidden" })
}

/// The main view's page is not there yet: the local start screen (in the top bar's view, which then fills the
/// window) is shown in its place.
static SPLASH_UP: AtomicBool = AtomicBool::new(true);
/// The page in the main view can be looked at.
static PANEL_READY: AtomicBool = AtomicBool::new(false);
/// The page did not come (the browser engine shows its own error page): the start screen says so.
static LOAD_FAILED: AtomicBool = AtomicBool::new(false);
/// Goes up with each new try, so a verdict on an earlier try is dropped.
static LOAD_TRY: AtomicU32 = AtomicU32::new(0);

/// The page in the main view is ready: the start screen is told to fade out. It says when it has (`splash_done`);
/// should it not, the page is shown all the same a moment later.
fn panel_is_ready(app: &AppHandle) {
    LOAD_FAILED.store(false, Ordering::SeqCst);
    if PANEL_READY.swap(true, Ordering::SeqCst) || !SPLASH_UP.load(Ordering::SeqCst) { return }
    if let Some(frame) = app.get_webview("chrome") { let _ = frame.eval("window.dispatchEvent(new Event('shell-ready'))"); }
    let app = app.clone();
    std::thread::spawn(move || { std::thread::sleep(boot::REVEAL_ANYWAY); reveal_panel(&app); });
}

/// The start screen is out of the way: the top bar's view goes back to being the top bar, and the page fades in.
fn reveal_panel(app: &AppHandle) {
    if !SPLASH_UP.swap(false, Ordering::SeqCst) { return }
    let _ = layout_webviews(app);
    if let Some(view) = app.get_webview("panel") { let _ = view.eval("window.__zhiyuanShell&&window.__zhiyuanShell.reveal&&window.__zhiyuanShell.reveal()"); }
}

/// The main view has finished loading something. A page of Dazi says itself that it is there (`panel_ready`, from
/// the client's own script in it); a sign-in page on the way does not carry that script and counts as there. When
/// neither is the case a moment later, what loaded is the browser engine's own error page.
fn main_view_loaded(app: &AppHandle, url: &url::Url) {
    // The 主题色 in the client's settings is the one in force: the page gets it each time it has loaded.
    if panel::panel_command_allowed(panel_url(), "panel", url) { give_page_accent(app); }
    match boot::after_load(panel::panel_command_allowed(panel_url(), "panel", url), panel::same_server(panel_url(), url), PANEL_READY.load(Ordering::SeqCst)) {
        boot::AfterLoad::Ready => panel_is_ready(app),
        boot::AfterLoad::Nothing => {}
        boot::AfterLoad::WaitForPage => {
            let (app, this_try) = (app.clone(), LOAD_TRY.load(Ordering::SeqCst));
            std::thread::spawn(move || {
                std::thread::sleep(boot::PAGE_SAYS_SO_WITHIN);
                if PANEL_READY.load(Ordering::SeqCst) || LOAD_TRY.load(Ordering::SeqCst) != this_try { return }
                LOAD_FAILED.store(true, Ordering::SeqCst);
                eprintln!("[dazi-desktop] 线上页面没加载出来");
                if let Some(frame) = app.get_webview("chrome") { let _ = frame.eval("window.dispatchEvent(new Event('shell-load-failed'))"); }
            });
        }
    }
}

fn layout_webviews(app: &AppHandle) -> Result<(), String> {
    let window = app.get_window("main").ok_or_else(|| crate::i18n::t("window.mainMissing").to_string())?;
    let size = window.inner_size().map_err(|e| e.to_string())?;
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let width = size.width as f64 / scale;
    let height = size.height as f64 / scale;
    let panel = app.get_webview("panel").ok_or_else(|| crate::i18n::t("window.panelMissing").to_string())?;
    let chrome = app.get_webview("chrome").ok_or_else(|| crate::i18n::t("window.chromeMissing").to_string())?;
    let top = CHROME_HEIGHT + if UPDATE_BAR_UP.load(Ordering::SeqCst) { UPDATE_BAR_HEIGHT } else { 0.0 };
    let _ = panel.set_position(tauri::LogicalPosition::new(0.0, top));
    let _ = panel.set_size(tauri::LogicalSize::new(width, (height - top).max(0.0)));
    let _ = chrome.set_position(tauri::LogicalPosition::new(0.0, 0.0));
    // The top bar's view fills the window while the start screen is up.
    let full = SPLASH_UP.load(Ordering::SeqCst);
    let _ = chrome.set_size(tauri::LogicalSize::new(width, if full { height } else { top }));
    Ok(())
}

#[cfg(windows)]
fn configure_panel_webview(panel: &Webview) {
    let _ = panel.with_webview(|platform| {
        let Ok(core) = (unsafe { platform.controller().CoreWebView2() }) else { return };
        let Ok(settings) = (unsafe { core.Settings() }) else { return };
        let _ = unsafe { settings.SetIsStatusBarEnabled(false) };
        let _ = unsafe { settings.SetAreDefaultContextMenusEnabled(false) };
        if let Ok(settings3) = settings.cast::<webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3>() {
            let _ = unsafe { settings3.SetAreBrowserAcceleratorKeysEnabled(false) };
        }
    });
}

#[cfg(not(windows))]
fn configure_panel_webview(_panel: &Webview) {}

fn open_external(url: &str) -> Result<(), String> {
    let url = panel::external_url(url).ok_or_else(|| crate::i18n::t("link.externalDenied").to_string())?;
    let url = url.as_str();
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Never through cmd: an address is the page's to choose, and cmd would run whatever follows an `&` in it.
        let (program, args) = panel::windows_open_command(url);
        Command::new(program).args(args).creation_flags(0x08000000).spawn().map(|_| ()).map_err(|e| e.to_string())
    }
    #[cfg(target_os = "macos")]
    { Command::new("open").arg(url).spawn().map(|_| ()).map_err(|e| e.to_string()) }
    #[cfg(all(unix, not(target_os = "macos")))]
    { Command::new("xdg-open").arg(url).spawn().map(|_| ()).map_err(|e| e.to_string()) }
}

#[cfg(windows)]
fn windows_scheme_registered(scheme: &str) -> bool {
    use windows_sys::Win32::System::Registry::{HKEY_CLASSES_ROOT, KEY_QUERY_VALUE, RegCloseKey, RegOpenKeyExW};
    let name: Vec<u16> = scheme.encode_utf16().chain(Some(0)).collect();
    let mut key = std::ptr::null_mut();
    unsafe {
        if RegOpenKeyExW(HKEY_CLASSES_ROOT, name.as_ptr(), 0, KEY_QUERY_VALUE, &mut key) != 0 { return false; }
        RegCloseKey(key);
    }
    true
}

#[cfg(not(test))]
fn open_agent_link(text: &str) -> Result<(), String> {
    let url = url::Url::parse(text).map_err(|e| e.to_string())?;
    if !is_supported_agent_scheme(url.scheme()) { return Err(crate::i18n::t("link.unsupportedAgent").into()); }
    #[cfg(windows)]
    if !windows_scheme_registered(url.scheme()) {
        return Err(crate::i18n::render("link.noHandler", &[("scheme", &url.scheme())]));
    }
    #[cfg(target_os = "macos")]
    {
        // Inferred, not tested on macOS: open exits nonzero if no application handles the URL.
        use std::time::Duration;
        let mut child = Command::new("open").arg(url.as_str()).spawn().map_err(|e| e.to_string())?;
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(exit) = child.try_wait().map_err(|e| e.to_string())? {
                return if exit.success() { Ok(()) } else { Err(crate::i18n::render("link.openFailed", &[("exit", &exit)])) };
            }
            if Instant::now() >= deadline {
                std::thread::spawn(move || { let _ = child.wait(); });
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    #[cfg(not(target_os = "macos"))]
    open_external(url.as_str())
}

fn handle_navigation(app: &AppHandle, url: &url::Url, from_panel: bool) -> bool {
    if server::SWITCHING.load(Ordering::SeqCst) { return false }
    match url.scheme() {
        scheme if is_supported_agent_scheme(scheme) => {
            if !app.state::<Runtime>().consume_panel_link(url, Instant::now(), from_panel) {
                let _ = open_external(url.as_str());
            }
            false
        }
        "http" | "https" => {
            if panel::same_server(panel_url(), url) { return true }
            open_outside(url);
            false
        }
        _ => false,
    }
}

/// Navigation of the main view. The link the panel opens right after a hand-over the client took may carry what
/// the person wrote in the reply box: that note is passed to the waiting hand-over before the link is dropped.
fn handle_panel_navigation(app: &AppHandle, url: &url::Url) -> bool {
    if panel::is_blank(url) { return true }
    // Signed in and going on to the panel: a sign-in window that is still open was opened by the page being left.
    if panel::past_sign_in(panel_url(), url) { close_sign_in_windows(app); }
    handle_navigation(app, url, true)
}

/// Closes every sign-in window that is open.
fn close_sign_in_windows(app: &AppHandle) {
    for (label, window) in app.webview_windows() {
        if panel::is_sign_in_label(&label) {
            eprintln!("[dazi-desktop] 主窗口已进面板，关掉还开着的登录小窗 {label}");
            let _ = window.close();
        }
    }
}

/// The login page closes its window itself once the page that opened it has its ticket (`window.close()`). The
/// browser engine then only takes the page away: the window around it stayed, empty and white. Here the window is
/// told to go with its page.
#[cfg(windows)]
fn close_window_with_its_page(window: &tauri::WebviewWindow) {
    let (app, label) = (window.app_handle().clone(), window.label().to_owned());
    let _ = window.with_webview(move |platform| {
        let Ok(core) = (unsafe { platform.controller().CoreWebView2() }) else { return };
        let handler = webview2_com::WindowCloseRequestedEventHandler::create(Box::new(move |_, _| {
            eprintln!("[dazi-desktop] 登录页自己关了，登录小窗 {label} 跟着关");
            if let Some(window) = app.get_webview_window(&label) { let _ = window.close(); }
            Ok(())
        }));
        let mut token = 0i64;
        let _ = unsafe { core.add_WindowCloseRequested(&handler, &mut token) };
    });
}
#[cfg(not(windows))]
fn close_window_with_its_page(_window: &tauri::WebviewWindow) {}

/// A link that has nothing to do with the panel or with signing in: the system browser opens it.
/// `DAZI_NO_EXTERNAL_OPEN=1` (for checking which hosts a flow touches) only writes the log line.
fn open_outside(url: &url::Url) {
    // Only the host goes to the log: the rest of an address can carry a one-time ticket.
    eprintln!("[dazi-desktop] 交给系统浏览器打开：{}", url.host_str().unwrap_or("?"));
    if std::env::var("DAZI_NO_EXTERNAL_OPEN").as_deref() != Ok("1") { let _ = open_external(url.as_str()); }
}

/// Same-origin sign-in popups have a separate WebView label with no IPC permissions.
/// Anything else a page tries to open in a new window goes to the system browser.
fn open_sign_in_window(app: &AppHandle, url: &url::Url, features: tauri::webview::NewWindowFeatures) -> NewWindowResponse<tauri::Wry> {
    static SEQ: AtomicU32 = AtomicU32::new(0);
    if server::SWITCHING.load(Ordering::SeqCst) { return NewWindowResponse::Deny }
    if !panel::same_server(panel_url(), url) {
        if matches!(url.scheme(), "http" | "https") { open_outside(url); }
        return NewWindowResponse::Deny;
    }
    let label = format!("signin-{}", SEQ.fetch_add(1, Ordering::SeqCst));
    let nav_app = app.clone();
    let built = tauri::WebviewWindowBuilder::new(app, label, WebviewUrl::External("about:blank".parse().unwrap()))
        .window_features(features)
        .title(i18n::t("login"))
        .on_navigation(move |url| url.as_str() == "about:blank" || handle_navigation(&nav_app, url, false))
        .build();
    match built {
        Ok(window) => {
            #[cfg(windows)]
            initialize_window_appearance(app, window.label());
            // A copy under test keeps this window off the screen too.
            // On the Mac the place the page asks for comes out measured from the wrong edge: the window opened at
            // the bottom-left corner, most of it below the screen. It is put in the middle of the screen there.
            #[cfg(target_os = "macos")]
            let _ = window.center();
            if selftest() { let _ = window.set_position(PhysicalPosition::new(OFF_SCREEN, OFF_SCREEN)); }
            close_window_with_its_page(&window);
            NewWindowResponse::Create { window }
        }
        Err(error) => { eprintln!("[dazi-desktop] 登录小窗没开成：{error}"); NewWindowResponse::Deny }
    }
}

fn is_supported_agent_scheme(scheme: &str) -> bool {
    scheme != "doubao" && wake::handoff_agent(scheme).is_some()
}

fn bridge_labels() -> serde_json::Value {
    serde_json::json!({ "message": i18n::t("bridge.message"), "login": i18n::t("bridge.login"), "dispatchUnavailable": i18n::t("dispatch.unavailable") })
}
fn refresh_bridge_labels(view: &Webview) {
    let _ = view.eval(format!("window.dispatchEvent(new CustomEvent('dazi-bridge-labels', {{detail:{}}}))", bridge_labels()));
}

#[tauri::command]
fn ui_language() -> &'static str { i18n::language() }

#[tauri::command]
fn set_ui_language(webview: Webview, app: AppHandle, language: String) -> Result<(), String> {
    if webview.label() != "server" || !matches!(language.as_str(), "en" | "zh-CN") { return Err(crate::i18n::t("language.invalid").into()) }
    let state = app.state::<SharedSettings>();
    let mut settings = state.lock().map_err(|e| e.to_string())?;
    let mut next = settings.clone();
    next.language = Some(language.clone());
    save_settings(&app, &next)?;
    *settings = next;
    drop(settings);
    i18n::select(&language);
    let menu = app.state::<Menu<tauri::Wry>>();
    for (id, key) in [("toggle_main","tray.show"), ("settings","tray.settings"), ("server","server.switch"),
        ("toggle_island","island.toggle"), ("toggle_wake", if app.state::<Runtime>().is_paused() { "wake.resume" } else { "wake.pause" }), ("quit","quit")] {
        if let Some(tauri::menu::MenuItemKind::MenuItem(item)) = menu.get(id) { item.set_text(i18n::t(key)).map_err(|e| e.to_string())?; }
    }
    for (label, key) in [("main","brand"),("server","server.title"),("island","island.title")] {
        if let Some(w) = app.get_window(label) { let _ = w.set_title(i18n::t(key)); }
    }
    for (label, window) in app.webview_windows() {
        if label.starts_with("signin-") { let _ = window.set_title(i18n::t("login")); }
    }
    if let Some(tray) = app.tray_by_id("dazi-tray") { let _ = tray.set_tooltip(Some(i18n::t("brand"))); }
    if let Some(view) = app.get_webview("panel") { refresh_bridge_labels(&view); }
    for label in ["chrome", "island"] {
        if let Some(w) = app.get_webview(label) { let _ = w.eval(format!("applyLanguage('{}')", i18n::language())); }
    }
    Ok(())
}

#[tauri::command]
fn get_settings(webview: Webview, state: tauri::State<'_, SharedSettings>) -> Result<SettingsView, String> {
    ensure_chrome(&webview)?;
    Ok(SettingsView { maximized: webview.window().is_maximized().unwrap_or(false), settings: state.lock().map_err(|_| crate::i18n::t("settings.unavailable").to_string())?.clone(), panel_url: panel::shown(panel_url()), platform: std::env::consts::OS })
}

#[tauri::command]
fn set_setting(webview: Webview, app: AppHandle, key: String, value: String) -> Result<(), String> {
    ensure_chrome(&webview)?;
    apply_setting(&app, &key, value)
}

/// The shortcut that shows or hides the window, as it may be set: it holds Ctrl, Alt or Win/⌘, or it would take
/// that key (or, with Shift alone, that capital letter) away from every other program on this computer. Nor is it
/// the key that opens 设置 (Ctrl+, / ⌘,, with or without Shift, not with Alt: what chrome.js and panel-bridge.js
/// listen for), which the system would take first. A shortcut saved before these rules is still registered at start.
fn settable_shortcut(value: &str) -> Result<Shortcut, String> {
    let shortcut: Shortcut = value.parse().map_err(|e| crate::i18n::render("shortcut.invalid", &[("e", &e)]))?;
    if !shortcut.mods.intersects(Modifiers::CONTROL | Modifiers::ALT | Modifiers::SUPER) {
        return Err(crate::i18n::t("shortcut.modifier").into());
    }
    if shortcut.key == Code::Comma && shortcut.mods.intersects(Modifiers::CONTROL | Modifiers::SUPER) && !shortcut.mods.contains(Modifiers::ALT) {
        return Err(crate::i18n::t("shortcut.reserved").into());
    }
    Ok(shortcut)
}

static MAIN_KEY: AtomicU32 = AtomicU32::new(0);
static RECORD_AVAILABLE: AtomicBool = AtomicBool::new(false);
static RECORD_KEY: AtomicU32 = AtomicU32::new(0);
fn held_key(record: bool) -> &'static AtomicBool {
    static MAIN: AtomicBool = AtomicBool::new(false);
    static RECORD: AtomicBool = AtomicBool::new(false);
    if record { &RECORD } else { &MAIN }
}

fn shortcut_change(s: &Settings, record: bool, value: &str, recording_available: bool) -> Result<(Option<Shortcut>, Option<Shortcut>), String> {
    let (old, other) = if record { (&s.record_shortcut, &s.shortcut) } else { (&s.shortcut, &s.record_shortcut) };
    let new = if record && value.is_empty() { None } else { Some(settable_shortcut(value)?) };
    if (record || recording_available) && new.is_some() && new == other.parse().ok() { return Err(crate::i18n::t("rec.conflict").into()); }
    Ok((old.parse().ok(), new))
}

fn replace_shortcut(app: &AppHandle, record: bool, old: Option<Shortcut>, new: Option<Shortcut>) -> Result<(), String> {
    let keys = app.global_shortcut();
    let active = if record { &RECORD_KEY } else { &MAIN_KEY };
    if new.map_or(0, |k| k.id()) != active.load(Ordering::SeqCst) {
        if let Some(k) = new {
            keys.register(k).map_err(|_| crate::i18n::t("rec.register"))?;
        }
        if let Some(k) = old.filter(|k| k.id() == active.load(Ordering::SeqCst)) {
            if keys.unregister(k).is_err() {
                if let Some(k) = new { let _ = keys.unregister(k); }
                return Err(crate::i18n::t("rec.unregister").into());
            }
        }
        active.store(new.map_or(0, |k| k.id()), Ordering::SeqCst);
        held_key(record).store(false, Ordering::SeqCst);
    }
    Ok(())
}

fn record_shortcut_ok(available: bool, configured: &str, registered: bool) -> bool {
    !available || configured.is_empty() || registered
}

// Serialize changes with setting writes, but never persist the panel's availability.
fn set_recording_available(app: &AppHandle, on: bool) -> Result<(), String> {
    let state = app.state::<SharedSettings>();
    let settings = state.lock().map_err(|_| crate::i18n::t("poke.settings"))?;
    RECORD_AVAILABLE.store(on, Ordering::SeqCst);
    if !on {
        return replace_shortcut(app, true, settings.record_shortcut.parse().ok(), None);
    }
    // A busy shortcut must not disable recording from the panel. A later opt-in can retry.
    let result = shortcut_change(&settings, true, &settings.record_shortcut, true)
        .and_then(|(old, new)| replace_shortcut(app, true, old, new));
    if let Err(err) = result { eprintln!("[dazi-desktop] failed to register recording shortcut: {err}"); }
    Ok(())
}

/// One setting changed, from the top bar (set_setting) or the panel's 设置 → 客户端 (panel_set_client_setting):
/// checked, put into effect and saved.
fn apply_setting(app: &AppHandle, key: &str, value: String) -> Result<(), String> {
    // The floating bar is shown or hidden at once, not at the next start.
    if key == "island_enabled" { return set_island_enabled(app, value.parse::<bool>().map_err(|_| crate::i18n::t("settings.invalidBoolean"))?) }
    let state = app.state::<SharedSettings>();
    let mut settings = state.lock().map_err(|_| crate::i18n::t("settings.unavailable").to_string())?;
    if key.starts_with("wake_") {
        let mut next = settings.clone();
        let boolean = || value.parse::<bool>().map_err(|_| crate::i18n::t("settings.invalidBoolean"));
        match key {
            "wake_enabled" => next.wake_enabled = boolean()?,
            "wake_dry_run" => next.wake_dry_run = boolean()?,
            "wake_claude" => next.wake_claude = boolean()?,
            "wake_codex" => next.wake_codex = boolean()?,
            "wake_antigravity" => next.wake_antigravity = boolean()?,
            "wake_interval_secs" => {
                next.wake_interval_secs = value.parse().ok()
                    .filter(|v| matches!(v, 30 | 60 | 120 | 300))
                    .ok_or(crate::i18n::t("settings.invalidInterval"))?;
            }
            _ => return Err(crate::i18n::t("settings.unsupported").into()),
        }
        save_settings(&app, &next)?;
        *settings = next;
        app.state::<Runtime>().check();
        return Ok(())
    }
    match key {
        "autostart" => { let enabled = value == "true"; update_autostart(&app.config().identifier, enabled)?; settings.autostart = enabled; }
        "close_action" if value == "tray" || value == "quit" => settings.close_action = value,
        "glass" if matches!(value.as_str(), "soft" | "regular" | "clear") || value.parse::<u8>().is_ok_and(|level| level <= 100) => settings.glass = value,
        "theme" if value == "light" || value == "dark" || value == "system" => settings.theme = value,
        "accent" if appearance::is_accent(&value) => settings.accent = value,
        "icon" if appearance::is_icon(&value) => settings.icon = appearance::icon_or_default(&value).into(),
        "shortcut" | "record_shortcut" => {
            let record = key == "record_shortcut";
            let available = RECORD_AVAILABLE.load(Ordering::SeqCst);
            let (old, new) = shortcut_change(&settings, record, &value, available)?;
            if !record || available {
                replace_shortcut(app, record, old, new)?;
            }
            if record { settings.record_shortcut = value; } else { settings.shortcut = value; }
        }
        "notify_sound" => settings.notify_sound = value.parse::<bool>().map_err(|_| crate::i18n::t("settings.invalidBoolean"))?,
        "island_fun" => settings.island_fun = value.parse::<bool>().map_err(|_| crate::i18n::t("settings.invalidBoolean"))?,
        "clock_reminders" => settings.clock_reminders = value.parse::<bool>().map_err(|_| crate::i18n::t("settings.invalidBoolean"))?,
        "notify_confirm" | "notify_personal" | "notify_other" => {
            panel::level(&value).ok_or(crate::i18n::t("notifications.invalidLevel"))?;
            match key { "notify_confirm" => settings.notify_confirm = value, "notify_personal" => settings.notify_personal = value, _ => settings.notify_other = value }
        }
        "handoff_agent" => settings.handoff_agent = wake::handoff_agent(&value).ok_or(crate::i18n::t("agent.unsupported"))?.into(),
        "poke_enter_style" if strong_poke::is_valid_poke_style(&value) => settings.poke_enter_style = value,
        "poke_sound_enabled" => settings.poke_sound_enabled = value.parse::<bool>().map_err(|_| crate::i18n::t("poke.toggle"))?,
        "poke_meeting_mode" => settings.poke_meeting_mode = value.parse::<bool>().map_err(|_| crate::i18n::t("poke.toggle"))?,
        _ => return Err(crate::i18n::t("settings.unsupported").into()),
    }
    let (theme, glass, accent, icon) = (settings.theme.clone(), settings.glass.clone(), settings.accent.clone(), appearance::icon_or_default(&settings.icon));
    let saved = save_settings(&app, &settings);
    drop(settings);
    if key == "glass" {
        if let Some(frame) = app.get_webview("chrome") { let _ = frame.eval(format!("window.dispatchEvent(new CustomEvent('shell-setting',{{detail:['glass','{glass}']}}))")); }
        if let Some(bar) = app.get_webview_window("island") { let _ = bar.eval("window.__islandRefresh&&window.__islandRefresh()"); }
    }
    if key == "theme" { push_theme_to_shell(&app, &theme); push_theme_to_page(&app, &theme); }
    if key == "accent" { push_accent(&app, &accent, true); }
    if key == "icon" {
        refresh_app_icon(&app);
        if let Some(frame) = app.get_webview("chrome") { let _ = frame.eval(format!("window.dispatchEvent(new CustomEvent('shell-setting',{{detail:['icon','{icon}']}}))")); }
    }
    if matches!(key, "icon" | "notify_sound" | "island_fun" | "clock_reminders") {
        notify_island(app);
    }
    if matches!(key, "poke_enter_style" | "poke_sound_enabled" | "poke_meeting_mode") {
        reconcile_strong_pokes(app, false, true);
    }
    saved
}

/// The top bar's view shows (or no longer shows) the strip that says a new version is ready: room is made for it.
#[tauri::command]
fn set_update_bar(webview: Webview, app: AppHandle, shown: bool) -> Result<(), String> {
    ensure_chrome(&webview)?;
    if UPDATE_BAR_UP.swap(shown, Ordering::SeqCst) == shown { return Ok(()) }
    layout_webviews(&app)
}

#[tauri::command]
fn window_action(webview: Webview, app: AppHandle, state: tauri::State<'_, SharedSettings>, action: String) -> Result<(), String> {
    ensure_chrome(&webview)?;
    let window = app.get_window("main").ok_or_else(|| crate::i18n::t("window.mainMissing").to_string())?;
    match action.as_str() {
        "min" => window.minimize().map_err(|e| e.to_string()),
        "max" => { if window.is_maximized().unwrap_or(false) { window.unmaximize() } else { window.maximize() }.map_err(|e| e.to_string()) }
        "close" => {
            if state.lock().map_err(|_| crate::i18n::t("settings.unavailable").to_string())?.close_action == "quit" { ALLOW_EXIT.store(true, Ordering::SeqCst); app.exit(0); }
            else { window.hide().map_err(|e| e.to_string())?; }
            Ok(())
        }
        _ => Err(crate::i18n::t("window.invalidAction").into()),
    }
}

#[tauri::command]
fn toggle_island(webview: Webview, app: AppHandle) -> Result<String, String> {
    ensure_chrome(&webview)?;
    Ok(toggle_island_enabled(&app)?.into())
}

/// From the client's own script in a page of Dazi, once that page can be looked at: the start screen gives way.
const PANEL_ZOOM_MIN: u16 = 80;
const PANEL_ZOOM_MAX: u16 = 150;
const PANEL_ZOOM_STEP: u16 = 10;

fn default_panel_zoom() -> u16 { 100 }

fn deserialize_panel_zoom<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<u16, D::Error> {
    // A malformed value here should never discard the rest of the settings file.
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(match value.as_i64() {
        Some(number) => number.clamp(0, i64::from(u16::MAX)) as u16,
        None if value.is_u64() => u16::MAX,
        None => default_panel_zoom(),
    })
}

fn normalize_panel_zoom(zoom: u16) -> u16 {
    let zoom = zoom.clamp(PANEL_ZOOM_MIN, PANEL_ZOOM_MAX);
    ((zoom + PANEL_ZOOM_STEP / 2) / PANEL_ZOOM_STEP) * PANEL_ZOOM_STEP
}

fn next_panel_zoom(current: u16, action: &str) -> Result<u16, String> {
    match action {
        "in" => Ok((current + PANEL_ZOOM_STEP).min(PANEL_ZOOM_MAX)),
        "out" => Ok((current - PANEL_ZOOM_STEP).max(PANEL_ZOOM_MIN)),
        "reset" => Ok(default_panel_zoom()),
        _ => Err(crate::i18n::t("settings.unavailable").into()),
    }
}
fn panel_zoom_for_page(url: Option<&url::Url>, ready: bool, saved: u16) -> u16 {
    if panel_zoom_allowed(url, ready) { saved } else { default_panel_zoom() }
}

fn saved_panel_zoom(app: &AppHandle) -> u16 {
    app.state::<SharedSettings>().lock()
        .map_or_else(|_| default_panel_zoom(), |settings| settings.panel_zoom)
}

fn apply_panel_zoom(app: &AppHandle, zoom_pct: u16) {
    if let Some(panel) = app.get_webview("panel") {
        let zoom = panel_zoom_for_page(panel.url().ok().as_ref(), panel_zoom_ready(), zoom_pct);
        let _ = panel.set_zoom(f64::from(zoom) / 100.0);
        let _ = panel.eval(format!(
            "window.__zhiyuanPanelZoom = {zoom}; window.dispatchEvent(new CustomEvent('shell-panel-zoom', {{ detail: {{ zoom: {zoom}, min: {PANEL_ZOOM_MIN}, max: {PANEL_ZOOM_MAX}, step: {PANEL_ZOOM_STEP} }} }}));"
        ));
    }
}

fn store_panel_zoom(
    state: &SharedSettings,
    available: bool,
    choose: impl FnOnce(u16) -> Result<u16, String>,
    save: impl FnOnce(&Settings) -> Result<(), String>,
) -> Result<u16, String> {
    if !available { return Err(crate::i18n::t("settings.unavailable").into()); }
    let mut settings = state.lock().map_err(|_| crate::i18n::t("settings.unavailable").to_string())?;
    let zoom = choose(settings.panel_zoom)?;
    if zoom != settings.panel_zoom {
        let mut next = settings.clone();
        next.panel_zoom = zoom;
        save(&next)?;
        *settings = next;
    }
    Ok(zoom)
}

// A panel URL can still be showing the sign-in screen after a session expires.
static PANEL_ZOOM_READY: AtomicBool = AtomicBool::new(false);

fn panel_zoom_ready() -> bool {
    PANEL_ZOOM_READY.load(Ordering::SeqCst) && !WIPING.load(Ordering::SeqCst)
}

fn panel_zoom_allowed(url: Option<&url::Url>, ready: bool) -> bool {
    ready && url.is_some_and(|u| panel::past_sign_in(panel_url(), u) && panel::panel_command_allowed(panel_url(), "panel", u))
}

fn panel_zoom_available(app: &AppHandle) -> bool {
    let url = app.get_webview("panel").and_then(|view| view.url().ok());
    panel_zoom_allowed(url.as_ref(), panel_zoom_ready())
}

fn set_panel_zoom_ready(app: &AppHandle, ready: bool) {
    if PANEL_ZOOM_READY.swap(ready, Ordering::SeqCst) != ready {
        let on_main = app.clone();
        let _ = app.run_on_main_thread(move || apply_panel_zoom(&on_main, saved_panel_zoom(&on_main)));
    }
}

fn request_panel_zoom_ready(app: &AppHandle) {
    if let Some(view) = app.get_webview("panel") {
        if view.url().is_ok_and(|url| panel::past_sign_in(panel_url(), &url)) {
            let _ = view.eval("window.dispatchEvent(new Event('shell-panel-zoom-probe'))");
        }
    }
}

fn change_panel_zoom(app: &AppHandle, choose: impl FnOnce(u16) -> Result<u16, String>) -> Result<u16, String> {
    let zoom = store_panel_zoom(
        &app.state::<SharedSettings>(), panel_zoom_available(app), choose, |next| save_settings(app, next),
    )?;
    // Serialize WebView and menu updates on the UI thread. Read again there so an older
    // queued update cannot reapply a value superseded by another shortcut or settings write.
    let app = app.clone();
    app.clone().run_on_main_thread(move || apply_panel_zoom(&app, saved_panel_zoom(&app)))
        .map_err(|err| err.to_string())?;
    Ok(zoom)
}

fn step_panel_zoom(app: &AppHandle, action: &str) -> Result<u16, String> {
    change_panel_zoom(app, |current| next_panel_zoom(current, action))
}

#[tauri::command]
fn panel_report_zoom_ready(webview: Webview, app: AppHandle, ready: bool) -> Result<(), String> {
    ensure_panel(&webview)?;
    set_panel_zoom_ready(&app, ready && !WIPING.load(Ordering::SeqCst));
    Ok(())
}

#[tauri::command]
fn panel_zoom_step(webview: Webview, app: AppHandle, action: String) -> Result<u16, String> {
    ensure_panel(&webview)?;
    step_panel_zoom(&app, &action)
}

#[tauri::command]
fn panel_ready(webview: Webview, app: AppHandle) -> Result<(), String> {
    ensure_panel(&webview)?;
    panel_is_ready(&app);
    Ok(())
}

fn panel_download(view: Webview, event: DownloadEvent<'_>) -> bool {
    if let DownloadEvent::Finished { path, success, .. } = event {
        // A Mac's WebView never says where the file went, also when it did come down. Nothing is said to the page
        // then: it has no file to offer, and the page says by itself that the download began. (Calling this a
        // failed download would be wrong.)
        if success && path.is_none() { return true }
        // Only a panel page is told: the view may have gone on to another page (the sign-in page) while the file
        // was coming down, and that page has no business with the file's name or its number.
        if !view.url().is_ok_and(|url| panel::panel_command_allowed(panel_url(), "panel", &url)) { return true }
        let mut bytes = [0u8; 16];
        let id = if getrandom::getrandom(&mut bytes).is_ok() {
            format!("{:032x}", u128::from_be_bytes(bytes))
        } else { String::new() };
        let saved = path.as_deref().filter(|_| success && !id.is_empty());
        let name = path.as_deref().and_then(Path::file_name).unwrap_or_default().to_string_lossy();
        if let Some(path) = saved {
            if let Ok(mut records) = view.state::<Mutex<panel::Downloads>>().lock() { records.record(&id, path.to_owned()); }
        }
        let _ = view.eval(panel::downloaded_script(&id, &name, saved.is_some(), saved.is_some_and(panel::can_open_download)));
    }
    true
}

fn show_download(path: &Path, open: bool, quiet: bool) -> Result<(), String> {
    if !path.is_file() { return Err(crate::i18n::t("download.gone").into()) }
    let refused = open && !panel::can_open_download(path);
    let reveal = !open || refused;
    if quiet {
        let action = if reveal { "在文件夹中显示" } else { "打开下载的文件" };
        let name = path.file_name().unwrap_or_default().to_string_lossy().replace(['\r', '\n'], " ");
        eprintln!("[dazi-desktop] （自测）{action}：{name}");
    } else {
        show_download_in_system(path, reveal)?;
    }
    if refused { return Err(crate::i18n::t("download.block").into()) }
    Ok(())
}

/// One of Windows' own programs by its full path (under the Windows folder, or its System32). A short name would
/// be looked for beside the client's own program first, and whatever lies there by that name would be started.
#[cfg(windows)]
fn windows_system_program(name: &str, system32: bool) -> Result<std::path::PathBuf, String> {
    let mut path = std::path::PathBuf::from(std::env::var_os("SystemRoot").filter(|root| Path::new(root).is_absolute()).ok_or(crate::i18n::t("download.system"))?);
    if system32 { path.push("System32"); }
    path.push(name);
    if path.is_file() { Ok(path) } else { Err(crate::i18n::t("download.program").into()) }
}

#[cfg(windows)]
fn show_download_in_system(path: &Path, reveal: bool) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    let mut command = if reveal {
        // Explorer reads its own command line: /select,"<path>" with the quotes around the path only. (A file name
        // on Windows cannot hold a quote.)
        let mut selection = std::ffi::OsString::from("/select,\"");
        selection.push(path);
        selection.push("\"");
        let mut command = Command::new(windows_system_program("explorer.exe", false)?);
        command.raw_arg(selection);
        command
    } else {
        let (program, args) = panel::windows_open_command(path.to_str().ok_or(crate::i18n::t("download.open"))?);
        let mut command = Command::new(windows_system_program(program, true)?);
        command.args(args);
        command
    };
    command.creation_flags(0x08000000).spawn().map(|_| ()).map_err(|_| {
        if reveal { crate::i18n::t("download.reveal") } else { crate::i18n::t("download.open") }.into()
    })
}

#[cfg(target_os = "macos")]
fn show_download_in_system(path: &Path, reveal: bool) -> Result<(), String> {
    let mut command = Command::new("/usr/bin/open");
    if reveal { command.arg("-R"); }
    if command.arg(path).output().is_ok_and(|output| output.status.success()) { Ok(()) }
    else { Err(if reveal { crate::i18n::t("download.reveal") } else { crate::i18n::t("download.open") }.into()) }
}

#[cfg(not(any(windows, target_os = "macos")))]
fn show_download_in_system(_path: &Path, _reveal: bool) -> Result<(), String> {
    Err(crate::i18n::t("download.os").into())
}

fn download_by_id(view: &Webview, id: &str, open: bool) -> Result<(), String> {
    let records = view.state::<Mutex<panel::Downloads>>();
    let path = records.lock().map_err(|_| crate::i18n::t("download.lock").to_string())?.path(id)?.to_owned();
    let quiet = selftest() && std::env::var("DAZI_NO_EXTERNAL_OPEN").as_deref() == Ok("1");
    show_download(&path, open, quiet)
}

#[tauri::command]
fn panel_download_open(webview: Webview, id: String) -> Result<(), String> {
    ensure_panel(&webview)?;
    download_by_id(&webview, &id, true)
}

#[tauri::command]
fn panel_download_reveal(webview: Webview, id: String) -> Result<(), String> {
    ensure_panel(&webview)?;
    download_by_id(&webview, &id, false)
}

/// What the start screen is to show, when its page asks (it may have missed being told).
#[tauri::command]
fn boot_state(webview: Webview) -> Result<&'static str, String> {
    ensure_chrome(&webview)?;
    Ok(boot::state(SPLASH_UP.load(Ordering::SeqCst), PANEL_READY.load(Ordering::SeqCst), LOAD_FAILED.load(Ordering::SeqCst)))
}

/// The start screen has faded out.
#[tauri::command]
fn splash_done(webview: Webview, app: AppHandle) -> Result<(), String> {
    ensure_chrome(&webview)?;
    if PANEL_READY.load(Ordering::SeqCst) { reveal_panel(&app); }
    Ok(())
}

/// 登录 on the welcome page: the confirmation page is opened in the person's own browser, where they are signed
/// in already, instead of asking them to scan again inside the client. Only a confirmation page of Dazi's own.
#[tauri::command]
fn panel_open_sign_in(webview: Webview, url: String) -> Result<(), String> {
    ensure_panel(&webview)?;
    let url = url::Url::parse(&url).map_err(|_| crate::i18n::t("link.invalid").to_string())?;
    if !panel::is_sign_in_confirm_url(panel_url(), &url) { return Err(crate::i18n::t("login.invalidConfirmation").into()) }
    // Only the host goes to the log: the address carries the confirmation code.
    eprintln!("[dazi-desktop] 在系统浏览器里打开登录确认页：{}", url.host_str().unwrap_or("?"));
    if selftest() || std::env::var("DAZI_NO_EXTERNAL_OPEN").as_deref() == Ok("1") { return Ok(()) }
    open_external(url.as_str())
}

/// 登录 on the welcome page, the way a desktop app signs in through the browser: the client listens on a port of
/// this computer only, opens Dazi's sign-in page in the person's own browser with that port and a secret made up for
/// this one sign-in, and waits for the browser to come back to the port with a one-time code. The page then trades
/// the code (with the secret) for its way into the panel. Nothing to compare, nothing to press in the browser when
/// the person is signed in there already. Five minutes at most; a newer sign-in ends an older one still waiting.
#[tauri::command]
async fn panel_sign_in_with_browser(webview: Webview, app: AppHandle, url: String) -> Result<serde_json::Value, String> {
    ensure_panel(&webview)?;
    let page = url::Url::parse(&url).map_err(|_| crate::i18n::t("login.invalidUrl").to_string())?;
    if !panel::is_sign_in_page_url(panel_url(), &page) { return Err(crate::i18n::t("login.origin").into()) }
    let quiet = selftest() || std::env::var("DAZI_NO_EXTERNAL_OPEN").as_deref() == Ok("1");
    let done = tauri::async_runtime::spawn_blocking(move || browser_sign_in(page, quiet)).await.map_err(|e| e.to_string())??;
    ensure_panel(&webview)?;
    show_and_focus_main(&app);
    Ok(done)
}
static SIGN_IN_TURN: AtomicU32 = AtomicU32::new(0);
fn browser_sign_in(mut page: url::Url, quiet: bool) -> Result<serde_json::Value, String> {
    use std::io::{Read, Write};
    let turn = SIGN_IN_TURN.fetch_add(1, Ordering::SeqCst) + 1;
    let mut secret = [0u8; 32];
    getrandom::getrandom(&mut secret).map_err(|_| crate::i18n::t("login.noEntropy").to_string())?;
    let state: String = secret.iter().map(|b| format!("{b:02x}")).collect();
    // On this computer only: nothing else on the network can reach it.
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).map_err(|e| crate::i18n::render("login.bindFailed", &[("e", &e)]))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    page.query_pairs_mut().append_pair("client_port", &port.to_string()).append_pair("client_state", &state);
    // Only the host goes to the log: the address carries the secret.
    eprintln!("[dazi-desktop] 在系统浏览器里打开登录页：{}", page.host_str().unwrap_or("?"));
    if !quiet { open_external(page.as_str())?; }
    let started = Instant::now();
    let answer = |stream: &mut std::net::TcpStream, status: &str, body: &str| {
        let title = i18n::t("login");
        let html = format!("<!doctype html><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\"><title>{title}</title><body style=\"margin:0;height:100vh;display:grid;place-items:center;font:16px/1.6 system-ui,-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;background:#111113;color:#f4f4f6\"><p style=\"text-align:center;padding:24px\">{body}</p>");
        let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n{html}", html.len());
        let _ = stream.flush();
    };
    loop {
        if SIGN_IN_TURN.load(Ordering::SeqCst) != turn { return Err(crate::i18n::t("login.replaced").into()) }
        if started.elapsed().as_secs() >= 300 { return Err(crate::i18n::t("login.timeout").into()) }
        let mut stream = match listener.accept() {
            Ok((stream, from)) if from.ip().is_loopback() => stream,
            Ok(_) => continue,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => { std::thread::sleep(std::time::Duration::from_millis(150)); continue }
            Err(e) => return Err(crate::i18n::render("login.browserWait", &[("e", &e)])),
        };
        let _ = stream.set_nonblocking(false);
        let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(3)));
        // The request line is all that is looked at; four kilobytes is far more than it takes.
        let (mut head, mut chunk) = (Vec::new(), [0u8; 1024]);
        while head.len() < 4096 && !head.windows(2).any(|w| w == b"\r\n") {
            match stream.read(&mut chunk) { Ok(n) if n > 0 => head.extend_from_slice(&chunk[..n]), _ => break }
        }
        let line = String::from_utf8_lossy(&head);
        let mut parts = line.lines().next().unwrap_or("").split(' ');
        let target = match (parts.next(), parts.next()) { (Some("GET"), Some(target)) => target, _ => { answer(&mut stream, "400 Bad Request", crate::i18n::t("login.invalidCallback")); continue } };
        match panel::sign_in_callback_code(target, &state) {
            Some(code) => {
                answer(&mut stream, "200 OK", i18n::t("login.done"));
                return Ok(serde_json::json!({ "code": code, "state": state }));
            }
            None => answer(&mut stream, "404 Not Found", crate::i18n::t("login.wrongAttempt")),
        }
    }
}

/// For 上报日志 in the panel: what the client itself knows, to go with the page's own report. The version, the
/// system, the update log and the last wakes. A wake's command line is left out (it can carry what was handed to
/// the assistant), and the whole is kept well under what the server takes.
#[tauri::command]
fn panel_diagnostics(webview: Webview, app: AppHandle) -> Result<serde_json::Value, String> {
    ensure_panel(&webview)?;
    let dir = server::instance(&app);
    let lines = |name: &str, most: usize, bytes: usize| -> Vec<String> {
        let Some(text) = dir.as_ref().and_then(|d| fs::read(d.join(name)).ok()).map(|b| String::from_utf8_lossy(&b).into_owned()) else { return Vec::new() };
        let (mut kept, mut size) = (Vec::new(), 0usize);
        for line in text.lines().rev().filter(|l| !l.trim().is_empty()).take(most) {
            size += line.len() + 1;
            if size > bytes { break }
            kept.push(line.to_owned());
        }
        kept.reverse();
        kept
    };
    let wake: Vec<serde_json::Value> = lines("wake-log.jsonl", 200, 48 * 1024).iter().filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok()).map(|mut v| { if let Some(o) = v.as_object_mut() { o.remove("command"); } v }).collect();
    Ok(serde_json::json!({
        "version": app.package_info().version.to_string(),
        "platform": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "update": lines("update-log.txt", 400, 48 * 1024),
        "wake": wake,
    }))
}

/// 重试 on the start screen: the main view opens its address again.
#[tauri::command]
fn boot_retry(webview: Webview, app: AppHandle) -> Result<(), String> {
    ensure_chrome(&webview)?;
    if PANEL_READY.load(Ordering::SeqCst) { return Ok(()) }
    LOAD_TRY.fetch_add(1, Ordering::SeqCst);
    LOAD_FAILED.store(false, Ordering::SeqCst);
    app.get_webview("panel").ok_or_else(|| crate::i18n::t("window.panelMissing").to_string())?.navigate(panel_url().clone()).map_err(|e| e.to_string())
}

/// Lets the next wipe run once this one is over, however it ended.
struct WipingGuard;
impl Drop for WipingGuard {
    fn drop(&mut self) { WIPING.store(false, Ordering::SeqCst); }
}

/// Clears everything the main view's WebView keeps (storage, cookies, caches of every site) and waits until the
/// WebView says it is done. wry's `clear_all_browsing_data` only starts it. The clearing is started on the main
/// thread, where its completion also arrives; the wait is on a blocking thread, so the main thread stays free.
async fn clear_panel_data(panel: &Webview) -> Result<(), String> {
    #[cfg(windows)]
    {
        let (tx, rx) = std::sync::mpsc::channel();
        let invoke_tx = tx.clone();
        panel.with_webview(move |platform| {
            let result = (|| {
                let core = unsafe { platform.controller().CoreWebView2()? };
                let profile = unsafe { core.cast::<webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_13>()?.Profile()? };
                let profile = profile.cast::<webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Profile2>()?;
                let callback_tx = invoke_tx.clone();
                let handler = webview2_com::ClearBrowsingDataCompletedHandler::create(Box::new(move |result| {
                    let _ = callback_tx.send(result.map_err(|error| error.to_string()));
                    Ok(())
                }));
                unsafe { profile.ClearBrowsingDataAll(&handler)?; }
                Ok::<(), windows_core::Error>(())
            })();
            if let Err(error) = result { let _ = invoke_tx.send(Err(error.to_string())); }
        }).map_err(|error| error.to_string())?;
        return tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(std::time::Duration::from_secs(20)))
            .await.map_err(|error| error.to_string())?
            .map_err(|_| crate::i18n::t("login.clearTimeout").to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        use block2::RcBlock;
        use objc2_foundation::{NSDate, MainThreadMarker};
        use objc2_web_kit::{WKWebView, WKWebsiteDataStore};
        let (tx, rx) = std::sync::mpsc::channel();
        panel.with_webview(move |platform| {
            let Some(mtm) = MainThreadMarker::new() else { let _ = tx.send(Err(crate::i18n::t("system.mainThread").into())); return };
            let webview = unsafe { &*(platform.inner() as *const WKWebView) };
            let store = unsafe { webview.configuration().websiteDataStore() };
            let types = unsafe { WKWebsiteDataStore::allWebsiteDataTypes(mtm) };
            let date = NSDate::dateWithTimeIntervalSince1970(0.0);
            let handler = RcBlock::new(move || { let _ = tx.send(Ok(())); });
            unsafe { store.removeDataOfTypes_modifiedSince_completionHandler(&types, &date, &handler); }
        }).map_err(|error| error.to_string())?;
        return tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(std::time::Duration::from_secs(20)))
            .await.map_err(|error| error.to_string())?
            .map_err(|_| crate::i18n::t("login.clearTimeout").to_string())?;
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        panel.clear_all_browsing_data().map_err(|error| error.to_string())?;
        Ok(())
    }
}

/// Forgets every sign-in on this computer: closes the sign-in windows, (with `leave_page`) takes the main view to
/// `about:blank` so no page of Dazi is alive to write a session back, clears the WebView's data and waits for it,
/// empties what the floating bar shows, and (with `leave_page`) opens the welcome page again. On a failure the
/// main view is taken back to the welcome page as well; nobody is left on a blank page.
async fn forget_everything(app: &AppHandle, leave_page: bool) -> Result<(), String> {
    if WIPING.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() {
        return Err(crate::i18n::t("login.clearing").into());
    }
    let _guard = WipingGuard;
    close_sign_in_windows(app);
    let panel = app.get_webview("panel").ok_or_else(|| crate::i18n::t("window.panelMissing").to_string())?;
    if leave_page && !panel.url().is_ok_and(|url| panel::is_blank(&url)) {
        let (tx, rx) = std::sync::mpsc::channel();
        if let Ok(mut waiting) = BLANK_LOADED.lock() { *waiting = Some(tx); }
        let blank_result = panel.navigate("about:blank".parse().unwrap()).map_err(|error| error.to_string());
        if let Err(error) = blank_result {
            if let Ok(mut waiting) = BLANK_LOADED.lock() { *waiting = None; }
            let _ = panel.navigate(panel_url().clone());
            return Err(error);
        }
        let blank_loaded = tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(std::time::Duration::from_secs(3))).await;
        if let Ok(mut waiting) = BLANK_LOADED.lock() { *waiting = None; }
        if !matches!(blank_loaded, Ok(Ok(()))) && server::SWITCHING.load(Ordering::SeqCst) { return Err(crate::i18n::t("security.page").into()); }
        if !matches!(blank_loaded, Ok(Ok(()))) { eprintln!("[dazi-desktop] about:blank 加载等待超时，继续清理"); }
    }
    if let Err(error) = clear_panel_data(&panel).await {
        if leave_page { let _ = panel.navigate(panel_url().clone()); }
        return Err(if error == crate::i18n::t("login.clearTimeout") { error } else { crate::i18n::render("login.clearFailed", &[("error", &error)]) });
    }
    recording::reset(app);
    set_panel_settings(app, false);
    THEME_SEED.store(true, Ordering::SeqCst);
    {
        let shared = app.state::<SharedPanel>();
        let mut state = shared.lock().map_err(|_| crate::i18n::t("panel.stateMissing").to_string())?;
        state.count = 0;
        state.duty = false;
        state.items.clear();
        state.urgent = None;
        state.held.clear();
    }
    if let Ok(mut rt) = app.state::<SharedStrongPokes>().lock() {
        *rt = strong_poke::StrongPokeRuntime::default();
    }
    hide_poke_window(app);

    if let Some(bar) = app.get_webview_window("island") { let _ = bar.eval("window.__islandRefresh&&window.__islandRefresh()"); }
    if leave_page && !server::SWITCHING.load(Ordering::SeqCst) { panel.navigate(panel_url().clone()).map_err(|error| error.to_string())?; }
    Ok(())
}

/// 清理客户端 WebView 的登录状态和站点数据。
/// 不访问服务器，别处的登录不受影响。
#[tauri::command]
async fn sign_out(webview: Webview, app: AppHandle) -> Result<(), String> {
    ensure_chrome(&webview)?;
    forget_everything(&app, true).await
}

/// 清理客户端 WebView 的登录状态和站点数据。
/// 不访问服务器，别处的登录不受影响。
#[tauri::command]
async fn panel_sign_out(webview: Webview, app: AppHandle) -> Result<(), String> {
    ensure_panel(&webview)?;
    forget_everything(&app, true).await
}

/// 清理客户端 WebView 的登录状态和站点数据。
/// 不访问服务器，别处的登录不受影响，当前欢迎页保持不动以便随后扫码。
#[tauri::command]
async fn panel_forget_sign_in(webview: Webview, app: AppHandle) -> Result<(), String> {
    ensure_panel(&webview)?;
    forget_everything(&app, false).await
}

/// What the floating bar shows.
#[derive(Serialize)]
struct IslandState {
    theme: String,
    glass: String,
    accent: String,
    /// 用户选的搭子图形。
    icon: String,
    count: u32,
    duty: bool,
    /// The newest five unread.
    items: Vec<panel::InboxItem>,
    /// The last hand-over or wake result.
    note: String,
    /// The card grows upwards (the bar is in the lower half of the screen).
    up: bool,
    dnd_until: u64,
    sound: bool,
    fun: bool,
    clock: bool,
    /// The agent being started on something just handed over, while the result is not in.
    working: Option<String>,
    /// The newer version that is downloaded and ready to be installed, if there is one.
    update: Option<String>,
    /// Whether to skip the peek while keeping the update in the menu.
    update_silent: bool,
    /// How many agent seats are in order, when wakes are on and there are seats to look at.
    assistants: Option<u32>,
    alert: Option<IslandAlert>,
    urgent: Option<String>,
    /// Small acts to show one after another: only ever said by a copy under test (`selftest_acts`).
    acts: Option<String>,
    /// 当前机器是否有可用的顶部停靠槽（全系 Mac 为 true，Windows 为 false）。
    notch_available: bool,
    /// 当前悬浮条是否处于顶部固定态。
    notch_docked: bool,
    /// 锁定态下被临时拖离顶部或飞回途中时为 true。
    notch_drag_away: bool,
    /// 顶部物理挖孔逻辑宽度（pt；无挖孔屏为 0）。
    notch_width: f64,
    /// 顶部停靠样式："" | "island" | "notch" | "menubar"。
    notch_style: String,
    /// 顶部安全区逻辑高度（pt；无挖孔屏为 0）。
    notch_safe_top: f64,
    /// 所在屏幕菜单栏逻辑高度（pt）。
    notch_menu_bar: f64,
    /// 菜单栏左右可用半宽上限（pt）。
    notch_max_half_w: f64,
    /// 系统“自然滚动”开关（Mac 实时读取，其余平台 true）。
    natural_scroll: bool,
    /// 当前收进灵动岛等待处理的强力拍一拍数量（防投屏拦截 / 手动收起 / 稍后再弹）。
    strong_poke_count: usize,
    /// 当前是否处于防投屏 / 开会保护态导致强拍暂存灵动岛。
    strong_poke_protected: bool,
    /// 灵动岛强拍横幅文案。
    strong_poke_label: String,
    /// 手动「开会中（防投屏）」保护态开关。
    meeting_mode: bool,
}

#[tauri::command]
fn get_island_state(webview: Webview, app: AppHandle, settings: tauri::State<'_, SharedSettings>, state: tauri::State<'_, SharedPanel>, runtime: tauri::State<'_, Runtime>) -> Result<IslandState, String> {
    ensure_island(&webview)?;
    let offer = update_view(&app);
    let update_silent = offer.silent;
    let update = Some(offer).filter(|u| u.ready && !u.version.is_empty()).map(|u| u.version);
    let (theme, glass, accent, icon, dnd_until, sound, fun, clock, meeting_mode) = { let s = settings.lock().map_err(|_| crate::i18n::t("settings.unavailable").to_string())?; (s.theme.clone(), s.glass.clone(), appearance::accent_or_default(&s.accent).to_string(), appearance::icon_or_default(&s.icon).to_string(), s.dnd_until, s.notify_sound, s.island_fun, s.clock_reminders, s.poke_meeting_mode) };
    let (strong_poke_count, strong_poke_protected, strong_poke_label) = app
        .try_state::<SharedStrongPokes>()
        .and_then(|sp| sp.lock().ok().and_then(|rt| rt.last_badge.clone()))
        .map(|b| (b.count, b.protected, b.label))
        .unwrap_or((0, false, String::new()));
    let status = runtime.status();
    let (up, notch_available, notch_docked, notch_drag_away, notch_width, notch_style, notch_safe_top, notch_menu_bar, notch_max_half_w) = ISLAND
        .lock()
        .map(|rt| (rt.up, rt.notch_available, rt.docked, rt.drag_away, rt.notch_width, rt.notch_style.to_string(), rt.notch_safe_top, rt.notch_menu_bar, rt.notch_max_half_w))
        .unwrap_or((false, false, false, false, 0., String::new(), 0., 0., 0.));
    #[cfg(target_os = "macos")]
    let natural_scroll = mac_island::natural_scroll_enabled();
    #[cfg(not(target_os = "macos"))]
    let natural_scroll = true;
    let st = state.lock().map_err(|_| crate::i18n::t("panel.stateMissing").to_string())?;
    Ok(IslandState {
        theme,
        glass,
        accent,
        icon,
        count: st.count,
        duty: st.duty,
        items: st.items.iter().take(5).cloned().collect(),
        note: status.island_text(),
        up,
        dnd_until,
        sound,
        fun,
        clock,
        working: runtime.working(),
        update,
        update_silent,
        assistants: status.assistants_online(),
        alert: st.alert.clone(),
        urgent: st.urgent.clone(),
        acts: selftest_acts(),
        notch_available,
        notch_docked,
        notch_drag_away,
        notch_width,
        notch_style,
        notch_safe_top,
        notch_menu_bar,
        notch_max_half_w,
        natural_scroll,
        strong_poke_count,
        strong_poke_protected,
        strong_poke_label,
        meeting_mode,
    })
}

/// The floating bar's page says where the bar is inside its window now (it changes shape there). Only that part
/// of the window takes the mouse.
#[tauri::command]
fn island_hit(
    webview: Webview,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    idle: bool,
    strict: Option<bool>,
    drop_x: Option<f64>,
    drop_y: Option<f64>,
    drop_w: Option<f64>,
    drop_h: Option<f64>,
    view_w: Option<f64>,
    view_h: Option<f64>,
    dpr: Option<f64>,
) -> Result<(), String> {
    ensure_island(&webview)?;
    // The free-floating bar's page also says how big it is itself and its pixel ratio: the bar is in the middle of
    // the page as it really is, which is not always the window's nominal size at the window's scale.
    let view = match (view_w, view_h, dpr) {
        (Some(vw), Some(vh), Some(d)) if strict != Some(true) => island::checked_view(vw, vh, d),
        _ => None,
    };
    let hit = match view {
        Some((vw, vh, _)) => island::checked_hit_in(x, y, w, h, vw, vh),
        None => island::checked_hit(x, y, w, h),
    }.ok_or(crate::i18n::t("bar.bounds"))?;
    let drop_rect = match (drop_x, drop_y, drop_w, drop_h) {
        (Some(dx), Some(dy), Some(dw), Some(dh)) => Some(island::checked_hit(dx, dy, dw, dh).ok_or(crate::i18n::t("island.bounds"))?),
        (None, None, None, None) => None,
        _ => return Err(crate::i18n::t("island.bounds").to_string()),
    };
    let mut rt = ISLAND.lock().map_err(|_| crate::i18n::t("island.stateMissing").to_string())?;
    #[cfg(target_os = "macos")]
    let refresh_notch = rt.strict_hit || strict == Some(true) || mac_island::NOTCH_MONITORED.load(Ordering::Relaxed);
    rt.hit = hit;
    rt.hit_view_w = view.map(|v| v.0);
    rt.strict_hit = strict.unwrap_or(false);
    rt.notch_drop = if rt.strict_hit { drop_rect } else { None };
    rt.idle = idle;
    drop(rt);
    #[cfg(target_os = "macos")]
    if refresh_notch { mac_island::refresh_notch_input(webview.app_handle(), true); }
    Ok(())
}

/// The page has hidden the bar for a moment: the window jumps to where the bar, now growing the other way, is
/// in the same place on the screen.
#[tauri::command]
fn island_placed(webview: Webview, app: AppHandle) -> Result<bool, String> {
    ensure_island(&webview)?;
    let window = app.get_webview_window("island").ok_or_else(|| crate::i18n::t("island.unavailable").to_string())?;
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let (to, up) = {
        let mut rt = ISLAND.lock().map_err(|_| crate::i18n::t("island.stateMissing").to_string())?;
        let to = rt.pending.take().map(|(anchor, up)| {
            let to = island::origin(anchor, up, scale);
            rt.up = up;
            rt.last_pos = to;
            rt.moved_at = None;
            to
        });
        (to, rt.up)
    };
    if let Some(to) = to { let _ = window.set_position(PhysicalPosition::new(to.0, to.1)); }
    Ok(up)
}

/// A click on the floating bar: the main window comes to the front; with a row's message number (one of those the
/// page reported), the panel opens that conversation.
#[tauri::command]
fn island_open(webview: Webview, app: AppHandle, state: tauri::State<'_, SharedPanel>, id: Option<String>) -> Result<(), String> {
    ensure_island(&webview)?;
    let known = match &id {
        Some(id) => {
            let mut st = state.lock().map_err(|_| crate::i18n::t("panel.stateMissing").to_string())?;
            deal_with(&mut st, id);
            st.items.iter().any(|item| &item.id == id)
        }
        None => false,
    };
    show_and_focus_main(&app);
    if let (true, Some(id)) = (known, id) { locate_in_panel(&app, &id); }
    Ok(())
}

/// 交给 AI on a row of the floating bar: the same local start as 转给 AI in the panel, with the agent of the
/// 活怎么交给 AI setting. Only for a message between two people that the page reported (its number is a UUID).
#[tauri::command]
fn island_handoff(webview: Webview, app: AppHandle, settings: tauri::State<'_, SharedSettings>, state: tauri::State<'_, SharedPanel>, runtime: tauri::State<'_, Runtime>, id: String) -> Result<(), String> {
    ensure_island(&webview)?;
    if !wake::is_message_id(&id) { return Err(crate::i18n::t("message.invalidId").into()); }
    {
        let mut st = state.lock().map_err(|_| crate::i18n::t("panel.stateMissing").to_string())?;
        if !st.items.iter().any(|item| item.id == id && item.kind == panel::Kind::Direct) { return Err(crate::i18n::t("message.notUnread").into()); }
        deal_with(&mut st, &id);
    }
    let default = settings.lock().map_err(|_| crate::i18n::t("settings.unavailable").to_string())?.handoff_agent.clone();
    let agent = wake::pick_handoff_agent(None, &default)?;
    let home = server::instance(&app).ok_or(crate::i18n::t("server.unconfigured"))?;
    // The panel page is asked to press its own 转给 AI for that message, so that the server records the hand-over
    // as it does for a click in the panel; its request then comes by like any other (panel_handoff) and starts
    // the agent. If it does not come within a few seconds, the client starts the agent itself and says that the
    // panel has no record of it.
    runtime.await_panel(Awaited { agent: agent.into(), id: id.clone(), home, since: Instant::now() });
    if let Some(view) = app.get_webview("panel") {
        let _ = view.eval(format!("window.__zhiyuanShell&&window.__zhiyuanShell.handoff&&window.__zhiyuanShell.handoff('{id}','{agent}')"));
    }
    Ok(())
}

/// The person has dealt with the strong reminder on the bar (closed the card, or pressed its row). The bar says which
/// message it was showing (`id`), so that one that took the card in the meantime is not taken for it; without a
/// number, the one on the card now. Another one that opened the card earlier and still waits opens it again
/// (outside do-not-disturb).
#[tauri::command]
fn island_ack(webview: Webview, app: AppHandle, settings: tauri::State<'_, SharedSettings>, state: tauri::State<'_, SharedPanel>, id: Option<String>) -> Result<(), String> {
    ensure_island(&webview)?;
    let (levels, dnd) = { let s = settings.lock().map_err(|_| crate::i18n::t("poke.settings").to_string())?; (panel::Levels::from_settings(&s.notify_confirm, &s.notify_personal, &s.notify_other), panel::dnd_active(s.dnd_until, unix_now())) };
    let again = {
        let mut st = state.lock().map_err(|_| crate::i18n::t("poke.panel").to_string())?;
        if let Some(id) = id.or_else(|| st.urgent.clone()) { deal_with(&mut st, &id); }
        !dnd && resurface_held(&mut st, &levels)
    };
    if again { if let Some(bar) = app.get_webview_window("island") { let _ = bar.eval("window.__islandRefresh&&window.__islandRefresh()"); } }
    Ok(())
}

/// 勿扰 from the bar's menu: `hour`, `morning` (8 tomorrow by the person's own clock) or `off`.
#[tauri::command]
fn island_set_dnd(webview: Webview, app: AppHandle, settings: tauri::State<'_, SharedSettings>, choice: String, offset_minutes: i32) -> Result<u64, String> {
    ensure_island(&webview)?;
    let until = panel::dnd_until(&choice, unix_now(), offset_minutes)?;
    let mut s = settings.lock().map_err(|_| crate::i18n::t("settings.unavailable").to_string())?;
    let mut next = s.clone();
    next.dnd_until = until;
    save_settings(&app, &next)?;
    *s = next;
    drop(s);

    notify_island(&app);
    reconcile_strong_pokes(&app, false, true);
    Ok(until)
}

/// The strong reminder's two notes, switched on or off from the bar's menu.
#[tauri::command]
fn island_set_sound(webview: Webview, app: AppHandle, settings: tauri::State<'_, SharedSettings>, on: bool) -> Result<(), String> {
    ensure_island(&webview)?;
    let mut s = settings.lock().map_err(|_| crate::i18n::t("settings.unavailable").to_string())?;
    let mut next = s.clone();
    next.notify_sound = on;
    save_settings(&app, &next)?;
    *s = next;
    drop(s);
    if let Some(frame) = app.get_webview("chrome") { let _ = frame.eval(format!("window.dispatchEvent(new CustomEvent('shell-setting',{{detail:['notify_sound',{on}]}}))")); }
    notify_island(&app);
    Ok(())
}

/// 原生播放灵动岛强提醒双音（macOS NSSound / Windows PlaySoundW），播完即释放音频设备。
#[tauri::command]
fn island_play_chime(webview: Webview, app: AppHandle, settings: tauri::State<'_, SharedSettings>) -> Result<(), String> {
    ensure_island(&webview)?;
    let allowed = settings
        .lock()
        .map(|s| s.notify_sound && !panel::dnd_active(s.dnd_until, unix_now()))
        .unwrap_or(false);
    if allowed {
        sound::play_chime(&app);
    }
    Ok(())
}

/// 提醒设置 in the bar's menu: the main window comes to the front with the panel's 设置 open at 客户端 → 消息提醒.
/// The line about a new version that is ready opens it at the version instead (`about`), where 重启更新 is.
#[tauri::command]
fn island_open_settings(webview: Webview, app: AppHandle, at: Option<String>) -> Result<(), String> {
    ensure_island(&webview)?;
    open_panel_settings(&app, if at.as_deref() == Some("about") { "about" } else { "notify" });
    Ok(())
}

/// Quit Dazi (退出搭子) in the bar's menu.
#[tauri::command]
fn island_quit(webview: Webview, app: AppHandle) -> Result<(), String> {
    ensure_island(&webview)?;
    ALLOW_EXIT.store(true, Ordering::SeqCst);
    app.exit(0);
    Ok(())
}

fn effective_top_pinned(s: &Settings) -> Option<bool> {
    s.island_top_pinned.or(s.island_notch_docked)
}

fn current_top_cutout(preferred_monitor: Option<&str>, screen_pos: Option<(i32, i32)>) -> Option<island::TopCutout> {
    #[cfg(target_os = "macos")]
    { mac_island::cached_top_cutout_for(preferred_monitor, screen_pos) }
    #[cfg(not(target_os = "macos"))]
    { let _ = (preferred_monitor, screen_pos); None }
}

fn screen_key_for_pos(screen_pos: (i32, i32)) -> Option<String> {
    #[cfg(target_os = "macos")]
    { mac_island::screen_key_for_pos(screen_pos) }
    #[cfg(not(target_os = "macos"))]
    { let _ = screen_pos; None }
}

fn resolve_live_slot(slot: &island::TopCutout) -> Option<island::TopCutout> {
    #[cfg(target_os = "macos")]
    { mac_island::resolve_live_slot(slot) }
    #[cfg(not(target_os = "macos"))]
    { let _ = slot; None }
}

fn slot_for_key(key: &str) -> Option<island::TopCutout> {
    #[cfg(target_os = "macos")]
    { mac_island::slot_for_key(key) }
    #[cfg(not(target_os = "macos"))]
    { let _ = key; None }
}

fn refresh_top_cutout(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    { mac_island::refresh_top_cutout_sync_if_main(app); }
    #[cfg(not(target_os = "macos"))]
    { let _ = app; }
}

fn sync_island_level(app: &AppHandle, docked: bool) {
    sync_island_level_guarded(app, docked, None);
}

fn sync_island_level_guarded(app: &AppHandle, docked: bool, flight_id: Option<u64>) {
    #[cfg(target_os = "macos")]
    {
        let guard = flight_id.map(|id| (&FLIGHT_GEN, id));
        mac_island::sync_island_window_level_guarded(app, docked, guard);
    }
    #[cfg(not(target_os = "macos"))]
    { let _ = (app, docked, flight_id); }
}

fn set_island_origin_pt(app: &AppHandle, window: &tauri::WebviewWindow, pt: (f64, f64), force: bool, flight_id: Option<u64>) {
    #[cfg(target_os = "macos")]
    {
        let _ = window;
        let guard = flight_id.map(|id| (&FLIGHT_GEN, id));
        mac_island::set_island_window_origin_pt(app, pt.0, pt.1, force, guard);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, force);
        if flight_id.is_some_and(|id| current_flight_gen() != id) {
            return;
        }
        let _ = window.set_position(tauri::LogicalPosition::new(pt.0, pt.1));
    }
}

/// 将悬浮条按目标显示器的缩放比例精确移动到目标物理原点（macOS 经全局逻辑坐标避免跨缩放落偏），返回移动后的实际物理坐标。
fn move_island_to_monitor_physical(window: &tauri::WebviewWindow, to: (i32, i32), target_scale: f64) -> (i32, i32) {
    #[cfg(target_os = "macos")]
    {
        let s = target_scale.max(0.5);
        let _ = window.set_position(tauri::LogicalPosition::new(to.0 as f64 / s, to.1 as f64 / s));
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = target_scale;
        let _ = window.set_position(PhysicalPosition::new(to.0, to.1));
    }
    window.outer_position().map(|p| (p.x, p.y)).unwrap_or(to)
}

fn apply_slot_to_rt(rt: &mut IslandRt, slot: Option<&island::TopCutout>) {
    rt.notch_available = slot.is_some();
    if let Some(c) = slot {
        rt.notch_width = c.width_pt;
        rt.notch_style = island::notch_style(c);
        rt.notch_safe_top = c.safe_top_pt;
        rt.notch_menu_bar = c.menu_bar_pt;
        rt.notch_max_half_w = c.max_half_w_pt;
    } else {
        rt.notch_width = 0.;
        rt.notch_style = "";
        rt.notch_safe_top = 0.;
        rt.notch_menu_bar = 0.;
        rt.notch_max_half_w = 0.;
    }
}

fn monitor_scale_for_cutout(app: &AppHandle, cutout: &island::TopCutout, fallback: f64) -> f64 {
    app.available_monitors()
        .unwrap_or_default()
        .into_iter()
        .find(|m| m.position().x == cutout.screen.x && m.position().y == cutout.screen.y)
        .map(|m| m.scale_factor())
        .filter(|s| s.is_finite() && *s > 0.0)
        .unwrap_or(fallback)
}

fn place_island_at_notch(app: &AppHandle, window: &tauri::WebviewWindow, cutout: &island::TopCutout) -> (i32, i32) {
    place_island_at_notch_guarded(app, window, cutout, None)
}

fn place_island_at_notch_guarded(
    app: &AppHandle,
    window: &tauri::WebviewWindow,
    cutout: &island::TopCutout,
    flight_id: Option<u64>,
) -> (i32, i32) {
    if flight_id.is_some_and(|id| current_flight_gen() != id) {
        return window.outer_position().map(|p| (p.x, p.y)).unwrap_or((0, 0));
    }
    sync_island_level_guarded(app, true, flight_id);
    let (ox_pt, oy_pt) = island::notch_window_origin_pt(cutout);
    if flight_id.is_some() {
        set_island_origin_pt(app, window, (ox_pt, oy_pt), true, flight_id);
    } else {
        let _ = window.set_position(tauri::LogicalPosition::new(ox_pt, oy_pt));
    }
    if let Ok(actual) = window.outer_position() {
        return (actual.x, actual.y);
    }
    let scale = monitor_scale_for_cutout(app, cutout, window.scale_factor().unwrap_or(1.));
    island::origin(island::notch_anchor(cutout, scale), false, scale)
}

fn pick_monitor_index(monitors: &[(Option<&str>, island::Rect)], at: (i32, i32), saved_monitor: Option<&str>) -> Option<usize> {
    if let Some(target) = saved_monitor.filter(|s| !s.is_empty()) {
        if let Some(idx) = monitors.iter().position(|(name, work)| *name == Some(target) && work.contains(at.0, at.1)) {
            return Some(idx);
        }
        if target.starts_with("display:") {
            if let Some(idx) = monitors.iter().position(|(name, _)| *name == Some(target)) {
                return Some(idx);
            }
        }
    }
    monitors.iter().position(|(_, work)| work.contains(at.0, at.1))
}

fn find_monitor_for_anchor(app: &AppHandle, at: (i32, i32), saved_monitor: Option<&str>) -> Option<tauri::Monitor> {
    let monitors = app.available_monitors().unwrap_or_default();
    let use_display_key = saved_monitor.is_some_and(|s| s.starts_with("display:"));
    let names: Vec<Option<String>> = monitors
        .iter()
        .map(|m| {
            if use_display_key {
                screen_key_for_pos((m.position().x, m.position().y)).or_else(|| m.name().cloned())
            } else {
                m.name().cloned()
            }
        })
        .collect();
    let views: Vec<(Option<&str>, island::Rect)> = monitors.iter().zip(names.iter()).map(|(m, name)| {
        let a = m.work_area();
        (name.as_deref(), island::Rect { x: a.position.x, y: a.position.y, w: a.size.width as i32, h: a.size.height as i32 })
    }).collect();
    let idx = pick_monitor_index(&views, at, saved_monitor)?;
    monitors.into_iter().nth(idx)
}

fn mouse_left_down() -> bool {
    #[cfg(target_os = "macos")]
    {
        mac_island::mouse_left_down()
    }
    #[cfg(windows)]
    {
        unsafe {
            #[link(name = "user32")]
            extern "system" {
                fn GetAsyncKeyState(vkey: i32) -> i16;
                fn GetSystemMetrics(nindex: i32) -> i32;
            }
            let vk = if GetSystemMetrics(23) != 0 { 0x02 } else { 0x01 };
            (GetAsyncKeyState(vk) as u16 & 0x8000) != 0
        }
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        false
    }
}

/// 标记用户显式拖拽并直接启动原生窗口拖拽；如正在执行弹簧回飞则立即无缝打断。
#[tauri::command]
fn island_begin_drag(webview: Webview, app: AppHandle) -> Result<(), String> {
    ensure_island(&webview)?;
    let window = app.get_webview_window("island").ok_or_else(|| crate::i18n::t("island.unavailable").to_string())?;
    let _ = bump_flight_gen();
    if let Ok(mut rt) = ISLAND.lock() {
        rt.flight = None;
        rt.pending_fly = None;
        rt.user_drag_at = Some(Instant::now());
    }
    wake_island_worker(false);
    if let Err(err) = window.start_dragging() {
        if let Ok(mut rt) = ISLAND.lock() {
            rt.user_drag_at = None;
        }
        return Err(format!("{}: {err}", crate::i18n::t("island.dock.dragFailed")));
    }
    Ok(())
}

/// 下半屏（up=true）右键固定回顶部时，页面隐身翻转完成后的回执：同步完成原点补偿并正式起飞。
#[tauri::command]
fn island_commit_fly_top(webview: Webview, app: AppHandle) -> Result<(), String> {
    ensure_island(&webview)?;
    let window = app.get_webview_window("island").ok_or_else(|| crate::i18n::t("island.unavailable").to_string())?;
    let start_pt = {
        let mut rt = ISLAND.lock().map_err(|_| crate::i18n::t("island.stateMissing").to_string())?;
        if let Some(mut f) = rt.pending_fly.take() {
            let now = Instant::now();
            f.started_at = now;
            f.last_step = now;
            let pt = f.pos_pt;
            rt.up = false;
            rt.flight = Some(f);
            Some(pt)
        } else {
            None
        }
    };
    if let Some((x, y)) = start_pt {
        let _ = window.set_position(tauri::LogicalPosition::new(x, y));
    }
    wake_island_worker(false);
    Ok(())
}

/// 悬浮条右键菜单：一键固定回顶部（120Hz 弹簧斜飞归位）或解锁位置（柔和滑落至菜单栏下方自由拖动）。
#[tauri::command]
fn island_set_notch_docked(webview: Webview, app: AppHandle, settings: tauri::State<'_, SharedSettings>, on: bool) -> Result<(), String> {
    ensure_island(&webview)?;
    refresh_top_cutout(&app);
    let window = app.get_webview_window("island").ok_or_else(|| crate::i18n::t("island.unavailable").to_string())?;
    let cur_mon = window.current_monitor().ok().flatten();
    let cur_mon_pos = cur_mon.as_ref().map(|m| (m.position().x, m.position().y));
    let cur_mon_name = cur_mon.as_ref().and_then(|m| m.name().cloned());
    let cur_mon_key = cur_mon_pos.and_then(screen_key_for_pos).or_else(|| cur_mon_name.clone());

    if on {
        let saved_mon = settings.lock().ok().and_then(|s| s.island_monitor.clone());
        let cutout = current_top_cutout(cur_mon_key.as_deref().or(saved_mon.as_deref()), cur_mon_pos)
            .ok_or_else(|| crate::i18n::t("island.dock.unsupported").to_string())?;
        {
            let mut s = settings.lock().map_err(|_| crate::i18n::t("settings.unavailable").to_string())?;
            let mut next = s.clone();
            next.island_top_pinned = Some(true);
            if cur_mon_key.is_some() {
                next.island_monitor = cur_mon_key.clone();
            }
            save_settings(&app, &next)?;
            *s = next;
        }
        let scale = window.scale_factor().unwrap_or(1.).max(0.5);
        let raw_pt = window
            .outer_position()
            .map(|p| (p.x as f64 / scale, p.y as f64 / scale))
            .unwrap_or_else(|_| island::notch_window_origin_pt(&cutout));
        let was_up = ISLAND.lock().map(|rt| rt.up).unwrap_or(false);
        let start_pt = island::normalize_up_origin_pt(raw_pt, was_up);
        let target_pt = island::notch_window_origin_pt(&cutout);
        let dist = (start_pt.0 - target_pt.0).hypot(start_pt.1 - target_pt.1);

        let flight_id = bump_flight_gen();
        sync_island_level(&app, true);
        if dist <= 2.0 {
            let to = place_island_at_notch(&app, &window, &cutout);
            if let Ok(mut rt) = ISLAND.lock() {
                rt.docked = true;
                rt.drag_away = false;
                rt.up = false;
                rt.pending = None;
                rt.flight = None;
                rt.pending_fly = None;
                rt.last_pos = to;
                rt.moved_at = None;
                rt.user_drag_at = None;
                apply_slot_to_rt(&mut rt, Some(&cutout));
            }
            let _ = window.eval("window.__islandLandTop&&window.__islandLandTop()");
        } else {
            let now = Instant::now();
            let target_key = cur_mon_key.clone().or_else(|| screen_key_for_pos((cutout.screen.x, cutout.screen.y)));
            let flight = IslandFlight {
                id: flight_id,
                pos_pt: start_pt,
                vel_pt: (0., 0.),
                target_pt,
                target_key,
                target_slot: Some(cutout),
                clamp_min_y: Some(target_pt.1),
                dock_on_arrive: true,
                land_notified: false,
                started_at: now,
                last_step: now,
            };
            if let Ok(mut rt) = ISLAND.lock() {
                rt.docked = true;
                rt.drag_away = true;
                rt.pending = None;
                rt.moved_at = None;
                rt.user_drag_at = None;
                apply_slot_to_rt(&mut rt, Some(&cutout));
                if was_up {
                    rt.flight = None;
                    rt.pending_fly = Some(flight);
                } else {
                    rt.up = false;
                    rt.pending_fly = None;
                    rt.flight = Some(flight);
                }
            }
            let _ = window.eval(format!("window.__islandPrepareFlyTop&&window.__islandPrepareFlyTop({was_up})"));
            wake_island_worker(false);
        }
    } else {
        let saved_mon = {
            let mut s = settings.lock().map_err(|_| crate::i18n::t("settings.unavailable").to_string())?;
            let mut next = s.clone();
            next.island_top_pinned = Some(false);
            save_settings(&app, &next)?;
            let mon = next.island_monitor.clone();
            *s = next;
            mon
        };
        let cutout = current_top_cutout(cur_mon_key.as_deref().or(saved_mon.as_deref()), cur_mon_pos);
        let flight_id = bump_flight_gen();
        sync_island_level(&app, false);
        if let Some(c) = cutout {
            let scale = window.scale_factor().unwrap_or(1.).max(0.5);
            let start_pt = window
                .outer_position()
                .map(|p| (p.x as f64 / scale, p.y as f64 / scale))
                .unwrap_or_else(|_| island::notch_window_origin_pt(&c));
            let drop_pt = island::unlocked_drop_origin_pt(&c);
            let now = Instant::now();
            if let Ok(mut rt) = ISLAND.lock() {
                rt.docked = false;
                rt.drag_away = false;
                rt.strict_hit = false;
                rt.notch_drop = None;
                rt.up = false;
                rt.pending = None;
                rt.pending_fly = None;
                rt.moved_at = None;
                rt.user_drag_at = None;
                apply_slot_to_rt(&mut rt, Some(&c));
                rt.flight = Some(IslandFlight {
                    id: flight_id,
                    pos_pt: start_pt,
                    vel_pt: (0., 0.),
                    target_pt: drop_pt,
                    target_key: None,
                    target_slot: None,
                    clamp_min_y: None,
                    dock_on_arrive: false,
                    land_notified: false,
                    started_at: now,
                    last_step: now,
                });
            }
        } else if let Ok(mut rt) = ISLAND.lock() {
            rt.docked = false;
            rt.drag_away = false;
            rt.strict_hit = false;
            rt.notch_drop = None;
            rt.flight = None;
            rt.pending_fly = None;
            apply_slot_to_rt(&mut rt, None);
        }
        let _ = window.eval("window.__islandRefresh&&window.__islandRefresh()");
        wake_island_worker(false);
    }
    Ok(())
}

/// Puts the floating bar where it was left (if unlocked and that screen is still there), or pins it to the top
/// of the Mac screen (default on all Macs), and runs the 30Hz/120Hz cursor, drag, and spring-flight loop.
fn start_island(app: &AppHandle, saved: Option<(i32, i32)>, saved_rel: Option<(i32, i32)>, saved_monitor: Option<String>, saved_pinned: Option<bool>) {
    let Some(window) = app.get_webview_window("island") else { return };
    let rect = |m: &tauri::Monitor| { let a = m.work_area(); island::Rect { x: a.position.x, y: a.position.y, w: a.size.width as i32, h: a.size.height as i32 } };
    if selftest() {
        let scale = window.scale_factor().unwrap_or(1.);
        let (at, up) = selftest_island();
        let to = island::origin(at, up, scale);
        let _ = window.set_position(PhysicalPosition::new(to.0, to.1));
        if let Ok(mut rt) = ISLAND.lock() { rt.last_pos = to; rt.up = up; }
    } else {
        refresh_top_cutout(app);
        let cutout = current_top_cutout(saved_monitor.as_deref(), None);
        let want_docked = island::default_notch_docked(saved_pinned, cutout.as_ref());
        if want_docked {
            if let Some(c) = cutout {
                let to = place_island_at_notch(app, &window, &c);
                if let Ok(mut rt) = ISLAND.lock() {
                    rt.up = false;
                    rt.last_pos = to;
                    rt.docked = true;
                    rt.drag_away = false;
                    apply_slot_to_rt(&mut rt, Some(&c));
                }
            }
        } else {
            let matched = saved.and_then(|at| find_monitor_for_anchor(app, at, saved_monitor.as_deref()).map(|m| (at, m)));
            let (kept, monitor) = match matched {
                Some((at, m)) => (Some(at), Some(m)),
                None => (None, app.primary_monitor().ok().flatten().or_else(|| window.current_monitor().ok().flatten())),
            };
            if let Some(monitor) = monitor {
                let (work, scale) = (rect(&monitor), monitor.scale_factor());
                let raw_anchor = match kept {
                    Some(at) if work.contains(at.0, at.1) => at,
                    Some(at) => saved_rel.map(|(rx, ry)| (work.x + rx, work.y + ry)).unwrap_or(at),
                    None => island::default_anchor(work, scale),
                };
                let anchor = island::clamp_anchor(raw_anchor, work, scale);
                let up = island::grows_up(anchor, work, scale);
                let to = island::origin(anchor, up, scale);
                let actual = move_island_to_monitor_physical(&window, to, scale);
                if let Ok(mut rt) = ISLAND.lock() {
                    rt.up = up;
                    rt.last_pos = actual;
                    rt.docked = false;
                    rt.drag_away = false;
                    apply_slot_to_rt(&mut rt, cutout.as_ref());
                }
                sync_island_level(app, false);
            }
        }
    }
    let _ = window.set_ignore_cursor_events(true);
    let app = app.clone();
    let mut tick = 0u32;
    let mut last_slot_refresh = Instant::now() - Duration::from_secs(2);
    let mut slot_miss_count: u8 = 0;
    #[cfg(target_os = "macos")]
    let mut main_scale = 0f64;
    let mut cached_pos = ISLAND.lock().map(|rt| rt.last_pos).unwrap_or((0, 0));
    let mut cached_scale = window.scale_factor().unwrap_or(2.0).max(0.5);
    let mut cached_visible = window.is_visible().unwrap_or(true);
    let mut cached_inner_w = window.inner_size().map(|s| s.width as f64).unwrap_or(0.);
    #[cfg(target_os = "macos")]
    mac_island::refresh_notch_input(&app, cached_visible);
    std::thread::spawn(move || loop {
        let (fast_mode, notch, rt_over) = ISLAND.lock().map(|rt| (
            rt.flight.is_some() || rt.user_drag_at.is_some() || rt.moved_at.is_some(),
            cfg!(target_os = "macos") && rt.strict_hit && rt.docked && !rt.drag_away,
            rt.over,
        )).unwrap_or_default();
        #[cfg(target_os = "macos")]
        let monitored = mac_island::NOTCH_MONITORED.load(Ordering::Relaxed);
        #[cfg(not(target_os = "macos"))]
        let monitored = false;
        let mut do_topology_check = false;
        if fast_mode {
            std::thread::sleep(Duration::from_millis(8));
        } else if monitored {
            let (lock, cv) = island_wake_pair();
            if let Ok(mut st) = lock.lock() {
                if st.1 > 0 {
                    st.1 -= 1;
                    do_topology_check = true;
                    let seq = st.0;
                    let _ = cv.wait_timeout_while(st, Duration::from_secs(1), |s| s.0 == seq);
                } else {
                    let seq = st.0;
                    let guard = cv.wait_while(st, |s| s.0 == seq);
                    if let Ok(mut after) = guard {
                        if after.1 > 0 {
                            after.1 -= 1;
                            do_topology_check = true;
                        }
                    }
                }
            }
        } else {
            let interval = if !cached_visible { 100 } else { 25 };
            std::thread::sleep(Duration::from_millis(interval));
            do_topology_check = !selftest() && last_slot_refresh.elapsed().as_millis() >= 1000;
        }
        tick = tick.wrapping_add(1);
        let Some(window) = app.get_webview_window("island") else { return };
        let prev_visible = cached_visible;
        if fast_mode || monitored || !cached_visible || tick % 20 == 1 {
            cached_visible = window.is_visible().unwrap_or(false);
        }
        #[cfg(target_os = "macos")]
        {
            if cached_visible != prev_visible {
                mac_island::refresh_notch_input(&app, cached_visible);
            }
            mac_island::set_island_app_nap_disabled(cached_visible && (fast_mode || rt_over), fast_mode);
        }
        if !cached_visible { continue; }
        if fast_mode || do_topology_check || tick % 20 == 1 || cached_pos == (0, 0) {
            if let (Ok(at), Ok(s)) = (window.outer_position(), window.scale_factor()) {
                cached_pos = (at.x, at.y);
                cached_scale = s.max(0.5);
            }
            if let Ok(size) = window.inner_size() { cached_inner_w = size.width as f64; }
        }
        let pos = cached_pos;
        let scale = cached_scale;

        // 1) 推进正在进行的 120Hz 原生窗口弹簧飞行（松手回吸 / 右键飞回 / 解锁滑落）。
        let flight_action = {
            let Ok(mut rt) = ISLAND.lock() else { return };
            if let Some(mut f) = rt.flight.take() {
                let now = Instant::now();
                let dt = now.duration_since(f.last_step).as_secs_f64();
                f.last_step = now;
                let (next_pt, next_vel, mut done) = island::step_spring_2d(f.pos_pt, f.vel_pt, f.target_pt, dt, f.clamp_min_y);
                if f.started_at.elapsed().as_millis() >= 650 {
                    done = true;
                }
                let dist = (next_pt.0 - f.target_pt.0).hypot(next_pt.1 - f.target_pt.1);
                let mut trigger_land = false;
                if f.dock_on_arrive && !f.land_notified && (done || dist < 22.0) {
                    f.land_notified = true;
                    rt.drag_away = false;
                    trigger_land = true;
                }
                let flight_id = f.id;
                let dock_on_arrive = f.dock_on_arrive;
                let target_key = f.target_key.clone();
                let target_slot = f.target_slot;
                let final_pt = if done { f.target_pt } else { next_pt };
                if done {
                    rt.moved_at = None;
                    rt.user_drag_at = None;
                    rt.drag_away = false;
                } else {
                    f.pos_pt = next_pt;
                    f.vel_pt = next_vel;
                    rt.flight = Some(f);
                }
                Some((flight_id, final_pt, done, dock_on_arrive, trigger_land, target_key, target_slot))
            } else {
                None
            }
        };
        if let Some((flight_id, pt, done, dock_on_arrive, trigger_land, target_key, target_slot)) = flight_action {
            if current_flight_gen() != flight_id {
                continue;
            }
            set_island_origin_pt(&app, &window, pt, done, Some(flight_id));
            if trigger_land && current_flight_gen() == flight_id {
                let _ = window.eval("window.__islandLandTop&&window.__islandLandTop()");
            }
            if done && current_flight_gen() == flight_id {
                if dock_on_arrive {
                    refresh_top_cutout(&app);
                    let saved_mon = app.state::<SharedSettings>().lock().ok().and_then(|s| s.island_monitor.clone());
                    let live_slot = target_key
                        .as_deref()
                        .and_then(slot_for_key)
                        .or_else(|| target_slot.as_ref().and_then(resolve_live_slot))
                        .or_else(|| current_top_cutout(saved_mon.as_deref(), None));
                    if let Some(c) = live_slot {
                        if current_flight_gen() == flight_id {
                            let exact = place_island_at_notch_guarded(&app, &window, &c, Some(flight_id));
                            if let Ok(mut rt) = ISLAND.lock() {
                                if current_flight_gen() == flight_id {
                                    rt.last_pos = exact;
                                    rt.moved_at = None;
                                    apply_slot_to_rt(&mut rt, Some(&c));
                                }
                            }
                        }
                    }
                } else if let Ok(actual) = window.outer_position() {
                    if let Ok(mut rt) = ISLAND.lock() {
                        if current_flight_gen() == flight_id {
                            rt.last_pos = (actual.x, actual.y);
                            rt.moved_at = None;
                        }
                    }
                }
            }
            continue;
        }

        // 2) 仅在屏幕拓扑变更、工作区切换、唤醒后的确认窗口（或无系统监听兜底时每秒一次）刷新屏幕拓扑。
        if !selftest() && do_topology_check {
            last_slot_refresh = Instant::now();
            refresh_top_cutout(&app);
            let (pref, saved_mon) = app
                .state::<SharedSettings>()
                .lock()
                .map(|s| (effective_top_pinned(&s), s.island_monitor.clone()))
                .unwrap_or((None, None));
            let cur_mon_pos = window.current_monitor().ok().flatten().map(|m| (m.position().x, m.position().y));
            let cutout = current_top_cutout(saved_mon.as_deref(), if pref == Some(false) { cur_mon_pos } else { None });
            let (was_docked, busy_now, prev_style, prev_w, prev_mb) = ISLAND
                .lock()
                .map(|rt| (rt.docked, rt.moved_at.is_some() || rt.user_drag_at.is_some() || rt.flight.is_some() || rt.pending_fly.is_some(), rt.notch_style, rt.notch_width, rt.notch_menu_bar))
                .unwrap_or((false, false, "", 0., 0.));
            if !busy_now {
                if cutout.is_some() {
                    slot_miss_count = 0;
                } else {
                    slot_miss_count = slot_miss_count.saturating_add(1);
                }
                match island::reconcile_top_dock(pref, was_docked, cutout.is_some(), slot_miss_count) {
                    island::TopDockAction::KeepDocked => {
                        if let Some(c) = cutout {
                            let target = island::notch_window_origin_pt(&c);
                            let cur_pt = (pos.0 as f64 / scale, pos.1 as f64 / scale);
                            let style_changed = island::notch_style(&c) != prev_style
                                || (c.width_pt - prev_w).abs() > 0.5
                                || (c.menu_bar_pt - prev_mb).abs() > 0.5;
                            let drifted = (cur_pt.0 - target.0).hypot(cur_pt.1 - target.1) > 2.0;
                            if style_changed || drifted {
                                let to = place_island_at_notch(&app, &window, &c);
                                if let Ok(mut rt) = ISLAND.lock() {
                                    rt.last_pos = to;
                                    rt.up = false;
                                    apply_slot_to_rt(&mut rt, Some(&c));
                                }
                                let _ = window.eval("window.__islandRefresh&&window.__islandRefresh()");
                            } else if let Ok(mut rt) = ISLAND.lock() {
                                apply_slot_to_rt(&mut rt, Some(&c));
                            }
                        }
                    }
                    island::TopDockAction::ReDock => {
                        if let Some(c) = cutout {
                            let to = place_island_at_notch(&app, &window, &c);
                            if let Ok(mut rt) = ISLAND.lock() {
                                rt.docked = true;
                                rt.drag_away = false;
                                rt.up = false;
                                rt.last_pos = to;
                                rt.moved_at = None;
                                rt.user_drag_at = None;
                                apply_slot_to_rt(&mut rt, Some(&c));
                            }
                            let _ = window.eval("window.__islandRefresh&&window.__islandRefresh()");
                        }
                    }
                    island::TopDockAction::FallbackFloat => {
                        if let Some(monitor) = app.primary_monitor().ok().flatten().or_else(|| window.current_monitor().ok().flatten()) {
                            let a = monitor.work_area();
                            let work = island::Rect { x: a.position.x, y: a.position.y, w: a.size.width as i32, h: a.size.height as i32 };
                            let mscale = monitor.scale_factor();
                            let anchor = island::default_anchor(work, mscale);
                            let to = island::origin(anchor, false, mscale);
                            sync_island_level(&app, false);
                            let actual = move_island_to_monitor_physical(&window, to, mscale);
                            if let Ok(mut rt) = ISLAND.lock() {
                                rt.docked = false;
                                rt.drag_away = false;
                                rt.strict_hit = false;
                                rt.notch_drop = None;
                                rt.up = false;
                                rt.last_pos = actual;
                                apply_slot_to_rt(&mut rt, None);
                            }
                            let _ = window.eval("window.__islandRefresh&&window.__islandRefresh()");
                        }
                    }
                    island::TopDockAction::KeepFloat => {
                        if let Ok(mut rt) = ISLAND.lock() {
                            apply_slot_to_rt(&mut rt, cutout.as_ref());
                        }
                    }
                }
            }
        }

        // 3) 鼠标穿透命中与眼睛跟随（macOS 正常监听时由 AppKit 事件直接驱动，此处仅处理非监听兜底与拖拽态）。
        let poll_cursor = !monitored;
        let cursor = if !poll_cursor || notch { None } else { app.cursor_position().ok() };
        #[cfg(target_os = "macos")]
        let cursor = {
            if poll_cursor && !notch && (tick % 30 == 1 || main_scale <= 0.) { main_scale = app.primary_monitor().ok().flatten().map(|m| m.scale_factor()).unwrap_or(scale); }
            cursor.map(|c| tauri::PhysicalPosition::new(c.x / main_scale * scale, c.y / main_scale * scale))
        };
        let (mut let_through, mut tell, mut settle, mut start_snap_back) = (None, Vec::new(), None, false);
        let held = if fast_mode || !monitored { mouse_left_down() } else { false };
        let saved_mon = if fast_mode {
            app.state::<SharedSettings>().lock().ok().and_then(|s| s.island_monitor.clone())
        } else {
            None
        };
        {
            let Ok(mut rt) = ISLAND.lock() else { return };
            // A mode switch can occur during the sleep. Only one path owns a notch edge.
            // How many real pixels a pixel of the page is: the window's real width over the page's own width. It
            // is looked at here and not taken from the page, which is not told when only the screen's scale changes.
            // On the Mac the mouse was put into the window's scale just above, and that is kept.
            let page_scale = match rt.hit_view_w {
                Some(view_w) if !cfg!(target_os = "macos") && cached_inner_w > 0. => Some(cached_inner_w / view_w).filter(|s| (0.5..=6.).contains(s)).unwrap_or(scale),
                _ => scale,
            };
            if let Some(cursor) = cursor.filter(|_| !(cfg!(target_os = "macos") && rt.strict_hit && rt.docked && !rt.drag_away)) {
                let over = if rt.strict_hit {
                    island::on_notch_hit((cursor.x, cursor.y), pos, rt.hit, rt.notch_drop, scale)
                } else {
                    island::on_bar((cursor.x, cursor.y), pos, rt.hit, page_scale)
                };
                let at_px = (cursor.x.round() as i32, cursor.y.round() as i32);
                if over != rt.over {
                    rt.over = over;
                    rt.told_cursor = at_px;
                    let_through = Some(!over);
                    let (cx, cy) = island::cursor_in_window((cursor.x, cursor.y), pos, page_scale);
                    tell.push(format!("window.__islandPointer&&window.__islandPointer({over},{cx},{cy})"));
                }
                if rt.idle && !rt.strict_hit && tick % 4 == 0 && at_px != rt.told_cursor {
                    rt.told_cursor = at_px;
                    let (x, y) = island::cursor_in_window((cursor.x, cursor.y), pos, page_scale);
                    tell.push(format!("window.__islandCursor&&window.__islandCursor({x},{y})"));
                }
            }
            if !selftest() {
                if pos != rt.last_pos {
                    rt.last_pos = pos;
                    rt.moved_at = Some(Instant::now());
                }
                if rt.docked {
                    // 锁定态：按住鼠标左键拖离顶部 10pt 即收窄成小机器人；一旦松开左键，0ms 等待立刻起飞回吸！
                    if held && (rt.moved_at.is_some() || rt.user_drag_at.is_some()) {
                        if let Some(c) = current_top_cutout(saved_mon.as_deref(), None) {
                            let target = island::notch_window_origin_pt(&c);
                            let cur_pt = (pos.0 as f64 / scale, pos.1 as f64 / scale);
                            let dist = (cur_pt.0 - target.0).hypot(cur_pt.1 - target.1);
                            if dist > 10.0 && !rt.drag_away {
                                rt.drag_away = true;
                                tell.push("window.__islandSetDragAway&&window.__islandSetDragAway(true)".into());
                            } else if dist <= 8.0 && rt.drag_away {
                                rt.drag_away = false;
                                tell.push("window.__islandSetDragAway&&window.__islandSetDragAway(false)".into());
                            }
                        }
                    } else if !held && (rt.moved_at.is_some() || rt.user_drag_at.is_some()) {
                        rt.moved_at = None;
                        rt.user_drag_at = None;
                        start_snap_back = true;
                    }
                } else if !held && rt.moved_at.is_some_and(|since| since.elapsed().as_millis() >= 220) {
                    rt.moved_at = None;
                    let was_user_drag = rt.user_drag_at.take().is_some_and(|t| t.elapsed().as_secs() <= 60);
                    settle = Some((rt.up, was_user_drag));
                } else if !held && rt.moved_at.is_none() && rt.user_drag_at.is_some_and(|t| t.elapsed().as_millis() >= 300) {
                    rt.user_drag_at = None;
                }
            }
        }
        if let Some(through) = let_through {
            #[cfg(target_os = "macos")]
            mac_island::set_island_ignore_mouse(&app, through);
            #[cfg(not(target_os = "macos"))]
            let _ = window.set_ignore_cursor_events(through);
        }
        // The window is only told when the mouse comes onto the bar or leaves it. Twice a second it is looked at:
        // a window that takes the mouse while the mouse is not on the bar is put right, whatever undid it.
        #[cfg(windows)]
        if let_through.is_none() && tick % 20 == 7 {
            use windows::Win32::UI::WindowsAndMessaging::{GetWindowLongPtrW, GWL_EXSTYLE, WS_EX_LAYERED, WS_EX_TRANSPARENT};
            let want_through = ISLAND.lock().map(|rt| !rt.over).unwrap_or(true);
            if let Ok(hwnd) = window.hwnd() {
                let style = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) };
                // Letting the mouse through takes both marks; taking it needs only the first one gone.
                let both = (WS_EX_TRANSPARENT.0 | WS_EX_LAYERED.0) as isize;
                let right = if want_through { style & both == both } else { style & (WS_EX_TRANSPARENT.0 as isize) == 0 };
                if style != 0 && !right {
                    eprintln!("悬浮条点击穿透状态不对，重新设置（应为 {want_through}）");
                    let _ = window.set_ignore_cursor_events(!want_through);
                    let _ = window.set_ignore_cursor_events(want_through);
                }
            }
        }
        for script in tell { let _ = window.eval(script); }

        if start_snap_back {
            let mon_pref = app.state::<SharedSettings>().lock().ok().and_then(|s| s.island_monitor.clone());
            if let Some(c) = current_top_cutout(mon_pref.as_deref(), None) {
                let target_pt = island::notch_window_origin_pt(&c);
                let cur_pt = (pos.0 as f64 / scale, pos.1 as f64 / scale);
                let dist = (cur_pt.0 - target_pt.0).hypot(cur_pt.1 - target_pt.1);
                sync_island_level(&app, true);
                if dist <= 1.5 {
                    let exact = place_island_at_notch(&app, &window, &c);
                    if let Ok(mut rt) = ISLAND.lock() {
                        rt.last_pos = exact;
                        rt.drag_away = false;
                    }
                    let _ = window.eval("window.__islandSetDragAway&&window.__islandSetDragAway(false)");
                } else {
                    let flight_id = bump_flight_gen();
                    let now = Instant::now();
                    let target_key = screen_key_for_pos((c.screen.x, c.screen.y)).or(mon_pref);
                    if let Ok(mut rt) = ISLAND.lock() {
                        rt.flight = Some(IslandFlight {
                            id: flight_id,
                            pos_pt: cur_pt,
                            vel_pt: (0., 0.),
                            target_pt,
                            target_key,
                            target_slot: Some(c),
                            clamp_min_y: Some(target_pt.1),
                            dock_on_arrive: true,
                            land_notified: false,
                            started_at: now,
                            last_step: now,
                        });
                    }
                }
            }
            continue;
        }

        // 4) 已解锁自由态拖拽落位结算（完全尊重自由位置，绝不自动锁回顶部）。
        let Some((was_up, was_user_drag)) = settle else { continue };
        let was = island::anchor_of(pos, was_up, scale);
        let by_point = || find_monitor_for_anchor(&app, was, None);
        let by_window = || window.current_monitor().ok().flatten();
        let Some(monitor) = (if cfg!(target_os = "macos") { by_window().or_else(by_point) } else { by_point().or_else(by_window) }) else { continue };
        let area = monitor.work_area();
        let work = island::Rect { x: area.position.x, y: area.position.y, w: area.size.width as i32, h: area.size.height as i32 };
        let anchor = island::clamp_anchor(was, work, scale);
        let up = island::grows_up(anchor, work, scale);
        if up != was_up {
            if let Ok(mut rt) = ISLAND.lock() { rt.pending = Some((anchor, up)); }
            let _ = window.eval(format!("window.__islandPlace&&window.__islandPlace({up})"));
        } else if anchor != was {
            let to = island::origin(anchor, up, scale);
            if let Ok(mut rt) = ISLAND.lock() { rt.last_pos = to; }
            let _ = window.set_position(PhysicalPosition::new(to.0, to.1));
        }
        if was_user_drag {
            let mon_pos = (monitor.position().x, monitor.position().y);
            let mon_key = screen_key_for_pos(mon_pos).or_else(|| monitor.name().cloned());
            let rel_at = Some((anchor.0 - work.x, anchor.1 - work.y));
            let save_err = {
                let settings = app.state::<SharedSettings>();
                let Ok(mut s) = settings.lock() else { continue };
                if s.island_at != Some(anchor) || s.island_monitor != mon_key || s.island_rel_at != rel_at {
                    let mut next = s.clone();
                    next.island_at = Some(anchor);
                    next.island_monitor = mon_key;
                    next.island_rel_at = rel_at;
                    match save_settings(&app, &next) {
                        Ok(()) => { *s = next; None }
                        Err(err) => Some(err),
                    }
                } else {
                    None
                }
            };
            if let Some(err) = save_err {
                eprintln!("[dazi-desktop] 保存悬浮条位置失败：{err}");
                let msg = serde_json::to_string(&err).unwrap_or_else(|_| "\"写入配置失败\"".into());
                let _ = window.eval(format!("window.__islandSaveError&&window.__islandSaveError({msg})"));
            }
        }
    });
}

/// What the page is told back about a report: whether the floating bar is on. Where it is, the bar keeps 被 @、
/// 派给我、等你定 open until they are dealt with (口径第 32 条), and the page does not put up its own reminder for
/// them; where it is switched off, the page does, except for a kind the client keeps quiet (`quiet`).
#[derive(Serialize)]
struct InboxAnswer {
    island: bool,
    quiet: QuietKinds,
}
/// Which reminders the client keeps quiet now, by the levels of its settings and do-not-disturb: 等你定 (要我确认的)
/// and 被 @、派给我 (私聊我或点名我的).
#[derive(Serialize)]
struct QuietKinds {
    confirm: bool,
    personal: bool,
}
impl QuietKinds {
    fn of(levels: &panel::Levels, dnd: bool) -> Self {
        Self { confirm: dnd || levels.confirm == panel::Level::Silent, personal: dnd || levels.personal == panel::Level::Silent }
    }
}

fn set_panel_duty(app: &AppHandle, on: bool) -> Result<(), String> {
    let state = app.state::<SharedPanel>();
    {
        let mut st = state.lock().map_err(|_| crate::i18n::t("poke.panel").to_string())?;
        if st.duty == on { return Ok(()); }
        st.duty = on;
    }
    if let Some(bar) = app.get_webview_window("island") { let _ = bar.eval("window.__islandRefresh&&window.__islandRefresh()"); }
    Ok(())
}

#[tauri::command]
fn panel_report_duty(webview: Webview, app: AppHandle, on: bool) -> Result<(), String> {
    ensure_panel(&webview)?;
    set_panel_duty(&app, on)
}

/// From the panel page's own script: how many messages are unread and, for each, its number, who sent it, the first
/// 40 characters and whether it needs the person's own decision. Nothing else is taken in.
#[tauri::command]
fn panel_report_inbox(webview: Webview, app: AppHandle, settings: tauri::State<'_, SharedSettings>, state: tauri::State<'_, SharedPanel>, count: u32, items: Vec<panel::RawInboxItem>) -> Result<InboxAnswer, String> {
    ensure_panel(&webview)?;
    let (count, items) = panel::sanitize_inbox(count, items)?;
    let (levels, dnd, island) = { let s = settings.lock().map_err(|_| crate::i18n::t("poke.settings").to_string())?; (panel::Levels::from_settings(&s.notify_confirm, &s.notify_personal, &s.notify_other), panel::dnd_active(s.dnd_until, unix_now()), s.island_enabled) };
    let in_front = panel_in_front(&app);
    let (alerts, state_changed) = {
        let mut st = state.lock().map_err(|_| crate::i18n::t("poke.panel").to_string())?;
        let before = (st.count, st.items.clone(), st.urgent.clone(), st.alert.as_ref().map(|a| a.seq));
        let fresh = st.inbox.take(&items);
        st.count = count;
        // A strong reminder whose message is no longer unread (read somewhere else) is over.
        if st.urgent.as_ref().is_some_and(|id| !items.iter().any(|item| &item.id == id)) { st.urgent = None; }
        st.held.retain(|id| items.iter().any(|item| &item.id == id));
        st.items = items;
        let alerts = panel::plan_alerts(&fresh, &levels, in_front, cfg!(target_os = "macos"), dnd);
        if alerts.notified.is_some() { st.notified = alerts.notified.clone(); }
        // Every one of this batch that opens the card waits its turn, not only the one shown; the newest last, so that
        // it comes back first. (The page lists the newest first.)
        for id in alerts.held.iter().rev() {
            if !st.held.contains(id) { st.held.push(id.clone()); }
        }
        if let Some((level, item)) = &alerts.show {
            if *level == panel::Show::Urgent {
                st.urgent = Some(item.id.clone());
                st.held.retain(|held| held != &item.id);
                st.held.push(item.id.clone());
            }
            let seq = st.alert.as_ref().map_or(0, |a| a.seq) + 1;
            st.alert = Some(IslandAlert { seq, level: *level, item: item.clone() });
        }
        // The card went with a message read somewhere else: one that opened it earlier and still waits opens it again.
        if !dnd { resurface_held(&mut st, &levels); }
        let after = (st.count, st.items.clone(), st.urgent.clone(), st.alert.as_ref().map(|a| a.seq));
        (alerts, before != after)
    };
    if selftest() {
        eprintln!("[dazi-desktop] selftest: {} notification(s), attention {:?}", alerts.toasts.len(), alerts.attention);
        if let Some(bar) = app.get_webview_window("island") { let _ = bar.eval("window.__islandRefresh&&window.__islandRefresh()"); }
        return Ok(InboxAnswer { island, quiet: QuietKinds::of(&levels, dnd) });
    }
    for (title, body) in alerts.toasts {
        let _ = app.notification().builder().title(title).body(body).show();
    }
    // The taskbar button flashes (the Dock icon bounces) until the application is brought to the front; for a
    // normal reminder on macOS the Dock icon bounces once.
    let attention = match alerts.attention {
        panel::Attention::UntilActive => Some(UserAttentionType::Critical),
        panel::Attention::Once => Some(UserAttentionType::Informational),
        panel::Attention::None => None,
    };
    if let (Some(kind), Some(main)) = (attention, app.get_window("main")) { let _ = main.request_user_attention(Some(kind)); }
    // 只有收件箱状态真变了才通知灵动岛，避免相同列表上报反复唤醒岛侧。
    if state_changed {
        notify_island(&app);
    }
    Ok(InboxAnswer { island, quiet: QuietKinds::of(&levels, dnd) })
}

/// From the panel page's own script: the theme the page shows now, `light` or `dark` and nothing else. The shell's
/// frame and the floating bar follow, and the choice is remembered; the same value again changes nothing.
// ---- 客户端: the client's own settings, as a tab of the panel's 设置 ----
// The panel's 设置 is the only one. Its 客户端 tab reads and writes the client's options through these commands, all
// for the main view's page only (ensure_panel); the values stay in the client's settings file on this computer.

/// The settings the panel page may change, by name. Not the theme or 主题色: the page has its own, which the client
/// follows (panel_report_theme, panel_report_accent); nor what the client keeps only for itself (where the floating
/// bar was left, 勿扰 until when).
const PANEL_SETTING_KEYS: [&str; 23] = [
    "glass", "autostart", "close_action", "shortcut", "record_shortcut", "handoff_agent", "icon",
    "island_enabled", "notify_sound", "clock_reminders", "island_fun",
    "notify_confirm", "notify_personal", "notify_other",
    "wake_enabled", "wake_dry_run", "wake_claude", "wake_codex", "wake_antigravity", "wake_interval_secs",
    "poke_enter_style", "poke_sound_enabled", "poke_meeting_mode",
];

/// What the 客户端 tab shows of the settings: exactly the ones it may change.
#[derive(Serialize)]
struct PanelClientValues {
    glass: String,
    autostart: bool, close_action: String, shortcut: String, record_shortcut: String, handoff_agent: String, icon: String,
    island_enabled: bool, notify_sound: bool, clock_reminders: bool, island_fun: bool,
    notify_confirm: String, notify_personal: String, notify_other: String,
    wake_enabled: bool, wake_dry_run: bool, wake_claude: bool, wake_codex: bool, wake_antigravity: bool, wake_interval_secs: u64,
    poke_enter_style: String, poke_sound_enabled: bool, poke_meeting_mode: bool,
}
impl From<&Settings> for PanelClientValues {
    fn from(s: &Settings) -> Self {
        Self {
            glass: s.glass.clone(), autostart: s.autostart, close_action: s.close_action.clone(), shortcut: s.shortcut.clone(), record_shortcut: s.record_shortcut.clone(), handoff_agent: s.handoff_agent.clone(), icon: appearance::icon_or_default(&s.icon).into(),
            island_enabled: s.island_enabled, notify_sound: s.notify_sound, clock_reminders: s.clock_reminders, island_fun: s.island_fun,
            notify_confirm: s.notify_confirm.clone(), notify_personal: s.notify_personal.clone(), notify_other: s.notify_other.clone(),
            wake_enabled: s.wake_enabled, wake_dry_run: s.wake_dry_run, wake_claude: s.wake_claude, wake_codex: s.wake_codex, wake_antigravity: s.wake_antigravity,
            wake_interval_secs: s.wake_interval_secs,
            poke_enter_style: strong_poke::poke_style_or_default(&s.poke_enter_style).into(),
            poke_sound_enabled: s.poke_sound_enabled,
            poke_meeting_mode: s.poke_meeting_mode,
        }
    }
}
#[derive(Serialize)]
struct PanelClientSettings {
    installed_agents: Vec<&'static str>,
    handoff_agents: &'static [&'static str],
    record_shortcut_ok: bool,
    values: PanelClientValues,
    platform: &'static str,
    version: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    update: Option<update::View>,
}

#[tauri::command]
async fn panel_client_settings(webview: Webview, app: AppHandle, state: tauri::State<'_, SharedSettings>) -> Result<PanelClientSettings, String> {
    ensure_panel(&webview)?;
    let installed_agents = match app.path().home_dir() {
        Ok(home) => tauri::async_runtime::spawn_blocking(move || wake::cached_installed_agents(home)).await.unwrap_or_default(),
        Err(_) => Vec::new(),
    };
    let values = PanelClientValues::from(&*state.lock().map_err(|_| crate::i18n::t("settings.unavailable").to_string())?);
    Ok(PanelClientSettings { record_shortcut_ok: record_shortcut_ok(RECORD_AVAILABLE.load(Ordering::SeqCst), &values.record_shortcut, RECORD_KEY.load(Ordering::SeqCst) != 0), installed_agents, handoff_agents: &wake::HANDOFF_AGENTS, values, platform: std::env::consts::OS, version: env!("CARGO_PKG_VERSION"), update: update::channel().map(|_| update_view(&app)) })
}

/// Whether the panel page may change this setting.
fn panel_may_set(key: &str) -> bool { PANEL_SETTING_KEYS.contains(&key) }

#[tauri::command]
fn panel_set_client_setting(webview: Webview, app: AppHandle, key: String, value: String) -> Result<(), String> {
    ensure_panel(&webview)?;
    if !panel_may_set(&key) { return Err(crate::i18n::t("settings.unsupported").into()) }
    apply_setting(&app, &key, value)
}

#[tauri::command]
fn panel_update_check(webview: Webview, app: AppHandle) -> Result<(), String> {
    ensure_panel(&webview)?;
    update::channel().ok_or(crate::i18n::t("update.disabled"))?;
    look_for_update(&app, true);
    Ok(())
}

#[tauri::command]
fn panel_update_install(webview: Webview, app: AppHandle) -> Result<(), String> {
    ensure_panel(&webview)?;
    update::channel().ok_or(crate::i18n::t("update.disabled"))?;
    ready_view(&app).ok_or(crate::i18n::t("update.notReady"))?;
    let chrome = app.get_webview("chrome").ok_or(crate::i18n::t("update.confirmMissing"))?;
    show_and_focus_main(&app);
    chrome.eval("window.dispatchEvent(new Event('shell-review-update'))").map_err(|e| e.to_string())
}

/// 主动唤起 as the page shows it: without where the agents live on this computer or the commands run.
#[tauri::command]
fn panel_wake_status(webview: Webview, state: tauri::State<'_, Runtime>) -> Result<wake_runtime::PageWakeStatus, String> {
    ensure_panel(&webview)?;
    Ok(state.status().for_page())
}

#[tauri::command]
fn panel_wake_check_now(webview: Webview, state: tauri::State<'_, Runtime>) -> Result<(), String> {
    ensure_panel(&webview)?;
    state.check();
    Ok(())
}

/// The page in the main view has the 客户端 tab of its 设置: the client's 设置 buttons lead there from now on.
#[tauri::command]
fn panel_settings_ready(webview: Webview, app: AppHandle) -> Result<(), String> {
    ensure_panel(&webview)?;
    set_panel_settings(&app, true);
    Ok(())
}

/// Says whether the page has the 客户端 tab, and tells the top bar (its 设置 button shows only then).
fn set_panel_settings(app: &AppHandle, ready: bool) {
    if PANEL_SETTINGS.swap(ready, Ordering::SeqCst) == ready { return }
    if let Some(chrome) = app.get_webview("chrome") { let _ = chrome.eval(format!("window.dispatchEvent(new CustomEvent('shell-settings-ready',{{detail:{ready}}}))")); }
}

/// The client's 设置 (the top bar's button, the tray, the floating bar's menu): the main window comes to the front
/// with the panel's 设置 open at 客户端, at `part` of it (`notify`, `about`). On a page without that tab (the welcome
/// page, before signing in) the main window is only brought up.
fn open_panel_settings(app: &AppHandle, part: &str) {
    show_and_focus_main(app);
    if !PANEL_SETTINGS.load(Ordering::SeqCst) { return }
    let detail = match part { "notify" => "client:notify", "about" => "client:about", _ => "client" };
    if let Some(panel) = app.get_webview("panel") { let _ = panel.eval(format!("window.dispatchEvent(new CustomEvent('zhiyuan-open-settings',{{detail:'{detail}'}}))")); }
}

/// The top bar's 设置 button (and Ctrl+, / ⌘,).
#[tauri::command]
fn open_settings(webview: Webview, app: AppHandle) -> Result<(), String> {
    ensure_chrome(&webview)?;
    open_panel_settings(&app, "");
    Ok(())
}

/// Whether the top bar's 设置 button shows, for a top bar that starts after the page said so.
#[tauri::command]
fn settings_ready(webview: Webview) -> Result<bool, String> {
    ensure_chrome(&webview)?;
    Ok(PANEL_SETTINGS.load(Ordering::SeqCst))
}

#[tauri::command]
fn panel_report_theme(webview: Webview, app: AppHandle, state: tauri::State<'_, SharedSettings>, theme: String, mode: Option<String>) -> Result<(), String> {
    ensure_panel(&webview)?;
    if THEME_SEED.load(Ordering::SeqCst) { return Ok(()) }
    let next = {
        let mut settings = state.lock().map_err(|_| crate::i18n::t("settings.unavailable").to_string())?;
        // Asking Windows for its theme takes a moment; it only matters while the setting follows the system.
        let system_dark = !matches!(settings.theme.as_str(), "light" | "dark") && system_is_dark();
        match panel::theme_after_report(&settings.theme, &theme, system_dark, mode.as_deref())? {
            Some(next) => {
                let mut changed = settings.clone();
                changed.theme = next.into();
                save_settings(&app, &changed)?;
                *settings = changed;
                Some(next)
            }
            None => None,
        }
    };
    match next {
        Some(next) => push_theme_to_shell(&app, next),
        // The setting stays (跟随系统 and the system switched, say): the icon's tile may still have to change.
        None => refresh_app_icon(&app),
    }
    Ok(())
}

/// From the panel page's own script: the 主题色 the page shows now (it was changed in the page's own settings). The
/// shell's frame, the floating bar and the icon follow, and the choice is remembered; the same one again changes
/// nothing. A page that has no 主题色 yet says nothing, and the shell keeps its own.
#[tauri::command]
fn panel_report_accent(webview: Webview, app: AppHandle, state: tauri::State<'_, SharedSettings>, accent: String) -> Result<(), String> {
    ensure_panel(&webview)?;
    let next = {
        let mut settings = state.lock().map_err(|_| crate::i18n::t("settings.unavailable").to_string())?;
        let Some(next) = appearance::accent_after_report(&settings.accent, &accent)? else { return Ok(()) };
        let mut changed = settings.clone();
        changed.accent = next.into();
        save_settings(&app, &changed)?;
        *settings = changed;
        next
    };
    push_accent(&app, next, false);
    Ok(())
}

/// From the panel page's own script, when the person pressed 转给 AI on a message and the server took it: the
/// message number (a UUID), optional note and agent choice. The conversation is started on
/// this computer with that agent, or with the 活怎么交给 AI setting when the panel named none; nothing else from the
/// page controls the executable or argument list.
#[tauri::command]
fn panel_handoff(webview: Webview, app: AppHandle, settings: tauri::State<'_, SharedSettings>, runtime: tauri::State<'_, Runtime>, message_id: String, agent: Option<String>, note: Option<String>) -> Result<(), String> {
    ensure_panel(&webview)?;
    if !wake::is_message_id(&message_id) { return Err(crate::i18n::t("message.invalidId").into()); }
    // If this one was pressed on the floating bar, the panel has now taken it: it is no longer waited for.

    let default = settings.lock().map_err(|_| crate::i18n::t("settings.unavailable").to_string())?.handoff_agent.clone();
    let chosen = wake::pick_handoff_agent(agent.as_deref(), &default)?;
    let home = server::instance(&app).ok_or(crate::i18n::t("server.unconfigured"))?;
    if !runtime.panel_hand_off(Handoff { agent: chosen.into(), id: message_id, home, note: note.as_deref().and_then(wake::clean_note), at: Instant::now(), unrecorded: false }) { return Err(crate::i18n::t("handoff.queueFull").into()); }
    Ok(())
}

/// 值守 is for the panel the person has signed in to. Any panel page of the configured server may call the command, the
/// welcome page and the home page included: there it is answered `failed` · 还没登录, with nothing queued or started.
/// Told apart the way the client tells it when it closes a sign-in window left open (`panel::past_sign_in`): by the
/// address the page is at.
fn duty_refused_on(server: &url::Url, page: &url::Url) -> Option<DutyResult> {
    (!panel::past_sign_in(server, page)).then(DutyResult::not_signed_in)
}

/// 值守 switched on beside the picture in the panel: Claude is started in the background on this computer with
/// one fixed sentence, by the same worker that wakes and hands over. The page names the agent, after being told
/// `wide_allow` whether the person said to go ahead under their wide settings, and the duty it asked for (`duty_id`:
/// required and well formed, else nothing is started; passed on only into the session's environment:
/// `wake::with_duty_id`); nothing else (no words of its own ever reach the command line). The session works with the
/// configured server's instance folder (`server::instance`, checked by `wake::duty_home`). It is answered when the start
/// has its result: `{ ok: true }` or `{ ok: false, reason, detail? }` (see `DutyResult`). The wait is off the main
/// thread; the window stays usable.
#[tauri::command]
async fn panel_duty_start(webview: Webview, app: AppHandle, agent: String, accept_wide: Option<bool>, duty_id: Option<String>) -> Result<DutyResult, String> {
    ensure_panel(&webview)?;
    if let Some(refused) = duty_refused_on(panel_url(), &webview.url().map_err(|e| e.to_string())?) { return Ok(refused) }
    let user = app.path().home_dir().map_err(|e| e.to_string())?;
    let instance = server::instance(&app).ok_or(crate::i18n::t("server.unconfigured"))?;
    // The configured server's own folder, and only where the command line there is signed in to that server
    // (`wake::duty_home`): otherwise nothing is queued or started, and the page is told why.
    let home = match wake::duty_home(&instance, &panel_url().origin().ascii_serialization()) {
        Ok(home) => home,
        Err(why) => return Ok(DutyResult::refused("failed", Some(why))),
    };
    // `accept_wide`: the page asked the person, after a `wide_allow`, and they said to go ahead. Only a true counts, and
    // only as the answer to the rule the page was told last (`Runtime::start_duty`).
    // `duty_id`: the duty the page asked for; without one, or with one not well formed, refused there (`wake::duty_no_id()`).
    let (token, answer) = match app.state::<Runtime>().start_duty(&agent, home, user, accept_wide == Some(true), duty_id) {
        Ok(asked) => asked,
        Err(refused) => return Ok(refused),
    };
    let waiting = app.clone();
    tauri::async_runtime::spawn_blocking(move || waiting.state::<Runtime>().await_duty(token, answer, wake_runtime::DUTY_ANSWER_WAIT))
        .await
        .map_err(|e| e.to_string())
}


#[tauri::command]
async fn panel_duty_pick(
    webview: Webview,
    app: AppHandle,
    thread_key: String,
    preferred_agent: Option<String>,
) -> Result<DispatchResult, String> {
    ensure_panel(&webview)?;
    let signed_out = || DispatchResult::refused("not_signed_in", None);
    let Ok(page) = webview.url() else {
        return Ok(signed_out());
    };
    if duty_refused_on(panel_url(), &page).is_some() {
        return Ok(signed_out());
    }
    let Ok(user) = app.path().home_dir() else {
        return Ok(signed_out());
    };
    let host = panel_url().origin().ascii_serialization();
    let Some(instance) = server::instance(&app) else { return Ok(signed_out()); };
    let settings = app.state::<SharedSettings>();
    let Ok(preferred) = settings.lock().map(|settings| settings.handoff_agent.clone()) else {
        return Ok(DispatchResult::refused("failed", None));
    };
    let preferred = preferred_agent.unwrap_or(preferred);
    if !preferred.is_empty() && wake::handoff_agent(&preferred).is_none() { return Ok(DispatchResult::refused("unsupported", None)); }
    let answer = tauri::async_runtime::spawn_blocking(move || {
        let Ok(home) = wake::duty_home(&instance, &host) else {
            return signed_out();
        };
        wake_runtime::pick_dispatch_agent(&home, &user, &thread_key, (!preferred.is_empty()).then_some(preferred.as_str()))
    })
    .await;
    Ok(answer.unwrap_or_else(|_| DispatchResult::refused("failed", None)))
}

#[tauri::command]
async fn panel_duty_cancel(webview: Webview, app: AppHandle, thread_key: String) -> Result<DispatchResult, String> {
    ensure_panel(&webview)?;
    let refused = || DispatchResult::refused("not_signed_in", None);
    let Ok(page) = webview.url() else { return Ok(refused()) };
    if duty_refused_on(panel_url(), &page).is_some() || !dispatch::thread_key_ok(&thread_key) {
        return Ok(refused());
    }
    let Some(instance) = server::instance(&app) else { return Ok(refused()) };
    let Ok(home) = wake::duty_home(&instance, &page.origin().ascii_serialization()) else { return Ok(refused()) };
    let Some(owner) = dispatch::signed_in_owner(&home) else { return Ok(refused()) };
    let ok = app.state::<Runtime>().withdraw_thread(home, owner, thread_key);
    Ok(if ok { DispatchResult { ok, ..Default::default() } } else { DispatchResult::refused("busy", None) })
}

#[tauri::command]
async fn panel_duty_confirm_wide(webview: Webview, app: AppHandle) -> Result<DispatchResult, String> {
    ensure_panel(&webview)?;
    let signed_out = || DispatchResult::refused("not_signed_in", None);
    let Ok(page) = webview.url() else {
        return Ok(signed_out());
    };
    if duty_refused_on(panel_url(), &page).is_some() {
        return Ok(signed_out());
    }
    let Ok(user) = app.path().home_dir() else {
        return Ok(signed_out());
    };
    let host = panel_url().origin().ascii_serialization();
    let Some(instance) = server::instance(&app) else { return Ok(signed_out()); };
    let answer = tauri::async_runtime::spawn_blocking(move || {
        let Ok(home) = wake::duty_home(&instance, &host) else {
            return signed_out();
        };
        let Some(owner) = dispatch::signed_in_owner(&home) else {
            return signed_out();
        };
        if let Some(rule) = wake::wide_allow(&user) {
            if !app.state::<Runtime>().accept_dispatch_rule(&home, &owner, &rule) {
                return DispatchResult::refused("wide_allow_unconfirmed", Some("claude"));
            }
            if dispatch::mark_wide_confirmed(
                &home.join(dispatch::WIDE_CONFIRM_FILE), &owner, &rule, wake_runtime::ts(),
            ).is_err() {
                return DispatchResult::refused("failed", None);
            }
        }
        DispatchResult { ok: true, ..DispatchResult::default() }
    })
    .await;
    Ok(answer.unwrap_or_else(|_| DispatchResult::refused("failed", None)))
}

/// The server already routed the item to the supplied agent, so the worker keeps that choice when it sends it.
#[tauri::command]
async fn panel_duty_dispatch(
    webview: Webview,
    app: AppHandle,
    item: DispatchItem,
) -> Result<DispatchResult, String> {
    ensure_panel(&webview)?;
    let signed_out = || DispatchResult::refused("not_signed_in", None);
    let Ok(page) = webview.url() else {
        return Ok(signed_out());
    };
    if duty_refused_on(panel_url(), &page).is_some() {
        return Ok(signed_out());
    }
    let Ok(user) = app.path().home_dir() else {
        return Ok(signed_out());
    };
    let host = panel_url().origin().ascii_serialization();
    let Some(instance) = server::instance(&app) else { return Ok(signed_out()); };
    let answer = tauri::async_runtime::spawn_blocking(move || {
        let Ok(home) = wake::duty_home(&instance, &host) else {
            return signed_out();
        };
        let Some(owner) = dispatch::signed_in_owner(&home) else {
            return signed_out();
        };
        if let Err(reason) = dispatch::check_item(&item) {
            return DispatchResult::refused(reason, None);
        }
        app.state::<Runtime>().dispatch(item, home, user, host, owner)
    })
    .await;
    Ok(answer.unwrap_or_else(|_| DispatchResult::refused("failed", None)))
}

#[tauri::command]
fn get_wake_status(webview: Webview, state: tauri::State<'_,Runtime>) -> Result<WakeStatus,String> {
    ensure_chrome(&webview).or_else(|_| ensure_island(&webview))?;
    Ok(state.status())
}
#[tauri::command]
fn wake_check_now(webview: Webview, state: tauri::State<'_,Runtime>) -> Result<(),String> {
    ensure_chrome(&webview)?;
    state.check();
    Ok(())
}

// ---- 强力拍一拍（催他干活）：桌面正中央置顶无焦点浮窗与灵动岛防投屏保护 ----

fn emit_panel_strong_poke_action(app: &AppHandle, detail: serde_json::Value) {
    let Ok(payload) = serde_json::to_string(&detail) else { return };
    if let Some(view) = app.get_webview("panel") {
        let _ = view.eval(format!("window.dispatchEvent(new CustomEvent('zhiyuan-strong-poke-action',{{detail:{payload}}}))"));
    }
}

/// 状态机此刻认为弹窗该不该在屏上。显示和隐藏都是排到主线程才执行的，每 3 秒的巡检和用户的点击可能交错，
/// 排在后面的旧「显示」会把刚关掉的窗又弹回来：真正动窗口前再问一次，以最新状态为准。
#[cfg(windows)]
fn poke_should_show(app: &AppHandle) -> bool {
    app.try_state::<SharedStrongPokes>()
        .and_then(|s| s.lock().ok().map(|rt| rt.last_window_visible))
        .unwrap_or(false)
}

#[cfg(windows)]
fn centre_poke_under_mouse(app: &AppHandle, window: &tauri::WebviewWindow) {
    use strong_poke::{centred_in, screen_under_mouse, Area};
    let screens = app.available_monitors().unwrap_or_default();
    let areas: Vec<Area> = screens.iter().map(|m| Area { x: m.position().x.into(), y: m.position().y.into(), w: m.size().width.into(), h: m.size().height.into() }).collect();
    let mouse = app.cursor_position().ok().map(|at| (at.x, at.y));
    if let (Some(at), Ok(size)) = (screen_under_mouse(&areas, mouse), window.outer_size()) {
        let work = screens[at].work_area();
        let work = Area { x: work.position.x.into(), y: work.position.y.into(), w: work.size.width.into(), h: work.size.height.into() };
        let (x, y) = centred_in(work, (size.width.into(), size.height.into()), 0.5);
        let _ = window.set_position(PhysicalPosition::new(x as i32, y as i32));
    }
    let _ = window.center();
}

fn show_poke_window(app: &AppHandle) {
    if selftest() { return }
    #[cfg(target_os = "macos")]
    {
        mac_island::show_poke_non_activating(app);
    }
    #[cfg(windows)]
    {
        use windows::Win32::UI::WindowsAndMessaging::{
            GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, ShowWindow, GWL_EXSTYLE,
            HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SW_SHOWNOACTIVATE,
            WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
        };
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if !poke_should_show(&handle) { return }
            let Some(window) = handle.get_webview_window("poke") else { return };
            let already_visible = window.is_visible().unwrap_or(false);
            if !already_visible {
                centre_poke_under_mouse(&handle, &window);
            }
            if let Ok(hwnd) = window.hwnd() {
                unsafe {
                    // 关键修复：绝不设置 WS_EX_NOACTIVATE（否则与 WebView2 子窗口事件链冲突导致所有按钮点击失效、
                    // 输入框无法聚焦）；改为仅在弹出瞬间使用 SW_SHOWNOACTIVATE 不抢当前打字焦点，用户点击窗口时正常激活响应。
                    let cur = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
                    let next = (cur & !(WS_EX_NOACTIVATE.0 as isize))
                        | (WS_EX_TOPMOST.0 as isize)
                        | (WS_EX_TOOLWINDOW.0 as isize);
                    if next != cur {
                        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next);
                    }
                    let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                    let _ = SetWindowPos(
                        hwnd,
                        Some(HWND_TOPMOST),
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                    );
                }
            } else {
                let _ = window.show();
            }
        });
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        if let Some(window) = app.get_webview_window("poke") {
            if !window.is_visible().unwrap_or(false) {
                let _ = window.center();
            }
            let _ = window.show();
        }
    }
}

fn hide_poke_window(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        mac_island::hide_poke_window(app);
    }
    #[cfg(windows)]
    {
        use windows::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if poke_should_show(&handle) { return }
            let Some(window) = handle.get_webview_window("poke") else { return };
            // 只调 window.hide() 关不掉：窗口是用系统接口直接显示的，窗口库自己记的仍是「没显示」，会当成无事可做。
            let _ = window.hide();
            if let Ok(hwnd) = window.hwnd() {
                unsafe {
                    let _ = ShowWindow(hwnd, SW_HIDE);
                }
            }
        });
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        if let Some(window) = app.get_webview_window("poke") {
            let _ = window.hide();
        }
    }
}

fn build_poke_snapshot(app: &AppHandle, items: Vec<strong_poke::PokeViewItem>, seq: u64) -> strong_poke::PokeViewSnapshot {
    let (enter_style, sound_enabled, theme, accent) = app
        .try_state::<SharedSettings>()
        .and_then(|s| s.lock().ok().map(|s| {
            let dark = shown_dark(&s.theme);
            (
                strong_poke::poke_style_or_default(&s.poke_enter_style).to_string(),
                s.poke_sound_enabled,
                if dark { "dark".to_string() } else { "light".to_string() },
                appearance::accent_or_default(&s.accent).to_string(),
            )
        }))
        .unwrap_or_else(|| (strong_poke::POKE_STYLE_WIGGLE.into(), true, "light".into(), appearance::DEFAULT_ACCENT.into()));
    strong_poke::PokeViewSnapshot { items, enter_style, sound_enabled, theme, accent, seq }
}

fn refresh_poke_appearance(app: &AppHandle) {
    let has_any = app
        .try_state::<SharedStrongPokes>()
        .and_then(|sp| sp.lock().ok().map(|rt| !rt.incoming.is_empty() || rt.preview_item.is_some()))
        .unwrap_or(false);
    if has_any {
        reconcile_strong_pokes(app, false, true);
    }
}

fn reconcile_strong_pokes(app: &AppHandle, force_effects: bool, force_render: bool) {
    let Some(shared) = app.try_state::<SharedStrongPokes>() else { return };
    let (manual_meeting, dnd_active) = app
        .try_state::<SharedSettings>()
        .and_then(|s| s.lock().ok().map(|s| (s.poke_meeting_mode, panel::dnd_active(s.dnd_until, unix_now()))))
        .unwrap_or((false, false));
    let protection = protection::probe_system_protection(manual_meeting, dnd_active);
    let now_ms = unix_now_ms();
    let (outcome, seq, badge_changed, need_bg_watch) = {
        let Ok(mut rt) = shared.lock() else { return };
        let prev_badge = rt.last_badge.clone();
        let prev_prot = rt.last_protected;
        let outcome = rt.reconcile(protection.active, &protection.reason, now_ms);
        let badge_changed = prev_badge != rt.last_badge || prev_prot != rt.last_protected;
        let need_bg_watch = !rt.incoming.is_empty() || rt.last_protected;
        (outcome, rt.seq, badge_changed, need_bg_watch)
    };
    if need_bg_watch {
        wake_poke_worker();
    }
    for id in outcome.newly_delivered_ids {
        emit_panel_strong_poke_action(app, serde_json::json!({ "id": id, "kind": "status", "status": "delivered" }));
    }
    for id in outcome.newly_protected_ids {
        emit_panel_strong_poke_action(app, serde_json::json!({ "id": id, "kind": "status", "status": "protected" }));
    }
    if outcome.visible_items.is_empty() {
        if outcome.was_window_visible || force_render {
            hide_poke_window(app);
        }
    } else {
        let play_effects = force_effects || outcome.should_play_sound;
        let mut played_native_sound = false;
        if force_effects || force_render || outcome.content_changed || outcome.should_play_sound || !outcome.was_window_visible {
            let snapshot = build_poke_snapshot(app, outcome.visible_items, seq);
            if play_effects && snapshot.sound_enabled {
                sound::play_cough(app);
                played_native_sound = true;
            }
            if let (Some(win), Ok(json)) = (app.get_webview_window("poke"), serde_json::to_string(&snapshot)) {
                let _ = win.eval(format!("window.__pokeUpdate&&window.__pokeUpdate({json},{play_effects})"));
            }
        }
        if !played_native_sound && play_effects {
            let sound_on = app.try_state::<SharedSettings>().and_then(|s| s.lock().ok().map(|s| s.poke_sound_enabled)).unwrap_or(true);
            if sound_on {
                sound::play_cough(app);
            }
        }
        if !outcome.was_window_visible || force_effects || outcome.should_play_sound {
            show_poke_window(app);
        }
    }
    if badge_changed || force_render || force_effects {
        notify_island(app);
    }
}

#[tauri::command]
fn panel_sync_strong_pokes(webview: Webview, app: AppHandle, items: Vec<strong_poke::StrongPokeItem>) -> Result<(), String> {
    ensure_panel(&webview)?;
    if let Ok(mut rt) = app.state::<SharedStrongPokes>().lock() {
        rt.sync_incoming(items);
    }
    reconcile_strong_pokes(&app, false, false);
    Ok(())
}

#[tauri::command]
fn panel_preview_strong_poke(webview: Webview, app: AppHandle) -> Result<(), String> {
    ensure_panel(&webview)?;
    if let Ok(mut rt) = app.state::<SharedStrongPokes>().lock() {
        rt.trigger_preview();
    }
    reconcile_strong_pokes(&app, true, true);
    Ok(())
}

#[tauri::command]
fn get_poke_state(webview: Webview, app: AppHandle) -> Result<strong_poke::PokeViewSnapshot, String> {
    ensure_poke(&webview)?;
    let (manual_meeting, dnd_active) = app
        .state::<SharedSettings>()
        .lock()
        .map(|s| (s.poke_meeting_mode, panel::dnd_active(s.dnd_until, unix_now())))
        .unwrap_or((false, false));
    let protection = protection::probe_system_protection(manual_meeting, dnd_active);
    let now_ms = unix_now_ms();
    let (visible_items, seq) = {
        let state = app.state::<SharedStrongPokes>();
        let mut rt = state.lock().map_err(|_| crate::i18n::t("poke.lock").to_string())?;
        let out = rt.reconcile(protection.active, &protection.reason, now_ms);
        (out.visible_items, rt.seq)
    };
    Ok(build_poke_snapshot(&app, visible_items, seq))
}

#[tauri::command]
fn poke_collapse(webview: Webview, app: AppHandle, id: String) -> Result<(), String> {
    ensure_poke(&webview)?;
    collapse_poke(&app, id)
}

/// 收起一张卡：点 ×、按 Esc、系统要求关窗（Alt+F4）都走这里，不丢催办。
fn collapse_poke(app: &AppHandle, id: String) -> Result<(), String> {
    let is_preview = app
        .state::<SharedStrongPokes>()
        .lock()
        .map(|mut rt| {
            let preview = rt.preview_item.as_ref().is_some_and(|p| p.id == id);
            rt.collapse_to_island(&id);
            preview
        })
        .map_err(|_| crate::i18n::t("poke.lock").to_string())?;
    reconcile_strong_pokes(app, false, true);
    if !is_preview {
        emit_panel_strong_poke_action(
            app,
            serde_json::json!({
                "id": id,
                "kind": "status",
                "status": "snoozed",
                "collapsed": true,
                "snoozeLabel": strong_poke::COLLAPSED_LABEL
            }),
        );
    }
    Ok(())
}

fn parse_poke_snooze(mode: &str, now_ms: u64, id: &str) -> Result<(strong_poke::LocalSnooze, serde_json::Value), String> {
    match mode.trim() {
        "15m" | "15" => Ok((
            strong_poke::LocalSnooze::UntilMs(now_ms.saturating_add(15 * 60_000)),
            serde_json::json!({ "id": id, "kind": "status", "status": "snoozed", "snoozeMinutes": 15, "snoozeLabel": "15 分钟后" }),
        )),
        "1h" | "60m" | "60" => Ok((
            strong_poke::LocalSnooze::UntilMs(now_ms.saturating_add(60 * 60_000)),
            serde_json::json!({ "id": id, "kind": "status", "status": "snoozed", "snoozeMinutes": 60, "snoozeLabel": "1 小时后" }),
        )),
        "after_meeting" => Ok((
            strong_poke::LocalSnooze::AfterMeeting,
            serde_json::json!({ "id": id, "kind": "status", "status": "snoozed", "afterMeeting": true, "snoozeLabel": "散会后" }),
        )),
        _ => Err(crate::i18n::t("poke.snoozeError").into()),
    }
}

#[tauri::command]
fn poke_snooze(webview: Webview, app: AppHandle, id: String, mode: String) -> Result<(), String> {
    ensure_poke(&webview)?;
    let now_ms = unix_now_ms();
    let (local_mode, payload) = parse_poke_snooze(&mode, now_ms, &id)?;
    let is_preview = app
        .state::<SharedStrongPokes>()
        .lock()
        .map(|mut rt| {
            let preview = rt.preview_item.as_ref().is_some_and(|p| p.id == id);
            rt.snooze(&id, local_mode);
            preview
        })
        .map_err(|_| crate::i18n::t("poke.lock").to_string())?;
    reconcile_strong_pokes(&app, false, true);
    if !is_preview {
        emit_panel_strong_poke_action(&app, payload);
    }
    Ok(())
}

#[tauri::command]
fn poke_quick_reply(webview: Webview, app: AppHandle, id: String, text: String) -> Result<(), String> {
    ensure_poke(&webview)?;
    let trimmed = text.trim();
    if trimmed.is_empty() { return Err(crate::i18n::t("poke.empty").into()) }
    let capped: String = trimmed.chars().take(500).collect();
    let now_ms = unix_now_ms();
    let is_preview = app
        .state::<SharedStrongPokes>()
        .lock()
        .map(|mut rt| {
            let preview = rt.preview_item.as_ref().is_some_and(|p| p.id == id);
            rt.resolve_local(&id, now_ms);
            preview
        })
        .map_err(|_| crate::i18n::t("poke.lock").to_string())?;
    reconcile_strong_pokes(&app, false, true);
    if !is_preview {
        emit_panel_strong_poke_action(&app, serde_json::json!({ "id": id, "kind": "reply", "text": capped }));
    }
    Ok(())
}

#[tauri::command]
fn poke_handoff_ai(webview: Webview, app: AppHandle, settings: tauri::State<'_, SharedSettings>, runtime: tauri::State<'_, Runtime>, id: String) -> Result<(), String> {
    ensure_poke(&webview)?;
    let now_ms = unix_now_ms();
    let item = {
        let state = app.state::<SharedStrongPokes>();
        let mut rt = state.lock().map_err(|_| crate::i18n::t("poke.lock").to_string())?;
        let found = rt.incoming.iter().find(|i| i.id == id).cloned();
        rt.resolve_local(&id, now_ms);
        found
    };
    reconcile_strong_pokes(&app, false, true);
    let Some(item) = item else { return Ok(()) };
    let default_agent = settings.lock().map_err(|_| crate::i18n::t("poke.settings").to_string())?.handoff_agent.clone();
    let chosen = wake::pick_handoff_agent(None, &default_agent)?;
    emit_panel_strong_poke_action(&app, serde_json::json!({ "id": id, "kind": "handoff_ai", "agent": chosen }));
    if wake::is_message_id(&item.message_id) {
        if let Some(home) = server::instance(&app) {
            let note = (!item.note.trim().is_empty()).then_some(item.note);
            let _ = runtime.hand_off(Handoff {
                agent: chosen.into(),
                id: item.message_id,
                home,
                note,
                at: Instant::now(),
                unrecorded: false,
            });
        }
    }
    Ok(())
}

#[tauri::command]
fn poke_open_chat(webview: Webview, app: AppHandle, id: String) -> Result<(), String> {
    ensure_poke(&webview)?;
    let now_ms = unix_now_ms();
    let item = {
        let state = app.state::<SharedStrongPokes>();
        let mut rt = state.lock().map_err(|_| crate::i18n::t("poke.lock").to_string())?;
        let found = rt.incoming.iter().find(|i| i.id == id).cloned();
        rt.resolve_local(&id, now_ms);
        found
    };
    reconcile_strong_pokes(&app, false, true);
    show_and_focus_main(&app);
    if let Some(item) = item {
        emit_panel_strong_poke_action(&app, serde_json::json!({ "id": id, "kind": "open", "poke": item }));
    }
    Ok(())
}

fn validate_poke_external_url(raw: &str) -> Result<url::Url, String> {
    let parsed = url::Url::parse(raw.trim()).map_err(|_| crate::i18n::t("poke.invalid").to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(crate::i18n::t("poke.http").into());
    }
    Ok(parsed)
}

#[tauri::command]
fn poke_open_url(webview: Webview, url: String) -> Result<(), String> {
    ensure_poke(&webview)?;
    let parsed = validate_poke_external_url(&url)?;
    open_outside(&parsed);
    Ok(())
}

#[tauri::command]
fn poke_focus_input(webview: Webview, app: AppHandle) -> Result<(), String> {
    ensure_poke(&webview)?;
    #[cfg(target_os = "macos")]
    mac_island::focus_poke_window(&app);
    #[cfg(not(target_os = "macos"))]
    if let Some(win) = app.get_webview_window("poke") {
        let _ = win.set_focus();
    }
    Ok(())
}

#[tauri::command]
fn panel_recording_available(webview: Webview, app: AppHandle, on: bool) -> Result<(), String> {
    ensure_panel(&webview)?;
    set_recording_available(&app, on)
}

#[tauri::command]
fn panel_recording_show_window(webview: Webview, app: AppHandle) -> Result<(), String> {
    ensure_panel(&webview)?;
    show_and_focus_main(&app);
    Ok(())
}

#[tauri::command]
fn panel_report_recording(webview: Webview, app: AppHandle, state: serde_json::Value) -> Result<(), String> {
    ensure_panel(&webview)?;
    recording::update(&app, recording::State::parse(&state)?)
}

#[tauri::command]
fn island_recording(webview: Webview, app: AppHandle) -> Result<recording::State, String> {
    ensure_island(&webview)?;
    recording::current(&app)
}

#[tauri::command]
fn island_recording_action(webview: Webview, app: AppHandle, action: String, id: Option<serde_json::Value>) -> Result<(), String> {
    ensure_island(&webview)?;
    if !recording::island_action(&action) { return Err(crate::i18n::t("rec.unsupported").into()); }
    if action == "open" { show_and_focus_main(&app); }
    recording::send(&app, &action, id.as_ref().and_then(|v| v.as_str()))
}

#[tauri::command]
fn island_open_pokes(webview: Webview, app: AppHandle) -> Result<(), String> {
    ensure_island(&webview)?;
    if let Ok(mut rt) = app.state::<SharedStrongPokes>().lock() {
        rt.expand_from_island();
    }
    reconcile_strong_pokes(&app, false, true);
    Ok(())
}

#[tauri::command]
fn island_set_meeting_mode(webview: Webview, app: AppHandle, settings: tauri::State<'_, SharedSettings>, on: bool) -> Result<(), String> {
    ensure_island(&webview)?;
    {
        let mut s = settings.lock().map_err(|_| crate::i18n::t("poke.settings").to_string())?;
        let mut next = s.clone();
        next.poke_meeting_mode = on;
        save_settings(&app, &next)?;
        *s = next;
    }
    reconcile_strong_pokes(&app, false, true);
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // The strong reminder's two notes are made in the floating bar's page, which nobody has clicked: on Windows the
    // browser engine only lets a page sound without a click when told so. Added to whatever is set already.
    #[cfg(windows)]
    {
        const KEY: &str = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS";
        let set = std::env::var(KEY).unwrap_or_default();
        if !set.contains("--autoplay-policy") { std::env::set_var(KEY, format!("{set} --autoplay-policy=no-user-gesture-required").trim()); }
    }
    let mut context = tauri::generate_context!();
    let _ = APP_ID.set(context.config().identifier.clone());
    // A copy under test goes by another name, so that it and the real client never count as the same application
    // ("one running copy" below goes by that name). Its files stay where they were: the settings (see `data_dir`)
    // and, on Windows, the browser engine's folder, which would otherwise follow the name.
    if selftest() {
        let real = context.config().identifier.clone();
        #[cfg(windows)]
        if std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").is_none() {
            if let Some(local) = std::env::var_os("LOCALAPPDATA") { std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", std::path::PathBuf::from(local).join(&real)); }
        }
        context.config_mut().identifier = boot::selftest_identifier(&real, std::env::var("DAZI_SELFTEST_INSTANCE").ok().as_deref());
    }
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(|view| {
        if view.label() == "panel" {
            recording::reset(view.app_handle());
            set_panel_settings(view.app_handle(), false);
        }
    });
    // One running copy, and this has to be the first plugin: started again, the client does not start a second
    // time (with a second floating bar); the copy already running shows its main window in front instead.
    #[cfg(not(target_os = "macos"))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        eprintln!("[dazi-desktop] 又被启动了一次：不再开第二个，把已开着的主窗口显示到前面");
        show_and_focus_main(app);
    }));
    let builder = match update::channel() {
        Some(c) => builder.plugin(tauri_plugin_updater::Builder::new().pubkey(c.pubkey).build()),
        None => builder,
    };
    builder
        .manage(Runtime::default())
        .manage(Mutex::new(Settings::default()))
        .manage(SharedPanel::default())
        .manage(Mutex::new(recording::State::default()))
        .manage(SharedStrongPokes::default())
        .manage(Mutex::new(panel::Downloads::default()))
        .manage(Updates::default())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().with_handler(|app, shortcut, event| {
            let record = shortcut.id() == RECORD_KEY.load(Ordering::SeqCst);
            if !record && shortcut.id() != MAIN_KEY.load(Ordering::SeqCst) { return }
            let pressed = event.state() == ShortcutState::Pressed;
            if held_key(record).swap(pressed, Ordering::SeqCst) || !pressed { return }
            if record {
                if !RECORD_AVAILABLE.load(Ordering::SeqCst) { return }
                // The bridge holds the latest toggle until the panel has installed its listener.
                if recording::send(app, "toggle", None).is_err() || !PANEL_READY.load(Ordering::SeqCst)
                    || !PANEL_SETTINGS.load(Ordering::SeqCst) {
                    show_and_focus_main(app);
                }
            } else {
                let state = toggle_main_visibility(app);
                eprintln!("[dazi-desktop] global shortcut -> main {state}");
            }
        }).build())
        .setup(|app| {
            let handle = app.handle();
            let loaded = load_settings(handle);
            i18n::select(loaded.language.as_deref().unwrap_or_else(|| i18n::system()));
            let configured = server::load(handle);
            if let Some(origin) = &configured { app.add_capability(server::capability(origin).as_str())?; }
            let entry = configured.as_ref().map(|url| url.join("/client").unwrap()).unwrap_or_else(|| "about:blank".parse().unwrap());
            PANEL_URL.set(entry).expect("single application setup");
            *app.state::<SharedSettings>().lock().map_err(|_| crate::i18n::t("settings.unavailable"))? = loaded.clone();
            let dark = loaded.theme == "dark" || (loaded.theme == "system" && system_is_dark());
            let initial_bg = if dark { Color(9, 9, 11, 255) } else { Color(241, 241, 243, 255) };
            let product_name = i18n::t("brand");
            let main = WindowBuilder::new(app, "main")
                .title(product_name).inner_size(1120.0, 760.0).min_inner_size(820.0, 560.0)
                .decorations(false).shadow(true).center().visible(false);
            let main = main.background_color(initial_bg);
            let main = main.build()?;
            #[cfg(windows)]
            apply_window_appearance(&main, &loaded.theme, true);
            if selftest() { let _ = main.set_position(PhysicalPosition::new(OFF_SCREEN, OFF_SCREEN)); }
            let panel_app = app.handle().clone();
            let popup_app = app.handle().clone();
            let nav_app = app.handle().clone();
            let panel = WebviewBuilder::new("panel", WebviewUrl::External(panel_url().clone()))
                .zoom_hotkeys_enabled(false)
                // Let the panel page's own HTML5 drag-and-drop handlers receive dropped files instead of Tauri swallowing them.
                .disable_drag_drop_handler()
                .on_download(panel_download)
                .on_navigation(move |url| handle_panel_navigation(&nav_app, url))
                .on_new_window(move |url, features| open_sign_in_window(&popup_app, &url, features))
                .initialization_script(include_str!("../../src/panel-bridge.js")
                    .replace("__DAZI_BRIDGE_LABELS__", &bridge_labels().to_string())
                    .replace("__UPDATES_ENABLED__", if update::channel().is_some() { "true" } else { "false" })
                    .replace("__CONFIGURED_ORIGIN__", &serde_json::to_string(&panel_url().origin().ascii_serialization())?))
                // Behind the page while it has nothing of its own yet, and while it fades in: the frame's colour, not white.
                .background_color(initial_bg)
                .on_page_load(move |webview, payload| {
                    // Another page: it has the 客户端 tab of 设置 only once it says so again.
                    if payload.event() == PageLoadEvent::Started {
                        set_panel_zoom_ready(&panel_app, false);
                        recording::reset(&panel_app);
                        set_panel_settings(&panel_app, false);
                        let _ = set_panel_duty(&panel_app, false);
                        // Another page (signed out, another person, the other host): the numbers handed to the
                        // page before it mean nothing any more.
                        if let Ok(mut records) = panel_app.state::<Mutex<panel::Downloads>>().lock() { records.clear(); }
                    }
                    if payload.event() == PageLoadEvent::Finished {
                        apply_panel_zoom(&panel_app, saved_panel_zoom(&panel_app));
                        request_panel_zoom_ready(&panel_app);
                        if panel::is_blank(payload.url()) {
                            if let Ok(mut waiting) = BLANK_LOADED.lock() {
                                if let Some(sender) = waiting.take() { let _ = sender.send(()); }
                            }
                            return;
                        }
                        refresh_bridge_labels(&webview);
                        configure_panel_webview(&webview);
                        if panel::same_server(panel_url(), payload.url()) && THEME_SEED.swap(false, Ordering::SeqCst) {
                            // Pushing the theme refreshes the icon and takes the settings lock again.
                            let theme = panel_app.state::<SharedSettings>().lock().ok().map(|settings| settings.theme.clone());
                            if let Some(theme) = theme { push_theme_to_page(&panel_app, &theme); }
                        }
                        main_view_loaded(&panel_app, payload.url());
                    }
                });
            let _panel_view = main.add_child(panel, tauri::LogicalPosition::new(0.0, CHROME_HEIGHT), tauri::LogicalSize::new(1120.0, 760.0 - CHROME_HEIGHT))?;
            #[cfg(windows)]
            recording::install_permissions(&_panel_view);
            #[cfg(target_os = "macos")]
            mac_island::install_recording_permissions(&_panel_view);
            let chrome = WebviewBuilder::new("chrome", WebviewUrl::App("chrome.html".into())).zoom_hotkeys_enabled(false).background_color(initial_bg)
                .initialization_script(boot::theme_script(dark));
            main.add_child(chrome, tauri::LogicalPosition::new(0.0, 0.0), tauri::LogicalSize::new(1120.0, CHROME_HEIGHT))?;
            layout_webviews(&app.handle())?;
            // Shown at once, with the local start screen in it; the online page takes over when it is there. A copy
            // under test is shown too (its pages have to run), where nobody sees it and without the focus.
            if selftest() { let _ = main.set_position(PhysicalPosition::new(OFF_SCREEN, OFF_SCREEN)); let _ = main.show(); }
            else { let _ = main.show(); let _ = main.set_focus(); }
            // Only the window shortcut is global until the current panel opts into recording.
            match loaded.shortcut.parse::<Shortcut>() {
                Ok(key) => match app.global_shortcut().register(key) {
                    Ok(()) => MAIN_KEY.store(key.id(), Ordering::SeqCst),
                    Err(err) => eprintln!("[dazi-desktop] failed to register main shortcut: {err}"),
                },
                Err(err) => eprintln!("[dazi-desktop] invalid main shortcut: {err}"),
            }
            let notify_app = app.handle().clone();
            let _ = app.notification().on_action(move |_action| { show_main_at_unread(&notify_app, true); });
            if let Some(island) = app.get_webview_window("island") {
                start_island(&app.handle(), loaded.island_at, loaded.island_rel_at, loaded.island_monitor.clone(), effective_top_pinned(&loaded));
                if loaded.island_enabled {
                    let _ = island.set_always_on_top(true);
                    let docked = ISLAND.lock().map(|rt| rt.docked).unwrap_or(false);
                    sync_island_level(&app.handle(), docked);
                } else {
                    let _ = island.hide();
                }
            }
            if let Some(w) = app.get_window("island") { w.set_title(i18n::t("island.title"))?; }
            let toggle_main_item = MenuItem::with_id(app, "toggle_main", i18n::t("tray.show"), true, None::<&str>)?;
            let settings_item = MenuItem::with_id(app, "settings", i18n::t("tray.settings"), true, None::<&str>)?;
            let toggle_island_item = MenuItem::with_id(app, "toggle_island", i18n::t("island.toggle"), true, None::<&str>)?;
            let wake_item = MenuItem::with_id(app,"toggle_wake",i18n::t("wake.pause"),true,None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", i18n::t("quit"), true, None::<&str>)?;
            let server_item = MenuItem::with_id(app, "server", i18n::t("server.switch"), true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&toggle_main_item, &settings_item, &server_item, &toggle_island_item, &wake_item, &sep, &quit_item])?;
            app.manage(menu.clone());
            let mut tray = TrayIconBuilder::with_id("dazi-tray").menu(&menu).show_menu_on_left_click(false).tooltip(product_name)
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "toggle_wake" => { let paused = app.state::<Runtime>().pause(); let _ = wake_item.set_text(if paused {i18n::t("wake.resume")} else {i18n::t("wake.pause")}); }
                    "toggle_main" => show_and_focus_main(app),
                    "server" => {
                        let handle = app.clone();
                        tauri::async_runtime::spawn_blocking(move || {
                            if let Err(e) = server::show(&handle) { eprintln!("服务器设置：{e}"); }
                        });
                    }
                    "settings" => open_panel_settings(app, ""),
                    "toggle_island" => { let _ = toggle_island_enabled(app); }
                    "quit" => { ALLOW_EXIT.store(true, Ordering::SeqCst); app.exit(0); }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| { if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event { show_and_focus_main(tray.app_handle()); } });
            // The mark in one colour. A Mac colours a template icon for the menu bar (light or dark) by itself.
            #[cfg(target_os = "macos")]
            { tray = tray.icon(tauri::image::Image::from_bytes(appearance::tray_icon(&loaded.icon, false))?).icon_as_template(true); }
            #[cfg(not(target_os = "macos"))]
            { tray = tray.icon(tauri::image::Image::from_bytes(appearance::tray_icon(&loaded.icon, taskbar_is_dark()))?); }
            tray.build(app)?;
            #[cfg(target_os = "macos")]
            mac_island::install_power_observers(app.handle().clone());
            refresh_app_icon(&app.handle());
            if configured.is_none() { server::show(app.handle())?; }
            let update_app = app.handle().clone();
            std::thread::spawn(move || {
                if update::channel().is_none() || selftest() { return }
                restore_ready_update(&update_app);
                std::thread::sleep(update::FIRST_CHECK);
                loop {
                    let began = Instant::now();
                    look_for_update(&update_app, false);
                    loop {
                        let failed = update_app.state::<Updates>().retry_soon.load(Ordering::SeqCst);
                        let waited = began.elapsed();
                        if update::next_look_due(waited, failed, selftest()) { break }
                        let target = if failed {
                            if selftest() { update::RETRY_AFTER_UNDER_TEST } else { update::RETRY_AFTER }
                        } else {
                            update::CHECK_EVERY
                        };
                        let remain = target.saturating_sub(waited).max(Duration::from_secs(1));
                        let (lock, cv) = UPDATE_WAKE.get_or_init(|| (Mutex::new(0), Condvar::new()));
                        if let Ok(guard) = lock.lock() {
                            let seq = *guard;
                            let _ = cv.wait_timeout_while(guard, remain, |s| *s == seq);
                        }
                    }
                }
            });
            if let Some(home) = server::instance(app.handle()) {
                fs::create_dir_all(&home)?;
                wake_runtime::start(app.handle().clone(), home, app.path().home_dir()?);
            }
            if !selftest() {
                let poke_app = app.handle().clone();
                std::thread::spawn(move || loop {
                    let need_check = poke_app
                        .try_state::<SharedStrongPokes>()
                        .and_then(|sp| sp.lock().ok().map(|rt| !rt.incoming.is_empty() || rt.last_protected))
                        .unwrap_or(false);
                    let (lock, cv) = POKE_WAKE.get_or_init(|| (Mutex::new(0), Condvar::new()));
                    if !need_check {
                        if let Ok(guard) = lock.lock() {
                            let seq = *guard;
                            drop(cv.wait_while(guard, |s| *s == seq));
                        }
                        continue;
                    }
                    if let Ok(guard) = lock.lock() {
                        let seq = *guard;
                        let _ = cv.wait_timeout_while(guard, Duration::from_secs(3), |s| *s == seq);
                    }
                    let still_need = poke_app
                        .try_state::<SharedStrongPokes>()
                        .and_then(|sp| sp.lock().ok().map(|rt| !rt.incoming.is_empty() || rt.last_protected))
                        .unwrap_or(false);
                    if still_need {
                        reconcile_strong_pokes(&poke_app, false, false);
                    }
                });
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            #[cfg(target_os = "macos")]
            if window.label() == "island" && matches!(event, WindowEvent::Destroyed) { mac_island::clear_notch_input(); }
            #[cfg(windows)]
            if matches!(event, WindowEvent::ThemeChanged(_)) {
                let theme = window.app_handle().state::<SharedSettings>().lock().ok().map(|s| s.theme.clone());
                if let Some(theme) = theme { apply_window_appearance(window, &theme, false); }
            }
            if window.label() == "poke" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    if !ALLOW_EXIT.load(Ordering::SeqCst) {
                        api.prevent_close();
                        // 跟点 × 一样收起最上面那张；没有卡却还留着窗，就直接藏掉。
                        let app = window.app_handle();
                        let top = app.try_state::<SharedStrongPokes>().and_then(|s| s.lock().ok().and_then(|rt| rt.top_visible_id.clone()));
                        match top {
                            Some(id) => { let _ = collapse_poke(app, id); }
                            None => hide_poke_window(app),
                        }
                    }
                }
            }
            if window.label() == "main" {
                match event {
                    WindowEvent::Resized(_) => {
                        let _ = layout_webviews(window.app_handle());
                        if let (Some(chrome), Ok(maximized)) = (window.app_handle().get_webview("chrome"), window.is_maximized()) {
                            let _ = chrome.eval(format!("window.dispatchEvent(new CustomEvent('shell-maximized',{{detail:{maximized}}}))"));
                        }
                    }
                    WindowEvent::CloseRequested { api, .. } if !ALLOW_EXIT.load(Ordering::SeqCst) => {
                        api.prevent_close();
                        #[cfg(windows)]
                        if window.app_handle().state::<SharedSettings>().lock().is_ok_and(|s| s.close_action == "quit") {
                            ALLOW_EXIT.store(true, Ordering::SeqCst);
                            window.app_handle().exit(0);
                            return;
                        }
                        let _ = window.hide();
                    }
                    _ => {}
                }
            }
        })
        .invoke_handler(tauri::generate_handler![panel_recording_available, panel_recording_show_window, panel_report_recording, island_recording, island_recording_action, panel_download_open, panel_download_reveal, panel_report_duty, panel_sync_strong_pokes, panel_preview_strong_poke, get_poke_state, poke_collapse, poke_snooze, poke_quick_reply, poke_handoff_ai, poke_open_chat, poke_open_url, poke_focus_input, island_open_pokes, island_set_meeting_mode, island_play_chime, ui_language, set_ui_language, server::open_server_settings, server::current_server, server::switch_server, get_update_state, update_check_now, update_install, set_update_bar, panel_report_inbox, panel_report_theme, panel_report_accent, panel_handoff, panel_duty_start, panel_duty_pick, panel_duty_dispatch, panel_duty_confirm_wide, panel_duty_cancel, get_island_state, island_hit, island_placed, island_open, island_handoff, island_ack, island_set_dnd, island_set_sound, island_set_notch_docked, island_begin_drag, island_commit_fly_top, island_open_settings, island_quit, get_wake_status, wake_check_now, get_settings, set_setting, open_settings, settings_ready, window_action, toggle_island, panel_ready, panel_report_zoom_ready, panel_zoom_step, boot_state, splash_done, boot_retry, sign_out, panel_sign_out, panel_forget_sign_in, panel_open_sign_in, panel_sign_in_with_browser, panel_diagnostics, panel_client_settings, panel_set_client_setting, panel_update_check, panel_update_install, panel_wake_status, panel_wake_check_now, panel_settings_ready])
        .build(context)
        .expect("error while running dazi desktop application")
        .run(|_app, _event| {
            // macOS: a click on the Dock icon brings the main window back (closing it only hides it).
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _event { show_and_focus_main(_app); }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unread(id: &str) -> panel::InboxItem {
        panel::InboxItem { id: id.into(), from: "陈小安".into(), preview: "@我".into(), confirm: false, kind: panel::Kind::Mention, at: 0, hold: true }
    }

    #[test]
    fn 常驻卡_处理掉新的一条或它在别处读掉_还在等的旧一条重新展开() {
        let d = panel::Levels::default();
        let mut st = PanelState { items: vec![unread("a"), unread("b")], held: vec!["a".into(), "b".into()], urgent: Some("b".into()), ..PanelState::default() };
        // 卡片还被 b 占着：不动。
        assert!(!resurface_held(&mut st, &d));
        // 本人处理了 b：a 还在等，重新展开，不响强提醒的铃（hold）。
        deal_with(&mut st, "b");
        assert!(resurface_held(&mut st, &d));
        assert_eq!(st.urgent.as_deref(), Some("a"));
        assert_eq!(st.held, vec!["a".to_string()]);
        let alert = st.alert.as_ref().expect("a 又上了卡片");
        assert_eq!((alert.level, alert.item.id.as_str(), alert.item.hold), (panel::Show::Urgent, "a", true));
        // a 在别处读掉了（不在未读里）：不再展开，记录也清掉。
        deal_with(&mut st, "a");
        st.held = vec!["a".into()];
        st.items = vec![unread("b")];
        assert!(!resurface_held(&mut st, &d));
        assert!(st.held.is_empty() && st.urgent.is_none());
    }

    #[test]
    fn 常驻卡_等着的那类后来改成静默_不再重新展开() {
        let silent = panel::Levels { personal: panel::Level::Silent, ..panel::Levels::default() };
        let mut st = PanelState { items: vec![unread("a")], held: vec!["a".into()], ..PanelState::default() };
        assert!(!resurface_held(&mut st, &silent));
        assert!(st.held.is_empty() && st.urgent.is_none() && st.alert.is_none());
    }

    #[test]
    fn 常驻卡_同一批来了两条_都排上队_处理掉展示的那条后另一条接着展开() {
        let d = panel::Levels::default();
        // 页面按新到旧上报：b 比 a 新。两条都是普通档的被 @、都该常驻。
        let fresh = vec![unread("b"), unread("a")];
        let alerts = panel::plan_alerts(&fresh, &d, false, true, false);
        assert_eq!(alerts.held, vec!["b".to_string(), "a".to_string()]);
        let mut st = PanelState { items: fresh.clone(), ..PanelState::default() };
        for id in alerts.held.iter().rev() { if !st.held.contains(id) { st.held.push(id.clone()); } }
        let (_, shown) = alerts.show.expect("有一条上卡");
        assert_eq!(shown.id, "b");
        st.urgent = Some(shown.id.clone());
        // 处理掉 b：a 接着展开。
        deal_with(&mut st, "b");
        assert!(resurface_held(&mut st, &d));
        assert_eq!(st.urgent.as_deref(), Some("a"));
    }

    #[test]
    fn 悬浮条关着时告诉页面哪几类是静默的() {
        let d = panel::Levels::default();
        let q = QuietKinds::of(&d, false);
        assert_eq!((q.confirm, q.personal), (false, false));
        let q = QuietKinds::of(&panel::Levels { personal: panel::Level::Silent, ..d }, false);
        assert_eq!((q.confirm, q.personal), (false, true));
        let q = QuietKinds::of(&d, true);
        assert_eq!((q.confirm, q.personal), (true, true));
        assert_eq!(serde_json::to_value(InboxAnswer { island: false, quiet: QuietKinds::of(&d, true) }).unwrap(), serde_json::json!({ "island": false, "quiet": { "confirm": true, "personal": true } }));
    }

        #[cfg(windows)]
    #[test]
    fn registered_protocol_keys_are_visible() {
        assert!(windows_scheme_registered("https"));
        let suffix = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        assert!(!windows_scheme_registered(&format!("dazi-unregistered-{}-{suffix}", std::process::id())));
    }
    #[test]
    fn sign_out_commands_are_declared_for_the_right_views() {
        let commands = include_str!("../build.rs");
        assert!(commands.contains("\"panel_sign_out\""));
        assert!(commands.contains("\"panel_forget_sign_in\""));
        let remote = include_str!("../panel-capability.json");
        assert!(remote.contains("allow-panel-sign-out"));
        assert!(remote.contains("allow-panel-forget-sign-in"));
        assert!(!remote.contains("allow-sign-out"));
        let local = include_str!("../capabilities/island-local.json");
        assert!(local.contains("allow-sign-out"));
        assert!(registered_commands().contains(&"sign_out") && registered_commands().contains(&"panel_sign_out") && registered_commands().contains(&"panel_forget_sign_in"));
    }

    /// The commands handed to tauri, read from the one line that hands them over (the name of the macro is put
    /// together here, so this test's own text is not mistaken for that line).
    fn registered_commands() -> Vec<&'static str> {
        let line = include_str!("lib.rs").lines().find(|l| l.contains(concat!("generate_", "handler!["))).expect("the line that registers the commands");
        let inside = &line[line.find('[').unwrap() + 1..line.rfind(']').unwrap()];
        inside.split(',').map(str::trim).filter(|s| !s.is_empty()).collect()
    }

    // 客户端 in the panel's 设置: the page reads and writes the client's settings through its own commands only, and
    // only the settings it shows; the top bar keeps its settings button and nothing more of a settings page.
    #[test]
    fn panel_settings_commands_are_the_panels_and_the_top_bars_only() {
        let commands = include_str!("../build.rs");
        let remote = include_str!("../panel-capability.json");
        let local = include_str!("../capabilities/island-local.json");
        let registered = registered_commands();
        for name in ["panel_client_settings", "panel_set_client_setting", "panel_update_check", "panel_update_install", "panel_wake_status", "panel_wake_check_now", "panel_settings_ready"] {
            assert!(commands.contains(&format!("\"{name}\"")), "{name}");
            assert!(registered.contains(&name), "{name}");
            assert!(remote.contains(&format!("\"allow-{}\"", name.replace('_', "-"))), "{name}");
            assert!(!local.contains(&format!("\"allow-{}\"", name.replace('_', "-"))), "{name}");
        }
        for name in ["open_settings", "settings_ready"] {
            assert!(commands.contains(&format!("\"{name}\"")), "{name}");
            assert!(registered.contains(&name), "{name}");
            assert!(local.contains(&format!("\"allow-{}\"", name.replace('_', "-"))), "{name}");
            assert!(!remote.contains(&format!("\"allow-{}\"", name.replace('_', "-"))), "{name}");
        }
        // The page never gets the top bar's own commands.
        for local_only in ["allow-set-setting", "allow-get-settings", "allow-update-install", "allow-wake-check-now"] { assert!(!remote.contains(&format!("\"{local_only}\"")), "{local_only}"); }
        // The page of settings in the top bar is gone, and with it the mode that laid it over the window.
        let gone = concat!("set_shell", "_mode");
        assert!(!commands.contains(gone) && !local.contains(&gone.replace('_', "-")) && !registered.contains(&gone));
        assert!(!include_str!("lib.rs").contains(&format!("fn {gone}(")));
    }

    #[test]
    fn strong_poke_commands_enforce_panel_and_local_boundaries() {
        let commands = include_str!("../build.rs");
        let remote = include_str!("../panel-capability.json");
        let local = include_str!("../capabilities/island-local.json");
        let registered = registered_commands();
        for name in ["panel_sync_strong_pokes", "panel_preview_strong_poke"] {
            assert!(commands.contains(&format!("\"{name}\"")), "{name}");
            assert!(registered.contains(&name), "{name}");
            assert!(remote.contains(&format!("\"allow-{}\"", name.replace('_', "-"))), "{name}");
            assert!(!local.contains(&format!("\"allow-{}\"", name.replace('_', "-"))), "{name}");
        }
        for name in [
            "get_poke_state",
            "poke_collapse",
            "poke_snooze",
            "poke_quick_reply",
            "poke_handoff_ai",
            "poke_open_chat",
            "poke_open_url",
            "poke_focus_input",
            "island_open_pokes",
            "island_set_meeting_mode",
        ] {
            assert!(commands.contains(&format!("\"{name}\"")), "{name}");
            assert!(registered.contains(&name), "{name}");
            assert!(local.contains(&format!("\"allow-{}\"", name.replace('_', "-"))), "{name}");
            assert!(!remote.contains(&format!("\"allow-{}\"", name.replace('_', "-"))), "{name}");
        }
        assert!(local.contains("\"poke\""));
    }

    #[test]
    fn strong_poke_snooze_and_url_and_windows_click_regressions() {
        // 回归 1：兼容 15m/15、1h/60m/60、after_meeting，拒绝非法值
        assert!(parse_poke_snooze("15m", 1_000, "p1").is_ok());
        assert!(parse_poke_snooze("15", 1_000, "p1").is_ok());
        assert!(parse_poke_snooze("1h", 1_000, "p1").is_ok());
        assert!(parse_poke_snooze("60", 1_000, "p1").is_ok());
        assert!(parse_poke_snooze("after_meeting", 1_000, "p1").is_ok());
        assert!(parse_poke_snooze("invalid", 1_000, "p1").is_err());

        // 回归 2：强拍外链仅允许 http/https
        assert!(validate_poke_external_url("https://files.example.org/docx/abc").is_ok());
        assert!(validate_poke_external_url("http://127.0.0.1:8080/a").is_ok());
        assert!(validate_poke_external_url("file:///etc/passwd").is_err());
        assert!(validate_poke_external_url("javascript:alert(1)").is_err());

        // 回归 3：Windows 弹强拍窗不得强加 WS_EX_NOACTIVATE，避免吞掉 WebView2 按钮点击
        let shell = include_str!("lib.rs");
        let start = shell.find("fn show_poke_window(").expect("show_poke_window");
        let body = &shell[start..start + 1600.min(shell.len() - start)];
        assert!(!body.contains("| (WS_EX_NOACTIVATE.0 as isize)"), "Windows 强拍窗不能叠加 WS_EX_NOACTIVATE");
        assert!(body.contains("SW_SHOWNOACTIVATE"));
    }

    // 值守: started from the panel page alone, by naming the agent (and, after a `wide_allow`, whether the person said
    // to go ahead). The page passes no words of its own, and the wait for the result is not on the main thread.
    #[test]
    fn duty_is_started_by_the_panel_page_alone_and_it_names_only_the_agent() {
        let name = "panel_duty_start";
        assert!(include_str!("../build.rs").contains(&format!("\"{name}\"")));
        assert!(registered_commands().contains(&name));
        assert!(include_str!("../panel-capability.json").contains("\"allow-panel-duty-start\""));
        // Granted at run time to the configured origin alone, with the panel's other commands.
        let acl: serde_json::Value = serde_json::from_str(&server::capability(&panel::server_origin("https://panel.example.test").unwrap())).unwrap();
        assert!(acl["permissions"].as_array().unwrap().iter().any(|p| p == "allow-panel-duty-start"));
        assert_eq!(acl["remote"]["urls"], serde_json::json!(["https://panel.example.test/*"]));
        assert!(!include_str!("../capabilities/island-local.json").contains("duty"));
        assert!(!include_str!("../capabilities/server-local.json").contains("duty"));
        let shell = include_str!("lib.rs");
        let signature = shell.lines().find(|l| l.contains(&format!("fn {name}("))).expect("the command");
        assert_eq!(signature, "async fn panel_duty_start(webview: Webview, app: AppHandle, agent: String, accept_wide: Option<bool>, duty_id: Option<String>) -> Result<DutyResult, String> {");
        let body = &shell[shell.find(signature).unwrap()..];
        let body = &body[..body.find("\n}\n").unwrap()];
        assert!(body.contains("ensure_panel(&webview)?;") && body.contains("spawn_blocking") && body.contains("DUTY_ANSWER_WAIT"));
        // Without the flag, or with anything but true, the person has not said to go ahead.
        assert!(body.contains("accept_wide == Some(true)"));
        // GPT 客户端评审（12-01）第 1 条：the configured server's instance folder, its command line signed in to that server,
        // before anything is queued (`wake::duty_home`); never the hand-over's, which goes by the folder alone.
        assert!(body.contains("wake::duty_home(") && !body.contains("handoff_home"));
        assert!(body.contains("server::instance(&app)") && body.contains("panel_url().origin()"));
        assert!(body.find("wake::duty_home(").unwrap() < body.find("start_duty(").unwrap());
        // It has no say in the settings the page may change, and the settings have no say in it.
        assert!(!PANEL_SETTING_KEYS.iter().any(|key| key.contains("duty")));
        assert_eq!(wake_runtime::DUTY_ANSWER_WAIT.as_secs(), 90);
    }

    // 值守: only from the panel once signed in. The welcome page, the home page and the sign-in address of the configured
    // server are told 还没登录, before anything is queued (and so is a page of any other origin); the panel's own pages go
    // on as before.
    #[test]
    fn duty_is_started_from_the_signed_in_panel_only() {
        let u = |s: &str| url::Url::parse(s).unwrap();
        let server = panel::server_origin("https://panel.example.test").unwrap();
        let not_yet = r#"{"ok":false,"reason":"failed","detail":"还没登录"}"#;
        for before in [
            "https://panel.example.test/client",
            "https://panel.example.test/client/",
            "https://panel.example.test/client?login=1",
            "https://panel.example.test/",
            "https://panel.example.test/api/ov-platform/auth/login?panel=1",
            "https://panel.example.test/auth/login",
            "https://other.example.test/app",
            "https://panel.example.test:8443/app",
        ] {
            let refused = duty_refused_on(&server, &u(before)).unwrap_or_else(|| panic!("{before}"));
            assert_eq!(serde_json::to_string(&refused).unwrap(), not_yet, "{before}");
        }
        for inside in ["https://panel.example.test/app", "https://panel.example.test/app/", "https://panel.example.test/client/panel", "https://panel.example.test/panel/3#x"] {
            assert_eq!(duty_refused_on(&server, &u(inside)), None, "{inside}");
        }
        // The command looks before it asks the worker for anything, right after making sure it is the panel's view.
        let shell = include_str!("lib.rs");
        let body = &shell[shell.find(concat!("async fn panel_", "duty_start(")).unwrap()..];
        let body = &body[..body.find("\n}\n").unwrap()];
        let (ensure, refuse, ask) = (body.find("ensure_panel(&webview)?;").unwrap(), body.find("duty_refused_on(panel_url(), &webview.url()").unwrap(), body.find("start_duty(").unwrap());
        assert!(ensure < refuse && refuse < ask);
    }

    #[test]
    fn the_panel_may_change_the_settings_it_shows_and_no_others() {
        for key in PANEL_SETTING_KEYS { assert!(panel_may_set(key), "{key}"); }
        for key in ["theme", "accent", "island_at", "dnd_until", "version", "settings_revision", "panel_url", "", "autostart "] { assert!(!panel_may_set(key), "{key}"); }
        // What it is shown is exactly what it may change.
        let shown = serde_json::to_value(PanelClientValues::from(&Settings::default())).unwrap();
        assert!(panel_may_set("icon"));
        assert_eq!(shown["icon"], "pill");
        let mut names: Vec<&str> = shown.as_object().unwrap().keys().map(String::as_str).collect();
        names.sort();
        let mut keys = PANEL_SETTING_KEYS.to_vec();
        keys.sort();
        assert_eq!(names, keys);
    }

    #[test]
    fn settings_round_trip() {
        let settings = Settings { theme: "dark".into(), close_action: "quit".into(), icon: "crystal".into(), ..Settings::default() };
        let path = std::env::temp_dir().join(format!("dazi-shell-test-{}.json", std::process::id()));
        write_settings_file(&path, &settings).unwrap();
        let decoded = read_settings_file(&path);
        assert_eq!(decoded.icon, appearance::DEFAULT_ICON);
        for file in [r#"{"theme":"dark"}"#, r#"{"icon":"unknown"}"#] {
            fs::write(&path, file).unwrap();
            assert_eq!(read_settings_file(&path).icon, "pill");
        }
        let _ = fs::remove_file(path);
        assert_eq!(decoded.theme, "dark"); assert_eq!(decoded.close_action, "quit");
    }
    #[test]
    fn wake_is_on_by_default_and_a_saved_choice_is_kept() {
        let fresh = Settings::default();
        assert!(fresh.wake_enabled);
        assert!(!fresh.wake_dry_run);
        let path = std::env::temp_dir().join(format!("dazi-shell-wake-default-{}.json", std::process::id()));
        // No settings file, or one saved before the switch existed: on.
        assert_eq!(load_settings_file(&path).1, false);
        assert!(read_settings_file(&path).wake_enabled);
        fs::write(&path, r#"{"theme":"dark"}"#).unwrap();
        assert!(read_settings_file(&path).wake_enabled);
        // Someone who switched it off in this version (the file carries the mark) stays off.
        fs::write(&path, r#"{"wake_enabled":false,"settings_revision":1}"#).unwrap();
        let (saved, migrated) = load_settings_file(&path);
        let _ = fs::remove_file(path);
        assert!(!saved.wake_enabled && !migrated);
        assert!(!saved.wake_dry_run);
    }
    #[test]
    fn an_unmarked_settings_file_gets_wakes_switched_on_once() {
        let path = std::env::temp_dir().join(format!("dazi-shell-revision-{}.json", std::process::id()));
        assert_eq!(Settings::default().settings_revision, SETTINGS_REVISION);
        // A file from an older client: "off" there was the old default written out. Everything else is kept.
        fs::write(&path, r#"{"wake_enabled":false,"wake_dry_run":true,"theme":"dark","wake_codex":false,"version":"0.4.0"}"#).unwrap();
        let (old, migrated) = load_settings_file(&path);
        assert!(migrated);
        assert!(old.wake_enabled);
        assert_eq!(old.settings_revision, SETTINGS_REVISION);
        assert_eq!((old.wake_dry_run, old.theme.as_str(), old.wake_codex), (true, "dark", false));
        // Written back with the mark; the person then switches it off, and that is kept from now on.
        write_settings_file(&path, &Settings { wake_enabled: false, ..old }).unwrap();
        assert!(fs::read_to_string(&path).unwrap().contains("\"settings_revision\": 1"));
        let (chosen, again) = load_settings_file(&path);
        assert!(!chosen.wake_enabled && !again);
        // A mark from a newer client is left alone, as is its choice.
        fs::write(&path, r#"{"wake_enabled":false,"settings_revision":7}"#).unwrap();
        let (newer, touched) = load_settings_file(&path);
        assert_eq!((newer.wake_enabled, newer.settings_revision, touched), (false, 7, false));
        // An unmarked file that already had it on: only the mark is added.
        fs::write(&path, r#"{"wake_enabled":true}"#).unwrap();
        assert_eq!(load_settings_file(&path).1, true);
        // A file that cannot be read is not a file to bring up to date.
        fs::write(&path, "not json").unwrap();
        let (broken, touched) = load_settings_file(&path);
        let _ = fs::remove_file(path);
        assert!(broken.wake_enabled && !touched);
    }
    #[test]
    fn the_floating_bar_is_on_until_the_person_switches_it_off() {
        // A new installation (no settings file), and a file from before the switch was written out: on.
        assert!(Settings::default().island_enabled);
        let path = std::env::temp_dir().join(format!("dazi-shell-island-default-{}.json", std::process::id()));
        let _ = fs::remove_file(&path);
        assert!(read_settings_file(&path).island_enabled);
        fs::write(&path, r#"{"theme":"dark","version":"0.4.0"}"#).unwrap();
        assert!(read_settings_file(&path).island_enabled);
        // It has been on by default in every version, so "off" in a file is always the person's own choice: it is
        // kept whichever revision wrote the file, and bringing an old file up to date does not touch it.
        for file in [r#"{"island_enabled":false}"#, r#"{"island_enabled":false,"wake_enabled":false,"version":"0.4.0"}"#, r#"{"island_enabled":false,"settings_revision":1}"#, r#"{"island_enabled":false,"settings_revision":7}"#] {
            fs::write(&path, file).unwrap();
            assert!(!read_settings_file(&path).island_enabled, "{file}");
        }
        // Switched off and written back, it is still off the next time.
        write_settings_file(&path, &Settings { island_enabled: false, ..Settings::default() }).unwrap();
        let (again, migrated) = load_settings_file(&path);
        let _ = fs::remove_file(path);
        assert!(!again.island_enabled && !migrated);
    }
    #[test]
    fn handoff_agent_defaults_to_claude_and_survives_a_round_trip() {
        assert_eq!(Settings::default().handoff_agent, "claude");
        let path = std::env::temp_dir().join(format!("dazi-shell-handoff-{}.json", std::process::id()));
        fs::write(&path, r#"{"theme":"dark"}"#).unwrap();
        assert_eq!(read_settings_file(&path).handoff_agent, "claude");
        write_settings_file(&path, &Settings { handoff_agent: "codex".into(), ..Settings::default() }).unwrap();
        let decoded = read_settings_file(&path);
        let _ = fs::remove_file(path);
        assert_eq!(decoded.handoff_agent, "codex");
    }
    #[test]
    fn reminder_levels_and_bar_state_default_and_keep_a_saved_choice() {
        let fresh = Settings::default();
        assert_eq!((fresh.notify_confirm.as_str(), fresh.notify_personal.as_str(), fresh.notify_other.as_str()), ("strong", "normal", "silent"));
        assert!(fresh.island_at.is_none() && fresh.dnd_until == 0 && fresh.notify_sound);
        let path = std::env::temp_dir().join(format!("dazi-shell-notify-{}.json", std::process::id()));
        write_settings_file(&path, &Settings { notify_other: "strong".into(), island_at: Some((-1200, 40)), dnd_until: 99, notify_sound: false, ..Settings::default() }).unwrap();
        let decoded = read_settings_file(&path);
        let _ = fs::remove_file(path);
        assert_eq!((decoded.notify_confirm.as_str(), decoded.notify_other.as_str(), decoded.island_at, decoded.dnd_until, decoded.notify_sound), ("strong", "strong", Some((-1200, 40)), 99, false));
    }
    #[test]
    fn the_mac_launch_agent_names_the_program_and_runs_at_login() {
        let plist = launch_agent_plist("org.example.desktop", "/Applications/搭子.app/Contents/MacOS/dazi-desktop");
        assert!(plist.starts_with("<?xml version=\"1.0\""));
        assert!(plist.contains("<key>Label</key><string>org.example.desktop</string>"));
        assert!(plist.contains("<array><string>/Applications/搭子.app/Contents/MacOS/dazi-desktop</string></array>"));
        assert!(plist.contains("<key>RunAtLoad</key><true/>"));
        // A path with characters that mean something in XML stays one string.
        let odd = launch_agent_plist("org.example.desktop", "/Users/a&b/<x>/搭子");
        assert!(odd.contains("<string>/Users/a&amp;b/&lt;x&gt;/搭子</string>") && !odd.contains("<x>"));
    }
    #[test]
    fn effective_top_pinned_migrates_legacy_unlock_without_overriding_new_setting() {
        let mut s = Settings::default();
        assert_eq!(effective_top_pinned(&s), None);
        s.island_notch_docked = Some(false);
        assert_eq!(effective_top_pinned(&s), Some(false));
        s.island_top_pinned = Some(true);
        assert_eq!(effective_top_pinned(&s), Some(true));
        s.island_top_pinned = Some(false);
        s.island_notch_docked = Some(true);
        assert_eq!(effective_top_pinned(&s), Some(false));
    }

    #[test]
    fn asking_for_the_system_theme_starts_no_program() {
        // It is asked on the main thread, before the main window is made and whenever the page reports its theme.
        let started = Instant::now();
        for _ in 0..20 { let _ = system_is_dark(); }
        assert!(started.elapsed().as_millis() < 1000, "twenty looks took {:?}", started.elapsed());
        // On Windows nothing in the shell starts a program without saying that it needs no console window.
        let shell = include_str!("lib.rs");
        let windows_part = shell.split("#[cfg(target_os = \"macos\")]").next().unwrap();
        assert!(!windows_part.contains(concat!("Command::new(\"reg", "\")")));
        for line in shell.lines().filter(|line| line.contains(concat!("Command::new(\"reg", ".exe\")"))) {
            assert!(line.contains("creation_flags(NO_WINDOW)") || shell.contains("command.creation_flags(NO_WINDOW);"), "{line}");
        }
    }
    #[test]
    fn supported_protocols_are_allowlisted() {
        assert!(is_supported_agent_scheme("claude"));
        assert!(is_supported_agent_scheme("codex"));
        assert!(is_supported_agent_scheme("antigravity"));
        assert!(!is_supported_agent_scheme("foo"));
    }
    #[test]
    fn shortcut_is_parseable() { let shortcut: Shortcut = "Alt+Shift+KeyZ".parse().unwrap(); assert_eq!(shortcut.to_string(), "shift+alt+KeyZ"); }
    // Whoever sets it (the top bar or the panel), the window's shortcut holds Ctrl, Alt or Win/⌘: a key alone, or
    // with Shift alone, would be taken from every other program.
    #[test]
    fn a_shortcut_set_holds_ctrl_alt_or_win() {
        for ok in ["Alt+Shift+KeyZ", "Ctrl+KeyA", "Super+KeyZ", "Ctrl+Shift+Space"] { assert!(settable_shortcut(ok).is_ok(), "{ok}"); }
        for refused in ["KeyA", "F9", "Space", "Shift+KeyA", "Shift+F9"] {
            assert_eq!(settable_shortcut(refused).unwrap_err(), "快捷键要带 Ctrl、Alt 或 Win/⌘ 中的一个", "{refused}");
        }
        assert!(settable_shortcut("Ctrl+NotAKey").unwrap_err().starts_with("快捷键格式无效"));
    }
    // Nor the key that opens 设置 (Ctrl+, / ⌘,, Shift or not): the system would take it before the window does. With
    // Alt it is not that key (AltGr arrives as Ctrl+Alt), so it may be set.
    #[test]
    fn a_shortcut_set_is_not_the_settings_key() {
        for refused in ["Ctrl+Comma", "Super+Comma", "Ctrl+Shift+Comma"] {
            let shortcut: Shortcut = refused.parse().unwrap();
            assert_eq!(shortcut.key, Code::Comma, "{refused}");
            assert_eq!(settable_shortcut(refused).unwrap_err(), "这个组合是打开设置用的，换一个", "{refused}");
        }
        for ok in ["Ctrl+Alt+Comma", "Alt+Comma", "Alt+Shift+KeyZ", "Ctrl+KeyA"] { assert!(settable_shortcut(ok).is_ok(), "{ok}"); }
    }

    #[test]
    fn selftest_download_actions_validate_before_simulating() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        assert_eq!(show_download(&dir.join("missing-download.pdf"), true, true), Err("文件已经不在原来的位置了".into()));
        assert_eq!(show_download(&dir.join("missing-download.pdf"), false, true), Err("文件已经不在原来的位置了".into()));
        assert!(show_download(&dir.join("../README.md"), true, true).is_ok());
        let blocked = dir.join("Cargo.toml");
        assert!(show_download(&blocked, false, true).is_ok());
        assert_eq!(show_download(&blocked, true, true), Err("这类文件不直接打开，已在文件夹中显示".into()));
    }

    #[test]
    fn write_settings_file_atomically_overwrites_without_leaving_temp_files() {
        let dir = std::env::temp_dir().join(format!("dazi-settings-atomic-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let path = dir.join("settings.json");
        let mut first = Settings::default();
        first.island_at = Some((100, 200));
        write_settings_file(&path, &first).unwrap();
        let mut second = Settings::default();
        second.island_at = Some((300, 400));
        second.island_monitor = Some("DELL".into());
        write_settings_file(&path, &second).unwrap();
        let loaded = read_settings_file(&path);
        assert_eq!(loaded.island_at, Some((300, 400)));
        assert_eq!(loaded.island_monitor.as_deref(), Some("DELL"));
        let names: Vec<String> = fs::read_dir(&dir).unwrap()
            .filter_map(|e| e.ok().and_then(|e| e.file_name().into_string().ok()))
            .collect();
        assert_eq!(names, vec!["settings.json".to_string()]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pick_monitor_index_distinguishes_overlapping_mixed_dpi_monitors_by_name() {
        let monitors = vec![
            (Some("Built-in"), island::Rect { x: 0, y: 0, w: 3024, h: 1752 }),
            (Some("DELL"), island::Rect { x: 1512, y: 0, w: 1920, h: 1080 }),
        ];
        // 混合缩放下 (2300, 300) 同时落入两屏物理工作区，记住显示器名称时必须选中外屏而非先枚举的内屏。
        assert_eq!(pick_monitor_index(&monitors, (2300, 300), Some("DELL")), Some(1));
        assert_eq!(pick_monitor_index(&monitors, (2300, 300), Some("Built-in")), Some(0));
        // 兼容旧配置（无显示器名称）时回退按坐标包含匹配。
        assert_eq!(pick_monitor_index(&monitors, (2300, 300), None), Some(0));
        assert_eq!(pick_monitor_index(&monitors, (3200, 300), None), Some(1));
    }

    #[test]
    fn pick_monitor_index_tracks_display_id_across_monitor_swap() {
        // 两台同型号屏左右互换：原来在右侧 (1920, 0) 的 display:200 现在被换到左侧 (0, 0)，
        // 旧全局坐标 (2300, 300) 落入 display:100，但唯一标识 display:200 必须仍命中索引 0（原物理屏）。
        let swapped = vec![
            (Some("display:200"), island::Rect { x: 0, y: 0, w: 1920, h: 1080 }),
            (Some("display:100"), island::Rect { x: 1920, y: 0, w: 1920, h: 1080 }),
        ];
        assert_eq!(pick_monitor_index(&swapped, (2300, 300), Some("display:200")), Some(0));
        assert_eq!(pick_monitor_index(&swapped, (2300, 300), Some("display:100")), Some(1));
    }
}

#[cfg(test)]
mod panel_zoom_tests {
    use super::*;

    #[test]
    fn bounds_and_rollback() {
        let state = Mutex::new(Settings::default());
        assert_eq!(normalize_panel_zoom(146), 150);
        assert_eq!(next_panel_zoom(150, "in"), Ok(150));
        assert_eq!(next_panel_zoom(80, "out"), Ok(80));
        assert_eq!(next_panel_zoom(120, "reset"), Ok(100));
        assert!(store_panel_zoom(&state, false, |_| Ok(120), |_| Ok(())).is_err());
        assert_eq!(state.lock().unwrap().panel_zoom, 100);
        assert_eq!(store_panel_zoom(&state, true, |_| Ok(120), |_| Ok(())), Ok(120));
        assert!(store_panel_zoom(&state, true, |_| Ok(90), |_| Err("write".into())).is_err());
        assert_eq!(state.lock().unwrap().panel_zoom, 120);
        let old: Settings = serde_json::from_str(r#"{"panel_zoom":"bad","autostart":true}"#).unwrap();
        assert_eq!(old.panel_zoom, 100);
        assert!(old.autostart);
    }
}
