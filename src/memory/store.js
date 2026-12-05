// 记忆：四层分离（人 / 场景 / 技能 / 公共），**按 id 分文件存**。
//
// 为什么要分文件（以前是所有人共用一个 memory.json）：
//   ① 换会话不该忘事。记忆的归属是「人」，不是「会话」。同一个人换群、换私聊、
//      换会话 id，甚至改了配置重建会话，只要 id 还是那个 id，他的记忆就该还在。
//      分文件之后这条是结构保证的：people/<id>.json 只认 id，不认会话。
//   ② 规模。一个文件里堆到几千条，每轮召回都要把全量读进内存打分；
//      群里一天几百条消息，很快就不是「慢一点」而是「卡住」。
//      分文件后一次召回只碰三个地方：公共、这个人、这个会话。
//   ③ 可读。出了事直接打开 people/<id>.json 就能看这个人被记了什么、谁记的。
//
// 四层：
//   人   —— 关于某个人的属性/偏好/关系。只有和这个人对话时召回
//   场景 —— 某个群/某个私聊里发生过的事。只有在这个场景召回
//   技能 —— 怎么做一件事。所有人共享，不参与人维度打分
//   公共 —— 全公司通用的事实。所有人共享
//
// 三种遗忘：
//   ① 显式取代：新记忆覆盖旧记忆，旧的标 supersededAt 不删也不再召回
//   ② 时效过期：ephemeral 类带 expiresAt，过期自动降权到不召回
//   ③ 分级半衰期：关系永不衰减、喜好 180 天、一般事实 60 天、临时状态 7 天
//
// 落盘位置（DSH_HOME/plugins-data/wecom-bot/memory/）：
//   shared.json            公共 + 技能 + 召回日志
//   people/<id>.json       关于某人的记忆
//   scenes/<chatid>.json   某个群/私聊里的记忆
//   index.json             条目 id → 所在文件（让 update/remove 不用全扫）

import { randomUUID } from 'node:crypto'
import { createHash } from 'node:crypto'
import { join, basename } from 'node:path'
import {
  existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, rmSync, copyFileSync,
} from 'node:fs'
import { DATA_DIR } from '../core/config.js'

const DIR = join(DATA_DIR, 'memory')
const SHARED = join(DIR, 'shared.json')
const PEOPLE_DIR = join(DIR, 'people')
const SCENES_DIR = join(DIR, 'scenes')
const INDEX = join(DIR, 'index.json')
/** 老版本的单文件，第一次启动时拆开（拆完就删，不留在那儿让人分不清哪个是真的） */
const LEGACY = join(DATA_DIR, 'memory.json')

/** 半衰期（天）：0 = 永不衰减 */
const HALF_LIFE = {
  relation: 0,      // 关系 / 称呼 / 身份
  preference: 180,  // 核心喜好 / 禁忌
  fact: 60,         // 一般事实
  state: 7,         // 临时状态 / 心情
  ephemeral: 0,     // 靠 expiresAt 管
}

/** 单个文件最多存多少条，超了归档最老最不重要的（按文件算，不按全局算） */
const SHARD_MAX = 3000
const SHARD_TRIM = 2700

// ---------- 分片与落盘 ----------

/**
 * id → 文件名。userid 里有 `/`、`:` 这类字符会让路径跑出目录，
 * 一律换成下划线；换完可能撞名（`a/b` 和 `a_b`），所以再挂一小截原文哈希。
 */
function safeName(id) {
  const raw = String(id || '')
  const clean = raw.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64) || '_'
  const h = createHash('sha1').update(raw).digest('hex').slice(0, 6)
  return `${clean}-${h}`
}

function shardPathOf(item) {
  if (item.scope === 'person' && item.about) return join(PEOPLE_DIR, `${safeName(item.about)}.json`)
  if (item.scope === 'scene' && item.chatId) return join(SCENES_DIR, `${safeName(item.chatId)}.json`)
  return SHARED
}

/** 文件 → 内存。按需加载，写的时候整份重写（单文件最多几千条，够用） */
const shards = new Map()
let index = null

function emptyShard(key = '') {
  return { key, items: [], recallLog: [] }
}

