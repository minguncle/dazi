pub const ACCENTS: [&str; 5] = ["blue", "teal", "violet", "olive", "graphite"];
pub const DEFAULT_ACCENT: &str = "blue";
// Accept previously stored style identifiers, all rendered with the same artwork.
const LEGACY_ICONS: [&str; 4] = ["pill", "note", "box", "crystal"];
pub const DEFAULT_ICON: &str = "pill";

pub fn is_accent(value: &str) -> bool { ACCENTS.contains(&value) }

/// The preset as kept in the settings; an unknown word (an older or a broken file) is the default.
pub fn accent_or_default(value: &str) -> &'static str {
    ACCENTS.iter().copied().find(|a| *a == value).unwrap_or(DEFAULT_ACCENT)
}

pub fn is_icon(value: &str) -> bool { LEGACY_ICONS.contains(&value) }

pub fn icon_or_default(_: &str) -> &'static str { DEFAULT_ICON }

/// What the shell's setting becomes when the page says which preset it shows: another known preset is taken over,
/// the same one again changes nothing, anything else is refused.
pub fn accent_after_report(current: &str, reported: &str) -> Result<Option<&'static str>, &'static str> {
    let Some(reported) = ACCENTS.iter().copied().find(|a| *a == reported) else { return Err(crate::i18n::t("theme.invalidAccent")) };
    Ok((accent_or_default(current) != reported).then_some(reported))
}

/// Window and Dock icons use the same artwork as the title bar.
pub fn app_icon(_icon: &str, accent: &str, dark: bool) -> &'static [u8] {
    macro_rules! variant {
        ($accent:literal) => {
            if dark { include_bytes!(concat!("../../src/brand/marks/pill-", $accent, "-dark.png")) }
            else { include_bytes!(concat!("../../src/brand/marks/pill-", $accent, "-light.png")) }
        }
    }
    match accent_or_default(accent) {
        "teal" => variant!("teal"),
        "violet" => variant!("violet"),
        "olive" => variant!("olive"),
        "graphite" => variant!("graphite"),
        _ => variant!("blue"),
    }
}

pub fn tray_icon(_icon: &str, on_dark_bar: bool) -> &'static [u8] {
    if on_dark_bar { include_bytes!("../icons/tray/white.png") }
    else { include_bytes!("../icons/tray/ink.png") }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accent_reports_are_checked_and_repeats_change_nothing() {
        for bad in ["", "Blue", "red", "#2F6FF2", "blue "] { assert!(accent_after_report("blue", bad).is_err(), "{bad}") }
        assert_eq!(accent_after_report("blue", "violet"), Ok(Some("violet")));
        assert_eq!(accent_after_report("violet", "violet"), Ok(None));
        // An unknown word in the settings counts as the default.
        assert_eq!(accent_after_report("x", "blue"), Ok(None));
        assert_eq!(accent_after_report("", "teal"), Ok(Some("teal")));
    }

    #[test]
    fn every_preset_has_its_icons() {
        use std::collections::HashSet;
        let mut pictures = HashSet::new();
        for accent in ACCENTS {
            for dark in [false, true] {
                let png = app_icon(DEFAULT_ICON, accent, dark);
                assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
                assert!(pictures.insert(png));
                for legacy in LEGACY_ICONS {
                    assert_eq!(icon_or_default(legacy), DEFAULT_ICON);
                    assert_eq!(app_icon(legacy, accent, dark), png);
                }
            }
        }
        assert_ne!(tray_icon(DEFAULT_ICON, true), tray_icon(DEFAULT_ICON, false));
    }
}
