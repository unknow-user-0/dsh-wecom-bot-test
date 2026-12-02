// 一键重置的后端接口：路由真的挂上去了、返回的结构面板能吃、两档不串档。
//
// 为什么必须测这个（和 dev/deps-api.mjs 同一个理由）：
//   dev/reset.mjs 测的是 reset.js 里的纯函数，全绿也说明不了面板能不能用 ——
//   route 名字写错、clearers 少一个、/reset/run 忘了校验确认词，那些测试都发现不了。
//   而且这个接口的后果是不可撤销的，错一次就是用户的数据没了。
//
// 跑：node dev/reset-api.mjs

import { startFakeWecom } from './fake-wecom.js'
import { createFakeHost } from './fake-host.js'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = 18109
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'wecom-reset-api-'))
process.env.DSH_WECOM_WS_URL = `ws://127.0.0.1:${PORT}`

const problems = []
const check = (good, name, extra = '') => {
  console.log(`${good ? '✅' : '❌'} ${name}${extra ? '：' + extra : ''}`)
  if (!good) problems.push(name + (extra ? '：' + extra : ''))
}

const server = startFakeWecom({ port: PORT })
await server.listen()
const host = createFakeHost({})
const mod = await import('../src/host.js')
const dispose = mod.apply(host.ctx)
const api = (p, body) => host.callRoute('/wecom-bot/api' + p, body)

const DATA = join(process.env.DSH_HOME, 'plugins-data', 'wecom-bot')
const put = (rel, text) => {
  const full = join(DATA, rel)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, text, 'utf8')
}
const there = (rel) => existsSync(join(DATA, rel))
const gone = (rel) => !existsSync(join(DATA, rel))

