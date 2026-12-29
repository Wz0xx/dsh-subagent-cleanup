#!/usr/bin/env node
/**
 * 只读查看 DSH 会话的子代理列表（优先走宿主内插件读取实时内存状态，宿主离线时自动降级只读磁盘缓存）。
 *
 * 用法：
 *   node cli/subagent-list.mjs                  # 列出所有含子代理的父会话摘要
 *   node cli/subagent-list.mjs <parentId>       # 查看指定父会话下的子代理列表
 *   node cli/subagent-list.mjs <parentId> --full
 *   node cli/subagent-list.mjs --all --json
 */
import fs from 'node:fs'
import path from 'node:path'
import { hasSharedStorage, isCatalogOnlyMode } from '../lib/trash-ops.mjs'
import { resolveHome, resolvePluginEndpoint, pluginCall } from './endpoint.mjs'

function parseArgs(argv) {
  const out = { parentId: null, all: false, full: false, json: false, home: null, base: null, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--all') out.all = true
    else if (a === '--login-stdin') out.loginStdin = true
    else if (a === '--full') out.full = true
    else if (a === '--json') out.json = true
    else if (a === '--home') out.home = argv[++i] ?? null
    else if (a === '--base') out.base = argv[++i] ?? null
    else if (a === '-h' || a === '--help') out.help = true
    else if (!a.startsWith('-')) out.parentId = a
    else {
      console.error(`✗ 未知参数: ${a}`)
      process.exit(2)
    }
  }
  return out
}

const HELP = `查子代理列表（零外部依赖，只读）

用法:
  node cli/subagent-list.mjs                       列出所有含子代理的父会话
  node cli/subagent-list.mjs <parentSessionId>     列出指定父会话下的子代理明细
  node cli/subagent-list.mjs <parentId> --full     列出全部条目（默认前 30 条）
  node cli/subagent-list.mjs --json                JSON 格式输出
  node cli/subagent-list.mjs --home <dir>          指定 DSH home（默认 ~/.dsh）
  node cli/subagent-list.mjs --login-stdin         从管道读取本机同源 DSH Web 启动链接（仅本次）
  node cli/subagent-list.mjs --base <url>          指定宿主地址（默认自动读取 endpoint 文件）`

function fmtTime(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '?'
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19)
}

function readDiskIndex(home) {
  const live = new Set()
  const sessionsDir = path.join(home, 'sessions')
  if (!fs.existsSync(sessionsDir)) return live
  for (const proj of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!proj.isDirectory() || proj.name === '.segments') continue
    try {
      for (const id of fs.readdirSync(path.join(sessionsDir, proj.name))) {
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) live.add(id)
      }
    } catch { /* ignore */ }
  }
  return live
}

function listParentsFromDisk(home) {
  const dir = path.join(home, 'storages', 'session_projcache', 'sessions')
  if (!fs.existsSync(dir)) return []
  const parents = []
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.json')) continue
    try {
      const json = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
      const row = json?.record?.rows?.subagentCatalog
      if (!row) continue
      let entries = 0
      for (let node = row.val?.head; node !== undefined; node = node.previous) {
        entries += Array.isArray(node.values) ? node.values.length : 0
      }
      if (entries === 0) continue
      const id = file.slice(0, -5)
      parents.push({
        id,
        isMain: id.startsWith('session-'),
        live: null,
        ver: row.ver,
        seq: row.seq,
        entries,
      })
    } catch { /* ignore malformed file */ }
  }
  parents.sort((a, b) => b.entries - a.entries || b.seq - a.seq)
  return parents
}

