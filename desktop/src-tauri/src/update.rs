//! Auto-update: where the client asks for a newer version, what it accepts, and what it shows. Pure functions with
//! tests; the asking, downloading and installing (tauri-plugin-updater) is driven from lib.rs.
//!
//! The build selects a GitHub Releases feed and the public key used to verify its packages.
//! A newer version is downloaded and its signature checked in the background, without a word. Only when it is
//! ready does the main window say so, and nothing is installed without the person pressing 重启更新. A look or a
//! download the client made by itself that fails is written to the log and tried again later; only a look the
//! person asked for says why it failed.
use serde::Serialize;
use std::time::Duration;
use url::Url;

/// The first look, after the client has started.
pub const FIRST_CHECK: Duration = Duration::from_secs(30);
/// And then every ten minutes: the client stays open for days, and a version put out while it runs should reach
/// people the same morning, not six hours later. (A look is one small request.)
pub const CHECK_EVERY: Duration = Duration::from_secs(10 * 60);
/// After a look or a download of the client's own that failed: again after ten minutes, not six hours. (A copy
/// under test: after twenty seconds.)
pub const RETRY_AFTER: Duration = Duration::from_secs(600);
pub const RETRY_AFTER_UNDER_TEST: Duration = Duration::from_secs(20);

/// Whether it is time for the client's next look of its own: `waited` since the last one began, which `failed`
/// or did not.
pub fn next_look_due(waited: Duration, failed: bool, under_test: bool) -> bool {
    let retry = if under_test { RETRY_AFTER_UNDER_TEST } else { RETRY_AFTER };
    waited >= if failed { retry } else { CHECK_EVERY }
}

// ---- The package that is ready, kept on disk too, so that the next start can say so at once ----
// Two files in the client's own data folder: the package, and beside it what the server said about it. What is
// read back is not trusted as it is: the package's signature is checked again against the key in the client.
pub const CACHE_PACKAGE: &str = "pending.pkg";
pub const CACHE_META: &str = "pending.json";

/// Keeps the package and what the server said about it. The note about it is written last: a note that is there
/// means the package beside it is whole.
pub fn cache_write(dir: &std::path::Path, release: &serde_json::Value, bytes: &[u8]) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    cache_clear(dir);
    let part = dir.join(format!("{CACHE_PACKAGE}.part"));
    std::fs::write(&part, bytes)?;
    std::fs::rename(&part, dir.join(CACHE_PACKAGE))?;
    std::fs::write(dir.join(CACHE_META), serde_json::json!({ "release": release, "size": bytes.len() }).to_string())
}

/// What was kept, if it is all there: what the server said, and the package.
pub fn cache_read(dir: &std::path::Path) -> Option<(serde_json::Value, Vec<u8>)> {
    let meta: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dir.join(CACHE_META)).ok()?).ok()?;
    let size = std::fs::metadata(dir.join(CACHE_PACKAGE)).ok()?.len();
    if size > MAX_PACKAGE_BYTES || meta.get("size")?.as_u64()? != size { return None }
    let bytes = std::fs::read(dir.join(CACHE_PACKAGE)).ok()?;
    (meta.get("size")?.as_u64()? == bytes.len() as u64 && !bytes.is_empty()).then(|| (meta["release"].clone(), bytes))
}

pub fn cache_clear(dir: &std::path::Path) {
    for name in [CACHE_META.to_owned(), CACHE_PACKAGE.to_owned(), format!("{CACHE_PACKAGE}.part")] {
        let _ = std::fs::remove_file(dir.join(name));
    }
}

pub const MAX_REDIRECTS: usize = 5;
pub const MAX_PACKAGE_BYTES: u64 = 256 * 1024 * 1024;
pub const REDIRECT_REFUSED: &str = "untrusted updater redirect";
pub const TOO_MANY_REDIRECTS: &str = "updater redirect limit exceeded";

pub struct Channel {
    pub repository: &'static str,
    pub pubkey: &'static str,
    pub endpoint: Url,
}

fn asset_component(text: &str) -> bool {
    !text.is_empty() && text != "." && text != ".." && text.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
}

