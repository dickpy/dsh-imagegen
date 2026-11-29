import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ArrowRight, CalendarDays, Flame, Sparkles, TrendingUp, X } from 'lucide-react'
import type { GeneratedImage, HistoryEntry } from '../protocol.ts'
import { ImageGenApiError, type ImageGenApi } from './api.ts'
import { openImageGenConfig } from './config-entry.tsx'
import { tt } from './helpers.ts'
import { renderHistoryShareCard, SHARE_CARD_STYLES, statsDateRange, statsDateTick, type ShareCardStyle } from './history-share-card.ts'
import { historyHeatmap, historyStats, type HistoryHeatmap, type HistoryStats, type StatsPeriod } from './history-stats.ts'
import { copyGeneratedImage } from './image-clipboard.ts'
import { bytesFromBase64, downloadBlob, imageExtension } from './result-board.ts'
import css from './history-stats.module.css'

interface ShareContext {
  api: ImageGenApi
  configured: boolean
  onClose: () => void
}

function ShareDialog({ title, onClose, children, compact }: {
  title: string
  onClose: () => void
  children: ReactNode
  compact?: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const heading = useId()
  useEffect(() => {
    const element = dialog.current
    if (element === null) return
    if (typeof element.showModal === 'function') element.showModal()
    else element.setAttribute('open', '')
    return () => {
      if (typeof element.close === 'function') element.close()
    }
  }, [])

  return createPortal(
    <dialog ref={dialog} className={css.dialog} data-compact={compact || undefined}
      aria-labelledby={heading}
      onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
      onCancel={event => { event.preventDefault(); onClose() }}
      onClick={event => { if (event.target === event.currentTarget) onClose() }}>
      <div className={css.content}>
        <div className={css.top}>
          <h2 id={heading}>{title}</h2>
          <button type="button" className={css.close} aria-label={tt('preview.close')} onClick={onClose}><X size={20} /></button>
        </div>
        {children}
      </div>
    </dialog>,
    document.body,
  )
}

function StatsChart({ stats }: { stats: HistoryStats }) {
  const compact = stats.days.length > 10
  return <div className={css.chartScroll}>
    <div className={css.chart} data-month={compact || undefined} role="list" aria-label={tt('stats.daily')}>
      {stats.days.map((day, index) => {
        const countLabel = tt('stats.dailyCount', { day: day.date.getDate(), count: day.count })
        const height = stats.peak === 0 ? 0 : day.count / stats.peak * 100
        return <div key={day.date.getTime()} className={css.day} role="listitem" aria-label={countLabel} title={countLabel}>
          <div className={css.plot}>
            <div className={css.bar} style={{ height: `${height}%` }} data-peak={day.count > 0 && day.count === stats.peak || undefined}>
              {!compact ? <b aria-hidden="true">{day.count}</b> : null}
            </div>
          </div>
          <span className={css.dayTick} aria-hidden="true">{statsDateTick(stats.days, index) ? day.date.getDate() : ''}</span>
        </div>
      })}
    </div>
  </div>
}

const HEATMAP_WEEKDAYS = ['stats.weekdayMon', '', 'stats.weekdayWed', '', 'stats.weekdayFri', '', ''] as const

function StatsHeatmap({ heatmap }: { heatmap: HistoryHeatmap }) {
  const level = (count: number): number => count === 0 ? 0 : Math.min(4, 1 + Math.floor(count / Math.max(1, heatmap.peak) * 3.999))
  return <div className={css.heatmap} data-stats-heatmap="">
    <div className={css.heatmapBody}>
      <div className={css.heatmapWeekdays} aria-hidden="true">
        {HEATMAP_WEEKDAYS.map((key, index) => <span key={index}>{key === '' ? '' : tt(key)}</span>)}
      </div>
      <div className={css.heatmapGrid} role="grid" aria-label={tt('stats.heatmapTitle')}>
        {heatmap.weeks.flatMap(week => week.map(day => {
          const label = tt('stats.heatmapDay', { date: `${day.date.getFullYear()}-${String(day.date.getMonth() + 1).padStart(2, '0')}-${String(day.date.getDate()).padStart(2, '0')}`, count: day.count })
          return <span key={day.date.getTime()} className={css.heatmapDay} role="gridcell" aria-label={label} title={label} data-level={day.future ? undefined : level(day.count)} data-future={day.future ? '' : undefined} />
        }))}
      </div>
    </div>
    <div className={css.heatmapLegend} aria-hidden="true">
      <span>{tt('stats.heatmapLess')}</span>
      {[0, 1, 2, 3, 4].map(step => <i key={step} data-level={step} />)}
      <span>{tt('stats.heatmapMore')}</span>
    </div>
  </div>
}

const styleLabels = {
  cream: 'stats.styleCream',
  lavender: 'stats.styleLavender',
  calendar: 'stats.styleCalendar',
} as const

export function HistoryStatsDialog({ entries, ...context }: ShareContext & { entries: HistoryEntry[] }) {
  const [period, setPeriod] = useState<StatsPeriod>('week')
  const [snapshot, setSnapshot] = useState<HistoryStats | null>(null)
  const [style, setStyle] = useState<ShareCardStyle>('cream')
  const [rendered, setRendered] = useState<{ style: ShareCardStyle; image: Blob | null } | null>(null)
  const [uploading, setUploading] = useState(false)
  const card = rendered?.style === style ? rendered : null
  const stats = useMemo(() => historyStats(entries, period, new Date()), [entries, period])
  const heatmap = useMemo(() => historyHeatmap(entries, new Date()), [entries])
  const average = stats.days.length === 0 ? 0 : Math.round((stats.total / stats.days.length) * 10) / 10
  useEffect(() => {
    if (snapshot === null) return
    let current = true
    void renderHistoryShareCard(snapshot, period, style).then(
      png => { if (current) setRendered({ style, image: png }) },
      () => { if (current) setRendered({ style, image: null }) },
    )
    return () => { current = false }
  }, [snapshot, period, style])

  return <ShareDialog title={tt(snapshot === null ? 'stats.title' : 'stats.share')} onClose={context.onClose} compact={snapshot !== null}>
    {snapshot === null ? <>
      <div className={css.hero}>
        <div className={css.periodRow}>
          <p>{statsDateRange(stats.days)}</p>
          <div className={css.period} role="group" aria-label={tt('stats.period')}>
            {(['week', 'month'] as const).map(option => <button type="button" key={option} aria-pressed={option === period}
              onClick={() => { setPeriod(option) }}>{tt(option === 'week' ? 'stats.week' : 'stats.month')}</button>)}
          </div>
        </div>
        <div className={css.heroBody}>
          <div className={css.totalBlock}>
            <span className={css.eyebrow}>{tt(period === 'week' ? 'stats.week' : 'stats.month')} · {tt('stats.total')}</span>
            <div className={css.total}><strong>{stats.total.toLocaleString()}</strong> <b>{tt('stats.imageUnit')}</b></div>
            <span className={css.heroHint}>{tt('stats.totalHint')}</span>
          </div>
          <div className={css.tiles}>
            <div className={css.tile}><CalendarDays size={16} aria-hidden="true" /><span>{tt('stats.active')}</span><strong>{stats.activeDays}<small>{tt('stats.dayUnit')}</small></strong></div>
            <div className={css.tile}><Flame size={16} aria-hidden="true" /><span>{tt('stats.peak')}</span><strong>{stats.peak}<small>{tt('stats.imageUnit')}</small></strong></div>
            <div className={css.tile}><Sparkles size={16} aria-hidden="true" /><span>{tt('stats.streak')}</span><strong>{stats.streak}<small>{tt('stats.dayUnit')}</small></strong></div>
            <div className={css.tile}><TrendingUp size={16} aria-hidden="true" /><span>{tt('stats.average')}</span><strong>{average}<small>{tt('stats.imageUnit')}</small></strong></div>
          </div>
        </div>
      </div>
      <div className={css.dashboard}>
        <section className={css.panel} data-stats-chart="">
          <div className={css.panelHead}><h3>{tt('stats.daily')}</h3><span>{tt('stats.dailyHint')}</span></div>
          <StatsChart stats={stats} />
        </section>
        <section className={css.panel} data-stats-heatmap-panel="">
          <div className={css.panelHead}><h3>{tt('stats.heatmapTitle')}</h3><span>{tt('stats.heatmapHint')}</span></div>
          <StatsHeatmap heatmap={heatmap} />
        </section>
      </div>
      <div className={css.footer}>
        <button type="button" className={css.primary} data-share-stats="" onClick={() => { setSnapshot(stats) }}>
          {tt('stats.share')} <ArrowRight size={17} aria-hidden="true" />
        </button>
      </div>
    </> : <>
      <div className={css.styles} role="group" aria-label={tt('stats.style')}>
        {SHARE_CARD_STYLES.map(option => <button key={option} type="button" data-card-style={option} aria-pressed={style === option}
          disabled={uploading} onClick={() => {
            if (option === style) return
            setRendered(null)
            setStyle(option)
          }}><span aria-hidden="true" />{tt(styleLabels[option])}</button>)}
      </div>
      {card === null
        ? <p className={css.notice} role="status">{tt('stats.rendering')}</p>
        : card.image === null
          ? <p className={css.notice} role="alert">{tt('stats.renderFailed')}</p>
          : <SharePreview key={style} {...context} image={card.image} filename={`dsh-imagegen-${period}-${style}.png`} isCard
              onUploading={setUploading} />}
      <button type="button" className={css.back} disabled={uploading}
        onClick={() => { setSnapshot(null); setRendered(null) }}>{tt('stats.back')}</button>
    </>}
  </ShareDialog>
}

export function ImageShareDialog({ source, ...context }: ShareContext & { source: GeneratedImage }) {
  const image = useMemo(() => {
    try { return new Blob([bytesFromBase64(source.b64)], { type: source.mime }) }
    catch { return null }
  }, [source])
  return <ShareDialog title={tt('share.image')} onClose={context.onClose} compact>
    {image === null
      ? <p className={css.notice} role="alert">{tt('share.invalidImage')}</p>
      : <SharePreview {...context} image={image} filename={`dsh-imagegen.${imageExtension(source.mime)}`}
          copyImage={() => copyGeneratedImage(source)} />}
  </ShareDialog>
}

function SharePreview({ api, configured, onClose, image, filename, isCard, copyImage, onUploading }: ShareContext & {
  image: Blob
  filename: string
  isCard?: boolean
  copyImage?: () => Promise<void>
  onUploading?: (pending: boolean) => void
}) {
  const [preview, setPreview] = useState('')
  const [link, setLink] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    const objectUrl = URL.createObjectURL(image)
    setPreview(objectUrl)
    return () => {
      mounted.current = false
      URL.revokeObjectURL(objectUrl)
    }
  }, [image])

  const copy = async (): Promise<void> => {
    try {
      if (copyImage !== undefined) await copyImage()
      else await navigator.clipboard.write([new ClipboardItem({ 'image/png': image })])
      setMessage(tt('image.copied'))
    } catch {
      setMessage(tt('share.copyImageFailed'))
    }
  }

  const copyLink = async (url: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(url)
      setMessage(tt('share.linkCopied'))
    } catch {
      setMessage(tt('share.copyLinkFailed'))
    }
  }

  const createLink = async (): Promise<void> => {
    setBusy(true)
    onUploading?.(true)
    setMessage('')
    try {
      const url = await api.shareImage(image)
      if (!mounted.current) return
      setLink(url)
      await copyLink(url)
    } catch (error) {
      const code = error instanceof ImageGenApiError ? error.code : ''
      setMessage(tt(code === 'share-key-missing' ? 'share.keyMissing'
        : code === 'share-invalid-image' ? 'share.invalidImage' : 'share.failed'))
    } finally {
      setBusy(false)
      onUploading?.(false)
    }
  }

  return <div data-share-preview="" data-share-card={isCard || undefined}>
    {preview !== '' ? <img src={preview} className={isCard ? css.cardPreview : css.imagePreview} alt={tt(isCard ? 'stats.cardPreview' : 'share.image')} /> : null}
    <div className={css.shareActions}>
      <button type="button" className={css.secondaryButton} onClick={() => { void copy() }}>{tt('image.copy')}</button>
      <button type="button" className={css.secondaryButton} onClick={() => { downloadBlob(image, filename) }}>{tt('download')}</button>
      {configured ? <button type="button" className={css.primary} disabled={busy}
        onClick={() => { void (link === '' ? createLink() : copyLink(link)) }}>
        {tt(busy ? 'share.uploading' : link === '' ? 'share.createLink' : 'share.copyLink')}
      </button> : <button type="button" className={css.secondaryButton}
        onClick={() => { onClose(); openImageGenConfig('share') }}>{tt('share.configure')}</button>}
    </div>
    {link !== '' ? <input aria-label={tt('share.link')} className={css.link} readOnly value={link} onFocus={event => { event.currentTarget.select() }} /> : null}
    <p className={css.notice}>{tt(configured ? 'share.hostedHint' : 'share.localHint')}</p>
    {message !== '' ? <p className={css.status} role="status">{message}</p> : null}
  </div>
}
