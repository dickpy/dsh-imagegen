/**
 * Host-persisted gallery (user-curated favorites): mirrors the history store
 * (image files + an index.json under ~/.dsh/dsh-imagegen/gallery/) but with no
 * size cap — every entry is an explicit user choice. Appends are deduplicated
 * by image content so re-adding the same image can organize the existing entry.
 *
 * Framework-free (node:fs + node:crypto only) so the route layer can drive it
 * directly.
 */

import { promises as fs } from 'node:fs'
import { pickImageMetadata } from './image-metadata.ts'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { GALLERY_API, GALLERY_FOLDER_NAME_LIMIT, type GalleryContents, type GalleryFolder, type GalleryFolderAction, type GalleryPlacement, type GenerateMode, type HistoryEntry, type HistoryEntryInput } from './protocol.ts'
import { sanitizeRefName } from './ref-name.ts'
import { clearThumbnails, readThumbnail, removeThumbnail, thumbnailFileOf, writeThumbnail } from './image-thumbnails.ts'
import { notifyImageSaved } from './storage-sync.ts'
import { imageDataRoot } from './image-storage-path.ts'

function galleryDir(): string { return path.join(imageDataRoot(), 'gallery') }
function indexPath(root: string): string { return path.join(root, 'index.json') }
function imagesDir(root: string): string { return path.join(root, 'images') }

/** One gallery entry carries the same wire shape as a history entry. */
export interface GalleryAppendResult {
  /** The full gallery list after the append (newest first). */
  entries: HistoryEntry[]
  /** Whether a new entry was added or an existing one was reused. */
  added: boolean
}

export class GalleryFolderError extends Error {
  readonly code: 'gallery-folder-name' | 'gallery-folder-duplicate' | 'gallery-folder-missing' | 'gallery-entry-missing'

  constructor(code: GalleryFolderError['code'], message: string) {
    super(message)
    this.code = code
  }
}

// Gallery mutations read and replace one shared index. Serialize them so
// overlapping requests cannot each read an old index and lose the other's row.
let pendingMutation: Promise<void> = Promise.resolve()

