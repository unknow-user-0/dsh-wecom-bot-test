// 准入与档位：谁能聊、拿到哪一档。
//
// 这块以前完全没有测试，而它决定的是「谁能读写你本机的文件」。
// 实际存在的漏洞：admins 数组里 owner 和 admin 两个角色都有，
// 但 levelFor / checkAccess 只判「在不在 admins 里」——
// 于是随便一个管理员私聊就能拿到 owner 档位的完整工具。
// 下面把这个边界钉死。
//
// 跑：node dev/access.mjs

// 数据目录隔离：必须在插件模块被 import 之前设置。
// 这个测试只判权限、不写盘，但 chat/hub.js 的 import 链会走到 config.js，
// 那里加载时就算出 DATA_DIR；不给个临时目录，就等于让测试站在生产数据家门口。
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'wecom-access-'))

const { checkAccess, autoRegister } = await import('../src/chat/access.js')
const { createHub } = await import('../src/chat/hub.js')

let pass = 0
let fail = 0
const ok = (name, cond, detail) => {
  if (cond) { pass += 1; console.log('  ✅', name) }
  else { fail += 1; console.log('  ❌', name, detail === undefined ? '' : `→ ${detail}`) }
}

// 注意 allow.users / allow.groups 在正常化之后存的是**对象数组**
// （config.js 的 normalize 用 asUser / asGroup 映射过，见那边的注释），
// 但 userInAllow / groupInAllow 两种写法都认 —— 老配置里可能还是裸字符串，
// 而这里手写的 cfg 故意混着放，正是要验「兼容旧写法」这半边没被写死。
const cfg = {
  accessMode: 'whitelist',
  admins: [
    { userid: 'u_owner', name: '老大', role: 'owner' },
    { userid: 'u_admin', name: '同事', role: 'admin' },
  ],
  allow: { users: ['u_guest'], groups: ['grp_ok'] },
}
const dm = (id) => ({ kind: 'dm', chatId: id, userId: id })
const grp = (id) => ({ kind: 'group', chatId: id, userId: 'u_guest', groupName: '太子群' })

console.log('\n① 谁能聊')
ok('主人私聊放行', checkAccess(cfg, dm('u_owner')).allowed)
ok('普通管理员私聊放行', checkAccess(cfg, dm('u_admin')).allowed)
ok('白名单私聊放行', checkAccess(cfg, dm('u_guest')).allowed)
ok('陌生人私聊拦下', !checkAccess(cfg, dm('u_stranger')).allowed)
ok('白名单群放行', checkAccess(cfg, grp('grp_ok')).allowed)
ok('不在白名单的群拦下', !checkAccess(cfg, grp('grp_other')).allowed)

console.log('\n② 拿到哪一档（这一档决定能不能碰本机文件）')
ok('主人 → owner', checkAccess(cfg, dm('u_owner')).level === 'owner', checkAccess(cfg, dm('u_owner')).level)
ok('普通管理员 → admin 档（不是 owner，也不是 social）', checkAccess(cfg, dm('u_admin')).level === 'admin', checkAccess(cfg, dm('u_admin')).level)
ok('白名单成员 → social', checkAccess(cfg, dm('u_guest')).level === 'social')
ok('群里 → social，哪怕说话的是主人', checkAccess(cfg, { kind: 'group', chatId: 'grp_ok', userId: 'u_owner' }).level === 'social')

console.log('\n③ 开放模式不降标准')
const open = { ...cfg, accessMode: 'open' }
ok('开放模式下陌生人也能聊', checkAccess(open, dm('u_stranger')).allowed)
ok('开放模式下陌生人只有 social', checkAccess(open, dm('u_stranger')).level === 'social')
ok('开放模式下管理员仍然是 admin 档（不会因为开放就降级或升级）', checkAccess(open, dm('u_admin')).level === 'admin', checkAccess(open, dm('u_admin')).level)
ok('开放模式下主人仍是 owner', checkAccess(open, dm('u_owner')).level === 'owner')

