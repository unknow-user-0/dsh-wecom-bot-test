// 面板渲染快照：把每个标签页真的渲染一遍，输出 HTML 看长相
//
// 为什么不用真 React：插件网页半边跑在 DSH 的模块加载器里，本地没装 react。
// 用 dev/mini-react.mjs 的极小 hooks 引擎跑一遍，能抓到：
//   - 组件里的运行时错误（空数据下点 undefined、写错变量名）
//   - 排版有没有明显塌掉
//   - 切换标签页有没有炸
//
// 跑法：node dev/render-pages.mjs [输出目录]

import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { React as MiniReact, createMiniReact, toHtml, findByText } from './mini-react.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = process.argv[2] || join(HERE, '..', '.snap')

const now = Date.now()
const STATE = {
  ok: true, version: '0.1.0', enabled: true, connected: true, kicked: false,
  connState: { connected: true, kicked: false, reason: '' },
  ready: true, setupDone: true, guideDone: true, accessMode: 'whitelist', admins: 1,
  // 视频浏览自检：故意给「没装 yt-dlp」，让安装说明这条分支也被渲染测试覆盖
  video: { state: 'ok', ytdlp: { ok: false, path: '', set: false, reason: '没找到 yt-dlp' } },
  localFiles: { access: 'ownerAdmin', scope: 'roots', roots: ['C:\\Users\\Haha\\Documents', 'D:\\不存在的盘\\资料'], allowed: true, canWrite: false },
  localRoots: [
    { path: 'C:\\Users\\Haha\\Documents', exists: true, isDir: true },
    { path: 'D:\\不存在的盘\\资料', exists: false, isDir: false, code: 'ENOENT' },
  ],
  vault: 'host', dataDir: 'C:\\Users\\Haha\\.dsh\\plugins-data\\wecom-bot',
}
const SERVICES = [
  { id: 'msg', name: '消息', desc: '收发消息、读群历史' },
  { id: 'mail', name: '邮件', desc: '收发邮件、上传附件' },
  { id: 'doc', name: '文档', desc: '微文档、表格' },
  { id: 'todo', name: '待办', desc: '待办清单' },
  { id: 'schedule', name: '日程', desc: '日程与空闲' },
  { id: 'meeting', name: '会议', desc: '会议与转写' },
  { id: 'disk', name: '微盘', desc: '上传下载文件' },
  { id: 'contact', name: '通讯录', desc: '搜索成员' },
]
const CONFIG = {
  enabled: true, longTasks: true, setupDone: true, guideDone: true,
  // 故意让「配的名牌」和「群里学到的」不一致：企微后台改过名就是这个状态，
  // 面板必须把两个名字都摊出来并提示以哪个为准，否则用户看着旧名字不知道改哪边。
  botName: '海棠', observedBotName: '海棠花', botId: 'aibFAKEAAAAAAAAAAAAAAAAAAAAAAAA',
  accessMode: 'whitelist',
  admins: [{ userid: 'woFAKEAAAA1111BBBB2222CCCC3333', name: '老大', role: 'owner', addedAt: now - 86400e3, quotaTokens: 0, mcp: { msg: true, mail: false, doc: true, todo: false, schedule: false, meeting: false, disk: true, contact: false } }],
  allow: { users: ['woFAKEAAAA1111BBBB2222CCCC3333', 'zhangsan'], groups: ['wrABC123'] },
  autoRegister: false,
  workspaceDir: 'C:\\Users\\Haha\\WeComBot\\chats',
  merge: { enabled: true, waitSec: 2.5, maxSec: 8, groupWaitSec: 5, groupMaxSec: 15, placeholderOn: true, placeholder: 'emmm...' },
  longTasks: false,
  features: { browser: 'admin', memory: true, localFileAccess: 'ownerAdmin', localFileScope: 'roots' },
  // 一个真存在的目录 + 一个故意不存在的：面板要把「这个目录现在不在了」渲染出来，
  // 那条红字是用户唯一能自己发现「配了却不生效」的地方，不能只靠肉眼猜。
  localFileRoots: ['C:\\Users\\Haha\\Documents', 'D:\\不存在的盘\\资料'],
  quota: { enabled: true, unit: 'million', globalDailyTokens: 50_000_000, perChatDailyTokens: 5_000_000, adminsUnlimited: true, burstPerMinute: 30 },
  model: { provider: '', model: '', reasoningEffort: 'low' },
  persona: { current: 'default' },
  mood: { halfLifeHours: 72 },
  speakUp: { enabled: false, idleMinutes: 120, minIntervalMinutes: 90, maxIntervalMinutes: 240, maxPerDay: 4, awakeFrom: 8, awakeTo: 23, nudge: true },
  imageGen: { enabled: false, provider: 'openai', baseUrl: '', model: '', size: '1024x1024', stylePrompt: '', apiKey: '', custom: { method: 'POST', url: '', bodyType: 'json', responsePath: '', params: [] } },
  history: { enabled: true },
  // 定时模式的「几点整理」框用的是这套值。默认模式是 flexible（没有这个框），
  // 测试里会先点一下「定时（固定时间点）」把它切出来。
  memory: { autoDistill: true, mode: 'flexible', distillTimes: ['16:00'], flexIdleSec: 60, flexMinGapSec: 300 },
}
const ROUTES = {
  '/state': STATE,
  '/config': { ok: true, config: CONFIG, services: SERVICES },
  '/quota': { ok: true, usage: { date: '2026-11-16', global: 1_234_567, chats: { 'dm:wofL_…': 800_000, 'group:wrABC123': 434_567 } } },
  // 预回复图状态：故意给一张「动图但不用压」的，让功能页把「发出去长什么样」
  // 和「企微里要手动点开才动」这两行都渲染出来。以前没有这个桩，
  // 功能页一直走「没选图」的分支，新加的提示等于没被测试覆盖过。
  '/placeholder/state': { ok: true, image: 'C:\\\\Users\\\\Haha\\\\.dsh\\\\plugins-data\\\\wecom-bot\\\\placeholder.gif', bytes: 227_825, hasUpload: true, lastImageError: '', preview: {
    bytes: 227_825, width: 480, height: 160, animated: true, pages: 51, durationMs: 3000,
    finalBytes: 227_825, finalPages: 51, finalDurationMs: 3000, finalWidth: 480,
    finalMime: 'image/gif', dropped: false, droppedFrames: 0, fitsBudget: true, sendable: true,
    note: '动图 51 帧，3.0 秒，不用压',
  } },
  '/memory': { ok: true, rows: [
    { id: 'm1', text: '老大不喜欢被叫「您」', scope: 'person', type: 'preference', about: '老大', at: now - 3600e3 },
    { id: 'm2', text: '这个群每周一开周会', scope: 'scene', type: 'fact', chatName: '太子群', at: now - 7200e3 },
  ], stats: { total: 2, person: 1, scene: 1, skill: 0, public: 0 } },
  '/personas': { ok: true, rows: [{ id: 'default', name: '默认', tags: ['温和', '简洁'] }], current: 'default' },
  '/persona': { ok: true, persona: { id: 'default', name: '默认', body: '你是{{name}}，说话简短。' } },
  '/logs': { ok: true, rows: [
    { at: now - 5e3, level: 'info', text: '长连接已就绪' },
    { at: now - 30e3, level: 'warn', text: '工具 browser_goto 挂不上：没开浏览器' },
    { at: now - 60e3, level: 'debug', text: '补了 12 条群历史（wrABC123）' },
  ] },
  '/mood': { ok: true, mood: { value: 78, label: '心情不错', history: [{ d: 6, reason: '被夸了', who: '老大', at: now - 3600e3 }] } },
  '/speakup/state': { ok: true, state: { day: '2026-11-16', count: 1, nextAt: now + 3600e3, last: now - 7200e3 }, enabled: false },
  '/imagegen': { ok: true, enabled: false, config: CONFIG.imageGen },
  '/sessions': { ok: true, rows: [{ key: 'dm:wofL_…', sessionId: 'session-abc', preset: 'wecom-owner', level: 'owner', title: '企业微信 · 老大（管理员）', createdAt: now - 86400e3 }] },
  // 视频站登录：故意给「jar 里一条都没有」的状态 —— 这正是用户第一次点进来时的样子，
  // 也是那个死锁 bug（未登录就不渲染保存按钮）最容易复现的态。
  '/video/login': {
    ok: true,
    jarFile: 'C:\\Users\\Haha\\.dsh\\plugins-data\\wecom-bot\\video\\cookies.txt',
    jarExists: false,
    jarBytes: 0,
    jarTotal: 0,
    videoConfigFile: 'C:\\Users\\Haha\\.dsh\\video.json',
    videoConfigCookies: '',
    jarInUse: false,
    sites: [
      { id: 'douyin', name: '抖音', url: 'https://www.douyin.com/', hint: '抖音匿名基本什么都看不了，必须登录。', loggedIn: false, count: 0, keys: [], sessionOnly: 0 },
      { id: 'bili', name: 'B站', url: 'https://www.bilibili.com/', hint: 'B 站匿名能看大部分，登录后能看更高清晰度和会员内容。', loggedIn: false, count: 0, keys: [], sessionOnly: 0 },
    ],
  },
  '/video/login/probe': { ok: true, connected: false, sites: [] },
  '/asr': {
    ok: true,
    state: 'down',
    baseUrl: 'http://127.0.0.1:8080',
    model: 'whisper-1',
    language: 'zh',
    keySet: false,
    enabled: true,
    file: 'C:\\Users\\Haha\\.dsh\\asr.json',
    hostService: false,
    managed: false,
    manageStart: '',
    probe: null,
    discovery: [{ dir: 'G:\\蓝色大肥鱼\\asr', script: 'G:\\蓝色大肥鱼\\asr\\启动-ASR.bat', suggestBaseUrl: 'http://127.0.0.1:8080', label: '启动-ASR.bat' }],
    message: '配了地址但连不上，服务没启动',
  },
  '/asr/hint': { ok: true, options: [
    { id: 'whisper', name: 'whisper.cpp（全离线，推荐）', detail: '模型放本地，语音不出这台机器。模型路径不能含中文。' },
    { id: 'siliconflow', name: '云端 SiliconFlow', detail: '要 API Key，语音会发给第三方。' },
    { id: 'host', name: '宿主自带', detail: '装了语音服务的话插件直接用。' },
  ] },
  // 语音服务：装上/没装两种状态都要能画出来。这里给「还没装、四档模型都没下」，
  // 也就是用户第一次点进功能页看到的样子。
  '/asr/install/status': { ok: true,
    models: [
      { id: 'tiny', name: 'tiny（74 MB）', detail: '最快，适合随便听听', bytes: 77691713, state: 'missing', percent: 0, haveBytes: 0 },
      { id: 'base', name: 'base（141 MB）', detail: '快，日常够用', bytes: 147951465, state: 'missing', percent: 0, haveBytes: 0 },
      { id: 'small', name: 'small（465 MB）', detail: '准确和速度比较平衡（推荐）', bytes: 487601967, state: 'missing', percent: 0, haveBytes: 0 },
      { id: 'large-v3-turbo', name: 'large-v3-turbo（1.5 GB）', detail: '最准，慢', bytes: 1624555275, state: 'missing', percent: 0, haveBytes: 0 },
    ],
    binary: { path: 'C:\\Users\\Haha\\.dsh\\tools\\whisper\\whisper-server.exe', installed: false },
    targetDir: 'C:\\Users\\Haha\\.dsh\\tools\\whisper',
    modelDir: 'C:\\Users\\Haha\\.dsh\\tools\\whisper-models',
    port: 8081,
    job: null },
  // 依赖页：故意给「ffmpeg 没装、yt-dlp 装了但换了位置」—— 一个走安装引导，
  // 一个走「要重启才生效」的分支，两条文案都得被渲染到。
  // 这里没有 asr 一栏：语音服务不是外部程序，DepsSection 里单独给它一张卡（见 client.js 的 h(Asr)），
  // 不混进这几行「程序在不在」的表格里。
  '/deps': { ok: true, deps: {
    ffmpeg: { id: 'ffmpeg', name: 'ffmpeg', ok: false, path: '', code: 'ENOENT', checked: 6, probe: '', needRestart: false, canDownload: true, hint: '视频抽帧需要它。' },
    ytdlp: { id: 'ytdlp', name: 'yt-dlp', ok: true, path: 'D:\\tools\\yt-dlp.exe', code: 'OK', checked: 4, needRestart: true, canDownload: true, hint: '下 B 站这类链接要用它。' },
    // storyboard 故意给一个「版本对得上」的实例：要渲染出「已安装 0.7.4」、
    // 「本插件要求 ^0.7.4」和那条 pnpm 更新命令，且不能出现版本对不上的黄字。
    storyboard: { id: 'storyboard', name: 'dsh-video-storyboard', ok: true, version: '0.7.4', wanted: '^0.7.4', path: 'C:\\Users\\Haha\\.dsh\\profiles\\desktop\\node_modules\\dsh-video-storyboard', code: 'OK', canDownload: false, canUpdate: true, hint: '看视频本身要靠它。' },
    sources: { ffmpeg: [{ id: 'btbn-gh', label: 'BtbN（走 gh-proxy 加速）', host: 'gh-proxy.com', custom: false }], ytdlp: [{ id: 'gh-proxy', label: 'GitHub（走 gh-proxy 加速）', host: 'gh-proxy.com', custom: false }] },
    destDir: 'C:\\Users\\Haha\\.dsh\\tools',
    lastCheckAt: now - 60e3,
    job: null,
  } },
  '/deps/download/status': { ok: true, job: null },
  // 「清数据」那张卡：故意给一份「有东西可清」的清单 —— 空清单只渲染「没有可清的东西」，
  // 看不出面板到底有没有把清单画出来。
  '/reset/plan': { ok: true, tier: 'chat', root: 'C:\\Users\\Haha\\.dsh\\plugins-data\\wecom-bot', exists: true,
    items: [
      { key: 'memory', label: '记忆', files: 2, bytes: 8285, size: '8.1 KB', paths: ['memory.json', 'memory-distill.json'] },
      { key: 'chatlog', label: '聊天流水', files: 1, bytes: 4096, size: '4.0 KB', paths: ['chatlog'] },
      { key: 'sessions', label: '会话映射', files: 1, bytes: 1037, size: '1.0 KB', paths: ['sessions.json'] },
    ],
    totalBytes: 13418, totalFiles: 4, totalSize: '13.1 KB',
    keep: [
      { label: '凭据库里的机器人 secret 与 MCP 凭据', note: '第二档会一并清掉；第一档不动。' },
      { label: '~/.dsh/asr.json（语音服务配置）', note: '不属于本插件。' },
    ] },
  '/reset/size': { ok: true, bytes: 1660944384, files: 4210, size: '1.55 GB' },
  // 向导要真往前走，前几步的提交接口必须回 ok —— 不然点「保存并连接」拿到失败，
  // setStep 不执行，就永远停在第一步，后面几步等于没测。
  '/connect': { ok: true },
  '/admin/add': { ok: true },
  '/save': { ok: true },
  // 问答档案：列表 + 单轮全文。两道桩缺一个，「看全文」这条路径就等于没被测过。
  '/archive': { ok: true, stats: { months: 1, rounds: 2, bytes: 3277, size: '3.2 KB', tags: 1, days: 2 } },
  '/archive/search': { ok: true, rows: [
    { id: 'r1', at: now - 5400e3, userName: '老大', chatId: 'dm:wofL_…', chatName: '私聊', tags: ['表格', '算法'], question: '这个表格怎么算的', nodes: ['先看表头', '乘数在第二列'] },
    { id: 'r2', at: now - 86_400e3, userName: '老二', chatId: 'group:wrABC123', chatName: '太子群', tags: [], question: '明天几点集合', nodes: [] },
  ] },
  '/archive/round': { ok: true, round: {
    id: 'r1', at: now - 5400e3, userName: '老大', chatId: 'dm:wofL_…', chatName: '私聊', tags: ['表格'],
    question: '这个表格怎么算的',
    answer: '按行求和再乘 1.1，税率按 6% 扣。具体是「第二列 × 1.1」再减掉 6%。',
    nodes: ['先看表头', '乘数在第二列'],
  } },
}
const fetchJson = async (p) => {
  const path = String(p).replace('/wecom-bot/api', '').split('?')[0]
  return { json: async () => ROUTES[path] || { ok: false, message: 'no route ' + path } }
}

