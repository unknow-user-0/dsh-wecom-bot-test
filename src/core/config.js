// 配置：默认值 + 归一化 + 读写。
// 配置文件 ~/.dsh/plugins-data/wecom-bot/config.json（凭据另走 DSH 凭据库，不进这里）

import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from 'node:fs'

const HOME = process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || homedir(), '.dsh')
export { HOME }
export const DATA_DIR = join(process.env.DSH_HOME || join(process.env.USERPROFILE || homedir(), '.dsh'), 'plugins-data', 'wecom-bot')
const CONFIG_FILE = join(DATA_DIR, 'config.json')

/** 准入模式：whitelist = 只有名单里的人能聊；open = 谁都拉进来都能聊 */
export const ACCESS_MODES = ['whitelist', 'open']

export const DEFAULTS = {
  enabled: false,          // 总开关：关着一句都不发
  setupDone: false,        // 首次向导走完了没有（点了「跳过引导」也算）
  guideDone: false,        // 引导流程是否已完成

  // ---- 机器人 ----
  botName: '',             // 机器人在群里被 @ 时显示的名字（企微后台改完要来这里同步）
  observedBotName: '',     // 从群消息 @ 前缀自动学到的名字（只在 default 人格里当 {{name}} 用，不回填 botName）
  botNameAliases: [],      // 以前叫过的名字。改名时自动记下，最多 5 条，用于告诉模型「那也是在叫我」
  botId: '',               // aibotid，连上后自动回填（非敏感，可存配置）
  // 这份配置属于哪台机器人。跟 botId 对不上就说明换过机器人，
  // 而换机器人等于换一整套身份（见 core/identity.js 的说明）。
  // 必须登记在这里：merge(DEFAULTS, patch) 只认 base 里有的键，
  // 不登记的话 saveConfig 每次都会把它丢掉。
  identityOf: '',

  // ---- 准入 ----
  accessMode: 'whitelist', // 开源默认白名单
  admins: [
    // { userid, name, role: 'owner'|'admin', addedAt,
    //   mcp: { msg: '', mail: '', doc: '', todo: '', schedule: '', meeting: '', disk: '', contact: '' },
    //   quotaTokens: 0 }   // 0 = 跟随全局
  ],
  // 白名单条目：{ userId, chatId, name }
  //   老配置里是裸字符串（只有 id），normalize 会补成对象，不用手改。
  //   chatId 是「发东西时该用的会话 id」，单聊下它可能跟 userId 不是一个值
  //   （有的企业回调只给明文 UserID，加密接口不认），见 wecom/chatid.js。
  allow: {
    users: [],             // 白名单成员
    groups: [],            // 白名单群 { chatId, name }（开放模式下自动登记）
  },
  autoRegister: true,      // 开放模式下自动登记来过的群/人（切换白名单时名单现成）

  // ---- 会话 ----
  workspaceDir: '',        // 会话放哪；留空 = 用户目录下 WeComBot\chats
  merge: {
    enabled: true,
    waitSec: 2.5,          // 私聊：对方停顿几秒算说完
    maxSec: 8,             // 私聊：最多等几秒
    groupWaitSec: 5,       // 群聊：等得久一点把一段话攒齐
    groupMaxSec: 15,
    // 预回复「我收到了」—— 企微没有「正在输入」提示，不给这句对方会以为没发出去。
    // 关掉就彻底安静（模型想好了再直接给答案），适合不想看到多余气泡的人。
    placeholderOn: true,
    placeholder: 'emmm...', // 预回复文案（键名沿用 placeholder，老配置不用改），可自定义
    // 预回复图：本地图片路径（面板上从本地选一张，存进插件数据目录）。
    // 文字和图片都配了就都发；只配一个就发那个；配了图但没 MCP 时图发不出去（见 chat/placeholder.js）。
    placeholderImage: '',
    // 发图必须走 MCP 的 media_upload 换 media_id（长连接只认 media_id，没有 URL 通道）。
    // 这个开关只用来「我知道要发图但暂时不想发」时临时闭掉，默认跟着有没有图走。
    placeholderImageOn: true,
  },
  longTasks: true,         // 管理员私聊额外挂 jobs + schedule

  // ---- 能力档位 ----
  // 这里只留「确实需要选」的东西。其余能力（看视频、收文件、MCP 写、真人身份发消息）
  // 都不设开关：它们的边界由「是不是管理员」「是私聊还是群」决定，不靠用户记得去打开。
  features: {
    // 浏览器操作：admin = 只有管理员私聊能用；all = 管理员 + 所有私聊；off = 谁都不能用
    browser: 'admin',
    memory: true,          // 记忆（自带实现），开关在面板「记忆」栏
    // 谁能用本机文件能力（读内容 / 看图 / 发出去 / 写改）：
    //   owner      = 只有主人的私聊
    //   ownerAdmin = 主人 + 普通管理员私聊（默认）
    //   all        = 所有私聊（群聊永远不给，这不是配置项）
    //
    // 以前这里是两个键（sendFileToUser 管「能发给谁」、localFiles 管「管理员能不能碰」），
    // 结果面板上并排两张卡，用户看不懂为什么要选两次 —— 又都是「谁能用本机文件」。
    // 合成一个之后语义是唯一的：能不能碰，碰哪儿由 localFileScope 管。
    localFileAccess: 'ownerAdmin',

    // 能碰哪儿：
    //   roots = 只能在 localFileRoots 列出的目录里（默认；目录表空着 = 谁也用不了）
    //   all   = 整个磁盘（面板上要二次确认）
    //
    // 为什么默认 roots 而不是全盘：空目录表本身就已经是安全默认 ——
    // 没列目录就一个文件都碰不到（见 src/fs/local.js 的 rootsOf）。
    // 而默认就全盘等于「装完即开」，那不是默认值该干的事。
    localFileScope: 'roots',

    // 会话自愈：上下文超限 / 会话文件坏了的时候，自动换一个新会话，把这条消息重放一遍。
    // 只认这两类确定性故障 —— 连接层异常、限流、工具超步数不换（换了也一样失败，白丢上下文）。
    // 同一个会话 10 分钟内最多自动换 3 次，换完还失败就如实报错，不无限重建。
    autoRenewSession: true,
  },

  // 允许碰的目录（绝对路径）。面板「功能 → 本地文件」里增删。
  // 空数组 = 除主人外谁也用不了 —— 这是「默认限制」真正的落点，不靠 localFileScope 那一档。
  localFileRoots: [],

  // ---- 额度（按 token 算）----
  quota: {
    enabled: true,
    unit: 'million',       // million | tenMillion | hundredMillion
    globalDailyTokens: 50_000_000,  // 5 千万
    perChatDailyTokens: 5_000_000,  // 每会话 5 百万
    adminsUnlimited: true, // 管理员不限制
    burstPerMinute: 30,    // 防刷屏：单会话每分钟条数上限（辅助计量）
  },

  // ---- 入站附件体积上限 ----
  // 企微回调只给一个下载 URL，下载是**我们**发起的，而且以前是全量读进内存
  // （再来一份解密的明文、再压一次图 = 峰值 3 份）。群成员随手发个大视频就能
  // 把整个 DSH 进程拖爆 —— 那不只是插件挂了，主人的桌面端也没了。
  // 所以下载时就设上限：Content-Length 先看，逐块读的时候再数。
  limits: {
    inboundImageMB: 30,   // 单张入站图片
    inboundFileMB: 100,   // 入站文件 / 视频
  },

  // ---- 模型 ----
  // 后台小任务（记忆提炼）用哪个模型。留空 = 跟随 DSH 当前默认模型。
  // 空着也能跑：resolveModel() 会去问 agentDefaultModel，所以开源用户不填也能用。
  model: { provider: '', model: '', reasoningEffort: 'low' },

  // ---- 记忆 ----
  // 只控制「自动整理」的节奏。开关本身在 features.memory（面板上叫「启用记忆」）。
  memory: {
    autoDistill: true,          // 自动整理总开关
    // 两种节奏二选一：scheduled=每天固定时间点；flexible=聊完静默一会儿就整理
    // 默认灵活：大多数人是断断续续聊几句，定时那套要么在没人说话时白跑一次，
    // 要么把下午五点之后说的话全留到第二天 —— 灵活模式「聊完就记」更接近人的记忆。
    mode: 'flexible',
    distillTimes: ['16:00'],    // 定时模式的整理时间点（本地时间，可多个）；默认下午4点
    flexIdleSec: 60,            // 灵活模式：最后一条消息后静默多久才整理（秒，默认60秒）
    flexMinGapSec: 300,         // 灵活模式：两次整理最小间隔（秒，默认300秒，防连着刷）
  },

  // ---- 人格 ----
  persona: { current: 'default' },


  // ---- 上下文补齐 ----
  // 群上下文补齐和断线补拉是同一件事：拿「上次见到消息的时间」当水位，把中间的全部补回来。
  // 不再有「最短间隔」「最多补几条」这类参数 —— 那是让用户替程序做决定。
  history: {
    enabled: true,
  },

  // ---- 依赖（ffmpeg / yt-dlp / 语音服务）----
  // 下载源开放给用户改：迟早会有某个源换域名或者被墙，那时候改一下配置就能救回来，
  // 不该逼用户等我们发新版。空对象 = 用代码里内置的源表（src/deps/download.js）。
  //   sources:    { ffmpeg: [{id,label,url,sumUrl?,sumName?}], ytdlp: [...] }
  //   manualDirs: { ffmpeg: 'D:/tools', ytdlp: 'D:/tools' }  ← 「手动连接」选过的目录
  deps: {
    sources: {},
    manualDirs: {},
    lastCheckAt: 0,
  },
}

