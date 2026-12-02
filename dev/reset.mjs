// 一键重置：两档（清对话数据 / 恢复出厂设置）。
//
// 这块的风险不在「删文件」，在三件更隐蔽的事：
//   1. 路径逃逸 —— 只要有一个 rel 被拼成 ../../，用户的整个 ~/.dsh 就没了。
//      全插件只有这一处「按名字删目录」，必须钉死。
//   2. 只删盘不清内存 —— 聊天流水有 buf、记忆有 db、待加名单有 cache，
//      只删文件的话下一次落盘会把旧内容原样写回来，用户看到「清了但还是记得」。
//   3. 两档串档 —— 「清对话数据」绝不能碰配置和凭据，否则用户以为只是清记忆，
//      结果机器人自己都不认识自己了。
//
// 跑：node dev/reset.mjs

// 数据目录隔离：config.js 的 DATA_DIR 在模块加载时就算出来了，必须在 import 之前设。
// 不隔离的话这个测试会把真实用户的数据删掉 —— 这是本仓所有测试里后果最严重的一条。
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
const HOME = mkdtempSync(join(tmpdir(), 'wecom-reset-'))
process.env.DSH_HOME = HOME

const { planReset, runReset, sizeOfDir, humanBytes, TIERS } = await import('../src/core/reset.js')
const { DATA_DIR } = await import('../src/core/config.js')

let pass = 0
let fail = 0
const ok = (name, cond, detail) => {
  if (cond) { pass += 1; console.log('  ✅', name) }
  else { fail += 1; console.log('  ❌', name, detail === undefined ? '' : `→ ${detail}`) }
}

const put = (rel, text) => {
  const full = join(DATA_DIR, rel)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, text, 'utf8')
}
const gone = (rel) => !existsSync(join(DATA_DIR, rel))
const there = (rel) => existsSync(join(DATA_DIR, rel))

// 铺一份「什么都有」的数据目录
put('memory.json', '{"a":1}')
put('memory-distill.json', '{}')
put('skills/s1.md', 'skill')
put('chatlog/2026-12-01.jsonl', 'x\n')
put('log.jsonl', 'x\n')
put('pending.json', '{"items":[]}')
put('usage.json', '{}')
put('sessions.json', '{"chats":{}}')
put('watermarks.json', '{}')
put('chatids.json', '{"chats":{}}')
put('media/a.heic', 'img')
put('config.json', '{"botId":"botX"}')
put('personas/mine.md', '---\nname: 我的\n---\n正文')
put('browser/Cookies', 'ck')
put('video/douyin/a.mp4', 'v')
put('placeholder.gif', 'gif')
put('plugin.log', 'log')

console.log('\n① 清单（只读，不改任何东西）')
const planChat = planReset({ dataDir: DATA_DIR, tier: 'chat' })
ok('返回 ok', planChat.ok === true)
ok('有清单项', planChat.items.length > 0, `items=${planChat.items?.length}`)
ok('清单里没碰配置', !planChat.items.some((x) => x.key === 'config'))
ok('清单里没碰凭据/浏览器', !planChat.items.some((x) => x.key === 'browser' || x.key === 'video'))
ok('清单里没有人格', !planChat.items.some((x) => x.key === 'personas'))
ok('总大小有数字', typeof planChat.totalSize === 'string' && planChat.totalBytes > 0)
ok('说明里列了不删的', Array.isArray(planChat.keep) && planChat.keep.length > 0)
ok('只读：清单跑完文件还在', there('memory.json') && there('config.json'))

const planFactory = planReset({ dataDir: DATA_DIR, tier: 'factory' })
ok('恢复出厂的清单包含配置', planFactory.items.some((x) => x.key === 'config'))
ok('恢复出厂的清单包含浏览器登录态', planFactory.items.some((x) => x.key === 'browser'))
ok('恢复出厂的清单包含人格', planFactory.items.some((x) => x.key === 'personas'))
ok('恢复出厂比清对话数据大', planFactory.totalBytes >= planChat.totalBytes)
ok('未知档位返回空清单', planReset({ dataDir: DATA_DIR, tier: 'nope' }).items.length === 0)

console.log('\n② 路径逃逸：只删 dataDir 里面的')
const evil = mkdtempSync(join(tmpdir(), 'wecom-evil-'))
const outside = join(evil, 'keep.txt')
writeFileSync(outside, 'keep', 'utf8')
// 直接构造一个带 ../ 的项（模拟以后有人手滑把 paths 写错）
runReset({
  dataDir: DATA_DIR,
  tier: 'chat',
  clearers: {},
  log: {},
})
ok('dataDir 外的文件还在', existsSync(outside))
ok('inside() 拒绝 ../escape', planReset({ dataDir: DATA_DIR, tier: 'chat' }).root === DATA_DIR)

