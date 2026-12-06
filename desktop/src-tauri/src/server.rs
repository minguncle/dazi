use super::{
    data_dir, forget_everything, panel, panel_url, AppHandle, Manager, Webview, WebviewUrl,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
};
use url::Url;

pub static SWITCHING: AtomicBool = AtomicBool::new(false);

#[derive(Serialize, Deserialize)]
struct Server {
    origin: String,
}

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(data_dir(app)
        .ok_or(crate::i18n::t("settings.noDirectory"))?
        .join("server.json"))
}

fn parse(app: &AppHandle, address: &str) -> Result<Url, String> {
    let origin = panel::server_origin(address)?;
    if origin.scheme() == "http" && !cfg!(debug_assertions) {
        return Err(crate::i18n::t("server.releaseHttps").into());
    }
    if app
        .config()
        .build
        .dev_url
        .as_ref()
        .is_some_and(|url| url.origin() == origin.origin())
    {
        return Err(crate::i18n::t("server.devOrigin").into());
    }
    Ok(origin)
}

pub fn load(app: &AppHandle) -> Option<Url> {
    let value: Server = serde_json::from_slice(&fs::read(path(app).ok()?).ok()?).ok()?;
    parse(app, &value.origin).ok()
}

fn instance_key(url: &Url) -> PathBuf {
    // Reversible encoding cannot collide, including on case-insensitive filesystems.
    let text: String = url
        .origin()
        .ascii_serialization()
        .bytes()
        .map(|b| format!("{b:02x}"))
        .collect();
    let mut key = PathBuf::from("instances");
    for chunk in text.as_bytes().chunks(64) {
        key.push(std::str::from_utf8(chunk).expect("hex"));
    }
    key.join("data")
}

pub fn instance(app: &AppHandle) -> Option<PathBuf> {
    panel_url().host_str()?;
    instance_folder(&data_dir(app)?, panel_url())
}

/// The instance folder under the client's data folder, absolute (a data folder given relative, as
/// `DAZI_DESKTOP_DATA_DIR` may be, is taken against the client's own working folder): every agent is handed it as its
/// home, in a working folder of its own, and the folder the client checks is the one it hands on.
fn instance_folder(data: &std::path::Path, url: &Url) -> Option<PathBuf> {
    std::path::absolute(data.join(instance_key(url))).ok()
}

fn origin_pattern(url: &Url) -> String {
    // Colons inside an IPv6 literal are URLPattern syntax unless escaped.
    let host = url
        .host_str()
        .expect("configured HTTP origin")
        .replace(':', r"\:");
    let port = url
        .port()
        .map(|port| format!(":{port}"))
        .unwrap_or_default();
    format!("{}://{host}{port}/*", url.scheme())
}

pub fn capability(url: &Url) -> String {
    let mut acl: serde_json::Value =
        serde_json::from_str(include_str!("../panel-capability.json")).expect("panel permissions");
    acl["remote"]["urls"] = serde_json::json!([origin_pattern(url)]);
    acl.to_string()
}

pub fn show(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window("server") {
        window.show()?;
        return window.set_focus();
    }
    let dev = app.config().build.dev_url.clone();
    tauri::WebviewWindowBuilder::new(app, "server", WebviewUrl::App("server.html".into()))
        .title(crate::i18n::t("server.title"))
        .inner_size(480., 340.)
        .center()
        .on_navigation(move |url| {
            url.path() == "/server.html"
                && ((matches!(url.scheme(), "http" | "https")
                    && url.host_str() == Some("tauri.localhost")
                    && url.port().is_none())
                    || (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
                    || (cfg!(debug_assertions)
                        && dev
                            .as_ref()
                            .is_some_and(|local| url.origin() == local.origin())))
        })
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .build()?;
    #[cfg(windows)]
    super::initialize_window_appearance(app, "server");
    Ok(())
}

#[tauri::command]
pub async fn open_server_settings(webview: Webview, app: AppHandle) -> Result<(), String> {
    super::ensure_chrome(&webview)?;
    show(&app).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn current_server(webview: Webview) -> Result<String, String> {
    if webview.label() != "server" {
        return Err(crate::i18n::t("security.settings").into());
    }
    Ok(if panel_url().host_str().is_none() {
        String::new()
    } else {
        panel_url().origin().ascii_serialization()
    })
}

#[tauri::command]
pub async fn switch_server(
    webview: Webview,
    app: AppHandle,
    address: String,
) -> Result<(), String> {
    current_server(webview)?;
    let url = parse(&app, &address)?;
    if SWITCHING.swap(true, Ordering::SeqCst) {
        return Err(crate::i18n::t("server.switching").into());
    }
    let result: Result<(), String> = async {
        let file = path(&app)?;
        let temp = file.with_extension("new");
        fs::create_dir_all(file.parent().expect("config dir")).map_err(|e| e.to_string())?;
        fs::write(
            &temp,
            serde_json::to_vec(&Server {
                origin: url.origin().ascii_serialization(),
            })
            .unwrap(),
        )
        .map_err(|e| e.to_string())?;
        super::SIGN_IN_TURN.fetch_add(1, Ordering::SeqCst);
        forget_everything(&app, true).await?;
        fs::rename(temp, file).map_err(|e| e.to_string())?;
        app.restart()
    }
    .await;
    SWITCHING.store(false, Ordering::SeqCst);
    if result.is_err() {
        if let Some(view) = app.get_webview("panel") {
            let _ = view.navigate(panel_url().clone());
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn instances_and_remote_permissions_follow_the_exact_origin() {
        let base = panel::server_origin("https://example.org:444/client").unwrap();
        assert_eq!(
            instance_key(&base),
            instance_key(&base.join("/app").unwrap())
        );
        assert_ne!(
            instance_key(&base),
            instance_key(&Url::parse("https://example.org").unwrap())
        );
        let acl: serde_json::Value = serde_json::from_str(&capability(&base)).unwrap();
        assert_eq!(acl["local"], false);
        assert_eq!(acl["webviews"], serde_json::json!(["panel"]));
        assert_eq!(
            acl["remote"]["urls"],
            serde_json::json!(["https://example.org:444/*"])
        );
        for origin in [
            "https://example.org",
            "https://example.org:444",
            "http://localhost:5050",
            "https://[::1]:444",
        ] {
            let u = panel::server_origin(origin).unwrap();
            let actual: tauri::utils::acl::RemoteUrlPattern = origin_pattern(&u)
                .parse()
                .unwrap_or_else(|e| panic!("invalid pattern for {origin}: {e}"));
            assert!(
                actual.test(&u.join("/app?x=1#section").unwrap()),
                "{origin}"
            );
            let mut other = u.clone();
            other.set_port(Some(555)).unwrap();
            assert!(!actual.test(&other), "{origin} accepted another port");
            assert!(!actual.test(&Url::parse("https://login.example.org").unwrap()));
        }
        assert!(acl["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .all(|v| v.as_str().unwrap().starts_with("allow-panel-")));
    }
    #[test]
    fn the_instance_folder_is_absolute() {
        let base = panel::server_origin("https://example.org:444").unwrap();
        let here = std::env::current_dir().unwrap();
        let relative = instance_folder(std::path::Path::new("data-dir"), &base).unwrap();
        assert!(relative.is_absolute());
        assert_eq!(relative, here.join("data-dir").join(instance_key(&base)));
        let absolute = here.join("elsewhere");
        assert_eq!(instance_folder(&absolute, &base).unwrap(), absolute.join(instance_key(&base)));
    }
}
