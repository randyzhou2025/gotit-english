import { computed, ref, shallowRef } from 'vue'
import { buildWordbankProgressIndex } from '@/core/wordbankProgressHistory'
import {
  mergeProgress,
  readLocalProgressSnapshot,
  writeLocalProgressSnapshot
} from '@/core/progressMerge'
import { flushProgressUpload, markProgressDirty, pullRemoteProgress, scheduleProgressUpload } from '@/core/progressSync'
import { queueStudyWordIds, setCachedDashboard } from '@/core/studyStats'
import { recordMasteryEvents } from '@/core/masteryEvents'
import { trackAnalyticsEvent } from '@/core/analytics'
import { ensureUserSession, markProgressUpdatedAt, type ProgressSnapshot } from '@/core/userSession'
import { getDictationAudioUrl, getDictationPromptLabel, hasPlayableDictationAudio } from '@/core/audio'
import { loadTodayDictationWordCount, recordTodayDictationWords } from '@/core/dailyDictationProgress'
import {
  submitDictationCompletion,
  submitDictationWordCompletion,
  submitMistakeReviews,
  type LearningPowerAward
} from '@/core/classmates'
import {
  createCheckupQuestions,
  gradeCheckupAnswer,
  summarizeCheckup
} from '@/core/checkup'
import {
  createDictationPlan,
  gradeDictationInput
} from '@/core/dictation'
import type {
  CheckupAnswer,
  CheckupQuestion,
  DictationMode,
  DictationOrder,
  DictationPlan,
  DictationPrompt,
  DictationRecord,
  DictationRepeatCount,
  UnitGroup,
  WordEntry
} from '@/core/types'
import {
  buildCourseSetupBookOptions,
  buildCourseSetupPublisherOptions,
  buildCourseSetupUnitOptions,
  inferJuniorGradeFromBookName,
  inferSchoolStageFromBookName,
  isUnitIdInCatalog,
  lookupUnitInCatalog,
  type SchoolStage as CatalogSchoolStage
} from '@/core/courseSetupCatalog'
import {
  ensureManifestReady,
  ensurePublisherLoaded,
  ensureWordbankLoaded,
  findUnit,
  getDefaultUnit,
  getLoadedWordCount,
  getUnitLabel,
  getWeakWords,
  getWordbankManifest,
  groupUnits,
  isPublisherLoaded,
  onWordbankExpanded,
  refreshWordbankIfUpdated,
  resetWordbankCacheForTests
} from '@/core/wordbank'

export type AppScreen = 'courseSetup' | 'home' | 'weakbook' | 'unitWords' | 'wordDetail' | 'checkupSetup' | 'checkup' | 'spelling' | 'report' | 'dictationSetup' | 'dictationWords' | 'dictation' | 'dictationReport' | 'dictationReward'
export type RecognitionState = 'idle' | 'correct' | 'wrong'
export type SchoolStage = '初中' | '高中'

export interface DictationRewardState {
  total: number
  masteredCount: number
  newlyMasteredCount: number
  forgottenCount: number
  beforeMastered: number
  afterMastered: number
  beforePercent: number
  afterPercent: number
  allCorrect: boolean
}

const DEFAULT_CHECKUP_LIMIT = 10
const CORRECT_ADVANCE_DELAY_MS = 640
const DICTATION_CORRECT_ADVANCE_DELAY_MS = 760
const FORGOTTEN_ADVANCE_DELAY_MS = 1000
const DEFAULT_DICTATION_ACCENT = 'uk'
const DICTATION_QUICK_PICK_COUNTS = [5, 10, 20, 30, 50]
const SAVED_WEAK_WORD_IDS_KEY = 'gotit:savedWeakWordIds'
const SAVED_WEAK_WORD_SOURCES_KEY = 'gotit:savedWeakWordSources'
const MASTERED_WORD_IDS_KEY = 'gotit:masteredWordIds'
const SELECTED_UNIT_ID_KEY = 'gotit:selectedUnitId'
const COURSE_SETUP_COMPLETED_KEY = 'gotit:courseSetupCompleted'
const UNFINISHED_DICTATION_KEY = 'gotit:unfinishedDictation'
const SCHOOL_STAGE_OPTIONS: SchoolStage[] = ['初中', '高中']
const JUNIOR_GRADE_OPTIONS = ['六年级', '七年级', '八年级', '九年级', '中考']

interface SavedDictationProgress {
  plan: DictationPlan
  index: number
}

type WeakWordSource = 'checkup' | 'dictation' | 'manual'

function createLearningSessionId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

function loadUnfinishedDictation(): SavedDictationProgress | null {
  try {
    const saved = uni.getStorageSync(UNFINISHED_DICTATION_KEY) as Partial<SavedDictationProgress> | null
    if (!saved?.plan || !Array.isArray(saved.plan.words) || saved.plan.words.length === 0) return null

    const index = Number(saved.index)
    if (!Number.isInteger(index) || index < 0 || index >= saved.plan.words.length) return null

    return { plan: saved.plan, index }
  } catch {
    return null
  }
}

function saveUnfinishedDictation(plan: DictationPlan, index: number) {
  try {
    uni.setStorageSync(UNFINISHED_DICTATION_KEY, { plan, index })
  } catch {
    // Storage can be unavailable in restricted preview contexts.
  }
}

function clearUnfinishedDictation() {
  try {
    uni.removeStorageSync(UNFINISHED_DICTATION_KEY)
  } catch {
    // Storage can be unavailable in restricted preview contexts.
  }
}

function loadSavedWordIds(key: string): string[] {
  try {
    const saved = uni.getStorageSync(key)
    return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

function loadWeakWordSources(): Record<string, WeakWordSource> {
  try {
    const saved = uni.getStorageSync(SAVED_WEAK_WORD_SOURCES_KEY)
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return {}

    return Object.fromEntries(
      Object.entries(saved as Record<string, unknown>)
        .filter((entry): entry is [string, WeakWordSource] => (
          entry[1] === 'checkup' || entry[1] === 'dictation' || entry[1] === 'manual'
        ))
    )
  } catch {
    return {}
  }
}

function saveWordIds(key: string, ids: string[], studyWordIds: string[] = []) {
  try {
    uni.setStorageSync(key, ids)
  } catch {
    // Storage can be unavailable in restricted preview contexts.
  }
  markProgressDirty()
  if (studyWordIds.length > 0) {
    queueStudyWordIds(studyWordIds)
  }
}

function notifyProgressChanged() {
  markProgressDirty()
}

function loadSavedUnitId(): string {
  try {
    const saved = uni.getStorageSync(SELECTED_UNIT_ID_KEY)
    return typeof saved === 'string' ? saved : ''
  } catch {
    return ''
  }
}

function loadCourseSetupCompleted(savedUnitId: string): boolean {
  if (savedUnitId) return true

  try {
    return uni.getStorageSync(COURSE_SETUP_COMPLETED_KEY) === true
  } catch {
    return false
  }
}

function saveCourseSetupCompleted() {
  try {
    uni.setStorageSync(COURSE_SETUP_COMPLETED_KEY, true)
  } catch {
    // Storage can be unavailable in restricted preview contexts.
  }
  notifyProgressChanged()
}

function saveSelectedUnitId(unitId: string) {
  try {
    uni.setStorageSync(SELECTED_UNIT_ID_KEY, unitId)
  } catch {
    // Storage can be unavailable in restricted preview contexts.
  }
  notifyProgressChanged()
}

function sampleWords<T>(items: T[], count: number): T[] {
  if (count >= items.length) return [...items]

  const pool = [...items]
  for (let index = pool.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1))
    const current = pool[index]!
    pool[index] = pool[swapIndex]!
    pool[swapIndex] = current
  }

  return pool.slice(0, count)
}

function inferSchoolStage(unit: UnitGroup): SchoolStage {
  return inferSchoolStageFromBookName(unit.bookName)
}

function inferJuniorGrade(unit: UnitGroup): string {
  return inferJuniorGradeFromBookName(unit.bookName)
}

function computeMasteryPercent(wordIds: string[], masteredSet: Set<string>): number | null {
  if (wordIds.length === 0) return null

  let masteredCount = 0
  for (const wordId of wordIds) {
    if (masteredSet.has(wordId)) masteredCount += 1
  }
  if (masteredCount === 0) return null

  const percent = Math.round((masteredCount / wordIds.length) * 100)
  return Math.max(1, percent)
}

function toBookCourseOptions(
  units: UnitGroup[],
  masteredSet: Set<string>
): Array<{ id: string, name: string, masteryPercent: number | null }> {
  const books = new Map<string, { id: string, name: string, order: number, wordIds: string[] }>()

  for (const unit of units) {
    let book = books.get(unit.bookId)
    if (!book) {
      book = { id: unit.bookId, name: unit.bookName, order: unit.bookOrder, wordIds: [] }
      books.set(unit.bookId, book)
    }
    book.wordIds.push(...unit.words.map(word => word.id))
  }

  return Array.from(books.values())
    .sort((a, b) => a.order - b.order)
    .map(book => ({
      id: book.id,
      name: book.name,
      masteryPercent: computeMasteryPercent(book.wordIds, masteredSet)
    }))
}

function publisherIdFromUnitId(unitId: string): string {
  const end = unitId.indexOf(':')
  return end > 0 ? unitId.slice(0, end) : ''
}

function bookIdFromUnitId(unitId: string): string {
  const parts = unitId.split(':')
  return parts.length >= 2 ? parts[1]! : ''
}

function toCourseOptions<T extends UnitGroup>(
  units: T[],
  getId: (unit: T) => string,
  getName: (unit: T) => string
): Array<{ id: string, name: string }> {
  const map = new Map<string, string>()
  for (const unit of units) {
    if (!map.has(getId(unit))) {
      map.set(getId(unit), getName(unit))
    }
  }

  return Array.from(map.entries()).map(([id, name]) => ({ id, name }))
}

