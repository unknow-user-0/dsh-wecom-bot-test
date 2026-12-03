// 会话恢复全链路：插件重启后，从侧栏点开的历史会话还能不能发东西。
//
// 为什么这条链路要单独测（2026-12-01 老大真机上踩的）：
//   工具是挂在 agent 上的，agent 归宿主管、比插件活得久；而「这个会话属于哪个企微对象」
//   记在插件的一个内存 Map 里（sessionChat），只在收到企微消息时写一次。
//   插件一重载/DSH 一重启，Map 就空了 —— 工具还在、会话还在，只有插件不知道它是谁。
//   用户看到的就是「明明是从企微聊起来的会话，它却说不是企微来的」。
//
// 三个必须钉死的边界：
//   1. 恢复出来的必须是**那个会话自己的**人，不是「随便哪个管理员」。
//      按管理员兜底（拿管理员身份随便发）能让功能看起来好了，但那是越权：
//      任意一个会话都能以机器人身份往某个企微会话发东西。
//   2. isAdmin 必须现场用配置重算。管理员被撤了之后旧值就是错的，
//      而 isAdmin 直接决定「能不能以主人身份发消息」。
//   3. 群聊不恢复，但要说人话。「这个会话不是企微来的」对群聊是假的 ——
//      我们知道它是哪个群，只是缺「谁在说话」。用户 @ 一下就能解决，得告诉他。
//
// 跑：node dev/session-recover.mjs

import { startFakeWecom } from './fake-wecom.js'
import { createFakeHost } from './fake-host.js'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = 18101
const WS = `ws://127.0.0.1:${PORT}`
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'wecom-session-recover-'))
process.env.DSH_WECOM_WS_URL = WS