impl Channel {
    fn new(repository: &'static str, pubkey: &'static str, endpoint: &str) -> Option<Self> {
        let pubkey = pubkey.trim();
        let (owner, repo) = repository.split_once('/')?;
        if pubkey.is_empty() || !asset_component(owner) || !asset_component(repo) { return None }
        let default = format!("https://github.com/{repository}/releases/latest/download/latest.json");
        let endpoint = Url::parse(if endpoint.is_empty() { &default } else { endpoint }).ok()?;
        if !crate::panel::plain_https(&endpoint) || endpoint.fragment().is_some() { return None }
        Some(Self { repository, pubkey, endpoint })
    }

    pub fn asset_allowed(&self, url: &Url) -> bool {
        if !crate::panel::plain_https(url) || url.host_str() != Some("github.com") || url.query().is_some() || url.fragment().is_some() { return false }
        let prefix = format!("/{}/releases/download/desktop-v", self.repository);
        let Some((version, asset)) = url.path().strip_prefix(&prefix).and_then(|path| path.split_once('/')) else { return false };
        parts(version).is_some() && asset_component(asset)
    }

    pub fn redirect_allowed(&self, url: &Url) -> bool {
        self.asset_allowed(url) || (crate::panel::plain_https(url) && url.fragment().is_none()
            && matches!(url.host_str(), Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com")))
    }
}

pub fn channel() -> Option<&'static Channel> {
    static CHANNEL: std::sync::OnceLock<Option<Channel>> = std::sync::OnceLock::new();
    CHANNEL.get_or_init(|| Channel::new(
        option_env!("DAZI_UPDATER_REPOSITORY").or(option_env!("GITHUB_REPOSITORY")).unwrap_or(""),
        option_env!("DAZI_UPDATER_PUBKEY").unwrap_or(""),
        option_env!("DAZI_UPDATER_ENDPOINT").unwrap_or(""),
    )).as_ref()
}

/// The request for the look gives up after this long,
pub const CHECK_TIMEOUT: Duration = Duration::from_secs(12);
/// and the look as a whole after this long, whatever else is stuck: the settings never stay on 正在检查.
pub const CHECK_LIMIT: Duration = Duration::from_secs(15);
/// A server that cannot be reached at all,
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// and one that stops sending in the middle (of the answer, or of the package).
pub const STALL_TIMEOUT: Duration = Duration::from_secs(30);
pub const TIMED_OUT: &str = "timed out";

/// An error with what lies behind it: the outermost line alone often only says that a request failed.
pub fn error_chain(error: &dyn std::error::Error) -> String {
    let mut text = error.to_string();
    let mut source = error.source();
    while let Some(inner) = source {
        let line = inner.to_string();
        if !text.contains(&line) {
            text = format!("{text}: {line}");
        }
        source = inner.source();
    }
    text
}

/// Why a look or a download failed, in words a person can use. What is not recognised is passed on as it is.
pub fn plain_reason(why: &str) -> String {
    let lower = why.to_lowercase();
    if why.contains(REDIRECT_REFUSED) || why.contains(TOO_MANY_REDIRECTS) {
        return crate::i18n::t("update.redirect").into();
    }
    if lower.contains("signature") {
        return crate::i18n::t("update.signature").into();
    }
    if lower.contains("failed with status") {
        return crate::i18n::t("update.unavailable").into();
    }
    if lower.contains("timed out") || lower.contains("timeout") {
        return crate::i18n::t("update.timeout").into();
    }
    if lower.contains("dns") || lower.contains("connect") || lower.contains("error sending request") {
        return crate::i18n::t("update.offline").into();
    }
    why.into()
}

/// `x.y.z` as numbers; anything else is no version.
fn parts(version: &str) -> Option<[u64; 3]> {
    let mut it = version.trim().trim_start_matches('v').split('.');
    let v = [it.next()?.parse().ok()?, it.next()?.parse().ok()?, it.next()?.parse().ok()?];
    it.next().is_none().then_some(v)
}
/// Whether the version the server offers is newer than the one running. A version that cannot be read is never
/// newer, and the same or an older one is not an update.
pub fn newer(current: &str, offered: &str) -> bool {
    matches!((parts(current), parts(offered)), (Some(c), Some(o)) if o > c)
}

/// How far the download is, in percent, when the server said how large the package is.
pub fn percent(done: u64, total: Option<u64>) -> Option<u8> {
    let total = total.filter(|t| *t > 0)?;
    Some((done.min(total) * 100 / total) as u8)
}

/// Notes as one short line of plain text.
fn one_line(notes: &str) -> String {
    notes.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(200).collect()
}

/// What the main window, the settings and the floating bar show about updates.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct View {
    /// `` (not looked yet), `checking`, `none` (up to date), `available`, `downloading`, `ready` (downloaded and
    /// its signature checked: waiting for 重启更新), `installing`, `verified` (a copy under test stops here instead
    /// of installing), `failed`.
    pub status: &'static str,
    /// The package of `version` is downloaded, its signature is checked, and it is waiting to be installed. This
    /// stays so through a later look, and through a failure.
    pub ready: bool,
    /// The version on offer.
    pub version: String,
    /// The release is offered through manual controls without proactive reminders.
    pub silent: bool,
    pub notes: String,
    pub percent: Option<u8>,
    /// Why it failed, as it is.
    pub error: String,
}
impl View {
    pub fn checking(&self) -> Self {
        Self { status: "checking", error: String::new(), ..self.clone() }
    }
    pub fn none() -> Self {
        Self { status: "none", ..Self::default() }
    }
    pub fn available(version: &str, notes: Option<&str>) -> Self {
        let notes = notes.unwrap_or("").trim();
        // release.sh joins the first-line marker and any notes with ｜ before publishing.
        let (first, rest) = notes.split_once(['｜', '\n']).unwrap_or((notes, ""));
        let silent = first.trim().eq_ignore_ascii_case("silent");
        let notes = one_line(if silent { rest } else { notes });
        Self { status: "available", version: version.into(), silent, notes, ..Self::default() }
    }
    pub fn ready(version: &str, notes: Option<&str>) -> Self {
        Self { status: "ready", ready: true, percent: Some(100), ..Self::available(version, notes) }
    }
    pub fn downloading(&self, done: u64, total: Option<u64>) -> Self {
        Self { status: "downloading", percent: percent(done, total), error: String::new(), ..self.clone() }
    }
    pub fn step(&self, status: &'static str) -> Self {
        Self { status, error: String::new(), ..self.clone() }
    }
    /// A failure keeps the version on offer, so that 重试 can go on from there.
    // (see `install_trouble` for what is said when the client cannot be replaced where it runs from)
    pub fn failed(&self, what: &str, why: impl std::fmt::Display) -> Self {
        Self { status: "failed", percent: None, error: crate::i18n::render("update.reason", &[("what", &what), ("why", &why)]), ..self.clone() }
    }
    /// While one of these is going on, a new check does not start.
    pub fn busy(&self) -> bool {
        matches!(self.status, "checking" | "downloading" | "installing")
    }
}

