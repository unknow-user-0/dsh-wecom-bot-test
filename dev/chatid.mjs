// 单聊 chat_id 换算的回归测试
//
// 背景（2026-11-28/29 真机踩出来的）：企微单聊回调只给 from.userid，没有 chatid，
// 插件一直拿它当 chat_id。多数企业这两个值是同一个（都是加密串），
// 但机器人由「企业创建者」创建时，回调给的是后台明文 UserID（形如 JiYou），
// 加密接口不认，报 40073「非法的 'chat_id'」。
//
// 文字不受影响是因为走 aibot_respond_msg + req_id，压根不碰 chat_id；
// 图片/文件/历史全挂，因为它们都得传 chat_id。
//
// 换算方案换过三次，前两次都被真机否掉，这个文件守住现在的结论：
//   ✗ 按名字查通讯录：contact_users_search 按「当前备注名」模糊搜，
//     matched_keywords 只是回显查询词。海棠凭据下 JiYou 被匹配成另一个人（发错人），
//     珊瑚凭据下那个人改过名，JiYou 直接 0 条。
//   ✓ 时间锚定：会话列表每条带 last_msg_time。我收到 A 消息的那一刻，
//     A 那个会话的 last_msg_time 必然就在这一刻附近 —— 这是因果关系，不是猜测。
//     注意是「离我收到时间最近」，不是「最新」：A 说完 B 又说，取最新就发给 B。
//
// 这个文件守住五件事：
//   1. 40073 认得出来（且不和别的错误混淆）
//   2. 只在真撞上 40073 时才去算，正常路径零额外请求
//   3. 锚定必须「唯一且明显更近」，宁可失败也不发错人
//   4. 换到了就重试一次并成功；换不到就把原错误往上抛
//   5. 别的模块不许各写一份换算

let pass = 0
let fail = 0
function ok(cond, name, extra = '') {
  if (cond) { pass += 1; console.log(`✅ ${name}`) }
  else { fail += 1; console.log(`❌ ${name}${extra ? ' → ' + extra : ''}`) }
}

// 数据目录隔离，必须在任何插件模块被 import 之前设置。
// 为什么非隔离不可：chatid.js 会把「明文 userid → 真实会话 id」的换算落盘到
// <DSH_HOME>/plugins-data/wecom-bot/chatids.json。本测试里换算出来的值是假的
// （'real-chat'），不隔离就会把主人的真机换算表覆盖成假值 —— 2026-12-01 就是这么
// 让发图片、发文件全报「非法的 chat_id」的，而现场看起来像权限问题。
// ESM 的 import 会被提升，所以先设环境变量，再 dynamic import。
process.env.DSH_HOME = (await import('node:fs')).mkdtempSync(
  (await import('node:path')).join((await import('node:os')).tmpdir(), 'wecom-chatid-'),
)

const { isInvalidChatId, lookupChatId, withChatId, resetChatIdCache, noteInbound, inboundAtOf, anchorChatId, hydrateChatIds } = await import('../src/wecom/chatid.js')

const silent = () => {}

function err(message, code) {
  const e = new Error(message)
  if (code !== undefined) e.code = code
  return e
}

const E40073 = () => err(`非法的 'chat_id', 请重新检查'chat_id'的值是否正确 (callid: 1795869412304263247770539)`, 40073)

/** 把毫秒转成企微那种「YYYY-MM-DD HH:mm:ss」本地时间 */
function stamp(ms) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/**
 * 假 msg 服务：给一份会话清单，记下被调了几次。
 * sessions 里每项 { id, name, at(毫秒), type }
 */
function makeMsg({ sessions = [], throwIt = null } = {}) {
  const calls = []
  return {
    calls,
    client: {
      async call(name, args) {
        calls.push({ name, args })
        if (throwIt) throw throwIt
        return {
          sessions: sessions.map((s) => ({
            chat_id: s.id,
            chat_name: s.name || '',
            chat_type: s.type || 'single',
            last_msg_time: stamp(s.at),
          })),
          sessions_count: sessions.length,
          errcode: 0,
          errmsg: 'ok',
        }
      },
    },
  }
}

function makeMcpFor({ msg = null } = {}) {
  const asked = []
  const fn = async (service) => {
    asked.push(service)
    if (service === 'msg') return msg
    return null
  }
  fn.asked = asked
  return fn
}

