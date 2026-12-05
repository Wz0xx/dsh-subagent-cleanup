#!/usr/bin/env node
/**
 * 安全清理 DSH 子代理（零外部依赖）：
 * 1. 先把子代理目录/子投影/检查点完整移入可撤回 trash（带 manifest.json）；
 * 2. Windows 下遇 EPERM/EACCES 自动走「整份复制 -> 核对字节与文件数 -> 删源」，核对不过绝不删源；
 * 3. 在线模式通过宿主内插件同步修改内存 cell + 落盘 + 广播 UI 刷新 + 清理子会话内存缓存；
 * 4. 严守 ver / seq / inheritedEventCount 不变，支持 --restore 一键无损撤回。
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  CATALOG_KEY,
  CATALOG_STATE_VERSION,
  filterCatalogState,
  countCatalogEntries,
  isSubagentDirName,
} from '../index.js'
import {
  dirStats,
  movePath,
  readSessionHeader,
  projPath,
} from '../lib/trash-ops.mjs'
import {
  resolveHome,
  resolvePluginEndpoint,
  pluginCall,
  isDshActiveRun,
} from './endpoint.mjs'

export { movePath }

function die(msg) {
  console.error(`✗ ${msg}`)
  process.exit(2)
}

function parseArgs(argv) {
  const out = {
    list: false,
    session: null,
    olderThan: '1d',
    only: null,
    apply: false,
    offline: false,
    restore: null,
    trash: null,
    home: null,
    base: null,
    route: null,
    max: 500,
    descendants: true,
    includeActive: false,
    json: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    const val = () => {
      const v = argv[++i]
      if (v === undefined) die(`参数 ${a} 缺少值`)
      return v
    }
    switch (a) {
      case '--list': out.list = true; break
      case '--session': case '-s': out.session = val(); break
      case '--older-than': case '-o': out.olderThan = val(); break
      case '--only': out.only = val().split(',').map(s => s.trim()).filter(Boolean); break
      case '--apply': out.apply = true; break
      case '--offline': out.offline = true; break
      case '--restore': out.restore = val(); break
      case '--trash': out.trash = val(); break
      case '--home': out.home = val(); break
      case '--base': out.base = val(); break
      case '--route': out.route = val(); break
      case '--max': out.max = Number(val()); break
      case '--keep-descendants': out.descendants = false; break
      case '--include-active': out.includeActive = true; break
      case '--json': out.json = true; break
      case '-h': case '--help': out.help = true; break
      default: die(`未知参数 ${a}（用 --help 查看用法）`)
    }
  }
  return out
}

const HELP = `安全清理子代理（零外部依赖，默认 dry-run）

用法:
  node cli/subagent-clean.mjs --list
  node cli/subagent-clean.mjs --session <parentId> --only <childId1,childId2> [--apply]
  node cli/subagent-clean.mjs --session <parentId> --older-than 1d [--apply]
  node cli/subagent-clean.mjs --restore <trashDir>

参数:
  --list                     列出所有含子代理的父会话
  --session, -s <id|latest>  父会话 id（推荐显式写 session-...；latest 仅作预览）
  --only <id,id,…>           定点只删这几个子代理 id（绕过时间条件）
  --older-than, -o <时长>    按创建时间筛选：30m / 12h / 1d / 7d（默认 1d）
  --apply                    真正执行（默认 dry-run：一个字节都不动）
  --offline                  仅在确认 DSH 已完全停机时使用，直接修改磁盘投影
  --restore <trashDir>       把某次 --apply 的 trash 原样搬回并回填投影行
  --trash <dir>              指定 trash 目录（默认 <DSH_HOME>\\tmp\\subagent-trash-<时间戳>）
  --home <dir>               指定 DSH_HOME（默认 ~/.dsh）
  --base <url>               指定宿主 URL（默认自动读取 endpoint 文件）
  --max <N>                  安全闸：超过 N 个拒绝执行（默认 500）
  --keep-descendants         不连带清理孙代子代理
  --include-active           允许清理空闲的 live 子代理（仍绝对拦截正在 running 的）
  --json                     JSON 输出`

const exists = p => { try { fs.lstatSync(p); return true } catch { return false } }
const fmt = t => (typeof t === 'number' && Number.isFinite(t) ? new Date(t).toISOString().replace('T', ' ').slice(0, 19) : '?')

function parseDuration(s) {
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d|w)?$/i.exec(String(s).trim())
  if (!m) die(`看不懂的时长 ${s}（例：30m / 12h / 1d）`)
  const n = Number(m[1])
  const unit = (m[2] || 'd').toLowerCase()
  const mul = { s: 1e3, m: 60e3, h: 3600e3, d: 86400e3, w: 604800e3 }[unit]
  return n * mul
}

function listMainSessions(home) {
  const dir = path.join(home, 'storages', 'session_projcache', 'sessions')
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json') || !f.startsWith('session-')) continue
    const p = path.join(dir, f)
    try {
      const st = fs.statSync(p)
      const doc = JSON.parse(fs.readFileSync(p, 'utf8'))
      const row = doc?.record?.rows?.[CATALOG_KEY]
      out.push({
        id: f.slice(0, -5),
        mtime: st.mtimeMs,
        path: p,
        ver: row?.ver ?? null,
        seq: row?.seq ?? null,
        entries: row ? countCatalogEntries(row.val) : 0,
      })
    } catch { /* ignore */ }
  }
  return out.sort((a, b) => b.mtime - a.mtime)
}

