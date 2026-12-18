//! What the shell allows the remote panel page: which address it is loaded from, where the main view may navigate,
//! and (further down) the few fields the page may hand to the shell. Everything here is a pure function with tests.
use serde::{Deserialize, Serialize};
use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use url::Url;

/// Only an origin is persisted. A pasted panel path is discarded.
pub fn server_origin(input: &str) -> Result<Url, &'static str> {
    let u = Url::parse(input.trim()).map_err(|_| crate::i18n::t("server.invalidUrl"))?;
    let host = u.host_str().ok_or(crate::i18n::t("server.missingHost"))?;
    if !u.username().is_empty() || u.password().is_some() || u.query().is_some() || u.fragment().is_some() {
        return Err(crate::i18n::t("server.urlParts"))
    }
    // Do not feed URLPattern syntax or Tauri's local asset origin to the runtime ACL.
    if !host.bytes().all(|c| c.is_ascii_alphanumeric() || b".-:[]".contains(&c))
        || host.trim_end_matches('.').ends_with(".localhost") {
        return Err(crate::i18n::t("server.invalidHost"))
    }
    if u.scheme() != "https" && !(u.scheme() == "http" && matches!(host, "localhost" | "127.0.0.1")) {
        return Err(crate::i18n::t("server.insecure"))
    }
    Ok(Url::parse(&u.origin().ascii_serialization()).expect("HTTP origin"))
}

pub fn same_server(server: &Url, url: &Url) -> bool {
    matches!(server.scheme(), "https" | "http") && server.origin() == url.origin()
        && url.username().is_empty() && url.password().is_none()
}

pub fn panel_command_allowed(server: &Url, label: &str, url: &Url) -> bool {
    let path = url.path().trim_end_matches('/');
    label == "panel" && same_server(server, url) && !path.ends_with("/auth/login") && !path.starts_with("/api/auth/")
}

pub(crate) fn plain_https(url: &Url) -> bool {
    url.scheme() == "https" && url.port().is_none() && url.username().is_empty() && url.password().is_none()
}

/// The main view is on its way to a page behind the sign-in: the configured origin, and not the welcome page,
/// the home page or the sign-in address, which are where a person signs in from. A sign-in window still open
/// then has nothing left to do (the page that opened it is gone) and is closed.
pub fn past_sign_in(server: &Url, url: &Url) -> bool {
    let path = url.path().trim_end_matches('/');
    same_server(server, url) && !(path.is_empty() || path == "/client" || path.ends_with("/auth/login"))
}

/// The page the person's own browser is sent to, to confirm that the client may sign in: on the configured origin, the home page or the sign-in address, carrying one confirmation code (`ABCD-2345`) and nothing else.
/// Anything else is refused, so the command that opens it cannot be used to open other addresses.
pub fn is_sign_in_confirm_url(server: &Url, url: &Url) -> bool {
    let code = |s: &str| { let b = s.as_bytes(); b.len() == 9 && b[4] == b'-' && b.iter().enumerate().all(|(i, c)| i == 4 || c.is_ascii_uppercase() || c.is_ascii_digit()) };
    let mut query = url.query_pairs();
    same_server(server, url)
        && url.username().is_empty() && url.password().is_none() && url.fragment().is_none()
        && (url.path() == "/" || url.path().ends_with("/auth/login"))
        && matches!((query.next(), query.next()), (Some((k, v)), None) if k == "code" && code(&v))
}

/// The sign-in page the person's own browser is sent to: on the configured origin, the sign-in address, with
/// nothing added to it yet (the client adds the port it listens on and its secret itself).
pub fn is_sign_in_page_url(server: &Url, url: &Url) -> bool {
    same_server(server, url)
        && url.username().is_empty() && url.password().is_none() && url.fragment().is_none() && url.query().is_none()
        && (url.path() == "/" || url.path().ends_with("/auth/login"))
}
/// What the browser comes back with: `/zhiyuan-login?code=…&state=…` on the client's own port. The code, if the
/// secret is the one this client made up for this sign-in and the code looks like one; nothing otherwise.
pub fn sign_in_callback_code(target: &str, state: &str) -> Option<String> {
    let url = Url::parse(&format!("http://127.0.0.1{target}")).ok()?;
    if url.path() != "/zhiyuan-login" { return None }
    let (mut code, mut said) = (None, None);
    for (k, v) in url.query_pairs() {
        match k.as_ref() { "code" => code = Some(v.into_owned()), "state" => said = Some(v.into_owned()), _ => {} }
    }
    let code = code.filter(|c| (16..=256).contains(&c.len()) && c.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))?;
    // Compared whole, without stopping at the first difference.
    let said = said?;
    (said.len() == state.len() && said.bytes().zip(state.bytes()).fold(0u8, |d, (a, b)| d | (a ^ b)) == 0).then_some(code)
}

/// The label of a sign-in window (`signin-<n>`), and no other window's.
pub fn is_sign_in_label(label: &str) -> bool {
    label.strip_prefix("signin-").is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// Whether the main view is on the one blank page used while local sign-in data is being wiped.
pub fn is_blank(url: &Url) -> bool {
    url.as_str() == "about:blank"
}

/// An address the client hands to the system: a web page, or one of the three agents' own links. Parsed and written
/// out again, so what is handed over is one well-formed address and nothing else.
pub fn external_url(text: &str) -> Option<Url> {
    let url = Url::parse(text).ok()?;
    match url.scheme() {
        "http" | "https" => url.host_str().is_some().then_some(url),
        "claude" | "codex" | "antigravity" => Some(url),
        "dsh" if url.as_str() == "dsh://open" => Some(url),
        "workbuddy" if url.host_str() == Some("task") && url.username().is_empty() && url.password().is_none() && url.port().is_none() && url.path().is_empty() && url.fragment().is_none() => {
            let pairs: Vec<_> = url.query_pairs().collect();
            let start = pairs.iter().filter(|(k, v)| k == "action" && v == "start").count();
            let prompt = pairs.iter().filter(|(k, _)| k == "prompt").count();
            (pairs.len() == 2 && start == 1 && prompt == 1).then_some(url)
        }
        _ => None,
    }
}

/// How Windows is asked to open an address: the address is one argument to a fixed program, with no shell between.
pub fn windows_open_command(url: &str) -> (&'static str, [String; 2]) {
    ("rundll32.exe", ["url.dll,FileProtocolHandler".to_owned(), url.to_owned()])
}

pub fn can_open_download(path: &Path) -> bool {
    // A colon in the name is a stream of another file on Windows (a.exe:b.txt): never opened.
    if path.file_name().is_none_or(|name| name.to_string_lossy().contains(':')) { return false }
    let Some(ext) = path.extension().and_then(|ext| ext.to_str()) else { return false };
    matches!(ext.to_ascii_lowercase().as_str(),
        "txt" | "md" | "csv" | "json" | "log" | "pdf" | "png" | "jpg" | "jpeg" | "gif" |
        "webp" | "svg" | "bmp" | "mp4" | "mov" | "webm" | "mp3" | "m4a" | "wav" |
        "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "zip")
}

#[derive(Default)]
pub struct Downloads(VecDeque<(String, PathBuf)>);

impl Downloads {
    pub fn record(&mut self, id: &str, path: PathBuf) {
        if self.0.len() == 50 { self.0.pop_front(); }
        self.0.push_back((id.to_owned(), path));
    }

    pub fn clear(&mut self) { self.0.clear(); }

    pub fn path(&self, id: &str) -> Result<&Path, &'static str> {
        self.0.iter().find(|(key, _)| key == id).map(|(_, path)| path.as_path())
            .ok_or(crate::i18n::t("download.missing"))
    }
}

pub fn downloaded_script(id: &str, name: &str, ok: bool, can_open: bool) -> String {
    let literal = serde_json::json!({ "id": id, "name": name, "ok": ok, "canOpen": can_open })
        .to_string().replace('<', "\\u003c").replace('\u{2028}', "\\u2028").replace('\u{2029}', "\\u2029");
    format!("window.__zhiyuanShell&&window.__zhiyuanShell.downloaded&&window.__zhiyuanShell.downloaded({literal})")
}

/// 跟踪系统休眠态，区分真实亮屏唤醒与 macOS 睡眠期暗唤醒（DarkWake）：
/// - 仅熄屏不睡眠时保持清醒态，不影响正常挂机值守；
/// - 进入系统睡眠后标记休眠态，暗唤醒（主屏仍睡着）期间维持休眠态不恢复轮询；
/// - 收到亮屏唤醒或非暗唤醒的系统唤醒后才恢复。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct SystemPowerGuard {
    sleeping: bool,
}

