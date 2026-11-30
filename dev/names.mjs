// 名字这件事的三条链路：
//   1) 入站剥 @ 前缀（传输层，不进认知层）
//   2) 系统提示里声明旧名字（历史消息里的残留 @ 不变成陌生人）
//   3) 人格增删（以前删不掉、删完不切回、新建会静默覆盖同名卡）
//
// 这三条以前都没测过。名字冲突是最容易「看着能用、群里就翻车」的地方，
// 所以这里把边界钉死。

import { stripMention, peelMention, normalizeInbound } from '../src/chat/inbound.js'
import { rulesText, personaText, listPersonas, createPersona, deletePersona, savePersona, readPersona, setPersonasDir } from '../src/persona/personas.js'
import { merge, DEFAULTS } from '../src/core/config.js'
import { mkdtempSync, writeFileSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// 人格测试必须在临时目录里跑 —— 以前直接打真实数据目录，
// 一条断言写错就把用户手写的人格永久删掉了（unlinkSync 绕过回收站）。
setPersonasDir(mkdtempSync(join(tmpdir(), 'wecom-personas-')))

let pass = 0
let fail = 0
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✅ ${name}`) }
  else { fail++; console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`) }
}

function eq(name, actual, want) {
  check(name, actual === want, `实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(want)}`)
}

console.log('\n① 剥离：正常情况')
eq('精确名字 + 空格', stripMention('@海棠 你好', '海棠'), '你好')
eq('精确名字 + 无空格', stripMention('@海棠你好', '海棠'), '你好')
eq('精确名字 + 全角空格', stripMention('@海棠　你好', '海棠'), '你好')
eq('精确名字 + 冒号', stripMention('@海棠: 你好', '海棠'), '你好')
eq('只有 @ 加名字', stripMention('@海棠', '海棠'), '')
eq('私聊文本不以 @ 开头', stripMention('你好啊', '海棠'), '你好啊')
eq('空文本', stripMention('', '海棠'), '')

console.log('\n② 剥离：边界（群聊必然 @ 机器人，所以配了名字就是安全剥）')
eq('配置过时/没配名字时，@后面超过 2 字才兜底剥', stripMention('@海棠花 开了', '海棠花'), '开了')
eq('配了 1 个字的短名，按前缀剥（群聊必然在 @ 机器人，这是安全的）', stripMention('@李老师说这事', '李'), '老师说这事')

