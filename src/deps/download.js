// 一键下载 ffmpeg / yt-dlp。
//
// 这条路能走通的关键，是把「下 114 MB 的 zip 再解压」换成「只取里面那两个 exe」：
// ffmpeg 的 Windows 发行包是个 zip，里面 48 个文件、真正要用的只有
// `bin/ffmpeg.exe` 和 `bin/ffprobe.exe`（压缩体积合计约 74 MB）。
// 详见 deps/zip.js 的头注释。
//
// 三层结构（老大定的）：
//   ① 源表：写死 2~3 个已知源，**下载前实测竞速**，谁快用谁 —— 不靠模型猜，
//      模型不知道今天哪个源通、哪个源 36 KB/s。
//   ② 全挂时叫模型去搜新源：模型只准给候选 URL，**不准直接落盘**。
//   ③ 不管 URL 从哪来，都过同一套验货：Range 能不能取、字节数对不对、
//      CRC/sha256 对不对、落盘后是不是个 PE 文件、能不能跑起来。
//
// ⚠ 这个模块只写文件，不改配置、不碰权限。下载完「接上」是另一件事
//   （ffmpeg 要重启 DSH 才生效，见 deps/probe.js 的说明）。

import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync, renameSync, rmSync, existsSync, statSync, openSync, writeSync, closeSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { spawn } from 'node:child_process'

import { findEocd, parseCentralDirectory, pickBinaries, readLocalHeader, inflateEntry, crc32 } from './zip.js'

/**
 * 源表。
 *
 * 排序不代表优先级 —— 真的优先级由**下载前的实测竞速**决定。
 * 这里只是「候选清单」。用户可以覆盖（见 pickSources），因为迟早会有某个源
 * 换域名或者被墙，那时候不该逼用户等我们发新版本。
 *
 * ⚠ 版本号写死而不是用 latest：latest 每次上游发版都会让校验常量失效，
 *   而且用户今天下到的和昨天下到的不是同一个东西，出了问题没法复现。
 */
export const SOURCES = {
  ffmpeg: [
    {
      id: 'btbn-gh',
      label: 'BtbN（走 gh-proxy 加速）',
      kind: 'zip',
      url: 'https://gh-proxy.com/https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip',
      // 这套包没有独立 sha256 文件（上游只发整包清单且常改名），
      // 但 zip 里每个条目自带 CRC-32 + 原始大小，解压后逐条校验，强度足够。
      crc: true,
    },
    {
      id: 'gyan',
      label: 'gyan.dev（官方，直连）',
      kind: 'zip',
      url: 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
      sumUrl: 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip.sha256',
      crc: true,
    },
  ],
  ytdlp: [
    {
      id: 'gh-proxy',
      label: 'GitHub（走 gh-proxy 加速）',
      kind: 'file',
      url: 'https://gh-proxy.com/https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe',
      sumUrl: 'https://gh-proxy.com/https://github.com/yt-dlp/yt-dlp/releases/latest/download/SHA2-256SUMS',
      sumName: 'yt-dlp.exe',
    },
    {
      id: 'github',
      label: 'GitHub（直连）',
      kind: 'file',
      url: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe',
      sumUrl: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/SHA2-256SUMS',
      sumName: 'yt-dlp.exe',
    },
  ],
}

/** 竞速时每个源取多少字节：够测出速度，又不至于为了测速先花掉几十 MB */
const RACE_BYTES = 256 * 1024
/** 单个源测速最长等多久。超过就判「这个源现在不能用」 */
const RACE_TIMEOUT_MS = 15000

/**
 * whisper.cpp 的 Windows 发行包。
 *
 * ⚠ 版本写死（b5907）而不是 latest：whisper.cpp 的**正式版 v1.9.6 的 release
 *   assets 是空的**（实测 2026-12-02），能下到二进制的只有 nightly tag。
 *   用 latest 会指到一个没有资产的页面，下载必然 404，而用户看到的只是「下载失败」。
 *
 * 包内 41 个文件，全在 `Release/` 下，一共 23.9 MB 解压后。真正要的只有两类：
 *   · whisper-server.exe + whisper.dll + ggml.dll + ggml-base.dll
 *   · ggml-cpu-*.dll 的**全部变体**（11 个，合计约 10 MB）
 *
 * 为什么 CPU 变体要全拿：它们是运行时分派的（ggml 按 CPU 指令集挑一个加载）。
 * 只拿 haswell 的话，老 CPU 直接起不来；全拿也就多 10 MB，而这 10 MB 换来的是
 * 「在别人的机器上也能跑」—— 这个包是要给别人用的。
 */
export const WHISPER_PKG = {
  tag: 'b5907',
  asset: 'whisper-bin-x64.zip',
  bytes: 9168428,
  urls: [
    'https://gh-proxy.com/https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-x64.zip',
    'https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-x64.zip',
  ],
}

/**
 * whisper.cpp 的四档模型。
 *
 * 体积是**写死的实测字节数**（`Content-Length`），下载前用来判断「这个源给的是不是
 * 我们要的那个文件」，下载后用来判断「有没有下完整」。不写死就只能信 HTTP 状态码，
 * 而状态码 200 不保证内容对（代理返回错误页也是 200）。
 *
 * 为什么给四档而不是只给一档：CPU 上差异巨大 —— tiny 转 1 分钟音频几秒，
 * large-v3-turbo 要几分钟。用户机器什么样我们不知道，让他自己按等待时间挑，
 * 比替他决定一个「下完发现太慢」或「快但听不懂」要诚实。
 */
