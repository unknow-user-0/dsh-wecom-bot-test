// 一键重置：清对话数据 / 恢复出厂设置。
//
// 为什么要有这个：插件跑久了会攒下一大堆「它记得的东西」—— 记忆、技能、聊天流水、
// 进出记录、会话映射、入站附件。这些东西没有一个是用户单独创建过的，所以也没有
// 任何一处在面板上能「删干净」。用户想重来一遍的时候只能自己去翻
// ~/.dsh/plugins-data/wecom-bot/ 一个个删，删错一个就是配置没了或者凭据丢了。
//
// 两档的边界（用户定的）：
//   ① 清对话数据 —— 清掉「聊出来的东西」，保留凭据、管理员、白名单、人格、开关。
//      清完重启就能接着用，只是它不记得任何人了。
//   ② 恢复出厂 —— 等于刚装好：上面那些全清，再加上配置、机器人 secret、MCP 凭据、
//      浏览器登录态、下载缓存、自定义人格、预回复图。
//
// 三条纪律，写在这里免得以后有人图省事绕过去：
//   1. **只删 dataDir 里面的东西**。路径一律 resolve 之后校验前缀，删错一个文件
//      可能就是用户整个 ~/.dsh 没了 —— 这是全插件唯一一处「按名字删目录」的地方。
//   2. **先让模块自己清内存再删文件**。chatlog 有 buf、memory 有 db、pending 有
//      cache，只删磁盘的话下一次 flush 会把旧内容原样写回来，用户看到的是
//      「清了但还是记得」。
//   3. **不在 dataDir 里的东西一个都不碰**（`~/.dsh/asr.json` 是上游 DSH 的配置，
//      别的插件也在用），只报告、不动手。

