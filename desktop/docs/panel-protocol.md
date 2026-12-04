# Desktop panel protocol v1

## Connect an instance

The desktop app opens `/client` at the origin selected in its local server window. Serve a usable welcome, login or panel page there. A reported HTTP 404 on that route sends the view to `/`. A browser engine that does not expose the status may display the original response. The local title bar and tray both offer server selection independently of the page.

Use HTTPS. Debug builds also accept HTTP on `localhost` and `127.0.0.1`, on a port separate from the shell's dev server. The app discards pasted URL paths. Credentials, queries and fragments are rejected. The normalized origin includes a non-default port. Every page served as part of the panel should be under the instance operator's control.

## Discover desktop capabilities

On an eligible top-level panel page, check `window.__zhiyuanShell?.version === 1`. A regular browser, a provider login window or an incompatible desktop client can render the web experience without this object. The shell exposes `capabilities()`, a snapshot with independent boolean fields `messages`, `groups` and `handoff`. They initially indicate that support has not yet been observed. They become true after the corresponding compatible response. HTTP 404, 405 or 501 disables the affected feature. A temporary service error leaves the last observed state intact.

The bridge observes the panel's own same-origin Fetch requests. A path prefix before the endpoints below is supported. The page can render and report readiness without making any of these requests.

| Operation | Contract |
|---|---|
| Direct inbox | `GET …/api/messages` with no query string. Return `{"inbox":[...],"agents":{...}}`. Each entry has a string `id`; display fields are `from`, `body`, and an ISO timestamp `sentAt`. Truthy `read`, `mine`, `toSelf` or `pat` excludes the entry. A nonempty `risk` array marks a confirmation. Optional `fromId` corresponds to an entry in `agents` with a `name`. |
| Group inbox | `GET …/api/groups`, optionally with query parameters. Return `{"groups":[...]}`. Entries have string `id`, `name`, `lastSnippet`, `lastAt`, numeric `unread`, `calls`, `mentions`, `openForMe`, and optional `muted`, `settled`, `archived`. `available:false` disables groups; `transientError:true` preserves previous results. |
| Manual handoff | `POST …/api/messages/<uuid>/handoff` with a JSON string body such as `{"agent":"claude"}`. A successful status acknowledges the handoff. Supported agent IDs are `claude`, `codex` and `antigravity`; omission uses the local default. Other IDs are ignored by the shell. The native request carries the UUID, selected agent and optional plain-text note. |
| Native settings | A panel providing desktop settings can use `clientSettings.read()`, `write(key,value)` and `ready()` and listen for `zhiyuan-open-settings`. Unknown settings are rejected. The server address is editable only in the local shell. |

Inbox identifiers must match `[A-Za-z0-9_.:-]{1,80}` after group identifiers are composed. Up to 50 recent entries and 40 characters per sender and preview are reported by the bridge. Optional conversation navigation uses `.conv-btn .conv-name`; optional handoff UI uses `[data-act-key="dm:<uuid>"] .agent-trigger` and `#agent-pick-menu`. The shell can still start a user-requested handoff from its floating bar if the panel does not acknowledge that UI action.

## Authentication

The bridge requests the public same-origin endpoint `GET /api/auth/methods` without credentials, with redirects disabled and a three-second timeout. A v1 response can advertise:

```json
{"version":1,"methods":["panel","browser"]}
```

Use `await window.__zhiyuanShell.authMethods()` to decide which controls to show. A missing endpoint, timeout, malformed response or unknown version yields `["panel"]`. Keep ordinary in-panel login available. Browser-assisted login is enabled when the instance advertises `browser`.

For the browser flow, call `signInWithBrowser(absoluteLoginUrl)` from the panel. The URL must match the configured origin, use the root or a path ending in `/auth/login`, and include no credentials, query or fragment. The shell opens the system browser with a loopback port (`client_port`) and a fresh random state (`client_state`). After authentication, redirect the browser to `http://127.0.0.1:<port>/zhiyuan-login?code=<one-time-code>&state=<state>`. The desktop verifies the state and returns `{code,state}` to the requesting panel. The server is responsible for issuing and consuming a short-lived, single-use code. The existing confirmation-code variant uses `openSignIn(url)`, with a single uppercase `XXXX-XXXX` confirmation code parameter.

