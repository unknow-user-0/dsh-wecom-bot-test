// 依赖页的后端接口：路由真的挂上去了、返回的结构面板能吃。
//
// 为什么必须测这个：dev/deps.mjs 测的是 download.js / probe.js 里的函数，
// 全是直接 import 调的 —— 就算 host.js 里 route 写错名字、忘了注册、
// 或者 depsReport 少给一个字段，那些测试全绿，面板上照样是一页空白。
// 这条链路只在「真的 apply 一遍」的时候才露馅。
//
// 跑：node dev/deps-api.mjs

import { startFakeWecom } from './fake-wecom.js'
import { createFakeHost } from './fake-host.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = 18107
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'wecom-deps-api-'))
process.env.DSH_WECOM_WS_URL = `ws://127.0.0.1:${PORT}`

const problems = []
const check = (good, name, extra = '') => {
  console.log(`${good ? '✅' : '❌'} ${name}${extra ? '：' + extra : ''}`)
  if (!good) problems.push(name + (extra ? '：' + extra : ''))
}

const server = startFakeWecom({ port: PORT })
await server.listen()
const host = createFakeHost({})
const mod = await import('../src/host.js')
const dispose = mod.apply(host.ctx)
const api = (p, body) => host.callRoute('/wecom-bot/api' + p, body)

try {
  // ---------- 一、接口在不在 ----------
  console.log('\n一、「依赖」页要的接口都挂上了')
  for (const p of ['/deps', '/deps/recheck', '/deps/pick', '/deps/dir', '/deps/download', '/deps/download/status', '/deps/download/clear']) {
    const r = await api(p, p.includes('status') || p.includes('clear') ? undefined : {})
    check(r && r.ok !== undefined && !String(r.message || '').includes('没有这个接口'), `${p} 存在`, r?.message || '')
  }

  // ---------- 二、/deps 的返回形状 ----------
  console.log('\n二、/deps 返回的东西面板都吃得到')
  const d = (await api('/deps')).deps
  check(Boolean(d), '有 deps 字段')
  for (const k of ['ffmpeg', 'ytdlp', 'asr']) {
    const row = d?.[k]
    check(Boolean(row), `${k} 有自己的一条`)
    check(typeof row?.ok === 'boolean', `${k}.ok 是布尔（面板用它上色）`, String(row?.ok))
    check(typeof row?.name === 'string' && row.name.length > 0, `${k}.name 有名字`, row?.name)
    check(typeof row?.hint === 'string', `${k}.hint 有说明文字`)
    check(typeof row?.canDownload === 'boolean', `${k}.canDownload 是布尔（决定给不给下载按钮）`, String(row?.canDownload))
  }
  check(d?.ffmpeg?.canDownload === true && d?.ytdlp?.canDownload === true, 'ffmpeg / yt-dlp 能下载')
  check(d?.asr?.canDownload === false, 'ASR 不能下载（它是服务不是文件）')
  check(typeof d?.asr?.state === 'string', 'ASR 有 state（区分「没配」和「配了没起来」）', d?.asr?.state)
  check(Array.isArray(d?.sources?.ffmpeg) && d.sources.ffmpeg.length > 0, 'ffmpeg 的源清单非空')
  check(Array.isArray(d?.sources?.ytdlp) && d.sources.ytdlp.length > 0, 'yt-dlp 的源清单非空')
  check(typeof d?.sources?.ffmpeg?.[0]?.host === 'string', '源带了 host（面板要展示「从哪下」）', d?.sources?.ffmpeg?.[0]?.host)
  check(typeof d?.destDir === 'string' && d.destDir.length > 0, '给了落盘目录', d?.destDir)
  check(d?.job === null || typeof d?.job === 'object', 'job 要么是 null 要么是对象')

  // 三个依赖名必须跟老大定的叫法一致
  check(d?.ffmpeg?.name === 'ffmpeg', 'ffmpeg 的名字就是 ffmpeg（不许带括号解释）', d?.ffmpeg?.name)
  check(d?.ytdlp?.name === 'yt-dlp', 'yt-dlp 的名字就是 yt-dlp', d?.ytdlp?.name)
  check(d?.asr?.name === '语音转文字（ASR）', 'ASR 保持原名', d?.asr?.name)

  // ---------- 三、重新检测 ----------
  console.log('\n三、重新检测')
  const before = Date.now()
  const rc = await api('/deps/recheck', {})
  check(rc?.ok === true, '能重新检测')
  check(rc?.lastCheckAt >= before - 1000, '记下了检测时间（面板要显示「上次检查」）', String(rc?.lastCheckAt))
  const again = (await api('/deps')).deps
  check(again?.lastCheckAt === rc?.lastCheckAt, '再取一次，时间是同一个（真的存下来了）')

  // ---------- 四、手动指定目录 ----------
  console.log('\n四、手动连接（填目录）')
  const bad = await api('/deps/dir', { dep: 'asr', dir: 'D:\\whatever' })
  check(bad?.ok === false, 'ASR 不接受指定目录（它不是文件）', bad?.message)
  const setDir = await api('/deps/dir', { dep: 'ytdlp', dir: 'D:\\tools' })
  check(setDir?.ok === true, '能记住 yt-dlp 的位置')
  check(setDir?.deps?.ytdlp?.checked > 0, '记住后立刻重探了一遍（不是等下次）', String(setDir?.deps?.ytdlp?.checked))
  const cleared = await api('/deps/dir', { dep: 'ytdlp', dir: '' })
  check(cleared?.ok === true, '传空串能清掉')
  check(!JSON.stringify(cleared?.deps || '').includes('D:\\\\tools'), '清掉之后不再提那个目录')

  // 目录里真有文件时要认出来
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const tools = join(process.env.DSH_HOME, 'mytools')
  mkdirSync(tools, { recursive: true })
  writeFileSync(join(tools, 'yt-dlp.exe'), Buffer.concat([Buffer.from('MZ'), Buffer.alloc(4096)]))
  const hit = await api('/deps/dir', { dep: 'ytdlp', dir: tools })
  check(hit?.deps?.ytdlp?.ok === true, '指定了一个真有 yt-dlp.exe 的目录 → 立刻认出来', hit?.deps?.ytdlp?.path)
  check(hit?.deps?.ytdlp?.needRestart === true, '并且提示「要重启才生效」（上游在启动时就拿了路径）')

  // ---------- 五、下载接口的边界 ----------
  console.log('\n五、下载')
  const nope = await api('/deps/download', { dep: 'asr' })
  check(nope?.ok === false, 'ASR 不能下载', nope?.message)
  const unknown = await api('/deps/download', { dep: 'nonsense' })
  check(unknown?.ok === false, '不认识的依赖名会被挡住', unknown?.message)
  const job = (await api('/deps/download/status')).job
  check(job === null, '没点下载时没有假 job')
} finally {
  try { dispose() } catch {}
  try { await server.close() } catch {}
}

console.log(problems.length ? `\n❌ 依赖接口：${problems.length} 处不对` : '\n✅ 依赖接口全通')
process.exit(problems.length ? 1 : 0)
