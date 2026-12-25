/**
 * Host-persisted generation history: images are stored as individual files
 * under ~/.dsh/dsh-imagegen/images/ and an index.json keeps the metadata +
 * file names. This makes the history survive across browsers/devices that
 * connect to the same DSH host, and keeps list responses small (the browser
 * loads image bytes lazily through the history image route).
 *
 * Framework-free (node:fs only) so the route layer can drive it directly.
 */

import { promises as fs } from 'node:fs'
import { EDIT_REFERENCE_MAX_BYTES, EDIT_REFERENCE_TOTAL_BYTES, MAX_EDIT_REFERENCES } from './edit-reference-policy.ts'
import { randomUUID } from 'node:crypto'
import { pickImageMetadata } from './image-metadata.ts'
import path from 'node:path'
import { HISTORY_API, HISTORY_CATEGORY_MAX_DEPTH, type GeneratedImage, type GenerateMode, type HistoryCategory, type HistoryEntry, type HistoryEntryInput } from './protocol.ts'
import { sanitizeRefName } from './ref-name.ts'
import { clearThumbnails, readThumbnail, removeThumbnail, thumbnailFileOf, writeThumbnail } from './image-thumbnails.ts'
import { notifyImageSaved } from './storage-sync.ts'
import { imageDataRoot } from './image-storage-path.ts'

function imagesDir(root: string): string { return path.join(root, 'images') }
function refsDir(root: string): string { return path.join(root, 'refs') }
function categoriesFile(root: string): string { return path.join(root, 'categories.json') }

// History mutations read and replace one shared index. Serialize them so
// overlapping requests cannot each read an old index and lose the other's row.
let pendingMutation: Promise<void> = Promise.resolve()

function mutateHistory<T>(operation: () => Promise<T>): Promise<T> {
  const next = pendingMutation.then(operation, operation)
  pendingMutation = next.then(() => undefined, () => undefined)
  return next
}

/** One image's on-disk record (file name + mime, never base64). */
interface StoredImage {
  file: string
  mime: string
  revisedPrompt?: string
  durationMs?: number
  width?: number
  height?: number
  model?: string
  channelId?: string
  channel?: string
  upstream?: string
}

/** One entry's on-disk record. */
interface StoredEntry {
  id: string
  createdAt: number
  mode: GenerateMode
  model: string
  prompt: string
  title?: string
  size: string
  quality: string
  detail: string
  n: number
  images: StoredImage[]
  refs?: StoredImage[]
  parentId?: string
  parentImageIndex?: number
  threadId?: string
  refName?: string
  channelId?: string
  channel?: string
  comparisonId?: string
  comparisonModels?: string[]
  categoryId?: string
  workflow?: 'ecommerce'
  projectId?: string
  projectName?: string
  slotKey?: string
  slotLabel?: string
  canvas?: HistoryEntryInput['canvas']
  tags?: string[]
}

/** The index.json shape. */
interface IndexFile {
  entries: StoredEntry[]
}

/** The categories.json shape. */
interface CategoriesFile {
  categories: HistoryCategory[]
}

/** File extension for a MIME type (image file names). */
function extensionOf(mime: string): string {
  switch (mime.split(';')[0]!.trim()) {
    case 'image/jpeg': return 'jpg'
    case 'image/webp': return 'webp'
    case 'image/gif': return 'gif'
    default: return 'png'
  }
}

/** MIME type for a stored image file name (image route responses). */
function mimeOfFile(file: string): string {
  const ext = path.extname(file).toLowerCase()
  switch (ext) {
    case '.jpg':
    case '.jpeg': return 'image/jpeg'
    case '.webp': return 'image/webp'
    case '.gif': return 'image/gif'
    default: return 'image/png'
  }
}

/** Sanitize an entry id for use as a file-name prefix. */
function safeId(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9-]/g, '-')
  return /^[a-zA-Z0-9]/.test(cleaned) ? cleaned : `entry${cleaned}`
}

/** Parsed index memo: list/pagination requests reuse the same rows while the
 *  file is unchanged instead of re-reading and re-parsing the whole index. */
const indexMemo = new Map<string, { signature: string; entries: StoredEntry[] }>()

