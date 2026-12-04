// 本机文件：路径护栏 + 读写小工具
//
// 为什么这一层必须自己写（不是「顺手加个判断」）：
//
//   1. DSH 的沙箱**只管写、不管读**。@deepseek-ai/dsh-fs-sandbox 的说明原文是
//      「限制模型对文件的写入、编辑、打补丁、删除与移动，同时保留本地文件系统的读取行为」。
//      也就是说，把 tool-fs 挂给管理员之后，读/看图这条路是**完全不设防**的 ——
//      模型能读 ~/.dsh/.credentials.yaml 里的 API key。老大要的「默认限制」
//      只能由我们自己在这一层做，指望沙箱是不成立的。
//
//   2. 护栏必须在**工具执行时**算，不能在挂载时算。目录表可能刚被面板改过，
//      挂载时算好的那份是旧的 —— 用户刚加了个目录，机器人却还说不让进。
//
//   3. 'all' 档不是「关掉护栏」，而是「根目录换成盘符根」。代码路径只有一条，
//      少一条分支就少一次「这个档位忘了校验」的机会。

import { platform } from 'node:process'
import { resolve, sep, extname, basename } from 'node:path'
import { statSync, realpathSync, readFileSync, readdirSync } from 'node:fs'
import { normalizeRoots, isOwner } from '../core/config.js'

const WIN = platform === 'win32'

// 'all' 档的根 = 这台电脑上真实存在的所有盘符根。
//
// 为什么不能写死一个 'C:\'（0.2.4 就是这么写的，线上事故）：
//   1. 用户的数据经常根本不在 C 盘 —— 写死 C 盘等于「全盘」只放开了系统盘；
//   2. 更糟的是 inside() 里拼前缀时把 'C:\' 又补了一个分隔符，变成 'C:\\'，
//      结果连 C 盘自己的子目录都全被拒 —— 全盘档 = 一个文件都碰不了。
// 盘符列表不缓存太久：插上 U 盘、挂载网络盘之后应该很快能认到。
let allRootsCache = { at: 0, roots: [] }
const ALL_ROOTS_TTL_MS = 30 * 1000

function allRoots() {
  if (!WIN) return ['/']
  const now = Date.now()
  if (now - allRootsCache.at < ALL_ROOTS_TTL_MS && allRootsCache.roots.length) return allRootsCache.roots
  const roots = []
  for (let c = 'A'.charCodeAt(0); c <= 'Z'.charCodeAt(0); c++) {
    const root = `${String.fromCharCode(c)}:\\`
    try {
      // 只认「盘在不在」，不看能不能读：有的盘（光驱空仓、BitLocker 锁着）会拒绝列目录，但它仍然是盘。
      if (statSync(root).isDirectory()) roots.push(root)
    } catch {
      // 不存在的盘符走这里，正常。
    }
  }
  // 一个都没认到也要给个兜底，否则全盘档会退化成「谁也用不了」，比报错更难查。
  if (!roots.length) roots.push('C:\\')
  allRootsCache = { at: now, roots }
  return roots
}

/** 文本文件一次最多读这么多；更大的不整份读（读进来也是把上下文撑爆）。 */
export const MAX_TEXT_BYTES = 2_000_000

/** 列目录一次最多这么多条。 */
export const MAX_LIST = 500

/**
 * 内核认的图片格式。
 *
 * 抄的是 @deepseek-ai/dsh-attachment-local 的 imageLimits.mediaTypes，那边是写死的四个值。
 * 这里**故意是数组不是 Set** —— 调用方会写成 `.includes()`，而 Set 上那个方法叫 `.has()`，
 * 写错了是 TypeError，被外层 catch 吞掉之后表现成「图又变 [图片]」，极难查。
 */
export const KERNEL_IMAGE_MIMES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

const TEXT_EXT = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx',
  '.py', '.rb', '.php', '.go', '.rs', '.java', '.kt', '.swift', '.c', '.h', '.cpp', '.hpp',
  '.cs', '.lua', '.pl', '.sh', '.bash', '.zsh', '.bat', '.cmd', '.ps1', '.psm1',
  '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf', '.config', '.properties', '.env',
  '.html', '.htm', '.css', '.scss', '.less', '.vue', '.svelte', '.xml', '.svg',
  '.sql', '.csv', '.tsv', '.log', '.diff', '.patch', '.gradle', '.dockerfile', '.makefile',
  '.gitignore', '.gitattributes', '.editorconfig', '.npmrc', '.nvmrc',
])

