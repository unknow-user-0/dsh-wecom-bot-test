// WeCom Bot · 网页半边：侧栏「企业微信机器人」入口 + 整页面板
// 只读写宿主半边的 /wecom-bot/api/* 接口，不直接碰会话和企微。
// 视觉沿用 DSH 主题变量（--dsw-alias-*），浅色/深色自动跟随；点缀用企微品牌绿。
//
// 面板分 9 个标签：
//   概览 / 连接 / 管理员 / 准入 / 人格 / 功能 / 额度 / 记忆 / 日志

window.__ModuleLoader__.load({
  id: 'dsh-wecom-bot',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    const React = require('react')
    const { useState, useEffect, useRef, useMemo, useCallback } = React
    const h = React.createElement
    const inject = ['slots']
    const PANEL_ID = 'wecom-bot'
    const API = '/wecom-bot/api'

    // ---------------- 小工具 ----------------
    const get = (p) =>
      fetch(API + p, { cache: 'no-store' })
        .then((r) => r.json())
        .catch((e) => ({ ok: false, message: '连不上插件：' + e.message }))
    const post = (p, body) =>
      fetch(API + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) })
        .then((r) => r.json())
        .catch((e) => ({ ok: false, message: '连不上插件：' + e.message }))
    const clone = (o) => JSON.parse(JSON.stringify(o))
    // 只挑出和 base 不一样的字段（深比较）。
    // /save 是增量语义：传什么改什么，没传的服务端一律不动。所以这里绝不能把
    // 整份 draft 发过去 —— draft 是「打开面板那一刻」的快照，整份发出去会把
    // 这之后别处（向导、目录迁移、另一个标签页、脚本）刚做的修改整体冲掉。
    //
    // 注意：diffConfig 只适合「刚 reload 完、draft 和 cfg 同一时刻」的场景。
    // 面板长时间开着时要用 pickPaths()，按「用户碰过的字段」取，否则会把
    // 别处改成新值的字段误判成「用户改过」而发回旧值。
    const diffConfig = (base, next) => {
      const out = {}
      for (const [k, v] of Object.entries(next || {})) {
        if (v === undefined) continue
        const b = base ? base[k] : undefined
        if (JSON.stringify(v) === JSON.stringify(b)) continue
        if (v && typeof v === 'object' && !Array.isArray(v) && b && typeof b === 'object' && !Array.isArray(b)) {
          const d = diffConfig(b, v)
          if (Object.keys(d).length) out[k] = d
          continue
        }
        out[k] = v
      }
      return out
    }
    // 把「用户动过的字段」（path → value）拼成一个只含这些字段的 patch。
    // 这是面板保存真正该用的东西：只有用户动过的字段才算他的意图，没碰的
    // 一律不发 —— 别处改的新值就保住了。用 draft 和 cfg 做 diff 是不行的：
    // 面板开着的时候别处把 accessMode 改成 open，draft 里还是旧值 whitelist，
    // diff 会误判成「用户改过」，又把旧值发回去覆盖 —— lost update 原地复发。
    const buildPatch = (edits) => {
      const out = {}
      for (const [p, v] of Object.entries(edits || {})) {
        if (v === undefined) continue
        const top = p.split('.')[0]
        const rest = p.split('.').slice(1).join('.')
        if (!rest) out[top] = v
        else out[top] = setPath(out[top] || {}, rest, v)
      }
      return out
    }
    // 把「用户还没保存的改动」盖到一份新配置上，得到面板该显示的 draft。
    const applyEdits = (base, edits) => {
      let out = base
      for (const [p, v] of Object.entries(edits || {})) out = setPath(out, p, v)
      return out
    }
    const getPath = (o, p) => p.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o)
    const setPath = (obj, path, value) => {
      const next = clone(obj)
      let cur = next
      const ks = path.split('.')
      for (let i = 0; i < ks.length - 1; i++) cur = cur[ks[i]] = cur[ks[i]] || {}
      cur[ks[ks.length - 1]] = value
      return next
    }
    const cx = (...a) => a.filter(Boolean).join(' ')
    const timeAgo = (t) => {
      if (!t) return '—'
      const s = Math.round((Date.now() - t) / 1000)
      if (s < 60) return '刚刚'
      if (s < 3600) return Math.floor(s / 60) + ' 分钟前'
      if (s < 86400) return Math.floor(s / 3600) + ' 小时前'
      return new Date(t).toLocaleDateString()
    }
    // 「几点整理」这个框和别的输入框不一样：它是「写一半也算数」的。
    //
    // 用户敲 "9" 的时候，那还不是一个时间点 —— 但他马上会敲 ":" 和 "00"。
    // 以前这里每次按键都往配置里塞一次，而配置清洗只认 HH:MM，
    // 于是 "9" 被丢掉、框里立刻弹回 "17:00" —— 手还没离开键盘，
    // 自己刚敲的字就被换掉了，这在用户看来就是「输不进去」。
    // 现在框里显示的是「正在写的草稿」，只有写成一个真时间点（或离开焦点）才落库。
    //
    // 默认整理时间放在一个常量里：原来 '17:00' 这个字面量散在 client.js 三处、
    // config.js 两处、consolidate.js 两处、测试桩一处，改个默认值得挨个找。
    const DEFAULT_DISTILL_TIME = '16:00'
    const timeListText = (list) => (Array.isArray(list) && list.length ? list.join(',') : DEFAULT_DISTILL_TIME)
    const parseTimeList = (raw) => String(raw || '')
      .split(/[,，\s]+/)
      .map((t) => t.trim())
      .map((t) => {
        // 容许只写小时（9 → 09:00）、写 9:3 也认；其余一律当无效丢掉
        const m = /^(\d{1,2})(?::(\d{1,2}))?$/.exec(t)
        if (!m) return ''
        const hh = Number(m[1])
        const mm = m[2] === undefined ? 0 : Number(m[2])
        if (!(hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59)) return ''
        return String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0')
      })
      .filter(Boolean)
    const timeListOk = (raw) => parseTimeList(raw).length > 0

    // 秒数框的三种状态：空 / 正在写 / 写完了。空串必须被当成「正在写」，
    // 否则用户按退格清空的那一刻就被默认值填回去，永远删不掉原来的数字。
    const secOk = (raw) => /^\d{1,6}$/.test(String(raw || '').trim())
    const clampSec = (raw, min, max, fallback) => {
      const n = Math.round(Number(String(raw || '').trim()))
      if (!Number.isFinite(n)) return fallback
      return Math.max(min, Math.min(max, n))
    }
    // 还在敲的时候不该报错：「9」「9:」「9:3」都是合法过程，不是错误。
    // 只有出现了压根不属于时间的字符（字母之类）才值得提醒 —— 那才是真写错了。
    const timeListPending = (raw) => /^[0-9:\s,，]*$/.test(String(raw || ''))

    // ---- dsh-video-storyboard 的「更新」怎么给 ----
    // 它是 npm 包，装在各 profile 的 node_modules 里，面板不能替他跑包管理器
    // （宿主进程去调 pnpm 会有锁、权限、PATH 三堆麻烦，而且装到哪个 profile 也得人定）。
    // 所以这里只做两件事：告诉他「装在哪儿」、把命令拼好让他复制。
    const storyboardCmd = (d) => {
      const dir = String(d?.path || '').replace(/[\\/]node_modules[\\/]dsh-video-storyboard.*$/, '')
      const where = dir || '<DSH 的 profile 目录>'
      return 'cd "' + where + '" && pnpm add dsh-video-storyboard@latest'
    }
    const satisfiesRange = (version, range) => {
      // 只认 ^x.y.z / ~x.y.z / x.y.z 三种写法，够用了 —— 这是给面板看的一句话，
      // 不是包管理器的完整 semver 实现。认不出来的范围一律当「对得上」，
      // 免得因为解析不了就吓用户说版本不对。
      const v = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version || ''))
      const r = /^[\^~]?(\d+)\.(\d+)\.(\d+)/.exec(String(range || ''))
      if (!v || !r) return true
      const [vM, vm, vp] = [Number(v[1]), Number(v[2]), Number(v[3])]
      const [rM, rm, rp] = [Number(r[1]), Number(r[2]), Number(r[3])]
      const caret = String(range).startsWith('^')
      const tilde = String(range).startsWith('~')
      if (caret && rM === 0) return vM === 0 && vm === rm && vp >= rp
      if (caret) return vM === rM && (vm > rm || (vm === rm && vp >= rp))
      if (tilde) return vM === rM && vm === rm && vp >= rp
      return vM === rM && vm === rm && vp === rp
    }

    const numText = (n) => {
      const v = Number(n) || 0
      if (v >= 1e8) return (v / 1e8).toFixed(v % 1e8 ? 1 : 0) + ' 亿'
      if (v >= 1e4) return (v / 1e4).toFixed(v % 1e4 ? 1 : 0) + ' 万'
      return String(v)
    }
    const UNIT_OPTS = [
      { id: 'million', label: '百万' },
      { id: 'tenMillion', label: '千万' },
      { id: 'hundredMillion', label: '亿' },
    ]

    // ---------------- 样式（只注入一次） ----------------
    const CSS = `
.wb-root{--wb-brand:#07c160;--wb-brand-2:#06ad56;--wb-deep:#0a7a3d;--wb-tint:rgba(7,193,96,.10);--wb-tint-2:rgba(7,193,96,.18);
  --wb-text:var(--dsw-alias-label-primary,#1f2328);--wb-sub:var(--dsw-alias-label-secondary,#57606a);--wb-dim:var(--dsw-alias-label-tertiary,#8b949e);
  --wb-bg:var(--dsw-alias-bg-base,#fff);--wb-card:var(--dsw-alias-bg-layer-1,#fff);--wb-card-2:var(--dsw-alias-bg-layer-2,#f6f8fa);
  --wb-line:var(--dsw-alias-border-l1,rgba(0,0,0,.08));--wb-line-2:var(--dsw-alias-border-l2,rgba(0,0,0,.12));
  --wb-ok:var(--dsw-alias-state-success-primary,#1a7f37);--wb-warn:var(--dsw-alias-state-warn-primary,#bf8700);--wb-err:var(--dsw-alias-state-error-primary,#cf222e);
  --wb-hover:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04));
  height:100%;overflow:auto;background:var(--wb-bg);color:var(--wb-text);font-size:13px;line-height:1.6;
  padding:var(--dsh-frame-top-clearance,24px) 0 40px;box-sizing:border-box;font-family:var(--dsh-font-family-ui,inherit)}
body[data-ds-dark-theme] .wb-root{--wb-brand:#3ddc84;--wb-brand-2:#07c160;--wb-deep:#a6f0c6;--wb-tint:rgba(61,220,132,.12);--wb-tint-2:rgba(61,220,132,.20)}
.wb-wrap{max-width:1040px;margin:0 auto;padding:0 28px}
.wb-hero{display:flex;align-items:center;gap:18px;padding:18px 20px;border-radius:16px;border:1px solid var(--wb-line);
  background:linear-gradient(120deg,var(--wb-tint-2),var(--wb-tint) 45%,transparent 80%),var(--wb-card);position:relative;overflow:hidden}
.wb-hero:after{content:"";position:absolute;right:-40px;bottom:-60px;width:220px;height:220px;border-radius:50%;background:radial-gradient(circle,var(--wb-tint-2),transparent 70%);pointer-events:none}
.wb-mark{width:56px;height:56px;border-radius:16px;flex:none;display:flex;align-items:center;justify-content:center;
  background:var(--wb-brand);color:#fff;box-shadow:0 2px 10px rgba(7,193,96,.28)}
.wb-hero h1{margin:0;font-size:19px;font-weight:650;letter-spacing:.3px}
.wb-hero .wb-sub{color:var(--wb-sub);margin-top:2px}
.wb-hero-main{flex:1;min-width:0;position:relative;z-index:1}
.wb-hero-side{display:flex;flex-direction:column;gap:8px;align-items:flex-end;position:relative;z-index:1}
.wb-pills{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
.wb-pill{display:inline-flex;align-items:center;gap:6px;padding:2px 10px;border-radius:999px;font-size:12px;background:var(--wb-card-2);border:1px solid var(--wb-line);color:var(--wb-sub)}
.wb-dot{width:7px;height:7px;border-radius:50%;background:var(--wb-dim);flex:none}
.wb-dot.ok{background:var(--wb-ok)}.wb-dot.warn{background:var(--wb-warn)}.wb-dot.err{background:var(--wb-err)}
.wb-nav{position:sticky;top:0;z-index:5;margin:var(--dsh-frame-top-clearance,24px) 0 16px;border:1px solid var(--wb-line);border-radius:14px;background:var(--wb-card);
  background:color-mix(in srgb,var(--wb-card) 88%,transparent);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);box-shadow:0 1px 2px rgba(0,0,0,.03)}
.wb-nav:before{content:"";position:absolute;left:-28px;right:-28px;bottom:calc(100% + 1px);height:var(--dsh-frame-top-clearance,24px);background:var(--wb-bg);pointer-events:none}
.wb-nav-in{display:flex;align-items:center;gap:2px;padding:6px;overflow-x:auto;scrollbar-width:none}
.wb-nav-in::-webkit-scrollbar{display:none}
.wb-tab{flex:none;position:relative;display:inline-flex;align-items:center;gap:7px;height:34px;padding:0 14px;border:0;border-radius:10px;background:transparent;
  color:var(--wb-sub);font:inherit;font-size:13px;cursor:pointer;transition:background .15s,color .15s;white-space:nowrap}
.wb-tab:hover{background:var(--wb-hover);color:var(--wb-text)}
.wb-tab.on{background:var(--wb-tint-2);color:var(--wb-deep);font-weight:600}
.wb-tab i.dirty{width:6px;height:6px;border-radius:50%;background:var(--wb-warn)}
.wb-page{display:flex;flex-direction:column;gap:14px}
/* 合并后的版块里装的是几个旧页，布局跟整页一样，只是不再自己带内边距 */
.wb-sect{display:flex;flex-direction:column;gap:14px}
.wb-card{border:1px solid var(--wb-line);border-radius:14px;background:var(--wb-card);padding:16px 18px}
.wb-card>h3{margin:0 0 4px;font-size:14px;font-weight:650;display:flex;align-items:center;gap:8px}
.wb-card>h3.foldable{cursor:pointer;user-select:none}
.wb-card>h3.foldable:hover{color:var(--wb-text)}
.wb-chev{flex:none;opacity:.5}
.wb-card>p.wb-hint{margin:0 0 12px;color:var(--wb-sub);font-size:12.5px}
.wb-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:12px}
.wb-field{display:flex;flex-direction:column;gap:5px;min-width:0}
.wb-field>label{font-size:12.5px;color:var(--wb-sub);display:flex;align-items:center;gap:6px}
.wb-field .tip{color:var(--wb-dim);font-size:11.5px}
.wb-input,.wb-select,.wb-area{width:100%;box-sizing:border-box;padding:7px 10px;border-radius:9px;border:1px solid var(--wb-line-2);
  background:var(--wb-bg);color:var(--wb-text);font:inherit;font-size:13px;outline:none;transition:border-color .15s,box-shadow .15s}
.wb-input:focus,.wb-select:focus,.wb-area:focus{border-color:var(--wb-brand);box-shadow:0 0 0 3px var(--wb-tint)}
.wb-area{min-height:180px;resize:vertical;font-family:var(--dsh-font-family-mono,ui-monospace,monospace);font-size:12.5px;line-height:1.65}
.wb-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.wb-between{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:9px 0;border-bottom:1px dashed var(--wb-line)}
.wb-between:last-child{border-bottom:0}
.wb-btn{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 14px;border-radius:9px;border:1px solid var(--wb-line-2);
  background:var(--wb-card);color:var(--wb-text);font:inherit;font-size:13px;cursor:pointer;transition:background .15s,border-color .15s}
.wb-btn:hover{background:var(--wb-hover)}
.wb-btn:disabled{opacity:.5;cursor:not-allowed}
.wb-btn.primary{background:var(--wb-brand);border-color:var(--wb-brand);color:#fff;font-weight:600}
.wb-btn.primary:hover{background:var(--wb-brand-2)}
.wb-btn.ghost{border-color:transparent;background:transparent;color:var(--wb-sub)}
.wb-btn.ghost:hover{background:var(--wb-hover);color:var(--wb-text)}
.wb-btn.danger{color:var(--wb-err);border-color:var(--wb-line-2)}
.wb-btn.danger:hover{background:rgba(207,34,46,.08)}
.wb-btn.sm{height:26px;padding:0 9px;font-size:12px;border-radius:8px}
.wb-switch{width:40px;height:22px;border-radius:999px;border:1px solid var(--wb-line-2);background:var(--wb-card-2);position:relative;cursor:pointer;flex:none;transition:background .18s,border-color .18s;padding:0}
.wb-switch:after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.25);transition:transform .18s}
.wb-switch.on{background:var(--wb-brand);border-color:var(--wb-brand)}
.wb-switch.on:after{transform:translateX(18px)}
.wb-switch:disabled{opacity:.5;cursor:not-allowed}
.wb-switch-row{display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--wb-sub)}
.wb-switch-row span.lbl{white-space:nowrap}
.wb-tag{display:inline-flex;align-items:center;gap:5px;padding:1px 8px;border-radius:6px;font-size:11.5px;background:var(--wb-card-2);border:1px solid var(--wb-line);color:var(--wb-sub)}
.wb-tag.ok{background:rgba(26,127,55,.10);border-color:rgba(26,127,55,.24);color:var(--wb-ok)}
.wb-tag.warn{background:rgba(191,135,0,.10);border-color:rgba(191,135,0,.24);color:var(--wb-warn)}
.wb-tag.err{background:rgba(207,34,46,.10);border-color:rgba(207,34,46,.24);color:var(--wb-err)}
.wb-tag.brand{background:var(--wb-tint);border-color:var(--wb-tint-2);color:var(--wb-deep)}
.wb-muted{color:var(--wb-sub)}.wb-dim{color:var(--wb-dim)}.wb-small{font-size:12px}.wb-err{color:var(--wb-err)}
.wb-tipwrap{position:relative;display:inline-flex;align-items:center;vertical-align:middle}
.wb-tipbtn{flex:none;display:inline-grid;place-items:center;width:15px;height:15px;margin-left:5px;padding:0;border-radius:50%;border:1px solid var(--wb-line-2);background:transparent;color:var(--wb-dim);cursor:pointer;line-height:1;transition:color .15s,border-color .15s}
.wb-tipbtn:hover,.wb-tipwrap.open .wb-tipbtn{color:var(--wb-brand);border-color:var(--wb-brand)}
.wb-tiptext{position:absolute;top:calc(100% + 7px);left:0;z-index:30;width:300px;max-width:min(300px,70vw);padding:9px 11px;border-radius:9px;background:var(--wb-card-bg,#fff);border:1px solid var(--wb-line);box-shadow:0 8px 24px rgba(0,0,0,.14);color:var(--wb-dim);font-size:12px;line-height:1.65;white-space:normal;text-align:left;font-weight:400}
.wb-tipwrap.end .wb-tiptext{left:auto;right:0}
.wb-mono{font-family:var(--dsh-font-family-mono,ui-monospace,monospace);font-size:12px}
.wb-list{display:flex;flex-direction:column;gap:8px}
.wb-item{display:flex;align-items:center;gap:10px;padding:10px 12px;border:1px solid var(--wb-line);border-radius:11px;background:var(--wb-card)}
.wb-item .main{flex:1;min-width:0}
.wb-item .t{font-weight:600;font-size:13px;display:flex;align-items:center;gap:7px;flex-wrap:wrap}
.wb-item .d{color:var(--wb-sub);font-size:12px;margin-top:1px;word-break:break-all}
.wb-empty{padding:22px;text-align:center;color:var(--wb-dim);border:1px dashed var(--wb-line-2);border-radius:12px;font-size:12.5px}
.wb-logs{font-family:var(--dsh-font-family-mono,ui-monospace,monospace);font-size:12px;line-height:1.5;max-height:460px;overflow:auto;
  border:1px solid var(--wb-line);border-radius:11px;background:var(--wb-card-2);padding:8px 10px}
.wb-log{display:flex;gap:8px;padding:1.5px 0;word-break:break-all}
.wb-log .t{color:var(--wb-dim);flex:none}
.wb-log .lv{flex:none;width:44px;text-transform:uppercase;font-size:10.5px;letter-spacing:.4px;padding-top:2px}
.wb-log .lv.info{color:var(--wb-deep)}.wb-log .lv.warn{color:var(--wb-warn)}.wb-log .lv.error{color:var(--wb-err)}.wb-log .lv.debug{color:var(--wb-dim)}
.wb-savebar{position:sticky;bottom:14px;z-index:6;display:flex;align-items:center;gap:12px;margin-top:6px;padding:10px 14px;border-radius:12px;
  border:1px solid var(--wb-line-2);background:var(--wb-card);box-shadow:0 6px 24px rgba(0,0,0,.10)}
.wb-savebar .msg{flex:1;font-size:12.5px;color:var(--wb-sub)}
.wb-kbd{display:inline-block;padding:0 5px;border-radius:5px;border:1px solid var(--wb-line-2);background:var(--wb-card-2);font-size:11px;font-family:var(--dsh-font-family-mono,monospace)}
.wb-toast{position:fixed;left:50%;bottom:34px;transform:translateX(-50%);z-index:99;padding:9px 18px;border-radius:11px;
  background:rgba(24,28,33,.94);color:#fff;font-size:13px;box-shadow:0 8px 28px rgba(0,0,0,.24);max-width:70vw}
.wb-toast.err{background:rgba(207,34,46,.96)}
.wb-toast.ok{background:rgba(10,122,61,.96)}
.wb-toast.warn{background:rgba(158,96,12,.96)}
.wb-seg{display:inline-flex;padding:2px;border-radius:10px;background:var(--wb-card-2);border:1px solid var(--wb-line);gap:2px}
.wb-seg button{height:28px;padding:0 12px;border:0;border-radius:8px;background:transparent;color:var(--wb-sub);font:inherit;font-size:12.5px;cursor:pointer}
.wb-seg button.on{background:var(--wb-card);color:var(--wb-text);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.08)}
.wb-wizard{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;background:rgba(10,12,14,.34);backdrop-filter:blur(3px)}
.wb-wizard-in{width:min(620px,92vw);max-height:86vh;overflow:auto;border-radius:18px;background:var(--wb-card);border:1px solid var(--wb-line-2);box-shadow:0 24px 70px rgba(0,0,0,.28);padding:22px 24px}
.wb-steps{display:flex;gap:8px;margin:0 0 18px}
.wb-step{flex:1;height:4px;border-radius:999px;background:var(--wb-card-2)}
.wb-step.on{background:var(--wb-brand)}
.wb-mono-block{padding:10px 12px;border-radius:10px;background:var(--wb-card-2);border:1px solid var(--wb-line);
  font-family:var(--dsh-font-family-mono,monospace);font-size:12px;white-space:pre-wrap;word-break:break-all;max-height:180px;overflow:auto}
`

    function useCss() {
      useEffect(() => {
        if (document.getElementById('wb-style')) return
        const el = document.createElement('style')
        el.id = 'wb-style'
        el.textContent = CSS
        document.head.appendChild(el)
      }, [])
    }

    // ---------------- 基础控件 ----------------
    function Switch({ on, onChange, disabled, title }) {
      return h('button', {
        type: 'button', className: cx('wb-switch', on && 'on'), title, role: 'switch', 'aria-checked': !!on,
        disabled, onClick: () => !disabled && onChange(!on),
      })
    }
    function Btn({ kind, onClick, children, disabled, title, sm }) {
      return h('button', { type: 'button', className: cx('wb-btn', kind, sm && 'sm'), onClick, disabled, title }, children)
    }
    function Field({ label, tip, children }) {
      return h('div', { className: 'wb-field' }, h('label', null, label), children, tip ? h('span', { className: 'tip' }, tip) : null)
    }
    /**
     * 版块卡片。fold 传真值时标题变成开关：点一下收起/展开，默认收起。
     * 收起后只留标题一行，hint、右侧动作和正文都不占版面。
     */
    function Card({ title, hint, right, fold, open: openInit, children }) {
      const [open, setOpen] = useState(!!openInit)
      const shown = !fold || open
      const head = title ? h('h3', fold ? {
        className: 'foldable',
        role: 'button',
        tabIndex: 0,
        'aria-expanded': !!open,
        title: open ? '收起' : '展开',
        onClick: () => setOpen(!open),
        onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen(!open) } },
      } : null,
        fold ? h('svg', {
          className: 'wb-chev', width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none',
          stroke: 'currentColor', strokeWidth: 2.4, strokeLinecap: 'round', strokeLinejoin: 'round',
          'aria-hidden': true, style: { transform: open ? 'rotate(90deg)' : 'none', transition: 'transform .15s ease' },
        }, h('path', { d: 'M9 6l6 6-6 6' })) : null,
        title,
        shown && right ? h('span', { style: { marginLeft: 'auto' } }, right) : null) : null
      return h('div', { className: 'wb-card' },
        head,
        shown && hint ? h('p', { className: 'wb-hint' }, hint) : null,
        shown ? children : null)
    }
    function Empty({ children }) { return h('div', { className: 'wb-empty' }, children) }

    /**
     * 圈起来的感叹号，点一下把说明展开。
     * 不引弹层：面板里已经有 wb-hint / wb-tip 两套灰字了，
     * 这个只用于「一句话说不完、但不值得占一块版面」的开关说明。
     */
    function Tip({ text, end }) {
      const [open, setOpen] = useState(false)
      if (!text) return null
      return h('span', { className: cx('wb-tipwrap', open && 'open', end && 'end') },
        h('button', {
          type: 'button', className: 'wb-tipbtn', 'aria-label': '说明', 'aria-expanded': !!open,
          title: open ? '收起' : '这是什么',
          onClick: (e) => { e.stopPropagation(); setOpen(!open) },
        }, h('svg', { width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round', 'aria-hidden': true },
          h('circle', { cx: 12, cy: 12, r: 9.2 }),
          h('path', { d: 'M12 7.6v5.2' }),
          h('path', { d: 'M12 16.4h.01' }))),
        open ? h('span', { className: 'wb-tiptext' }, text) : null)
    }

    function Icon({ size }) {
      const s = size || 20
      return h('svg', { width: s, height: s, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M4 11.5C4 7.9 7.6 5 12 5s8 2.9 8 6.5S16.4 18 12 18c-.9 0-1.8-.1-2.6-.3L6 19.5l.7-2.7C5.1 15.6 4 13.7 4 11.5Z' }),
        h('circle', { cx: 9, cy: 11.4, r: 0.85, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 15, cy: 11.4, r: 0.85, fill: 'currentColor', stroke: 'none' }),
      )
    }

    // ---------------- 主组件 ----------------
    function WeComPage() {
      useCss()
      const [st, setSt] = useState(null)
      const [cfg, setCfg] = useState(null)
      const [draft, setDraft] = useState(null)
      const [services, setServices] = useState([])
      const [tab, setTab] = useState('connect')
      const [toastMsg, setToastMsg] = useState(null)
      const [wizard, setWizard] = useState(false)
      const toastTimer = useRef(0)

      const toast = useCallback((text, kind, link) => {
        setToastMsg({ text, kind, link: link || '' })
        clearTimeout(toastTimer.current)
        // 带链接的多留一会儿，不然刚看清就没得点了
        toastTimer.current = setTimeout(() => setToastMsg(null), link ? 12000 : 2600)
      }, [])

      const [edits, setEdits] = useState({})
      // 镜像一份给 reload 用：reload 的 useCallback 依赖是空的，直接读 edits
      // 会拿到闭包里的旧值。
      const editsRef = useRef({})
      editsRef.current = edits
      const editCount = useMemo(() => Object.keys(edits).length, [edits])

      const reload = useCallback(async () => {
        const [s, c] = await Promise.all([get('/state'), get('/config')])
        if (s?.ok) setSt(s)
        if (c?.ok) {
          setCfg(c.config)
          setServices(c.services || [])
          // 已有 draft 时把用户还没保存的改动重新盖上去：别处刚改的字段要能
          // 显示出来，用户自己动过的字段也不能被刷掉。
          setDraft((d) => (d === null ? clone(c.config) : applyEdits(clone(c.config), editsRef.current)))
        }
      }, [])

      useEffect(() => { void reload() }, [reload])
      useEffect(() => {
        const t = setInterval(() => { void get('/state').then((s) => s?.ok && setSt(s)) }, 4000)
        return () => clearInterval(t)
      }, [])

      const dirty = editCount > 0

      const setD = useCallback((path, value) => {
        setEdits((e) => {
          // 用户把值改回服务端当前的，就不算改动 —— 否则保存栏一直亮着，
          // 还会白跑一次 /save。
          const same = cfg && JSON.stringify(value) === JSON.stringify(getPath(cfg, path))
          if (same) { const n = { ...e }; delete n[path]; return n }
          return { ...e, [path]: value }
        })
        setDraft((d) => (d ? setPath(d, path, value) : d))
      }, [cfg])

      const undo = useCallback(() => {
        setEdits({})
        setDraft(cfg ? clone(cfg) : null)
      }, [cfg])

      const save = useCallback(async () => {
        if (!draft || !cfg) return
        // 只发用户动过的字段。整份发会把「面板打开之后别处改的东西」冲掉。
        const patch = buildPatch(edits)
        if (!Object.keys(patch).length) { undo(); return }
        const r = await post('/save', { config: patch })
        if (r?.ok) { setCfg(r.config); setDraft(clone(r.config)); setEdits({}); toast('已保存', 'ok'); void reload() }
        else toast(r?.message || '保存失败', 'err')
      }, [cfg, draft, edits, reload, toast, undo])

      const quickToggle = useCallback(async (path, value) => {
        if (!cfg) return
        // 同样只发这一个字段，不夹带整份快照。setPath 到空对象上就能长出嵌套结构。
        const r = await post('/save', { config: setPath({}, path, value) })
        if (r?.ok) {
          setCfg(r.config)
          setEdits((e) => { const n = { ...e }; delete n[path]; return n })
          setDraft((d) => (d && !dirty ? clone(r.config) : d))
          void reload()
        } else toast(r?.message || '保存失败', 'err')
      }, [cfg, dirty, reload, toast])

      useEffect(() => {
        const onKey = (e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); if (dirty) void save() }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [dirty, save])

      if (!st || !cfg || !draft) {
        return h('div', { className: 'wb-root' }, h('div', { className: 'wb-wrap' }, h(Empty, null, '读配置中…')))
      }

      const statusCls = st.connected ? 'ok' : (st.enabled && !st.ready ? 'warn' : 'err')
      const statusText = st.connected ? '已连接' : (st.kicked ? '被踢下线' : st.reason || (st.enabled ? '连接中' : '未开启'))

      // 五个版块，按「配置时要一起想的事情」分组，而不是按代码里的模块分。
      // 原来九格是照着内部结构切的，配置的人得来回跳：填完凭据去准入改白名单，
      // 回头又发现额度在另一页。合并后每格只回答一个问题。
      const TABS = [
        { id: 'connect', label: '连接' },
        { id: 'users', label: '用户' },
        { id: 'self', label: '自我' },
        { id: 'features', label: '功能' },
        { id: 'deps', label: '依赖' },
        { id: 'logs', label: '日志' },
      ]
      // 一个版块里装了几个旧页，脏标记就得把这几个旧页管的键都算上，
      // 否则在这一格改了另一半的东西，圆点不亮，用户以为没保存成功。
      // 但也不能粗暴地按整块算：features 和 merge 现在被两个版块分着管，
      // 传整个对象的话，在「功能」页改浏览器，圆点会亮在「自我」上 —— 假信号
      // 会让这个圆点彻底不可信，所以按具体字段列，用点路径取。
      const TAB_KEYS = {
        connect: ['botId', 'quota'],
        users: ['admins', 'longTasks', 'accessMode', 'allow', 'autoRegister',
          'merge.enabled', 'merge.waitSec', 'merge.maxSec', 'merge.groupWaitSec', 'merge.groupMaxSec'],
        self: ['persona', 'botName', 'features.memory', 'memory.autoDistill', 'memory.mode',
          'memory.distillTimes', 'memory.flexIdleSec', 'memory.flexMinGapSec'],
        features: ['features.browser', 'features.localFileAccess', 'features.localFileScope', 'features.autoRenewSession',
          'localFileRoots', 'history',
          'merge.placeholder', 'merge.placeholderOn', 'merge.placeholderImage', 'merge.placeholderImageOn'],
      }
      const at = (obj, path) => path.split('.').reduce((v, k) => (v == null ? v : v[k]), obj)
      const tabDirty = (id) => (TAB_KEYS[id] || [])
        .some((k) => JSON.stringify(at(draft, k)) !== JSON.stringify(at(cfg, k)))

      const P = { st, cfg, draft, setD, services, toast, reload, save, quickToggle, setWizard }
      const body = {
        connect: ConnectTab, users: UsersTab, self: SelfTab, features: Features, deps: DepsTab, logs: Logs,
      }[tab] || ConnectTab

      return h('div', { className: 'wb-root' },
        h('div', { className: 'wb-wrap' },
          h('div', { className: 'wb-hero' },
            h('div', { className: 'wb-mark' }, h(Icon, { size: 28 })),
            h('div', { className: 'wb-hero-main' },
              h('h1', null, cfg.botName || '企业微信机器人'),
              h('div', { className: 'wb-sub' }, cfg.botId ? 'bot_id ' + cfg.botId : '还没填 bot_id'),
              h('div', { className: 'wb-pills' },
                h('span', { className: 'wb-pill' }, h('i', { className: cx('wb-dot', statusCls) }), statusText),
                h('span', { className: 'wb-pill' }, cfg.accessMode === 'open' ? '开放模式' : '白名单模式'),
                h('span', { className: 'wb-pill' }, '管理员 ' + cfg.admins.length),
                h('span', { className: 'wb-pill' }, 'v' + st.version))),
            h('div', { className: 'wb-hero-side' },
              h('div', { className: 'wb-switch-row' }, h('span', { className: 'lbl' }, '总开关'), h(Switch, { on: cfg.enabled, onChange: (v) => quickToggle('enabled', v) })))),
          h('div', { className: 'wb-nav' },
            h('div', { className: 'wb-nav-in' },
              TABS.map((t) => h('button', {
                key: t.id, type: 'button', className: cx('wb-tab', tab === t.id && 'on'), onClick: () => setTab(t.id),
              }, t.label, tabDirty(t.id) ? h('i', { className: 'dirty', title: '有没保存的改动' }) : null)))),
          // 这里不再套一层 wb-page：每个版块自己就是 wb-page。
          // 套两层会让 gap 叠加，版块之间空出一大块，看着像分页断了。
          h(body, P),
          dirty ? h('div', { className: 'wb-savebar' },
            h('span', { className: 'msg' }, '有改动还没保存'),
            h('span', { className: 'wb-muted wb-small' }, h('span', { className: 'wb-kbd' }, 'Ctrl'), ' + ', h('span', { className: 'wb-kbd' }, 'S')),
            h(Btn, { kind: 'ghost', onClick: undo }, '撤销'),
            h(Btn, { kind: 'primary', onClick: () => void save() }, '保存设置')) : null,
          wizard ? h(Wizard, { ...P, onClose: () => setWizard(false) }) : null),
        toastMsg
          ? h('div', { className: cx('wb-toast', toastMsg.kind), role: 'status' },
            toastMsg.text,
            toastMsg.link
              ? h('a', {
                href: toastMsg.link, target: '_blank', rel: 'noreferrer noopener',
                style: { display: 'inline-block', marginLeft: 10, fontWeight: 600, color: 'inherit', textDecoration: 'underline' },
              }, '去企微授权')
              : null)
          : null,
      )
    }

    // ---------------- 组合版块 ----------------
    // 合并的取舍：按「配置的时候会一起想的事情」分组，不是按代码里的模块分。
    // 原来九格是照内部结构切的，配的人得来回跳 —— 填完凭据去准入改白名单，
    // 回头发现额度又在一页，最后还得回概览看连没连上。
    // 合并后每格只回答一个问题：连得上吗、谁能用、它是什么样的、会做哪些事、出过什么事。

    // 连接 = 概览 + 连接 + 额度
    // 顺序照「从上往下排查」来的：先看现在通不通，再改凭据，再看会话落哪，
    // 最后才是花多少额度（额度是通了之后才需要调的东西）。
    function ConnectTab(P) {
      return h('div', { className: 'wb-page' },
        h(Overview, P),
        h(Connect, P),
        h(Quota, P))
    }

    // 用户 = 管理员 + 准入
    // 这两件事是一体的：谁是管理员，和「谁能进来聊」。只改一半会出现
    // 「白名单里放进来的人，AI 却当他是路人」这种半吊子状态。
    function UsersTab(P) {
      return h('div', { className: 'wb-page' },
        h(Admins, P),
        h(People, P),
        h(Access, P))
    }

    // 自我 = 人格 + 记忆
    // 人格决定它怎么说话，记忆决定它记得什么 —— 都是「它是谁」的一部分。
    // 而且记忆开关原本在功能页，开关和它控制的东西隔着一格，早就该搬过来。
    function SelfTab(P) {
      return h('div', { className: 'wb-page' },
        h(Persona, P),
        h(Memory, P),
        h(DangerZone, P))
    }

    // ---------------- 一键重置 ----------------
    /**
     * 最底下那块「清数据」。
     *
     * 为什么放在最底下、还要输入确认词：
     *   这个操作不可撤销，而且它清的东西用户看不见体积（浏览器登录态 1.5 GB、
     *   记忆只有 8 KB，但后者对用户更贵）。放最下面 + 先看清单 + 手打确认词，
     *   是把「冷静一下」这道工序做进界面里。
     *
     * 为什么两档不合并成一个按钮：
     *   ①「它不记得我了」和 ②「我要重新装一遍」是两种完全不同的意图。
     *   合成一个，误点的代价就是重走引导向导、重配 MCP、重登 B 站。
     */
    function DangerZone({ toast, reload }) {
      const [tier, setTier] = useState('chat')
      const [plan, setPlan] = useState(null)
      const [size, setSize] = useState(null)
      const [confirm, setConfirm] = useState('')
      const [busy, setBusy] = useState(false)

      const TIERS = [
        { id: 'chat', label: '清对话数据', hint: '清掉它聊出来的东西：记忆、技能、聊天流水、进出记录、会话映射、待加名单、用量、入站附件。凭据、管理员、白名单、人格、开关都不动。' },
        { id: 'factory', label: '恢复出厂设置', hint: '等于刚装好：上面那些全清，再加配置文件、机器人 secret、所有 MCP 凭据、浏览器登录态、下载的视频、自定义人格、预回复图。清完要重新走一遍引导向导。' },
      ]
      const cur = TIERS.find((t) => t.id === tier)

      const loadPlan = useCallback(async (which) => {
        const r = await get('/reset/plan?tier=' + encodeURIComponent(which))
        if (r?.ok) setPlan(r)
        else toast(r?.message || '读不到清单', 'err')
      }, [toast])

      useEffect(() => { void loadPlan('chat') }, [loadPlan])
      useEffect(() => { void get('/reset/size').then((r) => r?.ok && setSize(r)) }, [])

      const switchTier = (id) => { setTier(id); setConfirm(''); void loadPlan(id) }

      const run = async () => {
        if (confirm.trim() !== cur.label) { toast('确认框里要把「' + cur.label + '」四个字写上', 'err'); return }
        setBusy(true)
        const r = await post('/reset/run', { tier, confirm: confirm.trim() })
        setBusy(false)
        toast(r?.message || (r?.ok ? '清完了' : '没清成'), r?.ok ? 'ok' : 'err')
        if (r?.failed?.length) toast('没清掉的：' + r.failed.join('；'), 'err')
        setConfirm('')
        void loadPlan(tier)
        void get('/reset/size').then((x) => x?.ok && setSize(x))
        if (r?.ok && tier === 'factory') {
          toast('已恢复出厂设置，需要重启插件并重新走一遍引导向导', 'ok')
          void (reload && reload())
        } else if (r?.ok) {
          // 会话映射/记忆这些清完之后，页面上还挂着旧数据，得让它重读一遍
          void (reload && reload())
        }
      }

      const rows = (plan?.items || []).map((it) =>
        h('div', { key: it.key, className: 'wb-between', style: { padding: '5px 0', borderBottom: '1px solid var(--wb-line)' } },
          h('span', null, it.label),
          h('span', { className: 'wb-dim wb-small' }, it.files + ' 个文件 · ' + it.size)))

      return h(Card, {
        title: '数据管理',
        fold: true,
        hint: '这里的操作不可撤销，点了就没了。上面那档只清「聊出来的东西」，配置和凭据都留着；下面那档等于重新装一遍。',
      },
        h('div', { style: { display: 'flex', gap: 8, marginBottom: 12, flexWrap: 'wrap' } },
          TIERS.map((t) => h(Btn, {
            key: t.id, sm: true, kind: tier === t.id ? 'primary' : 'ghost',
            onClick: () => switchTier(t.id),
          }, t.label))),
        h('p', { className: 'wb-hint', style: { marginTop: 0 } }, cur.hint),

        plan ? h('div', { style: { marginBottom: 10 } },
          h('div', { className: 'wb-dim wb-small', style: { marginBottom: 6 } },
            plan.items.length
              ? '将清掉 ' + plan.items.length + ' 项，共 ' + plan.totalFiles + ' 个文件 · ' + plan.totalSize
              : '这一档现在没有可清的东西（目录是空的）'),
          rows,
          plan.keep && plan.keep.length
            ? h('div', { className: 'wb-dim wb-small', style: { marginTop: 8 } },
              '不会动：' + plan.keep.map((k) => k.label).join('、'))
            : null)
          : h('div', { className: 'wb-dim wb-small', style: { marginBottom: 10 } }, '正在读清单…'),

        size && size.bytes
          ? h('div', { className: 'wb-dim wb-small', style: { marginBottom: 10 } },
            '数据目录现在一共 ' + size.size + '（' + size.files + ' 个文件）')
          : null,

        h(Field, { label: '确认', tip: '把「' + cur.label + '」写进去才能点。这个操作不可撤销。' },
          h('input', {
            className: 'wb-input', value: confirm, placeholder: cur.label,
            onInput: (e) => setConfirm(e.target.value),
          })),

        h('div', { style: { display: 'flex', gap: 8, marginTop: 10 } },
          h(Btn, {
            kind: 'danger', disabled: busy || confirm.trim() !== cur.label,
            onClick: () => void run(),
          }, busy ? '正在清…' : cur.label),
          h(Btn, { kind: 'ghost', sm: true, onClick: () => { setConfirm(''); void loadPlan(tier) } }, '重新读清单')))
    }

    // ---------------- 概览 ----------------
    function Overview({ st, cfg, setWizard }) {
      return h('div', { className: 'wb-sect' },
        // 换过机器人时不在这儿提示：那是一次性事件，做成常驻横幅只会变成
        // 消不掉的噪音（而且恢复出厂后重填同一台会被误判成换机器人）。
        // 换完机器人 = admins 被清空，用户页的「现在没有主人」已经把该做的
        // 引导说清楚了。
        !st.setupDone ? h(Card, { title: '还没配置完', hint: '三步就能聊起来：填 bot_id+secret → 用手机给机器人发条私信拿自己的 userid → 把 userid 填成管理员。' },
          h(Btn, { kind: 'primary', onClick: () => setWizard(true) }, '打开引导向导'))
          : h(Card, { title: '引导向导', hint: '配好了也能再来一遍；只改你填的东西，不会重置已有设置。' },
            h(Btn, { kind: 'ghost', onClick: () => setWizard(true) }, '重新走一遍向导')),
        h(Card, { title: '跑起来了吗', hint: '这儿只显示事实，不猜。' },
          h('div', { className: 'wb-grid' },
            kv('长连接', st.connected ? '已连接' : '没连上', st.connected ? 'ok' : 'err'),
            kv('bot_id', cfg.botId || '没填', cfg.botId ? 'ok' : 'warn'),
            kv('密钥', st.ready ? '已存' : '没存', st.ready ? 'ok' : 'warn'),
            kv('凭据库', st.vault === 'service' ? 'DSH 凭据库' : '内存（重启会丢）', st.vault === 'service' ? 'ok' : 'warn'),
            kv('准入模式', cfg.accessMode === 'open' ? '开放（谁都能聊）' : '白名单', 'brand'),
            kv('数据目录', st.dataDir, 'brand'))))
    }
    function kv(k, v, cls) {
      return h('div', { key: k, className: 'wb-item' },
        h('div', { className: 'main' },
          h('div', { className: 't' }, k, h('span', { className: cx('wb-tag', cls) }, cls === 'ok' ? '正常' : cls === 'warn' ? '待办' : cls === 'err' ? '异常' : '')),
          h('div', { className: 'd wb-mono' }, String(v))))
    }

    // ---------------- 连接 ----------------
    function Connect({ cfg, st, quickToggle, toast, reload }) {
      const [botId, setBotId] = useState(cfg.botId || '')
      const [secret, setSecret] = useState('')
      const [busy, setBusy] = useState(false)
      const [rows, setRows] = useState([])
      useEffect(() => { setBotId(cfg.botId || '') }, [cfg.botId])
      useEffect(() => {
        void get('/sessions').then((r) => r?.ok && setRows(r.rows || []))
      }, [st.connected])
      const doConnect = async () => {
        setBusy(true)
        const r = await post('/connect', { botId: botId.trim(), secret: secret.trim() })
        setBusy(false)
        toast(r?.ok ? '连上了' : r?.message || '没连上', r?.ok ? 'ok' : 'err')
        setSecret('')
        void reload()
      }
      return h('div', { className: 'wb-sect' },
        h(Card, { title: '机器人凭据', hint: '在企业微信管理后台 → 应用管理 → 智能机器人 → API 模式里拿 bot_id 和 secret。密钥存进 DSH 凭据库，不写配置文件。' },
          h('div', { className: 'wb-grid' },
            h(Field, { label: 'bot_id', tip: '以 aib 开头的那串' },
              h('input', { className: 'wb-input wb-mono', value: botId, placeholder: 'aibXXXXXXXX', onChange: (e) => setBotId(e.target.value) })),
            h(Field, { label: 'secret', tip: '留空表示不改已有的' },
              h('input', { className: 'wb-input wb-mono', type: 'password', value: secret, placeholder: st.ready ? '已存（想改再填）' : '填一次就好', onChange: (e) => setSecret(e.target.value) }))),
          h('div', { className: 'wb-row', style: { marginTop: 12 } },
            h(Btn, { kind: 'primary', onClick: () => void doConnect(), disabled: busy || !botId.trim() }, busy ? '连接中…' : '保存并连接'),
            h(Btn, { kind: 'ghost', onClick: async () => { await post('/disconnect'); toast('已断开', 'ok'); void reload() } }, '断开'),
            h('span', { className: cx('wb-tag', st.connected ? 'ok' : 'err') }, st.connected ? '当前：已连接' : '当前：' + (st.reason || '没连上')))),
        h(Card, { title: '会话映射', hint: '每个私聊 / 每个群一个 DSH 会话，落在「企业微信 · AI」工作区里。同一个人会有一个私聊会话，加上他在每个群 @ 机器人时各一个群会话，所以一人多条是正常的。' },
          rows.length
            ? h('div', { className: 'wb-list' }, rows.map((r) => h('div', { key: r.key, className: 'wb-item' },
              h('span', { className: cx('wb-tag', 'brand') }, r.level === 'owner' ? '主人档' : '社交档'),
              h('div', { className: 'main' },
                h('div', { className: 't' }, r.title || r.key),
                h('div', { className: 'd wb-mono' }, r.sessionId || '')))))
            : h(Empty, null, '还没有会话。等第一条消息进来就会建。')))
    }

    // ---------------- 管理员 ----------------
    function Admins({ cfg, draft, setD, toast, reload, services }) {
      const [userid, setUserid] = useState('')
      const [name, setName] = useState('')
      const [open, setOpen] = useState('')
      const [mcpTab, setMcpTab] = useState('msg')
      const [mcpUrl, setMcpUrl] = useState('')
      const [testing, setTesting] = useState(false)
      const [edit, setEdit] = useState({ userid: '', name: '' })

      const add = async () => {
        if (!userid.trim()) return toast('先填 userid', 'err')
        const r = await post('/admin/add', { userid: userid.trim(), name: name.trim() })
        if (r?.ok) { setUserid(''); setName(''); toast('已添加', 'ok'); void reload() }
        else toast(r?.message || '添加失败', 'err')
      }
      const remove = async (id) => {
        const r = await post('/admin/remove', { userid: id })
        if (r?.ok) {
          // 删掉主人时后端会带一句说明（「现在没有主人了」），别丢掉
          toast(r.message || '已移除', r.message ? 'warn' : 'ok')
          if (open === id) setOpen('')
          void reload()
        } else toast(r?.message || '移除失败', 'err')
      }
      const saveEdit = async (id, role) => {
        const body = { userid: id }
        const nextId = String(edit.userid || '').trim()
        if (nextId && nextId !== id) body.nextUserid = nextId
        if (edit.name !== '') body.name = edit.name
        if (role) body.role = role
        const r = await post('/admin/update', body)
        if (!r?.ok) { toast(r?.message || '没改成', 'err'); return }
        // 凭据没搬过去这类情况必须说出来，否则用户以为改好了
        if (r.warning) toast(r.warning, 'warn')
        else toast(role === 'owner' ? '已设为主人' : role === 'admin' ? '已降为管理员' : '改好了', 'ok')
        setEdit({ userid: '', name: '' })
        if (body.nextUserid && open === id) setOpen(body.nextUserid)
        void reload()
      }
      const setOne = async (id, service, url) => {
        const r = await post('/admin/mcp', { userid: id, service, url })
        if (!r?.ok) { toast(r?.message || '没存上', 'err'); return }
        // 后端会把「凭据只进了内存」「凭据库没删掉旧值」这类情况放在 warning 里。
        // 丢掉它 = 用户看到「已存」，重启后静默失效 —— 最难查的那种故障。
        if (r.warning) toast(r.warning, 'warn')
        else toast(url ? '已存' : '已清空', 'ok')
        void reload()
      }
      const test = async (id, service) => {
        setTesting(true)
        const r = await post('/mcp/test', { userid: id, service })
        setTesting(false)
        if (r?.ok) {
          toast(r.note ? `通的（${r.note}）` : `通了，${r.count} 个工具：${(r.names || []).slice(0, 4).join('、')}…`, 'ok')
          return
        }
        // 授权过期时企微会在 help_message 里给授权入口，必须让人点得到 ——
        // 只显示一行「authorization expired」，用户根本不知道该去哪改。
        if (r?.needAuth) {
          toast('企微说这个机器人的权限过期了，点右边去授权', 'err', r.url)
          return
        }
        toast(r?.message || '连不上', 'err')
      }
      // 没有主人这件事必须写在脸上。
      // 之前加管理员时没显式点名 role，第一个管理员落成 admin、owner 一个都没有 ——
      // 主人档位的工具（碰本机文件、开浏览器）谁也拿不到，而界面上一切正常，
      // 只有发文件时才会莫名其妙被拦。现在至少能一眼看出来。
      const hasOwner = cfg.admins.some((a) => a.role === 'owner')
      return h('div', { className: 'wb-sect' },
        hasOwner ? null : h('div', { className: 'wb-hint', style: { color: '#b45309', marginBottom: 10 } },
          '现在没有主人。主人档位（碰本机文件、开浏览器、发文件）暂时谁都用不了 —— 在下面任意一行的「配置」里点「设为主人」。'),
        h(Card, { title: '加管理员', hint: 'userid 让本人给机器人发一条私信就能看到（机器人会回他的 ID）。' + (hasOwner ? '已有主人，新加的是普通管理员（只能聊，碰不了本机）。' : '还没有主人，第一个加进来的会自动成为主人（有电脑权限）。') },
          h('div', { className: 'wb-grid' },
            h(Field, { label: 'userid', tip: '企业内唯一，形如 woFAKEAAAA11…' },
              h('input', { className: 'wb-input wb-mono', value: userid, onChange: (e) => setUserid(e.target.value) })),
            h(Field, { label: '称呼（可选）' },
              h('input', { className: 'wb-input', value: name, onChange: (e) => setName(e.target.value) }))),
          h('div', { className: 'wb-row', style: { marginTop: 12 } }, h(Btn, { kind: 'primary', onClick: () => void add() }, '添加'))),
        // 标题不再带「（N）」：卡片里每一行都摆着，数一眼就看出来，
        // 而「（1）」这种写法在中文里更像「第 1 页」或「第 1 个」，反而要愣一下。
        h(Card, { title: '管理员列表', hint: '主人档只有一个人。每个管理员可以单独填自己的 MCP 地址 —— 不填就用主人的，都没填就用不了。' },
          cfg.admins.length ? h('div', { className: 'wb-list' }, cfg.admins.map((a) => h('div', { key: a.userid, className: 'wb-item', style: { alignItems: 'flex-start', flexDirection: 'column' } },
            h('div', { className: 'wb-row', style: { width: '100%' } },
              h('span', { className: cx('wb-tag', a.role === 'owner' ? 'brand' : 'ok') }, a.role === 'owner' ? '主人' : '管理员'),
              h('div', { className: 'main' },
                h('div', { className: 't' }, a.name || a.userid),
                h('div', { className: 'd wb-mono' }, a.userid)),
              h(Btn, {
                sm: true, kind: 'primary',
                // 展开时把当前值灌进编辑框，否则用户得自己再抄一遍 userid
                onClick: () => {
                  const opening = open !== a.userid
                  setOpen(opening ? a.userid : '')
                  setEdit(opening ? { userid: a.userid, name: a.name || '' } : { userid: '', name: '' })
                },
              }, open === a.userid ? '收起' : '个人配置'),
              // 主人那行原来连「移除」都没有，等于「主人删不掉」。
              // 现在两个都能删 —— 删完没有主人是允许的（主人档位的工具暂时没人能用），
              // 比「自动把下一个人提成主人」安全。
              h(Btn, { sm: true, kind: 'danger', onClick: () => void remove(a.userid) }, '移除')),
            open === a.userid ? h('div', { style: { width: '100%', marginTop: 10, paddingTop: 10, borderTop: '1px dashed var(--wb-line)' } },
              // ---- 改身份 ----
              // userid 填错了（比如把后台明文 ID 当成加密 userid）原来只能删了重加，
              // 而主人那行删不掉、删了又会被自动提回来 —— 于是彻底改不了。
              h('div', { className: 'wb-row', style: { marginBottom: 8, gap: 8 } },
                h('input', {
                  className: 'wb-input wb-mono', style: { flex: '1 1 260px' }, value: edit.userid,
                  placeholder: 'userid（让本人给机器人发条私信就能看到）',
                  onChange: (e) => setEdit({ ...edit, userid: e.target.value }),
                }),
                h('input', {
                  className: 'wb-input', style: { flex: '0 1 140px' }, value: edit.name,
                  placeholder: '称呼（可选）',
                  onChange: (e) => setEdit({ ...edit, name: e.target.value }),
                }),
                h(Btn, {
                  sm: true, kind: 'primary',
                  disabled: !String(edit.userid || '').trim(),
                  onClick: () => void saveEdit(a.userid),
                }, '保存'),
                a.role === 'owner'
                  ? h(Btn, { sm: true, kind: 'ghost', onClick: () => void saveEdit(a.userid, 'admin') }, '降为管理员')
                  : h(Btn, { sm: true, kind: 'ghost', onClick: () => void saveEdit(a.userid, 'owner') }, '设为主人')),
              h('div', { className: 'wb-hint', style: { marginBottom: 10 } },
                a.role === 'owner'
                  ? '这是主人档，能碰本机文件、开浏览器。改 userid 时已配的 MCP 地址会一起搬过去。'
                  : '普通管理员只能聊，碰不了本机文件。设成主人会把原来的主人降级（主人只有一个）。'),
              // ---- 配 MCP ----
              // 按钮叫「个人配置」了，这块得自己站出来说一句「这是 MCP」，
              // 否则展开后一堆服务标签没头没尾，看不出是配什么的。
              h('div', { className: 'wb-hint', style: { marginBottom: 8, fontWeight: 600, color: 'var(--wb-text)' } }, 'MCP 服务'),
              // 授权有效期这件事必须写在最前面，而且要说清「到期不用重新填链接」。
              // 真实场景：一周后机器人突然读不了群历史、发不了文件，用户的第一反应是
              // 「地址填错了 / key 失效了」，于是把辛苦找来的 apikey 重新翻一遍再贴一次 ——
              // 其实只要点一下授权入口刷新就行，链接一个字都不用改。
              h('div', { className: 'wb-hint', style: { marginBottom: 8 } },
                '企微的 MCP 授权只管一周，到期后这一项会开始报「没权限」。到时候点「去企微授权」重新授权就行 —— 地址和 apikey 都不用改、不用重填。'),
              h('div', { className: 'wb-row', style: { marginBottom: 8 } },
                h('div', { className: 'wb-seg' }, (services || []).map((s) => h('button', {
                  key: s.id, type: 'button', className: cx(mcpTab === s.id && 'on'),
                  // publicConfig 下发的是「配过没配过」的布尔，不是 URL —— 绝不能当值塞进输入框，
                  // 否则框里显示 "true"，点「存」还会因为 mcpUrl.trim() 崩掉。
                  onClick: () => { setMcpTab(s.id); setMcpUrl('') },
                }, s.name)))),
              h(Field, {
                label: (services || []).find((s) => s.id === mcpTab)?.name || mcpTab,
                tip: (services || []).find((s) => s.id === mcpTab)?.hint || '',
              }, h('input', {
                className: 'wb-input wb-mono', value: mcpUrl,
                placeholder: a.mcp?.[mcpTab]
                  ? '已配过。要换地址就粘贴新的覆盖，留空点「存」不生效'
                  : 'https://qyapi.weixin.qq.com/mcp/v2/bot/…?apikey=…',
                onChange: (e) => setMcpUrl(e.target.value),
              })),
              h('div', { className: 'wb-row', style: { marginTop: 8 } },
                // 空值在后端 = 清空。所以「存」必须挡住空输入，
                // 否则想改地址时手一抖点了存，配好的服务直接被抹掉。
                h(Btn, { sm: true, kind: 'primary', disabled: !String(mcpUrl || '').trim(), onClick: () => void setOne(a.userid, mcpTab, String(mcpUrl || '').trim()) }, '存'),
                h(Btn, { sm: true, onClick: () => void test(a.userid, mcpTab), disabled: testing }, testing ? '测…' : '测一下'),
                h(Btn, { sm: true, kind: 'ghost', onClick: () => { setMcpUrl(''); void setOne(a.userid, mcpTab, '') } }, '清空'),
                a.mcp?.[mcpTab] ? h('span', { className: 'wb-tag ok' }, '已配') : h('span', { className: 'wb-tag' }, '没配'))) : null)))
            : h(Empty, null, '还没加管理员。没有管理员，机器人不会认任何人是主人。')),
        h(Card, { title: '主人私聊长任务档位', hint: '只影响主人私聊（第一个管理员），普通管理员私聊不受影响。' },
          h('div', { className: 'wb-field' },
            h('label', null,
              '主人私聊长任务档位',
              h(Tip, { text: '只影响主人私聊（第一个管理员）。开：多挂两套工具 —— 后台任务（长活丢后台，你先聊别的，跑完再取结果）和定时任务（让它到点自己干活）。关：一轮一答，长活会一直占着会话没法回你。' })),
            h('div', { className: 'wb-switch-row' },
              h(Switch, { on: !!(draft?.longTasks ?? cfg.longTasks), onChange: (v) => setD('longTasks', v) }),
              h('span', { className: 'lbl' }, (draft?.longTasks ?? cfg.longTasks) ? '开（有 jobs / schedule）' : '关（一轮一答）')))))
    }

    // ---------------- 准入 ----------------
    // 三张卡：谁能来（白名单）、谁想进来（待加名单）、连发合并。
    //
    // 白名单条目在面板里长这样：{ userId, name }。userId 是匹配键，不可空；
    // name 只是给人看的备注（陌生人自己发消息时企微会带昵称），删改都不影响准入。
    // 所以下面所有操作都按 userId / chatId 定位，绝不按 name。
    // ---------------- 人员映射 ----------------
    // 为什么要有这张卡：
    //   记忆是按「渠道里的那个 id」分别存文件的（企微一个、将来的 QQ 一个），
    //   但人的身份是跨渠道的一个 —— 同一个人换了号、或者在两个渠道都用，
    //   不把两个 id 绑起来，换个号进来它就不认识你了，记忆也不会跟着走。
    //
    // 为什么把绑定做成「显式动作」而不是自动猜：
    //   猜错了等于把两个人的记忆并到一起，是隐私事故。宁可让管理员点两下。
    function People({ cfg, toast, reload }) {
      const [rows, setRows] = useState(null)
      const [stat, setStat] = useState(null)
      const [onlyMulti, setOnlyMulti] = useState(true)
      const [aId, setAId] = useState('')
      const [bId, setBId] = useState('')
      const [busy, setBusy] = useState(false)

      const load = useCallback(async () => {
        const r = await get('/people')
        if (r?.ok) { setRows(r.rows || []); setStat(r.stats || null) }
        else setRows([])
      }, [])
      useEffect(() => { void load() }, [load])

      const bind = async () => {
        const a = aId.trim()
        const b = bId.trim()
        if (!a || !b) return toast('两个 id 都要填', 'err')
        if (a === b) return toast('填了两个一样的 id', 'err')
        setBusy(true)
        const r = await post('/people/bind', { a: { channel: 'wecom', userId: a }, b: { channel: 'wecom', userId: b } })
        setBusy(false)
        if (r?.ok) {
          setRows(r.rows || [])
          setStat(r.stats || null)
          setAId('')
          setBId('')
          toast('绑好了，这两边从现在起记得的是同一件事', 'ok')
        } else toast(r?.message || '绑定失败', 'err')
      }

      const unbind = async (account) => {
        const r = await post('/people/unbind', { channel: account.channel, userId: account.userId })
        if (r?.ok) {
          setRows(r.rows || [])
          setStat(r.stats || null)
          toast('已解绑', 'ok')
        } else toast(r?.message || '解绑失败', 'err')
      }

      const all = rows || []
      const shown = onlyMulti ? all.filter((p) => p.accounts > 1) : all

      return h(Card, {
        title: '人员映射',
        hint: '一个 id 一个记忆文件；同一个人在多个号上时，把它们绑成一个人，记忆就能通。绑之前先确认这两条 ID 真是同一个人 —— 绑错了等于把两个人的记忆并到一起。',
      },
        h('div', { className: 'wb-row', style: { marginBottom: 10 } },
          h('input', {
            className: 'wb-input wb-mono', style: { flex: 1, minWidth: 140 },
            value: aId, placeholder: '要并掉的 userid',
            onChange: (e) => setAId(e.target.value),
          }),
          h('span', { className: 'wb-dim', style: { alignSelf: 'center' } }, '→'),
          h('input', {
            className: 'wb-input wb-mono', style: { flex: 1, minWidth: 140 },
            value: bId, placeholder: '并进这个 userid',
            onChange: (e) => setBId(e.target.value),
          }),
          h(Btn, { kind: 'primary', disabled: busy, onClick: () => void bind() }, '绑成一个人')),

        h('div', { className: 'wb-between', style: { marginBottom: 8 } },
          h('div', { className: 'wb-dim wb-small' },
            stat ? `认识 ${stat.people} 个人 · ${stat.accounts} 个账号 · ${stat.multi} 个有多个号` : '读取中…'),
          h('div', { className: 'wb-row' },
            h('label', { className: 'wb-row', style: { gap: 6, cursor: 'pointer' } },
              h('input', { type: 'checkbox', checked: onlyMulti, onChange: (e) => setOnlyMulti(e.target.checked) }),
              h('span', { className: 'wb-dim wb-small' }, '只看有多个号的')),
            h(Btn, { sm: true, kind: 'ghost', onClick: () => void load() }, '刷新'))),

        rows === null
          ? h('div', { className: 'wb-dim wb-small' }, '读取中…')
          : (shown.length
            ? h('div', { className: 'wb-list' }, shown.map((p) => h('div', { key: p.id, className: 'wb-item' },
              h('div', { className: 'main' },
                h('div', { className: 't' }, p.name || '（没名字）'),
                (p.list || []).map((acc) => h('div', { key: acc.channel + ':' + acc.userId, className: 'wb-between', style: { marginTop: 4 } },
                  h('div', null,
                    h('span', { className: 'wb-tag', style: { marginRight: 6 } }, acc.channel),
                    h('span', { className: 'wb-mono wb-small' }, acc.userId),
                    acc.name && acc.name !== p.name ? h('span', { className: 'wb-dim wb-small', style: { marginLeft: 6 } }, acc.name) : null),
                  (p.list || []).length > 1
                    ? h(Btn, { sm: true, kind: 'ghost', onClick: () => void unbind(acc) }, '解绑')
                    : null))))))
            : h(Empty, null, onlyMulti
              ? '还没有谁有多个号。等接了第二个渠道，或者有人换了号，这里就会出现；也可以在上面直接填两个 ID 绑。'
              : '还没记下任何人 —— 有人跟机器人说过话之后，这里就有了。'))
      )
    }

    function Access({ cfg, draft, setD, toast, reload }) {
      const [uid, setUid] = useState('')
      const [gid, setGid] = useState('')
      const [pend, setPend] = useState(null)
      // 待加名单是服务端热数据（陌生人一来就变），不进 cfg、不进 draft，
      // 也不该被「保存」按钮管 —— 单独拉、单独放行。
      const loadPend = useCallback(() => {
        void get('/pending').then((r) => { if (r?.ok) setPend(r.items || []) })
      }, [])
      useEffect(() => { loadPend() }, [loadPend])

      const users = draft.allow?.users || []
      const groups = draft.allow?.groups || []
      const addUser = (userId, name) => {
        const v = String(userId || '').trim()
        if (!v) return
        if (users.some((u) => u.userId === v)) return
        setD('allow.users', [...users, { userId: v, name: String(name || '').trim() }])
      }
      const addGroup = (chatId, name) => {
        const v = String(chatId || '').trim()
        if (!v) return
        if (groups.some((g) => g.chatId === v)) return
        setD('allow.groups', [...groups, { chatId: v, name: String(name || '').trim() }])
      }
      // 待加名单放行：直接落库不走 draft。理由是这里本来就绕开了「保存」流程
      // （陌生人随时在来，等用户点保存才生效太别扭），而且动作幂等、可撤销
      // （放行之后名单上就有「删」按钮）。
      const approve = async (item) => {
        const r = await post('/pending/add', { kind: item.kind, id: item.id, name: item.name })
        if (r?.ok) { toast(item.kind === 'group' ? '群已放行' : `${item.name || item.id} 已放行`, 'ok'); void reload(); loadPend() }
        else toast(r?.message || '放行失败', 'err')
      }
      const dismiss = async (item) => {
        const r = await post('/pending/drop', { kind: item.kind, id: item.id })
        if (r?.ok) { setPend(r.items || []); toast('已忽略', 'ok') } else toast(r?.message || '删除失败', 'err')
      }

      const pendingCard = h(Card, {
        title: '等着进来的（' + (pend === null ? '…' : pend.length) + '）',
        hint: '谁给机器人发过消息但被挡下了，就会出现在这。点「放行」直接进白名单，不用让对方抄 ID 给你。',
      },
        pend === null
          ? h('div', { className: 'wb-dim wb-small' }, '读取中…')
          : (pend.length
            ? h('div', { className: 'wb-list' }, pend.map((it) => h('div', { key: it.kind + ':' + it.id, className: 'wb-item' },
              h('div', { className: 'main' },
                h('div', { className: 't' },
                  it.name || (it.kind === 'group' ? '（没取到群名）' : '（没取到昵称）'),
                  it.kind === 'group' ? h('span', { className: 'wb-tag', style: { marginLeft: 6 } }, '群') : null,
                  it.count > 1 ? h('span', { className: 'wb-tag', style: { marginLeft: 6 } }, '说过 ' + it.count + ' 次') : null),
                h('div', { className: 'wb-dim wb-small wb-mono' }, it.id)),
              h('div', { className: 'wb-row' },
                h(Btn, { sm: true, kind: 'primary', onClick: () => void approve(it) }, '放行'),
                h(Btn, { sm: true, kind: 'ghost', onClick: () => void dismiss(it) }, '忽略')))))
            : h(Empty, null, '还没有人等着 —— 陌生人给机器人发消息后会自动出现在这里。')),
        h('div', { className: 'wb-row', style: { marginTop: 10 } },
          h(Btn, { sm: true, kind: 'ghost', onClick: loadPend }, '刷新')))

      return h('div', { className: 'wb-sect' },
        h(Card, { title: '准入模式', hint: '白名单（开源默认）：只有名单里的人/群能聊。开放：谁给机器人发消息都能聊，还能自动登记名单，方便以后切回白名单。' },
          h('div', { className: 'wb-seg' },
            h('button', { type: 'button', className: cx(draft.accessMode === 'whitelist' && 'on'), onClick: () => setD('accessMode', 'whitelist') }, '白名单'),
            h('button', { type: 'button', className: cx(draft.accessMode === 'open' && 'on'), onClick: () => setD('accessMode', 'open') }, '开放模式')),
          draft.accessMode === 'open' ? h('div', { className: 'wb-between', style: { marginTop: 12 } },
            h('div', null,
              h('div', null, '自动登记来过的人 / 群'),
              h('div', { className: 'wb-dim wb-small' }, '开放模式下把每个来过的都记进名单，将来切白名单时名单现成')) ,
            h(Switch, { on: !!draft.autoRegister, onChange: (v) => setD('autoRegister', v) })) : null),
        pendingCard,
        h(Card, { title: '可聊天的人（' + users.length + '）', hint: '按 userid 认人。让对方给机器人发私信，机器人会把他的 ID 告诉他；更省事的办法是看上面那张「等着进来的」。' },
          h('div', { className: 'wb-row', style: { marginBottom: 10 } },
            h('input', { className: 'wb-input wb-mono', style: { flex: 1, minWidth: 200 }, value: uid, placeholder: 'userid', onChange: (e) => setUid(e.target.value) }),
            h(Btn, {
              kind: 'primary', onClick: () => {
                addUser(uid)
                setUid('')
              },
            }, '加')),
          users.length
            ? h('div', { className: 'wb-list' }, users.map((u) => h('div', { key: u.userId, className: 'wb-item' },
              h('div', { className: 'main' },
                h('div', { className: 't wb-mono' }, u.userId),
                u.name ? h('div', { className: 'wb-dim wb-small' }, u.name) : null,
                u.fromAdmin ? h('div', { className: 'wb-dim wb-small' }, '管理员，自动在这里') : null),
              h(Btn, {
                sm: true, kind: 'ghost',
                // 管理员自动补进来的条目不给删：删了下次读配置又会被补回来，
                // 「删了又回来」最容易让人以为名单坏了。要移除就去上面的管理员列表里删。
                disabled: u.fromAdmin === true,
                title: u.fromAdmin === true ? '管理员自动在此名单里，请到「管理员」里移除' : '',
                // 按 userId 过滤，别按对象引用 —— 数组是每次渲染重建的，
                // 按引用比对从来没命中过，点了没反应。
                onClick: () => setD('allow.users', users.filter((x) => x.userId !== u.userId)),
              }, '删'))))
            : h(Empty, null, '名单是空的 —— 白名单模式下谁也聊不了。')),
        h(Card, { title: '可聊天的群（' + groups.length + '）', hint: '群 chatid。没 @ 机器人也进不来消息（企微协议如此），但名单里没有的群，@ 了也不理。' },
          h('div', { className: 'wb-row', style: { marginBottom: 10 } },
            h('input', { className: 'wb-input wb-mono', style: { flex: 1, minWidth: 200 }, value: gid, placeholder: '群 chatid', onChange: (e) => setGid(e.target.value) }),
            h(Btn, {
              kind: 'primary', onClick: () => {
                addGroup(gid)
                setGid('')
              },
            }, '加')),
          groups.length
            ? h('div', { className: 'wb-list' }, groups.map((g) => h('div', { key: g.chatId, className: 'wb-item' },
              h('div', { className: 'main' },
                h('div', { className: 't wb-mono' }, g.chatId),
                g.name ? h('div', { className: 'wb-dim wb-small' }, g.name) : null),
              h(Btn, { sm: true, kind: 'ghost', onClick: () => setD('allow.groups', groups.filter((x) => x.chatId !== g.chatId)) }, '删'))))
            : h(Empty, null, '还没有群。')),
        h(Card, { title: '连发合并', hint: '对方打字慢时会连发好几条。等停下来了再一起处理，只回最后一条的消息 ID（企微规定只能回刚收到的）。' },
          h('div', { className: 'wb-between' },
            h('div', null, h('div', null, '启用合并'), h('div', { className: 'wb-dim wb-small' }, '关掉就是每条都回，容易刷屏')),
            h(Switch, { on: !!draft.merge?.enabled, onChange: (v) => setD('merge.enabled', v) })),
          h('div', { className: 'wb-grid', style: { marginTop: 12 } },
            h(Field, { label: '私聊停顿阈值（秒）', tip: '0.5 ~ 10' },
              h('input', { className: 'wb-input', type: 'number', step: '0.5', min: '0.5', max: '10', value: draft.merge?.waitSec ?? 2.5, onChange: (e) => setD('merge.waitSec', Number(e.target.value)) })),
            h(Field, { label: '私聊最长等（秒）', tip: '1 ~ 60' },
              h('input', { className: 'wb-input', type: 'number', min: '1', max: '60', value: draft.merge?.maxSec ?? 8, onChange: (e) => setD('merge.maxSec', Number(e.target.value)) })),
            h(Field, { label: '群聊停顿阈值（秒）', tip: '0.5 ~ 10' },
              h('input', { className: 'wb-input', type: 'number', step: '0.5', min: '0.5', max: '10', value: draft.merge?.groupWaitSec ?? 5, onChange: (e) => setD('merge.groupWaitSec', Number(e.target.value)) })),
            h(Field, { label: '群聊最长等（秒）', tip: '1 ~ 60' },
              h('input', { className: 'wb-input', type: 'number', min: '1', max: '60', value: draft.merge?.groupMaxSec ?? 15, onChange: (e) => setD('merge.groupMaxSec', Number(e.target.value)) }))),
          h('div', { className: 'wb-dim wb-small', style: { marginTop: 8 } },
            '「先回一句」的开关和文案在「功能」栏里。')))
    }

    // ---------------- 工作目录迁移 ----------------
    // 工作区按「路径」认身份：换目录 = 换个工作区。
    // 老会话不会消失（还在老工作区里，侧栏能看到），下次有人发消息会在新目录里开新会话。
    function WorkspaceMigrate({ toast, reload }) {
      const [info, setInfo] = useState(null)
      const [dir, setDir] = useState('')
      const [probe, setProbe] = useState(null)
      const [busy, setBusy] = useState(false)
      const load = useCallback(async () => {
        const r = await get('/workspace')
        if (r?.ok) { setInfo(r); setDir((d) => d || r.dir || '') }
      }, [])
      useEffect(() => { void load() }, [load])
      const check = async () => {
        if (!dir.trim()) return toast('先填个目录', 'err')
        setBusy(true)
        const r = await post('/workspace/check', { dir: dir.trim() })
        setBusy(false)
        setProbe(r)
        toast(r?.message || (r?.ok ? '目录可用' : '目录不可用'), r?.ok ? 'ok' : 'err')
      }
      const migrate = async () => {
        if (!dir.trim()) return toast('先填个目录', 'err')
        if (!window.confirm('切到「' + dir.trim() + '」？\n\n老会话还在老工作区里能看到，但下次有人发消息会在新目录里开新会话。')) return
        setBusy(true)
        const r = await post('/workspace/migrate', { dir: dir.trim() })
        setBusy(false)
        if (r?.ok) { toast(r.message || '已迁移', 'ok'); setProbe(null); void load(); void reload() }
        else toast(r?.message || '迁移失败', 'err')
      }
      return h('div', null,
        h(Row, {
          title: '当前工作区目录',
          desc: info ? info.title + (info.exists ? '' : '（目录还不存在）') : '读取中…',
          right: h('span', { className: 'wb-mono wb-small' }, info?.dir || '—'),
        }),
        h(Field, { label: '新目录', tip: '绝对路径。换目录 = 换工作区；老的会话不会丢，还在老工作区里。' },
          h('input', {
            className: 'wb-input wb-mono',
            value: dir,
            placeholder: 'D:\\WeComBot\\chats',
            onChange: (e) => { setDir(e.target.value); setProbe(null) },
          })),
        h('div', { className: 'wb-row', style: { marginTop: 10 } },
          h(Btn, { onClick: () => void check(), disabled: busy }, '检查目录'),
          h(Btn, { kind: 'primary', onClick: () => void migrate(), disabled: busy }, '迁移到新目录'),
          probe ? h('span', { className: cx('wb-small', probe.ok ? 'wb-dim' : 'wb-err') }, probe.message) : null),
        h('div', { className: 'wb-dim wb-small', style: { marginTop: 10 } },
          '留空用默认 %USERPROFILE%\\WeComBot\\chats。迁移只改 DSH 会话放哪，不影响企微那边任何设置。'))
    }

    // ---------------- 人格 ----------------
    // 可以存好几份，挑一份用。
    //
    // 「保存」永远只覆盖当前这份（按 id 定位）。以前按钮只写「保存人格」，很多人
    // 以为改个标题再保存就是存成新的一份，结果原来那份被换掉了 —— 现在两条路都
    // 摆明：改这份就保存，想留住原件就另存为。
    function Persona({ cfg, draft, setD, toast, reload }) {
      const [rows, setRows] = useState([])
      const [cur, setCur] = useState(null)
      const [text, setText] = useState('')
      const [name, setName] = useState('')
      const [fresh, setFresh] = useState('')
      const [copyAs, setCopyAs] = useState('')
      const [busy, setBusy] = useState(false)
      const load = useCallback(async () => {
        const r = await get('/personas')
        if (r?.ok) setRows(r.rows || [])
      }, [])
      useEffect(() => { void load() }, [load])
      useEffect(() => {
        void get('/persona?id=' + encodeURIComponent(draft.persona?.current || 'default')).then((r) => {
          if (r?.ok) { setCur(r.persona); setText(r.persona.body || ''); setName(r.persona.name || '') }
        })
      }, [draft.persona?.current])
      const pick = async (id) => { setD('persona.current', id) }
      const saveP = async () => {
        if (!cur) return
        const r = await post('/persona/save', { id: cur.id, name: name || cur.name, body: text, select: true })
        if (r?.ok) { toast('人格已保存', 'ok'); void load(); void reload() }
        else toast(r?.message || '保存失败', 'err')
      }
      const makeNew = async () => {
        const id = fresh.trim()
        if (!id) { toast('先起个名字', 'err'); return }
        setBusy(true)
        const r = await post('/persona/create', { id, name: id, body: '' })
        setBusy(false)
        if (r?.ok) { setFresh(''); toast('建好了一份空白人格', 'ok'); void load(); setD('persona.current', r.id) }
        else toast(r?.message || '新建失败', 'err')
      }
      // 另存为：把编辑区现在的内容写到新的一份下，原来那份不动。
      const copyTo = async () => {
        const id = copyAs.trim()
        if (!id) { toast('先给副本起个名字', 'err'); return }
        if (rows.some((p) => p.id === id)) { toast('这个名字已经有一份了', 'err'); return }
        setBusy(true)
        const r = await post('/persona/create', { id, name: name || id, body: text })
        setBusy(false)
        if (r?.ok) { setCopyAs(''); toast('已另存为一份新人格，原来那份没动', 'ok'); void load(); setD('persona.current', r.id) }
        else toast(r?.message || '另存失败', 'err')
      }
      const drop = async (id) => {
        const r = await post('/persona/delete', { id })
        if (r?.ok) { toast('删了（备份留在 personas/.trash）', 'ok'); void load(); void reload() }
        else toast(r?.message || '删不掉', 'err')
      }
      // 换人格时提醒去企微后台改名 —— 那边改不了名（企微不开放这个接口）。
      // 不改也不会认知错乱，名字已经不进系统提示了，只是别人 @ 它时看到的还是旧名字。
      const switched = cur && cur.id !== 'default' && (cfg.botName || '').trim() === ''
      const observed = (cfg.observedBotName || '').trim()
      const typed = String(draft?.botName ?? cfg.botName ?? '').trim()
      return h('div', { className: 'wb-sect' },
        h(Card, { title: '名牌', hint: '别人在企微里怎么称呼它。留空就只按群里学到的名字走；两边都填了，两个名字都会答应。' },
          h('div', { className: 'wb-grid' },
            h(Field, { label: '名牌' },
              h('input', { className: 'wb-input', value: draft?.botName ?? cfg.botName ?? '', placeholder: '比如海棠；留空也能用', onChange: (e) => setD('botName', e.target.value) }))),
          // 学到名字这件事以前配了名牌就永久关掉，面板上永远是空的。
          // 现在一律记录，这里就把「企微那边现在到底叫什么」摊给用户看 ——
          // 名牌是指板，学到的那个是事实，对不上时得让用户知道该改哪边。
          // 「用这个」是根治那个残留窗口的：点一下名牌就同步过去，以后每条都干净。
          // 只说让人自己去改，多数人不会动 —— 那这个窗口就一直开着。
          observed
            ? h('div', { style: { marginTop: 8 } },
              h('div', { className: 'wb-row', style: { alignItems: 'center' } },
                h('span', { className: 'wb-hint', style: { margin: 0 } },
                  '群里最近 @ 它用的名字是「' + observed + '」。',
                  typed && typed !== observed
                    ? ' 跟你上面填的不一样 —— 企微后台改过名的话，以那边为准。'
                    : '',
                  !typed ? ' 没填名牌，剥 @ 前缀时就按这个来。' : ''),
                typed && typed !== observed
                  ? h(Btn, { sm: true, onClick: () => { setD('botName', observed); toast('名牌改成「' + observed + '」，保存后生效', 'ok') } }, '用这个')
                  : null),
              typed && typed !== observed
                ? h('div', { className: 'wb-dim wb-small', style: { marginTop: 6 } },
                  '换名字之后群里第一条可能吃掉一个字：企微插 @ 时会在名字后面带个空格，'
                  + '所以「@' + observed + ' 」我按整段称呼剥掉'
                  + (String(observed).startsWith(String(typed)) && String(observed).length > String(typed).length
                    ? '，万一其中「' + String(observed).slice(String(typed).length) + '」是你正文的开头，也一起剥了'
                    : '')
                  + '。不过我会在那条消息里告诉模型「这几个字可能属于正文」，它读得出来。'
                  + '学到了之后，下一条就干净了。')
                : null)
            : h('div', { className: 'wb-hint', style: { marginTop: 8 } },
              '还没在群里见过别人 @ 它，所以学不到名字。在群里 @ 一下它，这里就会显示企微那边的实际叫法。')),
        h(Card, { title: '选人格', hint: '人格就是系统提示词的前半段，决定它是什么脾气、怎么说话。改完下一轮就生效，不用重启。' },
          rows.length
            ? h('div', { className: 'wb-list' }, rows.map((p) => h('div', { key: p.id, className: 'wb-item' },
              h('span', { className: cx('wb-tag', p.id === draft.persona?.current && 'brand') }, p.id === draft.persona?.current ? '在用' : '可选'),
              h('div', { className: 'main' }, h('div', { className: 't' }, p.name), h('div', { className: 'd' }, p.id + ' · ' + (p.tags || []).join(' / '))),
              h(Btn, { sm: true, onClick: () => void pick(p.id) }, '用它'),
              h(Btn, { sm: true, kind: 'ghost', onClick: () => void drop(p.id) }, '删'))))
            : h(Empty, null, '没有人格文件。')),
        h(Card, { title: '新建一份', hint: '名字只能用字母、数字、下划线、短横线，建完在下面写正文。' },
          h('div', { className: 'wb-row' },
            h('input', { className: 'wb-input', style: { maxWidth: 260 }, value: fresh, placeholder: '比如 bt7274', onChange: (e) => setFresh(e.target.value) }),
            h(Btn, { onClick: () => void makeNew(), disabled: busy || !fresh.trim() }, '新建'))),
        cur ? h(Card, { title: '编辑：' + cur.id, hint: '这一份的身份就是它的 id（' + cur.id + '），标题只是显示用，改了也不会变成另一份。保存 = 覆盖它。' },
          h('div', { className: 'wb-grid' },
            h(Field, { label: '标题（显示用，不影响身份）' }, h('input', { className: 'wb-input', value: name, onChange: (e) => setName(e.target.value) }))),
          h('div', { style: { marginTop: 10 } },
            h('textarea', { className: 'wb-area', value: text, onChange: (e) => setText(e.target.value), spellCheck: false })),
          h('div', { className: 'wb-row', style: { marginTop: 10 } },
            h(Btn, { kind: 'primary', onClick: () => void saveP() }, '保存（覆盖这一份）'),
            h('span', { className: 'wb-dim wb-small' }, '内置的那份删不掉；想大改就另存为一份新的。')),
          h('div', { className: 'wb-row', style: { marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--wb-line, rgba(127,127,127,.18))' } },
            h('span', { className: 'wb-dim wb-small' }, '想保住原件：'),
            h('input', { className: 'wb-input', style: { maxWidth: 200 }, value: copyAs, placeholder: '新名字，比如 bt7274-v2', onChange: (e) => setCopyAs(e.target.value) }),
            h(Btn, { onClick: () => void copyTo(), disabled: busy || !copyAs.trim() }, '另存为一份新人格'))) : null,
        switched ? h('div', { className: 'wb-hint', style: { marginTop: 2 } },
          '换了人格，记得去企业微信后台把这台机器人的名字也改一下 —— 那边改不了我们就改不了。不改也能用：名牌还是旧的，别人喊旧名字它照样答应，只是和你现在写的人格看起来对不上。') : null)
    }

    // ---------------- 功能 ----------------
    function Features({ draft, setD, toast, reload, st }) {
      // 这里只留「确实需要选」的东西。看视频、收文件、MCP 写、真人身份发消息都不再是开关 ——
      // 它们的边界由「是不是管理员」「是私聊还是群」决定，不靠用户记得去打开。
      const browserMode = draft.features?.browser || 'admin'
      const localAccess = draft.features?.localFileAccess || 'ownerAdmin'
      const localScope = draft.features?.localFileScope || 'roots'
      // 加目录的输入框。放组件里而不是全局：这是「正在填、还没保存」的草稿，
      // 跟着草稿走才不会被一次重新渲染清掉。
      const [localNewDir, setLocalNewDir] = useState('')
      return h('div', { className: 'wb-page' },
        h(Card, {
          title: '浏览器操作',
          hint: '机器人可以开一个独立浏览器去操作网页（内网系统、网店后台这类）。群聊永远不给。',
        },
          h('div', { className: 'wb-seg' },
            h('button', {
              type: 'button', className: cx(browserMode === 'admin' && 'on'),
              onClick: () => setD('features.browser', 'admin'),
            }, '管理员可用'),
            h('button', {
              type: 'button', className: cx(browserMode === 'all' && 'on'),
              onClick: () => setD('features.browser', 'all'),
            }, '所有私聊可用'),
            h('button', {
              type: 'button', className: cx(browserMode === 'off' && 'on'),
              onClick: () => setD('features.browser', 'off'),
            }, '关掉')),
          h('div', { className: 'wb-dim wb-small', style: { marginTop: 8 } },
            browserMode === 'all'
              ? '所有私聊的人都能让它开浏览器 —— 这台电脑上的登录态也跟着对所有人可见。想清楚再开。'
              : browserMode === 'off'
                ? '谁都开不了。已经开着的浏览器不会自己关，去「连接」里点断开。'
                : '只有管理员的私聊能用。默认就是这个。')),

        h(Card, {
          title: '本地文件',
          hint: '机器人能不能读、看、发这台电脑上的文件。群聊永远不做这些事。',
        },
          h('div', { className: 'wb-dim wb-small', style: { marginBottom: 6 } }, '谁能用'),
          h('div', { className: 'wb-seg' },
            h('button', {
              type: 'button', className: cx(localAccess === 'owner' && 'on'),
              onClick: () => setD('features.localFileAccess', 'owner'),
            }, '主人'),
            h('button', {
              type: 'button', className: cx(localAccess === 'ownerAdmin' && 'on'),
              onClick: () => setD('features.localFileAccess', 'ownerAdmin'),
            }, '主人和管理员'),
            h('button', {
              type: 'button', className: cx(localAccess === 'all' && 'on'),
              onClick: () => {
                // 所有人 = 任何能私聊到机器人的人都能指挥它翻这台电脑。
                if (localAccess === 'all') return
                if (!confirm('开了之后，任何能给机器人发私聊的人都能让它读这台电脑上的文件。确定吗？')) return
                setD('features.localFileAccess', 'all')
              },
            }, '所有人')),
          h('div', { className: 'wb-dim wb-small', style: { marginTop: 8 } },
            localAccess === 'all'
              ? '任何私聊的人都能让它读文件 —— 这台电脑上的登录态、密钥也跟着对这些人可见。想清楚再留在这个档位。'
              : localAccess === 'owner'
                ? '只有你自己的私聊能用，管理员也用不了。'
                : '你和普通管理员的私聊能用，其他人不行。默认就是这个。'),

          h('div', { className: 'wb-dim wb-small', style: { margin: '12px 0 6px' } }, '能碰哪儿'),
          h('div', { className: 'wb-seg' },
            h('button', {
              type: 'button', className: cx(localScope === 'roots' && 'on'),
              onClick: () => setD('features.localFileScope', 'roots'),
            }, '只在下面这些目录'),
            h('button', {
              type: 'button', className: cx(localScope === 'all' && 'on'),
              onClick: () => {
                // 全盘 = 把整台电脑交出去。这一步不该点一下就生效。
                if (localScope === 'all') return
                if (!confirm('放开全盘之后，管理员可以让机器人读这台电脑上任意位置的文件（包括浏览器配置、其他程序的密钥）。确定要放开吗？')) return
                setD('features.localFileScope', 'all')
              },
            }, '整台电脑')),
          h('div', { className: 'wb-dim wb-small', style: { marginTop: 8 } },
            localScope === 'all'
              ? '已放开全盘：能用的人可以读这台电脑上任意文件。要收回来就切回「只在下面这些目录」。'
              : '能用的人只能读下面这些目录里的文件。目录表空着 = 一个都读不了。',
            localAccess !== 'owner' && localScope === 'roots' && (draft.localFileRoots || []).length === 0
              ? ' 现在没人能读文件。'
              : ''),

          // 目录表只在「指定目录」这一档才有意义，别的档位下藏起来，
          // 免得用户以为「我列了目录却没生效」。
          localScope === 'roots' ? h('div', { style: { marginTop: 12 } },
            (Array.isArray(draft.localFileRoots) ? draft.localFileRoots : []).map((root, i) => {
              // 目录存不存在要能一眼看出来：盘没挂上、路径打错一个字母，
              // 面板上看着有这一行，实际一个文件都读不了 —— 那种「配了却不生效」
              // 是最难自己查出来的。
              const info = (st?.localRoots || []).find((r) => r.path === root)
              const bad = info && !info.exists
              return h('div', { className: 'wb-between', style: { marginBottom: 6 } }, 
                h('div', { style: { minWidth: 0 } },
                  h('div', { style: { fontFamily: 'monospace', fontSize: 12, wordBreak: 'break-all' } }, root),
                  bad ? h('div', { className: 'wb-small', style: { color: '#dc2626' } }, '这个目录现在不在了（盘没挂上，或者路径打错了）') : null),
                h('button', {
                  type: 'button', className: 'wb-btn-sm',
                  onClick: () => setD('localFileRoots', (draft.localFileRoots || []).filter((_, j) => j !== i)),
                }, '删掉'))
            }),
            (draft.localFileRoots || []).length === 0
              ? h('div', { className: 'wb-dim wb-small' }, '还没加目录 —— 现在一个文件都读不了。')
              : null,
            (Array.isArray(draft.localFileRoots) ? draft.localFileRoots : []).map((root, i) => {
              // 目录存不存在要能一眼看出来：盘没挂上、路径打错一个字母，
              // 面板上看着有这一行，实际一个文件都读不了 —— 那种「配了却不生效」
              // 是最难自己查出来的。
              const info = (st?.localRoots || []).find((r) => r.path === root)
              const bad = info && !info.exists
              return h('div', { className: 'wb-between', style: { marginBottom: 6 } }, 
                h('div', { style: { minWidth: 0 } },
                  h('div', { style: { fontFamily: 'monospace', fontSize: 12, wordBreak: 'break-all' } }, root),
                  bad ? h('div', { className: 'wb-small', style: { color: '#dc2626' } }, '这个目录现在不在了（盘没挂上，或者路径打错了）') : null),
                h('button', {
                  type: 'button', className: 'wb-btn-sm',
                  onClick: () => setD('localFileRoots', (draft.localFileRoots || []).filter((_, j) => j !== i)),
                }, '删掉'))
            }),
            (draft.localFileRoots || []).length === 0
              ? h('div', { className: 'wb-dim wb-small' }, '还没加目录 —— 现在管理员一个文件都读不了。')
              : null,
            h('div', { className: 'wb-row', style: { marginTop: 8 } },
              h('input', {
                className: 'wb-input', value: localNewDir,
                placeholder: '粘贴一个目录，比如 D:\\资料',
                onChange: (e) => setLocalNewDir(e.target.value),
              }),
              h('button', {
                type: 'button', className: 'wb-btn-sm',
                onClick: () => {
                  const v = String(localNewDir || '').trim().replace(/^["']|["']$/g, '')
                  if (!v) return
                  // 绝对路径校验：相对路径会被服务端按进程 cwd 解析，
                  // 用户看到的是「我填了 D:\x，它却在别的地方找」。
                  if (!/^([A-Za-z]:[\\/]|\\\\)/.test(v) && !v.startsWith('/')) {
                    toast('要填绝对路径，比如 D:\\资料', 'err')
                    return
                  }
                  const list = Array.isArray(draft.localFileRoots) ? draft.localFileRoots : []
                  if (list.some((r) => r.toLowerCase() === v.toLowerCase())) {
                    toast('这个目录已经加过了', 'err')
                    return
                  }
                  setD('localFileRoots', [...list, v])
                  setLocalNewDir('')
                },
              }, '加上'))) : null,

            h('div', { className: 'wb-dim wb-small', style: { marginTop: 12 } },
              '收文件是另一回事：私聊发来的都收，群里发的不收（这条不设开关）。'),

            // 上限写在界面上，别只写在报错里：用户往往是「点了发、等到失败」才知道有这回事。
            // 用户不需要知道内部走了哪条通道，只需要知道「多大能发」。真正的两条通道
            // （长连接分片 / MCP 内联回退）在出错了才由报错说清。
            h('div', { className: 'wb-dim wb-small', style: { marginTop: 4 } },
              '发出去的文件：单个最多 20 MB（视频 10 MB、图片 2 MB）。再大就发不出去了，微盘也绕不过去。'),

            // 排查入口就放在管这件事的卡片里：用户遇到「发不出去」，
            // 来的是这一页；以前藏在日志页，等于让他先翻日志才找得到。
            h(Diagnose, { toast, st, bare: true })),

        h(Card, {
          title: '上下文补齐',
          hint: '拿「上次见到消息的时间」当水位，把中间漏掉的全部补回来。群里只在水位处被 @ 时补（企微不推未 @ 的消息）。',
        },
          h('div', { className: 'wb-between' },
            h('div', null,
              h('div', null, '启用'),
              h('div', { className: 'wb-dim wb-small' }, '要配了 MCP 的 msg 服务才有效；关掉则两个触发点都不补')),
            h(Switch, { on: !!draft.history?.enabled, onChange: (v) => setD('history.enabled', v) })),
          h('div', { className: 'wb-dim wb-small', style: { marginTop: 8 } },
            '触发点两个：群里被 @、断线重连。补的时候先补最近的，一批塞不下就分几批，不会一次性把上下文撑爆。')),

        h(Card, {
          title: '会话自愈',
          hint: '上下文塞满、或会话文件坏了的时候，换一个新会话把这条消息重放一遍。人格和记忆在插件里，换会话不会丢。',
        },
          h('div', { className: 'wb-between' },
            h('div', null,
              h('div', null, '上下文超限时自动换会话'),
              h('div', { className: 'wb-dim wb-small' }, '只认这两类确定性故障；同一个会话 10 分钟最多换 3 次，换完还失败就如实报错')),
            h(Switch, { on: draft.features?.autoRenewSession !== false, onChange: (v) => setD('features.autoRenewSession', v) })),
          h('div', { className: 'wb-dim wb-small', style: { marginTop: 8 } },
            '连接层异常、限流、工具调太多次这类失败不换 —— 换了也一样失败，只会白丢上下文。想手动换，在对话里说「重开会话」（所有人可用）。')),

        h(Card, {
          title: '预回复',
          hint: '企微没有「正在输入」提示，不吭声对方会以为没发出去。关掉就彻底安静，等模型想好了直接给答案。',
        },
          h('div', { className: 'wb-between' },
            h('div', null,
              h('div', null, '先回一句话'),
              h('div', { className: 'wb-dim wb-small' }, '开：收到就先回下面这句；关：不发文字')),
            h(Switch, { on: draft.merge?.placeholderOn !== false, onChange: (v) => setD('merge.placeholderOn', v) })),
          // 关着也留着输入框：先想好要说什么、再打开，比「打开→改字→关掉」顺。
          h('div', { style: { marginTop: 12 } },
            h(Field, { label: '回什么', tip: '留空就是默认的 emmm...；关着的时候这句不会发出去' },
              h('input', {
                className: 'wb-input', value: draft.merge?.placeholder ?? '', placeholder: 'emmm...',
                onChange: (e) => setD('merge.placeholder', e.target.value),
              }))),
          h(PlaceholderImage, { toast, draft, setD, reload })),

        h(Card, { title: '会话放在哪', hint: '每个私聊/每个群一个 DSH 会话，全都落在一个工作区里，侧栏能看到。' },
          h(WorkspaceMigrate, { toast, reload })),

        h(VideoBrowse, { toast, st }),
      )
    }

    // ---------------- 预回复补一张图 ----------------
    // 为什么要有：有人觉得「emmm...」太机械，回个自家形象/招牌图更像活人。
    // 为什么不能让用户填路径：浏览器里 input file 拿不到真实本地路径，
    // 所以走「选文件 → 读成 base64 → 传给宿主存进插件数据目录」这条路。
    function PlaceholderImage({ toast, draft, setD, reload }) {
      const [st, setSt] = useState(null)
      const [busy, setBusy] = useState(false)
      const fileRef = useRef(null)

      const load = useCallback(async () => {
        const r = await get('/placeholder/state')
        if (r?.ok) setSt(r)
      }, [])
      useEffect(() => { void load() }, [load])

      const pick = async (file) => {
        if (!file) return
        if (file.size > 8 * 1024 * 1024) { toast?.('图片超过 8 MB，换一张小点的'); return }
        setBusy(true)
        try {
          const dataUrl = await new Promise((resolve, reject) => {
            const fr = new FileReader()
            fr.onload = () => resolve(String(fr.result || ''))
            fr.onerror = () => reject(new Error('读不了这个文件'))
            fr.readAsDataURL(file)
          })
          const base64 = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : dataUrl
          const r = await post('/placeholder/image', { name: file.name, base64 })
          if (r?.ok) {
            // 顺手报一下「真发出去长什么样」。动图被抽帧这件事必须在选图时就看见，
            // 否则等消息已经发到对面聊天窗了才发现帧数少一半。
            const pv = r.preview
            if (pv?.dropped) toast?.(`动图 ${pv.pages} 帧会抽成 ${pv.finalPages} 帧（播放速度不变）`)
            else if (pv?.animated) toast?.(`动图 ${pv.pages} 帧，${(pv.durationMs / 1000).toFixed(1)} 秒，就这样发`)
            else toast?.('预回复图已保存')
            await load()
            reload?.()
          } else toast?.(r?.message || '保存失败')
        } catch (e) {
          toast?.(e.message || '保存失败')
        } finally {
          setBusy(false)
          if (fileRef.current) fileRef.current.value = ''
        }
      }

      const clear = async () => {
        setBusy(true)
        try {
          const r = await post('/placeholder/clear', {})
          if (r?.ok) { toast?.('已清掉预回复图'); await load(); reload?.() } else toast?.(r?.message || '清不掉')
        } finally { setBusy(false) }
      }

      const imageOn = draft.merge?.placeholderImageOn !== false
      const has = Boolean(st?.image)
      // 卡片上的前提条件要如实反映「现在到底能不能发」，
      // 不能写一句固定的「需要配文档 MCP」让用户自己去猜配没配。
      // st 还没加载回来时是 null —— 那时不能冒充「已就绪」，只能先不提。
      const canUpload = st ? st.hasUpload !== false : null
      const kind = st?.lastImageKind || ''
      // 失败原因按类给下一步动作：不是图的问题就别让人去换图。
      const nextStep = (() => {
        if (!kind) return ''
        if (kind === 'image') return '去上面换一张（太大的先缩小）'
        if (kind === 'auth') return '点上面的「去企微授权」'
        if (kind === 'config') return '去「用户 → 个人配置」把 disk / mail / doc 填一个'
        if (kind === 'chat') return '检查这个会话还在不在（群解散 / 人被移出）'
        if (kind === 'remote') return '等一会儿，它会自己重试'
        return '照原文报错查一下'
      })()

      return h('div', { style: { marginTop: 16, paddingTop: 16, borderTop: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.2))' } },
        h('div', { className: 'wb-between' },
          h('div', null,
            h('div', null, '先回一张图'),
            h('div', { className: 'wb-dim wb-small' },
              canUpload === null
                ? '企微的图片只认 media_id，需要 disk / mail / doc 里至少配一个 MCP 服务。'
                : canUpload
                  ? '上传通道已就绪：图片先传到企微换成 media_id，再作为图片消息发出去。'
                  : '还发不了：企微的图片只认 media_id，需要 disk / mail / doc 里至少配一个 MCP 服务。')),
          h(Switch, { on: imageOn, onChange: (v) => setD('merge.placeholderImageOn', v) })),

        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 10, flexWrap: 'wrap' } },
          h('input', {
            ref: fileRef, type: 'file', accept: 'image/*', style: { display: 'none' },
            onChange: (e) => void pick(e.target.files?.[0]),
          }),
          h('button', {
            className: 'wb-btn', disabled: busy,
            onClick: () => fileRef.current?.click(),
          }, busy ? '处理中…' : (has ? '换一张' : '从本地选图')),
          has ? h('button', { className: 'wb-btn wb-btn-ghost', disabled: busy, onClick: () => void clear() }, '删掉') : null,
          has ? h('span', { className: 'wb-dim wb-small' }, `${(st.bytes / 1024).toFixed(0)} KB`) : null),

        // 「真发出去长什么样」：动图会不会被抽帧、压不压得进预算，都在这里说清。
        // 这是面板上唯一能提前发现「我选了 30 帧，对面只看到 15 帧」的地方。
        st?.preview?.note
          ? h('div', {
            className: 'wb-dim wb-small',
            style: {
              marginTop: 8,
              color: st.preview.fitsBudget ? undefined : 'var(--dsw-alias-warning, #b7791f)',
            },
          },
            st.preview.dropped ? '✂ ' : '',
            st.preview.note,
            st.preview.dropped
              ? h('span', { style: { opacity: 0.75 } },
                `（${st.preview.width}×${st.preview.height}，${(st.preview.bytes / 1048576).toFixed(1)} MB → ${(st.preview.finalBytes / 1048576).toFixed(1)} MB）`)
              : null)
          : null,

        // 企微聊天窗里动图不会自动播：对方得点开图片、再点「查看原图」才动。
        // 这是客户端行为，插件改不了；但配图的人必须提前知道 ——
        // 否则他精心挑了个表情包，对面看到的是一张静止画，还以为是被我们压坏了。
        // 只对动图提示：静态图本来就不动，说了反而让人以为哪里不对。
        st?.preview?.animated
          ? h('div', { className: 'wb-dim wb-small', style: { marginTop: 6 } },
            '注意：动图发到手机企微聊天窗里默认不会播放')
          : null,

        st?.lastImageError
          ? h('div', { className: 'wb-dim wb-small', style: { marginTop: 6, color: 'var(--dsw-alias-warning, #b7791f)' } },
            '上次发图失败：' + st.lastImageError,
            nextStep ? h('div', { style: { marginTop: 2, opacity: 0.85 } }, '下一步：' + nextStep) : null,
            st.lastImageAuthUrl
              ? h('div', null, h('a', {
                href: st.lastImageAuthUrl, target: '_blank', rel: 'noreferrer noopener',
                style: { color: 'inherit', textDecoration: 'underline', fontWeight: 600 },
              }, '去企微授权'))
              : null)
          : null)
    }

    // ---------------- 视频站登录（抖音 / B站） ----------------
    // 为什么要这个：抖音、B 站有登录态才给高清和不被风控。上游 yt-dlp 只认
    // Netscape 格式的 cookies.txt，让用户自己从 F12 里拼这个文件不现实，
    // 所以做成「点一下开浏览器 → 你自己登录 → 点一下存下来」。
    function VideoLogin({ toast, bare }) {
      const [st, setSt] = useState(null)
      const [busy, setBusy] = useState('')
      const [adv, setAdv] = useState('')        // 展开了哪个站点的高级选项
      const [warned, setWarned] = useState('')  // 已看过风险说明的站点
      const [agree, setAgree] = useState({})    // 勾了「确认是我本人的 cookie」
      const [text, setText] = useState({})      // 粘贴的内容
      const [live, setLive] = useState({})      // 浏览器里的实时登录状态（不落盘）

      const load = useCallback(async () => {
        const r = await get('/video/login')
        if (r?.ok !== false) setSt(r)
        // 顺带探一次浏览器现状：用户在浏览器里刚登完，这里要能反映出来
        const p = await get('/video/login/probe')
        if (p?.ok) {
          const m = { connected: p.connected === true }
          for (const s of p.sites || []) m[s.id] = s
          setLive(m)
        }
      }, [])
      useEffect(() => { void load() }, [load])
      // 自动保存是后台发生的，人还在浏览器那边，面板得自己把结果拉回来。
      // 依赖用 watching.site 而不是整个对象：status() 每次都新建对象，用对象会让
      // 这个 interval 每 3 秒重建一次。
      const watchingSite = st?.watching?.site || ''
      useEffect(() => {
        if (!watchingSite) return undefined
        const t = setInterval(() => { void load() }, 3000)
        return () => clearInterval(t)
      }, [watchingSite, load])

      const doOpen = async (site) => {
        setBusy(site + ':open')
        const r = await post('/video/login/open', { site })
        setBusy('')
        toast(r?.ok ? (r.message || '浏览器开好了，去那边登录，登完会自动存下来') : r?.message || '打不开浏览器', r?.ok ? 'ok' : 'err')
        // 浏览器起来后立刻探一次，让用户知道面板已经盯上了
        if (r?.ok) void load()
      }
      const doSave = async (site) => {
        setBusy(site + ':save')
        const r = await post('/video/login/save', { site })
        setBusy('')
        toast(r?.ok ? r.message || '已存' : r?.message || '没存上', r?.ok ? 'ok' : 'err')
        void load()
      }
      const doClear = async (site) => {
        setBusy(site + ':clear')
        const r = await post('/video/login/clear', { site })
        setBusy('')
        toast(r?.ok ? '已清除' : r?.message || '清不掉', r?.ok ? 'ok' : 'err')
        void load()
      }
      const doManual = async (site) => {
        setBusy(site + ':manual')
        // 三重确认的最后一关在后端也校验（confirmed 必须 true），前端只是把它问清楚
        const r = await post('/video/login/manual', { site, text: text[site] || '', confirmed: agree[site] === true })
        setBusy('')
        toast(r?.ok ? r.message || '已存' : r?.message || '没存上', r?.ok ? 'ok' : 'err')
        void load()
      }

      const sites = st?.sites || []

      const manualBox = (s) => {
        if (adv !== s.id) return null
        if (warned !== s.id) {
          return h('div', null,
            h('div', { className: 'wb-small wb-dim', style: { marginBottom: 6 } }, '这条路人更少但更容易出错，先看一段说明：'),
            h(Btn, { kind: 'ghost', sm: true, onClick: () => setWarned(s.id) }, '我了解风险，继续'))
        }
        return h('div', null,
          h('div', { className: 'wb-small', style: { color: '#b45309', marginBottom: 6 } },
            '这份 cookie 等同于你账号的登录凭据。谁拿到它，谁就能以你的身份操作该网站。'
            + '只粘你自己浏览器导出的、也只留在这台机器上。'),
          h('label', { className: 'wb-small', style: { display: 'block', marginBottom: 6 } },
            h('input', {
              type: 'checkbox', checked: agree[s.id] === true,
              onChange: (e) => setAgree({ ...agree, [s.id]: e.target.checked }),
            }), ' 我确认这份 cookie 来自我本人的浏览器'),
          h('textarea', {
            className: 'wb-input', rows: 5,
            placeholder: '# Netscape HTTP Cookie File 开头的 7 列 tab 分隔文本',
            value: text[s.id] || '', onChange: (e) => setText({ ...text, [s.id]: e.target.value }),
          }),
          h('div', { style: { marginTop: 6 } },
            h(Btn, {
              kind: 'ghost', sm: true, disabled: !!busy || agree[s.id] !== true,
              onClick: () => void doManual(s.id),
            }, busy === s.id + ':manual' ? '校验中…' : '校验并保存')))
      }

      const siteRow = (s) => h('div', {
        key: s.id, style: { padding: '10px 0', borderTop: '1px solid var(--wb-line, #eee)' },
      },
        h('div', { className: 'wb-between' },
          h('div', null,
            h('div', null, s.name, s.loggedIn
              ? h('span', { className: 'wb-small', style: { marginLeft: 8, color: '#16a34a' } }, `已登录（${s.count} 条）`)
              : h('span', { className: 'wb-small wb-dim', style: { marginLeft: 8 } }, '未登录'),
              // 浏览器里当下登没登，跟 jar 里存没存是两件事，两个都告诉用户
              st?.watching?.site === s.id
                ? h('span', { className: 'wb-small', style: { marginLeft: 8, color: '#2563eb' } }, '· 正在盯着，登录完自动存')
                : (live[s.id]?.loggedIn
                  ? h('span', { className: 'wb-small', style: { marginLeft: 8, color: '#2563eb' } }, '· 浏览器里已登录')
                  : (live.connected ? h('span', { className: 'wb-small wb-dim', style: { marginLeft: 8 } }, '· 浏览器里还没登') : null))),
            h('div', { className: 'wb-dim wb-small' }, s.hint || '')),
          h('div', { style: { display: 'flex', gap: 6 } },
            h(Btn, { kind: 'ghost', sm: true, disabled: !!busy, onClick: () => void doOpen(s.id) },
              busy === s.id + ':open' ? '打开中…' : (s.loggedIn ? '重新登录' : '去登录')),
            // 常显：第一次登录时 jar 是空的，以前这里靠 s.loggedIn 才渲染，
            // 结果「要看到按钮得先存过 jar，要存 jar 得先有按钮」死锁了。
            // 现在登录完会自动存，这个按钮是「我确认好了，立刻存」的显式入口。
            h(Btn, { kind: 'ghost', sm: true, disabled: !!busy, onClick: () => void doSave(s.id) },
              busy === s.id + ':save' ? '保存中…' : '立即存下'),
            s.loggedIn
              ? h(Btn, { kind: 'ghost', sm: true, disabled: !!busy, onClick: () => void doClear(s.id) }, '清除')
              : null)),
        h('div', { style: { marginTop: 6 } },
          h('button', {
            type: 'button', className: 'wb-link',
            onClick: () => { setAdv(adv === s.id ? '' : s.id); setWarned('') },
          }, adv === s.id ? '收起高级选项' : '高级选项：手动粘贴 cookies.txt'),
          manualBox(s)))

      const hintText = st?.jarInUse
        ? '登录态已生效，看视频时会带上。'
        : '不登录也能看，但抖音基本看不了、B 站只有低清。'
      const refresh = h(Btn, { kind: 'ghost', sm: true, disabled: !!busy, onClick: () => void load() }, '刷新状态')
      const body = h('div', null,
        sites.length === 0 ? h(Empty, null, '读取中…') : sites.map(siteRow),
        st?.jarFile
          ? h('div', { className: 'wb-dim wb-small', style: { marginTop: 10 } }, '登录态文件：' + st.jarFile)
          : null)
      // bare：由外层「视频浏览」大 Card 包住，只出内部小节，不套自己的 Card
      if (bare) return h('div', { style: { marginBottom: 16 } },
        h('div', { className: 'wb-between', style: { marginBottom: 6 } },
          h('h4', { style: { margin: 0, fontSize: 13, fontWeight: 650 } }, '视频站登录'), refresh),
        h('div', { className: 'wb-dim wb-small', style: { marginBottom: 8 } }, hintText),
        body)
      return h(Card, { title: '视频站登录', hint: hintText, right: refresh }, body)
    }

    // ---------------- 语音转文字 ----------------
    // 上游的台词层要一个 OpenAI 兼容的 /audio/transcriptions 端点，没配就听不见声音，
    // 而且它静默降级、不报错。这块就是把那条隐形依赖摆到台面上。
    function Asr({ toast, bare }) {
      const [st, setSt] = useState(null)
      const [busy, setBusy] = useState('')
      const [form, setForm] = useState({ baseUrl: '', model: '', language: '', key: '' })
      const [hint, setHint] = useState(null)
      const [inst, setInst] = useState(null)          // /asr/install/status 的整包
      const [instModel, setInstModel] = useState('')  // 选中的模型档位
      const [instBusy, setInstBusy] = useState('')    // 正在发的请求
      // null = 还没点过，按「装没装」自己定：没装就默认展开（第一次进来
      // 最该看见的就是「怎么装」），装好了就默认收起，别占地方。
      const [instOpen, setInstOpen] = useState(null)

      const load = useCallback(async () => {
        const r = await get('/asr')
        if (r && r.state) {
          setSt(r)
          setForm((f) => ({ ...f, baseUrl: r.baseUrl || '', model: r.model || '', language: r.language || '' }))
        }
      }, [])
      const loadInst = useCallback(async () => {
        const r = await get('/asr/install/status')
        if (r && r.ok) {
          setInst(r)
          setInstModel((m) => m || (r.models || [])[2]?.id || (r.models || [])[0]?.id || '')
        }
      }, [])
      useEffect(() => { void load() }, [load])
      useEffect(() => { void loadInst() }, [loadInst])

      // 安装中每 1.5 秒问一次进度。只在「真的在装」时轮询 ——
      // 装完了还一直打接口，面板开着会一直有流量。
      const installing = Boolean(inst?.job && !inst.job.done)
      useEffect(() => {
        if (!installing) return undefined
        const t = setInterval(() => { void loadInst() }, 1500)
        return () => clearInterval(t)
      }, [installing, loadInst])

      const save = async () => {
        setBusy('save')
        const r = await post('/asr/save', form)
        setBusy('')
        toast(r?.ok ? '已保存' : r?.message || '没存上', r?.ok ? 'ok' : 'err')
        setForm((f) => ({ ...f, key: '' }))
        void load()
      }
      const start = async () => {
        setBusy('start')
        const r = await post('/asr/start', {})
        setBusy('')
        toast(r?.ok ? r.message || '起来了' : r?.message || '起不来', r?.ok ? 'ok' : 'err')
        void load()
      }
      const useFound = async (d) => {
        setBusy('found')
        const r = await post('/asr/discover', { script: d.script, baseUrl: d.suggestBaseUrl })
        setBusy('')
        toast(r?.ok ? r.message || '配好了' : r?.message || '没配成', r?.ok ? 'ok' : 'err')
        void load()
      }
      const showHint = async () => {
        if (hint) { setHint(null); return }
        const r = await get('/asr/hint')
        setHint(r)
      }
      const doInstall = async () => {
        setInstBusy('install')
        const r = await post('/asr/install', { model: instModel })
        setInstBusy('')
        if (!r?.ok) toast(r?.message || '装不了', 'err')
        else toast('开始下了，进度就在下面', 'ok')
        void loadInst()
      }
      const doCancel = async () => {
        setInstBusy('cancel')
        await post('/asr/install/cancel', {})
        setInstBusy('')
        void loadInst()
      }
      const doClearInst = async () => {
        await post('/asr/install/clear', {})
        void loadInst()
      }

      const state = st?.state
      const color = state === 'ok' ? '#16a34a' : state === 'down' ? '#b45309' : '#b91c1c'
      const asrHint = '看视频时听台词要用它。没配也能看，只是听不见声音。'

      // ---- 一键装好（whisper.cpp）----
      // 这块要自己造进度条，不用依赖页那个：那个是 ffmpeg/yt-dlp 的 job，
      // 两件事共用一个 job 槽位会互相顶掉（下 ffmpeg 的时候点装语音就乱了）。
      const instJob = inst?.job || null
      const models = inst?.models || []
      const picked = models.find((m) => m.id === instModel) || null
      const binOk = Boolean(inst?.binary?.installed)
      const open = instOpen === null ? !binOk : instOpen
      const installBlock = h('div', { style: { marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--wb-line, #eee)' } },
        h('div', { className: 'wb-between' },
          h('div', null,
            h('div', { style: { fontWeight: 600 } }, '不想自己装？点一下就行'),
            h('div', { className: 'wb-dim wb-small' },
              binOk
                ? 'whisper.cpp 已经装好了，换个模型或重装都可以。'
                : '会把 whisper.cpp 和模型下到 ' + (inst?.targetDir || '~/.dsh/tools/whisper') + '，全离线，语音不出本机。')),
          h(Btn, { kind: 'ghost', sm: true, onClick: () => setInstOpen(!open) }, open ? '收起' : '装一个')),

        open
          ? h('div', { style: { marginTop: 10 } },
            // 模型四档，按等待时间排（体积就是等待时间）
            h('div', { className: 'wb-dim wb-small', style: { marginBottom: 6 } }, '选一个模型（越大越准，也越慢）：'),
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 8 } },
              models.map((m) => {
                const usable = m.state === 'ready'
                return h('label', { key: m.id, style: { display: 'flex', gap: 8, alignItems: 'flex-start', cursor: installing ? 'default' : 'pointer' } },
                  h('input', {
                    type: 'radio', name: 'asr-model', checked: instModel === m.id,
                    disabled: installing,
                    onChange: () => setInstModel(m.id),
                    style: { marginTop: 3 },
                  }),
                  h('div', null,
                    h('div', null, m.name,
                      usable ? h('span', { className: 'wb-small', style: { color: '#16a34a', marginLeft: 6 } }, '已下载') : null,
                      m.state === 'partial' ? h('span', { className: 'wb-small', style: { color: '#b45309', marginLeft: 6 } }, '下了一半（' + m.percent + '%），会接着下') : null),
                    h('div', { className: 'wb-dim wb-small' }, m.detail)))
              })),

            // 进度 / 结果
            instJob
              ? h('div', { style: { marginBottom: 8 } },
                h('div', { className: 'wb-dim wb-small', style: { marginBottom: 6 } },
                  (instJob.message || '') + (instJob.total ? ' · ' + Math.round((instJob.got || 0) / 1048576) + ' / ' + Math.round(instJob.total / 1048576) + ' MB' : '')),
                h('div', { style: { height: 6, background: 'var(--wb-line, #eee)', borderRadius: 3, overflow: 'hidden' } },
                  h('div', {
                    style: {
                      height: '100%',
                      width: Math.max(2, instJob.done ? 100 : (instJob.percent || 0)) + '%',
                      background: instJob.done ? (instJob.ok ? '#16a34a' : (instJob.phase === 'canceled' ? '#94a3b8' : '#dc2626')) : 'var(--wb-accent, #2563eb)',
                      transition: 'width .3s',
                    },
                  })),
                h('div', { style: { display: 'flex', gap: 6, marginTop: 6 } },
                  !instJob.done && instJob.phase !== 'configuring'
                    ? h(Btn, { sm: true, kind: 'ghost', disabled: instBusy === 'cancel', onClick: () => void doCancel() }, '取消')
                    : null,
                  instJob.done
                    ? h(Btn, { sm: true, kind: 'ghost', onClick: () => void doClearInst() }, '知道了')
                    : null,
                  instJob.done && instJob.ok
                    ? h(Btn, { sm: true, kind: 'primary', onClick: () => void start() }, '现在启动')
                    : null))
              : null,

            h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
              h(Btn, {
                kind: 'primary', sm: true,
                disabled: installing || instBusy === 'install' || !picked,
                onClick: () => void doInstall(),
              }, installing ? '正在装…' : (binOk && picked?.state === 'ready' ? '重新装一遍' : '装这个')),
              h('span', { className: 'wb-dim wb-small' },
                picked ? '下 ' + (binOk ? '模型（约 ' + Math.round(picked.bytes / 1048576) + ' MB）' : 'whisper.cpp + 模型') : '')),
            h('div', { className: 'wb-dim wb-small', style: { marginTop: 6 } },
              '下完会自动把启动配置写好（端口 ' + (inst?.port || 8081) + '），点上面「启动服务」就能用。'))
          : null)

      const body = h('div', null,
        h('div', { className: 'wb-between', style: { marginBottom: 8 } },
          h('div', null,
            h('div', null, '当前状态：',
              h('span', { style: { color } }, state === 'ok' ? '可用' : state === 'down' ? '连不上' : '没配置')),
            h('div', { className: 'wb-dim wb-small' }, st?.message || '读取中…')),
          h('div', { style: { display: 'flex', gap: 6 } },
            st?.manageStart ? h(Btn, { kind: 'ghost', sm: true, disabled: !!busy, onClick: () => void start() },
              busy === 'start' ? '启动中…' : '启动服务') : null)),

        installBlock,

        // 「没有服务？看怎么装」+ 它展开的说明必须紧挨着。
        // 以前说明渲染在整张卡最底下，中间隔着本机发现、四个输入框和保存按钮：
        // 点了按钮，内容出现在很远的下方，看着像「点了没反应」。
        h('div', { style: { marginTop: 10 } },
          h(Btn, { kind: 'ghost', sm: true, onClick: () => void showHint() }, hint ? '收起安装说明' : '没有服务？看怎么装'),
          hint ? h('div', { style: { marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--wb-line, #eee)' } },
            h('div', { className: 'wb-small', style: { fontWeight: 600, marginBottom: 6 } }, hint.title || '怎么装'),
            (hint.options || []).map((o) => h('div', { key: o.id, style: { marginBottom: 8 } },
              h('div', { className: 'wb-small', style: { fontWeight: 600 } }, o.name),
              h('div', { className: 'wb-dim wb-small' }, o.detail)))) : null),

        // 本机已有的 ASR 部署：一键把它配进来
        (st?.discovery || []).length
          ? h('div', { style: { marginBottom: 8 } },
            h('div', { className: 'wb-small wb-dim' }, '发现本机已有一套：'),
            (st.discovery || []).map((d) => h('div', { key: d.script, className: 'wb-between', style: { marginTop: 4 } },
              h('div', { className: 'wb-small' }, d.script),
              h(Btn, { kind: 'ghost', sm: true, disabled: !!busy, onClick: () => void useFound(d) }, '用它'))))
          : null,

        h('div', { className: 'wb-grid', style: { marginTop: 4 } },
          h(Field, { label: '服务地址', tip: '形如 http://127.0.0.1:8080 或 https://api.siliconflow.cn/v1' },
            h('input', { className: 'wb-input', value: form.baseUrl, onChange: (e) => setForm({ ...form, baseUrl: e.target.value }) })),
          h(Field, { label: '模型名', tip: '本机 whisper 填 whisper-1；云端按服务商文档填' },
            h('input', { className: 'wb-input', value: form.model, onChange: (e) => setForm({ ...form, model: e.target.value }) })),
          h(Field, { label: '语言', tip: 'zh = 中文' },
            h('input', { className: 'wb-input', value: form.language, onChange: (e) => setForm({ ...form, language: e.target.value }) })),
          h(Field, { label: 'API Key', tip: st?.keySet ? '已存了一个，不填就不动它' : '本机地址不用填' },
            h('input', { className: 'wb-input', type: 'password', placeholder: st?.keySet ? '（已保存，不填就是不改）' : '', value: form.key, onChange: (e) => setForm({ ...form, key: e.target.value }) }))),
        h('div', { style: { marginTop: 8 } },
          h(Btn, { kind: 'primary', sm: true, disabled: !!busy, onClick: () => void save() }, busy === 'save' ? '保存中…' : '保存')),

        st?.file ? h('div', { className: 'wb-dim wb-small', style: { marginTop: 10 } }, '配置文件：' + st.file) : null)
      if (bare) return h('div', null,
        h('h4', { style: { margin: '0 0 4px', fontSize: 13, fontWeight: 650 } }, '语音转文字（ASR）'),
        h('div', { className: 'wb-dim wb-small', style: { marginBottom: 8 } }, asrHint),
        body)
      return h(Card, { title: '语音转文字（ASR）', hint: asrHint }, body)
    }

    // ---------------- 视频浏览（登录 + yt-dlp + ASR 合成一个项） ----------------
    // 这三件都是「看视频」这条链路上的前置条件，原先散成两块 Card，还漏了 yt-dlp
    // 这一环（它是「链接能不能看」，登录是「看清不清楚」，ASR 是「听不听得到台词」）。
    /**
     * 「依赖」页：ffmpeg / yt-dlp（语音服务不在这页 —— 它是「服务」不是「程序」，
     * 完整的配置界面在功能页，这里原来那一行给不出输入框/本机发现/一键装）。
     *
     * 为什么单独一页而不是塞在「功能」里：这两样是**外部程序**，跟插件自己的开关不同 ——
     * 它们会装不上、会缺、会需要下载几十兆的东西，用户出事时第一反应是来这一页看。
     * 混在功能区里，用户翻半天找不到「到底装没装」。
     *
     * 每一项都是三个按钮：
     *   · 重新检测 —— 只重算状态，不改任何东西
     *   · 手动连接 —— 弹系统的文件夹选择，告诉插件「我把它放在这儿了」
     *   · 下载 —— 由宿主去网上下（浏览器下不了几十兆到 ~/.dsh/tools）
     *
     * 检测到 ≠ 立刻生效：ffmpeg 的路径是启动时告诉上游的，装完要重启 DSH
     * （dsh-video-storyboard 模块加载时就把默认值定死了）。这句话必须写在界面上，
     * 否则用户下完发现「还是不行」，会以为按钮是假的。
     */
    // 依赖这一块要出现在两个地方：「依赖」页，和引导向导里的一步。
    // 所以逻辑和渲染都收在这一个组件里，两边只决定外面包什么壳 ——
    // 各写一份的话，向导那步迟早会跟真正那页长得不一样（然后用户按向导配完，
    // 到依赖页发现状态对不上）。
    //
    // bare=true：向导里用，不套「外部程序」标题卡，也不显示下载源表（那是给排查用的）
    function DepsSection({ toast, bare }) {
      const [info, setInfo] = useState(null)
      const [busy, setBusy] = useState('')      // 正在做事的依赖 id
      const [job, setJob] = useState(null)
      const [manual, setManual] = useState({})  // 选择器不可用时的退路：手填目录
      const [tick, setTick] = useState(0)

      const load = useCallback(async () => {
        const r = await get('/deps')
        if (r?.ok) { setInfo(r.deps); setJob(r.deps?.job || null) }
        return r
      }, [])
      useEffect(() => { void load() }, [load])
      // 有下载在跑就 1 秒问一次进度；没有就停 —— 不轮询等于白占内存
      useEffect(() => {
        if (!job || job.done) return undefined
        const t = setInterval(async () => {
          const r = await get('/deps/download/status')
          const j = r?.job || null
          setJob(j)
          if (j?.done) {
            setBusy('')
            await load()
            toast(j.ok ? '下好了' : ('没下成：' + (j.error || '')), j.ok ? 'ok' : 'err')
          }
        }, 1000)
        return () => clearInterval(t)
      }, [job, load, toast])

      const recheck = async (dep) => {
        setBusy(dep)
        const r = await post('/deps/recheck', {})
        setBusy('')
        if (r?.ok) { setInfo(r.deps); setJob(r.deps?.job || null); toast('重新检测完了', 'ok') }
        else toast(r?.message || '检测失败', 'err')
      }

      const pick = async (dep) => {
        setBusy(dep)
        const r = await post('/deps/pick', { dep })
        setBusy('')
        if (r?.ok) { setInfo(r.deps); toast('已经记住这个位置', 'ok') }
        else if (r?.canceled) return
        else { setManual((m) => ({ ...m, [dep]: m[dep] ?? true })); toast(r?.message || '选择器打不开，请直接填路径', 'err') }
      }

      const saveDir = async (dep, dir) => {
        const r = await post('/deps/dir', { dep, dir })
        if (r?.ok) { setInfo(r.deps); setManual((m) => ({ ...m, [dep]: false })); toast(dir ? '已经记住这个位置' : '已清掉手动指定的位置', 'ok') }
        else toast(r?.message || '保存失败', 'err')
      }

      // 复制更新命令：不给「一键更新」按钮是故意的（见 rowOf 里那段注释）。
      // 剪贴板拿不到时退化成把命令显示出来让用户自己选，不能只弹一个「复制失败」。
      const copyUpdateCmd = async (d) => {
        const cmd = storyboardCmd(d)
        try {
          await navigator.clipboard.writeText(cmd)
          toast('命令已复制，粘到终端里跑完记得重启 DSH', 'ok')
        } catch {
          toast('复制不了（浏览器不让），命令就在下面那行，自己选一下', 'err')
        }
      }

      const download = async (dep) => {
        setBusy(dep)
        const r = await post('/deps/download', { dep })
        if (r?.ok) { setJob(r.job); toast('开始下载了，别关这个页面', 'ok') }
        else { setBusy(''); toast(r?.message || '开始不了', 'err') }
      }

      const rowOf = (d) => {
        if (!d) return null
        const okColor = d.ok ? '#16a34a' : '#dc2626'
        const status = d.ok
          ? (d.code === 'EACCES' || d.code === 'EPERM' ? '找得到但读不到' : (d.id === 'storyboard' && d.version ? '已安装 ' + d.version : '已安装'))
          : '没装'
        return h('div', { key: d.id, style: { borderTop: '1px solid var(--wb-line, #eee)', paddingTop: 12, marginBottom: 16 } },
          h('div', { className: 'wb-between', style: { marginBottom: 6, gap: 8, flexWrap: 'wrap' } },
            h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8 } },
              h('h4', { style: { margin: 0, fontSize: 13, fontWeight: 650 } }, d.name),
              h('span', { className: 'wb-small', style: { color: okColor } }, status)),
            h('div', { style: { display: 'flex', gap: 6 } },
              h(Btn, { sm: true, kind: 'ghost', disabled: busy === d.id, onClick: () => void recheck(d.id) }, '重新检测'),
              d.canDownload ? h(Btn, { sm: true, kind: 'ghost', disabled: busy === d.id, onClick: () => void pick(d.id) }, '手动连接') : null,
              d.canDownload ? h(Btn, {
                sm: true, kind: 'primary',
                disabled: busy === d.id || (job && !job.done),
                onClick: () => void download(d.id),
              }, d.ok ? '重新下载' : '下载') : null,
              // npm 包装不进去：它不像 exe 那样能塞进 ~/.dsh/tools 就算完事，
              // 得让装它的那个包管理器知道（否则下次装插件/升级又被覆盖）。
              // 所以这里只给命令 + 复制，不给「一键更新」的假按钮。
              d.canUpdate ? h(Btn, { sm: true, kind: 'primary', onClick: () => void copyUpdateCmd(d) }, '复制更新命令') : null)),
          h('div', { className: 'wb-dim wb-small' },
            d.id === 'storyboard'
              ? (d.ok
                ? '当前版本：' + (d.version || '未知') + (d.wanted ? '　本插件要求：' + d.wanted : '') + '。要更新就在装它的目录里跑下面那条命令，装完重启 DSH。'
                : (d.hint || '没装 dsh-video-storyboard，看视频能力不可用。'))
              : d.ok
                ? (d.path ? '当前用的：' + d.path : '已由环境变量指定。')
                : d.hint),

          // 装是装了，但不是这个插件要的那一代：版本对不上时看视频工具可能直接挂不上
          d.id === 'storyboard' && d.ok && d.version && d.wanted && !satisfiesRange(d.version, d.wanted)
            ? h('div', { className: 'wb-dim wb-small', style: { marginTop: 4, color: '#b45309' } },
              '版本可能对不上（本插件要 ' + d.wanted + '，你现在 ' + d.version + '）。先按下面这条命令升到同一代，还有问题再说。')
            : null,

          // 有但读不到：这不是「没装」，说清楚，否则用户会反复重装
          !d.ok && (d.code === 'EACCES' || d.code === 'EPERM')
            ? h('div', { className: 'wb-dim wb-small', style: { marginTop: 4, color: '#b45309' } },
              '文件在 ' + (d.path || '') + '，但插件读不到它（权限或沙箱挡住了）。这不是没装。')
            : null,

          // ffprobe 是 ffmpeg 的搭档：缺了能抽帧但不能探测时长
          d.id === 'ffmpeg' && d.ok && !d.probe
            ? h('div', { className: 'wb-dim wb-small', style: { marginTop: 4, color: '#b45309' } },
              '没找到 ffprobe（和 ffmpeg 放同一目录即可），抽帧可能仍失败。')
            : null,

          // 「重启才生效」：下载/手动指定后文件在了，但上游还拿着旧路径
          d.needRestart
            ? h('div', { className: 'wb-dim wb-small', style: { marginTop: 4, color: '#b45309' } },
              '已经装好了，但要重启一次 DSH 才会真正用上（插件在启动时就把路径交给上游了）。')
            : null,

          // storyboard 的安装/更新命令：它装在哪个 profile 的 node_modules 里，
          // 就得在那个 profile 目录下跑 pnpm add，否则装到别处等于没装。
          d.id === 'storyboard'
            ? h('div', { style: { marginTop: 8 } },
              h('div', { className: 'wb-dim wb-small', style: { marginBottom: 4 } },
                '在 DSH 的 profile 目录下执行（下面这条已经带了你当前这个）：'),
              h('code', { style: { display: 'block', padding: 8, background: 'var(--wb-line, #f5f5f5)', borderRadius: 4, fontSize: 12, wordBreak: 'break-all' } },
                storyboardCmd(d)))
            : null,

          manual[d.id] && d.canDownload
            ? h('div', { style: { marginTop: 8 } },
              h('input', {
                className: 'wb-input', placeholder: '直接填目录，例如 D:\\tools',
                id: 'wb-deps-dir-' + d.id,
                onKeyDown: (e) => { if (e.key === 'Enter') void saveDir(d.id, e.currentTarget.value) },
              }),
              h('div', { style: { marginTop: 6, display: 'flex', gap: 6 } },
                h(Btn, { sm: true, kind: 'primary', onClick: () => {
                  const el = document.getElementById('wb-deps-dir-' + d.id)
                  void saveDir(d.id, el ? el.value : '')
                } }, '记住这个目录'),
                h(Btn, { sm: true, kind: 'ghost', onClick: () => setManual((m) => ({ ...m, [d.id]: false })) }, '取消')),
              h('div', { className: 'wb-dim wb-small', style: { marginTop: 4 } }, '填的是**文件夹**，不是文件名 —— 里面要有 ' + (d.id === 'ffmpeg' ? 'ffmpeg.exe' : 'yt-dlp.exe') + '。'))
            : null)
      }

      const deps = info || {}
      const anyMissing = ['ffmpeg', 'ytdlp'].some((k) => deps[k] && !deps[k].ok)

      // 下载进度：只在下的时候出现
      const downloadCard = () => h(Card, { title: (job.dep === 'ffmpeg' ? 'ffmpeg' : 'yt-dlp') + ' 下载中' },
            h('div', { className: 'wb-dim wb-small', style: { marginBottom: 6 } }, job.message || ''),
            h('div', { style: { height: 6, background: 'var(--wb-line, #eee)', borderRadius: 3, overflow: 'hidden' } },
              h('div', { style: { height: '100%', width: Math.max(2, job.percent || 0) + '%', background: job.done ? (job.ok ? '#16a34a' : '#dc2626') : 'var(--wb-accent, #2563eb)', transition: 'width .3s' } })),
            h('div', { className: 'wb-dim wb-small', style: { marginTop: 6 } },
              (job.done ? (job.ok ? '完成' : '失败：' + (job.error || '')) : (job.percent || 0) + '%')
              + (job.total ? ' · ' + Math.round((job.got || 0) / 1048576) + ' / ' + Math.round(job.total / 1048576) + ' MB' : '')
              + (job.source ? ' · 来自 ' + job.source : '')),
            job.done && !job.ok
              ? h('div', { style: { marginTop: 6 } },
                h('div', { className: 'wb-dim wb-small', style: { marginBottom: 6 } }, '可以点上面的「下载」再试一次；一直不行就在 GitHub 上提个 issue，把这句话带上：' + (job.error || '')),
                h(Btn, { sm: true, kind: 'ghost', onClick: () => void (async () => { await post('/deps/download/clear', {}); setJob(null); toast('清掉了', 'ok') })() }, '知道了'))
              : null)

      // 三行状态 + 下载进度，两处共用。向导里只要这三行，不要外层标题卡。
      // 语音服务（ASR）不在这三行里：它不是「一个程序文件在不在」，
      // 而是一整套「装哪档模型、起没起来、端口多少」。所以下面的依赖页里单独给它一张卡
      // （见 2190 行附近），向导那一步则只留一句指路 —— 向导里放 1.5G 的下载器
      // 会把「配完就能用」这一步拖成半小时。
      //
      // dsh-video-storyboard 放最后一行：它不是「外部程序」（是 npm 包），
      // 但用户眼里的问题完全一样 ——「看视频要的那件东西在不在、是不是旧版」。
      // 单独一行而不是并进前两行，是因为它没有「下载」和「手动连接」两个动作，
      // 更新要走包管理器，界面得说清楚命令，不然用户会去找下载按钮。
      const rows = [rowOf(deps.ffmpeg), rowOf(deps.ytdlp), rowOf(deps.storyboard), job ? downloadCard() : null]

      if (bare) {
        return h('div', null,
          h('div', { className: 'wb-muted wb-small', style: { marginBottom: 10 } },
            '装到 ' + (deps.destDir || '~/.dsh/tools') + ' 就行，插件自己会找。缺哪个都不影响聊天，只影响对应的那项能力。'),
          ...rows,
          h('div', { className: 'wb-dim wb-small', style: { marginTop: 8 } },
            '语音转文字（听不听得到视频里的台词）要单独配，装好以后在「依赖」页最下面。'))
      }

      return h('div', { className: 'wb-page' },
        h(Card, {
          title: '外部程序',
          hint: '这几样不是插件的一部分，是插件要用的外部程序。装好了机器人才能看视频、下 B 站链接。要听清台词还得把下面的语音服务配好。',
        },
          h('div', { className: 'wb-muted wb-small', style: { marginBottom: 10 } },
            '装在：' + (deps.destDir || '~/.dsh/tools') + '。放到这个目录里，插件会自动找到，不用改任何配置。'),
          anyMissing
            ? h('div', { className: 'wb-dim wb-small', style: { marginBottom: 10 } },
              '缺东西不影响发消息、聊天这些基本功能，只影响对应的那项能力。')
            : null),

        rowOf(deps.ffmpeg),
        rowOf(deps.ytdlp),
        rowOf(deps.storyboard),
        job ? downloadCard() : null,

        // 语音服务：不是「一个文件在不在」，是「服务起没起来、模型下没下」，
        // 所以它自己一整块（输入框、本机发现、一键装），不塞进上面那三行里。
        h('div', { style: { borderTop: '1px solid var(--wb-line, #eee)', paddingTop: 12 } },
          h(Asr, { toast, bare: true })),

        // 源表：给高级用户看的，平时不用管
        info?.sources
          ? h(Card, { title: '下载源', hint: '下载前会先测速，哪个快用哪个。这里只是「有哪些地方能下」。' },
            ['ffmpeg', 'ytdlp'].map((k) => h('div', { key: k, className: 'wb-dim wb-small', style: { marginBottom: 4 } },
              (k === 'ffmpeg' ? 'ffmpeg：' : 'yt-dlp：')
              + (info.sources[k] || []).map((s) => s.label + (s.host ? '（' + s.host + '）' : '')).join('、'),
              (info.sources[k] || []).some((s) => s.custom) ? ' · 你自己配的' : '')))
          : null)
    }

    /** 「依赖」页 = 上面那块的完整版（带标题卡和下载源表） */
    function DepsTab({ toast }) {
      return h(DepsSection, { toast, bare: false })
    }

    function VideoBrowse({ toast, st }) {
      const y = st?.video?.ytdlp
      const yOk = !!y?.ok
      // ffmpeg 和 yt-dlp 是两件事：yt-dlp 决定「链接能不能下」，ffmpeg 决定「下下来能不能拆成画面」。
      // 这两样外部程序、还有语音服务，安装状态和下载/配置全在「依赖」页 ——
      // 这里是「功能」页，只管「开了这个功能会怎么样」。所以这里不再重复贴路径和安装说明，
      // 只在「现在的状态」里说清缺了谁、会有什么后果，以及去哪儿补。
      const f = st?.video?.ffmpegInfo
      const fOk = f ? !!f.ok : null // null = 还在检查
      const fColor = fOk === null ? '#94a3b8' : fOk ? '#16a34a' : '#dc2626'
      return h(Card, {
        title: '视频浏览',
        hint: '让机器人能看视频链接：抖音走插件自己的浏览器（不用额外装东西），B 站这类站点靠 yt-dlp，登录决定「清不清楚、会不会被拦」，语音转文字决定「听不听得到台词」。',
      },
        // ① 视频站登录
        h(VideoLogin, { toast, bare: true }),

        // ② 能力状态（一行，不重复安装说明）
        h('div', { style: { borderTop: '1px solid var(--wb-line, #eee)', paddingTop: 12, marginBottom: 16 } },
          h('div', { className: 'wb-between', style: { marginBottom: 6 } },
            h('h4', { style: { margin: 0, fontSize: 13, fontWeight: 650 } }, '现在的状态'),
            h('span', { className: 'wb-small', style: { color: fColor } },
              fOk === null ? '检查中…' : fOk ? '视频能解析' : '视频会解析失败')),
          h('div', { className: 'wb-dim wb-small' },
            fOk === null
              ? '正在检查…'
              : fOk
                ? '抽帧工具在，发视频过来能看。B 站链接：' + (yOk ? '能下。' : '下不了（缺下载工具）。')
                : '抽帧工具没装好，别人发视频过来会解析失败。这是缺外部工具，不是插件坏了。')),
          // 台词那一层要单独说：缺语音服务时上游静默降级、不报错，
          // 用户只会觉得「怎么没听见声音」。而装/配的入口在依赖页，这里给个指路，
          // 别让人在功能页翻半天。
          h('div', { className: 'wb-dim wb-small', style: { marginTop: 4 } },
            '能不能听见台词，要看「依赖」页里的语音服务配好没有。'))

    }

    // ---------------- 额度 ----------------
    function Quota({ draft, setD, toast, reload }) {
      const [usage, setUsage] = useState(null)
      useEffect(() => { void get('/quota').then((r) => r?.ok && setUsage(r.usage)) }, [])
      const unit = draft.quota?.unit || 'million'
      const mult = unit === 'hundredMillion' ? 1e8 : unit === 'tenMillion' ? 1e7 : 1e6
      const g = draft.quota?.globalDailyTokens || 0
      const p = draft.quota?.perChatDailyTokens || 0
      return h('div', { className: 'wb-sect' },
        h(Card, { title: '按 token 算，不是按条数算', hint: '一条消息里塞个 PDF 就能烧掉几万 token，按条数算挡不住。0 = 不限。' },
          h('div', { className: 'wb-between' },
            h('div', null, h('div', null, '启用额度'), h('div', { className: 'wb-dim wb-small' }, '关掉 = 完全不限制')),
            h(Switch, { on: !!draft.quota?.enabled, onChange: (v) => setD('quota.enabled', v) })),
          h('div', { className: 'wb-between' },
            h('div', null, h('div', null, '管理员不限'), h('div', { className: 'wb-dim wb-small' }, '默认开。关掉就连主人也吃额度。')),
            h(Switch, { on: !!draft.quota?.adminsUnlimited, onChange: (v) => setD('quota.adminsUnlimited', v) })),
          h('div', { className: 'wb-grid', style: { marginTop: 12 } },
            h(Field, { label: '单位' },
              h('select', { className: 'wb-select', value: unit, onChange: (e) => setD('quota.unit', e.target.value) },
                UNIT_OPTS.map((u) => h('option', { key: u.id, value: u.id }, u.label)))),
            h(Field, { label: '全局每天（' + (UNIT_OPTS.find((u) => u.id === unit)?.label || '') + ' token）', tip: '当前 = ' + numText(g) + ' token' },
              h('input', { className: 'wb-input', type: 'number', min: '0', step: '1', value: +(g / mult).toFixed(2), onChange: (e) => setD('quota.globalDailyTokens', Math.round(Number(e.target.value) * mult)) })),
            h(Field, { label: '每个会话每天（' + (UNIT_OPTS.find((u) => u.id === unit)?.label || '') + ' token）', tip: '一个私聊或一个群算一个个体；当前 = ' + numText(p) + ' token' },
              h('input', { className: 'wb-input', type: 'number', min: '0', step: '1', value: +(p / mult).toFixed(2), onChange: (e) => setD('quota.perChatDailyTokens', Math.round(Number(e.target.value) * mult)) })),
            h(Field, { label: '每分钟最多几条', tip: '防刷屏，1 ~ 1000' },
              h('input', { className: 'wb-input', type: 'number', min: '1', max: '1000', value: draft.quota?.burstPerMinute ?? 30, onChange: (e) => setD('quota.burstPerMinute', Number(e.target.value)) })))),
        h(Card, { title: '今天用了多少', right: h(Btn, { sm: true, kind: 'ghost', onClick: async () => { await post('/quota/reset'); toast('已清零', 'ok'); void reload() } }, '清零') },
          usage
            ? h('div', { className: 'wb-grid' },
              h('div', { className: 'wb-item' }, h('div', { className: 'main' },
                h('div', { className: 't' }, '全局'), h('div', { className: 'd' }, numText(usage.global || 0) + ' token · ' + (usage.date || '')))),
              h('div', { className: 'wb-item' }, h('div', { className: 'main' },
                h('div', { className: 't' }, '会话数'), h('div', { className: 'd' }, String(Object.keys(usage.chats || {}).length) + ' 个'))),
              Object.entries(usage.chats || {}).slice(0, 12).map(([k, v]) => h('div', { key: k, className: 'wb-item' },
                h('div', { className: 'main' }, h('div', { className: 't wb-mono' }, k), h('div', { className: 'd' }, numText(v) + ' token')))))
            : h(Empty, null, '还没数据。')))
    }

    // ---------------- 记忆 ----------------
    function Memory({ draft, setD, toast }) {
      const [rows, setRows] = useState([])
      const [stats, setStats] = useState(null)
      const [q, setQ] = useState('')
      const [st, setSt] = useState(null)
      const [models, setModels] = useState(null)
      const [sk, setSk] = useState([])
      const [skQ, setSkQ] = useState('')
      const [scanned, setScanned] = useState(null)
      const [arStats, setArStats] = useState(null)
      const [arQ, setArQ] = useState('')
      const [arTags, setArTags] = useState('')
      const [arRows, setArRows] = useState(null)
      const [arOne, setArOne] = useState(null)
      const [busy, setBusy] = useState('')
      // 「几点整理」的输入草稿。null = 没在写，显示配置里的值；
      // 一旦用户开始敲，就先只改这里，写成一个真时间点才同步进 draft。
      const [timesText, setTimesText] = useState(null)
      // 灵活模式那两个秒数框同理：数字框里的空串也是「正在写」，
      // 不能一边清空一边被填回默认值 —— 那样根本删不掉原来的数字。
      const [flexIdleText, setFlexIdleText] = useState(null)
      const [flexGapText, setFlexGapText] = useState(null)
      const load = useCallback(async (query) => {
        const r = await get('/memory' + (query ? '?q=' + encodeURIComponent(query) : ''))
        if (r?.ok) { setRows(r.rows || []); setStats(r.stats || null) }
      }, [])
      const loadSkills = useCallback(async (query) => {
        const r = await get('/skills' + (query ? '?q=' + encodeURIComponent(query) : ''))
        if (r?.ok) setSk(r.rows || [])
      }, [])
      const loadState = useCallback(async () => {
        const r = await get('/memory/status')
        if (r?.ok) setSt(r)
      }, [])
      const loadArchive = useCallback(async () => {
        const r = await get('/archive')
        if (r?.ok) setArStats(r.stats || null)
      }, [])
      useEffect(() => { void load(''); void loadSkills(''); void loadState(); void loadArchive() }, [load, loadSkills, loadState, loadArchive])
      useEffect(() => { if (!models) void get('/memory/models').then((r) => r?.ok && setModels(r)) }, [models])

      const del = async (id) => { const r = await post('/memory/delete', { id }); if (r?.ok) { toast('删了', 'ok'); void load(q) } }
      const distill = async () => {
        setBusy('distill')
        const r = await post('/memory/distill', { includeToday: true })
        setBusy('')
        toast(r?.message || '跑完了', r?.ok ? 'ok' : 'err')
        void loadState(); void load(q); void loadSkills(skQ)
      }
      const mergeSkills = async () => {
        setBusy('merge')
        const r = await post('/skills/merge', {})
        setBusy('')
        toast(r?.message || '跑完了', r?.ok ? 'ok' : 'err')
        void loadSkills(skQ); void loadState()
      }
      // 扫磁盘上的 SKILL.md。只扫不导：扫出来的先列着，用户点了才进库
      // —— 工作区里别人的技能跟这台机器人无关，不能自动塞进共享库。
      const scanDisk = async () => {
        setBusy('scan')
        const r = await get('/skills/scan')
        setBusy('')
        if (r?.ok) {
          setScanned(r.rows || [])
          if (!(r.rows || []).length) toast('没找到 SKILL.md', 'err')
        } else toast(r?.message || '扫描失败', 'err')
      }

      // 问答档案：搜 → 列表 → 点开某一轮才拉全文（正文可能几千字）
      const searchArchive = async () => {
        setBusy('ar-search')
        const qs = []
        if (arQ.trim()) qs.push('q=' + encodeURIComponent(arQ.trim()))
        if (arTags.trim()) qs.push('tags=' + encodeURIComponent(arTags.trim()))
        const r = await get('/archive/search' + (qs.length ? '?' + qs.join('&') : ''))
        setBusy('')
        if (r?.ok) setArRows(r.rows || [])
        else toast(r?.message || '搜失败', 'err')
      }
      const openRound = async (id) => {
        const r = await get('/archive/round?id=' + encodeURIComponent(id))
        if (r?.ok) setArOne(r.round)
        else toast(r?.message || '没找到', 'err')
      }
      const curModel = draft.model?.provider && draft.model?.model
        ? draft.model.provider + '|' + draft.model.model
        : ''

      return h('div', { className: 'wb-sect' },
        h(Card, { title: '记忆', hint: '关掉之后不再记新的，也不召回旧的。已经记下来的东西不会删。' },
          h('div', { className: 'wb-between' },
            h('div', null,
              h('div', null, '启用记忆'),
              h('div', { className: 'wb-dim wb-small' }, '四层记忆：人 / 场景 / 技能 / 公共')),
            h(Switch, { on: !!draft.features?.memory, onChange: (v) => setD('features.memory', v) }))),

        // 自动整理：每天到点把当天的聊天流水提炼成记忆。这是唯一会周期性花 token 的功能，
        // 所以默认开、但必须让人看得见、关得掉。
        h(Card, { title: '自动整理', hint: '把聊天流水提炼成长期记忆，整理要调一次模型会花一点 token。两种节奏：定时=每天固定时间点；灵活=聊完静默一会儿就整理（会比定时消耗更多 token）。' },
          h('div', { className: 'wb-between', style: { marginBottom: 10 } },
            h('div', null,
              h('div', null, '自动整理'),
              h('div', { className: 'wb-dim wb-small' }, draft.memory?.autoDistill === false
                ? '关着，只能手动点'
                : draft.memory?.mode === 'flexible' ? '灵活：聊完静默一会儿就整理' : `定时：${(draft.memory?.distillTimes || st?.times || [DEFAULT_DISTILL_TIME]).join(' / ')}`)),
            h(Switch, { on: draft.memory?.autoDistill !== false, onChange: (v) => setD('memory.autoDistill', v) })),
          h('div', { className: 'wb-row', style: { marginBottom: 10 } },
            h('span', { className: 'wb-small wb-dim', style: { alignSelf: 'center' } }, '整理节奏'),
            h('select', {
              className: 'wb-input', style: { width: 160 },
              value: draft.memory?.mode === 'flexible' ? 'flexible' : 'scheduled',
              onChange: (e) => setD('memory.mode', e.target.value),
            },
              h('option', { value: 'scheduled' }, '定时（固定时间点）'),
              h('option', { value: 'flexible' }, '灵活（聊完再整理）')),
            h('span', { className: 'wb-small wb-dim' }, '两种模式可随时切换')),
          draft.memory?.mode === 'flexible' ? h('div', null,
            h('div', { className: 'wb-small wb-dim', style: { marginBottom: 8 } },
              '灵活模式每聊完就多调一次模型，固定开销会重复付，通常比定时模式更费 token。'),
            h('div', { className: 'wb-row', style: { marginBottom: 10 } },
              h('span', { className: 'wb-small wb-dim', style: { alignSelf: 'center', width: 90 } }, '聊完多久后整理'),
              h('input', {
                className: 'wb-input', style: { width: 90 }, type: 'text', inputMode: 'numeric',
                value: flexIdleText === null ? String(draft.memory?.flexIdleSec ?? 60) : flexIdleText,
                onChange: (e) => {
                  const v = e.target.value
                  setFlexIdleText(v)
                  // 只认纯数字：写成 300 就立刻生效，写到一半（空串、'3'）先留着，
                  // 不清空不填回，否则退格键等于没用。
                  if (secOk(v)) setD('memory.flexIdleSec', clampSec(v, 30, 21600, 60))
                },
                onBlur: () => {
                  const raw = flexIdleText
                  if (raw === null) return
                  if (secOk(raw)) setD('memory.flexIdleSec', clampSec(raw, 30, 21600, 60))
                  else if (raw.trim()) toast('这个不是秒数，还是按原来的 ' + (draft.memory?.flexIdleSec ?? 60) + ' 秒', 'err')
                  setFlexIdleText(null)
                },
              }),
              h('span', { className: 'wb-small wb-dim' }, '秒（最后一条消息后的静默时间，默认60秒，最短30秒）')),
            h('div', { className: 'wb-row', style: { marginBottom: 10 } },
              h('span', { className: 'wb-small wb-dim', style: { alignSelf: 'center', width: 90 } }, '两次整理间隔'),
              h('input', {
                className: 'wb-input', style: { width: 90 }, type: 'text', inputMode: 'numeric',
                value: flexGapText === null ? String(draft.memory?.flexMinGapSec ?? 300) : flexGapText,
                onChange: (e) => {
                  const v = e.target.value
                  setFlexGapText(v)
                  if (secOk(v)) setD('memory.flexMinGapSec', clampSec(v, 30, 86400, 300))
                },
                onBlur: () => {
                  const raw = flexGapText
                  if (raw === null) return
                  if (secOk(raw)) setD('memory.flexMinGapSec', clampSec(raw, 30, 86400, 300))
                  else if (raw.trim()) toast('这个不是秒数，还是按原来的 ' + (draft.memory?.flexMinGapSec ?? 300) + ' 秒', 'err')
                  setFlexGapText(null)
                },
              }),
              h('span', { className: 'wb-small wb-dim' }, '秒（防接连反复整理，默认300秒，最短30秒）'))
          ) : h('div', null,
            h('div', { className: 'wb-row', style: { marginBottom: 4 } },
              h('span', { className: 'wb-small wb-dim', style: { alignSelf: 'center' } }, '几点整理'),
              h('input', {
                className: 'wb-input', style: { width: 90 },
                value: timesText === null ? timeListText(draft.memory?.distillTimes) : timesText,
                placeholder: DEFAULT_DISTILL_TIME,
                onChange: (e) => {
                  const v = e.target.value
                  setTimesText(v)
                  // 写成一个真时间点才落库：这样敲到一半不会被配置清洗打回原形，
                  // 但已经合法的部分立刻生效，不用非得等离开焦点。
                  if (timeListOk(v)) setD('memory.distillTimes', parseTimeList(v))
                },
                onBlur: () => {
                  // 离开焦点时收口：写成什么就是什么；一个有效时间点都没有
                  // （或者压根没写成）就当没改过，但要明说一句 ——
                  // 悄悄弹回原样，用户会以为自己改成功了。
                  const list = parseTimeList(timesText === null ? timeListText(draft.memory?.distillTimes) : timesText)
                  if (list.length) setD('memory.distillTimes', list)
                  else if (timesText !== null && timesText.trim()) {
                    toast('没写成时间点，还是按原来的 ' + timeListText(draft.memory?.distillTimes) + ' 整理', 'err')
                  }
                  setTimesText(null)
                },
              }),
              h('span', { className: 'wb-small wb-dim' }, '本地时间，可写多个用逗号隔开')),
            // 敲到一半的不合法内容也要说话：不然用户以为存上了，其实一直被丢掉。
            timesText !== null && !timeListPending(timesText) && !timeListOk(timesText)
              ? h('div', { className: 'wb-small', style: { color: 'var(--wb-danger)', marginLeft: 90 } },
                '这串里没有能认的时间点，写完才算数。写成 9 或 09:00 都行。')
              : null),
          h('div', { className: 'wb-row', style: { marginBottom: 10 } },
            h('span', { className: 'wb-small wb-dim', style: { alignSelf: 'center' } }, '整理用哪个模型'),
            h('select', {
              className: 'wb-input', style: { flex: 1, minWidth: 220 },
              value: curModel,
              onChange: (e) => {
                const v = e.target.value
                if (!v) { setD('model.provider', ''); setD('model.model', ''); return }
                const [provider, model] = v.split('|')
                setD('model.provider', provider); setD('model.model', model)
              },
            },
              h('option', { value: '' }, models?.following ? `跟随当前默认（${models.following}）` : '跟随当前默认'),
              (models?.models || []).map((m) => h('option', { key: m.provider + '|' + m.model, value: m.provider + '|' + m.model }, `${m.providerName || m.provider} · ${m.name || m.model}`)),
            )),
          h('div', { className: 'wb-row' },
            h(Btn, { onClick: distill, disabled: busy === 'distill' }, busy === 'distill' ? '整理中…' : '现在整理一次'),
            st?.last?.at ? h('span', { className: 'wb-small wb-dim', style: { alignSelf: 'center' } },
              `${timeAgo(st.last.at)}整理过：${st.last.error ? '失败（' + st.last.error + '）' : `新 ${st.last.added || 0} / 合并 ${st.last.updated || 0} / 过时 ${st.last.outdated || 0}`}`) : null,
            st?.pendingDays?.length ? h('span', { className: 'wb-small wb-dim', style: { alignSelf: 'center' } }, `还有 ${st.pendingDays.length} 天没整理`) : null)),

        h(Card, { title: '记忆库', fold: true, hint: '四层：人（跨会话）/ 场景（这个群或这个私聊）/ 技能（所有人共享）/ 公共（全局事实）。过时的不会被删，只是不再被召回。' },
          stats ? h('div', { className: 'wb-row', style: { marginBottom: 12 } },
            h('span', { className: 'wb-tag brand' }, '共 ' + stats.total + ' 条'),
            h('span', { className: 'wb-tag' }, '人 ' + (stats.person || 0)),
            h('span', { className: 'wb-tag' }, '场景 ' + (stats.scene || 0)),
            h('span', { className: 'wb-tag' }, '技能 ' + (stats.skill || 0)),
            h('span', { className: 'wb-tag' }, '公共 ' + (stats.public || 0))) : null,
          h('div', { className: 'wb-row', style: { marginBottom: 12 } },
            h('input', { className: 'wb-input', style: { flex: 1, minWidth: 220 }, value: q, placeholder: '搜一条记忆试试（按召回打分）', onChange: (e) => setQ(e.target.value), onKeyDown: (e) => e.key === 'Enter' && void load(q) }),
            h(Btn, { onClick: () => void load(q) }, '搜'),
            h(Btn, { kind: 'ghost', onClick: () => { setQ(''); void load('') } }, '清空')),
          rows.length
            ? h('div', { className: 'wb-list' }, rows.slice().reverse().slice(0, 200).map((m) => h('div', { key: m.id, className: 'wb-item' },
              h('span', { className: cx('wb-tag', m.scope === 'person' ? 'brand' : m.scope === 'scene' ? 'ok' : '') }, m.scope),
              h('div', { className: 'main' },
                h('div', { className: 't', style: { fontWeight: 500 } }, m.text),
                h('div', { className: 'd' }, [m.type, m.aboutName || m.about, m.chatName || m.originName, m.source === 'auto' ? '自动' : '', timeAgo(m.at)].filter(Boolean).join(' · '))),
              h(Btn, { sm: true, kind: 'ghost', onClick: () => void del(m.id) }, '删'))))
            : h(Empty, null, '还没有记忆。聊几句，或者点上面的「现在整理一次」。')),

        // 问答档案：和记忆分开。记忆是提炼过的结论，档案是每轮原始过程
        // （问了什么、答了什么、当时怎么想的）—— 给「翻旧账」用。
        h(Card, {
          title: '问答档案',
          fold: true,
          hint: '每一轮问答的原文，加上它当时的思路节点。按月分文件、按日期和标签建索引，翻起来不用扫全库。档案只增不删，换机器人时才清。',
          right: arStats ? h('div', { className: 'wb-dim wb-small' }, `${arStats.rounds} 轮 · ${arStats.size} · ${arStats.tags} 个标签`) : null,
        },
          h('div', { className: 'wb-row', style: { marginBottom: 12 } },
            h('input', { className: 'wb-input', style: { flex: 1, minWidth: 200 }, value: arQ, placeholder: '按内容搜（留空则按标签/人/日期筛）', onChange: (e) => setArQ(e.target.value), onKeyDown: (e) => e.key === 'Enter' && void searchArchive() }),
            h('input', { className: 'wb-input', style: { width: 160 }, value: arTags, placeholder: '标签（逗号隔开）', onChange: (e) => setArTags(e.target.value) }),
            h(Btn, { onClick: () => void searchArchive(), disabled: busy === 'ar-search' }, busy === 'ar-search' ? '搜…' : '搜')),
          arRows
            ? (arRows.length
              ? h('div', { className: 'wb-list' }, arRows.slice(0, 50).map((r) => h('div', { key: r.id },
                h('div', { className: 'wb-item', style: arOne && arOne.id === r.id ? { borderColor: 'var(--wb-brand)' } : {} },
                  h('span', { className: 'wb-tag brand' }, (r.tags || [])[0] || '问答'),
                  h('div', { className: 'main' },
                    h('div', { className: 't', style: { fontWeight: 500 } }, String(r.question || '').slice(0, 80) || '（没问）'),
                    h('div', { className: 'd' }, [
                      r.userName || r.userId,
                      r.chatName,
                      (r.nodes || []).length ? `思路 ${r.nodes.length} 个节点` : '',
                      (r.tags || []).slice(0, 3).map((t) => '#' + t).join(' '),
                      timeAgo(r.at),
                    ].filter(Boolean).join(' · '))),
                  h(Btn, { sm: true, kind: 'ghost', onClick: () => void openRound(r.id) }, arOne && arOne.id === r.id ? '收起' : '看全文')),
                // 全文就展开在被点的这条下面：翻旧账不用来回抬头找
                arOne && arOne.id === r.id ? h('div', { style: { margin: '6px 0 10px', padding: '10px 12px', border: '1px solid var(--wb-line)', borderRadius: 8, maxHeight: 420, overflow: 'auto', background: 'var(--wb-card)' } },
                  h('div', { className: 'wb-between', style: { marginBottom: 8 } },
                    h('div', { className: 'wb-small' }, `${arOne.userName || arOne.userId} · ${arOne.chatName} · ${new Date(arOne.at).toLocaleString()}`),
                    h(Btn, { sm: true, kind: 'ghost', onClick: () => setArOne(null) }, '收起')),
                  h('div', { style: { marginBottom: 8 } }, h('b', null, '问：'), arOne.question || '（没问）'),
                  h('div', { style: { marginBottom: 8, whiteSpace: 'pre-wrap' } }, h('b', null, '答：'), arOne.answer || '（没答）'),
                  (arOne.nodes || []).length
                    ? h('div', null,
                      h('b', null, '当时怎么想的：'),
                      h('ol', { style: { margin: '6px 0 0 18px', padding: 0 } }, arOne.nodes.map((n, i) => h('li', { key: i, style: { marginBottom: 4 } }, n))))
                    : h('div', { className: 'wb-dim wb-small' }, '这一轮没有留下思路节点。')) : null)))
              : h(Empty, null, '没搜到。留空搜一次能看到全部月份。'))
            : null),

        // 所学技能：跨会话共享，跟记忆分开管 —— 记忆是「关于谁」，技能是「怎么做」
        h(Card, {
          title: '所学技能',
          fold: true,
          hint: '你让它记下来的做法，所有会话共享。不会再自动从聊天里提炼 —— 要新增，对它说一句「把这条记成做法」。',
          right: h(Btn, { sm: true, kind: 'ghost', onClick: mergeSkills, disabled: busy === 'merge' }, busy === 'merge' ? '整合中…' : '再整合一次'),
        },
          h('div', { className: 'wb-row', style: { marginBottom: 12 } },
            h('input', { className: 'wb-input', style: { flex: 1, minWidth: 220 }, value: skQ, placeholder: '搜技能', onChange: (e) => setSkQ(e.target.value), onKeyDown: (e) => e.key === 'Enter' && void loadSkills(skQ) }),
            h(Btn, { onClick: () => void loadSkills(skQ) }, '搜'),
            h(Btn, { kind: 'ghost', onClick: async () => {
              const text = window.prompt('要加一条什么做法？（一句话说清怎么做）')
              if (!text) return
              const name = window.prompt('给这条做法起个名字（4~8 个字）') || '做法'
              const r = await post('/skills/save', { name, text })
              if (r?.ok) { toast('加了', 'ok'); void loadSkills(skQ) } else toast(r?.message || '没加上', 'err')
            } }, '手动加一条'),
            h(Btn, { kind: 'ghost', onClick: scanDisk, disabled: busy === 'scan' }, busy === 'scan' ? '扫描中…' : '从磁盘导入')),
          // 扫出来的东西先列在这儿让用户挑，点「全部导入」才真写进库。
          // 直接扫完就导会把工作区里别人写的、跟这台机器人无关的 SKILL.md
          // 一并塞进共享技能库，然后它们会出现在每一轮对话的提示里。
          scanned
            ? h('div', { style: { marginBottom: 12, padding: '10px 12px', border: '1px solid var(--wb-line)', borderRadius: 8 } },
              h('div', { className: 'wb-between', style: { marginBottom: 8 } },
                h('div', { className: 'wb-small' }, `磁盘上找到 ${scanned.length} 个技能（${scanned.filter((x) => x.imported).length} 个已在库里）`),
                h('div', { className: 'wb-row' },
                  h(Btn, { sm: true, onClick: async () => {
                    const fresh = scanned.filter((x) => !x.imported)
                    if (!fresh.length) { toast('都在库里了', 'ok'); return }
                    const r = await post('/skills/import', { items: fresh.map((x) => ({ name: x.name, text: x.text })) })
                    if (r?.ok) { toast(`导入了 ${r.imported} 个${r.skipped?.length ? `，跳过 ${r.skipped.length} 个` : ''}`, 'ok'); void loadSkills(skQ); void scanDisk() } else toast(r?.message || '导入失败', 'err')
                  } }, `全部导入（${scanned.filter((x) => !x.imported).length}）`),
                  h(Btn, { sm: true, kind: 'ghost', onClick: () => setScanned(null) }, '收起'))),
              h('div', { className: 'wb-list' }, scanned.slice(0, 100).map((x) => h('div', { key: x.file, className: 'wb-item' },
                h('span', { className: 'wb-tag' + (x.imported ? '' : ' brand') }, x.imported ? '已在库' : '新'),
                h('div', { className: 'main' },
                  h('div', { className: 't', style: { fontWeight: 500 } }, x.name),
                  h('div', { className: 'd' }, [x.description || x.text.slice(0, 60), x.source].filter(Boolean).join(' · '))),
                x.imported ? null : h(Btn, { sm: true, kind: 'ghost', onClick: async () => {
                  const r = await post('/skills/import', { items: [{ name: x.name, text: x.text }] })
                  if (r?.ok) { toast('导入了', 'ok'); void loadSkills(skQ); void scanDisk() } else toast('导入失败', 'err')
                } }, '导入')))))
            : null,
          sk.length
            ? h('div', { className: 'wb-list' }, sk.slice(0, 200).map((s) => h('div', { key: s.id, className: 'wb-item' },
              h('span', { className: 'wb-tag brand' }, s.name),
              h('div', { className: 'main' },
                h('div', { className: 't', style: { fontWeight: 500 } }, s.text),
                h('div', { className: 'd' }, [
                  (s.times || 1) > 1 ? `学过 ${s.times} 次` : '',
                  (s.from || []).map((f) => f.chatName).filter(Boolean).slice(0, 3).join(' / '),
                  timeAgo(s.at),
                ].filter(Boolean).join(' · '))),
              h(Btn, { sm: true, kind: 'ghost', onClick: () => void post('/skills/delete', { id: s.id }).then((r) => { if (r?.ok) { toast('删了', 'ok'); void loadSkills(skQ) } }) }, '删'))))
            : h(Empty, null, '还没记下任何做法。想让它记住什么，对它说「把这条记成做法：……」就行。')))
    }

    // ---------------- 陪伴（心情 / 主动搭话 / 生图） ----------------
    function Row({ title, desc, right }) {
      return h('div', { className: 'wb-between' },
        h('div', null,
          h('div', null, title),
          desc ? h('div', { className: 'wb-dim wb-small' }, desc) : null),
        right)
    }

    // ---------------- 日志 ----------------
    function Logs({ toast }) {
      const [rows, setRows] = useState([])
      const [auto, setAuto] = useState(true)
      const [dbg, setDbg] = useState(false)
      const load = useCallback(async () => {
        const r = await get('/logs')
        if (r?.ok) { setRows(r.rows || []); setDbg(Boolean(r.debug)) }
      }, [])
      useEffect(() => { void load() }, [load])
      useEffect(() => {
        if (!auto) return
        const t = setInterval(() => void load(), 2500)
        return () => clearInterval(t)
      }, [auto, load])
      const toggleDebug = async (on) => {
        setDbg(on)
        const r = await post('/logs/debug', { on })
        if (r?.ok) void load()
        else toast(r?.message || '没切过来', 'err')
      }
      return h('div', { className: 'wb-page' },
        // 「图片和文件发得出去吗」那张排查卡已经搬去「功能 → 本地文件」了：
        // 它回答的是「发得出去吗」，属于设置那一页的事，不是日志。
        h(Card, {
          title: '插件日志', hint: '密钥都会被抹掉再落盘。',
          right: h('div', { className: 'wb-row' },
            h('span', { className: 'wb-switch-row', title: '打开后会把排障细节也记下来。出了问题先打开，再复现一次，别重启。' },
              h(Switch, { on: dbg, onChange: (v) => void toggleDebug(v) }),
              h('span', { className: 'lbl' }, '详细日志')),
            h('span', { className: 'wb-switch-row' }, h(Switch, { on: auto, onChange: setAuto }), h('span', { className: 'lbl' }, '自动刷新')),
            h(Btn, { sm: true, kind: 'ghost', onClick: () => void load() }, '刷新')),
        },
          dbg ? h('p', { className: 'wb-hint' }, '详细日志已开：文件会变大一些，排查完记得关掉。') : null,
          rows.length
            ? h('div', { className: 'wb-logs' }, rows.slice().reverse().map((l, i) => h('div', { key: i, className: 'wb-log' },
              h('span', { className: 't' }, new Date(l.at).toLocaleTimeString()),
              h('span', { className: cx('lv', l.level) }, l.level),
              h('span', null, l.text))))
            : h(Empty, null, '还没有日志。')))
    }

    // 排查卡片：出问题时点一下，直接给出「能不能正常发」和原因。
    // 位置在「功能 → 本地文件」卡里面：它回答的是「文件发得出去吗」，
    // 和那张卡管的是同一件事。放日志页等于让人先翻日志才找得到排查入口 ——
    // 用户遇到「发不出去」，第一反应是去功能页看设置，不是去看日志。
    // 结果里所有 ID 都是脱敏的 —— 这份东西是要发给人看的，不是给自己看的。
    function Diagnose({ toast, bare, st }) {
      const [r, setR] = useState(null)
      const [busy, setBusy] = useState(false)
      // 发个文件试试：真发一条消息到主人私聊。
      // 为什么值得单独开一个：文件发不出去时，靠让机器人在群里试错，一轮一轮都是黑盒；
      // 这里走的是工具用的同一条路（sendLocalFile），成功/失败一眼能看见。
      const [testPath, setTestPath] = useState('')
      const [testBusy, setTestBusy] = useState(false)
      const testSend = async () => {
        const p = testPath.trim()
        if (!p) return
        setTestBusy(true)
        const out = await post('/test-send-file', { path: p, chatId: st?.ownerId || '', kind: 'dm' })
        setTestBusy(false)
        if (!out || out.ok === false) { toast(out?.message || '没发出去', 'err'); return }
        toast(`发出去了：${out.fileName}（${Math.round((out.bytes || 0) / 1024)} KB，走${out.via === 'ws' ? '长连接' : ' MCP'}）`, 'ok')
      }
      const run = async () => {
        setBusy(true)
        const out = await get('/diagnose/chatid')
        setBusy(false)
        if (!out || out.ok === false) { toast(out?.message || '检查没跑起来', 'err'); return }
        setR(out)
      }
      const copy = async () => {
        const text = (r?.lines || []).join('\n')
        try {
          await navigator.clipboard.writeText(text)
          toast('报告复制好了', 'ok')
        } catch {
          // 剪贴板权限被浏览器挡了：让用户自己选中，总比什么都不做好
          toast('复制不了，手动选中下面的文字吧', 'warn')
        }
      }
      const levelTag = r ? (r.level === 'ok' ? 'ok' : r.level === 'warn' ? 'warn' : 'err') : ''
      const actions = h('div', { className: 'wb-row' },
        r ? h('span', { className: cx('wb-tag', levelTag) },
          r.level === 'ok' ? '看着没问题' : r.level === 'warn' ? '有需要注意的' : '有问题') : null,
        r ? h(Btn, { sm: true, kind: 'ghost', onClick: () => void copy() }, '复制报告') : null,
        h(Btn, { sm: true, kind: r ? 'ghost' : 'primary', onClick: () => void run(), disabled: busy }, busy ? '检查中…' : r ? '再查一次' : '开始检查'))
      const body = !r
        ? h('p', { className: 'wb-hint' }, '发图发文件失败、或者只是想知道这台机器能不能发，点上面那个按钮。检查完会给出一份可以直接复制发出去的结论。')
        : h('div', null,
          h('div', { className: 'wb-logs', style: { maxHeight: 320 } },
            (r.lines || []).map((l, i) => h('div', { key: i, className: 'wb-log' }, h('span', null, l)))),
          h('p', { className: 'wb-hint' }, '上面的 ID 都做过脱敏。要是结论说「有问题」，把这段整份复制给维护者就够了。'))

      // bare：嵌在别的卡片里时用（现在就是嵌在「功能 → 本地文件」里）。
      // 外面已经有标题和说明，这里只出一条分隔线 + 这一块自己的小标题，
      // 不再套一层 Card —— 卡套卡会多出一圈边框和留白，看着像两个不相干的东西。
      if (bare) {
        return h('div', { style: { borderTop: '1px solid var(--wb-line, #eee)', marginTop: 14, paddingTop: 12 } },
          h('div', { className: 'wb-row', style: { justifyContent: 'space-between', alignItems: 'center' } },
            h('div', null,
              h('div', { style: { fontWeight: 600 } }, '排查：图片和文件发得出去吗'),
              h('div', { className: 'wb-hint', style: { marginTop: 2 } }, '检查本身是只读的：只列会话、只查通讯录，不发送任何消息。下面「发试试」才会真的发一条。')),
            actions),
          h('div', { style: { marginTop: 10 } }, body),
          h('div', { style: { marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--wb-line, #eee)' } },
            h('div', { className: 'wb-hint' }, '发个文件试试：走和工具同一条路，真发一条到你自己的私聊。成功会告诉你是哪条通道，失败会直接说为什么。'),
            h('div', { className: 'wb-row', style: { marginTop: 6 } },
              h('input', {
                className: 'wb-input wb-mono',
                value: testPath,
                placeholder: 'C:\\Users\\你\\Desktop\\周报.pdf',
                onChange: (e) => setTestPath(e.target.value),
              }),
              h(Btn, { sm: true, kind: 'primary', disabled: testBusy || !testPath.trim(), onClick: () => void testSend() },
                testBusy ? '发着…' : '发试试'))))
      }

      return h(Card, {
        title: '排查：图片和文件发得出去吗',
        hint: '只读：只列会话、只查通讯录，不发送任何消息。',
        right: actions,
      }, body)
    }

    // ---------------- 向导 ----------------
    function Wizard({ st, cfg, toast, reload, onClose }) {
      const [step, setStep] = useState(0)
      const [botId, setBotId] = useState(cfg.botId || '')
      const [secret, setSecret] = useState('')
      const [userid, setUserid] = useState('')
      const [name, setName] = useState('')
      const [mode, setMode] = useState(cfg.accessMode || 'whitelist')
      const [busy, setBusy] = useState(false)

      // 依赖必须单独占一步：装完第一次收到视频就解析不了，是这条链路上最容易踩的坑，
      // 而它跟「连没连上」毫无关系 —— 塞在「完成」那一步里说一句，用户根本不会看。
      const steps = ['填凭据', '认管理员', '选准入', '装依赖', '完成']
      const finish = async () => {
        setBusy(true)
        // 只提交「走完向导」这两个标记。以前的 {...cfg} 会拿打开向导那一刻的
        // 快照把整份配置盖回去 —— 向导里刚选好的准入模式就是这么被静默撤销的。
        await post('/save', { config: { setupDone: true, guideDone: true } })
        setBusy(false)
        toast('配置好了，可以聊了', 'ok')
        void reload()
        onClose()
      }
      const connectNow = async () => {
        if (!botId.trim() || !secret.trim()) return toast('两个都要填', 'err')
        setBusy(true)
        const r = await post('/connect', { botId: botId.trim(), secret: secret.trim() })
        setBusy(false)
        if (r?.ok) { toast('连上了', 'ok'); setStep(1) } else toast(r?.message || '没连上', 'err')
      }
      const saveAdmin = async () => {
        if (!userid.trim()) return toast('把你的 userid 填上', 'err')
        const r = await post('/admin/add', { userid: userid.trim(), name: name.trim() })
        if (r?.ok) { toast('管理员加好了', 'ok'); setStep(2) } else toast(r?.message || '失败', 'err')
      }
      const saveMode = async () => {
        // 同样只发这一个字段，别把打开向导时的 cfg 快照夹带出去。
        const r = await post('/save', { config: { accessMode: mode } })
        if (r?.ok) setStep(3)
      }

      return h('div', { className: 'wb-wizard', onClick: (e) => e.target === e.currentTarget && onClose() },
        h('div', { className: 'wb-wizard-in' },
          h('div', { className: 'wb-steps' }, steps.map((s, i) => h('div', { key: s, className: cx('wb-step', i <= step && 'on') }))),
          h('h2', { style: { margin: '0 0 4px', fontSize: 17 } }, '第 ' + (step + 1) + ' 步 · ' + steps[step]),
          step === 0 ? h('div', null,
            h('p', { className: 'wb-hint' }, '在企业管理后台 → 应用管理 → 智能机器人 → API 模式，把 bot_id 和 secret 抄过来。'),
            h(Field, { label: 'bot_id' }, h('input', { className: 'wb-input wb-mono', value: botId, placeholder: 'aib…', onChange: (e) => setBotId(e.target.value) })),
            h('div', { style: { height: 10 } }),
            h(Field, { label: 'secret' }, h('input', { className: 'wb-input wb-mono', type: 'password', value: secret, onChange: (e) => setSecret(e.target.value) })),
            h('div', { className: 'wb-row', style: { marginTop: 16 } },
              h(Btn, { kind: 'primary', onClick: () => void connectNow(), disabled: busy }, busy ? '连接中…' : '保存并连接'),
              h(Btn, { kind: 'ghost', onClick: onClose }, '先跳过'))) : null,
          step === 1 ? h('div', null,
            h('p', { className: 'wb-hint' }, '现在用你自己的企业微信，给这个机器人发一条私信。它会回你一个 ID —— 把那串抄到下面。(不用绑定码，也不用截图)'),
            h(Field, { label: '你的 userid', tip: '形如 woFAKEAAAA1111BBBB2222CCCC3333' },
              h('input', { className: 'wb-input wb-mono', value: userid, onChange: (e) => setUserid(e.target.value) })),
            h('div', { style: { height: 10 } }),
            h(Field, { label: '怎么称呼你' }, h('input', { className: 'wb-input', value: name, onChange: (e) => setName(e.target.value) })),
            h('div', { className: 'wb-row', style: { marginTop: 16 } },
              h(Btn, { kind: 'primary', onClick: () => void saveAdmin() }, '这就是我'),
              h(Btn, { kind: 'ghost', onClick: () => setStep(2) }, '等会儿再填'))) : null,
          step === 2 ? h('div', null,
            h('p', { className: 'wb-hint' }, '白名单更安全（默认）；开放模式谁都能聊，但开销不受控。以后能随时改。'),
            h('div', { className: 'wb-seg' },
              h('button', { type: 'button', className: cx(mode === 'whitelist' && 'on'), onClick: () => setMode('whitelist') }, '白名单'),
              h('button', { type: 'button', className: cx(mode === 'open' && 'on'), onClick: () => setMode('open') }, '开放模式')),
            h('div', { className: 'wb-row', style: { marginTop: 16 } },
              h(Btn, { kind: 'primary', onClick: () => void saveMode() }, '就这个'))) : null,
          step === 3 ? h('div', null,
            // 这一步的唯一目的：让人知道「还要去装东西」。不拦着用户往下走 ——
            // 缺东西只影响看视频/下链接，聊天本身照常，硬拦会把人卡在装依赖上再也进不来。
            h('p', { className: 'wb-hint' }, '还差外部程序。它们不是插件的一部分，是插件要用的东西：视频要 ffmpeg 才能拆成画面，B 站链接要 yt-dlp 才能下。听清台词用的语音服务在「功能」页单独配，这里不用管。'),
            h('p', { className: 'wb-hint', style: { marginTop: 8 } }, '下面点「下载」就行，装哪儿插件自己会找。现在不装也能用，只是那几项能力用不了；以后在「依赖」页随时能回来配。'),
            h('div', { style: { height: 12 } }),
            h(DepsSection, { toast, bare: true }),
            h('div', { className: 'wb-row', style: { marginTop: 16 } },
              h(Btn, { kind: 'primary', onClick: () => setStep(4) }, '下一步'),
              h(Btn, { kind: 'ghost', onClick: () => setStep(4) }, '先跳过，以后再说'))) : null,
          step === 4 ? h('div', null,
            h('p', { className: 'wb-hint' }, 'MCP 是可选增强，共 8 个服务：消息、邮件、文档、待办、日程、会议、微盘、通讯录。配了「消息」能读群历史、发文件；想让机器人「先回一张图」，需要有「邮件」「文档」「微盘」里任意一个（图片得先传上去换成 media_id）。'),
            h('p', { className: 'wb-hint', style: { marginTop: 8 } }, '去哪配：面板「用户」页 → 管理员列表 → 找到主人 → 点「个人配置」→ 选服务标签 → 贴对应的 https://qyapi.weixin.qq.com/mcp/v2/bot/<服务>?apikey=<KEY> → 点「存」，再点「测一下」。只有主人配的才生效。'),
            // 一周有效期这件事在向导里就得说 —— 用户配完当下是好的，
            // 一周后突然不能用，那时候向导早看完了，回头不一定找得到解释。
            h('p', { className: 'wb-hint', style: { marginTop: 8 } }, '注意：企微的 MCP 授权只管一周。到期后点「去企微授权」重新授权就行，地址和 apikey 都不用重填。'),
            h('div', { className: 'wb-row', style: { marginTop: 16 } },
              h(Btn, { kind: 'primary', onClick: () => void finish() }, '知道了，完成'),
              h(Btn, { kind: 'ghost', onClick: () => void finish() }, '先不配，直接完成'))) : null,
          h('div', { className: 'wb-row', style: { marginTop: 18, justifyContent: 'flex-end' } },
            h('span', { className: 'wb-dim wb-small', style: { marginRight: 'auto' } }, '之后能在「概览 → 打开引导向导」重新进来'),
            step > 0 ? h(Btn, { kind: 'ghost', onClick: () => setStep(step - 1) }, '上一步') : null,
            h(Btn, { kind: 'ghost', onClick: onClose }, '关闭'))))
    }

    function apply(ctx) {
      const slots = ctx.get('slots')
      if (slots === undefined) return
      slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID }, WeComPage))
      slots.inject('sidebar.panellist', () => slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 22, label: () => '企业微信' }, ChatIcon))
    }

    function ChatIcon({ size }) {
      const s = size || 16
      return h('svg', { width: s, height: s, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M4 11.5C4 7.9 7.6 5 12 5s8 2.9 8 6.5S16.4 18 12 18c-.9 0-1.8-.1-2.6-.3L6 19.5l.7-2.7C5.1 15.6 4 13.7 4 11.5Z' }),
        h('circle', { cx: 9, cy: 11.4, r: 0.7, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 15, cy: 11.4, r: 0.7, fill: 'currentColor', stroke: 'none' }),
      )
    }

    exports.apply = apply
    exports.inject = inject
    exports.WeComPage = WeComPage
    exports.ChatIcon = ChatIcon
    exports.diffConfig = diffConfig   // 纯函数，给 dev/lost-update.mjs 钉住增量语义
    exports.buildPatch = buildPatch
    exports.applyEdits = applyEdits
    return module.exports
  },
})