impl SystemPowerGuard {
    #[cfg(test)]
    pub fn is_sleeping(&self) -> bool {
        self.sleeping
    }

    pub fn on_will_sleep(&mut self) -> Option<(bool, &'static str)> {
        if self.sleeping {
            return None;
        }
        self.sleeping = true;
        Some((true, "sleep"))
    }

    pub fn on_did_wake(&mut self, display_asleep: bool) -> Option<(bool, &'static str)> {
        if !self.sleeping || display_asleep {
            return None;
        }
        self.sleeping = false;
        Some((false, "wake"))
    }

    pub fn on_screens_did_wake(&mut self) -> Option<(bool, &'static str)> {
        if !self.sleeping {
            return None;
        }
        self.sleeping = false;
        Some((false, "screen-wake"))
    }
}

pub fn system_power_script(sleeping: bool, reason: &str) -> String {
    let literal = serde_json::json!({ "sleeping": sleeping, "reason": reason })
        .to_string().replace('<', "\\u003c").replace('\u{2028}', "\\u2028").replace('\u{2029}', "\\u2029");
    format!("window.dispatchEvent(new CustomEvent('zhiyuan-system-power',{{detail:{literal}}}))")
}

/// The address as shown in settings: without the fragment, where a one-time ticket would be.
pub fn shown(url: &Url) -> String {
    let mut url = url.clone();
    url.set_fragment(None);
    url.into()
}

// ---- One theme for the page, the shell's frame and the floating bar ----

/// What the shell's theme setting becomes when the page says which theme it shows. The page reports only `light`
/// or `dark` (anything else is refused). An explicit `auto` mode restores 跟随系统 even if the WebView still shows
/// a pinned theme. Without it, a report of what the shell shows already changes nothing, as with older pages.
pub fn theme_after_report(current: &str, reported: &str, system_dark: bool, mode: Option<&str>) -> Result<Option<&'static str>, &'static str> {
    let reported = match reported {
        "light" => "light",
        "dark" => "dark",
        _ => return Err(crate::i18n::t("theme.invalidMode")),
    };
    // The page's stored mode is the person's choice: it wins over a report that only says what is shown. An explicit
    // light or dark is taken over even when it looks the same as the system (a late `auto` report may have moved
    // the setting to 跟随系统 in between).
    match mode {
        Some("auto") => return Ok(matches!(current, "light" | "dark").then_some("system")),
        Some("light") => return Ok((current != "light").then_some("light")),
        Some("dark") => return Ok((current != "dark").then_some("dark")),
        _ => {}
    }
    let shown = match current {
        "light" => "light",
        "dark" => "dark",
        _ if system_dark => "dark",
        _ => "light",
    };
    Ok((shown != reported).then_some(reported))
}

/// The page's own word for the shell's setting: its stored mode is `auto` where the shell says `system`.
pub fn page_theme_mode(setting: &str) -> &'static str {
    match setting {
        "light" => "light",
        "dark" => "dark",
        _ => "auto",
    }
}

// ---- What the panel page may tell the shell about unread messages ----

pub const MAX_ITEMS: usize = 50;
pub const MAX_ID_CHARS: usize = 80;
pub const MAX_NAME_CHARS: usize = 40;
pub const MAX_PREVIEW_CHARS: usize = 40;
pub const MAX_COUNT: u32 = 9999;
/// At most this many system notifications for one report; the rest only count on the floating bar.
pub const MAX_TOASTS: usize = 3;

/// Where an unread entry comes from, as far as the page can tell: a message between two people, a group that names
/// this person or has handed them something, or a group with other new messages. A word the shell does not know
/// counts as unknown, which is treated like the last.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Direct,
    Mention,
    Group,
    #[serde(other)]
    Unknown,
}

/// One unread message as the page sends it. Nothing else is accepted: an unknown field refuses the whole report.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RawInboxItem {
    pub id: String,
    pub from: String,
    pub preview: String,
    pub confirm: bool,
    pub kind: Kind,
    /// When it was sent (milliseconds since 1970), for the time shown on the floating bar; 0 when unknown.
    #[serde(default)]
    pub at: u64,
    /// 常驻（口径第 32 条）: a group that names this person, has handed them something or waits for their decision,
    /// while they are not on duty there and not looking at that group. The bar then stays open until it is dealt
    /// with, at a normal level too, instead of peeking for a few seconds. Absent counts as no.
    #[serde(default)]
    pub hold: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct InboxItem {
    pub id: String,
    pub from: String,
    pub preview: String,
    pub confirm: bool,
    pub kind: Kind,
    pub at: u64,
    pub hold: bool,
}

/// A message number, or the page's key for a group: letters, digits and `-_.:` only, so it is safe to log and to
/// hand back to the page.
pub fn is_item_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= MAX_ID_CHARS && id.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.:".contains(&c))
}

/// One line of display text: control characters and line breaks become spaces, runs of spaces collapse.
fn one_line(text: &str) -> String {
    text.split(|c: char| c.is_control() || c.is_whitespace()).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ")
}

/// Checks a report from the page. Too many items, a malformed number, or a name or preview over its limit refuses
/// the whole report: the page's own script already cuts them to size, so anything longer did not come from it.
pub fn sanitize_inbox(count: u32, items: Vec<RawInboxItem>) -> Result<(u32, Vec<InboxItem>), String> {
    if items.len() > MAX_ITEMS {
        return Err(crate::i18n::t("inbox.limit").into());
    }
    let mut seen = HashSet::new();
    let mut clean = Vec::with_capacity(items.len());
    for item in items {
        if !is_item_id(&item.id) {
            return Err(crate::i18n::t("message.invalidId").into());
        }
        if item.from.chars().count() > MAX_NAME_CHARS {
            return Err(crate::i18n::t("inbox.senderLength").into());
        }
        if item.preview.chars().count() > MAX_PREVIEW_CHARS {
            return Err(crate::i18n::t("inbox.previewLength").into());
        }
        if !seen.insert(item.id.clone()) {
            continue;
        }
        let from = one_line(&item.from);
        clean.push(InboxItem {
            id: item.id,
            from: if from.is_empty() { crate::i18n::t("message.colleague").into() } else { from },
            preview: one_line(&item.preview),
            confirm: item.confirm,
            kind: item.kind,
            at: item.at,
            hold: item.hold,
        });
    }
    Ok((count.min(MAX_COUNT).max(clean.len() as u32), clean))
}

