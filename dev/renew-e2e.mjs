// 端到端：模型失败时自动换会话（+ 手动「重开会话」）
//
// 和 dev/renew.mjs 的区别：那个测「认不认得出来」，这个测「认出来之后真的换了」——
// 假企微 + 假宿主 + 真插件，第一轮故意用 CONTEXT_OVERFLOW 结束，
// 断言：新会话被建出来、那条消息在新会话里重放、回复里交代了「换了新会话」。

import { startFakeWecom } from './fake-wecom.js'
import { createFakeHost } from './fake-host.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = 18101
const WS = `ws://127.0.0.1:${PORT}`

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'wecom-renew-e2e-'))
process.env.DSH_WECOM_WS_URL = WS

const problems = []
const ok = (cond, name, extra = '') => {
  if (cond) console.log(`✅ ${name}`)
  else { problems.push(name + (extra ? ' → ' + extra : '')); console.log(`❌ ${name}${extra ? ' → ' + extra : ''}`) }
}

const server = startFakeWecom({ port: PORT })
await server.listen()

const host = createFakeHost({
  replyText: '收到，我在。',
  // 第 1 轮：上下文超限（确定性故障 → 应自动换会话并重放）
  // 第 2 轮起：正常完成
  turnPlan: [
    { kind: 'error', error: { code: 'CONTEXT_OVERFLOW', message: 'prompt is too long: 1048576 tokens' } },
    { kind: 'completed' },
  ],
})
const mod = await import('../src/host.js')
const dispose = mod.apply(host.ctx)

await host.callRoute('/wecom-bot/api/save', {
  enabled: true,
  botId: 'bot-renew',
  secret: 'secret-renew',
  accessMode: 'whitelist',
  allow: { users: [{ userid: 'u-renew', name: '测试员' }], groups: [] },
})

for (let i = 0; i < 40 && !server.subscribed; i++) await new Promise((r) => setTimeout(r, 150))
ok(server.subscribed, '假企微订阅成功')

const feed = (text) => fetch(`http://127.0.0.1:${PORT}/inbound`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ text, userid: 'u-renew', chattype: 'single' }),
}).then((r) => r.json())

async function repliesAtLeast(n, timeoutMs = 25000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    await new Promise((r) => setTimeout(r, 200))
    const log = await fetch(`http://127.0.0.1:${PORT}/log`).then((r) => r.json())
    const texts = (log.responded || [])
      .map((r) => r?.body?.markdown?.content || '')
      .filter((t) => t && t !== 'emmm...')
    if (texts.length >= n) return texts
  }
  const log = await fetch(`http://127.0.0.1:${PORT}/log`).then((r) => r.json())
  return (log.responded || []).map((r) => r?.body?.markdown?.content || '')
}

// ── 场景一：第一轮 CONTEXT_OVERFLOW → 自动换会话 + 重放 ──
const createdBefore = host.createCalls.length
await feed('在吗')
const texts = await repliesAtLeast(1)

ok(host.createCalls.length === createdBefore + 2, '先建会话、失败后再换一个（共 2 个）', `createCalls=${host.createCalls.length}`)
ok(texts.some((t) => t.includes('上下文塞满了')), '回复里交代了「换了新会话」', JSON.stringify(texts))
ok(texts.some((t) => t.includes('收到')), '重放后正常回复了', JSON.stringify(texts))

const newSid = host.createCalls[host.createCalls.length - 1]?.sessionId
const newRec = host.sessions.get(newSid)
ok(newRec && newRec.prompts.length === 1, '那条消息在新会话里重放了一次', newRec ? `prompts=${newRec.prompts.length}` : '没有新会话')
ok(newRec?.prompts?.[0]?.content?.some?.((c) => c.type === 'text' && c.text.includes('在吗')), '重放的就是用户那条原文')

// ── 场景二：手动「重开会话」 ──
const createdAfterAuto = host.createCalls.length
await feed('重开会话')
const texts2 = await repliesAtLeast(2)

ok(host.createCalls.length === createdAfterAuto + 1, '手动指令又换了一个会话', `createCalls=${host.createCalls.length}`)
ok(texts2.some((t) => t.includes('换了新会话') && !t.includes('上下文塞满了')), '手动换会话有回话', JSON.stringify(texts2))

// ── 场景三：正文里顺嘴提一句不能触发 ──
const createdBeforeChat = host.createCalls.length
await feed('我刚才说重开会话是因为那个会话太卡了，你继续')
await repliesAtLeast(3)
ok(host.createCalls.length === createdBeforeChat, '正文里提到「重开会话」不触发换会话', `createCalls=${host.createCalls.length}`)

console.log('')
if (problems.length) {
  console.log('❌ 失败：')
  for (const p of problems) console.log('   - ' + p)
  console.log('\n插件日志：')
  for (const l of host.log) console.log('   ' + l)
} else {
  console.log('✅ 自动换会话 + 手动重开会话 全链路通过')
}

try { dispose?.() } catch {}
await server.close()
process.exit(problems.length ? 1 : 0)
