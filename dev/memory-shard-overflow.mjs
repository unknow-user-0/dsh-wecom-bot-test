// 分片溢出后「活记忆被自己归档光」的回归测试。
//
// 这个 bug 只在单片累计到 3000 条以上才触发：archiveStale 用 d.items.length
// 算 surplus，而归档只打 archivedAt 不删条目 → surplus 恒为「总条数-2700」且
// 越来越大 → 每次 add 把当时所有活记忆（含刚写那条）一起归档 → 召回永久为空。
// 测试直接把磁盘上的分片灌到 3000 条，再走一次正常 add，验召回还能不能拿到东西。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const HOME = mkdtempSync(join(tmpdir(), 'wecom-shard-'))
process.env.DSH_HOME = HOME

const m = await import('../src/memory/store.js')
const DIR = join(HOME, 'plugins-data', 'wecom-bot', 'memory')
const PEOPLE = join(DIR, 'people')

let pass = 0
let fail = 0
function check(name, ok, detail) {
  if (ok) { pass += 1; console.log('  ✅', name) }
  else { fail += 1; console.log('  ❌', name, detail === undefined ? '' : `→ ${detail}`) }
}

const UID = 'shard-user'

const { createHash } = await import('node:crypto')
function safeName2(id) {
  const raw = String(id || '')
  const clean = raw.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64) || '_'
  return `${clean}-${createHash('sha1').update(raw).digest('hex').slice(0, 6)}`
}

const FILE = join(PEOPLE, safeName2(UID) + '.json')

/** 造一条「活着但很老、很重要度低」的记忆，正好是 archiveStale 优先挑的那批 */
function seed(i) {
  return {
    id: 'old-' + i,
    text: `第 ${i} 条测试记忆，内容各不相同免得被去重吃掉`,
    scope: 'person',
    type: 'fact',
    about: UID,
    aboutName: '',
    chatId: '',
    participants: [],
    importance: 0.1,
    expiresAt: 0,
    at: Date.now() - 400 * 24 * 3600 * 1000,
    hits: 0,
    source: 'test',
  }
}

mkdirSync(PEOPLE, { recursive: true })
const items = []
for (let i = 0; i < 3000; i += 1) items.push(seed(i))
writeFileSync(FILE, JSON.stringify({ key: 'people/' + safeName2(UID), items, recallLog: [] }), 'utf8')

console.log('[1] 分片灌满 3000 条后写一条新的')
const fresh = m.add({ text: '这是刚写进来的新记忆：他对花生过敏', scope: 'person', type: 'fact', about: UID, importance: 0.9 })
check('add 返回了新条目', Boolean(fresh && fresh.id))

check('分片文件还在磁盘上', existsSync(FILE))

// 直接从磁盘数活着的条数（不靠 store 的 alive()，那样自证不了）
let aliveCount = -1
let totalCount = -1
try {
  const d = JSON.parse(readFileSync(FILE, 'utf8'))
  totalCount = d.items.length
  aliveCount = d.items.filter((x) => !x.archivedAt).length
} catch (error) {
  check('分片能读回来', false, error.message)
}
check('活记忆没有被一次清空（这是本 bug 的核心）', aliveCount > 0, `alive=${aliveCount} total=${totalCount}`)
check('活记忆数量不超过 SHARD_TRIM（2700）', aliveCount <= 2700, `alive=${aliveCount}`)
check('刚写进来的那条还活着', (() => {
  try {
    const d = JSON.parse(readFileSync(FILE, 'utf8'))
    const hit = d.items.find((x) => x.id === fresh.id)
    return Boolean(hit && !hit.archivedAt)
  } catch { return false }
})())

console.log('[2] 连续写入后活记忆不会越写越少（老代码会一路掉到 0）')
// 老算法：surplus = 总条数-2700，而总条数只增不减，所以每写一条要多归档一条，
// 活记忆近似 2700 - k(k+1)/2 掉下去，写 80 条左右就归零。新算法活记忆钉在 2700。
for (let i = 0; i < 80; i += 1) {
  m.add({ text: `连续写入第 ${i} 条，内容互不相同`, scope: 'person', type: 'fact', about: UID, importance: 0.9 })
}
let aliveAfter = -1
let totalAfter = -1
try {
  const d = JSON.parse(readFileSync(FILE, 'utf8'))
  totalAfter = d.items.length
  aliveAfter = d.items.filter((x) => !x.archivedAt).length
} catch (error) {
  check('分片能读回来', false, error.message)
}
check('写完 80 条还有大量活记忆', aliveAfter > 2000, `alive=${aliveAfter} total=${totalAfter}`)
check('活记忆没有被越写越少地吃掉', aliveAfter >= 2000, `alive=${aliveAfter}`)

console.log('[3] 召回还能拿到东西')
const got = m.recall('花生过敏', { about: UID, limit: 5 })
check('recall 返回了结果', Array.isArray(got) && got.length > 0, `got=${got?.length}`)

console.log('[4] 条目总量有上限，不会无限增长')
// 再灌 4000 条已归档的垃圾，触发 dropArchivedOverflow
try {
  const d = JSON.parse(readFileSync(FILE, 'utf8'))
  for (let i = 0; i < 4000; i += 1) {
    d.items.push({ ...seed(9000 + i), id: 'dead-' + i, archivedAt: Date.now() - 1000 })
  }
  writeFileSync(FILE, JSON.stringify(d), 'utf8')
} catch {}
m.add({ text: '再写一条，触发溢出清理', scope: 'person', type: 'fact', about: UID, importance: 0.9 })
let afterTotal = -1
try {
  afterTotal = JSON.parse(readFileSync(FILE, 'utf8')).items.length
} catch {}
check('归档垃圾被真删掉了，总条数回到上限内', afterTotal > 0 && afterTotal <= 6000, `total=${afterTotal}`)

console.log(`\n${fail === 0 ? '✅' : '❌'} 分片溢出：${pass} 通过 ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
