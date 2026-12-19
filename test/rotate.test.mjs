import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

function settle(ms = 20) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function makeHarness(overrides = {}) {
  const handlers = new Map()
  const h = {
    handlers,
    sent: [],
    started: [],
    interrupts: [],
    logs: [],
    agents: new Map(),
    providers: {
      spawn: { name: 'spawn', capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true } },
    },
    dispose: null,
  }
  const root = makeAgent({ id: 'root', status: 'idle', name: 'lead' })
  h.agents.set('root', root)

  function makeAgent({ id, status = 'running', header = {}, events = [], name = 'worker' }) {
    const session = {
      id,
      header: { origin: 'subagent', parentSession: 'root', cwd: 'C:/proj', agentPreset: 'standard', ...header },
      inheritedEventCount: header.inheritedEventCount ?? 0,
      events,
      async readEvents() {
        return events.slice()
      },
    }
    return { id, status, session, _name: name }
  }
  h.makeAgent = makeAgent

  const ctx = {
    logger: { info: (m) => h.logs.push(String(m)), warn: (m) => h.logs.push(String(m)) },
    effect(fn) {
      const dispose = fn()
      h.dispose = dispose
      return dispose
    },
    on(event, fn) {
      const list = handlers.get(event) || []
      list.push(fn)
      handlers.set(event, list)
      return () => {
        const i = list.indexOf(fn)
        if (i >= 0) list.splice(i, 1)
      }
    },
    agents: {
      get: (id) => h.agents.get(id),
      list: () => [...h.agents.values()],
    },
    sessions: {},
    subagents: {
      namesOf: (agent) => ({ self: agent._name || 'worker' }),
      rootOf: (agent) => (h.agents.get('root') ? h.agents.get('root') : agent),
      async sendMessage(sender, targetId, content, options) {
        h.sent.push({ sender, targetId, text: content.map((b) => b.text).join('\n'), options })
        return 'msg-1'
      },
      interrupt(targetSessionId, authority) {
        h.interrupts.push({ targetSessionId, authority })
      },
      getProvider: (name) => h.providers[name] || null,
      async startActivation(spec) {
        const n = h.started.length + 1
        const id = `succ-${n}`
        h.started.push(spec)
        const child = makeAgent({
          id,
          status: 'running',
          header: { cwd: spec.cwd, agentPreset: spec.agentPreset },
          events: [],
          name: spec.name,
        })
        h.agents.set(id, child)
        h.emit('subagent/start', {
          id,
          runId: `run-${id}`,
          provider: spec.provider,
          parentSessionId: spec.parent.id,
          local: true,
        })
        return { childId: id, name: spec.name }
      },
    },
  }
  h.ctx = ctx
  h.emit = (event, ...args) => {
    for (const fn of handlers.get(event) || []) fn(...args)
  }
  h.addChild = (id, { events = [], status = 'running', name = 'worker', header = {} } = {}) => {
    const child = makeAgent({ id, status, events, name, header })
    h.agents.set(id, child)
    h.emit('subagent/start', {
      id,
      runId: `run-${id}`,
      provider: 'spawn',
      parentSessionId: 'root',
      local: true,
    })
    return child
  }
  apply(ctx, {
    maxDurationMinutes: 0,
    maxTotalTokens: 0,
    maxSteps: 0,
    graceSeconds: 5,
    tickSeconds: 3600,
    maxRotations: 2,
    logFile: '',
    ...overrides,
  })
  return h
}

function baseEvents() {
  return [
    {
      type: 'user/message',
      seq: 1,
      data: {
        role: 'user',
        content: [{ type: 'text', text: 'Agent lead sent a message: Do the big task' }],
        source: { kind: 'agent-message', form: 'relay', senderSessionId: 'root' },
      },
    },
    { type: 'subagent/descriptor', seq: 2, data: { provider: 'spawn', label: 'worker label' } },
    {
      type: 'request/header',
      seq: 3,
      data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low', maxTokens: 256000 } } },
    },
  ]
}

