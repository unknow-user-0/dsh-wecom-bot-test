// 单聊 chat_id 的换算
//
// 为什么需要这个文件（2026-11-28/29 真机踩出来的）：
//   企微单聊的回调里没有 chatid，只有 from.userid，所以插件一直拿 from.userid 当单聊的 chat_id。
//   这在很多企业里是对的 —— 但那是因为那些企业回调给的 from.userid 本身就是加密串。
//   机器人由「企业创建者」创建时，回调给的是后台明文 UserID（形如 JiYou），
//   而 message_aibot_send / chat_messages_list 要的是加密串，照原样传就 40073「非法的 chat_id」。
//   症状很迷惑：文字全好（走 aibot_respond_msg + req_id，压根不碰 chat_id），图片和文件全挂。
//
// 怎么算出来（换过两次方案，前两次都是错的，记在这儿免得再走回去）：
//
//   ✗ 一开始想「拿明文 userid 拼 URL / 查通讯录」。contact_users_search 是按【当前备注名】
//     模糊搜的，返回的 matched_keywords 只是把查询词原样回显 —— 看着像「命中了这个字段」，
//     其实什么也没校验。实测：海棠那套凭据下 JiYou 被匹配成「季游」（另一个人，图就发错人了）；
//     珊瑚那套凭据下，那个人改过备注名（流明 → 阿巴阿巴），JiYou 直接 0 条。
//     两个方向都不可用，而且发错人比发不出去严重得多。
//
//   ✓ 现在用时间锚定：message_aibot_sessions_list 里每个会话带 last_msg_time。
//     回调里带 create_time（同一条消息在服务端的时间戳），两个时间出自同一个钟，
//     所以「给我发消息的那个会话」的 last_msg_time 会跟我这条消息的 create_time 落在同一秒。
//     实测：回调 at = 09:30:52，会话列表里那个人最后消息 09:30:49，是同一个人（通讯录反查验证过）。
//
//     判据是「取最后消息最接近我这条消息、且不晚于我这条消息」的那个会话 ——
//     不是「取列表最新的」。因为我处理期间别人可能又说了话，最新那条就换成别人了。
//
//     时间从哪来很关键：优先用回调里的 create_time（服务端钟），拿不到才退回本地 Date.now()。
//     用本地钟的话，本地与服务器差几秒就会算错，所以那种情况下窗口要放宽、判断要更保守。
//
// 三条纪律：
//   1. 只在对不上之后才算 —— 正常企业（chat_id 本来就等于 userid）零额外请求，行为和以前一模一样。
//   2. 必须唯一且明显更近；两个候选挨得太近就算分不清，不猜。绝不按名字猜。
//   3. 算不出来就如实报错，不猜、不改用别的会话发。

import { asLog } from '../core/safe.js'
import { DATA_DIR } from '../core/config.js'
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 明文 userid → 真实 chat_id。一个进程内记住就够了。
 */
const cache = new Map()

/**
 * 换算成功也要落盘 —— 这是 2026-12-01 补的，真机上踩到过。
 *
 * 为什么内存不够：换算靠的是「这个人最近 10 分钟内给我发过消息」。
 * 重启插件之后这个前提就不成立了 —— 从侧栏点开一个历史会话接着聊，
 * 压根没有新消息，时间锚定永远算不出来，图和文件照样发不出去。
 * 而「这个人的会话 ID 是什么」在企业里是稳定的，没有理由每次都靠猜的算一遍。
 *
 * 落盘之后：只要历史上成功换算过一次，重启以后也能直接发；
 * 算不出来的情况只剩「从来没成功发过」的第一次。
 */
const MAP_FILE = join(DATA_DIR, 'chatids.json')

function loadIds() {
  try {
    if (!existsSync(MAP_FILE)) return {}
    const raw = JSON.parse(readFileSync(MAP_FILE, 'utf8'))
    const chats = raw && typeof raw.chats === 'object' && raw.chats ? raw.chats : {}
    const out = {}
    for (const [k, v] of Object.entries(chats)) if (typeof v === 'string' && v) out[k] = v
    return out
  } catch {
    // 文件坏了就当没有 —— 但下面写的时候会重新建。不抛，这里是「读缓存」路径。
    return {}
  }
}