const NOW = Date.now()
const SEC = 1000

// ────────────────────────────────────────────────────────────
// 一、40073 的识别面
// ────────────────────────────────────────────────────────────
{
  ok(isInvalidChatId(E40073()), '认得出企微原文的「非法的 chat_id」')
  ok(isInvalidChatId(err('非法的 chat_id')), '没有引号也认得出')
  ok(isInvalidChatId(err(`非法的 "chat_id"`)), '双引号也认得出')
  ok(isInvalidChatId(err('invalid chat_id')), '英文写法认得出')
  ok(isInvalidChatId({ code: 40073 }), '只有 code 认得出')
  ok(isInvalidChatId({ errcode: 40073, message: 'x' }), 'errcode 字段也认')
  ok(!isInvalidChatId(null), 'null 不算')
  ok(!isInvalidChatId(undefined), 'undefined 不算')
  ok(!isInvalidChatId(err('对方不是你的好友')), '别的业务错误不算')
  ok(!isInvalidChatId(err('非法的 userid')), '非法的 userid 不算（是另一回事）')
  ok(!isInvalidChatId(err('网络超时')), '网络错误不算')
  ok(!isInvalidChatId(err('invalid media_id', 40007)), '40007（media_id 不对）不算 —— 那是另一类错，别拿锚定去救')
}

// ────────────────────────────────────────────────────────────
// 二、noteInbound：记「这个人什么时候给我发过消息」
// ────────────────────────────────────────────────────────────
{
  resetChatIdCache()
  ok(inboundAtOf('JiYou') === null, '没记过时返回 null')
  noteInbound('JiYou', NOW, true)
  ok(inboundAtOf('JiYou')?.at === NOW, '记下之后读得回来')
  ok(inboundAtOf('JiYou')?.serverTime === true, '并且记得这是服务端时间')
  noteInbound('', NOW)
  ok(inboundAtOf('') === null, '空值不记')
  noteInbound('JiYou', NOW + 5000, false)
  ok(inboundAtOf('JiYou')?.at === NOW + 5000, '再记一次会覆盖（取最近一次）')
  ok(inboundAtOf('JiYou')?.serverTime === false, '覆盖时连「这个时间是本地钟」也一起记住')
  // 过期项要清掉，否则 seen 会一直涨
  noteInbound('old-guy', NOW - 11 * 60 * 1000, true)
  noteInbound('JiYou', NOW, true)
  ok(inboundAtOf('old-guy') === null, '超过 10 分钟的旧记录会被顺手清掉')
}

// ────────────────────────────────────────────────────────────
// 三、anchorChatId：时间锚定的判断面
// ────────────────────────────────────────────────────────────
{
  // 最基本：一个人刚说完话，会话列表里他的那条离我最近
  resetChatIdCache()
  const c = makeMsg({
    sessions: [
      { id: 'chat-A', name: '阿巴阿巴', at: NOW - 3 * SEC },
      { id: 'chat-B', name: '另一个人', at: NOW - 10 * 60 * SEC },
    ],
  })
  const mcpFor = makeMcpFor({ msg: c.client })
  const real = await anchorChatId({ plain: 'JiYou', at: NOW, mcpFor, log: silent })
  ok(real === 'chat-A', '取离收到时间最近的那条会话', `实际 ${real}`)
  ok(c.calls.length === 1 && c.calls[0].name === 'message_aibot_sessions_list', '调的是 message_aibot_sessions_list')
  ok(Object.keys(c.calls[0].args || {}).length === 0, '这个接口不吃参数（传空对象）')
}

{
  // 别人后说的话不算：会话列表按最后消息倒序，处理期间别人又说了一句，
  // 最新的那条就换成别人了。判据必须是「不晚于我这条消息」，不是「取最新」。
  resetChatIdCache()
  const c = makeMsg({
    sessions: [
      { id: 'chat-B', name: '后说话的人', at: NOW + 5 * SEC },   // 晚于我这条消息 → 别人的后续消息
      { id: 'chat-A', name: '给我发消息的人', at: NOW - 2 * SEC },
    ],
  })
  const mcpFor = makeMcpFor({ msg: c.client })
  const real = await anchorChatId({ plain: 'JiYou', at: NOW, mcpFor, log: silent })
  ok(real === 'chat-A', '别人后说的话不算 —— 取的是贴近我这条消息的那条（不是最新那条）', `实际 ${real}`)
}

