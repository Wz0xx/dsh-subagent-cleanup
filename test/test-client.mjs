import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import vm from 'node:vm'

const clientSource = await fs.readFile(new URL('../client.js', import.meta.url), 'utf8')

let loadedEntry = null
const fakeWindow = {
  __ModuleLoader__: {
    load(entry) {
      loadedEntry = entry
    },
  },
}

vm.runInNewContext(clientSource, {
  window: fakeWindow,
  console,
  URL,
  Intl,
  setTimeout,
  clearTimeout,
})

assert.ok(loadedEntry, 'client.js must call window.__ModuleLoader__.load')
assert.equal(loadedEntry.id, 'dsh-subagent-cleanup')
assert.equal(typeof loadedEntry.factory, 'function')

const fakeReact = {
  Fragment: Symbol.for('react.fragment'),
  createElement: () => ({}),
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
}

const mod = loadedEntry.factory((id) => {
  if (id === 'react') return fakeReact
  throw new Error(`unexpected require(${id})`)
})

assert.equal(mod.name, 'dsh-subagent-cleanup')
assert.deepEqual([...mod.inject], ['slots', 'locale'])
assert.equal(typeof mod.apply, 'function')

let currentLocale = 'zh'
const registeredDicts = new Map()
const registeredSlots = []

let refreshCalls = []
let listRefreshCalls = 0

function makeStrictCtx({ withSessions = true } = {}) {
  const allowedBuiltins = new Set(['effect', 'get', 'inject', 'on', 'once'])
  const declared = new Set([...mod.inject])
  const mockSessions = {
    manager: {
      projectionStores: new Map(),
      projectionLoads: new Map(),
    },
    refreshProjections(id) {
      refreshCalls.push(id)
    },
    refresh() {
      listRefreshCalls++
    },
  }
  const raw = {
    effect(fn) {
      return typeof fn === 'function' ? fn() : fn
    },
    get(name) {
      if (name === 'sessions') return withSessions ? mockSessions : undefined
      return undefined
    },
    inject(deps, cb) {
      if (deps.includes('sessions') && withSessions) {
        cb(new Proxy({
          get(name) {
            return name === 'sessions' ? mockSessions : undefined
          },
          sessions: mockSessions,
        }, {
          get(target, prop, receiver) {
            if (typeof prop === 'string' && !allowedBuiltins.has(prop) && !deps.includes(prop)) {
              throw new Error(`cannot get property "${prop}" without inject`)
            }
            return Reflect.get(target, prop, receiver)
          },
        }))
      }
    },
    locale: {
      register(ns, dicts) {
        registeredDicts.set(ns, dicts)
        return () => registeredDicts.delete(ns)
      },
      bind(ns) {
        return (key) => registeredDicts.get(ns)?.[currentLocale]?.[key] ?? key
      },
    },
    slots: {
      inject(slotName, fn) {
        assert.equal(slotName, 'settings.section')
        fn()
      },
      register(meta, component) {
        registeredSlots.push({ meta, component })
        return () => {}
      },
    },
  }
  return new Proxy(raw, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && !allowedBuiltins.has(prop) && !declared.has(prop)) {
        throw new Error(`cannot get property "${prop}" without inject`)
      }
      return Reflect.get(target, prop, receiver)
    },
  })
}

mod.apply(makeStrictCtx({ withSessions: true }))
assert.equal(registeredSlots.length, 1)
assert.equal(registeredSlots[0].meta.name, 'settings.section')
assert.equal(registeredSlots[0].meta.id, 'subagent-overview')
assert.equal(registeredSlots[0].meta.label(), '子代理总览')

currentLocale = 'en'
assert.equal(registeredSlots[0].meta.label(), 'Subagents')

// Render smoke check
registeredSlots[0].component()

// Also verify strict Cordis ctx when sessions service is unavailable
registeredSlots.length = 0
mod.apply(makeStrictCtx({ withSessions: false }))
assert.equal(registeredSlots.length, 1)

console.log('test-client: ok (module loader, strict cordis inject guard, locale zh/en, settings.section slot)')
