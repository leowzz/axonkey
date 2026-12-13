import type { StepDefinition } from 'sequential-workflow-designer'
import type { Platform } from '../appTypes.ts'
import { isCommunityShareableBehavior, normalizeBehavior, serializeSequence } from '../behaviorModel.ts'
import type { SavedSequence } from '../savedSequences.ts'
import { savedSequenceBehaviors } from '../savedSequences.ts'
import type { RelayClient } from './relayClient.ts'

const endpoint = '/v2/behavior-library'
export type LibraryView = 'recommended' | 'community'
export type LibraryPage = { steps: StepDefinition[]; nextCursor: string; skipped: number }
export type LibraryCacheStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> &
  Partial<Pick<Storage, 'key' | 'length'>>

export const behaviorLibraryCacheTtlMs = 10 * 60 * 1000

type LibraryCacheEntry = { expiresAt: number; page: LibraryPage }
const libraryCachePrefix = 'axonkey.behavior-library.cache.v1:'

function libraryCacheKey(platform: Platform, view: LibraryView, query: string, cursor: string) {
  return `${libraryCachePrefix}${encodeURIComponent(JSON.stringify([platform, view, query, cursor]))}`
}

export function readCachedLibraryPage(
  platform: Platform,
  view: LibraryView,
  query: string,
  cursor: string,
  storage: LibraryCacheStorage | undefined,
  now = Date.now(),
): LibraryPage | null {
  if (!storage) return null
  try {
    const raw = storage.getItem(libraryCacheKey(platform, view, query, cursor))
    if (!raw) return null
    const entry = JSON.parse(raw) as Partial<LibraryCacheEntry>
    if (
      typeof entry.expiresAt !== 'number' ||
      !Number.isFinite(entry.expiresAt) ||
      entry.expiresAt <= now ||
      !isLibraryPage(entry.page)
    ) {
      storage.removeItem(libraryCacheKey(platform, view, query, cursor))
      return null
    }
    return entry.page
  } catch {
    return null
  }
}

export function writeCachedLibraryPage(
  platform: Platform,
  view: LibraryView,
  query: string,
  cursor: string,
  page: LibraryPage,
  storage: LibraryCacheStorage | undefined,
  now = Date.now(),
) {
  if (!storage) return
  try {
    const entry: LibraryCacheEntry = { expiresAt: now + behaviorLibraryCacheTtlMs, page }
    storage.setItem(libraryCacheKey(platform, view, query, cursor), JSON.stringify(entry))
  } catch {
    // Local storage can be unavailable or full; the cloud result remains usable.
  }
}

export function clearCachedLibraryPages(
  platform: Platform,
  view: LibraryView,
  query: string,
  storage: LibraryCacheStorage | undefined,
) {
  if (!storage || typeof storage.length !== 'number' || typeof storage.key !== 'function') return
  try {
    const keys: string[] = []
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index)
      if (!key?.startsWith(libraryCachePrefix)) continue
      const values = JSON.parse(decodeURIComponent(key.slice(libraryCachePrefix.length)))
      if (values[0] === platform && values[1] === view && values[2] === query) keys.push(key)
    }
    keys.forEach(key => storage.removeItem(key))
  } catch {
    // A storage failure should not block a fresh cloud request.
  }
}

function isLibraryPage(value: unknown): value is LibraryPage {
  if (!value || typeof value !== 'object') return false
  const page = value as Partial<LibraryPage>
  return (
    Array.isArray(page.steps) &&
    typeof page.nextCursor === 'string' &&
    typeof page.skipped === 'number' &&
    Number.isFinite(page.skipped) &&
    page.steps.every(step => {
      if (!step || typeof step !== 'object') return false
      const candidate = step as Partial<StepDefinition>
      return (
        candidate.componentType === 'task' &&
        typeof candidate.type === 'string' &&
        typeof candidate.name === 'string' &&
        !!candidate.properties &&
        typeof candidate.properties === 'object'
      )
    })
  )
}

