import crypto from 'node:crypto'
import fs from 'node:fs'

const release = JSON.parse(fs.readFileSync(new URL('./ylj-upper-vocabulary-20261215.json', import.meta.url), 'utf8'))

const signature = book => crypto.createHash('sha256')
  .update(JSON.stringify(book.units.flatMap(unit => unit.words.map(word => [unit.number, ...word.slice(0, 4)]))))
  .digest('hex')

// The local spreadsheets are the pre-revision source. Persist the reviewed two-book
// overlay on rebuild; stop instead of silently shadowing a future spreadsheet edit.
export function applyYljUpperVocabularyRelease(books) {
  for (const [id, edition] of Object.entries(release.editions)) {
    const index = books.findIndex(book => book.id === id)
    if (index < 0) throw new Error(`Missing reviewed Yilin edition ${id}`)
    const source = books[index]
    const version = signature(source)
    if (version !== edition.baseline && version !== edition.revision) {
      throw new Error(`Yilin ${id} changed since the reviewed ${release.release} vocabulary. Reconcile the edition before building.`)
    }
    books[index] = { ...structuredClone(edition.book), order: source.order }
  }
  return release.progressHistory
}