{
  // 未来太多的会话直接排除
  resetChatIdCache()
  const c = makeMsg({
    sessions: [{ id: 'chat-future', name: '未来的', at: NOW + 30 * SEC }],
  })
  const mcpFor = makeMcpFor({ msg: c.client })
  const real = await anchorChatId({ plain: 'JiYou', at: NOW, mcpFor, log: silent })
  ok(real === '', '比收到时间晚 30 秒的会话不算候选（那是别人的后续消息）')
}

{
  // 服务端时间：两侧出自同一个钟，容忍 1 秒就够（挡秒级截断的边角）
  resetChatIdCache()
  const c = makeMsg({ sessions: [{ id: 'chat-skew', name: '秒边角', at: NOW + SEC / 2 }] })
  const mcpFor = makeMcpFor({ msg: c.client })
  const real = await anchorChatId({ plain: 'JiYou', at: NOW, mcpFor, log: silent })
  ok(real === 'chat-skew', '服务端时间偏差半秒仍然认（同一套钟，容忍 1 秒）', `实际 ${real}`)
}

{
  // 本地时间：本机与服务器有钟差，必须放宽到 5 秒，否则正常也会算不出来
  resetChatIdCache()
  noteInbound('JiYou', NOW, false)   // 明确标记「这是本地钟」
  const c = makeMsg({ sessions: [{ id: 'chat-local', name: '本地钟', at: NOW + 3 * SEC }] })
  const mcpFor = makeMcpFor({ msg: c.client })
  const real = await anchorChatId({ plain: 'JiYou', mcpFor, log: silent })
  ok(real === 'chat-local', '退回本地钟时容忍 5 秒偏差（否则钟差一点就全废）', `实际 ${real}`)
}

{
  // 窗口外不算
  resetChatIdCache()
  const c = makeMsg({ sessions: [{ id: 'chat-old', name: '很久以前', at: NOW - 5 * 60 * SEC }] })
  const mcpFor = makeMcpFor({ msg: c.client })
  const logs = []
  const real = await anchorChatId({ plain: 'JiYou', at: NOW, mcpFor, log: (l, t) => logs.push(`${l}:${t}`) })
  ok(real === '', '5 分钟前说过话的会话不算（超出 60 秒窗口）')
  ok(logs.some((s) => /^warn:/.test(s) && /算不出来/.test(s)), '并且 warn 说明算不出来')
}

{
  // 两个都贴着时间 → 分不清，宁可不算
  resetChatIdCache()
  const c = makeMsg({
    sessions: [
      { id: 'chat-X', name: '甲', at: NOW - 2 * SEC },
      { id: 'chat-Y', name: '乙', at: NOW - 2 * SEC },
    ],
  })
  const mcpFor = makeMcpFor({ msg: c.client })
  const logs = []
  const real = await anchorChatId({ plain: 'JiYou', at: NOW, mcpFor, log: (l, t) => logs.push(`${l}:${t}`) })
  ok(real === '', '两个会话时间一样近时放弃 —— 宁可发不出去也不能发错人')
  ok(logs.some((s) => /分不清是在回谁/.test(s)), '并且 warn 说清是分不清，不是没找到')
}

{
  // 一个明显更近（差 10 秒）→ 认
  resetChatIdCache()
  const c = makeMsg({
    sessions: [
      { id: 'chat-near', name: '近的', at: NOW - 2 * SEC },
      { id: 'chat-far', name: '远的', at: NOW - 12 * SEC },
    ],
  })
  const mcpFor = makeMcpFor({ msg: c.client })
  const real = await anchorChatId({ plain: 'JiYou', at: NOW, mcpFor, log: silent })
  ok(real === 'chat-near', '两个候选里一个明显更近（差 10 秒）就采用它')
}

{
  // 群聊不算（chat_type 只认 single）
  resetChatIdCache()
  const c = makeMsg({
    sessions: [{ id: 'room-1', name: '某个群', at: NOW - 1 * SEC, type: 'group' }],
  })
  const mcpFor = makeMcpFor({ msg: c.client })
  const real = await anchorChatId({ plain: 'JiYou', at: NOW, mcpFor, log: silent })
  ok(real === '', '群聊不参与锚定（单聊才需要这个）')
}