function uniqueValues(values: string[]): string[] {
  return Array.from(new Set(values))
}

function getDefaultCheckupLimit(wordCount: number): number {
  return Math.min(DEFAULT_CHECKUP_LIMIT, Math.max(0, wordCount))
}

function normalizeCheckupLimit(limit: number, wordCount: number): number {
  if (wordCount <= 0) return 0
  if (!Number.isFinite(limit) || limit <= 0) return getDefaultCheckupLimit(wordCount)
  return Math.min(wordCount, Math.max(1, Math.round(limit)))
}

function scrollToTop() {
  setTimeout(() => {
    try {
      uni.pageScrollTo({ scrollTop: 0, duration: 0 })
    } catch {
      // Some non-page preview contexts do not expose pageScrollTo.
    }
  }, 0)
}

type HapticStrength = 'light' | 'medium' | 'heavy'

function triggerHapticFeedback(strength: HapticStrength = 'medium') {
  try {
    const feedback = uni as unknown as {
      vibrateShort?: (options?: {
        type?: HapticStrength
        fail?: () => void
      }) => void
    }
    const runtime = globalThis as unknown as {
      wx?: {
        vibrateShort?: (options?: { type?: HapticStrength; fail?: () => void }) => void
      }
    }
    // Android ignores `type` (fixed ~15ms); iOS maps it to light/medium/heavy intensity.
    // Some Android bases reject an unknown `type`, so fall back to a plain call on failure.
    const plainFallback = () => {
      if (feedback.vibrateShort) {
        feedback.vibrateShort({})
        return
      }
      runtime.wx?.vibrateShort?.({})
    }

    if (feedback.vibrateShort) {
      feedback.vibrateShort({ type: strength, fail: plainFallback })
      return
    }

    if (runtime.wx?.vibrateShort) {
      runtime.wx.vibrateShort({ type: strength, fail: plainFallback })
      return
    }
  } catch {
    // Haptic feedback is best-effort and unavailable in some preview runtimes.
  }
}