const TABS = ['连接', '用户', '自我', '功能', '依赖', '日志']

async function main() {
  mkdirSync(OUT, { recursive: true })

  let mini = null
  const registered = []
  globalThis.window = {
    __ModuleLoader__: { load({ id, factory }) { registered.push({ id, mod: factory((n) => (n === 'react' ? MiniReact : {})) }) } },
    addEventListener() {}, removeEventListener() {},
    location: { hash: '' },
  }
  globalThis.document = { getElementById: () => null, createElement: () => ({ set textContent(v) {}, id: '' }), head: { appendChild() {} } }
  globalThis.fetch = fetchJson
  globalThis.setInterval = () => 0
  globalThis.clearInterval = () => {}
  globalThis.setTimeout = globalThis.setTimeout
  globalThis.clearTimeout = globalThis.clearTimeout

  mini = createMiniReact()
  const code = readFileSync(join(HERE, '..', 'client', 'client.js'), 'utf8')
  new Function('window', 'document', 'fetch', 'setInterval', 'clearInterval', code)(
    globalThis.window, globalThis.document, globalThis.fetch, globalThis.setInterval, globalThis.clearInterval,
  )
  if (!registered.length) throw new Error('模块没注册')
  const Page = registered[0].mod.WeComPage
  if (typeof Page !== 'function') throw new Error('没导出 WeComPage')

  const root = mini.createRoot(Page, {})
  let tree = await root.run()
  if (!tree) throw new Error('首屏没渲染出来（可能是异步数据还没到）')

  let bad = 0
  for (const label of TABS) {
    const btn = findByText(root.getTree(), label).find((n) => n.type === 'button')
    if (!btn) {
      console.log(`  ${label.padEnd(6)} ❌ 找不到这个标签按钮`)
      bad++
      continue
    }
    try {
      tree = await root.act(() => btn.props.onClick())
    } catch (error) {
      console.log(`  ${label.padEnd(6)} ❌ 切过去炸了：${error.message}`)
      bad++
      continue
    }
    // 自我页有几张卡默认是收起的（记忆库/问答档案/所学技能/数据管理）：
    // 收起时正文不进 HTML，快照和后面的断言都会以为「内容不见了」。
    // 快照统一按「全部展开」出，断言也就不用为折叠状态写两套。
    if (label === '自我') {
      for (const title of ['记忆库', '问答档案', '所学技能', '数据管理']) {
        const head = findByText(root.getTree(), title).find((n) => n.type === 'h3' && n.props?.['aria-expanded'] === false)
        // 已经是展开状态的（比如记忆库默认就开着）不用点；断言照样在下面核对正文。
        if (head) tree = await root.act(() => head.props.onClick())
      }
    }
    const html = toHtml(tree)
    writeFileSync(join(OUT, label + '.html'), wrap(label, html), 'utf8')
    const short = html.length < 2000
    if (short) bad++
    console.log(`  ${label.padEnd(6)} ${String(html.length).padStart(7)} 字符  → ${join(OUT, label + ".html")}${short ? '  ⚠ 有点短' : ''}`)
  }

  // 合并版块最容易出的错是「漏了一个旧页」：页面照样渲染、字数也够，
  // 只是那几组设置消失了，用户找不到还以为被删了。按区块标题点名核对。
  {
    const need = {
      '连接': ['跑起来了吗', '机器人凭据', '会话映射', '按 token 算'],
      '用户': ['管理员列表', '主人私聊长任务档位', '准入模式'],
      '自我': ['选人格', '新建一份', '记忆库', '名牌', '数据管理'],
    }
    for (const [label, keys] of Object.entries(need)) {
      const f = readFileSync(join(OUT, label + '.html'), 'utf8')
      const miss = keys.filter((k) => !f.includes(k))
      if (miss.length) { console.log('  ❌ 「' + label + '」少了：' + miss.join('、')); bad++ }
      else console.log('  ✅ 「' + label + '」里 ' + keys.length + ' 个区块都在')
    }
    // 名牌那格的两种状态都得能被渲染出来。以前配了名字就再也不学，
    // 这条提示永远是空的 —— 用户没法知道「企微那边现在到底叫什么」。
    {
      const f = readFileSync(join(OUT, '自我.html'), 'utf8')
      const checks = [
        ['显示群里学到的名字', f.includes('群里最近 @ 它用的名字是「海棠花」')],
        ['两个名字不一致时提示改哪边', f.includes('跟你上面填的不一样')],
        ['卡片标题就叫「名牌」', f.includes('<h3 >名牌<')],
        ['旧文案「门牌」已清除', !f.includes('门牌')],
        // 老大说这张卡是废话，删了 —— 别再被谁「好心」加回来。
        // 信息本身没丢：它想讲的「名牌 ≠ 本人」在 personas.js 的系统提示里，
        // 那张卡只是把同一件事在面板上又说了一遍。
        ['「人格和名牌的关系」那张说明卡已删除', !f.includes('人格和名牌的关系')],
        // 「用这个」是把残留窗口关上的那个按钮：光提示用户去改，多数人不会动。
        ['有不一致时给「用这个」按钮', f.includes('>用这个<')],
        // 残留那件事必须在面板上讲明，否则用户看到「花 你好」会以为插件有 bug。
        ['讲明改名后第一条可能吃掉一个字', f.includes('换名字之后群里第一条可能吃掉一个字')],
        ['讲明是哪种情况下才多剥（名字变长了）', f.includes('也一起剥了')],
        ['讲明会把多剥的字告诉模型', f.includes('告诉模型')],
      ]
      for (const [name, ok] of checks) {
        if (ok) console.log('  ✅ 名牌：' + name)
        else { console.log('  ❌ 名牌：' + name); bad++ }
      }

      // 问答档案卡：这是「完整记录每轮问答 + 思路节点 + 按日期和标签索引」
      // 那套东西的入口。它和「记忆库」是两件事，不能合并 ——
      // 记忆是提炼过的结论，档案是原始过程，混在一起用户就分不清
      // "它记得" 和 "它当时想过" 了。
      {
        const ak = [
          ['有「问答档案」这张卡', f.includes('问答档案')],
          ['有按内容搜的框', f.includes('按内容搜')],
          ['有按标签筛的框', f.includes('标签（逗号隔开）')],
          ['说明了按月分文件 + 建索引', f.includes('按月分文件') || f.includes('按日期和标签建索引')],
          ['强调了档案只增不删', f.includes('档案只增不删')],
          ['和记忆库是分开的两张卡', f.includes('问答档案') && f.includes('记忆库')],
        ]
        for (const [name, ok] of ak) {
          if (ok) console.log('  ✅ 问答档案：' + name)
          else { console.log('  ❌ 问答档案：' + name); bad++ }
        }
      }

      // 技能卡上那个「从磁盘导入」入口：它解决了「用户早就有一堆 SKILL.md
      // 却只能在面板上一条条手抄」的问题。入口本身必须在，扫出来的预览框
      // 也得有地方放 —— 否则点了按钮什么都不会出现。
      {
        const ks = [
          ['技能卡上有「从磁盘导入」按钮', f.includes('从磁盘导入')],
          ['还留着「手动加一条」', f.includes('手动加一条')],
          ['说明没写成「只有提炼才能学到」', !f.includes('还没学会任何做法。整理过几次之后会出现在这里。') || f.includes('从磁盘导入')],
        ]
        for (const [name, ok] of ks) {
          if (ok) console.log('  ✅ 技能导入：' + name)
          else { console.log('  ❌ 技能导入：' + name); bad++ }
        }
      }

      // 人员映射卡：这是「同一个人的多个渠道账号绑成一个」的入口。
      // 它必须说清「绑错等于把两个人的记忆并到一起」—— 这句话是这张卡
      // 唯一的刹车，删了它，用户会以为绑定只是改个名字。
      {
        // 这张卡在「用户」页，不在「自我」页 —— 得读对文件，
        // 读错了就会像刚才那样 6 条全红（f 还指在上一张卡的文件上）。
        const pu = readFileSync(join(OUT, '用户.html'), 'utf8')
        const pk = [
          ['有「人员映射」这张卡', pu.includes('人员映射')],
          ['有「绑成一个人」按钮', pu.includes('>绑成一个人<')],
          ['讲了绑定是显式动作（不是自动猜）', pu.includes('绑之前先确认')],
          ['讲了绑错会把两个人的记忆并到一起', pu.includes('两个人的记忆并到一起')],
          ['有「只看有多个号的」筛选', pu.includes('只看有多个号的')],
          ['写明了「一个 id 一个记忆文件」', pu.includes('一个 id 一个记忆文件')],
        ]
        for (const [name, ok] of pk) {
          if (ok) console.log('  ✅ 人员映射：' + name)
          else { console.log('  ❌ 人员映射：' + name); bad++ }
        }
      }

      // 「几点整理」这个框。它踩过的坑值得单独测：
      //   以前每敲一个字就写进配置，而配置清洗只收 HH:MM —— 敲 "9" 立刻被丢掉、
      //   框里弹回默认值，用户的手还没离开键盘，自己刚打的字就没了。
      //   现在敲的过程中只改草稿，写成一个真时间点（或离开焦点）才落库。
      //   这段必须真敲一遍才测得到：静态 HTML 里看不出「敲完会不会被弹回去」。
      {
        const root5 = mini.createRoot(Page, {})
        await root5.run()
        const selfTab = findByText(root5.getTree(), '自我').find((n) => n.type === 'button')
        if (!selfTab) { console.log('  ❌ 找不到「自我」标签'); bad++ }
        let t5 = await root5.act(() => selfTab.props.onClick())

        // 默认是灵活模式 → 页面上根本没有这个框。先切到定时。
        let selNode = null
        {
          const w = (n) => {
            if (!n || selNode) return
            if (Array.isArray(n)) { n.forEach(w); return }
            if (typeof n !== 'object') return
            if (n.type === 'select' && n.props?.onChange) selNode = n
            ;(n.kids || []).forEach(w)
          }
          w(t5)
        }
        if (!selNode) { console.log('  ❌ 找不到「整理节奏」下拉'); bad++ }
        else {
          t5 = await root5.act(() => selNode.props.onChange({ target: { value: 'scheduled' } }))

          // 按 placeholder 认那个框：整页只有它写着默认整理时间。
          // 早先用「value 里带冒号」找过，结果先命中了上面那些空搜索框，
          // 拿到的根本不是这个框 —— 查找条件得唯一。
          const findTime = (tree) => {
            let found = null
            const w = (n) => {
              if (!n || found) return
              if (Array.isArray(n)) { n.forEach(w); return }
              if (typeof n !== 'object') return
              if (n.type === 'input' && n.props?.placeholder === '16:00' && n.props?.onChange) found = n
              ;(n.kids || []).forEach(w)
            }
            w(tree)
            return found
          }
          const valueOf = (tree) => {
            const n = findTime(tree)
            return n ? String(n.props?.value ?? '') : null
          }

          const ti = findTime(t5)
          if (!ti) { console.log('  ❌ 切到定时模式后没出现「几点整理」输入框'); bad++ }
          else {
            // 每条断言都在「当时那一刻」就把值抓下来。以前写成最后统一取值，
            // 报错信息里印的是循环末尾的现场，跟失败的那一条根本对不上。
            const checks = []
            const see = (name, want) => checks.push([name, valueOf(t5), want])
            see('初始显示配置里的 16:00', '16:00')

            // ① 敲一个不完整的时间 —— 框里必须留住这个字，不能立刻弹回去
            t5 = await root5.act(() => ti.props.onChange({ target: { value: '9' } }))
            see('敲到一半不会被弹回原值', '9')

            // ② 写完整以后，框里显示的还是「你写的那个」，不替你改写 ——
            //    输入过程中挪字会把光标顶跑。归一留到离开焦点时做。
            t5 = await root5.act(() => findTime(t5).props.onChange({ target: { value: '9:00' } }))
            see('写完整后框里还是 9:00', '9:00')

            // ③ 两段式输入（9:3 → 9:30）：中途不许被重置
            t5 = await root5.act(() => findTime(t5).props.onChange({ target: { value: '9:3' } }))
            see('只写了 9:3 也先留住', '9:3')
            t5 = await root5.act(() => findTime(t5).props.onChange({ target: { value: '9:30' } }))
            see('补齐成 9:30 也留着', '9:30')

            // ④ 离开焦点才收口：半成品被认成 09:30，不会悄悄丢掉
            const ti4 = findTime(t5)
            if (ti4?.props?.onBlur) {
              t5 = await root5.act(() => ti4.props.onBlur())
              see('离开焦点后归一成 09:30', '09:30')
            } else { checks.push(['离开焦点后归一成 09:30', null, '09:30']) }

            // ⑤ 乱写一串字母：不能假装存上了，要有一句红字提醒
            t5 = await root5.act(() => findTime(t5).props.onChange({ target: { value: 'abc' } }))
            checks.push(['乱写字母时给红字提醒', toHtml(t5).includes('这串里没有能认的时间点') ? '有' : '没有', '有'])

            for (const [name, got, want] of checks) {
              if (got === want) console.log('  ✅ 整理时间：' + name)
              else { console.log('  ❌ 整理时间：' + name + '（框里是 ' + JSON.stringify(got) + '）'); bad++ }
            }
          }
        }

        // 灵活模式那两个秒数框。它们踩的是同一个坑的另一种形态：
        // 以前 onChange 直接写配置，而配置清洗要求 >= 30 —— 用户按退格把
        // 「60」删成空串的那一刻就被 60 填回去，数字根本改不掉。
        // 现在空串是「正在写」，只有写出纯数字才落库。
        let sel2 = null
        {
          const w = (n) => {
            if (!n || sel2) return
            if (Array.isArray(n)) { n.forEach(w); return }
            if (typeof n !== 'object') return
            if (n.type === 'select' && n.props?.onChange) sel2 = n
            ;(n.kids || []).forEach(w)
          }
          w(t5)
        }
        if (!sel2) { console.log('  ❌ 找不到「整理节奏」下拉（切回灵活用）'); bad++ }
        else {
          t5 = await root5.act(() => sel2.props.onChange({ target: { value: 'flexible' } }))
          // 两个秒数框：按 inputMode 认，页面上只有这两个。
          const secBoxes = (tree) => {
            const out = []
            const w = (n) => {
              if (!n) return
              if (Array.isArray(n)) { n.forEach(w); return }
              if (typeof n !== 'object') return
              if (n.type === 'input' && n.props?.inputMode === 'numeric' && n.props?.onChange) out.push(n)
              ;(n.kids || []).forEach(w)
            }
            w(tree)
            return out
          }
          const boxes = secBoxes(t5)
          if (boxes.length !== 2) { console.log('  ❌ 灵活模式应该有两个秒数框，实际 ' + boxes.length + ' 个'); bad++ }
          else {
            const fc = []
            const refresh = () => secBoxes(t5)
            const valAt = (i) => String((refresh()[i] || {}).props?.value ?? '')

            fc.push(['两个框初始是 60 和 300', valAt(0) === '60' && valAt(1) === '300', true])

            // ① 按退格清空：必须留住空串，不能被默认值填回去
            t5 = await root5.act(() => refresh()[0].props.onChange({ target: { value: '' } }))
            fc.push(['清空后留在空串（不会被填回 60）', valAt(0) === '', true])

            // ② 继续敲 3（还没敲完 300）—— 同样不许被重置
            t5 = await root5.act(() => refresh()[0].props.onChange({ target: { value: '3' } }))
            fc.push(['敲到一半的 3 也留着', valAt(0) === '3', true])

            // ③ 敲成 300：立刻落库，框里显示 300
            t5 = await root5.act(() => refresh()[0].props.onChange({ target: { value: '300' } }))
            fc.push(['敲成 300 后显示 300', valAt(0) === '300', true])

            // ④ 写个太小的数（5）—— 落库时夹到下限 30，但框里仍然是用户写的 5，
            //    直到离开焦点才归一。替换用户正在写的字会把光标顶跑。
            t5 = await root5.act(() => refresh()[0].props.onChange({ target: { value: '5' } }))
            const afterSmall = valAt(0)
            fc.push(['写 5 时框里还是 5（不擅自改写）', afterSmall === '5', true])

            // ⑤ 离开焦点：归一成夹好下限的 30
            const b0 = refresh()[0]
            if (b0?.props?.onBlur) {
              t5 = await root5.act(() => b0.props.onBlur())
              fc.push(['离开焦点后归一成 30（下限）', valAt(0) === '30', true])
            } else fc.push(['离开焦点后归一成 30（下限）', null, true])

            // ⑥ 写字母：不许假装存上。提示是在离开焦点时才给的
            //    （敲字过程中不弹红/黄条，否则每按一个键都闪一下）。
            t5 = await root5.act(() => refresh()[0].props.onChange({ target: { value: 'abc' } }))
            fc.push(['写字母时框里留着他写的 abc', valAt(0) === 'abc', true])
            const b1 = refresh()[0]
            if (b1?.props?.onBlur) {
              t5 = await root5.act(() => b1.props.onBlur())
              fc.push(['离开焦点时说「这个不是秒数」', toHtml(t5).includes('这个不是秒数'), true])
              fc.push(['没写成数就还回原来的 30', valAt(0) === '30', true])
            } else {
              fc.push(['离开焦点时说「这个不是秒数」', null, true])
              fc.push(['没写成数就还回原来的 30', null, true])
            }

            for (const [name, got, want] of fc) {
              if (got === want) console.log('  ✅ 灵活秒数：' + name)
              else { console.log('  ❌ 灵活秒数：' + name + '（框里是 ' + JSON.stringify(got) + '）'); bad++ }
            }
          }
        }
      }

      // 「清数据」那张卡：两档、清单、确认框、不可撤销的提示，缺一样都是危险
      const z = [
        ['两个档位按钮都在', f.includes('>清对话数据<') && f.includes('>恢复出厂设置<')],
        ['说明里写了不可撤销', f.includes('不可撤销')],
        ['列出了要清的项（记忆）', f.includes('>记忆<')],
        ['给了总体积', f.includes('13.1 KB')],
        ['给了数据目录总体积', f.includes('1.55 GB')],
        ['说明了不会动什么', f.includes('不会动')],
        ['要输入确认词', f.includes('把「清对话数据」写进去才能点')],
        ['有确认输入框', f.includes('placeholder="清对话数据"')],
        ['没填确认词时按钮是禁用的', f.includes('disabled=""') || f.includes('disabled')],
      ]
      for (const [name, ok] of z) {
        if (ok) console.log('  ✅ 清数据：' + name)
        else { console.log('  ❌ 清数据：' + name); bad++ }
      }

      // 管理员卡片的两处文案：标题不带「（N）」，展开按钮叫「个人配置」。
      // 前者是老大明确说别扭（「（1）」在中文里像页码），后者是因为
      // 展开区里除了 MCP 还有改身份，只叫「配置 MCP」会让人以为不能改别的。
      {
        const u = readFileSync(join(OUT, '用户.html'), 'utf8')
        const uc = [
          ['标题不带「（N）」', u.includes('<h3 >管理员列表<') && !u.includes('管理员列表（')],
          ['展开按钮叫「个人配置」', u.includes('>个人配置<')],
          ['旧按钮名「配置 MCP」已清除', !u.includes('配置 MCP')],
          ['向导里也改叫「个人配置」', !u.includes('点「配置 MCP」')],
        ]
        for (const [name, ok] of uc) {
          if (ok) console.log('  ✅ 管理员卡：' + name)
          else { console.log('  ❌ 管理员卡：' + name); bad++ }
        }

        // 展开区的内容默认是收起来的，静态页里根本不存在 ——
        // 得真点一下「个人配置」才能验证。顺带验证了点击本身没坏。
        const root4 = mini.createRoot(Page, {})
        await root4.run()
        const usersTab = findByText(root4.getTree(), '用户').find((n) => n.type === 'button')
        if (usersTab) await root4.act(() => usersTab.props.onClick())
        const opener = findByText(root4.getTree(), '个人配置').find((n) => n.type === 'button')
        if (!opener) { console.log('  ❌ 找不到「个人配置」按钮'); bad++ }
        else {
          const t = await root4.act(() => opener.props.onClick())
          const uh = toHtml(t)
          const uo = [
            // 按钮改名后，展开区得自己说明白这块是配 MCP 的，
            // 否则一排服务标签没头没尾。
            ['展开区有「MCP 服务」小标题', uh.includes('MCP 服务')],
            ['展开区还能改身份', uh.includes('设为主人') || uh.includes('降为管理员')],
            ['展开后按钮变「收起」', uh.includes('>收起<')],
          ]
          for (const [name, ok] of uo) {
            if (ok) console.log('  ✅ 管理员卡：' + name)
            else { console.log('  ❌ 管理员卡：' + name); bad++ }
          }
        }
      }
    }
    // 「最近动静」整张卡按用户要求删掉了（收发流水属于日志页，面板不重复一遍）。
    // 这条断言是防止谁哪天又「好心」把它加回来。
    {
      const f = readFileSync(join(OUT, '连接.html'), 'utf8')
      if (f.includes('最近动静')) { console.log('  ❌ 「最近动静」卡片又被加回来了'); bad++ }
      else console.log('  ✅ 「最近动静」卡片已删除')
    }

    // 嵌套 wb-page 会让 gap 叠加，版块之间空一大块
    const c = readFileSync(join(OUT, '连接.html'), 'utf8')
    if (c.includes('wb-page\"><div class=\"wb-page\"')) { console.log('  ❌ 套了两层 wb-page'); bad++ }
  }

  // 反过来的情况也要守：静态图本来就不动，要是也弹「要点开才播」，
  // 配图的人会以为哪里出了毛病。把桩换成静态图重渲染一遍，确认提示消失。
  {
    ROUTES['/placeholder/state'].preview.animated = false
    ROUTES['/placeholder/state'].preview.pages = 1
    const root2 = mini.createRoot(Page, {})
    await root2.run()
    const btn2 = findByText(root2.getTree(), '功能').find((n) => n.type === 'button')
    if (btn2) {
      const t2 = await root2.act(() => btn2.props.onClick())
      const h2 = toHtml(t2)
      if (h2.includes('默认不会播放')) { console.log('  ❌ 静态图不该提示「默认不会播放」'); bad++ }
      else console.log('  ✅ 静态图不会误报「默认不会播放」')
    }
  }

  // 文案断言：有些提示删掉了页面照样渲染，只有断言拦得住。
  // 这条守的是「配了动图的人必须知道企微里要手动点开才动」——
  // 他精心挑了张表情包，对面看到的却是静止画，还得怪我们压坏了。
  {
    const f = readFileSync(join(OUT, '功能.html'), 'utf8')
    const must = [
      ['默认不会播放', '动图在手机企微里默认不播的提示'],
      ['动图 51 帧', '选完图「真发出去长什么样」的预告'],
      ['视频浏览', '登录 + 状态合成的一个项'],
      ['现在的状态', '视频能力的一行状态（不再贴安装说明）'],
      ['「依赖」页里的语音服务', '台词那条能力指路到依赖页'],
    ]
    for (const [needle, what] of must) {
      if (!f.includes(needle)) { console.log(`  ❌ 功能页缺了：${what}（找不到「${needle}」）`); bad++ }
      else console.log(`  ✅ 功能页有：${what}`)
    }
    // ffmpeg / yt-dlp / 语音服务都不在功能页：这三样全是「装什么、配什么」，
    // 归「依赖」页管。功能页只留「开了会怎么样」。
    for (const [needle, what] of [['yt-dlp（B 站等站点要用', 'yt-dlp 安装卡'], ['ffmpeg（发视频过来要用', 'ffmpeg 安装卡'], ['不想自己装', '语音服务安装区块'], ['语音转文字（ASR）', '语音服务那一小节']]) {
      if (f.includes(needle)) { console.log(`  ❌ 功能页还留着：${what}（应该已经搬去依赖页）`); bad++ }
      else console.log(`  ✅ 功能页已搬走：${what}`)
    }
    // 顺序：登录 → 状态（ASR 已经不在这里了，只需要这两块的前后关系）
    const iLogin = f.indexOf('视频站登录'), iState = f.indexOf('现在的状态')
    if (!(iLogin >= 0 && iState >= 0 && iLogin < iState)) { console.log('  ❌ 视频浏览顺序不对（应为 登录 → 状态）'); bad++ }
    else console.log('  ✅ 视频浏览顺序：登录 → 状态')
  }

  // 语音服务的一键安装：四档模型、能不能下、进度都在「依赖」页这一块（不是功能页）。
  // 这里守三件事 ——
  //   ①四档必须都列出来（少一档等于没得选，用户只能下 1.5G 那个）；
  //   ②顺序必须按体积从小到大（用户是照着「多久下完」挑的，乱序会选错）；
  //   ③「已下载」「下了一半」这两种状态得画得出来，不然看不出该不该重下。
  {
    const f = readFileSync(join(OUT, '依赖.html'), 'utf8')
    const must = [
      ['不想自己装', '一键安装区块的标题'],
      ['tiny（74 MB）', '四档里的 tiny'],
      ['base（141 MB）', '四档里的 base'],
      ['small（465 MB）', '四档里的 small'],
      ['large-v3-turbo（1.5 GB）', '四档里的 large-v3-turbo'],
      ['装这个', '安装按钮'],
      ['whisper.cpp', '说明里点了要下什么'],
    ]
    for (const [needle, what] of must) {
      if (!f.includes(needle)) { console.log(`  ❌ 依赖页缺了：${what}（找不到「${needle}」）`); bad++ }
      else console.log(`  ✅ 依赖页有：${what}`)
    }
    const order = ['tiny（74 MB）', 'base（141 MB）', 'small（465 MB）', 'large-v3-turbo（1.5 GB）'].map((n) => f.indexOf(n))
    if (order.some((i) => i < 0) || order.join() !== [...order].sort((a, b) => a - b).join()) {
      console.log('  ❌ 四档模型不是按体积从小到大排的'); bad++
    } else console.log('  ✅ 四档模型按体积从小到大排（好让人按等待时间挑）')
  }

  // 「本地文件」卡：一张卡两个维度 —— 谁能用 × 能碰哪儿，外加目录表与失效红字。
  // 最后那条尤其要守：目录失效时界面上还留着那一行、开关也开着，
  // 管理员发文件会一直失败，而主人看不出哪里错了。
  {
    const f = readFileSync(join(OUT, '功能.html'), 'utf8')
    const must = [
      ['本地文件', '本地文件卡'],
      // 两个维度必须都画出来，而且措辞不能混（以前是「谁能用 / 全盘」挤在同一个分段里）
      ['谁能用', '「谁能用」这一段'],
      ['主人', 'access=owner 档'],
      ['主人和管理员', 'access=ownerAdmin 档'],
      ['所有人', 'access=all 档'],
      ['能碰哪儿', '「能碰哪儿」这一段'],
      ['只在下面这些目录', 'scope=roots 档'],
      ['整台电脑', 'scope=all 档'],
      // 老的两张卡不能再出现（合并的意义就在这）
      ['谁能让机器人发文件', '旧的「谁能发文件」卡已经并进来了'],
      ['C:\\Users\\Haha\\Documents', '目录表里的路径'],
      ['这个目录现在不在了', '目录失效的红字提示'],
      ['还没允许任何目录', '空目录表时不要误导'],
      // 排查卡搬进这张卡了：用户遇到「发不出去」来的是这一页，不是日志页
      ['排查：图片和文件发得出去吗', '排查卡（从日志页搬进本地文件卡）'],
      ['开始检查', '排查卡的按钮'],
      ['单个最多 20 MB', '文件大小上限写在界面上（讲用户关心的那个数，不讲内部走哪条通道）'],
      ['发个文件试试', '排查卡里能真的发一个文件试验'],
    ]
    for (const [needle, what] of must) {
      // 旧卡名是「必须不存在」，其余是「必须存在」
      const shouldBeGone = needle === '谁能让机器人发文件'
      const hit = f.includes(needle)
      if (shouldBeGone) {
        if (hit) { console.log(`  ❌ 功能页还有旧卡：${what}`); bad++ }
        else console.log(`  ✅ 功能页没有旧卡：${what}`)
        continue
      }
      if (!hit) {
        // 空目录表那句只有在表为空时才出现，这个桩里表不空 —— 不算失败。
        if (needle === '还没允许任何目录') { console.log(`  ⏭  跳过：${what}（这个桩里目录表非空）`); continue }
        console.log(`  ❌ 功能页缺了：${what}（找不到「${needle}」）`); bad++
      } else console.log(`  ✅ 功能页有：${what}`)
    }
  }

  // 「日志」页：排查卡必须已经搬走了（挪进了功能页的本地文件卡）。
  // 这条和上面「功能页必须有排查卡」是一对 —— 只测一边的话，
  // 复制一份出来两处都有也能过，用户会看到两个一模一样的按钮。
  {
    const lg = readFileSync(join(OUT, '日志.html'), 'utf8')
    for (const [needle, what] of [['排查：图片和文件发得出去吗', '排查卡'], ['开始检查', '排查卡的按钮']]) {
      if (lg.includes(needle)) { console.log(`  ❌ 日志页还留着${what}（应该已经搬去功能页了）`); bad++ }
      else console.log(`  ✅ 日志页没有${what}（已经搬去功能页）`)
    }
    if (!lg.includes('插件日志')) { console.log('  ❌ 日志页连插件日志卡都没了'); bad++ }
    else console.log('  ✅ 日志页还有插件日志卡')
  }

  // 「依赖」页：两样外部程序必须都在，每样都要有三个按钮，标题不许再带括号解释。
  // 语音服务不在这一页了 —— 它是服务不是文件（安装入口在功能页）。
  {
    const d = readFileSync(join(OUT, '依赖.html'), 'utf8')
    const must = [
      ['ffmpeg', '一条 ffmpeg'],
      ['yt-dlp', '一条 yt-dlp'],
      ['重新检测', '重新检测按钮'],
      ['手动连接', '手动连接按钮'],
      ['下载', '下载按钮'],
    ]
    for (const [needle, what] of must) {
      if (!d.includes(needle)) { console.log(`  ❌ 依赖页缺了：${what}（找不到「${needle}」）`); bad++ }
      else console.log(`  ✅ 依赖页有：${what}`)
    }
    // 老大明确要求删掉标题后面的括号解释：依赖页上 ffmpeg / yt-dlp 只能是光秃秃的名字
    for (const [needle, what] of [['ffmpeg（', 'ffmpeg 的括号解释'], ['yt-dlp（', 'yt-dlp 的括号解释']]) {
      if (d.includes(needle)) { console.log(`  ❌ 依赖页标题还带解释：${what}`); bad++ }
      else console.log(`  ✅ 依赖页标题干净：${what} 已删掉`)
    }
    // 语音服务不是外部程序，不占上面那几行 —— 但它是「依赖」页的一部分，
    // 而且必须是完整的那块（输入框 + 本机发现 + 一键装），不是原先那行只有状态字的。
    if (!d.includes('语音转文字（ASR）')) { console.log('  ❌ 依赖页没有语音服务那一块'); bad++ }
    else console.log('  ✅ 依赖页有语音服务那一块（完整界面，不是一行状态）')
    for (const [needle, what] of [['服务地址', 'ASR 的服务地址输入框'], ['装这个', 'ASR 一键装按钮'], ['不想自己装', 'ASR 一键装区块标题']]) {
      if (!d.includes(needle)) { console.log(`  ❌ 依赖页语音服务缺了：${what}（找不到「${needle}」）`); bad++ }
      else console.log(`  ✅ 依赖页语音服务有：${what}`)
    }

    // dsh-video-storyboard：老大要求放进依赖页，方便后续更新。
    // 它不是「外部程序」（是 npm 包），所以不能给它「下载」「手动连接」按钮，
    // 只能给版本号 + 一条能复制走的 pnpm 命令。三条都得真渲染出来。
    for (const [needle, what] of [
      ['dsh-video-storyboard', 'storyboard 这一行'],
      ['已安装 0.7.4', 'storyboard 的版本号'],
      ['本插件要求：^0.7.4', 'storyboard 的版本要求'],
      ['pnpm add dsh-video-storyboard@latest', 'storyboard 的更新命令'],
      ['复制更新命令', 'storyboard 的复制按钮'],
    ]) {
      if (!d.includes(needle)) { console.log(`  ❌ 依赖页缺了：${what}（找不到「${needle}」）`); bad++ }
      else console.log(`  ✅ 依赖页有：${what}`)
    }
    // 版本对得上时不能出现那句黄字提醒 —— 那会在每次打开面板时都喊「可能对不上」
    if (d.includes('版本可能对不上')) { console.log('  ❌ 版本对得上却提示「可能对不上」'); bad++ }
    else console.log('  ✅ storyboard 版本对得上时不误报')
  }

  // 引导向导：依赖这一屏是这次新加的，最容易出两种错 ——
  // ①步骤名改了但 index 没跟着挪（用户点「下一步」永远停在原地）；
  // ②依赖那一屏什么都没渲染（DepsSection 的 bare 分支写错就是白板一块）。
  // 光看静态页签测不到，必须真把向导点开、一路点到依赖那步。
  {
    const root3 = mini.createRoot(Page, {})
    await root3.run()
    // 首屏只有外壳（hero + 标签栏），标签页内容是点出来才渲染的 —— 先切到「连接」。
    const connTab = findByText(root3.getTree(), '连接').find((n) => n.type === 'button')
    if (connTab) await root3.act(() => connTab.props.onClick())
    // 概览页「重新走一遍向导」——文案是这句就一定在概览卡里
    const opener = findByText(root3.getTree(), '重新走一遍向导').find((n) => n.type === 'button')
    if (!opener) { console.log('  ❌ 找不到「重新走一遍向导」按钮'); bad++ }
    else {
      let t = await root3.act(() => opener.props.onClick())
      const html0 = toHtml(t)
      if (!/第 1 步 · 填凭据/.test(html0)) { console.log('  ❌ 向导第一步不对'); bad++ }
      else console.log('  ✅ 向导能打开（第 1 步 · 填凭据）')

      // 向导是盖在连接页上面的浮层，底下那页还在树里 —— 全树找「password」
      // 会先命中连接页的 secret 输入框，填进去的是别人的 state。
      // 所以下面所有查找都限定在 .wb-wizard-in 子树里。
      const scope = () => {
        const out = []
        const walk = (n) => {
          if (!n) return
          if (Array.isArray(n)) { n.forEach(walk); return }
          if (typeof n !== 'object' || !n.$$el) return
          if (String(n.props?.className || '').split(' ').includes('wb-wizard-in')) { out.push(n); return }
          ;(n.kids || []).forEach(walk)
        }
        walk(root3.getTree())
        return out[0] || null
      }
      const inWizard = (text) => {
        const w = scope()
        return w ? findByText(w, text).filter((n) => n.type === 'button') : []
      }
      const wizardInput = (type) => {
        const w = scope()
        const out = []
        const walk = (n) => {
          if (!n) return
          if (Array.isArray(n)) { n.forEach(walk); return }
          if (typeof n !== 'object' || !n.$$el) return
          if (n.type === 'input' && n.props?.type === type && n.props?.onChange) out.push(n)
          ;(n.kids || []).forEach(walk)
        }
        if (w) walk(w)
        return out
      }

      const pwd = wizardInput('password')[0]
      if (!pwd) { console.log('  ❌ 第 1 步找不到 secret 输入框'); bad++ }
      else {
        t = await root3.act(() => pwd.props.onChange({ target: { value: 'fake-secret' } }))
        const submit = inWizard('保存并连接')[0]
        if (!submit) { console.log('  ❌ 第 1 步找不到「保存并连接」'); bad++ }
        else t = await root3.act(() => submit.props.onClick())
      }

      // 第 2 步：「等会儿再填」是唯一不依赖输入的往前通路
      const skipAdmin = inWizard('等会儿再填')[0]
      if (!skipAdmin) { console.log('  ❌ 第 2 步点了没走到（找不到「等会儿再填」）'); bad++ }
      else t = await root3.act(() => skipAdmin.props.onClick())

      // 第 3 步：「就这个」→ 存准入模式 → 进装依赖
      const pickMode = inWizard('就这个')[0]
      if (!pickMode) { console.log('  ❌ 第 3 步点了没走到（找不到「就这个」）'); bad++ }
      else t = await root3.act(() => pickMode.props.onClick())

      const html3 = toHtml(t)
      const got = (html3.match(/第 (\d) 步 · ([^<]+)/) || [])[1]
      if (!/第 4 步 · 装依赖/.test(html3)) {
        console.log('  ❌ 点不到「装依赖」那一步，当前是第 ' + got + ' 步')
        bad++
      } else {
        const must = [
          ['还差外部程序', '说明「要去装东西」的提示'],
          ['ffmpeg', '依赖两行里的 ffmpeg'],
          ['yt-dlp', '依赖两行里的 yt-dlp'],
          ['下载', '下载按钮'],
        ]
        const miss = must.filter(([n]) => !html3.includes(n))
        if (miss.length) { console.log('  ❌ 向导依赖步少了：' + miss.map(([, w]) => w).join('、')); bad++ }
        else console.log('  ✅ 向导第 4 步 · 装依赖 渲染出两样依赖 + 说明')
        // 只看向导自己那棵树：底下「连接」页本来就有 wb-page，
        // 拿整页 html 判会把它的壳算到向导头上。
        const wiz = toHtml(scope())
        if (wiz.includes('wb-page')) { console.log('  ❌ 向导里不该套 wb-page（弹窗会被撑成整页）'); bad++ }
        else console.log('  ✅ 向导里的依赖块没套 wb-page')

        // 最后一步还在：依赖步不能把原来的 MCP 那屏顶掉
        const next = findByText(root3.getTree(), '下一步').find((n) => n.type === 'button')
        if (!next) { console.log('  ❌ 依赖步没有「下一步」'); bad++ }
        else {
          const t4 = await root3.act(() => next.props.onClick())
          const html4 = toHtml(t4)
          if (!/第 5 步 · 完成/.test(html4) || !html4.includes('MCP')) { console.log('  ❌ 点完依赖步没进到「完成」'); bad++ }
          else console.log('  ✅ 第 5 步 · 完成 还在（MCP 那屏没被顶掉）')
        }
      }
    }
  }

  // 问答档案：点「看全文」必须把全文展开在**这一条**下面，而不是挪到卡片最底下。
  // 以前是弹在卡片底部，翻两条记录就得来回抬头。位置错了肉眼不容易发现，
  // 所以这里按 HTML 里的先后顺序核对：全文块必须在第一行之后、第二行之前。
  {
    const rootAr = mini.createRoot(Page, {})
    let tA = await rootAr.run()
    const selfTab = findByText(tA, '自我').find((n) => n.type === 'button')
    tA = await rootAr.act(() => selfTab.props.onClick())
    // 档案卡默认收起，得先点开才有「搜」按钮。
    const arHead = findByText(tA, '问答档案').find((n) => n.type === 'h3' && n.props?.['aria-expanded'] === false)
    if (arHead) tA = await rootAr.act(() => arHead.props.onClick())
    // 展开后全页的「搜」按钮顺序是：记忆库、问答档案、所学技能。点错了下面的断言会红，不会静默通过。
    const searchBtns = findByText(tA, '搜')
    tA = await rootAr.act(() => searchBtns[1].props.onClick())
    const opened = toHtml(tA)
    const ar = []
    ar.push(['搜完能列出两轮问答', opened.includes('看全文') && opened.includes('这个表格怎么算的')])
    const fullBtn = findByText(tA, '看全文')[0]
    tA = await rootAr.act(() => fullBtn.props.onClick())
    const hi = toHtml(tA)
    const iRow1 = hi.indexOf('这个表格怎么算的')
    const iFull = hi.indexOf('按行求和')
    const iRow2 = hi.indexOf('明天几点集合')
    ar.push(['点开后拿到了全文', iFull !== -1])
    ar.push(['全文在第一行之后', iRow1 !== -1 && iFull > iRow1])
    ar.push(['全文在第二行之前（没被挪到卡片最底下）', iRow2 !== -1 && iFull < iRow2])
    ar.push(['按钮变成「收起」', hi.includes('>收起<')])
    for (const [name, ok] of ar) {
      if (ok) console.log('  ✅ 档案全文：' + name)
      else { console.log('  ❌ 档案全文：' + name); bad++ }
    }
  }

  console.log(bad ? `\n❌ ${bad} 个标签页有问题` : `\n✅ ${TABS.length} 个标签页都渲染出来了 → ${OUT}`)
  if (bad) process.exit(1)
}

