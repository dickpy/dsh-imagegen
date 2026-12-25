/**
 * Browser-side API client for the /api/dsh-imagegen route family. The only
 * data access path the panel uses — plain fetch, same origin.
 */

import { CANVAS_API, CANVAS_SKILL_API, CONVERSATION_IMAGE_API, DATA_FOLDER_API, DIAGNOSTICS_API, GALLERY_API, GENERATE_API, HISTORY_API, PROMPT_ENHANCE_API, REVERSE_PROMPT_API, STORAGE_API, TASK_API, TEMPLATE_FAVORITES_API, TEMPLATES_API, UPDATE_API, type PptRunRequest, type PptRuntimeStatus, type ReversePromptRequest, type CanvasAssetRef, type CanvasDocument, type CanvasFilePreview, type CanvasLayerPlan, type CanvasPresencePayload, type CanvasSkillCatalog, type CanvasSkillConfigApplyRequest, type CanvasSkillConfigApplyResult, type CanvasSkillConfigSaveRequest, type CanvasSkillConfigSaveResult, type CanvasSkillInstallRequest, type CanvasSkillInstallResult, type CanvasSkillLibrary, type CanvasSkillRemoveResult, type CanvasSkillRunRequest, type CanvasSkillTask, type CanvasSummary, type DiagnosticEntry, type GenerateRequest, type GenerateResult, type GenerationTask, type GenerationTaskSummary, type HistoryCategory, type HistoryEntry, type HistoryEntryInput, type TemplateCase, type TemplateFavorite, type TemplateListResult, type TemplateRefreshResult, type TemplateSample, type UpdateInfo } from '../protocol.ts'
import { SHARE_API } from '../protocol.ts'
import type { GalleryContents, GalleryFolderAction, GalleryPlacement } from '../protocol.ts'
import { activeImageGenLanguage } from './helpers.ts'

/** Fired when this client submits/retries/cancels a task so an idle poll loop wakes up. */
export const TASK_ACTIVITY_EVENT = 'dsh-imagegen:task-activity'

function notifyTaskActivity(): void {
  if (typeof document !== 'undefined') document.dispatchEvent(new Event(TASK_ACTIVITY_EVENT))
}

/** Error carrying the route's JSON error message. */
export class ImageGenApiError extends Error {
  /** Stable wire code from the host. */
  readonly code: string

  constructor(message: string, code = 'generate-failed') {
    super(message)
    this.name = 'ImageGenApiError'
    this.code = code
  }
}

/** Parse the { ok, ... } envelope or throw an ImageGenApiError. */
async function readEnvelope<T>(response: Response): Promise<T> {
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new ImageGenApiError(`HTTP ${response.status}: invalid JSON response`)
  }
  if (body === null || typeof body !== 'object') {
    throw new ImageGenApiError(`HTTP ${response.status}: malformed response`)
  }
  const record = body as { ok?: unknown; message?: unknown; code?: unknown }
  if (record.ok !== true) {
    throw new ImageGenApiError(
      typeof record.message === 'string' ? record.message : `HTTP ${response.status}`,
      typeof record.code === 'string' ? record.code : 'generate-failed',
    )
  }
  return body as T
}

/** The browser half's data entry point. */
export class ImageGenApi {
  async shareImage(image: Blob): Promise<string> {
    const response = await fetch(SHARE_API.upload, { method: 'POST', body: image })
    return (await readEnvelope<{ ok: true; link: string }>(response)).link
  }

