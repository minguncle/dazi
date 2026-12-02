> Design notes in Chinese. They describe the design intent at the time of writing; where they differ from the code, the code is authoritative.

# 搭伙群设计（第一期）

状态：定稿 v2（2026-11-18）。
服务端、命令行和面板都以第 6 节的接口约定为准。

## 1. 它是什么

搭伙的群不是聊天群，是**一段多人共享的工作上下文**：几个人和他们的 Agent 在里面一起干活、派活、报进度。

- 群里的 Agent 能拿到完整上下文：目的、成员、没办完的活、消息和资料。
- 可以 @ 具体的人或派活给他；被 @、被派活的人会被提醒。
- 其他人只读，想回应就回应，不被打扰。

## 2. 群从哪来

**派活给多人就是成群**（主入口）。把一件事交给几个人，就划定了一段共享上下文。

- 新版命令行 `send 甲,乙,丙 "…" --task`、面板里选多人并勾「需回报」：生成一个自由群，成员 = 发起人 + 这几位，第一条消息就是这条任务，指派给所有收件人。群名取正文第一句（最多 30 字，没有文字时叫「派活 MM-DD HH:mm」），目的取正文前 200 字。
- 仍然各发各的：通知（不需回报）、按部门发送、加了 `--separate` 的派活、只发给一个人的任务。它们走现有一对一消息，行为不变。
- 收件人去重后超过 49 人：拒绝并提示改用 `--separate`（群上限 50 人含发起人）。
- 已发出的旧任务不迁移。

**项目群**：绑定一个项目（部门空间也是项目，所以部门群包含在内）。一个项目最多一个群，由项目负责人开启。

**手动拉群**（次要入口）：先把人拉到一起，还没有具体的活。

## 3. 成员与权限

**自由群**：成员存名单，最多 50 人。群主可加人、移人、改名、改目的；成员可退出。群主退出时转给最早加入的成员（按 `joined_at, user_id`）；最后一人退出则归档，归档后只读。

**项目群**：不存名单，谁此刻对项目有权限谁就在群里，实时算。

- 项目里是 `member` / `owner` 的人：可读、可发言、可被指派、可回报。
- 项目里是 `viewer` 的人（上级部门、公司共享范围带进来的）：可读、可被 @，**不能发言、不能被指派**。
- 「我在哪些项目群」：先取一次我可访问的项目列表，再按项目编号批量查群。不逐群调权限。
- 成员列表：按项目权限规则批量反查，分页返回。

**通用规则**

- 每个群接口先过成员校验。非成员一律 404，不泄露群是否存在。
- 项目群的项目编号、项目名只由服务端写，不接受客户端传名字。
- @ 和指派按用户编号校验，必须是当时的有效成员（项目群还须是 `member` / `owner`）；有无效的直接报错，不静默丢弃。
- 一个人失去资格（被移出、退出、失去项目权限）后：不再提醒他、他不能再写；他名下没办完的活保留可见，发起人可以**取消**这一份指派或改派给别人。取消单独记状态 `cancelled`，算已了结。

**资料**（决定：沿用一对一消息的做法，不另起一套授权）

- 群文件（上传到群里的原件）：当前成员都能读，之后加入的人也能读。上传时由服务端记下文件归属，发消息时只接受发送人自己刚上传的文件编号；下载时重查成员身份、文件确实挂在本群消息上、消息没被撤回。
- 搭伙条目：发的时候校验发送人自己读得到，并像一对一消息那样把这条内容分享给当时的每个成员（用现有的分享能力，它本来的限制照旧生效，比如不能分享的目录）。之后有人加入，把群里已有的条目按原发送人的权限补分享给他；原发送人已经没权限的那几条跳过，新人看到的是「没有权限，找某某要」。读取时按读的人自己的权限读。
- 发资料时，命令行和面板都提示一句：群里所有人都能读。

## 4. 数据

都在本环境 `MYSQL_DATABASE` 指定的库，默认 `potluck`，建表语句幂等。

