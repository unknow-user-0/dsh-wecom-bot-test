// 入站归一：企微回调帧 → 统一的 Chat / Message 结构
//
// 企微 aibot_msg_callback 的 body 只有这些字段（协议事实，文档 path/101463）：
//   msgid / aibotid / chatid(仅群) / chattype: single|group / from.userid / msgtype / text.content
//   create_time（这条消息在服务端的时间）
//   image|file|video: { url, aeskey, filename? }
//   voice: { content? }（语音转文字有时给）
//
// 三个必须知道的协议特点：
//   1. 群聊只有 @机器人 才回调 → mentionedBot 恒 true，没有信息量，不要把判断挂它上面
//   2. text.content 带 "@机器人名 " 前缀。我们在传输层剥掉 ——
//      名字是寻址信息，不是身份信息：它只决定「这条消息是冲着谁来的」，
//      不该进模型的认知层（否则会和角色卡里的自称打架）。
//      剥离必须先精确匹配配置里的名字，匹配不上才退到「第一个 @ 后到空白」，
//      并且要求名字至少 2 个字 —— 否则 @李老师说 会被剥成 老师说。
//   3. chattype=single 时**没有 chatid**，单聊的会话标识就是 from.userid
//      （有些企业这个值是加密串，直接能用；另一些企业给的是后台明文 UserID，
//        加密接口不认，得靠 create_time 去会话列表里对齐出真正的 chat_id ——
//        见 wecom/chatid.js 与下面的 createTimeOf）

import {
  mediaDecrypt, sniffImageMime, sniffFileExt, imageExt, fitImageToBudget,
  looksLikeImage, looksLikeVideo, toKernelImage, kernelAcceptsImage,
} from '../wecom/media.js'

/**
 * 剥掉群消息开头的 @机器人名。
 *
 * 关键前提（协议事实，见文件头第 1 条）：群聊只有 @机器人 才会回调，
 * 所以群消息开头的 @xxx **一定**是 @ 了机器人。这让剥离变得比想象中简单 ——
 * 不用猜「@海棠花」是 @了叫海棠花的人 还是 @海棠 + 正文「花」，
 * 它就是后者。于是配置了名字就直接按名字前缀剥，不必要求名字后紧跟分隔符。
 *
 * `botName` 可以是字符串，也可以是数组（手动配的名 + 从群里学到的名）。为什么要数组：
 * 企微后台改了名之后，配置里那个名字就过时了，只按它剥会剩一段「@新名字 」进模型；
 * 面板能手动改，但没人会盯着企微后台改一次、回来再改一次。把学到的名字也一起试，
 * 就能自动跟上。按长度从长到短试 —— 「海棠花」要排在「海棠」前面，
 * 否则 @海棠花 会被剥成「花」。
 *
 * @returns {string} 剥完的文本（可能是空串，表示对方只 @ 了一下没说话）
 */
export function stripMention(text, botName) {
  const raw = String(text ?? '')
  if (!raw.startsWith('@')) return raw
  return peelMention(raw, botName).text
}

/**
 * 剥 @ 前缀，并把「我是怎么剥的、剥完可不可信」一起交出来。
 *
 * 改名字这件事有个躲不开的窗口：企微后台把机器人改成「海棠花」，配置里还是
 * 「海棠」，那第一条 `@海棠花 你好` 该剥成什么？
 *
 * 分不清只有一种情况：名字后面**没有分隔符**。`@海棠花` 可能是名字叫海棠花，
 * 也可能是名字叫海棠、正文就一个字「花」；`@海棠你好` 可能是用户删掉了空格
 * （这一截「海棠你」根本不是名字），也可能名字真叫「海棠你」。
 *
 * 但**有分隔符**时不用猜：群聊只有真的 @ 了机器人才会回调（见文件头第 1 条），
 * 而 @ 前缀是企微客户端按机器人**当前显示名**插进去的，插的时候后面一定跟空格。
 * 所以「@X<分隔符>」里的 X 就是企微那边的真名 —— 按它剥干净，同时把
 * 「比配置里的名字多出来的那几个字」交出去（`doubt.eaten`），万一那是用户正文
 * 的开头，模型自己会补回来。丢字比丢上下文好修：留着半个名字，模型每条都得
 * 面对一个莫名其妙的开头，而且我们**知道**自己多剥了什么，不说白不说。
 *
 * 没分隔符的那一种坚决不多剥 —— 剥多了就是把用户的话吃掉，而且拿不回来。
 * 这时只做标记（`doubt.eaten = false`），让上层在那一条消息旁边说一句。
 *
 * @returns {{ text: string, doubt: { name: string, rest: string, eaten: boolean } | null }}
 *   doubt = 剥的时候动了哪几个字的线索（没有可担心的就 null）：
 *     eaten: true  → 已经按更长的名字剥掉了，`rest` 是可能多剥的字，需要还原
 *     eaten: false → 没敢多剥，`rest` 是可能属于名字的那截，提醒模型别当正文
 */