function deepClone(o) {
  return JSON.parse(JSON.stringify(o))
}

/**
 * 这几个键是「用户自由填的字典」，键名事先不知道（依赖名是新加的就会有新键）。
 * merge 默认只认 base 里已有的键，不特殊处理的话用户填的源会被静默丢掉 ——
 * 那种 bug 表现是「我明明改了配置，重启后又变回去了」，极难查。
 */
const FREE_FORM = new Set(['deps.sources', 'deps.manualDirs'])

/**
 * 把 patch 深合并进 base（只认 base 里有的键，`v !== undefined` 才覆盖）。
 * 也是 /save 的增量更新语义：只传改动的字段，没传的不动。
 */
export function merge(base, patch, path = '') {
  const out = deepClone(base)
  if (!patch || typeof patch !== 'object') return out
  for (const [k, v] of Object.entries(patch)) {
    const here = path ? `${path}.${k}` : k
    if (FREE_FORM.has(here)) {
      out[k] = { ...(out[k] || {}), ...deepClone(v || {}) }
      continue
    }
    if (!(k in out)) continue
    if (Array.isArray(out[k])) { out[k] = Array.isArray(v) ? v : out[k]; continue }
    if (out[k] && typeof out[k] === 'object') { out[k] = merge(out[k], v, here); continue }
    if (v !== undefined) out[k] = v
  }
  return out
}