export function createPracticeSession(initialWords: WordEntry[]) {
  // Kept mutable so a publisher loaded later can be adopted in place. Recreating the
  // session instead would force every mounted shell to remount, which is timing
  // sensitive across pages.
  const loadedWords = shallowRef(initialWords)
  const units = shallowRef(groupUnits(initialWords))
  const savedUnitId = loadSavedUnitId()
  const initialUnit = findUnit(units.value, savedUnitId) ?? getDefaultUnit(units.value)
  const initiallyCompletedCourseSetup = loadCourseSetupCompleted(savedUnitId)
  const unfinishedDictation = loadUnfinishedDictation()
  const resumeScreen = pendingScreenAfterRemount
  pendingScreenAfterRemount = null

  const screen = ref<AppScreen>(
    resumeScreen ?? (initiallyCompletedCourseSetup ? 'home' : 'courseSetup')
  )
  const selectedUnitId = ref(initialUnit?.unitId ?? '')
  const courseSetupCompleted = ref(initiallyCompletedCourseSetup)
  const courseSetupStage = ref<SchoolStage>(initialUnit ? inferSchoolStage(initialUnit) : '高中')
  const courseSetupGrade = ref(initialUnit && inferSchoolStage(initialUnit) === '初中' ? inferJuniorGrade(initialUnit) : '')
  const courseSetupPublisherId = ref(initialUnit?.publisherId ?? '')
  const courseSetupBookId = ref(initialUnit?.bookId ?? '')
  const courseSetupUnitId = ref(initialUnit?.unitId ?? '')

  interface JuniorCourseSetupDraft {
    grade: string
    publisherId: string
    bookId: string
    unitId: string
  }

  const lastJuniorCourseSetupDraft = ref<JuniorCourseSetupDraft>({
    grade: courseSetupGrade.value,
    publisherId: courseSetupPublisherId.value,
    bookId: courseSetupBookId.value,
    unitId: courseSetupUnitId.value
  })

  const checkupQuestions = ref<CheckupQuestion[]>([])
  const checkupAnswers = ref<CheckupAnswer[]>([])
  const checkupIndex = ref(0)
  const checkupLimit = ref(0)
  const selectedMeaning = ref('')
  const recognitionState = ref<RecognitionState>('idle')
  const spellingInput = ref('')
  const savedWeakWordIds = ref<string[]>(loadSavedWordIds(SAVED_WEAK_WORD_IDS_KEY))
  const rawWeakWordSources = ref<Record<string, WeakWordSource>>(loadWeakWordSources())
  const masteredWordIds = ref<string[]>(loadSavedWordIds(MASTERED_WORD_IDS_KEY))
  const progressIndex = computed(() => buildWordbankProgressIndex(loadedWords.value, getWordbankManifest()))
  const activeProgressId = (id: string) => progressIndex.value.canonical(id)
  const progressIdSet = (ids: string[]) => new Set(ids
    .filter(id => !progressIndex.value.isRetired(id))
    .map(activeProgressId))
  const masteredWordIdSet = computed(() => progressIdSet(masteredWordIds.value))
  const savedWeakWordIdSet = computed(() => progressIdSet(savedWeakWordIds.value))
  const savedWeakWordSources = computed(() => {
    const raw = rawWeakWordSources.value
    const result: Record<string, WeakWordSource> = {}
    for (const [id, source] of Object.entries(raw)) {
      const activeId = activeProgressId(id)
      result[activeId] = raw[activeId] ?? source
    }
    return result
  })
  const selectedWeakWordIds = ref<string[]>([])
  const weakbookSelectionInitialized = ref(false)
  const selectedWordDetailId = ref('')
  const wordDetailOrderedIds = ref<string[]>([])
  const unitWordsMasteredFirst = ref(false)

  const dictationMode = ref<DictationMode>(unfinishedDictation?.plan.mode ?? 'paper')
  const dictationPrompt = ref<DictationPrompt>(unfinishedDictation?.plan.prompt ?? 'chinese')
  const dictationIntervalSeconds = ref(unfinishedDictation?.plan.intervalSeconds ?? 8)
  const dictationOrder = ref<DictationOrder>(unfinishedDictation?.plan.order ?? 'shuffle')
  const dictationRepeatCount = ref<DictationRepeatCount>(unfinishedDictation?.plan.repeatCount ?? 1)
  const dictationPlan = ref<DictationPlan | null>(unfinishedDictation?.plan ?? null)
  const dictationIndex = ref(unfinishedDictation?.index ?? 0)
  const dictationInProgress = ref(Boolean(unfinishedDictation))
  const dictationInput = ref('')
  const dictationRecords = ref<DictationRecord[]>([])
  const showDictationAnswer = ref(false)
  const dictationSourceWords = ref<WordEntry[] | null>(null)
  const selectedDictationWordIds = ref<string[]>([])
  const selectedDictationQuickCount = ref<number | null>(null)
  const dictationExcludesMasteredWords = ref(true)
  const dictationResultConfirmed = ref(false)
  const dictationReward = ref<DictationRewardState | null>(null)
  const learningPowerAward = ref<LearningPowerAward | null>(null)
  const learningPowerPending = ref(false)
  const todayDictationWordCount = ref(loadTodayDictationWordCount())
  const temporaryDefaultUnitId = ref<string | null>(null)
  const dictationReviewEligibleWordIds = ref<string[]>(unfinishedDictation
    ? unfinishedDictation.plan.words
        .filter(word => savedWeakWordIdSet.value.has(activeProgressId(word.id)))
        .map(word => word.id)
    : [])
  const submittedDictationWordKeys = new Set<string>()
  let learningPowerSettlementSessionId = ''

  const selectedUnit = computed<UnitGroup | undefined>(() => findUnit(units.value, selectedUnitId.value))
  const currentSchoolStage = computed(() => selectedUnit.value ? inferSchoolStage(selectedUnit.value) : '高中')
  const selectedUnitIndex = computed(() => {
    const index = units.value.findIndex(unit => unit.unitId === selectedUnitId.value)
    return index < 0 ? 0 : index
  })
  const schoolStageOptions = computed(() => SCHOOL_STAGE_OPTIONS)
  const selectedSchoolStageIndex = computed(() => Math.max(0, schoolStageOptions.value.indexOf(currentSchoolStage.value)))
  const publisherOptions = computed(() => uniqueValues(units.value
    .filter(unit => inferSchoolStage(unit) === currentSchoolStage.value)
    .map(unit => unit.publisherName)))
  const selectedPublisherIndex = computed(() => Math.max(0, publisherOptions.value.indexOf(selectedUnit.value?.publisherName ?? '')))
  const bookOptions = computed(() => uniqueValues(units.value
    .filter(unit => inferSchoolStage(unit) === currentSchoolStage.value && unit.publisherId === selectedUnit.value?.publisherId)
    .sort((a, b) => a.bookOrder - b.bookOrder)
    .map(unit => unit.bookName)))
  const selectedBookIndex = computed(() => Math.max(0, bookOptions.value.indexOf(selectedUnit.value?.bookName ?? '')))
  const unitQuickOptions = computed(() => units.value
    .filter(unit => {
      return inferSchoolStage(unit) === currentSchoolStage.value
        && unit.publisherId === selectedUnit.value?.publisherId
        && unit.bookId === selectedUnit.value?.bookId
    })
    .sort((a, b) => a.unitNumber - b.unitNumber)
    .map(unit => unit.unitName))
  const selectedUnitQuickIndex = computed(() => Math.max(0, unitQuickOptions.value.indexOf(selectedUnit.value?.unitName ?? '')))
  const courseSetupStageOptions = computed(() => SCHOOL_STAGE_OPTIONS)
  const courseSetupGradeOptions = computed(() => JUNIOR_GRADE_OPTIONS)
  const courseSetupPublisherOptions = computed(() => buildCourseSetupPublisherOptions(
    getWordbankManifest(),
    courseSetupStage.value,
    courseSetupGrade.value
  ))
  const courseSetupBookOptions = computed(() => buildCourseSetupBookOptions(
    getWordbankManifest(),
    courseSetupStage.value,
    courseSetupGrade.value,
    courseSetupPublisherId.value,
    masteredWordIdSet.value,
    progressIndex.value.unitFor
  ))
  const courseSetupUnitOptions = computed(() => buildCourseSetupUnitOptions(
    getWordbankManifest(),
    courseSetupStage.value,
    courseSetupGrade.value,
    courseSetupPublisherId.value,
    courseSetupBookId.value,
    masteredWordIdSet.value,
    progressIndex.value.unitFor
  ))
  const courseSetupActivePublisherId = computed(() => {
    const explicit = courseSetupPublisherId.value
    if (explicit && courseSetupPublisherOptions.value.some(option => option.id === explicit)) {
      return explicit
    }

    const inferred = publisherIdFromUnitId(courseSetupUnitId.value)
    if (inferred && courseSetupPublisherOptions.value.some(option => option.id === inferred)) {
      return inferred
    }

    return ''
  })
  const courseSetupCanConfirm = computed(() => courseSetupUnitOptions.value.some(unit => unit.id === courseSetupUnitId.value))
  const unitWords = computed(() => selectedUnit.value?.words ?? [])
  const masteredUnitWords = computed(() => unitWords.value.filter(word => masteredWordIdSet.value.has(word.id)))
  const masteredUnitWordCount = computed(() => masteredUnitWords.value.length)
  const unitWordCount = computed(() => unitWords.value.length)
  const unitMasteryLabel = computed(() => `${masteredUnitWordCount.value}/${unitWordCount.value}`)
  const unitMasteryPercent = computed(() => {
    if (unitWordCount.value === 0) return 0
    if (masteredUnitWordCount.value === 0) return 0
    const percent = Math.round((masteredUnitWordCount.value / unitWordCount.value) * 100)
    return Math.max(1, percent)
  })
  const unitWordDetailOrderedIds = computed(() => {
    if (!unitWordsMasteredFirst.value) {
      return unitWords.value.map(word => word.id)
    }

    const mastered: string[] = []
    const unmastered: string[] = []
    for (const word of unitWords.value) {
      if (masteredWordIdSet.value.has(word.id)) {
        mastered.push(word.id)
      } else {
        unmastered.push(word.id)
      }
    }

    return [...mastered, ...unmastered]
  })
  const wordDetailEntry = computed(() => {
    if (!selectedWordDetailId.value) return null
    return unitWords.value.find(word => word.id === selectedWordDetailId.value) ?? null
  })
  const wordDetailIndex = computed(() => {
    const index = wordDetailOrderedIds.value.indexOf(selectedWordDetailId.value)
    return index >= 0 ? index : 0
  })
  const wordDetailProgressLabel = computed(() => {
    const total = wordDetailOrderedIds.value.length
    if (total <= 0) return '0/0'
    return `${wordDetailIndex.value + 1}/${total}`
  })
  const hasPreviousWordDetail = computed(() => wordDetailIndex.value > 0)
  const hasNextWordDetail = computed(() => (
    wordDetailIndex.value >= 0
    && wordDetailIndex.value < wordDetailOrderedIds.value.length - 1
  ))
  const activeWords = computed(() => unitWords.value.filter(word => !masteredWordIdSet.value.has(word.id)))
  const defaultCheckupLimit = computed(() => getDefaultCheckupLimit(activeWords.value.length))
  const effectiveCheckupLimit = computed(() => normalizeCheckupLimit(checkupLimit.value, activeWords.value.length))
  const checkupLimitOptions = computed(() => {
    const total = activeWords.value.length
    const options = [defaultCheckupLimit.value, 10, 20, 30, total]
      .filter(option => option > 0 && option <= total)

    return Array.from(new Set(options))
  })
  const unitLabel = computed(() => selectedUnit.value ? getUnitLabel(selectedUnit.value) : '请选择 Unit')
  const unitOptions = computed(() => units.value.map(unit => getUnitLabel(unit)))
  const wordLookup = computed(() => new Map(loadedWords.value.map(word => [word.id, word])))

  const currentCheckupQuestion = computed(() => checkupQuestions.value[checkupIndex.value])
  const checkupProgressLabel = computed(() => {
    if (checkupQuestions.value.length === 0) return '0/0'
    return `${checkupIndex.value + 1}/${checkupQuestions.value.length}`
  })
  const checkupSummary = computed(() => summarizeCheckup(checkupAnswers.value))
  const weakWords = computed(() => getWeakWords(activeWords.value, checkupSummary.value.weakWordIds))
  const savedWeakWords = computed(() => {
    return [...savedWeakWordIdSet.value]
      .map(id => wordLookup.value.get(id))
      .filter((word): word is WordEntry => {
        return word !== undefined && word.unitId === selectedUnitId.value && !masteredWordIdSet.value.has(word.id)
      })
  })
  const selectedWeakWords = computed(() => {
    return selectedWeakWordIds.value
      .map(id => wordLookup.value.get(id))
      .filter((word): word is WordEntry => {
        return word !== undefined && savedWeakWordIdSet.value.has(activeProgressId(word.id))
      })
  })
  const selectedWeakWordCount = computed(() => selectedWeakWords.value.length)
  const allWeakWordsSelected = computed(() => {
    return savedWeakWords.value.length > 0 && selectedWeakWordCount.value === savedWeakWords.value.length
  })
  const dictationPickerBaseWords = computed(() => dictationSourceWords.value ?? unitWords.value)
  const dictationPickerWords = computed(() => {
    if (!dictationExcludesMasteredWords.value) return dictationPickerBaseWords.value

    return dictationPickerBaseWords.value.filter(word => !masteredWordIdSet.value.has(word.id))
  })
  const selectedDictationWords = computed(() => {
    const selectedSet = new Set(selectedDictationWordIds.value)
    return dictationPickerWords.value.filter(word => selectedSet.has(word.id))
  })
  const dictationPickerDisplayWords = computed(() => {
    const wordById = new Map(dictationPickerWords.value.map(word => [word.id, word]))
    const selectedWords = selectedDictationWordIds.value
      .map(id => wordById.get(id))
      .filter((word): word is WordEntry => word !== undefined)
    const selectedSet = new Set(selectedWords.map(word => word.id))
    const unselectedWords = dictationPickerWords.value.filter(word => !selectedSet.has(word.id))

    return [...selectedWords, ...unselectedWords]
  })
  const selectedDictationWordCount = computed(() => selectedDictationWords.value.length)
  const allDictationWordsSelected = computed(() => {
    return dictationPickerWords.value.length > 0 && selectedDictationWordCount.value === dictationPickerWords.value.length
  })
  const dictationQuickPickOptions = computed(() => {
    const total = dictationPickerWords.value.length
    const countOptions = DICTATION_QUICK_PICK_COUNTS
      .filter(count => count <= total)
      .map(count => ({
        id: `count:${count}`,
        count,
        label: `${count}词`,
        isAll: false
      }))

    if (total > 0) {
      countOptions.push({
        id: 'all',
        count: total,
        label: '全部',
        isAll: true
      })
    }

    return countOptions
  })
  const targetDictationWords = computed(() => {
    return selectedDictationWords.value
  })
  const currentDictationEntry = computed(() => dictationPlan.value?.words[dictationIndex.value])
  const dictationProgressLabel = computed(() => {
    const total = dictationPlan.value?.words.length ?? 0
    if (total === 0) return '0 / 0'
    return `${dictationIndex.value + 1} / ${total}`
  })
  const dictationTitle = computed(() => {
    if (!dictationPlan.value) return '自动听写'
    return getDictationPromptLabel(dictationPlan.value)
  })
  const dictationAudioUrl = computed(() => {
    if (!dictationPlan.value || !currentDictationEntry.value) return ''
    return getDictationAudioUrl(currentDictationEntry.value, dictationPlan.value)
  })
  const dictationAudioReady = computed(() => {
    if (!dictationPlan.value || !currentDictationEntry.value) return false
    return hasPlayableDictationAudio(currentDictationEntry.value, dictationPlan.value)
  })
  const dictationSummary = computed(() => {
    const total = dictationPlan.value?.words.length ?? 0
    const correct = dictationRecords.value.filter(record => record.correct).length
    const wrong = dictationRecords.value.length - correct
    const forgotten = dictationRecords.value.filter(record => record.forgotten).length

    return {
      total,
      answered: dictationRecords.value.length,
      correct,
      wrong,
      forgotten,
      accuracy: dictationRecords.value.length === 0
        ? 0
        : Math.round((correct / dictationRecords.value.length) * 100)
    }
  })
  const dictationWrongWords = computed(() => {
    return dictationRecords.value
      .filter(record => !record.correct)
      .map(record => wordLookup.value.get(record.wordId))
      .filter((word): word is WordEntry => word !== undefined)
  })
  const dictationForgottenWords = computed(() => {
    return dictationRecords.value
      .filter(record => record.forgotten)
      .map(record => wordLookup.value.get(record.wordId))
      .filter((word): word is WordEntry => word !== undefined)
  })

  function syncCourseSetupSelectionFromUnitId(unitId: string) {
    if (!unitId) return

    const publisherId = publisherIdFromUnitId(unitId)
    if (!publisherId) return
    if (!courseSetupPublisherOptions.value.some(option => option.id === publisherId)) return

    courseSetupPublisherId.value = publisherId
    const bookId = bookIdFromUnitId(unitId)
    if (bookId) courseSetupBookId.value = bookId
    courseSetupUnitId.value = unitId
  }

  function syncCourseSetupDraftFromManifestUnit(unitId: string) {
    if (!unitId || !isUnitIdInCatalog(getWordbankManifest(), unitId)) return

    const meta = lookupUnitInCatalog(getWordbankManifest(), unitId)
    if (!meta) return

    courseSetupStage.value = inferSchoolStageFromBookName(meta.bookName)
    courseSetupGrade.value = courseSetupStage.value === '初中'
      ? inferJuniorGradeFromBookName(meta.bookName)
      : ''
    syncCourseSetupSelectionFromUnitId(unitId)
  }

  function syncCourseSetupDraftFromUnit(unit: UnitGroup | undefined) {
    if (!unit) return

    courseSetupStage.value = inferSchoolStage(unit)
    courseSetupGrade.value = courseSetupStage.value === '初中' ? inferJuniorGrade(unit) : ''
    syncCourseSetupSelectionFromUnitId(unit.unitId)
  }

  function setCourseDraftToFirstUnit(stage: CatalogSchoolStage, preferredPublisherId = '') {
    const grade = stage === '初中' ? courseSetupGrade.value : ''
    const publishers = buildCourseSetupPublisherOptions(getWordbankManifest(), stage, grade)
    if (publishers.length === 0) {
      courseSetupPublisherId.value = ''
      courseSetupBookId.value = ''
      courseSetupUnitId.value = ''
      return
    }

    courseSetupPublisherId.value = publishers.some(publisher => publisher.id === preferredPublisherId)
      ? preferredPublisherId
      : publishers[0]!.id
    const books = buildCourseSetupBookOptions(
      getWordbankManifest(),
      stage,
      grade,
      courseSetupPublisherId.value,
      masteredWordIdSet.value
    )
    courseSetupBookId.value = books[0]?.id ?? ''
    const unitOptions = buildCourseSetupUnitOptions(
      getWordbankManifest(),
      stage,
      grade,
      courseSetupPublisherId.value,
      courseSetupBookId.value,
      masteredWordIdSet.value
    )
    courseSetupUnitId.value = unitOptions[0]?.id ?? ''
  }

  function defaultJuniorGrade(): string {
    return JUNIOR_GRADE_OPTIONS.find(grade => (
      buildCourseSetupPublisherOptions(getWordbankManifest(), '初中', grade).length > 0
    )) ?? JUNIOR_GRADE_OPTIONS[1] ?? '七年级'
  }

  function saveJuniorCourseSetupDraft() {
    if (courseSetupStage.value !== '初中') return

    lastJuniorCourseSetupDraft.value = {
      grade: courseSetupGrade.value,
      publisherId: courseSetupPublisherId.value,
      bookId: courseSetupBookId.value,
      unitId: courseSetupUnitId.value
    }
  }

  function restoreJuniorCourseSetupDraft() {
    courseSetupStage.value = '初中'

    const draft = lastJuniorCourseSetupDraft.value
    if (draft.grade && draft.unitId && isUnitIdInCatalog(getWordbankManifest(), draft.unitId)) {
      courseSetupGrade.value = draft.grade
      syncCourseSetupDraftFromManifestUnit(draft.unitId)
      return
    }

    courseSetupGrade.value = defaultJuniorGrade()
    setCourseDraftToFirstUnit('初中')
  }

  function setCourseSetupStage(stage: SchoolStage) {
    if (stage === '初中') {
      restoreJuniorCourseSetupDraft()
      return
    }

    saveJuniorCourseSetupDraft()
    courseSetupGrade.value = ''
    courseSetupPublisherId.value = ''
    courseSetupBookId.value = ''
    courseSetupUnitId.value = ''
    courseSetupStage.value = stage
    setCourseDraftToFirstUnit(stage)
  }

  function setCourseSetupGrade(grade: string) {
    const preferredPublisherId = courseSetupPublisherId.value
    courseSetupGrade.value = grade
    setCourseDraftToFirstUnit('初中', preferredPublisherId)
  }

  function setCourseSetupPublisher(publisherId: string) {
    courseSetupPublisherId.value = publisherId
    const books = buildCourseSetupBookOptions(
      getWordbankManifest(),
      courseSetupStage.value,
      courseSetupGrade.value,
      publisherId,
      masteredWordIdSet.value
    )
    courseSetupBookId.value = books[0]?.id ?? ''
    const unitOptions = buildCourseSetupUnitOptions(
      getWordbankManifest(),
      courseSetupStage.value,
      courseSetupGrade.value,
      publisherId,
      courseSetupBookId.value,
      masteredWordIdSet.value
    )
    courseSetupUnitId.value = unitOptions[0]?.id ?? ''
  }

  function setCourseSetupBook(bookId: string) {
    courseSetupBookId.value = bookId
    const unitOptions = buildCourseSetupUnitOptions(
      getWordbankManifest(),
      courseSetupStage.value,
      courseSetupGrade.value,
      courseSetupPublisherId.value,
      bookId,
      masteredWordIdSet.value
    )
    courseSetupUnitId.value = unitOptions[0]?.id ?? ''
  }

  function setCourseSetupUnit(unitId: string) {
    syncCourseSetupSelectionFromUnitId(unitId)
  }

  function openCourseSetup() {
    prepareCourseSetupScreen()
  }

  function prepareCourseSetupScreen() {
    if (selectedUnit.value) {
      syncCourseSetupDraftFromUnit(selectedUnit.value)
    } else if (selectedUnitId.value) {
      syncCourseSetupDraftFromManifestUnit(selectedUnitId.value)
    } else if (!courseSetupUnitId.value) {
      setCourseDraftToFirstUnit(courseSetupStage.value)
    }
    screen.value = 'courseSetup'
    scrollToTop()
  }

  function confirmCourseSetup() {
    void confirmCourseSetupAndEnter()
  }

  function setSelectedUnitByIndex(index: number) {
    const next = units.value[index]
    if (!next) return
    selectedUnitId.value = next.unitId
    saveSelectedUnitId(next.unitId)
    checkupLimit.value = 0
    setDefaultDictationSelection(true)
    resetPractice()
  }

  function setSelectedUnit(unit: UnitGroup | undefined) {
    if (!unit) return
    selectedUnitId.value = unit.unitId
    saveSelectedUnitId(unit.unitId)
    checkupLimit.value = 0
    setDefaultDictationSelection(true)
    resetPractice()
  }

  function setTemporaryUnit(unit: UnitGroup) {
    resetPractice()
    temporaryDefaultUnitId.value = selectedUnitId.value
    selectedUnitId.value = unit.unitId
    checkupLimit.value = 0
    setDefaultDictationSelection(true)
  }

  /** Swap in a wider wordbank without rebuilding the session. */
  function adoptWords(nextWords: WordEntry[]) {
    loadedWords.value = nextWords
    units.value = groupUnits(nextWords)

    if (findUnit(units.value, selectedUnitId.value)) return
    selectedUnitId.value = getDefaultUnit(units.value)?.unitId ?? ''
  }

  function adoptProgress(snapshot: ProgressSnapshot) {
    masteredWordIds.value = Array.from(new Set(snapshot.masteredWordIds))
    savedWeakWordIds.value = Array.from(new Set(snapshot.savedWeakWordIds))
    courseSetupCompleted.value = snapshot.courseSetupCompleted

    if (!snapshot.selectedUnitId) return

    syncCourseSetupDraftFromManifestUnit(snapshot.selectedUnitId)
    if (findUnit(units.value, snapshot.selectedUnitId)) {
      selectedUnitId.value = snapshot.selectedUnitId
    }
  }

  function setSelectedSchoolStageByIndex(index: number) {
    const stage = schoolStageOptions.value[index]
    const next = units.value.find(unit => inferSchoolStage(unit) === stage)
    setSelectedUnit(next)
  }

  function setSelectedPublisherByIndex(index: number) {
    const publisherName = publisherOptions.value[index]
    const next = units.value.find(unit => inferSchoolStage(unit) === currentSchoolStage.value && unit.publisherName === publisherName)
    setSelectedUnit(next)
  }

  function setSelectedBookByIndex(index: number) {
    const bookName = bookOptions.value[index]
    const next = units.value.find(unit => {
      return inferSchoolStage(unit) === currentSchoolStage.value
        && unit.publisherId === selectedUnit.value?.publisherId
        && unit.bookName === bookName
    })
    setSelectedUnit(next)
  }

  function setSelectedUnitQuickByIndex(index: number) {
    const next = units.value
      .filter(unit => {
        return inferSchoolStage(unit) === currentSchoolStage.value
          && unit.publisherId === selectedUnit.value?.publisherId
          && unit.bookId === selectedUnit.value?.bookId
      })
      .sort((a, b) => a.unitNumber - b.unitNumber)[index]
    setSelectedUnit(next)
  }

  function resetPractice() {
    const restoreUnitId = temporaryDefaultUnitId.value
    temporaryDefaultUnitId.value = null
    if (restoreUnitId !== null) {
      selectedUnitId.value = restoreUnitId
    }
    screen.value = courseSetupCompleted.value ? 'home' : 'courseSetup'
    checkupQuestions.value = []
    checkupAnswers.value = []
    checkupIndex.value = 0
    resetRecognition()
    spellingInput.value = ''
    checkupLimit.value = 0
    dictationPlan.value = null
    dictationIndex.value = 0
    dictationInProgress.value = false
    clearUnfinishedDictation()
    dictationInput.value = ''
    dictationRecords.value = []
    showDictationAnswer.value = false
    dictationSourceWords.value = null
    selectedDictationQuickCount.value = null
    setDefaultDictationSelection(true)
    dictationResultConfirmed.value = false
    dictationReward.value = null
    learningPowerAward.value = null
    learningPowerPending.value = false
    dictationReviewEligibleWordIds.value = []
    submittedDictationWordKeys.clear()
    learningPowerSettlementSessionId = ''
    scrollToTop()
  }

  function showScreen(nextScreen: AppScreen) {
    screen.value = nextScreen
    scrollToTop()
  }

  function resetRecognition() {
    selectedMeaning.value = ''
    recognitionState.value = 'idle'
  }

  function setDefaultDictationSelection(excludeMastered: boolean) {
    dictationExcludesMasteredWords.value = excludeMastered
    selectedDictationQuickCount.value = null
    const sourceWords = dictationSourceWords.value ?? unitWords.value
    selectedDictationWordIds.value = sourceWords
      .filter(word => !excludeMastered || !masteredWordIdSet.value.has(word.id))
      .map(word => word.id)
  }

  function recordWeakWord(wordId: string, source: WeakWordSource) {
    if (masteredWordIdSet.value.has(activeProgressId(wordId))) {
      const nextMasteredIds = masteredWordIds.value.filter(id => activeProgressId(id) !== activeProgressId(wordId))
      masteredWordIds.value = nextMasteredIds
      saveWordIds(MASTERED_WORD_IDS_KEY, nextMasteredIds)
    }
    if (rawWeakWordSources.value[wordId] !== source) {
      rawWeakWordSources.value = { ...rawWeakWordSources.value, [wordId]: source }
      try {
        uni.setStorageSync(SAVED_WEAK_WORD_SOURCES_KEY, rawWeakWordSources.value)
      } catch {
        // Storage can be unavailable in restricted preview contexts.
      }
    }
    if (savedWeakWordIdSet.value.has(activeProgressId(wordId))) return

    const nextIds = [wordId, ...savedWeakWordIds.value]
    savedWeakWordIds.value = nextIds
    saveWordIds(SAVED_WEAK_WORD_IDS_KEY, nextIds, [wordId])
  }

  function removeWeakWords(wordIds: string[]) {
    if (wordIds.length === 0) return

    const removeSet = new Set(wordIds.map(activeProgressId))
    const nextIds = savedWeakWordIds.value.filter(id => !removeSet.has(activeProgressId(id)))
    savedWeakWordIds.value = nextIds
    selectedWeakWordIds.value = selectedWeakWordIds.value.filter(id => !removeSet.has(activeProgressId(id)))
    rawWeakWordSources.value = Object.fromEntries(
      Object.entries(rawWeakWordSources.value).filter(([id]) => !removeSet.has(activeProgressId(id)))
    )
    try {
      uni.setStorageSync(SAVED_WEAK_WORD_SOURCES_KEY, rawWeakWordSources.value)
    } catch {
      // Storage can be unavailable in restricted preview contexts.
    }
    saveWordIds(SAVED_WEAK_WORD_IDS_KEY, nextIds)
  }

  function recordMasteredWords(wordIds: string[]) {
    if (wordIds.length === 0) return

    recordMasteryEvents([...new Set(wordIds.map(activeProgressId))]
      .filter(id => !masteredWordIdSet.value.has(id) && !progressIndex.value.isRetired(id)))
    const nextIds = Array.from(new Set([...masteredWordIds.value, ...wordIds]))
    masteredWordIds.value = nextIds
    saveWordIds(MASTERED_WORD_IDS_KEY, nextIds, wordIds)
    removeWeakWords(wordIds)
  }

  function submitWeakWordReviewScores(wordIds: string[], reviewSessionId = createLearningSessionId('review')) {
    const uniqueIds = Array.from(new Set(wordIds))
    if (uniqueIds.length === 0) return
    void submitMistakeReviews({ reviewSessionId, wordIds: uniqueIds })
      .catch(error => console.warn('[usePracticeSession] weak-word review score failed', error))
  }

  function recordCheckupAnswer(answer: CheckupAnswer) {
    checkupAnswers.value = [...checkupAnswers.value, answer]
    if (answer.status !== 'mastered') {
      recordWeakWord(answer.wordId, 'checkup')
      return
    }

    recordMasteredWords([answer.wordId])
  }

  function moveToNextCheckupQuestion() {
    if (checkupIndex.value < checkupQuestions.value.length - 1) {
      checkupIndex.value += 1
      spellingInput.value = ''
      resetRecognition()
      screen.value = 'checkup'
      scrollToTop()
      return
    }

    screen.value = 'report'
    scrollToTop()
  }

  function beginCheckup(targetWords: WordEntry[], limit: number) {
    if (targetWords.length === 0) return

    checkupQuestions.value = createCheckupQuestions(targetWords, limit, unitWords.value)
    checkupAnswers.value = []
    checkupIndex.value = 0
    spellingInput.value = ''
    resetRecognition()
    screen.value = 'checkup'
    scrollToTop()
  }

  function openCheckupSetup() {
    checkupLimit.value = 0
    screen.value = 'checkupSetup'
    scrollToTop()
  }

  function setCheckupLimit(limit: number) {
    if (!Number.isFinite(limit) || limit <= 0) {
      checkupLimit.value = 0
      return
    }

    checkupLimit.value = normalizeCheckupLimit(limit, activeWords.value.length)
  }

  function startCheckup() {
    beginCheckup(activeWords.value, effectiveCheckupLimit.value)
  }

  function startReportWeakCheckup() {
    if (weakWords.value.length > 0) {
      beginCheckup(weakWords.value, weakWords.value.length)
      return
    }

    startCheckup()
  }

  function startSelectedWeakCheckup() {
    beginCheckup(selectedWeakWords.value, selectedWeakWords.value.length)
  }

  function openWeakbook() {
    void expandPracticeSessionWordbankIfNeeded()
    const availableIds = savedWeakWords.value.map(word => word.id)
    if (!weakbookSelectionInitialized.value) {
      selectedWeakWordIds.value = []
      weakbookSelectionInitialized.value = true
    } else {
      const availableIdSet = new Set(availableIds)
      selectedWeakWordIds.value = selectedWeakWordIds.value.filter(id => availableIdSet.has(id))
    }
    screen.value = 'weakbook'
    scrollToTop()
  }

  function openUnitWords(masteredFirst = false) {
    unitWordsMasteredFirst.value = masteredFirst
    screen.value = 'unitWords'
    scrollToTop()
  }

  function openWordDetail(
    wordId: string,
    options?: {
      source?: 'unitWords' | 'weakbook'
      orderedWordIds?: string[]
    }
  ) {
    const source = options?.source ?? 'unitWords'
    const unitWordIdSet = new Set(unitWords.value.map(word => word.id))
    const availableIds = source === 'weakbook'
      ? (options?.orderedWordIds ?? savedWeakWords.value.map(word => word.id))
          .filter(id => unitWordIdSet.has(id))
      : unitWordDetailOrderedIds.value

    wordDetailOrderedIds.value = availableIds.includes(wordId)
      ? availableIds
      : unitWordDetailOrderedIds.value
    selectedWordDetailId.value = wordId
    screen.value = 'wordDetail'
    scrollToTop()
  }

  function previousWordDetail() {
    const ids = wordDetailOrderedIds.value
    const index = ids.indexOf(selectedWordDetailId.value)
    if (index <= 0) return

    const previousId = ids[index - 1]
    if (!previousId) return

    selectedWordDetailId.value = previousId
    scrollToTop()
  }

  function nextWordDetail() {
    const ids = wordDetailOrderedIds.value
    const index = ids.indexOf(selectedWordDetailId.value)
    if (index < 0 || index >= ids.length - 1) return

    const nextId = ids[index + 1]
    if (!nextId) return

    selectedWordDetailId.value = nextId
    scrollToTop()
  }

  function toggleWeakWordSelection(wordId: string) {
    selectedWeakWordIds.value = selectedWeakWordIds.value.includes(wordId)
      ? selectedWeakWordIds.value.filter(id => id !== wordId)
      : [...selectedWeakWordIds.value, wordId]
  }

  function selectAllWeakWords() {
    selectedWeakWordIds.value = savedWeakWords.value.map(word => word.id)
  }

  function clearWeakWordSelection() {
    selectedWeakWordIds.value = []
  }

  function markSelectedWeakWordsKnown() {
    const wordIds = [...selectedWeakWordIds.value]
    submitWeakWordReviewScores(wordIds)
    recordMasteredWords(wordIds)
  }

  function saveWeakWord(wordId: string) {
    triggerHapticFeedback('light')
    recordWeakWord(wordId, 'manual')
  }

  function markUnitWordKnown(wordId: string) {
    triggerHapticFeedback('light')
    if (masteredWordIdSet.value.has(wordId)) {
      const nextIds = masteredWordIds.value.filter(id => activeProgressId(id) !== activeProgressId(wordId))
      masteredWordIds.value = nextIds
      saveWordIds(MASTERED_WORD_IDS_KEY, nextIds)

      if (unitWords.value.some(word => word.id === wordId) && !selectedDictationWordIds.value.includes(wordId)) {
        selectedDictationWordIds.value = [...selectedDictationWordIds.value, wordId]
      }
      return
    }

    if (savedWeakWordIdSet.value.has(activeProgressId(wordId))) {
      submitWeakWordReviewScores([wordId])
    }
    recordMasteredWords([wordId])
  }

  function isUnitWordMastered(wordId: string): boolean {
    return masteredWordIdSet.value.has(wordId)
  }

  function selectMeaning(choice: string) {
    const question = currentCheckupQuestion.value
    if (!question || recognitionState.value !== 'idle') return

    selectedMeaning.value = choice
    const correct = choice === question.word.meaning
    recognitionState.value = correct ? 'correct' : 'wrong'
    triggerHapticFeedback(correct ? 'medium' : 'heavy')

    if (correct) {
      setTimeout(() => {
        if (screen.value === 'checkup' && recognitionState.value === 'correct') {
          screen.value = 'spelling'
        }
      }, CORRECT_ADVANCE_DELAY_MS)
      return
    }

    recordCheckupAnswer(gradeCheckupAnswer(question, choice, ''))
  }

  function nextAfterWrong() {
    if (recognitionState.value !== 'wrong') return
    moveToNextCheckupQuestion()
  }

  function submitSpelling() {
    const question = currentCheckupQuestion.value
    if (!question || !selectedMeaning.value || !spellingInput.value.trim()) return

    const answer = gradeCheckupAnswer(question, selectedMeaning.value, spellingInput.value)
    triggerHapticFeedback(answer.spellingCorrect ? 'medium' : 'heavy')
    recordCheckupAnswer(answer)
    moveToNextCheckupQuestion()
  }

  function openDictationSetup(options?: { scrollToTop?: boolean }) {
    dictationSourceWords.value = null
    setDefaultDictationSelection(true)
    screen.value = 'dictationSetup'
    if (options?.scrollToTop !== false) {
      scrollToTop()
    }
  }

  function openSelectedWeakDictationSetup() {
    const selected = selectedWeakWords.value
    if (selected.length === 0) return

    dictationSourceWords.value = selected
    selectedDictationQuickCount.value = null
    dictationExcludesMasteredWords.value = false
    selectedDictationWordIds.value = selected.map(word => word.id)
    screen.value = 'dictationSetup'
    scrollToTop()
  }

  function backFromDictationSetup() {
    if (dictationSourceWords.value) {
      screen.value = 'weakbook'
      scrollToTop()
      return
    }

    resetPractice()
  }

  function openDictationWordPicker() {
    if (selectedDictationWordIds.value.length === 0) {
      selectedDictationWordIds.value = dictationPickerWords.value.map(word => word.id)
    }
    screen.value = 'dictationWords'
    scrollToTop()
  }

  function backFromDictationWordPicker() {
    screen.value = 'dictationSetup'
    scrollToTop()
  }

  function toggleDictationWordSelection(wordId: string) {
    selectedDictationQuickCount.value = null
    selectedDictationWordIds.value = selectedDictationWordIds.value.includes(wordId)
      ? selectedDictationWordIds.value.filter(id => id !== wordId)
      : [...selectedDictationWordIds.value, wordId]
  }

  function selectAllDictationWords() {
    if (allDictationWordsSelected.value) {
      clearDictationWordSelection()
      return
    }

    selectedDictationQuickCount.value = null
    selectedDictationWordIds.value = dictationPickerWords.value.map(word => word.id)
  }

  function quickSelectDictationWords(count: number) {
    const normalizedCount = Math.min(Math.max(0, Math.round(count)), dictationPickerWords.value.length)

    if (
      normalizedCount > 0
      && selectedDictationQuickCount.value === normalizedCount
      && selectedDictationWordCount.value === normalizedCount
    ) {
      clearDictationWordSelection()
      return
    }

    if (normalizedCount <= 0) {
      clearDictationWordSelection()
      return
    }

    selectedDictationQuickCount.value = normalizedCount
    selectedDictationWordIds.value = sampleWords(dictationPickerWords.value, normalizedCount).map(word => word.id)
  }

  function clearDictationWordSelection() {
    selectedDictationQuickCount.value = null
    selectedDictationWordIds.value = []
  }

  function setDictationExcludeMasteredWords(excludesMastered: boolean) {
    if (dictationExcludesMasteredWords.value === excludesMastered) return

    selectedDictationQuickCount.value = null
    dictationExcludesMasteredWords.value = excludesMastered

    if (dictationExcludesMasteredWords.value) {
      const allowedIds = new Set(dictationPickerWords.value.map(word => word.id))
      selectedDictationWordIds.value = selectedDictationWordIds.value.filter(id => allowedIds.has(id))
      return
    }

    const masteredIds = dictationPickerBaseWords.value
      .filter(word => masteredWordIdSet.value.has(word.id))
      .map(word => word.id)
    selectedDictationWordIds.value = Array.from(new Set([...selectedDictationWordIds.value, ...masteredIds]))
  }

  function toggleExcludeMasteredDictationWords() {
    setDictationExcludeMasteredWords(!dictationExcludesMasteredWords.value)
  }

  function confirmDictationWordSelection() {
    if (selectedDictationWordIds.value.length === 0) return
    screen.value = 'dictationSetup'
    scrollToTop()
  }

  function startDictation() {
    if (targetDictationWords.value.length === 0) {
      uni.showToast({
        title: '请先选择单词',
        icon: 'none'
      })
      return
    }

    const plan = createDictationPlan(
      targetDictationWords.value,
      dictationMode.value,
      DEFAULT_DICTATION_ACCENT,
      dictationPrompt.value,
      dictationIntervalSeconds.value,
      dictationOrder.value,
      dictationRepeatCount.value
    )
    dictationPlan.value = plan
    dictationMode.value = plan.mode
    dictationIndex.value = 0
    dictationInProgress.value = true
    saveUnfinishedDictation(plan, 0)
    dictationInput.value = ''
    dictationRecords.value = []
    showDictationAnswer.value = false
    dictationResultConfirmed.value = false
    dictationReviewEligibleWordIds.value = plan.words
      .filter(word => savedWeakWordIdSet.value.has(activeProgressId(word.id)))
      .map(word => word.id)
    submittedDictationWordKeys.clear()
    learningPowerSettlementSessionId = ''
    learningPowerAward.value = null
    learningPowerPending.value = false
    screen.value = 'dictation'
    scrollToTop()
  }

  function submitDictationRecognition(known: boolean) {
    const entry = currentDictationEntry.value
    if (!entry || dictationMode.value !== 'recognition') return
    if (dictationRecords.value.some(record => record.wordId === entry.id)) return

    if (known) {
      dictationRecords.value = [
        ...dictationRecords.value,
        {
          wordId: entry.id,
          input: '',
          correct: true
        }
      ]
      recordMasteredWords([entry.id])
      triggerHapticFeedback('medium')
    } else {
      markDictationWordForgotten(entry.id)
      triggerHapticFeedback('heavy')
    }

    nextDictation()
  }

  function submitDictationInput() {
    const entry = currentDictationEntry.value
    if (!entry || dictationMode.value !== 'online' || !dictationInput.value.trim() || showDictationAnswer.value) return

    const record = gradeDictationInput(entry, dictationInput.value)
    triggerHapticFeedback(record.correct ? 'medium' : 'heavy')
    const nextRecord: DictationRecord = record.correct
      ? record
      : {
          ...record,
          forgotten: true
        }
    dictationRecords.value = [...dictationRecords.value, nextRecord]
    if (!record.correct) {
      recordWeakWord(entry.id, 'dictation')
    }
    showDictationAnswer.value = true

    if (record.correct) {
      const wordId = entry.id
      setTimeout(() => {
        if (screen.value === 'dictation' && currentDictationEntry.value?.id === wordId && showDictationAnswer.value) {
          nextDictation()
        }
      }, DICTATION_CORRECT_ADVANCE_DELAY_MS)
    }
  }

  function setDictationWordForgotten(wordId: string, forgotten: boolean) {
    const word = dictationPlan.value?.words.find(word => word.id === wordId)
    if (!word) return

    if (forgotten) {
      recordWeakWord(word.id, 'dictation')
    }

    const existingRecord = dictationRecords.value.find(record => record.wordId === word.id)
    if (existingRecord) {
      dictationRecords.value = dictationRecords.value.map(record => {
        if (record.wordId !== word.id) return record

        return {
          ...record,
          correct: !forgotten,
          forgotten
        }
      })
    } else {
      dictationRecords.value = [
        ...dictationRecords.value,
        {
          wordId: word.id,
          input: '',
          correct: !forgotten,
          forgotten
        }
      ]
    }
  }

  function markDictationWordForgotten(wordId: string) {
    setDictationWordForgotten(wordId, true)
  }

  function toggleDictationReportWordStatus(wordId: string) {
    if (dictationResultConfirmed.value) return

    const record = dictationRecords.value.find(record => record.wordId === wordId)
    setDictationWordForgotten(wordId, record?.forgotten !== true)
  }

  function startForgottenDictation() {
    const forgottenIds = new Set(dictationRecords.value
      .filter(record => record.forgotten)
      .map(record => record.wordId))
    const forgottenWords = (dictationPlan.value?.words ?? []).filter(word => forgottenIds.has(word.id))

    if (forgottenWords.length === 0) {
      uni.showToast({
        title: '没有需要再听的生词',
        icon: 'none'
      })
      return
    }

    dictationSourceWords.value = forgottenWords
    selectedDictationQuickCount.value = null
    selectedDictationWordIds.value = forgottenWords.map(word => word.id)
    dictationExcludesMasteredWords.value = false
    startDictation()
  }

  function markCurrentDictationForgotten() {
    const entry = currentDictationEntry.value
    if (!entry) return

    markDictationWordForgotten(entry.id)

    if (dictationMode.value === 'online') {
      showDictationAnswer.value = true
    }

    const wordId = entry.id
    setTimeout(() => {
      if (screen.value === 'dictation' && currentDictationEntry.value?.id === wordId) {
        nextDictation()
      }
    }, FORGOTTEN_ADVANCE_DELAY_MS)
  }

  function submitCurrentDictationWordScores() {
    const plan = dictationPlan.value
    const entry = currentDictationEntry.value
    if (!plan || !entry) return
    const submissionKey = `${plan.id}:${entry.id}`
    if (submittedDictationWordKeys.has(submissionKey)) return
    submittedDictationWordKeys.add(submissionKey)

    void submitDictationWordCompletion({
      sessionId: plan.id,
      unitId: entry.unitId,
      wordId: entry.id
    }).catch(error => console.warn('[usePracticeSession] dictation word score failed', error))

    if (dictationReviewEligibleWordIds.value.includes(entry.id)) {
      submitWeakWordReviewScores([entry.id], plan.id)
    }
  }

  function settleDictationLearningPower() {
    const completedPlan = dictationPlan.value
    if (!completedPlan || learningPowerSettlementSessionId === completedPlan.id) return
    learningPowerSettlementSessionId = completedPlan.id
    const completedUnit = selectedUnit.value
    const forgottenWordIds = new Set(dictationRecords.value
      .filter(record => record.forgotten)
      .map(record => record.wordId))

    learningPowerAward.value = null
    learningPowerPending.value = true
    void submitDictationCompletion({
      sessionId: completedPlan.id,
      unitId: completedUnit?.unitId ?? completedPlan.words[0]?.unitId ?? '',
      unitName: completedUnit?.unitName ?? completedPlan.words[0]?.unitName ?? '当前 Unit',
      unitWordCount: completedUnit?.words.length ?? completedPlan.words.length,
      completed: true,
      wordResults: completedPlan.words.map(word => ({
        wordId: word.id,
        correct: !forgottenWordIds.has(word.id)
      })),
      reviewedWeakWordIds: dictationReviewEligibleWordIds.value
    }).then((award) => {
      if (dictationPlan.value?.id !== completedPlan.id) return
      learningPowerAward.value = award
      if (award) {
        trackAnalyticsEvent('learning_power_awarded', {
          earned: award.earned,
          validDictation: award.validDictation,
          rank: award.myRank
        })
      }
    }).catch(error => {
      console.warn('[usePracticeSession] learning power settlement failed', error)
    }).finally(() => {
      if (dictationPlan.value?.id === completedPlan.id) {
        learningPowerPending.value = false
      }
    })
  }

  function confirmDictationResult() {
    if (!dictationPlan.value || dictationResultConfirmed.value) return

    const beforeMasteredIds = new Set(masteredWordIdSet.value)
    const beforeUnitMastered = unitWords.value.filter(word => beforeMasteredIds.has(word.id)).length
    const forgottenWordIds = new Set(dictationRecords.value
      .filter(record => record.forgotten)
      .map(record => record.wordId))
    const masteredIds = dictationPlan.value.words
      .filter(word => !forgottenWordIds.has(word.id))
      .map(word => word.id)
    const newlyMasteredCount = masteredIds.filter(id => !beforeMasteredIds.has(activeProgressId(id))).length

    recordMasteredWords(masteredIds)
    todayDictationWordCount.value = recordTodayDictationWords(dictationPlan.value.words.length)
    dictationResultConfirmed.value = true

    const afterMasteredIds = new Set(masteredWordIdSet.value)
    const afterUnitMastered = unitWords.value.filter(word => afterMasteredIds.has(word.id)).length
    const total = unitWordCount.value
    const allCorrect = forgottenWordIds.size === 0

    dictationReward.value = {
      total: dictationPlan.value.words.length,
      masteredCount: masteredIds.length,
      newlyMasteredCount,
      forgottenCount: forgottenWordIds.size,
      beforeMastered: beforeUnitMastered,
      afterMastered: afterUnitMastered,
      beforePercent: total === 0 ? 0 : Math.round((beforeUnitMastered / total) * 100),
      afterPercent: total === 0 ? 0 : Math.round((afterUnitMastered / total) * 100),
      allCorrect
    }
    triggerHapticFeedback(allCorrect ? 'heavy' : 'medium')
    if (allCorrect) {
      setTimeout(() => triggerHapticFeedback('heavy'), 130)
    }
    screen.value = 'dictationReward'
    scrollToTop()
  }

  function finishDictationReward() {
    dictationReward.value = null
    resetPractice()
  }

  function refreshTodayDictationWordCount() {
    todayDictationWordCount.value = loadTodayDictationWordCount()
  }

  function revealPaperAnswer() {
    if (showDictationAnswer.value) return
    showDictationAnswer.value = true
  }

  function resumeDictation() {
    if (!dictationInProgress.value || !dictationPlan.value || !currentDictationEntry.value) return

    screen.value = 'dictation'
    scrollToTop()
  }

  function previousDictation() {
    if (!dictationPlan.value || dictationIndex.value <= 0) return

    dictationIndex.value -= 1
    dictationInput.value = ''
    showDictationAnswer.value = false
    saveUnfinishedDictation(dictationPlan.value, dictationIndex.value)
    scrollToTop()
  }

  function nextDictation() {
    if (!dictationPlan.value) return

    submitCurrentDictationWordScores()

    if (dictationIndex.value < dictationPlan.value.words.length - 1) {
      dictationIndex.value += 1
      dictationInput.value = ''
      showDictationAnswer.value = false
      saveUnfinishedDictation(dictationPlan.value, dictationIndex.value)
      scrollToTop()
      return
    }

    dictationInProgress.value = false
    clearUnfinishedDictation()
    selectedWeakWordIds.value = savedWeakWords.value.map(word => word.id)
    screen.value = 'dictationReport'
    settleDictationLearningPower()
    scrollToTop()
  }

  if (resumeScreen === 'courseSetup') {
    prepareCourseSetupScreen()
  } else if (!initiallyCompletedCourseSetup && !courseSetupUnitId.value) {
    setCourseDraftToFirstUnit(courseSetupStage.value)
  }

  return {
    activeWords,
    adoptProgress,
    adoptWords,
    checkupAnswers,
    checkupIndex,
    checkupLimit,
    checkupLimitOptions,
    checkupProgressLabel,
    checkupQuestions,
    checkupSummary,
    allWeakWordsSelected,
    allDictationWordsSelected,
    backFromDictationSetup,
    backFromDictationWordPicker,
    clearWeakWordSelection,
    clearDictationWordSelection,
    confirmDictationWordSelection,
    confirmDictationResult,
    confirmCourseSetup,
    courseSetupBookId,
    courseSetupBookOptions,
    courseSetupCanConfirm,
    courseSetupCompleted,
    courseSetupGrade,
    courseSetupGradeOptions,
    courseSetupPublisherId,
    courseSetupActivePublisherId,
    courseSetupPublisherOptions,
    courseSetupStage,
    courseSetupStageOptions,
    courseSetupUnitId,
    courseSetupUnitOptions,
    currentCheckupQuestion,
    currentDictationEntry,
    dictationAudioReady,
    dictationAudioUrl,
    dictationIndex,
    dictationInProgress,
    dictationInput,
    dictationIntervalSeconds,
    dictationMode,
    dictationOrder,
    dictationPlan,
    dictationQuickPickOptions,
    dictationProgressLabel,
    dictationPrompt,
    dictationRecords,
    dictationReward,
    learningPowerAward,
    learningPowerPending,
    dictationResultConfirmed,
    dictationRepeatCount,
    dictationSummary,
    dictationTitle,
    dictationExcludesMasteredWords,
    dictationForgottenWords,
    dictationWrongWords,
    dictationPickerDisplayWords,
    dictationPickerWords,
    effectiveCheckupLimit,
    finishDictationReward,
    isUnitWordMastered,
    markSelectedWeakWordsKnown,
    markCurrentDictationForgotten,
    markDictationWordForgotten,
    markUnitWordKnown,
    saveWeakWord,
    masteredUnitWordCount,
    openDictationSetup,
    openDictationWordPicker,
    openCheckupSetup,
    openCourseSetup,
    prepareCourseSetupScreen,
    openSelectedWeakDictationSetup,
    openUnitWords,
    openWordDetail,
    openWeakbook,
    nextAfterWrong,
    nextWordDetail,
    previousWordDetail,
    recognitionState,
    resetPractice,
    resumeDictation,
    revealPaperAnswer,
    refreshTodayDictationWordCount,
    screen,
    selectMeaning,
    selectAllDictationWords,
    selectAllWeakWords,
    quickSelectDictationWords,
    selectedMeaning,
    selectedBookIndex,
    selectedPublisherIndex,
    selectedSchoolStageIndex,
    selectedUnit,
    selectedUnitIndex,
    selectedUnitQuickIndex,
    selectedWeakWordCount,
    selectedWeakWordIds,
    selectedWeakWords,
    selectedDictationWordCount,
    selectedDictationQuickCount,
    selectedDictationWordIds,
    selectedDictationWords,
    schoolStageOptions,
    publisherOptions,
    bookOptions,
    savedWeakWords,
    savedWeakWordSources,
    setSelectedUnit,
    setTemporaryUnit,
    setSelectedBookByIndex,
    setCheckupLimit,
    setCourseSetupBook,
    setCourseSetupGrade,
    setCourseSetupPublisher,
    setCourseSetupStage,
    setCourseSetupUnit,
    setDictationExcludeMasteredWords,
    setSelectedPublisherByIndex,
    setSelectedSchoolStageByIndex,
    setSelectedUnitByIndex,
    setSelectedUnitQuickByIndex,
    showScreen,
    showDictationAnswer,
    spellingInput,
    startCheckup,
    startReportWeakCheckup,
    startSelectedWeakCheckup,
    startDictation,
    startForgottenDictation,
    submitDictationInput,
    submitDictationRecognition,
    submitSpelling,
    targetDictationWords,
    todayDictationWordCount,
    toggleExcludeMasteredDictationWords,
    toggleDictationReportWordStatus,
    toggleDictationWordSelection,
    toggleWeakWordSelection,
    hasPreviousWordDetail,
    hasNextWordDetail,
    wordDetailEntry,
    wordDetailProgressLabel,
    unitQuickOptions,
    unitLabel,
    unitOptions,
    unitMasteryLabel,
    unitMasteryPercent,
    unitWordCount,
    unitWords,
    unitWordsMasteredFirst,
    units,
    weakWords,
    nextDictation,
    previousDictation
  }
}