function readRecord(home, id) {
  const p = projPath(home, id)
  if (!exists(p)) return undefined
  const doc = JSON.parse(fs.readFileSync(p, 'utf8'))
  return { path: p, doc, record: doc?.record }
}

async function buildPlan(opts, home, probe) {
  let parentId = opts.session || 'latest'
  let latestCandidates = null
  if (parentId === 'latest') {
    const mains = listMainSessions(home).filter(m => m.entries > 0)
    if (mains.length === 0) die('投影缓存里没有任何含子代理的主会话')
    parentId = mains[0].id
    latestCandidates = mains.slice(0, 3)
  }

  if (!isSubagentDirName(parentId) && !parentId.startsWith('session-')) {
    die(`--session 格式无效: ${parentId}`)
  }

  const rec = readRecord(home, parentId)
  if (rec === undefined) die(`找不到父会话投影记录 ${projPath(home, parentId)}`)
  const row = rec.record?.rows?.[CATALOG_KEY]

  // 优先从插件实时内存拿当前 catalog 列表与运行状态
  let liveCatalog = null
  const runtimeById = new Map()
  if (probe.ok) {
    const res = await pluginCall(probe.endpoint, { op: 'list', parent: parentId })
    if (res?.ok === true && Array.isArray(res.items)) {
      liveCatalog = res
      for (const item of res.items) runtimeById.set(item.id, item)
    }
  }

  const entries = []
  if (liveCatalog) {
    for (const item of liveCatalog.items) {
      entries.push({
        childId: item.id,
        childCreatedAt: item.createdAt,
        name: item.name,
        label: item.label,
        mode: item.mode,
      })
    }
  } else if (row?.val?.head) {
    const blocks = []
    for (let node = row.val.head; node !== undefined; node = node.previous) blocks.push(node.values || [])
    blocks.reverse()
    for (const b of blocks) for (const e of b) entries.push(e)
  }

  const sessionsRoot = path.join(home, 'sessions')
  const dirById = new Map()
  if (exists(sessionsRoot)) {
    for (const proj of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!proj.isDirectory()) continue
      const base = path.join(sessionsRoot, proj.name)
      let subs = []
      try { subs = fs.readdirSync(base, { withFileTypes: true }) } catch { continue }
      for (const d of subs) {
        if (!d.isDirectory() || !isSubagentDirName(d.name)) continue
        dirById.set(d.name, { dir: path.join(base, d.name), project: proj.name })
      }
    }
  }

  const cutoffMs = opts.only ? Infinity : Date.now() - parseDuration(opts.olderThan)
  const onlySet = opts.only ? new Set(opts.only) : null
  const blockedActive = []
  const targets = []

  for (const e of entries) {
    const childId = e.childId
    if (typeof childId !== 'string' || childId.startsWith('session-')) continue
    if (onlySet && !onlySet.has(childId)) continue

    const d = dirById.get(childId)
    let createdAt = typeof e.childCreatedAt === 'number' ? e.childCreatedAt : undefined
    let timeFrom = createdAt === undefined ? null : 'entry.childCreatedAt'
    if (createdAt === undefined && d !== undefined) {
      const log = path.join(d.dir, 'session.v4.jsonl.zstd')
      if (exists(log)) {
        const h = await readSessionHeader(log)
        if (typeof h.createdAt === 'number') {
          createdAt = h.createdAt
          timeFrom = 'session-log.header'
        }
      }
      if (createdAt === undefined) {
        createdAt = fs.statSync(d.dir).mtimeMs
        timeFrom = 'dir-mtime'
      }
    }
    if (!onlySet) {
      if (createdAt === undefined || createdAt >= cutoffMs) continue
    } else if (timeFrom === null) {
      timeFrom = 'only-arg'
    }

    const rt = runtimeById.get(childId)
    if (rt?.running || (!opts.includeActive && rt?.sessionLive)) {
      blockedActive.push({ childId, label: e.label ?? e.name ?? null, running: !!rt.running, sessionLive: !!rt.sessionLive })
      continue
    }

    targets.push({
      childId,
      createdAt: createdAt ?? null,
      timeFrom,
      name: e.name ?? null,
      label: e.label ?? null,
      mode: e.mode ?? null,
      dir: d?.dir ?? null,
      project: d?.project ?? null,
    })
  }

  // 检查 --only 里有没有传了主会话 id 或根本不在列表里的孤立目录
  if (onlySet) {
    for (const id of onlySet) {
      if (id.startsWith('session-')) die(`--only 禁止传入主会话 id: ${id}`)
    }
  }

  // 递归孙代
  const targetIds = new Set(targets.map(t => t.childId))
  const descendants = []
  if (opts.descendants && targetIds.size > 0) {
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
          const rt = runtimeById.get(id)
          if (rt?.running || (!opts.includeActive && rt?.sessionLive)) {
            blockedActive.push({ childId: id, label: '(孙代活跃)', running: !!rt.running, sessionLive: !!rt.sessionLive })
            continue
          }
          targetIds.add(id)
          changed = true
          const v = dirById.get(id)
          descendants.push({
            childId: id,
            dir: v?.dir ?? null,
            project: v?.project ?? null,
            via: p,
            createdAt: null,
            timeFrom: 'descendant-of-target',
          })
        }
      }
    }
  }

  const allTargets = [...targets, ...descendants]
  const items = allTargets.map(t => {
    const places = []
    if (t.dir) places.push({ kind: 'session-dir', path: t.dir, ...dirStats(t.dir) })
    const pc = projPath(home, t.childId)
    if (exists(pc)) {
      const st = fs.statSync(pc)
      places.push({ kind: 'projcache', path: pc, size: st.size, files: 1 })
    }
    const scDir = path.join(home, 'surface-checkpoints')
    if (exists(scDir)) {
      for (const f of fs.readdirSync(scDir)) {
        if (f === `${t.childId}.json` || f.startsWith(`.${t.childId}.`)) {
          const p = path.join(scDir, f)
          let size = 0
          try { size = fs.statSync(p).size } catch { /* ignore */ }
          places.push({ kind: 'surface-checkpoint', path: p, size, files: 1 })
        }
      }
    }
    return { ...t, places }
  })

  return {
    home,
    parentId,
    cutoffMs,
    row,
    record: rec.record,
    recordPath: rec.path,
    entriesCount: entries.length,
    targets: items,
    blockedActive,
    latestCandidates,
    liveFromPlugin: liveCatalog !== null,
  }
}