// 写盘失败只在第一次出声：换算是一次性动作，报错会重复；而且报错的
// 直接后果（重启后又要重新算一次）不影响当下这次发送。
let saveWarned = false
let idWarn = () => {}
function saveIds(ids) {
  try {
    if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true })
    const tmp = MAP_FILE + '.tmp'
    writeFileSync(tmp, JSON.stringify({ chats: ids }, null, 2), 'utf8')
    renameSync(tmp, MAP_FILE)
  } catch (error) {
    if (!saveWarned) {
      saveWarned = true
      idWarn(`会话 ID 换算表写不进 ${MAP_FILE}（${error.message}）—— 不影响这次发送，但重启后要重新算一遍。`)
    }
  }
}

/**
 * 这个会话 id 现在记在谁名下（跳过 exceptPlain 自己）。
 *
 * 为什么要有这条（2026-12-12 真机踩的）：一个 chat_id 就是一个单聊会话，
 * 只可能属于一个人。表里出现「两个 userid 指向同一个 chat_id」，必然是锚定算错了 ——
 * 现场是「铁子 → 祖银的会话」，于是铁子发文件全进了祖银的聊天窗口，
 * 而接口返回成功，从头到尾没有报错。
 *
 * 时间锚定只能保证「最近」，保证不了「就是这个人」；名字也不能拿来猜
 * （见文件开头「绝不按名字猜」）。所以必须再加一道与时间无关的硬约束：
 * 已经属于别人的会话，不能再算给第二个人。
 */
function ownerOf(real, exceptPlain = '') {
  const key = String(real || '')
  if (!key) return ''
  for (const [plain, value] of cache) {
    if (value === key && plain !== exceptPlain) return plain
  }
  return ''
}

function rememberId(plain, real) {
  if (!plain || !real) return false
  const owner = ownerOf(real, plain)
  if (owner) {
    idWarn(
      `会话 ID 换算：${real} 已经记在 ${owner} 名下，不能再记给 ${plain}` +
      '（一个单聊会话不可能属于两个人，这次多半是时间锚定算串了）。这次不记，也不往那个会话发。',
    )
    return false
  }
  cache.set(plain, real)
  const ids = loadIds()
  if (ids[plain] === real) return true
  ids[plain] = real
  saveIds(ids)
  return true
}

/**
 * 忘掉「指向某个会话 id」的所有换算记录。
 *
 * 为什么需要（2026-12-01 真机踩的）：换算表会落盘，可一旦某个值是错的
 * （测试污染、企业那边会话重建过），它就成了「永远错下去」的源头 ——
 * 带着它发必报「非法的 chat_id」，而重试路径查到的又正是这条错记录，
 * real === chatId 直接放弃，于是人怎么试都发不出去，只能等谁手动改文件。
 *
 * 判断依据来自服务端：企微亲口说这个 chat_id 不合法，那所有指着它的映射都是错的。
 * 删掉之后下一次能重新锚定，自己就长回来了。
 */
function forgetById(real) {
  const key = String(real || '')
  if (!key) return 0
  let n = 0
  for (const [plain, value] of cache) {
    if (value === key) {
      cache.delete(plain)
      n += 1
    }
  }
  const ids = loadIds()
  let disk = 0
  for (const [plain, value] of Object.entries(ids)) {
    if (value === key) {
      delete ids[plain]
      disk += 1
    }
  }
  if (disk) saveIds(ids)
  return n + disk
}

/** 插件启动时把落盘的换算结果装进内存（host 的 apply 里调一次） */
export function hydrateChatIds({ log: logRaw } = {}) {
  idWarn = (text) => asLog(logRaw)('warn', text)
  const ids = loadIds()

  // 先自检「一个会话被记给了多个人」。这种表必须清掉重算：
  // 留着任何一条都是猜，而猜错的后果是把消息发到别人那里（2026-12-12 真机现场）。
  const byChat = new Map()
  for (const [k, v] of Object.entries(ids)) {
    if (!k || !v || k === v) continue
    const arr = byChat.get(v) || []
    arr.push(k)
    byChat.set(v, arr)
  }
  let dropped = 0
  for (const [chat, plains] of byChat) {
    if (plains.length < 2) continue
    for (const k of plains) delete ids[k]
    dropped += plains.length
    asLog(logRaw)(
      'warn',
      `会话 ID 换算表里 ${plains.join('、')} 指向同一个会话 ${chat} —— 一个单聊不可能属于两个人，` +
      `这几条已清掉，等他们各自再发一条消息时重新算（宁可暂时发不出去，也不能发错人）。`,
    )
  }
  if (dropped) saveIds(ids)

  let n = 0
  for (const [k, v] of Object.entries(ids)) {
    if (!k || !v || k === v) continue
    cache.set(k, v)
    n++
  }
  if (n) asLog(logRaw)('info', `载入了 ${n} 条会话 ID 换算记录（重启后不用重新算）`)
  return n
}

