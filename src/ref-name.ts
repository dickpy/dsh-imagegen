/**
 * Bounded reference-image display names shared by the host stores, routes,
 * task queue and browser panel.
 *
 * Restoring an edit entry used to name every restored image
 * `${entry.refName}-${index + 1}`; the next generation then joined all those
 * names back into `refName`, multiplying the field by the reference count on
 * every round. Keep both the number of names and the total wire length bounded,
 * and de-duplicate legacy values so old bloated indexes compact on first read.
 */

export const REF_NAME_SEPARATOR = '、'
export const REF_NAME_MAX_ITEMS = 12
export const REF_NAME_SEGMENT_MAX = 120
export const REF_NAME_MAX_CHARS = 1024

/** Split, clean, de-duplicate and bound a persisted or submitted refName. */
export function splitRefNames(value: unknown): string[] {
  if (typeof value !== 'string' || value === '') return []
  const names: string[] = []
  const seen = new Set<string>()
  let total = 0
  for (const part of value.split(REF_NAME_SEPARATOR)) {
    const clean = part.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, REF_NAME_SEGMENT_MAX)
    if (clean === '') continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    if (total + clean.length > REF_NAME_MAX_CHARS) break
    names.push(clean)
    total += clean.length
    if (names.length >= REF_NAME_MAX_ITEMS) break
  }
  return names
}

/** Canonical bounded wire/store value; undefined when nothing usable remains. */
export function sanitizeRefName(value: unknown): string | undefined {
  const names = splitRefNames(value)
  return names.length === 0 ? undefined : names.join(REF_NAME_SEPARATOR)
}

/** Stable per-reference display name for restoring a history entry. */
export function refNameForIndex(value: unknown, index: number): string {
  return splitRefNames(value)[index] ?? `reference-${index + 1}`
}