export function peelMention(text, botName) {
  const raw = String(text ?? '')
  if (!raw.startsWith('@')) return { text: raw, doubt: null }

  const names = (Array.isArray(botName) ? botName : [botName])
    .map((n) => String(n || '').trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)

  // 0) 兜底规则：`@` 到第一个分隔符。
  //    要求至少 2 个字 —— 单个字母/字在当前语境里更可能是正文而不是名字，
  //    剥错了用户的话就少一截，这种损失不可恢复，宁可不剥。
  //    这个规则**不依赖配置里的名字**，所以企微那边改过名也照样能剥。
  const loose = /^@([^\s\u3000:：,，]{2,20})[\s\u3000:：,，]+/.exec(raw)

  // 1) 有名字：先看名字对不对得上。
  const hit = names.find((n) => raw.startsWith('@' + n))
  if (hit) {
    const headText = raw.slice(1 + hit.length)
    const text = headText.replace(/^[\s\u3000:：,，]+/, '')
    // 名字后面跟着分隔符 = 名字到这儿为止，剥完是干净的。
    if (text !== headText) return { text, doubt: null }

    // 名字后面直接贴上正文了。有两种可能，而且**看起来一模一样**：
    //   · 名字真的更长（企微后台改成了「海棠花」，配置里还是「海棠」）；
    //   · 名字没错，正文头一个字正好贴上来了（「@海棠你 好」，或「@海棠花 开了」
    //     其实说的是「@海棠，花开了」）。
    //
    // 为什么最后选了「按长的剥、把多剥的字交出去」：群聊只有真的 @ 了机器人才
    // 会回调，而 @ 前缀是企微客户端按机器人**当前显示名**插进去的，插的时候后面
    // 一定跟着分隔符。所以「@X<分隔符>」里的 X 就是企微那边的真名 —— 这不算猜。
    // 反过来留着半个名字，模型每条都得面对一个莫名其妙的开头，而且我们**知道**
    // 自己多剥了哪几个字，交出去它就能还原。丢字比丢上下文好修。
    if (loose) {
      const rest = raw.slice(loose[0].length)
      if (loose[1] !== hit && loose[1].startsWith(hit)) {
        // 多剥掉的这几个字可能不是名字，是用户正文的头。
        const eaten = loose[1].slice(hit.length)
        return { text: rest, doubt: { name: hit, rest: eaten, eaten: true } }
      }
      return { text: rest, doubt: null }
    }

    // 兜底也接不上（`@海棠花` 说完名字就没了，或 `@海棠你好` 压根没分隔符）：
    // 这时候多剥一分就可能吃掉用户的话，宁可少剥，把线索交出去。
    const doubt = text === headText && text !== '' ? { name: hit, rest: text[0], eaten: false } : null
    return { text, doubt }
  }

  // 2) 名字对不上（企微那边改过名了）：就用兜底规则剥干净。
  if (loose) return { text: raw.slice(loose[0].length), doubt: null }
  return { text: raw, doubt: null }
}