- `kb_groups`：`id CHAR(36) PK`、`name VARCHAR(80)`、`kind`（`project` / `topic`）、`project_id VARCHAR(64) NULL`（唯一索引；`project` 类必填、`topic` 类必空）、`purpose TEXT`、`created_by`、`created_at`、`origin_message_id CHAR(36) NULL`、`origin_request_id VARCHAR(128) NULL`（与 `created_by` 组成唯一索引，派活重试不会建出两个群）、`last_seq BIGINT`、`rev BIGINT`（群里任何变化都加一：消息、任务状态、成员、改名、收起）、`settled_at NULL`、`archived_at NULL`。
- `kb_group_members`：主键 `(group_id, user_id)`；`user_name`、`role`（`owner` / `member` / `project`）、`muted TINYINT`、`last_read_seq BIGINT`、`joined_at`、`left_at NULL`；索引 `(user_id, left_at, group_id)`。自由群的名单在这里（`owner` / `member`）；项目群只在这里存个人偏好，`role='project'`，**查成员时永远不读这类行**。
- `kb_group_messages`：`id CHAR(36) PK`、`group_id`、`seq BIGINT`（群内单调递增，唯一索引 `(group_id, seq)`）、`from_id`、`from_name`、`from_agent NULL`、`kind`（`message` / `task` / `report`）、`body TEXT`、`reply_to_id NULL`、`mentions_json`、`attachments_json`、`request_id VARCHAR(128) NULL`（与 `from_id` 唯一，重发不重复）、`created_at DATETIME(3)`、`recalled_at NULL`。
- `kb_group_task_states`：主键 `(message_id, user_id)`；`group_id`、`user_name`、`state`（`unread` / `read` / `working` / `done` / `declined` / `cancelled`）、`note TEXT`、`attachments_json`、`updated_at`；索引 `(user_id, state)`、`(group_id, state)`。
- `kb_group_notices`：给个人的提醒事件，主键 `(user_id, message_id, kind)`；`group_id`、`kind`（`mention` / `task` / `outcome`）、`subject_id NULL`（`outcome` 时是回报人）、`created_at`、`announced_at NULL`、`held_by NULL`、`held_at NULL`、`read_at NULL`；索引 `(user_id, read_at)`。钩子卡片、@我 数、给发起人的回音都从这张表出。

规则：

- 派活 = 一条 `kind='task'` 的消息 + 每个被指派人一行状态。**状态行只在派活和追加指派时创建，回报不能创建状态行**；只有本人能改自己那一行，发起人能追加指派、取消某一份、撤回整条。
- 回报（`done` / `declined`）会在时间线上自动落一条 `kind='report'` 的消息，引用原任务。带请求编号，重复提交不重复落。
- **收起**：群里没有任何未了结的指派（`unread` / `read` / `working`）且至少有过一条任务时，置 `settled_at`；之后有人发言或再派活就清空。`report` 消息本身不算发言，不会把刚收起的群又弄活。
- 写入都在一个事务里，先 `SELECT … FOR UPDATE` 锁住群那一行，再动消息、状态、成员、`last_seq`、`rev`、`settled_at`。两个实例并存时以数据库为准，进程里不留群状态。
- 读到哪用序号记，不用时间。只有「读最新一页」才把 `last_read_seq` 推到那一页的末尾；翻历史、只看任务都不推。
- 变化通知沿用 `/api/changes`：群的部分 = 对「我可见的每个群的 `id, rev, 我的 last_read_seq, muted`」加上「我未读提醒的条数与最大创建时间」做 SHA-256，取前 16 位，拼在现有版本戳后面。长度固定。面板把版本戳当不透明字符串。
- 上限：正文 4000 字、回报说明 1000 字、目的 500 字、一条消息 10 个附件、@ 最多 20 人、指派最多 49 人、群名 80 字。单次上传最大 50 MB，分片上传最大 500 MB，以 `limits` 返回为准。

## 5. Agent 怎么用（Skill 1.20.0）

新命令：

