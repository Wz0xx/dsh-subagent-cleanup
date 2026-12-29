import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import {
  apply,
  CATALOG_KEY,
  CATALOG_STATE_VERSION,
  PLUGIN_VERSION,
  chunkCatalogEntries,
} from '../index.js'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dshsc-v030-'))
const home = path.join(tmpRoot, 'dsh-home')
fs.mkdirSync(path.join(home, 'tmp'), { recursive: true })
fs.mkdirSync(path.join(home, 'sessions', 'proj-1'), { recursive: true })

const parentId = 'session-11111111-1111-4111-8111-111111111111'
const childLiveDirId = '22222222-2222-4222-8222-222222222222'
const childGhostId = '33333333-3333-4333-8333-333333333333'
const childToTrashId = '44444444-4444-4444-8444-444444444444'

fs.mkdirSync(path.join(home, 'sessions', 'proj-1', childLiveDirId), { recursive: true })
fs.mkdirSync(path.join(home, 'sessions', 'proj-1', childToTrashId), { recursive: true })
fs.writeFileSync(path.join(home, 'sessions', 'proj-1', childToTrashId, 'note.txt'), 'hello')

function makeEntries() {
  return [
    { version: 3, childId: childLiveDirId, childCreatedAt: 1000, mode: 'continuable', label: 'Keep', name: 'keep' },
    { version: 3, childId: childGhostId, childCreatedAt: 2000, mode: 'continuable', label: 'Ghost', name: 'ghost' },
    { version: 3, childId: childToTrashId, childCreatedAt: 3000, mode: 'continuable', label: 'TrashMe', name: 'trashme' },
  ]
}

const initialState = chunkCatalogEntries(0, makeEntries())

const viewObj = {
  getState(key) {
    if (key === 'title') return { value: 'Live DSH 0.3 Session', meta: { seq: 1 } }
    if (key === CATALOG_KEY) {
      let c = stateCells.get(viewObj)
      if (!c) {
        c = { state: chunkCatalogEntries(0, makeEntries()), observedSeq: 5 }
        stateCells.set(viewObj, c)
      }
      return { value: c.state, meta: { seq: c.observedSeq, stateVersion: CATALOG_STATE_VERSION, registered: true, error: false } }
    }
    return undefined
  },
}

const liveSession = {
  id: parentId,
  seq: 6,
  readonlyView() { return viewObj },
}

const stateCells = new WeakMap()
stateCells.set(viewObj, { state: initialState, observedSeq: 5 })

const viewCellsMap = new WeakMap()
viewCellsMap.set(viewObj, { previousState: initialState, views: [undefined, makeEntries()] })

const stateSchema = {
  parse(val) {
    assert.equal(typeof val.inheritedEventCount, 'number')
    return val
  },
}
const wire = {
  viewSchema: { parse: (v) => v },
  view(state) {
    const out = []
    const chunks = []
    for (let c = state?.head; c; c = c.previous) chunks.push(c)
    for (let i = chunks.length - 1; i >= 0; i--) {
      for (const e of chunks[i].values) out.push({ id: e.childId, createdAt: e.childCreatedAt, mode: e.mode, label: e.label, name: e.name })
    }
    return out
  },
}

const stateEntries = new Map([
  [CATALOG_KEY, { def: { key: CATALOG_KEY, stateVersion: CATALOG_STATE_VERSION, stateSchema }, cells: stateCells, refs: 1 }],
])
const viewCells = new Map([
  [CATALOG_KEY, { def: { key: CATALOG_KEY, stateVersion: CATALOG_STATE_VERSION, wire }, cells: viewCellsMap, refs: 1 }],
])

const tableMap = new Map([
  [parentId, {
    identity: { formatVersion: 4, createdAt: 1000, isSeeded: false, inheritedEventCount: 0 },
    rows: { [CATALOG_KEY]: { ver: CATALOG_STATE_VERSION, seq: 5, val: initialState }, title: { ver: 1, seq: 1, val: 'Cached Title' } },
  }],
])

let cacheWriteCalls = 0
const listeners = new Set()
const eventListeners = new Set()
const singleNotifications = []
const batchNotifications = []
listeners.add((s, k, v, seq) => singleNotifications.push({ id: s.id, k, len: v.length, seq }))
eventListeners.add((s, changes, seq) => batchNotifications.push({ id: s.id, changes, seq }))