{
  // 没有 msg 服务
  resetChatIdCache()
  const logs = []
  const mcpFor = makeMcpFor({ msg: null })
  const real = await anchorChatId({ plain: 'JiYou', at: NOW, mcpFor, log: (l, t) => logs.push(`${l}:${t}`) })
  ok(real === '', '没配 msg 服务就返回空串，不崩')
  ok(logs.some((s) => /msg/.test(s)), '并且告诉用户是 msg 服务没配 —— 这是他能动手解决的')
}

{
  // 接口报错
  resetChatIdCache()
  const mcpFor = makeMcpFor({ msg: makeMsg({ throwIt: err('850002 no authorization') }).client })
  const real = await anchorChatId({ plain: 'JiYou', at: NOW, mcpFor, log: silent })
  ok(real === '', '列会话失败就返回空串，不往上抛（算不出来不该盖住原始错误）')
}

{
  // 不传 at 时用 noteInbound 记的
  resetChatIdCache()
  noteInbound('JiYou', NOW)
  const c = makeMsg({ sessions: [{ id: 'chat-noted', name: '刚说过话', at: NOW - 2 * SEC }] })
  const mcpFor = makeMcpFor({ msg: c.client })
  const real = await anchorChatId({ plain: 'JiYou', mcpFor, log: silent })
  ok(real === 'chat-noted', '不传 at 时用 noteInbound 记下的时间')
}

// ────────────────────────────────────────────────────────────
// 四、lookupChatId：缓存 + 复用
// ────────────────────────────────────────────────────────────
{
  resetChatIdCache()
  const c = makeMsg({ sessions: [{ id: 'chat-A', name: '甲', at: NOW - 2 * SEC }] })
  const mcpFor = makeMcpFor({ msg: c.client })
  const first = await lookupChatId('JiYou', { mcpFor, at: NOW, log: silent })
  ok(first === 'chat-A', '算出来了')
  await lookupChatId('JiYou', { mcpFor, at: NOW, log: silent })
  await lookupChatId('JiYou', { mcpFor, at: NOW, log: silent })
  ok(c.calls.length === 1, '同一个值算过一次就记住，不再打会话列表')
}

{
  resetChatIdCache()
  const c = makeMsg({ sessions: [{ id: 'JiYou', name: '本来就是它', at: NOW - 2 * SEC }] })
  const mcpFor = makeMcpFor({ msg: c.client })
  const real = await lookupChatId('JiYou', { mcpFor, at: NOW, log: silent })
  ok(real === 'JiYou', '算出来等于自己时照原样返回（这个企业本来就没问题）')
  await lookupChatId('JiYou', { mcpFor, at: NOW, log: silent })
  ok(c.calls.length === 2, '等于自己的结果不缓存 —— 免得记住一个「不需要换算」的假结论')
}

// ────────────────────────────────────────────────────────────
// 五、withChatId：正常路径零额外请求 + 撞 40073 才算
// ────────────────────────────────────────────────────────────
{
  resetChatIdCache()
  const mcpFor = makeMcpFor({ msg: makeMsg().client })
  const tried = []
  const out = await withChatId(
    async (id) => { tried.push(id); return { ok: true, id } },
    { chatId: 'ordinary-chat', mcpFor, log: silent },
  )
  ok(out.ok === true && out.id === 'ordinary-chat', '不发错就照原样发出去')
  ok(tried.length === 1, '只调用了一次')
  ok(!mcpFor.asked.includes('msg'), '顺风顺水时根本不去碰会话列表 —— 这是「不影响现有企业」的关键')
}

{
  resetChatIdCache()
  const c = makeMsg({ sessions: [{ id: 'real-chat', name: '阿巴阿巴', at: NOW - 2 * SEC }] })
  const mcpFor = makeMcpFor({ msg: c.client })
  const tried = []
  const out = await withChatId(
    async (id) => {
      tried.push(id)
      if (id === 'JiYou') throw E40073()
      return { ok: true, id }
    },
    { chatId: 'JiYou', mcpFor, log: silent },
  )
  ok(out.ok === true, '撞上 40073 后换了 ID 重试成功')
  ok(tried.join(' → ') === 'JiYou → real-chat', `重试用的是算出来的值（实际 ${tried.join(' → ')}）`)
  ok(c.calls.length === 1, '只算一次')
}