type PracticeSession = ReturnType<typeof createPracticeSession>

let practiceSession: PracticeSession | null = null
let sessionInitPromise: Promise<PracticeSession> | null = null
let sessionRefreshInFlight: Promise<boolean> | null = null
let pendingScreenAfterRemount: AppScreen | null = null
let cloudProgressRestoreInFlight: Promise<void> | null = null
let cloudProgressRestored = false

function progressContentMatches(left: ProgressSnapshot, right: ProgressSnapshot): boolean {
  const sameIds = (leftIds: string[], rightIds: string[]) => {
    if (leftIds.length !== rightIds.length) return false
    const rightSet = new Set(rightIds)
    return leftIds.every(id => rightSet.has(id))
  }

  return sameIds(left.masteredWordIds, right.masteredWordIds)
    && sameIds(left.savedWeakWordIds, right.savedWeakWordIds)
    && left.selectedUnitId === right.selectedUnitId
    && left.courseSetupCompleted === right.courseSetupCompleted
}

async function applyCloudProgress(session: PracticeSession, remote: ProgressSnapshot) {
  const merged = mergeProgress(readLocalProgressSnapshot(), remote)
  writeLocalProgressSnapshot(merged)

  if (merged.selectedUnitId && !findUnit(session.units.value, merged.selectedUnitId)) {
    const publisherId = publisherIdFromUnitId(merged.selectedUnitId)
    if (publisherId) {
      await ensurePublisherLoaded(publisherId)
      session.adoptWords(await ensureWordbankLoaded())
    }
  }

  session.adoptProgress(merged)
  markProgressUpdatedAt(merged.updatedAt)

  if (!progressContentMatches(merged, remote)) {
    scheduleProgressUpload(merged, 300)
  }
}

