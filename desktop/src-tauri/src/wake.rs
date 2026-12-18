use serde::Deserialize;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

pub const STALE_SECS: f64 = 600.;
pub const TURN_MAX_SECS: f64 = 7200.;
pub const AG_HOOK_STALE_SECS: f64 = TURN_MAX_SECS + 900.;
pub const CODEX_FALLBACK_DONE_SECS: f64 = 900.;
pub const GRACE_SECS: f64 = 180.;

#[derive(Default, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct SeatFile {
    pub group: Option<String>,
    pub goal: Option<String>,
    pub agent: Option<String>,
    pub session: Option<String>,
    pub role: Option<String>,
    pub cursor: Option<i64>,
    pub notified: Option<i64>,
    pub wait_pid: Option<u32>,
    pub pid: Option<u32>,
    pub codex: Option<String>,
    pub turn: Option<String>,
    pub turn_at: Option<f64>,
    pub fallback_notified: Option<i64>,
    pub fallback_started: Option<f64>,
    pub fallback_attempted: Option<bool>,
    /// Codex only: the folder the session was started in, as the Skill (1.30.4+) registered it.
    pub cwd: Option<String>,
    /// 值守: the number of the duty this seat is the head of, written by the Skill. Absent on every other seat.
    pub duty: Option<String>,
    /// 值守: written by the Skill at `duty-start`: true where the duty-start was let through by the gate, that is, in a
    /// session the client started for the duty behind the gate; false where the person started duty in a session of
    /// their own. Only a seat with true is continued in the background (`build_plan`).
    pub gated: Option<bool>,
}
/// A seat on duty (值守): continued with the permissions the duty session was started with.
pub fn is_duty_seat(s: &SeatFile) -> bool {
    s.duty.as_deref().is_some_and(|d| !d.trim().is_empty())
}

pub fn read_seats(home: &Path) -> Vec<(PathBuf, SeatFile)> {
    fs::read_dir(home.join("goals"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            if !e.file_type().ok()?.is_file()
                || p.file_name()?.eq_ignore_ascii_case("credentials.json")
                || p.extension()? != "json"
            {
                return None;
            }
            let seat = serde_json::from_reader(fs::File::open(&p).ok()?).ok()?;
            Some((p, seat))
        })
        .collect()
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn parse_tasklist_csv(text: &str) -> HashMap<u32, String> {
    text.lines()
        .filter_map(|l| {
            let mut fields = l.trim().strip_prefix('"')?.split("\",\"");
            let name = fields.next()?.replace("\"\"", "\"");
            Some((fields.next()?.trim_end_matches('"').parse().ok()?, name))
        })
        .collect()
}
#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct ClaudeLive {
    pub session_id: String,
    pub pid: Option<u32>,
    pub cwd: PathBuf,
    pub status: String,
}
/// Parses `claude agents --json` (both `interactive` entries with `pid`/`status` and `background` entries with
/// `state` and no `pid`). Returns `None` only when the output itself is not a JSON array.
pub fn parse_claude_agents(json: &str) -> Option<Vec<ClaudeLive>> {
    let entries: Vec<serde_json::Value> = serde_json::from_str(json).ok()?;
    let mut live = Vec::with_capacity(entries.len());
    for entry in entries {
        let Some(session_id) = entry["sessionId"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        let status = if let Some(s) = entry["status"].as_str().filter(|s| !s.is_empty()) {
            s.to_owned()
        } else if let Some(state) = entry["state"].as_str().filter(|s| !s.is_empty()) {
            match state {
                "stopped" | "failed" => continue,
                "done" | "idle" | "blocked" => "idle".to_owned(),
                _ => "busy".to_owned(),
            }
        } else {
            continue;
        };
        let pid = entry["pid"].as_u64().and_then(|n| u32::try_from(n).ok());
        let cwd = entry["cwd"].as_str().map(PathBuf::from).unwrap_or_default();
        live.push(ClaudeLive {
            session_id: session_id.to_owned(),
            pid,
            cwd,
            status,
        });
    }
    Some(live)
}
#[derive(Default)]
pub struct Probe {
    pub alive_pids: HashSet<u32>,
    pub antigravity_running: bool,
    pub claude_live: Option<HashMap<String, ClaudeLive>>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    SessionGone,
    NotWaiting,
    ProbeFailed,
    WatcherGone,
    NotTaken,
    HookGone,
    AppGone,
}
impl Reason {
    pub fn label(self) -> &'static str {
        match self {
            Self::SessionGone => crate::i18n::t("wake.sessionMissing"),
            Self::NotWaiting => crate::i18n::t("wake.sessionNotWaiting"),
            Self::ProbeFailed => crate::i18n::t("wake.sessionUnknown"),
            Self::WatcherGone => crate::i18n::t("wake.watchdogMissing"),
            Self::NotTaken => crate::i18n::t("wake.notCollected"),
            Self::HookGone => crate::i18n::t("wake.hookInactive"),
            Self::AppGone => crate::i18n::t("wake.appClosed"),
        }
    }
}
#[derive(Debug, PartialEq, Eq)]
pub enum Verdict {
    Healthy(&'static str),
    Busy,
    Wake(Reason),
    NotifyOnly(Reason),
}
pub fn judge(s: &SeatFile, mtime: f64, p: &Probe, now: f64) -> Verdict {
    use Reason::*;
    use Verdict::*;
    let age = now - s.turn_at.unwrap_or(mtime);
    let stale = age >= STALE_SECS;
    let active = s.turn.as_deref() == Some("active")
        && s.turn_at.is_some()
        && (0.0..TURN_MAX_SECS).contains(&age);
    let pending = s.notified.unwrap_or(0) > s.cursor.unwrap_or(0);
    let alive = |pid: Option<u32>| pid.is_some_and(|id| p.alive_pids.contains(&id));
    match s.agent.as_deref() {
        Some("claude") if alive(s.wait_pid) => Healthy(crate::i18n::t("wake.waiting")),
        Some("claude") if active => Busy,
        Some("claude") => match &p.claude_live {
            None if stale => NotifyOnly(ProbeFailed),
            Some(live) => match live.get(s.session.as_deref().unwrap_or("")) {
                Some(c) if c.status == "busy" => Busy,
                Some(_) if stale => NotifyOnly(NotWaiting),
                None if stale => Wake(SessionGone),
                _ => Healthy(crate::i18n::t("wake.observing")),
            },
            None => Healthy(crate::i18n::t("wake.observing")),
        },
        Some("codex") if alive(s.pid) => {
            if !pending {
                Healthy(crate::i18n::t("wake.watchdogHealthy"))
            } else if s.fallback_attempted == Some(true)
                && s.fallback_started
                    .is_some_and(|t| now - t >= CODEX_FALLBACK_DONE_SECS)
            {
                Wake(NotTaken)
            } else {
                Healthy(crate::i18n::t("wake.watchdogWorking"))
            }
        }
        Some("codex") if active => Busy,
        Some("codex") if stale => Wake(WatcherGone),
        Some("antigravity") if pending && s.turn_at.is_some() && stale => Wake(NotTaken),
        Some("antigravity") if active => Busy,
        Some("antigravity") if !p.antigravity_running && stale => Wake(AppGone),
        Some("antigravity") if s.turn.as_deref() == Some("idle") && age >= AG_HOOK_STALE_SECS => {
            Wake(HookGone)
        }
        Some("codex" | "antigravity") => Healthy(crate::i18n::t("wake.observing")),
        _ => Healthy(crate::i18n::t("agent.unknown")),
    }
}
pub fn wake_message(group: &str) -> String {
    crate::i18n::render("wake.prompt", &[("group", &group)])
}
/// 值守: the one sentence a duty session is started with, in the client's language (the Skill takes it in either, as the
/// hand-over's words). Fixed in the catalog; nothing from the page is ever added to it.
pub fn duty_message() -> &'static str {
    duty_message_in(crate::i18n::language())
}
fn duty_message_in(language: &str) -> &'static str {
    crate::i18n::text(language, "duty.prompt")
}
/// The name the duty session is listed under in Claude, in the client's language.
pub fn duty_session_name() -> &'static str {
    duty_session_name_in(crate::i18n::language())
}
fn duty_session_name_in(language: &str) -> &'static str {
    crate::i18n::text(language, "duty.sessionName")
}
/// 值守: the commands of Dazi's command line a duty session may run without asking, and no others. The same list as
/// `DUTY_ALLOWED_COMMANDS` in the Skill's `dazi.py`: the two are changed together.
pub const DUTY_ALLOWED_COMMANDS: [&str; 11] = [
    "duty-start", "duty-stop", "duty", "duty-reply", "duty-escalate", "duty-decline", "duty-skip",
    "goal-wait", "goal", "search", "read",
];
/// Where Claude's Dazi Skill keeps its command line, under the person's own folder.
const DUTY_CLI: [&str; 5] = [".claude", "skills", "dazi", "scripts", "dazi.py"];
/// A path longer than this is not taken for Dazi's command line at all (Windows' usual limit for a path). It says
/// nothing of whether the command line it is written into fits: that is counted where the command is put together
/// (`duty_fit`), for the program that runs it.
pub const DUTY_CLI_MAX_CHARS: usize = 260;
/// Characters a path to the command line may not have (see `duty_cli`): `"`, `*`, `(` and `)` would end or widen
/// the rule it is written into; with `$` or `` ` `` the path typed in double quotes in Bash or PowerShell would run as
/// another one; `%`, `^`, `&`, `|`, `<`, `>` and `!` are acted on by cmd.exe, which runs Claude where it is a `.cmd`
/// (see `windows_quoted`).
const NOT_IN_A_RULE: &str = "\"*()$`%^&|<>!";
/// 值守: Claude's Dazi command line on this computer, `<user>/.claude/skills/dazi/scripts/dazi.py`, if it is a
/// file there and its path can stand in a permission rule as it is. Put together from the person's folder alone,
/// never from a seat file, the page or the environment. A path with one of `NOT_IN_A_RULE` or a control character in
/// it, or longer than `DUTY_CLI_MAX_CHARS`, counts as not there.
pub fn duty_cli(user: &Path) -> Option<PathBuf> {
    let cli = DUTY_CLI.iter().fold(user.to_path_buf(), |path, part| path.join(part));
    let text = cli.to_str()?;
    // Two backslashes in a row (a folder on the network, \\server\share) are read as one by bash in the hook's command,
    // while the self-test starts python with the path as it is: not taken either.
    let writable = !text.chars().any(|c| NOT_IN_A_RULE.contains(c) || c.is_control()) && !text.contains("\\\\");
    (cli.is_absolute() && writable && text.chars().count() <= DUTY_CLI_MAX_CHARS && cli.is_file()).then_some(cli)
}
/// Each tool with the path to the command line as the agent types it there: on Windows with `\` in PowerShell (the
/// way the system writes it) and with `/` in Bash; elsewhere the path as it is, in both.
///
/// One spelling for each tool, not both in both: Claude installed with npm on Windows is `claude.cmd`, which cmd.exe
/// runs, and cmd.exe refuses a command line of more than 8191 characters. Both spellings in both tools are 136 rules,
/// over 11000 characters with an ordinary folder; these 44 leave room. Where even they do not, see `duty_fit`.
fn duty_rule_tools(cli: &str) -> [(&'static str, String); 2] {
    if cfg!(windows) {
        [("PowerShell", cli.replace('/', "\\")), ("Bash", cli.replace('\\', "/"))]
    } else {
        [("PowerShell", cli.to_owned()), ("Bash", cli.to_owned())]
    }
}
/// Which of the rules go along (see `duty_fit`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DutyRules {
    /// PowerShell's and Bash's.
    Both,
    /// PowerShell's only: where with Bash's too the command line would be too long. On Windows the Skill hands the
    /// agent its commands written for PowerShell, with `\`; one typed in Bash is then refused (more is refused, not
    /// more let through).
    PowerShellOnly,
}
impl DutyRules {
    /// How many rules there are of this kind: for each tool, each command exactly and with arguments.
    pub const fn count(self) -> usize {
        let tools = match self { DutyRules::Both => 2, DutyRules::PowerShellOnly => 1 };
        tools * DUTY_ALLOWED_COMMANDS.len() * 2
    }
}
/// What a duty session may run without asking (`--allowedTools`): Dazi's command line at its own full path, with one
/// of `DUTY_ALLOWED_COMMANDS` right after it, either alone (`python "<dazi.py>" duty`) or followed by a blank and
/// whatever arguments (`python "<dazi.py>" duty *`).
///
/// Nothing in front of the path may vary and nothing may come between it and the command. With a `*` there (a rule such
/// as `python *dazi.py*`), `python -c "<any code>" dazi.py` is let through, and the session that runs it is
/// one nobody watches, working through what colleagues send: anything at all could be run on this computer. The
/// command is never a prefix either: `goal*` would let in `goal-close` and `goal-start`. Options between the path and
/// the command (`--project …`) are not let through.
///
/// Measured on Claude Code 2.1.332 (2026-11-30) with rules written this way: `python "<path>" duty` runs, and these are
/// all refused: `python -c "print(1)" "<path>"`, `… duty; New-Item …`, `… duty $(New-Item …)`,
/// `… duty-skip abc | Out-File …`, `… send 某人 你好`, and in Bash `… ; touch …` and `… "$(touch …)"`.
pub fn duty_rules(cli: &Path, which: DutyRules) -> Vec<String> {
    let text = cli.to_string_lossy();
    let mut rules = Vec::with_capacity(which.count());
    for (tool, path) in duty_rule_tools(&text) {
        if which == DutyRules::PowerShellOnly && tool != "PowerShell" {
            continue;
        }
        for command in DUTY_ALLOWED_COMMANDS {
            rules.push(format!("{tool}(python \"{path}\" {command})"));
            rules.push(format!("{tool}(python \"{path}\" {command} *)"));
        }
    }
    rules
}
/// The built-in tools a duty session has (`--tools`): the two shells, and Skill, from which it knows what
/// 开始搭子值守 asks of it. With the rules alone, Read, Glob, Grep, Agent and Skill were all there to use (measured on
/// Claude Code 2.1.332, 2026-12-01): a file of the folder could be read and sent on.
pub const DUTY_TOOLS: &str = "PowerShell,Bash,Skill";
/// The file of the client's own the duty session's settings are written to (`--settings`), beside `wake-log.jsonl`.
pub const DUTY_SETTINGS_FILE: &str = "duty-settings.json";
/// What a duty session may do without asking, the same for the start and for every continuation (both are made
/// from this). `dontAsk`: what is not allowed is refused, not asked about, as nobody is there to answer.
/// `--setting-sources user`: of the settings files, only the person's own (`~/.claude/settings.json`) is read, not
/// those of the folder the session runs in, which may allow far more or bring hooks of their own.
/// `--tools`: only `DUTY_TOOLS`. `--strict-mcp-config`: no MCP server at all. `--settings`: the client's own file
/// (`duty_settings`), whose one hook has Dazi's command line pass or stop every shell command before it runs: a
/// command Claude takes for one that only reads (`Get-Content`, `type`, `ls`) is run without asking, the rules or
/// not. Then `duty_rules`.
///
/// What the person's own settings allow still holds: a wide rule of theirs there is not undone by this.
pub fn duty_permission_args(cli: &Path, settings: &Path, which: DutyRules) -> Vec<String> {
    let mut args: Vec<String> = ["--permission-mode", "dontAsk", "--setting-sources", "user", "--tools", DUTY_TOOLS, "--strict-mcp-config", "--settings"].map(String::from).into();
    args.push(settings.to_string_lossy().into_owned());
    args.push("--allowedTools".into());
    args.extend(duty_rules(cli, which));
    args
}
/// The same, as it is written in the log: the rules are many and name this computer's folders, so only how many;
/// the settings file by what it is.
fn duty_permissions_shown(which: DutyRules) -> String {
    let rules = match which {
        DutyRules::Both => crate::i18n::render("duty.rulesShown", &[("count", &which.count())]),
        DutyRules::PowerShellOnly => crate::i18n::render("duty.rulesShownPowerShell", &[("count", &which.count())]),
    };
    format!("--permission-mode dontAsk --setting-sources user --tools {DUTY_TOOLS} --strict-mcp-config --settings {} --allowedTools {rules}", crate::i18n::t("duty.settingsShown"))
}
/// The program the gate is run with: `python`, like the rules. The client looks it up on PATH and runs the gate in its
/// self-test and in the hook with what it found there, by its full path (see `duty_settings`).
pub const DUTY_GATE_PROGRAM: &str = "python";
/// How long the gate gets for one command, in the hook (`timeout`, in seconds) and in the self-test.
pub const DUTY_GATE_SECS: u64 = 10;
/// The path to Dazi's command line as the gate is given it: the way PowerShell takes it (`\` on Windows), like the
/// rules.
fn gate_path(cli: &Path) -> String {
    let text = cli.to_string_lossy();
    if cfg!(windows) { text.replace('/', "\\") } else { text.into_owned() }
}
/// The arguments the gate is run with after `DUTY_GATE_PROGRAM`: `"<dazi.py>" hook duty-gate`. The hook's command
/// (`duty_settings`) and the client's self-test of it (`Worker::gate_selftest`) are both made from this.
pub fn duty_gate_args(cli: &Path) -> Vec<String> {
    vec![gate_path(cli), "hook".into(), "duty-gate".into()]
}
/// A Skill other than Dazi's, as the self-test asks the gate to load it (`duty_gate_probes`): to be stopped.
pub const DUTY_GATE_OTHER_SKILL: &str = "dazi-selftest-other";
/// What the self-test hands the gate on standard input, in turn, as Claude hands a hook a tool it is about to use, each
/// with what it is called in the log and the exit code it must come back with: a command that is not Dazi's, in
/// PowerShell and in Bash, is stopped (2); a Skill other than Dazi's is stopped (2: a gate that stops shell commands alone
/// would let the session load any Skill); one plain call of this dazi.py with an allowed command is let through (0).
/// The last comes last: an old Skill without the gate answers 2 to everything (its argument parser to `hook`). `duty`,
/// not `duty-start`: the gate marks a `duty-start` it lets through.
pub fn duty_gate_probes(cli: &Path) -> [(&'static str, String, i32); 4] {
    let session = "dazi-selftest";
    let shell = |tool: &str, command: String| serde_json::json!({ "tool_name": tool, "tool_input": { "command": command }, "session_id": session }).to_string();
    let skill = serde_json::json!({ "tool_name": "Skill", "tool_input": { "skill": DUTY_GATE_OTHER_SKILL }, "session_id": session }).to_string();
    [
        ("whoami", shell("PowerShell", "whoami".into()), 2),
        ("Bash whoami", shell("Bash", "whoami".into()), 2),
        (crate::i18n::t("duty.probeOtherSkill"), skill, 2),
        ("duty", shell("PowerShell", format!("{DUTY_GATE_PROGRAM} \"{}\" duty", gate_path(cli))), 0),
    ]
}
/// What a shell reads otherwise inside double quotes, in bash, PowerShell or cmd.exe: a quote, a variable, a command in
/// backquotes, cmd's `%` and `!` (`duty_python`).
const NOT_IN_A_HOOK_PATH: &str = "\"$`%!";
/// The python found on PATH (`DUTY_GATE_PROGRAM`), as the gate may be run with it: not where its path holds a character a
/// shell reads otherwise inside double quotes (`NOT_IN_A_HOOK_PATH`), two backslashes in a row (which bash takes for one)
/// or a control character. Claude hands the hook's command (`duty_gate_command`, the path in double quotes) to a shell,
/// which would read such a path otherwise than the self-test, which starts python directly; and a hook that cannot run
/// lets every tool through. None then, as for no python at all.
pub fn duty_python(found: Option<PathBuf>) -> Option<PathBuf> {
    let python = found?;
    let text = python.to_string_lossy();
    if text.chars().any(|c| c.is_control() || NOT_IN_A_HOOK_PATH.contains(c)) || text.contains("\\\\") {
        eprintln!("[dazi-desktop] 值守：python 的路径里有命令行会另作解释的字符，不拿它跑命令关卡");
        return None;
    }
    Some(python)
}
/// The hook's command: `python`, as the self-test found it (`python`, its full path), in quotes, then the gate's
/// arguments (`duty_gate_args`), the path to dazi.py in quotes too: `"<python>" "<dazi.py>" hook duty-gate`. So the
/// hook runs the very program the self-test ran, whatever PATH Claude happens to have.
pub fn duty_gate_command(cli: &Path, python: &Path) -> String {
    let mut command = vec![format!("\"{}\"", python.to_string_lossy())];
    command.extend(duty_gate_args(cli).into_iter().enumerate().map(|(n, arg)| if n == 0 { format!("\"{arg}\"") } else { arg }));
    command.join(" ")
}
/// The duty session's settings (`--settings`): one PreToolUse hook, on every tool (`*`), that runs the gate of Dazi's
/// command line (`duty_gate_command`), `DUTY_GATE_SECS` at most. The gate lets through one plain call of this very
/// dazi.py with an allowed command and stops every other shell command (exit code 2); of the other tools it lets
/// through the Dazi Skill and the end of the conversation, and stops the rest (an older gate lets every tool that is
/// not a shell through: the session goes on as before with it). And `disableAllHooks: false`, over a person's own
/// settings that switch every hook off (`--settings` comes before them). Put together as JSON by serde, never by hand.
///
/// Claude takes only exit code 2 for a stop. A gate that cannot run (a Dazi Skill without the gate, `dazi.py hook
/// duty-gate`; no python that works; a crash; out of time) lets every command through: the client tries it before
/// starting a duty session (`Worker::gate_selftest`), which is how it knows the Skill has the gate (it goes by no
/// version number), and Dazi's command line says so at `duty-start` as well.
pub fn duty_settings(cli: &Path, python: &Path) -> serde_json::Value {
    serde_json::json!({
        "disableAllHooks": false,
        "hooks": {
            "PreToolUse": [{
                "matcher": "*",
                "hooks": [{ "type": "command", "command": duty_gate_command(cli, python), "timeout": DUTY_GATE_SECS }],
            }],
        },
    })
}
/// Writes the duty session's settings for `cli` and `python` to `settings`, unless the file says that already.
/// Ok(true) when it was written, Ok(false) when it was left as it was.
pub fn write_duty_settings(settings: &Path, cli: &Path, python: &Path) -> std::io::Result<bool> {
    let text = serde_json::to_string(&duty_settings(cli, python))?;
    if fs::read(settings).is_ok_and(|was| was == text.as_bytes()) {
        return Ok(false);
    }
    if let Some(dir) = settings.parent() {
        fs::create_dir_all(dir)?;
    }
    fs::write(settings, text)?;
    Ok(true)
}
/// 值守: what the page is told when the settings file could not be written, and what the person is told when a seat
/// on duty was not continued for that.
pub fn duty_no_settings() -> &'static str { crate::i18n::t("duty.noSettings") }
pub fn duty_no_settings_resume() -> &'static str { crate::i18n::t("duty.noSettingsResume") }
/// 值守: what the page is told when the gate's self-test did not come out right, and what the person is told when a
/// seat on duty was not continued for that.
pub fn duty_gate_off() -> &'static str { crate::i18n::t("duty.gateOff") }
pub fn duty_gate_off_resume() -> &'static str { crate::i18n::t("duty.gateOffResume") }
/// The start of duty, as it is written in the log: the sentence is a placeholder too.
pub fn duty_start_shown(which: DutyRules) -> String {
    crate::i18n::render("duty.startCommand", &[("permissions", &duty_permissions_shown(which)), ("name", &duty_session_name())])
}

// ---- 值守: whether the command fits on a Windows command line ----
//
// Every rule carries the full path to Dazi's command line, so a longer path makes the command line longer 44 times
// over. It is counted before anything is started, the way it is really put together (`windows_command_line`, the
// very text the process is given: see `pass_args` in wake_runtime).

/// The longest command line a program installed as a `.cmd` is started with: cmd.exe takes 8191 characters, and the
/// `.cmd` (npm's `claude.cmd`) runs the real program from there with the same arguments behind a path of its own.
pub const BATCH_LINE_MAX: usize = 8000;
/// The longest for a program (`takes_program_args`): 32767 with the closing zero.
pub const EXE_LINE_MAX: usize = 32766;
/// How long a command line may be for this program, or None where it is not counted (not Windows). Only a program
/// that takes its arguments as a program does gets the longer limit; anything else is held to cmd.exe's.
pub fn command_line_limit(program: &Path) -> Option<usize> {
    cfg!(windows).then(|| if takes_program_args(program) { EXE_LINE_MAX } else { BATCH_LINE_MAX })
}
/// One argument as it is written into a Windows command line: as it is where nothing in it calls for quotes (for a
/// `.cmd`: what std leaves as it is too), else `windows_quoted`. None for a `.cmd` where cmd.exe would act on it.
pub fn windows_arg(arg: &str, batch: bool) -> Option<String> {
    let plain = !arg.is_empty()
        && if batch {
            !arg.ends_with('\\') && arg.chars().all(|c| (!c.is_ascii() && !c.is_control()) || c.is_ascii_alphanumeric() || "#$*+-./:?@\\_".contains(c))
        } else {
            !arg.contains([' ', '\t', '"'])
        };
    let written = if plain { arg.to_owned() } else { windows_quoted(arg) };
    (!batch || cmd_leaves_alone(&written)).then_some(written)
}
/// The arguments as they are written into the command line, each with the blank in front of it; None when one of
/// them cannot be written for cmd.exe (then nothing is started: see `pass_args`).
pub fn windows_args(args: &[String], batch: bool) -> Option<String> {
    args.iter().map(|arg| windows_arg(arg, batch).map(|written| format!(" {written}"))).collect()
}
/// The whole command line Windows is given to start `program` with `args`, as std puts it together around the
/// arguments the client writes (by cmd.exe's rules unless `takes_program_args`): for a `.cmd` or `.bat` (`is_batch`,
/// as std tells it) the line cmd.exe is started with, `cmd.exe /e:ON /v:OFF /d /c ""<.cmd>"<args>"`; for anything
/// else `"<program>"<args>`. None as for `windows_args`.
pub fn windows_command_line(program: &Path, args: &[String]) -> Option<String> {
    let args = windows_args(args, !takes_program_args(program))?;
    let program_text = program.to_string_lossy();
    Some(if is_batch(program) { format!("cmd.exe /e:ON /v:OFF /d /c \"\"{program_text}\"{args}\"") } else { format!("\"{program_text}\"{args}") })
}
/// How long that is, the way Windows counts (UTF-16 units).
pub fn command_line_units(program: &Path, args: &[String]) -> Option<usize> {
    windows_command_line(program, args).map(|line| line.encode_utf16().count())
}
/// How a duty command fits (`duty_fit`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DutyFit {
    /// The rules it goes with; None: too long even with PowerShell's alone, and not to be started.
    pub rules: Option<DutyRules>,
    /// How long the command line is with all the rules, and with PowerShell's alone (counted only where all did
    /// not fit); None where it is not counted, or cannot be written.
    pub full: Option<usize>,
    pub reduced: Option<usize>,
    /// The longest it may be; None where nothing is counted.
    pub limit: Option<usize>,
}
impl DutyFit {
    /// For the log, where all the rules did not fit: what was done, and the lengths counted. Never the rules.
    pub fn note(&self) -> String {
        let Some(limit) = self.limit else { return String::new() };
        let shown = |n: Option<usize>| n.map_or(crate::i18n::t("duty.lengthUnwritable").to_owned(), |n| crate::i18n::render("duty.lengthChars", &[("count", &n)]));
        let lengths: [(&str, &dyn std::fmt::Display); 3] = [("full", &shown(self.full)), ("reduced", &shown(self.reduced)), ("limit", &limit)];
        match self.rules {
            Some(DutyRules::Both) => String::new(),
            Some(DutyRules::PowerShellOnly) => crate::i18n::render("duty.fitReduced", &lengths),
            None => crate::i18n::render("duty.fitGaveUp", &lengths),
        }
    }
}
/// Which rules a duty command goes with on this computer: all of them where the command line `args` makes with them
/// fits what `program` can be given (`command_line_limit`: a `.cmd` far less than a program, so `program` is the one
/// really started, `claude_program`); else PowerShell's alone where that fits; else none, and the command is not run.
/// Elsewhere than on Windows: all of them.
pub fn duty_fit(program: &Path, args: impl Fn(DutyRules) -> Vec<String>) -> DutyFit {
    let Some(limit) = command_line_limit(program) else { return DutyFit { rules: Some(DutyRules::Both), full: None, reduced: None, limit: None } };
    let fits = |n: Option<usize>| n.is_some_and(|n| n <= limit);
    let full = command_line_units(program, &args(DutyRules::Both));
    if full.is_none() {
        // Not to be written for cmd.exe at all: not a matter of length, and not counted (`cmd_unsafe` says so).
        return DutyFit { rules: Some(DutyRules::Both), full, reduced: None, limit: Some(limit) };
    }
    if fits(full) {
        return DutyFit { rules: Some(DutyRules::Both), full, reduced: None, limit: Some(limit) };
    }
    let reduced = command_line_units(program, &args(DutyRules::PowerShellOnly));
    DutyFit { rules: fits(reduced).then_some(DutyRules::PowerShellOnly), full, reduced, limit: Some(limit) }
}
/// 值守: what the page is told when the command line would be too long even with PowerShell's rules alone.
pub fn duty_too_long() -> &'static str { crate::i18n::t("duty.tooLong") }
/// And what the person is told when a seat on duty could not be continued for that.
pub fn duty_too_long_resume() -> &'static str { crate::i18n::t("duty.tooLongResume") }
/// 值守: what the person is told when a seat on duty is to be continued and Dazi's command line cannot be found.
pub fn duty_no_cli() -> &'static str { crate::i18n::t("duty.noCliResume") }
/// 值守: what the person is told when a seat on duty is to be continued and their own Claude settings let any
/// command through (`wide_allow`).
pub fn duty_wide_resume() -> &'static str { crate::i18n::t("duty.wideResume") }

