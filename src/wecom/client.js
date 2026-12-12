// 企微智能机器人长连接客户端
//
// 协议事实（企微文档 path/101463，均经真机验证）：
//   - 连 wss://openws.work.weixin.qq.com
//   - 订阅帧 aibot_subscribe { bot_id, secret }，成功回 { errcode: 0, errmsg: 'ok' }
//   - 心跳 30s（本机实测不心跳会在一段时间后断，但不报错）
//   - **单连接排他**：新订阅会把旧连接踢掉，旧连接收 disconnected_event
//     → 被踢后必须禁自动重连，否则两个实例会互踢乒乓
//   - 入站 aibot_msg_callback / aibot_event_callback
//   - 回复 aibot_respond_msg 必须透传原回调 req_id
//   - 主动推送 aibot_send_msg 要求该会话已被用户激活
//
// ⚠ 必须用 ws 库，不能用 Node 全局 WebSocket：
//    im-union lib/channels/wecom.js:3 原话「Node 全局 WebSocket(undici) 与本服务端
//    升级握手不兼容，实测订阅必失败」。真机复现是 error 事件 + close 1006。

import { createHash, randomBytes } from 'node:crypto'
import { tryRequire } from '../core/deps.js'

let WsLib
try { WsLib = tryRequire('ws') } catch { WsLib = undefined }

export const WS_URL = 'wss://openws.work.weixin.qq.com'
export const HEARTBEAT_MS = 30_000
export const REQUEST_TIMEOUT_MS = 15_000
/** 流式节流：企微官方建议，太快会被限流 */
export const STREAM_THROTTLE_MS = 1_100

/** errcode≠0：服务端明确拒绝，可安全告知 / 不改内容重试 */
export class WecomApiError extends Error {
  constructor(message, errcode) {
    super(message)
    this.name = 'WecomApiError'
    this.errcode = errcode
  }
}

/** 结果不明（超时 / 断连）：禁止自动重发，宁可漏发不双发 */
export class WecomUncertainError extends Error {
  constructor(message) {
    super(message)
    this.name = 'WecomUncertainError'
  }
}

/**
 * 肯定没发出去（socket 没开 / send 抛错）：与「结果不明」是两回事。
 *
 * 为什么要分开：以前这两种情况都扔 WecomUncertainError，上层只能一律当成
 * 「可能发出去了」，于是既不敢重发、又不敢说没发 —— 用户看到的是「没反应」。
 * 其实本地 send 都没成功时，企微那边一定什么都没收到，可以放心地告诉对方
 * 「这条没发出去」，必要时能安全重试。
 */