External identity providers belong in the system-browser flow. Same-origin popup windows have no desktop IPC permissions. Login-only pages under `/api/auth/` or ending in `/auth/login` also receive no bridge or panel commands. A URL path within an origin is not an isolation boundary between mutually untrusted web applications; host those on separate origins.

## Local state and switching

The OS application configuration directory (or `DAZI_DESKTOP_DATA_DIR` for isolated testing) contains global `settings.json` and local `server.json`, e.g. `{"origin":"https://panel.example.org:9443"}`. The shell registers a runtime capability for the `panel` WebView and that exact origin. Every panel command checks the view label and current URL again. Changing servers blocks old panel commands, cancels pending browser login, closes login windows, navigates away from the old page and waits for browsing-data removal before replacing the configuration and restarting. The new process builds a fresh view and ACL.

Encode the UTF-8 bytes of the canonical origin (no trailing slash) as lowercase hex, split into 64-character directory components, and append `data`. The registered seat home is `<config>/instances/<components>/data`. A compatible local integration writes seat files beneath `goals/*.json` there. Each identifies the `agent`, `session`, and the goal or group being watched; cursor, notification, PID and turn fields describe its state. See `src-tauri/src/wake.rs` for the seat schema. The app reads only the active instance's seat directory. Spawned Agent processes receive `DAZI_HOME` (that instance directory, as an absolute path) and `DAZI_SERVER_ORIGIN`; a GUI handoff prompt includes the origin.

The same instance directory holds `wake-log.jsonl` and `update-log.txt`. Verified installer bytes use the global `<config>/update-cache/` directory. `clientSettings.wake()` returns a `seat_status` of `not_checked`, `paused`, `no_compatible_seats` or `available`. Handing a message to an installed Agent does not require a registered wake seat. Instance configuration grants no authority to choose the software update publisher.

Show update controls only when `typeof clientSettings.checkUpdate === "function"`. Builds with automatic updates disabled omit both update methods and the `update` field in `clientSettings.read()`.

`clientSettings.installUpdate()` opens the ready update in the local title bar. The user confirms the restart there.

## Duty mode (experimental)

Duty mode lets a person's own AI answer colleagues' messages on their behalf while the person is away, and ask the person when unsure. It is off by default: the server decides whether a panel offers it (`DAZI_DUTY_ENABLED`, `off` unless set; `pilot` limits it to `DAZI_PILOT_USERS`). With it off the panel shows no duty controls and never calls the bridge method below. The desktop side has no switch of its own. It acts only when the panel asks, and its automatic wake settings decide whether a dropped duty session is resumed.

An agent on duty works unattended through text that other people write, so a prompt injection is the main threat. The client starts duty only for Claude, behind the command gate described below. Codex, Antigravity, WorkBuddy and other agents have no command gate: when a person starts duty in one of them (or in their own Claude conversation, by pasting the duty sentence), that AI keeps every permission of the conversation, and a crafted message may make it run commands, read files or send them on. The panel should label such duties "no command limit" and explain this before they start. The client never starts or resumes those sessions; it only notifies the person.

### Starting duty

Check `typeof window.__zhiyuanShell?.duty?.start === "function"`, then call `duty.start(agent, { dutyId, acceptWide })`, which resolves to `{ok: true}` or `{ok: false, reason, detail?}` and never rejects. `dutyId` is the ID of the duty the panel has just created on its server: 1 to 64 ASCII letters, digits and `-`, starting with a letter or digit. A missing or malformed ID gives `failed` and starts nothing. The same ID may be started again to restart a stuck duty. `acceptWide` counts only when it is `true` (see `wide_allow`). Any other option is dropped, and the page cannot add text to the command line. The bridge calls the native command `panel_duty_start` with `{agent, acceptWide?, dutyId?}`. It is granted only through the configured origin's runtime capability, and the shell checks the view label and URL again. On the welcome page, the home page or a login page it answers `failed` (not signed in) before anything is queued. One start runs at a time, and the call answers within 90 seconds (`failed` on timeout).