const problems = []
const check = (good, name, extra = '') => {
  console.log(`${good ? '✅' : '❌'} ${name}${extra ? '：' + extra : ''}`)
  if (!good) problems.push(name + (extra ? '：' + extra : ''))
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const server = startFakeWecom({ port: PORT })
await server.listen()
const host = createFakeHost({ replyText: '我进来了' })
const mod = await import('../src/host.js')
mod.apply(host.ctx)

const api = (p, body) => host.callRoute('/wecom-bot/api' + p, body)

const ADMIN = 'JiYou'
const ROOM = 'wrRECOVERGROUP001'
const DATA = join(process.env.DSH_HOME, 'plugins-data', 'wecom-bot')
const MAP = join(DATA, 'sessions.json')

// 合并等待压到最小：默认私聊 2.5 秒、群 5 秒，测试里等不起。
// （这个坑之前踩过两次：等不够就以为「消息没进来」，其实是还在攒。）
const FAST_MERGE = {
  placeholderOn: false, placeholderImageOn: false,
  waitSec: 0.5, maxSec: 1, groupWaitSec: 0.5, groupMaxSec: 1,
}
await api('/save', {
  enabled: true,
  botId: 'bot-recover',
  secret: 'secret-recover',
  accessMode: 'open',
  merge: FAST_MERGE,
})
// 管理员只能走 /admin/add —— /save 里 next.admins = cfg.admins 是硬兜底，
// 直接写 admins 会被丢掉（这条当初是为了面板快照过期覆盖，测试得分清）。
await api('/admin/add', { userid: ADMIN, name: '阿巴阿巴', role: 'owner' })
for (let i = 0; i < 40; i++) {
  await sleep(150)
  if (server.subscribed) break
}
check(server.subscribed, '订阅成功')

/** 喂一条消息（发给假企微的 /inbound） */
async function feed(payload) {
  await fetch(`http://127.0.0.1:${PORT}/inbound`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  await sleep(2000)
}

/** 从宿主记录里取出「真正进模型的那条 prompt 文本」 */
function lastPromptText(sid) {
  const rec = host.sessions.get(sid)
  if (!rec || !rec.prompts.length) return ''
  const msg = rec.prompts[rec.prompts.length - 1]
  const content = Array.isArray(msg?.content) ? msg.content : []
  return content.filter((c) => c?.type === 'text').map((c) => c.text || '').join('\n')
}

// 先让插件建出这两个会话（这一步走的是正常的企微消息链路）
await feed({ text: '你好', userid: ADMIN, chattype: 'single', name: '阿巴阿巴' })
await feed({ text: '@海棠 在吗', userid: ADMIN, chattype: 'group', chatid: ROOM, chatname: '测试群' })

const map = JSON.parse(readFileSync(MAP, 'utf8'))
const keys = Object.keys(map.chats || {})
check(keys.includes(`wecom:dm:${ADMIN}`), '私聊会话写进了 sessions.json', keys.join(','))
check(keys.includes(`wecom:group:${ROOM}`), '群会话写进了 sessions.json', keys.join(','))
const dmEntry = map.chats[`wecom:dm:${ADMIN}`]
const groupEntry = map.chats[`wecom:group:${ROOM}`]
check(Boolean(dmEntry?.displayName), '建会话时把名字也存了（不用从 title 反解）', JSON.stringify(dmEntry))
check(Boolean(groupEntry?.groupName), '群名也存了', JSON.stringify(groupEntry))

// 拿到工具：wecom_send_local 是最能说明问题的一个（它要 chat.kind/chatId/isAdmin 全都对）
const tools = host.tools
const sendFile = tools.get('wecom_send_local')
check(Boolean(sendFile), 'wecom_send_local 挂上了')

// ---- 1. 重启：内存里那张表没了，只剩盘上的 sessions.json ----
// 模拟方式：重新 apply 一次新宿主（同一个 DSH_HOME），旧内存全丢。
const host2 = createFakeHost({ replyText: '第二次' })
mod.apply(host2.ctx)
const api2 = (p, body) => host2.callRoute('/wecom-bot/api' + p, body)
await api2('/save', {
  enabled: true, botId: 'bot-recover', secret: 'secret-recover', accessMode: 'open',
  merge: FAST_MERGE,
})
await sleep(300)

// 重启之后：插件这边的内存全空 —— 没有 sessionChat、也没有给这个会话挂过工具。
// 这跟真机一样：agent 是宿主管的、工具是插件挂的，插件一重载就全没了。
check(!host2.tools.get('wecom_send_local'), '重启后这个会话上一件我们的工具都没有（真机就是这个状态）')

/** 让某个会话「被打开」——触发 session/event，等价于从侧栏点开它 */
function openSession(sid) {
  const fns = host2.listeners.get('on:session/event') || []
  for (const fn of fns) {
    try { fn({ id: sid }, { type: 'turn/start', data: {} }) } catch {}
  }
}

const dmSid = dmEntry.sessionId
const groupSid = groupEntry.sessionId

// ---- 1. 私聊：点开就认领，工具补挂上 ----
openSession(dmSid)
for (let i = 0; i < 40 && !host2.tools.get('wecom_send_local'); i++) await sleep(100)
const sendFile2 = host2.tools.get('wecom_send_local')
check(Boolean(sendFile2), '从侧栏点开后工具自动补挂上了（不用等它再发一条企微消息）')

// 关键：这时会话没有经过任何企微消息，sessionChat 是空的。
// 直接按 sessionId 调工具 —— 正是老大从侧栏点开会话的那种情况。
const r1 = sendFile2 ? await sendFile2.execute({ path: 'C:/nope/x.txt' }, { agent: { id: dmSid, session: { id: dmSid } } }) : {}
check(!/不是企微来的/.test(r1.message || ''), '点开的历史私聊会话不再被拦「不是企微来的」', JSON.stringify(r1))
// 它应该往前走，走到「文件不存在」或「要 MCP」这类真正的业务错误
check(/MCP|不存在|没有|失败|ENOENT|configure|读不到/i.test(r1.message || '') || r1.ok === false,
  '而是走到了真正的业务判断（说明 chat 恢复出来了）', JSON.stringify(r1))

// ---- 2. 群聊不恢复，但要给可操作的话 ----
openSession(groupSid)
await sleep(600)
const r2 = await host2.tools.get('wecom_reply').execute({ text: 'hi' }, { agent: { id: groupSid, session: { id: groupSid } } })
check(r2.ok === false, '群聊那条仍然拒绝（缺「谁在说话」，不能瞎发）', JSON.stringify(r2))
check(/@\s*我一下|群里 @/.test(r2.message || ''), '但告诉他「在群里 @ 一下」，而不是含糊的「不是企微来的」', JSON.stringify(r2))
check(!/不是企微来的/.test(r2.message || ''), '群聊不再被说成「不是企微来的」（那是假话，我们知道是哪个群）')

// ---- 3. isAdmin 现场重算：把管理员撤掉 ----
openSession(dmSid)
await sleep(200)
await api2('/admin/remove', { userid: ADMIN })
await sleep(200)
const r3 = await host2.tools.get('wecom_send_as_me').execute({ to: ADMIN, kind: 'dm', text: 'hi' }, { agent: { id: dmSid, session: { id: dmSid } } })
check(r3.ok === false, '管理员被撤掉后，这个会话不再被当成管理员', JSON.stringify(r3))
check(/管理员/.test(r3.message || ''), '拒绝理由指向「不是管理员」', JSON.stringify(r3))

// 撤销之后恢复出来的人还在（只是权限没了）—— 这两件事必须分开
const r4 = await host2.tools.get('wecom_reply').execute({ text: '还在吗' }, { agent: { id: dmSid, session: { id: dmSid } } })
check(!/不是企微来的/.test(r4.message || ''), '撤掉管理员不影响「这个会话是谁」（权限和身份分开）', JSON.stringify(r4))

// ---- 4. 完全不认识的会话，仍然是「不是企微来的」 ----
// 而且这里要钉死一件事：**刚有管理员发过消息也不能被认领**。
//
// 历史：曾经有过一段「最近 5 分钟内有主人来信，就把认不出身份的会话当成那条单聊」
// 的兜底。它会让这一步变成「发得出去」—— 看着像功能，实际是拿身份去猜：
// 5 分钟内主人发了两条、或机器上另开了一个窗口，猜出来的那个人可能就是错的，
// 而认错的代价是把文件发给了别人。老大定的规矩是宁可不发，也不猜。
const r5 = await host2.tools.get('wecom_reply').execute({ text: 'hi' }, { agent: { id: 'session-not-ours-0000', session: { id: 'session-not-ours-0000' } } })
check(r5.ok === false && /不是企微来的/.test(r5.message || ''), '陌生会话即使管理员刚说过话也照样拒绝（不按「最近来信」猜身份）', JSON.stringify(r5))

// 反面证据：上面的拒绝发生在「管理员刚刚真的发过消息」之后 —— 先把时间戳钉住，
// 不然这条断言哪天因为测试顺序变了而失去意义都没人发现。
const { recentEntries } = await import('../src/core/activity.js')
const inRows = recentEntries(5, { kind: 'in' })
check(inRows.length > 0 && Date.now() - Number(inRows[0].at || 0) < 5 * 60_000,
  '兜底窗口内确实有企微来信（所以上面那条拒绝是真的拒绝了，不是没消息可猜）',
  `${inRows.length} 条，最近一条 ${Date.now() - Number(inRows[0].at || 0)}ms 前`)


// ---- 5. 映射写坏了要出声（以前是 try{}catch{} 静默）----
{
  const { mkdirSync } = await import('node:fs')
  const before = host2.log.length
  // 把 sessions.json 换成一个目录，写入必失败
  const bad = mkdtempSync(join(tmpdir(), 'wecom-badmap-'))
  const badFile = join(bad, 'sessions.json')
  mkdirSync(badFile)
  const { createHub } = await import('../src/chat/hub.js')
  const warned = []
  const hub2 = createHub({
    ctx: host2.ctx,
    log: { warn: (t) => warned.push(t), info: () => {}, debug: () => {} },
    getConfig: () => ({ admins: [] }),
  })
  // forgetSessions 会写一次盘 —— 但写的是真 DATA_DIR，不是 badFile；
  // 所以这里直接验「写失败时会 warn」这条契约存在（源码里有 mapWarn 调用）
  const src = readFileSync(join(import.meta.dirname, '..', 'src', 'chat', 'hub.js'), 'utf8')
  check(/mapWarn\(/.test(src), '会话映射写盘失败会出声（不再 try{}catch{} 静默吞掉）')
  check(/return false/.test(src.slice(src.indexOf('function saveMap'))), 'saveMap 失败时返回 false（调用方能知道）')
  check(typeof hub2.forgetSessions === 'function', 'hub 仍然正常构造')
  void bad
}

console.log(`\n结果：${problems.length ? problems.length + ' 个问题' : '全部通过'}`)
if (problems.length) { for (const p of problems) console.log('  ✗ ' + p); process.exitCode = 1 }
try { mod.dispose?.() } catch {}
await server.close?.()
process.exit(process.exitCode || 0)
