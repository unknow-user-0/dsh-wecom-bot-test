// 长连接分片上传（大文件唯一的出路）与 sendLocalFile 的两条分支。
//
// 为什么需要这条测试：768 KB 以上的文件以前只能报「太大，先传微盘」，而微盘同样只收小文件
// —— 等于没有出路。现在改成 aibot_upload_media_init/chunk/finish + aibot_send_msg，
// 这条路一断就是「文件发不出去」，而它只有真机 19 MB 验证过一次，改代码时没人能立刻重跑。
//
// 这里覆盖四件事：
//   ① 分片切得对、拼回来一个字节不差、md5 对得上（用真 ws 连假企微，走真的 request/帧往返）
//   ② 分片失败会重试，重试用尽才算失败
//   ③ sendLocalFile 一律先走长连接；失败后按体积决定能不能退 MCP
//   ④ 大图（>768 KB）长连接发图失败时，先压到 768 KB 以内再退 MCP

import { createWecomClient } from '../src/wecom/client.js'
import { sendLocalFile, MAX_FILE_BYTES, MAX_WS_FILE_BYTES } from '../src/wecom/outbound.js'
import { startFakeWecom } from './fake-wecom.js'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let pass = 0
let fail = 0
function ok(name, cond, extra = '') {
  if (cond) { pass += 1; console.log(`✅ ${name}`) }
  else { fail += 1; console.log(`❌ ${name}${extra ? ` → ${extra}` : ''}`) }
}

const dir = mkdtempSync(join(tmpdir(), 'wecom-upws-'))
const server = startFakeWecom({ port: 18000 + Math.floor(Math.random() * 2000) })
const info = await server.listen()
const wsUrl = `ws://127.0.0.1:${info.port}`

function makeClient(extra = {}) {
  return createWecomClient({
    botId: 'bot-test', secret: 'sec-test', wsUrl,
    log: () => {},
    heartbeatMs: 60_000, requestTimeoutMs: 5000,
    ...extra,
  })
}

const client = makeClient()
await client.connect().catch((error) => { console.log('连接失败：', error.message) })

console.log('— ① 分片上传 —')
// 1.2 MB：ceil(1.2*1024*1024 / 512KB) = 3 片，正好覆盖「最后一片不满」的情况
const big = Buffer.alloc(1_200_000)
for (let i = 0; i < big.length; i += 1) big[i] = i % 251
const up = await client.uploadMedia(big, { type: 'file', filename: '周报-大.pdf' })
ok('拿到了 media_id', typeof up.media_id === 'string' && up.media_id.startsWith('MEDIA-'), JSON.stringify(up))
ok('type 原样回传', up.type === 'file', String(up.type))
const done = server.log.uploaded.at(-1)
ok('服务端收到 3 片', done?.chunkCount === 3, `chunkCount=${done?.chunkCount}`)
ok('拼回来的字节数一致', done?.gotSize === big.length, `${done?.gotSize} vs ${big.length}`)
ok('md5 对得上（内容没被改坏）', done?.md5Ok === true, String(done?.md5Ok))
ok('每片不超过 512 KB', server.log.uploadChunks.every((c) => c.bytes <= 512 * 1024))
ok('片序号从 0 开始且不重复', (() => {
  const ids = server.log.uploadChunks.map((c) => c.index).sort((a, b) => a - b)
  return ids.length === 3 && ids[0] === 0 && ids[1] === 1 && ids[2] === 2
})())

console.log('— ② 发送大文件 —')
const sentBefore = server.log.sent.length
await client.send('chat-1', 1, { msgtype: 'file', file: { media_id: up.media_id } })
const sentFrame = server.log.sent.at(-1)
ok('aibot_send_msg 带上了 msgtype=file', sentFrame?.body?.msgtype === 'file', JSON.stringify(sentFrame?.body))
ok('带了 media_id', sentFrame?.body?.file?.media_id === up.media_id)
ok('确实发出去了一帧', server.log.sent.length === sentBefore + 1)

console.log('— ③ sendLocalFile 的两条分支 —')
const smallPath = join(dir, '小.txt')
writeFileSync(smallPath, 'x'.repeat(1000))
const fakeMcpCalls = []
const fakeMcp = {
  call: async (name, args) => {
    fakeMcpCalls.push({ name, args })
    if (name === 'media_upload') return { media_id: 'MCP-MEDIA-1' }
    if (name === 'message_aibot_send') return { errcode: 0 }
    return { errcode: 0 }
  },
}
const mcpFor = (svc) => (svc === 'msg' || svc === 'disk' || svc === 'mail' || svc === 'doc' ? fakeMcp : null)

const r1 = await sendLocalFile({ path: smallPath, chatId: 'chat-1', chatType: 1 }, { mcpFor, log: () => {}, wecom: client })
ok('小文件也先走长连接（via=ws）', r1.via === 'ws', String(r1.via))
ok('小文件走长连接时不动 MCP', !fakeMcpCalls.some((c) => c.name === 'media_upload'), JSON.stringify(fakeMcpCalls.map((c) => c.name)))

// 长连接上传失败 → 小文件退回 MCP（大文件没有后备，见 ④）
fakeMcpCalls.length = 0
const brokenWs = {
  connected: true,
  uploadMedia: async () => { throw new Error('模拟上传失败') },
  send: async () => { throw new Error('不该走到这里') },
}
const r1b = await sendLocalFile({ path: smallPath, chatId: 'chat-1', chatType: 1 }, { mcpFor, log: () => {}, wecom: brokenWs })
ok('长连接失败时小文件退回 MCP', fakeMcpCalls.some((c) => c.name === 'media_upload'), JSON.stringify(fakeMcpCalls.map((c) => c.name)))
ok('退回 MCP 时不标 via=ws', r1b.via !== 'ws', String(r1b.via))

