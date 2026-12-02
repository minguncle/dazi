/**
 * 渲染前修复模型生文常见的"挤在一行"排版：标题与正文/列表项粘连。
 * 只做安全、幂等的换行插入——不改文字内容；已规范的文本是 no-op。
 * 注意：单个 # 是小红书话题标签（#亲子酒店），不当标题处理，只动 ## 及以上。
 */
export function normalizeAgentMarkdown(source: string): string {
  if (!source) return source
  let s = source.replace(/\r\n/g, '\n')

  // a) 行内的 ##/###/#### 标题顶到新段落（前面不是换行/不是 # = 和正文粘在一行了）
  s = s.replace(/([^\n#])(#{2,4})(?=[^#])/g, '$1\n\n$2')

  // a') 给"无空格"标题补一个空格，否则不会被渲染成标题（"###这次"→"### 这次"）
  s = s.replace(/(^|\n)(#{2,4})(?=[^#\s])/g, '$1$2 ')

  // b) 顶层小标题（标题/正文/标签/结尾文案）和紧跟的正文之间断开（"## 正文上周末"→"## 正文\n\n上周末"）
  s = s.replace(/(^|\n)(#{2,4} *)(标题可选|标题|正文|标签|结尾文案)[ \t]*(?=[^\n])/g, '$1$2$3\n\n')

  // c) 行内有序列表项换行（"很多2. 深圳"→换行）；小数安全：点/、后面不接数字才算列表项
  s = s.replace(/([^\n])(\d{1,2}[.、](?!\d)\s*)(?=\S)/g, '$1\n$2')

  // e) 小标题里塞了无序列表或一串话题标签 → 把标题和列表/标签拆开（行级处理，更稳）
  s = repairListyHeadings(s)

  // d) 合并多余空行
  s = s.replace(/\n{3,}/g, '\n\n')
  return s.trim()
}

/** 处理"### 小标题- 项1- 项2"和"### 话题标签#a#b"这类把列表/标签糊进标题的行。 */
function repairListyHeadings(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      const h = line.match(/^(#{2,4})\s+(.+)$/)
      if (!h) return line
      const marker = h[1]
      const body = h[2]

      // 标题里糊了一串 #话题标签："话题标签#a#b" → 标题独立，标签补空格
      const tag = body.match(/^(话题标签|标签)\s*(#\S.*)$/)
      if (tag) {
        const tags = tag[2].replace(/\s*#/g, ' #').trim()
        return `${marker} ${tag[1]}\n\n${tags}`
      }

      // 标题里糊了无序列表："小标题- 项1- 项2(- ...)" → 拆成标题 + 列表
      // 至少 2 项才拆（避免误伤含单个连字符的标题，如 "uni-1"）；破折号后空格可有可无（模型时有时无）
      const list = body.match(/^(.+?)((?:\s*-\s*[^\n-]+){2,})$/)
      if (list) {
        const title = list[1].trim()
        const items = list[2].split(/\s*-\s*/).map((x) => x.trim()).filter(Boolean)
        if (title && items.length >= 2) {
          return `${marker} ${title}\n\n` + items.map((i) => `- ${i}`).join('\n')
        }
      }
      return line
    })
    .join('\n')
}
