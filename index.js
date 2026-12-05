/**
 * Safe subagent cleanup plugin (`dsh-subagent-cleanup`) for DSH NEXT.
 *
 * Design invariants:
 * - Zero third-party runtime dependencies (uses only Node built-ins).
 * - `DIRECTORY_MUTATION = false`: this plugin NEVER moves or deletes any
 *   session directory; filesystem moves to trash live strictly in the CLI.
 * - Live parent sessions are mutated through their in-memory `cell.state` and
 *   flushed via `sessionProjectionCache.write(liveSession)` + projection
 *   change notification so the UI updates immediately without a restart.
 * - Cold parent sessions are mutated via `table.put(...)` plus optional
 *   eviction of unpinned cold observation cache entries.
 * - `ver`, `seq`, and `val.inheritedEventCount` are strictly preserved so host
 *   restart restores from the pruned checkpoint instead of refolding from seq 0.
 *
 * @module dsh-subagent-cleanup
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { readdir, mkdir, writeFile } from 'node:fs/promises'
import * as trashOps from './lib/trash-ops.mjs'

export const name = 'dsh-subagent-cleanup'
export const inject = ['tools', 'subagents', 'systemPrompt']

/** Prompt order: beside the subagent delegation sections (116.5/116.6). */
const SECTION_ORDER = 116.7

export const PLUGIN_VERSION = '0.6.3'
export const CATALOG_STATE_VERSION = 6
export const CATALOG_KEY = 'subagentCatalog'
export const CATALOG_CHUNK_CAPACITY = 64
const REMINDER_TITLE_PREFIX = '[子代理总览提醒]'

/** Hard policy constant: this plugin has no code path that moves or deletes a directory. */
export const DIRECTORY_MUTATION = false

const ROUTE_HEADER = 'x-subagent-cleanup'

// ---------------------------------------------------------------------------
// Pure catalog core (exported for unit tests)
// ---------------------------------------------------------------------------

/** Main sessions carry a `session-` prefix; continuable children are bare UUIDs. */
export function isSubagentDirName(dirName) {
  return typeof dirName === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(dirName)
}

/** Walk a chunk chain oldest -> newest. */
export function* iterateCatalogChunks(head) {
  const chunks = []
  for (let chunk = head; chunk !== undefined; chunk = chunk.previous) {
    chunks.push(chunk)
  }
  for (let index = chunks.length - 1; index >= 0; index -= 1) {
    yield chunks[index]
  }
}

/** Count stored facts without materializing them. */
export function countCatalogEntries(state) {
  let total = 0
  for (const chunk of iterateCatalogChunks(state?.head)) {
    total += chunk.values.length
  }
  return total
}

/** Collect the stored facts oldest -> newest; objects are returned by reference. */
export function listCatalogEntries(state) {
  const entries = []
  for (const chunk of iterateCatalogChunks(state?.head)) {
    for (const value of chunk.values) {
      entries.push(value)
    }
  }
  return entries
}

/**
 * Drop catalog entries the caller rejects, preserving order and chunk layout.
 *
 * `ver`, `seq` and `val.inheritedEventCount` stay untouched; only `val.head` changes.
 * Empty chunks are spliced out because `chunkedListSchema` uses `.min(1)`.
 */
export function filterCatalogState(state, keep) {
  const blocks = []
  let total = 0
  for (const chunk of iterateCatalogChunks(state?.head)) {
    total += chunk.values.length
    const values = chunk.values.filter(entry => keep(entry.childId))
    if (values.length > 0) blocks.push(values)
  }
  const kept = blocks.reduce((sum, values) => sum + values.length, 0)
  if (kept === 0) {
    return {
      state: { inheritedEventCount: state.inheritedEventCount },
      dropped: total,
      kept: 0,
    }
  }
  let head
  for (let index = 0; index < blocks.length; index += 1) {
    head = { values: blocks[index], ...(head === undefined ? {} : { previous: head }) }
  }
  return {
    state: { inheritedEventCount: state.inheritedEventCount, head },
    dropped: total - kept,
    kept,
  }
}

/**
 * Re-build a chunk chain over `entries` (oldest first) at the 64-value capacity.
 * Every stored object is carried by reference without altering its fields.
 */
export function chunkCatalogEntries(inheritedEventCount, entries) {
  const blocks = []
  for (let index = 0; index < entries.length; index += CATALOG_CHUNK_CAPACITY) {
    blocks.push(entries.slice(index, index + CATALOG_CHUNK_CAPACITY))
  }
  let head
  for (const values of blocks) {
    head = { values, ...(head === undefined ? {} : { previous: head }) }
  }
  return head === undefined ? { inheritedEventCount } : { inheritedEventCount, head }
}

/**
 * Append the facts of `add` that `base` does not already hold, keeping order.
 * Used to undo a prune from a row backup without losing newly created children.
 */
export function mergeCatalogStates(base, add) {
  const seen = new Set()
  const all = listCatalogEntries(base)
  for (const entry of all) {
    seen.add(entry.childId)
  }
  const added = []
  for (const entry of add) {
    if (typeof entry?.childId !== 'string' || entry.childId === '' || seen.has(entry.childId)) continue
    seen.add(entry.childId)
    all.push(entry)
    added.push(entry.childId)
  }
  if (added.length === 0) return { state: base, added }
  return { state: chunkCatalogEntries(base.inheritedEventCount, all), added }
}

/**
 * Refuse a write that would move the row's watermark or its inherited cut.
 */
