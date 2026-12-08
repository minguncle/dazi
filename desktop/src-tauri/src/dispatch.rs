use crate::wake::{
    duty_permission_args, duty_settings, is_message_id, DutyRules,
    SKIP_GIT,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashSet},
    fmt, fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

pub const DISPATCH_CODEX_ENABLED: bool = false;
pub const DISPATCH_ACTIVE_MAX: usize = 8;
pub const DISPATCH_IDLE_SECS: f64 = 3600.0;
pub const WIDE_CONFIRM_FILE: &str = "dispatch-wide-confirm.json";
pub const WIDE_CONFIRM_SECS: f64 = 24.0 * 3600.0;
pub const DELIVERED_FILE: &str = "dispatched.json";
pub const DELIVERED_KEEP_SECS: f64 = 7.0 * 86400.0;

pub fn item_message(item_id: &str) -> String {
    format!("处理搭子值守事项 {item_id}")
}

pub fn item_id_ok(id: &str) -> bool {
    (8..=64).contains(&id.len())
        && id.as_bytes()[0].is_ascii_hexdigit()
        && id.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-')
}

pub fn item_key_ok(key: &str) -> bool {
    key.len() == 64
        && key
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

pub fn thread_key_ok(key: &str) -> bool {
    let Some((kind, tail)) = key.split_once(':') else {
        return false;
    };
    matches!(kind, "dm" | "group" | "task")
        && (1..=200).contains(&tail.len())
        && tail
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b":_-".contains(&c))
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DispatchItem {
    #[serde(default)]
    pub original_id: Option<String>,
    #[serde(default)]
    pub origin_session: Option<String>,
    pub item_id: String,
    pub item_key: String,
    pub thread_key: String,
    pub message_id: Option<String>,
    pub agent: String,
    pub from: Option<String>,
    pub preview: Option<String>,
}

impl fmt::Debug for DispatchItem {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DispatchItem")
            .field("item_id", &self.item_id)
            .field("item_key", &"<钥匙>")
            .field("thread_key", &self.thread_key)
            .field("message_id", &self.message_id)
            .field("agent", &self.agent)
            .field("from", &self.from)
            .field("preview", &self.preview)
            .finish()
    }
}

pub fn check_item(item: &DispatchItem) -> Result<(), &'static str> {
    if !DISPATCH_CODEX_ENABLED && item.agent == "codex" {
        return Err("codex_off");
    }
    if !matches!(item.agent.as_str(), "claude" | "codex") {
        return Err("unsupported");
    }
    if !item_id_ok(&item.item_id)
        || !item_key_ok(&item.item_key)
        || !thread_key_ok(&item.thread_key)
        || item
            .message_id
            .as_deref()
            .is_some_and(|id| !is_message_id(id))
    {
        return Err("bad_input");
    }
    Ok(())
}

pub fn origin_cwd(path: &Path, user: &Path) -> Option<PathBuf> {
    if !path.is_absolute() || path.components().any(|part| part == std::path::Component::ParentDir) {
        return None;
    }
    let user = user.canonicalize().ok()?;
    let cwd = path.canonicalize().ok()?;
    (cwd.starts_with(user) && cwd.is_dir()).then_some(cwd)
}

/// Only a message sent by this signed-in user on this computer can reopen a conversation.
pub fn sent_origin_dir(home: &Path, user: &Path, original_id: &str, session: &str) -> Option<PathBuf> {
    if !is_message_id(original_id) || !is_message_id(session) { return None }
    let file = home.join("sent-origins").join(format!("{original_id}.json"));
    let record: Value = serde_json::from_slice(&fs::read(file).ok()?).ok()?;
    let saved = fs::read_to_string(home.join("credentials.json")).ok()?;
    let signed_in: Value = serde_json::from_str(saved.trim_start_matches('\u{feff}')).ok()?;
    let uid = signed_in["user"]["id"].as_str()?;
    let platform = signed_in["platformApiBaseUrl"].as_str()?;
    if record["platform"].as_str() != Some(platform) { return None }
    if record["user"].as_str() != Some(uid) || record["session"].as_str() != Some(session) { return None }
    origin_cwd(Path::new(record["cwd"].as_str()?), user)
}

