/**
 * Row plan for the result surfaces.
 *
 * The board is a photo sheet: it fills the panel, never scrolls while it can
 * help it, and every picture keeps its whole frame (contain, never cover). The
 * default count table is kept for callers that have not measured the pictures
 * yet. Once the sheet has a width and each card has an aspect ratio, the
 * planner picks the widest column count that still leaves every picture
 * readable, so a batch of portrait renders does not leave a half-empty row
 * under a two-over-one arrangement (#106/#107).
 */

/** Gap between rows and between cards, in CSS pixels (matches the stylesheet). */
const RESULT_GAP = 12

/** A column narrower than this reads as a thumbnail strip, not a picture. */
const MIN_COLUMN_WIDTH = 160

/** A picture shorter than this is too flattened to judge. */
const MIN_MEDIA_HEIGHT = 160

/** A single picture taller than this stops owning the whole panel. */
const MAX_MEDIA_HEIGHT = 760

/** Meta line reserved under every preview when fitting a row to the board. */
const CARD_META_HEIGHT = 36

/** A picture at least this wide counts as landscape. */
const WIDE_ASPECT = 1.2

export interface ResultLayoutInput {
  /** Number of cards on the board. */
  count: number
  /**
   * Width / height per card, in slot order. `undefined` marks a card whose
   * shape is not known yet (pending, failed, not decoded); it counts as square.
   */
  aspects?: readonly (number | undefined)[]
  /** Measured sheet width in CSS pixels; 0 before the first measurement. */
  width?: number
  /** Measured sheet height in CSS pixels; 0 when unknown. */
  height?: number
  /** Gap override, for tests. */
  gap?: number
}

export interface ResultLayout {
  /** Slot indices per row, top to bottom. Every index appears exactly once. */
  rows: number[][]
  /** True when the board must scroll (too many cards for one screen). */
  scroll: boolean
}

/** The familiar fixed table; also the fallback until every card has a shape. */
function fixedResultLayout(count: number): ResultLayout {
  if (count === 2) return { rows: [[0, 1]], scroll: false }
  if (count === 3) return { rows: [[0, 1], [2]], scroll: false }
  if (count === 4) return { rows: [[0, 1], [2, 3]], scroll: false }
  if (count === 5) return { rows: [[0, 1, 2], [3, 4]], scroll: false }
  if (count === 6) return { rows: [[0, 1, 2], [3, 4, 5]], scroll: false }
  return { rows: chunkRows(count, 3), scroll: true }
}

/** Decide the row split for the current count. */
export function planResultLayout(input: ResultLayoutInput): ResultLayout {
  const count = Math.max(0, Math.trunc(input.count))
  if (count === 0) return { rows: [], scroll: false }
  if (count === 1) return { rows: [[0]], scroll: false }

  const width = Math.max(0, input.width ?? 0)
  const height = Math.max(0, input.height ?? 0)
  const gap = input.gap ?? RESULT_GAP

  // A fixed table is safest before every card has a measured shape. Dynamic
  // columns can otherwise turn pending cards into one collapsed strip.
  if (!canUseDynamicLayout({ count, aspects: input.aspects, width, gap })) return fixedResultLayout(count)

  const aspects = Array.from({ length: count }, (_, index) => normalizeAspect(input.aspects?.[index]))
  const columns = chooseColumns(count, aspects, width, height, gap)
  const rows = chunkRows(count, columns)
  return { rows, scroll: count > 6 || rows.length > 2 }
}

/**
 * Dynamic rows need a measured shape for every card. Pending, failed and
 * partially hydrated cards have no aspect yet, so they keep the fixed table
 * instead of collapsing to a zero-height media box (the 2x2 loading grid).
 * Four finished portraits should still use the measured column search: a
 * strict 2x2 sheet leaves two huge empty gutters on a wide board.
 */
export function canUseDynamicLayout(input: ResultLayoutInput): boolean {
  const count = Math.max(0, Math.trunc(input.count))
  if (count <= 2) return false
  if (Math.max(0, input.width ?? 0) <= 0) return false
  const aspects = input.aspects ?? []
  let allLandscape = true
  for (let index = 0; index < count; index += 1) {
    const aspect = aspects[index]
    if (typeof aspect !== 'number' || !Number.isFinite(aspect) || aspect <= 0) return false
    if (aspect < WIDE_ASPECT) allLandscape = false
  }
  return !allLandscape
}

/** The widest column count that keeps every picture readable. */
function chooseColumns(count: number, aspects: readonly number[], width: number, height: number, gap: number): number {
  const cap = Math.min(count, 4)
  for (let columns = cap; columns >= 2; columns -= 1) {
    // A trailing row with one lonely card reads as an accident; prefer a
    // slightly narrower row set that balances the last row.
    if (count % columns === 1 && columns > 2) continue
    const columnWidth = (width - gap * (columns - 1)) / columns
    if (columnWidth < MIN_COLUMN_WIDTH) continue
    const rowCount = Math.ceil(count / columns)
    const availableRowHeight = height > 0 ? (height - gap * (rowCount - 1)) / rowCount : MAX_MEDIA_HEIGHT
    const maxMediaHeight = Math.min(MAX_MEDIA_HEIGHT, Math.max(MIN_MEDIA_HEIGHT, availableRowHeight - CARD_META_HEIGHT))
    const readable = aspects.every(aspect => {
      // A portrait card may be narrower than its column when its full-height
      // frame would be too tall for the board; what matters is that the
      // resulting picture stays above the readable floor.
      const fittedWidth = Math.min(columnWidth, maxMediaHeight * aspect)
      return fittedWidth >= MIN_COLUMN_WIDTH && fittedWidth / aspect >= MIN_MEDIA_HEIGHT
    })
    if (readable) return columns
  }
  return 1
}

/** Split the slots into rows of `columns` each; the last row keeps the rest. */
function chunkRows(count: number, columns: number): number[][] {
  const size = Math.max(1, columns)
  const rows: number[][] = []
  for (let start = 0; start < count; start += size) {
    rows.push(Array.from({ length: Math.min(size, count - start) }, (_, offset) => start + offset))
  }
  return rows
}

/** Unknown shapes count as square: they must not decide the split alone. */
function normalizeAspect(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 1
}

