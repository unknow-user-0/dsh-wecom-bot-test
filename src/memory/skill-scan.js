// 从磁盘扫描技能（SKILL.md）导入。
//
// 为什么需要：插件原来只有「手动输入名字 + 正文」这一个入口（skills.js 的
// importSkill），而真正的技能在 DSH 里是 `~/.dsh/skills/<name>/SKILL.md`
// 这种带 frontmatter 的文件。用户在自己机器上早就攒了一堆技能，
// 却要在面板上一条条抄进去 —— 这不是「麻烦」，是根本没人会这么干。
//
// 扫哪儿（按顺序，可叠加）：
//   ① ~/.dsh/skills/*/SKILL.md        全局技能（DSH 自己认的那份）
//   ② ~/.dsh/profiles/*/skills/*/SKILL.md  各 profile 私有的
//   ③ 工作区根下 **/SKILL.md          用户把技能放在项目里的情况（限深度，防扫疯）
//
// 只读不写：这个模块只负责「找出来 + 解析」，导入是 skills.js 的事。
// 扫描要限深度和数量：`~` 底下扫全盘会把整个磁盘拖死，而用户根本等不及。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, basename, dirname } from 'node:path'
import { HOME } from '../core/config.js'

/** 最多认多少个，防一次刷出几千条 */
const MAX_FOUND = 200
/** 工作区递归深度（SKILL.md 一般不会埋在五层以下） */
const MAX_DEPTH = 5
/** 递归时跳过的目录名 —— 这些里面就算有 SKILL.md 也不是用户想要的那份 */
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'target', 'vendor',
  '.venv', 'venv', '__pycache__', '.next', '.cache', 'coverage',
])

/**
 * 解析 SKILL.md：YAML frontmatter + 正文。
 *
 * 不引 yaml 库：frontmatter 就 name / description / whenToUse 三四个平铺字段，
 * 为了这点东西加一个依赖，装到别人机器上又是一处「装不上」的风险。
 * 只认 `key: value` 单行，value 两头的引号剥掉；多行的块标量（| 和 >）拼进正文。
 */
export function parseSkillFile(file) {
  let raw = ''
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  if (!raw.trim()) return null

  let meta = {}
  let body = raw
  const m = raw.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (m) {
    body = raw.slice(m[0].length)
    let lastKey = ''
    for (const line of m[1].split(/\r?\n/)) {
      if (!line.trim()) continue
      const kv = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/)
      if (!kv) {
        // 块标量续行（description: | 之后的缩进行）
        if (lastKey && /^\s+/.test(line)) meta[lastKey] = `${meta[lastKey] || ''}\n${line.trim()}`
        continue
      }
      lastKey = kv[1]
      let v = kv[2].trim()
      if (v === '|' || v === '>' || v === '|-') { meta[lastKey] = ''; continue }
      if (/^["'].*["']$/.test(v)) v = v.slice(1, -1)
      meta[lastKey] = v
    }
  }

  // 名字：frontmatter 优先，其次目录名（DSH 的约定就是目录名 = 技能名）
  const name = String(meta.name || basename(dirname(file)) || '').trim()
  if (!name) return null
  const text = body.trim()
  if (!text) return null

  return {
    name,
    text,
    description: String(meta.description || '').trim(),
    whenToUse: String(meta.whenToUse || meta.when_to_use || '').trim(),
    file,
    dir: dirname(file),
    bytes: raw.length,
  }
}

/** 扫一个目录下的一层子目录里的 SKILL.md（`<dir>/<name>/SKILL.md`） */
function scanOneLevel(root, out, seen, source) {
  try {
    if (!existsSync(root)) return
    for (const name of readdirSync(root)) {
      const f = join(root, name, 'SKILL.md')
      if (existsSync(f)) push(f, out, seen, source)
    }
  } catch {}
}

function push(file, out, seen, source) {
  if (out.length >= MAX_FOUND) return
  // 同一份技能可能既是全局又是 profile 里的（同一个真实路径），去重按绝对路径
  const key = file.replace(/\\/g, '/').toLowerCase()
  if (seen.has(key)) return
  seen.add(key)
  const parsed = parseSkillFile(file)
  if (!parsed) return
  out.push({ ...parsed, source })
}

/** 递归找工作区里的 SKILL.md（限深度、跳过大目录） */
function scanDeep(root, out, seen, source, depth = 0) {
  if (depth > MAX_DEPTH || out.length >= MAX_FOUND) return
  let names = []
  try { names = readdirSync(root) } catch { return }
  for (const name of names) {
    if (SKIP_DIRS.has(name)) continue
    const full = join(root, name)
    let st
    try { st = statSync(full) } catch { continue }
    if (st.isDirectory()) {
      const f = join(full, 'SKILL.md')
      if (existsSync(f)) push(f, out, seen, source)
      scanDeep(full, out, seen, source, depth + 1)
    } else if (name === 'SKILL.md') {
      push(full, out, seen, source)
    }
  }
}

/**
 * 扫描所有能找到的技能。
 *
 * @param {object} o
 * @param {string} [o.workspace] 工作区根（用户把技能放项目里时才有东西）
 * @param {string[]} [o.extraDirs] 额外的目录（面板上让用户自己加一个）
 * @param {number} [o.max] 最多返回多少
 */
export function scanSkills(o = {}) {
  const out = []
  const seen = new Set()
  const max = Math.max(1, Math.min(MAX_FOUND, Number(o.max) || MAX_FOUND))

  // ① 全局：~/.dsh/skills/<name>/SKILL.md
  scanOneLevel(join(HOME, 'skills'), out, seen, '全局技能')

  // ② 各 profile：~/.dsh/profiles/<p>/skills/<name>/SKILL.md
  try {
    const profs = join(HOME, 'profiles')
    if (existsSync(profs)) {
      for (const p of readdirSync(profs)) {
        scanOneLevel(join(profs, p, 'skills'), out, seen, `profile ${p}`)
      }
    }
  } catch {}

  // ③ 工作区：递归找，限深度
  if (o.workspace) scanDeep(o.workspace, out, seen, '工作区')

  // ④ 用户额外加的目录
  for (const dir of o.extraDirs || []) {
    const d = String(dir || '').trim()
    if (!d || !existsSync(d)) continue
    // 直接指向某个技能目录（里面有 SKILL.md）也算
    if (existsSync(join(d, 'SKILL.md'))) push(join(d, 'SKILL.md'), out, seen, '手动添加')
    else {
      scanOneLevel(d, out, seen, '手动添加')
      scanDeep(d, out, seen, '手动添加')
    }
  }

  return out.slice(0, max)
}

/**
 * 这次扫到的技能里，哪些已经在库里的（按名字对）。
 * 面板要用它把已导入的标出来，不然用户会重复导入一堆同名的。
 */
export function markExisting(found, existingNames) {
  const set = new Set((existingNames || []).map((n) => String(n || '').trim().toLowerCase()))
  return found.map((s) => ({ ...s, imported: set.has(s.name.trim().toLowerCase()) }))
}