function wrap(title, body) {
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>${title}</title>
<style>body{margin:0;background:#f4f6f8;font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:#111}
.wb-root{padding:16px}.wb-wrap{max-width:900px;margin:0 auto;background:#fff;border-radius:12px;padding:18px;box-shadow:0 1px 3px rgba(0,0,0,.06)}
.wb-card{border:1px solid #e6e8eb;border-radius:10px;padding:14px;margin-bottom:12px}
.wb-card h3{margin:0 0 4px;font-size:14px}.wb-muted,.wb-dim{color:#888}.wb-small{font-size:12px}
.wb-mono{font-family:ui-monospace,Consolas,monospace}
.wb-input,.wb-select{width:100%;padding:6px 8px;border:1px solid #ddd;border-radius:6px;font:inherit}
.wb-btn{display:inline-block;padding:5px 12px;border-radius:6px;border:1px solid #ddd;margin-right:6px;background:#fff;cursor:pointer}
.wb-tag{display:inline-block;padding:1px 8px;border-radius:10px;background:#eef1f4;margin-right:6px;font-size:12px}
.wb-tab{display:inline-block;padding:6px 12px;margin-right:6px;border-radius:8px;background:#f2f4f6;border:0;cursor:pointer}
.wb-tab.on{background:#07c160;color:#fff}
.wb-item{display:flex;gap:10px;padding:8px 0;border-bottom:1px solid #f0f2f4}
.wb-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:10px}
.wb-between{display:flex;justify-content:space-between;align-items:center;padding:8px 0}
.wb-hero{display:flex;gap:12px;align-items:center;margin-bottom:14px}
.wb-nav{margin:12px 0}.wb-pill{display:inline-block;padding:2px 10px;border-radius:10px;background:#f2f4f6;margin-right:6px;font-size:12px}
.wb-dot{display:inline-block;width:6px;height:6px;border-radius:50%;background:#bbb;margin-right:4px}
.wb-dot.ok{background:#07c160}.wb-dot.warn{background:#e8b339}.wb-dot.err{background:#d9534f}
</style></head><body>${body}</body></html>`
}

main().catch((e) => { console.error(e); process.exit(1) })
