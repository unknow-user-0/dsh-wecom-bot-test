// 学名字全链路：群里被 @ → 记下企微那边的实际称呼 → 面板能看见 → 改名后自动跟上。
//
// 为什么单独测这条：它坏了的表现特别安静 —— 机器人在群里照样回话，只是
// 「群里 @ 它用的名字」那一格永远空着。用户不会觉得这是 bug，只会觉得
// 「这功能好像没用」。而实际上他是照着面板的说明做的：去企微后台改个名，
// 回来等插件跟着变 —— 等不到，也不会报错。
//
// 老代码的坑（这次修的）：
//   1) host.js 的守卫是「没配 botName 才学」。配过一次名字就永久关掉学习，
//      连观察值都不记，面板上「群里最近 @ 它用的名字」永远是空的；
//   2) 抽名字和剥前缀是两件事，却共用同一个「遇到标点就截断」的规则；
//   3) 剥前缀只认配置里那一个名字，企微后台改名后学到的名字用不上，
//      「@新名字 」那一段会原样进模型。
//
// 跑：node dev/learn-name.mjs

import { startFakeWecom } from './fake-wecom.js'
import { createFakeHost } from './fake-host.js'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = 18098
const WS = `ws://127.0.0.1:${PORT}`
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'wecom-learn-name-'))
process.env.DSH_WECOM_WS_URL = WS

