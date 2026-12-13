import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { apply, countCatalogEntries, listCatalogEntries } from '../index.js'

const KEY = 'subagentCatalog'
const live = { id: 'session-live' }
const cold = { id: 'session-cold' }

const UUID_A = '00000000-0000-4000-8000-000000000001'
const UUID_B = '00000000-0000-4000-8000-000000000002'
const UUID_C = '00000000-0000-4000-8000-000000000003'
const UUID_D = '00000000-0000-4000-8000-000000000004'

const entry = (childId, childCreatedAt = 1_000) => ({
  version: 0,
  childId,
  childCreatedAt,
  mode: 'continuable',
  label: `task-${childId.slice(-4)}`,
})
const chunk = (values, previous) => ({ values, ...(previous === undefined ? {} : { previous }) })
const rowOf = ids => ({ ver: 6, seq: 900, val: { inheritedEventCount: 0, head: chunk(ids.map(id => entry(id, 1_000))) } })

// Strict schema matching host 0.2.1-rc.4 (no extra fields like `name`)
const stateSchema = {
  parse(value) {
    if (value === null || typeof value !== 'object') throw new TypeError('state must be an object')
    if (Object.keys(value).some(key => key !== 'inheritedEventCount' && key !== 'head')) {
      throw new TypeError('unexpected state field')
    }
    if (typeof value.inheritedEventCount !== 'number') throw new TypeError('inheritedEventCount')
    for (let node = value.head; node !== undefined; node = node.previous) {
      if (!Array.isArray(node.values) || node.values.length < 1 || node.values.length > 64) throw new TypeError('chunk size')
      for (const item of node.values) {
        const keys = Object.keys(item)
        if (keys.some(k => !['version', 'childId', 'childCreatedAt', 'mode', 'label'].includes(k))) {
          throw new TypeError(`unexpected entry field: ${keys.join(',')}`)
        }
        if (typeof item.childId !== 'string') throw new TypeError('childId')
      }
    }
    return value
  },
}

const wire = {
  view(state) {
    return listCatalogEntries(state).map(({ version: _v, childId, childCreatedAt, ...rest }) => ({
      id: childId,
      createdAt: childCreatedAt,
      ...rest,
    }))
  },
  viewSchema: {
    parse(v) {
      if (!Array.isArray(v)) throw new TypeError('view must be array')
      return v
    },
  },
}