pub fn pick_agent(
    routed: Option<&str>,
    preferred: &str,
    has_claude: bool,
    has_codex: bool,
) -> Result<&'static str, &'static str> {
    routed
        .into_iter()
        .chain([preferred, "codex", "claude"])
        .find_map(|agent| match agent {
            "claude" if has_claude => Some("claude"),
            "codex" if has_codex => Some("codex"),
            _ => None,
        })
        .ok_or("not_found")
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum How {
    Resumed,
    New,
    Queued,
    Already,
    Unsure,
}

#[derive(Serialize, Debug, Clone, Default, PartialEq, Eq)]
pub struct DispatchResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub how: Option<How>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub reason: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub message: String,
}

impl DispatchResult {
    pub fn refused(reason: &str, agent: Option<&str>) -> Self {
        let message = match reason {
            "not_found" => crate::i18n::t("dispatch.not_found").into(),
            "unsupported" => crate::i18n::t("dispatch.unsupported").into(),
            "codex_off" => crate::i18n::t("dispatch.codex_off").into(),
            "bad_key" => crate::i18n::t("dispatch.bad_key").into(),
            "settled" => crate::i18n::t("dispatch.settled").into(),
            "dispatch_off" => crate::i18n::t("dispatch.dispatch_off").into(),
            "mismatch" => crate::i18n::t("dispatch.mismatch").into(),
            "claimed" => crate::i18n::t("dispatch.claimed").into(),
            "bad_input" => crate::i18n::t("dispatch.bad_input").into(),
            "dry_run" => crate::i18n::t("dispatch.dry_run").into(),
            "wide_allow_unconfirmed" => {
                crate::i18n::t("dispatch.wide_allow_unconfirmed").into()
            }
            "wide_allow" => {
                crate::i18n::t("dispatch.wide_allow").into()
            }
            "old_skill" => crate::i18n::t("dispatch.old_skill").into(),
            "not_signed_in" => {
                crate::i18n::t("dispatch.not_signed_in").into()
            }
            _ => {
                let name = match agent {
                    Some("claude") => "Claude",
                    Some("codex") => "Codex",
                    _ => "AI",
                };
                crate::i18n::render("dispatch.failed", &[("name", &name)])
            }
        };
        Self {
            ok: false,
            agent: agent.map(str::to_owned),
            how: None,
            reason: reason.into(),
            message,
        }
    }

    pub fn done(agent: &str, how: How) -> Self {
        Self {
            how: Some(how),
            ..Self::picked(agent)
        }
    }

    pub fn queued_full(agent: &str) -> Self {
        Self {
            message: crate::i18n::t("dispatch.queued").into(),
            ..Self::done(agent, How::Queued)
        }
    }

