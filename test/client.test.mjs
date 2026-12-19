import test from 'node:test'
import assert from 'node:assert/strict'

test('client module registers the settings section', async () => {
  let captured = null
  globalThis.window = {
    __ModuleLoader__: {
      load(def) {
        captured = def
      },
    },
  }
  await import('../client.js')
  assert.ok(captured, 'client called __ModuleLoader__.load')
  assert.equal(captured.id, '@local/dsh-subagent-budget')
  assert.equal(typeof captured.factory, 'function')

  const calls = { createElement: 0 }
  const React = {
    createElement: (...args) => {
      calls.createElement += 1
      return args
    },
    useCallback: (fn) => fn,
    useEffect: () => {},
    useRef: (initial) => ({ current: initial }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  }
  const plugin = captured.factory((name) => {
    assert.equal(name, 'react')
    return React
  })
  assert.deepEqual(plugin.inject, ['slots', 'locale'])
  assert.equal(typeof plugin.apply, 'function')

  const registered = []
  const localeRegs = []
  const ctx = {
    slots: {
      inject(owner, callback) {
        registered.push({ owner, result: callback() })
      },
      register(options, component) {
        return { options, component }
      },
    },
    locale: {
      register(ns, dict) {
        localeRegs.push({ ns, dict })
        return () => {}
      },
      bind(ns) {
        return (key) => (key === 'nav' ? '子代理预算' : key)
      },
    },
    effect(fn) {
      return fn()
    },
  }
  plugin.apply(ctx)

  assert.equal(localeRegs.length, 1)
  assert.equal(localeRegs[0].ns, 'dsh-subagent-budget')
  assert.ok(localeRegs[0].dict.zh && localeRegs[0].dict.en)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].owner, 'settings.section')
  const { options, component } = registered[0].result
  assert.equal(options.name, 'settings.section')
  assert.equal(options.id, 'subagent-budget')
  assert.equal(options.locale, 'dsh-subagent-budget')
  assert.equal(options.label(), '子代理预算')
  assert.equal(typeof component, 'function')
  // 组件包装器可创建渲染元素（不运行 hooks）。
  const el = component({})
  assert.equal(Array.isArray(el), true)
  delete globalThis.window
})