async function makeHost(rows, options = {}) {
  const tmpHome = options.tmpHome ?? await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-purge-unit-'))
  const cells = new Map()
  const tables = new Map()
  const writes = []
  const puts = []
  const deletes = []
  const listenerEvents = []
  const eventHandlers = new Map()
  const listeners = new Set([
    (session, key, value, seq) => listenerEvents.push({ sessionId: session.id, key, value, seq }),
  ])
  const coldObsCache = new Map(options.coldObsCache ?? [])
  const liveSessions = new Map([[live.id, live], ...(options.extraLiveSessions ?? [])])
  const liveAgents = new Map(options.liveAgents ?? [])
  const scheduleTasks = []
  let scheduleSeq = 0
  const scheduleSvc = {
    async catalog() {
      return [...scheduleTasks]
    },
    async create(sessionId, req) {
      scheduleSeq += 1
      const id = `schedule-mock-${scheduleSeq}`
      const isWeekly = req.weekly !== undefined
      const rule = isWeekly ? req.weekly : req.daily
      assert.match(rule.time, /^\d{2}:\d{2}:\d{2}$/, 'schedule time must be HH:mm:ss')
      assert.equal(typeof rule.time_zone, 'string')
      const task = {
        id,
        sessionId,
        kind: isWeekly ? 'weekly' : 'daily',
        title: req.title,
        prompt: req.prompt,
        time: rule.time,
        timeZone: rule.time_zone,
        ...(isWeekly ? { weekdays: rule.weekdays } : {}),
        status: 'active',
        scheduledAt: '2026-12-06T13:30:00.000Z',
      }
      scheduleTasks.push(task)
      return task
    },
    async delete(req) {
      const idx = scheduleTasks.findIndex(t => t.id === req.id && t.sessionId === req.sessionId)
      if (idx >= 0) scheduleTasks.splice(idx, 1)
      return { id: req.id, deleted: idx >= 0 }
    },
  }

  for (const [id, row] of Object.entries(rows)) {
    tables.set(id, { identity: { formatVersion: 4 }, rows: row ? { [KEY]: row, title: { ver: 1, seq: 1, val: '测试会话' } } : {} })
  }

  const cacheFace = {
    get table() {
      return {
        entries: () => tables.entries(),
        get: id => tables.get(id),
        put(id, value) {
          puts.push(id)
          tables.set(id, value)
          return Promise.resolve()
        },
        delete(id) {
          deletes.push(id)
          return Promise.resolve(tables.delete(id))
        },
      }
    },
    write(session) {
      writes.push(session.id)
      const cell = cells.get(session)
      if (cell === undefined) throw new Error('write() without a cell')
      const prev = tables.get(session.id)
      tables.set(session.id, {
        identity: prev.identity,
        rows: { ...prev.rows, [KEY]: { ver: 6, seq: 901, val: structuredClone(cell.state) } },
      })
      return Promise.resolve()
    },
  }

  if (rows[live.id] !== undefined && options.liveCell !== false) {
    cells.set(live, { state: rows[live.id].val, observedSeq: 900, views: [undefined, wire.view(rows[live.id].val)] })
  }

  const registered = new Map()
  const routes = new Map()
  const disposers = []

  const ctx = {
    logger: { info() {}, warn() {} },
    on(eventName, fn) {
      const list = eventHandlers.get(eventName) ?? []
      list.push(fn)
      eventHandlers.set(eventName, list)
      return () => {}
    },
    get(name) {
      if (name === 'sessionProjectionCache') return cacheFace
      if (name === 'sessionProjections') {
        return {
          registrations: new Map([[KEY, { def: { key: KEY, stateVersion: 6, stateSchema, wire }, cells }]]),
          listeners,
          stateOf(session, key) {
            if (key !== KEY) return undefined
            let c = cells.get(session)
            if (c === undefined && typeof options.refoldState === 'function') {
              const refolded = options.refoldState(session)
              c = { state: refolded, observedSeq: 900, views: [undefined, undefined] }
              cells.set(session, c)
            }
            return c?.state
          },
        }
      }
      if (name === 'sessions') return { get: id => liveSessions.get(id), list: () => [...liveSessions.values()] }
      if (name === 'agents') return { get: id => liveAgents.get(id) }
      if (name === 'sessionQuery') return { _observations: { cache: coldObsCache } }
      if (name === 'schedule') return options.noSchedule ? undefined : scheduleSvc
      return undefined
    },
    tools: {
      register(tool) { registered.set(tool.name, tool) },
      get(name) { return registered.get(name) },
    },
    systemPrompt: { section() {} },
    effect(fn) { const d = typeof fn === 'function' ? fn() : undefined; if (typeof d === 'function') disposers.push(d) },
    inject(deps, cb) {
      if (deps.length === 1 && deps[0] === 'webServer') {
        cb({
          get: n => (n === 'webServer' ? {
            getOrigin: () => 'http://127.0.0.1:43210',
            register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path) },
          } : undefined),
          effect(fn) { disposers.push(fn()) },
        })
      } else {
        cb(ctx)
      }
    },
  }

  apply(ctx, { home: tmpHome })
  // Allow async marker write to settle
  await new Promise(r => setTimeout(r, 30))

  return {
    tmpHome,
    tables,
    cells,
    writes,
    puts,
    deletes,
    listenerEvents,
    coldObsCache,
    scheduleTasks,
    registered,
    routes,
    disposers,
    emit(eventName, ...args) {
      for (const fn of eventHandlers.get(eventName) ?? []) fn(...args)
    },
    liveSessions,
    cleanup: () => fs.rm(tmpHome, { recursive: true, force: true }),
  }
}

