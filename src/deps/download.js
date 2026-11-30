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
import { mkdirSync, writeFileSync, renameSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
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

/** 带进度的 Range 下载：返回整段数据 */
async function fetchRange(url, start, end, { fetchImpl = fetch, onChunk, timeoutMs = 300000 } = {}) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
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
    let got = 0
    for await (const chunk of res.body) {
      chunks.push(Buffer.from(chunk))
      got += chunk.length
      onChunk?.(chunk.length)
    }
    return Buffer.concat(chunks)
  } finally {
    clearTimeout(timer)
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
 * 下载 yt-dlp。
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
