import { describe, expect, it } from 'vitest'
import manifest from '@/data/wordbank.manifest.json'
import wordbank from '@/data/wordbank.generated.json'
import { buildCourseSetupBookOptions, buildCourseSetupUnitOptions } from './courseSetupCatalog'
import { buildWordbankProgressIndex } from './wordbankProgressHistory'
import { expandPublisherBlock, type CompactPublisherBlock, type WordbankManifest } from './wordbankLoader'

const fixture = (unitNumber = 2): CompactPublisherBlock => ({
  publisher: { id: 'demo', name: '测试' }, sourceWorkbook: 'demo.xlsx',
  books: [{
    id: 'book', name: '七年级上册', order: 1, units: [
      { number: unitNumber, words: [['board', '/bɔːd/', 'n.', '木板', 1, 'board', 4, undefined, undefined, undefined, undefined, undefined, undefined, undefined, 'demo/book/unit-1/board', 'demo:book:u1:board']] }
    ]
  }]
})
const manifestFor = (unitNumber = 2, history: NonNullable<WordbankManifest['publishers'][number]['progressHistory']> = {}): WordbankManifest => ({
  version: 'demo:revision',
  publishers: [{
    publisher: { id: 'demo', name: '测试' }, sourceWorkbook: 'demo.xlsx', progressHistory: history,
    books: [{ id: 'book', name: '七年级上册', order: 1, units: [{ number: unitNumber, wordCount: 1 }] }]
  }]
})
describe('data-driven vocabulary identity', () => {
  it('preserves the same ID and recording when the unit changes again', () => {
    const a = expandPublisherBlock(fixture(2))[0]!
    const b = expandPublisherBlock(fixture(6))[0]!
    expect(a.id).toBe('demo:book:u1:board')
    expect(b.id).toBe(a.id)
    expect(b.unitId).toBe('demo:book:u6')
    expect(b.audio.cdnKey).toBe(a.audio.cdnKey)
  })
  it('leaves old tuple shapes and IDs unchanged', () => {
    const old = fixture(6)
    old.books[0]!.units[0]!.words = [
      ['board', '', 'n.', '木板', 1, 'board', 4], ['board', '', 'v.', '登车', 1, 'board', 8]
    ]
    expect(expandPublisherBlock(old).map(w => w.id)).toEqual(['demo:book:u6:board', 'demo:book:u6:board@8'])
  })
  it('uses the current unit for mastery, whether its words are loaded or not', () => {
    const m = manifestFor(6, { placements: { 'demo:book:u1:board': 'demo:book:u6' } })
    for (const words of [[], expandPublisherBlock(fixture(6))]) {
      const index = buildWordbankProgressIndex(words, m)
      const mastered = new Set(['demo:book:u1:board'])
      expect(buildCourseSetupUnitOptions(m, '初中', '七年级', 'demo', 'book', mastered, index.unitFor)[0]?.masteryPercent).toBe(100)
    }
  })
  it('accepts manifest aliases across later editions, but rejects cycles and other publishers', () => {
    const old = 'demo:older:u1:board'
    const m = manifestFor(6, { aliases: {
      [old]: 'demo:mid:u3:board',
      'demo:mid:u3:board': 'demo:book:u1:board',
      'demo:a': 'demo:b', 'demo:b': 'demo:a', 'other:x': 'demo:book:u1:board'
    }, retired: ['demo:book:u1:removed'] })
    const index = buildWordbankProgressIndex(expandPublisherBlock(fixture(6)), m)
    expect(index.canonical(old)).toBe('demo:book:u1:board')
    expect(index.canonical('demo:a')).toBe('demo:a')
    expect(index.canonical('other:x')).toBe('other:x')
    expect(index.isRetired('demo:book:u1:removed')).toBe(true)
  })
  it('does not overwrite a still-active legacy ID when cached data is older', () => {
    const id = 'demo:book:u1:board'
    const index = buildWordbankProgressIndex(expandPublisherBlock(fixture(1)), manifestFor(6, {
      aliases: { [id]: 'demo:book:u6:board' }, retired: [id]
    }))
    expect(index.canonical(id)).toBe(id)
    expect(index.isRetired(id)).toBe(false)
    expect(index.unitFor(id)).toBe('demo:book:u1')
  })
  it('keeps the real Yilin board mastery when it moves from grade 7 to grade 8', () => {
    const m = manifest as WordbankManifest
    const block = wordbank.publishers.find(p => p.publisher.id === 'ylj') as unknown as CompactPublisherBlock
    const words = expandPublisherBlock(block)
    const board = words.find(w => w.id === 'ylj:grade-7-1:u3:board')
    expect(board?.unitId).toBe('ylj:grade-8-1:u4')
    for (const list of [[], words]) {
      const index = buildWordbankProgressIndex(list, m)
      expect(index.unitFor(board!.id)).toBe(board!.unitId)
      const known = new Set([board!.id])
      expect(buildCourseSetupBookOptions(m, '初中', '七年级', 'ylj', known, index.unitFor)[0]?.masteryPercent).toBeNull()
      expect(buildCourseSetupBookOptions(m, '初中', '八年级', 'ylj', known, index.unitFor)[0]?.masteryPercent).toBe(1)
      expect(index.canonical('ylj:grade-8-1:u4:board')).toBe(board!.id)
    }
  })
})
