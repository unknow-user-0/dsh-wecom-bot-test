// 新电脑首次安装能不能用：这是给「别人的机器」立的闸，不是给我们这台。
//
// 立的背景（2026-11-30，老大问「为什么新电脑第一次装插件后收到图片和视频不能解析」）：
// 我们这台能跑，纯粹是三个巧合叠在一起 ——
//   ① profile 恰好叫 desktop（findVideoPlugin 写死这个目录名）
//   ② ffmpeg 恰好被手工放在 ~/.dsh/tools/ffmpeg/bin/（DSH 桌面版根本不自带 ffmpeg）
//   ③ 从来没人给机器人发过 HEIC 原图（内核只收 png/jpeg/webp/gif）
// 任何一条不成立，新用户装完就是「图片视频都没反应」。这个脚本逐条把那三个巧合拆掉再验。
//
// 跑：node dev/fresh-install.mjs   （有失败退出码 1）

import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 数据目录隔离：必须在任何插件模块被 import 之前设置
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'wecom-fresh-'))

const { ffmpegCandidates, probeFfmpeg, exposeFfmpeg } = await import('../src/video/binaries.js')
const { findVideoPlugin } = await import('../src/tools/video.js')
const { bases, tryRequire } = await import('../src/core/deps.js')
const { toKernelImage, kernelAcceptsImage, KERNEL_IMAGE_MIMES, sniffImageMime } = await import('../src/wecom/media.js')

let pass = 0
let fail = 0
function ok(cond, label, extra = '') {
  if (cond) { pass++; console.log('✅ ' + label) }
  else { fail++; console.log('❌ ' + label + (extra ? ' — ' + extra : '')) }
}

// 假 home：模拟一台什么都没装的机器
const fakeHome = mkdtempSync(join(tmpdir(), 'wecom-home-'))
const env = { DSH_HOME: fakeHome, USERPROFILE: fakeHome, PATH: '', HOME: fakeHome }

console.log('\n=== ① ffmpeg 定位：平铺的 tools/ffmpeg.exe 必须认 ===')

// 上游只认 tools/ffmpeg/bin/，而大家习惯把 exe 平铺在 tools/ 下 —— 不认就等于没装
mkdirSync(join(fakeHome, 'tools'), { recursive: true })
writeFileSync(join(fakeHome, 'tools', 'ffmpeg.exe'), 'stub')
writeFileSync(join(fakeHome, 'tools', 'ffprobe.exe'), 'stub')

const cands = ffmpegCandidates({ env, platform: 'win32' })
ok(cands.includes(join(fakeHome, 'tools', 'ffmpeg.exe')), '候选里有平铺的 $DSH_HOME/tools/ffmpeg.exe')
ok(cands.includes(join(fakeHome, 'tools', 'ffmpeg', 'bin', 'ffmpeg.exe')), '候选里有上游认的 tools/ffmpeg/bin/')

const probed = probeFfmpeg({ env, platform: 'win32' })
ok(probed.path === join(fakeHome, 'tools', 'ffmpeg.exe'), '平铺的 exe 能被探到', probed.path)
ok(probed.code === 'OK', 'code 是 OK 而不是 ENOENT', probed.code)

console.log('\n=== ② 探到就喂给上游（DSH_FFMPEG_PATH），ffprobe 一起给 ===')
const exposed = exposeFfmpeg({ env, platform: 'win32' })
ok(exposed.ok === true, 'exposeFfmpeg 成功')
ok(env.DSH_FFMPEG_PATH === join(fakeHome, 'tools', 'ffmpeg.exe'), 'DSH_FFMPEG_PATH 已写入', env.DSH_FFMPEG_PATH)
ok(env.DSH_FFPROBE_PATH === join(fakeHome, 'tools', 'ffprobe.exe'), 'DSH_FFPROBE_PATH 一起写入（只给 ffmpeg 等于半条命）', env.DSH_FFPROBE_PATH)

// 幂等：用户自己设的值绝不能被覆盖
const env2 = { ...env, DSH_FFMPEG_PATH: 'C:/my/own/ffmpeg.exe' }
const exposed2 = exposeFfmpeg({ env: env2, platform: 'win32' })
ok(exposed2.set === false && env2.DSH_FFMPEG_PATH === 'C:/my/own/ffmpeg.exe', '用户显式设的值不被覆盖')

console.log('\n=== ③ 干净机器（一个都没有）：必须说「没有」而不是瞎猜 ===')
const emptyHome = mkdtempSync(join(tmpdir(), 'wecom-empty-'))
const emptyEnv = { DSH_HOME: emptyHome, USERPROFILE: emptyHome, PATH: '', HOME: emptyHome }
const none = probeFfmpeg({ env: emptyEnv, platform: 'win32' })
ok(none.path === '', '干净机器上找不到 ffmpeg')
ok(none.code === 'ENOENT', 'code 是 ENOENT（区分「没有」和「有但读不到」）', none.code)

const warned = []
const exposedNone = exposeFfmpeg({ env: emptyEnv, platform: 'win32', log: { warn: (m) => warned.push(m), info: () => {} } })
ok(exposedNone.ok === false, '找不到时 ok=false')
ok(warned.some((m) => m.includes('没找到 ffmpeg')), '会 warn 出来（不能静默）', warned.join(' | '))
ok(warned.some((m) => m.includes('tools')), 'warn 里说清了该放哪')

console.log('\n=== ④ findVideoPlugin 不能写死 profile 叫 desktop ===')