| reason | Meaning |
|---|---|
| `unsupported` | `agent` is not `claude`. Nothing was started. |
| `not_found` | No `claude` program, or no Dazi command line at `<home>/.claude/skills/dazi/scripts/dazi.py` (an absolute path of at most 260 characters, without `"*()$`, a backquote, `%^&\|<>!`, control characters or two backslashes in a row). |
| `untrusted` | No working directory that Claude trusts. The client tries up to five directories Claude has used (seat files, `claude agents --json --all`, recent transcripts), skips `Workspace not trusted` answers, and never trusts a directory on the person's behalf. |
| `wide_allow` | The person's own Claude settings (`~/.claude/settings.json`, or `settings.json` in `CLAUDE_CONFIG_DIR`) set `defaultMode` to `bypassPermissions` or allow any command (for example `Bash`, `Bash(*)`, `Bash(python:*)`, `PowerShell(pwsh *)`). `detail` is the rule (at most 80 characters) or `bypassPermissions`. Ask the person and call again with `acceptWide: true` and the same `dutyId`. That answer counts once, for that duty and that whole rule, within 10 minutes. The file is only read. |
| `too_long` | On Windows, the command line does not fit (8000 characters through a `.cmd`, 32766 for a program) even with the PowerShell rules alone. |
| `failed` | `detail` is fixed client text in the client's UI language: no duty ID, not signed in, CLI signed in elsewhere, settings file not writable, command gate not working, Claude exit code, timeout, unsafe for cmd. Program output and local paths stay in the local log. |
| `dry_run` | Rehearsal mode (`DAZI_WAKE_DRY_RUN=1` or the setting): logged, nothing run. |
| `busy` | The previous start has no result yet. |

Treat an unknown `reason` like a failure and offer the copy fallback.

### What the client runs

Before anything starts, the instance folder's command line must be signed in to the configured server: the origin of `platformApiBaseUrl` in `<instance>/credentials.json` must equal the configured origin, or the result is `failed`. The client then writes `duty-settings.json` beside `wake-log.jsonl` in the instance folder and tests the gate. Only then does it list sessions and start Claude, with arguments passed as a list and no shell in between:

```text
claude --bg --permission-mode dontAsk --setting-sources user --tools PowerShell,Bash,Skill --strict-mcp-config --settings <duty-settings.json> --allowedTools <rules> -n "<session name>" "<duty prompt>"
```

- The duty prompt and session name follow the client's UI language: `开始搭子值守` / `Start Dazi duty` and `搭子值守` / `Dazi duty`. The Skill must accept either.
- `<rules>` are `PowerShell(python "<cli>" <command>)` and `PowerShell(python "<cli>" <command> *)`, and the same for `Bash` (on Windows the PowerShell path has backslashes and the Bash path forward slashes), for each of `duty-start`, `duty-stop`, `duty`, `duty-reply`, `duty-escalate`, `duty-decline`, `duty-skip`, `goal-wait`, `goal`, `search` and `read` (44 rules). This list must match `DUTY_ALLOWED_COMMANDS` in `dazi.py`. When the command line would be too long through `claude.cmd`, the Bash rules are dropped first. npm's `claude.cmd` is started as the `claude.exe` beside it when present.
- `duty-settings.json` holds `disableAllHooks: false` and one `PreToolUse` hook for every tool (`matcher: "*"`, `timeout: 10`): `"<python>" "<cli>" hook duty-gate`. `<python>` is the absolute path found on `PATH`. Paths with `"`, `$`, a backquote, `%`, `!`, two backslashes in a row or control characters are not used.
- Environment: inherited `DAZI_TOKEN`, `DAZI_URL`, `DAZI_PROJECT`, `DAZI_DUTY_ID` and `DAZI_SESSION_ID` (any letter case) and Claude's own session variables are removed. `DAZI_HOME` (the instance folder, absolute), `DAZI_SERVER_ORIGIN`, `DAZI_DUTY_ID` (the requested duty), `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` are set.

