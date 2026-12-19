/**
 * dsh-subagent-budget — 子代理预算守卫与自动接力。
 *
 * 监听 DSH 的子代理生命周期与会话事件，为每个本地子代理累计：
 *   - 计费 token：每次 assistant/message 的 usage（input + output + cacheRead + cacheWrite，
 *     或适配器给出的 totalTokens）；
 *   - 步数：assistant/message 的次数；
 *   - 活跃时长：子代理 running 的累计墙钟时间（空闲等待不计）。
 *
 * 任一项达到配置的上限时，通过子代理树根（通常是 lead）向该子代理发送收尾指令。
 * 子代理结束本次运行后：
 *   - 最终回复含 TASK_COMPLETE → 不接力；
 *   - 否则用最后一条助手消息作为交接摘要，以相同的 provider、label、cwd、预设与模型路由
 *     启动一个继任子代理（generation + 1），直到 maxRotations 用尽。
 *
 * 只使用 DSH 0.3.0-rc.4 已公开的 Cordis 服务与事件，没有第三方依赖。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'subagent-budget'
export const inject = ['subagents', 'agents', 'sessions']

const DEFAULTS = Object.freeze({
  enabled: true,
  maxDurationMinutes: 60,
  maxTotalTokens: 0,
  maxSteps: 0,
  graceSeconds: 120,
  maxRotations: 5,
  tickSeconds: 15,
  maxHandoffChars: 8000,
  logFile: null,
})

function finiteNumber(value, fallback) {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : fallback
}

function nonNegative(value, fallback) {
  const n = finiteNumber(value, fallback)
  return n < 0 ? 0 : n
}

function normConfig(raw) {
  const c = { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) }
  return {
    enabled: c.enabled !== false,
    maxDurationMinutes: nonNegative(c.maxDurationMinutes, DEFAULTS.maxDurationMinutes),
    maxTotalTokens: Math.floor(nonNegative(c.maxTotalTokens, DEFAULTS.maxTotalTokens)),
    maxSteps: Math.floor(nonNegative(c.maxSteps, DEFAULTS.maxSteps)),
    graceSeconds: Math.max(5, nonNegative(c.graceSeconds, DEFAULTS.graceSeconds)),
    maxRotations: Math.floor(nonNegative(c.maxRotations, DEFAULTS.maxRotations)),
    tickSeconds: Math.max(1, nonNegative(c.tickSeconds, DEFAULTS.tickSeconds)),
    maxHandoffChars: Math.max(500, Math.floor(nonNegative(c.maxHandoffChars, DEFAULTS.maxHandoffChars))),
    logFile: c.logFile,
  }
}

function defaultLogFile() {
  try {
    const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
    return path.join(home, 'plugins-data', 'dsh-subagent-budget', 'events.log')
  } catch {
    return ''
  }
}

function num(value) {
  return Number.isFinite(value) && value > 0 ? value : 0
}

function errText(error) {
  if (error && typeof error === 'object' && typeof error.message === 'string') return error.message
  return String(error)
}

function formatCount(n) {
  const v = Number(n)
  if (!Number.isFinite(v)) return '?'
  return v >= 1_000_000 ? `${(v / 1_000_000).toFixed(2)}M` : v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(Math.round(v))
}

function textFromBlocks(blocks) {
  if (typeof blocks === 'string') return blocks
  if (!Array.isArray(blocks)) return ''
  return blocks
    .map((b) => {
      if (typeof b === 'string') return b
      if (b && b.type === 'text' && typeof b.text === 'string') return b.text
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

function stripRelayPrefix(text) {
  // 子代理收到的用户消息带 "Agent <name> sent a message: " 前缀，保存原始任务时去掉它。
  return text.replace(/^Agent [^\n]{1,160}? sent a message:\s*/i, '')
}

function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms)
  return new AbortController().signal
}

/** 设置页读取状态的同源 HTTP 路径（由 DSH webServer 注册，默认要求已认证 peer）。 */
export const STATUS_PATH = '/__dsh-subagent-budget/status'
export const CONFIG_PATH = '/__dsh-subagent-budget/config'

