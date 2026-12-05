// 发给「别人」：能不能发出去、会不会发错人、确认闸门拦不拦得住
//
// 用户报的问题：在 JiYou 私聊里让机器人把桌面上的周报发给另一个人（叽里呱啦），
// 机器人怎么都发不出去，最后只发出来一段文字和一个在线文档链接。
// 查下来的事实是：当时根本没有这个能力 —— 目标会话是从当前 chat 推出来的，
// 只能发给「正在跟你说话的人」，没有「发给第三个人」这条路。
//
// 这一组测的就是补上的那条路，以及它必须有的闸门：
//   ① 不填 to：行为和以前一模一样（发到当前会话，不设闸）；
//   ② 填 to：第一次一定被拦（needConfirm），必须先跟人确认；
//   ③ 确认了但人没点头：还是拦（第二把锁，防模型偷懒直接带 confirm=true）；
//   ④ 人对上号了才真发，且发到的是**那个人**，不是当前会话；
//   ⑤ 名字对不上 / 重名：不猜，返回空让人去要 userid。
//
// 为什么这么较真：文件发出去收不回来，而且它能把管理员电脑上的东西
// 递给一个根本不在这个对话里的人。发错人的代价比多发一句「发给谁」高得多。
//
// 跑法：node dev/send-other.mjs

import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// 数据目录隔离必须在任何插件模块被 import 之前设置。
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'wecom-send-other-'))

