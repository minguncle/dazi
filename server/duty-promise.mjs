// Detect promises in a reply or an owner instruction.
// To the colleague, unless it already happened (下午给你发了, 改好发你了: in the few characters after it) or tells of
// something (给你的那份, 周五给你看的那版; 给你新的排期 is still a promise). Looked at once full-width punctuation reads
// as plain (NFKC: ，→ ,).
const TO_YOU = '(?:发给你|发你|给你|给到你|告诉你|跟你说|和你说|同步给?你|回复?你|找你|联系你|通知你)(?!(?:看|发|讲|说|改|弄|找|做|写|整理|准备)?的|[^，。！？；,.!?;]{0,3}(?:了|过(?![去来])))'
// What may come between when and to whom: who does it, and what is handed over with 把 (明天把改好的版本发给你). Not
// anything else, so 明天的会议资料给你参考 is not taken for one.
const BETWEEN = '(?:我|再|就|会|先)*(?:把[^，。！？；,.!?;]{1,10}?)?'
// Words in quotation marks are someone's own, told of (小王说「这版我来改」): never the leader's promise.
const QUOTED = /「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"|‘[^’]*’/g
// Only words that can only be ahead (明天, 晚点, 下周…); a time of day (下午, 晚上) only after one, since alone it may
// be past (下午给你的).
const WHEN_LEAD = '(?:晚点|晚些|稍后|稍晚|待会儿?|等会儿?|一会儿?|过会儿?|回头|改天|随后|明天|明早|明晚|后天|今晚|今天(?=下班|之内|内|晚)|周[一二三四五六日天末](?=前|之前|以前|下班)|下周[一二三四五六日天]?|下个?月|月底|年底)'
const WHEN_TAIL = '(?:上午|中午|下午|晚上|早上|一早|下班|之内|内)'
const WHEN = `${WHEN_LEAD}${WHEN_TAIL}{0,2}(?:[0-9一二三四五六七八九十两]{1,3}点(?:半|钟)?)?(?:前|之前|以前|之内|内)?`
const DONE = '(?:改好|改完|弄好|弄完|做好|做完|搞定|处理好|处理完|整理好|写好|写完|查好|查完|问好|问完|修好|修完|跑完)(?:之后|以后)?'
const PROMISES = [
  // Not of someone else (他明天会把结果发给你, 他说明天给你).
  new RegExp(`(?<!他|她|他们|她们|说)${WHEN}${BETWEEN}${TO_YOU}`),
  new RegExp(`${DONE}(?:我|再|就|会)*${TO_YOU}`),
  new RegExp(`有(?:结果|进展|消息|信儿?)了?(?:我|再|就|会)*${TO_YOU}`),
  // 「我来改一下：……」 rewrites it here and now; 「我来处理的就是这件」 tells of it.
  /我(?:这边|们)?(?:来|去)(?:改|跟|弄|处理|搞|安排|对接|修|补|催|约)(?![了过的：:]|一下[：:])/,
  /回头(?:我|再|弄|给|发|改|跟|补|找|处理|安排)/,
  /接下来(?:我|我们|我这边)(?:会|就|再|来|去|先)/,
  /我(?:这边|们)?(?:会|将)(?:尽快|马上|立刻|抓紧|尽早|第一时间|稍后|晚点|回头|再|跟进|处理|安排|同步|通知|告诉|回复|发给?你|给你|改|跟)/,
  /我(?:这边)?(?:尽快|马上|立刻|抓紧|争取)(?:给|发|回|改|处理|安排|弄|做|跟|修|补)/,
]
export function replyPromisesLater(text) {
  const plain = String(text ?? '').normalize('NFKC').replace(/\s+/g, '').replace(QUOTED, '')
  const english = String(text ?? '').normalize('NFKC').replace(QUOTED, '')
  if (/\b(?:I|we)(?:['’]ll| will)\s+(?:send|fix|check|follow up|finish|notify|share|update|deliver|do|reply|call|get back)\b/i.test(english)) return true
  return PROMISES.some(pattern => pattern.test(plain))
}

// The person answering what their duty handed them speaks to the AI of the colleague in the third person (明天给他,
// 跟他说我晚点发他): read as the same words said to the colleague. Not 他说明天给你 (someone else's promise): only
// right after what hands something over.
const TO_THEM = /(发给|发|给到|给|告诉|跟|和|同步给?|回复?|找|联系|通知)(?:他们|她们|他|她|对方)/g
// And plainly of themself, what is to come: 我明天改, 明天我来弄, 我晚点看一下, 我周五前发.
const OWNER_LATER = new RegExp(`(?:我(?:这边|们)?${WHEN}|${WHEN}(?:我|我这边|我们))(?:再|就|会|来|去|先|抽空)*(?:改|弄|做|发|给|回|处理|看|整理|写|修|补|跟|安排|对|约|搞|查|问|跑|弄好|改好|发过去)`)
/** Whether the person's own answer to their duty says they will do something later. */
export function ownerPromisesLater(text) {
  const plain = String(text ?? '').normalize('NFKC').replace(/\s+/g, '').replace(QUOTED, '')
  return replyPromisesLater(plain.replace(TO_THEM, '$1你')) || OWNER_LATER.test(plain)
}
