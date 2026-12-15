import type { WordbankManifest } from './wordbankLoader'
import type { WordEntry } from './types'

const publisherOf = (id: string) => id.split(':', 1)[0] ?? ''

// Progress is stored under an identity, while unit placement belongs to the current edition.
// Do not rewrite saved IDs, emit mastery events, or apply a new manifest's aliases to a stale body.
export function buildWordbankProgressIndex(
  words: readonly Pick<WordEntry, 'id' | 'unitId' | 'publisherId'>[],
  manifest: WordbankManifest
) {
  const activeUnits = new Map(words.map(word => [word.id, word.unitId]))
  const loadedPublishers = new Set(words.map(word => word.publisherId))
  const aliases = new Map<string, string>()
  const retired = new Set<string>()
  const placements = new Map<string, string>()

  for (const entry of manifest.publishers) {
    const scope = entry.publisher.id
    const history = entry.progressHistory
    if (!history) continue
    const match = (key: string) => key.startsWith(`${scope}:`)
    const units = new Set(entry.books.flatMap(book => book.units.map(unit =>
      `${scope}:${book.id}:u${unit.key ?? unit.number}`
    )))
    for (const [from, to] of Object.entries(history.aliases ?? {})) {
      if (typeof to === 'string' && from !== to && match(from) && match(to)) aliases.set(from, to)
    }
    if (Array.isArray(history.retired)) {
      for (const id of history.retired) if (typeof id === 'string' && match(id)) retired.add(id)
    }
    for (const [id, unitId] of Object.entries(history.placements ?? {})) {
      if (match(id) && units.has(unitId)) placements.set(id, unitId)
    }
  }

  function canonical(id: string): string {
    if (activeUnits.has(id)) return id
    let next = id
    const seen = new Set<string>()
    while (aliases.has(next)) {
      if (seen.has(next)) return id
      seen.add(next)
      next = aliases.get(next) ?? next
      if (activeUnits.has(next)) return next
    }
    return seen.size && !retired.has(next) && !loadedPublishers.has(publisherOf(id)) ? next : id
  }

  function isRetired(id: string): boolean {
    const current = canonical(id)
    return retired.has(current) && !activeUnits.has(current)
  }

  function unitFor(id: string): string | undefined {
    const current = canonical(id)
    return activeUnits.get(current) ?? (loadedPublishers.has(publisherOf(current)) ? undefined : placements.get(current))
  }

  return { canonical, isRetired, unitFor }
}