export function restorePracticeCloudProgress(): Promise<void> {
  if (cloudProgressRestored) return Promise.resolve()
  if (cloudProgressRestoreInFlight) return cloudProgressRestoreInFlight

  cloudProgressRestoreInFlight = (async () => {
    const session = practiceSession ?? await ensurePracticeSessionReady()
    const sessionPayload = await ensureUserSession()
    if (!sessionPayload) return

    await applyCloudProgress(session, sessionPayload.progress)
    setCachedDashboard(sessionPayload.dashboard)
    cloudProgressRestored = true
  })().catch(error => {
    console.warn('[usePracticeSession] cloud progress restore failed', error)
  }).finally(() => {
    cloudProgressRestoreInFlight = null
  })

  return cloudProgressRestoreInFlight
}

export async function expandPracticeSessionWordbankIfNeeded(): Promise<void> {
  const beforeCount = getLoadedWordCount()
  const weakPublisherIds = new Set(
    readLocalProgressSnapshot().savedWeakWordIds
      .map(publisherIdFromUnitId)
      .filter(Boolean)
  )

  for (const publisherId of weakPublisherIds) {
    if (isPublisherLoaded(publisherId)) continue
    try {
      await ensurePublisherLoaded(publisherId)
    } catch (error) {
      console.warn('[usePracticeSession] weakbook publisher load failed', publisherId, error)
    }
  }

  if (getLoadedWordCount() <= beforeCount) return

  const words = await ensureWordbankLoaded()
  const session = practiceSession ?? await ensurePracticeSessionReady()
  session.adoptWords(words)
}

