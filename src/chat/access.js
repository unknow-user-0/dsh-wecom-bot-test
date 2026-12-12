// 准入判断：谁能聊、在哪个档位
//
// 两种模式（面板可切，全局生效）：
//   whitelist —— 只有 admins 和 allow.users / allow.groups 里的人能聊
//   open      —— 只要机器人被拉进群 / 被人私聊就默认能聊（但仍记录名单，方便日后切回白名单）
//
// 管理员永远能私聊，不用写进白名单。
// 但只有 role === 'owner' 的那一个管理员才是最高档位 —— 见 isOwner。

import { adminOf, isOwner } from '../core/config.js'

/**
 * 白名单条目的匹配键。
 *
 * allow.users 现在存的是 { userId, chatId, name } 对象（老配置里的裸字符串
 * 会在 config.js 的 normalize 里补成对象），**但匹配永远只看 userId**：
 * 回调每次给的都是明文 userid，而 chatId 是拿会话列表反推出来的，
 * 反推方向只有「明文 → 加密」，拿不到反查路径，用它当键就等于把人锁在门外。
 */
export function userInAllow(cfg, userId) {
  if (!userId) return false
  return (cfg.allow?.users || []).some((u) => (typeof u === 'object' ? u.userId : u) === userId)
}

/** 同上，群是按群 chatid 匹配（群聊的 chatid 回调里直接给，不存在换算问题） */
export function groupInAllow(cfg, chatId) {
  if (!chatId) return false
  return (cfg.allow?.groups || []).some((g) => (typeof g === 'object' ? g.chatId : g) === chatId)
}

/**
 * 判断这条消息能不能处理
 *
 * 档位（level）有三档：
 *   owner  — 主人的私聊，完整工具（能碰本机文件、开浏览器）
 *   admin  — 普通管理员私聊，企微工具 + 受限的本机文件能力（只能碰主人列的目录）
 *   social — 其他人（群聊、白名单私聊），只有社交工具
 *
 * 注意这里必须区分 owner / admin 两种角色：admins 数组里两个角色都有，
 * 以前只判「是不是在 admins 里」就给 owner 档 —— 等于把一个普通管理员
 * 直接升成能读写本机文件的主人。角色字段存在就是为了这个。
 *
 * 判定统一走 config.js 的 isOwner / adminOf，别再各写一遍：
 * src/chat/hub.js 的 levelFor 用的是同一对函数，两处必须同步，
 * 否则会出现「准入说 social、建会话给 owner」这种分叉。
 */
export function checkAccess(cfg, chat) {
  const admin = chat.userId ? adminOf(cfg, chat.userId) : null
  const owner = Boolean(chat.userId) && isOwner(cfg, chat.userId)

  // 主人永远放行（单聊）
  if (chat.kind === 'dm' && owner) return { allowed: true, reason: '主人', level: 'owner', admin }

  // 普通管理员：能聊，档位是 admin（本机文件只在主人允许的目录里）
  if (chat.kind === 'dm' && admin) return { allowed: true, reason: '管理员', level: 'admin', admin }

  // 管理员在群里也一样能聊 —— 管理员身份在任何会话都认，不要求额外加群白名单。
  // 档位仍给 social：群里有别人看着，不给本机文件 / 浏览器这类主人档能力。
  // 与 hub.js 的 levelFor 口径一致（那边非单聊恒 social），两处必须先看对方再改。
  if (chat.kind === 'group' && admin) return { allowed: true, reason: '管理员在群里', level: 'social', admin }

  if (cfg.accessMode === 'open') {
    return { allowed: true, reason: '开放模式', level: 'social', admin }
  }

  // 白名单模式
  if (chat.kind === 'dm') {
    const hit = userInAllow(cfg, chat.userId)
    return hit
      ? { allowed: true, reason: '私聊白名单', level: 'social', admin }
      : { allowed: false, reason: '不在私聊白名单', level: 'social', admin }
  }
  if (chat.kind === 'group') {
    const hit = groupInAllow(cfg, chat.chatId)
    return hit
      ? { allowed: true, reason: '群白名单', level: 'social', admin }
      : { allowed: false, reason: '不在群白名单', level: 'social', admin }
  }
  return { allowed: false, reason: '未知会话类型', level: 'social', admin }
}

/** 开放模式下自动登记来过的群 / 人（切回白名单时名单现成） */
export function autoRegister(cfg, chat) {
  if (!cfg.autoRegister || cfg.accessMode !== 'open') return null
  if (chat.kind === 'dm') {
    if (userInAllow(cfg, chat.userId)) return null
    cfg.allow.users.push({ userId: chat.userId, chatId: '', name: chat.displayName || '' })
    return { kind: 'user', id: chat.userId, name: chat.displayName || '' }
  }
  if (chat.kind === 'group') {
    if (groupInAllow(cfg, chat.chatId)) return null
    cfg.allow.groups.push({ chatId: chat.chatId, name: chat.groupName || '' })
    return { kind: 'group', id: chat.chatId, name: chat.groupName || '' }
  }
  return null
}

/**
 * 无权限时回给用户的文案。
 * 关键：把 userid / 群 id 告诉他，让他转给管理员加白名单（企微不会自动告知）。
 *
 * 群聊为什么也要给 id：管理员加群白名单时填的是 chatid，而管理员站在群里
 * 是看不到这串东西的 —— 机器人不主动说出来，他只能去翻日志或者问开发者。
 * 这里把群 id 和发话的人一起给出来：群 id 用来加群，人 id 用来加私聊白名单。
 */
export function deniedReply(chat, userid) {
  if (chat.kind === 'group') {
    const lines = [
      '我还没有在这个群里开通，让管理员把我加进白名单就好。',
      '',
      `群 ID 是：\`${chat.chatId}\``,
    ]
    if (userid) lines.push(`你的 ID 是：\`${userid}\``)
    lines.push('', '把群 ID 发给管理员，让他把我这边的群白名单加上就能聊了。')
    return lines.join('\n')
  }
  return [
    '我还没被允许跟你聊天。',
    '',
    `你的 ID 是：\`${userid}\``,
    '',
    '把这个 ID 发给管理员，让他把我这边的白名单加上就能聊了。',
  ].join('\n')
}