const scheduleTasks = []
let scheduleSeq = 0
const scheduleSvc = {
  async catalog() { return [...scheduleTasks] },
  async create(req) {
    assert.equal(typeof req, 'object')
    assert.equal(req.target?.kind, 'session')
    assert.ok(req.target?.sessionId?.startsWith('session-'))
    assert.ok(req.timing?.kind === 'daily' || req.timing?.kind === 'weekly')
    scheduleSeq += 1
    const id = `schedule-v03-${scheduleSeq}`
    const rule = req.timing.kind === 'weekly' ? req.timing.weekly : req.timing.daily
    assert.match(rule.time, /^\d{2}:\d{2}:\d{2}$/)
    const task = {
      id,
      kind: req.timing.kind,
      title: req.title,
      prompt: req.prompt,
      target: req.target,
      status: 'active',
      time: rule.time,
      timeZone: rule.time_zone,
      weekdays: rule.weekdays,
      scheduledAt: '2026-12-16T13:30:00.000Z',
    }
    scheduleTasks.push(task)
    return task
  },
  async edit(req) {
    assert.equal(req.action, 'delete')
    const idx = scheduleTasks.findIndex(t => t.id === req.id)
    if (idx >= 0) scheduleTasks.splice(idx, 1)
    return { id: req.id, deleted: true }
  },
}

const emitter = new EventEmitter()
let routeHandler = null
const registeredTools = new Map()
let manualPromptSectionCalls = 0

const ctx = {
  logger: { info() {}, warn() {} },
  tools: {
    setRoot() { return () => {} },
    register(def) { registeredTools.set(def.name, def); return () => {} },
    get() { throw new Error('TOOL_REGISTRY_UNAVAILABLE') },
  },
  systemPrompt: {
    section() { manualPromptSectionCalls += 1; return () => {} },
  },
  get(name, strict = true) {
    if (strict) return undefined // Simulate non-ACTIVE fiber requiring strict=false!
    if (name === 'sessionData') return { states: { entries: stateEntries } }
    if (name === 'sessionProjections') return { viewCells, listeners, eventListeners }
    if (name === 'sessionProjectionCache') {
      return {
        table: {
          get: (k) => tableMap.get(k),
          put: async (k, v) => { tableMap.set(k, v) },
          delete: async (k) => { tableMap.delete(k) },
          entries: () => tableMap.entries(),
        },
        async write(sess) {
          cacheWriteCalls += 1
          const c = stateCells.get(sess.readonlyView())
          const prev = tableMap.get(sess.id)
          tableMap.set(sess.id, {
            ...prev,
            rows: { ...prev.rows, [CATALOG_KEY]: { ver: CATALOG_STATE_VERSION, seq: c.observedSeq, val: c.state } },
          })
        },
      }
    }
    if (name === 'sessions') return { get: (id) => (id === parentId ? liveSession : undefined), list: () => [liveSession] }
    if (name === 'agents') return { get: () => undefined }
    if (name === 'schedule') return scheduleSvc
    return undefined
  },
  inject(deps, cb) {
    if (deps.includes('webServer')) {
      cb({
        get(n) {
          if (n === 'webServer') {
            return {
              register(route) { routeHandler = route.handler; return () => {} },
              getOrigin() { return 'http://127.0.0.1:19999' },
            }
          }
          return undefined
        },
        effect() {},
      })
    }
  },
  effect() {},
  on(ev, fn) { emitter.on(ev, fn) },
}

async function callRoute(body) {
  let status = 0
  let raw = ''
  const req = {
    method: 'POST',
    headers: { 'x-subagent-cleanup': '1' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body), 'utf8') },
  }
  const res = {
    writeHead(s) { status = s },
    end(chunk) { raw = String(chunk) },
  }
  await routeHandler(req, res)
  return { status, body: JSON.parse(raw) }
}

apply(ctx, { home })
assert.equal(PLUGIN_VERSION, JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version)
assert.equal(manualPromptSectionCalls, 0, 'DSH 0.3.0 must use ToolDefinition.guidance, not manual systemPrompt.section')
for (const tName of ['subagent_list', 'subagent_cleanup', 'subagent_cleanup_global', 'subagent_purge']) {
  const def = registeredTools.get(tName)
  assert.ok(def?.guidance, `${tName} must declare guidance`)
  assert.equal(def.guidance.section, 'tool:subagent-cleanup')
  assert.equal(def.guidance.order, 'TOOL_SUBAGENT')
}

