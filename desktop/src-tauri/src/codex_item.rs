use crate::{
    dispatch,
    wake::is_message_id,
    wake_runtime::{command, redact_dispatch_log, stop},
};
use serde_json::{json, Value};
use std::{
    env,
    io::{self, BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, Stdio},
    sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender, TrySendError},
    thread,
    time::{Duration, Instant},
};

pub(crate) const METHOD: &str = "codex app-server";
const POLL: Duration = Duration::from_millis(50);
const OUTPUT_MAX: usize = 64 * 1024;
const FRAME_MAX: u64 = 4 * 1024 * 1024;
const SETTLE: &[&str] = &["duty-reply", "duty-escalate", "duty-decline", "duty-skip"];
const READ: &[&str] = &[
    "duty",
    "search",
    "browse",
    "read",
    "taxonomy",
    "resolve",
    "directory",
    "agents",
    "projects",
];
fn thread_params(cwd: &Path, session: Option<&str>) -> Value {
    let mut params = json!({
        "cwd": cwd, "approvalPolicy": "never", "sandbox": "read-only",
        "config": {
            "web_search": "disabled", "mcp_servers": {}, "agents.enabled": false,
            "features.apps": false, "features.plugins": false, "features.browser_use": false,
            "features.computer_use": false, "features.image_generation": false,
            "features.memories": false, "features.goals": false, "features.multi_agent": false
        },
        "developerInstructions": crate::i18n::t("dispatch.instructions")
    });
    if let Some(session) = session {
        params["threadId"] = json!(session);
    } else {
        let commands: Vec<_> = READ.iter().chain(SETTLE).collect();
        params["environments"] = json!([]);
        params["ephemeral"] = json!(false);
        params["threadSource"] = json!("user");
        params["dynamicTools"] = json!([{
            "type": "function", "name": "dazi", "description": crate::i18n::t("dispatch.tool"),
            "inputSchema": {
                "type": "object", "additionalProperties": false, "required": ["command", "args"],
                "properties": {
                    "command": {"type": "string", "enum": commands},
                    "args": {"type": "array", "maxItems": 24, "items": {"type": "string", "maxLength": 16000}}
                }
            }
        }]);
    }
    params
}

fn turn_params(session: &str, item: &str) -> Value {
    json!({
        "threadId":session, "input":[{"type":"text","text":dispatch::item_message(item)}],
        // Resume can restore the default local environment. Always override it for this turn.
        "environments":[], "approvalPolicy":"never",
        "sandboxPolicy":{"type":"readOnly","networkAccess":false}
    })
}

fn busy(error: &str) -> bool {
    error.to_ascii_lowercase().contains("active writer")
}

fn tool_args(value: &Value) -> Option<(&str, Vec<&str>)> {
    let name = value["command"].as_str()?;
    let args = value["args"].as_array()?;
    if value.as_object()?.len() != 2
        || args.len() > 24
        || !READ.contains(&name) && !SETTLE.contains(&name)
    {
        return None;
    }
    let args = args
        .iter()
        .map(|arg| {
            let arg = arg.as_str()?;
            (arg.chars().count() <= 16000
                && !arg.contains('\0')
                && arg != "--config"
                && !arg.starts_with("--config="))
            .then_some(arg)
        })
        .collect::<Option<_>>()?;
    Some((name, args))
}

fn tool_result(success: bool, text: &str) -> Value {
    json!({"success":success,"contentItems":[{"type":"inputText","text":text}]})
}

fn server_reply(request: &Value, tool: impl FnOnce(&Value) -> Value) -> Value {
    let id = &request["id"];
    let result = match request["method"].as_str() {
        Some("item/commandExecution/requestApproval" | "item/fileChange/requestApproval") => {
            json!({"decision":"cancel"})
        }
        Some("mcpServer/elicitation/request") => json!({"action":"decline","content":null}),
        Some("item/tool/call") => {
            let params = &request["params"];
            if params["tool"] == "dazi"
                && (params["namespace"].is_null() || params["namespace"] == "")
            {
                tool(params)
            } else {
                tool_result(false, crate::i18n::t("dispatch.onlyTool"))
            }
        }
        _ => return json!({"id":id,"error":{"code":-32601,"message":crate::i18n::t("dispatch.unsupportedRequest")}}),
    };
    json!({"id":id,"result":result})
}

