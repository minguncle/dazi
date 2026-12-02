use super::{open_external, wake::*, Settings, SharedSettings};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    env, fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;

#[derive(Clone, Serialize, Default)]
pub struct WakeStatus {
    enabled: bool,
    paused: bool,
    dry_run: bool,
    dry_run_forced: bool,
    interval_secs: u64,
    homes: Vec<PathBuf>,
    last_check_utc: String,
    seats: Vec<SeatStatus>,
    recent: Vec<Log>,
    island_text: String,
}
#[derive(Clone, Serialize)]
struct SeatStatus {
    agent: String,
    session8: String,
    verdict: String,
    /// In order: waiting, busy or being watched; not one that needs waking or the person's attention.
    ok: bool,
}
#[derive(Clone, Serialize, Default)]
struct Log {
    at_utc: String,
    agent: String,
    session: String,
    reason: String,
    method: String,
    command: String,
    result: String,
    dry_run: bool,
    /// What the panel's page is given of `result` (`PageLog`): the same where it is the client's own fixed words, only
    /// what kind of result it was where it carries what a program or the system said, or a folder of this computer.
    /// Set wherever an entry is made; never written to the log (the log has `result`).
    #[serde(skip)]
    page: String,
}
/// `Log::page` for a result: what a failure said (an exit code with the program's last words, a folder, an error of the
/// system's) stays on this computer; the client's own fixed words go as they are.
fn page_result(result: &str) -> String {
    page_result_in(crate::i18n::language(), result)
}
/// `page_result` for a result said in `language`.
fn page_result_in(language: &str, result: &str) -> String {
    let made_from = |id: &str| result.starts_with(lead(language, id));
    if made_from("process.failed") || made_from("handoff.claudeLaunchFailed") {
        crate::i18n::text(language, "page.failed").into()
    } else if made_from("handoff.claudeFallback") {
        crate::i18n::text(language, "page.claudeFallback").into()
    } else {
        result.to_owned()
    }
}
/// What every text made from this catalog message begins with in `language`: the message up to its first placeholder.
/// (Each of those `page_result` looks for has words in front of it, in either language: see its test.)
fn lead(language: &str, id: &str) -> &'static str {
    let text = crate::i18n::text(language, id);
    &text[..text.find('{').unwrap_or(text.len())]
}
/// 主动唤起 as the panel's 设置 → 客户端 shows it: the same state, without the folders of this computer the agents
/// live in, the sessions they are in, or the command lines that were run (they name sessions and paths; the page is
/// a page from the server).
#[derive(Clone, Serialize)]
pub struct PageWakeStatus {
    enabled: bool,
    paused: bool,
    dry_run: bool,
    dry_run_forced: bool,
    interval_secs: u64,
    last_check_utc: String,
    seat_status: &'static str,
    seats: Vec<PageSeat>,
    recent: Vec<PageLog>,
}
/// An agent as the page sees it: how it stands, not which session it is in.
#[derive(Clone, Serialize)]
struct PageSeat {
    agent: String,
    verdict: String,
    ok: bool,
}
#[derive(Clone, Serialize)]
struct PageLog {
    at_utc: String,
    agent: String,
    reason: String,
    method: String,
    result: String,
    dry_run: bool,
}
impl WakeStatus {
    pub fn for_page(&self) -> PageWakeStatus {
        PageWakeStatus {
            enabled: self.enabled,
            paused: self.paused,
            dry_run: self.dry_run,
            dry_run_forced: self.dry_run_forced,
            interval_secs: self.interval_secs,
            last_check_utc: self.last_check_utc.clone(),
            seat_status: if self.last_check_utc.is_empty() { "not_checked" } else if !self.enabled || self.paused { "paused" } else if self.seats.is_empty() { "no_compatible_seats" } else { "available" },
            seats: self.seats.iter().map(|s| PageSeat { agent: s.agent.clone(), verdict: s.verdict.clone(), ok: s.ok }).collect(),
            recent: self.recent.iter().map(|l| PageLog { at_utc: l.at_utc.clone(), agent: l.agent.clone(), reason: l.reason.clone(), method: l.method.clone(), result: l.page.clone(), dry_run: l.dry_run }).collect(),
        }
    }
}
/// One 转给 AI the person pressed in the panel, waiting for the worker.
pub struct Handoff {
    /// The agent it goes to: the one picked in the panel, or the client's default when the panel named none.
    pub agent: String,
    pub id: String,
    pub home: PathBuf,
    /// What the person wrote in the reply box, if the panel's link brought it (see `note_from_link`).
    pub note: Option<String>,
    pub at: Instant,
    /// Pressed on the floating bar, and the panel did not take it (it could not be made to press its own 转给 AI):
    /// the agent is started all the same, but the server has no record of the message being handed over.
    pub unrecorded: bool,
}
/// 值守: what the panel page is answered when it asks for duty to be started. `{ ok: true }`, or
/// `{ ok: false, reason, detail? }` with one of these reasons and no other: `unsupported` (not Claude),
/// `not_found` (no claude program), `untrusted` (no folder Claude trusts to start in), `failed` (it ran and gave an
/// error, or took too long; `detail` says which), `dry_run` (a rehearsal: written down, not done), `busy` (the
/// start asked for before has not given its result yet), `wide_allow` (the person's own Claude settings let any
/// command through; `detail` is the rule as written, or `bypassPermissions`; asked again with `accept_wide` once
/// the person has said to go ahead).
#[derive(Clone, Serialize, Debug, PartialEq, Eq)]
pub struct DutyResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}
/// `detail` is never longer than this many characters.
pub const DUTY_DETAIL_CHARS: usize = 200;
impl DutyResult {
    fn started() -> Self {
        DutyResult { ok: true, reason: String::new(), detail: None }
    }
    pub fn refused(reason: &str, detail: Option<&str>) -> Self {
        DutyResult { ok: false, reason: reason.into(), detail: detail.map(|d| d.chars().take(DUTY_DETAIL_CHARS).collect()) }
    }
    /// Asked for from a panel page the person has not signed in on yet (the welcome page, the home page).
    pub fn not_signed_in() -> Self {
        Self::refused("failed", Some(crate::i18n::t("duty.notSignedIn")))
    }
}
/// How long the page's request waits for the result of a start of duty before it is answered `failed` · 超时.
pub const DUTY_ANSWER_WAIT: Duration = Duration::from_secs(90);
/// One start of duty asked for by the panel, waiting for the worker. It carries no words from the page: only
/// which agent, and the folders of this computer to work with.
pub struct DutyRequest {
    agent: String,
    home: PathBuf,
    user: PathBuf,
    /// The rule of the person's own Claude settings that lets any command through, as the page was told it last
    /// (`Runtime::told_wide`), where the page now says the person wants duty all the same under it. Duty is started
    /// under wide settings only when they are still that very rule (`Worker::duty`).
    accepted_wide: Option<String>,
    /// The duty the page asked for (well formed: `wake::duty_id_ok`; a start without one is refused before it is
    /// queued). The session started for it is given it in its environment (`wake::with_duty_id`).
    duty_id: String,
    /// When it was asked for. The worker is through with it a good while before the page stops waiting.
    at: Instant,
    token: u64,
    /// The page has been answered already (it waited too long): nothing more is started for this one.
    given_up: std::sync::Arc<AtomicBool>,
    reply: std::sync::mpsc::Sender<DutyResult>,
}
/// One start of duty at a time: `busy` is the one the page has no answer to yet. `waiting` are those the worker
/// has not taken: that one, and before it any the page stopped waiting for (the worker starts nothing for those;
/// it writes down that they came too late).
#[derive(Default)]
struct DutySlot {
    waiting: VecDeque<DutyRequest>,
    busy: Option<(u64, std::sync::Arc<AtomicBool>)>,
    issued: u64,
}
/// 交给 AI pressed on the floating bar: the panel page is asked to do its own hand-over (so the server records it)
/// and the client waits this long for the panel's request to come by before it starts the agent on its own.
pub const PANEL_WAIT: Duration = Duration::from_secs(5);
pub struct Awaited {
    pub agent: String,
    pub id: String,
    pub home: PathBuf,
    pub since: Instant,
}
/// A hand-over waits this long for the panel's link, which may carry a note, before it is started without one.
pub const HANDOFF_NOTE_WAIT: Duration = Duration::from_millis(600);
pub fn handoff_ready(waited: Duration, has_note: bool) -> bool {
    has_note || waited >= HANDOFF_NOTE_WAIT
}
#[derive(Default)]
pub struct Runtime {
    status: Mutex<WakeStatus>,
    paused: AtomicBool,
    generation: AtomicU64,
    handoffs: Mutex<VecDeque<Handoff>>,
    pending_links: Mutex<Vec<PendingLink>>,
    /// Hand-overs taken and not yet through with (waiting, or being started and watched for an early failure).
    in_flight: std::sync::atomic::AtomicU32,
    /// The agent of the one taken last.
    at_work: Mutex<String>,
    /// Pressed on the floating bar, waiting for the panel to take them.
    awaited: Mutex<Vec<Awaited>>,
    /// 值守: the start of duty the panel asked for, if one is waiting or not yet answered.
    duty: Mutex<DutySlot>,
    /// 值守: the rule of the person's own settings the page was last told lets any command through (`wide_allow`),
    /// whole, with the duty it was told for and when. Only an answer to that, for that duty (`WIDE_TOLD_FOR` at most
    /// later), starts duty under it, and only once.
    wide_told: Mutex<Option<WideTold>>,
}
/// How long after the page was told of a wide rule (`wide_allow`) its "go ahead all the same" is taken.
pub const WIDE_TOLD_FOR: Duration = Duration::from_secs(600);
/// 值守: what the page was told of a wide rule (`Runtime::told_wide`).
struct WideTold {
    duty: String,
    rule: String,
    at: Instant,
}
impl Runtime {
    /// 值守: queues a start of duty for the worker (the same one that wakes and hands over, so they never run at
    /// once) and gives back what to wait on. Refused at once, with nothing queued and nothing started, for an agent
    /// other than Claude (`unsupported`) and while the start asked for before has no result yet (`busy`).
    /// `accept_wide`: the person has been told their own Claude settings let any command through (`wide_allow`) and
    /// wants duty all the same; without that, such settings are answered `wide_allow`. It counts only as an answer to
    /// the rule the page was told last (`told_wide`, `WIDE_TOLD_FOR` at most before).
    /// `duty_id`: the duty the page asked for (`duty/request`). Without one, or with one not well formed (`duty_id_ok`),
    /// refused at once (`failed` · `duty_no_id()`), with nothing queued and nothing started.
    pub fn start_duty(&self, agent: &str, home: PathBuf, user: PathBuf, accept_wide: bool, duty_id: Option<String>) -> Result<(u64, std::sync::mpsc::Receiver<DutyResult>), DutyResult> {
        if agent != "claude" {
            return Err(DutyResult::refused("unsupported", None));
        }
        let Some(duty_id) = duty_id.filter(|id| crate::wake::duty_id_ok(id)) else {
            return Err(DutyResult::refused("failed", Some(duty_no_id())));
        };
        let mut slot = self.duty.lock().unwrap();
        if slot.busy.is_some() {
            return Err(DutyResult::refused("busy", None));
        }
        // The go-ahead is taken once, by a start that is queued (one answered `busy` leaves it for the next try):
        // whatever it was told for, the next one has to be told again.
        let accepted_wide = if accept_wide {
            self.wide_told.lock().unwrap().take().filter(|told| told.duty == duty_id && told.at.elapsed() <= WIDE_TOLD_FOR).map(|told| told.rule)
        } else {
            None
        };
        slot.issued += 1;
        let token = slot.issued;
        let (reply, answer) = std::sync::mpsc::channel();
        let given_up = std::sync::Arc::new(AtomicBool::new(false));
        slot.busy = Some((token, given_up.clone()));
        slot.waiting.push_back(DutyRequest { agent: agent.into(), home, user, accepted_wide, duty_id, at: Instant::now(), token, given_up, reply });
        Ok((token, answer))
    }
    /// The page was told, for this duty, that this rule of the person's own settings (whole) lets any command through
    /// (`wide_allow`): an answer to it (`accept_wide`) for the same duty is taken, once, for a while (`WIDE_TOLD_FOR`).
    fn told_wide(&self, duty: &str, rule: &str) {
        *self.wide_told.lock().unwrap() = Some(WideTold { duty: duty.to_owned(), rule: rule.to_owned(), at: Instant::now() });
    }
    /// Waits for the worker's result, this long at most. Longer than that is answered `failed` · 超时, and that
    /// start is given up: the worker starts nothing (more) for it, whether it has got to it or not, and it is no
    /// longer in the way of the next one.
    pub fn await_duty(&self, token: u64, answer: std::sync::mpsc::Receiver<DutyResult>, limit: Duration) -> DutyResult {
        match answer.recv_timeout(limit) {
            Ok(result) => result,
            Err(_) => {
                self.give_up_duty(token);
                DutyResult::refused("failed", Some(crate::i18n::t("system.timeout")))
            }
        }
    }
    fn give_up_duty(&self, token: u64) {
        let mut slot = self.duty.lock().unwrap();
        if slot.busy.as_ref().is_some_and(|(t, _)| *t == token) {
            if let Some((_, given_up)) = slot.busy.take() {
                given_up.store(true, Ordering::SeqCst);
            }
        }
    }
    fn take_duty(&self) -> Option<DutyRequest> {
        self.duty.lock().unwrap().waiting.pop_front()
    }
    /// The worker is through with that start. (One given up in the meantime has made way already; a newer one is
    /// not touched.)
    fn duty_done(&self, token: u64) {
        let mut slot = self.duty.lock().unwrap();
        if slot.busy.as_ref().is_some_and(|(t, _)| *t == token) {
            slot.busy = None;
        }
    }
    /// Queues a hand-over for the worker, which starts it within a second or after the wake it is busy with.
    /// At most 20 wait; one pressed beyond that is refused.
    pub fn hand_off(&self, h: Handoff) -> bool {
        let mut queue = self.handoffs.lock().unwrap();
        if queue.len() >= 20 {
            return false;
        }
        *self.at_work.lock().unwrap() = h.agent.clone();
        if !h.unrecorded {
            let mut pending = self.pending_links.lock().unwrap();
            if pending.len() == 20 { pending.remove(0); }
            pending.push(PendingLink { id: h.id.clone(), agent: h.agent.clone(), since: h.at, done: None });
        }
        queue.push_back(h);
        self.in_flight.fetch_add(1, Ordering::SeqCst);
        true
    }
    /// The agent at work on something the person handed over, while the result is not in yet: from the press on
    /// the floating bar, through the start, and (where the client keeps the process: Codex) until it ends.
    pub fn working(&self) -> Option<String> {
        if let Some(a) = self.awaited.lock().unwrap().last() {
            return Some(a.agent.clone());
        }
        (self.in_flight.load(Ordering::SeqCst) > 0).then(|| self.at_work.lock().unwrap().clone())
    }
    /// Pressed on the floating bar: waits for the panel. Pressed twice for one message, it waits once.
    pub fn await_panel(&self, a: Awaited) {
        let mut waiting = self.awaited.lock().unwrap();
        if !waiting.iter().any(|w| w.id == a.id) && waiting.len() < 20 {
            waiting.push(a);
        }
    }
    /// The panel's own hand-over for that message came by: it is no longer waited for.
    pub fn panel_took(&self, id: &str) -> bool {
        let mut waiting = self.awaited.lock().unwrap();
        let before = waiting.len();
        waiting.retain(|w| w.id != id);
        waiting.len() != before
    }
    /// Those the panel did not take in time: started by the client itself, marked as not recorded by the server.
    fn overdue(&self, now: Instant) -> Vec<Handoff> {
        let mut waiting = self.awaited.lock().unwrap();
        let (late, still): (Vec<_>, Vec<_>) = waiting.drain(..).partition(|w| now.saturating_duration_since(w.since) >= PANEL_WAIT);
        waiting.extend(still);
        late.into_iter().map(|w| Handoff { agent: w.agent, id: w.id, home: w.home, note: None, at: now.checked_sub(HANDOFF_NOTE_WAIT).unwrap_or(now), unrecorded: true }).collect()
    }
    fn handoff_done(&self) {
        let _ = self.in_flight.fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1));
    }
    fn finished_panel_handoff(&self, h: &Handoff, now: Instant) {
        if h.unrecorded { return; }
        if let Some(p) = self.pending_links.lock().unwrap().iter_mut()
            .find(|p| p.id == h.id && p.agent == h.agent && p.since == h.at) {
            p.done = Some(now);
        }
    }
    pub fn consume_panel_link(&self, url: &url::Url, now: Instant, from_panel: bool) -> bool {
        let mut queue = self.handoffs.lock().unwrap();
        let Some(link) = take_panel_link(&mut self.pending_links.lock().unwrap(), url, now) else { return false };
        if from_panel {
            if let Some(note) = note_from_link(url, &link.id) {
                Self::attach_note(&mut queue, &link.id, &link.agent, link.since, note);
            }
        }
        true
    }
    /// The note for a hand-over that is still waiting; false when there is none waiting for that message.
    fn attach_note(queue: &mut VecDeque<Handoff>, id: &str, agent: &str, since: Instant, note: String) -> bool {
        match queue.iter_mut().find(|h| h.id == id && h.agent == agent && h.at == since && h.note.is_none() && !h.unrecorded) {
            Some(h) => {
                h.note = Some(note);
                true
            }
            None => false,
        }
    }
    /// Takes out the hand-overs that are due: those with their note, and those that waited long enough for one.
    fn due_handoffs(&self, now: Instant) -> Vec<Handoff> {
        let mut queue = self.handoffs.lock().unwrap();
        let (due, later): (Vec<_>, Vec<_>) = queue.drain(..).partition(|h| handoff_ready(now.saturating_duration_since(h.at), h.note.is_some()));
        queue.extend(later);
        due
    }
    pub fn check(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
    }
    pub fn is_paused(&self) -> bool { self.paused.load(Ordering::SeqCst) }
    pub fn pause(&self) -> bool {
        let previous = self.paused.fetch_xor(true, Ordering::SeqCst);
        self.check();
        !previous
    }
    pub fn status(&self) -> WakeStatus {
        self.status.lock().unwrap().clone()
    }
}
fn ts() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
}
fn utc(seconds: f64) -> String {
    // Gregorian civil date from days since 1970-01-01 (March-based year).
    let t = seconds as i64;
    let z = t / 86400 + 719468;
    let era = z / 146097;
    let day = z % 146097;
    let y = (day - day / 1460 + day / 36524 - day / 146096) / 365;
    let doy = day - (365 * y + y / 4 - y / 100);
    let m = (5 * doy + 2) / 153;
    let d = doy - (153 * m + 2) / 5 + 1;
    let year = y + era * 400 + i64::from(m >= 10);
    let month = if m < 10 { m + 3 } else { m - 9 };
    format!(
        "{year:04}-{month:02}-{d:02} {:02}:{:02}:{:02}",
        t / 3600 % 24,
        t / 60 % 60,
        t % 60
    )
}
fn command(path: &Path) -> Command {
    let mut cmd = Command::new(path);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd
}
fn stop(c: &mut Child) {
    // A Windows CLI installed as a .cmd can have a separate worker process.
    #[cfg(windows)]
    if matches!(c.try_wait(), Ok(None)) {
        let _ = command(Path::new("taskkill.exe"))
            .args(["/PID", &c.id().to_string(), "/T", "/F"])
            .status();
    }
    let _ = c.kill();
    let _ = c.wait();
}
fn wait(c: &mut Child, secs: u64) -> io::Result<std::process::ExitStatus> {
    wait_for(c, Duration::from_secs(secs))
}
/// Waits for the process to end, that long at most; one still running then is stopped (and let go of).
fn wait_for(c: &mut Child, limit: Duration) -> io::Result<std::process::ExitStatus> {
    let start = Instant::now();
    loop {
        if let Some(exit) = c.try_wait()? {
            return Ok(exit);
        }
        if start.elapsed() >= limit {
            stop(c);
            return Err(io::ErrorKind::TimedOut.into());
        }
        thread::sleep(Duration::from_millis(100))
    }
}
/// A start that ends before anything is run: the arguments are written for cmd.exe (the program is not an `.exe` or
/// `.com`: `takes_program_args`) and one of them cannot be handed to it whole (`windows_arg` writes none for it).
/// std's own way of writing such an argument for a `.cmd` (a `"` as `""`) is read back cut off by a Claude built with
/// Bun 1.3.10 behind npm's `claude.cmd` (seen 2026-11-30, eight kinds of argument: a lone `"`, a `"` before an `&`,
/// `"&"`, one beginning with `"`, `^"`, `\"`, `\\"`, a `"` with a `%`), and the pieces can be options of its own
/// (`" --permission-mode bypassPermissions "`); Claude Code 2.1.332 (Bun 1.4.6) reads them whole. So the client does
/// not fall back to it. Told apart from any other failure by `is_unsafe_for_cmd`; the words are `unsafe_for_cmd_text()`.
#[derive(Debug)]
pub struct UnsafeForCmd;
impl std::fmt::Display for UnsafeForCmd {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(unsafe_for_cmd_text())
    }
}
impl std::error::Error for UnsafeForCmd {}
/// Whether a start failed that way (an error `spawn`, and so `run_plan` and `execute`, give back as it is; a start
/// that goes from folder to folder ends as `TrustedStart::UnsafeForCmd`).
pub fn is_unsafe_for_cmd(error: &io::Error) -> bool {
    error.get_ref().is_some_and(|inner| inner.is::<UnsafeForCmd>())
}
/// The arguments, as the program is to read them back. On Windows the client writes them into the command line
/// itself (`windows_args`), and that text is what the program is given, as it is: so the command line is exactly as
/// long as `windows_command_line` counts it, and a `"` inside an argument (a duty rule) reaches the program whole
/// (see `windows_quoted`). For a `.cmd`, an argument that cannot be written so that cmd.exe passes it on as it is ends
/// the start there, `UnsafeForCmd`, with nothing run. Elsewhere the arguments are a list and nothing is written.
fn pass_args(cmd: &mut Command, program: &Path, args: &[String]) -> io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Written for cmd.exe unless the program is one that takes its arguments as a program does (`.exe`, `.com`):
        // std hands `claude.cmd.` to cmd.exe as well.
        let line = windows_args(args, !takes_program_args(program)).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, UnsafeForCmd))?;
        // std puts a blank in front of it, the one this has in front of its first argument.
        if let Some(rest) = line.strip_prefix(' ') {
            cmd.raw_arg(rest);
        }
    }
    #[cfg(not(windows))]
    {
        let _ = program;
        cmd.args(args);
    }
    Ok(())
}
fn probe_output(path: &Path, args: &[&str]) -> Option<String> {
    probe_output_within(path, args, Duration::from_secs(20))
}
/// What the program printed, if it ended well within that time. The arguments are written as for any start
/// (`pass_args`): no program, claude through its `.cmd` included, is given a command line written std's way.
fn probe_output_within(path: &Path, args: &[&str], limit: Duration) -> Option<String> {
    let mut cmd = command(path);
    pass_args(&mut cmd, path, &args.iter().map(|arg| arg.to_string()).collect::<Vec<_>>()).ok()?;
    let mut c = cmd.stdout(Stdio::piped()).spawn().ok()?;
    let mut pipe = c.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    thread::spawn(move || {
        let mut bytes = Vec::new();
        if pipe.read_to_end(&mut bytes).is_ok() {
            let _ = tx.send(bytes);
        }
    });
    if !wait_for(&mut c, limit).ok()?.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&rx.recv_timeout(Duration::from_secs(1)).ok()?).into_owned())
}
/// The claude program, wherever this client starts one (a wake, a hand-over, duty): the one on PATH, and npm's
/// `claude.cmd` as the `claude.exe` beside it that it runs (`claude_program`).
fn claude_bin() -> Option<PathBuf> {
    bin("claude").map(claude_program)
}
fn bin(name: &str) -> Option<PathBuf> {
    let home = env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
    find_on_path(
        name,
        &search_path(&env::var("PATH").unwrap_or_default(), &home, cfg!(not(windows))),
        &env::var("PATHEXT").unwrap_or_default(),
    )
}
/// The processes running now, by number: `tasklist` on Windows, `ps` elsewhere. None when they cannot be listed.
fn processes() -> Option<HashMap<u32, String>> {
    #[cfg(windows)]
    let found = probe_output(Path::new("tasklist.exe"), &["/FO", "CSV", "/NH"]).map(|t| parse_tasklist_csv(&t));
    #[cfg(not(windows))]
    let found = probe_output(Path::new("/bin/ps"), &["-axo", "pid=,comm="]).map(|t| parse_ps(&t));
    found
}
fn enabled(s: &Settings, a: &str) -> bool {
    match a {
        "claude" => s.wake_claude,
        "codex" => s.wake_codex,
        "antigravity" => s.wake_antigravity,
        _ => false,
    }
}