/**
 * 老配置就地迁移：sendFileToUser(admin|all|off) + localFiles(off|roots|all)
 * 两个键 → localFileAccess + localFileScope 两个新键。
 *
 * 为什么必须在 merge 之前做：merge 只认 DEFAULTS 里有的键，旧键（sendFileToUser /
 * localFiles）在 base 里已经不存在了，merge 会把它们静默丢掉 —— 用户升级完发现
 * 「我明明开过全盘，怎么又变回指定目录了」，而且没有任何提示。
 *
 * 迁移规则（两个旧键合起来看，取更宽的那个 —— 升级不该悄悄收窄权限）：
 *   localFileAccess: 旧 localFiles=off → owner；sendFileToUser=all 或 localFiles=all → all；
 *                     否则 ownerAdmin（旧默认 sendFileToUser=admin + localFiles=roots）
 *   localFileScope:  旧 localFiles=all → all；否则 roots
 *
 * 只在「新键还没有、旧键还在」时写，迁移完的配置存回去就没有旧键了，不会重复执行。
 */
function migrateLegacyFeatures(c) {
  if (!c || typeof c !== 'object') return c
  const f = c.features
  if (!f || typeof f !== 'object') return c
  if (f.localFileAccess !== undefined && f.localFileScope !== undefined) return c
  const oldAccess = f.sendFileToUser
  const oldFiles = f.localFiles
  if (oldAccess === undefined && oldFiles === undefined) return c

  if (f.localFileAccess === undefined) {
    let access = 'ownerAdmin'
    if (oldFiles === 'off') access = 'owner'
    else if (oldFiles === 'all' || oldAccess === 'all') access = 'all'
    else if (oldAccess === 'off') access = 'owner'
    f.localFileAccess = access
  }
  if (f.localFileScope === undefined) {
    f.localFileScope = oldFiles === 'all' ? 'all' : 'roots'
  }
  delete f.sendFileToUser
  delete f.localFiles
  return c
}