function assistant(seq, usage) {
  return { type: 'assistant/message', seq, data: { usage } }
}

test('token budget triggers drain, handoff starts successor with task and route', async () => {
  const h = makeHarness({ maxTotalTokens: 100 })
  const events = [
    ...baseEvents(),
    assistant(4, { inputTokens: 60, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 }),
  ]
  const child = h.addChild('c1', { events })
  await settle()

  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].targetId, 'c1')
  assert.equal(h.sent[0].sender.id, 'root')
  assert.match(h.sent[0].text, /HANDOFF/)
  assert.match(h.sent[0].text, /TASK_COMPLETE/)
  assert.match(h.sent[0].text, /tokens/)

  h.emit('subagent/end', {
    id: 'c1',
    runId: 'run-c1',
    provider: 'spawn',
    parentSessionId: 'root',
    local: true,
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'HANDOFF\n目标：完成大任务\n已完成：一半\nHANDOFF' }],
  })
  await settle()

  assert.equal(h.started.length, 1)
  const spec = h.started[0]
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.label, 'worker label')
  assert.equal(spec.name, 'worker-r1')
  assert.equal(spec.cwd, 'C:/proj')
  assert.equal(spec.agentPreset, 'standard')
  assert.deepEqual(spec.agentOptions, {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    reasoningEffort: 'low',
    maxTokens: 256000,
  })
  assert.equal(spec.parent.id, 'root')
  assert.equal(spec.delivery, 'parent')
  const text = spec.prompt[0].text
  assert.match(text, /Do the big task/)
  assert.match(text, /完成大任务/)
  assert.match(text, /TASK_COMPLETE/)

  // 继任者拥有全新预算，但继承原始任务。
  const succ = h.agents.get('succ-1')
  succ.session.events.push(assistant(1, { totalTokens: 100, inputTokens: 60, outputTokens: 40 }))
  h.emit('session/event', succ.session, succ.session.events[0])
  await settle()
  assert.equal(h.sent.length, 2)
  assert.equal(h.sent[1].targetId, 'succ-1')

  // 第 1 代 → 第 2 代（maxRotations=2 允许）
  h.emit('subagent/end', {
    id: 'succ-1',
    runId: 'run-succ-1',
    provider: 'spawn',
    parentSessionId: 'root',
    local: true,
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'HANDOFF\n继续' }],
  })
  await settle()
  assert.equal(h.started.length, 2)
  assert.equal(h.started[1].name, 'worker-r2')

  // 再次触发并结束：generation=2 达到上限，不再启动继任者。
  const succ2 = h.agents.get('succ-2')
  succ2.session.events.push(assistant(1, { totalTokens: 500 }))
  h.emit('session/event', succ2.session, succ2.session.events[0])
  await settle()
  assert.equal(h.sent.length, 3)
  h.emit('subagent/end', {
    id: 'succ-2',
    runId: 'run-succ-2',
    provider: 'spawn',
    parentSessionId: 'root',
    local: true,
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'HANDOFF\n仍未完成' }],
  })
  await settle()
  assert.equal(h.started.length, 2)
})

test('TASK_COMPLETE stops the chain', async () => {
  const h = makeHarness({ maxTotalTokens: 100 })
  h.addChild('c1', { events: [...baseEvents(), assistant(4, { totalTokens: 101 })] })
  await settle()
  assert.equal(h.sent.length, 1)
  h.emit('subagent/end', {
    id: 'c1',
    runId: 'run-c1',
    provider: 'spawn',
    parentSessionId: 'root',
    local: true,
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'TASK_COMPLETE' }],
  })
  await settle()
  assert.equal(h.started.length, 0)
})

