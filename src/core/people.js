// 人：一个真人 ↔ 多个渠道账号。
//
// 为什么需要这一层：
//   记忆现在按 `about = 渠道 userid` 存（企微里就是 woXXX / 明文 UserID）。
//   这在单渠道下完全够用 —— 私聊和群聊同一个 userid，天生就是同一个人。
//   但多接入一个渠道（QQ、Telegram、以后自己的 App）之后，同一个人在新渠道
//   有另一个 id，记忆就断成两半：企微里记的「他胃不好」，QQ 上的他问起来
//   召不到，因为那是两条不同的 about。
//
// 做法（老大问的「记忆包单独 id 绑定聊天渠道 id 可行吗」）：
//   记忆包本身不动 —— 仍然按渠道 userid 分文件存，一条也不迁移。
//   另立一张人事表：personId ↔ [{channel, userId}]。
//   召回某个人的记忆时，把他名下所有渠道 id 一起拿去查（store.recall 的
//   aboutList 本来就支持多个），于是企微记的事在 QQ 上照样想得起来。
//
// 为什么不让记忆直接按 personId 存：
//   那要迁移所有老数据、要处理「同一个人的两个渠道 id 都记过同一件事」的合并、
//   还要在 store 里多一层反查。收益只是「文件名好看」，风险却是把用户的旧记忆
//   搬坏。渠道 id 是稳定的（换渠道才有新 id），personId 是派生的 ——
//   派生值当键，一改就全断。
//
// 第一版只有企微一个渠道，所以这里主要做的是「结构就位 + 手动绑定」：
//   面板上能把两个人绑成一个人（比如员工换了企微账号），
//   以及为将来别的渠道留好 `personOf(channel, userId)` 这个唯一入口。

import { join } from 'node:path'
import { readFileSync, writeFileSync, existsSync, renameSync, mkdirSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { DATA_DIR } from './config.js'

const FILE = join(DATA_DIR, 'people.json')
/** 最多记多少人，防止一台机器被人海灌爆 */
const MAX_PEOPLE = 5000

let cache = null

function load() {
  if (cache) return cache
  try {
    if (existsSync(FILE)) {
      const d = JSON.parse(readFileSync(FILE, 'utf8'))
      if (d && typeof d === 'object' && d.people && typeof d.people === 'object') {
        cache = { people: d.people, byChannel: d.byChannel && typeof d.byChannel === 'object' ? d.byChannel : {} }
        return cache
      }
    }
  } catch {}
  cache = { people: {}, byChannel: {} }
  return cache
}

function save() {
  const db = load()
  const tmp = `${FILE}.tmp`
  try {
    if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true })
    writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8')
    renameSync(tmp, FILE)
  } catch {
    // 落盘失败不影响主流程：这只是张映射表，写不进去这一轮照常聊
  }
}

/** 渠道账号的键：`channel:userId`（两个渠道的 userid 撞了也不会混） */
export function channelKey(channel, userId) {
  return `${String(channel || 'wecom').trim()}:${String(userId || '').trim()}`
}

/** 由渠道账号派生一个稳定的 personId —— 同一个人重新加回来还是同一个 */
function deriveId(channel, userId) {
  return 'p' + createHash('sha1').update(channelKey(channel, userId)).digest('hex').slice(0, 12)
}

/**
 * 查（或新建）这个渠道账号属于谁。
 *
 * 新账号自动建一个人 —— 不建的话每次消息都要判断「要不要建」，
 * 而绝大多数人本来就是一个渠道一个人，自动建最省事。
 */
export function personOf(channel, userId, name = '') {
  const ch = String(channel || 'wecom').trim()
  const uid = String(userId || '').trim()
  if (!uid) return ''
  const db = load()
  const key = channelKey(ch, uid)
  let pid = db.byChannel[key]
  if (pid && db.people[pid]) {
    // 顺手更新显示名（人改名了，面板上要跟着变）
    if (name) {
      const acct = (db.people[pid].accounts || []).find((a) => a.channel === ch && a.userId === uid)
      if (acct && acct.name !== name) { acct.name = name; save() }
    }
    return pid
  }

  pid = deriveId(ch, uid)
  // sha 撞了（几乎不可能）或 id 已被别人占了：加后缀
  let n = 0
  while (db.people[pid] && !(db.people[pid].accounts || []).some((a) => a.channel === ch && a.userId === uid)) {
    n += 1
    pid = deriveId(ch, uid) + '-' + n
  }
  if (!db.people[pid]) {
    if (Object.keys(db.people).length >= MAX_PEOPLE) return ''  // 满了就不再建
    db.people[pid] = {
      id: pid,
      name: String(name || '').trim() || uid,
      accounts: [{ channel: ch, userId: uid, name: String(name || '').trim(), at: Date.now() }],
      at: Date.now(),
    }
  }
  db.byChannel[key] = pid
  save()
  return pid
}