fn server_request(message: &Value) -> bool {
    message["method"].is_string() && (message["id"].is_string() || message["id"].is_number())
}

pub(crate) enum StartError {
    Busy,
    ResumeRejected(String),
    Failed(String),
    Unsure,
}

enum RpcError {
    Rejected(String),
    Lost,
}

pub(crate) struct Server {
    child: Child,
    input: Option<SyncSender<Value>>,
    output: Receiver<Value>,
    next: u64,
}

impl Server {
    pub(crate) fn new(mut child: Child) -> Self {
        let mut input = child.stdin.take().expect("app-server stdin");
        let reader = child.stdout.take().expect("app-server stdout");
        let (input_tx, input_rx) = mpsc::sync_channel::<Value>(8);
        thread::spawn(move || {
            while let Ok(message) = input_rx.recv() {
                if serde_json::to_writer(&mut input, &message).is_err()
                    || input.write_all(b"\n").is_err()
                {
                    break;
                }
            }
        });
        let (output_tx, output_rx) = mpsc::sync_channel(16);
        thread::spawn(move || {
            let mut reader = BufReader::new(reader);
            let mut line = Vec::new();
            loop {
                line.clear();
                match (&mut reader).take(FRAME_MAX).read_until(b'\n', &mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) if !line.ends_with(b"\n") => break,
                    Ok(_) => {}
                }
                if let Ok(message) = serde_json::from_slice(&line) {
                    if output_tx.send(message).is_err() {
                        break;
                    }
                }
            }
        });
        Self {
            child,
            input: Some(input_tx),
            output: output_rx,
            next: 0,
        }
    }

    fn send(&self, message: Value, until: Instant) -> Result<(), RpcError> {
        let input = self.input.as_ref().ok_or(RpcError::Lost)?;
        let mut message = message;
        while Instant::now() < until {
            match input.try_send(message) {
                Ok(()) => return Ok(()),
                Err(TrySendError::Full(pending)) => {
                    message = pending;
                    thread::sleep(POLL.min(until.saturating_duration_since(Instant::now())));
                }
                Err(TrySendError::Disconnected(_)) => break,
            }
        }
        Err(RpcError::Lost)
    }

    fn request(&mut self, method: &str, params: Value, until: Instant) -> Result<u64, RpcError> {
        self.next += 1;
        self.send(
            json!({"id":self.next,"method":method,"params":params}),
            until,
        )?;
        Ok(self.next)
    }

    fn call(&mut self, method: &str, params: Value, until: Instant) -> Result<Value, RpcError> {
        let id = self.request(method, params, until)?;
        while Instant::now() < until {
            let message = self
                .output
                .recv_timeout(until.saturating_duration_since(Instant::now()))
                .map_err(|_| RpcError::Lost)?;
            if server_request(&message) {
                self.send(
                    server_reply(&message, |_| tool_result(false, crate::i18n::t("dispatch.notReady"))),
                    until,
                )?;
            } else if message["id"] == id {
                if let Some(error) = message["error"]["message"].as_str() {
                    return Err(RpcError::Rejected(error.chars().take(1024).collect()));
                }
                return message.get("result").cloned().ok_or(RpcError::Lost);
            }
        }
        Err(RpcError::Lost)
    }

    pub(crate) fn open(
        &mut self,
        cwd: &Path,
        session: Option<&str>,
        name: &str,
        until: Instant,
    ) -> Result<String, StartError> {
        let failed = |error| {
            StartError::Failed(match error {
                RpcError::Rejected(text) => text,
                RpcError::Lost => crate::i18n::t("dispatch.disconnected").into(),
            })
        };
        self.call("initialize", json!({
            "clientInfo":{"name":"dazi_duty","title":crate::i18n::t("dispatch.title"),"version":env!("CARGO_PKG_VERSION")},
            "capabilities":{"experimentalApi":true}
        }), until).map_err(failed)?;
        self.send(json!({"method":"initialized","params":{}}), until)
            .map_err(failed)?;
        let method = if session.is_some() {
            "thread/resume"
        } else {
            "thread/start"
        };
        let result = self
            .call(method, thread_params(cwd, session), until)
            .map_err(|error| match error {
                RpcError::Rejected(text) if session.is_some() && busy(&text) => StartError::Busy,
                RpcError::Rejected(text) if session.is_some() => StartError::ResumeRejected(text),
                _ => failed(error),
            })?;
        let id = result["thread"]["id"]
            .as_str()
            .filter(|id| is_message_id(id) && session.is_none_or(|expected| expected == *id))
            .ok_or_else(|| StartError::Failed(crate::i18n::t("dispatch.invalidThread").into()))?;
        if session.is_none() {
            let naming_deadline = (Instant::now() + Duration::from_secs(2)).min(until);
            let _ = self.call(
                "thread/name/set",
                json!({"threadId":id,"name":name}),
                naming_deadline,
            );
        }
        Ok(id.into())
    }

    pub(crate) fn start_turn(
        &mut self,
        session: &str,
        item: &str,
        until: Instant,
    ) -> Result<String, StartError> {
        if Instant::now() >= until {
            return Err(StartError::Failed(crate::i18n::t("dispatch.expired").into()));
        }
        match self.call("turn/start", turn_params(session, item), until) {
            Ok(result) => result["turn"]["id"]
                .as_str()
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
                .ok_or(StartError::Unsure),
            Err(RpcError::Rejected(error)) => Err(StartError::Failed(error)),
            Err(RpcError::Lost) => Err(StartError::Unsure),
        }
    }

    pub(crate) fn finish(
        mut self,
        turn: &Turn,
        until: Instant,
        cancelled: impl Fn() -> bool,
    ) -> Outcome {
        let mut settlement = None;
        let failure = loop {
            if cancelled() {
                let until = Instant::now() + Duration::from_secs(1);
                let _ = self.request(
                    "turn/interrupt",
                    json!({"threadId":turn.session,"turnId":turn.id}),
                    until,
                );
                break Some(crate::i18n::t("dispatch.cancelled"));
            }
            if Instant::now() >= until {
                return Outcome {
                    settlement,
                    failure: Some(crate::i18n::t("dispatch.timeout")),
                };
            }
            match self
                .output
                .recv_timeout(POLL.min(until.saturating_duration_since(Instant::now())))
            {
                Ok(message) if server_request(&message) => {
                    let mut owner_changed = false;
                    let answer = server_reply(&message, |params| {
                        if params["threadId"] != turn.session
                            || params["turnId"] != turn.id
                            || cancelled()
                        {
                            return tool_result(
                                false,
                                crate::i18n::t("dispatch.toolMismatch"),
                            );
                        }
                        let Some((name, args)) = tool_args(&params["arguments"]) else {
                            return tool_result(false, crate::i18n::t("dispatch.invalidArgs"));
                        };
                        match turn.run_tool(name, &args, until, &cancelled) {
                            Ok((success, text, result)) => {
                                if settlement.is_none()
                                    || settlement == Some(Settlement::AlreadyHandled)
                                {
                                    settlement = result.or(settlement);
                                }
                                tool_result(success, &text)
                            }
                            Err(reason) => {
                                owner_changed = true;
                                tool_result(false, reason)
                            }
                        }
                    });
                    if owner_changed {
                        let until = Instant::now() + Duration::from_secs(1);
                        let _ = self.send(answer, until);
                        let _ = self.request(
                            "turn/interrupt",
                            json!({"threadId":turn.session,"turnId":turn.id}),
                            until,
                        );
                        break Some(crate::i18n::t("dispatch.accountChanged"));
                    }
                    if !cancelled()
                        && self
                            .send(answer, until.min(Instant::now() + Duration::from_secs(1)))
                            .is_err()
                    {
                        break Some(crate::i18n::t("dispatch.toolDisconnected"));
                    }
                }
                Ok(message)
                    if message["method"] == "turn/completed"
                        && message["params"]["threadId"] == turn.session
                        && message["params"]["turn"]["id"] == turn.id =>
                {
                    break (message["params"]["turn"]["status"] != "completed")
                        .then_some(crate::i18n::t("dispatch.incomplete"));
                }
                Ok(_) | Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break Some("Codex 连接已断开"),
            }
        };
        self.input.take();
        // Keep draining output as the server shuts down, including the interrupt acknowledgement.
        let shutdown = Instant::now() + Duration::from_secs(5);
        while Instant::now() < shutdown && matches!(self.child.try_wait(), Ok(None)) {
            if self.output.recv_timeout(POLL).is_err() {
                thread::sleep(POLL);
            }
        }
        drop(self);
        Outcome {
            settlement,
            failure,
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        stop(&mut self.child);
    }
}

