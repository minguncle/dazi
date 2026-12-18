/**
 * What colleagues get from a work conversation: the very paragraphs that were said, never a rewrite.
 * The model only points at paragraphs by number; the text that is stored is cut here, by code, so nothing can be
 * changed, added or lost inside a paragraph. Who said each one comes from the transcript, not from the model.
 * Everything that decides whether something leaves the person's own space (which project, contact details, prices,
 * secrets, what may go to the whole company) is checked against the paragraphs actually cut.
 */
export const MAX_EXCERPTS = 4
const MAX_PIECES = 12, MAX_PIECE = 1500, MAX_BODY = 6000, MAX_CONVERSATION = 60_000
export const EXCERPT_KINDS = ['决策', '进展', '经验', '卡点']
const clip = (value, limit) => [...String(value ?? '').trim()].slice(0, limit).join('')

/** The conversation as numbered paragraphs. Each keeps its speaker; a code block or table is never split. */
export function paragraphsOf(text, { earlier = '' } = {}) {
  const read = (source, fresh) => String(source ?? '').split(/^(?=(?:用户|AI|助手)：)/m).flatMap(turn => {
    const spoken = turn.match(/^(用户|AI|助手)：/)
    const speaker = spoken ? (spoken[1] === '用户' ? 'user' : 'ai') : 'user'
    const body = spoken ? turn.slice(spoken[0].length) : turn
    const pieces = [], lines = body.split('\n')
    let piece = [], fenced = false
    const flush = () => { const value = piece.join('\n').trim(); if (value) pieces.push(value); piece = [] }
    for (const line of lines) {
      if (/^\s*```/.test(line)) fenced = !fenced
      if (!fenced && !line.trim()) flush()
      else piece.push(line)
    }
    flush()
    return pieces.map(value => ({ speaker, text: value, fresh }))
  })
  const all = [...read(earlier, false), ...read(text, true)]
  let size = all.reduce((sum, item) => sum + item.text.length, 0)
  while (all.length && size > MAX_CONVERSATION) size -= all.shift().text.length
  return all.map((item, i) => ({ ...item, no: i + 1 }))
}

/** What the model reads. A very long paragraph is shown shortened, and such a paragraph is never cut out: see pieces. */
export const numbered = paragraphs => paragraphs.map(p =>
  `[${p.no}${p.fresh ? '' : '·旧'}] ${p.speaker === 'user' ? '用户' : 'AI'}：${p.text.length > MAX_PIECE ? `${clip(p.text, MAX_PIECE)}……（这段太长，不能选）` : p.text}`).join('\n\n')

export const EXCERPT_RULES = `二、给同事的原话（quotes，直接放进项目，同事和他们的 AI 都能查到）
挑出别的同事接手同类工作时必须知道、而且查业务系统、代码、正式文件都查不到的内容。只有这四种：
- 卡点：折腾之后查实的原因和解法，或平台、工具、接口确实做不到的事；AI 查代码、看日志、实测后确认的也算（kind=卡点）
- 决策：人拍了板、以后还要照着做的规则、口径、边界（kind=决策）
- 经验：实际跑通、有结果证明管用，下次还能照做的做法（kind=经验）
- 情况：人说清或纠正了一个事实，比如这件事谁负责、该找谁办、账号归谁、客户在意什么、哪件事其实没做到、对外不能怎么说（kind=进展）。开发做到哪、测试站验过、等谁验收、已部署，都是汇报，不算
决策和情况必须带上人自己说的那段：AI 写明了结论、人只回一句「选 A」「就这么定」的，两段都挑；人那段里夹着不能传的内容，整条不要。
你只挑段落号，一个字都不写，程序会按号把原文整段剪下来。
- p 写 1 到 6 个段号，连起来要让没看过对话的人读得懂：说的是哪个客户、哪件事、什么条件、结果怎样。缺哪样就把带它的段落补上，补不齐就整条不要。只要讲清事情的那几段，汇报的抬头、过程、下一步、测试数量，还有说别的事的段落，一段都不带；「还没验」「等谁回复」这类过几天就不成立的话也不带；同样的意思挑说得最短最清楚的那段。
- 编号带「旧」的是以前说过的，只用来补全意思；每条至少有一段是新的。
- 先说了一版、后来又改口、推翻或修好的，把最后那段也挑上；不能只挑已经作废的说法。
- 建议、计划、猜测、待确认、没有结果的方案、进度汇报、只管这一次的指令、正在改的文案和代码细节、粘贴进来的材料，都不挑。
- 逐条问一句：以后换一个人碰到同样的客户、系统或事情，知道这条能不能少走弯路、少说错话？能就挑，不用等它很重要。一段长回答里常常夹着好几条：接口或平台做不到什么、哪个环境不能怎么测、某个号归谁、某个提示其实是什么意思，分开各挑各的。真的没有，quotes 就空着。最多 ${MAX_EXCERPTS} 条，同一件事只写一条。
- 私人生活、健康、家庭、薪资、绩效、人事、对同事或客户的私下评价、密码钥匙、手机号微信号、报价合同返点的具体数字，所在段落一律不挑。
- 「本场传过的」每条都有正文和编号（S1、S2…）。每条都要在 still 里回答一次：照这一轮说的，同事现在读到它还对不对。ok＝还对；查实了原因和解法的坑，眼前这次修好了也还是 ok，下次有人会再碰到。over＝这一轮说明它不对、已经作废，或里面有一句现在不成立，而这一轮没有能替换它的完整说法，系统会把它收回；changed＝有新说法，同时在 quotes 里给出新的一条，target 写它的编号，p 挑合起来完整、以现在情况为准的段落，说旧情况的段落不带。
- 「以前传过的」只有标题：这一轮明确说它变了才写一条新的，target 写那条标题。没有变化的事不再挑。「本人撤回过的」同一件事不再挑。
head 是一句找得到它的标题，不超过 30 字，写清客户或产品和事情，不加原话里没有的判断。
who 用一句话说明这些话的来历，只在会误会时写：转述了谁的话、贴的是谁的消息、哪段是 AI 查实的；否则写空字符串。
project 从可写项目里选，必须是这些段落真正在说的那个客户或产品；像两个项目、拿不准是哪个，写空字符串。说的是本人自己的工具、电脑、个人安排，跟哪个项目都无关的，不要挑。
reach 写这些话该让谁看到：只对这个项目有用写 project；工具、平台、环境上的坑和做法，换个人换个项目碰到同样的情况也能直接照做的，写 company（这时 project 可以为空）。段落里出现了客户或项目的名字就只能写 project。
triggers 写 2 到 6 个短词：以后别人再碰上这件事时，提问里很可能出现的现象、报错、对象名。

三、本人对传出去的要求
- 用户说撤回、别传、删掉已经传过的某条：withdraw 写那条的标题。
- 用户说挪到自己的个人空间、只留给自己：keep 写那条的标题。
- 用户说这场对话、后面的内容不要传给同事：sharing 写 off；说又可以传了写 on；没提写空字符串。写 off 时 quotes 必须为空。`

export const EXCERPT_OUTPUT = '"quotes":[{"p":[1],"kind":"","head":"","who":"","project":"","reach":"project|company","triggers":[],"target":""}],"still":[{"id":"S1","now":"ok|over|changed"}],"withdraw":[],"keep":[],"sharing":""'

// Anything that must not travel, whatever the model thought of it. Checked on the paragraphs as cut.
const PRIVATE = [
  [/(?<!\d)1[3-9]\d{9}(?!\d)|(?:wechat|weixin|微信号?)\s*[:：=]?\s*[a-zA-Z][a-zA-Z0-9_-]{5,19}/i, '联系方式'],
  [/(?<![\w.])[\w.+-]+@(?!example\.)[\w-]+\.[a-z]{2,}/i, '邮箱'],
  [/(?<!\d)\d{17}[\dXx](?!\d)/, '证件号'],
  [/(报价|合同金额|合同额|返点|返佣|结算价|刊例价|折扣|佣金|服务费|底价|毛利)[^。；;\n]{0,12}\d/, '商务数字'],
  [/(?:密码|口令|密钥|令牌|passwd|password|secret|token|api[_-]?key|access[_-]?key)\s*(?:是|为|[:：=])\s*[^\s，。；]{4,}/i, '密钥'],
  [/\b(?:sk|pk|ghp|glpat|xox[bap]|AKIA)[-_]?[A-Za-z0-9_-]{16,}|\bBearer\s+[A-Za-z0-9._-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY/, '密钥'],
  [/薪资|工资|年终奖|绩效(?:分|评|等级|考核|面谈)|调薪|裁员|劝退|离婚|怀孕|体检报告|确诊|病假条|银行卡号|房贷/, '私人或人事内容'],
]
export const privateReason = text => PRIVATE.find(([pattern]) => pattern.test(text))?.[1] ?? ''

/** How people shorten a project's or client's name in speech: 北山酒店 → 北山. Never shorter than two characters. */
const SUFFIX = /(?:AI|社交平台|私信|项目|集团|酒店|公寓|证券|科技|汽车|大学|品牌|客服|有限公司)+$/
export function namesOf(place) {
  const out = new Set()
  for (const name of [place?.name, place?.client]) {
    const full = String(name ?? '').trim()
    if ([...full].length < 2) continue
    out.add(full)
    const short = full.replace(SUFFIX, '').trim()
    if ([...short].length >= 2) out.add(short)
  }
  return [...out]
}
// The company's own name and bare words say nothing about which client a paragraph is on.
const COMMON = new Set(['示例', '集团', '公司', '内部', '通用', '其他', '社交平台', 'AI', '测试'])
const says = (text, place) => namesOf(place).some(name => !COMMON.has(name) && text.toLowerCase().includes(name.toLowerCase()))

/**
 * Where the paragraphs may go. The model proposes, the paragraphs decide:
 * project  named in them, or named elsewhere in the conversation while they name no other project;
 * company  they name no client or project at all;
 * ask      anything else: the person's own agent, which has the whole conversation, settles it.
 */
export function destination({ project, reach, said = '' }, pieces, paragraphs, places, known = []) {
  // Names are looked for among all projects there are, not only the ones this person may write to: a client they can
  // merely read about is a client all the same. Where it may go is still only what they may write to.
  const text = `${said}\n${pieces.map(p => p.text).join('\n')}`
  const list = [...new Map([...known.filter(place => place.client !== '个人空间'), ...places.values()].map(place => [place.name, place])).values()]
  const named = list.filter(place => !place.departmentId && says(text, place))
  if (reach === 'company' && !named.length) return { reach: 'company', project: '' }
  const place = places.get(project)
  if (!place) return { reach: 'ask', project: '' }
  // The heading and the note are the model's: a name in them can hold an excerpt back, never send it somewhere.
  if (says(pieces.map(p => p.text).join('\n'), place)) {
    // Two clients in one excerpt would show one client's business to the other's project.
    const others = named.filter(other => other.name !== place.name && other.client !== place.client && !namesOf(place).some(n => namesOf(other).includes(n)))
    return others.length ? { reach: 'ask', project } : { reach: 'project', project }
  }
  if (named.some(other => other.name !== place.name)) return { reach: 'ask', project }
  return says(paragraphs.map(p => p.text).join('\n'), place) ? { reach: 'project', project } : { reach: 'ask', project }
}

const quoted = text => text.split('\n').map(line => `> ${line}`.trimEnd()).join('\n')
/** The stored text: who said it, when, and the paragraphs exactly as they were. Only the 说明 line is the model's. */
export function bodyOf({ pieces, author, day, who }) {
  return [`${day}，${author}和 AI 的对话原话，未改写。`, ...(who ? [`说明（AI 加的）：${who}`] : []),
    ...pieces.map(p => `**${p.speaker === 'user' ? author : 'AI'}：**\n\n${quoted(p.text)}`)].join('\n\n')
}

/** The model's answer turned into excerpts ready to store. Anything that does not hold up is left out, with the reason logged. */
export function excerptsOf(result, paragraphs, places, { author, day, log = () => {}, known = [] } = {}) {
  if (result?.sharing === 'off') return []
  const byNo = new Map(paragraphs.map(p => [p.no, p])), out = [], used = new Set()
  for (const item of Array.isArray(result?.quotes) ? result.quotes : []) {
    if (out.length >= MAX_EXCERPTS) break
    const head = clip(item?.head, 60).replace(/[/\\\u0000-\u001f]/g, ' ').trim()
    // The model sometimes copies the mark along with the number ("1·旧"); it means the same paragraph.
    const numbers = [...new Set([item?.p ?? []].flat().flatMap(no => String(no).match(/\d+/g) ?? [NaN]).map(Number))].sort((a, b) => a - b)
    const pieces = numbers.map(no => byNo.get(no)).filter(Boolean)
    const skip = why => log(`Excerpt left out, ${why}: ${head}`)
    if (!head || !EXCERPT_KINDS.includes(item?.kind)) { skip('no title or kind'); continue }
    if (!pieces.length || pieces.length !== numbers.length || pieces.length > MAX_PIECES) { skip('paragraph numbers do not hold'); continue }
    if (!pieces.some(p => p.fresh)) { skip('nothing new in it'); continue }
    if (pieces.some(p => used.has(p.no) && p.fresh)) { skip('same paragraphs twice'); continue }
    // A decision or a change of facts is a person's to state; an AI saying so is only its report.
    if (['决策', '进展'].includes(item.kind) && !pieces.some(p => p.speaker === 'user')) { skip('no person said it'); continue }
    if (pieces.some(p => p.text.length > MAX_PIECE)) { skip('a paragraph is too long to be an excerpt'); continue }
    const who = clip(item?.who, 120), all = `${head}\n${who}\n${pieces.map(p => p.text).join('\n')}`
    const reason = privateReason(all)
    if (reason) { skip(reason); continue }
    const body = bodyOf({ pieces, author, day, who })
    if (body.length > MAX_BODY) { skip('too long'); continue }
    pieces.forEach(p => used.add(p.no))
    const place = destination({ project: clip(item?.project, 190), reach: item?.reach, said: `${head}\n${who}` }, pieces, paragraphs, places, known)
    const triggers = (Array.isArray(item?.triggers) ? item.triggers : []).map(word => clip(String(word).replace(/[,，]/g, ' '), 16)).filter(word => [...word].length >= 2).slice(0, 6)
    out.push({ ...place, head, kind: item.kind, body, triggers, target: clip(item?.target, 190), pieces: pieces.map(p => p.text),
      // An excerpt with the AI's own words in it is not an original source, however faithfully it was cut.
      nature: pieces.every(p => p.speaker === 'user') ? '原始' : 'AI加工' })
  }
  return out
}

export function captureMode({ env = process.env, runtime } = {}) {
  return (env.DAZI_CAPTURE || { test: 'excerpt' }[runtime]) === 'excerpt' ? 'excerpt' : ''
}
