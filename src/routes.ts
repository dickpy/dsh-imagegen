/**
 * The /api/dsh-imagegen route family: a settings bridge for the plugin's own
 * namespace and the generation proxy with every API key held host-side.
 * Genuine loopback requests retain their local policy; remote requests require
 * official browser-owner admission plus a profile-level trusted-host opt-in
 * (except the authenticated, read-only settings description).
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdir as fsMkdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { ImageAttachmentRef, ImageMediaType, SaveImageAttachment } from '@deepseek-ai/dsh-attachment'
import { SettingsConflictError, type SettingsDescriptor } from '@deepseek-ai/dsh-settings'
import type { SubscriptionManager } from './subscription/manager.ts'
import { pickImageMetadata } from './image-metadata.ts'
import { imageDimensions } from './image-dimensions.ts'
import { ImageShareError, MAX_SHARE_IMAGE_BYTES, SHARE_PROBE_IMAGE, uploadSharedImage } from './image-share.ts'
import { SHARE_API } from './protocol.ts'
import { isLoopbackRequest, remoteSettingsMutationAllowed, requestAccessRejection, type RemoteAccess, type RemoteAccessConnection } from './remote-access.ts'
import type { UpstreamConfig } from './engine.ts'
import { PromptConfigError, enhancePrompt, listImageModels, listPromptModels, polishPrompt, type PromptEndpoint, type PromptEndpointOverride } from './prompt-enhancer.ts'
import { analyzeLayers, MAX_LAYER_IMAGE_BYTES } from './layer-analyzer.ts'
import { normalizeImageModels } from './image-models.ts'
import { ImageGenerationRuntime, type ChannelsView } from './generation-runtime.ts'
import { appendHistory, assignHistoryCategory, clearHistory, createHistoryCategory, deleteHistoryCategory, listHistory, listHistoryCategories, readHistoryImage, readHistoryThumb, removeHistory, removeHistoryMany, renameHistoryCategory, renameHistoryTitle, saveHistoryThumb } from './history-store.ts'
import { sanitizeRefName } from './ref-name.ts'
import type { CanvasPresence } from './canvas-presence.ts'
import { imageDataRoot } from './image-storage-path.ts'
import { appendGallery, clearGallery, GalleryFolderError, listGallery, listGalleryContents, readGalleryImage, readGalleryThumb, removeGallery, saveGalleryThumb, updateGalleryFolders, updateGalleryTags } from './gallery-store.ts'
import type { GalleryContents, GalleryFolderAction, GalleryPlacement } from './protocol.ts'
import { baseMime, canvasStore, CanvasConflictError, MAX_CANVAS_FILE_BYTES, mimeFromFileName, safeFileName, type CanvasFileInput, type CanvasImageInput, type CanvasStore } from './canvas-store.ts'
import { buildFilePreview } from './file-preview.ts'
import { listTemplates, readTemplateImage, refreshTemplates, sampleTemplates } from './templates-store.ts'
import { addTemplateFavorite, listTemplateFavorites, removeTemplateFavorite } from './template-favorites.ts'
import { testStorage, type StorageSyncConfig } from './storage-sync.ts'
import { checkForUpdate, CURRENT_VERSION, installUpdate, updateInstallTarget, type UpdateHostContext } from './updater.ts'
import { IMAGE_PRESETS } from './presets.ts'
import { clearDiagnostics, listDiagnostics } from './diagnostics-store.ts'
import { AGENT_IMAGE_API, CANVAS_API, CANVAS_SKILL_API, CLIENT_BOOT_API, CONVERSATION_IMAGE_API, DATA_FOLDER_API, DEFAULT_TEMPLATE_SOURCE_ID, DIAGNOSTICS_API, GALLERY_API, GENERATE_API, HISTORY_API, IMAGEGEN_SETTINGS_NAMESPACE, IMAGE_MODEL_API, PRESETS_API, PROMPT_ENHANCE_API, REVERSE_PROMPT_API, SETTINGS_API, STORAGE_API, SUBSCRIPTION_API, SUBSCRIPTION_PROVIDERS, TASK_API, TEMPLATE_FAVORITES_API, TEMPLATES_API, UPDATE_API, USAGE_API, isChannelProtocolPreference, isTemplateSourceId, type PptRunRequest, type PptRuntimeStatus, type ReversePromptRequest, type ReversePromptResult, type CanvasAssetRef, type CanvasDocument, type CanvasSkillCatalog, type CanvasSkillConfigApplyRequest, type CanvasSkillConfigApplyResult, type CanvasSkillConfigSaveRequest, type CanvasSkillConfigSaveResult, type CanvasSkillInstallRequest, type CanvasSkillInstallResult, type CanvasSkillLibrary, type CanvasSkillRemoveResult, type CanvasSkillRunRequest, type CanvasSkillTask, type GeneratedImage, type GenerateRequest, type HistoryCategory, type HistoryEntry, type HistoryEntryInput, type ModelMapping, type PresetProviderView, type TemplateFavorite, type TemplateListResult, type TemplateRefreshResult, type TemplateSample } from './protocol.ts'

/** Cap on JSON request bodies (settings ops and generate payloads are small). */
const MAX_JSON_BODY_BYTES = 24 * 1024 * 1024

/** Generate bodies carry reference images as data URLs. 30 MiB of raw
 *  references expands to ~40 MiB of base64; keep room for a mask and metadata. */
const MAX_GENERATE_BODY_BYTES = 64 * 1024 * 1024

/** Last client-plugin boot report, kept in memory for support diagnostics. */
let lastClientBoot: {
  version: string
  slots: unknown[]
  registered: unknown[]
  errors: unknown[]
  userAgent: string
  receivedAt: number
} | undefined

/** Cap on history append bodies (base64 result images can be much larger). */
const MAX_HISTORY_BODY_BYTES = 64 * 1024 * 1024

/** Image types the asset route always serves inline (they cannot execute). */
const CANVAS_INLINE_IMAGE_MIME = /^image\/(png|jpeg|webp|gif|bmp)$/

/**
 * The only non-image types `?inline=1` will serve with their real content type:
 * the browser's own renderers for documents and media. Anything not listed here
 * (HTML, SVG, XML, unknown binaries) keeps coming back as an attachment.
 */
const CANVAS_INLINE_MIME = /^(application\/pdf|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+)$/

/** Parse one `bytes=a-b` range header; undefined when absent or unsatisfiable. */
function parseByteRange(header: string | string[] | undefined, size: number): { start: number; end: number } | undefined {
  const value = Array.isArray(header) ? header[0] : header
  if (typeof value !== 'string' || size <= 0) return undefined
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim())
  if (match === null) return undefined
  const [, rawStart = '', rawEnd = ''] = match
  if (rawStart === '' && rawEnd === '') return undefined
  let start: number
  let end: number
  if (rawStart === '') {
    // Suffix range: the last N bytes.
    const length = Number(rawEnd)
    if (!Number.isSafeInteger(length) || length <= 0) return undefined
    start = Math.max(0, size - length)
    end = size - 1
  } else {
    start = Number(rawStart)
    end = rawEnd === '' ? size - 1 : Number(rawEnd)
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return undefined
    if (start >= size) return undefined
    end = Math.min(end, size - 1)
  }
  if (end < start) return undefined
  return { start, end }
}

/** Settings seam face the bridge needs (the host settings provider). */
export interface SettingsSeam {
  describe(options?: { redactSecrets?: boolean }): SettingsDescriptor[]
  mutate(ns: unknown, ops: unknown, expectedRevision?: number): Promise<void>
  readonly writable?: boolean
}

/** Route dependencies. */
export interface ImageGenRoutesDeps {
  /** Profile-only policy; absent/unknown values fail closed to read-only. */
  resolveRemoteAccess?: () => RemoteAccess
  /** Resolve dynamically so service replacement/removal cannot leave stale trust. */
  resolveConnection?: () => RemoteAccessConnection | undefined
  /** Optional launcher facts; older hosts keep argv/env discovery. */
  resolveUpdateContext?: () => UpdateHostContext
  /** The settings seam (namespace storage). */
  settings: SettingsSeam
  /** Internal namespace when the host entry differs from the bridge alias. */
  settingsNamespace?: string
  /** Resolve the current upstream config (legacy single-endpoint path). */
  resolve: () => UpstreamConfig
  /** Resolve the current channel view (the channel-aware path). */
  resolveChannels?: () => ChannelsView
  /** Resolve the optional chat-model endpoint for prompt enhancement. */
  resolvePrompt?: (override?: PromptEndpointOverride) => PromptEndpoint
  /** Models explicitly selected for this image API endpoint (legacy path). */
  resolveImageModels?: () => string[]
  /** Host attachment storage used by Agent tool-result previews. */
  attachments?: {
    readImage: (ref: ImageAttachmentRef) => Promise<{ ref: ImageAttachmentRef; data: Uint8Array }>
    saveImage?: (input: SaveImageAttachment) => Promise<ImageAttachmentRef>
  }
  /** Latest composer image staged for the direct edit_image command. */
  pendingConversationImages?: {
    set: (sessionId: string, ref: ImageAttachmentRef) => void
  }
  /** Overrideable history backend, primarily for host integration tests. */
  history?: {
    list: () => Promise<HistoryEntry[]>
    append: (entry: HistoryEntryInput) => Promise<HistoryEntry[]>
    remove: (id: string) => Promise<HistoryEntry[]>
    removeMany: (ids: readonly string[]) => Promise<HistoryEntry[]>
    clear: () => Promise<HistoryEntry[]>
    categories?: () => Promise<HistoryCategory[]>
    createCategory?: (name: string, parentId?: string | null) => Promise<{ categories: HistoryCategory[]; category: HistoryCategory }>
    renameCategory?: (id: string, name: string) => Promise<HistoryCategory[]>
    deleteCategory?: (id: string) => Promise<{ categories: HistoryCategory[]; entries: HistoryEntry[] }>
    assignCategory?: (ids: string[], categoryId: string | null) => Promise<HistoryEntry[]>
    renameTitle?: (ids: string[], title: string) => Promise<HistoryEntry[]>
    readImage: (file: string) => Promise<{ data: Buffer; mime: string } | undefined>
    readThumb?: (file: string) => Promise<Buffer | undefined>
    saveThumb?: (file: string, dataUrl: string) => Promise<string | undefined>
  }
  /** Overrideable gallery backend, primarily for host integration tests. */
  gallery?: {
    list: () => Promise<HistoryEntry[]>
    listContents?: () => Promise<GalleryContents>
    append: (entry: HistoryEntryInput, placement?: GalleryPlacement) => Promise<{ entries: HistoryEntry[]; added: boolean }>
    remove: (id: string) => Promise<HistoryEntry[]>
    clear: () => Promise<HistoryEntry[]>
    updateTags?: (id: string, tags: string[]) => Promise<HistoryEntry[]>
    updateFolders?: (request: GalleryFolderAction) => Promise<GalleryContents>
    readImage: (file: string) => Promise<{ data: Buffer; mime: string } | undefined>
    readThumb?: (file: string) => Promise<Buffer | undefined>
    saveThumb?: (file: string, dataUrl: string) => Promise<string | undefined>
  }
  /** Overrideable canvas backend, primarily for host integration tests. */
  canvas?: CanvasBackend
  /** Browser mirror for the Agent canvas tools (absent on non-GUI hosts). */
  presence?: CanvasPresence
  /** Overrideable template-library backend, primarily for host integration tests. */
  templates?: {
    list: (sourceId: string) => Promise<TemplateListResult>
    refresh: (sourceId: string) => Promise<TemplateRefreshResult>
    sample: (count: number) => Promise<TemplateSample[]>
    readImage: (sourceId: string, file: string) => Promise<{ data: Buffer; mime: string } | undefined>
  }
  /** Overrideable template-favorites backend, primarily for host integration tests. */
  favorites?: {
    list: () => Promise<TemplateFavorite[]>
    add: (sourceId: string, item: TemplateFavorite['case']) => Promise<TemplateFavorite[]>
    remove: (key: string) => Promise<TemplateFavorite[]>
  }
  /** Resolve the redacted ImgBB setting on the host only. */
  resolveShareKey?: () => string
  /** Resolve the object-storage sync settings (with the real secret). */
  resolveStorage?: () => StorageSyncConfig
  /** Shared host queue, used by Agent tools and browser task endpoints. */
  runtime?: ImageGenerationRuntime
  /** Subscription login/status manager; absent on hosts without Credentials. */
  subscriptions?: SubscriptionManager
  /**
   * Canvas skill runner. Absent when the host skill registry or agent runtime
   * never mounted (deployments without them): the canvas then offers its
   * built-in text actions only and says why.
   */
  pptRuntime?: { check: () => Promise<PptRuntimeStatus>; install: () => Promise<PptRuntimeStatus> }
  skills?: {
    list: (language?: string) => Promise<CanvasSkillCatalog>
    run: (request: CanvasSkillRunRequest) => Promise<CanvasSkillTask>
    runPpt?: (request: PptRunRequest) => Promise<CanvasSkillTask>
    pptTasks?: () => Promise<CanvasSkillTask[]>
    /** Reverse-engineer a generation prompt from reference images (studio). */
    reversePrompt?: (request: ReversePromptRequest) => Promise<ReversePromptResult>
    task: (id: string) => CanvasSkillTask | undefined
    tasksOfCanvas: (canvasId: string) => CanvasSkillTask[]
    cancel: (id: string) => Promise<boolean>
  }
  /**
   * Local skill library (`~/.dsh/skills`). Absent on hosts that cannot write to
   * the user's skill root: the browser then hides the install affordances.
   */
  skillLibrary?: {
    list: (options?: { language?: string }) => Promise<CanvasSkillLibrary>
    install: (request: CanvasSkillInstallRequest) => Promise<CanvasSkillInstallResult>
    remove: (name: string, options?: { language?: string }) => Promise<CanvasSkillRemoveResult>
    /** Save the values a skill's own declaration asked for. */
    configSave?: (request: CanvasSkillConfigSaveRequest) => Promise<CanvasSkillConfigSaveResult>
    /** Run the declaration's `apply` steps (commands / files). */
    configApply?: (request: CanvasSkillConfigApplyRequest) => Promise<CanvasSkillConfigApplyResult>
  }
}

