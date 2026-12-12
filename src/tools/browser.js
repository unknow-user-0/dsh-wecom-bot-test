// 网页操作工具：给模型一套「看得见、点得动」的手。
//
// 为什么不让模型自己写脚本：企微会话给的是 social preset（没有 shell），
// 而 TMS / ERP / 网店后台这些系统必须真点真填。所以操作全在这里做成工具，
// 模型按「读页面 → 列控件 → 点击/输入 → 再读页面确认」的顺序用。
//
// 安全边界（写死，不做成配置）：这些工具只在**管理员私聊档位**挂载（见 host.js mountTools）。
// 群里和陌生人永远拿不到这些东西。

import { Buffer } from 'node:buffer'
import { defineTool, str, int } from './define.js'

// ── 返回体怎么交回给模型 ─────────────────────────────────────
//
// 这里所有工具都自己写 render：默认 render 只回「✓ / message」，而 readPage 的
// 结果是 {url,title,text,...}、没有 message —— 于是整页正文被丢掉，模型只看到 ✓，
// 以为读到了、其实什么都没拿到。别删这几个 render。

function fmtSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '?'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1048576).toFixed(1)} MB`
}

/** readPage 的返回值 → 人话。正文空着也要说清为什么空，别让模型瞎猜。 */
function pageText(v, lead) {
  const lines = []
  if (lead) lines.push(lead)
  if (v?.title) lines.push(`标题：${v.title}`)
  if (v?.url) lines.push(`地址：${v.url}`)
  const text = String(v?.text || '').trim()
  lines.push('')
  lines.push(text || '（这一块没读到文字：可能是空白页、内容在 iframe 里、或者页面还没加载完 / 需要登录）')
  if (v?.truncated) {
    lines.push('')
    lines.push(`…正文共 ${v.length ?? '?'} 字，已截断。要更多就调大 max_chars（最大 30000），或用 selector 只读某一块。`)
  }
  return lines.join('\n')
}

/** 统一：失败走 ✗，成功走 pageText。 */
function pageRender(lead) {
  return (_args, value) => {
    if (!value || value.ok === false) return [{ type: 'text', text: '✗ ' + ((value && value.message) || '没成功') }]
    return [{ type: 'text', text: pageText(value, lead) }]
  }
}

/**
 * 读页面，但正文为空时多等两轮。
 *
 * 为什么需要：CDP 的 load 事件只代表 HTML+资源到齐，SPA（学习强国、不少后台）的正文
 * 是之后 React/Vue 再渲染的。刚 goto 完立刻读，拿到的就是 length=0 —— 实测学习强国
 * 立刻读是 0 字、等 3 秒是 6000 多字。这里只在空的时候补等，有内容就立刻返回，不拖慢。
 */
async function readSettled(b, opts = {}) {
  let page = await b.readPage(opts)
  if (String(page?.text || '').trim()) return page
  for (const ms of [1200, 2500]) {
    await new Promise((r) => setTimeout(r, ms))
    page = await b.readPage(opts)
    if (String(page?.text || '').trim()) return page
  }
  return page
}


/**
 * @param {object} d deps
 * @param {Function} d.getBrowser  () => browser manager
 * @param {Function} d.getConfig
 * @param {object}   d.log
 */
export function buildBrowserTools(d) {
  const { getBrowser, getConfig } = d
  const tools = []
  const cfg = () => getConfig()
  const bm = () => getBrowser()

  async function ready() {
    if (!cfg().features?.browser || cfg().features.browser === 'off') throw new Error('网页操作能力没开（管理员在面板里打开「浏览器操作」）')
    const m = bm()
    if (!m) throw new Error('浏览器没初始化')
    const r = await m.ensure()
    if (!r.ok) throw new Error(r.message || '浏览器没起来')
    return m.get()
  }

  tools.push(defineTool({
    name: 'browser_open',
    description: '打开（或接回）网页操作专用的浏览器。第一次用其它 browser_* 工具时会自动打开，这个工具用来手动确认浏览器起来了、看登录态。',
    properties: {},
    execute: async () => {
      const b = await ready()
      const st = bm().status()
      return {
        ok: true,
        browserPath: st.browserPath,
        headless: st.headless,
        cookies: st.cookies,
        sites: st.sites,
      }
    },
    render: (_args, v) => {
      if (!v || v.ok === false) return [{ type: 'text', text: '✗ ' + ((v && v.message) || '没起来') }]
      // status() 里 cookies 是 { saved, count, savedAt }、sites 是数量，别当数组用
      const ck = v.cookies && typeof v.cookies === 'object' ? (v.cookies.count ?? 0) : (v.cookies ?? 0)
      const sites = typeof v.sites === 'number' ? v.sites : (Array.isArray(v.sites) ? v.sites.length : 0)
      const lines = [
        `浏览器已就绪：${v.browserPath || '?'}`,
        `窗口模式：${v.headless ? '无头（看不见）' : '可见'}`,
        `登录态 cookie：${ck} 条`,
        `配好的站点：${sites} 个${sites ? '（要名单用 browser_site action=list）' : ''}`,
      ]
      return [{ type: 'text', text: lines.join('\n') }]
    },
  }))

  tools.push(defineTool({
    name: 'browser_goto',
    description: '在专用浏览器里打开一个网址，等页面加载完。返回标题、地址、正文摘要。',
    properties: {
      url: str('完整网址，要以 http:// 或 https:// 开头'),
      wait_ms: int('最多等多久加载（毫秒），默认 15000'),
    },
    required: ['url'],
    execute: async (args) => {
      const b = await ready()
      const url = String(args.url || '').trim()
      if (!/^https?:\/\//i.test(url)) throw new Error('网址要以 http:// 或 https:// 开头')
      await b.goto(url, Math.min(Math.max(Number(args.wait_ms) || 15000, 1000), 60000))
      return { ok: true, ...(await readSettled(b, { maxChars: 3000 })) }
    },
    render: pageRender('页面已打开'),
  }))

  tools.push(defineTool({
    name: 'browser_read',
    description: '读当前页面的正文（纯文本）。默认返回 6000 字，超了会标 truncated=true，可以调大 max_chars 再读一次，或用 selector 只读某一块。',
    properties: {
      selector: str('可选，CSS 选择器，只读这一块（比如 #main、.content）'),
      max_chars: int('最多返回多少字，默认 6000，最大 30000'),
    },
    execute: async (args) => {
      const b = await ready()
      return { ok: true, ...(await b.readPage({ selector: args.selector, maxChars: args.max_chars })) }
    },
    render: pageRender('当前页面'),
  }))

  tools.push(defineTool({
    name: 'browser_controls',
    description: '列出当前页面上能点、能填的元素（按钮/链接/输入框/下拉框），带文字和 name/id/href。不知道点哪儿时先调这个。',
    properties: { limit: int('最多列多少个，默认 60，最大 300') },
    execute: async (args) => {
      const b = await ready()
      const list = await b.readControls({ limit: args.limit })
      return { ok: true, count: list.length, controls: list }
    },
    render: (_args, v) => {
      if (!v || v.ok === false) return [{ type: 'text', text: '✗ ' + ((v && v.message) || '没列出来') }]
      const list = Array.isArray(v.controls) ? v.controls : []
      if (!list.length) return [{ type: 'text', text: '页面上没找到可点/可填的元素（可能是空白页或页面还没加载完）' }]
      const lines = [`共 ${list.length} 个可操作元素：`]
      list.forEach((c, i) => {
        const bits = [c.tag || '?']
        if (c.type) bits.push(`type=${c.type}`)
        if (c.text) bits.push(`「${c.text}」`)
        if (c.name) bits.push(`name=${c.name}`)
        if (c.id) bits.push(`#${c.id}`)
        if (c.href) bits.push(c.href)
        lines.push(`${i + 1}. ${bits.join(' ')}`)
      })
      return [{ type: 'text', text: lines.join('\n') }]
    },
  }))

  tools.push(defineTool({
    name: 'browser_click',
    description: '点页面上的元素。三种方式任选其一：按文字点（text，最常用）、按 CSS 选择器点（selector）。点完默认等 800ms 让页面反应。',
    properties: {
      text: str('按钮/链接上的文字，支持「包含」匹配'),
      selector: str('CSS 选择器，比如 #submit、button.login'),
      wait_ms: int('点完等多久（毫秒），默认 800'),
    },
    execute: async (args) => {
      const b = await ready()
      const wait = Math.min(Math.max(Number(args.wait_ms) || 800, 0), 30000)
      let how = ''
      if (args.text) {
        const hit = await b.pressText(String(args.text))
        if (!hit) return { ok: false, message: `页面上没找到文字是「${args.text}」的可点元素` }
        how = `text:${hit}`
      } else if (args.selector) {
        const ok = await b.press(String(args.selector))
        if (!ok) return { ok: false, message: `页面上没找到 ${args.selector}` }
        how = `selector:${args.selector}`
      } else {
        throw new Error('要给 text 或 selector')
      }
      if (wait) await new Promise((r) => setTimeout(r, wait))
      return { ok: true, by: how, ...(await readSettled(b, { maxChars: 1500 })) }
    },
    render: pageRender('点完了，页面现在是这样'),
  }))

  tools.push(defineTool({
    name: 'browser_type',
    description: '往页面里填字。先按 selector 点中那个输入框，再清空、再打字（富文本编辑器也认）。不传 selector 就往当前焦点里打。',
    properties: {
      text: str('要填的内容'),
      selector: str('可选，要填的输入框的 CSS 选择器；不传就往当前焦点打'),
      enter: bool('填完是否回车，默认否'),
    },
    required: ['text'],
    execute: async (args) => {
      const b = await ready()
      let ok = true
      if (args.selector) ok = await b.typeInto(String(args.selector), String(args.text))
      else await b.type(String(args.text))
      if (!ok) return { ok: false, message: `页面上没找到 ${args.selector}` }
      if (args.enter) await b.pressEnter()
      return { ok: true }
    },
    render: (args, v) => [{ type: 'text', text: v?.ok === false ? '✗ ' + v.message : `✓ 已填入 ${String(args?.text ?? '').slice(0, 40)}${args?.enter ? ' 并回车' : ''}` }],
  }))

  tools.push(defineTool({
    name: 'browser_screenshot',
    description: '截当前页面一张图（PNG）。用来确认页面对不对、有没有弹出验证码/确认框。返回的图会附在会话里。',
    properties: {},
    slow: '我截个图看看。',
    execute: async (_args, exec) => {
      const b = await ready()
      const dataUrl = await b.screenshot()
      if (!dataUrl) throw new Error('截图失败（浏览器没返回图）')
      const m = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(dataUrl)
      if (!m) return { ok: false, message: '截图返回的格式不认识，不是 data:image/...;base64' }
      const attachments = exec?.agent?.ctx?.get?.('attachments') ?? null
      if (!attachments?.saveImage) {
        return { ok: false, message: '这个会话拿不到图片服务，截了的图存不下来（页面文字可以先用 browser_read 读）' }
      }
      let ref = null
      try {
        ref = await attachments.saveImage({
          data: Buffer.from(m[2], 'base64'),
          mediaType: m[1].toLowerCase(),
          name: `screenshot-${Date.now()}.${m[1].toLowerCase() === 'image/jpeg' ? 'jpg' : 'png'}`,
        })
      } catch (error) {
        return { ok: false, message: `截图交给内核没成功：${error.message}` }
      }
      return {
        ok: true,
        image: {
          attachmentId: ref.attachmentId,
          mediaType: ref.mediaType,
          bytes: ref.bytes,
          width: ref.width,
          height: ref.height,
          ...(ref.name === undefined ? {} : { name: ref.name }),
        },
        message: `截了一张图（${ref.width}x${ref.height}）`,
      }
    },
    render: (_args, v) => {
      if (!v || v.ok === false) return [{ type: 'text', text: '✗ ' + ((v && v.message) || '没截到') }]
      const im = v.image
      if (!im) return [{ type: 'text', text: v.message || '✓' }]
      return [
        { type: 'text', text: `<type>image</type>\n${im.mediaType} image, ${im.width}x${im.height} px, ${fmtSize(im.bytes)}` },
        { type: 'image', attachment: im },
      ]
    },
  }))

  tools.push(defineTool({
    name: 'browser_wait_response',
    description: '等某个接口返回，用来确认「提交到底成功没有」。用法：先说要做的事，再点，再等。返回状态码和 JSON。',
    properties: {
      url_pattern: str('接口地址的正则片段，比如 /api/save、ShipApply/add'),
      timeout_ms: int('最多等多久（毫秒），默认 15000'),
      action_text: str('可选：等待期间要点的按钮文字（省一次工具调用）'),
    },
    required: ['url_pattern'],
    execute: async (args) => {
      const b = await ready()
      let re
      try { re = new RegExp(String(args.url_pattern)) } catch { throw new Error('url_pattern 不是合法正则') }
      const pending = b.waitResponse(re, Math.min(Math.max(Number(args.timeout_ms) || 15000, 1000), 120000))
      if (args.action_text) {
        await new Promise((r) => setTimeout(r, 150))
        await b.pressText(String(args.action_text))
      }
      const r = await pending
      if (!r) return { ok: false, message: '等超时了，没等到这个接口' }
      return { ok: true, status: r.status, url: r.url, json: r.json }
    },
    render: (_args, v) => {
      if (!v || v.ok === false) return [{ type: 'text', text: '✗ ' + ((v && v.message) || '没等到') }]
      let body = ''
      if (v.json !== null && v.json !== undefined) {
        try { body = JSON.stringify(v.json, null, 1) } catch { body = String(v.json) }
      }
      if (body.length > 6000) body = `${body.slice(0, 6000)}\n…（接口返回太长，已截断）`
      return [{
        type: 'text',
        text: [`接口回来了：HTTP ${v.status}`, `地址：${v.url}`, '', body || '（响应体是空的，或者不是 JSON）'].join('\n'),
      }]
    },
  }))

  tools.push(defineTool({
    name: 'browser_site',
    description: '常用网站清单：action=list 列出管理员配好的站点；action=open 按名字打开（自动带上登录态）。',
    properties: {
      action: str('list（默认）或 open'),
      name: str('要打开的站点名字（action=open 时必填）'),
    },
    execute: async (args) => {
      const m = bm()
      const action = String(args.action || 'list')
      if (action === 'list') return { ok: true, sites: m.listSites() }
      if (action === 'open') {
        const site = m.listSites().find((s) => s.name === args.name || s.id === args.name)
        if (!site) return { ok: false, message: `没有叫「${args.name}」的站点，先 action=list 看看有哪些` }
        const b = await ready()
        await b.goto(site.url)
        return { ok: true, site: site.name, ...(await readSettled(b, { maxChars: 2500 })) }
      }
      throw new Error('action 只能是 list 或 open')
    },
    render: (args, v) => {
      if (!v || v.ok === false) return [{ type: 'text', text: '✗ ' + ((v && v.message) || '没成功') }]
      if (!args?.name || String(args.action || 'list') === 'list') {
        const sites = Array.isArray(v.sites) ? v.sites : []
        if (!sites.length) return [{ type: 'text', text: '还没配站点（管理员在面板「功能 → 浏览器」里加）' }]
        return [{ type: 'text', text: '配好的站点：\n' + sites.map((s) => `· ${s.name || s.id}  ${s.url || ''}`).join('\n') }]
      }
      return [{ type: 'text', text: pageText(v, `打开了站点「${v.site || args.name}」`) }]
    },
  }))

  return tools
}

function bool(description) {
  return { type: 'boolean', description }
}