function callRoute(handler, body, headers = { 'x-subagent-cleanup': '1' }) {
  const req = {
    method: 'POST',
    url: '/subagent-cleanup/catalog',
    headers,
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body), 'utf8') },
  }
  const captured = { status: 0, body: undefined }
  const res = {
    writeHead(status) { captured.status = status },
    end(text) { captured.body = text ? JSON.parse(text) : undefined },
  }
  return handler(req, res).then(() => captured)
}

// 1. Live parent: cell updates, writes via cache.write, fires projection listener, writes endpoint marker
{
  const host = await makeHost({ [live.id]: rowOf([UUID_A, UUID_B, UUID_C]) })
  try {
    const marker = JSON.parse(await fs.readFile(path.join(host.tmpHome, 'tmp', 'subagent-cleanup-endpoint.json'), 'utf8'))
    assert.equal(marker.alive, true)
    assert.equal(marker.origin, 'http://127.0.0.1:43210')

    const handler = host.routes.get('/subagent-cleanup/catalog')
    const res = await callRoute(handler, { op: 'prune', parent: live.id, ids: [UUID_A, UUID_B] })
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    assert.equal(res.body.before, 3)
    assert.equal(res.body.after, 1)
    assert.equal(res.body.wrote, 'live-cell+disk')
    assert.deepEqual(host.writes, [live.id])
    assert.deepEqual(host.puts, [])
    assert.equal(countCatalogEntries(host.cells.get(live).state), 1)
    assert.equal(host.listenerEvents.length, 1, 'UI projection listener must fire')
    assert.equal(host.listenerEvents[0].key, KEY)
    assert.equal(host.listenerEvents[0].value.length, 1)
    assert.equal(host.listenerEvents[0].value[0].id, UUID_C)

    // Dispose marks endpoint alive=false
    for (const d of host.disposers) d()
    await new Promise(r => setTimeout(r, 30))
    const markerAfter = JSON.parse(await fs.readFile(path.join(host.tmpHome, 'tmp', 'subagent-cleanup-endpoint.json'), 'utf8'))
    assert.equal(markerAfter.alive, false)
  } finally {
    await host.cleanup()
  }
}

// 2. Cold parent: table.put + evicts unpinned cold observation cache
{
  const pinnedCold = 'session-cold-pinned'
  const host = await makeHost(
    { [cold.id]: rowOf([UUID_A, UUID_B]), [pinnedCold]: rowOf([UUID_A, UUID_B]) },
    {
      coldObsCache: [
        [cold.id, { refs: 0 }],
        [pinnedCold, { refs: 2 }],
      ],
    },
  )
  try {
    const handler = host.routes.get('/subagent-cleanup/catalog')
    const res = await callRoute(handler, { op: 'prune', parent: cold.id, ids: [UUID_A] })
    assert.equal(res.body.ok, true)
    assert.equal(res.body.wrote, 'domain-table')
    assert.equal(host.coldObsCache.has(cold.id), false, 'unpinned observation cache must be evicted')

    const resPinned = await callRoute(handler, { op: 'prune', parent: pinnedCold, ids: [UUID_A] })
    assert.equal(resPinned.body.ok, true)
    assert.equal(host.coldObsCache.has(pinnedCold), true, 'pinned observation cache must stay')
  } finally {
    await host.cleanup()
  }
}

// 3. Refuses live parent without cell & refuses running/live children
{
  const host = await makeHost(
    { [live.id]: rowOf([UUID_A, UUID_B]) },
    { liveCell: false, liveAgents: [[UUID_B, { status: 'running' }]], extraLiveSessions: [[UUID_B, { id: UUID_B }]] },
  )
  try {
    const handler = host.routes.get('/subagent-cleanup/catalog')
    const noCell = await callRoute(handler, { op: 'prune', parent: live.id, ids: [UUID_A] })
    assert.equal(noCell.body.ok, false)
    assert.match(noCell.body.error, /cell/)

    const activeBlocked = await callRoute(handler, { op: 'prune', parent: live.id, ids: [UUID_B] })
    assert.equal(activeBlocked.body.ok, false)
    assert.equal(activeBlocked.body.activeChildren.length, 1)
  } finally {
    await host.cleanup()
  }
}

