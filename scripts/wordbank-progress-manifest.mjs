export function buildWordbankProgressHistory(block) {
  const scope = block.publisher.id
  const configured = block.progressHistory
  const optedIn = configured || block.books.some(book => book.units.some(unit => unit.words.some(ref => (Array.isArray(ref) ? ref : block.lexicon?.[ref])?.[15] != null)))
  if (!optedIn) return undefined
  const placements = {}
  const active = new Set()
  for (const book of block.books) for (const unit of book.units) {
    const unitId = scope + ':' + book.id + ':u' + (unit.key ?? unit.number)
    const seen = new Set()
    for (const ref of unit.words) {
      const word = Array.isArray(ref) ? ref : block.lexicon?.[ref]
      if (!word) continue
      const slug = word[5]
      const legacy = unitId + ':' + slug + (seen.has(slug) ? '@' + word[6] : '')
      seen.add(slug)
      const id = word[15] ?? legacy
      if (typeof id !== 'string' || !id.startsWith(scope + ':') || active.has(id)) {
        throw new Error('Invalid or duplicate vocabulary progress ID: ' + id)
      }
      active.add(id)
      if (id !== legacy && !id.startsWith(unitId + ':')) placements[id] = unitId
    }
  }
  const aliases = configured?.aliases ?? {}
  const retired = [...new Set(configured?.retired ?? [])]
  for (const [from] of Object.entries(aliases)) {
    if (!from.startsWith(scope + ':') || active.has(from)) throw new Error('Invalid progress alias: ' + from)
    const seen = new Set()
    let next = from
    while (Object.hasOwn(aliases, next)) {
      if (seen.has(next)) throw new Error('Cycle in progress aliases: ' + from)
      seen.add(next)
      next = aliases[next]
      if (typeof next !== 'string' || !next.startsWith(scope + ':')) throw new Error('Invalid progress alias destination: ' + from)
    }
    if (!active.has(next)) throw new Error('Progress alias destination is not active: ' + next)
  }
  for (const id of retired) {
    if (typeof id !== 'string' || !id.startsWith(scope + ':') || active.has(id)) throw new Error('Invalid retired progress ID: ' + id)
  }
  const history = {}
  if (Object.keys(aliases).length) history.aliases = aliases
  if (retired.length) history.retired = retired
  if (Object.keys(placements).length) history.placements = placements
  return Object.keys(history).length ? history : undefined
}

/** Keep fixed identity in the source; omit an override on the wire if legacy decoding yields the identical ID. */
export function compactStableWordIds(block) {
  for (const book of block.books) for (const unit of book.units) {
    const unitId = block.publisher.id + ':' + book.id + ':u' + (unit.key ?? unit.number)
    const seen = new Set()
    for (const ref of unit.words) {
      const word = Array.isArray(ref) ? ref : block.lexicon?.[ref]
      if (!word) continue
      const slug = word[5]
      const legacy = unitId + ':' + slug + (seen.has(slug) ? '@' + word[6] : '')
      seen.add(slug)
      // Shared lexicon records have several placements; never mutate them in place.
      if (Array.isArray(ref) && word.length === 16 && word[15] === legacy) {
        word.pop()
        while (word.length > 7 && word.at(-1) == null) word.pop()
      }
    }
  }
  return block
}
