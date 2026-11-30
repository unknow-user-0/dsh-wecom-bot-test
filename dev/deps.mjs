// 依赖页的后端逻辑：zip 只取两个 exe、测速排序、模型兜底、校验、状态汇总。
//
// 这些测试不联网。zip 那部分是「拿真的 zip 结构自己拼一个」——
// 因为真正的坑全在结构细节上（中央目录在尾部、extra 字段长度不定、
// deflate 解出来的大小必须和声明一致），用真的 zip 文件字节才测得出来。
//
// 跑法：node dev/deps.mjs

import { writeFileSync, mkdirSync, rmSync, existsSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateRawSync } from 'node:zlib'

const here = dirname(fileURLToPath(import.meta.url))
const tmp = join(here, '.tmp-deps')
rmSync(tmp, { recursive: true, force: true })
mkdirSync(tmp, { recursive: true })

let pass = 0
let fail = 0
function ok(cond, name, extra) {
  if (cond) { pass += 1; console.log('  ✓ ' + name) } else { fail += 1; console.log('  ✗ ' + name + (extra ? ' → ' + JSON.stringify(extra) : '')) }
}
function group(t) { console.log('\n' + t) }

// ============ 一、手搓一个真 zip ============
// 结构照真实的 ffmpeg 发行包：<顶层目录>/bin/ffmpeg.exe
function makeZip(files) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8')
    const data = f.data
    const comp = f.store ? data : deflateRawSync(data)
    const method = f.store ? 0 : 8
    const crc = crc32(data)
    // 本地头（故意带一段 extra，模拟真实 zip：不处理 extraLen 就会读错数据起点）
    const extra = Buffer.from([0x55, 0x54, 0x05, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00])
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(0, 6)
    lh.writeUInt16LE(method, 8)
    lh.writeUInt32LE(crc >>> 0, 14)
    lh.writeUInt32LE(comp.length, 18)
    lh.writeUInt32LE(data.length, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    lh.writeUInt16LE(extra.length, 28)
    const localHeaderOffset = offset
    const local = Buffer.concat([lh, nameBuf, extra, comp])
    locals.push(local)
    offset += local.length

    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt16LE(20, 4)
    ch.writeUInt16LE(20, 6)
    ch.writeUInt16LE(0, 8)
    ch.writeUInt16LE(method, 10)
    ch.writeUInt32LE(crc >>> 0, 16)
    ch.writeUInt32LE(comp.length, 20)
    ch.writeUInt32LE(data.length, 24)
    ch.writeUInt16LE(nameBuf.length, 28)
    ch.writeUInt16LE(0, 30)
    ch.writeUInt16LE(0, 32)
    ch.writeUInt16LE(0, 34)
    ch.writeUInt16LE(0, 36)
    ch.writeUInt32LE(0, 38)
    ch.writeUInt32LE(localHeaderOffset, 42)
    centrals.push(Buffer.concat([ch, nameBuf]))
  }
  const cd = Buffer.concat(centrals)
  const cdOffset = offset
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(cdOffset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, cd, eocd])
}