function printPlan(p, opts) {
  console.log(`== 清子代理 ${opts.apply ? '【APPLY】' : '【dry-run】'}`)
  if (p.latestCandidates) {
    console.log('⚠ --session latest 按磁盘 mtime 选择主会话；建议确认后显式写 --session <id>：')
    for (const c of p.latestCandidates) {
      console.log(`   ${c.id}  ${fmt(c.mtime)}  条目=${c.entries}${c.id === p.parentId ? '  ← 当前选中' : ''}`)
    }
  }
  console.log(`父会话: ${p.parentId}`)
  console.log(`投影文件: ${p.recordPath}`)
  if (p.row) {
    console.log(`catalog: ver=${p.row.ver} seq=${p.row.seq} inherited=${p.row.val?.inheritedEventCount} 条目=${p.entriesCount}`)
  }
  if (!opts.only) {
    const days = (Date.now() - p.cutoffMs) / 86400e3
    console.log(`时间线: ${fmt(p.cutoffMs)} 之前（--older-than ${opts.olderThan} ≈ ${days.toFixed(2)} 天）`)
  } else {
    console.log(`定点模式: --only ${opts.only.join(', ')}`)
  }
  const ghostCount = p.targets.filter(t => !t.dir).length
  const totalBytes = p.targets.reduce((a, t) => a + t.places.reduce((x, y) => x + y.size, 0), 0)
  const totalFiles = p.targets.reduce((a, t) => a + t.places.reduce((x, y) => x + y.files, 0), 0)
  console.log(`目标: ${p.targets.length} 个（其中目录已不在的幽灵 ${ghostCount} 个），合计 ${(totalBytes / 1048576).toFixed(2)} MB / ${totalFiles} 个文件`)
  if (p.blockedActive.length > 0) {
    console.log(`🛡 已自动保护跳过 ${p.blockedActive.length} 个活跃/运行中子代理: ${p.blockedActive.map(b => b.childId).join(', ')}`)
  }
  for (const t of p.targets.slice(0, 40)) {
    const where = t.places.map(x => x.kind).join('+') || '(无磁盘落点/幽灵)'
    console.log(`  ${fmt(t.createdAt)}  ${String(t.timeFrom).padEnd(20)}  ${(t.label || t.name || '').slice(0, 28).padEnd(30)}  ${t.childId} [${where}]`)
  }
  if (p.targets.length > 40) console.log(`  … 还有 ${p.targets.length - 40} 条`)
}