onWordbankExpanded(() => {
  if (!practiceSession) return
  if (readLocalProgressSnapshot().courseSetupCompleted) return
  if (practiceSession.screen.value === 'courseSetup') return

  void expandPracticeSessionWordbankIfNeeded()
})

export async function confirmCourseSetupAndEnter(): Promise<boolean> {
  const session = practiceSession
  if (!session?.courseSetupCanConfirm.value) return false

  const unitId = session.courseSetupUnitId.value
  const publisherId = publisherIdFromUnitId(unitId)
  if (!publisherId || !isUnitIdInCatalog(getWordbankManifest(), unitId)) {
    uni.showToast({ title: '当前词库暂未上线', icon: 'none' })
    return false
  }

  // An already-expanded publisher resolves synchronously, so the popup would only
  // add its own fade animation to an otherwise instant switch.
  const showsLoading = !isPublisherLoaded(publisherId)
  if (showsLoading) {
    uni.showLoading({ title: '加载词库中', mask: true })
  }

  let words: WordEntry[]
  try {
    await ensurePublisherLoaded(publisherId)
    words = await ensureWordbankLoaded()
  } catch (error) {
    // hideLoading must run before showToast: both share one native popup slot,
    // so hiding afterwards would immediately dismiss the message.
    if (showsLoading) uni.hideLoading()
    console.warn('[usePracticeSession] wordbank download failed', publisherId, error)
    uni.showToast({ title: '词库下载失败，请检查网络', icon: 'none' })
    return false
  }

  const unit = findUnit(groupUnits(words), unitId)
  if (showsLoading) uni.hideLoading()

  if (!unit) {
    console.warn('[usePracticeSession] unit missing after load', unitId, words.length)
    uni.showToast({ title: '该单元暂未上线', icon: 'none' })
    return false
  }

  saveSelectedUnitId(unitId)
  saveCourseSetupCompleted()
  // markProgressDirty only persists the timestamp after a debounce, so stamp it now:
  // a boot snapshot landing later must not look newer than this choice.
  markProgressUpdatedAt(new Date().toISOString())

  session.adoptWords(words)
  session.courseSetupCompleted.value = true
  session.setSelectedUnit(unit)
  session.screen.value = 'home'
  return true
}