/**
 * 明文 userid → 最近一次「他给我发消息」的时间。
 * withTime 表示这个时间是服务端给的（回调 create_time），否则是本地 Date.now()。
 * 为什么要区分：服务端时间跟会话列表出自同一个钟，判断可以收紧；
 * 本地时间有钟差，必须放宽窗口，否则正常也会算不出来。
 */
const seen = new Map()

/** 多久没说话就不留着了 —— 只影响锚定，不影响 cache */
const SEEN_TTL_MS = 10 * 60 * 1000

/**
 * 锚定窗口：会话的最后消息时间离「我这条消息」多远以内还算候选。
 * 60 秒是个宽松上限 —— 真正起区分作用的是下面「必须唯一且明显更近」。
 */
const WINDOW_MS = 60 * 1000

/**
 * 两个候选的最后消息时间差不到这么多，就算分不清，宁可不算。
 * 3 秒是这么来的：last_msg_time 只到秒，两个人几乎同时说话时靠时间根本分不开。
 */
const AMBIGUOUS_MS = 3000

/**
 * 容忍「候选会话比我这条消息还晚」多少毫秒。
 * 时间都来自服务端（create_time 与 last_msg_time）时，理论上同一秒，
 * 给 1 秒是挡秒级截断的边角；用本地钟时必须给到 5 秒，否则钟慢一点就全废。
 */
const SKEW_SERVER_MS = 1000
const SKEW_LOCAL_MS = 5000

/**
 * 清掉进程内的记忆。
 *
 * keepSeen：只清「换算结果」，保留「这个人刚才发过消息」的记录。
 * 排查功能需要后者 —— 它要拿那条记录去复算一次，把 seen 一起清了就等于
 * 先把证据擦了再验尸，永远算出「不知道他什么时候说过话」。
 */
export function resetChatIdCache({ keepSeen = false, keepDisk = true } = {}) {
  cache.clear()
  if (!keepSeen) seen.clear()
  // 默认不删盘：这张表现在是「换算结果」的长期记忆，清掉它等于让用户重启后又发不出去。
  // 只有明确要重来一遍（测试、排查「换算错了」）才传 keepDisk: false。
  if (!keepDisk) saveIds({})
}

/**
 * 收到一条私聊消息时记一笔。
 *
 * @param {string} plain 回调里的 from.userid
 * @param {number} at 这条消息在服务端的时间（回调 create_time × 1000）；拿不到就传本地时间
 * @param {boolean} [serverTime] at 是不是服务端时钟给的
 */
export function noteInbound(plain, at, serverTime = false) {
  const key = String(plain || '').trim()
  if (!key) return
  const t = Number(at)
  seen.set(key, { at: Number.isFinite(t) && t > 0 ? t : Date.now(), serverTime: Boolean(serverTime) })
  const cut = Date.now() - SEEN_TTL_MS
  for (const [k, v] of seen) if (v.at < cut) seen.delete(k)
}

/** 测试/排查用：这个明文 userid 的锚定信息（没有则 null） */
export function inboundAtOf(plain) {
  return seen.get(String(plain || '').trim()) || null
}

/**
 * 这个错误是不是「chat_id 这个值本身不被接受」。
 * 企微原文：非法的 'chat_id', 请重新检查'chat_id'的值是否正确 (callid: ...)
 * 注意 40073 只说明「形态不对」，不能据此推断「会话不存在」。
 */