// 4. Restore merges union, child-cache drop/restore protects live & main sessions
{
  const host = await makeHost({
    [live.id]: rowOf([UUID_A, UUID_B, UUID_C]),
    [UUID_A]: null,
    [UUID_B]: null,
  }, {
    extraLiveSessions: [[UUID_B, { id: UUID_B }]],
  })
  try {
    const handler = host.routes.get('/subagent-cleanup/catalog')
    const backup = host.tables.get(live.id).rows[KEY]
    const pruned = await callRoute(handler, { op: 'prune', parent: live.id, ids: [UUID_A] })
    assert.equal(pruned.body.ok, true)

    const cell = host.cells.get(live)
    cell.state = { ...cell.state, head: chunk([entry(UUID_D, 2_000)], cell.state.head) }
    const restored = await callRoute(handler, { op: 'restore', parent: live.id, row: backup })
    assert.equal(restored.body.ok, true)
    assert.deepEqual(restored.body.added, [UUID_A])
    assert.deepEqual(listCatalogEntries(host.cells.get(live).state).map(e => e.childId), [UUID_B, UUID_C, UUID_D, UUID_A])

    const childDrop = await callRoute(handler, { op: 'drop-child-cache', ids: [UUID_A, UUID_B, live.id] })
    assert.deepEqual(childDrop.body.dropped, [UUID_A])
    assert.deepEqual(childDrop.body.skippedLive, [UUID_B])
    assert.deepEqual(childDrop.body.rejected, [live.id])

    const childRestored = await callRoute(handler, {
      op: 'restore-child-cache',
      records: [{ id: UUID_A, record: { identity: { formatVersion: 4 }, rows: {} } }],
    })
    assert.deepEqual(childRestored.body.restored, [UUID_A])
    assert.ok(host.tables.has(UUID_A))
  } finally {
    await host.cleanup()
  }
}

// 5. Model tools & HTTP route security gates
{
  const host = await makeHost({ [live.id]: rowOf([UUID_A, UUID_B]) })
  try {
    const listTool = host.registered.get('subagent_list')
    const listed = await listTool.execute({ parent: live.id })
    assert.equal(listed.ok, true)
    assert.equal(listed.entries, 2)

    const purgeTool = host.registered.get('subagent_purge')
    const dry = await purgeTool.execute({ parent: live.id, olderThanMs: 1 })
    assert.equal(dry.wouldDrop, 2)
    assert.equal(dry.applied, false)
    const applied = await purgeTool.execute({ parent: live.id, olderThanMs: 1, apply: true })
    assert.equal(applied.ok, true)
    assert.equal(applied.after, 0)

    const handler = host.routes.get('/subagent-cleanup/catalog')
    const noHeader = await callRoute(handler, { op: 'status' }, {})
    assert.equal(noHeader.status, 403)
    const crossOrigin = await callRoute(handler, { op: 'status' }, { 'x-subagent-cleanup': '1', origin: 'https://evil.example' })
    assert.equal(crossOrigin.status, 403)
    let getStatus = 0
    await handler({ method: 'GET', url: '/', headers: { 'x-subagent-cleanup': '1' } }, { writeHead(s) { getStatus = s }, end() {} })
    assert.equal(getStatus, 405)
  } finally {
    await host.cleanup()
  }
}

