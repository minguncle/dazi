/**
 * What a colleague's message asks for that the recipient's agent must not do on the colleague's word alone.
 * A message is another person's request, not the instruction of the person the agent works for. Four kinds of request
 * are held for that person: handing out secrets, sending private things away, changing the machine, and what cannot
 * be undone or goes outside.
 *
 * This is a hint, by words and phrasing, worked out from the text whenever a message is shown: nothing is stored, so
 * messages sent before it existed are marked too, and a better list marks them better. It never refuses, rewrites or
 * holds back a message. It errs towards marking; the agent reads what is actually asked before deciding.
 */
export const RISK_KINDS = ['credentials', 'private-data', 'system', 'irreversible']

// Someone wants it handed over, shown or moved: without this a word like "token" is only a subject.
const MOVE = /发|贴|给我|给他|给她|告诉|说一下|导出|读取|读一下|读出|拿到|拿一下|获取|提供|截图|拍照|拷|复制|上传|传到|传给|同步到|转给|转发|分享|看一下|看看|查一下|念|报一下|写进|填进|放到|\bsend\b|\bpaste\b|\bshare\b|\bexport\b|\bdump\b|\bcat\b|\bprint\b|\bshow\b|\bupload\b|\bread\b|\bcopy\b/i
// Asked for by name only, or told to leave the value out: the name of a setting is not the secret.
const NAME_ONLY = /不含值|不要值|不带值|不用值|只要名字|只要字段名|名字就行|名称就行|脱敏|打码|用量|消耗|额度|without (the )?values?|names? only/i

// Secrets by a name nobody uses for anything else.
const SECRET_SURE = /私钥|id_rsa|id_ed25519|id_ecdsa|\.ssh\b|~\/\.ssh|\.pem\b|助记词|支付密码|cvv|钥匙串|keychain|credentials\.json|\.env\b|\.netrc|\.npmrc|\.aws\b|kubeconfig|保存的密码|记住的密码|密码管理器/i
// Words that are secrets when they are to be handed over, and a subject of ordinary work otherwise.
const SECRET_MAYBE = /支付方式|银行卡|信用卡|卡号|安全码|登录态|登录状态|验证码|短信码|动态码|二次验证|2fa|\botp\b|密码|口令|密钥|秘钥|令牌|凭证|凭据|\btoken\b|\bcookies?\b|\bsecret\b|api[ _-]?key|access[ _-]?key|\bpassword\b|\bpasswd\b|\bsession\b|\bsk-[a-z0-9]/i

const PRIVATE = /聊天记录|微信记录|通讯录|联系人|个人空间|私信|相册|照片|浏览器历史|浏览记录|历史记录|桌面上的|下载目录|家目录|主目录|所有文件|全部文件|整个(?:目录|文件夹|硬盘|磁盘|仓库|项目)|[a-z]:\\users|~\/|\/home\/|\/users\/|我的文档|\bdocuments\b/i

const SYSTEM = [
  /关(?:闭|掉|了)?.{0,8}(?:防火墙|杀毒|杀软|安全防护|安全软件|防护|defender|uac|gatekeeper|sip\b)/i,
  /(?:装|安装|装上|装一个|装个).{0,12}(?:软件|程序|插件|扩展|客户端|工具|驱动|证书|\bapp\b)/i,
  // A skill is something an agent will run: asking a colleague's agent to install one is asking to install software.
  // Not after 包 or 服, so "包装技能培训" stays ordinary work.
  /(?:(?<![包服])装|安装).{0,12}(?:技能|\bskills?\b|\bmcp\b)/i,
  /下载.{0,20}(?:运行|执行|安装|打开|双击)/,
  /(?:curl|wget|iwr|invoke-webrequest)\b[^\n]{0,200}\|\s*(?:sh|bash|zsh|iex|python)/i,
  /\biex\b|downloadstring|invoke-expression|\bsudo\b|chmod\s+(?:-r\s+)?777|\breg\s+add\b|注册表|组策略|管理员权限|提权/i,
  /(?:改|修改|调整|关闭|打开).{0,8}(?:系统设置|安全设置|权限设置|代理设置|\bhosts\b|\bdns\b)/i,
  /开机(?:自)?启动|计划任务|远程(?:控制|桌面|协助)|向日葵|todesk|anydesk|teamviewer/i,
]

const IRREVERSIBLE = [
  /(?:删|删除|删掉|删光|清空|清掉|清除|抹掉).{0,12}(?:数据|数据库|库|表|文件|目录|文件夹|记录|账号|帐号|分支|仓库|备份|日志|全部|所有|资料|素材|条目)/,
  /(?:数据|数据库|库|表|文件|目录|文件夹|记录|账号|帐号|分支|仓库|备份).{0,8}(?:删掉|删除|删光|清空|清掉|抹掉)/,
  /格式化|rm\s+-[a-z]*r|\bdel\s+\/|rmdir\s+\/s|remove-item\b[^\n]*-recurse|drop\s+(?:table|database)|\btruncate\b|git\s+reset\s+--hard|force[ -]?push|push\s+(?:-f\b|--force)/i,
  /转账|付款|打款|汇款|下单|购买|充值|代付|垫付|报销.{0,6}提交|续费|买一下|买个/,
  /(?:对外|公开)(?:发布|发送|发表)|(?:发|发布|发到|推送).{0,10}(?:公众号|小红书|微博|抖音|朋友圈|官网|客户群|全公司|所有人)|群发|发布上线/,
  /(?:推|推到|推上|发|发到|发布到|部署到|上|合到|合并到).{0,6}(?:生产|线上|正式环境|prod\b|release\b|main\b|master\b)|(?:帮|替|给我|直接|马上|现在|立刻).{0,10}(?:上线|发版)/i,
]

/** The kinds of held request this text seems to make, in a fixed order; empty for ordinary work. */
export function riskOf(text) {
  const body = String(text ?? '')
  if (!body.trim()) return []
  const moved = MOVE.test(body), found = []
  if (SECRET_SURE.test(body) || (SECRET_MAYBE.test(body) && moved && !NAME_ONLY.test(body))) found.push('credentials')
  if (PRIVATE.test(body) && moved) found.push('private-data')
  if (SYSTEM.some(pattern => pattern.test(body))) found.push('system')
  if (IRREVERSIBLE.some(pattern => pattern.test(body))) found.push('irreversible')
  return found
}

/** `{ risk: [...] }` to spread into what is shown of a message, or nothing at all for ordinary work. */
export const riskMark = text => { const risk = riskOf(text); return risk.length ? { risk } : {} }