/** Minimal canvas store contract so hosts can inject an isolated test backend. */
export interface CanvasBackend {
  list: () => Promise<Awaited<ReturnType<CanvasStore['list']>>>
  create: (title?: string) => Promise<Awaited<ReturnType<CanvasStore['create']>>>
  read: (id: string) => Promise<Awaited<ReturnType<CanvasStore['read']>>>
  save: (document: CanvasDocument, expectedRevision?: number) => Promise<Awaited<ReturnType<CanvasStore['save']>>>
  remove: (id: string) => Promise<Awaited<ReturnType<CanvasStore['remove']>>>
  setFavorite?: (id: string, favorite: boolean) => Promise<Awaited<ReturnType<CanvasStore['setFavorite']>>>
  putImage: (input: CanvasImageInput) => Promise<Awaited<ReturnType<CanvasStore['putImage']>>>
  readAsset: (file: string) => Promise<Awaited<ReturnType<CanvasStore['readAsset']>>>
  /** File assets (the canvas file node). Optional so older test backends work. */
  putFile?: (input: CanvasFileInput) => Promise<Awaited<ReturnType<CanvasStore['putFile']>>>
  /** Batch asset read, used by skill runs. Optional for the same reason. */
  readAssets?: (refs: readonly CanvasAssetRef[]) => Promise<Map<string, { data: Buffer; mime: string }>>
  /** Copy one asset to a real path for a heavy skill run. */
  materialize?: (ref: CanvasAssetRef, targetPath: string) => Promise<void>
}

/** One JSON response. */
function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'referrer-policy': 'no-referrer' })
  res.end(payload)
}

/** Read a JSON request body (undefined when too large or unparseable). */
async function readJsonBody(req: IncomingMessage, maxBytes = MAX_JSON_BODY_BYTES): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    size += buffer.length
    if (size > maxBytes) return undefined
    chunks.push(buffer)
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

/** Read a raw request body (the canvas file upload path; no base64 inflation). */
async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    size += buffer.length
    if (size > maxBytes) return undefined
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

/** Human-readable text from an unknown thrown value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Shape-check the unsaved prompt-endpoint draft of a model-detection request.
 * @param body - parsed request body, when the caller is loopback.
 * @returns the draft, or undefined when the body carries no override.
 */
function promptOverrideOf(body: Record<string, unknown> | undefined): PromptEndpointOverride | undefined {
  if (body === undefined) return undefined
  const channelId = typeof body.channelId === 'string' ? body.channelId.trim() : ''
  const apiUrl = typeof body.apiUrl === 'string' ? body.apiUrl.trim() : ''
  const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
  if (channelId === '' && apiUrl === '' && apiKey === '') return undefined
  return {
    ...channelId === '' ? {} : { channelId },
    ...apiUrl === '' ? {} : { apiUrl },
    ...apiKey === '' ? {} : { apiKey },
  }
}

/** Public description of where the detection endpoint came from. */
function promptSourceOf(endpoint: PromptEndpoint): Record<string, unknown> {
  return {
    origin: endpoint.origin,
    apiUrl: endpoint.apiUrl,
    ...endpoint.keySource === undefined ? {} : { keySource: endpoint.keySource },
    ...endpoint.channelId === undefined ? {} : { channelId: endpoint.channelId },
    ...endpoint.channelName === undefined ? {} : { channelName: endpoint.channelName },
  }
}

/** Validate the { source } body of a template-library request. */
function templateSourceOf(body: Record<string, unknown> | undefined): string | undefined {
  const raw = body?.source
  if (raw === undefined || raw === '') return DEFAULT_TEMPLATE_SOURCE_ID
  return typeof raw === 'string' && isTemplateSourceId(raw) ? raw : undefined
}

/** Validate the body of a canvas skill run (projected from the browser). */
function parseSkillRunRequest(body: Record<string, unknown> | undefined): CanvasSkillRunRequest | undefined {
  const canvasId = typeof body?.canvasId === 'string' ? body.canvasId.trim() : ''
  const skillId = typeof body?.skillId === 'string' ? body.skillId.trim() : ''
  if (canvasId === '' || skillId === '') return undefined
  const nodeIds = Array.isArray(body?.nodeIds)
    ? [...new Set(body.nodeIds.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(item => item !== ''))]
    : []
  const instruction = typeof body?.instruction === 'string' ? body.instruction : undefined
  const params: Record<string, string> = {}
  if (body?.params !== null && typeof body?.params === 'object' && !Array.isArray(body.params)) {
    for (const [key, value] of Object.entries(body.params as Record<string, unknown>)) {
      if (typeof value === 'string') params[key] = value
    }
  }
  return {
    canvasId,
    skillId,
    nodeIds,
    ...instruction === undefined ? {} : { instruction },
    ...Object.keys(params).length === 0 ? {} : { params },
    placement: body?.placement === 'below' ? 'below' : 'right',
    ...parseSkillLanguage(body),
  }
}

/** The UI language hint every skill route accepts (copy stays translated). */
function parseSkillLanguage(body: Record<string, unknown> | undefined): { language?: string } {
  const raw = typeof body?.language === 'string' ? body.language.trim().toLowerCase() : ''
  // Only the shipped dictionaries are accepted: the value reaches a lookup.
  return raw === 'zh' || raw === 'en' || raw === 'ru' ? { language: raw } : {}
}

/**
 * Normalize one skill-library install request: sources are trimmed, de-duped
 * URLs, and the uploaded archive is taken from an asset reference the canvas
 * upload route already stored (the host never sees raw browser bytes twice).
 */
function parseSkillInstallRequest(body: Record<string, unknown> | undefined): CanvasSkillInstallRequest | undefined {
  const raw = Array.isArray(body?.sources) ? body.sources : []
  const sources = [...new Set(raw
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim())
    .filter(item => item !== ''))].slice(0, 10)
  const asset = body?.asset !== null && typeof body?.asset === 'object' && !Array.isArray(body.asset)
    ? body.asset as CanvasAssetRef
    : undefined
  if (sources.length === 0 && asset === undefined) return undefined
  const name = typeof body?.name === 'string' ? body.name.trim() : ''
  return {
    ...sources.length === 0 ? {} : { sources },
    ...asset === undefined ? {} : { asset },
    ...name === '' ? {} : { name },
    force: body?.force === true,
    ...parseSkillLanguage(body),
  }
}

function parseGenerateRequest(body: Record<string, unknown>): GenerateRequest | undefined {
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
  if (prompt === '') return undefined
  const comparisonModels = Array.isArray(body.comparisonModels)
    ? [...new Set(body.comparisonModels.filter((model): model is string => typeof model === 'string').map(model => model.trim()).filter(Boolean))]
    : []
  const canvas = parseCanvasMeta(body.canvas)
  const refName = sanitizeRefName(body.refName)
  return {
    mode: body.mode === 'edit' ? 'edit' : 'text',
    model: typeof body.model === 'string' ? body.model : '',
    prompt,
    size: typeof body.size === 'string' ? body.size : 'auto',
    quality: typeof body.quality === 'string' ? body.quality : 'auto',
    n: typeof body.n === 'number' ? body.n : 1,
    detail: typeof body.detail === 'string' ? body.detail : '',
    ...typeof body.image === 'string' && body.image !== '' ? { image: body.image } : {},
    ...typeof body.mask === 'string' && body.mask !== '' ? { mask: body.mask } : {},
    ...Array.isArray(body.images)
      ? { images: body.images.filter((item): item is string => typeof item === 'string' && item !== '') }
      : {},
    ...typeof body.categoryId === 'string' && body.categoryId.trim() !== '' && body.categoryId.length <= 200 ? { categoryId: body.categoryId.trim() } : {},
    ...typeof body.parentId === 'string' && body.parentId.length <= 200 ? { parentId: body.parentId } : {},
    ...Number.isInteger(body.parentImageIndex) && Number(body.parentImageIndex) >= 0 ? { parentImageIndex: Number(body.parentImageIndex) } : {},
    ...refName === undefined ? {} : { refName },
    ...typeof body.channelId === 'string' && body.channelId !== '' ? { channelId: body.channelId } : {},
    ...typeof body.comparisonId === 'string' && body.comparisonId !== '' ? { comparisonId: body.comparisonId } : {},
    ...comparisonModels.length > 1 ? { comparisonModels } : {},
    ...canvas === undefined ? {} : { canvas },
    ...body.workflow === 'ecommerce' ? { workflow: 'ecommerce' as const } : {},
    ...typeof body.projectId === 'string' && body.projectId !== '' ? { projectId: body.projectId } : {},
    ...typeof body.projectName === 'string' && body.projectName !== '' ? { projectName: body.projectName } : {},
    ...typeof body.slotKey === 'string' && body.slotKey !== '' ? { slotKey: body.slotKey } : {},
    ...typeof body.slotLabel === 'string' && body.slotLabel !== '' ? { slotLabel: body.slotLabel } : {},
  }
}

function parseCanvasMeta(value: unknown): GenerateRequest['canvas'] {
  if (value === null || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.canvasId !== 'string' || raw.canvasId.trim() === '') return undefined
  return {
    canvasId: raw.canvasId.trim(),
    ...typeof raw.sourceNodeId === 'string' && raw.sourceNodeId.trim() !== '' ? { sourceNodeId: raw.sourceNodeId.trim() } : {},
    ...typeof raw.annotationNodeId === 'string' && raw.annotationNodeId.trim() !== '' ? { annotationNodeId: raw.annotationNodeId.trim() } : {},
    ...typeof raw.parentNodeId === 'string' && raw.parentNodeId.trim() !== '' ? { parentNodeId: raw.parentNodeId.trim() } : {},
    ...raw.placement === 'right' || raw.placement === 'below' ? { placement: raw.placement } : {},
  }
}

function isFolderId(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

function parseGalleryPlacement(value: unknown): GalleryPlacement | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const { folderId, tags } = value as Record<string, unknown>
  if (folderId !== null && !isFolderId(folderId)) return undefined
  if (!Array.isArray(tags) || !tags.every(tag => typeof tag === 'string')) return undefined
  return { folderId, tags }
}

