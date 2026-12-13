// 假宿主：照着 DSH 的 Cordis ctx 形状造一个，用来在不装进 DSH 的情况下跑通插件
//
// 目的：能在本机直接跑 apply()，喂假的企微帧进去，看它走到哪一步、
// 工具挂上了没、回复内容对不对。真机联调前先用它把逻辑跑通。

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function createFakeHost(opts = {}) {
  const effects = []
  const routes = new Map()
  const log = []
  const sessions = new Map()      // sessionId → { events: [], appended: [], prompts: [] }
  const variables = new Map()
  const tools = new Map()
  const restricts = []
  const createCalls = []
  // 全局轮次序号：turnPlan 按它取结果（跨会话连续编号，见 followup 里的说明）
  let turnSeq = 0

  const ctx = {
    effect(fn, label) {
      let off
      try { off = fn() } catch (error) { throw error }
      effects.push({ off, label })
      return () => { try { if (typeof off === 'function') off() } catch {} }
    },
    on(event, fn) {
      const key = 'on:' + event
      if (!listeners.has(key)) listeners.set(key, [])
      listeners.get(key).push(fn)
      return () => {
        const arr = listeners.get(key) || []
        const i = arr.indexOf(fn)
        if (i >= 0) arr.splice(i, 1)
      }
    },
    get(name) { return services[name] || null },
    provide() {},
    // ---- webServer ----
    // ⚠ 必须跟真宿主一样区分 exact / prefix：真宿主的匹配是
    //   `exact.get(pathname)` 先查，再遍历 prefix（且要求 `pathname === prefix
    //    || pathname.startsWith(prefix + '/')`，**注意外加的那个斜杠**，所以
    //   prefix 本身不会命中自己的前缀规则）。
    //   以前这里不分 kind 一律精确匹配 → 兜底路由永远轮不到，
    //   「调一个不存在的接口，看它怎么说」这种测试根本测不到真身。
    webServer: {
      register(route) {
        routes.set(route.path, { ...route, kind: route.kind || 'exact' })
        return () => routes.delete(route.path)
      },
    },
    // ---- systemPrompt ----
    systemPrompt: {
      variable(name, fn) { variables.set(name, fn); return () => variables.delete(name) },
      context() { return () => {} },
    },
    // ---- sessionPersistence ----
    sessionPersistence: {
      async open(id, access) {
        const rec = ensureSession(id)
        rec.openAccess = access
        return {
          id,
          access,
          async append(events) { for (const e of [].concat(events)) rec.events.push(e) },
          async flush() {},
          async close() {},
        }
      },
    },
    // ---- sessionController ----
    sessionController: {
      async create({ workspaceId, agentPreset }) {
        const sid = 'sess-' + Math.random().toString(36).slice(2, 10)
        createCalls.push({ workspaceId, agentPreset, sessionId: sid })
        ensureSession(sid, { preset: agentPreset })
        return { sessionId: sid }
      },
      async rename({ sessionId, title }) { const r = ensureSession(sessionId); r.title = title },
      async resolveAgent(sid) {
        const r = ensureSession(sid)
        return { agent: r.agent }
      },
    },
    // ---- workspaceRegistry ----
    workspaceRegistry: {
      async list() { return [{ id: 'ws-1', title: '企业微信 · AI', path: '/tmp/x' }] },
      async create({ title, dir }) { return { id: 'ws-1', title, path: dir } },
      archivedSessionIds: [],
      async archiveSession() {},
    },
    // ---- agents ----
    agents: { get: (sid) => ensureSession(sid).agent },
    // ---- sessions ----
    sessions: { async flush() {} },
    // ---- attachments ----
    attachments: {
      async admitPromptContent(content) { return content },
      async saveImage() { return { id: 'img-1' } },
    },
    // ---- tools ----
    // 跟真的一模一样地挡同名注册：真 dsh-tools 的 NamedEntries.insert 遇同名直接抛
    // 「tool "x" is already registered in this scope」。这里以前是静默覆盖，
    // 于是「并发挂同一批工具」这个 bug 测试永远抓不到。
    tools: {
      register(tool) {
        if (tools.has(tool.name)) throw new Error(`tool "${tool.name}" is already registered in this scope`)
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
      restrict(filter) {
        const rec = { filter, active: true }
        restricts.push(rec)
        return () => { rec.active = false }
      },
    },
  }

  const listeners = new Map()
  const services = {}
  // 让测试能注入服务（llm / agentDefaultModel 这类）。
  // 不注入时 ctx.get(name) 拿到 null，跟真环境里「没装那个插件」一样。
  for (const [k, v] of Object.entries(opts.services || {})) services[k] = v
  function ensureSession(id, extra = {}) {
    if (!sessions.has(id)) {
      const promptReply = { text: opts.replyText ?? '好的' }
      const rec = {
        id, events: [], prompts: [], steers: [], title: '',
        agent: {
          id,
          session: { id },
          ctx: { tools: ctx.tools },
          async followup(message) {
            rec.prompts.push(message)
            // 模拟模型跑一轮：先回 assistant/message，再 turn/end
            const turn = rec.prompts.length
            // turnPlan 按「全局第几轮」给结果（不是每个会话各算各的）——
            // 要测「第一轮失败 → 换会话 → 重放那一轮成功」，第二轮的序号必须接着算，
            // 否则新会话又从第 1 轮开始，会一直拿到失败配置、无限重开。
            turnSeq += 1
            const planned = Array.isArray(opts.turnPlan)
              ? (opts.turnPlan[turnSeq - 1] || opts.turnPlan[opts.turnPlan.length - 1])
              : null
            const reason = planned || { kind: opts.turnEnd ?? 'completed' }
            emit('session/event', rec.agent.session, {
              type: 'assistant/message',
              data: { turn, message: { content: [{ type: 'text', text: opts.replyText ?? '好的' }] } },
            })
            emit('session/event', rec.agent.session, {
              type: 'turn/end',
              data: { turn, reason },
            })
          },
          async steer(message) { rec.steers.push(message) },
        },
      }
      sessions.set(id, rec)
    }
    return sessions.get(id)
  }

  function emit(event, session, payload) {
    for (const fn of listeners.get('on:' + event) || []) {
      try { fn(session, payload) } catch (error) { log.push('EMIT ERROR: ' + error.message) }
    }
  }

  // 按真宿主的规则找路由（@deepseek-ai/dsh-host-webserver/src/index.ts 的 match）：
  //   exact 先查 pathname 原文；没有再遍历 prefix，且要求
  //   `pathname === prefix || pathname.startsWith(prefix + '/')` —— 注意那个外加的
  //   斜杠：prefix 本身不会命中自己的前缀规则。
  // 两者都没有才是「没有这个接口」。
  //
  // 早先这里只做 `routes.get(name)` 精确查表，于是插件注册的兜底 prefix 路由
  // 永远轮不到，「调一个不存在的接口看看它说什么」这类测试根本测不到真身
  // （实测拿到的是假宿主的 'no route ...'，不是插件自己的话）。
  function matchRoute(name) {
    const exact = routes.get(name)
    if (exact && exact.kind !== 'prefix') return exact
    let best = null
    for (const r of routes.values()) {
      if (r.kind !== 'prefix') continue
      const p = r.path
      if (name !== p && !name.startsWith(p + '/')) continue
      if (!best || p.length > best.path.length) best = r
    }
    return best
  }

  return {
    ctx, routes, sessions, variables, tools, restricts, createCalls, log, listeners,
    get service() { return services },
    /** 测试用：后注入/替换服务（比如临时把 llm 换成一个会抛错的假货） */
    inject(name, value) { services[name] = value; ctx[name] = value },
    callRoute(path, body) {
      // 按路径名查路由，查询串留给 handler 自己用（真宿主就是这么匹配的：
      // src/host.js 里 route('/memory') 是精确路径，但客户端调的是 /memory?q=xx，
      // 面板能按关键词搜记忆就说明查询串不参与匹配）。
      // 早先这里拿整个 path 去 get，带 ? 的调用一律报「没有这个接口」——
      // 于是「接口存在」这类断言全绿，实际功能一次都没被测到。
      let name = path
      try { name = new URL('http://x' + path).pathname } catch {}
      const r = matchRoute(name)
      if (!r) return Promise.resolve({ ok: false, message: 'no route ' + path })
      const req = { url: 'http://x' + path }
      if (body) req[Symbol.asyncIterator] = async function* () { yield Buffer.from(JSON.stringify(body)) }
      else req[Symbol.asyncIterator] = async function* () {}
      return new Promise((resolve) => {
        const res = {
          statusCode: 0, headers: {}, body: '',
          setHeader(k, v) { this.headers[k] = v },
          end(b) { resolve(JSON.parse(String(b))) },
        }
        r.handler(req, res)
      })
    },
  }
}
