// 出站上传：参数形态与体积上限
//
// 为什么单独立一个测试：
//   用户报的三处「schema 不一致」里有两条落在同一条链路上 ——
//     wecom_send_as_me 传 text: '字符串'（schema 要 {content}）
//     disk_files_upload 传 file_path（真实字段名是 content_path）
//     media_upload 撞 40058（arguments 上限 1 MiB，原文件只能到 ~768 KB）
//   这三条都不是「权限问题」，是「形态问题」，而且都会表现成
//   「说了要发，对面没收到」—— 用户完全无从察觉。所以要在这里钉死。
//
// 做法：不连 DSH、不连企微。用 buildTools 把工具造出来，喂一个假的 mcpFor，
// 只看「插件到底把什么字段名、什么形态、多大的东西递给了 MCP」。
// 形态错了就一定是 40058 / 类型不匹配，跟服务端权限一点关系都没有。
//
// 跑法：node dev/upload-shape.mjs

import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// 数据目录隔离必须在任何插件模块被 import 之前设置。
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'wecom-upload-shape-'))

let pass = 0
let fail = 0
const ok = (cond, label, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${label}`) }
  else { fail++; console.log(`  ✗ ${label}${extra ? ` → ${extra}` : ''}`) }
}

const { buildTools } = await import('../src/tools/wecom.js')
const outbound = await import('../src/wecom/outbound.js')
const media = await import('../src/wecom/media.js')

const MAX = outbound.MAX_FILE_BYTES

// ---------- 假 MCP：记下每一次 call 的 name + arguments ----------
const calls = []
const fakeMcpFor = async () => ({
  call: async (name, args) => {
    calls.push({ name, args, argBytes: Buffer.byteLength(JSON.stringify(args), 'utf8') })
    if (name === 'media_upload') return { media_id: 'MID_fake', errcode: 0, errmsg: 'ok' }
    return { errcode: 0, errmsg: 'ok' }
  },
})

// 管理员这一轮的原话里带着暗号 —— wecom_send_as_me 的第二道闸靠它。
const SAID = '用我的身份发一条：你好'
const tools = buildTools({
  getConfig: () => ({
    features: { memory: true, localFileAccess: 'ownerAdmin', localFileScope: 'roots' },
  }),
  getClient: () => null,
  mcpFor: fakeMcpFor,
  memory: {},
  chatOfSession: () => ({ isAdmin: true, kind: 'dm', userId: 'u-owner', chatId: 'c-owner' }),
  recentMessages: () => [],
  activity: () => {},
  imagegen: { enabled: () => false, generate: async () => {} },
  lastText: () => SAID,
  log: { info() {}, debug() {}, warn() {} },
})
const byName = (n) => tools.find((t) => t.name === n)
const asMe = byName('wecom_send_as_me')

// ---------- ① message_send 的 text 必须是对象 ----------
console.log('\n【1】wecom_send_as_me：text 传的是对象，不是字符串')
ok(Boolean(asMe), '工具挂上了', tools.map((t) => t.name).join(','))
calls.length = 0
const r1 = await asMe.execute({ to: 'u-owner', kind: 'dm', text: '你好' }, { sessionId: 's1' })
console.log('    →', JSON.stringify(r1).slice(0, 200))
ok(r1?.ok === true, '调用成功', JSON.stringify(r1).slice(0, 200))
const send = calls.filter((c) => c.name === 'message_send').at(-1)
ok(Boolean(send), '真打到了 message_send', calls.map((c) => c.name).join(','))
if (send) {
  ok(typeof send.args.text === 'object' && send.args.text !== null,
    'text 是对象（传字符串会在参数层被拒）', `实际 ${typeof send.args.text}`)
  ok(send.args.text?.content === '你好', 'text.content 是原话', JSON.stringify(send.args.text))
  ok(send.args.msg_type === 'text', 'msg_type=text')
  ok(Boolean(send.args.chat_id), '带了 chat_id')
}

// ---------- ② 超长文本按 2048 截断 ----------
console.log('\n【2】wecom_send_as_me：超长文本按 2048 截断')
calls.length = 0
const r2 = await asMe.execute({ to: 'u-owner', kind: 'dm', text: 'x'.repeat(3000) }, { sessionId: 's1' })
ok(r2?.ok === true, '调用成功', JSON.stringify(r2).slice(0, 200))
const send2 = calls.filter((c) => c.name === 'message_send').at(-1)
if (send2) {
  ok(send2.args.text?.content?.length === 2048, '截到 2048（schema 的 maxLength）',
    `实际 ${send2.args.text?.content?.length}`)
}

// ---------- ③ disk_files_upload 用 content_path ----------
console.log('\n【3】微盘上传：先换 media_id，再传 file_content_media')
const tmpFile = join(process.env.DSH_HOME, 'tiny.txt')
writeFileSync(tmpFile, 'hello')
calls.length = 0
await outbound.uploadToDisk({ path: tmpFile }, { mcpFor: fakeMcpFor }).catch((e) => {
  console.log('    uploadToDisk 抛错（真实服务要授权，这里只看字段名）:', e.message.slice(0, 80))
})
const mu = calls.filter((c) => c.name === 'media_upload').at(-1)
ok(Boolean(mu), '先调了 media_upload 换 media_id', calls.map((c) => c.name).join(','))
if (mu) {
  ok(typeof mu.args.base64_content === 'string' && mu.args.base64_content.length > 0, 'media_upload 带 base64_content')
  ok(mu.args.file_name === 'tiny.txt', 'media_upload 带了 file_name')
}
const up = calls.filter((c) => c.name === 'disk_files_upload').at(-1)
ok(Boolean(up), '真打到了 disk_files_upload', calls.map((c) => c.name).join(','))
if (up) {
  ok(Boolean(up.args.file_content_media), '用的是 file_content_media（必填的 media_id）', JSON.stringify(up.args))
  ok(!('content_path' in up.args), '没再用 content_path（那是微盘里的路径，不是本机路径）', JSON.stringify(up.args))
  ok(!('file_path' in up.args), '没有用不存在的 file_path', JSON.stringify(up.args))
  ok(up.args.file_name === 'tiny.txt', 'file_name 还在')
}

// ---------- ④ 出站文件上限：768 KB，不是 20 MB ----------
console.log('\n【4】出站上限：768 KB（MCP 参数层 1 MiB ÷ base64 膨胀）')
ok(MAX < 1_048_576, '上限小于 1 MiB', `实际 ${MAX}`)
ok(MAX > 700 * 1024, '上限别卡得太保守（要能发常见图片）', `实际 ${MAX}`)
const worstB64 = Math.ceil(MAX / 3) * 4
ok(worstB64 + 1024 < 1_048_576, 'base64 之后仍在上限内（留 1 KB 外壳余量）',
  `b64=${worstB64} 上限=1048576`)

// ---------- ⑤ 超限时本地先拦，别让服务端报 40058 ----------
console.log('\n【5】超过 MCP 上限：不硬发，说清「只能走长连接」')
calls.length = 0
const bigPath = join(process.env.DSH_HOME, 'big.bin')
writeFileSync(bigPath, Buffer.alloc(MAX + 1024, 0x41))
let threw = null
try {
  // 不传 wecom：等同于长连接没连上（那个场景在 dev/upload-ws.mjs 里覆盖）
  await outbound.sendLocalFile({ path: bigPath, chatId: 'u1', chatType: 1 }, { mcpFor: fakeMcpFor })
} catch (e) { threw = e }
ok(Boolean(threw), '超限时抛错，不是硬发')
ok(threw?.code === 'no_ws', '768 KB 以上现在归长连接，没连上就是 no_ws', threw?.code)
ok(/长连接/.test(threw?.message || ''), '报错里说清是长连接的事', threw?.message)
ok(calls.filter((c) => c.name === 'media_upload').length === 0,
  '没有真的去上传（省一次必然失败的请求）')

// 超过长连接那一档的类型上限：必须明说发不出去，不能闷着
const hugePath = join(process.env.DSH_HOME, 'huge.bin')
writeFileSync(hugePath, Buffer.alloc(outbound.MAX_WS_FILE_BYTES.file + 1024, 0x41))
let hugeThrew = null
try {
  await outbound.sendLocalFile({ path: hugePath, chatId: 'u1', chatType: 1 }, { mcpFor: fakeMcpFor, wecom: { connected: true, uploadMedia: async () => ({ media_id: 'x' }) } })
} catch (e) { hugeThrew = e }
ok(hugeThrew?.code === 'too_large', '超过类型上限仍是 too_large', hugeThrew?.code)
ok(/20\.0? *MB|20MB/.test(hugeThrew?.message || '') || /20971/.test(hugeThrew?.message || '') || /20[0-9]+ *KB/.test(hugeThrew?.message || ''),
  '报错里写了类型上限', hugeThrew?.message)

// ---------- ⑥ 图片压缩预算必须等于上传上限 ----------
console.log('\n【6】图片压缩预算 = 上传上限（不然压完还是发不出去）')
ok(media.MCP_UPLOAD_MAX_BYTES === MAX, '图片预算与文件上限是同一个数',
  `${media.MCP_UPLOAD_MAX_BYTES} vs ${MAX}`)
ok(media.MCP_ARG_MAX_BYTES === 1_048_576, '参数层上限写的就是实测的 1048576',
  String(media.MCP_ARG_MAX_BYTES))

// ---------- ⑦ wecom_mcp 的 list 必须把参数一起说出来 ----------
//
// 这是「机器人发不出文件」那条反馈里最根本的一条：
// media_upload 被猜成七八种形状，一路撞 40058。工具名它知道（list 给了），
// 但参数表从来没给过 —— 于是只能猜，猜错就是 40058。
// 这里钉死：list 的输出里必须出现真实参数名，而且必填/枚举也要带上。
console.log('\n【7】wecom_mcp 的 list 把参数表一起给出来')
{
  const schemaOf = {
    media_upload: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['image', 'file', 'video'], description: '素材类型' },
        file_name: { type: 'string', description: '文件名' },
        base64_content: { type: 'string', description: '文件内容的 base64' },
      },
      required: ['type', 'file_name', 'base64_content'],
    },
  }
  const mcpWithSchema = async () => ({
    call: async () => ({ errcode: 0 }),
    listTools: async () => Object.entries(schemaOf).map(([name, inputSchema]) => ({
      name, description: '上传素材', inputSchema,
    })),
  })
  const ownerTools = buildTools({
    getConfig: () => ({ admins: [{ userid: 'u-owner', role: 'owner' }], features: {} }),
    getClient: () => null,
    mcpFor: mcpWithSchema,
    memory: {},
    chatOfSession: () => ({ isAdmin: true, kind: 'dm', userId: 'u-owner', chatId: 'u-owner' }),
    recentMessages: () => [],
    activity: () => {},
    imagegen: { enabled: () => false, generate: async () => {} },
    lastText: () => '',
    log: { info() {}, debug() {}, warn() {} },
  })
  const mcp = ownerTools.find((t) => t.name === 'wecom_mcp')
  const r = await mcp.execute({ action: 'list', service: 'msg' }, { sessionId: 's1' })
  const msg = String(r?.message || '')
  console.log('    →', msg.replace(/\n/g, ' ⏎ ').slice(0, 300))
  ok(r?.ok === true, 'list 成功', JSON.stringify(r).slice(0, 200))
  ok(/base64_content/.test(msg), '给出了真实参数名 base64_content（不是猜的）', msg.slice(0, 200))
  ok(/file_name/.test(msg), '给出了 file_name')
  ok(/必填/.test(msg), '标了哪些是必填')
  ok(/image/.test(msg) && /file/.test(msg), '枚举值给出来了（type 是 image 还是 file 不用猜）')
  ok(!/参数：无/.test(msg), '没有把「无参数」错当成答案')
}

console.log(`\n${fail === 0 ? '✅' : '❌'} 出站上传形态：${pass} 通过 ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
