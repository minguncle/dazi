# Self-hosting

## Lightweight deployment

Install Docker Engine with the Compose v2 plugin. From the repository root:

```sh
cp .env.example .env
# Set MYSQL_PASSWORD to a strong, unique password in .env.
# Set DAZI_ADMIN_EMAIL and DAZI_ADMIN_PASSWORD for the first administrator.
docker compose up -d --build
curl --fail http://127.0.0.1:8787/api/health
```

The application and MySQL 8.0 start on an isolated network. Compose creates the database and an application user; the application migrates the empty schema before listening. Only the application port is published, on loopback. Put a TLS reverse proxy in front of it for remote users and set `DAZI_PUBLIC_URL` to the public API base (including `/api/ov-platform`). Schema migrations are idempotent. Background work is guarded by the MySQL instance lock; allow five minutes for graceful shutdown.

Health exposes configuration flags for OpenViking, the model, object storage, the webhook, OIDC and self sign-up. They indicate configuration, not remote reachability. Without these integrations the web service starts, attachments use disk, and people sign in with local accounts.

## Sign-in

People sign in with a local account: a login name (usually an e-mail address) and a password, on the home page (`/`), on the management page (`/admin`) and on the confirmation page the command line opens (`dazi.py login` / `dazi.py start`). One sign-in serves all of them. An OpenID Connect provider can be added as a second way in.