async function applyPlan(p, opts, probe) {
  if (p.targets.length === 0) {
    console.log('没有需要清理的目标。')
    return
  }
  if (p.targets.length > opts.max) {
    die(`目标数 ${p.targets.length} 超过安全闸 --max ${opts.max}，拒绝执行（确认清单后可显式加大 --max）`)
  }
  if (!p.row) die('父会话没有 subagentCatalog 投影行')
  if (p.row.ver !== CATALOG_STATE_VERSION) {
    die(`父会话 subagentCatalog ver=${p.row.ver} ≠ ${CATALOG_STATE_VERSION}，拒绝修改`)
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const trash = opts.trash ? path.resolve(opts.trash) : path.join(p.home, 'tmp', `subagent-trash-${stamp}`)
  const manifest = {
    generatedAt: new Date().toISOString(),
    kind: 'subagent-purge',
    parentSession: p.parentId,
    parentRecord: p.recordPath,
    trashRoot: trash,
    items: [],
    parentRowBackup: null,
    steps: [],
  }

  fs.mkdirSync(trash, { recursive: true })
  fs.writeFileSync(
    path.join(trash, 'README.txt'),
    `subagent-clean trash (${stamp})\n父会话: ${p.parentId}\n撤回命令: node cli/subagent-clean.mjs --restore "${trash}"\n`,
    'utf8',
  )

  let moved = 0
  const childCacheIds = []
  for (const t of p.targets) {
    const entry = {
      childId: t.childId,
      name: t.name ?? null,
      label: t.label ?? null,
      createdAt: t.createdAt,
      timeFrom: t.timeFrom,
      places: [],
    }
    for (const pl of t.places) {
      const rel = path.relative(p.home, pl.path)
      const dest = path.join(trash, rel)
      try {
        const how = movePath(pl.path, dest)
        entry.places.push({ kind: pl.kind, from: pl.path, to: dest, size: pl.size, files: pl.files, movedBy: how })
        if (pl.kind === 'projcache') childCacheIds.push(t.childId)
        moved += 1
      } catch (e) {
        entry.places.push({ kind: pl.kind, from: pl.path, to: null, error: e.message })
        manifest.items.push(entry)
        fs.writeFileSync(path.join(trash, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
        console.error(`✗ 搬移 ${pl.path} 失败: ${e.message}`)
        console.error(`  已保存 manifest，可用 --restore "${trash}" 撤回已搬移部分。`)
        process.exit(1)
      }
    }
    manifest.items.push(entry)
  }
  console.log(`  · move-to-trash — 已搬移 ${moved} 处到 ${trash}`)

  const doc = JSON.parse(fs.readFileSync(p.recordPath, 'utf8'))
  const curRow = doc?.record?.rows?.[CATALOG_KEY]
  if (!curRow) {
    fs.writeFileSync(path.join(trash, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
    die('投影行在搬移后消失，已停手并保存 manifest')
  }
  const rowBackup = path.join(trash, 'parent-row.json')
  fs.writeFileSync(rowBackup, JSON.stringify(curRow, null, 2), 'utf8')
  manifest.parentRowBackup = rowBackup

  const dropIds = p.targets.map(t => t.childId)
  let afterCount = null

  if (!opts.offline) {
    const res = await pluginCall(probe.endpoint, {
      op: 'prune',
      parent: p.parentId,
      ids: dropIds,
      allowLiveChildren: opts.includeActive,
      apply: true,
    })
    if (res.ok !== true) {
      fs.writeFileSync(path.join(trash, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
      console.error(`✗ 插件拒绝剪投影: ${res.error || JSON.stringify(res)}`)
      console.error(`  可用以下命令撤回已搬目录: node cli/subagent-clean.mjs --restore "${trash}"`)
      process.exit(1)
    }
    afterCount = res.after
    manifest.plugin = { url: res.url, wrote: res.wrote, cellSync: res.cellSync, backup: res.backup ?? null }
    console.log(`  · prune-catalog-row — ${res.before} -> ${res.after} 条 (${res.wrote}, cellSync=${res.cellSync})`)

    if (childCacheIds.length > 0) {
      const childRes = await pluginCall(probe.endpoint, { op: 'drop-child-cache', ids: childCacheIds })
      console.log(`  · drop-child-cache — 已同步清理子会话内存缓存 ${childRes.dropped?.length ?? 0} 条`)
    }
  } else {
    const dropSet = new Set(dropIds)
    const nextVal = filterCatalogState(curRow.val, id => !dropSet.has(id))
    const nextRow = { ver: curRow.ver, seq: curRow.seq, val: nextVal }
    doc.record.rows[CATALOG_KEY] = nextRow
    const tmp = `${p.recordPath}.purging`
    fs.writeFileSync(tmp, JSON.stringify(doc), 'utf8')
    fs.renameSync(tmp, p.recordPath)
    afterCount = countCatalogEntries(nextVal)
    console.log(`  · prune-catalog-row (offline) — ${countCatalogEntries(curRow.val)} -> ${afterCount} 条 (ver=${curRow.ver} seq=${curRow.seq})`)
  }

  // 双重复读校验
  const recheckDoc = JSON.parse(fs.readFileSync(p.recordPath, 'utf8'))
  const rcRow = recheckDoc?.record?.rows?.[CATALOG_KEY]
  const rcCount = countCatalogEntries(rcRow?.val)
  const residue = []
  for (const t of p.targets) for (const pl of t.places) if (exists(pl.path)) residue.push(pl.path)
  console.log(`  · verify-disk — 磁盘复读 ${rcCount} 条 (ver=${rcRow?.ver} seq=${rcRow?.seq})；残留路径 ${residue.length} 处`)

  if (!opts.offline) {
    const verifyList = await pluginCall(probe.endpoint, { op: 'list', parent: p.parentId })
    if (verifyList?.ok === true) {
      const dropSet = new Set(dropIds)
      const remaining = verifyList.items.filter(item => dropSet.has(item.id))
      console.log(`  · verify-memory — 宿主内存当前 ${verifyList.entries} 条；目标残留 ${remaining.length} 条`)
    }
  }

  fs.writeFileSync(path.join(trash, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  console.log(`  · manifest — ${path.join(trash, 'manifest.json')}`)
  console.log(`✅ 清理完成！如需撤回请执行:\n   node cli/subagent-clean.mjs --restore "${trash}"`)
}

async function restoreFrom(opts, home, probe) {
  const dir = path.resolve(opts.restore)
  const mf = path.join(dir, 'manifest.json')
  if (!exists(mf)) die(`找不到 ${mf}`)
  const m = JSON.parse(fs.readFileSync(mf, 'utf8'))
  console.log(`== 撤回 ${m.items.length} 个子代理（trash: ${dir}）`)

  let back = 0
  const childRecords = []
  for (const it of m.items) {
    for (const pl of it.places) {
      if (!pl.to) continue
      if (!exists(pl.to)) {
        console.log(`  ⚠ trash 里没有 ${pl.to}，跳过`)
        continue
      }
      if (exists(pl.from)) {
        console.log(`  ⚠ 原路径已存在 ${pl.from}，跳过`)
        continue
      }
      movePath(pl.to, pl.from)
      back += 1
      if (pl.kind === 'projcache') {
        try {
          const parsed = JSON.parse(fs.readFileSync(pl.from, 'utf8'))
          if (parsed?.record) childRecords.push({ id: it.childId, record: parsed.record })
        } catch { /* ignore */ }
      }
    }
  }

  let rowRestored = 'no-backup'
  if (m.parentRowBackup && exists(m.parentRowBackup)) {
    const rowBackupContent = JSON.parse(fs.readFileSync(m.parentRowBackup, 'utf8'))
    if (!opts.offline && probe.ok) {
      const res = await pluginCall(probe.endpoint, {
        op: 'restore',
        parent: m.parentSession,
        row: rowBackupContent,
        apply: true,
      })
      if (res.ok !== true) die(`插件回填投影行失败: ${res.error || JSON.stringify(res)}`)
      rowRestored = `经插件并集回填 +${res.added?.length ?? 0} 条 (现 ${res.after} 条, ${res.wrote})`
      if (childRecords.length > 0) {
        const cr = await pluginCall(probe.endpoint, { op: 'restore-child-cache', records: childRecords })
        console.log(`  · restore-child-cache — 已回填子会话内存缓存 ${cr.restored?.length ?? 0} 条`)
      }
    } else {
      const active = isDshActiveRun(home)
      if (!opts.offline && active.active) {
        die(`DSH 进程 (PID ${active.pid}) 正在运行且插件未就绪，请先重启 DSH 让插件加载，或停机后加 --offline 撤回`)
      }
      const doc = JSON.parse(fs.readFileSync(m.parentRecord, 'utf8'))
      doc.record.rows[CATALOG_KEY] = rowBackupContent
      const tmp = `${m.parentRecord}.restoring`
      fs.writeFileSync(tmp, JSON.stringify(doc), 'utf8')
      fs.renameSync(tmp, m.parentRecord)
      rowRestored = `离线写回磁盘 (${countEntriesSafe(rowBackupContent.val)} 条)`
    }
  }
  console.log(`  · 搬回 ${back} 处；投影行: ${rowRestored}`)
  console.log('✅ 撤回完成')
}

function countEntriesSafe(val) {
  return countCatalogEntries(val)
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(HELP)
    process.exit(0)
  }

  const home = resolveHome(opts.home)
  const probe = opts.offline ? { ok: false, reason: 'offline' } : await resolvePluginEndpoint(home, opts.base, opts.route)

  if (opts.list) {
    const mains = listMainSessions(home)
    console.log(`DSH Home: ${home}`)
    console.log(`插件状态: ${probe.ok ? `在线 (${probe.endpoint.origin})` : `未连接 (${probe.reason})`}`)
    console.log(`含子代理的主会话: ${mains.filter(m => m.entries > 0).length} 个`)
    for (const m of mains.filter(x => x.entries > 0)) {
      console.log(`  ${m.id}  entries=${String(m.entries).padStart(3)}  ver=${m.ver}  seq=${m.seq}  mtime=${fmt(m.mtime)}`)
    }
    return
  }

  if (opts.restore) {
    await restoreFrom(opts, home, probe)
    return
  }

  if (opts.apply && !opts.offline && !probe.ok) {
    const active = isDshActiveRun(home)
    die(
      `无法连接到宿主内插件 (${probe.reason})。`
      + (active.active ? `检测到 DSH (PID ${active.pid}) 正在运行，请先重启 DSH 让插件生效；` : '')
      + '如果确认 DSH 已完全停机，请显式加 --offline 运行。',
    )
  }

  const p = await buildPlan(opts, home, probe)
  if (opts.json && !opts.apply) {
    console.log(JSON.stringify(p, null, 2))
    return
  }

  printPlan(p, opts)
  if (!opts.apply) {
    console.log('\n（dry-run：一个字节都没写。确认无误后加 --apply 执行）')
    return
  }
  await applyPlan(p, opts, probe)
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
if (isMain) {
  await main()
}