/// Which unread messages have already been announced, in memory only. The first report after the client starts is
/// the baseline: what was unread then is never announced.
#[derive(Default)]
pub struct Inbox {
    seen: HashSet<String>,
    baselined: bool,
}
impl Inbox {
    /// Takes in a report and returns the messages not seen before, in the order given. A message is returned once;
    /// one that is no longer unread is forgotten, so the memory stays as small as the unread list.
    pub fn take(&mut self, items: &[InboxItem]) -> Vec<InboxItem> {
        let fresh = if self.baselined {
            items.iter().filter(|i| !self.seen.contains(&i.id)).cloned().collect()
        } else {
            Vec::new()
        };
        self.baselined = true;
        self.seen = items.iter().map(|i| i.id.clone()).collect();
        fresh
    }
}

/// Title and body of the system notification for one message.
pub fn notification_text(item: &InboxItem) -> (String, String) {
    let title = crate::i18n::t(if item.confirm { "message.confirm" } else { "message.new" }).replace("{sender}", &item.from);
    let body = if item.preview.is_empty() { crate::i18n::t("preview.empty").to_owned() } else { item.preview.clone() };
    (title, body)
}

// ---- 消息分级提醒: which of three kinds a message is, and what each level does ----

/// The three kinds of message a person sets a level for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Category {
    /// 要我确认的: needs the person's own decision.
    Confirm,
    /// 私聊我或点名我的: sent to this person alone, or a group that names them or handed them something.
    Personal,
    /// 群里的其他消息, and whatever cannot be told apart.
    Other,
}
pub fn categorize(item: &InboxItem) -> Category {
    match (item.confirm, item.kind) {
        (true, _) => Category::Confirm,
        (false, Kind::Direct | Kind::Mention) => Category::Personal,
        (false, Kind::Group | Kind::Unknown) => Category::Other,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    Strong,
    Normal,
    Silent,
}
/// The level of that exact name, as stored in settings.
pub fn level(name: &str) -> Option<Level> {
    match name {
        "strong" => Some(Level::Strong),
        "normal" => Some(Level::Normal),
        "silent" => Some(Level::Silent),
        _ => None,
    }
}

/// The person's choice for each kind. The defaults: strong, normal, silent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Levels {
    pub confirm: Level,
    pub personal: Level,
    pub other: Level,
}
impl Default for Levels {
    fn default() -> Self {
        Self { confirm: Level::Strong, personal: Level::Normal, other: Level::Silent }
    }
}
impl Levels {
    /// From the three settings; a value that is not a level falls back to that kind's default.
    pub fn from_settings(confirm: &str, personal: &str, other: &str) -> Self {
        let d = Self::default();
        Self { confirm: level(confirm).unwrap_or(d.confirm), personal: level(personal).unwrap_or(d.personal), other: level(other).unwrap_or(d.other) }
    }
    pub fn of(&self, category: Category) -> Level {
        match category {
            Category::Confirm => self.confirm,
            Category::Personal => self.personal,
            Category::Other => self.other,
        }
    }
}

/// How the floating bar shows a new message.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Show {
    /// Only the number changes (the pill gives a small pulse).
    Quiet,
    /// The pill widens to show who and what for a few seconds, then goes back.
    Peek,
    /// It opens into the card with the row highlighted and a breathing ring, until the person has dealt with it.
    Urgent,
}

/// What is asked of the taskbar button (Windows) or the Dock icon (macOS).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Attention {
    None,
    /// One bounce of the Dock icon.
    Once,
    /// Flashing, or bouncing, until the application is brought to the front.
    UntilActive,
}

/// What one new message sets off.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Actions {
    pub show: Show,
    /// A system notification.
    pub toast: bool,
    pub attention: Attention,
}
/// Silent: the number only. Normal: a peek and a notification; on macOS the Dock icon bounces once, on Windows the
/// taskbar is left alone. Strong: the card opens with the row highlighted, a notification, and the taskbar flashes
/// (the Dock icon bounces) until the application is brought to the front. While the person is looking at the
/// panel there is no notification and nothing flashes or bounces; the bar behaves the same. During do-not-disturb
/// every level is silent. (An item to hold, see `plan_alerts`, opens the card at a normal level as well.)
pub fn actions(level: Level, panel_in_front: bool, mac: bool, dnd: bool) -> Actions {
    let away = !panel_in_front;
    match level {
        _ if dnd => Actions { show: Show::Quiet, toast: false, attention: Attention::None },
        Level::Silent => Actions { show: Show::Quiet, toast: false, attention: Attention::None },
        Level::Normal => Actions { show: Show::Peek, toast: away, attention: if mac && away { Attention::Once } else { Attention::None } },
        Level::Strong => Actions { show: Show::Urgent, toast: away, attention: if away { Attention::UntilActive } else { Attention::None } },
    }
}

/// Everything the new messages of one report set off together.
#[derive(Debug, PartialEq, Eq)]
pub struct Alerts {
    /// Title and body of each system notification, at most `MAX_TOASTS`.
    pub toasts: Vec<(String, String)>,
    /// The message a click on a notification goes to: the first one notified.
    pub notified: Option<String>,
    /// What the floating bar does, and for which message: the most pressing kind among them, the first of that kind.
    pub show: Option<(Show, InboxItem)>,
    /// Every message of this batch that opens the card (strong, or held), in the order they came: the card shows one,
    /// the others wait their turn (口径第 32 条), so none is lost when two arrive between two looks.
    pub held: Vec<String>,
    pub attention: Attention,
}
impl Default for Alerts {
    fn default() -> Self {
        Self { toasts: Vec::new(), notified: None, show: None, held: Vec::new(), attention: Attention::None }
    }
}
/// An item to hold (被 @、派给我、等你定 while the person is not on duty there and not looking at that group) that
/// would only peek opens the card instead and stays until it is dealt with; its notification and the taskbar are
/// those of its level, and silent, or do-not-disturb, stays quiet.
/// In what the bar is asked to show (`Alerts::show`), `hold` says that the card opens only because the item is held,
/// not because of its level: the bar then opens and keeps the card without the strong reminder's chime.
pub fn plan_alerts(fresh: &[InboxItem], levels: &Levels, panel_in_front: bool, mac: bool, dnd: bool) -> Alerts {
    let mut alerts = Alerts::default();
    for item in fresh {
        let mut act = actions(levels.of(categorize(item)), panel_in_front, mac, dnd);
        let promoted = item.hold && act.show == Show::Peek;
        if promoted {
            act.show = Show::Urgent;
        }
        if act.show == Show::Urgent {
            alerts.held.push(item.id.clone());
        }
        if act.toast && alerts.toasts.len() < MAX_TOASTS {
            alerts.toasts.push(notification_text(item));
            alerts.notified.get_or_insert_with(|| item.id.clone());
        }
        if alerts.show.as_ref().is_none_or(|(shown, _)| act.show > *shown) {
            alerts.show = Some((act.show, InboxItem { hold: promoted, ..item.clone() }));
        }
        alerts.attention = alerts.attention.max(act.attention);
    }
    alerts
}