async function indexSignature(file: string): Promise<string> {
  try {
    const stat = await fs.stat(file)
    return `${stat.size}:${stat.mtimeMs}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    throw error
  }
}

/** Treat only a missing index as empty. A failed read must never replace it. */
async function readIndex(root: string): Promise<StoredEntry[]> {
  const index = path.join(root, 'index.json')
  const signature = await indexSignature(index)
  if (signature === 'missing') { indexMemo.delete(root); return [] }
  const memo = indexMemo.get(root)
  if (memo !== undefined && memo.signature === signature) return memo.entries
  let raw: string
  try {
    raw = await fs.readFile(index, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') { indexMemo.delete(root); return [] }
    throw error
  }
  const invalidIndex = 'History index is invalid (index.json). Existing history was preserved.'
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch (error) { throw new Error(invalidIndex, { cause: error }) }
  const entries = (parsed as Partial<IndexFile> | null)?.entries
  if (!Array.isArray(entries) || !entries.every(isStoredEntry)) throw new Error(invalidIndex)
  indexMemo.set(root, { signature, entries })
  return entries
}

/** Persist the index. */
async function writeIndex(root: string, entries: StoredEntry[]): Promise<void> {
  await fs.mkdir(root, { recursive: true })
  const payload: IndexFile = { entries }
  const index = path.join(root, 'index.json')
  const tmp = `${index}.tmp-${process.pid}`
  try {
    await fs.writeFile(tmp, JSON.stringify(payload), 'utf8')
    await fs.rename(tmp, index)
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw error
  }
  indexMemo.delete(root)
}

/** Treat only a missing categories file as empty; never replace a failed read. */
async function readCategories(root: string): Promise<HistoryCategory[]> {
  let raw: string
  try {
    raw = await fs.readFile(categoriesFile(root), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const invalidCategories = 'History categories are invalid (categories.json). Existing categories were preserved.'
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch (error) { throw new Error(invalidCategories, { cause: error }) }
  const categories = (parsed as Partial<CategoriesFile> | null)?.categories
  if (!Array.isArray(categories) || !categories.every(isStoredCategory)) throw new Error(invalidCategories)
  return categories
}

/** Persist the category catalog. */
async function writeCategories(root: string, categories: HistoryCategory[]): Promise<void> {
  await fs.mkdir(root, { recursive: true })
  const payload: CategoriesFile = { categories }
  const file = categoriesFile(root)
  const tmp = `${file}.tmp-${process.pid}`
  try {
    await fs.writeFile(tmp, JSON.stringify(payload), 'utf8')
    await fs.rename(tmp, file)
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

/** Structural guard for a stored entry. */
function isStoredEntry(value: unknown): value is StoredEntry {
  if (value === null || typeof value !== 'object') return false
  const entry = value as Record<string, unknown>
  return typeof entry.id === 'string'
    && typeof entry.createdAt === 'number'
    && (entry.mode === 'text' || entry.mode === 'edit')
    && (entry.workflow === undefined || entry.workflow === 'ecommerce')
    && (entry.projectId === undefined || typeof entry.projectId === 'string')
    && (entry.projectName === undefined || typeof entry.projectName === 'string')
    && (entry.slotKey === undefined || typeof entry.slotKey === 'string')
    && (entry.slotLabel === undefined || typeof entry.slotLabel === 'string')
    && (entry.refs === undefined || Array.isArray(entry.refs) && entry.refs.every(ref => {
      if (ref === null || typeof ref !== 'object') return false
      const record = ref as Record<string, unknown>
      return typeof record.file === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9-]*-[0-9]+\.(png|jpg|jpeg|webp|gif)$/.test(record.file)
        && typeof record.mime === 'string'
    }))
    && (entry.parentId === undefined || typeof entry.parentId === 'string')
    && (entry.threadId === undefined || typeof entry.threadId === 'string')
    && (entry.categoryId === undefined || typeof entry.categoryId === 'string')
    && (entry.title === undefined || typeof entry.title === 'string')
    && (entry.tags === undefined || Array.isArray(entry.tags) && entry.tags.every(tag => typeof tag === 'string'))
    && (entry.parentImageIndex === undefined || Number.isInteger(entry.parentImageIndex) && Number(entry.parentImageIndex) >= 0)
    && typeof entry.prompt === 'string'
    && Array.isArray(entry.images)
    && entry.images.every(image => {
      if (image === null || typeof image !== 'object') return false
      const record = image as Record<string, unknown>
      return typeof record.file === 'string' && typeof record.mime === 'string'
    })
}

/** Structural guard for one category. */
function isStoredCategory(value: unknown): value is HistoryCategory {
  if (value === null || typeof value !== 'object') return false
  const category = value as Record<string, unknown>
  return typeof category.id === 'string'
    && category.id !== ''
    && typeof category.name === 'string'
    && category.name.trim() !== ''
    && typeof category.createdAt === 'number'
    && (category.parentId === undefined || typeof category.parentId === 'string')
}

/** Resolve a category's zero-based depth; undefined means a broken chain. */
function categoryDepth(categories: HistoryCategory[], id: string): number | undefined {
  const byId = new Map(categories.map(category => [category.id, category]))
  const seen = new Set<string>()
  let current: string | undefined = id
  let depth = 0
  while (current !== undefined) {
    if (seen.has(current)) return undefined
    seen.add(current)
    const category = byId.get(current)
    if (category === undefined) return undefined
    if (category.parentId === undefined) return depth
    current = category.parentId
    depth += 1
  }
  return undefined
}

/** Remove one entry's image files (best effort). */
async function removeEntryFiles(root: string, entry: StoredEntry): Promise<void> {
  for (const ref of entry.refs ?? []) {
    if (path.basename(ref.file) === ref.file) await fs.rm(path.join(refsDir(root), ref.file), { force: true }).catch(() => {})
  }
  for (const image of entry.images) {
    if (path.basename(image.file) === image.file) await fs.rm(path.join(imagesDir(root), image.file), { force: true }).catch(() => {})
    await removeThumbnail(root, image.file)
  }
}

/** Project a stored entry onto the wire shape (image URLs). */
function toWire(entry: StoredEntry): HistoryEntry {
  const refName = sanitizeRefName(entry.refName)
  return {
    id: entry.id,
    createdAt: entry.createdAt,
    mode: entry.mode,
    model: entry.model,
    prompt: entry.prompt,
    ...entry.title === undefined ? {} : { title: entry.title },
    size: entry.size,
    quality: entry.quality,
    detail: entry.detail,
    n: entry.n,
    images: entry.images.map(image => {
      const thumb = thumbnailFileOf(image.file)
      return {
        url: `/api/dsh-imagegen/history/image/${image.file}`,
        mime: image.mime,
        ...thumb === undefined ? {} : { thumbUrl: `${HISTORY_API.thumbnail}/${thumb}` },
        ...image.revisedPrompt === undefined ? {} : { revisedPrompt: image.revisedPrompt },
        ...image.durationMs === undefined ? {} : { durationMs: image.durationMs },
        ...pickImageMetadata(image),
      }
    }),
    refs: (entry.refs ?? []).map(ref => ({ url: `/api/dsh-imagegen/history/image/refs/${ref.file}`, mime: ref.mime })),
    parentId: entry.parentId,
    parentImageIndex: entry.parentImageIndex,
    threadId: entry.threadId,
    ...refName === undefined ? {} : { refName },
    ...entry.channel === undefined ? {} : { channel: entry.channel },
    ...entry.channelId === undefined ? {} : { channelId: entry.channelId },
    ...entry.comparisonId === undefined ? {} : { comparisonId: entry.comparisonId },
    ...entry.comparisonModels === undefined ? {} : { comparisonModels: entry.comparisonModels },
    ...entry.categoryId === undefined ? {} : { categoryId: entry.categoryId },
    ...entry.tags === undefined ? {} : { tags: entry.tags },
    ...entry.workflow === undefined ? {} : { workflow: entry.workflow },
    ...entry.projectId === undefined ? {} : { projectId: entry.projectId },
    ...entry.projectName === undefined ? {} : { projectName: entry.projectName },
    ...entry.slotKey === undefined ? {} : { slotKey: entry.slotKey },
    ...entry.slotLabel === undefined ? {} : { slotLabel: entry.slotLabel },
    ...entry.canvas === undefined ? {} : { canvas: entry.canvas },
  }
}

/**
 * List the persisted history, newest first, as wire entries. Legacy indexes
 * with exponentially grown refName fields are compacted in place on the first
 * read so every later list/pagination call reads a small file.
 */
export async function listHistory(): Promise<HistoryEntry[]> {
  const root = imageDataRoot()
  return mutateHistory(async () => {
    const entries = await readIndex(root)
    let dirty = false
    const compacted = entries.map(entry => {
      const clean = sanitizeRefName(entry.refName)
      if (clean === entry.refName) return entry
      dirty = true
      return clean === undefined ? (({ refName: _removed, ...rest }) => rest)(entry) : { ...entry, refName: clean }
    })
    if (dirty) await writeIndex(root, compacted)
    return compacted.map(toWire)
  })
}

/** Save one browser-generated JPEG thumbnail for a stored history image. */
export async function saveHistoryThumb(file: string, dataUrl: string): Promise<string | undefined> {
  return writeThumbnail(imageDataRoot(), file, dataUrl)
}

/** Read a cached history thumbnail; undefined on a cold cache. */
export async function readHistoryThumb(file: string): Promise<Buffer | undefined> {
  return readThumbnail(imageDataRoot(), file)
}

/** List the user-created history categories. */
export async function listHistoryCategories(): Promise<HistoryCategory[]> {
  return readCategories(imageDataRoot())
}

/** Create one category and return the full catalog plus the new row. */
export async function createHistoryCategory(name: string, parentId?: string | null): Promise<{ categories: HistoryCategory[]; category: HistoryCategory }> {
  const root = imageDataRoot()
  return mutateHistory(async () => {
    const categories = await readCategories(root)
    const clean = name.trim()
    if (clean === '') throw new Error('category name is required')
    if (clean.length > 64) throw new Error('category name is too long')
    const parent = parentId ?? undefined
    if (parent !== undefined) {
      const parentDepth = categoryDepth(categories, parent)
      if (parentDepth === undefined) throw new Error('parent category not found')
      if (parentDepth >= HISTORY_CATEGORY_MAX_DEPTH) {
        throw new Error(`category nesting is limited to ${HISTORY_CATEGORY_MAX_DEPTH + 1} levels`)
      }
    }
    const category: HistoryCategory = { id: randomUUID(), name: clean, createdAt: Date.now(), ...parent === undefined ? {} : { parentId: parent } }
    const next = [...categories, category]
    await writeCategories(root, next)
    return { categories: next, category }
  })
}

/** Rename one category; an unknown id leaves the catalog unchanged. */
export async function renameHistoryCategory(id: string, name: string): Promise<HistoryCategory[]> {
  const root = imageDataRoot()
  return mutateHistory(async () => {
    const clean = name.trim()
    if (clean === '') throw new Error('category name is required')
    if (clean.length > 64) throw new Error('category name is too long')
    const categories = await readCategories(root)
    const next = categories.map(category => category.id === id ? { ...category, name: clean } : category)
    if (next.some((category, index) => category.name !== categories[index]!.name)) await writeCategories(root, next)
    return next
  })
}

/** Delete a category and return its entries to the uncategorized pool. */
export async function deleteHistoryCategory(id: string): Promise<{ categories: HistoryCategory[]; entries: HistoryEntry[] }> {
  const root = imageDataRoot()
  return mutateHistory(async () => {
    const [categories, entries] = await Promise.all([readCategories(root), readIndex(root)])
    const target = categories.find(category => category.id === id)
    const nextCategories = categories
      .filter(category => category.id !== id)
      .map(category => {
        if (category.parentId !== id) return category
        if (target?.parentId === undefined) {
          const { parentId: _parentId, ...rest } = category
          return rest
        }
        return { ...category, parentId: target.parentId }
      })
    let changed = false
    const nextEntries = entries.map(entry => {
      if (entry.categoryId !== id) return entry
      changed = true
      const { categoryId: _removed, ...rest } = entry
      return rest
    })
    // Write the index first so a failed categories write can roll the entries
    // back; the reverse order leaves history rows pointing at a deleted folder.
    let wroteIndex = false
    try {
      if (changed) {
        await writeIndex(root, nextEntries)
        wroteIndex = true
      }
      if (nextCategories.length !== categories.length) await writeCategories(root, nextCategories)
    } catch (error) {
      if (wroteIndex) await writeIndex(root, entries).catch(() => {})
      throw error
    }
    return { categories: nextCategories, entries: nextEntries.map(toWire) }
  })
}

/** Move any number of history entries into one category, or out of all of them. */
export async function assignHistoryCategory(ids: string[], categoryId: string | null): Promise<HistoryEntry[]> {
  const root = imageDataRoot()
  return mutateHistory(async () => {
    const [categories, entries] = await Promise.all([readCategories(root), readIndex(root)])
    if (categoryId !== null && !categories.some(category => category.id === categoryId)) {
      throw new Error('history category not found')
    }
    const wanted = new Set(ids)
    let changed = false
    const next = entries.map(entry => {
      if (!wanted.has(entry.id)) return entry
      if (entry.categoryId === (categoryId ?? undefined)) return entry
      changed = true
      if (categoryId === null) {
        const { categoryId: _removed, ...rest } = entry
        return rest
      }
      return { ...entry, categoryId }
    })
    if (changed) await writeIndex(root, next)
    return next.map(toWire)
  })
}

/** Set or clear the display title on every entry of one history group. */
export async function renameHistoryTitle(ids: string[], title: string): Promise<HistoryEntry[]> {
  const root = imageDataRoot()
  return mutateHistory(async () => {
    const clean = title.trim()
    if (clean.length > 200) throw new Error('history title is too long')
    const wanted = new Set(ids)
    const entries = await readIndex(root)
    let changed = false
    const next = entries.map(entry => {
      if (!wanted.has(entry.id)) return entry
      if (clean === '') {
        if (entry.title === undefined) return entry
        changed = true
        const { title: _title, ...rest } = entry
        return rest
      }
      if (entry.title === clean) return entry
      changed = true
      return { ...entry, title: clean }
    })
    if (changed) await writeIndex(root, next)
    return next.map(toWire)
  })
}

/** Append one generation while retaining all previous records and files. */
export async function appendHistory(input: HistoryEntryInput): Promise<HistoryEntry[]> {
  const root = imageDataRoot()
  return mutateHistory(async () => {
    const previous = await readIndex(root)
    if (previous.some(entry => entry.id === input.id)) return previous.map(toWire)
    await fs.mkdir(imagesDir(root), { recursive: true })
    await fs.mkdir(refsDir(root), { recursive: true })
    const prefix = safeId(input.id)
    const storedImages: StoredImage[] = []
    const storedRefs: StoredImage[] = []
    const writtenFiles: string[] = []
    const writeImage = async (filePath: string, b64: string): Promise<void> => {
      const handle = await fs.open(filePath, 'wx')
      writtenFiles.push(filePath)
      try { await handle.writeFile(Buffer.from(b64, 'base64')) } finally { await handle.close() }
    }
    const parent = input.mode === 'edit' ? previous.find(entry => entry.id === input.parentId) : undefined
    const parentIndex = input.parentImageIndex ?? 0
    const lineage = parent?.images[parentIndex] === undefined ? {} : {
      parentId: parent.id, parentImageIndex: parentIndex, threadId: parent.threadId ?? parent.id,
    }
    const refName = sanitizeRefName(input.refName)
    const entry: StoredEntry = {
      id: input.id,
      createdAt: input.createdAt,
      mode: input.mode,
      model: input.model,
      prompt: input.prompt,
      size: input.size,
      quality: input.quality,
      detail: input.detail,
      n: input.n,
      images: storedImages,
      refs: storedRefs,
      ...lineage,
      ...input.categoryId === undefined ? {} : { categoryId: input.categoryId },
      ...refName === undefined ? {} : { refName },
      ...input.channelId === undefined ? {} : { channelId: input.channelId },
      ...input.channel === undefined ? {} : { channel: input.channel },
      ...input.comparisonId === undefined ? {} : { comparisonId: input.comparisonId },
      ...input.comparisonModels === undefined ? {} : { comparisonModels: input.comparisonModels },
      ...input.workflow === undefined ? {} : { workflow: input.workflow },
      ...input.projectId === undefined ? {} : { projectId: input.projectId },
      ...input.projectName === undefined ? {} : { projectName: input.projectName },
      ...input.slotKey === undefined ? {} : { slotKey: input.slotKey },
      ...input.slotLabel === undefined ? {} : { slotLabel: input.slotLabel },
      ...input.canvas === undefined ? {} : { canvas: input.canvas },
    }
    const merged = [entry, ...previous]
    try {
      for (let index = 0; index < input.images.length; index++) {
        const image = input.images[index]!
        const file = `${prefix}-${index}.${extensionOf(image.mime)}`
        await writeImage(path.join(imagesDir(root), file), image.b64)
        storedImages.push({
          file,
          mime: image.mime,
          ...image.revisedPrompt === undefined ? {} : { revisedPrompt: image.revisedPrompt },
          ...image.durationMs === undefined ? {} : { durationMs: image.durationMs },
          ...pickImageMetadata(image),
        })
      }
      const refs = input.refs ?? []
      const sizes = refs.map(ref => Buffer.byteLength(ref.b64, 'base64'))
      if (refs.length <= MAX_EDIT_REFERENCES && sizes.every(size => size <= EDIT_REFERENCE_MAX_BYTES) && sizes.reduce((sum, size) => sum + size, 0) <= EDIT_REFERENCE_TOTAL_BYTES) {
        for (const [index, ref] of refs.entries()) {
          const file = `${prefix}-ref-${index}.${extensionOf(ref.mime)}`
          await writeImage(path.join(refsDir(root), file), ref.b64)
          storedRefs.push({ file, mime: ref.mime })
        }
      }
      await writeIndex(root, merged)
    } catch (error) {
      for (const file of writtenFiles) await fs.rm(file, { force: true }).catch(() => {})
      throw error
    }
    for (const image of storedImages) notifyImageSaved('history', path.join(imagesDir(root), image.file))
    return merged.map(toWire)
  })
}

/** Remove one entry (and its image files). */
export async function removeHistory(id: string): Promise<HistoryEntry[]> {
  const root = imageDataRoot()
  return mutateHistory(async () => {
    const previous = await readIndex(root)
    const targets = previous.filter(entry => entry.id === id)
    if (targets.length === 0) return previous.map(toWire)
    const kept = previous.filter(entry => entry.id !== id)
    await writeIndex(root, kept)
    for (const target of targets) await removeEntryFiles(root, target)
    return kept.map(toWire)
  })
}

/** Remove several entries in one index write (batch delete). */
export async function removeHistoryMany(ids: readonly string[]): Promise<HistoryEntry[]> {
  const root = imageDataRoot()
  const targetIds = new Set(ids.filter(id => typeof id === 'string' && id !== ''))
  if (targetIds.size === 0) return listHistory()
  return mutateHistory(async () => {
    const previous = await readIndex(root)
    const targets = previous.filter(entry => targetIds.has(entry.id))
    if (targets.length === 0) return previous.map(toWire)
    const kept = previous.filter(entry => !targetIds.has(entry.id))
    await writeIndex(root, kept)
    for (const target of targets) await removeEntryFiles(root, target)
    return kept.map(toWire)
  })
}

/** Remove every entry (and all image files). */
export async function clearHistory(): Promise<HistoryEntry[]> {
  const root = imageDataRoot()
  return mutateHistory(async () => {
    const previous = await readIndex(root)
    await writeIndex(root, [])
    for (const entry of previous) await removeEntryFiles(root, entry)
    await clearThumbnails(root)
    return []
  })
}

/** Read one saved task, never scanning orphan files or writing a new entry. */
export async function readHistoryTask(id: string): Promise<{ images: GeneratedImage[]; refs: string[] } | undefined> {
  const root = imageDataRoot()
  const entry = (await readIndex(root)).find(item => item.id === id)
  if (!entry) return undefined
  const images: GeneratedImage[] = []
  const refs: string[] = []
  for (const [historyImageIndex, image] of entry.images.entries()) {
    const stored = await readImageAt(root, image.file)
    if (!stored) return undefined
    images.push({
      ...pickImageMetadata(image), historyId: id, historyImageIndex,
      mime: image.mime, b64: stored.data.toString('base64'),
      ...image.revisedPrompt === undefined ? {} : { revisedPrompt: image.revisedPrompt },
      ...image.durationMs === undefined ? {} : { durationMs: image.durationMs },
    })
  }
  for (const ref of entry.refs ?? []) {
    const stored = await readImageAt(root, `refs/${ref.file}`)
    if (!stored) return undefined
    refs.push(`data:${ref.mime};base64,${stored.data.toString('base64')}`)
  }
  return { images, refs }
}

/** Read one stored image file by its (validated) file name. */
export async function readHistoryImage(file: string): Promise<{ data: Buffer; mime: string } | undefined> {
  return readImageAt(imageDataRoot(), file)
}

async function readImageAt(root: string, file: string): Promise<{ data: Buffer; mime: string } | undefined> {
  const reference = file.startsWith('refs/')
  if (reference) file = file.slice('refs/'.length)
  // Only accept <id>-<index>.<png|jpg|jpeg|webp|gif> — the exact names this
  // store writes — so the route can never escape the images directory.
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*-[0-9]+\.(png|jpg|jpeg|webp|gif)$/.test(file)) return undefined
  try {
    const data = await fs.readFile(path.join(reference ? refsDir(root) : imagesDir(root), file))
    return { data, mime: mimeOfFile(file) }
  } catch {
    return undefined
  }
}