let pass = 0
let fail = 0
const ok = (cond, label, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${label}`) }
  else { fail++; console.log(`  ✗ ${label}${extra ? ` → ${extra}` : ''}`) }
}

const { buildLocalTools } = await import('../src/tools/local.js')
const people = await import('../src/core/people.js')

// 允许目录里放一个真文件，别的都不许碰。
const root = join(process.env.DSH_HOME, 'desk')
mkdirSync(root, { recursive: true })
const report = join(root, '周报.pdf')
writeFileSync(report, Buffer.from('%PDF-1.4 fake', 'utf8'))

const cfg = {
  features: { localFileAccess: 'ownerAdmin', localFileScope: 'roots' },
  localFileRoots: [root],
  admins: [{ userid: 'u-owner', role: 'owner' }],
}

// 假的 MCP：只记下「往哪个 chat_id 发了什么」。
const calls = []
const mcpFor = async () => ({
  call: async (name, args) => {
    calls.push({ name, args })
    if (name === 'media_upload') return { media_id: 'MID_fake', errcode: 0, errmsg: 'ok' }
    return { errcode: 0, errmsg: 'ok' }
  },
})

// 当前会话：主人在私聊里跟机器人说话。
const HERE = { kind: 'dm', userId: 'u-owner', chatId: 'u-owner', isAdmin: true }
let said = ''
const tools = buildLocalTools({
  getConfig: () => cfg,
  mcpFor,
  chatOfSession: () => HERE,
  lastText: () => said,
  people,
  log: { info() {}, warn() {}, debug() {}, error() {} },
})
const send = tools.find((t) => t.name === 'wecom_send_local')
const run = (args) => send.execute(args, { agent: { session: { id: 's1' } } })
const lastSend = () => calls.filter((c) => c.name === 'message_aibot_send').at(-1)

// 人员表里绑一个叫「叽里呱啦」的人 —— 这就是用户报告里那个收件人。
people.personOf('wecom', '021f179ca7b606201f35e2d5689d8f12', '叽里呱啦')

console.log('\n① 不填 to：还是发到当前会话，不设闸')
calls.length = 0
said = '把周报发我'
{
  const r = await run({ path: report })
  ok(r.ok === true, '发出去了', JSON.stringify(r).slice(0, 200))
  const s = lastSend()
  ok(s?.args?.chat_id === 'u-owner', '发到当前会话，不是别人', s?.args?.chat_id)
  ok(!r.needConfirm, '没有要求确认（对面就是正在说话的人）')
}

console.log('\n② 填 to 但没带 confirm：一定拦下来，并且说清要发给谁')
calls.length = 0
said = '把周报发给叽里呱啦'
{
  const r = await run({ path: report, to: '021f179ca7b606201f35e2d5689d8f12' })
  ok(r.ok === false, '没发', JSON.stringify(r).slice(0, 200))
  ok(r.needConfirm === true, '标了 needConfirm，模型知道要回来问')
  ok(/叽里呱啦|021f179c/.test(r.message), '说清了收件人', r.message)
  ok(/周报\.pdf/.test(r.message), '说清了发的是哪个文件', r.message)
  ok(calls.filter((c) => c.name === 'message_aibot_send').length === 0, '一个字节都没发出去')
}

console.log('\n③ 带了 confirm 但人没点头：第二把锁照样拦')
calls.length = 0
said = '把周报发给叽里呱啦'
{
  const r = await run({ path: report, to: '021f179ca7b606201f35e2d5689d8f12', confirm: true })
  ok(r.ok === false, '还是没发（原话是指令不是确认）', JSON.stringify(r).slice(0, 200))
  ok(r.needConfirm === true, '仍然要求确认')
  ok(calls.filter((c) => c.name === 'message_aibot_send').length === 0, '仍然一个字节都没发')
}

console.log('\n④ 人真的点头了：发出去，且发到的是那个人')
calls.length = 0
said = '对，发吧'
{
  const r = await run({ path: report, to: '021f179ca7b606201f35e2d5689d8f12', confirm: true })
  ok(r.ok === true, '发出去了', JSON.stringify(r).slice(0, 200))
  const s = lastSend()
  ok(s?.args?.chat_id === '021f179ca7b606201f35e2d5689d8f12', '发给了那个人', s?.args?.chat_id)
  ok(s?.args?.chat_id !== HERE.chatId, '不是发回当前会话')
  ok(/叽里呱啦|会话/.test(r.message), '回执里说了发到哪儿', r.message)
}

console.log('\n⑤ 用名字也能发（人员表里绑过的）')
calls.length = 0
said = '可以'
{
  const r = await run({ path: report, to: '叽里呱啦', confirm: true })
  ok(r.ok === true, '按名字也发出去了', JSON.stringify(r).slice(0, 200))
  ok(lastSend()?.args?.chat_id === '021f179ca7b606201f35e2d5689d8f12', '名字翻成了正确的 userid')
}

console.log('\n⑥ 对不上号的人：不猜，要 userid')
calls.length = 0
said = '确认'
{
  const r = await run({ path: report, to: '老王', confirm: true })
  ok(r.ok === false, '没发', JSON.stringify(r).slice(0, 200))
  ok(/对不上|userid|人员/.test(r.message), '说清了对不上号', r.message)
  ok(calls.filter((c) => c.name === 'message_aibot_send').length === 0, '一个字节都没发')
}

console.log('\n⑦ 重名也不猜')
calls.length = 0
people.personOf('wecom', 'u-zhang-1', '张伟')
people.personOf('wecom', 'u-zhang-2', '张伟')
{
  const r = await run({ path: report, to: '张伟', confirm: true })
  ok(r.ok === false, '重名不发', JSON.stringify(r).slice(0, 200))
  ok(calls.filter((c) => c.name === 'message_aibot_send').length === 0, '一个字节都没发')
}

console.log('\n⑧ 群：to + to_kind=group')
calls.length = 0
said = '好的'
{
  const r = await run({ path: report, to: 'wofL_hCgAAxxxx', to_kind: 'group', confirm: true })
  ok(r.ok === true, '发到群里了', JSON.stringify(r).slice(0, 200))
  const s = lastSend()
  ok(s?.args?.chat_id === 'wofL_hCgAAxxxx', '用的是给的 chatid', s?.args?.chat_id)
}

console.log('\n⑨ 确认词的边界')
calls.length = 0
for (const [w, expect] of [
  ['对，发吧', true],
  ['确认', true],
  ['没问题', true],
  ['可以', true],
  ['嗯', true],
  ['把周报发给老王', false],     // 指令不是确认
  ['把周报发给他吧', false],     // 有「发」有「吧」，但没确认词
  ['x'.repeat(60) + '确认', false], // 太长，多半还在提要求
  ['', false],
]) {
  calls.length = 0
  said = w
  const r = await run({ path: report, to: '021f179ca7b606201f35e2d5689d8f12', confirm: true })
  ok((r.ok === true) === expect, `「${w.slice(0, 20)}」→ ${expect ? '放行' : '拦下'}`,
    `ok=${r.ok} needConfirm=${r.needConfirm}`)
}

console.log('\n⑩ 闸门只管「发给别人」，管不到自己的会话')
calls.length = 0
said = ''
{
  const r = await run({ path: report })
  ok(r.ok === true, '自己会话不用确认，原话空着也能发', JSON.stringify(r).slice(0, 200))
}

console.log(`\n${fail === 0 ? '✅' : '❌'} 发给别人：${pass} 通过 ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