function readJson(file, dflt) {
  if (!existsSync(file)) return dflt
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    // 读不了（权限/占用）不算损坏，照旧当空的，但要留痕 —— 之后写入会覆盖它
    noteCorrupt(file, `读不出来：${error.message}`, '')
    return dflt
  }
  try {
    const d = JSON.parse(text)
    if (d && Array.isArray(d.items)) return d
  } catch {}
  // ⚠ 解析失败绝不能静默当空：那样下一次写入就整份覆盖成空，记忆永久消失，
  //   而且没有任何痕迹。这里先把坏文件原样改名备份（内容一个字节都不动），
  //   再返回空分片继续跑 —— 数据还在磁盘上，可以人工捞。
  noteCorrupt(file, 'JSON 解析失败', backupCorrupt(file))
  return dflt
}

/** 坏文件登记簿：给面板/日志一个「确实出过事」的证据，而不是静默吞掉 */
const corruptions = []
function noteCorrupt(file, why, backup) {
  corruptions.push({ file, why, backup, at: Date.now() })
  if (corruptions.length > 20) corruptions.shift()
}
/** 取走并清空损坏记录（host.js 启动后调一次打进日志） */
export function takeCorruptions() {
  return corruptions.splice(0, corruptions.length)
}

function backupCorrupt(file) {
  const bak = `${file}.corrupt-${Date.now()}`
  try {
    renameSync(file, bak)
    return bak
  } catch {
    return ''
  }
}

function loadShard(file) {
  if (shards.has(file)) return shards.get(file)
  // 这里原来有个 `file === SHARED ? '' : ''` 的死代码：两个分支一样，
  // 看起来像在算「这个分片属于谁」，其实什么都没算。真正的 owner 由 safeName 编码进文件名。
  const d = readJson(file, emptyShard())
  if (!Array.isArray(d.recallLog)) d.recallLog = []
  shards.set(file, d)
  return d
}

function loadIndex() {
  if (index) return index
  index = { ids: {}, byPart: {} }
  if (existsSync(INDEX)) {
    try {
      const d = JSON.parse(readFileSync(INDEX, 'utf8'))
      if (d && d.ids && typeof d.ids === 'object') index = d
      else throw new Error('结构不对')
    } catch (error) {
      // 索引是可重建的（findById 会全扫兜底），但坏了也得留痕，不能悄悄当空
      noteCorrupt(INDEX, `索引坏了（已备份，条目靠全扫兜底）：${error.message}`, backupCorrupt(INDEX))
    }
  }
  if (!index.byPart || typeof index.byPart !== 'object') index.byPart = {}
  return index
}

function ensureDir(d) {
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
}

function writeFileSafe(file, data) {
  ensureDir(join(file, '..'))
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  // 覆盖之前先把上一份好的留成 .bak（只留一代）：JSON 坏掉的原因多半是
  // 半截写入或磁盘满，这时候 .bak 就是唯一能捞回来的版本。
  if (existsSync(file)) {
    try { copyFileSync(file, file + '.bak') } catch {}
  }
  renameSync(tmp, file)
}

/**
 * 写盘失败必须上抛：提炼流程靠「add 成功」判断记忆真的落了盘，
 * 然后才会去删当天的原始流水。这里原来 catch{} 吞掉，等于告诉 consolidate
 * 「记好了」，结果记忆没写进去、流水却被删 —— 两头空，永久丢数据。
 */
function saveShard(file) {
  const d = shards.get(file)
  if (!d) return
  ensureDir(DIR)
  writeFileSafe(file, d)
  const idx = loadIndex()
  const rel = file === SHARED ? 'shared.json' : file.slice(DIR.length + 1).replace(/\\/g, '/')
  let touched = false
  for (const it of d.items) {
    if (idx.ids[it.id] !== rel) { idx.ids[it.id] = rel; touched = true }
  }
  if (touched) writeFileSafe(INDEX, idx)
}

/** 把老的单文件拆成分片。只跑一次，跑完删掉老文件。 */
function migrateLegacy() {
  if (!existsSync(LEGACY)) return
  // ⚠ 这里原来读不出就 rmSync —— 老文件一旦损坏就是「拆不了，顺手删了」，
  //   等于把唯一的一份旧记忆永久抹掉。readJson 已经把坏文件改名备份了，
  //   这里什么都不用做（尤其不能删）。
  const old = readJson(LEGACY, null)
  if (!old) return
  for (const it of old.items || []) {
    const file = shardPathOf(it)
    const d = loadShard(file)
    d.items.push(it)
  }
  if (Array.isArray(old.recallLog) && old.recallLog.length) {
    const d = loadShard(SHARED)
    d.recallLog = old.recallLog.slice(0, 200)
  }
  for (const file of new Set([...shards.keys()])) saveShard(file)
  try { rmSync(LEGACY) } catch {}
}

