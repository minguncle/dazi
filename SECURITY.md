# Security Policy

[中文说明见下方](#安全策略)

## Reporting a vulnerability

Please **do not** open a public issue for security problems.

Report vulnerabilities privately through GitHub's
[private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)
on this repository ("Security" tab → "Report a vulnerability").
Include the affected version or commit, steps to reproduce, and the impact you
observed. We aim to acknowledge reports within 5 working days.

## Scope notes

Potluck connects people with their own AI agents (Claude Code, Codex,
Antigravity and others running on their machines). Some features deserve extra
care:

- **Duty mode (experimental, off by default).** An agent answers colleagues'
  messages on its owner's behalf while the owner is away. Messages from other
  people are untrusted input and may contain prompt injection. Potluck limits
  what an on-duty agent can do (a tool allow-list and a command gate), but these
  limits depend on what each agent tool supports. Some agents cannot be gated at
  all and are clearly marked as "no command restriction". Do not enable duty mode
  on a machine or account that holds data you would not want a colleague's
  message to reach.
- **Agent handoff.** "Hand to AI" passes a message to a local agent for the
  owner. The owner stays responsible for what their agent does.
- **Plugins** call external HTTP services with credentials configured by an
  administrator. Treat plugin manifests and their secrets like code and secrets.
- **Self-hosting.** You are responsible for TLS, backups, database credentials
  and network exposure of your deployment.

## Supported versions

Only the latest release receives security fixes during the early (0.x) stage.

---

# 安全策略

## 报告漏洞

安全问题请**不要**开公开 issue。请通过本仓库的 GitHub 私密漏洞报告
（「Security」页 →「Report a vulnerability」）提交，写明受影响的版本或提交、复现步骤和影响。
我们会在 5 个工作日内回复。

## 需要特别注意的地方

- **值守（试验功能，默认关闭）**：主人不在时由他的 AI 代回同事的消息。别人的消息是不可信输入，
  可能带提示注入。搭伙会限制值守中的 AI 能做的事（工具白名单和命令关卡），但能限制到什么程度取决于
  各家 AI 工具本身的能力；做不到限制的会明确标出「没有命令限制」。不要在存有不想让同事消息够到的
  数据的电脑或账号上开值守。
- **转给 AI**：把消息交给主人本机的 AI 处理，AI 做的事由主人负责。
- **插件**会用管理员配置的凭据调用外部服务，插件清单和其中的密钥要按代码和密钥来管理。
- **自行部署**：TLS、备份、数据库凭据和对外暴露范围由部署方负责。

## 支持的版本

0.x 早期阶段只对最新版本修复安全问题。
