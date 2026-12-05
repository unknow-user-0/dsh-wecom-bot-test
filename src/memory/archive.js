// 问答档案：每一轮「问了什么、答了什么、当时怎么想的」都留一份。
//
// 为什么不能只留 chatlog：
//   chatlog 是提炼的原料，提炼完就删（见 core/chatlog.js 的 dropDay）——
//   它要的是「这一天的对话」，不是「这一轮的思考」。
//   老大要的是后者：能翻回去看某一轮到底怎么想的，以及二次复现那个思路。
//
// 为什么思考过程要「蒸馏」而不是原样存：
//   一段 reasoning 动辄几千字，绝大部分是「让我想想……好，那我说」这种过场。
//   真正能复现思路的是**转折点**：在哪否掉了第一个方案、依据是什么、最后选了哪条。
//   所以按行切、丢掉过场句、保留带决策词的行，再压到 N 行。原文不删，压出来的
//   叫 `nodes`，原文叫 `raw`（raw 可选，默认不留 —— 见 recordRound 的 keepRaw）。
//
// 为什么按月分片 + 偏移索引：
//   一年几千轮，一个 jsonl 会到几百 MB。按月分文件，单文件就有上限；
//   每轮记下它在文件里的字节偏移，查到了 id 就直接 seek 读那一行，
//   不用扫全文。这是「内容量巨大之后还能快速定位」的落点。
//
// 多层索引（这就是老大要的「根据日期和标签做多层索引」）：
//   L1 日期：archive/<YYYY-MM>/rounds.jsonl —— 按月就是天然的第一层
//   L2 标签：archive/<YYYY-MM>/index.json 的 tags → 全局 archive/tags.json 的 tag → 月份
//   L3 人  ：月索引里的 people → 这个人这个月说过什么
//   L4 定位：月索引里的 offsets，id → 字节偏移，直接读那一行
//
// 查的时候：标签 → tags.json 给出候选月份 → 只打开这几个月的索引 → 拿到 id →
// 按偏移读那几行。不打开全库，也不扫全文。

import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, statSync, openSync, readSync, closeSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { DATA_DIR } from '../core/config.js'

const DIR = join(DATA_DIR, 'archive')
const TAGS = join(DIR, 'tags.json')

/**
 * 日志注入。这个模块没有 logger 依赖（大量单测直接 import 它），
 * 但「索引被剪了」这种事必须能看见，所以留一个可选的注入点。
 */
let logger = null
export function setLog(l) { logger = l }

/** 一轮最多留多少字，防一条把整个档案撑爆 */
const MAX_QUESTION = 4000
const MAX_ANSWER = 8000
const MAX_NODES = 24
const MAX_TAG = 12

// ---------- 日期与分片 ----------