// ---- 值守: what the person's own Claude settings allow ----
//
// `--setting-sources user` keeps the duty session to the person's own settings, and those still hold: a rule there
// that lets any command through lets it through in the duty session too. So before a duty session is started (and
// before one is continued) they are read, and only looked at, never changed.

/// Programs that run whatever they are given (`python -c …`, `sh -c …`, `node -e …`): a rule that begins with one
/// and ends with `*` lets any command through.
const INTERPRETERS: [&str; 9] = ["python", "python3", "py", "cmd", "powershell", "pwsh", "bash", "sh", "node"];
/// A wide rule is named to the page as written, this many characters at most.
pub const WIDE_DETAIL_CHARS: usize = 80;
/// Whether this rule of `permissions.allow` lets any command through: `Bash` or `PowerShell` alone, or with nothing
/// but `*` and `:` in it (`Bash(*)`, `Bash(:*)`), or with one of `INTERPRETERS` at its start (as a path, with a
/// version or `.exe` too) and `*` at its end (`Bash(python:*)`, `Bash(python *)`, `PowerShell(pwsh *)`), with no more
/// than options between them (`Bash(python -c *)`, `Bash(cmd /c *)`). One that names what the program runs is not:
/// `Bash(python script.py *)` runs that script, with whatever arguments, and nothing else (the rules this client
/// writes for duty are like that).
pub fn is_wide_rule(rule: &str) -> bool {
    let rule = rule.trim();
    let (tool, inside) = match rule.split_once('(') {
        Some((tool, rest)) => match rest.strip_suffix(')') {
            Some(inside) => (tool.trim(), inside.trim()),
            None => return false,
        },
        None => (rule, ""),
    };
    if !matches!(tool, "Bash" | "PowerShell") {
        return false;
    }
    if inside.chars().all(|c| c == '*' || c == ':') {
        return true;
    }
    if !inside.ends_with('*') {
        return false;
    }
    // The program: up to a blank, a `*`, or the `:*` of a rule written the older way (not the `:` of `C:\`).
    let end = inside.char_indices().find(|&(at, c)| c == ' ' || c == '*' || (c == ':' && inside[at + 1..].starts_with('*'))).map_or(inside.len(), |(at, _)| at);
    let (first, rest) = inside.split_at(end);
    let program = first.rsplit(['/', '\\']).next().unwrap_or("").to_ascii_lowercase();
    let program = program.strip_suffix(".exe").unwrap_or(&program);
    if !INTERPRETERS.contains(&program.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.')) {
        return false;
    }
    // Between the program and the `*` at the end: options only (`-c`, `-m`, cmd's `/c`), or wildcards.
    let option = |word: &str| word.starts_with('-') || (word.starts_with('/') && word.len() <= 3 && !word[1..].contains(['/', '.']));
    rest.trim_end_matches(['*', ':']).split_whitespace().all(|word| word.contains('*') || option(word.trim_end_matches(':')))
}
/// What is read of `~/.claude/settings.json`: `permissions` and `disableAllHooks`, and nothing else. The rest of the
/// file (`env` least of all) is passed over as it is read, not kept anywhere, and never written to the log.
#[derive(Deserialize)]
struct UserSettings {
    permissions: Option<serde_json::Value>,
    #[serde(rename = "disableAllHooks")]
    disable_all_hooks: Option<serde_json::Value>,
}
/// 值守: what is made of the person's own Claude settings.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct UserSettingsCheck {
    /// Why they let any command through, if they do (see `read_wide_allow`).
    pub wide: Option<String>,
    /// They switch every hook off (`disableAllHooks: true`). Not a stop: the duty session's own settings put it back
    /// (`duty_settings`); it is written down.
    pub hooks_off: bool,
}
/// Where the person's own Claude settings are: `settings.json` in `CLAUDE_CONFIG_DIR` where Claude is told to keep its
/// settings there (the duty session is started with the client's environment, that variable included), else in
/// `.claude` of the person's folder.
pub fn claude_settings_file(config_dir: Option<String>, user: &Path) -> PathBuf {
    match config_dir.filter(|dir| !dir.trim().is_empty()) {
        Some(dir) => PathBuf::from(dir).join("settings.json"),
        None => user.join(".claude").join("settings.json"),
    }
}
/// 值守: what the person's own Claude settings (`claude_settings_file`) come to for duty. `Err` when the file is not there
/// or is not JSON: what to say of it in the log. The file is only read.
pub fn read_user_settings(user: &Path) -> Result<UserSettingsCheck, &'static str> {
    read_settings_file(&claude_settings_file(std::env::var("CLAUDE_CONFIG_DIR").ok(), user))
}
/// `read_user_settings` of that very file.
pub fn read_settings_file(file: &Path) -> Result<UserSettingsCheck, &'static str> {
    let text = match fs::read_to_string(file) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err("没有 Claude 的用户设置文件"),
        Err(_) => return Err("Claude 的用户设置文件读不了"),
    };
    let settings: UserSettings = serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|_| "Claude 的用户设置文件读不懂")?;
    let hooks_off = settings.disable_all_hooks == Some(serde_json::Value::Bool(true));
    let Some(permissions) = settings.permissions else { return Ok(UserSettingsCheck { wide: None, hooks_off }) };
    let wide = if permissions["defaultMode"].as_str() == Some("bypassPermissions") {
        Some("bypassPermissions".into())
    } else {
        let allow = permissions["allow"].as_array().into_iter().flatten().filter_map(|rule| rule.as_str());
        allow.into_iter().find(|rule| is_wide_rule(rule)).map(str::to_owned)
    };
    Ok(UserSettingsCheck { wide, hooks_off })
}
/// 值守: why the person's own Claude settings let any command through, if they do: `bypassPermissions` when
/// `permissions.defaultMode` is that, else the first rule of `permissions.allow` that `is_wide_rule`, as written, whole
/// (the page is shown `WIDE_DETAIL_CHARS` of it at most). `Err` as for `read_user_settings`. (Duty itself goes by
/// `wide_allow`.)
#[cfg(test)]
pub fn read_wide_allow(user: &Path) -> Result<Option<String>, &'static str> {
    read_user_settings(user).map(|check| check.wide)
}
/// The same, as duty goes by it: a file that is not there, or not JSON, has no wide rule (a line in the log says so).
/// Every hook switched off there is written down in the log as well, not stopped at (see `UserSettingsCheck`).
pub fn wide_allow(user: &Path) -> Option<String> {
    match read_user_settings(user) {
        Ok(check) => {
            if check.hooks_off {
                eprintln!("[dazi-desktop] 值守：Claude 的用户设置关掉了所有钩子（disableAllHooks），值守的设置文件里的 disableAllHooks: false 压过它");
            }
            check.wide
        }
        Err(why) => {
            eprintln!("[dazi-desktop] 值守：{why}，按没有宽放行处理");
            None
        }
    }
}
#[derive(Default)]
pub struct PlanCtx {
    pub codex_bin: Option<PathBuf>,
    pub claude_bin: Option<PathBuf>,
    pub doubao_bin: Option<PathBuf>,
    pub claude_cwd: Option<PathBuf>,
    /// The Codex session's own folder; without it codex runs where the client happens to be.
    pub codex_cwd: Option<PathBuf>,
    /// This codex lists --skip-git-repo-check on exec resume (an older one is called without it).
    pub codex_skip_git: bool,
    pub antigravity_running: bool,
    /// 值守: Claude's Dazi command line (`duty_cli`). A seat on duty is continued only where it is found.
    pub duty_cli: Option<PathBuf>,
    /// 值守: where the duty session's settings file is (`DUTY_SETTINGS_FILE` in the client's folder). The round writes
    /// it before a seat on duty is continued (`write_duty_settings`).
    pub duty_settings: Option<PathBuf>,
    /// 值守: the person's own Claude settings let any command through (`wide_allow`). A seat on duty is not continued
    /// then: the person is told, and starts duty again themselves.
    pub duty_wide: bool,
    /// 值守: this seat on duty is not in the configured server's instance folder (`duty_home`), or the command line there
    /// is not signed in to that server. It is not continued then: the person is told.
    pub duty_elsewhere: bool,
}
/// A resume run from a folder that is neither a git repository nor trusted fails at once without this
/// ("Not inside a trusted directory and --skip-git-repo-check was not specified.").
pub const SKIP_GIT: &str = "--skip-git-repo-check";
#[derive(Default)]
pub struct WakePlan {
    pub agent: String,
    pub method: &'static str,
    pub program: Option<PathBuf>,
    pub args: Vec<String>,
    pub stdin: Option<String>,
    pub cwd: Option<PathBuf>,
    pub open_url: Option<String>,
    pub notify: Option<String>,
    pub display: String,
    /// Set for the program on top of the client's own environment: a duty session's `DUTY_ENV`, nothing for the rest.
    pub env: Vec<(String, String)>,
    /// 值守: a duty session started or continued, or the gate's self-test. What the client itself was started with
    /// that names a Dazi login or a duty (`DUTY_ENV_CLEARED`) is not passed on to it (see `Worker::spawn`).
    pub duty: bool,
    pub capture_stdout: bool,
    pub dispatch: bool,
    pub keep_stdin: bool,
}
fn identifier(id: &str) -> bool {
    !id.is_empty()
        && !id.starts_with('-')
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-.".contains(&c))
        && id != "."
        && id != ".."
}
pub fn build_plan(s: &SeatFile, r: Reason, c: &PlanCtx) -> WakePlan {
    let agent = s.agent.as_deref().unwrap_or("");
    let session = s.session.as_deref().unwrap_or("");
    let group = s.group.as_deref().unwrap_or("");
    let mut p = WakePlan {
        agent: agent.into(),
        method: crate::i18n::t("wake.notifyUser"),
        ..Default::default()
    };
    // 值守: a seat on duty, whichever agent's, is continued in the background only where the client itself started it
    // behind the gate (only Claude is ever started so: a seat on duty of Codex's or Antigravity's is the person's own
    // conversation), with a duty number Dazi's command line takes, and for the server the client is configured for. Any other
    // is not continued, nor its application opened: that conversation's history is the person's, and it is not carried
    // on unwatched with colleagues' messages coming in. The person is told.
    if let Some(why) = duty_not_continued(s, c) {
        p.notify = Some(why.into());
        return p;
    }
    let msg = wake_message(group);
    let hint = match agent {
        "antigravity" => {
            if !c.antigravity_running {
                p.method = crate::i18n::t("wake.openAntigravity");
                p.open_url = Some("antigravity://".into());
                p.display = "antigravity://".into()
            }
            crate::i18n::t("wake.antigravityNotWaiting").into()
        }
        "claude" if r != Reason::SessionGone => crate::i18n::render("wake.returnToClaude", &[("reason", &r.label())]),
        _ if !identifier(session) || !identifier(group) => crate::i18n::t("wake.invalidSeat").into(),
        "codex" => {
            p.program = codex_program(s, c);
            if p.program.is_some() {
                p.args = vec!["exec".into(), "resume".into()];
                if c.codex_skip_git {
                    p.args.push(SKIP_GIT.into());
                }
                p.args.extend([session.into(), "-".into()]);
                p.cwd = c.codex_cwd.clone();
                p.stdin = Some(msg + "\n");
                p.method = "codex exec resume";
                p.display = crate::i18n::t("wake.codexCommand").into();
                return p;
            }
            crate::i18n::t("wake.codexMissing").into()
        }
        "claude" if c.claude_bin.is_some() && c.claude_cwd.is_some() => match (is_duty_seat(s), c.duty_cli.as_deref()) {
            // (A seat on duty not started behind the gate, of another server, or with a number not well formed never
            // comes this far: `duty_not_continued`.)
            // 值守 without Dazi's command line: there is nothing to allow, and the session could not do its duty. It is
            // not continued; the person is told.
            (true, None) => duty_no_cli().into(),
            // 值守 where the person's own settings let any command through: not continued in the background, where
            // nobody would see it run under them.
            (true, Some(_)) if c.duty_wide => duty_wide_resume().into(),
            // 值守 without a place for its settings file: not continued without the gate it carries.
            (true, Some(_)) if c.duty_settings.is_none() => duty_no_settings_resume().into(),
            (true, Some(cli)) => {
                // 值守: the session is continued with what it was started with, or it could not run Dazi's commands
                // with nobody there to allow them. As many of the rules as the command line takes (`duty_fit`).
                let program = c.claude_bin.clone().unwrap_or_default();
                let settings = c.duty_settings.as_deref().unwrap_or(Path::new(""));
                let fit = duty_resume_fit(&program, cli, settings, session, &msg);
                let Some(which) = fit.rules else {
                    // Too long even with PowerShell's alone: not continued. The log says how long it came out.
                    p.display = crate::i18n::render("duty.resumeShown", &[("note", &fit.note())]);
                    return WakePlan { notify: Some(duty_too_long_resume().into()), ..p };
                };
                let args = duty_resume_args(cli, settings, which, session, &msg);
                if cmd_unsafe(&program, &args) {
                    // Not to be handed to cmd.exe whole: not continued, rather than continued with what the program
                    // would read otherwise. (The duty arguments are fixed words: this is not expected to happen.)
                    return WakePlan { notify: Some(duty_unsafe_resume().into()), ..p };
                }
                p.args = args;
                p.program = Some(program);
                p.cwd = c.claude_cwd.clone();
                p.method = "claude --bg --resume";
                p.display = crate::i18n::render("duty.resumeCommand", &[("permissions", &duty_permissions_shown(which)), ("note", &fit.note())]);
                // The duty's number goes along every time it is continued: Dazi's command line takes a seat started
                // behind the gate for duty only in a process that carries it (an older client, which knows nothing of
                // duty, continues the session without it, and the command line stops that duty then).
                p.env = duty_env();
                p.env.push((DUTY_ID_VARIABLE.into(), s.duty.clone().unwrap_or_default()));
                p.duty = true;
                return p;
            }
            (false, _) => {
                p.program = c.claude_bin.clone();
                p.cwd = c.claude_cwd.clone();
                p.method = "claude --bg --resume";
                p.args = vec!["--bg".into(), "--resume".into(), session.into(), msg];
                p.display = crate::i18n::t("wake.claudeCommand").into();
                return p;
            }
        },
        _ => crate::i18n::t("wake.claudeMissing").into(),
    };
    p.notify = Some(hint);
    p
}

// ---- 值守: the person switched 值守 on in the panel; Claude is started in the background with one fixed sentence ----

/// The method a start of duty is recorded with.
pub const DUTY_METHOD: &str = "claude --bg --permission-mode dontAsk";
/// What a duty session is started and continued with in its environment, beside the arguments: no CLAUDE.md of any
/// kind and no auto memory (Claude Code's `CLAUDE_CODE_DISABLE_CLAUDE_MDS`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY`). The
/// session runs in one of the person's own folders (`duty_candidates`): without these its context holds the person's
/// own CLAUDE.md and that folder's memory index, for colleagues' words to talk it into passing on (measured
/// 2026-12-01 on real Claude: it drew on a remembered detail in a suggestion to its owner; with these set, neither
/// was in its context, and the duty ran as before).
pub const DUTY_ENV: [(&str, &str); 2] = [("CLAUDE_CODE_DISABLE_CLAUDE_MDS", "1"), ("CLAUDE_CODE_DISABLE_AUTO_MEMORY", "1")];
fn duty_env() -> Vec<(String, String)> {
    DUTY_ENV.iter().map(|(key, value)| (key.to_string(), value.to_string())).collect()
}
/// The variable the duty the panel asked for (`duty/request`) is handed to the session in: Dazi's command line starts
/// that duty and no other with it (`duty_asked_for` in dazi.py), so that a start which comes after the person turned
/// that duty off starts nothing (the service answers DUTY_ENDED). Never on the command line.
pub const DUTY_ID_VARIABLE: &str = "DAZI_DUTY_ID";
/// What may stand as such a number: a letter or digit, then letters, digits and `-`, at most 64 (the command line takes
/// the same and nothing else). Anything else from the page is not passed on at all.
pub fn duty_id_ok(id: &str) -> bool {
    id.len() <= 64
        && id.bytes().next().is_some_and(|c| c.is_ascii_alphanumeric())
        && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
}
/// The plan for a start of duty, with the duty asked for in its environment (a number not well formed is not put there;
/// a start of duty without a well-formed one is refused before it comes this far: `Runtime::start_duty`).
pub fn with_duty_id(mut p: WakePlan, id: &str) -> WakePlan {
    if duty_id_ok(id) {
        p.env.push((DUTY_ID_VARIABLE.into(), id.into()));
    }
    p
}
/// What the page is told when it asks for duty to be started without the number of the duty it asked for, or with one
/// not well formed (`duty_id_ok`): nothing is started then. A session started without it could start a duty other than
/// the one the person switched on (one switched on since, or a new one), or one they have switched off meanwhile.
pub fn duty_no_id() -> &'static str { crate::i18n::t("duty.noId") }
/// 值守: what the client itself was started with that names a Dazi login, a project, a duty or a session, taken away
/// from what a duty session (and the gate's self-test) is started with: such a session goes by the instance folder the
/// client gives it (`DAZI_HOME`, see `duty_home`) and by the duty the panel asked for, not by what the client happens
/// to have. Dazi's command line would take `DAZI_TOKEN` (with `DAZI_URL`) over the login in that folder;
/// `DAZI_SESSION_ID` names another session (taken away from every Claude start already, here in any case of letters).
pub const DUTY_ENV_CLEARED: [&str; 5] = ["DAZI_TOKEN", "DAZI_URL", "DAZI_PROJECT", DUTY_ID_VARIABLE, "DAZI_SESSION_ID"];
/// Whether a variable of the client's own environment is one of `DUTY_ENV_CLEARED` (names in any case: Windows takes
/// them so).
pub fn duty_env_cleared(key: &str) -> bool {
    DUTY_ENV_CLEARED.iter().any(|name| key.eq_ignore_ascii_case(name))
}
/// 值守: what the page is told when the instance folder cannot be told as a whole path (`duty_home`): it is not used.
pub fn duty_no_home() -> &'static str { crate::i18n::t("duty.noHome") }
/// 值守: what the page is told when Dazi's command line in the instance folder is not signed in to the configured
/// server (`duty_home`): the duty session could not reach that duty.
pub fn duty_cli_not_signed_in() -> &'static str { crate::i18n::t("duty.cliNotSignedIn") }
/// …or is signed in to another server than the configured one: the duty session would work against that one.
pub fn duty_cli_other_server() -> &'static str { crate::i18n::t("duty.cliOtherServer") }
/// What is read of `credentials.json` in the instance folder: the address its login is for, and nothing else (the token in
/// the same file is passed over as the file is read, kept nowhere, and never written anywhere).
#[derive(Deserialize)]
struct SignedInTo {
    #[serde(rename = "platformApiBaseUrl")]
    platform: Option<String>,
}
/// 值守: the folder a duty session is started with: `home`, the instance folder of the one configured server
/// (`server::instance`, the folder every agent the client starts gets as its home), and only where the command line
/// there is signed in to that same server (the origin of its `platformApiBaseUrl` is `server`, the configured origin as
/// `Url::origin` writes it). Otherwise why not, for the page.
///
/// Absolute (against the client's own working folder, where the client's data folder was given relative): the folder
/// checked here is the one handed on, whatever folder the session is then started in.
pub fn duty_home(home: &Path, server: &str) -> Result<PathBuf, &'static str> {
    let home = std::path::absolute(home).map_err(|_| duty_no_home())?;
    let signed_in = fs::read_to_string(home.join("credentials.json")).ok()
        .and_then(|text| serde_json::from_str::<SignedInTo>(text.trim_start_matches('\u{feff}')).ok())
        .and_then(|file| file.platform)
        .and_then(|platform| url::Url::parse(platform.trim()).ok())
        .filter(|platform| platform.host_str().is_some())
        .map(|platform| platform.origin().ascii_serialization());
    match signed_in {
        None => Err(duty_cli_not_signed_in()),
        Some(origin) if origin != server => Err(duty_cli_other_server()),
        Some(_) => Ok(home),
    }
}
/// Whether two folders are the same one: as the system spells them where both can be found, else as written.
pub fn same_dir(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}
/// 值守: whether a seat on duty (its file at `seat`, in `<instance folder>/goals/`) is not in `here`, the configured
/// server's instance folder (`duty_home`), or there is no such folder signed in to it: it is not continued then
/// (`build_plan`).
pub fn duty_seat_elsewhere(seat: &Path, here: &Result<PathBuf, &'static str>) -> bool {
    !matches!((here, seat.parent().and_then(Path::parent)), (Ok(here), Some(home)) if same_dir(here, home))
}
/// Whether a variable of the client's own environment is not passed on to a program it starts for this agent: what
/// names another session (`env_strip_for`), and for a duty session (or the gate's self-test) what names a Dazi login, a
/// project or a duty (`duty_env_cleared`).
pub fn not_passed_on(agent: &str, duty: bool, key: &str) -> bool {
    env_strip_for(agent, key) || (duty && duty_env_cleared(key))
}
/// 值守: what the person is told of a seat on duty not continued because it is not of the server the client is configured
/// for, or because Dazi's command line in the instance folder is not signed in to that one (`duty_home`).
pub fn duty_other_server_resume() -> &'static str { crate::i18n::t("duty.otherServerResume") }
/// …of a seat on duty the person started in a conversation of their own (not behind the gate): not continued.
pub fn duty_manual_resume() -> &'static str { crate::i18n::t("duty.manualResume") }
/// …of a seat on duty whose duty number is not well formed (`duty_id_ok`): not continued.
pub fn duty_bad_seat_resume() -> &'static str { crate::i18n::t("duty.badSeatResume") }
/// 值守: why a seat on duty (`is_duty_seat`), whichever agent's, is not continued in the background: not started behind
/// the gate by the client (`gated` is not true; only Claude is started so, so any other agent's seat on duty), a duty
/// number Dazi's command line would not take, or another server than the configured one (`PlanCtx::duty_elsewhere`). None for a
/// seat that may be continued, and for every seat not on duty. A seat that says it was started behind the gate is taken
/// for one on duty whatever its number says: one without a number, or with a blank one, is not continued as an ordinary
/// seat (without the duty's limits) either.
pub fn duty_not_continued(s: &SeatFile, c: &PlanCtx) -> Option<&'static str> {
    if !is_duty_seat(s) && s.gated != Some(true) {
        return None;
    }
    if s.gated != Some(true) || s.agent.as_deref() != Some("claude") {
        Some(duty_manual_resume())
    } else if !s.duty.as_deref().is_some_and(duty_id_ok) {
        Some(duty_bad_seat_resume())
    } else if c.duty_elsewhere {
        Some(duty_other_server_resume())
    } else {
        None
    }
}
/// How a duty session is started in that folder: a new background session, Dazi's commands at `cli` allowed and its
/// settings at `settings` (see `duty_permission_args`; `which` of the rules: see `duty_start_fit`), the fixed sentence
/// as the last argument. Arguments are a list, never a shell line; nothing here comes from the page.
pub fn build_duty_plan(program: PathBuf, cwd: PathBuf, cli: &Path, settings: &Path, which: DutyRules) -> WakePlan {
    let mut args = vec!["--bg".to_owned()];
    args.extend(duty_permission_args(cli, settings, which));
    args.extend(["-n".into(), duty_session_name().into(), duty_message().into()]);
    WakePlan {
        agent: "claude".into(),
        method: DUTY_METHOD,
        program: Some(program),
        args,
        cwd: Some(cwd),
        display: duty_start_shown(which),
        env: duty_env(),
        duty: true,
        ..Default::default()
    }
}
/// How a seat on duty is continued: the duty permissions (`which` of the rules) in front of `--resume`.
pub fn duty_resume_args(cli: &Path, settings: &Path, which: DutyRules, session: &str, said: &str) -> Vec<String> {
    let mut args = vec!["--bg".to_owned()];
    args.extend(duty_permission_args(cli, settings, which));
    args.extend(["--resume".into(), session.into(), said.into()]);
    args
}
/// Which of the rules that goes with (`duty_fit`): the session and the words it is woken with are on the line too.
pub fn duty_resume_fit(program: &Path, cli: &Path, settings: &Path, session: &str, said: &str) -> DutyFit {
    duty_fit(program, |which| duty_resume_args(cli, settings, which, session, said))
}
/// Which of the rules the start of duty goes with, with this program and this command line (`duty_fit`). The folder
/// it is started in is not on the command line, so this holds for every folder tried.
pub fn duty_start_fit(program: &Path, cli: &Path, settings: &Path) -> DutyFit {
    duty_fit(program, |which| build_duty_plan(program.to_path_buf(), PathBuf::new(), cli, settings, which).args)
}

