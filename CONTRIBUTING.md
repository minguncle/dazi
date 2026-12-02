# Contributing to Potluck

Thanks for helping. Issues, fixes, docs, translations and new plugins are all welcome. 中文要点在本文末尾。

## Before you start

- For a bug, open an issue with what you did, what you expected and what happened. Leave out tokens, passwords and real people's data.
- For a security problem, do not open an issue. Follow [SECURITY.md](SECURITY.md).
- For a larger change, open an issue first so we can agree on the approach.

By contributing you agree that your contribution is licensed under [Apache-2.0](LICENSE), the same as the project.

## Repository layout

| Path | What it is |
| --- | --- |
| `server/` | The Node.js server: API, panel and home page (`server/skill-assets/`), the skill and its command line (`potluck.py`, hooks, MCP) |
| `src/` | The admin page (Vue 3) and the server's tests (Vitest) |
| `desktop/` | The desktop app (Tauri 2, Rust and plain JS) |
| `docker/`, `docker-compose.yml` | Container image and Compose profiles |
| `docs/` | Documentation |

## Server

You need Node.js 22, Python 3 (the command-line tests run it), and Docker if you want the MySQL tests.

```bash
npm ci
npm run build              # type-check and build the admin page
npx vitest run             # unit tests; the MySQL tests skip themselves
```

MySQL tests run against a throwaway MySQL 8.0:

```bash
docker run -d --name potluck-test-mysql -e MYSQL_ROOT_PASSWORD=test-only -p 127.0.0.1:3307:3306 mysql:8.0
RUN_KB_PROJECT_DB_TEST=true MYSQL_HOST=127.0.0.1 MYSQL_PORT=3307 MYSQL_USER=root MYSQL_PASSWORD=test-only \
  npx vitest run mysql.test
docker rm -f potluck-test-mysql
```

To run the server locally, copy `.env.example` to `.env`, point it at a MySQL database and run `npm run server`. `npm run dev` serves the admin page with hot reload. The easiest full setup is still `docker compose up -d --build`.

Interface text lives in the locale files (see [docs/i18n.md](docs/i18n.md)). Add every new string in both `zh-CN` and `en`; `node scripts/i18n-check.mjs` fails when the two differ.

## Desktop app

You need Node.js 22 and stable Rust. On Windows, the WebView2 runtime; on macOS, Xcode command-line tools.

```bash
cd desktop
npm ci
npm test
npm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml
npm run tauri:dev          # run it against a server you configure on first start
```

[desktop/docs/building.md](desktop/docs/building.md) covers installers, signing and releases.

## Pull requests

- Keep a pull request to one change, and include tests for behaviour you add or fix.
- Do not weaken or delete existing assertions to make a test pass. If an assertion is wrong, explain why in the pull request.
- Run the checks above for the part you changed. CI runs them on every pull request.
- Commit messages can be in English or Chinese. Say what changed and why.
- Never commit secrets, real user data or screenshots with real names. Use example data such as `example.test`.

## 中文要点

- 报 bug 开 issue，写清做了什么、想看到什么、实际看到什么，别贴令牌、密码和真实的人的数据；安全问题按 [SECURITY.md](SECURITY.md) 私下报。
- 服务端：Node.js 22、Python 3；`npm ci`、`npm run build`、`npx vitest run`；MySQL 测试按上面的命令起一次性 `mysql:8.0` 再跑 `mysql.test`。
- 客户端：进 `desktop/`，`npm ci`、`npm test`、`npm run build`、`cargo test --locked --manifest-path src-tauri/Cargo.toml`。
- 新加的界面文字中英两份都要写，`node scripts/i18n-check.mjs` 会查。
- 一个 PR 只做一件事，带测试；不许为了让测试通过删断言或放松断言。提交说明中英文都行。
