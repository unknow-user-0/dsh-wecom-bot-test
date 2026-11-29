// 待加名单：谁来找过机器人、但还没进白名单。
//
// 为什么要有这个东西：白名单模式下一个陌生人给机器人发消息，只会收到
// 「我还没被允许跟你聊天，你的 ID 是 xxx」。然后他得把这一长串复制下来、
// 发给管理员，管理员再贴进面板 —— 两个人的手动操作，就为了填一个 id。
// 而机器人那一刻其实什么都知道：谁、什么时候、叫什么（会话列表里有名字）。
//
// 所以这里把「见过但没放行」的人/群记下来，管理员在面板上点一下就能加。
//
// 三条纪律：
//   1. **只记被拦下的**。放行的人不需要出现在待加名单里，否则名单很快就是
//      熟人的堆，真正该关注的新人反而淹了。
//   2. **不碰配置文件**。每条陌生人消息都会写一次，写 config.json 太贵
//      （那是个会被频繁读的结构，且面板每次保存都整份重写）。单独放一个
//      小文件，跟 sessions.json 一个量级。
//   3. **只读不改权限**。这份名单纯展示，加不加白名单由管理员的点击决定。
//      绝不能出现「机器人自己把陌生人加进来了」。

import { join } from 'node:path'
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, unlinkSync } from 'node:fs'
import { DATA_DIR } from '../core/config.js'

const FILE = join(DATA_DIR, 'pending.json')

/** 名单上限：再多也翻不完，超了就丢最久没露面的 */
const MAX_ITEMS = 200
/** 超过这个时间没再来就从名单里消失（一个月没见过的人，大概率不需要了） */
const TTL_MS = 30 * 24 * 60 * 60 * 1000

let cache = null

function ensureDir() {
  try { if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true }) } catch {}
}

function keyOf(kind, id) {
  return `${kind}:${id}`
}

function load() {
  if (cache) return cache
  let raw = null
  try {
    if (existsSync(FILE)) raw = JSON.parse(readFileSync(FILE, 'utf8'))
  } catch { raw = null }
  const items = Array.isArray(raw?.items) ? raw.items : []
  cache = items
    .filter((it) => it && it.kind && it.id)
    .map((it) => ({
      kind: it.kind === 'group' ? 'group' : 'user',
      id: String(it.id),
      name: String(it.name || ''),
      // 没有 lastSeen 的条目（别人手写的、或将来某版忘了写）不能当成
      // 「一个月没来过」直接丢掉 —— 那是把用户可能还要的东西抹了。
      // 当成刚见过，下次落盘就把时间补上了。
      lastSeen: Number(it.lastSeen) || Date.now(),
      count: Number(it.count) || 1,
    }))
  return cache
}

function persist(items) {
  ensureDir()
  const tmp = `${FILE}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify({ items }, null, 2), 'utf8')
    renameSync(tmp, FILE)
  } catch {
    // 落盘失败不影响主流程：这只是个便利功能，写不进去就算了
  }
}

/** 丢掉过期项 + 超上限时留最新的那些 */
function prune(items) {
  const now = Date.now()
  const alive = items.filter((it) => it.lastSeen && now - it.lastSeen < TTL_MS)
  if (alive.length <= MAX_ITEMS) return alive
  return alive.sort((a, b) => b.lastSeen - a.lastSeen).slice(0, MAX_ITEMS)
}

/**
 * 记一条「这个人/这个群来过，但没放行」。
 *
 * @param {{ kind: 'user'|'group', id: string, name?: string }} entry
 *   只记 id 和名字。**故意不记 chatId**：单聊的会话 id 是要靠时间锚定现算的
 *   （见 wecom/chatid.js），记在这儿等于把一份会过期的缓存抄到另一个文件，
 *   还可能和真正发的时候算出来的不一致。加白名单只要 id，够用了。
 */
export function recordPending(entry) {
  const kind = entry?.kind === 'group' ? 'group' : 'user'
  const id = String(entry?.id || '').trim()
  if (!id) return null
  const items = load()
  const k = keyOf(kind, id)
  const hit = items.find((it) => keyOf(it.kind, it.id) === k)
  const now = Date.now()
  if (hit) {
    hit.lastSeen = now
    hit.count += 1
    if (entry.name) hit.name = String(entry.name).trim()
  } else {
    items.push({
      kind,
      id,
      name: String(entry.name || '').trim(),
      lastSeen: now,
      count: 1,
    })
  }
  const kept = prune(items)
  cache = kept
  persist(kept)
  return hit || items[items.length - 1] || null
}

/** 待加名单，最近露面的在前 */
export function listPending() {
  return prune(load())
    .slice()
    .sort((a, b) => b.lastSeen - a.lastSeen)
}

/** 加进白名单之后把这条从待加名单里拿掉 */
export function dropPending(kind, id) {
  const items = load()
  const k = keyOf(kind, id)
  const next = items.filter((it) => keyOf(it.kind, it.id) !== k)
  if (next.length === items.length) return false
  cache = next
  persist(next)
  return true
}

/** 换了机器人等于换一整套身份，待加名单跟着清（见 core/identity.js） */
export function clearAll() {
  cache = []
  try { if (existsSync(FILE)) unlinkSync(FILE) } catch {}
}

/** 测试用：把内存缓存丢掉，强制下次从磁盘读 */
export function resetCache() {
  cache = null
}