function parseGalleryFolderAction(body?: Record<string, unknown>): GalleryFolderAction | undefined {
  if (body === undefined) return undefined
  const { action, folderId, name, entryIds } = body
  switch (action) {
    case 'create':
      if (typeof name === 'string') return { action, name }
      break
    case 'rename':
      if (isFolderId(folderId) && typeof name === 'string') return { action, folderId, name }
      break
    case 'remove':
      if (isFolderId(folderId)) return { action, folderId }
      break
    case 'move':
      if ((folderId === null || isFolderId(folderId)) && Array.isArray(entryIds) && entryIds.length > 0 && entryIds.every(isFolderId)) {
        return { action, folderId, entryIds }
      }
      break
  }
  return undefined
}

function galleryFolderFailure(error: unknown): { ok: false; code: string; message: string } {
  return { ok: false, code: error instanceof GalleryFolderError ? error.code : 'gallery-failed', message: messageOf(error) }
}

/** Validate a submitted history entry (images carry base64). */
function parseHistoryEntryInput(body: Record<string, unknown>): HistoryEntryInput | undefined {
  const raw = body.entry
  if (raw === null || typeof raw !== 'object') return undefined
  const entry = raw as Record<string, unknown>
  if (typeof entry.id !== 'string' || typeof entry.createdAt !== 'number') return undefined
  if (entry.mode !== 'text' && entry.mode !== 'edit') return undefined
  if (typeof entry.model !== 'string' || typeof entry.prompt !== 'string') return undefined
  if (typeof entry.size !== 'string' || typeof entry.quality !== 'string' || typeof entry.detail !== 'string') return undefined
  if (typeof entry.n !== 'number') return undefined
  if (!Array.isArray(entry.images)) return undefined
  const images: GeneratedImage[] = []
  for (const item of entry.images) {
    if (item === null || typeof item !== 'object') return undefined
    const image = item as Record<string, unknown>
    if (typeof image.b64 !== 'string' || typeof image.mime !== 'string') return undefined
    images.push({
      b64: image.b64,
      mime: image.mime,
      ...pickImageMetadata(image),
      ...imageDimensions(Buffer.from(image.b64, 'base64')),
      ...typeof image.revisedPrompt === 'string' ? { revisedPrompt: image.revisedPrompt } : {},
      ...typeof image.durationMs === 'number' && Number.isFinite(image.durationMs) && image.durationMs >= 0 ? { durationMs: image.durationMs } : {},
    })
  }
  const comparisonModels = Array.isArray(entry.comparisonModels)
    ? [...new Set(entry.comparisonModels.filter((model): model is string => typeof model === 'string').map(model => model.trim()).filter(Boolean))]
    : []
  const canvas = parseCanvasMeta(entry.canvas)
  return {
    id: entry.id,
    createdAt: entry.createdAt,
    mode: entry.mode,
    model: entry.model,
    prompt: entry.prompt,
    size: entry.size,
    quality: entry.quality,
    detail: entry.detail,
    n: entry.n,
    images,
    ...typeof entry.refName === 'string' ? { refName: entry.refName } : {},
    ...typeof entry.categoryId === 'string' && entry.categoryId !== '' ? { categoryId: entry.categoryId } : {},
    ...typeof entry.channelId === 'string' ? { channelId: entry.channelId } : {},
    ...typeof entry.channel === 'string' ? { channel: entry.channel } : {},
    ...typeof entry.comparisonId === 'string' ? { comparisonId: entry.comparisonId } : {},
    ...comparisonModels.length > 1 ? { comparisonModels } : {},
    ...canvas === undefined ? {} : { canvas },
    ...entry.workflow === 'ecommerce' ? { workflow: 'ecommerce' as const } : {},
    ...typeof entry.projectId === 'string' ? { projectId: entry.projectId } : {},
    ...typeof entry.projectName === 'string' ? { projectName: entry.projectName } : {},
    ...typeof entry.slotKey === 'string' ? { slotKey: entry.slotKey } : {},
    ...typeof entry.slotLabel === 'string' ? { slotLabel: entry.slotLabel } : {},
  }
}

/** Extract the image file name from a history-image request URL. */
function imageFileFrom(rawUrl: string | undefined, basePath: string): string | undefined {
  if (rawUrl === undefined) return undefined
  let pathname: string
  try {
    pathname = new URL(rawUrl, 'http://localhost').pathname
  } catch {
    return undefined
  }
  if (!pathname.startsWith(`${basePath}/`)) return undefined
  return decodeURIComponent(pathname.slice(basePath.length + 1))
}

/** Parse the durable image reference carried by an Agent tool-result view. */
function agentImageRefFrom(rawUrl: string | undefined): ImageAttachmentRef | undefined {
  if (rawUrl === undefined) return undefined
  let url: URL
  try {
    url = new URL(rawUrl, 'http://localhost')
  } catch {
    return undefined
  }
  if (url.pathname !== AGENT_IMAGE_API) return undefined
  const attachmentId = url.searchParams.get('attachment_id') ?? ''
  const mediaType = url.searchParams.get('media_type') ?? ''
  const bytes = Number(url.searchParams.get('bytes'))
  const width = Number(url.searchParams.get('width'))
  const height = Number(url.searchParams.get('height'))
  if (attachmentId === '' || !isImageMediaType(mediaType)
    || !Number.isSafeInteger(bytes) || bytes < 1
    || !Number.isSafeInteger(width) || width < 1
    || !Number.isSafeInteger(height) || height < 1) return undefined
  return {
    attachmentId: attachmentId as ImageAttachmentRef['attachmentId'],
    mediaType,
    bytes,
    width,
    height,
  }
}

function isImageMediaType(value: string): value is ImageMediaType {
  return value === 'image/png' || value === 'image/jpeg' || value === 'image/webp' || value === 'image/gif'
}

function imageDataUrl(value: string): { mediaType: ImageMediaType; data: Uint8Array } | undefined {
  const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,(.*)$/su.exec(value.trim())
  if (match === null || match[1] === undefined || match[2] === undefined) return undefined
  const data = Buffer.from(match[2], 'base64')
  return data.byteLength === 0 ? undefined : { mediaType: match[1] as ImageMediaType, data }
}

/** Project one settings descriptor onto the bridge wire view. */
function toView(descriptor: SettingsDescriptor, namespace = String(descriptor.ns)): Record<string, unknown> {
  return {
    ns: namespace,
    schema: descriptor.schema,
    value: descriptor.value,
    ...descriptor.base === undefined ? {} : { base: descriptor.base },
    ...descriptor.user === undefined ? {} : { user: descriptor.user },
    ...descriptor.secrets === undefined ? {} : {
      secrets: descriptor.secrets.map(secret => ({ path: [...secret.path], set: secret.set })),
    },
    revision: descriptor.revision,
  }
}

/** Map a subscription provider to its manager vendor id. */
function vendorOfSubscription(provider: typeof SUBSCRIPTION_PROVIDERS[number]): 'codex' | 'grok' | 'antigravity' | 'openrouter' {
  if (provider === 'chatgpt-sub') return 'codex'
  if (provider === 'google-sub') return 'antigravity'
  if (provider === 'openrouter-sub') return 'openrouter'
  return 'grok'
}

/** Map a seam failure onto the bridge refusal envelope. */
function failureOf(error: unknown): { ok: false; code: string; message: string } {
  if (error instanceof SettingsConflictError) {
    return { ok: false, code: 'settings-conflict', message: error.message }
  }
  const message = error instanceof Error ? error.message : String(error)
  return { ok: false, code: 'settings-rejected', message }
}

/**
 * Build every /api/dsh-imagegen route.
 * @param deps - settings seam + config resolver.
 * @returns the route registrations.
 */
