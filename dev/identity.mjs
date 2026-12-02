// 换机器人后配置必须换一套身份 / 主人可删可改
//
// 这一组测试对应两个真实故障，都不是「配置写错了」，而是「设计上留了口子」：
//   ① 换 botId 之后，上一台的管理员和白名单还留着。而 userid 的形态取决于
//      机器人归谁创建（成员建的给加密串、企业创建者建的给后台明文 UserID），
//      同一企业在两种机器人下的 userid 根本不是我一套 —— 留着旧名单等于让
//      上一台的主人在这台机器人上继续持权。
//   ② 主人那行前端没有「移除」按钮，后端 normalize 又会在每次读配置时
//      把第一个管理员自动提成主人 —— 结果是主人彻底删不掉、也改不了。
//
// 跑：node dev/identity.mjs

import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HOME = mkdtempSync(join(tmpdir(), 'wecom-identity-'))
process.env.DSH_HOME = HOME
process.env.DSH_WECOM_WS_URL = 'ws://127.0.0.1:1/never'

let pass = 0
let fail = 0
function ok(cond, name, extra = '') {
  if (cond) { pass++; console.log(`✅ ${name}`) }
  else { fail++; console.log(`❌ ${name}${extra ? ' → ' + extra : ''}`) }
}

const DATA = join(HOME, 'plugins-data', 'wecom-bot')
const CFG = join(DATA, 'config.json')
mkdirSync(DATA, { recursive: true })

const { DEFAULTS, merge, saveConfig, loadConfig, publicConfig } = await import('../src/core/config.js')
const identity = await import('../src/core/identity.js')

const readRaw = () => JSON.parse(readFileSync(CFG, 'utf8'))
const writeRaw = (o) => writeFileSync(CFG, JSON.stringify(o, null, 2), 'utf8')

// ---------------------------------------------------------------- ① 身份判定
console.log('\n① identityCheck 的判断面')
{
  ok(!identity.identityCheck({ botId: '', identityOf: '' }).stale, '两边都空：全新安装，不算换过')
  ok(!identity.identityCheck({ botId: 'aibA', identityOf: 'aibA' }).stale, '一致：不算换过')
  ok(identity.identityCheck({ botId: 'aibB', identityOf: 'aibA' }).stale, '不一致：算换过')
  ok(!identity.identityCheck({ botId: 'aibA', identityOf: '' }).stale, '有 botId 但没记录：不算换过（第一次记账）')
  const c = identity.identityCheck({ botId: 'aibB', identityOf: 'aibA' })
  ok(c.from === 'aibA' && c.to === 'aibB', '换过时能说清从哪换到哪')
}

// ------------------------------------------------------- ② 清理留什么、扔什么
console.log('\n② clearIdentity 的取舍')
{
  const before = {
    enabled: true,
    botName: '海棠',
    botId: 'aibB',
    identityOf: 'aibA',
    accessMode: 'open',
    admins: [{ userid: 'u-old', name: '旧主人', role: 'owner', mcp: {} }],
    allow: { users: ['u-old'], groups: ['g-old'] },
    merge: { enabled: true, waitSec: 3 },
    features: { browser: 'admin' },
    model: { provider: 'p', model: 'm' },
  }
  const after = identity.clearIdentity(before)
  ok(after.admins === undefined, '管理员被清掉')
  ok(after.allow === undefined, '白名单被清掉')
  ok(after.accessMode === undefined, '准入模式被清掉（否则清空白名单后变成对全企业开放）')
  ok(after.botName === '海棠', '机器人的名字保留')
  ok(after.merge?.waitSec === 3, '合并窗口这类偏好保留')
  ok(after.features?.browser === 'admin', '能力档位保留')
  ok(after.model?.provider === 'p', '模型选择保留')
  ok(after.botId === 'aibB' && after.identityOf === 'aibB', '记下新的 botId')
  ok(after.lastIdentitySwitch === undefined, '不再留「换过机器人」的常驻记录（那是一次性事件，会变成消不掉的横幅）')
  ok(before.admins?.length === 1, '不改入参（纯函数）')
}