/// A duty session is tried in this many folders at most.
pub const DUTY_MAX_DIRS: usize = 5;
/// Of Claude's own session records, this many (the ones changed last) are looked at for a folder.
pub const DUTY_RECORDS: usize = 20;
/// And this many lines from the top of each.
pub const DUTY_RECORD_LINES: usize = 50;

/// `canonicalize` on Windows answers with a `\\?\` path; a program started in a folder spelled that way may not
/// take it (cmd.exe does not), so the folder is spelled the usual way again.
fn plain_path(p: PathBuf) -> PathBuf {
    let plain = {
        let text = p.to_string_lossy();
        match (text.strip_prefix(r"\\?\UNC\"), text.strip_prefix(r"\\?\")) {
            (Some(share), _) => Some(PathBuf::from(format!(r"\\{share}"))),
            (None, Some(rest)) => Some(PathBuf::from(rest)),
            _ => None,
        }
    };
    plain.unwrap_or(p)
}
/// The folder as the system itself spells it (so one folder written two ways is one folder), if it is there.
fn real_dir(p: &Path) -> Option<PathBuf> {
    if !p.is_absolute() {
        return None;
    }
    match p.canonicalize() {
        Ok(real) => Some(plain_path(real)).filter(|d| d.is_dir()),
        // Not every drive can say how it spells a path; a folder that is there counts as it was written.
        Err(_) => p.is_dir().then(|| p.to_path_buf()),
    }
}
/// The `cwd` of every session `claude agents --json --all` lists. Read loosely: an entry without one is passed
/// over, and anything that is not a list gives none.
pub fn claude_agent_cwds(json: &str) -> Vec<PathBuf> {
    serde_json::from_str::<Vec<serde_json::Value>>(json)
        .unwrap_or_default()
        .iter()
        .filter_map(|v| v["cwd"].as_str().filter(|s| !s.is_empty()).map(PathBuf::from))
        .collect()
}
/// Claude's session records (`<projects>/<folder>/<session>.jsonl`), the ones changed last first. Told apart by
/// the times the folder listing gives; no record is opened for this.
fn recent_records(projects: &Path, most: usize) -> Vec<PathBuf> {
    let mut files: Vec<_> = fs::read_dir(projects)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|d| d.file_type().is_ok_and(|t| t.is_dir()))
        .flat_map(|d| fs::read_dir(d.path()).into_iter().flatten().flatten())
        .filter_map(|e| {
            let path = e.path();
            if !path.extension().is_some_and(|x| x == "jsonl") {
                return None;
            }
            let meta = e.metadata().ok()?;
            meta.is_file().then_some(())?;
            Some((meta.modified().ok()?, path))
        })
        .collect();
    files.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    files.truncate(most);
    files.into_iter().map(|(_, path)| path).collect()
}
/// The one field read out of a session record. Nothing else of a line is kept, or looked at.
#[derive(Deserialize)]
struct RecordLine {
    cwd: Option<String>,
}
/// The folder a session record names: the `cwd` of the first of its top lines that has one.
fn record_cwd(record: &Path, lines: usize) -> Option<PathBuf> {
    let f = fs::File::open(record).ok()?;
    BufReader::new(f)
        .lines()
        .take(lines)
        .map_while(Result::ok)
        .find_map(|line| serde_json::from_str::<RecordLine>(&line).ok()?.cwd)
        .filter(|cwd| !cwd.is_empty())
        .map(PathBuf::from)
}
/// The folders a new background Claude session may be started in, best first, at most `DUTY_MAX_DIRS`.
///
/// Claude's command line starts a background session only in a folder the person has trusted there, and the
/// client cannot ask it which those are. So these are the folders Claude has been seen working in: (1) the `cwd`
/// of this computer's Claude seats, (2) `live`, the `cwd` of the sessions `claude agents --json --all` lists
/// (see `claude_agent_cwds`; empty when that could not be run), (3) the `cwd` named in the session records under
/// `projects` (`~/.claude/projects`) that were changed last.
///
/// Left out: a folder that is not there, the person's own folder `user` itself (Claude trusts it for one session
/// at a time only) and anything under `temp` (the system's folder for temporary files). Each folder is spelled the
/// way the system spells it, without the `\\?\` Windows puts in front, and is in the list once.
///
/// Whether Claude does trust a folder is only known by trying: see `Worker::start_in_trusted_dir`.
pub fn duty_candidates(seats: &[SeatFile], live: &[PathBuf], projects: &Path, user: &Path, temp: &Path) -> Vec<PathBuf> {
    let user = real_dir(user).unwrap_or_else(|| user.to_path_buf());
    let temp = real_dir(temp).unwrap_or_else(|| temp.to_path_buf());
    let mut found: Vec<PathBuf> = Vec::new();
    let add = |found: &mut Vec<PathBuf>, named: &Path| {
        let Some(dir) = real_dir(named) else { return };
        let temporary = !temp.as_os_str().is_empty() && dir.starts_with(&temp);
        if found.len() < DUTY_MAX_DIRS && dir != user && !temporary && !found.contains(&dir) {
            found.push(dir);
        }
    };
    for seat in seats.iter().filter(|s| s.agent.as_deref() == Some("claude")) {
        if let Some(cwd) = seat.cwd.as_deref() {
            add(&mut found, Path::new(cwd));
        }
    }
    for cwd in live {
        add(&mut found, cwd);
    }
    if found.len() < DUTY_MAX_DIRS {
        for record in recent_records(projects, DUTY_RECORDS) {
            if found.len() >= DUTY_MAX_DIRS {
                break;
            }
            if let Some(cwd) = record_cwd(&record, DUTY_RECORD_LINES) {
                add(&mut found, &cwd);
            }
        }
    }
    found
}
/// Which codex a wake runs: the one the seat file names if it passes `is_codex_program`, else the one on PATH.
pub fn codex_program(s: &SeatFile, c: &PlanCtx) -> Option<PathBuf> {
    s.codex
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .filter(|p| is_codex_program(p))
        .or_else(|| c.codex_bin.clone())
}
/// The folder a Codex session was started in: what the seat file registered, else the first line of the session's
/// own record under `<CODEX_HOME>/sessions`. Only a folder that still exists counts.
pub fn codex_cwd(s: &SeatFile, codex_home: &Path) -> Option<PathBuf> {
    s.cwd
        .as_deref()
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .or_else(|| codex_cwd_from_rollout(&codex_home.join("sessions"), s.session.as_deref()?))
}
pub fn codex_cwd_from_rollout(sessions: &Path, session: &str) -> Option<PathBuf> {
    if !identifier(session) {
        return None;
    }
    let suffix = format!("-{session}.jsonl");
    let mut dirs = vec![(sessions.to_path_buf(), 0u8)];
    while let Some((dir, depth)) = dirs.pop() {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for e in entries.flatten() {
            let path = e.path();
            let Ok(kind) = e.file_type() else { continue };
            if kind.is_dir() && depth < 4 {
                dirs.push((path, depth + 1));
                continue;
            }
            let name = e.file_name().to_string_lossy().into_owned();
            if !(kind.is_file() && name.starts_with("rollout-") && name.ends_with(&suffix)) {
                continue;
            }
            let Ok(f) = fs::File::open(&path) else { continue };
            let Some(Ok(line)) = BufReader::new(f).lines().next() else { continue };
            let cwd = serde_json::from_str::<serde_json::Value>(&line)
                .ok()
                .and_then(|v| v["payload"]["cwd"].as_str().map(PathBuf::from))
                .filter(|p| p.is_dir());
            if cwd.is_some() {
                return cwd;
            }
        }
    }
    None
}
/// The seat file names the Codex program; anything that can write that file must not be able to pick an arbitrary
/// executable. Only a program literally called codex is accepted, and a path only if it exists.
pub fn is_codex_program(p: &Path) -> bool {
    let name = p.file_name().map(|n| n.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    matches!(name.as_str(), "codex" | "codex.exe" | "codex.cmd")
        && (p.components().count() == 1 || p.is_file())
}
// ---- 一键交给 Agent: the person pressed 转给 AI on a message in the panel ----

/// The three agents a message can be handed to from the client.
pub const HANDOFF_AGENTS: [&str; 6] = ["claude", "codex", "antigravity", "workbuddy", "dsh", "doubao"];
/// The agent of that exact name, or none. Nothing else ever reaches a command line.
pub fn handoff_agent(name: &str) -> Option<&'static str> {
    HANDOFF_AGENTS.iter().copied().find(|a| *a == name)
}
/// Which agent a message goes to: the one picked in the panel for this message (the server has that one on
/// record); the client's 活怎么交给 AI setting only when the panel named none. A name that is not one of the three
/// is refused, never replaced by the default.
pub fn pick_handoff_agent(from_panel: Option<&str>, setting: &str) -> Result<&'static str, &'static str> {
    match from_panel {
        Some(name) => handoff_agent(name).ok_or(crate::i18n::t("agent.unsupported")),
        None => Ok(handoff_agent(setting).unwrap_or("claude")),
    }
}
pub fn agent_title(agent: &str) -> &'static str {
    match agent {
        "claude" => "Claude",
        "codex" => "Codex",
        "antigravity" => "Antigravity",
        "workbuddy" => "WorkBuddy",
        "doubao" => "Doubao",
        "dsh" => "DeepSeek Harness",
        _ => "Agent",
    }
}
/// A message number is a UUID: 8-4-4-4-12 hexadecimal digits.
pub fn is_message_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => c == b'-',
            _ => c.is_ascii_hexdigit(),
        })
}
/// What the person wrote in the reply box before pressing 转给 AI goes along, up to this many characters.
pub const NOTE_MAX_CHARS: usize = 500;
/// The note as it is passed on: control characters dropped (line breaks kept), trimmed, cut at the limit. Nothing
/// left: no note.
pub fn clean_note(text: &str) -> Option<String> {
    let kept: String = text.replace("\r\n", "\n").chars().filter(|c| matches!(c, '\n' | '\t') || !c.is_control()).collect();
    let kept = kept.trim();
    (!kept.is_empty()).then(|| kept.chars().take(NOTE_MAX_CHARS).collect())
}
/// Older panels omit the structured note. Recover it from their subsequent agent link
/// (`claude://code/new?q=处理知源消息 <编号>（补充说明：…）`, `codex://threads/new?prompt=…`), which the client
/// takes instead of opening: this reads the note out of it, for that message and no other.
pub fn note_from_link(link: &url::Url, id: &str) -> Option<String> {
    let said = link.query_pairs().find(|(key, _)| key == "q" || key == "prompt")?.1;
    let note = ["处理搭子消息", "处理知源消息"].iter()
        .find_map(|words| said.strip_prefix(&format!("{words} {id}（补充说明："))?.strip_suffix('）'))
        .or_else(|| said.strip_prefix(&format!("Handle Dazi message {id} (Additional instructions: "))?.strip_suffix(')'))?;
    clean_note(note)
}
/// How a panel's follow-up link to a hand-over opens, in either language and in the panels from before the rename.
pub const HANDOFF_LINK_PREFIXES: [&str; 3] = ["处理搭子消息 ", "Handle Dazi message ", "处理知源消息 "];
/// The words the Skill itself tells people to say, so every agent takes them the same way; a note follows on a
/// line of its own after 补充：. Where the words have to be one line (an agent installed as a .cmd takes no line
/// break in an argument; a notification), the note follows on the same line.
pub fn handoff_message(id: &str, note: Option<&str>, one_line: bool) -> String {
    handoff_message_in(crate::i18n::language(), id, note, one_line)
}
fn handoff_message_in(language: &str, id: &str, note: Option<&str>, one_line: bool) -> String {
    let prompt = crate::i18n::text(language, "handoff.prompt").replace("{id}", id);
    let Some(note) = note else { return prompt };
    let note = if one_line { note.split_whitespace().collect::<Vec<_>>().join(" ") } else { note.to_owned() };
    let extra = crate::i18n::text(language, "handoff.extra").replace("{note}", &note);
    format!("{prompt}{}{extra}", if one_line { " " } else { "\n" })
}
/// Build the Antigravity link that fills its home-page prompt without sending it.
pub fn antigravity_prompt_link(said: &str) -> String {
    let mut link = url::Url::parse("antigravity://open").expect("valid Antigravity URL");
    link.query_pairs_mut().append_pair("prompt", said);
    link.to_string().replace('+', "%20")
}
pub fn codex_prompt_link(said: &str) -> String {
    let mut link = url::Url::parse("codex://threads/new").expect("valid Codex URL");
    link.query_pairs_mut().append_pair("prompt", said);
    link.as_str().replace('+', "%20")
}
pub fn claude_prompt_link(said: &str) -> String {
    let mut link = url::Url::parse("claude://code/new").expect("valid Claude URL");
    link.query_pairs_mut().append_pair("q", said);
    link.as_str().replace('+', "%20")
}
/// The program's file name the way Windows takes it: dots and blanks at the end dropped (`claude.cmd.`, `claude.cmd `
/// and `claude.cmd...` are all `claude.cmd` to it), and in lower case.
fn name_as_windows_takes_it(program: &Path) -> String {
    program.file_name().map(|name| name.to_string_lossy().trim_end_matches(['.', ' ']).to_ascii_lowercase()).unwrap_or_default()
}
/// Whether std hands this program to cmd.exe to run: a `.cmd` or `.bat`, as Windows takes the name.
pub fn is_batch(program: &Path) -> bool {
    let name = name_as_windows_takes_it(program);
    name.ends_with(".cmd") || name.ends_with(".bat")
}
/// Whether the arguments are written for this program the way a program takes them (`windows_arg` for a program):
/// only where its name ends in `.exe` or `.com`, as Windows takes the name. Anything else (a `.cmd`, a `.bat`, no
/// extension, another one) is written for cmd.exe, and what cmd would act on is not written at all: std hands a
/// `.cmd` to cmd.exe even when the name ends in a dot or a blank, and an argument written for a program there
/// (`a&cd>pwned.txt`, unquoted) would be run by cmd.
pub fn takes_program_args(program: &Path) -> bool {
    let name = name_as_windows_takes_it(program);
    name.ends_with(".exe") || name.ends_with(".com")
}
/// Where npm puts the program its `claude.cmd` runs, from the `.cmd`'s own folder (the `.cmd` is one line:
/// `"%dp0%\node_modules\@anthropic-ai\claude-code\bin\claude.exe"   %*`).
const NPM_CLAUDE_EXE: [&str; 5] = ["node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"];
/// The claude program to start: npm's `claude.cmd` (or `.bat`) as the `claude.exe` it runs, where that is there
/// beside it; any other as it was found. Started directly, `claude.exe` is given its arguments exactly as the client
/// writes them (`windows_args`), with no cmd.exe in between: cmd takes 8191 characters at most, and some arguments
/// cannot be passed through it whole at all (`windows_arg`). The `.cmd` itself is not read; the program being there is
/// what counts.
pub fn claude_program(found: PathBuf) -> PathBuf {
    let npm_claude = matches!(name_as_windows_takes_it(&found).as_str(), "claude.cmd" | "claude.bat");
    match found.parent().map(|dir| NPM_CLAUDE_EXE.iter().fold(dir.to_path_buf(), |path, part| path.join(part))) {
        Some(exe) if npm_claude && exe.is_file() => exe,
        _ => found,
    }
}
/// Whether the arguments are written for cmd.exe for this program (`takes_program_args` says no) and one of them
/// cannot be handed to it whole (`windows_arg`): then it is not started at all (see `UnsafeForCmd` in wake_runtime).
/// Elsewhere than on Windows, never.
pub fn cmd_unsafe(program: &Path, args: &[String]) -> bool {
    cfg!(windows) && !takes_program_args(program) && windows_args(args, true).is_none()
}
/// What is said when that is so.
pub fn unsafe_for_cmd_text() -> &'static str { crate::i18n::t("process.unsafeForCmd") }
/// And what the person is told when a seat on duty could not be continued for that.
pub fn duty_unsafe_resume() -> &'static str { crate::i18n::t("duty.unsafeResume") }
/// One argument as a Windows program reads it back (the way std writes one for an `.exe`): in quotes, each `"` in it
/// as `\"`, and the backslashes right before a `"` (or the closing quote) doubled.
///
/// For a program installed as a `.cmd` (Claude through npm: `claude.cmd` runs `claude.exe` with `%*`), std writes a
/// `"` inside an argument as `""` instead, for cmd.exe's sake, and cmd passes that on as it is. How the program behind
/// reads `""` depends on it: Claude Code 2.1.332 (Bun 1.4.6) reads it as one argument, as the C runtime does; Bun
/// 1.3.10 ends the argument there (seen 2026-11-30 with a duty rule through such a `.cmd`: Node read it back whole,
/// Bun 1.3.10 in five pieces), and an older Claude built with it could be handed options that way. Written with
/// `\"`, all of them read it back whole.
pub fn windows_quoted(arg: &str) -> String {
    let mut out = String::from("\"");
    let mut backslashes = 0;
    for c in arg.chars() {
        match c {
            '\\' => backslashes += 1,
            '"' => {
                out.extend(std::iter::repeat('\\').take(backslashes * 2 + 1));
                backslashes = 0;
            }
            _ => {
                out.extend(std::iter::repeat('\\').take(backslashes));
                backslashes = 0;
            }
        }
        if c != '\\' {
            out.push(c);
        }
    }
    out.extend(std::iter::repeat('\\').take(backslashes * 2));
    out.push('"');
    out
}
/// Whether cmd.exe passes this text on as it is: no `%`, `!` or control character anywhere, and none of `^`, `&`,
/// `|`, `<`, `>`, `(`, `)` outside what cmd takes as quoted (for cmd every `"` opens or closes a quoted part, with a
/// `\` in front or not), and no quoted part left open at the end (it would run on into the next argument). Only text
/// like that is handed to a `.cmd` as the client writes it (`windows_arg`).
pub fn cmd_leaves_alone(text: &str) -> bool {
    let mut quoted = false;
    let calm = text.chars().all(|c| {
        if c == '"' {
            quoted = !quoted;
        }
        !(matches!(c, '%' | '!') || c.is_control() || (!quoted && "^&|<>()".contains(c)))
    });
    calm && !quoted
}
/// How a message is handed to an agent in a new conversation. None unless the agent is one of the three and the
/// number is a UUID. The program comes from where a wake finds it; arguments are a list, never a shell line.
pub fn build_handoff_plan(agent: &str, id: &str, note: Option<&str>, c: &PlanCtx, cwd: &Path) -> Option<WakePlan> {
    let agent = handoff_agent(agent)?;
    if !is_message_id(id) {
        return None;
    }
    let note = note.and_then(clean_note);
    let note = note.as_deref();
    let said = handoff_message(id, note, true);
    let title = agent_title(agent);
    let by_hand = crate::i18n::render("handoff.manualInstructions", &[("title", &title), ("said", &said)]);
    let mut p = WakePlan {
        agent: agent.into(),
        method: crate::i18n::t("wake.notifyUser"),
        ..Default::default()
    };
    match (agent, &c.claude_bin, &c.codex_bin) {
        ("claude", Some(bin), _) => {
            p.program = Some(bin.clone());
            // The note goes as the person wrote it, quotes and all. npm's claude.cmd is started as its claude.exe
            // (`claude_program`), which takes it whole; through a `.cmd` it goes whole too (`windows_arg`), or the
            // start ends without running anything (`UnsafeForCmd`).
            p.args = vec!["--bg".into(), handoff_message(id, note, is_batch(bin))];
            p.cwd = Some(cwd.into());
            p.method = "claude --bg";
            p.display = crate::i18n::t("handoff.claudeCommand").into();
        }
        ("codex", _, Some(bin)) => {
            p.program = Some(bin.clone());
            p.args = vec!["exec".into()];
            if c.codex_skip_git {
                p.args.push(SKIP_GIT.into());
            }
            p.args.push("-".into());
            p.stdin = Some(handoff_message(id, note, false) + "\n");
            p.cwd = Some(cwd.into());
            p.method = "codex exec";
            p.display = crate::i18n::t("handoff.codexCommand").into();
        }
        ("antigravity", _, _) => {
            p.method = crate::i18n::t("handoff.openAntigravity");
            p.open_url = Some(antigravity_prompt_link(&said));
            p.display = crate::i18n::t("handoff.antigravityLink").into();
            p.notify = Some(crate::i18n::render("handoff.antigravityDraft", &[("said", &said)]));
        }
        ("workbuddy", _, _) => {
            let mut link = url::Url::parse("workbuddy://task").expect("valid WorkBuddy URL");
            link.query_pairs_mut().append_pair("action", "start").append_pair("prompt", &handoff_message(id, note, false));
            p.open_url = Some(link.as_str().replace('+', "%20"));
            p.method = "WorkBuddy";
            p.display = crate::i18n::render("handoff.draftReady", &[("name", &title)]);
            p.notify = Some(p.display.clone());
        }
        ("dsh", _, _) => {
            p.open_url = Some("dsh://open".into());
            p.method = "DeepSeek Harness";
            p.display = crate::i18n::render("handoff.openManually", &[("name", &title)]);
            p.notify = Some(by_hand);
        }
        ("doubao", _, _) => {
            if let Some(bin) = &c.doubao_bin {
                p.program = Some(bin.clone());
                p.args = vec!["-p".into(), handoff_message(id, note, is_batch(bin))];
                p.cwd = Some(cwd.into());
                p.method = "doubao -p";
                p.display = crate::i18n::render("handoff.draftReady", &[("name", &title)]);
                #[cfg(target_os = "macos")]
                {
                    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| cwd.to_path_buf());
                    let path = doubao_child_path(bin, &std::env::var("PATH").unwrap_or_default(), &home);
                    p.env.push(("PATH".into(), path));
                }
            } else {
                p.notify = Some(by_hand);
            }
        }
        _ => p.notify = Some(by_hand),
    }
    Some(p)
}
pub const HANDOFF_LINK_SECS: u64 = 10;
pub const HANDOFF_PENDING_MAX_SECS: u64 = 150;
pub struct PendingLink {
    pub id: String,
    pub agent: String,
    pub since: Instant,
    pub done: Option<Instant>,
}
/// Old panels with no prompt can only be matched by agent, in registration order.
pub fn take_panel_link(pending: &mut Vec<PendingLink>, link: &url::Url, now: Instant) -> Option<PendingLink> {
    pending.retain(|p| now.saturating_duration_since(p.since) < Duration::from_secs(HANDOFF_PENDING_MAX_SECS)
        && !p.done.is_some_and(|t| now.saturating_duration_since(t) >= Duration::from_secs(HANDOFF_LINK_SECS)));
    let agent = handoff_agent(link.scheme())?;
    let text = link.query_pairs().find(|(key, value)| (key == "q" || key == "prompt") && !value.is_empty());
    let message_id = link.query_pairs().find(|(key, _)| key == "messageId").map(|(_, value)| value);
    let boundary = |c: char| !c.is_ascii_hexdigit() && c != '-';
    let index = pending.iter().position(|p| {
        if p.since > now || p.agent != agent { return false; }
        if let Some(id) = &message_id { return id == p.id.as_str(); }
        let Some((_, text)) = text.as_ref() else { return true };
        // The panel's follow-up to a hand-over the client took always opens with these words and the number. Any
        // other text is another link (a follow-up on someone's answer names the same message and is the panel's
        // alone to open), even when the number appears in it; a note may mention a different message.
        HANDOFF_LINK_PREFIXES.iter().any(|words| text.strip_prefix(words)
            .is_some_and(|rest| rest.split(boundary).next() == Some(p.id.as_str())))
    })?;
    Some(pending.remove(index))
}
pub fn env_to_strip(k: &str) -> bool {
    ["CLAUDE", "ANTHROPIC", "CODEX_COMPANION"]
        .iter()
        .any(|p| k.starts_with(p))
        || matches!(
            k,
            "DAZI_SESSION_ID" | "CODEX_THREAD_ID" | "CODEX_TOOL_CALL_ID"
        )
}
pub fn env_strip_for(agent: &str, key: &str) -> bool {
    let k = key.to_ascii_uppercase();
    match agent {
        "codex" => env_to_strip(&k),
        "claude" => matches!(
            k.as_str(),
            "CLAUDECODE"
                | "CLAUDE_CODE_SESSION_ID"
                | "CLAUDE_SESSION_ID"
                | "CLAUDE_CONVERSATION_ID"
                | "CLAUDE_CODE_ENTRYPOINT"
                | "DAZI_SESSION_ID"
        ),
        _ => false,
    }
}
/// What one incident of a seat is told apart by: the seat's file, why it is to be woken, and what it last said. A seat on
/// duty also by its duty and whether it was started behind the gate: a seat rewritten for another duty (or the same
/// session's duty started over) is another incident, and the check right before a wake (`still_needed`) turns down a
/// wake planned for the one before.
pub fn incident_key(path: &Path, r: Reason, s: &SeatFile) -> String {
    format!(
        "{}|{:?}|{:?}|{:?}|{:?}|{:?}",
        path.file_name().unwrap_or_default().to_string_lossy(),
        r,
        s.notified,
        s.turn_at,
        s.duty,
        s.gated
    )
}
#[derive(Default)]
pub struct Limiter {
    seen: HashSet<String>,
    attempts: HashMap<String, (u8, f64, bool)>,
    global: VecDeque<f64>,
}
#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    Wait,
    Go,
    Skip,
    Exhausted,
}
impl Limiter {
    pub fn forget_missing(&mut self, keys: &HashSet<String>) {
        self.seen.retain(|k| keys.contains(k))
    }
    pub fn seen_twice(&mut self, k: &str, now: f64) -> Decision {
        if self.seen.insert(k.into()) {
            return Decision::Wait;
        }
        let (count, last, alerted) = self.attempts.entry(k.into()).or_default();
        if *count >= 2 {
            if !*alerted {
                *alerted = true;
                return Decision::Exhausted;
            }
            return Decision::Skip;
        }
        self.global.retain(|t| now - t < 3600.);
        if (*count > 0 && now - *last < 600.) || self.global.len() >= 6 {
            return Decision::Skip;
        }
        *count += 1;
        *last = now;
        self.global.push_back(now);
        Decision::Go
    }
}
pub fn slept(prev: f64, now: f64, interval: u64) -> bool {
    now - prev > (3. * interval as f64).max(120.)
}
fn is_doubao_cli(path: &Path) -> bool {
    let Ok(metadata) = path.metadata() else { return false };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }
    metadata.is_file()
}