console.log('\n④ 建会话时用的档位必须跟准入判断一致')
// 两处各自实现了一遍判断，曾经就是这里分叉的。直接对着同一份 cfg 比。
const hub = createHub({
  dsh: {},
  getConfig: () => cfg,
  log: { debug() {}, info() {}, warn() {}, error() {} },
})
const lf = hub.levelFor
ok('hub 里有 levelFor', typeof lf === 'function', typeof lf)
for (const [label, chat] of [['主人私聊', dm('u_owner')], ['管理员私聊', dm('u_admin')], ['群聊', grp('grp_ok')]]) {
  const a = checkAccess(cfg, chat)
  const b = lf(cfg, chat)
  // 群聊的 checkAccess 可能是拦下的，只比放行的
  if (a.allowed) ok(`${label}：checkAccess 给 ${a.level}，hub 给 ${b}`, a.level === b, `两处判断分叉`)
}

console.log('\n⑤ 没有管理员时不会崩')
const empty = { accessMode: 'whitelist', admins: [], allow: { users: [], groups: [] } }
ok('admins 为空不抛错', (() => { try { checkAccess(empty, dm('u_x')); return true } catch { return false } })())
ok('没人被误判成 owner', !checkAccess(empty, dm('u_x')).allowed)

console.log('\n⑥ 白名单条目是对象也要认（B 方案：userId 匹配 + name 显示）')
const objCfg = {
  accessMode: 'whitelist',
  admins: [],
  allow: {
    users: [{ userId: 'u_obj', chatId: 'woENC', name: '阿巴阿巴' }, { userId: 'u_noname', name: '' }],
    groups: [{ chatId: 'grp_obj', name: '太子群' }],
  },
}
ok('对象条目按 userId 匹配', checkAccess(objCfg, dm('u_obj')).allowed)
ok('对象条目的 name 不影响匹配', checkAccess(objCfg, dm('阿巴阿巴')).allowed === false)
ok('没名字的条目也能匹配', checkAccess(objCfg, dm('u_noname')).allowed)
ok('对象条目的群按 chatId 匹配', checkAccess(objCfg, grp('grp_obj')).allowed)
ok('群名不参与匹配', checkAccess(objCfg, grp('太子群')).allowed === false)
// 混着放：老配置是字符串、新配置是对象，一起用不能瘸一半
const mixed = {
  accessMode: 'whitelist',
  admins: [],
  allow: { users: ['u_str', { userId: 'u_obj' }], groups: ['grp_str', { chatId: 'grp_obj' }] },
}
ok('字符串与对象混放：字符串条目照样放行', checkAccess(mixed, dm('u_str')).allowed)
ok('字符串与对象混放：对象条目照样放行', checkAccess(mixed, dm('u_obj')).allowed)

console.log('\n⑦ 开放模式自动登记写的是对象')
const autoCfg = { accessMode: 'open', autoRegister: true, admins: [], allow: { users: [], groups: [] } }
const addedUser = autoRegister(autoCfg, { kind: 'dm', chatId: 'woPLAIN', userId: 'u_new', displayName: '新人' })
ok('登记了', addedUser?.kind === 'user' && addedUser?.id === 'u_new')
ok('存成对象不是字符串', typeof autoCfg.allow.users[0] === 'object' && autoCfg.allow.users[0].userId === 'u_new', JSON.stringify(autoCfg.allow.users))
ok('顺手记了昵称', autoCfg.allow.users[0].name === '新人')
autoRegister(autoCfg, { kind: 'group', chatId: 'grp_new', userId: 'u_new', groupName: '新群' })
ok('群也存成对象', autoCfg.allow.groups[0]?.chatId === 'grp_new' && autoCfg.allow.groups[0]?.name === '新群', JSON.stringify(autoCfg.allow.groups))
// 登记的对象必须能被自己认回来（写和读用同一套形状，否则登记完还是进不来）
ok('登记完立刻就能聊', checkAccess(autoCfg, dm('u_new')).allowed)
ok('登记完的群立刻能聊', checkAccess(autoCfg, grp('grp_new')).allowed)

