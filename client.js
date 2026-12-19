/**
 * dsh-subagent-budget — Client 半（设置 → 子代理预算）。
 *
 * 零构建产物：window.__ModuleLoader__.load 注册工厂，只 require('react')。
 * 页面直接读取宿主设置页的 settings.section 插槽，通过同源 HTTP 路由读取
 * 宿主插件状态、保存配置（经 configEditor 写入 profile 配置层并热重载插件）。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-subagent-budget',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const NS = 'dsh-subagent-budget'
    const STATUS_PATH = '/__dsh-subagent-budget/status'
    const CONFIG_PATH = '/__dsh-subagent-budget/config'

    const DEFAULTS = {
      enabled: true,
      maxDurationMinutes: 60,
      maxTotalTokens: 0,
      maxSteps: 0,
      graceSeconds: 120,
      maxRotations: 5,
      tickSeconds: 15,
      maxHandoffChars: 8000,
    }

    const FIELDS = [
      { key: 'maxDurationMinutes', labelKey: 'fDuration', hintKey: 'fDurationHint', unitKey: 'unitMin', min: 0, max: 1000000, step: 1, integer: false },
      { key: 'maxTotalTokens', labelKey: 'fTokens', hintKey: 'fTokensHint', min: 0, max: 10000000000000, step: 100000, integer: true },
      { key: 'maxSteps', labelKey: 'fSteps', hintKey: 'fStepsHint', min: 0, max: 10000000, step: 1, integer: true },
      { key: 'graceSeconds', labelKey: 'fGrace', hintKey: 'fGraceHint', unitKey: 'unitSec', min: 5, max: 86400, step: 1, integer: true },
      { key: 'maxRotations', labelKey: 'fRotations', hintKey: 'fRotationsHint', min: 0, max: 10000, step: 1, integer: true },
      { key: 'tickSeconds', labelKey: 'fTick', hintKey: 'fTickHint', unitKey: 'unitSec', min: 1, max: 86400, step: 1, integer: false },
      { key: 'maxHandoffChars', labelKey: 'fHandoff', hintKey: 'fHandoffHint', unitKey: 'unitChars', min: 500, max: 1000000, step: 100, integer: true },
    ]

    const DICT = {
      zh: {
        nav: '子代理预算',
        title: '子代理预算与自动接力',
        desc: '达到预算后，子代理会收尾交接，继任者自动接续原始任务。',
        enabled: '启用预算守卫',
        enabledHint: '关闭后本插件不工作（保存后需要重载生效）。',
        fDuration: '活跃时长上限',
        fDurationHint: '只累计子代理 running 的时间，空闲等待不计；0 关闭。',
        fTokens: '累计 Token 上限',
        fTokensHint: '输入、输出与缓存读写 token 的总和；0 关闭。',
        fSteps: '步数上限',
        fStepsHint: '按模型回复步数（assistant/message）计数；0 关闭。',
        fGrace: '收尾宽限',
        fGraceHint: '发出收尾指令后等待多久仍没结束就强制中断（最小 5 秒）。',
        fRotations: '最多自动接力',
        fRotationsHint: '一条接力链最多启动几个继任者；0 关闭接力。',
        fTick: '时长检查间隔',
        fTickHint: '多久检查一次时长预算（最小 1 秒）。',
        fHandoff: '交接摘要上限',
        fHandoffHint: '继任者 prompt 中交接摘要最多保留的字符数（最小 500）。',
        unitMin: '分钟', unitSec: '秒', unitChars: '字符',
        save: '保存', saving: '保存中…', saved: '已保存，插件正在重载…',
        saveFailed: '保存失败：', invalidNumber: '数值不合法：',
        reset: '恢复默认值', dirty: '有未保存的修改', resetHint: '已填入默认值，点「保存」后生效。',
        loading: '正在读取状态…', loadFailed: '无法读取插件状态：', retry: '重试',
        notEditable: '当前 profile 无法编辑插件配置（没有 configEditor）；阈值仍可在配置文件中修改。',
        sectionConfig: '预算设置',
        monitored: '监控中的子代理',
        monitoredHint: '每 2 秒自动刷新',
        monitoredEmpty: '当前没有正在监控的子代理。',
        phaseActive: '进行中', phaseDraining: '收尾中',
        gen: '第 {n} 代', token: 'Token', steps: '步数', active: '活跃时长',
        recent: '最近事件', noRecent: '暂无事件。',
        logFile: '事件日志',
        offHint: '未启用', invalidField: '字段 {k} 的值不合法',
      },
      en: {
        nav: 'Subagent budget',
        title: 'Subagent budget & handoff',
        desc: 'At the budget, a subagent wraps up and hands off; a fresh successor continues the original task.',
        enabled: 'Enable the budget guard',
        enabledHint: 'When off, this plugin does nothing (reload applies it).',
        fDuration: 'Active time limit',
        fDurationHint: 'Counts only when the subagent is running; idle waits are excluded. 0 disables.',
        fTokens: 'Token budget',
        fTokensHint: 'Sum of input, output and cache read/write tokens; 0 disables.',
        fSteps: 'Step limit',
        fStepsHint: 'Counts model replies (assistant/message events); 0 disables.',
        fGrace: 'Wrap-up grace',
        fGraceHint: 'Seconds to wait after the handoff instruction before interrupting (min 5).',
        fRotations: 'Max hand-offs',
        fRotationsHint: 'How many successors a chain may start; 0 disables hand-off.',
        fTick: 'Check interval',
        fTickHint: 'Seconds between active-time checks (min 1).',
        fHandoff: 'Handover summary cap',
        fHandoffHint: 'Max characters of the handover summary kept in the successor prompt (min 500).',
        unitMin: 'min', unitSec: 'sec', unitChars: 'chars',
        save: 'Save', saving: 'Saving…', saved: 'Saved — reloading the plugin…',
        saveFailed: 'Save failed: ', invalidNumber: 'Invalid value: ',
        reset: 'Restore defaults', dirty: 'Unsaved changes', resetHint: 'Defaults are filled in; press Save to apply.',
        loading: 'Loading status…', loadFailed: 'Cannot read plugin status: ', retry: 'Retry',
        notEditable: 'This profile cannot edit plugin configuration (no configEditor); edit the threshold values in config instead.',
        sectionConfig: 'Budget settings',
        monitored: 'Monitored subagents',
        monitoredHint: 'Refreshes every 2 seconds',
        monitoredEmpty: 'No subagent is being monitored right now.',
        phaseActive: 'active', phaseDraining: 'wrapping up',
        gen: 'gen {n}', token: 'Tokens', steps: 'Steps', active: 'Active time',
        recent: 'Recent events', noRecent: 'No events yet.',
        logFile: 'Event log',
        offHint: 'off', invalidField: 'Invalid value for {k}',
      },
    }

    const CSS = [
      '.sb-wrap{width:100%;max-width:880px;display:flex;flex-direction:column;gap:14px;color:var(--dsw-alias-label-primary,#1f2937);font-size:13px;line-height:20px}',
      '.sb-head{display:flex;align-items:flex-start;gap:12px}',
      '.sb-headIcon{flex:none;width:36px;height:36px;border-radius:10px;display:grid;place-items:center;color:var(--dsw-alias-state-business-primary,#2563eb);background:var(--dsw-alias-bg-module-platform,rgba(128,128,128,.12));border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.3))}',
      '.sb-headText{min-width:0;display:flex;flex-direction:column;gap:2px;padding-top:1px}',
      '.sb-title{font-size:15px;font-weight:600;line-height:21px;color:var(--dsw-alias-label-primary,#1f2937)}',
      '.sb-desc{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#6b7280)}',
      '.sb-sec{margin:4px 0 -6px;padding:0 2px;font-size:12px;font-weight:600;line-height:18px;color:var(--dsw-alias-label-secondary,#5b6472);letter-spacing:.02em;display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.sb-secHint{font-weight:400;color:var(--dsw-alias-label-tertiary,#6b7280)}',
      '.sb-card{border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.3));background:var(--dsw-alias-bg-layer-3,rgba(128,128,128,.04));border-radius:10px;overflow:hidden}',
      '.sb-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:10px 14px;min-height:46px;box-sizing:border-box}',
      '.sb-row + .sb-row{border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.25))}',
      '.sb-rowText{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}',
      '.sb-rowLabel{font-size:13px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary,#1f2937)}',
      '.sb-rowHint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#6b7280)}',
      '.sb-switch{flex:none;position:relative;width:34px;height:20px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.45));background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.2));cursor:pointer;padding:0;transition:background .15s ease}',
      '.sb-switch.on{background:var(--dsw-alias-state-business-primary,#2563eb);border-color:transparent}',
      '.sb-switch:disabled{opacity:.5;cursor:default}',
      '.sb-switch:focus-visible,.sb-input:focus-visible,.sb-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#2563eb));outline-offset:1px}',
      '.sb-knob{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:#fff;transition:left .15s ease}',
      '.sb-switch.on .sb-knob{left:16px}',
      '.sb-control{display:flex;align-items:center;gap:6px;flex:none}',
      '.sb-input{width:132px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.4));background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.03));color:var(--dsw-alias-label-primary,#1f2937);border-radius:8px;padding:5px 8px;font-size:13px;line-height:18px;font-family:inherit;text-align:right;font-variant-numeric:tabular-nums}',
      '.sb-input:disabled{opacity:.55}',
      '.sb-unit{font-size:12px;color:var(--dsw-alias-label-tertiary,#6b7280);min-width:34px}',
      '.sb-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 14px;border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.25))}',
      '.sb-btn{border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.4));background:transparent;color:var(--dsw-alias-label-primary,#1f2937);border-radius:8px;padding:5px 12px;font-size:13px;line-height:20px;cursor:pointer;font-family:inherit}',
      '.sb-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1))}',
      '.sb-btn[disabled]{opacity:.45;cursor:default}',
      '.sb-btnPrimary{background:var(--dsw-alias-state-business-primary,#2563eb);border-color:transparent;color:var(--dsw-alias-label-on-brand,#fff)}',
      '.sb-msg{font-size:12px;line-height:18px;min-height:18px;color:var(--dsw-alias-label-tertiary,#6b7280);flex:1;min-width:120px}',
      '.sb-msg.err{color:var(--dsw-alias-state-error-primary,#b91c1c)}',
      '.sb-msg.ok{color:var(--dsw-alias-state-success-primary,#15803d)}',
      '.sb-mon{padding:10px 14px;display:flex;flex-direction:column;gap:8px}',
      '.sb-mon + .sb-mon{border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.25))}',
      '.sb-monHead{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}',
      '.sb-monName{font-weight:600;font-size:13px;overflow-wrap:anywhere}',
      '.sb-badge{font-size:11px;line-height:16px;border-radius:999px;padding:1px 8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.35));color:var(--dsw-alias-label-secondary,#5b6472);white-space:nowrap}',
      '.sb-badge.drain{color:var(--dsw-alias-state-warn-primary,#b45309);border-color:currentColor}',
      '.sb-metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}',
      '.sb-metric{display:flex;flex-direction:column;gap:4px;min-width:0}',
      '.sb-metricLabel{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#6b7280)}',
      '.sb-metricValue{font-size:12px;line-height:18px;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.sb-meter{height:4px;border-radius:999px;background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.18));overflow:hidden}',
      '.sb-meterFill{height:100%;border-radius:999px;background:var(--dsw-alias-state-business-primary,#2563eb)}',
      '.sb-meterFill.warn{background:var(--dsw-alias-state-warn-primary,#b45309)}',
      '.sb-meterFill.over{background:var(--dsw-alias-state-error-primary,#b91c1c)}',
      '.sb-empty{padding:14px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#6b7280)}',
      '.sb-recent{padding:8px 14px;display:flex;flex-direction:column;gap:4px;max-height:190px;overflow:auto}',
      '.sb-recentLine{display:flex;gap:8px;font-size:11.5px;line-height:17px}',
      '.sb-recentTime{flex:none;color:var(--dsw-alias-label-tertiary,#6b7280);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}',
      '.sb-recentMsg{min-width:0;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary,#4b5563)}',
      '.sb-recentMsg.warn{color:var(--dsw-alias-state-warn-primary,#b45309)}',
      '.sb-note{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#6b7280);padding:0 2px;overflow-wrap:anywhere}',
      '.sb-notice{padding:10px 14px;font-size:12px;line-height:18px;color:var(--dsw-alias-state-warn-primary,#b45309)}',
      '@media (max-width:560px){.sb-metrics{grid-template-columns:1fr}}',
    ].join('')

    function pickDraft(config) {
      const src = config && typeof config === 'object' ? config : {}
      return {
        enabled: src.enabled !== false,
        maxDurationMinutes: typeof src.maxDurationMinutes === 'number' ? src.maxDurationMinutes : DEFAULTS.maxDurationMinutes,
        maxTotalTokens: typeof src.maxTotalTokens === 'number' ? src.maxTotalTokens : DEFAULTS.maxTotalTokens,
        maxSteps: typeof src.maxSteps === 'number' ? src.maxSteps : DEFAULTS.maxSteps,
        graceSeconds: typeof src.graceSeconds === 'number' ? src.graceSeconds : DEFAULTS.graceSeconds,
        maxRotations: typeof src.maxRotations === 'number' ? src.maxRotations : DEFAULTS.maxRotations,
        tickSeconds: typeof src.tickSeconds === 'number' ? src.tickSeconds : DEFAULTS.tickSeconds,
        maxHandoffChars: typeof src.maxHandoffChars === 'number' ? src.maxHandoffChars : DEFAULTS.maxHandoffChars,
      }
    }

    function validateDraft(draft) {
      if (!draft || typeof draft !== 'object') return { ok: false, field: 'config', reason: 'missing' }
      if (typeof draft.enabled !== 'boolean') return { ok: false, field: 'enabled', reason: 'boolean required' }
      const value = { enabled: draft.enabled }
      for (const f of FIELDS) {
        const raw = draft[f.key]
        if (raw === '' || raw === null || raw === undefined) return { ok: false, field: f.key, reason: 'required' }
        const num = Number(raw)
        if (!Number.isFinite(num)) return { ok: false, field: f.key, reason: 'number required' }
        if (f.integer && !Number.isInteger(num)) return { ok: false, field: f.key, reason: 'integer required' }
        if (num < f.min || num > f.max) return { ok: false, field: f.key, reason: `range ${f.min}..${f.max}` }
        value[f.key] = num
      }
      return { ok: true, value }
    }

    function fmtTokens(n) {
      const v = Number(n) || 0
      if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B'
      if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M'
      if (v >= 1e3) return (v / 1e3).toFixed(1) + 'k'
      return String(Math.round(v))
    }

    function fmtDuration(ms) {
      const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000))
      const hh = Math.floor(total / 3600)
      const mm = Math.floor((total % 3600) / 60)
      const ss = total % 60
      if (hh > 0) return atLeast2(hh) + ':' + atLeast2(mm) + ':' + atLeast2(ss)
      if (mm > 0) return mm + 'm ' + atLeast2(ss) + 's'
      return ss + 's'
    }

    function atLeast2(n) {
      return n < 10 ? '0' + n : String(n)
    }

    function clockTime(ms) {
      try {
        const d = new Date(ms)
        return atLeast2(d.getHours()) + ':' + atLeast2(d.getMinutes()) + ':' + atLeast2(d.getSeconds())
      } catch (e) {
        return ''
      }
    }

    function meter(value, limit, labelValue) {
      if (!(typeof limit === 'number' && limit > 0)) return null
      const ratio = Math.max(0, Math.min(1, (Number(value) || 0) / limit))
      const level = ratio >= 1 ? ' over' : ratio >= 0.8 ? ' warn' : ''
      return h('div', { className: 'sb-metric' },
        h('span', { className: 'sb-metricLabel' }, labelValue),
        h('div', { className: 'sb-meter' }, h('div', { className: 'sb-meterFill' + level, style: { width: Math.round(ratio * 100) + '%' } })),
      )
    }

    function HeaderIcon() {
      return h('svg', { viewBox: '0 0 36 36', width: 22, height: 22, fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M27.6 13.1A10.6 10.6 0 1 0 28.4 23.2', stroke: '#3E8E8A', strokeWidth: 2.6, strokeLinecap: 'round' }),
        h('path', { d: 'M28 8.2v5.2h-5.2', stroke: '#3E8E8A', strokeWidth: 2.6, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M18 11.8v6.6l4.4 2.5', stroke: '#C98A2B', strokeWidth: 2.6, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      )
    }

    function SubagentBudgetSettings({ t }) {
      const tr = useCallback((key, fallback) => {
        let s
        try {
          s = typeof t === 'function' ? t(key) : undefined
        } catch (e) {
          s = undefined
        }
        if (typeof s !== 'string' || s === '' || s === key) s = DICT.zh[key] || key
        return s
      }, [t])

      const [snap, setSnap] = useState(null)
      const [loadErr, setLoadErr] = useState('')
      const [loading, setLoading] = useState(true)
      const [draft, setDraft] = useState(null)
      const [dirty, setDirty] = useState(false)
      const [saving, setSaving] = useState(false)
      const [pending, setPending] = useState(false)
      const [msg, setMsg] = useState(null)
      const dirtyRef = useRef(false)
      const pendingRef = useRef('')
      const pendingCountRef = useRef(0)
      dirtyRef.current = dirty

      const load = useCallback(async () => {
        try {
          const res = await fetch(STATUS_PATH, { cache: 'no-store', credentials: 'same-origin' })
          let body = null
          try {
            body = await res.json()
          } catch (e) {
            body = null
          }
          if (!res.ok || !body || body.ok !== true) {
            throw new Error((body && body.error) || ('HTTP ' + res.status))
          }
          setSnap(body)
          setLoadErr('')
          const next = pickDraft(body.config)
          const key = JSON.stringify(next)
          if (pendingRef.current !== '') {
            if (key === pendingRef.current) {
              pendingRef.current = ''
              pendingCountRef.current = 0
              setPending(false)
              setDirty(false)
              setDraft(next)
            } else {
              pendingCountRef.current += 1
              if (pendingCountRef.current > 8) {
                pendingRef.current = ''
                pendingCountRef.current = 0
                setPending(false)
                setMsg({ kind: 'err', key: 'saveFailed', detail: 'saved value not observed after reload' })
              }
            }
          } else if (!dirtyRef.current) {
            setDraft(next)
          }
        } catch (e) {
          setLoadErr(String(e && e.message ? e.message : e))
        } finally {
          setLoading(false)
        }
      }, [])

      useEffect(() => {
        void load()
        const id = setInterval(() => {
          try {
            if (typeof document !== 'undefined' && document.hidden) return
          } catch (e) {
            // 忽略。
          }
          void load()
        }, 2000)
        return () => clearInterval(id)
      }, [load])

      const markDirty = () => {
        dirtyRef.current = true
        setDirty(true)
        pendingRef.current = ''
        setPending(false)
        setMsg(null)
      }

      const patchDraft = (patch) => {
        setDraft((prev) => ({ ...(prev || DEFAULTS), ...patch }))
        markDirty()
      }

      const resetDraft = () => {
        patchDraft({ ...DEFAULTS, enabled: draft ? draft.enabled : true })
        setMsg({ kind: 'info', key: 'resetHint' })
      }

      const save = async () => {
        if (!draft || saving) return
        const checked = validateDraft(draft)
        if (!checked.ok) {
          setMsg({ kind: 'err', key: 'invalidNumber', detail: checked.field + ' (' + checked.reason + ')' })
          return
        }
        setSaving(true)
        setMsg(null)
        try {
          const res = await fetch(CONFIG_PATH, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ config: checked.value }),
          })
          let body = null
          try {
            body = await res.json()
          } catch (e) {
            body = null
          }
          if (!res.ok || !body || body.ok !== true) {
            throw new Error((body && (body.detail || body.error)) || ('HTTP ' + res.status))
          }
          const next = pickDraft(body.config || checked.value)
          pendingRef.current = JSON.stringify(next)
          pendingCountRef.current = 0
          setPending(true)
          setDirty(false)
          dirtyRef.current = false
          setDraft(next)
          setMsg({ kind: 'ok', key: 'saved' })
          setSaving(false)
          setTimeout(() => void load(), 700)
          setTimeout(() => void load(), 1800)
        } catch (e) {
          setSaving(false)
          setMsg({ kind: 'err', key: 'saveFailed', detail: String(e && e.message ? e.message : e) })
        }
      }

      if (loading && !snap) {
        return h('div', { className: 'sb-wrap' },
          h('style', null, CSS),
          h('div', { className: 'sb-head' },
            h('div', { className: 'sb-headIcon' }, h(HeaderIcon)),
            h('div', { className: 'sb-headText' },
              h('div', { className: 'sb-title' }, tr('title')),
              h('p', { className: 'sb-desc' }, tr('desc')),
            ),
          ),
          h('div', { className: 'sb-card' }, h('div', { className: 'sb-empty' }, tr('loading'))),
        )
      }

      if (!snap && loadErr) {
        return h('div', { className: 'sb-wrap' },
          h('style', null, CSS),
          h('div', { className: 'sb-head' },
            h('div', { className: 'sb-headIcon' }, h(HeaderIcon)),
            h('div', { className: 'sb-headText' },
              h('div', { className: 'sb-title' }, tr('title')),
              h('p', { className: 'sb-desc' }, tr('desc')),
            ),
          ),
          h('div', { className: 'sb-card' },
            h('div', { className: 'sb-notice' }, tr('loadFailed') + ' ' + loadErr),
            h('div', { className: 'sb-actions' }, h('button', { type: 'button', className: 'sb-btn', onClick: () => { setLoading(true); void load() } }, tr('retry'))),
          ),
        )
      }

      const editable = Boolean(snap && snap.editable)
      const monitored = snap && Array.isArray(snap.monitored) ? snap.monitored : []
      const recent = snap && Array.isArray(snap.recent) ? snap.recent : []
      const config = snap ? snap.config : null
      const effectiveDraft = draft || pickDraft(config)
      const msgText = msg ? (tr(msg.key) + (msg.detail ? ' ' + msg.detail : '')) : ''

      const status = []
      for (const st of monitored) {
        const genText = tr('gen').replace('{n}', String((st.generation || 0) + 1))
        const phaseText = st.phase === 'draining' ? tr('phaseDraining') : tr('phaseActive')
        const tokenLimit = config && typeof config.maxTotalTokens === 'number' ? config.maxTotalTokens : 0
        const stepLimit = config && typeof config.maxSteps === 'number' ? config.maxSteps : 0
        const durLimit = config && typeof config.maxDurationMinutes === 'number' ? config.maxDurationMinutes : 0
        const tokValue = fmtTokens(st.tokens)
        const stepValue = String(st.steps || 0)
        const durValue = fmtDuration(st.activeMs)
        status.push(h('div', { className: 'sb-mon', key: st.id || (st.name + ':' + st.generation) },
          h('div', { className: 'sb-monHead' },
            h('span', { className: 'sb-monName' }, st.name || (st.id ? String(st.id).slice(0, 8) : 'subagent')),
            h('span', { className: 'sb-badge' }, genText),
            h('span', { className: 'sb-badge' + (st.phase === 'draining' ? ' drain' : '') }, phaseText),
          ),
          h('div', { className: 'sb-metrics' },
            meter(st.tokens, tokenLimit, tr('token') + ' · ' + tokValue + (tokenLimit > 0 ? ' / ' + fmtTokens(tokenLimit) : '')) ||
              h('div', { className: 'sb-metric' },
                h('span', { className: 'sb-metricLabel' }, tr('token')),
                h('span', { className: 'sb-metricValue' }, tokValue),
              ),
            meter(st.steps, stepLimit, tr('steps') + ' · ' + stepValue + (stepLimit > 0 ? ' / ' + stepLimit : '')) ||
              h('div', { className: 'sb-metric' },
                h('span', { className: 'sb-metricLabel' }, tr('steps')),
                h('span', { className: 'sb-metricValue' }, stepValue),
              ),
            meter(st.activeMs, durLimit > 0 ? durLimit * 60000 : 0, tr('active') + ' · ' + durValue + (durLimit > 0 ? ' / ' + durLimit + ' min' : '')) ||
              h('div', { className: 'sb-metric' },
                h('span', { className: 'sb-metricLabel' }, tr('active')),
                h('span', { className: 'sb-metricValue' }, durValue),
              ),
          ),
          st.phase === 'draining' && st.drainReason
            ? h('div', { className: 'sb-rowHint' }, '· ' + String(st.drainReason))
            : null,
        ))
      }

      const recentRows = recent.slice().reverse().map((r, i) =>
        h('div', { className: 'sb-recentLine', key: String(r.time) + ':' + i },
          h('span', { className: 'sb-recentTime' }, clockTime(r.time)),
          h('span', { className: 'sb-recentMsg' + (r.level === 'warn' ? ' warn' : '') }, r.message),
        ))

      return h('div', { className: 'sb-wrap' },
        h('style', null, CSS),
        h('div', { className: 'sb-head' },
          h('div', { className: 'sb-headIcon' }, h(HeaderIcon)),
          h('div', { className: 'sb-headText' },
            h('div', { className: 'sb-title' }, tr('title')),
            h('p', { className: 'sb-desc' }, tr('desc')),
          ),
        ),
        h('div', { className: 'sb-sec' }, tr('sectionConfig')),
        editable ? null : h('div', { className: 'sb-card' }, h('div', { className: 'sb-notice' }, tr('notEditable'))),
        h('div', { className: 'sb-card' },
          h('div', { className: 'sb-row' },
            h('div', { className: 'sb-rowText' },
              h('div', { className: 'sb-rowLabel' }, tr('enabled')),
              h('div', { className: 'sb-rowHint' }, tr('enabledHint')),
            ),
            h('button', {
              type: 'button', role: 'switch', 'aria-checked': effectiveDraft.enabled ? 'true' : 'false',
              'aria-label': tr('enabled'), className: 'sb-switch' + (effectiveDraft.enabled ? ' on' : ''),
              disabled: !editable || saving,
              onClick: () => patchDraft({ enabled: !effectiveDraft.enabled }),
            }, h('span', { className: 'sb-knob' })),
          ),
          FIELDS.map((f) => h('div', { className: 'sb-row', key: f.key },
            h('div', { className: 'sb-rowText' },
              h('div', { className: 'sb-rowLabel' }, tr(f.labelKey)),
              h('div', { className: 'sb-rowHint' }, tr(f.hintKey)),
            ),
            h('div', { className: 'sb-control' },
              h('input', {
                className: 'sb-input', type: 'number', min: f.min, max: f.max, step: f.step,
                value: effectiveDraft[f.key] === undefined || effectiveDraft[f.key] === null ? '' : String(effectiveDraft[f.key]),
                disabled: !editable || saving, 'aria-label': tr(f.labelKey),
                onChange: (e) => {
                  const raw = e.target.value
                  patchDraft({ [f.key]: raw === '' ? '' : Number(raw) })
                },
              }),
              f.unitKey ? h('span', { className: 'sb-unit' }, tr(f.unitKey)) : null,
            ),
          )),
          h('div', { className: 'sb-actions' },
            h('button', {
              type: 'button', className: 'sb-btn sb-btnPrimary', disabled: !editable || saving || (!dirty && !pending),
              onClick: () => void save(),
            }, saving ? tr('saving') : tr('save')),
            h('button', {
              type: 'button', className: 'sb-btn', disabled: !editable || saving,
              onClick: () => resetDraft(),
            }, tr('reset')),
            dirty ? h('span', { className: 'sb-msg' }, tr('dirty')) : null,
            msg ? h('span', { className: 'sb-msg' + (msg.kind === 'err' ? ' err' : msg.kind === 'ok' ? ' ok' : '') }, msgText) : null,
          ),
        ),
        loadErr && snap ? h('div', { className: 'sb-card' }, h('div', { className: 'sb-notice' }, tr('loadFailed') + ' ' + loadErr)) : null,
        h('div', { className: 'sb-sec' }, tr('monitored'), h('span', { className: 'sb-secHint' }, '· ' + tr('monitoredHint'))),
        h('div', { className: 'sb-card' },
          status.length > 0 ? status : h('div', { className: 'sb-empty' }, tr('monitoredEmpty')),
        ),
        h('div', { className: 'sb-sec' }, tr('recent')),
        h('div', { className: 'sb-card' },
          recentRows.length > 0 ? h('div', { className: 'sb-recent' }, recentRows) : h('div', { className: 'sb-empty' }, tr('noRecent')),
        ),
        config && config.logFile ? h('div', { className: 'sb-note' }, tr('logFile') + ': ' + config.logFile) : null,
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        try {
          if (!ctx.slots || typeof ctx.slots.inject !== 'function') return
          let tBase = null
          try {
            if (ctx.locale && typeof ctx.locale.register === 'function') {
              ctx.effect(() => ctx.locale.register(NS, DICT), 'dsh-subagent-budget: locale')
            }
            if (ctx.locale && typeof ctx.locale.bind === 'function') tBase = ctx.locale.bind(NS)
          } catch (e) {
            try { console.warn('[subagent-budget] locale setup failed', e) } catch (e2) {}
          }
          const t = (key) => {
            try {
              if (typeof tBase === 'function') {
                const s = tBase(key)
                if (typeof s === 'string' && s !== '') return s
              }
            } catch (e) {
              // 回退到内置中文文案。
            }
            return DICT.zh[key] || key
          }
          const label = () => {
            try {
              const s = t('nav')
              if (typeof s === 'string' && s !== '') return s
            } catch (e) {
              // 忽略。
            }
            return DICT.zh.nav
          }
          const View = (ownerProps) => h(SubagentBudgetSettings, { ...ownerProps, t })
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'subagent-budget',
            order: 46,
            label,
            locale: NS,
          }, View))
        } catch (e) {
          try { console.error('[subagent-budget] settings page registration failed', e) } catch (e2) {}
        }
      },
    }
  },
})