function mutateGallery<T>(operation: (root: string) => Promise<T>): Promise<T> {
  // Settings can switch directories while a mutation is queued or awaiting I/O.
  const root = galleryDir()
  const next = pendingMutation.then(() => operation(root))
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

/** One entry's on-disk record. `hash` fingerprints the first image so the
 *  store can refuse duplicate appends cheaply. */
interface StoredEntry {
  id: string
  createdAt: number
  mode: GenerateMode
  model: string
  prompt: string
  size: string
  quality: string
  detail: string
  n: number
  images: StoredImage[]
  hash?: string
  refName?: string
  tags?: string[]
  folderId?: string
  channelId?: string
  channel?: string
  workflow?: 'ecommerce'
  projectId?: string
  projectName?: string
  slotKey?: string
  slotLabel?: string
  canvas?: HistoryEntryInput['canvas']
}

/** The index.json shape. */
interface IndexFile {
  entries: StoredEntry[]
  folders: GalleryFolder[]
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
  return cleaned === '' ? 'entry' : cleaned
}

/** Short content fingerprint of the entry's first image. */
function fingerprint(input: HistoryEntryInput): string | undefined {
  const first = input.images[0]
  if (first === undefined) return undefined
  return createHash('sha1').update(first.b64).digest('hex')
}

/** Ensure the storage directories exist. */
async function ensureDirs(root: string): Promise<void> {
  await fs.mkdir(imagesDir(root), { recursive: true })
}

/** Keep the newest backups only, so repeated corruption cannot grow unbounded. */
async function trimQuarantine(dir: string, prefix: string, keep: number): Promise<void> {
  try {
    const names = (await fs.readdir(dir)).filter(name => name.startsWith(prefix)).sort()
    for (const name of names.slice(0, Math.max(0, names.length - keep))) {
      await fs.rm(path.join(dir, name), { force: true })
    }
  } catch {
    // Best effort: pruning old backups must not block the read path.
  }
}

/**
 * Copy a corrupt index aside before the next write can overwrite it. Every
 * distinct corruption episode gets its own backup (detected by file
 * size+mtime), re-reads of the same corrupt file do not, and only the newest
 * three backups are kept so repeated corruption cannot accumulate files.
 */
let quarantineSignature = ''

async function quarantineIndex(root: string): Promise<void> {
  try {
    const file = indexPath(root)
    const stat = await fs.stat(file)
    const signature = `${file}:${stat.size}:${stat.mtimeMs}`
    if (signature === quarantineSignature) return
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const prefix = 'index.json.bad-'
    await fs.copyFile(file, path.join(root, `${prefix}${stamp}`))
    quarantineSignature = signature
    await trimQuarantine(root, prefix, 3)
  } catch {
    // Best effort: a failing backup must not block the read path.
  }
}

/** Read the index, tolerating a missing/corrupt file. A corrupt file is backed
 *  up (see quarantineIndex) instead of being silently overwritten by the next
 *  write, so the previous gallery stays recoverable by hand. A failed read
 *  (EACCES, EBUSY, ...) is not "empty": reporting it as empty would let the
 *  next append replace the index without a backup. */
async function readIndex(root: string): Promise<IndexFile> {
  let raw: string
  try {
    raw = await fs.readFile(indexPath(root), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [], folders: [] }
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    await quarantineIndex(root)
    return { entries: [], folders: [] }
  }
  if (parsed === null || typeof parsed !== 'object') {
    await quarantineIndex(root)
    return { entries: [], folders: [] }
  }
  const { entries, folders: rawFolders = [] } = parsed as { entries?: unknown; folders?: unknown }
  if (!Array.isArray(entries)) {
    await quarantineIndex(root)
    return { entries: [], folders: [] }
  }
  const valid = entries.filter(isStoredEntry)
  const folders = Array.isArray(rawFolders) ? rawFolders.filter(isStoredFolder) : []
  const folderIds = new Set(folders.map(folder => folder.id))
  const unknownFolders = valid.filter(entry => entry.folderId !== undefined && !folderIds.has(entry.folderId))
  if (valid.length !== entries.length || !Array.isArray(rawFolders) || folders.length !== rawFolders.length || unknownFolders.length > 0) {
    // Partial corruption: keep serving the valid rows, but preserve what was
    // on disk before the next write drops the invalid ones.
    await quarantineIndex(root)
  }
  for (const entry of unknownFolders) delete entry.folderId
  return { entries: valid, folders }
}

/** Persist the index. */
async function writeIndex(root: string, index: IndexFile): Promise<void> {
  await ensureDirs(root)
  const file = indexPath(root)
  const tmp = `${file}.tmp-${process.pid}`
  try {
    await fs.writeFile(tmp, JSON.stringify(index), 'utf8')
    await fs.rename(tmp, file)
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

function isStoredFolder(value: unknown): value is GalleryFolder {
  if (value === null || typeof value !== 'object') return false
  const folder = value as Record<string, unknown>
  return typeof folder.id === 'string' && folder.id !== '' && typeof folder.name === 'string' && folder.name.trim() !== ''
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
    && typeof entry.prompt === 'string'
    && Array.isArray(entry.images)
    && entry.images.every(image => {
      if (image === null || typeof image !== 'object') return false
      const record = image as Record<string, unknown>
      return typeof record.file === 'string' && typeof record.mime === 'string'
    })
}

/** Remove one entry's image files (best effort). */
async function removeImageFiles(root: string, images: StoredImage[]): Promise<void> {
  for (const image of images) {
    try { await fs.rm(path.join(imagesDir(root), image.file), { force: true }) } catch { /* ignore */ }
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
    size: entry.size,
    quality: entry.quality,
    detail: entry.detail,
    n: entry.n,
    images: entry.images.map(image => {
      const thumb = thumbnailFileOf(image.file)
      return {
        url: `/api/dsh-imagegen/gallery/image/${image.file}`,
        mime: image.mime,
        ...thumb === undefined ? {} : { thumbUrl: `${GALLERY_API.thumbnail}/${thumb}` },
        ...image.revisedPrompt === undefined ? {} : { revisedPrompt: image.revisedPrompt },
        ...image.durationMs === undefined ? {} : { durationMs: image.durationMs },
        ...pickImageMetadata(image),
      }
    }),
    ...refName === undefined ? {} : { refName },
    ...entry.tags === undefined ? {} : { tags: entry.tags },
    ...entry.folderId === undefined ? {} : { folderId: entry.folderId },
    ...entry.channel === undefined ? {} : { channel: entry.channel },
    ...entry.channelId === undefined ? {} : { channelId: entry.channelId },
    ...entry.workflow === undefined ? {} : { workflow: entry.workflow },
    ...entry.projectId === undefined ? {} : { projectId: entry.projectId },
    ...entry.projectName === undefined ? {} : { projectName: entry.projectName },
    ...entry.slotKey === undefined ? {} : { slotKey: entry.slotKey },
    ...entry.slotLabel === undefined ? {} : { slotLabel: entry.slotLabel },
    ...entry.canvas === undefined ? {} : { canvas: entry.canvas },
  }
}

/** List the persisted gallery, newest first, as wire entries. */
export async function listGallery(): Promise<HistoryEntry[]> {
  return (await listGalleryContents()).entries
}

export async function listGalleryContents(): Promise<GalleryContents> {
  const { entries, folders } = await readIndex(galleryDir())
  return { entries: entries.map(toWire), folders }
}

function normalizedTags(tags: string[]): string[] {
  return [...new Set(tags.map(tag => tag.trim()).filter(Boolean))].slice(0, 20)
}

function requireFolder(folders: GalleryFolder[], id: string): GalleryFolder {
  const folder = folders.find(item => item.id === id)
  if (folder === undefined) throw new GalleryFolderError('gallery-folder-missing', 'Gallery folder no longer exists')
  return folder
}

function folderName(folders: GalleryFolder[], name: string, exceptId?: string): string {
  const trimmed = name.trim()
  if (trimmed === '' || trimmed.length > GALLERY_FOLDER_NAME_LIMIT) {
    throw new GalleryFolderError('gallery-folder-name', 'Invalid gallery folder name')
  }
  if (folders.some(folder => folder.id !== exceptId && folder.name.toLowerCase() === trimmed.toLowerCase())) {
    throw new GalleryFolderError('gallery-folder-duplicate', 'A gallery folder with this name already exists')
  }
  return trimmed
}

function placeEntry(entry: StoredEntry, folderId: string | null): void {
  if (folderId === null) delete entry.folderId
  else entry.folderId = folderId
}

/** Append or organize an image in the same transaction as content deduplication. */
export async function appendGallery(input: HistoryEntryInput, placement?: GalleryPlacement): Promise<GalleryAppendResult> {
  return mutateGallery(async root => {
    const index = await readIndex(root)
    if (placement !== undefined && placement.folderId !== null) requireFolder(index.folders, placement.folderId)
    const hash = fingerprint(input)
    const existing = hash === undefined ? undefined : index.entries.find(entry => entry.hash === hash)
    if (existing !== undefined) {
      if (placement !== undefined) {
        placeEntry(existing, placement.folderId)
        if (placement.tags.length > 0) existing.tags = normalizedTags([...(existing.tags ?? []), ...placement.tags])
        await writeIndex(root, index)
      }
      return { entries: index.entries.map(toWire), added: false }
    }
    await ensureDirs(root)
    const prefix = safeId(input.id)
    const storedImages: StoredImage[] = []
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
      ...hash === undefined ? {} : { hash },
      ...refName === undefined ? {} : { refName },
      ...input.channelId === undefined ? {} : { channelId: input.channelId },
      ...input.channel === undefined ? {} : { channel: input.channel },
      ...input.workflow === undefined ? {} : { workflow: input.workflow },
      ...input.projectId === undefined ? {} : { projectId: input.projectId },
      ...input.projectName === undefined ? {} : { projectName: input.projectName },
      ...input.slotKey === undefined ? {} : { slotKey: input.slotKey },
      ...input.slotLabel === undefined ? {} : { slotLabel: input.slotLabel },
      ...input.canvas === undefined ? {} : { canvas: input.canvas },
    }
    if (placement !== undefined) {
      placeEntry(entry, placement.folderId)
      if (placement.tags.length > 0) entry.tags = normalizedTags(placement.tags)
    }
    try {
      for (const [position, image] of input.images.entries()) {
        const file = `${prefix}-${position}.${extensionOf(image.mime)}`
        const handle = await fs.open(path.join(imagesDir(root), file), 'wx')
        storedImages.push({
          file,
          mime: image.mime,
          ...image.revisedPrompt === undefined ? {} : { revisedPrompt: image.revisedPrompt },
          ...image.durationMs === undefined ? {} : { durationMs: image.durationMs },
          ...pickImageMetadata(image),
        })
        try { await handle.writeFile(Buffer.from(image.b64, 'base64')) } finally { await handle.close() }
      }
      index.entries.unshift(entry)
      await writeIndex(root, index)
    } catch (error) {
      await removeImageFiles(root, storedImages)
      throw error
    }
    for (const image of storedImages) notifyImageSaved('gallery', path.join(imagesDir(root), image.file))
    return { entries: index.entries.map(toWire), added: true }
  })
}

/** Remove one entry (and its image files). */
export async function removeGallery(id: string): Promise<HistoryEntry[]> {
  return mutateGallery(async root => {
    const index = await readIndex(root)
    const target = index.entries.find(entry => entry.id === id)
    index.entries = index.entries.filter(entry => entry.id !== id)
    await writeIndex(root, index)
    if (target !== undefined) await removeImageFiles(root, target.images)
    return index.entries.map(toWire)
  })
}

/** Replace the user-managed labels for one gallery entry. */
export async function updateGalleryTags(id: string, tags: string[]): Promise<HistoryEntry[]> {
  return mutateGallery(async root => {
    const index = await readIndex(root)
    const target = index.entries.find(entry => entry.id === id)
    if (target !== undefined) target.tags = normalizedTags(tags)
    await writeIndex(root, index)
    return index.entries.map(toWire)
  })
}

/** Keep folder membership and folder definitions in one atomic index write. */
export async function updateGalleryFolders(request: GalleryFolderAction): Promise<GalleryContents> {
  return mutateGallery(async root => {
    const index = await readIndex(root)
    switch (request.action) {
      case 'create':
        index.folders.push({ id: randomUUID(), name: folderName(index.folders, request.name) })
        break
      case 'rename':
        requireFolder(index.folders, request.folderId).name = folderName(index.folders, request.name, request.folderId)
        break
      case 'remove':
        requireFolder(index.folders, request.folderId)
        index.folders = index.folders.filter(folder => folder.id !== request.folderId)
        for (const entry of index.entries) {
          if (entry.folderId === request.folderId) placeEntry(entry, null)
        }
        break
      case 'move': {
        if (request.folderId !== null) requireFolder(index.folders, request.folderId)
        const ids = new Set(request.entryIds)
        const entries = index.entries.filter(entry => ids.has(entry.id))
        if (entries.length !== ids.size) throw new GalleryFolderError('gallery-entry-missing', 'A selected gallery image no longer exists')
        for (const entry of entries) placeEntry(entry, request.folderId)
        break
      }
    }
    await writeIndex(root, index)
    return { entries: index.entries.map(toWire), folders: index.folders }
  })
}

/** Remove every entry (and all image files). */
export async function clearGallery(): Promise<HistoryEntry[]> {
  return mutateGallery(async root => {
    const { entries, folders } = await readIndex(root)
    await writeIndex(root, { entries: [], folders })
    for (const entry of entries) await removeImageFiles(root, entry.images)
    await clearThumbnails(root)
    return []
  })
}

/** Save one browser-generated JPEG thumbnail for a gallery image. */
export async function saveGalleryThumb(file: string, dataUrl: string): Promise<string | undefined> {
  return writeThumbnail(galleryDir(), file, dataUrl)
}

/** Read a cached gallery thumbnail; undefined on a cold cache. */
export async function readGalleryThumb(file: string): Promise<Buffer | undefined> {
  return readThumbnail(galleryDir(), file)
}

/** Read one stored image file by its (validated) file name. */
export async function readGalleryImage(file: string): Promise<{ data: Buffer; mime: string } | undefined> {
  // Only accept <id>-<index>.<png|jpg|jpeg|webp|gif> — the exact names this
  // store writes — so the route can never escape the images directory.
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*-[0-9]+\.(png|jpg|jpeg|webp|gif)$/.test(file)) return undefined
  try {
    const data = await fs.readFile(path.join(imagesDir(galleryDir()), file))
    return { data, mime: mimeOfFile(file) }
  } catch {
    return undefined
  }
}