export function isInvalidChatId(error) {
  if (!error) return false
  if (Number(error.code ?? error.errcode) === 40073) return true
  const text = String(error.message || error)
  return /非法的\s*[''"]?chat_?id/i.test(text) || /invalid\s+chat_?id/i.test(text)
}

/**
 * 把「YYYY-MM-DD HH:mm:ss」按本地时间解析成毫秒。
 * 企微这个字段没有时区标记，实测与本地时间一致（09:30:49 对应本地 09:30:49）。
 */
function localTime(text) {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2}):(\d{2})$/.exec(String(text ?? '').trim())
  if (!m) return NaN
  const ms = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime()
  return Number.isFinite(ms) ? ms : NaN
}

/**
 * 按时间锚定算出真实的单聊 chat_id。
 *
 * @param {object} o
 * @param {string} o.plain 回调里的 from.userid（明文）
 * @param {number} [o.at]  这条消息的服务端时间；不传就用 noteInbound 记的
 * @param {Function} o.mcpFor
 * @param {Function} [o.log]
 * @returns {Promise<string>} 算出来返回 chat_id；算不准返回空串
 */
export async function anchorChatId({ plain, at, mcpFor, log: logRaw } = {}) {
  const log = asLog(logRaw)
  const key = String(plain || '').trim()
  if (!key) return ''

  const noted = seen.get(key)
  const when = Number(at) || noted?.at || Date.now()
  // 有 create_time 就按服务端钟判；退回本地钟时必须放宽
  const serverTime = noted?.serverTime !== false && (Boolean(at) || noted?.serverTime === true)
  const skew = serverTime ? SKEW_SERVER_MS : SKEW_LOCAL_MS

  const msg = await mcpFor?.('msg')
  if (!msg) {
    log('warn', '会话 ID 对不上，但没配 MCP 的 msg 服务，没法算出真实会话 ID。去面板「用户 → 个人配置」把 msg 填上。')
    return ''
  }

  let list
  try {
    list = await msg.call('message_aibot_sessions_list', {})
  } catch (error) {
    log('warn', `列会话列表换会话 ID 失败：${error?.message || error}`)
    return ''
  }

  const sessions = Array.isArray(list?.sessions) ? list.sessions : []
  const singles = sessions.filter((s) => String(s?.chat_type || '') === 'single')

  const cand = []
  const takenBy = []
  for (const s of singles) {
    const id = String(s?.chat_id || '').trim()
    const ts = localTime(s?.last_msg_time)
    if (!id || !Number.isFinite(ts)) continue
    // 这个会话已经记在别人名下 → 不可能是他。跳过，宁可算不出来也不发错人。
    const taken = ownerOf(id, key)
    if (taken) {
      takenBy.push(`${id}（属于 ${taken}）`)
      continue
    }
    // 比「我这条消息」还晚 → 那是别人后来的消息，不是我在回的那个会话
    if (ts > when + skew) continue
    // 太旧 → 跟这条消息没关系
    if (when - ts > WINDOW_MS) continue
    cand.push({ id, ts, gap: when - ts, name: String(s?.chat_name || ''), raw: String(s?.last_msg_time || '') })
  }
  if (takenBy.length) {
    log('info', `算会话 ID：跳过 ${takenBy.length} 个已经属于别人的会话（${takenBy.join('、')}）—— 一个单聊不能共用。`)
  }
  // 越接近「我这条消息」排越前（gap 越小越靠前）
  cand.sort((a, b) => a.gap - b.gap)

  if (cand.length === 0) {
    const newest = singles[0]
    log('warn',
      `算会话 ID：${WINDOW_MS / 1000} 秒内没有会话的消息时间对得上，算不出来。` +
      (newest ? `会话列表里最新一条是「${newest.chat_name || '?'}」(${newest.last_msg_time || '无时间'})。` : '会话列表里没有单聊。') +
      ' 通常是这个人还没跟机器人说过话，或者服务器与本地时区差得比较多。')
    return ''
  }

  // 去重：同一个会话可能被列多次（理论上不会，防一手）
  const uniq = []
  for (const one of cand) if (!uniq.some((u) => u.id === one.id)) uniq.push(one)

  if (uniq.length > 1) {
    const gap = uniq[1].gap - uniq[0].gap
    if (gap < AMBIGUOUS_MS) {
      log('warn',
        `算会话 ID：有两个单聊的消息时间几乎一样（只差 ${Math.round(gap / 1000)} 秒），分不清是在回谁，不敢猜。` +
        ` 会话：「${uniq[0].name || '?'}」${uniq[0].raw} 与「${uniq[1].name || '?'}」${uniq[1].raw}。等一个人单独再发一条。`)
      return ''
    }
    log('info', `算会话 ID：有 ${uniq.length} 个候选会话，取更贴近我这条消息的那个（比第二个近 ${Math.round(gap / 1000)} 秒）。`)
  }

  const best = uniq[0]
  log('info', `会话 ID 按时间锚定算出来了：${key} → ${best.id}（会话「${best.name || '?'}」，最后消息 ${best.raw}）`)
  return best.id
}