/** 这个人名下所有渠道账号 */
export function accountsOf(personId) {
  const db = load()
  const p = db.people[String(personId || '')]
  return p ? (p.accounts || []).slice() : []
}

/**
 * 这个人名下所有渠道 userid —— 召回记忆时要拿这一串去查。
 * 只给 id 不给 channel：记忆的 about 存的就是裸 userid。
 */
export function userIdsOf(personId) {
  return [...new Set(accountsOf(personId).map((a) => String(a.userId || '')).filter(Boolean))]
}

export function listPeople(q = '') {
  const db = load()
  const kw = String(q || '').trim().toLowerCase()
  const rows = Object.values(db.people).map((p) => ({
    id: p.id,
    name: p.name,
    accounts: (p.accounts || []).length,
    channels: [...new Set((p.accounts || []).map((a) => a.channel))],
    // 面板要能逐个解绑，所以把账号本身也带出去 —— 只给个数量的话，
    // 界面上根本没法指名道姓地撤掉某一个号。
    list: (p.accounts || []).map((a) => ({ channel: a.channel, userId: a.userId, name: a.name || '' })),
    at: p.at,
  }))
  if (!kw) return rows.sort((a, b) => (b.at || 0) - (a.at || 0))
  return rows.filter((p) => `${p.name} ${p.channels.join(' ')}`.toLowerCase().includes(kw))
}

/**
 * 把两个渠道账号绑成同一个人（A 并进 B）。
 *
 * 场景：员工换了企微账号，或者同一个人的 QQ 和企微要合成一个人。
 * 原则是「全部并进 B、不留半个人」：A 的账号搬过去、A 这个人删掉、
 * 指向 A 的索引全部改指 B。留下空壳 A 会让老记忆永远召不回来。
 */
export function bindPersona({ channel: chA, userId: uidA }, { channel: chB, userId: uidB }) {
  const pidA = personOf(chA, uidA)
  const pidB = personOf(chB, uidB)
  if (!pidA || !pidB) return { ok: false, message: '这两个账号有一个是空的' }
  if (pidA === pidB) return { ok: false, message: '本来就是同一个人' }

  const db = load()
  const a = db.people[pidA]
  const b = db.people[pidB]
  if (!a || !b) return { ok: false, message: '找不到人' }

  // 账号搬家：撞了就跳过（同一个渠道同一个 userid 不可能属于两个人）
  for (const acct of a.accounts || []) {
    const dup = (b.accounts || []).some((x) => x.channel === acct.channel && x.userId === acct.userId)
    if (!dup) b.accounts.push(acct)
    db.byChannel[channelKey(acct.channel, acct.userId)] = pidB
  }
  b.at = Math.min(a.at || Date.now(), b.at || Date.now())
  // 名字：B 没名字就用 A 的
  if (!b.name && a.name) b.name = a.name
  delete db.people[pidA]
  save()
  return { ok: true, personId: pidB, merged: (a.accounts || []).length }
}

/** 把一个渠道账号从某人名下摘掉（绑错了要能撤） */
export function unbind({ channel, userId }) {
  const db = load()
  const key = channelKey(channel, userId)
  const pid = db.byChannel[key]
  if (!pid || !db.people[pid]) return { ok: false, message: '没这个人' }
  const p = db.people[pid]
  p.accounts = (p.accounts || []).filter((a) => !(a.channel === String(channel).trim() && a.userId === String(userId).trim()))
  delete db.byChannel[key]
  // 一个账号都不剩了：这个人本身也该消失
  if (!p.accounts.length) delete db.people[pid]
  save()
  return { ok: true }
}

/** 换机器人时清空（和记忆同一个理由：上一台的人不能留给下一台） */
export function clearAll() {
  cache = { people: {}, byChannel: {} }
  try { rmSync(FILE, { force: true }) } catch {}
}

/** 测试用：把内存里的表丢掉重读 */
export function resetCache() {
  cache = null
}

export function stats() {
  const db = load()
  const people = Object.keys(db.people).length
  let accounts = 0
  let multi = 0
  for (const p of Object.values(db.people)) {
    const n = (p.accounts || []).length
    accounts += n
    if (n > 1) multi += 1
  }
  return { people, accounts, multi }
}
