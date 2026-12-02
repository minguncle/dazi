# Naming

The project is called **Potluck** (Chinese **搭伙**). Before it was published it had a working name, 知源 (Zhiyuan),
and before that it grew out of an "OV platform" built around [OpenViking](https://github.com/volcengine/OpenViking).
Everything people read (pages, the management page, the command line, the Skill, settings, documents, container and
package names) says Potluck or 搭伙. A few identifiers still carry the older names; they are listed below.

## Historical identifiers

These are kept on purpose. Each is part of stored data or of the protocol between the server and the desktop client,
so renaming it needs a migration or a client and server released together. They will be unified in a later,
coordinated release; until then new code keeps using them as they are.

| Identifier | Where | Why it stays for now |
|---|---|---|
| Table names `kb_*` (`kb_users`, `kb_projects`, `kb_messages`, `kb_duty_sessions`, …) | MySQL schema, created by the modules in `server/` | Renaming tables needs a data migration for every existing database. |
| API path prefix `/api/ov-platform` | Every public API address (`POTLUCK_PUBLIC_URL` ends in it), links the server generates, the Skill's `platformApiBaseUrl` | Installed Skills keep it in their saved address, and device-login and invitation links already handed out point there. The server rewrites it to `/api` before routing, so both spellings reach the same handler. |
| Other internal `ov-platform` names | MySQL named locks (`ov-platform.startup`, `ov-platform.leader`, `ov-platform.instance.<id>`) | Instances of two releases running side by side during an upgrade must agree on the lock names. |
| `window.__zhiyuanShell` and the field names of that bridge | The object the desktop client puts on the panel and home pages (`version`, `capabilities()`, `handoff`, `duty.start`, `clientSettings`, `signInWithBrowser`, …) | The client's panel bridge and its native commands use these names; both sides must change together. |
| Local-storage keys `zhiyuan.panel.themeMode` and `zhiyuan.panel.accent` | Panel and home page (theme and accent colour) | The desktop client reads and writes the same keys to keep its window in step with the page. |
| Page events `zhiyuan-open-settings` and `zhiyuan-set-accent` | Panel | Sent by the desktop client to open its settings tab and to change the accent colour. |
| Browser sign-in return path `/zhiyuan-login` | `http://127.0.0.1:<port>/zhiyuan-login?code=…&state=…`, the address the home page sends the browser back to | The desktop client listens on that path for the one-time code. |

Compatibility note: the desktop client also still recognizes a hand-off link whose words start with the old
`处理知源消息 <id>` (made by panels before the rename). This server only produces `处理搭伙消息 <id>`.

## Other internal names

These do not spell out an older name, so they stay as they are:

- server modules `server/vault-*.mjs`, the test files `src/vault-*.test.mjs`, log events `vault.*`, capability names
  `workspace.vault.*` and the built-in tool set `vault-docs`;
- the prefixes of credentials and IDs: `zyu_` (personal token), `zys_` (system key), `zyd_` (device code), `zyi_`
  (invitation), `zyl_` (desktop sign-in code), `zyp_` (set-password link), `zps_` (panel session), `zya_` / `zyb_`
  (app and webhook bot IDs), `zyt_` (app token) and `kbp1.` (project credential). Tokens already handed out keep
  working only while the prefixes stay.

## 中文要点

- 正式名字：英文 Potluck，中文 搭伙。界面、命令行、Skill、配置项、文档、容器和包名都用新名字。
- 暂时保留、以后和桌面客户端同时统一的历史标识：数据库表名前缀 `kb_*`；接口路径前缀 `/api/ov-platform`
  （服务端进路由前改写成 `/api`）和命名锁等内部的 `ov-platform`；客户端桥 `window.__zhiyuanShell` 及其字段；
  面板本地存储键 `zhiyuan.panel.themeMode`、`zhiyuan.panel.accent`；页面事件 `zhiyuan-open-settings`、
  `zhiyuan-set-accent`；浏览器登录回跳路径 `/zhiyuan-login`。
- 兼容：桌面客户端仍认旧面板生成的 `处理知源消息 <编号>` 链接；本服务端只生成 `处理搭伙消息 <编号>`。
- 不直接写出旧名的内部名字照旧：`server/vault-*.mjs`、`vault.*` 日志事件、凭证和编号前缀 `zyu_`、`zps_` 等
  （已发出去的令牌要靠前缀不变才能接着用）。