export type SharedSequence = {
  id: string
  revision: number
  source_sequence_key: string
  status: 'active' | 'blocked'
  block_reason?: string
  published_version_id: string | null
  latest_version: { id: string; status: 'pending' | 'approved' | 'rejected' | 'withdrawn'; review_note?: string }
}
export type RecommendationItem = {
  id: string
  catalog_key: string | null
  recommend_enabled: boolean
  revision: number
}

export function recommendationCatalogKey(step: StepDefinition, platform: Platform): string {
  return typeof step.properties.savedSequenceId === 'string'
    ? `saved:${platform}:${step.properties.savedSequenceId}`
    : `builtin:${platform}:${step.properties.preset}`
}

export async function fetchRecommendationItems(client: RelayClient): Promise<RecommendationItem[]> {
  const items: RecommendationItem[] = []
  for (let offset = 0; ; offset += 100) {
    const page = await client.request<{ items: RecommendationItem[]; total: number }>(
      'GET',
      `${endpoint}/admin/items?app_id=axonkey&limit=100&offset=${offset}`,
    )
    items.push(...page.items)
    if (!page.items.length || offset + page.items.length >= page.total) return items
  }
}

export function publishRecommendation(client: RelayClient, step: StepDefinition, platform: Platform, category: string) {
  const saved = typeof step.properties.savedSequenceId === 'string'
  const behaviors = saved
    ? savedSequenceBehaviors(step.properties as Pick<SavedSequence, 'sequence' | 'libraryItemIds'>)
    : null
  if (saved && !behaviors?.length) throw new Error('此序列无法推荐，请重新保存')
  if (saved && !behaviors!.every(isCommunityShareableBehavior))
    throw new Error('包含执行命令、HTTP 请求、打开应用或打开路径的行为仅限本地与个人云同步使用，不可设为公开推荐')
  return client.request<RecommendationItem>('POST', `${endpoint}/admin/recommendations`, {
    app_id: 'axonkey',
    catalog_key: recommendationCatalogKey(step, platform),
    snapshot: {
      title: step.name,
      category_code: saved ? 'composite' : category,
      platforms: [platform],
      content_schema_version: 1,
      content: saved
        ? { kind: 'sequence', behaviors: publicBehaviors(behaviors!) }
        : { kind: 'builtin', preset: step.properties.preset },
    },
  })
}

export function setRecommendation(client: RelayClient, item: RecommendationItem, enabled: boolean) {
  return client.request<RecommendationItem>(
    'POST',
    `${endpoint}/admin/items/${encodeURIComponent(item.id)}/recommendation`,
    { app_id: 'axonkey', recommend_enabled: enabled },
    true,
    { ifMatch: `"behavior-library:${item.id}:${item.revision}"` },
  )
}

// Decode at the cloud boundary. Never adopt only part of a sequence.
export function parseLibraryPage(value: unknown, platform: Platform, builtins: StepDefinition[]): LibraryPage {
  const page = value as { items?: unknown[]; next_cursor?: unknown } | null
  if (!page || !Array.isArray(page.items) || (page.next_cursor !== undefined && typeof page.next_cursor !== 'string'))
    throw new Error('行为库响应无法读取')
  const steps: StepDefinition[] = []
  let skipped = 0
  for (const raw of page.items) {
    const item = raw as {
      id?: unknown
      version_id?: unknown
      title?: unknown
      source?: unknown
      content_schema_version?: unknown
      platforms?: unknown
      author_display_name?: unknown
      content?: { kind?: unknown; preset?: unknown; behaviors?: unknown }
    } | null
    let step: StepDefinition | undefined
    if (
      item &&
      typeof item.id === 'string' &&
      typeof item.version_id === 'string' &&
      typeof item.title === 'string' &&
      item.title.trim() &&
      (item.source === 'official' || item.source === 'community') &&
      item.content_schema_version === 1 &&
      Array.isArray(item.platforms) &&
      item.platforms.includes(platform)
    ) {
      if (item.content?.kind === 'builtin' && item.source === 'official') {
        const builtin = builtins.find(step => step.type === item.content?.preset)
        if (builtin) step = structuredClone(builtin)
      } else if (
        item.content?.kind === 'sequence' &&
        Array.isArray(item.content.behaviors) &&
        item.content.behaviors.length > 0 &&
        item.content.behaviors.length <= 100
      ) {
        const behaviors = item.content.behaviors.map(entry => normalizeBehavior(entry))
        if (
          behaviors.every((entry): entry is NonNullable<typeof entry> => entry !== null) &&
          behaviors.every(isCommunityShareableBehavior) &&
          (behaviors.length === 1 || !behaviors.some(entry => entry.type === 'switchProfile'))
        ) {
          step = {
            componentType: 'task',
            type: 'savedSequence',
            name: item.title,
            properties: { sequence: serializeSequence(behaviors) },
          }
        }
      }
      if (step) {
        step.properties = {
          ...step.properties,
          libraryItemId: item.id,
          libraryVersionId: item.version_id,
          author: typeof item.author_display_name === 'string' ? item.author_display_name : '',
        }
        steps.push(step)
      }
    }
    if (!step) skipped++
  }
  return { steps, nextCursor: (page.next_cursor as string) ?? '', skipped }
}

