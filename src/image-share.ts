import { detectImageMime } from './image-format.ts'

export const MAX_SHARE_IMAGE_BYTES = 32 * 1024 * 1024
const DAY_SECONDS = 24 * 60 * 60

/** An embedded test image keeps the probe independent of the user's files. */
export const SHARE_PROBE_IMAGE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVQoz2P8eXQVAymAiSTVoxpGNQwpDQCOeAKIa5uWrAAAAABJRU5ErkJggg==',
  'base64',
)

export class ImageShareError extends Error {
  readonly code: 'share-invalid-image' | 'share-upload-failed'

  constructor(code: ImageShareError['code'], message: string) {
    super(message)
    this.code = code
  }
}

/** Upload only the selected raster to a fixed provider using host-side credentials. */
export async function uploadSharedImage(data: Buffer, key: string, expiresIn = DAY_SECONDS): Promise<string> {
  const mime = detectImageMime(data)
  if (mime === undefined || data.length > MAX_SHARE_IMAGE_BYTES) {
    throw new ImageShareError('share-invalid-image', 'Select a PNG, JPEG, WebP or GIF image of at most 32 MB.')
  }

  const url = new URL('https://api.imgbb.com/1/upload')
  url.searchParams.set('key', key)
  url.searchParams.set('expiration', String(expiresIn))
  const extension = mime === 'image/jpeg' ? 'jpg' : mime.slice('image/'.length)
  const form = new FormData()
  form.set('image', new Blob([new Uint8Array(data)], { type: mime }), `dsh-imagegen.${extension}`)

  try {
    const response = await fetch(url, { method: 'POST', body: form, redirect: 'error', signal: AbortSignal.timeout(45_000) })
    if (!response.ok) throw new Error('Provider rejected the upload')
    const payload = await response.json() as { success?: boolean; data?: { url_viewer?: string } }
    if (payload.success !== true || typeof payload.data?.url_viewer !== 'string') throw new Error('Missing viewer URL')
    const viewer = new URL(payload.data.url_viewer)
    if (viewer.origin !== 'https://ibb.co' || viewer.username !== '' || viewer.password !== '') throw new Error('Invalid viewer URL')
    return viewer.href
  } catch {
    // Provider/network errors can include request URLs with key material.
    throw new ImageShareError('share-upload-failed', 'ImgBB could not accept the upload. Check your API key and network connection.')
  }
}
