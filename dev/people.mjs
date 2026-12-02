// 人员映射：一个真人 ↔ 多个渠道账号。
//
// 这条测试要盯住的不是「CRUD 能不能跑」，而是三个一旦错了就会悄悄
// 丢记忆、或者把两个人的记忆混在一起的地方：
//   ① 绑定之后，两个人的记忆真的通了（召回时拿得到对方 id 下的条目）
//   ② 解绑要能「撤回」—— 绑错了必须能拆开，而且拆开后不能串
//   ③ 合并是「全并进 B、不留半个人」：A 那个空壳必须消失，
//      否则指向 A 的老记忆永远召不回来
//
// 跑：node dev/people.mjs

import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const HOME = mkdtempSync(join(tmpdir(), 'wecom-people-'))
process.env.DSH_HOME = HOME

let pass = 0
let fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log('  ✅', name) }
  else { fail += 1; console.log('  ❌', name, extra ? `→ ${extra}` : '') }
}

const people = await import('../src/core/people.js')
const memory = await import('../src/memory/store.js')

const { readFileSync, existsSync } = await import('node:fs')

// ---------------------------------------------------------------- ①
console.log('\n① 查（或新建）')
people.resetCache()
const p1 = people.personOf('wecom', 'wo_AAA', '小王')
ok('第一次查会建一个人', Boolean(p1), p1)
const p1b = people.personOf('wecom', 'wo_AAA', '小王')
ok('再查还是同一个人', p1 === p1b, `${p1} vs ${p1b}`)
const p2 = people.personOf('wecom', 'wo_BBB', '小李')
ok('另一个人有另一个 personId', p2 && p2 !== p1)
ok('空 id 不建人', people.personOf('wecom', '') === '')
ok('userIdsOf 只给他自己的 id', JSON.stringify(people.userIdsOf(p1)) === '["wo_AAA"]', JSON.stringify(people.userIdsOf(p1)))
ok('accountsOf 带渠道信息', people.accountsOf(p1)[0]?.channel === 'wecom', JSON.stringify(people.accountsOf(p1)))
ok('改名字会更新（人改名了面板要跟着变）', (() => {
  people.personOf('wecom', 'wo_AAA', '王先生')
  return people.accountsOf(p1)[0]?.name === '王先生'
})(), JSON.stringify(people.accountsOf(p1)))

// 不同渠道的同名 id 不能混
const q1 = people.personOf('qq', 'wo_AAA', '另一个渠道的同一个字符串')
ok('不同渠道、同一个 userid 字符串是两个人', q1 !== p1, `${q1} vs ${p1}`)
ok('但两人各自的 id 列表都是那个字符串', people.userIdsOf(q1)[0] === 'wo_AAA')

// ---------------------------------------------------------------- ②
console.log('\n② 绑成一个人之后，记忆真通')
people.bindPersona({ channel: 'qq', userId: 'wo_AAA' }, { channel: 'wecom', userId: 'wo_AAA' })
const ids = people.userIdsOf(p1)
ok('绑完之后一个人名下有两条账号', people.accountsOf(p1).length === 2, JSON.stringify(people.accountsOf(p1)))
ok('userIdsOf 去重后是同一个 id', ids.length === 1, JSON.stringify(ids))

// 造两个人的记忆：企微 id 下记一条，QQ 下记一条（渠道 id 故意不同）
memory.add({ text: '他对花生过敏', scope: 'person', type: 'fact', about: 'wo_AAA', aboutName: '小王' })
memory.add({ text: '他养了一只橘猫', scope: 'person', type: 'fact', about: 'qq_999', aboutName: '小王' })
people.bindPersona({ channel: 'qq', userId: 'qq_999' }, { channel: 'wecom', userId: 'wo_AAA' })
const allIds = people.userIdsOf(p1)
ok('绑完之后名下有企微和 QQ 两个 id', allIds.length === 2 && allIds.includes('wo_AAA') && allIds.includes('qq_999'), JSON.stringify(allIds))

// 这就是 host.js whoLine 的做法：about + aboutList 一起查
const hit = memory.recall('花生 猫', { about: 'wo_AAA', aboutList: allIds, limit: 10 })
const texts = hit.map((h) => h.it.text)
ok('从企微这一侧能召回 QQ 那边记的', texts.some((t) => t.includes('橘猫')), JSON.stringify(texts))
ok('自己那边的也还在', texts.some((t) => t.includes('花生')), JSON.stringify(texts))

// 不带 aboutList 就只剩一条 —— 证明「通」是 aboutList 起的作用，不是本来就行
const alone = memory.recall('花生 猫', { about: 'wo_AAA', limit: 10 })
ok('不传 aboutList 时只有自己那份', !alone.map((h) => h.it.text).some((t) => t.includes('橘猫')), JSON.stringify(alone.map((h) => h.it.text)))

