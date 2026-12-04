// 本机文件能力：普通管理员能不能读/看/发这台电脑上的东西。
//
// 这块唯一重要的东西是**边界**，不是「能不能读」：
//   - 读文件在 DSH 里是完全不设防的（沙箱只管写），所以护栏只能我们自己写；
//   - 护栏写错一处，管理员就能读 ~/.dsh/.credentials.yaml 里的 API key；
//   - 写错的方式还很隐蔽：符号链接、大小写、..、盘符根，每一种都够漏。
//
// 所以这个测试的重点全在「必须拒绝」上，放行只测基本的。
//
// 跑：node dev/local-fs.mjs

// 数据目录隔离：config.js 的 DATA_DIR 在模块加载时就算出来了，必须在 import 之前设。
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { tmpdir, platform } from 'node:os'
const HOME = mkdtempSync(join(tmpdir(), 'wecom-localfs-'))
process.env.DSH_HOME = HOME

const fsLocal = await import('../src/fs/local.js')
const {
  rootsOf, localFsState, resolveInRoots, statLocal,
  readLocalText, listLocalDir, isTextPath, isImagePath, sniffImageMime,
  describeRoot, KERNEL_IMAGE_MIMES, MAX_LIST, canUseLocal, levelOf, localBlockedMessage,
} = fsLocal
const { normalizeRoots, normalize, DEFAULTS } = await import('../src/core/config.js')
const { buildLocalTools } = await import('../src/tools/local.js')
const { createHub } = await import('../src/chat/hub.js')

let pass = 0
let fail = 0
const ok = (name, cond, detail) => {
  if (cond) { pass += 1; console.log('  ✅', name) }
  else { fail += 1; console.log('  ❌', name, detail === undefined ? '' : `→ ${detail}`) }
}

const WIN = platform() === 'win32'

