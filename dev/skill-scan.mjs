// 从磁盘扫描技能（SKILL.md）并导入。
//
// 这条功能对应的用户场景很具体：他早就在别的机器 / 别的 profile 里攒了一堆
// 带 frontmatter 的 SKILL.md，插件却只让他「在面板上敲名字和正文」。
// 所以这里要验的三件事：
//   ① 认得出真技能（frontmatter 解析对、名字取对、body 不带开头的 ---）
//   ② 三种位置都扫得到（全局 / profile / 工作区），且不重复
//   ③ 扫描是只读的、有限度的（不写盘、不乱钻 node_modules）
//
// 跑：node dev/skill-scan.mjs

import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// 自己造一个假 HOME：scanSkills 扫的是 $DSH_HOME/skills 与 $DSH_HOME/profiles/*
const HOME = mkdtempSync(join(tmpdir(), 'wecom-scan-'))
process.env.DSH_HOME = HOME
const WS = join(HOME, 'workspace')

let pass = 0
let fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log('  ✅', name) }
  else { fail += 1; console.log('  ❌', name, extra ? `→ ${extra}` : '') }
}

function put(file, content) {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, content, 'utf8')
}

const SKILL = (name, desc) => `---
name: ${name}
description: ${desc}
whenToUse: 用户提起 ${name} 的时候。
---

# ${name}

正文第一段。
- 要点一
`

// ---------------------------------------------------------------- ①
console.log('\n① 认得出真技能')
put(join(HOME, 'skills', 'watch-video', 'SKILL.md'), SKILL('watch-video', '看视频'))
put(join(HOME, 'skills', 'pm-skills', 'SKILL.md'), SKILL('pm-skills', '产品经理'))
// 一个没有 frontmatter 的（有些技能就是纯 markdown）
put(join(HOME, 'skills', 'plain', 'SKILL.md'), '# 纯 markdown\n\n没有 frontmatter 的技能。\n')
// 一个空的（不该被扫出来）
put(join(HOME, 'skills', 'empty', 'SKILL.md'), '')
// 一个只有 frontmatter 没正文的（也不该被扫出来）
put(join(HOME, 'skills', 'nobody', 'SKILL.md'), '---\nname: nobody\ndescription: 空的\n---\n')

const scan = await import('../src/memory/skill-scan.js')
const found = scan.scanSkills({})
const byName = new Map(found.map((s) => [s.name, s]))

ok('扫出了全局技能', found.length >= 3, String(found.length))
ok('解析出名字', byName.has('watch-video'), JSON.stringify([...byName.keys()]))
ok('解析出 description', byName.get('watch-video')?.description === '看视频', byName.get('watch-video')?.description)
ok('解析出 whenToUse', byName.get('watch-video')?.whenToUse.includes('watch-video'), byName.get('watch-video')?.whenToUse)
ok('正文不带 frontmatter 的 ---', !byName.get('watch-video')?.text.startsWith('---'), byName.get('watch-video')?.text.slice(0, 20))
ok('正文是 markdown', byName.get('watch-video')?.text.includes('# watch-video'), byName.get('watch-video')?.text.slice(0, 40))
ok('没有 frontmatter 的也能认（名字取目录名）', byName.has('plain'), JSON.stringify([...byName.keys()]))
ok('空文件不出现', !byName.has('empty'))
ok('只有 frontmatter 的不出现', !byName.has('nobody'))
ok('带来源标记', found.every((s) => Boolean(s.source)), JSON.stringify(found.map((s) => s.source)))

// ---------------------------------------------------------------- ②
console.log('\n② 三种位置都扫得到')
put(join(HOME, 'profiles', 'web', 'skills', 'web-only', 'SKILL.md'), SKILL('web-only', '只在 web profile 里'))
put(join(WS, 'project-a', 'SKILL.md'), SKILL('project-a', '工作区里的'))
put(join(WS, 'sub', 'deep', 'SKILL.md'), SKILL('deep', '更深的'))
// 工作区里 node_modules 下的不该被扫到
put(join(WS, 'node_modules', 'junk', 'SKILL.md'), SKILL('junk', '不该出现'))

const found2 = scan.scanSkills({ workspace: WS })
const names2 = found2.map((s) => s.name)
ok('扫到 profile 里的', names2.includes('web-only'), JSON.stringify(names2))
ok('扫到工作区里的', names2.includes('project-a'), JSON.stringify(names2))
ok('扫到工作区深层的', names2.includes('deep'), JSON.stringify(names2))
ok('不进 node_modules', !names2.includes('junk'), JSON.stringify(names2))
ok('全局的也一起扫出来', names2.includes('watch-video'))
ok('同一份技能不会出现两次', new Set(found2.map((s) => s.file.toLowerCase())).size === found2.length, JSON.stringify(names2))

const globalOnly = scan.scanSkills({})
ok('不传 workspace 时不扫工作区', !globalOnly.some((s) => s.name === 'project-a'), JSON.stringify(globalOnly.map((s) => s.name)))

// ---------------------------------------------------------------- ③
console.log('\n③ 额外目录 + 已导入标记')
const extraDir = join(HOME, 'my-skills')
put(join(extraDir, 'extra-one', 'SKILL.md'), SKILL('extra-one', '手动指定的目录里'))
// 直接指向技能目录本身也行
put(join(HOME, 'single-skill', 'SKILL.md'), SKILL('single-skill', '直接指这一个'))

const withExtra = scan.scanSkills({ extraDirs: [extraDir, join(HOME, 'single-skill')] })
const names3 = withExtra.map((s) => s.name)
ok('额外目录能扫到', names3.includes('extra-one'), JSON.stringify(names3))
ok('直接指向一个技能目录也能认', names3.includes('single-skill'), JSON.stringify(names3))
ok('不存在的目录不会炸', scan.scanSkills({ extraDirs: [join(HOME, 'nope')] }).length >= 3)

const marked = scan.markExisting(withExtra, ['watch-video', 'EXTRA-ONE'])
const mv = new Map(marked.map((s) => [s.name, s]))
ok('已导入的标了 imported', mv.get('watch-video')?.imported === true)
ok('大小写不敏感地认已导入', mv.get('extra-one')?.imported === true, JSON.stringify(mv.get('extra-one')))
ok('没导入的标 false', mv.get('pm-skills')?.imported === false, JSON.stringify(mv.get('pm-skills')))

// ---------------------------------------------------------------- ④
console.log('\n④ 只读 + 有限度')
const before = readFileSync(join(HOME, 'skills', 'watch-video', 'SKILL.md'), 'utf8')
scan.scanSkills({ workspace: WS })
const after = readFileSync(join(HOME, 'skills', 'watch-video', 'SKILL.md'), 'utf8')
ok('扫描不改任何文件', before === after)
ok('扫描不在磁盘上留东西', !existsSync(join(HOME, 'skills', 'watch-video', 'index.json')))

const capped = scan.scanSkills({ max: 2 })
ok('max 能限条数', capped.length === 2, String(capped.length))

// 坏文件不拖垮整体
put(join(HOME, 'skills', 'broken', 'SKILL.md'), '\u0000\u0001 二进制垃圾')
const stillWorks = scan.scanSkills({})
ok('遇到坏文件也照常返回其他技能', stillWorks.some((s) => s.name === 'watch-video'))

console.log(`\n${fail === 0 ? '✅ 全部通过' : '❌ 有失败'}：${pass} 项通过，${fail} 项失败`)
process.exit(fail === 0 ? 0 : 1)
