# Plugins

> 中文要点见文末 [中文要点](#中文要点)。

A **plugin** lets the agents of a Potluck project read data that lives in another system — an issue tracker, a weather
service, a calendar — without importing it into Potluck. A plugin is a single JSON manifest. It names an upstream, the
parameters each project must bind (which repository, which location, which calendar), and the tools an agent may call.
Potluck does the rest: it validates arguments, injects the project's own parameters, keeps credentials encrypted on the
server, calls the upstream, and trims the answer to the fields the manifest allows.

Plugins are **read-only by design**: the shipped examples only use `GET`, and a manifest should never point at an
endpoint that changes anything upstream.

The code is named below by its function, constant or route and the file it is in; search for the name to find it.

## Contents

- [The shipped examples](#the-shipped-examples)
- [How a call flows](#how-a-call-flows)
- [Manifest reference](#manifest-reference)
- [Adapters](#adapters)
- [Project parameters and credentials](#project-parameters-and-credentials)
- [Writing a plugin locally](#writing-a-plugin-locally)
- [How agents discover and call plugin tools](#how-agents-discover-and-call-plugin-tools)
- [中文要点](#中文要点)

## The shipped examples

All three live in `server/plugins/` and need no server configuration. None turns itself on: a project manager enables
each one per project on the management page (project → **插件 / Plugins** tab) and fills in its parameters.

| Plugin | Adapter | Project parameters | Tools | What it shows |
| --- | --- | --- | --- | --- |
| `github-issues` | `http` | `owner`, `repo` (pattern-checked), `token` (secret, **optional**) | `list_issues`, `list_pulls`, `search_issues`, `get_issue`, `get_pull` | Path and query templating, an optional bearer token, a search pinned to the bound repository, nested-field redaction |
| `open-meteo-weather` | `http` | `latitude`, `longitude` (range-checked), `timezone` (default `auto`) | `current_weather`, `daily_forecast`, `hourly_forecast` | A keyless JSON API, parameter injection, `output.columnar` for column-shaped answers, coordinates dropped from answers |
| `ics-calendar` | `ics` | `calendarUrl` (secret), `timezone` (default `UTC`) | `list_events` | A non-JSON upstream through the `ics` adapter, a feed address stored as a credential, attendee e-mails removed |

Notes on each:

- **github-issues** — Without a token it makes unauthenticated requests: public repositories only, about 60 requests
  per hour per server IP address (search: 10 per minute). Add a fine-grained, read-only token (Issues and Pull requests:
  read) for private repositories or higher limits. `search_issues` always prefixes `repo:<owner>/<repo>`, and its
  `query` refuses `repo:`, `org:`, `user:` and `owner:` qualifiers, so an agent cannot search outside the bound
  repository. Set `GITHUB_API_URL` to point it at GitHub Enterprise (`https://<host>/api/v3`). GitHub redirects
  renamed repositories; the http adapter does not follow redirects, so bind the new name.
- **open-meteo-weather** — Uses the free Open-Meteo API (non-commercial use; see open-meteo.com/en/terms). `OPEN_METEO_URL`
  overrides the base address (e.g. a self-hosted instance or the commercial endpoint).
- **ics-calendar** — The subscription address of a private calendar is as good as a password, so it is a `secret`
  parameter: sealed on save, never shown again, never returned in answers or logs. By default the adapter refuses feed
  addresses that resolve to loopback, private, link-local or other reserved networks (a guard against requests into the
  server's own network). Each connection uses the checked DNS addresses, including after a redirect. Set `POTLUCK_ICS_ALLOW_PRIVATE=1` only if you need to read a calendar on your intranet.

## How a call flows

1. An agent (through `potluck.py call` or the MCP server) posts arguments to
   `POST /api/kb-projects/:projectId/skill-api/context/tools/:pluginId/:toolName`
   (the `context/tools` route in `server/knowledge-base-project-skill-routes.mjs`).
2. The registry (`createVaultPluginRegistry` in `server/vault-plugins.mjs`, its `call`) finds the project's enabled
   binding, refuses any argument that names a project parameter (`400 PLUGIN_INPUT_INVALID`, *"Project parameters are
   filled in by Potluck and can't be given here."*), validates the rest against the tool's `input` schema
   (`validatePluginInput`), and decrypts the binding's credentials (`openSecret`).
3. The adapter builds and sends the request (`httpAdapter`, `icsAdapter`), under `limits.timeoutMs`.
4. `outputRows` picks `output.rows`, keeps only `output.fields`, removes `sensitive.dropFields` at every depth
   (`dropSensitive`), and stops at `limits.maxRows`. A caller's `fields` argument can then trim further (`pickFields`),
   never widen.
5. Every call is logged as one line `{"event":"vault.plugin.call", projectId, plugin, tool, rows, ms, ok, inputKeys}`
   (at the end of `call`) — argument names only, never values or credentials.

Upstream errors are mapped in `call`, each with its code and words in the caller's language: a timeout is
`504 PLUGIN_TIMEOUT`; upstream `400/404/409/422` become `PLUGIN_UPSTREAM_REFUSED` (*"The plugin's upstream refused the
request (status): reason"*, with `400` returned as `422`); `401/403` become `502 PLUGIN_UPSTREAM_DENIED` with a hint to
check the credentials; anything else is `502 PLUGIN_UPSTREAM_FAILED`. Only a short reason from the upstream's JSON body
(`error`, `detail`, `msg`, `message` or `reason`, 200 characters at most) is passed on, never the raw body.

## Manifest reference

A manifest is `server/plugins/<id>.json`. It is validated by `validateManifest` (`server/vault-plugins.mjs`) when the
server starts and `createVaultPluginRegistry` reads the folder; an invalid one is skipped and logged as
`vault.plugin.invalid` without its contents.

### Top level

| Field | Required | Meaning | Checked by |
| --- | --- | --- | --- |
| `id` | yes | Lowercase words joined by `-` (`/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/`); must equal the file name. `vault-docs` is reserved for the built-in document tools. | `validateManifest`; the file name in `createVaultPluginRegistry` |
| `version` | yes | Always `1`. | `validateManifest` |
| `name`, `description`, `owner` | yes | [Words](#words-in-two-languages): a non-empty string, or one per language. Shown on the management page and to agents. | `validateManifest` (`wordsOk`) |
| `type` | yes | A non-empty string, free text (e.g. `data`). | `validateManifest` |
| `keywords` | yes | Strings. When a project searches its documents, a query containing one of these suggests this plugin's tools (`suggestedTools`). | `validateManifest` |
| `projectParams` | yes | Object of parameter schemas each project binds (see [Project parameters](#project-parameters-and-credentials)). May be `{}`. | `validateManifest`, `validateSchema` |
| `adapter` | yes | `{ kind, ... }` — see [Adapters](#adapters). | `validateManifest` |
| `tools` | yes | At least one tool (below). | `validateManifest` |
| `limits.maxRows` | yes | Positive integer: most rows one call returns; more are cut and the answer says `truncated: true`. | `validateManifest` |
| `limits.timeoutMs` | yes | Positive integer: the whole call is aborted after this. | `validateManifest` |
| `sensitive.dropFields` | yes | Field names (case-insensitive) removed at any depth of every row, even if listed in `output.fields`. May be `[]`. | `validateManifest` |
| `autoEnable` | no | `true` turns the plugin on for every project that has not switched it off. Allowed only when every project parameter has a `default` or is `optional`. | `validateManifest` |
| `projectKey` | no | Name of a non-secret, required `string`/`integer` parameter that identifies the upstream's own project; the system API can find a Potluck project by it. | `validateManifest` |
| `systems` | no | Names of system API keys that may bind this plugin through the system API (the `system/projects/:projectId/plugins/:pluginId` routes in `server/identity-routes.mjs`). | `validateManifest` |

String values anywhere in the manifest may use `${ENV_NAME}` (required: the plugin is listed as unavailable,
`PLUGIN_UNAVAILABLE`, *"The environment variable ENV_NAME is missing."*, if it is unset) or `${ENV_NAME:-fallback}`
(`resolveEnv`). Use this for a server-wide
upstream address or key. Never commit a real credential into a manifest.

### Tools

| Field | Required | Meaning | Checked at |
| --- | --- | --- | --- |
| `name` | yes | `/^[a-z][a-z0-9_]*$/`, unique in the manifest. | `validateManifest` |
| `description` | yes | What the tool returns, for the agent ([words](#words-in-two-languages)). Say units, what an empty answer means, and limits. | `validateManifest` |
| `input` | yes | A schema of `type: "object"` for the call's arguments. It may not define `scope` or `fields`: those two belong to Potluck on every call. Use `"additionalProperties": false`. | `validateManifest`, `validateSchema` |
| `request` | yes | What to send — depends on the adapter. | `validateManifest` |
| `output.rows` | yes | Dotted path to the rows in the answer (`"items"`, `"data.records"`); `""` means the answer itself. | `validateManifest`, `outputRows` |
| `output.fields` | yes | Allow-list of top-level fields kept in each row. Agents see this list in the tool's `fields` description. | `validateManifest` |
| `output.single` | no | The rows path holds one object (a detail endpoint); it becomes one row. | `validateManifest` |
| `output.columnar` | no | The rows path holds columns (`{ "time": [...], "temp": [...] }`); each index becomes one row. Not with `single`. | `validateManifest`, `columnRows` |
| `output.metadata` | no | Top-level answer fields passed through when valid: `page`, `size`, `total`, `hasMore`, `complete`, `sourceFetchedAt`, `sourceUpdatedAt`. | `validateManifest`, `outputRows` |
| `output.scopeFields` | no | Project parameters each row must carry with the same value, or the call fails with `404 PLUGIN_RECORD_NOT_IN_PROJECT`: an ownership check for detail endpoints. | `validateManifest`, `outputRows` |
| `examples` | yes | `[{ "ask": "...", "input": {...} }]`; each `input` must validate against `input`. Shown to agents and used for suggestions. May be `[]`. | `validateManifest`, `validatePluginInput` |

### Schemas

Parameters and tool inputs share a deliberately small JSON Schema subset (`validateSchema` for the schemas
themselves, `validatePluginInput` for the values given):

- `type`: `object`, `string`, `integer`, `number`, `boolean`, `array`.
- `properties`, `required`, `additionalProperties` (boolean), `items`, `enum`, `default`.
- `minimum`, `maximum` for numbers; `minLength`, `maxLength` (counted in characters) and `pattern` (a JavaScript regular
  expression with the `u` flag) for strings.
- `title` and `description` ([words](#words-in-two-languages)): a parameter's `title` is what the management page calls
  it (its key when it has none); `description` is shown on the management page and to agents.
- Parameters only: `secret: true` (a string credential, no `default`) and `optional: true` (may be left unset, no
  `default`).

Strings that look like numbers or booleans are converted when the schema asks for one (so `--arg days=3` works). Defaults
are filled in before validation.

### Words in two languages

What people read in a manifest — the plugin's `name`, `description` and `owner`, a parameter's `title` and
`description`, a tool's `description` and an input's `description` — is either one string, the same in every language,
or one per language (docs/i18n.md):

```json
"description": { "zh-CN": "按项目设置的经纬度查天气", "en": "Weather for the project's location" }
```

The languages are `zh-CN` and `en`; give at least one, and no empty ones (`validateManifest`, `validateSchema`). Where a
language is missing, English is used, else the other one. An agent reads the plugin and its tools in the language of the
person it works for (`capabilities`); the management page gets them in the request's language as `name`,
`description`, `owner` and a parameter's `title` and `description`, and every language's beside them (`nameIn`,
`descriptionIn`, `ownerIn`, `titleIn`), so a switch of language there needs no second request (`catalog`). The
three examples have both. `examples` and `keywords` stay plain: an example is a question in the language it is asked
in, so give one per language, and keywords match either.

### Templates

`request` values are templates (`template`):

- `{{project.<param>}}` — the project's bound value (after the chosen scope is applied).
- `{{input.<arg>}}` — the call's validated argument.
- `{{potluck.projectId}}`, `{{potluck.projectName}}`, `{{potluck.client}}` — the Potluck project itself; a call fails
  if the project has no such value.

In an http `path`, values are URL-encoded. In `query`, a placeholder whose value is missing drops that query parameter
(optional arguments without a default simply disappear); a placeholder inside a longer string must have a value.
`adapter.headers` may only use `{{project.*}}` and `{{potluck.*}}` (`validateManifest`). A header that names an `optional`
parameter the project left unset is not sent at all (`requestHeaders`) — that is how `github-issues` makes
unauthenticated requests without a token.

## Adapters

`adapter.kind` is one of `ADAPTER_KINDS` (`server/vault-plugins.mjs`).

### `http` — JSON APIs

```json
"adapter": { "kind": "http", "baseUrl": "${MY_API_URL:-https://api.example.org}", "headers": { "Authorization": "Bearer {{project.token}}" } }
```

Each tool's `request` is `{ method, path, query?, body? }`: `method` is one of `GET POST PUT PATCH DELETE` (use `GET`),
`path` starts with `/` and is appended to `baseUrl` (it may not leave the base origin), `query` becomes the query
string, `body` is sent as JSON. Redirects are not followed. The answer must be JSON.

### `ics` — calendar feeds

```json
"adapter": { "kind": "ics", "url": "{{project.calendarUrl}}", "maxBytes": 5242880 }
```

`url` is fixed or a `{{project.*}}` parameter (`validateManifest`); `http(s)://` and `webcal://` are accepted. `maxBytes`
(default 5 MB) caps the download. `headers` work as for `http`. A tool's `request` may only set `from`, `to`, `query`,
`limit` and `timezone` (`ICS_REQUEST`), usually as `{{input.*}}` / `{{project.*}}` placeholders. The answer
the tool's `output` sees is `{ calendar, timezone, from, to, total, events: [...] }`; point `output.rows` at `events`.

The parser (`server/plugin-ics.mjs`) is intentionally small, with no dependencies:

- Reads `VEVENT`s (`parseIcs`): `UID`, `SUMMARY`, `DESCRIPTION` (cut at 2000 characters), `LOCATION`, `STATUS`,
  `URL`, `ORGANIZER`, `ATTENDEE`, `CATEGORIES`, `DTSTART`, `DTEND`, `DURATION`, `RRULE`, `EXDATE`, `RECURRENCE-ID`.
  Folded lines and escaped text are handled; properties of nested components such as `VALARM` are ignored.
- Times: UTC (`…Z`), with a `TZID` (IANA names and common Windows names, `WINDOWS_ZONES`), floating (read in
  the calendar's `X-WR-TIMEZONE`, else the project's time zone), and all-day dates (end date exclusive). `VTIMEZONE`
  blocks are not read: a `TZID` is resolved by name. Wall-clock times follow RFC 5545 at DST changes.
- Recurrence (`ruleDays`): `DAILY`, `WEEKLY`, `MONTHLY`, `YEARLY` with `INTERVAL`, `COUNT`, `UNTIL`, `BYDAY`
  (including `2TU`, `-1FR`), `BYMONTHDAY`, `BYMONTH`. A rule using anything else (`BYSETPOS`, `HOURLY`, …) is listed
  once as written with `recurrence.expanded: false` instead of being guessed.
- Window (`calendarWindow`): `from` defaults to now, `to` to a week later; at most 366 days; `from`/`to` accept
  `2026-12-01`, `2026-12-01T09:00` (project time zone) or a value with an offset.
- Calendar requests advertise gzip, deflate and Brotli. The size limit applies separately to the wire bytes and decoded calendar.
  Same-origin redirects preserve manifest headers. A change of origin discards them for the rest of the request.
  Subscriptions with manifest headers refuse HTTPS-to-HTTP redirects (`PLUGIN_CALENDAR_INSECURE_REDIRECT`).
- Fetching (`fetchCalendar`): at most three redirects, the private-network guard described above
  (`POTLUCK_ICS_ALLOW_PRIVATE`).

### Custom adapters

`createVaultPluginRegistry({ adapters: { <kind>: async ({ manifest, tool, project, input, signal, potluck, env }) => payload } })`
replaces a built-in adapter of the same kind; the tests use it to fake upstreams. A new `kind` also needs adding to
`ADAPTER_KINDS` and, if it has its own `request` shape, a check in `validateManifest`.

## Project parameters and credentials

- **Where they are stored**: table `kb_project_plugins(project_id, plugin_id, params JSON, enabled, updated_at)`
  (made by `migrateKnowledgeBaseProjects` in `server/knowledge-base-project-store.mjs`), written by `setProjectPlugin`
  after validation.
- **Management API**: `GET /api/kb-projects/:id/plugins` lists every registered plugin with the project's binding,
  credentials masked; `PUT /api/kb-projects/:id/plugins/:pluginId` with `{ "params": {...}, "enabled": true }` saves one
  (the `/api/kb-projects/:id/plugins` routes in `server/knowledge-base-projects.mjs`). The management page's plugin tab
  uses exactly these.
- **Required or not**: every parameter is required unless it has a `default` (filled in) or is `optional: true`
  (`requiredParams`, `server/vault-plugins.mjs`).
- **Secrets**: a `secret: true` parameter is sealed with AES-256-GCM before it is stored, as
  `{ "$secret": "<iv.tag.data>" }` (`sealSecret`, `server/plugin-secrets.mjs`). The key is a 32-byte file at
  `POTLUCK_PLUGIN_KEY_FILE` (`defaultPluginKeyFile`; Docker: `/app/data/keys/plugin-secrets.key` in the app volume), created on first use.
  Back it up: without it, saved credentials cannot be decrypted and must be entered again. Reads return
  `{ "$secret": true }` in place of a saved credential (`maskPluginSecrets`).
- **Saving again** (`prepareProjectPluginParams`): new text replaces a credential; an empty value,
  `{ "$keep": true }` or the read-back `{ "$secret": true }` keeps it; `null` clears an `optional` one. On the page an
  empty password box keeps the saved value, and an optional saved credential has a **清除 / clear** button.
- **Scopes**: a binding may hold `scopes: [{ "name": "...", ...overrides }]` (1–100) when one project needs several
  values of the same plugin (two repositories, two accounts). Agents then pass `scope` on each call (`scopedParams`);
  the tool's input gains a `scope` enum listing the names.
- **Agents never set them**: a call naming a project parameter is refused, and credentials only ever exist in plain
  text inside the adapter call.

## Writing a plugin locally

1. **Write the manifest** as `server/plugins/<id>.json`. Start from the closest example. Keep `output.fields` to what an
   agent needs, list personal or noisy nested fields in `sensitive.dropFields`, and set `limits` low. Write the words
   (`name`, `description`, parameter `title`s and `description`s) in both languages, or in the one your agents and
   admins use, and `examples` in each language they ask in.
2. **Check that it loads**:

   ```sh
   node -e "import('./server/vault-plugins.mjs').then(m => console.log(m.createVaultPluginRegistry().catalog().map(p => [p.id, p.available, p.reason])))"
   ```

   A plugin missing from the list failed validation, and the log has `vault.plugin.invalid` for its file. The log does
   not say why (manifests may hold credentials, so their contents are never logged). Compare against the
   [reference](#manifest-reference). The usual mistakes are a missing required field (`examples`, `limits`,
   `sensitive.dropFields`), an `examples[].input` that does not validate against `input`, a tool argument named `scope`
   or `fields`, and a header placeholder that is not a project parameter. `available: false` with a reason means a
   `${ENV}` variable is unset.
3. **Test it against a fake upstream.** `src/example-plugins.test.mjs` is the template: start an Express app on
   `127.0.0.1:0`, point the plugin at it through its `${…_URL}` variable, create a registry over the manifest with a
   binding, and assert on the request the fake received and on the rows returned. Seal secrets with
   `prepareProjectPluginParams` and check that no answer, capability listing or log line contains them.

   ```sh
   npx vitest run src/example-plugins.test.mjs src/plugin-ics.test.mjs src/vault-plugins.test.mjs
   ```

4. **Try it in a running server**: restart the server (manifests are read at start), open the project's **插件 / Plugins** tab,
   enable the plugin, fill in its parameters and save, then call a tool as an agent would (next section).

## How agents discover and call plugin tools

The project Skill (downloaded from the management page) contains `scripts/potluck.py` and `scripts/potluck_mcp.py`. Both
read `GET /api/kb-projects/:projectId/skill-api/context/capabilities` (that route in `server/knowledge-base-project-skill-routes.mjs`),
which lists the built-in `vault-docs` tools plus every **enabled and bound** plugin: id, name, description, keywords,
availability, and each tool's `input` schema (with `fields`, and `scope` when the binding has scopes) and `examples`.
Upstream addresses, headers and parameter values are never included.

Command line (`server/skill-assets/potluck.py`, the `tools` and `call` subcommands in `main`):

```sh
python scripts/potluck.py tools                         # one line per tool: plugin, tool, name, available, description
python scripts/potluck.py tools open-meteo-weather      # the plugin's tools with full input schemas, as JSON
python scripts/potluck.py call open-meteo-weather.daily_forecast --arg days=3
python scripts/potluck.py call github-issues.search_issues --json '{"query":"login timeout","type":"issue"}' --arg limit=5
python scripts/potluck.py call ics-calendar.list_events --arg from=2026-12-01 --arg to=2026-12-08 --arg fields=summary,start
```

`--arg k=v` values are converted by the tool's schema (`plugin_arguments`) and override the same key in
`--json`. The answer is JSON: `{ rows, count, truncated, metadata?, fields?, source: { plugin, tool, scope?, fetchedAt } }`.

MCP (`potluck_mcp.py`): each plugin tool is exposed as `<plugin_id with - as _>__<tool>` (`discover_tools`), e.g.
`open_meteo_weather__daily_forecast`, with the same input schema. Restart the MCP client after enabling a plugin so it
reloads the tool list.

When a project's document search matches a plugin's keywords or examples, the search answer includes up to three
`suggestedTools`, so an agent learns about the plugin while looking for something else.

---

## 中文要点

- **插件是什么**：一个 JSON 清单（`server/plugins/<id>.json`），让项目的 Agent 只读查询别的系统里的数据，数据不导入搭伙。搭伙负责校验参数、注入项目参数、加密保存凭据、调用上游、按清单裁剪字段和条数。
- **自带三个示例**，都不用改服务器配置，按项目在管理页「插件」页签启用、填参数：
  - `github-issues`：查绑定仓库的 issue 和 PR（列表、搜索、详情）。参数 `owner`、`repo`，令牌 `token` 选填（不填用未鉴权请求，只能查公开仓库，每个服务器 IP 每小时约 60 次）。搜索固定在绑定仓库内，不许用 `repo:` 等限定词换仓库。
  - `open-meteo-weather`：按项目经纬度查天气，无需密钥；演示参数注入和把按列返回的结果转成行（`output.columnar`）。
  - `ics-calendar`：读项目的日历订阅地址，列出一段时间内的日程。订阅地址等同密码，按密钥加密保存；返回里去掉参会人邮箱；默认不许访问内网地址（`POTLUCK_ICS_ALLOW_PRIVATE=1` 可放开）。
- **清单字段**：逐项见上面 [Manifest reference](#manifest-reference)，以 `server/vault-plugins.mjs` 的 `validateManifest` 为准。新增的能力：参数 `optional`、字符串 `minLength`/`maxLength`/`pattern`、`output.columnar`、环境变量 `${NAME:-默认值}`。
- **中英两版**：人看的字段（插件的 `name`、`description`、`owner`，参数的 `title`、`description`，工具和入参的 `description`）可以是一个字符串（两种语言一样），也可以分语言写 `{ "zh-CN": "…", "en": "…" }`；缺哪种语言先用英文。Agent 看到的是它主人的语言，管理页拿到请求语言的那份，同时带上 `nameIn`、`descriptionIn`、`ownerIn`、`titleIn` 这些每种语言的原文，切换语言不用重新请求。三个示例都写了两版；`examples` 和 `keywords` 照旧是普通字符串，每种语言各写几条。
- **适配器**：`http`（JSON 接口）和 `ics`（日历订阅，`server/plugin-ics.mjs`，自写解析，支持 VEVENT 常用字段、UTC/TZID/全天、常见重复规则；展开不了的规则只列一次并标 `expanded: false`）。
- **项目参数和密钥**：存在 `kb_project_plugins` 表；`secret` 参数用 AES-256-GCM 加密，密钥文件在 `POTLUCK_PLUGIN_KEY_FILE`（要备份）；读回时只显示「已保存」；留空保留，`null` 清除选填凭据。Agent 调用时不能自己传项目参数。
- **本地写插件**：照示例写清单 → 用 `node -e` 看能否加载 → 照 `src/example-plugins.test.mjs` 用本地假服务器写测试 → 重启服务、在管理页启用、用 `potluck.py` 调一次。
- **Agent 怎么用**：`potluck.py tools` 列工具，`potluck.py tools <插件>` 看参数，`potluck.py call <插件>.<工具> --arg k=v` 调用；MCP 里工具名是 `插件id（- 换成 _）__工具名`。启用插件后要重启 MCP 客户端刷新工具列表。
