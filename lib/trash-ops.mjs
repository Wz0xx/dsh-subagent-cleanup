import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { randomBytes } from 'node:crypto'

const exists = p => {
  try {
    fs.lstatSync(p)
    return true
  } catch {
    return false
  }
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

export function readSessionHeader(file) {
  return new Promise(resolve => {
    let fd
    try { fd = fs.openSync(file, 'r') } catch (e) { return resolve({ error: e.message }) }
    const buf = Buffer.alloc(1 << 16)
    let n = 0
    try { n = fs.readSync(fd, buf, 0, buf.length, 0) } catch (e) { fs.closeSync(fd); return resolve({ error: e.message }) }
    fs.closeSync(fd)
    let done = false
    const finish = v => { if (!done) { done = true; resolve(v) } }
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
      setTimeout(() => finish({ error: 'header-timeout' }), 8000)
    } catch (e) {
      finish({ error: e.message })
    }
  })
}

export function projPath(home, id) {
  return path.join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`)
}

export function indexSubagentDirs(home) {
  const dirById = new Map()
  const sessionsRoot = path.join(home, 'sessions')
  if (!exists(sessionsRoot)) return dirById
  for (const proj of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!proj.isDirectory()) continue
    const base = path.join(sessionsRoot, proj.name)
    let subs = []
    try { subs = fs.readdirSync(base, { withFileTypes: true }) } catch { continue }
    for (const d of subs) {
      if (!d.isDirectory() || !isUuid(d.name)) continue
      const full = path.join(base, d.name)
      dirById.set(d.name, { dir: full, project: proj.name, ...dirStats(full) })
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
  const includeDescendants = options.includeDescendants !== false
  const dirById = options.dirById ?? indexSubagentDirs(home)
  const isProtected = typeof options.isProtected === 'function' ? options.isProtected : () => false
  const entryMeta = options.entryMeta instanceof Map ? options.entryMeta : new Map()

  const targets = []
  const targetIds = new Set()
  const blocked = []

  for (const id of childIds) {
    if (typeof id !== 'string' || id.startsWith('session-') || !isUuid(id)) {
      throw new Error(`非法子代理 id（仅接受裸 UUID）: ${String(id)}`)
    }
    if (targetIds.has(id)) continue
    if (isProtected(id)) {
      blocked.push(id)
      continue
    }
    targetIds.add(id)
    const d = dirById.get(id)
    const meta = entryMeta.get(id)
    targets.push({
      childId: id,
      name: meta?.name ?? null,
      label: meta?.label ?? null,
      createdAt: meta?.createdAt ?? null,
      timeFrom: meta?.timeFrom ?? 'ui-select',
      dir: d?.dir ?? null,
      project: d?.project ?? null,
      places: placesForId(home, id, d),
    })
  }

  if (includeDescendants && targetIds.size > 0) {
    const parentOf = new Map()
    for (const [id, v] of dirById) {
      if (targetIds.has(id)) continue
      const log = path.join(v.dir, 'session.v4.jsonl.zstd')
      if (!exists(log)) continue
      const h = await readSessionHeader(log)
      if (typeof h.parentSession === 'string') parentOf.set(id, h.parentSession)
    }
    let changed = true
    const seen = new Set()
    while (changed) {
      changed = false
      for (const [id, p] of parentOf) {
        if (seen.has(id)) continue
        if (targetIds.has(p) || seen.has(p)) {
          seen.add(id)
          if (isProtected(id)) {
            blocked.push(id)
            continue
          }
          targetIds.add(id)
          changed = true
          const d = dirById.get(id)
          targets.push({
            childId: id,
            name: null,
            label: null,
            createdAt: null,
            timeFrom: 'descendant-of-target',
            via: p,
            dir: d?.dir ?? null,
            project: d?.project ?? null,
            places: placesForId(home, id, d),
          })
        }
      }
    }
  }

  return { targets, blocked }
}

export function moveTargetsToTrash({ home, parentId, parentRecordPath, parentRow, targets, trashDir }) {
  const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(2).toString('hex')}`
  const trash = trashDir ? path.resolve(trashDir) : path.join(home, 'tmp', `subagent-trash-${stamp}`)
  const manifestPath = path.join(trash, 'manifest.json')
  const rowBackup = path.join(trash, 'parent-row.json')

  fs.mkdirSync(trash, { recursive: true })
  fs.writeFileSync(
    path.join(trash, 'README.txt'),
    `subagent-clean trash (${stamp})\n父会话: ${parentId}\n撤回命令: node cli/subagent-clean.mjs --restore "${trash}"\n`,
    'utf8',
  )
  if (parentRow !== undefined && parentRow !== null) {
    fs.writeFileSync(rowBackup, JSON.stringify(parentRow, null, 2), 'utf8')
  }

  const manifest = {
    generatedAt: new Date().toISOString(),
    kind: 'subagent-purge',
    parentSession: parentId,
    parentRecord: parentRecordPath ?? projPath(home, parentId),
    trashRoot: trash,
    items: [],
    parentRowBackup: parentRow ? rowBackup : null,
  }

  let movedCount = 0
  const childCacheIds = []
  const allDroppedIds = []

  for (const t of targets) {
    allDroppedIds.push(t.childId)
    const entry = {
      childId: t.childId,
      name: t.name ?? null,
      label: t.label ?? null,
      createdAt: t.createdAt ?? null,
      timeFrom: t.timeFrom ?? 'ui-select',
      places: [],
    }
    for (const pl of t.places) {
      const rel = path.relative(home, pl.path)
      const dest = path.join(trash, rel)
      try {
        const how = movePath(pl.path, dest)
        entry.places.push({ kind: pl.kind, from: pl.path, to: dest, size: pl.size, files: pl.files, movedBy: how })
        if (pl.kind === 'projcache') childCacheIds.push(t.childId)
        movedCount += 1
      } catch (e) {
        entry.places.push({ kind: pl.kind, from: pl.path, to: null, error: e.message })
        manifest.items.push(entry)
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')
        const err = new Error(`搬移 ${pl.path} 失败: ${e.message}（manifest 已保存在 ${manifestPath}）`)
        err.trashDir = trash
        throw err
      }
    }
    manifest.items.push(entry)
  }

  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')
  return { trashDir: trash, manifestPath, manifest, movedCount, childCacheIds, allDroppedIds }
}

