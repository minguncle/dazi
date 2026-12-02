//! Starting up: the main window is shown at once with a local start screen, and the online page takes its place
//! when it is there. The decisions are here, as pure functions with tests; lib.rs carries them out.
use std::time::Duration;

/// A page of Potluck says that it is there through the client's own script in it. A page that has finished loading
/// and has not said so after this long is not one: it is the browser engine's own error page.
pub const PAGE_SAYS_SO_WITHIN: Duration = Duration::from_secs(2);
/// The start screen fades out and then says so. Should it not say so, the page is shown after this long anyway.
pub const REVEAL_ANYWAY: Duration = Duration::from_millis(1500);

#[derive(Debug, PartialEq, Eq)]
pub enum AfterLoad {
    /// What loaded can be shown.
    Ready,
    /// A page of Potluck (or what stands in its place when it did not come): wait for it to say that it is there.
    WaitForPage,
    Nothing,
}

/// What follows from the main view having finished loading something: `panel_page` when the address is on one of
/// the two Potluck hosts, `allowed` when it is one the main view may show at all (those and the sign-in hosts).
pub fn after_load(panel_page: bool, allowed: bool, ready: bool) -> AfterLoad {
    if ready {
        AfterLoad::Nothing
    } else if allowed && !panel_page {
        // A sign-in page on the way: the client's script does not run there, so it cannot say anything.
        AfterLoad::Ready
    } else {
        AfterLoad::WaitForPage
    }
}

/// What the start screen is told when it asks: `shown` (it is no longer needed), `ready` (fade out now), `failed`
/// or `loading`.
pub fn state(splash_up: bool, ready: bool, failed: bool) -> &'static str {
    match (splash_up, ready, failed) {
        (false, _, _) => "shown",
        (true, true, _) => "ready",
        (true, false, true) => "failed",
        (true, false, false) => "loading",
    }
}

/// Run in the top bar's view before its page: the theme the start screen is drawn in from its first frame (the
/// settings arrive a moment later, and the page itself is light until told otherwise).
pub fn theme_script(dark: bool) -> String {
    let theme = if dark { "dark" } else { "light" };
    format!("(function(){{var t='{theme}';function set(){{var r=document.documentElement;if(r){{r.dataset.theme=t;return true}}return false}}if(!set()){{var o=new MutationObserver(function(){{if(set())o.disconnect()}});o.observe(document,{{childList:true}})}}}})()")
}

/// A copy started only to be checked by a script is an application of its own as far as the system is concerned,
/// so that "only one running copy" never mixes it up with the real client: neither is it taken for a second start
/// of the real one (and quietly ended), nor the real one for a second start of it. `instance` (letters and digits)
/// tells several such copies apart.
pub fn selftest_identifier(base: &str, instance: Option<&str>) -> String {
    let tag: String = instance.unwrap_or("").chars().filter(char::is_ascii_alphanumeric).take(24).collect();
    if tag.is_empty() {
        format!("{base}.selftest")
    } else {
        format!("{base}.selftest.{tag}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn what_follows_from_a_finished_load() {
        // A page of Potluck says itself that it is there: until then the start screen stays.
        assert_eq!(after_load(true, true, false), AfterLoad::WaitForPage);
        // A sign-in host on the way (the whole view went there): shown as it is.
        assert_eq!(after_load(false, true, false), AfterLoad::Ready);
        // Anything else that finished loading in the main view is not a page to show (the engine's error page).
        assert_eq!(after_load(false, false, false), AfterLoad::WaitForPage);
        // Once the page is up, later loads are none of the start screen's business.
        for (panel_page, allowed) in [(true, true), (false, true), (false, false)] {
            assert_eq!(after_load(panel_page, allowed, true), AfterLoad::Nothing);
        }
    }
    #[test]
    fn what_the_start_screen_is_told() {
        assert_eq!(state(true, false, false), "loading");
        assert_eq!(state(true, false, true), "failed");
        assert_eq!(state(true, true, false), "ready");
        assert_eq!(state(true, true, true), "ready", "a page that came after all wins over an earlier failure");
        for (ready, failed) in [(false, false), (true, false), (false, true)] {
            assert_eq!(state(false, ready, failed), "shown");
        }
        // Within "ten-odd seconds" the start screen itself says that it is taking long (chrome.js); these two are
        // the short waits on the shell's side.
        assert!(PAGE_SAYS_SO_WITHIN <= Duration::from_secs(3) && REVEAL_ANYWAY <= Duration::from_secs(2));
    }
    #[test]
    fn the_start_screen_is_drawn_in_the_right_theme_from_the_first_frame() {
        assert!(theme_script(true).contains("var t='dark'"));
        assert!(theme_script(false).contains("var t='light'"));
        // One statement that can run before the page has an <html>, and nothing from outside in it.
        for script in [theme_script(true), theme_script(false)] {
            assert!(script.starts_with("(function(){") && script.ends_with("})()"));
            assert!(script.contains("MutationObserver") && script.contains("dataset.theme=t"));
        }
    }
    #[test]
    fn browser_storage_follows_the_configured_identifier() {
        // The browser engine keeps cookies and the pages' storage (the sign-in among them) in a folder named after
        // the application's identifier, under the system's application data: %LOCALAPPDATA%\<identifier>\EBWebView
        // on Windows, ~/Library/WebKit/<identifier> on a Mac.
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert!(conf["identifier"].as_str().is_some_and(|id| !id.is_empty()));
        // Nothing in the shell sends a window's data anywhere else, or opens one that keeps nothing: the main view
        // and the sign-in window share the one folder, which is how the page gets the sign-in made in the window.
        let shell = include_str!("lib.rs");
        for word in [concat!(".data_", "directory("), concat!(".incog", "nito("), concat!(".data_store_", "identifier(")] {
            assert!(!shell.contains(word), "{word}");
        }
    }
    #[test]
    fn a_copy_under_test_is_never_taken_for_the_real_client() {
        let real = "org.example.desktop";
        assert_eq!(selftest_identifier(real, None), "org.example.desktop.selftest");
        assert_eq!(selftest_identifier(real, Some("")), "org.example.desktop.selftest");
        assert_eq!(selftest_identifier(real, Some("run2")), "org.example.desktop.selftest.run2");
        assert_eq!(selftest_identifier(real, Some("a b/../c\\d")), "org.example.desktop.selftest.abcd");
        assert_eq!(selftest_identifier(real, Some(&"x".repeat(80))).len(), real.len() + ".selftest.".len() + 24);
        for instance in [None, Some("1"), Some("%%")] {
            assert_ne!(selftest_identifier(real, instance), real);
        }
    }
}