    pub fn picked(agent: &str) -> Self {
        Self {
            ok: true,
            agent: Some(agent.into()),
            how: None,
            reason: String::new(),
            message: String::new(),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Route {
    pub agent: String,
    pub session: String,
    pub cwd: PathBuf,
    pub name: String,
    pub last_at: f64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub owner: String,
    // New routes store the full ID verified against Claude’s listing. Old routes must still be checked.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub fixed_session_id: bool,
}

pub type RouteMap = BTreeMap<String, Route>;
pub const ROUTE_MAP_FILE: &str = "route-map.json";
pub const ROUTE_MAP_MAX: usize = 200;
pub const ROUTE_IDLE_SECS: f64 = 3.0 * 86400.0;

#[derive(Deserialize)]
struct SignedInUser {
    user: Option<Value>,
}

pub fn signed_in_owner(home: &Path) -> Option<String> {
    let text = fs::read_to_string(home.join("credentials.json")).ok()?;
    let SignedInUser { user } = serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
    let user = serde_json::to_vec(&user?).ok()?;
    Some(format!("{:016x}", fnv1a(&user)))
}

pub fn claude_skill_supports_dispatch(vault: &Path) -> io::Result<bool> {
    fs::read_to_string(vault).map(|text| text.contains("DAZI_DUTY_ITEM_KEY"))
}

fn read_object<T: serde::de::DeserializeOwned>(file: &Path) -> BTreeMap<String, T> {
    fs::read(file)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

pub fn read_route_map(path: &Path) -> RouteMap {
    read_object::<Value>(path)
        .into_iter()
        .filter_map(|(key, value)| {
            let route: Route = serde_json::from_value(value).ok()?;
            (thread_key_ok(&key)
                && matches!(route.agent.as_str(), "claude" | "codex")
                && is_message_id(&route.session))
            .then_some((key, route))
        })
        .collect()
}

// The temporary file is beside the destination so replacement stays on the same filesystem.
fn write_json(path: &Path, value: &impl Serialize) -> io::Result<()> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(parent)?;
    let bytes = serde_json::to_vec(value)?;
    let mut nonce = [0; 8];
    getrandom::getrandom(&mut nonce).map_err(|e| io::Error::other(e.to_string()))?;
    let temp = parent.join(format!(
        ".duty-write-{:016x}.tmp",
        u64::from_ne_bytes(nonce)
    ));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temp)?;
    let wrote = file.write_all(&bytes);
    drop(file);
    let result = wrote.and_then(|()| fs::rename(&temp, path));
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

pub fn write_route_map(path: &Path, map: &RouteMap) -> io::Result<()> {
    write_json(path, map)
}

pub fn remember(
    map: &mut RouteMap,
    thread_key: &str,
    mut route: Route,
    now: f64,
) -> Vec<(String, Route)> {
    route.last_at = now;
    map.insert(thread_key.into(), route);
    let mut ordered: Vec<_> = map
        .iter()
        .map(|(key, route)| (key.clone(), route.last_at))
        .collect();
    ordered.sort_by(|a, b| a.1.total_cmp(&b.1));
    let count = ordered
        .iter()
        .take_while(|(_, at)| now - at > ROUTE_IDLE_SECS)
        .count()
        .max(map.len().saturating_sub(ROUTE_MAP_MAX));
    ordered
        .into_iter()
        .take(count)
        .filter_map(|(key, _)| map.remove_entry(&key))
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Liveness {
    Busy,
    Idle { short_id: String },
    Stopped,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    Resume,
    ResumeAfterStop(String),
    New,
    Queue,
}

pub fn decide(route: Option<&Route>, agent: &str, live: &Liveness) -> Decision {
    if !route.is_some_and(|r| r.agent == agent) {
        return Decision::New;
    }
    match live {
        Liveness::Busy => Decision::Queue,
        Liveness::Unknown => Decision::New,
        Liveness::Idle { short_id } => Decision::ResumeAfterStop(short_id.clone()),
        Liveness::Stopped => Decision::Resume,
    }
}

fn claude_agents(json: &str) -> Option<Vec<Value>> {
    let mut agents: Vec<Value> = serde_json::from_str(json).ok()?;
    agents.retain(|agent| agent["sessionId"].as_str().is_some_and(is_message_id));
    Some(agents)
}

fn claude_short_id(id: &str) -> bool {
    id.len() == 8 && id.bytes().all(|c| c.is_ascii_hexdigit())
}

pub fn claude_liveness(agents_json: Option<&str>, session: &str) -> Liveness {
    let Some(agents) = agents_json.and_then(claude_agents) else {
        return Liveness::Unknown;
    };
    listed_liveness(&agents, session)
}

fn claude_agent_status(agent: &Value) -> Option<&str> {
    match agent["state"].as_str() {
        Some("done" | "idle") => Some("idle"),
        Some("stopped") => None,
        _ => agent.get("status").map(|status| status.as_str().unwrap_or("busy"))
            .or_else(|| agent["state"].as_str().map(|_| "busy")),
    }
}

fn listed_liveness(agents: &[Value], session: &str) -> Liveness {
    let Some(agent) = agents
        .iter()
        .find(|agent| agent["sessionId"].as_str() == Some(session))
    else {
        return Liveness::Stopped;
    };
    match claude_agent_status(agent) {
        None => Liveness::Stopped,
        Some("busy") => Liveness::Busy,
        Some("idle") => agent["id"]
            .as_str()
            .filter(|id| claude_short_id(id) && session.get(..8) == Some(*id))
            .filter(|id| {
                !agents.iter().any(|other| {
                    other["id"].as_str() == Some(*id)
                        && other["sessionId"].as_str() != Some(session)
                })
            })
            .map_or(Liveness::Busy, |id| Liveness::Idle {
                short_id: id.into(),
            }),
        _ => Liveness::Busy,
    }
}

pub fn retain_running_echoes(sessions: &mut HashSet<String>, agents_json: &str) {
    let Some(agents) = claude_agents(agents_json) else { return };
    sessions.retain(|session| agents.iter().any(|agent| {
        agent["sessionId"].as_str() == Some(session)
            && claude_agent_status(agent).is_some_and(|status| status != "idle")
    }));
}

pub fn active_sessions(map: &RouteMap, agents_json: &str) -> Option<usize> {
    let agents = claude_agents(agents_json)?;
    let mapped: HashSet<_> = map
        .values()
        .filter(|route| route.agent == "claude")
        .map(|route| route.session.as_str())
        .collect();
    let active = agents
        .iter()
        // 办完还开着的（idle）不占名额：它们要等空闲满时限才回收，算进去会让新事项白等。
        .filter(|agent| claude_agent_status(agent).is_some_and(|status| status != "idle"))
        .filter_map(|agent| agent["sessionId"].as_str())
        .filter(|session| mapped.contains(session))
        .collect::<HashSet<_>>()
        .len();
    Some(active)
}

pub fn idle_to_reclaim(
    map: &RouteMap,
    agents_json: &str,
    now: f64,
) -> Vec<(String, Option<String>)> {
    let Some(agents) = claude_agents(agents_json) else {
        return Vec::new();
    };
    map.iter()
        .filter(|(_, route)| route.agent == "claude" && now - route.last_at > DISPATCH_IDLE_SECS)
        .filter_map(|(key, route)| {
            let short_id = match listed_liveness(&agents, &route.session) {
                Liveness::Idle { short_id } => Some(short_id),
                Liveness::Stopped => None,
                Liveness::Busy | Liveness::Unknown => return None,
            };
            Some((key.clone(), short_id))
        })
        .collect()
}

pub fn backgrounded_short_id(output: &str) -> Option<&str> {
    output.lines().find_map(|line| {
        let (label, rest) = line.trim().split_once('·')?;
        if label.trim() != "backgrounded" {
            return None;
        }
        let id = rest.split('·').next()?.trim();
        claude_short_id(id).then_some(id)
    })
}

pub fn claude_session_for_short_id(json: &str, short_id: &str) -> Option<String> {
    if !claude_short_id(short_id) {
        return None;
    }
    let agents = claude_agents(json)?;
    let mut matching = agents.iter()
        .filter(|agent| agent["id"].as_str() == Some(short_id))
        .filter_map(|agent| agent["sessionId"].as_str());
    let full = matching.next()?;
    (full.starts_with(short_id) && matching.all(|other| other == full)).then(|| full.to_owned())
}

/// Claude exited with an error without printing that it backgrounded anything: nothing was started.
pub fn claude_refused(code: Option<i32>, output: &str) -> bool {
    code.is_some_and(|code| code != 0) && !output.contains("backgrounded")
}

pub fn claude_route_listed(json: Option<&str>, session: &str) -> bool {
    json.and_then(claude_agents).is_some_and(|agents| {
        agents.iter().any(|agent| agent["sessionId"].as_str() == Some(session))
    })
}

#[derive(Debug, PartialEq, Eq)]
pub enum ResumeOutcome {
    Same,
    Copy(String),
    NotDelivered,
    Unsure,
}

pub fn claude_item_session_name(from: &str, item_id: &str) -> String {
    let from: String = from
        .chars()
        .filter(|c| c.is_alphanumeric() || matches!(c, '_' | '-'))
        .take(12)
        .collect();
    let from = if from.is_empty() { "同事" } else { &from };
    let short: String = item_id.chars().take(8).collect();
    format!("搭子·{from}·{short}")
}

pub const ITEM_SETTINGS_PREFIX: &str = "duty-item-";

fn fnv1a(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf29ce484222325u64, |hash, &byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3)
    })
}

pub fn item_settings_path(base_file: &Path, thread_key: &str) -> PathBuf {
    let hash = fnv1a(thread_key.as_bytes());
    base_file.with_file_name(format!("{ITEM_SETTINGS_PREFIX}{hash:016x}.json"))
}

pub fn owned_item_settings_path(base_file: &Path, owner: &str, thread_key: &str) -> PathBuf {
    if owner.is_empty() {
        item_settings_path(base_file, thread_key)
    } else {
        item_settings_path(base_file, &format!("{owner}|{thread_key}"))
    }
}

pub fn item_session_env(
    item_id: &str,
    item_key: &str,
    home: &Path,
) -> Option<BTreeMap<String, String>> {
    if !item_id_ok(item_id) || !item_key_ok(item_key) {
        return None;
    }
    let mut env = BTreeMap::from([
        ("CLAUDE_CODE_DISABLE_CLAUDE_MDS".into(), "1".into()),
        ("CLAUDE_CODE_DISABLE_AUTO_MEMORY".into(), "1".into()),
        ("DAZI_HOME".into(), home.to_str()?.into()),
        ("DAZI_TOKEN".into(), String::new()),
        ("DAZI_URL".into(), String::new()),
        ("DAZI_PROJECT".into(), String::new()),
    ]);
    env.extend([
        ("DAZI_DUTY_ITEM".into(), item_id.into()),
        ("DAZI_DUTY_ITEM_KEY".into(), item_key.into()),
        ("DAZI_MESSAGES".into(), "off".into()),
    ]);
    Some(env)
}

pub fn codex_item_env(item_id: &str, item_key: &str, home: &Path) -> Option<Vec<(String, String)>> {
    Some(
        item_session_env(item_id, item_key, home)?
            .into_iter()
            .filter(|(key, _)| key.starts_with("DAZI_"))
            .collect(),
    )
}

pub fn item_check_args(vault: &Path, item_id: &str) -> Vec<String> {
    vec![
        vault.to_string_lossy().into_owned(),
        "duty-item-check".into(),
        item_id.into(),
    ]
}

pub fn item_check_env(item_key: &str, home: &Path) -> Option<Vec<(String, String)>> {
    if !item_key_ok(item_key) {
        return None;
    }
    Some(
        [
            ("DAZI_HOME", home.to_str()?),
            ("DAZI_DUTY_ITEM_KEY", item_key),
            ("DAZI_TOKEN", ""),
            ("DAZI_URL", ""),
            ("DAZI_PROJECT", ""),
        ]
        .into_iter()
        .map(|(key, value)| (key.into(), value.into()))
        .collect(),
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ItemCheck {
    pub thread_key: String,
    pub message_id: Option<String>,
    pub agent: String,
    pub session: Option<String>,
}

pub fn parse_item_check(
    code: Option<i32>,
    stdout: &str,
    stderr: &str,
) -> Result<ItemCheck, &'static str> {
    let code = code.ok_or("failed")?;
    if code == 2 && stderr.contains("invalid choice") {
        return Err("old_skill");
    }
    let last = stdout.lines().last().ok_or("failed")?;
    let result: Value = serde_json::from_str(last).map_err(|_| "failed")?;
    match result["ok"].as_bool() {
        Some(true) if code == 0 => {
            let [Some(thread), Some(message), Some(agent), Some(session)] =
                ["threadKey", "messageId", "agent", "session"].map(|key| result.get(key))
            else {
                return Err("old_skill");
            };
            let optional_id = |value: &Value| match value {
                Value::Null => Ok(None),
                Value::String(id) if is_message_id(id) => Ok(Some(id.clone())),
                _ => Err("failed"),
            };
            Ok(ItemCheck {
                thread_key: thread
                    .as_str()
                    .filter(|key| thread_key_ok(key))
                    .ok_or("failed")?
                    .into(),
                message_id: optional_id(message)?,
                agent: agent.as_str().ok_or("failed")?.into(),
                session: optional_id(session)?,
            })
        }
        Some(false) => Err(match result["reason"].as_str() {
            Some("bad_key") => "bad_key",
            Some("settled") => "settled",
            Some("dispatch_off") => "dispatch_off",
            Some("not_signed_in") => "not_signed_in",
            Some("old_skill") => "old_skill",
            _ => "failed",
        }),
        _ => Err("failed"),
    }
}

pub fn match_check(item: &DispatchItem, check: &ItemCheck) -> Result<(), &'static str> {
    if item.thread_key != check.thread_key
        || item.agent != check.agent
        || (item.message_id.is_some() && item.message_id != check.message_id)
    {
        return Err("mismatch");
    }
    Ok(())
}

pub fn bound_session_allows(check: &ItemCheck, route: Option<&Route>) -> Result<(), &'static str> {
    if let Some(session) = &check.session {
        if !route.is_some_and(|route| {
            route.agent == check.agent && route.fixed_session_id && &route.session == session
        }) {
            return Err("claimed");
        }
    }
    Ok(())
}