  async testImageSharing(): Promise<void> {
    await readEnvelope<{ ok: true }>(await fetch(SHARE_API.test, { method: 'POST' }))
  }
  async pptRun(request: Omit<PptRunRequest, 'language'>): Promise<CanvasSkillTask> {
    const response = await fetch(CANVAS_SKILL_API.pptRun, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...request, language: activeImageGenLanguage() }) })
    return (await readEnvelope<{ ok: true; task: CanvasSkillTask }>(response)).task
  }

  async pptTasks(): Promise<CanvasSkillTask[]> {
    return (await readEnvelope<{ ok: true; tasks: CanvasSkillTask[] }>(await fetch(CANVAS_SKILL_API.pptTasks, { method: 'POST' }))).tasks
  }

  async pptRuntime(install = false): Promise<PptRuntimeStatus> {
    const response = await fetch(CANVAS_SKILL_API.pptRuntime, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ install }) })
    return (await readEnvelope<{ ok: true; runtime: PptRuntimeStatus }>(response)).runtime
  }

  /** Ask the host to check the latest stable GitHub Release. */
  async updateCheck(): Promise<UpdateInfo> {
    const response = await fetch(UPDATE_API.check, { method: 'POST' })
    const body = await readEnvelope<{ ok: true; update: UpdateInfo }>(response)
    return body.update
  }

  /** Ask the host to install a previously discovered Release. */
  async updateApply(version: string): Promise<{ updatedVersion: string; restartRequired: boolean }> {
    const response = await fetch(UPDATE_API.apply, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version }),
    })
    const body = await readEnvelope<{ ok: true; updatedVersion: string; restartRequired: boolean }>(response)
    return { updatedVersion: body.updatedVersion, restartRequired: body.restartRequired }
  }

  /** Forward one generate request to the host proxy. */
  async generate(request: GenerateRequest): Promise<GenerateResult> {
    const response = await fetch(GENERATE_API, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    })
    const body = await readEnvelope<{ ok: true; images: GenerateResult['images']; history?: HistoryEntry[]; historyError?: string; partialError?: string }>(response)
    return {
      images: body.images,
      ...body.history === undefined ? {} : { history: body.history },
      ...body.historyError === undefined ? {} : { historyError: body.historyError },
      ...body.partialError === undefined ? {} : { partialError: body.partialError },
    }
  }

  /** Ask the configured chat model to expand a concise image prompt. */
  async enhancePrompt(prompt: string): Promise<string> {
    const response = await fetch(PROMPT_ENHANCE_API.enhance, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt }),
    })
    const body = await readEnvelope<{ ok: true; prompt: string }>(response)
    return body.prompt
  }

  /** Polish one existing generation prompt through the configured chat model. */
  async polishPrompt(prompt: string): Promise<string> {
    const response = await fetch(PROMPT_ENHANCE_API.enhance, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt, mode: 'polish' }),
    })
    const body = await readEnvelope<{ ok: true; prompt: string }>(response)
    return body.prompt
  }

  /**
   * Reverse-engineer a generation prompt from already-uploaded images through
   * the configured vision chat model. The host owns the model, the detail and
   * output-language shaping; this only carries the request.
   */
  async reversePrompt(request: Omit<ReversePromptRequest, 'language'>): Promise<string> {
    const response = await fetch(REVERSE_PROMPT_API.run, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...request, language: activeImageGenLanguage() }),
    })
    const body = await readEnvelope<{ ok: true; prompt: string }>(response)
    return body.prompt
  }

  /** Stage a generated image as a durable reference for `/edit_image`. */
  async attachConversationImage(sessionId: string, dataUrl: string, name: string): Promise<void> {
    const response = await fetch(CONVERSATION_IMAGE_API, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, dataUrl, name }),
    })
    await readEnvelope<{ ok: true }>(response)
  }

  async taskSubmit(request: GenerateRequest): Promise<GenerationTask> {
    const response = await fetch(TASK_API.submit, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) })
    const { task } = await readEnvelope<{ ok: true; task: GenerationTask }>(response)
    notifyTaskActivity()
    return task
  }

  async taskList(): Promise<GenerationTaskSummary[]> {
    const response = await fetch(TASK_API.list, { method: 'POST' })
    return (await readEnvelope<{ ok: true; tasks: GenerationTaskSummary[] }>(response)).tasks
  }

  /** Fetch one task with its reference image and completed result payload. */
  async taskGet(id: string): Promise<GenerationTask> {
    const response = await fetch(TASK_API.get, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })
    return (await readEnvelope<{ ok: true; task: GenerationTask }>(response)).task
  }

  async taskCancel(id: string): Promise<GenerationTask> {
    const response = await fetch(TASK_API.cancel, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })
    const { task } = await readEnvelope<{ ok: true; task: GenerationTask }>(response)
    notifyTaskActivity()
    return task
  }

  async taskRetry(id: string): Promise<GenerationTask> {
    const response = await fetch(TASK_API.retry, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })
    const { task } = await readEnvelope<{ ok: true; task: GenerationTask }>(response)
    notifyTaskActivity()
    return task
  }

  /**
   * The retained record of upstream attempts (#38). Read after a failure to
   * see which address was called, what came back, and how long it took.
   */
  async diagnosticsList(): Promise<DiagnosticEntry[]> {
    const response = await fetch(DIAGNOSTICS_API.list, { method: 'POST' })
    return (await readEnvelope<{ ok: true; entries: DiagnosticEntry[] }>(response)).entries
  }

  /** Drop the retained attempts. */
  async diagnosticsClear(): Promise<void> {
    const response = await fetch(DIAGNOSTICS_API.clear, { method: 'POST' })
    await readEnvelope<{ ok: true }>(response)
  }

  /** List the host-persisted history (newest first). */
  async historyList(): Promise<HistoryEntry[]> {
    const response = await fetch(HISTORY_API.list, { method: 'POST' })
    const body = await readEnvelope<{ ok: true; entries: HistoryEntry[] }>(response)
    return body.entries
  }

  /** Remove one history entry by id. */
  async historyRemove(id: string): Promise<HistoryEntry[]> {
    const response = await fetch(HISTORY_API.remove, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    })
    const body = await readEnvelope<{ ok: true; entries: HistoryEntry[] }>(response)
    return body.entries
  }

  /** Remove several history entries in one request. */
  async historyRemoveMany(ids: readonly string[]): Promise<HistoryEntry[]> {
    const response = await fetch(HISTORY_API.remove, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids }),
    })
    const body = await readEnvelope<{ ok: true; entries: HistoryEntry[] }>(response)
    return body.entries
  }

  /** Clear the entire history. */
  async historyClear(): Promise<HistoryEntry[]> {
    const response = await fetch(HISTORY_API.clear, { method: 'POST' })
    const body = await readEnvelope<{ ok: true; entries: HistoryEntry[] }>(response)
    return body.entries
  }

  /** List the user-created folders shown above the history list. */
  async historyCategories(): Promise<HistoryCategory[]> {
    const response = await fetch(HISTORY_API.categories, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'list' }),
    })
    const body = await readEnvelope<{ ok: true; categories: HistoryCategory[] }>(response)
    return body.categories
  }

  /** Create a category; the host mints its stable id. */
  async historyCreateCategory(name: string, parentId: string | null = null): Promise<{ categories: HistoryCategory[]; category: HistoryCategory }> {
    const response = await fetch(HISTORY_API.categories, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'create', name, parentId }),
    })
    const body = await readEnvelope<{ ok: true; categories: HistoryCategory[]; category: HistoryCategory }>(response)
    return { categories: body.categories, category: body.category }
  }

  async historyRenameCategory(id: string, name: string): Promise<HistoryCategory[]> {
    const response = await fetch(HISTORY_API.categories, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'rename', id, name }),
    })
    const body = await readEnvelope<{ ok: true; categories: HistoryCategory[] }>(response)
    return body.categories
  }

  async historyDeleteCategory(id: string): Promise<{ categories: HistoryCategory[]; entries: HistoryEntry[] }> {
    const response = await fetch(HISTORY_API.categories, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'delete', id }),
    })
    const body = await readEnvelope<{ ok: true; categories: HistoryCategory[]; entries: HistoryEntry[] }>(response)
    return { categories: body.categories, entries: body.entries }
  }

  /** Move history rows into a category, or null to return them to All. */
  async historyAssignCategories(ids: string[], categoryId: string | null): Promise<HistoryEntry[]> {
    const response = await fetch(HISTORY_API.assign, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids, categoryId }),
    })
    const body = await readEnvelope<{ ok: true; entries: HistoryEntry[] }>(response)
    return body.entries
  }

  /** Rename the display title of a whole history group; empty resets to the prompt. */
  async historyRenameTitle(ids: string[], title: string): Promise<HistoryEntry[]> {
    const response = await fetch(HISTORY_API.title, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids, title }),
    })
    const body = await readEnvelope<{ ok: true; entries: HistoryEntry[] }>(response)
    return body.entries
  }

  /** Upload one browser-generated small JPEG thumbnail to the host cache. */
  async saveThumbnail(kind: 'history' | 'gallery', file: string, dataUrl: string): Promise<string | undefined> {
    const base = kind === 'history' ? HISTORY_API.thumbnail : GALLERY_API.thumbnail
    const response = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ file, dataUrl }),
    })
    const body = await readEnvelope<{ ok: true; url: string }>(response)
    return body.url
  }

  /** List the host-persisted gallery (newest first). */
  async galleryList(): Promise<HistoryEntry[]> {
    return (await this.galleryContents()).entries
  }

  async galleryContents(): Promise<GalleryContents> {
    const response = await fetch(GALLERY_API.list, { method: 'POST' })
    const { entries, folders = [] } = await readEnvelope<GalleryContents & { ok: true }>(response)
    return { entries, folders }
  }

  /** Save one image or use an existing content-identical asset. */
  async galleryAppend(entry: HistoryEntryInput, placement?: GalleryPlacement): Promise<{ entries: HistoryEntry[]; added: boolean }> {
    const response = await fetch(GALLERY_API.append, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ entry, placement }),
    })
    const body = await readEnvelope<{ ok: true; entries: HistoryEntry[]; added: boolean }>(response)
    return { entries: body.entries, added: body.added }
  }

  async galleryUpdateFolders(action: GalleryFolderAction): Promise<GalleryContents> {
    const response = await fetch(GALLERY_API.folders, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(action),
    })
    const { entries, folders } = await readEnvelope<GalleryContents & { ok: true }>(response)
    return { entries, folders }
  }

  /** Remove one gallery entry by id. */
  async galleryRemove(id: string): Promise<HistoryEntry[]> {
    const response = await fetch(GALLERY_API.remove, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    })
    const body = await readEnvelope<{ ok: true; entries: HistoryEntry[] }>(response)
    return body.entries
  }

  /** Clear the entire gallery. */
  async galleryClear(): Promise<HistoryEntry[]> {
    const response = await fetch(GALLERY_API.clear, { method: 'POST' })
    const body = await readEnvelope<{ ok: true; entries: HistoryEntry[] }>(response)
    return body.entries
  }

  async gallerySetTags(id: string, tags: string[]): Promise<HistoryEntry[]> {
    const response = await fetch(GALLERY_API.tags, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, tags }) })
    return (await readEnvelope<{ ok: true; entries: HistoryEntry[] }>(response)).entries
  }

  async canvasList(): Promise<CanvasSummary[]> {
    const response = await fetch(CANVAS_API.list, { method: 'POST' })
    return (await readEnvelope<{ ok: true; projects: CanvasSummary[] }>(response)).projects
  }

  async canvasCreate(title?: string): Promise<CanvasDocument> {
    const response = await fetch(CANVAS_API.create, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title }) })
    return (await readEnvelope<{ ok: true; document: CanvasDocument }>(response)).document
  }

  async canvasRead(id: string): Promise<CanvasDocument> {
    const response = await fetch(CANVAS_API.read, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })
    return (await readEnvelope<{ ok: true; document: CanvasDocument }>(response)).document
  }

  async canvasSave(document: CanvasDocument, expectedRevision: number): Promise<CanvasDocument> {
    const response = await fetch(CANVAS_API.save, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ document, expectedRevision }) })
    return (await readEnvelope<{ ok: true; document: CanvasDocument }>(response)).document
  }

  async canvasRemove(id: string): Promise<CanvasSummary[]> {
    const response = await fetch(CANVAS_API.remove, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })
    return (await readEnvelope<{ ok: true; projects: CanvasSummary[] }>(response)).projects
  }

  async canvasFavorite(id: string, favorite: boolean): Promise<CanvasSummary[]> {
    const response = await fetch(CANVAS_API.favorite, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, favorite }) })
    return (await readEnvelope<{ ok: true; projects: CanvasSummary[] }>(response)).projects
  }

  /** Mirror the active canvas and selection so Agent tools can read them. */
  async canvasPresence(payload: CanvasPresencePayload | null): Promise<void> {
    const response = await fetch(CANVAS_API.presence, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload === null ? { clear: true } : payload) })
    await readEnvelope<{ ok: true }>(response)
  }

  async canvasUpload(dataUrl: string, width: number, height: number, meta: { origin?: string; originId?: string; entryId?: string; imageIndex?: number } = {}): Promise<CanvasAssetRef> {
    const response = await fetch(CANVAS_API.assetUpload, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dataUrl, width, height, ...meta }) })
    return (await readEnvelope<{ ok: true; asset: CanvasAssetRef }>(response)).asset
  }

  async canvasImport(source: 'history' | 'gallery', entryId: string, imageIndex: number, width: number, height: number): Promise<CanvasAssetRef> {
    const response = await fetch(CANVAS_API.assetImport, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source, entryId, imageIndex, width, height }) })
    return (await readEnvelope<{ ok: true; asset: CanvasAssetRef }>(response)).asset
  }

  /** Ask the host's chat model to decompose one image into editable layers. */
  async canvasLayers(image: string): Promise<CanvasLayerPlan> {
    const response = await fetch(CANVAS_API.layers, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ image }) })
    return (await readEnvelope<{ ok: true; plan: CanvasLayerPlan }>(response)).plan
  }

  /**
   * Upload one arbitrary file for a canvas file node. The File object travels
   * as the raw request body (no base64 inflation) with its name in the query
   * and its type in the content-type header.
   */
  async canvasFileUpload(file: File): Promise<CanvasAssetRef> {
    const response = await fetch(`${CANVAS_API.fileUpload}?name=${encodeURIComponent(file.name)}`, {
      method: 'POST',
      headers: { 'content-type': file.type === '' ? 'application/octet-stream' : file.type },
      body: file,
    })
    return (await readEnvelope<{ ok: true; asset: CanvasAssetRef }>(response)).asset
  }

  /**
   * Ask the host for one canvas file node's readable content. Media types come
   * back as an inline URL; text, spreadsheets, office documents and archives
   * come back decoded and bounded.
   */
  async canvasFilePreview(asset: { assetId: string; name?: string; mime?: string }): Promise<CanvasFilePreview> {
    const response = await fetch(CANVAS_API.filePreview, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(asset),
    })
    return (await readEnvelope<{ ok: true; preview: CanvasFilePreview }>(response)).preview
  }

  /** Read the skill catalog offered to canvas nodes. */
  async canvasSkillsList(): Promise<CanvasSkillCatalog> {
    const response = await fetch(CANVAS_SKILL_API.list, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ language: activeImageGenLanguage() }),
    })
    const body = await readEnvelope<{ ok: true } & CanvasSkillCatalog>(response)
    return {
      skills: body.skills,
      agentAvailable: body.agentAvailable,
      registryAvailable: body.registryAvailable,
      installed: body.installed ?? [],
      // The deck driver selection must survive this rebuild, or the PPT
      // workspace falls back to the agent-only gate and disables its button for
      // a pipeline that is actually ready to run.
      ...body.deckExecution === undefined ? {} : { deckExecution: body.deckExecution },
      ...body.reason === undefined ? {} : { reason: body.reason },
    }
  }

  /** Inspect the local skill library (`~/.dsh/skills`). */
  async canvasSkillLibrary(): Promise<CanvasSkillLibrary> {
    const response = await fetch(CANVAS_SKILL_API.library, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ language: activeImageGenLanguage() }),
    })
    return (await readEnvelope<{ ok: true; library: CanvasSkillLibrary }>(response)).library
  }

  /** Install skills from URLs and/or an archive asset uploaded to the canvas. */
  async canvasSkillInstall(request: CanvasSkillInstallRequest): Promise<CanvasSkillInstallResult> {
    const response = await fetch(CANVAS_SKILL_API.install, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...request, language: activeImageGenLanguage() }),
    })
    return await readEnvelope<CanvasSkillInstallResult>(response)
  }

  /** Remove one installed skill. */
  async canvasSkillRemove(name: string): Promise<CanvasSkillRemoveResult> {
    const response = await fetch(CANVAS_SKILL_API.remove, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, language: activeImageGenLanguage() }),
    })
    return await readEnvelope<CanvasSkillRemoveResult>(response)
  }

  /** Save the values one skill's own declaration asked for. */
  async canvasSkillConfigSave(request: CanvasSkillConfigSaveRequest): Promise<CanvasSkillConfigSaveResult> {
    const response = await fetch(CANVAS_SKILL_API.configSave, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...request, language: activeImageGenLanguage() }),
    })
    return await readEnvelope<CanvasSkillConfigSaveResult>(response)
  }

  /** Run a skill declaration's `apply` steps (its CLI or a config file). */
  async canvasSkillConfigApply(request: CanvasSkillConfigApplyRequest): Promise<CanvasSkillConfigApplyResult> {
    const response = await fetch(CANVAS_SKILL_API.configApply, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...request, language: activeImageGenLanguage() }),
    })
    return await readEnvelope<CanvasSkillConfigApplyResult>(response)
  }

  /** Queue one skill run; the task is polled through {@link canvasSkillTask}. */
  async canvasSkillRun(request: CanvasSkillRunRequest): Promise<CanvasSkillTask> {
    const response = await fetch(CANVAS_SKILL_API.run, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...request, language: activeImageGenLanguage() }),
    })
    return (await readEnvelope<{ ok: true; task: CanvasSkillTask }>(response)).task
  }

  /** One skill-run snapshot. */
  async canvasSkillTask(taskId: string): Promise<CanvasSkillTask> {
    const response = await fetch(CANVAS_SKILL_API.task, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId, language: activeImageGenLanguage() }),
    })
    return (await readEnvelope<{ ok: true; task: CanvasSkillTask }>(response)).task
  }

  /** Unfinished skill runs of one canvas (rebuilds run cards after a reload). */
  async canvasSkillTasks(canvasId: string): Promise<CanvasSkillTask[]> {
    const response = await fetch(CANVAS_SKILL_API.task, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ canvasId, language: activeImageGenLanguage() }),
    })
    return (await readEnvelope<{ ok: true; tasks: CanvasSkillTask[] }>(response)).tasks
  }

  /** Ask the host to cancel a queued or running skill run. */
  async canvasSkillCancel(taskId: string): Promise<boolean> {
    const response = await fetch(CANVAS_SKILL_API.cancel, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId, language: activeImageGenLanguage() }),
    })
    return (await readEnvelope<{ ok: true; cancelled: boolean }>(response)).cancelled
  }

  /** Fetch one template source's list (bundled snapshot or refreshed copy). */
  async templatesList(sourceId: string): Promise<TemplateListResult> {
    const response = await fetch(TEMPLATES_API.list, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: sourceId }) })
    const body = await readEnvelope<TemplateListResult & { ok: true }>(response)
    return {
      sourceId: body.sourceId,
      cases: body.cases,
      total: body.total,
      origin: body.origin,
      repository: body.repository,
      fetchedAt: body.fetchedAt,
    }
  }

  /** Re-download one template source's list from its upstream mirror (host-side). */
  async templatesRefresh(sourceId: string): Promise<TemplateRefreshResult> {
    const response = await fetch(TEMPLATES_API.refresh, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: sourceId }) })
    const body = await readEnvelope<TemplateRefreshResult & { ok: true }>(response)
    return { sourceId: body.sourceId, total: body.total, fetchedAt: body.fetchedAt }
  }

  /** Draw random cases across every source (studio inspiration wall). */
  async templatesSample(count: number): Promise<TemplateSample[]> {
    const response = await fetch(TEMPLATES_API.sample, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ count }) })
    return (await readEnvelope<{ ok: true; samples: TemplateSample[] }>(response)).samples
  }

  /** List the host-persisted template favorites. */
  async favoritesList(): Promise<TemplateFavorite[]> {
    const response = await fetch(TEMPLATE_FAVORITES_API.list, { method: 'POST' })
    return (await readEnvelope<{ ok: true; favorites: TemplateFavorite[] }>(response)).favorites
  }

  /** Reveal one of the host data folders in the OS file manager. */
  async openDataFolder(folder: 'history' | 'gallery' | 'root' = 'root'): Promise<{ ok: boolean; path?: string; message?: string }> {
    const response = await fetch(DATA_FOLDER_API, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ folder }) })
    return await readEnvelope<{ ok: true; path: string }>(response)
  }

  /** Probe the configured S3-compatible object storage with a small upload. */
  async storageTest(): Promise<{ ok: boolean; ms?: number; key?: string; message?: string }> {
    const response = await fetch(STORAGE_API.test, { method: 'POST' })
    return await readEnvelope<{ ok: true; ms: number; key: string }>(response)
  }

  /** Star one template (the host keeps a full case snapshot). */
  async favoritesAdd(sourceId: string, item: TemplateCase): Promise<TemplateFavorite[]> {
    const response = await fetch(TEMPLATE_FAVORITES_API.add, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: sourceId, case: item }),
    })
    return (await readEnvelope<{ ok: true; favorites: TemplateFavorite[] }>(response)).favorites
  }

  /** Unstar one template by its favorites key. */
  async favoritesRemove(key: string): Promise<TemplateFavorite[]> {
    const response = await fetch(TEMPLATE_FAVORITES_API.remove, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key }),
    })
    return (await readEnvelope<{ ok: true; favorites: TemplateFavorite[] }>(response)).favorites
  }
}
