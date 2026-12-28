/**
 * The AI 生图 studio: a three-column layout — left, a card-grouped
 * configuration sidebar (mode tabs, prompt with counter, rounded parameter
 * selectors, model dropdown + generate button); center, the result canvas;
 * right, a persistent generation history column.
 *
 * Controls ride the system UI primitives (@deepseek-ai/dsh-client-ui-primitives,
 * a platform module) so the studio matches the dsh shell look by construction.
 */

import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type DragEvent as ReactDragEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { GenerationLoading } from './GenerationLoading'
import { GenerationDurationBadge } from './GenerationDurationBadge.tsx'
import { channelModelSupportsEdit, EDIT_REFERENCE_MAX_BYTES, upstreamEditReferenceLimit } from '../edit-reference-policy.ts'
import { pickImageMetadata } from '../image-metadata.ts'
import { refNameForIndex, sanitizeRefName } from '../ref-name.ts'
import { StudioResults, ImageResultMeta } from './StudioResults.tsx'
import { ImageActionMenu, type ImageMenuAction, type ImageMenuGroup } from './ImageActionMenu.tsx'
import { readHistorySelection, writeHistorySelection } from './history-selection.ts'
import { imageByteLength, newStudioRun, orderedStudioChoices, readStudioRuns, regenerationTargets, replaceStudioSlot, slotsForTask, studioRetryRequest, studioTaskIds, submitBatch, writeStudioRuns, type StudioRun, type StudioRuns, type StudioSlot } from './studio-state.ts'
import { MaskEditor } from './MaskEditor.tsx'
import { createPortal } from 'react-dom'
import { ChartColumn, Check, ChevronLeft, ChevronRight, ChevronsLeft, Folder, FolderPlus, ImagePlus, Inbox, LayoutGrid, Maximize2, MessageSquare, MoreHorizontal, Pencil, Plus, SlidersHorizontal, Sparkles, Paintbrush, SquarePlus, Trash2, X } from 'lucide-react'
import { StudioActionButton } from './StudioActionButton.tsx'
import { Button, Pill } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionSelection } from './session-selection.ts'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ImageGenApi } from './api.ts'
import { ImageGenApiError, TASK_ACTIVITY_EVENT } from './api.ts'
import { errorMessage, tt } from './helpers.ts'
import { sidebarModeOf } from './sidebar-mode.ts'
import { renderMarkdown } from './markdown.tsx'
import { openImageGenConfig } from './config-entry.tsx'
import { TemplateLibrary, TemplateLibraryButton } from './TemplateLibrary.tsx'
import { ReferenceImages } from './ReferenceImages.tsx'
import { clipboardImageFiles, EDIT_REFERENCE_LIMIT, editReferenceLimit, useEditReferences, type EditReference } from './reference-images.ts'
import { copyGeneratedImage } from './image-clipboard.ts'
import { copyPromptText } from './prompt-clipboard.ts'
import { mergeTemplatePrompt } from './template-library-state.ts'
import { GooeyNav } from './GooeyNav.tsx'
import { InspirationGallery } from './InspirationGallery.tsx'
import { GalleryFolderDialog, splitGalleryTags, type GalleryFolderDialogState } from './GalleryFolderDialog.tsx'
import folderDialogCss from './gallery-folder.module.css'
import { CanvasWorkspace } from './CanvasWorkspace.tsx'
import { ReversePromptWorkspace } from './ReversePromptWorkspace.tsx'
import { PromptEditorDialog } from './PromptEditorDialog.tsx'
import { ModelPicker, resolveModelChoice, type ModelPickerValue } from './ModelPicker.tsx'
import { CompareDrawer } from './CompareDrawer.tsx'
import { useImageGenLanguageTick } from './use-language.ts'
import { HISTORY_CATEGORY_MAX_DEPTH, type DiagnosticEntry, type EcommerceRefRole, type GeneratedImage, type GenerateMode, type GenerateRequest, type GenerationTask, type GenerationTaskStatus, type GenerationTaskSummary, type HistoryCategory, type HistoryEntry, type HistoryImageRef, type ProductSetDraft, type ProductSetSlot, type UpdateInfo } from '../protocol.ts'
import type { GalleryContents, GalleryFolder, GalleryFolderAction, GalleryPlacement } from '../protocol.ts'
import { AGENT_IMAGE_API, SUBSCRIPTION_API, SUBSCRIPTION_PROVIDERS, type SubscriptionProvider } from '../protocol.ts'
import type { ImageGenConfig, ImageGenScope, ImageModelGroup } from './settings-scope.ts'
import { imageModelOptions } from './settings-scope.ts'
import {
  compareChoice,
  compareKey,
  GENERATION_DETAILS as DETAILS,
  GENERATION_SIZES as SIZES,
  normalizeCount,
  normalizeDetail,
  normalizeQuality,
  normalizeSize,
  qualityOptionsFor,
  readGenerationSettings,
  writeGenerationSettings,
} from './generation-settings.ts'
import { BASE_IMAGE_RATIOS, describeModel, imageRatiosFor, promptCharLimit } from '../model-catalog.ts'
import { CHAT_IMAGE_EVENT, type ChatImageEventDetail, type ConversationService } from './conversation-sync.ts'
import { useConversationImageAttachment } from './use-conversation-image-attachment.tsx'
import { ConversationSessionPicker } from './ConversationSessionPicker.tsx'
import { Select } from './Select.tsx'
import { HistoryStatsDialog, ImageShareDialog } from './HistoryStatsDialog.tsx'
import { ResultSheet } from './ResultSheet.tsx'
import { downloadImage, downloadUrl } from './result-board.ts'
import css from './panel.module.css'
import resultCss from './studio-results.module.css'

/** Re-check Releases while the panel stays open; the host caches for 15 minutes. */
const UPDATE_CHECK_INTERVAL_MS = 30 * 60_000

/** Size option keys in the locale dictionary. */
const SIZE_KEYS: Record<string, 'size.auto' | 'size.square' | 'size.portrait34' | 'size.landscape43' | 'size.portrait916' | 'size.portrait23' | 'size.landscape32' | 'size.wide169' | 'size.ultrawide21'> = {
  auto: 'size.auto',
  '1:1': 'size.square',
  '3:4': 'size.portrait34',
  '4:3': 'size.landscape43',
  '9:16': 'size.portrait916',
  '2:3': 'size.portrait23',
  '3:2': 'size.landscape32',
  '16:9': 'size.wide169',
  '21:9': 'size.ultrawide21',
}

const REF_IMAGE_MAX_BYTES = 10 * 1024 * 1024
// The local DSH attachment backend defaults to a 2000px per-side limit. Keep
// the full-resolution result in the studio, but normalize the conversation
// copy before it enters the native composer and durable edit staging route.
const CONVERSATION_IMAGE_MAX_DIMENSION = 2000
const CONVERSATION_IMAGE_JPEG_QUALITY = 0.9
const PREVIEW_SCALE_MIN = 0.5
const PREVIEW_SCALE_MAX = 3
const PREVIEW_SCALE_STEP = 0.25
const CONFIG_COLLAPSED_STORAGE_KEY = 'dsh-imagegen-config-collapsed'
const ECOMMERCE_DRAFT_STORAGE_KEY = 'dsh-imagegen-ecommerce-draft'
/** Reference roles an uploaded product asset can play (slot selections can
 *  also pick 'none'). */
const ECOMMERCE_ASSET_ROLES = ['product', 'packaging', 'detail', 'style'] as const
type EcommerceAssetRole = Exclude<EcommerceRefRole, 'none'>
const MAX_ECOMMERCE_ASSETS = 4
const ECOMMERCE_ROLE_PROMPT_LABELS: Record<EcommerceAssetRole, string> = {
  product: '商品主体',
  packaging: '包装',
  detail: '细节/角度',
  style: '风格参考',
}
/** One uploaded product asset. Session-only: data URLs are far too large for
 *  the localStorage draft, so assets never persist across reloads. */
interface ProductAsset {
  id: string
  dataUrl: string
  name: string
  role: EcommerceAssetRole
}

const PRODUCT_SET_SLOTS: ProductSetSlot[] = [
  { key: 'main', label: '主图', description: '干净背景，突出商品主体', count: 1, enabled: true, refRole: 'product' },
  { key: 'selling-point', label: '卖点图', description: '用画面展示商品核心卖点', count: 2, enabled: true, refRole: 'product' },
  { key: 'scene', label: '场景图', description: '真实生活或使用场景', count: 2, enabled: true, refRole: 'product' },
  { key: 'detail', label: '细节图', description: '材质、结构或工艺特写', count: 1, enabled: true, refRole: 'detail' },
  { key: 'spec', label: '规格图', description: '尺寸、容量或参数展示', count: 1, enabled: false, refRole: 'product' },
  { key: 'model', label: '使用图', description: '人物上手或穿戴效果', count: 1, enabled: false, refRole: 'product' },
]

/** Legacy pixel sizes and quality levels are normalized by
 *  ./generation-settings.ts, which also owns the persisted selection (#68). */
function clampPreviewScale(scale: number): number {
  return Math.min(PREVIEW_SCALE_MAX, Math.max(PREVIEW_SCALE_MIN, scale))
}

/** Keep the image canvas preference across panel remounts without making it
 * part of the host settings document. */
function readConfigCollapsed(): boolean {
  try {
    return window.localStorage.getItem(CONFIG_COLLAPSED_STORAGE_KEY) === 'true'
  } catch {
    return false
  }
}

const CHAT_COLLAPSED_STORAGE_KEY = 'dsh-imagegen:chat-collapsed'

type SubscriptionChannelState = 'logged-in' | 'logged-out' | 'unknown'

const INITIAL_SUBSCRIPTION_STATES: Record<SubscriptionProvider, SubscriptionChannelState> = {
  'chatgpt-sub': 'unknown',
  'grok-sub': 'unknown',
  'google-sub': 'unknown',
  'openrouter-sub': 'unknown',
}
const CONFIG_WIDTH_STORAGE_KEY = 'dsh-imagegen:config-width'
const CONFIG_WIDTH_MIN = 260
const CONFIG_WIDTH_MAX = 480
const CONFIG_WIDTH_DEFAULT = 300

/** The chat pane starts collapsed unless the user explicitly opened it. */
function readChatOpen(): boolean {
  try {
    return window.localStorage.getItem(CHAT_COLLAPSED_STORAGE_KEY) === 'open'
  } catch {
    return false
  }
}

function readConfigWidth(): number {
  try {
    const raw = window.localStorage.getItem(CONFIG_WIDTH_STORAGE_KEY)
    if (raw === null) return CONFIG_WIDTH_DEFAULT
    const value = Number(raw)
    if (Number.isFinite(value) && value > 0) return Math.min(CONFIG_WIDTH_MAX, Math.max(CONFIG_WIDTH_MIN, Math.round(value)))
  } catch { /* storage unavailable */ }
  return CONFIG_WIDTH_DEFAULT
}

/** Per-device studio preferences (last-used generation settings) live in browser
 *  storage; embedded shells may block it, in which case the panel still works
 *  with in-memory defaults. */
function settingsStorage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

/** Read the current config from the settings scope snapshot. */
function useConfig(scope: ImageGenScope): ImageGenConfig | undefined {
  const [value, setValue] = useState(scope.getSnapshot().value)
  useEffect(() => scope.subscribe(() => { setValue(scope.getSnapshot().value) }), [scope])
  return value
}

/** Track one redacted secret field without exposing its value to the panel. */
function useSecretSet(scope: ImageGenScope, field: string): boolean {
  const [isSet, setIsSet] = useState(scope.getSecretSetSnapshot(field))
  useEffect(() => scope.subscribeSecretSets(() => { setIsSet(scope.getSecretSetSnapshot(field)) }), [field, scope])
  return isSet
}

/** Tick a seconds counter while `running`. */
function useElapsed(running: boolean, startedAt: number | null): number {
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    if (!running || startedAt === null) {
      setElapsed(0)
      return
    }
    const update = (): void => {
      setElapsed(Math.max(1, Math.round((Date.now() - startedAt) / 1000)))
    }
    update()
    const timer = window.setInterval(update, 1000)
    return () => window.clearInterval(timer)
  }, [running, startedAt])
  return elapsed
}

/** Data URL for a generated image. */
function srcOf(image: GeneratedImage): string {
  return `data:${image.mime};base64,${image.b64}`
}

/** Decode one durable conversation attachment into the panel's image shape. */
async function attachmentToGenerated(ref: ImageAttachmentRef): Promise<GeneratedImage> {
  const query = new URLSearchParams({
    attachment_id: String(ref.attachmentId),
    media_type: ref.mediaType,
    bytes: String(ref.bytes),
    width: String(ref.width),
    height: String(ref.height),
  })
  const response = await fetch(`${AGENT_IMAGE_API}?${query.toString()}`)
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const blob = await response.blob()
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
    reader.onerror = () => reject(new Error('image read failed'))
    reader.readAsDataURL(blob)
  })
  const comma = dataUrl.indexOf(',')
  if (comma < 0) throw new Error('image decode failed')
  return { b64: dataUrl.slice(comma + 1), mime: ref.mediaType }
}

/** Convert a generated image into the browser-owned draft format. */
function generatedImageToFile(image: GeneratedImage, index: number): File {
  const binary = atob(image.b64)
  const bytes = new Uint8Array(binary.length)
  for (let offset = 0; offset < binary.length; offset += 1) bytes[offset] = binary.charCodeAt(offset)
  return new File([bytes], `dsh-image-${index + 1}.${extensionOf(image.mime)}`, { type: image.mime })
}

/** Decode a data URL into a browser File for the native composer. */
function dataUrlToFile(dataUrl: string, name: string): File {
  const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,(.*)$/su.exec(dataUrl)
  if (match === null || match[1] === undefined || match[2] === undefined) throw new Error('image processing returned an invalid data URL')
  const binary = atob(match[2])
  const bytes = new Uint8Array(binary.length)
  for (let offset = 0; offset < binary.length; offset += 1) bytes[offset] = binary.charCodeAt(offset)
  return new File([bytes], name, { type: match[1] })
}

/** Read intrinsic dimensions without changing the original preview. */
function imageDimensions(dataUrl: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => {
      const width = image.naturalWidth || image.width
      const height = image.naturalHeight || image.height
      if (width < 1 || height < 1) reject(new Error('image dimensions are unavailable'))
      else resolve({ width, height })
    }
    image.onerror = () => reject(new Error('image decode failed'))
    image.src = dataUrl
  })
}

/** Prepare the smaller conversation copy required by the host attachment policy. */
async function prepareConversationImage(image: GeneratedImage, index: number): Promise<{ file: File; dataUrl: string }> {
  const dataUrl = srcOf(image)
  const { width, height } = await imageDimensions(dataUrl)
  const longestSide = Math.max(width, height)
  if (longestSide <= CONVERSATION_IMAGE_MAX_DIMENSION) {
    return { file: generatedImageToFile(image, index), dataUrl }
  }

  const scale = CONVERSATION_IMAGE_MAX_DIMENSION / longestSide
  const targetWidth = Math.max(1, Math.round(width * scale))
  const targetHeight = Math.max(1, Math.round(height * scale))
  const canvas = document.createElement('canvas')
  canvas.width = targetWidth
  canvas.height = targetHeight
  const context = canvas.getContext('2d')
  if (context === null) throw new Error('image resize is unavailable in this browser')
  const source = await new Promise<HTMLImageElement>((resolve, reject) => {
    const sourceImage = new Image()
    sourceImage.onload = () => resolve(sourceImage)
    sourceImage.onerror = () => reject(new Error('image decode failed'))
    sourceImage.src = dataUrl
  })
  context.drawImage(source, 0, 0, targetWidth, targetHeight)
  const resizedDataUrl = canvas.toDataURL('image/jpeg', CONVERSATION_IMAGE_JPEG_QUALITY)
  return {
    dataUrl: resizedDataUrl,
    file: dataUrlToFile(resizedDataUrl, `dsh-image-${index + 1}.jpg`),
  }
}

/** Follow the native session selection while the image panel stays mounted. */
function useCurrentSessionId(selection: SessionSelection | undefined): SessionId | undefined {
  const subscribe = useCallback((listener: () => void) => selection?.subscribe(listener) ?? (() => {}), [selection])
  const getSnapshot = useCallback(() => selection?.current(), [selection])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

function centerHistoryVersion(button: HTMLButtonElement | null): void {
  if (!button?.parentElement) return
  const strip = button.parentElement
  strip.scrollLeft = button.offsetLeft - (strip.clientWidth - button.offsetWidth) / 2
}

function enableVersionWheel(strip: HTMLDivElement | null): void {
  if (!strip) return
  strip.onwheel = event => {
    if (event.ctrlKey || event.shiftKey || event.deltaX || !event.deltaY || strip.scrollWidth <= strip.clientWidth) return
    const direction = Math.sign(event.deltaY)
    const end = strip.scrollWidth - strip.clientWidth
    if (direction > 0 ? strip.scrollLeft >= end - 1 : strip.scrollLeft <= 1) return
    event.preventDefault()
    strip.scrollLeft += direction * (strip.clientWidth + 2) / 3
  }
}


/** Find the host mounted in the shell's left navigation region. */
function useSidebarHistoryHost(): HTMLDivElement | null {
  const [host, setHost] = useState<HTMLDivElement | null>(() => (
    document.querySelector<HTMLDivElement>('[data-dsh-imagegen-history-host]')
  ))
  useEffect(() => {
    const sync = (): void => {
      setHost(document.querySelector<HTMLDivElement>('[data-dsh-imagegen-history-host]'))
    }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(document.body, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [])
  return host
}

/** Fetch persisted history image refs and decode them back to in-memory
 *  GeneratedImage[] (base64), so the canvas/preview can reuse the same
 *  rendering path as a fresh generation. */
async function historyImagesToGenerated(refs: HistoryImageRef[]): Promise<GeneratedImage[]> {
  return Promise.all(refs.map(async ref => {
    const response = await fetch(ref.url)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const blob = await response.blob()
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
      reader.onerror = () => reject(new Error('image read failed'))
      reader.readAsDataURL(blob)
    })
    const comma = dataUrl.indexOf(',')
    return {
      b64: comma >= 0 ? dataUrl.slice(comma + 1) : '',
      mime: ref.mime,
      ...ref.revisedPrompt === undefined ? {} : { revisedPrompt: ref.revisedPrompt },
      ...ref.durationMs === undefined ? {} : { durationMs: ref.durationMs },
      ...pickImageMetadata(ref),
    }
  }))
}

/**
 * Generate a small JPEG thumbnail from a persisted original once, then cache
 * it on the host. List views never have to keep decoded 8K originals in
 * browser memory after the first visit.
 */
// Serialize cold-cache decodes so a page of 8K images never starts all at once.
let thumbnailTail: Promise<void> = Promise.resolve()
const thumbnailInflight = new Map<string, Promise<string | undefined>>()

async function makeCachedThumb(api: ImageGenApi, kind: 'history' | 'gallery', ref: HistoryImageRef): Promise<string | undefined> {
  if (ref.thumbUrl === undefined) return undefined
  const file = ref.url.split('/').pop() ?? ''
  const key = `${kind}:${file}`
  const pending = thumbnailInflight.get(key)
  if (pending !== undefined) return pending
  const task = thumbnailTail.then(async () => {
    const probe = document.createElement('canvas')
    if (probe.getContext('2d') === null) return undefined
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const image = new Image()
        image.onload = () => {
          try {
            const width0 = image.naturalWidth || 1
            const height0 = image.naturalHeight || 1
            const scale = Math.min(1, 256 / Math.max(width0, height0))
            const canvas = document.createElement('canvas')
            canvas.width = Math.max(1, Math.round(width0 * scale))
            canvas.height = Math.max(1, Math.round(height0 * scale))
            const context = canvas.getContext('2d')
            if (context === null) { reject(new Error('canvas unavailable')); return }
            context.drawImage(image, 0, 0, canvas.width, canvas.height)
            const encoded = canvas.toDataURL('image/jpeg', 0.72)
            if (!encoded.startsWith('data:image/jpeg;base64,')) { reject(new Error('thumbnail encoding failed')); return }
            resolve(encoded)
          } catch (error) { reject(error) }
        }
        image.onerror = () => reject(new Error('image decode failed'))
        image.src = ref.url
      })
      const saved = await api.saveThumbnail(kind, file, dataUrl)
      return saved === undefined ? dataUrl : `${saved}?v=${Date.now()}`
    } catch {
      return undefined
    }
  })
  thumbnailTail = task.then(() => {}, () => {})
  thumbnailInflight.set(key, task)
  try { return await task } finally { thumbnailInflight.delete(key) }
}

/** List thumbnail that reads the cached JPEG and backfills it on a cold cache. */
function CachedThumb(props: {
  api: ImageGenApi
  kind: 'history' | 'gallery'
  imageRef: HistoryImageRef
  className?: string
  alt: string
  width?: number
  height?: number
}): React.JSX.Element {
  const preferred = props.imageRef.thumbUrl ?? props.imageRef.url
  const [src, setSrc] = useState(preferred)
  useEffect(() => { setSrc(preferred) }, [preferred])
  return <img
    className={props.className}
    src={src}
    alt={props.alt}
    width={props.width}
    height={props.height}
    loading="lazy"
    decoding="async"
    onError={() => {
      if (src === props.imageRef.url || props.imageRef.thumbUrl === undefined) return
      void makeCachedThumb(props.api, props.kind, props.imageRef).then(url => { setSrc(url ?? props.imageRef.url) })
    }}
  />
}

/** Compact, locale-independent timestamp for history entries. */
function formatTime(timestamp: number): string {
  const d = new Date(timestamp)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * One "…" button per history row. The row used to show three separate icon
 * buttons (chat / gallery / canvas); they now share a hover-or-click dropdown
 * so the prompt and metadata keep the row's width. Delete stays outside this
 * menu because it is destructive and must keep its own confirm step.
 */
function HistoryActionsMenu(props: {
  versions?: { expanded: boolean; toggle: () => void }
  conversationBusy: boolean
  galleryAdding: boolean
  onAddConversation: () => void
  onAddGallery: () => void
  onAddCanvas: () => void
  categoryId?: string
  categories: Array<{ id: string; name: string; depth: number }>
  onAssignCategory: (categoryId: string | null) => void
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState({ left: 0, top: 0 })
  const rootRef = useRef<HTMLSpanElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLSpanElement>(null)
  const closeTimer = useRef<number | null>(null)

  const cancelClose = (): void => {
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current)
    closeTimer.current = null
  }
  const openMenu = (): void => {
    cancelClose()
    const rect = buttonRef.current?.getBoundingClientRect()
    if (rect === undefined) return
    setPosition({ left: Math.max(8, Math.min(rect.right - 140, window.innerWidth - 148)), top: rect.bottom + 4 })
    setOpen(true)
  }
  const scheduleClose = (): void => {
    cancelClose()
    closeTimer.current = window.setTimeout(() => { setOpen(false); closeTimer.current = null }, 140)
  }

  useEffect(() => () => { cancelClose() }, [])
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node
      if (!rootRef.current?.contains(target) && !menuRef.current?.contains(target)) setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [open])
  // The menu is portaled to <body> so the scrolling history list can never clip
  // it; measure after paint and keep it inside the viewport, flipping above the
  // trigger when there is no room below.
  useLayoutEffect(() => {
    if (!open) return
    const menu = menuRef.current
    const button = buttonRef.current
    if (menu === null || button === null) return
    const menuRect = menu.getBoundingClientRect()
    const buttonRect = button.getBoundingClientRect()
    const margin = 8
    const left = Math.max(margin, Math.min(buttonRect.right - menuRect.width, window.innerWidth - menuRect.width - margin))
    let top = buttonRect.bottom + 4
    if (top + menuRect.height > window.innerHeight - margin) top = Math.max(margin, buttonRect.top - menuRect.height - 4)
    setPosition(current => current.left === left && current.top === top ? current : { left, top })
  }, [open])

  const run = (action: () => void): void => { setOpen(false); action() }
  return (
    <span
      ref={rootRef}
      className={css.historyMenu}
      data-open={open ? '' : undefined}
      onMouseEnter={openMenu}
      onMouseLeave={scheduleClose}
      onKeyDown={event => { if (event.key === 'Escape') setOpen(false) }}
    >
      <button
        ref={buttonRef}
        type="button"
        className={css.historyIconAction}
        data-history-actions-toggle=""
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={tt('history.moreActions')}
        title={tt('history.moreActions')}
        onClick={openMenu}
        onFocus={openMenu}
      >
        <MoreHorizontal size={15} aria-hidden="true" />
      </button>
      {open ? createPortal(
        <span
          ref={menuRef}
          className={css.historyMenuPanel}
          style={{ left: position.left, top: position.top }}
          role="menu"
          aria-label={tt('history.moreActions')}
          onMouseEnter={cancelClose}
          onMouseLeave={scheduleClose}
        >
          <button type="button" role="menuitem" className={css.historyMenuItem} data-history-add-conversation="" disabled={props.conversationBusy} onClick={() => run(props.onAddConversation)}>
            <MessageSquare size={14} aria-hidden="true" /><span>{tt('conversation.add')}</span>
          </button>
          <button type="button" role="menuitem" className={css.historyMenuItem} data-history-add-gallery="" disabled={props.galleryAdding} onClick={() => run(props.onAddGallery)}>
            <ImagePlus size={14} aria-hidden="true" /><span>{tt('gallery.add')}</span>
          </button>
          <button type="button" role="menuitem" className={css.historyMenuItem} data-history-add-canvas="" onClick={() => run(props.onAddCanvas)}>
            <SquarePlus size={14} aria-hidden="true" /><span>{tt('canvas.addToCanvas')}</span>
          </button>
          {props.versions && (
            <button type="button" role="menuitem" className={css.historyMenuItem} data-history-expand=""
              aria-expanded={props.versions.expanded} onClick={() => run(props.versions!.toggle)}>
              <span>{tt(props.versions.expanded ? 'history.collapseGroup' : 'history.expandGroup')}</span>
            </button>
          )}
          <span className={css.historyMenuSection} role="presentation">{tt('history.assignCategory')}</span>
          <button type="button" role="menuitemradio" aria-checked={props.categoryId === undefined} className={css.historyMenuItem} data-history-assign-category="" onClick={() => run(() => props.onAssignCategory(null))}>
            <Folder size={14} aria-hidden="true" /><span>{tt('history.uncategorized')}</span>
          </button>
          {props.categories.map(category => (
            <button key={category.id} type="button" role="menuitemradio" aria-checked={props.categoryId === category.id}
              className={css.historyMenuItem} data-history-assign-category={category.id} style={{ paddingLeft: 8 + category.depth * 14 }}
              onClick={() => run(() => props.onAssignCategory(category.id))}>
              <Folder size={14} aria-hidden="true" /><span>{category.name}</span>
            </button>
          ))}
        </span>,
        document.body,
      ) : null}
    </span>
  )
}

function defaultEcommerceDraft(): ProductSetDraft {
  return {
    projectId: '', projectName: '', category: '通用商品', platform: '通用', language: '中文', customLanguage: '', size: '1:1',
    productName: '', promptInfo: '',
    slots: PRODUCT_SET_SLOTS.map(slot => ({ ...slot })),
  }
}

/** Standard copy-language choices; custom keeps uncommon locales usable. */
const ECOMMERCE_COPY_LANGUAGES = [
  ['中文', '中文'],
  ['English', 'English'],
  ['Русский', 'Русский'],
  ['日本語', '日本語'],
  ['한국어', '한국어'],
  ['Français', 'Français'],
  ['Deutsch', 'Deutsch'],
  ['Español', 'Español'],
  ['Português', 'Português'],
  ['custom', '自定义'],
] as const

function effectiveEcommerceLanguage(draft: ProductSetDraft): string {
  return draft.language === 'custom' ? draft.customLanguage?.trim() ?? '' : draft.language
}

function ecommerceVisualBrief(slot: ProductSetSlot, index: number): string {
  const variants: Record<string, string[]> = {
    main: ['以纯净高级背景完整展示商品主体，突出正面与侧面结构、材质和屏幕/镜头等关键设计，商品居中但保留自然阴影和真实比例'],
    'selling-point': [
      '制作卖点视觉图：用局部放大、功能结果或使用场景形成构图分区，突出核心功能和购买理由，不要只是商品正面照',
      '制作第二张卖点视觉图：聚焦差异化优势和附加价值，使用与第一张不同的视角、背景、光线和视觉重点',
    ],
    scene: [
      '制作真实生活场景图：商品自然融入室内或日常环境，加入合理背景道具和环境光，呈现使用氛围，不要白底棚拍',
      '制作第二张场景图：换成不同环境或使用时刻，如户外、办公或休闲场景，机位、背景、光线和整体氛围必须与第一张明显不同',
    ],
    detail: ['制作微距细节图：近距离突出材质、工艺、接口或结构，浅景深、高细节，构图聚焦局部而非完整商品'],
    spec: ['制作规格信息图：突出尺寸、容量或参数关系，使用清晰的辅助构图和留白，不复制主图构图'],
    model: ['制作人物使用图：展示手持、佩戴或实际使用状态，突出人与商品的交互和真实尺度'],
  }
  const choices = variants[slot.key] ?? ['使用与同组其他图片不同的构图、视角、背景和视觉重点']
  return choices[Math.min(index, choices.length - 1)]!
}

function ecommercePrompt(draft: ProductSetDraft, slot: ProductSetSlot, index = 0): string {
  const info = draft.promptInfo.trim() || '突出商品真实材质、结构和核心价值；保持商品颜色、形状、Logo、包装文字和结构真实，不添加不存在的配件'
  const language = effectiveEcommerceLanguage(draft) || '中文'
  const product = draft.productName.trim() || '该商品'
  const refClause = slot.refRole !== undefined && slot.refRole !== 'none'
    ? `本图以上传的${ECOMMERCE_ROLE_PROMPT_LABELS[slot.refRole]}图片为参考，商品与风格必须与参考图保持一致；`
    : ''
  const distinct = slot.key === 'main'
    ? ''
    : '这不是商品主图的简单复刻：只复用参考图中的商品外观和身份，必须重新设计背景、机位、构图、道具和光效，不得输出与主图相同的白底正面居中画面。'
  return `生成一张电商${slot.label}。视觉目标：${ecommerceVisualBrief(slot, index)}。${distinct}商品身份与一致性约束：${product}的外形、比例、颜色、材质、镜头模组、Logo 与核心结构必须与${refClause === '' ? '文字描述' : '参考图'}保持一致，只允许改变场景、视角、构图和光效，不得重新发明或替换商品。商品品类：${draft.category}；平台：${draft.platform}；语言：${language}。${refClause}商品信息与要求：${info}。整体要求：商品主体清晰、比例真实、光线自然、细节真实、适合电商发布。`
}

/** Effective prompt for one image of a slot: the per-image override written in
 *  the pre-generation preview board wins over the auto-composed prompt. */
function ecommerceSlotPrompt(draft: ProductSetDraft, slot: ProductSetSlot, index: number): string {
  const override = draft.promptOverrides?.[`${slot.key}-${index + 1}`]
  return override !== undefined && override.trim() !== '' ? override : ecommercePrompt(draft, slot, index)
}

/** Consistency prefix for slots generated after the main image exists. */
function withAnchorNote(prompt: string): string {
  return '商品套图一致性约束：附件是本套商品的主图，图中商品（外形、颜色、材质、Logo、包装文字）必须与附件完全一致，不得重新发明商品。' + prompt
}

/** Studio tabs: the two generation modes plus the gallery view. */
type PanelTab = GenerateMode | 'gallery'

/** Top-level workspaces inside the panel. 'normal' is the classic studio;
 *  more task-oriented modes (prototype, …) can join alongside 'ecommerce'. */
type PanelWorkspace = 'normal' | 'ecommerce' | 'canvas' | 'reverse'

type GalleryFilter = string
type ComparisonSession = { taskIds: string[]; prompt: string; comparisonId: string }
type HistoryGroupKind = 'thread' | 'comparison' | 'project' | 'single'
type HistoryGroup = { key: string; kind: HistoryGroupKind; entries: HistoryEntry[]; models: string[]; allEntries?: HistoryEntry[] }
const HISTORY_PAGE_SIZE = 10
const HISTORY_DRAG_MIME = 'application/x-dsh-imagegen-history'
/** One nesting step; the reference asset manager uses 16px per level. */
const HISTORY_CATEGORY_STEP = 16
/** Filter sentinel for history rows that belong to no existing category. */
const HISTORY_UNCATEGORIZED = '__uncategorized__'
/** Drop highlight marker for the uncategorized row (categoryId null). */
const HISTORY_UNCATEGORIZED_DROP = '__uncategorized-drop__'