/** 启动时把索引和分片理顺 */
function boot() {
  ensureDir(DIR)
  ensureDir(PEOPLE_DIR)
  ensureDir(SCENES_DIR)
  migrateLegacy()
  loadShard(SHARED)
  loadIndex()
}
boot()

// ---------- 打分 ----------

/** 鲜活度：0~1，越久越低 */
function freshness(item, now = Date.now()) {
  // 字段名是 type 不是 kind —— add() 只写 type。以前这里和 alive()/stats() 三处
  // 都写成 item.kind，那是个永远 undefined 的字段，于是 ephemeral 永不过期。
  if (item.type === 'ephemeral') {
    if (!item.expiresAt) return 1
    return now < item.expiresAt ? 1 : 0
  }
  const days = HALF_LIFE[item.type] ?? 60
  if (days === 0) return 1
  const ageDays = (now - (item.at || now)) / 86400000
  return Math.pow(0.5, ageDays / days)
}

/** 是不是还能被召回 */
function alive(item, now = Date.now()) {
  if (item.supersededAt) return false
  if (item.invalidAt) return false
  if (item.type === 'ephemeral' && item.expiresAt && now > item.expiresAt) return false
  // 太小的重要度 + 太久没被想起 → 归档
  if (item.archivedAt) return false
  return true
}

/** 极简分词：中文按 2-gram，英文按词 */
function tokenize(s) {
  const text = String(s || '').toLowerCase()
  const out = new Set()
  for (const w of text.match(/[a-z0-9]{2,}/g) || []) out.add(w)
  const cjk = text.match(/[\u4e00-\u9fff]/g) || []
  for (let i = 0; i < cjk.length - 1; i += 1) out.add(cjk[i] + cjk[i + 1])
  return out
}

function similarity(a, b) {
  const A = tokenize(a)
  const B = tokenize(b)
  if (!A.size || !B.size) return 0
  let hit = 0
  for (const t of A) if (B.has(t)) hit += 1
  return hit / Math.max(A.size, B.size)
}

// ---------- 写入 ----------

/**
 * 记一条。
 * @param {object} o
 * @param {string} o.text 一句话
 * @param {'person'|'scene'|'skill'|'public'} o.scope
 * @param {'relation'|'preference'|'fact'|'state'|'ephemeral'} [o.type]
 * @param {string} [o.about] 关于谁（人员 id，可以是渠道 id，也可以是绑定后的统一 id）
 * @param {string} [o.aboutName] 关于谁（显示名）
 * @param {string} [o.chatId] 场景（群 chatid 或私聊 userid）
 * @param {string} [o.originKind] 来源场景类型：dm | group
 * @param {string} [o.originName] 来源场景名
 * @param {string} [o.participants] 当时在场的人（userid 数组）
 * @param {number} [o.importance] 0~1
 * @param {number} [o.expiresAt] 过期时间戳
 * @param {string} [o.supersedes] 被取代的旧条目 id
 */
