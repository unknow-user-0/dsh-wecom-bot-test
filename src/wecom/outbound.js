// 出站媒体：把本地文件/图片发到企微
//
// 硬事实（均已真机验证）：
//   长连接的 aibot_send_msg / aibot_respond_msg 认 text / markdown / image / stream / template_card，
//   也认 file / image / voice / video（media_id 来自长连接分片上传，见 client.uploadMedia）
//   —— 2026-12-07 用 19 MB 文件真机验证：分片上传 38 片 + aibot_send_msg msg_type file，errcode 0
//   小文件（≤768 KB）照旧走 MCP：
//     media_upload（disk / mail / doc 服务都有，参数一样）
//       → { type, file_name, base64_content } → { media_id }
//     message_aibot_send（msg 服务）
//       → { chat_id, msg_type:'file'|'image'|'video'|'voice', file:{media_id} }
//   实测返回 {"success":true,"errcode":0}
//
// 分工（老板定过）：
//   机器人给用户发文件 —— 默认只给管理员，其他人要发得管理员在面板里改
//   发图 —— 按功能开关走

import { readFile, stat } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { asLog } from '../core/safe.js'
import { withChatId, isInvalidChatId } from './chatid.js'
import { MCP_UPLOAD_MAX_BYTES, MCP_ARG_MAX_BYTES } from './media.js'

/**
 * 这里有**两个**上限，别混成一个。
 *
 * 一、`MAX_FILE_BYTES`（768 KB）= MCP 那条老路的墙。
 *    瓶颈在参数层：一次 tools/call 的 arguments 总长上限 1048576 字节（1 MiB），
 *    base64 又把文件放大约三分之一。真机二分：base64 正好 1048576 字节报
 *    `errcode 40058 arguments exceed max length 1048576`，1047212 字节成功；
 *    换算成原文件是 785408 过、786432 撞墙。**超过这个数就不走 MCP 了。**
 *
 * 二、`MAX_WS_FILE_BYTES`（按类型，文件 20 MB）= 长连接分片上传这条路的墙，
 *    见 client.uploadMedia。超了就真的发不出去。
 *
 * 历史教训：有一版把上限写成 20 MB 却只留 MCP 一条路，于是「二、三 MB 的文件」
 * 传到一半被参数层拒掉，用户看到的是「发了没反应」。所以两个数必须分开讲。
 * 也别再劝人「大的先传微盘」——微盘的 media_upload 同样塞在 MCP 参数里，
 * 一样卡在 768 KB，劝了也是白劝。
 */
export const MAX_FILE_BYTES = MCP_UPLOAD_MAX_BYTES

/**
 * 走长连接分片上传时的单文件上限，按类型（数值取自企微「上传临时素材」的限额表：
 * 图片 2 MB、语音 2 MB、视频 10 MB、普通文件 20 MB）。
 * 分片本身最多 100 片 × 512 KB ≈ 50 MB，但各类型企微另有上限；
 * 真实的裁判还是服务端，超了会报 40006 invalid file size。
 */
export const MAX_WS_FILE_BYTES = { file: 20 * 1024 * 1024, image: 2 * 1024 * 1024, video: 10 * 1024 * 1024, voice: 2 * 1024 * 1024 }
/** 发文件工具对外讲的总上限（取最大的一档） */
export const MAX_SEND_FILE_BYTES = MAX_WS_FILE_BYTES.file
// 这里原来还有一个 IMAGE_BUDGET = 1_400_000，全插件没有任何地方引用它，
// 但它写着一个比上传上限还大的数 —— 留着只会让人以为「图片按 1.4 MB 算」。
// 图片预算的唯一出处是 media.js 的 IMAGE_FIT_TARGET（= MCP_UPLOAD_MAX_BYTES）。

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.heic'])


export class SendFileError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'SendFileError'
    this.code = code
  }
}

export function isImagePath(p) {
  return IMAGE_EXT.has(extname(String(p || '')).toLowerCase())
}

