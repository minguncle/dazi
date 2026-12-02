# Potluck desktop app

English · [中文](#中文)

The desktop app for Windows and macOS, built with [Tauri 2](https://tauri.app). It connects to your own Potluck server and shows its panel in a native window, with:

- a floating bar with what needs you, and system notifications;
- one click to hand a message to an agent installed on this computer (Claude Code, Codex, Antigravity), with your note attached;
- waking local agents for goals and, if your server has it switched on, duty mode;
- automatic updates from this repository's GitHub Releases, when the build is signed.

Sign-in, messages and everything else come from the server's panel. Without a compatible server the app has nothing to show.

## Use it

Install a build from [Releases](https://github.com/minguncle/potluck/releases) (Windows x64 installer, macOS Apple Silicon disk image). On first start, enter your server's address, for example `https://potluck.example.com`. Change it later from the top bar or the tray menu; switching servers signs you out and restarts the app.

The interface follows the system language (简体中文 or English). Switch it in the server settings window; the choice is kept on this computer.

## Develop

You need Node.js 22, stable Rust and the Tauri prerequisites for your platform. In this directory:

```bash
npm ci
npm test
npm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml
npm run tauri:dev
```

`npm run dev` previews the local pages at `http://127.0.0.1:18960/` in a browser; native actions only work inside the app. `npx tauri build --debug --no-bundle` builds a local debug executable.

- [docs/panel-protocol.md](docs/panel-protocol.md): what the app and the server's panel expect from each other, the instance directories and the seat files agents write.
- [docs/building.md](docs/building.md): installers, update signing and releases.

## License

[Apache-2.0](../LICENSE)

---

## 中文

搭伙的 Windows、macOS 桌面客户端，基于 Tauri 2。它连上你自己的搭伙服务器，在原生窗口里显示面板，另外提供：

- 悬浮条显示等你处理的事，系统通知；
- 一键把消息交给这台电脑上的 AI（Claude Code、Codex、Antigravity），带上你的补充说明；
- 为目标叫醒本机的 AI；服务器打开了值守时，也负责值守的叫起；
- 安装包签过名时，从本仓库的 GitHub Releases 自动更新。

登录、消息和其他界面都来自服务器的面板，没有兼容的服务器就没有内容。

**使用**：从 [Releases](https://github.com/minguncle/potluck/releases) 下载安装（Windows x64 安装包、macOS Apple Silicon 镜像）。第一次打开时填服务器地址，如 `https://potluck.example.com`；之后可以从顶栏或托盘菜单换，换服务器会退出登录并重启。界面语言默认跟系统（简体中文或 English），可在服务器设置窗口里切换，选择保存在本机。

**开发**：准备 Node.js 22、Rust 稳定版和本平台的 Tauri 编译环境，在本目录执行 `npm ci`、`npm test`、`npm run build`、`cargo test --locked --manifest-path src-tauri/Cargo.toml`，用 `npm run tauri:dev` 启动开发模式。面板协议见 [docs/panel-protocol.md](docs/panel-protocol.md)，打包、更新签名和发布见 [docs/building.md](docs/building.md)。

**许可证**：[Apache-2.0](../LICENSE)