export function add(o) {
  const text = String(o.text || '').trim().slice(0, 500)
  if (!text) return null
  const scope = ['person', 'scene', 'skill', 'public'].includes(o.scope) ? o.scope : 'person'
  const type = Object.keys(HALF_LIFE).includes(o.type) ? o.type : 'fact'

  const item = {
    id: randomUUID().slice(0, 8),
    text,
    scope,
    type,
    about: String(o.about || ''),
    aboutName: String(o.aboutName || ''),
    chatId: String(o.chatId || ''),
    originKind: String(o.originKind || ''),
    originName: String(o.originName || ''),
    // 在场的人：跨会话回收时靠它判断「这话是不是当着他的面说的」
    participants: Array.isArray(o.participants) ? o.participants.map(String).filter(Boolean).slice(0, 200) : [],
    importance: Math.max(0, Math.min(1, Number(o.importance) || 0.5)),
    expiresAt: Number(o.expiresAt) || 0,
    at: Date.now(),
    hits: 0,
    source: String(o.source || 'tool'),
  }

  const file = shardPathOf(item)
  const d = loadShard(file)

  // 去重：同 scope + 同 about + 高相似度 → 覆盖已有（视为「取代」）
  // 分片之后这一步只看本片，天然只和「同一个人 / 同一个场景」比，比全量扫更准也更快。
  const dup = d.items.find((m) =>
    !m.invalidAt && !m.supersededAt &&
    m.scope === scope &&
    String(m.about || '') === String(o.about || '') &&
    similarity(m.text, text) >= 0.6)
  if (dup) {
    dup.supersededAt = Date.now()
    dup.supersededBy = 'auto'
  }

  // 显式取代
  if (o.supersedes) {
    const old = findById(o.supersedes)
    if (old && !old.supersededAt) {
      old.supersededAt = Date.now()
      old.supersededBy = 'explicit'
      saveShard(shardPathOf(old))
    }
  }

  d.items.push(item)
  if (d.items.length > SHARD_MAX) {
    archiveStale(d)
    dropArchivedOverflow(d)
  }
  saveShard(file)
  // 场景记忆要记住「当时在场的人」，跨会话回收靠它判断「这话是不是当着他的面说的」。
  // 只写场景（群/私聊），人的文件里不需要 —— 它本来就是关于那个人的。
  if (scope === 'scene') notePart(item.participants, item.chatId)
  return item
}

/** 归档：长期没被召回 + 重要度低 + 老 */
function archiveStale(d) {
  const now = Date.now()
  const alive_ = d.items.filter((m) => !m.archivedAt && !m.invalidAt)
  // ⚠ 水位必须按「还活着的条数」算，不能按 d.items.length。
  //   归档只打标记、不删条目，所以 d.items 只增不减；用总条数减 SHARD_TRIM 得到的
  //   surplus 会恒等于「总条数 - 2700」并且越来越大 —— 一旦某片累计过 3000 条，
  //   每次 add 都会把当时所有活记忆（含刚写进去那条）一起打上 archivedAt，
  //   而 alive() 对 archivedAt 直接返回 false，于是召回永久为空，且没有取消归档的入口。
  const surplus = Math.max(0, alive_.length - SHARD_TRIM)
  if (surplus <= 0) return 0
  alive_.sort((a, b) => {
    const sa = (a.importance || 0.5) * freshness(a, now) * (1 + Math.min(a.hits || 0, 10) * 0.1)
    const sb = (b.importance || 0.5) * freshness(b, now) * (1 + Math.min(b.hits || 0, 10) * 0.1)
    return sa - sb
  })
  const n = Math.min(surplus, alive_.length)
  for (let i = 0; i < n; i += 1) alive_[i].archivedAt = now
  return n
}

/**
 * 归档条目在文件里只占地方、永远召回不到（没有取消归档的入口），
 * 所以攒到一定量就真的扔掉，否则分片文件会无限长。
 * 只丢「已归档 + 不是关系/偏好」的 —— 关系、称呼、禁忌这类归档了也留着，
 * 删掉等于忘了这个人是谁，比占空间严重得多。
 */
function dropArchivedOverflow(d) {
  if (d.items.length <= SHARD_MAX * 2) return 0
  const keep = []
  const spare = []
  for (const m of d.items) {
    if (!m.archivedAt || m.type === 'relation' || m.type === 'preference') keep.push(m)
    else spare.push(m)
  }
  // 归档的先按归档时间从旧到新扔
  spare.sort((a, b) => (a.archivedAt || 0) - (b.archivedAt || 0))
  const budget = Math.max(0, SHARD_MAX * 2 - keep.length)
  const drop = Math.max(0, spare.length - budget)
  d.items = keep.concat(spare.slice(drop))
  return drop
}

// ---------- 查找 ----------

/** 按 id 找一条（先查索引，索引丢了再全扫兜底） */
export function findById(id) {
  const want = String(id || '')
  if (!want) return null
  const idx = loadIndex()
  const rel = idx.ids[want]
  if (rel) {
    const file = rel === 'shared.json' ? SHARED : join(DIR, rel)
    const d = loadShard(file)
    const hit = d.items.find((m) => m.id === want)
    if (hit) return hit
  }
  for (const file of allShardFiles()) {
    const d = loadShard(file)
    const hit = d.items.find((m) => m.id === want)
    if (hit) return hit
  }
  return null
}

