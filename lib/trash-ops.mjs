import fs from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'
import zlib from 'node:zlib'
import { randomBytes } from 'node:crypto'

const exists = p => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined

export function writeJsonAtomic(file, data) {
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`
  try {
    fs.writeFileSync(temp, JSON.stringify(data, null, 2), { flag: 'wx' })
    fs.renameSync(temp, file)
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

const tombstoneFile = home => path.join(home, 'storages', 'subagent-cleanup-tombstones.json')

export function readTombstones(home) {
  const file = tombstoneFile(home)
  if (!exists(file)) return new Map()
  const { parents } = JSON.parse(fs.readFileSync(file, 'utf8'))
  return new Map(Object.entries(parents).map(([id, ids]) => [id, new Set(ids.filter(isUuid))]))
}

// Publish the in-memory change only once the complete snapshot is on disk.
export function updateTombstones(home, parentId, ids, remove, store = readTombstones(home)) {
  const next = new Set(store.get(parentId))
  const before = next.size
  for (const id of ids) {
    if (!isUuid(id) || id === parentId) continue
    if (remove) next.delete(id)
    else next.add(id)
  }
  if (next.size === before) return
  const parents = Object.fromEntries([...store].map(([id, set]) => [id, [...set]]))
  if (next.size) parents[parentId] = [...next]
  else delete parents[parentId]
  const file = tombstoneFile(home)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  writeJsonAtomic(file, { version: 1, updatedAt: new Date().toISOString(), parents })
  if (next.size) store.set(parentId, next)
  else store.delete(parentId)
}

export function isUuid(id) {
  return typeof id === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
}

export function dirStats(p) {
  let size = 0
  let files = 0
  const walk = q => {
    for (const e of fs.readdirSync(q, { withFileTypes: true })) {
      const f = path.join(q, e.name)
      if (e.isDirectory()) walk(f)
      else {
        try {
          size += fs.statSync(f).size
          files += 1
        } catch { /* ignore */ }
      }
    }
  }
  try {
    const st = fs.lstatSync(p)
    if (st.isFile()) return { size: st.size, files: 1 }
    walk(p)
  } catch { /* ignore */ }
  return { size, files }
}

/**
 * Move file or directory safely to trash / back from trash.
 * Falls back to copy + byte/file-count verification + rm when rename hits EPERM/EACCES.
 */
export function movePath(from, to, renameFn = fs.renameSync) {
  fs.mkdirSync(path.dirname(to), { recursive: true })
  try {
    renameFn(from, to)
    return 'rename'
  } catch (e) {
    if (!['EPERM', 'EACCES', 'EXDEV', 'EBUSY'].includes(e?.code)) throw e
  }
  const before = dirStats(from)
  fs.cpSync(from, to, { recursive: true, preserveTimestamps: true })
  const after = dirStats(to)
  if (before.size !== after.size || before.files !== after.files) {
    throw new Error(`复制核对不一致（size ${before.size}!=${after.size}, files ${before.files}!=${after.files}），源目录未删除`)
  }
  fs.rmSync(from, { recursive: true, force: true })
  return 'copy+rm'
}

// SQLite owns a shared segment database and per-session locators. A project
// directory may be only a lock directory, not the child's durable log.
export const hasSharedStorage = home => exists(path.join(home, 'sessions', '.segments'))

export function isCatalogOnlyMode(mode) {
  return mode != null && mode !== 'one-shot' && mode !== 'continuable'
}

export function sessionLog(dir) {
  const compressed = path.join(dir, 'session.v4.jsonl.zstd')
  return exists(compressed) ? compressed : path.join(dir, 'session.v4.jsonl')
}

export function readSessionHeader(file) {
  return new Promise(resolve => {
    let fd
    try { fd = fs.openSync(file, 'r') } catch (e) { return resolve({ error: e.message }) }
    const buf = Buffer.alloc(1 << 16)
    let n = 0
    try { n = fs.readSync(fd, buf, 0, buf.length, 0) } catch (e) { fs.closeSync(fd); return resolve({ error: e.message }) }
    fs.closeSync(fd)
    if (file.endsWith('.jsonl')) {
      const first = buf.subarray(0, n).toString('utf8').split('\n', 1)[0]
      try { return resolve(JSON.parse(first)) } catch { return resolve({ error: 'header-not-json' }) }
    }
    const timer = setTimeout(() => resolve({ error: 'header-timeout' }), 8000)
    const finish = v => { clearTimeout(timer); resolve(v) }
    try {
      const d = zlib.createZstdDecompress()
      let acc = ''
      d.on('data', c => {
        acc += c.toString('utf8')
        const idx = acc.indexOf('\n')
        if (idx >= 0) {
          try { finish(JSON.parse(acc.slice(0, idx))) } catch { finish({ error: 'header-not-json' }) }
          d.destroy()
        }
      })
      d.on('error', e => finish({ error: e.message }))
      d.on('end', () => finish({ error: 'header-truncated' }))
      d.end(buf.subarray(0, n))
    } catch (e) {
      finish({ error: e.message })
    }
  })
}

export function projPath(home, id) {
  return path.join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`)
}