function ensureDir(dir) {
  try { if (!existsSync(dir)) mkdirSync(dir, { recursive: true }) } catch {}
}

export function loadConfig() {
  ensureDir(DATA_DIR)
  let raw = {}
  try {
    if (existsSync(CONFIG_FILE)) raw = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
  } catch { raw = {} }
  return normalize(merge(DEFAULTS, migrateLegacyFeatures(raw)))
}

export function saveConfig(next) {
  ensureDir(DATA_DIR)
  const cfg = normalize(merge(DEFAULTS, migrateLegacyFeatures(deepClone(next))))
  const tmp = CONFIG_FILE + '.tmp'
  writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8')
  renameSync(tmp, CONFIG_FILE)
  return cfg
}

/**
 * 目录表清洗：绝对化、去重、丢掉不可能有用的值。
 *
 * 刻意**不做存在性校验** —— 盘没挂上、目录还没建、用户先在 A 机配好再拷到 B 机，
 * 这些都不该让整份配置报废。真用的时候（每次工具执行）再 stat，那才是能给出
 * 「这个目录现在不在」这种有用反馈的地方。
 *
 * 也刻意**不展开符号链接**：展开就等于把用户写的路径悄悄换成另一个路径，
 * 面板上显示的和实际生效的对不上。护栏在 src/fs/local.js 里按 realpath 二次校验，
 * 那里才是该管这件事的地方。
 */
