// 面板调的每一个接口，进程里必须真的注册了。
//
// 为什么需要这个（这轮真机上翻的车）：
//   新加了 /reset/plan、/reset/size、/reset/run 三条路由，`dev/reset-api.mjs`
//   全绿 —— 因为那个测试自己 createFakeHost() + mod.apply()，用的是磁盘上最新的
//   src/host.js。可真机上进程还跑着改动之前的代码，面板一点就「没有这个接口」。
//   也就是说：**测的是源码，不是那次真正部署上去的东西**，这类问题一个测试都发现
//   不了，只能靠人重启 —— 而人不会想到是「没重启」。
//
// 这个测试能在构建期抓住的另一半：
//   面板里写错一个路径（手滑多一个 s、把 /reset/size 写成 /reset/sizes），
//   静态对账当场就红，不用等用户点。
//
// 判定用「真的 apply 一遍再读路由表」，不是拿正则去扫 src/host.js：
//   路由可能来自循环、来自条件分支、来自拼字符串 —— 扫源码会漏，路由表不会。
//
// 跑：node dev/routes-contract.mjs

import { startFakeWecom } from './fake-wecom.js'
import { createFakeHost } from './fake-host.js'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = 18110
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'wecom-routes-'))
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

try {
  // ---------- 一、进程里注册了哪些接口 ----------
  console.log('\n一、真 apply 一遍，读实际注册的路由表')
  const PREFIX = '/wecom-bot/api'
  const registered = new Set([...host.routes.keys()].map((p) => String(p)))
  const short = new Set([...registered].map((p) => (p.startsWith(PREFIX) ? p.slice(PREFIX.length) : p)))
  check(short.size > 20, '路由表读到了（不是空壳）', `${short.size} 条`)
  check(short.has('/state') && short.has('/config'), '熟悉的接口在（/state、/config）')
  check(short.has('/reset/plan') && short.has('/reset/run') && short.has('/reset/size'),
    '这一轮新加的三条重置接口都注册上了',
    ['/reset/plan', '/reset/run', '/reset/size'].filter((p) => !short.has(p)).join('、') || '')

  // ---------- 二、面板调用的接口 ----------
  console.log('\n二、面板里写的每一条调用')
  const clientSrc = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
  const calls = new Set()
  // get('/x') / post('/x', ...)；也兼容模板串与前缀拼接
  for (const m of clientSrc.matchAll(/\b(?:get|post)\(\s*['"]([^'"]+)['"]/g)) {
    calls.add(m[1].split('?')[0])
  }
  // 带查询串的：get('/reset/plan?tier=' + x) 上面已经截掉了 ? 后面
  check(calls.size > 20, '从面板源码里抠出了调用清单', `${calls.size} 条`)

  const missing = []
  const external = []
  for (const p of calls) {
    if (p.startsWith('http')) { external.push(p); continue }
    // 'slots' 这类不带 / 的是 DSH 服务名，不是本插件的接口
    if (!p.startsWith('/')) { external.push(p); continue }
    if (short.has(p)) continue
    // 拼出来的路径（'/persona?id=' 之类已经截断；这里兜住 '/deps/download/x' 形态）
    if ([...short].some((r) => p.startsWith(r + '/'))) continue
    missing.push(p)
  }
  check(missing.length === 0, '面板调的接口，进程里全都有', missing.join('、'))

  // ---------- 三、反向：后端有没有「面板压根不调」的 ----------
  // 只提醒不判死：有些是给外部脚本 / MCP / 排查用的（比如 /reset 老接口、/test-send）。
  const notCalled = [...short].filter((p) => !calls.has(p))
  if (notCalled.length) {
    console.log('  · 后端有、面板没调（可能是给外部用的）：' + notCalled.join(', '))
  }

  // ---------- 四、兜底路由要说人话 ----------
  console.log('\n四、调一个不存在的接口，看它怎么说')
  const bogus = await host.callRoute(`${PREFIX}/这里根本没有这个接口`)
  check(bogus?.ok === false, '不存在的接口返回 ok:false')
  check(bogus?.missing === true, '带 missing 标记（面板/排查脚本能据此识别）')
  check(String(bogus?.message || '').includes('重启'), '提示里说了「重启插件」这个真正的解法', bogus?.message)
  check(Boolean(bogus?.version), '把当前插件版本一起吐出来，方便报问题', String(bogus?.version))
  // 光说「重启」不够：那句话得念得通。中文路径在 URL 里是 %E8%BF%99…，
  // 直接把 pathname 塞进提示，用户看到的是一串乱码，等于没说。
  check(String(bogus?.message || '').includes('这里根本没有这个接口'),
    '提示里的路径是能读的中文，不是 %E8%BF%99 那种编码',
    String(bogus?.message || '').slice(0, 40))
  // 解不开的残缺编码不能让兜底自己 500 —— 那时用户看到的会是「服务出错了」，
  // 比「没有这个接口」更难查。
  const broken = await host.callRoute(`${PREFIX}/%E4%BA`)
  check(broken?.ok === false && broken?.missing === true,
    '残缺的百分号编码也不崩，照样按「没有这个接口」答',
    JSON.stringify(broken).slice(0, 80))

  // ---------- 五、前缀别写歪 ----------
  // 面板里 API 常量和后端 PREFIX 各自写死了一份，歪了就全线 404。
  const apiConst = /const\s+API\s*=\s*['"]([^'"]+)['"]/.exec(clientSrc)
  check(Boolean(apiConst), '面板里有 API 前缀常量')
  if (apiConst) {
    check(apiConst[1] === PREFIX, '面板的前缀和后端 PREFIX 一致', `${apiConst[1]} vs ${PREFIX}`)
  }
} finally {
  try { dispose() } catch {}
  try { await server.close() } catch {}
}

if (problems.length) {
  console.log(`\n❌ ${problems.length} 项没过`)
  process.exit(1)
}
console.log('\n✅ 面板调用的接口，进程里全都有')