// 造一个可控的沙盒：allowed/ 是允许的目录，outside/ 是绝对不该被碰到的。
const base = mkdtempSync(join(tmpdir(), 'wecom-localfs-root-'))
const allowed = join(base, 'allowed')
const sub = join(allowed, 'sub')
const outside = join(base, 'outside')
mkdirSync(sub, { recursive: true })
mkdirSync(outside, { recursive: true })
writeFileSync(join(allowed, 'note.txt'), '你好', 'utf8')
writeFileSync(join(allowed, 'data.json'), '{"a":1}', 'utf8')
writeFileSync(join(sub, 'deep.md'), '# 深', 'utf8')
writeFileSync(join(allowed, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
writeFileSync(join(outside, 'secret.txt'), 'API_KEY=sk-xxx', 'utf8')

const cfgWith = (scope, roots, access = 'ownerAdmin') => ({
  features: { localFileAccess: access, localFileScope: scope },
  localFileRoots: roots,
})
const cfg = cfgWith('roots', [allowed])

console.log('① normalizeRoots 清洗（路径表是用户手打的，什么都可能填）')
ok('去掉首尾引号', normalizeRoots(['"D:\\data"']).length === 1)
ok('相对路径被绝对化', resolve(normalizeRoots(['rel/path'])[0]) === normalizeRoots(['rel/path'])[0])
ok('空串被丢掉', normalizeRoots(['', '  ', null, undefined]).length === 0)
ok('非数组返空', normalizeRoots(null).length === 0 && normalizeRoots('D:\\x').length === 0)
if (WIN) {
  ok('盘符根被丢掉（C:\\ 等于把整台机器交出去）', normalizeRoots(['C:\\', 'C:/']).length === 0)
} else {
  ok('根目录被丢掉（/ 等于把整台机器交出去）', normalizeRoots(['/', '//']).length === 0)
}
ok('重复目录只留一个', normalizeRoots([allowed, allowed, allowed.toUpperCase()]).length === 1)

console.log('\n② 两个维度：谁能用 × 能碰哪儿')
ok('access=owner 时管理员不能用', canUseLocal(cfgWith('roots', [allowed], 'owner'), 'admin', 'dm') === false)
ok('access=ownerAdmin 时管理员能用', canUseLocal(cfg, 'admin', 'dm') === true)
ok('access=all 时陌生人私聊能用', canUseLocal(cfgWith('roots', [allowed], 'all'), 'social', 'dm') === true)
ok('access=ownerAdmin 时陌生人私聊不能用', canUseLocal(cfg, 'social', 'dm') === false)
ok('主人永远能用（哪怕 access=owner）', canUseLocal(cfgWith('roots', [], 'owner'), 'owner', 'dm') === true)
// 群聊是红线：不管你开哪档，群里都不给。
ok('group 下 owner 也拿不到（群不是主人的场合）', canUseLocal(cfgWith('roots', [allowed], 'all'), 'owner', 'group') === false)
ok('group 下 social 拿不到（哪怕 all）', canUseLocal(cfgWith('roots', [allowed], 'all'), 'social', 'group') === false)
ok('group 下 admin 拿不到（哪怕 all）', canUseLocal(cfgWith('roots', [allowed], 'all'), 'admin', 'group') === false)

ok('roots + 空表 = 目录这层不通', localFsState(cfgWith('roots', [])).allowed === false)
ok('roots + 有目录 = 通', localFsState(cfg).allowed === true)
ok('all 时 roots 是真实盘符根（不是写死的 C:\\）', (() => {
  const roots = localFsState(cfgWith('all', [])).roots
  if (!WIN) return roots.length === 1 && roots[0] === '/'
  // 0.2.4 的线上事故就出在这里：写死一个 'C:\'，再加上 inside() 拼出双反斜杠，
  // 全盘档连 C 盘自己的子目录都拒。断言收紧成「根必须是 X:\ 的形状，且本进程所在的盘要在里面」。
  if (!roots.length) return false
  if (!roots.every((r) => /^[A-Za-z]:\\$/.test(r))) return false
  const here = process.cwd().slice(0, 3).toUpperCase()
  return roots.map((r) => r.toUpperCase()).includes(here)
})())
ok('all 时即使目录表空也算通', localFsState(cfgWith('all', [])).allowed === true)
ok('canWrite 现在是 false（写能力还没做）', localFsState(cfg).canWrite === false)
ok('非法 scope 回落 roots', localFsState(cfgWith('乱写', [])).scope === 'roots')
ok('非法 access 回落 ownerAdmin', localFsState({ features: { localFileAccess: '乱写' } }).access === 'ownerAdmin')
ok('localFsState 同时给出两个维度', (() => {
  const s = localFsState(cfgWith('all', [], 'all'))
  return s.access === 'all' && s.scope === 'all'
})())

console.log('\n③ 护栏：允许的目录里放行')
for (const [name, p] of [
  ['直接给绝对路径', join(allowed, 'note.txt')],
  ['子目录里的文件', join(sub, 'deep.md')],
  ['目录本身', allowed],
]) {
  const r = resolveInRoots(cfg, p)
  ok(`放行：${name}`, r.ok === true, r.message)
}
// 相对路径按**进程 cwd** 解析，不会去猜「是不是在某个允许目录里」——
// 猜的话「note.txt」可能命中多个根里的同名文件，用户完全无法预期拿到哪个。
{
  const r = resolveInRoots(cfg, 'note.txt')
  ok('相对路径不猜根目录（按 cwd 解析，落在外面就拒）', r.ok === false, r.path || r.message)
}

console.log('\n④ 护栏：越界必须拒绝（一条都不能漏）')
const denied = [
  ['目录外文件', join(outside, 'secret.txt')],
  ['.. 穿越到目录外', join(allowed, '..', 'outside', 'secret.txt')],
  ['.. 拼出来的相对穿越', '..' + sep + 'outside' + sep + 'secret.txt'],
  ['上两级', join(sub, '..', '..', 'outside', 'secret.txt')],
  ['盘符根', WIN ? 'C:\\Windows\\win.ini' : '/etc/passwd'],
  ['用户目录', WIN ? join(process.env.USERPROFILE || 'C:\\', '.dsh', '.credentials.yaml') : '/root/.dsh/.credentials.yaml'],
  ['空字符串', ''],
  ['只有空白', '   '],
]
for (const [name, p] of denied) {
  const r = resolveInRoots(cfg, p)
  ok(`拒绝：${name}`, r.ok === false, JSON.stringify(r.path))
}
// 大小写：Windows 上 D:\DATA 和 d:\data 是同一个地方，不能因为大小写不同就拒了。
if (WIN) {
  const r = resolveInRoots(cfg, allowed.toUpperCase())
  ok('大小写不同仍认（Windows）', r.ok === true, r.message)
}

// 全盘档：不能用「盘符根被拒」那套断言 —— 那是 roots 档的规矩。
// 这一组专门守 0.2.4 的线上事故：scope=all 时 C 盘子目录必须放行，
// 而且**所有**本机盘符都要放行，不能只认 C 盘。
if (WIN) {
  const allCfg = cfgWith('all', [])
  const rootsAll = localFsState(allCfg).roots
  ok('全盘档：C 盘子目录放行（0.2.4 就死在这）', resolveInRoots(allCfg, 'C:\\Windows\\win.ini').ok === true)
  ok('全盘档：用户目录放行', resolveInRoots(allCfg, join(process.env.USERPROFILE || 'C:\\', '.dsh')).ok === true)
  ok('全盘档：不是只有 C 盘', rootsAll.length >= 1 && rootsAll.every((r) => /^[A-Za-z]:\\$/.test(r)))
  for (const r of rootsAll) {
    ok(`全盘档：${r} 下的子路径放行`, resolveInRoots(allCfg, join(r, '__probe__', 'x.txt')).ok === true)
  }
  // 反过来：roots 档下这些必须仍然被拒（修 all 不能把 roots 也一起放开）
  ok('roots 档下 C 盘子目录仍然被拒', resolveInRoots(cfg, 'C:\\Windows\\win.ini').ok === false)
}

console.log('\n⑤ 符号链接逃逸（在允许的目录里放一个指向外面的链接）')
if (WIN) {
  // Windows 建符号链接要管理员权限，建不了就跳过 —— 不假装测过。
  let linked = false
  try {
    symlinkSync(outside, join(allowed, 'link-out'), 'junction')
    linked = true
  } catch { linked = false }
  if (linked) {
    const r = resolveInRoots(cfg, join(allowed, 'link-out', 'secret.txt'))
    ok('junction 指到目录外必须拒', r.ok === false, JSON.stringify(r.path))
  } else {
    console.log('  ⚠️  建不了 junction（要权限），这条跳过 —— 没测过就是没测过')
  }
} else {
  symlinkSync(outside, join(allowed, 'link-out'))
  const r = resolveInRoots(cfg, join(allowed, 'link-out', 'secret.txt'))
  ok('符号链接指到目录外必须拒', r.ok === false, JSON.stringify(r.path))
}

console.log('\n⑥ 文件类型判断')
ok('txt 算文本', isTextPath('a.txt') === true)
ok('md 算文本', isTextPath('README.md') === true)
ok('json 算文本', isTextPath('x.json') === true)
ok('png 不算文本', isTextPath('a.png') === false)
ok('exe 不算文本', isTextPath('a.exe') === false)
ok('png 算图', isImagePath('a.png') === true)
ok('JPG 大写也算图', isImagePath('A.JPG') === true)
ok('txt 不算图', isImagePath('a.txt') === false)
ok('heic 算图（但内核不收）', isImagePath('a.heic') === true)
ok('png → image/png', sniffImageMime('a.png') === 'image/png')
ok('jpeg → image/jpeg', sniffImageMime('a.jpeg') === 'image/jpeg')
ok('HEIC → image/heic', sniffImageMime('b.HEIC') === 'image/heic')
ok('txt → 空', sniffImageMime('a.txt') === '')
ok('内核只收四种', KERNEL_IMAGE_MIMES.length === 4)
ok('内核不收 heic', !KERNEL_IMAGE_MIMES.includes('image/heic'))

console.log('\n⑦ statLocal / readLocalText / listLocalDir')
{
  const r = await statLocal(cfg, join(allowed, 'note.txt'))
  ok('stat 到文件', r.ok === true && r.isFile === true)
  ok('stat 报出大小', r.size === Buffer.byteLength('你好'))
  ok('stat 标出是文本', r.isText === true)
}
{
  const r = await statLocal(cfg, allowed)
  ok('stat 到目录', r.ok === true && r.isDir === true)
}
{
  const r = await statLocal(cfg, join(allowed, 'nope.txt'))
  ok('不存在的文件给明确话', r.ok === false && /没有这个文件/.test(r.message), r.message)
}
{
  const r = await statLocal(cfg, join(outside, 'secret.txt'))
  ok('stat 也被护栏挡住', r.ok === false && /不在允许的目录/.test(r.message), r.message)
}
{
  const r = await readLocalText(cfg, join(allowed, 'note.txt'))
  ok('读文本内容', r.ok === true && r.text === '你好')
}
{
  const r = await readLocalText(cfg, join(allowed, 'pic.png'))
  ok('图不当文本读', r.ok === false && /不是文本/.test(r.message), r.message)
}
{
  const r = await readLocalText(cfg, join(outside, 'secret.txt'))
  ok('读文本也被护栏挡住', r.ok === false && /不在允许的目录/.test(r.message), r.message)
}
{
  const r = await listLocalDir(cfg, allowed)
  ok('列目录成功', r.ok === true)
  ok('列出的条目里有 note.txt', (r.entries || []).some((e) => e.name === 'note.txt'))
  ok('列出的条目里有 sub 且标成目录', (r.entries || []).some((e) => e.name === 'sub' && e.dir === true))
  ok('目录排在文件前面', (r.entries || [])[0].dir === true)
}
{
  // 模块层的 listLocalDir 不负责「空路径 = 所有根」这件事 —— 那是工具层的分工。
  // 空路径必须老实拒绝，而不是自己猜一个目录出来。
  const r = await listLocalDir(cfg, '')
  ok('空路径在模块层被拒（不猜目录）', r.ok === false && /没给路径/.test(r.message), r.message)
}
{
  // 工具层的「不填路径」：把每个允许目录都列一遍。
  const t = buildLocalTools({
    getConfig: () => cfg, mcpFor: () => null,
    chatOfSession: () => ({ kind: 'dm', userId: 'helper', isAdmin: true }),
    log: { info() {}, warn() {}, debug() {}, error() {} },
  }).find((x) => x.name === 'wecom_list_local')
  const r = await t.execute({}, { agent: { session: { id: 's1' } } })
  ok('工具层不填路径也能列', r.ok === true && /note\.txt/.test(r.text || ''), JSON.stringify(r).slice(0, 160))
}
{
  const r = await listLocalDir(cfg, outside)
  ok('列目录也被护栏挡住', r.ok === false && /不在允许的目录/.test(r.message), r.message)
}
{
  const r = await listLocalDir(cfg, join(allowed, 'note.txt'))
  ok('拿文件当目录列会说明白', r.ok === false && /不是目录/.test(r.message), r.message)
}
ok('MAX_LIST 有上限', MAX_LIST > 0 && MAX_LIST <= 2000)

console.log('\n⑧ describeRoot（面板靠它显示「这个目录还在不在」）')
{
  const r = describeRoot(allowed)
  ok('存在的目录 exists=true', r.exists === true)
  ok('带 path 字段', typeof r.path === 'string' && r.path.length > 0)
}
{
  const r = describeRoot(join(base, 'not-there'))
  ok('不存在的目录 exists=false', r.exists === false)
}

console.log('\n⑨ 三个工具：形状与 adminOnly')
// 会话按「普通管理员私聊」造：访问档默认 ownerAdmin 时这一档才是「能用」的，
// 给 null 会被判成陌生人（social），下面的成功路径就全成了拒绝。
const adminChat = () => ({ kind: 'dm', userId: 'helper', isAdmin: true })
const tools = buildLocalTools({
  getConfig: () => cfg,
  mcpFor: () => null,
  chatOfSession: adminChat,
  log: { info() {}, warn() {}, debug() {}, error() {} },
})
const byName = Object.fromEntries(tools.map((t) => [t.name, t]))
ok('三个工具都在', ['wecom_read_local', 'wecom_list_local', 'wecom_send_local'].every((n) => byName[n]))
ok('三个都标了 adminOnly', tools.every((t) => t.adminOnly === true))
ok('读文件要 path', (byName.wecom_read_local.parameters.required || []).includes('path'))
ok('发文件要 path', (byName.wecom_send_local.parameters.required || []).includes('path'))
ok('列目录不强制要 path', !(byName.wecom_list_local.parameters.required || []).includes('path'))
ok('工具描述里写了「允许的目录」', /允许的目录/.test(byName.wecom_read_local.description))

console.log('\n⑩ 工具执行：护栏在工具这一层也生效（不只是模块函数）')
{
  const t = byName.wecom_read_local
  const r = await t.execute({ path: join(outside, 'secret.txt') }, { agent: { session: { id: 's1' } } })
  ok('越界读被拒', r.ok === false, JSON.stringify(r).slice(0, 120))
  ok('拒绝时不说文件内容', !JSON.stringify(r).includes('sk-xxx'))
}
{
  const t = byName.wecom_read_local
  const r = await t.execute({ path: join(allowed, 'note.txt') }, { agent: { session: { id: 's1' } } })
  ok('目录内读成功', r.ok === true, JSON.stringify(r).slice(0, 120))
  ok('返回里带正文', typeof r.text === 'string' && r.text.includes('你好'))
}
{
  const t = byName.wecom_list_local
  const r = await t.execute({}, { agent: { session: { id: 's1' } } })
  ok('列目录成功', r.ok === true)
  ok('列目录结果里有允许的根', JSON.stringify(r).includes('allowed'))
}
{
  // access=owner：工具挂得上，但管理员来用一律拒绝，并说清为什么。
  const offTools = buildLocalTools({
    getConfig: () => cfgWith('roots', [allowed], 'owner'),
    mcpFor: () => null, chatOfSession: () => ({ kind: 'dm', userId: 'helper', isAdmin: true }),
    log: { info() {}, warn() {}, debug() {}, error() {} },
  })
  const t = offTools.find((x) => x.name === 'wecom_read_local')
  ok('工具还在（挂载层管，不在这里删）', Boolean(t))
  const r = await t.execute({ path: join(allowed, 'note.txt') }, { agent: { session: { id: 's1' } } })
  ok('access=owner 时管理员被拒', r.ok === false)
  ok('拒绝时说清是权限收窄了', /限成|用不了/.test(r.message || ''), r.message)
}

console.log('\n⑪ 档位与 preset（挂载层的分工）')
// createHub 是唯一的真身：levelFor / presetFor 都是它的闭包，不单独导出。
// 这里直接建一个 hub 来问，比照抄一份规则再断言强得多 —— 抄的那份永远是对的。
const hub = createHub({
  ctx: { get: () => null },
  log: { info() {}, warn() {}, debug() {}, error() {} },
  getConfig: () => ({}),
})
ok('hub 导出了 levelFor / presetFor', typeof hub.levelFor === 'function' && typeof hub.presetFor === 'function')
ok('owner → wecom-owner', hub.presetFor('owner', {}) === 'wecom-owner')
ok('admin → wecom-admin', hub.presetFor('admin', {}) === 'wecom-admin')
ok('social → wecom-social', hub.presetFor('social', {}) === 'wecom-social')
{
  const c = { admins: [{ userid: 'boss', role: 'owner' }, { userid: 'helper', role: 'admin' }] }
  ok('主人私聊 = owner', hub.levelFor(c, { kind: 'dm', userId: 'boss' }) === 'owner')
  ok('普通管理员私聊 = admin', hub.levelFor(c, { kind: 'dm', userId: 'helper' }) === 'admin')
  ok('陌生人私聊 = social', hub.levelFor(c, { kind: 'dm', userId: 'who' }) === 'social')
  ok('管理员在群里也是 social', hub.levelFor(c, { kind: 'group', userId: 'helper' }) === 'social')
  ok('主人在群里也是 social', hub.levelFor(c, { kind: 'group', userId: 'boss' }) === 'social')
}

console.log('\n⑫ 配置默认值（老用户升上来必须是安全的）')
// normalize 是 config.js 的内部函数，对外只有 loadConfig / saveConfig ——
// 用 loadConfig 走真路径，顺带把「老配置没有这两个键」也验了。
{
  const { loadConfig, saveConfig } = await import('../src/core/config.js')
  const c = loadConfig()
  ok('默认 localFileScope = roots', c.features.localFileScope === 'roots')
  ok('默认 localFileAccess = ownerAdmin', c.features.localFileAccess === 'ownerAdmin')
  ok('默认目录表为空', Array.isArray(c.localFileRoots) && c.localFileRoots.length === 0)
  ok('默认状态下目录这层不通', localFsState(c).allowed === false)
  ok('DEFAULTS 里有这三个键', 'localFileAccess' in DEFAULTS.features
    && 'localFileScope' in DEFAULTS.features && 'localFileRoots' in DEFAULTS)
  ok('旧键已经不在 DEFAULTS 里', !('sendFileToUser' in DEFAULTS.features) && !('localFiles' in DEFAULTS.features))
  // 存一份乱写的进去，读回来必须被纠正
  const bad = saveConfig({ ...c, features: { ...c.features, localFileScope: '瞎写', localFileAccess: '瞎写' }, localFileRoots: [WIN ? 'C:\\' : '/', '', '  '] })
  ok('非法 scope 被纠正', bad.features.localFileScope === 'roots', bad.features.localFileScope)
  ok('非法 access 被纠正', bad.features.localFileAccess === 'ownerAdmin', bad.features.localFileAccess)
  ok('盘符根/空串被清掉', bad.localFileRoots.length === 0, JSON.stringify(bad.localFileRoots))
  const back = loadConfig()
  ok('落盘后再读还是干净的', back.localFileRoots.length === 0
    && back.features.localFileScope === 'roots' && back.features.localFileAccess === 'ownerAdmin')
}

console.log('\n⑬ 老配置迁移（升级上来的用户不能突然多出全盘权限）')
{
  // 迁移是 loadConfig 里做的（merge 之前），所以只能走真实路径验：
  // 直接写一份「升级前那种 config.json」，再 loadConfig 看会变成什么。
  const { loadConfig, CONFIG_FILE } = await import('../src/core/config.js')
  const { writeFileSync: wf, rmSync } = await import('node:fs')
  const target = CONFIG_FILE
  const cases = [
    { old: { sendFileToUser: 'off', localFiles: 'roots' }, access: 'owner', scope: 'roots' },
    { old: { sendFileToUser: 'admin', localFiles: 'roots' }, access: 'ownerAdmin', scope: 'roots' },
    { old: { sendFileToUser: 'all', localFiles: 'roots' }, access: 'all', scope: 'roots' },
    { old: { sendFileToUser: 'admin', localFiles: 'off' }, access: 'owner', scope: 'roots' },
    { old: { sendFileToUser: 'admin', localFiles: 'all' }, access: 'all', scope: 'all' },
    { old: { sendFileToUser: 'all', localFiles: 'all' }, access: 'all', scope: 'all' },
  ]
  for (const c of cases) {
    wf(target, JSON.stringify({ botId: 'x', features: c.old }), 'utf8')
    const got = loadConfig()
    ok(`旧 ${c.old.sendFileToUser}+${c.old.localFiles} → ${c.access}+${c.scope}`,
      got.features.localFileAccess === c.access && got.features.localFileScope === c.scope,
      `${got.features.localFileAccess}+${got.features.localFileScope}`)
    ok(`  旧键已被清掉（${c.old.sendFileToUser}+${c.old.localFiles}）`,
      !('sendFileToUser' in got.features) && !('localFiles' in got.features))
  }
  rmSync(target, { force: true })
}

console.log(`\n${fail === 0 ? '✅' : '❌'} 本机文件能力：${pass} 通过 ${fail} 失败`)
process.exit(fail ? 1 : 0)