const NUMBER_FIELDS = Object.freeze({
  maxDurationMinutes: { min: 0, max: 1_000_000, integer: false },
  maxTotalTokens: { min: 0, max: 10_000_000_000_000, integer: true },
  maxSteps: { min: 0, max: 10_000_000, integer: true },
  graceSeconds: { min: 5, max: 86_400, integer: true },
  maxRotations: { min: 0, max: 10_000, integer: true },
  tickSeconds: { min: 1, max: 86_400, integer: false },
  maxHandoffChars: { min: 500, max: 1_000_000, integer: true },
})

/**
 * 校验并归一设置页提交的配置补丁。
 * @param {unknown} patch - 只含可编辑字段的对象。
 * @returns {{ok: true, value: object} | {ok: false, error: string}}
 */
export function validateConfigPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, error: 'body must be a JSON object' }
  const value = {}
  for (const key of Object.keys(patch)) {
    if (key !== 'enabled' && !Object.prototype.hasOwnProperty.call(NUMBER_FIELDS, key)) {
      return { ok: false, error: `unknown field: ${key}` }
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'enabled')) {
    if (typeof patch.enabled !== 'boolean') return { ok: false, error: 'enabled must be a boolean' }
    value.enabled = patch.enabled
  }
  for (const [key, rule] of Object.entries(NUMBER_FIELDS)) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue
    const raw = patch[key]
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return { ok: false, error: `${key} must be a finite number` }
    if (rule.integer && !Number.isInteger(raw)) return { ok: false, error: `${key} must be an integer` }
    if (raw < rule.min || raw > rule.max) return { ok: false, error: `${key} must be between ${rule.min} and ${rule.max}` }
    value[key] = raw
  }
  if (Object.keys(value).length === 0) return { ok: false, error: 'no editable field supplied' }
  return { ok: true, value }
}