export function monthOf(at = Date.now()) {
  const d = new Date(at)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

export function dayOf(at = Date.now()) {
  const d = new Date(at)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const monthDir = (m) => join(DIR, m)
const roundsFile = (m) => join(monthDir(m), 'rounds.jsonl')
const indexFile = (m) => join(monthDir(m), 'index.json')

function ensureDir(d) {
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
}

function readJson(file, dflt) {
  try {
    if (existsSync(file)) {
      const d = JSON.parse(readFileSync(file, 'utf8'))
      if (d && typeof d === 'object') return d
    }
  } catch {}
  return dflt
}

function writeJson(file, data) {
  ensureDir(join(file, '..'))
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  renameSync(tmp, file)
}

// ---------- 索引缓存（月索引读一次就留着，写的时候整份重写） ----------

const idxCache = new Map()

function emptyIndex(m) {
  return { month: m, rounds: 0, offsets: {}, days: {}, tags: {}, people: {}, chats: {} }
}

function loadIndex(m) {
  if (idxCache.has(m)) return idxCache.get(m)
  const d = readJson(indexFile(m), null)
  const idx = d && d.month === m ? d : emptyIndex(m)
  for (const k of ['offsets', 'days', 'tags', 'people', 'chats']) if (!idx[k] || typeof idx[k] !== 'object') idx[k] = {}
  idxCache.set(m, idx)
  return idx
}

function saveIndex(m) {
  const idx = idxCache.get(m)
  if (!idx) return
  writeJson(indexFile(m), idx)
  // 同步全局标签表：tag → 有哪些月份
  const tags = readJson(TAGS, { tags: {} })
  if (!tags.tags || typeof tags.tags !== 'object') tags.tags = {}
  for (const [tag, ids] of Object.entries(idx.tags)) {
    const cur = tags.tags[tag] || { months: [], count: 0 }
    if (!cur.months.includes(m)) cur.months.push(m)
    cur.months.sort()
    cur.count = cur.months.reduce((n, mm) => n + (loadIndex(mm).tags[tag]?.length || 0), 0)
    tags.tags[tag] = cur
  }
  writeJson(TAGS, tags)
}

// ---------- 标签 ----------

/**
 * 从一轮问答里抽标签。
 *
 * 纯词面：中文 2-gram 里挑出现次数多的，英文挑长词。为什么不用模型：
 * 每轮都调一次模型抽标签，等于每轮多烧一次钱；而标签的作用是「让我找得到」，
 * 不是「准确概括」。词面标签对检索够用了 —— 真要精确，检索时还能全文兜底。
 *
 * 停用词表是硬编码的：这些词在任何对话里都高频，当标签等于没标签。
 */
const STOP = new Set([
  '这个', '那个', '什么', '怎么', '可以', '就是', '不是', '没有', '一个', '我们', '你们', '他们',
  '现在', '然后', '因为', '所以', '但是', '如果', '还是', '已经', '一下', '这样', '那样', '知道',
  '应该', '需要', '可能', '觉得', '时候', '问题', '东西', '事情', '地方', 'the', 'and', 'that',
  'this', 'with', 'for', 'you', 'are', 'but', 'not', 'have', 'from', 'they', 'will', 'can',
  'okay', 'well', 'just', 'like', 'what', 'then', 'there', 'their', 'would', 'could', 'should',
])

export function tagsOf(text, extra = []) {
  const s = String(text || '').toLowerCase()
  const score = new Map()
  // 中文 2-gram
  const cjk = s.replace(/[^\u4e00-\u9fff]/g, ' ')
  for (const run of cjk.split(/\s+/)) {
    for (let i = 0; i < run.length - 1; i += 1) {
      const t = run.slice(i, i + 2)
      if (STOP.has(t)) continue
      score.set(t, (score.get(t) || 0) + 1)
    }
  }
  // 英文/数字词
  for (const w of s.match(/[a-z][a-z0-9_+#.-]{2,}/g) || []) {
    if (STOP.has(w)) continue
    score.set(w, (score.get(w) || 0) + 2)
  }
  for (const e of extra) {
    const t = String(e || '').trim().toLowerCase()
    if (t && !STOP.has(t)) score.set(t, (score.get(t) || 0) + 50)
  }
  return [...score.entries()]
    .filter(([t, n]) => (t.length >= 2 && n >= 1) || n >= 50)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_TAG)
    .map(([t]) => t)
}

// ---------- 思考过程蒸馏 ----------

/**
 * 决策词：带这些词的句子才是「思路的转折点」。
 * 为什么按行而不是按句子：模型写 reasoning 基本一行一句，按行切最省事也最准。
 */
const SIGNAL = [
  '但是', '不过', '其实', '问题是', '关键是', '因为', '所以', '于是', '因此',
  '先', '再', '然后', '最后', '结论', '决定', '选择', '改用', '换成', '应该', '不该',
  '风险', '注意', '坑', '错', '不对', '试试', '方案', '思路', '原因', '目的',
  'but', 'however', 'actually', 'because', 'so ', 'therefore', 'first', 'then', 'finally',
  'decide', 'choose', 'instead', 'should', 'must', 'risk', 'problem', 'issue', 'why',
]
/** 过场句：纯噪声，直接扔 */
const FILLER = /^(让我|我先|好[，,]|嗯|那么|okay|ok[，,]|let me|hmm|alright|sure)/i
/**
 * 事实性的东西也得留：报错码、路径、数字、带引号的原文。
 * 只按转折词挑的话，「图上是 ENOENT」这种最该被翻回去看的一句会被扔掉 ——
 * 它不是转折，但它是这轮思考的输入。
 */
const FACTUAL = /[A-Z]{2,}|`[^`]+`|[\w.-]+\.(js|mjs|ts|py|json|ya?ml|md|txt|log)|[A-Za-z]:\\|\/\w+\/|\d{2,}/

export function distillReasoning(raw, maxLines = MAX_NODES) {
  const text = String(raw || '')
  if (!text.trim()) return []
  const lines = text
    .split(/\r?\n+/)
    .map((l) => l.replace(/^[\s>*\-•\d.)]+/, '').trim())
    .filter((l) => l.length >= 8)
  const picked = []
  for (const l of lines) {
    if (FILLER.test(l)) continue
    const low = l.toLowerCase()
    if (SIGNAL.some((k) => low.includes(k)) || FACTUAL.test(l)) picked.push(l)
  }
  // 一条都没挑到（模型没写转折词）就退回前几行 —— 有总比没有强，
  // 但要标明这是「原样截取」而不是「蒸馏结果」。
  if (!picked.length) {
    return lines.slice(0, Math.min(4, maxLines)).map((l) => l.slice(0, 300))
  }
  // 太长的行截断；保留首尾（首是问题，尾是结论）
  const out = []
  for (const l of picked) {
    const s = l.length > 300 ? `${l.slice(0, 220)}…${l.slice(-60)}` : l
    if (!out.includes(s)) out.push(s)
    if (out.length >= maxLines) break
  }
  return out
}

// ---------- 写入 ----------

/**
 * 记一轮。
 *
 * @param {object} o
 * @param {string} o.question 用户说的话
 * @param {string} o.answer 机器人说的话
 * @param {string} [o.reasoning] 模型的思考过程原文（会被蒸馏成 nodes）
 * @param {string} [o.chatId] 会话
 * @param {string} [o.kind] dm | group
 * @param {string} [o.chatName]
 * @param {string} [o.userId] 说话的人
 * @param {string} [o.userName]
 * @param {string[]} [o.extraTags]
 * @param {boolean} [o.keepRaw] 是否连 reasoning 原文一起留（默认不留）
 */
export function recordRound(o = {}) {
  const at = Number(o.at) || Date.now()
  const question = String(o.question || '').slice(0, MAX_QUESTION)
  const answer = String(o.answer || '').slice(0, MAX_ANSWER)
  if (!question && !answer) return null

  const reasoning = String(o.reasoning || '')
  const nodes = distillReasoning(reasoning)
  const tags = tagsOf(`${question} ${answer}`, o.extraTags || [])

  const row = {
    id: randomUUID().slice(0, 10),
    at,
    day: dayOf(at),
    chatId: String(o.chatId || ''),
    kind: o.kind === 'group' ? 'group' : 'dm',
    chatName: String(o.chatName || ''),
    userId: String(o.userId || ''),
    userName: String(o.userName || ''),
    question,
    answer,
    nodes,
    tags,
  }
  if (o.keepRaw && reasoning) row.raw = reasoning.slice(0, 20000)

  const m = monthOf(at)
  ensureDir(monthDir(m))
  const file = roundsFile(m)
  const line = JSON.stringify(row) + '\n'
  // 先取偏移再写：偏移就是这一行开始的位置，查的时候按它 seek。
  const offset = existsSync(file) ? statSync(file).size : 0
  const fd = openSync(file, 'a')
  try {
    writeFileSync(fd, line, 'utf8')
  } finally {
    closeSync(fd)
  }

  const idx = loadIndex(m)
  idx.rounds += 1
  idx.offsets[row.id] = offset
  push(idx.days, row.day, row.id)
  for (const t of tags) push(idx.tags, t, row.id)
  if (row.userId) push(idx.people, row.userId, row.id)
  if (row.chatId) push(idx.chats, row.chatId, row.id)
  const pruned = pruneIndex(idx)
  if (pruned) logger?.debug?.(`档案索引 ${m} 超上限，剪掉最旧的 ${pruned} 个 id（记录本身没动）`)
  saveIndex(m)

  return row
}

function push(map, key, value) {
  if (!map[key]) map[key] = []
  map[key].push(value)
}

/**
 * 月索引里每个「id 数组」最多留多少条。
 *
 * 索引原本是只增不减的：`offsets` / `days` / `tags` / `people` / `chats` 每个月
 * 无限长下去，用一年之后光索引就是几 MB，而且每次 recordRound 都要整份重写。
 * 超过上限就从最旧的开始丢（对象键顺序 = 插入顺序，JSON 往返后仍然保持）。
 * 丢掉的 id 只是「不能按偏移直接跳过去」，`getRound` 会退回去扫那个月的文件，
 * 记录本身一条都不会少 —— 档案是「只增不删」的，剪的只能是索引。
 */
const MAX_INDEX_IDS = 20000

function pruneIndex(idx) {
  const ids = Object.keys(idx.offsets)
  if (ids.length <= MAX_INDEX_IDS) return 0
  const drop = new Set(ids.slice(0, ids.length - MAX_INDEX_IDS))
  for (const id of drop) delete idx.offsets[id]
  for (const k of ['days', 'tags', 'people', 'chats']) {
    const map = idx[k]
    if (!map || typeof map !== 'object') continue
    for (const key of Object.keys(map)) {
      const kept = map[key].filter((id) => !drop.has(id))
      if (kept.length) map[key] = kept
      else delete map[key]
    }
  }
  return drop.size
}

// ---------- 读取 ----------

/** 按 id 读一整轮（用偏移直接 seek，不扫文件） */
export function getRound(id, month) {
  const want = String(id || '')
  if (!want) return null
  const months = month ? [month] : listMonths()
  let scanned = false
  for (const m of months) {
    const idx = loadIndex(m)
    const off = idx.offsets[want]
    if (off === undefined) {
      // 索引被剪过（或者这份索引本身就是旧版只增不减时代留下的缺项）：
      // 记下来，后面退回扫那个月的文件。找不到 ≠ 不存在。
      scanned = true
      continue
    }
    const line = readAt(roundsFile(m), off)
    if (!line) continue
    try { return JSON.parse(line) } catch { return null }
  }
  if (scanned || months.length) {
    for (const m of months) {
      const found = scanForId(roundsFile(m), want)
      if (found) return found
    }
  }
  return null
}

/** 那个月的文件里逐行找一个 id（索引剪过之后的兜底，只在缺偏移时才走） */
function scanForId(file, want) {
  try {
    if (!existsSync(file)) return null
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim() || !line.includes(want)) continue
      try {
        const row = JSON.parse(line)
        if (row && row.id === want) return row
      } catch {}
    }
  } catch {}
  return null
}

function readAt(file, offset) {
  let fd
  try {
    fd = openSync(file, 'r')
    // 一次读 64KB，没读到换行就接着读 —— 不能像以前那样「一行最多 64KB」：
    // 中文 answer 上限 8000 字 ≈ 24KB，加上 question/node/tags 和 JSON 转义，
    // 一条满打满算的记录可以超过 64KB，截断后 JSON.parse 失败，getRound 静默返回 null，
    // 表现是「档案里明明有这一条，就是打不开」。
    const chunks = []
    const buf = Buffer.alloc(65536)
    let pos = offset
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, pos)
      if (!n) break
      const text = buf.subarray(0, n).toString('utf8')
      const nl = text.indexOf('\n')
      if (nl !== -1) { chunks.push(text.slice(0, nl)); break }
      chunks.push(text)
      pos += n
      // 一条记录超过 4MB 就说明文件结构坏了，别无限读下去
      if (chunks.reduce((a, c) => a + c.length, 0) > 4 * 1024 * 1024) break
    }
    return chunks.join('')
  } catch {
    return ''
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch {}
  }
}

export function listMonths() {
  try {
    return readdirSync(DIR)
      .filter((f) => /^\d{4}-\d{2}$/.test(f))
      .sort()
  } catch {
    return []
  }
}

export function listDays(month) {
  const months = month ? [month] : listMonths()
  const set = new Set()
  for (const m of months) for (const d of Object.keys(loadIndex(m).days)) set.add(d)
  return [...set].sort()
}

export function listTags() {
  const d = readJson(TAGS, { tags: {} })
  const out = Object.entries(d.tags || {}).map(([tag, v]) => ({
    tag,
    months: v.months || [],
    count: v.count || 0,
  }))
  return out.sort((a, b) => b.count - a.count)
}

/**
 * 查档案。多层索引的入口就在这儿：
 * 先用标签/日期/人把候选范围缩到「几个月的几批 id」，再按偏移读出来。
 *
 * @param {object} o
 * @param {string} [o.q] 全文关键词（最后兜底用，会扫候选范围内的行）
 * @param {string[]} [o.tags] 标签（多个是「或」）
 * @param {string} [o.userId] 只看某个人说的
 * @param {string} [o.chatId] 只看某个会话
 * @param {string} [o.from] 起始日 YYYY-MM-DD（含）
 * @param {string} [o.to] 结束日（含）
 * @param {number} [o.limit]
 */
export function searchArchive(o = {}) {
  const limit = Math.max(1, Math.min(200, Number(o.limit) || 20))
  const months = listMonths()
  if (!months.length) return []

  // 1) 用标签把月份缩到最小：全局标签表里有 tag → months
  let candMonths = months
  if (Array.isArray(o.tags) && o.tags.length) {
    const all = readJson(TAGS, { tags: {} }).tags || {}
    const hit = new Set()
    for (const t of o.tags) {
      const e = all[String(t).toLowerCase()]
      if (e) for (const m of e.months) hit.add(m)
    }
    if (hit.size) candMonths = [...hit].sort()
  }
  // 日期范围也能缩月份
  if (o.from) {
    const fm = String(o.from).slice(0, 7)
    candMonths = candMonths.filter((m) => m >= fm)
  }
  if (o.to) {
    const tm = String(o.to).slice(0, 7)
    candMonths = candMonths.filter((m) => m <= tm)
  }

  // 2) 在每个候选月里用索引取 id 集合
  const picked = []
  for (const m of candMonths) {
    const idx = loadIndex(m)
    let ids = null
    const narrow = (list) => { ids = ids === null ? list.slice() : ids.filter((x) => list.includes(x)) }
    if (Array.isArray(o.tags) && o.tags.length) {
      const list = []
      for (const t of o.tags) list.push(...(idx.tags[String(t).toLowerCase()] || []))
      if (list.length) narrow(list)
      else continue
    }
    if (o.userId) {
      const list = idx.people[String(o.userId)] || []
      if (!list.length) continue
      narrow(list)
    }
    if (o.chatId) {
      const list = idx.chats[String(o.chatId)] || []
      if (!list.length) continue
      narrow(list)
    }
    if (o.from || o.to) {
      const list = []
      for (const [day, dayIds] of Object.entries(idx.days)) {
        if (o.from && day < String(o.from)) continue
        if (o.to && day > String(o.to)) continue
        list.push(...dayIds)
      }
      if (!list.length) continue
      narrow(list)
    }
    const finalIds = ids === null ? Object.keys(idx.offsets) : ids
    for (const id of finalIds) picked.push({ m, id, off: idx.offsets[id] })
  }

  // 3) 按偏移读出来，需要全文过滤时在这里做
  const q = String(o.q || '').toLowerCase()
  const out = []
  for (const c of picked) {
    if (c.off === undefined) continue
    const line = readAt(roundsFile(c.m), c.off)
    if (!line) continue
    let row
    try { row = JSON.parse(line) } catch { continue }
    if (q && !(`${row.question} ${row.answer} ${(row.nodes || []).join(' ')}`.toLowerCase().includes(q))) continue
    out.push(row)
  }
  out.sort((a, b) => (b.at || 0) - (a.at || 0))
  return out.slice(0, limit)
}

/** 某个人的全部轮次（跨会话、跨月）—— 跨会话回收要用 */
export function roundsOf(userId, { limit = 200, from, to } = {}) {
  return searchArchive({ userId: String(userId || ''), limit, from, to })
}

export function stats() {
  const months = listMonths()
  let rounds = 0
  let bytes = 0
  for (const m of months) {
    rounds += loadIndex(m).rounds || 0
    try { bytes += statSync(roundsFile(m)).size } catch {}
  }
  return {
    months: months.length,
    rounds,
    bytes,
    size: bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`,
    tags: listTags().length,
    days: listDays().length,
  }
}

/** 换机器人时清空（和记忆同一个理由：上一台机器人的对话不能留给下一台） */
export function clearAll() {
  idxCache.clear()
  try { rmSync(DIR, { recursive: true, force: true }) } catch {}
  ensureDir(DIR)
  writeJson(TAGS, { tags: {} })
}