const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.avif': 'image/avif',
}

/** 谁能用：owner | ownerAdmin | all（群聊永远不给，见 canUseLocal） */
function accessOf(cfg) {
  const v = cfg?.features?.localFileAccess
  return v === 'owner' || v === 'all' ? v : 'ownerAdmin'
}

/** 能碰哪儿：roots | all */
function scopeOf(cfg) {
  return cfg?.features?.localFileScope === 'all' ? 'all' : 'roots'
}

/**
 * 这个人（这一档）现在能不能用本机文件能力。
 *
 * 为什么放在这一层而不是只靠挂载：工具挂上了就代表「能用」，可 owner 档的 preset
 * 自带完整 tool-fs（不受这里的目录护栏约束，那是主人的全盘能力）。所以
 * localTools 的挂载判断和这里的判定必须是同一个函数，不然两边会走岔 ——
 * 以前就有过「面板上关了，管理员还能发文件」这种分叉。
 *
 * @param {object} cfg
 * @param {'owner'|'admin'|'social'} level 会话档位（见 src/chat/hub.js 的 levelFor）
 * @param {'dm'|'group'} kind 会话类型
 */
export function canUseLocal(cfg, level, kind = 'dm') {
  // 群聊永远不给：一个群成员不该能读主人电脑上的文件。这不是配置项 ——
  // 「所有人」说的是所有私聊对象，不是「所有场合」。这条放在最前面：
  // 主人这一档也一样，群不是主人的场合。
  if (kind !== 'dm') return false
  if (level === 'owner') return true // 主人永远能用：preset 里本来就有完整 tool-fs
  if (level === 'admin') {
    const access = accessOf(cfg)
    return access === 'ownerAdmin' || access === 'all'
  }
  return accessOf(cfg) === 'all'
}

/** 这一档实际允许的根目录列表。roots 档取目录表，all 档换成盘符根。 */
export function rootsOf(cfg) {
  if (scopeOf(cfg) === 'all') return allRoots()
  return normalizeRoots(cfg?.localFileRoots)
}

/**
 * 面板/工具用来判断「现在到底能不能碰本机文件」。
 *
 * 注意 allowed 只说明「目录这一层通不通」，不说明「这个人能不能用」——
 * 后者看 localFileAccess（见 canUseLocal）。两个维度分开，面板才能分别画。
 *
 * canWrite 现在恒为 false：这一轮只做读/看/发，写和改还没做。
 * 留着这个字段是为了让面板现在就能按它画，不用等第二阶段再改接口。
 */
export function localFsState(cfg) {
  const access = accessOf(cfg)
  const scope = scopeOf(cfg)
  const roots = rootsOf(cfg)
  return {
    access,
    scope,
    roots,
    // 目录这一层通不通：全盘永远通；指定目录要有目录表
    allowed: scope === 'all' || roots.length > 0,
    canWrite: false,
  }
}

/**
 * 会话档位：和 host.toolsFor / chat/hub.js 的 levelFor 是同一套划分。
 *
 * @param {object} cfg
 * @param {object} chat
 * @returns {'owner'|'admin'|'social'}
 */
export function levelOf(cfg, chat) {
  if (!chat) return 'social'
  if (isOwner(cfg, chat.userId)) return 'owner'
  return chat.isAdmin ? 'admin' : 'social'
}

/**
 * 这个会话现在能不能用本机文件。返回空串 = 能用，否则是给人看的原因。
 *
 * 两层判定放在一起：
 *   canUseLocal —— 「这个人这一档有没有资格」（features.localFileAccess）
 *   localFsState —— 「资格有了，目录这一层通不通」（features.localFileScope + 目录表）
 * 以前只判后者，于是「访问权限」和「目录范围」被搅成一个开关，面板上也就裂成了两张卡。
 */
export function localBlockedMessage(cfg, chat) {
  const level = levelOf(cfg, chat)
  if (!canUseLocal(cfg, level, chat?.kind || 'dm')) {
    const who = cfg.features?.localFileAccess === 'owner' ? '只有主人的私聊' : '主人和管理员'
    return `主人把本机文件能力限成「${who}能用」了，你这个会话用不了。`
  }
  // 主人不受目录限制：owner preset 本来就有完整的 tool-fs，
  // 再拿目录表去卡他只会出现「主人明明有文件工具却发不出去」这种怪事。
  if (level === 'owner') return ''
  if (!localFsState(cfg).roots.length) {
    return '还没允许任何目录。让主人在面板「功能 → 本地文件」里加一个目录。'
  }
  return ''
}