/**
 * 把明文 userid 换成真正的单聊 chat_id。
 * @param {string} plain 回调里拿到的 from.userid
 * @param {object} o
 * @param {Function} o.mcpFor  取 MCP 客户端
 * @param {Function} [o.log]
 * @param {number} [o.at]  这条消息的服务端时间（不传用 noteInbound 记的）
 * @returns {Promise<string>} 换算结果；查不到返回空串（调用方据此决定怎么报错）
 */
export async function lookupChatId(plain, { mcpFor, log: logRaw, at } = {}) {
  const key = String(plain || '').trim()
  if (!key) return ''
  const hit = cache.get(key)
  if (hit) return hit

  const real = await anchorChatId({ plain: key, at, mcpFor, log: logRaw })
  if (!real) return ''
  if (real === key) {
    // 算出来就是它自己，说明这个企业本来就没问题 —— 不值得记，也不值得多说什么
    return real
  }
  // 记不下（这个会话已经属于别人）就不能用 —— 那说明算串了，硬发就发到别人那儿。
  if (!rememberId(key, real)) return ''
  return real
}

/**
 * 用 chat_id 调一个企微接口，撞上「非法的 chat_id」就换算一次再重试。
 *
 * @param {(chatId: string) => Promise<any>} run 真正发请求的函数，参数是要用的 chat_id
 * @param {object} o
 * @param {string} o.chatId  原本要用的 chat_id
 * @param {Function} o.mcpFor
 * @param {Function} [o.log]
 * @param {string} [o.what]  日志里怎么称呼这件事
 * @returns {Promise<any>}
 */
export async function withChatId(run, { chatId, mcpFor, log: logRaw, what = '发送', trace } = {}) {
  const log = asLog(logRaw)
  // trace 是可选的「回执」：把这次到底用了哪个 id 写回调用方。
  // 为什么要这个 —— 成功日志里必须写出真实会话 id，
  // 否则「换算之后到底发给了谁」在日志里查不出来（2026-11-28 珊瑚那台就是这么卡住的）。
  // 用回执对象而不是改返回值：五个调用点都指望 run() 的原始返回，动它等于全改。
  const note = trace && typeof trace === 'object' ? trace : null
  // 最多三轮：原值 → 换算一次 → 换算出来的值也被否时清掉重算一次。
  // 第三轮不是「多试一次」，是自愈 —— 表里那条错值不清掉，下一轮还会查回同一个错值。
  let used = chatId
  let last = null
  for (let round = 0; round < 3; round += 1) {
    try {
      const r = await run(used)
      if (note) {
        note.chatId = used
        note.swapped = used !== chatId
      }
      return r
    } catch (error) {
      if (!isInvalidChatId(error)) throw error
      last = error
      // 服务端亲口说这个 chat_id 不合法 —— 所有指着它的换算记录都是错的，先清掉。
      // 不清就是「永远查回同一个错值、又一次 real === chatId 直接放弃」，
      // 人怎么试都发不出去，只能手动改文件（2026-12-01 真机就是这么卡死的）。
      const n = forgetById(used)
      if (n) log('warn', `${what}：企微不认会话 ${used}，已清掉 ${n} 条记错的换算记录（下次重新算）。`)
      const real = await lookupChatId(chatId, { mcpFor, log: logRaw })
      if (!real || real === used) throw error
      log('info', `${what}：这个企业的单聊会话 ID 和 userid 不是一个值，已按时间锚定算成 ${real} 重试。`)
      used = real
    }
  }
  throw last
}
