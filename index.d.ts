export const name: string
export const inject: readonly string[]
export const PLUGIN_VERSION: string
export const CATALOG_STATE_VERSION: number
export const CATALOG_KEY: string
export const CATALOG_CHUNK_CAPACITY: number
export const DIRECTORY_MUTATION: false

export interface CatalogEntryData {
  readonly childId: string
  readonly childCreatedAt?: number
  readonly version?: number
  readonly mode?: string
  readonly label?: string
  readonly name?: string
}

export interface CatalogChunk {
  values: ReadonlyArray<CatalogEntryData>
  previous?: CatalogChunk
}

export interface CatalogState {
  inheritedEventCount: number
  head?: CatalogChunk
}

export interface CachedRow {
  ver: number
  seq: number
  val: unknown
}

export interface Config {
  toolList?: string
  toolSelf?: string
  toolGlobal?: string
  toolPurge?: string
  routePath?: string
  allowLocalRoute?: boolean
  home?: string
  pruneCatalogGhosts?: boolean
  includeRetired?: boolean
}

export function isSubagentDirName(dirName: string): boolean
export function iterateCatalogChunks(head: CatalogChunk | undefined): Generator<CatalogChunk>
export function countCatalogEntries(state: CatalogState | undefined): number
export function listCatalogEntries(state: CatalogState | undefined): CatalogEntryData[]
export function filterCatalogState(
  state: CatalogState,
  keep: (childId: string) => boolean,
): { state: CatalogState; dropped: number; kept: number }
export function chunkCatalogEntries(inheritedEventCount: number, entries: readonly CatalogEntryData[]): CatalogState
export function mergeCatalogStates(
  base: CatalogState,
  add: readonly CatalogEntryData[],
): { state: CatalogState; added: string[] }
export function assertRowInvariants(before: CachedRow, after: CachedRow): void
export function apply(ctx: unknown, config?: Config): void