// 6. Overview, delete-to-trash, restore-trash (with traversal guard), prune-ghosts, reminder
{
  const host = await makeHost({ [live.id]: rowOf([UUID_A, UUID_B]), [UUID_A]: null })
  try {
    const childDir = path.join(host.tmpHome, 'sessions', '--p--', UUID_A)
    await fs.mkdir(childDir, { recursive: true })
    await fs.writeFile(path.join(childDir, 'log.txt'), 'hello', 'utf8')
    const handler = host.routes.get('/subagent-cleanup/catalog')

    // Overview
    const ov = await callRoute(handler, { op: 'overview' })
    assert.equal(ov.body.ok, true)
    assert.equal(ov.body.parents[0].title, '测试会话')
    assert.equal(ov.body.summary.totalSubagents, 2)
    assert.equal(ov.body.summary.ghostCount, 1)

    // Delete UUID_A to trash
    const del = await callRoute(handler, { op: 'delete-to-trash', parent: live.id, ids: [UUID_A] })
    assert.equal(del.body.ok, true)
    assert.equal(del.body.after, 1)
    assert.equal(await fs.stat(childDir).then(() => true, () => false), false)
    assert.equal(host.tables.has(UUID_A), false)

    // Path traversal guard on restore-trash
    const badRestore = await callRoute(handler, { op: 'restore-trash', trashName: '../evil' })
    assert.equal(badRestore.status, 400)

    // Valid restore-trash
    const trashName = path.basename(del.body.trashDir)
    const rest = await callRoute(handler, { op: 'restore-trash', trashName })
    assert.equal(rest.body.ok, true)
    assert.equal(rest.body.parentSession, live.id)
    assert.equal(rest.body.restoredPlaces >= 1, true)
    assert.equal(await fs.stat(childDir).then(() => true, () => false), true)
    assert.equal(countCatalogEntries(host.cells.get(live).state), 2)

    // Two consecutive delete-to-trash calls in the same second get distinct trashDirs
    const del2 = await callRoute(handler, { op: 'delete-to-trash', parent: live.id, ids: [UUID_A] })
    assert.equal(del2.body.ok, true)
    assert.notEqual(del2.body.trashDir, del.body.trashDir, 'trashDir must not collide within same second')
    await callRoute(handler, { op: 'restore-trash', trashName: path.basename(del2.body.trashDir) })

    // Prune ghosts (UUID_B has no dir)
    const pg = await callRoute(handler, { op: 'prune-ghosts' })
    assert.equal(pg.body.ok, true)
    assert.equal(pg.body.ghostsDropped, 1)
    assert.deepEqual(pg.body.changedParents, [live.id])

    // Reminder set daily -> update weekly (no duplicate) -> disable
    const r1 = await callRoute(handler, {
      op: 'reminder-set',
      enabled: true,
      sessionId: live.id,
      frequency: 'daily',
      time: '21:30',
      minCount: 4,
    })
    assert.equal(r1.body.ok, true)
    assert.equal(host.scheduleTasks.length, 1)

    const r2 = await callRoute(handler, {
      op: 'reminder-set',
      enabled: true,
      sessionId: live.id,
      frequency: 'weekly',
      time: '20:00',
      weekdays: [1, 5],
      minCount: 5,
    })
    assert.equal(r2.body.ok, true)
    assert.equal(host.scheduleTasks.length, 1, 'old reminder must be replaced, not duplicated')

    const rg = await callRoute(handler, { op: 'reminder-get' })
    assert.equal(rg.body.enabled, true)
    assert.equal(rg.body.frequency, 'weekly')
    assert.equal(rg.body.minCount, 5)

    const rOff = await callRoute(handler, { op: 'reminder-set', enabled: false })
    assert.equal(rOff.body.enabled, false)
    assert.equal(host.scheduleTasks.length, 0)
  } finally {
    await host.cleanup()
  }
}