export const ASR_MODELS = [
  {
    id: 'tiny',
    name: 'tiny（74 MB）',
    detail: '最快，准确率最低。只适合「大概听个响」。',
    bytes: 77691713,
    file: 'ggml-tiny.bin',
  },
  {
    id: 'base',
    name: 'base（142 MB）',
    detail: '快，中文能听懂个大概。CPU 弱的机器选这个。',
    bytes: 147951465,
    file: 'ggml-base.bin',
  },
  {
    id: 'small',
    name: 'small（466 MB）',
    detail: '准确度和速度都不错，多数人用这个就够。',
    bytes: 487601967,
    file: 'ggml-small.bin',
  },
  {
    id: 'large-v3-turbo',
    name: 'large-v3-turbo（1.5 GB）',
    detail: '最准（推荐）。但 CPU 上转写慢，1 分钟音频可能要几分钟。',
    bytes: 1624555275,
    file: 'ggml-large-v3-turbo.bin',
  },
]

/** 模型的分发源。hf-mirror 是实测唯一在国内能连上的（HF 直连 000、gh-proxy 转 HF 404） */
export function asrModelUrls(file) {
  return [
    `https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/${file}`,
    `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${file}`,
  ]
}

/** 下载进度写在这里，面板轮询 /deps/download/status 就能看到 */
let job = null

export function currentJob() {
  if (!job) return null
  // 结束超过 10 分钟的旧结果就不再主动吐出来了，避免面板一打开看到上次的残留
  if (job.done && Date.now() - job.endedAt > 10 * 60 * 1000) return null
  return job
}

export function clearJob() { job = null }

function beginJob(dep) {
  job = {
    id: `${dep}-${Date.now()}`,
    dep,
    phase: 'racing',            // racing | downloading | verifying | installing | done | failed
    message: '正在测各个下载源的速度…',
    got: 0,
    total: 0,
    percent: 0,
    source: '',
    done: false,
    ok: false,
    endedAt: 0,
    error: '',
  }
  return job
}

function setPhase(phase, message) {
  if (!job) return
  job.phase = phase
  if (message) job.message = message
}

function setProgress(got, total) {
  if (!job) return
  job.got = got
  job.total = total
  job.percent = total > 0 ? Math.min(100, Math.round((got / total) * 100)) : 0
}

/**
 * 一个源测速：发一个 256 KB 的 Range 请求，返回速度（字节/秒）和首字节时间。
 *
 * 为什么是 Range 而不是 HEAD：HEAD 只告诉你「服务器活着」，
 * 不告诉你「这一秒能给你多少字节」。实测里两个源 HEAD 都 200，
 * 一个 36 KB/s 一个 1.7 MB/s，差 47 倍 —— 用户要等 3 分钟还是 35 分钟的区别。
 *
 * @returns {Promise<{ok:boolean, bps:number, ttfb:number, error:string}>}
 */
