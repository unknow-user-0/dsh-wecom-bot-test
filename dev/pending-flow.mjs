// 待加名单全链路：陌生人被拦 → 记进名单 → 面板放行 → 真的能聊。
//
// 为什么这条链路要单独测：它是「准入」唯一的自助入口。前面 denied-reply.mjs
// 只测了「被拦时回 ID」，但 ID 回给陌生人之后，还得有人把它抄给管理员、
// 管理员再贴进面板 —— 三个人来回。待加名单就是为了砍掉这一串，
// 而它一旦坏掉，表现是「陌生人来了但名单上什么都没有」，管理员会以为
// 隐私设置生效了，实际上是把人挡在门外还说不出原因。
//
// 三个必须钉死的边界：
//   1. 记下来 ≠ 放行。喂一条陌生人消息之后，allow 必须还是空的；
//   2. 放行必须真的生效。点完之后同一个 userid 再发消息要能进模型；
//   3. 放行要幂等。连点两下不能出现两条一样的白名单。
//
// 跑：node dev/pending-flow.mjs

import { startFakeWecom } from './fake-wecom.js'
import { createFakeHost } from './fake-host.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = 18099
const WS = `ws://127.0.0.1:${PORT}`
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'wecom-pending-flow-'))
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
const dispose = mod.apply(host.ctx)

const api = (p, body) => host.callRoute('/wecom-bot/api' + p, body)

// 白名单模式，名单全空 —— 正好模拟「刚开源装好、还没加任何人」
await api('/save', {
  enabled: true,
  botId: 'bot-pending',
  secret: 'secret-pending',
  accessMode: 'whitelist',
  allow: { users: [], groups: [] },
  // 关掉预回复，不然第一个拿到的永远是 emmm... 那句，看不到真正的回复
  merge: { placeholderOn: false, placeholderImageOn: false },
})
for (let i = 0; i < 40; i++) {
  await sleep(150)
  if (server.subscribed) break
}
check(server.subscribed, '订阅成功')

/** 喂一条消息，返回机器人回的话（等不到就空串） */
async function feed(payload, timeoutMs = 9000) {
  await fetch(`http://127.0.0.1:${PORT}/reset`, { method: 'POST' }).catch(() => {})
  await fetch(`http://127.0.0.1:${PORT}/inbound`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await sleep(150)
    const log = await fetch(`http://127.0.0.1:${PORT}/log`).then((r) => r.json())
    for (const row of log.responded) {
      const text = row?.body?.markdown?.content || ''
      if (text) return text
    }
  }
  return ''
}
const pend = async () => (await api('/pending')).items || []
const cfgOf = async () => (await api('/config')).config || {}
const allowUsers = async () => (await cfgOf()).allow?.users || []
const allowGroups = async () => (await cfgOf()).allow?.groups || []

// ---- 1. 陌生人私聊被拦，同时进待加名单 ----
const STRANGER = 'wofL_PENDING_STRANGER'
const dmText = await feed({ text: '你好', userid: STRANGER, chattype: 'single' })
check(dmText.includes(STRANGER), '被拦时仍然把 ID 告诉对方', JSON.stringify(dmText).slice(0, 60))
check(!dmText.includes('我进来了'), '被拦时没有跑模型')

let list = await pend()
const row = list.find((x) => x.kind === 'user' && x.id === STRANGER)
check(Boolean(row), '待加名单里出现了这个人', JSON.stringify(list.map((x) => x.kind + ':' + x.id)))
check(row?.count === 1, '次数是 1', String(row?.count))

// ---- 2. 记下来 ≠ 放行 ----
check((await allowUsers()).length === 0, '白名单仍然是空的（记忆不等于放行）')

// ---- 3. 同一个人再说一次，只有一条、次数累加 ----
await feed({ text: '在吗', userid: STRANGER, chattype: 'single' })
list = await pend()
check(list.filter((x) => x.id === STRANGER).length === 1, '还是只有一条', String(list.length))
check(list.find((x) => x.id === STRANGER)?.count === 2, '次数累加到 2', String(list.find((x) => x.id === STRANGER)?.count))

// ---- 4. 群也一样 ----
const GROUP_ID = 'wrPENDINGGROUPID999'
const groupText = await feed({ text: '@海棠 在吗', userid: 'wofL_GROUP_SENDER', chattype: 'group', chatid: GROUP_ID })
check(groupText.includes(GROUP_ID), '陌生群也回了群 ID')
list = await pend()
const grow = list.find((x) => x.kind === 'group' && x.id === GROUP_ID)
check(Boolean(grow), '待加名单里有这个群')
check((await allowGroups()).length === 0, '群白名单也仍然是空的')

// ---- 5. 放行这个人：进白名单、从名单上消失、真的能聊 ----
const r1 = await api('/pending/add', { kind: 'user', id: STRANGER, name: row?.name || '' })
check(r1.ok, '放行接口返回成功')
const afterUsers = await allowUsers()
check(afterUsers.some((u) => u.userId === STRANGER), '白名单里出现了这个人', JSON.stringify(afterUsers))
check(!(await pend()).some((x) => x.id === STRANGER), '待加名单里不再有他')

const nowText = await feed({ text: '现在能聊了吗', userid: STRANGER, chattype: 'single' })
check(nowText.includes('我进来了'), '放行之后真的能进模型了', JSON.stringify(nowText).slice(0, 60))

// ---- 6. 重复放行幂等 ----
await api('/pending/add', { kind: 'user', id: STRANGER })
const dupUsers = (await allowUsers()).filter((u) => u.userId === STRANGER)
check(dupUsers.length === 1, '再放行一次不会出现两条白名单', String(dupUsers.length))

// ---- 7. 放行群 ----
const r2 = await api('/pending/add', { kind: 'group', id: GROUP_ID, name: grow?.name || '' })
check(r2.ok, '群放行成功')
check((await allowGroups()).some((g) => g.chatId === GROUP_ID), '群白名单里出现了这个群')
check(!(await pend()).some((x) => x.id === GROUP_ID), '群从待加名单里消失')

// ---- 8. 忽略：从名单上删掉，但不进白名单 ----
await feed({ text: '打扰了', userid: 'wofL_IGNORED_ONE', chattype: 'single' })
check((await pend()).some((x) => x.id === 'wofL_IGNORED_ONE'), '第三个人进了名单')
const r3 = await api('/pending/drop', { kind: 'user', id: 'wofL_IGNORED_ONE' })
check(r3.ok, '忽略接口返回成功')
check(!(await pend()).some((x) => x.id === 'wofL_IGNORED_ONE'), '忽略之后名单上没有了')
check(!(await allowUsers()).some((u) => u.userId === 'wofL_IGNORED_ONE'), '忽略不会顺手把人加进白名单')

// ---- 9. 面板拿到的 allow 是对象数组（前端按 .userId / .chatId 取） ----
const st = { config: await cfgOf() }
check(Array.isArray(st.config.allow.users) && typeof st.config.allow.users[0] === 'object', '面板收到的是对象数组', JSON.stringify(st.config.allow.users[0]))
check('userId' in st.config.allow.users[0], '对象上有 userId 字段')
check(Array.isArray(st.config.allow.groups) && typeof st.config.allow.groups[0] === 'object', '群也是对象数组', JSON.stringify(st.config.allow.groups[0]))

try { dispose?.() } catch {}
await server.close()

if (problems.length) {
  console.log('\n❌ 失败项：')
  for (const p of problems) console.log('   - ' + p)
  process.exit(1)
}
console.log('\n✅ 待加名单全链路通过')
process.exit(0)