test('below budget does nothing', async () => {
  const h = makeHarness({ maxTotalTokens: 100, maxSteps: 5, maxDurationMinutes: 10 })
  h.addChild('c1', { events: [...baseEvents(), assistant(4, { inputTokens: 10, outputTokens: 5 })] })
  await settle()
  assert.equal(h.sent.length, 0)
  h.emit('subagent/end', {
    id: 'c1',
    runId: 'run-c1',
    provider: 'spawn',
    parentSessionId: 'root',
    local: true,
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'done' }],
  })
  await settle()
  assert.equal(h.started.length, 0)
})

test('step budget counts assistant messages', async () => {
  const h = makeHarness({ maxSteps: 2 })
  h.addChild('c1', {
    events: [...baseEvents(), assistant(4, { totalTokens: 1 }), assistant(5, { totalTokens: 1 })],
  })
  await settle()
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0].text, /steps 2 \/ 2/)
})

test('active duration budget triggers on the next evaluation', async () => {
  const h = makeHarness({ maxDurationMinutes: 0.0005 }) // 30ms
  const child = h.addChild('c1', { events: baseEvents() })
  await settle()
  assert.equal(h.sent.length, 0)
  await settle(80)
  const ev = assistant(4, { totalTokens: 1 })
  child.session.events.push(ev)
  h.emit('session/event', child.session, ev)
  await settle()
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0].text, /active/)
})

test('workflow children are excluded from the guard', async () => {
  const h = makeHarness({ maxTotalTokens: 100 })
  const child = h.addChild('c1', { events: baseEvents() })
  await settle()
  h.emit('workflow/agent-start', { id: 'wf-1', meta: {} }, { seq: 1, label: 'x', childId: 'c1' })
  const ev = assistant(4, { totalTokens: 1000 })
  child.session.events.push(ev)
  h.emit('session/event', child.session, ev)
  await settle()
  assert.equal(h.sent.length, 0)
})

test('missing live parent prevents successor', async () => {
  const h = makeHarness({ maxTotalTokens: 100 })
  h.addChild('c1', { events: [...baseEvents(), assistant(4, { totalTokens: 1000 })] })
  await settle()
  assert.equal(h.sent.length, 1)
  h.agents.delete('root')
  h.emit('subagent/end', {
    id: 'c1',
    runId: 'run-c1',
    provider: 'spawn',
    parentSessionId: 'root',
    local: true,
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'HANDOFF\nx' }],
  })
  await settle()
  assert.equal(h.started.length, 0)
  assert.ok(h.logs.some((l) => l.includes('is not live')))
})

test('stale subagent/end from an earlier run does not rotate early', async () => {
  const h = makeHarness({ maxTotalTokens: 100 })
  h.addChild('c1', { events: [...baseEvents(), assistant(4, { totalTokens: 1000 })] })
  await settle()
  assert.equal(h.sent.length, 1)

  // 收尾指令把空闲的子代理唤醒成一个新的 run（runId 变化）。
  h.emit('subagent/start', {
    id: 'c1',
    runId: 'run-c1-wrapup',
    provider: 'spawn',
    parentSessionId: 'root',
    local: true,
  })
  // 旧 run 的迟到 end 不应触发接力。
  h.emit('subagent/end', {
    id: 'c1',
    runId: 'run-c1',
    provider: 'spawn',
    parentSessionId: 'root',
    local: true,
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'HANDOFF\n旧 run 的输出' }],
  })
  await settle()
  assert.equal(h.started.length, 0)

  // 新 run 的 end 才触发接力，并带上了收尾 turn 的交接摘要。
  h.emit('subagent/end', {
    id: 'c1',
    runId: 'run-c1-wrapup',
    provider: 'spawn',
    parentSessionId: 'root',
    local: true,
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'HANDOFF\n新 run 的收尾交接' }],
  })
  await settle()
  assert.equal(h.started.length, 1)
  assert.match(h.started[0].prompt[0].text, /新 run 的收尾交接/)
})