pub fn find_on_path(name: &str, path_var: &str, pathext: &str) -> Option<PathBuf> {
    // On Windows a program is found by its name plus an extension; elsewhere by its name alone.
    let mut exts = if cfg!(windows) { vec![".exe".to_owned(), ".cmd".into()] } else { vec![String::new()] };
    exts.extend(
        pathext
            .split(';')
            .filter(|e| e.starts_with('.'))
            .map(str::to_lowercase),
    );
    for dir in std::env::split_paths(path_var).filter(|p| p.is_absolute()) {
        for e in &exts {
            let p = dir.join(format!("{name}{e}"));
            if (name != "doubao" && p.is_file()) || (name == "doubao" && p.is_absolute() && is_doubao_cli(&p)) {
                return Some(p);
            }
        }
    }
    None
}
/// What `ps -axo pid=,comm=` prints (macOS, Linux): the process number and the program's path, one per line.
#[cfg_attr(windows, allow(dead_code))]
pub fn parse_ps(text: &str) -> HashMap<u32, String> {
    text.lines()
        .filter_map(|l| {
            let (pid, name) = l.trim_start().split_once(char::is_whitespace)?;
            Some((pid.parse().ok()?, name.trim().to_owned()))
        })
        .collect()
}
/// Whether that process is the Antigravity application: `Antigravity.exe` on Windows, a program inside
/// `Antigravity.app` on a Mac.
pub fn is_antigravity(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    name == "antigravity.exe" || name.contains("antigravity.app/") || name.rsplit('/').next() == Some("antigravity")
}
/// Where programs are looked for. An application started from the Finder or the Dock on a Mac gets a bare PATH,
/// without the places command-line tools are usually installed to; those are added after what PATH has.
pub fn search_path(path_var: &str, home: &Path, add_usual_dirs: bool) -> String {
    if !add_usual_dirs {
        return path_var.to_owned();
    }
    let mut dirs: Vec<String> = path_var.split(':').filter(|d| !d.is_empty()).map(str::to_owned).collect();
    let home = home.to_string_lossy();
    for extra in ["/opt/homebrew/bin".to_owned(), "/usr/local/bin".into(), format!("{home}/.local/bin"), format!("{home}/.claude/local"), format!("{home}/.npm-global/bin"), format!("{home}/.bun/bin"), format!("{home}/.cargo/bin")] {
        if !dirs.contains(&extra) {
            dirs.push(extra);
        }
    }
    dirs.join(":")
}
#[cfg(target_os = "macos")]
fn doubao_child_path(bin: &Path, path_var: &str, home: &Path) -> String {
    let mut path = search_path(path_var, home, true);
    if let Some(dir) = bin.parent().filter(|dir| dir.is_absolute()) {
        let dir = dir.to_string_lossy();
        if !path.split(':').any(|entry| entry == dir) {
            path.push(':');
            path.push_str(&dir);
        }
    }
    path
}

/// Detects which of `HANDOFF_AGENTS` are actually installed on this machine, checking both CLI binaries on
/// `search_path` and standard macOS `.app` bundles / Windows install paths. Pure helper for unit tests.
fn split_win_path_entries(raw: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    for ch in raw.chars() {
        match ch {
            '"' => in_quotes = !in_quotes,
            ';' if !in_quotes => {
                let s = cur.trim();
                if !s.is_empty() {
                    out.push(PathBuf::from(s));
                }
                cur.clear();
            }
            _ => cur.push(ch),
        }
    }
    let s = cur.trim();
    if !s.is_empty() {
        out.push(PathBuf::from(s));
    }
    out
}

pub fn detect_installed_agents_with(
    path_var: &str,
    home: &Path,
    is_mac: bool,
    is_win: bool,
    local_app_data: Option<&Path>,
    program_files: Option<&Path>,
    exists: impl Fn(&Path) -> bool,
) -> Vec<&'static str> {
    let search = search_path(path_var, home, !is_win);
    let path_dirs: Vec<PathBuf> = if is_win {
        split_win_path_entries(&search)
    } else {
        search.split(':').filter(|d| !d.is_empty()).map(PathBuf::from).collect()
    };
    let win_exts: Vec<String> = if is_win {
        let mut exts = vec![".exe".to_owned(), ".cmd".to_owned(), ".bat".to_owned()];
        if let Ok(pe) = std::env::var("PATHEXT") {
            for ext in pe.split(';').filter(|e| e.starts_with('.')).map(str::to_lowercase) {
                if !exts.contains(&ext) {
                    exts.push(ext);
                }
            }
        }
        exts
    } else {
        Vec::new()
    };
    let has_bin = |names: &[&str]| -> bool {
        path_dirs.iter().any(|dir| {
            names.iter().any(|n| {
                if exists(&dir.join(n)) {
                    return true;
                }
                is_win && !n.contains('.') && win_exts.iter().any(|ext| exists(&dir.join(format!("{n}{ext}"))))
            })
        })
    };
    let has_mac_app = |apps: &[&str]| -> bool {
        if !is_mac {
            return false;
        }
        let user_apps = home.join("Applications");
        apps.iter().any(|app| exists(&Path::new("/Applications").join(app)) || exists(&user_apps.join(app)))
    };
    let has_win_app = |rels: &[&str]| -> bool {
        if !is_win {
            return false;
        }
        [local_app_data, program_files].into_iter().flatten().any(|root| rels.iter().any(|rel| exists(&root.join(rel))))
    };
    let mut found = Vec::new();
    for &agent in &HANDOFF_AGENTS {
        let installed = match agent {
            "claude" => has_bin(&["claude"])
                || has_mac_app(&["Claude.app"])
                || has_win_app(&["AnthropicClaude\\claude.exe", "Programs\\Claude\\Claude.exe", "Claude\\Claude.exe"]),
            "codex" => has_bin(&["codex"])
                || has_mac_app(&["Codex.app"])
                || has_win_app(&["Microsoft\\WindowsApps\\codex.exe", "Programs\\Codex\\Codex.exe", "Codex\\Codex.exe"]),
            "antigravity" => has_bin(if is_win { &["agy", "antigravity", "Antigravity.exe"] } else { &["agy", "antigravity"] })
                || has_mac_app(&["Antigravity.app"])
                || has_win_app(&["Programs\\Antigravity\\Antigravity.exe", "Antigravity\\Antigravity.exe"]),
            "workbuddy" => has_bin(if is_win { &["workbuddy", "WorkBuddy.exe"] } else { &["workbuddy"] })
                || has_mac_app(&["WorkBuddy.app"])
                || has_win_app(&["Programs\\WorkBuddy\\WorkBuddy.exe", "WorkBuddy\\WorkBuddy.exe"]),
            "doubao" => has_bin(&["doubao"]),
            "dsh" => has_bin(if is_win { &["dsh", "DeepSeek Harness.exe"] } else { &["dsh"] })
                || has_mac_app(&["DeepSeek Harness.app"])
                || has_win_app(&["Programs\\DeepSeek Harness\\DeepSeek Harness.exe", "DeepSeek Harness\\DeepSeek Harness.exe"]),
            _ => false,
        };
        if installed {
            found.push(agent);
        }
    }
    found
}
pub fn detect_installed_agents(home: &Path) -> Vec<&'static str> {
    let path_var = std::env::var("PATH").unwrap_or_default();
    let local_app_data = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let program_files = std::env::var_os("ProgramFiles").map(PathBuf::from);
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut found = detect_installed_agents_with(
        &path_var,
        home,
        cfg!(target_os = "macos"),
        cfg!(windows),
        local_app_data.as_deref(),
        program_files.as_deref(),
        |p| p.exists(),
    );
    #[cfg(windows)]
    if !found.contains(&"codex") {
        if let Some(ref lad) = local_app_data {
            if let Ok(entries) = fs::read_dir(lad.join("Packages")) {
                let has_store_codex = entries.flatten().any(|e| {
                    e.file_name().to_string_lossy().starts_with("OpenAI.Codex_")
                });
                if has_store_codex {
                    found.push("codex");
                }
            }
        }
    }
    found
}