/// Unix verifies that the replaced file is 0600. On Windows it inherits the user directory's
/// permissions. No separate ACL is applied on Windows, and the inherited ACL remains to be tested.
pub fn write_item_settings(
    settings: &Path,
    vault: &Path,
    python: &Path,
    env: &BTreeMap<String, String>,
) -> io::Result<()> {
    let mut value = duty_settings(vault, python);
    value["env"] = serde_json::to_value(env)?;
    write_json(settings, &value)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let checked = fs::metadata(settings).and_then(|metadata| {
            if metadata.permissions().mode() & 0o7777 == 0o600 {
                Ok(())
            } else {
                Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "事项设置文件权限应为 0600",
                ))
            }
        });
        if let Err(error) = checked {
            let _ = fs::remove_file(settings);
            return Err(error);
        }
    }
    Ok(())
}

pub fn claude_item_start_args(
    vault: &Path,
    settings: &Path,
    which: DutyRules,
    name: &str,
    item_id: &str,
) -> Vec<String> {
    let mut args = vec!["--bg".into()];
    args.extend(duty_permission_args(vault, settings, which));
    args.extend([
        "-n".into(),
        name.into(),
        item_message(item_id),
    ]);
    args
}

pub fn claude_item_resume_args(session: &str, item_id: &str) -> Vec<String> {
    vec![
        "--bg".into(),
        "--resume".into(),
        session.into(),
        item_message(item_id),
    ]
}