import { existsSync, lstatSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

/** 两档各自清什么。顺序就是执行顺序。 */
export const TIERS = [
  {
    id: 'chat',
    label: '清对话数据',
    hint: '清掉它聊出来的东西：记忆、技能、聊天流水、进出记录、会话映射、待加名单、用量、入站附件。'
      + '凭据、管理员、白名单、人格、开关都不动 —— 清完接着用，只是它不记得任何人了。',
  },
  {
    id: 'factory',
    label: '恢复出厂设置',
    hint: '等于刚装好：上面那些全清，再加配置文件、机器人 secret、所有 MCP 凭据、'
      + '浏览器登录态、下载的视频、自定义人格、预回复图。清完要重新走一遍引导向导。',
  },
]

/**
 * 第一档的内容。`paths` 相对 dataDir；`clear` 是要调用的清理函数名
 * （先清内存，再删文件 —— 见文件头纪律 2）。
 */
const CHAT_ITEMS = [
  // memory 是一个目录（people/ scenes/ shared.json index.json）：一个 id 一个文件。
  // 老版本的 memory.json 也要列上 —— 升级上来的用户可能还没触发迁移就点了重置。
  { key: 'memory', label: '记忆', paths: ['memory', 'memory.json', 'memory-distill.json'], clear: 'memory' },
  { key: 'skills', label: '技能', paths: ['skills'], clear: 'skills' },
  { key: 'chatlog', label: '聊天流水', paths: ['chatlog'], clear: 'chatlog' },
  { key: 'activity', label: '进出记录', paths: ['log.jsonl'], clear: 'activity' },
  { key: 'pending', label: '待加名单', paths: ['pending.json'], clear: 'pending' },
  { key: 'usage', label: '用量统计', paths: ['usage.json'], clear: 'usage' },
  { key: 'sessions', label: '会话映射', paths: ['sessions.json'], clear: 'sessions' },
  { key: 'watermarks', label: '补拉水位', paths: ['watermarks.json'], clear: 'watermarks' },
  // 换算表是「谁是谁」的记录，跟会话绑在一起 —— 会话映射清了它还留着，
  // 就会指回一批已经不存在（或被重开）的会话。一起清。
  { key: 'chatids', label: '会话 ID 换算表', paths: ['chatids.json'], clear: 'chatids' },
  // 人事表（谁是谁、一个人的多个渠道账号）。和记忆一起清：
  // 留着它就会让新机器人认得「上一台机器人认识的人」。
  { key: 'people', label: '人员映射', paths: ['people.json'], clear: 'people' },
  // 问答档案：每轮问答原文 + 思路节点。它是最占地方的，必须列出来让用户看见。
  { key: 'archive', label: '问答档案', paths: ['archive'], clear: 'archive' },
  { key: 'media', label: '入站附件', paths: ['media'], clear: 'none' },
]

/** 第二档在第一档基础上多清的。 */
const FACTORY_ITEMS = [
  { key: 'config', label: '配置文件', paths: ['config.json'], clear: 'config' },
  { key: 'personas', label: '自定义人格', paths: ['personas'], clear: 'personas' },
  { key: 'placeholder', label: '预回复图', paths: [], glob: /^placeholder\./, clear: 'none' },
  { key: 'browser', label: '浏览器登录态', paths: ['browser'], clear: 'browser' },
  { key: 'video', label: '视频缓存与网站登录', paths: ['video'], clear: 'none' },
  { key: 'logs', label: '插件日志', paths: ['plugin.log'], clear: 'none' },
]

/** 在任何一档里都不删的（要明说，不然用户以为「恢复出厂」连这个也没了）。 */
const ALWAYS_KEEP = [
  { label: '凭据库里的机器人 secret 与 MCP 凭据', note: '第二档会一并清掉；第一档不动。' },
  { label: '~/.dsh/asr.json（语音服务配置）', note: '不属于本插件，别的插件也在用，两档都不动。' },
  { label: '~/.dsh/tools 下的 ffmpeg / yt-dlp', note: '外部程序，两档都不动。' },
  { label: '抖音 / B 站的 cookies（video/cookies.txt）', note: '第二档会清（算在「视频缓存与网站登录」里）。' },
]

/** 路径必须落在 dataDir 里面 —— 这是这类功能唯一能出的重大事故。 */
function inside(root, p) {
  const full = resolve(root, p)
  return full === root || full.startsWith(root + sep) ? full : ''
}

/** 递归算体积和文件数，不跟随符号链接（跟随的话会把链接目标整个算进来）。 */
function measure(full) {
  let bytes = 0
  let files = 0
  const walk = (p) => {
    let st
    try { st = lstatSync(p) } catch { return }
    if (st.isSymbolicLink()) return
    if (st.isDirectory()) {
      let names = []
      try { names = readdirSync(p) } catch { return }
      for (const n of names) walk(join(p, n))
      return
    }
    bytes += st.size
    files += 1
  }
  walk(full)
  return { bytes, files }
}

export function humanBytes(n) {
  const v = Number(n) || 0
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`
  return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** 这一档要处理的目标（按 tier 展开）。 */
function itemsFor(tier) {
  if (tier === 'factory') return [...CHAT_ITEMS, ...FACTORY_ITEMS]
  if (tier === 'chat') return [...CHAT_ITEMS]
  return []
}

/**
 * 看一眼「点了之后会删掉什么」—— 只读，不改任何东西。
 *
 * 面板上必须先看到这份清单再让用户点：这个操作不可撤销，而用户对
 * 「记忆」「技能」这些名字的体积是没有概念的（可能 8 KB，也可能 800 MB）。
 */
export function planReset({ dataDir, tier }) {
  const root = resolve(String(dataDir || ''))
  const items = []
  let totalBytes = 0
  let totalFiles = 0

  for (const item of itemsFor(tier)) {
    let bytes = 0
    let files = 0
    const hits = []
    const targets = [...(item.paths || [])]
    // 正则类（预回复图那种：文件名不固定，但都在 dataDir 根下）
    if (item.glob) {
      let names = []
      try { names = readdirSync(root) } catch { names = [] }
      for (const n of names) if (item.glob.test(n)) targets.push(n)
    }
    for (const rel of targets) {
      const full = inside(root, rel)
      if (!full || !existsSync(full)) continue
      const m = measure(full)
      if (m.files === 0) continue
      bytes += m.bytes
      files += m.files
      hits.push(rel)
    }
    if (files === 0) continue
    totalBytes += bytes
    totalFiles += files
    items.push({ key: item.key, label: item.label, files, bytes, size: humanBytes(bytes), paths: hits })
  }

  return {
    ok: true,
    tier,
    root,
    exists: existsSync(root),
    items,
    totalBytes,
    totalFiles,
    totalSize: humanBytes(totalBytes),
    keep: ALWAYS_KEEP,
  }
}

/**
 * 真正动手。
 *
 * clearers 是「按名字取清理函数」的映射，由 host 提供（它手里才有那些模块实例）。
 * 每个 clearer 负责「先清内存、再删自己的文件」；这里再兜一层删文件 ——
 * 有些目标（media、日志、预回复图）根本没有内存态，靠 clearer 反而要写个空壳。
 */
export function runReset({ dataDir, tier, clearers = {}, log }) {
  const root = resolve(String(dataDir || ''))
  const done = []
  const failed = []
  const say = (lv, text) => { try { log?.[lv]?.(text) } catch {} }

  if (!existsSync(root)) return { ok: true, done, failed: ['数据目录不存在（可能本来就干净）'] }

  for (const item of itemsFor(tier)) {
    try {
      // 1) 先让模块清内存 —— 顺序反了的话，下一次落盘会把刚删的写回来
      const clear = clearers[item.clear]
      if (typeof clear === 'function') clear()
      // 2) 再删磁盘（幂等：clearer 可能已经删过了）
      const targets = [...(item.paths || [])]
      if (item.glob) {
        let names = []
        try { names = readdirSync(root) } catch { names = [] }
        for (const n of names) if (item.glob.test(n)) targets.push(n)
      }
      for (const rel of targets) {
        const full = inside(root, rel)
        if (!full || !existsSync(full)) continue
        rmSync(full, { recursive: true, force: true })
      }
      done.push(item.label)
      say('info', `一键重置：已清 ${item.label}`)
    } catch (error) {
      failed.push(`${item.label}（${error.message}）`)
      say('warn', `一键重置：${item.label} 没清掉（${error.message}）`)
    }
  }

  return { ok: failed.length === 0, done, failed, root }
}

/** 尺寸合计（给面板显示「一共能腾出多少」） */
export function sizeOfDir(dir) {
  const full = resolve(String(dir || ''))
  if (!existsSync(full) || !statSync(full).isDirectory()) return { bytes: 0, files: 0, size: '0 B' }
  const m = measure(full)
  return { ...m, size: humanBytes(m.bytes) }
}
