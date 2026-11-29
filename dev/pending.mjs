// 待加名单：陌生人来了被拦下时记一笔，管理员点一下就放行。
//
// 这块风险不在「加白名单」，在于它的三条纪律（见 src/chat/pending.js 头注释）：
//   1. 只记被拦下的 —— 不然名单很快堆满熟人，该关注的陌生人反而淹了；
//   2. 不碰配置文件 —— 每条陌生人消息都写 config.json 太贵；
//   3. 只读不改权限 —— 记下来 ≠ 放行，权限必须由管理员的点击决定。
// 第 3 条是安全边界，下面单开一组钉死。
//
// 跑：node dev/pending.mjs

// 数据目录隔离：pending.js 的 DATA_DIR 在模块加载时就算出来了，
// 必须在 import 之前设。不隔离的话这个测试会往真实用户的待加名单里写。
import { mkdtempSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
const HOME = mkdtempSync(join(tmpdir(), 'wecom-pending-'))
process.env.DSH_HOME = HOME

const pending = await import('../src/chat/pending.js')

let pass = 0
let fail = 0
const ok = (name, cond, detail) => {
  if (cond) { pass += 1; console.log('  ✅', name) }
  else { fail += 1; console.log('  ❌', name, detail === undefined ? '' : `→ ${detail}`) }
}

console.log('\n① 记下来')
ok('记一个人', Boolean(pending.recordPending({ kind: 'user', id: 'u_a', name: '甲' })))
let list = pending.listPending()
ok('名单里有这条', list.some((x) => x.kind === 'user' && x.id === 'u_a'))
ok('名字存住了', list.find((x) => x.id === 'u_a')?.name === '甲')
ok('次数从 1 开始', list.find((x) => x.id === 'u_a')?.count === 1)
ok('没有 id 就不记', pending.recordPending({ kind: 'user', id: '  ' }) === null)
ok('id 全空格也不记', pending.listPending().length === 1)

console.log('\n② 同一个人反复来，只留一条，次数往上加')
pending.recordPending({ kind: 'user', id: 'u_a', name: '甲' })
pending.recordPending({ kind: 'user', id: 'u_a', name: '甲（改名了）' })
list = pending.listPending()
const a = list.find((x) => x.id === 'u_a')
ok('还是只有一条', list.filter((x) => x.id === 'u_a').length === 1)
ok('次数累加', a?.count === 3, a?.count)
ok('名字跟着更新', a?.name === '甲（改名了）', a?.name)

console.log('\n③ 人和群分开记（同一个 id 不串）')
pending.recordPending({ kind: 'group', id: 'u_a', name: '同名群' })
list = pending.listPending()
ok('一条人一条群', list.filter((x) => x.id === 'u_a').length === 2, JSON.stringify(list.map((x) => x.kind)))
ok('按 kind 能区分开', pending.listPending().find((x) => x.kind === 'group')?.name === '同名群')

console.log('\n④ 只记 id 和名字，不存会话 id')
// 会话 id（chat_id）是这个企业现算出来的派生值（见 wecom/chatid.js），
// 记到这份文件里只会变成一份会过期的副本 —— 加白名单只要 id，够用。
pending.recordPending({ kind: 'user', id: 'u_b', name: '乙' })
const b = pending.listPending().find((x) => x.id === 'u_b')
ok('条目上没有 chatId 字段', b && !('chatId' in b), JSON.stringify(b))
ok('也没有 setPendingChatId 这个导出（故意的）', typeof pending.setPendingChatId === 'undefined')
pending.recordPending({ kind: 'user', id: 'u_b', name: '乙' })
ok('重复上报只加次数，不新增条目', pending.listPending().filter((x) => x.id === 'u_b').length === 1)

console.log('\n⑤ 落盘：写的是独立小文件，不是 config.json')
const DATA = join(HOME, 'plugins-data', 'wecom-bot')
const file = join(DATA, 'pending.json')
ok('pending.json 存在', existsSync(file), file)
ok('config.json 没被碰过', !existsSync(join(DATA, 'config.json')), '待加名单不该写配置文件')
const disk = JSON.parse(readFileSync(file, 'utf8'))
ok('文件结构是 { items: [...] }', Array.isArray(disk.items))
ok('磁盘上有 3 条', disk.items.length === 3, disk.items.length)
// 重新从磁盘读一遍，模拟进程重启 —— 内存缓存不能是唯一真相
pending.resetCache()
ok('重启后记录还在', pending.listPending().length === 3)
ok('重启后没有多出 chatId', !('chatId' in (pending.listPending().find((x) => x.id === 'u_b') || {})))

console.log('\n⑥ 放行之后从名单里消失')
ok('删掉返回 true', pending.dropPending('user', 'u_a'))
ok('删不存在的返回 false', pending.dropPending('user', 'u_a') === false)
ok('人没了', !pending.listPending().some((x) => x.kind === 'user' && x.id === 'u_a'))
ok('群那条还在（同一个 id，不同 kind）', pending.listPending().some((x) => x.kind === 'group' && x.id === 'u_a'))
ok('删完落盘了', JSON.parse(readFileSync(file, 'utf8')).items.length === 2)

console.log('\n⑦ 清空（换机器人 = 换一整套身份）')
pending.clearAll()
ok('内存清空', pending.listPending().length === 0)
ok('文件删掉了', !existsSync(file))
pending.resetCache()
ok('重新读也是空的', pending.listPending().length === 0)

console.log('\n⑧ 磁盘坏了也不能把机器人拖垮')
// 现实里这个文件可能是被别的脚本写坏的、半截的、甚至是个目录。
// 待加名单丢了不过是少个便利入口，绝不能让它把启动流程带崩。
pending.resetCache()
const { writeFileSync } = await import('node:fs')
writeFileSync(file, '{ 这不是 json', 'utf8')
ok('坏 json 不抛错', (() => { try { pending.listPending(); return true } catch { return false } })())
ok('坏 json 当成空名单', pending.listPending().length === 0)
writeFileSync(file, JSON.stringify({ items: [{ kind: 'user', id: 'u_ok' }, { 没有字段: true }, null, 'str'] }), 'utf8')
pending.resetCache()
const cleaned = pending.listPending()
ok('结构不对的条目被丢掉', cleaned.length === 1 && cleaned[0].id === 'u_ok', JSON.stringify(cleaned))
ok('count 缺失自动补 1', cleaned[0]?.count === 1)

console.log('\n⑨ 安全边界：记忆本身绝不等于放行')
// 这一组是回归防线。将来谁要是「顺手」在 recordPending 里把人也加进
// cfg.allow，管理员会以为只有点过「放行」的人才进得来，实际全进了。
const { readFileSync: readSrc } = await import('node:fs')
const src = readSrc(new URL('../src/chat/pending.js', import.meta.url), 'utf8')
const code = src.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')
ok('pending.js 不引用 config.js 的 allow', !/allow\s*\.\s*(users|groups)/.test(code))
ok('pending.js 没引入 setConfig / saveConfig', !/\b(setConfig|saveConfig|loadConfig)\b/.test(code))
ok('pending.js 没有调用 checkAccess', !/\bcheckAccess\b/.test(code))

console.log(`\n${fail ? '❌' : '✅'} ${pass} 项通过${fail ? `，${fail} 项失败` : ''}\n`)
process.exit(fail ? 1 : 0)