/**
 * 从群消息开头抽出「@名字」。只取名字本身，剥前缀交给 stripMention。
 *
 * 和 stripMention 的兜底正则**故意不是一个**：剥前缀宁可少剥（剥错用户的话就没了），
 * 抽名字宁可多抽（抽到「海棠你好」只是这个名字没用上，抽不到就再也学不到）。
 * 最多吃到遇到空白（含全角空格）为止，不看标点 —— 名字里带标点是常见事，
 * 「@海棠(机器人) 你好」应该抽成「海棠(机器人)」而不是「海棠」。
 *
 * 返回值另外带一个 `rest`：名字后面到底跟着什么。判断「后面还有没有正文」
 * （也就是「对方是不是只 @ 了一下没说话」）必须靠它 —— 光看名字非空会把
 * 「@海棠」这种纯 @ 当成学到了一句话。
 *
 * 要求至少 2 字：单字更可能是正文，抓错会把人名写进人格。
 *
 * @returns {{ name: string, rest: string } | null}
 */
function mentionOf(raw) {
  const s = String(raw ?? '')
  if (!s.startsWith('@')) return null
  const m = /^@([^\s\u3000]{1,32})([\s\u3000]*)/.exec(s)
  if (!m) return null
  const name = m[1].replace(/[\s\u3000]+$/, '')
  if (name.length < 2) return null
  return { name, rest: s.slice(m[0].length) }
}

/**
 * @returns {{ chat, text, images, files, msgid, reqId, mentionName, mentionDoubt, raw }}
 *   chat = { kind:'dm'|'group', chatId, userId, displayName, groupName }
 *   mentionName = 群消息 @ 前缀里的机器人名（供没配名字时自动学习）
 *   mentionDoubt = 剥 @ 前缀时「可能没剥干净」的线索（见 peelMention），一般 null
 */
export function normalizeInbound(frame, { botName = '' } = {}) {
  const body = frame.body || {}
  const chattype = body.chattype === 'group' ? 'group' : 'single'
  const kind = chattype === 'group' ? 'group' : 'dm'
  const fromUser = body.from?.userid || ''
  const chatId = kind === 'group' ? String(body.chatid || '') : fromUser

  const chat = {
    kind,
    chatId,
    userId: fromUser,
    displayName: String(body.from?.name || body.from?.alias || '').trim(),
    groupName: kind === 'group' ? String(body.chatname || body.group_name || '').trim() : '',
  }

  const msgtype = String(body.msgtype || '')
  let text = ''
  // 群 text 消息开头必带 @机器人名（群里只有被 @ 才会回调），抽出来供自动学名字用。
  // 只 @ 不说话（「@海棠」）同样算数：那一样是「别人在企微里这么称呼它」的证据。
  let mentionName = ''
  if (kind === 'group' && msgtype === 'text') {
    mentionName = mentionOf(body.text?.content)?.name || ''
  }
  if (msgtype === 'text') text = String(body.text?.content ?? '')
  else if (msgtype === 'image') text = '[图片]'
  else if (msgtype === 'file') text = '[文件]'
  else if (msgtype === 'video') text = '[视频]'
  else if (msgtype === 'voice') text = String(body.voice?.content || '[语音]')
  else if (msgtype === 'mixed') text = String(body.mixed?.text?.content || '[混合消息]')
  else text = `[暂不支持的消息类型：${msgtype || 'unknown'}]`

  // 只有群聊的 text 会带 @ 前缀（单聊没有 @ 这回事）。剥完空掉说明对方只 @ 了一下。
  let mentionDoubt = null
  if (kind === 'group' && msgtype === 'text') {
    const peeled = peelMention(text, botName)
    text = peeled.text.trim() === '' && text.trim() !== '' ? '[对方只 @ 了一下，没说话]' : peeled.text
    mentionDoubt = peeled.doubt
  }

  return {
    chat,
    text,
    images: [],
    files: [],
    msgid: String(body.msgid || ''),
    reqId: frame.headers?.req_id || '',
    msgtype,
    mentionName,
    mentionDoubt,
    createTime: createTimeOf(body),
    raw: body,
  }
}

/**
 * 回调里这条消息在【服务端】的时间（毫秒）。
 *
 * 为什么要它：单聊的 chat_id 得靠「会话列表里各会话的最后消息时间」去对齐，
 * 用本地 Date.now() 对齐会受本机与服务器钟差影响（差几秒就可能对不上、甚至对错人）。
 * create_time 与会话列表的 last_msg_time 出自同一个钟，拿它对最稳。
 *
 * 企微这个字段实测是毫秒；也见过秒级的写法，所以小于 1e12 的一律当秒补成毫秒。
 * 拿不到就返回 0，调用方自己退回本地时间。
 */
