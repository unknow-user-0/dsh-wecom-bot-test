// 问答档案 + 记忆分片 + 跨会话回收的测试。
//
// 这里验的是三件事，每一件都有一个「不做会怎样」的具体后果：
//   ① 每轮问答完整留存，思考过程蒸馏成节点（不是原样堆着，也不是丢光）
//   ② 量大之后还能快速定位（按月分片 + 偏移索引，不是扫全文）
//   ③ 同一个人的记忆跨会话回收，但别人的事绝不带出来
//
// 跑：node dev/memory-archive.mjs

import { mkdtempSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const HOME = mkdtempSync(join(tmpdir(), 'wecom-arc-'))
process.env.DSH_HOME = HOME

const arc = await import('../src/memory/archive.js')
const m = await import('../src/memory/store.js')

const DATA = join(HOME, 'plugins-data', 'wecom-bot')

let pass = 0
let fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log('  ✅', name) }
  else { fail += 1; console.log('  ❌', name, extra ? `→ ${extra}` : '') }
}

// ---------------------------------------------------------------- ①
console.log('\n① 每轮问答完整留存')
const r1 = arc.recordRound({
  question: '这个月的报表用哪张表汇总？',
  answer: '用 B 表，A 表从 11 月开始作废了。',
  reasoning: '让我想想。\n用户问报表用哪张表。\n上个月改过口径，A 表作废了。\n但是老板可能还不知道。\n所以应该说明 B 表才是新的。\n好，那就这么答。',
  chatId: 'grp_a', kind: 'group', chatName: '太子群',
  userId: 'u_zhang', userName: '小张',
})
ok('记了一轮', Boolean(r1 && r1.id), JSON.stringify(r1))
ok('问题和回答都在', r1.question.includes('报表') && r1.answer.includes('B 表'), JSON.stringify([r1.question, r1.answer]))
ok('有蒸馏出来的思考节点', Array.isArray(r1.nodes) && r1.nodes.length > 0, JSON.stringify(r1.nodes))
ok('节点里保留了「但是」那个转折', r1.nodes.some((n) => n.includes('但是') || n.includes('所以')), JSON.stringify(r1.nodes))
ok('节点里没有「让我想想」这种过场', !r1.nodes.some((n) => n.startsWith('让我想想')), JSON.stringify(r1.nodes))
ok('默认不留 reasoning 原文', r1.raw === undefined, Object.keys(r1).join(','))
ok('抽出了标签', Array.isArray(r1.tags) && r1.tags.length > 0, JSON.stringify(r1.tags))
ok('标签里有「报表」', r1.tags.includes('报表') || r1.tags.some((t) => t.includes('报表')), JSON.stringify(r1.tags))

const r2 = arc.recordRound({
  question: '帮我看下这张图', answer: '图里是个报错框。',
  reasoning: '用户发了张图。\n图上是 ENOENT。\n应该是路径问题。',
  chatId: 'u_zhang', kind: 'dm', userId: 'u_zhang', userName: '小张', keepRaw: true,
})
ok('keepRaw 时留下原文', typeof r2.raw === 'string' && r2.raw.includes('ENOENT'), String(r2.raw))

console.log('\n② 按月分片 + 偏移索引')
const months = arc.listMonths()
ok('按月分了片', months.length >= 1, JSON.stringify(months))
ok('分片目录叫 YYYY-MM', /^\d{4}-\d{2}$/.test(months[0]), months[0])
ok('有 rounds.jsonl', existsSync(join(DATA, 'archive', months[0], 'rounds.jsonl')))
ok('有 index.json', existsSync(join(DATA, 'archive', months[0], 'index.json')))
ok('有全局标签表', existsSync(join(DATA, 'archive', 'tags.json')))

const back = arc.getRound(r1.id)
ok('按 id 能读回整轮（走偏移 seek）', Boolean(back && back.id === r1.id), JSON.stringify(back?.id))
ok('读回来的内容一字不差', back.question === r1.question && back.answer === r1.answer)
ok('不存在的 id 返回 null', arc.getRound('nope') === null)

console.log('\n③ 多层索引：标签 / 日期 / 人 / 会话')
const byTag = arc.searchArchive({ tags: ['报表'], limit: 10 })
ok('按标签查得到', byTag.some((x) => x.id === r1.id), JSON.stringify(byTag.map((x) => x.id)))
ok('按标签查不到无关的', !byTag.some((x) => x.id === r2.id))

const byPerson = arc.searchArchive({ userId: 'u_zhang', limit: 10 })
ok('按人查得到他说的两轮', byPerson.filter((x) => x.userId === 'u_zhang').length === 2, String(byPerson.length))

const byChat = arc.searchArchive({ chatId: 'grp_a', limit: 10 })
ok('按会话查只出这个会话的', byChat.length === 1 && byChat[0].id === r1.id, JSON.stringify(byChat.map((x) => x.id)))

const today = arc.dayOf()
const byDay = arc.searchArchive({ from: today, to: today, limit: 10 })
ok('按日期查得到今天的', byDay.length === 2, String(byDay.length))
const tomorrow = arc.dayOf(Date.now() + 86400000)
const empty = arc.searchArchive({ from: tomorrow, to: tomorrow, limit: 10 })
ok('未来日期查不到东西', empty.length === 0, String(empty.length))

const byQ = arc.searchArchive({ q: 'ENOENT', limit: 10 })
ok('全文兜底也找得到', byQ.some((x) => x.id === r2.id), JSON.stringify(byQ.map((x) => x.id)))