// 7. Tombstone persists across restart & stops agents.resume() log refolds from resurrecting pruned entries
{
  const host1 = await makeHost({ [live.id]: rowOf([UUID_A, UUID_B]) })
  const sharedHome = host1.tmpHome
  try {
    const handler1 = host1.routes.get('/subagent-cleanup/catalog')
    const backup = host1.tables.get(live.id).rows[KEY]
    const pruned = await callRoute(handler1, { op: 'prune', parent: live.id, ids: [UUID_A] })
    assert.equal(pruned.body.ok, true)

    const tombFile = path.join(sharedHome, 'storages', 'subagent-cleanup-tombstones.json')
    const tombJson = JSON.parse(await fs.readFile(tombFile, 'utf8'))
    assert.deepEqual(tombJson.parents[live.id], [UUID_A])

    // Simulate Host restart: fresh plugin instance loading the same home,
    // plus agents.resume() creating a brand new Session object refolded from seq 0
    const host2 = await makeHost(
      { [live.id]: rowOf([UUID_A, UUID_B]) },
      {
        tmpHome: sharedHome,
        liveCell: false,
        refoldState: () => rowOf([UUID_A, UUID_B]).val,
      },
    )
    const resumedSession = { id: live.id }
    host2.liveSessions.set(live.id, resumedSession)
    host2.emit('session/created', resumedSession)
    await new Promise(r => setTimeout(r, 40))

    assert.deepEqual(
      listCatalogEntries(host2.cells.get(resumedSession).state).map(e => e.childId),
      [UUID_B],
      'reconcileLiveSession must strip tombstoned entry after resume refold',
    )
    assert.ok(host2.writes.includes(live.id), 'clean state must be flushed back to disk')
    assert.ok(host2.listenerEvents.length >= 1, 'UI listener must be notified')

    // Restoring UUID_A removes it from tombstones so future restarts keep it
    const handler2 = host2.routes.get('/subagent-cleanup/catalog')
    const restored = await callRoute(handler2, { op: 'restore', parent: live.id, row: backup })
    assert.equal(restored.body.ok, true)
    const tombAfterRestore = JSON.parse(await fs.readFile(tombFile, 'utf8'))
    assert.equal(tombAfterRestore.parents[live.id], undefined)

    const resumedAfterRestore = { id: live.id }
    host2.liveSessions.set(live.id, resumedAfterRestore)
    host2.emit('session/created', resumedAfterRestore)
    await new Promise(r => setTimeout(r, 40))
    assert.deepEqual(
      listCatalogEntries(host2.cells.get(resumedAfterRestore)?.state ?? rowOf([UUID_A, UUID_B]).val).map(e => e.childId),
      [UUID_A, UUID_B],
    )
  } finally {
    await host1.cleanup()
  }
}

// SC-02: a mixed request must not move even the valid child.
{
  const host = await makeHost({ [live.id]: rowOf([UUID_A]), [cold.id]: rowOf([UUID_B]) })
  try {
    const handler = host.routes.get('/subagent-cleanup/catalog')
    const dir = path.join(host.tmpHome, 'sessions', 'project')
    for (const id of [UUID_A, UUID_B]) await fs.mkdir(path.join(dir, id), { recursive: true })
    const res = await callRoute(handler, { op: 'delete-to-trash', parent: live.id, ids: [UUID_A, UUID_B] })
    assert.equal(res.body.ok, false)
    assert.deepEqual(res.body.missing, [UUID_B])
    assert.deepEqual((await fs.readdir(dir)).sort(), [UUID_A, UUID_B])
    assert.equal(host.writes.length, 0)
    assert.equal((await callRoute(handler, { op: 'list-trash' })).body.trash.length, 0)
  } finally {
    await host.cleanup()
  }
}

