// 外部二进制的定位与「告诉上游」。
//
// 为什么要有这个文件：上游 dsh-video-storyboard 的 `discoverYtdlp()` 只认三条路 ——
// `env.DSH_YTDLP_PATH`、PATH、pip 脚本目录。而 DSH 桌面版**读不到用户用 setx 设的环境变量**
// （这是上游自己在 asr.json 的注释里写过的坑），用户把 yt-dlp 放在 `~/.dsh/tools/` 下时
// 三条路全落空，`tried = []`，抖音/B站链接一律报「yt-dlp not found」。
//
// 解法不是改上游（node_modules 会被覆盖），而是**在插件启动时把它塞进 process.env**：
// 这是上游明确设计的第一优先级通道，属于正当用法。
//
// 边界：只在原本没有该变量时才写，绝不覆盖用户自己设的；找不到就什么都不做，让上游照常报错。

import { existsSync, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'

/** 找 yt-dlp 的候选路径。顺序与上游的偏好一致：显式配置优先，其次 DSH 自带的工具目录。 */
export function ytdlpCandidates({ env = process.env, extraDirs = [] } = {}) {
  const home = env.DSH_HOME || join(env.USERPROFILE || env.HOME || '', '.dsh')
  const exe = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'
  const cands = []
  if (env.DSH_YTDLP_PATH) cands.push(env.DSH_YTDLP_PATH)
  // ~/.dsh/tools 是 DSH 自己的工具目录（ffmpeg 也在这），用户手动下载的 exe 通常丢这
  cands.push(join(home, 'tools', exe))
  cands.push(join(home, 'bin', exe))
  for (const dir of extraDirs) {
    if (dir) cands.push(join(dir, exe))
  }
  return cands
}

export function findYtdlp({ env = process.env, exists = existsSync, extraDirs = [] } = {}) {
  for (const p of ytdlpCandidates({ env, extraDirs })) {
    try {
      if (p && exists(p)) return p
    } catch { /* 忽略不可读的候选 */ }
  }
  return ''
}

/**
 * 把找到的 yt-dlp 路径写进 process.env，让上游的 discoverYtdlp 能捡到。
 *
 * 幂等：已经设了就原样返回，不覆盖（用户显式配置永远优先）。
 * @returns {{ok:boolean, path:string, set:boolean, reason:string}}
 */
export function exposeYtdlp({ env = process.env, exists = existsSync, extraDirs = [], log } = {}) {
  if (env.DSH_YTDLP_PATH) {
    return { ok: true, path: env.DSH_YTDLP_PATH, set: false, reason: '已由环境变量指定' }
  }
  const hit = findYtdlp({ env, exists, extraDirs })
  if (!hit) {
    log?.warn?.(
      '没找到 yt-dlp：抖音/B站这类链接看不了。'
      + '下载 yt-dlp.exe 放到 ' + join(env.DSH_HOME || '~/.dsh', 'tools') + ' 下，或设 DSH_YTDLP_PATH',
    )
    return { ok: false, path: '', set: false, reason: '没找到 yt-dlp' }
  }
  env.DSH_YTDLP_PATH = hit
  log?.info?.(`yt-dlp 已接入：${hit}`)
  return { ok: true, path: hit, set: true, reason: '' }
}

/**
 * ffmpeg 的候选路径。
 *
 * 顺序照抄上游 `mediaCandidates()` 的偏好，**外加**两条上游没有的：
 *   · `$DSH_HOME/tools/ffmpeg.exe`（平铺）—— 上游只认 `tools/ffmpeg/bin/`，而
 *     DSH 桌面版把工具平铺在 `tools/` 下（yt-dlp 也在那）。不认平铺这条，
 *     用户按 README 把 ffmpeg.exe 丢进 `~/.dsh/tools/` 就等于没装。
 *   · PATH 上的 ffmpeg（用户自己装过 winget/brew 的情况）。
 */
export function ffmpegCandidates({ env = process.env, platform = process.platform, cwd } = {}) {
  const exe = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  const home = env.DSH_HOME || join(env.USERPROFILE || env.HOME || '', '.dsh')
  const cands = []
  const push = (p) => { if (p && !cands.includes(p)) cands.push(p) }

  if (env.DSH_FFMPEG_PATH) push(env.DSH_FFMPEG_PATH)
  if (env.FFMPEG_PATH) push(env.FFMPEG_PATH)
  if (env.DSH_FFMPEG_DIR) push(join(env.DSH_FFMPEG_DIR, exe))

  for (const root of [home, join(home, '..')]) {
    push(join(root, 'tools', 'ffmpeg.exe'))       // 平铺：DSH 桌面版的实际落点
    push(join(root, 'tools', 'ffmpeg', 'bin', exe)) // 上游认的正式位置
    push(join(root, 'bin', exe))
  }
  const workspace = env.DSH_WORKSPACE || cwd
  if (workspace) push(join(workspace, 'tools', 'ffmpeg', 'bin', exe))

  for (const dir of String(env.PATH || '').split(delimiter)) {
    if (dir) push(join(dir, exe))
  }
  return cands
}

/**
 * 找 ffmpeg。
 *
 * 和 yt-dlp 不同，这里**要区分「没有」和「有但跑不了」**：`existsSync` 把所有
 * 错误吞成 false，沙箱里明明有却报「没装」会让用户去反复重装（上游 issue #76 同款）。
 * 所以用 statSync 并且把 errno 留在返回里。
 *
 * @returns {{path:string, code:string}} code 是 'OK' / 'ENOENT' / 'EACCES' / 'EPERM'
 */
export function probeFfmpeg({ env = process.env, platform = process.platform, cwd } = {}) {
  for (const p of ffmpegCandidates({ env, platform, cwd })) {
    try {
      if (statSync(p).isFile()) return { path: p, code: 'OK' }
    } catch (error) {
      // 只有 EACCES/EPERM 值得记：那是「有但读不到」，其余（ENOENT）就是没有
      if (error?.code === 'EACCES' || error?.code === 'EPERM') return { path: p, code: error.code }
    }
  }
  return { path: '', code: 'ENOENT' }
}

/**
 * 把找到的 ffmpeg 告诉上游（写 `DSH_FFMPEG_PATH` / `DSH_FFPROBE_PATH`）。
 *
 * 为什么必须是这个办法：上游 `resolveMediaBinary()` 的第一优先级就是这两个环境变量，
 * 是它明确设计给外部的通道；改 node_modules 会被重装覆盖。
 *
 * ffprobe 一起写：抽帧要先用它读时长/关键帧，只给 ffmpeg 不给 ffprobe 等于半条命。
 * 找不到 ffprobe 时退回「和 ffmpeg 同目录」猜一个（发行包通常放一起）。
 *
 * 幂等，绝不覆盖用户自己设的值。
 * @returns {{ok:boolean, path:string, probe:string, set:boolean, reason:string, code:string}}
 */
export function exposeFfmpeg({ env = process.env, platform = process.platform, cwd, log } = {}) {
  const already = env.DSH_FFMPEG_PATH || env.FFMPEG_PATH || ''
  if (already) {
    return { ok: true, path: already, probe: env.DSH_FFPROBE_PATH || '', set: false, reason: '已由环境变量指定', code: 'OK' }
  }
  const found = probeFfmpeg({ env, platform, cwd })
  if (!found.path) {
    log?.warn?.(
      '没找到 ffmpeg：视频抽帧/合流会失败（发视频过来会解析不了）。'
      + '下载 ffmpeg.exe 放到 ' + join(env.DSH_HOME || '~/.dsh', 'tools') + ' 下，或设 DSH_FFMPEG_PATH 指向它。',
    )
    return { ok: false, path: '', probe: '', set: false, reason: '没找到 ffmpeg', code: found.code }
  }
  env.DSH_FFMPEG_PATH = found.path
  // ffprobe：同目录找；找不到就留空，让上游自己按裸名去 PATH 试（别硬编一个不存在的路径）
  const probe = join(found.path, '..', platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')
  let probePath = ''
  try { if (statSync(probe).isFile()) probePath = probe } catch {}
  if (probePath && !env.DSH_FFPROBE_PATH) env.DSH_FFPROBE_PATH = probePath
  log?.info?.(`ffmpeg 已接入：${found.path}${probePath ? `（ffprobe: ${probePath}）` : '（没找到 ffprobe，抽帧可能仍失败）'}`)
  return { ok: true, path: found.path, probe: probePath, set: true, reason: '', code: 'OK' }
}