/**
 * 给护栏层用的配置：主人当成「全盘」。
 *
 * 为什么不写 `if (owner) return readAnything()`：那条分支等于把护栏复制一遍，
 * 以后加规则要改两处，迟早走岔。这一层的设计本来就是「all 档 = 根目录换成盘符根」，
 * 把主人的 cfg 换成 all 档，护栏还是同一份代码、同一条路径，只是范围不同 ——
 * 这样主人能碰全盘，但它依然是过了护栏的结果。
 */
export function cfgForLocalLevel(cfg, level) {
  if (level !== 'owner') return cfg
  return { ...cfg, features: { ...cfg.features, localFileScope: 'all' } }
}

/** 去掉结尾的分隔符（根目录保留那一个，'C:\' 去掉就成 'C:' 了，语义全变）。 */
function trimSlash(p) {
  if (!p) return p
  if (p.length <= (WIN ? 3 : 1)) return p
  let out = p
  while (out.length > (WIN ? 3 : 1) && (out.endsWith(sep) || out.endsWith('/'))) out = out.slice(0, -1)
  return out
}

/**
 * full 是不是在 root 里面（含 root 本身）。
 *
 * Windows 上大小写不敏感 —— 用户填 C:\Users 而系统给 c:\users 是常事，
 * 按大小写敏感比会把人挡在外面，而且报错信息看起来毫无道理。
 */
/**
 * 路径在不在某个根下面。
 *
 * 坑在「根本身就是分隔符结尾」这件事上：Windows 的盘符根 'C:\' 已经带了分隔符，
 * 再拼一次 sep 就成了 'C:\\'，于是 'C:\Users' 不以 'C:\\' 开头，全盘档全线拒绝。
 * 所以这里按「根的尾巴上有没有分隔符」决定要不要补，而不是无条件补。
 */
function inside(root, full) {
  const r = trimSlash(root)
  const f = trimSlash(full)
  if (!r || !f) return false
  const same = WIN ? f.toLowerCase() === r.toLowerCase() : f === r
  if (same) return true
  const sepNeeded = (p) => !(p.endsWith(sep) || p.endsWith('/'))
  const head = WIN ? r.toLowerCase() + (sepNeeded(r) ? sep : '') : r + (sepNeeded(r) ? '/' : '')
  return WIN ? f.toLowerCase().startsWith(head) : f.startsWith(head)
}

/**
 * 把一个用户/模型给的路径解析成绝对路径，并确认它落在允许的目录里。
 *
 * @returns {{ok:true, path:string, scope:string, roots:string[]} | {ok:false, message:string}}
 */