/// `claude stop` takes only the short `id` from the row matched by full `sessionId`.
pub fn claude_stop_args(short_id: &str) -> Vec<String> {
    vec!["stop".into(), short_id.into()]
}

pub fn codex_item_args(home: &Path, skip_git: bool, thread: Option<&str>) -> Option<Vec<String>> {
    let home = home.to_str()?;
    if home.contains('\'')
        || home.chars().any(char::is_control)
        || thread.is_some_and(|id| !is_message_id(id))
    {
        return None;
    }
    let mut args = vec!["exec".into()];
    if thread.is_some() {
        args.push("resume".into());
    }
    if skip_git {
        args.push(SKIP_GIT.into());
    }
    args.push("--json".into());

    let env = [
        "HOME",
        "LOGNAME",
        "PATH",
        "SHELL",
        "USER",
        "USERNAME",
        "TMPDIR",
        "TEMP",
        "TMP",
        "LANG",
        "DAZI_*",
        "CODEX_THREAD_ID",
    ];
    #[cfg(windows)]
    let env: Vec<_> = env
        .into_iter()
        .chain([
            "SYSTEMROOT",
            "SystemDrive",
            "COMSPEC",
            "PATHEXT",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "PROGRAMDATA",
            "WINDIR",
            "HOMEDRIVE",
            "HOMEPATH",
        ])
        .collect();
    for config in [
        r#"sandbox_mode="workspace-write""#.into(),
        "sandbox_workspace_write.network_access=true".into(),
        format!("sandbox_workspace_write.writable_roots=['{home}']"),
        r#"shell_environment_policy.inherit="all""#.into(),
        "shell_environment_policy.ignore_default_excludes=true".into(),
        format!(
            "shell_environment_policy.include_only={}",
            serde_json::json!(env)
        ),
    ] {
        args.extend(["-c".into(), config]);
    }
    args.extend(thread.map(str::to_owned));
    args.push("-".into());
    Some(args)
}