export async function fetchLibraryPage(
  client: RelayClient,
  platform: Platform,
  view: LibraryView,
  query: string,
  cursor: string,
  builtins: StepDefinition[],
) {
  const params = new URLSearchParams({ app_id: 'axonkey', platform, view, limit: '25' })
  if (query) params.set('q', query)
  if (cursor) params.set('cursor', cursor)
  return parseLibraryPage(
    await client.request('GET', `${endpoint}?${params}`, undefined, !!client.session),
    platform,
    builtins,
  )
}

export async function findSharedSequence(client: RelayClient, sequenceId: string): Promise<SharedSequence | null> {
  for (let offset = 0; ; offset += 100) {
    const page = await client.request<{ items: SharedSequence[]; total: number }>(
      'GET',
      `${endpoint}/mine?app_id=axonkey&limit=100&offset=${offset}`,
    )
    const found = page.items.find(item => item.source_sequence_key === sequenceId)
    if (found) return found
    if (!page.items.length || offset + page.items.length >= page.total) return null
  }
}

export function submitSequence(
  client: RelayClient,
  sequence: SavedSequence,
  platform: Platform,
  note: string,
  resubmit: boolean,
) {
  const behaviors = savedSequenceBehaviors(sequence)
  if (!behaviors?.length) throw new Error('此序列无法分享，请重新保存')
  if (!behaviors.every(isCommunityShareableBehavior))
    throw new Error('包含执行命令、HTTP 请求、打开应用或打开路径的行为仅限本地与个人云同步使用，不可公开分享到社区')
  return client.request<SharedSequence>('POST', `${endpoint}/submissions`, {
    app_id: 'axonkey',
    source_sequence_key: sequence.id,
    confirmed: true,
    submission_note: note.trim(),
    resubmit,
    snapshot: {
      title: sequence.name,
      category_code: 'composite',
      platforms: [platform],
      content_schema_version: 1,
      content: { kind: 'sequence', behaviors: publicBehaviors(behaviors) },
    },
  })
}

export async function withdrawSequence(client: RelayClient, item: SharedSequence, unpublish: boolean) {
  const updated = await client.request<Omit<SharedSequence, 'latest_version'>>(
    'POST',
    `${endpoint}/mine/${encodeURIComponent(item.id)}/${unpublish ? 'unpublish' : 'withdraw'}?app_id=axonkey`,
    { version_id: unpublish ? item.published_version_id : item.latest_version.id },
    true,
    { ifMatch: `"behavior-library:${item.id}:${item.revision}"` },
  )
  return {
    ...updated,
    latest_version: {
      ...item.latest_version,
      status: item.latest_version.status === 'pending' ? ('withdrawn' as const) : item.latest_version.status,
    },
  }
}

function publicBehaviors(behaviors: NonNullable<ReturnType<typeof savedSequenceBehaviors>>) {
  return behaviors.map(({ libraryItemId: _source, ...behavior }) => behavior)
}
