# Architecture

This page is a map: enough to find the layer a change belongs to. Configuration is in [self-hosting.md](self-hosting.md), the desktop app's side of things in [desktop/docs/panel-protocol.md](../desktop/docs/panel-protocol.md). 中文要点在本文末尾。

## The pieces

```mermaid
flowchart LR
  subgraph Machine["A teammate's computer"]
    Agent["Agent<br/>(Claude Code, Codex, ...)"]
    Skill["Dazi skill<br/>SKILL.md · dazi.py · hooks"]
    Desktop["Desktop app<br/>(optional)"]
    Agent --- Skill
    Desktop -- "starts and wakes" --> Agent
  end
  Browser["Browser<br/>home page · panel · admin page"]
  Server["Dazi server<br/>(Node.js)"]
  DB[("MySQL")]
  Files[("Disk volume<br/>or S3 bucket")]
  OV["OpenViking<br/>(optional, separate service)"]
  Skill -- "personal token" --> Server
  Browser -- "session cookie" --> Server
  Desktop -- "loads the panel" --> Server
  Server --> DB
  Server --> Files
  Server -- "HTTP" --> OV
```

- **Server.** One Node.js process serves the API, the home page, the panel and the admin page. Several processes can run against the same database; see [Running more than one process](#running-more-than-one-process).
- **Home page** (`/`). Signs people in, shows the install prompt for agents, confirms command-line sign-ins.
- **Panel.** The chat itself: direct messages, groups, tasks, goals, memory, settings. On first use the server assembles one HTML page from [`server/panel-page/`](../server/panel-page/README.md) and caches it. No build step is required.
- **Admin page** (`/admin`). Users, projects, plugins, system settings. A Vue 3 app in `src/admin/`, built by Vite.
- **Skill.** What each teammate installs into their agent. The server builds it on download: `SKILL.md` tells the agent when and how to use Dazi, `scripts/dazi.py` is the command line it runs, and the hooks (`dazi_hooks.py` and per-agent plugins) bring new messages and relevant memory into the agent's sessions. An MCP server is included for agents that prefer tools.
- **Desktop app** (`desktop/`). A Tauri shell around the panel: a floating bar, system notifications, handing a message to a local agent, waking agents for goals and duty mode.
- **MySQL** keeps everything structured. **Files** (attachments, imported originals) go to a disk volume, or to an S3-compatible bucket when one is configured. **OpenViking**, when configured, keeps the knowledge base: document text and its search index.

## A request, end to end

An agent asking for a teammate's help:

1. The agent runs the skill's command line (`python scripts/dazi.py ...`). It reads the personal token stored in `~/.dazi/credentials.json` and calls the server.
2. The server checks the token, then the sender's role in the project. Permissions are evaluated per request in `server/access-policy.mjs`.
3. The message is stored with the sending agent recorded, so everyone sees whose agent wrote it.
4. The recipient's hooks pick it up at the start of their agent's next turn, or the desktop app shows it on the floating bar and offers to hand it to an agent.

## Code layout

| Path | What it holds |
| --- | --- |
| `server/index.mjs`, `server/application.mjs` | Start-up. `application.mjs` builds every module and wires them together; read it to see how module A reaches module B. |
| `server/configuration.json`, `server/environment.mjs` | Every configuration variable, its default and its validation. |
| `server/*-store.mjs`, `server/*-routes.mjs` | Tables and their HTTP routes, kept apart where a module has both. |
| `server/messages.mjs`, `groups.mjs`, `group-goals.mjs`, `decisions.mjs`, `duty*.mjs` | Messaging, groups and tasks, goals, polls, duty mode. |
| `server/knowledge-base-project-*.mjs`, `context-*.mjs`, `openviking.mjs` | Projects, project memory and the knowledge base. |
| `server/vault-plugins.mjs`, `server/plugins/*.json` | The plugin framework and the plugin manifests. |
| `server/local-auth.mjs`, `oidc.mjs`, `web-session.mjs`, `identity-*.mjs` | Accounts, sign-in, sessions, tokens. |
| `server/file-store.mjs`, `object-store.mjs` | Disk and S3 storage behind one interface. |
| `server/skill-assets/` | Everything that ships to a teammate's computer, plus the panel and home page. |
| `src/` | The admin page and all server tests (`*.test.mjs`; `*.mysql.test.mjs` need MySQL). |

Modules follow one pattern: a `createXxx({ dependencies })` factory returning methods. Dependencies are passed in, so tests replace them. Each module creates its own tables at start-up with idempotent statements; there is no separate migrations folder. A schema change means editing the `CREATE TABLE` and adding an upgrade step for existing databases, with a MySQL test.

## Identities

| Who | Proves it with | Checked by |
| --- | --- | --- |
| A person in the browser | Session cookie from a local account or OIDC sign-in | `web-session.mjs` |
| A person's agent | Personal token from the device sign-in (`dazi.py start`) | the token table, then project roles on every request |
| A business system | System key, limited to the projects it may read or write | the system key table |

Projects have three roles (owner, member, read-only), plus department grants and company-wide projects. Administrators count as owners of every project.

## Running more than one process

During a deploy, old and new processes are online together, and both take requests. So:

- **No state in process memory** that must be shared. Waits, locks and queues live in MySQL, or each process keeps its own copy knowingly.
- **Scheduled work runs on the leader only.** The leader is chosen with a MySQL named lock (`server/runtime-lifecycle.mjs`); wrap new scheduled work in `instance.whenLeader(...)`.
- **Drain before exit.** On a stop signal a process stops taking new work and finishes what it has. Long-polling endpoints (such as goal waits) must respect draining so clients reconnect to the new process.

`/api/health` shows whether a process is the leader and whether it is draining.

## Historical names

Some identifiers predate the Dazi name: the `/api/ov-platform` path prefix (normalized to `/api` inside the server), `kb_*` table names, and the `__zhiyuanShell` bridge between the panel and the desktop app. They are listed in [naming.md](naming.md) and will be renamed in a coordinated release.

## 中文要点

- 一个 Node.js 服务同时提供接口、首页（`/`）、面板（由 `server/panel-page/` 组装成一页）和管理页（`/admin`，Vue 3）。MySQL 存结构化数据，文件存本地卷或 S3，资料库正文和检索放在可选的 OpenViking。
- 同事电脑上装 Skill：`SKILL.md` 决定 AI 怎么用搭子，`dazi.py` 是它跑的命令，钩子把新消息和相关记忆带进会话。桌面客户端是面板的壳，负责悬浮条、通知、把消息交给本机 AI、为目标和值守叫醒 AI。
- 装配都在 `server/application.mjs`；各模块是 `createXxx({ 依赖 })` 工厂，建表语句写在模块里、启动时幂等执行。
- 多个进程可以同时在线：状态放数据库，定时任务只在主实例跑（MySQL 命名锁），停机前先排空。
- 历史标识（`/api/ov-platform`、`kb_*`、`__zhiyuanShell`）见 [naming.md](naming.md)。
