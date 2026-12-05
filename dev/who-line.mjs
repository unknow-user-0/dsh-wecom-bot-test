// 「你记得关于他的事」这一小段（whoLine）：只要召回非空就必须能正常拼出来。
//
// 为什么要单独测这条：0.2.3 里 ids 被写进了 try 块内部（const 块级作用域），
// 而下面 filter 里还要用它判断「这条记忆是不是他名下某个渠道记的」。
// 于是只要召回非空就必抛 ReferenceError: ids is not defined，
// 整轮在「构造提示词」这一步就挂了，消息根本没到模型 ——
// 用户看到的是机器人彻底不回话，而面板里会话好好的、长连接也正常。
//
// 为什么以前所有测试都没发现：假的记忆库召回恒为空，
// whoLine 在两处 `if (!mine.length) return` 提前返回，永远走不到出错那行。
// 所以这个脚本的第一件事就是**先证明记忆真的能被召回**，
// 那条断言挂了，说明下面的用例已经失去意义（而不是恰好都过了）。
//
// 跑：node dev/who-line.mjs

import { startFakeWecom } from './fake-wecom.js'
import { createFakeHost } from './fake-host.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = 18102
const WS = `ws://127.0.0.1:${PORT}`
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'wecom-who-line-'))
process.env.DSH_WECOM_WS_URL = WS