export function listTrashBatches(home) {
  const tmpDir = path.join(home, 'tmp')
  if (!exists(tmpDir)) return []
  const batches = []
  for (const entry of fs.readdirSync(tmpDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('subagent-trash-')) continue
    const dir = path.join(tmpDir, entry.name)
    const mf = path.join(dir, 'manifest.json')
    if (!exists(mf)) continue
    try {
      const m = JSON.parse(fs.readFileSync(mf, 'utf8'))
      if (m?.kind !== 'subagent-purge') continue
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
        canRestore: restorablePlaces > 0 || Boolean(m.parentRowBackup && exists(m.parentRowBackup)),
      })
    } catch { /* ignore invalid manifest */ }
  }
  batches.sort((a, b) => String(b.generatedAt || '').localeCompare(String(a.generatedAt || '')))
  return batches
}

export function restoreTrashFiles(trashDir) {
  const dir = path.resolve(trashDir)
  const mf = path.join(dir, 'manifest.json')
  if (!exists(mf)) throw new Error(`找不到回收站清单: ${mf}`)
  const m = JSON.parse(fs.readFileSync(mf, 'utf8'))
  if (m?.kind !== 'subagent-purge' || !Array.isArray(m.items)) {
    throw new Error('无效的回收站清单格式')
  }

  let restoredPlaces = 0
  let skippedPlaces = 0
  const childRecords = []

  for (const it of m.items) {
    for (const pl of it.places ?? []) {
      if (!pl.to || !exists(pl.to)) {
        skippedPlaces += 1
        continue
      }
      if (exists(pl.from)) {
        skippedPlaces += 1
        continue
      }
      movePath(pl.to, pl.from)
      restoredPlaces += 1
      if (pl.kind === 'projcache') {
        try {
          const parsed = JSON.parse(fs.readFileSync(pl.from, 'utf8'))
          if (parsed?.record) childRecords.push({ id: it.childId, record: parsed.record })
        } catch { /* ignore */ }
      }
    }
  }

  let parentRowBackup = null
  if (m.parentRowBackup && exists(m.parentRowBackup)) {
    parentRowBackup = JSON.parse(fs.readFileSync(m.parentRowBackup, 'utf8'))
  }

  return { manifest: m, restoredPlaces, skippedPlaces, parentRowBackup, childRecords }
}