console.log('\n⑧ 管理员自动进白名单，删管理员只清自动补的那条')
const { normalize, merge, DEFAULTS } = await import('../src/core/config.js')
// normalize 同时被 loadConfig / saveConfig 调用：测它就等于测「读写都会自愈」。
// 它吃的是「已经并过默认值」的整份配置（缺 quota 会直接抛），所以先 merge。
const cfgOf = (patch) => normalize(merge(DEFAULTS, patch))
const syncCfg = cfgOf({
  accessMode: 'whitelist',
  admins: [{ userid: 'u_boss', role: 'owner', name: '老板' }, { userid: 'u_help', role: 'admin', name: '助理' }],
  allow: { users: [{ userId: 'u_manual', name: '手动加的' }], groups: [] },
})
const inAllow = (id) => syncCfg.allow.users.some((u) => u.userId === id)
ok('主人自动进白名单', inAllow('u_boss'))
ok('普通管理员也自动进白名单', inAllow('u_help'))
ok('自动补的标了 fromAdmin', syncCfg.allow.users.find((u) => u.userId === 'u_help')?.fromAdmin === true)
ok('手动加的不标 fromAdmin', syncCfg.allow.users.find((u) => u.userId === 'u_manual')?.fromAdmin !== true)
ok('自动补的带了名字', syncCfg.allow.users.find((u) => u.userId === 'u_boss')?.name === '老板')

// 删掉普通管理员：自动补的那条要消失，手动加的不许动
const afterRemove = cfgOf({ ...syncCfg, admins: [{ userid: 'u_boss', role: 'owner', name: '老板' }] })
ok('删管理员后自动条目消失', !afterRemove.allow.users.some((u) => u.userId === 'u_help'))
ok('删管理员不影响手动条目', afterRemove.allow.users.some((u) => u.userId === 'u_manual'))
ok('主人那条还在', afterRemove.allow.users.some((u) => u.userId === 'u_boss' && u.fromAdmin === true))

// 手动加过、后来升管理员：条目保留但不标 fromAdmin，将来降级仍在名单里
const manualThenAdmin = cfgOf({
  accessMode: 'whitelist',
  admins: [{ userid: 'u_manual', role: 'admin', name: '手动加的' }],
  allow: { users: [{ userId: 'u_manual', name: '手动加的' }], groups: [] },
})
ok('已存在的条目不被标成 fromAdmin', manualThenAdmin.allow.users.find((u) => u.userId === 'u_manual')?.fromAdmin !== true)
const afterDemote = cfgOf({ ...manualThenAdmin, admins: [] })
ok('降级后仍留在白名单（那是用户自己加的）', afterDemote.allow.users.some((u) => u.userId === 'u_manual'))

// 群里的管理员：能聊，但档位必须是 social（群里有别人看着，不能给主人档能力）
const groupAdmin = checkAccess(
  { accessMode: 'whitelist', admins: [{ userid: 'u_help', role: 'admin', name: '助理' }], allow: { users: [], groups: [] } },
  { kind: 'group', chatId: 'grp_any', groupName: '随便一个群', userId: 'u_help', displayName: '助理' },
)
ok('管理员在未加白名单的群里也能聊', groupAdmin.allowed)
ok('群里的管理员档位是 social', groupAdmin.level === 'social', groupAdmin.level)
ok('群里的普通成员仍然进不来', checkAccess({ accessMode: 'whitelist', admins: [], allow: { users: [], groups: [] } }, { kind: 'group', chatId: 'grp_any', userId: 'u_nobody', displayName: '路人' }).allowed === false)

console.log(`\n${fail ? '❌' : '✅'} ${pass} 项通过${fail ? `，${fail} 项失败` : ''}\n`)
process.exit(fail ? 1 : 0)