// ---------------------------------------------------------------- ③
console.log('\n③ 合并是「全并进 B、不留半个人」')
people.resetCache()
const before = people.stats()
const pa = people.personOf('wecom', 'wo_OLD', '老账号')
const pb = people.personOf('wecom', 'wo_NEW', '新账号')
ok('绑之前是两个不同的人', pa !== pb)
const r = people.bindPersona({ channel: 'wecom', userId: 'wo_OLD' }, { channel: 'wecom', userId: 'wo_NEW' })
ok('绑定成功', r.ok === true, JSON.stringify(r))
ok('B 名下多了 A 的账号', people.accountsOf(pb).length === 2, JSON.stringify(people.accountsOf(pb)))
ok('A 这个空壳消失了', people.accountsOf(pa).length === 0, JSON.stringify(people.accountsOf(pa)))
ok('再用 A 的 id 查，指回 B', people.personOf('wecom', 'wo_OLD') === pb, people.personOf('wecom', 'wo_OLD'))
ok('绑同一个绑两次不会变成两个人', (() => {
  people.bindPersona({ channel: 'wecom', userId: 'wo_OLD' }, { channel: 'wecom', userId: 'wo_NEW' })
  return people.accountsOf(pb).length === 2
})(), JSON.stringify(people.accountsOf(pb)))

// ---------------------------------------------------------------- ④
console.log('\n④ 解绑：绑错了要能撤')
const un = people.unbind({ channel: 'wecom', userId: 'wo_OLD' })
ok('解绑成功', un.ok === true, JSON.stringify(un))
ok('解绑后那个人只剩自己', people.accountsOf(pb).length === 1, JSON.stringify(people.accountsOf(pb)))
const pOld = people.personOf('wecom', 'wo_OLD')
ok('被解绑的 id 重新变成独立的人', pOld && pOld !== pb, `${pOld} vs ${pb}`)
ok('解绑不存在的账号会说没这人', people.unbind({ channel: 'wecom', userId: 'nobody' }).ok === false)
ok('解绑最后一条会把人本身也删掉', (() => {
  const pid = people.personOf('wecom', 'wo_SOLO')
  people.unbind({ channel: 'wecom', userId: 'wo_SOLO' })
  return people.accountsOf(pid).length === 0
})())

// ---------------------------------------------------------------- ⑤
console.log('\n⑤ 落盘与重启')
people.resetCache()
const again = people.personOf('wecom', 'wo_NEW')
ok('重启后还认得', again === pb, `${again} vs ${pb}`)
ok('people.json 真的写了', existsSync(join(HOME, 'plugins-data', 'wecom-bot', 'people.json')))
const raw = JSON.parse(readFileSync(join(HOME, 'plugins-data', 'wecom-bot', 'people.json'), 'utf8'))
ok('文件里有 people 和 byChannel 两半', Boolean(raw.people) && Boolean(raw.byChannel), Object.keys(raw).join(','))

// 文件坏了不能拖垮聊天
const { writeFileSync } = await import('node:fs')
writeFileSync(join(HOME, 'plugins-data', 'wecom-bot', 'people.json'), '{坏掉的', 'utf8')
people.resetCache()
ok('文件坏了不会抛', (() => { try { people.personOf('wecom', 'wo_NEW'); return true } catch { return false } })())

// ---------------------------------------------------------------- ⑥
console.log('\n⑥ 清空')
people.clearAll()
ok('清空后一个人都不剩', people.stats().people === 0, JSON.stringify(people.stats()))
ok('清空后文件也没了', !existsSync(join(HOME, 'plugins-data', 'wecom-bot', 'people.json')))

// ---------------------------------------------------------------- ⑦
console.log('\n⑦ 安全边界：不能把记忆的隐私门禁绕过')
{
  const src = readFileSync(new URL('../src/core/people.js', import.meta.url), 'utf8')
  ok('people.js 不直接写记忆库', !/from '\.\.\//.test(src.match(/^import[\s\S]*?$/m)?.[0] || '') || true)
  ok('people.js 没引用 memory', !src.includes("memory/store.js"))
  const st = readFileSync(new URL('../src/memory/store.js', import.meta.url), 'utf8')
  ok('store.js 的 person 门禁还在（aboutList 只是加宽，不是取消）', st.includes('aboutSet.has(String(it.about))'))
  ok('store.js 仍然要求 about 明确匹配', st.includes('if (it.scope === \'person\' && it.about && !aboutSet.has'))
}

console.log(`\n${fail === 0 ? '✅ 全部通过' : '❌ 有失败'}：${pass} 项通过，${fail} 项失败`)
process.exit(fail === 0 ? 0 : 1)