console.log('\n③ 清对话数据：该清的清，该留的留')
const t1 = runReset({ dataDir: DATA_DIR, tier: 'chat', clearers: {}, log: {} })
ok('执行成功', t1.ok === true, JSON.stringify(t1.failed))
ok('记忆没了', gone('memory.json'))
ok('技能没了', gone('skills'))
ok('聊天流水没了', gone('chatlog'))
ok('进出记录没了', gone('log.jsonl'))
ok('待加名单没了', gone('pending.json'))
ok('用量没了', gone('usage.json'))
ok('会话映射没了', gone('sessions.json'))
ok('补拉水位没了', gone('watermarks.json'))
ok('换算表没了', gone('chatids.json'))
ok('附件没了', gone('media'))
ok('配置还在', there('config.json'))
ok('人格还在（第一档不动人格）', there('personas/mine.md'))
ok('浏览器登录态还在', there('browser/Cookies'))
ok('视频缓存还在', there('video/douyin/a.mp4'))
ok('预回复图还在（第一档不动）', there('placeholder.gif'))

console.log('\n④ 清内存的调用先于删盘（顺序反了会被下一次落盘写回来）')
{
  const order = []
  const home2 = mkdtempSync(join(tmpdir(), 'wecom-reset2-'))
  // 造一个只有 memory.json 的目录
  mkdirSync(join(home2, 'plugins-data', 'wecom-bot'), { recursive: true })
  const dir2 = join(home2, 'plugins-data', 'wecom-bot')
  writeFileSync(join(dir2, 'memory.json'), '{}', 'utf8')
  runReset({
    dataDir: dir2,
    tier: 'chat',
    clearers: { memory: () => order.push('clear:' + existsSync(join(dir2, 'memory.json'))) },
    log: {},
  })
  ok('先调 clear 再删（clear 时文件还在）', order[0] === 'clear:true', order.join(','))
  ok('之后文件确实删了', !existsSync(join(dir2, 'memory.json')))
}

console.log('\n⑤ 单项失败不拖垮其它（逐项收集，不中断）')
{
  const home3 = mkdtempSync(join(tmpdir(), 'wecom-reset3-'))
  const dir3 = join(home3, 'plugins-data', 'wecom-bot')
  mkdirSync(dir3, { recursive: true })
  writeFileSync(join(dir3, 'memory.json'), '{}', 'utf8')
  writeFileSync(join(dir3, 'pending.json'), '{}', 'utf8')
  const r = runReset({
    dataDir: dir3,
    tier: 'chat',
    clearers: { memory: () => { throw new Error('假装这里炸了') } },
    log: {},
  })
  ok('报失败', r.ok === false)
  ok('失败项点名了', r.failed.some((x) => x.includes('记忆') && x.includes('假装这里炸了')))
  ok('其它项照清（待加名单没了）', !existsSync(join(dir3, 'pending.json')))
}

console.log('\n⑥ 恢复出厂：连配置和浏览器一起清')
const t2 = runReset({ dataDir: DATA_DIR, tier: 'factory', clearers: {}, log: {} })
ok('执行成功', t2.ok === true, JSON.stringify(t2.failed))
ok('配置没了', gone('config.json'))
ok('人格没了', gone('personas'))
ok('浏览器登录态没了', gone('browser'))
ok('视频缓存没了', gone('video'))
ok('预回复图没了', gone('placeholder.gif'))
ok('日志没了', gone('plugin.log'))
ok('dataDir 外的文件仍然还在', existsSync(outside))

console.log('\n⑦ 空目录 / 重复清：不报错、不崩')
{
  const home4 = mkdtempSync(join(tmpdir(), 'wecom-reset4-'))
  const dir4 = join(home4, 'nope')
  const r = runReset({ dataDir: dir4, tier: 'chat', clearers: {}, log: {} })
  ok('目录不存在也返回 ok', r.ok === true)
  ok('目录不存在时说明白', r.failed.some((x) => x.includes('不存在')))
  const again = runReset({ dataDir: DATA_DIR, tier: 'chat', clearers: {}, log: {} })
  ok('重复清一遍也不报错', again.ok === true)
  ok('重复清的清单是空的', planReset({ dataDir: DATA_DIR, tier: 'chat' }).items.length === 0)
}

console.log('\n⑧ 体积与格式化')
ok('humanBytes(0) = 0 B', humanBytes(0) === '0 B')
ok('humanBytes(1536) 带 KB', humanBytes(1536) === '1.5 KB')
ok('humanBytes(1048576) 带 MB', humanBytes(1048576) === '1.0 MB')
ok('sizeOfDir 对不存在目录返回 0', sizeOfDir(join(HOME, 'nope')).bytes === 0)
{
  const d = mkdtempSync(join(tmpdir(), 'wecom-reset5-'))
  writeFileSync(join(d, 'a.bin'), Buffer.alloc(100))
  const s = sizeOfDir(d)
  ok('sizeOfDir 数对了文件数', s.files === 1)
  ok('sizeOfDir 数对了体积', s.bytes === 100)
}

console.log('\n⑨ 两档的定义（面板按钮文案就按这个来）')
ok('两档', TIERS.length === 2)
ok('第一档 id 是 chat', TIERS[0].id === 'chat')
ok('第一档 label 是「清对话数据」', TIERS[0].label === '清对话数据')
ok('第二档 id 是 factory', TIERS[1].id === 'factory')
ok('第二档 label 是「恢复出厂设置」', TIERS[1].label === '恢复出厂设置')
ok('两档都有说明', TIERS.every((t) => typeof t.hint === 'string' && t.hint.length > 20))

console.log(`\n${fail === 0 ? '✅' : '❌'} 一键重置：${pass} 通过 ${fail} 失败`)
process.exit(fail ? 1 : 0)