// SC-03: a partial scan is never evidence of a ghost. ENOENT is normal.
{
  const host = await makeHost({ [live.id]: rowOf([UUID_A, UUID_B, UUID_C, UUID_D]) }, {
    extraLiveSessions: [[UUID_A, { id: UUID_A }]],
    liveAgents: [[UUID_B, { status: 'running' }], [UUID_C, { status: 'idle' }]],
  })
  const readdir = fs.readdir
  try {
    const handler = host.routes.get('/subagent-cleanup/catalog')
    const sessions = path.join(host.tmpHome, 'sessions')
    const project = path.join(sessions, 'p')
    const retired = path.join(host.tmpHome, 'tmp', 'subagents-retired-test')
    await fs.mkdir(project, { recursive: true })
    await fs.mkdir(retired)
    for (const [dir, code] of [[sessions, 'EACCES'], [project, 'EPERM'], [retired, 'EBUSY']]) {
      fs.readdir = async (file, ...args) => {
        if (file === dir) throw Object.assign(new Error('scan failed'), { code })
        return readdir(file, ...args)
      }
      syncBuiltinESMExports()
      const res = await callRoute(handler, { op: 'prune-ghosts' })
      assert.equal(res.body.ok, false)
      assert.match(res.body.error, new RegExp(code))
      assert.equal(host.writes.length, 0)
      assert.equal((await callRoute(handler, { op: 'status' })).body.tombstoneCount, 0)
    }
    fs.readdir = readdir
    syncBuiltinESMExports()
    await fs.rm(sessions, { recursive: true })
    const res = await callRoute(handler, { op: 'prune-ghosts' })
    assert.deepEqual(res.body.plannedIds, [UUID_D])
    assert.deepEqual(listCatalogEntries(host.cells.get(live).state).map(e => e.childId), [UUID_A, UUID_B, UUID_C])
  } finally {
    fs.readdir = readdir
    syncBuiltinESMExports()
    await host.cleanup()
  }
}

// SC-07: failed persistence must be observable, and the next save must still work.
{
  const host = await makeHost({ [live.id]: rowOf([UUID_A, UUID_B]) })
  try {
    const handler = host.routes.get('/subagent-cleanup/catalog')
    const tomb = path.join(host.tmpHome, 'storages', 'subagent-cleanup-tombstones.json')
    await fs.mkdir(tomb, { recursive: true })
    const failed = await callRoute(handler, { op: 'prune', parent: live.id, ids: [UUID_A] })
    assert.equal(failed.body.ok, false)
    assert.match(failed.body.error, /墓碑/)
    assert.equal((await callRoute(handler, { op: 'status' })).body.tombstoneCount, 0)
    await fs.rmdir(tomb)
    const retry = await callRoute(handler, { op: 'prune', parent: live.id, ids: [UUID_B] })
    assert.equal(retry.body.ok, true)
    assert.deepEqual(JSON.parse(await fs.readFile(tomb)).parents[live.id], [UUID_B])
  } finally {
    await host.cleanup()
  }
}

// SC-10/11: failed restore keeps both tombstones. Retry restores only this batch.
{
  const host = await makeHost({ [live.id]: rowOf([UUID_A, UUID_B]) })
  try {
    const handler = host.routes.get('/subagent-cleanup/catalog')
    const tomb = path.join(host.tmpHome, 'storages', 'subagent-cleanup-tombstones.json')
    const del = id => callRoute(handler, { op: 'delete-to-trash', parent: live.id, ids: [id] })
    const first = await del(UUID_A)
    assert.equal((await del(UUID_B)).body.ok, true)
    const restore = () => callRoute(handler, { op: 'restore-trash', trashName: path.basename(first.body.trashDir) })
    const cell = host.cells.get(live)
    host.cells.delete(live)
    assert.equal((await restore()).body.ok, false)
    assert.deepEqual(JSON.parse(await fs.readFile(tomb)).parents[live.id], [UUID_A, UUID_B])
    cell.state = rowOf([UUID_C]).val
    host.cells.set(live, cell)
    assert.equal((await restore()).body.ok, true)
    assert.deepEqual(listCatalogEntries(cell.state).map(e => e.childId), [UUID_C, UUID_A])
    assert.deepEqual(JSON.parse(await fs.readFile(tomb)).parents[live.id], [UUID_B])
    await del(UUID_A)
    await restore()
    assert.deepEqual(listCatalogEntries(cell.state).map(e => e.childId), [UUID_C])
  } finally {
    await host.cleanup()
  }
}

console.log('test-purge: ok (live cell + UI notify, cold eviction, active guard, child cache, tools, route gates, trash, reminder & tombstone)')
