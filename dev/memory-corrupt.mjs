// 记忆文件损坏时的行为：绝不静默覆盖。
//
// 老代码：readJson 把 JSON.parse 失败 catch 成「空分片」，接着 saveShard 无条件
// 整份写回 —— 一份损坏的分片在下一次写入时就被清空覆盖，记忆永久消失，且全程无日志。
// 新代码：损坏文件原样改名备份（.corrupt-<时间戳>），登记进 takeCorruptions()，
// 调用方能拿到「确实出过事」的证据。
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const HOME = mkdtempSync(join(tmpdir(), 'wecom-corrupt-'))
process.env.DSH_HOME = HOME

const m = await import('../src/memory/store.js')
const DATA = join(HOME, 'plugins-data', 'wecom-bot')
const DIR = join(DATA, 'memory')
const PEOPLE = join(DIR, 'people')

let pass = 0
let fail = 0
function check(name, ok, detail) {
  if (ok) { pass += 1; console.log('  ✅', name) }
  else { fail += 1; console.log('  ❌', name, detail === undefined ? '' : `→ ${detail}`) }
}

const { createHash } = await import('node:crypto')
function safeName(id) {
  const raw = String(id || '')
  const item = raw.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64) || '_'
  return `${item}-${createHash('sha1').update(raw).digest('hex').slice(0, 6)}`
}

mkdirSync(PEOPLE, { recursive: true })
const UID = 'corrupt-user'
const FILE = join(PEOPLE, safeName(UID) + '.json')

console.log('[1] 一个坏掉的人员分片')
writeFileSync(FILE, '{"items":[{"id":"a","text":"半截', 'utf8')
m.reload()

const added = m.add({ text: '损坏之后写一条新记忆', scope: 'person', type: 'fact', about: UID, importance: 0.9 })
check('add 不抛错（还能继续用）', Boolean(added && added.id))

const names = readdirSync(PEOPLE)
const bak = names.find((n) => n.includes('.corrupt-'))
check('坏文件被改名备份了，没有消失', Boolean(bak), names.join(','))
if (bak) {
  const raw = readFileSync(join(PEOPLE, bak), 'utf8')
  check('备份是原样字节（内容没被动过）', raw.startsWith('{"items":[{"id":"a","text":"半截'))
}

const notes = m.takeCorruptions()
check('损坏被登记下来了（不静默）', notes.length > 0, JSON.stringify(notes))
check('取走之后就清空了', m.takeCorruptions().length === 0)

console.log('[2] 新写入能正常落盘')
const snap = m.snapshot()
check('新记忆在 snapshot 里', snap.items.some((x) => x.text.includes('损坏之后写一条新记忆')))

console.log('[3] 老版单文件坏了：只备份，不删除')
const LEGACY = join(DATA, 'memory.json')
writeFileSync(LEGACY, '{this is not json', 'utf8')
m.reload()
const dataNames = readdirSync(DATA)
check('老文件被备份而不是被 rm', dataNames.some((n) => n.startsWith('memory.json.corrupt-')), dataNames.join(','))
check('老文件本体已经不在原位置（已改名）', !existsSync(LEGACY))

console.log(`\n${fail === 0 ? '✅' : '❌'} 损坏处理：${pass} 通过 ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