// ---- ④d 剥完可不可信（peelMention 的 doubt）----
// 「改了名之后第一条带尾巴」是故意的取舍，但插件当场就能看出来 ——
// 不需要猜。这里把「什么时候算可疑」钉死，否则放宽成「剥完还剩字就报警」
// 会把每一句「@海棠你好」（本来就是正文贴着名字）都误报。
check('名字后跟空格：干净，不算可疑', peelMention('@海棠 你好', '海棠').doubt === null)
check('名字后跟冒号：干净', peelMention('@海棠: 你好', '海棠').doubt === null)
// 「@海棠花 你好」现在的契约是：**剥干净 + 把可能多剥的字交出来**。
// 为什么不是「留着尾巴报可疑」：留着半截名字喂模型，它每条都得面对一个
// 莫名其妙的开头；而我们**知道**自己多剥了哪几个字，交出去它就能还原。
// 丢字比丢上下文好修，而且这只会发生在改名后的第一条（同一条会把新名字学走）。
check('名字比配置里的长：剥干净，并交出多剥的那个字', (() => {
  const d = peelMention('@海棠花 你好', '海棠').doubt
  return d && d.name === '海棠' && d.rest === '花' && d.eaten === true
})(), JSON.stringify(peelMention('@海棠花 你好', '海棠').doubt))
check('只 @ 名字不跟正文：不可疑（不是残留，是没说话）', peelMention('@海棠', '海棠').doubt === null)
check('兜底分支不报可疑（它本来就吃到分隔符）', peelMention('@很久以前的名字 你好', '').doubt === null)
check('不按 @ 开头的文本：不可疑', peelMention('你好', '海棠').doubt === null)
check('数组里短名字命中时也会报可疑（长名字没配上）', (() => {
  const d = peelMention('@海棠花 你好', ['海棠', '别的']).doubt
  return d && d.rest === '花' && d.eaten === true
})())
eq('peelMention 与 stripMention 结果必须一致（同一套规则）', peelMention('@海棠花 你好', '海棠').text, stripMention('@海棠花 你好', '海棠'))
check('normalizeInbound 把可疑线索透出来', (() => {
  const f = { body: { chattype: 'group', chatid: 'g1', from: { userid: 'u1' }, msgtype: 'text', text: { content: '@海棠花 你好' }, msgid: 'm1' } }
  const m = normalizeInbound(f, { botName: ['海棠'] })
  return m.mentionDoubt && m.mentionDoubt.rest === '花'
})(), JSON.stringify(normalizeInbound({ body: { chattype: 'group', chatid: 'g1', from: { userid: 'u1' }, msgtype: 'text', text: { content: '@海棠花 你好' }, msgid: 'm1' } }, { botName: ['海棠'] }).mentionDoubt))
check('干净消息的 mentionDoubt 是 null', (() => {
  const f = { body: { chattype: 'group', chatid: 'g1', from: { userid: 'u1' }, msgtype: 'text', text: { content: '@海棠 你好' }, msgid: 'm2' } }
  return normalizeInbound(f, { botName: ['海棠'] }).mentionDoubt === null
})())
eq('没配名字时，@后面只有 1 个字就不剥（宁可不剥也不吃用户的话）', stripMention('@李 说这事', ''), '@李 说这事')
eq('没配名字、@后面 1 个字，不动', stripMention('@A 你好', ''), '@A 你好')
eq('未配置名字时兜底剥 2 字以上的 @', stripMention('@某某机器人 你好', ''), '你好')
eq('保留正文里后面的 @', stripMention('@海棠 你去问问@季游', '海棠'), '你去问问@季游')
// 这条以前是「多剥一个字交给上层」的反例，现在反过来了：
// 名字后面被**分隔符**收尾，说明「@海棠花 」是一个完整的称呼（企微插 @ 时
// 一定在名字后面带分隔符），所以按长的剥干净，多剥掉的那个字交给 doubt 还原。
eq('名字后面被分隔符收尾时按长的剥干净（改名后第一条就干净）', stripMention('@海棠花 开了', '海棠'), '开了')
eq('多剥的那个字不丢，交给 doubt', peelMention('@海棠花 开了', '海棠').doubt?.rest, '花')
eq('名字后面没分隔符时不多剥（分不清就不吃用户的话）', stripMention('@海棠花', '海棠'), '花')
eq('名字后面没分隔符且没正文多余时也不报可疑残留', peelMention('@海棠花', '海棠').doubt?.eaten, false)

console.log('\n③ 剥离：配置过时（名字对不上）也不能卡死')
eq('名字过时，兜底剥掉开头 @', stripMention('@旧名字 你好', '新名字'), '你好')

console.log('\n④ normalizeInbound 只在群聊 text 上剥')
const groupFrame = { body: { chattype: 'group', chatid: 'g1', from: { userid: 'u1' }, msgtype: 'text', text: { content: '@海棠 在吗' } }, headers: { req_id: 'r1' } }
const dmFrame = { body: { chattype: 'single', from: { userid: 'u1' }, msgtype: 'text', text: { content: '@海棠 在吗' } }, headers: { req_id: 'r2' } }
eq('群聊剥掉', normalizeInbound(groupFrame, { botName: '海棠' }).text, '在吗')
eq('单聊不动（单聊本来就没 @ 这回事，出现 @ 是在说别人）', normalizeInbound(dmFrame, { botName: '海棠' }).text, '@海棠 在吗')
const onlyAt = { body: { chattype: 'group', chatid: 'g1', from: { userid: 'u1' }, msgtype: 'text', text: { content: '@海棠 ' } }, headers: {} }
eq('只 @ 不说话', normalizeInbound(onlyAt, { botName: '海棠' }).text, '[对方只 @ 了一下，没说话]')
const imgFrame = { body: { chattype: 'group', chatid: 'g1', from: { userid: 'u1' }, msgtype: 'image' }, headers: {} }
eq('图片消息不做剥离', normalizeInbound(imgFrame, { botName: '海棠' }).text, '[图片]')