// ------------------------------------------------------- ③ settleIdentity 行为
console.log('\n③ settleIdentity')
{
  const stale = identity.settleIdentity({ botId: 'aibB', identityOf: 'aibA', admins: [{ userid: 'u', role: 'owner' }] })
  ok(stale.changed === true, '对不上时报告「我清了」')
  ok(stale.cfg.admins === undefined, '清完没有管理员')

  const fresh = identity.settleIdentity({ botId: 'aibA', identityOf: 'aibA', admins: [{ userid: 'u', role: 'owner' }] })
  ok(fresh.changed === false, '对得上时不动')
  ok(fresh.cfg.admins?.length === 1, '对得上时管理员还在')

  const firstBoot = identity.settleIdentity({ botId: 'aibA' })
  ok(firstBoot.changed === false && firstBoot.cfg.identityOf === 'aibA', '第一次记账：补写 identityOf，但不清理')
  const firstBootWithAdmin = identity.settleIdentity({ botId: 'aibA', admins: [{ userid: 'u', role: 'owner' }] })
  ok(firstBootWithAdmin.cfg.admins?.length === 1, '第一次记账不清空已有配置')
}

// ------------------------------------------- ④ normalize 不再自动提主人
console.log('\n④ 主人不再被 normalize 自动提回来')
{
  const noOwner = merge(DEFAULTS, {
    botId: 'aibA',
    admins: [{ userid: 'u1', name: '甲', role: 'admin' }, { userid: 'u2', name: '乙', role: 'admin' }],
  })
  const saved = saveConfig(noOwner)
  ok(saved.admins.length === 2, '两个管理员都还在')
  ok(saved.admins.every((a) => a.role === 'admin'), '没有 owner 就保持没有 owner（不再把第一个提上去）')

  const loaded = loadConfig()
  ok(loaded.admins.every((a) => a.role === 'admin'), '重新读配置也不会被提上去 —— 这是「主人删不掉」的根')

  const withOwner = saveConfig(merge(DEFAULTS, {
    botId: 'aibA',
    admins: [{ userid: 'u1', role: 'owner' }, { userid: 'u2', role: 'admin' }],
  }))
  ok(withOwner.admins[0].role === 'owner', '显式写的 owner 保留')

  const twoOwners = saveConfig(merge(DEFAULTS, {
    botId: 'aibA',
    admins: [{ userid: 'u1', role: 'owner' }, { userid: 'u2', role: 'owner' }],
  }))
  ok(twoOwners.admins.filter((a) => a.role === 'owner').length === 1, '两个 owner 只留一个')
  ok(twoOwners.admins[1].role === 'admin', '第二个降成管理员')
}

// ------------------------------------------------ ⑤ 换 botId 的端到端（走 host）
console.log('\n⑤ 走 /connect 换机器人')
{
  // 先摆一份「上一台机器人」的配置
  writeRaw({
    ...DEFAULTS,
    enabled: true,
    botId: 'aibOLD',
    identityOf: 'aibOLD',
    botName: '海棠',
    accessMode: 'whitelist',
    admins: [{ userid: 'woold', name: '旧主人', role: 'owner', addedAt: 1, mcp: {}, quotaTokens: 0 }],
    allow: { users: ['woold'], groups: ['gold'] },
    merge: { ...DEFAULTS.merge, waitSec: 7 },
    setupDone: true,
  })

  const { createFakeHost } = await import('./fake-host.js')
  const host = createFakeHost({ replyText: 'ok' })
  const mod = await import('../src/host.js?boot=1')
  const dispose = mod.apply(host.ctx)
  await new Promise((r) => setTimeout(r, 100))

  const afterBoot = readRaw()
  ok(afterBoot.admins?.length === 1, '启动时不换机器人：管理员还在（不该误清）')

  const r = await host.callRoute('/wecom-bot/api/connect', { botId: 'aibNEW' })
  const afterSwitch = readRaw()
  ok(afterSwitch.botId === 'aibNEW', '新 botId 写进去了')
  ok(afterSwitch.identityOf === 'aibNEW', '记下这份配置属于哪台机器人')
  ok((afterSwitch.admins || []).length === 0, '换机器人后旧管理员被清空')
  ok((afterSwitch.allow?.users || []).length === 0, '旧白名单被清空')
  ok(afterSwitch.botName === '海棠', '名字留着')
  ok(afterSwitch.merge?.waitSec === 7, '偏好留着')
  ok(Boolean(r?.switched), '响应里说明发生了切换')
  ok(r?.switched?.from === 'aibOLD' && r?.switched?.to === 'aibNEW', '切换说明里能看出从哪台到哪台')

  const st = await host.callRoute('/wecom-bot/api/state', {})
  ok(st?.identitySwitch === undefined, '面板不再收到常驻横幅数据')

  const pc = publicConfig(afterSwitch)
  ok(pc.identitySwitch === undefined, 'publicConfig 不额外塞东西')

  dispose?.()
  host.dispose?.()
  try { host.server?.close?.() } catch {}
}