{
  resetChatIdCache()
  const mcpFor = makeMcpFor({ msg: makeMsg({ sessions: [] }).client })
  const tried = []
  let caught = null
  try {
    await withChatId(
      async (id) => { tried.push(id); throw E40073() },
      { chatId: 'JiYou', mcpFor, log: silent },
    )
  } catch (e) { caught = e }
  ok(caught !== null, '算不出来就把错误抛上去（不能吞掉说「发好了」）')
  ok(isInvalidChatId(caught), '抛上去的仍是原来那个 40073，调用方能识别')
  ok(tried.length === 1, '没算出来就不拿原值再撞一次')
}

{
  resetChatIdCache()
  const mcpFor = makeMcpFor({ msg: makeMsg({ sessions: [] }).client })
  let caught = null
  try {
    await withChatId(async () => { throw err('网络超时', 'network') }, { chatId: 'x', mcpFor, log: silent })
  } catch (e) { caught = e }
  ok(caught?.message === '网络超时', '不是 chat_id 的错就原样往上抛，不折腾会话列表')
  ok(!mcpFor.asked.includes('msg'), '也不会白查一次会话列表')
}

// ────────────────────────────────────────────────────────────
// 六、trace 回执：调用方要能在成功日志里写出「实际发给了谁」
//    没有它，日志只能写回调里的原值，而原值可能根本不是真实会话 id ——
//    2026-11-28 珊瑚那台就是因为日志里看不出「换算后到底发给了谁」，
//    被别人的错报告带偏去怀疑 media_id 跨服务失效。
// ────────────────────────────────────────────────────────────
{
  resetChatIdCache()
  const mcpFor = makeMcpFor({ msg: makeMsg().client })
  const trace = { chatId: '', swapped: false }
  await withChatId(async (id) => ({ ok: true, id }), {
    chatId: 'ordinary-chat', mcpFor, log: silent, trace,
  })
  ok(trace.chatId === 'ordinary-chat', '顺风时回执写明用的是原值')
  ok(trace.swapped === false, '顺风时回执标明没换算过')
}

{
  resetChatIdCache()
  const c = makeMsg({ sessions: [{ id: 'real-chat', name: '阿巴阿巴', at: NOW - 2 * SEC }] })
  const mcpFor = makeMcpFor({ msg: c.client })
  const trace = { chatId: '', swapped: false }
  await withChatId(
    async (id) => { if (id === 'JiYou') throw E40073(); return { ok: true, id } },
    { chatId: 'JiYou', mcpFor, log: silent, trace },
  )
  ok(trace.chatId === 'real-chat', '算出来后回执给的是真实会话 id')
  ok(trace.swapped === true, '算出来后回执标明动过')
}

{
  resetChatIdCache()
  const mcpFor = makeMcpFor({ msg: makeMsg().client })
  const out = await withChatId(async (id) => ({ ok: true, id }), {
    chatId: 'ordinary-chat', mcpFor, log: silent,
  })
  ok(out.ok === true, '不传回执也照常工作（别把可选参数做成必需）')
}

// ────────────────────────────────────────────────────────────
// 七、别的模块不再各写一份：确认它们都用的是这一处
// ────────────────────────────────────────────────────────────
{
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const root = join(import.meta.dirname, '..')
  for (const f of ['src/wecom/outbound.js', 'src/chat/placeholder.js', 'src/tools/wecom.js', 'src/chat/backfill.js']) {
    const text = readFileSync(join(root, f), 'utf8')
    ok(/from '.*chatid\.js'/.test(text), `${f} 用的是统一的 chatid.js，没有各写一份`)
  }
  // 关键：不许再有人回去查通讯录。那条路会把消息发给错的人。
  for (const f of ['src/wecom/chatid.js', 'src/wecom/diagnose.js', 'src/wecom/outbound.js', 'src/chat/placeholder.js']) {
    const text = readFileSync(join(root, f), 'utf8')
    const code = text.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n')
    ok(!/contact_users_search/.test(code), `${f} 的代码里不再调 contact_users_search（按名字模糊搜会发错人）`)
  }
}