console.log('\n④b 学名字：@ 前缀要抽得出来，两种名字一起认')
// 这一段是「群里 @ 了它但名字没学到」的回归测试。老代码有三个坑：
//   1) host.js 的守卫是「没配 botName 才学」→ 配过名字的人永远学不到（企微后台改名后完全瞎）
//   2) 抽名字的正则遇到标点就截断、遇到纯 @ 也算，和剥前缀用的是同一个
//   3) 剥前缀只认配置里那一个名字，学到的名字用不上
eq('学到名字（正常）', normalizeInbound(groupFrame).mentionName, '海棠')
eq('只 @ 不说话也算（那同样是别人怎么称呼它）', normalizeInbound(onlyAt).mentionName, '海棠')
eq('名字带标点不要被截断', normalizeInbound({ body: { chattype: 'group', chatid: 'g1', from: { userid: 'u1' }, msgtype: 'text', text: { content: '@海棠(机器人) 你好' } }, headers: {} }).mentionName, '海棠(机器人)')
eq('名字带全角空格结尾要剥干净', normalizeInbound({ body: { chattype: 'group', chatid: 'g1', from: { userid: 'u1' }, msgtype: 'text', text: { content: '@海棠\u3000你好' } }, headers: {} }).mentionName, '海棠')
eq('单聊不学名字', normalizeInbound(dmFrame).mentionName, '')
eq('图片消息不学名字', normalizeInbound(imgFrame).mentionName, '')
eq('@后面只有一个字不学（更像正文）', normalizeInbound({ body: { chattype: 'group', chatid: 'g1', from: { userid: 'u1' }, msgtype: 'text', text: { content: '@李 在吗' } }, headers: {} }).mentionName, '')

console.log('\n④c 剥前缀：配的名字 + 学到的名字一起试')
eq('改名后按学到的名字剥（配的那个过时了）', stripMention('@新名字 你好', ['旧名字', '新名字']), '你好')
eq('两个名字都在时按长的剥（@海棠花 不能被剥成「花」）', stripMention('@海棠花 开了', ['海棠', '海棠花']), '开了')
eq('什么都没配就退回兜底', stripMention('@某某 你好', ['', '']), '你好')
eq('传单个字符串也照旧能用', stripMention('@海棠 你好', '海棠'), '你好')


console.log('\n⑤ 系统提示：名字是名牌，不是身份')
// 不能说「你叫 X」（身份句式，跟人格里的自称平级，会打架），
// 但也不能把名字整个捂住 —— 别人喊海棠它得知道在喊自己。
const base = merge(DEFAULTS, { admins: [{ userid: 'u1', name: '季游' }], botName: '海棠', botNameAliases: [] })
const rules = rulesText('owner', base)
check('没有「你叫「海棠」」这种身份句式', !/你叫「?海棠/.test(rules), rules.slice(0, 200))
check('把企微名字说成名牌', rules.includes('那是你的名牌'), rules.slice(0, 300))
check('明说名牌不等于本人', rules.includes('名牌不等于本人'))
check('被问「海棠是谁」时知道怎么答', rules.includes('有人问「海棠是谁」'))
check('别人喊名字要答应，别解释', rules.includes('正常答应，不用解释'))
check('别主动聊两个名字', rules.includes('别主动跟人聊'))
check('说明 @ 前缀已替它去过', rules.includes('我们已经替你去掉了'))
check('说明残留 @ 是在说别人', rules.includes('那是在说别人'))

console.log('\n⑥ 系统提示：旧名字被声明为别名')
const renamed = merge(DEFAULTS, { admins: [{ userid: 'u1', name: '季游' }], botName: 'BT', botNameAliases: ['海棠'] })
const r2 = rulesText('owner', renamed)
check('声明了旧名字', r2.includes('以前在企业微信里叫过「海棠」'), r2.slice(0, 300))
check('说明 @旧名 也是叫它自己', r2.includes('@海棠'))
check('要求别主动提旧名字', r2.includes('内部信息'))