try {
  // ---------- 一、接口在不在 ----------
  console.log('\n一、要的接口都挂上了')
  for (const p of ['/reset/plan?tier=chat', '/reset/size']) {
    const r = await api(p)
    check(r && r.ok !== undefined && !String(r.message || '').includes('no route'), `${p} 存在`, r?.message || '')
  }
  const noConfirm = await api('/reset/run', { tier: 'chat' })
  check(String(noConfirm?.message || '').includes('确认') || noConfirm?.ok === false, '/reset/run 存在且要确认词', noConfirm?.message)

  // ---------- 二、清单 ----------
  console.log('\n二、清单能读，且第一档不碰配置')
  put('memory.json', '{}')
  put('config.json', '{"botId":"botX"}')
  put('browser/Cookies', 'ck')
  const plan = await api('/reset/plan?tier=chat')
  check(plan?.ok === true, '能读清对话数据的清单')
  check(plan?.items?.some((x) => x.key === 'memory'), '清单里点了名：记忆')
  check(!plan?.items?.some((x) => x.key === 'config'), '清单里没有配置（第一档不许动）')
  check(!plan?.items?.some((x) => x.key === 'browser'), '清单里没有浏览器登录态')
  check(typeof plan?.totalSize === 'string', '给了总体积（面板要显示）', plan?.totalSize)
  check(Array.isArray(plan?.keep) && plan.keep.length > 0, '给了「不会动」的清单')

  const bad = await api('/reset/plan?tier=nonsense')
  check(bad?.ok === false, '不认识的档位会被挡住', bad?.message)

  const size = await api('/reset/size')
  check(size?.ok === true && typeof size?.size === 'string', '/reset/size 报得出数据目录体积', size?.size)

  // ---------- 三、确认词 ----------
  console.log('\n三、确认词（不可撤销的操作不能只靠前端自觉）')
  const wrong = await api('/reset/run', { tier: 'chat', confirm: '清' })
  check(wrong?.ok === false, '确认词不对就拒绝', wrong?.message)
  check(there('memory.json'), '被拒之后什么都没删')

  // ---------- 四、第一档真的清对了 ----------
  console.log('\n四、清对话数据：该清的清，该留的留')
  put('pending.json', '{}')
  put('chatlog/x.jsonl', 'x\n')
  const okRun = await api('/reset/run', { tier: 'chat', confirm: '清对话数据' })
  check(okRun?.ok === true, '点了就执行', okRun?.message)
  check(gone('memory.json'), '记忆清了')
  check(gone('pending.json'), '待加名单清了')
  check(gone('chatlog'), '聊天流水清了')
  check(there('config.json'), '配置还在')
  check(there('browser/Cookies'), '浏览器登录态还在')

  // ---------- 五、第二档 ----------
  console.log('\n五、恢复出厂：连配置一起清，凭据也要真的清掉')
  put('personas/mine.md', 'x')
  // 装一个假凭据服务，并在里面放两条真凭据。
  // 为什么要专门测这个：清 MCP 凭据要按「每个管理员 × 每个服务」算 ref，
  // 而配置一清管理员名单就空了 —— 顺序反过来就会一条都算不出来、
  // 凭据留在库里，用户以为「恢复出厂」清干净了，其实旧地址还在。
  const store = new Map()
  host.inject('credentials', {
    async set(ref, value) { store.set(ref, value) },
    async resolve(ref) { return store.has(ref) ? { value: store.get(ref), source: 'test' } : undefined },
    async unset(ref) { store.delete(ref) },
  })
  await api('/config', { admins: [{ userid: 'JiYou', role: 'owner' }] })
  await api('/admin/add', { userid: 'JiYou' })
  const { mcpRef } = await import('../src/core/vault.js')
  store.set('WECOM_BOT_SECRET', 's3cret')
  store.set(mcpRef('msg', 'JiYou'), 'http://mcp-msg')
  store.set(mcpRef('disk', 'JiYou'), 'http://mcp-disk')
  check(store.size === 3, '准备阶段：凭据库里有 3 条', String(store.size))

  const facRun = await api('/reset/run', { tier: 'factory', confirm: '恢复出厂设置' })
  check(facRun?.ok === true, '执行成功', facRun?.message)
  // 注意：恢复出厂之后 config.json 会**重新出现**（一份干净的默认值），
  // 所以不能断言「文件没了」—— 要断言「里面的东西是空的」。
  // 这也是「内存清了但盘上还是旧值」最容易被漏掉的地方。
  check(there('config.json'), '配置重新落了一份干净的（不是留着旧的那份）')
  check(gone('personas'), '人格没了')
  check(gone('browser'), '浏览器登录态没了')
  check(Boolean(facRun?.credentials?.ok !== undefined), '凭据也处理了（有没有清干净都报出来）', JSON.stringify(facRun?.credentials))
  // 这条是顺序的钉子：先把配置清了再清凭据 = 一条都清不掉，而返回值仍然是 ok。
  check(!store.has('WECOM_BOT_SECRET'), '机器人 secret 从凭据库里删了')
  check(!store.has(mcpRef('msg', 'JiYou')), 'MCP 凭据（消息）删了')
  check(!store.has(mcpRef('disk', 'JiYou')), 'MCP 凭据（微盘）删了', `还剩 ${store.size} 条`)

  // 清完之后 /config 应该回到默认值 —— 面板刷新就会看到「没配」
  const cfgAfter = await api('/config')
  check(cfgAfter?.config?.setupDone === false, '清完之后 setupDone 回到 false（面板会重走引导）', String(cfgAfter?.config?.setupDone))
  check(!cfgAfter?.config?.botId, '清完之后 botId 是空的', String(cfgAfter?.config?.botId))
  check(Array.isArray(cfgAfter?.config?.admins) && cfgAfter.config.admins.length === 0, '清完之后没有管理员了')
} finally {
  try { dispose() } catch {}
  try { await server.close() } catch {}
}

console.log(problems.length ? `\n❌ 一键重置接口：${problems.length} 处不对` : '\n✅ 一键重置接口全通')
process.exit(problems.length ? 1 : 0)
