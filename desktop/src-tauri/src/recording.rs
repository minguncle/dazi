use super::*;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct State {
    id: String,
    phase: String,
    elapsed_ms: u64,
    level: f64,
    quiet_minutes: u32,
    title: String,
    error: String,
}

impl Default for State {
    fn default() -> Self {
        Self { id: String::new(), phase: "idle".into(), elapsed_ms: 0, level: 0., quiet_minutes: 0, title: String::new(), error: String::new() }
    }
}

fn recording_id(id: Option<&str>) -> &str {
    id.filter(|s| s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')).unwrap_or_default()
}

impl State {
    pub(super) fn parse(v: &serde_json::Value) -> Result<Self, String> {
        let id = recording_id(v["id"].as_str()).to_owned();
        let phase = v["phase"].as_str().unwrap_or_default();
        match phase {
            "idle" => return Ok(Self { id, ..Self::default() }),
            "recording" | "quiet" | "sending" | "saved" | "failed" => (),
            _ => return Err(crate::i18n::t("rec.invalid").into()),
        }
        let number = |name: &str, max| v[name].as_f64().unwrap_or_default().clamp(0., max);
        let text = |name: &str| v[name].as_str().unwrap_or_default().chars().filter(|c| !c.is_control()).take(40).collect();
        Ok(Self {
            id,
            phase: phase.into(),
            elapsed_ms: number("elapsedMs", 86_400_000.) as u64,
            quiet_minutes: number("quietMinutes", 1440.) as u32,
            level: number("level", 1.),
            title: text("title"),
            error: text("error"),
        })
    }
}

pub(super) fn current(app: &AppHandle) -> Result<State, String> {
    app.state::<Mutex<State>>().lock().map(|s| s.clone()).map_err(|_| crate::i18n::t("rec.lock").into())
}

pub(super) fn active(app: &AppHandle) -> bool {
    current(app).is_ok_and(|s| s.phase != "idle")
}

pub(super) fn reset(app: &AppHandle) {
    if let Err(err) = set_recording_available(app, false) {
        eprintln!("[dazi-desktop] failed to unregister recording shortcut: {err}");
    }
    let _ = update(app, State::default());
}

pub(super) fn update(app: &AppHandle, next: State) -> Result<(), String> {
    let old = {
        let shared = app.state::<Mutex<State>>();
        let mut state = shared.lock().map_err(|_| crate::i18n::t("rec.lock"))?;
        if *state == next { return Ok(()); }
        std::mem::replace(&mut *state, next.clone())
    };
    if old.phase != next.phase {
        eprintln!("[dazi-desktop] recording phase: {}", next.phase);
        if (old.phase == "idle" || next.phase == "idle")
            && app.state::<SharedSettings>().lock().is_ok_and(|s| !s.island_enabled) {
            show_island(app, next.phase != "idle");
        }
    }
    if let Some(bar) = app.get_webview_window("island") {
        let literal = serde_json::to_string(&next).map_err(|_| crate::i18n::t("rec.invalid"))?
            .replace('<', "\\u003c").replace('\u{2028}', "\\u2028").replace('\u{2029}', "\\u2029");
        let _ = bar.eval(format!("window.__islandRecording&&window.__islandRecording({literal})"));
    }
    Ok(())
}

pub(super) fn island_action(action: &str) -> bool {
    matches!(action, "stop" | "discard" | "continue" | "retry" | "open")
}

fn command(action: &str, id: Option<&str>) -> serde_json::Value {
    if action == "toggle" {
        serde_json::json!({ "action": action })
    } else {
        serde_json::json!({ "action": action, "id": recording_id(id) })
    }
}

pub(super) fn send(app: &AppHandle, action: &str, id: Option<&str>) -> Result<(), String> {
    let view = app.get_webview("panel").ok_or(crate::i18n::t("rec.notLoaded"))?;
    ensure_panel(&view)?;

    let literal = command(action, id);
    view.eval(format!("window.__zhiyuanShell&&window.__zhiyuanShell.recordingCommand&&window.__zhiyuanShell.recordingCommand({literal})"))
        .map_err(|_| crate::i18n::t("rec.notify").into())
}

pub(super) fn microphone_allowed(server: &url::Url, request: &str, page: &str, main: bool) -> bool {
    let (Ok(request), Ok(page)) = (url::Url::parse(request), url::Url::parse(page)) else { return false };
    main && panel::same_server(server, &request) && panel::same_server(server, &page) && request.origin() == page.origin()
}

#[cfg(windows)]
pub(super) fn install_permissions(panel: &Webview) {
    use webview2_com::{Microsoft::Web::WebView2::Win32::*, *};
    use std::{cell::Cell, rc::Rc};
    let app = panel.app_handle().clone();
    // Install once per controller, before any panel scripts. No TrySuspend or low memory
    // target on hide: the live audio stream belongs to this webview even in the tray.
    let _ = panel.with_webview(move |platform| unsafe {
        let Ok(core) = platform.controller().CoreWebView2() else { return };
        let mut token = 0;
        let _ = core.add_ProcessFailed(&ProcessFailedEventHandler::create(Box::new(move |_, args| {
            if let Some(args) = args {
                let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                args.ProcessFailedKind(&mut kind)?;
                if matches!(kind, COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED | COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED) {
                    reset(&app);
                    set_panel_settings(&app, false);
                }
            }
            Ok(())
        })), &mut token);

        // Frame3 receives requests from descendants before the webview. Keep their
        // default decision and prevent bubbling, even for a same-origin iframe.
        let Ok(frames) = core.cast::<ICoreWebView2_4>() else { return };
        let safe = Rc::new(Cell::new(true));
        let guard = safe.clone();
        let frame_created = FrameCreatedEventHandler::create(Box::new(move |_, args| {
            let Some(frame) = args.and_then(|a| a.Frame().ok()).and_then(|f| f.cast::<ICoreWebView2Frame3>().ok()) else {
                guard.set(false);
                return Ok(());
            };
            let handler = FramePermissionRequestedEventHandler::create(Box::new(|_, args| {
                if let Some(args) = args {
                    let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                    args.PermissionKind(&mut kind)?;
                    if kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE { args.SetHandled(true)?; }
                }
                Ok(())
            }));
            if frame.add_PermissionRequested(&handler, &mut 0).is_err() { guard.set(false); }
            Ok(())
        }));
        if frames.add_FrameCreated(&frame_created, &mut token).is_err() { return; }
        let handler = PermissionRequestedEventHandler::create(Box::new(move |sender, args| {
            let (Some(sender), Some(args)) = (sender, args) else { return Ok(()) };
            let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
            args.PermissionKind(&mut kind)?;
            if kind != COREWEBVIEW2_PERMISSION_KIND_MICROPHONE || !safe.get() { return Ok(()); }
            let Ok(args) = args.cast::<ICoreWebView2PermissionRequestedEventArgs3>() else { return Ok(()) };
            let mut uri = windows_core::PWSTR::null();
            args.Uri(&mut uri)?;
            let request = take_pwstr(uri);
            let mut source = windows_core::PWSTR::null();
            sender.Source(&mut source)?;
            if microphone_allowed(panel_url(), &request, &take_pwstr(source), true) {
                args.SetSavesInProfile(false)?;
                args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
            }
            Ok(())
        }));
        let _ = core.add_PermissionRequested(&handler, &mut token);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn phases_and_bounds() {
        for phase in ["idle", "recording", "quiet", "sending", "saved", "failed"] {
            assert_eq!(State::parse(&json!({"phase":phase})).unwrap().phase, phase);
        }
        for invalid in [json!(null), json!({}), json!({"phase":"done"}), json!({"phase":1})] {
            assert!(State::parse(&invalid).is_err());
        }
        let state = State::parse(&json!({"phase":"quiet", "level":2, "elapsedMs":1e15,
            "quietMinutes":-5, "title":"\n会议".repeat(30), "error":"出\0错\t\r"})).unwrap();
        assert_eq!(state.level, 1.);
        assert_eq!(state.elapsed_ms, 86_400_000);
        assert_eq!(state.quiet_minutes, 0);
        assert_eq!(state.title, "会议".repeat(20));
        assert_eq!(state.error, "出错");
        assert_eq!(State::parse(&json!({"phase":"idle","title":"private"})).unwrap(), State::default());
        let state = State::parse(&json!({"phase":"recording","level":-1,"elapsedMs":-2,"quietMinutes":1e15})).unwrap();
        assert_eq!(serde_json::to_value(state).unwrap(), json!({"id":"","phase":"recording","level":0.0,"elapsedMs":0,"quietMinutes":1440,"title":"","error":""}));
    }

    #[test]
    fn recording_ids_survive_state_and_actions_without_truncation() {
        let id = "Az0-".repeat(16);
        let state = State::parse(&json!({"phase":"quiet","id":id})).unwrap();
        assert_eq!(serde_json::to_value(state).unwrap()["id"], id);
        assert_eq!(command("stop", Some(&id)), json!({"action":"stop","id":id}));
        assert_eq!(command("toggle", Some(&id)), json!({"action":"toggle"}));
        assert_eq!(command("retry", None), json!({"action":"retry","id":""}));
        for bad in [json!(null), json!(42), json!("a_b"), json!("录音"), json!("a b"), json!("x".repeat(65))] {
            assert_eq!(State::parse(&json!({"phase":"saved","id":bad})).unwrap().id, "");
            assert_eq!(command("open", bad.as_str())["id"], "");
        }
    }

    #[test]
    fn only_shortcut_may_toggle() {
        for action in ["stop", "discard", "continue", "retry", "open"] { assert!(island_action(action)); }
        for action in ["toggle", "start", "", "open ", "STOP"] { assert!(!island_action(action)); }
    }

    #[test]
    fn shortcut_status_only_flags_a_failed_registration() {
        for available in [false, true] {
            for registered in [false, true] {
                assert!(record_shortcut_ok(available, "", registered));
                assert_eq!(record_shortcut_ok(available, "Ctrl+Alt+R", registered), !available || registered);
            }
        }
    }

    #[test]
    fn inactive_recording_does_not_reserve_the_window_shortcut() {
        let mut settings = Settings::default();
        let key = settings.record_shortcut.parse::<Shortcut>().unwrap();
        let alias = key.to_string();
        assert_eq!(shortcut_change(&settings, false, &alias, false).unwrap().1, Some(key));
        settings.shortcut = alias;
        assert!(shortcut_change(&settings, true, &settings.record_shortcut, true).is_err());
        assert!(!record_shortcut_ok(true, &settings.record_shortcut, false));
        assert_eq!(settings.shortcut.parse::<Shortcut>().unwrap(), key);
        assert!(shortcut_change(&settings, false, "Alt+K", true).is_ok());
    }

    #[test]
    fn shortcut_changes_are_independent_and_match_parsed_keys() {
        let old: Settings = serde_json::from_str(r#"{"shortcut":"Ctrl+K"}"#).unwrap();
        assert_eq!(old.record_shortcut, if cfg!(target_os = "macos") { "Cmd+Alt+R" } else { "Ctrl+Alt+R" });
        let main = old.shortcut.parse::<Shortcut>().unwrap();
        let record = old.record_shortcut.parse::<Shortcut>().unwrap();
        assert!(shortcut_change(&old, true, "Control+KeyK", true).is_err());
        assert!(shortcut_change(&old, false, &record.to_string(), true).is_err());
        assert!(shortcut_change(&old, true, "Shift+R", true).is_err());
        assert!(shortcut_change(&old, false, "", true).is_err());
        assert_eq!(shortcut_change(&old, true, "", true).unwrap(), (Some(record), None));
        let new = "Alt+R".parse::<Shortcut>().unwrap();
        assert_eq!(shortcut_change(&old, false, "Alt+R", true).unwrap(), (Some(main), Some(new)));
        assert_eq!(shortcut_change(&old, true, "Alt+R", true).unwrap(), (Some(record), Some(new)));
        let disabled: Settings = serde_json::from_str(r#"{"record_shortcut":""}"#).unwrap();
        assert!(disabled.record_shortcut.is_empty());
    }

    #[test]
    fn microphone_requires_the_same_trusted_top_origin() {
        for origin in ["https://dazi.example.org", "https://dazi-test.example.org"] {
            let server = url::Url::parse(origin).unwrap();
            let page = format!("{origin}/app");
            assert!(microphone_allowed(&server, origin, &page, true));
            assert!(!microphone_allowed(&server, origin, &page, false));
            for bad in ["http://dazi.example.org", "https://dazi.example.org.invalid",
                "https://dazi.example.org:444", "https://login.example.net", "about:blank"] {
                assert!(!microphone_allowed(&server, bad, &page, true));
                assert!(!microphone_allowed(&server, origin, bad, true));
                assert!(!microphone_allowed(&server, bad, bad, true));
            }
        }
        assert!(!microphone_allowed(&url::Url::parse("https://dazi.example.org").unwrap(), "https://dazi.example.org", "https://dazi-test.example.org", true));
    }
}
