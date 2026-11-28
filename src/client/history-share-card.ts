import creamArt from './history-share-mascot.webp'
import lavenderArt from './history-share-lavender.webp'
import calendarArt from './history-share-calendar.webp'
import { activeImageGenLanguage, tt } from './helpers.ts'
import type { HistoryStats, StatsDay, StatsPeriod } from './history-stats.ts'

export const SHARE_CARD_STYLES = ['cream', 'lavender', 'calendar'] as const
export type ShareCardStyle = typeof SHARE_CARD_STYLES[number]

const designs = {
  cream: {
    art: creamArt, paper: '#fffaf3', bottom: '#f9eee3', ink: '#292119', muted: '#62584e',
    line: '#cfab90', bar: '#f7c5a8', peak: '#e67a51',
  },
  lavender: {
    art: lavenderArt, paper: '#fdfaff', bottom: '#f4effa', ink: '#2b2337', muted: '#655a72',
    line: '#dacee7', bar: '#ad8ccc', peak: '#735294',
  },
  calendar: {
    art: calendarArt, paper: '#f8fcff', bottom: '#eaf5fd', ink: '#192e42', muted: '#4b6276',
    line: '#aac3d8', bar: '#a5cde8', peak: '#4b83af',
  },
} as const

const SANS = 'system-ui, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
const SERIF = 'Georgia, "Songti SC", "Noto Serif CJK SC", serif'
type TextPainter = (value: string, x: number, baseline: number, size: number, weight: number, color?: string, maxWidth?: number) => void

export function statsDateRange(days: StatsDay[]): string {
  const date = new Intl.DateTimeFormat(activeImageGenLanguage(), { month: 'short', day: 'numeric' })
  const start = date.format(days[0].date)
  return days.length === 1 ? start : `${start} – ${date.format(days[days.length - 1].date)}`
}

export function statsDateTick(days: StatsDay[], index: number): boolean {
  return days.length <= 10 || index === 0 || index === days.length - 1
    || (index < days.length - 2 && days[index].date.getDate() % 5 === 0)
}

function paintTrend(ctx: CanvasRenderingContext2D, text: TextPainter, stats: HistoryStats, style: ShareCardStyle): void {
  const design = designs[style]
  const plotLeft = 58
  const plotWidth = 724
  const baseline = style === 'calendar' ? 1044 : 1006
  const maxHeight = 205
  const slot = plotWidth / stats.days.length
  const barWidth = slot * 0.77
  const points = stats.days.map((day, index) => ({
    x: plotLeft + (index + 0.5) * slot,
    y: baseline - (stats.peak === 0 ? 0 : day.count / stats.peak * maxHeight),
    day,
    peak: day.count > 0 && day.count === stats.peak,
  }))

  if (style === 'calendar') {
    ctx.fillStyle = '#e4f1fb'
    ctx.fillRect(plotLeft, 776, plotWidth, baseline - 776)
    if (stats.days.length <= 10) {
      ctx.strokeStyle = design.line
      ctx.beginPath()
      for (let index = 1; index < stats.days.length; index += 1) {
        const x = plotLeft + index * slot
        ctx.moveTo(x, 776)
        ctx.lineTo(x, baseline)
      }
      ctx.stroke()
    }
  }

  if (style === 'lavender') {
    ctx.strokeStyle = design.bar
    ctx.lineWidth = 5
    ctx.beginPath()
    for (const [index, point] of points.entries()) {
      if (index === 0) ctx.moveTo(point.x, point.y)
      else ctx.lineTo(point.x, point.y)
    }
    ctx.stroke()
    ctx.lineWidth = 2
  }

  for (const [index, { x, y, day, peak }] of points.entries()) {
    ctx.fillStyle = peak ? design.peak : design.bar
    if (style === 'lavender') {
      ctx.beginPath()
      ctx.arc(x, y, peak ? 9 : stats.days.length > 10 ? 4 : 7, 0, Math.PI * 2)
      ctx.fill()
    } else if (y < baseline) {
      const barHeight = baseline - y
      const radius = Math.min(7, barHeight / 2, barWidth / 2)
      ctx.beginPath()
      ctx.roundRect(x - barWidth / 2, y, barWidth, barHeight, [radius, radius, 0, 0])
      ctx.fill()
    }
    ctx.textAlign = 'center'
    if (style === 'cream' && stats.days.length <= 10) text(String(day.count), x, y - 14, 29, 650, design.ink, slot - 4)
    if (statsDateTick(stats.days, index)) {
      text(String(day.date.getDate()), x, style === 'calendar' ? 812 : baseline + 42, stats.days.length <= 10 ? 30 : 21, 500, design.muted)
    }
    ctx.textAlign = 'left'
  }
  ctx.strokeStyle = design.line
  ctx.beginPath()
  ctx.moveTo(plotLeft, baseline)
  ctx.lineTo(plotLeft + plotWidth, baseline)
  ctx.stroke()
}