export function normalizeRoots(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const item of list) {
    // 用户从资源管理器复制路径时会带引号（"C:\Users\..."），一并吃掉
    const raw = String(item || '').trim().replace(/^["']|["']$/g, '')
    if (!raw) continue
    let full = ''
    try { full = resolve(raw) } catch { continue }
    // 盘符根（C:\）和 / 这类：长度太短的一律当误填。
    // 真要全盘有 features.localFileScope='all' 那条明路，不该靠目录表绕过去。
    if (full.length <= 3) continue
    const key = process.platform === 'win32' ? full.toLowerCase() : full
    if (seen.has(key)) continue
    seen.add(key)
    out.push(full)
  }
  return out
}

export function normalize(c) {
  if (!ACCESS_MODES.includes(c.accessMode)) c.accessMode = 'whitelist'
  if (!['million', 'tenMillion', 'hundredMillion'].includes(c.quota.unit)) c.quota.unit = 'million'
  if (!['owner', 'ownerAdmin', 'all'].includes(c.features.localFileAccess)) c.features.localFileAccess = 'ownerAdmin'
  if (!['roots', 'all'].includes(c.features.localFileScope)) c.features.localFileScope = 'roots'
  if (typeof c.features.autoRenewSession !== 'boolean') c.features.autoRenewSession = true
  c.localFileRoots = normalizeRoots(c.localFileRoots)
  // 浏览器操作从布尔升成三档：老配置里的 true/false 就地迁移，别让用户重设一遍
  if (c.features.browser === true) c.features.browser = 'admin'
  else if (c.features.browser === false) c.features.browser = 'off'
  else if (!['admin', 'all', 'off'].includes(c.features.browser)) c.features.browser = 'admin'

  const num = (v, min, max, dflt) => {
    const n = Number(v)
    if (!Number.isFinite(n)) return dflt
    return Math.max(min, Math.min(max, n))
  }
  c.merge.waitSec = num(c.merge.waitSec, 0.5, 10, 2.5)
  c.merge.maxSec = num(c.merge.maxSec, 1, 60, 8)
  c.merge.groupWaitSec = num(c.merge.groupWaitSec, 0.5, 10, 5)
  c.merge.groupMaxSec = num(c.merge.groupMaxSec, 1, 60, 15)
  // 预回复开关：老的配置里没有这个键，缺省给 true（保持以前的行为）
  if (typeof c.merge.placeholderOn !== 'boolean') c.merge.placeholderOn = true
  if (!c.merge.placeholder) c.merge.placeholder = 'emmm...'
  if (typeof c.merge.placeholderImage !== 'string') c.merge.placeholderImage = ''
  if (typeof c.merge.placeholderImageOn !== 'boolean') c.merge.placeholderImageOn = true
  c.quota.globalDailyTokens = num(c.quota.globalDailyTokens, 0, 1e12, 50_000_000)
  c.quota.perChatDailyTokens = num(c.quota.perChatDailyTokens, 0, 1e12, 5_000_000)
  c.quota.burstPerMinute = num(c.quota.burstPerMinute, 5, 600, 30)
  c.limits = c.limits && typeof c.limits === 'object' ? c.limits : {}
  c.limits.inboundImageMB = num(c.limits.inboundImageMB, 1, 500, 30)
  c.limits.inboundFileMB = num(c.limits.inboundFileMB, 1, 2000, 100)

  // 记忆整理：时间点必须是 HH:MM，写错的时间点会让「到点就跑」永远不触发
  if (typeof c.memory.autoDistill !== 'boolean') c.memory.autoDistill = true
  // 两种节奏：老的没有 mode 就按灵活（新默认），取值非法也回退灵活
  if (!['scheduled', 'flexible'].includes(c.memory.mode)) c.memory.mode = 'flexible'
  const times = Array.isArray(c.memory.distillTimes) ? c.memory.distillTimes : []
  const clean = times.map((t) => String(t || '').trim()).filter((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t))
  c.memory.distillTimes = clean.length ? [...new Set(clean)].slice(0, 4) : ['16:00']
  // 灵活模式的两个时间：静默多久（30s~6h）与两次最小间隔（30s~24h）。
  // 老配置没有这两个键 → 用默认值（60秒 / 300秒），用户不改就不用管。
  c.memory.flexIdleSec = num(c.memory.flexIdleSec, 30, 6 * 3600, 60)
  c.memory.flexMinGapSec = num(c.memory.flexMinGapSec, 30, 24 * 3600, 300)
  // 提炼模型的坐标：provider/model 都空着 = 跟随默认。只填一个就等于没填（会退回跟随默认），
  // 免得半截配置让 resolveModel 拿到一个不存在的路由。
  const pm = c.model || {}
  c.model = {
    provider: String(pm.provider || '').trim(),
    model: String(pm.model || '').trim(),
    reasoningEffort: ['low', 'medium', 'high'].includes(pm.reasoningEffort) ? pm.reasoningEffort : 'low',
  }
  if (!c.model.provider || !c.model.model) { c.model.provider = ''; c.model.model = '' }

  // 管理员：保证 userid 非空、role 合法、只有一个 owner
  const seen = new Set()
  const admins = []
  let ownerTaken = false
  for (const a of Array.isArray(c.admins) ? c.admins : []) {
    const userid = String(a?.userid || '').trim()
    if (!userid || seen.has(userid)) continue
    seen.add(userid)
    let role = a?.role === 'owner' ? 'owner' : 'admin'
    if (role === 'owner') {
      if (ownerTaken) role = 'admin'
      else ownerTaken = true
    }
    const mcp = {}
    for (const k of ['msg', 'mail', 'doc', 'todo', 'schedule', 'meeting', 'disk', 'contact']) {
      const v = String(a?.mcp?.[k] || '').trim()
      // 只认 http(s) 开头的地址。面板下发的 mcp 是布尔（true=配过），
      // 万一它被原样存回来，这里必须当没配，绝不能把 "true" 当成 URL。
      if (/^https?:\/\//i.test(v)) mcp[k] = v
    }
    admins.push({ userid, name: String(a?.name || '').trim(), role, addedAt: Number(a?.addedAt) || Date.now(), mcp, quotaTokens: Number(a?.quotaTokens) || 0 })
  }
  // 没有 owner 就保持没有。
  //
  // 这里原来有一句「没有 owner 但有人：第一个提成 owner」。它造成了两个后果：
  //   1. 主人永远删不掉 —— 删掉之后下一次 normalize（每次读写配置都会跑）
  //      立刻把下一个人提成主人，看起来就是「删了又回来了」。
  //   2. 降级无效 —— 把主人降成管理员，同样会被这句话再提回来。
  // 「第一个管理员自动是主人」这个意图是对的，但它属于「新增管理员」那一刻的
  // 决定（见 host.js 的 addAdmin），不该在每次读配置时重新裁决。
  c.admins = admins
  if (!Array.isArray(c.allow.users)) c.allow.users = []
  if (!Array.isArray(c.allow.groups)) c.allow.groups = []
  // 白名单条目统一成 { userId/chatId, name }，同时接受三种历史写法：
  //   裸字符串 'JiYou'                       → { userId:'JiYou', chatId:'', name:'' }
  //   [{ userid }] / [{ id }] / [{ userId }] → 取其中的 id
  //   [{ userId, chatId, name }]             → 已经是新写法，原样补空字段
  //
  // 为什么不干脆继续存字符串：单聊的 userid 有时候发不了消息（明文 vs 加密），
  // 得把「发东西时该用的会话 id」一起记下来。但**匹配永远用 userId**：
  // 回调每次给的都是明文 userid，加密 chatId 是反推出来的、且拿不到反查路径。
  const asUser = (v) => {
    if (v && typeof v === 'object') {
      const userId = String(v.userId ?? v.userid ?? v.id ?? v.value ?? '').trim()
      return {
        userId,
        chatId: String(v.chatId ?? v.chatid ?? '').trim(),
        name: String(v.name ?? '').trim(),
        // 「因为管理员身份才在这里」的标记，见下面的单向同步
        fromAdmin: v.fromAdmin === true,
      }
    }
    return { userId: String(v ?? '').trim(), chatId: '', name: '', fromAdmin: false }
  }
  const asGroup = (v) => {
    if (v && typeof v === 'object') {
      const chatId = String(v.chatId ?? v.chatid ?? v.id ?? v.groupId ?? '').trim()
      return { chatId, name: String(v.name ?? v.groupName ?? '').trim() }
    }
    return { chatId: String(v ?? '').trim(), name: '' }
  }
  const dedupe = (list, keyOf) => {
    const seen = new Set()
    const out = []
    for (const item of list) {
      const k = keyOf(item)
      if (!k || seen.has(k)) continue
      seen.add(k)
      out.push(item)
    }
    return out
  }
  c.allow.users = dedupe(c.allow.users.map(asUser).filter((u) => u.userId), (u) => u.userId)
  c.allow.groups = dedupe(c.allow.groups.map(asGroup).filter((g) => g.chatId), (g) => g.chatId)

  // 管理员 / 主人天然是「可聊天的人」：单向补进私聊白名单（admins ⊆ allow.users）。
  // 反向不同步 —— 白名单里的人不会因此变成管理员。
  //
  // fromAdmin 标出「因为管理员身份才在这里」的条目：
  //   · 删管理员时只清这些，用户自己手动加的白名单一条不动；
  //   · 用户先手动加、后升管理员的，条目已存在就保留原样（不标 fromAdmin），
  //     将来降级 / 删除管理员，他仍然留在白名单里 —— 那本来就是用户的意愿。
  //
  // 放在 normalize 里而不是 addAdmin / removeAdmin 里，是因为读写配置都会跑它：
  // 面板操作、手改 config.json、老配置升级，三种路径都能自愈，不会漏。
  const adminIds = new Set(admins.map((a) => a.userid))
  c.allow.users = c.allow.users.filter((u) => !(u.fromAdmin && !adminIds.has(u.userId)))
  const allowIds = new Set(c.allow.users.map((u) => u.userId))
  for (const a of admins) {
    if (allowIds.has(a.userid)) continue
    c.allow.users.push({ userId: a.userid, chatId: '', name: a.name || '', fromAdmin: true })
    allowIds.add(a.userid)
  }
  c.accessMode = ACCESS_MODES.includes(c.accessMode) ? c.accessMode : 'whitelist'

  // 依赖：只保留给得成样的东西。源表里一条源至少得有个 https 地址，
  // 不然存进去的就是个永远连不上的空壳，用户还以为自己配好了。
  c.deps = c.deps && typeof c.deps === 'object' ? c.deps : {}
  const cleanSources = {}
  if (c.deps.sources && typeof c.deps.sources === 'object') {
    for (const [dep, list] of Object.entries(c.deps.sources)) {
      const ok = (Array.isArray(list) ? list : [])
        .filter((s) => s && typeof s === 'object')
        .filter((s) => /^https:\/\//i.test(String(s.url || '').trim()))
        .map((s, i) => ({
          id: String(s.id || `custom-${i}`).slice(0, 40),
          label: String(s.label || '自定义源').slice(0, 60),
          url: String(s.url).trim(),
          sumUrl: String(s.sumUrl || '').trim(),
          sumName: String(s.sumName || '').trim(),
        }))
      if (ok.length) cleanSources[dep] = ok
    }
  }
  c.deps.sources = cleanSources
  const cleanDirs = {}
  if (c.deps.manualDirs && typeof c.deps.manualDirs === 'object') {
    for (const [dep, dir] of Object.entries(c.deps.manualDirs)) {
      const v = String(dir || '').trim()
      if (v) cleanDirs[dep] = v
    }
  }
  c.deps.manualDirs = cleanDirs
  c.deps.lastCheckAt = Number(c.deps.lastCheckAt) || 0
  return c
}

/** 面板拿到的配置：抹掉凭据细节，只留「配上没配上」 */
export function publicConfig(c) {
  const out = deepClone(c)
  // 白名单的匹配键是 userId / chatId。面板确实需要看到 chatId：
  // /save 对数组是整体替换（见 merge），面板手里没有的字段存一次就没了 ——
  // 而 chatId 是时间锚定好不容易攒出来的，丢了下次发图又得重算一遍。
  // name 只是给人看的备注，一起带上，面板显示「阿巴阿巴」比一串密文友好。
  out.allow = {
    users: (Array.isArray(c.allow?.users) ? c.allow.users : []).map((u) =>
      (typeof u === 'object'
        ? { userId: u.userId, chatId: u.chatId || '', name: u.name || '', fromAdmin: u.fromAdmin === true }
        : { userId: String(u), chatId: '', name: '', fromAdmin: false })),
    groups: (Array.isArray(c.allow?.groups) ? c.allow.groups : []).map((g) =>
      (typeof g === 'object'
        ? { chatId: g.chatId, name: g.name || '' }
        : { chatId: String(g), name: '' })),
  }
  out.admins = c.admins.map((a) => ({
    userid: a.userid,
    name: a.name,
    role: a.role,
    addedAt: a.addedAt,
    quotaTokens: a.quotaTokens,
    mcp: Object.fromEntries(
      ['msg', 'mail', 'doc', 'todo', 'schedule', 'meeting', 'disk', 'contact'].map((k) => [k, Boolean(a.mcp?.[k])]),
    ),
  }))
  // 生图的 key 别往回吐 —— 前端只需要知道「配了没有」
  return out
}

/** 管理员池里找人 */
export function adminOf(cfg, userid) {
  const list = Array.isArray(cfg?.admins) ? cfg.admins : []
  return list.find((a) => a.userid === String(userid)) || null
}

export function isOwner(cfg, userid) {
  const a = adminOf(cfg, userid)
  return Boolean(a && a.role === 'owner')
}

export { CONFIG_FILE }