export function indexSubagentDirs(home, withStats = true) {
  const dirById = new Map()
  const sessionsRoot = path.join(home, 'sessions')
  if (!exists(sessionsRoot)) return dirById
  for (const proj of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!proj.isDirectory() || proj.name === '.segments') continue
    const base = path.join(sessionsRoot, proj.name)
    const subs = fs.readdirSync(base, { withFileTypes: true })
    for (const d of subs) {
      if (!d.isDirectory() || !isUuid(d.name)) continue
      const full = path.join(base, d.name)
      dirById.set(d.name, { dir: full, project: proj.name, ...(withStats ? dirStats(full) : {}) })
    }
  }
  return dirById
}

export function placesForId(home, childId, dirEntry) {
  const places = []
  if (dirEntry?.dir) {
    const st = typeof dirEntry.size === 'number' ? { size: dirEntry.size, files: dirEntry.files } : dirStats(dirEntry.dir)
    places.push({ kind: 'session-dir', path: dirEntry.dir, ...st })
  }
  const pc = projPath(home, childId)
  if (exists(pc)) {
    const st = fs.statSync(pc)
    places.push({ kind: 'projcache', path: pc, size: st.size, files: 1 })
  }
  const scDir = path.join(home, 'surface-checkpoints')
  if (exists(scDir)) {
    for (const f of fs.readdirSync(scDir)) {
      if (f === `${childId}.json` || f.startsWith(`.${childId}.`)) {
        const p = path.join(scDir, f)
        let size = 0
        try { size = fs.statSync(p).size } catch { /* ignore */ }
        places.push({ kind: 'surface-checkpoint', path: p, size, files: 1 })
      }
    }
  }
  return places
}

export async function collectTargetPlaces(home, childIds, options = {}) {
  const entryMeta = options.entryMeta instanceof Map ? options.entryMeta : new Map()
  const selected = new Map()
  for (const id of childIds) {
    if (!isUuid(id)) throw new Error(`非法子代理 id（仅接受裸 UUID）: ${String(id)}`)
    if (!entryMeta.has(id)) throw new Error(`子代理不属于指定父会话 catalog: ${id}`)
    selected.set(id, null)
  }

  const shared = hasSharedStorage(home)
  const catalogOnly = id => shared || entryMeta.get(id)?.catalogOnly === true
    || isCatalogOnlyMode(entryMeta.get(id)?.mode)
  const physical = [...selected.keys()].some(id => !catalogOnly(id))
  const dirById = physical ? (options.dirById ?? indexSubagentDirs(home, false)) : new Map()
  if (options.includeDescendants !== false && physical) {
    const children = new Map()
    for (const [id, { dir }] of dirById) {
      if (selected.has(id)) continue
      const log = sessionLog(dir)
      if (!exists(log)) continue
      const { parentSession } = await readSessionHeader(log)
      if (typeof parentSession !== 'string') continue
      if (!children.has(parentSession)) children.set(parentSession, [])
      children.get(parentSession).push(id)
    }
    // Map iteration also visits newly appended descendants, once per UUID.
    for (const parent of selected.keys()) {
      if (catalogOnly(parent)) continue
      for (const id of children.get(parent) ?? []) {
        if (!selected.has(id)) selected.set(id, parent)
      }
    }
  }

  const targets = []
  const blocked = []
  for (const [id, via] of selected) {
    if (options.isProtected?.(id, via)) {
      blocked.push(id)
      continue
    }
    const only = catalogOnly(id)
    const d = only ? undefined : dirById.get(id)
    const meta = entryMeta.get(id)
    targets.push({
      childId: id,
      name: meta?.name ?? null,
      label: meta?.label ?? null,
      mode: meta?.mode ?? null,
      createdAt: meta?.createdAt ?? null,
      timeFrom: via ? 'descendant-of-target' : meta?.timeFrom ?? 'ui-select',
      ...(via ? { via } : {}),
      dir: d?.dir ?? null,
      project: d?.project ?? null,
      catalogOnly: only,
      places: only ? [] : placesForId(home, id, d),
    })
  }
  return { targets, blocked }
}