function allShardFiles() {
  const out = [SHARED]
  for (const [dir] of [[PEOPLE_DIR], [SCENES_DIR]]) {
    try {
      for (const f of readdirSync(dir)) if (f.endsWith('.json')) out.push(join(dir, f))
    } catch {}
  }
  return out
}

/** 这个人有哪些记忆文件（给面板看「每个 id 一个文件」） */
export function filesOf() {
  const out = []
  for (const [dir, kind] of [[PEOPLE_DIR, 'person'], [SCENES_DIR, 'scene']]) {
    try {
      for (const f of readdirSync(dir)) {
        if (!f.endsWith('.json')) continue
        const full = join(dir, f)
        const d = loadShard(full)
        out.push({ kind, file: `memory/${basename(dir)}/${f}`, key: d.items[0]?.about || d.items[0]?.chatId || '', count: d.items.length })
      }
    } catch {}
  }
  return out
}

/** 这个人出现在哪些场景里（跨会话回收时用来定位该读哪几个场景文件） */
export function scenesOf(userId) {
  const want = String(userId || '')
  if (!want) return []
  const idx = loadIndex()
  const fromIdx = idx.byPart?.[want]
  if (Array.isArray(fromIdx)) return fromIdx.slice(0, 50)
  // 索引丢了就扫一遍（只在老数据/索引损坏时走到）
  const out = []
  for (const file of allShardFiles()) {
    if (!file.includes(`${basename(SCENES_DIR)}`)) continue
    const d = loadShard(file)
    const hit = d.items.find((m) => Array.isArray(m.participants) && m.participants.includes(want))
    if (hit) out.push(hit.chatId)
  }
  return out.slice(0, 50)
}

/** 记录「这个人出现在这个场景里」，供 scenesOf 用 */
function notePart(participants, chatId) {
  if (!chatId || !Array.isArray(participants) || !participants.length) return
  const idx = loadIndex()
  for (const p of participants) {
    const key = String(p || '')
    if (!key) continue
    if (!Array.isArray(idx.byPart[key])) idx.byPart[key] = []
    if (!idx.byPart[key].includes(String(chatId))) {
      idx.byPart[key].push(String(chatId))
      if (idx.byPart[key].length > 200) idx.byPart[key] = idx.byPart[key].slice(-200)
    }
  }
  writeFileSafe(INDEX, idx)
}

// ---------- 召回 ----------

/**
 * 召回。
 * @param {string} query
 * @param {object} o { about, aboutList, chatId, limit, minScore, silent }
 */
