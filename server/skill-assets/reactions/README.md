# 消息表情回应的图

面板里贴表情、消息下显示的表情都用这里的图，不用系统自带的 emoji 字体（各系统画风不一，Windows 10 还缺字）。

- 脸、手势、物件（thumbs、love 喜欢、salute 敬礼、joy、melt 无语，以及老客户端还会发的 party、eyes、muscle、smile）：
  微软 Fluent Emoji 的 Color 版（https://github.com/microsoft/fluentui-emoji ，取自提交 1ffb34c752ec，MIT 许可，见 LICENSE-fluentui-emoji.txt），
  从矢量图直接出成 96×96 webp，没有改画。
- 文字贴纸（ok 好的、shoudao 收到、gaoding 搞定、xiexie 谢谢、666 厉害）：搭子自己排的字。图里只有字的形状（白字、透明底、高 64），
  颜色由面板按浅色、深色主题填（`server/panel-page/css/040-tasks-pills.css` 里的 `--tag-*` 和 `[data-art]`），所以不分深浅两套图，也没有描边、白边和阴影。
  字体是思源黑体 Bold（Source Han Sans，SIL OFL 1.1），右倾 8°；仓库里只放出好的图，不放字体文件。
- 收到、搞定、谢谢三张图里的字是中文：英文界面下面板不用这三张图，直接用 CSS 写出表情的名字（Got it、Done、Thanks），
  同样的填色、右倾 8° 和高度（`server/panel-page/css/040-tasks-pills.css` 的 `.word.lettered`）；OK、666 两种语言都用图。存的值不变，还是 收到、✅、🙏。
- 重新出图：`scripts/reaction-art.mjs`（用法写在文件开头）。新增文字贴纸后，把它打印的宽高比填进
  `server/panel-page/css/040-tasks-pills.css` 的 `[data-art]`。
- 哪个表情用哪张图、叫什么名字，在 `server/groups.mjs` 的 FACES（面板里能选的）和 OLD_FACES（不再提供、但还认还画的）里，名字在 `groups.json` 的 `groups.reaction.*`；
  新增一张图要同时登记在那里，服务端只发登记过的名字。