const problems = []
const check = (good, name, extra = '') => {
  console.log(`${good ? '✅' : '❌'} ${name}${extra ? '：' + extra : ''}`)
  if (!good) problems.push(name + (extra ? '：' + extra : ''))
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const server = startFakeWecom({ port: PORT })
await server.listen()
// 模型回的话里带上它收到的原文，才能验「@ 前缀真的被剥掉了」，
// 光看「有没有回话」看不出剥没剥 —— 剥错了它照样回。
const host = createFakeHost({ replyText: (input) => '收到：' + String(input ?? '').slice(0, 80) })
const mod = await import('../src/host.js')
const dispose = mod.apply(host.ctx)

const api = (p, body) => host.callRoute('/wecom-bot/api' + p, body)

// 先配一个「名牌」（botName=海棠），这正是老代码里学习被关死的场景。
await api('/save', {
  enabled: true,
  botId: 'bot-learn-name',
  secret: 'secret-learn-name',
  accessMode: 'open',
  botName: '海棠',
  // 群消息默认要等 5 秒合并（groupWaitSec），测试里压到 0.2 秒，否则每条都要等到超时。
  // 工作区也丢到临时目录，别在真 ~/.dsh 下留一堆测试用的会话目录。
  workspaceDir: join(process.env.DSH_HOME, 'ws'),
  merge: { placeholderOn: false, placeholderImageOn: false, groupWaitSec: 0.2, groupMaxSec: 0.5 },
})
for (let i = 0; i < 40; i++) {
  await sleep(150)
  if (server.subscribed) break
}
check(server.subscribed, '订阅成功')

/** 取最后一条进模型的文本（剥没剥 @ 前缀，只有这里看得准） */
function lastPromptText() {
  let last = ''
  for (const rec of host.sessions.values()) {
    for (const p of rec.prompts) {
      const t = (p?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n')
      if (t) last = t
    }
  }
  return last
}

/** 喂一条消息，等它进模型，返回真正送进去的文本（超时就空串） */
async function feed(payload, timeoutMs = 9000) {
  const before = lastPromptText()
  await fetch(`http://127.0.0.1:${PORT}/reset`, { method: 'POST' }).catch(() => {})
  await fetch(`http://127.0.0.1:${PORT}/inbound`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await sleep(120)
    const now = lastPromptText()
    if (now && now !== before) return now
  }
  return ''
}
const cfgOf = async () => (await api('/config')).config || {}

const GROUP = 'wrLEARNNAME0001'
const SENDER = 'woLEARNSENDER01'

// ---- 1. 配了名牌之后，群里 @ 仍然要学 ----
// 老代码就是死在这一条：botName 非空 → 整段跳过 → observedBotName 一直是 ''。
const first = await feed({ text: '@海棠 在吗', userid: SENDER, chattype: 'group', chatid: GROUP })
check(first.length > 0, '群消息真的进了模型', JSON.stringify(first).slice(-60))
check(first.includes('在吗') && !first.includes('@'), '进模型的文本里没有残留 @海棠', JSON.stringify(first).slice(-60))
check((await cfgOf()).observedBotName === '海棠', '配了名牌也照样学到了名字', JSON.stringify((await cfgOf()).observedBotName))

// ---- 2. 企微后台改名：@ 新名字，学到的跟着变 ----
// 这是「改了名插件不知道」的正解 —— 不用去后台改配置，群里 @ 一下就行。
//
// 注意这里**故意分成两条**：改了名之后的第一条只能靠配置里那个旧名字剥，
// 所以会剩一截（这条就是用来学名字的，相当于摸索）；学到之后第二条就必须干净。
// 不把第一条也硬剥干净，是因为分不清「@海棠花」是「@海棠 + 正文花」还是
// 「名字真的叫海棠花」—— 剥多了是把用户的话吃掉，而且不可恢复。
// 宁可让改名后的第一条带个尾巴，也不能把正常聊天的字吃掉。
const tail = await feed({ text: '@海棠花 你好', userid: SENDER, chattype: 'group', chatid: GROUP })
check((await cfgOf()).observedBotName === '海棠花', '学到的是新名字（不是旧名字）', JSON.stringify((await cfgOf()).observedBotName))
// 带尾巴的那一条必须在正文旁边附一句提示：模型看见「花 你好」会当成正文，
// 不提醒它就照着「花」回答。提示只挂这一条，不进系统提示（每轮都带是纯噪音）。
check(tail.includes('整段剥掉了'), '带尾巴的那条附了提示（说清是「剥干净但可能多剥」）', JSON.stringify(tail).slice(-120))
check(tail.includes('「花」'), '提示里点名了那截可疑的字', JSON.stringify(tail).slice(-120))
check(tail.includes('补回到开头'), '提示给了补救办法（把多剥的字补回去），不是让模型硬猜', JSON.stringify(tail).slice(-120))
const second = await feed({ text: '@海棠花 你好', userid: SENDER, chattype: 'group', chatid: GROUP })
check(!second.includes('[系统提示：我把开头那个 @ 称呼'), '剥干净之后就不该再带提示了', JSON.stringify(second).slice(-80))
check(second.includes('你好') && !second.includes('@'), '学到之后，下一条就剥干净了', JSON.stringify(second).slice(-60))
check(!second.includes('花 你好'), '没有把「花」剩在正文里', JSON.stringify(second).slice(-60))

// ---- 3. 名字带标点不能被截断 ----
await feed({ text: '@海棠(机器人) 在吗', userid: SENDER, chattype: 'group', chatid: GROUP })
const punct = (await cfgOf()).observedBotName
check(punct === '海棠(机器人)', '带括号的名字整段学到（以前会在括号处截断）', JSON.stringify(punct))

// ---- 4. 只 @ 不说话，也算学名字的样本 ----
// 企微里「@某人」然后直接回车，是很常见的动作；那一样是别人在称呼它。
// 同样分两条：第一条负责学，第二条验证学完之后能认出来「只 @ 没说话」。
await api('/save', { observedBotName: '' })
check((await cfgOf()).observedBotName === '', '先把观察值清空，好确认下面这条真的写进去了')
await feed({ text: '@海棠花\u3000', userid: SENDER, chattype: 'group', chatid: GROUP })
check((await cfgOf()).observedBotName === '海棠花', '只 @ 不说话也学到名字')
const onlyAt = await feed({ text: '@海棠花\u3000', userid: SENDER, chattype: 'group', chatid: GROUP })
check(onlyAt.includes('只 @'), '学到之后，认得出「对方只 @ 了一下」', JSON.stringify(onlyAt).slice(-60))

// ---- 5. 学到的名字落到磁盘上（重启不丢） ----
// 只写内存不落盘的话，重启一次面板又变空，用户会以为「时灵时不灵」。
const disk = readFileSync(join(process.env.DSH_HOME, 'plugins-data', 'wecom-bot', 'config.json'), 'utf8')
check(JSON.parse(disk).observedBotName === '海棠花', '写进了 config.json，重启不丢')

// ---- 6. 名牌和学到的可以不一样，面板两个都要能看见 ----
// 学到的名字是「企微那边现在叫什么」，名牌是「用户拍板的」。两个不一致时
// 不能自动覆盖用户填的那个 —— 那是他手动定的，猜错比不给更糟。
const cfgNow = await cfgOf()
check(cfgNow.botName === '海棠', '名牌没被自动改掉（那是用户填的）', JSON.stringify(cfgNow.botName))
check(cfgNow.observedBotName === '海棠花', '学到的名字单独存着', JSON.stringify(cfgNow.observedBotName))

// ---- 7. 单聊不学名字（单聊根本没有 @ 这回事）----
await api('/save', { observedBotName: '' })
await feed({ text: '@海棠花 你好', userid: SENDER, chattype: 'single' })
check((await cfgOf()).observedBotName === '', '单聊里出现 @ 不当作称呼，不学')

console.log('')
if (problems.length) {
  console.log(`❌ ${problems.length} 项失败：`)
  for (const p of problems) console.log('   - ' + p)
} else {
  console.log('✅ 学名字全链路通过')
}

try { await dispose?.() } catch { /* 插件关闭失败不影响测试结果 */ }
try { await server.close() } catch { /* 同上 */ }
process.exit(problems.length ? 1 : 0)