/** Paint the selected card with real counts. Preview, clipboard and download share the PNG. */
export async function renderHistoryShareCard(stats: HistoryStats, period: StatsPeriod, style: ShareCardStyle): Promise<Blob> {
  const design = designs[style]
  const heading = tt(period === 'week' ? 'stats.weekCard' : 'stats.monthCard')
  const dateRange = statsDateRange(stats.days)
  const unit = tt('stats.imageUnit')
  const active = tt('stats.activeValue', { count: stats.activeDays })
  const peak = tt('stats.peakValue', { count: stats.peak })
  const total = stats.total.toLocaleString(activeImageGenLanguage())
  const art = new Image()
  art.src = design.art
  await Promise.all([art.decode(), document.fonts?.ready])

  const canvas = document.createElement('canvas')
  canvas.width = 840
  canvas.height = 1250
  const ctx = canvas.getContext('2d')
  if (ctx === null) throw new Error('Canvas 2D is unavailable')

  const background = ctx.createLinearGradient(0, 0, 840, 1250)
  background.addColorStop(0, design.paper)
  background.addColorStop(1, design.bottom)
  ctx.fillStyle = background
  ctx.fillRect(0, 0, 840, 1250)
  ctx.strokeStyle = design.line
  ctx.lineWidth = 2
  ctx.strokeRect(22, 22, 796, 1206)
  ctx.textBaseline = 'alphabetic'
  const text: TextPainter = (value, x, baseline, size, weight, color = design.ink, maxWidth = 728) => {
    ctx.fillStyle = color
    ctx.font = `${weight} ${size}px ${style === 'lavender' ? SERIF : SANS}`
    ctx.fillText(value, x, baseline, maxWidth)
  }

  text('dsh-imagegen', 58, 104, 36, 700)
  text(heading, 58, 202, 64, 800)
  text(dateRange, 58, 258, 38, 500, design.muted)

  if (style === 'lavender') {
    const width = 796
    const height = 432
    const sourceHeight = Math.min(art.naturalHeight, art.naturalWidth / width * height)
    ctx.drawImage(art, 0, (art.naturalHeight - sourceHeight) / 2, art.naturalWidth, sourceHeight, 22, 304, width, height)
    ctx.fillStyle = design.paper
    ctx.fillRect(22, 530, 546, 206)
  } else if (style === 'calendar') {
    ctx.drawImage(art, 402, 398, 384, 256)
  }

  const fontSize = style === 'lavender'
    ? total.length <= 2 ? 219 : 148
    : total.length <= 2 ? 278 : total.length <= 4 ? 205 : 104
  text(total, 48, 720, fontSize, 900, design.ink, 397)
  const numberWidth = Math.min(397, ctx.measureText(total).width)
  text(unit, 66 + numberWidth, 717, 48, 750, design.ink, 155)
  if (style === 'cream') {
    const mascotX = Math.max(240, Math.min(365, numberWidth - 4))
    ctx.drawImage(art, mascotX, 340, 415, 415)
  }

  paintTrend(ctx, text, stats, style)
  ctx.strokeStyle = design.line
  ctx.beginPath()
  ctx.moveTo(58, 1101)
  ctx.lineTo(782, 1101)
  ctx.stroke()
  text(active, 58, 1172, 36, 650, design.ink, 335)
  ctx.textAlign = 'right'
  text(peak, 782, 1172, 36, 650, design.ink, 360)

  return await new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob === null ? reject(new Error('PNG export failed')) : resolve(blob), 'image/png')
  })
}