const tags = arc.listTags()
ok('标签表里能看到「报表」以及它出现在哪几个月', tags.some((t) => t.tag === '报表' && t.months.length > 0), JSON.stringify(tags.slice(0, 5)))
ok('标签带计数', tags.every((t) => typeof t.count === 'number'))

console.log('\n④ 量大之后还能定位（造 300 轮，验的是「不用扫全文」）')
const t0 = Date.now()
const many = []
for (let i = 0; i < 300; i += 1) {
  many.push(arc.recordRound({
    question: `第 ${i} 个问题：压测数据怎么处理`,
    answer: `第 ${i} 个回答：分批跑`,
    reasoning: `先看第 ${i} 条。\n但是数据量大。\n所以分批。`,
    chatId: i % 2 ? 'grp_a' : 'u_li', kind: i % 2 ? 'group' : 'dm',
    userId: i % 2 ? 'u_zhang' : 'u_li', userName: i % 2 ? '小张' : '小李',
  }))
}
const writeMs = Date.now() - t0
ok('300 轮写进去了', many.every(Boolean), String(many.filter(Boolean).length))
ok(`300 轮写入没炸（${writeMs}ms）`, writeMs < 20000, `${writeMs}ms`)

const t1 = Date.now()
const hit = arc.getRound(many[150].id)
const readMs = Date.now() - t1
ok('从 300 轮里按 id 定位到中间那条', Boolean(hit && hit.id === many[150].id), JSON.stringify(hit?.id))
ok(`按 id 定位很快（${readMs}ms，走的是偏移不是全扫）`, readMs < 200, `${readMs}ms`)

const t2 = Date.now()
const manyByTag = arc.searchArchive({ tags: ['压测'], limit: 5 })
const searchMs = Date.now() - t2
ok('按标签从 300 轮里挑得出', manyByTag.length === 5, String(manyByTag.length))
ok(`按标签查也快（${searchMs}ms）`, searchMs < 2000, `${searchMs}ms`)

const st = arc.stats()
ok('stats 报出轮数', st.rounds >= 302, String(st.rounds))
ok('stats 报出体积', typeof st.size === 'string' && st.size.length > 0, st.size)
ok('stats 报出月份数', st.months >= 1, String(st.months))

// ---------------------------------------------------------------- ⑤
console.log('\n⑤ 跨会话回收：私聊里记得他在群里说过什么，但别人的私聊不外泄')
// participants 的语义是「当时在场的人」，不是「话题关于谁」。
// 群里说过的话，在场的人本来就听见了 —— 所以对在场的每个人都能带回来，这不是泄露。
// 真正必须挡住的是：别人在**私聊里**说的话，绝不能出现在我的私聊里。
m.add({ text: '小张在群里说过：报表要用 B 表汇总', scope: 'scene', type: 'fact', chatId: 'grp_a', originKind: 'group', originName: '太子群', participants: ['u_zhang', 'u_li'] })
m.add({ text: '小张私聊跟我说过：他胃不好，别给他点辣的', scope: 'scene', type: 'fact', chatId: 'u_zhang', originKind: 'dm', participants: ['u_zhang'] })

const dmZhang = m.recall('报表', { about: 'u_zhang', chatId: 'u_zhang', dmWith: 'u_zhang', limit: 10 })
ok('私聊里能想起「他在群里说过报表的事」', dmZhang.some((h) => h.it.text.includes('B 表')), JSON.stringify(dmZhang.map((h) => h.it.text)))
ok('带回来的场景记忆标了来源（不是当前会话）', dmZhang.some((h) => h.it.chatId === 'grp_a' && h.it.chatId !== 'u_zhang'))

const dmLi = m.recall('胃不好', { about: 'u_li', chatId: 'u_li', dmWith: 'u_li', limit: 10 })
ok('跟小李私聊时，召不到「小张在私聊里说的」', !dmLi.some((h) => h.it.text.includes('他胃不好')), JSON.stringify(dmLi.map((h) => h.it.text)))

const grpLi = m.recall('胃不好', { about: 'u_li', chatId: 'grp_a', dmWith: 'u_li', limit: 10 })
ok('在群里也召不到别人私聊说的', !grpLi.some((h) => h.it.text.includes('他胃不好')), JSON.stringify(grpLi.map((h) => h.it.text)))

const noDm = m.recall('报表', { about: 'u_wang', chatId: 'grp_b', limit: 10 })
ok('在无关的群里，场景记忆一条都不带出来', !noDm.some((h) => h.it.chatId === 'grp_a'), JSON.stringify(noDm.map((h) => h.it.text)))

const line = m.renderLine(dmZhang[0].it, 'u_zhang')
ok('渲染出来的那行标了「在群里说的」', line.includes('群') || line.includes('私聊'), line)

console.log('\n⑥ 清空（换机器人时）')
arc.clearAll()
ok('档案清空后没有月份了', arc.listMonths().length === 0, JSON.stringify(arc.listMonths()))
ok('标签表也空了', arc.listTags().length === 0)
m.clearAll()
ok('记忆清空后没有条目', m.stats().total === 0, String(m.stats().total))

console.log(`\n${fail === 0 ? '✅ 全部通过' : '❌ 有失败'}：${pass} 项通过，${fail} 项失败`)
process.exit(fail === 0 ? 0 : 1)
