import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { apply, validateConfigPatch, STATUS_PATH, CONFIG_PATH } from '../index.js'

function makeRes() {
  let resolveEnd
  const done = new Promise((resolve) => {
    resolveEnd = resolve
  })
  const res = {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      res.status = status
      res.headers = headers || {}
    },
    end(body) {
      res.body = body === undefined ? '' : String(body)
      resolveEnd()
    },
    done,
  }
  return res
}

function makeReq(method, body) {
  if (body === undefined) return { method, on() {} }
  const stream = Readable.from([Buffer.from(body, 'utf8')])
  stream.method = method
  return stream
}

function makeHarness(rawConfig) {
  const h = { routes: new Map(), cleanups: [], config: null, editCalls: 0, logs: [], webServerInjections: 0 }
  const baseConfig = {
    enabled: true,
    maxDurationMinutes: 60,
    maxTotalTokens: 0,
    maxSteps: 0,
    graceSeconds: 120,
    maxRotations: 5,
    tickSeconds: 15,
    maxHandoffChars: 8000,
  }
  h.config = { ...baseConfig, ...(rawConfig || {}) }
  const editor = {
    entries: () => ['entry'],
    async edit(entry, update) {
      h.editCalls += 1
      if (entry !== 'entry') throw new Error('bad entry')
      const next = update({ ...h.config })
      if (!next || typeof next !== 'object') throw new Error('bad update')
      h.config = next
      return next
    },
  }
  const webCtx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') h.cleanups.push(dispose)
      return dispose
    },
  }
  const webServer = {
    register(route) {
      if (h.routes.has(route.path)) throw new Error('duplicate route ' + route.path)
      h.routes.set(route.path, route)
      return () => h.routes.delete(route.path)
    },
  }
  const ctx = {
    logger: { info: (m) => h.logs.push(String(m)), warn: (m) => h.logs.push(String(m)) },
    fiber: { entry: 'entry' },
    get(name) {
      if (name === 'configEditor') return editor
      return undefined
    },
    inject(names, callback) {
      if (names.includes('webServer')) {
        h.webServerInjections += 1
        callback({ ...webCtx, webServer })
      }
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') h.cleanups.push(dispose)
      return dispose
    },
    on() {
      return () => {}
    },
    agents: { get: () => undefined, list: () => [] },
    subagents: {},
    sessions: {},
  }
  h.ctx = ctx
  h.dispose = () => {
    for (const fn of h.cleanups.splice(0)) {
      try {
        fn()
      } catch {
        // 忽略。
      }
    }
  }
  h.status = async () => {
    const route = h.routes.get(STATUS_PATH)
    assert.ok(route, 'status route registered')
    const res = makeRes()
    await route.handler(makeReq('GET'), res)
    await res.done
    return { status: res.status, json: JSON.parse(res.body) }
  }
  h.save = async (payload) => {
    const route = h.routes.get(CONFIG_PATH)
    assert.ok(route, 'config route registered')
    const req = makeReq('POST', JSON.stringify(payload))
    const res = makeRes()
    await route.handler(req, res)
    await res.done
    return { status: res.status, json: res.body ? JSON.parse(res.body) : null }
  }
  return h
}

test('settings routes are registered even when the guard is disabled', async () => {
  const h = makeHarness({ enabled: false })
  apply(h.ctx, { ...h.config, logFile: '' })
  assert.equal(h.webServerInjections, 1)
  assert.deepEqual([...h.routes.keys()].sort(), [STATUS_PATH, CONFIG_PATH].sort())
  const route = h.routes.get(STATUS_PATH)
  assert.equal(route.auth, 'required')
  const { status, json } = await h.status()
  assert.equal(status, 200)
  assert.equal(json.ok, true)
  assert.equal(json.editable, true)
  assert.equal(json.config.enabled, false)
  assert.deepEqual(json.monitored, [])
  h.dispose()
})

test('GET status returns config, monitored list and recent events', async () => {
  const h = makeHarness()
  apply(h.ctx, { ...h.config, logFile: '' })
  const { status, json } = await h.status()
  assert.equal(status, 200)
  assert.equal(json.config.maxDurationMinutes, 60)
  assert.equal(json.config.maxTotalTokens, 0)
  assert.ok(Array.isArray(json.monitored))
  assert.ok(Array.isArray(json.recent))
  assert.ok(json.recent.some((r) => r.message.includes('started')))
  h.dispose()
})

test('POST config validates and persists through the config editor', async () => {
  const h = makeHarness()
  apply(h.ctx, { ...h.config, logFile: '' })
  const before = h.config
  const saved = await h.save({ config: { enabled: true, maxTotalTokens: 123456, maxSteps: 42 } })
  assert.equal(saved.status, 200)
  assert.equal(saved.json.ok, true)
  assert.equal(saved.json.config.maxTotalTokens, 123456)
  assert.equal(saved.json.config.maxSteps, 42)
  assert.equal(h.config.maxTotalTokens, 123456)
  assert.equal(h.config.graceSeconds, before.graceSeconds)
  assert.equal(h.editCalls, 1)
  h.dispose()
})

test('POST config rejects invalid values without touching stored config', async () => {
  const h = makeHarness()
  apply(h.ctx, { ...h.config, logFile: '' })
  const bad = await h.save({ config: { maxSteps: 1.5 } })
  assert.equal(bad.status, 400)
  assert.equal(bad.json.ok, false)
  assert.match(bad.json.error, /integer/)
  const negative = await h.save({ config: { graceSeconds: 1 } })
  assert.equal(negative.status, 400)
  assert.match(negative.json.error, /between/)
  const unknown = await h.save({ config: { foo: 1 } })
  assert.equal(unknown.status, 400)
  assert.match(unknown.json.error, /unknown field/)
  assert.equal(h.editCalls, 0)
  h.dispose()
})

test('config route rejects non-POST and malformed JSON', async () => {
  const h = makeHarness()
  apply(h.ctx, { ...h.config, logFile: '' })
  const route = h.routes.get(CONFIG_PATH)
  const res = makeRes()
  await route.handler({ method: 'GET', on() {} }, res)
  await res.done
  assert.equal(res.status, 405)
  const res2 = makeRes()
  await route.handler(makeReq('POST', '{not json'), res2)
  await res2.done
  assert.equal(res2.status, 400)
  assert.equal(JSON.parse(res2.body).error, 'invalid-json')
  h.dispose()
})

test('validateConfigPatch accepts booleans and bounded numbers only', () => {
  assert.deepEqual(validateConfigPatch({ enabled: false, maxDurationMinutes: 0 }), {
    ok: true,
    value: { enabled: false, maxDurationMinutes: 0 },
  })
  assert.equal(validateConfigPatch({ enabled: 'yes' }).ok, false)
  assert.equal(validateConfigPatch({ maxTotalTokens: -1 }).ok, false)
  assert.equal(validateConfigPatch({ maxHandoffChars: 100 }).ok, false)
  assert.equal(validateConfigPatch({}).ok, false)
  assert.equal(validateConfigPatch(null).ok, false)
})