// --------------------------- ⑤b 恢复出厂后重填同一台：不许判成换机器人
console.log('\n⑤b 恢复出厂后填回同一台机器人')
{
  // 「一键重置 → 恢复出厂」会把整个 config.json 删掉，botId 和 identityOf 一起没了。
  // 用户回到面板重新填的是同一台机器人，这时从 '' 变成 aibSAME 只是「第一次记账」，
  // 不是换机器人 —— 以前的 /connect 只比 `want !== cfg.botId`，会在这里误判，
  // 把用户刚配好的东西又清一遍，还在概览上挂一条永远消不掉的横幅。
  // 注意：saveConfig 之后必须让 host 重新读一次配置，否则它内存里还是启动时那份，
  // 测的就不是「恢复出厂后重填」而是「启动时那次」。走一次 /config 落盘再起 host 不现实，
  // 所以这里直接把 botName 塞进 DEFAULTS 副本 —— botName 不是身份相关字段，
  // 存档在 boot 之前就已经在了。
  writeRaw({ ...DEFAULTS, botName: '海棠', enabled: false })
  const { createFakeHost } = await import('./fake-host.js')
  const host = createFakeHost({ replyText: 'ok' })
  const mod = await import('../src/host.js?boot=3')
  const dispose = mod.apply(host.ctx)
  await new Promise((r) => setTimeout(r, 100))

  const blank = readRaw()
  ok(!blank.botId, '恢复出厂后 botId 是空的')
  ok(blank.botName === '海棠', '（准备）名字在配置里')

  const r = await host.callRoute('/wecom-bot/api/connect', { botId: 'aibSAME' })
  const raw = readRaw()
  ok(raw.botId === 'aibSAME', 'botId 填进去了')
  ok(raw.identityOf === 'aibSAME', '同时记下这是哪台机器人')
  ok(!r?.switched, '不算换机器人（没有上一台可换）')
  ok(raw.lastIdentitySwitch === undefined, '不留「换过机器人」的记录')
  ok(raw.botName === '海棠', '用户填的名字没被清掉')

  const st = await host.callRoute('/wecom-bot/api/state', {})
  ok(st?.identitySwitch === undefined, '面板不会冒出「换过机器人」卡片')

  dispose?.()
  host.dispose?.()
  try { host.server?.close?.() } catch {}
}