/** 字节数 → 好读的 KB/MB。这堵墙在 768 KB，用 MB 讲会变成「0.7 MB」，看不出卡在哪 */
export function fmtKB(bytes) {
  const n = Number(bytes) || 0
  return n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`
}

/**
 * 选一个能上传的服务。disk 最稳（它本来就有 media_upload），
 * mail / doc 也有同一个工具做兜底。
 */
async function uploadClient(mcpFor) {
  for (const service of ['disk', 'mail', 'doc']) {
    const c = await mcpFor?.(service)
    if (c) return { client: c, service }
  }
  return null
}

/**
 * 上传一段内容拿 media_id。
 * @param {object} o
 * @param {Buffer} o.buffer
 * @param {string} o.fileName
 * @param {'image'|'file'|'video'|'voice'} o.type
 */
export async function uploadMedia({ buffer, fileName, type = 'file' }, { mcpFor, log: logRaw = () => {} }) {
  const log = asLog(logRaw)
  const picked = await uploadClient(mcpFor)
  if (!picked) {
    throw new SendFileError('没配 MCP 的 disk / mail / doc 服务，传不了文件。让管理员在设置里填一个。', 'no_mcp')
  }
  const { client, service } = picked

  // 图片先压：企微图片有自己的体积限制，手机直出的十几 MB 原图会被拒
  let data = buffer
  if (type === 'image') {
    // 「压不动」要拒绝发送，这个决定不能被下面那个 catch 吞掉 ——
    // 那个 catch 的本意是「压缩这一步出错就跳过，原图照发」，
    // 两者是完全相反的结论，所以用变量把它带出 try。
    let tooLarge = null
    try {
      const { fitImageToBudget, sniffImageMime, imageExt } = await import('./media.js')
      const mime = sniffImageMime(data)
      if (mime) {
        // 不传 require 函数：media.js 内部默认走 deps.tryRequire，
        // 自己会依次找插件 node_modules、DSH profiles、cwd。
        // 以前这里取 globalThis.__wecomRequire（从未赋值），后来又各传各的
        // nodeRequire/tryRequire —— 每个调用点一份解析逻辑，漏一处就整条链路失效。
        const fit = await fitImageToBudget(data, mime)
        if (fit.overBudget) {
          // 压到极限还是超预算：拒绝，别传上去赌企微会不会收。
          // 赌输的代价是「用户以为配好了图，对面永远收不到」，而他无从察觉。
          tooLarge = fit.reason === 'no-sharp'
            ? `这张图 ${(fit.data.length / 1048576).toFixed(1)} MB，超过企微图片上限，而这台机器没装 sharp、压不了。`
              + '装上 sharp（重装插件会一起装），或者换一张小点的图。'
            : `这张图压到极限还有 ${(fit.data.length / 1048576).toFixed(1)} MB，超过企微图片上限。`
              + '换一张小点的，或者先把它缩小再传。'
        } else if (fit.data !== data) {
          data = fit.data
          const base = fileName.replace(/\.[^.]+$/, '')
          fileName = base + imageExt(fit.mimeType)
          log('info', `图片已压缩：${buffer.length} → ${data.length} 字节`)
        }
      }
    } catch (error) {
      log('debug', `图片压缩跳过：${error.message}`)
    }
    if (tooLarge) throw new SendFileError(tooLarge, 'image_too_large')
  }

  const payload = {
    type,
    file_name: fileName || `file-${Date.now()}`,
    base64_content: data.toString('base64'),
  }

  // 上传前先按真实上限拦一次。让 MCP 报 40058 的话，用户看到的只是一串
  // 「arguments exceed max length 1048576」，既不知道是哪一步、也不知道该缩到多少。
  // 这里自己算 base64 长度，说清楚「多大、超了多少、怎么办」。
  const argBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8')
  if (argBytes > MCP_ARG_MAX_BYTES) {
    throw new SendFileError(
      `${fmtKB(data.length)} 的文件编码后 ${fmtKB(argBytes)}，超过一次能传的上限 ${fmtKB(MCP_ARG_MAX_BYTES)}。` +
      '（base64 会把体积放大三分之一，所以原始文件得在 768 KB 以内）' +
      '这一条本不该走到：超过 768 KB 的文件现在直接走长连接分片上传。',
      'too_large',
    )
  }

  let result
  try {
    result = await client.call('media_upload', payload)
  } catch (error) {
    throw new SendFileError(`上传到企微失败（${service} 服务）：${error.message}`, 'upload_failed')
  }
  const mediaId = result?.media_id
  if (!mediaId) {
    throw new SendFileError(`上传没拿到 media_id：${JSON.stringify(result).slice(0, 200)}`, 'no_media_id')
  }
  return { mediaId, bytes: data.length, fileName, service }
}

/**
 * 发一个本地文件/图片到会话。
 * @param {object} o
 * @param {string} o.path        本地文件路径
 * @param {string} o.chatId      单聊传 userid，群聊传群 chatid
 * @param {1|2} o.chatType
 * @param {string} [o.msgType]   不填按扩展名猜
 */
/**
 * 大图救急：把图压到 MCP 参数上限以内。
 *
 * 只在「长连接发图失败、而原图又超过 768 KB」时用。这不是正常路径 ——
 * 它是给一条还没在真机验过的通道（长连接发图）兜底：那条挂了，至少还能退回
 * 走了几个月的 MCP 老路，代价是图被压小。视频/语音压不了，不走这里。
 *
 * @returns {Promise<{data?: Buffer, name?: string, error?: string}>}
 *   `data` 有值 = 压好了；只有 `error` = 压不动，调用方据此如实报错
 */
async function shrinkImageForMcp(path, fileName) {
  let raw
  try {
    raw = await readFile(path)
  } catch (error) {
    return { error: `文件读不出来：${error.message}` }
  }
  try {
    const { fitImageToBudget, sniffImageMime, imageExt } = await import('./media.js')
    const mime = sniffImageMime(raw)
    if (!mime) return { error: '认不出这是什么图片格式' }
    // 不传 require 函数：media.js 默认走 deps.tryRequire，自己会依次找
    // 插件 node_modules、DSH profiles、cwd（以前每个调用点各传一份，漏一处整条链路就废）。
    const fit = await fitImageToBudget(raw, mime)
    if (fit.overBudget) {
      return {
        error: fit.reason === 'no-sharp'
          ? '这台机器没装 sharp，压不了图'
          : `压到极限还有 ${fmtKB(fit.data.length)}`,
      }
    }
    // 压缩后格式可能变了（png → jpg），文件名跟着变，否则对面收到的扩展名和内容对不上
    const base = String(fileName).replace(/\.[^.]+$/, '')
    return { data: fit.data, name: base + imageExt(fit.mimeType) }
  } catch (error) {
    return { error: `压缩出错：${error.message}` }
  }
}

export async function sendLocalFile({ path, chatId, chatType, msgType }, { mcpFor, log: logRaw = () => {}, wecom } = {}) {
  const log = asLog(logRaw)
  const st = await stat(path).catch(() => null)
  if (!st || !st.isFile()) throw new SendFileError(`找不到文件：${path}`, 'no_file')
  const type = msgType || (isImagePath(path) ? 'image' : 'file')
  const fileName = basename(path)

  // 首选长连接：分片上传 + aibot_send_msg，不受 MCP「1 MiB 参数」的限制，
  // 所以大小文件都先走它（以前只在 >768 KB 时才走，等于小文件全卡在窄路上）。
  // 失败时：小文件退回 MCP；大图先压到 768 KB 以下再退回 MCP；
  // 大视频/大语音压不动，没有后备，只能如实报错。
  const cap = MAX_WS_FILE_BYTES[type] || MAX_SEND_FILE_BYTES
  if (st.size > cap) {
    throw new SendFileError(
      `文件 ${fmtKB(st.size)}，超过 ${type} 类型的上限 ${fmtKB(cap)}，发不出去。`,
      'too_large',
    )
  }
  // 压缩后的图（只有「长连接发图失败 + 原图超过 768 KB」这一种情况会用到）。
  // 放在 if 外面，是为了让下面 MCP 那段直接用这份数据，不用把文件重读一遍。
  let squeezed = null
  if (wecom?.connected) {
    try {
      const buffer = await readFile(path)
      let up
      try {
        up = await wecom.uploadMedia(buffer, { type, filename: fileName })
      } catch (error) {
        throw new SendFileError(`上传到企微失败：${error.message}`, 'upload_failed')
      }
      const body = { msgtype: type }
      if (type === 'video') body.video = { media_id: up.media_id, title: fileName }
      else body[type] = { media_id: up.media_id }
      const r = await withChatId(
        (id) => wecom.send(id, chatType, body),
        { chatId, mcpFor, log: logRaw, what: `发文件（${fileName}）` },
      )
      log('info', `文件已发（长连接）：${fileName}（${st.size} 字节，${type}）`)
      return { ok: true, mediaId: up.media_id, bytes: st.size, fileName, raw: r, via: 'ws' }
    } catch (error) {
      if (st.size <= MAX_FILE_BYTES) {
        log('warn', `长连接发文件失败，回退 MCP：${error.message}`)
      } else if (type === 'image') {
        // 大图还有一条活路。长连接这条路只在真机验过 `file` 一类（12-07 的
        // 19 MB 压缩包），发图/视频/语音都没验过，所以「长连接发图失败」不是
        // 不可能事件。压到 MCP 那道 768 KB 的墙以下，至少把这张图送出去；
        // 视频/语音没有可压缩的余地，只能如实报错。
        squeezed = await shrinkImageForMcp(path, fileName, log)
        if (!squeezed.data) {
          throw new SendFileError(
            `长连接发图失败（${error.message}）；想退回 MCP 又压不进 ${fmtKB(MAX_FILE_BYTES)}`
            + `（${squeezed.error}），这张图发不出去。`,
            'image_too_large',
          )
        }
        log(
          'warn',
          `长连接发图失败（${error.message}），已压到 ${fmtKB(squeezed.data.length)}`
          + `（${st.size} → ${squeezed.data.length} 字节），改走 MCP`,
        )
      } else {
        throw error
      }
    }
  } else if (st.size > MAX_FILE_BYTES) {
    throw new SendFileError(
      `长连接没连上，${fmtKB(st.size)} 的文件发不了（MCP 那条路只到 ${fmtKB(MAX_FILE_BYTES)}）。`,
      'no_ws',
    )
  }

  const buffer = squeezed?.data || await readFile(path)
  // 压缩后格式可能变了（png → jpg），文件名跟着变，否则对面收到的扩展名和内容对不上
  const sendName = squeezed?.name || fileName

  const up = await uploadMedia({ buffer, fileName: sendName, type }, { mcpFor, log: logRaw })

  const msg = await mcpFor?.('msg')
  if (!msg) throw new SendFileError('没配 MCP 的 msg 服务，发不了文件。', 'no_msg_mcp')

  const body = { chat_id: chatId, msg_type: type }
  if (type === 'image') body.image = { media_id: up.mediaId }
  else if (type === 'video') body.video = { media_id: up.mediaId, title: sendName }
  else if (type === 'voice') body.voice = { media_id: up.mediaId }
  else body.file = { media_id: up.mediaId }

  try {
    // 单聊的 chat_id 有些企业要的是加密串，不是回调里那个 from.userid。
    // 平时行为和以前一模一样：只有真撞上「非法的 chat_id」才会去通讯录换一次再重发。
    const r = await withChatId(
      (id) => msg.call('message_aibot_send', { ...body, chat_id: id }),
      { chatId, mcpFor, log: logRaw, what: `发文件（${sendName}）` },
    )
    log('info', `文件已发：${sendName}（${up.bytes} 字节，${type}${squeezed ? '，压缩后' : ''}）`)
    return { ok: true, mediaId: up.mediaId, bytes: up.bytes, fileName: sendName, compressed: Boolean(squeezed), raw: r }
  } catch (error) {
    throw new SendFileError(sendFailedMessage(error, chatId), 'send_failed')
  }
}

/**
 * 发失败的说明。把「值不对」和「会话不在」分开说 ——
 * 40073 只说明形态不对，让人去查会话在不在纯属误导。
 */
function sendFailedMessage(error, chatId) {
  if (isInvalidChatId(error)) {
    return (
      `企微不认这个会话 ID（原值 ${chatId}）：${error.message}\n` +
      '这个企业的单聊会话 ID 和 userid 不是一个值，而通讯录里也没换成唯一的一个 —— ' +
      '要么这个人还没跟机器人说过话，要么管理员的 userid 不是企微后台那个真正的 UserID，' +
      '要么没配 MCP 的 contact 服务。'
    )
  }
  return `发送失败：${error.message}`
}

/**
 * 上传到微盘。
 *
 * ⚠ 这条路对大文件是死的：`disk_files_upload` 的必填项是 `file_content_media`（media_id 对象），
 * 而换 media_id 要经 `media_upload` 的 `base64_content` —— 那个字段塞在 MCP tools/call 的参数里，
 * 同样受 1 MiB 上限约束，所以原文件最多约 768 KB。大文件请走 sendLocalFile 的长连接分片，
 * 别指望微盘能绕过去（以前这里写「微盘单文件上限 20 GB」是错的，那是微盘自己的存储上限，
 * 跟「怎么把本机文件送进微盘」是两码事）。
 */
export async function uploadToDisk({ path, folderId }, { mcpFor, log: logRaw = () => {} }) {
  const log = asLog(logRaw)
  const disk = await mcpFor?.('disk')
  if (!disk) throw new SendFileError('没配 MCP 的 disk 服务，传不了微盘。', 'no_mcp')
  const st = await stat(path).catch(() => null)
  if (!st || !st.isFile()) throw new SendFileError(`找不到文件：${path}`, 'no_file')
  if (st.size > MAX_FILE_BYTES) {
    throw new SendFileError(
      `文件 ${fmtKB(st.size)}，超过微盘上传通道的上限 ${fmtKB(MAX_FILE_BYTES)}（media_upload 走 MCP 参数，同样卡 1 MiB）。` +
      '大文件请用发文件那条路（长连接分片上传）。',
      'too_large',
    )
  }

  const fileName = basename(path)
  // 契约：disk_files_upload 的 required 是 file_content_media（media_id）。
  // 直接传 file_path / content_path 都会被拒（用户看到的就是 source is invalid）——
  // content_path 说的是**微盘里**的路径，不是本机文件系统路径。2026-12-03 真机确认。
  let mediaId
  try {
    const buffer = await readFile(path)
    const up = await disk.call('media_upload', {
      type: 'file',
      file_name: fileName,
      base64_content: buffer.toString('base64'),
    })
    mediaId = up?.media_id
  } catch (error) {
    throw new SendFileError(`上传微盘失败（换 media_id）：${error.message}`, 'disk_failed')
  }
  if (!mediaId) throw new SendFileError('上传微盘失败：media_upload 没返回 media_id', 'disk_failed')

  const args = { file_content_media: mediaId, file_name: fileName }
  if (folderId) args.folder_id = folderId
  try {
    const r = await disk.call('disk_files_upload', args)
    log('info', `已上传微盘：${fileName}`)
    return r
  } catch (error) {
    throw new SendFileError(`上传微盘失败：${error.message}`, 'disk_failed')
  }
}

/** 微盘里搜文件（没有「列出全部」的能力，只能搜） */
export async function searchDisk(keyword, { mcpFor }) {
  const disk = await mcpFor?.('disk')
  if (!disk) throw new SendFileError('没配 MCP 的 disk 服务。', 'no_mcp')
  return disk.call('disk_files_search', { keyword })
}
