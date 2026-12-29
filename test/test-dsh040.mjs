import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { apply, chunkCatalogEntries, listCatalogEntries, CATALOG_KEY, CATALOG_STATE_VERSION } from '../index.js'
import { collectTargetPlaces, readSessionHeader, sessionLog } from '../lib/trash-ops.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshsc-040-'))
const parent = 'session-' + randomUUID()
const [child, outside, ghost, unreadable, future, cold, active] = Array.from({ length: 7 }, () => randomUUID())
const entry = (childId, mode = 'continuable') => ({ version: 3, childId, mode, childCreatedAt: 1, label: 'test' })
const makeRecord = (items, seq = 1) => ({
  identity: { formatVersion: 4 },
  rows: { [CATALOG_KEY]: { ver: CATALOG_STATE_VERSION, seq, val: chunkCatalogEntries(0, items) } },
})
const original = [entry(child), entry(outside, 'external'), entry(ghost), entry(unreadable),
  entry(future, 'unknown'), entry('provider-id', 'external'), entry(cold), entry(active)]
const records = new Map([[parent, makeRecord(original)], [child, makeRecord([])]])
const entries = () => listCatalogEntries(records.get(parent).rows[CATALOG_KEY].val)
const events = new EventEmitter()
const tools = new Map()
let handler
let onProbe
let allowEdit = true
const scheduleTasks = []
const services = {
  sessionProjectionCache: {
    table: {
      entries: () => records.entries(), get: id => records.get(id),
      put: (id, value) => records.set(id, value), delete: id => records.delete(id),
    },
  },
  sessionPersistence: {
    persistenceId: JSON.stringify(['sqlite', path.join(home, 'sessions')]),
    async stat(id, { signal }) {
      assert(signal instanceof AbortSignal)
      onProbe?.(id)
      if (id === unreadable) throw new Error('test store is busy')
      return id === child || id === cold ? { id } : undefined
    },
  },
  agents: { get: id => id === active ? { status: 'idle' } : undefined },
  sessions: { get() {}, list: () => [] },
  webServer: { register(route) { handler = route.handler; return () => {} } },
  schedule: {
    catalog: async () => [...scheduleTasks],
    async create(req) {
      assert.equal(scheduleTasks.length, 0, 'the active reminder must be updated in place')
      const task = { ...req, status: 'active', id: 'schedule-1', updatedAt: new Date().toISOString() }
      scheduleTasks.push(task)
      return task
    },
    async edit(req) {
      assert.equal(req.expectedUpdatedAt, scheduleTasks[0].updatedAt)
      if (!allowEdit) return { id: req.id, code: 'schedule_conflict' }
      if (req.action === 'delete') { scheduleTasks.length = 0; return { id: req.id, deleted: true } }
      assert.equal(req.action, 'update')
      Object.assign(scheduleTasks[0], req.patch)
      return scheduleTasks[0]
    },
  },
}
const effects = []
const ctx = {
  logger: { info() {}, warn() {} },
  tools: { setRoot() {}, register(def) { tools.set(def.name, def) } },
  get: key => services[key],
  effect(fn) { effects.push(fn()) },
  inject(deps, cb) { if (deps.includes('webServer')) cb(this) },
  on: (name, fn) => events.on(name, fn),
}
async function route(op, extra = {}, expected = 200) {
  let status
  let payload
  await handler({
    method: 'POST', headers: { 'x-subagent-cleanup': '1' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ op, parent, ...extra })) },
  }, { writeHead(code) { status = code }, end(chunk) { payload = JSON.parse(String(chunk)) } })
  assert.equal(status, expected, JSON.stringify(payload))
  assert.equal(payload.ok, status === 200)
  return payload
}
try {
  const shared = path.join(home, 'sessions', '.segments')
  const lock = path.join(home, 'sessions', '--example--', child)
  fs.mkdirSync(shared, { recursive: true })
  fs.mkdirSync(lock, { recursive: true })
  const db = path.join(shared, 'sessions.sqlite')
  fs.writeFileSync(db, 'sentinel')
  fs.writeFileSync(path.join(lock, 'marker'), 'keep')
  apply(ctx, { home })
  const first = await route('overview')
  assert.equal(first.summary.ghostCount, 1)
  const items = first.parents[0].items
  const item = id => items.find(i => i.id === id)
  for (const id of [child, cold, outside]) {
    assert.equal(item(id).catalogOnly, true)
    assert.equal(item(id).ghost, false)
  }
  for (const id of [unreadable, future, active, 'provider-id']) assert.equal(item(id).protected, true)
  assert.equal(item(ghost).ghost, true)
  await route('delete-to-trash', { ids: [unreadable] }, 400)
  const run = { id: outside, runId: 'new', local: false }
  events.emit('subagent/start', run)
  events.emit('subagent/end', { ...run, runId: 'old' })
  assert.equal((await route('status', { ids: [outside] })).children[0].running, true)
  await route('delete-to-trash', { ids: [outside], allowLiveChildren: true }, 400)
  const preview = await tools.get('subagent_purge').execute({ parent, olderThanMs: 0 })
  assert.deepEqual(preview.candidates, [ghost])
  const result = await route('prune-ghosts')
  assert.deepEqual(result.plannedIds, [ghost])
  assert.equal(result.ghostsDropped, 1)
  const noop = await tools.get('subagent_purge').execute({ parent, apply: true })
  assert.equal(noop.ok, true)
  assert.equal(noop.applied, false)
  events.emit('subagent/end', run)
  const del = await route('delete-to-trash', { ids: [child, outside] })
  assert.equal(del.catalogOnlyCount, 2)
  assert.equal(del.movedCount, 0)
  assert.equal(del.childCacheDropped, 0)
  assert(records.has(child))
  assert.equal(fs.readFileSync(db, 'utf8'), 'sentinel')
  assert.equal(fs.readFileSync(path.join(lock, 'marker'), 'utf8'), 'keep')
  assert(!entries().some(e => e.childId === outside))
  const trashName = path.basename(del.trashDir)
  assert((await route('list-trash')).trash.find(t => t.trashName === trashName).canRestore)
  await route('restore-trash', { trashName })
  assert.equal(entries().find(e => e.childId === outside).mode, 'external')
  assert(entries().some(e => e.childId === child))

  // A cold snapshot can become stale while stat() is in flight. Never
  // replace a newer catalog (or its other rows) with that old snapshot.
  const racing = randomUUID()
  const added = randomUUID()
  records.set(parent, makeRecord([entry(racing)], 2))
  onProbe = id => {
    if (id === racing) records.set(parent, makeRecord([entry(racing), entry(added)], 3))
  }
  const race = await route('prune-ghosts')
  assert.equal(race.ghostsDropped, 0)
  assert.equal(race.skippedByReason['catalog-changed'], 1)
  assert.deepEqual(entries().map(e => e.childId), [racing, added])
  onProbe = undefined

  // Updating an invalid or conflicted schedule must preserve the old task.
  const reminder = { enabled: true, sessionId: parent, time: '09:40', timeZone: 'Asia/Shanghai' }
  await route('reminder-set', reminder)
  await route('reminder-set', { ...reminder, time: '25:00' }, 400)
  await route('reminder-set', { ...reminder, frequency: 'weekly', weekdays: [0, 2] }, 400)
  await route('reminder-set', {}, 400)
  const saved = structuredClone(scheduleTasks)
  allowEdit = false
  await route('reminder-set', { ...reminder, time: '12:30' }, 400)
  assert.deepEqual(scheduleTasks, saved)
  allowEdit = true
  await route('reminder-set', { ...reminder, time: '12:30' })
  assert.equal(scheduleTasks[0].timing.daily.time, '12:30:00')
  await route('reminder-set', { enabled: false })
  assert.equal(scheduleTasks.length, 0)

  // The filesystem-only path also recognizes shared stores. Plain JSONL
  // headers participate in descendant discovery on a standalone JSONL root.
  const targets = await collectTargetPlaces(home, [child], { entryMeta: new Map([[child, entry(child)]]) })
  assert.deepEqual(targets.targets[0].places, [])
  const jsonHome = path.join(home, 'plain')
  const nested = path.join(jsonHome, 'sessions', '--p--', cold)
  fs.mkdirSync(nested, { recursive: true })
  const header = { parentSession: child, createdAt: 12 }
  fs.writeFileSync(path.join(nested, 'session.v4.jsonl'), JSON.stringify(header) + '\n{}\n')
  assert.deepEqual(await readSessionHeader(sessionLog(nested)), header)
  const tree = await collectTargetPlaces(jsonHome, [child], { entryMeta: new Map([[child, entry(child)]]) })
  assert.deepEqual(tree.targets.map(t => t.childId), [child, cold])
  console.log('test-dsh040: protected providers, storage-aware pruning, reversible trash, concurrent changes, reminders: ok')
} finally {
  for (const f of effects.reverse()) f?.()
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 })
}