// ------------------------------------- ⑥ 主人可删可改（走真实路由）
console.log('\n⑥ 主人可删可改')
{
  writeRaw({
    ...DEFAULTS,
    enabled: false,
    botId: 'aibT',
    identityOf: 'aibT',
    admins: [{ userid: 'u-owner', name: '主人甲', role: 'owner', addedAt: 1, mcp: {}, quotaTokens: 0 }],
    allow: { users: [], groups: [] },
  })
  const { createFakeHost } = await import('./fake-host.js')
  const host = createFakeHost({ replyText: 'ok' })
  const mod = await import('../src/host.js?boot=2')
  const dispose = mod.apply(host.ctx)
  await new Promise((r) => setTimeout(r, 100))

  // 改 userid
  const upd = await host.callRoute('/wecom-bot/api/admin/update', { userid: 'u-owner', nextUserid: 'u-new', name: '主人乙' })
  ok(upd?.ok === true, '改 userid 成功')
  let raw = readRaw()
  ok(raw.admins?.[0]?.userid === 'u-new', '改成了新 userid')
  ok(raw.admins?.[0]?.role === 'owner', '主人的身份没丢')
  ok(raw.admins?.[0]?.name === '主人乙', '称呼也改了')

  // 降级再升回
  const down = await host.callRoute('/wecom-bot/api/admin/update', { userid: 'u-new', role: 'admin' })
  ok(down?.ok === true, '降为管理员成功')
  ok(readRaw().admins?.[0]?.role === 'admin', '真的降了')
  const reloaded = loadConfig()
  ok(reloaded.admins?.[0]?.role === 'admin', '重新读配置没有被自动提回主人')

  // 再加一个人设为主人：原来的自动降级
  await host.callRoute('/wecom-bot/api/admin/add', { userid: 'u-second', name: '第二' })
  const up = await host.callRoute('/wecom-bot/api/admin/update', { userid: 'u-second', role: 'owner' })
  ok(up?.ok === true, '设为主人成功')
  raw = readRaw()
  const owners = raw.admins.filter((a) => a.role === 'owner')
  ok(owners.length === 1, '主人只有一个')
  ok(owners[0].userid === 'u-second', '新的那个人是主人')
  ok(raw.admins.find((a) => a.userid === 'u-new')?.role === 'admin', '原来的自动降成管理员')

  // 删主人
  const rm = await host.callRoute('/wecom-bot/api/admin/remove', { userid: 'u-second' })
  ok(rm?.ok === true, '主人能删掉了')
  raw = readRaw()
  ok(!raw.admins.some((a) => a.userid === 'u-second'), '真的删掉了')
  ok(String(rm?.message || '').includes('没有主人'), '删掉主人时明确告诉用户「现在没主人了」')
  ok(readRaw().admins.every((a) => a.role !== 'owner'), '删完不会再冒出一个新主人')

  dispose?.()
  host.dispose?.()
  try { host.server?.close?.() } catch {}
}

// ------------------------------------------------ ⑦ 换机器人清磁盘数据
console.log('\n⑦ 换机器人时清掉上一台的数据')
{
  const { createFakeHost } = await import('./fake-host.js')

  // 先造一套「上一台机器人」留下的数据
  const chatlog = await import('../src/core/chatlog.js')
  const activity = await import('../src/core/activity.js')
  const memory = await import('../src/memory/store.js')
  const skillsMod = await import('../src/memory/skills.js')

  chatlog.append({ chatId: 'old-guy', name: '旧人', role: 'user', text: '上一台机器人的私事' })
  chatlog.flush()
  activity.record({ kind: 'in', chatId: 'old-guy', name: '旧人' })
  activity.flushLog()
  memory.add({ type: 'relation', text: '旧主人的名字叫旧人' })
  skillsMod.addSkill({ name: '旧习惯', text: '旧人说日报要按项目分组' })

  writeFileSync(join(DATA, 'sessions.json'), JSON.stringify({ chats: { 'wecom:dm:old-guy': { sessionId: 's-old' } } }), 'utf8')
  writeFileSync(join(DATA, 'watermarks.json'), JSON.stringify({ chats: { 'wecom:dm:old-guy': { last: 1, seen: [] } } }), 'utf8')
  writeFileSync(join(DATA, 'usage.json'), JSON.stringify({ day: new Date().toLocaleDateString('en-CA'), global: 999, chats: { 'old-guy': 999 }, minutes: {} }), 'utf8')

  writeRaw({
    ...DEFAULTS,
    enabled: false,
    botId: 'aibOLD2',
    identityOf: 'aibOLD2',
    admins: [{ userid: 'old-guy', name: '旧主人', role: 'owner', addedAt: 1, mcp: {}, quotaTokens: 0 }],
    allow: { users: ['old-guy'], groups: [] },
  })

  const host = createFakeHost({ replyText: 'ok' })
  const mod = await import('../src/host.js?boot=3')
  const dispose = mod.apply(host.ctx)
  await new Promise((r) => setTimeout(r, 100))

  const beforeLines = chatlog.days().length
  ok(beforeLines > 0, '（准备）清之前确实有流水')

  const r = await host.callRoute('/wecom-bot/api/connect', { botId: 'aibNEW2' })
  ok(Boolean(r?.switched?.purge), '响应里说明清了哪些数据')
  ok((r?.switched?.purge?.failed || []).length === 0, '每一项都清成功了', JSON.stringify(r?.switched?.purge?.failed))

  ok(chatlog.days().length === 0, '聊天流水被清空')
  // 清空可能是「文件删了」也可能是「内容空了」，两种都算干净
  const readOr = (p) => { try { return readFileSync(join(DATA, p), 'utf8') } catch { return '' } }
  ok(!readOr('log.jsonl').includes('old-guy'), '进出记录里没有旧人')
  ok(!readOr('memory.json').includes('旧主人'), '记忆里没有旧主人')
  ok(!readOr(join('skills', 'skills.json')).includes('旧习惯'), '技能里没有旧习惯')
  ok(!readOr('sessions.json').includes('old-guy'), '会话映射被清空')
  ok(!readOr('watermarks.json').includes('old-guy'), '补拉水位被清空')
  ok(!readOr('usage.json').includes('old-guy'), '用量记录被清空')

  dispose?.()
  host.dispose?.()
  try { host.server?.close?.() } catch {}
}

