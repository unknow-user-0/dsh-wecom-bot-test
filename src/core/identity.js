// 身份切分：换机器人（botId）之后，上一台的身份不能带过来。
//
// 为什么需要这个文件：
//   插件的配置里，人和机器人的绑定关系是「userid → 权限」。而 userid 的形态
//   取决于机器人归属 —— 成员建的机器人拿到的 `from.userid` 是加密串，企业
//   创建者建的拿到的是后台明文 UserID（形如 JiYou）。同一个企业在两种机器人下
//   看到的 userid 完全不是一套，指向的甚至不是同一个人。
//   所以「换了 botId 但沿用旧的管理员名单」不是「配置没更新」这种小毛病：
//   它会让 A 机器人的主人，在 B 机器人下继续持有主人权限，而 B 那边真正说话
//   的人既进不了白名单、也当不成主人 —— 面板上还删不掉（原来的实现里主人
//   那行连「移除」按钮都没有）。
//
// 这里的做法很笨但可靠：把「这份配置属于哪个 botId」写在配置里。读配置时
//   发现对不上，就把跟身份相关的部分整体作废，只留跟身份无关的偏好设置。
//   不做迁移、不做猜测 —— 猜错人的代价比重新配一次大得多。

export const IDENTITY_KEY = 'identityOf'

/** 配置全是 JSON 可序列化的值，走 structuredClone 就够了（别从 config.js 引私有函数） */
const clone = (o) => (o && typeof o === 'object' ? structuredClone(o) : o)

/**
 * 这些键跟「谁是谁」无关，换机器人后照旧可用。
 * 清单的口径是：只要它描述的是「机器人怎么工作」，不描述「谁是主人、谁能用」，
 * 就留下。反过来，任何跟 userid / chatid 沾边的都不在这张表里 —— 宁可让用户
 * 重填一次白名单，也不能让上一个人的权限漏到下一台机器人。
 */
const KEEP_ON_SWITCH = [
  'enabled',
  'setupDone',
  'guideDone',
  'botName',
  'botNameAliases',
  'observedBotName',
  'model',
  'persona',
  'memory',
  'merge',
  'features',
  'quota',
  'video',
  'workspaceDir',
  'autoRegister',
  'personaSkills',
]

/**
 * 换机器人后必须作废的键。
 *
 * `accessMode` 故意也在里面：它跟 userid 无关，但它决定了「没名单也能聊」。
 * 换机器人时白名单被清空，如果还留着 open 模式，等于这台新机器人对全企业开放 ——
 * 这是最容易出事的一种「静默继承」。
 */
const DROP_ON_SWITCH = [
  'admins',
  'allow',
  'accessMode',
]

/** 上一次清理留下的说明，面板要显示给用户看 */
export const LAST_SWITCH_KEY = 'lastIdentitySwitch'

/**
 * 判断这份配置是否属于当前 botId。
 * @returns {{ stale: boolean, from: string, to: string }}
 */
export function identityCheck(cfg) {
  const current = String(cfg?.botId || '').trim()
  const recorded = String(cfg?.[IDENTITY_KEY] || '').trim()
  // 两边都空：全新安装，还没连过任何机器人，谈不上作废。
  if (!current || !recorded) return { stale: false, from: recorded, to: current }
  return { stale: current !== recorded, from: recorded, to: current }
}

/**
 * 把配置里跟身份有关的部分清干净，其余原样保留。
 * 纯函数：不改入参，返回新对象。
 */
export function clearIdentity(cfg, { reason = '' } = {}) {
  const out = clone(cfg || {})
  const from = String(out?.[IDENTITY_KEY] || '')
  const to = String(out?.botId || '')
  for (const k of DROP_ON_SWITCH) delete out[k]
  // 只保留白名单里的偏好项，其余未知键一律不搬 —— 将来新增的身份相关字段
  // 如果忘了加到 DROP_ON_SWITCH，这里也不会把它带过去。
  const kept = {}
  for (const k of KEEP_ON_SWITCH) if (out[k] !== undefined) kept[k] = out[k]
  const next = { ...kept }
  next.botId = to
  next[IDENTITY_KEY] = to
  next[LAST_SWITCH_KEY] = {
    at: Date.now(),
    from,
    to,
    reason: String(reason || '换了机器人，旧配置已清空'),
  }
  return next
}

/**
 * 读配置时用：对不上就返回清理后的配置，并告诉调用方「我清了」。
 * 不在这里落盘 —— 落盘由 host 决定，方便测试。
 */
export function settleIdentity(cfg) {
  const check = identityCheck(cfg)
  if (!check.stale) {
    // 没换过也要补记一次，否则第一次换机器人时没有 from 可比对。
    if (!cfg?.[IDENTITY_KEY] && cfg?.botId) {
      return { changed: false, cfg: { ...cfg, [IDENTITY_KEY]: String(cfg.botId).trim() }, check }
    }
    return { changed: false, cfg, check }
  }
  return {
    changed: true,
    cfg: clearIdentity(cfg, { reason: `机器人从 ${check.from || '（未记录）'} 换成 ${check.to}` }),
    check,
  }
}

/** 面板上那句提示 */
export function switchNotice(cfg) {
  const s = cfg?.[LAST_SWITCH_KEY]
  if (!s || !s.at) return null
  return {
    at: s.at,
    text: `换了机器人之后，原来的管理员、白名单、会话记录都已清空（上一台 ${s.from || '未记录'} → 这一台 ${s.to || '未记录'}）。需要重新把自己加成主人。`,
  }
}