export class WecomNotSentError extends Error {
  constructor(message) {
    super(message)
    this.name = 'WecomNotSentError'
    this.notSent = true
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function createWecomClient(options) {
  const {
    botId,
    secret,
    log = () => {},
    wsUrl = WS_URL,
    heartbeatMs = HEARTBEAT_MS,
    requestTimeoutMs = REQUEST_TIMEOUT_MS,
    // 注入点：重连行为只能靠可控的假 socket 验证（真 ws 连不上就没法造「第
    // 一次失败、第二次成功」这种序列）。生产路径不传，行为完全不变。
    wsLib: injectedWs,
  } = options
  const Ws = injectedWs || WsLib

  let ws
  let connected = false
  /** 被新连接踢掉 —— 置位后禁自动重连，防互踢乒乓 */
  let kicked = false
  let stopped = false
  let heartbeatTimer
  let reconnectTimer
  let reconnectDelay = 2_000
  let reqSeq = 0
  // reqId → [{ resolve, reject, timer }]
  //
  // ⚠ 值是「队列」不是单个 waiter：被动回复用的是**入站消息的 req_id**
  //   （aibot_respond_msg 必须带原 req_id），而同一轮里预回复和正式回复可能
  //   同时用同一个 req_id 在途。以前这里是 Map<reqId, waiter>，后者 set 会
  //   直接覆盖前者 —— 前一个 promise 永远不 settle（只能等 15 秒超时），
  //   而两个响应帧里先到的那帧会被后到的 waiter 认领，结果对错人。
  const inflight = new Map()
  const msgListeners = []
  const eventListeners = []
  const stateListeners = []

  const newReqId = (prefix) => `${prefix}_${Date.now()}_${++reqSeq}`

  function setState(patch) {
    for (const fn of stateListeners) {
      try { fn(patch) } catch {}
    }
  }

  function startHeartbeat() {
    stopHeartbeat()
    heartbeatTimer = setInterval(() => {
      if (!connected) return
      try { ws?.send(JSON.stringify({ cmd: 'ping', headers: { req_id: newReqId('ping') } })) } catch {}
    }, heartbeatMs)
    heartbeatTimer.unref?.()
  }
  function stopHeartbeat() {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = undefined }
  }

  function clearInflight(reason) {
    for (const [, waiters] of inflight) {
      for (const waiter of waiters) {
        clearTimeout(waiter.timer)
        // 在途请求随连接拆除结果不明 —— 按 uncertain 终结，不伪装成确定性失败
        waiter.reject(new WecomUncertainError(reason))
      }
    }
    inflight.clear()
  }

  /** 把 waiter 挂到 reqId 的队列上 */
  function pushWaiter(reqId, waiter) {
    const list = inflight.get(reqId)
    if (list) list.push(waiter)
    else inflight.set(reqId, [waiter])
  }

  /** 把某个 waiter 从队列里摘掉（超时 / send 失败时用；不能整条删，别人还在等） */
  function dropWaiter(reqId, waiter) {
    const list = inflight.get(reqId)
    if (!list) return
    const i = list.indexOf(waiter)
    if (i >= 0) list.splice(i, 1)
    if (!list.length) inflight.delete(reqId)
  }

  /** 发一帧并等响应（req_id 关联） */
  function request(frame, prefix, timeoutMs = requestTimeoutMs) {
    return new Promise((resolve, reject) => {
      // 注意：不能判 connected —— 订阅帧本身就是在 connected 置 true 之前发的。
      // 这里只看 socket 是否处于 OPEN。
      const OPEN = Ws?.OPEN ?? 1
      if (!ws || ws.readyState !== OPEN) {
        // 本地根本没发出去，企微一定没收到 —— 不是「结果不明」，是「肯定没发」。
        reject(new WecomNotSentError('长连接未就绪，这条没发出去'))
        return
      }
      const reqId = frame.headers?.req_id || newReqId(prefix)
      frame.headers = { ...(frame.headers || {}), req_id: reqId }
      const waiter = { resolve, reject, timer: 0 }
      waiter.timer = setTimeout(() => {
        dropWaiter(reqId, waiter)
        reject(new WecomUncertainError(`请求超时（${prefix}）`))
      }, timeoutMs)
      waiter.timer.unref?.()
      pushWaiter(reqId, waiter)
      try {
        ws.send(JSON.stringify(frame))
      } catch (error) {
        clearTimeout(waiter.timer)
        dropWaiter(reqId, waiter)
        // send 抛错 = 帧没进 socket，同样可以肯定没发出去
        reject(new WecomNotSentError(`发送失败：${error.message}`))
      }
    })
  }

  function handleFrame(raw) {
    if (typeof raw !== 'string' || raw === '') return
    let frame
    try { frame = JSON.parse(raw) } catch { log('warn', '收到非法 JSON 帧，忽略'); return }

    const reqId = frame.headers?.req_id

    // 响应帧：无 cmd、带 errcode，按 req_id 关联
    if (frame.cmd === undefined && reqId !== undefined) {
      // 同一 req_id 可能有多帧在途（预回复 + 正式回复），按先进先出认领。
      // 企微对同一 req_id 的响应本身不保证顺序，但同序认领是这里能做到的最优：
      // 覆盖式 Map 时代「后 set 的 waiter 认领先到的帧」才是真正的错配。
      const queue = inflight.get(reqId)
      const waiter = queue && queue.length ? queue.shift() : null
      if (queue && queue.length === 0) inflight.delete(reqId)
      if (waiter) {
        clearTimeout(waiter.timer)
        const errcode = Number(frame.errcode ?? 0)
        if (errcode === 0) waiter.resolve(frame)
        else waiter.reject(new WecomApiError(frame.errmsg || `errcode ${errcode}`, errcode))
      } else if (reqId.startsWith('ping')) {
        // 心跳回包，忽略
      }
      return
    }

    // 入站消息
    if (frame.cmd === 'aibot_msg_callback') {
      for (const fn of msgListeners) { try { fn(frame) } catch (error) { log('error', `消息处理异常：${error.message}`) } }
      return
    }

    // 事件：enter_chat / template_card_event / feedback_event / disconnected_event
    if (frame.cmd === 'aibot_event_callback') {
      const type = frame.body?.event?.eventtype || frame.body?.eventtype || ''
      if (type === 'disconnected_event') {
        kicked = true
        connected = false
        // 被踢之后这条连接不会再回来了，在途请求必须当场终结、心跳必须停 ——
        // 以前只改状态不动这些：每个在途请求都要干等 15 秒超时才 reject，
        // 心跳还接着往一条死连接上发帧，日志里继续刷无关的失败。
        stopHeartbeat()
        clearInflight('被新连接踢下线')
        setState({ connected: false, kicked: true, reason: '被新连接踢下线（同一机器人只能有一个长连接）' })
        log('warn', '被新连接踢下线 —— 已禁用自动重连，避免互踢')
      }
      for (const fn of eventListeners) { try { fn(frame) } catch {} }
      return
    }

    // 未知帧（心跳 ack 等）
    if (frame.cmd) log('debug', `未处理的帧 cmd=${frame.cmd}`)
  }

  function scheduleReconnect() {
    if (stopped || kicked) return
    if (reconnectTimer) return
    const delay = reconnectDelay
    reconnectDelay = Math.min(reconnectDelay * 2, 60_000)
    log('info', `${Math.round(delay / 1000)} 秒后重连`)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      connect().catch((error) => {
        log('warn', `重连失败：${error.message}`)
        // 失败必须接着排下一轮。
        // 少了这一句就是「网络一抖，插件永久躺平」：开机时如果 Wi-Fi 比 DSH 起得慢，
        // 第一次重连拿到 ECONNREFUSED，之后就再也不会试了 —— 面板显示「断开」，
        // 用户以为机器人挂了，实际上它在等一个永远不会来的回调。
        scheduleReconnect()
      })
    }, delay)
    reconnectTimer.unref?.()
  }

  async function connect() {
    if (stopped) throw new Error('已停止')
    if (kicked) throw new Error('已被踢下线，请先手动重连')
    if (connected) return

    if (!Ws) {
      throw new Error('缺少 ws 库（企微长连接必须用 ws，Node 全局 WebSocket 与本服务端握手不兼容）')
    }
    if (!botId || !secret) throw new Error('bot_id / secret 未配置')

    if (ws) { try { ws.removeAllListeners(); ws.close() } catch {} ws = undefined }

    ws = new Ws(wsUrl)

    await new Promise((resolve, reject) => {
      let settled = false
      const fail = (error) => {
        if (settled) return
        settled = true
        reject(error)
      }
      const succeed = () => {
        if (settled) return
        settled = true
        resolve()
      }

      ws.on('open', () => {
        void (async () => {
          try {
            await request({ cmd: 'aibot_subscribe', headers: {}, body: { bot_id: botId, secret } }, 'sub')
            connected = true
            kicked = false
            reconnectDelay = 2_000
            startHeartbeat()
            setState({ connected: true, kicked: false, reason: '' })
            log('info', '长连接已建立（订阅成功）')
            succeed()
          } catch (error) {
            // 订阅失败必须把 socket 关掉。以前只 reject、socket 还开着，
            // 服务端过一会儿把它断掉 → 触发 scheduleReconnect() → 又开一条 ——
            // 越积越多，面板上还显示「连接中」（因为 client 不是 null）。
            try { ws.removeAllListeners(); ws.close() } catch {}
            ws = undefined
            connected = false
            fail(error instanceof Error ? error : new Error(String(error)))
          }
        })()
      })

      ws.on('error', (error) => {
        if (!settled) fail(new WecomUncertainError(`长连接失败：${error?.message || '未知网络错误'}`))
      })

      ws.on('close', (code) => {
        const wasConnected = connected
        connected = false
        stopHeartbeat()
        clearInflight('长连接已断开')
        setState({ connected: false, kicked, reason: `连接关闭（code ${code}）` })
        if (!settled) fail(new WecomUncertainError(`长连接在订阅完成前关闭（code ${code}）`))
        // 凡是「我们自己没打算断」的关闭，都要接着排重连 —— 包括首次连接就失败。
        // 以前这里写的是 else if (wasConnected && ...)，于是开机时网络比 DSH 慢
        // 一点点（订阅前就 close）就永远不再试；面板一直显示「断开」，
        // 用户以为机器人自己挂了，实际上重连链从第一环就没接上。
        if (!stopped && !kicked) {
          if (wasConnected) log('warn', `长连接断开（code ${code}），准备重连`)
          else log('warn', `连接没建起来（code ${code}），准备重连`)
          scheduleReconnect()
        }
      })

      ws.on('message', (data) => handleFrame(data?.toString?.() ?? String(data)))

      setTimeout(() => fail(new WecomUncertainError('连接超时')), requestTimeoutMs).unref?.()
    })
  }

  async function disconnect() {
    stopped = true
    stopHeartbeat()
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = undefined }
    connected = false
    clearInflight('主动断开')
    try { ws?.removeAllListeners(); ws?.close() } catch {}
    ws = undefined
    setState({ connected: false, kicked: false, reason: '已主动断开' })
  }

  /** 重新开始（用户点「重连」） */
  async function restart() {
    await disconnect()
    stopped = false
    kicked = false
    reconnectDelay = 2_000
    return connect()
  }

  /**
   * 被动回复：必须带原回调的 req_id。
   * @param {string} reqId 原入站帧的 headers.req_id
   * @param {object} body { msgtype, markdown|text|... }
   */
  async function respond(reqId, body) {
    return request({ cmd: 'aibot_respond_msg', headers: { req_id: reqId }, body }, 'resp')
  }

  /**
   * 流式回复。
   * 企微要求：首次发送起 10 分钟内必须 finish，否则那条消息会卡在「正在输入」。
   * @param {string} reqId 原回调 req_id
   * @param {object} opts { onWarn }
   */
  function createStream(reqId, opts = {}) {
    const id = randomBytes(8).toString('hex')
    const startedAt = Date.now()
    let lastSentAt = 0
    let lastText = ''
    let finished = false
    let aborted = false
    const HARD_LIMIT = 10 * 60 * 1000
    const SOFT_LIMIT = 8 * 60 * 1000

    const send = async (markdown, finish) => {
      const body = {
        msgtype: 'stream',
        stream: { id, ...(finish ? { finish: true } : {}), content: markdown },
      }
      return request({ cmd: 'aibot_respond_msg', headers: { req_id: reqId }, body }, 'stream')
    }

    return {
      get elapsed() { return Date.now() - startedAt },
      get finished() { return finished },
      async update(markdown) {
        if (finished || aborted) return
        const now = Date.now()
        if (now - lastSentAt < STREAM_THROTTLE_MS) return
        // 到软上限先 finish 一段，避免撞 10 分钟硬墙
        if (now - startedAt > SOFT_LIMIT) {
          await this.finish(markdown + '\n\n（还在弄，弄完再跟你说）')
          return
        }
        lastSentAt = now
        lastText = markdown
        try {
          await send(markdown, false)
        } catch (error) {
          log('debug', `流式更新失败：${error.message}`)
        }
      },
      async finish(markdown) {
        if (finished) return { uncertain: false }
        finished = true
        const text = markdown || lastText || '（没有内容）'
        try {
          await send(text, true)
          return { uncertain: false }
        } catch (error) {
          if (error instanceof WecomApiError) throw error
          return { uncertain: true, error }
        }
      },
      abort() { aborted = true },
    }
  }

  /**
   * 主动推送。前提：该会话已被用户激活（用户先给机器人发过消息）。
   * 限速每会话 30 条/分钟、1000 条/小时。
   * @param {string} chatId 单聊传 userid，群聊传群 chatid
   * @param {1|2} chatType 1 = 单聊，2 = 群聊
   */
  async function send(chatId, chatType, body) {
    return request({
      cmd: 'aibot_send_msg',
      headers: { req_id: newReqId('send') },
      body: { chatid: chatId, chat_type: chatType, ...body },
    }, 'send')
  }

  async function sendText(chatId, chatType, text) {
    return send(chatId, chatType, { msgtype: 'markdown', markdown: { content: text } })
  }

  /**
   * 长连接分片上传临时素材：init → chunk × N → finish，返回 { type, media_id, created_at }。
   *
   * 与 MCP 的 media_upload 是两条通道：MCP 一次 tools/call 的参数上限 1 MiB（40058），
   * 这里每片 512 KB（base64 前），不受那个限制。
   * 帧格式照企微官方 @wecom/aibot-node-sdk 的 uploadMedia，2026-12-07 真机验证 19 MB 文件可过。
   *
   * ⚠ 传得动不等于收得下：企微**文件素材**的硬上限是 20 MB（20 MB(20971520) 通过、
   * 20.5 MB 报 40006 invalid file size，真机二分）。SDK 那句「100 片 ≈ 50 MB」
   * 在本场景不成立——所以这里先拦 20 MB，别白传几十片再被服务端打回来。
   */
  async function uploadMedia(buffer, { type = 'file', filename = 'file' } = {}) {
    const CHUNK_SIZE = 512 * 1024
    const MAX_BYTES = 20 * 1024 * 1024
    const UPLOAD_TIMEOUT_MS = 30_000
    const totalSize = buffer.length
    if (totalSize > MAX_BYTES) {
      throw new WecomApiError(`文件 ${(totalSize / 1048576).toFixed(1)} MB，超过企微文件素材上限 20 MB`, -1)
    }
    const totalChunks = Math.max(1, Math.ceil(totalSize / CHUNK_SIZE))
    const md5 = createHash('md5').update(buffer).digest('hex')
    const init = await request({
      cmd: 'aibot_upload_media_init',
      headers: { req_id: newReqId('upinit') },
      body: { type, filename, total_size: totalSize, total_chunks: totalChunks, md5 },
    }, 'upinit', UPLOAD_TIMEOUT_MS)
    const uploadId = init?.body?.upload_id
    if (!uploadId) throw new WecomApiError(`上传初始化没返回 upload_id：${JSON.stringify(init?.body ?? {}).slice(0, 200)}`, -1)

    // 并发照官方 SDK：片数多了并发要降，否则企微后端会回 system error
    const concurrency = totalChunks <= 4 ? totalChunks : totalChunks <= 10 ? 3 : 2
    let nextIndex = 0
    const errors = []
    const worker = async () => {
      while (nextIndex < totalChunks) {
        const index = nextIndex++
        const start = index * CHUNK_SIZE
        const chunk = buffer.subarray(start, Math.min(start + CHUNK_SIZE, totalSize))
        let lastError = null
        for (let attempt = 0; attempt <= 2; attempt += 1) {
          try {
            await request({
              cmd: 'aibot_upload_media_chunk',
              headers: { req_id: newReqId('upchunk') },
              body: { upload_id: uploadId, chunk_index: index, base64_data: chunk.toString('base64') },
            }, 'upchunk', UPLOAD_TIMEOUT_MS)
            lastError = null
            break
          } catch (error) {
            lastError = error
            if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)))
          }
        }
        if (lastError) { errors.push(lastError); return }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, totalChunks) }, () => worker()))
    if (errors.length) throw errors[0]

    const finish = await request({
      cmd: 'aibot_upload_media_finish',
      headers: { req_id: newReqId('upfin') },
      body: { upload_id: uploadId },
    }, 'upfin', UPLOAD_TIMEOUT_MS)
    const mediaId = finish?.body?.media_id
    if (!mediaId) throw new WecomApiError(`上传完成没返回 media_id：${JSON.stringify(finish?.body ?? {}).slice(0, 200)}`, -1)
    log('info', `分片上传完成：${filename}（${totalSize} 字节，${totalChunks} 片）`)
    return { type: finish?.body?.type ?? type, media_id: mediaId, created_at: finish?.body?.created_at }
  }

  return {
    connect,
    disconnect,
    restart,
    respond,
    createStream,
    send,
    sendText,
    uploadMedia,
    onMessage(fn) { msgListeners.push(fn); return () => { const i = msgListeners.indexOf(fn); if (i >= 0) msgListeners.splice(i, 1) } },
    onEvent(fn) { eventListeners.push(fn); return () => { const i = eventListeners.indexOf(fn); if (i >= 0) eventListeners.splice(i, 1) } },
    onState(fn) { stateListeners.push(fn); return () => { const i = stateListeners.indexOf(fn); if (i >= 0) stateListeners.splice(i, 1) } },
    get connected() { return connected },
    get kicked() { return kicked },
  }
}