export function makeRoutes(deps: ImageGenRoutesDeps): WebRoute[] {
  const history = deps.history ?? {
    list: listHistory,
    append: appendHistory,
    remove: removeHistory,
    removeMany: removeHistoryMany,
    clear: clearHistory,
    categories: listHistoryCategories,
    createCategory: createHistoryCategory,
    renameCategory: renameHistoryCategory,
    deleteCategory: deleteHistoryCategory,
    assignCategory: assignHistoryCategory,
    renameTitle: renameHistoryTitle,
    readImage: readHistoryImage,
    readThumb: readHistoryThumb,
    saveThumb: saveHistoryThumb,
  }
  const listCategories = history.categories ?? listHistoryCategories
  const createCategory = history.createCategory ?? createHistoryCategory
  const renameCategory = history.renameCategory ?? renameHistoryCategory
  const deleteCategory = history.deleteCategory ?? deleteHistoryCategory
  const assignCategory = history.assignCategory ?? assignHistoryCategory
  const renameTitle = history.renameTitle ?? renameHistoryTitle
  const gallery: NonNullable<ImageGenRoutesDeps['gallery']> = deps.gallery ?? {
    list: listGallery,
    listContents: listGalleryContents,
    append: appendGallery,
    remove: removeGallery,
    clear: clearGallery,
    updateTags: updateGalleryTags,
    updateFolders: updateGalleryFolders,
    readImage: readGalleryImage,
    readThumb: readGalleryThumb,
    saveThumb: saveGalleryThumb,
  }
  const canvas = deps.canvas ?? canvasStore
  const templates = deps.templates ?? {
    list: listTemplates,
    refresh: refreshTemplates,
    sample: sampleTemplates,
    readImage: readTemplateImage,
  }
  const favorites = deps.favorites ?? {
    list: listTemplateFavorites,
    add: addTemplateFavorite,
    remove: removeTemplateFavorite,
  }
  const resolvePrompt: (override?: PromptEndpointOverride) => PromptEndpoint = deps.resolvePrompt
    ?? (() => ({ apiUrl: '', apiKey: '', model: '', origin: 'none' }))
  const resolveImageModels = deps.resolveImageModels ?? (() => normalizeImageModels(undefined))
  const settingsNamespace = deps.settingsNamespace ?? IMAGEGEN_SETTINGS_NAMESPACE

  /** The current channel view: the channel-aware resolver, or a synthesized
   *  single default channel from the legacy flat upstream config (tests and
   *  older hosts). */
  const channelViewOf = (): ChannelsView => {
    if (deps.resolveChannels !== undefined) return deps.resolveChannels()
    const upstream = deps.resolve()
    const models: ModelMapping[] = normalizeImageModels(resolveImageModels()).map(id => ({ alias: id, id }))
    if (upstream.apiUrl.trim() === '' && models.length === 0) return { channels: [], defaultChannelId: '' }
    return {
      channels: [{ id: 'default', preset: '', name: '默认渠道', apiUrl: upstream.apiUrl, apiUrlFull: false, apiKey: upstream.apiKey, models }],
      defaultChannelId: 'default',
    }
  }
  const runtime = deps.runtime ?? new ImageGenerationRuntime(channelViewOf, history)

  /** Resolve an alias (or the channel fallback) into a concrete generation
   *  request: picks the channel (explicit then default), maps alias → upstream
   *  id, and fills the channel snapshot kept on history entries. */
  const resolveChannelRequest = (request: GenerateRequest): { ok: true; request: GenerateRequest } | { ok: false; code: string; message: string } => {
    const view = channelViewOf()
    if (view.channels.length === 0) {
      return { ok: false, code: 'no-channels', message: '尚未配置任何渠道：请先打开「设置 → 生图配置」添加渠道并填写 API 地址与密钥' }
    }
    const explicit = view.channels.find(candidate => candidate.id === request.channelId)
    // Legacy flat hosts synthesize one channel. On a channel-aware host an
    // explicit choice must never be silently redirected to a different vendor.
    if (deps.resolveChannels && request.channelId && !explicit) {
      return { ok: false, code: 'channel-not-found', message: '所选生图渠道已不存在，请重新选择渠道和模型' }
    }
    const defaults = view.channels.find(candidate => candidate.id === view.defaultChannelId) ?? view.channels[0]
    const target = explicit ?? defaults
    const asked = request.model.trim()
    if (asked === '') {
      const alias = target?.models[0]?.alias ?? ''
      if (alias === '') {
        return { ok: false, code: 'no-models', message: `渠道「${target?.name ?? ''}」尚未配置模型，请先在设置中添加` }
      }
      const mapping = target!.models.find(model => model.alias === alias)!
      return { ok: true, request: { ...request, model: alias, upstream: mapping.id, channelId: target!.id, channel: target!.name } }
    }
    const hosting = view.channels.filter(channel => channel.models.some(model => model.alias === asked))
    if (explicit && !hosting.includes(explicit)) {
      return { ok: false, code: 'image-model-not-configured', message: `渠道「${explicit.name}」未配置模型「${asked}」，请重新选择模型` }
    }
    if (hosting.length === 0) {
      const available = [...new Set(view.channels.flatMap(channel => channel.models.map(model => model.alias)))]
      return { ok: false, code: 'image-model-not-configured', message: `模型「${asked}」未在任一渠道配置；可用模型：${available.join('、') || '（无）'}` }
    }
    const picked = target !== undefined && target.models.some(model => model.alias === asked) ? target : hosting[0]!
    const mapping = picked.models.find(model => model.alias === asked)!
    return { ok: true, request: { ...request, model: asked, upstream: mapping.id, channelId: picked.id, channel: picked.name } }
  }
  const remoteAccess = (): RemoteAccess => {
    try { return deps.resolveRemoteAccess?.() === 'trusted-host' ? 'trusted-host' : 'read-only' }
    catch { return 'read-only' }
  }
  const authorize = (req: IncomingMessage, res: ServerResponse, describe = false): boolean => {
    if (isLoopbackRequest(req)) return true
    const rejection = requestAccessRejection(req, remoteAccess(), deps.resolveConnection, describe)
    if (rejection === undefined) return true
    writeJson(res, rejection, {
      ok: false,
      code: rejection === 401 ? 'unauthorized' : 'remote-access-denied',
      error: rejection === 401 ? 'unauthorized' : 'forbidden: remote access requires an authenticated host owner and trusted-host profile policy',
    })
    return false
  }
  const guard = (req: IncomingMessage, res: ServerResponse, method: string, describe = false): boolean => {
    if (!authorize(req, res, describe)) return false
    if (req.method !== method) {
      writeJson(res, 405, { error: `method not allowed: ${req.method}` })
      return false
    }
    return true
  }
  /** Upload and serve small cached JPEG thumbnails for one image store. */
  const thumbnailRoutes = (
    base: string,
    readThumb: ((file: string) => Promise<Buffer | undefined>) | undefined,
    saveThumb: ((file: string, dataUrl: string) => Promise<string | undefined>) | undefined,
  ): WebRoute[] => [
    {
      kind: 'exact',
      path: base,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const file = typeof body?.file === 'string' ? body.file : ''
        const dataUrl = typeof body?.dataUrl === 'string' ? body.dataUrl : ''
        const saved = saveThumb === undefined ? undefined : await saveThumb(file, dataUrl).catch(() => undefined)
        if (saved === undefined) {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'invalid thumbnail' })
          return
        }
        writeJson(res, 200, { ok: true, url: `${base}/${saved}` })
      },
    },
    {
      kind: 'prefix',
      path: base,
      handler: async (req, res) => {
        if (!authorize(req, res)) return
        if (req.method !== 'GET') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        const file = imageFileFrom(req.url, base)
        const data = file === undefined || readThumb === undefined ? undefined : await readThumb(file).catch(() => undefined)
        if (data === undefined) {
          writeJson(res, 404, { error: 'not found' })
          return
        }
        res.writeHead(200, {
          'content-type': 'image/jpeg',
          'content-length': data.length,
          'cache-control': 'private, max-age=86400',
        })
        res.end(data)
      },
    },
  ]

  return [
    // ---------------------------- composer image for /edit_image (exact)
    ...(deps.attachments?.saveImage === undefined || deps.pendingConversationImages === undefined ? [] : [{
      kind: 'exact' as const,
      path: CONVERSATION_IMAGE_API,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req, MAX_JSON_BODY_BYTES)
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
        const dataUrl = typeof body?.dataUrl === 'string' ? imageDataUrl(body.dataUrl) : undefined
        if (sessionId === '' || dataUrl === undefined) {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'sessionId and image data are required' })
          return
        }
        try {
          const ref = await deps.attachments!.saveImage!({
            data: dataUrl.data,
            mediaType: dataUrl.mediaType,
            ...typeof body?.name === 'string' && body.name.trim() !== '' ? { name: body.name.trim() } : {},
          })
          deps.pendingConversationImages!.set(sessionId, ref)
          writeJson(res, 200, { ok: true })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'image-save-failed', message: messageOf(error) })
        }
      },
    } satisfies WebRoute]),
    // ------------------------------------ Agent tool-result image (prefix)
    ...(deps.attachments === undefined ? [] : [{
      kind: 'prefix' as const,
      path: AGENT_IMAGE_API,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (!authorize(req, res)) return
        if (req.method !== 'GET') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        const ref = agentImageRefFrom(req.url)
        if (ref === undefined) {
          writeJson(res, 400, { error: 'invalid image reference' })
          return
        }
        try {
          const stored = await deps.attachments!.readImage(ref)
          res.writeHead(200, {
            'content-type': stored.ref.mediaType,
            'content-length': stored.data.byteLength,
            'cache-control': 'private, max-age=3600',
          })
          res.end(Buffer.from(stored.data))
        } catch {
          // Do not expose attachment-store details through the browser route.
          writeJson(res, 404, { error: 'image attachment not found' })
        }
      },
    } satisfies WebRoute]),
    // -------------------------------------------- image model discovery
    // Accepts optional temporary per-channel credentials so the settings card
    // can probe the endpoint the user is *typing* without saving first:
    //   { channelId?, apiUrl?, apiKey? } — the channel's stored values are the
    //   fallback, and the body's apiUrl/apiKey override them for this call.
    {
      kind: 'exact',
      path: IMAGE_MODEL_API.models,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const view = channelViewOf()
        const stored = view.channels.find(candidate => candidate.id === (typeof body?.channelId === 'string' ? body.channelId : undefined))
          ?? view.channels.find(candidate => candidate.id === view.defaultChannelId)
          ?? view.channels[0]
        const protocol = isChannelProtocolPreference(body?.protocol)
          ? body.protocol
          : stored?.protocol
        const upstream: UpstreamConfig = {
          apiUrl: typeof body?.apiUrl === 'string' && body.apiUrl.trim() !== '' ? body.apiUrl.trim() : (stored?.apiUrl ?? ''),
          apiKey: typeof body?.apiKey === 'string' && body.apiKey.trim() !== '' ? body.apiKey.trim() : (stored?.apiKey ?? ''),
          apiUrlFull: typeof body?.apiUrlFull === 'boolean' ? body.apiUrlFull : stored?.apiUrlFull === true,
          ...protocol === undefined ? {} : { protocol },
        }
        try {
          writeJson(res, 200, { ok: true, models: await listImageModels(upstream) })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'image-models-failed', message: messageOf(error) })
        }
      },
    },
    // ---------------------------------------------------------- presets
    {
      kind: 'exact',
      path: PRESETS_API,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const presets: PresetProviderView[] = IMAGE_PRESETS.map(preset => ({
          id: preset.id,
          name: preset.name,
          apiUrl: preset.apiUrl,
          hint: preset.hint,
          models: preset.models,
          ...preset.subscription === undefined ? {} : { subscription: preset.subscription },
          ...preset.experimental === undefined ? {} : { experimental: preset.experimental },
        }))
        writeJson(res, 200, { ok: true, presets })
      },
    },
    // ----------------------------------------------------------- usage
    {
      kind: 'exact',
      path: USAGE_API,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          const entries = [...await history.list(), ...await gallery.list()]
          // byChannel[channelId | 'name:<name>' | ''] → { alias: count }.
          const byChannel: Record<string, Record<string, number>> = {}
          const totals: Record<string, number> = {}
          for (const entry of entries) {
            const channelKey = entry.channelId !== undefined ? entry.channelId : (entry.channel !== undefined ? `name:${entry.channel}` : '')
            const alias = entry.model
            const bucket = byChannel[channelKey] ?? (byChannel[channelKey] = {})
            bucket[alias] = (bucket[alias] ?? 0) + 1
            totals[alias] = (totals[alias] ?? 0) + 1
          }
          writeJson(res, 200, { ok: true, usage: { byChannel, totals } })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'usage-failed', message: messageOf(error) })
        }
      },
    },
    // ----------------------------------------------- prompt enhancement
    {
      kind: 'exact',
      path: PROMPT_ENHANCE_API.models,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        // The settings card sends its unsaved draft, so "fetch models" answers
        // for what the user is looking at instead of only the last save. A
        // remote client may not supply one: the host must not become a fetcher
        // for endpoints and credentials chosen outside the local profile.
        const override = isLoopbackRequest(req) ? promptOverrideOf(await readJsonBody(req)) : undefined
        const endpoint = resolvePrompt(override)
        const source = promptSourceOf(endpoint)
        if (endpoint.apiUrl.trim() === '') {
          writeJson(res, 200, {
            ok: false,
            code: endpoint.issue === undefined ? 'prompt-url-missing' : 'prompt-channel-unsupported',
            issue: endpoint.issue ?? null,
            source,
            message: 'API URL is required',
          })
          return
        }
        try {
          writeJson(res, 200, { ok: true, models: await listPromptModels(endpoint), source })
        } catch (error) {
          writeJson(res, 200, {
            ok: false,
            code: error instanceof PromptConfigError ? error.code : 'prompt-models-failed',
            source,
            message: messageOf(error),
          })
        }
      },
    },
    {
      kind: 'exact',
      path: PROMPT_ENHANCE_API.enhance,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : ''
        if (prompt === '') {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'prompt is required' })
          return
        }
        try {
          const polished = body?.mode === 'polish'
          writeJson(res, 200, { ok: true, prompt: polished ? await polishPrompt(resolvePrompt(), prompt) : await enhancePrompt(resolvePrompt(), prompt) })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'prompt-enhance-failed', message: messageOf(error) })
        }
      },
    },
    ...[SHARE_API.upload, SHARE_API.test].map(path => ({
      kind: 'exact' as const,
      path,
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (!guard(req, res, 'POST')) return
        const key = deps.resolveShareKey?.().trim() ?? ''
        if (key === '') {
          writeJson(res, 400, { ok: false, code: 'share-key-missing', message: 'Configure the ImgBB API key in Image sharing settings.' })
          return
        }
        const test = path === SHARE_API.test
        // A probe deliberately uses a fixed image. Uploads send raster bytes
        // from the client and never dereference a user-supplied URL.
        if (!test && !req.headers['content-type']?.startsWith('image/')) {
          writeJson(res, 415, { ok: false, code: 'share-invalid-image', message: 'An image request body is required.' })
          return
        }
        const data = test ? SHARE_PROBE_IMAGE : await readRawBody(req, MAX_SHARE_IMAGE_BYTES)
        if (data === undefined) {
          writeJson(res, 413, { ok: false, code: 'share-invalid-image', message: 'The image exceeds 32 MB.' })
          return
        }
        try {
          const link = await uploadSharedImage(data, key, test ? 60 : undefined)
          writeJson(res, 200, test ? { ok: true } : { ok: true, link })
        } catch (error) {
          const code = error instanceof ImageShareError ? error.code : 'share-upload-failed'
          writeJson(res, code === 'share-invalid-image' ? 415 : 502, {
            ok: false,
            code,
            message: error instanceof ImageShareError ? error.message : 'The sharing service is unavailable.',
          })
        }
      },
    })),
    // -------------------------------------------------- settings describe
    {
      kind: 'exact',
      path: SETTINGS_API.describe,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST', true)) return
        const descriptor = deps.settings.describe({ redactSecrets: true })
          .find(candidate => String(candidate.ns) === settingsNamespace)
        writeJson(res, 200, {
          ok: true,
          value: {
            namespaces: descriptor === undefined ? [] : [toView(descriptor, IMAGEGEN_SETTINGS_NAMESPACE)],
            writable: deps.settings.writable !== false && (isLoopbackRequest(req) || remoteAccess() === 'trusted-host'),
            remoteAccess: remoteAccess(),
          },
        })
      },
    },
    // ----------------------------------------------------- settings mutate
    {
      kind: 'exact',
      path: SETTINGS_API.mutate,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        if (body === undefined) {
          writeJson(res, 200, { ok: false, code: 'settings-rejected', message: 'unreadable JSON body' })
          return
        }
        const ns = typeof body.ns === 'string' ? body.ns : ''
        if (!isLoopbackRequest(req) && !remoteSettingsMutationAllowed(ns, IMAGEGEN_SETTINGS_NAMESPACE, body.ops)) {
          writeJson(res, 403, { ok: false, code: 'remote-settings-denied', error: 'forbidden: remote settings cannot change the namespace root or remoteAccess policy' })
          return
        }
        if (ns !== IMAGEGEN_SETTINGS_NAMESPACE || !Array.isArray(body.ops)) {
          writeJson(res, 200, { ok: false, code: 'settings-rejected', message: 'malformed bridge settings request' })
          return
        }
        const expectedRevision = typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined
        try {
          // The bridge accepts its stable public alias; managed-form hosts
          // map that alias to their profile entry id for the actual write.
          await deps.settings.mutate(settingsNamespace, body.ops, expectedRevision)
        } catch (error) {
          writeJson(res, 200, failureOf(error))
          return
        }
        const descriptor = deps.settings.describe({ redactSecrets: true })
          .find(candidate => String(candidate.ns) === settingsNamespace)
        if (descriptor === undefined) {
          writeJson(res, 200, { ok: false, code: 'internal', message: `settings namespace "${settingsNamespace}" was disposed after the mutate` })
          return
        }
        writeJson(res, 200, { ok: true, value: toView(descriptor, IMAGEGEN_SETTINGS_NAMESPACE) })
      },
    },
    // ----------------------------------------------------------- generate
    {
      kind: 'exact',
      path: GENERATE_API,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req, MAX_GENERATE_BODY_BYTES)
        const parsed = body === undefined ? undefined : parseGenerateRequest(body)
        if (parsed === undefined) {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'prompt is required' })
          return
        }
        const resolved = resolveChannelRequest(parsed)
        if (!resolved.ok) {
          writeJson(res, 200, { ok: false, code: resolved.code, message: resolved.message })
          return
        }
        try {
          writeJson(res, 200, { ok: true, ...await runtime.run(resolved.request) })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const code = error instanceof Error && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
            ? (error as { code: string }).code
            : 'generate-failed'
          writeJson(res, 200, { ok: false, code, message })
        }
      },
    },
    // ------------------------------------------------ generation task queue
    {
      kind: 'exact', path: TASK_API.submit,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req, MAX_GENERATE_BODY_BYTES)
        const parsed = body === undefined ? undefined : parseGenerateRequest(body)
        if (parsed === undefined) { writeJson(res, 200, { ok: false, code: 'bad-request', message: 'prompt is required' }); return }
        const resolved = resolveChannelRequest(parsed)
        if (!resolved.ok) {
          writeJson(res, 200, { ok: false, code: resolved.code, message: resolved.message })
          return
        }
        writeJson(res, 200, { ok: true, task: runtime.queue.submit(resolved.request) })
      },
    },
    {
      kind: 'exact', path: TASK_API.list,
      handler: async (req, res) => { if (!guard(req, res, 'POST')) return; writeJson(res, 200, { ok: true, tasks: runtime.queue.summaries() }) },
    },
    // ------------------------------------------------ generation diagnostics
    // Every upstream attempt is retained host-side so a failure can be
    // explained after the fact (#38). The entries are already redacted when
    // recorded; this route only reads them back.
    {
      kind: 'exact', path: DIAGNOSTICS_API.list,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        writeJson(res, 200, { ok: true, entries: listDiagnostics() })
      },
    },
    {
      kind: 'exact', path: DIAGNOSTICS_API.clear,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        clearDiagnostics()
        writeJson(res, 200, { ok: true })
      },
    },
    // Client boot report: which build loaded and which slots it seated. The
    // renderer can cache the client bundle, so this is the one honest answer to
    // "did my change reach the page?" - read it back with an empty POST.
    {
      kind: 'exact', path: CLIENT_BOOT_API.report,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        if (body !== undefined && typeof body.version === 'string') {
          lastClientBoot = {
            version: body.version,
            slots: Array.isArray(body.slots) ? body.slots : [],
            registered: Array.isArray(body.registered) ? body.registered : [],
            errors: Array.isArray(body.errors) ? body.errors : [],
            userAgent: typeof body.userAgent === 'string' ? body.userAgent.slice(0, 200) : '',
            receivedAt: Date.now(),
          }
        }
        writeJson(res, 200, { ok: true, last: lastClientBoot ?? null })
      },
    },
    {
      kind: 'exact', path: TASK_API.get,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        try {
          const task = typeof body?.id === 'string' ? await runtime.queue.getFull(body.id) : undefined
          if (task === undefined) { writeJson(res, 200, { ok: false, code: 'not-found', message: 'task not found' }); return }
          writeJson(res, 200, { ok: true, task })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'history-failed', message: messageOf(error) })
        }
      },
    },
    {
      kind: 'exact', path: TASK_API.cancel,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const task = typeof body?.id === 'string' ? runtime.queue.cancel(body.id) : undefined
        if (task === undefined) { writeJson(res, 200, { ok: false, code: 'not-found', message: 'task not found' }); return }
        writeJson(res, 200, { ok: true, task })
      },
    },
    {
      kind: 'exact', path: TASK_API.retry,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        try {
          const task = typeof body?.id === 'string' ? await runtime.queue.retryFull(body.id) : undefined
          if (task === undefined) { writeJson(res, 200, { ok: false, code: 'not-found', message: 'task not found' }); return }
          writeJson(res, 200, { ok: true, task })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'history-failed', message: messageOf(error) })
        }
      },
    },
    // ----------------------------------------------- update check
    {
      kind: 'exact',
      path: UPDATE_API.check,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          writeJson(res, 200, { ok: true, update: { ...await checkForUpdate(), ...updateInstallTarget(undefined, undefined, deps.resolveUpdateContext?.()) } })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'update-check-failed', message: messageOf(error) })
        }
      },
    },
    // ----------------------------------------------- update apply
    {
      kind: 'exact',
      path: UPDATE_API.apply,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const version = body !== undefined && typeof body.version === 'string' ? body.version.trim() : ''
        if (version === '') {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'update version is required' })
          return
        }
        try {
          const latest = await checkForUpdate()
          if (!latest.updateAvailable || latest.latestVersion !== version) {
            writeJson(res, 200, { ok: false, code: 'update-not-available', message: `version ${version} is not the latest available release` })
            return
          }
          await installUpdate(version, undefined, undefined, undefined, deps.resolveUpdateContext?.())
          writeJson(res, 200, { ok: true, currentVersion: CURRENT_VERSION, updatedVersion: version, restartRequired: true })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'update-failed', message: messageOf(error) })
        }
      },
    },
    // ------------------------------------------------ subscription status
    ...(deps.subscriptions === undefined ? [] : [{
      kind: 'exact' as const,
      path: SUBSCRIPTION_API.status,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (!guard(req, res, 'POST')) return
        const statuses: Record<string, { state: string; email?: string }> = {}
        for (const provider of SUBSCRIPTION_PROVIDERS) {
          const vendor = vendorOfSubscription(provider)
          const status = await deps.subscriptions!.loginStatus(vendor)
          const error = deps.subscriptions!.lastLoginError(vendor)
          statuses[provider] = status.state === 'logged-in'
            ? { state: status.state, email: status.email }
            : { state: status.state, ...error === undefined ? {} : { error } }
        }
        writeJson(res, 200, { ok: true, statuses })
      },
    }, {
      kind: 'exact' as const,
      path: SUBSCRIPTION_API.login,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const provider = typeof body?.provider === 'string' ? body.provider : ''
        if (!(SUBSCRIPTION_PROVIDERS as readonly string[]).includes(provider)) {
          writeJson(res, 200, { ok: false, code: 'invalid-provider', message: 'unknown subscription provider' })
          return
        }
        const vendor = vendorOfSubscription(provider as typeof SUBSCRIPTION_PROVIDERS[number])
        try {
          if (body?.action === 'logout') {
            await deps.subscriptions!.logout(vendor)
            writeJson(res, 200, { ok: true })
            return
          }
          if (body?.action === 'complete') {
            const input = typeof body.input === 'string' ? body.input : ''
            await deps.subscriptions!.completeLogin(vendor, input)
            writeJson(res, 200, { ok: true })
            return
          }
          writeJson(res, 200, { ok: true, ...await deps.subscriptions!.beginLogin(vendor) })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'subscription-login-failed', message: messageOf(error) })
        }
      },
    }] ),
    // ----------------------------------------------------- history list
    {
      kind: 'exact',
      path: HISTORY_API.list,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          writeJson(res, 200, { ok: true, entries: await history.list() })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'history-failed', message: messageOf(error) })
        }
      },
    },
    // ------------------------------------------------ history categories
    {
      kind: 'exact',
      path: HISTORY_API.categories,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        if (body === undefined) {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'unreadable JSON body' })
          return
        }
        const op = typeof body.op === 'string' ? body.op : ''
        const name = typeof body.name === 'string' ? body.name.trim() : ''
        const id = typeof body.id === 'string' ? body.id : ''
        const parentId = body.parentId === null || body.parentId === undefined
          ? undefined
          : typeof body.parentId === 'string' && body.parentId !== '' ? body.parentId : false
        if (op !== 'list' && name !== '' && name.length > 64) {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'category name is too long' })
          return
        }
        try {
          if (op === 'list') {
            writeJson(res, 200, { ok: true, categories: await listCategories() })
            return
          }
          if (op === 'create') {
            if (name === '') {
              writeJson(res, 200, { ok: false, code: 'bad-request', message: 'category name is required' })
              return
            }
            if (parentId === false) {
              writeJson(res, 200, { ok: false, code: 'bad-request', message: 'parent category id is invalid' })
              return
            }
            writeJson(res, 200, { ok: true, ...await createCategory(name, parentId) })
            return
          }
          if (op === 'rename') {
            if (id === '' || name === '') {
              writeJson(res, 200, { ok: false, code: 'bad-request', message: 'category id and name are required' })
              return
            }
            writeJson(res, 200, { ok: true, categories: await renameCategory(id, name) })
            return
          }
          if (op === 'delete') {
            if (id === '') {
              writeJson(res, 200, { ok: false, code: 'bad-request', message: 'category id is required' })
              return
            }
            writeJson(res, 200, { ok: true, ...await deleteCategory(id) })
            return
          }
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'unknown category operation' })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'history-category-failed', message: messageOf(error) })
        }
      },
    },
    // ------------------------------------------------- history categorization
    {
      kind: 'exact',
      path: HISTORY_API.assign,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        if (body === undefined) {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'unreadable JSON body' })
          return
        }
        const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === 'string' && id !== '') : []
        const categoryId = body.categoryId === null ? null : typeof body.categoryId === 'string' && body.categoryId !== '' ? body.categoryId : undefined
        if (ids.length === 0 || ids.length > 500 || categoryId === undefined) {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'a non-empty id list and a valid category are required' })
          return
        }
        try {
          writeJson(res, 200, { ok: true, entries: await assignCategory(ids, categoryId) })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'history-category-failed', message: messageOf(error) })
        }
      },
    },
    // -------------------------------------------------- history title rename
    {
      kind: 'exact',
      path: HISTORY_API.title,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        if (body === undefined) {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'unreadable JSON body' })
          return
        }
        const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === 'string' && id !== '') : []
        const title = typeof body.title === 'string' ? body.title.trim() : undefined
        if (ids.length === 0 || ids.length > 500 || title === undefined || title.length > 200) {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'a non-empty id list and a title are required' })
          return
        }
        try {
          writeJson(res, 200, { ok: true, entries: await renameTitle(ids, title) })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'history-title-failed', message: messageOf(error) })
        }
      },
    },
    // --------------------------------------------------- history append
    {
      kind: 'exact',
      path: HISTORY_API.append,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req, MAX_HISTORY_BODY_BYTES)
        if (body === undefined) {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'unreadable JSON body' })
          return
        }
        const entry = parseHistoryEntryInput(body)
        if (entry === undefined) {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'malformed history entry' })
          return
        }
        try {
          writeJson(res, 200, { ok: true, entries: await history.append(entry) })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'history-failed', message: messageOf(error) })
        }
      },
    },
    // --------------------------------------------------- history remove
    {
      kind: 'exact',
      path: HISTORY_API.remove,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const ids = body !== undefined && Array.isArray(body.ids)
          ? [...new Set(body.ids.filter((value): value is string => typeof value === 'string' && value !== ''))]
          : []
        if (ids.length > 0) {
          try {
            const entries = await history.removeMany(ids)
            runtime.queue.forgetHistory(ids)
            writeJson(res, 200, { ok: true, entries })
          } catch (error) {
            writeJson(res, 200, { ok: false, code: 'history-failed', message: messageOf(error) })
          }
          return
        }
        const id = body !== undefined && typeof body.id === 'string' ? body.id : ''
        if (id === '') {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'history id is required' })
          return
        }
        try {
          const entries = await history.remove(id)
          runtime.queue.forgetHistory([id])
          writeJson(res, 200, { ok: true, entries })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'history-failed', message: messageOf(error) })
        }
      },
    },
    // ---------------------------------------------------- history clear
    {
      kind: 'exact',
      path: HISTORY_API.clear,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          const entries = await history.clear()
          runtime.queue.forgetHistory()
          writeJson(res, 200, { ok: true, entries })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'history-failed', message: messageOf(error) })
        }
      },
    },
    // ------------------------------------------------ history image (prefix)
    {
      kind: 'prefix',
      path: HISTORY_API.image,
      handler: async (req, res) => {
        if (!authorize(req, res)) return
        if (req.method !== 'GET') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        const file = imageFileFrom(req.url, HISTORY_API.image)
        if (file === undefined) {
          writeJson(res, 404, { error: 'not found' })
          return
        }
        const found = await history.readImage(file)
        if (found === undefined) {
          writeJson(res, 404, { error: 'not found' })
          return
        }
        res.writeHead(200, {
          'content-type': found.mime,
          'content-length': found.data.length,
          'cache-control': 'private, max-age=3600',
        })
        res.end(found.data)
      },
    },
    // -------------------------------------------- history thumbnail cache
    ...thumbnailRoutes(HISTORY_API.thumbnail, history.readThumb, history.saveThumb),
    // ----------------------------------------------------- gallery list
    {
      kind: 'exact',
      path: GALLERY_API.list,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          const contents = gallery.listContents !== undefined
            ? await gallery.listContents()
            : { entries: await gallery.list(), folders: [] }
          writeJson(res, 200, { ok: true, ...contents })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'gallery-failed', message: messageOf(error) })
        }
      },
    },
    // --------------------------------------------------- gallery append
    {
      kind: 'exact',
      path: GALLERY_API.append,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req, MAX_HISTORY_BODY_BYTES)
        if (body === undefined) {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'unreadable JSON body' })
          return
        }
        const entry = parseHistoryEntryInput(body)
        if (entry === undefined) {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'malformed gallery entry' })
          return
        }
        const placement = parseGalleryPlacement(body.placement)
        if (body.placement !== undefined && placement === undefined) {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'malformed gallery placement' })
          return
        }
        try {
          // The host owns gallery ids: a fresh id per append keeps retries and
          // duplicate submissions from ever reusing a stale filename prefix.
          const result = await gallery.append({ ...entry, id: randomUUID() }, placement)
          writeJson(res, 200, { ok: true, entries: result.entries, added: result.added })
        } catch (error) {
          writeJson(res, 200, galleryFolderFailure(error))
        }
      },
    },
    // --------------------------------------------------- gallery remove
    {
      kind: 'exact',
      path: GALLERY_API.remove,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const id = body !== undefined && typeof body.id === 'string' ? body.id : ''
        if (id === '') {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'gallery id is required' })
          return
        }
        try {
          writeJson(res, 200, { ok: true, entries: await gallery.remove(id) })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'gallery-failed', message: messageOf(error) })
        }
      },
    },
    // ----------------------------------------------------- gallery tags
    {
      kind: 'exact',
      path: GALLERY_API.tags,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const id = typeof body?.id === 'string' ? body.id : ''
        const tags = Array.isArray(body?.tags) ? body.tags.filter((tag): tag is string => typeof tag === 'string') : undefined
        if (id === '' || tags === undefined || gallery.updateTags === undefined) {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'gallery id and tags are required' })
          return
        }
        try { writeJson(res, 200, { ok: true, entries: await gallery.updateTags(id, tags) }) } catch (error) { writeJson(res, 200, { ok: false, code: 'gallery-failed', message: messageOf(error) }) }
      },
    },
    // -------------------------------------------------- gallery folders
    {
      kind: 'exact',
      path: GALLERY_API.folders,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const action = parseGalleryFolderAction(await readJsonBody(req))
        if (action === undefined || gallery.updateFolders === undefined) {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'malformed gallery folder action' })
          return
        }
        try {
          writeJson(res, 200, { ok: true, ...await gallery.updateFolders(action) })
        } catch (error) {
          writeJson(res, 200, galleryFolderFailure(error))
        }
      },
    },
    // ---------------------------------------------------- gallery clear
    {
      kind: 'exact',
      path: GALLERY_API.clear,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          writeJson(res, 200, { ok: true, entries: await gallery.clear() })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'gallery-failed', message: messageOf(error) })
        }
      },
    },
    // ------------------------------------------------ gallery image (prefix)
    {
      kind: 'prefix',
      path: GALLERY_API.image,
      handler: async (req, res) => {
        if (!authorize(req, res)) return
        if (req.method !== 'GET') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        const file = imageFileFrom(req.url, GALLERY_API.image)
        if (file === undefined) {
          writeJson(res, 404, { error: 'not found' })
          return
        }
        const found = await gallery.readImage(file)
        if (found === undefined) {
          writeJson(res, 404, { error: 'not found' })
          return
        }
        res.writeHead(200, {
          'content-type': found.mime,
          'content-length': found.data.length,
          'cache-control': 'private, max-age=3600',
        })
        res.end(found.data)
      },
    },
    // -------------------------------------------- gallery thumbnail cache
    ...thumbnailRoutes(GALLERY_API.thumbnail, gallery.readThumb, gallery.saveThumb),
    // -------------------------------------------------- canvas presence
    {
      kind: 'exact',
      path: CANVAS_API.presence,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        if (deps.presence !== undefined) {
          if (body?.clear === true) deps.presence.clear()
          else if (body?.document !== undefined && typeof body.document === 'object' && Array.isArray(body.selectedIds)) {
            deps.presence.update({
              document: body.document as CanvasDocument,
              selectedIds: body.selectedIds.filter((id): id is string => typeof id === 'string'),
            })
          }
        }
        writeJson(res, 200, { ok: true })
      },
    },
    // ------------------------------------------------------ canvas list
    {
      kind: 'exact',
      path: CANVAS_API.list,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try { writeJson(res, 200, { ok: true, projects: await canvas.list() }) }
        catch (error) { writeJson(res, 200, { ok: false, code: 'canvas-failed', message: messageOf(error) }) }
      },
    },
    // ---------------------------------------------------- canvas create
    {
      kind: 'exact',
      path: CANVAS_API.create,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const title = typeof body?.title === 'string' ? body.title : '未命名画布'
        try { writeJson(res, 200, { ok: true, document: await canvas.create(title) }) }
        catch (error) { writeJson(res, 200, { ok: false, code: 'canvas-failed', message: messageOf(error) }) }
      },
    },
    // ------------------------------------------------------ canvas read
    {
      kind: 'exact',
      path: CANVAS_API.read,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const id = typeof body?.id === 'string' ? body.id : ''
        const document = id === '' ? undefined : await canvas.read(id)
        if (document === undefined) writeJson(res, 200, { ok: false, code: 'not-found', message: '画布不存在' })
        else writeJson(res, 200, { ok: true, document })
      },
    },
    // ------------------------------------------------------ canvas save
    {
      kind: 'exact',
      path: CANVAS_API.save,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const document = body?.document as CanvasDocument | undefined
        const expectedRevision = typeof body?.expectedRevision === 'number' ? body.expectedRevision : undefined
        if (document === undefined || typeof document !== 'object') {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'canvas document is required' })
          return
        }
        try { writeJson(res, 200, { ok: true, document: await canvas.save(document, expectedRevision) }) }
        catch (error) {
          const code = error instanceof CanvasConflictError ? error.code : 'canvas-failed'
          writeJson(res, 200, { ok: false, code, message: messageOf(error) })
        }
      },
    },
    // ---------------------------------------------------- canvas remove
    {
      kind: 'exact',
      path: CANVAS_API.remove,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const id = typeof body?.id === 'string' ? body.id : ''
        if (id === '') { writeJson(res, 200, { ok: false, code: 'bad-request', message: 'canvas id is required' }); return }
        try { writeJson(res, 200, { ok: true, projects: await canvas.remove(id) }) }
        catch (error) { writeJson(res, 200, { ok: false, code: 'canvas-failed', message: messageOf(error) }) }
      },
    },
    // -------------------------------------------------- canvas favorite
    {
      kind: 'exact',
      path: CANVAS_API.favorite,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const id = typeof body?.id === 'string' ? body.id.trim() : ''
        const favorite = body?.favorite === true
        if (id === '') { writeJson(res, 200, { ok: false, code: 'bad-request', message: 'canvas id is required' }); return }
        if (canvas.setFavorite === undefined) {
          writeJson(res, 200, { ok: false, code: 'canvas-favorite-unsupported', message: '当前画布后端不支持收藏' })
          return
        }
        try { writeJson(res, 200, { ok: true, projects: await canvas.setFavorite(id, favorite) }) }
        catch (error) { writeJson(res, 200, { ok: false, code: 'canvas-favorite-failed', message: messageOf(error) }) }
      },
    },
    // ------------------------------------------------ canvas asset upload
    {
      kind: 'exact',
      path: CANVAS_API.assetUpload,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req, MAX_HISTORY_BODY_BYTES)
        const parsed = typeof body?.dataUrl === 'string' ? imageDataUrl(body.dataUrl) : undefined
        const width = Number(body?.width)
        const height = Number(body?.height)
        if (parsed === undefined || !Number.isSafeInteger(width) || width < 1 || !Number.isSafeInteger(height) || height < 1) {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'image data and dimensions are required' })
          return
        }
        try {
          const asset = await canvas.putImage({
            data: parsed.data,
            mime: parsed.mediaType,
            width,
            height,
            origin: body?.origin === 'history' || body?.origin === 'gallery' || body?.origin === 'generated' ? body.origin : 'upload',
            ...typeof body?.originId === 'string' ? { originId: body.originId } : {},
            ...typeof body?.entryId === 'string' ? { entryId: body.entryId } : {},
            ...Number.isSafeInteger(Number(body?.imageIndex)) ? { imageIndex: Number(body?.imageIndex) } : {},
          })
          writeJson(res, 200, { ok: true, asset })
        } catch (error) { writeJson(res, 200, { ok: false, code: 'canvas-asset-failed', message: messageOf(error) }) }
      },
    },
    // ----------------------------------------------- canvas asset import
    {
      kind: 'exact',
      path: CANVAS_API.assetImport,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const source = body?.source === 'history' || body?.source === 'gallery' ? body.source : undefined
        const entryId = typeof body?.entryId === 'string' ? body.entryId : ''
        const imageIndex = Number(body?.imageIndex)
        const width = Number(body?.width)
        const height = Number(body?.height)
        if (source === undefined || entryId === '' || !Number.isSafeInteger(imageIndex) || imageIndex < 0
          || !Number.isSafeInteger(width) || width < 1 || !Number.isSafeInteger(height) || height < 1) {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'source, entryId, imageIndex and dimensions are required' })
          return
        }
        try {
          const backend = source === 'history' ? history : gallery
          const entry = (await backend.list()).find(item => item.id === entryId)
          const image = entry?.images[imageIndex]
          if (image === undefined) { writeJson(res, 200, { ok: false, code: 'not-found', message: 'image not found' }); return }
          const base = source === 'history' ? HISTORY_API.image : GALLERY_API.image
          const file = imageFileFrom(image.url, base)
          const found = file === undefined ? undefined : await backend.readImage(file)
          if (found === undefined) { writeJson(res, 200, { ok: false, code: 'not-found', message: 'image not found' }); return }
          const asset = await canvas.putImage({ data: found.data, mime: found.mime, width, height, origin: source, originId: entryId, entryId, imageIndex })
          writeJson(res, 200, { ok: true, asset })
        } catch (error) { writeJson(res, 200, { ok: false, code: 'canvas-asset-failed', message: messageOf(error) }) }
      },
    },
    // ------------------------------------- canvas layer decomposition
    // The browser sends one image data URL; the host asks the configured chat
    // model (the prompt-enhancement endpoint) for a strict JSON layer plan.
    {
      kind: 'exact',
      path: CANVAS_API.layers,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const raw = typeof body?.image === 'string' ? body.image.trim() : ''
        const image = raw === '' ? undefined : imageDataUrl(raw)
        if (image === undefined) {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'image data URL is required' })
          return
        }
        if (image.data.byteLength > MAX_LAYER_IMAGE_BYTES) {
          writeJson(res, 200, { ok: false, code: 'image-too-large', message: '图片超过 12MB 上限，请先压缩后再拆分图层' })
          return
        }
        try {
          writeJson(res, 200, { ok: true, plan: await analyzeLayers(resolvePrompt(), raw) })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'layer-analysis-failed', message: messageOf(error) })
        }
      },
    },
    // ------------------------------------------- canvas asset (prefix)
    {
      kind: 'prefix',
      path: CANVAS_API.asset,
      handler: async (req, res) => {
        if (!authorize(req, res)) return
        if (req.method !== 'GET') { writeJson(res, 405, { error: `method not allowed: ${req.method}` }); return }
        const file = imageFileFrom(req.url, CANVAS_API.asset)
        const found = file === undefined ? undefined : await canvas.readAsset(file)
        if (found === undefined) { writeJson(res, 404, { error: 'not found' }); return }
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        // Image assets stay inline (the canvas renders them). Only an explicit
        // `?inline=1` unlocks the other previewable types (pdf / audio / video),
        // and only from a fixed allow-list: everything else — including any
        // HTML/SVG-shaped payload that slipped past the upload name check — is
        // forced into a download with a neutral content type, so it can never
        // execute in the app's origin.
        const image = CANVAS_INLINE_IMAGE_MIME.test(found.mime)
        const wantsInline = url.searchParams.get('inline') === '1'
        const downloadRequested = url.searchParams.get('download') === '0'
        const inline = (image && !downloadRequested) || (wantsInline && CANVAS_INLINE_MIME.test(found.mime))
        if (!inline) {
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': found.data.length,
            'cache-control': 'private, no-store',
            'x-content-type-options': 'nosniff',
            'content-disposition': `attachment; filename="${file ?? 'asset'}"`,
          })
          res.end(found.data)
          return
        }
        const headers: Record<string, string | number> = {
          'content-type': found.mime,
          'cache-control': 'private, max-age=3600',
          'x-content-type-options': 'nosniff',
          'content-disposition': `inline; filename="${file ?? 'asset'}"`,
          'accept-ranges': 'bytes',
        }
        // Media elements ask for byte ranges; answering 200 for every request
        // would break seeking in audio/video previews.
        const range = parseByteRange(req.headers.range, found.data.length)
        if (range !== undefined) {
          const slice = found.data.subarray(range.start, range.end + 1)
          res.writeHead(206, {
            ...headers,
            'content-range': `bytes ${range.start}-${range.end}/${found.data.length}`,
            'content-length': slice.length,
          })
          res.end(slice)
          return
        }
        res.writeHead(200, { ...headers, 'content-length': found.data.length })
        res.end(found.data)
      },
    },
    // ------------------------------------------------- canvas file upload
    // Raw binary (the browser sends the File object directly), so large files
    // never pay the base64 + JSON round trip the image path uses. Note that
    // this path also prefix-matches CANVAS_API.asset; the host router resolves
    // exact routes first, exactly as it already does for `/canvas/layers`.
    {
      kind: 'exact',
      path: CANVAS_API.fileUpload,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        if (canvas.putFile === undefined) {
          writeJson(res, 200, { ok: false, code: 'canvas-files-unsupported', message: '当前画布后端不支持文件资产' })
          return
        }
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const name = safeFileName(url.searchParams.get('name') ?? 'file')
        const header = req.headers['content-type']
        const declared = typeof header === 'string' ? header : ''
        const mime = declared.trim() === '' ? mimeFromFileName(name) : declared
        const data = await readRawBody(req, MAX_CANVAS_FILE_BYTES)
        if (data === undefined || data.byteLength === 0) {
          writeJson(res, 200, { ok: false, code: 'file-too-large', message: `文件为空或超过 ${Math.round(MAX_CANVAS_FILE_BYTES / (1024 * 1024))}MB 上限` })
          return
        }
        try {
          const asset = await canvas.putFile({ data, mime, name, origin: 'upload' })
          writeJson(res, 200, { ok: true, asset })
        } catch (error) { writeJson(res, 200, { ok: false, code: 'canvas-file-failed', message: messageOf(error) }) }
      },
    },
    // ------------------------------------------------ canvas file preview
    // One canvas file node asks for its readable content: text / table /
    // office text / archive listing / inline-media descriptor. The bytes stay
    // host-side; the browser only ever receives decoded, bounded content.
    {
      kind: 'exact',
      path: CANVAS_API.filePreview,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const assetId = typeof body?.assetId === 'string' ? body.assetId : ''
        if (assetId === '') {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'assetId 是必填项' })
          return
        }
        const found = await canvas.readAsset(assetId)
        if (found === undefined) {
          writeJson(res, 200, { ok: false, code: 'not-found', message: '画布资产不存在，可能已被清理。' })
          return
        }
        try {
          // The browser's node metadata knows the original file name and MIME
          // type; the content-addressed store only kept an extension-derived
          // pair, so the hints make the format decision more accurate. They are
          // hints only: the bytes always come from the host-side asset.
          const hintName = typeof body?.name === 'string' ? safeFileName(body.name) : ''
          const rawMime = typeof body?.mime === 'string' && body.mime.length <= 160 ? baseMime(body.mime) : ''
          const mime = rawMime === '' || rawMime === 'application/octet-stream' ? found.mime : rawMime
          writeJson(res, 200, {
            ok: true,
            preview: buildFilePreview({
              data: found.data,
              mime,
              name: hintName === '' ? assetId : hintName,
              url: `${CANVAS_API.asset}/${encodeURIComponent(assetId)}?inline=1`,
            }),
          })
        } catch (error) { writeJson(res, 200, { ok: false, code: 'preview-failed', message: messageOf(error) }) }
      },
    },
    // Standalone PPT conversion shares the skill runtime and asset store.
    {
      kind: 'exact', path: CANVAS_SKILL_API.pptRuntime,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        if (deps.pptRuntime === undefined) { writeJson(res, 200, { ok: false, message: 'PPT runtime unavailable' }); return }
        try {
          const runtime = body?.install === true ? await deps.pptRuntime.install() : await deps.pptRuntime.check()
          writeJson(res, 200, { ok: true, runtime })
        } catch (error) { writeJson(res, 200, { ok: false, message: messageOf(error) }) }
      },
    },
    {
      kind: 'exact', path: CANVAS_SKILL_API.pptTasks,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        if (deps.skills?.pptTasks === undefined) { writeJson(res, 200, { ok: false, message: 'PPT runtime unavailable' }); return }
        try { writeJson(res, 200, { ok: true, tasks: await deps.skills.pptTasks() }) }
        catch (error) { writeJson(res, 200, { ok: false, message: messageOf(error) }) }
      },
    },
    {
      kind: 'exact', path: CANVAS_SKILL_API.pptRun,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        if (!Array.isArray(body?.images) || body.images.length < 1 || body.images.length > 12
          || typeof body.offlineOcr !== 'boolean') {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: '请选择1–12张图片和OCR方式' }); return
        }
        const images: CanvasAssetRef[] = []
        for (const raw of body.images) {
          if (raw === null || typeof raw !== 'object' || typeof raw.assetId !== 'string' || !/^[\w.-]+$/.test(raw.assetId)) {
            writeJson(res, 200, { ok: false, code: 'bad-request', message: '图片资产无效' }); return
          }
          images.push({ assetId: raw.assetId, url: `${CANVAS_API.asset}/${encodeURIComponent(raw.assetId)}`, mime: '', width: 0, height: 0, bytes: 0, origin: 'upload' })
        }
        // The visual depth is optional; anything unrecognized falls back to the
        // configured default inside the runner rather than failing the request.
        const visualMode = body.visualMode === 'hybrid' || body.visualMode === 'regions' || body.visualMode === 'text'
          ? body.visualMode as 'hybrid' | 'regions' | 'text'
          : undefined
        if (deps.skills?.runPpt === undefined) { writeJson(res, 200, { ok: false, message: 'PPT runtime unavailable' }); return }
        try {
          const runtime = await deps.pptRuntime?.check()
          if (runtime !== undefined && !runtime.available) throw new Error(`editppt 尚未就绪，请在生图配置中检查或安装运行环境。${runtime.message}`)
          writeJson(res, 200, { ok: true, task: await deps.skills.runPpt({ images, offlineOcr: body.offlineOcr, ...parseSkillLanguage(body), ...visualMode === undefined ? {} : { visualMode } }) })
        } catch (error) { writeJson(res, 200, { ok: false, code: 'ppt-run-failed', message: messageOf(error) }) }
      },
    },
    // ------------------------------------------------ prompt reverse (studio)
    //
    // Same model call the canvas action makes, but addressed by asset id so the
    // studio can reverse a generated/history/gallery image without a canvas.
    {
      kind: 'exact',
      path: REVERSE_PROMPT_API.run,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        if (!Array.isArray(body?.images) || body.images.length < 1 || body.images.length > 6) {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: '请选择 1–6 张图片' }); return
        }
        const images: CanvasAssetRef[] = []
        for (const raw of body.images) {
          if (raw === null || typeof raw !== 'object' || typeof raw.assetId !== 'string' || !/^[\w.-]+$/.test(raw.assetId)) {
            writeJson(res, 200, { ok: false, code: 'bad-request', message: '图片资产无效' }); return
          }
          images.push({ assetId: raw.assetId, url: `${CANVAS_API.asset}/${encodeURIComponent(raw.assetId)}`, mime: '', width: 0, height: 0, bytes: 0, origin: 'upload' })
        }
        if (deps.skills?.reversePrompt === undefined) { writeJson(res, 200, { ok: false, message: 'reverse prompt unavailable' }); return }
        const detail = body.detail === 'brief' || body.detail === 'detailed' ? body.detail as 'brief' | 'detailed' : 'standard'
        const output = body.output === 'zh' || body.output === 'en' ? body.output as 'zh' | 'en' : 'follow'
        const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : ''
        try {
          const result = await deps.skills.reversePrompt({
            images,
            detail,
            output,
            ...instruction === '' ? {} : { instruction },
            ...parseSkillLanguage(body),
          })
          writeJson(res, 200, { ok: true, prompt: result.prompt })
        } catch (error) { writeJson(res, 200, { ok: false, code: 'reverse-failed', message: messageOf(error) }) }
      },
    },
    // --------------------------------------------------- canvas skills list
    {
      kind: 'exact',
      path: CANVAS_SKILL_API.list,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        if (deps.skills === undefined) {
          writeJson(res, 200, {
            ok: true,
            skills: [],
            agentAvailable: false,
            registryAvailable: false,
            reason: '本宿主未挂载技能注册表（ctx.skills），画布技能不可用。',
          })
          return
        }
        try { writeJson(res, 200, { ok: true, ...await deps.skills.list(parseSkillLanguage(body).language) }) }
        catch (error) { writeJson(res, 200, { ok: false, code: 'skills-failed', message: messageOf(error) }) }
      },
    },
    // ---------------------------------------------------- canvas skills run
    {
      kind: 'exact',
      path: CANVAS_SKILL_API.run,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const request = parseSkillRunRequest(body)
        if (request === undefined) {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: 'canvasId、skillId 与 nodeIds 是必填项' })
          return
        }
        if (deps.skills === undefined) {
          writeJson(res, 200, { ok: false, code: 'skills-unavailable', message: '本宿主未挂载技能运行时，画布技能不可用。' })
          return
        }
        try { writeJson(res, 200, { ok: true, task: await deps.skills.run(request) }) }
        catch (error) { writeJson(res, 200, { ok: false, code: 'skill-run-failed', message: messageOf(error) }) }
      },
    },
    // --------------------------------------------------- canvas skills task
    {
      kind: 'exact',
      path: CANVAS_SKILL_API.task,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        if (deps.skills === undefined) {
          writeJson(res, 200, { ok: false, code: 'not-found', message: '任务不存在' })
          return
        }
        // A canvas id without a task id lists the canvas's unfinished runs:
        // a reopened canvas rebuilds its live run cards from this.
        const canvasId = typeof body?.canvasId === 'string' ? body.canvasId.trim() : ''
        if (canvasId !== '') {
          writeJson(res, 200, { ok: true, tasks: deps.skills.tasksOfCanvas(canvasId) })
          return
        }
        const id = typeof body?.taskId === 'string' ? body.taskId.trim() : ''
        if (id === '') {
          writeJson(res, 200, { ok: false, code: 'not-found', message: '任务不存在' })
          return
        }
        const task = deps.skills.task(id)
        if (task === undefined) { writeJson(res, 200, { ok: false, code: 'not-found', message: '任务不存在' }); return }
        writeJson(res, 200, { ok: true, task })
      },
    },
    // ------------------------------------------------- canvas skills cancel
    {
      kind: 'exact',
      path: CANVAS_SKILL_API.cancel,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const id = typeof body?.taskId === 'string' ? body.taskId.trim() : ''
        if (id === '' || deps.skills === undefined) {
          writeJson(res, 200, { ok: false, code: 'not-found', message: '任务不存在' })
          return
        }
        try { writeJson(res, 200, { ok: true, cancelled: await deps.skills.cancel(id) }) }
        catch (error) { writeJson(res, 200, { ok: false, code: 'skill-cancel-failed', message: messageOf(error) }) }
      },
    },
    // -------------------------------------------------- skill library (local)
    {
      kind: 'exact',
      path: CANVAS_SKILL_API.library,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        if (deps.skillLibrary === undefined) {
          writeJson(res, 200, { ok: false, code: 'library-unavailable', message: '本宿主不支持管理本机技能库。' })
          return
        }
        try {
          writeJson(res, 200, { ok: true, library: await deps.skillLibrary.list(parseSkillLanguage(body)) })
        } catch (error) { writeJson(res, 200, { ok: false, code: 'library-failed', message: messageOf(error) }) }
      },
    },
    {
      kind: 'exact',
      path: CANVAS_SKILL_API.install,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        if (deps.skillLibrary === undefined) {
          writeJson(res, 200, { ok: false, code: 'library-unavailable', message: '本宿主不支持安装技能。' })
          return
        }
        const request = parseSkillInstallRequest(body)
        if (request === undefined) {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: '请提供技能来源链接或上传压缩包。' })
          return
        }
        try { writeJson(res, 200, await deps.skillLibrary.install(request)) }
        catch (error) { writeJson(res, 200, { ok: false, code: 'install-failed', message: messageOf(error) }) }
      },
    },
    {
      kind: 'exact',
      path: CANVAS_SKILL_API.remove,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        if (deps.skillLibrary === undefined) {
          writeJson(res, 200, { ok: false, code: 'library-unavailable', message: '本宿主不支持卸载技能。' })
          return
        }
        const name = typeof body?.name === 'string' ? body.name.trim() : ''
        if (name === '') {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: '缺少技能名。' })
          return
        }
        try { writeJson(res, 200, await deps.skillLibrary.remove(name, parseSkillLanguage(body))) }
        catch (error) { writeJson(res, 200, { ok: false, code: 'remove-failed', message: messageOf(error) }) }
      },
    },
    // ------------------------------------ skill configuration (declared per skill)
    {
      kind: 'exact',
      path: CANVAS_SKILL_API.configSave,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        if (deps.skillLibrary?.configSave === undefined) {
          writeJson(res, 200, { ok: false, code: 'library-unavailable', message: '本宿主不支持保存技能配置。' })
          return
        }
        const name = typeof body?.name === 'string' ? body.name.trim() : ''
        if (name === '') {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: '缺少技能名。' })
          return
        }
        const values = (Array.isArray(body?.values) ? body.values : [])
          .map(item => {
            if (item === null || typeof item !== 'object') return undefined
            const record = item as Record<string, unknown>
            const id = typeof record.id === 'string' ? record.id.trim() : ''
            if (id === '' || typeof record.value !== 'string') return undefined
            return { id, value: record.value }
          })
          .filter((item): item is { id: string; value: string } => item !== undefined)
          .slice(0, 64)
        try {
          writeJson(res, 200, await deps.skillLibrary.configSave({ name, values, ...parseSkillLanguage(body) }))
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'config-save-failed', message: messageOf(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: CANVAS_SKILL_API.configApply,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        if (deps.skillLibrary?.configApply === undefined) {
          writeJson(res, 200, { ok: false, code: 'library-unavailable', message: '本宿主不支持应用技能配置。' })
          return
        }
        const name = typeof body?.name === 'string' ? body.name.trim() : ''
        if (name === '') {
          writeJson(res, 200, { ok: false, code: 'bad-request', message: '缺少技能名。' })
          return
        }
        try {
          writeJson(res, 200, await deps.skillLibrary.configApply({ name, ...parseSkillLanguage(body) }))
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'config-apply-failed', message: messageOf(error) })
        }
      },
    },
    // --------------------------------------------------- templates list
    {
      kind: 'exact',
      path: TEMPLATES_API.list,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const sourceId = templateSourceOf(body)
        if (sourceId === undefined) {
          writeJson(res, 200, { ok: false, code: 'templates-source-unknown', message: `未知的模板库来源：${String(body?.source ?? '')}` })
          return
        }
        try {
          const result = await templates.list(sourceId)
          writeJson(res, 200, { ok: true, ...result })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'templates-failed', message: messageOf(error) })
        }
      },
    },
    // ------------------------------------------------- templates refresh
    {
      kind: 'exact',
      path: TEMPLATES_API.refresh,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const sourceId = templateSourceOf(body)
        if (sourceId === undefined) {
          writeJson(res, 200, { ok: false, code: 'templates-source-unknown', message: `未知的模板库来源：${String(body?.source ?? '')}` })
          return
        }
        try {
          const result = await templates.refresh(sourceId)
          writeJson(res, 200, { ok: true, ...result })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'templates-refresh-failed', message: messageOf(error) })
        }
      },
    },
    // --------------------------------------------- templates random sample
    {
      kind: 'exact',
      path: TEMPLATES_API.sample,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const requested = Number(body?.count)
        const count = Number.isFinite(requested) ? requested : 9
        try {
          writeJson(res, 200, { ok: true, samples: await templates.sample(count) })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'templates-sample-failed', message: messageOf(error) })
        }
      },
    },
    // -------------------------------------- templates image (prefix, proxied)
    {
      kind: 'prefix',
      path: TEMPLATES_API.image,
      handler: async (req, res) => {
        if (!authorize(req, res)) return
        if (req.method !== 'GET') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        // Source-scoped: /image/<sourceId>/<file> (file names collide across
        // sources, so the pool on disk is per source).
        const raw = imageFileFrom(req.url, TEMPLATES_API.image)
        const slash = raw?.indexOf('/') ?? -1
        const sourceId = slash > 0 ? raw!.slice(0, slash) : ''
        const file = slash > 0 ? raw!.slice(slash + 1) : ''
        if (sourceId === '' || !isTemplateSourceId(sourceId) || file === '') {
          writeJson(res, 404, { error: 'not found' })
          return
        }
        const found = await templates.readImage(sourceId, file)
        if (found === undefined) {
          writeJson(res, 404, { error: 'not found' })
          return
        }
        res.writeHead(200, {
          'content-type': found.mime,
          'content-length': found.data.length,
          // Cached on disk by the host; reference images are immutable per name.
          'cache-control': 'private, max-age=86400',
        })
        res.end(found.data)
      },
    },
    // ------------------------------------------ template favorites: list
    {
      kind: 'exact',
      path: TEMPLATE_FAVORITES_API.list,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          writeJson(res, 200, { ok: true, favorites: await favorites.list() })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'template-favorites-failed', message: messageOf(error) })
        }
      },
    },
    // ------------------------------------------- template favorites: add
    {
      kind: 'exact',
      path: TEMPLATE_FAVORITES_API.add,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const sourceId = templateSourceOf(body)
        const rawCase = body?.case
        if (sourceId === undefined || rawCase === null || typeof rawCase !== 'object') {
          writeJson(res, 200, { ok: false, code: 'template-favorite-invalid', message: '收藏请求缺少有效的来源或模板数据' })
          return
        }
        const record = rawCase as Record<string, unknown>
        const id = typeof record.id === 'number' && Number.isFinite(record.id)
          ? String(record.id)
          : typeof record.id === 'string'
            ? record.id.trim()
            : ''
        const title = typeof record.title === 'string' ? record.title.trim() : ''
        const prompt = typeof record.prompt === 'string' ? record.prompt.trim() : ''
        if (id === '' || title === '' || prompt === '') {
          writeJson(res, 200, { ok: false, code: 'template-favorite-invalid', message: '收藏请求缺少有效的模板数据' })
          return
        }
        try {
          writeJson(res, 200, { ok: true, favorites: await favorites.add(sourceId, rawCase as TemplateFavorite['case']) })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'template-favorites-failed', message: messageOf(error) })
        }
      },
    },
    // ---------------------------------------- template favorites: remove
    {
      kind: 'exact',
      path: TEMPLATE_FAVORITES_API.remove,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        const key = typeof body?.key === 'string' ? body.key : ''
        if (key === '') {
          writeJson(res, 200, { ok: false, code: 'template-favorite-invalid', message: '取消收藏请求缺少模板标识' })
          return
        }
        try {
          writeJson(res, 200, { ok: true, favorites: await favorites.remove(key) })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'template-favorites-failed', message: messageOf(error) })
        }
      },
    },
    // ------------------------------------------- data folder: reveal in OS
    {
      kind: 'exact',
      path: DATA_FOLDER_API,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = await readJsonBody(req)
        // The history header reveals the actual image folder (not the root):
        // users land where the generated files live. The gallery keeps its own
        // folder; the default stays the data root for older callers.
        const folder = body?.folder === 'history' ? 'images' : body?.folder === 'gallery' ? 'gallery' : ''
        const dir = folder === '' ? imageDataRoot() : path.join(imageDataRoot(), folder)
        try {
          await fsMkdir(dir, { recursive: true })
        } catch { /* reveal still works when the directory already exists */ }
        if (body?.open === false) {
          // Wiring probe for tests: resolve the path without spawning a shell.
          writeJson(res, 200, { ok: true, path: dir })
          return
        }
        try {
          const command = process.platform === 'win32'
            ? 'explorer.exe'
            : process.platform === 'darwin'
              ? 'open'
              : 'xdg-open'
          const child = spawn(command, [dir], { detached: true, stdio: 'ignore' })
          child.unref()
          writeJson(res, 200, { ok: true, path: dir })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'data-folder-failed', message: messageOf(error) })
        }
      },
    },
    // ------------------------------------------------- storage: probe upload
    {
      kind: 'exact',
      path: STORAGE_API.test,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const storage = deps.resolveStorage?.()
        if (storage === undefined) {
          writeJson(res, 200, { ok: false, code: 'storage-unavailable', message: '存储配置不可用' })
          return
        }
        try {
          const result = await testStorage(storage)
          writeJson(res, 200, { ok: true, ms: result.ms, key: result.key })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'storage-test-failed', message: messageOf(error) })
        }
      },
    },
  ]
}