/// Why a new version cannot be put in place where the client runs from, in words the person can act on; nothing
/// when it can. A Mac starts an application that was opened straight from its download (the disk image, or the
/// Downloads folder) from a copy of its own that nothing may be written to: the update can never be installed
/// there, however often it is tried.
pub fn install_trouble(exe: &std::path::Path) -> Option<&'static str> {
    let path = exe.to_string_lossy();
    if path.contains("/AppTranslocation/") || path.starts_with("/Volumes/") {
        return Some(crate::i18n::t("update.moveToApplications"));
    }
    None
}
/// The same for a failure the installing step gave: its own words are kept out of sight where they say nothing to
/// the person (a read-only place, no permission), and the way out is said instead.
pub fn install_failure_words(why: &str) -> String {
    let low = why.to_lowercase();
    if low.contains("read-only file system") || low.contains("os error 30") || low.contains("apptranslocation") {
        crate::i18n::t("update.readOnly").into()
    } else if low.contains("permission denied") || low.contains("os error 13") || low.contains("os error 5") || low.contains("operation not permitted") {
        crate::i18n::t("update.permission").into()
    } else {
        why.to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn u(s: &str) -> Url {
        Url::parse(s).unwrap()
    }
    #[test]
    fn channel_requires_public_key_and_repository() {
        assert!(Channel::new("org/project", "  ", "").is_none());
        assert!(Channel::new("org/project/other", "public", "").is_none());
        assert!(Channel::new("org/project", "public", "http://example.org/latest.json").is_none());
        let channel = Channel::new("org/project", "public", "").unwrap();
        assert_eq!(channel.endpoint.as_str(), "https://github.com/org/project/releases/latest/download/latest.json");
    }

    #[test]
    fn release_assets_and_redirects_have_separate_trust_boundaries() {
        let channel = Channel::new("org/project", "public", "").unwrap();
        let asset = u("https://github.com/org/project/releases/download/desktop-v1.0.1/app.exe");
        assert!(channel.asset_allowed(&asset) && channel.redirect_allowed(&asset));
        for host in ["release-assets.githubusercontent.com", "objects.githubusercontent.com"] {
            let cdn = u(&format!("https://{host}/asset?expires=1"));
            assert!(!channel.asset_allowed(&cdn) && channel.redirect_allowed(&cdn));
        }
        for refused in [
            "https://github.com/org/other/releases/download/desktop-v1.0.1/app.exe",
            "https://github.com/org/project/releases/download/desktop-v1.0.1/app%2fexe",
            "https://github.com/org/project/issues/1",
            "https://release-assets.githubusercontent.com.example.org/file",
            "https://example.org/file", "https://user@objects.githubusercontent.com/file",
            "http://objects.githubusercontent.com/file", "https://github.com:8443/org/project/releases/download/desktop-v1.0.1/app.exe",
        ] {
            assert!(!channel.redirect_allowed(&u(refused)), "{refused}");
        }
    }
    #[test]
    fn a_look_always_ends_and_says_why_in_plain_words() {
        let panel = "github.com";
        // Within "ten-odd seconds", and the whole look has a little more than the request itself.
        assert!(CHECK_TIMEOUT < CHECK_LIMIT && CHECK_LIMIT <= Duration::from_secs(15));
        assert!(CONNECT_TIMEOUT <= CHECK_TIMEOUT);
        for slow in [TIMED_OUT, format!("error sending request for url (https://{panel}/client/update/windows/x86_64/0.5.1): operation timed out").as_str(), "request Timeout"] {
            assert!(plain_reason(slow).contains("没有回应"), "{slow}");
        }
        for down in ["error sending request for url (https://x/)", "client error (Connect): tcp connect error", "dns error: no such host"] {
            assert!(plain_reason(down).contains("连不上"), "{down}");
        }
        assert_eq!(plain_reason(&format!("error following redirect for url (https://x/): {REDIRECT_REFUSED}")), crate::i18n::t("update.redirect"));
        assert_eq!(plain_reason("disk full"), "disk full", "anything else as it is");
        // What the updater says about a package that is not the signed one, and about a server that has none to give.
        for forged in ["The signature verification failed", "signature mismatch"] {
            assert_eq!(plain_reason(forged), "更新包的签名对不上，没有采用", "{forged}");
        }
        assert_eq!(plain_reason("`Download request failed with status: 500 Internal Server Error`"), "服务器这会儿给不出更新包，稍后再试");
        // What lies behind an error is said too, once.
        #[derive(Debug)]
        struct Outer(std::io::Error);
        impl std::fmt::Display for Outer {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                write!(f, "request failed")
            }
        }
        impl std::error::Error for Outer {
            fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
                Some(&self.0)
            }
        }
        assert_eq!(error_chain(&Outer(std::io::Error::other("refused by policy"))), "request failed: refused by policy");
        // A failed look can be followed by another: it is not one of the states that hold a new one back.
        let failed = View::default().checking().failed("检查失败", plain_reason(TIMED_OUT));
        assert!(!failed.busy() && failed.error.starts_with("检查失败："));
    }
    #[test]
    fn a_package_that_is_ready_stays_ready_until_it_is_installed() {
        let ready = View::ready("0.5.3", Some("  修了两处\n小问题 "));
        assert_eq!((ready.status, ready.ready, ready.version.as_str(), ready.notes.as_str(), ready.percent), ("ready", true, "0.5.3", "修了两处 小问题", Some(100)));
        assert!(!ready.busy(), "a look can still be made while it waits");
        // Looking again, or failing at something, does not lose it; nor does pressing 重启更新.
        for later in [ready.checking(), ready.failed("没装成", "disk full"), ready.step("installing"), ready.step("verified")] {
            assert!(later.ready && later.version == "0.5.3", "{}", later.status);
        }
        assert_eq!(ready.failed("没装成", "disk full").error, "没装成：disk full");
        // Before it is ready nothing says so: found, and being downloaded, are not "ready".
        let found = View::available("0.5.3", None);
        assert!(!found.ready && !found.downloading(10, Some(100)).ready && !View::none().ready && !View::default().ready);
    }
    #[test]
    fn silent_release_marker_is_kept_out_of_notes_without_hiding_the_ready_package() {
        for (notes, display) in [
            ("silent", ""),
            ("silent｜修了两处小问题｜加快了启动", "修了两处小问题｜加快了启动"),
            (" SILENT\r\n修了两处小问题 ", "修了两处小问题"),
        ] {
            let available = View::available("0.5.3", Some(notes));
            assert!(available.downloading(5, Some(10)).silent);
            assert_eq!(available.notes, display);
            let ready = View::ready("0.5.3", Some(notes));
            for view in [ready.clone(), ready.checking(), ready.step("installing"), ready.failed("没装成", "disk full")] {
                assert!(view.silent && view.ready);
                assert_eq!(view.notes, display);
            }
        }
        for notes in ["silent mode", "加了静音｜silent", "fix｜修了两处小问题"] {
            let ready = View::ready("0.5.3", Some(notes));
            assert!(ready.ready && !ready.silent);
            assert_eq!(ready.notes, notes);
        }
    }
    #[test]
    fn the_client_looks_again_by_itself_every_few_hours_and_sooner_after_a_failure() {
        let m = |n: u64| Duration::from_secs(n * 60);
        assert!(!next_look_due(m(9), false, false) && next_look_due(m(10), false, false));
        // A failed look or download of its own is tried again after ten minutes, without a word.
        assert!(!next_look_due(m(9), true, false) && next_look_due(m(10), true, false));
        assert!(!next_look_due(Duration::from_secs(19), true, true) && next_look_due(Duration::from_secs(20), true, true));
        assert!(!next_look_due(m(9), false, true), "a copy under test keeps the usual interval when nothing failed");
    }
    #[test]
    fn the_ready_package_is_kept_whole_or_not_at_all() {
        let panel = "github.com";
        let dir = std::env::temp_dir().join(format!("dazi-update-cache-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert!(cache_read(&dir).is_none(), "nothing kept yet");
        let release = serde_json::json!({ "version": "0.5.3", "url": format!("https://{panel}/client/download/0.5.3/x.exe").as_str(), "signature": "c2ln", "notes": "说明" });
        cache_write(&dir, &release, b"package bytes").unwrap();
        assert_eq!(cache_read(&dir), Some((release.clone(), b"package bytes".to_vec())));
        // A newer one takes its place.
        let next = serde_json::json!({ "version": "0.5.4", "url": "u", "signature": "s" });
        cache_write(&dir, &next, b"another").unwrap();
        assert_eq!(cache_read(&dir).unwrap(), (next, b"another".to_vec()));
        // A package that is not the size written down (cut short, or swapped) is not read back.
        std::fs::write(dir.join(CACHE_PACKAGE), b"anoth").unwrap();
        assert!(cache_read(&dir).is_none());
        // Nor is one without its note (the note is written last), an empty one, or a note that is not one.
        cache_write(&dir, &release, b"package bytes").unwrap();
        std::fs::remove_file(dir.join(CACHE_META)).unwrap();
        assert!(cache_read(&dir).is_none());
        cache_write(&dir, &release, b"").unwrap();
        assert!(cache_read(&dir).is_none());
        cache_write(&dir, &release, b"package bytes").unwrap();
        std::fs::write(dir.join(CACHE_META), "not json").unwrap();
        assert!(cache_read(&dir).is_none());
        cache_write(&dir, &release, b"package bytes").unwrap();
        cache_clear(&dir);
        assert!(cache_read(&dir).is_none() && !dir.join(CACHE_PACKAGE).exists() && !dir.join(CACHE_META).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn only_a_higher_version_is_an_update() {
        assert!(newer("0.5.0", "0.5.1"));
        assert!(newer("0.5.9", "0.10.0"), "numbers, not letters");
        assert!(newer("0.5.0", "1.0.0"));
        assert!(newer("0.5.0", "v0.6.0"));
        for (current, offered) in [("0.5.0", "0.5.0"), ("0.5.1", "0.5.0"), ("1.0.0", "0.9.9"), ("0.5.0", ""), ("0.5.0", "latest"), ("0.5.0", "0.6"), ("0.5.0", "0.6.0.1"), ("0.5.0", "0.6.0-beta"), ("", "0.6.0")] {
            assert!(!newer(current, offered), "{current} -> {offered}");
        }
    }
    #[test]
    fn what_is_shown_at_each_step() {
        assert_eq!((percent(0, Some(200)), percent(50, Some(200)), percent(200, Some(200)), percent(500, Some(200))), (Some(0), Some(25), Some(100), Some(100)));
        assert_eq!((percent(50, None), percent(50, Some(0))), (None, None));
        let idle = View::default();
        assert_eq!(idle.status, "");
        assert_eq!(View::none().status, "none");
        let found = View::available("0.5.1", Some("  修了两个问题\n\n加了自动更新  "));
        assert_eq!((found.status, found.version.as_str(), found.notes.as_str()), ("available", "0.5.1", "修了两个问题 加了自动更新"));
        assert_eq!(View::available("0.5.1", Some(&"长".repeat(500))).notes.chars().count(), 200);
        assert_eq!(View::available("0.5.1", None).notes, "");
        let going = found.downloading(50, Some(200));
        assert_eq!((going.status, going.percent, going.version.as_str()), ("downloading", Some(25), "0.5.1"));
        // A failure says why, as it is, and keeps the version so that it can be tried again.
        let failed = going.failed("下载或校验没通过", "signature mismatch");
        assert_eq!((failed.status, failed.error.as_str(), failed.version.as_str(), failed.percent), ("failed", "下载或校验没通过：signature mismatch", "0.5.1", None));
        let again = failed.downloading(0, None);
        assert_eq!((again.status, again.error.as_str(), again.percent), ("downloading", "", None));
        assert_eq!(failed.checking().error, "");
        assert_eq!(going.step("installing").status, "installing");
        for (view, busy) in [(idle, false), (found.clone(), false), (found.checking(), true), (going.clone(), true), (going.step("installing"), true), (going.step("verified"), false), (failed, false), (View::none(), false)] {
            assert_eq!(view.busy(), busy, "{}", view.status);
        }
    }
    #[test]
    fn a_client_opened_straight_from_its_download_says_how_to_get_updates_instead_of_failing_in_english() {
        use std::path::Path;
        for from in ["/private/var/folders/dh/h8w6h/T/AppTranslocation/7C2D/d/搭子.app/Contents/MacOS/dazi-desktop", "/Volumes/搭子/搭子.app/Contents/MacOS/dazi-desktop"] {
            assert!(install_trouble(Path::new(from)).is_some_and(|say| say.contains("应用程序")), "{from}");
        }
        for fine in ["/Applications/搭子.app/Contents/MacOS/dazi-desktop", "/Users/a/Applications/搭子.app/Contents/MacOS/dazi-desktop", "C:\\Users\\a\\AppData\\Local\\搭子\\dazi-desktop.exe"] {
            assert!(install_trouble(Path::new(fine)).is_none(), "{fine}");
        }
        let said = install_failure_words("Read-only file system (os error 30) at path \"/private/var/folders/dh/x/T/AppTranslocation/1/d/搭子.app\"");
        assert!(said.contains("应用程序") && !said.contains("os error") && !said.contains("/private/"), "{said}");
        assert!(install_failure_words("Permission denied (os error 13)").contains("重新从首页下载"));
        assert_eq!(install_failure_words("disk full"), "disk full");
    }
}