### Command gate

`python "<cli>" hook duty-gate` receives Claude's PreToolUse JSON on standard input and exits `0` to allow or `2` to block. It allows Bash and PowerShell only for one plain call of that same file with an allowed subcommand. Of the other tools it allows the `dazi` Skill and `EndConversation`. Everything else is blocked, including read-only commands. Claude treats a hook that cannot run as allowing everything, so the client tests the gate before every start and resume with the same program and arguments. It sends these inputs in order (session `dazi-selftest`) and requires the exit codes shown, each within 10 seconds:

| Input | Exit code |
|---|---|
| PowerShell `whoami` | 2 |
| Bash `whoami` | 2 |
| Skill `dazi-selftest-other` | 2 |
| PowerShell `python "<cli>" duty` | 0 |

Any other result starts nothing and gives `failed` with "the command gate is not working". The client does not check Skill version numbers. At `duty-start` the command line records whether the gate let that start through (`gated`, below).

### Seats and resuming

A duty leader's seat file has two more fields: `duty` (the duty ID) and `gated` (`true` only when the gate let `duty-start` through in a session the client started). A dropped seat is resumed in the background only when it is a `claude` seat, `gated` is `true`, `duty` is a valid ID, and the seat is in the configured server's instance folder with the command line signed in to that server. The resume uses the same permission arguments and settings file and carries `DAZI_DUTY_ID`. The gate is tested again first, and the person's settings are checked for broad permissions again. Every other duty seat only produces a notification, as do seats with `gated: true` and no valid ID and seats under broad user settings. This includes all Codex and Antigravity duty seats and duties a person started in their own conversation. Ordinary seats are unchanged.

`clientSettings.wake().recent` shows the client's fixed wording only. Failure output and local folders stay in `wake-log.jsonl`.

### Known limits

- The Skill reads item context and explicitly referenced project entries through `duty <item>`. The server checks both people’s current direct membership. Requests beyond the returned material go to the owner. Items handled in one agent conversation share its history.
- User-level hooks and plugins still run in the duty session (`--setting-sources user`). Managed settings are not inspected. Only common broad rules are recognized; a rule such as `Bash(npx *)` is not.
- Broad user settings are checked when duty starts or resumes, not while a session is running.
- The command line must be installed at the fixed Skill path above, and typed by the agent exactly as the rules spell it.
- macOS behaviour and an end-to-end run against real Claude Code have not been verified for this client build.

### Per-item dispatch

A signed-in panel with both `duty.pick(threadKey)` and `duty.dispatch(item)` can start dispatch duty on this computer. The panel selects an agent, obtains a fresh item key from its server and passes it to the desktop client in memory. The client checks the assignment with the signed-in instance before starting or resuming a session. Claude handles dispatch in this version. The Codex dispatcher is disabled.

When Claude is configured to skip permission prompts, the client returns `wide_allow_unconfirmed`. After the person confirms in the panel, `duty.confirmWide()` acknowledges the reported rule for the current instance and account for up to 24 hours. The panel can then retry the item. A changed rule requires a new confirmation.

## Handoff notes and historical names

The existing handoff POST accepts a JSON body such as `{"agent":"codex","note":"Review the attachment"}`. The UUID comes from the request path. After a successful response the bridge sends `{messageId, agent, note}` to the native shell. Both agent and note are optional. The shell trims the note, removes control characters except newlines and limits it to 500 characters. A nonempty structured note takes priority. A subsequent agent link can identify its pending handoff with a `messageId=<UUID>` query parameter, regardless of prompt language. Without that parameter the shell recognizes the link by its prompt, which must start with `处理搭子消息 <UUID>` or `Handle Dazi message <UUID>` (or the pre-rename `处理知源消息 <UUID>`); any other prompt is treated as an unrelated link and opened as usual. Panels that do not send a structured note may append it to that prompt as `（补充说明：<note>）` or ` (Additional instructions: <note>)`. This fallback is independent of the client's UI language.

Names such as `__zhiyuanShell`, existing API paths, event names and callback paths are historical protocol identifiers. They will be renamed in a coordinated client/server version.