function createTimeOf(body) {
  const raw = body?.create_time ?? body?.createTime ?? body?.msg_time ?? body?.msgtime
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 0
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n)
}

/**
 * 下载并解密图片。失败不丢事件 —— 保留预回复文本，让用户知道是图没取到而不是被忽略。
 *
 * ⚠ HEIC/AVIF/BMP 必须先转成内核认的格式（`toKernelImage`），否则会在这条链路
 * **最后一步**被内核静默拒掉：图片块没了、模型只看到「[图片]」，用户完全不知道
 * 发生了什么。iPhone 直出原图就是 HEIC，这是最常见的「新用户第一张图就翻车」。
 *
 * @param {object} raw 回调 body
 * @param {object} message normalizeInbound 的结果（就地改 images / text）
 */
/**
 * 读下载响应体，超过上限就当场放弃。
 *
 * 不能只信 Content-Length：企微那个 CDN 有时不给长度，给了也可能是错的。
 * 所以按块累计，超了立刻 cancel —— 大文件只花掉「上限」那么多流量和内存。
 */
async function readCapped(response, maxBytes) {
  const declared = Number(response.headers?.get?.('content-length') || 0)
  if (declared > maxBytes) {
    try { await response.body?.cancel?.() } catch {}
    return { tooLarge: true, bytes: declared }
  }
  if (!response.body?.getReader) {
    const buf = Buffer.from(await response.arrayBuffer())
    if (buf.length > maxBytes) return { tooLarge: true, bytes: buf.length }
    return { buf }
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > maxBytes) {
      try { await reader.cancel() } catch {}
      return { tooLarge: true, bytes: total }
    }
    chunks.push(Buffer.from(value))
  }
  return { buf: Buffer.concat(chunks) }
}

/** 字节数 → 人话 */
function mb(bytes) {
  const v = Number(bytes) || 0
  return v >= 1024 * 1024 ? (v / 1024 / 1024).toFixed(1) + ' MB' : Math.round(v / 1024) + ' KB'
}