pub(crate) struct Turn {
    pub session: String,
    pub id: String,
    pub item: String,
    pub key: String,
    pub home: PathBuf,
    pub owner: String,
    /// The 搭子 platform signed in when the turn started; a tool call under another platform is refused.
    pub platform: Option<String>,
    pub cwd: PathBuf,
    pub python: PathBuf,
    pub vault: PathBuf,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Settlement {
    Done,
    NeedsUser,
    AlreadyHandled,
}

fn settlement_for(name: &str, stdout: &str) -> Option<Settlement> {
    let expected = match name {
        "duty-escalate" => "escalated",
        "duty-reply" => "replied",
        "duty-decline" => "declined",
        "duty-skip" => "skipped",
        _ => return None,
    };
    if let Ok(result) = serde_json::from_str::<Value>(stdout) {
        return Some(match result["item"]["state"].as_str() {
            _ if name == "duty-escalate" => Settlement::NeedsUser,
            Some("escalated") => Settlement::NeedsUser,
            Some(state) if state == expected => Settlement::Done,
            _ => Settlement::NeedsUser,
        });
    }
    let line = stdout
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    Some(if line.contains("已经处理过了") {
        Settlement::AlreadyHandled
    } else {
        // Plain-text escalation and unrecognized successful output both go to the owner.
        Settlement::NeedsUser
    })
}

pub(crate) struct Outcome {
    pub settlement: Option<Settlement>,
    pub failure: Option<&'static str>,
}

fn read_output(mut pipe: impl Read + Send + 'static) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = (&mut pipe)
            .take(OUTPUT_MAX as u64 + 1)
            .read_to_end(&mut bytes);
        let _ = io::copy(&mut pipe, &mut io::sink());
        bytes
    })
}

