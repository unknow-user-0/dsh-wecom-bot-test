// 会话自愈：判断「换个会话就能好」的故障，以及手动重开的指令。
//
// 为什么不是「模型一失败就换」（2026-12-13 定的口径）：
//   失败分两类。连接层异常（TRANSPORT）、限流、工具超步数、模型拒答 —— 换会话一样失败，
//   只会白白丢掉这一轮的上下文，还会把真故障掩盖成「又好了」。
//   真正「换个会话就能好」的只有两类确定性故障：
//     1. 上下文超限：旧会话的历史已经塞不进窗口，原地重试永远是超限
//     2. 会话本身坏掉：文件损坏、恢复不出来
//   所以自动重开只认这两类；其余失败仍然照旧回话让用户重试。
//   手动指令对所有人开放 —— 用户比任何自动判断都更清楚「这个会话不对劲」。

/** 各内核/服务端可能给的作品码，统一收在这儿 */
const RENEWABLE_CODES = new Set([
  'CONTEXT_OVERFLOW',
  'CONTEXT_LENGTH_EXCEEDED',
  'CONTEXT_TOO_LONG',
  'CONTEXT_WINDOW_EXCEEDED',
  'MAX_TOKENS_EXCEEDED',
  'PROMPT_TOO_LONG',
  'context_length_exceeded',
  'context_window_exceeded',
  'SESSION_CORRUPT',
  'SESSION_INVALID',
  'SESSION_NOT_FOUND',
])

/**
 * 文案兜底。错误码各家不统一（有的内核根本不给 code），所以文字也要认。
 * 宁可漏判（回一句「再试一次」）也不能误判 —— 误判会在一次普通的网络抖动里
 * 把用户的上下文清掉，那个代价比多试一次大得多。
 */
const RENEWABLE_TEXT = new RegExp(
  [
    'context[\\s_-]*(length|window|limit)',
    'too many tokens',
    'maximum context',
    'prompt is too long',
    '上下文.{0,8}(超|过长|满了|上限)',
    '会话.{0,8}(损坏|坏了|不存在|丢失|恢复不了)',
    'session.{0,12}(corrupt|invalid|not found|missing)',
  ].join('|'),
  'i',
)

/**
 * reason 是 DSH 的 turn/end 里的失败原因；也接受直接传一个 Error。
 * @param {object|Error|null} reason
 */
export function isRenewableFailure(reason) {
  if (!reason) return false
  const err = reason.error || reason.failure || (reason instanceof Error ? reason : {})
  const code = String(err?.code || reason.code || '')
  if (code && RENEWABLE_CODES.has(code)) return true
  const text = [err?.message, reason.message].filter(Boolean).join(' ')
  return RENEWABLE_TEXT.test(text)
}

/** 手动重开：/重开会话、重开会话、/new、新会话皆可 */
const COMMAND = /^[/／]?(重开会话|重新开会话|重开|新会话|new|reset)$/i

/**
 * 这条消息是不是「重开会话」指令。
 * 只认整条消息，不做包含匹配 —— 正文里提一句「重开会话」不该触发。
 */
export function isRenewCommand(text) {
  // 中文用户习惯在句末加句号、感叹号：「重开会话。」「重开会话！」都该认。
  // 只剥句末标点，不剥中间的 —— 「重开会话之前先把表发我」仍然不算。
  const t = String(text || '').trim().replace(/[。．.!！?？~～…]+$/u, '').trim()
  if (!t || t.length > 12) return false
  return COMMAND.test(t)
}

/** 自动重开的次数上限与时间窗（同一个会话） */
export const AUTO_RENEW_MAX = 3
export const AUTO_RENEW_WINDOW_MS = 10 * 60 * 1000

/**
 * 自动重开的预算：同一个企微会话在一个时间窗内最多换几次。
 *
 * 为什么要有（而不是「失败就换」）：换完还失败说明不是「换个会话就好」的问题，
 * 再换就是无限重建 —— 侧栏刷满孤儿会话，用户看到的是「机器人疯了」。
 * 超预算之后退回普通报错，把判断权交回人。
 */
export function createRenewBudget({ max = AUTO_RENEW_MAX, windowMs = AUTO_RENEW_WINDOW_MS } = {}) {
  const budget = new Map()
  return function claim(chat) {
    const key = `${chat?.kind || ''}:${chat?.chatId || ''}`
    const now = Date.now()
    const rec = budget.get(key) || { count: 0, at: 0 }
    if (now - rec.at > windowMs) rec.count = 0
    if (rec.count >= max) return false
    rec.count += 1
    rec.at = now
    budget.set(key, rec)
    return true
  }
}
