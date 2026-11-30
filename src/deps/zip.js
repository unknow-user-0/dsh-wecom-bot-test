// 从 zip 里「只取需要的那个文件」，不整包下载。
//
// 为什么要自己写这段：ffmpeg 的 Windows 发行包是 114~206 MB 的 zip，里面 48 个文件，
// 真正要用的只有 `bin/ffmpeg.exe` 和 `bin/ffprobe.exe`（合计约 74 MB 压缩体积）。
// 把整个 zip 拉下来再解压，等于为了两个文件多花 40 MB 流量和多等一倍时间；
// 而且用户点一次「下载」等十几分钟，中途任何抖动都要重来。
//
// 做法是标准 zip 的随机访问：先取尾部 128 KB 拿 EOCD（中央目录索引）→
// 再取中央目录（几 KB）拿到目标文件的 Local Header 偏移 → 从偏移处读 30 字节
// 头算出数据起点 → 只 Range 下载那一段 → inflateRaw 解压。
//
// 校验不用外部哈希文件：zip 的中央目录自带 **CRC-32 和原始大小**，
// 解压后对一遍就知道字节是否完整。ffmpeg 的 Windows 包本来也没有官方 sha256
// （gyan 只给整包哈希，我们没下整包，用不上），CRC-32 + 「能不能跑起来」是
// 这条路上唯一真正可用的验货方式。
//
// ⚠ 别把这里做成通用的解压库：只认 stored(0) 和 deflate(8) 两种方法，
//   只读不写，不支持加密、不支持 zip64（ffmpeg 发行包远没到 4 GB）。

import { inflateRawSync } from 'node:zlib'

/** zip 结构里用到的固定签名 */
const SIG_EOCD = 0x06054b50
const SIG_CENTRAL = 0x02014b50
const SIG_LOCAL = 0x04034b50

/**
 * CRC-32（IEEE 802.3，zip 用的那个）。
 *
 * Node 22.2+ 自带 `zlib.crc32`，但插件 engines 写的是 >=22.13，
 * 别人的机器上未必真的是新版本 —— 自己算一份，几十行，永不踩版本差异。
 * 表是懒加载的：这段代码只在「下载 zip 内文件」时才会跑到。
 */
let CRC_TABLE = null
function crcTable() {
  if (CRC_TABLE) return CRC_TABLE
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c
  }
  CRC_TABLE = t
  return t
}

/** 算 CRC-32，返回无符号 32 位整数 */
export function crc32(buf) {
  const t = crcTable()
  let c = -1
  for (let i = 0; i < buf.length; i += 1) c = t[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

/**
 * 从尾部缓冲里找 EOCD。
 *
 * 不能假设 EOCD 在最后 22 字节：zip 允许尾部跟一段注释（最长 65535）。
 * 所以从后往前扫签名。只认最后 128 KB —— 再长的注释就不是发行包了。
 *
 * @param {Buffer} tail 文件尾部的字节
 * @param {number} tailStart tail 第一个字节在文件里的绝对偏移
 * @param {number} fileSize 整个文件多大
 * @returns {{entries:number, cdSize:number, cdOffset:number}|null}
 */
export function findEocd(tail, tailStart, fileSize) {
  for (let i = tail.length - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) !== SIG_EOCD) continue
    const entries = tail.readUInt16LE(i + 10)
    const cdSize = tail.readUInt32LE(i + 12)
    const cdOffset = tail.readUInt32LE(i + 16)
    // 交叉验证：中央目录必须落在文件内，且大小合理。
    // 光靠签名会误中「数据里恰好有这几个字节」，加一道算术关就基本不会了。
    if (cdOffset + cdSize > fileSize) continue
    if (cdSize <= 0 || cdSize > 64 * 1024 * 1024) continue
    if (entries <= 0 || entries > 100000) continue
    return { entries, cdSize, cdOffset }
  }
  return null
}

/**
 * 解析中央目录，返回「文件名 → 条目信息」。
 *
 * @param {Buffer} buf 从 cdOffset 开始、覆盖 cdSize 字节的缓冲
 * @returns {Map<string, {name:string, method:number, crc:number, compSize:number, size:number, localHeaderOffset:number}>}
 */
