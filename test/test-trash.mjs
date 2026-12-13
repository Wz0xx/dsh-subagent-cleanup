import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  collectTargetPlaces, listTrashBatches, moveTargetsToTrash, projPath, restoreTrashFiles,
} from '../lib/trash-ops.mjs'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trash-'))
const home = path.join(root, 'home')
const parentId = 'session-test'
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const dir = path.join(home, 'sessions', 'p', id)
const cache = projPath(home, id)
const checkpoint = path.join(home, 'surface-checkpoints', id + '.json')
const parentRow = { ver: 6, seq: 1, val: { inheritedEventCount: 0, head: { values: [{ childId: id }] } } }

try {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'log'), 'data')
  for (const file of [cache, checkpoint]) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ record: { rows: {} } }))
  }

  // SC-02 also applies when using the collector directly.
  await assert.rejects(collectTargetPlaces(home, [id], { entryMeta: new Map() }), /不属于/)
  const { targets } = await collectTargetPlaces(home, [id], { entryMeta: new Map([[id, {}]]) })
  const move = () => moveTargetsToTrash({ home, parentId, targets, parentRow })
  const read = trash => JSON.parse(fs.readFileSync(path.join(trash, 'manifest.json')))
  const statuses = trash => read(trash).items[0].places.map(pl => pl.status)

  // SC-06: interrupt a move after one place. Even the unattempted place is recorded.
  const rename = fs.renameSync
  let partial
  try {
    fs.renameSync = (from, to) => {
      if (from === cache) throw new Error('injected move failure')
      rename(from, to)
    }
    assert.throws(move, error => {
      partial = error.trashDir
      return /injected move failure/.test(error.message)
    })
  } finally {
    fs.renameSync = rename
  }
  assert.deepEqual(statuses(partial), ['moved', 'move-failed', 'pending'])
  const undone = restoreTrashFiles(partial, home)
  assert.equal(undone.restoredPlaces, 1)
  assert.equal(undone.parentRowBackup, null)
  assert.deepEqual(statuses(partial), ['restored', 'not-moved', 'not-moved'])

  // SC-05: validate the entire plan before moving even its first, valid place.
  const { trashDir, manifestPath, manifest } = move()
  const outside = path.join(root, 'sentinel')
  fs.writeFileSync(outside, 'untouched')
  for (const tamper of [
    m => { m.items[0].places[1].from = outside },
    m => { m.items[0].places[1].to = outside },
    m => { m.items[0].places[1].from = home + '/sessions/../' + path.relative(home, cache) },
    m => { m.parentRowBackup = outside },
    m => { m.parentRecord = outside },
    m => { m.trashRoot = root },
  ]) {
    const bad = structuredClone(manifest)
    tamper(bad)
    fs.writeFileSync(manifestPath, JSON.stringify(bad))
    assert.throws(() => restoreTrashFiles(trashDir, home), /路径|越界/)
    assert.ok(!listTrashBatches(home).some(batch => batch.trashDir === trashDir))
    assert.ok(!fs.existsSync(dir))
    assert.equal(fs.readFileSync(outside, 'utf8'), 'untouched')
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest))
  const link = path.dirname(dir)
  fs.rmdirSync(link)
  fs.symlinkSync(root, link, process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => restoreTrashFiles(trashDir, home), /路径/)
  fs.unlinkSync(link)

  // SC-06: a conflict during restore preserves both copies and can be retried.
  fs.writeFileSync(checkpoint, 'new data')
  assert.throws(() => restoreTrashFiles(trashDir, home), /拒绝覆盖/)
  assert.deepEqual(statuses(trashDir), ['restored', 'restored', 'restore-failed'])
  assert.equal(fs.readFileSync(checkpoint, 'utf8'), 'new data')
  fs.unlinkSync(checkpoint)
  const retry = restoreTrashFiles(trashDir, home)
  assert.equal(retry.restoredPlaces, 1)
  assert.equal(retry.skippedPlaces, 2)
  assert.deepEqual(retry.childRecords.map(r => r.id), [id])
  assert.deepEqual(statuses(trashDir), ['restored', 'restored', 'restored'])
  assert.equal(fs.readFileSync(path.join(dir, 'log'), 'utf8'), 'data')

  // Successful v0.6.3 batches predate status and moveComplete.
  const legacy = move()
  delete legacy.manifest.moveComplete
  for (const pl of legacy.manifest.items[0].places) delete pl.status
  fs.writeFileSync(legacy.manifestPath, JSON.stringify(legacy.manifest))
  const old = restoreTrashFiles(legacy.trashDir, home)
  assert.equal(old.restoredPlaces, 3)
  assert.deepEqual(old.parentRowBackup, parentRow)
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}

console.log('test-trash: ok (ownership, path validation, partial moves and restore retries)')
