# Building and releasing Potluck Desktop

## Local build

Run the commands from the desktop package directory (`desktop/` in the monorepo). Install Node.js 22, npm, stable Rust and the native build tools. Windows needs the MSVC C++ toolchain, Windows SDK and WebView2. macOS needs Xcode command line tools. [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)

```sh
npm ci
node scripts/desktop-release.mjs validate
npm test
npm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo check --locked --manifest-path src-tauri/Cargo.toml
```

Use `npm run tauri:dev` for development. To build the installer on its native platform:

| Platform | Rust target | Build command |
| --- | --- | --- |
| Windows x64 | `x86_64-pc-windows-msvc` | `npm run tauri:build -- --target x86_64-pc-windows-msvc --bundles nsis` |
| Apple Silicon | `aarch64-apple-darwin` | `npm run tauri:build -- --target aarch64-apple-darwin --bundles app,dmg` |

If needed, use `rustup target add <target>`. The default output is `src-tauri/target/<target>/release/bundle/`. Without signing configuration the build produces ordinary installers. macOS uses ad-hoc code signing with no notarization. Windows installers have no Authenticode signature.

## Build-time settings

| Variable | Where it comes from | Purpose |
| --- | --- | --- |
| `POTLUCK_UPDATER_REPOSITORY` | Local environment, defaults to Actions' `GITHUB_REPOSITORY` | Exact GitHub `owner/repo` authorized to supply packages. Required for updater-enabled builds. The release workflow uses its own repository. |
| `POTLUCK_UPDATER_ENDPOINT` | Optional environment or Actions repository variable | HTTPS metadata URL, default `https://github.com/<owner>/<repo>/releases/latest/download/latest.json`. Use a public endpoint with no embedded credentials. Package trust remains scoped to the repository. |
| `POTLUCK_UPDATER_PUBKEY` | Environment or Actions repository **variable** | Paste the contents of the Tauri-generated `.pub` file. An empty value disables automatic checks, update controls and updater artifacts. |
| `TAURI_SIGNING_PRIVATE_KEY` | Release environment or Actions repository **secret** | Contents of the Tauri-generated private key. Passed to the standard Tauri CLI. |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Release environment or Actions repository **secret** | Password chosen when generating the key. |

A local build with the public key alone can receive signed updates but produces no signatures. CI builds for PRs and the main branch receive no signing configuration. A tagged build enables automatic updates only when both the public and private keys are configured. A signing error fails the build.

The initial package URL must be a versioned asset of the configured repository. The client follows HTTPS redirects to that repository's desktop release assets or the exact GitHub download hosts `release-assets.githubusercontent.com` and `objects.githubusercontent.com`. Packages are limited to 256 MiB. The client verifies Tauri's signature and signed version before caching, on cache recovery and at installation. The user confirms installation in the local title bar. [GitHub download domains](https://docs.github.com/en/actions/reference/runners/github-hosted-runners#communication-requirements-for-github-hosted-runners)

## First release

1. Place the workflow at the monorepo root in `.github/workflows/desktop.yml` and the client in `desktop/`. The repository must be public for anonymous clients using the default endpoint. Review who can create `desktop-v*` tags and change release workflows before configuring signing secrets.
2. To enable automatic updates, run `npm ci`, then `npx tauri signer generate -w <secure-path-outside-the-checkout>` on the maintainer's trusted machine. Choose a password. Back up the private key and password securely. Keep the same key for subsequent builds so installed clients can verify their upgrades. Configure the public variable and two secrets listed above. For manual-install-only releases leave signing unconfigured. [Tauri signing guide](https://v2.tauri.app/plugin/updater/#signing-updates)
3. Set the same stable `X.Y.Z` in `package.json`, `src-tauri/Cargo.toml` (package version), and `src-tauri/tauri.conf.json`. Refresh the npm and Cargo lockfiles when the package version changes. Run the local tests and commit the reviewed version. Push tag `desktop-vX.Y.Z` on that commit.
4. Both matrix jobs validate the version, test the project, build native installers, and upload workflow artifacts. The Mac job uses the Apple Silicon target and the macOS 15 runner. GitHub retired its macOS 14 runners on November 2, 2026. [Runner retirement](https://github.com/actions/runner-images/issues/15226)
5. Review the draft release. A signed release has a Windows setup executable (also the Windows updater), Mac DMG, Mac `.app.tar.gz` updater, a `.sig` for each updater, and one `latest.json`. Verify the version, tag URLs, both platform entries and installation instructions. An installer-only release contains the EXE and DMG and identifies automatic updates as disabled. A partial signed set fails before draft creation. If a draft upload fails midway, inspect the existing draft before retrying.
6. Publish the reviewed draft. For the default feed, mark the signed desktop release containing `latest.json` as **Latest**. When publishing an installer-only release, keep the previous signed release as Latest if installed clients still use its feed. The GitHub latest-release alias is repository-wide. In a monorepo, coordinate this setting with other products. If they need separate latest releases, configure a dedicated HTTPS metadata endpoint when building the first client, and serve the desktop release's manifest there. Each artifact URL must still point to this repository's tagged desktop release.

## Verify two consecutive versions

1. Use a public test repository and its own publishing key. Publish signed version A and install its Windows executable and Mac app (copy the app to Applications first). Record the version and the selected collaboration server.
2. Publish a higher signed version B with the same key. Check the anonymous default metadata URL returns B. Inspect `windows-x86_64` and `darwin-aarch64`; each URL must name a versioned release asset and its signature must match the corresponding `.sig` file.
3. Run A on each platform. Use the panel's update check or wait for the background check. B should download, verify and show the restart prompt. Postpone, quit, and reopen A to verify the cached update still appears. Switch collaboration servers and confirm the same update is available.
4. Choose **Restart and update**, confirm the running version is B, then check again. There should be no newer version. In the test repository, use a fresh A installation without a pending update to test a manifest with a mismatched signature; the download must never become ready for installation.
5. Install a build made without the public key. Confirm that the update controls are absent and that startup makes no metadata request. Upgrade such a build manually when moving to a signed channel.

## 中文要点

在单仓库的 `desktop/` 下执行本地命令。维护者自行在仓库外生成并备份签名密钥。公钥内容放入仓库变量，私钥内容和口令分别放入同名 Secrets。普通 CI 只提供安装包。发布时先统一三处版本并更新锁文件，再推送 `desktop-vX.Y.Z` 标签。两平台构建成功后审核草稿、说明及清单，再公开发布。先在测试仓库用连续两个版本验证缓存恢复、用户确认安装和错误签名拒绝。
