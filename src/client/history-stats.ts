import type { HistoryEntry } from '../protocol.ts'

export type StatsPeriod = 'week' | 'month'
export interface StatsDay { date: Date; count: number }
export interface HistoryStats {
  days: StatsDay[]
  total: number
  activeDays: number
  peak: number
  /** Consecutive active days ending today. */
  streak: number
}

export interface HeatmapDay {
  date: Date
  count: number
  future: boolean
}

export interface HistoryHeatmap {
  /** Twelve Monday-to-Sunday columns; each row is one weekday. */
  weeks: HeatmapDay[][]
  total: number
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
  let streak = 0
  for (let index = days.length - 1; index >= 0; index -= 1) {
    if (days[index]!.count === 0) break
    streak += 1
  }
  return {
    days,
    total: days.reduce((total, day) => total + day.count, 0),
    activeDays: days.filter(day => day.count > 0).length,
    peak: Math.max(0, ...days.map(day => day.count)),
    streak,
  }
}

/** Count saved images per day over the trailing 12 weeks (GitHub-style heatmap). */
export function historyHeatmap(
  entries: readonly Pick<HistoryEntry, 'createdAt' | 'images'>[],
  now: Date,
  weeks = 12,
): HistoryHeatmap {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const monday = new Date(today)
  monday.setDate(today.getDate() - ((today.getDay() + 6) % 7))
  const start = new Date(monday)
  start.setDate(monday.getDate() - (weeks - 1) * 7)
  const counts = new Map<string, number>()
  let total = 0
  for (const entry of entries) {
    if (entry.createdAt < start.getTime() || entry.createdAt > now.getTime()) continue
    const date = new Date(entry.createdAt)
    const key = localDayKey(date)
    const count = (counts.get(key) ?? 0) + entry.images.length
    counts.set(key, count)
    total += entry.images.length
  }
  const grid: HeatmapDay[][] = []
  for (let week = 0; week < weeks; week += 1) {
    const days: HeatmapDay[] = []
    for (let day = 0; day < 7; day += 1) {
      const date = new Date(start)
      date.setDate(start.getDate() + week * 7 + day)
      const count = counts.get(localDayKey(date)) ?? 0
      days.push({ date, count, future: date.getTime() > today.getTime() })
    }
    grid.push(days)
  }
  return { weeks: grid, total, peak: Math.max(0, ...counts.values()) }
}