/// How long a Codex wake is watched for an early failure (a refused flag, an untrusted folder) before it is left
/// running and counted as started.
const CODEX_EARLY_SECS: u64 = 20;
const TAIL_WAIT: Duration = Duration::from_secs(2);
/// The last few kilobytes of what a child wrote on stderr, kept in memory only: enough to say why it failed.
struct Tail {
    bytes: std::sync::Arc<Mutex<Vec<u8>>>,
    finished: Option<std::sync::mpsc::Receiver<()>>,
    deadline: Option<Instant>,
}
impl Tail {
    fn attach(child: &mut Child, deadline: Option<Instant>) -> Tail {
        let bytes = std::sync::Arc::new(Mutex::new(Vec::new()));
        let finished = child.stderr.take().map(|mut pipe| {
            let (tx, rx) = std::sync::mpsc::channel();
            let bytes = bytes.clone();
            thread::spawn(move || {
                let mut buf = [0u8; 1024];
                while let Ok(n) = pipe.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    let mut b = bytes.lock().unwrap();
                    b.extend_from_slice(&buf[..n]);
                    let over = b.len().saturating_sub(4096);
                    b.drain(..over);
                }
                let _ = tx.send(());
            });
            rx
        });
        Tail { bytes, finished, deadline }
    }
    /// A descendant may still own the pipe. Wait for the final bytes only on the first read.
    fn text(&mut self) -> String {
        if let Some(finished) = self.finished.take() {
            let wait = self.deadline.map_or(TAIL_WAIT, |d| TAIL_WAIT.min(d.saturating_duration_since(Instant::now())));
            let _ = finished.recv_timeout(wait);
        }
        String::from_utf8_lossy(&self.bytes.lock().unwrap()).into_owned()
    }
}
/// 值守: the duty session's settings file (`DUTY_SETTINGS_FILE`), in the client's own folder beside the log.
fn duty_settings_file(log: &Path) -> PathBuf {
    log.with_file_name(DUTY_SETTINGS_FILE)
}
/// 值守: how one run of the gate ended in the self-test (`Worker::gate_selftest`).
#[derive(Debug, Clone, PartialEq, Eq)]
enum GateRun {
    /// It ended with this exit code, after this long.
    Exited(i32, Duration),
    /// It did not end in time, and was stopped, with what it had started.
    TimedOut,
    /// It could not be started at all: no python on this computer, or no such program.
    NotStarted,
}
impl GateRun {
    fn said(&self) -> String {
        match self {
            GateRun::Exited(code, took) => crate::i18n::render("duty.gateExit", &[("code", code), ("secs", &format!("{:.2}", took.as_secs_f64()))]),
            GateRun::TimedOut => crate::i18n::t("duty.gateTimedOut").into(),
            GateRun::NotStarted => crate::i18n::t("duty.gateNotStarted").into(),
        }
    }
}
/// 值守: what the self-test of the gate came to: how each of `duty_gate_probes` went, in turn, as far as they came out
/// right (the first that did not is the last one tried), with what it is called in the log and the exit code it was to
/// come back with.
#[derive(Debug, Clone, PartialEq, Eq)]
struct GateCheck {
    runs: Vec<(&'static str, GateRun, i32)>,
}
impl GateCheck {
    /// No python to run the gate with: nothing was tried.
    fn no_python() -> Self {
        GateCheck { runs: vec![("whoami", GateRun::NotStarted, 2)] }
    }
    /// Every one of `duty_gate_probes` came out right: `whoami` stopped (2), in PowerShell and in Bash, a Skill other
    /// than Potluck's stopped (2), `duty` let through (0).
    fn ok(&self) -> bool {
        self.runs.len() == DUTY_GATE_PROBES && self.runs.iter().all(|(_, run, wanted)| matches!(run, GateRun::Exited(code, _) if code == wanted))
    }
    /// For the log: the exit codes and how long they took, nothing more.
    fn note(&self) -> String {
        let runs: Vec<String> = self.runs.iter().map(|(name, run, _)| format!("{name} {}", run.said())).collect();
        let runs = runs.join(crate::i18n::t("duty.gateSeparator"));
        crate::i18n::render(if self.ok() { "duty.gateNote" } else { "duty.gateNoteFailed" }, &[("runs", &runs)])
    }
}
/// How many things the self-test hands the gate (`duty_gate_probes`).
const DUTY_GATE_PROBES: usize = 4;
#[cfg(test)]
impl GateCheck {
    /// A self-test that came out right, at once (for tests that time the start alone).
    fn all_right() -> Self {
        GateCheck { runs: duty_gate_probes(Path::new("potluck.py")).into_iter().map(|(name, _, wanted)| (name, GateRun::Exited(wanted, Duration::ZERO), wanted)).collect() }
    }
}
/// What is written in the log of a rehearsal instead: the self-test is not run in one.
fn gate_rehearsed() -> &'static str { crate::i18n::t("duty.gateRehearsed") }
/// What `last_line` says of a program that wrote nothing.
fn no_output() -> &'static str { crate::i18n::t("process.noDetails") }
/// 值守: why a start through cmd.exe ended with 255 and said nothing: the command line was too long for it (a `.cmd`
/// that runs its program behind a long path of its own takes cmd past 8191 characters with arguments that fit).
fn duty_line_too_long() -> &'static str { crate::i18n::t("duty.lineTooLong") }
/// What a start of duty that failed in a folder is said as: for the page (`detail`), the client's own reason where it
/// is one (`duty_no_settings()`, `duty_gate_off()`; through cmd.exe, 255 and nothing written, `duty_line_too_long()`), else
/// only that Claude ended with that exit code, or did not start: what Claude or the system said (its last line, a folder
/// of this computer) stays in the log and on the floating bar, which are this computer's own (the second).
fn duty_failure(program: &Path, code: Option<i32>, said: &str) -> (String, String) {
    if !takes_program_args(program) && code == Some(255) && said == no_output() {
        return (duty_line_too_long().into(), crate::i18n::render("duty.notStarted", &[("reason", &duty_line_too_long())]));
    }
    let detail = match code {
        _ if [duty_no_settings(), duty_gate_off()].contains(&said) => said.to_owned(),
        Some(code) => crate::i18n::render("duty.claudeExit", &[("code", &code)]),
        None => crate::i18n::t("duty.claudeNotStarted").to_owned(),
    };
    (detail, crate::i18n::render("duty.notStarted", &[("reason", &said)]))
}
fn last_line(text: &str) -> String {
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .last()
        .map(|l| l.chars().take(200).collect())
        .unwrap_or_else(|| crate::i18n::t("process.noDetails").into())
}
/// A codex too old for the flag: its argument parser (clap) exits 2 with exactly
/// `error: unexpected argument '--skip-git-repo-check' found`. Any other failure is not taken for an old codex.
fn flag_refused(code: Option<i32>, text: &str) -> bool {
    let line = format!("error: unexpected argument '{SKIP_GIT}' found");
    code == Some(2) && text.lines().any(|l| l.trim_start().starts_with(&line))
}
/// How a hand-over's process ended, in the words shown on the floating bar.
fn handoff_end_text(code: Option<i32>) -> String {
    match code {
        Some(0) => crate::i18n::t("codex.finished").into(),
        Some(code) => crate::i18n::render("codex.exitCode", &[("code", &code)]),
        None => crate::i18n::t("codex.timeout").into(),
    }
}
fn child_limit_secs(key: &str) -> u64 {
    if key.starts_with("handoff:") { TURN_MAX_SECS as u64 } else { 600 }
}
impl WakeStatus {
    /// The last wake or hand-over result, as shown on the floating bar.
    pub fn island_text(&self) -> String {
        if self.island_text.is_empty() && self.enabled && !self.paused && !self.last_check_utc.is_empty() && self.seats.is_empty() {
            return crate::i18n::t("wake.noSeats").into()
        }
        self.island_text.clone()
    }
    /// How many agent seats are in order, for the floating bar's greeting; None when wakes are off or there is no
    /// seat to look at.
    pub fn assistants_online(&self) -> Option<u32> {
        (self.enabled && !self.seats.is_empty()).then(|| self.seats.iter().filter(|s| s.ok).count() as u32)
    }
}
/// What Claude's command line says when it is asked to start in a folder the person has not trusted there.
const NOT_TRUSTED: &str = "Workspace not trusted";
/// How a start that goes from folder to folder ended (see `Worker::start_in_trusted_dir`).
#[derive(Debug, PartialEq, Eq)]
enum TrustedStart {
    /// Started (the program ended with 0), in this folder.
    Started(PathBuf),
    /// Claude refused every folder as not trusted; or there was no folder to try.
    Untrusted,
    /// It failed another way, and no other folder was tried after that: the exit code where there was one, and
    /// the last line it wrote (or why it could not be run at all).
    Failed { code: Option<i32>, said: String },
    /// Out of time, or given up by whoever asked. Whatever was running has been stopped.
    TimedOut,
    /// The program is a `.cmd` and the arguments for a folder cannot be handed to it whole (`UnsafeForCmd`): nothing
    /// was run, and no other folder is tried (the arguments are the same there).
    UnsafeForCmd,
}
struct HandoffMeans {
    temp: PathBuf,
    probe: Duration,
    each: Duration,
    total: Duration,
}
impl HandoffMeans {
    fn here() -> Self {
        Self { temp: env::temp_dir(), probe: Duration::from_secs(10), each: Duration::from_secs(20), total: Duration::from_secs(60) }
    }
}
const CLAUDE_LINK_SHOWN: &str = "claude://code/new?q=<prompt>";
/// 值守: what the floating bar says of a seat on duty that was continued, and of one that could not be woken.
fn duty_resumed() -> &'static str { crate::i18n::t("duty.resumed") }
fn duty_gave_up() -> &'static str { crate::i18n::t("duty.gaveUp") }
/// 值守: the reason a start of duty is logged with. The panel's 最近唤起 shows it as it is, in words like the others'.
fn duty_reason() -> &'static str { crate::i18n::t("duty.reason") }
/// The same, where the person's own Claude settings let any command through and they said to go ahead all the same.
fn duty_wide_accepted() -> &'static str { crate::i18n::t("duty.reasonWide") }
/// What the floating bar (and the log) says when duty is not started for such settings.
fn duty_wide_refused() -> &'static str { crate::i18n::t("duty.wideRefused") }
/// And when it is not started because the command line would be too long (`duty_fit`).
fn duty_too_long_shown() -> &'static str { crate::i18n::t("duty.tooLongShown") }
/// What is said of a seat on duty on the floating bar, whole: it names the agent itself.
fn is_duty_sentence(result: &str) -> bool {
    result == duty_resumed() || result == duty_gave_up()
}
/// A seat on duty continued in the background is said in duty's own words; everything else as it was.
fn duty_resumed_text(on_duty: bool, done: String) -> String {
    if on_duty && done == crate::i18n::t("claude.resumed") { duty_resumed().into() } else { done }
}
/// What one start of duty works with on this computer, and the time it is given. (A test puts stand-ins here.)
struct DutyMeans {
    /// The claude program, where a wake finds it (`claude_bin`: npm's `claude.cmd` as its `claude.exe`).
    claude: Option<PathBuf>,
    /// Claude's Potluck command line, the one the session is allowed to run (`duty_cli`).
    cli: Option<PathBuf>,
    /// The rule (or mode) of the person's own Claude settings that lets any command through, if any (`wide_allow`).
    wide: Option<String>,
    /// The system's folder for temporary files: no duty session is started under it.
    temp: PathBuf,
    /// `claude agents` gets this long to list its sessions; without an answer the folders come from files alone.
    probe: Duration,
    /// How the sessions are listed (`list_sessions`), given the program and how long it may take. The time it takes
    /// counts against `total` like everything else. (A test answers in no time, so as to time the start alone.)
    list: fn(&Path, Duration) -> Option<String>,
    /// One folder gets this long. (`claude --bg` says within seconds whether it has started or refuses.)
    each: Duration,
    /// All of it, counted from when it was asked for. Under `DUTY_ANSWER_WAIT`, so the page gets the real result.
    total: Duration,
    /// The python the gate is run with (`DUTY_GATE_PROGRAM`, found on PATH like any program here).
    python: Option<PathBuf>,
    /// How long each run of the gate's self-test gets (`DUTY_GATE_SECS`).
    gate: Duration,
    /// How the gate is tried (`Worker::gate_selftest`). Its time counts against `total` like everything else. (A test
    /// of the time answers at once, so as to time the start alone.)
    try_gate: fn(&Worker, Option<&Path>, &Path, &Path, Duration) -> GateCheck,
}
impl DutyMeans {
    /// For the person whose folder is `user`.
    fn here(user: &Path) -> Self {
        DutyMeans { claude: claude_bin(), cli: duty_cli(user), wide: wide_allow(user), temp: env::temp_dir(), probe: Duration::from_secs(10), list: list_sessions, each: Duration::from_secs(20), total: Duration::from_secs(80), python: duty_python(bin(DUTY_GATE_PROGRAM)), gate: Duration::from_secs(DUTY_GATE_SECS), try_gate: Worker::gate_selftest }
    }
}
/// What `claude agents --json --all` prints, if it ends well within that time.
fn list_sessions(claude: &Path, limit: Duration) -> Option<String> {
    probe_output_within(claude, &["agents", "--json", "--all"], limit)
}
#[derive(Default)]
struct Worker {
    instance_origin: Option<String>,
    // Shared with the stderr reader only while starting a Claude hand-over.
    handoff_deadline: Option<Instant>,
    #[cfg(test)]
    opened: Vec<String>,
    #[cfg(test)]
    open_fails: bool,
    limiter: Limiter,
    children: HashMap<String, (Child, Instant)>,
    cwds: HashMap<String, PathBuf>,
    /// The folders for which Claude's app was brought up because a wake could not start: once each while the client runs.
    trust_asked: std::collections::HashSet<PathBuf>,
    /// Per session: why the last wake did not start, in words for the person (said again when the client gives up).
    fails: HashMap<String, String>,
    logs: VecDeque<Log>,
    /// Per codex program: whether its exec resume takes --skip-git-repo-check.
    skip_git: HashMap<PathBuf, bool>,
}
impl Worker {
    /// Starts a new background session in the first of these folders that Claude's command line trusts: `plan`
    /// says how it is started in a folder, and the folders are tried in order (see `duty_candidates` for where
    /// they come from).
    ///
    /// A folder answered with "Workspace not trusted" is passed over for the next one. Any other failure ends it
    /// there: the fault is not the folder's, and trying on would only start the same thing again. One folder is
    /// given `each`, all of them until `deadline`; nothing more is started once `given_up` is set. Every process
    /// started here has ended, or been stopped, when this returns: none is kept.
    ///
    /// The client does not accept the trust question for the person, and brings up no application for it; what to
    /// tell the person is left to the caller.
    fn start_in_trusted_dir(&self, dirs: &[PathBuf], home: &Path, deadline: Instant, each: Duration, given_up: &AtomicBool, plan: impl Fn(&Path) -> WakePlan) -> TrustedStart {
        for dir in dirs {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() || given_up.load(Ordering::SeqCst) {
                return TrustedStart::TimedOut;
            }
            let p = plan(dir);
            let Some(program) = p.program.as_deref() else { return TrustedStart::Failed { code: None, said: crate::i18n::t("process.noProgram").into() } };
            let (mut child, mut tail) = match self.spawn(program, &p, &p.args, home) {
                Ok(started) => started,
                Err(e) if is_unsafe_for_cmd(&e) => return TrustedStart::UnsafeForCmd,
                Err(e) => return TrustedStart::Failed { code: None, said: e.to_string() },
            };
            match wait_for(&mut child, each.min(left)) {
                Ok(exit) if exit.success() => return TrustedStart::Started(dir.clone()),
                Ok(exit) => {
                    let said = tail.text();
                    if said.contains(NOT_TRUSTED) {
                        continue;
                    }
                    return TrustedStart::Failed { code: exit.code(), said: last_line(&said) };
                }
                Err(e) if e.kind() == io::ErrorKind::TimedOut => return TrustedStart::TimedOut,
                Err(e) => {
                    stop(&mut child);
                    return TrustedStart::Failed { code: None, said: e.to_string() };
                }
            }
        }
        TrustedStart::Untrusted
    }
    /// 值守: tries the gate before a duty session is started or continued. Claude takes only exit code 2 from a hook as a
    /// stop; a gate that cannot run (no python, the store's stand-in for one, a Skill without `hook duty-gate`, a
    /// crash, out of time) lets every command through, the ones that only read included. So the gate is run here the
    /// way the hook runs it, the same program and arguments (`DUTY_GATE_PROGRAM`, `duty_gate_args`), and handed on
    /// standard input each of `duty_gate_probes` in turn, `limit` each: `whoami` is to be stopped (2), a plain `duty` of
    /// this potluck.py let through (0). The second is tried only where the first came out right. Started the way any
    /// program is here (`spawn`: arguments by `pass_args`, the environment as for Claude; one out of time is stopped
    /// with what it started).
    fn gate_selftest(&self, python: Option<&Path>, cli: &Path, home: &Path, limit: Duration) -> GateCheck {
        let Some(python) = python else { return GateCheck::no_python() };
        let args = duty_gate_args(cli);
        let mut runs = Vec::new();
        for (name, input, wanted) in duty_gate_probes(cli) {
            // Started the way a duty session is (`duty`: without the Potluck login or duty the client has itself), as the
            // hook runs in the duty session's environment.
            let p = WakePlan { agent: "claude".into(), program: Some(python.to_path_buf()), stdin: Some(input + "\n"), duty: true, ..Default::default() };
            let began = Instant::now();
            let run = match self.spawn(python, &p, &args, home) {
                Err(_) => GateRun::NotStarted,
                Ok((mut child, _tail)) => match wait_for(&mut child, limit) {
                    Ok(exit) => GateRun::Exited(exit.code().unwrap_or(-1), began.elapsed()),
                    Err(e) if e.kind() == io::ErrorKind::TimedOut => GateRun::TimedOut,
                    Err(_) => {
                        stop(&mut child);
                        GateRun::NotStarted
                    }
                },
            };
            let right = matches!(run, GateRun::Exited(code, _) if code == wanted);
            runs.push((name, run, wanted));
            if !right {
                break;
            }
        }
        GateCheck { runs }
    }
    /// 值守: a seat about to be continued by `p`. For a seat on duty, the settings file the plan names is written first,
    /// for the potluck.py the plan was made with and the python found (the hook runs that one), and the gate is tried
    /// (`gate_selftest`); where there is no python, or either does not come out right, the plan is turned into telling
    /// the person, and nothing more is run. Any other seat's plan is as it was. What the self-test came to is in the
    /// plan's `display`, for the log.
    fn duty_continuation(&self, p: WakePlan, ctx: &PlanCtx, on_duty: bool, python: Option<&Path>, home: &Path, limit: Duration) -> WakePlan {
        let (true, Some(_), Some(cli), Some(settings)) = (on_duty, &p.program, &ctx.duty_cli, &ctx.duty_settings) else { return p };
        let told = |p: &WakePlan, notify: &str, display: String| WakePlan { agent: p.agent.clone(), method: crate::i18n::t("wake.notifyUser"), notify: Some(notify.into()), display, ..Default::default() };
        let Some(python) = python else {
            // No python: no gate to put in the hook, nor to try.
            let check = GateCheck::no_python();
            return told(&p, duty_gate_off_resume(), crate::i18n::render("duty.resumeShown", &[("note", &check.note())]));
        };
        if let Err(e) = write_duty_settings(settings, cli, python) {
            eprintln!("[potluck-desktop] 值守：写不了值守的设置文件：{e}");
            return told(&p, duty_no_settings_resume(), String::new());
        }
        let check = self.gate_selftest(Some(python), cli, home, limit);
        if !check.ok() {
            return told(&p, duty_gate_off_resume(), crate::i18n::render("duty.resumeShown", &[("note", &check.note())]));
        }
        WakePlan { display: format!("{}{}", p.display, check.note()), ..p }
    }
    /// 值守: starts the duty session (or, in a rehearsal, only writes down what it would have run and where), puts
    /// what really happened on the floating bar and in the log, and gives the answer for the page. Nobody is
    /// notified and no application is opened when it fails: the panel says so itself.
    fn duty(&mut self, request: &DutyRequest, means: &DutyMeans, dry: bool, log: &Path, status: &mut WakeStatus) -> DutyResult {
        if request.agent != "claude" {
            return DutyResult::refused("unsupported", None);
        }
        let deadline = request.at + means.total;
        let seats: Vec<SeatFile> = read_seats(&request.home).into_iter().map(|(_, seat)| seat).collect();
        let projects = request.user.join(".claude").join("projects");
        let candidates = |live: &[PathBuf]| duty_candidates(&seats, live, &projects, &request.user, &means.temp);
        // The duty session's settings file: the client's own, beside the log (`duty_settings_file`).
        let settings = duty_settings_file(log);
        // How many of the rules the command line takes, counted before anything is run (a rehearsal counts too).
        let fit = match (&means.claude, &means.cli) {
            (Some(claude), Some(cli)) => Some(duty_start_fit(claude, cli, &settings)),
            _ => None,
        };
        // Arguments a `.cmd` cannot be handed whole (the duty arguments are fixed words, and the settings file's path
        // is the client's own: this is not expected).
        let unsafe_for_cmd = match (&means.claude, &means.cli, fit.and_then(|fit| fit.rules)) {
            (Some(claude), Some(cli), Some(which)) => cmd_unsafe(claude, &build_duty_plan(claude.clone(), PathBuf::new(), cli, &settings, which).args),
            _ => false,
        };
        // How the gate's self-test went, for the log (or that a rehearsal would have tried it).
        let mut gate_note = String::new();
        let (result, text, dir) = if dry {
            // A rehearsal runs nothing, `claude agents` and the gate's self-test included: the folder is the first of
            // those known from files.
            if means.claude.is_some() && means.cli.is_some() {
                gate_note = gate_rehearsed().into();
            }
            (DutyResult::refused("dry_run", None), crate::i18n::t("duty.dryRun").to_owned(), candidates(&[]).into_iter().next())
        } else if fit.is_some_and(|fit| fit.rules.is_none()) {
            // Too long even with PowerShell's rules alone: nothing is started (the page falls back to copying).
            (DutyResult::refused("too_long", Some(duty_too_long())), duty_too_long_shown().to_owned(), None)
        } else if unsafe_for_cmd {
            // Not started, not even `claude agents`, rather than started with what the program would read otherwise.
            (DutyResult::refused("failed", Some(unsafe_for_cmd_text())), crate::i18n::render("duty.notStarted", &[("reason", &unsafe_for_cmd_text())]), None)
        } else if let (Some(rule), Some(_), Some(_)) = (means.wide.as_ref().filter(|rule| request.accepted_wide.as_deref() != Some(rule.as_str())), &means.claude, &means.cli) {
            // The person's own settings let any command through, and they have not said to go ahead under that very
            // rule (the one the page was told last, answered in time: `Runtime::start_duty`): nothing is started, and
            // the page is told which rule it is, to ask them.
            (DutyResult::refused("wide_allow", Some(&rule.chars().take(WIDE_DETAIL_CHARS).collect::<String>())), duty_wide_refused().to_owned(), None)
        } else if let (Some(claude), Some(cli), Some(which)) = (&means.claude, &means.cli, fit.and_then(|fit| fit.rules)) {
            // The settings file, with the gate on every tool, is written first, for the python found (the hook runs
            // that very program); without it nothing is started, not even `claude agents`. No python: no gate to
            // write, nor to try.
            let written = means.python.as_deref().map(|python| write_duty_settings(&settings, cli, python));
            if let Some(Err(e)) = &written {
                eprintln!("[potluck-desktop] 值守：写不了值守的设置文件：{e}");
            }
            // Then the gate is tried, the way the hook runs it: a gate that cannot stop a command is no gate, and
            // nothing is started without one, not even `claude agents`.
            let gate = match &written {
                Some(Ok(_)) => Some((means.try_gate)(self, means.python.as_deref(), cli, &request.home, means.gate)),
                Some(Err(_)) => None,
                None => Some(GateCheck::no_python()),
            };
            if let Some(check) = &gate {
                gate_note = check.note();
            }
            let started = if matches!(written, Some(Err(_))) {
                TrustedStart::Failed { code: None, said: duty_no_settings().into() }
            } else if gate.as_ref().is_some_and(|check| !check.ok()) {
                TrustedStart::Failed { code: None, said: duty_gate_off().into() }
            } else if request.given_up.load(Ordering::SeqCst) || Instant::now() >= deadline {
                TrustedStart::TimedOut
            } else {
                let probe = means.probe.min(deadline.saturating_duration_since(Instant::now()));
                let live = (means.list)(claude, probe).map(|json| claude_agent_cwds(&json)).unwrap_or_default();
                self.start_in_trusted_dir(&candidates(&live), &request.home, deadline, means.each, &request.given_up, |cwd| crate::wake::with_duty_id(build_duty_plan(claude.clone(), cwd.to_path_buf(), cli, &settings, which), &request.duty_id))
            };
            match started {
                TrustedStart::Started(dir) => (DutyResult::started(), crate::i18n::t("duty.started").to_owned(), Some(dir)),
                TrustedStart::Untrusted => (DutyResult::refused("untrusted", None), crate::i18n::t("duty.untrusted").to_owned(), None),
                TrustedStart::Failed { code, said } => {
                    let (detail, text) = duty_failure(claude, code, &said);
                    (DutyResult::refused("failed", Some(&detail)), text, None)
                }
                TrustedStart::TimedOut => (DutyResult::refused("failed", Some(crate::i18n::t("system.timeout"))), crate::i18n::t("duty.timedOut").to_owned(), None),
                TrustedStart::UnsafeForCmd => (DutyResult::refused("failed", Some(unsafe_for_cmd_text())), crate::i18n::render("duty.notStarted", &[("reason", &unsafe_for_cmd_text())]), None),
            }
        } else if means.claude.is_none() {
            (DutyResult::refused("not_found", None), crate::i18n::t("duty.claudeMissing").to_owned(), None)
        } else {
            // Without Potluck's command line there is nothing the session could be allowed to run: nothing is started.
            (DutyResult::refused("not_found", None), crate::i18n::t("duty.cliMissing").to_owned(), None)
        };
        // The command as it is written everywhere (the sentence and the rules placeholders), with how long it came out
        // where all the rules did not fit, and where: the log is this computer's own. The page is not given either
        // (see `PageLog`).
        let shown = match fit {
            Some(fit) => format!("{}{}{gate_note}", duty_start_shown(fit.rules.unwrap_or(DutyRules::Both)), fit.note()),
            None => duty_start_shown(DutyRules::Both),
        };
        let command = match (&dir, dry) {
            (Some(dir), _) => format!("{shown}{}", crate::i18n::render("handoff.directorySuffix", &[("dir", &dir.display())])),
            (None, true) => format!("{shown}{}", crate::i18n::t("duty.noDirectorySuffix")),
            (None, false) => shown,
        };
        // Started under settings that let any command through, the person having said so: written down as such.
        let reason = if means.wide.is_some() && request.accepted_wide == means.wide { duty_wide_accepted() } else { duty_reason() };
        // What the panel's page is given of it: the same words, but for a failure only what the page itself is told
        // (`duty_failure`), never what Claude or the system said.
        let page = if dry {
            crate::i18n::t("wake.dryRun").to_owned()
        } else if !result.ok && result.reason == "failed" {
            crate::i18n::render("duty.notStarted", &[("reason", &result.detail.as_deref().unwrap_or(crate::i18n::t("duty.noReason")))])
        } else {
            text.clone()
        };
        self.record(
            log,
            Log { at_utc: utc(ts()), agent: "claude".into(), session: String::new(), reason: reason.into(), method: DUTY_METHOD.into(), command, result: if dry { crate::i18n::t("wake.dryRun").into() } else { text.clone() }, dry_run: dry, page },
            status,
        );
        status.island_text = text;
        result
    }
    /// Lets go of the processes that have ended (and stops those that ran too long). Returns the hand-overs among
    /// them, with how each ended (None: stopped for running too long): their result is still to be told.
    fn reap(&mut self) -> Vec<(String, Option<i32>)> {
        let mut ended = Vec::new();
        self.children
            .retain(|key, (child, start)| match child.try_wait() {
                Ok(Some(exit)) => {
                    if let Some(id) = key.strip_prefix("handoff:") { ended.push((id.to_owned(), Some(exit.code().unwrap_or(-1)))); }
                    false
                }
                // A wake is one short turn; a message handed over is real work and gets as long as a turn may take.
                Ok(None) if start.elapsed() < Duration::from_secs(child_limit_secs(key)) => true,
                _ => {
                    stop(child);
                    if let Some(id) = key.strip_prefix("handoff:") { ended.push((id.to_owned(), None)); }
                    false
                }
            });
        ended
    }
    /// A hand-over whose process the client kept (Codex still at work after the first seconds) has ended: said
    /// on the floating bar and written to the log, like its start.
    fn handoff_ended(&mut self, id: &str, code: Option<i32>, log: &Path, status: &mut WakeStatus) {
        let result = handoff_end_text(code);
        self.record(
            log,
            Log { at_utc: utc(ts()), agent: "codex".into(), session: id.chars().take(8).collect(), reason: crate::i18n::t("handoff.manual").into(), method: "codex exec".into(), command: String::new(), page: page_result(&result), result: result.clone(), dry_run: false },
            status,
        );
        status.island_text = result;
    }
    fn record(&mut self, path: &Path, entry: Log, status: &mut WakeStatus) {
        if let Err(e) = append_log(path, &entry) {
            eprintln!("写入主动唤起日志失败：{e}")
        }
        status.island_text = if entry.agent.is_empty() {
            entry.result.clone()
        } else if entry.dry_run {
            crate::i18n::render("wake.dryMethod", &[("agent", &entry.agent), ("method", &entry.method)])
        } else {
            // The result names the assistant itself where it matters: no bare "claude · " in front of it. What is
            // said of a seat on duty (`duty_resumed`, `duty_gave_up`) is a sentence of its own, too.
            if entry.result.starts_with(agent_title(&entry.agent)) || is_duty_sentence(&entry.result) { entry.result.clone() } else { format!("{} · {}", agent_title(&entry.agent), entry.result) }
        };
        self.logs.push_front(entry);
        self.logs.truncate(20);
        status.recent = self.logs.iter().take(10).cloned().collect();
    }
    /// Whether to pass --skip-git-repo-check: yes until this program has refused it once (then `run_plan` called it
    /// again without). Nothing is run to find out: a probe would run whatever the seat names one more time.
    fn codex_skips_git(&self, program: &Path) -> bool {
        self.skip_git.get(program).copied().unwrap_or(true)
    }
    fn spawn(&self, program: &Path, p: &WakePlan, args: &[String], home: &Path) -> io::Result<(Child, Tail)> {
        let mut cmd = command(program);
        pass_args(&mut cmd, program, args)?;
        if let Some(origin) = &self.instance_origin { cmd.env("POTLUCK_SERVER_ORIGIN", origin); }
        cmd.env("POTLUCK_HOME", home).stderr(Stdio::piped());
        for (k, _) in env::vars_os() {
            let key = k.to_string_lossy();
            // 值守: nothing of a Potluck login, a project or a duty the client itself was started with reaches a duty session
            // (or the gate's self-test): it goes by the folder given in POTLUCK_HOME and the duty the plan names.
            if not_passed_on(&p.agent, p.duty, &key) {
                cmd.env_remove(k);
            }
        }
        // What the plan sets on top (a duty session's DUTY_ENV and its duty), after what is taken away.
        for (k, v) in &p.env {
            cmd.env(k, v);
        }
        if let Some(cwd) = &p.cwd {
            cmd.current_dir(cwd);
        }
        if p.stdin.is_some() {
            cmd.stdin(Stdio::piped());
        }
        let mut child = cmd.spawn()?;
        let tail = Tail::attach(&mut child, self.handoff_deadline);
        if let Some(input) = &p.stdin {
            // A codex that refuses its arguments may be gone before reading; its exit code says why, not the pipe.
            let _ = child.stdin.take().unwrap().write_all(input.as_bytes());
        }
        Ok((child, tail))
    }
    fn open_link(&mut self, url: &str) -> Result<(), String> {
        #[cfg(test)]
        {
            self.opened.push(url.into());
            if self.open_fails {
                let scheme = url.split(':').next().unwrap();
                return Err(crate::i18n::render("link.noHandler", &[("scheme", &scheme)]));
            }
            Ok(())
        }
        #[cfg(not(test))]
        {
            if url.starts_with("claude:") && (env::var("POTLUCK_SELFTEST").as_deref() == Ok("1")
                || env::var("POTLUCK_NO_EXTERNAL_OPEN").as_deref() == Ok("1")) {
                return Err(crate::i18n::t("process.externalDisabled").into());
            }
            super::open_agent_link(url)
        }
    }
    /// Runs the plan and says what really happened: a wake that exits with an error is a failure with its reason,
    /// never "started".
    fn run_plan(&mut self, p: &WakePlan, session: &str, home: &Path) -> io::Result<String> {
        let mut result = crate::i18n::t("wake.notified").to_owned();
        if let Some(program) = &p.program {
            // Command::new does not use PATHEXT to resolve a bare npm .cmd shim.
            let resolved = if program == Path::new("codex") { bin("codex") } else { None };
            let program = resolved.as_deref().unwrap_or(program).to_path_buf();
            let mut args = p.args.clone();
            let (mut child, mut tail) = self.spawn(&program, p, &args, home)?;
            if p.agent == "codex" {
                let start = Instant::now();
                loop {
                    if let Some(exit) = child.try_wait()? {
                        let said = tail.text();
                        if exit.success() {
                            result = crate::i18n::t("codex.completed").into();
                            break;
                        }
                        if args.iter().any(|a| a == SKIP_GIT) && flag_refused(exit.code(), &said) {
                            // Too old for the flag: call it the old way at once, and remember.
                            self.skip_git.insert(program.clone(), false);
                            args.retain(|a| a != SKIP_GIT);
                            (child, tail) = self.spawn(&program, p, &args, home)?;
                            continue;
                        }
                        return Err(io::Error::other(crate::i18n::render("codex.exitDetails", &[("code", &exit.code().unwrap_or(-1)), ("details", &last_line(&said))])));
                    }
                    if start.elapsed() >= Duration::from_secs(CODEX_EARLY_SECS) {
                        self.children.insert(session.into(), (child, Instant::now()));
                        result = crate::i18n::render("codex.started", &[("CODEX_EARLY_SECS", &CODEX_EARLY_SECS)]);
                        break;
                    }
                    thread::sleep(Duration::from_millis(100))
                }
            } else {
                let exit = wait(&mut child, 60)?;
                let said = tail.text();
                if !exit.success() {
                    // Claude's command line keeps its own list of trusted folders (the desktop app's does not count).
                    if said.contains("Workspace not trusted") {
                        // People use Claude's desktop app, not a terminal: the client does not send them to one. The
                        // session cannot be continued in the background from here (Claude's command line keeps a list
                        // of trusted folders of its own, and this folder is not on it), so Claude's app is brought up,
                        // once for each folder, and the person goes back to the conversation there.
                        let dir = p.cwd.as_ref().map(|d| d.display().to_string()).unwrap_or_default();
                        let opened = p.cwd.as_ref().is_some_and(|cwd| self.trust_asked.insert(cwd.clone())) && open_claude_app();
                        return Err(io::Error::other(if opened {
                            crate::i18n::render("claude.resumeOpened", &[("dir", &dir)])
                        } else {
                            crate::i18n::render("claude.resumeManual", &[("dir", &dir)])
                        }));
                    }
                    return Err(io::Error::other(crate::i18n::render("claude.exitDetails", &[("code", &exit.code().unwrap_or(-1)), ("details", &last_line(&said))])));
                }
                result = crate::i18n::t("claude.resumed").into();
            }
        }
        if let Some(url) = &p.open_url {
            self.open_link(url).map_err(io::Error::other)?;
            result = crate::i18n::t("wake.appOpened").into();
        }
        Ok(result)
    }
    fn handoff_claude(&mut self, tell: &impl Fn(&str), h: &Handoff, p: &mut WakePlan, ctx: &PlanCtx,
        dry: bool, user: &Path, means: &HandoffMeans) -> (String, String) {
        let deadline = Instant::now() + means.total;
        let mut timed_out = false;
        // A `.cmd` these words cannot be handed to whole (`cmd_unsafe`) is not started at all, and that is known
        // before anything is run: no session is asked for and no folder looked up, the prefilled conversation takes it.
        let reason = if p.program.as_deref().is_some_and(|program| cmd_unsafe(program, &p.args)) {
            unsafe_for_cmd_text().to_owned()
        } else if let Some(claude) = ctx.claude_bin.as_deref() {
            let probe = means.probe.min(deadline.saturating_duration_since(Instant::now()));
            let live = if dry || probe.is_zero() { Vec::new() } else {
                probe_output_within(claude, &["agents", "--json", "--all"], probe)
                    .map(|json| claude_agent_cwds(&json)).unwrap_or_default()
            };
            let dirs = if Instant::now() >= deadline { Vec::new() } else {
                // A project directory may be on a slow drive. This reader never starts a process.
                let (home, user, temp) = (h.home.clone(), user.to_owned(), means.temp.clone());
                let (tx, rx) = std::sync::mpsc::channel();
                thread::spawn(move || {
                    let seats: Vec<_> = read_seats(&home).into_iter().map(|(_, s)| s).collect();
                    let _ = tx.send(duty_candidates(&seats, &live, &user.join(".claude").join("projects"), &user, &temp));
                });
                rx.recv_timeout(deadline.saturating_duration_since(Instant::now())).unwrap_or_default()
            };
            if dry {
                let folder = dirs.first().map(|d| crate::i18n::render("handoff.directory", &[("dir", &d.display())])).unwrap_or_else(|| crate::i18n::t("directory.none").into());
                p.display.push_str(&format!("（{folder}）"));
                return (crate::i18n::t("wake.dryRun").into(), crate::i18n::t("handoff.claudeDryRun").into());
            }
            let start = if Instant::now() >= deadline {
                TrustedStart::TimedOut
            } else {
                self.handoff_deadline = Some(deadline);
                let start = self.start_in_trusted_dir(&dirs, &h.home, deadline, means.each, &AtomicBool::new(false),
                    |cwd| build_handoff_plan("claude", &h.id, h.note.as_deref(), ctx, cwd).unwrap());
                self.handoff_deadline = None;
                start
            };
            match start {
                TrustedStart::Started(dir) => {
                    p.display.push_str(&crate::i18n::render("handoff.directorySuffix", &[("dir", &dir.display())]));
                    return (crate::i18n::t("claude.started").into(), crate::i18n::t("handoff.claudeStarted").into());
                }
                TrustedStart::Untrusted => crate::i18n::t("claude.noTrustedDirectory").into(),
                TrustedStart::Failed { code: Some(code), said } => crate::i18n::render("claude.exitReason", &[("code", &code), ("said", &said)]),
                TrustedStart::Failed { code: None, said } => said,
                TrustedStart::TimedOut => { timed_out = true; crate::i18n::t("system.timeout").into() }
                // The same words as when it came as `Failed`; what the hand-over does then is its own to decide.
                TrustedStart::UnsafeForCmd => unsafe_for_cmd_text().into(),
            }
        } else { crate::i18n::t("claude.cliMissing").into() };
        p.method = crate::i18n::t("handoff.openClaude");
        p.display = CLAUDE_LINK_SHOWN.into();
        if dry {
            // Without the command line, or with words a `.cmd` cannot be handed: the rehearsal says the way it would
            // really have gone.
            return (crate::i18n::t("wake.dryRun").into(), crate::i18n::render("handoff.claudeDryMethod", &[("method", &p.method)]));
        }
        let note = h.note.as_deref().and_then(clean_note);
        let said = handoff_message(&h.id, note.as_deref(), true);
        if self.open_link(&claude_prompt_link(&said)).is_ok() {
            let check = if timed_out { crate::i18n::t("handoff.checkSession") } else { "" };
            tell(&crate::i18n::render("handoff.claudeFallbackInstructions", &[("reason", &reason), ("check", &check), ("said", &said)]));
            (crate::i18n::render("handoff.claudeFallback", &[("reason", &reason)]), crate::i18n::t("handoff.draft").into())
        } else {
            tell(&crate::i18n::render("handoff.claudeManual", &[("reason", &reason), ("said", &said)]));
            (crate::i18n::render("handoff.claudeLaunchFailed", &[("reason", &reason)]), crate::i18n::render("handoff.failed", &[("reason", &reason)]))
        }
    }
    /// 一键交给 Agent: starts the new conversation (or, in a rehearsal, only says what it would have run) and puts
    /// what really happened on the floating bar and in the log, the same way a wake is recorded.
    /// Returns whether the agent's process is still running and kept by the client (so its end is yet to come).
    fn handoff(&mut self, tell: &impl Fn(&str), h: &Handoff, ctx: &PlanCtx, dry: bool, user: &Path, means: &HandoffMeans, log: &Path, status: &mut WakeStatus) -> bool {
        let Some(mut p) = build_handoff_plan(&h.agent, &h.id, h.note.as_deref(), ctx, user) else { return false };
        let name = agent_title(&p.agent);
        let (result, island) = if p.agent == "claude" {
            self.handoff_claude(tell, h, &mut p, ctx, dry, user, means)
        } else if dry {
            (crate::i18n::t("wake.dryRun").to_owned(), crate::i18n::render("handoff.dryRun", &[("name", &name), ("method", &p.method)]))
        } else {
            match self.run_plan(&p, &format!("handoff:{}", h.id), &h.home) {
                Ok(done) => {
                    if let Some(hint) = &p.notify {
                        tell(hint)
                    }
                    if p.program.is_some() {
                        (done.clone(), crate::i18n::render("handoff.sent", &[("name", &name), ("done", &done)]))
                    } else if p.open_url.is_some() {
                        (done, crate::i18n::render("handoff.draftReady", &[("name", &name)]))
                    } else {
                        (done, crate::i18n::render("handoff.missingAgent", &[("name", &name)]))
                    }
                }
                Err(e) => {
                    tell(&crate::i18n::render("handoff.agentError", &[("name", &name), ("e", &e)]));
                    (crate::i18n::render("process.failed", &[("e", &e)]), crate::i18n::render("handoff.agentFailed", &[("name", &name), ("e", &e)]))
                }
            }
        };
        let reason = if h.note.is_some() { crate::i18n::t("handoff.withNote") } else { crate::i18n::t("handoff.manual") }.to_owned();
        self.record(
            log,
            Log {
                at_utc: utc(ts()),
                agent: p.agent.clone(),
                session: h.id.chars().take(8).collect(),
                reason,
                method: p.method.into(),
                command: p.display.clone(),
                page: page_result(&result),
                result,
                dry_run: dry,
            },
            status,
        );
        // Started without the panel having recorded it: said so, not passed off as handed over there.
        status.island_text = if h.unrecorded && !dry { crate::i18n::render("handoff.unrecorded", &[("island", &island)]) } else { island };
        self.children.contains_key(&format!("handoff:{}", h.id))
    }
    fn execute(
        &mut self,
        notify: &impl Fn(&str),
        p: &WakePlan,
        session: &str,
        home: &Path,
    ) -> io::Result<String> {
        match self.run_plan(p, session, home) {
            Ok(result) => {
                notify(p.notify.as_deref().unwrap_or(&result));
                Ok(result)
            }
            Err(e) => {
                notify(&crate::i18n::render("wake.failed", &[("agent", &agent_title(&p.agent)), ("e", &e)]));
                Err(e)
            }
        }
    }
    fn round(
        &mut self,
        notify: &impl Fn(&str),
        r: &Runtime,
        s: &Settings,
        generation: u64,
        status: &mut WakeStatus,
        grace: bool,
        log: &Path,
        user: &Path,
    ) {
        if !status.enabled || status.paused {
            self.limiter.forget_missing(&HashSet::new());
            return;
        }
        let seats: Vec<_> = status
            .homes
            .iter()
            .flat_map(|h| read_seats(h))
            .filter(|(_, s1)| enabled(s, s1.agent.as_deref().unwrap_or("")))
            .collect();
        let mut keys = HashSet::new();
        let images = if seats.is_empty() {
            HashMap::new()
        } else {
            let snapshot = processes().unwrap_or_default();
            if snapshot.is_empty() {
                status.island_text = crate::i18n::t("wake.processUnknown").into();
                self.limiter.forget_missing(&keys);
                return;
            }
            snapshot
        };
        let ag = images.values().any(|s| is_antigravity(s));
        // 值守: the one folder a seat on duty is continued in: the configured server's instance folder, where the command
        // line is signed in to that server (`duty_home`).
        let duty_home_here = match (status.homes.first(), self.instance_origin.as_deref()) {
            (Some(home), Some(origin)) => duty_home(home, origin),
            _ => Err(duty_no_home()),
        };
        let mut ctx = PlanCtx {
            codex_bin: bin("codex"),
            claude_bin: claude_bin(),
            antigravity_running: ag,
            // 值守: the one command line a seat on duty is continued with permission to run, and its settings file.
            duty_cli: duty_cli(user),
            duty_settings: Some(duty_settings_file(log)),
            ..Default::default()
        };
        let mut probe = Probe {
            alive_pids: images.into_keys().collect(),
            antigravity_running: ag,
            claude_live: None,
        };
        if seats.iter().any(|(_, s)| {
            s.agent.as_deref() == Some("claude")
                && !s.wait_pid.is_some_and(|id| probe.alive_pids.contains(&id))
        }) {
            probe.claude_live = ctx
                .claude_bin
                .as_deref()
                .and_then(|p| probe_output(p, &["agents", "--json"]))
                .and_then(|s| parse_claude_agents(&s))
                .map(|v| {
                    v.into_iter()
                        .map(|c| {
                            self.cwds.insert(c.session_id.clone(), c.cwd.clone());
                            (c.session_id.clone(), c)
                        })
                        .collect()
                });
        }
        for (path, seat) in seats {
            let now = ts();
            let mtime = fs::metadata(&path)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|m| m.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs_f64())
                .unwrap_or(now);
            let agent = seat.agent.as_deref().unwrap_or(crate::i18n::t("agent.unknownName"));
            let session = seat.session.as_deref().unwrap_or("");
            let short: String = session.chars().take(8).collect();
            let verdict = judge(&seat, mtime, &probe, now);
            let label = match verdict {
                Verdict::Healthy(t) => t,
                Verdict::Busy => crate::i18n::t("wake.busy"),
                Verdict::NotifyOnly(r) | Verdict::Wake(r) => r.label(),
            };
            status.seats.push(SeatStatus {
                agent: agent.into(),
                session8: short.clone(),
                verdict: label.into(),
                ok: matches!(verdict, Verdict::Healthy(_) | Verdict::Busy),
            });
            let reason = match verdict {
                Verdict::NotifyOnly(r) | Verdict::Wake(r) => r,
                _ => continue,
            };
            if grace || (agent == "codex" && self.children.contains_key(session)) {
                continue;
            }
            let key = incident_key(&path, reason, &seat);
            // Rehearsals keep their own count, so switching to real wakes does not start with an exhausted incident.
            let limit_key = if status.dry_run { format!("dry|{key}") } else { key.clone() };
            if !keys.insert(limit_key.clone()) {
                continue;
            }
            if generation != r.generation.load(Ordering::SeqCst) {
                break;
            }
            let decision = self.limiter.seen_twice(&limit_key, now);
            if matches!(decision, Decision::Wait | Decision::Skip) {
                continue;
            }
            ctx.claude_cwd = if agent == "claude" && reason == Reason::SessionGone {
                self.cwds
                    .get(session)
                    .cloned()
                    .or_else(|| claude_cwd_from_transcript(&user.join(".claude/projects"), session))
            } else {
                None
            };
            // 值守: the person's own Claude settings are looked at when a seat on duty would be continued (and only
            // then): letting any command through, they keep it from being continued.
            ctx.duty_wide = agent == "claude" && reason == Reason::SessionGone && is_duty_seat(&seat) && wide_allow(user).is_some();
            // 值守: a seat on duty outside the configured server's instance folder (or where the command line there is not
            // signed in to that server) is not continued here.
            ctx.duty_elsewhere = is_duty_seat(&seat) && duty_seat_elsewhere(&path, &duty_home_here);
            (ctx.codex_cwd, ctx.codex_skip_git) = (None, false);
            if agent == "codex" && !status.dry_run {
                let codex_home = env::var_os("CODEX_HOME").map(PathBuf::from).unwrap_or_else(|| user.join(".codex"));
                ctx.codex_cwd = codex_cwd(&seat, &codex_home);
                if let Some(program) = codex_program(&seat, &ctx) {
                    let program = if program == Path::new("codex") { bin("codex").unwrap_or(program) } else { program };
                    ctx.codex_skip_git = self.codex_skips_git(&program);
                }
            }
            let mut p = build_plan(&seat, reason, &ctx);
            // 值守: a seat on duty is judged and woken like any other; only the words differ.
            let on_duty = agent == "claude" && is_duty_seat(&seat);
            if on_duty && p.program.is_some() && p.notify.is_none() {
                p.notify = Some(duty_resumed().into());
            }
            if generation != r.generation.load(Ordering::SeqCst) {
                break;
            }
            // 值守: a rehearsal does not try the gate either; it is written down that it would have.
            if status.dry_run && on_duty && p.program.is_some() {
                p.display.push_str(gate_rehearsed());
            }
            let result = if decision == Decision::Exhausted {
                // Said in words a person can act on: which assistant, that the client has stopped trying, and
                // what to do (the reason the last try gave, where there was one).
                let name = agent_title(agent);
                let why = match (self.fails.get(session), reason) {
                    (Some(told), _) => told.clone(),
                    (None, Reason::HookGone) => crate::i18n::render("wake.missingHook", &[("name", &name)]),
                    (None, Reason::AppGone) => crate::i18n::render("wake.openAgent", &[("name", &name)]),
                    (None, Reason::SessionGone) => crate::i18n::t("wake.reopenSession").to_owned(),
                    _ => crate::i18n::render("wake.returnToSession", &[("reason", &reason.label())]),
                };
                let msg = if on_duty { duty_gave_up().to_owned() } else { crate::i18n::render("wake.pauseAfterFailure", &[("name", &name), ("why", &why)]) };
                if !status.dry_run {
                    notify(&msg)
                }
                p.method = crate::i18n::t("wake.notifyUser");
                p.display.clear();
                if status.dry_run {
                    crate::i18n::t("wake.dryRun").into()
                } else {
                    msg
                }
            } else if status.dry_run {
                crate::i18n::t("wake.dryRun").into()
            } else if !still_needed(&path, &key, reason, &ctx, &probe)
                || r.paused.load(Ordering::SeqCst)
                || generation != r.generation.load(Ordering::SeqCst)
            {
                // The round's snapshot is seconds old by now: the seat may have recovered, ended or been switched off.
                continue;
            } else {
                let home = path
                    .parent()
                    .and_then(Path::parent)
                    .expect("seat inside home/goals");
                // 值守: the settings file the continuation names is written right before it, and the gate tried
                // (`duty_continuation`).
                let python = if on_duty { duty_python(bin(DUTY_GATE_PROGRAM)) } else { None };
                p = self.duty_continuation(p, &ctx, on_duty, python.as_deref(), home, Duration::from_secs(DUTY_GATE_SECS));
                // 值守: the self-test of the gate takes seconds (twenty and more at the most): before the seat is
                // continued it is looked at once more, as above, with the pause and the round. A seat rewritten
                // meanwhile (another duty, or the same duty started over) is another incident (`incident_key`).
                if on_duty && p.program.is_some()
                    && (!still_needed(&path, &key, reason, &ctx, &probe)
                        || r.paused.load(Ordering::SeqCst)
                        || generation != r.generation.load(Ordering::SeqCst))
                {
                    continue;
                }
                match self.execute(notify, &p, session, home) {
                    Ok(done) => { self.fails.remove(session); duty_resumed_text(on_duty, done) }
                    Err(e) => { self.fails.insert(session.to_owned(), e.to_string()); crate::i18n::render("process.failed", &[("e", &e)]) }
                }
            };
            // What the panel's page is given of it: not why the client gave up (`fails`: what a failure said), nor what
            // a failure said (`page_result`).
            let page = if decision == Decision::Exhausted && !status.dry_run && !on_duty {
                crate::i18n::render("wake.pausedPage", &[("name", &agent_title(agent))])
            } else {
                page_result(&result)
            };
            self.record(
                log,
                Log {
                    page,
                    at_utc: utc(now),
                    agent: agent.into(),
                    session: short,
                    reason: label.into(),
                    method: p.method.into(),
                    command: p.display,
                    result,
                    dry_run: status.dry_run,
                },
                status,
            );
        }
        self.limiter.forget_missing(&keys)
    }
}
/// Brings Claude's desktop app to the front (through its own address, the way a hand-over opens it). Says whether
/// that was asked of the system. (Never from a test or a copy under test.)
fn open_claude_app() -> bool {
    if cfg!(test) || env::var("POTLUCK_SELFTEST").as_deref() == Ok("1") || env::var("POTLUCK_NO_EXTERNAL_OPEN").as_deref() == Ok("1") {
        return false;
    }
    open_external("claude://").is_ok()
}
/// Right before a real wake: look at the processes again, then read the seat again. Only if the same incident still
/// stands is anything started. The slow looks (the processes, `claude agents`) come first and the seat after them, so
/// that a seat changed or ended while they took their time is seen (the caller looks at the pause and the round after
/// this, for the same reason).
fn still_needed(path: &Path, key: &str, reason: Reason, ctx: &PlanCtx, old: &Probe) -> bool {
    let read = || fs::read(path).ok().and_then(|b| serde_json::from_slice::<SeatFile>(&b).ok());
    // Read first only to know whose seat it is (which slow look to take), and read again once they are done.
    let Some(first) = read() else { return false };
    if incident_key(path, reason, &first) != key {
        return false;
    }
    let Some(tasks) = processes() else { return false };
    if tasks.is_empty() {
        return false;
    }
    let ag = tasks.values().any(|s| is_antigravity(s));
    let mut probe = Probe { alive_pids: tasks.into_keys().collect(), antigravity_running: ag, claude_live: None };
    if first.agent.as_deref() == Some("claude") {
        probe.claude_live = match ctx.claude_bin.as_deref() {
            Some(bin) => probe_output(bin, &["agents", "--json"])
                .and_then(|s| parse_claude_agents(&s))
                .map(|v| v.into_iter().map(|c| (c.session_id.clone(), c)).collect()),
            None => old.claude_live.clone(),
        };
    }
    let Some(seat) = read() else { return false };
    if incident_key(path, reason, &seat) != key {
        return false;
    }
    let mtime = fs::metadata(path).and_then(|m| m.modified()).ok()
        .and_then(|m| m.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs_f64()).unwrap_or_else(ts);
    matches!(judge(&seat, mtime, &probe, ts()), Verdict::Wake(r) | Verdict::NotifyOnly(r) if r == reason)
}
fn notify(app: &AppHandle, msg: &str) {
    notify_as(app, crate::i18n::t("wake.title"), msg)
}
fn notify_as(app: &AppHandle, title: &str, msg: &str) {
    let _ = app
        .notification()
        .builder()
        .title(title)
        .body(msg)
        .show();
}
fn append_log(path: &Path, l: &Log) -> io::Result<()> {
    if fs::metadata(path).is_ok_and(|m| m.len() > 1024 * 1024) {
        fs::rename(path, path.with_extension("jsonl.1"))?
    }
    fs::create_dir_all(path.parent().unwrap())?;
    let mut f = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?;
    writeln!(f, "{}", serde_json::to_string(l)?)
}
pub fn start(app: AppHandle, home: PathBuf, user: PathBuf) {
    let log = home.join("wake-log.jsonl");
    thread::spawn(move || {
        let r = app.state::<Runtime>();
        let origin = super::panel_url().origin().ascii_serialization();
        let mut w = Worker { instance_origin: Some(origin.clone()), ..Worker::default() };
        let mut last = 0.;
        let mut prev = ts();
        let mut grace_until = 0.;
        let mut handled = None;
        loop {
            let now = ts();
            let generation = r.generation.load(Ordering::SeqCst);
            let s = app.state::<SharedSettings>().lock().unwrap().clone();
            let resumed = slept(prev, now, s.wake_interval_secs);
            prev = now;
            let ended = w.reap();
            if !ended.is_empty() {
                let mut status = r.status();
                for (id, code) in ended {
                    w.handoff_ended(&id, code, &log, &mut status);
                    *r.status.lock().unwrap() = status.clone();
                    r.handoff_done();
                }
            }
            // 值守 switched on in the panel: started whether or not wakes are switched on (it is the person's own
            // click), rehearsed when rehearsal is on. The page is answered last, when the floating bar has the
            // result and the next start can be asked for.
            if let Some(request) = r.take_duty() {
                let dry = s.wake_dry_run || env::var("POTLUCK_WAKE_DRY_RUN").as_deref() == Ok("1");
                let mut status = r.status();
                let means = DutyMeans::here(&request.user);
                let result = w.duty(&request, &means, dry, &log, &mut status);
                *r.status.lock().unwrap() = status;
                // The rule the page is told of now (whole, for this duty): the person's answer to it is what counts
                // (`start_duty`).
                if let (true, Some(rule)) = (result.reason == "wide_allow", &means.wide) {
                    r.told_wide(&request.duty_id, rule);
                }
                r.duty_done(request.token);
                let _ = request.reply.send(result);
            }
            // Pressed on the floating bar and not taken by the panel in time: started by the client itself.
            for late in r.overdue(Instant::now()) {
                r.hand_off(late);
            }
            // What the person handed over in the panel: started whether or not wakes are switched on (it is their
            // own click), rehearsed when rehearsal is on.
            let jobs = r.due_handoffs(Instant::now());
            if !jobs.is_empty() {
                let dry = s.wake_dry_run || env::var("POTLUCK_WAKE_DRY_RUN").as_deref() == Ok("1");
                let mut ctx = PlanCtx { codex_bin: bin("codex"), claude_bin: claude_bin(), ..Default::default() };
                ctx.codex_skip_git = ctx.codex_bin.as_deref().is_some_and(|p| w.codex_skips_git(p));
                let mut status = r.status();
                for mut job in jobs {
                    // GUI deep links cannot inherit the instance environment of a CLI child.
                    let scope = crate::i18n::t("handoff.scope").replace("{origin}", &origin);
                    job.note = Some(match job.note.take() { Some(note) => format!("{scope} {note}"), None => scope });
                    let h = &job;
                    let running = w.handoff(&|msg| notify_as(&app, crate::i18n::t("handoff.title"), msg), h, &ctx, dry, &user, &HandoffMeans::here(), &log, &mut status);
                    r.finished_panel_handoff(h, Instant::now());
                    // The result is put where the floating bar reads it before the bar is told the work is over.
                    // A process the client keeps (Codex after its first seconds) is at work until it ends.
                    *r.status.lock().unwrap() = status.clone();
                    if !running { r.handoff_done(); }
                }
                *r.status.lock().unwrap() = status;
            }
            if resumed
                || handled != Some(generation)
                || now - last >= s.wake_interval_secs as f64
                || now < last
            {
                let mut status = r.status();
                status.enabled = s.wake_enabled;
                status.paused = r.paused.load(Ordering::SeqCst);
                status.interval_secs = s.wake_interval_secs;
                status.dry_run_forced = env::var("POTLUCK_WAKE_DRY_RUN").as_deref() == Ok("1");
                status.dry_run = s.wake_dry_run || status.dry_run_forced;
                status.homes = vec![home.clone()];
                status.last_check_utc = utc(now);
                status.seats.clear();
                if resumed {
                    grace_until = now + GRACE_SECS;
                    if status.enabled && !status.paused {
                        w.record(
                            &log,
                            Log {
                                at_utc: utc(now),
                                result: crate::i18n::t("wake.afterSleep").into(),
                                page: crate::i18n::t("wake.afterSleep").into(),
                                dry_run: status.dry_run,
                                ..Default::default()
                            },
                            &mut status,
                        )
                    }
                }
                w.round(
                    &|msg| notify(&app, msg),
                    &r,
                    &s,
                    generation,
                    &mut status,
                    now < grace_until,
                    &log,
                    &user,
                );
                *r.status.lock().unwrap() = status;
                last = now;
                handled = Some(generation);
            }
            thread::sleep(Duration::from_secs(1))
        }
    });
}
#[cfg(test)]
mod tests {
    use super::*;
    // The panel's 设置 → 客户端 is a page from the server: it is shown how 主动唤起 stands, not the folders of this
    // computer, the sessions the agents are in or the command lines that were run.
    #[test]
    fn the_page_is_not_given_folders_or_commands() {
        let status = WakeStatus {
            enabled: true, interval_secs: 60, homes: vec![PathBuf::from("C:/Users/someone/.claude")], last_check_utc: "2026-11-29 12:00:00".into(),
            seats: vec![SeatStatus { agent: "claude".into(), session8: "abcd1234".into(), verdict: "在等活".into(), ok: true }],
            recent: vec![
                Log { at_utc: "2026-11-29 11:50:00".into(), agent: "codex".into(), session: "a-session-id".into(), reason: "掉线".into(), method: "resume".into(), command: "codex exec resume a-session-id".into(), result: "已叫醒".into(), dry_run: false, page: page_result("已叫醒") },
                // GPT 客户端评审（12-01）第 7 条：what a failure said (a folder, Claude's last words) stays on this computer.
                Log { at_utc: "2026-11-29 11:55:00".into(), agent: "claude".into(), result: r"执行失败：Claude 在后台叫不动这个会话（C:\Users\someone\secret-project）".into(), page: page_result(r"执行失败：Claude 在后台叫不动这个会话（C:\Users\someone\secret-project）"), ..Default::default() },
                Log { at_utc: "2026-11-29 11:56:00".into(), agent: "claude".into(), result: "后台没起来（Claude 退出码 1：error: token zyp_leak），已打开 Claude 并填好指令".into(), page: page_result("后台没起来（Claude 退出码 1：error: token zyp_leak），已打开 Claude 并填好指令"), ..Default::default() },
            ],
            ..WakeStatus::default()
        };
        let page = serde_json::to_string(&status.for_page()).unwrap();
        for kept in ["在等活", "掉线", "已叫醒", "2026-11-29 12:00:00", "执行失败", "后台没起来，已打开 Claude 并填好指令"] { assert!(page.contains(kept), "{kept}"); }
        for gone in ["homes", "someone", "command", "codex exec", "session", "abcd1234", "a-session-id", "island_text", "secret-project", "叫不动", "zyp_leak", "退出码"] { assert!(!page.contains(gone), "{gone}"); }
    }
    #[test]
    fn log_rotation_and_utc() {
        assert_eq!(utc(0.), "1970-01-01 00:00:00");
        assert_eq!(utc(951782400.), "2000-02-29 00:00:00");
        let dir = std::env::temp_dir().join(format!("wake-log-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("wake-log.jsonl");
        fs::write(&path, vec![0; 1024 * 1024 + 1]).unwrap();
        append_log(&path, &Log::default()).unwrap();
        assert!(path.with_extension("jsonl.1").is_file());
        assert!(serde_json::from_slice::<serde_json::Value>(&fs::read(path).unwrap()).is_ok());
        fs::remove_dir_all(dir).unwrap();
    }
    #[cfg(windows)]
    #[test]
    fn local_stub_receives_stdin_and_is_reaped() {
        let dir = env::temp_dir().join(format!("wake-child-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let stub = dir.join("fake-agent.cmd");
        fs::write(
            &stub,
            "@echo off\r\nchcp 65001>nul\r\nset /p request=\r\n>received.txt echo %request%\r\n",
        )
        .unwrap();
        let mut worker = Worker::default();
        let plan = WakePlan {
            agent: "codex".into(),
            program: Some(stub),
            stdin: Some("demo-event\n".into()),
            cwd: Some(dir.clone()),
            ..Default::default()
        };
        let notices = std::cell::Cell::new(0);
        let result = worker
            .execute(
                &|_| notices.set(notices.get() + 1),
                &plan,
                "demo-session",
                &dir,
            )
            .unwrap();
        // It finished within the early window: done, not merely "started", and nothing left to reap.
        assert_eq!(result, "Codex 已处理完（退出码 0）");
        assert!(worker.children.is_empty());
        assert_eq!(notices.get(), 1);
        assert_eq!(
            fs::read_to_string(dir.join("received.txt")).unwrap().trim(),
            "demo-event"
        );
        fs::remove_dir_all(dir).unwrap();
    }
    fn stub_plan(dir: &Path, name: &str, body: &str, agent: &str, args: &[&str]) -> WakePlan {
        fs::create_dir_all(dir).unwrap();
        let stub = dir.join(name);
        fs::write(&stub, body).unwrap();
        WakePlan {
            agent: agent.into(),
            program: Some(stub),
            args: args.iter().map(|a| a.to_string()).collect(),
            stdin: Some("demo-event\n".into()),
            cwd: Some(dir.to_path_buf()),
            ..Default::default()
        }
    }
    // 值守会话的环境变量（DUTY_ENV：不加载 CLAUDE.md 和自动记忆）真的带到了起来的那个程序上。
    #[cfg(windows)]
    #[test]
    fn the_variables_a_plan_sets_reach_the_program() {
        let dir = env::temp_dir().join(format!("wake-env-{}", std::process::id()));
        let mut plan = stub_plan(&dir, "claude.cmd", "@echo off\r\nchcp 65001>nul\r\nset /p request=\r\n>env.txt echo [%CLAUDE_CODE_DISABLE_CLAUDE_MDS%][%CLAUDE_CODE_DISABLE_AUTO_MEMORY%]\r\n", "claude", &[]);
        plan.env = crate::wake::DUTY_ENV.iter().map(|(key, value)| (key.to_string(), value.to_string())).collect();
        let mut worker = Worker::default();
        worker.execute(&|_| {}, &plan, "s", &dir).unwrap();
        assert_eq!(fs::read_to_string(dir.join("env.txt")).unwrap().trim(), "[1][1]");
        fs::remove_dir_all(dir).unwrap();
    }
    // 实测：会话目录不可信时 codex 4 秒就退出码 1，客户端却记「已启动 Codex」。
    #[cfg(windows)]
    #[test]
    fn a_failed_wake_is_recorded_as_failed_with_its_reason() {
        let dir = env::temp_dir().join(format!("wake-fail-{}", std::process::id()));
        let plan = stub_plan(&dir, "codex.cmd", "@echo off\r\nchcp 65001>nul\r\nset /p request=\r\necho Not inside a trusted directory and --skip-git-repo-check was not specified. 1>&2\r\nexit /b 1\r\n", "codex", &["exec", "resume", "s", "-"]);
        let said = std::cell::RefCell::new(Vec::new());
        let mut worker = Worker::default();
        let error = worker.execute(&|m| said.borrow_mut().push(m.to_owned()), &plan, "s", &dir).unwrap_err().to_string();
        assert_eq!(error, "Codex 退出码 1：Not inside a trusted directory and --skip-git-repo-check was not specified.");
        assert!(worker.children.is_empty());
        assert_eq!(said.borrow().as_slice(), [format!("Codex 没叫醒：{error}")]);
        let plan = stub_plan(&dir, "claude.cmd", "@echo off\r\nchcp 65001>nul\r\necho Workspace not trusted. Run `claude` in this folder once and accept the trust prompt, then retry. 1>&2\r\nexit /b 1\r\n", "claude", &["--bg", "--resume", "s", "x"]);
        let error = worker.execute(&|_| {}, &WakePlan { stdin: None, ..plan }, "s", &dir).unwrap_err().to_string();
        // Said in words the person can act on, with the folder to go to; not Claude's own English line.
        assert!(error.starts_with("Claude 在后台叫不动这个会话") && error.contains(&dir.display().to_string()) && !error.contains("Workspace not trusted") && !error.contains("终端"), "{error}");
        fs::remove_dir_all(dir).unwrap();
    }
    #[cfg(windows)]
    #[test]
    fn a_codex_that_refuses_skip_git_is_called_again_without_it() {
        let dir = env::temp_dir().join(format!("wake-refuse-{}", std::process::id()));
        let plan = stub_plan(&dir, "codex.cmd", "@echo off\r\nchcp 65001>nul\r\nset /p request=\r\n>>args.txt echo [%*]\r\necho %* | findstr /c:\"--skip-git-repo-check\" >nul && (echo error: unexpected argument '--skip-git-repo-check' found 1>&2 & exit /b 2)\r\nexit /b 0\r\n", "codex", &["exec", "resume", SKIP_GIT, "s", "-"]);
        let mut worker = Worker::default();
        let program = plan.program.clone().unwrap();
        assert!(worker.codex_skips_git(&program));
        let result = worker.execute(&|_| {}, &plan, "s", &dir).unwrap();
        assert_eq!(result, "Codex 已处理完（退出码 0）");
        let calls: Vec<String> = fs::read_to_string(dir.join("args.txt")).unwrap().lines().map(|l| l.trim().to_owned()).collect();
        assert_eq!(calls, ["[exec resume --skip-git-repo-check s -]", "[exec resume s -]"]);
        assert!(!worker.codex_skips_git(&program));
        fs::remove_dir_all(dir).unwrap();
    }
    #[cfg(windows)]
    #[test]
    fn only_clap_refusing_the_flag_counts_as_an_old_codex() {
        // Exit 2 that merely mentions the flag, and clap's own line with another exit code: both plain failures.
        for (n, body) in [
            "@echo off\r\nchcp 65001>nul\r\nset /p request=\r\n>>args.txt echo [%*]\r\necho wrapper: unexpected argument near --skip-git-repo-check 1>&2\r\nexit /b 2\r\n",
            "@echo off\r\nchcp 65001>nul\r\nset /p request=\r\n>>args.txt echo [%*]\r\necho error: unexpected argument '--skip-git-repo-check' found 1>&2\r\nexit /b 1\r\n",
        ]
        .iter()
        .enumerate()
        {
            let dir = env::temp_dir().join(format!("wake-not-old-{}-{n}", std::process::id()));
            let plan = stub_plan(&dir, "codex.cmd", body, "codex", &["exec", "resume", SKIP_GIT, "s", "-"]);
            let mut worker = Worker::default();
            let error = worker.execute(&|_| {}, &plan, "s", &dir).unwrap_err().to_string();
            assert!(error.starts_with("Codex 退出码 "), "{error}");
            assert_eq!(fs::read_to_string(dir.join("args.txt")).unwrap().lines().count(), 1);
            assert!(worker.codex_skips_git(plan.program.as_ref().unwrap()));
            fs::remove_dir_all(dir).unwrap();
        }
    }
    const MSG: &str = "0b9d2c1e-5a4f-4c3b-9e2d-1f0a8b7c6d5e";
    fn handoff_to(agent: &str, home: &Path) -> Handoff {
        Handoff { agent: agent.into(), id: MSG.into(), home: home.to_path_buf(), note: None, at: Instant::now(), unrecorded: false }
    }
    #[test]
    fn handoff_queue_is_bounded_and_children_get_a_full_turn() {
        let r = Runtime::default();
        for _ in 0..20 {
            assert!(r.hand_off(handoff_to("claude", Path::new("h"))));
        }
        assert!(!r.hand_off(handoff_to("claude", Path::new("h"))));
        assert_eq!(r.handoffs.lock().unwrap().len(), 20);
        // At work from the moment one is taken until the last one is through; a refused one does not count.
        assert_eq!(r.working().as_deref(), Some("claude"));
        for _ in 0..19 { r.handoff_done(); }
        assert!(r.working().is_some());
        r.handoff_done();
        assert!(r.working().is_none());
        r.handoff_done();
        assert!(r.working().is_none() && Runtime::default().working().is_none());
        // Pressed on the floating bar: the panel is waited for, five seconds, and the agent counts as at work.
        let quiet = Runtime::default();
        let t0 = Instant::now();
        let waits = |id: &str, agent: &str, since: Instant| Awaited { agent: agent.into(), id: id.into(), home: "h".into(), since };
        quiet.await_panel(waits(MSG, "codex", t0));
        quiet.await_panel(waits(MSG, "claude", t0));
        assert_eq!(quiet.awaited.lock().unwrap().len(), 1, "pressed twice, waited for once");
        assert_eq!(quiet.working().as_deref(), Some("codex"));
        assert!(quiet.overdue(t0 + Duration::from_millis(4999)).is_empty());
        // The panel took it: nothing left to start by the client itself.
        assert!(quiet.panel_took(MSG));
        assert!(!quiet.panel_took(MSG));
        assert!(quiet.working().is_none() && quiet.overdue(t0 + Duration::from_secs(60)).is_empty());
        // The panel did not: after five seconds the client starts it, marked as not recorded there.
        let other = "11111111-2222-3333-4444-555555555555";
        quiet.await_panel(waits(MSG, "codex", t0));
        quiet.await_panel(waits(other, "claude", t0 + Duration::from_secs(3)));
        let late = quiet.overdue(t0 + PANEL_WAIT);
        assert_eq!(late.iter().map(|h| (h.id.as_str(), h.agent.as_str(), h.unrecorded, h.note.is_none())).collect::<Vec<_>>(), [(MSG, "codex", true, true)]);
        assert!(handoff_ready((t0 + PANEL_WAIT).saturating_duration_since(late[0].at), false), "it does not wait for a note as well");
        assert_eq!(quiet.awaited.lock().unwrap().len(), 1);
        assert_eq!(quiet.overdue(t0 + Duration::from_secs(8)).len(), 1);
        // The panel taking one leaves the other waiting.
        quiet.await_panel(waits(MSG, "codex", t0));
        quiet.await_panel(waits(other, "claude", t0));
        assert!(quiet.panel_took(other));
        assert_eq!(quiet.awaited.lock().unwrap().iter().map(|w| w.id.as_str()).collect::<Vec<_>>(), [MSG]);
        assert_eq!((handoff_end_text(Some(0)), handoff_end_text(Some(3)), handoff_end_text(None)), ("Codex 处理完了 · 退出码 0".to_owned(), "Codex 没处理成 · 退出码 3".to_owned(), "Codex 超过 2 小时没结束 · 已停掉".to_owned()));
        // It is the agent of the one taken last.
        assert_eq!(r.due_handoffs(Instant::now() + Duration::from_secs(5)).len(), 20);
        assert!(r.hand_off(handoff_to("codex", Path::new("h"))));
        assert_eq!(r.working().as_deref(), Some("codex"));
        // A hand-over waits a moment for its note; with the note, or after the wait, it is due. One by one.
        assert!(!handoff_ready(Duration::from_millis(599), false));
        assert!(handoff_ready(HANDOFF_NOTE_WAIT, false));
        assert!(handoff_ready(Duration::ZERO, true));
        let r = Runtime::default();
        let t0 = Instant::now();
        let other = "11111111-2222-3333-4444-555555555555";
        assert!(r.hand_off(Handoff { at: t0, ..handoff_to("claude", Path::new("h")) }));
        assert!(r.hand_off(Handoff { at: t0 + Duration::from_millis(500), id: other.into(), ..handoff_to("codex", Path::new("h")) }));
        assert!(r.due_handoffs(t0 + Duration::from_millis(100)).is_empty());
        assert!(!Runtime::attach_note(&mut r.handoffs.lock().unwrap(), "99999999-2222-3333-4444-555555555555", "codex", t0, "x".into()));
        assert!(Runtime::attach_note(&mut r.handoffs.lock().unwrap(), other, "codex", t0 + Duration::from_millis(500), "先看附件".into()));
        assert!(!Runtime::attach_note(&mut r.handoffs.lock().unwrap(), other, "codex", t0 + Duration::from_millis(500), "第二次".into()), "a hand-over takes one note");
        let due = r.due_handoffs(t0 + Duration::from_millis(100));
        assert_eq!(due.iter().map(|h| (h.id.as_str(), h.note.as_deref())).collect::<Vec<_>>(), [(other, Some("先看附件"))]);
        assert_eq!(r.handoffs.lock().unwrap().len(), 1);
        let due = r.due_handoffs(t0 + HANDOFF_NOTE_WAIT);
        assert_eq!(due.iter().map(|h| (h.id.as_str(), h.note.is_none())).collect::<Vec<_>>(), [(MSG, true)]);
        assert!(r.due_handoffs(t0 + Duration::from_secs(9)).is_empty());
        assert!(!Runtime::attach_note(&mut r.handoffs.lock().unwrap(), MSG, "claude", t0, "太晚了".into()));
        assert_eq!(child_limit_secs("demo-session"), 600);
        assert_eq!(child_limit_secs(&format!("handoff:{MSG}")), TURN_MAX_SECS as u64);
    }
    // Local stand-ins only: a .cmd that writes down what it was given. No real agent is started.
    #[cfg(windows)]
    #[test]
    fn handoff_starts_the_stand_in_once_and_says_what_happened() {
        let dir = env::temp_dir().join(format!("handoff-run-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let log = dir.join("log.jsonl");
        let home = dir.join("zy-home");
        let means = HandoffMeans { temp: dir.join("tmp"), ..HandoffMeans::here() };
        let work = dir.join("project");
        fs::create_dir_all(&work).unwrap();
        fs::create_dir_all(home.join("goals")).unwrap();
        fs::write(home.join("goals/seat.json"), serde_json::json!({"agent":"claude","cwd":work}).to_string()).unwrap();
        fs::write(dir.join("claude.cmd"), "@echo off\r\nchcp 65001>nul\r\nif \"%~1\"==\"agents\" exit /b 0\r\n>>claude-args.txt echo [%*] home=[%POTLUCK_HOME%]\r\nexit /b 0\r\n").unwrap();
        fs::write(dir.join("codex.cmd"), "@echo off\r\nchcp 65001>nul\r\nset /p request=\r\n>>codex-args.txt echo [%*] stdin=[%request%]\r\necho Not inside a trusted directory 1>&2\r\nexit /b 1\r\n").unwrap();
        let ctx = PlanCtx { claude_bin: Some(dir.join("claude.cmd")), codex_bin: Some(dir.join("codex.cmd")), ..Default::default() };
        let said = std::cell::RefCell::new(Vec::new());
        let tell = |m: &str| said.borrow_mut().push(m.to_owned());
        let mut w = Worker::default();
        let mut status = WakeStatus::default();

        // A rehearsal starts nothing and tells nobody.
        w.handoff(&|_| panic!("a rehearsal notified"), &handoff_to("claude", &home), &ctx, true, &dir, &means, &log, &mut status);
        assert!(!work.join("claude-args.txt").exists());
        assert_eq!(status.island_text, "演练：本该把消息交给 Claude（claude --bg）");
        assert_eq!(status.recent[0].result, "演练：未执行");
        assert!(status.recent[0].dry_run);

        // For real, to the stand-in: started once, in the seat folder, with the one sentence and the Potluck folder.
        w.handoff(&tell, &handoff_to("claude", &home), &ctx, false, &dir, &means, &log, &mut status);
        let calls = fs::read_to_string(work.join("claude-args.txt")).unwrap();
        assert_eq!(calls.lines().count(), 1);
        assert_eq!(calls.trim(), format!("[--bg \"处理搭伙消息 {MSG}\"] home=[{}]", home.display()));
        assert_eq!(status.island_text, "已交给 Claude · 已启动 Claude 新会话");
        assert_eq!(status.recent[0].result, "已启动 Claude 新会话");
        assert_eq!(status.recent[0].reason, "一键交给 Agent");
        assert_eq!(status.recent[0].session, "0b9d2c1e");
        assert!(!status.recent[0].command.contains(MSG));
        assert!(said.borrow().is_empty());

        // With a note from the reply box: it goes along as part of the one argument (the stand-in is a .cmd, so on
        // one line), and nothing in it is run.
        w.handoff(&tell, &Handoff { note: Some("先看附件 & echo hacked>hacked.txt".into()), ..handoff_to("claude", &home) }, &ctx, false, &dir, &means, &log, &mut status);
        let calls = fs::read_to_string(work.join("claude-args.txt")).unwrap();
        assert_eq!(calls.lines().last().unwrap().trim(), format!("[--bg \"处理搭伙消息 {MSG} 补充：先看附件 & echo hacked>hacked.txt\"] home=[{}]", home.display()));
        assert!(!work.join("hacked.txt").exists() && !dir.join("hacked.txt").exists() && !home.join("hacked.txt").exists());
        assert_eq!(status.recent[0].reason, "一键交给 Agent（带补充说明）");
        assert!(!status.recent[0].command.contains("附件"));
        assert!(said.borrow().is_empty());

        // Pressed on the floating bar without the panel taking it: started, and said to be unrecorded there.
        w.handoff(&tell, &Handoff { unrecorded: true, ..handoff_to("claude", &home) }, &ctx, false, &dir, &means, &log, &mut status);
        assert_eq!(status.island_text, "已交给 Claude · 已启动 Claude 新会话（面板里没记上已转交）");
        w.handoff(&|_| panic!("a rehearsal notified"), &Handoff { unrecorded: true, ..handoff_to("claude", &home) }, &ctx, true, &dir, &means, &log, &mut status);
        assert_eq!(status.island_text, "演练：本该把消息交给 Claude（claude --bg）");

        // A failure is a failure with its reason, on the bar and to the person.
        w.handoff(&tell, &handoff_to("codex", &home), &ctx, false, &dir, &means, &log, &mut status);
        assert_eq!(fs::read_to_string(dir.join("codex-args.txt")).unwrap().trim(), format!("[exec -] stdin=[处理搭伙消息 {MSG}]"));
        assert_eq!(status.island_text, "交给 Codex 失败：Codex 退出码 1：Not inside a trusted directory");
        assert_eq!(status.recent[0].result, "执行失败：Codex 退出码 1：Not inside a trusted directory");
        assert_eq!(said.borrow().as_slice(), ["交给 Codex 没成：Codex 退出码 1：Not inside a trusted directory"]);
        said.borrow_mut().clear();

        // Without the CLI, the desktop application gets the prompt.
        w.handoff(&tell, &handoff_to("claude", &home), &PlanCtx::default(), false, &dir, &means, &log, &mut status);
        assert_eq!(status.island_text, "Claude 已打开，指令已填好，回车发送");
        assert_eq!(said.borrow().as_slice(), [format!("Claude 在后台没起来（找不到 Claude 命令行），已打开 Claude 并把指令填进新对话，回车发送。没填上就自己输入：处理搭伙消息 {MSG}")]);
        assert_eq!(fs::read_to_string(work.join("claude-args.txt")).unwrap().lines().count(), 3);

        assert_eq!(w.opened, [claude_prompt_link(&handoff_message(MSG, None, true))]);

        // A number or an agent that is not what it should be starts nothing and records nothing.
        let before = status.recent.len();
        w.handoff(&|_| panic!("told"), &Handoff { id: "x\" & calc".into(), ..handoff_to("claude", &home) }, &ctx, false, &dir, &means, &log, &mut status);
        w.handoff(&|_| panic!("told"), &handoff_to("cmd", &home), &ctx, false, &dir, &means, &log, &mut status);
        assert_eq!(status.recent.len(), before);
        assert!(w.children.is_empty());
        assert_eq!(fs::read_to_string(&log).unwrap().lines().count(), 7);
        fs::remove_dir_all(dir).unwrap();
    }
    #[cfg(windows)]
    #[test]
    fn claude_handoff_tries_trusted_folders_and_reports_the_fallback() {
        for (case, reason) in [
            ("second", ""), ("refused", "没有 Claude 信任过的目录"), ("empty", "没有 Claude 信任过的目录"),
            ("broken", "Claude 退出码 2：another error"), ("slow", "超时"), ("missing", "找不到 Claude 命令行"),
        ] {
            let root = env::temp_dir().join(format!("handoff-folders-{case}-{}", std::process::id()));
            let user = root.join("user");
            let first = user.join("first");
            let second = user.join("second");
            let home = root.join("home");
            let goals = home.join("goals");
            fs::create_dir_all(&goals).unwrap();
            for folder in [&first, &second] { fs::create_dir_all(folder).unwrap(); }
            let program = root.join("claude.cmd");
            fs::write(&program, concat!(
                "@echo off\r\nchcp 65001>nul\r\nif \"%~1\"==\"agents\" goto agents\r\n",
                ">>\"%~dp0calls.txt\" echo %CD%\r\n>args.txt echo %*\r\n",
                "if exist refused.flag goto refused\r\nif exist broken.flag goto broken\r\nif exist slow.flag goto slow\r\n",
                ">started.txt echo started\r\nexit /b 0\r\n",
                ":agents\r\n>>\"%~dp0calls.txt\" echo %*\r\ntype \"%~dp0agents.json\"\r\nexit /b 0\r\n",
                ":refused\r\necho Workspace not trusted 1>&2\r\nexit /b 1\r\n",
                ":broken\r\necho another error 1>&2\r\nexit /b 2\r\n",
                ":slow\r\nfor /l %%i in (1,1,10) do (ping -n 2 127.0.0.1 >nul & >>ticks.txt echo tick)\r\nexit /b 0\r\n"
            )).unwrap();
            let mut live = Vec::new();
            if !matches!(case, "empty" | "missing") {
                fs::write(goals.join("seat.json"), serde_json::json!({"agent":"claude","cwd":first}).to_string()).unwrap();
                live.push(serde_json::json!({"cwd":second}));
                let flag = match case { "slow" => "slow.flag", "broken" => "broken.flag", _ => "refused.flag" };
                fs::write(first.join(flag), "").unwrap();
                if case == "refused" { fs::write(second.join(flag), "").unwrap(); }
            }
            fs::write(root.join("agents.json"), serde_json::to_string(&live).unwrap()).unwrap();
            let means = HandoffMeans {
                temp: root.join("tmp"),
                each: if case == "slow" { Duration::from_millis(500) } else { Duration::from_secs(5) },
                ..HandoffMeans::here()
            };
            let ctx = PlanCtx { claude_bin: (case != "missing").then_some(program), ..Default::default() };
            let note = (case == "refused").then_some("先看\n附件");
            let h = Handoff { note: note.map(str::to_owned), ..handoff_to("claude", &home) };
            let said = handoff_message(MSG, note, true);
            let mut w = Worker::default();
            let mut status = WakeStatus::default();
            let log = root.join("log.jsonl");
            w.handoff(&|_| panic!("dry notification"), &h, &ctx, true, &user, &means, &log, &mut status);
            let dry_command = match case {
                "empty" => "claude --bg <处理搭伙消息 编号>（没有可用的工作目录）".into(),
                "missing" => CLAUDE_LINK_SHOWN.into(),
                _ => format!("claude --bg <处理搭伙消息 编号>（工作目录：{}）", first.display()),
            };
            assert_eq!(status.recent[0].command, dry_command);
            assert_eq!(status.island_text, if case == "missing" { "演练：本该把消息交给 Claude（打开 Claude 并填好指令）" } else { "演练：本该把消息交给 Claude（claude --bg）" });
            let calls = root.join("calls.txt");
            assert!(!calls.exists() && w.opened.is_empty());
            let notices = std::cell::RefCell::new(Vec::new());
            assert!(!w.handoff(&|m| notices.borrow_mut().push(m.to_owned()), &h, &ctx, false, &user, &means, &log, &mut status));
            let mut expected = Vec::new();
            if case != "missing" { expected.push("agents --json --all".to_owned()); }
            if !matches!(case, "missing" | "empty") { expected.push(first.display().to_string()); }
            if matches!(case, "second" | "refused") { expected.push(second.display().to_string()); }
            assert_eq!(fs::read_to_string(&calls).unwrap_or_default().lines().collect::<Vec<_>>(), expected, "{case}");
            let entry = &status.recent[0];
            if case == "second" {
                assert!(second.join("started.txt").is_file());
                assert_eq!(fs::read_to_string(second.join("args.txt")).unwrap().trim(), format!("--bg \"处理搭伙消息 {MSG}\""));
                assert_eq!(entry.command, format!("claude --bg <处理搭伙消息 编号>（工作目录：{}）", second.display()));
                assert_eq!(entry.result, "已启动 Claude 新会话");
                assert!(w.opened.is_empty() && notices.borrow().is_empty());
            } else {
                assert!(!first.join("started.txt").exists() && !second.join("started.txt").exists());
                assert_eq!(w.opened, [claude_prompt_link(&said)]);
                let link = url::Url::parse(&w.opened[0]).unwrap();
                assert_eq!(link.query_pairs().collect::<Vec<_>>(), [("q".into(), said.as_str().into())]);
                assert_eq!(entry.command, CLAUDE_LINK_SHOWN);
                assert_eq!(entry.method, "打开 Claude 并填好指令");
                assert_eq!(entry.result, format!("后台没起来（{reason}），已打开 Claude 并填好指令"));
                assert_eq!(status.island_text, "Claude 已打开，指令已填好，回车发送");
                let check = if case == "slow" { "发之前先看一眼是不是已经有这条的会话。" } else { "" };
                assert_eq!(*notices.borrow(), [format!("Claude 在后台没起来（{reason}），已打开 Claude 并把指令填进新对话，回车发送。{check}没填上就自己输入：{said}")]);
            }
            assert!(!fs::read_to_string(&log).unwrap().contains("附件"));
            if case == "slow" {
                assert!(first.join("args.txt").is_file() && w.children.is_empty());
                let ticks = || fs::read(first.join("ticks.txt")).unwrap_or_default();
                let before = ticks();
                thread::sleep(Duration::from_millis(2200));
                assert_eq!(ticks(), before);
            }
            fs::remove_dir_all(root).unwrap();
        }
    }
    #[test]
    fn closed_stderr_keeps_the_last_line_on_both_reads() {
        #[cfg(windows)]
        let (program, args) = ("cmd.exe", vec!["/d", "/c", "(echo first&echo last) 1>&2"]);
        #[cfg(not(windows))]
        let (program, args) = ("/bin/sh", vec!["-c", "printf 'first\\nlast\\n' >&2"]);
        let mut child = command(Path::new(program)).args(args).stderr(Stdio::piped()).spawn().unwrap();
        let mut tail = Tail::attach(&mut child, None);
        assert!(child.wait().unwrap().success());
        let text = tail.text();
        assert_eq!(text.lines().collect::<Vec<_>>(), ["first", "last"]);
        assert_eq!(tail.text(), text);
    }

    #[cfg(windows)]
    struct TimedHandoff {
        root: PathBuf,
        project: PathBuf,
        ctx: PlanCtx,
        job: Handoff,
        worker: Worker,
        status: WakeStatus,
    }
    #[cfg(windows)]
    impl TimedHandoff {
        fn new(name: &str, script: &str) -> Self {
            let root = env::temp_dir().join(format!("handoff-time-{name}-{}", std::process::id()));
            let project = root.join("project");
            let home = root.join("home");
            fs::create_dir_all(&project).unwrap();
            fs::create_dir_all(home.join("goals")).unwrap();
            fs::write(home.join("goals/seat.json"), serde_json::json!({"agent":"claude", "cwd":project}).to_string()).unwrap();
            let program = root.join("claude.cmd");
            fs::write(&program, script).unwrap();
            Self { root, project, ctx: PlanCtx { claude_bin: Some(program), ..Default::default() },
                job: handoff_to("claude", &home), worker: Worker::default(), status: WakeStatus::default() }
        }
        fn run(&mut self, means: &HandoffMeans) -> (Duration, Vec<String>) {
            let notices = std::cell::RefCell::new(Vec::new());
            let start = Instant::now();
            self.worker.handoff(&|m| notices.borrow_mut().push(m.to_owned()), &self.job, &self.ctx, false,
                &self.root, means, &self.root.join("log.jsonl"), &mut self.status);
            (start.elapsed(), notices.into_inner())
        }
    }

    #[cfg(windows)]
    #[test]
    fn timed_handoff_continues_while_descendant_holds_stderr() {
        let mut stage = TimedHandoff::new("stderr", concat!(
            "@echo off\r\nchcp 65001>nul\r\nif \"%~1\"==\"agents\" exit /b 0\r\nif exist trusted.flag exit /b 0\r\n",
            // `.\`: with NoDefaultCurrentDirectoryInExePath set, cmd does not look in the current folder on its own.
            "start \"\" /b cmd.exe /d /c .\\holder.cmd\r\necho retained error 1>&2\r\nexit /b 2\r\n"
        ));
        fs::write(stage.project.join("holder.cmd"), "@echo off\r\nchcp 65001>nul\r\nping -n 9 127.0.0.1 >nul\r\n>finished.flag echo done\r\n").unwrap();
        let means = HandoffMeans { temp: stage.root.join("excluded"), ..HandoffMeans::here() };
        let (elapsed, _) = stage.run(&means);
        let result = stage.status.recent[0].result.clone();
        fs::write(stage.project.join("trusted.flag"), "").unwrap();
        let (_, notices) = stage.run(&means);
        // Let the holder exit and release its current directory even when checking the old implementation.
        let until = Instant::now() + Duration::from_secs(12);
        while !stage.project.join("finished.flag").exists() && Instant::now() < until {
            thread::sleep(Duration::from_millis(50));
        }
        assert!(stage.project.join("finished.flag").exists());
        while fs::remove_dir_all(&stage.root).is_err() {
            assert!(Instant::now() < until, "holder did not release its directory");
            thread::sleep(Duration::from_millis(50));
        }
        eprintln!("inherited stderr: {elapsed:?}");
        assert!(elapsed < Duration::from_secs(5), "{elapsed:?}");
        assert_eq!(result, "后台没起来（Claude 退出码 2：retained error），已打开 Claude 并填好指令");
        assert_eq!(stage.worker.opened, [claude_prompt_link(&handoff_message(MSG, None, true))]);
        assert_eq!(stage.status.recent[0].result, "已启动 Claude 新会话");
        assert!(notices.is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn timed_handoff_charges_probe_to_total() {
        use std::os::windows::fs::OpenOptionsExt;
        // With a one-second budget taskkill itself may use up the remaining time. The longer case
        // always exercises stopping the candidate as well; the shortest must never start one.
        for (name, total, started) in [
            ("shared", Duration::from_secs(1), None),
            ("probe", Duration::from_millis(200), Some(false)),
            // Long enough that stopping the probe's process tree (a second or two on a busy machine) leaves time
            // to start the candidate; `each` is what ends it.
            ("candidate", Duration::from_secs(8), Some(true)),
        ] {
            let mut stage = TimedHandoff::new(name, concat!(
                "@echo off\r\nchcp 65001>nul\r\nif \"%~1\"==\"agents\" goto probe\r\n",
                "ping -n 10 127.0.0.1 >nul 2>start.lock\r\nexit /b 0\r\n",
                ":probe\r\nping -n 10 127.0.0.1 >nul 2>\"%~dp0probe.lock\"\r\nexit /b 0\r\n"
            ));
            let means = HandoffMeans { probe: Duration::from_millis(300), each: Duration::from_secs(5),
                total, temp: stage.root.join("excluded") };
            let (elapsed, notices) = stage.run(&means);
            // Opening exclusively succeeds only after the slow process has released the redirected handle.
            for path in [stage.root.join("probe.lock"), stage.project.join("start.lock")] {
                if path.exists() { fs::OpenOptions::new().read(true).share_mode(0).open(path).unwrap(); }
            }
            assert!(stage.root.join("probe.lock").exists());
            let was_started = stage.project.join("start.lock").exists();
            fs::remove_dir_all(&stage.root).unwrap();
            eprintln!("{name}: {elapsed:?}, candidate started: {was_started}");
            if let Some(expected) = started { assert_eq!(was_started, expected, "{name}: {elapsed:?}"); }
            if !was_started { assert!(elapsed >= total, "{name}: skipped candidate before deadline"); }
            // Stopping a process tree (taskkill, once for the probe and once for the candidate) takes a second or two
            // each on a busy machine. What the budget holds to is what gets started, above; this is only a ceiling.
            assert!(elapsed < total + Duration::from_secs(6), "{name}: {elapsed:?}");
            assert_eq!(stage.status.recent[0].result, "后台没起来（超时），已打开 Claude 并填好指令");
            assert_eq!(stage.worker.opened.len(), 1);
            assert!(matches!(notices.as_slice(), [text] if text.contains("发之前先看一眼是不是已经有这条的会话。")));
        }
    }

    #[test]
    fn queued_panel_links_follow_the_exact_handoff() {
        let r = Runtime::default();
        let now = Instant::now();
        let again = now + Duration::from_secs(1);
        let job = |agent, at| Handoff { at, ..handoff_to(agent, Path::new("home")) };
        assert!(r.hand_off(job("claude", now)));
        let first = r.due_handoffs(again).pop().unwrap();
        assert!(r.hand_off(job("claude", again)));
        let url = url::Url::parse(&claude_prompt_link(&format!("处理知源消息 {MSG}（补充说明：附件）"))).unwrap();
        r.finished_panel_handoff(&first, again);
        assert!(r.consume_panel_link(&url, again, true));
        assert!(r.handoffs.lock().unwrap()[0].note.is_none());
        assert!(r.consume_panel_link(&url, again, true));
        assert_eq!(r.handoffs.lock().unwrap()[0].note.as_deref(), Some("附件"));
        assert!(!r.consume_panel_link(&url, again, true));

        let later = again + Duration::from_secs(30);
        let job = job("claude", later);
        assert!(r.hand_off(Handoff { unrecorded: true, ..job }));
        assert!(!r.consume_panel_link(&url, later, true));
        assert!(r.hand_off(handoff_to("codex", Path::new("home"))));
        let done = r.due_handoffs(later).into_iter().find(|h| h.agent == "codex").unwrap();
        r.finished_panel_handoff(&done, later);
        let codex = url::Url::parse("codex://").unwrap();
        assert!(!r.consume_panel_link(&codex, later + Duration::from_secs(11), false));
    }
    #[cfg(windows)]
    #[test]
    fn failed_agent_links_report_failure_once() {
        let mut stage = TimedHandoff::new("link-failure", concat!(
            "@echo off\r\nchcp 65001>nul\r\nif \"%~1\"==\"agents\" exit /b 0\r\n",
            "echo Workspace not trusted 1>&2\r\nexit /b 1\r\n"
        ));
        let means = HandoffMeans { temp: stage.root.join("excluded"), ..HandoffMeans::here() };
        stage.worker.open_fails = true;
        let said = handoff_message(MSG, None, true);
        for reason in ["没有 Claude 信任过的目录", "找不到 Claude 命令行"] {
            let (_, notices) = stage.run(&means);
            assert_eq!(std::mem::take(&mut stage.worker.opened), [claude_prompt_link(&said)]);
            assert_eq!(stage.status.island_text, format!("没交成：{reason}"));
            assert_eq!(stage.status.recent[0].result, format!("执行失败：{reason}；Claude 也没打开"));
            assert_eq!(notices, [format!("交给 Claude 没成（{reason}），请自己在 Claude 里输入：{said}")]);
            stage.ctx.claude_bin = None;
        }
        stage.job.agent = "antigravity".into();
        let (_, notices) = stage.run(&means);
        let reason = "这台电脑上没有能打开 antigravity:// 链接的应用";
        assert_eq!(stage.worker.opened, [antigravity_prompt_link(&said)]);
        assert_eq!(stage.status.island_text, format!("交给 Antigravity 失败：{reason}"));
        assert_eq!(stage.status.recent[0].result, format!("执行失败：{reason}"));
        assert_eq!(notices, [format!("交给 Antigravity 没成：{reason}")]);
        fs::remove_dir_all(stage.root).unwrap();
    }
    // 经 .cmd 起的 Claude（旁边没有 claude.exe 的安装）：补充说明里一个单独的引号就写不成 cmd 会原样传的参数。
    // 这在起任何东西之前就知道，所以连 `claude agents` 也不跑，直接打开填好指令的新对话。
    #[cfg(windows)]
    #[test]
    fn a_note_cmd_cannot_carry_goes_to_the_prefilled_conversation_with_nothing_run() {
        let mut stage = TimedHandoff::new("unsafe-note", "@echo off\r\nchcp 65001>nul\r\n>>\"%~dp0calls.txt\" echo %1\r\nexit /b 0\r\n");
        let means = HandoffMeans { temp: stage.root.join("excluded"), ..HandoffMeans::here() };
        let (calls, log) = (stage.root.join("calls.txt"), stage.root.join("log.jsonl"));
        let note = "他说\"好 再处理";
        stage.job.note = Some(note.into());
        let said = handoff_message(MSG, Some(note), true);

        // A rehearsal says the way it would really go, and runs nothing.
        stage.worker.handoff(&|_| panic!("a rehearsal notified"), &stage.job, &stage.ctx, true, &stage.root, &means, &log, &mut stage.status);
        assert_eq!(stage.status.island_text, "演练：本该把消息交给 Claude（打开 Claude 并填好指令）");
        assert_eq!(stage.status.recent[0].command, CLAUDE_LINK_SHOWN);
        assert!(!calls.exists() && stage.worker.opened.is_empty());

        let (_, notices) = stage.run(&means);
        assert!(!calls.exists(), "the .cmd was run: {}", fs::read_to_string(&calls).unwrap_or_default());
        assert_eq!(std::mem::take(&mut stage.worker.opened), [claude_prompt_link(&said)]);
        assert_eq!(stage.status.island_text, "Claude 已打开，指令已填好，回车发送");
        assert_eq!(stage.status.recent[0].method, "打开 Claude 并填好指令");
        assert_eq!(stage.status.recent[0].command, CLAUDE_LINK_SHOWN);
        assert_eq!(stage.status.recent[0].result, format!("后台没起来（{}），已打开 Claude 并填好指令", unsafe_for_cmd_text()));
        assert_eq!(notices, [format!("Claude 在后台没起来（{}），已打开 Claude 并把指令填进新对话，回车发送。没填上就自己输入：{said}", unsafe_for_cmd_text())]);
        assert!(!fs::read_to_string(&log).unwrap().contains("再处理"));

        // Words cmd passes on as they are go the usual way: asked for its sessions, then started in the background.
        stage.job.note = Some("先看附件".into());
        let (_, notices) = stage.run(&means);
        assert_eq!(fs::read_to_string(&calls).unwrap().lines().map(str::trim).collect::<Vec<_>>(), ["agents", "--bg"]);
        assert!(stage.worker.opened.is_empty() && notices.is_empty());
        assert_eq!(stage.status.recent[0].result, "已启动 Claude 新会话");
        fs::remove_dir_all(stage.root).unwrap();
    }
    #[test]
    fn antigravity_handoff_opens_the_prefilled_link_once() {
        let dir = env::temp_dir().join(format!("handoff-ag-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let mut w = Worker::default();
        let mut status = WakeStatus::default();
        let h = handoff_to("antigravity", &dir);
        w.handoff(&|_| {}, &h, &PlanCtx::default(), false, &dir, &HandoffMeans::here(), &dir.join("log.jsonl"), &mut status);
        assert_eq!(w.opened, [antigravity_prompt_link(&handoff_message(MSG, None, true))]);
        assert_eq!(status.island_text, "Antigravity 已打开，指令已填好，回车发送");
        fs::remove_dir_all(dir).unwrap();
    }
    #[cfg(windows)]
    #[test]
    fn dry_round_never_launches_or_notifies() {
        let dir = std::env::temp_dir().join(format!("wake-round-{}", std::process::id()));
        let goals = dir.join("goals");
        fs::create_dir_all(&goals).unwrap();
        fs::write(goals.join("codex-s.json"), r#"{"session":"demo-s","agent":"codex","codex":"nonexistent.exe","group":"demo-group","turnAt":1}"#).unwrap();
        let mut status = WakeStatus {
            homes: vec![dir.clone()],
            enabled: true,
            dry_run: true,
            ..Default::default()
        };
        let mut w = Worker::default();
        let r = Runtime::default();
        let log = dir.join("log.jsonl");
        for grace in [true, false, false] {
            status.seats.clear();
            w.round(
                &|_| panic!("dry run notified"),
                &r,
                &Settings::default(),
                0,
                &mut status,
                grace,
                &log,
                &dir,
            );
        }
        assert_eq!(status.seats.len(), 1);
        // The one seat needs waking: wakes are on, none is in order. Without seats, or with wakes off, nothing to say.
        assert_eq!(status.assistants_online(), Some(0));
        let mut healthy = WakeStatus { enabled: true, ..Default::default() };
        assert_eq!(healthy.assistants_online(), None);
        for ok in [true, false, true] { healthy.seats.push(SeatStatus { agent: "claude".into(), session8: "s".into(), verdict: "x".into(), ok }); }
        assert_eq!(healthy.assistants_online(), Some(2));
        healthy.enabled = false;
        assert_eq!(healthy.assistants_online(), None);
        assert_eq!(status.recent.len(), 1);
        assert_eq!(status.recent[0].result, "演练：未执行");
        assert!(w.children.is_empty());
        assert!(!fs::read_to_string(log).unwrap().contains("goal-wait"));
        fs::remove_dir_all(dir).unwrap();
    }

    // ---- 值守 ----
    // Local stand-ins only: a claude.cmd that writes down what it was given and answers the way the folder it is
    // started in says. No real Claude is started, and none is asked anything.
    #[cfg(windows)]
    const DUTY_STAND_IN: &str = concat!(
        "@echo off\r\nchcp 65001>nul\r\n",
        "if \"%~1\"==\"agents\" goto agents\r\n",
        ">>\"%~dp0calls.txt\" echo [%*] cwd=[%CD%] home=[%POTLUCK_HOME%]\r\n",
        "if exist untrusted.flag goto untrusted\r\n",
        "if exist broken.flag goto broken\r\n",
        "if exist slow.flag goto slow\r\n",
        "exit /b 0\r\n",
        ":agents\r\n",
        ">>\"%~dp0calls.txt\" echo %*\r\n",
        "if exist \"%~dp0agents.json\" type \"%~dp0agents.json\"\r\n",
        "exit /b 0\r\n",
        ":untrusted\r\n",
        "echo Workspace not trusted. Run `claude` in this folder once and accept the trust prompt, then retry. 1>&2\r\n",
        "exit /b 1\r\n",
        ":broken\r\n",
        "echo error: something else went wrong 1>&2\r\n",
        "type \"%~dp0last-words.txt\" 1>&2\r\n",
        "exit /b 3\r\n",
        ":slow\r\n",
        "for /l %%i in (1,1,10) do (ping -n 2 127.0.0.1 >nul & >>ticks.txt echo tick)\r\n",
        ">late.txt echo late\r\n",
        "exit /b 0\r\n",
    );
    /// The gate's stand-in (as `python.cmd`): writes down what it was called with and what it was handed on standard
    /// input, then answers as Potluck's gate does (a command with `whoami` in it, and a Skill other than Potluck's, stopped
    /// with 2, anything else let through with 0), unless `gate-mode.txt` beside it says to answer `zero`, `one`, `two`
    /// (as an old Skill's argument parser does to `hook`), to be `slow` (30 seconds), or `anyskill` (as a gate that
    /// stops shell commands alone and lets any Skill through). The probe is
    /// read with delayed expansion and looked at in a file, so nothing in it is acted on by cmd.
    #[cfg(windows)]
    const GATE_STAND_IN: &str = concat!(
        "@echo off\r\nchcp 65001>nul\r\n",
        "setlocal enabledelayedexpansion\r\n",
        ">>\"%~dp0gate-calls.txt\" echo [%*]\r\n",
        "set \"probe=\"\r\n",
        "set /p probe=\r\n",
        ">\"%~dp0gate-probe.txt\" echo(!probe!\r\n",
        ">>\"%~dp0gate-probes.txt\" echo(!probe!\r\n",
        "set \"mode=\"\r\n",
        "if exist \"%~dp0gate-mode.txt\" set /p mode=<\"%~dp0gate-mode.txt\"\r\n",
        "if \"!mode!\"==\"zero\" exit /b 0\r\n",
        "if \"!mode!\"==\"one\" exit /b 1\r\n",
        "if \"!mode!\"==\"two\" exit /b 2\r\n",
        "if \"!mode!\"==\"slow\" ping -n 30 127.0.0.1 >nul\r\n",
        "findstr /c:\"whoami\" \"%~dp0gate-probe.txt\" >nul && exit /b 2\r\n",
        "if \"!mode!\"==\"anyskill\" exit /b 0\r\n",
        "findstr /c:\"potluck-selftest-other\" \"%~dp0gate-probe.txt\" >nul && exit /b 2\r\n",
        "exit /b 0\r\n",
    );
    /// The duty the stage's starts of duty are asked for.
    #[cfg(windows)]
    const STAND_IN_DUTY: &str = "d0700000-0000-4000-8000-0000000000c1";
    /// Where the stand-in takes Potluck's command line to be. Short: the stand-in is a `.cmd`, and cmd.exe takes 8191
    /// characters at most (a test folder under the system's temporary folder would come close by itself).
    #[cfg(windows)]
    const STAND_IN_CLI: &str = r"C:\pl\scripts\potluck.py";
    /// The duty permissions as the stand-in is given them, the way cmd shows them: each rule in quotes, its `"` as
    /// `\"` (see `windows_quoted`).
    #[cfg(windows)]
    fn duty_permissions_given(settings: &Path) -> String {
        let rules: Vec<String> = duty_rules(Path::new(STAND_IN_CLI), DutyRules::Both).iter().map(|r| windows_quoted(r)).collect();
        let settings = windows_arg(&settings.to_string_lossy(), true).unwrap();
        // The tools in quotes for cmd (it splits at a comma otherwise), the way std would put them too.
        format!("--permission-mode dontAsk --setting-sources user --tools \"PowerShell,Bash,Skill\" --strict-mcp-config --settings {settings} --allowedTools {}", rules.join(" "))
    }
    /// What the stand-in is given when duty is started, as cmd shows it.
    #[cfg(windows)]
    fn duty_given(settings: &Path) -> String {
        format!("[--bg {} -n 搭伙值守 开始搭伙值守]", duty_permissions_given(settings))
    }
    /// A logged command with the times the gate's self-test took (which differ from run to run) as `_`.
    #[cfg(windows)]
    fn untimed(command: &str) -> String {
        let (mut out, mut rest) = (String::new(), command);
        while let Some(at) = rest.find("用时 ") {
            out.push_str(&rest[..at + "用时 ".len()]);
            rest = &rest[at + "用时 ".len()..];
            out.push('_');
            rest = &rest[rest.find(" 秒").unwrap_or(0)..];
        }
        out + rest
    }
    /// What the log says of a self-test of the gate that came out right (times as `untimed` writes them).
    #[cfg(windows)]
    const GATE_OK_LOGGED: &str = "（命令关卡自测：whoami 退出码 2，用时 _ 秒；Bash whoami 退出码 2，用时 _ 秒；别的 Skill 退出码 2，用时 _ 秒；duty 退出码 0，用时 _ 秒）";
    #[cfg(windows)]
    const DUTY_LOGGED: &str ="claude --bg --permission-mode dontAsk --setting-sources user --tools PowerShell,Bash,Skill --strict-mcp-config --settings <值守设置文件> --allowedTools <值守放行规则 36 条> -n \"搭伙值守\" <开始值守的话>";
    /// A computer of this test's own: the person's folder, the instance folder (handed to the session as its home, with
    /// the wake log in it and the duty settings beside that, as the client keeps them), a folder for temporary files,
    /// and the stand-in.
    #[cfg(windows)]
    struct DutyStage {
        dir: PathBuf,
        user: PathBuf,
        home: PathBuf,
        log: PathBuf,
    }
    #[cfg(windows)]
    impl DutyStage {
        fn new(name: &str) -> DutyStage {
            let dir = env::temp_dir().join(format!("duty-run-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            let user = dir.join("user");
            let home = dir.join("instance");
            fs::create_dir_all(home.join("goals")).unwrap();
            fs::create_dir_all(&user).unwrap();
            fs::create_dir_all(dir.join("tmp")).unwrap();
            fs::write(dir.join("claude.cmd"), DUTY_STAND_IN).unwrap();
            fs::write(dir.join("python.cmd"), GATE_STAND_IN).unwrap();
            DutyStage { log: home.join("wake-log.jsonl"), dir, user, home }
        }
        fn means(&self) -> DutyMeans {
            DutyMeans { claude: Some(self.dir.join("claude.cmd")), cli: Some(STAND_IN_CLI.into()), wide: None, temp: self.dir.join("tmp"), probe: Duration::from_secs(10), list: list_sessions, each: Duration::from_secs(20), total: Duration::from_secs(80), python: Some(self.dir.join("python.cmd")), gate: Duration::from_secs(10), try_gate: Worker::gate_selftest }
        }
        /// How the gate's stand-in is to answer from now on: as a gate does (None), or `zero`, `one`, `two`, `slow`.
        fn gate_mode(&self, mode: Option<&str>) {
            match mode {
                Some(mode) => fs::write(self.dir.join("gate-mode.txt"), mode).unwrap(),
                None => { let _ = fs::remove_file(self.dir.join("gate-mode.txt")); }
            }
        }
        /// What the gate's stand-in was called with, and what it was handed on standard input, a line for each time.
        fn gate_calls(&self) -> (Vec<String>, Vec<String>) {
            let lines = |name: &str| fs::read_to_string(self.dir.join(name)).map(|t| t.lines().map(|l| l.trim().to_owned()).collect()).unwrap_or_default();
            (lines("gate-calls.txt"), lines("gate-probes.txt"))
        }
        fn folder(&self, name: &str, flag: Option<&str>) -> PathBuf {
            let work = self.dir.join(name);
            fs::create_dir_all(&work).unwrap();
            if let Some(flag) = flag {
                fs::write(work.join(flag), "").unwrap();
            }
            work
        }
        /// A folder a Claude seat of this computer names: looked at first.
        fn seat_folder(&self, name: &str, flag: Option<&str>) -> PathBuf {
            let work = self.folder(name, flag);
            fs::write(self.home.join("goals").join(format!("claude-{name}.json")), serde_json::json!({ "agent": "claude", "session": name, "group": "g", "cwd": work }).to_string()).unwrap();
            work
        }
        /// A folder `claude agents --json --all` lists a session in: looked at second.
        fn live_folder(&self, name: &str, flag: Option<&str>) -> PathBuf {
            let work = self.folder(name, flag);
            fs::write(self.dir.join("agents.json"), serde_json::json!([{ "sessionId": name, "cwd": work }]).to_string()).unwrap();
            work
        }
        /// A folder one of Claude's session records names: looked at last.
        fn recorded_folder(&self, name: &str, flag: Option<&str>) -> PathBuf {
            let work = self.folder(name, flag);
            let project = self.user.join(".claude").join("projects").join(name);
            fs::create_dir_all(&project).unwrap();
            fs::write(project.join("session.jsonl"), serde_json::json!({ "cwd": work }).to_string() + "\n").unwrap();
            work
        }
        fn request(&self, agent: &str) -> DutyRequest {
            DutyRequest { agent: agent.into(), home: self.home.clone(), user: self.user.clone(), accepted_wide: None, duty_id: STAND_IN_DUTY.into(), at: Instant::now(), token: 1, given_up: Default::default(), reply: std::sync::mpsc::channel().0 }
        }
        /// What the stand-in was called with, a line for each time.
        fn calls(&self) -> Vec<String> {
            fs::read_to_string(self.dir.join("calls.txt")).map(|t| t.lines().map(|l| l.trim().to_owned()).collect()).unwrap_or_default()
        }
        /// The call that starts duty in that folder, as the stand-in writes it down.
        /// The duty session's settings file, beside the log (where the worker writes it).
        fn settings(&self) -> PathBuf {
            self.log.with_file_name(DUTY_SETTINGS_FILE)
        }
        fn started_in(&self, work: &Path) -> String {
            format!("{} cwd=[{}] home=[{}]", duty_given(&self.settings()), Self::shown(work), self.home.display())
        }
        /// The folder as the system spells it, the way a program is started in it.
        fn shown(work: &Path) -> String {
            work.canonicalize().unwrap().display().to_string().trim_start_matches(r"\\?\").to_owned()
        }
        fn logged(&self) -> Vec<serde_json::Value> {
            fs::read_to_string(&self.log).unwrap_or_default().lines().map(|l| serde_json::from_str(l).unwrap()).collect()
        }
    }
    #[cfg(windows)]
    #[test]
    fn duty_starts_claude_in_the_first_folder_it_trusts() {
        let stage = DutyStage::new("start");
        let refused = stage.seat_folder("refused", Some("untrusted.flag"));
        let trusted = stage.live_folder("trusted", None);
        stage.recorded_folder("spare", None);
        let mut w = Worker::default();
        let mut status = WakeStatus::default();
        let result = w.duty(&stage.request("claude"), &stage.means(), false, &stage.log, &mut status);
        assert_eq!(result, DutyResult { ok: true, reason: String::new(), detail: None });
        assert_eq!(serde_json::to_string(&result).unwrap(), r#"{"ok":true}"#);
        // Asked once which sessions there are; refused in the seat's folder; started in the next; no further.
        assert_eq!(stage.calls(), ["agents --json --all".to_owned(), stage.started_in(&refused), stage.started_in(&trusted)]);
        assert_eq!(status.island_text, "已开始值守 · Claude");
        // One line in the log, in the form every wake has: the sentence a placeholder, the folder with the command.
        let logged = stage.logged();
        assert_eq!(logged.len(), 1);
        assert_eq!(logged[0], serde_json::json!({
            "at_utc": logged[0]["at_utc"], "agent": "claude", "session": "", "reason": "开始值守", "method": "claude --bg --permission-mode dontAsk",
            "command": logged[0]["command"], "result": "已开始值守 · Claude", "dry_run": false,
        }));
        // The command, with how the gate's self-test went before it (the exit codes, how long each took).
        assert_eq!(untimed(logged[0]["command"].as_str().unwrap()), format!("{DUTY_LOGGED}{GATE_OK_LOGGED}（工作目录：{}）", DutyStage::shown(&trusted)));
        assert!(!fs::read_to_string(&stage.log).unwrap().contains(duty_message()));
        assert_eq!(status.recent.len(), 1);
        // The page is shown that it happened, not where.
        let page = serde_json::to_string(&status.for_page()).unwrap();
        assert!(page.contains("\"reason\":\"开始值守\"") && page.contains("已开始值守") && !page.contains("duty-run-start") && !page.contains("工作目录"), "{page}");
        // Every reason the page is shown is in words, the way the others are: none of the program's own names.
        assert!(!page.contains("duty-start") && !page.contains("<值守放行规则"), "{page}");
        // Nothing is kept running, and Claude's app is not brought up for the folder that was refused.
        assert!(w.children.is_empty() && w.trust_asked.is_empty());
        fs::remove_dir_all(&stage.dir).unwrap();
    }
    #[cfg(windows)]
    #[test]
    fn duty_refused_in_every_folder_or_with_none_is_untrusted() {
        let stage = DutyStage::new("untrusted");
        let untrusted = DutyResult { ok: false, reason: "untrusted".into(), detail: None };
        let mut w = Worker::default();
        let mut status = WakeStatus::default();
        // No folder Claude has been seen in: nothing to start it in, and nothing is started.
        assert_eq!(w.duty(&stage.request("claude"), &stage.means(), false, &stage.log, &mut status), untrusted);
        assert_eq!(stage.calls(), ["agents --json --all"]);
        assert_eq!(status.island_text, "值守没叫起：没有 Claude 信任过的目录");
        // Three folders, each refused: every one is tried, in order, and that is the end of it.
        let dirs = [stage.seat_folder("one", Some("untrusted.flag")), stage.live_folder("two", Some("untrusted.flag")), stage.recorded_folder("three", Some("untrusted.flag"))];
        let result = w.duty(&stage.request("claude"), &stage.means(), false, &stage.log, &mut status);
        assert_eq!(result, untrusted);
        assert_eq!(serde_json::to_string(&result).unwrap(), r#"{"ok":false,"reason":"untrusted"}"#);
        assert_eq!(stage.calls()[1..], ["agents --json --all".to_owned(), stage.started_in(&dirs[0]), stage.started_in(&dirs[1]), stage.started_in(&dirs[2])]);
        assert_eq!(status.island_text, "值守没叫起：没有 Claude 信任过的目录");
        let logged = stage.logged();
        assert_eq!(logged.len(), 2);
        assert_eq!((logged[1]["reason"].as_str(), logged[1]["result"].as_str()), (Some("开始值守"), Some("值守没叫起：没有 Claude 信任过的目录")));
        assert_eq!(untimed(logged[1]["command"].as_str().unwrap()), format!("{DUTY_LOGGED}{GATE_OK_LOGGED}"));
        // The person is not notified (this takes nobody to notify), and Claude's app is not opened for them.
        assert!(w.children.is_empty() && w.trust_asked.is_empty() && w.fails.is_empty());
        fs::remove_dir_all(&stage.dir).unwrap();
    }
    #[cfg(windows)]
    #[test]
    fn duty_that_fails_another_way_is_failed_there_with_what_it_said() {
        let stage = DutyStage::new("failed");
        let broken = stage.seat_folder("broken", Some("broken.flag"));
        stage.live_folder("fine", None);
        fs::write(stage.dir.join("last-words.txt"), format!("boom: {}", "x".repeat(300))).unwrap();
        let mut w = Worker::default();
        let mut status = WakeStatus::default();
        let result = w.duty(&stage.request("claude"), &stage.means(), false, &stage.log, &mut status);
        assert!(!result.ok);
        assert_eq!(result.reason, "failed");
        // GPT 客户端评审（12-01）第 7 条：the page is told the exit code alone, never what Claude wrote (its last line
        // may name a folder of this computer); 200 characters at most for any detail.
        assert_eq!(result.detail.as_deref(), Some("Claude 报错（退出码 3）"));
        assert_eq!(DUTY_DETAIL_CHARS, 200);
        // The folder was not the fault: the one after it is not tried.
        assert_eq!(stage.calls(), ["agents --json --all".to_owned(), stage.started_in(&broken)]);
        // On the bar, the last line itself.
        assert_eq!(status.island_text, format!("值守没叫起：boom: {}", "x".repeat(194)));
        assert_eq!(stage.logged()[0]["result"].as_str(), Some(status.island_text.as_str()));
        // The page's view of the log: the same fixed words it was answered with.
        let page = serde_json::to_string(&status.for_page()).unwrap();
        assert!(page.contains("值守没叫起：Claude 报错（退出码 3）") && !page.contains("boom"), "{page}");
        assert!(w.children.is_empty() && w.trust_asked.is_empty());
        fs::remove_dir_all(&stage.dir).unwrap();
    }
    #[cfg(windows)]
    #[test]
    fn duty_without_claude_is_not_found_and_a_rehearsal_runs_nothing() {
        let stage = DutyStage::new("rehearsal");
        let mut w = Worker::default();
        let mut status = WakeStatus::default();
        let nowhere = DutyMeans { claude: None, ..stage.means() };
        // No claude program: said so; nothing to run.
        let result = w.duty(&stage.request("claude"), &nowhere, false, &stage.log, &mut status);
        assert_eq!(serde_json::to_string(&result).unwrap(), r#"{"ok":false,"reason":"not_found"}"#);
        assert_eq!(status.island_text, "值守没叫起：找不到 Claude");
        // A rehearsal with no folder known: written down as such.
        let rehearsed = r#"{"ok":false,"reason":"dry_run"}"#;
        assert_eq!(serde_json::to_string(&w.duty(&stage.request("claude"), &stage.means(), true, &stage.log, &mut status)).unwrap(), rehearsed);
        assert_eq!(status.island_text, "演练：本该叫起 Claude 值守");
        // With folders: the command and the folder it would have been started in are written down. The stand-in
        // is not run at all, not even to list its sessions (so the folder only it knows of is not the one).
        stage.live_folder("live-only", None);
        let recorded = stage.recorded_folder("recorded", None);
        assert_eq!(serde_json::to_string(&w.duty(&stage.request("claude"), &stage.means(), true, &stage.log, &mut status)).unwrap(), rehearsed);
        // A rehearsal comes before everything else: without the program it is still a rehearsal.
        assert_eq!(serde_json::to_string(&w.duty(&stage.request("claude"), &nowhere, true, &stage.log, &mut status)).unwrap(), rehearsed);
        assert!(stage.calls().is_empty() && !stage.dir.join("calls.txt").exists());
        assert_eq!(status.island_text, "演练：本该叫起 Claude 值守");
        let logged = stage.logged();
        assert_eq!(logged.iter().map(|l| (l["reason"].as_str().unwrap(), l["result"].as_str().unwrap(), l["dry_run"].as_bool().unwrap())).collect::<Vec<_>>(), [
            ("开始值守", "值守没叫起：找不到 Claude", false),
            ("开始值守", "演练：未执行", true),
            ("开始值守", "演练：未执行", true),
            ("开始值守", "演练：未执行", true),
        ]);
        assert_eq!(logged[0]["command"].as_str(), Some(DUTY_LOGGED));
        // A rehearsal tries no gate either: it says it would have.
        assert_eq!(logged[1]["command"].as_str(), Some(format!("{DUTY_LOGGED}（演练：本该先自测命令关卡）（没有可用的工作目录）").as_str()));
        assert_eq!(logged[2]["command"].as_str(), Some(format!("{DUTY_LOGGED}（演练：本该先自测命令关卡）（工作目录：{}）", DutyStage::shown(&recorded)).as_str()));
        assert!(stage.gate_calls().0.is_empty(), "the gate's stand-in was not run");
        assert!(w.children.is_empty() && w.trust_asked.is_empty());
        fs::remove_dir_all(&stage.dir).unwrap();
    }
    #[cfg(windows)]
    #[test]
    fn duty_keeps_to_its_time_and_leaves_no_process_behind() {
        let stage = DutyStage::new("slow");
        let slow = stage.seat_folder("slow", Some("slow.flag"));
        stage.live_folder("spare", None);
        let timed_out = DutyResult { ok: false, reason: "failed".into(), detail: Some("超时".into()) };
        let mut w = Worker::default();
        let mut status = WakeStatus::default();
        // The page has been answered already, or it was asked for too long ago: nothing is run.
        let given_up = stage.request("claude");
        given_up.given_up.store(true, Ordering::SeqCst);
        assert_eq!(w.duty(&given_up, &stage.means(), false, &stage.log, &mut status), timed_out);
        assert_eq!(w.duty(&stage.request("claude"), &DutyMeans { total: Duration::ZERO, ..stage.means() }, false, &stage.log, &mut status), timed_out);
        assert!(stage.calls().is_empty());
        assert_eq!(status.island_text, "值守没叫起：超时");
        // The time is counted from the request, the listing of sessions included: one that takes all of it leaves
        // none for starting anything. (This is what a busy computer did to this test when `claude agents` itself was
        // run within a second of all: the start below was then never tried.)
        let slow_listing = DutyMeans { total: Duration::from_secs(1), list: |_, limit| { thread::sleep(limit); None }, try_gate: |_, _, _, _, _| GateCheck::all_right(), ..stage.means() };
        assert_eq!(w.duty(&stage.request("claude"), &slow_listing, false, &stage.log, &mut status), timed_out);
        assert!(stage.calls().is_empty());
        // So the starts below are timed with a listing that answers at once (what `claude agents` would have said),
        // and only the start itself is in the time.
        let at_once: fn(&Path, Duration) -> Option<String> = |claude, _| fs::read_to_string(claude.with_file_name("agents.json")).ok();
        // The gate's self-test (two programs run, before anything else) likewise answers at once here: it came out right.
        let gate_at_once: fn(&Worker, Option<&Path>, &Path, &Path, Duration) -> GateCheck = |_, _, _, _, _| GateCheck::all_right();
        // A start that does not come back (the stand-in goes on for ten seconds, a tick each second): stopped when
        // all the time is used up, however long one folder may take;
        let began = Instant::now();
        assert_eq!(w.duty(&stage.request("claude"), &DutyMeans { total: Duration::from_secs(1), list: at_once, try_gate: gate_at_once, ..stage.means() }, false, &stage.log, &mut status), timed_out);
        let first = began.elapsed();
        assert!(first >= Duration::from_secs(1) && first < Duration::from_secs(4), "{first:?}");
        // and when one folder's own time is. The folder after it is not tried: time was the trouble, not trust.
        assert_eq!(w.duty(&stage.request("claude"), &DutyMeans { each: Duration::from_secs(1), list: at_once, try_gate: gate_at_once, ..stage.means() }, false, &stage.log, &mut status), timed_out);
        assert!(began.elapsed() < Duration::from_secs(9), "{:?}", began.elapsed());
        assert_eq!(stage.calls(), [stage.started_in(&slow), stage.started_in(&slow)]);
        assert_eq!(status.island_text, "值守没叫起：超时");
        assert!(w.children.is_empty());
        // Stopped means stopped, the programs it had started too: not one more tick from either of the two.
        let ticks = || fs::read_to_string(slow.join("ticks.txt")).map(|t| t.lines().count()).unwrap_or(0);
        let so_far = ticks();
        thread::sleep(Duration::from_millis(2500));
        assert_eq!(ticks(), so_far);
        assert!(!slow.join("late.txt").exists());
        fs::remove_dir_all(&stage.dir).unwrap();
    }
    // GPT 第五轮：页面给的值守编号进这次起值守的请求（再由计划放进会话的环境变量）。
    // GPT 客户端评审（12-01）第 2 条：没给编号、编号格式不对，当场拒（failed · 没有这次值守的编号），什么都不排队，也不占着。
    #[test]
    fn a_start_of_duty_needs_the_duty_asked_for_well_formed() {
        let id = "d0700000-0000-4000-8000-0000000000a5";
        let r = Runtime::default();
        let _waiting = r.start_duty("claude", "home".into(), "user".into(), false, Some(id.into())).unwrap();
        assert_eq!(r.take_duty().expect("the start waits for the worker").duty_id, id);
        for given in [Some("d07;rm -rf"), Some(""), Some(" d07"), Some("-d07"), None] {
            let r = Runtime::default();
            assert_eq!(r.start_duty("claude", "home".into(), "user".into(), false, given.map(String::from)).unwrap_err(), DutyResult { ok: false, reason: "failed".into(), detail: Some(duty_no_id().into()) }, "{given:?}");
            assert!(r.take_duty().is_none(), "{given:?}");
            // Not in the way: a start with the number goes on at once.
            assert!(r.start_duty("claude", "home".into(), "user".into(), false, Some(id.into())).is_ok(), "{given:?}");
        }
    }
    #[test]
    fn duty_is_for_claude_alone_and_one_start_at_a_time() {
        let r = Runtime::default();
        let ask = |agent: &str| r.start_duty(agent, "home".into(), "user".into(), false, Some("d0700000-0000-4000-8000-0000000000a5".into()));
        // Any other agent: refused at once; nothing waits for the worker, nothing is in the way.
        for other in ["codex", "antigravity", "Claude", "claude ", "", "claude --dangerously-skip-permissions"] {
            assert_eq!(ask(other).unwrap_err(), DutyResult { ok: false, reason: "unsupported".into(), detail: None }, "{other}");
        }
        assert!(r.take_duty().is_none());
        // And the worker itself starts nothing for one, should one ever reach it.
        let (reply, _answer) = std::sync::mpsc::channel();
        let stray = DutyRequest { agent: "codex".into(), home: "home".into(), user: "user".into(), accepted_wide: Some("Bash".into()), duty_id: "d07".into(), at: Instant::now(), token: 9, given_up: Default::default(), reply };
        let log = env::temp_dir().join(format!("duty-stray-{}.jsonl", std::process::id()));
        let mut status = WakeStatus::default();
        let means = DutyMeans { claude: Some("no-such-claude.exe".into()), cli: Some("potluck.py".into()), wide: Some("Bash".into()), temp: env::temp_dir(), probe: Duration::ZERO, list: list_sessions, each: Duration::ZERO, total: Duration::ZERO, python: Some("no-such-python.exe".into()), gate: Duration::ZERO, try_gate: Worker::gate_selftest };
        assert_eq!(serde_json::to_string(&Worker::default().duty(&stray, &means, false, &log, &mut status)).unwrap(), r#"{"ok":false,"reason":"unsupported"}"#);
        assert!(!log.exists() && status.island_text.is_empty() && status.recent.is_empty());

        // Claude: asked for once. Until that has its result, asking again is `busy`.
        let (token, answer) = ask("claude").unwrap();
        let busy = ask("claude").unwrap_err();
        assert_eq!(serde_json::to_string(&busy).unwrap(), r#"{"ok":false,"reason":"busy"}"#);
        let taken = r.take_duty().unwrap();
        assert_eq!((taken.agent.as_str(), taken.token), ("claude", token));
        assert!(r.take_duty().is_none());
        assert_eq!(ask("claude").unwrap_err(), busy, "taken by the worker, not through yet");
        // The worker is through: the page gets the result, and duty can be asked for again.
        r.duty_done(taken.token);
        taken.reply.send(DutyResult::started()).unwrap();
        assert_eq!(r.await_duty(token, answer, Duration::from_secs(5)), DutyResult { ok: true, reason: String::new(), detail: None });
        let (second, answer) = ask("claude").unwrap();
        assert_ne!(second, token);

        // No result in time, the worker not having got to it: `failed` · 超时. The worker still comes by it, marked
        // as given up (it starts nothing for it, behind the page's back: see the test of its time), and it is not
        // in the way of the next one.
        let timed_out = DutyResult { ok: false, reason: "failed".into(), detail: Some("超时".into()) };
        assert_eq!(r.await_duty(second, answer, Duration::from_millis(50)), timed_out);
        let (third, answer) = ask("claude").unwrap();
        let late = r.take_duty().unwrap();
        assert!(late.token == second && late.given_up.load(Ordering::SeqCst));
        // No result in time with the worker at it: the same answer; the worker is told to start nothing more.
        let slow = r.take_duty().unwrap();
        assert!(!slow.given_up.load(Ordering::SeqCst));
        assert_eq!(r.await_duty(third, answer, Duration::from_millis(50)), timed_out);
        assert!(slow.given_up.load(Ordering::SeqCst));
        // One time-out does not leave it `busy` for good. The slow one ending later does not clear the way for a
        // third while the next is still at work.
        let (fourth, _answer) = ask("claude").unwrap();
        r.duty_done(slow.token);
        assert_eq!(ask("claude").unwrap_err(), busy);
        r.duty_done(fourth);
        assert!(r.take_duty().is_some() && ask("claude").is_ok());
        // GPT 客户端评审（12-01）第 5 条：saying to go ahead under wide settings counts only as the answer to the rule the
        // page was told last (`told_wide`), and only for a while (`WIDE_TOLD_FOR`); otherwise it goes along as nothing.
        // GPT 客户端复审（12-01）第 5 条：and only for the duty it was told for, and only once.
        let id = || Some("d0700000-0000-4000-8000-0000000000a5".to_owned());
        let other = || Some("d0700000-0000-4000-8000-0000000000b5".to_owned());
        let r = Runtime::default();
        let ask = |accept: bool, duty: Option<String>| {
            let (token, _waiting) = r.start_duty("claude", "home".into(), "user".into(), accept, duty).unwrap();
            let accepted = r.take_duty().unwrap().accepted_wide;
            r.duty_done(token);
            accepted
        };
        assert_eq!(ask(true, id()), None, "nothing told");
        r.told_wide("d0700000-0000-4000-8000-0000000000a5", "Bash(python:*)");
        assert_eq!(ask(false, id()), None, "not said to go ahead");
        assert_eq!(ask(true, id()).as_deref(), Some("Bash(python:*)"));
        assert_eq!(ask(true, id()), None, "once only");
        r.told_wide("d0700000-0000-4000-8000-0000000000a5", "Bash(python:*)");
        assert_eq!(ask(true, other()), None, "told for another duty");
        assert_eq!(ask(true, id()), None, "and gone with that");
        // GPT 第三轮（12-01）第 4 条：a start answered `busy` does not use it up; the next try still has it.
        r.told_wide("d0700000-0000-4000-8000-0000000000a5", "Bash(python:*)");
        let (first, _waiting) = r.start_duty("claude", "home".into(), "user".into(), false, other()).unwrap();
        assert_eq!(r.start_duty("claude", "home".into(), "user".into(), true, id()).unwrap_err().reason, "busy");
        r.take_duty();
        r.duty_done(first);
        assert_eq!(ask(true, id()).as_deref(), Some("Bash(python:*)"));
        if let Some(long_ago) = Instant::now().checked_sub(WIDE_TOLD_FOR + Duration::from_secs(1)) {
            *r.wide_told.lock().unwrap() = Some(WideTold { duty: "d0700000-0000-4000-8000-0000000000a5".into(), rule: "Bash(python:*)".into(), at: long_ago });
            assert_eq!(ask(true, id()), None, "told too long ago");
        }
        assert_eq!(taken.accepted_wide, None);
        assert_eq!(DUTY_ANSWER_WAIT, Duration::from_secs(90));
        let here = DutyMeans::here(Path::new("user"));
        assert_eq!((here.each, here.total), (Duration::from_secs(20), Duration::from_secs(80)));
        assert!(here.total < DUTY_ANSWER_WAIT && here.probe <= here.each);
    }
    #[test]
    fn a_seat_on_duty_is_spoken_of_in_dutys_own_words() {
        // Continued in the background: said as duty picked up again. Anything else that happened: as it is.
        assert_eq!(duty_resumed_text(true, "已在后台续上 Claude 会话".into()), "值守断了，已重新叫起 Claude");
        assert_eq!(duty_resumed_text(false, "已在后台续上 Claude 会话".into()), "已在后台续上 Claude 会话");
        for other in ["已提醒本人", "已打开应用并提醒", "Codex 已处理完（退出码 0）"] {
            assert_eq!(duty_resumed_text(true, other.into()), other);
        }
        assert_eq!((duty_resumed(), duty_gave_up()), ("值守断了，已重新叫起 Claude", "值守没叫醒，先不再自动叫了"));
        // On the floating bar those two stand as they are; what is said of any other seat is as it was.
        let dir = env::temp_dir().join(format!("duty-words-{}", std::process::id()));
        let log = dir.join("log.jsonl");
        let mut w = Worker::default();
        let mut status = WakeStatus::default();
        let entry = |result: &str, dry_run: bool| Log { agent: "claude".into(), method: "claude --bg --resume".into(), result: result.into(), dry_run, ..Default::default() };
        for (result, dry_run, shown) in [
            (duty_resumed(), false, "值守断了，已重新叫起 Claude"),
            (duty_gave_up(), false, "值守没叫醒，先不再自动叫了"),
            ("已在后台续上 Claude 会话", false, "Claude · 已在后台续上 Claude 会话"),
            ("Claude 没叫醒，先不再自动叫了。那个会话已经关了，请重新打开它", false, "Claude 没叫醒，先不再自动叫了。那个会话已经关了，请重新打开它"),
            ("演练：未执行", true, "演练：本该叫醒 claude 席位（claude --bg --resume）"),
        ] {
            w.record(&log, entry(result, dry_run), &mut status);
            assert_eq!(status.island_text, shown);
        }
        fs::remove_dir_all(dir).unwrap();
    }
    // What a failure said (a folder of this computer, Claude's last words) stays on this computer in either language; the
    // client's own fixed words reach the page as they are.
    #[test]
    fn what_a_failure_said_stays_on_this_computer_in_either_language() {
        for language in ["zh-CN", "en"] {
            let text = |id: &str| crate::i18n::text(language, id);
            // Each message looked for has words in front of its first placeholder: an empty one would match every result.
            for id in ["process.failed", "handoff.claudeLaunchFailed", "handoff.claudeFallback"] {
                assert!(!lead(language, id).trim().is_empty(), "{language} {id}");
            }
            let secret = r"C:\Users\someone\secret-project · token zyp_leak";
            for (made, page) in [
                (text("process.failed").replace("{e}", secret), text("page.failed")),
                (text("handoff.claudeLaunchFailed").replace("{reason}", secret), text("page.failed")),
                (text("handoff.claudeFallback").replace("{reason}", secret), text("page.claudeFallback")),
            ] {
                assert_eq!(page_result_in(language, &made), page, "{language}: {made}");
                assert!(!page.contains("secret") && !page.contains("zyp_leak"));
            }
            for fixed in ["claude.resumed", "wake.notified", "wake.dryRun", "duty.started", "duty.resumed", "duty.gaveUp", "duty.untrusted"] {
                assert_eq!(page_result_in(language, text(fixed)), text(fixed), "{language} {fixed}");
            }
        }
        // In the language the client is in (Chinese in tests).
        assert_eq!(page_result(r"执行失败：C:\x"), "执行失败");
    }
    // The seat's wake itself, through the stand-in: the duty permissions reach the program, in front of --resume,
    // and the person is told in duty's words. A seat not on duty is continued with the command it always was.
    #[cfg(windows)]
    #[test]
    fn a_duty_seat_is_continued_with_its_permissions_and_another_seat_as_before() {
        let stage = DutyStage::new("resume");
        let work = stage.folder("work", None);
        let settings = stage.settings();
        let ctx = PlanCtx { claude_bin: Some(stage.dir.join("claude.cmd")), claude_cwd: Some(work.clone()), duty_cli: Some(STAND_IN_CLI.into()), duty_settings: Some(settings.clone()), ..Default::default() };
        let seat = |duty: Option<&str>| SeatFile { agent: Some("claude".into()), session: Some("s".into()), group: Some("demo-group".into()), duty: duty.map(str::to_owned), gated: duty.map(|_| true), ..Default::default() };
        let said = std::cell::RefCell::new(Vec::new());
        let tell = |m: &str| said.borrow_mut().push(m.to_owned());
        let mut w = Worker::default();
        let python = stage.dir.join("python.cmd");
        let limit = Duration::from_secs(10);
        let plain = build_plan(&seat(None), Reason::SessionGone, &ctx);
        assert_eq!(w.duty_continuation(plain, &ctx, false, Some(&python), &stage.home, limit).args.len(), 4, "a seat not on duty is not touched");
        assert!(stage.gate_calls().0.is_empty(), "nor is the gate tried for it");
        let plain = build_plan(&seat(None), Reason::SessionGone, &ctx);
        assert_eq!(w.execute(&tell, &plain, "s", &stage.home).unwrap(), "已在后台续上 Claude 会话");
        assert!(!settings.exists(), "nothing on duty yet: no settings file");
        // The way a round wakes a seat on duty: the same plan, with duty's words for the person; the settings file
        // it names written right before, and the gate tried (both came out right: said in the log's command).
        let on_duty = WakePlan { notify: Some(duty_resumed().into()), ..build_plan(&seat(Some("d-1")), Reason::SessionGone, &ctx) };
        let on_duty = w.duty_continuation(on_duty, &ctx, true, Some(&python), &stage.home, limit);
        assert_eq!(serde_json::from_str::<serde_json::Value>(&fs::read_to_string(&settings).unwrap()).unwrap(), duty_settings(Path::new(STAND_IN_CLI), &python));
        assert_eq!(stage.gate_calls().0.len(), 4);
        assert!(on_duty.display.contains("（命令关卡自测：whoami 退出码 2，用时 ") && on_duty.display.contains("；duty 退出码 0，用时 "), "{}", on_duty.display);
        assert_eq!(duty_resumed_text(true, w.execute(&tell, &on_duty, "s", &stage.home).unwrap()), "值守断了，已重新叫起 Claude");
        let tail = format!("--resume s \"{}\"] cwd=[{}] home=[{}]", wake_message("demo-group"), work.display(), stage.home.display());
        assert_eq!(stage.calls(), [
            format!("[--bg {tail}"),
            format!("[--bg {} {tail}", duty_permissions_given(&settings)),
        ]);
        assert_eq!(said.borrow().as_slice(), ["已在后台续上 Claude 会话", "值守断了，已重新叫起 Claude"]);
        // The settings file cannot be written (a folder in its place): not continued; the person is told.
        let blocked = stage.dir.join("blocked").join(DUTY_SETTINGS_FILE);
        fs::create_dir_all(&blocked).unwrap();
        let ctx_blocked = PlanCtx { claude_bin: ctx.claude_bin.clone(), claude_cwd: ctx.claude_cwd.clone(), duty_cli: ctx.duty_cli.clone(), duty_settings: Some(blocked), ..Default::default() };
        let p = w.duty_continuation(build_plan(&seat(Some("d-1")), Reason::SessionGone, &ctx_blocked), &ctx_blocked, true, Some(&python), &stage.home, limit);
        assert!(p.program.is_none() && p.args.is_empty());
        assert_eq!(w.execute(&tell, &p, "s", &stage.home).unwrap(), "已提醒本人");
        assert_eq!(said.borrow().last().map(String::as_str), Some("值守断了：没法写值守的设置文件，没有自动重新叫起，请回到搭伙重新打开值守。"));
        assert_eq!(stage.calls().len(), 2);
        // The gate does not stop `whoami`: not continued; the person is told; Claude is not started.
        stage.gate_mode(Some("zero"));
        let p = w.duty_continuation(build_plan(&seat(Some("d-1")), Reason::SessionGone, &ctx), &ctx, true, Some(&python), &stage.home, limit);
        assert!(p.program.is_none() && p.args.is_empty());
        assert!(p.display.starts_with("值守续接（命令关卡自测没过：whoami 退出码 0，用时 "), "{}", p.display);
        assert_eq!(w.execute(&tell, &p, "s", &stage.home).unwrap(), "已提醒本人");
        assert_eq!(said.borrow().last().map(String::as_str), Some("值守断了。命令关卡没生效，没有自动重新叫起，请回到搭伙重新打开值守。"));
        // No python on this computer: the same.
        stage.gate_mode(None);
        let p = w.duty_continuation(build_plan(&seat(Some("d-1")), Reason::SessionGone, &ctx), &ctx, true, None, &stage.home, limit);
        assert_eq!((p.program.as_ref(), p.notify.as_deref()), (None, Some("值守断了。命令关卡没生效，没有自动重新叫起，请回到搭伙重新打开值守。")));
        assert_eq!(stage.calls().len(), 2);
        // Potluck's command line not found: the seat on duty is not continued at all, and the person is told so.
        let lost = build_plan(&seat(Some("d-1")), Reason::SessionGone, &PlanCtx { duty_cli: None, ..ctx });
        assert_eq!(w.execute(&tell, &lost, "s", &stage.home).unwrap(), "已提醒本人");
        assert_eq!(stage.calls().len(), 2);
        assert_eq!(said.borrow().last().map(String::as_str), Some("值守断了：找不到搭伙命令行"));
        assert!(w.children.is_empty());
        fs::remove_dir_all(&stage.dir).unwrap();
    }
    /// A stand-in that writes down the very line cmd.exe was started with (`%CMDCMDLINE%`), one line a call, and
    /// nothing else. Read with delayed expansion, so nothing in it is acted on; written in UTF-8.
    #[cfg(windows)]
    const LINE_RECORDER: &str = "@echo off\r\nchcp 65001>nul\r\nchcp 65001 >nul\r\nsetlocal enabledelayedexpansion\r\n>>\"%~dp0lines.txt\" echo(!CMDCMDLINE!\r\nexit /b 0\r\n";
    #[cfg(windows)]
    fn recorded_lines(dir: &Path) -> Vec<String> {
        String::from_utf8(fs::read(dir.join("lines.txt")).unwrap_or_default()).unwrap().lines().map(str::to_owned).collect()
    }
    /// A path to Potluck's command line of `n` characters, `C:\vvv…\potluck.py`.
    #[cfg(windows)]
    fn cli_of(n: usize) -> PathBuf {
        PathBuf::from(format!(r"C:\{}\potluck.py", "v".repeat(n - 14)))
    }
    // What is counted is what is run: the line a `.cmd` is really started with (as cmd.exe has it) is the very line
    // `windows_command_line` puts together, for a start of duty, a continuation, all the rules or PowerShell's alone;
    // and so is a program's.
    #[cfg(windows)]
    #[test]
    fn the_line_a_program_is_started_with_is_the_line_counted() {
        let stage = DutyStage::new("line");
        let recorder = stage.dir.join("claude.cmd");
        fs::write(&recorder, LINE_RECORDER).unwrap();
        let work = stage.seat_folder("work", None);
        let mut w = Worker::default();
        let mut status = WakeStatus::default();
        // A start, through the worker as the panel's request goes: all the rules, then a path long enough to drop Bash's.
        let settings = stage.settings();
        let long = (15..=DUTY_CLI_MAX_CHARS).map(cli_of).find(|v| duty_start_fit(&recorder, v, &settings).rules == Some(DutyRules::PowerShellOnly)).unwrap();
        for (cli, which) in [(PathBuf::from(STAND_IN_CLI), DutyRules::Both), (long.clone(), DutyRules::PowerShellOnly)] {
            assert_eq!(duty_start_fit(&recorder, &cli, &settings).rules, Some(which));
            let means = DutyMeans { cli: Some(cli.clone()), list: |_, _| None, ..stage.means() };
            assert!(w.duty(&stage.request("claude"), &means, false, &stage.log, &mut status).ok);
            let expected = windows_command_line(&recorder, &build_duty_plan(recorder.clone(), work.clone(), &cli, &settings, which).args).unwrap();
            assert_eq!(recorded_lines(&stage.dir).last(), Some(&expected));
            assert!(expected.encode_utf16().count() <= BATCH_LINE_MAX);
            // The line names the settings file the worker wrote, for this very potluck.py.
            assert!(expected.contains(&format!(" --settings {} ", settings.display())));
            assert_eq!(serde_json::from_str::<serde_json::Value>(&fs::read_to_string(&settings).unwrap()).unwrap(), duty_settings(&cli, &stage.dir.join("python.cmd")));
        }
        // A continuation, the same.
        let ctx = PlanCtx { claude_bin: Some(recorder.clone()), claude_cwd: Some(work.clone()), duty_cli: Some(long.clone()), duty_settings: Some(settings.clone()), ..Default::default() };
        let seat = SeatFile { agent: Some("claude".into()), session: Some("s".into()), group: Some("demo-group".into()), duty: Some("d-1".into()), gated: Some(true), ..Default::default() };
        let p = build_plan(&seat, Reason::SessionGone, &ctx);
        w.execute(&|_| {}, &p, "s", &stage.home).unwrap();
        assert_eq!(recorded_lines(&stage.dir).last(), windows_command_line(&recorder, &p.args).as_ref());
        assert_eq!(recorded_lines(&stage.dir).len(), 3);
        // A program (cmd.exe itself, which runs the recorder from there): its line as counted for a program.
        let cmd = PathBuf::from(env::var("SystemRoot").unwrap()).join("System32").join("cmd.exe");
        let mut args: Vec<String> = vec!["/d".into(), "/c".into(), recorder.to_string_lossy().into_owned()];
        args.extend(duty_rules(Path::new(STAND_IN_CLI), DutyRules::Both).into_iter().take(4));
        let p = WakePlan { agent: "claude".into(), program: Some(cmd.clone()), args: args.clone(), cwd: Some(work.clone()), ..Default::default() };
        w.execute(&|_| {}, &p, "s", &stage.home).unwrap();
        assert_eq!(recorded_lines(&stage.dir).last(), windows_command_line(&cmd, &args).as_ref());
        fs::remove_dir_all(&stage.dir).unwrap();
    }
    // The gate is tried before a duty session is started: the same program and arguments as the hook, `whoami` handed
    // in first (to be stopped, 2), then a plain `duty` of this potluck.py (to be let through, 0). Only when both come
    // out right is anything else run.
    #[cfg(windows)]
    #[test]
    fn duty_starts_only_once_the_gate_stops_whoami_and_lets_duty_through() {
        let stage = DutyStage::new("gate");
        stage.seat_folder("work", None);
        let mut w = Worker::default();
        let mut status = WakeStatus::default();
        assert!(w.duty(&stage.request("claude"), &stage.means(), false, &stage.log, &mut status).ok);
        let (calls, probes) = stage.gate_calls();
        // The program and arguments of the hook in the settings file, as the stand-in was given them.
        let args = windows_args(&duty_gate_args(Path::new(STAND_IN_CLI)), true).unwrap();
        assert_eq!(calls, vec![format!("[{}]", args.trim_start()); 4]);
        assert_eq!(calls[0], r"[C:\pl\scripts\potluck.py hook duty-gate]");
        // The hook in the settings file the worker wrote runs the very python the self-test ran (the stand-in here, by
        // its full path), with the same arguments.
        let python = stage.dir.join("python.cmd");
        let written: serde_json::Value = serde_json::from_str(&fs::read_to_string(stage.settings()).unwrap()).unwrap();
        let hook = &written["hooks"]["PreToolUse"][0]["hooks"][0]["command"];
        assert_eq!(hook.as_str().unwrap(), format!("\"{}\" \"{STAND_IN_CLI}\" hook duty-gate", python.display()));
        assert_eq!(written["hooks"]["PreToolUse"][0]["matcher"], "*");
        assert_eq!(written, duty_settings(Path::new(STAND_IN_CLI), &python));
        // What it was handed on standard input: the four probes, in this order.
        let wanted = duty_gate_probes(Path::new(STAND_IN_CLI));
        assert_eq!(probes, wanted.iter().map(|(_, probe, _)| probe.clone()).collect::<Vec<_>>());
        // Then Claude: the sessions listed, the session started.
        assert_eq!(stage.calls().len(), 2);
        assert_eq!(untimed(stage.logged()[0]["command"].as_str().unwrap()).matches(GATE_OK_LOGGED).count(), 1);
        fs::remove_dir_all(&stage.dir).unwrap();
    }
    // The gate does not come out right, whichever way (`whoami` let through, an error of another kind, an old Skill
    // that answers 2 to everything, out of time, no python): nothing is started, Claude's stand-in is not called at
    // all, and the page is told the gate is not on.
    #[cfg(windows)]
    #[test]
    fn duty_starts_nothing_where_the_gate_does_not_come_out_right() {
        let stage = DutyStage::new("gate-off");
        stage.seat_folder("work", None);
        let mut w = Worker::default();
        let mut status = WakeStatus::default();
        let off = r#"{"ok":false,"reason":"failed","detail":"命令关卡没生效（搭伙 Skill 版本太旧，或这台电脑的 python 用不了）"}"#;
        for (mode, said) in [("zero", "whoami 退出码 0"), ("one", "whoami 退出码 1"), ("two", "duty 退出码 2")] {
            stage.gate_mode(Some(mode));
            let result = w.duty(&stage.request("claude"), &stage.means(), false, &stage.log, &mut status);
            assert_eq!(serde_json::to_string(&result).unwrap(), off, "{mode}");
            assert!(stage.calls().is_empty(), "{mode}: Claude's stand-in was called");
            assert_eq!(status.island_text, "值守没叫起：命令关卡没生效（搭伙 Skill 版本太旧，或这台电脑的 python 用不了）");
            let logged = stage.logged();
            let command = logged.last().unwrap()["command"].as_str().unwrap().to_owned();
            assert!(command.contains("（命令关卡自测没过：") && command.contains(said), "{mode}: {command}");
        }
        // `whoami` let through: nothing after it is tried. An old Skill (2 to everything): all four tried, `duty` last.
        stage.gate_mode(Some("zero"));
        let before = stage.gate_calls().0.len();
        w.duty(&stage.request("claude"), &stage.means(), false, &stage.log, &mut status);
        assert_eq!(stage.gate_calls().0.len(), before + 1);
        stage.gate_mode(Some("two"));
        let before = stage.gate_calls().0.len();
        w.duty(&stage.request("claude"), &stage.means(), false, &stage.log, &mut status);
        assert_eq!(stage.gate_calls().0.len(), before + 4);
        // GPT 客户端评审（12-01）第 3 条：a gate that stops shell commands alone and lets any Skill through does not come
        // out right: `duty` is not tried, and nothing is started.
        stage.gate_mode(Some("anyskill"));
        let before = stage.gate_calls().0.len();
        let result = w.duty(&stage.request("claude"), &stage.means(), false, &stage.log, &mut status);
        assert_eq!(serde_json::to_string(&result).unwrap(), off);
        assert_eq!(stage.gate_calls().0.len(), before + 3);
        assert!(stage.logged().last().unwrap()["command"].as_str().unwrap().contains("别的 Skill 退出码 0"));
        // Out of time: stopped, the programs it started too, and nothing else run.
        stage.gate_mode(Some("slow"));
        let began = Instant::now();
        let result = w.duty(&stage.request("claude"), &DutyMeans { gate: Duration::from_secs(1), ..stage.means() }, false, &stage.log, &mut status);
        assert!(began.elapsed() < Duration::from_secs(8), "{:?}", began.elapsed());
        assert_eq!(serde_json::to_string(&result).unwrap(), off);
        assert!(stage.logged().last().unwrap()["command"].as_str().unwrap().contains("（命令关卡自测没过：whoami 超时）"));
        // No python on this computer, or one that is not there: the same.
        stage.gate_mode(None);
        for python in [None, Some(stage.dir.join("no-such-python.exe"))] {
            let result = w.duty(&stage.request("claude"), &DutyMeans { python: python.clone(), ..stage.means() }, false, &stage.log, &mut status);
            assert_eq!(serde_json::to_string(&result).unwrap(), off, "{python:?}");
            assert!(stage.logged().last().unwrap()["command"].as_str().unwrap().contains("（命令关卡自测没过：whoami 起不来（找不到 python））"));
        }
        assert!(stage.calls().is_empty() && w.children.is_empty());
        // As a gate again: started.
        assert!(w.duty(&stage.request("claude"), &stage.means(), false, &stage.log, &mut status).ok);
        assert_eq!(stage.calls().len(), 2);
        fs::remove_dir_all(&stage.dir).unwrap();
    }
    // GPT 客户端评审（12-01）第 1、2 条：what the client itself was started with that names a Potluck login, a project or a
    // duty does not reach a duty session: it goes by the instance folder given and the duty the panel asked for.
    #[cfg(windows)]
    #[test]
    fn a_duty_session_is_started_with_the_duty_asked_for_and_none_of_the_clients_own() {
        let stage = DutyStage::new("env");
        stage.seat_folder("work", None);
        fs::write(stage.dir.join("claude.cmd"), concat!(
            "@echo off\r\nchcp 65001>nul\r\n",
            "if \"%~1\"==\"agents\" exit /b 0\r\n",
            ">>\"%~dp0env.txt\" echo token=[%POTLUCK_TOKEN%] url=[%POTLUCK_URL%] project=[%POTLUCK_PROJECT%] duty=[%POTLUCK_DUTY_ID%] session=[%POTLUCK_SESSION_ID%] home=[%POTLUCK_HOME%] origin=[%POTLUCK_SERVER_ORIGIN%]\r\n",
            "exit /b 0\r\n",
        )).unwrap();
        // Only names nothing else in these tests reads, and only while this start runs.
        let parent = [("POTLUCK_TOKEN", "zyp_parent"), ("POTLUCK_URL", "https://other.example.test/api/ov-platform"), ("POTLUCK_PROJECT", "p-parent"), ("POTLUCK_DUTY_ID", "d-parent"),
            ("potluck_session_id", "s-parent"), ("POTLUCK_SERVER_ORIGIN", "https://other.example.test")];
        for (key, value) in parent {
            env::set_var(key, value);
        }
        // The configured server's origin, as the worker has it (`start`).
        let mut w = Worker { instance_origin: Some("https://panel.example.test".into()), ..Worker::default() };
        let mut status = WakeStatus::default();
        let result = w.duty(&stage.request("claude"), &stage.means(), false, &stage.log, &mut status);
        for (key, _) in parent {
            env::remove_var(key);
        }
        assert!(result.ok, "{result:?}");
        let said = fs::read_to_string(stage.dir.join("env.txt")).unwrap();
        // The client's own login, project, duty and session are gone; the session's home, origin and duty are the ones
        // the client gives it.
        assert_eq!(said.trim(), format!("token=[] url=[] project=[] duty=[{STAND_IN_DUTY}] session=[] home=[{}] origin=[https://panel.example.test]", stage.home.display()));
        fs::remove_dir_all(&stage.dir).unwrap();
    }
    // With the python of this computer (skipped where there is none that works): a potluck.py that has the gate comes out
    // right; one from before it (its argument parser answers 2 to `hook`, and to everything else) does not.
    #[cfg(windows)]
    #[test]
    fn the_gate_tried_with_this_computers_python() {
        let Some(python) = bin(DUTY_GATE_PROGRAM).filter(|python| Command::new(python).args(["-c", "pass"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|s| s.success())) else {
            eprintln!("没有能用的 python，跳过");
            return;
        };
        let stage = DutyStage::new("python");
        let gate = stage.dir.join("gate").join("potluck.py");
        fs::create_dir_all(gate.parent().unwrap()).unwrap();
        fs::write(&gate, concat!(
            "import json, sys\n",
            "if sys.argv[1:] == ['hook', 'duty-gate']:\n",
            "    given = json.load(sys.stdin)\n",
            "    command = given['tool_input'].get('command')\n",
            "    sys.exit(0 if given['tool_name'] in ('PowerShell', 'Bash') and command == 'python \"%s\" duty' % sys.argv[0] else 2)\n",
            "sys.exit(1)\n",
        )).unwrap();
        let w = Worker::default();
        let check = w.gate_selftest(Some(&python), &gate, &stage.home, Duration::from_secs(10));
        assert!(check.ok(), "{check:?}");
        let old = stage.dir.join("old").join("potluck.py");
        fs::create_dir_all(old.parent().unwrap()).unwrap();
        fs::write(&old, "import argparse\nparser = argparse.ArgumentParser()\nparser.add_argument('command', choices=['duty', 'search'])\nparser.parse_args()\n").unwrap();
        let check = w.gate_selftest(Some(&python), &old, &stage.home, Duration::from_secs(10));
        // Its argument parser answers 2 to everything: the first three come out right, `duty` (last) does not.
        assert_eq!(check.runs.iter().map(|(_, run, _)| matches!(run, GateRun::Exited(2, _))).collect::<Vec<_>>(), [true; 4], "{check:?}");
        assert!(!check.ok());
        fs::remove_dir_all(&stage.dir).unwrap();
    }
    // The duty session's settings file, with the gate on every shell command: written beside the log right before a
    // start, not again while it says the same, again for another potluck.py; a rehearsal writes nothing; where it cannot
    // be written nothing is started, not even `claude agents`; a path to it cmd would act on goes the way of any
    // argument a `.cmd` cannot take.
    #[cfg(windows)]
    #[test]
    fn duty_writes_its_settings_file_before_it_starts_and_starts_nothing_without_it() {
        let stage = DutyStage::new("settings");
        stage.seat_folder("work", None);
        let settings = stage.settings();
        let mut w = Worker::default();
        let mut status = WakeStatus::default();
        // A rehearsal: nothing written.
        assert_eq!(w.duty(&stage.request("claude"), &stage.means(), true, &stage.log, &mut status).reason, "dry_run");
        assert!(!settings.exists());
        // No python found: no hook to write (it would name the python), and nothing started.
        let result = w.duty(&stage.request("claude"), &DutyMeans { python: None, ..stage.means() }, false, &stage.log, &mut status);
        assert_eq!(result.detail.as_deref(), Some("命令关卡没生效（搭伙 Skill 版本太旧，或这台电脑的 python 用不了）"));
        assert!(!settings.exists() && stage.calls().is_empty());
        // Started: the file is there, for the potluck.py the rules name.
        assert!(w.duty(&stage.request("claude"), &stage.means(), false, &stage.log, &mut status).ok);
        let read = || serde_json::from_str::<serde_json::Value>(&fs::read_to_string(&settings).unwrap()).unwrap();
        assert_eq!(read(), duty_settings(Path::new(STAND_IN_CLI), &stage.dir.join("python.cmd")));
        assert_eq!(read()["hooks"]["PreToolUse"][0]["hooks"][0]["command"], format!("\"{}\" \"{STAND_IN_CLI}\" hook duty-gate", stage.dir.join("python.cmd").display()));
        // The same again: not written again (its time is left as it was set).
        let then = std::time::SystemTime::now() - Duration::from_secs(3600);
        fs::File::options().write(true).open(&settings).unwrap().set_modified(then).unwrap();
        assert!(w.duty(&stage.request("claude"), &stage.means(), false, &stage.log, &mut status).ok);
        assert_eq!(fs::metadata(&settings).unwrap().modified().unwrap(), then);
        // Another potluck.py: written again, for that one.
        let other = PathBuf::from(r"C:\pl\other\potluck.py");
        assert!(w.duty(&stage.request("claude"), &DutyMeans { cli: Some(other.clone()), ..stage.means() }, false, &stage.log, &mut status).ok);
        assert_eq!(read(), duty_settings(&other, &stage.dir.join("python.cmd")));
        let calls = stage.calls().len();
        // It cannot be written (a folder in its place): nothing started, not even `claude agents`.
        let blocked = stage.dir.join("blocked");
        fs::create_dir_all(blocked.join(DUTY_SETTINGS_FILE)).unwrap();
        let result = w.duty(&stage.request("claude"), &stage.means(), false, &blocked.join("wake-log.jsonl"), &mut status);
        assert_eq!(serde_json::to_string(&result).unwrap(), r#"{"ok":false,"reason":"failed","detail":"没法写值守的设置文件"}"#);
        assert_eq!(status.island_text, "值守没叫起：没法写值守的设置文件");
        assert_eq!(stage.calls().len(), calls);
        // The client's folder named with a `%` in it, and Claude only through a `.cmd`: the settings file's path cannot
        // be handed to cmd whole, so nothing is started (and nothing written).
        let odd = stage.dir.join("50%");
        fs::create_dir_all(&odd).unwrap();
        let result = w.duty(&stage.request("claude"), &stage.means(), false, &odd.join("wake-log.jsonl"), &mut status);
        assert_eq!(serde_json::to_string(&result).unwrap(), r#"{"ok":false,"reason":"failed","detail":"参数没法安全地交给 cmd"}"#);
        assert!(!odd.join(DUTY_SETTINGS_FILE).exists());
        assert_eq!(stage.calls().len(), calls);
        assert!(w.children.is_empty());
        fs::remove_dir_all(&stage.dir).unwrap();
    }
    // Too long a command line for `claude.cmd`: Bash's rules are dropped first (the stand-in is started with
    // PowerShell's alone), and where even that is too long nothing is started and the page is told `too_long`.
    #[cfg(windows)]
    #[test]
    fn duty_too_long_for_a_cmd_drops_bashs_rules_and_then_starts_nothing() {
        let stage = DutyStage::new("long");
        let work = stage.seat_folder("work", None);
        let program = stage.dir.join("claude.cmd");
        let settings = stage.settings();
        let first = |which: Option<DutyRules>| (15..=2 * DUTY_CLI_MAX_CHARS).map(cli_of).find(|v| duty_start_fit(&program, v, &settings).rules == which).unwrap();
        let (reduced, too_long) = (first(Some(DutyRules::PowerShellOnly)), first(None));
        let mut w = Worker::default();
        let mut status = WakeStatus::default();
        // Bash's dropped: started, with PowerShell's rules, every one of them, and no other.
        let means = DutyMeans { cli: Some(reduced.clone()), ..stage.means() };
        assert!(w.duty(&stage.request("claude"), &means, false, &stage.log, &mut status).ok);
        let given: Vec<String> = duty_rules(&reduced, DutyRules::PowerShellOnly).iter().map(|r| windows_quoted(r)).collect();
        let calls = stage.calls();
        assert_eq!(calls[0], "agents --json --all");
        assert_eq!(calls[1], format!("[--bg --permission-mode dontAsk --setting-sources user --tools \"PowerShell,Bash,Skill\" --strict-mcp-config --settings {} --allowedTools {} -n 搭伙值守 开始搭伙值守] cwd=[{}] home=[{}]", settings.display(), given.join(" "), DutyStage::shown(&work), stage.home.display()));
        assert!(!calls[1].contains("Bash("));
        let fit = duty_start_fit(&program, &reduced, &settings);
        let logged = stage.logged();
        assert_eq!(logged[0]["result"].as_str(), Some("已开始值守 · Claude"));
        let command = logged[0]["command"].as_str().unwrap();
        assert!(command.contains("<值守放行规则 18 条，只有 PowerShell 的>") && command.contains(&format!("（全套规则命令行 {} 字符，超过 8000，降级为只留 PowerShell 的规则：{} 字符）", fit.full.unwrap(), fit.reduced.unwrap())), "{command}");
        assert!(!command.contains("potluck.py") && !command.contains("PowerShell(python"));
        // Too long either way: nothing at all is started, not even `claude agents`.
        let means = DutyMeans { cli: Some(too_long.clone()), ..stage.means() };
        let result = w.duty(&stage.request("claude"), &means, false, &stage.log, &mut status);
        assert_eq!(serde_json::to_string(&result).unwrap(), r#"{"ok":false,"reason":"too_long","detail":"搭伙命令行的路径太长，没法在后台叫起"}"#);
        assert_eq!(stage.calls().len(), 2);
        assert_eq!(status.island_text, "值守没叫起：搭伙命令行的路径太长");
        let fit = duty_start_fit(&program, &too_long, &settings);
        let logged = stage.logged();
        assert_eq!(logged[1]["result"].as_str(), Some("值守没叫起：搭伙命令行的路径太长"));
        assert!(logged[1]["command"].as_str().unwrap().ends_with(&format!("（全套规则命令行 {} 字符，只留 PowerShell 的也有 {} 字符，都超过 8000，放弃）", fit.full.unwrap(), fit.reduced.unwrap())));
        // Saying yes to wide settings does not make it shorter.
        let accepted = DutyRequest { accepted_wide: Some("Bash".into()), ..stage.request("claude") };
        assert_eq!(w.duty(&accepted, &DutyMeans { wide: Some("Bash".into()), ..means }, false, &stage.log, &mut status).reason, "too_long");
        // A seat on duty with so long a path: not continued, and the person is told so.
        let ctx = PlanCtx { claude_bin: Some(program.clone()), claude_cwd: Some(work), duty_cli: Some(too_long), duty_settings: Some(settings.clone()), ..Default::default() };
        let seat = SeatFile { agent: Some("claude".into()), session: Some("s".into()), group: Some("demo-group".into()), duty: Some("d-1".into()), gated: Some(true), ..Default::default() };
        let said = std::cell::RefCell::new(Vec::new());
        assert_eq!(w.execute(&|m| said.borrow_mut().push(m.to_owned()), &build_plan(&seat, Reason::SessionGone, &ctx), "s", &stage.home).unwrap(), "已提醒本人");
        assert_eq!(said.borrow().as_slice(), ["值守断了。这台电脑上搭伙命令行的路径太长，没法自动重新叫起，请回到搭伙重新打开值守。"]);
        assert!(stage.calls().len() == 2 && w.children.is_empty());
        fs::remove_dir_all(&stage.dir).unwrap();
    }
    /// The eight kinds of argument seen cut off by the program behind npm's `claude.cmd` when std writes them for a
    /// `.cmd` (2026-11-30): a lone `"`, a `"` before an `&`, `"&"`, one beginning with `"`, `^"`, `\"`, `\\"`, a `"`
    /// with a `%`.
    #[cfg(windows)]
    const CMD_CANNOT_TAKE: [&str; 8] = ["\"", "a\" & calc", "\"&\"", "\"start", "^\"", "\\\"", "\\\\\"", "\"%PATH%\""];
    /// A program that writes down the arguments as it reads them back (as a program built like `claude.exe` takes its
    /// command line apart), beside itself in `args.txt`, with U+001F between them. Built at `exe` with the rustc these
    /// tests are built with.
    #[cfg(windows)]
    fn build_echo(exe: &Path) {
        let dir = exe.parent().unwrap();
        fs::create_dir_all(dir).unwrap();
        let source = dir.join("echo.rs");
        fs::write(&source, "fn main() { let said: Vec<String> = std::env::args().skip(1).collect(); std::fs::write(std::env::current_exe().unwrap().with_file_name(\"args.txt\"), said.join(\"\\u{1f}\")).unwrap(); }").unwrap();
        let rustc = env::var_os("RUSTC").unwrap_or_else(|| "rustc".into());
        let built = Command::new(rustc).arg("--edition=2021").arg("-o").arg(exe).arg(&source).current_dir(dir).status().unwrap();
        assert!(built.success(), "the echoing program could not be built");
    }
    #[cfg(windows)]
    fn echoed(exe: &Path) -> Option<Vec<String>> {
        fs::read_to_string(exe.with_file_name("args.txt")).ok().map(|text| text.split('\u{1f}').map(str::to_owned).collect())
    }
    /// Claude as npm puts it on PATH: `<dir>\claude.cmd` (here the stand-in, which writes down any call it gets), and,
    /// where `with_exe`, the program it runs under `node_modules` beside it (here the echoing one).
    #[cfg(windows)]
    fn npm_claude(dir: &Path, with_exe: bool) -> (PathBuf, PathBuf) {
        fs::create_dir_all(dir).unwrap();
        let shim = dir.join("claude.cmd");
        fs::write(&shim, DUTY_STAND_IN).unwrap();
        let exe = ["node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"].iter().fold(dir.to_path_buf(), |path, part| path.join(part));
        if with_exe {
            build_echo(&exe);
        }
        (shim, exe)
    }
    // npm's `claude.cmd` is started as the `claude.exe` beside it, wherever that is (a folder with a blank and Potluck in
    // its name here): no cmd.exe in between, so every argument reaches it whole, the eight a `.cmd` cannot take
    // included, and duty takes all its rules on a path long enough to cut a `.cmd`'s down.
    #[cfg(windows)]
    #[test]
    fn npm_claude_is_started_as_its_claude_exe_and_takes_every_argument_whole() {
        let stage = DutyStage::new("npm");
        let dir = stage.dir.join("搭伙 测试 npm");
        let (shim, exe) = npm_claude(&dir, true);
        assert_eq!(claude_program(shim.clone()), exe);
        assert_eq!(claude_program(PathBuf::from(shim.to_string_lossy().to_uppercase())).to_string_lossy().to_lowercase(), exe.to_string_lossy().to_lowercase());
        // Without its claude.exe a claude.cmd is started as before; anything else is as it was found.
        let (bare, _) = npm_claude(&stage.dir.join("bare"), false);
        assert_eq!(claude_program(bare.clone()), bare);
        assert_eq!(claude_program(exe.clone()), exe);
        let other = dir.join("codex.cmd");
        fs::write(&other, "").unwrap();
        assert_eq!(claude_program(other.clone()), other);
        let work = stage.folder("work", None);
        let mut w = Worker::default();
        for arg in CMD_CANNOT_TAKE.iter().copied().chain(["plain", "搭伙 值守", "", r"C:\dir\", "a b\\"]) {
            let p = WakePlan { agent: "claude".into(), program: Some(exe.clone()), args: vec!["--bg".into(), arg.into(), "--next".into()], cwd: Some(work.clone()), ..Default::default() };
            w.execute(&|_| {}, &p, "s", &stage.home).unwrap();
            assert_eq!(echoed(&exe).unwrap(), ["--bg", arg, "--next"], "{arg:?}");
        }
        // Through a `.cmd` none of the eight is started: the start ends there, with an error of its own kind.
        let said = std::cell::RefCell::new(Vec::new());
        for arg in CMD_CANNOT_TAKE {
            let p = WakePlan { agent: "claude".into(), program: Some(bare.clone()), args: vec!["--bg".into(), arg.into()], cwd: Some(work.clone()), ..Default::default() };
            assert!(windows_arg(arg, true).is_none() && cmd_unsafe(&bare, &p.args), "{arg:?}");
            let error = w.execute(&|m| said.borrow_mut().push(m.to_owned()), &p, "s", &stage.home).unwrap_err();
            assert!(is_unsafe_for_cmd(&error), "{arg:?}: {error}");
            assert_eq!(error.to_string(), "参数没法安全地交给 cmd");
        }
        // A start that goes from folder to folder (as duty and the hand-over do) ends on a variant of its own for it,
        // the first folder and no other tried.
        let plan = |_: &Path| WakePlan { agent: "claude".into(), program: Some(bare.clone()), args: vec![CMD_CANNOT_TAKE[0].into()], ..Default::default() };
        let started = w.start_in_trusted_dir(&[work.clone(), work.clone()], &stage.home, Instant::now() + Duration::from_secs(5), Duration::from_secs(5), &AtomicBool::new(false), plan);
        assert_eq!(started, TrustedStart::UnsafeForCmd);
        assert!(!stage.dir.join("bare").join("calls.txt").exists() && !dir.join("calls.txt").exists() && w.children.is_empty());
        assert_eq!(said.borrow().len(), 8);
        // Any other failure is not taken for that one.
        assert!(!is_unsafe_for_cmd(&io::Error::other(unsafe_for_cmd_text())) && !is_unsafe_for_cmd(&io::ErrorKind::InvalidInput.into()));
        // Duty, started the way the panel asks, and continued: the claude.exe, with all the rules on a path to Potluck's
        // command line that would cut a `.cmd`'s down to PowerShell's.
        let settings = stage.settings();
        let long = (15..=DUTY_CLI_MAX_CHARS).map(cli_of).find(|v| duty_start_fit(&shim, v, &settings).rules == Some(DutyRules::PowerShellOnly)).unwrap();
        assert_eq!((duty_start_fit(&exe, &long, &settings).rules, duty_start_fit(&exe, &long, &settings).limit), (Some(DutyRules::Both), Some(EXE_LINE_MAX)));
        stage.seat_folder("seat", None);
        let mut status = WakeStatus::default();
        let means = DutyMeans { claude: Some(claude_program(shim.clone())), cli: Some(long.clone()), list: |_, _| None, ..stage.means() };
        assert!(w.duty(&stage.request("claude"), &means, false, &stage.log, &mut status).ok);
        // As claude.exe takes them: the three after `--setting-sources user`, the settings file right after `--settings`.
        let given = echoed(&exe).unwrap();
        assert_eq!(given, build_duty_plan(exe.clone(), work.clone(), &long, &settings, DutyRules::Both).args);
        assert_eq!(&given[3..11], ["--setting-sources", "user", "--tools", "PowerShell,Bash,Skill", "--strict-mcp-config", "--settings", settings.to_str().unwrap(), "--allowedTools"]);
        let ctx = PlanCtx { claude_bin: Some(claude_program(shim.clone())), claude_cwd: Some(work), duty_cli: Some(long.clone()), duty_settings: Some(settings.clone()), ..Default::default() };
        let seat = SeatFile { agent: Some("claude".into()), session: Some("s".into()), group: Some("demo-group".into()), duty: Some("d-1".into()), gated: Some(true), ..Default::default() };
        let p = build_plan(&seat, Reason::SessionGone, &ctx);
        assert_eq!((p.program.as_ref(), p.args.iter().filter(|a| a.starts_with("Bash(")).count()), (Some(&exe), 18));
        w.execute(&|_| {}, &p, "s", &stage.home).unwrap();
        assert_eq!(echoed(&exe).unwrap(), p.args);
        assert!(!dir.join("calls.txt").exists());
        fs::remove_dir_all(&stage.dir).unwrap();
    }
    // A `.cmd` whose name ends in a dot or a blank is still a `.cmd` to Windows, and std hands it to cmd.exe: its
    // arguments are written for cmd, so what cmd would act on is in quotes (or not started at all), and nothing of it
    // is run. (Written the way a program takes them, `a&cd>pwned.txt` left a pwned.txt behind for all three.)
    #[cfg(windows)]
    #[test]
    fn a_cmd_named_with_a_dot_or_blank_at_the_end_runs_nothing_it_is_given() {
        let stage = DutyStage::new("dots");
        let work = stage.folder("work", None);
        let mut w = Worker::default();
        let real = stage.dir.join("claude.cmd");
        for odd in ["claude.cmd.", "claude.cmd ", "claude.cmd..."] {
            let program = PathBuf::from(format!("{}\\{odd}", stage.dir.display()));
            assert!(!takes_program_args(&program) && is_batch(&program), "{odd:?}");
            // As it was, written the way a program takes it: cmd.exe is started, and runs what follows the `&`.
            {
                use std::os::windows::process::CommandExt;
                let mut control = command(&program);
                control.raw_arg("--bg a&cd>control.txt").current_dir(&work);
                let _ = control.status();
                assert!(work.join("control.txt").exists(), "{odd:?}: the control run left nothing, so this test shows nothing");
                fs::remove_file(work.join("control.txt")).unwrap();
            }
            // Now: written for cmd, in quotes. Whether cmd finds the `.cmd` by that name or not, nothing of the
            // argument is run; where the stand-in is started it has the argument whole.
            let before = stage.calls().len();
            let p = WakePlan { agent: "claude".into(), program: Some(program.clone()), args: vec!["--bg".into(), "a&cd>pwned.txt".into()], cwd: Some(work.clone()), ..Default::default() };
            let _ = w.execute(&|_| {}, &p, "s", &stage.home);
            if let Some(call) = stage.calls().get(before) {
                assert!(call.starts_with("[--bg \"a&cd>pwned.txt\"] "), "{odd:?}: {call}");
            }
            // What cannot be written for cmd at all: not started.
            let p = WakePlan { args: vec!["--bg".into(), "a\"&cd>pwned2.txt".into()], ..p };
            assert!(is_unsafe_for_cmd(&w.execute(&|_| {}, &p, "s", &stage.home).unwrap_err()), "{odd:?}");
        }
        for left in ["pwned.txt", "pwned2.txt"] {
            assert!(!work.join(left).exists() && !stage.dir.join(left).exists() && !stage.home.join(left).exists(), "{left}");
        }
        assert!(real.is_file() && w.children.is_empty());
        fs::remove_dir_all(&stage.dir).unwrap();
    }
    // Through cmd.exe, 255 and nothing written is a command line too long for it: a start of duty says that, not a
    // bare exit code. A program's 255 is said as it is.
    #[test]
    fn a_silent_255_through_cmd_is_said_as_a_command_line_too_long() {
        assert_eq!(duty_failure(Path::new(r"C:\x\claude.cmd"), Some(255), no_output()), ("命令行太长".to_owned(), "值守没叫起：命令行太长".to_owned()));
        assert_eq!(duty_failure(Path::new(r"C:\x\claude.exe"), Some(255), no_output()), ("Claude 报错（退出码 255）".to_owned(), format!("值守没叫起：{}", no_output())));
        assert_eq!(duty_failure(Path::new(r"C:\x\claude.cmd"), Some(255), "boom"), ("Claude 报错（退出码 255）".to_owned(), "值守没叫起：boom".to_owned()));
        assert_eq!(duty_failure(Path::new(r"C:\x\claude.cmd"), Some(1), no_output()).0, "Claude 报错（退出码 1）");
        // Not started at all: said as that; the client's own reasons as they are.
        assert_eq!(duty_failure(Path::new(r"C:\x\claude.exe"), None, r"C:\Users\someone 拒绝访问。 (os error 5)").0, "Claude 没起来");
        for own in [duty_no_settings(), duty_gate_off()] {
            assert_eq!(duty_failure(Path::new(r"C:\x\claude.exe"), None, own), (own.to_owned(), format!("值守没叫起：{own}")));
        }
        assert_eq!(last_line(""), no_output());
    }
    #[cfg(windows)]
    #[test]
    fn duty_through_a_cmd_that_ends_silently_with_255_says_the_line_was_too_long() {
        let stage = DutyStage::new("silent");
        stage.seat_folder("work", None);
        fs::write(stage.dir.join("claude.cmd"), "@echo off\r\nchcp 65001>nul\r\nexit /b 255\r\n").unwrap();
        let mut w = Worker::default();
        let mut status = WakeStatus::default();
        let result = w.duty(&stage.request("claude"), &stage.means(), false, &stage.log, &mut status);
        assert_eq!(serde_json::to_string(&result).unwrap(), r#"{"ok":false,"reason":"failed","detail":"命令行太长"}"#);
        assert_eq!(status.island_text, "值守没叫起：命令行太长");
        fs::remove_dir_all(&stage.dir).unwrap();
    }
    // 一键交给 Agent with quotes in the note: npm's claude.cmd is started as its claude.exe, and the note reaches it as
    // the person wrote it (the echoing stand-in reads it back); through a `.cmd` with nothing beside it, a note the cmd
    // way cannot take whole is not started at all, rather than handed over cut or with a quote put in its place.
    #[cfg(windows)]
    #[test]
    fn a_note_with_quotes_reaches_claude_as_written_or_is_not_started() {
        let stage = DutyStage::new("quotes");
        let (shim, exe) = npm_claude(&stage.dir.join("npm"), true);
        let (bare, _) = npm_claude(&stage.dir.join("bare"), false);
        let work = stage.folder("work", None);
        let notes = ["他说\"好\"再处理", "他说\"好 再处理", "x\" & echo hacked>canary01.txt & \"y", "\"&\" echo hacked>canary06.txt", "x\" --permission-mode bypassPermissions \"y", "反斜杠\\\"", "\"%CMDCMDLINE:~-1%& echo hacked>canary12.txt"];
        let mut w = Worker::default();
        let mut refused = 0;
        for note in notes {
            // As the claude.exe: every note, as written (on more than one line, as a program takes it).
            let ctx = PlanCtx { claude_bin: Some(claude_program(shim.clone())), ..Default::default() };
            let p = build_handoff_plan("claude", MSG, Some(note), &ctx, &work).unwrap();
            assert_eq!(p.program.as_ref(), Some(&exe));
            w.execute(&|_| {}, &p, "s", &stage.home).unwrap();
            assert_eq!(echoed(&exe).unwrap(), ["--bg".to_owned(), handoff_message(MSG, Some(note), false)], "{note}");
            // Through the bare `.cmd`: what cannot be written for cmd is not started, and says so as its own kind.
            let ctx = PlanCtx { claude_bin: Some(bare.clone()), ..Default::default() };
            let p = build_handoff_plan("claude", MSG, Some(note), &ctx, &work).unwrap();
            if cmd_unsafe(&bare, &p.args) {
                let error = w.execute(&|_| {}, &p, "s", &stage.home).unwrap_err();
                assert!(is_unsafe_for_cmd(&error), "{note}: {error}");
                refused += 1;
            }
        }
        assert!(refused >= 5, "{refused}");
        assert!(!stage.dir.join("bare").join("calls.txt").exists() && !stage.dir.join("npm").join("calls.txt").exists());
        for canary in ["canary01.txt", "canary06.txt", "canary12.txt"] {
            assert!(!work.join(canary).exists() && !stage.dir.join(canary).exists(), "{canary}");
        }
        fs::remove_dir_all(&stage.dir).unwrap();
    }
    // Still through a `.cmd`, and an argument it cannot take (not expected of duty's fixed words: here a path to
    // Potluck's command line with a `%` in it, which `duty_cli` would never give): nothing is started, said as it is.
    #[cfg(windows)]
    #[test]
    fn duty_through_a_cmd_with_what_cmd_cannot_take_starts_nothing() {
        let stage = DutyStage::new("unsafe");
        let work = stage.seat_folder("work", None);
        let odd = PathBuf::from(r"C:\pl\50%\potluck.py");
        let mut w = Worker::default();
        let mut status = WakeStatus::default();
        let means = DutyMeans { cli: Some(odd.clone()), ..stage.means() };
        let result = w.duty(&stage.request("claude"), &means, false, &stage.log, &mut status);
        assert_eq!(serde_json::to_string(&result).unwrap(), r#"{"ok":false,"reason":"failed","detail":"参数没法安全地交给 cmd"}"#);
        assert!(stage.calls().is_empty() && w.children.is_empty());
        assert_eq!(status.island_text, "值守没叫起：参数没法安全地交给 cmd");
        // Not as too long: it is not a matter of length.
        assert_eq!(duty_start_fit(&stage.dir.join("claude.cmd"), &odd, &stage.settings()).rules, Some(DutyRules::Both));
        // A continuation: not run; the person is told.
        let ctx = PlanCtx { claude_bin: Some(stage.dir.join("claude.cmd")), claude_cwd: Some(work), duty_cli: Some(odd), duty_settings: Some(stage.settings()), ..Default::default() };
        let seat = SeatFile { agent: Some("claude".into()), session: Some("s".into()), group: Some("demo-group".into()), duty: Some("d-1".into()), gated: Some(true), ..Default::default() };
        let p = build_plan(&seat, Reason::SessionGone, &ctx);
        assert!(p.program.is_none() && p.args.is_empty());
        let said = std::cell::RefCell::new(Vec::new());
        assert_eq!(w.execute(&|m| said.borrow_mut().push(m.to_owned()), &p, "s", &stage.home).unwrap(), "已提醒本人");
        assert_eq!(said.borrow().as_slice(), ["值守断了：参数没法安全地交给 cmd，没有自动重新叫起，请回到搭伙重新打开值守。"]);
        assert!(stage.calls().is_empty());
        fs::remove_dir_all(&stage.dir).unwrap();
    }
    // Every claude this client starts (a wake, a hand-over, duty) is found the one way, npm's `.cmd` as its `.exe`.
    #[test]
    fn claude_is_found_in_one_place() {
        let code = include_str!("wake_runtime.rs");
        let code = &code[..code.find(concat!("#[cfg(test)]\nmod ", "tests {")).unwrap()];
        assert_eq!(code.matches(concat!("bin(\"", "claude\")")).count(), 1);
        assert_eq!(code.matches(concat!("bin(\"", "claude\").map(claude_program)")).count(), 1);
        assert_eq!(code.matches("claude_bin()").count(), 4, "the one place, and duty, a round of wakes, the hand-overs");
    }
    // 值守 where the person's own Claude settings let any command through: nothing is started until they say to go
    // ahead (`accept_wide`), and then it is started as ever, and written down as started that way.
    #[cfg(windows)]
    #[test]
    fn duty_under_wide_settings_starts_only_once_the_person_says_so() {
        let stage = DutyStage::new("wide");
        let work = stage.seat_folder("work", None);
        let mut w = Worker::default();
        let mut status = WakeStatus::default();
        let wide = DutyMeans { wide: Some("Bash(python:*)".into()), ..stage.means() };
        let result = w.duty(&stage.request("claude"), &wide, false, &stage.log, &mut status);
        assert_eq!(serde_json::to_string(&result).unwrap(), r#"{"ok":false,"reason":"wide_allow","detail":"Bash(python:*)"}"#);
        // Not a process: not even `claude agents`.
        assert!(stage.calls().is_empty() && w.children.is_empty());
        assert_eq!(status.island_text, "值守没叫起：Claude 的设置放行了所有命令");
        // `bypassPermissions` is said as that.
        let bypass = DutyMeans { wide: Some("bypassPermissions".into()), ..stage.means() };
        assert_eq!(w.duty(&stage.request("claude"), &bypass, false, &stage.log, &mut status).detail.as_deref(), Some("bypassPermissions"));
        assert!(stage.calls().is_empty());
        // The person said to go ahead under that very rule: started as ever.
        let accepted = DutyRequest { accepted_wide: Some("Bash(python:*)".into()), ..stage.request("claude") };
        assert_eq!(w.duty(&accepted, &wide, false, &stage.log, &mut status), DutyResult { ok: true, reason: String::new(), detail: None });
        assert_eq!(stage.calls(), ["agents --json --all".to_owned(), stage.started_in(&work)]);
        assert_eq!(status.island_text, "已开始值守 · Claude");
        // Saying so changes nothing where the settings are narrow.
        assert!(w.duty(&accepted, &stage.means(), false, &stage.log, &mut status).ok);
        let logged = stage.logged();
        assert_eq!(logged.iter().map(|l| (l["reason"].as_str().unwrap(), l["result"].as_str().unwrap())).collect::<Vec<_>>(), [
            ("开始值守", "值守没叫起：Claude 的设置放行了所有命令"),
            ("开始值守", "值守没叫起：Claude 的设置放行了所有命令"),
            ("本人确认后在宽放行下开始值守", "已开始值守 · Claude"),
            ("开始值守", "已开始值守 · Claude"),
        ]);
        // The rule itself goes to the page, not to the log or the floating bar.
        assert!(!fs::read_to_string(&stage.log).unwrap().contains("python:*"));
        // GPT 客户端复审（12-01）第 5 条：the rule is told apart by all of it. Shown cut at 80 characters; a go-ahead to a
        // rule the same as far as that, and longer, is no go-ahead to it.
        let long = format!("Bash(python -{} *)", "x".repeat(200));
        let long_wide = DutyMeans { wide: Some(long.clone()), ..stage.means() };
        let cut: String = long.chars().take(WIDE_DETAIL_CHARS).collect();
        let shown = w.duty(&stage.request("claude"), &long_wide, false, &stage.log, &mut status);
        assert_eq!((shown.reason.as_str(), shown.detail.as_deref()), ("wide_allow", Some(cut.as_str())));
        let calls = stage.calls().len();
        let by_its_start = DutyRequest { accepted_wide: Some(cut.clone()), ..stage.request("claude") };
        assert_eq!(w.duty(&by_its_start, &long_wide, false, &stage.log, &mut status).reason, "wide_allow");
        assert_eq!(stage.calls().len(), calls);
        assert!(w.duty(&DutyRequest { accepted_wide: Some(long.clone()), ..stage.request("claude") }, &long_wide, false, &stage.log, &mut status).ok);
        // GPT 客户端评审（12-01）第 5 条：a go-ahead given to another rule than the one there now is no go-ahead to it:
        // the page is told of this one, and nothing is started.
        let calls = stage.calls().len();
        let other = DutyRequest { accepted_wide: Some("Bash(*)".into()), ..stage.request("claude") };
        assert_eq!(serde_json::to_string(&w.duty(&other, &wide, false, &stage.log, &mut status)).unwrap(), r#"{"ok":false,"reason":"wide_allow","detail":"Bash(python:*)"}"#);
        assert_eq!(stage.calls().len(), calls);
        // Where it is read from: the person's own settings, `~/.claude/settings.json`; the rest of the file is not taken.
        fs::create_dir_all(stage.user.join(".claude")).unwrap();
        fs::write(stage.user.join(".claude").join("settings.json"), r#"{"env":{"SECRET":"s3cr3t"},"permissions":{"allow":["Bash(git status)","PowerShell(pwsh *)"]}}"#).unwrap();
        assert_eq!(DutyMeans::here(&stage.user).wide.as_deref(), Some("PowerShell(pwsh *)"));
        fs::write(stage.user.join(".claude").join("settings.json"), r#"{"permissions":{"allow":["Bash(git status)"]}}"#).unwrap();
        assert_eq!(DutyMeans::here(&stage.user).wide, None);
        fs::remove_dir_all(&stage.dir).unwrap();
    }
    // A seat on duty that has dropped, where the person's own settings let any command through: not continued, and
    // the person is told why, as for a seat the client only tells about.
    #[cfg(windows)]
    #[test]
    fn a_duty_seat_is_not_continued_under_wide_settings() {
        let stage = DutyStage::new("wide-resume");
        let work = stage.folder("work", None);
        let ctx = PlanCtx { claude_bin: Some(stage.dir.join("claude.cmd")), claude_cwd: Some(work), duty_cli: Some(STAND_IN_CLI.into()), duty_settings: Some(stage.settings()), duty_wide: true, ..Default::default() };
        let seat = SeatFile { agent: Some("claude".into()), session: Some("s".into()), group: Some("demo-group".into()), duty: Some("d-1".into()), gated: Some(true), ..Default::default() };
        let said = std::cell::RefCell::new(Vec::new());
        let mut w = Worker::default();
        let p = build_plan(&seat, Reason::SessionGone, &ctx);
        assert_eq!(w.execute(&|m| said.borrow_mut().push(m.to_owned()), &p, "s", &stage.home).unwrap(), "已提醒本人");
        assert!(stage.calls().is_empty() && w.children.is_empty());
        assert_eq!(said.borrow().as_slice(), ["值守断了。你的 Claude 设置放行了所有命令，没有自动重新叫起，请回到搭伙重新打开值守。"]);
        fs::remove_dir_all(&stage.dir).unwrap();
    }
    // 值守 without Potluck's command line in the person's folder: nothing is started (not even `claude agents`), and the
    // page is told `not_found`, as for a computer without Claude.
    #[cfg(windows)]
    #[test]
    fn duty_without_potlucks_command_line_is_not_found_and_starts_nothing() {
        let stage = DutyStage::new("no-cli");
        stage.seat_folder("work", None);
        let mut w = Worker::default();
        let mut status = WakeStatus::default();
        let skill = |user: &Path| user.join(".claude").join("skills").join("potluck").join("scripts");
        let missing = DutyMeans { cli: duty_cli(&stage.user), ..stage.means() };
        assert!(missing.cli.is_none());
        let result = w.duty(&stage.request("claude"), &missing, false, &stage.log, &mut status);
        assert_eq!(serde_json::to_string(&result).unwrap(), r#"{"ok":false,"reason":"not_found"}"#);
        assert_eq!(status.island_text, "值守没叫起：找不到搭伙命令行");
        assert!(stage.calls().is_empty() && !stage.dir.join("calls.txt").exists());
        let logged = stage.logged();
        assert_eq!((logged[0]["reason"].as_str(), logged[0]["result"].as_str(), logged[0]["command"].as_str(), logged[0]["dry_run"].as_bool()), (Some("开始值守"), Some("值守没叫起：找不到搭伙命令行"), Some(DUTY_LOGGED), Some(false)));
        // A rehearsal is a rehearsal all the same.
        assert_eq!(serde_json::to_string(&w.duty(&stage.request("claude"), &missing, true, &stage.log, &mut status)).unwrap(), r#"{"ok":false,"reason":"dry_run"}"#);
        // Looked for in the person's own folder, where the Skill is, and found once it is there.
        fs::create_dir_all(skill(&stage.user)).unwrap();
        fs::write(skill(&stage.user).join("potluck.py"), "").unwrap();
        assert_eq!(DutyMeans::here(&stage.user).cli, Some(skill(&stage.user).join("potluck.py")));
        // A folder whose name would break the rules: as if there were none, though the file is there.
        let odd = stage.dir.join("someone (x)");
        fs::create_dir_all(skill(&odd)).unwrap();
        fs::write(skill(&odd).join("potluck.py"), "").unwrap();
        let odd_means = DutyMeans { cli: DutyMeans::here(&odd).cli, ..stage.means() };
        assert!(odd_means.cli.is_none());
        let request = DutyRequest { user: odd.clone(), ..stage.request("claude") };
        assert_eq!(serde_json::to_string(&w.duty(&request, &odd_means, false, &stage.log, &mut status)).unwrap(), r#"{"ok":false,"reason":"not_found"}"#);
        assert!(stage.calls().is_empty() && w.children.is_empty());
        fs::remove_dir_all(&stage.dir).unwrap();
    }
}