- **First administrator.** On start-up, while the database has no administrator at all, `DAZI_ADMIN_EMAIL` and `DAZI_ADMIN_PASSWORD` create one. The password is never logged. Once an administrator exists (even a switched-off one) the variables are ignored; you may remove them. To create or recover an administrator later, run `node server/cli/create-admin.mjs` (Compose: `docker compose exec app node server/cli/create-admin.mjs --login admin@example.com`). It asks for the password, or reads it with `--password-stdin`. Recovering an existing administrator replaces the password and clears browser sessions and outstanding password links. Promoting an ordinary account additionally revokes personal tokens, OIDC bindings and outstanding device approvals; its former email loses its trust status. Pending credential exchanges recheck their issuing session or approval before returning a new credential. The command reports the revocation counts.
- **Adding people.** Administrators add people on the management page under 用户: a login name, a display name, and either an initial password (changed at the first sign-in) or a one-time link that lets the person set their own password (valid for three days). The same page switches people off (they are signed out at once and their personal tokens stop working) and resets passwords (a temporary password shown once, a new link, or "change it at the next sign-in"). Project invitations work for anyone who can sign in.
- **Self sign-up** is off by default. `DAZI_ALLOW_SIGNUP=true` shows a sign-up form; `DAZI_SIGNUP_INVITE_CODE` makes it ask for that code.
- **OIDC.** Set `OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET` to add a button for the provider (authorization code flow with PKCE, state, nonce and ID token signature checks, via [openid-client](https://github.com/panva/openid-client)). Register `<DAZI_PUBLIC_URL>/auth/oidc/callback` as the redirect URI, for example `https://dazi.example.com/api/ov-platform/auth/oidc/callback`. A provider account is tied to a person by issuer and subject. The first time, it is matched to an existing account with the same e-mail address only if the provider verified the address and the local address was supplied by an administrator or previously verified by OIDC. Self-registration and pre-upgrade rows have no trusted email source. For an administrator-created account upgraded without a trusted email source, an administrator must recreate the account or the person must sign in another way before binding the provider identity. Existing issuer/subject bindings continue to work. If self-registration and OIDC were both enabled before this upgrade, review existing bindings; the migration cannot establish how they were originally authorized. On a collision with an untrusted account, automatic provisioning creates a separate identity without storing the occupied address; when provisioning is off, sign-in is refused. With `OIDC_AUTO_PROVISION=true` anyone the provider signs in gets a new account; otherwise only matched accounts get in. `GET /api/auth/methods` lists the ways to sign in (the desktop client reads it).
- **Sessions and cookies.** A sign-in sets a 30-day `dazi_session` cookie (`HttpOnly`, `SameSite=Lax`, and `Secure` when the site is served over HTTPS: set `DAZI_PUBLIC_URL` to an `https://` address or let the proxy send `X-Forwarded-Proto: https`). Requests that change something with that cookie must come from a page of the same site (`Sec-Fetch-Site` or `Origin`). Failed sign-ins are slowed per address and per login name, in each process's memory. Failed and in-flight checks count together, with at most four concurrent password checks per account and 32 per process. Changing a password signs out the person's other browsers.

### Client addresses behind a reverse proxy

Login, device authorization and desktop downloads use the socket peer unless it matches `DAZI_TRUSTED_PROXIES`. List individual IPv4 or IPv6 addresses or CIDRs, separated by commas. Standalone deployments trust loopback by default. Compose also trusts private peers because the published port is bound to host loopback and the host proxy reaches the app via the Docker gateway. Restrict the list to the proxy addresses if other containers on that network are untrusted. IPv4-mapped peers count as IPv4. Rate limits count individual IPv4 addresses and IPv6 /64 prefixes.

The proxy must set the configured header from the actual connection. Passing a client-supplied value unchanged lets the client choose its rate-limit bucket. Only `DAZI_CLIENT_IP_HEADER` is read; the other header is ignored. With the default `x-real-ip`, overwrite it at the proxy:

```nginx
proxy_set_header X-Real-IP $remote_addr;
```

In a Caddy `reverse_proxy` block:

```caddyfile
header_up X-Real-IP {remote_host}
```

For a chain of trusted proxies, select `x-forwarded-for` and have each proxy append its actual peer. For nginx:

```nginx
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
```

The server walks the chain from the right to the first untrusted address, or uses the leftmost address if every hop is trusted. A missing or malformed selected header, including any invalid XFF hop, falls back to the socket peer.

## Full deployment (knowledge base)

The knowledge base (document import, search, the shared library) runs on a separate [OpenViking v0.5.6 service](https://github.com/volcengine/OpenViking/tree/v0.5.6). OpenViking is an independent project under the [AGPL-3.0 license](https://github.com/volcengine/OpenViking/blob/v0.5.6/LICENSE); this application only talks to its HTTP API and does not include its code. The full profile starts the upstream image `ghcr.io/volcengine/openviking:v0.5.6` with its own persistent volume and no published port.

**OpenViking needs model keys of its own**: an embedding model (vectors for search) and a vision-language/chat model (`vlm`, used to summarise and to read images and documents). The included template uses one OpenAI-compatible provider for both; any provider OpenViking supports can be set in `docker/openviking/ov.conf.example` (`embedding.dense` and `vlm`, see the [upstream configuration guide](https://github.com/volcengine/OpenViking/blob/v0.5.6/docs/en/guides/01-configuration.md)).

1. Fill in `OPENVIKING_ROOT_API_KEY` (any long random string; it is OpenViking's administrator key) and `OPENVIKING_MODEL_API_KEY` in `.env`. Check `OPENVIKING_EMBEDDING_MODEL` and its real vector size `OPENVIKING_EMBEDDING_DIMENSION`, `OPENVIKING_CHAT_MODEL` and its largest answer `OPENVIKING_CHAT_MAX_TOKENS` (16384 for gpt-4o-mini). `docker/openviking/start.py` renders the template from these variables at startup and refuses to start when one is empty (`Full profile requires OPENVIKING_MODEL_API_KEY`). Only the OpenViking server is started (`OPENVIKING_WITH_BOT=0`); the image's bundled bot would need a key of its own.
2. Run `docker compose --profile full up -d --build`. The service is reachable inside the Compose network at `http://openviking:1933`; its health check is `openviking-entrypoint --healthcheck` (`GET /health`).
3. Create the application's account and user key with the root key, from inside the container:
   ```sh
   docker compose exec openviking sh -c 'curl -s -X POST http://127.0.0.1:1933/api/v1/admin/accounts \
     -H "X-API-Key: $OPENVIKING_ROOT_API_KEY" -H "Content-Type: application/json" \
     -d "{\"account_id\":\"dazi\",\"admin_user_id\":\"dazi-app\"}"'
   ```
   Put the `result.user_key` of the answer into `OPENVIKING_API_KEY`, then run `docker compose --profile full up -d app` to recreate the application. Keep the root key out of the application. An external OpenViking installation can be used instead by setting `OPENVIKING_URL` and `OPENVIKING_API_KEY`.

What was observed with v0.5.6 (Compose on Docker Desktop, 2026-12-01):

| Situation | OpenViking | Application |
|---|---|---|
| Model or root key empty | does not start (`Full profile requires …`) | health `openviking: false` until `OPENVIKING_API_KEY` is set |
| Model key present but rejected by the provider | starts and reports healthy; its own background embedding fails (`EMBEDDING_WORK_FAILED`), and every search or import answers 401 `Upstream model authentication failed` | import answers 503 `OV_MODEL_UNAVAILABLE` "资料库暂不可用……"; search answers 503 "检索暂不可用" |
| OpenViking stopped or unreachable | — | import answers 503 `OV_CONNECTION` (retryable); search 503 |

In every case private messages, groups and file attachments (disk or object storage) keep working; personal memories are kept in MySQL. Health shows whether OpenViking is configured, not whether it or its models answer. Model-assisted answers in the application additionally need the application's own `MODEL_*` settings, which are independent of OpenViking's model keys.

## Storage

Large files (attachments over 20 MB, up to `DAZI_MESSAGE_FILE_MAX_MB`, and imported originals over `DAZI_PARSE_MAX_MB` that are kept without text extraction) are stored in one of two places. Smaller attachments are kept in MySQL; images and media imported into the knowledge base are kept in OpenViking.

**Local disk (default).** Files go to `DAZI_FILE_DIR` (in Compose the `app-data` volume, `/app/data/files`). Browsers and the Skill send a large file through the application in chunks of up to 32 MiB; an interrupted upload continues from the last offset, and completion can be checked against the file's SHA-256. Unfinished uploads are removed after 24 hours. Downloads are streamed by the application after its permission check, with HTTP range support. `DAZI_FILE_RESERVE_MB` keeps free space in reserve: a new upload is refused when the disk would drop below it. Behind a reverse proxy, allow request bodies of at least 33 MiB on the API path.

**S3-compatible object storage (optional).** Setting `S3_BUCKET` with `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` switches new large files to a bucket: the application signs short-lived addresses, and browsers and the Skill send the bytes to the bucket and fetch them from there directly (multipart, 8 MiB parts, with the exact byte length signed for each part and a signed `Content-MD5` for Skill uploads). Configure an `AbortIncompleteMultipartUpload` lifecycle rule on the upload prefix to remove abandoned parts after a day. Objects are named `<S3_PREFIX>projects/<project id>/<random id>`. Files already on disk stay readable from disk; there is no migration tool. An incomplete configuration is logged and disk storage stays active.

| Service | `S3_ENDPOINT` | `S3_REGION` | `S3_FORCE_PATH_STYLE` |
|---|---|---|---|
| AWS S3 | empty | the bucket's region, e.g. `eu-west-1` | `false` |
| MinIO, SeaweedFS and other self-hosted servers | `http://minio:9000` (as the application reaches it) | `us-east-1` | `true` |
| Cloudflare R2 | `https://<account id>.r2.cloudflarestorage.com` | `auto` | `false` |
| Alibaba Cloud OSS (S3-compatible endpoint) | `https://s3.oss-<region>.aliyuncs.com` | `oss-<region>` | `false` |

Set `S3_PUBLIC_ENDPOINT` when browsers must use another address than the application does, for example a MinIO beside the application in Compose:

```yaml
# docker-compose.override.yml
services:
  minio:
    image: minio/minio:<pinned release>
    command: server /data --console-address :9001
    environment: { MINIO_ROOT_USER: dazi, MINIO_ROOT_PASSWORD: "${MINIO_ROOT_PASSWORD}" }
    ports: ["127.0.0.1:9000:9000"]
    volumes: [minio-data:/data]
volumes: { minio-data: {} }
```

```sh
# .env (create the bucket first, e.g. with: mc mb local/dazi-files)
S3_ENDPOINT=http://minio:9000
S3_PUBLIC_ENDPOINT=https://files.example.com   # what users' browsers reach; http://127.0.0.1:9000 for a local trial
S3_REGION=us-east-1
S3_BUCKET=dazi-files
S3_ACCESS_KEY_ID=...
S3_SECRET_ACCESS_KEY=...
S3_FORCE_PATH_STYLE=true
S3_PREFIX=dazi/
```

Requirements for the bucket:

- **Private.** Nothing is readable without a signature; the application never sets object ACLs (many services have them disabled).
- **Credentials limited to the prefix**: `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject`, `s3:AbortMultipartUpload` and `s3:ListMultipartUploadParts` on `<bucket>/<prefix>*`. Without delete permission, deleting an entry leaves its original in the bucket and logs it.
- **CORS** for the panel (the Skill does not need it): origin = your public site, methods `PUT GET HEAD`, allowed headers `content-type content-md5 range`, exposed headers `ETag Content-Disposition`. The panel's Content-Security-Policy allows the bucket's origin automatically.
- **Lifecycle rule**: abort incomplete multipart uploads under the prefix after 3 days (upload tickets last 24 hours).

Two instances or more must share the bucket, or the disk directory, and the database. Tested with the in-repository S3 stand-in (Signature V4 checked) and against SeaweedFS 3.80; AWS S3, MinIO and R2 speak the same API but were not tested in this release.

## Desktop client downloads

The home page shows the desktop client download card only when a release is published; otherwise it is left out. No object storage is needed:

- **Local release directory** `DAZI_CLIENT_RELEASES_DIR`: one sub-directory per version with a `release.json` and the files (format below). The application serves the files; `DAZI_CLIENT_DOWNLOAD_BASE` can send downloads to a public HTTPS copy of the same files instead, e.g. `https://github.com/<org>/<repo>/releases/download/v{version}` (`{version}` is replaced; without it `/<version>/` is appended).
- **Public release address** `DAZI_CLIENT_RELEASES_URL` (when there is no local directory): an HTTPS URL of a published `release.json`, e.g. `https://github.com/<org>/<repo>/releases/latest/download/release.json`. The installers are expected next to it; the manifest may also carry `installer_size`, `installer_sha256` and `updater_signature` per platform (otherwise the `.sig` next to the update file is read). It is read every five minutes; when it cannot be read the last good copy is used, or nothing is published.

The rules are in `server/client-releases.mjs`; the three public addresses the client and the home page use are listed in [api.md](api.md#desktop-client-downloads).

### Release directory layout

```
client-releases/
├── 1.2.0/
│   ├── release.json
│   ├── dazi_1.2.0_x64-setup.exe
│   └── dazi_1.2.0_x64-setup.exe.sig
└── 1.3.0/
    ├── release.json                        the manifest of this version
    ├── dazi_1.3.0_x64-setup.exe         Windows installer, also the Windows update package
    ├── dazi_1.3.0_x64-setup.exe.sig     signature of the update package
    ├── dazi_1.3.0_aarch64.dmg           macOS installer (for people to download)
    ├── dazi_1.3.0_aarch64.app.tar.gz    macOS update package (for the updater)
    └── dazi_1.3.0_aarch64.app.tar.gz.sig
```

- **The directory name is the version**: exactly `x.y.z` (no `v`, no leading zeros, no `-beta` suffix). Directories and files with other names are ignored, so notes or temporary folders may sit beside them.
- **A version exists once its `release.json` is there.** Upload the files first and the manifest last (upload it under another name and rename it), so nobody can download half a file. Changes are picked up within a few seconds; no restart is needed.
- **The signature of an update package is the file of the same name plus `.sig`**, next to it, and is not listed in the manifest. It is the `.sig` the Tauri bundler or `tauri signer sign` writes, made with the private key that matches the public key built into the client. Renaming the package does not invalidate it.
- **File names** are at most 200 bytes, contain none of `/ \ : * ? " < > |` or control characters, do not start with a dot and do not end with a dot or a space.
- Only the 50 newest version directories are read. Older ones may stay (old download links keep working) or be removed. A symbolic link that leads outside its version directory counts as missing.
- The directory can be mounted read-only; the application never writes to it. The backup notes below do not cover it: keep the built files, or add the directory to your backups.

### `release.json`

One per version directory, UTF-8 JSON of at most 256 KB:

```json
{
  "version": "1.3.0",
  "pub_date": "2026-11-25T10:00:00+08:00",
  "notes": "Reminders for new messages.\n- Automatic updates",
  "platforms": {
    "windows-x86_64": {
      "installer": "dazi_1.3.0_x64-setup.exe",
      "updater": "dazi_1.3.0_x64-setup.exe"
    },
    "darwin-aarch64": {
      "installer": "dazi_1.3.0_aarch64.dmg",
      "updater": "dazi_1.3.0_aarch64.app.tar.gz"
    }
  }
}
```

| Field | Required | Rule |
|---|---|---|
| `version` | yes | `x.y.z`, identical to the name of the directory it is in (a manifest at a public release address has no directory: any `x.y.z`) |
| `pub_date` | yes | RFC 3339 time with an offset, e.g. `2026-11-25T10:00:00+08:00` or `2026-11-25T02:00:00Z`; a date alone is refused |
| `notes` | yes | Release notes, a string (it may be empty) of at most 20,000 characters. The home page and the client's update prompt show it |
| `platforms` | yes | An object with at least one usable platform. Keys: `windows`, `darwin` or `linux`, followed by `-x86_64` or `-aarch64` |
| `platforms.<platform>.installer` | at least one of the two | The installer people download. Only platforms whose installer is present are offered on the home page |
| `platforms.<platform>.updater` | at least one of the two | The package the updater installs. A platform is offered an update only when this file and its `.sig` are present |
| `installer_size`, `installer_sha256`, `updater_signature` | no | Only in a manifest at a public release address, per platform: the installer's size in bytes and lower-case hex SHA-256, and the update package's signature (without it the `.sig` next to the update package is fetched). In a local release directory they are unknown fields: the server reads size and SHA-256 from the files itself |

Tauri v2 update packages: on Windows (NSIS) the `-setup.exe` itself, so `installer` and `updater` name the same file; on macOS the `.app.tar.gz`; on Linux the `.AppImage`.

The manifest is checked strictly; nothing is guessed:

| Written like this | Result |
|---|---|
| Not valid JSON, not an object, larger than 256 KB | the version is skipped |
| An unknown field at the top level | the version is skipped |
| An unknown field inside a platform | that platform is skipped |
| `version` differs from the directory name, `pub_date` is not RFC 3339, `notes` is not a string | the version is skipped |
| An unknown platform name, neither `installer` nor `updater`, a file name that breaks the rules above | that platform is skipped |
| The `installer` file is missing | that platform has no installer to download (its updates still work) |
| The `updater` file is missing, or its `.sig` is missing, empty, not base64 text or larger than 8 KB | that platform gets no update to this version (its installer can still be downloaded) |
| No platform is left | the version is skipped |

Every skip is logged once, until the problems change, in a line that starts with `client-releases:` and names the version, the platform where there is one, and the reason. A skipped version is simply not there: the previous usable one is served instead.

The home page offers the installers of **the newest version only**: if 1.3.1 ships for Windows alone, macOS has nothing to download until a version carries it again, so publish every platform in each version. Updates are worked out per platform: a client is offered the newest version that has an update package for its platform, and never a downgrade.

### Publishing a version

1. Build the installers, the update packages and their `.sig` files for every platform, and note each file's SHA-256.
2. Write `release.json` for the new version; file names must match the files exactly.
3. Create `<release directory>/<version>/` and upload everything except the manifest. The application must be able to read the files (directories `755`, files `644` are enough). Compare the SHA-256 of each uploaded file with step 1. When downloads are sent to a public copy of the files, upload the very same files there: the updater checks signatures, so a different copy is refused.
4. Upload `release.json` last, under another name, and rename it.
5. Check, a few seconds later:

   ```sh
   curl -s https://dazi.example.com/client/releases.json                       # newest version, platforms, sha256
   curl -s https://dazi.example.com/client/update/windows/x86_64/1.2.0         # an older client gets 1.3.0 and a signature
   curl -s -o /dev/null -w '%{http_code}\n' https://dazi.example.com/client/update/windows/x86_64/1.3.0   # 204
   ```

6. Update a machine that runs the previous version: only the client verifies the signature.

To withdraw a version, rename or remove its `release.json`; within seconds the previous version is served again. Clients that already updated are not downgraded. With a public release address, publish a new manifest instead; it is read again within five minutes.

## Configuration

For a direct Node deployment, install the locked packages using `npm ci --registry https://registry.npmjs.org/`, run `npm run build`, and start with `DAZI_CONFIG=.env npm run server` (PowerShell: set `$env:DAZI_CONFIG='.env'` first). Provision the database and grant the application connection DDL and DML privileges on **that database** before starting. Process environment variables override a flat JSON or dotenv configuration file; the defaults below apply when a value is absent. Restart Node to apply changes. After editing Compose environment variables, use `docker compose up -d` to recreate the affected containers. The management page displays deployment settings read-only.

| Variable | Node default | Required | Purpose |
|---|---|---|---|
| `MYSQL_HOST` | unset | yes | MySQL hostname. Compose sets mysql. |
| `MYSQL_PORT` | `3306` | no | MySQL TCP port. |
| `MYSQL_USER` | unset | yes | MySQL application user. Compose defaults to dazi. |
| `MYSQL_PASSWORD` | unset | yes | Password for the application user. |
| `MYSQL_DATABASE` | `dazi` | no | Database created by Compose. |
| `DAZI_CAPTURE` | unset | no | Set `excerpt` to share selected verbatim work conversation paragraphs with the team instead of rewritten notes. Enable only after informing participants. |
| `DAZI_CONFIG` | unset | no | Optional flat JSON or dotenv configuration file. |
| `HOST` | `127.0.0.1` | no | HTTP listen address. Compose sets 0.0.0.0. |
| `PORT` | `8787` | no | HTTP listen port. |
| `DAZI_HOST` | unset | no | Optional listen address; wins over HOST. |
| `DAZI_PORT` | unset | no | Optional listen port; wins over PORT. With Compose it is the loopback port published on the host (8787 when unset); the container itself always listens on 8787. |
| `NODE_ENV` | `production` | no | Node environment. |
| `DAZI_PUBLIC_URL` | unset | no | Public API base for generated links. Set when behind a reverse proxy. |
| `DAZI_DRAIN_TIMEOUT_MS` | `280000` | no | Graceful shutdown timeout in milliseconds. |
| `DAZI_BACKGROUND_ENABLED` | `true` | no | Allow the elected instance to schedule background work. |
| `GIT_REVISION` | unset | no | Optional revision label for diagnostics. |
| `BUILD_REVISION` | unset | no | Fallback revision label for diagnostics. |
| `DAZI_ADMIN_EMAIL` | unset | no | Login name (usually an e-mail) of the first administrator, created at start-up only while no administrator exists. |
| `DAZI_ADMIN_PASSWORD` | unset | no | Password of that first administrator (8 to 128 characters). Never logged; ignored once an administrator exists. |
| `DAZI_ALLOW_SIGNUP` | `false` | no | Let people create their own account on the sign-in page (true or false). |
| `DAZI_SIGNUP_INVITE_CODE` | unset | no | Optional code people must enter to sign up when self sign-up is on. |
| `DAZI_TRUSTED_PROXIES` | standalone `127.0.0.0/8,::1/128`; Compose `127.0.0.0/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7` | no | Trusted proxy IPs or CIDRs for address-based rate limits. |
| `DAZI_CLIENT_IP_HEADER` | `x-real-ip` | no | Select `x-real-ip` or `x-forwarded-for`; only trusted peers may supply it. |
| `OIDC_ISSUER` | unset | no | OpenID Connect issuer URL. OIDC sign-in is on when issuer, client ID and secret are all set. |
| `OIDC_CLIENT_ID` | unset | no | OpenID Connect client ID. Register <DAZI_PUBLIC_URL>/auth/oidc/callback as its redirect URI. |
| `OIDC_CLIENT_SECRET` | unset | no | OpenID Connect client secret. |
| `OIDC_SCOPES` | `openid email profile` | no | Scopes asked for; openid is always included. |
| `OIDC_BUTTON_LABEL` | unset | no | Text of the OIDC button on the sign-in forms. |
| `OIDC_AUTO_PROVISION` | `false` | no | Create an account at a person's first OIDC sign-in (true). Otherwise only bound accounts, or one with the same provider-verified e-mail, may sign in. |
| `DAZI_SKILL_API_KEY` | unset | no | Optional Skill signing key. If omitted a generated secret is persisted in MySQL. |
| `OPENVIKING_URL` | unset | no | OpenViking HTTP origin. For the bundled service use http://openviking:1933. |
| `OPENVIKING_API_KEY` | unset | no | OpenViking application user API key. |
| `MODEL_BASE_URL` | unset | no | OpenAI-compatible API base including /v1. |
| `MODEL_API_KEY` | unset | no | Model provider credential. |
| `DAZI_LLM_FALLBACK_MODEL` | unset | no | Optional fallback model for memory extraction and fact checking. Leave empty to disable fallback. |
| `DAZI_LLM_FALLBACK_BASE_URL` | unset | no | Optional second gateway for the fallback model, tried after the primary gateway. |
| `DAZI_LLM_FALLBACK_API_KEY` | unset | no | Credential for the fallback model on both gateways. Defaults to MODEL_API_KEY. |
| `MODEL_NAME` | unset | no | Chat model identifier used for memory, fact checking and answers. |
| `DAZI_FACT_CHECK_MODEL` | unset | no | Optional fact-check model override. |
| `DAZI_ALERT_WEBHOOK` | unset | no | Optional HTTPS webhook accepting a JSON text field. |
| `DAZI_ALERT_ENV` | `production` | no | Environment label in alerts. |
| `DAZI_ALERT_LANG` | `en` | no | Language of the alerts and activity notices sent to the webhook (`zh-CN` or `en`). |
| `DAZI_ACTIVITY_NOTICE` | `on` | no | Send activity notices when the webhook is enabled. |
| `DAZI_FILE_DIR` | `data/files` | no | Persistent local attachment directory. |
| `DAZI_FILE_MIRROR_DIR` | unset | no | Optional second local copy directory. |
| `DAZI_FILE_MIRROR_SAME_DEVICE_OK` | `0` | no | Allow a mirror on the same filesystem (1). |
| `DAZI_FILE_RESERVE_MB` | `5120` | no | Minimum free disk space in MiB. |
| `DAZI_MESSAGE_FILE_MAX_MB` | `500` | no | Maximum attachment size in MiB. |
| `DAZI_PARSE_MAX_MB` | `50` | no | Maximum attachment size for text extraction in MiB. |
| `DAZI_PLUGIN_KEY_FILE` | `data/keys/plugin-secrets.key` | no | Persistent encryption key for plugin credentials. |
| `S3_ENDPOINT` | unset | no | S3-compatible endpoint origin, e.g. http://minio:9000. Empty means AWS S3 for S3_REGION. |
| `S3_PUBLIC_ENDPOINT` | unset | no | Optional endpoint browsers and clients use when it differs from S3_ENDPOINT. |
| `S3_REGION` | `us-east-1` | no | Signing region (auto for Cloudflare R2). |
| `S3_BUCKET` | unset | no | Private bucket for large originals. Setting it enables object storage. |
| `S3_ACCESS_KEY_ID` | unset | with S3_BUCKET | Access key identifier. |
| `S3_SECRET_ACCESS_KEY` | unset | with S3_BUCKET | Secret access key. |
| `S3_FORCE_PATH_STYLE` | `false` | no | Address the bucket in the path (true for MinIO). |
| `S3_PREFIX` | `dazi/` | no | Object key prefix ending in a slash. |
| `DAZI_CLIENT_RELEASES_DIR` | unset | no | Optional local desktop-client release directory. |
| `DAZI_CLIENT_DOWNLOAD_BASE` | unset | no | Optional HTTPS base installers are downloaded from ({version} is replaced). |
| `DAZI_CLIENT_RELEASES_URL` | unset | no | Optional HTTPS URL of a published release.json; files are fetched next to it. |
| `DAZI_GROUPS_ENABLED` | `true` | no | Group availability (true, false, pilot). |
| `DAZI_GOALS_ENABLED` | `true` | no | Goal availability (true, false, pilot). |
| `DAZI_DECISIONS_ENABLED` | `true` | no | Voting availability (true, false, pilot). |
| `DAZI_DUTY_ENABLED` | `off` | no | Duty mode, experimental (off, pilot, on): a person's AI answers colleagues while they are away. pilot opens it to administrators and DAZI_PILOT_USERS, as for groups and goals. Needs goals. See [duty-mode.md](duty-mode.md). |
| `DAZI_PILOT_USERS` | unset | no | Comma-separated pilot user IDs. |
| `DAZI_COMPANY_PROJECTS` | `Company` | no | Comma-separated names of the company-wide projects: everyone signed in reads them, and the first one keeps the roster (`dazi.py profile`). Empty for none. Earlier versions defaulted to `公司共享知识`; set it to that to keep such a project company-wide. |
| `DAZI_MEMORY_SHARE_REVIEW` | `0` | no | Review shared memories before publication (1). |
| `DAZI_FACT_CHECK` | `on` | no | Fact-check mode. |
| `DAZI_FACT_PUSH` | `on` | no | Conflict notification mode. |
| `DAZI_FACT_SWEEP` | `pilot` | no | Scheduled fact review mode. |

Compose fixes the internal database address to `mysql:3306`, the listener to `0.0.0.0:8787`, and the files and plugin key paths under `/app/data`. The database user defaults to `dazi`. Generated links default to the published loopback address. Configure the public URL before distributing a Skill to other machines. For object storage, supply the bucket and both keys; an incomplete S3 configuration is logged and leaves local disk storage active.

| Compose-only variable | Default | Required |
|---|---|---|
| `OPENVIKING_ROOT_API_KEY` | unset | Full profile |
| `OPENVIKING_MODEL_API_KEY` | unset | Full profile |
| `OPENVIKING_MODEL_BASE_URL` | https://api.openai.com/v1 | No |
| `OPENVIKING_EMBEDDING_MODEL` | text-embedding-3-small | No |
| `OPENVIKING_EMBEDDING_DIMENSION` | 1536 | Must match the selected embedding model |
| `OPENVIKING_CHAT_MODEL` | gpt-4o-mini | No |
| `OPENVIKING_CHAT_MAX_TOKENS` | 16384 | Must not exceed the chat model's output limit |

## Duty mode (experimental)

Duty mode lets a person's own AI agent answer colleagues while they are away, under rules the person sets, and pass anything it is unsure about back to them as an in-app message. It is off unless `DAZI_DUTY_ENABLED` says otherwise: `pilot` opens it to administrators and the user IDs in `DAZI_PILOT_USERS` (the same people as the group and goal pilots), `on` to everyone who has goals. Off, the panel shows nothing of it and the duty API answers 503 `DUTY_UNAVAILABLE` (值守模式未开启). Read [duty-mode.md](duty-mode.md), the security model and the known limits in particular, before turning it on.

## Upgrades and backups

Before an upgrade, back up MySQL, the app-data volume (attachments on disk and the plugin encryption key), deployment secrets, the object bucket's prefix when object storage is used (enable bucket versioning or replicate it; the database only holds addresses, so restore the database and the bucket from the same point in time), and the OpenViking volume when enabled. Use a consistent MySQL dump and quiesce writes while snapshotting filesystem data. Test a restore together with the same application and OpenViking versions. Preserve the key file when moving hosts. Losing it prevents decryption of existing plugin credentials.

The Compose file names the project `dazi`, so its volumes are `dazi_mysql-data`, `dazi_app-data` and `dazi_viking-data`; keep that name (or the one you give with `-p`) so upgrades reuse the same volumes. After checking the new release, rebuild with `docker compose up -d --build` (include `--profile full` for full installations). Check health and authentication before resuming traffic. A rollback after schema changes may require restoring the matching backup. Use `docker compose down` to stop while retaining data. **Adding `-v` removes the project's volumes and their data.**

## 中文要点

对象存储直传会校验每个分片的签名字节数。请为上传前缀配置 `AbortIncompleteMultipartUpload` 生命周期规则，自动清理中断上传留下的分片。

轻量版只需设置数据库密码，即可从空库启动，大文件默认存本地数据卷（分片经服务端中转、断点续传、下载由服务端鉴权）。配了 `S3_BUCKET` 和两把 key 就改存任意 S3 兼容对象存储（AWS S3、MinIO、R2、阿里云 OSS 的 S3 端点），浏览器和 Skill 按预签名地址直传直取，桶要私有、开 CORS、加未完成分片的生命周期规则。完整资料检索要另起独立的 OpenViking 服务（AGPL-3.0，本项目不含其代码），它需要嵌入模型和多模态模型的 key；没有 key 时它起不来，key 无效时它能起来但写入和检索都失败，服务会明确回「资料库暂不可用」，私聊、群聊和附件不受影响。桌面客户端安装包可用本地发布目录或公开发布地址（如 GitHub Releases），都没配时首页不出下载入口。登录用本地账号：首次启动时按 `DAZI_ADMIN_EMAIL`、`DAZI_ADMIN_PASSWORD` 建第一个管理员（只在没有管理员时建一次，日志不打密码），之后也可以用 `node server/cli/create-admin.mjs` 建或重置管理员；管理员在管理页「用户」里加人、停用、重置密码。可选开放自助注册（`DAZI_ALLOW_SIGNUP`，可配邀请码）和接入任意 OIDC 身份提供方（`OIDC_*`）。登录会话是 30 天的 HttpOnly Cookie，HTTPS 下带 Secure。登录、设备授权和客户端下载按来源限速（IPv6 按 /64）。独立运行默认只信任回环代理，Compose 默认也信任私网网关；代理必须覆盖所选的 X-Real-IP，或在 XFF 模式追加实际对端地址，否则客户端可以自选来源。健康接口只返回启用状态。值守模式是试验功能，默认关（`DAZI_DUTY_ENABLED=off`）；`pilot` 和群、目标的试点一样，对管理员和 `DAZI_PILOT_USERS` 里的人开，`on` 对所有能用目标的人开，开之前先读 [duty-mode.md](duty-mode.md) 的安全模型和已知限制。变更部署配置后需要重建容器或重启进程。备份应同时覆盖数据库、附件（数据卷或对象存储的前缀，和数据库取同一时间点）、插件加密密钥和 OpenViking 数据卷。