// Roots come from the caller. Never derive either root from manifest fields.
function checkedPath(root, file, expected) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.split(/[\\/]/).includes('..')
      || (expected && file !== expected)) {
    throw new Error(`无效或越界的回收站路径: ${file}`)
  }
  const rel = path.relative(root, file)
  if (!rel || path.isAbsolute(rel) || rel.split(path.sep)[0] === '..') {
    throw new Error(`路径越界: ${file}`)
  }
  // Check each existing component, including junctions and dangling symlinks.
  let current = root
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part)
    if ((process.platform === 'win32' && /[. ]$|:/.test(part))
        || fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`不安全的回收站路径: ${current}`)
    }
  }
  return rel
}

function checkTrashRoot(home, dir) {
  const rel = path.relative(home, dir)
  if (!rel) throw new Error('回收站不能是 DSH_HOME')
  if (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..') checkedPath(home, dir)
  else if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('回收站不能是符号链接')
  checkedPath(dir, path.join(dir, 'manifest.json'))
}

function validateManifest(m, home, dir) {
  if (m?.kind !== 'subagent-purge' || !Array.isArray(m.items) || m.trashRoot !== dir
      || typeof m.parentSession !== 'string' || !/^[\w-]+$/.test(m.parentSession)) {
    throw new Error('无效的回收站清单格式或根路径')
  }
  checkedPath(home, m.parentRecord, projPath(home, m.parentSession))
  if (m.parentRowBackup != null) checkedPath(dir, m.parentRowBackup, path.join(dir, 'parent-row.json'))
  const seen = new Set()
  for (const it of m.items) {
    const id = it.childId
    if (!isUuid(id) || id === m.parentSession || !Array.isArray(it.places)) throw new Error(`非法子代理: ${id}`)
    for (const pl of it.places) {
      const rel = checkedPath(home, pl.from)
      const parts = rel.split(path.sep)
      const name = parts.at(-1)
      const valid = (pl.kind === 'session-dir' && parts.length === 3 && parts[0] === 'sessions' && parts[1] !== '.segments' && name === id)
        || (pl.kind === 'projcache' && pl.from === projPath(home, id))
        || (pl.kind === 'surface-checkpoint' && parts.length === 2 && parts[0] === 'surface-checkpoints'
          && (name === `${id}.json` || name.startsWith(`.${id}.`)))
      if (!valid || seen.has(rel) || path.join(home, rel) !== pl.from) throw new Error(`无效的源路径: ${pl.from}`)
      seen.add(rel)
      const dest = path.join(dir, rel)
      // A failed move in a legacy manifest had no destination.
      if (pl.to === null && pl.error) pl.to = dest
      checkedPath(dir, pl.to, dest)
    }
  }
}

function readManifest(home, dir) {
  checkTrashRoot(home, dir)
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
  validateManifest(m, home, dir)
  return m
}

function saveManifest(m) {
  try {
    writeJsonAtomic(path.join(m.trashRoot, 'manifest.json'), m)
  } catch (error) {
    error.trashDir = m.trashRoot
    throw error
  }
}

export function moveTargetsToTrash({ home, parentId, parentRecordPath, parentRow, targets, trashDir }) {
  home = path.resolve(home)
  const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}`
  const trash = trashDir ? path.resolve(trashDir) : path.join(home, 'tmp', `subagent-trash-${stamp}`)
  checkTrashRoot(home, trash)
  const manifestPath = path.join(trash, 'manifest.json')
  const manifest = {
    generatedAt: new Date().toISOString(),
    kind: 'subagent-purge',
    parentSession: parentId,
    parentRecord: parentRecordPath ?? projPath(home, parentId),
    trashRoot: trash,
    parentRowBackup: parentRow ? path.join(trash, 'parent-row.json') : null,
    moveComplete: false,
    items: targets.map(t => ({
      childId: t.childId,
      catalogOnly: t.catalogOnly === true,
      name: t.name ?? null,
      label: t.label ?? null,
      createdAt: t.createdAt ?? null,
      timeFrom: t.timeFrom ?? 'ui-select',
      places: t.places.map(pl => ({
        kind: pl.kind, from: pl.path, to: path.join(trash, path.relative(home, pl.path)),
        size: pl.size, files: pl.files, status: 'pending',
      })),
    })),
  }
  validateManifest(manifest, home, trash)
  fs.mkdirSync(trash, { recursive: true })
  if (fs.readdirSync(trash).length) throw new Error(`回收站目录非空，拒绝覆盖: ${trash}`)
  fs.writeFileSync(path.join(trash, 'README.txt'),
    `subagent-clean trash (${stamp})\n父会话: ${parentId}\n撤回命令: node cli/subagent-clean.mjs --restore "${trash}"\n`,
    { flag: 'wx' })
  if (parentRow) writeJsonAtomic(manifest.parentRowBackup, parentRow)
  saveManifest(manifest)

  let movedCount = 0
  const childCacheIds = []
  for (const it of manifest.items) {
    for (const pl of it.places) {
      try {
        pl.movedBy = movePath(pl.from, pl.to)
        pl.status = 'moved'
        if (pl.kind === 'projcache') childCacheIds.push(it.childId)
        movedCount += 1
      } catch (error) {
        pl.status = 'move-failed'
        pl.error = error.message
      }
      saveManifest(manifest)
      if (pl.error) {
        const err = new Error(`搬移 ${pl.from} 失败: ${pl.error}（清单: ${manifestPath}）`)
        err.trashDir = trash
        throw err
      }
    }
  }
  manifest.moveComplete = true
  saveManifest(manifest)
  const allDroppedIds = manifest.items.map(it => it.childId)
  return { trashDir: trash, manifestPath, manifest, movedCount, childCacheIds, allDroppedIds }
}

export function listTrashBatches(home) {
  home = path.resolve(home)
  const tmpDir = path.join(home, 'tmp')
  if (!exists(tmpDir)) return []
  const batches = []
  for (const entry of fs.readdirSync(tmpDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('subagent-trash-')) continue
    const dir = path.join(tmpDir, entry.name)
    try {
      const m = readManifest(home, dir)
      let totalSize = 0
      let totalFiles = 0
      let restorablePlaces = 0
      const items = Array.isArray(m.items) ? m.items : []
      for (const it of items) {
        for (const pl of it.places ?? []) {
          totalSize += Number(pl.size) || 0
          totalFiles += Number(pl.files) || 0
          if (pl.to && exists(pl.to) && !exists(pl.from)) restorablePlaces += 1
        }
      }
      batches.push({
        trashName: entry.name,
        trashDir: dir,
        generatedAt: m.generatedAt || null,
        parentSession: m.parentSession || null,
        itemCount: items.length,
        labels: items.map(it => it.label || it.name || it.childId).slice(0, 6),
        totalSize,
        totalFiles,
        restorablePlaces,
        hasRowBackup: Boolean(m.parentRowBackup && exists(m.parentRowBackup)),
        canRestore: !m.restoredAt && (restorablePlaces > 0 || Boolean(m.parentRowBackup && exists(m.parentRowBackup))),
      })
    } catch { /* ignore invalid manifest */ }
  }
  batches.sort((a, b) => String(b.generatedAt || '').localeCompare(String(a.generatedAt || '')))
  return batches
}

export function restoreTrashFiles(trashDir, home) {
  const dir = path.resolve(trashDir)
  // Preserve the one-argument API for a caller-supplied <home>/tmp/batch.
  home ??= process.env.DSH_HOME || (path.basename(path.dirname(dir)) === 'tmp'
    ? path.dirname(path.dirname(dir)) : path.join(homedir(), '.dsh'))
  const m = readManifest(path.resolve(home), dir)
  let restoredPlaces = 0
  let skippedPlaces = 0
  const childRecords = []
  // A failed move never reached the parent catalog edit.
  let parentRowBackup = null
  if (!m.restoredAt && m.moveComplete !== false && m.parentRowBackup) {
    parentRowBackup = JSON.parse(fs.readFileSync(m.parentRowBackup, 'utf8'))
    if (!parentRowBackup?.val) throw new Error('无效的父投影备份')
  }

  for (const it of m.items) {
    for (const pl of it.places) {
      if (m.restoredAt) {
        skippedPlaces += 1
        continue
      }
      try {
        const original = exists(pl.from)
        const trashed = exists(pl.to)
        if (original && trashed) throw new Error('原路径已存在，拒绝覆盖')
        if (!original && !trashed) throw new Error('原路径和回收站文件均不存在')
        if (trashed) {
          pl.restoredBy = movePath(pl.to, pl.from)
          restoredPlaces += 1
        } else {
          skippedPlaces += 1
        }
        if (pl.kind === 'projcache' && (pl.movedBy || pl.restoredBy)) {
          const parsed = JSON.parse(fs.readFileSync(pl.from, 'utf8'))
          if (parsed?.record) childRecords.push({ id: it.childId, record: parsed.record })
        }
        pl.status = pl.movedBy || pl.restoredBy ? 'restored' : 'not-moved'
        delete pl.error
      } catch (error) {
        pl.status = 'restore-failed'
        pl.error = error.message
      }
      saveManifest(m)
      if (pl.error) throw new Error(`恢复 ${pl.from} 失败: ${pl.error}（清单: ${dir}）`)
    }
  }
  return { manifest: m, restoredPlaces, skippedPlaces, parentRowBackup, childRecords }
}

// Mark completion only after the caller has also restored caches and catalog.
export function finishRestore(manifest) {
  if (manifest.restoredAt) return
  manifest.restoredAt = new Date().toISOString()
  saveManifest(manifest)
}