export function parseCentralDirectory(buf) {
  const out = new Map()
  let p = 0
  while (p + 46 <= buf.length) {
    if (buf.readUInt32LE(p) !== SIG_CENTRAL) break
    const method = buf.readUInt16LE(p + 10)
    const crc = buf.readUInt32LE(p + 16)
    const compSize = buf.readUInt32LE(p + 20)
    const size = buf.readUInt32LE(p + 24)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localHeaderOffset = buf.readUInt32LE(p + 42)
    if (p + 46 + nameLen > buf.length) break
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
    out.set(name, { name, method, crc, compSize, size, localHeaderOffset })
    p += 46 + nameLen + extraLen + commentLen
  }
  return out
}

/**
 * 在中央目录里挑出「/bin/<文件名>」这一条。
 *
 * 发行包的顶层目录名会随版本变（`ffmpeg-9.1-essentials_build` / `ffmpeg-master-latest-win64-gpl`），
 * 所以不能拼死路径，只能按后缀找。多层匹配时优先层数最少的，避免误取 debug/bin 之类的副本。
 *
 * @param {Map} entries parseCentralDirectory 的结果
 * @param {string[]} wanted 例如 ['ffmpeg.exe', 'ffprobe.exe']
 */
export function pickBinaries(entries, wanted) {
  const out = []
  for (const file of wanted) {
    const suffix = `/bin/${file}`
    let best = null
    let bestDepth = Infinity
    for (const entry of entries.values()) {
      if (!entry.name.endsWith(suffix)) continue
      const depth = entry.name.split('/').length
      if (depth < bestDepth) { best = entry; bestDepth = depth }
    }
    if (best) out.push(best)
  }
  return out
}

/**
 * 读 Local Header，算出真实数据从哪开始。
 *
 * 为什么要多读一次：中央目录里只有「压缩数据在哪一段的偏移指过来」，
 * 真正的数据前面还有一段 Local Header（30 字节 + 文件名 + extra），
 * extra 长度随压缩实现变化，**不能假设是 0**。差一个字节，解压就全错。
 *
 * @returns {{dataStart:number, compSize:number}}
 */
export function readLocalHeader(buf, entry) {
  if (buf.readUInt32LE(0) !== SIG_LOCAL) throw new Error('zip 本地头不对（文件可能变了）')
  const nameLen = buf.readUInt16LE(26)
  const extraLen = buf.readUInt16LE(28)
  return { dataStart: entry.localHeaderOffset + 30 + nameLen + extraLen, compSize: entry.compSize }
}

/**
 * 把一段压缩数据还原成文件内容，并做完整性校验。
 *
 * 两道关：
 *   1. 解压后长度必须等于中央目录声明的原始大小（挡截断）
 *   2. CRC-32 必须对得上（挡篡改和静默损坏）
 *
 * 这两条是 zip 内建的，比「看 HTTP 状态码 200」可靠得多 ——
 * 传输层不会告诉你「中间断了但前 70 MB 是对的」。
 *
 * @param {Buffer} raw 压缩数据
 * @param {{method:number, crc:number, size:number}} entry
 * @returns {Buffer}
 */
export function inflateEntry(raw, entry) {
  let data
  if (entry.method === 0) {
    data = raw
  } else if (entry.method === 8) {
    try {
      data = inflateRawSync(raw)
    } catch (error) {
      throw new Error(`压缩数据解不开（下到一半断了？）：${error.message}`)
    }
  } else {
    throw new Error(`这个 zip 用了不认识的压缩方式（method=${entry.method}）`)
  }
  if (data.length !== entry.size) {
    throw new Error(`解压后大小不对：应该是 ${entry.size} 字节，实际 ${data.length}（下载不完整）`)
  }
  const sum = crc32(data)
  if (sum !== entry.crc) {
    throw new Error(`校验码不对（CRC-32 ${sum.toString(16)} ≠ ${entry.crc.toString(16)}），文件损坏`)
  }
  return data
}