// 1. Overview reads live state from sessionData.states & title from readonlyView().getState('title')
const ov1 = await callRoute({ op: 'overview' })
assert.equal(ov1.status, 200)
assert.equal(ov1.body.parents[0].title, 'Live DSH 0.3 Session')
assert.equal(ov1.body.parents[0].entries, 3)

// 2. Prune ghosts updates live cell, viewCells, listeners + eventListeners, and writes cache
const pg = await callRoute({ op: 'prune-ghosts' })
assert.equal(pg.status, 200)
assert.equal(pg.body.ghostsDropped, 1)
assert.equal(cacheWriteCalls, 1)
assert.equal(singleNotifications.at(-1).len, 2)
assert.equal(batchNotifications.at(-1).changes[0].key, CATALOG_KEY)
assert.equal(batchNotifications.at(-1).changes[0].val.length, 2)
assert.equal(viewCellsMap.get(viewObj).views[1].length, 2)

// 3. Delete to trash + restore trash
const del = await callRoute({ op: 'delete-to-trash', parent: parentId, ids: [childToTrashId] })
assert.equal(del.status, 200)
assert.equal(del.body.after, 1)
const trashName = path.basename(del.body.trashDir)
const rest = await callRoute({ op: 'restore-trash', trashName })
assert.equal(rest.status, 200)
assert.equal(rest.body.parentRestored.after, 2)

// 4. Tombstone reconciliation on session/event when log refolds ghost back in
stateCells.set(viewObj, { state: chunkCatalogEntries(0, makeEntries()), observedSeq: 5 })
// Wait: childGhostId is in tombstones (pruned in step 2). Simulate refold via session/event:
const ovBeforeRefold = await callRoute({ op: 'list', parent: parentId })
assert.equal(ovBeforeRefold.body.entries, 3)
emitter.emit('session/event', liveSession)
await new Promise(r => setTimeout(r, 30))
const ovAfterReconcile = await callRoute({ op: 'list', parent: parentId })
assert.equal(ovAfterReconcile.body.entries, 2, 'tombstone must prune resurrected ghost from sessionData cell')

// 5. DSH 0.3.0 Schedule API (create + edit delete + target.sessionId)
const rDaily = await callRoute({ op: 'reminder-set', enabled: true, sessionId: parentId, frequency: 'daily', time: '20:00', minCount: 4 })
assert.equal(rDaily.status, 200)
assert.equal(rDaily.body.enabled, true)
assert.equal(rDaily.body.sessionId, parentId)
assert.equal(scheduleTasks.length, 1)

const rWeekly = await callRoute({ op: 'reminder-set', enabled: true, sessionId: parentId, frequency: 'weekly', time: '09:30', weekdays: [1, 5], minCount: 2 })
assert.equal(rWeekly.status, 200)
assert.equal(scheduleTasks.length, 1)

const rGet = await callRoute({ op: 'reminder-get' })
assert.equal(rGet.body.enabled, true)
assert.equal(rGet.body.sessionId, parentId)
assert.equal(rGet.body.frequency, 'weekly')

const rOff = await callRoute({ op: 'reminder-set', enabled: false })
assert.equal(rOff.status, 200)
assert.equal(scheduleTasks.length, 0)

// 6. Legacy fallback: no setRoot + tools.get throws -> systemPrompt.section does not crash
let legacySectionFn = null
apply({
  logger: { info() {}, warn() {} },
  tools: {
    register() {},
    get() { throw new Error('TOOL_REGISTRY_UNAVAILABLE') },
  },
  systemPrompt: {
    section(def) { legacySectionFn = def.text },
  },
  get() { return undefined },
}, { home })
assert.equal(typeof legacySectionFn, 'function')
assert.equal(legacySectionFn({ scope: {} }), '')

fs.rmSync(tmpRoot, { recursive: true, force: true })
console.log('test-dsh030: ok (sessionData state map, viewCells, eventListeners, strict=false get, ToolGuidance, schedule v0.3)')