pub fn codex_thread_started(line: &str) -> Option<String> {
    let event: Value = serde_json::from_str(line).ok()?;
    let id = event["thread_id"].as_str()?;
    (event["type"] == "thread.started" && is_message_id(id)).then(|| id.into())
}

pub fn codex_busy_error(text: &str) -> bool {
    text.contains("already has an active writer")
}

#[derive(Serialize, Deserialize)]
struct WideConfirmation {
    owner: String,
    rule: String,
    at: f64,
}

pub fn mark_wide_confirmed(file: &Path, owner: &str, rule: &str, now: f64) -> io::Result<()> {
    write_json(file, &WideConfirmation {
        owner: owner.into(),
        rule: format!("{:016x}", fnv1a(rule.as_bytes())),
        at: now,
    })
}

pub fn wide_confirmed(file: &Path, owner: &str, rule: &str, now: f64) -> bool {
    fs::read(file)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<WideConfirmation>(&bytes).ok())
        .is_some_and(|entry| {
            entry.owner == owner
                && entry.rule == format!("{:016x}", fnv1a(rule.as_bytes()))
                && (0.0..WIDE_CONFIRM_SECS).contains(&(now - entry.at))
        })
}

pub fn verify_note(result: Option<Result<(), &str>>) -> String {
    match result {
        None => "核实：没做".into(),
        Some(Ok(())) => "核实：通过".into(),
        Some(Err(reason)) => format!("核实：不过（{reason}）"),
    }
}