export function assertRowInvariants(before, after) {
  if (after.ver !== before.ver) {
    throw new Error(`catalog row ver changed ${before.ver} -> ${after.ver}`)
  }
  if (after.seq !== before.seq) {
    throw new Error(`catalog row seq changed ${String(before.seq)} -> ${String(after.seq)}`)
  }
  const beforeCut = before.val?.inheritedEventCount
  const afterCut = after.val?.inheritedEventCount
  if (afterCut !== beforeCut) {
    throw new Error(`catalog inheritedEventCount changed ${beforeCut} -> ${afterCut}`)
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function optionalService(ctx, serviceName) {
  return typeof ctx?.get === 'function' ? ctx.get(serviceName) : undefined
}

function toJsonValue(value) {
  return JSON.parse(JSON.stringify(value))
}

function notifyProjectionChanged(projections, registration, liveSession, cell, logger) {
  try {
    const wire = registration?.def?.wire
    if (wire === undefined || typeof wire.view !== 'function') return
    const prevView = Array.isArray(cell.views) ? cell.views[1] : undefined
    const nextRawView = wire.view(cell.state)
    cell.views = [prevView, nextRawView]
    const listeners = projections?.listeners
    if (listeners && typeof listeners[Symbol.iterator] === 'function' && !Object.is(prevView, nextRawView)) {
      const parsed = wire.viewSchema !== undefined && typeof wire.viewSchema.parse === 'function'
        ? wire.viewSchema.parse(nextRawView)
        : nextRawView
      for (const listener of listeners) {
        listener(liveSession, CATALOG_KEY, parsed, cell.observedSeq)
      }
    }
  } catch (error) {
    logger?.warn?.(`subagent-cleanup: projection listener notify failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function evictColdObservationCache(sessionQuery, parentId) {
  try {
    const cache = sessionQuery?._observations?.cache
    if (cache && typeof cache.get === 'function' && typeof cache.delete === 'function') {
      const entry = cache.get(parentId)
      if (entry !== undefined && entry.refs === 0) {
        cache.delete(parentId)
      }
    }
  } catch { /* best-effort cache eviction */ }
}

// ---------------------------------------------------------------------------
// Plugin entry point
// ---------------------------------------------------------------------------

export function apply(ctx, rawConfig = {}) {
  const config = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  const home = typeof config.home === 'string' && config.home !== ''
    ? config.home
    : (process.env.DSH_HOME || join(homedir(), '.dsh'))
  const toolList = typeof config.toolList === 'string' && config.toolList !== '' ? config.toolList : 'subagent_list'
  const toolSelf = typeof config.toolSelf === 'string' && config.toolSelf !== '' ? config.toolSelf : 'subagent_cleanup'
  const toolGlobal = typeof config.toolGlobal === 'string' && config.toolGlobal !== '' ? config.toolGlobal : 'subagent_cleanup_global'
  const toolPurge = typeof config.toolPurge === 'string' && config.toolPurge !== '' ? config.toolPurge : 'subagent_purge'
  const routePath = typeof config.routePath === 'string' && config.routePath !== '' ? config.routePath : '/subagent-cleanup/catalog'
  const allowLocalRoute = config.allowLocalRoute !== false
  const catalogPrune = config.pruneCatalogGhosts !== false
  const includeRetiredByDefault = config.includeRetired === true
  const endpointFile = join(home, 'tmp', 'subagent-cleanup-endpoint.json')
  const tombstoneFile = join(home, 'storages', 'subagent-cleanup-tombstones.json')

  const getCache = () => optionalService(ctx, 'sessionProjectionCache')
  const getProjections = () => optionalService(ctx, 'sessionProjections')
  const getSessions = () => optionalService(ctx, 'sessions')
  const getAgents = () => optionalService(ctx, 'agents')
  const getSessionQuery = () => optionalService(ctx, 'sessionQuery')
  const getSchedule = () => optionalService(ctx, 'schedule')

  // ---------------------------------------------------------------------------
  // Persistent tombstone store: survives Host restarts & full log refolds
  // ---------------------------------------------------------------------------

  const tombstones = new Map()
  const reconciledSessions = new WeakSet()

  function loadTombstonesSync() {
    tombstones.clear()
    try {
      const raw = readFileSync(tombstoneFile, 'utf8')
      const parsed = JSON.parse(raw)
      const parents = parsed?.parents
      if (parents && typeof parents === 'object') {
        for (const [parentId, ids] of Object.entries(parents)) {
          if (!Array.isArray(ids)) continue
          const set = new Set(ids.filter(id => isSubagentDirName(id)))
          if (set.size > 0) tombstones.set(parentId, set)
        }
      }
    } catch { /* file does not exist yet or unreadable */ }
  }

  loadTombstonesSync()

  let tombstoneSaveChain = Promise.resolve()
  function saveTombstones() {
    const parents = {}
    for (const [parentId, set] of tombstones.entries()) {
      if (set.size > 0) parents[parentId] = [...set]
    }
    const payload = JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      parents,
    }, null, 2)
    tombstoneSaveChain = tombstoneSaveChain.then(async () => {
      await mkdir(join(home, 'storages'), { recursive: true })
      await writeFile(tombstoneFile, payload, 'utf8')
    }).catch((error) => {
      ctx.logger?.warn?.(`subagent-cleanup: saveTombstones failed: ${error instanceof Error ? error.message : String(error)}`)
    })
    return tombstoneSaveChain
  }

  async function addTombstones(parentId, ids) {
    if (typeof parentId !== 'string' || parentId === '' || !Array.isArray(ids) || ids.length === 0) return false
    let set = tombstones.get(parentId)
    let changed = false
    for (const id of ids) {
      if (!isSubagentDirName(id) || id === parentId) continue
      if (set === undefined) {
        set = new Set()
        tombstones.set(parentId, set)
      }
      if (!set.has(id)) {
        set.add(id)
        changed = true
      }
    }
    if (changed) await saveTombstones()
    return changed
  }

  async function removeTombstones(parentId, ids) {
    if (typeof parentId !== 'string' || parentId === '' || !Array.isArray(ids) || ids.length === 0) return false
    const set = tombstones.get(parentId)
    if (set === undefined) return false
    let changed = false
    for (const id of ids) {
      if (set.delete(id)) changed = true
    }
    if (set.size === 0) tombstones.delete(parentId)
    if (changed) await saveTombstones()
    return changed
  }

  function countTombstones() {
    let total = 0
    for (const set of tombstones.values()) total += set.size
    return total
  }

  async function buildDiskIndex(homeDir) {
    const live = new Set()
    const retired = new Set()
    try {
      for (const entry of await readdir(join(homeDir, 'sessions'), { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        try {
          for (const id of await readdir(join(homeDir, 'sessions', entry.name))) {
            if (isSubagentDirName(id)) live.add(id)
          }
        } catch { /* directory disappeared concurrently */ }
      }
    } catch { /* no sessions root */ }
    try {
      for (const entry of await readdir(join(homeDir, 'tmp'), { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith('subagents-retired-')) continue
        try {
          for (const id of await readdir(join(homeDir, 'tmp', entry.name))) {
            if (isSubagentDirName(id)) retired.add(id)
          }
        } catch { /* directory disappeared concurrently */ }
      }
    } catch { /* no tmp root */ }
    return { live, retired }
  }

  function childRuntimeStatus(childId) {
    const sessionLive = getSessions()?.get(childId) !== undefined
    const agent = getAgents()?.get(childId)
    const agentLive = agent !== undefined
    const agentStatus = agent && typeof agent.status === 'string' ? agent.status : null
    const running = agentStatus === 'running'
    return { sessionLive, agentLive, agentStatus, running }
  }

  function catalogBackupDir() {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    return join(home, 'tmp', `catalog-purge-backup-${stamp}`)
  }

  function readParentCatalogState(parentId) {
    const cacheFace = getCache()
    if (cacheFace === undefined) {
      return { ok: false, error: 'sessionProjectionCache 服务不可用(此 profile 无投影缓存)' }
    }
    let table
    try {
      table = cacheFace.table
    } catch (error) {
      return { ok: false, error: `投影缓存表不可用: ${error instanceof Error ? error.message : String(error)}` }
    }
    const record = table.get(parentId)
    if (record === undefined) return { ok: false, error: `没有父会话 ${parentId} 的投影记录` }
    const row = record.rows?.[CATALOG_KEY]
    if (row === undefined) return { ok: false, error: `父会话 ${parentId} 的投影里没有 ${CATALOG_KEY} 行(没有子代理)` }

    const projections = getProjections()
    const registration = projections?.registrations?.get(CATALOG_KEY)
    const liveSession = getSessions()?.get(parentId)
    const cell = liveSession === undefined ? undefined : registration?.cells?.get(liveSession)
    const state = cell?.state ?? row.val
    return {
      ok: true,
      cacheFace,
      table,
      record,
      row,
      projections,
      registration,
      liveSession,
      cell,
      state,
    }
  }

  function extractSessionTitle(record, liveSession) {
    try {
      const titleReg = getProjections()?.registrations?.get('title')
      const liveTitle = liveSession !== undefined ? titleReg?.cells?.get(liveSession)?.state : undefined
      if (typeof liveTitle === 'string' && liveTitle.trim() !== '') return liveTitle.trim()
      const diskTitle = record?.rows?.title?.val
      if (typeof diskTitle === 'string' && diskTitle.trim() !== '') return diskTitle.trim()
    } catch { /* ignore */ }
    return null
  }

  async function inspectParent(parentId, preindexedDirs = null) {
    const read = readParentCatalogState(parentId)
    if (!read.ok) return read
    const disk = await buildDiskIndex(home)
    const dirById = preindexedDirs ?? trashOps.indexSubagentDirs(home)
    const entries = listCatalogEntries(read.state)
    const items = entries.map(entry => {
      const rt = childRuntimeStatus(entry.childId)
      const dirInfo = dirById.get(entry.childId)
      return {
        id: entry.childId,
        label: typeof entry.label === 'string' ? entry.label : null,
        name: typeof entry.name === 'string' ? entry.name : null,
        mode: typeof entry.mode === 'string' ? entry.mode : null,
        createdAt: typeof entry.childCreatedAt === 'number' ? entry.childCreatedAt : null,
        dirExists: disk.live.has(entry.childId),
        retiredExists: disk.retired.has(entry.childId),
        sizeBytes: dirInfo?.size ?? 0,
        filesCount: dirInfo?.files ?? 0,
        sessionLive: rt.sessionLive,
        agentLive: rt.agentLive,
        agentStatus: rt.agentStatus,
        running: rt.running,
      }
    })
    return {
      ok: true,
      parent: parentId,
      title: extractSessionTitle(read.record, read.liveSession),
      live: read.liveSession !== undefined,
      cellSync: read.cell !== undefined,
      ver: read.row.ver,
      seq: read.row.seq,
      entries: items.length,
      items,
    }
  }

  function listParents() {
    const cacheFace = getCache()
    if (cacheFace === undefined) {
      return { ok: false, error: 'sessionProjectionCache 服务不可用(此 profile 无投影缓存)' }
    }
    let table
    try {
      table = cacheFace.table
    } catch (error) {
      return { ok: false, error: `投影缓存表不可用: ${error instanceof Error ? error.message : String(error)}` }
    }
    const sessionsFace = getSessions()
    const reg = getProjections()?.registrations?.get(CATALOG_KEY)
    const parents = []
    for (const [id, record] of table.entries()) {
      const row = record?.rows?.[CATALOG_KEY]
      if (row === undefined) continue
      const liveSession = sessionsFace?.get(id)
      const cell = liveSession === undefined ? undefined : reg?.cells?.get(liveSession)
      const count = countCatalogEntries(cell?.state ?? row.val)
      parents.push({
        id,
        title: extractSessionTitle(record, liveSession),
        isMain: id.startsWith('session-'),
        live: liveSession !== undefined,
        ver: row.ver,
        seq: row.seq,
        entries: count,
      })
    }
    parents.sort((a, b) => b.entries - a.entries || b.seq - a.seq)
    return { ok: true, parents }
  }

  function listMainSessionsSummary() {
    const cacheFace = getCache()
    if (cacheFace === undefined) return []
    let table
    try {
      table = cacheFace.table
    } catch {
      return []
    }
    const sessionsFace = getSessions()
    const reg = getProjections()?.registrations?.get(CATALOG_KEY)
    const out = []
    for (const [id, record] of table.entries()) {
      if (!id.startsWith('session-')) continue
      const liveSession = sessionsFace?.get(id)
      const row = record?.rows?.[CATALOG_KEY]
      const cell = liveSession === undefined ? undefined : reg?.cells?.get(liveSession)
      const entries = row ? countCatalogEntries(cell?.state ?? row.val) : 0
      out.push({
        id,
        title: extractSessionTitle(record, liveSession),
        live: liveSession !== undefined,
        entries,
      })
    }
    out.sort((a, b) => Number(b.live) - Number(a.live) || b.entries - a.entries)
    return out
  }

  /**
   * Apply one edit to a parent's `subagentCatalog` row, cell first.
   */
  async function editCatalogRow(parentId, edit, applyWrite) {
    const read = readParentCatalogState(parentId)
    if (!read.ok) return { ok: false, error: read.error }

    const { cacheFace, table, record, row, projections, registration, liveSession, cell } = read
    if (row.ver !== CATALOG_STATE_VERSION) {
      return { ok: false, error: `${CATALOG_KEY} 行版本 ${row.ver} ≠ ${String(CATALOG_STATE_VERSION)}，不动它(留给宿主整键重折)` }
    }
    if (liveSession !== undefined && cell === undefined) {
      return {
        ok: false,
        error: `${parentId} 是活会话但拿不到它的 ${CATALOG_KEY} cell —— 写了也会被下次 flush 盖回去，停手`,
        live: true,
        cellSync: false,
      }
    }

    const before = cell?.state ?? row.val
    const outcome = edit(before)

    const schema = registration?.def?.stateSchema
    if (schema !== undefined && typeof schema.parse === 'function') {
      try {
        schema.parse(outcome.state)
      } catch (error) {
        return {
          ok: false,
          error: `改完的状态不合 ${CATALOG_KEY} 的 schema，拒绝写入: ${error instanceof Error ? error.message : String(error)}`,
        }
      }
    }

    const result = {
      ok: true,
      parent: parentId,
      live: liveSession !== undefined,
      cellSync: cell !== undefined,
      applied: false,
      before: countCatalogEntries(before),
      after: countCatalogEntries(outcome.state),
      dropped: outcome.droppedIds,
      added: outcome.addedIds,
      backup: null,
      wrote: 'none',
    }
    if (outcome.missingIds !== undefined && outcome.missingIds.length > 0) {
      result.missing = outcome.missingIds
    }
    if (outcome.noop) return toJsonValue(result)

    if (applyWrite) {
      try {
        const dir = catalogBackupDir()
        await mkdir(dir, { recursive: true })
        const file = join(dir, `${parentId}.json`)
        await writeFile(file, JSON.stringify({ identity: record.identity, row, replaced: before }, null, 2), 'utf8')
        result.backup = file
      } catch (error) {
        return { ok: false, error: `备份投影行失败，什么都没写: ${error instanceof Error ? error.message : String(error)}` }
      }
      try {
        assertRowInvariants(row, { ver: row.ver, seq: row.seq, val: outcome.state })
        if (cell !== undefined && liveSession !== undefined) {
          cell.state = outcome.state
          cell.views = [void 0, void 0]
          await cacheFace.write(liveSession)
          notifyProjectionChanged(projections, registration, liveSession, cell, ctx.logger)
          result.wrote = 'live-cell+disk'
        } else {
          await table.put(parentId, {
            identity: record.identity,
            rows: { ...record.rows, [CATALOG_KEY]: { ...row, val: outcome.state } },
          })
          evictColdObservationCache(getSessionQuery(), parentId)
          result.wrote = 'domain-table'
        }
      } catch (error) {
        return toJsonValue({
          ok: false,
          error: `写投影行失败: ${error instanceof Error ? error.message : String(error)}`,
          backup: result.backup,
        })
      }
      result.applied = true
    }
    return toJsonValue(result)
  }

  /** Drop ghost entries across one or all parent sessions. */
  async function pruneCatalogGhosts(options) {
    const cacheFace = getCache()
    if (cacheFace === undefined) {
      return { ok: false, error: 'sessionProjectionCache 服务不可用(此 profile 无投影缓存),只能人工处理' }
    }
    let table
    try {
      table = cacheFace.table
    } catch (error) {
      return { ok: false, error: `投影缓存表不可用: ${error instanceof Error ? error.message : String(error)}` }
    }

    const disk = await buildDiskIndex(home)
    const keep = (childId) => disk.live.has(childId) || (!options.includeRetired && disk.retired.has(childId))
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backupDir = join(home, 'tmp', `catalog-prune-backup-${stamp}`)
    const outcome = {
      ok: true,
      apply: options.apply,
      directoryMutation: DIRECTORY_MUTATION,
      parentsScanned: 0,
      parentsChanged: 0,
      ghostsPlanned: 0,
      ghostsDropped: 0,
      retiredHeld: 0,
      skippedByReason: {},
      plannedIds: [],
      changedParents: [],
      backupDir: null,
      failures: 0,
      failureDetails: [],
    }
    const bump = (reason) => {
      outcome.skippedByReason[reason] = (outcome.skippedByReason[reason] ?? 0) + 1
    }
    const projections = getProjections()
    const registration = projections?.registrations?.get(CATALOG_KEY)
    const sessionsFace = getSessions()

    for (const [parentId, record] of table.entries()) {
      if (options.onlyParent !== undefined && parentId !== options.onlyParent) continue
      outcome.parentsScanned += 1
      const row = record?.rows?.[CATALOG_KEY]
      if (row === undefined) continue
      if (row.ver !== CATALOG_STATE_VERSION) {
        bump('catalog-version-mismatch')
        continue
      }

      const live = sessionsFace?.get(parentId)
      const cell = live === undefined ? undefined : registration?.cells?.get(live)
      if (live !== undefined && cell === undefined) {
        bump('live-no-cell')
        continue
      }

      const before = cell?.state ?? row.val
      for (const chunk of iterateCatalogChunks(before?.head)) {
        for (const entry of chunk.values) {
          if (!disk.live.has(entry.childId) && disk.retired.has(entry.childId) && !options.includeRetired) {
            outcome.retiredHeld += 1
          }
        }
      }

      const filtered = filterCatalogState(before, keep)
      if (filtered.dropped === 0) continue

      const droppedIds = []
      for (const chunk of iterateCatalogChunks(before?.head)) {
        for (const entry of chunk.values) {
          if (!keep(entry.childId)) droppedIds.push(entry.childId)
        }
      }

      const schema = registration?.def?.stateSchema
      if (schema !== undefined && typeof schema.parse === 'function') {
        try {
          schema.parse(filtered.state)
        } catch (error) {
          outcome.failures += 1
          outcome.failureDetails.push(`${parentId}: schema validation failed (${error instanceof Error ? error.message : String(error)})`)
          continue
        }
      }

      outcome.ghostsPlanned += filtered.dropped
      outcome.plannedIds.push(...droppedIds)
      if (!options.apply) continue

      try {
        await mkdir(backupDir, { recursive: true })
        await writeFile(join(backupDir, `${parentId}.json`), JSON.stringify({ identity: record.identity, row, replaced: before }, null, 2), 'utf8')
        outcome.backupDir = backupDir
      } catch (error) {
        outcome.failures += 1
        outcome.failureDetails.push(`${parentId}: 备份失败,跳过 (${error instanceof Error ? error.message : String(error)})`)
        continue
      }

      try {
        const nextRecord = {
          identity: record.identity,
          rows: { ...record.rows, [CATALOG_KEY]: { ...row, val: filtered.state } },
        }
        assertRowInvariants(row, nextRecord.rows[CATALOG_KEY])
        if (cell !== undefined && live !== undefined) {
          cell.state = filtered.state
          cell.views = [void 0, void 0]
          await cacheFace.write(live)
          notifyProjectionChanged(projections, registration, live, cell, ctx.logger)
        } else {
          await table.put(parentId, nextRecord)
          evictColdObservationCache(getSessionQuery(), parentId)
        }
        outcome.parentsChanged += 1
        outcome.ghostsDropped += filtered.dropped
        outcome.changedParents.push(parentId)
        await addTombstones(parentId, droppedIds)
      } catch (error) {
        outcome.failures += 1
        outcome.failureDetails.push(`${parentId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    if (outcome.failures > 0) outcome.ok = false
    return toJsonValue(outcome)
  }

  /** Drop exactly these child ids from one parent's catalog row. */
  async function pruneIds(parentId, ids, applyWrite, options = {}) {
    const cleanIds = ids.filter(id => typeof id === 'string' && id !== '')
    if (cleanIds.length === 0) return { ok: false, error: 'ids 是空的' }
    if (cleanIds.includes(parentId)) return { ok: false, error: 'parent 不能出现在 ids 里' }
    if (cleanIds.some(id => id.startsWith('session-'))) {
      return { ok: false, error: 'ids 不能包含主会话 id(session- 前缀)' }
    }

    const allowLiveChildren = options.allowLiveChildren === true
    const blocked = []
    for (const id of cleanIds) {
      const st = childRuntimeStatus(id)
      if (st.running || (!allowLiveChildren && st.sessionLive)) {
        blocked.push({ id, ...st })
      }
    }
    if (blocked.length > 0) {
      return toJsonValue({
        ok: false,
        error: `有 ${blocked.length} 个子代理正在运行或处于活跃会话中，拒绝删除(先等它结束)`,
        activeChildren: blocked,
      })
    }

    const drop = new Set(cleanIds)
    const edited = await editCatalogRow(parentId, (before) => {
      const filtered = filterCatalogState(before, childId => !drop.has(childId))
      const droppedIds = []
      for (const entry of listCatalogEntries(before)) {
        if (drop.has(entry.childId)) droppedIds.push(entry.childId)
      }
      const found = new Set(droppedIds)
      return {
        state: filtered.state,
        droppedIds,
        addedIds: [],
        missingIds: [...drop].filter(id => !found.has(id)),
        noop: filtered.dropped === 0,
      }
    }, applyWrite)
    if (applyWrite && edited.ok === true && Array.isArray(edited.dropped) && edited.dropped.length > 0) {
      await addTombstones(parentId, edited.dropped)
    }
    return edited
  }

  /** Put facts back into one parent's catalog row (the undo side of a prune). */
  async function restoreEntries(parentId, entries, applyWrite) {
    if (!Array.isArray(entries) || entries.length === 0) return { ok: false, error: 'entries 是空的' }
    if (applyWrite) {
      await removeTombstones(parentId, entries.map(e => e?.childId).filter(id => typeof id === 'string'))
    }
    return editCatalogRow(parentId, (before) => {
      const merged = mergeCatalogStates(before, entries)
      return { state: merged.state, droppedIds: [], addedIds: merged.added, noop: merged.added.length === 0 }
    }, applyWrite)
  }

  /** Drop cold child sessions' own projection-cache records from memory & disk. */
  async function dropChildCache(ids) {
    const cacheFace = getCache()
    if (cacheFace === undefined) return { ok: false, error: 'sessionProjectionCache 服务不可用' }
    let table
    try {
      table = cacheFace.table
    } catch (error) {
      return { ok: false, error: `投影缓存表不可用: ${error instanceof Error ? error.message : String(error)}` }
    }
    const dropped = []
    const skippedLive = []
    const rejected = []
    for (const id of ids) {
      if (!isSubagentDirName(id)) {
        rejected.push(id)
        continue
      }
      const rt = childRuntimeStatus(id)
      if (rt.sessionLive || rt.agentLive || rt.running) {
        skippedLive.push(id)
        continue
      }
      if (table.get(id) !== undefined) {
        if (typeof table.delete === 'function') {
          await table.delete(id)
          dropped.push(id)
        }
      }
    }
    return toJsonValue({ ok: true, dropped, skippedLive, rejected })
  }

  /** Restore child sessions' own projection-cache records back into memory & disk. */
  async function restoreChildCache(records) {
    const cacheFace = getCache()
    if (cacheFace === undefined) return { ok: false, error: 'sessionProjectionCache 服务不可用' }
    let table
    try {
      table = cacheFace.table
    } catch (error) {
      return { ok: false, error: `投影缓存表不可用: ${error instanceof Error ? error.message : String(error)}` }
    }
    const restored = []
    const skippedLive = []
    const rejected = []
    for (const item of records) {
      const id = item?.id
      const record = item?.record
      if (!isSubagentDirName(id) || record === null || typeof record !== 'object') {
        rejected.push(String(id ?? ''))
        continue
      }
      const rt = childRuntimeStatus(id)
      if (rt.sessionLive || rt.agentLive || rt.running) {
        skippedLive.push(id)
        continue
      }
      await table.put(id, record)
      restored.push(id)
    }
    return toJsonValue({ ok: true, restored, skippedLive, rejected })
  }

  // ---------------------------------------------------------------------------
  // Host-only UI operations (trash, overview, scheduled light reminder)
  // Never exposed to model tools; reachable only via the gated loopback route.
  // ---------------------------------------------------------------------------

  async function reminderGet() {
    const schedule = getSchedule()
    if (schedule === undefined || typeof schedule.catalog !== 'function') {
      return toJsonValue({ ok: true, available: false, enabled: false })
    }
    try {
      const tasks = await schedule.catalog()
      const active = tasks.find(t => t?.status === 'active' && typeof t.title === 'string' && t.title.startsWith(REMINDER_TITLE_PREFIX))
      if (!active) {
        return toJsonValue({ ok: true, available: true, enabled: false })
      }
      const matchMin = /阈值≥(\d+)条/.exec(active.title)
      const minCount = matchMin ? Number(matchMin[1]) : 3
      const hhmm = typeof active.time === 'string' ? active.time.slice(0, 5) : '21:30'
      return toJsonValue({
        ok: true,
        available: true,
        enabled: true,
        taskId: active.id,
        sessionId: active.sessionId,
        frequency: active.kind === 'weekly' ? 'weekly' : 'daily',
        time: hhmm,
        weekdays: Array.isArray(active.weekdays) ? active.weekdays : [5],
        timeZone: active.timeZone || 'Asia/Shanghai',
        minCount,
        nextRunAt: active.scheduledAt ?? null,
      })
    } catch (error) {
      return toJsonValue({ ok: false, available: true, error: error instanceof Error ? error.message : String(error) })
    }
  }

  async function reminderSet(body) {
    const schedule = getSchedule()
    if (schedule === undefined || typeof schedule.catalog !== 'function' || typeof schedule.create !== 'function' || typeof schedule.delete !== 'function') {
      return { ok: false, error: '当前 profile 未加载 schedule 服务，无法设置定时提醒' }
    }
    const existing = await schedule.catalog()
    for (const task of existing) {
      if (typeof task?.title === 'string' && task.title.startsWith(REMINDER_TITLE_PREFIX)) {
        await schedule.delete({ id: task.id, sessionId: task.sessionId })
      }
    }
    if (body.enabled !== true) {
      return toJsonValue({ ok: true, available: true, enabled: false })
    }

    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
    if (!sessionId.startsWith('session-')) {
      return { ok: false, error: '请选择一个有效的主会话 (session- 前缀)' }
    }
    const rawTime = typeof body.time === 'string' ? body.time.trim() : '21:30'
    if (!/^\d{2}:\d{2}(:\d{2})?$/.test(rawTime)) {
      return { ok: false, error: `时间格式无效 (${rawTime})，应为 HH:mm` }
    }
    const hhmmss = rawTime.length === 5 ? `${rawTime}:00` : rawTime
    const timeZone = typeof body.timeZone === 'string' && body.timeZone.trim() !== ''
      ? body.timeZone.trim()
      : (Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai')
    const frequency = body.frequency === 'weekly' ? 'weekly' : 'daily'
    const weekdays = Array.isArray(body.weekdays)
      ? body.weekdays.map(Number).filter(d => Number.isInteger(d) && d >= 1 && d <= 7)
      : [5]
    if (frequency === 'weekly' && weekdays.length === 0) {
      return { ok: false, error: '按周提醒至少需要选择一天' }
    }
    const minCountRaw = Number(body.minCount)
    const minCount = Number.isInteger(minCountRaw) && minCountRaw >= 1 && minCountRaw <= 500 ? minCountRaw : 3
    const title = `${REMINDER_TITLE_PREFIX} 阈值≥${minCount}条`
    const prompt = [
      `请只读调用 ${toolList} 检查当前各会话的子代理数量与状态。严禁删除或修改任何文件。`,
      `若已结束且可清理的子代理数量达到 ${minCount} 个以上，请用两三句话简短汇总各会话的数量与建议，提醒我前往「设置 → 子代理总览」手动勾选清除；`,
      `如果数量不足 ${minCount} 个，只需简短告诉我目前子代理很干净、无需清理。`,
    ].join('')

    const payload = frequency === 'weekly'
      ? { title, prompt, weekly: { time: hhmmss, time_zone: timeZone, weekdays } }
      : { title, prompt, daily: { time: hhmmss, time_zone: timeZone } }

    const created = await schedule.create(sessionId, payload)
    return toJsonValue({
      ok: true,
      available: true,
      enabled: true,
      taskId: created.id,
      sessionId,
      frequency,
      time: hhmmss.slice(0, 5),
      weekdays,
      timeZone,
      minCount,
      nextRunAt: created.scheduledAt ?? null,
    })
  }

  async function buildOverview() {
    const listed = listParents()
    if (!listed.ok) return listed
    const dirById = trashOps.indexSubagentDirs(home)
    const parents = []
    let totalSubagents = 0
    let runningCount = 0
    let ghostCount = 0
    let cleanableCount = 0
    let totalBytes = 0

    for (const p of listed.parents) {
      if (p.entries === 0) continue
      const detail = await inspectParent(p.id, dirById)
      if (!detail.ok || detail.entries === 0) continue
      parents.push(detail)
      for (const item of detail.items) {
        totalSubagents += 1
        totalBytes += Number(item.sizeBytes) || 0
        if (item.running) runningCount += 1
        if (!item.dirExists) ghostCount += 1
        if (!item.running && !item.sessionLive) cleanableCount += 1
      }
    }

    const trash = trashOps.listTrashBatches(home)
    const reminder = await reminderGet()
    const mainSessions = listMainSessionsSummary()
    return toJsonValue({
      ok: true,
      plugin: name,
      version: PLUGIN_VERSION,
      home,
      parents,
      mainSessions,
      trash,
      reminder,
      summary: {
        parentCount: parents.length,
        totalSubagents,
        runningCount,
        ghostCount,
        cleanableCount,
        totalBytes,
        trashCount: trash.length,
        tombstoneCount: countTombstones(),
      },
    })
  }

  async function handleDeleteToTrash(body) {
    const parentId = typeof body.parent === 'string' ? body.parent : ''
    if (parentId === '') return { ok: false, error: 'missing parent' }
    const ids = Array.isArray(body.ids) ? body.ids.filter(id => typeof id === 'string' && id !== '') : []
    if (ids.length === 0) return { ok: false, error: 'ids 是空的' }
    if (ids.includes(parentId)) return { ok: false, error: 'parent 不能出现在 ids 里' }
    if (ids.some(id => id.startsWith('session-'))) {
      return { ok: false, error: 'ids 不能包含主会话 id(session- 前缀)' }
    }

    const read = readParentCatalogState(parentId)
    if (!read.ok) return { ok: false, error: read.error }
    if (read.row.ver !== CATALOG_STATE_VERSION) {
      return { ok: false, error: `${CATALOG_KEY} 行版本 ${read.row.ver} ≠ ${String(CATALOG_STATE_VERSION)}，不动它` }
    }
    if (read.liveSession !== undefined && read.cell === undefined) {
      return {
        ok: false,
        error: `${parentId} 是活会话但拿不到它的 ${CATALOG_KEY} cell，停手不搬移任何文件`,
        live: true,
        cellSync: false,
      }
    }

    const allowLiveChildren = body.allowLiveChildren === true
    const isProtected = (id) => {
      const rt = childRuntimeStatus(id)
      return rt.running || (!allowLiveChildren && rt.sessionLive)
    }

    const entryMeta = new Map()
    for (const e of listCatalogEntries(read.state)) {
      entryMeta.set(e.childId, {
        name: e.name ?? null,
        label: e.label ?? null,
        createdAt: e.childCreatedAt ?? null,
        timeFrom: 'ui-select',
      })
    }

    let collected
    try {
      collected = await trashOps.collectTargetPlaces(home, ids, {
        includeDescendants: body.includeDescendants !== false,
        isProtected,
        entryMeta,
      })
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }

    if (collected.blocked.length > 0) {
      return toJsonValue({
        ok: false,
        error: `有 ${collected.blocked.length} 个子代理正在运行或处于活跃会话中，已拦截保护`,
        activeChildren: collected.blocked,
      })
    }

    let moved
    try {
      moved = trashOps.moveTargetsToTrash({
        home,
        parentId,
        parentRecordPath: trashOps.projPath(home, parentId),
        parentRow: read.row,
        targets: collected.targets,
      })
    } catch (error) {
      return toJsonValue({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        trashDir: error?.trashDir ?? null,
      })
    }

    const pruned = await pruneIds(parentId, moved.allDroppedIds, true, { allowLiveChildren })
    if (pruned.ok !== true) {
      return toJsonValue({
        ok: false,
        error: `目录已移入回收站，但剪投影失败: ${pruned.error}`,
        trashDir: moved.trashDir,
      })
    }

    let childCacheDropped = 0
    if (moved.allDroppedIds.length > 0) {
      const dc = await dropChildCache(moved.allDroppedIds)
      childCacheDropped = Array.isArray(dc.dropped) ? dc.dropped.length : 0
    }

    return toJsonValue({
      ...pruned,
      trashDir: moved.trashDir,
      movedCount: moved.movedCount,
      childCacheDropped,
    })
  }

  async function handleRestoreTrash(body) {
    const trashName = typeof body.trashName === 'string' ? body.trashName.trim() : ''
    if (
      trashName === ''
      || trashName.includes('/')
      || trashName.includes('\\')
      || trashName.includes('..')
      || !trashName.startsWith('subagent-trash-')
    ) {
      return { ok: false, error: '无效的 trashName（必须为 subagent-trash-* 单段目录名）' }
    }
    const tmpRoot = resolve(home, 'tmp')
    const targetDir = resolve(tmpRoot, trashName)
    if (!targetDir.startsWith(tmpRoot)) {
      return { ok: false, error: '路径越界，拒绝恢复' }
    }

    let restored
    try {
      restored = trashOps.restoreTrashFiles(targetDir)
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }

    let parentRestored = null
    if (restored.parentRowBackup && restored.manifest?.parentSession) {
      const val = restored.parentRowBackup?.val
      const entries = val && val.head ? listCatalogEntries(val) : []
      if (entries.length > 0) {
        parentRestored = await restoreEntries(restored.manifest.parentSession, entries, true)
      }
    }

    let childCacheRestored = 0
    if (restored.childRecords.length > 0) {
      const cr = await restoreChildCache(restored.childRecords)
      childCacheRestored = Array.isArray(cr.restored) ? cr.restored.length : 0
    }

    return toJsonValue({
      ok: true,
      trashName,
      parentSession: restored.manifest?.parentSession ?? null,
      restoredPlaces: restored.restoredPlaces,
      skippedPlaces: restored.skippedPlaces,
      parentRestored,
      childCacheRestored,
    })
  }

  // ---------------------------------------------------------------------------
  // Loopback HTTP route for the local CLI & settings UI
  // ---------------------------------------------------------------------------

  function sendJson(res, status, payload) {
    try {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      res.end(`${JSON.stringify(payload)}\n`)
    } catch { /* caller already dropped the socket */ }
  }

  async function readJsonObject(req) {
    const chunks = []
    let size = 0
    for await (const raw of req) {
      const chunk = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw
      size += chunk.length
      if (size > 16 * 1024 * 1024) throw new Error('请求体过大(>16MB)')
      chunks.push(chunk)
    }
    const text = Buffer.concat(chunks).toString('utf8').trim()
    if (text === '') return {}
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('请求体必须是 JSON 对象')
    }
    return parsed
  }

  async function handleCatalogRoute(body) {
    const op = typeof body.op === 'string' ? body.op : 'status'
    if (op === 'status') {
      const parentId = typeof body.parent === 'string' ? body.parent : ''
      const cacheFace = getCache()
      let entries = null
      let live = null
      if (parentId !== '' && cacheFace !== undefined) {
        const read = readParentCatalogState(parentId)
        if (read.ok) {
          entries = countCatalogEntries(read.state)
          live = read.liveSession !== undefined
        } else {
          live = getSessions()?.get(parentId) !== undefined
        }
      }
      return toJsonValue({
        ok: true,
        plugin: name,
        version: PLUGIN_VERSION,
        route: routePath,
        directoryMutation: DIRECTORY_MUTATION,
        cache: cacheFace !== undefined,
        parent: parentId === '' ? null : parentId,
        entries,
        live,
        tombstoneCount: countTombstones(),
      })
    }
    if (op === 'list-parents') {
      return toJsonValue(listParents())
    }
    if (op === 'overview') {
      return buildOverview()
    }
    if (op === 'delete-to-trash') {
      return handleDeleteToTrash(body)
    }
    if (op === 'prune-ghosts') {
      return pruneCatalogGhosts({
        apply: true,
        includeRetired: body.includeRetired === true,
        onlyParent: typeof body.parent === 'string' && body.parent !== '' ? body.parent : undefined,
      })
    }
    if (op === 'list-trash') {
      return toJsonValue({ ok: true, trash: trashOps.listTrashBatches(home) })
    }
    if (op === 'restore-trash') {
      return handleRestoreTrash(body)
    }
    if (op === 'reminder-get') {
      return reminderGet()
    }
    if (op === 'reminder-set') {
      return reminderSet(body)
    }
    if (op === 'list') {
      const parentId = typeof body.parent === 'string' ? body.parent : ''
      if (parentId === '') return { ok: false, error: 'missing parent' }
      return toJsonValue(await inspectParent(parentId))
    }
    if (op === 'drop-child-cache') {
      const ids = Array.isArray(body.ids) ? body.ids.filter(id => typeof id === 'string') : []
      return dropChildCache(ids)
    }
    if (op === 'restore-child-cache') {
      const records = Array.isArray(body.records) ? body.records : []
      return restoreChildCache(records)
    }

    const parentId = typeof body.parent === 'string' ? body.parent : ''
    if (parentId === '') return { ok: false, error: 'missing parent' }
    const applyWrite = body.apply !== false
    if (op === 'prune') {
      const ids = Array.isArray(body.ids) ? body.ids.filter(id => typeof id === 'string') : []
      return pruneIds(parentId, ids, applyWrite, { allowLiveChildren: body.allowLiveChildren === true })
    }
    if (op === 'restore') {
      const row = body.row !== null && typeof body.row === 'object' ? body.row : undefined
      const val = row?.val !== null && typeof row?.val === 'object' ? row.val : undefined
      const entries = val === undefined || val.head === undefined ? [] : listCatalogEntries(val)
      return restoreEntries(parentId, entries, applyWrite)
    }
    return { ok: false, error: `不认识的 op: ${op}` }
  }

  async function purgeRouteHandler(req, res) {
    try {
      if ((req.method ?? '').toUpperCase() !== 'POST') {
        sendJson(res, 405, { ok: false, error: `method not allowed: ${String(req.method)}` })
        return
      }
      if (req.headers[ROUTE_HEADER] === undefined) {
        sendJson(res, 403, { ok: false, error: `missing ${ROUTE_HEADER} header` })
        return
      }
      const origin = req.headers.origin
      if (typeof origin === 'string' && origin !== '' && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(origin)) {
        sendJson(res, 403, { ok: false, error: `cross-origin not allowed: ${origin}` })
        return
      }
      const body = await readJsonObject(req)
      const result = await handleCatalogRoute(body)
      sendJson(res, result.ok === true ? 200 : 400, result)
    } catch (error) {
      sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  async function writeEndpointMarker(origin, alive) {
    try {
      await mkdir(join(home, 'tmp'), { recursive: true })
      await writeFile(endpointFile, JSON.stringify({
        plugin: name,
        version: PLUGIN_VERSION,
        pid: process.pid,
        origin,
        route: routePath,
        updatedAt: new Date().toISOString(),
        alive,
      }, null, 2), 'utf8')
    } catch (error) {
      ctx.logger?.warn?.(`subagent-cleanup: failed to write endpoint marker: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  if (allowLocalRoute && typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['webServer'], (scope) => {
        const web = optionalService(scope, 'webServer')
        if (web === undefined || typeof web.register !== 'function') {
          ctx.logger?.info?.('subagent-cleanup: no webServer in this profile; the CLI route stays off')
          return
        }
        const dispose = web.register({ kind: 'exact', path: routePath, handler: purgeRouteHandler })
        let origin = null
        try {
          if (typeof web.getOrigin === 'function') origin = web.getOrigin()
        } catch { /* webServer not bound yet */ }
        if (origin !== null) {
          void writeEndpointMarker(origin, true)
        }
        scope.effect?.(() => () => {
          dispose()
          if (origin !== null) {
            void writeEndpointMarker(origin, false)
          }
        }, 'subagent-cleanup: catalog route')
        ctx.logger?.info?.(`subagent-cleanup: catalog route ready at ${routePath}`)
      })
    } catch (error) {
      ctx.logger?.warn?.(`subagent-cleanup: catalog route not registered: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // ---------------------------------------------------------------------------
  // System prompt & model tools
  // ---------------------------------------------------------------------------

  ctx.systemPrompt?.section?.({
    name: 'tool:subagent-cleanup',
    order: SECTION_ORDER,
    text: (context) => {
      const hasAny = ctx.tools?.get?.(toolList, context?.scope) !== undefined
        || ctx.tools?.get?.(toolSelf, context?.scope) !== undefined
        || ctx.tools?.get?.(toolGlobal, context?.scope) !== undefined
        || ctx.tools?.get?.(toolPurge, context?.scope) !== undefined
      if (!hasAny) return ''
      return [
        `${toolList} 用于只读查看父会话的子代理列表与运行/目录状态。`,
        `${toolSelf} 治的是"子智能体列表里的幽灵条目":子会话目录早就不在、条目却还赖在列表里、点开报会话不存在。`,
        `- 所有模型工具**永远不移动、不删除任何会话目录**(删目录只会让幽灵更多),只编辑父会话投影里的 subagentCatalog 行。`,
        `- 默认 dry-run(只出清单)。要把结果落盘必须先经用户当场确认再传 apply:true。`,
        `- ${toolPurge} 按「创建时间早于 olderThanMs 且目录已不在」剪条目,同样同步宿主内存 cell,不用重启即刻生效。`,
        `- 完整的"移目录入可撤回 trash + 同步剪投影 + 撤回"请用命令行脚本 \`cli\\subagent-clean.mjs\`。`,
      ].join('\n')
    },
  })

  const jsonOutput = {
    schema: { type: 'object', additionalProperties: true },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  }

  ctx.tools.register({
    name: toolList,
    description: '只读列出父会话的子代理条目及状态（是否仍在运行、目录是否存在）。不传 parent 时列出所有含子代理的父会话。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        parent: { type: 'string', description: '可选：父会话 id（session- 前缀）；省略则列出所有父会话摘要' },
      },
    },
    output: jsonOutput,
    isConcurrencySafe: () => true,
    async execute(args) {
      const parent = typeof args?.parent === 'string' && args.parent !== '' ? args.parent : undefined
      if (parent === undefined) return toJsonValue(listParents())
      return toJsonValue(await inspectParent(parent))
    },
  })

  ctx.tools.register({
    name: toolSelf,
    description:
      '子智能体列表里的幽灵条目清理：子会话目录早就不在、条目还赖在列表里、点开报会话不存在时用。'
      + '唯一动作是剪父会话投影里 subagentCatalog 那一行的条目，永远不移动、不删除任何会话目录。'
      + '默认 dry-run 只出清单；要落盘必须先经用户当场确认再传 apply:true。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        apply: { type: 'boolean', description: '真正写入（默认 false = 只出清单）。写入仅限父会话投影行' },
        includeRetired: { type: 'boolean', description: '连 tmp/subagents-retired-* 里（可搬回）的条目一起剪掉，默认 false' },
        parent: { type: 'string', description: '只处理这一个父会话（session- 前缀）；省略 = 扫全部父会话' },
      },
    },
    output: jsonOutput,
    isConcurrencySafe: () => false,
    async execute(args) {
      if (args?.apply === true && !catalogPrune) {
        return { ok: false, error: '配置里 pruneCatalogGhosts 关着,拒绝写入(去掉 apply 可继续出清单)' }
      }
      const parent = typeof args?.parent === 'string' && args.parent !== '' ? args.parent : undefined
      if (parent !== undefined && !parent.startsWith('session-')) {
        return { ok: false, error: 'parent 必须是主会话 id(session- 前缀),子agent id 不可作为 parent' }
      }
      return pruneCatalogGhosts({
        apply: args?.apply === true,
        includeRetired: args?.includeRetired === true || includeRetiredByDefault,
        onlyParent: parent,
      })
    },
  })

  ctx.tools.register({
    name: toolGlobal,
    description: `${toolSelf} 的兼容旧别名（等同：只剪幽灵条目，不动目录）。新会话请直接用 ${toolSelf}。`,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        apply: { type: 'boolean', description: `同 ${toolSelf}（默认 false = 只出清单）` },
        includeRetired: { type: 'boolean', description: `同 ${toolSelf}（默认 false）` },
        parent: { type: 'string', description: `同 ${toolSelf}` },
      },
    },
    output: jsonOutput,
    isConcurrencySafe: () => false,
    async execute(args) {
      if (args?.apply === true && !catalogPrune) {
        return { ok: false, error: '配置里 pruneCatalogGhosts 关着,拒绝写入' }
      }
      const parent = typeof args?.parent === 'string' && args.parent !== '' ? args.parent : undefined
      if (parent !== undefined && !parent.startsWith('session-')) {
        return { ok: false, error: 'parent 必须是主会话 id(session- 前缀)' }
      }
      return pruneCatalogGhosts({
        apply: args?.apply === true,
        includeRetired: args?.includeRetired === true || includeRetiredByDefault,
        onlyParent: parent,
      })
    },
  })

  ctx.tools.register({
    name: toolPurge,
    description:
      '按「多久以前 + 目录确实不在了」剪掉父会话子代理列表里的条目，连宿主内存里的那份一起剪（不用重启就当场生效）。'
      + '永远不移动、不删除任何会话目录；默认 dry-run，落盘需经用户确认后传 apply:true。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['parent'],
      properties: {
        parent: { type: 'string', description: '父会话 id（session- 前缀）' },
        olderThanMs: { type: 'number', description: '只剪「创建时间早于 now - olderThanMs」的条目（默认 86400000 = 1 天）' },
        apply: { type: 'boolean', description: '真正写入（默认 false = 只出清单）' },
      },
    },
    output: jsonOutput,
    isConcurrencySafe: () => false,
    async execute(args) {
      const parentId = typeof args?.parent === 'string' ? args.parent : ''
      if (!parentId.startsWith('session-')) {
        return { ok: false, error: 'parent 必须是主会话 id(session- 前缀)' }
      }
      if (args?.apply === true && !catalogPrune) {
        return { ok: false, error: '配置里 pruneCatalogGhosts 关着,拒绝写入' }
      }
      const olderThanMs = typeof args?.olderThanMs === 'number' && Number.isFinite(args.olderThanMs) && args.olderThanMs >= 0
        ? args.olderThanMs
        : 86_400_000
      const cutoff = Date.now() - olderThanMs
      const disk = await buildDiskIndex(home)
      const read = readParentCatalogState(parentId)
      if (!read.ok) return { ok: false, error: read.error }

      const candidates = []
      const undated = []
      const allEntries = listCatalogEntries(read.state)
      for (const entry of allEntries) {
        if (typeof entry.childId !== 'string' || entry.childId.startsWith('session-')) continue
        if (disk.live.has(entry.childId) || disk.retired.has(entry.childId)) continue
        if (typeof entry.childCreatedAt !== 'number' || !Number.isFinite(entry.childCreatedAt)) {
          undated.push(entry.childId)
          continue
        }
        if (entry.childCreatedAt >= cutoff) continue
        candidates.push(entry.childId)
      }

      if (args?.apply !== true) {
        return toJsonValue({
          ok: true,
          applied: false,
          parent: parentId,
          cutoffIso: new Date(cutoff).toISOString(),
          wouldDrop: candidates.length,
          entries: allEntries.length,
          candidates: candidates.slice(0, 50),
          undatedHeld: undated.length,
          directoryMutation: DIRECTORY_MUTATION,
        })
      }

      const written = await pruneIds(parentId, candidates, true)
      return toJsonValue({
        ...written,
        cutoffIso: new Date(cutoff).toISOString(),
        undatedHeld: undated.length,
      })
    },
  })

  // ---------------------------------------------------------------------------
  // Tombstone reconciliation: prevents restart / agents.resume() log refolds
  // from resurrecting pruned subagent entries.
  // ---------------------------------------------------------------------------

  async function reconcileLiveSession(session) {
    if (!session || typeof session.id !== 'string') return
    if (reconciledSessions.has(session)) return
    const tombSet = tombstones.get(session.id)
    if (tombSet === undefined || tombSet.size === 0) return

    const projections = getProjections()
    const registration = projections?.registrations?.get(CATALOG_KEY)
    if (registration === undefined || registration.def?.stateVersion !== CATALOG_STATE_VERSION) return

    reconciledSessions.add(session)
    try {
      let cell = registration.cells?.get(session)
      if (cell === undefined && typeof projections.stateOf === 'function') {
        projections.stateOf(session, CATALOG_KEY)
        cell = registration.cells?.get(session)
      }
      if (cell === undefined) {
        reconciledSessions.delete(session)
        return
      }

      const filtered = filterCatalogState(cell.state, id => !tombSet.has(id))
      if (filtered.dropped === 0) return

      const schema = registration.def?.stateSchema
      if (schema !== undefined && typeof schema.parse === 'function') {
        schema.parse(filtered.state)
      }

      cell.state = filtered.state
      cell.views = [void 0, void 0]
      notifyProjectionChanged(projections, registration, session, cell, ctx.logger)
      const cacheFace = getCache()
      if (cacheFace !== undefined && typeof cacheFace.write === 'function') {
        await cacheFace.write(session)
      }
      ctx.logger?.info?.(`subagent-cleanup: tombstone reconciled ${filtered.dropped} entry(ies) for live session ${session.id}`)
    } catch (error) {
      reconciledSessions.delete(session)
      ctx.logger?.warn?.(`subagent-cleanup: tombstone reconcile live failed for ${session.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async function reconcileColdParent(parentId) {
    const tombSet = tombstones.get(parentId)
    if (tombSet === undefined || tombSet.size === 0) return
    if (getSessions()?.get(parentId) !== undefined) return
    const cacheFace = getCache()
    if (cacheFace === undefined) return
    try {
      const table = cacheFace.table
      const record = table.get(parentId)
      const row = record?.rows?.[CATALOG_KEY]
      if (row === undefined || row.ver !== CATALOG_STATE_VERSION) return
      const filtered = filterCatalogState(row.val, id => !tombSet.has(id))
      if (filtered.dropped === 0) return
      const schema = getProjections()?.registrations?.get(CATALOG_KEY)?.def?.stateSchema
      if (schema !== undefined && typeof schema.parse === 'function') {
        schema.parse(filtered.state)
      }
      assertRowInvariants(row, { ver: row.ver, seq: row.seq, val: filtered.state })
      await table.put(parentId, {
        identity: record.identity,
        rows: { ...record.rows, [CATALOG_KEY]: { ...row, val: filtered.state } },
      })
      evictColdObservationCache(getSessionQuery(), parentId)
    } catch (error) {
      ctx.logger?.warn?.(`subagent-cleanup: tombstone reconcile cold failed for ${parentId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async function reconcileAll() {
    if (tombstones.size === 0) return
    const liveList = getSessions()?.list?.()
    if (Array.isArray(liveList)) {
      for (const session of liveList) {
        await reconcileLiveSession(session)
      }
    }
    for (const parentId of tombstones.keys()) {
      await reconcileColdParent(parentId)
    }
  }

  if (typeof ctx?.on === 'function') {
    ctx.on('session/created', (session) => {
      void reconcileLiveSession(session)
    })
    ctx.on('session/event', (session) => {
      if (session && typeof session.id === 'string' && tombstones.has(session.id) && !reconciledSessions.has(session)) {
        void reconcileLiveSession(session)
      }
    })
  }
  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['sessions', 'sessionProjections', 'sessionProjectionCache'], () => {
        void reconcileAll()
      })
    } catch { /* optional services may not be present in minimal test ctx */ }
  }
  const initTimer = setTimeout(() => { void reconcileAll() }, 1500)
  if (typeof initTimer.unref === 'function') initTimer.unref()
  ctx.effect?.(() => () => clearTimeout(initTimer), 'subagent-cleanup: tombstone timer')

  ctx.logger?.info?.(
    `subagent-cleanup: active (tools ${toolList}/${toolSelf}/${toolGlobal}/${toolPurge}, home ${home},`
    + ` dirMutation disabled, catalog prune ${catalogPrune ? 'on' : 'off'},`
    + ` tombstones ${countTombstones()}, catalog row version ${CATALOG_STATE_VERSION}, route ${allowLocalRoute ? routePath : 'off'})`,
  )
}