async function loadSharedUnit(unitId: string): Promise<{ session: PracticeSession; unit: UnitGroup } | null> {
  const normalizedUnitId = unitId.trim()
  await ensureManifestReady()

  if (!normalizedUnitId || !isUnitIdInCatalog(getWordbankManifest(), normalizedUnitId)) {
    uni.showToast({ title: '这个单元暂时无法打开', icon: 'none' })
    return null
  }

  const publisherId = publisherIdFromUnitId(normalizedUnitId)
  const showsLoading = !isPublisherLoaded(publisherId)
  if (showsLoading) {
    uni.showLoading({ title: '正在打开同学挑战', mask: true })
  }

  let words: WordEntry[]
  try {
    await ensurePublisherLoaded(publisherId)
    words = await ensureWordbankLoaded()
  } catch (error) {
    if (showsLoading) uni.hideLoading()
    console.warn('[usePracticeSession] challenge wordbank download failed', publisherId, error)
    uni.showToast({ title: '挑战加载失败，请检查网络', icon: 'none' })
    return null
  }

  const unit = findUnit(groupUnits(words), normalizedUnitId)
  if (showsLoading) uni.hideLoading()

  if (!unit) {
    uni.showToast({ title: '这个单元暂时无法打开', icon: 'none' })
    return null
  }

  const session = practiceSession ?? await ensurePracticeSessionReady()
  session.adoptWords(words)
  return { session, unit }
}

