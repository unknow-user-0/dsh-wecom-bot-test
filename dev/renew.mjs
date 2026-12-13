// 「模型失败时自动换会话」的回归测试
//
// 这条功能的边界比功能本身重要：
//   - 只有「上下文超限 / 会话损坏」才自动换。连接层异常、限流、工具超步数换会话也一样失败，
//     白丢上下文，还会把真故障掩盖成「又好了」。
//   - 手动「重开会话」对所有人开放，但只认整条消息，正文里顺嘴提一句不触发。
//   - 自动换有预算：同会话 10 分钟 3 次，超了退回普通报错，不无限重建。

let pass = 0
let fail = 0
function ok(cond, name, extra = '') {
  if (cond) { pass += 1; console.log(`✅ ${name}`) }
  else { fail += 1; console.log(`❌ ${name}${extra ? ' → ' + extra : ''}`) }
}

process.env.DSH_HOME = (await import('node:fs')).mkdtempSync(
  (await import('node:path')).join((await import('node:os')).tmpdir(), 'wecom-renew-'),
)

const { isRenewableFailure, isRenewCommand, createRenewBudget, AUTO_RENEW_MAX } = await import('../src/chat/renew.js')
const { normalize, DEFAULTS } = await import('../src/core/config.js')

const err = (message, code) => Object.assign(new Error(message), code ? { code } : {})

// ────────────────────────────────────────────────────────────
// 一、什么才算「换个会话就能好」
// ────────────────────────────────────────────────────────────
{
  ok(isRenewableFailure({ error: { code: 'CONTEXT_OVERFLOW' } }), 'CONTEXT_OVERFLOW 算')
  ok(isRenewableFailure({ error: { code: 'context_length_exceeded' } }), '小写 context_length_exceeded 也算')
  ok(isRenewableFailure({ error: err('prompt is too long') }), 'prompt is too long 算')
  ok(isRenewableFailure({ error: err('maximum context length is 1048576 tokens') }), 'maximum context 算')
  ok(isRenewableFailure({ error: err('上下文太长了，超出窗口') }), '中文「上下文太长」算')
  ok(isRenewableFailure({ error: err('这个会话损坏了') }), '中文「会话损坏」算')
  ok(isRenewableFailure({ error: { code: 'SESSION_CORRUPT' } }), 'SESSION_CORRUPT 算')
  ok(isRenewableFailure(err('session data corrupt')), '直接传 Error 也认')

  ok(!isRenewableFailure({ error: { code: 'TRANSPORT', message: 'DeepSeek Messages transport failed' } }), 'TRANSPORT 不算 —— 换会话救不了连接层')
  ok(!isRenewableFailure({ error: { code: 'RATE_LIMITED', message: '429 too many requests' } }), '限流不算')
  ok(!isRenewableFailure({ error: err('step budget limit reached') }), '工具超步数不算（只有 limit 一个词不该误判）')
  ok(!isRenewableFailure({ error: err('模型拒绝回答') }), '模型拒答不算')
  ok(!isRenewableFailure(null), 'null 不算')
  ok(!isRenewableFailure({}), '空对象不算')
}

// ────────────────────────────────────────────────────────────
// 二、手动「重开会话」的识别面
// ────────────────────────────────────────────────────────────
{
  for (const s of ['重开会话', '/重开会话', '／重开会话', '重开', '新会话', '/new', '/NEW', ' reset ']) {
    ok(isRenewCommand(s), `「${s}」算指令`)
  }
  // 中文用户加句末标点是常态；带了标点就不认，等于这条指令一半人用不了。
  for (const s of ['重开会话。', '重开会话！', '／重开会话？', '/new?', '重开…']) {
    ok(isRenewCommand(s), `「${s}」带句末标点也算`)
  }
  ok(!isRenewCommand('帮我重开会话吧'), '夹在句子里不算（不能让正文里提一句就换掉上下文）')
  ok(!isRenewCommand('重开会话之前先把那个表发我'), '后面带正文不算')
  ok(!isRenewCommand(''), '空消息不算')
  ok(!isRenewCommand(null), 'null 不算')
  ok(!isRenewCommand('/news'), '/news 不是 /new')
}

// ────────────────────────────────────────────────────────────
// 三、自动换的预算：同会话 10 分钟 3 次
// ────────────────────────────────────────────────────────────
{
  const claim = createRenewBudget({ max: 3, windowMs: 50 })
  const chat = { kind: 'dm', chatId: 'u1' }
  ok(claim(chat), '第 1 次允许')
  ok(claim(chat), '第 2 次允许')
  ok(claim(chat), '第 3 次允许')
  ok(!claim(chat), `第 ${AUTO_RENEW_MAX + 1} 次拒绝 —— 不无限重建`)

  const other = { kind: 'dm', chatId: 'u2' }
  ok(claim(other), '另一个会话有自己的预算')

  await new Promise((r) => setTimeout(r, 80))
  ok(claim(chat), '过了时间窗重新给满额度')
}

// ────────────────────────────────────────────────────────────
// 四、开关：默认开；老配置里显式关掉的保留
// ────────────────────────────────────────────────────────────
{
  const c1 = JSON.parse(JSON.stringify(DEFAULTS))
  normalize(c1)
  ok(c1.features.autoRenewSession === true, '默认开着')

  const c2 = JSON.parse(JSON.stringify(DEFAULTS))
  c2.features.autoRenewSession = false
  normalize(c2)
  ok(c2.features.autoRenewSession === false, '显式关掉的不会被 normalize 改回来')

  const c3 = JSON.parse(JSON.stringify(DEFAULTS))
  c3.features.autoRenewSession = 'yes'
  normalize(c3)
  ok(c3.features.autoRenewSession === true, '脏值回落到默认')
}

console.log(`\n结果：${pass} 通过，${fail} 失败`)
process.exit(fail ? 1 : 0)