/** Read the entry ids a history card carries during an HTML5 drag. */
function historyDragIds(event: ReactDragEvent<HTMLElement>): string[] {
  const raw = event.dataTransfer?.getData(HISTORY_DRAG_MIME) ?? ''
  if (raw === '') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string' && id !== '') : []
  } catch {
    return []
  }
}

/** Actions always target the full group, never the filter-narrowed view. */
function allGroupEntries(group: HistoryGroup): HistoryEntry[] {
  return group.allEntries ?? group.entries
}

/** One image unit in the ecommerce results canvas: a live queue task or a
 *  restored history entry of the viewed product set. */
interface EcommerceResultItem {
  id: string
  label: string
  slotKey: string
  status: GenerationTaskStatus
  model: string
  prompt: string
  error?: string
  images: GeneratedImage[]
  /** Queue id for live tasks; absent on history-restored items. */
  taskId?: string
  /** The request to resubmit when regenerating this slot. */
  source: GenerateRequest
}

function modelsOfHistoryEntry(entry: HistoryEntry): string[] {
  return [...new Set([...(entry.comparisonModels ?? []), entry.model])]
}

/** Comparison runs collapse by comparisonId, product sets by projectId. */
function historyGroupKey(entry: HistoryEntry): string {
  if (entry.threadId !== undefined) return `thread:${entry.threadId}`
  if (entry.comparisonId !== undefined) return entry.comparisonId
  if (entry.workflow === 'ecommerce' && entry.projectId !== undefined) return `project:${entry.projectId}`
  return entry.id
}

/** Collapse the per-model history rows that belong to one comparison run. */
function groupHistoryEntries(entries: HistoryEntry[]): HistoryGroup[] {
  const groups = new Map<string, HistoryGroup>()
  const threadRoots = new Set(entries.flatMap(entry => entry.threadId === undefined ? [] : [entry.threadId]))
  for (const entry of entries) {
    const key = threadRoots.has(entry.id) ? `thread:${entry.id}` : historyGroupKey(entry)
    const kind: HistoryGroupKind = key.startsWith('thread:')
      ? 'thread'
      : key.startsWith('project:')
        ? 'project'
        : entry.comparisonId !== undefined
          ? 'comparison'
          : 'single'
    const existing = groups.get(key)
    if (existing === undefined) {
      groups.set(key, { key, kind, entries: [entry], models: modelsOfHistoryEntry(entry) })
    } else {
      existing.entries.push(entry)
      existing.models = [...new Set([...existing.models, ...modelsOfHistoryEntry(entry)])]
    }
  }
  return [...groups.values()]
}