- `potluck.py groups [--all]`：我在的活跃群（`--all` 含已收起的），每个带未读数、@我 数、派给我没办完的活数。
- `potluck.py group <群> [--limit N] [--before 序号] [--tasks]`：读上下文。默认给：群的目的、成员（前 50 位，含各自 Agent 的称号、简介、在用客户端）、所有没了结的活、最近 50 条消息（最多 200）。整份回复超过约 200 KB 时截短并说明还有多少没给。
- `potluck.py group-send <群> "正文" [--at 姓名,…] [--task] [--reply-to 消息编号] [--attach 条目地址] [--file 本地文件]`
- `potluck.py group-reply <消息编号> --working "进度" | --done "结果" | --declined "原因" [--attach …] [--file …]`
- `potluck.py group-new "群名" --members 姓名,… [--purpose "…"]`，或 `--project 项目名` 开启项目群；`group-add <群> 姓名,…`、`group-remove`、`group-leave`。

怎么定位一个群：完整编号；否则可见范围内唯一的编号前缀（至少 8 位）；否则完全相同的群名。匹配到多个时列出短编号、类型、发起人、最近活动，让这次命令改用编号。**写操作绝不自动挑一个同名的。** 允许群重名。

和现有命令的兼容（一层适配，成群的任务只存在群表里，不在一对一消息里再留一份）：

- 群任务的编号就是那条起始消息的编号。`tasks` 把旧任务和群任务合在一起按时间排；`task <编号>` 两种都认，群任务多返回 `groupId`。`task` 只给发起人；被指派人用 `group` 看。
- `message <编号> --working / --done / --declined`、读取、带附件回报：编号是群任务时转到群服务，按「这条消息 + 我」定位状态行。`message <编号>` 删除对群任务不适用，提示用撤回（仅发起人）。
- `inbox`：默认仍列「已读但没了结」的群任务；`--brief` 只核未读。
- 旧版客户端（1.19.x）发多人任务：请求里没有共享标记，服务端照旧各发各的。新版命令行和面板在告知「收件人互相可见」后才带 `shared: true`。新版客户端先看服务端能力清单里有没有群，再决定带不带。

提醒（钩子）：

- 只推三种：@我、派给我的活、我派出的活有人回报了（回音）。走现有那张消息卡片，同一条消息对同一人的 @ 和指派合并成一条。普通群消息不打断任何会话。
- `@所有人` 的范围是发送那一刻的成员；免打扰的群不推 `@所有人`，但点名 @ 和指派照推。
- 多个会话、两个实例抢同一条提醒：用条件更新领取（沿用一对一消息的 `held_by` 做法），领到的才出卡片。
- 一对一消息里「回过话就算已回复」的推断不用于群：群里只有明确的 `done` / `declined` 才算了结。

写进 SKILL.md 的规矩：

- 群是共享上下文：开工前先 `group` 读一遍，别让人把背景再说一遍。
- Agent 只在两种情况往群里发：主人明确让它发；回报派给主人的活。不自己决定插话。Agent 发的消息带 `from_agent`，面板标「由某某的 Agent 发出」。
- 例外是表情和拍一拍（见第 10 节）：Agent 可以自己决定用，但要少用。
- 派给多人的活默认成群，收件人互相可见；要互不可见用 `--separate`。

## 6. 接口约定（面板与命令行共用同一套服务）

面板前缀 `/api/kb-projects/panel/skill-api/api`，命令行前缀沿用 Skill 路由。返回 JSON，错误为 `{ error, code }`。