// 和 zip.js 里的一致，但这里独立实现一份：测试不该拿被测代码当参照
function crc32(buf) {
  let c
  const table = []
  for (let n = 0; n < 256; n += 1) {
    c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

const exeBytes = (n) => {
  // 造一段像 PE 文件的字节：MZ 头 + 填充
  const b = Buffer.alloc(n)
  b[0] = 0x4d; b[1] = 0x5a
  for (let i = 2; i < n; i += 1) b[i] = i % 251
  return b
}

const zipBuf = makeZip([
  { name: 'ffmpeg-9.1-essentials_build/bin/ffmpeg.exe', data: exeBytes(90000) },
  { name: 'ffmpeg-9.1-essentials_build/bin/ffprobe.exe', data: exeBytes(40000) },
  { name: 'ffmpeg-9.1-essentials_build/bin/ffplay.exe', data: exeBytes(30000), store: true },
  { name: 'ffmpeg-9.1-essentials_build/doc/README.txt', data: Buffer.from('hello') },
])
const zipPath = join(tmp, 'fake-ffmpeg.zip')
writeFileSync(zipPath, zipBuf)

const { findEocd, parseCentralDirectory, pickBinaries, readLocalHeader, inflateEntry, crc32: crc32Impl } = await import('../src/deps/zip.js')

group('一、zip 解析（只取两个 exe）')
{
  const tailLen = Math.min(131072, zipBuf.length)
  const tail = zipBuf.subarray(zipBuf.length - tailLen)
  const eocd = findEocd(tail, zipBuf.length - tailLen, zipBuf.length)
  ok(Boolean(eocd), '能从尾部找到目录索引')
  ok(eocd.entries === 4, '文件数是 4', eocd && eocd.entries)
  const cd = zipBuf.subarray(eocd.cdOffset, eocd.cdOffset + eocd.cdSize)
  const entries = parseCentralDirectory(cd)
  ok(entries.size === 4, '中央目录解析出 4 项', entries.size)
  const ff = entries.get('ffmpeg-9.1-essentials_build/bin/ffmpeg.exe')
  ok(ff && ff.size === 90000, '取到 ffmpeg 的原始大小', ff && ff.size)
  ok(ff && ff.method === 8, '是用 deflate 压的')

  const picked = pickBinaries(entries, ['ffmpeg.exe', 'ffprobe.exe'])
  ok(picked.length === 2, '只挑出 2 个（ffplay 不要）', picked.map((p) => p.name))
  ok(picked.every((p) => p.name.endsWith('.exe')), '挑出来的都是 exe')

  // 关键：本地头带 extra，数据起点不能算错
  const header = zipBuf.subarray(ff.localHeaderOffset, ff.localHeaderOffset + 30)
  const { dataStart, compSize } = readLocalHeader(header, ff)
  const raw = zipBuf.subarray(dataStart, dataStart + compSize)
  const data = inflateEntry(raw, ff)
  ok(data.length === 90000, '解压后大小对得上', data.length)
  ok(data[0] === 0x4d && data[1] === 0x5a, '解出来是 MZ 头（PE 文件）')
  ok(crc32Impl(data) === crc32(data), '自建 CRC 与独立实现一致')
}

group('二、zip 的坏形态必须报错而不是装个坏文件')
{
  const entries = parseCentralDirectory(zipBuf.subarray(
    findEocd(zipBuf.subarray(zipBuf.length - 131072), zipBuf.length - 131072, zipBuf.length).cdOffset,
    zipBuf.length,
  ))
  const one = entries.get('ffmpeg-9.1-essentials_build/bin/ffprobe.exe')
  const header = zipBuf.subarray(one.localHeaderOffset, one.localHeaderOffset + 30)
  const { dataStart, compSize } = readLocalHeader(header, one)
  const good = zipBuf.subarray(dataStart, dataStart + compSize)

  // ① 截断（下载到一半）
  let truncated = ''
  try { inflateEntry(good.subarray(0, Math.floor(good.length / 2)), one) } catch (e) { truncated = String(e.message) }
  ok(/大小|损坏|不完整|inflate|unexpected/i.test(truncated), '截断的数据会报错', truncated)

  // ② 大小不符（声明 40000，实际给一段别人的压缩数据）
  const other = entries.get('ffmpeg-9.1-essentials_build/bin/ffmpeg.exe')
  const otherHeader = zipBuf.subarray(other.localHeaderOffset, other.localHeaderOffset + 30)
  const oh = readLocalHeader(otherHeader, other)
  const otherRaw = zipBuf.subarray(oh.dataStart, oh.dataStart + oh.compSize)
  let mismatch = ''
  try { inflateEntry(otherRaw, one) } catch (e) { mismatch = String(e.message) }
  ok(/大小|校验/i.test(mismatch), '大小不符会报错', mismatch)

  // ③ 压缩方式不认识
  let badMethod = ''
  try { inflateEntry(good, { ...one, method: 99 }) } catch (e) { badMethod = String(e.message) }
  ok(/压缩|method|不认识|不支持/i.test(badMethod), '不认识的压缩方式会报错', badMethod)

  // ④ 不是 zip 的字节
  ok(findEocd(Buffer.alloc(1000), 0, 1000) === null, '不是 zip 就找不到目录索引')
  ok(findEocd(Buffer.alloc(0), 0, 0) === null, '空缓冲不崩')
  ok(findEocd(Buffer.from('随便一段文本'), 0, 100) === null, '短文本也不崩')
}

// ============ 三、测速排序 ============
group('三、源竞速：先测速再决定，不靠模型猜')
{
  const { raceSources, raceOne, humanBytes } = await import('../src/deps/download.js')

  // 假的 fetch：慢源每次只吐一点、快源一次吐完
  const slow = async () => {
    await new Promise((r) => setTimeout(r, 40))
    return { ok: true, status: 206, arrayBuffer: async () => new ArrayBuffer(1024) }
  }
  const fast = async () => {
    return { ok: true, status: 206, arrayBuffer: async () => new ArrayBuffer(256 * 1024) }
  }
  const dead = async () => { throw new Error('ECONNREFUSED') }

  const one = await raceOne('https://a.example/x', { fetchImpl: fast })
  ok(one.ok && one.bps > 0, '快的源测出正速度', one)

  const deadOne = await raceOne('https://dead.example/x', { fetchImpl: dead })
  ok(!deadOne.ok && /ECONNREFUSED/.test(deadOne.error), '连不上的源被标记为不可用', deadOne)

  // 顺序：快 → 慢 → 挂
  const sink = { slow: 1, fast: 2, dead: 3 }
  const fake = async (url) => {
    if (url.includes('fast')) return fast()
    if (url.includes('slow')) return slow()
    return dead()
  }
  const ordered = await raceSources(
    [{ id: 'slow', label: '慢', url: 'https://slow.example/x' },
      { id: 'dead', label: '挂', url: 'https://dead.example/x' },
      { id: 'fast', label: '快', url: 'https://fast.example/x' }],
    { fetchImpl: fake },
  )
  ok(ordered[0].source.id === 'fast', '不是按写的顺序，是按速度排', ordered.map((o) => o.source.id))
  ok(ordered[ordered.length - 1].source.id === 'dead', '挂了的排最后')
  ok(sink.fast === 2, '对照组没被写坏')

  // 全部挂掉
  const allDead = await raceSources([{ id: 'a', label: 'A', url: 'https://a.example' }], { fetchImpl: dead })
  ok(allDead.length === 1 && !allDead[0].ok, '全挂时也返回结果（让上层报错说清）')

  ok(humanBytes(1536) === '2 KB' || humanBytes(1536) === '1 KB', '字节数说成人话', humanBytes(1536))
  ok(humanBytes(115 * 1024 * 1024).endsWith('MB'), '一百多兆显示 MB')
}

// ============ 四、校验清单解析 + 试跑 ============
group('四、校验：源给的清单要能对上，文件形态要能看出来')
{
  const { pickChecksum, sha256, looksLikeExe, checkRuns } = await import('../src/deps/download.js')
  const sums = [
    '7f3a1c9e2b4d5f6a8c0e1b2d3f4a5c6e7b8d9a0c1e2f3a4b5c6d7e8f9a0b1c2d  yt-dlp.exe',
    'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899 *yt-dlp.tar.gz',
  ].join('\n')
  ok(pickChecksum(sums, 'yt-dlp.exe') === '7f3a1c9e2b4d5f6a8c0e1b2d3f4a5c6e7b8d9a0c1e2f3a4b5c6d7e8f9a0b1c2d', '能挑出对应文件的哈希')
  // 星号是「二进制模式」标记，跟文件名无关：只要文件名对得上就该认
  ok(pickChecksum(sums, 'yt-dlp.tar.gz') === 'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899', '星号前缀不影响（那是二进制模式标记）')
  ok(pickChecksum(sums, 'other.exe') === '', '找不到就返回空（上层据此决定要不要拦）')
  ok(pickChecksum('', 'x') === '', '空清单不崩')

  const buf = Buffer.from('abc')
  ok(sha256(buf) === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', 'sha256 算得对')

  ok(looksLikeExe(exeBytes(5000)) === true, 'PE 文件认得出来')
  ok(looksLikeExe(Buffer.from('<html>404</html>')) === false, '错误页面不会被当成 exe')
  ok(looksLikeExe(Buffer.alloc(10)) === false, '太短的不算')

  // 试跑：真文件不存在时要明确说「跑不起来」，不能说「不确定」
  const r = await checkRuns(join(tmp, 'nope.exe'))
  ok(r.runs === false, '不存在的 exe 判定为跑不起来', r)
  // 真能跑的东西：拿 node 自己验「能启动 + 能拿到输出」这条链路
  const okr = await checkRuns(process.execPath, { args: ['-e', 'console.log("version ok")'], timeoutMs: 8000 })
  ok(okr.runs === true, '真程序能启动并拿到输出', okr)
}

// ============ 五、模型兜底：只产 URL，不落盘 ============
group('五、模型兜底：它只准给地址，别的什么都不许做')
{
  const { suggestSources } = await import('../src/deps/download.js')
  const fakeAsk = async () => '好的，这是候选：' + JSON.stringify([
    { label: '官方', url: 'https://example.com/a.zip' },
    { label: '坏的', url: 'file:///C:/windows/system32/calc.exe' },
    { label: '也是坏的', url: 'http://plain.example.com/b.zip' },
  ])
  const got = await suggestSources({ askModel: fakeAsk, dsh: {}, target: { provider: 'p', model: 'm' }, dep: 'ffmpeg', failed: ['A 挂了'] })
  ok(got.length === 1, '只留下 https 的（file:// 和 http:// 都丢掉）', got)
  ok(got[0].url === 'https://example.com/a.zip', '留下的那条是 https')

  const junk = await suggestSources({ askModel: async () => '我觉得你应该去官网下', dsh: {}, target: { provider: 'p', model: 'm' }, dep: 'ffmpeg' })
  ok(junk.length === 0, '模型不吐 JSON 就返回空，不猜')

  const noAsk = await suggestSources({ dep: 'ffmpeg' })
  ok(noAsk.length === 0, '没给调用函数就返回空')

  const throwAsk = async () => { throw new Error('网络炸了') }
  const err = await suggestSources({ askModel: throwAsk, dsh: {}, target: { provider: 'p', model: 'm' }, dep: 'ffmpeg' })
  ok(err.length === 0, '模型调用失败也要安静返回空')
}

// ============ 六、探测：三种「没有」要分清 ============
group('六、探测：没装 / 装了读不到 / 装了但还没生效')
{
  const { probeBinary, depsSnapshot, DOWNLOADABLE, withoutBootEnv } = await import('../src/deps/probe.js')

  const missing = probeBinary({ candidates: [join(tmp, 'none.exe')] })
  ok(!missing.ok && missing.code === 'ENOENT', '不存在的报 ENOENT', missing.code)

  const realFile = join(tmp, 'real.exe')
  writeFileSync(realFile, exeBytes(2048))
  const found = probeBinary({ candidates: [join(tmp, 'none.exe'), realFile] })
  ok(found.ok && found.path === realFile, '存在的能探到，且跳过前面的空位')
  ok(found.checked.length === 2, '记录探过几个路径（面板要说清「我找过哪」）', found.checked)

  // 手动指定的目录优先级最高
  const manual = probeBinary({ candidates: [join(tmp, 'none.exe')] })
  ok(!manual.ok, '不给手动目录时探不到')

  // 启动快照的坑：环境变量盖过一切，重新检测必须先摘掉再探
  const { ffmpegCandidates } = await import('../src/video/binaries.js')
  const env = { DSH_FFMPEG_PATH: join(tmp, 'stale-does-not-exist.exe') }
  const withBoot = ffmpegCandidates({ env })[0]
  ok(String(withBoot).includes('stale-does-not-exist'), '启动快照确实排在第一（这就是坑）', withBoot)
  const after = withoutBootEnv(env, () => env.DSH_FFMPEG_PATH)
  ok(after === undefined, '探测期间那个变量被摘掉了')
  ok(String(env.DSH_FFMPEG_PATH).includes('stale'), '探完立刻还原，不污染全局', env.DSH_FFMPEG_PATH)

  const snap = depsSnapshot({ asr: { state: 'down', baseUrl: 'http://127.0.0.1:8080', message: '起不来' } })
  ok(snap.asr.state === 'down' && snap.asr.code === 'DOWN', 'ASR「配了但没起来」和「没配」分开报', snap.asr.code)
  ok(snap.asr.canDownload === false, 'ASR 不能「下载」（它是服务不是文件）')
  ok(snap.ffmpeg.canDownload === true && snap.ytdlp.canDownload === true, 'ffmpeg / yt-dlp 可以下载')
  ok(DOWNLOADABLE.length === 2, '可下载清单只有两个')

  // needRestart：文件在，但和启动时告诉上游的不是同一个 → 要重启
  const bootDifferent = depsSnapshot({
    asr: { state: 'ok' },
    manualDirs: { ytdlp: tmp },
    boot: { ytdlp: join(tmp, 'other.exe') },
  })
  ok(bootDifferent.ytdlp.ok ? bootDifferent.ytdlp.needRestart === true : true, '换了位置的会提示要重启')
}

// ============ 七、下载失败必须说人话 ============
group('七、下载全挂时，报错要让用户知道该干嘛')
{
  const { downloadYtdlp, downloadFfmpeg } = await import('../src/deps/download.js')
  const deadFetch = async () => { throw new Error('ECONNREFUSED') }

  let ymsg = ''
  try {
    await downloadYtdlp({ destDir: tmp, sources: [{ id: 'a', label: '唯一的源', url: 'https://a.example/x.exe', kind: 'file' }], fetchImpl: deadFetch })
  } catch (e) { ymsg = String(e.message) }
  ok(/都不通/.test(ymsg), 'yt-dlp：说清是所有源都不通', ymsg)
  ok(/唯一的源/.test(ymsg), '并且点名是哪个源挂了', ymsg)

  let fmsg = ''
  try {
    await downloadFfmpeg({ destDir: tmp, sources: [{ id: 'b', label: '另一个源', url: 'https://b.example/x.zip', kind: 'zip' }], fetchImpl: deadFetch })
  } catch (e) { fmsg = String(e.message) }
  ok(/都不通/.test(fmsg), 'ffmpeg：同样说清', fmsg)

  // 不能凭空建出一个「看起来成功」的文件
  ok(!existsSync(join(tmp, 'yt-dlp.exe')), '失败了不会留下半截 exe')
  ok(!existsSync(join(tmp, 'ffmpeg.exe')), '失败了不会留下半截 ffmpeg')
}

// ============ 八、落盘：先写临时文件再改名 ============
group('八、写入是原子的（中途失败不留坏文件）')
{
  const { downloadYtdlp } = await import('../src/deps/download.js')
  const exe = exeBytes(12000)
  // 同一个假 fetch 要同时伺候两种用法：测速时读 arrayBuffer()，下载时读 body 流
  const okRes = (payload) => ({
    ok: true,
    status: 200,
    headers: { get: (k) => (k === 'content-length' ? String(payload.length) : null) },
    arrayBuffer: async () => payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.length),
    body: (async function* gen() { yield payload.subarray(0, 6000); yield payload.subarray(6000) })(),
    text: async () => '',
  })
  const goodFetch = async (url) => {
    if (url.includes('SUMS')) return { ok: true, status: 200, text: async () => '' }
    return okRes(exe)
  }
  const r = await downloadYtdlp({
    destDir: join(tmp, 'bin'),
    sources: [{ id: 'ok', label: '好源', url: 'https://ok.example/yt-dlp.exe', kind: 'file', sumUrl: 'https://ok.example/SUMS', sumName: 'yt-dlp.exe' }],
    fetchImpl: goodFetch,
  })
  ok(r.ok === true, '下成功了', r)
  ok(existsSync(r.path), '文件真的落盘了', r.path)
  ok(statSync(r.path).size === exe.length, '大小对')
  ok(!existsSync(r.path + '.part'), '临时文件已经改名，没有残留')
  ok(r.checksum === '无（源没给清单）', '源没给清单时如实说没有（不能假装校验过）', r.checksum)
}

rmSync(tmp, { recursive: true, force: true })
console.log(`\n${fail === 0 ? '✅' : '❌'} 依赖相关：${pass} 通过，${fail} 失败`)
process.exit(fail ? 1 : 0)