const problems = []
const check = (good, name, extra = '') => {
  console.log(`${good ? '✅' : '❌'} ${name}${extra ? '：' + extra : ''}`)
  if (!good) problems.push(name + (extra ? '：' + extra : ''))
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const server = startFakeWecom({ port: PORT })
await server.listen()
const host = createFakeHost({ replyText: (input) => '收到：' + String(input ?? '').slice(0, 40) })
const mod = await import('../src/host.js')
const memory = await import('../src/memory/store.js')
const dispose = mod.apply(host.ctx)

const api = (p, body) => host.callRoute('/wecom-bot/api' + p, body)

await api('/save', {
  enabled: true,
  botId: 'bot-who-line',
  secret: 'secret-who-line',
  accessMode: 'open',
  botName: '海棠',
  workspaceDir: join(process.env.DSH_HOME, 'ws'),
  merge: { placeholderOn: false, placeholderImageOn: false, groupWaitSec: 0.2, groupMaxSec: 0.5 },
})
for (let i = 0; i < 40; i++) {
  await sleep(150)
  if (server.subscribed) break
}
check(server.subscribed, '订阅成功')

/**
 * 所有会话里进过模型的文本（按会话、按顺序排好的一份数组）。
 *
 * 为什么返回数组而不是拼成一个字符串：早先我拼成字符串再 slice(before.length)，
 * 想取「新增的那段」。可新消息是插在**某个已有会话**里的，不在末尾 ——
 * 于是截断点错位，取出来的东西一半是上一个会话的尾巴。调试时看到的
 * 「多渠道那条记忆没进提示词」其实是这个错位造成的假象。
 * 比长度、取新增的那几条，才不会错。
 */
function allPrompts() {
  const out = []
  for (const rec of host.sessions.values()) {
    for (const p of rec.prompts) {
      const t = (p?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n')
      if (t) out.push({ ref: p, text: t })
    }
  }
  return out
}

/** 喂一条消息，等它进模型，返回本轮新进去的文本（超时返回空串） */
async function feed(payload, timeoutMs = 9000) {
  // 用「这个 prompt 对象见过没有」来判断新旧，别用下标。
  //
  // 踩过的坑：先拼成一个字符串比长度、再 slice(before.length) 取新增那段。
  // 新消息是追加到**某个已有会话**里的，而会话在 Map 里的位置不会变 ——
  // 于是第二轮之后的切片点整个错位，取回来的是上一个会话的内容。
  // 表现出来就像「记忆没进提示词」，其实进了，是我读错了那一轮。
  const seen = new Set(allPrompts().map((x) => x.ref))
  await fetch(`http://127.0.0.1:${PORT}/reset`, { method: 'POST' }).catch(() => {})
  await fetch(`http://127.0.0.1:${PORT}/inbound`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await sleep(120)
    const fresh = allPrompts().filter((x) => !seen.has(x.ref))
    if (fresh.length) return fresh.map((x) => x.text).join('\n===\n')
  }
  return ''
}

const DM_SENDER = 'woWHOLINE0001'
const GROUP = 'wrWHOLINEGRP01'
const GROUP_SENDER = 'woWHOLINE0002'

// ---- 0. 前置条件：记忆真的能召回到 ----
// 没有这一条，下面所有断言都会因为「提前 return」而假绿。
memory.add({
  text: '他对花生过敏，点外卖要备注',
  scope: 'person',
  type: 'fact',
  about: DM_SENDER,
  aboutName: '老王',
  importance: 0.9,
})
const probe = memory.recall('', { about: DM_SENDER, aboutList: [], limit: 8, silent: true })
check(probe.length > 0, '前置条件：这条记忆召得回来（召回为空的话下面的用例全是假绿）', `召回 ${probe.length} 条`)

// ---- 1. 私聊：召回非空时不能崩，且记忆要进提示词 ----
const dm = await feed({ text: '我想点外卖', userid: DM_SENDER, chattype: 'single' })
check(dm.length > 0, '私聊这一轮真的到了模型（崩了的话这里会是空串）', JSON.stringify(dm).slice(-80))
check(!dm.includes('ids is not defined'), '提示词里没有 ids is not defined 的痕迹', JSON.stringify(dm).slice(-80))
check(dm.includes('你记得关于他的事'), '带上了「你记得关于他的事」这一段', JSON.stringify(dm).slice(-80))
check(dm.includes('花生过敏'), '记忆内容真的进了提示词', JSON.stringify(dm).slice(-80))
check(dm.includes('我想点外卖'), '用户这轮的话也在（没被记忆段挤掉）', JSON.stringify(dm).slice(-80))

// ---- 2. 群聊：走同一段 whoLine，也要正常 ----
// 群里 @ 才算收到，所以正文要带 @ 前缀。
memory.add({
  text: '他负责这个项目的后端',
  scope: 'person',
  type: 'fact',
  about: GROUP_SENDER,
  aboutName: '小李',
  importance: 0.8,
})
const gp = await feed({ text: '@海棠 后端进度怎么样了', userid: GROUP_SENDER, chattype: 'group', chatid: GROUP })
check(gp.length > 0, '群聊这一轮真的到了模型', JSON.stringify(gp).slice(-80))
check(!gp.includes('ids is not defined'), '群聊里也没有 ids is not defined', JSON.stringify(gp).slice(-80))
check(gp.includes('你记得关于他的事'), '群聊里也带上了记忆段', JSON.stringify(gp).slice(-80))
check(gp.includes('后端'), '群聊里召回的是这个人的记忆', JSON.stringify(gp).slice(-80))

// ---- 2b. 多渠道同一个人：记忆记在他另一个渠道 id 名下 ----
//
// 这条才是 0.2.3 那个 ids bug 的真正触发点，也是最容易被漏测的一条。
// filter 里是这么写的：
//     if (h.it.about && (String(h.it.about) === String(chat.userId) || ids.includes(...)))
// 单渠道时两个 id 相等，`||` 左边就为真，右边压根不执行 —— 于是 ids 写在
// try 里面也不会炸。可一旦这个人绑了第二个渠道、记忆又记在另一个 id 名下，
// 左边为假，右边就必须执行，ids 出界 → ReferenceError，整轮挂掉。
// 换句话说：**单渠道永远测不出这个 bug**，必须造一个「两个 id 的真人」。
const people = await import('../src/core/people.js')
people.bindPersona({ channel: 'wecom', userId: DM_SENDER }, { channel: 'qq', userId: 'qq-wholine-1' })
const pidNow = people.personOf('wecom', DM_SENDER, '老王')
const idsNow = people.userIdsOf(pidNow)
check(idsNow.length > 1, '前置条件：这个人现在确实有两个渠道 id', JSON.stringify(idsNow))
memory.add({
  text: '他在 QQ 那边提过：下周三要出差',
  scope: 'person',
  type: 'fact',
  about: 'qq-wholine-1',
  aboutName: '老王',
  importance: 0.9,
})
const multi = await feed({ text: '我下周有空吗', userid: DM_SENDER, chattype: 'single' })
const multiOk = multi.length > 0
check(multiOk, '多渠道：这一轮真的到了模型（ids 出界的话这里会是空串）', JSON.stringify(multi).slice(-90))
// 只有前一条真的进模型了，「记忆召回来了」才有意义 ——
// 否则就是在空串上做 includes，恒假、报错还指错方向。
if (multiOk) {
  check(multi.includes('下周三要出差'), '多渠道：另一个渠道 id 名下的记忆召回来了', JSON.stringify(multi).slice(-90))
  check(multi.includes('我下周有空吗'), '多渠道：用户这轮的话也在', JSON.stringify(multi).slice(-90))
} else {
  check(false, '多渠道：另一个渠道 id 名下的记忆召回来了（上一轮没进模型，这条无从谈起）')
}

// ---- 3. 没有记忆的人：仍然走提前返回那条路，不能因为改动而崩 ----
// 这条是「别把修复写坏」的护栏：提前 return 的分支以前是好的，修完还得是好的。
const stranger = await feed({ text: '你好', userid: 'woWHOLINESTRANGER', chattype: 'single' })
check(stranger.length > 0, '陌生人（没有记忆）也正常进模型', JSON.stringify(stranger).slice(-60))
check(stranger.includes('你目前对他没有印象'), '陌生人的提示词是「没有印象」那一句', JSON.stringify(stranger).slice(-80))

// ---- 4. 记忆开关关掉时，这段根本不出现 ----
// 反过来说：开关开着才需要这段，关掉就不该白占提示词。
await api('/save', { features: { memory: false } })
const off = await feed({ text: '我想点外卖', userid: DM_SENDER, chattype: 'single' })
check(off.length > 0, '关掉记忆之后照样能回话', JSON.stringify(off).slice(-60))
check(!off.includes('你记得关于他的事'), '关掉记忆之后不再塞这一段', JSON.stringify(off).slice(-80))

await dispose()
await server.close()
console.log(`\n${problems.length ? '❌' : '✅'} ${problems.length ? problems.length + ' 项没过' : '全部通过'}`)
if (problems.length) {
  for (const p of problems) console.log('   ·', p)
  process.exit(1)
}