/// Poll the child while draining both pipes, keeping diagnostics bounded even for a noisy command.
fn run(
    cmd: std::process::Command,
    until: Instant,
    cancelled: &impl Fn() -> bool,
) -> (bool, String, String) {
    run_with_input(cmd, None, until, cancelled)
}

/// Like `run`, but hands `input` to the child on stdin, so message text never shows in the process list.
fn run_with_input(
    mut cmd: std::process::Command,
    input: Option<Vec<u8>>,
    until: Instant,
    cancelled: &impl Fn() -> bool,
) -> (bool, String, String) {
    if cancelled() || Instant::now() >= until {
        return (false, String::new(), "事项已撤回或超时。".into());
    }
    if input.is_some() {
        cmd.stdin(Stdio::piped());
    }
    let Ok(mut child) = cmd.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn() else {
        return (false, String::new(), "无法启动搭子命令。".into());
    };
    if let (Some(input), Some(mut pipe)) = (input, child.stdin.take()) {
        // Write from a side thread so a child that stops reading cannot stall the poll loop; dropping the pipe
        // afterwards gives the child its end of input.
        thread::spawn(move || {
            let _ = pipe.write_all(&input);
        });
    }
    let stdout = read_output(child.stdout.take().unwrap());
    let stderr = read_output(child.stderr.take().unwrap());
    let success = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) if !cancelled() && Instant::now() < until => thread::sleep(POLL),
            _ => {
                stop(&mut child);
                return (false, String::new(), "搭子命令已中断或超时。".into());
            }
        }
    };
    while !(stdout.is_finished() && stderr.is_finished()) {
        if cancelled() || Instant::now() >= until {
            break;
        }
        thread::sleep(POLL);
    }
    let collect = |pipe: thread::JoinHandle<Vec<u8>>| {
        if !pipe.is_finished() {
            return String::new();
        }
        String::from_utf8_lossy(&pipe.join().unwrap_or_default()).into_owned()
    };
    (success, collect(stdout), collect(stderr))
}