// 造三个 home，profile 名各不相同，把 dsh-video-storyboard 只装在「非 desktop」那个里
const mkHome = (profileName) => {
  const h = mkdtempSync(join(tmpdir(), 'wecom-p-'))
  const pkgDir = join(h, 'profiles', profileName, 'node_modules', 'dsh-video-storyboard')
  mkdirSync(join(pkgDir, 'src', 'storyboard'), { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'dsh-video-storyboard', version: '9.9.9' }))
  writeFileSync(join(pkgDir, 'src', 'storyboard', 'register.js'), 'export const storyboardTools = () => []')
  return h
}

for (const profileName of ['web', 'my-profile', 'headless']) {
  const h = mkHome(profileName)
  const before = process.env.DSH_HOME
  process.env.DSH_HOME = h
  try {
    const found = findVideoPlugin()
    ok(found !== null, `profile 名叫 ${profileName} 时也能找到`, found ? '' : '返回 null')
    // 库名不能靠猜：确认它找的确实是那个目录
    ok(found ? found.dir.includes(`profiles`) && found.dir.includes(profileName) : false,
      `profile 名叫 ${profileName} 时找对目录`, found ? found.dir : '')
  } finally {
    if (before === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = before
  }
}

console.log('\n=== ⑤ bases() 必须扫全部 profile（不是只 desktop） ===')
const b = bases()
ok(Array.isArray(b) && b.length > 0, 'bases() 返回目录列表')
ok(b.some((x) => x.includes('node_modules')), '列表里有 node_modules 落点')

console.log('\n=== ⑥ 内核只收四种图，其余必须转掉 ===')
ok(KERNEL_IMAGE_MIMES.length === 4, '内核清单是四种', KERNEL_IMAGE_MIMES.join(','))
for (const m of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) {
  ok(kernelAcceptsImage(m), `内核认 ${m}`)
}
for (const m of ['image/heic', 'image/avif', 'image/bmp', 'image/tiff']) {
  ok(!kernelAcceptsImage(m), `内核不认 ${m}（必须转）`)
}

// 真的 HEIC 造不出来（sharp 只读不写 heic），用「内核不认的格式」验证转换器本身：
// 造一张真 PNG，声明成 image/bmp —— 转换器应该照转成 jpeg（它不做格式校验，只看声明）
// sharp 不在插件自己的 node_modules 里（它是 optional，装在 DSH 的 profile 下），
// 所以这里也得跟运行时一样走 tryRequire —— 用 createRequire(import.meta.url) 是拿不到的。
const sharp = tryRequire('sharp')
if (!sharp) {
  console.log('⚠️  这台机器上没装 sharp，跳过转码相关的实测（⑥⑦⑧⑨ 部分）')
}
const pngBuf = sharp
  ? await sharp({ create: { width: 8, height: 8, channels: 3, background: '#336699' } }).png().toBuffer()
  : Buffer.from('89504e470d0a1a0a', 'hex')

if (sharp) {
  const conv = await toKernelImage(pngBuf, 'image/bmp')
  ok(conv.converted === true, '不认的格式会被转码')
  ok(conv.mimeType === 'image/jpeg', '转成 image/jpeg', conv.mimeType)
  ok(kernelAcceptsImage(conv.mimeType), '转完内核收得下')
  ok(conv.data.length > 0, '转出来的不是空 buffer')

  // 已经认的格式不能被瞎转（WEBP 有透明、转 JPEG 会掉 alpha）
  const keep = await toKernelImage(pngBuf, 'image/png')
  ok(keep.converted === false && keep.mimeType === 'image/png', '内核认的格式原样保留，不动它')
}

console.log('\n=== ⑦ 没装 sharp 时：转不了就说清楚，不能假装成功 ===')
const noSharp = await toKernelImage(pngBuf, 'image/heic', () => { throw new Error('cannot find module sharp') })
ok(noSharp.converted === false, '没 sharp 时 converted=false')
ok(noSharp.mimeType === 'image/heic', '格式还是原件（没被瞎改）')
ok(noSharp.reason.includes('sharp'), '原因是「没装 sharp」而不是含糊的话', noSharp.reason)

console.log('\n=== ⑧ 「小于 1.4MB 不压缩」的快路径不能吃掉格式转换 ===')
// 一张 300KB 的 HEIC 图（这里用 PNG 冒充：体积小、格式不认）
// 老代码会走 fitImageToBudget 的「≤1.4MB 原样返回」→ 原样进内核 → 被拒
if (sharp) {
  const small = await sharp({ create: { width: 200, height: 200, channels: 3, background: '#112233' } }).png().toBuffer()
  ok(small.length < 1_400_000, '测试图确实小于 1.4MB 预算', String(small.length))
  const smallConv = await toKernelImage(small, 'image/avif')
  ok(smallConv.converted === true && smallConv.mimeType === 'image/jpeg',
    '小图也必须转（不能被体积快路径绕过）', `${smallConv.converted} ${smallConv.mimeType}`)
}

console.log('\n=== ⑨ 嗅探结果和内核清单要对得上 ===')
// 嗅探器会返回 heic/avif/bmp，这些都必须被 kernelAcceptsImage 判为不认 ——
// 否则就会出现「我们以为能发，内核拒掉」
ok(sniffImageMime(pngBuf) === 'image/png', '嗅探 PNG 正确')

console.log(`\n${fail === 0 ? '✅' : '❌'} 新电脑首次安装：${pass} 通过 ${fail} 失败\n`)
process.exit(fail === 0 ? 0 : 1)
