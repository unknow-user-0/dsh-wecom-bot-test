// 「依赖」这一页的数据来源：ffmpeg / yt-dlp / 语音服务 三样外部依赖的探测。
//
// 为什么要单独一个模块：这三样的探测以前散在 video/binaries.js（启动时调一次）、
// video/asr.js（每次 /state 都问）、tools/video.js（findFfmpeg），三处口径还不一样。
// 面板要「点一下重新检测」，就必须有一处**能随时重算**的地方。
//
// ⚠ 重新检测 ≠ 立刻生效。ffmpeg 的路径是在插件启动时通过环境变量告诉上游
// dsh-video-storyboard 的（它模块加载那会儿就把默认值定死了，见上游 binaries.js
// 的 `export const DEFAULT_FFMPEG`），所以检测到的新路径要等 DSH 重启后才会被上游用上。
// 面板会把这句话写明白，不能让人以为点完就好了。

import { statSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ffmpegCandidates, ytdlpCandidates } from '../video/binaries.js'

/** 探测一个候选路径：只认「存在且是文件」，并把「有但读不到」和「没有」分开 */
function statOne(path) {
  try {
    if (statSync(path).isFile()) return { path, code: 'OK' }
  } catch (error) {
    if (error?.code === 'EACCES' || error?.code === 'EPERM') return { path, code: error.code }
  }
  return null
}

/**
 * 探一个「单个可执行文件」型依赖（ffmpeg / yt-dlp 都是这个形状）。
 *
 * @param {{candidates: string[]}} o
 * @returns {{ok:boolean, path:string, code:string, checked:string[]}}
 */
export function probeBinary({ candidates = [] } = {}) {
  const checked = []
  for (const p of candidates) {
    if (!p) continue
    checked.push(p)
    const hit = statOne(p)
    if (hit) return { ok: hit.code === 'OK', path: hit.path, code: hit.code, checked }
  }
  return { ok: false, path: '', code: 'ENOENT', checked }
}

/** 探过一次之后，这个路径跟启动时快照不一样 → 要重启才生效 */
function markNeedRestart(found, bootPath) {
  if (!found.ok) return false
  const boot = String(bootPath || '')
  if (!boot) return true
  return found.path !== boot
}

/**
 * 探测时「临时注入的启动快照」。
 *
 * 难点在于：启动快照（env.DSH_FFMPEG_PATH / DSH_YTDLP_PATH）会**盖过**探测结果 ——
 * `ffmpegCandidates()` 第一项就是它，所以下载完成后第一次「重新检测」仍然会报
 * 那个旧的、可能已经不存在的路径。用户在面板上会看到「明明下载成功了却说没找到」。
 *
 * 所以重新检测时，把探测期间的那几个变量**临时摘掉**：假装自己是刚启动、还没注入。
 * 探完立刻还原，绝不改动全局环境（别的地方还要用它跑 ffmpeg）。
 */
const BOOT_KEYS = ['DSH_FFMPEG_PATH', 'DSH_FFPROBE_PATH', 'FFMPEG_PATH', 'DSH_YTDLP_PATH', 'YTDLP_PATH']

export function withoutBootEnv(env, fn) {
  const saved = new Map()
  for (const k of BOOT_KEYS) {
    saved.set(k, env[k])
    try { delete env[k] } catch {}
  }
  try {
    return fn()
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) { try { delete env[k] } catch {} } else env[k] = v
    }
  }
}

/** ffmpeg 探测（带上手动指定的目录） */
export function probeFfmpegDeps({ extraDirs = [], bootPath = '', env = process.env } = {}) {
  // 探测期间摘掉启动快照，见 withoutBootEnv 的说明
  const candidates = withoutBootEnv(env, () => ffmpegCandidates({ env }))
  // 手动目录里的 ffmpeg 也要在候选里，排在最前面 —— 用户手动选的就是最高优先级
  const withManual = []
  for (const dir of extraDirs) if (dir) withManual.push(join(dir, 'ffmpeg.exe'), join(dir, 'ffmpeg'))
  const found = probeBinary({ candidates: [...withManual, ...candidates] })
  return {
    id: 'ffmpeg',
    name: 'ffmpeg',
    ok: found.ok,
    path: found.path,
    code: found.code,
    checked: found.checked.length,
    // 上游还得有 ffprobe 才能抽帧，两个通常一起发
    probe: found.path ? probeSibling(found.path, 'ffprobe.exe', 'ffprobe') : '',
    needRestart: markNeedRestart(found, bootPath),
  }
}

/** yt-dlp 探测 */
export function probeYtdlpDeps({ extraDirs = [], bootPath = '', env = process.env } = {}) {
  const candidates = withoutBootEnv(env, () => ytdlpCandidates({ env }))
  const withManual = []
  for (const dir of extraDirs) if (dir) withManual.push(join(dir, 'yt-dlp.exe'), join(dir, 'yt-dlp'))
  const found = probeBinary({ candidates: [...withManual, ...candidates] })
  return {
    id: 'ytdlp',
    name: 'yt-dlp',
    ok: found.ok,
    path: found.path,
    code: found.code,
    checked: found.checked.length,
    probe: '',
    needRestart: markNeedRestart(found, bootPath),
  }
}

/** 同目录下的兄弟可执行文件（ffmpeg 旁边通常有 ffprobe） */
function probeSibling(binPath, winName, posixName) {
  const dir = join(binPath, '..')
  for (const name of [winName, posixName]) {
    const p = join(dir, name)
    try { if (statSync(p).isFile()) return p } catch {}
  }
  return ''
}

