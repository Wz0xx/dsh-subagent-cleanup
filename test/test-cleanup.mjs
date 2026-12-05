import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import {
  isSubagentDirName,
  iterateCatalogChunks,
  countCatalogEntries,
  listCatalogEntries,
  filterCatalogState,
  chunkCatalogEntries,
  mergeCatalogStates,
  assertRowInvariants,
  DIRECTORY_MUTATION,
} from '../index.js'

// 1. Static tripwire: plugin must never import or invoke directory-mutating calls
const built = await readFile(new URL('../index.js', import.meta.url), 'utf8')
for (const forbidden of ['rename(', 'rm(', 'rmSync(', 'unlink(', 'archiveSession']) {
  assert.equal(built.includes(forbidden), false, `forbidden symbol found in index.js: ${forbidden}`)
}
assert.equal(DIRECTORY_MUTATION, false)

// 2. UUID validator
assert.equal(isSubagentDirName('12345678-1234-1234-1234-1234567890ab'), true)
assert.equal(isSubagentDirName('session-12345678-1234-1234-1234-1234567890ab'), false)
assert.equal(isSubagentDirName('not-a-uuid'), false)

// 3. Pure core: chunked list walk, filter, rebuild, merge
const entry = (childId, childCreatedAt = 1000) => ({
  version: 0,
  childId,
  childCreatedAt,
  mode: 'continuable',
  label: `label-${childId}`,
})
const chunk = (ids, previous) => ({
  values: ids.map(id => entry(id)),
  ...(previous === undefined ? {} : { previous }),
})

const state = { inheritedEventCount: 0, head: chunk(['c', 'd', 'e'], chunk(['a', 'b'])) }
assert.equal(countCatalogEntries(state), 5)
assert.deepEqual(listCatalogEntries(state).map(e => e.childId), ['a', 'b', 'c', 'd', 'e'])
assert.deepEqual(
  [...iterateCatalogChunks(state.head)].map(c => c.values.map(v => v.childId)),
  [['a', 'b'], ['c', 'd', 'e']],
)

const filtered = filterCatalogState(state, id => id !== 'b' && id !== 'd')
assert.equal(filtered.dropped, 2)
assert.equal(filtered.kept, 3)
assert.equal(filtered.state.inheritedEventCount, 0)
assert.deepEqual(
  [...iterateCatalogChunks(filtered.state.head)].map(c => c.values.map(v => v.childId)),
  [['a'], ['c', 'e']],
)

const emptied = filterCatalogState(state, () => false)
assert.equal(emptied.kept, 0)
assert.equal(emptied.dropped, 5)
assert.deepEqual(emptied.state, { inheritedEventCount: 0 })

// 4. Chunking over 64 entries
const many = Array.from({ length: 130 }, (_, i) => entry(`id-${i}`, 1000 + i))
const chunked = chunkCatalogEntries(2, many)
const sizes = [...iterateCatalogChunks(chunked.head)].map(c => c.values.length)
assert.deepEqual(sizes, [64, 64, 2])
assert.equal(chunked.inheritedEventCount, 2)

// 5. Merge union preserves order & skips duplicates
const merged = mergeCatalogStates(filtered.state, [entry('b'), entry('c'), entry('f')])
assert.deepEqual(merged.added, ['b', 'f'])
assert.deepEqual(listCatalogEntries(merged.state).map(e => e.childId), ['a', 'c', 'e', 'b', 'f'])

// 6. Row invariants
const row = { ver: 6, seq: 426209, val: { inheritedEventCount: 0, head: chunk(['a']) } }
assertRowInvariants(row, { ...row, val: { inheritedEventCount: 0 } })
assert.throws(() => assertRowInvariants(row, { ...row, ver: 7 }), /ver changed/)
assert.throws(() => assertRowInvariants(row, { ...row, seq: 426210 }), /seq changed/)
assert.throws(() => assertRowInvariants(row, { ...row, val: { inheritedEventCount: 1 } }), /inheritedEventCount changed/)

console.log('test-cleanup: ok (tripwire + pure catalog core)')