export function recall(query, o = {}) {
  const now = Date.now()
  const q = String(query || '')
  const qTok = tokenize(q)
  const limit = Math.max(1, Math.min(30, Number(o.limit) || 8))
  const minScore = Number(o.minScore) || 0

  const aboutSet = new Set()
  if (o.about) aboutSet.add(String(o.about))
  for (const a of o.aboutList || []) aboutSet.add(String(a))
  const chatId = String(o.chatId || '')

  // 只读该读的文件：公共 + 在场这几个人的 + 当前场景的。
  // 以前是全量扫，人多之后每轮都要把几千条读一遍。
  //
  // 跨会话回收要读的文件更多一点：私聊时，把「这个人在过的群」的场景文件
  // 也算进候选 —— 否则「他在群里说过什么」根本进不了打分环节。
  const files = [SHARED]
  for (const id of aboutSet) files.push(join(PEOPLE_DIR, `${safeName(id)}.json`))
  if (chatId) files.push(join(SCENES_DIR, `${safeName(chatId)}.json`))
  if (o.dmWith) {
    for (const scene of scenesOf(o.dmWith)) files.push(join(SCENES_DIR, `${safeName(scene)}.json`))
  }

  const scored = []
  for (const file of files) {
    if (!existsSync(file) && !shards.has(file)) continue
    const d = loadShard(file)
    for (const it of d.items) {
      if (!alive(it, now)) continue

      // 硬门禁（不是加分，是「根本不该看见」）。
      //
      // 四层里 person 和 scene 是私密层，它们的隔离必须是硬约束：
      // 以前只把它们做成加分项，于是词命中就能跨过隔离 —— 小李在私聊说过
      // 「我胃不好」，别人在群里问「谁胃不好」照样能召回出来。分数再高，
      // 泄露出去也是错的。这是隐私边界，不是排序偏好。
      if (it.scope === 'person' && it.about && !aboutSet.has(String(it.about))) continue
      if (it.scope === 'scene' && it.chatId && String(it.chatId) !== chatId) {
        // 跨会话回收（唯一一个开口）：现在是一对一私聊，这条场景记忆当时
        // 就是在跟这个人说话时记下的（participants 里有他），那它是「他自己的上下文」，
        // 可以带回来 —— 但必须标清是在哪儿说的，而且绝不能是「别人说的话」。
        const inDm = o.dmWith && it.participants.includes(String(o.dmWith))
        if (!inDm) continue
      }

      // 权重：场景匹配 > 关于这个人 > 词命中
      let score = 0
      const why = []

      const itTok = tokenize(`${it.text} ${it.aboutName || ''}`)
      let hit = 0
      for (const t of qTok) if (itTok.has(t)) hit += 1
      if (hit > 0) {
        score += hit / Math.max(1, Math.min(qTok.size, 8))
        why.push('词命中')
      }

      if (chatId && it.chatId && String(it.chatId) === chatId) {
        score += 1.2
        why.push('就在这个会话里说的')
      }
      if (it.about && aboutSet.has(String(it.about))) {
        score += 0.8
        why.push('关于这个人')
      }
      // 公共 / 技能：不太依赖词命中，但权重压低
      if (it.scope === 'public' || it.scope === 'skill') score += 0.15
      // 跨场景带回来的：降一点，别把「别处的话」顶到「这儿的话」前面
      if (it.scope === 'scene' && chatId && String(it.chatId) !== chatId) score *= 0.7

      if (score <= 0) continue
      score *= (0.55 + 0.45 * freshness(it, now)) * (0.6 + 0.8 * (it.importance || 0.5))
      // 最近 24 小时内的加分
      if (now - (it.at || 0) < 86400000) score += 0.25

      if (score < minScore) continue
      scored.push({ it, score, why })
    }
  }

  scored.sort((a, b) => b.score - a.score)
  const top = scored.slice(0, limit)

  // 召回日志也要落盘。
  //
  // silent：每轮自动塞进用户消息的那次「你记得关于他的事」用它。
  // 那条不是模型主动回忆，不该占召回日志，更重要的是不该每条消息都重写一遍磁盘。
  if (!o.silent) {
    const shared = loadShard(SHARED)
    shared.recallLog.unshift({ at: now, query: q.slice(0, 120), hits: top.map((h) => ({ id: h.it.id, text: h.it.text, score: Number(h.score.toFixed(2)) })) })
    if (shared.recallLog.length > 200) shared.recallLog.length = 200
    for (const h of top) h.it.hits = (h.it.hits || 0) + 1
    saveShard(SHARED)
    for (const file of files) if (file !== SHARED && shards.has(file)) saveShard(file)
  }

  return top
}

/** 一条记忆渲染成一行（来源不是当前场景时标明，让模型有语境感） */
export function renderLine(item, currentChatId = '') {
  const parts = []
  const when = new Date(item.at || Date.now())
  const days = Math.floor((Date.now() - when.getTime()) / 86400000)
  const whenText = days === 0 ? '今天' : days === 1 ? '昨天' : days < 30 ? `${days} 天前` : when.toLocaleDateString('zh-CN')
  parts.push(`[${whenText}]`)
  if (item.aboutName) parts.push(`[${item.aboutName}]`)
  // 来源场景不是当前场景 → 明确标出来
  if (item.chatId && currentChatId && item.chatId !== currentChatId) {
    const where = item.originKind === 'group' ? `在「${item.originName || '另一个群'}」说的` : '私聊说的'
    parts.push(`（${where}）`)
  }
  parts.push(item.text)
  return parts.join(' ')
}

// ---------- 列表 / 统计 / 维护 ----------

