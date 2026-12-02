use std::{collections::HashMap, sync::{OnceLock, atomic::{AtomicBool, Ordering}}};

static CHINESE: AtomicBool = AtomicBool::new(cfg!(test));
pub fn language() -> &'static str {
    if CHINESE.load(Ordering::Relaxed) { "zh-CN" } else { "en" }
}
pub fn select(language: &str) {
    CHINESE.store(language == "zh-CN", Ordering::Relaxed);
}
pub fn system() -> &'static str {
    #[cfg(windows)]
    let chinese = {
        #[link(name = "kernel32")]
        extern "system" { fn GetUserDefaultUILanguage() -> u16; }
        (unsafe { GetUserDefaultUILanguage() } & 0x3ff) == 4
    };
    #[cfg(target_os = "macos")]
    let chinese = std::process::Command::new("/usr/bin/defaults").args(["read", "-g", "AppleLanguages"])
        .output().ok().and_then(|o| String::from_utf8(o.stdout).ok())
        .and_then(|s| s.lines().nth(1).map(|line| line.trim().trim_start_matches('"').starts_with("zh"))).unwrap_or(false);
    #[cfg(not(any(windows, target_os = "macos")))]
    let chinese = std::env::var("LANG").unwrap_or_default().starts_with("zh");
    if chinese { "zh-CN" } else { "en" }
}
pub fn t(id: &str) -> &'static str {
    text(language(), id)
}

pub fn text(language: &str, id: &str) -> &'static str {
    type Catalog = HashMap<String, String>;
    static EN: OnceLock<Catalog> = OnceLock::new();
    static ZH: OnceLock<Catalog> = OnceLock::new();
    let (cell, json) = if language == "en" { (&EN, include_str!("../../src/locales/en.json")) }
        else { (&ZH, include_str!("../../src/locales/zh-CN.json")) };
    &cell.get_or_init(|| serde_json::from_str(json).expect("valid language catalog"))[id]
}

/// Substitute once so braces inside a message or a handoff note stay literal.
pub fn render(id: &str, args: &[(&str, &dyn std::fmt::Display)]) -> String {
    let mut out = String::new();
    let mut rest = t(id);
    while let Some((prefix, token)) = rest.split_once('{') {
        let (name, suffix) = token.split_once('}').expect("catalog placeholder");
        let value = args.iter().find(|(key, _)| *key == name).expect("message argument");
        out.push_str(prefix);
        out.push_str(&value.1.to_string());
        rest = suffix;
    }
    out.push_str(rest);
    out
}