impl Turn {
    fn run_tool(
        &self,
        name: &str,
        args: &[&str],
        until: Instant,
        cancelled: &impl Fn() -> bool,
    ) -> Result<(bool, String, Option<Settlement>), &'static str> {
        let Some(vars) = dispatch::item_session_env(&self.item, &self.key, &self.home) else {
            return Ok((false, "事项参数无效。".into(), None));
        };
        // Windows batch shims can invoke cmd.exe. Untrusted tool arguments must reach Python directly.
        #[cfg(windows)]
        if !self
            .python
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
        {
            return Ok((false, "搭子工具需要可直接启动的 Python。".into(), None));
        }
        let names = [
            "PATH", "HOME", "USER", "LOGNAME", "LANG", "TMPDIR", "TEMP", "TMP",
        ];
        #[cfg(windows)]
        let names = names.into_iter().chain([
            "SYSTEMROOT",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "COMSPEC",
            "PATHEXT",
            "WINDIR",
        ]);
        let mut cmd = command(&self.python);
        cmd.env_clear()
            .envs(
                names
                    .into_iter()
                    .filter_map(|name| env::var_os(name).map(|value| (name, value))),
            )
            .envs(
                vars.into_iter()
                    .filter(|(name, _)| name.starts_with("DAZI_")),
            )
            .env("CODEX_THREAD_ID", &self.session)
            .current_dir(&self.cwd)
            .arg(&self.vault)
            .arg(name)
            .args(args);
        // The owner and platform check and the credentials the command uses come from the same read of the login file.
        let signed_in = dispatch::signed_in_credentials(&self.home);
        let Some((_, token, url)) =
            signed_in.filter(|(owner, _, url)| owner == &self.owner && url == &self.platform)
        else {
            return Err(crate::i18n::t("dispatch.accountChanged"));
        };
        cmd.env("DAZI_TOKEN", token);
        match url {
            Some(url) => cmd.env("DAZI_URL", url),
            None => cmd.env_remove("DAZI_URL"),
        };
        let (success, stdout, stderr) = run(
            cmd,
            until.min(Instant::now() + Duration::from_secs(120)),
            cancelled,
        );
        // Keep diagnostics out of the classification, and never classify a partial result.
        let result = success
            .then(|| {
                settlement_for(
                    name,
                    if stdout.len() > OUTPUT_MAX {
                        ""
                    } else {
                        &stdout
                    },
                )
            })
            .flatten();
        let mut text = redact_dispatch_log(&(stdout + &stderr), &self.key);
        if text.len() > OUTPUT_MAX {
            let end = (0..=OUTPUT_MAX)
                .rev()
                .find(|end| text.is_char_boundary(*end))
                .unwrap();
            text.truncate(end);
        }
        Ok((success, text, result))
    }
}

#[cfg(test)]
#[path = "codex_item_tests.rs"]
mod tests;