// ------------------------------------- ⑧ 第一个管理员自动是主人（走真实路由）
// 真机上的症状：全新装完，面板「加管理员」填完点添加，人进去了但 role 是 admin，
// owner 一个都没有 —— 主人档位的工具（碰本机文件、开浏览器、发文件）谁也拿不到，
// 而界面上看着一切正常。
// 根因：addAdmin 里写的是 `body.role === 'owner' && 还没有主人`，要求调用方**显式点名**，
// 而面板那张卡和引导向导都不传 role（它们的文案还写着「第一个是主人档」）。
// 这里钉死契约：**谁先来谁是主人**，不看调用方传没传 role。
console.log('\n⑧ 第一个管理员自动是主人')
{
  writeRaw({ ...DEFAULTS, enabled: false, admins: [], allow: { users: [], groups: [] } })
  const { createFakeHost } = await import('./fake-host.js')
  const host = createFakeHost({ replyText: 'ok' })
  const mod = await import('../src/host.js?boot=4')
  const dispose = mod.apply(host.ctx)
  await new Promise((r) => setTimeout(r, 100))

  // 面板「加管理员」和引导向导发的就是这个体：只有 userid 和 name，没有 role
  const first = await host.callRoute('/wecom-bot/api/admin/add', { userid: 'u-first', name: '第一个' })
  ok(first?.ok === true, '加第一个人成功')
  ok(first?.config?.admins?.[0]?.role === 'owner', '第一个人自动成为主人（调用方没传 role）', JSON.stringify(first?.config?.admins))
  ok(readRaw().admins?.[0]?.role === 'owner', '落盘也是主人')

  const second = await host.callRoute('/wecom-bot/api/admin/add', { userid: 'u-second', name: '第二个' })
  const roles = (readRaw().admins || []).map((a) => `${a.userid}:${a.role}`)
  ok(second?.config?.admins?.find((a) => a.userid === 'u-second')?.role === 'admin', '第二个人是普通管理员', roles.join(','))
  ok(readRaw().admins.filter((a) => a.role === 'owner').length === 1, '主人还是只有一个', roles.join(','))

  // 显式传 role:'owner' 也不能绕过「已经有主人」—— 升主人只能走 /admin/update，
  // 那里负责把原来的主人降级。否则会冒出两个主人，而 isOwner 只认第一个。
  await host.callRoute('/wecom-bot/api/admin/add', { userid: 'u-third', name: '第三个', role: 'owner' })
  const roles2 = (readRaw().admins || []).map((a) => `${a.userid}:${a.role}`)
  ok(readRaw().admins.filter((a) => a.role === 'owner').length === 1, '已经有主人时，新人传 role=owner 也不会变主人', roles2.join(','))

  // 删掉主人之后再加人：又该是主人了（不然就永远没人能拿到主人档位）
  await host.callRoute('/wecom-bot/api/admin/remove', { userid: 'u-first' })
  ok(readRaw().admins.every((a) => a.role !== 'owner'), '删完确实没有主人')
  const again = await host.callRoute('/wecom-bot/api/admin/add', { userid: 'u-fourth', name: '第四个' })
  ok(again?.config?.admins?.find((a) => a.userid === 'u-fourth')?.role === 'owner', '没有主人时，下一个加进来的补上主人', JSON.stringify(again?.config?.admins?.map((a) => a.userid + ':' + a.role)))

  dispose?.()
  host.dispose?.()
  try { host.server?.close?.() } catch {}
}

console.log(`\n结果：${pass} 通过，${fail} 失败`)
process.exit(fail ? 1 : 0)
