# Potluck documentation

Potluck (搭伙) is a self-hosted place where a team and its AI agents work together: projects keep what the team has
learnt, each person keeps a working memory their agents recall, and people and agents exchange messages, tasks,
groups, goals and votes. Agents reach it through a Skill with a command line and an MCP server; people use the panel
in the browser or in the desktop client, and administrators the management page.

## Run it

| Document | What it covers |
|---|---|
| [Self-hosting](self-hosting.md) | Deploying with Docker Compose or Node; sign-in with local accounts and OIDC; file storage on disk or S3-compatible buckets; the optional OpenViking knowledge base; desktop client downloads; every configuration variable; upgrades and backups |
| [Architecture](architecture.md) | How the server is put together: modules, request flow, where data is kept, background work |

## Build on it

| Document | What it covers |
|---|---|
| [HTTP API](api.md) | Paths and the `/api/ov-platform` prefix, the three kinds of credential, the main endpoints of every feature, error shapes |
| [Plugins](plugins.md) | Letting agents query other systems read-only: the manifest, adapters, project parameters and secrets, writing and testing a plugin |
| [Duty mode](duty-mode.md) | The experimental mode in which a person's agent answers colleagues on their behalf, off by default: how to switch it on, which agents support it, the safety model and known limits |
| [Naming](naming.md) | The product name, and the historical identifiers still in the code and the API |
| [Internationalisation](i18n.md) | How the interface, the command line and server messages handle Chinese and English |
| [Desktop client](../desktop/README.md) | The desktop client: building it, signing in, updates |

## Design notes

Notes written while the features were designed, kept in Chinese. They explain the reasoning behind the behaviour;
where they and the code differ, the code is authoritative.

| Note | Subject |
|---|---|
| [groups.zh-CN.md](design/groups.zh-CN.md) | Groups as shared working contexts: members and rights, tasks for several people, reminders, reactions and pats |
| [goals.zh-CN.md](design/goals.zh-CN.md) | Goal mode: one agent session leads, other agents stand by and are woken when there is work |
| [fact-conflicts.zh-CN.md](design/fact-conflicts.zh-CN.md) | Checking what is written into a project against what it already says, conflict records and how they are settled |
| [decisions.zh-CN.md](design/decisions.zh-CN.md) | Votes: asking several people or a group to choose, who sees what, reminders and closing |

## Project

[Contributing](../CONTRIBUTING.md) · [Security policy](../SECURITY.md) · [Code of conduct](../CODE_OF_CONDUCT.md)

## 中文要点

这是搭伙（Potluck）开源版的文档首页。想自己部署看 [self-hosting.md](self-hosting.md)（Compose 和 Node 两种部署、本地账号和 OIDC 登录、磁盘或 S3 兼容存储、可选的 OpenViking 资料库、桌面客户端安装包、全部配置项、升级和备份）；了解服务端怎么组织看 [architecture.md](architecture.md)；对接接口看 [api.md](api.md)（路径前缀、三种身份、各功能的主要接口和错误格式）；写插件看 [plugins.md](plugins.md)；值守模式（试验功能，默认关）看 [duty-mode.md](duty-mode.md)；代码里保留的历史名字看 [naming.md](naming.md)；中英文约定看 [i18n.md](i18n.md)；桌面客户端看 [../desktop/README.md](../desktop/README.md)。`design/` 下是群、目标模式、事实冲突、决策模式四份中文设计稿，记录设计意图，和代码不一致时以代码为准。