/// Non-blocking cache for `installed_agents` so `panel_client_settings` never stalls on slow network drives.
pub fn cached_installed_agents(home: PathBuf) -> Vec<&'static str> {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};
    static CACHE: OnceLock<Mutex<Option<(Instant, Vec<&'static str>)>>> = OnceLock::new();
    static REFRESHING: AtomicBool = AtomicBool::new(false);
    let cell = CACHE.get_or_init(|| Mutex::new(None));
    let (cached, needs_refresh) = match cell.lock() {
        Ok(guard) => match &*guard {
            Some((at, list)) => (Some(list.clone()), at.elapsed() >= Duration::from_secs(60)),
            None => (None, true),
        },
        Err(_) => (None, false),
    };
    if needs_refresh && !REFRESHING.swap(true, Ordering::SeqCst) {
        let h = home.clone();
        std::thread::spawn(move || {
            let list = detect_installed_agents(&h);
            if let Ok(mut guard) = cell.lock() {
                *guard = Some((Instant::now(), list));
            }
            REFRESHING.store(false, Ordering::SeqCst);
        });
    }
    if let Some(list) = cached {
        return list;
    }
    // First call before warm-up completes: wait briefly (<= 180ms) so fast local disks get real results immediately.
    for _ in 0..9 {
        std::thread::sleep(Duration::from_millis(20));
        if let Ok(guard) = cell.lock() {
            if let Some((_, ref list)) = *guard {
                return list.clone();
            }
        }
    }
    Vec::new()
}
pub fn claude_cwd_from_transcript(projects: &Path, session: &str) -> Option<PathBuf> {
    if !identifier(session) {
        return None;
    }
    for d in fs::read_dir(projects).ok()?.flatten() {
        let Ok(f) = fs::File::open(d.path().join(format!("{session}.jsonl"))) else {
            continue;
        };
        for line in BufReader::new(f).lines().take(200).map_while(Result::ok) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                if let Some(s) = v["cwd"].as_str() {
                    return Some(s.into());
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use Reason::*;
    use Verdict::*;
    fn seat(agent: &str) -> SeatFile {
        SeatFile {
            agent: Some(agent.into()),
            group: Some("demo-group".into()),
            session: Some("s".into()),
            turn: Some("idle".into()),
            turn_at: Some(0.),
            ..Default::default()
        }
    }
    #[test]
    fn claude_rules() {
        let mut s = seat("claude");
        let mut p = Probe::default();
        s.wait_pid = Some(10);
        p.alive_pids.insert(10);
        assert!(matches!(judge(&s, 0., &p, 8000.), Healthy(_)));
        p.alive_pids.clear();
        s.turn = Some("active".into());
        assert_eq!(judge(&s, 0., &p, 7199.), Busy);
        assert_eq!(judge(&s, 0., &p, 7200.), NotifyOnly(ProbeFailed));
        s.turn_at = None;
        assert!(matches!(judge(&s, 700., &p, 800.), Healthy(_)));
        p.claude_live = Some(HashMap::new());
        assert_eq!(judge(&s, 0., &p, 600.), Wake(SessionGone));
        assert!(matches!(judge(&s, 0., &p, 599.), Healthy(_)));
        let c = parse_claude_agents(r#"[{"sessionId":"s","pid":1,"cwd":"work","status":"idle"}]"#)
            .unwrap()
            .pop()
            .unwrap();
        p.claude_live.as_mut().unwrap().insert("s".into(), c);
        assert_eq!(judge(&s, 0., &p, 600.), NotifyOnly(NotWaiting));
        assert!(matches!(judge(&s, 0., &p, 599.), Healthy(_)));
        p.claude_live.as_mut().unwrap().get_mut("s").unwrap().status = "busy".into();
        assert_eq!(judge(&s, 0., &p, 900.), Busy);
    }
    #[test]
    fn codex_rules() {
        let mut s = seat("codex");
        let mut p = Probe::default();
        s.pid = Some(2);
        p.alive_pids.insert(2);
        assert_eq!(judge(&s, 0., &p, 900.), Healthy("看门程序正常"));
        s.notified = Some(2);
        s.fallback_started = Some(0.);
        assert_eq!(judge(&s, 0., &p, 900.), Healthy("看门程序在处理"));
        s.fallback_attempted = Some(true);
        assert_eq!(judge(&s, 0., &p, 899.), Healthy("看门程序在处理"));
        assert_eq!(judge(&s, 0., &p, 900.), Wake(NotTaken));
        p.alive_pids.clear();
        assert!(matches!(judge(&s, 0., &p, 599.), Healthy(_)));
        assert_eq!(judge(&s, 0., &p, 600.), Wake(WatcherGone));
        s.turn = Some("active".into());
        assert_eq!(judge(&s, 0., &p, 7199.), Busy);
        assert_eq!(judge(&s, 0., &p, 7200.), Wake(WatcherGone));
    }
    #[test]
    fn ag_rules() {
        let mut s = seat("antigravity");
        let mut p = Probe::default();
        s.notified = Some(1);
        s.turn = Some("active".into());
        assert_eq!(judge(&s, 0., &p, 599.), Busy);
        assert_eq!(judge(&s, 0., &p, 600.), Wake(NotTaken));
        s.notified = None;
        assert_eq!(judge(&s, 0., &p, 7200.), Wake(AppGone));
        s.turn = Some("idle".into());
        assert!(matches!(judge(&s, 0., &p, 599.), Healthy(_)));
        p.antigravity_running = true;
        assert!(matches!(judge(&s, 0., &p, 8099.), Healthy(_)));
        assert_eq!(judge(&s, 0., &p, 8100.), Wake(HookGone));
        assert_eq!(
            judge(&seat("other"), 0., &p, 9999.),
            Healthy("不认识的 Agent")
        );
    }
    #[test]
    fn plans() {
        let mut c = PlanCtx::default();
        let mut s = seat("codex");
        assert!(build_plan(&s, WatcherGone, &c)
            .notify
            .unwrap()
            .contains("Codex"));
        c.codex_bin = Some("path.exe".into());
        let p = build_plan(&s, WatcherGone, &c);
        assert_eq!(p.program, c.codex_bin);
        assert_eq!(p.args, ["exec", "resume", "s", "-"]);
        assert_eq!(p.stdin, Some(wake_message("demo-group") + "\n"));
        assert!(!p.display.contains("goal-wait"));
        s.codex = Some("codex.cmd".into());
        assert_eq!(
            build_plan(&s, WatcherGone, &c).program,
            Some("codex.cmd".into())
        );
        let s = seat("claude");
        c.claude_bin = Some("claude.exe".into());
        assert!(build_plan(&s, SessionGone, &c).program.is_none());
        c.claude_cwd = Some("work".into());
        let p = build_plan(&s, SessionGone, &c);
        assert_eq!(p.cwd, c.claude_cwd);
        assert_eq!(
            p.args,
            ["--bg", "--resume", "s", &wake_message("demo-group")]
        );
        assert!(!p.display.contains("goal-wait"));
        assert!(build_plan(&s, NotWaiting, &c).program.is_none());
        let s = seat("antigravity");
        assert_eq!(
            build_plan(&s, AppGone, &c).open_url.as_deref(),
            Some("antigravity://")
        );
        c.antigravity_running = true;
        assert!(build_plan(&s, HookGone, &c).open_url.is_none());
    }
    /// Where the tests take Claude's Dazi command line to be.
    const CLI: &str = if cfg!(windows) { r"C:\Users\someone\.claude\skills\dazi\scripts\dazi.py" } else { "/Users/someone/.claude/skills/dazi/scripts/dazi.py" };
    /// The same path the way Bash takes it.
    const CLI_BASH: &str = if cfg!(windows) { "C:/Users/someone/.claude/skills/dazi/scripts/dazi.py" } else { CLI };
    /// Where the tests take the duty session's settings file to be.
    const SETTINGS: &str = if cfg!(windows) { r"C:\Users\someone\AppData\Roaming\dev.dazi.desktop\instances\68747470733a2f2f70616e656c2e6578616d706c652e74657374\data\duty-settings.json" } else { "/Users/someone/Library/Application Support/dev.dazi.desktop/instances/68747470733a2f2f70616e656c2e6578616d706c652e74657374/data/duty-settings.json" };
    /// What comes after `--bg`, in this order, up to the rules (and the settings file after `--settings`).
    const DUTY_PREFIX: [&str; 11] = ["--bg", "--permission-mode", "dontAsk", "--setting-sources", "user", "--tools", "PowerShell,Bash,Skill", "--strict-mcp-config", "--settings", SETTINGS, "--allowedTools"];
    /// `--bg`, then the duty permissions for `CLI` and `SETTINGS`, then the rest.
    fn duty_args(rest: &[&str]) -> Vec<String> {
        let mut args: Vec<String> = DUTY_PREFIX.map(String::from).into();
        args.extend(duty_rules(Path::new(CLI), DutyRules::Both));
        args.extend(rest.iter().map(|a| a.to_string()));
        args
    }
    // 值守: the command is fixed, word for word (measured on Claude Code 2.1.332, 2026-11-30 and 12-01).
    #[test]
    fn the_duty_session_is_started_with_exactly_this_command() {
        let p = build_duty_plan(PathBuf::from("claude.cmd"), PathBuf::from("work"), Path::new(CLI), Path::new(SETTINGS), DutyRules::Both);
        assert_eq!(p.args, duty_args(&["-n", "搭子值守", "开始搭子值守"]));
        // The three that keep the session to the shells and Skill, with no MCP and with the gate, right after
        // `--setting-sources user`, in this order; the settings file right after `--settings`.
        assert_eq!(&p.args[..11], DUTY_PREFIX);
        assert_eq!((DUTY_TOOLS, DUTY_SETTINGS_FILE), ("PowerShell,Bash,Skill", "duty-settings.json"));
        assert_eq!(p.args.len(), 11 + DutyRules::Both.count() + 3);
        assert_eq!((duty_message(), duty_session_name()), ("开始搭子值守", "搭子值守"));
        assert_eq!(p.agent, "claude");
        assert_eq!(p.method, "claude --bg --permission-mode dontAsk");
        assert_eq!(p.program, Some("claude.cmd".into()));
        assert_eq!(p.cwd, Some("work".into()));
        // Started and nothing else: no text on standard input, no application opened, nobody notified.
        assert!(p.stdin.is_none() && p.open_url.is_none() && p.notify.is_none());
        // In the log the sentence and the rules are placeholders: the rules are many and name this computer's folders.
        assert_eq!(p.display, "claude --bg --permission-mode dontAsk --setting-sources user --tools PowerShell,Bash,Skill --strict-mcp-config --settings <值守设置文件> --allowedTools <值守放行规则 44 条> -n \"搭子值守\" <开始值守的话>");
        assert_eq!(p.display, duty_start_shown(DutyRules::Both));
        assert!(!p.display.contains(duty_message()) && !p.display.contains("dazi.py") && !p.display.contains("someone"));
    }
    // The sentence and the session's name are the client's language's (the Skill takes either, like the hand-over's
    // words); everything else on the command line is the same in both.
    #[test]
    fn the_duty_sentence_and_the_sessions_name_follow_the_clients_language() {
        assert_eq!((duty_message_in("zh-CN"), duty_session_name_in("zh-CN")), ("开始搭子值守", "搭子值守"));
        assert_eq!((duty_message_in("en"), duty_session_name_in("en")), ("Start Dazi duty", "Dazi duty"));
        // Tests run in Chinese, and the plan takes the language the client is in.
        let p = build_duty_plan(PathBuf::from("claude.exe"), PathBuf::from("work"), Path::new(CLI), Path::new(SETTINGS), DutyRules::Both);
        assert_eq!(p.args[p.args.len() - 3..], ["-n", duty_session_name(), duty_message()]);
        assert_eq!(p.args[..p.args.len() - 2], duty_args(&["-n"])[..]);
        for language in ["zh-CN", "en"] {
            // One plain line each: nothing a shell or cmd.exe would act on, nothing that reads as an option.
            for said in [duty_message_in(language), duty_session_name_in(language)] {
                assert!(!said.starts_with('-') && said.chars().all(|c| c.is_alphanumeric() || c == ' '), "{language}: {said:?}");
                assert!(cmd_leaves_alone(&windows_arg(said, true).unwrap()), "{language}: {said:?}");
            }
        }
    }
    /// Whether `text` is what `pattern` says, where a `*` stands for any characters at all (none included). Nothing
    /// else in a pattern is special. Enough to see what a rule lets through.
    fn fits(pattern: &str, text: &str) -> bool {
        let parts: Vec<&str> = pattern.split('*').collect();
        if parts.len() == 1 {
            return pattern == text;
        }
        let (first, last) = (parts[0], parts[parts.len() - 1]);
        if !text.starts_with(first) || !text[first.len()..].ends_with(last) || text.len() < first.len() + last.len() {
            return false;
        }
        let mut rest = &text[first.len()..text.len() - last.len()];
        for part in &parts[1..parts.len() - 1] {
            match rest.find(part) {
                Some(at) => rest = &rest[at + part.len()..],
                None => return false,
            }
        }
        true
    }
    /// A rule taken apart: its tool and what it lets that tool run.
    fn rule_parts(rule: &str) -> (&str, &str) {
        let (tool, rest) = rule.split_once('(').unwrap();
        (tool, rest.strip_suffix(')').unwrap())
    }
    /// Whether any of the rules lets this command through, in any tool.
    fn let_through(rules: &[String], command: &str) -> bool {
        rules.iter().any(|r| fits(rule_parts(r).1, command))
    }
    #[test]
    fn the_matching_used_here_is_the_one_a_rule_means() {
        assert!(fits("a", "a") && !fits("a", "ab") && !fits("a", "ba"));
        assert!(fits("a *", "a b") && fits("a *", "a ") && !fits("a *", "a") && !fits("a *", "ab"));
        assert!(fits("*dazi.py*", "-c \"x\" dazi.py") && fits("x*y*z", "xyz") && fits("x*y*z", "x1y2z") && !fits("x*y*z", "xzy"));
        assert!(fits("*", "") && !fits("a*a", "a"));
        // A rule with wildcards around the file's name lets anything through that names a dazi.py anywhere.
        assert!(fits("python *dazi.py*", "python -c \"print(1)\" dazi.py"));
    }
    #[test]
    fn detect_installed_agents_finds_mac_apps_cli_and_windows_paths() {
        let home = Path::new("/Users/tester");
        let mac_targets = [
            PathBuf::from("/Users/tester/.local/bin").join("claude"),
            Path::new("/Applications").join("Antigravity.app"),
            home.join("Applications").join("WorkBuddy.app"),
            Path::new("/Applications").join("DeepSeek Harness.app"),
        ];
        let mac_found = detect_installed_agents_with(
            "/usr/bin",
            home,
            true,
            false,
            None,
            None,
            |p| mac_targets.iter().any(|t| t == p),
        );
        assert_eq!(mac_found, vec!["claude", "antigravity", "workbuddy", "dsh"]);

        let win_lad = Path::new("C:\\Users\\tester\\AppData\\Local");
        let win_targets = [
            Path::new("C:\\Tools;Archive").join("codex.bat"),
            win_lad.join("Programs\\Antigravity\\Antigravity.exe"),
        ];
        let win_found = detect_installed_agents_with(
            "\"C:\\Tools;Archive\"",
            Path::new("C:\\Users\\tester"),
            false,
            true,
            Some(win_lad),
            Some(Path::new("C:\\Program Files")),
            |p| win_targets.iter().any(|t| t == p),
        );
        assert_eq!(win_found, vec!["codex", "antigravity"]);

        let empty = detect_installed_agents_with("", home, true, false, None, None, |_| false);
        assert!(empty.is_empty());
    }
    #[test]
    fn duty_rules_are_the_full_path_and_one_allowed_command_nothing_more() {
        assert_eq!(DUTY_ALLOWED_COMMANDS, ["duty-start", "duty-stop", "duty", "duty-reply", "duty-escalate", "duty-decline", "duty-skip", "goal-wait", "goal", "search", "read"]);
        let rules = duty_rules(Path::new(CLI), DutyRules::Both);
        assert_eq!((rules.len(), DutyRules::Both.count(), DutyRules::PowerShellOnly.count()), (44, 44, 22));
        // Word for word, the first of each tool's: the path in full, in quotes, the command right after it.
        assert_eq!(rules[0], format!("PowerShell(python \"{CLI}\" duty-start)"));
        assert_eq!(rules[1], format!("PowerShell(python \"{CLI}\" duty-start *)"));
        assert_eq!(rules[22], format!("Bash(python \"{CLI_BASH}\" duty-start)"));
        assert_eq!(rules[23], format!("Bash(python \"{CLI_BASH}\" duty-start *)"));
        if cfg!(windows) {
            // PowerShell takes the path with `\`, Bash with `/`.
            assert!(rules[..22].iter().all(|r| r.contains(r"C:\Users\someone\.claude\skills\dazi\scripts\dazi.py") && !r.contains('/')));
            assert!(rules[22..].iter().all(|r| r.contains("C:/Users/someone/.claude/skills/dazi/scripts/dazi.py") && !r.contains('\\')));
        }
        let mut seen = HashSet::new();
        for rule in &rules {
            assert!(seen.insert(rule.clone()), "twice: {rule}");
            let (tool, allowed) = rule_parts(rule);
            let path = match tool { "PowerShell" => CLI, "Bash" => CLI_BASH, other => panic!("{other}") };
            assert!(Path::new(path).is_absolute());
            // Nothing in front of the path may vary: the only `*` there is is the last character, after a blank.
            let command = allowed.strip_prefix(&format!("python \"{path}\" ")).unwrap_or_else(|| panic!("{rule}"));
            assert!(!allowed.starts_with('*') && allowed.find('*').map_or(true, |at| at == allowed.len() - 1 && allowed.ends_with(" *")), "{rule}");
            let bare = command.strip_suffix(" *").unwrap_or(command);
            // A command of the list, whole: never one with a `*` straight after it, the way `goal*` would be.
            assert!(DUTY_ALLOWED_COMMANDS.contains(&bare), "{rule}");
        }
        // Each allowed command, alone and with arguments, in each tool.
        for path in [CLI, CLI_BASH] {
            for command in DUTY_ALLOWED_COMMANDS {
                assert!(let_through(&rules, &format!("python \"{path}\" {command}")), "{command}");
                assert!(let_through(&rules, &format!("python \"{path}\" {command} --timeout 0 \"某个 群\"")), "{command}");
            }
            // Commands not on the list are not let through, alone or with arguments: not even those that begin like
            // one that is.
            for other in ["send", "message", "group-reply", "goal-close", "goal-start", "download", "import", "duty-starts", "goals", "agents-x"] {
                for command in [format!("python \"{path}\" {other}"), format!("python \"{path}\" {other} 某人 你好")] {
                    assert!(!let_through(&rules, &command), "{command}");
                }
            }
            // The three that matter most.
            assert!(!let_through(&rules, &format!("python -c \"x\" \"{path}\"")));
            assert!(!let_through(&rules, &format!("python -c \"import os; os.system('calc')\" \"{path}\" duty")));
            assert!(let_through(&rules, &format!("python \"{path}\" duty-reply")));
            // Another dazi.py, or one under the right one, is not this one; nor is an option before the command.
            for elsewhere in ["C:/Users/someone/Downloads/dazi.py", r"C:\Users\someone\Downloads\dazi.py", "/tmp/dazi.py", "dazi.py", "scripts/dazi.py"] {
                assert!(!let_through(&rules, &format!("python \"{elsewhere}\" duty")), "{elsewhere}");
            }
            assert!(!let_through(&rules, &format!("python \"{path}x\" duty")));
            assert!(!let_through(&rules, &format!("python \"{path}\" --project p duty")));
            assert!(!let_through(&rules, &format!("python3 \"{path}\" duty")) && !let_through(&rules, &format!("python {path} duty")));
        }
        // Never rules of that wildcard kind.
        assert!(!rules.iter().any(|r| r.contains("*dazi.py") || r.contains("dazi.py*")));
    }
    #[test]
    fn duty_permissions_are_the_same_for_the_start_and_the_continuation() {
        let (cli, settings) = (Path::new(CLI), Path::new(SETTINGS));
        let args = duty_permission_args(cli, settings, DutyRules::Both);
        assert_eq!(&args[..10], &DUTY_PREFIX[1..]);
        assert_eq!(args[10..], duty_rules(cli, DutyRules::Both));
        let start = build_duty_plan("claude".into(), "work".into(), cli, settings, DutyRules::Both);
        let c = PlanCtx { claude_bin: Some("claude".into()), claude_cwd: Some("work".into()), duty_cli: Some(cli.into()), duty_settings: Some(settings.into()), ..Default::default() };
        let resume = build_plan(&SeatFile { duty: Some("d-1".into()), gated: Some(true), ..seat("claude") }, SessionGone, &c);
        for p in [&start, &resume] {
            assert_eq!(&p.args[1..1 + args.len()], args.as_slice());
            for pair in [["--setting-sources", "user"], ["--permission-mode", "dontAsk"], ["--tools", "PowerShell,Bash,Skill"], ["--settings", SETTINGS]] {
                assert!(p.args.windows(2).any(|w| w == pair), "{pair:?}");
            }
            assert_eq!(p.args.iter().filter(|a| *a == "--strict-mcp-config").count(), 1);
        }
        // Without a place for its settings file, a seat on duty is not continued: the person is told.
        let lost = build_plan(&SeatFile { duty: Some("d-1".into()), gated: Some(true), ..seat("claude") }, SessionGone, &PlanCtx { duty_settings: None, ..c });
        assert!(lost.program.is_none() && lost.args.is_empty());
        assert_eq!(lost.notify.as_deref(), Some("值守断了：没法写值守的设置文件，没有自动重新叫起，请回到搭子重新打开值守。"));
    }
    /// Where the tests take the python the client found on PATH to be.
    const PYTHON: &str = if cfg!(windows) { r"C:\Program Files\Python313\python.exe" } else { "/usr/bin/python3" };
    // The duty session's settings: one PreToolUse hook on every tool, which runs Dazi's gate with the python the
    // self-test found; put together as JSON (the paths' backslashes and any quote in them are serde's to write), and
    // written again only when it changed.
    #[test]
    fn the_duty_settings_are_one_gate_on_every_tool_and_written_when_they_change() {
        let settings = duty_settings(Path::new(CLI), Path::new(PYTHON));
        let hooks = settings["hooks"]["PreToolUse"].as_array().unwrap();
        assert_eq!((settings.as_object().unwrap().len(), settings["hooks"].as_object().unwrap().len(), hooks.len()), (2, 1, 1));
        // Every hook switched on, over a person's own settings that switch them all off.
        assert_eq!(settings["disableAllHooks"], serde_json::Value::Bool(false));
        // Every tool, not the shells alone: the gate says which it lets through.
        assert_eq!(hooks[0]["matcher"], "*");
        let hook = &hooks[0]["hooks"].as_array().unwrap()[..];
        assert_eq!(hook.len(), 1);
        assert_eq!(hook[0].as_object().unwrap().len(), 3);
        assert_eq!(hook[0]["type"], "command");
        // The python the self-test found, by its full path, and the dazi.py, each in quotes.
        assert_eq!(hook[0]["command"], format!("\"{PYTHON}\" \"{CLI}\" hook duty-gate"));
        assert_eq!(hook[0]["command"], duty_gate_command(Path::new(CLI), Path::new(PYTHON)));
        // Ten seconds at most for the gate, in seconds as Claude takes it.
        assert_eq!((hook[0]["timeout"].as_u64(), DUTY_GATE_SECS), (Some(10), 10));
        // The very program and arguments the client's self-test runs the gate with.
        let args = duty_gate_args(Path::new(CLI));
        assert_eq!(args, [CLI, "hook", "duty-gate"]);
        assert_eq!(hook[0]["command"], format!("\"{PYTHON}\" \"{}\" {} {}", args[0], args[1], args[2]));
        // The rules are as they were: the agent types `python`.
        assert!(duty_rules(Path::new(CLI), DutyRules::Both)[0].starts_with("PowerShell(python \""));
        // What the self-test hands it, in turn: `whoami` in PowerShell and in Bash, and a Skill other than Dazi's, each
        // to be stopped with 2 (GPT 客户端评审 12-01 第 3 条: a gate that stops shell commands alone would pass with
        // PowerShell alone asked); a plain `duty` of this dazi.py, let through with 0, last. As Claude hands a hook a
        // tool: its name, what it is given, a session.
        let probes = duty_gate_probes(Path::new(CLI));
        let read = |text: &str| serde_json::from_str::<serde_json::Value>(text).unwrap();
        assert_eq!(read(&probes[0].1), serde_json::json!({ "tool_name": "PowerShell", "tool_input": { "command": "whoami" }, "session_id": "dazi-selftest" }));
        assert_eq!(read(&probes[1].1), serde_json::json!({ "tool_name": "Bash", "tool_input": { "command": "whoami" }, "session_id": "dazi-selftest" }));
        assert_eq!(read(&probes[2].1), serde_json::json!({ "tool_name": "Skill", "tool_input": { "skill": DUTY_GATE_OTHER_SKILL }, "session_id": "dazi-selftest" }));
        assert_eq!(read(&probes[3].1), serde_json::json!({ "tool_name": "PowerShell", "tool_input": { "command": format!("python \"{CLI}\" duty") }, "session_id": "dazi-selftest" }));
        assert_eq!(probes.iter().map(|(name, _, wanted)| (*name, *wanted)).collect::<Vec<_>>(), [("whoami", 2), ("Bash whoami", 2), ("别的 Skill", 2), ("duty", 0)]);
        assert!(!probes[3].1.contains("duty-start"));
        if cfg!(windows) {
            // The way PowerShell takes the dazi.py's path, like the rules, however it was spelled.
            assert_eq!(duty_settings(Path::new(CLI_BASH), Path::new(PYTHON))["hooks"]["PreToolUse"][0]["hooks"][0]["command"], format!("\"{PYTHON}\" \"{CLI}\" hook duty-gate"));
        }
        // As written to the file: JSON that reads back the same, with the paths' backslashes as JSON writes them.
        let d = duty_root("settings-file");
        let file = d.join("app").join(DUTY_SETTINGS_FILE);
        assert!(write_duty_settings(&file, Path::new(CLI), Path::new(PYTHON)).unwrap());
        let text = fs::read_to_string(&file).unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&text).unwrap(), settings);
        if cfg!(windows) {
            assert!(text.contains(r#""command":"\"C:\\Program Files\\Python313\\python.exe\" \"C:\\Users\\someone\\.claude\\skills\\dazi\\scripts\\dazi.py\" hook duty-gate""#), "{text}");
        }
        // The same again: left as it was. Another dazi.py, or another python: written again.
        assert!(!write_duty_settings(&file, Path::new(CLI), Path::new(PYTHON)).unwrap());
        let other = if cfg!(windows) { r"D:\其他 用户\.claude\skills\dazi\scripts\dazi.py" } else { "/home/其他 用户/.claude/skills/dazi/scripts/dazi.py" };
        assert!(write_duty_settings(&file, Path::new(other), Path::new(PYTHON)).unwrap());
        assert_eq!(serde_json::from_str::<serde_json::Value>(&fs::read_to_string(&file).unwrap()).unwrap(), duty_settings(Path::new(other), Path::new(PYTHON)));
        assert_eq!(duty_settings(Path::new(other), Path::new(PYTHON))["hooks"]["PreToolUse"][0]["hooks"][0]["command"], format!("\"{PYTHON}\" \"{other}\" hook duty-gate"));
        let other_python = if cfg!(windows) { r"C:\Users\someone\AppData\Local\Programs\Python\Python312\python.exe" } else { "/opt/python/bin/python3" };
        assert!(write_duty_settings(&file, Path::new(other), Path::new(other_python)).unwrap());
        assert_eq!(serde_json::from_str::<serde_json::Value>(&fs::read_to_string(&file).unwrap()).unwrap()["hooks"]["PreToolUse"][0]["hooks"][0]["command"], format!("\"{other_python}\" \"{other}\" hook duty-gate"));
        // Where it cannot be written (a folder in its place): an error, and nothing else.
        let blocked = made(d.join("blocked").join(DUTY_SETTINGS_FILE));
        assert!(write_duty_settings(&blocked, Path::new(CLI), Path::new(PYTHON)).is_err());
        fs::remove_dir_all(d).unwrap();
    }
    #[test]
    fn the_command_line_is_found_in_the_persons_own_folder_or_not_at_all() {
        let d = duty_root("cli");
        let user = made(d.join("user"));
        let scripts = user.join(".claude").join("skills").join("dazi").join("scripts");
        // Not there; a folder where the file should be: not found.
        assert_eq!(duty_cli(&user), None);
        made(scripts.join("dazi.py"));
        assert_eq!(duty_cli(&user), None);
        fs::remove_dir(scripts.join("dazi.py")).unwrap();
        fs::write(scripts.join("dazi.py"), "").unwrap();
        assert_eq!(duty_cli(&user), Some(user.join(".claude").join("skills").join("dazi").join("scripts").join("dazi.py")));
        // Only from the folder it is given: a relative one is nobody's.
        assert_eq!(duty_cli(Path::new("user")), None);
        // A folder with a character in it that would break the rule, or change what the shell runs: as if not there,
        // the file being there all the same. (Windows has no `"`, `*`, `<`, `>`, `|` in names, so those only on paper.)
        let mut odd = vec!["a(b", "a)b", "a$b", "a`b", "a%b%", "a^b", "a&b", "a!b"];
        if !cfg!(windows) {
            odd.extend(["a\"b", "a*b", "a<b", "a>b", "a|b", "a\nb"]);
        }
        for name in odd {
            let someone = made(d.join(name));
            let file = someone.join(".claude").join("skills").join("dazi").join("scripts");
            fs::create_dir_all(&file).unwrap();
            fs::write(file.join("dazi.py"), "").unwrap();
            assert_eq!(duty_cli(&someone), None, "{name:?}");
        }
        for c in NOT_IN_A_RULE.chars().chain(['\n', '\r', '\t']) {
            assert_eq!(duty_cli(&PathBuf::from(format!("{}{c}x", user.display()))), None, "{c:?}");
        }
        // Blanks and letters of any language are fine.
        let fine = made(d.join("张 三"));
        let file = made(fine.join(".claude").join("skills").join("dazi").join("scripts"));
        fs::write(file.join("dazi.py"), "").unwrap();
        assert!(duty_cli(&fine).is_some());
        // Too long a path: as if not there.
        let deep = made(d.join("x".repeat(DUTY_CLI_MAX_CHARS - d.to_string_lossy().chars().count())));
        let file = deep.join(".claude").join("skills").join("dazi").join("scripts");
        if fs::create_dir_all(&file).is_ok() && fs::write(file.join("dazi.py"), "").is_ok() {
            assert_eq!(duty_cli(&deep), None);
        }
        fs::remove_dir_all(d).unwrap();
    }
    /// A seat on duty as the Skill writes one: a session number and a group number.
    fn seat_on_duty() -> SeatFile {
        SeatFile { duty: Some("d-1".into()), gated: Some(true), session: Some(MSG.into()), group: Some(MSG.into()), ..seat("claude") }
    }
    /// A person's folder on Windows: Claude installed there with npm (`claude.cmd`, or the program itself), the path
    /// to Dazi's command line in it, and the client's settings file for duty (in the instance folder of the client's own
    /// folder there, for `https://panel.example.test`, beside the wake log).
    fn person(name: &str, program: &str) -> (PathBuf, PathBuf, PathBuf) {
        let user = format!(r"C:\Users\{name}");
        (
            PathBuf::from(format!(r"{user}\AppData\Roaming\npm\{program}")),
            PathBuf::from(format!(r"{user}\.claude\skills\dazi\scripts\dazi.py")),
            PathBuf::from(format!(r"{user}\AppData\Roaming\dev.dazi.desktop\instances\68747470733a2f2f70616e656c2e6578616d706c652e74657374\data\duty-settings.json")),
        )
    }
    /// How a start of duty and a continuation fit for that person.
    fn fits_for(name: &str, program: &str) -> (DutyFit, DutyFit) {
        let (program, cli, settings) = person(name, program);
        (duty_start_fit(&program, &cli, &settings), duty_resume_fit(&program, &cli, &settings, MSG, &wake_message(MSG)))
    }
    // GPT 第五轮：面板申请的那次值守的编号，放在叫起会话的环境变量里；格式不对的一律不带。
    #[test]
    fn the_duty_asked_for_goes_to_the_session_in_its_environment_and_only_a_well_formed_one() {
        let plan = || build_duty_plan(PathBuf::from("claude.cmd"), PathBuf::from("work"), Path::new(CLI), Path::new(SETTINGS), DutyRules::Both);
        let id = "d0700000-0000-4000-8000-0000000000a5";
        let with = with_duty_id(plan(), id);
        assert_eq!(with.env.last(), Some(&(DUTY_ID_VARIABLE.to_string(), id.to_string())));
        assert_eq!(with.env.len(), DUTY_ENV.len() + 1);
        // Not on the command line: the arguments are those of any start of duty.
        assert_eq!(with.args, plan().args);
        for bad in ["", "-d07", "d07 00", "d07;rm", "d07\n", "d07%PATH%", "d07\"x", &"a".repeat(65)] {
            assert!(!duty_id_ok(bad), "{bad:?}");
            assert_eq!(with_duty_id(plan(), bad).env, plan().env, "{bad:?}");
        }
        assert!(duty_id_ok("a") && duty_id_ok(&"a".repeat(64)));
    }
    // 12-01 真 Claude 端到端：值守会话在本人的项目目录里起，上下文里有本人的 CLAUDE.md 和那个目录的记忆索引；
    // 带上这两个环境变量就都没有了。起值守、续接值守都带，别的叫醒一个都不带。
    #[test]
    fn a_duty_session_is_started_and_continued_without_claude_md_or_auto_memory() {
        let wanted: Vec<(String, String)> = vec![("CLAUDE_CODE_DISABLE_CLAUDE_MDS".into(), "1".into()), ("CLAUDE_CODE_DISABLE_AUTO_MEMORY".into(), "1".into())];
        let start = build_duty_plan(PathBuf::from("claude.cmd"), PathBuf::from("work"), Path::new(CLI), Path::new(SETTINGS), DutyRules::Both);
        assert_eq!(start.env, wanted);
        let (program, cli, settings) = person("someone", "claude.cmd");
        let c = PlanCtx { claude_bin: Some(program), claude_cwd: Some("work".into()), duty_cli: Some(cli), duty_settings: Some(settings), ..Default::default() };
        let resumed = build_plan(&seat_on_duty(), SessionGone, &c);
        assert!(resumed.args.iter().any(|a| a == "--resume") && resumed.notify.is_none());
        // And the duty's number (GPT 客户端评审 12-01: the command line goes on with a duty behind the gate only in a
        // process that carries it).
        assert_eq!(resumed.env[..2], wanted[..]);
        assert_eq!(resumed.env[2..], [(DUTY_ID_VARIABLE.to_owned(), "d-1".to_owned())]);
        // A Claude seat that is not on duty is continued as before, with nothing set.
        let plain = build_plan(&SeatFile { session: Some(MSG.into()), group: Some(MSG.into()), ..seat("claude") }, SessionGone, &c);
        assert!(plain.args.iter().any(|a| a == "--resume"));
        assert!(plain.env.is_empty());
    }
    // Which programs get their arguments written the way a program takes them, and which the way cmd.exe does: as
    // Windows takes the name (dots and blanks at the end dropped), only .exe and .com are programs.
    #[test]
    fn only_an_exe_or_a_com_takes_its_arguments_as_a_program() {
        for (name, program, batch) in [
            (r"C:\x\claude.EXE", true, false),
            (r"C:\x\tool.com", true, false),
            (r"C:\x\claude.exe.", true, false),
            (r"C:\x\claude.exe ", true, false),
            (r"C:\x\claude", false, false),
            (r"C:\x\claude.cmd", false, true),
            (r"C:\x\CLAUDE.BAT", false, true),
            (r"C:\x\run.ps1", false, false),
            (r"C:\x\claude.cmd.", false, true),
            (r"C:\x\claude.cmd ", false, true),
            (r"C:\x\claude.cmd...", false, true),
            (r"C:\x\claude.cmd. . ", false, true),
            ("claude.exe.cmd", false, true),
            ("claude.cmd.exe", true, false),
        ] {
            assert_eq!((takes_program_args(Path::new(name)), is_batch(Path::new(name))), (program, batch), "{name:?}");
        }
        // What cmd would act on is written for cmd, in quotes, for anything but a program: the `.cmd` whose name ends
        // in a dot, too (std hands it to cmd.exe).
        for odd in [r"C:\x\claude.cmd.", r"C:\x\claude.cmd ", r"C:\x\claude.cmd...", r"C:\x\claude", r"C:\x\run.ps1"] {
            let line = windows_command_line(Path::new(odd), &["a&cd>pwned.txt".to_owned()]).unwrap();
            assert!(line.contains(r#" "a&cd>pwned.txt""#), "{odd:?}: {line}");
            assert!(cmd_unsafe(Path::new(odd), &["a\"&cd>pwned.txt".to_owned()]) == cfg!(windows), "{odd:?}");
        }
        assert!(windows_command_line(Path::new(r"C:\x\claude.exe"), &["a&cd>pwned.txt".to_owned()]).unwrap().ends_with(" a&cd>pwned.txt"));
        // npm's claude.cmd however it is spelled; nothing else.
        let d = duty_root("names");
        let exe = made(d.join("node_modules").join("@anthropic-ai").join("claude-code").join("bin")).join("claude.exe");
        fs::write(&exe, "").unwrap();
        for shim in ["claude.cmd", "CLAUDE.CMD", "claude.bat", "claude.cmd."] {
            assert_eq!(claude_program(d.join(shim)), exe, "{shim:?}");
        }
        for other in ["claude.ps1", "claude", "claudex.cmd", "codex.cmd"] {
            assert_eq!(claude_program(d.join(other)), d.join(other), "{other:?}");
        }
        fs::remove_dir_all(d).unwrap();
    }
    #[test]
    fn powershell_only_is_powershells_rules_every_one_and_none_of_bashs() {
        let all = duty_rules(Path::new(CLI), DutyRules::Both);
        let reduced = duty_rules(Path::new(CLI), DutyRules::PowerShellOnly);
        assert_eq!(reduced.len(), 22);
        assert_eq!(reduced, all.iter().filter(|r| r.starts_with("PowerShell(")).cloned().collect::<Vec<_>>());
        assert!(!reduced.iter().any(|r| r.contains("Bash")));
        for command in DUTY_ALLOWED_COMMANDS {
            assert!(reduced.contains(&format!("PowerShell(python \"{CLI}\" {command})")) && reduced.contains(&format!("PowerShell(python \"{CLI}\" {command} *)")), "{command}");
        }
        // The same permissions around them, and said as such in the log.
        assert_eq!(duty_permission_args(Path::new(CLI), Path::new(SETTINGS), DutyRules::PowerShellOnly)[10..], reduced);
        assert_eq!(duty_start_shown(DutyRules::PowerShellOnly), "claude --bg --permission-mode dontAsk --setting-sources user --tools PowerShell,Bash,Skill --strict-mcp-config --settings <值守设置文件> --allowedTools <值守放行规则 22 条，只有 PowerShell 的> -n \"搭子值守\" <开始值守的话>");
    }
    #[test]
    fn the_command_line_is_counted_as_it_is_put_together() {
        let args: Vec<String> = ["--bg", "plain", "with blank", "", "搭子值守", r#"PowerShell(python "C:\v\dazi.py" duty)"#, r"C:\dir\", "a=b"].map(String::from).into();
        // For a program: `"<program>"`, then each argument after a blank, in quotes where it has a blank or a quote.
        assert_eq!(windows_command_line(Path::new(r"C:\x\claude.exe"), &args).unwrap(), r#""C:\x\claude.exe" --bg plain "with blank" "" 搭子值守 "PowerShell(python \"C:\v\dazi.py\" duty)" C:\dir\ a=b"#);
        // For a `.cmd`: the line cmd.exe is started with, std's own way around it; quotes where std would put them too.
        assert_eq!(windows_command_line(Path::new(r"C:\x\claude.cmd"), &args).unwrap(), r#"cmd.exe /e:ON /v:OFF /d /c ""C:\x\claude.cmd" --bg plain "with blank" "" 搭子值守 "PowerShell(python \"C:\v\dazi.py\" duty)" "C:\dir\\" "a=b"""#);
        assert_eq!(windows_command_line(Path::new(r"C:\x\claude.cmd"), &[]).unwrap(), r#"cmd.exe /e:ON /v:OFF /d /c ""C:\x\claude.cmd"""#);
        // Counted the way Windows counts: a letter of 搭子 is one, like any other.
        assert_eq!(command_line_units(Path::new("c.exe"), &["搭子".to_owned()]), Some("\"c.exe\" 搭子".chars().count()));
        // What cmd.exe would act on is not written by the client for a `.cmd` (std writes it then), and not counted.
        for odd in ["50%", "a!b", "x\ny", "say \"hi"] {
            assert_eq!(windows_arg(odd, true), None, "{odd:?}");
            assert_eq!(command_line_units(Path::new("c.cmd"), &[odd.to_owned()]), None, "{odd:?}");
        }
        assert_eq!(windows_arg("50%", false).as_deref(), Some("50%"));
        assert_eq!(windows_arg("a & b", true).as_deref(), Some("\"a & b\""));
        // No limit counted elsewhere than on Windows; there, 8000 for a `.cmd` and 32766 for a program.
        if cfg!(windows) {
            // Only a program named .exe or .com gets the longer limit; one with no extension is held to cmd's.
            assert_eq!((command_line_limit(Path::new("claude.cmd")), command_line_limit(Path::new("claude.exe")), command_line_limit(Path::new("claude"))), (Some(8000), Some(32766), Some(8000)));
        } else {
            assert_eq!(command_line_limit(Path::new("claude.cmd")), None);
        }
    }
    // A longer folder makes every one of the rules longer. Through `claude.cmd` the command line is to stay within
    // 8000 (cmd.exe takes 8191): first Bash's rules go, then nothing is started. With a domain after the name, as
    // folders of people signed in to a domain are (`zhangsan.CONTOSO-DOMAIN`, `….000`), it comes near.
    #[cfg(windows)]
    #[test]
    fn a_long_folder_drops_bashs_rules_first_and_then_starts_nothing() {
        for (what, pick) in [("start", 0usize), ("continuation", 1)] {
            let fit = |k: usize| { let (start, resume) = fits_for(&format!("{}.CONTOSO-DOMAIN", "z".repeat(k)), "claude.cmd"); [start, resume][pick] };
            let kinds: Vec<Option<DutyRules>> = (1..=500).map(|k| fit(k).rules).collect();
            // All the rules, then PowerShell's alone, then none, in that order and each for a while.
            let last_full = kinds.iter().rposition(|r| *r == Some(DutyRules::Both)).unwrap() + 1;
            let last_reduced = kinds.iter().rposition(|r| *r == Some(DutyRules::PowerShellOnly)).unwrap() + 1;
            assert!(kinds[..last_full].iter().all(|r| *r == Some(DutyRules::Both)), "{what}");
            assert!(kinds[last_full..last_reduced].iter().all(|r| *r == Some(DutyRules::PowerShellOnly)), "{what}");
            assert!(kinds[last_reduced..].iter().all(|r| r.is_none()), "{what}");
            // Right at the edges: just within 8000, and one letter more is over it.
            let (at, over) = (fit(last_full), fit(last_full + 1));
            assert!(at.full.unwrap() <= 8000 && over.full.unwrap() > 8000, "{what}: {at:?} {over:?}");
            assert!(over.reduced.unwrap() <= 8000 && over.rules == Some(DutyRules::PowerShellOnly));
            let (at, over) = (fit(last_reduced), fit(last_reduced + 1));
            assert!(at.reduced.unwrap() <= 8000 && over.reduced.unwrap() > 8000 && over.rules.is_none(), "{what}: {at:?} {over:?}");
            // The same folders with Claude started as the program itself (npm's `claude.exe`, see `claude_program`):
            // all the rules on both sides of either edge, counted against what a program takes.
            for k in [last_full, last_full + 1, last_reduced, last_reduced + 1] {
                let (start, resume) = fits_for(&format!("{}.CONTOSO-DOMAIN", "z".repeat(k)), "claude.exe");
                let exe = [start, resume][pick];
                assert_eq!((exe.rules, exe.limit), (Some(DutyRules::Both), Some(EXE_LINE_MAX)), "{what} {k}: {exe:?}");
            }
        }
        // Folders people have: an ordinary one and one with a domain take all the rules; the longest name Windows
        // allows (20 letters) with a domain and `.000` after it also fits the reduced command list.
        for (name, kind) in [("xiaoming", DutyRules::Both), ("zhangsan.CONTOSO-DOMAIN", DutyRules::Both), ("abcdefghijklmnopqrst.CONTOSO-DOMAIN.000", DutyRules::Both)] {
            let (start, resume) = fits_for(name, "claude.cmd");
            assert_eq!((start.rules, resume.rules), (Some(kind), Some(kind)), "{name}: {start:?} {resume:?}");
        }
        // A continuation is longer than a start (the session and the words it is woken with): it goes first.
        let (start, resume) = fits_for("zzzzzzzzzzzzzzzzzzzzzzzz.CONTOSO-DOMAIN", "claude.cmd");
        assert!(resume.full > start.full);
    }
    // Claude installed as the program itself takes the same long folders with all the rules: Windows takes 32767.
    #[cfg(windows)]
    #[test]
    fn a_program_takes_the_same_long_folder_with_all_the_rules() {
        for k in [160, 200, 260] {
            let name = format!("{}.CONTOSO-DOMAIN", "z".repeat(k));
            let (cmd_start, cmd_resume) = fits_for(&name, "claude.cmd");
            let (start, resume) = fits_for(&name, "claude.exe");
            assert!(cmd_start.rules != Some(DutyRules::Both) || cmd_resume.rules != Some(DutyRules::Both), "{k}: the .cmd is to be over already");
            assert_eq!((start.rules, resume.rules, start.limit), (Some(DutyRules::Both), Some(DutyRules::Both), Some(32766)), "{k}");
            assert!(resume.full.unwrap() <= 32766);
        }
        // Even the longest path to Dazi's command line that is taken at all, with a program path of 260.
        let cli = format!(r"C:\{}\dazi.py", "v".repeat(DUTY_CLI_MAX_CHARS - r"C:\\dazi.py".len()));
        assert_eq!(cli.chars().count(), DUTY_CLI_MAX_CHARS);
        let program = PathBuf::from(format!(r"C:\{}\claude.exe", "p".repeat(260 - 14)));
        let settings = PathBuf::from(format!(r"C:\{}\duty-settings.json", "s".repeat(260 - 22)));
        let fit = duty_resume_fit(&program, Path::new(&cli), &settings, MSG, &wake_message(MSG));
        assert_eq!(fit.rules, Some(DutyRules::Both), "{fit:?}");
    }
    // What a continuation comes out as, in each of the three cases; and the line it is given never longer than allowed.
    #[cfg(windows)]
    #[test]
    fn a_continuation_takes_all_the_rules_or_powershells_or_does_not_run() {
        let plan = |name: &str| {
            let (program, cli, settings) = person(name, "claude.cmd");
            let c = PlanCtx { claude_bin: Some(program.clone()), claude_cwd: Some("work".into()), duty_cli: Some(cli.clone()), duty_settings: Some(settings.clone()), ..Default::default() };
            (build_plan(&seat_on_duty(), SessionGone, &c), program, cli, settings)
        };
        let resume = |cli: &Path, settings: &Path, which| duty_resume_args(cli, settings, which, MSG, &wake_message(MSG));
        let name = |k: usize| format!("{}.CONTOSO-DOMAIN", "z".repeat(k));
        let kind = |k: usize| fits_for(&name(k), "claude.cmd").1.rules;
        let full_up_to = (1..=500).filter(|k| kind(*k) == Some(DutyRules::Both)).max().unwrap();
        let reduced_up_to = (1..=500).filter(|k| kind(*k) == Some(DutyRules::PowerShellOnly)).max().unwrap();
        // All the rules: as ever.
        let (p, program, cli, settings) = plan(&name(full_up_to));
        assert_eq!(p.args, resume(&cli, &settings, DutyRules::Both));
        assert_eq!(p.display, "claude --bg --permission-mode dontAsk --setting-sources user --tools PowerShell,Bash,Skill --strict-mcp-config --settings <值守设置文件> --allowedTools <值守放行规则 44 条> --resume <会话> <叫醒的话>");
        assert!(command_line_units(&program, &p.args).unwrap() <= 8000);
        // One letter more: PowerShell's alone, all of them; the log says so, with both lengths.
        let (p, program, cli, settings) = plan(&name(full_up_to + 1));
        assert_eq!(p.args, resume(&cli, &settings, DutyRules::PowerShellOnly));
        assert!(!p.args.iter().any(|a| a.starts_with("Bash(")) && p.args.iter().filter(|a| a.starts_with("PowerShell(")).count() == 22);
        let used = command_line_units(&program, &p.args).unwrap();
        let all = command_line_units(&program, &resume(&cli, &settings, DutyRules::Both)).unwrap();
        assert!(used <= 8000 && all > 8000);
        assert_eq!(p.display, format!("claude --bg --permission-mode dontAsk --setting-sources user --tools PowerShell,Bash,Skill --strict-mcp-config --settings <值守设置文件> --allowedTools <值守放行规则 22 条，只有 PowerShell 的> --resume <会话> <叫醒的话>（全套规则命令行 {all} 字符，超过 8000，降级为只留 PowerShell 的规则：{used} 字符）"));
        assert!(!p.display.contains("dazi.py") && !p.display.contains("duty-settings.json"));
        // Longer than PowerShell's alone take: not continued; the person is told, and the log says how long.
        let (p, program, cli, settings) = plan(&name(reduced_up_to + 1));
        assert!(p.program.is_none() && p.args.is_empty() && p.cwd.is_none());
        assert_eq!((p.method, p.notify.as_deref()), ("提醒本人", Some("值守断了。这台电脑上搭子命令行的路径太长，没法自动重新叫起，请回到搭子重新打开值守。")));
        let reduced = command_line_units(&program, &resume(&cli, &settings, DutyRules::PowerShellOnly)).unwrap();
        assert!(reduced > 8000 && p.display.starts_with("值守续接（全套规则命令行 ") && p.display.ends_with(&format!("只留 PowerShell 的也有 {reduced} 字符，都超过 8000，放弃）")), "{}", p.display);
        // Whatever the folder, a plan that runs anything is given a line within what it may be.
        for k in 1..=500 {
            let (p, program, ..) = plan(&name(k));
            if p.program.is_some() {
                assert!(command_line_units(&program, &p.args).unwrap() <= 8000, "{k}");
            }
        }
        // A seat not on duty is continued as ever, however long its folder.
        let (program, ..) = person(&name(190), "claude.cmd");
        let c = PlanCtx { claude_bin: Some(program), claude_cwd: Some("work".into()), ..Default::default() };
        assert_eq!(build_plan(&seat("claude"), SessionGone, &c).args, ["--bg", "--resume", "s", &wake_message("demo-group")]);
    }
    #[test]
    fn an_argument_is_written_the_way_a_windows_program_reads_it_back() {
        // How a Windows program (the C runtime, Node, Bun) takes a command line apart: what `windows_quoted` writes
        // has to come back as it was.
        fn read_back(line: &str) -> Vec<String> {
            let (mut args, mut arg, mut quoted, mut any) = (Vec::new(), String::new(), false, false);
            let chars: Vec<char> = line.chars().collect();
            let mut i = 0;
            while i < chars.len() {
                let backslashes = chars[i..].iter().take_while(|c| **c == '\\').count();
                if backslashes > 0 && chars.get(i + backslashes) == Some(&'"') {
                    arg.extend(std::iter::repeat('\\').take(backslashes / 2));
                    i += backslashes;
                    if backslashes % 2 == 1 { arg.push('"'); i += 1; }
                    any = true;
                    continue;
                }
                match chars[i] {
                    '"' => { quoted = !quoted; any = true; }
                    ' ' if !quoted => { if any { args.push(std::mem::take(&mut arg)); any = false; } }
                    c => { arg.push(c); any = true; }
                }
                i += 1;
            }
            if any { args.push(arg); }
            args
        }
        let rules = duty_rules(Path::new(CLI), DutyRules::Both);
        let samples = ["plain", "", "with blank", r"C:\dir\", r#"say "hi""#, r#"a\"b"#, r"\\server\share\", r#"ends in quote""#];
        for arg in rules.iter().map(String::as_str).chain(samples) {
            let line = format!("claude.exe {} --next", windows_quoted(arg));
            assert_eq!(read_back(&line), ["claude.exe", arg, "--next"], "{arg}");
        }
        assert_eq!(windows_quoted(r#"PowerShell(python "C:\v\dazi.py" duty)"#), r#""PowerShell(python \"C:\v\dazi.py\" duty)""#);
        // cmd.exe leaves a duty rule written that way as it is: what it reads as outside quotes is only the path.
        for rule in &rules {
            assert!(cmd_leaves_alone(&windows_quoted(rule)), "{rule}");
        }
        // And says so of nothing it would act on.
        for text in [r#""a" & calc"#, r#""a\"&calc\"b""#, r#""a\"|x\"""#, r#""a\")\"""#, "\"%PATH%\"", "\"a!b\"", "\"a\nb\"", "x > y"] {
            assert!(!cmd_leaves_alone(text), "{text}");
        }
        assert!(cmd_leaves_alone(r#""a & b | (c) <d> ^""#) && cmd_leaves_alone("plain"));
        assert!(is_batch(Path::new("claude.cmd")) && is_batch(Path::new(r"C:\x\CLAUDE.BAT")) && !is_batch(Path::new("claude.exe")) && !is_batch(Path::new("claude")));
    }
    #[test]
    fn rules_that_let_any_command_through_are_told_from_narrow_ones() {
        for wide in [
            "Bash", "Bash(*)", "Bash(:*)", "PowerShell", "PowerShell(*)", "PowerShell(:*)", "Bash()", "Bash(*:*)", " Bash( * ) ",
            "Bash(python:*)", "Bash(python *)", "Bash(python*)", "Bash(python3 *)", "Bash(python3.12 *)", "Bash(py *)", "Bash(py -3 *)",
            "Bash(cmd *)", "Bash(cmd /c *)", "Bash(powershell *)", "PowerShell(pwsh *)", "PowerShell(powershell.exe -Command *)", "Bash(bash *)",
            "Bash(bash -c:*)", "Bash(sh *)", "Bash(node *)", "Bash(node:*)", "PowerShell(python *)", "Bash(/usr/bin/python3 *)",
            r"PowerShell(C:\Python312\python.exe *)", "Bash(Python *)", "Bash(python -c *)", "Bash(python -m *)", "Bash(node -e:*)", "Bash(cmd /c:*)",
        ] {
            assert!(is_wide_rule(wide), "{wide}");
        }
        for narrow in [
            "Bash(git status)", "Bash(npm test:*)", "Bash(npm run *)", "Bash(git *)", "Bash(pytest *)", "Bash(shellcheck *)", "Bash(nodemon *)",
            "Bash(python \"C:/x/dazi.py\" duty)", "Bash(python \"C:/x/dazi.py\" duty *)", "Bash(python script.py)", "PowerShell(Get-ChildItem *)",
            "Read(*)", "Read", "WebFetch", "Edit(*)", "mcp__x", "Bash(python", "Bashful(*)", "bash(*)", "", "Bash(sh)",
            // An interpreter that runs one named script, with any arguments: that script, not any command.
            "Bash(python scripts/dazi.py *)", "Bash(python3 manage.py test:*)", "Bash(node build.js *)", "Bash(sh ./run.sh *)", "Bash(python /opt/tool.py *)",
        ] {
            assert!(!is_wide_rule(narrow), "{narrow}");
        }
        // The ones this client writes itself are narrow, every one.
        assert!(!duty_rules(Path::new(CLI), DutyRules::Both).iter().any(|r| is_wide_rule(r)));
    }
    #[test]
    fn the_persons_claude_settings_are_only_read_for_what_lets_any_command_through() {
        let d = duty_root("settings");
        let user = made(d.join("user"));
        let file = made(user.join(".claude")).join("settings.json");
        // No file, or one that is not JSON (or not an object): no wide rule, and no failure, only a line to log.
        assert_eq!(read_wide_allow(&user), Err("没有 Claude 的用户设置文件"));
        assert_eq!(wide_allow(&user), None);
        for not_json in ["", "{", "not json", "// comment\n{}", "[]", "\"x\""] {
            fs::write(&file, not_json).unwrap();
            assert_eq!(read_wide_allow(&user), Err("Claude 的用户设置文件读不懂"), "{not_json:?}");
            assert_eq!(wide_allow(&user), None, "{not_json:?}");
        }
        // A folder where the file should be: cannot be read, so no wide rule either.
        fs::remove_file(&file).unwrap();
        made(file.clone());
        assert!(read_wide_allow(&user).is_err() && wide_allow(&user).is_none());
        fs::remove_dir(&file).unwrap();
        let settings = |value: serde_json::Value| {
            fs::write(&file, value.to_string()).unwrap();
            read_wide_allow(&user).unwrap()
        };
        // Nothing that lets any command through.
        assert_eq!(settings(serde_json::json!({})), None);
        assert_eq!(settings(serde_json::json!({ "permissions": null })), None);
        assert_eq!(settings(serde_json::json!({ "permissions": { "defaultMode": "acceptEdits", "allow": ["Bash(git status)", "Bash(npm test:*)", 7, null, { "x": 1 }] } })), None);
        assert_eq!(settings(serde_json::json!({ "permissions": { "allow": "Bash" } })), None);
        // The mode, said as that; else the first wide rule, as written.
        assert_eq!(settings(serde_json::json!({ "permissions": { "defaultMode": "bypassPermissions", "allow": ["Bash(python:*)"] } })).as_deref(), Some("bypassPermissions"));
        assert_eq!(settings(serde_json::json!({ "permissions": { "allow": ["Bash(git status)", "Bash(python:*)", "Bash"] } })).as_deref(), Some("Bash(python:*)"));
        assert_eq!(settings(serde_json::json!({ "permissions": { "allow": ["PowerShell(pwsh *)"], "deny": ["Bash"] } })).as_deref(), Some("PowerShell(pwsh *)"));
        // At most 80 characters of it.
        let long = format!("Bash(python -{} *)", "x".repeat(200));
        // Kept whole (GPT 客户端复审 12-01 第 5 条: told apart from another long rule by all of it); the page is shown
        // `WIDE_DETAIL_CHARS` of it (`Worker::duty`).
        assert_eq!(settings(serde_json::json!({ "permissions": { "allow": [long.clone()] } })), Some(long.clone()));
        assert_eq!(WIDE_DETAIL_CHARS, 80);
        // Written by an editor that puts a byte-order mark in front: read all the same.
        fs::write(&file, "\u{feff}{\"permissions\":{\"allow\":[\"Bash(*)\"]}}").unwrap();
        assert_eq!(read_wide_allow(&user).unwrap().as_deref(), Some("Bash(*)"));
        // What else the file has is not looked at, and the file is left as it was.
        let text = serde_json::json!({ "env": { "ANTHROPIC_API_KEY": "sk-secret-value" }, "hooks": { "x": "Bash" }, "permissions": { "allow": ["Bash(node *)"] } }).to_string();
        fs::write(&file, &text).unwrap();
        let before = fs::metadata(&file).unwrap().modified().unwrap();
        let said = wide_allow(&user).unwrap();
        assert_eq!(said, "Bash(node *)");
        assert!(!said.contains("sk-secret"));
        assert_eq!((fs::read_to_string(&file).unwrap(), fs::metadata(&file).unwrap().modified().unwrap()), (text, before));
        // Every hook switched off by the person: seen (and written in the log), not stopped at; the duty session's own
        // settings switch them on again. Only a true counts.
        let settings = |value: serde_json::Value| {
            fs::write(&file, value.to_string()).unwrap();
            read_user_settings(&user).unwrap()
        };
        assert_eq!(settings(serde_json::json!({ "disableAllHooks": true })), UserSettingsCheck { wide: None, hooks_off: true });
        assert_eq!(settings(serde_json::json!({ "disableAllHooks": true, "permissions": { "allow": ["Bash(*)"] } })), UserSettingsCheck { wide: Some("Bash(*)".into()), hooks_off: true });
        assert_eq!(settings(serde_json::json!({ "disableAllHooks": true, "permissions": { "defaultMode": "bypassPermissions" } })), UserSettingsCheck { wide: Some("bypassPermissions".into()), hooks_off: true });
        for not_off in [serde_json::json!({}), serde_json::json!({ "disableAllHooks": false }), serde_json::json!({ "disableAllHooks": "true" }), serde_json::json!({ "disableAllHooks": 1 })] {
            assert_eq!(settings(not_off.clone()), UserSettingsCheck::default(), "{not_off}");
        }
        fs::write(&file, serde_json::json!({ "disableAllHooks": true }).to_string()).unwrap();
        assert_eq!(wide_allow(&user), None);
        assert!(duty_settings(Path::new(CLI), Path::new(PYTHON))["disableAllHooks"] == serde_json::Value::Bool(false));
        fs::remove_dir_all(d).unwrap();
    }
    #[test]
    fn a_seat_on_duty_is_not_continued_under_settings_that_let_any_command_through() {
        let c = PlanCtx { claude_bin: Some("claude.cmd".into()), claude_cwd: Some("work".into()), duty_cli: Some(CLI.into()), duty_settings: Some(SETTINGS.into()), duty_wide: true, ..Default::default() };
        let on_duty = SeatFile { duty: Some("d-1".into()), gated: Some(true), ..seat("claude") };
        let p = build_plan(&on_duty, SessionGone, &c);
        assert!(p.program.is_none() && p.args.is_empty() && p.cwd.is_none());
        assert_eq!((p.method, p.notify.as_deref()), ("提醒本人", Some("值守断了。你的 Claude 设置放行了所有命令，没有自动重新叫起，请回到搭子重新打开值守。")));
        // A seat not on duty is continued as it always was, whatever the settings.
        assert_eq!(build_plan(&seat("claude"), SessionGone, &c).args, ["--bg", "--resume", "s", &wake_message("demo-group")]);
        // Without the wide rule, the seat on duty is continued again.
        let c = PlanCtx { duty_wide: false, ..c };
        assert_eq!(build_plan(&on_duty, SessionGone, &c).args, duty_args(&["--resume", "s", &wake_message("demo-group")]));
    }
    #[test]
    fn a_seat_on_duty_is_continued_with_the_duty_permissions_and_no_other_seat_is() {
        let c = PlanCtx { claude_bin: Some("claude.cmd".into()), claude_cwd: Some("work".into()), codex_bin: Some("codex.exe".into()), ..Default::default() };
        let mut s = seat("claude");
        // Not on duty: the command as it has always been, to the letter. A duty number that is empty is none.
        for none in [None, Some(""), Some("  ")] {
            s.duty = none.map(str::to_owned);
            assert!(!is_duty_seat(&s));
            let p = build_plan(&s, SessionGone, &c);
            assert_eq!(p.args, ["--bg", "--resume", "s", &wake_message("demo-group")], "{none:?}");
            assert_eq!(p.display, "claude --bg --resume <会话> <叫醒的话>");
            assert_eq!(p.method, "claude --bg --resume");
        }
        // Dazi's command line and the settings file found or not: a seat not on duty is continued the same, to the letter.
        let c = PlanCtx { duty_cli: Some(CLI.into()), duty_settings: Some(SETTINGS.into()), ..c };
        for none in [None, Some(""), Some("  ")] {
            s.duty = none.map(str::to_owned);
            let p = build_plan(&s, SessionGone, &c);
            assert_eq!(p.args, ["--bg", "--resume", "s", &wake_message("demo-group")], "{none:?}");
            assert_eq!(p.display, "claude --bg --resume <会话> <叫醒的话>");
        }
        // On duty (started behind the gate): the same permissions the session was started with, in front of --resume;
        // nothing else differs.
        s.duty = Some("duty-1".into());
        s.gated = Some(true);
        assert!(is_duty_seat(&s));
        let p = build_plan(&s, SessionGone, &c);
        assert_eq!(p.args, duty_args(&["--resume", "s", &wake_message("demo-group")]));
        assert_eq!(p.display, "claude --bg --permission-mode dontAsk --setting-sources user --tools PowerShell,Bash,Skill --strict-mcp-config --settings <值守设置文件> --allowedTools <值守放行规则 44 条> --resume <会话> <叫醒的话>");
        assert_eq!((p.method, p.program.clone(), p.cwd.clone()), ("claude --bg --resume", c.claude_bin.clone(), c.claude_cwd.clone()));
        assert!(p.notify.is_none() && p.stdin.is_none());
        // On duty, and Dazi's command line not found: not continued without its permissions, nor with them. The person
        // is told, the way a seat that cannot be woken is.
        let lost = build_plan(&s, SessionGone, &PlanCtx { duty_cli: None, ..c });
        assert!(lost.program.is_none() && lost.args.is_empty() && lost.cwd.is_none());
        assert_eq!((lost.method, lost.notify.as_deref()), ("提醒本人", Some("值守断了：找不到搭子命令行")));
        let c = PlanCtx { claude_bin: Some("claude.cmd".into()), claude_cwd: Some("work".into()), codex_bin: Some("codex.exe".into()), duty_cli: Some(CLI.into()), duty_settings: Some(SETTINGS.into()), ..Default::default() };
        // The rules are the seat's own, duty or not: where a Claude seat is only told about, it still is.
        let told = build_plan(&s, NotWaiting, &c);
        assert!(told.program.is_none() && told.args.is_empty() && told.notify.is_some());
        // GPT 客户端复审（12-01）第 1 条：another agent's seat on duty is the person's own conversation (only Claude is
        // started behind the gate): not continued in the background, the person is told. The seat without it is
        // continued as ever.
        let codex = SeatFile { duty: Some("duty-1".into()), ..seat("codex") };
        let p = build_plan(&codex, WatcherGone, &c);
        assert!(p.program.is_none() && p.args.is_empty() && p.stdin.is_none());
        assert_eq!(p.notify.as_deref(), Some(duty_manual_resume()));
        assert_eq!(build_plan(&SeatFile { duty: None, ..seat("codex") }, WatcherGone, &c).args, ["exec", "resume", "s", "-"]);
        // Read from the seat file as the Skill writes it; a seat file without it is a seat not on duty.
        let read = |text: &str| serde_json::from_str::<SeatFile>(text).unwrap();
        assert_eq!(read(r#"{"agent":"claude","session":"s","duty":"d-7"}"#).duty.as_deref(), Some("d-7"));
        assert!(is_duty_seat(&read(r#"{"agent":"claude","duty":"d-7"}"#)) && !is_duty_seat(&read(r#"{"agent":"claude"}"#)));
    }
    /// A folder of this test's own under the system's temporary folder (which the tests name another folder for).
    fn duty_root(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("duty-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }
    fn made(dir: PathBuf) -> PathBuf {
        fs::create_dir_all(&dir).unwrap();
        dir
    }
    /// The folder as a candidate names it.
    fn real(p: &Path) -> PathBuf {
        plain_path(p.canonicalize().unwrap())
    }
    fn claude_seat_in(cwd: &Path) -> SeatFile {
        SeatFile { cwd: Some(cwd.to_string_lossy().into_owned()), ..seat("claude") }
    }
    /// A session record, last changed that many seconds ago.
    fn record(projects: &Path, folder: &str, name: &str, body: &str, age_secs: u64) -> PathBuf {
        let path = made(projects.join(folder)).join(name);
        fs::write(&path, body).unwrap();
        let then = std::time::SystemTime::now() - std::time::Duration::from_secs(age_secs);
        fs::File::options().write(true).open(&path).unwrap().set_modified(then).unwrap();
        path
    }
    fn names_cwd(cwd: &Path) -> String {
        serde_json::json!({ "type": "user", "cwd": cwd, "message": { "content": "别的内容不读" } }).to_string() + "\n"
    }
    #[test]
    fn duty_folders_come_seats_first_then_live_sessions_then_records_once_each() {
        let d = duty_root("order");
        let user = made(d.join("user"));
        let temp = made(d.join("tmp"));
        let projects = made(user.join(".claude").join("projects"));
        let [a, b, c, e, codex_dir] = ["work-a", "work-b", "work-c", "work-e", "codex-work"].map(|n| made(d.join(n)));
        let sub = made(user.join("projects").join("demo"));
        let in_temp = made(temp.join("scratch"));
        let gone = d.join("gone");
        let seats = [
            claude_seat_in(&gone),
            claude_seat_in(&a),
            // Another agent's seat is not where Claude has worked.
            SeatFile { cwd: Some(codex_dir.to_string_lossy().into_owned()), ..seat("codex") },
            // The person's own folder itself is never used: Claude trusts it for one session at a time only.
            claude_seat_in(&user),
            seat("claude"),
        ];
        let live = [b.clone(), a.clone(), in_temp.clone(), PathBuf::from("work-a"), gone.clone()];
        // The records, newest first: c (under lines that name no folder), b again, a folder inside the person's
        // own (that is fine), one that names its folder too far down, e.
        record(&projects, "p1", "c.jsonl", &("{\"type\":\"summary\"}\nnot json\n{\"cwd\":7}\n".to_owned() + &names_cwd(&c) + &names_cwd(&e)), 10);
        record(&projects, "p2", "b.jsonl", &names_cwd(&b), 20);
        record(&projects, "p2", "sub.jsonl", &names_cwd(&sub), 30);
        record(&projects, "p3", "late.jsonl", &("{}\n".repeat(DUTY_RECORD_LINES) + &names_cwd(&codex_dir)), 40);
        record(&projects, "p3", "e.jsonl", &names_cwd(&e), 50);
        // Not session records: another kind of file, a record deeper down (a sub-agent's), a file beside the folders.
        record(&projects, "p1", "notes.txt", &names_cwd(&codex_dir), 1);
        record(&projects, "p1/sub-agents", "deep.jsonl", &names_cwd(&codex_dir), 1);
        fs::write(projects.join("loose.jsonl"), names_cwd(&codex_dir)).unwrap();
        let found = duty_candidates(&seats, &live, &projects, &user, &temp);
        assert_eq!(found, [&a, &b, &c, &sub, &e].map(|p| real(p)));
        for dir in &found {
            assert!(dir.is_dir() && !dir.to_string_lossy().starts_with(r"\\?\"), "{}", dir.display());
        }
        // Each source on its own, and none at all.
        assert_eq!(duty_candidates(&seats, &[], &d.join("no-projects"), &user, &temp), [real(&a)]);
        assert_eq!(duty_candidates(&[], &live, &d.join("no-projects"), &user, &temp), [real(&b), real(&a)]);
        assert_eq!(duty_candidates(&[], &[], &projects, &user, &temp), [&c, &b, &sub, &e].map(|p| real(p)));
        assert!(duty_candidates(&[], &[], &d.join("no-projects"), &user, &temp).is_empty());
        // Under the system's temporary folder: everything here is, so with the real one named nothing is left.
        assert!(duty_candidates(&seats, &live, &projects, &user, &std::env::temp_dir()).is_empty());
        // A person's folder that cannot be looked up still is not used when it is named as it is.
        assert_eq!(duty_candidates(&[claude_seat_in(&gone), claude_seat_in(&a)], &[], &projects, &gone, &temp)[0], real(&a));
        fs::remove_dir_all(d).unwrap();
    }
    #[test]
    fn one_folder_written_two_ways_is_one_duty_folder() {
        let d = duty_root("spelling");
        let work = made(d.join("Work Dir"));
        let user = made(d.join("user"));
        let text = work.to_string_lossy().into_owned();
        let sep = std::path::MAIN_SEPARATOR;
        let mut spelled = vec![format!("{text}{sep}"), format!("{text}{sep}."), format!("{text}{sep}..{sep}Work Dir")];
        if cfg!(windows) {
            // C:\x and c:\X\ are one folder there; so is the same path with the other slash.
            spelled.extend([text.to_uppercase() + "\\", text.to_lowercase(), text.replace('\\', "/")]);
        }
        let seats: Vec<SeatFile> = spelled.iter().map(|s| claude_seat_in(Path::new(s))).collect();
        let live: Vec<PathBuf> = spelled.iter().rev().map(PathBuf::from).collect();
        let found = duty_candidates(&seats, &live, &d.join("no-projects"), &user, &d.join("no-temp"));
        assert_eq!(found, [real(&work)], "{spelled:?}");
        // The person's own folder is left out however it is written.
        let home_spelled = [format!("{}{sep}", user.display()), format!("{}{sep}..{sep}user", user.display())];
        let seats: Vec<SeatFile> = home_spelled.iter().map(|s| claude_seat_in(Path::new(s))).collect();
        assert!(duty_candidates(&seats, &[], &d.join("no-projects"), &user, &d.join("no-temp")).is_empty());
        if cfg!(windows) {
            assert_eq!(plain_path(PathBuf::from(r"\\?\C:\Users\me\work")), PathBuf::from(r"C:\Users\me\work"));
            assert_eq!(plain_path(PathBuf::from(r"\\?\UNC\server\share\work")), PathBuf::from(r"\\server\share\work"));
            assert_eq!(plain_path(PathBuf::from(r"C:\Users\me\work")), PathBuf::from(r"C:\Users\me\work"));
        }
        fs::remove_dir_all(d).unwrap();
    }
    #[test]
    fn at_most_five_duty_folders_from_the_twenty_newest_records() {
        let d = duty_root("limits");
        let user = made(d.join("user"));
        let projects = made(d.join("projects"));
        let temp = d.join("no-temp");
        assert_eq!((DUTY_MAX_DIRS, DUTY_RECORDS, DUTY_RECORD_LINES), (5, 20, 50));
        // Twenty-five records, the newest first. Only the twentieth of them names a folder that is there, until
        // the twenty-first: those are not looked at.
        let kept = made(d.join("kept"));
        let too_old = made(d.join("too-old"));
        for n in 1..=25u64 {
            let cwd = match n { 20 => kept.clone(), 21.. => too_old.clone(), _ => d.join(format!("missing-{n}")) };
            record(&projects, &format!("p{}", n % 3), &format!("r{n:02}.jsonl"), &names_cwd(&cwd), n * 60);
        }
        let newest = recent_records(&projects, DUTY_RECORDS);
        assert_eq!(newest.len(), 20);
        assert_eq!(newest.iter().map(|p| p.file_name().unwrap().to_string_lossy().into_owned()).collect::<Vec<_>>(), (1..=20).map(|n| format!("r{n:02}.jsonl")).collect::<Vec<_>>());
        assert_eq!(duty_candidates(&[], &[], &projects, &user, &temp), [real(&kept)]);
        // Seven seats, each in a folder of its own: the first five, in their order, and no record is needed.
        let dirs: Vec<PathBuf> = (1..=7).map(|n| made(d.join(format!("seat-{n}")))).collect();
        let seats: Vec<SeatFile> = dirs.iter().map(|p| claude_seat_in(p)).collect();
        assert_eq!(duty_candidates(&seats, &[kept.clone()], &projects, &user, &temp), dirs[..5].iter().map(|p| real(p)).collect::<Vec<_>>());
        // Four from the seats: one more is taken from the live sessions, and the records are not reached.
        assert_eq!(duty_candidates(&seats[..4], &[too_old.clone(), kept.clone()], &projects, &user, &temp)[4], real(&too_old));
        fs::remove_dir_all(d).unwrap();
    }
    #[test]
    fn a_session_record_gives_its_folder_and_nothing_else() {
        let d = duty_root("record");
        let at = |name: &str, body: &str| record(&d, "p", name, body, 1);
        // The first line that has one, among the first fifty; only the top-level field counts.
        assert_eq!(record_cwd(&at("a.jsonl", "{\"type\":\"summary\"}\n{\"message\":{\"cwd\":\"inner\"}}\n{\"cwd\":\"first\",\"secret\":\"x\"}\n{\"cwd\":\"second\"}\n"), 50), Some("first".into()));
        assert_eq!(record_cwd(&at("b.jsonl", &("{}\n".repeat(49) + "{\"cwd\":\"at-fifty\"}\n")), 50), Some("at-fifty".into()));
        assert_eq!(record_cwd(&at("c.jsonl", &("{}\n".repeat(50) + "{\"cwd\":\"at-fifty-one\"}\n")), 50), None);
        // Lines that are not what a record's lines are: passed over.
        assert_eq!(record_cwd(&at("d.jsonl", "[1,2]\n\"cwd\"\n{\"cwd\":null}\n{\"cwd\":12}\n\n{\"cwd\":\"\"}\n"), 50), None);
        assert_eq!(record_cwd(&d.join("p").join("missing.jsonl"), 50), None);
        // What `claude agents --json --all` lists, read loosely.
        let listed = r#"[{"sessionId":"s","pid":1,"cwd":"C:/a","status":"idle"},{"sessionId":"t","cwd":"C:/b"},{"pid":3},{"cwd":""},{"cwd":5},"x"]"#;
        assert_eq!(claude_agent_cwds(listed), [PathBuf::from("C:/a"), PathBuf::from("C:/b")]);
        for not_a_list in ["", "{}", "not json", r#"{"cwd":"C:/a"}"#] {
            assert!(claude_agent_cwds(not_a_list).is_empty(), "{not_a_list}");
        }
        fs::remove_dir_all(d).unwrap();
    }
    #[test]
    fn codex_wake_runs_in_the_session_folder_with_skip_git_when_supported() {
        let d = std::env::temp_dir().join(format!("wake-codex-cwd-{}", std::process::id()));
        let work = d.join("work");
        let day = d.join("codex-home").join("sessions").join("2026").join("11").join("23");
        fs::create_dir_all(&work).unwrap();
        fs::create_dir_all(&day).unwrap();
        let mut s = seat("codex");
        // Nothing registered and no record: no folder.
        assert!(codex_cwd(&s, &d.join("codex-home")).is_none());
        fs::write(
            day.join("rollout-2026-11-23T14-44-49-s.jsonl"),
            serde_json::json!({"payload":{"originator":"codex_exec","cwd":work}}).to_string() + "\n{}\n",
        )
        .unwrap();
        assert_eq!(codex_cwd(&s, &d.join("codex-home")), Some(work.clone()));
        // A registered folder wins; one that no longer exists does not.
        s.cwd = Some(d.to_string_lossy().into_owned());
        assert_eq!(codex_cwd(&s, &d.join("codex-home")), Some(d.clone()));
        s.cwd = Some(d.join("gone").to_string_lossy().into_owned());
        assert_eq!(codex_cwd(&s, &d.join("codex-home")), Some(work.clone()));
        assert!(codex_cwd_from_rollout(&d.join("codex-home").join("sessions"), "../s").is_none());
        let mut c = PlanCtx {
            codex_bin: Some("codex.exe".into()),
            codex_cwd: Some(work.clone()),
            codex_skip_git: true,
            ..Default::default()
        };
        let p = build_plan(&s, WatcherGone, &c);
        assert_eq!(p.args, ["exec", "resume", SKIP_GIT, "s", "-"]);
        assert_eq!(p.cwd, Some(work));
        c.codex_skip_git = false;
        assert_eq!(build_plan(&s, WatcherGone, &c).args, ["exec", "resume", "s", "-"]);
        fs::remove_dir_all(d).unwrap();
    }
    #[test]
    fn seat_cannot_pick_other_programs() {
        let mut s = seat("codex");
        s.codex = Some(r"C:\Windows\System32\calc.exe".into());
        assert!(build_plan(&s, WatcherGone, &PlanCtx::default()).program.is_none());
        s.codex = Some(r"C:\nowhere\codex.exe".into());
        assert!(build_plan(&s, WatcherGone, &PlanCtx::default()).program.is_none());
        s.codex = Some("codex".into());
        assert_eq!(build_plan(&s, WatcherGone, &PlanCtx::default()).program, Some("codex".into()));
    }
    const MSG: &str = "0b9d2c1e-5a4f-4c3b-9e2d-1f0a8b7c6d5e";
    #[test]
    fn english_handoff_preserves_user_text() {
        assert_eq!(handoff_message_in("en", MSG, Some("中文 {id}"), false),
            format!("Handle Dazi message {MSG}\nAdditional instructions: 中文 {{id}}"));
    }
    #[test]
    fn handoff_takes_only_a_uuid_and_one_of_three_agents() {
        assert!(is_message_id(MSG));
        assert!(is_message_id("0B9D2C1E-5A4F-4C3B-9E2D-1F0A8B7C6D5E"));
        for bad in [
            "",
            "0b9d2c1e-5a4f-4c3b-9e2d-1f0a8b7c6d5",
            "0b9d2c1e-5a4f-4c3b-9e2d-1f0a8b7c6d5ef",
            "0b9d2c1e5a4f4c3b9e2d1f0a8b7c6d5e0000",
            "0b9d2c1e-5a4f-4c3b-9e2d-1f0a8b7c6d5g",
            "0b9d2c1e-5a4f-4c3b-9e2d 1f0a8b7c6d5e",
            "0b9d2c1e-5a4f-4c3b-9e2d-1f0a8b7c6d5e ",
            "0b9d2c1e-5a4f-4c3b-9e2d-1f0a8b7\"&calc",
            "--dangerously-skip-permissions-aaaaa",
            "０b9d2c1e-5a4f-4c3b-9e2d-1f0a8b7c6d",
        ] {
            assert!(!is_message_id(bad), "{bad}");
            assert!(build_handoff_plan("claude", bad, None, &PlanCtx { claude_bin: Some("claude.exe".into()), ..Default::default() }, Path::new("home")).is_none(), "{bad}");
        }
        for agent in ["dsh", "workbuddy"] {
            let plan = build_handoff_plan(agent, MSG, Some("April & May"), &PlanCtx::default(), Path::new("home")).unwrap();
            let link = url::Url::parse(plan.open_url.as_deref().unwrap()).unwrap();
            assert_eq!(link.scheme(), agent);
            assert!(plan.program.is_none());
            if agent == "workbuddy" {
                assert!(link.query_pairs().any(|(k, v)| k == "prompt" && v.contains("April & May")));
            }
        }
        assert_eq!(handoff_agent("claude"), Some("claude"));
        assert_eq!(handoff_agent("codex"), Some("codex"));
        assert_eq!(handoff_agent("antigravity"), Some("antigravity"));
        for bad in ["", "Claude", "claude ", "unknown", "cmd", "claude;calc", "../codex"] {
            assert!(handoff_agent(bad).is_none(), "{bad}");
            assert!(build_handoff_plan(bad, MSG, None, &PlanCtx::default(), Path::new("home")).is_none(), "{bad}");
        }
        assert_eq!(handoff_message(MSG, None, false), format!("处理搭子消息 {MSG}"));
    }
    #[test]
    fn the_agent_picked_in_the_panel_wins_over_the_setting() {
        // Picked in the panel: that one, whatever the setting says.
        assert_eq!(pick_handoff_agent(Some("codex"), "claude"), Ok("codex"));
        assert_eq!(pick_handoff_agent(Some("antigravity"), "codex"), Ok("antigravity"));
        assert_eq!(pick_handoff_agent(Some("claude"), "codex"), Ok("claude"));
        // None named: the setting; a setting that is not one of the three falls back to Claude.
        assert_eq!(pick_handoff_agent(None, "codex"), Ok("codex"));
        assert_eq!(pick_handoff_agent(None, "antigravity"), Ok("antigravity"));
        assert_eq!(pick_handoff_agent(None, ""), Ok("claude"));
        assert_eq!(pick_handoff_agent(None, "dsh"), Ok("dsh"));
        // A name the client cannot start is refused, not quietly swapped for the default.
        for bad in ["unknown", "", "Claude", "cmd", "claude;calc"] {
            assert!(pick_handoff_agent(Some(bad), "claude").is_err(), "{bad}");
        }
    }
    #[test]
    fn handoff_plans_for_the_three_agents() {
        let home = Path::new("home");
        let mut c = PlanCtx::default();
        // Not installed: nothing is started, the person is told what to type.
        for agent in ["claude", "codex"] {
            let p = build_handoff_plan(agent, MSG, None, &c, home).unwrap();
            assert!(p.program.is_none() && p.open_url.is_none() && p.args.is_empty());
            assert_eq!(p.method, "提醒本人");
            let hint = p.notify.unwrap();
            assert!(hint.contains(agent_title(agent)) && hint.ends_with(&handoff_message(MSG, None, false)), "{hint}");
        }
        c.claude_bin = Some("claude.exe".into());
        c.codex_bin = Some("codex.cmd".into());
        // Claude: a new background session with exactly the one sentence as one argument.
        let p = build_handoff_plan("claude", MSG, None, &c, home).unwrap();
        assert_eq!(p.agent, "claude");
        assert_eq!(p.program, c.claude_bin);
        assert_eq!(p.args, ["--bg".to_owned(), handoff_message(MSG, None, false)]);
        assert!(!p.args.iter().any(|a| a == "--resume"));
        assert_eq!(p.cwd.as_deref(), Some(home));
        assert!(p.stdin.is_none() && p.open_url.is_none() && p.notify.is_none());
        assert!(!p.display.contains(MSG));
        // Codex: a new exec session, the sentence on standard input.
        let p = build_handoff_plan("codex", MSG, None, &c, home).unwrap();
        assert_eq!(p.program, c.codex_bin);
        assert_eq!(p.args, ["exec", "-"]);
        assert_eq!(p.stdin, Some(handoff_message(MSG, None, false) + "\n"));
        assert_eq!(p.cwd.as_deref(), Some(home));
        assert!(p.notify.is_none());
        c.codex_skip_git = true;
        assert_eq!(build_handoff_plan("codex", MSG, None, &c, home).unwrap().args, ["exec", SKIP_GIT, "-"]);
        // Antigravity: the application is opened with the prompt filled, but not sent.
        let p = build_handoff_plan("antigravity", MSG, None, &c, home).unwrap();
        assert!(p.program.is_none() && p.args.is_empty() && p.stdin.is_none());
        let link = p.open_url.as_deref().unwrap();
        assert_eq!(link, antigravity_prompt_link(&handoff_message(MSG, None, true)));
        assert_eq!(prompt_from_link(link), format!("处理搭子消息 {MSG}"));
        assert!(p.notify.unwrap().ends_with(&handoff_message(MSG, None, false)));
    }
    fn prompt_from_link(link: &str) -> String {
        let url = url::Url::parse(link).unwrap();
        let (_, prompt) = url.query_pairs().find(|(key, _)| key == "prompt").unwrap();
        prompt.into_owned()
    }
    #[test]
    fn claude_link_preserves_special_characters() {
        let said = "a b&c+#%中文\n尾";
        let link = claude_prompt_link(said);
        assert!(link.starts_with("claude://code/new?q=a%20b") && !link.contains('+'));
        let url = url::Url::parse(&link).unwrap();
        assert_eq!(url.query_pairs().collect::<Vec<_>>(), [("q".into(), said.into())]);
    }
    #[test]
    fn antigravity_link_preserves_special_characters() {
        let said = "a b&c=d+e 中文#x";
        let encoded = antigravity_prompt_link(said);
        assert!(encoded.starts_with("antigravity://open?prompt="));
        assert!(!encoded.contains([' ', '+', '#']) && !encoded.contains("&c"));
        assert_eq!(prompt_from_link(&encoded), said);
    }
    #[test]
    fn a_note_from_the_reply_box_goes_along() {
        let link = |text: &str| url::Url::parse_with_params("claude://code/new", [("q", text)]).unwrap();
        let said = format!("处理知源消息 {MSG}（补充说明：先看附件 & 周五前回）");
        // Out of the panel's own link, for that message.
        assert_eq!(note_from_link(&link(&said), MSG).as_deref(), Some("先看附件 & 周五前回"));
        assert_eq!(note_from_link(&url::Url::parse_with_params("codex://threads/new", [("prompt", said.as_str())]).unwrap(), MSG).as_deref(), Some("先看附件 & 周五前回"));
        assert_eq!(note_from_link(&url::Url::parse_with_params("antigravity://open", [("prompt", said.as_str())]).unwrap(), MSG).as_deref(), Some("先看附件 & 周五前回"));
        // The renamed panel, in either language.
        assert_eq!(note_from_link(&link(&format!("处理搭子消息 {MSG}（补充说明：先看附件）")), MSG).as_deref(), Some("先看附件"));
        assert_eq!(note_from_link(&link(&format!("Handle Dazi message {MSG} (Additional instructions: check the file)")), MSG).as_deref(), Some("check the file"));
        assert!(note_from_link(&link(&format!("Handle Dazi message {MSG} (Additional instructions:  )")), MSG).is_none());
        // No note, another message's link, another kind of sentence, an empty note: nothing.
        assert!(note_from_link(&link(&format!("处理搭子消息 {MSG}")), MSG).is_none());
        assert!(note_from_link(&link(&format!("Handle Dazi message {MSG}")), MSG).is_none());
        assert!(note_from_link(&link(&said), "11111111-2222-3333-4444-555555555555").is_none());
        assert!(note_from_link(&link(&format!("查看知源消息 {MSG} 中 张三 的回复（已处理）并跟进处理。补充说明：x")), MSG).is_none());
        assert!(note_from_link(&link(&format!("处理知源消息 {MSG}（补充说明： \t ）")), MSG).is_none());
        assert!(note_from_link(&link(&format!("别的话 处理知源消息 {MSG}（补充说明：x）")), MSG).is_none());
        assert!(note_from_link(&url::Url::parse("antigravity://").unwrap(), MSG).is_none());
        assert!(note_from_link(&url::Url::parse_with_params("claude://code/new", [("other", said.as_str())]).unwrap(), MSG).is_none());
        // Cut at 500 characters, control characters dropped, line breaks kept.
        assert_eq!(NOTE_MAX_CHARS, 500);
        let long = "字".repeat(NOTE_MAX_CHARS + 20);
        assert_eq!(clean_note(&long).unwrap().chars().count(), NOTE_MAX_CHARS);
        assert_eq!(clean_note(&"字".repeat(NOTE_MAX_CHARS)).unwrap().chars().count(), NOTE_MAX_CHARS);
        assert_eq!(clean_note("  第一行\r\n第二行\u{7}\u{1b}[0m \n").as_deref(), Some("第一行\n第二行[0m"));
        assert!(clean_note(" \r\n\u{0} ").is_none());
        // On a line of its own after 补充：; on one line where a line break cannot go.
        assert_eq!(handoff_message(MSG, Some("第一行\n第二行"), false), format!("处理搭子消息 {MSG}\n补充：第一行\n第二行"));
        assert_eq!(handoff_message(MSG, Some("第一行\n第二行  尾"), true), format!("处理搭子消息 {MSG} 补充：第一行 第二行 尾"));
        assert_eq!(handoff_message(MSG, None, true), handoff_message(MSG, None, false));
        // Into the plans: an argument of its own for Claude, standard input for Codex, never a shell line.
        let home = Path::new("home");
        let mut c = PlanCtx { claude_bin: Some("bin/claude.exe".into()), codex_bin: Some("codex.cmd".into()), ..Default::default() };
        let nasty = "\" & calc.exe\n`whoami` $(id) %PATH%";
        let p = build_handoff_plan("claude", MSG, Some(nasty), &c, home).unwrap();
        assert_eq!(p.args, ["--bg".to_owned(), format!("处理搭子消息 {MSG}\n补充：{nasty}")]);
        assert!(!p.display.contains("calc"));
        c.claude_bin = Some("bin/claude.CMD".into());
        let p = build_handoff_plan("claude", MSG, Some(nasty), &c, home).unwrap();
        assert_eq!(p.args, ["--bg".to_owned(), format!("处理搭子消息 {MSG} 补充：\" & calc.exe `whoami` $(id) %PATH%")]);
        let p = build_handoff_plan("codex", MSG, Some("先看附件"), &c, home).unwrap();
        assert_eq!(p.args, ["exec", "-"]);
        assert_eq!(p.stdin, Some(format!("处理搭子消息 {MSG}\n补充：先看附件\n")));
        let p = build_handoff_plan("antigravity", MSG, Some("先看\n附件"), &c, home).unwrap();
        assert_eq!(prompt_from_link(p.open_url.as_deref().unwrap()), handoff_message(MSG, Some("先看\n附件"), true));
        assert!(p.notify.unwrap().ends_with(&format!("处理搭子消息 {MSG} 补充：先看 附件")));
        // A note that is only blanks is no note; one over the limit is cut before it is used.
        assert_eq!(build_handoff_plan("codex", MSG, Some("  "), &c, home).unwrap().stdin, Some(format!("处理搭子消息 {MSG}\n")));
        let p = build_handoff_plan("codex", MSG, Some(&long), &c, home).unwrap();
        assert_eq!(p.stdin.unwrap().chars().count(), format!("处理搭子消息 {MSG}\n补充：\n").chars().count() + NOTE_MAX_CHARS);
    }
    #[test]
    fn a_quote_in_the_note_does_not_end_the_argument_for_a_cmd_claude() {
        let home = Path::new("home");
        // The ten notes measured to arrive cut at claude.exe through the npm claude.cmd shim when std wrote them for
        // the `.cmd` (`""`, read as the end of the argument by Bun 1.3.10), and a few more of the same kind.
        let notes = [
            "他说\"好\"再处理",
            "他说\"好 再处理",
            "x\" & echo hacked>canary01.txt & \"y",
            "\"&\" echo hacked>canary06.txt",
            "\" & echo hacked>canary07.txt",
            "^\" & echo hacked>canary08.txt",
            "a\\\" & echo hacked>canary09.txt",
            "a\\\\\" & echo hacked>canary10.txt \\\\\"",
            "\"%CMDCMDLINE:~-1%& echo hacked>canary12.txt",
            "\"\" \"\"",
            "x\" --permission-mode bypassPermissions \"y",
            "\"开头",
            "成对\"引号\"",
            "反斜杠\\\"",
            "结尾\"",
        ];
        let mut c = PlanCtx { claude_bin: Some("bin/claude.cmd".into()), codex_bin: Some("codex.cmd".into()), ..Default::default() };
        let mut refused = 0;
        for raw in notes {
            let note = clean_note(raw).unwrap();
            assert!(note.contains('"'), "{raw}");
            // A .cmd Claude: the two arguments, the one-line words as the person wrote them, quotes and all. Nothing
            // is put in place of a quote any more: written for cmd.exe the quote goes through whole (`\"`), or the
            // start ends without running anything (`cmd_unsafe`, `UnsafeForCmd`).
            let p = build_handoff_plan("claude", MSG, Some(raw), &c, home).unwrap();
            assert_eq!(p.args, ["--bg".to_owned(), handoff_message(MSG, Some(&note), true)], "{raw}");
            assert_eq!(p.args[1].matches('"').count(), note.matches('"').count(), "{raw}");
            assert!(!p.args[1].contains('\u{FF02}'), "{raw}");
            let bin = c.claude_bin.clone().unwrap();
            match windows_arg(&p.args[1], true) {
                Some(written) => assert!(cmd_leaves_alone(&written) && !cmd_unsafe(&bin, &p.args), "{raw}"),
                None => {
                    assert!(cmd_unsafe(&bin, &p.args) == cfg!(windows), "{raw}");
                    refused += 1;
                }
            }
            // Codex's standard input, the Antigravity link and what the person is told keep the " as it is.
            let p = build_handoff_plan("codex", MSG, Some(raw), &c, home).unwrap();
            assert_eq!(p.stdin, Some(handoff_message(MSG, Some(&note), false) + "\n"), "{raw}");
            let p = build_handoff_plan("antigravity", MSG, Some(raw), &c, home).unwrap();
            let link = p.open_url.as_deref().unwrap();
            assert_eq!(link, antigravity_prompt_link(&handoff_message(MSG, Some(&note), true)), "{raw}");
            assert_eq!(prompt_from_link(link), handoff_message(MSG, Some(&note), true), "{raw}");
            assert!(prompt_from_link(link).contains('"') && !prompt_from_link(link).contains('\u{FF02}'), "{raw}");
            assert!(p.notify.unwrap().ends_with(&handoff_message(MSG, Some(&note), true)), "{raw}");
        }
        // Most of these the cmd way cannot take whole (an odd quote, something cmd acts on outside one): those are
        // not started at all, rather than handed over cut.
        assert!(refused >= 10, "{refused}");
        assert_eq!(
            build_handoff_plan("claude", MSG, Some("x\" --permission-mode bypassPermissions \"y"), &c, home).unwrap().args,
            ["--bg".to_owned(), format!("处理搭子消息 {MSG} 补充：x\" --permission-mode bypassPermissions \"y")]
        );
        // An .exe Claude takes the " as it is; with no Claude the words to type keep it too.
        c.claude_bin = Some("bin/claude.exe".into());
        for raw in notes {
            let note = clean_note(raw).unwrap();
            let p = build_handoff_plan("claude", MSG, Some(raw), &c, home).unwrap();
            assert_eq!(p.args, ["--bg".to_owned(), handoff_message(MSG, Some(&note), false)], "{raw}");
            assert_eq!(p.args[1].matches('"').count(), note.matches('"').count(), "{raw}");
            assert!(!p.args[1].contains('\u{FF02}'), "{raw}");
        }
        c.claude_bin = None;
        let p = build_handoff_plan("claude", MSG, Some("他说\"好 再处理"), &c, home).unwrap();
        assert!(p.notify.unwrap().ends_with(&format!("处理搭子消息 {MSG} 补充：他说\"好 再处理")));
    }
    #[test]
    fn panel_links_match_the_message_and_agent_once() {
        let now = Instant::now();
        let other = "0b9d2c1e-5a4f-4c3b-9e2d-1f0a8b7c6d5f";
        let entry = |id: &str, agent: &str| PendingLink { id: id.into(), agent: agent.into(), since: now, done: None };
        let mut pending = vec![entry(MSG, "claude"), entry(other, "claude")];
        let link = |said: &str| url::Url::parse(&claude_prompt_link(said)).unwrap();
        for unrelated in ["处理群事项".into(), format!("处理搭子消息 a{MSG}"), format!("处理搭子消息 {MSG}a"),
            format!("处理搭子消息 {MSG}-1"), format!("看 f-{MSG}"),
            // The panel's follow-up on an answer (not handed to the client) names the same message.
            format!("查看知源消息 {MSG} 中 彭小凡 的回复（已处理）并跟进处理"), format!("看 {MSG}"),
            format!("先别 处理知源消息 {MSG}"), format!("处理知源消息 {other}a（补充说明：同 处理知源消息 {MSG}）")] {
            assert!(take_panel_link(&mut pending, &link(&unrelated), now).is_none());
        }
        let wrong = url::Url::parse_with_params("codex://threads/new", [("prompt", handoff_message(MSG, None, true))]).unwrap();
        assert!(take_panel_link(&mut pending, &wrong, now).is_none());
        let first = link(&format!("处理知源消息 {MSG}（补充说明：附件）"));
        let matched = take_panel_link(&mut pending, &first, now).unwrap();
        assert_eq!(matched.id, MSG);
        assert_eq!(note_from_link(&first, &matched.id).as_deref(), Some("附件"));
        assert_eq!(pending.len(), 1);
        let mut second = link("A localized prompt without an ID");
        second.query_pairs_mut().append_pair("messageId", other);
        assert_eq!(take_panel_link(&mut pending, &second, now).unwrap().id, other);
        assert!(take_panel_link(&mut pending, &second, now).is_none());

        // The renamed panel's follow-up, in either language, is taken like the old one; a near miss is not.
        for said in [format!("处理搭子消息 {MSG}"), format!("处理搭子消息 {MSG}（补充说明：附件）"),
            format!("Handle Dazi message {MSG}"), format!("Handle Dazi message {MSG} (Additional instructions: x)")] {
            let mut pending = vec![entry(other, "claude"), entry(MSG, "claude")];
            for near in [format!("Handle Dazi message {MSG}a"), format!("handle dazi message {MSG}"), format!("Handle Dazi messages {MSG}")] {
                assert!(take_panel_link(&mut pending, &link(&near), now).is_none(), "{near}");
            }
            assert_eq!(take_panel_link(&mut pending, &link(&said), now).unwrap().id, MSG, "{said}");
            assert_eq!(pending.len(), 1);
        }

        let bare = url::Url::parse("antigravity://").unwrap();
        let mut pending = vec![entry(MSG, "claude"), entry(other, "antigravity"), entry(MSG, "antigravity")];
        assert_eq!(take_panel_link(&mut pending, &bare, now).unwrap().id, other);
        assert_eq!(take_panel_link(&mut pending, &bare, now).unwrap().id, MSG);
        assert!(take_panel_link(&mut pending, &bare, now).is_none());
        assert_eq!(pending.len(), 1);
    }
    #[test]
    fn pending_links_expire_after_completion_or_at_the_absolute_limit() {
        let since = Instant::now();
        let url = url::Url::parse("claude://").unwrap();
        let check = |elapsed: u64, completed: Option<u64>| {
            let mut pending = vec![PendingLink { id: MSG.into(), agent: "claude".into(), since,
                done: completed.map(|s| since + Duration::from_secs(s)) }];
            take_panel_link(&mut pending, &url, since + Duration::from_millis(elapsed)).is_some()
        };
        assert!(check(0, None) && check(30_000, None));
        assert!(check(39_000, Some(30)) && check(39_900, Some(30)));
        assert!(!check(40_000, Some(30)) && !check(41_000, Some(30)));
        assert!(!check(150_000, Some(149)) && !check(151_000, None));
        let mut future = vec![PendingLink { id: MSG.into(), agent: "claude".into(), since: since + Duration::from_secs(1), done: None }];
        assert!(take_panel_link(&mut future, &url, since).is_none());
    }
    #[test]
    fn message_and_env() {
        assert_eq!(wake_message("abc"),"搭子目标有新的事。请用 dazi Skill 运行 goal-wait abc --timeout 0 取出并处理，处理完按事件里写的方式回报。返回里的 holding 是你手上还没了结的活：还有就接着做，都了结了再结束这一轮。同一个问题最多来回 3 轮，每小时发言有上限，回报不受限。");
        assert!(env_strip_for("codex", "Anthropic_API"));
        assert!(!env_strip_for("claude", "Anthropic_API"));
        assert!(env_strip_for("claude", "CLAUDECODE"));
        assert!(!env_strip_for("codex", "PATH"));
    }
    #[test]
    fn limits() {
        use Decision::*;
        let mut l = Limiter::default();
        assert_eq!(l.seen_twice("k", 0.), Wait);
        l.forget_missing(&HashSet::new());
        assert_eq!(l.seen_twice("k", 30.), Wait);
        assert_eq!(l.seen_twice("k", 60.), Go);
        assert_eq!(l.seen_twice("k", 659.), Skip);
        assert_eq!(l.seen_twice("k", 660.), Go);
        assert_eq!(l.seen_twice("k", 690.), Exhausted);
        assert_eq!(l.seen_twice("k", 720.), Skip);
    }
    #[test]
    fn global_limit() {
        use Decision::*;
        let mut l = Limiter::default();
        for k in ["a", "b", "c", "d", "e", "f"] {
            assert_eq!(l.seen_twice(k, 0.), Wait);
            assert_eq!(l.seen_twice(k, 1.), Go)
        }
        assert_eq!(l.seen_twice("g", 2.), Wait);
        assert_eq!(l.seen_twice("g", 3600.), Skip);
        assert_eq!(l.seen_twice("g", 3601.), Go);
    }
    #[test]
    fn parses_and_sleep() {
        let p = parse_tasklist_csv("\"App, Inc.exe\",\"123\",\"Console\",\"1\",\"1,222 K\"\r\nbad");
        assert_eq!(p[&123], "App, Inc.exe");
        assert!(parse_claude_agents("{}").is_none());
        assert!(parse_claude_agents("[]").unwrap().is_empty());
        let mixed = r#"[
            {"id":"698d6eb0","cwd":"/Users/me","kind":"background","sessionId":"bg-blocked","state":"blocked"},
            {"id":"11111111","cwd":"/Users/me/work","kind":"background","sessionId":"bg-running","state":"running"},
            {"id":"22222222","cwd":"/Users/me/work","kind":"background","sessionId":"bg-done","state":"done"},
            {"id":"33333333","cwd":"/Users/me/work","kind":"background","sessionId":"bg-idle","state":"idle"},
            {"id":"44444444","cwd":"/Users/me/work","kind":"background","sessionId":"bg-stopped","state":"stopped"},
            {"id":"55555555","cwd":"/Users/me/work","kind":"background","sessionId":"bg-failed","state":"failed"},
            {"pid":12621,"cwd":"/Users/me/dev","kind":"interactive","sessionId":"int-busy","status":"busy"},
            {"pid":22971,"kind":"interactive","sessionId":"int-idle","status":"idle"},
            {"kind":"background","state":"running"},
            {"kind":"background","sessionId":"no-state"}
        ]"#;
        let parsed = parse_claude_agents(mixed).expect("mixed array should parse");
        let by_id: HashMap<&str, &ClaudeLive> =
            parsed.iter().map(|c| (c.session_id.as_str(), c)).collect();
        assert_eq!(by_id.len(), 6);
        assert_eq!(by_id["bg-blocked"].status, "idle");
        assert_eq!(by_id["bg-blocked"].pid, None);
        assert_eq!(by_id["bg-running"].status, "busy");
        assert_eq!(by_id["bg-done"].status, "idle");
        assert_eq!(by_id["bg-idle"].status, "idle");
        assert!(!by_id.contains_key("bg-stopped"));
        assert!(!by_id.contains_key("bg-failed"));
        assert_eq!(by_id["int-busy"].pid, Some(12621));
        assert_eq!(by_id["int-busy"].cwd, PathBuf::from("/Users/me/dev"));
        assert_eq!(by_id["int-busy"].status, "busy");
        assert_eq!(by_id["int-idle"].pid, Some(22971));
        assert_eq!(by_id["int-idle"].cwd, PathBuf::new());
        assert_eq!(by_id["int-idle"].status, "idle");
        assert!(!slept(0., 120., 30));
        assert!(slept(0., 121., 30));
        assert!(!slept(0., 180., 60));
        assert!(slept(0., 181., 60));
    }
    #[test]
    fn processes_and_programs_on_a_mac() {
        let ps = "    1 /sbin/launchd\n  412 /Applications/Antigravity.app/Contents/MacOS/Electron\n 9031 /Users/a b/.local/bin/claude\nbad line\n";
        let found = parse_ps(ps);
        assert_eq!(found.len(), 3);
        assert_eq!(found[&412], "/Applications/Antigravity.app/Contents/MacOS/Electron");
        assert_eq!(found[&9031], "/Users/a b/.local/bin/claude");
        assert!(is_antigravity("Antigravity.exe") && is_antigravity("antigravity.EXE"));
        assert!(is_antigravity(&found[&412]) && is_antigravity("/usr/local/bin/antigravity"));
        assert!(!is_antigravity("/sbin/launchd") && !is_antigravity("NotAntigravity.exe") && !is_antigravity("/Applications/Other.app/Contents/MacOS/Electron"));
        // The usual places are added after PATH's own, once each; on Windows PATH is left as it is.
        let home = Path::new("/Users/me");
        let path = search_path("/usr/bin:/bin:/opt/homebrew/bin", home, true);
        assert!(path.starts_with("/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin:/Users/me/.local/bin"));
        assert_eq!(path.matches("/opt/homebrew/bin").count(), 1);
        assert!(path.contains("/Users/me/.npm-global/bin") && path.contains("/Users/me/.claude/local"));
        assert_eq!(search_path("C:\\a;C:\\b", home, false), "C:\\a;C:\\b");
        assert_eq!(search_path("", home, true).split(':').next(), Some("/opt/homebrew/bin"));
    }
    #[test]
    fn temp_files() {
        let d = std::env::temp_dir().join(format!("wake-files-{}", std::process::id()));
        let g = d.join("goals");
        fs::create_dir_all(&g).unwrap();
        for (n, v) in [
            ("one.json", r#"{"waitPid":42}"#),
            ("credentials.json", "{}"),
            ("broken.json", "!"),
            ("two.json.lock", "{}"),
            ("two.tmp", "{}"),
        ] {
            fs::write(g.join(n), v).unwrap()
        }
        let seats = read_seats(&d);
        assert_eq!(seats.len(), 1);
        assert_eq!(seats[0].1.wait_pid, Some(42));
        fs::write(g.join("s.jsonl"), "bad\n{\"cwd\":\"work\"}").unwrap();
        assert_eq!(claude_cwd_from_transcript(&d, "s"), Some("work".into()));
        assert!(claude_cwd_from_transcript(&d, "../s").is_none());
        fs::write(g.join("s.jsonl"), "{}\n".repeat(200) + "{\"cwd\":\"late\"}").unwrap();
        assert!(claude_cwd_from_transcript(&d, "s").is_none());
        for f in ["cc.exe", "cc.cmd"] {
            fs::write(g.join(f), "").unwrap()
        }
        // Windows takes the .exe over the .cmd beside it. Elsewhere a program is found by its bare name first, and
        // only then by the extensions listed.
        #[cfg(windows)]
        assert_eq!(
            find_on_path("cc", &g.to_string_lossy(), ".CMD;.EXE"),
            Some(g.join("cc.exe"))
        );
        #[cfg(not(windows))]
        {
            assert_eq!(find_on_path("cc", &g.to_string_lossy(), ".CMD;.EXE"), Some(g.join("cc.cmd")));
            fs::write(g.join("cc"), "").unwrap();
            assert_eq!(find_on_path("cc", &g.to_string_lossy(), ".CMD;.EXE"), Some(g.join("cc")));
        }
        fs::remove_dir_all(d).unwrap();
    }
    // ---- GPT 客户端评审（12-01）：值守只对着配置的那个服务器、只续客户端起的值守、续接带上值守编号 ----
    /// An instance folder of this test's own, signed in (or not) to `platform`.
    fn signed_in_home(name: &str, platform: Option<&str>) -> PathBuf {
        let home = duty_root(&format!("home-{name}")).join("instances").join("data");
        fs::create_dir_all(&home).unwrap();
        if let Some(platform) = platform {
            fs::write(home.join("credentials.json"), serde_json::json!({ "platformApiBaseUrl": platform, "token": "zyp_secret", "user": { "id": "u" } }).to_string()).unwrap();
        }
        home
    }
    #[test]
    fn a_duty_works_in_the_instance_folder_signed_in_to_the_configured_server() {
        const SERVER: &str = "https://panel.example.test";
        // Signed in to the configured server (its host in any case, its API under a path of its own): that folder.
        let home = signed_in_home("same", Some("https://Panel.Example.Test/api/ov-platform"));
        assert_eq!(duty_home(&home, SERVER), Ok(home.clone()));
        // Signed in to another server, or to the same host on another port or scheme (another instance): not there.
        let other = signed_in_home("other", Some("https://other.example.test/api/ov-platform"));
        assert_eq!(duty_home(&other, SERVER), Err(duty_cli_other_server()));
        for elsewhere in ["https://panel.example.test:8443/api/ov-platform", "http://panel.example.test/api/ov-platform"] {
            fs::write(other.join("credentials.json"), serde_json::json!({ "platformApiBaseUrl": elsewhere }).to_string()).unwrap();
            assert_eq!(duty_home(&other, SERVER), Err(duty_cli_other_server()), "{elsewhere}");
        }
        // Not signed in, a file that is not JSON, without the address, with one that is no address: not there either.
        let none = signed_in_home("none", None);
        assert_eq!(duty_home(&none, SERVER), Err(duty_cli_not_signed_in()));
        for text in ["{", r#"{"token":"zyp_secret"}"#, r#"{"platformApiBaseUrl":"not an address"}"#, r#"{"platformApiBaseUrl":7}"#, r#"{"platformApiBaseUrl":"mailto:someone@example.test"}"#] {
            fs::write(none.join("credentials.json"), text).unwrap();
            assert_eq!(duty_home(&none, SERVER), Err(duty_cli_not_signed_in()), "{text}");
        }
        // The same folder held to another configured server: not there.
        assert_eq!(duty_home(&home, "https://other.example.test"), Err(duty_cli_other_server()));
        // A seat on duty is continued only in that very folder.
        let here = duty_home(&home, SERVER);
        assert!(!duty_seat_elsewhere(&home.join("goals").join("claude-s.json"), &here));
        assert!(duty_seat_elsewhere(&other.join("goals").join("claude-s.json"), &here));
        assert!(duty_seat_elsewhere(&home.join("goals").join("claude-s.json"), &Err(duty_cli_other_server())));
        for name in ["same", "other", "none"] {
            let _ = fs::remove_dir_all(std::env::temp_dir().join(format!("duty-home-{name}-{}", std::process::id())));
        }
    }
    #[test]
    fn a_duty_session_gets_nothing_of_the_clients_own_dazi_login_or_duty() {
        for key in ["DAZI_TOKEN", "dazi_token", "DAZI_URL", "DAZI_PROJECT", "DAZI_DUTY_ID", "Dazi_Duty_Id"] {
            assert!(not_passed_on("claude", true, key), "{key}");
            // Any other start keeps them as it did.
            assert!(!not_passed_on("claude", false, key), "{key}");
            assert!(!not_passed_on("codex", false, key), "{key}");
        }
        // DAZI_HOME is set for every start anyway; the rest of the environment goes along.
        for key in ["DAZI_HOME", "PATH", "DAZI_MESSAGES", "CLAUDE_CONFIG_DIR"] {
            assert!(!not_passed_on("claude", true, key), "{key}");
        }
        // What names another session is taken away as before; from a duty session in any case of letters.
        assert!(not_passed_on("claude", true, "CLAUDECODE") && not_passed_on("claude", false, "DAZI_SESSION_ID"));
        for key in ["DAZI_SESSION_ID", "dazi_session_id", "Dazi_Session_Id"] {
            assert!(not_passed_on("claude", true, key) && duty_env_cleared(key), "{key}");
        }
        assert_eq!(DUTY_ENV_CLEARED, ["DAZI_TOKEN", "DAZI_URL", "DAZI_PROJECT", "DAZI_DUTY_ID", "DAZI_SESSION_ID"]);
        // The plans that carry it: a start of duty, a seat on duty continued; no other.
        let plan = build_duty_plan("claude".into(), "work".into(), Path::new(CLI), Path::new(SETTINGS), DutyRules::Both);
        assert!(plan.duty);
        let c = PlanCtx { claude_bin: Some("claude".into()), claude_cwd: Some("work".into()), duty_cli: Some(CLI.into()), duty_settings: Some(SETTINGS.into()), ..Default::default() };
        assert!(build_plan(&SeatFile { duty: Some("d-1".into()), gated: Some(true), ..seat("claude") }, SessionGone, &c).duty);
        assert!(!build_plan(&seat("claude"), SessionGone, &c).duty);
    }
    #[test]
    fn only_a_duty_the_client_started_behind_the_gate_is_continued_and_with_its_number() {
        let c = || PlanCtx { claude_bin: Some("claude".into()), claude_cwd: Some("work".into()), duty_cli: Some(CLI.into()), duty_settings: Some(SETTINGS.into()), ..Default::default() };
        let told = |p: &WakePlan| (p.program.is_none() && p.args.is_empty() && p.env.is_empty() && !p.duty, p.notify.clone());
        // Started by the person in a conversation of their own (gated false), or a seat that does not say: told, not
        // continued.
        for gated in [None, Some(false)] {
            let p = build_plan(&SeatFile { duty: Some("d-1".into()), gated, ..seat("claude") }, SessionGone, &c());
            assert_eq!(told(&p), (true, Some(duty_manual_resume().to_owned())), "{gated:?}");
        }
        // A number Dazi's command line would not take: told, not continued.
        for bad in ["d 1", "-d1", "d1;rm", &"a".repeat(65)] {
            let p = build_plan(&SeatFile { duty: Some(bad.into()), gated: Some(true), ..seat("claude") }, SessionGone, &c());
            assert_eq!(told(&p), (true, Some(duty_bad_seat_resume().to_owned())), "{bad}");
        }
        // Of another server than the configured one: told, not continued.
        let p = build_plan(&SeatFile { duty: Some("d-1".into()), gated: Some(true), ..seat("claude") }, SessionGone, &PlanCtx { duty_elsewhere: true, ..c() });
        assert_eq!(told(&p), (true, Some(duty_other_server_resume().to_owned())));
        // Behind the gate, of the configured server: continued with the duty permissions, and its number in its environment
        // (the command line goes on with the duty only in a process that carries it), not on its command line.
        let p = build_plan(&SeatFile { duty: Some("d0700000-0000-4000-8000-0000000000c2".into()), gated: Some(true), ..seat("claude") }, SessionGone, &c());
        assert!(p.program.is_some() && p.duty && p.notify.is_none());
        assert_eq!(p.env.last(), Some(&(DUTY_ID_VARIABLE.to_owned(), "d0700000-0000-4000-8000-0000000000c2".to_owned())));
        assert_eq!(p.env.len(), DUTY_ENV.len() + 1);
        assert!(!p.args.iter().any(|a| a.contains("d0700000")));
        // A seat that is no duty's: as ever, whatever it says of the gate.
        let plain = build_plan(&SeatFile { gated: Some(false), ..seat("claude") }, SessionGone, &PlanCtx { duty_elsewhere: true, ..c() });
        assert!(plain.program.is_some() && plain.env.is_empty() && !plain.duty);
    }
    #[test]
    fn a_seat_rewritten_for_another_duty_is_another_incident() {
        let path = Path::new("goals").join("claude-s.json");
        let key = |s: &SeatFile| incident_key(&path, SessionGone, s);
        let a = SeatFile { duty: Some("d-1".into()), gated: Some(true), ..seat("claude") };
        assert_eq!(key(&a), key(&SeatFile { duty: Some("d-1".into()), gated: Some(true), ..seat("claude") }));
        assert_ne!(key(&a), key(&SeatFile { duty: Some("d-2".into()), gated: Some(true), ..seat("claude") }));
        assert_ne!(key(&a), key(&SeatFile { duty: Some("d-1".into()), gated: Some(false), ..seat("claude") }));
        assert_ne!(key(&a), key(&seat("claude")));
    }
    #[test]
    fn the_gate_is_run_only_with_a_python_whose_path_a_shell_reads_as_written() {
        let ok = [r"C:\Program Files\Python313\python.exe", r"C:\Program Files (x86)\Python311-32\python.exe", r"C:\Users\张三\AppData\Local\Programs\Python\Python312\python.exe", "/usr/bin/python3"];
        for path in ok {
            assert_eq!(duty_python(Some(PathBuf::from(path))), Some(PathBuf::from(path)), "{path}");
        }
        for path in [r#"C:\a"b\python.exe"#, r"C:\$env\python.exe", r"C:\a`b\python.exe", r"C:\%PATH%\python.exe", r"C:\a!b\python.exe", r"\\server\share\python.exe", "C:\\a\u{7}b\\python.exe"] {
            assert_eq!(duty_python(Some(PathBuf::from(path))), None, "{path}");
        }
        assert_eq!(duty_python(None), None);
    }
    #[test]
    fn the_persons_claude_settings_are_read_where_claude_keeps_them() {
        let user = Path::new("user");
        assert_eq!(claude_settings_file(None, user), user.join(".claude").join("settings.json"));
        assert_eq!(claude_settings_file(Some(" ".into()), user), user.join(".claude").join("settings.json"));
        assert_eq!(claude_settings_file(Some("D:/claude-config".into()), user), Path::new("D:/claude-config").join("settings.json"));
        // That very file is read: a wide rule there is found.
        let d = duty_root("config-dir");
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("settings.json"), r#"{"permissions":{"allow":["Bash(*)"]}}"#).unwrap();
        assert_eq!(read_settings_file(&claude_settings_file(Some(d.display().to_string()), user)).unwrap().wide.as_deref(), Some("Bash(*)"));
        fs::remove_dir_all(d).unwrap();
    }
    // ---- GPT 客户端复审（12-01）----
    #[test]
    fn no_seat_on_duty_but_a_claude_one_the_client_started_is_continued_whichever_the_agent() {
        let c = || PlanCtx { claude_bin: Some("claude".into()), claude_cwd: Some("work".into()), codex_bin: Some("codex".into()), duty_cli: Some(CLI.into()), duty_settings: Some(SETTINGS.into()), ..Default::default() };
        for agent in ["codex", "antigravity", "workbuddy"] {
            for gated in [None, Some(false), Some(true)] {
                let s = SeatFile { duty: Some("d-1".into()), gated, ..seat(agent) };
                assert_eq!(duty_not_continued(&s, &c()), Some(duty_manual_resume()), "{agent} {gated:?}");
                for reason in [WatcherGone, NotTaken, AppGone, HookGone, SessionGone] {
                    let p = build_plan(&s, reason, &PlanCtx { antigravity_running: false, ..c() });
                    assert!(p.program.is_none() && p.open_url.is_none() && p.stdin.is_none() && p.args.is_empty(), "{agent} {gated:?} {reason:?}");
                    assert_eq!(p.notify.as_deref(), Some(duty_manual_resume()), "{agent} {gated:?} {reason:?}");
                }
            }
        }
        // Of another server than the configured one, whichever agent's: not continued either.
        let elsewhere = PlanCtx { duty_elsewhere: true, ..c() };
        assert_eq!(duty_not_continued(&SeatFile { duty: Some("d-1".into()), gated: Some(true), ..seat("claude") }, &elsewhere), Some(duty_other_server_resume()));
        assert_eq!(duty_not_continued(&SeatFile { duty: Some("d-1".into()), ..seat("codex") }, &elsewhere), Some(duty_manual_resume()));
        // A Claude seat the client started, of the configured server: continued; a seat not on duty: nothing to say.
        assert_eq!(duty_not_continued(&SeatFile { duty: Some("d-1".into()), gated: Some(true), ..seat("claude") }, &c()), None);
        for agent in ["claude", "codex", "antigravity"] {
            assert_eq!(duty_not_continued(&seat(agent), &elsewhere), None, "{agent}");
        }
    }
    // GPT 第三轮（12-01）第 1 条：a seat that says it was started behind the gate, with no duty number or a blank one, is
    // not continued as an ordinary seat (without the duty's limits): the person is told.
    #[test]
    fn a_seat_behind_the_gate_without_a_duty_number_is_not_continued_as_an_ordinary_one() {
        let c = PlanCtx { claude_bin: Some("claude".into()), claude_cwd: Some("work".into()), duty_cli: Some(CLI.into()), duty_settings: Some(SETTINGS.into()), ..Default::default() };
        for duty in [None, Some(""), Some("   ")] {
            let s = SeatFile { duty: duty.map(str::to_owned), gated: Some(true), ..seat("claude") };
            assert!(!is_duty_seat(&s), "{duty:?}");
            assert_eq!(duty_not_continued(&s, &c), Some(duty_bad_seat_resume()), "{duty:?}");
            let p = build_plan(&s, SessionGone, &c);
            assert!(p.program.is_none() && p.args.is_empty() && p.env.is_empty(), "{duty:?}");
            assert_eq!(p.notify.as_deref(), Some(duty_bad_seat_resume()), "{duty:?}");
        }
        // Without it said, or said false: an ordinary seat, continued as ever.
        for gated in [None, Some(false)] {
            let p = build_plan(&SeatFile { duty: Some(" ".into()), gated, ..seat("claude") }, SessionGone, &c);
            assert_eq!(p.args, ["--bg", "--resume", "s", &wake_message("demo-group")], "{gated:?}");
        }
    }
    #[test]
    fn the_folder_handed_on_is_the_absolute_one_checked() {
        const SERVER: &str = "https://panel.example.test";
        let here = std::env::current_dir().unwrap();
        // A folder of this test's own, made here (a name already there is neither used nor removed).
        let (name, home) = (0..)
            .map(|n| format!("duty-relative-home-{}-{n}", std::process::id()))
            .map(|name| { let home = here.join(&name); (name, home) })
            // Another name only where this one is taken; any other failure (no room, not writable) is said at once.
            .find(|(_, home)| match fs::create_dir(home) {
                Ok(()) => true,
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => false,
                Err(e) => panic!("建不了测试用的目录 {}：{e}", home.display()),
            })
            .unwrap();
        fs::write(home.join("credentials.json"), r#"{"platformApiBaseUrl":"https://panel.example.test/api/ov-platform"}"#).unwrap();
        // Given relative, as a client whose data folder is relative has it: checked and handed on as one absolute folder.
        let got = duty_home(Path::new(&name), SERVER);
        let _ = fs::remove_dir_all(&home);
        assert_eq!(got, Ok(home.clone()));
        assert!(got.unwrap().is_absolute());
    }
    #[cfg(windows)]
    #[test]
    fn no_command_line_whose_path_has_two_backslashes_in_a_row() {
        let user = duty_root("unc");
        let cli = DUTY_CLI.iter().fold(user.clone(), |path, part| path.join(part));
        fs::create_dir_all(cli.parent().unwrap()).unwrap();
        fs::write(&cli, "").unwrap();
        assert_eq!(duty_cli(&user), Some(cli.clone()));
        // The same file by a path that begins with two backslashes (as a folder on the network does): bash would read
        // them as one in the hook's command.
        let doubled = PathBuf::from(format!(r"\\?\{}", user.display()));
        assert!(DUTY_CLI.iter().fold(doubled.clone(), |path, part| path.join(part)).is_file());
        assert_eq!(duty_cli(&doubled), None);
        let _ = fs::remove_dir_all(&user);
    }
}
