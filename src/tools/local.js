// 管理员碰本机文件的三个工具：读 / 列 / 发
//
// 边界在 src/fs/local.js 里算，这里只负责「翻译成人话 + 接上内核」。
// 三个工具都是 adminOnly：群聊和陌生人拿不到（host.toolsFor 在 social 档会滤掉）。
//
// 为什么不用 tool-fs 现成的 read/write：
//   · tool-fs 的读没有任何路径限制（沙箱只管写不管读，见 fs/local.js 的说明），
//     挂给管理员就等于把整个磁盘交出去，包括 ~/.dsh/.credentials.yaml。
//   · tool-fs 没有「列目录」也没有「把本机文件发到企微」。
// 所以这一组是自己写的：路径先过护栏，再交给内核。

import { readFileSync } from 'node:fs'
import { defineTool, str, bool } from './define.js'
import {
  localFsState, statLocal, readLocalText, listLocalDir, canUseLocal,
  isImagePath, sniffImageMime, KERNEL_IMAGE_MIMES,
  localBlockedMessage, levelOf, cfgForLocalLevel,
} from '../fs/local.js'
import { sendLocalFile, MAX_SEND_FILE_BYTES } from '../wecom/outbound.js'
import { toKernelImage } from '../wecom/media.js'

const MB = 1048576

function fmtSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '?'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < MB) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / MB).toFixed(1)} MB`
}

// 「某个会话现在能不能碰本机文件」只有一处判定：src/fs/local.js 的 localBlockedMessage。
// 这一层不再包一个 localAllowedFor 回来 —— 包了就是第二份判定，迟早和挂载层走岔。

// ── 发给别人：收件人怎么定 ────────────────────────────────
//
// 只做两种解析，绝不猜：
//   ① 拿名字去人员表里查（面板「用户 → 人员」里绑过的那种），恰好一个人就用他；
//      重名、查无此人 —— 一律返回空，让模型去要 userid。
//   ② 本来就长得像 userid（企微 userid 只有字母数字下划线，加密串也是）就原样用。
// 为什么不敢猜：发出去收不回来。宁可回一句「对不上人」，也不要赌。
function resolveTargetUserId(to, people) {
  const raw = String(to || '').trim()
  if (!raw) return ''
  try {
    const rows = people?.listPeople ? people.listPeople(raw) : []
    const uniq = [...new Set(
      rows.filter((p) => String(p.name || '').trim() === raw)
        .flatMap((p) => (p.list || []).filter((a) => a.channel === 'wecom').map((a) => String(a.userId || '')))
        .filter(Boolean),
    )]
    if (uniq.length === 1) return uniq[0]
    if (uniq.length > 1) return ''   // 重名，不敢猜
  } catch { /* 人员表坏了就当查不到，走下面那条 */ }
  if (/^[A-Za-z0-9_@.-]{1,64}$/.test(raw)) return raw
  return ''
}

// ── 发给别人：管理员到底点没点头 ──────────────────────────
//
// 这一句是闸门的第二把锁。麻烦在于「发给老王」本身也是一句话，
// 光看有没有「发」字会把指令当确认 —— 所以：确认词要有，
// 而且要是「发给/发到/转给」这种带宾语的指令时，除非同时说了「确认」，否则不算。
// 再加上长度上限：真确认都很短（「对，发吧」），长句子多半还在提要求。
const CONFIRM_RE = /确认|没问题|就这样|发吧|可以|对的|是的|好的|行吧|^嗯/
const ORDER_RE = /发给|发到|转给|传给|发一份|发个/
function isConfirmWord(said) {
  const t = String(said || '').trim()
  if (!t || t.length > 40) return false
  if (!CONFIRM_RE.test(t)) return false
  if (ORDER_RE.test(t) && !/确认/.test(t)) return false
  return true
}

export function buildLocalTools(d) {
  const { getConfig, mcpFor, chatOfSession, log, lastText, people, getWecom } = d
  const tools = []

  // ── 读本机文件（文本 / 图） ─────────────────────────────
  tools.push(defineTool({
    name: 'wecom_read_local',
    adminOnly: true,
    description: [
      '读管理员电脑上的一个文件。文本文件返回内容，图片直接给你看。',
      '只能在主人允许的目录里读（面板「功能 → 本地文件」里配）。',
      '读不了会明说原因（不在允许的目录 / 太大 / 不是文本），不要换个路径瞎试。',
      '要发给人用 wecom_send_local，要看目录里有什么用 wecom_list_local。',
    ].join('\n'),
    properties: { path: str('文件的完整路径（必须在允许的目录里）') },
    required: ['path'],
    // 自定义 render：默认那个只回一行字，图片会丢。这里把图作为 image 块交回去。
    render: (_args, value) => {
      if (!value || value.ok === false) return [{ type: 'text', text: '✗ ' + ((value && value.message) || '没读到') }]
      if (value.image) {
        return [
          { type: 'text', text: `<path>${value.path}</path>\n<type>image</type>\n${value.image.mediaType} image, ${value.image.width}x${value.image.height} px, ${fmtSize(value.image.bytes)}` },
          { type: 'image', attachment: value.image },
        ]
      }
      return [{ type: 'text', text: value.text || '' }]
    },
    execute: async ({ path }, exec) => {
      const cfg = getConfig()
      const chat = chatOfSession?.(exec?.agent?.session?.id)
      const level = levelOf(cfg, chat)
      const blocked = localBlockedMessage(cfg, chat)
      if (blocked) return { ok: false, message: blocked }
      const gcfg = cfgForLocalLevel(cfg, level)

      const s = statLocal(gcfg, path)
      if (!s.ok) return s
      if (s.isDir) return { ok: false, message: `这是个目录，不是文件。要看里面有什么用 wecom_list_local：${s.path}` }

      if (s.isImage) {
        const mime = sniffImageMime(s.path)
        if (!mime) return { ok: false, message: `认不出这个图片的格式：${s.path}` }
        let raw = null
        try { raw = readFileSync(s.path) } catch (error) {
          return { ok: false, message: `读不了这个文件：${error.message}` }
        }
        // 内核只认 png/jpeg/webp/gif。HEIC 之类先转 JPEG —— 不转的话
        // 会被内核拒（UNSUPPORTED_IMAGE_TYPE），表现成「看了但没看到」。
        const conv = await toKernelImage(raw, mime)
        if (!KERNEL_IMAGE_MIMES.includes(conv.mimeType)) {
          return {
            ok: false,
            message: `这张图是 ${mime}，内核不认这个格式，这台机器上也没法转（${conv.reason || '没有 sharp'}）。让对方发 JPG/PNG，或者先在电脑上另存为 JPG。`,
          }
        }
        const attachments = exec?.agent?.ctx?.get?.('attachments') ?? null
        if (!attachments?.saveImage) {
          return { ok: false, message: '这个会话拿不到图片服务，看不了图（可以先用 wecom_send_local 直接发出去）。' }
        }
        let ref = null
        try {
          ref = await attachments.saveImage({ data: conv.data, mediaType: conv.mimeType, name: s.path.split(/[\\/]/).pop() })
        } catch (error) {
          return { ok: false, message: `图片交给内核没成功：${error.message}` }
        }
        return {
          ok: true,
          path: s.path,
          image: {
            attachmentId: ref.attachmentId,
            mediaType: ref.mediaType,
            bytes: ref.bytes,
            width: ref.width,
            height: ref.height,
            ...(ref.name === undefined ? {} : { name: ref.name }),
          },
          message: `看了 ${s.path}`,
        }
      }

      const r = readLocalText(gcfg, s.path)
      if (!r.ok) return r
      return { ok: true, path: r.path, text: r.text, size: r.size, message: `读了 ${r.path}（${fmtSize(r.size)}）` }
    },
  }))

  // ── 列目录 ─────────────────────────────────────────────
  tools.push(defineTool({
    name: 'wecom_list_local',
    adminOnly: true,
    description: [
      '列一个目录里有什么。不递归，只列一层。',
      '不填路径就列允许目录的顶层（有多个允许目录时逐个列）。',
      '只能在主人允许的目录里列。',
    ].join('\n'),
    properties: { path: str('目录的完整路径；不填就列允许目录的根') },
    required: [],
    render: (_args, value) => {
      if (!value || value.ok === false) return [{ type: 'text', text: '✗ ' + ((value && value.message) || '没列出来') }]
      return [{ type: 'text', text: value.text || '' }]
    },
    execute: async ({ path }, exec) => {
      const cfg = getConfig()
      const chat = chatOfSession?.(exec?.agent?.session?.id)
      const level = levelOf(cfg, chat)
      const blocked = localBlockedMessage(cfg, chat)
      if (blocked) return { ok: false, message: blocked }
      const gcfg = cfgForLocalLevel(cfg, level)
      const st = localFsState(gcfg)

      const render = (r) => {
        const lines = [`${r.path}${r.truncated ? `（只列了前 ${r.entries.length} 个，共 ${r.total} 个）` : ''}`]
        for (const e of r.entries) {
          lines.push(e.dir ? `  [目录] ${e.name}` : `  ${e.name}  ${fmtSize(e.size)}`)
        }
        if (!r.entries.length) lines.push('  （空目录）')
        return lines.join('\n')
      }

      if (!String(path || '').trim()) {
        const parts = []
        for (const root of st.roots) {
          const r = listLocalDir(gcfg, root)
          parts.push(r.ok ? render(r) : `${root}\n  （列不了：${r.message}）`)
        }
        return { ok: true, text: parts.join('\n\n'), message: '列了允许目录的根' }
      }

      const r = listLocalDir(gcfg, path)
      if (!r.ok) return r
      return { ok: true, path: r.path, text: render(r), message: `列了 ${r.path}` }
    },
  }))

  // ── 发本机文件到会话 ────────────────────────────────────
  //
  // 两种用法：
  //   · 不填 to：发到当前会话。这是原来的行为，不设闸门（对面就是正在说话的人）。
  //   · 填 to：发给**另一个**会话 —— 「把文件发给第三个人」。
  //
  // 为什么要给第二种加闸门：文件发出去收不回来，而且它能把管理员电脑上的东西
  // 递给一个根本不在这个对话里的人。以前根本没有这个能力（目标会话是从当前
  // chat 推出来的），所以老代码里没这道闸；加了 to 就得补上。
  //
  // 闸门是两把锁，两把都开才放行：
  //   ① 模型必须显式带 confirm=true —— 逼它先问一句「要发给 X 的 Y，对吗」；
  //   ② 管理员这一轮的原话得像一句确认（见 isConfirmWord）。
  // 只靠 ①，模型可能偷懒直接带 true 不发问；只靠 ②，管理员一句「发给老王」
  // 本身也带「发」字，会被当成确认。两把一起才既拦得住又不卡正常流程。
  tools.push(defineTool({
    name: 'wecom_send_local',
    adminOnly: true,
    description: [
      '把管理员电脑上的一个文件/图片发到企微会话。',
      '不填 to 就发到当前会话；填 to 可以发给别人（对方 userid，或群 chatid）。',
      '⚠ 发给别人的时候：第一次调用会被拦下来，让你先跟管理员确认。',
      '   先把「要发给谁、发的是哪个文件」说清楚，等他点头，再带 confirm=true 调第二次。别自己替他决定。',
      `单文件上限 ${fmtSize(MAX_SEND_FILE_BYTES)}（图片 2 MB、视频 10 MB）。超过上限的发不出去，会明说。`,
      '只能在主人允许的目录里取文件。',
      '发失败会明说原因（不在允许目录 / 文件太大 / 没配 MCP），失败就如实说失败。',
    ].join('\n'),
    properties: {
      path: str('文件的完整路径（必须在允许的目录里）'),
      to: str('发给谁：对方 userid、对方名字，或群 chatid。不填 = 发到当前会话'),
      to_kind: str('dm 或 group。默认 dm（发给个人）'),
      confirm: bool('发给别人时必须为 true，且管理员这一轮已经明确确认过'),
      to_group: bool('老用法：true = 发到当前群。等价于 to 不填 + 当前是群'),
    },
    required: ['path'],
    slow: '我发一下，稍等。',
    execute: async ({ path, to: _to, to_kind, confirm, to_group }, exec) => {
      const cfg = getConfig()
      const chat = chatOfSession?.(exec?.agent?.session?.id)
      if (!chat) return { ok: false, message: '这个会话不是企微来的，发不出去。' }

      const level = levelOf(cfg, chat)
      const blocked = localBlockedMessage(cfg, chat)
      if (blocked) return { ok: false, message: blocked }
      const gcfg = cfgForLocalLevel(cfg, level)

      const s = statLocal(gcfg, path)
      if (!s.ok) return s
      if (s.isDir) return { ok: false, message: `这是个目录，发不了。要发里面的某个文件：${s.path}` }
      if (s.size > MAX_SEND_FILE_BYTES) {
        return { ok: false, message: `这个文件有点大（${fmtSize(s.size)}），企微上限 ${fmtSize(MAX_SEND_FILE_BYTES)}，发不出去。` }
      }

      // 「能不能发」这一层已经由 features.localFileAccess 决定了（blockedMessage 里判的），
      // 这里不再另查一个开关 —— 以前 sendFileToUser 和 localFiles 是两张卡两道闸，
      // 结果同一个动作要过两次关，面板上还写着两套说法。
      const to = String(_to || '').trim()
      const fileName = s.path.split(/[\\/]/).pop()

      if (!to) {
        const toGroup = Boolean(to_group) && chat.kind === 'group'
        const target = toGroup ? chat.chatId : (chat.kind === 'dm' ? chat.userId : chat.chatId)
        return await deliver({ path: s.path, chatId: target, chatType: toGroup ? 2 : 1, fileName })
      }

      // ── 发给别人：两把锁 ──
      const kind = String(to_kind || 'dm').trim().toLowerCase() === 'group' ? 'group' : 'dm'
      const target = kind === 'group' ? to : resolveTargetUserId(to, people)
      if (!target) {
        return {
          ok: false,
          message: `「${to}」在人员表里对不上唯一一个人，不敢猜。给我对方的 userid，或者先把这个人绑进「人员」页。`,
        }
      }

      if (!confirm) {
        return {
          ok: false,
          needConfirm: true,
          message: `还没发。这是要发给**别的会话**：收件人 ${kind === 'group' ? `群 ${target}` : `${target}`}，文件 ${fileName}（${fmtSize(s.size)}）。`
            + '\n先跟管理员说一句「我要把 X 发给 Y，对吗」，他确认之后带 confirm=true 再调一次。',
        }
      }
      if (!isConfirmWord(lastText?.(exec?.agent?.session?.id))) {
        return {
          ok: false,
          needConfirm: true,
          message: '管理员这一轮还没明确说「发」。先问一句，等他点头再带 confirm=true 重来。'
            + '（他原话里得有「确认 / 对 / 发吧 / 可以」这类词，光说「发给老王」是指令不是确认。）',
        }
      }
      return await deliver({ path: s.path, chatId: target, chatType: kind === 'group' ? 2 : 1, fileName })

      // 真正的发送：两条路都收口到这里，别写两遍。
      async function deliver({ path: p, chatId, chatType, fileName: name }) {
        try {
          const r = await sendLocalFile({ path: p, chatId, chatType }, { mcpFor, log, wecom: getWecom?.() })
          const where = chatId === chat.chatId ? '当前会话' : (chatType === 2 ? `群 ${chatId}` : `会话 ${chatId}`)
          // 压缩过要说出来：对面收到的是一张被缩小过的图，用户有权知道
          const note = r.compressed ? '（图太大，已压缩后发出）' : ''
          return { ok: true, message: `已发出 ${r.fileName}（${fmtSize(r.bytes)}）${note} → ${where}。`, bytes: r.bytes, fileName: r.fileName, compressed: Boolean(r.compressed) }
        } catch (error) {
          return { ok: false, message: error.message }
        }
      }
    },
  }))

  return tools
}

export { isImagePath }
