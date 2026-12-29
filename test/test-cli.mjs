import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { apply, countCatalogEntries, listCatalogEntries } from '../index.js'
import { movePath } from '../cli/subagent-clean.mjs'

const execFileAsync = promisify(execFile)

const PARENT_ID = 'session-11111111-1111-4111-8111-111111111111'
const CHILD_1 = '22222222-2222-4222-8222-222222222222'
const CHILD_2 = '33333333-3333-4333-8333-333333333333'
const GRAND_1 = '44444444-4444-4444-8444-444444444444'
const GHOST_1 = '55555555-5555-4555-8555-555555555555'

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cli-e2e-'))
const cliDir = path.resolve(import.meta.dirname, '../cli')

function writeZstdHeader(file, headerObj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const compressed = zlib.zstdCompressSync(Buffer.from(JSON.stringify(headerObj) + '\n', 'utf8'))
  fs.writeFileSync(file, compressed)
}

try {
  // Reproduce the standalone Windows installer without the network or a real profile.
  // Use a codeload-shaped archive, not the local-source shortcut.
  if (process.platform === 'win32') {
    const root = path.resolve(import.meta.dirname, '..')
    const dir = path.join(tmpHome, 'installer fixture')
    const profile = path.join(dir, 'profiles', 'desktop')
    const source = path.join(dir, 'download', 'dsh-subagent-cleanup-main')
    const manifest = path.join(profile, 'package.json')
    const link = path.join(profile, 'node_modules', 'dsh-subagent-cleanup')
    const original = { dependencies: { keep: '1' }, dsh: { profile: { bundles: ['keep'] } } }
    fs.mkdirSync(profile, { recursive: true })
    fs.writeFileSync(manifest, JSON.stringify(original))
    for (const name of ['package.json', 'index.js', 'client.js', 'cordis.patch.yml', 'lib/trash-ops.mjs']) {
      fs.mkdirSync(path.dirname(path.join(source, name)), { recursive: true })
      fs.copyFileSync(path.join(root, name), path.join(source, name))
    }
    fs.copyFileSync(path.join(root, 'scripts', 'install.ps1'), path.join(dir, 'standalone.ps1'))
    const ps = command => execFileAsync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command,
    ], { cwd: dir, windowsHide: true, timeout: 45_000, env: { ...process.env, DSH_HOME: dir, TEMP: dir, TMP: dir } })
    await ps(String.raw`
      $ErrorActionPreference = 'Stop'
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      function Invoke-WebRequest([string]$Uri, [string]$OutFile, [switch]$UseBasicParsing) {
        if ($Uri -ne 'https://codeload.github.com/Wz0xx/dsh-subagent-cleanup/zip/refs/heads/main') { throw 'unexpected download URL' }
        [IO.Compression.ZipFile]::CreateFromDirectory((Join-Path $env:DSH_HOME 'download'), $OutFile)
      }
      & .\standalone.ps1
    `)
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true)
    const updated = JSON.parse(fs.readFileSync(manifest))
    assert.deepEqual(updated.dsh.profile.bundles, ['keep', 'dsh-subagent-cleanup'])
    const installed = updated.dependencies['dsh-subagent-cleanup'].slice('link:'.length)
    assert.equal(path.resolve(installed, '..'), path.join(dir, 'plugins'))
    assert.deepEqual(fs.readFileSync(path.join(installed, 'client.js')), fs.readFileSync(path.join(root, 'client.js')))
    await ps(String.raw`& .\standalone.ps1 -Uninstall`)
    assert.deepEqual(JSON.parse(fs.readFileSync(manifest)), original)
    assert.equal(fs.existsSync(link), false)
    console.log('Windows standalone ZIP installation / uninstall: ok')
  }

  // Build realistic DSH_HOME tree
  const projDir = path.join(tmpHome, 'sessions', '--proj--')
  const child1Dir = path.join(projDir, CHILD_1)
  const child2Dir = path.join(projDir, CHILD_2)
  const grand1Dir = path.join(projDir, GRAND_1)
  const parentDir = path.join(projDir, PARENT_ID)

  fs.mkdirSync(parentDir, { recursive: true })
  fs.writeFileSync(path.join(parentDir, 'keep.txt'), 'parent-session-must-never-move', 'utf8')
  writeZstdHeader(path.join(child1Dir, 'session.v4.jsonl.zstd'), { id: CHILD_1, createdAt: 1_000, parentSession: PARENT_ID })
  writeZstdHeader(path.join(child2Dir, 'session.v4.jsonl.zstd'), { id: CHILD_2, createdAt: 2_000, parentSession: PARENT_ID })
  writeZstdHeader(path.join(grand1Dir, 'session.v4.jsonl.zstd'), { id: GRAND_1, createdAt: 1_500, parentSession: CHILD_1 })

  const projCacheDir = path.join(tmpHome, 'storages', 'session_projcache', 'sessions')
  fs.mkdirSync(projCacheDir, { recursive: true })

  const parentDoc = {
    record: {
      identity: { formatVersion: 4, createdAt: 500, isSeeded: false, inheritedEventCount: 0 },
      rows: {
        subagentCatalog: {
          ver: 6,
          seq: 12345,
          val: {
            inheritedEventCount: 0,
            head: {
              values: [
                { version: 0, childId: CHILD_1, childCreatedAt: 1_000, mode: 'continuable', label: 'old-one' },
                { version: 0, childId: CHILD_2, childCreatedAt: 2_000, mode: 'continuable', label: 'keep-one' },
                { version: 0, childId: GHOST_1, childCreatedAt: 1_100, mode: 'continuable', label: 'ghost-one' },
              ],
            },
          },
        },
      },
    },
  }
  const parentProjFile = path.join(projCacheDir, `${PARENT_ID}.json`)
  const child1ProjFile = path.join(projCacheDir, `${CHILD_1}.json`)
  fs.writeFileSync(parentProjFile, JSON.stringify(parentDoc, null, 2), 'utf8')
  fs.writeFileSync(child1ProjFile, JSON.stringify({ record: { identity: { formatVersion: 4 }, rows: {} } }), 'utf8')

  // Wire a real in-memory host + real HTTP server using index.js
  const tables = new Map([
    [PARENT_ID, parentDoc.record],
    [CHILD_1, { identity: { formatVersion: 4 }, rows: {} }],
  ])
  const liveParent = { id: PARENT_ID }
  const cells = new Map([[liveParent, { state: structuredClone(parentDoc.record.rows.subagentCatalog.val), observedSeq: 12345, views: [undefined, undefined] }]])
  let routeHandler = null
  const server = http.createServer((req, res) => routeHandler(req, res))
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const origin = `http://127.0.0.1:${port}`

  try {
    const cacheFace = {
      get table() {
        return {
          entries: () => tables.entries(),
          get: id => tables.get(id),
          put: async (id, val) => {
            tables.set(id, val)
            fs.writeFileSync(path.join(projCacheDir, `${id}.json`), JSON.stringify({ record: val }), 'utf8')
          },
          delete: async id => {
            const had = tables.delete(id)
            fs.rmSync(path.join(projCacheDir, `${id}.json`), { force: true })
            return had
          },
        }
      },
      write: async session => {
        const cell = cells.get(session)
        const prev = tables.get(session.id)
        const next = {
          identity: prev.identity,
          rows: { ...prev.rows, subagentCatalog: { ver: 6, seq: 12345, val: structuredClone(cell.state) } },
        }
        tables.set(session.id, next)
        fs.writeFileSync(path.join(projCacheDir, `${session.id}.json`), JSON.stringify({ record: next }), 'utf8')
      },
    }

    const sessions = new Map([[PARENT_ID, liveParent]])
    const agents = new Map()
    const ctx = {
      logger: { info() {}, warn() {} },
      get(name) {
        if (name === 'sessionProjectionCache') return cacheFace
        if (name === 'sessionProjections') return { registrations: new Map([['subagentCatalog', { def: { key: 'subagentCatalog', stateVersion: 6 }, cells }]]), listeners: new Set() }
        if (name === 'sessions') return sessions
        if (name === 'agents') return agents
        return undefined
      },
      tools: { register() {}, get() { return undefined } },
      systemPrompt: { section() {} },
      inject(_deps, cb) {
        cb({
          get: n => (n === 'webServer' ? {
            getOrigin: () => origin,
            register(route) { routeHandler = route.handler; return () => {} },
          } : undefined),
          effect() {},
        })
      },
    }
    apply(ctx, { home: tmpHome })
    await new Promise(r => setTimeout(r, 40))

    // 1. subagent-list.mjs
    const { stdout: listOut } = await execFileAsync(process.execPath, [path.join(cliDir, 'subagent-list.mjs'), PARENT_ID, '--home', tmpHome, '--json'], { encoding: 'utf8' })
    const listJson = JSON.parse(listOut)
    assert.equal(listJson.source, 'plugin-live')
    assert.equal(listJson.entries, 3)

    // 2. dry-run --only CHILD_1 writes nothing
    await execFileAsync(process.execPath, [path.join(cliDir, 'subagent-clean.mjs'), '--home', tmpHome, '--session', PARENT_ID, '--only', CHILD_1], { encoding: 'utf8' })
    assert.equal(fs.existsSync(child1Dir), true)
    assert.equal(fs.existsSync(grand1Dir), true)

    // SC-04: these IDs never appear in the main parent's catalog.
    const clean = (...args) => execFileAsync(process.execPath, [
      path.join(cliDir, 'subagent-clean.mjs'), '--home', tmpHome, '--session', PARENT_ID, ...args,
    ])
    await assert.rejects(clean('--session', 'latest', '--apply', '--only', CHILD_1), /仅作预览/)
    await assert.rejects(clean('--apply', '--only', ','), /至少需要一个/)
    const deep = '66666666-6666-4666-8666-666666666666'
    const deepDir = path.join(projDir, deep)
    writeZstdHeader(path.join(deepDir, 'session.v4.jsonl.zstd'), { id: deep, parentSession: GRAND_1 })
    const batch = ['--apply', '--only', [CHILD_1, CHILD_2].join(',')]
    agents.set(GRAND_1, { status: 'running' })
    await assert.rejects(clean(...batch), /活跃/)
    agents.clear()
    sessions.set(deep, { id: deep })
    await assert.rejects(clean(...batch, '--include-active'), /活跃/)
    sessions.delete(deep)
    for (const dir of [child1Dir, child2Dir, grand1Dir, deepDir]) assert.ok(fs.existsSync(dir))
    assert.equal(countCatalogEntries(cells.get(liveParent).state), 3)
    assert.ok(!fs.readdirSync(path.join(tmpHome, 'tmp')).some(name => name.startsWith('subagent-trash-')))

    // 3. --apply --only CHILD_1 moves CHILD_1 + GRAND_1 to trash, prunes cell + disk + child cache
    const trashDir = path.join(tmpHome, 'tmp', 'my-trash')
    await execFileAsync(process.execPath, [
      path.join(cliDir, 'subagent-clean.mjs'),
      '--home', tmpHome,
      '--session', PARENT_ID,
      '--only', CHILD_1,
      '--trash', trashDir,
      '--apply',
    ], { encoding: 'utf8' })

    assert.equal(fs.existsSync(child1Dir), false, 'child dir moved to trash')
    assert.equal(fs.existsSync(grand1Dir), false, 'descendant dir moved to trash')
    assert.equal(fs.existsSync(child2Dir), true, 'unrelated child stays')
    assert.equal(fs.existsSync(parentDir), true, 'parent dir untouched')
    assert.equal(tables.has(CHILD_1), false, 'child cache deleted from memory')
    assert.equal(countCatalogEntries(cells.get(liveParent).state), 2)

    const diskAfter = JSON.parse(fs.readFileSync(parentProjFile, 'utf8'))
    assert.equal(diskAfter.record.rows.subagentCatalog.ver, 6)
    assert.equal(diskAfter.record.rows.subagentCatalog.seq, 12345)
    assert.equal(countCatalogEntries(diskAfter.record.rows.subagentCatalog.val), 2)

    // 4. --restore brings everything back and merges union
    await execFileAsync(process.execPath, [
      path.join(cliDir, 'subagent-clean.mjs'),
      '--home', tmpHome,
      '--restore', trashDir,
    ], { encoding: 'utf8' })

    assert.equal(fs.existsSync(child1Dir), true, 'child dir restored')
    assert.equal(fs.existsSync(grand1Dir), true, 'descendant dir restored')
    assert.equal(tables.has(CHILD_1), true, 'child cache restored in memory')
    assert.deepEqual(
      listCatalogEntries(cells.get(liveParent).state).map(e => e.childId).sort(),
      [CHILD_1, CHILD_2, GHOST_1].sort(),
    )

    // 5. movePath EPERM fallback (copy + verify + rm)
    const srcMove = path.join(tmpHome, 'eperm-src')
    const dstMove = path.join(tmpHome, 'eperm-dst')
    fs.mkdirSync(srcMove, { recursive: true })
    fs.writeFileSync(path.join(srcMove, 'a.txt'), 'hello-world', 'utf8')
    const how = movePath(srcMove, dstMove, () => {
      const err = new Error('Operation not permitted')
      err.code = 'EPERM'
      throw err
    })
    assert.equal(how, 'copy+rm')
    assert.equal(fs.existsSync(srcMove), false)
    assert.equal(fs.readFileSync(path.join(dstMove, 'a.txt'), 'utf8'), 'hello-world')

    // The default online path uses host-side checks and a managed trash batch.
    assert.match((await clean('--list')).stdout, /source=plugin/)
    const managed = await clean('--apply', '--only', CHILD_2)
    assert.match(managed.stdout, /宿主已移除 1 条记录/)
    assert.equal(fs.existsSync(child2Dir), false)
    const batches = fs.readdirSync(path.join(tmpHome, 'tmp')).filter(n => n.startsWith('subagent-trash-'))
    assert.equal(batches.length, 1)
    assert.equal(countCatalogEntries(cells.get(liveParent).state), 2)
    const managedRestore = await clean('--restore', path.join(tmpHome, 'tmp', batches[0]))
    assert.match(managedRestore.stdout, /宿主已恢复/)
    assert.equal(fs.existsSync(child2Dir), true)
    assert.equal(countCatalogEntries(cells.get(liveParent).state), 3)

    // A current plugin marker also blocks offline writes without active-run.json.
    await assert.rejects(clean('--apply', '--offline', '--only', CHILD_1), /仍在运行/)
    const marker = path.join(tmpHome, 'tmp', 'subagent-cleanup-endpoint.json')
    fs.writeFileSync(marker, JSON.stringify({ ...JSON.parse(fs.readFileSync(marker)), alive: false }))
    // SC-01/11: offline writes the actual state and merges only this batch.
    const first = path.join(tmpHome, 'tmp', 'offline-first')
    const diskDoc = () => JSON.parse(fs.readFileSync(parentProjFile))
    const initial = diskDoc()
    const unaffected = listCatalogEntries(initial.record.rows.subagentCatalog.val)
      .map(e => e.childId).filter(id => id !== CHILD_1)
    assert.deepEqual([...unaffected].sort(), [CHILD_2, GHOST_1])
    initial.record.rows.subagentCatalog.val.inheritedEventCount = 17
    fs.writeFileSync(parentProjFile, JSON.stringify(initial))
    const result = await clean('--apply', '--offline', '--only', CHILD_1, '--trash', first)
    assert.match(result.stdout, /3 -> 2 条/)
    const row = diskDoc().record.rows.subagentCatalog
    assert.equal(row.val.inheritedEventCount, 17)
    assert.equal(row.seq, 12345)
    assert.deepEqual(listCatalogEntries(row.val).map(e => e.childId), unaffected)
    await clean('--apply', '--offline', '--only', CHILD_2)
    const later = diskDoc()
    later.record.rows.subagentCatalog.seq++
    later.record.rows.subagentCatalog.val.head.values[0].label = 'updated'
    fs.writeFileSync(parentProjFile, JSON.stringify(later))
    await clean('--offline', '--restore', first)
    const restored = diskDoc().record.rows.subagentCatalog
    assert.equal(restored.seq, 12346)
    assert.equal(restored.val.head.values[0].label, 'updated')
    assert.deepEqual(listCatalogEntries(restored.val).map(e => e.childId), [GHOST_1, CHILD_1])
    const tomb = JSON.parse(fs.readFileSync(path.join(tmpHome, 'storages', 'subagent-cleanup-tombstones.json')))
    assert.deepEqual(tomb.parents[PARENT_ID], [CHILD_2])
  } finally {
    server.close()
  }
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true })
}

console.log('test-cli: ok (e2e list, dry-run, apply, descendant cleanup, restore, EPERM fallback)')