export function resolveInRoots(cfg, input) {
  const scope = scopeOf(cfg)
  const roots = rootsOf(cfg)
  if (!roots.length) {
    return { ok: false, message: '还没允许任何目录。让主人在面板「功能 → 本地文件」里加一个目录。' }
  }
  const raw = String(input ?? '').trim().replace(/^["']|["']$/g, '')
  if (!raw) return { ok: false, message: '没给路径。' }

  let full = ''
  try { full = resolve(raw) } catch { return { ok: false, message: `这个路径看不懂：${raw}` } }

  if (!roots.some((root) => inside(root, full))) {
    return {
      ok: false,
      message: `这个路径不在允许的目录里：${full}\n能去的地方：\n${roots.join('\n')}`,
    }
  }

  // 符号链接这一关必须过：允许的目录里放一个指向 C:\Windows 的快捷方式，
  // 只比字符串的话它算「在目录里」，一跟进去就出了圈。
  // 解不开（文件还不存在 / 没权限）就用原路径 —— 写文件时目标本来就可能不存在，
  // 而且这时候也没有链接可跟，用原路径是安全的。
  let real = full
  try { real = realpathSync(full) } catch { real = full }
  if (real !== full && !roots.some((root) => inside(root, real))) {
    return {
      ok: false,
      message: `这个路径是个链接，跟进去会到允许范围之外：${real}`,
    }
  }
  return { ok: true, path: full, scope, roots }
}

/** 按扩展名判断像不像文本。判不出来就当不是（宁可让人用别的工具，也不要读出一堆乱码）。 */
export function isTextPath(p) {
  const ext = extname(String(p || '')).toLowerCase()
  if (TEXT_EXT.has(ext)) return true
  // 没有扩展名的常见文本文件（Makefile / Dockerfile / LICENSE 之类）
  const name = basename(String(p || '')).toLowerCase()
  return !ext && /^(makefile|dockerfile|license|readme|changelog|authors|notice|procfile)$/.test(name)
}

export function isImagePath(p) {
  return Boolean(IMAGE_MIME[extname(String(p || '')).toLowerCase()])
}

/** 按扩展名猜 MIME；认不出来返回空串（不猜默认值，猜错了是静默错）。 */
export function sniffImageMime(p) {
  return IMAGE_MIME[extname(String(p || '')).toLowerCase()] || ''
}

/**
 * 校验 + 取 stat。resolveInRoots 过了之后才有意义。
 * @returns {{ok:true, path, stat, isDir, isFile, isImage, isText, size} | {ok:false, message}}
 */
export function statLocal(cfg, input) {
  const r = resolveInRoots(cfg, input)
  if (!r.ok) return r
  let st = null
  try { st = statSync(r.path) } catch (error) {
    if (error.code === 'ENOENT') return { ok: false, message: `没有这个文件或目录：${r.path}` }
    if (error.code === 'EACCES' || error.code === 'EPERM') return { ok: false, message: `这个路径读不到（权限不够）：${r.path}` }
    return { ok: false, message: `看不了这个路径：${error.message}` }
  }
  return {
    ok: true,
    path: r.path,
    stat: st,
    isDir: st.isDirectory(),
    isFile: st.isFile(),
    isImage: st.isFile() && isImagePath(r.path),
    isText: st.isFile() && isTextPath(r.path),
    size: st.size,
  }
}

/** 读文本。超限、不是文本、读失败都给一句人话，不抛。 */
export function readLocalText(cfg, input, { maxBytes = MAX_TEXT_BYTES } = {}) {
  const s = statLocal(cfg, input)
  if (!s.ok) return s
  if (s.isDir) return { ok: false, message: `这是个目录，不是文件：${s.path}` }
  if (s.size > maxBytes) {
    return {
      ok: false,
      message: `这个文件 ${(s.size / 1024).toFixed(0)} KB，超过一次能读的上限 ${(maxBytes / 1024).toFixed(0)} KB。要看就让它先分块（比如只读前 N 行）。`,
    }
  }
  if (!s.isText) {
    const ext = extname(s.path).toLowerCase() || '（没有扩展名）'
    return { ok: false, message: `这个文件看着不是文本（${ext}）。要看图用看图那个工具，要发出去用发文件那个工具。` }
  }
  try {
    return { ok: true, path: s.path, text: readFileSync(s.path, 'utf8'), size: s.size }
  } catch (error) {
    return { ok: false, message: `读不了这个文件：${error.message}` }
  }
}

/** 列目录。不递归 —— 递归在陌生目录上能把一次工具调用变成几十秒。 */
export function listLocalDir(cfg, input, { limit = MAX_LIST } = {}) {
  const s = statLocal(cfg, input)
  if (!s.ok) return s
  if (!s.isDir) return { ok: false, message: `这是个文件，不是目录：${s.path}` }
  let names = []
  try { names = readdirSync(s.path) } catch (error) {
    return { ok: false, message: `列不了这个目录：${error.message}` }
  }
  const entries = []
  for (const name of names) {
    if (entries.length >= limit) break
    const full = resolve(s.path, name)
    let st = null
    try { st = statSync(full) } catch { continue }
    entries.push({
      name,
      dir: st.isDirectory(),
      size: st.isDirectory() ? 0 : st.size,
    })
  }
  entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1))
  return {
    ok: true,
    path: s.path,
    entries,
    truncated: names.length > entries.length,
    total: names.length,
  }
}

/** 给面板显示用：这个目录现在到底在不在。 */
export function describeRoot(root) {
  try {
    const st = statSync(root)
    return { path: root, exists: true, isDir: st.isDirectory() }
  } catch (error) {
    return { path: root, exists: false, isDir: false, code: error.code || '' }
  }
}
