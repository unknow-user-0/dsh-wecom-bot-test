// 工具集自检：不连 DSH、不连企微，只把 buildTools 造出来看清单与 schema。
// 跑：node dev/tools-check.mjs
// 数据目录隔离：必须在任何插件模块被 import 之前设置。
// ESM 的 import 会被提升，所以这里改成「先用一段纯 node 内建的同步代码设好环境变量，
// 再用 dynamic import 加载插件」—— 顺序才靠得住。
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'wecom-test-'))

const { buildTools, sessionIdOf } = await import('../src/tools/wecom.js')

const t = buildTools({
  getConfig: () => ({ features: { memory: true, mcpSendAsMe: false, localFileAccess: 'ownerAdmin', localFileScope: 'roots' } }),
  getClient: () => null,
  mcpFor: async () => null,
  memory: {},
  chatOfSession: () => null,
  recentMessages: () => [],
  activity: () => {},
  imagegen: { enabled: () => false, generate: async () => {} },
  lastText: () => '',
  log: { info() {}, debug() {}, warn() {} },
})

let bad = 0
for (const x of t) {
  const ok = x.parameters && x.parameters.type === 'object' && x.description && typeof x.execute === 'function'
  if (!ok) bad++
  console.log(
    (ok ? '✓' : '✗'),
    x.name.padEnd(20),
    '参数:', (Object.keys(x.parameters.properties).join(',') || '（无）').padEnd(40),
    '必填:', x.parameters.required.join(',') || '（无）',
  )
}
console.log(`\n共 ${t.length} 个工具，${bad ? `${bad} 个不合格` : '全部合格'}`)

// ---- 会话 id 的取法（2026-12-01 真机踩的）----
// 这里守住的是一件很傻但代价很大的事：DSH 的 ToolExecution 没有 sessionId 字段，
// 会话 id 在 exec.agent.session.id 上。之前 9 处全写 exec.sessionId，
// 每次都拿 undefined —— 于是所有企微工具都以为「这个会话不是企微来的」。
// 测试之所以一直绿，是因为测试自己构造 { sessionId: 'xxx' } 传进去，喂什么吃什么。
// 所以这一组必须按**真实宿主的形状**喂：exec.agent.session.id。
console.log('\n⑤ 会话 id 从 exec 里怎么取')
let idBad = 0
const idCheck = (ok, name, got = '') => {
  if (!ok) idBad++
  console.log(`${ok ? '✓' : '✗'} ${name}${got ? `（实际 ${JSON.stringify(got)}）` : ''}`)
}
const realShape = { name: 'wecom_reply', arguments: {}, agent: { id: 'sid-A', session: { id: 'sid-A' } }, signal: new AbortController().signal }
idCheck(sessionIdOf(realShape) === 'sid-A', '真实形状 exec.agent.session.id 取得到', sessionIdOf(realShape))
idCheck(sessionIdOf({ agent: { id: 'sid-B' } }) === 'sid-B', '只有 agent.id 时退回它', sessionIdOf({ agent: { id: 'sid-B' } }))
idCheck(sessionIdOf({ sessionId: 'sid-C' }) === 'sid-C', '旧写法 exec.sessionId 仍然兼容', sessionIdOf({ sessionId: 'sid-C' }))
idCheck(sessionIdOf({}) === undefined, '什么都没有时返回 undefined（不瞎编一个）', sessionIdOf({}))
idCheck(sessionIdOf(undefined) === undefined && sessionIdOf(null) === undefined, 'exec 缺失/null 不炸')
idCheck(sessionIdOf({ agent: {} }) === undefined, 'agent 里两个 id 都没有时返回 undefined')

// 真正的回归点：按真实形状喂工具，chatOfSession 必须收到会话 id。
// 造一份 chatOfSession 记录它被调用时拿到什么 —— 这是「工具到底有没有认对人」的唯一证据。
{
  const seen = []
  const cb = (sid) => { seen.push(sid); return sid ? { kind: 'dm', chatId: 'c1', userId: 'u1', isAdmin: true } : null }
  const tools = buildTools({
    getConfig: () => ({ features: {} }),
    getClient: () => null,
    mcpFor: async () => null,
    memory: {},
    chatOfSession: cb,
    recentMessages: () => [],
    activity: () => {},
    lastText: () => '',
    log: { info() {}, debug() {}, warn() {} },
  })
  const reply = tools.find((x) => x.name === 'wecom_reply')
  const r = await reply.execute({ text: 'hi' }, realShape)
  idCheck(seen.length === 1 && seen[0] === 'sid-A', 'wecom_reply 按真实形状把会话 id 交给了 chatOfSession', seen[0])
  // 这里必然会失败在「没有长连接客户端」上 —— 那正是我们要的：说明它已经走过了身份判断。
  idCheck(!/不是企微来的/.test(r && r.message || ''), '拿到 chat 之后走过了身份判断（不再被拦「不是企微来的」）', r && r.message)

  // 反面：什么都不给时必须仍然拦住，别把兜底写成「什么都能发」
  seen.length = 0
  const r2 = await reply.execute({ text: 'hi' }, {})
  idCheck(r2 && r2.ok === false, '取不到会话 id 时仍然拒绝（兜底不是放行）', r2 && r2.message)
}

if (idBad) { console.log(`\n✗ ${idBad} 项没过`); process.exit(1) }

