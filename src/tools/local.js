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
import { sendLocalFile, MAX_FILE_BYTES } from '../wecom/outbound.js'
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

export function buildLocalTools(d) {
  const { getConfig, mcpFor, chatOfSession, log } = d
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
  tools.push(defineTool({
    name: 'wecom_send_local',
    adminOnly: true,
    description: [
      '把管理员电脑上的一个文件/图片发到当前企微会话。',
      `单文件上限 ${MAX_FILE_BYTES / MB} MB（走 MCP 上传）。更大的先传微盘再发链接。`,
      '只能在主人允许的目录里取文件。',
      '发失败会明说原因（不在允许目录 / 文件太大 / 没配 MCP），失败就如实说失败。',
    ].join('\n'),
    properties: {
      path: str('文件的完整路径（必须在允许的目录里）'),
      to_group: bool('true = 发到当前群；false = 私聊发给当前这个人'),
    },
    required: ['path'],
    slow: '我发一下，稍等。',
    execute: async ({ path, to_group }, exec) => {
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
      if (s.size > MAX_FILE_BYTES) {
        return { ok: false, message: `这个文件有点大（${fmtSize(s.size)}），企微上限 ${fmtSize(MAX_FILE_BYTES)}，发不出去。` }
      }

      // 「能不能发」这一层已经由 features.localFileAccess 决定了（blockedMessage 里判的），
      // 这里不再另查一个开关 —— 以前 sendFileToUser 和 localFiles 是两张卡两道闸，
      // 结果同一个动作要过两次关，面板上还写着两套说法。
      const toGroup = Boolean(to_group) && chat.kind === 'group'
      const target = toGroup ? chat.chatId : (chat.kind === 'dm' ? chat.userId : chat.chatId)
      try {
        const r = await sendLocalFile(
          { path: s.path, chatId: target, chatType: toGroup ? 2 : 1 },
          { mcpFor, log },
        )
        return { ok: true, message: `已发出 ${r.fileName}（${fmtSize(r.bytes)}）。`, bytes: r.bytes, fileName: r.fileName }
      } catch (error) {
        return { ok: false, message: error.message }
      }
    },
  }))

  return tools
}

export { isImagePath }