// ---- 勿扰: for an hour, or until 8 tomorrow morning ----

/// Until when (seconds since 1970, UTC) reminders are held back, for the choice made on the floating bar: `hour`,
/// `morning` (8 o'clock tomorrow morning by the person's own clock) or `off`. The page says how many minutes its
/// clock is behind UTC (JavaScript's getTimezoneOffset: -480 in China, -540 in Japan). Anything else is refused.
pub fn dnd_until(choice: &str, now_utc: u64, offset_minutes: i32) -> Result<u64, &'static str> {
    if !(-14 * 60..=14 * 60).contains(&offset_minutes) {
        return Err(crate::i18n::t("dnd.invalidTimezone"));
    }
    match choice {
        "off" => Ok(0),
        "hour" => Ok(now_utc + 3600),
        "morning" => {
            let behind = i64::from(offset_minutes) * 60;
            let local = now_utc as i64 - behind;
            let tomorrow_eight = local - local.rem_euclid(86400) + 86400 + 8 * 3600;
            Ok((tomorrow_eight + behind) as u64)
        }
        _ => Err(crate::i18n::t("dnd.invalidDuration")),
    }
}
pub fn dnd_active(until: u64, now_utc: u64) -> bool {
    now_utc < until
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn downloads_open_only_the_listed_final_extensions() {
        for ext in "txt md csv json log pdf png jpg jpeg gif webp svg bmp mp4 mov webm mp3 m4a wav doc docx xls xlsx ppt pptx zip".split_whitespace() {
            assert!(can_open_download(Path::new(&format!("file.{}", ext.to_ascii_uppercase()))), "{ext}");
        }
        for name in ["README", ".pdf", "file.", "a.pdf.exe", "page.html", "page.HTM", "file.lnk", "a.exe:b.txt", "a.txt:evil.exe"] {
            assert!(!can_open_download(Path::new(name)), "{name}");
        }
    }

    #[test]
    fn only_the_latest_fifty_download_ids_resolve() {
        let mut records = Downloads::default();
        for i in 0..51 { records.record(&i.to_string(), PathBuf::from(format!("file ({i}).md"))); }
        for id in ["0", "unknown", "file (1).md"] {
            assert_eq!(records.path(id), Err("这个文件的下载记录已经不在了，去「下载」文件夹找找"));
        }
        for i in 1..51 {
            assert_eq!(records.path(&i.to_string()).unwrap(), PathBuf::from(format!("file ({i}).md")));
        }
        records.clear();
        assert!(records.path("50").is_err());
    }

    #[test]
    fn downloaded_calls_the_bridge_with_one_json_literal() {
        let name = "\"\\\n</script>);alert(1)//\u{2028}\u{2029}.md";
        let script = downloaded_script("123", name, true, true);
        assert!(!script.contains(['<', '\n', '\u{2028}', '\u{2029}']));
        let literal = script.strip_prefix("window.__zhiyuanShell&&window.__zhiyuanShell.downloaded&&window.__zhiyuanShell.downloaded(")
            .unwrap().strip_suffix(')').unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(literal).unwrap(),
            serde_json::json!({ "id": "123", "name": name, "ok": true, "canOpen": true }));
    }
    fn u(s: &str) -> Url {
        Url::parse(s).unwrap()
    }
    fn raw(id: &str, from: &str, preview: &str, confirm: bool) -> RawInboxItem {
        RawInboxItem { id: id.into(), from: from.into(), preview: preview.into(), confirm, kind: Kind::Direct, at: 1_700_000_000_000, hold: false }
    }
    const ID: &str = "0b9d2c1e-5a4f-4c3b-9e2d-1f0a8b7c6d5e";
    #[test]
    fn a_sign_in_window_left_open_is_closed_once_the_main_view_is_past_signing_in() {
        let panel = "panel.example.org";
        let staging = "other.example.org";
        let login = "login.example.org";
        // Where the welcome page sends the main view after the scan (a panel address with a one-time ticket), and
        // the panel itself.
        for inside in [format!("https://{panel}/app").as_str(), format!("https://{panel}/app/").as_str(), format!("https://{panel}/api/ov-platform/panel?ticket=abc").as_str(), format!("https://{panel}/panel/3#x").as_str(), format!("https://{panel}/client/panel").as_str()] {
            assert!(past_sign_in(&u("https://panel.example.org"), &u(inside)), "{inside}");
        }
        // Pages a person signs in from keep their sign-in window; so does anything that is not Dazi.
        for before in [
            format!("https://{panel}/client").as_str(),
            format!("https://{panel}/client/").as_str(),
            format!("https://{panel}/client?login=1").as_str(),
            format!("https://{panel}/").as_str(),
            format!("https://{panel}").as_str(),
            format!("https://{panel}/api/ov-platform/auth/login?panel=1").as_str(),
            format!("https://{staging}/api/auth/login/").as_str(),
            format!("https://{login}/#/unified-login").as_str(),
            "https://provider.example.org/app",
            format!("http://{panel}/app").as_str(),
            format!("https://{panel}.evil.example/app").as_str(),
            "about:blank",
        ] {
            assert!(!past_sign_in(&u("https://panel.example.org"), &u(before)), "{before}");
        }
        for (label, yes) in [("signin-0", true), ("signin-12", true), ("signin-", false), ("signin-x", false), ("main", false), ("island", false), ("xsignin-1", false)] {
            assert_eq!(is_sign_in_label(label), yes, "{label}");
        }
    }
    #[test]
    fn inbox_report_is_checked_field_by_field() {
        let (count, items) = sanitize_inbox(7, vec![raw(ID, " 张三\n", "第一行\r\n第二行\t\u{7}完", true), raw("group:g-1:3:0:1:0", "", "", false)]).unwrap();
        assert_eq!(count, 7);
        assert_eq!(items[0], InboxItem { hold: false, id: ID.into(), from: "张三".into(), preview: "第一行 第二行 完".into(), confirm: true, kind: Kind::Direct, at: 1_700_000_000_000 });
        assert_eq!(items[1].from, "同事");
        // The count is never below what was listed, nor above the cap; a repeated number is kept once.
        assert_eq!(sanitize_inbox(0, vec![raw(ID, "a", "b", false), raw(ID, "a", "b", false)]).unwrap().0, 1);
        assert_eq!(sanitize_inbox(0, vec![raw(ID, "a", "b", false), raw(ID, "a", "b", false)]).unwrap().1.len(), 1);
        assert_eq!(sanitize_inbox(u32::MAX, vec![]).unwrap().0, MAX_COUNT);
        // Limits: exactly at the limit passes, one over refuses the whole report.
        let name = "名".repeat(MAX_NAME_CHARS);
        let text = "字".repeat(MAX_PREVIEW_CHARS);
        assert!(sanitize_inbox(1, vec![raw(ID, &name, &text, false)]).is_ok());
        assert!(sanitize_inbox(1, vec![raw(ID, &(name.clone() + "名"), &text, false)]).is_err());
        assert!(sanitize_inbox(1, vec![raw(ID, &name, &(text.clone() + "字"), false)]).is_err());
        assert!(sanitize_inbox(1, (0..MAX_ITEMS).map(|i| raw(&format!("m{i}"), "a", "b", false)).collect()).is_ok());
        assert!(sanitize_inbox(1, (0..=MAX_ITEMS).map(|i| raw(&format!("m{i}"), "a", "b", false)).collect()).is_err());
        for bad in ["", "a b", "a'b", "a\"b", "a/b", "a\\b", "a;b", "<x>", "编号", &"a".repeat(MAX_ID_CHARS + 1)] {
            assert!(sanitize_inbox(1, vec![raw(bad, "a", "b", false)]).is_err(), "{bad}");
        }
        assert!(is_item_id(&"a".repeat(MAX_ID_CHARS)));
        // Fields the shell did not ask for refuse the report before it reaches the command.
        assert_eq!(serde_json::from_str::<RawInboxItem>(r#"{"id":"a","from":"b","preview":"c","confirm":false,"kind":"mention"}"#).unwrap().kind, Kind::Mention);
        assert!(serde_json::from_str::<RawInboxItem>(r#"{"id":"a","from":"b","preview":"c","confirm":false,"kind":"direct","body":"全文"}"#).is_err());
        assert!(serde_json::from_str::<RawInboxItem>(r#"{"id":"a","from":"b","preview":"c","kind":"direct"}"#).is_err());
        assert!(serde_json::from_str::<RawInboxItem>(r#"{"id":"a","from":"b","preview":"c","confirm":false}"#).is_err());
        // The time is optional (0 when the page does not say).
        assert_eq!(serde_json::from_str::<RawInboxItem>(r#"{"id":"a","from":"b","preview":"c","confirm":false,"kind":"direct","at":1700000000000}"#).unwrap().at, 1_700_000_000_000);
        assert_eq!(serde_json::from_str::<RawInboxItem>(r#"{"id":"a","from":"b","preview":"c","confirm":false,"kind":"direct"}"#).unwrap().at, 0);
        assert!(serde_json::from_str::<RawInboxItem>(r#"{"id":"a","from":"b","preview":"c","confirm":false,"kind":"direct","at":-5}"#).is_err());
        // A kind the shell has not heard of is taken in as unknown, not refused.
        assert_eq!(serde_json::from_str::<RawInboxItem>(r#"{"id":"a","from":"b","preview":"c","confirm":false,"kind":"broadcast"}"#).unwrap().kind, Kind::Unknown);
    }
    #[test]
    fn a_message_is_announced_once_and_never_from_the_baseline() {
        let item = |id: &str| InboxItem { id: id.into(), from: "张三".into(), preview: "在吗".into(), confirm: false, kind: Kind::Direct, at: 0, hold: false };
        let mut inbox = Inbox::default();
        // What was unread when the client started is the baseline.
        assert!(inbox.take(&[item("a"), item("b")]).is_empty());
        assert!(inbox.take(&[item("a"), item("b")]).is_empty());
        assert_eq!(inbox.take(&[item("c"), item("a"), item("b")]), [item("c")]);
        assert!(inbox.take(&[item("c"), item("a"), item("b")]).is_empty());
        // Read in the meantime: gone from the list, nothing to say; two new ones come in the order given.
        assert!(inbox.take(&[item("a")]).is_empty());
        assert_eq!(inbox.take(&[item("e"), item("d"), item("a")]), [item("e"), item("d")]);
        assert!(inbox.take(&[]).is_empty());
        // An empty first report is a baseline too: the next message is new.
        let mut empty = Inbox::default();
        assert!(empty.take(&[]).is_empty());
        assert_eq!(empty.take(&[item("a")]), [item("a")]);
    }
    #[test]
    fn notification_wording_and_when_it_is_shown() {
        let mut item = InboxItem { hold: false, id: ID.into(), from: "张三".into(), preview: "周报发我一下".into(), confirm: false, kind: Kind::Direct, at: 0 };
        assert_eq!(notification_text(&item), ("新消息 · 张三".to_owned(), "周报发我一下".to_owned()));
        item.confirm = true;
        assert_eq!(notification_text(&item).0, "要你确认 · 新消息 · 张三");
        item.preview.clear();
        assert_eq!(notification_text(&item).1, "（没有文字）");
        // Normal level, away from the panel: one notification each, up to the cap; none while looking at the panel.
        let all_normal = Levels { confirm: Level::Normal, personal: Level::Normal, other: Level::Normal };
        let many = vec![item.clone(); MAX_TOASTS + 2];
        assert!(plan_alerts(&many, &all_normal, true, false, false).toasts.is_empty());
        assert_eq!(plan_alerts(&many, &all_normal, false, false, false).toasts.len(), MAX_TOASTS);
        assert_eq!(plan_alerts(&many[..1], &all_normal, false, false, false).toasts, [notification_text(&item)]);
        assert_eq!(plan_alerts(&[], &all_normal, false, false, false), Alerts::default());
    }
    fn of(id: &str, confirm: bool, kind: Kind) -> InboxItem {
        InboxItem { id: id.into(), from: "张三".into(), preview: "在吗".into(), confirm, kind, at: 0, hold: false }
    }
    fn held(id: &str, confirm: bool, kind: Kind) -> InboxItem {
        InboxItem { hold: true, ..of(id, confirm, kind) }
    }
    #[test]
    fn a_held_reminder_stays_open_at_a_normal_level_and_keeps_silent_and_do_not_disturb_quiet() {
        let d = Levels::default();
        for front in [true, false] {
            // 被 @ 或派给我（个人类，默认普通档）：常驻展开，不再只露几秒；通知和任务栏照普通档。
            let at = [held("m", false, Kind::Mention)];
            let a = plan_alerts(&at, &d, front, false, false);
            assert_eq!(a.show, Some((Show::Urgent, at[0].clone())), "front {front}");
            assert_eq!(a.toasts.len(), usize::from(!front));
            assert_eq!(plan_alerts(&at, &d, front, true, false).attention, if front { Attention::None } else { Attention::Once });
            // 不常驻的同一条：照旧只露几秒。
            assert_eq!(plan_alerts(&[of("m", false, Kind::Mention)], &d, front, false, false).show, Some((Show::Peek, of("m", false, Kind::Mention))));
            // 等你定选成普通档的人：也常驻。
            let call = [held("c", true, Kind::Group)];
            let normal_confirm = Levels { confirm: Level::Normal, ..d };
            assert_eq!(plan_alerts(&call, &normal_confirm, front, false, false).show, Some((Show::Urgent, call[0].clone())));
            // 选了静音的照旧不弹；勿扰时段照旧不弹。
            let silent = Levels { personal: Level::Silent, ..d };
            let quiet = InboxItem { hold: false, ..at[0].clone() };
            assert_eq!(plan_alerts(&at, &silent, front, false, false), Alerts { show: Some((Show::Quiet, quiet.clone())), ..Alerts::default() });
            assert_eq!(plan_alerts(&at, &d, front, false, true), Alerts { show: Some((Show::Quiet, quiet)), ..Alerts::default() });
            // 等你定默认是强提醒档：本来就展开，不是因为常驻，照旧响强提醒的铃。
            assert_eq!(plan_alerts(&call, &d, front, false, false).show, Some((Show::Urgent, InboxItem { hold: false, ..call[0].clone() })));
        }
        // 一份上报里有一条常驻的：悬浮条展开到它，哪怕排在后面。
        let mixed = [of("d", false, Kind::Direct), held("m", false, Kind::Mention)];
        assert_eq!(plan_alerts(&mixed, &d, true, false, false).show, Some((Show::Urgent, mixed[1].clone())));
    }
    #[test]
    fn the_page_may_say_hold_and_an_older_page_that_does_not_counts_as_no() {
        let with: RawInboxItem = serde_json::from_str(r#"{"id":"group:g:r:m7","from":"项目群","preview":"小明：终稿已分好","confirm":false,"kind":"mention","at":1,"hold":true}"#).unwrap();
        let without: RawInboxItem = serde_json::from_str(r#"{"id":"group:g:r:m7","from":"项目群","preview":"小明：终稿已分好","confirm":false,"kind":"mention"}"#).unwrap();
        let (_, clean) = sanitize_inbox(2, vec![with, without]).unwrap();
        assert_eq!(clean.len(), 1, "the same number twice is one entry");
        assert!(clean[0].hold);
        let (_, clean) = sanitize_inbox(1, vec![serde_json::from_str(r#"{"id":"a","from":"b","preview":"c","confirm":false,"kind":"mention"}"#).unwrap()]).unwrap();
        assert!(!clean[0].hold);
    }
    #[test]
    fn messages_fall_into_three_kinds() {
        use Category::*;
        // Needing the person's own decision comes first, wherever it is from.
        for kind in [Kind::Direct, Kind::Mention, Kind::Group, Kind::Unknown] {
            assert_eq!(categorize(&of("a", true, kind)), Confirm, "{kind:?}");
        }
        assert_eq!(categorize(&of("a", false, Kind::Direct)), Personal);
        assert_eq!(categorize(&of("a", false, Kind::Mention)), Personal);
        assert_eq!(categorize(&of("a", false, Kind::Group)), Other);
        // What cannot be told apart counts as the rest of the group messages.
        assert_eq!(categorize(&of("a", false, Kind::Unknown)), Other);
    }
    #[test]
    fn levels_default_and_what_each_one_does() {
        let d = Levels::default();
        assert_eq!((d.confirm, d.personal, d.other), (Level::Strong, Level::Normal, Level::Silent));
        assert_eq!((d.of(Category::Confirm), d.of(Category::Personal), d.of(Category::Other)), (Level::Strong, Level::Normal, Level::Silent));
        assert_eq!((level("strong"), level("normal"), level("silent")), (Some(Level::Strong), Some(Level::Normal), Some(Level::Silent)));
        for bad in ["", "Strong", "loud", "normal "] {
            assert!(level(bad).is_none(), "{bad}");
        }
        assert_eq!(Levels::from_settings("silent", "strong", "normal"), Levels { confirm: Level::Silent, personal: Level::Strong, other: Level::Normal });
        assert_eq!(Levels::from_settings("", "x", "LOUD"), d);
        let none = Actions { show: Show::Quiet, toast: false, attention: Attention::None };
        for mac in [false, true] {
            // Silent: the number only, wherever the person is.
            assert_eq!(actions(Level::Silent, false, mac, false), none);
            assert_eq!(actions(Level::Silent, true, mac, false), none);
            // Strong: the card opens; away from the panel also a notification and flashing (bouncing) until active.
            assert_eq!(actions(Level::Strong, false, mac, false), Actions { show: Show::Urgent, toast: true, attention: Attention::UntilActive });
            assert_eq!(actions(Level::Strong, true, mac, false), Actions { show: Show::Urgent, ..none });
            // Looking at the panel: a normal one still peeks, without notification or bounce.
            assert_eq!(actions(Level::Normal, true, mac, false), Actions { show: Show::Peek, ..none });
            // Do not disturb: every level is silent.
            for level in [Level::Strong, Level::Normal, Level::Silent] {
                for front in [false, true] {
                    assert_eq!(actions(level, front, mac, true), none, "{level:?} {front}");
                }
            }
        }
        // Normal, away from the panel: a peek and a notification; the Dock icon bounces once on macOS, the Windows
        // taskbar is left alone.
        assert_eq!(actions(Level::Normal, false, false, false), Actions { show: Show::Peek, toast: true, attention: Attention::None });
        assert_eq!(actions(Level::Normal, false, true, false), Actions { show: Show::Peek, toast: true, attention: Attention::Once });
        assert!(Show::Quiet < Show::Peek && Show::Peek < Show::Urgent);
        assert!(Attention::None < Attention::Once && Attention::Once < Attention::UntilActive);
    }
    #[test]
    fn one_report_is_planned_by_kind_and_level() {
        let fresh = [of("g", false, Kind::Group), of("d", false, Kind::Direct), of("c1", true, Kind::Group), of("c2", true, Kind::Direct), of("m", false, Kind::Mention)];
        let d = Levels::default();
        let a = plan_alerts(&fresh, &d, false, false, false);
        // The plain group message is silent; the others notify, in order, up to the cap.
        assert_eq!(a.toasts, [notification_text(&fresh[1]), notification_text(&fresh[2]), notification_text(&fresh[3])]);
        assert_eq!(a.notified.as_deref(), Some("d"));
        // The bar shows the most pressing one, and the first of those.
        assert_eq!(a.show, Some((Show::Urgent, fresh[2].clone())));
        assert_eq!(a.attention, Attention::UntilActive);
        // Looking at the panel: the bar does the same; no notification, nothing flashes.
        // Both 等你定 open the card: one shows, the other waits its turn.
        assert_eq!(plan_alerts(&fresh, &d, true, false, false), Alerts { show: Some((Show::Urgent, fresh[2].clone())), held: vec!["c1".into(), "c2".into()], ..Alerts::default() });
        // Nothing strong among them: a peek for the first normal one; on macOS one bounce.
        let a = plan_alerts(&fresh[..2], &d, false, false, false);
        assert_eq!((a.toasts.len(), a.notified.as_deref(), a.show.clone(), a.attention), (1, Some("d"), Some((Show::Peek, fresh[1].clone())), Attention::None));
        assert_eq!(plan_alerts(&fresh[..2], &d, false, true, false).attention, Attention::Once);
        assert_eq!(plan_alerts(&fresh, &d, false, true, false).attention, Attention::UntilActive);
        // Only silent ones: the number changes with a pulse, nothing else.
        assert_eq!(plan_alerts(&fresh[..1], &d, false, false, false), Alerts { show: Some((Show::Quiet, fresh[0].clone())), ..Alerts::default() });
        // Do not disturb: everything is silent, whatever came in.
        assert_eq!(plan_alerts(&fresh, &d, false, true, true), Alerts { show: Some((Show::Quiet, fresh[0].clone())), ..Alerts::default() });
        // The person's own choice decides: group messages strong, the rest silent.
        let custom = Levels { confirm: Level::Silent, personal: Level::Silent, other: Level::Strong };
        let a = plan_alerts(&fresh, &custom, false, false, false);
        assert_eq!((a.toasts.len(), a.notified.as_deref(), a.show, a.attention), (1, Some("g"), Some((Show::Urgent, fresh[0].clone())), Attention::UntilActive));
        assert_eq!(plan_alerts(&[], &d, false, false, false), Alerts::default());
    }
    #[test]
    fn do_not_disturb_runs_for_an_hour_or_until_eight_tomorrow() {
        // 2026-11-24 09:30:00 UTC.
        let now = 1_795_512_600;
        assert_eq!(dnd_until("off", now, -480), Ok(0));
        assert_eq!(dnd_until("hour", now, -480), Ok(now + 3600));
        // In China (UTC+8) it is 17:30 on the 24th: 8 o'clock on the 25th there is midnight UTC.
        assert_eq!(dnd_until("morning", now, -480), Ok(1_795_564_800));
        // In Japan (UTC+9) it is 18:30: 8 o'clock on the 25th there is 23:00 UTC on the 24th.
        assert_eq!(dnd_until("morning", now, -540), Ok(1_795_561_200));
        // In New York (UTC-5) it is 04:30 on the 24th: tomorrow's 8 o'clock, not today's.
        assert_eq!(dnd_until("morning", now, 300), Ok(1_795_564_800 + 13 * 3600));
        // Just before and just after midnight on the person's own clock (China): the day changes with it.
        let midnight_cn = 1_795_564_800 - 8 * 3600;
        assert_eq!(dnd_until("morning", midnight_cn - 1, -480), Ok(1_795_564_800));
        assert_eq!(dnd_until("morning", midnight_cn, -480), Ok(1_795_564_800 + 86400));
        // Always in the future, never more than 32 hours away.
        for offset in [-840, -540, -480, 0, 300, 840] {
            for step in 0..48 {
                let t = now + step * 1800;
                let until = dnd_until("morning", t, offset).unwrap();
                assert!(until > t + 8 * 3600 - 1 && until <= t + 32 * 3600, "{offset} {step}");
            }
        }
        for bad in ["", "forever", "Hour", "2h"] {
            assert!(dnd_until(bad, now, -480).is_err(), "{bad}");
        }
        assert!(dnd_until("hour", now, 841).is_err());
        assert!(dnd_until("hour", now, -841).is_err());
        assert!(dnd_active(now + 1, now));
        assert!(!dnd_active(now, now));
        assert!(!dnd_active(0, now));
    }
    #[test]
    fn origin_is_normalized_and_commands_are_scoped_to_one_view_and_one_instance() {
        let server = server_origin(" HTTPS://Example.org:9443/client ").unwrap();
        assert_eq!(server.as_str(), "https://example.org:9443/");
        assert!(panel_command_allowed(&server, "panel", &server.join("/app").unwrap()));
        for denied in ["https://example.org", "http://example.org:9443", "https://example.org.evil.test:9443",
                       "https://old.example.test", "https://login.example.test", "about:blank", "https://old-panel.example.test"] {
            assert!(!panel_command_allowed(&server, "panel", &u(denied)));
        }
        assert!(!panel_command_allowed(&server, "signin-1", &server));
        assert!(!panel_command_allowed(&server, "panel", &server.join("/auth/login").unwrap()));
        for bad in ["https://*.example.org", "http://example.org", "https://a:b@example.org",
                    "file:///tmp", "https://tauri.localhost", "https://example.org/?ticket=abc"] {
            assert!(server_origin(bad).is_err(), "{bad}");
        }
        for dev in ["http://127.0.0.1:3010", "http://localhost:80"] { assert!(server_origin(dev).is_ok()); }
    }

    #[test]
    fn only_plain_about_blank_is_blank() {
        let panel = "panel.example.org";
        for yes in ["about:blank"] {
            assert!(is_blank(&u(yes)), "{yes}");
        }
        for no in ["about:blank#x", "about:blank?x", "about:srcdoc", format!("https://{panel}/").as_str()] {
            assert!(!is_blank(&u(no)), "{no}");
        }
    }
    #[test]
    fn an_address_for_the_system_is_one_argument_and_never_a_shell_line() {
        // What a page could put in a link: the old `cmd /C start` ran `calc` and `user_type=1` as commands.
        let nasty = "https://example.com/login?tt=1&calc&user_type=1|whoami>x\"^&echo %PATH%";
        let url = external_url(nasty).unwrap();
        assert_eq!(url.host_str(), Some("example.com"));
        assert!(!url.as_str().contains('"') && !url.as_str().contains(' '), "{url}");
        let (program, args) = windows_open_command(url.as_str());
        assert_eq!(program, "rundll32.exe");
        assert_eq!(args, ["url.dll,FileProtocolHandler".to_owned(), url.as_str().to_owned()]);
        assert!(args[1].contains("&calc&"), "the address stays whole, in one argument");
        assert!(external_url("dsh://open").is_some());
        assert!(external_url("workbuddy://task?action=start&prompt=x").is_some());
        assert!(external_url("antigravity://").is_some());
        assert!(external_url("claude://code/new?q=x").is_some());
        assert!(external_url("codex://threads/new?prompt=x").is_some());
        for bad in ["", "calc.exe", "C:\\Windows\\System32\\calc.exe", "file:///C:/Windows/System32/calc.exe", "javascript:alert(1)", "ms-settings:", "\\\\server\\share\\x.exe", "https://", "cmd /c calc", "dsh://other", "workbuddy://task?action=other&prompt=x"] {
            assert!(external_url(bad).is_none(), "{bad}");
        }
    }
    #[test]
    fn theme_reports_are_checked_and_repeats_change_nothing() {
        // Only the two values.
        for bad in ["", "auto", "system", "Dark", "dark ", "blue", "light;dark"] {
            assert!(theme_after_report("light", bad, false, None).is_err(), "{bad}");
        }
        // A different theme is taken over; the same one again is not handled twice.
        assert_eq!(theme_after_report("light", "dark", false, None), Ok(Some("dark")));
        assert_eq!(theme_after_report("dark", "dark", false, None), Ok(None));
        assert_eq!(theme_after_report("dark", "light", true, None), Ok(Some("light")));
        assert_eq!(theme_after_report("light", "light", true, None), Ok(None));
        // Following the system: a page that agrees with the system leaves the setting alone...
        assert_eq!(theme_after_report("system", "dark", true, None), Ok(None));
        assert_eq!(theme_after_report("system", "light", false, None), Ok(None));
        // ...and one that was switched by hand to the other theme wins.
        assert_eq!(theme_after_report("system", "light", true, None), Ok(Some("light")));
        assert_eq!(theme_after_report("system", "dark", false, None), Ok(Some("dark")));
        // A setting that is none of the three counts as following the system.
        assert_eq!(theme_after_report("", "dark", true, None), Ok(None));
        assert_eq!((page_theme_mode("light"), page_theme_mode("dark"), page_theme_mode("system"), page_theme_mode("x")), ("light", "dark", "auto", "auto"));
    }
    #[test]
    fn theme_auto_reports_restore_system_even_while_the_webview_is_pinned() {
        for current in ["light", "dark", "system", "", "unknown"] {
            for reported in ["light", "dark"] {
                for system_dark in [false, true] {
                    let expected = matches!(current, "light" | "dark").then_some("system");
                    assert_eq!(theme_after_report(current, reported, system_dark, Some("auto")), Ok(expected));
                }
            }
        }
        // The first report repairs the persisted setting; the real system colour then leaves it alone.
        assert_eq!(theme_after_report("dark", "dark", false, Some("auto")), Ok(Some("system")));
        assert_eq!(theme_after_report("system", "light", false, Some("auto")), Ok(None));
        assert!(theme_after_report("dark", "invalid", false, Some("auto")).is_err());
    }
    #[test]
    fn theme_explicit_modes_are_taken_over_even_when_they_match_the_system() {
        // A late `auto` report put the setting on 跟随系统; the page then confirms the explicit choice.
        assert_eq!(theme_after_report("system", "dark", true, Some("dark")), Ok(Some("dark")));
        assert_eq!(theme_after_report("system", "light", false, Some("light")), Ok(Some("light")));
        assert_eq!(theme_after_report("light", "dark", false, Some("dark")), Ok(Some("dark")));
        assert_eq!(theme_after_report("dark", "dark", false, Some("dark")), Ok(None));
        assert_eq!(theme_after_report("light", "light", true, Some("light")), Ok(None));
        assert!(theme_after_report("system", "invalid", false, Some("dark")).is_err());
    }
    #[test]
    fn theme_unknown_modes_keep_legacy_report_behaviour() {
        for mode in [Some(""), Some("system"), Some("Auto"), Some("auto "), Some("invalid")] {
            for current in ["light", "dark", "system", "unknown"] {
                for reported in ["light", "dark", "invalid"] {
                    for system_dark in [false, true] {
                        assert_eq!(theme_after_report(current, reported, system_dark, mode), theme_after_report(current, reported, system_dark, None));
                    }
                }
            }
        }
    }
    #[test]
    fn shown_address_has_no_fragment() {
        let panel = "panel.example.org";
        assert_eq!(shown(&u(format!("https://{panel}/app?panel=1#t=secret").as_str())), format!("https://{panel}/app?panel=1").as_str());
    }
    #[test]
    fn only_a_confirmation_page_of_ours_goes_to_the_persons_browser() {
        let panel = "panel.example.org";
        let login = "login.example.org";
        let u = |s: &str| Url::parse(s).unwrap();
        for ok in [format!("https://{panel}/auth/login?code=ABCD-2345").as_str(), format!("https://{panel}/api/ov-platform/auth/login?code=7K2M-QX9P").as_str(), format!("https://{panel}/?code=ABCD-2345").as_str()] {
            assert!(is_sign_in_confirm_url(&u("https://panel.example.org"), &u(ok)), "{ok}");
        }
        for bad in [
            format!("http://{panel}/auth/login?code=ABCD-2345").as_str(), "https://evil.example/auth/login?code=ABCD-2345",
            format!("https://{panel}.evil.example/auth/login?code=ABCD-2345").as_str(), format!("https://{panel}:8443/auth/login?code=ABCD-2345").as_str(),
            format!("https://user@{panel}/auth/login?code=ABCD-2345").as_str(), format!("https://{panel}/auth/login").as_str(), format!("https://{panel}/app?code=ABCD-2345").as_str(),
            format!("https://{panel}/auth/login?code=abcd-2345").as_str(), format!("https://{panel}/auth/login?code=ABCD2345").as_str(), format!("https://{panel}/auth/login?code=ABCD-2345&next=https://evil.example").as_str(),
            format!("https://{panel}/auth/login?next=x&code=ABCD-2345").as_str(), format!("https://{panel}/auth/login?code=ABCD-2345#t=x").as_str(), format!("https://{login}/auth/login?code=ABCD-2345").as_str(),
        ] {
            assert!(!is_sign_in_confirm_url(&u("https://panel.example.org"), &u(bad)), "{bad}");
        }
    }
    #[test]
    fn the_browser_sign_in_only_starts_from_our_sign_in_page_and_only_takes_back_its_own_secret() {
        let panel = "panel.example.org";
        let u = |s: &str| Url::parse(s).unwrap();
        for ok in [format!("https://{panel}/api/ov-platform/auth/login").as_str(), format!("https://{panel}/auth/login").as_str(), format!("https://{panel}/").as_str()] {
            assert!(is_sign_in_page_url(&u("https://panel.example.org"), &u(ok)), "{ok}");
        }
        for bad in [format!("http://{panel}/auth/login").as_str(), "https://evil.example/auth/login", format!("https://{panel}/auth/login?next=x").as_str(), format!("https://{panel}:444/auth/login").as_str(), format!("https://{panel}/app").as_str(), format!("https://a@{panel}/auth/login").as_str(), format!("https://{panel}/auth/login#x").as_str()] {
            assert!(!is_sign_in_page_url(&u("https://panel.example.org"), &u(bad)), "{bad}");
        }
        let state = "s3cr3t_state-0123456789abcdefABCDEF";
        let code = "zyl_0123456789abcdefghij";
        assert_eq!(sign_in_callback_code(&format!("/zhiyuan-login?code={code}&state={state}"), state).as_deref(), Some(code));
        assert_eq!(sign_in_callback_code(&format!("/zhiyuan-login?state={state}&code={code}&x=1"), state).as_deref(), Some(code));
        for bad in [
            format!("/zhiyuan-login?code={code}&state=someone-elses"), format!("/zhiyuan-login?code={code}"), format!("/zhiyuan-login?state={state}"),
            format!("/other?code={code}&state={state}"), format!("/zhiyuan-login?code=short&state={state}"), format!("/zhiyuan-login?code=has%20space%20in%20it%20and%20more&state={state}"),
            format!("/zhiyuan-login?code={code}&state={state}x"), "/favicon.ico".to_owned(),
        ] {
            assert!(sign_in_callback_code(&bad, state).is_none(), "{bad}");
        }
    }
    #[test]
    fn system_power_guard_ignores_dark_wake_and_resumes_on_real_wake() {
        let mut guard = SystemPowerGuard::default();
        assert!(!guard.is_sleeping());
        // 白天仅息屏又亮屏（未进入系统休眠）：不触发休眠/恢复事件
        assert_eq!(guard.on_screens_did_wake(), None);
        assert_eq!(guard.on_did_wake(false), None);

        // 进入系统休眠：发出 sleeping=true
        assert_eq!(guard.on_will_sleep(), Some((true, "sleep")));
        assert!(guard.is_sleeping());
        assert_eq!(guard.on_will_sleep(), None);

        // 睡眠期 DarkWake（系统醒来几秒但主屏仍黑屏休眠）：保持休眠态，不发恢复
        assert_eq!(guard.on_did_wake(true), None);
        assert!(guard.is_sleeping());

        // 真正掀盖亮屏唤醒：解除休眠态并发出 sleeping=false
        assert_eq!(guard.on_screens_did_wake(), Some((false, "screen-wake")));
        assert!(!guard.is_sleeping());

        // 再次休眠后，若无外接屏或主屏直接亮起触发 DidWake：同样解除休眠态
        assert_eq!(guard.on_will_sleep(), Some((true, "sleep")));
        assert_eq!(guard.on_did_wake(false), Some((false, "wake")));
        assert!(!guard.is_sleeping());

        let js = system_power_script(true, "sleep");
        assert!(js.starts_with("window.dispatchEvent(new CustomEvent('zhiyuan-system-power',{detail:"));
        assert!(js.contains(r#""sleeping":true"#) && js.contains(r#""reason":"sleep""#));
    }
}