async function prepareUnitChallenge(unitId: string): Promise<boolean> {
  const loaded = await loadSharedUnit(unitId)
  if (!loaded) return false

  loaded.session.setTemporaryUnit(loaded.unit)
  return true
}

export async function openUnitDictationChallenge(unitId: string): Promise<boolean> {
  const opened = await prepareUnitChallenge(unitId)
  if (!opened) return false

  const session = practiceSession ?? await ensurePracticeSessionReady()
  session.openDictationSetup({ scrollToTop: false })
  return true
}

export async function openSharedUnitHome(unitId: string): Promise<boolean> {
  const loaded = await loadSharedUnit(unitId)
  if (!loaded) return false

  const { session, unit } = loaded
  session.setSelectedUnit(unit)
  saveCourseSetupCompleted()
  markProgressUpdatedAt(new Date().toISOString())
  session.courseSetupCompleted.value = true
  session.screen.value = 'home'
  return true
}

export async function openUnitWordMatchChallenge(unitId: string): Promise<boolean> {
  return prepareUnitChallenge(unitId)
}

export function resetPracticeSessionState() {
  practiceSession = null
  sessionInitPromise = null
  pendingScreenAfterRemount = null
  cloudProgressRestoreInFlight = null
  cloudProgressRestored = false
}

export function resetPracticeSessionForTests() {
  resetPracticeSessionState()
  resetWordbankCacheForTests()
}

export async function ensurePracticeSessionReady(): Promise<PracticeSession> {
  if (practiceSession) return practiceSession
  if (!sessionInitPromise) {
    sessionInitPromise = (async () => {
      const progress = readLocalProgressSnapshot()
      let words: WordEntry[] = []
      if (progress.courseSetupCompleted) {
        words = await ensureWordbankLoaded()
      } else {
        await ensureManifestReady()
      }

      practiceSession = createPracticeSession(words)

      return practiceSession
    })()
  }
  return sessionInitPromise
}

export async function flushPracticeCloudSync(): Promise<void> {
  const session = practiceSession ?? await ensurePracticeSessionReady()
  const sessionPayload = await ensureUserSession()
  const remote = await pullRemoteProgress() ?? sessionPayload?.progress ?? null

  if (remote) {
    await applyCloudProgress(session, remote)
  }

  await flushProgressUpload()
}

export function isPracticeSessionReady(): boolean {
  return practiceSession !== null
}

export function refreshPracticeSessionIfWordbankUpdated(): Promise<boolean> {
  if (!sessionRefreshInFlight) {
    sessionRefreshInFlight = (async () => {
      const updated = await refreshWordbankIfUpdated()
      if (!updated) return false

      const session = practiceSession ?? await ensurePracticeSessionReady()
      session.adoptWords(await ensureWordbankLoaded())
      return true
    })().finally(() => {
      sessionRefreshInFlight = null
    })
  }
  return sessionRefreshInFlight
}

export function usePracticeSession(): PracticeSession {
  if (!practiceSession) {
    throw new Error('Practice session is not ready. Call ensurePracticeSessionReady() first.')
  }

  return practiceSession
}
