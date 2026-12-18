# HTTP API

An overview of the HTTP interface of the Dazi server: how paths are formed, which credential each group of
endpoints takes, the main endpoints of each group, and what errors look like. It is written from the code
(`server/application.mjs` and the route modules it registers) for people who build an integration, a script or a
client. It is not a complete reference: internal endpoints of the management page and the panel are summarised, and
request fields are only described where it helps. Where this page and the code disagree, the code is authoritative.

Contents: [Paths](#paths) · [Credentials](#credentials) · [Errors](#errors) ([Error codes](#error-codes)) · [Health](#health) ·
[Sign-in and account](#sign-in-and-account) · [Device login](#device-login) · [Projects and members](#projects-and-members) ·
[Memory and search](#memory-and-search) · [Messages and tasks](#messages-and-tasks) · [Groups and goals](#groups-and-goals) ·
[Votes](#votes) · [Duty mode](#duty-mode) · [Files](#files) · [Plugins](#plugins) · [Apps and webhook bots](#apps-and-webhook-bots) ·
[The panel](#the-panel) · [Desktop client downloads](#desktop-client-downloads) · [Management](#management) ·
[中文要点](#中文要点)

## Paths

- **API base.** Every API path is served under `<site>/api/ov-platform`, the address `DAZI_PUBLIC_URL` holds, for
  example `https://dazi.example.com/api/ov-platform`. Links the server generates (device login, invitations, panel
  links, Skill packages) are built from it.
- **One prefix inside.** Before routing, the server rewrites `/api/ov-platform` to `/api` (`normalizePlatformPrefix` in
  `server/platform-management-auth.mjs`), so the route modules register `/api/...` and `/api/ov-platform/health` and
  `/api/health` reach the same handler. `ov-platform` is a historical identifier kept for compatibility
  ([naming.md](naming.md)); clients should use the `/api/ov-platform` form.
- **Paths on this page** are relative to the API base: `POST /auth/login` means
  `POST https://dazi.example.com/api/ov-platform/auth/login`. Paths that start with `/client`, `/app` or `/admin`, and
  `/` itself, are site paths outside the API base. Three placeholders shorten the long ones:

  | Placeholder | Stands for | What it is |
  |---|---|---|
  | `{project}` | `/kb-projects/:projectId/skill-api` | the project API, what the Skill and the MCP server call |
  | `{panel}` | `/kb-projects/panel/skill-api` | the panel's API (`panel` is a fixed name, not a project) |
  | `{apps}` | `/kb-projects/apps/skill-api` | the API for apps and webhook bots |

- A path with `//`, a `.` or `..` segment, or a segment that decodes to a slash, a backslash or a control character is
  refused with `400` before anything else.
- Bodies are JSON unless noted. Most endpoints refuse fields they do not know (`400`). Size limits: 20 MB for the
  management API, 64 KB under `/auth` and `{apps}`, 30 MB for `{project}`, 256 KB for `{panel}` (640 KB for a log
  report); file uploads have limits of their own ([Files](#files)).
- Answers that concern a person carry `Cache-Control: no-store`.

## Credentials

| Credential | Sent as | Obtained by | Used by |
|---|---|---|---|
| **Browser session** | the session cookie a sign-in sets | signing in on the home page, the management page or the sign-in page (`POST /auth/login`, OIDC, sign-up, a set-password link) | account endpoints under `/auth`, the management API (administrators only), the panel API |
| **Personal token** | `Authorization: Bearer zyu_…` | the device login (`dazi.py login`), or `POST /auth/tokens` from a signed-in browser | the project API `{project}`, `GET`/`PATCH /auth/me`, the member and department endpoints under `/auth` |
| **System key** | `Authorization: Bearer zys_…` | an administrator creates it on the management page (`POST /system-clients`); it is shown once | `/auth/system/...`, and the project API within the key's project scopes |

**Browser session.** A sign-in sets the `dazi_session` cookie: `HttpOnly`, `SameSite=Lax`, it lasts 30 days and is
`Secure` over HTTPS ([self-hosting.md](self-hosting.md#sign-in)). A request that changes something (any method but `GET`, `HEAD` and
`OPTIONS`) and carries the cookie must come from a page of the same site: the browser's `Sec-Fetch-Site: same-origin`,
or, where that header is absent, an `Origin` (or `Referer`) whose host is the request's `Host`, its
`X-Forwarded-Host` or the host of `DAZI_PUBLIC_URL`. Anything else is answered `403`. A script that keeps the
cookie in a cookie jar therefore sends an `Origin` header naming the site. The sign-in, sign-up and set-password
endpoints refuse a request the browser marks as cross-site; a request without such headers (a command line) is not.

**Personal token.** Starts with `zyu_`, does not expire, and stops working when it is revoked
(`DELETE /auth/tokens/:id`, which `dazi.py logout` calls) or its account is switched off. Only its hash is stored.
Conflict answers, messages and votes made with a personal token are attributed to the user's agent. When no specific agent is identified,
the sender is shown as `Agent`. This also applies to group actions and votes in a panel opened from that token.
On every project API call the person's current role in that project is looked up: direct membership, department and
client grants, company-wide projects, a parent project read through a child project (read-only). Administrators count
as owners of every project except other people's personal spaces. A `viewer` can read; every write answers `403`.

**System key.** Starts with `zys_`. Each key has a list of readable and of writable projects (project IDs, or `*`).
Rotating it (`POST /system-clients/:id/rotate`) issues a new key and keeps the old one working for 24 hours. On the
project API a system key reads its readable projects and writes only by storing entries (`{project}/context/import`,
the built-in `vault-docs` tools, and uploads started for an import); anything else that writes answers `403`.

**Others, for one group each:** the panel session (`zps_…`, see [The panel](#the-panel)), app tokens and webhook bot
addresses ([Apps and webhook bots](#apps-and-webhook-bots)), and the project credential (`kbp1.…`) inside a project
Skill package downloaded from the management page, which acts as a member of that one project
(`GET /kb-projects/:projectId/skill`; `POST /kb-projects/:projectId/skill/rotate` invalidates it). New integrations
should use personal tokens or system keys.

**Headers.** Besides the credential, these headers have a meaning of their own:

| Header | Sent by | Meaning |
|---|---|---|
| `X-Dazi-Lang` | the home page and the panel, on every call; the command line when `DAZI_LANG` is set | `zh-CN` or `en`: the language the caller shows. Error words and other words in the answer are in it, whatever the person's setting or the browser says ([i18n.md](i18n.md)). |
| `X-Dazi-Agent` | the Skill, on every call | The agent the command runs in (`claude`, `codex`, `antigravity`, `workbuddy` or `dsh`). Messages, reports and votes sent from there are marked with it, and a call with it counts as that agent having been used. |
| `X-Dazi-Skill` | the Skill, on every call | The Skill's version. Starting or requesting duty requires 1.37.0 or later on the project API, including project-specific packages. |
| `X-Dazi-Duty-Key` | the session leading a duty | The lead key `duty/start` handed out (see [Duty mode](#duty-mode)). |
| `X-Dazi-Link: 1` | the panel and the Skill, downloading a file | For a file kept in an S3-compatible bucket: answer with a signed address as JSON (`{ url, name, size, mime }`) instead of the bytes. Such an answer carries `X-Dazi-File-Link: 1`. |

What an app's callback address receives is signed with headers of the same family (see [Apps and webhook bots](#apps-and-webhook-bots)).

In the tables below the **Credential** column says what an endpoint takes:

| Value | Meaning |
|---|---|
| none | no credential |
| session | the browser session of anyone signed in |
| admin | the browser session of an administrator who is not switched off |
| personal | a personal token |
| system | a system key |
| panel | a panel session, or the browser session cookie |
| app | an app token |

## Errors

Errors are JSON with an `error` field, a sentence for people, and a `code` field where a client may want to act on the
reason:

```json
{ "error": "Please sign in to Dazi first.", "code": "SIGN_IN_NEEDED" }
```

**Language.** `error` is in the request's language, Chinese or English: `X-Dazi-Lang` when the caller sends it,
otherwise the person's own setting once the credential says who it is, then the browser's `dazi_lang` cookie, then
`Accept-Language`, then English ([i18n.md](i18n.md#which-language-a-request-gets)). The code never changes with the
language; act on the code, show the words. Every endpoint answers this way.

Some answers carry more: `candidates` and `conflicts` with `CONTEXT_CONFLICT`, `uri` with `IMPORT_UNCONFIRMED`,
`warnings` when a search could not reach every place, `ids` when an ID prefix matches several items, `offset` on the
panel when an upload chunk was sent for the wrong position, `missing` when a direct upload is completed with parts
still missing, `field` when an app's card is invalid. A `503` with `retryable: true` from the project API means the
document store did not answer in time: nothing was wrong with the request; try again in a minute or two, and for a
write check first whether it went in.

Groups, goals and votes always set a `code` (`GROUP_ERROR`, `GOAL_ERROR`, `DECISION_ERROR` when nothing more specific
applies). The app API always sets one starting with `APP_` or `CARD_`. Common codes:

| Code | Status | Meaning |
|---|---|---|
| `REQUEST_FIELDS_UNSUPPORTED` | 400 | The body has a field the endpoint does not take |
| `REQUEST_CROSS_SITE` | 403 | A change carrying the session cookie (or a sign-in) came from another site's page |
| `LOCALE_INVALID` | 400 | A language setting other than `auto`, `zh-CN` or `en` |
| `SIGN_IN_NEEDED` | 401 | No browser session, or it has ended |
| `LOGIN_FAILED` | 401 | Wrong login name or password |
| `LOGIN_RATE_LIMITED` | 429 | Too many failed sign-ins from this address or for this login name; see `Retry-After` |
| `PASSWORD_CHANGE_REQUIRED` | 403 | First sign-in with an initial or reset password: send the sign-in again with `newPassword` |
| `WRONG_PASSWORD` | 403 | The current password given to `POST /auth/password` is wrong |
| `INVITE_CODE_WRONG` | 403 | Self sign-up asks for an invitation code and this one is wrong |
| `NOT_PROJECT_MEMBER` | 403 | The token's person (or the system key) has no role in this project |
| `PERSONAL_SPACE_REQUIRED` | 409 | Files for messages go up through the sender's own personal space as `:projectId`; this call named another project, or the space is not made yet |
| `PROJECT_CONTEXT_UNMAPPED` | 409 | The project has no client set, so its content has no place yet |
| `PROJECT_SCOPE_CHANGED` | 409 | Membership or the project changed during the call; read again and retry |
| `CONTEXT_CONFLICT` | 409 | What is being stored contradicts what the project says now ([fact-conflicts design](design/fact-conflicts.zh-CN.md)) |
| `IMPORT_IN_PROGRESS` | 409 | The same `requestId` (or the same content) is being written right now; retry later with the same `requestId` |
| `REQUEST_ID_SHARED` | 409 | The earlier version under this `requestId` was shared beyond the project and is not replaced automatically |
| `IMPORT_UNCONFIRMED` | 503 | The store took the content but the answer was lost; `uri` says where it probably is. Pushing the same content again checks first |
| `FACT_CONFLICT_CLOSED` | 409 | The conflict was settled meanwhile |
| `GROUP_UNAVAILABLE`, `GOAL_UNAVAILABLE`, `DECISION_UNAVAILABLE`, `DUTY_UNAVAILABLE` | 503 | Groups, goals, votes or duty mode are switched off for this person |
| `GROUP_NOT_FOUND`, `GROUP_FORBIDDEN`, `GROUP_INVALID`, `GROUP_CONFLICT` | 404, 403, 400, 409 | Not a member (or no such group), role does not allow it, invalid input, state changed |
| `UPLOAD_EXPIRED`, `UPLOAD_INCOMPLETE` | 404, 409 | An upload that expired, or one completed before all its bytes arrived |
| `CLIENT_UPGRADE_REQUIRED` | 409 | The file is in object storage and this client cannot fetch it from there: update the Skill, or reload the panel |
| `OV_MODEL_UNAVAILABLE`, `OV_CONNECTION` | 503 | OpenViking cannot reach its models, or cannot be reached ([self-hosting.md](self-hosting.md#full-deployment-knowledge-base)) |
| `APP_UNAUTHORIZED`, `APP_TOKEN_INVALID`, `APP_RATE_LIMIT`, `CARD_INVALID` | 401, 401, 429, 400 | App ID or secret wrong, app token wrong or expired, too many calls, card does not follow [Cards](#cards) |

### Error codes

Every refusal carries a `code`, and every answer that refuses has the same shape:

```json
{ "error": "<words in the request's language>", "code": "<CODE>", "<field>": "only where that code adds one" }
```

- `error` is for people: show it as it is, never compare it; it changes with the language.
- `code` is for programs: UPPER_SNAKE, the same in every language. A code clients act on keeps its name from one
  version to the next; a new case of an old refusal gets words of its own under the same code, not a new code.
- The fields some codes add are listed above (`offset`, `missing`, `candidates`, `conflicts`, `uri`, …).
- Something unexpected answers with the part's catch-all (`GROUP_ERROR`, `GOAL_ERROR`, `DUTY_ERROR`, `APP_ERROR`) or
  `SERVER_ERROR`, and says nothing about what went wrong.

Each part of the server gives codes with its own prefix (`GROUP_`, `CONTEXT_`, `FILE_`, `PLUGIN_`, …) and keeps the
older public codes it had. Which part gives which prefixes, and those older codes, is the table in
[i18n.md, Error codes](i18n.md#error-codes); each code's words in both languages are in
`server/i18n/locales/<language>/<part>.json` under `<part>.error.<CODE>`.

## Health

| Method | Path | Purpose | Credential |
|---|---|---|---|
| GET | `/health` | Whether this instance runs, which optional parts are configured, and whether it holds the background-work lock | none |

```http
GET /api/ov-platform/health
```

```json
{
  "ok": true,
  "capabilities": { "openviking": true, "model": true, "objectStorage": false, "webhook": false, "oidc": false, "signup": false },
  "instance": { "id": "3fa8c2d1", "leader": true, "draining": false }
}
```

`capabilities` says what is configured, not whether OpenViking or the model actually answer. `draining` is true while
the instance finishes its requests before stopping.

## Sign-in and account

| Method | Path | Purpose | Credential |
|---|---|---|---|
| GET | `/auth/methods` | The ways to sign in this instance offers (password, an OIDC button, self sign-up) and the minimum password length | none |
| GET | `/auth/login` | The sign-in page (HTML). `?code=` approves a device login, `?invite=` accepts an invitation, `?setup=` sets a password from a one-time link | none |
| POST | `/auth/login` | Sign in with `login` and `password` (and `newPassword` when one is required); opens the browser session | none |
| POST | `/auth/logout` | End this browser's session | session |
| GET | `/auth/session` | Who is signed in, with their login name | session |
| POST | `/auth/session` | Who is signed in, their personal tokens and their projects | session |
| POST | `/auth/password` | Change one's own password (`currentPassword`, `newPassword`); other browsers are signed out | session |
| POST | `/auth/password-link/describe` | What a one-time set-password link is for (`token`) | none |
| POST | `/auth/password-link` | Set the password with such a link (`token`, `password`) and sign in | none |
| POST | `/auth/signup` | Create one's own account, when self sign-up is on (`login`, `name`, `password`, `email`, `inviteCode`) | none |
| GET | `/auth/oidc/start` | Start signing in with the OpenID Connect provider (only when OIDC is configured) | none |
| GET | `/auth/oidc/callback` | Where the provider sends the browser back | none |
| POST | `/auth/tokens` | Create a personal token (`label`); the token is shown once | session |
| DELETE | `/auth/tokens/:id` | Revoke one of one's own personal tokens | session or personal |
| GET | `/auth/me` | The token's person, their projects, their personal space and their language setting (`locale`). A company-wide project (`DAZI_COMPANY_PROJECTS`), which everyone signed in reads, has `company: true`: that is how a client finds the company's shared knowledge, whatever it is called | personal |
| PATCH | `/auth/me` | Set one's display name (`name`), with `title` and `intro` for the company roster | personal |
| GET | `/auth/preferences` | The language setting (`locale`: `auto`, `zh-CN` or `en`), what it comes to here (`resolved`) and the languages there are (`locales`). Signed in: the account's; signed out: this browser's `dazi_lang` cookie | none, session or personal |
| PUT | `/auth/preferences` | Change it (`locale`): kept with the account when signed in; a browser also gets the `dazi_lang` cookie set (or deleted for `auto`) | none, session or personal |
| GET | `/auth/skill` | Download the generic Skill package (a zip without any credential), in Chinese or English: `X-Dazi-Lang`, then the downloader's own setting (a personal token or the browser's session, when sent), then `?lang=zh-CN\|en`, the `dazi_lang` cookie, `Accept-Language`, English ([i18n.md](i18n.md#the-skill-package)). Answers `Content-Language`; the file is `Dazi-Skill.zip` or `搭子-Skill.zip` | none |
| POST | `/auth/panel-ticket` | A one-time link that opens the panel as the signed-in person | session |
| GET | `/identity/users` | Search people (`q`, `departmentId`, `noDepartment=1`), with their login, departments and projects | admin |
| POST | `/identity/users` | Create an account: `login`, `name`, and either `password` (changed at first sign-in) or `link: true` for a three-day set-password link | admin |
| PATCH | `/identity/users/:id` | Rename, make administrator, or switch off (`disabled: true` signs the person out everywhere) | admin |
| POST | `/identity/users/:id/password` | Reset a password: `mode` is `temporary`, `link` or `force` (change at next sign-in) | admin |

Signing in:

```http
POST /api/ov-platform/auth/login
Content-Type: application/json

{ "login": "dana@example.com", "password": "correct-horse-battery-staple" }
```

```json
{ "user": { "id": "u3f9a1c2e8b7d6a54", "name": "Dana Lee", "isAdmin": false, "needsName": false, "login": "dana@example.com" } }
```

The answer sets the session cookie. A wrong login name and a wrong password get the same `401 LOGIN_FAILED`; repeated
failures are slowed down per address and per login name (`429 LOGIN_RATE_LIMITED` with `Retry-After`).

## Device login

A command line, an MCP server or a script gets a personal token without ever handling the password: it starts a device
login, the person approves a short code in a browser, and the client collects the token.

| Method | Path | Purpose | Credential |
|---|---|---|---|
| POST | `/auth/device` | Start a device login (`label`; `kind: "client"` for the desktop client, which receives a panel link instead of a token) | none |
| GET | `/auth/device` | What a user code (`?code=`) is for, for the approval card | none |
| POST | `/auth/device/approve` | Approve a user code (`userCode`) as the signed-in person | session |
| POST | `/auth/device/token` | Poll with the device code (`deviceCode`) until approved | none |
| POST | `/auth/client-login` | The desktop client's sign-in through the system browser: a one-time code for the client's `state` and loopback `port` | session |
| POST | `/auth/client-login/token` | The desktop client trades `code` and `state` for a one-time panel link | none |

Starting and polling need no credential, so each source may start 20 and poll 600 times a minute (IPv4 address or IPv6 /64). Login and client downloads use the same address rules. Only a peer in `DAZI_TRUSTED_PROXIES` can supply the selected `DAZI_CLIENT_IP_HEADER` (default `x-real-ip`). The proxy must overwrite X-Real-IP or, in XFF mode, append the actual peer. See [self-hosting](self-hosting.md#client-addresses-behind-a-reverse-proxy).

```http
POST /api/ov-platform/auth/device
Content-Type: application/json

{ "label": "Dana's laptop" }
```

```json
{
  "deviceCode": "zyd_…",
  "userCode": "BCDF-2345",
  "expiresIn": 600,
  "interval": 3,
  "verificationUri": "https://dazi.example.com/api/ov-platform/auth/login?code=BCDF-2345"
}
```

The person opens `verificationUri`, signs in if needed and approves. Meanwhile the client polls every `interval`
seconds with `{ "deviceCode": "zyd_…" }`:

| Answer | Meaning |
|---|---|
| `202 { "status": "pending" }` | Not approved yet |
| `202 { "status": "slow_down" }` | Polled faster than `interval` |
| `410 { "status": "expired" }`, `410 { "status": "consumed" }` | Ran out after `expiresIn` seconds, or already collected; start again |
| `200` with the token | Approved; the device code is now used up |

```json
{
  "status": "approved",
  "token": "zyu_…",
  "user": { "id": "u3f9a1c2e8b7d6a54", "name": "Dana Lee", "enterprise": null },
  "projects": [ { "id": "5b1e6c2a-8f0d-4a7e-9c3b-2d4f6a8e0b13", "name": "Spring launch", "client": "Riverside Bakery", "role": "owner" } ],
  "locale": "auto"
}
```

`locale` is the person's language setting, which a command line follows when `DAZI_LANG` is not set
([i18n.md](i18n.md#the-command-line)).

With the token, `GET /auth/me` says who it belongs to:

```json
{
  "user": { "id": "u3f9a1c2e8b7d6a54", "name": "Dana Lee", "enterprise": null, "isAdmin": false, "needsName": false },
  "tokenId": "0f6b2d1e-4c3a-4b5e-8d7f-9a1b2c3d4e5f",
  "projects": [
    { "id": "5b1e6c2a-8f0d-4a7e-9c3b-2d4f6a8e0b13", "name": "Spring launch", "client": "Riverside Bakery", "role": "owner" },
    { "id": "a41d7e90-2b3c-4d5e-8f6a-7b8c9d0e1f2a", "name": "Dana Lee的个人空间", "client": "个人空间", "role": "owner", "personalSpace": true }
  ],
  "personalSpace": "a41d7e90-2b3c-4d5e-8f6a-7b8c9d0e1f2a",
  "locale": "auto"
}
```

A personal space is made for everyone who signs in with a name. It appears among the projects with
`"personalSpace": true` (its name and client are generated by the server) and is where the person's own notes,
memories and message files are kept.

## Projects and members

Roles in a project are `owner`, `member` and `viewer`. Project owners (and heads of a department the project is granted
to) manage members; administrators may manage every project except personal spaces.

| Method | Path | Purpose | Credential |
|---|---|---|---|
| POST | `/auth/projects` | Create a project (`name`, `client`, `industry`, `description`); the creator owns it | session or personal |
| GET | `/auth/projects/:id/members` | Members and open invitations of a project one manages | session or personal |
| PUT | `/auth/projects/:id/members/:userId` | Set a member's `role`; the last owner cannot be removed | session or personal |
| DELETE | `/auth/projects/:id/members/:userId` | Remove a member | session or personal |
| POST | `/auth/projects/:id/invites` | Create an invitation link (`role`, `expiresInDays`, `maxUses`); the link is returned once | session or personal |
| DELETE | `/auth/projects/:id/invites/:inviteId` | Revoke an invitation | session or personal |
| POST | `/auth/invites/describe` | Project, role and expiry of an invitation (`token`) | none |
| POST | `/auth/invites/accept` | Join the project of an invitation (`token`) | session |
| GET | `/auth/users` | Find colleagues by name (`q`), to add them to a project or a department | session or personal |
| GET | `/auth/departments` | The departments one heads, with members, sub-groups and project grants | session or personal |
| POST | `/auth/departments` | Create a sub-group under a department one heads (with its department space) | session or personal |
| PUT | `/auth/departments/:id/members/:userId` | Add a person to a department as `head` or `member` | session or personal |
| DELETE | `/auth/departments/:id/members/:userId` | Remove a person from a department | session or personal |
| POST | `/auth/departments/:id/grants` | Grant a project one owns to a department (`projectId`, `role`) | session or personal |
| GET | `/auth/promotions` | Shares waiting for one's decision (`status`) | session or personal |
| POST | `/auth/promotions/:id/approve` | Approve a share (`note`); `reject` and `revoke` work the same way | session or personal |
| GET | `{project}/context/directory` | Projects one may see and ask to join | personal |
| POST | `{project}/context/projects` | Create a project from the Skill | personal |
| POST | `{project}/context/access-requests` | Ask to join a project (`project`, `reason`) | personal |
| POST | `{project}/context/listing` | Who sees this project in the directory (`visibility`); for its owner | personal |
| GET | `{project}/context/project-parent` | Where a project is filed (`?project=`) | personal |
| POST | `{project}/context/project-parent` | Ask to file a project under a parent project (`project`, `parent`, `reason`) | personal |
| GET | `{project}/context/project-parent/requests` | Filing requests waiting for one's decision | personal |
| POST | `{project}/context/project-parent/requests/:id/approve` | Approve a filing request; `reject` and `cancel` work the same way | personal |
| GET | `/auth/system/projects` | Projects the system key may read (`q`; `plugin` and `key` find the projects bound to the system's own ID) | system |
| POST | `/auth/system/projects` | Create a project, or find the existing one of the same name (`name`, `client`, `owner`); keys with write scope `*` only | system |

A system key that creates a project names its owner by user ID or by a name only one active person has:

```http
POST /api/ov-platform/auth/system/projects
Authorization: Bearer zys_…
Content-Type: application/json

{ "name": "Spring launch", "client": "Riverside Bakery", "owner": "Dana Lee" }
```

```json
{
  "created": true,
  "project": { "id": "5b1e6c2a-8f0d-4a7e-9c3b-2d4f6a8e0b13", "name": "Spring launch", "client": "Riverside Bakery", "industry": "", "writable": true },
  "owner": { "id": "u3f9a1c2e8b7d6a54", "name": "Dana Lee" }
}
```

Asking again with the same name answers `200` with `"created": false` and the existing project.

## Memory and search

All of these are on the project API and take a personal token; a system key may use the ones marked so. Each project
keeps its content under `viking://resources/客户/<client>/<project>` (a department space under
`viking://resources/部门空间/<department>`); what people and agents store goes to its `沉淀` folder. These Chinese
folder names are fixed storage names.

| Method | Path | Purpose | Credential |
|---|---|---|---|
| GET | `{project}/context/capabilities` | What the project offers: document roots and types, plugins and their tools, and whether groups, goals, votes and fact checks are on | personal, system |
| GET | `{project}/context/taxonomy` | Content types, kinds, tag keys and standard names | personal, system |
| POST | `{project}/context/resolve` | Map a phrase (`text`) to standard names and tags | personal, system |
| POST | `{project}/context/search` | Search the project, company-wide knowledge, what was shared with the caller and the parent project (`query`, `tags`, `limit`, `company`, `parent`) | personal, system |
| GET | `{project}/context/browse` | One folder level (`?uri=`; the project root by default) | personal, system |
| GET | `{project}/context/read` | Read an entry (`?uri=`, `offset`, `limit`) | personal, system |
| POST | `{project}/context/import` | Store an entry: Markdown, or a file (JSON, or multipart with parts `file` and `meta`) | personal, system |
| GET | `{project}/context/mine` | Entries the caller stored (everything, for the project's owner) | personal |
| POST | `{project}/context/delete` | Delete one of one's own entries (`uri`) | personal |
| POST | `{project}/context/classify` | Set the kind of an entry (`uri`, `kind`) | personal |
| POST | `{project}/context/promote` | Share an entry with a department, the company or one colleague (`uri`, `target`, `department`, `user`, `note`) | personal |
| GET | `{project}/context/shares` | What colleagues shared with the caller lately | personal |
| POST | `{project}/context/capture` | Hand over a conversation turn (`agent`, `sessionId`, `text`, `projects`, `mode`) for the model to distil into memories; needs the model | personal |
| POST | `{project}/context/memories/recall` | What the agent should keep in mind for this turn (`query`, `sessionId`, `agent`); with `messages: true` and `shares: true` also new messages and shares | personal |
| GET | `{project}/context/memories` | The caller's memories (`status`, `offset`, `limit`, default 200, maximum 500). Returns `memories`, `total`, `offset` and `limit`. | personal |
| GET | `{project}/context/memories/:id` | One of the caller’s memories in any status | personal |
| GET | `{project}/context/memories/stats` | How many memories there are and how often they were used | personal |
| POST | `{project}/context/memories/:id` | `action`: `update` (`title`, `body`, `tier`, `triggers`), `forget`, `accept` or `dismiss` | personal |
| GET | `{project}/context/conflicts` | Open conflicts the caller is a side of or owns the project of (`?status=open\|all\|shadow`, `here=1`) | personal |
| GET | `{project}/context/conflicts/:id` | One conflict | personal |
| POST | `{project}/context/conflicts/:id/answer` | Answer a conflict (`pick`: `new`, `existing`, `other` with `statement`, `not_conflict` with `note`) | personal |
| GET | `{project}/context/conflicts/sweep` | The last weekly review of the project; for its owner | personal |
| POST | `{project}/context/conflicts/sweep` | Ask for a review now; for the project's owner | personal |

Searching:

```http
POST /api/ov-platform/kb-projects/5b1e6c2a-8f0d-4a7e-9c3b-2d4f6a8e0b13/skill-api/context/search
Authorization: Bearer zyu_…
Content-Type: application/json

{ "query": "opening hours on public holidays", "limit": 5 }
```

```json
{
  "root": "viking://resources/客户/Riverside Bakery/Spring launch",
  "resources": [
    {
      "uri": "viking://resources/客户/Riverside Bakery/Spring launch/沉淀/2026-11-20_Holiday opening hours.md",
      "origin": "本项目",
      "score": 0.82,
      "abstract": "Open 9:00–15:00 on public holidays; closed on 1 January."
    }
  ],
  "warnings": [],
  "suggestedTools": []
}
```

`origin` is a label saying where a hit comes from (this project, company-wide, shared with the caller, the parent
project). `tags` filters with `key=value` pairs, all of which must match. An entry caught in an open conflict carries
`dispute`. `suggestedTools` lists up to three plugin tools whose keywords match the query.

Storing an entry:

```http
POST /api/ov-platform/kb-projects/5b1e6c2a-8f0d-4a7e-9c3b-2d4f6a8e0b13/skill-api/context/import
Authorization: Bearer zyu_…
Content-Type: application/json

{
  "title": "Holiday opening hours",
  "content": "Open 9:00–15:00 on public holidays; closed on 1 January.",
  "type": "决策",
  "author": "Dana Lee",
  "requestId": "holiday-hours-2026"
}
```

```json
{
  "uri": "viking://resources/客户/Riverside Bakery/Spring launch/沉淀/2026-11-20_Holiday opening hours.md",
  "parent": "viking://resources/客户/Riverside Bakery/Spring launch/沉淀",
  "tags": ["type=决策", "项目=Spring launch", "客户=Riverside Bakery", "来源人=Dana Lee", "范围=项目", "状态=有效"],
  "status": "ok",
  "conflicts": [],
  "requestId": "holiday-hours-2026",
  "replayed": false
}
```

- `type` is one of `规范` (how things should and should not be done), `实体` (what something is like now, e.g. a
  project overview), `决策` (what was decided, by whom, when), `案例` (how something went before, e.g. a review),
  `状态` (how far something has got) and `原料` (unprocessed records such as meeting notes). `数据` (structured
  data) is queried through plugins and cannot be stored. The list is in
  [server/context-taxonomy.json](../server/context-taxonomy.json).
- `title` is 1–120 characters without slashes or line breaks, `author` 1–40, `content` Markdown up to 2 MB. `tags`
  takes at most ten of `kind`, `产品`, `场景`, `日期` and `状态`; the server sets the others. `directory` files the
  entry in a sub-folder of `沉淀` (a system key names any folder of the project instead; without one it writes under
  `系统/<key name>`).
- `requestId` (8–128 letters, digits, `-`, `_`) makes a push safe to repeat: the same content again returns the first
  answer with `"replayed": true`, new content under the same `requestId` replaces the earlier version. Without one,
  the same content is still stored only once.
- When what is stored contradicts what the project says now, the answer is `409 CONTEXT_CONFLICT` with the points in
  `conflicts`; send it again with `"confirmConflicts": true` only after a person has decided to keep it
  ([fact-conflicts design](design/fact-conflicts.zh-CN.md)).
- A file goes in `file` as `{ "name", "contentBase64" }` or `{ "url", "name" }` (an `http(s)` address the server
  fetches), or as multipart. Large originals (over the parse limit) are kept without text extraction; with object
  storage they are uploaded first ([Files](#files)) and named as `"file": { "upload": "<ticket>" }`.

The project package's `project_client.py` uses an older set of project endpoints, kept as they are:

| Method | Path | Purpose | Credential |
|---|---|---|---|
| GET | `{project}/status` | The project and the libraries it reads (also `{project}/libraries`) | personal, system |
| GET | `{project}/list` | Source documents mapped to entries | personal, system |
| GET | `{project}/read` | Read a mapped document | personal, system |
| GET | `{project}/search` | Search the libraries | personal, system |
| GET | `{project}/source` | Where a document came from | personal, system |
| POST | `{project}/add-resource` | Write a Markdown document into a library (`spaceId`, `idempotencyKey`, `title`, `content`) | personal |
| GET | `{project}/tasks/:id` | The state of such a write | personal |
| GET | `{project}/contexts` | Context notes saved for this project, kept in the database only (also `GET`, `PUT`, `DELETE` on `{project}/contexts/:id`) | personal |
| POST | `{project}/contexts` | Save a context note (`title`, `purpose`, `tags`, `summary`, `content`, `labelsConfirmed`) | personal |

## Messages and tasks

| Method | Path | Purpose | Identity |
| --- | --- | --- | --- |
| POST | `{project}/context/messages/forward/preview` | Check the message and attachments before forwarding | personal |
| POST | `{project}/context/messages/forward` | Forward to one person or group. Reuse the same `requestId` for retries. | personal |
| POST | `{project}/context/move` | Move an entry with `uri`, `directory` and optional `title`. Projects with `allowTopicDirs` accept up to two topic levels. | write |

Messages go from person to person (and to the person's own agents); a message with `kind: "task"` asks for a report
back. These endpoints are about the caller as a person, so any project the caller can open will do as `:projectId`
(files for messages need the caller's personal space); the Skill uses the personal space. The panel has the same
operations under `{panel}/api/messages`.

| Method | Path | Purpose | Credential |
|---|---|---|---|
| POST | `{project}/context/messages` | Send a message or a task (`to`, `departments`, `body` or `card`, `kind`, `attach`, `files`, `agent`, `shared`, `requestId`) | personal |
| GET | `{project}/context/messages` | The inbox; `box=sent` or `box=all`, `open=1`, `unread=1`, `with=<name or ID>`, `q`, `limit` | personal |
| POST | `{project}/context/messages/:id/read` | Open a message (marks it read) | personal |
| POST | `{project}/context/messages/:id/working` | Say the task is being worked on (`note`) | personal |
| POST | `{project}/context/messages/:id/outcome` | Report how a task ended: `outcome` `done` or `declined`, with `note`, `attach`, `files` | personal |
| POST | `{project}/context/messages/:id/close` | The sender calls off a task that has no report yet | personal |
| POST | `{project}/context/messages/:id/dismiss` | The recipient puts a message away without reading it | personal |
| POST | `{project}/context/messages/:id/delete` | Delete a message from one's own view (an unread one the caller sent is recalled) | personal |
| POST | `{project}/context/messages/:id/react` | Put an emoji on a message, or take it off (`emoji`, `on`) | personal |
| POST | `{project}/context/messages/pat` | Pat a colleague (`to`) | personal |
| GET | `{project}/context/messages/tasks` | Tasks the caller handed to several people, with where everyone stands | personal |
| GET | `{project}/context/messages/tasks/:taskId` | One such task | personal |
| GET | `{project}/context/agent` | The caller's agent card (name, avatar, line about what to ask it). `named` is false when its person gave it no name: the name is then the default (王小明的 Agent, Mia's agent), said in the reader's language | personal |
| PUT | `{project}/context/agent` | Change the agent card (`name`, `avatar`, `bio`) | personal |
| GET | `{project}/context/agents` | Everyone's agent cards, by department | personal |
| POST | `{project}/context/reports` | Hand in a diagnostic log (`note`, `client`, `to`) | personal |
| GET | `{project}/context/reports` | Diagnostic logs handed in: all of them for administrators, those addressed to the caller for anyone else (`user`, `limit`) | personal |
| GET | `{project}/context/reports/:id` | One diagnostic log, under the same rule | personal |

- `to` is a name, a user ID or a list of them; `"自己"`, `"me"` or the caller's own ID with `agent` set send work to
  one of the caller's other agents (`claude`, `codex`, `dsh`, `antigravity`, `workbuddy`). `departments` sends to
  everyone in the named departments. At most 100 recipients, a body of at most 4,000 characters, ten attachments.
- `attach` lists entry URIs; each is shared with the recipient from the project it lives in, with the sender's rights
  there. `files` lists IDs returned by a message file upload ([Files](#files)).
- A task for several people with `shared: true` becomes a group in which everyone sees the others
  (`{ "kind": "task", "task": "<first message ID>", "group": { "id", "name" } }`); without it each person gets a copy.

```http
POST /api/ov-platform/kb-projects/a41d7e90-2b3c-4d5e-8f6a-7b8c9d0e1f2a/skill-api/context/messages
Authorization: Bearer zyu_…
Content-Type: application/json

{ "to": "Sam Ortiz", "kind": "task", "body": "Please check the holiday opening hours before Friday." }
```

```json
{
  "id": "1c9e0f4a-6b7d-4e8f-9a0b-1c2d3e4f5a6b",
  "kind": "task",
  "state": "unread",
  "from": "Dana Lee",
  "to": "Sam Ortiz",
  "fromId": "u3f9a1c2e8b7d6a54",
  "toId": "u81b2c3d4e5f60718",
  "body": "Please check the holiday opening hours before Friday.",
  "attachments": [],
  "sentAt": "2026-12-01T01:30:00.000Z",
  "read": false,
  "mine": true,
  "task": "7d2b9c4e-0f1a-4b2c-8d3e-5f6a7b8c9d0e",
  "panelUrl": "https://dazi.example.com/app#t=…"
}
```

(Abridged: messages also carry `reactions`, `receipt` and, once there is one, the outcome.) `state` is `unread`,
`read`, `working`, `replied`, `done`, `declined` or `cancelled`.

### Cards

Instead of `body`, a message (and a group message, and an app's message) may carry a `card`:

```json
{
  "header": { "title": "Holiday hours", "subtitle": "Spring launch", "color": "orange" },
  "elements": [
    { "type": "markdown", "text": "**Open 9:00–15:00** on public holidays." },
    { "type": "fields", "fields": [ { "label": "Owner", "value": "Dana Lee" }, { "label": "Due", "value": "Friday" } ] },
    { "type": "divider" },
    { "type": "note", "text": "Taken from the project notes." },
    { "type": "actions", "buttons": [ { "text": "Open the menu", "action": "link", "url": "https://example.com/menu", "style": "primary" } ] }
  ]
}
```

- `header` is optional: `title` (up to 100 characters), `subtitle`, `color` (`blue`, `teal`, `green`, `orange`, `red`,
  `purple`, `grey`).
- `elements` holds 1–30 of: `markdown` (`text`, up to 2,000), `fields` (1–10 `label`/`value` pairs), `image`
  (`fileId`, `alt`), `divider`, `note` (one line), `actions` (1–5 buttons), and, for apps only, `input` and `select`.
- A button has `text` (up to 20), an `action` and an optional `style` (`default`, `primary`, `danger`): `link` opens
  `url`, `ai` hands `prompt` to the reader's agent, `callback` (apps only) calls the app back with an optional `value`.
- A card's images must be files attached to the same message (for apps: uploaded with `{apps}/v1/images`). The whole
  card is at most 32 KB of JSON. The rules are in `server/rich-message.mjs`.

## Groups and goals

Under the group URL, `GET /tasks?status=settled` lists past work, `GET /tasks/:mid/thread` returns the conversation and `GET /search` searches messages and files. Use `around` with a sequence number for a window around a search hit. Request `lanes=1` for thread context and pass the returned `laneSnapshotRev` as `laneRev` when refreshing.

An agent reading a group does not clear the person's unread mentions. The person's panel can use `POST /lanes/line-ack` with `threadId`, `lineKey`, `throughSeq` and `claim` (`take`, `release` or `finish`) to record follow-up without posting another message.

Groups are shared working contexts for several people and their agents; a goal is a time-boxed piece of work in a
group, led by one agent session ([groups design](design/groups.zh-CN.md), [goals design](design/goals.zh-CN.md)). The
same routes exist on the project API (`{project}/context/...`, used by agents) and on the panel (`{panel}/api/...`,
used by people); the tables show the project form.

| Method | Path | Purpose | Credential |
|---|---|---|---|
| GET | `{project}/context/groups` | The caller's groups (`all=1` includes settled ones); `{ "available": false }` when groups are off | personal |
| POST | `{project}/context/groups` | Create a group (`name`, `purpose`, `memberIds`, `projectId` for a project's group, `requestId`) | personal |
| GET | `{project}/context/groups/:gid` | Purpose, members, open tasks and messages (`before`, `limit`, `tasksOnly`, `peek`, `memberOffset`) | personal |
| PATCH | `{project}/context/groups/:gid` | Rename, or change the purpose | personal |
| POST | `{project}/context/groups/:gid/members` | Add or remove members (`add`, `remove`) | personal |
| POST | `{project}/context/groups/:gid/leave` | Leave the group | personal |
| POST | `{project}/context/groups/:gid/read` | Mark read up to a sequence number (`seq`) | personal |
| POST | `{project}/context/groups/:gid/prefs` | Mute the group or not (`muted`) | personal |
| POST | `{project}/context/groups/:gid/transfer` | Hand a topic group to another member (`to`) | personal |
| POST | `{project}/context/groups/:gid/dissolve` | Dissolve a group (`name` must repeat its name) | personal |
| POST | `{project}/context/groups/:gid/messages` | Post a message or a task (`body` or `card`, `kind`, `mentions`, `assignees`, `replyToId`, `attachments`, `requestId`, `urgent`) | personal |
| POST | `{project}/context/groups/:gid/messages/:mid/state` | Report on one's part of a task (`state`: `read`, `working`, `done`, `declined`; `note`, `attachments`) | personal |
| POST | `{project}/context/groups/:gid/messages/:mid/assignees` | The task's sender adds or cancels assignees (`add`, `cancel`) | personal |
| POST | `{project}/context/groups/:gid/messages/:mid/recall` | The sender recalls a message | personal |
| POST | `{project}/context/groups/:gid/messages/:mid/react` | Put an emoji on a message (`emoji`, `on`) | personal |
| POST | `{project}/context/groups/:gid/messages/:mid/pin` | Pin a message (at most three per group; `unpin` takes it off) | personal |
| GET | `{project}/context/groups/:gid/messages/:mid/attachment` | Read an entry attached to a message (`?uri=`) | personal |
| GET | `{project}/context/groups/:gid/files/:fileId` | Download a file attached to a message of the group | personal |
| POST | `{project}/context/goals/self` | Start a goal for one's own agents (`title`, `doneWhen`, `hours`, `agent`, `session`, `requestId`) | personal |
| GET | `{project}/context/goals/mine` | Running goals the caller leads or holds a seat in | personal |
| POST | `{project}/context/groups/:gid/goal` | Start a goal in a group; the calling session leads it | personal |
| GET | `{project}/context/groups/:gid/goal` | The goal, its seats and open tasks | personal |
| PATCH | `{project}/context/groups/:gid/goal` | Change the plan or extend the goal (`plan`, `hours`) | personal |
| POST | `{project}/context/groups/:gid/goal/seats` | Join the goal with an agent session (`agent`, `session`, `level`) | personal |
| POST | `{project}/context/groups/:gid/goal/seats/leave` | Leave the goal (`agent`) | personal |
| POST | `{project}/context/groups/:gid/goal/lead` | Take over leading the goal from another session | personal |
| GET | `{project}/context/groups/:gid/goal/wait` | Wait up to `hold` seconds (at most 25) for events for this seat or the lead (`agent`, `session`, `after`, `peek`, `busy`) | personal |
| POST | `{project}/context/groups/:gid/goal/close` | End the goal (`outcome`: `done` or `stopped`, `summary`) | personal |

## Votes

A vote asks several people, or a group, to choose among 2–10 options before a deadline
([decisions design](design/decisions.zh-CN.md)). Same routes under `{panel}/api/decisions`.

| Method | Path | Purpose | Credential |
|---|---|---|---|
| GET | `{project}/context/decisions` | Votes waiting for the caller and votes the caller started (`box=waiting\|mine`) | personal |
| POST | `{project}/context/decisions` | Start a vote (`question`, `detail`, `options`, `multi`, `dueAt`, `to` or `group`, `requestId`) | personal |
| GET | `{project}/context/decisions/:id` | One vote with its results so far (an ID prefix of eight characters is enough) | personal |
| POST | `{project}/context/decisions/:id/vote` | Vote (`choices`: option numbers from 1, `reason`); voting again changes the vote | personal |
| POST | `{project}/context/decisions/:id/nudge` | Remind those who have not voted (at most every 30 minutes) | personal |
| POST | `{project}/context/decisions/:id/close` | End the vote, optionally with a `conclusion` sent to everyone asked | personal |

## Duty mode

Experimental and off by default; how to switch it on, and what it does, is in [duty-mode.md](duty-mode.md). While it
is off for a person (switched off, or in pilot and the person is neither an administrator nor in `DAZI_PILOT_USERS`) every route answers
`503 DUTY_UNAVAILABLE`. The routes exist on the project API (`{project}/context/duty…`, called by the person's agent) and
on the panel (`{panel}/api/duty…`, used by the person), except where a row says otherwise. Routes marked **key** also
need the lead key that `duty/start` handed to the agent's session, in the header `X-Dazi-Duty-Key`; without it they
answer `409 DUTY_NOT_LEAD`.

| Method | Path | Purpose | Credential |
|---|---|---|---|
| GET | `{project}/context/duty` | The person's duty: `state` (`off`, `starting`, `on`, `broken`), the duty itself (`gated` says whether its session runs behind the desktop client's command gate) and how many items ended which way | personal |
| POST | `{project}/context/duty/request` | Ask for a duty for one agent (`agent`: `claude`, `codex`, `antigravity` or `workbuddy`; any other is `400 DUTY_AGENT_UNSUPPORTED`); a missing or older Skill version returns `409 DUTY_SKILL_UPDATE_REQUIRED`; the panel uses its own route | personal |
| POST | `{project}/context/duty/start` | The agent's session starts the duty or takes it over (`agent`, `session`, `requestId`, optional `gated` and `dutyId`): the duty, its goal and group, the cursor to wait from, the rules, and `leadKey`, once (asked again with the same `requestId` it is `null`). A `dutyId` that has ended is `409 DUTY_ENDED`. A missing or older Skill version returns `409 DUTY_SKILL_UPDATE_REQUIRED`. Project API only | personal |
| POST | `{project}/context/duty/stop` | Turn the duty off (`dutyId`, `summary`); `stale: true` when another duty has begun since | personal |
| GET | `{project}/context/duty/items` | The person's items (`state`, a comma-separated list; `limit`; `before`) | personal |
| GET | `{project}/context/duty/items/:id` | One item in full, with up to five messages before it. On the project API for the lead only (**key**); on the panel only from the person's own sign-in | personal, panel |
| POST | `{project}/context/duty/items/:id/reply`, `…/escalate`, `…/decline`, `…/skip` | Settle an item, once (`text`; `ask` and `suggest`; `reason`; `why`; each with `agent` and `session`). `409 DUTY_ALREADY_HANDLED` once it is settled, `409 DUTY_ENDED` once the duty's goal has ended, `429 DUTY_SPEECH_LIMIT` past the limits (the item then goes to the person). **Key**; project API only | personal |
| POST | `{panel}/api/duty/items/:id/answer` | The person answers an item handed to them (`text`). Only from their own sign-in, otherwise `403 PANEL_SIGN_IN_NEEDED`. Panel only | panel |
| GET, PUT | `{project}/context/duty/settings` | The rules section by section (`locked` ones cannot be changed: `400 DUTY_RULE_LOCKED`), the extra note, the groups watched in full, the reminder interval (`0`, `15`, `30`, `60`); `PUT` changes only what it sends | personal |
| POST | `{project}/context/duty/settings/reset` | Back to the defaults (`key` for one section only) | personal |

The lead waits for work with `{project}/context/groups/:gid/goal/wait` on its duty group (**key**): besides the goal's
own events it receives `duty` (an item to settle), `duty-answer` (the person answered an item handed to them) and
`duty-cancel` (the person answered the colleague themselves). While a duty is on and not broken, the people lists that
others see (directory, people search, message cards, group members) carry `onDuty: { agent }` for its person, and
messages a duty said carry `marks.duty`.

## Files

Files sent with messages are kept in the sender's personal space; originals stored with entries are kept with the
entry's project. Up to 50 MB a file goes up in one multipart request. Larger files (up to the server's limit, 500 MB by
default) are uploaded in steps; how depends on the storage the server uses ([self-hosting.md](self-hosting.md#storage)):
with local disk the bytes go to the server in chunks (`transport: "relay"`), with S3-compatible storage straight to the
bucket on signed addresses (`transport: "direct"`). The panel has the same message file routes under
`{panel}/api/messages/files`.

| Method | Path | Purpose | Credential |
|---|---|---|---|
| GET | `{project}/context/messages/files/limits` | What may be sent: `maxBytes`, `singleMaxBytes`, `largeUploads`, `largeFrom` | personal |
| POST | `{project}/context/messages/files` | Upload a file of up to 50 MB for a message (multipart: `file`, and `meta` = `{"fileName": …}`) | personal |
| POST | `{project}/context/messages/files/uploads` | Start a large upload for a message (`fileName`, `size`); the answer says the transport | personal |
| GET | `{project}/context/messages/files/uploads/:uploadId` | How far a relayed upload got (`offset`) | personal |
| POST | `{project}/context/messages/files/uploads/:uploadId/chunks` | Send the next chunk (`?offset=`; body `application/octet-stream`, up to `chunkBytes`) | personal |
| POST | `{project}/context/messages/files/uploads/:uploadId/complete` | Finish a relayed upload (`sha256` optional); answers `{ fileId, fileName, fileSize }` | personal |
| POST | `{project}/context/messages/files/uploads/:uploadId/abort` | Give up a relayed upload | personal |
| POST | `{project}/context/files/direct-uploads` | Start a direct upload (`fileName`, `size`, `purpose`: `message` or `import`) | personal, system |
| POST | `{project}/context/files/direct-uploads/parts` | More signed part addresses for a direct upload (`ticket`, `parts`) | personal, system |
| POST | `{project}/context/files/direct-uploads/complete` | Finish a direct upload for a message (`ticket`) | personal |
| POST | `{project}/context/files/direct-uploads/abort` | Give up a direct upload (`ticket`) | personal, system |
| GET | `{project}/context/messages/:id/files/:fileId` | Download a file attached to a message | personal |
| GET | `{project}/context/files/:id` | Download the original of an entry in this project | personal, system |

- **Relay**: the start answers `{ "transport": "relay", "uploadId", "size", "offset": 0, "chunkBytes", "uploadPath" }`.
  Send chunks of at most `chunkBytes` (32 MiB) with `Content-Length`. A chunk for the wrong position is answered `409`
  (on the panel with the expected `offset`); an interrupted upload continues from the `offset` the status returns.
  Pass the file's SHA-256 to `complete` to have it checked. Unfinished uploads are removed after 24 hours.
- **Direct**: the start answers `{ "transport": "direct", "ticket", "partBytes", "partCount", "expiresAt", "partChecksum": "content-md5", "parts" }`
  with a signed `PUT` address for each part. The bucket requires the exact signed `Content-Length` (including the shorter final part).
  When the response includes `signPartChecksum: true`, clients with MD5 support request a checksum-bound address from
  `direct-uploads/parts` with `{ticket, parts: [{partNumber, contentMD5}]}`, using a base64 MD5 digest. Send the
  returned headers and the part bytes, then call `complete` with the
  ticket. An upload for an import is not completed: pass the ticket as `file.upload` to `context/import`.
- **Downloads** from disk support `Range` (`206`, `416` for a range outside the file). A file in object storage is
  fetched from the bucket on a short-lived signed address; how a client asks for it is in `sendStoredFile`
  (`server/file-store.mjs`).

## Plugins

Plugins let a project's agents query other systems read-only ([plugins.md](plugins.md)). Their tools are listed by
`{project}/context/capabilities` and called through the project API.

| Method | Path | Purpose | Credential |
|---|---|---|---|
| POST | `{project}/context/tools/:pluginId/:toolName` | Call a tool with its input as the body (plus `scope` and `fields` where the tool takes them) | personal, system |
| GET | `/kb-projects/:id/plugins` | The plugin catalogue with this project's bindings (secrets masked) | admin |
| PUT | `/kb-projects/:id/plugins/:pluginId` | Bind, configure, switch on or off a plugin for a project (`params`, `enabled`) | admin |
| GET | `/auth/system/projects/:projectId/plugins/:pluginId` | Read the binding of the system's own plugin in a project | system |
| PUT | `/auth/system/projects/:projectId/plugins/:pluginId` | Bind the system's own plugin to a project (`params`, `enabled`) | system |

The built-in `vault-docs` plugin wraps search, browse, read and import as tools. A data plugin's tool answers
`{ rows, count, truncated, source: { plugin, tool, fetchedAt } }`; `fields` keeps only the named fields. A system key
may bind only plugins whose manifest lists it in `systems`.

## Apps and webhook bots

An **app** is a program that sends messages and cards to people and groups, and hears back when someone presses one of
its buttons or replies. People create apps in the panel (Settings → Apps); the owner sees the app ID and secret there.
A **webhook bot** belongs to one group and posts there through its address alone.

An app disabled by an administrator stays disabled when its owner repeats the disable request. Only an
administrator can lift that hold. While disabled, the app cannot exchange its secret for a token.

| Method | Path | Purpose | Credential |
|---|---|---|---|
| POST | `{apps}/v1/token` | Trade `appId` and `appSecret` for an app token valid for two hours | none |
| POST | `{apps}/v1/messages` | Send to people (`to`), departments, or groups the app was added to (`groups`): `text` or `card`, `kind` (`message` or `task`), `requestId` (required) | app |
| GET | `{apps}/v1/messages/:messageId` | A message the app sent, and how it stands | app |
| PUT | `{apps}/v1/messages/:messageId/card` | Replace the card of a message the app sent (`card`) | app |
| POST | `{apps}/v1/images` | Upload a picture for a card (the body is the PNG, JPEG, GIF or WebP itself, up to 5 MB); answers its `fileId` | app |
| GET | `{apps}/v1/tasks/:taskId` | A task the app sent, with everyone's state | app |
| POST | `{apps}/hooks/:botId/:key` | Post to the bot's group (`text` or `card`; a signing bot adds `timestamp` and `sign`) | bot address |
| POST | `{apps}/hooks/:botId/:key/images` | Upload a picture for a bot's card | bot address |
| GET | `{panel}/api/apps` | The caller's apps | panel |
| POST | `{panel}/api/apps` | Create an app (`name`, `description`) | panel |
| PATCH | `{panel}/api/apps/:id` | Rename an app or set its callback address (`callbackUrl`, HTTPS) | panel |
| GET | `{panel}/api/apps/:id/secret` | Show the app's secret | panel |
| POST | `{panel}/api/apps/:id/secret/rotate` | New secret; the old one ends now or after 24 hours (`revokeNow`) | panel |
| POST | `{panel}/api/groups/:gid/apps` | Add an app to a group (`appId`) | panel |
| POST | `{panel}/api/groups/:gid/bots` | Add a webhook bot to a group (`name`, `description`, `signing`) | panel |
| GET | `{panel}/api/groups/:gid/bots/:botId/address` | The bot's address | panel |

```http
POST /api/ov-platform/kb-projects/apps/skill-api/v1/token
Content-Type: application/json

{ "appId": "zya_0123456789abcdef", "appSecret": "…" }
```

```json
{ "token": "zyt_…", "expiresIn": 7200, "tokenType": "Bearer" }
```

```http
POST /api/ov-platform/kb-projects/apps/skill-api/v1/messages
Authorization: Bearer zyt_…
Content-Type: application/json

{ "to": ["Dana Lee"], "text": "The weekly sales report is ready.", "requestId": "sales-report-2026-48" }
```

The answer lists what was sent (`sent`) and who was skipped (`skipped`, for example people who muted the app). A
repeated `requestId` with the same content sends nothing new; with other content it answers `409 APP_CONFLICT`. An app
may call 60 times a minute and send 2,000 messages an hour. Button presses on an app's cards, what was typed into
their inputs, and replies people write to the app are posted to its callback address as signed requests (HMAC-SHA256
with the app's secret); the app answers a button press within three seconds, optionally with a new card. Each request
carries `X-Dazi-Event` (its type), `X-Dazi-Event-Id` (the same on a retry), `X-Dazi-Timestamp` (seconds) and
`X-Dazi-Signature: sha256=<hex>`, the HMAC-SHA256 of `<timestamp>.<body>` keyed with the app's secret. Payloads
and the answer format are in `server/app-callbacks.mjs`. A signing bot's `sign` is the Base64 HMAC-SHA256,
keyed with `<timestamp>` + newline + the bot's signing secret, of an empty message; `timestamp` is in seconds and
must be within an hour of the server's clock.

## The panel

The panel (`/app`) is each person's page for messages, groups, votes and files. Its API is meant for the page itself
and may change with it; this is an outline.

| Method | Path | Purpose | Credential |
|---|---|---|---|
| POST | `{panel}/ticket` | A one-time panel link (valid two minutes) for the person whose token this is (`dazi.py panel`) | personal |
| POST | `{panel}/session` | Trade the one-time link's ticket (`ticket`, from `#t=` in the link) for a panel session valid 30 days | none |
| GET | `{panel}/api/me` | The person, their agent card, their projects and their language setting (`locale`) | panel |
| GET, PUT | `{panel}/api/preferences` | The language setting, as `/auth/preferences` | panel |
| GET | `{panel}/api/messages` | Inbox and sent messages | panel |
| POST | `{panel}/api/messages` | Send a message or a task | panel |
| GET | `{panel}/api/changes` | Wait (about 25 seconds at most) until something changes for the person (`since`) | panel |
| POST | `{panel}/api/messages/:id/handoff` | Hand a message to one of the person's own agents (`agent`) | panel |
| GET | `{panel}/api/files` | Everything the person filed, and their personal space | panel |
| GET | `{panel}/api/tree` | One folder level of a project (`project`, `uri`) | panel |
| POST | `{panel}/api/search` | Search a project (`project`, `q`) | panel |
| GET | `{panel}/api/settings/projects` | Projects with the person's role, for the settings page | panel |
| POST | `{panel}/api/logout` | Sign this browser out of the panel | panel |

The panel session is a bearer token (`Authorization: Bearer zps_…`) kept by the tab or the desktop client; without one,
the browser session cookie is accepted. Groups, goals, votes and message files work as described above under
`{panel}/api/...`. A few actions (pressing an app's button) need a session that came from the person's own sign-in,
not from a link made with a personal token. Revoking the personal token invalidates its unused links and its open
panel sessions immediately. After upgrading from a version that did not store the source token ID, obtain a fresh
token-derived link. Attempting an in-person action from a token-derived session returns `403 PANEL_SIGN_IN_NEEDED`.

## Desktop client downloads

Public and read-only, outside the API base; only `GET` and `HEAD` (other methods answer `405`). How releases are
published is in [self-hosting.md](self-hosting.md#desktop-client-downloads).

| Method | Path | Purpose | Credential |
|---|---|---|---|
| GET | `/client/releases.json` | The newest version and its installers per platform (`file`, `size`, `sha256`, `url`); `{ "latest": null }` when nothing is published | none |
| GET | `/client/download/:version/:file` | Download an installer or update package listed in that version's manifest; supports `Range`; may redirect (`302`) to a public copy | none |
| GET | `/client/update/:target/:arch/:current` | The Tauri updater's check: `200` with `version`, `notes`, `pub_date`, `url` and `signature` when a newer version exists for this platform, `204` otherwise | none |

`:target` is `windows`, `darwin` or `linux`, `:arch` is `x86_64` or `aarch64`, `:current` a version such as `1.2.0`
(a `-beta.1` suffix counts as older than the same version without it). Each source address may download 16 files at a
time and the whole site 64 (`429` with `Retry-After: 10` beyond that). Download addresses are built from the
configured public address, not from the request's `Host` header.

## Management

Everything under the API base that this page does not list elsewhere is part of the management API: it needs the
browser session of an administrator, and the management page (`/admin`) is its client. The main endpoints:

| Method | Path | Purpose | Credential |
|---|---|---|---|
| GET | `/kb-projects` | All projects, with their entry counts and listing | admin |
| POST | `/kb-projects` | Create a project (`name`, `client`, `industry`, `description`) | admin |
| PATCH | `/kb-projects/:id` | Change a project (`expectedRevision` guards against concurrent edits; `listing` sets its directory visibility) | admin |
| DELETE | `/kb-projects/:id` | Delete a project (`expectedRevision`) | admin |
| GET | `/kb-projects/:id/notes` | What people and agents stored in a project | admin |
| DELETE | `/kb-projects/:id/notes` | Delete one stored entry (`uri`) | admin |
| GET | `/kb-projects/:id/members` | Members and invitations of any project | admin |
| PUT | `/kb-projects/:id/members/:userId` | Set a member's role | admin |
| POST | `/kb-projects/:id/invites` | Create an invitation link | admin |
| GET | `/kb-projects/:projectId/skill` | Download the project Skill package (with its project credential), in the administrator's language, else `?lang=`, the cookie or `Accept-Language` | admin |
| POST | `/kb-projects/:projectId/skill/rotate` | Invalidate the project credential of earlier packages | admin |
| GET | `/identity/departments` | The department tree | admin |
| POST | `/identity/departments` | Create a department (`name`, `parentId`) | admin |
| GET | `/identity/grants` | Grants of a project (`resourceType=project&resourceId=`) or of a person or department (`subjectType`, `subjectId`) | admin |
| POST | `/identity/grants` | Grant a role on a project or a client to a person or a department | admin |
| GET | `/identity/promotions` | All shares, by `status` | admin |
| GET | `/system-clients` | System keys | admin |
| POST | `/system-clients` | Create a system key (`name`, `readProjects`, `writeProjects`); the key is returned once | admin |
| PATCH | `/system-clients/:id` | Change a key's scopes or switch it off (`enabled`) | admin |
| POST | `/system-clients/:id/rotate` | Issue a new key; the old one keeps working for 24 hours | admin |
| GET | `/config` | The deployment's OpenViking and model settings, without secrets (read-only: `PUT` answers `409`) | admin |
| GET | `/resources` | The top level of the document store, for inspection | admin |

Without a session the management API answers `401 SIGN_IN_NEEDED`; a person who is not an administrator, or is
switched off, gets `403`. The site pages `/` (home and sign-in), `/client` (the desktop client's start page), `/app`
(the panel) and `/admin` (the management page) need no credential to load; everything they show comes through the
endpoints above.

## 中文要点

- 路径：对外统一在 `/api/ov-platform` 下（即 `DAZI_PUBLIC_URL`），服务端进路由前把它改写成 `/api/`，两种写法到同一个处理函数；`ov-platform` 是保留的历史标识。本文的路径都相对这个前缀，`{project}`、`{panel}`、`{apps}` 是三个长前缀的简写。
- 三种身份：浏览器会话 Cookie `dazi_session`（登录后自动带上，改东西的请求必须来自本站页面，脚本要带 `Origin`）、个人令牌 `Authorization: Bearer zyu_…`（设备登录或登录后的页面领取，不过期、可吊销，每次调用按当时的项目角色判权限）、系统密钥 `Authorization: Bearer zys_…`（管理员创建，按可读、可写项目范围；写只能存条目）。管理接口要管理员的浏览器会话；面板、应用和机器人各有自己的凭证。
- 个人令牌及其派生的面板会话发送私信、群消息或投票时，服务端按 Agent 记录，缺少名称时显示为「Agent」。撤销来源令牌后，其面板链接和会话立即失效。升级前未记录来源的令牌派生链接和会话需重新领取。
- 请求头：Skill 每次调用都带 `X-Dazi-Agent`（在哪个 Agent 里跑）和 `X-Dazi-Skill`（版本）；值守首脑带 `X-Dazi-Duty-Key`；下载对象存储里的文件时带 `X-Dazi-Link: 1` 换签名地址，回答带 `X-Dazi-File-Link: 1`；应用回调带 `X-Dazi-Event`、`X-Dazi-Event-Id`、`X-Dazi-Timestamp`、`X-Dazi-Signature`。
- 请求头还有 `X-Dazi-Lang`（`zh-CN` 或 `en`）：首页和面板每次都带，命令行在设了 `DAZI_LANG` 时带，回答里的文字按它。
- 错误统一是 `{ "error": "…", "code": "…" }`，`error` 给人看，`code` 给程序判断，不随语言变；常见 code 见上表，按服务端各部分分的前缀和老的对外 code 见 [i18n.md 的 Error codes](i18n.md#error-codes)。`error` 的语言：`X-Dazi-Lang` > 账号的语言设置 > 浏览器 Cookie `dazi_lang` > `Accept-Language` > 英文（见 [i18n.md](i18n.md)），所有接口都这样回；code 不随语言变，对外用过的 code 不改名，程序按 code 判断、不比较 `error` 的字。
- 语言设置：`GET/PUT /auth/preferences`（登录后存账号，未登录存浏览器 Cookie）、面板 `GET/PUT {panel}/api/preferences`；`/auth/me`、面板 `/api/me` 和设备登录批准后的回答都带 `locale`。
- 接口分组：健康检查、登录与账号、设备登录、项目与成员、记忆与检索、消息与任务（含卡片格式）、群与目标、投票、值守（试验功能，默认关，首脑的接口要带 `X-Dazi-Duty-Key`）、文件上传下载（小文件一次传，大文件按服务端存储走分片中转或直传对象存储）、插件、应用与 Webhook 机器人、面板、桌面客户端下载、管理接口。每条都写了方法、路径、用途和要什么身份，例子里的数据都是虚构的。
- 本文只列主要接口，不是全量参考；和代码不一致时以代码为准。

## Project briefs, excerpts and nudges

Under the Skill context API, `GET brief` returns the project brief and its version. `POST brief` accepts `content`, `confirmed: true` and, for edits, `basedOn`. Writers can create the first brief. Subsequent edits require the project owner and the latest version. A stale version returns `409 BRIEF_CHANGED`.

The first valid answer from either author or a project owner settles a conflict. A pending case with older answers stays open until the next answer. A detail response with `listed: false` stays out of the personal list. When an author or owner is in the project group, reminders go only to group members. Escalation after five days then goes only to owners in the group.

Taxonomy v1.2 normalizes kind aliases and keeps unknown kinds. The response includes `natureReason` and, for an unknown kind, `kindHint`. Use `性质=AI加工` for files created by AI, or `"nature": "AI加工"` in a batch manifest. Direct text and Markdown, TXT and HTML default to AI-processed unless identified as a transcript, chat, email or original minutes. In the panel, a person with write access may change the source via `POST files/nature` with `project`, `uri`, `nature` and the current content revision `rev`. A session derived from a personal token cannot do this.

Administrators can plan tag updates with `POST /api/identity/tag-backfill/plan` and poll `GET /api/identity/tag-backfill`. To apply one batch, POST to the same base with `/apply` and pass the planned total as `expected` and an optional `limit` (default 50). Use `/restore` with an optional `limit` to reverse recorded changes on matching versions. Jobs are started manually and return HTTP 202.

The `nature` of a note is `原始` (original), `AI加工` (AI-edited) or `未标注` (unknown). Check original sources before quoting summaries. A caller cannot mark submitted text as original. Resolving a fact conflict flags a specific quote. Owners can replay a resolved conflict with `POST conflicts/:id/reapply` to restore entries expired under the previous rules.

With `DAZI_CAPTURE=excerpt`, capture can include `earlier` for context. Recall with `filed: true` to see recently shared excerpts. Use `POST memories/:id` with action `forget` to withdraw an excerpt or `personal` to move it to private space. An excerpt is verbatim and cannot be edited.

The panel's `GET strong-pokes` lists incoming and outgoing nudges. A person can `POST strong-pokes` for an outstanding direct or group message. Clients report delivery to `POST strong-pokes/:id/status`. A recipient can respond at `POST strong-pokes/:id/respond` with `reply`, `handoff_ai` or `open`. A cooldown returns HTTP 429 with `retryAfterMs`.
