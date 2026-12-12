// 工具的写法
//
// 和 @deepseek-ai/dsh-tools 的 defineTool 产物同形：parameters / output.schema 都是 JSON Schema。
// 注意 host 只认这些 schema 子集：string / number / integer / boolean / null / array(items) /
// object(properties, additionalProperties) / json / oneOf。**minimum / maximum / pattern /
// maxItems / minLength / format 一律不被支持**，写了也不会生效，不要依赖它们做校验。
//
// render 可选：工具要把图片之类的内容块放进结果时自己传。
// 不传就走下面的默认 render —— 注意它不再是「只回一个 ✓」了：
// 那样会把返回体里的 title / text / controls 全丢掉，模型看到 ✓ 以为读到了、
// 实际一个字节都没拿到（browser_* 三件套在 2026-12 就是这么坏的）。

// 默认 render 不往文本里塞的大字段：dataUrl 是整张图的 base64，塞进去就是几 MB。
const RENDER_SKIP = new Set(['ok', 'message', 'dataUrl'])
const RENDER_MAX = 4000

function summarized(value) {
  const out = {}
  for (const [k, v] of Object.entries(value || {})) {
    if (RENDER_SKIP.has(k) || v === undefined || v === null) continue
    if (typeof v === 'string') {
      const s = v.trim()
      if (!s) continue
      out[k] = s.length > RENDER_MAX ? `${s.slice(0, RENDER_MAX)}…（共 ${s.length} 字，已截断）` : s
    } else {
      out[k] = v
    }
  }
  if (!Object.keys(out).length) return ''
  try {
    const s = JSON.stringify(out, null, 1)
    return s.length > RENDER_MAX * 2 ? `${s.slice(0, RENDER_MAX * 2)}\n…（更多内容已截断）` : s
  } catch {
    return ''
  }
}

export function defineTool({ name, description, properties = {}, required = [], execute, render, slow, adminOnly }) {
  const parameters = { type: 'object', properties, required, additionalProperties: false }
  return {
    name,
    description,
    // adminOnly：只允许主人私聊档位挂载。用来挡「以主人身份调企微原生能力」
    // 这类一旦给群成员就会越权的工具。host.toolsFor 在 social 档会过滤掉它们。
    ...(adminOnly ? { adminOnly: true } : {}),
    // 慢工具（生图、看视频、跑浏览器……）：超过 1.5 秒先往会话发一条「正在做」的提示，
    // 别让人干等一整轮。快工具不用标。
    ...(slow ? { slow } : {}),
    parameters,
    output: {
      schema: { type: 'object', additionalProperties: true, properties: {} },
      render: render || ((_args, value) => {
        if (value && value.ok === false) return [{ type: 'text', text: '✗ ' + (value.message || '没成功') }]
        if (value && value.message) return [{ type: 'text', text: String(value.message) }]
        const s = summarized(value)
        return [{ type: 'text', text: s || '✓' }]
      }),
    },
    async execute(args, exec) {
      try {
        const r = await execute(args || {}, exec)
        return JSON.parse(JSON.stringify(r ?? { ok: true }))
      } catch (error) {
        return { ok: false, message: String(error && error.message ? error.message : error) }
      }
    },
  }
}

export const str = (description) => ({ type: 'string', description })
export const int = (description) => ({ type: 'integer', description })
export const num = (description) => ({ type: 'number', description })
export const bool = (description) => ({ type: 'boolean', description })
export const arr = (description, items = {}) => ({ type: 'array', items, description })