export async function attachInboundImage(raw, message, { log = () => {}, maxBytes = 30 * 1024 * 1024 } = {}) {
  const image = raw.image || {}
  const url = typeof image.url === 'string' ? image.url : ''
  const aeskey = typeof image.aeskey === 'string' ? image.aeskey : ''
  const fail = (reason) => {
    log('warn', `图片未取得（${reason}）`)
    message.text = `[图片：${reason}，未能读取内容]`
  }
  if (url === '') { fail('回调缺 url'); return }
  log('info', `图片回调 field=${Object.keys(image).join(',')} aeskey=${aeskey.length}字符`)
  try {
    const response = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(20_000) })
    if (!response.ok) { fail(`下载失败 HTTP ${response.status}`); return }
    const got = await readCapped(response, maxBytes)
    if (got.tooLarge) {
      log('warn', `入站图片超过上限：${mb(got.bytes)}`)
      message.text = `[图片：太大了（${mb(got.bytes)}，上限 ${mb(maxBytes)}），我没接。要我看的话压小一点再发。]`
      return
    }
    const cipher = got.buf
    const plain = mediaDecrypt(cipher, aeskey, looksLikeImage)
    if (plain === undefined) { fail(`解密失败 ${cipher.length} 字节`); return }
    const sniffed = sniffImageMime(plain) ?? 'image/png'

    // 先转成内核认的格式，再谈体积 —— 顺序不能反。
    // 反过来的话小图会走 fitImageToBudget 的「≤1.4MB 原样返回」快路径，
    // 一张 300KB 的 HEIC 就这么一路绿灯进了内核，然后被拒。
    const conv = await toKernelImage(plain, sniffed)
    if (!conv.converted && !kernelAcceptsImage(conv.mimeType)) {
      // 转不了（多半没装 sharp）：明说，别让用户对着「[图片]」干瞪眼
      log('warn', `图片格式内核不认也转不了：${conv.reason}`)
      message.text = `[图片：格式是 ${conv.mimeType}，这台机器没法转成机器人认得的格式（${conv.reason}）]`
      return
    }

    const msgid = message.msgid || 'image'
    const fitted = await fitImageToBudget(conv.data, conv.mimeType)
    const finalMime = kernelAcceptsImage(fitted.mimeType) ? fitted.mimeType : conv.mimeType
    message.images = [{ name: `${msgid}${imageExt(finalMime)}`, data: new Uint8Array(fitted.data), mimeType: finalMime }]
    message.text = '[图片]'
    const bits = [`${finalMime}`, `${fitted.data.length} 字节`]
    if (conv.converted) bits.push(`原图 ${sniffed} 已转成 JPEG`)
    if (fitted.data.length !== conv.data.length) bits.push(`原图 ${conv.data.length} 字节已压缩`)
    log('info', `入站图片已就绪（${bits.join('，')}）`)
  } catch (error) {
    fail(`处理异常 ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * 下载并解密文件 / 视频。与图片同一套加密口径，区别是内容不是图片，
 * 不能用魔数校验，改用严格 PKCS#7 判定解密是否成功。
 * 文件名回调不一定给 → 取 body.file.filename / 魔数嗅探 / url 末段兜底。
 */
export async function attachInboundFile(raw, message, { log = () => {}, maxBytes = 100 * 1024 * 1024 } = {}) {
  const kind = raw.msgtype === 'video' ? 'video' : 'file'
  const node = raw[kind] || {}
  const url = typeof node.url === 'string' ? node.url : ''
  const aeskey = typeof node.aeskey === 'string' ? node.aeskey : ''
  const label = kind === 'video' ? '视频' : '文件'
  const fail = (reason) => {
    log('warn', `${label}未取得（${reason}）`)
    message.text = `[${label}：${reason}，未能读取内容]`
  }
  if (url === '') { fail('回调缺 url'); return }
  const rawName = typeof node.filename === 'string' && node.filename.trim() !== ''
    ? node.filename.trim()
    : (typeof node.file_name === 'string' && node.file_name.trim() !== '' ? node.file_name.trim() : '')
  log('info', `${label}回调 field=${Object.keys(node).join(',')} aeskey=${aeskey.length}字符`)
  try {
    const response = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(60_000) })
    if (!response.ok) { fail(`下载失败 HTTP ${response.status}`); return }
    const got = await readCapped(response, maxBytes)
    if (got.tooLarge) {
      log('warn', `${label}超过上限：${mb(got.bytes)}`)
      message.text = `[${label}：太大了（${mb(got.bytes)}，上限 ${mb(maxBytes)}），我没接。`
        + (kind === 'video' ? '要我看的话剪短一点或者压小一点再发。' : '换个小的再发。') + ']'
      return
    }
    const cipher = got.buf
    // 内容不是图片，没法用魔数；明文兜底只在没 aeskey 时允许（避免把密文当文件）
    const plain = mediaDecrypt(cipher, aeskey, () => true, aeskey === '')
    if (plain === undefined || plain.length === 0) { fail(`解密失败 ${cipher.length} 字节`); return }
    const guessExt = (() => {
      const m = /\.([A-Za-z0-9]{1,8})(?:$|\?|#)/.exec(url)
      return m === null ? '' : `.${m[1]}`
    })()
    const sniffed = sniffFileExt(plain)
    const name = rawName !== '' ? rawName : `${message.msgid || 'file'}${sniffed !== '' ? sniffed : guessExt}`
    // msgtype 说 video、但魔数说不是视频时以魔数为准：否则模型会拿一个图片路径去调
    // video_storyboard，白跑一趟；反过来企微把 mp4 塞进 file 字段时也能认出来。
    const isVideo = looksLikeVideo(plain)
    ;(message.files ??= []).push({ name, data: new Uint8Array(plain), kind: isVideo ? 'video' : 'file' })
    message.text = isVideo ? `[视频] ${name}` : `[${label}] ${name}`
    log('info', `入站${label}已就绪（${name}，${plain.length} 字节${isVideo ? '，识别为视频' : ''}）`)
  } catch (error) {
    fail(`处理异常 ${error instanceof Error ? error.message : String(error)}`)
  }
}