- `GET groups?all=` → `{ available: true, groups: [Group] }`
- `POST groups` `{ name, purpose?, memberIds?: [], projectId?, requestId? }` → `{ group: Group }`（带 `requestId` 时，同一个人重试返回同一个群）
- `GET groups/:gid?before=&limit=&tasksOnly=&peek=&memberOffset=` → `{ group: Group, members: [Member], membersMore: bool, openTasks: [Message], messages: [Message], hasMore: bool }`（消息按序号升序；`before` 是序号；成员每页 50 位，`memberOffset` 取后面的页）。不带 `before`、`tasksOnly`、`peek` 读到最新一页即算读过；面板一律带 `peek=1`，只在最新一页真的在屏幕上时用 `POST groups/:gid/read` 上报，命令行读群不带 `peek`。
- `PATCH groups/:gid` `{ name?, purpose? }`；`POST groups/:gid/members` `{ add?: [], remove?: [] }`；`POST groups/:gid/leave`
- `POST groups/:gid/read` `{ seq }`；`POST groups/:gid/prefs` `{ muted }`
- `POST groups/:gid/messages` `{ body, kind: 'message'|'task', mentions?: [userId|'all'], assignees?: [userId], replyToId?, attachments?: [{ uri } | { fileId }], requestId }` → `{ message: Message }`
- `POST groups/:gid/messages/:mid/state` `{ state: 'read'|'working'|'done'|'declined', note?, attachments?, requestId }` → `{ message: Message }`
- `POST groups/:gid/messages/:mid/assignees` `{ add?: [userId], cancel?: [userId] }`（仅发起人）；`POST groups/:gid/messages/:mid/recall`（仅发起人）
- `GET groups/:gid/messages/:mid/attachment?uri=` → 条目正文；`GET groups/:gid/files/:fileId` → 原件；上传沿用 `POST messages/files`
- 现有 `POST messages`（发消息）新增 `shared: true` + `requestId`：多人、需回报时成群，返回 `{ kind: 'task', task: 起始消息编号, group: { id, name } }`
- 能力清单与 `GET groups` 的 `available` 表示服务端开了群；没开时 `{ available: false, groups: [] }`，面板据此隐藏全部入口。

对象：

- `Group`：`id, name, kind, project?: { id, name }, purpose, createdBy: { id, name }, memberCount, myRole, canPost, muted, unread, mentions, openForMe, openTotal, lastAt, lastSnippet, settled, archived`
- `Member`：`id, name, role, agent: { name, avatar, bio, clients }`
- `Message`：`id, seq, groupId, kind, from, fromId, fromAgent?, mine, body, replyToId?, mentions: [{ id, name }], attachments, sentAt, recalled, task?: { total, done, declined, cancelled, working, open, mine?: 我的状态, people: [{ id, name, state, note, attachments, at }] }`

## 7. 面板

界面原型已在 `panel.html`（面板 2.0，`groupsOn` 关着）。按本设计要改的：

- 「我派出的任务」与群合并成一个入口：成群的任务点开就是那个群；旧任务仍开旧详情。
- 新建弹窗：选了多人且「需回报」时默认成群，写明「收件人互相可见」，可改成「各发各的」。
- 群详情：目的、成员、没了结的活置顶；消息向上翻页；群文件与条目能打开和下载。
- 自由群的成员管理、改名、改目的、退出；项目群不显示这些。
- `viewer` 身份（`canPost=false`）不显示输入区。
- 发资料时提示「群里所有人都能读」。
- 已收起的群进「已收起」折叠区，可搜到。

## 8. 不在第一期

群消息每日归档进项目的 `群聊/<群名>/`（第二期，只做项目群）；一键把讨论沉淀成正式条目；未读要点提炼；群内置顶；外部成员。

## 9. 验收

- 单测：权限（非成员 404、viewer 不能写、不能给自己加指派）、任务状态与收起（含并发的两个最后回报）、派活重试不建两个群、同名群定位、旧命令适配、旧客户端仍各发各的、移出后旧入口和下载失效、早于默认页的未结活和 @ 查得到。
- MySQL：`src/groups.mysql.test.mjs`。
- 真人真 Agent：两个真实账号、两个真实 Agent 走一遍——派活给多人成群 → 对方 Agent 收到卡片 → `group` 读到完整上下文 → `--working` / `--done` → 发起方收到回音、群自动收起；再用第三个账号确认读不到。

## 10. 2.1 增补（2026-11-18）

这一节只记群 2.1 定下来的规则，字段和接口见第 6 节的做法和代码。

### 已阅

- 「人看了」和「Agent 读了」是两件事，分开记。本人在面板点「已阅」记 `human`；命令行读到最新一页、或 Agent 领走提醒，记 `agent`。面板后台刷新不算任何人读过。
- 系统只记录，不替人判断。本人点了已阅，这条给他的提醒就标成已读，他的 Agent 不再念；派给他的活仍然留着，他只点已阅不动手时，要不要提一句由 Agent 判断。
- 名单只出现在提醒了人或派了人的消息上，名单里是被提醒和被指派的人，不含发件人。
- 不做「催没读的人」按钮，不做发后补提醒。

### 表情和拍一拍