function newComparisonId(): string {
  const cryptoApi = globalThis.crypto
  if (typeof cryptoApi?.randomUUID === 'function') return cryptoApi.randomUUID()
  return `comparison-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/** Fold a lightweight poll summary into a richer task already held locally. */
function mergeTaskSummary(summary: GenerationTaskSummary, previous: GenerationTask | undefined): GenerationTask {
  const { resultAvailable: _resultAvailable, ...task } = summary
  if (previous === undefined) return task
  const merged: GenerationTask = {
    ...previous,
    ...task,
    request: { ...previous.request, ...task.request },
  }
  if (summary.resultAvailable && previous.result !== undefined) merged.result = previous.result
  return merged
}

/** Stable key for one channel+model pair in the comparison selector. */
function modelChoiceKey(choice: ModelPickerValue): string {
  return compareKey(choice.channelId, choice.model)
}

/** Decode a comparison key, rejecting malformed persisted state. */
function modelChoiceFromKey(key: string): ModelPickerValue | undefined {
  return compareChoice(key)
}

/** Render the studio. */
export function ImageGenPanel(props: {
  api: ImageGenApi
  scope: ImageGenScope
  sessions?: ISessions
  conversation?: ConversationService
  /** Current-conversation selection and navigation shim. */
  selection?: SessionSelection
  /** The panel is visible; inactive panels keep state but defer optional work. */
  active?: boolean
  /**
   * Return to the conversation. The studio shares the center column with the
   * native chat, so leaving it is the plugin's own action; every sidebar
   * implementation (shipped shell, skins) exposes the launcher, but an explicit
   * control inside the studio is what users look for first.
   */
  onExit?: () => void
}) {
  const { api, scope, sessions, conversation, selection, active = true, onExit } = props
  const config = useConfig(scope)
  // The plugin language follows the DSH interface (bridged from ctx.locale);
  // this tick re-renders the tree so every tt() switches live — the template
  // library and the inspiration wall render inside this tree.
  useImageGenLanguageTick()
  const enabled = config?.enabled ?? true
  // Who owns the left column while this panel is open; the shell hides its own
  // navigation from the same value (mount.tsx publishes it on <html>).
  const sidebarMode = sidebarModeOf(config)
  // Channel-aware model options: every selector keeps the owning channel so
  // repeated aliases can never route through the wrong endpoint.
  const modelOptions = imageModelOptions(config)
  const imageModels = modelOptions.models
  const modelGroups: ImageModelGroup[] = modelOptions.groups
  const defaultChannelId = modelOptions.defaultChannelId
  const defaultModel = modelOptions.defaultModel
  const apiUrl = defaultChannelId !== undefined && (config?.channels ?? []).length > 0
    ? (config!.channels!.find(channel => channel.id === defaultChannelId)?.apiUrl ?? '')
    : (config?.apiUrl ?? '')
  const configured = apiUrl.trim() !== ''
  const legacyKeySet = useSecretSet(scope, 'apiKey')
  const promptKeySet = useSecretSet(scope, 'promptApiKey')
  const shareConfigured = useSecretSet(scope, 'shareImgBBKey')
  const [shareImage, setShareImage] = useState<GeneratedImage | null>(null)
  const [statsOpen, setStatsOpen] = useState(false)
  const channelKeySet = (config?.channels ?? []).some(channel => scope.getSecretSetSnapshot(`channelSecrets.${channel.id}`))
  const apiKeySet = (config?.channels ?? []).length > 0 ? channelKeySet : legacyKeySet
  const [subscriptionStates, setSubscriptionStates] = useState<Record<SubscriptionProvider, SubscriptionChannelState>>(INITIAL_SUBSCRIPTION_STATES)
  const subscriptionChannelsKey = (config?.channels ?? [])
    .filter(channel => channel.auth === 'subscription' && channel.subscription !== undefined)
    .map(channel => `${channel.id}:${channel.subscription}`)
    .sort()
    .join('|')

  useEffect(() => {
    if (!active || subscriptionChannelsKey === '') return
    let disposed = false
    const refresh = (): void => {
      void fetch(SUBSCRIPTION_API.status, { method: 'POST', cache: 'no-store' })
        .then(async response => await response.json() as { ok?: boolean; statuses?: Record<string, { state?: string }> })
        .then(body => {
          if (disposed || body.ok !== true || body.statuses === undefined) return
          setSubscriptionStates(current => {
            const next = { ...current }
            for (const provider of SUBSCRIPTION_PROVIDERS) {
              const state = body.statuses?.[provider]?.state
              if (state === 'logged-in' || state === 'logged-out' || state === 'unknown') next[provider] = state
            }
            return next
          })
        })
        .catch(() => { /* status is advisory; generation still reports its real error */ })
    }
    refresh()
    const timer = window.setInterval(refresh, 30_000)
    return () => { disposed = true; window.clearInterval(timer) }
  }, [active, subscriptionChannelsKey])

  const connectedChannelIds = new Set(
    (config?.channels ?? [])
      .filter(channel => channel.auth === 'subscription' && channel.subscription !== undefined
        ? subscriptionStates[channel.subscription] !== 'logged-out'
        : channel.apiUrl.trim() !== '' && scope.getSecretSetSnapshot(`channelSecrets.${channel.id}`))
      .map(channel => channel.id),
  )
  const connected = enabled && (config?.channels ?? []).length > 0
    ? connectedChannelIds.size > 0
    : enabled && configured && apiKeySet
  /** Whether the channel behind one concrete model choice can submit now. */
  const channelReady = (channelId: string): boolean => (config?.channels ?? []).length > 0
    ? connectedChannelIds.has(channelId)
    : enabled && configured && apiKeySet
  /** Per-channel reference budget: Gemini native accepts 14 on NB2.x/NB3. */
  const referenceLimitFor = useCallback((channelId: string, model: string): number => {
    const channel = (config?.channels ?? []).find(item => item.id === channelId)
    return channel === undefined ? EDIT_REFERENCE_LIMIT : upstreamEditReferenceLimit(model, channel)
  }, [config])
  const reusablePromptChannelIds = new Set(
    (config?.channels ?? [])
      .filter(channel => channel.auth !== 'subscription'
        && channel.apiUrlFull !== true
        && channel.apiUrl.trim() !== ''
        && scope.getSecretSetSnapshot(`channelSecrets.${channel.id}`))
      .map(channel => channel.id),
  )
  // An explicitly chosen channel is what the host will use, so readiness must
  // follow that choice instead of "any reusable channel exists".
  const chosenPromptChannelId = (config?.promptChannelId ?? '').trim()
  const chosenPromptChannel = chosenPromptChannelId === ''
    ? undefined
    : (config?.channels ?? []).find(channel => channel.id === chosenPromptChannelId)
  const chosenPromptChannelUsable = chosenPromptChannel === undefined
    ? false
    : chosenPromptChannel.auth !== 'subscription'
      && chosenPromptChannel.apiUrlFull !== true
      && chosenPromptChannel.apiUrl.trim() !== ''
      && scope.getSecretSetSnapshot(`channelSecrets.${chosenPromptChannel.id}`)
  const promptEndpointConfigured = (config?.promptApiUrl ?? '').trim() !== ''
    || (chosenPromptChannel === undefined ? reusablePromptChannelIds.size > 0 : chosenPromptChannelUsable)
  const promptKeyConfigured = promptKeySet
    || (chosenPromptChannel === undefined ? reusablePromptChannelIds.size > 0 : chosenPromptChannelUsable)
  const promptReady = enabled
    && (config?.promptModel ?? '').trim() !== ''
    && promptEndpointConfigured
    && promptKeyConfigured

  const [initialHistorySelection] = useState(() => readHistorySelection(settingsStorage()))
  const [tab, setTab] = useState<PanelTab>(initialHistorySelection.mode)
  const generationMode: GenerateMode = tab === 'edit' ? 'edit' : 'text'
  const [historyIds, setHistoryIds] = useState(initialHistorySelection.ids)
  const viewingHistoryId = historyIds[generationMode]
  const setHistoryIdForMode = (mode: GenerateMode, id: string | null): void => { setHistoryIds(previous => ({ ...previous, [mode]: id })) }
  const setViewingHistoryId = (id: string | null): void => { setHistoryIdForMode(generationMode, id) }
  const [galleryIds, setGalleryIds] = useState<Record<GenerateMode, string | null>>({ text: null, edit: null })
  const galleryViewingId = galleryIds[generationMode]
  const setGalleryViewingId = (id: string | null): void => { setGalleryIds(previous => ({ ...previous, [generationMode]: id })) }
  const pendingHistoryRestores = useRef(new Set<GenerateMode>(['text', 'edit']))
  useEffect(() => { writeHistorySelection(settingsStorage(), { mode: generationMode, ids: historyIds }) }, [generationMode, historyIds])
  const [studioRuns, setStudioRuns] = useState<StudioRuns>(() => {
    try { return readStudioRuns(window.sessionStorage) } catch { return { text: null, edit: null } }
  })
  const studioRunsRef = useRef(studioRuns)
  studioRunsRef.current = studioRuns
  const studioRun = studioRuns[generationMode]
  const [studioBusy, setStudioBusy] = useState(false)
  const [maskEditorOpen, setMaskEditorOpen] = useState(false)
  const [editMask, setEditMask] = useState<string | undefined>()
  useEffect(() => { try { writeStudioRuns(window.sessionStorage, studioRuns) } catch { /* optional */ } }, [studioRuns])
  const [workspace, setWorkspace] = useState<PanelWorkspace>('normal')
  /** The source retained by the inline prompt-reverse workspace. */
  const [reverseTarget, setReverseTarget] = useState<{ id: string; file: File; reference: boolean; destination?: 'text' | 'edit' | 'ecommerce' } | null>(null)
  const openReversePrompt = (image: GeneratedImage, index = 0): void => {
    try {
      setReverseTarget({ id: newComparisonId(), file: generatedImageToFile(image, index), reference: false, destination: workspace === 'ecommerce' ? 'ecommerce' : tab === 'edit' ? 'edit' : 'text' })
      setWorkspace('reverse')
      setPreview(null)
      setError(null)
    } catch (error) {
      setError(errorMessage(error))
    }
  }
  const [canvasImportRequest, setCanvasImportRequest] = useState<{ source: 'history' | 'gallery'; entryId: string; imageIndex: number } | undefined>()
  /** Switch to a normal-generation tab, leaving any task workspace. */
  const openTab = (next: PanelTab): void => {
    setWorkspace('normal')
    setTab(next)
  }
  const addEntryToCanvas = (source: 'history' | 'gallery', entryId: string, imageIndex = 0): void => {
    setCanvasImportRequest({ source, entryId, imageIndex })
    setWorkspace('canvas')
  }
  const [prompt, setPrompt] = useState('')
  const promptInput = useRef<HTMLTextAreaElement>(null)
  /** The full-window prompt editor: the composer column is too narrow to read a
   *  long prompt, and growing the box vertically never fixes that. */
  const [promptEditorOpen, setPromptEditorOpen] = useState(false)
  // #68: reopen the studio with the model, size, quality, count and detail the
  // operator used last instead of resetting every field on each launch.
  const [initialSettings] = useState(() => readGenerationSettings(settingsStorage()))
  const [size, setSize] = useState<string>(initialSettings.size)
  const [quality, setQuality] = useState<string>(initialSettings.quality)
  const [count, setCount] = useState(initialSettings.count)
  const [detail, setDetail] = useState(initialSettings.detail)
  const [model, setModel] = useState<string>(initialSettings.model)
  const [modelChannelId, setModelChannelId] = useState<string>(initialSettings.channelId)
  const [compareEnabled, setCompareEnabled] = useState(initialSettings.compareEnabled)
  /** Compare selections are `${channelId}\0${model}` so duplicate aliases stay distinct. */
  const [compareModels, setCompareModels] = useState<string[]>(initialSettings.compareModels)
  const [compareDrawerOpen, setCompareDrawerOpen] = useState(false)
  const [modeImages, setModeImages] = useState<Record<GenerateMode, GeneratedImage[]>>({ text: [], edit: [] })
  const images = modeImages[generationMode]
  const setImagesForMode = (mode: GenerateMode, next: GeneratedImage[]): void => { setModeImages(previous => ({ ...previous, [mode]: next })) }
  const setImages = (next: GeneratedImage[]): void => { setImagesForMode(generationMode, next) }
  const [privacyMode, setPrivacyMode] = useState(false)
  const [imageMenu, setImageMenu] = useState<{ x: number; y: number; groups: ImageMenuGroup[] } | null>(null)
  const [copyNotice, setCopyNotice] = useState<'copied' | 'failed' | null>(null)
  const copyNoticeTimer = useRef<number>()
  useEffect(() => () => { if (copyNoticeTimer.current !== undefined) window.clearTimeout(copyNoticeTimer.current) }, [])
  useEffect(() => {
    if (!active) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.repeat && event.code === 'KeyH') {
        event.preventDefault()
        setPrivacyMode(value => !value)
        setImageMenu(null)
        setShareImage(null)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => { window.removeEventListener('keydown', onKey, true) }
  }, [active])
  /**
   * Right-click menu for every generated image in the panel.
   *
   * It used to hold a single "copy image" item while seven action buttons
   * crowded every result card. The menu is the primary surface now, and the
   * cards stay quiet; Escape and arrow keys are handled by the menu itself.
   */
  const openImageMenu = (event: ReactMouseEvent<HTMLElement>, image: GeneratedImage, request?: GenerateRequest | HistoryEntry, options?: { inPreview?: boolean; fromButton?: boolean }): void => {
    event.preventDefault()
    event.stopPropagation()
    const primary: ImageMenuAction[] = []
    if (options?.inPreview !== true) primary.push({ id: 'preview', label: tt('result.viewLarge'), onSelect: () => { openPreview([image], 0, request?.prompt) } })
    primary.push({ id: 'edit', label: tt('iteration.edit'), onSelect: () => { continueEditing(image, request) } })
    const bounds = options?.fromButton ? event.currentTarget.getBoundingClientRect() : undefined
    setImageMenu({
      x: bounds === undefined ? event.clientX : bounds.right - 6,
      y: bounds === undefined ? event.clientY : bounds.bottom + 4,
      groups: [
        primary,
        [
          { id: 'copy', label: tt('image.copy'), onSelect: () => { void copyImage(image) } },
          ...(privacyMode ? [] : [{ id: 'share', label: tt('share.image'), onSelect: () => { setShareImage(image) } }]),
          ...(galleryViewingId === null ? [
            { id: 'gallery', label: tt('gallery.add'), onSelect: () => { void addToGallery(image, request) } },
            { id: 'gallery-folder', label: tt('gallery.folderSave'), onSelect: () => { setGalleryFolderDialog({ action: 'save', image, source: request }) } },
          ] : [{ id: 'gallery-folder-move', label: tt('gallery.folderMove'), onSelect: () => { setGalleryFolderDialog({ action: 'move', entryIds: [galleryViewingId] }) } }]),
          { id: 'conversation', label: tt('conversation.add'), onSelect: () => { addImageToConversation(image, 0) } },
          { id: 'reverse', label: tt('prompt.reverse.action'), onSelect: () => { openReversePrompt(image) } },
        ],
        [
          { id: 'download', label: tt('download'), onSelect: () => { downloadImage(image, 'dsh-image') } },
        ],
      ],
    })
  }
  const copyImage = async (image: GeneratedImage): Promise<void> => {
    setImageMenu(null)
    try { await copyGeneratedImage(image); setCopyNotice('copied') } catch { setCopyNotice('failed') }
    if (copyNoticeTimer.current !== undefined) window.clearTimeout(copyNoticeTimer.current)
    copyNoticeTimer.current = window.setTimeout(() => setCopyNotice(null), 2500)
  }
  const [galleryConversationAddingId, setGalleryConversationAddingId] = useState<string | null>(null)
  const [historyConversationAddingId, setHistoryConversationAddingId] = useState<string | null>(null)
  const [conversationMessage, setConversationMessage] = useState<string | null>(null)
  const [modeErrors, setModeErrors] = useState<Record<GenerateMode, string | null>>({ text: null, edit: null })
  const error = modeErrors[generationMode]
  const setError = (next: string | null): void => { setModeErrors(previous => ({ ...previous, [generationMode]: next })) }
  const conversationAttachment = useConversationImageAttachment({
    sessions,
    conversation,
    selection,
    prompt,
    prepareImage: prepareConversationImage,
    attachImage: (sessionId, dataUrl, name) => api.attachConversationImage(sessionId, dataUrl, name),
    messages: {
      noSession: tt('conversation.noSession'),
      unavailable: tt('conversation.unavailable'),
      busy: tt('conversation.busy'),
    },
    onError: caught => { setError(errorMessage(caught)) },
    onAdded: () => {
      setConversationMessage(tt('conversation.added'))
      window.setTimeout(() => { setConversationMessage(null) }, 2200)
    },
  })
  const editReferenceLimitRef = useRef(EDIT_REFERENCE_LIMIT)
  const editReferences = useEditReferences(setError, () => editReferenceLimitRef.current)
  const editSource = editReferences.images[0]?.dataUrl
  const [reverseReferenceId, setReverseReferenceId] = useState('')
  const reverseReference = editReferences.images.find(image => image.id === reverseReferenceId) ?? editReferences.images[0]
  const referenceSection = useRef<HTMLElement>(null)
  useEffect(() => { setEditMask(undefined); setMaskEditorOpen(false) }, [editSource])
  // Submission is brief; actual generation stays visible until the host
  // queue reports that every queued/running task has finished.
  const [submitting, setSubmitting] = useState(false)
  const [enhancing, setEnhancing] = useState(false)
  const [configGuide, setConfigGuide] = useState<'generation' | 'enhancement' | 'disabled' | null>(null)
  const [history, setHistory] = useState<HistoryEntry[]>([])
  const [historyReady, setHistoryReady] = useState(false)
  const [historyReadError, setHistoryReadError] = useState<string | null>(null)
  const [historyLoadingMode, setHistoryLoadingMode] = useState<GenerateMode | null>(null)
  const historyLoading = historyLoadingMode === generationMode
  const historyViewRequestRef = useRef(0)
  const beginResultNavigation = (mode: GenerateMode): number => {
    // If another tab's hydration is superseded, restore it when that tab is
    // visited again instead of leaving a selected record with an empty canvas.
    if (historyLoadingMode !== null && historyLoadingMode !== mode) pendingHistoryRestores.current.add(historyLoadingMode)
    setHistoryLoadingMode(null)
    return ++historyViewRequestRef.current
  }
  const [gallery, setGallery] = useState<HistoryEntry[]>([])
  const [galleryFolders, setGalleryFolders] = useState<GalleryFolder[]>([])
  const [galleryFolderFilter, setGalleryFolderFilter] = useState<string | null>(null)
  const [galleryFolderDialog, setGalleryFolderDialog] = useState<GalleryFolderDialogState | null>(null)
  const [galleryAdding, setGalleryAdding] = useState(false)
  const [galleryMessage, setGalleryMessage] = useState<string | null>(null)
  const galleryMessageTimer = useRef<number>()
  useEffect(() => () => { if (galleryMessageTimer.current !== undefined) window.clearTimeout(galleryMessageTimer.current) }, [])
  const [galleryFilter, setGalleryFilter] = useState<GalleryFilter>('all')
  const galleryUploadRef = useRef<HTMLInputElement>(null)
  const [galleryRatio, setGalleryRatio] = useState('all')
  const [galleryTagFilter, setGalleryTagFilter] = useState<string | null>(null)
  const [galleryView, setGalleryView] = useState<'masonry' | 'grid'>('masonry')
  const [gallerySort, setGallerySort] = useState<'newest' | 'oldest'>('newest')
  const [galleryQuery, setGalleryQuery] = useState('')
  const [galleryTagInput, setGalleryTagInput] = useState('')
  const [editingGalleryTagsId, setEditingGalleryTagsId] = useState<string | null>(null)
  const [galleryTagEditInput, setGalleryTagEditInput] = useState('')
  const [selectedGalleryIds, setSelectedGalleryIds] = useState<Set<string>>(new Set())
  const [gallerySelecting, setGallerySelecting] = useState(false)
  const [historyQuery, setHistoryQuery] = useState('')
  const [historyModelFilter, setHistoryModelFilter] = useState('all')
  const [historyRatioFilter, setHistoryRatioFilter] = useState('all')
  const [historyCategories, setHistoryCategories] = useState<HistoryCategory[]>([])
  const [showHistoryFilters, setShowHistoryFilters] = useState(false)
  const [showFolders, setShowFolders] = useState(false)
  const [historyCategoryFilter, setHistoryCategoryFilter] = useState<string | null>(null)
  const [historyCategoryDraft, setHistoryCategoryDraft] = useState<string | null>(null)
  const [historySelectionCleared, setHistorySelectionCleared] = useState(false)
  const selectedHistoryCategory = historySelectionCleared ? null : historyCategoryFilter
  const [historyCategoryEditingId, setHistoryCategoryEditingId] = useState<string | null>(null)
  const [historyCategoryEditName, setHistoryCategoryEditName] = useState('')
  const historyCategoryEditRef = useRef<{ id: string; name: string } | null>(null)
  const historyCategoryRenamePending = useRef(false)
  const historyCategoryAssignPending = useRef(false)
  const [categoryExpansion, setCategoryExpansion] = useState<Map<string, boolean>>(new Map())
  const [expandedFolderCategories, setExpandedFolderCategories] = useState<Set<string>>(new Set())
  const [categoryDeleteTarget, setCategoryDeleteTarget] = useState<HistoryCategory | null>(null)
  const categoryDialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = categoryDialog.current
    if (!dialog) return
    if (typeof dialog.showModal === 'function') dialog.showModal()
    else dialog.setAttribute('open', '')
    return () => dialog.close?.()
  }, [active, categoryDeleteTarget])
  const [historyCategoryBusy, setHistoryCategoryBusy] = useState(false)
  const [historyCategoryError, setHistoryCategoryError] = useState<string | null>(null)
  const [historyTitleEditingKey, setHistoryTitleEditingKey] = useState<string | null>(null)
  const [historyTitleEditName, setHistoryTitleEditName] = useState('')
  const historyTitleEditRef = useRef<{ key: string; ids: string[]; name: string } | null>(null)
  const historyTitleRenamePending = useRef(false)
  const [historyTitleError, setHistoryTitleError] = useState<string | null>(null)
  const [historyDraggingKey, setHistoryDraggingKey] = useState<string | null>(null)
  const [historyDropCategory, setHistoryDropCategory] = useState<string | null>(null)
  const [historyPage, setHistoryPage] = useState(1)
  const [historySelectMode, setHistorySelectMode] = useState(false)
  const [selectedHistoryGroups, setSelectedHistoryGroups] = useState<Set<string>>(new Set())
  const [expandedHistoryGroups, setExpandedHistoryGroups] = useState<Set<string>>(new Set())
  const seededHistoryExpansion = useRef<Set<string>>(new Set())
  const historyListRef = useRef<HTMLDivElement>(null)
  const categoryPositions = useRef(new Map<HTMLElement, number>())
  const captureCategoryPositions = (event: ReactMouseEvent<HTMLElement>): void => {
    if (!(event.target instanceof Element) || !event.target.closest('[data-history-category-caret], [data-history-category], [data-history-category-all], [data-history-category-uncategorized]')) return
    const positions = categoryPositions.current
    positions.clear()
    if (!window.matchMedia?.('(prefers-reduced-motion: no-preference)').matches || !event.currentTarget.animate) return
    const viewport = event.currentTarget.closest('[data-history-list]')?.getBoundingClientRect()
    const rows = event.currentTarget.querySelectorAll<HTMLElement>('[data-depth], [data-history-group]')
    for (const row of rows) {
      const rect = row.getBoundingClientRect()
      if (viewport && (rect.bottom < viewport.top - 40 || rect.top > viewport.bottom + 40)) continue
      positions.set(row, rect.top)
    }
    for (const row of rows) {
      for (const animation of row.getAnimations()) if (animation.id === 'history-category-move') animation.cancel()
    }
  }
  useLayoutEffect(() => {
    const positions = categoryPositions.current
    if (!positions.size) return
    const moves = Array.from(positions, ([row, top]) => [row, row.isConnected ? top - row.getBoundingClientRect().top : 0] as const)
    positions.clear()
    for (const [row, delta] of moves) {
      if (Math.abs(delta) < 1) continue
      row.animate([{ transform: `translateY(${delta}px)` }, { transform: 'none' }], {
        id: 'history-category-move', duration: 180, easing: 'cubic-bezier(.22,.68,.32,1)',
      })
    }
  }, [categoryExpansion, historyCategoryFilter])
  const historyHasFilters = historyQuery.trim() !== '' || historyModelFilter !== 'all' || historyRatioFilter !== 'all'
  const goToHistoryPage = (page: number): void => {
    // Only a real page change resets the scroll position. Selecting a row on
    // the current page used to jump the list to the top (and then the reveal
    // effect pulled it back to the active row), which looked like the list
    // drifting on its own while the reader was at the bottom.
    if (historyPage !== page && historyListRef.current !== null) historyListRef.current.scrollTop = 0
    setHistoryPage(page)
  }
  const [preview, setPreview] = useState<{ images: GeneratedImage[]; index: number; originalPrompts: string[] } | null>(null)
  const [previewScale, setPreviewScale] = useState(1)
  const [promptCopyStatus, setPromptCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const promptCopyEpoch = useRef(0)
  const resetPromptCopy = (): void => {
    promptCopyEpoch.current++
    setPromptCopyStatus('idle')
  }
  useEffect(() => {
    if (promptCopyStatus !== 'copied') return
    const timeout = window.setTimeout(() => { setPromptCopyStatus('idle') }, 1800)
    return () => { window.clearTimeout(timeout) }
  }, [promptCopyStatus])
  const [update, setUpdate] = useState<UpdateInfo | null>(null)
  const [updating, setUpdating] = useState(false)
  const [updateMessage, setUpdateMessage] = useState<string | null>(null)
  const [updateResult, setUpdateResult] = useState<'success' | 'failed' | null>(null)
  const [updateOpen, setUpdateOpen] = useState(false)
  const updateAreaRef = useRef<HTMLSpanElement>(null)
  const [libraryOpen, setLibraryOpen] = useState(false)
  const generationRef = useRef<HTMLDivElement>(null)
  useEffect(() => { setLibraryOpen(false); setPromptEditorOpen(false) }, [workspace, tab])
  const [tasks, setTasks] = useState<GenerationTask[]>([])
  const tasksRef = useRef<GenerationTask[]>([])
  const initialDataRequestedRef = useRef(false)
  const taskPollStartedAtRef = useRef(Date.now())
  const observedTaskIdsRef = useRef<Set<string>>(new Set())
  const submittedTaskIdsRef = useRef<Set<string>>(new Set())
  const lostStudioTaskIdsRef = useRef<Set<string>>(new Set())
  const [taskTrayOpen, setTaskTrayOpen] = useState(false)
  /** #38: the retained record of upstream attempts, opened from the task tray. */
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)
  const [comparison, setComparison] = useState<ComparisonSession | null>(null)
  const [comparisonFullscreen, setComparisonFullscreen] = useState(false)
  const [ecommerce, setEcommerce] = useState<ProductSetDraft>(() => {
    try {
      const saved = window.localStorage.getItem(ECOMMERCE_DRAFT_STORAGE_KEY)
      if (saved !== null) {
        const merged: ProductSetDraft = { ...defaultEcommerceDraft(), ...JSON.parse(saved) as Partial<ProductSetDraft> }
        // Drafts saved before reference roles existed keep working: every slot
        // defaults to following the product image.
        if (Array.isArray(merged.slots)) {
          merged.slots = merged.slots.map(slot => ({ ...slot, refRole: slot.refRole ?? 'product' }))
        }
        // Drafts from the three-field era (卖点/保护要素/风格) fold into 参数信息.
        merged.promptInfo = typeof merged.promptInfo === 'string' ? merged.promptInfo : ''
        if (merged.promptInfo.trim() === '') {
          const legacy = [merged.sellingPoints ?? '', merged.protectedFeatures ?? '', merged.styleHint ?? '']
            .map(part => part.trim())
            .filter(part => part !== '')
          if (legacy.length > 0) merged.promptInfo = legacy.join('\n')
        }
        return merged
      }
    } catch { /* ignore malformed or unavailable storage */ }
    return defaultEcommerceDraft()
  })
  const [ecommercePreview, setEcommercePreview] = useState(false)
  const [ecommerceGenerating, setEcommerceGenerating] = useState(false)
  const [ecommerceEnhancing, setEcommerceEnhancing] = useState(false)
  const [ecommercePolishingKey, setEcommercePolishingKey] = useState<string | null>(null)
  const [ecommerceProjectId, setEcommerceProjectId] = useState<string | null>(null)
  const [ecommerceAssets, setEcommerceAssets] = useState<ProductAsset[]>([])
  /** History-restored product set currently shown in the results canvas. */
  const [ecommerceRestored, setEcommerceRestored] = useState<{ projectId: string; projectName: string; items: EcommerceResultItem[] } | null>(null)
  /** Pending main-image anchor: the main image task is in flight; once it
   *  completes, the remaining slots are resubmitted with it as their shared
   *  reference so every image in the set shows the same product. */
  const [ecommerceAnchor, setEcommerceAnchor] = useState<{ projectId: string; mainTaskIds: string[]; remaining: GenerateRequest[] } | null>(null)
  const anchorRef = useRef(ecommerceAnchor)
  anchorRef.current = ecommerceAnchor
  const [ecommerceRefOpen, setEcommerceRefOpen] = useState(false)
  const [configCollapsed, setConfigCollapsed] = useState(readConfigCollapsed)
  const [configResizing, setConfigResizing] = useState(false)
  const [chatOpen, setChatOpen] = useState(readChatOpen)
  const [configWidth, setConfigWidth] = useState(readConfigWidth)
  const configAsideRef = useRef<HTMLElement>(null)
  const currentSessionId = useCurrentSessionId(selection)
  const sidebarHistoryHost = useSidebarHistoryHost()
  const editModelGroups: ImageModelGroup[] = modelGroups.map(group => {
    const channel = config?.channels?.find(candidate => candidate.id === group.id)
    return {
      ...group,
      models: group.models.filter(alias => channelModelSupportsEdit(channel?.models.find(candidate => candidate.alias === alias)?.id ?? alias, channel)),
    }
  }).filter(group => group.models.length > 0)
  const modeGroups = tab === 'edit' ? editModelGroups : modelGroups
  const modeModels = [...new Set(modeGroups.flatMap(group => group.models))]
  const previewStage = useRef<HTMLDivElement>(null)
  /** Live drag state for the lightbox: pointer id plus the scroll origin. */
  const previewPan = useRef<{ pointerId: number; x: number; y: number; left: number; top: number } | null>(null)
  const [previewPanning, setPreviewPanning] = useState(false)
  const activeTasks = tasks.filter(task => task.status === 'queued' || task.status === 'running')
  const viewActiveTasks = workspace === 'normal'
    ? activeTasks.filter(task => task.request.mode === generationMode && task.request.canvas === undefined && task.request.workflow === undefined)
    : workspace === 'ecommerce' ? activeTasks.filter(task => task.request.workflow === 'ecommerce') : activeTasks
  const activeTask = viewActiveTasks.find(task => task.status === 'running') ?? viewActiveTasks[0]
  const generating = viewingHistoryId === null && galleryViewingId === null && (submitting || viewActiveTasks.length > 0)
  const generationStartedAt = activeTask?.startedAt ?? activeTask?.createdAt ?? null
  const elapsed = useElapsed(generating, generationStartedAt)

  useEffect(() => {
    try { window.localStorage.setItem(ECOMMERCE_DRAFT_STORAGE_KEY, JSON.stringify(ecommerce)) } catch { /* optional draft persistence */ }
  }, [ecommerce])

  useEffect(() => {
    try {
      window.localStorage.setItem(CONFIG_COLLAPSED_STORAGE_KEY, String(configCollapsed))
    } catch {
      // Embedded shells may disable local storage; the in-memory toggle still works.
    }
  }, [configCollapsed])

  // Chat-pane visibility rides a document-level attribute so the center-column
  // grid can drop the conversation entirely. Collapsed by default.
  useEffect(() => {
    if (chatOpen) delete document.documentElement.dataset.dshImagegenChatCollapsed
    else document.documentElement.dataset.dshImagegenChatCollapsed = '1'
    try { window.localStorage.setItem(CHAT_COLLAPSED_STORAGE_KEY, chatOpen ? 'open' : 'collapsed') } catch { /* optional */ }
  }, [chatOpen])

  useEffect(() => () => { delete document.documentElement.dataset.dshImagegenChatCollapsed }, [])

  const submitGroup = async <T extends GenerateRequest | EcommerceResultItem>(items: T[], submit: (item: T) => Promise<GenerationTask>): Promise<GenerationTask[]> => {
    const { accepted, rejected } = await submitBatch(items, submit)
    if (rejected.length > 0) {
      const errors = rejected.map(({ item, reason }) => {
        const label = 'source' in item ? item.label : item.slotKey || [item.channelId, item.model].filter(Boolean).join('/')
        return `${label}: ${errorMessage(reason)}`
      }).join('; ')
      setError(items.length === 1 ? errorMessage(rejected[0]!.reason) : tt('tasks.submitPartial', { accepted: accepted.length, total: items.length, errors }))
    }
    if (accepted.length > 0) {
      const ids = new Set(accepted.map(task => task.id))
      for (const id of ids) submittedTaskIdsRef.current.add(id)
      // A quick sibling may already have completed during a slower submission.
      setTasks(previous => [...accepted.filter(task => !previous.some(old => old.id === task.id)), ...previous])
    }
    return accepted
  }

  // Main-image anchor chain: when the main image task of a product set
  // completes, resubmit the remaining slots with the generated main image as
  // their shared reference. Cleared up front so a re-render cannot double-
  // submit; failures surface as a canvas error.
  useEffect(() => {
    if (ecommerceAnchor === null || anchorRef.current !== ecommerceAnchor) return
    const anchor = ecommerceAnchor
    const mains = tasks.filter(task => anchor.mainTaskIds.includes(task.id))
    if (mains.length === 0) return
    const image = mains.flatMap(task => task.result?.images ?? []).find(image => imageByteLength(image.b64) <= EDIT_REFERENCE_MAX_BYTES)
    if (!image && (mains.length < anchor.mainTaskIds.length || mains.some(task => task.status === 'running' || task.status === 'queued'))) return
    anchorRef.current = null
    setEcommerceAnchor(null)
    if (!image) {
      setError(tt(mains.some(task => task.result?.images.length) ? 'ecommerce.anchorTooLarge' : 'ecommerce.anchorFailed'))
      return
    }
    const dataUrl = srcOf(image)
    const requests = anchor.remaining.map(request => ({
      ...request,
      mode: 'edit' as const,
      image: dataUrl,
      refName: 'set-main-anchor',
      prompt: withAnchorNote(request.prompt),
    }))
    setEcommerceGenerating(true)
    void submitGroup(requests, request => api.taskSubmit(request)).finally(() => setEcommerceGenerating(false))
  }, [api, tasks, ecommerceAnchor])


  // A saved settings change is authoritative — but only for a selection that no
  // longer exists. #68: the studio restores the model used last from browser
  // storage, and this effect must not snap it back to the configured default
  // the moment the channel matrix loads.
  const modelPreferenceKey = `${modeGroups.map(group => `${group.id}:${group.models.join(',')}`).join('|')}\u0000${defaultModel ?? ''}`
  useEffect(() => {
    // Nothing to resolve against yet (settings still loading): keep whatever the
    // remembered selection was instead of clearing it.
    if (modeModels.length === 0) return
    const keepsCurrent = model !== '' && modeModels.includes(model)
    const preferred = keepsCurrent
      ? model
      : defaultModel !== undefined && modeModels.includes(defaultModel) ? defaultModel : modeModels[0] ?? ''
    const selected = resolveModelChoice(modeGroups, { channelId: keepsCurrent ? modelChannelId : undefined, model: preferred }, defaultChannelId)
    setModel(selected.model)
    setModelChannelId(selected.channelId)
    setCompareModels(previous => {
      const retained = previous.filter(key => {
        const choice = modelChoiceFromKey(key)
        if (choice === undefined) return false
        return modeGroups.some(group => group.id === choice.channelId && group.models.includes(choice.model))
      })
      if (retained.length > 0) return retained
      return selected.model === '' ? [] : [modelChoiceKey(selected)]
    })
  }, [modelPreferenceKey])

  // Remember the selection for the next launch (#68). Written after the model
  // effect above has resolved the remembered choice against the live matrix, so
  // storage always holds a selection this channel configuration can honour.
  useEffect(() => {
    writeGenerationSettings(settingsStorage(), {
      size,
      quality,
      count,
      detail,
      model,
      channelId: modelChannelId,
      compareEnabled,
      compareModels,
    })
  }, [size, quality, count, detail, model, modelChannelId, compareEnabled, compareModels])

  const currentGalleryFolder = galleryFolders.find(folder => folder.id === galleryFolderFilter)
  const galleryFolderCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const { folderId = '' } of gallery) counts.set(folderId, (counts.get(folderId) ?? 0) + 1)
    return counts
  }, [gallery])
  const galleryInFolder = galleryFolderFilter === null
    ? gallery
    : gallery.filter(entry => (entry.folderId ?? '') === galleryFolderFilter)
  const filteredGallery = galleryInFolder
    .filter(entry => {
      if (galleryFilter === 'all') return true
      if (galleryFilter === 'text' || galleryFilter === 'edit') return entry.mode === galleryFilter
      return entry.model === galleryFilter
    })
    .filter(entry => galleryRatio === 'all' || normalizeSize(entry.size) === galleryRatio)
    .filter(entry => galleryTagFilter === null || (entry.tags ?? []).includes(galleryTagFilter))
    .filter(entry => galleryQuery.trim() === '' || `${entry.prompt} ${entry.model} ${(entry.tags ?? []).join(' ')}`.toLocaleLowerCase().includes(galleryQuery.trim().toLocaleLowerCase()))
    .slice()
    .sort((a, b) => gallerySort === 'newest' ? b.createdAt - a.createdAt : a.createdAt - b.createdAt)

  const galleryTagOptions = [...new Set(galleryInFolder.flatMap(entry => entry.tags ?? []))].sort((a, b) => a.localeCompare(b))
  const galleryModels = [...new Set([...imageModels, ...gallery.map(entry => entry.model)])]

  const historyGroups = useMemo(() => groupHistoryEntries(history), [history])
  const historyTaskCount = useMemo(() => historyGroups.length, [historyGroups])
  const historyKnownCategoryIds = useMemo(() => new Set(historyCategories.map(category => category.id)), [historyCategories])
  const historyUncategorizedEntries = useMemo(() => history.filter(entry =>
    entry.categoryId === undefined || !historyKnownCategoryIds.has(entry.categoryId)), [history, historyKnownCategoryIds])
  const historyUncategorizedTaskCount = useMemo(() =>
    groupHistoryEntries(historyUncategorizedEntries).length, [historyUncategorizedEntries])
  const historyCategoryChildren = useMemo(() => {
    const ids = new Set(historyCategories.map(category => category.id))
    const children = new Map<string | null, HistoryCategory[]>()
    for (const category of historyCategories) {
      const parent = category.parentId !== undefined && ids.has(category.parentId) ? category.parentId : null
      const list = children.get(parent) ?? []
      list.push(category)
      children.set(parent, list)
    }
    return children
  }, [historyCategories])
  const visibleHistoryCategories = useMemo(() => {
    const rows: Array<{ category: HistoryCategory; depth: number; hasChildren: boolean; expanded: boolean }> = []
    const seen = new Set<string>()
    const walk = (categories: HistoryCategory[], depth: number): void => {
      for (const category of categories) {
        if (seen.has(category.id)) continue
        seen.add(category.id)
        const children = historyCategoryChildren.get(category.id) ?? []
        const hasChildren = children.length > 0
        const expanded = categoryExpansion.get(category.id)
          ?? (hasChildren || expandedFolderCategories.has(category.id) || (historyHasFilters && historyCategoryFilter === null))
        rows.push({ category, depth, hasChildren, expanded })
        if (expanded) walk(children, depth + 1)
      }
    }
    walk(historyCategoryChildren.get(null) ?? [], 0)
    return rows
  }, [historyCategoryChildren, categoryExpansion, expandedFolderCategories, historyHasFilters, historyCategoryFilter])
  const historyCategoryDepth = useMemo(() => {
    const depth = new Map<string, number>()
    const seen = new Set<string>()
    const walk = (categories: HistoryCategory[], level: number): void => {
      for (const category of categories) {
        if (seen.has(category.id)) continue
        seen.add(category.id)
        depth.set(category.id, level)
        walk(historyCategoryChildren.get(category.id) ?? [], level + 1)
      }
    }
    walk(historyCategoryChildren.get(null) ?? [], 0)
    return depth
  }, [historyCategoryChildren])
  const historyCategoryCounts = useMemo(() => {
    const buckets = new Map<string, HistoryEntry[]>()
    for (const entry of history) {
      if (entry.categoryId === undefined) continue
      const bucket = buckets.get(entry.categoryId)
      if (bucket) bucket.push(entry)
      else buckets.set(entry.categoryId, [entry])
    }
    const counts = new Map<string, number>()
    for (const [id, entries] of buckets) counts.set(id, groupHistoryEntries(entries).length)
    const byDepth = [...historyCategories].sort((left, right) =>
      (historyCategoryDepth.get(right.id) ?? -1) - (historyCategoryDepth.get(left.id) ?? -1))
    for (const category of byDepth) {
      if (category.parentId === undefined || category.parentId === category.id) continue
      counts.set(category.parentId, (counts.get(category.parentId) ?? 0) + (counts.get(category.id) ?? 0))
    }
    return counts
  }, [historyCategories, historyCategoryDepth, history])
  const filteredHistory = useMemo(() => {
    const query = historyQuery.trim().toLocaleLowerCase()
    return historyGroups.flatMap(group => {
      const entries = group.entries
      const queryMatches = query === '' || entries.some(entry => {
        const models = modelsOfHistoryEntry(entry)
        return `${entry.prompt} ${entry.title ?? ''} ${models.join(' ')}`.toLocaleLowerCase().includes(query)
      })
      if (!queryMatches) return []
      const filtered = entries.filter(entry => {
        const models = modelsOfHistoryEntry(entry)
        return (historyModelFilter === 'all' || models.includes(historyModelFilter))
          && (historyRatioFilter === 'all' || normalizeSize(entry.size) === historyRatioFilter)
      })
      return filtered.length === 0 ? [] : [{
        ...group,
        entries: filtered,
        models: [...new Set(filtered.map(entry => entry.model))],
        allEntries: group.allEntries ?? group.entries,
      }]
    })
  }, [historyGroups, historyQuery, historyModelFilter, historyRatioFilter])
  // Keep the canonical key and full membership even when a filter hides the parent.
  const unfiledGroups = useMemo(() => {
    return filteredHistory.flatMap(group => {
      const entries = group.entries.filter(entry => entry.categoryId === undefined || !historyKnownCategoryIds.has(entry.categoryId))
      return entries.length === 0 ? [] : [{ ...group, entries }]
    })
  }, [filteredHistory, historyKnownCategoryIds])
  const folderSourceGroups = useMemo(() => {
    const groupsByCategory = new Map<string, HistoryGroup[]>()
    for (const group of filteredHistory) {
      const categoryId = group.entries
        .map(entry => entry.categoryId)
        .find(id => id !== undefined && historyKnownCategoryIds.has(id))
      if (categoryId === undefined) continue
      const groups = groupsByCategory.get(categoryId)
      if (groups) groups.push(group)
      else groupsByCategory.set(categoryId, [group])
    }
    return groupsByCategory
  }, [filteredHistory, historyKnownCategoryIds])
  const browsingFolders = showFolders || (historyCategoryFilter !== null && historyCategoryFilter !== HISTORY_UNCATEGORIZED)
  const revealFolders = browsingFolders || historyDraggingKey !== null
  const selectedHistoryTaskGroups = historyCategoryFilter === null && !browsingFolders
    ? filteredHistory
    : historyCategoryFilter === null || historyCategoryFilter === HISTORY_UNCATEGORIZED ? unfiledGroups : []
  const pagedHistory = selectedHistoryTaskGroups
  const historyPageCount = Math.max(1, Math.ceil(pagedHistory.length / HISTORY_PAGE_SIZE))
  const visibleHistoryPage = Math.min(historyPage, historyPageCount)
  const historyPageStart = (visibleHistoryPage - 1) * HISTORY_PAGE_SIZE
  const pageGroups = pagedHistory.slice(historyPageStart, historyPageStart + HISTORY_PAGE_SIZE)
  const outsideGroups = pageGroups
  const visibleHistoryGroups = !browsingFolders ? outsideGroups : visibleHistoryCategories.flatMap(({ category, expanded }) =>
    expanded ? folderSourceGroups.get(category.id) ?? [] : []).concat(outsideGroups)
  useEffect(() => {
    setExpandedHistoryGroups(previous => {
      const next = new Set([...previous].filter(key => historyGroups.some(group => group.key === key)))
      for (const group of historyGroups) {
        if (group.entries.length > 1 && !seededHistoryExpansion.current.has(group.key)) {
          seededHistoryExpansion.current.add(group.key)
          next.add(group.key)
        }
      }
      return next
    })
    setSelectedHistoryGroups(previous => {
      const next = new Set([...previous].filter(key => historyGroups.some(group => group.key === key)))
      return next.size === previous.size ? previous : next
    })
  }, [historyGroups])
  useEffect(() => {
    if (historyPage !== visibleHistoryPage) goToHistoryPage(visibleHistoryPage)
  }, [historyPage, visibleHistoryPage])
  useEffect(() => {
    if (historyCategoryFilter !== null && historyCategoryFilter !== HISTORY_UNCATEGORIZED && !historyCategories.some(category => category.id === historyCategoryFilter)) {
      setHistoryCategoryFilter(null)
    }
  }, [historyCategories, historyCategoryFilter])

  // Selecting a record on another page can bring the active row into view once
  // that page renders. Only page changes may move this list, so a wheel over
  // the result sheet never makes the history scrollbar drift.
  useEffect(() => {
    const list = historyListRef.current
    if (list === null) return
    const reveal = (): void => {
      const active = list.querySelector<HTMLElement>('[data-history-group][data-active]')
      if (active !== null && typeof active.scrollIntoView === 'function') {
        active.scrollIntoView({ block: 'nearest' })
      }
    }
    if (typeof requestAnimationFrame === 'function') {
      const frame = requestAnimationFrame(reveal)
      return () => cancelAnimationFrame(frame)
    }
    const timer = window.setTimeout(reveal, 0)
    return () => window.clearTimeout(timer)
  }, [visibleHistoryPage])

  const syncHistory = (entries: HistoryEntry[]): void => {
    setHistory(entries)
    setHistoryReady(true)
    setHistoryReadError(null)
    // A completed live board also needs a durable fallback when a full app
    // restart discards sessionStorage. Keep its current board in memory while
    // remembering the corresponding history identity for that mode.
    setHistoryIds(previous => {
      const next = { ...previous }
      for (const mode of ['text', 'edit'] as const) {
        const run = studioRunsRef.current[mode]
        if (run === null) continue
        const entry = entries.find(entry => entry.mode === mode && entry.comparisonId === run.id)
        if (entry === undefined) continue
        // A record the operator opened keeps the canvas while the board waits
        // in memory (#91): a background history refresh must not yank that
        // selection back to the board's own record.
        const selected = previous[mode] === null ? undefined : entries.find(item => item.id === previous[mode])
        if (selected !== undefined && selected.comparisonId !== run.id) continue
        next[mode] = entry.id
      }
      return next.text === previous.text && next.edit === previous.edit ? previous : next
    })
  }

  // Load the host-persisted history and gallery once, when the panel first
  // becomes visible. Keeping this out of boot prevents eager full-size image
  // requests while image generation is closed.
  useEffect(() => {
    if (!active || initialDataRequestedRef.current) return
    initialDataRequestedRef.current = true
    api.historyList()
      .then(syncHistory)
      .catch(caught => { setHistoryReadError(errorMessage(caught)) })
    api.galleryContents()
      .then(contents => { setGallery(contents.entries); setGalleryFolders(contents.folders) })
      .catch(() => { /* gallery unavailable — leave the list empty */ })
    api.historyCategories()
      .then(categories => { setHistoryCategories(categories) })
      .catch(caught => { setHistoryCategoryError(errorMessage(caught)) })
  }, [api, active])

  // A restart restores each tab by durable history identity. Hydrate the
  // selected tab lazily; never reuse the other tab's last visible images.
  useEffect(() => {
    if (!historyReady || !pendingHistoryRestores.current.delete(generationMode)) return
    const id = historyIds[generationMode]
    if (id === null) return
    const group = historyGroups.find(group => group.entries.some(entry => entry.id === id))
    const selected = group?.entries.find(entry => entry.id === id)
    if (group === undefined || selected === undefined) {
      setHistoryIdForMode(generationMode, null)
      return
    }
    const index = pagedHistory.findIndex(candidate => candidate.key === group.key)
    if (index >= 0) goToHistoryPage(Math.floor(index / HISTORY_PAGE_SIZE) + 1)
    if (selected.comparisonId === undefined || selected.comparisonId !== studioRunsRef.current[generationMode]?.id) {
      void viewHistoryGroup(group.key.startsWith('thread:') ? { key: selected.id, kind: 'single', entries: [selected], models: [selected.model] } : group)
    }
  }, [historyReady, historyGroups, filteredHistory, generationMode])

  // Chat toolviews publish durable refs after they finish loading. Decode the
  // refs through the same host-authorized route and make them the current
  // canvas result for the selected session.
  useEffect(() => {
    const onChatImages = (event: Event): void => {
      const detail = (event as CustomEvent<ChatImageEventDetail>).detail
      if (detail === undefined || currentSessionId === undefined || detail.sessionId !== currentSessionId) return
      const requestId = beginResultNavigation('text')
      void Promise.all(detail.refs.map(attachmentToGenerated))
        .then(next => {
          if (requestId !== historyViewRequestRef.current) return
          openTab('text')
          setImagesForMode('text', next)
          setStudioRuns(previous => ({ ...previous, text: null }))
          setComparison(null)
          setHistoryIdForMode('text', null)
          setGalleryIds(previous => ({ ...previous, text: null }))
          setError(null)
        })
        .catch(caught => { setError(errorMessage(caught)) })
    }
    document.addEventListener(CHAT_IMAGE_EVENT, onChatImages)
    return () => document.removeEventListener(CHAT_IMAGE_EVENT, onChatImages)
  }, [currentSessionId])

  // Poll only while this studio owns the column and the tab is visible; idle
  // panels keep their state without a 1.5 s host request loop in the background.
  useEffect(() => {
    if (!active) return
    const POLL_ACTIVE_MS = 1500
    const POLL_IDLE_MS = 15_000
    let disposed = false
    let refreshing = false
    let activityPending = false
    let timer = 0
    let nextDelay = POLL_IDLE_MS
    const visible = (): boolean => typeof document === 'undefined' || (document.visibilityState ?? 'visible') !== 'hidden'
    const schedule = (delay: number): void => {
      window.clearTimeout(timer)
      if (disposed || !visible()) return
      timer = window.setTimeout(refresh, delay)
    }
    const refresh = (): void => {
      if (refreshing || disposed || !visible()) return
      refreshing = true
      nextDelay = POLL_IDLE_MS
      void (async () => {
        try {
          const summaries = await api.taskList()
          if (disposed) return
          const previousTasks = tasksRef.current
          const previousById = new Map(previousTasks.map(task => [task.id, task] as const))
          // The host's poll feed is bounded. Restore current cards by id even
          // when a busy host has pushed them outside the newest 100 summaries.
          const feedIds = new Set(summaries.map(task => task.id))
          const watched = studioTaskIds(studioRunsRef.current)
          for (const id of anchorRef.current?.mainTaskIds ?? []) watched.add(id)
          const retained = await Promise.all([...watched].filter(id => !feedIds.has(id)).map(async id => {
            const held = previousById.get(id)
            if (held?.result !== undefined || lostStudioTaskIdsRef.current.has(id)) return held
            try { return await api.taskGet(id) } catch (caught) {
              if (!(caught instanceof ImageGenApiError) || caught.code !== 'not-found') return held
              lostStudioTaskIdsRef.current.add(id)
              if (held && anchorRef.current?.mainTaskIds.includes(id)) return { ...held, status: 'failed' as const, error: tt('ecommerce.anchorFailed') }
              for (const run of Object.values(studioRunsRef.current)) {
                const slot = run?.slots.find(slot => slot.taskId === id)
                if (run !== null && slot !== undefined) return { id, request: { mode: run.mode, prompt: run.prompt, model: slot.model, channelId: slot.channelId, size: 'auto', quality: 'auto', detail: '', n: 1 }, status: 'failed' as const, createdAt: 0, error: held?.error ?? tt('canvas.taskLost') }
              }
              return undefined
            }
          }))
          if (disposed) return
          for (const summary of summaries) {
            if (summary.status === 'queued' || summary.status === 'running') {
              observedTaskIdsRef.current.add(summary.id)
            }
          }
          // Hydrate only tasks created after this panel mounted, or tasks we
          // already saw running. Completed tasks from older sessions stay
          // lightweight; their images are available from history.
          const needsHydration = summaries.filter(summary => {
            const previous = previousById.get(summary.id)
            return summary.status === 'completed'
              && summary.resultAvailable
              && previous?.result === undefined
              && (submittedTaskIdsRef.current.has(summary.id)
                || observedTaskIdsRef.current.has(summary.id)
                || watched.has(summary.id)
                || summary.createdAt >= taskPollStartedAtRef.current)
          })
          const fetched = await Promise.all(needsHydration.map(async summary => {
            try {
              return await api.taskGet(summary.id)
            } catch {
              return undefined
            }
          }))
          if (disposed) return
          const fullById = new Map(
            fetched
              .filter((task): task is GenerationTask => task !== undefined)
              .map(task => [task.id, task] as const),
          )
          const pending = new Set(
            needsHydration
              .filter(summary => !fullById.has(summary.id))
              .map(summary => summary.id),
          )
          const next = summaries.flatMap(summary => {
            const full = fullById.get(summary.id)
            if (full !== undefined) return [full]
            const previous = previousById.get(summary.id)
            // Omit the task or keep its old active state when hydration fails;
            // the next poll then retries instead of settling without images.
            if (pending.has(summary.id)) return previous === undefined ? [] : [previous]
            return [mergeTaskSummary(summary, previous)]
          })
          next.push(...retained.filter((task): task is GenerationTask => task !== undefined))
          for (const task of fullById.values()) observedTaskIdsRef.current.add(task.id)
          const hydratedCompleted = next.filter(task => task.status === 'completed'
            && task.result !== undefined
            && !previousTasks.some(old => old.id === task.id && old.status === 'completed'))
          tasksRef.current = next
          // Fast polling only while work is in flight; otherwise back off so an
          // idle studio does not hit the host every 1.5 seconds.
          if (pending.size > 0 || next.some(task => task.status === 'queued' || task.status === 'running')) nextDelay = POLL_ACTIVE_MS
          // Results belong to their recorded board/canvas. Background tasks must
          // never replace the result of whichever mode happens to be visible.
          setTasks(next)
          setStudioRuns(previous => {
            let changed = false
            const updated = { ...previous }
            for (const mode of ['text', 'edit'] as const) {
              const run = previous[mode]
              if (run === null) continue
              const slots = run.slots.map(slot => {
                const task = next.find(item => item.id === slot.taskId)
                if (task === undefined || (task.status === slot.status && task.error === slot.error)) return slot
                changed = true
                return { ...slot, status: task.status, error: task.error }
              })
              updated[mode] = { ...run, slots }
            }
            return changed ? updated : previous
          })
          if (hydratedCompleted.length > 0) {
            void api.historyList().then(entries => {
              if (!disposed) syncHistory(entries)
            }).catch(() => {})
          }
        } catch {
          // A transient host error must not stop the polling loop.
        } finally {
          refreshing = false
          schedule(activityPending ? 50 : nextDelay)
          activityPending = false
        }
      })()
    }
    const onVisibility = (): void => {
      window.clearTimeout(timer)
      if (document.visibilityState === 'visible') refresh()
    }
    const onTaskActivity = (): void => {
      // Let callers record submitted IDs before hydrating fast completions.
      // Coalesce bursts without losing activity during an in-flight request.
      if (refreshing) activityPending = true
      else schedule(50)
    }
    document.addEventListener('visibilitychange', onVisibility)
    document.addEventListener(TASK_ACTIVITY_EVENT, onTaskActivity)
    refresh()
    return () => {
      disposed = true
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibility)
      document.removeEventListener(TASK_ACTIVITY_EVENT, onTaskActivity)
    }
  }, [api, comparison, active])

  // Release checks are host-mediated and intentionally best-effort: a GitHub
  // outage must never make the image-generation studio unavailable. The host
  // caches successful checks, while this timer/focus path picks up new Releases.
  useEffect(() => {
    let disposed = false
    let checking = false
    const check = (): void => {
      if (checking) return
      checking = true
      api.updateCheck()
        .then(info => {
          if (!disposed) {
            setUpdate(info.updateAvailable ? info : null)
            if (!info.updateAvailable) setUpdateOpen(false)
          }
        })
        .catch(() => { /* update discovery is optional */ })
        .finally(() => { checking = false })
    }
    check()
    const timer = window.setInterval(check, UPDATE_CHECK_INTERVAL_MS)
    const onVisibility = (): void => { if (document.visibilityState === 'visible') check() }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      disposed = true
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [api])

  useEffect(() => {
    if (!updateOpen) return
    const close = (event: PointerEvent): void => {
      const target = event.target
      if (target instanceof Node && updateAreaRef.current?.contains(target) === true) return
      setUpdateOpen(false)
    }
    window.addEventListener('pointerdown', close, true)
    return () => window.removeEventListener('pointerdown', close, true)
  }, [updateOpen])

  const applyUpdate = async (): Promise<void> => {
    if (update === null || updating) return
    setUpdating(true)
    setUpdateMessage(null)
    setUpdateResult(null)
    try {
      const result = await api.updateApply(update.latestVersion)
      setUpdateMessage(tt('update.success', { version: result.updatedVersion }))
      setUpdateResult('success')
    } catch (caught) {
      setUpdateMessage(`${tt('update.failed')}\n${errorMessage(caught)}`)
      setUpdateResult('failed')
    } finally {
      setUpdating(false)
    }
  }

  const openSettingsGuide = (kind: 'generation' | 'enhancement' | 'disabled'): void => {
    setConfigGuide(kind)
    openImageGenConfig()
  }

  const reverseReferencePrompt = (image: EditReference): void => {
    try {
      setWorkspace('reverse')
      setReverseTarget({ id: newComparisonId(), file: dataUrlToFile(image.dataUrl, image.name), reference: true })
      setError(null)
    } catch (caught) { setError(errorMessage(caught)) }
  }


  const enhanceCurrentPrompt = async (): Promise<void> => {
    if (prompt.trim() === '' || enhancing) return
    if (!promptReady) {
      openSettingsGuide('enhancement')
      return
    }
    setEnhancing(true)
    setError(null)
    try {
      setPrompt(await api.enhancePrompt(prompt))
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setEnhancing(false)
    }
  }

  /** AI 帮写:整理/补全电商参数信息(提示词),走提示词增强通道。 */
  const ecommerceEnhanceInfo = async (): Promise<void> => {
    if (ecommerceEnhancing) return
    if (!promptReady) {
      openSettingsGuide('enhancement')
      return
    }
    setEcommerceEnhancing(true)
    setError(null)
    try {
      const instruction = [
        '你是电商图文策划。请把下面的商品信息整理成一段可直接用于 AI 生图提示词的中文参数描述(120 字以内),',
        '涵盖商品主体、规格材质、核心卖点与必须保留的特征;信息缺失处按商品类目合理补全,不要解释,只输出整理结果。',
        `商品名称:${ecommerce.productName.trim() || '未提供'}`,
        `商品类目:${ecommerce.category}`,
        `商品平台:${ecommerce.platform}`,
        `已有信息:${ecommerce.promptInfo.trim() !== '' ? ecommerce.promptInfo : '无,请根据商品名称与类目合理补全'}`,
      ].join('\n')
      const result = await api.enhancePrompt(instruction)
      setEcommerce(previous => ({ ...previous, promptInfo: result }))
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setEcommerceEnhancing(false)
    }
  }

  /** Polish one pre-generation ecommerce prompt through the chat model. */
  const polishEcommercePrompt = async (slot: ProductSetSlot, index: number, key: string): Promise<void> => {
    if (ecommercePolishingKey !== null) return
    if (!promptReady) {
      openSettingsGuide('enhancement')
      return
    }
    const source = ecommerce.promptOverrides?.[key]?.trim() || ecommerceSlotPrompt(ecommerce, slot, index)
    setEcommercePolishingKey(key)
    setError(null)
    try {
      const polished = await api.polishPrompt(source)
      setEcommerce(previous => ({
        ...previous,
        promptOverrides: { ...previous.promptOverrides, [key]: polished },
      }))
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setEcommercePolishingKey(null)
    }
  }

  const referenceLimitForChoice = (choice: ModelPickerValue): number => editReferenceLimit(choice.model,
    config?.channels?.find(channel => channel.id === choice.channelId)
      ?? { apiUrl: config?.apiUrl ?? '', apiUrlFull: false, models: [] },
  )

  /** Read uploaded product assets into session-only data-URL chips. Product
   *  refs cap at MAX_ECOMMERCE_ASSETS; the style group holds a single image
   *  that gets replaced on re-upload. */
  const acceptEcommerceFiles = (files: FileList | undefined, role: 'product' | 'style' = 'product'): void => {
    if (files === undefined) return
    const incoming = Array.from(files).filter(file => file.type.startsWith('image/') && file.size <= REF_IMAGE_MAX_BYTES)
    if (incoming.length === 0) {
      setError(tt('edit.uploadHint'))
      return
    }
    for (const file of incoming) {
      const reader = new FileReader()
      reader.onload = () => {
        if (typeof reader.result !== 'string') return
        const dataUrl = reader.result
        setEcommerceAssets(previous => {
          if (role === 'style') {
            const styleAsset = { id: newComparisonId(), dataUrl, name: file.name, role: 'style' as const }
            return [...previous.filter(item => item.role !== 'style'), styleAsset]
          }
          if (previous.filter(item => item.role !== 'style').length >= MAX_ECOMMERCE_ASSETS) {
            setError(tt('ecommerce.assetsFull'))
            return previous
          }
          return [...previous, { id: newComparisonId(), dataUrl, name: file.name, role: 'product' }]
        })
      }
      reader.onerror = () => { setError(tt('edit.uploadHint')) }
      reader.readAsDataURL(file)
    }
  }

  /** Run one generation. */
  const handleGenerate = async (): Promise<void> => {
    if (submitting || (tab === 'edit' && editReferences.reading)) return
    if (!enabled) {
      openSettingsGuide('disabled')
      return
    }
    const selectedChoice = resolveModelChoice(modeGroups, { channelId: modelChannelId, model }, defaultChannelId)
    if (!channelReady(selectedChoice.channelId)) {
      openSettingsGuide('generation')
      return
    }
    const promptText = prompt.trim()
    if (promptText === '') {
      setError(tt('prompt.required'))
      return
    }
    if (tab === 'edit' && editReferences.images.length === 0) {
      setError(tt('edit.required'))
      return
    }
    const targetCategory = selectedHistoryCategory !== null && selectedHistoryCategory !== HISTORY_UNCATEGORIZED && historyKnownCategoryIds.has(selectedHistoryCategory)
      ? selectedHistoryCategory : undefined
    const refName = sanitizeRefName(editReferences.images.map(image => image.name).join('、'))
    const baseRequest: Omit<GenerateRequest, 'model' | 'channelId'> = {
      mode: tab === 'edit' ? 'edit' : 'text',
      ...targetCategory === undefined ? {} : { categoryId: targetCategory },
      prompt: promptText,
      size: activeSizes.some(option => option === size) ? size : 'auto',
      quality: activeQuality,
      n: count,
      detail,
      ...(tab === 'edit' && editMask !== undefined ? { mask: editMask } : {}),
      ...(tab === 'edit' && editReferences.images.length > 0 ? {
        image: editReferences.images[0]!.dataUrl,
        parentId: editReferences.images[0]!.parentId,
        parentImageIndex: editReferences.images[0]!.parentImageIndex,
        ...(editReferences.images.length > 1 ? { images: editReferences.images.slice(1).map(image => image.dataUrl) } : {}),
        ...refName === undefined ? {} : { refName },
      } : {}),
    }
    setError(null)
    setSubmitting(true)
    try {
      const targetChoices = (compareEnabled ? orderedStudioChoices(modeGroups, compareModels, compareKey) : [selectedChoice])
        .filter(choice => modeGroups.some(group => group.id === choice.channelId && group.models.includes(choice.model)))
      if (targetChoices.length === 0) {
        setError(tt('compare.selectRequired'))
        return
      }
      if (!targetChoices.every(choice => channelReady(choice.channelId))) {
        openSettingsGuide('generation')
        return
      }
      const referenceLimit = Math.min(...targetChoices.map(referenceLimitForChoice))
      if (tab === 'edit' && editReferences.images.length > referenceLimit) {
        setError(tt('edit.modelLimit', { count: referenceLimit }))
        return
      }
      if (tab === 'edit' && !editReferences.confirmSubmission()) return
      const comparisonId = newComparisonId()
      if (targetCategory === undefined && historyCategoryFilter !== null) selectHistoryOverview(null)
      const comparisonFields = { comparisonId, comparisonModels: targetChoices.map(choice => choice.model) }
      const viewRequestId = beginResultNavigation(baseRequest.mode)
      pendingHistoryRestores.current.delete(baseRequest.mode)
      setHistoryIdForMode(baseRequest.mode, null)
      setGalleryIds(previous => ({ ...previous, [baseRequest.mode]: null }))
      const submitted = await submitGroup(targetChoices.map(choice => ({
        ...baseRequest,
        model: choice.model,
        ...choice.channelId === '' ? {} : { channelId: choice.channelId },
        ...comparisonFields,
      })), request => api.taskSubmit(request))
      if (submitted.length === 0) return
      if (targetCategory !== undefined) setCategoryExpansion(previous => new Map(previous).set(targetCategory, true))
      if (viewRequestId === historyViewRequestRef.current) {
        goToHistoryPage(1)
        setComparison(null)
        setStudioRuns(previous => ({ ...previous, [baseRequest.mode]: newStudioRun(comparisonId, baseRequest.mode, promptText, submitted) }))
      }
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setSubmitting(false)
    }
  }

  const retryStudioSlot = async (run: StudioRun, slot: StudioSlot): Promise<void> => {
    if (studioBusy) return
    setStudioBusy(true)
    setError(null)
    try {
      const original = await api.taskGet(slot.taskId)
      const task = await api.taskSubmit(studioRetryRequest(original.request))
      submittedTaskIdsRef.current.add(task.id)
      setTasks(previous => [task, ...previous])
      setStudioRuns(previous => ({ ...previous, [run.mode]: previous[run.mode]?.id === run.id ? replaceStudioSlot(previous[run.mode]!, slot.id, task) : previous[run.mode] }))
    } catch (caught) { setError(caught instanceof ImageGenApiError && caught.code === 'not-found' ? tt('canvas.taskLost') : errorMessage(caught)) } finally { setStudioBusy(false) }
  }

  const appendStudioModel = async (run: StudioRun, choice: ModelPickerValue): Promise<void> => {
    if (studioBusy || run.slots.length >= 80) return
    setStudioBusy(true)
    setError(null)
    try {
      if (!channelReady(choice.channelId)) { openSettingsGuide('generation'); return }
      const original = await api.taskGet(run.sourceTaskId)
      const request: GenerateRequest = { ...original.request, model: choice.model, channelId: choice.channelId, comparisonId: run.id }
      delete request.upstream
      delete request.channel
      const references = [request.image, ...(request.images ?? [])].filter(Boolean).length
      if (references > referenceLimitForChoice(choice)) throw new Error(tt('edit.modelLimit', { count: referenceLimitForChoice(choice) }))
      const task = await api.taskSubmit(request)
      submittedTaskIdsRef.current.add(task.id)
      setTasks(previous => [task, ...previous])
      setStudioRuns(previous => ({ ...previous, [run.mode]: previous[run.mode]?.id === run.id ? { ...previous[run.mode]!, slots: [...previous[run.mode]!.slots, ...slotsForTask(task)] } : previous[run.mode] }))
    } catch (caught) { setError(caught instanceof ImageGenApiError && caught.code === 'not-found' ? tt('canvas.taskLost') : errorMessage(caught)) } finally { setStudioBusy(false) }
  }

  const handleEcommerceGenerate = async (): Promise<void> => {
    if (ecommerceGenerateDisabled) return
    const selectedChoice = resolveModelChoice(modeGroups, { channelId: modelChannelId, model }, defaultChannelId)
    if (!enabled || !channelReady(selectedChoice.channelId)) { openSettingsGuide('generation'); return }
    const projectId = ecommerce.projectId || newComparisonId()
    const buildRequest = (slot: ProductSetSlot, index: number): GenerateRequest => {
      // Each slot picks one reference by asset role; a slot without a matching
      // asset (or 'none') falls back to text-to-image.
      const refRole = slot.refRole ?? 'product'
      const asset = refRole === 'none' ? undefined : ecommerceAssets.find(item => item.role === refRole)
      return {
        mode: asset !== undefined ? 'edit' as const : 'text' as const,
        model: selectedChoice.model,
        prompt: ecommerceSlotPrompt(ecommerce, slot, index),
        size: ecommerce.size,
        quality: activeQuality,
        n: 1,
        detail,
        ...(selectedChoice.channelId === '' ? {} : { channelId: selectedChoice.channelId }),
        ...(asset !== undefined ? { image: asset.dataUrl, refName: asset.name } : {}),
        workflow: 'ecommerce' as const,
        projectId,
        projectName: ecommerce.productName.trim(),
        slotKey: `${slot.key}-${index + 1}`,
        slotLabel: slot.label,
      }
    }
    // Anchor chain: with a main-image slot enabled, only the main image is
    // submitted now; the remaining slots follow once it completes (see the
    // anchor effect) so the whole set shares one product. Without a main
    // slot, every slot submits immediately with its own reference.
    const mainSlots = ecommerceSlots.filter(slot => slot.key === 'main')
    const otherSlots = ecommerceSlots.filter(slot => slot.key !== 'main')
    const anchorChain = mainSlots.length > 0 && otherSlots.length > 0
    const leadSlots = anchorChain ? mainSlots : ecommerceSlots
    const requests = leadSlots.flatMap(slot => Array.from({ length: slot.count }, (_, index) => buildRequest(slot, index)))
    const remaining = anchorChain
      ? otherSlots.flatMap(slot => Array.from({ length: slot.count }, (_, index) => {
        const { image: _image, refName: _refName, ...rest } = buildRequest(slot, index)
        return rest
      }))
      : []
    setEcommerceGenerating(true); setSubmitting(true); setError(null); setEcommerceProjectId(projectId); setEcommerceRestored(null); setEcommerceAnchor(null)
    try {
      const submitted = await submitGroup(requests, request => api.taskSubmit(request))
      if (submitted.length === 0) return
      setEcommercePreview(false)
      if (anchorChain) setEcommerceAnchor({ projectId, mainTaskIds: submitted.map(task => task.id), remaining })
    } catch (caught) { setError(errorMessage(caught)) } finally { setSubmitting(false); setEcommerceGenerating(false) }
  }

  /** Start over with a fresh product draft (the old results stay in history). */
  const newEcommerceProduct = (): void => {
    setEcommerce(defaultEcommerceDraft())
    setEcommercePreview(false)
    setEcommerceProjectId(null)
    setEcommerceRestored(null)
    setEcommerceAnchor(null)
    setEcommerceAssets([])
    editReferences.clear()
    setError(null)
  }

  /** Re-run every image of one slot with its original request. */
  const regenerateEcommerceSlot = async (label: string): Promise<void> => {
    if (ecommerceGenerating || ecommerceAnchor !== null) return
    const group = regenerationTargets(ecommerceMergedItems, label)
    if (group.length === 0 || group.some(item => item.status === 'queued' || item.status === 'running')) return
    setEcommerceGenerating(true)
    setError(null)
    try {
      await submitGroup(group, item => item.taskId === undefined
        ? api.taskSubmit({ ...item.source })
        : api.taskRetry(item.taskId))
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setEcommerceGenerating(false)
    }
  }

  /** Restore product-set results and their persisted edit inputs. */
  const viewEcommerceProject = async (group: HistoryGroup, requestId: number): Promise<void> => {
    const entry = group.entries[0]
    if (entry === undefined || entry.projectId === undefined) return
    try {
      const items: EcommerceResultItem[] = await Promise.all(group.entries.map(async item => {
        const refs = await historyImagesToGenerated(item.refs ?? [])
        return {
        id: item.id,
        label: item.slotLabel ?? '',
        slotKey: item.slotKey ?? '',
        status: 'completed' as const,
        model: item.model,
        prompt: item.prompt,
        images: await historyImagesToGenerated(item.images),
        source: {
          mode: item.mode,
          ...(refs.length ? { image: srcOf(refs[0]!), images: refs.slice(1).map(srcOf) } : {}),
          model: item.model,
          prompt: item.prompt,
          size: item.size,
          quality: item.quality,
          detail: item.detail,
          n: 1,
          ...item.channelId !== undefined ? { channelId: item.channelId } : {},
          workflow: 'ecommerce' as const,
          projectId: entry.projectId!,
          projectName: entry.projectName ?? '',
          slotKey: item.slotKey ?? '',
          slotLabel: item.slotLabel ?? '',
        },
      }}))
      if (requestId !== historyViewRequestRef.current) return
      setWorkspace('ecommerce')
      setEcommerceRestored({ projectId: entry.projectId, projectName: entry.projectName ?? '', items })
      setEcommerceProjectId(entry.projectId)
      setEcommercePreview(false)
      setError(null)
      setViewingHistoryId(entry.id)
      setGalleryViewingId(null)
    } catch (caught) {
      if (requestId === historyViewRequestRef.current) setError(errorMessage(caught))
    }
  }

  /** Download a JSON manifest describing the whole product set (prompts,
   *  slots and task outcomes) so results stay reproducible outside the panel. */
  const exportEcommerceManifest = (): void => {
    const manifest = {
      project: {
        id: ecommerceProjectId,
        name: ecommerce.projectName || ecommerce.productName,
        productName: ecommerce.productName,
        category: ecommerce.category,
        platform: ecommerce.platform,
        language: ecommerce.language,
        size: ecommerce.size,
        promptInfo: ecommerce.promptInfo,
      },
      generatedAt: new Date().toISOString(),
      images: ecommerceMergedItems.map(item => ({
        slotKey: item.slotKey,
        slotLabel: item.label,
        status: item.status,
        model: item.model,
        prompt: item.prompt,
        error: item.error,
      })),
    }
    const blob = new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `dsh-product-set-${(ecommerce.projectName || ecommerce.productName || 'set').replace(/[^\w-]+/g, '-')}.json`
    anchor.click()
    URL.revokeObjectURL(url)
  }

  const openPreview = (previewImages: GeneratedImage[], index: number, originalPrompt = ''): void => {
    // Freeze the original source of each image; the sidebar selection can
    // change underneath an open preview, and comparison groups may hold
    // images from multiple saved records.
    const originalPrompts = previewImages.map(image => image.historyId === undefined
      ? originalPrompt : history.find(entry => entry.id === image.historyId)?.prompt ?? originalPrompt)
    setPreview({ images: previewImages, index, originalPrompts })
    setPreviewScale(1)
    resetPromptCopy()
  }

  const closePreview = (): void => {
    setPreview(null)
    setPreviewScale(1)
    resetPromptCopy()
    previewPan.current = null
    setPreviewPanning(false)
  }

  /** Step the preview by ±1, wrapping around. */
  const stepPreview = (delta: number): void => {
    setPreviewScale(1)
    resetPromptCopy()
    setPreview(current => {
      if (current === null) return null
      const total = current.images.length
      return { ...current, index: (current.index + delta + total) % total }
    })
  }

  // Keyboard navigation for the preview overlay.
  useEffect(() => {
    if (preview === null) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') closePreview()
      else if (event.key === 'ArrowLeft') stepPreview(-1)
      else if (event.key === 'ArrowRight') stepPreview(1)
      else if (event.key === '+' || event.key === '=') setPreviewScale(current => clampPreviewScale(current + PREVIEW_SCALE_STEP))
      else if (event.key === '-') setPreviewScale(current => clampPreviewScale(current - PREVIEW_SCALE_STEP))
      else if (event.key === '0') setPreviewScale(1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [preview])

  /**
   * Drag to pan the zoomed preview (#97).
   *
   * Zoom used to be the only control, so inspecting a 4K render meant fighting
   * the browser's scrollbar. The stage really scrolls, so a pointer drag moves
   * its scroll offsets; while the image still fits there is nothing to pan and
   * the drag is ignored, which keeps plain clicks working.
   */
  const startPreviewPan = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    const stage = previewStage.current
    if (stage === null) return
    if (stage.scrollWidth <= stage.clientWidth && stage.scrollHeight <= stage.clientHeight) return
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* capture is a nicety, the drag still works inside the stage */ }
    previewPan.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, left: stage.scrollLeft, top: stage.scrollTop }
    setPreviewPanning(true)
  }
  const movePreviewPan = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const pan = previewPan.current
    const stage = previewStage.current
    if (pan === null || stage === null || pan.pointerId !== event.pointerId) return
    stage.scrollLeft = pan.left - (event.clientX - pan.x)
    stage.scrollTop = pan.top - (event.clientY - pan.y)
  }
  const endPreviewPan = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const pan = previewPan.current
    if (pan === null || pan.pointerId !== event.pointerId) return
    previewPan.current = null
    setPreviewPanning(false)
    try { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId) } catch { /* already released */ }
  }

  // A scaled image owns real scrollable space, rather than being visually
  // transformed and clipped. Recenter the viewport after every zoom or slide.
  useEffect(() => {
    if (preview === null) return
    const frame = window.requestAnimationFrame(() => {
      const stage = previewStage.current
      if (stage === null) return
      stage.scrollLeft = Math.max(0, (stage.scrollWidth - stage.clientWidth) / 2)
      stage.scrollTop = Math.max(0, (stage.scrollHeight - stage.clientHeight) / 2)
    })
    return () => window.cancelAnimationFrame(frame)
  }, [preview, previewScale])

  const loadHistoryGroup = async (group: HistoryGroup): Promise<GeneratedImage[]> => {
    const loaded = await Promise.all(group.entries.map(async entry => (await historyImagesToGenerated(entry.images)).map((image, index) => ({ ...image, historyId: entry.id, historyImageIndex: index, model: image.model ?? entry.model, channel: image.channel ?? entry.channel, channelId: image.channelId ?? entry.channelId }))))
    return loaded.flat()
  }

  /**
   * Adopt one history record's prompt and parameters (#68).
   *
   * Picking a history slot used to swap only the images, so reproducing a run
   * meant copying the prompt and re-picking model, size, quality, count and
   * detail by hand — the highlight made the slot look "selected" without
   * actually loading anything. Restoring the record makes 开始生成 reproduce it.
   */
  const applyHistorySettings = (group: HistoryGroup): void => {
    const entry = group.entries[0]
    if (entry === undefined) return
    const targetTab: PanelTab = entry.mode === 'edit' ? 'edit' : 'text'
    // Resolve against the matrix the target tab will actually offer, otherwise
    // an edit-mode record could restore a text-only model for one render.
    const targetGroups = targetTab === 'edit' ? editModelGroups : modelGroups
    const restored = resolveModelChoice(targetGroups, { channelId: entry.channelId ?? '', model: entry.model }, defaultChannelId)
    setPrompt(entry.prompt)
    setSize(normalizeSize(entry.size))
    setQuality(normalizeQuality(entry.quality))
    setCount(normalizeCount(entry.n))
    setDetail(normalizeDetail(entry.detail))
    setModel(restored.model)
    setModelChannelId(restored.channelId)
    // A comparison run carries every model it submitted: restore the whole set
    // so one click reproduces the comparison instead of a single image.
    const recordedChoices = (group.key.startsWith('thread:') ? [entry] : group.entries).map(record => resolveModelChoice(targetGroups, { channelId: record.channelId ?? '', model: record.model }, defaultChannelId))
    const comparisonKeys = [...new Set(recordedChoices.map(modelChoiceKey))]
    setCompareEnabled(comparisonKeys.length > 1)
    setCompareModels(comparisonKeys.length > 1
      ? comparisonKeys
      : restored.model === '' ? [] : [modelChoiceKey(restored)])
    openTab(targetTab)
  }

  /** Whether one run still holds a hydrated result its own record can redraw. */
  const runHasResults = (run: StudioRun): boolean =>
    tasks.some(task => task.result !== undefined && run.slots.some(slot => slot.taskId === task.id))

  /** View every model result from one comparison as one canvas result set. */
  const viewHistoryGroup = async (group: HistoryGroup): Promise<void> => {
    const entry = group.entries[0]
    if (entry === undefined) return
    const groupIndex = pagedHistory.findIndex(candidate => candidate.key === group.key)
    if (groupIndex >= 0) goToHistoryPage(Math.floor(groupIndex / HISTORY_PAGE_SIZE) + 1)
    const requestId = beginResultNavigation(entry.mode)
    pendingHistoryRestores.current.delete(entry.mode)
    // Product sets rebuild their grouped results canvas instead of the
    // generic image workspace.
    if (entry.workflow === 'ecommerce' && entry.projectId !== undefined) {
      await viewEcommerceProject(group, requestId)
      return
    }
    const liveRun = studioRunsRef.current[entry.mode]
    const belongsToLiveRun = liveRun !== null && entry.comparisonId === liveRun.id
    // #91: the record a live board was submitted from opens that board again,
    // not the generic history grid. Browsing elsewhere keeps the board in
    // memory, so coming back restores its cards and their actions.
    const restoresBoard = liveRun !== null && belongsToLiveRun && runHasResults(liveRun)
    // History is also the bridge out of the gallery: show the image workspace
    // immediately, then hydrate the selected result into its canvas. The
    // record's prompt and parameters come back with it (#68).
    applyHistorySettings(group)
    editReferences.clear()
    setHistoryIdForMode(entry.mode, entry.id)
    setGalleryIds(previous => ({ ...previous, [entry.mode]: null }))
    setComparison(null)
    setModeErrors(previous => ({ ...previous, [entry.mode]: null }))
    if (belongsToLiveRun && !restoresBoard) {
      // The record survived but the board's tasks did not: dropping the board
      // is the only way to let the history grid own the canvas again.
      setStudioRuns(previous => ({ ...previous, [entry.mode]: null }))
    }
    if (!restoresBoard) {
      setHistoryLoadingMode(entry.mode)
      // Hide the canvas being replaced before fetching. A highlighted history
      // row must never label an unrelated live or previously loaded result.
      setImagesForMode(entry.mode, [])
    }
    try {
      const refs = entry.refs?.length ? entry.refs : entry.parentId
        ? history.find(item => item.id === entry.parentId)?.images.slice(entry.parentImageIndex ?? 0, (entry.parentImageIndex ?? 0) + 1) ?? [] : []
      const [restoredImages, restoredRefs] = await Promise.all([
        restoresBoard ? Promise.resolve<GeneratedImage[]>([]) : loadHistoryGroup(group),
        historyImagesToGenerated(refs).catch(() => []),
      ])
      if (requestId !== historyViewRequestRef.current) return
      if (entry.mode === 'edit') {
        editReferences.restore(restoredRefs.map((image, index) => ({
          dataUrl: srcOf(image), name: refNameForIndex(entry.refName, index), bytes: imageByteLength(image.b64),
          ...(index === 0 ? { parentId: entry.parentId, parentImageIndex: entry.parentImageIndex } : {}),
        })))
        if (restoredRefs.length === 0) setModeErrors(previous => ({ ...previous, edit: tt('iteration.missing') }))
      }
      if (!restoresBoard) setImagesForMode(entry.mode, restoredImages)
    } catch (caught) {
      if (requestId === historyViewRequestRef.current && !restoresBoard) setModeErrors(previous => ({ ...previous, [entry.mode]: errorMessage(caught) }))
    } finally {
      if (requestId === historyViewRequestRef.current && !restoresBoard) setHistoryLoadingMode(null)
    }
  }

  const continueEditing = (image: GeneratedImage, source?: GenerateRequest | HistoryEntry): void => {
    // Validate before changing boards or overwriting the current prompt/preview.
    if (!editReferences.replace({ dataUrl: srcOf(image), name: 'iteration.png', bytes: imageByteLength(image.b64),
      parentId: image.historyId, parentImageIndex: image.historyImageIndex ?? 0 })) return
    const entry = image.historyId ? history.find(item => item.id === image.historyId) : undefined
    const settings = entry ?? source
    if (settings) applyHistorySettings({ key: settings.model, kind: 'single', entries: [settings as HistoryEntry], models: [settings.model] })
    beginResultNavigation('edit')
    pendingHistoryRestores.current.delete('edit')
    setHistoryIdForMode('edit', null)
    setGalleryIds(previous => ({ ...previous, edit: null }))
    setStudioRuns(previous => ({ ...previous, edit: null }))
    setImagesForMode('edit', [image])
    setModeErrors(previous => ({ ...previous, edit: null }))
    setCompareEnabled(false)
    setPrompt('')
    openTab('edit')
  }

  const categoryFailure = (caught: unknown): void => {
    setHistoryCategoryError(tt('history.categoryFailed', { error: errorMessage(caught) }))
  }

  const selectHistoryOverview = (id: null | typeof HISTORY_UNCATEGORIZED): void => {
    setShowFolders(false)
    setCategoryExpansion(new Map(historyCategories.map(category => [category.id, false])))
    setExpandedFolderCategories(new Set())
    selectHistoryCategory(id)
  }

  const revealHistoryMatches = (): void => {
    if (historySelectionCleared) selectHistoryCategory(null)
    if (selectedHistoryCategory === null) {
      setCategoryExpansion(new Map())
      setExpandedFolderCategories(new Set())
    }
    goToHistoryPage(1)
  }

  const selectHistoryCategory = (id: string | null): void => {
    setHistorySelectionCleared(false)
    setHistoryCategoryFilter(id)
    goToHistoryPage(1)
  }

  const submitHistoryCategoryDraft = async (name: string): Promise<void> => {
    const clean = name.trim()
    if (clean === '' || historyCategoryBusy) return
    setHistoryCategoryBusy(true)
    setHistoryCategoryError(null)
    try {
      const result = await api.historyCreateCategory(clean)
      setHistoryCategories(result.categories)
      setHistoryCategoryDraft(null)
    } catch (caught) {
      categoryFailure(caught)
    } finally {
      setHistoryCategoryBusy(false)
    }
  }

  const submitHistoryCategoryRename = async (id: string): Promise<void> => {
    const edit = historyCategoryEditRef.current
    if (edit === null || edit.id !== id || historyCategoryRenamePending.current) return
    const clean = edit.name.trim()
    if (clean === '' || clean === historyCategories.find(category => category.id === id)?.name) {
      historyCategoryEditRef.current = null
      setHistoryCategoryEditingId(null)
      setHistoryCategoryEditName('')
      return
    }
    historyCategoryRenamePending.current = true
    setHistoryCategoryBusy(true)
    setHistoryCategoryError(null)
    try {
      const categories = await api.historyRenameCategory(id, clean)
      if (historyCategoryEditRef.current !== edit) return
      setHistoryCategories(categories)
      historyCategoryEditRef.current = null
      setHistoryCategoryEditingId(null)
      setHistoryCategoryEditName('')
    } catch (caught) {
      if (historyCategoryEditRef.current === edit) categoryFailure(caught)
    } finally {
      historyCategoryRenamePending.current = false
      setHistoryCategoryBusy(false)
    }
  }

  const startHistoryCategoryRename = (category: HistoryCategory): void => {
    if (historyCategoryBusy || historyCategoryRenamePending.current || historyTitleEditRef.current !== null || historyTitleRenamePending.current) return
    historyCategoryEditRef.current = { id: category.id, name: category.name }
    setHistoryCategoryEditingId(category.id)
    setHistoryCategoryEditName(category.name)
    setHistoryCategoryDraft(null)
  }

  const cancelHistoryCategoryRename = (): void => {
    historyCategoryEditRef.current = null
    setHistoryCategoryEditingId(null)
    setHistoryCategoryEditName('')
  }

  const startHistoryTitleRename = (group: HistoryGroup): void => {
    if (historyCategoryBusy || historyCategoryEditRef.current !== null || historyCategoryRenamePending.current || historyTitleRenamePending.current) return
    const entry = group.entries[0]
    const title = entry?.title?.trim() || entry?.prompt || ''
    historyTitleEditRef.current = { key: group.key, ids: allGroupEntries(group).map(item => item.id), name: title }
    setHistoryTitleEditingKey(group.key)
    setHistoryTitleEditName(title)
    setHistoryTitleError(null)
    cancelHistoryCategoryRename()
    setHistoryCategoryEditingId(null)
    setHistoryCategoryDraft(null)
  }

  const submitHistoryTitleRename = async (group: HistoryGroup): Promise<void> => {
    const edit = historyTitleEditRef.current
    if (edit === null || edit.key !== group.key || historyTitleRenamePending.current) return
    const clean = edit.name.trim()
    historyTitleRenamePending.current = true
    setHistoryCategoryBusy(true)
    setHistoryTitleError(null)
    try {
      const entries = await api.historyRenameTitle(edit.ids, clean)
      if (historyTitleEditRef.current !== edit) return
      const titles = new Map(entries.map(entry => [entry.id, entry.title]))
      setHistory(previous => previous.map(entry => {
        if (!titles.has(entry.id)) return entry
        const title = titles.get(entry.id)
        if (entry.title === title) return entry
        const { title: _previousTitle, ...rest } = entry
        return title === undefined ? rest : { ...rest, title }
      }))
      cancelHistoryTitleRename()
    } catch (caught) {
      if (historyTitleEditRef.current === edit) {
        setHistoryTitleError(tt('history.titleFailed', { error: errorMessage(caught) }))
        void api.historyList()
          .then(setHistory)
          .catch(() => { /* keep the current history */ })
      }
    } finally {
      historyTitleRenamePending.current = false
      setHistoryCategoryBusy(false)
    }
  }

  const cancelHistoryTitleRename = (): void => {
    historyTitleEditRef.current = null
    setHistoryTitleEditingKey(null)
    setHistoryTitleEditName('')
  }

  /** A click on empty sidebar space clears the folder filter for the next run. */
  const handleHistoryBlankClick = (event: ReactMouseEvent<HTMLElement>): void => {
    if (selectedHistoryCategory === null || !(event.target instanceof Element)) return
    if (event.target.closest('button, a, input, select, textarea, form, [draggable="true"], [role="menu"], [role="alertdialog"]')) return
    setHistorySelectionCleared(true)
  }

  const handleHistoryCategoryKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.key !== 'F2' || event.altKey || event.ctrlKey || event.metaKey) return
    const target = event.target as HTMLElement | null
    if (target !== null && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
    const active = document.activeElement as HTMLElement | null
    const item = active?.closest<HTMLElement>('[data-history-entry-ids]') ?? target?.closest<HTMLElement>('[data-history-entry-ids]')
    if (item !== null && item !== undefined) {
      const ids = (item.getAttribute('data-history-entry-ids') ?? '').split(',').filter(id => id !== '')
      const group = historyGroups.find(candidate => candidate.entries.some(entry => ids.includes(entry.id)))
      if (group !== undefined) {
        event.preventDefault()
        event.stopPropagation()
        startHistoryTitleRename(group)
        return
      }
    }
    const categoryPick = active?.closest<HTMLElement>('[data-history-category]') ?? target?.closest<HTMLElement>('[data-history-category]')
    const category = categoryPick === null || categoryPick === undefined
      ? undefined
      : historyCategories.find(item => item.id === categoryPick.getAttribute('data-history-category'))
    if (category === undefined) return
    event.preventDefault()
    event.stopPropagation()
    startHistoryCategoryRename(category)
  }

  const removeHistoryCategory = async (category: HistoryCategory): Promise<void> => {
    if (historyCategoryBusy || historyCategoryEditRef.current !== null || historyCategoryRenamePending.current || historyTitleEditRef.current !== null || historyTitleRenamePending.current) return
    cancelHistoryCategoryRename()
    cancelHistoryTitleRename()
    setHistoryCategoryBusy(true)
    setHistoryCategoryError(null)
    try {
      const result = await api.historyDeleteCategory(category.id)
      const remaining = new Set(result.entries.map(entry => entry.id))
      setHistoryCategories(result.categories)
      setHistory(previous => {
        const updated = new Map(result.entries.map(entry => [entry.id, entry]))
        return previous
          .filter(entry => remaining.has(entry.id))
          .map(entry => updated.get(entry.id) ?? entry)
      })
      if (historyCategoryFilter === category.id) selectHistoryCategory(null)
    } catch (caught) {
      categoryFailure(caught)
    } finally {
      setHistoryCategoryBusy(false)
    }
  }

  const assignHistoryToCategory = async (ids: string[], categoryId: string | null): Promise<void> => {
    if (ids.length === 0 || historyCategoryBusy || historyCategoryAssignPending.current || historyCategoryEditRef.current !== null || historyCategoryRenamePending.current || historyTitleEditRef.current !== null || historyTitleRenamePending.current) return
    historyCategoryAssignPending.current = true
    const wanted = new Set(ids)
    setHistoryCategoryError(null)
    setHistoryCategoryBusy(true)
    setHistory(previous => previous.map(entry => {
      if (!wanted.has(entry.id)) return entry
      if (categoryId === null) {
        if (entry.categoryId === undefined) return entry
        const { categoryId: _removed, ...rest } = entry
        return rest
      }
      if (entry.categoryId === categoryId) return entry
      return { ...entry, categoryId }
    }))
    try {
      const entries = await api.historyAssignCategories(ids, categoryId)
      const assignments = new Map(entries.map(entry => [entry.id, entry.categoryId]))
      setHistory(previous => previous.map(entry => {
        if (!assignments.has(entry.id) || assignments.get(entry.id) === entry.categoryId) return entry
        const categoryId = assignments.get(entry.id)
        const { categoryId: _previousCategoryId, ...rest } = entry
        return categoryId === undefined ? rest : { ...rest, categoryId }
      }))
    } catch (caught) {
      categoryFailure(caught)
      try { setHistory(await api.historyList()) } catch { /* keep the optimistic view */ }
    } finally {
      historyCategoryAssignPending.current = false
      setHistoryCategoryBusy(false)
    }
  }

  const startHistoryDrag = (event: ReactDragEvent<HTMLDivElement>, group: HistoryGroup): void => {
    const entries = allGroupEntries(group)
    event.dataTransfer.setData(HISTORY_DRAG_MIME, JSON.stringify(entries.map(entry => entry.id)))
    event.dataTransfer.setData('text/plain', entries[0]?.prompt ?? '')
    event.dataTransfer.effectAllowed = 'move'
    setHistoryDraggingKey(group.key)
  }

  const historyCategoryDropProps = (categoryId: string | null) => ({
    onDragOver: (event: ReactDragEvent<HTMLDivElement>) => {
      if (!Array.from(event.dataTransfer.types).includes(HISTORY_DRAG_MIME)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
      setHistoryDropCategory(categoryId ?? HISTORY_UNCATEGORIZED_DROP)
    },
    onDragLeave: (event: ReactDragEvent<HTMLDivElement>) => {
      const next = event.relatedTarget
      if (next instanceof Node && event.currentTarget.contains(next)) return
      setHistoryDropCategory(null)
    },
    onDrop: (event: ReactDragEvent<HTMLDivElement>) => {
      event.preventDefault()
      const ids = historyDragIds(event)
      setHistoryDropCategory(null)
      setHistoryDraggingKey(null)
      void assignHistoryToCategory(ids, categoryId)
    },
  })

  /** Remove every persisted row belonging to one or more history folders. */
  const deleteHistoryGroups = async (groups: HistoryGroup[], confirmMessage: string): Promise<void> => {
    if (groups.length === 0) return
    const ids = new Set(groups.flatMap(group => allGroupEntries(group).map(entry => entry.id)))
    // Never widen a filtered action to include a hidden version. Bulk selection
    // may also span pages or folders that have since been collapsed.
    const visibleIds = new Set(visibleHistoryGroups.flatMap(group => group.entries.map(entry => entry.id)))
    const hidden = [...ids].filter(id => !visibleIds.has(id)).length
    if (hidden > 0) {
      window.alert(tt('history.deleteHidden', { hidden }))
      return
    }
    const affected = history.filter(entry => ids.has(entry.id))
    const scope = tt('history.deleteScope', {
      count: affected.length, images: affected.reduce((n, entry) => n + entry.images.length, 0),
    })
    if (!window.confirm(`${confirmMessage}\n${scope}`)) return
    setHistory(previous => previous.filter(entry => !ids.has(entry.id)))
    if (Object.values(historyIds).some(id => id !== null && ids.has(id))) {
      historyViewRequestRef.current += 1
      setHistoryLoadingMode(null)
      setHistoryIds(previous => ({ text: previous.text !== null && ids.has(previous.text) ? null : previous.text, edit: previous.edit !== null && ids.has(previous.edit) ? null : previous.edit }))
      setModeImages(previous => ({ text: historyIds.text !== null && ids.has(historyIds.text) ? [] : previous.text, edit: historyIds.edit !== null && ids.has(historyIds.edit) ? [] : previous.edit }))
    }
    if (ecommerceRestored !== null && groups.some(group => allGroupEntries(group).some(entry => entry.projectId === ecommerceRestored.projectId))) {
      setEcommerceRestored(null)
      setEcommerceProjectId(null)
      setEcommerceAnchor(null)
    }
    try {
      setHistory(await api.historyRemoveMany([...ids]))
    } catch (caught) {
      // The host kept (part of) the group: an optimistic removal that stays
      // would silently resurrect it on the next background sync. Refetch the
      // authoritative list; when even that fails, keep the optimistic view
      // but say why instead of discarding the error.
      setError(errorMessage(caught))
      try { setHistory(await api.historyList()) } catch { /* keep the optimistic removal */ }
    }
  }

  const deleteHistoryGroup = (group: HistoryGroup): Promise<void> =>
    deleteHistoryGroups([group], tt('history.deleteConfirm'))

  const deleteSelectedHistoryGroups = async (): Promise<void> => {
    const groups = historyGroups.filter(group => selectedHistoryGroups.has(group.key))
    await deleteHistoryGroups(groups, tt('history.deleteManyConfirm', { count: groups.length }))
    setSelectedHistoryGroups(new Set())
    setHistorySelectMode(false)
  }

  const toggleHistoryGroupSelection = (key: string): void => {
    setSelectedHistoryGroups(previous => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const toggleHistoryGroupExpanded = (key: string): void => {
    setExpandedHistoryGroups(previous => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const selectVisibleHistoryGroups = (): void => {
    setSelectedHistoryGroups(previous => new Set([...previous, ...visibleHistoryGroups.map(group => group.key)]))
  }

  const clearHistorySelection = (): void => {
    setSelectedHistoryGroups(new Set())
  }

  /** Reset the workspace for a fresh image-generation run. */
  const startNewCreation = (): void => {
    goToHistoryPage(1)
    historyViewRequestRef.current += 1
    pendingHistoryRestores.current.clear()
    setHistoryLoadingMode(null)
    openTab('text')
    setPrompt('')
    editReferences.clear()
    setImages([])
    setPreview(null)
    setPreviewScale(1)
    resetPromptCopy()
    setHistoryIds({ text: null, edit: null })
    setGalleryIds({ text: null, edit: null })
    setGallerySelecting(false)
    setSelectedGalleryIds(new Set())
    setComparison(null)
    setComparisonFullscreen(false)
    setStudioRuns({ text: null, edit: null })
    setModeImages({ text: [], edit: [] })
    setEcommerceRestored(null)
    setError(null)
    setConversationMessage(null)
    setGalleryMessage(null)
  }

  /** Add one generated image to the gallery (host deduplicates by content).
   *  `entry` makes the action available from a history/gallery list item (its
   *  metadata + first image are saved); otherwise the current form state is
   *  used. */
  const addToGallery = async (image: GeneratedImage, entry?: HistoryEntry | GenerateRequest, placement?: GalleryPlacement): Promise<void> => {
    if (galleryAdding || (workspace === 'normal' && tab === 'gallery')) {
      if (placement !== undefined) throw new Error(tt('gallery.folderBusy'))
      return
    }
    const sourceRefName = sanitizeRefName(editReferences.images.map(image => image.name).join('、'))
    const source: Pick<GenerateRequest, 'mode' | 'model' | 'prompt' | 'size' | 'quality' | 'detail' | 'refName' | 'channelId' | 'channel'> = entry ?? viewingEntry ?? {
      mode: tab === 'edit' ? 'edit' as GenerateMode : 'text' as GenerateMode,
      model,
      prompt: prompt.trim(),
      size,
      quality: activeQuality,
      detail,
      ...sourceRefName === undefined ? {} : { refName: sourceRefName },
    }
    setGalleryAdding(true)
    try {
      const result = await api.galleryAppend({
        id: '', // the host assigns a fresh id
        createdAt: Date.now(),
        mode: source.mode,
        model: source.model,
        prompt: source.prompt,
        size: source.size,
        quality: source.quality,
        detail: source.detail,
        n: 1,
        images: [image],
        ...source.channelId === undefined ? {} : { channelId: source.channelId },
        ...source.channel === undefined ? {} : { channel: source.channel },
        ...source.refName === undefined ? {} : { refName: source.refName },
      }, placement)
      setGallery(result.entries)
      showGalleryMessage(tt(placement !== undefined ? 'gallery.folderSaved' : result.added ? 'gallery.added' : 'gallery.already'))
    } catch (caught) {
      if (placement !== undefined) throw caught
      setError(errorMessage(caught))
    } finally {
      setGalleryAdding(false)
    }
  }

  /** Save local image files into the asset library so the canvas and studio
   *  can reuse them later; entries dedupe by content host-side. */
  const uploadGalleryFiles = async (files: File[]): Promise<void> => {
    if (files.length === 0 || galleryAdding) return
    setGalleryAdding(true)
    try {
      let entries: HistoryEntry[] | undefined
      for (const file of files) {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result))
          reader.onerror = () => reject(new Error(tt('canvas.dropSub')))
          reader.readAsDataURL(file)
        })
        const separator = dataUrl.indexOf(',')
        const result = await api.galleryAppend({
          id: '',
          createdAt: Date.now(),
          mode: 'text',
          model: tt('gallery.uploadModel'),
          prompt: file.name.replace(/\.[a-z0-9]+$/i, ''),
          size: 'auto',
          quality: 'auto',
          detail: '',
          n: 1,
          images: [{ b64: separator >= 0 ? dataUrl.slice(separator + 1) : dataUrl, mime: file.type || 'image/png' }],
        })
        entries = result.entries
      }
      if (entries !== undefined) {
        setGallery(entries)
        showGalleryMessage(tt('gallery.uploaded'))
      }
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setGalleryAdding(false)
    }
  }

  /** Put a generated image into the current or explicitly selected conversation. */
  const addImageToConversation = conversationAttachment.add

  /** Add one history entry's first image to the gallery (fetches it from the
   *  history image route, then delegates to addToGallery). */
  const addHistoryEntryToGallery = async (entry: HistoryEntry): Promise<void> => {
    if (galleryAdding || entry.images.length === 0) return
    try {
      const [image] = await historyImagesToGenerated(entry.images.slice(0, 1))
      if (image === undefined) return
      await addToGallery(image, entry)
    } catch (caught) {
      setError(errorMessage(caught))
    }
  }

  /** Add one history entry's first image to the current chat draft. */
  const addHistoryEntryToConversation = async (entry: HistoryEntry): Promise<void> => {
    if (historyConversationAddingId !== null || conversationAttachment.busyKey !== null || conversationAttachment.pending !== null || galleryConversationAddingId !== null || entry.images.length === 0) return
    setHistoryConversationAddingId(entry.id)
    try {
      const [image] = await historyImagesToGenerated(entry.images.slice(0, 1))
      if (image === undefined) return
      await addImageToConversation(image, 0, `history:${entry.id}`)
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setHistoryConversationAddingId(null)
    }
  }

  /** Load a persisted gallery image and add it to the current chat draft. */
  const addGalleryEntryToConversation = async (entry: HistoryEntry): Promise<void> => {
    if (galleryConversationAddingId !== null || conversationAttachment.busyKey !== null || conversationAttachment.pending !== null || entry.images.length === 0) return
    setGalleryConversationAddingId(entry.id)
    try {
      const [image] = await historyImagesToGenerated(entry.images.slice(0, 1))
      if (image === undefined) return
      await addImageToConversation(image, 0, `gallery:${entry.id}`)
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setGalleryConversationAddingId(null)
    }
  }

  /** View a gallery image in the canvas. */
  const viewGalleryEntry = async (entry: HistoryEntry): Promise<void> => {
    const requestId = beginResultNavigation(generationMode)
    try {
      const restored = await historyImagesToGenerated(entry.images)
      if (requestId !== historyViewRequestRef.current) return
      setImages(restored)
      setError(null)
      setViewingHistoryId(null)
      setGalleryViewingId(entry.id)
      if (restored.length > 0) openPreview(restored, 0, entry.prompt)
    } catch (caught) {
      setError(errorMessage(caught))
    }
  }

  /** Remove one gallery entry. */
  const deleteGalleryEntry = async (id: string): Promise<void> => {
    if (galleryAdding) return
    setGalleryAdding(true)
    setGallery(gallery.filter(entry => entry.id !== id))
    if (galleryViewingId === id) setGalleryViewingId(null)
    try {
      setGallery(await api.galleryRemove(id))
    } catch (caught) {
      // The host kept the entry: restore the authoritative list instead of
      // letting the next gallery refresh silently resurrect it.
      setError(errorMessage(caught))
      try { setGallery(await api.galleryList()) } catch { /* keep the optimistic removal */ }
    } finally { setGalleryAdding(false) }
  }

  /** Remove every gallery entry. */
  const clearGalleryAll = async (): Promise<void> => {
    if (galleryAdding || !window.confirm(tt('gallery.clearConfirm'))) return
    setGalleryAdding(true)
    setGallery([])
    setGalleryViewingId(null)
    try {
      setGallery(await api.galleryClear())
    } catch (caught) {
      setError(errorMessage(caught))
      try { setGallery(await api.galleryList()) } catch { /* keep the optimistic view */ }
    } finally { setGalleryAdding(false) }
  }

  const applyGalleryTags = async (): Promise<void> => {
    const tags = splitGalleryTags(galleryTagInput)
    if (galleryAdding || tags.length === 0 || selectedGalleryIds.size === 0) return
    const ids = [...selectedGalleryIds]
    let completed = 0
    setGalleryAdding(true)
    try {
      let next = gallery
      for (const id of ids) {
        const existing = next.find(entry => entry.id === id)?.tags ?? []
        next = await api.gallerySetTags(id, [...existing, ...tags])
        setGallery(next)
        completed += 1
      }
      setGalleryTagInput('')
    } catch (caught) {
      try { setGallery(await api.galleryList()) } catch { /* keep the last confirmed view */ }
      setError(`${tt('gallery.tagsPartial', { count: completed, total: ids.length })}\n${errorMessage(caught)}`)
    } finally { setGalleryAdding(false) }
  }

  const startEditingGalleryTags = (entry: HistoryEntry): void => {
    setEditingGalleryTagsId(entry.id)
    setGalleryTagEditInput((entry.tags ?? []).join(', '))
  }

  const saveGalleryTags = async (id: string): Promise<void> => {
    if (galleryAdding) return
    const tags = splitGalleryTags(galleryTagEditInput)
    setGalleryAdding(true)
    try {
      setGallery(await api.gallerySetTags(id, tags))
      setEditingGalleryTagsId(null)
      setGalleryTagEditInput('')
    } catch (caught) { setError(errorMessage(caught)) } finally { setGalleryAdding(false) }
  }

  const toggleGallerySelection = (id: string): void => {
    setSelectedGalleryIds(previous => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const clearGallerySelection = (): void => {
    setSelectedGalleryIds(new Set())
    setGallerySelecting(false)
  }

  const selectGalleryFolder = (id: string | null): void => {
    setGalleryFolderFilter(id)
    setGalleryTagFilter(null)
    clearGallerySelection()
  }

  const showGalleryMessage = (message: string): void => {
    setGalleryMessage(message)
    if (galleryMessageTimer.current !== undefined) window.clearTimeout(galleryMessageTimer.current)
    galleryMessageTimer.current = window.setTimeout(() => { setGalleryMessage(null) }, 2200)
  }

  const changeGalleryFolders = async (request: GalleryFolderAction, selectCreated = false): Promise<GalleryContents> => {
    if (galleryAdding) throw new Error(tt('gallery.folderBusy'))
    setGalleryAdding(true)
    try {
      const contents = await api.galleryUpdateFolders(request)
      setGallery(contents.entries)
      setGalleryFolders(contents.folders)
      if (request.action === 'create' && selectCreated) {
        selectGalleryFolder(contents.folders.find(folder => folder.name === request.name.trim())?.id ?? null)
      } else if (request.action === 'remove' && request.folderId === galleryFolderFilter) {
        selectGalleryFolder('')
      } else if (request.action === 'move') {
        clearGallerySelection()
        showGalleryMessage(tt('gallery.folderMoved'))
      }
      if (galleryTagFilter !== null && !contents.entries.some(entry =>
        (galleryFolderFilter === null || (entry.folderId ?? '') === galleryFolderFilter) && entry.tags?.includes(galleryTagFilter),
      )) setGalleryTagFilter(null)
      return contents
    } finally {
      setGalleryAdding(false)
    }
  }

  const exportGalleryJson = (): void => {
    const entries = gallery.filter(entry => selectedGalleryIds.has(entry.id))
    const blob = new Blob([JSON.stringify(entries, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `dsh-imagegen-gallery-${new Date().toISOString().slice(0, 10)}.json`
    anchor.click()
    URL.revokeObjectURL(url)
  }

  const downloadGalleryImages = (): void => {
    gallery.filter(entry => selectedGalleryIds.has(entry.id)).forEach((entry, index) => {
      const image = entry.images[0]
      if (image === undefined) return
      void downloadUrl(image.url, `dsh-gallery-${index + 1}.${extensionOf(image.mime)}`)
    })
  }

  // Prompt hard limit of the model the generate button will actually use
  // (mirrors handleGenerate's pick). Over the limit the counter turns red and
  // the button locks — the engine would fast-fail anyway, but the user sees
  // why before spending a click.
  const activeModel = modeModels.includes(model) ? model : modeModels[0] ?? ''
  const promptLimit = promptCharLimit(activeModel)
  const promptOverLimit = promptLimit !== null && prompt.trim().length >= promptLimit

  const editTargetChoices = (compareEnabled ? compareModels.map(modelChoiceFromKey).filter((choice): choice is ModelPickerValue => choice !== undefined) : [resolveModelChoice(modeGroups, { channelId: modelChannelId, model }, defaultChannelId)])
    .filter(choice => modeGroups.some(group => group.id === choice.channelId && group.models.includes(choice.model)))
  const upstreamIdForChoice = (choice: ModelPickerValue): string =>
    config?.channels?.find(channel => channel.id === choice.channelId)?.models.find(mapping => mapping.alias === choice.model)?.id ?? choice.model
  const targetRatios = editTargetChoices.map(choice => imageRatiosFor(upstreamIdForChoice(choice)))
  const activeSizes = SIZES.filter(option => option === 'auto' || (targetRatios.length > 0
    ? targetRatios.every(ratios => ratios.includes(option))
    : (BASE_IMAGE_RATIOS as readonly string[]).includes(option)))
  const activeSize = activeSizes.some(option => option === size) ? size : 'auto'
  // 8K is a Nano Banana 3 capability. Keep the historical 1K/2K/4K choices
  // for every model, and reveal 8K only when every target model accepts it.
  const qualityTargetChoices = workspace === 'ecommerce'
    ? [resolveModelChoice(modeGroups, { channelId: modelChannelId, model }, defaultChannelId)]
    : editTargetChoices
  const activeQualities = qualityOptionsFor(qualityTargetChoices.map(upstreamIdForChoice))
  const activeQuality = activeQualities.some(option => option === quality) ? quality : 'auto'
  const openCompareDrawer = (): void => {
    setCompareDrawerOpen(true)
    if (!compareEnabled) {
      setCompareEnabled(true)
      if (compareModels.length === 0) {
        const choice = resolveModelChoice(modeGroups, { channelId: modelChannelId, model }, defaultChannelId)
        if (choice.model !== '') setCompareModels([modelChoiceKey(choice)])
      }
    }
  }
  const toggleCompareModel = (key: string): void => {
    const next = compareModels.includes(key) ? compareModels.filter(value => value !== key) : [...compareModels, key]
    setCompareModels(next)
    setCompareEnabled(next.length > 0)
  }
  const editLimit = editTargetChoices.length > 0 ? Math.min(...editTargetChoices.map(referenceLimitForChoice)) : EDIT_REFERENCE_LIMIT
  editReferenceLimitRef.current = editLimit
  const referencePolicyWarning = tab === 'edit' && editReferences.images.length > editLimit ? tt('edit.modelLimit', { count: editLimit }) : null
  const generateDisabled = submitting || modeModels.length === 0 || promptOverLimit || (tab === 'edit' && (editReferences.reading || referencePolicyWarning !== null))
  const ecommerceSlots = ecommerce.slots.filter(slot => slot.enabled && slot.count > 0)
  const ecommerceTotal = ecommerceSlots.reduce((total, slot) => total + slot.count, 0)
  const ecommerceGenerateDisabled = submitting || ecommerceGenerating || ecommerceAnchor !== null || ecommerceSlots.length === 0 || ecommerce.productName.trim() === '' || (ecommerce.language === 'custom' && effectiveEcommerceLanguage(ecommerce) === '')
  const ecommerceFileInput = useRef<HTMLInputElement>(null)
  /** Which group (主图/风格) the shared file input uploads into. */
  const ecommerceUploadRoleRef = useRef<'product' | 'style'>('product')
  // The results canvas merges live tasks of the active project with restored
  // history entries of the same project; restored slots that were regenerated
  // this session are covered by their live counterparts (same slotKey).
  const ecommerceProjectTasks = ecommerceProjectId === null
    ? []
    : tasks.filter(task => task.request.workflow === 'ecommerce' && task.request.projectId === ecommerceProjectId)
  const liveSlotKeys = new Set(ecommerceProjectTasks.map(task => task.request.slotKey ?? task.id))
  const ecommerceMergedItems: EcommerceResultItem[] = [
    ...ecommerceProjectTasks.map(task => ({
      id: task.id,
      label: task.request.slotLabel ?? '',
      slotKey: task.request.slotKey ?? '',
      status: task.status,
      model: task.request.model,
      prompt: task.request.prompt,
      ...task.error !== undefined ? { error: task.error } : {},
      images: task.result?.images ?? [],
      taskId: task.id,
      source: task.request,
    })),
    ...(ecommerceRestored !== null && ecommerceRestored.projectId === ecommerceProjectId
      ? ecommerceRestored.items.filter(item => !liveSlotKeys.has(item.slotKey))
      : []),
  ]
  const ecommerceDoneCount = ecommerceMergedItems.filter(item => item.status === 'completed').length
  const ecommerceFailedCount = ecommerceMergedItems.filter(item => item.status === 'failed' || item.status === 'cancelled').length
  const ecommerceResultGroups = [...new Set(ecommerceMergedItems.map(item => item.label))]
    .filter(label => label !== '')
    .map(label => ({ label, items: ecommerceMergedItems.filter(item => item.label === label) }))
  // 套图结果左右布局:主图组独占左侧,其余分组在右侧纵排。live 任务的
  // slotKey 带序号后缀(main-1),这里按 main 前缀识别主图组。
  const ecommerceMainGroup = ecommerceResultGroups.find(group => group.items.some(item => item.slotKey === 'main' || item.slotKey.startsWith('main-'))) ?? null
  const ecommerceSideGroups = ecommerceResultGroups.filter(group => group !== ecommerceMainGroup)
  const renderEcommerceGroup = (group: { label: string, items: EcommerceResultItem[] }, main = false): React.JSX.Element => (
    <section key={group.label} className={css.ecommerceGroup} data-ecommerce-group={group.label} data-main={main ? '' : undefined}>
      <header>
        <strong>{group.label}</strong>
        <span>{group.items.filter(item => item.status === 'completed').length}/{group.items.length}</span>
        <button type="button" className={css.galleryBulkButton} disabled={ecommerceGenerating || ecommerceAnchor !== null || group.items.some(item => item.status === 'queued' || item.status === 'running')} onClick={() => { void regenerateEcommerceSlot(group.label) }}>{tt('ecommerce.results.regenerate')}</button>
      </header>
      <div className={css.ecommerceGroupGrid}>
        {group.items.map(item => (
          <div key={item.id} className={css.ecommerceTaskCard} data-status={item.status}>
            {item.status === 'completed' && item.images.length > 0 ? item.images.map((image, imageIndex) => (
              <figure
                key={imageIndex}
                className={css.imageCard}
                role="button"
                tabIndex={0}
                title={tt('preview.open')}
                onClick={() => { openPreview(item.images, imageIndex, item.prompt) }}
              >
                <img className={css.image} src={srcOf(image)} alt={`${group.label} ${imageIndex + 1}`} onContextMenu={event => openImageMenu(event, image)} />
                <GenerationDurationBadge durationMs={image.durationMs} />
                <span className={css.ecommerceResultBadge}>{group.label}</span>
                <span className={css.ecommerceTaskActions} onClick={event => event.stopPropagation()}>
                  <button type="button" className={css.ecommerceActionChip} onClick={() => downloadImage(image, `product-${item.slotKey || item.id}-${imageIndex + 1}`)}>{tt('download')}</button>
                  <button type="button" className={css.ecommerceActionChip} disabled={galleryAdding} onClick={() => { void addToGallery(image) }}>{tt('gallery.add')}</button>
                  <button type="button" className={css.ecommerceActionChip} disabled={conversationBusy} onClick={() => { addImageToConversation(image, imageIndex, `${item.id}:${imageIndex}`) }}>{conversationAttachment.busyKey === `${item.id}:${imageIndex}` ? tt('conversation.adding') : tt('conversation.add')}</button>
                </span>
              </figure>
            )) : (
              <span className={css.ecommerceTaskState}>
                <b>{group.label}</b>
                {tt(`tasks.${item.status}` as never)}
                {item.error !== undefined ? ` · ${item.error}` : ''}
              </span>
            )}
          </div>
        ))}
      </div>
    </section>
  )
  const conversationBusy = conversationAttachment.busyKey !== null || conversationAttachment.pending !== null || galleryConversationAddingId !== null || historyConversationAddingId !== null
  const viewingEntry = viewingHistoryId === null ? null : history.find(entry => entry.id === viewingHistoryId && entry.mode === generationMode) ?? null
  const viewingGalleryEntry = galleryViewingId === null ? null : gallery.find(entry => entry.id === galleryViewingId) ?? null
  /**
   * The live board owns the canvas unless another record was opened (#91).
   * Selecting the board's own history record restores it; any other history
   * record or gallery item takes the canvas with its own images.
   */
  const liveBoardCurrent = studioRun !== null && viewingGalleryEntry === null
    && (viewingEntry === null || viewingEntry.comparisonId === studioRun.id)

  const previewImage = preview === null ? null : preview.images[preview.index] ?? null
  const revisedPreviewPrompt = previewImage?.revisedPrompt
  const previewPrompt = (revisedPreviewPrompt?.trim() ? revisedPreviewPrompt : null)
    ?? preview?.originalPrompts[preview.index] ?? ''
  const comparisonTasks = comparison === null ? [] : comparison.taskIds.map(id => tasks.find(task => task.id === id)).filter((task): task is GenerationTask => task !== undefined)
  const comparisonResults = comparisonTasks.filter(task => task.status === 'completed' && task.result !== undefined)
  const previewFrameScale = Math.max(1, previewScale)
  const previewImageScale = previewScale / previewFrameScale

  /** Drag the config panel's right edge to resize it (persisted per browser). */
  const onConfigResizeStart = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    event.preventDefault()
    const aside = configAsideRef.current
    if (aside === null) return
    setConfigResizing(true)
    const left = aside.getBoundingClientRect().left
    const onMove = (move: PointerEvent): void => {
      const width = Math.round(Math.min(CONFIG_WIDTH_MAX, Math.max(CONFIG_WIDTH_MIN, move.clientX - left)))
      setConfigWidth(width)
      try { window.localStorage.setItem(CONFIG_WIDTH_STORAGE_KEY, String(width)) } catch { /* optional */ }
    }
    const onUp = (): void => {
      setConfigResizing(false)
      window.removeEventListener('pointermove', onMove)
      document.documentElement.style.removeProperty('cursor')
      document.documentElement.style.removeProperty('user-select')
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp, { once: true })
    document.documentElement.style.setProperty('cursor', 'col-resize')
    document.documentElement.style.setProperty('user-select', 'none')
  }

  const copyPreviewPrompt = async (text: string): Promise<void> => {
    const attempt = ++promptCopyEpoch.current
    setPromptCopyStatus('idle')
    if (await copyPromptText(text)) {
      if (attempt === promptCopyEpoch.current) setPromptCopyStatus('copied')
    } else if (attempt === promptCopyEpoch.current) setPromptCopyStatus('failed')
  }

  const addPreviewToEdit = (): void => {
    if (previewImage === null || preview === null) return
    if (!editReferences.replace({
      dataUrl: srcOf(previewImage),
      bytes: imageByteLength(previewImage.b64),
      name: `dsh-image-${preview.index + 1}.${extensionOf(previewImage.mime)}`,
    })) { closePreview(); return }
    openTab('edit')
    setModeErrors(previous => ({ ...previous, edit: null }))
    if (prompt.trim() === '' && previewImage.revisedPrompt !== undefined) setPrompt(previewImage.revisedPrompt)
    closePreview()
  }

  /** Ask the shell to fold the whole left column; the studio keeps running. */
  const collapseHostSidebar = (): void => {
    const toggle = document.querySelector<HTMLElement>('[data-sidebar-toggle], [data-islands-part~="sidebar-toggle"]')
    toggle?.click()
  }

  // Render history into the shell sidebar so it remains a separate navigation
  // surface from both the image workspace and the native conversation.
  const cancelCategoryDraft = () => {
    setHistoryCategoryDraft(null)
  }

  const categoryDraft = historyCategoryDraft !== null && (
    <div className={css.historyCategoryRow} data-history-category-draft="">
      <div className={`${css.historyCategoryPick} ${css.historyCategoryRename}`}>
        <Folder size={13} aria-hidden="true" />
        <input autoFocus name="history-category" autoComplete="off" spellCheck={false} value={historyCategoryDraft}
          maxLength={64} placeholder={tt('history.categoryNamePlaceholder')} aria-label={tt('history.categoryNamePlaceholder')}
          disabled={historyCategoryBusy}
          onChange={event => { setHistoryCategoryDraft(event.target.value) }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return
            event.preventDefault()
            event.stopPropagation()
            if (event.key === 'Enter') void submitHistoryCategoryDraft(historyCategoryDraft)
            else cancelCategoryDraft()
          }} />
        <button type="button" aria-label={tt('history.categoryCreate')} title={tt('history.categoryCreate')}
          disabled={historyCategoryBusy || historyCategoryDraft.trim() === ''} onClick={() => { void submitHistoryCategoryDraft(historyCategoryDraft) }}>
          <Check size={13} aria-hidden="true" />
        </button>
        <button type="button" aria-label={tt('history.categoryCancel')} title={tt('history.categoryCancel')} disabled={historyCategoryBusy} onClick={cancelCategoryDraft}>
          <X size={13} aria-hidden="true" />
        </button>
      </div>
    </div>
  )

  const renderHistoryCard = (group: HistoryGroup) => {
    const entry = group.entries.find(item => item.id === viewingHistoryId) ?? group.entries[0]!
    const isComparison = group.models.length > 1
    const isActive = group.entries.some(item => item.id === viewingHistoryId)
    const imageCount = group.entries.reduce((total, item) => total + item.images.length, 0)
    const hasVersions = group.entries.length > 1
    // Preserve numbering across filters, even if a restored root has a newer timestamp.
    const versions = [...allGroupEntries(group)].reverse()
    if (group.kind === 'thread') {
      const root = versions.findIndex(item => group.key === `thread:${item.id}`)
      if (root > 0) versions.unshift(...versions.splice(root, 1))
    }
    const versionNumbers = new Map(versions.map((item, index) => [item.id, index + 1]))
    const visibleIds = new Set(group.entries.map(item => item.id))
    const expanded = expandedHistoryGroups.has(group.key)
    const selected = selectedHistoryGroups.has(group.key)
    const displayTitle = entry.title?.trim() || entry.prompt
    const startedAt = Math.min(...group.entries.map(item => item.createdAt))
    const timestamp = formatTime(startedAt)
    const kind = isComparison
      ? tt('compare.title')
      : entry.workflow === 'ecommerce'
        ? [tt('ecommerce.short'), entry.projectName].filter(Boolean).join(' · ')
        : tt(entry.mode === 'edit' ? 'mode.edit' : 'mode.text')
    const metadata = [
      isComparison ? group.models.join(' · ') : entry.model,
      kind,
      hasVersions && `${group.entries.length} ${tt('history.versions')}`,
      `${imageCount} ${tt('history.images')}`,
    ].filter(Boolean).join(' · ')
    return (
      <div
        key={group.key}
        className={css.historyItem}
        data-active={isActive ? '' : undefined}
        data-comparison={isComparison ? '' : undefined}
        data-history-group={group.key}
        data-history-group-kind={group.kind}
        data-selecting={historySelectMode ? '' : undefined}
        data-has-versions={hasVersions ? '' : undefined}
        data-history-entry-ids={group.entries.map(item => item.id).join(',')}
        data-dragging={historyDraggingKey === group.key ? '' : undefined}
        draggable
        onDragStart={event => { startHistoryDrag(event, group) }}
        onDragEnd={() => { setHistoryDraggingKey(null); setHistoryDropCategory(null) }}
      >
        {historySelectMode ? (
          <input
            type="checkbox"
            className={css.historyCheck}
            data-history-group-select={group.key}
            checked={selected}
            aria-label={tt('history.selectGroup', { prompt: entry.prompt })}
            onChange={() => { toggleHistoryGroupSelection(group.key) }}
          />
        ) : null}
        <button
          type="button"
          className={css.historyMain}
          data-dsh-imagegen-history-main=""
          title={[displayTitle, metadata, timestamp].join(' · ')}
          aria-current={isActive ? 'true' : undefined}
          onClick={() => {
            if (historySelectMode) toggleHistoryGroupSelection(group.key)
            else if (entry !== group.entries[0]) void viewHistoryGroup({ key: entry.id, kind: 'single', entries: [entry], models: [entry.model] })
            else void viewHistoryGroup(group)
          }}
          aria-keyshortcuts="F2"
        >
          {entry.images.length > 0 ? (
            <CachedThumb api={api} kind="history" imageRef={entry.images[0]!} className={css.historyThumb} alt="" width={62} height={62} />
          ) : (
            <span className={css.historyThumbPlaceholder} />
          )}
          <span className={css.historyInfo}>
            <span className={css.historyPromptRow}>
              <span className={css.historyPrompt} data-history-title="" title={displayTitle}
                onDoubleClick={event => { event.preventDefault(); event.stopPropagation(); startHistoryTitleRename(group) }}>
                {displayTitle}
              </span>
            </span>
            <span className={css.historyMeta} title={metadata}>{metadata}</span>
            <time className={css.historyTime} data-history-started-at="" dateTime={new Date(startedAt).toISOString()} title={timestamp}>
              {timestamp.slice(0, 10)}<span>{timestamp.slice(10)}</span>
            </time>
          </span>
        </button>
        {historyTitleEditingKey === group.key && (
          <form className={css.historyTitleEdit} data-history-title-edit={group.key}
            onSubmit={event => { event.preventDefault(); void submitHistoryTitleRename(group) }}>
            <input autoFocus name="history-title" autoComplete="off" spellCheck={false} value={historyTitleEditName} maxLength={200} placeholder={tt('history.titlePlaceholder')} aria-label={tt('history.titleEdit')}
              readOnly={historyCategoryBusy}
              onChange={event => { const name = event.target.value; if (historyTitleEditRef.current !== null) historyTitleEditRef.current.name = name; setHistoryTitleEditName(name) }}
              onKeyDown={event => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.stopPropagation(); cancelHistoryTitleRename() } }} />
            <button type="submit" aria-label={tt('history.categorySave')} title={tt('history.categorySave')}>
              <Check size={13} aria-hidden="true" />
            </button>
            <button type="button" aria-label={tt('history.categoryCancel')} title={tt('history.categoryCancel')}
              onClick={cancelHistoryTitleRename}>
              <X size={13} aria-hidden="true" />
            </button>
          </form>
        )}
        {historySelectMode ? null : <span className={css.historyActions}>
            {entry.images.length > 0 ? (
              <HistoryActionsMenu
                versions={hasVersions ? { expanded, toggle: () => toggleHistoryGroupExpanded(group.key) } : undefined}
                conversationBusy={conversationBusy}
                galleryAdding={galleryAdding}
                onAddConversation={() => { void addHistoryEntryToConversation(entry) }}
                onAddGallery={() => { void addHistoryEntryToGallery(entry) }}
                onAddCanvas={() => { addEntryToCanvas('history', entry.id, 0) }}
                categoryId={entry.categoryId}
                categories={historyCategories.map(category => ({ id: category.id, name: category.name, depth: Math.min(historyCategoryDepth.get(category.id) ?? 0, HISTORY_CATEGORY_MAX_DEPTH) }))}
                onAssignCategory={categoryId => { void assignHistoryToCategory(allGroupEntries(group).map(item => item.id), categoryId) }}
              />
            ) : null}
            <button
              type="button"
              className={css.historyIconAction}
              data-danger
              data-history-delete=""
              title={tt('history.delete')}
              aria-label={tt('history.delete')}
              onClick={() => { void deleteHistoryGroup(group) }}
            >
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M2.5 4.5h11" /><path d="M6 4.5V3.2a.7.7 0 0 1 .7-.7h2.6a.7.7 0 0 1 .7.7v1.3" /><path d="M4.3 4.5l.6 8.1a1 1 0 0 0 1 .9h4.2a1 1 0 0 0 1-.9l.6-8.1" /><path d="M6.7 7v4M9.3 7v4" /></svg>
            </button>
        </span>}
        {hasVersions && expanded ? <div className={css.historyVersions} ref={enableVersionWheel} data-iteration-versions="">
          {versions.map(version => {
            if (!visibleIds.has(version.id)) return null
            const parent = versionNumbers.get(version.parentId ?? '')
            const number = versionNumbers.get(version.id)!
            const label = tt('iteration.version', { version: number })
              + (parent === undefined ? '' : ' ← ' + tt('iteration.version', { version: parent }))
            return <button type="button" key={version.id} data-iteration-version={version.id}
              aria-label={label} title={label} aria-pressed={version.id === entry.id}
              ref={version.id === entry.id ? centerHistoryVersion : undefined}
              onClick={() => { void viewHistoryGroup({ key: version.id, kind: 'single', entries: [version], models: [version.model] }) }}>
              V{number}
            </button>
          })}
        </div> : null}
      </div>
    )
  }

  const historyPanel = (
    <aside className={css.history} data-dsh-imagegen-history data-imagegen-private={privacyMode ? 'true' : undefined} onClick={handleHistoryBlankClick} onKeyDown={handleHistoryCategoryKeyDown}>
      {/* Takeover: the column is image-only, so its first control is the way
          back. Without the takeover the shell's own navigation is right above,
          and a second exit would just be noise. */}
      {sidebarMode === 'studio' && onExit !== undefined ? (
        <div className={css.sidebarModeBar} data-sidebar-mode-bar="">
          <button
            type="button"
            className={css.sidebarBack}
            data-sidebar-back=""
            data-imagegen-exit=""
            title={tt('sidebar.backToChatHint')}
            onClick={() => { onExit() }}
          >
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 3 5 8l5 5" /></svg>
            {tt('sidebar.backToChat')}
          </button>
        </div>
      ) : null}
      <header className={css.historyHeader}>
        <span className={css.historyTitle}>{tt(sidebarMode === 'studio' ? 'sidebar.title' : 'history.title')}</span>
        <div className={css.historyHeaderActions}>
          <button
            type="button"
            className={css.historyNew}
            data-history-new=""
            aria-label={tt('canvas.new')}
            title={tt('canvas.newHint')}
            onClick={startNewCreation}
          >
            <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true"><path d="M8 3v10M3 8h10" /></svg>
          </button>
          <button
            type="button"
            className={css.historyNew}
            data-history-open-folder=""
            aria-label={tt('history.openFolder')}
            title={tt('history.openFolderHint')}
            onClick={() => { void api.openDataFolder('history') }}
          >
            <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M1.5 4.2A1.2 1.2 0 0 1 2.7 3h2.9l1.6 1.9h6.1A1.2 1.2 0 0 1 14.5 6.1v6.2a1.2 1.2 0 0 1-1.2 1.2H2.7a1.2 1.2 0 0 1-1.2-1.2z" /></svg>
          </button>
          <button type="button" className={css.historyNew} data-history-stats="" aria-label={tt('stats.title')}
            title={tt('stats.title')} disabled={!historyReady} onClick={() => { setStatsOpen(true) }}>
            <ChartColumn size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={css.historyNew}
            data-history-batch=""
            aria-pressed={historySelectMode ? 'true' : undefined}
            aria-label={tt('history.batch')}
            title={tt('history.batch')}
            disabled={!historyReady || filteredHistory.length === 0}
            onClick={() => {
              setHistorySelectMode(active => !active)
              if (historySelectMode) clearHistorySelection()
            }}
          >
            <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M2.5 4.5h4M2.5 8h4M2.5 11.5h4" /><path d="m9 4 1.4 1.4L13 2.8M9 8l1.4 1.4L13 6.8M9 12l1.4 1.4L13 10.8" /></svg>
          </button>
        </div>
      </header>

      <div className={css.historyFilters}>
        <input className={css.historySearch} data-history-search="" name="history-search" autoComplete="off" value={historyQuery} onChange={event => { setHistoryQuery(event.target.value); revealHistoryMatches() }} placeholder={tt('history.search')} aria-label={tt('history.search')} />
        <button type="button" className={css.historyFilterToggle} aria-expanded={showHistoryFilters}
          aria-label={tt('history.filters')} title={tt('history.filters')}
          data-filtered={historyModelFilter !== 'all' || historyRatioFilter !== 'all' ? '' : undefined}
          onClick={() => setShowHistoryFilters(open => !open)}><SlidersHorizontal size={15} /></button>
        <div className={css.historyFilterOptions} hidden={!showHistoryFilters}>
          <Select value={historyModelFilter} onChange={value => { setHistoryModelFilter(value); revealHistoryMatches() }} aria-label={tt('history.model')}>
            <option value="all">{tt('history.allModels')}</option>
            {[...new Set(history.flatMap(entry => modelsOfHistoryEntry(entry)))].map(option => <option key={option} value={option}>{option}</option>)}
          </Select>
          <Select value={historyRatioFilter} onChange={value => { setHistoryRatioFilter(value); revealHistoryMatches() }} aria-label={tt('history.ratio')}>
            <option value="all">{tt('history.allRatios')}</option>
            {[...new Set(history.map(entry => normalizeSize(entry.size)))].map(option => <option key={option} value={option}>{option}</option>)}
          </Select>
        </div>
      </div>

      {historySelectMode ? (
        <div className={css.historyBulkBar} data-history-bulk-bar="">
          <span>{tt('history.selectedGroups', { count: selectedHistoryGroups.size })}</span>
          <button type="button" onClick={selectVisibleHistoryGroups}>{tt('history.selectPage')}</button>
          <button type="button" disabled={selectedHistoryGroups.size === 0} onClick={clearHistorySelection}>{tt('history.selectNone')}</button>
          <button type="button" data-danger disabled={selectedHistoryGroups.size === 0} onClick={() => { void deleteSelectedHistoryGroups() }}>{tt('history.deleteSelected')}</button>
        </div>
      ) : null}
      <div ref={historyListRef} className={css.historyList} data-history-list="" onWheel={event => { event.stopPropagation() }}>
        <section className={css.historyCategories} data-history-categories data-open={revealFolders ? '' : undefined} aria-label={tt('history.categories')} onClickCapture={captureCategoryPositions}>
          <div className={css.historyCategoryFilters} data-history-category-filters="">
            <div className={css.historyCategoryRow} data-active={!browsingFolders && selectedHistoryCategory === null ? '' : undefined}>
              <button type="button" className={css.historyCategoryPick} data-history-category-all="" aria-pressed={!browsingFolders && selectedHistoryCategory === null} aria-label={tt('history.categoryAllLabel', { count: historyTaskCount })} title={tt('history.categoryAllHint')} onClick={() => { selectHistoryOverview(null) }}>
                <LayoutGrid size={13} aria-hidden="true" />
                <span className={css.historyCategoryName}>{tt('history.categoryAll')}</span>
                <span className={css.historyCategoryCount}>{historyTaskCount}</span>
              </button>
            </div>
            <div
              className={css.historyCategoryRow}
              data-active={selectedHistoryCategory === HISTORY_UNCATEGORIZED ? '' : undefined}
              data-drop={historyDropCategory === HISTORY_UNCATEGORIZED_DROP ? '' : undefined}
              {...historyCategoryDropProps(null)}
            >
              <button type="button" className={css.historyCategoryPick} data-history-category-uncategorized="" aria-pressed={selectedHistoryCategory === HISTORY_UNCATEGORIZED}
                aria-label={tt('history.categoryFilterLabel', { name: tt('history.uncategorized'), count: historyUncategorizedTaskCount })}
                title={tt('history.categoryDropAllHint')} onClick={() => { selectHistoryOverview(HISTORY_UNCATEGORIZED) }}>
                <Inbox size={13} aria-hidden="true" />
                <span className={css.historyCategoryName}>{tt('history.uncategorized')}</span>
                <span className={css.historyCategoryCount}>{historyUncategorizedTaskCount}</span>
              </button>
            </div>
            <button type="button" className={css.folderTab} data-history-folders="" aria-pressed={browsingFolders}
              onClick={() => { setShowFolders(true); selectHistoryCategory(null) }}>
              <Folder size={13} />{tt('history.folders')}
            </button>
          </div>
          <div className={css.historyCategoriesHeader}>
            <span className={css.historyCategoriesTitle}>{tt('history.myCategories')}</span>
            <button
              type="button"
              className={css.historyCategoryNew}
              data-history-category-new=""
              disabled={historyCategoryBusy}
              title={tt('history.categoryNewHint')}
              onClick={() => {
                setShowFolders(true)
                cancelHistoryCategoryRename()
                setHistoryCategoryDraft('')
                setHistoryCategoryEditingId(null)
                setHistoryCategoryError(null)
              }}
            >
              <FolderPlus size={13} aria-hidden="true" />
              <span>{tt('history.categoryNew')}</span>
            </button>
          </div>
          <div className={css.historyCategoriesList} data-history-category-list="">
            {categoryDraft}
            {visibleHistoryCategories.map(({ category, depth, hasChildren, expanded }) => {
              const count = historyCategoryCounts.get(category.id) ?? 0
              const empty = !hasChildren && count === 0
              const editing = historyCategoryEditingId === category.id
              const rowIndent = Math.min(depth, HISTORY_CATEGORY_MAX_DEPTH) * HISTORY_CATEGORY_STEP
              return <Fragment key={category.id}>
                <div
                  className={css.historyCategoryRow}
                  data-active={selectedHistoryCategory === category.id ? '' : undefined}
                  data-drop={historyDropCategory === category.id ? '' : undefined}
                  data-depth={depth}
                  style={{ paddingLeft: rowIndent }}
                  {...historyCategoryDropProps(category.id)}
                >
                  <button type="button" className={css.historyCategoryCaret} data-history-category-caret={category.id}
                    disabled={empty} aria-expanded={!empty && expanded}
                    aria-label={tt(!empty && expanded ? 'history.categoryCollapse' : 'history.categoryExpand', { name: category.name })}
                    onClick={() => {
                      setCategoryExpansion(previous => new Map(previous).set(category.id, !expanded))
                      setExpandedFolderCategories(previous => {
                        const next = new Set(previous)
                        if (expanded) next.delete(category.id)
                        else next.add(category.id)
                        return next
                      })
                      if (!expanded) selectHistoryCategory(category.id)
                    }}>
                    <ChevronRight size={13} aria-hidden="true" />
                  </button>
                  {editing ? (
                    <form className={`${css.historyCategoryPick} ${css.historyCategoryRename}`} data-history-category-edit={category.id}
                      onSubmit={event => { event.preventDefault(); void submitHistoryCategoryRename(category.id) }}>
                      <Folder size={13} aria-hidden="true" />
                      <input autoFocus name="history-category-rename" autoComplete="off" spellCheck={false} value={historyCategoryEditName} maxLength={64} aria-label={tt('history.categoryRename')}
                        readOnly={historyCategoryBusy}
                        onFocus={event => { event.currentTarget.select() }}
                        onChange={event => {
                          const name = event.target.value
                          if (historyCategoryEditRef.current !== null) historyCategoryEditRef.current.name = name
                          setHistoryCategoryEditName(name)
                        }}
                        onBlur={() => { void submitHistoryCategoryRename(category.id) }}
                        onKeyDown={event => {
                          if (event.key !== 'Escape' || event.nativeEvent.isComposing || historyCategoryBusy) return
                          event.preventDefault()
                          event.stopPropagation()
                          cancelHistoryCategoryRename()
                        }} />
                      <span className={css.historyCategoryCount}>{count}</span>
                    </form>
                  ) : <button type="button" className={css.historyCategoryPick} data-history-category={category.id} aria-pressed={selectedHistoryCategory === category.id} aria-label={tt('history.categoryFilterLabel', { name: category.name, count })} title={tt('history.categoryPickHint')} aria-keyshortcuts="F2"
                    onClick={() => { selectHistoryCategory(category.id) }}
                    onDoubleClick={event => { event.preventDefault(); event.stopPropagation(); startHistoryCategoryRename(category) }}>
                    <Folder size={13} aria-hidden="true" />
                    <span className={css.historyCategoryName}>{category.name}</span>
                    <span className={css.historyCategoryCount}>{count}</span>
                  </button>}
                  <span className={css.historyCategoryActions}>
                    <button type="button" disabled={editing} data-danger data-history-category-delete={category.id} aria-label={tt('history.categoryDeleteNamed', { name: category.name })} title={tt('history.categoryDelete')}
                      onClick={() => { setCategoryDeleteTarget(category) }}>
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  </span>
                </div>
                {browsingFolders && expanded && folderSourceGroups.has(category.id) && (
                  <div className={css.historyCategoryReveal} data-history-category-cards={category.id}>
                    <div className={css.historyCategoryCards}>
                      {folderSourceGroups.get(category.id)?.map(renderHistoryCard)}
                    </div>
                  </div>
                )}
              </Fragment>
            })}
            {historyCategories.length === 0 && historyCategoryDraft === null && <div className={css.historyCategoryEmpty}>{tt('history.categoryEmpty')}</div>}
          </div>
        </section>
        {historyCategoryError !== null && <div className={css.historyCategoryError} role="status">{historyCategoryError}</div>}
        {historyTitleError !== null && <div className={css.historyCategoryError} role="status">{historyTitleError}</div>}

        {historyReadError !== null && <div className={css.historyEmpty} role="status">{tt('history.loadFailed', { error: historyReadError })}</div>}
        {historyReadError === null && visibleHistoryGroups.length === 0 && (
          <div className={css.historyEmpty}>{tt(historyHasFilters ? 'history.noMatches' : 'history.empty')}</div>
        )}
        {outsideGroups.map(renderHistoryCard)}
      </div>
      {historyPageCount > 1 && (
        <nav className={css.historyPagination} aria-label={tt('history.pagination')}>
          <button type="button" aria-label={tt('history.previousPage')} title={tt('history.previousPage')}
            disabled={visibleHistoryPage === 1} onClick={() => { goToHistoryPage(visibleHistoryPage - 1) }}>
            <ChevronLeft size={14} aria-hidden="true" />
          </button>
          <form className={css.historyPageForm} onSubmit={event => {
            event.preventDefault()
            const input = event.currentTarget.elements.namedItem('page') as HTMLInputElement
            const page = input.valueAsNumber
            if (Number.isInteger(page) && page >= 1 && page <= historyPageCount) goToHistoryPage(page)
          }}>
            <input key={visibleHistoryPage} type="number" name="page" inputMode="numeric" min={1} max={historyPageCount} required
              aria-label={tt('history.pageNumber')} defaultValue={visibleHistoryPage} onFocus={event => { event.currentTarget.select() }} />
            <span role="status" aria-label={tt('history.pageStatus', { page: visibleHistoryPage, total: historyPageCount })}>/ {historyPageCount}</span>
            <button type="submit">{tt('history.jumpPage')}</button>
          </form>
          <button type="button" aria-label={tt('history.nextPage')} title={tt('history.nextPage')}
            disabled={visibleHistoryPage === historyPageCount} onClick={() => { goToHistoryPage(visibleHistoryPage + 1) }}>
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        </nav>
      )}
    </aside>
  )

  const isGallery = workspace === 'normal' && tab === 'gallery'
  const isGeneration = workspace === 'normal' && tab !== 'gallery'

  return (
    <div className={css.panel} data-dsh-imagegen-panel data-imagegen-private={privacyMode ? 'true' : undefined}>
      {compareDrawerOpen ? <CompareDrawer
        groups={modeGroups}
        selected={compareModels}
        enabled={compareEnabled}
        onToggleEnabled={next => {
          setCompareEnabled(next)
          if (next && compareModels.length === 0) {
            const choice = resolveModelChoice(modeGroups, { channelId: modelChannelId, model }, defaultChannelId)
            if (choice.model !== '') setCompareModels([modelChoiceKey(choice)])
          }
        }}
        onToggleModel={toggleCompareModel}
        onSelectAll={keys => { setCompareModels(keys); setCompareEnabled(keys.length > 0) }}
        onClear={() => { setCompareModels([]); setCompareEnabled(false) }}
        onClose={() => { setCompareDrawerOpen(false) }}
      /> : null}
      <header className={css.panelHeader} data-dsh-imagegen-panel-header>
        <span className={css.panelHeading}>
          {onExit !== undefined ? (
            sidebarMode === 'studio' ? (
              <button
                type="button"
                className={css.exitButton}
                data-sidebar-collapse=""
                aria-label={tt('sidebar.collapse')}
                title={tt('sidebar.collapseHint')}
                onClick={collapseHostSidebar}
              >
                <ChevronsLeft size={17} strokeWidth={1.7} aria-hidden="true" />
              </button>
            ) : (
              <button
                type="button"
                className={css.exitButton}
                data-imagegen-exit=""
                aria-label={tt('panel.exit')}
                title={tt('panel.exit')}
                onClick={onExit}
              >
                <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 3.5 5.5 8 10 12.5" /></svg>
              </button>
            )
          ) : null}
          <h2 className={css.panelTitle}>{tt('panel.title')}</h2>
          <a
            className={css.githubLink}
            href="https://github.com/dickpy/dsh-imagegen"
            target="_blank"
            rel="noreferrer"
            title={tt('panel.githubTip')}
            aria-label={tt('panel.githubTip')}
          >
            <svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>
          </a>
          <button
            type="button"
            className={css.exitButton}
            data-config-toggle=""
            aria-expanded={!configCollapsed}
            aria-label={tt(configCollapsed ? 'panel.expandConfig' : 'panel.collapseConfig')}
            title={tt(configCollapsed ? 'panel.expandConfig' : 'panel.collapseConfig')}
            onClick={() => { setConfigCollapsed(previous => !previous) }}
          >
            <SlidersHorizontal size={17} strokeWidth={1.7} aria-hidden="true" />
          </button>
          {update !== null ? (
            <span ref={updateAreaRef} className={css.updateArea}>
              <button
                type="button"
                className={css.updateButton}
                data-kind={updateResult === 'failed' ? 'failed' : updateResult === 'success' ? 'ok' : 'available'}
                aria-haspopup="dialog"
                aria-expanded={updateOpen}
                title={tt('update.available', { version: update.latestVersion })}
                onClick={() => { setUpdateOpen(open => !open) }}
              >
                <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 2.5v7" /><path d="M5.5 7L8 9.5 10.5 7" /><path d="M3 11.5v1A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5v-1" /></svg>
                {tt('update.button', { version: update.latestVersion })}
              </button>
              {updateOpen ? (
                <section className={css.updatePopover} role="dialog" aria-label={tt('update.title')}>
                  <header className={css.updatePopoverHeader}>
                    <span className={css.updatePopoverHeading}>
                      <strong>{tt('update.title')}</strong>
                      <small>{tt('update.available', { version: update.latestVersion })}</small>
                    </span>
                    <button type="button" className={css.updateClose} aria-label={tt('update.close')} title={tt('update.close')} onClick={() => { setUpdateOpen(false) }}>×</button>
                  </header>
                  {update.installMode === 'host-managed' ? <div className={css.updateManaged} role="status">{tt('update.hostManagedHint')}</div> : null}
                  {update.installMode === 'host' ? <div className={css.updateManaged} role="status">{tt('update.hostHint')}</div> : null}
                  {updateMessage !== null ? <div className={css.updateStatus} data-kind={updateResult === 'failed' ? 'failed' : 'ok'}>{updateMessage}</div> : null}
                  <div className={css.updateNotes}>
                    {update.releaseNotes !== undefined && update.releaseNotes.trim() !== '' ? renderMarkdown(update.releaseNotes) : <p>{tt('update.noNotes')}</p>}
                  </div>
                  <footer className={css.updatePopoverFooter}>
                    <a className={css.updateRelease} href={update.releaseUrl} target="_blank" rel="noreferrer">{tt('update.release')}</a>
                    <Button variant="primary" size="sm" disabled={updating || updateResult === 'success' || update.installMode === 'host-managed'} onClick={() => { void applyUpdate() }}>
                      {update.installMode === 'host-managed' ? tt('update.hostManaged') : updating ? tt('update.installing') : updateResult === 'success' ? tt('update.installed') : tt('update.install')}
                    </Button>
                  </footer>
                </section>
              ) : null}
            </span>
          ) : null}
        </span>
        <GooeyNav
          ariaLabel={tt('workspace.label')}
          activeIndex={workspace === 'normal' ? (tab === 'gallery' ? 1 : 0) : workspace === 'canvas' ? 2 : workspace === 'ecommerce' ? 3 : 4}
          onSelect={index => {
            if (index === 0) openTab('text')
            else if (index === 1) openTab('gallery')
            else if (index === 2) setWorkspace('canvas')
            else if (index === 3) setWorkspace('ecommerce')
            else setWorkspace('reverse')
          }}
          items={[
            { key: 'normal', label: tt('workspace.normal') },
            { key: 'gallery', label: tt('gallery.title') },
            { key: 'canvas', label: tt('workspace.canvas') },

            { key: 'ecommerce', label: <>{tt('workspace.ecommerce')}<span className={css.previewBadge}>{tt('ecommerce.badge')}</span></> },
            { key: 'reverse', label: tt('prompt.reverse.action') },
          ]}
        />
        <span className={css.panelHeaderActions}>
          <button type="button" className={css.privacyToggle} data-privacy-toggle="" aria-pressed={privacyMode}
            aria-keyshortcuts="Alt+Shift+H" title={tt('image.privacyHint')} onClick={() => { setPrivacyMode(value => !value); setImageMenu(null) }}>
            {tt(privacyMode ? 'image.show' : 'image.hide')}
          </button>
          <button
            type="button"
            className={css.chatToggle}
            data-open={chatOpen ? 'true' : 'false'}
            aria-pressed={chatOpen}
            title={chatOpen ? tt('chat.collapse') : tt('chat.expand')}
            onClick={() => { setChatOpen(open => !open) }}
          >
            <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M2.5 3.5h11v7.5H6.8L3.8 13.6v-2.6H2.5z"/></svg>
            {tt('chat.toggle')}
          </button>
          <button
            type="button"
            className={css.connectionStatus}
            data-connected={connected ? 'true' : 'false'}
            aria-label={tt(connected ? 'connection.connected' : 'connection.disconnected')}
          >
            <span className={css.connectionDot} aria-hidden="true" />
            {tt(connected ? 'connection.connected' : 'connection.disconnected')}
          </button>
        </span>
      </header>

      <div className={css.studio}>
        {/* ------------------------------- left history + generation workspace */}
        <div ref={generationRef} className={css.generation} data-workspace={workspace} onPaste={event => {
          if (workspace !== 'normal' || tab !== 'edit') return
          const files = clipboardImageFiles(event.clipboardData)
          if (files.length > 0) { event.preventDefault(); event.stopPropagation(); editReferences.add(files) }
        }}>
          {/* ------------------------------------------------ config sidebar */}
          <aside
            ref={configAsideRef}
            className={css.config}
            style={{ '--dsh-imagegen-config-width': `${configWidth}px` } as CSSProperties}
            data-collapsed={configCollapsed ? 'true' : 'false'}
            data-resizing={configResizing ? 'true' : undefined}
            data-gallery={workspace === 'normal' && tab === 'gallery' ? 'true' : undefined}
          >
            <div className={css.configResizer} title={tt('config.resizeHint')} onPointerDown={onConfigResizeStart} />
          {isGallery ? (
            <div className={css.galleryFilters}>
              <div className={css.galleryFolderHeading}>
                <div className={css.galleryFilterHeading}>{tt('gallery.folders')}</div>
                <button type="button" className={css.galleryFolderIcon} disabled={galleryAdding}
                  aria-label={tt('gallery.folderCreate')} title={tt('gallery.folderCreate')}
                  onClick={() => { setGalleryFolderDialog({ action: 'create' }) }}>
                  <FolderPlus size={15} aria-hidden="true" />
                </button>
              </div>
              <div role="group" aria-label={tt('gallery.folders')}>
                {[{ id: null, name: tt('gallery.folderAll') }, { id: '', name: tt('gallery.folderUnfiled') }, ...galleryFolders].map(folder => (
                  <button key={folder.id ?? 'all'} type="button" className={css.galleryFilter} data-gallery-folder={folder.id ?? 'all'}
                    data-active={galleryFolderFilter === folder.id ? '' : undefined} aria-pressed={galleryFolderFilter === folder.id}
                    title={folder.name} onClick={() => { selectGalleryFolder(folder.id) }}>
                    <span className={css.galleryFolderLabel}><Folder size={14} aria-hidden="true" /><span>{folder.name}</span></span>
                    <span className={css.galleryFilterCount} aria-hidden="true">{folder.id === null ? gallery.length : galleryFolderCounts.get(folder.id) ?? 0}</span>
                  </button>
                ))}
              </div>
              <div className={css.galleryFilterDivider} />
              <div className={css.galleryFilterHeading}>{tt('gallery.categories')}</div>
              {[
                ['all', tt('gallery.all')],
                ['text', tt('mode.text')],
                ['edit', tt('mode.edit')],
                ...galleryModels.map(value => [value, value]),
              ].map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  className={css.galleryFilter}
                  data-active={galleryFilter === value ? '' : undefined}
                  onClick={() => { setGalleryFilter(value) }}
                >
                  <span>{label}</span>
                  <span className={css.galleryFilterCount}>{galleryInFolder.filter(entry => value === 'all' || value === 'text' || value === 'edit' ? (value === 'all' ? true : entry.mode === value) : entry.model === value).length}</span>
                </button>
              ))}
              <div className={css.galleryFilterDivider} />
              <div className={css.galleryFilterHeading}>{tt('gallery.ratio')}</div>
              <div className={css.galleryRatioList}>
                {(['all', '1:1', '3:4', '4:3', '16:9'] as const).map(ratio => (
                  <button key={ratio} type="button" className={css.galleryRatio} data-active={galleryRatio === ratio ? '' : undefined} onClick={() => { setGalleryRatio(ratio) }}>
                    {ratio === 'all' ? tt('gallery.all') : ratio}
                  </button>
                ))}
              </div>
              {galleryTagOptions.length > 0 ? (
                <>
                  <div className={css.galleryFilterDivider} />
                  <div className={css.galleryFilterHeading}>{tt('gallery.tags')}</div>
                  <div className={css.galleryTagFilterList}>
                    {galleryTagOptions.map(tag => (
                      <button key={tag} type="button" className={css.galleryTagFilter} data-active={galleryTagFilter === tag ? '' : undefined} onClick={() => { setGalleryTagFilter(previous => previous === tag ? null : tag) }}>
                        <span>{tag}</span>
                        <span>{gallery.filter(entry => (entry.tags ?? []).includes(tag)).length}</span>
                      </button>
                    ))}
                  </div>
                </>
              ) : null}
              <div className={css.galleryFilterNote}>{tt('gallery.filterHint')}</div>
            </div>
          ) : null}
          <div className={css.configScroll}>
            {/* generation sub-modes live inside the normal workspace */}
            {workspace === 'normal' && tab !== 'gallery' ? (
              <section className={css.card}>
                <div className={css.modeRow} role="tablist" aria-label={tt('panel.title')}>
                  <Pill active={tab === 'text'} onClick={() => { setTab('text') }} className={css.modePill}>{tt('mode.text')}</Pill>
                  <Pill active={tab === 'edit'} onClick={() => { setTab('edit') }} className={css.modePill}>{tt('mode.edit')}</Pill>
                </div>
              </section>
            ) : null}

            {workspace === 'ecommerce' ? (
              <section className={css.ecommerceWorkspace} data-ecommerce-workspace="">
                <div className={css.ecommerceSection}>
                  <header className={css.ecommerceCardHead}>
                    <h3>{tt('ecommerce.productRefTitle')}<small className={css.ecommerceSectionHint}>{tt('ecommerce.productRefHint')}</small></h3>
                    <span className={css.ecommerceCardCount}>{ecommerceAssets.filter(asset => asset.role !== 'style').length}/{MAX_ECOMMERCE_ASSETS}</span>
                  </header>
                  {ecommerceAssets.some(asset => asset.role !== 'style') ? (
                    <div className={css.ecommerceAssets}>
                      {ecommerceAssets.filter(asset => asset.role !== 'style').map(asset => (
                        <div key={asset.id} className={css.ecommerceAsset} data-ecommerce-asset="">
                          <img src={asset.dataUrl} alt={asset.name} />
                          <Select
                            value={asset.role}
                            data-ecommerce-asset-role=""
                            aria-label={tt('ecommerce.refSelect')}
                            onChange={value => setEcommerceAssets(previous => previous.map(item => item.id === asset.id ? { ...item, role: value as EcommerceAssetRole } : item))}
                          >
                            {ECOMMERCE_ASSET_ROLES.filter(role => role !== 'style').map(role => (
                              <option key={role} value={role}>{tt(`ecommerce.role.${role}` as never)}</option>
                            ))}
                          </Select>
                          <button type="button" aria-label={tt('edit.remove')} onClick={() => { setEcommerceAssets(previous => previous.filter(item => item.id !== asset.id)) }}>×</button>
                        </div>
                      ))}
                      {ecommerceAssets.filter(asset => asset.role !== 'style').length < MAX_ECOMMERCE_ASSETS ? (
                        <button
                          type="button"
                          className={css.ecommerceAssetAdd}
                          data-ecommerce-upload=""
                          title={tt('ecommerce.uploadRef')}
                          onClick={() => { ecommerceUploadRoleRef.current = 'product'; ecommerceFileInput.current?.click() }}
                          onDragOver={(event) => { event.preventDefault() }}
                          onDrop={(event) => {
                            event.preventDefault()
                            acceptEcommerceFiles(event.dataTransfer.files ?? undefined, 'product')
                          }}
                        >
                          <span aria-hidden="true">＋</span>
                          <small>{tt('ecommerce.uploadShort')}</small>
                        </button>
                      ) : null}
                    </div>
                  ) : (
                    <button
                      type="button"
                      className={css.ecommerceUploadHero}
                      data-ecommerce-upload=""
                      onClick={() => { ecommerceUploadRoleRef.current = 'product'; ecommerceFileInput.current?.click() }}
                      onDragOver={(event) => { event.preventDefault() }}
                      onDrop={(event) => {
                        event.preventDefault()
                        acceptEcommerceFiles(event.dataTransfer.files ?? undefined, 'product')
                      }}
                    >
                      <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 10V3.5"/><path d="M5.5 5.5L8 3l2.5 2.5"/><path d="M3 9.5V12a1.5 1.5 0 001.5 1.5h7A1.5 1.5 0 0013 12V9.5"/></svg>
                      <span>{tt('ecommerce.uploadRef')}</span>
                      <small>{tt('edit.uploadHint')}</small>
                    </button>
                  )}
                </div>
                <div className={css.ecommerceSection}>
                  <header className={css.ecommerceCardHead}>
                    <h3>{tt('ecommerce.styleRefTitle')}<small className={css.ecommerceSectionHint}>({tt('ecommerce.styleRefBadge')})</small></h3>
                    <span className={css.ecommerceCardCount}>{ecommerceAssets.some(asset => asset.role === 'style') ? 1 : 0}/1</span>
                  </header>
                  <p className={css.ecommerceCardHint}>{tt('ecommerce.styleRefHint')}</p>
                  {ecommerceAssets.some(asset => asset.role === 'style') ? (
                    <div className={css.ecommerceAssets}>
                      {ecommerceAssets.filter(asset => asset.role === 'style').map(asset => (
                        <div key={asset.id} className={css.ecommerceAsset} data-ecommerce-asset="">
                          <img src={asset.dataUrl} alt={asset.name} />
                          <button type="button" aria-label={tt('edit.remove')} onClick={() => { setEcommerceAssets(previous => previous.filter(item => item.id !== asset.id)) }}>×</button>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <button
                      type="button"
                      className={css.ecommerceAssetAdd}
                      data-ecommerce-upload=""
                      title={tt('ecommerce.styleRefUpload')}
                      onClick={() => { ecommerceUploadRoleRef.current = 'style'; ecommerceFileInput.current?.click() }}
                      onDragOver={(event) => { event.preventDefault() }}
                      onDrop={(event) => {
                        event.preventDefault()
                        acceptEcommerceFiles(event.dataTransfer.files ?? undefined, 'style')
                      }}
                    >
                      <span aria-hidden="true">＋</span>
                      <small>{tt('ecommerce.styleRefUpload')}</small>
                    </button>
                  )}
                </div>
                <div className={css.ecommerceSection}>
                  <label className={css.ecommerceField}>
                    <span className={css.ecommerceFieldLabel}>{tt('ecommerce.productName')}</span>
                    <input value={ecommerce.productName} placeholder={tt('ecommerce.productName')} onChange={event => setEcommerce(previous => ({ ...previous, productName: event.target.value }))} />
                  </label>
                </div>
                <div className={css.ecommerceSection}>
                  <header className={css.ecommerceCardHead}>
                    <h3>{tt('ecommerce.refInfoTitle')}<small className={css.ecommerceSectionHint}>({tt('ecommerce.optional')})</small></h3>
                    <button
                      type="button"
                      className={css.ecommerceAiButton}
                      disabled={ecommerceEnhancing}
                      title={tt('ecommerce.aiWriteHint')}
                      onClick={() => { void ecommerceEnhanceInfo() }}
                    >
                      <svg viewBox="0 0 16 16" width="11" height="11" fill="currentColor" aria-hidden="true"><path d="M8 1.5l1.4 3.6L13 6.5l-3.6 1.4L8 11.5 6.6 7.9 3 6.5l3.6-1.4z"/></svg>
                      {ecommerceEnhancing ? tt('ecommerce.aiWriting') : tt('ecommerce.aiWrite')}
                    </button>
                  </header>
                  <textarea value={ecommerce.promptInfo} placeholder={tt('ecommerce.promptInfoPlaceholder')} onChange={event => setEcommerce(previous => ({ ...previous, promptInfo: event.target.value }))} />
                </div>
                <div className={css.ecommerceSection}>
                  <h3>{tt('ecommerce.params')}</h3>
                  <div className={css.ecommerceParamGrid}>
                    <label className={css.ecommerceField}>
                      <span className={css.ecommerceFieldLabel}>{tt('ecommerce.platformLabel')}</span>
                      <Select value={ecommerce.platform} onChange={value => setEcommerce(previous => ({ ...previous, platform: value }))}><option>通用</option><option>淘宝 / 京东</option><option>Amazon</option></Select>
                    </label>
                    <label className={css.ecommerceField}>
                      <span className={css.ecommerceFieldLabel}>{tt('ecommerce.languageLabel')}</span>
                      <Select aria-label={tt('ecommerce.languageLabel')} value={ecommerce.language} onChange={value => setEcommerce(previous => ({ ...previous, language: value }))}>
                        {ECOMMERCE_COPY_LANGUAGES.map(([value, label]) => <option key={value} value={value}>{value === 'custom' ? tt('ecommerce.customLanguageOption') : label}</option>)}
                      </Select>
                      {ecommerce.language === 'custom' ? (
                        <input
                          value={ecommerce.customLanguage ?? ''}
                          maxLength={40}
                          placeholder={tt('ecommerce.customLanguagePlaceholder')}
                          aria-label={tt('ecommerce.customLanguageLabel')}
                          onChange={event => setEcommerce(previous => ({ ...previous, customLanguage: event.target.value }))}
                        />
                      ) : null}
                    </label>
                    <label className={css.ecommerceField}>
                      <span className={css.ecommerceFieldLabel}>{tt('ecommerce.categoryLabel')}</span>
                      <Select value={ecommerce.category} onChange={value => setEcommerce(previous => ({ ...previous, category: value }))}><option>通用商品</option><option>食品饮料</option><option>美妆个护</option><option>服装配饰</option><option>家居用品</option><option>3C 数码</option></Select>
                    </label>
                    <label className={css.ecommerceField}>
                      <span className={css.ecommerceFieldLabel}>{tt('ecommerce.ratioLabel')}</span>
                      <Select value={ecommerce.size} onChange={value => setEcommerce(previous => ({ ...previous, size: value }))}>{SIZES.filter(size => size !== 'auto').map(size => <option key={size}>{size}</option>)}</Select>
                    </label>
                  </div>
                </div>
                <div className={css.ecommerceSection}>
                  <h3>{tt('ecommerce.setStructure')}<small className={css.ecommerceSectionHint}>{tt('ecommerce.multiSelect')}</small></h3>
                  <div className={css.ecommerceStructureGrid}>
                    {ecommerce.slots.map(slot => (
                      <button
                        key={slot.key}
                        type="button"
                        className={css.ecommerceSlotCard}
                        data-active={slot.enabled ? '' : undefined}
                        title={`${slot.label}：${slot.description}`}
                        onClick={() => setEcommerce(previous => ({ ...previous, slots: previous.slots.map(item => item.key === slot.key ? { ...item, enabled: !item.enabled } : item) }))}
                      >
                        {slot.label}
                        {slot.enabled ? (
                          <span
                            className={css.ecommerceSlotCount}
                            title={tt('ecommerce.countHint')}
                            onClick={event => {
                              event.stopPropagation()
                              setEcommerce(previous => ({ ...previous, slots: previous.slots.map(item => item.key === slot.key ? { ...item, count: item.count >= 4 ? 1 : item.count + 1 } : item) }))
                            }}
                          >
                            {slot.count}
                          </span>
                        ) : null}
                      </button>
                    ))}
                  </div>
                  {ecommerceSlots.length > 0 ? (
                    <>
                      <button type="button" className={css.ecommerceAdvancedToggle} aria-expanded={ecommerceRefOpen} aria-controls="dsh-ecommerce-reference-settings" onClick={() => { setEcommerceRefOpen(open => !open) }}>
                        <span>{tt('ecommerce.refSettings')}</span>
                        <span className={css.ecommerceAdvancedChevron} aria-hidden="true">{ecommerceRefOpen ? '⌃' : '⌄'}</span>
                      </button>
                      {ecommerceRefOpen ? (
                        <div id="dsh-ecommerce-reference-settings" className={css.ecommerceAdvancedBody}>
                          {ecommerceSlots.map(slot => (
                            <label key={slot.key} className={css.ecommerceRefRow}>
                              <span>{slot.label}</span>
                              <Select value={slot.refRole ?? 'product'} data-ecommerce-ref-select="" aria-label={`${tt('ecommerce.refSelect')} · ${slot.label}`} onChange={value => setEcommerce(previous => ({ ...previous, slots: previous.slots.map(item => item.key === slot.key ? { ...item, refRole: value as EcommerceRefRole } : item) }))}>
                                <option value="none">{tt('ecommerce.refNone')}</option>
                                {ECOMMERCE_ASSET_ROLES.map(role => <option key={role} value={role}>{tt(`ecommerce.role.${role}` as never)}</option>)}
                              </Select>
                            </label>
                          ))}
                        </div>
                      ) : null}
                    </>
                  ) : null}
                </div>
                <div className={css.ecommerceSection}>
                  <h3>{tt('ecommerce.generation')}</h3>
                  <ModelPicker
                    groups={modeGroups}
                    value={{ channelId: modelChannelId, model }}
                    channelLabel={tt('model.channel')}
                    modelLabel={tt('model.label')}
                    channelPlaceholder={tt('model.channelPlaceholder')}
                    emptyLabel={tt('model.noEditModels')}
                    ariaLabel={tt('model.label')}
                    disabled={submitting}
                    onChange={choice => { setModelChannelId(choice.channelId); setModel(choice.model) }}
                  />
                  <div className={css.optionRow}>{activeQualities.map(option => <Pill key={option} active={activeQuality === option} onClick={() => { setQuality(option) }} className={css.optionPill}>{tt(`quality.${option}` as const)}</Pill>)}</div>
                </div>
                <input
                  ref={ecommerceFileInput}
                  type="file"
                  multiple
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  className={css.hiddenFile}
                  onChange={(event) => {
                    acceptEcommerceFiles(event.target.files ?? undefined, ecommerceUploadRoleRef.current)
                    event.target.value = ''
                  }}
                />
              </section>
            ) : null}

            {isGeneration && tab === 'edit' ? (
              <section ref={referenceSection} className={css.card}>
                <ReferenceImages images={editReferences.images} reading={editReferences.reading} limit={editLimit}
                  onPasteImages={signal => editReferences.paste(navigator.clipboard, signal)}
                  onAdd={editReferences.add} onRemove={editReferences.remove} onClear={editReferences.clear}
                  notice={referencePolicyWarning}
                  reverse={{ selectedId: reverseReference?.id ?? '', onSelect: setReverseReferenceId, onRun: reverseReferencePrompt }} />
                {editSource !== undefined ? <div className={css.referenceActions}><StudioActionButton icon={<Paintbrush />} onClick={() => setMaskEditorOpen(true)}>{tt(editMask === undefined ? 'mask.title' : 'mask.edit')}</StudioActionButton>{editMask !== undefined ? <StudioActionButton icon={<X />} onClick={() => setEditMask(undefined)}>{tt('mask.remove')}</StudioActionButton> : null}</div> : null}
              </section>
            ) : null}

                {/* prompt (normal workspace only — ecommerce has its own form) */}
                {isGeneration ? (<>
                <section className={css.card}>
              <div className={css.promptBox}>
                <textarea
                  ref={promptInput}
                  className={css.prompt}
                  value={prompt}
                  placeholder={tt('prompt.placeholder')}
                  onChange={(event) => { setPrompt(event.target.value) }}
                />
                {/* The composer column is narrow: open the prompt full-window
                    instead of asking the user to drag a resize handle. */}
                <button
                  type="button"
                  className={css.promptExpand}
                  data-prompt-expand=""
                  title={tt('prompt.expandHint')}
                  aria-label={tt('prompt.expand')}
                  onClick={() => { setPromptEditorOpen(true) }}
                >
                  <Maximize2 size={13} strokeWidth={1.9} aria-hidden="true" />
                </button>
              </div>
              <div className={css.promptFooter}>
                <button type="button" className={css.promptClear} data-clear-prompt="" disabled={prompt === '' || enhancing} onClick={() => { setPrompt(''); promptInput.current?.focus() }}>{tt('prompt.clear')}</button>
                <button
                  type="button"
                  className={css.enhanceButton}
                  disabled={prompt.trim() === '' || enhancing}
                  title={tt('prompt.enhanceHint')}
                  onClick={() => { void enhanceCurrentPrompt() }}
                >
                  {enhancing ? tt('prompt.enhancing') : tt('prompt.enhance')}
                </button>
                <span
                  className={css.promptCount}
                  data-over={promptOverLimit ? '' : undefined}
                  title={promptOverLimit ? tt('prompt.overLimit', { limit: promptLimit ?? 0 }) : undefined}
                >
                  {promptLimit === null
                    ? tt('prompt.count', { count: prompt.length })
                    : tt('prompt.countLimit', { count: prompt.length, limit: promptLimit })}
                </span>
              </div>
            </section>

            {/* parameters */}
            <section className={css.card}>
              <div className={css.paramGroup}>
                <span className={css.paramLabel}>{tt('params.size')}</span>
                <div className={css.optionGrid}>
                  {activeSizes.map(option => (
                    <Pill
                      key={option}
                      active={activeSize === option}
                      onClick={() => { setSize(option) }}
                      className={css.optionPill}
                    >
                      {SIZE_KEYS[option] === undefined ? option : tt(SIZE_KEYS[option])}
                    </Pill>
                  ))}
                </div>
              </div>
              <div className={css.paramGroup}>
                <span className={css.paramLabel}>{tt('params.quality')}</span>
                <div className={css.optionRow}>
                  {activeQualities.map(option => (
                    <Pill
                      key={option}
                      active={activeQuality === option}
                      onClick={() => { setQuality(option) }}
                      className={css.optionPill}
                    >
                      {tt(`quality.${option}` as const)}
                    </Pill>
                  ))}
                </div>
              </div>
              <div className={css.paramGroup}>
                <span className={css.paramLabel}>{tt('params.count')}</span>
                <div className={css.optionRow}>
                  {[1, 2, 3, 4].map(option => (
                    <Pill
                      key={option}
                      active={count === option}
                      onClick={() => { setCount(option) }}
                      className={css.optionPill}
                    >
                      {tt(`count.${option === 1 ? 'one' : option === 2 ? 'two' : option === 3 ? 'three' : 'four'}` as const)}
                    </Pill>
                  ))}
                </div>
              </div>
              <div className={css.paramGroup}>
                <span className={css.paramLabel}>{tt('params.detail')}</span>
                <div className={css.optionRow}>
                  {DETAILS.map(option => (
                    <Pill
                      key={option === '' ? 'auto' : option}
                      active={detail === option}
                      onClick={() => { setDetail(option) }}
                      className={css.optionPill}
                    >
                      {tt(option === '' ? 'detail.auto' : option === 'standard' ? 'detail.standard' : 'detail.high')}
                    </Pill>
                  ))}
                </div>
                <span className={css.paramHint}>{tt('detail.hint')}</span>
              </div>
            </section>
            </>) : null}
          </div>

          {/* footer: model + generate — a fixed sibling of the scroll area, so
              it never overlaps the cards scrolling above it. */}
            <section className={css.footer}>
            {workspace === 'ecommerce' ? (
              <div className={css.ecommerceFooterBody}>
                {ecommercePreview ? (
                  <>
                    <div className={css.ecommercePlanMini}>
                      <strong>{tt('ecommerce.planTitle', { count: ecommerceTotal })}</strong>
                      <div className={css.ecommercePlanList}>
                        {ecommerceSlots.map(slot => <div key={slot.key}><span>{slot.label}</span><span>×{slot.count}</span></div>)}
                      </div>
                      <div className={css.ecommercePlanNote}>{tt('ecommerce.anchorNote')}</div>
                      {ecommerceAssets.length === 0 ? <div className={css.ecommercePlanWarn}>{tt('ecommerce.noAssetWarn')}</div> : null}
                    </div>
                    <Button variant="primary" size="md" className={css.ecommercePrimaryAction} disabled={ecommerceGenerateDisabled} onClick={() => { void handleEcommerceGenerate() }}>{ecommerceGenerating ? tt('generating') : tt('ecommerce.confirm')}</Button>
                    <button type="button" className={css.ecommercePlanBack} onClick={() => { setEcommercePreview(false) }}>{tt('gallery.tagsCancel')}</button>
                  </>
                ) : (
                  <>
                    <span className={css.ecommerceFooterHint}>{ecommerceTotal > 0 ? tt('ecommerce.footerReady', { count: ecommerceTotal }) : tt('ecommerce.footerEmpty')}</span>
                    <Button variant="primary" size="md" className={css.ecommercePrimaryAction} disabled={ecommerce.productName.trim() === '' || ecommerceTotal === 0} onClick={() => setEcommercePreview(true)}>{tt('ecommerce.preview')}</Button>
                  </>
                )}
              </div>
            ) : null}
            {isGeneration ? <label className={css.modelWrap}>
              <span className={css.modelLabel}>{tt('model.channel')} / {tt('model.label')}</span>
              <ModelPicker
                groups={modeGroups}
                value={{ channelId: modelChannelId, model }}
                channelLabel={tt('model.channel')}
                modelLabel={tt('model.label')}
                channelPlaceholder={tt('model.channelPlaceholder')}
                emptyLabel={tt('model.noEditModels')}
                ariaLabel={tt('model.label')}
                disabled={submitting}
                onChange={choice => { setModelChannelId(choice.channelId); setModel(choice.model) }}
              />
            </label> : null}
            {isGeneration ? <div className={css.compareControl}>
              <button
                type="button"
                className={css.compareTrigger}
                data-compare-open=""
                aria-haspopup="dialog"
                aria-expanded={compareDrawerOpen}
                onClick={openCompareDrawer}
              >
                <SlidersHorizontal size={14} aria-hidden="true" />
                <span>{tt('compare.enable')}</span>
                {compareEnabled && compareModels.length > 0 ? <span className={css.compareTriggerCount}>{compareModels.length}</span> : null}
              </button>
            </div> : null}
            {isGeneration ? <StudioActionButton
              variant="primary"
              icon={<Sparkles />}
              className={css.generateButton}
              disabled={generateDisabled}
              onClick={() => { void handleGenerate() }}
            >
              {generating ? (
                <span className={css.generateInner}>
                  <span className={css.spinner} />
                  {tt('generating')}
                </span>
              ) : tt('generate')}
              </StudioActionButton> : null}
            </section>
          </aside>

          <div className={css.reverseWorkspaceHost} hidden={workspace !== 'reverse'}>
            <ReversePromptWorkspace api={api} active={workspace === 'reverse'} file={reverseTarget?.file ?? null}
              onFile={file => setReverseTarget({ id: newComparisonId(), file, reference: false })}
              ready={promptReady} onSettings={() => openSettingsGuide('enhancement')}
              onUse={text => {
                setConfigCollapsed(false)
                if (reverseTarget?.destination === 'ecommerce') {
                  setWorkspace('ecommerce')
                  setEcommerce(current => ({ ...current, promptInfo: text }))
                  setEcommercePreview(false)
                } else {
                  openTab(reverseTarget?.reference ? 'edit' : reverseTarget?.destination ?? 'text')
                  setPrompt(text)
                }
                setError(null)
                if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(() => { promptInput.current?.focus() })
              }} />
          </div>

          {workspace === 'canvas' ? (
            <CanvasWorkspace
              api={api}
              modelGroups={modelGroups}
              defaultChannelId={defaultChannelId}
              connected={connected}
              connectedChannelIds={connectedChannelIds}
              referenceLimitFor={referenceLimitFor}
              promptReady={promptReady}
              history={history}
              gallery={gallery}
              tasks={tasks}
              importRequest={canvasImportRequest}
              onImportRequestHandled={() => { setCanvasImportRequest(undefined) }}
              onOpenSettings={(kind = 'generation') => { openSettingsGuide(kind) }}
            />
          ) : null}

          {/* ------------------------------------------------------- canvas */}
          <section
            className={css.canvas}
            data-gallery={isGallery ? 'true' : undefined}
            data-template-gutter={workspace === 'ecommerce' || (isGeneration && !liveBoardCurrent) ? '' : undefined}
          >
          {isGallery ? (
            <div className={css.galleryWorkspace}>
              <header className={css.galleryToolbar}>
                <div>
                  <div className={css.galleryFolderTitle}>
                    <h3 className={css.galleryHeading} title={currentGalleryFolder?.name}>
                      {currentGalleryFolder?.name ?? tt(galleryFolderFilter === '' ? 'gallery.folderUnfiled' : 'gallery.all')}
                    </h3>
                    {currentGalleryFolder === undefined ? null : <>
                      <button type="button" className={css.galleryFolderIcon} disabled={galleryAdding}
                        aria-label={tt('gallery.folderRename')} title={tt('gallery.folderRename')}
                        onClick={() => { setGalleryFolderDialog({ action: 'rename', folder: currentGalleryFolder }) }}>
                        <Pencil size={14} aria-hidden="true" />
                      </button>
                      <button type="button" className={css.galleryFolderIcon} disabled={galleryAdding}
                        aria-label={tt('gallery.folderRemove')} title={tt('gallery.folderRemove')}
                        onClick={() => { setGalleryFolderDialog({ action: 'remove', folder: currentGalleryFolder }) }}>
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    </>}
                  </div>
                  <span className={css.galleryCount}>{tt('gallery.count', { count: filteredGallery.length })}</span>
                </div>
                <div className={css.galleryToolbarActions}>
                  <input className={css.gallerySearch} value={galleryQuery} onChange={event => { setGalleryQuery(event.target.value) }} placeholder={tt('gallery.search')} aria-label={tt('gallery.search')} />
                  <button type="button" className={css.gallerySelectMode} disabled={galleryAdding} title={tt('gallery.uploadHint')} onClick={() => galleryUploadRef.current?.click()}>{galleryAdding ? '…' : tt('gallery.upload')}</button>
                  <input
                    ref={galleryUploadRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    multiple
                    hidden
                    onChange={event => {
                      const files = [...(event.target.files ?? [])]
                      event.target.value = ''
                      if (files.length > 0) void uploadGalleryFiles(files)
                    }}
                  />
                  <button type="button" className={css.gallerySelectMode} data-active={gallerySelecting ? '' : undefined} aria-pressed={gallerySelecting} onClick={() => { setGallerySelecting(previous => !previous) }}>
                    {gallerySelecting ? tt('gallery.selectionDone') : tt('gallery.select')}
                  </button>
                  <div className={css.galleryViewToggle} role="group" aria-label={tt('gallery.viewMode')}>
                    <button type="button" data-active={galleryView === 'masonry' ? '' : undefined} onClick={() => { setGalleryView('masonry') }} title={tt('gallery.masonry')}>
                      <span aria-hidden="true">▦</span> {tt('gallery.masonry')}
                    </button>
                    <button type="button" data-active={galleryView === 'grid' ? '' : undefined} onClick={() => { setGalleryView('grid') }} title={tt('gallery.grid')}>
                      <span aria-hidden="true">▤</span> {tt('gallery.grid')}
                    </button>
                  </div>
                  <Select variant="toolbar" className={css.gallerySort} value={gallerySort} onChange={value => { setGallerySort(value as 'newest' | 'oldest') }} aria-label={tt('gallery.sort')}>
                    <option value="newest">{tt('gallery.newest')}</option>
                    <option value="oldest">{tt('gallery.oldest')}</option>
                  </Select>
                  <button type="button" className={css.galleryClear} data-gallery-open-folder="" title={tt('gallery.openFolderHint')} onClick={() => { void api.openDataFolder('gallery') }}>{tt('gallery.openFolder')}</button>
                  {gallery.length > 0 ? <button type="button" className={css.galleryClear} data-gallery-clear="" onClick={() => { void clearGalleryAll() }}>{tt('gallery.clear')}</button> : null}
                </div>
              </header>
              {selectedGalleryIds.size > 0 ? (
                <section className={css.gallerySelectionBar} aria-label={tt('gallery.selected', { count: selectedGalleryIds.size })}>
                  <strong>{tt('gallery.selected', { count: selectedGalleryIds.size })}</strong>
                  <input className={css.galleryTagInput} value={galleryTagInput} onChange={event => { setGalleryTagInput(event.target.value) }} placeholder={tt('gallery.tagsPlaceholder')} aria-label={tt('gallery.tagsPlaceholder')} />
                  <button type="button" className={css.galleryBulkButton} disabled={galleryAdding || galleryTagInput.trim() === ''} onClick={() => { void applyGalleryTags() }}>{tt('gallery.tagsApply')}</button>
                  <button type="button" className={css.galleryBulkButton} disabled={galleryAdding}
                    onClick={() => { setGalleryFolderDialog({ action: 'move', entryIds: [...selectedGalleryIds] }) }}>
                    {tt('gallery.folderMove')}
                  </button>
                  <button type="button" className={css.galleryBulkButton} onClick={downloadGalleryImages}>{tt('gallery.downloadSelected')}</button>
                  <button type="button" className={css.galleryBulkButton} onClick={exportGalleryJson}>{tt('gallery.exportJson')}</button>
                  <button type="button" className={css.gallerySelectionClear} onClick={clearGallerySelection}>{tt('gallery.selectionClear')}</button>
                </section>
              ) : null}
              {filteredGallery.length === 0 ? (
                <div className={css.historyEmpty}>{tt(galleryFolderFilter === null ? 'gallery.empty' : 'gallery.folderEmpty')}</div>
              ) : (
                <div className={css.galleryMasonry} data-view={galleryView}>
                  {filteredGallery.map(entry => {
                    const image = entry.images[0]
                    if (image === undefined) return null
                    return (
                      <article key={entry.id} className={css.galleryCard} data-selected={selectedGalleryIds.has(entry.id) ? '' : undefined}>
                        <label className={css.gallerySelect} title={tt('gallery.select')}>
                          <input type="checkbox" checked={selectedGalleryIds.has(entry.id)} onChange={() => { setGallerySelecting(true); toggleGallerySelection(entry.id) }} />
                        </label>
                        <button type="button" className={css.galleryImageButton} data-selecting={gallerySelecting ? '' : undefined} onClick={() => { if (gallerySelecting) toggleGallerySelection(entry.id); else void viewGalleryEntry(entry) }} title={gallerySelecting ? tt('gallery.select') : tt('preview.open')}>
                          <CachedThumb api={api} kind="gallery" imageRef={image} className={css.galleryImage} alt={entry.prompt} />
                          <GenerationDurationBadge durationMs={image.durationMs} />
                          <span className={css.galleryBadge}>{entry.mode === 'edit' ? tt('mode.edit') : tt('mode.text')}</span>
                        </button>
                        <div className={css.galleryCardActions}>
                          <button
                            type="button"
                            className={css.galleryCardAction}
                            data-gallery-add-conversation=""
                            disabled={conversationBusy}
                            title={tt('conversation.addHint')}
                            onClick={(event) => { event.stopPropagation(); void addGalleryEntryToConversation(entry) }}
                          >
                            <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 4.5h10v7H3z"/><path d="M5.5 2.5h5M8 6v4M6 8h4"/></svg>
                            {galleryConversationAddingId === entry.id || conversationAttachment.busyKey === `gallery:${entry.id}` ? tt('conversation.adding') : tt('conversation.add')}
                          </button>
                          <button
                            type="button"
                            className={css.galleryCardAction}
                            data-gallery-add-canvas=""
                            title={tt('canvas.addToCanvas')}
                            onClick={(event) => { event.stopPropagation(); addEntryToCanvas('gallery', entry.id, 0) }}
                          >
                            <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="11" rx="1.5" /><path d="M5 8h6M8 5v6" /></svg>
                            {tt('canvas.addToCanvas')}
                          </button>
                        </div>
                        <div className={css.galleryCardFooter}>
                          <span className={css.galleryAvatar}>{entry.model.toLowerCase().startsWith('nanobanana') ? 'N' : entry.model.toLowerCase().startsWith('seedream') ? 'S' : entry.model.startsWith('grok') ? 'G' : 'D'}</span>
                          <span className={css.galleryCardInfo}>
                            <strong>{entry.prompt || tt('gallery.untitled')}</strong>
                            <small>{entry.model} · {normalizeSize(entry.size)} · {formatTime(entry.createdAt)}</small>
                            <span className={css.galleryTags}>
                              {(entry.tags ?? []).map(tag => <button key={tag} type="button" onClick={() => { setGalleryTagFilter(tag) }}>{tag}</button>)}
                              <button type="button" className={css.galleryTagEdit} onClick={() => { startEditingGalleryTags(entry) }} title={tt('gallery.editTags')}>{tt('gallery.tagsEditShort')}</button>
                            </span>
                          </span>
                          <button type="button" className={css.galleryRemove} disabled={galleryAdding} onClick={() => { void deleteGalleryEntry(entry.id) }} title={tt('gallery.delete')}>×</button>
                        </div>
                        {editingGalleryTagsId === entry.id ? (
                          <form className={css.galleryTagEditor} onSubmit={event => { event.preventDefault(); void saveGalleryTags(entry.id) }}>
                            <input value={galleryTagEditInput} onChange={event => { setGalleryTagEditInput(event.target.value) }} placeholder={tt('gallery.tagsPlaceholder')} aria-label={tt('gallery.tagsPlaceholder')} autoFocus />
                            <button type="submit" disabled={galleryAdding}>{tt('gallery.tagsSave')}</button>
                            <button type="button" onClick={() => { setEditingGalleryTagsId(null); setGalleryTagEditInput('') }}>{tt('gallery.tagsCancel')}</button>
                          </form>
                        ) : null}
                      </article>
                    )
                  })}
                </div>
              )}
            </div>
          ) : null}
          {workspace === 'ecommerce' && ecommercePreview ? (
            <div className={css.ecommercePromptPreview} data-ecommerce-preview="">
              <header className={css.ecommerceResultsHeader}>
                <div>
                  <h3>{tt('ecommerce.previewBoardTitle')}</h3>
                  <span>{tt('ecommerce.previewBoardHint')}</span>
                </div>
                <div className={css.ecommerceResultsActions}>
                  <button type="button" className={css.galleryBulkButton} onClick={() => { setEcommercePreview(false) }}>{tt('gallery.tagsCancel')}</button>
                </div>
              </header>
              <div className={css.ecommercePromptList}>
                {ecommerceSlots.filter(slot => slot.enabled).flatMap(slot => Array.from({ length: slot.count }, (_, index) => {
                  const key = `${slot.key}-${index + 1}`
                  const override = ecommerce.promptOverrides?.[key] ?? ''
                  const edited = override.trim() !== ''
                  return (
                    <div key={key} className={css.ecommercePromptCard}>
                      <header>
                        <span className={css.ecommercePromptBadge}>{slot.label}{slot.count > 1 ? ` · 第 ${index + 1} 张` : ''}</span>
                        <div className={css.ecommercePromptActions}>
                          {edited ? (
                            <button
                              type="button"
                              className={css.galleryBulkButton}
                              onClick={() => setEcommerce(previous => {
                                const overrides = { ...previous.promptOverrides }
                                delete overrides[key]
                                return { ...previous, promptOverrides: overrides }
                              })}
                            >
                              {tt('ecommerce.promptReset')}
                            </button>
                          ) : (
                            <span className={css.ecommercePromptAuto}>{tt('ecommerce.promptAutoHint')}</span>
                          )}
                          <button
                            type="button"
                            className={css.ecommercePromptPolish}
                            disabled={ecommercePolishingKey !== null}
                            onClick={() => { void polishEcommercePrompt(slot, index, key) }}
                          >
                            {ecommercePolishingKey === key ? tt('ecommerce.promptPolishing') : tt('ecommerce.promptPolish')}
                          </button>
                        </div>
                      </header>
                      <textarea
                        value={edited ? override : ecommerceSlotPrompt(ecommerce, slot, index)}
                        onChange={event => setEcommerce(previous => ({ ...previous, promptOverrides: { ...previous.promptOverrides, [key]: event.target.value } }))}
                        rows={5}
                      />
                    </div>
                  )
                }))}
              </div>
            </div>
          ) : workspace === 'ecommerce' ? (
            <div className={css.ecommerceResults} data-ecommerce-results="">
              <header className={css.ecommerceResultsHeader}>
                <div>
                  <h3>{tt('ecommerce.results.title')}</h3>
                  {ecommerceRestored !== null && ecommerceRestored.projectId === ecommerceProjectId && ecommerceRestored.projectName !== '' ? (
                    <span>{ecommerceRestored.projectName}</span>
                  ) : null}
                  {ecommerceMergedItems.length > 0 ? (
                    <span>
                      {tt('ecommerce.results.progress', { done: ecommerceDoneCount, total: ecommerceMergedItems.length })}
                      {ecommerceFailedCount > 0 ? ` · ${tt('ecommerce.results.failed', { count: ecommerceFailedCount })}` : ''}
                    </span>
                  ) : null}
                  {ecommerceAnchor !== null ? <span data-ecommerce-anchor="">{tt('ecommerce.anchorPending')}</span> : null}
                </div>
                <div className={css.ecommerceResultsActions}>
                  {ecommerceMergedItems.length > 0 ? <button type="button" className={css.galleryBulkButton} data-ecommerce-export="" onClick={exportEcommerceManifest}>{tt('ecommerce.results.export')}</button> : null}
                  <button type="button" className={css.galleryBulkButton} data-ecommerce-new="" onClick={newEcommerceProduct}>{tt('ecommerce.results.newProduct')}</button>
                </div>
              </header>
              {ecommerceMergedItems.length === 0 ? (
                <div className={css.ecommerceResultsEmpty}>{tt('ecommerce.results.empty')}</div>
              ) : (
                <div className={css.ecommerceGroups} data-split={ecommerceMainGroup !== null ? 'true' : undefined}>
                  {ecommerceMainGroup !== null ? renderEcommerceGroup(ecommerceMainGroup, true) : null}
                  <div className={css.ecommerceGroupsSide}>
                    {ecommerceSideGroups.map(group => renderEcommerceGroup(group))}
                  </div>
                </div>
              )}
            </div>
          ) : null}
          {!isGallery && tasks.length > 0 ? (
            <section className={css.taskTray} data-open={taskTrayOpen ? 'true' : 'false'} aria-label={tt('tasks.title')}>
              <header className={css.taskTrayHeader}>
                <button type="button" className={css.taskTrayToggle} aria-expanded={taskTrayOpen} onClick={() => { setTaskTrayOpen(open => !open) }}>
                  <span>{tt('tasks.title')}</span>
                  <span className={css.taskTrayCount}>{activeTasks.length}</span>
                  <span className={css.taskTrayChevron} aria-hidden="true">{taskTrayOpen ? '⌃' : '⌄'}</span>
                </button>
                {taskTrayOpen ? <button type="button" className={css.taskTrayClose} aria-label={tt('preview.close')} onClick={() => { setTaskTrayOpen(false) }}>×</button> : null}
                {/* #38: "the request never arrived and there is nowhere to look".
                    This is that place: every attempt, with its address and status. */}
                <button
                  type="button"
                  className={css.taskTrayDiagnostics}
                  aria-pressed={diagnosticsOpen}
                  title={tt('diagnostics.hint')}
                  onClick={() => { setDiagnosticsOpen(open => !open) }}
                >
                  {tt('diagnostics.open')}
                </button>
              </header>
              <div className={css.taskRows}>
                {tasks.slice(0, 5).map(task => (
                  <div key={task.id} className={css.taskRow} data-status={task.status}>
                    <span className={css.taskStatus}>{tt(`tasks.${task.status}` as never)}</span>
                    <span className={css.taskPrompt}>{task.request.prompt}</span>
                    {(task.status === 'queued' || task.status === 'running') ? <button type="button" onClick={() => { void api.taskCancel(task.id) }}>{tt('tasks.cancel')}</button> : null}
                    {task.status === 'failed' || task.status === 'cancelled' ? <button type="button" onClick={() => { void api.taskRetry(task.id) }}>{tt('tasks.retry')}</button> : null}
                    {/* #38: a bare "失败" told the reporter nothing. Show WHY inline. */}
                    {task.error !== undefined && task.error !== '' ? (
                      <p className={css.taskError} role="status">{task.error}</p>
                    ) : null}
                  </div>
                ))}
              </div>
            </section>
          ) : null}
          {workspace === 'normal' && tab !== 'gallery' && comparison !== null ? (
            <section className={css.comparisonBoard} aria-label={tt('compare.title')}>
              <header><div><strong>{tt('compare.title')}</strong><span>{comparisonResults.length} / {comparisonTasks.length}{generating ? ` · ${tt('canvas.elapsed', { seconds: elapsed })}` : ''}</span></div><button type="button" disabled={comparisonResults.length === 0} onClick={() => { setComparisonFullscreen(true) }}>{tt('compare.fullscreen')}</button></header>
              <div className={css.comparisonGrid}>
                {comparisonTasks.map(task => {
                  const taskImages = task.result?.images ?? []
                  const image = taskImages[0]
                  return (
                    <article key={task.id} data-comparison-task={task.id} data-task-status={task.status}>
                      <strong>{task.request.model}</strong>
                      {image !== undefined ? (
                        <button
                          type="button"
                          className={css.comparisonImageButton}
                          title={tt('preview.open')}
                          onClick={() => { openPreview(taskImages, 0, task.request.prompt) }}
                        >
                          <img src={srcOf(image)} alt={task.request.model} onContextMenu={event => openImageMenu(event, image, task.request)} />
                          <GenerationDurationBadge durationMs={image.durationMs} />
                        </button>
                      ) : task.status === 'queued' || task.status === 'running' ? (
                        <div className={css.comparisonPending} role="status">
                          <GenerationLoading
                            compact
                            title={tt(task.status === 'queued' ? 'canvas.queued' : 'canvas.generating')}
                            hint={tt('canvas.elapsed', { seconds: Math.max(0, Math.floor((Date.now() - (task.startedAt ?? task.createdAt)) / 1000)) })}
                          />
                        </div>
                      ) : <span>{tt(`tasks.${task.status}` as never)}</span>}
                      {image ? <button type="button" className={css.comparisonPpt} data-reverse-prompt="" onClick={() => { openReversePrompt(image) }}>{tt('prompt.reverse.action')}</button> : null}
                    </article>
                  )
                })}
              </div>
            </section>
          ) : null}
          {liveBoardCurrent && studioRun !== null && isGeneration ? <div className={css.liveBoardWheel} data-history-wheel=""><StudioResults key={studioRun.id} run={studioRun} tasks={tasks} groups={modeGroups} busy={studioBusy} privacyMode={privacyMode}
            onRetry={slot => { void retryStudioSlot(studioRun, slot) }} onAppend={choice => { void appendStudioModel(studioRun, choice) }}
            onPreview={(images, index) => openPreview(images, index, studioRun.prompt)} onCopy={image => { void copyImage(image) }}
            onShare={privacyMode ? undefined : setShareImage}
            onGalleryFolder={(image, source) => { setGalleryFolderDialog({ action: 'save', image, source }) }}
            onGallery={(image, request) => { void addToGallery(image, request) }} onConversation={image => { void addImageToConversation(image, 0) }}
            onEdit={(image, request) => continueEditing(image, request)} onReverse={image => openReversePrompt(image)}
            toolbarAction={<TemplateLibraryButton placement="toolbar" expanded={libraryOpen} onClick={() => { setLibraryOpen(true) }} />} /></div> : null}
          {historyLoading && isGeneration ? <div className={css.canvasState} data-history-loading="" role="status">{tt('canvas.loading')}</div> : null}
          {!liveBoardCurrent && !historyLoading && generating && comparison === null && isGeneration ? (
            <div className={`${css.canvasState} ${css.generationState}`} data-generation-state={activeTask?.status ?? 'submitting'} role="status">
              <GenerationLoading
                title={submitting && activeTask === undefined
                  ? tt('canvas.submitting')
                  : activeTask?.status === 'queued'
                    ? tt('canvas.queued')
                    : tt('canvas.generating')}
                hint={activeTask?.status === 'queued'
                  ? tt('canvas.queueHint', { count: activeTasks.length })
                  : tt('canvas.elapsed', { seconds: elapsed })}
              />
            </div>
          ) : null}

          {error !== null ? (
            <div className={css.canvasError} role="alert">{tt('canvas.error', { error })}</div>
          ) : null}

          {!liveBoardCurrent && isGeneration && !historyLoading && !generating && !error && images.length === 0 ? (
            <InspirationGallery
              api={api}
              onUse={(text) => {
                setPrompt(text)
                setError(null)
              }}
            />
          ) : null}

          {!liveBoardCurrent && isGeneration && !historyLoading && !generating && images.length > 0 ? (
            <div className={css.canvasBody} data-history-wheel="">
              <div className={css.canvasMeta}>
                <span>{tt('canvas.images', { count: images.length })}</span>
                {viewingEntry !== null || viewingGalleryEntry !== null ? (
                  <span className={css.canvasHistoryTag}>
                    {viewingEntry !== null
                      ? tt('history.viewing', { time: formatTime(viewingEntry.createdAt) })
                      : tt('gallery.viewing', { time: formatTime(viewingGalleryEntry!.createdAt) })}
                  </span>
                ) : null}
              </div>
              <ResultSheet items={images.map((image, index) => ({ key: index, image }))} renderCard={(index, size, onImageLoad) => {
                const image = images[index]!
                return (
                  <figure
                    className={css.imageCard}
                    data-result-card=""
                    role="button"
                    tabIndex={0}
                    title={tt('preview.open')}
                    onClick={() => { openPreview(images, index, viewingEntry?.prompt ?? viewingGalleryEntry?.prompt) }}
                    onKeyDown={(event) => {
                      if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                        event.preventDefault()
                        openPreview(images, index, viewingEntry?.prompt ?? viewingGalleryEntry?.prompt)
                      }
                    }}
                  >
                    <div className={css.imageMedia} data-result-media="">
                      <img
                        className={css.image}
                        src={srcOf(image)}
                        alt={image.revisedPrompt ?? `${tt('panel.title')} ${index + 1}`}
                        onLoad={event => onImageLoad(event.currentTarget)}
                        onContextMenu={event => openImageMenu(event, image, viewingEntry ?? viewingGalleryEntry ?? undefined)}
                      />
                      <button type="button" className={resultCss.moreButton} data-result-menu=""
                        aria-label={tt('result.more')} title={tt('result.more')}
                        onClick={event => openImageMenu(event, image, viewingEntry ?? viewingGalleryEntry ?? undefined, { fromButton: true })}>
                        <MoreHorizontal size={15} aria-hidden="true" />
                      </button>
                      <div className={resultCss.mediaCorner}>
                        <button
                          type="button"
                          className={resultCss.cardDownload}
                          data-result-download=""
                          aria-label={tt('download')}
                          title={tt('download')}
                          onClick={(event) => { event.stopPropagation(); downloadImage(image, `dsh-image-${index + 1}`) }}
                        >
                          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 3v6.5" /><path d="M5.2 7.2 8 10l2.8-2.8" /><path d="M3.4 12.6h9.2" /></svg>
                        </button>
                        <GenerationDurationBadge durationMs={image.durationMs} />
                      </div>
                    </div>
                    <ImageResultMeta image={image} size={size} model={image.model ?? viewingEntry?.model} channel={image.channel ?? viewingEntry?.channel} />
                    {image.revisedPrompt !== undefined ? (
                      <figcaption className={css.imageCaption} title={image.revisedPrompt}>
                        {tt('revisedPrompt', { prompt: image.revisedPrompt })}
                      </figcaption>
                    ) : null}
                    <span className={css.zoomHint}>
                      <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="7" cy="7" r="4"/><path d="M13 13l-3.2-3.2"/><path d="M7 5.4v3.2M5.4 7h3.2"/></svg>
                      {tt('preview.open')}
                    </span>
                  </figure>
                )
              }} />
            </div>
          ) : null}
          {workspace === 'ecommerce' || (isGeneration && !liveBoardCurrent) ? <TemplateLibraryButton expanded={libraryOpen} onClick={() => setLibraryOpen(true)} /> : null}
          </section>
        </div>

      </div>

      {sidebarHistoryHost !== null && historyPanel !== null
        ? createPortal(historyPanel, sidebarHistoryHost)
        : null}

      {/* ------------------------------------------------ template library */}
      {maskEditorOpen && editSource !== undefined ? <MaskEditor src={editSource} onClose={() => setMaskEditorOpen(false)} onApply={mask => { setEditMask(mask); setMaskEditorOpen(false) }} /> : null}
      {libraryOpen ? (
        <TemplateLibrary
          api={api}
          privacyMode={privacyMode}
          anchor={generationRef.current}
          hasExistingPrompt={prompt.trim() !== ''}
          appendOnly={workspace === 'ecommerce'}
          onClose={() => { setLibraryOpen(false) }}
          onUse={(text, mode) => {
            if (workspace === 'ecommerce') {
              setEcommerce(current => ({ ...current, promptInfo: mergeTemplatePrompt(current.promptInfo, text, 'append') }))
              setEcommercePreview(false)
            } else {
              if (tab === 'gallery') openTab('text')
              setPrompt(current => mergeTemplatePrompt(current, text, mode))
            }
            setError(null)
            setLibraryOpen(false)
          }}
        />
      ) : null}

      {configGuide !== null ? (
        <div className={css.configGuide} role="dialog" aria-modal="true" aria-label={tt(`config.${configGuide}Title` as never)}>
          <div className={css.configGuideBody}>
            <strong>{tt(`config.${configGuide}Title` as never)}</strong>
            <span>{tt(`config.${configGuide}Hint` as never)}</span>
            <button type="button" onClick={() => { setConfigGuide(null) }}>{tt('preview.close')}</button>
          </div>
        </div>
      ) : null}

      {comparisonFullscreen && comparison !== null ? createPortal(
        <div className={css.comparisonFullscreen} data-imagegen-private={privacyMode ? 'true' : undefined} role="dialog" aria-modal="true" aria-label={tt('compare.title')} onClick={() => { setComparisonFullscreen(false) }}>
          <button type="button" className={css.lightboxClose} aria-label={tt('preview.close')} onClick={() => { setComparisonFullscreen(false) }}>×</button>
          <button type="button" className={css.fullscreenPrivacy} aria-pressed={privacyMode} title={tt('image.privacyHint')} onClick={event => { event.stopPropagation(); setPrivacyMode(value => !value) }}>{tt(privacyMode ? 'image.show' : 'image.hide')}</button>
          <div className={css.comparisonFullscreenGrid} onClick={event => { event.stopPropagation() }}>
            {comparisonResults.map(task => (
              <figure key={task.id}><figcaption>{task.request.model}</figcaption>{task.result!.images.map((image, index) => (
                <div key={index} className={css.comparisonFullscreenImage}>
                  <img src={srcOf(image)} alt={task.request.model} onContextMenu={event => openImageMenu(event, image, task.request)} />
                  <GenerationDurationBadge durationMs={image.durationMs} />
                </div>
              ))}</figure>
            ))}
          </div>
        </div>, document.body) : null}

      {/* -------------------------------------------------- preview overlay */}
      {preview !== null && previewImage !== null
        ? createPortal(
          <div
            className={css.lightbox}
            data-imagegen-private={privacyMode ? 'true' : undefined}
            role="dialog"
            aria-modal="true"
            aria-label={tt('preview.title')}
            onClick={closePreview}
          >
            <button type="button" className={css.lightboxClose} aria-label={tt('preview.close')} title={tt('preview.close')} onClick={closePreview}>
              <svg viewBox="0 0 16 16" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>
            </button>
            {preview.images.length > 1 ? (
              <>
                <button type="button" className={css.lightboxNav} data-dir="prev" aria-label={tt('preview.prev')} onClick={(event) => { event.stopPropagation(); stepPreview(-1) }}>
                  <svg viewBox="0 0 16 16" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 3l-5 5 5 5"/></svg>
                </button>
                <button type="button" className={css.lightboxNav} data-dir="next" aria-label={tt('preview.next')} onClick={(event) => { event.stopPropagation(); stepPreview(1) }}>
                  <svg viewBox="0 0 16 16" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 3l5 5-5 5"/></svg>
                </button>
              </>
            ) : null}
            <figure className={css.lightboxFigure} onClick={(event) => { event.stopPropagation() }}>
              <div
                ref={previewStage}
                className={css.lightboxStage}
                data-pan={previewScale > 1 ? '' : undefined}
                data-panning={previewPanning ? '' : undefined}
                onPointerDown={startPreviewPan}
                onPointerMove={movePreviewPan}
                onPointerUp={endPreviewPan}
                onPointerCancel={endPreviewPan}
                onWheel={(event) => {
                  event.preventDefault()
                  setPreviewScale(current => clampPreviewScale(current + (event.deltaY < 0 ? PREVIEW_SCALE_STEP : -PREVIEW_SCALE_STEP)))
                }}
              >
                <div
                  className={css.lightboxScaleFrame}
                  style={{ width: `${previewFrameScale * 100}%`, height: `${previewFrameScale * 100}%` }}
                >
                  <img
                    className={css.lightboxImage}
                    style={{ width: `${previewImageScale * 100}%`, height: `${previewImageScale * 100}%` }}
                    src={srcOf(previewImage)}
                    alt={previewImage.revisedPrompt ?? tt('preview.title')}
                    draggable={false}
                    onContextMenu={event => openImageMenu(event, previewImage, viewingEntry ?? viewingGalleryEntry ?? undefined, { inPreview: true })}
                  />
                </div>
              </div>
              <div className={css.lightboxTools} role="group" aria-label={tt('preview.zoomControls')}>
                <button type="button" className={css.lightboxTool} aria-label={tt('preview.zoomOut')} title={tt('preview.zoomOut')} onClick={() => { setPreviewScale(current => clampPreviewScale(current - PREVIEW_SCALE_STEP)) }}>
                  <svg viewBox="0 0 16 16" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true"><circle cx="7" cy="7" r="4.2"/><path d="M4.8 7h4.4M13 13l-2.8-2.8"/></svg>
                </button>
                <button type="button" className={css.lightboxZoomLevel} aria-label={tt('preview.zoomReset')} title={tt('preview.zoomReset')} onClick={() => { setPreviewScale(1) }}>
                  {tt('preview.zoomLevel', { percent: Math.round(previewScale * 100) })}
                </button>
                <button type="button" className={css.lightboxTool} aria-label={tt('preview.zoomIn')} title={tt('preview.zoomIn')} onClick={() => { setPreviewScale(current => clampPreviewScale(current + PREVIEW_SCALE_STEP)) }}>
                  <svg viewBox="0 0 16 16" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true"><circle cx="7" cy="7" r="4.2"/><path d="M7 4.8v4.4M4.8 7h4.4M13 13l-2.8-2.8"/></svg>
                </button>
              </div>
              {previewPrompt.trim() !== '' ? (
                <div className={css.lightboxCaptionRow}>
                  <figcaption className={css.lightboxCaption} title={previewPrompt}>
                    {revisedPreviewPrompt?.trim() ? tt('revisedPrompt', { prompt: previewPrompt }) : previewPrompt}
                  </figcaption>
                  <button type="button" className={css.lightboxCopy} data-copy-preview-prompt="" aria-label={tt(promptCopyStatus === 'copied' ? 'preview.copied' : 'preview.copyPrompt')} title={tt(promptCopyStatus === 'copied' ? 'preview.copied' : 'preview.copyPrompt')} onClick={() => { void copyPreviewPrompt(previewPrompt) }}>
                    {promptCopyStatus === 'copied' ? (
                      <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 8l3 3 7-7"/></svg>
                    ) : (
                      <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="5" y="5" width="7" height="8" rx="1"/><path d="M3 10V3.8c0-.44.36-.8.8-.8H9"/></svg>
                    )}
                    <span>{tt(promptCopyStatus === 'copied' ? 'preview.copied' : 'preview.copyPrompt')}</span>
                  </button>
                </div>
              ) : null}
              {promptCopyStatus === 'failed' ? (
                <div className={css.lightboxCopyFallback}>
                  <div role="alert">{tt('preview.copyFailed')}</div>
                  <textarea aria-label={tt('preview.copyPrompt')} readOnly value={previewPrompt} onFocus={event => event.currentTarget.select()} onKeyDown={event => { if (event.key.startsWith('Arrow')) event.stopPropagation() }} />
                </div>
              ) : null}
              <div className={css.lightboxMeta}>
                <span className={css.lightboxIndex}>{tt('preview.index', { index: preview.index + 1, total: preview.images.length })}</span>
                <span className={css.lightboxActions}>
                  <button type="button" className={css.lightboxEdit} aria-pressed={privacyMode} title={tt('image.privacyHint')} onClick={() => setPrivacyMode(value => !value)}>{tt(privacyMode ? 'image.show' : 'image.hide')}</button>
                  <button type="button" className={css.lightboxEdit} data-copy-image="" onClick={() => { void copyImage(previewImage) }}>{tt('image.copy')}</button>
                  <button type="button" className={css.lightboxEdit} disabled={conversationBusy} title={tt('conversation.addHint')} onClick={() => { addImageToConversation(previewImage, preview.index) }}>
                    {conversationAttachment.busyKey === preview.index ? tt('conversation.adding') : tt('conversation.add')}
                  </button>
                  <button type="button" className={css.lightboxEdit} disabled={galleryAdding} onClick={() => { void addToGallery(previewImage) }}>
                    {tt('gallery.add')}
                  </button>
                  <button type="button" className={css.lightboxEdit} data-reverse-prompt="" onClick={() => { openReversePrompt(previewImage, preview.index) }}>{tt('prompt.reverse.action')}</button>
                  <button type="button" className={css.lightboxEdit} onClick={addPreviewToEdit}>
                    {tt('preview.addToEdit')}
                  </button>
                  <button
                    type="button"
                    className={css.lightboxDownload}
                    onClick={() => downloadImage(previewImage, `dsh-image-${preview.index + 1}`)}
                  >
                    {tt('download')}
                  </button>
                </span>
              </div>
            </figure>
          </div>,
          document.body,
        )
        : null}

      {active && statsOpen ? <HistoryStatsDialog entries={history} api={api} configured={shareConfigured} onClose={() => { setStatsOpen(false) }} /> : null}
      {active && !privacyMode && shareImage !== null ? <ImageShareDialog source={shareImage} api={api} configured={shareConfigured} onClose={() => { setShareImage(null) }} /> : null}
      {active && categoryDeleteTarget !== null && createPortal(
        <dialog ref={categoryDialog} className={folderDialogCss.dialog} role="alertdialog"
          aria-label={tt('history.categoryDelete')} aria-describedby="dsh-imagegen-category-delete-message"
          onCancel={() => setCategoryDeleteTarget(null)}
          onClick={event => { if (event.target === event.currentTarget) setCategoryDeleteTarget(null) }}>
          <div className={folderDialogCss.form}>
            <h2>{tt('history.categoryDelete')}</h2>
            <p id="dsh-imagegen-category-delete-message">{tt('history.categoryDeleteConfirm', { name: categoryDeleteTarget.name })}</p>
            <footer>
              <button type="button" data-category-confirm-cancel="" onClick={() => setCategoryDeleteTarget(null)}>{tt('history.categoryCancel')}</button>
              <button type="button" className={folderDialogCss.primary} data-danger data-category-confirm-delete="" disabled={historyCategoryBusy}
                onClick={() => {
                  setCategoryDeleteTarget(null)
                  void removeHistoryCategory(categoryDeleteTarget)
                }}>{tt('history.categoryDelete')}</button>
            </footer>
          </div>
        </dialog>, document.body)}
      {active && galleryFolderDialog !== null ? <GalleryFolderDialog state={galleryFolderDialog} folders={galleryFolders}
        onFolders={changeGalleryFolders} onSave={addToGallery} onClose={() => { setGalleryFolderDialog(null) }} /> : null}

      {imageMenu !== null ? <ImageActionMenu x={imageMenu.x} y={imageMenu.y} groups={imageMenu.groups} label={tt('result.more')} onClose={() => { setImageMenu(null) }} /> : null}

      {copyNotice !== null ? createPortal(<div className={css.imageCopyToast} role={copyNotice === 'failed' ? 'alert' : 'status'}>{tt(copyNotice === 'copied' ? 'image.copied' : 'image.copyFailed')}</div>, document.body) : null}

      {/* ------------------------------------------------- gallery toast */}
      {conversationAttachment.pending !== null ? createPortal(
        <ConversationSessionPicker
          options={conversationAttachment.targets}
          labels={{
            title: tt('conversation.chooseSession'),
            hint: tt('conversation.chooseSessionHint'),
            target: tt('conversation.targetSession'),
            search: tt('conversation.pickerSearch'),
            empty: tt('conversation.pickerEmpty'),
            count: tt('conversation.pickerCount'),
            running: tt('conversation.pickerRunning'),
            jump: tt('conversation.pickerJumpHint'),
            confirm: tt('conversation.confirmAdd'),
            cancel: tt('conversation.cancel'),
          }}
          onSelect={conversationAttachment.selectTarget}
          onCancel={conversationAttachment.cancelPicker}
        />,
        document.body,
      ) : null}
      {galleryMessage !== null ? (
        <div className={css.galleryToast} role="status">
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M8 5.8v4.4M5.8 8h4.4"/></svg>
          {galleryMessage}
        </div>
      ) : null}
      {conversationMessage !== null ? (
        <div className={css.conversationToast} role="status">
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 4.5h10v7H3z"/><path d="M5.5 2.5h5M8 6v4M6 8h4"/></svg>
          {conversationMessage}
        </div>
      ) : null}
      {/* ------------------------------------------- full-window prompt editor */}
      {promptEditorOpen ? (
        <PromptEditorDialog
          value={prompt}
          limit={promptLimit}
          overLimit={promptOverLimit}
          enhancing={enhancing}
          onChange={next => { setPrompt(next) }}
          onEnhance={() => { void enhanceCurrentPrompt() }}
          onClear={() => { setPrompt('') }}
          close={() => { setPromptEditorOpen(false) }}
        />
      ) : null}
      <DiagnosticsPanel api={api} open={diagnosticsOpen} onClose={() => { setDiagnosticsOpen(false) }} />
    </div>
  )
}

/** File extension for a MIME type (download filenames). */
function extensionOf(mime: string): string {
  switch (mime.split(';')[0]!.trim()) {
    case 'image/jpeg': return 'jpg'
    case 'image/webp': return 'webp'
    case 'image/gif': return 'gif'
    default: return 'png'
  }
}

/**
 * Retained upstream attempts (#38).
 *
 * The reporter of that issue reverse-engineered an image API, verified it
 * against new-api, and then watched every plugin call fail while neither side
 * had a log entry — the request never reached their gateway. The plugin showed
 * one sentence and kept nothing, so the address it actually called, the status
 * it got and the socket error behind it were all unrecoverable.
 *
 * This surface is the missing record: every attempt, newest first, with the
 * facts that separate a wrong URL from a refused connection, plus a one-click
 * copy that is safe to paste into a public issue.
 */
function DiagnosticsPanel(props: {
  api: ImageGenApi
  open: boolean
  onClose: () => void
}): React.JSX.Element | null {
  // Re-render on locale change, matching the rest of the panel.
  useImageGenLanguageTick()
  const [entries, setEntries] = useState<DiagnosticEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [copied, setCopied] = useState(false)

  const reload = useCallback(async () => {
    setLoading(true)
    try {
      setEntries(await props.api.diagnosticsList())
    } catch {
      setEntries([])
    } finally {
      setLoading(false)
    }
  }, [props.api])

  // Load whenever the panel opens, so the record is never stale.
  useEffect(() => {
    if (!props.open) return
    void reload()
  }, [props.open, reload])

  /** Human-readable rendering of one attempt, in the caller's language. */
  const describe = useCallback((entry: DiagnosticEntry): string => {
    const parts: string[] = [`[${new Date(entry.at).toLocaleTimeString()}] ${entry.phase} · ${entry.channel}`]
    if (entry.model !== '') parts.push(entry.model)
    parts.push(`${entry.method} ${entry.url}`)
    if (entry.status !== undefined) parts.push(`HTTP ${entry.status}`)
    if (entry.errorCode !== undefined && entry.errorCode !== '') parts.push(entry.errorCode)
    if (entry.failureCode !== undefined && entry.failureCode !== '') parts.push(entry.failureCode)
    parts.push(`${entry.durationMs}ms`)
    if (entry.requestBytes !== undefined) parts.push(`req ${entry.requestBytes}B`)
    parts.push(entry.hadAuth ? 'auth=yes' : 'auth=no')
    if (entry.apiUrlFull === true) parts.push('exact-url')
    parts.push(`\n  ${entry.message}`)
    if (entry.bodyExcerpt !== undefined && entry.bodyExcerpt !== '') parts.push(`\n  <- ${entry.bodyExcerpt}`)
    if (entry.requestExcerpt !== undefined && entry.requestExcerpt !== '') parts.push(`\n  -> ${entry.requestExcerpt}`)
    return parts.join(' ')
  }, [])

  const copyAll = useCallback(async () => {
    const text = entries.map(describe).join('\n\n')
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      window.setTimeout(() => { setCopied(false) }, 1600)
    } catch {
      // Clipboard unavailable (permissions / insecure context): leave the panel
      // as the source of truth rather than pretending the copy worked.
      setCopied(false)
    }
  }, [entries, describe])

  const clearAll = useCallback(async () => {
    try {
      await props.api.diagnosticsClear()
    } catch {
      // Clearing is best-effort; reloading shows the true state either way.
    }
    await reload()
  }, [props.api, reload])

  if (!props.open) return null

  return (
    <section className={css.diagnosticsPanel} aria-label={tt('diagnostics.title')}>
      <header className={css.diagnosticsHeader}>
        <div>
          <strong>{tt('diagnostics.title')}</strong>
          <span>{tt('diagnostics.count', { count: entries.length })}</span>
        </div>
        <div className={css.diagnosticsActions}>
          <button type="button" onClick={() => { void reload() }} disabled={loading}>{loading ? tt('diagnostics.loading') : tt('diagnostics.refresh')}</button>
          <button type="button" onClick={() => { void copyAll() }} disabled={entries.length === 0}>{copied ? tt('diagnostics.copied') : tt('diagnostics.copy')}</button>
          <button type="button" onClick={() => { void clearAll() }} disabled={entries.length === 0}>{tt('diagnostics.clear')}</button>
          <button type="button" aria-label={tt('preview.close')} onClick={props.onClose}>×</button>
        </div>
      </header>
      <p className={css.diagnosticsHint}>{tt('diagnostics.hint')}</p>
      {entries.length === 0 ? (
        <p className={css.diagnosticsEmpty}>{tt('diagnostics.empty')}</p>
      ) : (
        <div className={css.diagnosticsRows}>
          {entries.map(entry => (
            <article key={entry.id} className={css.diagnosticsRow} data-phase={entry.phase}>
              <div className={css.diagnosticsMeta}>
                <span className={css.diagnosticsPhase}>{entry.phase}</span>
                <span>{new Date(entry.at).toLocaleTimeString()}</span>
                <span>{entry.channel}</span>
                {entry.model !== '' ? <span>{entry.model}</span> : null}
                {entry.status !== undefined ? <span data-status={entry.status}>HTTP {entry.status}</span> : null}
                {entry.errorCode !== undefined && entry.errorCode !== '' ? <span data-error-code="">{entry.errorCode}</span> : null}
                <span>{entry.durationMs}ms</span>
                {entry.requestBytes !== undefined ? <span>req {entry.requestBytes}B</span> : null}
                <span>{entry.hadAuth ? 'auth' : 'no-auth'}</span>
                {entry.apiUrlFull === true ? <span>{tt('diagnostics.exactUrl')}</span> : null}
              </div>
              {/* The address actually called: the single most useful fact when
                  a request never reached the reporter's gateway. */}
              <code className={css.diagnosticsUrl}>{entry.method} {entry.url}</code>
              <p className={css.diagnosticsMessage}>{entry.message}</p>
              {entry.bodyExcerpt !== undefined && entry.bodyExcerpt !== '' ? (
                <details className={css.diagnosticsDetail}>
                  <summary>{tt('diagnostics.response')}</summary>
                  <pre>{entry.bodyExcerpt}</pre>
                </details>
              ) : null}
              {entry.requestExcerpt !== undefined && entry.requestExcerpt !== '' ? (
                <details className={css.diagnosticsDetail}>
                  <summary>{tt('diagnostics.requestLabel')}</summary>
                  <pre>{entry.requestExcerpt}</pre>
                </details>
              ) : null}
            </article>
          ))}
        </div>
      )}
    </section>
  )
}