function readParentFromDisk(home, parentId) {
  const file = path.join(home, 'storages', 'session_projcache', 'sessions', `${parentId}.json`)
  if (!fs.existsSync(file)) return { ok: false, error: `找不到投影记录 ${file}` }
  const json = JSON.parse(fs.readFileSync(file, 'utf8'))
  const row = json?.record?.rows?.subagentCatalog
  if (!row) return { ok: false, error: `父会话 ${parentId} 没有 subagentCatalog 行` }
  const diskLive = readDiskIndex(home)
  const shared = hasSharedStorage(home)
  const chunks = []
  for (let node = row.val?.head; node !== undefined; node = node.previous) chunks.push(node.values || [])
  chunks.reverse()
  const items = []
  for (const block of chunks) {
    for (const e of block) {
      items.push({
        id: e.childId,
        label: typeof e.label === 'string' ? e.label : null,
        name: typeof e.name === 'string' ? e.name : null,
        mode: typeof e.mode === 'string' ? e.mode : null,
        createdAt: typeof e.childCreatedAt === 'number' ? e.childCreatedAt : null,
        dirExists: diskLive.has(e.childId),
        catalogOnly: shared || isCatalogOnlyMode(e.mode),
        ghost: !shared && !isCatalogOnlyMode(e.mode) && !diskLive.has(e.childId),
        retiredExists: false,
        sessionLive: null,
        agentLive: null,
        agentStatus: null,
        running: false,
      })
    }
  }
  return {
    ok: true,
    parent: parentId,
    live: null,
    ver: row.ver,
    seq: row.seq,
    entries: items.length,
    items,
  }
}

const opts = parseArgs(process.argv.slice(2))
if (opts.help) {
  console.log(HELP)
  process.exit(0)
}

const home = resolveHome(opts.home)
const probe = await resolvePluginEndpoint(home, opts.base, undefined, opts.loginStdin)
if (opts.loginStdin && !probe.ok) {
  console.error(`✗ ${probe.reason}`)
  process.exit(1)
}
const source = probe.ok ? 'plugin-live' : 'offline-disk'

if (!opts.parentId || opts.all) {
  const data = probe.ok
    ? await pluginCall(probe.endpoint, { op: 'list-parents' })
    : { ok: true, parents: listParentsFromDisk(home) }

  if (data.ok !== true) {
    console.error(`✗ ${data.error || '读取父会话列表失败'}`)
    process.exit(1)
  }
  if (opts.json) {
    console.log(JSON.stringify({ source, home, ...data }, null, 2))
    process.exit(0)
  }
  console.log(`来源: ${source}${probe.ok ? ` (${probe.endpoint.origin})` : ` (${probe.reason})`}`)
  console.log(`DSH Home: ${home}`)
  console.log(`含子代理的会话: ${data.parents.length} 个`)
  for (const p of data.parents) {
    const liveTag = p.live === true ? 'live' : p.live === false ? 'cold' : 'disk'
    console.log(`  ${p.id}  entries=${String(p.entries).padStart(3)}  ver=${p.ver}  seq=${p.seq}  [${liveTag}]`)
  }
  process.exit(0)
}

const data = probe.ok
  ? await pluginCall(probe.endpoint, { op: 'list', parent: opts.parentId })
  : readParentFromDisk(home, opts.parentId)

if (data.ok !== true) {
  console.error(`✗ ${data.error || '读取子代理列表失败'}`)
  process.exit(1)
}

if (opts.json) {
  console.log(JSON.stringify({ source, home, ...data }, null, 2))
  process.exit(0)
}

console.log(`来源: ${source}${probe.ok ? ` (${probe.endpoint.origin})` : ` (${probe.reason})`}`)
console.log(`父会话: ${data.parent}  (ver=${data.ver} seq=${data.seq} entries=${data.entries} live=${String(data.live)})`)
const shown = opts.full ? data.items : data.items.slice(0, 30)
for (const item of shown) {
  const flags = [
    item.mode || '?',
    item.catalogOnly ? 'catalog-only' : (item.ghost ?? !item.dirExists) ? 'GHOST' : 'dir',
    item.running ? 'RUNNING' : item.sessionLive ? 'live' : 'cold',
  ].join(',')
  const title = (item.label || item.name || '').slice(0, 36).padEnd(38)
  console.log(`  ${fmtTime(item.createdAt)}  [${flags.padEnd(18)}]  ${title}  ${item.id}`)
}
if (!opts.full && data.items.length > shown.length) {
  console.log(`  … 还有 ${data.items.length - shown.length} 条（加 --full 全部列出）`)
}