export function listAll(filter = {}) {
  const now = Date.now()
  const files = filter.about
    ? [join(PEOPLE_DIR, `${safeName(filter.about)}.json`)]
    : filter.chatId
      ? [join(SCENES_DIR, `${safeName(filter.chatId)}.json`)]
      : allShardFiles()
  const out = []
  for (const file of files) {
    if (!existsSync(file) && !shards.has(file)) continue
    for (const m of loadShard(file).items) {
      if (filter.scope && m.scope !== filter.scope) continue
      if (filter.about && String(m.about) !== String(filter.about)) continue
      if (!filter.includeDead && !alive(m, now)) continue
      if (filter.q) {
        const t = String(filter.q).toLowerCase()
        if (!m.text.toLowerCase().includes(t) && !String(m.aboutName || '').toLowerCase().includes(t)) continue
      }
      out.push(m)
    }
  }
  return out.sort((a, b) => (b.at || 0) - (a.at || 0))
}

export function stats() {
  const now = Date.now()
  const all = []
  let peopleFiles = 0
  let sceneFiles = 0
  for (const file of allShardFiles()) {
    if (!existsSync(file) && !shards.has(file)) continue
    if (file !== SHARED) {
      if (file.includes(`${basename(PEOPLE_DIR)}`)) peopleFiles += 1
      else sceneFiles += 1
    }
    all.push(...loadShard(file).items)
  }
  const alive_ = all.filter((m) => alive(m, now))
  return {
    total: all.length,
    alive: alive_.length,
    archived: all.filter((m) => m.archivedAt).length,
    superseded: all.filter((m) => m.supersededAt).length,
    expired: all.filter((m) => m.type === 'ephemeral' && m.expiresAt && now > m.expiresAt).length,
    files: { people: peopleFiles, scenes: sceneFiles },
    byScope: {
      person: alive_.filter((m) => m.scope === 'person').length,
      scene: alive_.filter((m) => m.scope === 'scene').length,
      skill: alive_.filter((m) => m.scope === 'skill').length,
      public: alive_.filter((m) => m.scope === 'public').length,
    },
  }
}

export function update(id, patch) {
  const m = findById(id)
  if (!m) return null
  const before = shardPathOf(m)
  for (const k of ['text', 'importance', 'type', 'expiresAt', 'aboutName', 'chatId']) {
    if (patch[k] !== undefined) m[k] = patch[k]
  }
  const after = shardPathOf(m)
  if (before !== after) {
    // 改 scope/归属会让它该搬文件 —— 不搬的话它会留在原来那个人的文件里，
    // 下次召回读不到，等于改了个寂寞。
    const src = loadShard(before)
    src.items = src.items.filter((x) => x.id !== id)
    loadShard(after).items.push(m)
    saveShard(before)
    saveShard(after)
  } else {
    saveShard(before)
  }
  return m
}

export function remove(id) {
  const m = findById(id)
  if (!m) return false
  m.invalidAt = Date.now()
  saveShard(shardPathOf(m))
  return true
}

export function recallLog(limit = 50) {
  return loadShard(SHARED).recallLog.slice(0, limit)
}

export function reload() {
  shards.clear()
  index = null
  boot()
}

/**
 * 从磁盘重新读一遍，把所有分片拼成一份（只读快照，不写盘）。
 *
 * 为什么要有：分片之后「落盘了没有」不能靠看内存里的 Map 判断 ——
 * 内存里当然有，要验的是磁盘上真的有。测试用它验落盘，
 * 面板也能用它显示「磁盘上现在到底存着什么」。
 */
export function snapshot() {
  reload()
  const items = []
  for (const file of allShardFiles()) {
    if (!existsSync(file)) continue
    for (const m of loadShard(file).items) items.push({ ...m, __file: file })
  }
  return { items, recallLog: loadShard(SHARED).recallLog.slice() }
}

/**
 * 换机器人时把记忆整体清掉。
 *
 * 记忆是「关于谁」的东西 —— 上一台机器人的主人、群友、说过的话，
 * 在新机器人下一句都不能留：新机器人可能属于另一个人，把旧记忆喂给模型
 * 等于让它在陌生人面前复述前一个人的私事。
 * 落盘失败要上抛，让调用方知道没清干净（和 save 的口径一致）。
 */
export function clearAll() {
  shards.clear()
  index = null
  try { rmSync(DIR, { recursive: true, force: true }) } catch {}
  ensureDir(DIR)
  ensureDir(PEOPLE_DIR)
  ensureDir(SCENES_DIR)
  loadShard(SHARED)
  loadIndex()
  writeFileSafe(SHARED, emptyShard())
  writeFileSafe(INDEX, { ids: {} })
}