export function apply(ctx, rawConfig) {
  const cfg = normConfig(rawConfig)

  const logFile = cfg.logFile === null || cfg.logFile === undefined
    ? defaultLogFile()
    : String(cfg.logFile)
  let loggedFile = false
  const recent = []
  const MAX_RECENT = 40

  function log(level, message) {
    const line = `${new Date().toISOString()} [${level}] ${message}`
    recent.push({ time: Date.now(), level, message })
    if (recent.length > MAX_RECENT) recent.shift()
    if (logFile) {
      try {
        fs.mkdirSync(path.dirname(logFile), { recursive: true })
        fs.appendFileSync(logFile, line + '\n')
        loggedFile = true
      } catch {
        // 日志写失败不影响主流程。
      }
    }
    try {
      if (level === 'warn') ctx.logger?.warn?.(`[subagent-budget] ${message}`)
      else ctx.logger?.info?.(`[subagent-budget] ${message}`)
    } catch {
      // 忽略 logger 异常。
    }
  }

  /** 正在被预算守卫监控的子代理。key = 子代理 Session id。 */
  const states = new Map()
  /** 已退休（被接力替换或 TASK_COMPLETE）的子代理，不再被监控。 */
  const retired = new Set()
  /** workflow agent() 启动的调用方交付子代理：不属于自动接力目标。 */
  const excluded = new Set()

  let disposed = false
  let tickTimer = null

  function newState(info, child, now) {
    const hdr = child?.session?.header || {}
    let name = ''
    let rootId = null
    try {
      const names = ctx.subagents.namesOf(child)
      if (names && typeof names.self === 'string') name = names.self
    } catch {
      // 根不可用时仍继续，后续用 fallback。
    }
    try {
      const root = ctx.subagents.rootOf(child)
      if (root && typeof root.id === 'string') rootId = root.id
    } catch {
      // 同上。
    }
    return {
      id: info.id,
      parentId: info.parentSessionId,
      provider: typeof info.provider === 'string' && info.provider ? info.provider : 'spawn',
      label: '',
      name,
      chainName: (name ? String(name).split('/').filter(Boolean).pop() : '') || 'worker',
      rootId,
      cwd: typeof hdr.cwd === 'string' ? hdr.cwd : undefined,
      agentPreset: typeof hdr.agentPreset === 'string' ? hdr.agentPreset : undefined,
      task: null,
      route: null,
      lastSeq: -1,
      tokens: 0,
      steps: 0,
      activeMs: 0,
      runStartedAt: child?.status === 'running' ? now : null,
      runId: null,
      phase: 'active',
      generation: 0,
      drainReason: '',
      graceTimer: null,
      queue: Promise.resolve(),
      bootstrapped: false,
    }
  }

  function enqueue(st, task) {
    st.queue = st.queue
      .then(() => (disposed ? undefined : task()))
      .catch((error) => log('warn', `queue task failed (${st.id}): ${errText(error)}`))
    return st.queue
  }

  function applyEvent(st, event) {
    if (!event || typeof event.type !== 'string') return
    const seq = event.seq
    if (typeof seq === 'number') {
      if (seq <= st.lastSeq) return
      st.lastSeq = seq
    }
    const data = event.data && typeof event.data === 'object' ? event.data : {}
    switch (event.type) {
      case 'assistant/message': {
        st.steps += 1
        const usage = data.usage
        if (usage && typeof usage === 'object') {
          let tokens = 0
          if (Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0) {
            tokens = usage.totalTokens
          } else {
            tokens = num(usage.inputTokens) + num(usage.outputTokens)
              + num(usage.cacheReadTokens) + num(usage.cacheWriteTokens)
          }
          st.tokens += tokens
        }
        break
      }
      case 'request/header': {
        const conf = data.header && data.header.config
        if (conf && typeof conf.provider === 'string' && typeof conf.model === 'string') {
          st.route = {
            provider: conf.provider,
            model: conf.model,
            ...(typeof conf.reasoningEffort === 'string' ? { reasoningEffort: conf.reasoningEffort } : {}),
            ...(Number.isFinite(conf.maxTokens) && conf.maxTokens > 0 ? { maxTokens: conf.maxTokens } : {}),
          }
        }
        break
      }
      case 'model/selection': {
        if (!st.route && typeof data.provider === 'string' && typeof data.model === 'string') {
          st.route = {
            provider: data.provider,
            model: data.model,
            ...(typeof data.reasoningEffort === 'string' ? { reasoningEffort: data.reasoningEffort } : {}),
          }
        }
        break
      }
      case 'subagent/descriptor': {
        if (typeof data.provider === 'string' && data.provider) st.provider = data.provider
        if (typeof data.label === 'string') st.label = data.label
        break
      }
      case 'user/message': {
        if (st.task === null && data.source && data.source.kind === 'agent-message' && data.source.form === 'relay') {
          const text = textFromBlocks(data.content)
          if (text) st.task = stripRelayPrefix(text)
        }
        break
      }
      default:
        break
    }
  }

  async function bootstrap(st, child) {
    try {
      const session = child?.session
      if (!session) return
      const hdr = session.header || {}
      if (typeof hdr.origin === 'string' && hdr.origin !== 'subagent') return
      if (typeof hdr.cwd === 'string') st.cwd = hdr.cwd
      if (typeof hdr.agentPreset === 'string') st.agentPreset = hdr.agentPreset
      const from = Number.isFinite(session.inheritedEventCount) ? session.inheritedEventCount : 0
      let events = []
      try {
        events = await session.readEvents(from)
      } catch (error) {
        log('warn', `readEvents failed (${st.id}): ${errText(error)}`)
      }
      if (Array.isArray(events)) {
        for (const ev of events) applyEvent(st, ev)
      }
      st.bootstrapped = true
      if (!st.label) st.label = 'worker'
      await evaluate(st)
    } catch (error) {
      log('warn', `bootstrap failed (${st.id}): ${errText(error)}`)
    }
  }

  function activeMsNow(st) {
    return st.activeMs + (st.runStartedAt ? Math.max(0, Date.now() - st.runStartedAt) : 0)
  }

  function budgetReasons(st) {
    const reasons = []
    if (cfg.maxTotalTokens > 0 && st.tokens >= cfg.maxTotalTokens) {
      reasons.push(`tokens ${formatCount(st.tokens)} / ${formatCount(cfg.maxTotalTokens)}`)
    }
    if (cfg.maxSteps > 0 && st.steps >= cfg.maxSteps) {
      reasons.push(`steps ${st.steps} / ${cfg.maxSteps}`)
    }
    if (cfg.maxDurationMinutes > 0) {
      const elapsed = activeMsNow(st)
      if (elapsed >= cfg.maxDurationMinutes * 60_000) {
        reasons.push(`active ${(elapsed / 60_000).toFixed(1)}min / ${cfg.maxDurationMinutes}min`)
      }
    }
    return reasons
  }

  async function evaluate(st) {
    if (disposed || st.phase !== 'active') return
    if (retired.has(st.id) || excluded.has(st.id)) return
    if (!st.runStartedAt) return
    const child = ctx.agents.get(st.id)
    if (!child) return
    if (child.status !== 'running') return
    const reasons = budgetReasons(st)
    if (reasons.length === 0) return
    await beginDrain(st, reasons.join('; '))
  }

  function pickSender(st) {
    for (const id of [st.rootId, st.parentId]) {
      if (!id) continue
      try {
        const agent = ctx.agents.get(id)
        if (agent) return agent
      } catch {
        // 继续尝试下一个候选。
      }
    }
    return null
  }

  function drainPrompt(st, reason) {
    return [
      '[DSH subagent budget · 收尾与交接]',
      `你所在的子代理会话已达到预算上限（${reason}）。现在进入收尾交接流程：`,
      '1. 不要再开始新任务；如果正在做手头任务，把它做到一个可交付的停顿点。',
      '2. 在本次回复中写一份给下一位继任子代理的交接摘要，使用如下格式：',
      'HANDOFF',
      '目标：…',
      '已完成：…',
      '未完成：…',
      '下一步：…',
      '关键文件/数据：…',
      '风险/注意：…',
      'HANDOFF',
      '3. 写完摘要后结束本次回复，不要再调用工具。系统会自动启动继任子代理接替你的工作。',
      '4. 只有当你确认原始任务已经全部完成时，才改为只回复一行：TASK_COMPLETE',
    ].join('\n')
  }

  async function beginDrain(st, reason) {
    if (disposed || st.phase !== 'active') return
    st.phase = 'draining'
    st.drainReason = reason
    log(
      'info',
      `budget reached: child=${st.id} name=${st.name || '?'} parent=${st.parentId} gen=${st.generation} `
      + `reason=[${reason}] tokens=${st.tokens} steps=${st.steps} activeMs=${Math.round(activeMsNow(st))}`,
    )
    const sender = pickSender(st)
    const liveChild = ctx.agents.get(st.id)
    // 只向仍在 running 的子代理发送 steer。若它在评估后已经空闲，sendMessage 会
    // 唤醒它开一个新 turn；这时不唤醒，直接等它的 subagent/end 来做接力。
    if (sender && liveChild && liveChild.status === 'running') {
      try {
        await ctx.subagents.sendMessage(sender, st.id, [{ type: 'text', text: drainPrompt(st, reason) }], {
          signal: timeoutSignal(30_000),
        })
      } catch (error) {
        log('warn', `failed to send wrap-up message to ${st.id}: ${errText(error)}`)
      }
    } else if (!sender) {
      log('warn', `no live sender (root/parent) for ${st.id}; will wait ${cfg.graceSeconds}s then interrupt`)
    }
    if (st.graceTimer) clearTimeout(st.graceTimer)
    st.graceTimer = setTimeout(() => {
      if (!disposed) void enqueue(st, () => forceInterrupt(st))
    }, cfg.graceSeconds * 1000)
    try {
      st.graceTimer.unref?.()
    } catch {
      // 忽略。
    }
  }

  async function forceInterrupt(st) {
    if (disposed || st.phase !== 'draining') return
    const child = ctx.agents.get(st.id)
    if (!child || child.status !== 'running') return
    try {
      ctx.subagents.interrupt(st.id, { kind: 'user' })
      log('warn', `grace ${cfg.graceSeconds}s expired; interrupted child=${st.id}`)
    } catch (error) {
      log('warn', `interrupt failed for ${st.id}: ${errText(error)}`)
    }
  }

  function successorName(st, attempt) {
    let seg = String(st.chainName || 'worker').split('/').filter(Boolean).pop() || 'worker'
    seg = seg.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20)
    if (!seg || !/^[a-z]/.test(seg)) seg = `w${seg}`.slice(0, 20) || 'worker'
    let base = `${seg}-r${st.generation + 1}`
    if (attempt > 0) {
      const rand = Math.random().toString(36).slice(2, 6)
      base = `${base.slice(0, 26)}-${rand}`
    }
    return base.slice(0, 32)
  }

  function cleanRoute(route) {
    if (!route || typeof route.provider !== 'string' || typeof route.model !== 'string') return null
    return {
      provider: route.provider,
      model: route.model,
      ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
      ...(Number.isFinite(route.maxTokens) && route.maxTokens > 0 ? { maxTokens: route.maxTokens } : {}),
    }
  }

  function successorPrompt(st, handoffText, info) {
    let handoff = String(handoffText || '').trim()
    if (handoff.length > cfg.maxHandoffChars) {
      handoff = handoff.slice(0, cfg.maxHandoffChars) + '\n…（交接摘要过长，已截断）'
    }
    if (!handoff) {
      handoff = `(上一位子代理在收尾时没有留下文字交接；结束原因=${info.stopReason || 'unknown'}。请先核对工作区现状，再继续原始任务。)`
    }
    const task = st.task && st.task.trim() ? st.task.trim() : '(未捕获到原始任务文本；请以交接摘要中的目标为准继续。)'
    return [
      '[DSH subagent budget · 自动接力继任者]',
      `你正在接替上一位子代理（会话 ${st.id}，第 ${st.generation + 1} 代）继续一项长期任务。`,
      `上一位子代理因达到预算被要求收尾（${st.drainReason || 'budget'}，结束原因=${info.stopReason || 'unknown'}），以下是它留下的交接摘要：`,
      '<<<HANDOFF',
      handoff,
      'HANDOFF>>>',
      '',
      '原始任务（必须继续遵守）：',
      '<<<TASK',
      task,
      'TASK>>>',
      '',
      '接力要求：',
      '- 你拥有全新的上下文窗口；请结合上面的交接摘要与原始任务继续，不要重复已经完成的工作。',
      '- 上一位子代理的工具调用细节不一定仍在上下文中；需要时先核对文件和工作区现状。',
      '- 如果原始任务属于动态队列/worker 流程，请继续遵守原流程中的 claim/完成规则。',
      '- 如果你确认所有任务已经全部完成，请只回复一行：TASK_COMPLETE',
    ].join('\n')
  }

  function retire(st) {
    if (st.graceTimer) {
      clearTimeout(st.graceTimer)
      st.graceTimer = null
    }
    states.delete(st.id)
    retired.add(st.id)
  }

  async function completeHandoff(st, info) {
    if (disposed) return
    const finalText = textFromBlocks(info.lastAssistantMessage)
    const completed = /\bTASK_COMPLETE\b/.test(finalText)
    log(
      'info',
      `subagent ended after drain: child=${st.id} stop=${info.stopReason || '?'} gen=${st.generation} `
      + `completeMarker=${completed} tokens=${st.tokens} steps=${st.steps} activeMs=${Math.round(st.activeMs)}`,
    )
    if (completed) {
      log('info', `TASK_COMPLETE reported; no successor for ${st.id}`)
      retire(st)
      return
    }
    if (cfg.maxRotations <= 0 || st.generation >= cfg.maxRotations) {
      log('warn', `rotation ceiling reached (gen=${st.generation}, maxRotations=${cfg.maxRotations}); no successor for ${st.id}`)
      retire(st)
      return
    }
    const parent = ctx.agents.get(st.parentId)
    if (!parent) {
      log('warn', `direct parent ${st.parentId} is not live; cannot start successor for ${st.id}`)
      retire(st)
      return
    }
    let provider = null
    try {
      provider = ctx.subagents.getProvider(st.provider)
    } catch {
      provider = null
    }
    if (!provider) {
      log('warn', `subagent provider ${JSON.stringify(st.provider)} is not registered; cannot start successor for ${st.id}`)
      retire(st)
      return
    }
    const prompt = successorPrompt(st, finalText, info)
    const route = cleanRoute(st.route)
    let activation = null
    let lastError = null
    for (let attempt = 0; attempt < 3 && !activation; attempt++) {
      const spec = {
        provider: st.provider,
        label: st.label || 'worker',
        name: successorName(st, attempt),
        prompt: [{ type: 'text', text: prompt }],
        parent,
        signal: new AbortController().signal,
        delivery: 'parent',
      }
      if (st.cwd) spec.cwd = st.cwd
      if (st.agentPreset && provider.capabilities && provider.capabilities.agentPreset) {
        spec.agentPreset = st.agentPreset
      }
      if (route && provider.capabilities && provider.capabilities.agentOptions) {
        spec.agentOptions = route
      }
      try {
        activation = await ctx.subagents.startActivation(spec)
      } catch (error) {
        lastError = error
        log('warn', `startActivation attempt ${attempt + 1} failed for successor of ${st.id}: ${errText(error)}`)
      }
    }
    if (!activation) {
      log('warn', `failed to start successor for ${st.id}: ${errText(lastError)}`)
      retire(st)
      return
    }
    const successor = states.get(activation.childId)
    if (successor) {
      successor.generation = st.generation + 1
      successor.task = st.task
      successor.rootId = successor.rootId || st.rootId
      successor.chainName = st.chainName || successor.chainName
      if (st.label) successor.label = st.label
    }
    log(
      'info',
      `handoff started: ${st.id} -> ${activation.childId} (${activation.name || ''}) `
      + `generation=${st.generation + 1} provider=${st.provider}`,
    )
    retire(st)
  }

  function onStart(info) {
    try {
      if (disposed || !info || info.local !== true) return
      if (retired.has(info.id) || excluded.has(info.id)) return
      const child = ctx.agents.get(info.id)
      if (!child) return
      const hdr = child.session?.header
      if (hdr && typeof hdr.origin === 'string' && hdr.origin !== 'subagent') return
      const now = Date.now()
      let st = states.get(info.id)
      if (!st) {
        st = newState(info, child, now)
        if (typeof info.runId === 'string') st.runId = info.runId
        states.set(info.id, st)
        st.queue = bootstrap(st, child).catch((error) => log('warn', `bootstrap queue failed (${st.id}): ${errText(error)}`))
      } else {
        if (typeof info.runId === 'string') st.runId = info.runId
        if (!st.runStartedAt) st.runStartedAt = now
        void enqueue(st, () => evaluate(st))
      }
    } catch (error) {
      log('warn', `onStart failed: ${errText(error)}`)
    }
  }

  function onStatus(payload) {
    try {
      if (disposed || !payload || !payload.agent) return
      const st = states.get(payload.agent.id)
      if (!st) return
      const now = Date.now()
      if (payload.status === 'running') {
        if (!st.runStartedAt) st.runStartedAt = now
        void enqueue(st, () => evaluate(st))
      } else if (payload.status === 'idle' && st.runStartedAt) {
        st.activeMs += Math.max(0, now - st.runStartedAt)
        st.runStartedAt = null
      }
    } catch (error) {
      log('warn', `onStatus failed: ${errText(error)}`)
    }
  }

  function onSessionEvent(session, event) {
    try {
      if (disposed || !session || !event) return
      const st = states.get(session.id)
      if (!st || st.phase === 'done') return
      void enqueue(st, async () => {
        if (st.phase === 'done' || retired.has(st.id) || excluded.has(st.id)) return
        applyEvent(st, event)
        if (st.phase === 'active') await evaluate(st)
      })
    } catch (error) {
      log('warn', `onSessionEvent failed: ${errText(error)}`)
    }
  }

  function onEnd(info) {
    try {
      if (disposed || !info || info.local !== true) return
      const st = states.get(info.id)
      if (!st || retired.has(info.id) || excluded.has(info.id)) return
      void enqueue(st, async () => {
        if (typeof info.runId === 'string' && st.runId && info.runId !== st.runId) {
          log('info', `ignoring stale subagent/end for ${st.id}: end=${info.runId} current=${st.runId}`)
          return
        }
        const now = Date.now()
        if (st.runStartedAt) {
          st.activeMs += Math.max(0, now - st.runStartedAt)
          st.runStartedAt = null
        }
        if (st.graceTimer) {
          clearTimeout(st.graceTimer)
          st.graceTimer = null
        }
        if (st.phase === 'draining') {
          await completeHandoff(st, info)
        } else {
          log(
            'info',
            `subagent ended without needing rotation: child=${st.id} tokens=${st.tokens} steps=${st.steps} `
            + `activeMs=${Math.round(st.activeMs)}`,
          )
          states.delete(st.id)
        }
      })
    } catch (error) {
      log('warn', `onEnd failed: ${errText(error)}`)
    }
  }

  function onWorkflowAgentStart(_info, agent) {
    try {
      const id = agent && agent.childId
      if (typeof id !== 'string' || !id) return
      excluded.add(id)
      const st = states.get(id)
      if (st) {
        if (st.graceTimer) clearTimeout(st.graceTimer)
        states.delete(id)
        log('info', `workflow agent ${id} excluded from budget guard`)
      }
    } catch {
      // 忽略。
    }
  }

  function tick() {
    if (disposed) return
    for (const st of [...states.values()]) {
      if (st.phase === 'active' && st.runStartedAt) void enqueue(st, () => evaluate(st))
    }
  }

  function adoptExisting() {
    try {
      for (const agent of ctx.agents.list()) {
        const hdr = agent?.session?.header
        if (!hdr || hdr.origin !== 'subagent') continue
        if (excluded.has(agent.id) || retired.has(agent.id)) continue
        onStart({
          id: agent.id,
          parentSessionId: typeof hdr.parentSession === 'string' ? hdr.parentSession : '',
          provider: 'spawn',
          local: true,
        })
      }
    } catch (error) {
      log('warn', `adoptExisting failed: ${errText(error)}`)
    }
  }

  function publicSnapshot() {
    let editable = false
    try {
      const editor = ctx.get('configEditor')
      editable = Boolean(editor && typeof editor.edit === 'function' && ctx.fiber && ctx.fiber.entry)
    } catch {
      editable = false
    }
    return {
      ok: true,
      now: Date.now(),
      editable,
      config: {
        enabled: cfg.enabled,
        maxDurationMinutes: cfg.maxDurationMinutes,
        maxTotalTokens: cfg.maxTotalTokens,
        maxSteps: cfg.maxSteps,
        graceSeconds: cfg.graceSeconds,
        maxRotations: cfg.maxRotations,
        tickSeconds: cfg.tickSeconds,
        maxHandoffChars: cfg.maxHandoffChars,
        logFile,
      },
      monitored: [...states.values()].map((st) => ({
        id: st.id,
        name: st.name || st.chainName || '',
        generation: st.generation,
        parentId: st.parentId,
        phase: st.phase,
        tokens: Math.round(st.tokens),
        steps: st.steps,
        activeMs: Math.round(activeMsNow(st)),
        drainReason: st.drainReason || '',
      })),
      recent: recent.slice(-12),
    }
  }

  function sendJson(res, status, payload) {
    try {
      const body = JSON.stringify(payload)
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(body),
      })
      res.end(body)
    } catch {
      // 连接已断开时忽略。
    }
  }

  function readRequestBody(req, limit) {
    return new Promise((resolve, reject) => {
      let size = 0
      const chunks = []
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > limit) {
          reject(new Error('request body too large'))
          try {
            req.destroy?.()
          } catch {
            // 忽略。
          }
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      req.on('error', reject)
    })
  }

  function handleStatus(req, res) {
    try {
      if (req.method !== 'GET') {
        res.writeHead(405, { allow: 'GET' })
        res.end()
        return
      }
      sendJson(res, 200, publicSnapshot())
    } catch (error) {
      sendJson(res, 500, { ok: false, error: errText(error) })
    }
  }

  async function handleConfig(req, res) {
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' })
      res.end()
      return
    }
    try {
      const raw = await readRequestBody(req, 16 * 1024)
      let body
      try {
        body = JSON.parse(raw)
      } catch {
        sendJson(res, 400, { ok: false, error: 'invalid-json' })
        return
      }
      const patch = body && typeof body === 'object' && body.config && typeof body.config === 'object' ? body.config : body
      const checked = validateConfigPatch(patch)
      if (!checked.ok) {
        sendJson(res, 400, { ok: false, error: checked.error })
        return
      }
      let editor
      try {
        editor = ctx.get('configEditor')
      } catch {
        editor = undefined
      }
      const entry = ctx.fiber && ctx.fiber.entry
      if (!editor || typeof editor.edit !== 'function' || !entry) {
        sendJson(res, 501, { ok: false, error: 'config editor unavailable in this profile' })
        return
      }
      let next
      try {
        const result = await editor.edit(entry, (current) => ({
          ...(current && typeof current === 'object' ? current : {}),
          ...checked.value,
        }))
        next = result && typeof result === 'object' ? result : { ...cfg, ...checked.value }
      } catch (error) {
        sendJson(res, 409, { ok: false, error: 'save failed', detail: errText(error) })
        return
      }
      log('info', `config updated from settings UI: ${JSON.stringify(checked.value)}`)
      sendJson(res, 200, { ok: true, config: normConfig(next), restarting: true })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: errText(error) })
    }
  }

  function installHttpRoutes() {
    if (typeof ctx.inject !== 'function') return
    try {
      ctx.inject(['webServer'], (webCtx) => {
        try {
          const ws = webCtx.webServer
          if (!ws || typeof ws.register !== 'function') return
          webCtx.effect(() => {
            const offStatus = ws.register({ kind: 'exact', path: STATUS_PATH, auth: 'required', handler: handleStatus })
            const offConfig = ws.register({ kind: 'exact', path: CONFIG_PATH, auth: 'required', handler: handleConfig })
            log('info', `http routes registered: ${STATUS_PATH}, ${CONFIG_PATH}`)
            return () => {
              for (const off of [offStatus, offConfig]) {
                try {
                  if (typeof off === 'function') off()
                } catch {
                  // 忽略。
                }
              }
            }
          }, 'dsh-subagent-budget: http routes')
        } catch (error) {
          log('warn', `http route setup failed: ${errText(error)}`)
        }
      })
    } catch (error) {
      log('warn', `http route injection failed: ${errText(error)}`)
    }
  }

  installHttpRoutes()

  // 关闭状态仍然保留状态/配置 HTTP 路由，这样用户可以在设置页把开关再打开。
  if (!cfg.enabled) {
    log('info', 'disabled (settings routes still available; enable from the settings page)')
    return
  }

  ctx.effect(() => {
    const offs = []
    offs.push(ctx.on('subagent/start', onStart, { global: true }))
    offs.push(ctx.on('subagent/end', onEnd, { global: true }))
    offs.push(ctx.on('session/event', onSessionEvent, { global: true }))
    offs.push(ctx.on('agent/status', onStatus, { global: true }))
    offs.push(ctx.on('workflow/agent-start', onWorkflowAgentStart, { global: true }))
    tickTimer = setInterval(tick, cfg.tickSeconds * 1000)
    try {
      tickTimer.unref?.()
    } catch {
      // 忽略。
    }
    log(
      'info',
      `started: maxDurationMinutes=${cfg.maxDurationMinutes} maxTotalTokens=${cfg.maxTotalTokens} `
      + `maxSteps=${cfg.maxSteps} graceSeconds=${cfg.graceSeconds} maxRotations=${cfg.maxRotations} `
      + `tickSeconds=${cfg.tickSeconds} log=${logFile || '(disabled)'}`,
    )
    adoptExisting()
    return () => {
      disposed = true
      if (tickTimer) clearInterval(tickTimer)
      for (const st of states.values()) {
        if (st.graceTimer) clearTimeout(st.graceTimer)
      }
      for (const off of offs) {
        try {
          if (typeof off === 'function') off()
        } catch {
          // 忽略。
        }
      }
      if (loggedFile) log('info', 'stopped')
    }
  }, 'dsh-subagent-budget: listeners')
}