// ────────────────────────────────────────────────────────────
// 八、排查脚本不许有自己的一套判定
//
// 这里踩过一次：dev/diagnose-chatid.mjs 原来自己写了一套结论，插件那边修好后
// 它没跟上，于是同一个问题两处给出互相矛盾的答案 —— 而且它推荐的那条退路
// （改走被动回复发图）早在真机上证伪了（40007 invalid media_id）。
// 离线脚本存在的理由只是「插件没跑起来时还能读磁盘上的配置」，
// 判定必须来自 src/wecom/diagnose.js，否则迟早再漂一次。
// ────────────────────────────────────────────────────────────
{
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const root = join(import.meta.dirname, '..')
  const text = readFileSync(join(root, 'dev/diagnose-chatid.mjs'), 'utf8')

  ok(/from '\.\.\/src\/wecom\/diagnose\.js'/.test(text) || /import\('\.\.\/src\/wecom\/diagnose\.js'\)/.test(text),
    '离线排查脚本调的是 src/wecom/diagnose.js')
  ok(!/classify\s*\(/.test(text), '离线脚本里没有自己的 classify（判定不许重写）')
  ok(!/line\([^)]*改走被动回复/.test(text), '输出文案里不再推荐「改走被动回复发图」那条已被证伪的路')
  ok(!/line\([^)]*直接传 userid 一般能过/.test(text), '输出文案里不再给出「直接传 userid 一般能过」这种没验证的结论')
  ok(/只读|不发送/.test(text), '脚本自己写明是只读的')
}

// ────────────────────────────────────────────────────────────
// ⑨ 换算结果要落盘（2026-12-01 加的）
//
// 真机症状：重启插件后从侧栏点开历史会话，图和文件发不出去。
// 原因：换算靠「这个人最近 10 分钟内给我发过消息」，重启后这个前提没了，
// 从侧栏进压根没有新消息，锚定永远算不出来。
// 但「这个人的会话 ID 是什么」在企业里是稳定的 —— 成功过一次就该记住。
// ────────────────────────────────────────────────────────────
{
  const { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  // 单独起一个进程跑，才能拿到「新 DSH_HOME 下重新 import」的干净状态
  const home = mkdtempSync(join(tmpdir(), 'wecom-chatid-disk-'))
  const script = join(home, 'probe.mjs')
  const src = join(import.meta.dirname, '..', 'src', 'wecom', 'chatid.js')
  writeFileSync(script, `
    process.env.DSH_HOME = ${JSON.stringify(home)}
    const { lookupChatId, hydrateChatIds, resetChatIdCache } = await import(${JSON.stringify('file://' + src)})
    const out = {}
    const SEC = 1000
    const stamp = (ms) => {
      const d = new Date(ms)
      const p = (n) => String(n).padStart(2, '0')
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
    }
    const NOW = Date.now()
    const mcpFor = async () => ({
      call: async () => ({ sessions: [
        { chat_id: 'chatX', chat_name: '阿巴阿巴', chat_type: 'single', last_msg_time: stamp(NOW - 2000) },
      ] }),
    })
    out.first = await lookupChatId('JiYou', { at: NOW, mcpFor, log: () => {} })
    resetChatIdCache({ keepSeen: true })   // 只清内存，盘上那份还在
    out.fromDisk = await lookupChatId('JiYou', { mcpFor, log: () => {} })  // 不给 at、不给 seen → 只能靠盘
    resetChatIdCache({ keepSeen: true })
    out.reloaded = hydrateChatIds({ log: () => {} })
    out.afterHydrate = await lookupChatId('JiYou', { mcpFor, log: () => {} })
    console.log(JSON.stringify(out))
  `, 'utf8')

  const { execFileSync } = await import('node:child_process')
  let out = {}
  try {
    const text = execFileSync(process.execPath, [script], { encoding: 'utf8', cwd: home })
    out = JSON.parse(text.trim().split('\n').pop())
  } catch (error) {
    out = { error: String(error.message) }
  }

  ok(out.first === 'chatX', '换算成功一次', JSON.stringify(out))
  ok(out.fromDisk === 'chatX', '清掉内存后靠盘上那份还能换算（重启后的真实场景）', JSON.stringify(out))
  ok(out.reloaded === 1, 'hydrateChatIds 载入了 1 条', JSON.stringify(out))
  ok(out.afterHydrate === 'chatX', '载入之后直接命中', JSON.stringify(out))

  const file = join(home, 'plugins-data', 'wecom-bot', 'chatids.json')
  ok(existsSync(file), '换算表落在 plugins-data/wecom-bot/chatids.json')
  let saved = {}
  try { saved = JSON.parse(readFileSync(file, 'utf8')) } catch {}
  ok(saved?.chats?.JiYou === 'chatX', '存的是 { chats: { 明文: 真实 id } }', JSON.stringify(saved))
  rmSync(home, { recursive: true, force: true })
}

// ────────────────────────────────────────────────────────────
// ⑩ 记错的换算要能自己长回来（2026-12-01 真机卡死的那个）
//
// 现场：换算表里被写进了「JiYou → real-chat」这种假值（测试污染）。
// 之后每次发图都带着它 → 企微报「非法的 chat_id」→ 进重试路径 →
// lookupChatId 从表里查回同一个假值 → real === chatId 直接放弃。
// 于是人怎么重试都发不出去，日志里只有「非法的 chat_id」，
// 唯一的出路是有人手动去改 chatids.json —— 这不叫能自愈。
//
// 这里的规矩：**服务端说这个 id 不合法，那所有指着它的映射都是错的**，
// 删掉，让下一次重新锚定。表是缓存，不是圣旨。
// ────────────────────────────────────────────────────────────
{
  const { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const home = mkdtempSync(join(tmpdir(), 'wecom-chatid-heal-'))
  const script = join(home, 'probe.mjs')
  const src = join(import.meta.dirname, '..', 'src', 'wecom', 'chatid.js')
  writeFileSync(script, `
    process.env.DSH_HOME = ${JSON.stringify(home)}
    const { withChatId } = await import(${JSON.stringify('file://' + src)})
    const bad = (id) => Object.assign(new Error("非法的 'chat_id'"), { code: 40073 })
    const SEC = 1000
    const stamp = (ms) => {
      const d = new Date(ms)
      const p = (n) => String(n).padStart(2, '0')
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
    }
    const NOW = Date.now()
    const mcpFor = async () => ({
      call: async () => ({ sessions: [
        { chat_id: 'right-chat', chat_name: '阿巴阿巴', chat_type: 'single', last_msg_time: stamp(NOW - 2000) },
      ] }),
    })
    const out = { tried: [] }
    // 第一次：表里还没有坏值，正常换算并成功
    out.tried.push(await withChatId(async (id) => {
      if (id !== 'right-chat') throw bad(id)
      return 'ok1'
    }, { chatId: 'JiYou', mcpFor, log: () => {} }))

    // 现在把盘上的值弄坏，模拟「表被污染了」，再发一次 —— 必须能自己救回来
    const { existsSync, writeFileSync: w, mkdirSync: mk } = await import('node:fs')
    const { join: j } = await import('node:path')
    const dir = j(process.env.DSH_HOME, 'plugins-data', 'wecom-bot')
    if (!existsSync(dir)) mk(dir, { recursive: true })
    w(j(dir, 'chatids.json'), JSON.stringify({ chats: { JiYou: 'broken-chat' } }))

    const { hydrateChatIds, resetChatIdCache } = await import(${JSON.stringify('file://' + src)})
    resetChatIdCache({ keepSeen: true })
    hydrateChatIds({ log: () => {} })   // 重新载入那张被污染的表
    try {
      out.tried.push(await withChatId(async (id) => {
        if (id !== 'right-chat') throw bad(id)
        return 'ok2'
      }, { chatId: 'JiYou', mcpFor, log: () => {} }))
    } catch (error) {
      out.error = error.message
    }
    const raw = JSON.parse((await import('node:fs')).readFileSync(j(dir, 'chatids.json'), 'utf8'))
    out.afterHeal = raw.chats?.JiYou || ''
    console.log(JSON.stringify(out))
  `, 'utf8')

  const { execFileSync } = await import('node:child_process')
  let out = {}
  try {
    const text = execFileSync(process.execPath, [script], { encoding: 'utf8', cwd: home })
    out = JSON.parse(text.trim().split('\n').pop())
  } catch (error) {
    out = { error: String(error.message) }
  }

  ok(out.tried?.[0] === 'ok1', '第一次正常换算并发出去', JSON.stringify(out))
  ok(out.tried?.[1] === 'ok2', '表里存着错值时，仍能自己救回来发出去（不是一直错到有人手动改文件）', JSON.stringify(out))
  ok(out.afterHeal === 'right-chat', '坏值已被换成算出来的真值（自愈后写回盘）', JSON.stringify(out))
  rmSync(home, { recursive: true, force: true })
}

// ────────────────────────────────────────────────────────────
// 六、一个会话不能属于两个人（2026-12-12 真机：铁子发文件进了祖银的窗口）
//
// 现场：chatids.json 里 JiYou 和铁子的 userid 指向同一个 chat_id。
// 根因是时间锚定把铁子算成了祖银 —— 接口全程成功，没有任何报错，
// 只有「文件发错人」这一个后果。所以这一节守的是：
//   1. 已被别人占用的会话，不能再算给第二个人（跳过，找自己的）
//   2. 找不到自己的，宁可返回空（发不出去），也不发错人
//   3. 盘上已有的「一对多」脏数据，启动时要自检清掉
// ────────────────────────────────────────────────────────────
{
  const fs = await import('node:fs')
  const { join } = await import('node:path')
  const { DATA_DIR } = await import('../src/core/config.js')
  const MAP_FILE = join(DATA_DIR, 'chatids.json')

  // 先让祖银正常换算一次，把 chat-A 记到他名下
  resetChatIdCache({ keepDisk: false })
  noteInbound('JiYou', NOW, true)
  const c0 = makeMsg({ sessions: [{ id: 'chat-A', name: '阿巴阿巴', at: NOW - 2 * SEC }] })
  const ji = await lookupChatId('JiYou', { mcpFor: makeMcpFor({ msg: c0.client }), log: silent })
  ok(ji === 'chat-A', '先让主人在 chat-A 正常换算一次', `实际 ${ji}`)

  // 铁子发消息：他自己的会话更旧（40 秒），祖银那条更新（2 秒）——
  // 这正是真机现场：只按时间取最近的，就会把他算成祖银。
  noteInbound('tiezi', NOW, true)
  const c1 = makeMsg({
    sessions: [
      { id: 'chat-A', name: '阿巴阿巴', at: NOW - 2 * SEC },
      { id: 'chat-B', name: '叽里呱啦', at: NOW - 40 * SEC },
    ],
  })
  const chose = await lookupChatId('tiezi', { mcpFor: makeMcpFor({ msg: c1.client }), log: silent })
  ok(chose === 'chat-B', '已被别人占用的会话要跳过，改选他自己的', `实际 ${chose}`)

  // 只剩别人的会话：必须算不出来，绝不能发到别人那里
  resetChatIdCache({ keepDisk: false })
  noteInbound('JiYou', NOW, true)
  const c2 = makeMsg({ sessions: [{ id: 'chat-A', name: '阿巴阿巴', at: NOW - 2 * SEC }] })
  await lookupChatId('JiYou', { mcpFor: makeMcpFor({ msg: c2.client }), log: silent })
  noteInbound('tiezi', NOW, true)
  const c3 = makeMsg({ sessions: [{ id: 'chat-A', name: '阿巴阿巴', at: NOW - 2 * SEC }] })
  const none = await lookupChatId('tiezi', { mcpFor: makeMcpFor({ msg: c3.client }), log: silent })
  ok(none === '', '只剩别人的会话时，宁可发不出去也不发错人', `实际 ${none}`)
  const disk = JSON.parse(fs.readFileSync(MAP_FILE, 'utf8')).chats || {}
  ok(!disk.tiezi, '算不出来时什么都不写盘', JSON.stringify(disk))

  // 盘上已经是一对多的脏数据（真机现状）：启动自检要清掉
  fs.mkdirSync(DATA_DIR, { recursive: true })
  fs.writeFileSync(MAP_FILE, JSON.stringify({ chats: { JiYou: 'chat-A', tiezi: 'chat-A' } }), 'utf8')
  resetChatIdCache({ keepDisk: true })
  const loaded = hydrateChatIds({ log: silent })
  ok(loaded === 0, '一对多的记录一条都不载入', `实际 ${loaded}`)
  const healed = JSON.parse(fs.readFileSync(MAP_FILE, 'utf8')).chats || {}
  ok(Object.keys(healed).length === 0, '并且从盘上清掉，等各自重新算', JSON.stringify(healed))
}

console.log(`\n结果：${pass} 通过，${fail} 失败`)
process.exit(fail ? 1 : 0)