console.log('\n⑦ 系统提示：没有别名时不出现那段')
check('无别名不提改名', !rules.includes('以前在企业微信里叫过'))
const noNameCfg = merge(DEFAULTS, { admins: [{ userid: 'u1', name: '季游' }], botName: '', botNameAliases: [] })
const noNameRules = rulesText('owner', noNameCfg)
check('没配名字时整段名牌说明都不出现', !noNameRules.includes('那是你的名牌'), noNameRules.slice(0, 200))

console.log('\n⑧ personaText：只有人格显式写了 {{name}} 才注入名字')
// 内置人格第 6 行有「你是{{name}}」，所以配了名字就会被替换进去 —— 这是它的设计。
const withName = personaText({ persona: { current: 'default' }, botName: '海棠' })
check('内置卡写了 {{name}}，会注入', withName.includes('你是海棠'), withName.slice(0, 120))
const noName = personaText({ persona: { current: 'default' }, botName: '' })
check('没配名字时 {{name}} 不会变成空字符串留个洞', !noName.includes('你是，'), noName.slice(0, 120))
check('没配名字时兜底成「我」', noName.includes('你是我'), noName.slice(0, 120))

console.log('\n⑨ 人格增删')
const made = createPersona('test-card-1', { name: '测试卡', body: '我是测试卡的正文。' })
check('能新建', made.ok === true, JSON.stringify(made))
const dup = createPersona('test-card-1', { name: '又一个', body: 'x' })
check('同名再新建会被挡（不静默覆盖）', dup.ok === false, JSON.stringify(dup))
const gone = deletePersona('test-card-1')
check('能删除', gone.ok === true, JSON.stringify(gone))
check('删除前留了备份，且备份里是原文', (() => {
  try { return readFileSync(gone.backup, 'utf8').includes('我是测试卡的正文。') } catch { return false }
})(), JSON.stringify(gone.backup))
const goneAgain = deletePersona('test-card-1')
check('删不存在的卡返回 ok:false 而不是 undefined', goneAgain.ok === false && typeof goneAgain.reason === 'string', JSON.stringify(goneAgain))
const delBuiltin = deletePersona('default')
check('内置卡删不掉，且给出理由', delBuiltin.ok === false && /内置/.test(delBuiltin.reason || ''), JSON.stringify(delBuiltin))
check('内置卡确实还在', listPersonas().some((p) => p.id === 'default'))
const weird = deletePersona('../../etc/passwd')
check('id 里的路径符号被清掉，不会越界删', weird.ok === false, JSON.stringify(weird))

console.log('\n⑩ frontmatter 不被标题写坏')
// frontmatter 逐行解析，标题里一个换行就能把后面几行挤成元数据；
// 标题里写「---」更狠，直接把正文整段当元数据丢掉。
savePersona('evil', { name: '我的卡\n---\ntags: [x]\n第二行', body: '正文第一行\n---\n正文还在吗' })
const evil = readPersona('evil')
check('标题里的换行被压成一行', !evil.name.includes('\n'), JSON.stringify(evil.name))
check('标题里的 --- 不会把正文切掉', evil.body.includes('正文还在吗'), evil.body)
savePersona('blank', { name: '\n\n  \n', body: 'x' })
check('标题全是空白时兜底成 id', readPersona('blank').name === 'blank', readPersona('blank').name)
savePersona('tagged', { name: 'T', tags: ['a,b', 'c]d', 'ok'], body: 'x' })
check('tags 里的逗号方括号被清掉，不会解析乱', readPersona('tagged').tags.join('/') === 'ab/cd/ok', JSON.stringify(readPersona('tagged').tags))

console.log(`\n${fail === 0 ? '✅ 全部通过' : '❌ 有失败'}：${pass} 项通过，${fail} 项失败\n`)
process.exit(fail === 0 ? 0 : 1)
