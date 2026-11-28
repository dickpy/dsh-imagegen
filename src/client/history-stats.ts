import type { HistoryEntry } from '../protocol.ts'

export type StatsPeriod = 'week' | 'month'
export interface StatsDay { date: Date; count: number }
export interface HistoryStats {
  days: StatsDay[]
  total: number
  activeDays: number
  peak: number
}

function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`
}

/** Count saved output images per local calendar day, including zero-output days. */
export function historyStats(entries: readonly Pick<HistoryEntry, 'createdAt' | 'images'>[], period: StatsPeriod, now: Date): HistoryStats {
  const year = now.getFullYear()
  const month = now.getMonth()
  const day = now.getDate()
  const startDay = period === 'week' ? day - 6 : 1
  const start = new Date(year, month, startDay)
  const days: StatsDay[] = []
  const byDate = new Map<string, StatsDay>()
  for (let dayOfMonth = startDay; dayOfMonth <= day; dayOfMonth += 1) {
    const date = new Date(year, month, dayOfMonth)
    const bucket = { date, count: 0 }
    days.push(bucket)
    byDate.set(localDayKey(date), bucket)
  }
  for (const entry of entries) {
    if (entry.createdAt < start.getTime() || entry.createdAt > now.getTime()) continue
    const bucket = byDate.get(localDayKey(new Date(entry.createdAt)))
    if (bucket !== undefined) bucket.count += entry.images.length
  }
  return {
    days,
    total: days.reduce((total, day) => total + day.count, 0),
    activeDays: days.filter(day => day.count > 0).length,
    peak: Math.max(0, ...days.map(day => day.count)),
  }
}