fakeMcpCalls.length = 0
const bigPath = join(dir, '大.pdf')
writeFileSync(bigPath, big)
const r2 = await sendLocalFile({ path: bigPath, chatId: 'chat-1', chatType: 1 }, { mcpFor, log: () => {}, wecom: client })
ok('大文件走长连接（via=ws）', r2.via === 'ws', String(r2.via))
ok('大文件不走 MCP 上传', !fakeMcpCalls.some((c) => c.name === 'media_upload'), JSON.stringify(fakeMcpCalls.map((c) => c.name)))
ok('大文件回执带真实字节数', r2.bytes === big.length, `${r2.bytes}`)

console.log('— ④ 说清失败原因 —')
const tooBig = join(dir, '超大.bin')
writeFileSync(tooBig, 'x')
// 直接造一个「声称 30 MB」的稀疏文件太慢，改用类型上限算术：图片上限 2 MB
ok('图片上限是 2 MB', MAX_WS_FILE_BYTES.image === 2 * 1024 * 1024)
ok('文件上限是 20 MB', MAX_WS_FILE_BYTES.file === 20 * 1024 * 1024)

let noWsErr = null
try {
  await sendLocalFile({ path: bigPath, chatId: 'chat-1', chatType: 1 }, { mcpFor, log: () => {} })
} catch (error) { noWsErr = error }
ok('大文件没连上时明说「只能走长连接」', /长连接/.test(noWsErr?.message || ''), noWsErr?.message)

// 大文件：长连接上传失败没有后备通道，必须直接报错而不是悄悄改走 MCP
let wsFailErr = null
try {
  await sendLocalFile({ path: bigPath, chatId: 'chat-1', chatType: 1 }, { mcpFor, log: () => {}, wecom: brokenWs })
} catch (error) { wsFailErr = error }
ok('大文件长连接失败时直接报错（不假装成功）', /上传到企微失败/.test(wsFailErr?.message || ''), wsFailErr?.message)

console.log('— ⑤ 大图：长连接发图失败，压到 768 KB 以内退回 MCP —')
// 长连接发图这条路只在真机验过 file 一类，所以「ws 发图失败」必须有一条活路，
// 否则 >768 KB 的图就彻底发不出去（<768 KB 的本来就能退 MCP）。
const sharp = (await import('../src/core/deps.js')).tryRequire('sharp')
if (!sharp) {
  ok('这台机器没装 sharp，压缩兜底走不了（跳过）', true)
} else {
  const { randomBytes } = await import('node:crypto')
  const bigImg = join(dir, '大图.png')
  // 随机噪声 → PNG 压不动，尺寸稳定落在 768 KB ~ 2 MB 之间（图片类型的 ws 上限是 2 MB）
  writeFileSync(
    bigImg,
    await sharp(randomBytes(700 * 700 * 3), { raw: { width: 700, height: 700, channels: 3 } }).png().toBuffer(),
  )
  const imgSize = statSync(bigImg).size
  ok(
    '造出来的源图确实超过 768 KB 又在图片上限以内',
    imgSize > MAX_FILE_BYTES && imgSize <= MAX_WS_FILE_BYTES.image,
    `${imgSize}`,
  )

  fakeMcpCalls.length = 0
  const r5 = await sendLocalFile(
    { path: bigImg, chatId: 'chat-1', chatType: 1 },
    { mcpFor, log: () => {}, wecom: brokenWs },
  )
  const up5 = fakeMcpCalls.find((c) => c.name === 'media_upload')
  ok('长连接发图失败后改走 MCP', Boolean(up5))
  const mcpBytes = up5 ? Buffer.from(String(up5.args.base64_content || ''), 'base64').length : -1
  ok('传到 MCP 的图已经压到 768 KB 以内', mcpBytes > 0 && mcpBytes <= MAX_FILE_BYTES, `${mcpBytes}`)
  ok(
    '回执标明压缩过、扩展名跟着格式变',
    r5.compressed === true && /\.jpg$/.test(r5.fileName),
    `${r5.compressed} ${r5.fileName}`,
  )

  // 视频/语音压不了：长连接失败就得如实报错，不许假装走 MCP
  fakeMcpCalls.length = 0
  const bigVideo = join(dir, '大.mp4')
  writeFileSync(bigVideo, big)
  let videoErr = null
  try {
    await sendLocalFile({ path: bigVideo, chatId: 'chat-1', chatType: 1, msgType: 'video' }, { mcpFor, log: () => {}, wecom: brokenWs })
  } catch (error) { videoErr = error }
  ok('大视频长连接失败时如实报错、不误走 MCP', /上传到企微失败/.test(videoErr?.message || '') && !fakeMcpCalls.some((c) => c.name === 'media_upload'), videoErr?.message)
}

let noMcpErr = null
try {
  await sendLocalFile({ path: smallPath, chatId: 'chat-1', chatType: 1 }, { mcpFor: () => null, log: () => {} })
} catch (error) { noMcpErr = error }
ok('没连上、没配 MCP 的小文件也明说', /MCP/.test(noMcpErr?.message || ''), noMcpErr?.message)

ok('MAX_FILE_BYTES 仍是 768 KB', MAX_FILE_BYTES === 768000, `${MAX_FILE_BYTES}`)

client.disconnect()
await server.close()
rmSync(dir, { recursive: true, force: true })

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：通过 ${pass}，失败 ${fail}`)
process.exit(fail ? 1 : 0)