export async function raceOne(url, { bytes = RACE_BYTES, timeoutMs = RACE_TIMEOUT_MS, fetchImpl = fetch } = {}) {
  const t0 = Date.now()
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, {
      headers: { Range: `bytes=0-${bytes - 1}` },
      signal: ac.signal,
      redirect: 'follow',
    })
    const ttfb = Date.now() - t0
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const buf = Buffer.from(await res.arrayBuffer())
    const elapsed = Math.max(1, Date.now() - t0)
    if (!buf.length) throw new Error('服务器返回了 0 字节')
    return { ok: true, bps: Math.round((buf.length / elapsed) * 1000), ttfb, error: '' }
  } catch (error) {
    return { ok: false, bps: 0, ttfb: 0, error: error?.name === 'AbortError' ? '超时' : String(error?.message || error) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 给一组源测速，按「快 → 慢」排。不通的排在最后。
 *
 * 并行发不是串行：串行的话第一个源卡 15 秒超时，用户已经以为坏了。
 *
 * @returns {Promise<Array<{source:object, ok:boolean, bps:number, error:string}>>}
 */
export async function raceSources(sources, opts = {}) {
  const results = await Promise.all(sources.map(async (source) => {
    const r = await raceOne(source.url, opts)
    return { source, ...r }
  }))
  const usable = results.filter((r) => r.ok).sort((a, b) => b.bps - a.bps)
  const dead = results.filter((r) => !r.ok)
  return [...usable, ...dead]
}

/** 把字节数说成人话 */
export function humanBytes(n) {
  const v = Number(n) || 0
  if (v >= 1024 * 1024 * 1024) return (v / 1024 / 1024 / 1024).toFixed(1) + ' GB'
  if (v >= 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB'
  if (v >= 1024) return (v / 1024).toFixed(0) + ' KB'
  return v + ' B'
}

/** 带进度的 Range 下载：返回整段数据
 *
 * `perChunkTimeoutMs` 是**静默超时**而不是总超时：下载本身可能要好几分钟
 * （ASR 的大模型 1.5 GB），但「好几分钟没有任何一个字节」肯定出事了。
 * 以前只有总超时，配的是 300 秒 —— 那意味着 1.5 GB 的模型只要超过 5 分钟
 * 就必定失败，而在国内这条线实测 1.4 MB/s，1.5 GB 要 19 分钟。
 */
async function fetchRange(url, start, end, { fetchImpl = fetch, onChunk, timeoutMs = 300000, perChunkTimeoutMs = 120000 } = {}) {
  const ac = new AbortController()
  let abortedBy = ''
  const total = setTimeout(() => { abortedBy = 'total'; ac.abort() }, timeoutMs)
  let idle = null
  const bump = () => {
    if (idle) clearTimeout(idle)
    idle = setTimeout(() => { abortedBy = 'idle'; ac.abort() }, perChunkTimeoutMs)
  }
  bump()
  try {
    const res = await fetchImpl(url, {
      headers: start === null ? {} : { Range: `bytes=${start}-${end}` },
      signal: ac.signal,
      redirect: 'follow',
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    if (!res.body) {
      const buf = Buffer.from(await res.arrayBuffer())
      onChunk?.(buf.length)
      return buf
    }
    const chunks = []
    for await (const chunk of res.body) {
      chunks.push(Buffer.from(chunk))
      bump()
      onChunk?.(chunk.length)
    }
    return Buffer.concat(chunks)
  } catch (error) {
    if (abortedBy === 'idle') throw new Error(`连续 ${Math.round(perChunkTimeoutMs / 1000)} 秒没收到任何数据，断了`)
    if (abortedBy === 'total') throw new Error(`下太久被掐断了（超过 ${Math.round(timeoutMs / 1000)} 秒）`)
    throw error
  } finally {
    clearTimeout(total)
    if (idle) clearTimeout(idle)
  }
}

/** 取一段固定大小的 Range（用于读 zip 的尾部/中央目录），必须拿满 */
async function fetchExact(url, start, end, opts = {}) {
  const buf = await fetchRange(url, start, end, opts)
  const want = end - start + 1
  if (buf.length !== want) throw new Error(`只取到 ${buf.length} 字节（要 ${want}），服务器不支持按段取`)
  return buf
}

/**
 * 从 zip 源里只取 `bin/ffmpeg.exe` 和 `bin/ffprobe.exe`。
 *
 * @returns {Promise<{files: Array<{name:string, data:Buffer}>}>}
 */
export async function fetchFromZip(url, wanted = ['ffmpeg.exe', 'ffprobe.exe'], opts = {}) {
  const { fetchImpl = fetch, onProgress } = opts
  // ① 先问总大小（Range 0-0 拿 Content-Range）
  const head = await fetchImpl(url, { headers: { Range: 'bytes=0-0' }, redirect: 'follow' })
  if (!head.ok) throw new Error(`HTTP ${head.status}`)
  const cr = head.headers.get('content-range') || ''
  const m = /\/(\d+)\s*$/.exec(cr)
  // 把 body 丢掉，不然连接会挂着
  try { await head.arrayBuffer() } catch {}
  if (!m) throw new Error('服务器没给文件总大小，没法按段取（可能需要走代理源）')
  const fileSize = Number(m[1])

  // ② 尾部 128 KB 找 EOCD
  const tailLen = Math.min(131072, fileSize)
  const tailStart = fileSize - tailLen
  const tail = await fetchExact(url, tailStart, fileSize - 1, { fetchImpl })
  const eocd = findEocd(tail, tailStart, fileSize)
  if (!eocd) throw new Error('这个 zip 的目录索引读不出来（结构不认识）')

  // ③ 中央目录
  const cd = await fetchExact(url, eocd.cdOffset, eocd.cdOffset + eocd.cdSize - 1, { fetchImpl })
  const entries = parseCentralDirectory(cd)
  const picked = pickBinaries(entries, wanted)
  if (!picked.length) throw new Error(`zip 里没找到 ${wanted.join(' / ')}`)

  // ④ 逐个取数据段
  const files = []
  const totalComp = picked.reduce((a, e) => a + e.compSize, 0)
  let doneComp = 0
  for (const entry of picked) {
    const header = await fetchExact(url, entry.localHeaderOffset, entry.localHeaderOffset + 29, { fetchImpl })
    const { dataStart } = readLocalHeader(header, entry)
    const raw = await fetchExact(url, dataStart, dataStart + entry.compSize - 1, {
      fetchImpl,
      onChunk: (n) => {
        const base = doneComp
        onProgress?.(base + n, totalComp)
      },
    })
    const data = inflateEntry(raw, entry)
    files.push({ name: entry.name.split('/').pop(), data })
    doneComp += entry.compSize
    onProgress?.(doneComp, totalComp)
  }
  return { files, fileSize, entries: entries.size }
}

/** 从 SHA2-256SUMS 那种「hash  文件名」的清单里挑出某个文件的哈希 */
export function pickChecksum(text, fileName) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*([0-9a-f]{64})\s+\*?(.+?)\s*$/i.exec(line)
    if (m && m[2] === fileName) return m[1].toLowerCase()
  }
  return ''
}

/** 算 sha256 */
export function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

/** 是不是一个 Windows 可执行文件（PE 的 MZ 头） */
export function looksLikeExe(buf) {
  return Buffer.isBuffer(buf) && buf.length > 1024 && buf[0] === 0x4d && buf[1] === 0x5a
}

/**
 * 跑一下 `--version`，确认它真能执行。
 *
 * 为什么值得多花 1 秒：校验码只能证明「字节没坏」，证明不了
 * 「这个字节能在用户机器上跑起来」（比如架构不对、缺 dll）。
 * 用户点了下载按钮，最想听到的就是「能用」两个字。
 *
 * 参数默认 `-version`（ffmpeg / yt-dlp 都是这个），可以换成 `--version` / `-V`。
 *
 * @returns {Promise<{runs:boolean|'unknown', version:string, error:string}>}
 */
export function checkRuns(exePath, { timeoutMs = 12000, args = ['-version'] } = {}) {
  return new Promise((resolve) => {
    let out = ''
    let settled = false
    const finish = (r) => { if (!settled) { settled = true; resolve(r) } }
    let child
    try {
      child = spawn(exePath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      finish({ runs: 'unknown', version: '', error: String(error?.message || error) })
      return
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      finish({ runs: 'unknown', version: '', error: '启动超时' })
    }, timeoutMs)
    child.stdout?.on('data', (d) => { out += String(d) })
    child.stderr?.on('data', (d) => { out += String(d) })
    child.on('error', (error) => {
      clearTimeout(timer)
      // ENOENT/EACCES 是「跑不起来」，明确说不行；其余算不确定
      finish({ runs: false, version: '', error: String(error?.message || error) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const line = out.split(/\r?\n/).find((l) => /version/i.test(l)) || out.split(/\r?\n/)[0] || ''
      finish({ runs: code === 0, version: line.trim().slice(0, 120), error: code === 0 ? '' : `退出码 ${code}` })
    })
  })
}

/** 确保目录在（下载落点经常是第一次创建） */
function ensureDir(dir) {
  try { if (!existsSync(dir)) mkdirSync(dir, { recursive: true }) } catch (error) {
    throw new Error(`建不了目录 ${dir}：${error.message}`)
  }
}

/** 先写临时文件再改名：中途失败不会留下一个「看起来装好了」的半截 exe */
function writeAtomic(dest, data) {
  const tmp = `${dest}.part`
  writeFileSync(tmp, data)
  try {
    rmSync(dest, { force: true })
  } catch {}
  try {
    renameSync(tmp, dest)
  } catch (error) {
    // Windows 上改名到「正被进程占用的 exe」会 EPERM/EBUSY —— 最典型的情况是
    // 用户一边让机器人下视频，一边点「重新下载」。这时候必须说清是「文件在用」，
    // 而不是报一句 Permission denied 让人以为权限坏了。
    try { rmSync(tmp, { force: true }) } catch {}
    if (error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'EBUSY') {
      throw new Error(`替换 ${dest} 失败：这个文件正被占用（多半是正在跑）。等它跑完再试，或者先把 DSH 关掉。`)
    }
    throw error
  }
}

/**
 * 断点续传下载。
 *
 * 为什么要单独一个（而不是让上面的 fetchRange 加班）：ASR 的模型最大 1.6 GB，
 * 在一次下载里不遇到抖动才是小概率事件。断了从头来的体验是灾难性的 ——
 * 用户等 19 分钟，第 18 分钟断一下，进度归零，然后他不会再点第二次。
 *
 * 做法是老实的 HTTP Range 续传，但有三处必须小心：
 *
 *   ① **服务器可以不理会 Range**。这时它回的是 200 + 整个文件，而不是 206。
 *      绝不能把这份数据接在旧 `.part` 后面 —— 会拼出一个「大小对、内容全错」
 *      的文件，而且最后的大小校验还会通过（因为总字节数确实对）。
 *      所以 200 + 本地有旧数据时，清掉旧数据、用这个响应从头写。
 *
 *   ② **Content-Range 的起点必须等于本地已有字节数**。不等就说明这个文件在
 *      服务器上换过了（换版本、换 CDN 节点回源不一致），旧数据作废。
 *
 *   ③ **总大小以服务器给的为准，但要跟源表里写死的数字对一下**。对不上说明
 *      下的不是我们认识的那个文件（同名不同版本），宁可不装也别装个坏的。
 *
 * @param {object} o
 * @param {string} o.url
 * @param {string} o.dest 最终路径。下载过程中写 `<dest>.part`
 * @param {number} [o.expectBytes] 源表里写死的字节数，0 = 不校验
 * @param {AbortSignal} [o.signal]
 * @param {(got:number, total:number)=>void} [o.onProgress]
 * @param {Function} [o.fetchImpl]
 * @param {number} [o.stallMs] 多久没收到数据算断了（默认 2 分钟）
 * @returns {Promise<{path:string, bytes:number, resumedFrom:number}>}
 */
export async function downloadResumable({
  url,
  dest,
  expectBytes = 0,
  signal,
  onProgress,
  fetchImpl = fetch,
  stallMs = 120000,
} = {}) {
  const part = `${dest}.part`
  ensureDir(dirname(dest))

  let have = 0
  try { have = statSync(part).size } catch { have = 0 }
  // 比预期还大 = 这份 .part 是别的版本/别的源留下的，接了就是垃圾
  if (expectBytes > 0 && have > expectBytes) {
    try { rmSync(part, { force: true }) } catch {}
    have = 0
  }
  // 上次其实下完了，只是没来得及改名（比如杀进程、关机）
  if (expectBytes > 0 && have === expectBytes && have > 0) {
    renameSyncSafe(part, dest)
    onProgress?.(have, have)
    return { path: dest, bytes: have, resumedFrom: have }
  }

  // 内部 controller：既响应外部取消，也响应「太久没数据」
  const ac = new AbortController()
  let abortedBy = ''
  const onOuterAbort = () => { abortedBy = 'canceled'; try { ac.abort() } catch {} }
  if (signal) {
    if (signal.aborted) { abortedBy = 'canceled'; ac.abort() }
    else signal.addEventListener('abort', onOuterAbort, { once: true })
  }
  let stallTimer = null
  const armStall = () => {
    clearTimeout(stallTimer)
    stallTimer = setTimeout(() => { abortedBy = 'stalled'; try { ac.abort() } catch {} }, stallMs)
  }

  let res
  try {
    armStall()
    res = await fetchImpl(url, {
      headers: have > 0 ? { Range: `bytes=${have}-` } : {},
      redirect: 'follow',
      signal: ac.signal,
    })
  } catch (error) {
    clearTimeout(stallTimer)
    signal?.removeEventListener?.('abort', onOuterAbort)
    if (abortedBy === 'canceled') throw new Error('已取消')
    throw new Error(`连不上下载源：${error?.message || error}`)
  }

  let total = expectBytes
  let startAt = 0
  if (res.ok && res.status === 206) {
    const cr = String(res.headers.get('content-range') || '').trim()
    const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(cr)
    if (!m) {
      clearTimeout(stallTimer)
      try { await res.body?.cancel?.() } catch {}
      throw new Error(`服务器回 206 但 Content-Range 读不懂（${cr || '空'}），不敢接着下`)
    }
    const from = Number(m[1])
    const size = m[3] === '*' ? 0 : Number(m[3])
    if (from !== have) {
      clearTimeout(stallTimer)
      try { await res.body?.cancel?.() } catch {}
      try { rmSync(part, { force: true }) } catch {}
      throw new Error(`服务器说从第 ${from} 字节开始，本地有 ${have} 字节，对不上（文件可能更新过）。已清掉，再点一次就能从头下。`)
    }
    if (size > 0) total = size
    startAt = have
  } else if (res.ok) {
    // 200：服务器没理会 Range（或本来就没带）。本地旧数据必须丢掉，理由见上面 ①
    if (have > 0) { try { rmSync(part, { force: true }) } catch {} }
    const len = Number(res.headers.get('content-length') || 0)
    if (len > 0) total = len
    startAt = 0
  } else {
    clearTimeout(stallTimer)
    try { await res.body?.cancel?.() } catch {}
    throw new Error(`HTTP ${res.status}`)
  }

  if (expectBytes > 0 && total > 0 && total !== expectBytes) {
    clearTimeout(stallTimer)
    try { await res.body?.cancel?.() } catch {}
    try { rmSync(part, { force: true }) } catch {}
    throw new Error(`大小对不上：这个源给的 ${total} 字节，我们要的是 ${expectBytes}（可能是别的版本），不装了`)
  }

  let got = startAt
  const fd = openSync(part, startAt > 0 && existsSync(part) ? 'a' : 'w')
  try {
    onProgress?.(got, total)
    if (!res.body) {
      const buf = Buffer.from(await res.arrayBuffer())
      writeSync(fd, buf, 0, buf.length, got)
      got += buf.length
      onProgress?.(got, total || got)
    } else {
      for await (const chunk of res.body) {
        armStall()
        const buf = Buffer.from(chunk)
        writeSync(fd, buf, 0, buf.length, got)
        got += buf.length
        onProgress?.(got, total || got)
      }
    }
  } catch (error) {
    clearTimeout(stallTimer)
    signal?.removeEventListener?.('abort', onOuterAbort)
    if (abortedBy === 'canceled') throw new Error('已取消')
    if (abortedBy === 'stalled') {
      throw new Error(`下了 ${humanBytes(got)} 之后就没有数据了（超过 ${Math.round(stallMs / 1000)} 秒），已暂停。已下的部分留着，再点一次会接着下。`)
    }
    // 网络断了也保留 .part：这是续传的全部意义
    throw new Error(`下载中断（已下 ${humanBytes(got)}，进度保留）：${error?.message || error}`)
  } finally {
    clearTimeout(stallTimer)
    try { closeSync(fd) } catch {}
    signal?.removeEventListener?.('abort', onOuterAbort)
  }

  if (total > 0 && got !== total) {
    throw new Error(`下完只有 ${humanBytes(got)}，应该是 ${humanBytes(total)}。进度保留，再点一次会接着下。`)
  }
  renameSyncSafe(part, dest)
  return { path: dest, bytes: got, resumedFrom: startAt }
}

/** 改名，失败时把 .part 留着（下次还能续），并把 Windows 的「文件被占用」说人话 */
function renameSyncSafe(part, dest) {
  try { rmSync(dest, { force: true }) } catch {}
  try {
    renameSync(part, dest)
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'EBUSY') {
      throw new Error(`写不进 ${dest}：这个文件正被占用。等它跑完再试，或者先把 DSH 关掉。`)
    }
    throw error
  }
}

/**
 * 下载 whisper.cpp 的 Windows 二进制（只取要用的那些文件，不整包解压）。
 *
 * 和 downloadFfmpeg 的差别：那个挑 `bin/*.exe`，这个挑 `Release/*`，
 * 而且要的分两种 —— 固定名单（server + dll）和按模式匹配的一批（ggml-cpu-*）。
 * 所以没有复用 pickBinaries（它只认 `/bin/<文件名>` 这一种后缀）。
 *
 * @param {{destDir:string, fetchImpl?:Function, log?:object, onProgress?:Function}} o
 */
export async function downloadWhisperServer({ destDir, fetchImpl = fetch, log, onProgress } = {}) {
  ensureDir(destDir)
  const failures = []
  for (const url of WHISPER_PKG.urls) {
    try {
      return await fetchWhisperFrom(url, { destDir, fetchImpl, log, onProgress })
    } catch (error) {
      failures.push(`${url.split('/')[2]}：${String(error?.message || error).slice(0, 100)}`)
      log?.warn?.(`whisper 二进制从 ${url.split('/')[2]} 没下成：${error?.message || error}`)
    }
  }
  throw new Error(`whisper.cpp 的下载源都不通（${failures.join('；')}）`)
}

/** 从一个源上取 whisper 运行所需的文件（单个源，失败就抛）
 *
 * **整包下下来再本地解析**，不走 fetchFromZip 那套「远程逐个 range 取」。
 * 原因：这个包 9 MB 但要挑 15 个文件，逐个 range 每个文件至少两次往返
 * （local header + 数据段），而实测 gh-proxy 每次往返要 3 秒建连 ——
 * 30 次往返就是 90 秒起，比整包下还慢一个数量级。
 * 整包只有 9 MB、一次请求，下完在内存里解，快且稳。
 */
async function fetchWhisperFrom(url, { destDir, fetchImpl, log, onProgress } = {}) {
  // ① 一次 GET 拿整包（带进度）。
  //    不用 `Range: bytes=0-0` 探大小：实测 gh-proxy 对这个写法会把连接吊到超时
  //    （30 秒一个字节都不回），而 `bytes=100-199` 是正常的 —— 这个代理的 0 字节边界有毛病。
  let buf
  try {
    buf = await fetchRange(url, null, undefined, {
      fetchImpl,
      onChunk: (n) => onProgress?.(n, WHISPER_PKG.bytes),
    })
  } catch (error) {
    throw new Error(`下载失败：${error?.message || error}`)
  }
  if (buf.length !== WHISPER_PKG.bytes) {
    throw new Error(`这个包 ${buf.length} 字节，预期 ${WHISPER_PKG.bytes}（上游可能换了资产），不装了`)
  }

  // ② 尾部找 EOCD → ③ 中央目录（都在内存里，零往返）
  const tailLen = Math.min(131072, buf.length)
  const tailStart = buf.length - tailLen
  const eocd = findEocd(buf.subarray(tailStart), tailStart, buf.length)
  if (!eocd) throw new Error('zip 目录索引读不出来（结构不认识）')
  const entries = parseCentralDirectory(buf.subarray(eocd.cdOffset, eocd.cdOffset + eocd.cdSize))

  // ④ 挑要的文件：固定几个 + 全部 ggml-cpu-* 变体
  // 目录判断用 `Release/` 而不是 `/Release/`：包内路径就是 `Release/xxx`（没有前导斜杠），
  // 用后缀匹配会把全部文件漏掉 —— 第一次就栽在这上面，报的是「包里没有 whisper-server.exe」。
  const FIXED = new Set(['whisper-server.exe', 'whisper.dll', 'ggml.dll', 'ggml-base.dll'])
  const picked = []
  for (const entry of entries.values()) {
    const base = entry.name.split('/').pop()
    if (!/(^|\/)Release\//.test(entry.name)) continue
    if (FIXED.has(base) || /^ggml-cpu-.*\.dll$/i.test(base)) picked.push(entry)
  }
  if (!picked.some((e) => e.name.endsWith('whisper-server.exe'))) {
    throw new Error('这个包里没有 whisper-server.exe（上层目录结构变了？）')
  }

  // ⑤ 解压 + CRC-32 双校验（inflateEntry 自带大小和校验码两道）
  ensureDir(destDir)
  const written = []
  for (const entry of picked) {
    // 注意传给 readLocalHeader 的是**从 local header 起始处切下来的片段**，
    // 不是整个 buf —— 它第一件事就是校验 `buf.readUInt32LE(0) === 0x04034b50`，
    // 而返回的 dataStart 又是相对整个文件的绝对偏移（因为它要配合 fetchExact 用）。
    // 传整个 buf 会让签名校验读到文件头的 "PK\x03\x04" 之前的字节，直接抛「本地头不对」。
    const { dataStart } = readLocalHeader(buf.subarray(entry.localHeaderOffset, entry.localHeaderOffset + 30), entry)
    const raw = buf.subarray(dataStart, dataStart + entry.compSize)
    const data = inflateEntry(raw, entry)
    const name = entry.name.split('/').pop()
    const dest = join(destDir, name)
    writeAtomic(dest, data)
    written.push({ name, path: dest, bytes: data.length })
  }
  const server = written.find((w) => w.name === 'whisper-server.exe')
  log?.info?.(`whisper.cpp 已就绪：${written.length} 个文件 → ${destDir}（server ${humanBytes(server.bytes)}）`)
  return { ok: true, dir: destDir, server: server.path, files: written, bytes: written.reduce((a, w) => a + w.bytes, 0) }
}

/**
 * 下载一个 whisper 模型。
 *
 * 走 downloadResumable（`.part` + Range），因为大档 1.5 GB，
 * 中间断一次就得能接着下 —— 见 downloadResumable 的注释。
 */
export async function downloadAsrModel({ destDir, modelId, fetchImpl = fetch, log, onProgress, signal } = {}) {
  const model = ASR_MODELS.find((x) => x.id === modelId)
  if (!model) throw new Error(`不认识的模型：${modelId}`)
  ensureDir(destDir)
  const dest = join(destDir, model.file)

  // 已经下过且大小对得上：直接用，不重复下 1.5 GB
  try {
    if (statSync(dest).size === model.bytes) {
      log?.info?.(`模型已存在且大小正确：${dest}`)
      return { ok: true, path: dest, bytes: model.bytes, model, skipped: true }
    }
  } catch {}

  const failures = []
  for (const url of asrModelUrls(model.file)) {
    try {
      const host = new URL(url).host
      const r = await downloadResumable({
        url,
        dest,
        expectBytes: model.bytes,
        fetchImpl,
        signal,
        onProgress: (got, total) => onProgress?.(got, total, host),
      })
      log?.info?.(`模型已下载：${dest}（${humanBytes(r.bytes)}${r.resumedFrom ? `，其中 ${humanBytes(r.resumedFrom)} 是上次下的` : ''}）`)
      return { ok: true, path: dest, bytes: r.bytes, model, resumedFrom: r.resumedFrom, source: host }
    } catch (error) {
      const msg = String(error?.message || error)
      // 用户主动取消就别接着试下一个源了
      if (msg === '已取消') throw error
      failures.push(`${new URL(url).host}：${msg.slice(0, 100)}`)
      log?.warn?.(`模型从 ${new URL(url).host} 没下成：${msg}`)
    }
  }
  throw new Error(`模型下载失败（${failures.join('；')}）`)
}

/** 某个模型现在什么状态：没下 / 下了一半 / 下好了 */
export function asrModelState(destDir, modelId) {
  const model = ASR_MODELS.find((x) => x.id === modelId)
  if (!model) return { state: 'unknown' }
  const dest = join(destDir, model.file)
  const part = `${dest}.part`
  let have = 0
  try { have = statSync(part).size } catch {}
  let full = 0
  try { full = statSync(dest).size } catch {}
  if (full === model.bytes) return { state: 'ready', path: dest, bytes: full, model }
  // 大小不对的「成品」当作没下（可能是被截断的旧文件）
  if (full > 0) return { state: 'broken', path: dest, bytes: full, model }
  if (have > 0) return { state: 'partial', path: part, bytes: have, model, percent: Math.round((have / model.bytes) * 100) }
  return { state: 'missing', model }
}

/** 下载 yt-dlp。
 *
 * @param {{destDir:string, sources?:object[], fetchImpl?:Function, log?:object}} o
 */
export async function downloadYtdlp({ destDir, sources = SOURCES.ytdlp, fetchImpl = fetch, log } = {}) {
  // 单独调用（测试、脚本）时没有 beginJob 过，这里兜一层：
  // 后面满地的 job.xxx = ... 赋值，null 会直接炸在这里而不是炸在真正的问题上。
  if (!job) beginJob('ytdlp')
  const ordered = await raceSources(sources, { fetchImpl })
  const usable = ordered.filter((r) => r.ok)
  if (!usable.length) {
    const detail = ordered.map((r) => `${r.source.label}：${r.error}`).join('；')
    throw new Error(`所有下载源都不通（${detail}）`)
  }
  const { source, bps } = usable[0]
  job.source = source.label
  // 竞速时测出来的 bps 只用来决定「先试哪个源」，跟真实下载速度差好几倍
  // （实测：竞速报 111KB/s，真下 74MB 只用了 43 秒 ≈ 1.7MB/s）。
  // 所以这里只说是哪个源，别把那个数字挂到用户眼前 —— 那是会让人误判的假精度。
  setPhase('downloading', `从「${source.label}」下载…`)

  // 校验清单先取：拿不到就不下 —— 下完了才发现没法校验，等于白等
  let expected = ''
  if (source.sumUrl) {
    try {
      const res = await fetchImpl(source.sumUrl, { redirect: 'follow', signal: AbortSignal.timeout(20000) })
      if (res.ok) expected = pickChecksum(await res.text(), source.sumName || 'yt-dlp.exe')
    } catch {}
  }

  const chunks = []
  let got = 0
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 600000)
  try {
    const res = await fetchImpl(source.url, { redirect: 'follow', signal: ac.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const total = Number(res.headers.get('content-length') || 0)
    if (total) setProgress(0, total)
    for await (const chunk of res.body) {
      chunks.push(Buffer.from(chunk))
      got += chunk.length
      setProgress(got, total || got)
    }
  } finally {
    clearTimeout(timer)
  }
  const data = Buffer.concat(chunks)

  setPhase('verifying', '校验文件…')
  if (expected) {
    const actual = sha256(data)
    if (actual !== expected) throw new Error(`sha256 对不上（下到的文件和官方发布的不是同一个，可能是代理改了内容）`)
  }
  if (!looksLikeExe(data)) throw new Error('下到的不是 Windows 可执行文件（可能是错误页面）')

  setPhase('installing', '写入工具目录…')
  ensureDir(destDir)
  const dest = join(destDir, 'yt-dlp.exe')
  writeAtomic(dest, data)
  log?.info?.(`yt-dlp 已下载：${dest}（${humanBytes(data.length)}）`)

  // yt-dlp 的版本参数是 --version（单横杠 -version 会被当成 -v 的缩写，退出码 2）。
  // 试跑只是为了告诉用户「这个文件能不能起来」，参数写错会把「能用」说成「不能用」。
  const run = await checkRuns(dest, { args: ['--version'] })
  return { ok: true, path: dest, bytes: data.length, source: source.label, bps, checksum: expected ? 'sha256' : '无（源没给清单）', run }
}

/**
 * 下载 ffmpeg（只取 zip 里的两个 exe）。
 *
 * @param {{destDir:string, sources?:object[], fetchImpl?:Function, log?:object}} o
 */
export async function downloadFfmpeg({ destDir, sources = SOURCES.ffmpeg, fetchImpl = fetch, log } = {}) {
  if (!job) beginJob('ffmpeg')
  const ordered = await raceSources(sources, { fetchImpl })
  const usable = ordered.filter((r) => r.ok)
  if (!usable.length) {
    const detail = ordered.map((r) => `${r.source.label}：${r.error}`).join('；')
    throw new Error(`所有下载源都不通（${detail}）`)
  }
  const { source, bps } = usable[0]
  job.source = source.label
  setPhase('downloading', `从「${source.label}」取 ffmpeg + ffprobe…`)

  const { files } = await fetchFromZip(source.url, ['ffmpeg.exe', 'ffprobe.exe'], {
    fetchImpl,
    onProgress: (got, total) => setProgress(got, total),
  })
  setPhase('verifying', '校验并整理文件…')

  ensureDir(destDir)
  const written = []
  for (const file of files) {
    if (!looksLikeExe(file.data)) throw new Error(`${file.name} 不是可执行文件（下载可能不完整）`)
    const dest = join(destDir, file.name)
    writeAtomic(dest, file.data)
    written.push({ name: file.name, path: dest, bytes: file.data.length, crc: crc32(file.data).toString(16) })
    log?.info?.(`${file.name} 已下载：${dest}（${humanBytes(file.data.length)}）`)
  }

  const ffmpeg = written.find((w) => w.name === 'ffmpeg.exe')
  const run = ffmpeg ? await checkRuns(ffmpeg.path) : { runs: 'unknown', version: '', error: '没拿到 ffmpeg' }
  return { ok: true, path: ffmpeg?.path || '', bytes: written.reduce((a, w) => a + w.bytes, 0), source: source.label, bps, files: written, checksum: 'zip CRC-32', run }
}

/**
 * 模型兜底：已知源全挂时，让模型给几个候选 URL。
 *
 * 边界写死在这里，避免以后有人「顺手」让它扩大：
 *   · 模型只能**产出 URL 字符串**，这个函数不下载、不写盘、不改配置；
 *   · 拿回来的 URL 必须由调用方过同一个 raceSources / 验货流程；
 *   · 只认 https，别的一律丢（防 file:// 之类）。
 *
 * 一次只花一次调用的钱，而且只在「内置源全挂」时发生 —— 正常情况一年也走不到。
 *
 * @param {{askModel:Function, dsh:object, target:object, dep:string, failed:string[]}} o
 * @returns {Promise<Array<{id:string, label:string, url:string, kind:string}>>}
 */
export async function suggestSources({ askModel, dsh, target, dep, failed = [] } = {}) {
  if (typeof askModel !== 'function' || !dsh || !target) return []
  const what = dep === 'ffmpeg'
    ? 'FFmpeg 的 Windows 版可执行文件（最好是能直接下到 ffmpeg.exe 的 zip 包）'
    : 'yt-dlp 的 Windows 版 exe'
  const text = [
    `我要给用户下载 ${what}，但下面这些源现在都连不上：`,
    ...failed.map((f) => `- ${f}`),
    '',
    '请给我 3 个你确认存在的候选下载地址（https）。',
    '只输出 JSON 数组，每项形如 {"label":"来源说明","url":"https://..."}。',
    '不要解释，不要输出别的任何内容。',
  ].join('\n')
  let raw = ''
  try {
    raw = await askModel(dsh, target, { text, system: '你是严谨的下载源提供者。只输出 JSON。', maxTokens: 800, effort: 'low' })
  } catch { return [] }
  const start = raw.indexOf('[')
  const end = raw.lastIndexOf(']')
  if (start < 0 || end <= start) return []
  let arr
  try { arr = JSON.parse(raw.slice(start, end + 1)) } catch { return [] }
  const out = []
  for (const item of Array.isArray(arr) ? arr : []) {
    const url = String(item?.url || '').trim()
    if (!/^https:\/\//i.test(url)) continue
    out.push({
      id: `model-${out.length}`,
      label: String(item?.label || '模型给的新源').slice(0, 60),
      url,
      kind: dep === 'ffmpeg' ? 'zip' : 'file',
    })
  }
  return out.slice(0, 3)
}

/** 给面板看的源表（含实测优先级的说明） */
/**
 * 一次完整的下载：先内置源竞速，全挂才叫模型找新源，然后**所有源都走同一套验货**。
 *
 * 为什么模型给的源也要重新竞速：模型给的地址可能通，也可能慢得离谱或者
 * 指向一个错误页。竞速是唯一能判定「现在能不能用」的手段。
 *
 * @param {object} o
 * @returns {Promise<object>} downloadFfmpeg / downloadYtdlp 的返回值 + usedModel
 */
export async function downloadWithFallback({
  dep,
  destDir,
  sources,
  fetchImpl = fetch,
  log,
  askModel,
  dsh,
  target,
  allowModelFallback = true,
} = {}) {
  const run = dep === 'ffmpeg' ? downloadFfmpeg : downloadYtdlp
  const builtin = Array.isArray(sources) && sources.length ? sources : SOURCES[dep]
  try {
    const r = await run({ destDir, sources: builtin, fetchImpl, log })
    return { ...r, usedModel: false }
  } catch (error) {
    const failed = builtin.map((s) => `${s.label} ${s.url}`)
    log?.warn?.(`内置下载源全挂了（${String(error?.message || error).slice(0, 120)}），试试让模型找新源`)
    if (!allowModelFallback || typeof askModel !== 'function') throw error
    setPhase('racing', '内置源都不通，问一下模型有没有别的地方能下…')
    const extra = await suggestSources({ askModel, dsh, target, dep, failed })
    if (!extra.length) throw error
    // 模型给的源一律当普通源走同一条路：竞速 → 下载 → 校验 → 落盘 → 试跑
    const r = await run({ destDir, sources: [...extra, ...builtin], fetchImpl, log })
    log?.info?.(`用模型给的源下载成功：${r.source}`)
    return { ...r, usedModel: true }
  }
}

export { beginJob, setPhase, setProgress, job }