#[derive(Serialize, Deserialize)]
struct Delivered {
    key: String,
    at: f64,
}

pub fn already_delivered(file: &Path, item_id: &str, item_key: &str, now: f64) -> bool {
    read_object::<Delivered>(file)
        .get(item_id)
        .is_some_and(|entry| {
            now - entry.at <= DELIVERED_KEEP_SECS
                && entry.key == format!("{:016x}", fnv1a(item_key.as_bytes()))
        })
}

pub fn mark_delivered(file: &Path, item_id: &str, item_key: &str, now: f64) -> io::Result<()> {
    let mut delivered = read_object::<Delivered>(file);
    delivered.retain(|_, entry| now - entry.at <= DELIVERED_KEEP_SECS);
    delivered.insert(
        item_id.into(),
        Delivered {
            key: format!("{:016x}", fnv1a(item_key.as_bytes())),
            at: now,
        },
    );
    write_json(file, &delivered)
}

pub fn mark_offered(file: &Path, message_id: &str, now: f64) -> io::Result<bool> {
    if !is_message_id(message_id) {
        return Ok(false);
    }
    let mut recent = vec![(message_id.into(), now)];
    recent.extend(
        read_object::<Value>(file)
            .into_iter()
            .filter_map(|(key, value)| {
                let at = value.as_f64()?;
                (key != message_id && now - at <= 86400.0).then_some((key, at))
            }),
    );
    recent.sort_by(|a, b| b.1.total_cmp(&a.1));
    let kept: BTreeMap<_, _> = recent.into_iter().take(500).collect();
    write_json(file, &kept)?;
    Ok(true)
}

#[cfg(test)]
#[path = "dispatch_tests.rs"]
mod tests;