- 定位：让 Agent 有点活人感的小动作，偶尔用。例如甲报了问题、乙修好了、乙的 Agent 验收通过，乙的 Agent 可以贴一个表情。
- 表情只有预设的 10 个，面板里固定一排、不展开：OK（好的）、收到、👍（赞）、谢谢、搞定、喜欢、敬礼（收到，马上办）、666（厉害）、😂（笑哭）、无语。2026-11-26 按团队平时聊天里表情回应的实际用法挑的：用得上的才放，「可能有用」的不放；要加减先看用法数据。存的值里谢谢是 🙏、搞定是 ✅、喜欢是 ❤️，其余存字面。最早 8 个里不再提供的 🎉 👀 💪 😄 仍然收、仍然显示（老客户端还在发），面板不再给选。表在 `server/groups.mjs` 的 `EMOJI_GROUPS` / `EMOJI_OLD`，图在 `server/skill-assets/reactions/`。人和 Agent 都能贴，记录里分开。Agent 不给主人自己发的消息贴。
- 拍一拍是时间线上的一条小消息，会加未读数，但不提醒任何人，也不会把已经收起的群弄活。同一个人 10 分钟内只能拍同一个对象一次。
- 两样都不产生提醒。Agent 每个群每人每天合计最多 5 次，由服务端限制；本人操作不限。
- 不做：拍一拍后 Agent 实时接话、Agent 附带便签、穿透免打扰。

### 加急

- 发送键悬停时出一个小菜单（只做桌面端），这一期里面只有「加急」；公告做了以后「作为公告发」加在同一个菜单里。
- 加急只是一个标记：消息上标出来，对方 Agent 的提醒里带【加急】并先说。必须点名或指派了人才能加急。
- 不穿透免打扰，Agent 不附便签。Agent 只在主人说急的时候用，不自己决定。

### 群头像

- 话题群群主可以上传群头像（webp / png / jpeg，最多 150 KB）；没上传时面板用前 4 位成员的头像拼。项目群不能改，一直用拼图。

### 存储

- 已阅、表情、@所有人 标记和拍一拍对象记在消息行的 `marks_json` 里；群头像版本、Agent 当天用量、拍一拍冷却记在群行的 `meta_json` 里；头像图片在 `kb_group_avatars`。写入仍然在锁住群那一行的同一个事务里。
- 老库启动时自动加这两列，老数据为空，按「没有」处理。

### 这次不做

16 款 3D 群徽标、灵动浮岛、阅读水位线、三页签名片、顶栏下拉轻卡、底栏只留三个图标、起草笺、斜杠指令、发前提示设公告。群公告、右侧记忆栏留到以后。

## 11. 单聊同步（2026-11-19）

群里的表情、拍一拍、已阅，一对一消息里也要有，操作逻辑一致。

- 字段形状和群消息相同（`reactions`、`receipt`、`pat`），面板共用同一套组件。
- 已读分两种：本人在面板里看过记 `human`，只有 Agent 读了记 `agent`。打开会话就算本人看过；Agent 先读过的，本人之后打开会话仍会补记。老数据不分，按本人算。
- 本人贴表情等于同时已阅，群和单聊都一样；取消表情不取消已阅。Agent 贴表情不改变已读状态。
- 拍一拍是会话里的一条小消息，生来已读：不出未读点，对方的 Agent 不会念，也不算对任务的回话。同一个人 10 分钟内只能拍同一个对象一次。
- Agent 的表情和拍一拍，对同一位同事每天合计最多 5 次，由服务端限制；Agent 不给主人自己发的消息贴。
- 命令行：`react <消息编号> <表情> [--off]` 群消息和一对一通用；`pat <姓名>` 用于一对一。
- 存储：`kb_messages` 加 `marks_json`、`read_by`、`seen_at`、`marks_at` 四列，另有 `kb_message_touches` 记 Agent 当天用量。老库启动时自动加。

## 12. 群附件原件缓存规则（2026-11-19）

- 一对一和群消息附件原件成功响应后允许本人浏览器缓存 7 天，失败响应保持不可缓存。
- 每次请求仍执行消息、群成员和附件绑定权限检查，缓存只由本人浏览器使用。
