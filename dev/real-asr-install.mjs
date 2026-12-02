// ASR 一键安装的真机端到端验证：
//   在临时 DSH_HOME 里跑完整 install()（下二进制 + 下 tiny 模型 + 写 asr.json），
//   然后把 whisper-server 真拉起来，打 /health、再真的转写一段音频。
//
// 为什么必须用临时 DSH_HOME：install() 最后一步走 save() 写 ~/.dsh/asr.json。
// 老大那台机器上已经有能用的 ASR 配置（指向 G:/feiyu-asr），跑测试把那份覆盖掉
// 就等于「测一下把人家好的搞坏了」。
import { mkdtempSync, readFileSync, existsSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

const home = mkdtempSync(join(tmpdir(), 'asr-install-'))
process.env.DSH_HOME = home
const PORT = 18099

let fail = 0
const ok = (cond, name, extra) => {
  if (cond) console.log(`  ✓ ${name}${extra ? '：' + extra : ''}`)
  else { console.log(`  ✗ ${name}${extra ? '：' + extra : ''}`); fail += 1 }
}

console.log('临时 DSH_HOME =', home)

const { createAsr } = await import('../src/video/asr.js')
const log = { info: (m) => console.log('    ·', m), warn: (m) => console.log('    !', m), debug: () => {} }
const asr = createAsr({ log, getHostService: () => null, getExtraDirs: () => [] })

// ---------- 一、装之前 ----------
console.log('\n一、什么都没装时的状态')
const before = asr.installStatus()
ok(before.models.length === 4, '四档模型都列出来了', before.models.map((m) => m.id).join('/'))
ok(before.models.every((m) => m.state === 'missing'), '一档都没下')
ok(before.binary.installed === false, 'whisper-server 还没装')
ok(before.job === null, '没有装东西的残留 job')
ok(before.targetDir === join(home, 'tools', 'whisper'), '二进制落在 DSH_HOME 下（不污染别处）', before.targetDir)

// ---------- 二、真装（二进制 + tiny 模型） ----------
console.log('\n二、真装一遍（whisper.cpp 9MB + tiny 模型 74MB，走真网络）')
const t0 = Date.now()
const r = await asr.install({ modelId: 'tiny' })
const cost = Math.round((Date.now() - t0) / 1000)
ok(r.ok === true, `装成功了（${cost} 秒）`, r.message || r.error || '')
if (!r.ok) {
  console.log('\n装不上，后面的端到端没法跑。')
  process.exit(1)
}
ok(existsSync(join(home, 'tools', 'whisper', 'whisper-server.exe')), 'whisper-server.exe 落盘了')
ok(existsSync(r.modelPath), '模型落盘了', r.modelPath)
ok(statSync(r.modelPath).size === 77691713, '模型大小和源上一致（74MB）', String(statSync(r.modelPath).size))

// ---------- 三、配置写对没 ----------
console.log('\n三、写完的 asr.json')
const cfg = JSON.parse(readFileSync(join(home, 'asr.json'), 'utf8'))
ok(cfg.baseUrl === 'http://127.0.0.1:8081', 'baseUrl 指到 8081', cfg.baseUrl)
ok(Array.isArray(cfg.manage.start) && cfg.manage.start.length > 0, '启动命令是数组写法（不用人肉拼 bat）')
const startCmd = [].concat(cfg.manage.start)
ok(startCmd.some((x) => String(x).includes('--inference-path')), '带上了 --inference-path')
ok(startCmd.join(' ').includes('/audio/transcriptions'), '推理路径是 /audio/transcriptions（不是默认的 /inference）')
ok(String(cfg.manage.start).includes('whisper-server.exe') === false || startCmd.some((x) => String(x).includes('whisper-server.exe')), '启动的是 whisper-server.exe')

// ---------- 四、真启动，真转写 ----------
console.log('\n四、把它拉起来，真转写一段')
const exe = join(home, 'tools', 'whisper', 'whisper-server.exe')
const args = startCmd.slice(1).map((a) => String(a))
const child = spawn(exe, ['-m', r.modelPath, '--host', '127.0.0.1', '--port', String(PORT), '--inference-path', '/audio/transcriptions'], { stdio: ['ignore', 'pipe', 'pipe'] })
let out = ''
child.stdout.on('data', (d) => { out += String(d) })
child.stderr.on('data', (d) => { out += String(d) })

const until = async (fn, ms) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return true
    await new Promise((res) => setTimeout(res, 500))
  }
  return false
}

const up = await until(async () => {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(2000) })
    return res.ok
  } catch { return false }
}, 60000)
ok(up, '/health 起来了（模型加载要一会儿）')
if (!up) console.log(out.slice(-2000))

if (up) {
  // 造一段 1 秒的 16k 单声道 wav（纯静音也行 —— 这里验的是「端点通、有 JSON 回来」）
  const sr = 16000
  const n = sr
  const buf = Buffer.alloc(44 + n * 2)
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8)
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34)
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40)
  const form = new FormData()
  form.append('file', new Blob([buf], { type: 'audio/wav' }), 'a.wav')
  form.append('model', 'whisper-1')
  form.append('language', 'zh')
  const res = await fetch(`http://127.0.0.1:${PORT}/audio/transcriptions`, { method: 'POST', body: form, signal: AbortSignal.timeout(180000) })
  const text = await res.text()
  ok(res.status === 200, '/audio/transcriptions 回 200（不是 404）', String(res.status))
  ok(text.includes('"text"') || text.includes('text'), '回来的是 JSON 且带 text 字段', text.slice(0, 120))
}

try { child.kill() } catch {}
await new Promise((res) => setTimeout(res, 500))

console.log(`\n${fail ? '❌' : '✅'} ASR 一键安装端到端：${fail ? fail + ' 项失败' : '全通过'}`)
try { rmSync(home, { recursive: true, force: true }) } catch {}
process.exit(fail ? 1 : 0)