/**
 * dsh-video-storyboard 装没装、装的哪一版。
 *
 * 它跟 ffmpeg 不是一类东西：ffmpeg 是「一个可执行文件，下载解压就能用」，
 * 它是**一个 npm 包**，装在哪里取决于用户在哪个 profile 里装的，更新也要走包管理器。
 * 但用户眼里都一样：「看视频这个功能要的那件东西在不在」。
 *
 * 为什么必须放进依赖页：它缺了之后的表现是「发视频过来没反应、日志里一行 warn」，
 * 用户根本不会想到是少装了一个 npm 包 —— 而这里能直接告诉他「没装 / 装的是 0.7.4」。
 *
 * 探测顺序和 tools/video.js 的 findVideoPlugin 一致性很重要：这里说「装了」，
 * 那边就必须能找到，否则面板显示已安装、实际没有视频工具，比单纯不显示更糟。
 * 所以这里直接复用它那一套解析（而不是自己再写一遍 require.resolve）。
 */
export function probeStoryboard({ find = null, wantedRange = '' } = {}) {
  if (typeof find !== 'function') {
    return { id: 'storyboard', name: 'dsh-video-storyboard', ok: false, version: '', path: '', code: 'ENOENT', wanted: wantedRange }
  }
  const found = find()
  if (!found) {
    return { id: 'storyboard', name: 'dsh-video-storyboard', ok: false, version: '', path: '', code: 'ENOENT', wanted: wantedRange }
  }
  // found.dir 是包的安装目录，版本从它自己的 package.json 读（不猜、不从 lock 里翻）
  let version = ''
  try {
    version = JSON.parse(readFileSync(join(found.dir, 'package.json'), 'utf8')).version || ''
  } catch {}
  return { id: 'storyboard', name: 'dsh-video-storyboard', ok: true, version, path: found.dir, code: 'OK', wanted: wantedRange }
}

/**
 * 本插件自己声明的 dsh-video-storyboard 版本范围。
 *
 * 面板要显示「你现在 0.7.4，这个插件要 ^0.7.4」，用户才知道该升还是够用。
 * 从自己的 package.json 读而不是写死常量：写死之后改依赖忘了改这里，
 * 面板会给出一个和实际安装条件不符的建议，比不显示更误导。
 */
export function storyboardWantedRange() {
  try {
    const self = JSON.parse(readFileSync(join(pkgDir(), 'package.json'), 'utf8'))
    return self.optionalDependencies?.['dsh-video-storyboard']
      || self.dependencies?.['dsh-video-storyboard']
      || ''
  } catch {
    return ''
  }
}

function pkgDir() {
  // src/deps/probe.js → 插件根
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..')
}

/**
 * 三样依赖的汇总状态。
 *
 * ASR 不走「找文件」这条路：它是个 HTTP 服务（本机 whisper-server 或云端），
 * 所以状态由调用方传进来（asr.status() 已经探过活了），这里只负责摆位置。
 *
 * @param {{asr?: object, manualDirs?: {ffmpeg?:string, ytdlp?:string}, boot?: {ffmpeg?:string, ytdlp?:string}}} o
 */
export function depsSnapshot({ manualDirs = {}, boot = {}, env = process.env, findStoryboard = null } = {}) {
  const ffmpeg = probeFfmpegDeps({
    extraDirs: manualDirs.ffmpeg ? [manualDirs.ffmpeg] : [],
    bootPath: boot.ffmpeg || '',
    env,
  })
  const ytdlp = probeYtdlpDeps({
    extraDirs: manualDirs.ytdlp ? [manualDirs.ytdlp] : [],
    bootPath: boot.ytdlp || '',
    env,
  })
  const storyboard = probeStoryboard({ find: findStoryboard, wantedRange: storyboardWantedRange() })
  return {
    ffmpeg: {
      ...ffmpeg,
      canDownload: true,
      hint: '发视频过来要抽帧、合流，缺了视频就看不了。',
    },
    ytdlp: {
      ...ytdlp,
      canDownload: true,
      hint: 'B 站这类站点的链接要用它下载；抖音走插件自己的浏览器，不需要它。',
    },
    storyboard: {
      ...storyboard,
      // 它不是「下载一个 exe」能解决的：npm 包，要在装插件的地方用包管理器装/升。
      canDownload: false,
      canUpdate: true,
      hint: '看视频本身要靠它（抽帧、生成分镜）。没装的话，发视频过来会没反应。',
    },
    // 语音转文字**不在这里**。
    //
    // 它原来占一行，但那一行给不出东西：没有输入框（地址/模型/Key 都得填）、
    // 没有本机发现、也没有「怎么装」之外的任何操作 —— 真正能干活的完整界面
    // 一直在「功能」页。同一个东西两页都有、其中一页是个残废，用户点哪页算数？
    // 现在归到功能页一处：状态、输入框、发现、一键装、启动都在那儿。
    //
    // 判断依据是「这一页回答的是『这台机器上有没有这个程序』」，而 ASR 是**服务**
    // 不是程序：它可能连着云端、可能是宿主自带的、可能装在别的机器上。
    // 硬塞进「依赖」这一栏，等于把「连接状态」当「安装状态」展示。
  }
}

/** 哪些依赖可以一键下载（ASR 走 /asr/install，不在这条路上） */
export const DOWNLOADABLE = ['ffmpeg', 'ytdlp']
