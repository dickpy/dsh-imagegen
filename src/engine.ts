/**
 * Upstream proxy engine: forwards a generate request to the configured
 * OpenAI-compatible image endpoint (/images/generations for text-to-image,
 * /images/edits for image-to-image) and normalizes the response to base64
 * images so the browser never fetches the upstream itself.
 *
 * Framework-free (no cordis imports) so the route layer and tests can drive
 * it directly.
 */

import { isChatCompletionsUrl, isModelScopeInference, resolveChannelProtocol, type ChannelProtocolPreference, type GeneratedImage, type GenerateRequest, type GenerateResult } from './protocol.ts'
import { detectImageMime } from './image-format.ts'
import { imageDimensions } from './image-dimensions.ts'
import { describeModel, familyIdOf, geminiImageSizeCap, isNanoBanana3, isWan27Image, modelFamily, promptCharLimit } from './model-catalog.ts'
import { EDIT_REFERENCE_MAX_BYTES, EDIT_REFERENCE_TOTAL_BYTES, upstreamEditReferenceLimit, usesJsonGenerationEdits } from './edit-reference-policy.ts'
import { validImageExtraBody, type ImageExtraBody } from './image-extra-body.ts'
import { bodyByteLength, excerptOf, networkErrorFields, readResponseExcerpt, readResponseText, recordDiagnostic, type DiagnosticPhase } from './diagnostics-store.ts'

/** The upstream credentials the panel's settings card configures. */
export interface UpstreamConfig {
  /** Base URL of the OpenAI-compatible endpoint, e.g. https://api.openai.com/v1 */
  apiUrl: string
  /** Bearer API key. */
  apiKey: string
  /** Use apiUrl verbatim as the generation endpoint instead of appending /images/*. */
  apiUrlFull?: boolean
  /** Use JSON /images/generations for a one-image edit. */
  editViaGenerations?: boolean
  /** Watermark preference for models that advertise the capability. */
  watermark?: boolean
  /** Prompt expansion preference for models that advertise the capability. */
  promptExtend?: boolean
  extraBody?: ImageExtraBody
  /** Request protocol; auto infers chat-completions from an exact chat URL. */
  protocol?: ChannelProtocolPreference
  /** Built-in provider preset id; native adapters (Cloudflare) use it to dispatch. */
  preset?: string
  /** Channel display name, recorded in diagnostics so a failure maps to a settings row. */
  channelName?: string
  /**
   * Budget for downloading one result image URL, in milliseconds. A gateway
   * that hands back a large PNG over a slow link regularly needs more than the
   * 60 s default, so the budget is a user setting (10 s – 10 min). Absent keeps
   * {@link IMAGE_FETCH_TIMEOUT_MS}.
   */
  downloadTimeoutMs?: number
}

/** A generation failure with a user-presentable message. */
export class ImageGenError extends Error {
  /** Stable wire code. */
  readonly code: string
  /** HTTP status when the failure came from a response; drives retry decisions. */
  readonly status?: number

  constructor(message: string, code = 'generate-failed', status?: number) {
    super(message)
    this.name = 'ImageGenError'
    this.code = code
    this.status = status
  }
}

/**
 * Upstream responses worth a transparent second attempt: the request never
 * reached the model (connection refused, gateway hiccup, origin overload,
 * Cloudflare edge error) or the gateway flagged temporary trouble. Auth,
 * validation and content-policy rejections are final — retrying them would
 * just burn quota. A 5xx can in theory follow a generation the origin already
 * finished; that residual double-bill risk is accepted for synchronous calls
 * (the user still gets an image), but polling is retried in place instead of
 * re-submitting the task (see pollAsyncTask).
 */
const TRANSIENT_RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524])

/** One initial attempt plus this many retries, with a growing sleep between. */
const TRANSIENT_RETRY_MAX_ATTEMPTS = 3
const TRANSIENT_RETRY_BASE_DELAY_MS = 1_500

/**
 * Re-run one upstream call while the failure looks transient. Every failed
 * attempt has already been recorded by the request site's diagnostics, so the
 * panel shows each attempt; the retry only decides how many attempts a caller
 * gets before the task fails. The caller's cancellation always wins: an
 * aborted signal rethrows the in-flight failure instead of sleeping past it.
 */
async function withTransientRetry<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run()
    } catch (error) {
      const retryable = error instanceof ImageGenError
        && signal?.aborted !== true
        && (error.code === 'upstream-unreachable'
          || (error.status !== undefined && TRANSIENT_RETRY_STATUSES.has(error.status)))
      if (!retryable || attempt >= TRANSIENT_RETRY_MAX_ATTEMPTS) throw error
      await waitForPoll(TRANSIENT_RETRY_BASE_DELAY_MS * attempt, signal)
    }
  }
}

/**
 * Flatten the parallel single-image requests behind one task. Every fulfilled
 * batch keeps its images (compacted in order — the images are independent
 * variations of the same prompt, so a surviving image may take an earlier
 * position); the task only fails when nothing succeeded. A partial result
 * stays a completed task and names the failures in `partialError`, which the
 * board renders on the positions that lost their request.
 */
export function fanOutResult(settled: Array<PromiseSettledResult<GeneratedImage[]>>, requested: number): GenerateResult {
  const images: GeneratedImage[] = []
  let firstFailure: ImageGenError | undefined
  let firstReason: unknown
  let failedCount = 0
  for (const outcome of settled) {
    if (outcome.status === 'fulfilled') images.push(...outcome.value)
    else {
      failedCount += 1
      if (firstReason === undefined) firstReason = outcome.reason
      if (firstFailure === undefined && outcome.reason instanceof ImageGenError) firstFailure = outcome.reason
    }
  }
  if (images.length === 0) {
    if (firstFailure !== undefined) throw firstFailure
    throw firstReason instanceof Error ? firstReason : new ImageGenError('上游并行请求全部失败', 'generate-failed')
  }
  if (failedCount > 0) {
    const reason = firstFailure ?? firstReason
    return { images, partialError: `${failedCount}/${requested} 张图片生成失败：${reason instanceof Error ? reason.message : '未知错误'}` }
  }
  return { images }
}

/**
 * Name a short result even when no fan-out request rejected: dall-e-3 and the
 * classic Qwen series return a single image by design, and some gateways
 * silently drop extras. The board creates one card per requested image (capped
 * at 4); without this the empty positions would render as unexplained
 * failures.
 */
function finalizeResult(result: GenerateResult, request: GenerateRequest): GenerateResult {
  if (result.partialError !== undefined) return result
  const expected = clampCount(request.n)
  if (result.images.length >= expected) return result
  return { ...result, partialError: `该模型本次仅返回 ${result.images.length} 张图片（请求 ${expected} 张）` }
}

/** Total budget for the upstream generation call (image models are slow). */
const UPSTREAM_TIMEOUT_MS = 240_000
/** 8K generation is materially slower than the standard tiers; real gateways
 *  routinely need more than the 240 s budget for a single 8K render. */
const UPSTREAM_8K_TIMEOUT_MS = 600_000
/** 4K renders also run past the standard budget on native Gemini gateways. */
const UPSTREAM_4K_TIMEOUT_MS = 360_000

/** Per-request timeout: 8K/4K get longer budgets, everything else the default. */
function upstreamTimeoutMs(request: GenerateRequest): number {
  const quality = request.quality.trim().toLowerCase()
  if (quality === '8k') return UPSTREAM_8K_TIMEOUT_MS
  if (quality === '4k') return UPSTREAM_4K_TIMEOUT_MS
  return UPSTREAM_TIMEOUT_MS
}

/** Budget for downloading one result image URL. */
const IMAGE_FETCH_TIMEOUT_MS = 60_000

/** Bounds a user-set download budget is clamped to. */
const MIN_DOWNLOAD_TIMEOUT_MS = 10_000
const MAX_DOWNLOAD_TIMEOUT_MS = 600_000

/**
 * The download budget a request runs with.
 * @param upstream - channel config, which may carry the user's setting.
 * @returns milliseconds inside the supported range.
 */
function downloadBudgetMs(upstream: UpstreamConfig): number {
  const configured = upstream.downloadTimeoutMs
  if (typeof configured !== 'number' || !Number.isFinite(configured) || configured <= 0) return IMAGE_FETCH_TIMEOUT_MS
  return Math.min(MAX_DOWNLOAD_TIMEOUT_MS, Math.max(MIN_DOWNLOAD_TIMEOUT_MS, Math.round(configured)))
}

/** Cap on the reference image payload (edit mode), in bytes. */

/** Sizes dall-e-3 accepts; anything else falls back to its square default. */
const DALLE3_SIZES = new Set(['1024x1024', '1792x1024', '1024x1792'])

/** The wire model id for a request: `upstream` (host-filled alias mapping)
 *  wins, then the alias, then the family default. */
function wireModel(request: GenerateRequest): string {
  const upstream = request.upstream?.trim()
  if (upstream !== undefined && upstream !== '') return upstream
  const alias = request.model.trim()
  return alias === '' ? 'gpt-image-2' : alias
}

/** Whether the model is an xAI Grok Imagine model (grok-imagine-image,
 *  grok-imagine-image-2.0, …). Grok Imagine speaks JSON on both endpoints
 *  and exposes its own aspect-ratio / response-format knobs instead of the
 *  OpenAI size/quality/detail passthrough. */
function isGrokImagine(model: string): boolean {
  return modelFamily(model) === 'grok'
}

/** Whether the model belongs to the Google Nano Banana family (nanobanana2 /
 *  nanobanana2-lite / nanobanana-pro, plus the official Gemini image IDs the
 *  gateways expose). OpenAI-compatible gateways serve these with their own
 *  aspect_ratio / image_size vocabulary instead of the OpenAI size/quality
 *  passthrough. */
function isNanoBanana(model: string): boolean {
  return modelFamily(model) === 'nanobanana'
}

/** Whether the model belongs to the ByteDance Seedream family (seedream-5.0-pro,
 *  seedream-5.0, seedream-4.x, doubao-seedream-…). OpenAI-compatible gateways
 *  serve Seedream through a unified generate-and-edit architecture:
 *  generation AND editing both go to /images/generations and reference images
 *  are a JSON URL / data-URL array. */
function isSeedream(model: string): boolean {
  return modelFamily(model) === 'seedream'
}

/** Whether the model uses the official Zhipu image-generation contract. */
function isZhipuImage(model: string): boolean {
  return modelFamily(model) === 'zhipu'
}

/** Whether the model speaks the DashScope native multimodal-generation
 *  contract (NOT OpenAI-compatible): a chat-style messages body, `宽*高` pixel
 *  sizes, and image URLs in the reply content. Wan 2.7 shares this contract
 *  and is classified under the 'qwen' family by the catalog. */
function isQwenImage(model: string): boolean {
  return modelFamily(model) === 'qwen'
}

/** Normalize ModelScope's documented service-origin URL to its OpenAI API root. */
function normalizeModelScopeBaseUrl(baseUrl: string, apiUrlFull: boolean): string {
  if (apiUrlFull || !isModelScopeInference(baseUrl)) return baseUrl
  try {
    const url = new URL(baseUrl)
    if (url.pathname === '' || url.pathname === '/') url.pathname = '/v1'
    return url.toString().replace(/\/$/, '')
  } catch {
    return baseUrl
  }
}

/** Recover the versioned API base when a channel stores the exact generation URL. */
function modelScopeTaskBaseUrl(baseUrl: string, apiUrlFull: boolean): string {
  if (!apiUrlFull) return baseUrl
  try {
    const url = new URL(baseUrl)
    url.pathname = url.pathname.replace(/\/images\/(?:generations|edits)\/?$/i, '')
    url.search = ''
    url.hash = ''
    return url.toString().replace(/\/$/, '')
  } catch {
    return baseUrl
  }
}

/** Whether the model is MiniMax image-01, which speaks MiniMax's native
 *  `/image_generation` contract (NOT OpenAI-compatible): `aspect_ratio`,
 *  `subject_reference` for image-to-image, `data.image_base64[]` results, and
 *  errors reported as HTTP 200 + non-zero `base_resp.status_code`. */
function isMiniMaxImage(model: string): boolean {
  return modelFamily(model) === 'minimax'
}

/** Aspect ratios MiniMax image-01 documents (the panel vocabulary is a superset). */
const MINIMAX_RATIOS = new Set(['1:1', '16:9', '4:3', '3:2', '2:3', '3:4', '9:16', '21:9'])

/** MiniMax caps one request at 9 images. */
const MINIMAX_MAX_N = 9

/** MiniMax image-01 rejects prompts of 1500+ characters; the exact number
 *  lives in model-catalog.ts so the panel counter and this guard agree. */

function isGlmImage(model: string): boolean {
  return /^glm-image(?:-|$)/i.test(familyIdOf(model))
}

/** Whether this is the official Volcengine Ark model naming convention. */
function isVolcSeedream(model: string): boolean {
  return /^doubao-seedream(?:-|$)/i.test(familyIdOf(model))
}

/** Volcengine uses `size` for the output tier, not the panel's aspect ratio. */
function seedreamSize(quality: string): string {
  // Seedream 5.0 Pro currently caps at 2K; keep 4K requests valid by
  // degrading them to the highest supported tier instead of sending 4K.
  if (quality === '1k') return '1K'
  return '2K'
}

/** The panel's aspect ratios mapped to Qwen-Image's `宽*高` pixel sizes.
 *  The classic series (qwen-image / -plus / -max) documents this fixed list;
 *  2.0 / 3.0-series models accept any size within their pixel budget and
 *  recommend the larger set. */
const QWEN_SIZE_CLASSIC: Readonly<Record<string, string>> = {
  '16:9': '1664*928',
  '21:9': '1664*928',
  '4:3': '1472*1104',
  '3:2': '1472*1104',
  '1:1': '1328*1328',
  '3:4': '1104*1472',
  '2:3': '1104*1472',
  '9:16': '928*1664',
}

const QWEN_SIZE_HD: Readonly<Record<string, string>> = {
  '16:9': '2688*1536',
  '21:9': '2688*1536',
  '4:3': '2368*1728',
  '3:2': '2368*1728',
  '1:1': '2048*2048',
  '3:4': '1728*2368',
  '2:3': '1728*2368',
  '9:16': '1536*2688',
}

/** Versioned ids (qwen-image-2.0 / -3.0-pro / …) take the large size set. */
function isVersionedQwenImage(model: string): boolean {
  return /^qwen-image-\d+\.\d/i.test(familyIdOf(model))
}

function qwenSize(model: string, ratio: string): string | undefined {
  if (ratio === '' || ratio === 'auto') return undefined
  return (isVersionedQwenImage(model) ? QWEN_SIZE_HD : QWEN_SIZE_CLASSIC)[ratio]
}

/** Legacy OpenAI-compatible pixel presets, also retained for GPT Image 2's
 *  1K and automatic clarity settings to preserve their existing behavior. */
const OPENAI_SIZE_BY_RATIO: Readonly<Record<string, string>> = {
  '1:1': '1024x1024',
  '3:4': '1024x1536',
  '4:3': '1536x1024',
  '9:16': '1024x1792',
  '2:3': '1024x1536',
  '3:2': '1536x1024',
  '16:9': '1792x1024',
  '21:9': '1792x1024',
}

// An Images relay with an unclassified model gets literal proportions.
// Keep the fixed canvas presets above for endpoints that require them.
const GENERIC_IMAGE_SIZE_BY_RATIO: Readonly<Record<string, string>> = {
  ...OPENAI_SIZE_BY_RATIO,
  '3:4': '1152x1536',
  '4:3': '1536x1152',
  '9:16': '1008x1792',
  '16:9': '1792x1008',
  '21:9': '1792x768',
}

/** GPT Image 2+ high-resolution presets (#63). Both edges are multiples of
 *  16, the longest edge is <= 3840, and total pixels are <= 8,294,400. Square
 *  and less-wide 4K presets stay below that pixel budget; >2K is experimental.
 *  https://developers.openai.com/api/reference/resources/images/methods/generate */
const OPENAI_HIGH_RES_SIZES_BY_RATIO: Readonly<Record<string, Readonly<Record<'2k' | '4k', string>>>> = {
  '1:1': { '2k': '2048x2048', '4k': '2880x2880' },
  '3:4': { '2k': '1536x2048', '4k': '2448x3264' },
  '4:3': { '2k': '2048x1536', '4k': '3264x2448' },
  '9:16': { '2k': '1440x2560', '4k': '2160x3840' },
  '2:3': { '2k': '1728x2592', '4k': '2304x3456' },
  '3:2': { '2k': '2592x1728', '4k': '3456x2304' },
  '16:9': { '2k': '2560x1440', '4k': '3840x2160' },
  '21:9': { '2k': '2560x1104', '4k': '3840x1648' },
}

/** Select by the resolved wire model, not its user-facing alias. Unversioned
 *  GPT Image aliases, GPT Image 1.x and other compatible models keep the old
 *  presets; only explicit GPT Image versions >=2 support the larger sizes. */
function openaiSizeFor(model: string, ratio: string, quality: string): string | undefined {
  if (ratio === '' || ratio === 'auto') return undefined
  const version = /^gpt-image-(\d+)(?:\.\d+)?(?:-|$)/i.exec(familyIdOf(model))
  if (version !== null && Number(version[1]) >= 2 && (quality === '2k' || quality === '4k')) {
    return OPENAI_HIGH_RES_SIZES_BY_RATIO[ratio]?.[quality]
  }
  return OPENAI_SIZE_BY_RATIO[ratio]
}

/** Panel ratios that need renaming for a model's vocabulary. Grok documents
 *  20:9 as its ultra-wide ratio, so the panel's 21:9 label is sent as 20:9. */
const GROK_ASPECT_ALIASES: Readonly<Record<string, string>> = {
  '21:9': '20:9',
}

/**
 * One request-scoped timeout that is cleared as soon as its fetch settles.
 * AbortSignal.timeout() cannot be disposed early; using it inside a long-lived
 * task queue leaves an otherwise idle Node process holding every timeout.
 */
function requestSignal(source: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController()
  const abortFromSource = () => { controller.abort(source?.reason) }
  if (source?.aborted === true) abortFromSource()
  else source?.addEventListener('abort', abortFromSource, { once: true })
  const timeout = setTimeout(() => { controller.abort(new DOMException('The operation timed out.', 'TimeoutError')) }, timeoutMs)
  timeout.unref()
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timeout)
      source?.removeEventListener('abort', abortFromSource)
    },
  }
}

/** Whether an error was produced by a requestSignal budget timeout. These can
 * surface from the fetch call itself or from reading the response body, so the
 * budget must stay armed until the body has been consumed. */
function isBudgetTimeout(error: unknown): boolean {
  return (error instanceof DOMException || error instanceof Error) && error.name === 'TimeoutError'
}

/** Content-type extension hints for URL-fetched images. */function mimeOfExtension(path: string): string | undefined {
  const match = /\.([a-z0-9]+)$/i.exec(path)
  if (match === null) return undefined
  switch (match[1]!.toLowerCase()) {
    case 'png': return 'image/png'
    case 'jpg':
    case 'jpeg': return 'image/jpeg'
    case 'webp': return 'image/webp'
    case 'gif': return 'image/gif'
    default: return undefined
  }
}

/** Parse `data:<mime>;base64,<payload>` into its parts; undefined when malformed. */
function parseDataUrl(dataUrl: string): { mime: string; base64: string } | undefined {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(dataUrl.trim())
  if (match === null || match[3] === undefined) return undefined
  if (match[2] === undefined) {
    // Plain (non-base64) data URLs are not supported for reference images.
    return undefined
  }
  return { mime: match[1] ?? 'application/octet-stream', base64: match[3] }
}

/** Strip a data: prefix from an upstream b64 payload if a gateway added one. */
function bareBase64(value: string): string {
  const parsed = parseDataUrl(value)
  return parsed !== undefined && parsed.base64 !== undefined ? parsed.base64 : value
}

/** Whether a result URL carries cloud-storage signing credentials. */
function isPresignedUrl(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  const params = new Set(Array.from(url.searchParams.keys(), key => key.toLowerCase()))
  if (params.has('x-goog-signature') || params.has('x-goog-credential')) return true
  if (params.has('x-amz-signature') || params.has('x-amz-credential')) return true
  return params.has('signature') && (
    params.has('expires') || params.has('googleaccessid') || params.has('awsaccesskeyid')
  )
}

/** Resolve the request URL for a channel: base URL + path, or the exact URL. */
function endpointUrl(upstream: UpstreamConfig, baseUrl: string, path: string): string {
  return upstream.apiUrlFull === true ? baseUrl : `${baseUrl}${path}`
}

/**
 * Whether a result URL lives on the same origin as the configured API base.
 * The upstream Bearer key is only ever forwarded to this origin: a provider
 * (or a compromised relay) that hands back an image URL on a foreign host
 * must not be able to harvest the key through that download.
 */
function isSameOriginAsApi(value: string, apiUrl: string): boolean {
  try {
    return new URL(value).origin === new URL(apiUrl).origin
  } catch {
    return false
  }
}

/** Clamp the requested image count into the API-accepted range. */
function clampCount(n: number): number {
  if (!Number.isFinite(n)) return 1
  return Math.min(4, Math.max(1, Math.round(n)))
}

/** Pick the effective per-model request parameters. Never includes `n`: the
 *  batch parameter is rejected by Responses-API-based gateways (tools[0].n),
 *  so the count is satisfied by parallel single-image requests instead. */
function effectiveParams(request: GenerateRequest, upstream: UpstreamConfig): {
  model: string
  size?: string
  quality?: string
  detail?: string
  aspect_ratio?: string
  image_size?: string
  resolution?: string
  response_format?: string
  watermark?: boolean
  prompt_extend?: boolean
} {
  const model = wireModel(request)
  const capabilities = describeModel(model)
  const preferences = {
    ...capabilities.supportsWatermarkToggle && typeof upstream.watermark === 'boolean' ? { watermark: upstream.watermark } : {},
    ...capabilities.supportsPromptExtend && typeof upstream.promptExtend === 'boolean' ? { prompt_extend: upstream.promptExtend } : {},
  }
  // SenseNova accepts JSON for both generation and edits; it has no OpenAI
  // quality/detail dials. Use aligned pixels and let the host retain base64.
  if (capabilities.family === 'sensenova') {
    const pixels = openaiSizeFor('gpt-image-2', request.size, request.quality)
    const size = pixels?.split('x').map(value => Math.round(Number(value) / 32) * 32).join('x')
    return { model, ...size === undefined ? {} : { size }, response_format: 'b64_json', ...preferences }
  }
  // dall-e-3 has no quality/detail knobs and only produces one image.
  if (familyIdOf(model) === 'dall-e-3') {
    const pixel = OPENAI_SIZE_BY_RATIO[request.size]
    const size = (pixel !== undefined && DALLE3_SIZES.has(pixel)) ? pixel : '1024x1024'
    return { model, size }
  }
  // Grok Imagine: the panel's aspect ratios are sent as-is (21:9 aliased to
  // the documented 20:9), the clarity tiers become the resolution parameter
  // (the API documents 1k / 2k only, so 4k falls back to 2k), and base64
  // output keeps the temporary signed result URLs from expiring before the
  // host downloads them.
  if (isGrokImagine(model)) {
    return {
      model,
      ...request.size !== '' && request.size !== 'auto'
        ? { aspect_ratio: GROK_ASPECT_ALIASES[request.size] ?? request.size }
        : {},
      ...request.quality !== '' && request.quality !== 'auto'
        ? { resolution: request.quality === '4k' ? '2k' : request.quality }
        : {},
      response_format: 'b64_json',
    }
  }
  // Google Nano Banana: the panel's aspect ratios are sent as-is (the family
  // documents 1:1 … 21:9 natively), the clarity tiers become image_size
  // (1K / 2K / 4K — Gen 1 and 2-Lite are 1K-only upstream, but which gateway
  // rejects higher tiers is its own call), and base64 output keeps any signed
  // result URLs from expiring before the host downloads them.
  if (isNanoBanana(model)) {
    const imageSize = request.quality === '8k' && !isNanoBanana3(model) ? '4K' : request.quality.toUpperCase()
    return {
      model,
      ...request.size !== '' && request.size !== 'auto'
        ? { aspect_ratio: request.size }
        : {},
      ...request.quality !== '' && request.quality !== 'auto'
        ? { image_size: imageSize }
        : {},
      response_format: 'b64_json',
    }
  }
  // ByteDance Seedream: the official Volcengine Ark API uses `size` for the
  // resolution tier (1K / 2K), not the panel's aspect-ratio value. It returns
  // temporary URLs, so ask Ark for URL output and let the host download it.
  // Other compatible gateways retain the base64 response fallback. The
  // platform watermark is on by default upstream; explicit preferences follow
  // the resolved model's capability, including compatible relays (#73).
  if (isSeedream(model)) {
    return {
      model,
      size: seedreamSize(request.quality),
      response_format: isVolcSeedream(model) ? 'url' : 'b64_json',
      ...preferences,
    }
  }
  // Zhipu's official image API accepts OpenAI-style JSON but uses its own
  // quality vocabulary. GLM-Image currently supports hd only; CogView uses
  // the standard tier. Size remains a valid custom pixel size for both.
  if (isZhipuImage(model)) {
    return {
      model,
      ...request.size !== '' && request.size !== 'auto' && OPENAI_SIZE_BY_RATIO[request.size] !== undefined
        ? { size: OPENAI_SIZE_BY_RATIO[request.size] }
        : {},
      quality: isGlmImage(model) ? 'hd' : 'standard',
    }
  }
  // GPT Image 2+ clarity tiers scale the actual size as well as quality.
  // Other OpenAI-compatible models retain their legacy size presets and
  // quality levels (1k→low / 2k→medium / 4k→high), plus detail passthrough.
  const genericRelay = (capabilities.family === 'unknown' || capabilities.family === 'qwen' || capabilities.family === 'minimax')
    && !/^https?:\/\/api\.openai\.com(?:[:/]|$)/i.test(upstream.apiUrl.trim())
  const openaiSize = genericRelay ? GENERIC_IMAGE_SIZE_BY_RATIO[request.size] : openaiSizeFor(model, request.size, request.quality)
  return {
    model,
    ...openaiSize !== undefined ? { size: openaiSize } : {},
    ...request.quality === '1k' ? { quality: 'low' } : {},
    ...request.quality === '2k' ? { quality: 'medium' } : {},
    ...request.quality === '4k' ? { quality: 'high' } : {},
    ...request.detail !== '' ? { detail: request.detail } : {},
    ...preferences,
  }
}

/** How many single-image requests to issue for the requested image count. */
function effectiveCount(request: GenerateRequest): number {
  const model = wireModel(request)
  if (familyIdOf(model) === 'dall-e-3') return 1
  return clampCount(request.n)
}

/** Normalize one upstream data item into a base64 image. */
async function normalizeItem(
  item: Record<string, unknown>,
  upstream: UpstreamConfig,
  signal?: AbortSignal,
): Promise<{ b64: string; mime: string; revisedPrompt?: string }> {
  const revisedPrompt = typeof item.revised_prompt === 'string' ? item.revised_prompt : undefined
  if (typeof item.b64_json === 'string' && item.b64_json.trim() !== '') {
    const b64 = bareBase64(item.b64_json)
    if (b64.trim() !== '') {
      return { b64, mime: detectImageMime(Buffer.from(b64, 'base64')) ?? 'image/png', revisedPrompt }
    }
  }
  if (typeof item.url !== 'string' || item.url === '') {
    throw new ImageGenError('upstream image item has neither b64_json nor url')
  }
  const url = item.url
  if (url.startsWith('data:')) {
    const parsed = parseDataUrl(url)
    if (parsed === undefined) throw new ImageGenError('upstream returned a malformed data: url')
    return { b64: parsed.base64, mime: detectImageMime(Buffer.from(parsed.base64, 'base64')) ?? parsed.mime, revisedPrompt }
  }
  const downloadMs = downloadBudgetMs(upstream)
  const budget = requestSignal(signal, downloadMs)
  const resultContext: AttemptContext = {
    phase: 'fetch-result',
    channel: upstream.channelName?.trim() || '默认渠道',
    model: '',
    mode: 'result',
    url: displayUrl(url),
    method: 'GET',
    hadAuth: upstream.apiKey !== '' && !isPresignedUrl(url) && isSameOriginAsApi(url, upstream.apiUrl),
    startedAt: Date.now(),
  }
  try {
    let response: Response
    try {
      // Forward the key only to the API's own origin, and never to a
      // presigned object-storage URL (which carries its own credentials).
      const forwardKey = upstream.apiKey !== ''
        && !isPresignedUrl(url)
        && isSameOriginAsApi(url, upstream.apiUrl)
      response = await fetch(url, {
        ...forwardKey
          ? { headers: { authorization: `Bearer ${upstream.apiKey}` } }
          : {},
        signal: budget.signal,
      })
    } catch (error) {
      // A gateway that accepts the job but hands back an unreachable result URL
      // looks like a silent failure unless the URL is on the record. A budget
      // timeout is the one failure the user can fix from settings, so it says
      // which budget expired instead of showing a bare AbortError.
      const failure = isBudgetTimeout(error)
        ? new ImageGenError(`下载结果图超时（${Math.round(downloadMs / 1000)} 秒）：这张图较大或链路较慢，可在「设置 → 生图配置 → 渠道」里调大「结果图下载超时」`, 'download-timeout')
        : new ImageGenError(`failed to fetch the generated image url: ${error instanceof Error ? error.message : String(error)}`)
      recordFailure(resultContext, failure)
      throw failure
    }
    if (!response.ok) {
      const failure = new ImageGenError(`failed to fetch the generated image url: HTTP ${response.status}`)
      recordFailure(resultContext, failure, { status: response.status, bodyExcerpt: await readResponseExcerpt(response) })
      throw failure
    }
    // Budget stays armed through the body read so a stalled download cannot hang the task.
    let buffer: Buffer
    try {
      buffer = Buffer.from(await response.arrayBuffer())
    } catch (error) {
      const failure = isBudgetTimeout(error)
        ? new ImageGenError(`下载结果图超时（${Math.round(downloadMs / 1000)} 秒）：这张图较大或链路较慢，可在「设置 → 生图配置 → 渠道」里调大「结果图下载超时」`, 'download-timeout')
        : new ImageGenError(`failed to read the generated image: ${error instanceof Error ? error.message : String(error)}`)
      recordFailure(resultContext, failure)
      throw failure
    }
    const contentType = response.headers.get('content-type')
    const mime = detectImageMime(buffer)
      ?? (contentType !== null && contentType !== ''
      ? contentType.split(';')[0]!.trim()
      : mimeOfExtension(url) ?? 'image/png')
    return { b64: buffer.toString('base64'), mime, revisedPrompt }
  } finally {
    budget.dispose()
  }
}

/** Expand a provider image item whose URL may be a string or an array. */
function imageItemsOf(value: unknown): Array<Record<string, unknown>> {
  if (typeof value === 'string' && value.trim() !== '') return [{ url: value.trim() }]
  if (value === null || typeof value !== 'object') return []
  const item = value as Record<string, unknown>
  if (Array.isArray(item.url)) {
    return item.url.filter((url): url is string => typeof url === 'string' && url !== '').map(url => ({ ...item, url }))
  }
  return [item]
}

/** Return the data records from the response shapes shared by sync gateways. */
function dataRecordsOf(payload: Record<string, unknown>): Array<Record<string, unknown>> | undefined {
  const data = Array.isArray(payload.data)
    ? payload.data
    : payload.data !== null && typeof payload.data === 'object'
      ? [payload.data]
      : Array.isArray(payload.images)
        ? payload.images
        : Array.isArray(payload.output)
          ? payload.output
          : undefined
  if (data === undefined) return undefined
  return data.filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object')
}

/** Remove reasoning-model wrappers before treating chat content as a user-visible error. */
function stripChatReasoning(value: string): string {
  const withoutClosed = value.replace(/<think>[\s\S]*?<\/think>/gi, '')
  const dangling = /<think>/i.exec(withoutClosed)
  return (dangling === null ? withoutClosed : withoutClosed.slice(0, dangling.index)).trim()
}

/** Whether a URL returned in chat content is plausibly an image resource. */
function isLikelyImageUrl(value: string): boolean {
  if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(value)) return true
  try {
    const url = new URL(value)
    if (mimeOfExtension(url.pathname) !== undefined) return true
    const signal = `${url.hostname}${url.pathname}${url.search}`.toLowerCase()
    return /(?:image|img|photo|picture|cdn|blob|cloudinary|googleusercontent|oaidalle|replicate|fal\.media|files\.oai)/.test(signal)
  } catch {
    return false
  }
}

/** Parse a complete or fenced JSON value embedded in chat text. */
function parseEmbeddedJson(value: string): unknown {
  const cleaned = stripChatReasoning(value).replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim()
  if (cleaned === '') return undefined
  const attempts = [cleaned]
  const objectStart = cleaned.indexOf('{')
  const objectEnd = cleaned.lastIndexOf('}')
  const arrayStart = cleaned.indexOf('[')
  const arrayEnd = cleaned.lastIndexOf(']')
  if (objectStart >= 0 && objectEnd > objectStart) attempts.push(cleaned.slice(objectStart, objectEnd + 1))
  if (arrayStart >= 0 && arrayEnd > arrayStart) attempts.push(cleaned.slice(arrayStart, arrayEnd + 1))
  for (const attempt of attempts) {
    try {
      const parsed: unknown = JSON.parse(attempt)
      if (parsed !== null && typeof parsed === 'object') return parsed
    } catch { /* try the next candidate */ }
  }
  return undefined
}

/** Collect image references from structured Chat Completions content. */
function collectChatImageItems(
  value: unknown,
  out: Array<Record<string, unknown>>,
  seen: Set<object>,
  depth = 0,
): void {
  if (depth > 6 || value === null || value === undefined) return
  if (typeof value === 'string') {
    const parsed = parseEmbeddedJson(value)
    if (parsed !== undefined && parsed !== value) collectChatImageItems(parsed, out, seen, depth + 1)
    const markdown = /!\[[^\]]*\]\((?:<)?(https?:\/\/[^)\s>]+|data:image\/[^)\s>]+)(?:>)?\)/gi
    for (const match of value.matchAll(markdown)) if (match[1] !== undefined) out.push({ url: match[1] })
    const html = /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi
    for (const match of value.matchAll(html)) if (match[1] !== undefined) out.push({ url: match[1] })
    const urls = value.match(/(?:https?:\/\/|data:image\/)[^\s"'<>)\]}]+/gi) ?? []
    for (const raw of urls) {
      const url = raw.replace(/[.,;:!?]+$/, '')
      if (isLikelyImageUrl(url)) out.push({ url })
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectChatImageItems(item, out, seen, depth + 1)
    return
  }
  if (typeof value !== 'object') return
  const record = value as Record<string, unknown>
  if (seen.has(record)) return
  seen.add(record)

  if (typeof record.b64_json === 'string' && record.b64_json.trim() !== '') {
    out.push({ b64_json: record.b64_json })
  }
  for (const key of ['url', 'image_url', 'image', 'output_url']) {
    const item = record[key]
    if (typeof item === 'string' && item !== '') {
      if (key !== 'url' || isLikelyImageUrl(item)) out.push({ url: item })
    } else if (item !== null && typeof item === 'object') {
      const nested = item as Record<string, unknown>
      if (key !== 'url' && typeof nested.url === 'string' && nested.url !== '') out.push({ url: nested.url })
      else collectChatImageItems(item, out, seen, depth + 1)
    }
  }
  for (const key of ['images', 'content', 'message', 'data', 'output', 'result']) {
    if (key in record) collectChatImageItems(record[key], out, seen, depth + 1)
  }
}

/** Extract every image candidate from one Chat Completions response. */
function chatImageItemsOf(payload: Record<string, unknown>): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  const seenValues = new Set<object>()
  const data = dataRecordsOf(payload)
  if (data !== undefined) {
    for (const record of data) collectChatImageItems(record, out, seenValues)
  }
  const choices = Array.isArray(payload.choices) ? payload.choices : []
  for (const choice of choices) {
    if (choice === null || typeof choice !== 'object') continue
    const message = (choice as Record<string, unknown>).message
    collectChatImageItems(message, out, seenValues)
    const delta = (choice as Record<string, unknown>).delta
    collectChatImageItems(delta, out, seenValues)
  }
  if (out.length === 0) collectChatImageItems(payload.images, out, seenValues)

  const unique = new Map<string, Record<string, unknown>>()
  for (const item of out) {
    const url = typeof item.url === 'string' ? item.url.trim() : ''
    const b64 = typeof item.b64_json === 'string' ? item.b64_json.trim() : ''
    const key = url !== '' ? `url:${url}` : b64 !== '' ? `b64:${b64.slice(0, 128)}` : ''
    if (key !== '' && !unique.has(key)) unique.set(key, item)
  }
  return [...unique.values()]
}

/** User-visible text from a Chat response, used only when no image was found. */
function chatErrorTextOf(payload: Record<string, unknown>): string | undefined {
  const choices = Array.isArray(payload.choices) ? payload.choices : []
  const first = choices[0]
  const content = first !== null && typeof first === 'object'
    ? (first as { message?: { content?: unknown } }).message?.content
    : undefined
  const pieces: string[] = []
  if (typeof content === 'string') pieces.push(stripChatReasoning(content))
  else if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') pieces.push(stripChatReasoning(part))
      else if (part !== null && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
        pieces.push(stripChatReasoning((part as { text: string }).text))
      }
    }
  }
  if (pieces.join('\n').trim() !== '') return pieces.join('\n').trim()
  if (typeof payload.message === 'string' && payload.message.trim() !== '') return payload.message.trim()
  const error = payload.error
  if (error !== null && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message.trim()
  }
  return undefined
}

const ASYNC_COMPLETED_STATUSES = new Set(['completed', 'succeeded', 'succeed', 'success', 'done'])
const ASYNC_FAILED_STATUSES = new Set(['failed', 'failure', 'cancelled', 'canceled', 'error', 'expired', 'timed_out', 'timeout', 'stopped', 'revoked'])
const ASYNC_POLL_REQUEST_TIMEOUT_MS = 30_000

/** Read a provider error message from the common nested locations. */
function asyncErrorMessage(payload: unknown, fallback: string): string {
  if (payload !== null && typeof payload === 'object') {
    const record = payload as Record<string, unknown>
    const candidates: unknown[] = [record.message, record.error]
    const data = record.data
    const entries = Array.isArray(data) ? data : [data]
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object') continue
      const item = entry as Record<string, unknown>
      candidates.push(item.message, item.error)
      const nested = item.error
      if (nested !== null && typeof nested === 'object') candidates.push((nested as Record<string, unknown>).message)
    }
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
      if (candidate !== null && typeof candidate === 'object') {
        const message = (candidate as Record<string, unknown>).message
        if (typeof message === 'string' && message.trim() !== '') return message
      }
    }
  }
  return fallback
}

/** Wait between async-provider polls, but wake immediately when cancelled. */
function waitForPoll(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    const done = () => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }
    const timer = setTimeout(done, ms)
    timer.unref()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Whether one failed poll deserves another poll. These never escape
 * pollAsyncTask: re-submitting the generation would bill a task the provider
 * already accepted. The loop's own deadline bounds the retries.
 */
function isTransientPollFailure(error: ImageGenError): boolean {
  return error.code === 'upstream-unreachable'
    || error.code === 'upstream-timeout'
    || (error.status !== undefined && TRANSIENT_RETRY_STATUSES.has(error.status))
}

/**
 * Poll an asynchronous provider task until it yields image records (including ModelScope response fields).
 * Polls share one quality-tier deadline; result downloads have their own budget.
 * Local task cancellation propagates through every request and sleep.
 */
async function pollAsyncTask(
  baseUrl: string,
  upstream: UpstreamConfig,
  taskId: string,
  timeoutMs: number,
  signal?: AbortSignal,
  modelScope = false,
): Promise<Array<Record<string, unknown>>> {
  const hasExtras = upstream.extraBody !== undefined
  const deadline = Date.now() + timeoutMs
  let delay = 1000
  // The last status word (and poll error) the provider answered with, reported
  // when the deadline runs out so the user can tell "still generating" from
  // "stuck" or "network down".
  let lastStatus = ''
  let lastPollError = ''
  const pollUrl = `${baseUrl}/tasks/${encodeURIComponent(taskId)}`
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now()
    const budget = requestSignal(signal, Math.min(ASYNC_POLL_REQUEST_TIMEOUT_MS, remaining))
    const context: AttemptContext = {
      phase: 'poll-task',
      channel: upstream.channelName?.trim() || '默认渠道',
      model: '',
      mode: 'poll',
      url: displayUrl(hasExtras ? baseUrl : pollUrl),
      method: 'GET',
      hadAuth: upstream.apiKey.trim() !== '',
      startedAt: Date.now(),
    }
    try {
      let response: Response
      try {
        response = await fetch(pollUrl, {
          method: 'GET',
          headers: {
            authorization: `Bearer ${upstream.apiKey.trim()}`,
            ...(modelScope ? { 'X-ModelScope-Task-Type': 'image_generation' } : {}),
          },
          signal: budget.signal,
        })
      } catch (error) {
        const failure = signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : isBudgetTimeout(error)
            ? new ImageGenError('上游异步任务轮询超时', 'upstream-timeout')
            : new ImageGenError(`无法轮询上游异步任务：${error instanceof Error ? error.message : String(error)}`, 'upstream-unreachable')
        recordFailure(context, failure)
        throw failure
      }
      // Parsing reads the RAW body: a poll response carries the result images.
      const responseText = await readResponseText(response)
      let payload: unknown
      try {
        payload = JSON.parse(responseText)
      } catch (error) {
        const failure = isBudgetTimeout(error)
          ? new ImageGenError('上游异步任务轮询超时', 'upstream-timeout')
          : new ImageGenError(`上游任务接口返回了非 JSON 响应（HTTP ${response.status}）`, 'upstream-invalid', response.status)
        recordFailure(context, failure, { status: response.status, bodyExcerpt: hasExtras ? undefined : responseText })
        throw failure
      }
      if (!response.ok || payload === null || typeof payload !== 'object') {
        const failure = new ImageGenError(asyncErrorMessage(hasExtras ? undefined : payload, `上游任务轮询失败（HTTP ${response.status}）`), 'upstream-rejected', response.status)
        recordFailure(context, failure, { status: response.status, bodyExcerpt: hasExtras ? undefined : responseText })
        throw failure
      }
      const record = payload as Record<string, unknown>
      const data = record.data
      const statusRecord = Array.isArray(data) ? data[0] : data !== null && typeof data === 'object' ? data : record
      const statusValue = statusRecord !== null && typeof statusRecord === 'object'
        ? ((statusRecord as Record<string, unknown>).task_status ?? (statusRecord as Record<string, unknown>).status)
        : undefined
      const status = typeof statusValue === 'string' ? statusValue.toLowerCase() : ''
      if (status !== '' && (!hasExtras || ASYNC_FAILED_STATUSES.has(status) || ASYNC_COMPLETED_STATUSES.has(status))) lastStatus = status
      if (ASYNC_FAILED_STATUSES.has(status)) {
        throw new ImageGenError(asyncErrorMessage(hasExtras ? undefined : payload, `上游异步任务失败（${status || 'unknown'}）`), 'upstream-rejected', response.status)
      }
      const nested = statusRecord !== null && typeof statusRecord === 'object' ? statusRecord as Record<string, unknown> : record
      const result = nested.result ?? (nested.output !== null && typeof nested.output === 'object' ? (nested.output as Record<string, unknown>).result : undefined) ?? record.result
      const resultRecord = result !== null && typeof result === 'object' ? result as Record<string, unknown> : undefined
      const images = resultRecord?.images
        ?? resultRecord?.output_images
        ?? nested.images
        ?? nested.output_images
        ?? record.images
        ?? record.output_images
      if (ASYNC_COMPLETED_STATUSES.has(status) || images !== undefined) {
        const items = Array.isArray(images) ? images.flatMap(imageItemsOf) : imageItemsOf(images)
        if (items.length > 0) return items
        if (ASYNC_COMPLETED_STATUSES.has(status)) throw new ImageGenError('上游异步任务完成但没有图片结果', 'upstream-empty')
      }
      // A status word outside the known sets is treated as "still working":
      // providers invent their own vocabulary, and aborting the poll here
      // would abandon a paid task that upstream is still running. The deadline
      // below is the bound; only explicit failure words fail early.
    } catch (error) {
      // A failed poll is not a failed task: the provider already accepted (and
      // billed) the job, so handing this to the outer retry wrapper would
      // re-submit it. Transient poll trouble is absorbed here under the same
      // deadline; only final classifications escape to the task.
      if (!(error instanceof ImageGenError) || signal?.aborted === true || !isTransientPollFailure(error)) throw error
      lastPollError = error.message
    } finally {
      budget.dispose()
    }
    await waitForPoll(Math.min(delay, Math.max(1, deadline - Date.now())), signal)
    delay = Math.min(5000, delay * 2)
  }
  throw new ImageGenError(`上游异步任务轮询超时（${timeoutMs / 1000} 秒${lastStatus === '' ? '' : `，最后状态：${lastStatus}`}${lastPollError === '' ? '' : `，最后错误：${lastPollError}`}）`, 'upstream-timeout')
}

/** Merge channel fields without overwriting explicit Agent values with the same wire key. */
function applyImageExtraBody(body: Record<string, unknown> | FormData, extra: ImageExtraBody, request: GenerateRequest, model: string, jsonEdit: boolean): void {
  const family = modelFamily(model)
  const explicit = request.toolOverrides ?? []
  const form = body instanceof FormData ? body : undefined
  for (const [key, value] of Object.entries(extra)) {
    const alreadySet = form === undefined ? Object.hasOwn(body, key) : form.has(key)
    const toolOwnsKey = ((key === 'aspect_ratio' || key === 'image_size' && jsonEdit) && explicit.includes('size'))
      || (key === 'size' && (explicit.includes('size')
        || (['gpt-image', 'sensenova', 'seedream'].includes(family) && explicit.includes('quality'))))
      || (['quality', 'image_size', 'resolution'].includes(key) && explicit.includes('quality'))
      || (key === 'detail' && explicit.includes('detail'))
    if (alreadySet && toolOwnsKey) continue
    if (form !== undefined) {
      if (value === null) form.delete(key)
      else form.set(key, typeof value === 'string' ? value : JSON.stringify(value))
    } else {
      const json = body as Record<string, unknown>
      if (value === null) delete json[key]
      else json[key] = value
    }
  }
}

/**
 * Issue one single-image request (never sends `n`). The response is kept as a
 * list so a gateway that happens to return several images per call still works.
 */
async function requestOneImage(
  baseUrl: string,
  upstream: UpstreamConfig,
  request: GenerateRequest,
  params: ReturnType<typeof effectiveParams>,
  signal?: AbortSignal,
): Promise<GeneratedImage[]> {
  const modelScope = isModelScopeInference(baseUrl)
  const jsonEdit = request.mode === 'edit' && upstream.editViaGenerations === true
  const headers: Record<string, string> = {
    authorization: `Bearer ${upstream.apiKey.trim()}`,
    ...(modelScope ? { 'X-ModelScope-Async-Mode': 'true' } : {}),
  }
  let payloadBody: Record<string, unknown> | FormData
  if (request.mode === 'edit') {
    if (typeof request.image !== 'string' || request.image === '') {
      throw new ImageGenError('图生图需要上传参考图片', 'edit-image-missing')
    }
    const decodeReference = (dataUrl: string): { bytes: Buffer; mime: string; filename: string } => {
      const parsed = parseDataUrl(dataUrl)
      if (parsed === undefined) throw new ImageGenError('参考图片格式无效', 'edit-image-invalid')
      let bytes: Buffer
      try {
        bytes = Buffer.from(parsed.base64, 'base64')
      } catch {
        throw new ImageGenError('参考图片数据无法解码', 'edit-image-invalid')
      }
      if (bytes.byteLength > EDIT_REFERENCE_MAX_BYTES) {
        throw new ImageGenError('参考图片超过 10MB 上限', 'edit-image-too-large')
      }
      return { bytes, mime: parsed.mime, filename: `reference.${extensionOf(parsed.mime)}` }
    }
    const primary = decodeReference(request.image)
    const extras = (request.images ?? [])
      .filter(img => typeof img === 'string' && img !== '')
      .map(decodeReference)
    // Grok Imagine /images/edits takes a JSON image_url object (a base64 data
    // URI is accepted) instead of OpenAI's multipart form-data upload.
    if (jsonEdit) {
      headers['content-type'] = 'application/json'
      const imageSize = params.image_size ?? params.size
      payloadBody = {
        model: params.model,
        prompt: request.prompt,
        image: request.image,
        ...(imageSize === undefined ? {} : { image_size: imageSize }),
        num_inference_steps: 20,
        guidance_scale: 7.5,
      }
    } else if (isGrokImagine(params.model)) {
      headers['content-type'] = 'application/json'
      payloadBody = {
        model: params.model,
        prompt: request.prompt,
        image: { url: request.image, type: 'image_url' },
        ...params.aspect_ratio !== undefined ? { aspect_ratio: params.aspect_ratio } : {},
        response_format: 'b64_json',
      }
    } else if (isNanoBanana(params.model)) {
      // Nano Banana OpenAI-compatible gateways accept the standard multipart
      // edit upload, with the family's own aspect_ratio / image_size knobs.
      const form = new FormData()
      if (extras.length > 0) {
        // Nano Banana 3 accepts up to 14 references; OpenAI-compatible
        // gateways multiplex them with repeated image[] fields.
        for (const [index, reference] of [primary, ...extras].entries()) {
          form.append('image[]', new Blob([reference.bytes], { type: reference.mime }), `reference-${index}.${extensionOf(reference.mime)}`)
        }
      } else {
        form.append('image', new Blob([primary.bytes], { type: primary.mime }), primary.filename)
      }
      form.append('prompt', request.prompt)
      form.append('model', params.model)
      if (params.aspect_ratio !== undefined) form.append('aspect_ratio', params.aspect_ratio)
      if (params.image_size !== undefined) form.append('image_size', params.image_size)
      payloadBody = form
    } else if (modelFamily(params.model) === 'sensenova') {
      headers['content-type'] = 'application/json'
      payloadBody = {
        prompt: request.prompt,
        ...params,
        images: [request.image, ...(request.images ?? []).filter(img => typeof img === 'string' && img !== '')]
          .map(image_url => ({ image_url })),
      }
    } else if (isSeedream(params.model)) {
      // Seedream unifies generation and editing on /images/generations; the
      // reference image is a JSON URL / data-URL array, never multipart, and
      // the protocol natively accepts several references.
      headers['content-type'] = 'application/json'
      payloadBody = {
        model: params.model,
        prompt: request.prompt,
        image: [request.image, ...(request.images ?? []).filter(img => typeof img === 'string' && img !== '')],
        ...params.size !== undefined ? { size: params.size } : {},
        ...params.resolution !== undefined ? { resolution: params.resolution } : {},
        response_format: isVolcSeedream(params.model) ? 'url' : 'b64_json',
        // Editing shares this endpoint, so the watermark switch has to be
        // repeated here: the body is built by hand, not spread from params.
        ...params.watermark !== undefined ? { watermark: params.watermark } : {},
      }
    } else {
      const form = new FormData()
      if (extras.length > 0) {
        // OpenAI-style multi-reference upload: repeat the image[] field so
        // every connected canvas reference reaches the gateway.
        for (const [index, reference] of [primary, ...extras].entries()) {
          form.append('image[]', new Blob([reference.bytes], { type: reference.mime }), `reference-${index}.${extensionOf(reference.mime)}`)
        }
      } else {
        form.append('image', new Blob([primary.bytes], { type: primary.mime }), primary.filename)
      }
      if (request.mask !== undefined) {
        const mask = parseDataUrl(request.mask)
        if (mask === undefined || mask.mime !== 'image/png') throw new ImageGenError('遮罩必须为 PNG 图片', 'mask-invalid')
        const bytes = Buffer.from(mask.base64, 'base64')
        if (bytes.length > EDIT_REFERENCE_MAX_BYTES) throw new ImageGenError('遮罩超过 10MB 上限', 'mask-too-large')
        const maskSize = imageDimensions(bytes), imageSize = imageDimensions(primary.bytes)
        if (detectImageMime(bytes) !== 'image/png' || maskSize === undefined || imageSize === undefined || maskSize.width !== imageSize.width || maskSize.height !== imageSize.height) throw new ImageGenError('遮罩尺寸必须与第一张参考图片一致', 'mask-size-mismatch')
        form.append('mask', new Blob([bytes], { type: 'image/png' }), 'mask.png')
      }
      form.append('prompt', request.prompt)
      form.append('model', params.model)
      if (params.size !== undefined) form.append('size', params.size)
      if (params.quality !== undefined) form.append('quality', params.quality)
      if (params.detail !== undefined) form.append('detail', params.detail)
      if (params.watermark !== undefined) form.append('watermark', String(params.watermark))
      if (params.prompt_extend !== undefined) form.append('prompt_extend', String(params.prompt_extend))
      payloadBody = form
    }
  } else {
    headers['content-type'] = 'application/json'
    payloadBody = { prompt: request.prompt, ...params }
  }

  const extraBody = upstream.extraBody
  if (extraBody !== undefined) applyImageExtraBody(payloadBody, extraBody, request, params.model, jsonEdit)
  const body = payloadBody instanceof FormData ? payloadBody : JSON.stringify(payloadBody)

  const timeoutMs = upstreamTimeoutMs(request)
  const budget = requestSignal(signal, timeoutMs)
  try {
    let response: Response
    // Seedream has no /images/edits endpoint: both modes hit generations.
    const endpoint = request.mode === 'edit' && !jsonEdit && !isSeedream(params.model)
      ? '/images/edits'
      : '/images/generations'
    const requestUrl = endpointUrl(upstream, baseUrl, endpoint)
    const context = attemptContext(upstream, request, 'generate', requestUrl, 'POST', body, Date.now())
    try {
      response = await fetch(requestUrl, {
        method: 'POST',
        headers,
        body,
        signal: budget.signal,
      })
    } catch (error) {
      // A rejected fetch means the request never reached the application: the
      // URL and the network code are the only way to tell a wrong path from a
      // refused socket (#38). Both go into the message so the cause is visible
      // without opening diagnostics.
      const network = networkErrorFields(error)
      const failure = isBudgetTimeout(error)
        ? new ImageGenError(`上游接口响应超时（${Math.round(upstreamTimeoutMs(request) / 1000)} 秒）`, 'upstream-timeout')
        : signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : new ImageGenError(
            `无法连接上游接口：${network.detail}${network.errorCode === undefined ? '' : ` [${network.errorCode}]`} · 请求地址 ${displayUrl(requestUrl)}`,
            'upstream-unreachable',
          )
      recordFailure(context, failure)
      throw failure
    }

    let payload: unknown
    // Parsing reads the RAW body; redaction happens only when storing (#38).
    const responseText = await readResponseText(response)
    try {
      // The budget stays armed through the body read: a gateway that returns
      // headers but never completes the body must not hang the task forever.
      payload = JSON.parse(responseText)
    } catch (error) {
      const failure = isBudgetTimeout(error)
        ? new ImageGenError(`上游接口响应超时（${Math.round(upstreamTimeoutMs(request) / 1000)} 秒）`, 'upstream-timeout')
        : signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : new ImageGenError(`上游接口返回了非 JSON 响应（HTTP ${response.status}）`, 'upstream-invalid', response.status)
      recordFailure(context, failure, { status: response.status, bodyExcerpt: extraBody === undefined ? responseText : undefined })
      throw failure
    }
    if (!response.ok || payload === null || typeof payload !== 'object') {
      // Carry the status and the address into the message: an upstream that
      // answers 404/405 is usually a URL-shape mismatch, and seeing which
      // address was called settles it without a second attempt (#38).
      const failure = new ImageGenError(
        `${extraBody === undefined ? upstreamMessage(payload, response.status) : '上游接口拒绝请求'}（HTTP ${response.status} · ${displayUrl(requestUrl)}）`,
        'upstream-rejected',
        response.status,
      )
      recordFailure(context, failure, {
        status: response.status,
        bodyExcerpt: extraBody === undefined ? responseText : undefined,
        responseBytes: Buffer.byteLength(responseText, 'utf8'),
      })
      throw failure
    }

    const record = payload as Record<string, unknown>
    const modelScopeTaskId = modelScope && typeof record.task_id === 'string' ? record.task_id.trim() : ''
    if (modelScopeTaskId !== '') {
      const taskBaseUrl = modelScopeTaskBaseUrl(baseUrl, upstream.apiUrlFull === true)
      const taskItems = await pollAsyncTask(taskBaseUrl, upstream, modelScopeTaskId, timeoutMs, signal, true)
      if (taskItems.length === 0) throw new ImageGenError('魔搭异步任务已完成，但没有图片结果', 'upstream-empty')
      return Promise.all(taskItems.flatMap(imageItemsOf).map(item => normalizeItem(item, upstream, signal)))
    }
    const data = dataRecordsOf(record)
    if (data === undefined) {
      throw new ImageGenError('上游响应缺少 data 数组', 'upstream-invalid')
    }
    if (data.length === 0) {
      throw new ImageGenError('上游返回了 0 张图片', 'upstream-empty')
    }
    const asyncEntries = data.filter(entry => typeof entry.task_id === 'string' && entry.task_id.trim() !== '')
    if (asyncEntries.length > 0) {
      const asyncRecords = (await Promise.all(asyncEntries.map(entry => pollAsyncTask(baseUrl, upstream, entry.task_id as string, timeoutMs, signal)))).flat()
      if (asyncRecords.length === 0) throw new ImageGenError('上游异步任务完成但没有图片结果', 'upstream-empty')
      return Promise.all(asyncRecords.flatMap(imageItemsOf).map(item => normalizeItem(item, upstream, signal)))
    }
    return Promise.all(data.flatMap(imageItemsOf).map(item => normalizeItem(item, upstream, signal)))
  } finally {
    budget.dispose()
  }
}

/**
 * Cloudflare Workers AI (native Run API): one JSON request per image.
 *
 * Workers AI is not an OpenAI-compatible image endpoint. Each model has its own
 * input/output schema: FLUX.1 schnell accepts `{ prompt }` and answers
 * `{ result: { image: base64 } }`, while SDXL accepts width/height/img2img
 * fields and answers a binary PNG stream. The adapter normalizes both shapes to
 * the same GeneratedImage records the rest of the queue expects.
 */
function cloudflareRequestBody(model: string, request: GenerateRequest): Record<string, unknown> {
  const body: Record<string, unknown> = { prompt: request.prompt }
  // FLUX.1 schnell documents only prompt/seed/steps; width/height would be
  // rejected or silently ignored. Leave the model on its native square output.
  if (/flux-1-schnell/i.test(model)) return body
  const pixels = request.size !== '' && request.size !== 'auto' ? OPENAI_SIZE_BY_RATIO[request.size] : undefined
  if (pixels !== undefined) {
    const [width, height] = pixels.split('x').map(Number)
    body.width = width
    body.height = height
  }
  if (/stable-diffusion/i.test(model)) body.num_steps = 20
  if (request.mode === 'edit') {
    const parsed = parseDataUrl(request.image ?? '')
    if (parsed === undefined) throw new ImageGenError('参考图片格式无效', 'edit-image-invalid')
    body.image_b64 = parsed.base64
  }
  return body
}

/** Pull the base64 picture out of the two JSON envelopes Workers AI uses. */
function cloudflareImageBase64(payload: unknown): string | undefined {
  if (payload === null || typeof payload !== 'object') return undefined
  const record = payload as Record<string, unknown>
  const result = record.result
  if (result !== null && typeof result === 'object') {
    const image = (result as Record<string, unknown>).image
    if (typeof image === 'string' && image.trim() !== '') return image
  }
  if (typeof record.image === 'string' && record.image.trim() !== '') return record.image
  return undefined
}

async function requestOneCloudflareImage(
  requestUrl: string,
  upstream: UpstreamConfig,
  request: GenerateRequest,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<GeneratedImage[]> {
  const budget = requestSignal(signal, upstreamTimeoutMs(request))
  try {
    let response: Response
    const context = attemptContext(upstream, request, 'generate', requestUrl, 'POST', JSON.stringify(body), Date.now())
    try {
      response = await fetch(requestUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${upstream.apiKey.trim()}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: budget.signal,
      })
    } catch (error) {
      const network = networkErrorFields(error)
      const failure = isBudgetTimeout(error)
        ? new ImageGenError(`上游接口响应超时（${Math.round(upstreamTimeoutMs(request) / 1000)} 秒）`, 'upstream-timeout')
        : signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : new ImageGenError(
            `无法连接上游接口：${network.detail}${network.errorCode === undefined ? '' : ` [${network.errorCode}]`} · 请求地址 ${displayUrl(requestUrl)}`,
            'upstream-unreachable',
          )
      recordFailure(context, failure)
      throw failure
    }

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
    if (!response.ok) {
      const responseText = await readResponseText(response)
      let payload: unknown
      try { payload = JSON.parse(responseText) } catch { payload = undefined }
      const failure = new ImageGenError(
        `${upstreamMessage(payload, response.status)}（HTTP ${response.status} · ${displayUrl(requestUrl)}）`,
        'upstream-rejected',
        response.status,
      )
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }

    if (contentType.includes('application/json')) {
      const responseText = await readResponseText(response)
      let payload: unknown
      try {
        payload = JSON.parse(responseText)
      } catch {
        const failure = new ImageGenError(`上游接口返回了非 JSON 响应（HTTP ${response.status}）`, 'upstream-invalid', response.status)
        recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
        throw failure
      }
      const encoded = cloudflareImageBase64(payload)
      if (encoded === undefined) {
        const failure = new ImageGenError('上游响应缺少图片内容', 'upstream-empty')
        recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
        throw failure
      }
      const bytes = Buffer.from(bareBase64(encoded), 'base64')
      const mime = detectImageMime(bytes)
      if (mime === undefined) throw new ImageGenError('Cloudflare 返回了无法识别的图片数据', 'upstream-invalid', response.status)
      return [{ b64: bytes.toString('base64'), mime }]
    }

    const bytes = new Uint8Array(await response.arrayBuffer())
    const mime = detectImageMime(bytes)
    if (mime === undefined) throw new ImageGenError('Cloudflare 返回了无法识别的图片数据', 'upstream-invalid', response.status)
    return [{ b64: Buffer.from(bytes).toString('base64'), mime }]
  } finally {
    budget.dispose()
  }
}

async function generateCloudflareImage(
  baseUrl: string,
  upstream: UpstreamConfig,
  request: GenerateRequest,
  options: { signal?: AbortSignal },
): Promise<GenerateResult> {
  const model = wireModel(request)
  if (baseUrl.includes('{ACCOUNT_ID}')) {
    throw new ImageGenError('请先在渠道地址中把 {ACCOUNT_ID} 替换为 Cloudflare Account ID', 'config-missing')
  }
  if (!/^@cf\//i.test(model)) {
    throw new ImageGenError(`Cloudflare Workers AI 模型 id 需要以 @cf/ 开头（当前 ${model}）`, 'model-unavailable')
  }
  if (/flux-2/i.test(model)) {
    throw new ImageGenError('Cloudflare FLUX.2 的 multipart 协议暂未支持，请先使用 flux-1-schnell', 'model-unavailable')
  }
  if (request.mode === 'edit' && !/stable-diffusion/i.test(model)) {
    throw new ImageGenError('当前 Cloudflare 模型不支持图生图，请切换到文生图或选择支持编辑的模型', 'edit-unsupported')
  }
  const count = effectiveCount(request)
  const body = cloudflareRequestBody(model, request)
  const requestUrl = `${baseUrl.replace(/\/+$/, '')}/${model}`
  const settled = await Promise.allSettled(
    Array.from({ length: count }, () => withTransientRetry(() => requestOneCloudflareImage(requestUrl, upstream, request, body, options.signal), options.signal)),
  )
  return fanOutResult(settled, count)
}

/**
 * Qwen-Image / Wan 2.7 (DashScope native multimodal-generation): one
 * chat-style request carries the prompt (plus the reference image for edit
 * mode) and answers synchronously with image URLs in the reply content. The
 * versioned Qwen series and Wan 2.7 batch natively (n ≤ 4 here; the panel caps
 * at 4), the classic Qwen series is single-image per call.
 */
async function generateQwenImage(
  baseUrl: string,
  upstream: UpstreamConfig,
  request: GenerateRequest,
  options: { signal?: AbortSignal },
): Promise<GenerateResult> {
  const model = wireModel(request)
  const content: Array<Record<string, unknown>> = []
  if (request.mode === 'edit') {
    if (typeof request.image !== 'string' || request.image === '') {
      throw new ImageGenError('图生图需要上传参考图片', 'edit-image-missing')
    }
    // DashScope multimodal messages take the reference image as a content
    // item; a base64 data URI rides in the same field as a remote URL.
    const parsed = parseDataUrl(request.image)
    if (parsed === undefined) throw new ImageGenError('参考图片格式无效', 'edit-image-invalid')
    const bytes = Buffer.from(parsed.base64, 'base64')
    if (bytes.byteLength > EDIT_REFERENCE_MAX_BYTES) {
      throw new ImageGenError('参考图片超过 10MB 上限', 'edit-image-too-large')
    }
    content.push({ image: request.image })
  }
  content.push({ text: request.prompt })

  const batchable = isVersionedQwenImage(model) || isWan27Image(model)
  const count = batchable ? clampCount(request.n) : 1
  const size = qwenSize(model, request.size)
  const body = {
    model,
    input: { messages: [{ role: 'user', content }] },
    parameters: {
      ...size !== undefined ? { size } : {},
      ...count > 1 ? { n: count } : {},
    },
  }

  const budget = requestSignal(options.signal, upstreamTimeoutMs(request))
  try {
    let response: Response
    const requestUrl = `${baseUrl}/services/aigc/multimodal-generation/generation`
    const context = attemptContext(upstream, request, 'generate', requestUrl, 'POST', JSON.stringify(body), Date.now())
    try {
      response = await fetch(requestUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${upstream.apiKey.trim()}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: budget.signal,
      })
    } catch (error) {
      const network = networkErrorFields(error)
      const failure = isBudgetTimeout(error)
        ? new ImageGenError(`上游接口响应超时（${Math.round(upstreamTimeoutMs(request) / 1000)} 秒）`, 'upstream-timeout')
        : options.signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : new ImageGenError(
            `无法连接上游接口：${network.detail}${network.errorCode === undefined ? '' : ` [${network.errorCode}]`} · 请求地址 ${displayUrl(requestUrl)}`,
            'upstream-unreachable',
          )
      recordFailure(context, failure)
      throw failure
    }

    let payload: unknown
    const responseText = await readResponseText(response)
    try {
      // Budget stays armed through the body read (same rationale as the OpenAI path).
      payload = JSON.parse(responseText)
    } catch (error) {
      const failure = isBudgetTimeout(error)
        ? new ImageGenError(`上游接口响应超时（${Math.round(upstreamTimeoutMs(request) / 1000)} 秒）`, 'upstream-timeout')
        : options.signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : new ImageGenError(`上游接口返回了非 JSON 响应（HTTP ${response.status}）`, 'upstream-invalid', response.status)
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }
    if (!response.ok || payload === null || typeof payload !== 'object') {
      const failure = new ImageGenError(
        `${upstreamMessage(payload, response.status)}（HTTP ${response.status} · ${displayUrl(requestUrl)}）`,
        'upstream-rejected',
        response.status,
      )
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }

  // output.choices[].message.content[] mixes text and { image: url } items.
  const record = payload as Record<string, unknown>
  const output = record.output as Record<string, unknown> | undefined
  const choices = output !== undefined && Array.isArray(output.choices) ? output.choices : []
  const urls: string[] = []
  for (const choice of choices) {
    const message = choice !== null && typeof choice === 'object'
      ? (choice as Record<string, unknown>).message
      : undefined
    const items = message !== null && typeof message === 'object' && Array.isArray((message as Record<string, unknown>).content)
      ? (message as Record<string, unknown>).content as unknown[]
      : []
    for (const item of items) {
      if (item !== null && typeof item === 'object') {
        const image = (item as Record<string, unknown>).image
        if (typeof image === 'string' && image !== '') urls.push(image)
      }
    }
  }
  if (urls.length === 0) {
    throw new ImageGenError('上游响应缺少图片内容', 'upstream-empty')
  }
  const images = await Promise.all(urls.map(async url => {
    const normalized = await normalizeItem({ url }, upstream)
    return { b64: normalized.b64, mime: normalized.mime }
  }))
  return { images }
  } finally {
    budget.dispose()
  }
}

/**
 * MiniMax image-01 (native `/image_generation`): one JSON request that batches
 * up to 9 images and returns them inline as base64. Image-to-image rides the
 * `subject_reference` array (a character reference, data URL accepted). The
 * endpoint answers HTTP 200 even on failure, so `base_resp.status_code` is the
 * real verdict.
 */
async function generateMiniMaxImage(
  baseUrl: string,
  upstream: UpstreamConfig,
  request: GenerateRequest,
  options: { signal?: AbortSignal },
): Promise<GenerateResult> {
  const model = wireModel(request)
  // image-01 rejects long prompts upstream ("prompt length must be less than
  // 1500"); fail fast with a clear local message instead of a wasted round trip.
  const promptLimit = promptCharLimit(model)
  if (promptLimit !== null && request.prompt.length >= promptLimit) {
    throw new ImageGenError(`MiniMax image-01 要求提示词少于 ${promptLimit} 字符（当前 ${request.prompt.length}），请精简后重试`, 'prompt-too-long')
  }
  const body: Record<string, unknown> = {
    model,
    prompt: request.prompt,
    response_format: 'base64',
  }
  const ratio = request.size.trim()
  if (ratio !== '' && ratio !== 'auto') {
    if (!MINIMAX_RATIOS.has(ratio)) {
      throw new ImageGenError(`MiniMax image-01 不支持 ${ratio} 宽高比，可选：${Array.from(MINIMAX_RATIOS).join(' / ')}`, 'size-unsupported')
    }
    body.aspect_ratio = ratio
  }
  const count = Math.min(MINIMAX_MAX_N, clampCount(request.n))
  if (count > 1) body.n = count
  if (request.mode === 'edit') {
    if (typeof request.image !== 'string' || request.image === '') {
      throw new ImageGenError('图生图需要上传参考图片', 'edit-image-missing')
    }
    const parsed = parseDataUrl(request.image)
    if (parsed === undefined) throw new ImageGenError('参考图片格式无效', 'edit-image-invalid')
    const bytes = Buffer.from(parsed.base64, 'base64')
    if (bytes.byteLength > EDIT_REFERENCE_MAX_BYTES) {
      throw new ImageGenError('参考图片超过 10MB 上限', 'edit-image-too-large')
    }
    // image-01 takes exactly one character reference per request.
    body.subject_reference = [{ type: 'character', image_file: request.image }]
  }

  const budget = requestSignal(options.signal, upstreamTimeoutMs(request))
  try {
    let response: Response
    const requestUrl = `${baseUrl}/image_generation`
    const context = attemptContext(upstream, request, 'generate', requestUrl, 'POST', JSON.stringify(body), Date.now())
    try {
      response = await fetch(requestUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${upstream.apiKey.trim()}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: budget.signal,
      })
    } catch (error) {
      const network = networkErrorFields(error)
      const failure = isBudgetTimeout(error)
        ? new ImageGenError(`上游接口响应超时（${Math.round(upstreamTimeoutMs(request) / 1000)} 秒）`, 'upstream-timeout')
        : options.signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : new ImageGenError(
            `无法连接上游接口：${network.detail}${network.errorCode === undefined ? '' : ` [${network.errorCode}]`} · 请求地址 ${displayUrl(requestUrl)}`,
            'upstream-unreachable',
          )
      recordFailure(context, failure)
      throw failure
    }

    let payload: unknown
    const responseText = await readResponseText(response)
    try {
      payload = JSON.parse(responseText)
    } catch (error) {
      const failure = isBudgetTimeout(error)
        ? new ImageGenError(`上游接口响应超时（${Math.round(upstreamTimeoutMs(request) / 1000)} 秒）`, 'upstream-timeout')
        : options.signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : new ImageGenError(`上游接口返回了非 JSON 响应（HTTP ${response.status}）`, 'upstream-invalid', response.status)
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }
    if (payload === null || typeof payload !== 'object') {
      const failure = new ImageGenError(
        `${upstreamMessage(payload, response.status)}（HTTP ${response.status} · ${displayUrl(requestUrl)}）`,
        'upstream-rejected',
        response.status,
      )
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }
    const record = payload as Record<string, unknown>
    const baseResp = record.base_resp
    if (baseResp !== null && typeof baseResp === 'object') {
      const status = (baseResp as Record<string, unknown>).status_code
      if (typeof status === 'number' && status !== 0) {
        const msg = (baseResp as Record<string, unknown>).status_msg
        throw new ImageGenError(
          `MiniMax 拒绝请求（${status}）：${typeof msg === 'string' && msg !== '' ? msg : 'unknown error'}`,
          status === 1004 || status === 2049 ? 'upstream-unauthorized' : 'upstream-rejected',
        )
      }
    }
    if (!response.ok) throw new ImageGenError(upstreamMessage(payload, response.status), 'upstream-rejected', response.status)

    const data = record.data
    const b64s = data !== null && typeof data === 'object' && Array.isArray((data as Record<string, unknown>).image_base64)
      ? ((data as Record<string, unknown>).image_base64 as unknown[]).filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      : []
    const urls = data !== null && typeof data === 'object' && Array.isArray((data as Record<string, unknown>).image_urls)
      ? ((data as Record<string, unknown>).image_urls as unknown[]).filter((item): item is string => typeof item === 'string' && item !== '')
      : []
    if (b64s.length === 0 && urls.length === 0) {
      throw new ImageGenError('上游响应缺少图片内容', 'upstream-empty')
    }
    const images: GeneratedImage[] = b64s.map(raw => {
      const b64 = bareBase64(raw)
      return { b64, mime: detectImageMime(Buffer.from(b64, 'base64')) ?? 'image/jpeg' }
    })
    for (const url of urls) {
      const normalized = await normalizeItem({ url }, upstream, options.signal)
      images.push({ b64: normalized.b64, mime: normalized.mime })
    }
    return { images }
  } finally {
    budget.dispose()
  }
}

/** Resolve the exact Chat Completions endpoint for a channel. */
function chatEndpointUrl(upstream: UpstreamConfig, baseUrl: string): string {
  if (isChatCompletionsUrl(baseUrl)) return baseUrl
  if (upstream.apiUrlFull === true) return baseUrl
  return `${baseUrl}/chat/completions`
}

/** The clarity tier a Gemini image request should ask for, clamped to what the
 *  target model documents (2.5/Lite 1K, 3.x and Nano Banana 2.x 4K, Nano Banana 3 8K). */
function geminiImageSize(model: string, quality: string): string {
  const tier = quality.trim().toUpperCase()
  const rank: Record<string, number> = { '1K': 1, '2K': 2, '4K': 3, '8K': 4 }
  if (rank[tier] === undefined) return tier
  const cap = geminiImageSizeCap(model)
  return rank[tier] > rank[cap]! ? cap : tier
}

/**
 * Auth header for a Gemini-native request.
 *
 * Google's own AI Studio endpoint accepts the API key only through
 * `x-goog-api-key`; third-party relays and compatible gateways expect a
 * Bearer token. The host decides, so a key is never sent to the wrong place.
 */
function geminiAuthHeaders(apiUrl: string, apiKey: string): Record<string, string> {
  const key = apiKey.trim()
  if (key === '') return {}
  let host = ''
  try {
    host = new URL(apiUrl).hostname.toLowerCase()
  } catch {
    return { authorization: `Bearer ${key}` }
  }
  return host === 'generativelanguage.googleapis.com'
    ? { 'x-goog-api-key': key }
    : { authorization: `Bearer ${key}` }
}

/** One chat-protocol image request; image count is satisfied by parallel calls. */
async function requestOneChatImage(
  upstream: UpstreamConfig,
  baseUrl: string,
  request: GenerateRequest,
  signal?: AbortSignal,
): Promise<GeneratedImage[]> {
  const content = request.mode === 'edit'
    ? [
        { type: 'text', text: request.prompt },
        ...[request.image, ...(request.images ?? [])]
          .filter((value): value is string => typeof value === 'string' && value !== '')
          .map(url => ({ type: 'image_url', image_url: { url } })),
      ]
    : request.prompt
  const budget = requestSignal(signal, upstreamTimeoutMs(request))
  try {
    let response: Response
    const requestUrl = chatEndpointUrl(upstream, baseUrl)
    // Gemini image models on OpenAI-compatible chat relays still read the
    // native image_config block: dacall's Gemini group rejects the Images API
    // but honours image_config.aspect_ratio on /chat/completions. Send only
    // what the panel actually asked for; auto keeps the historical body.
    const chatModel = wireModel(request)
    const chatImageConfig: Record<string, string> = {}
    if (modelFamily(chatModel) === 'nanobanana') {
      if (request.size !== '' && request.size !== 'auto') chatImageConfig.aspect_ratio = request.size
      if (request.quality !== '' && request.quality !== 'auto') chatImageConfig.image_size = geminiImageSize(chatModel, request.quality)
    }
    const requestBody = JSON.stringify({
      model: chatModel,
      messages: [{ role: 'user', content }],
      stream: false,
      ...Object.keys(chatImageConfig).length === 0 ? {} : { image_config: chatImageConfig },
    })
    const context = attemptContext(upstream, request, 'chat', requestUrl, 'POST', requestBody, Date.now())
    try {
      response = await fetch(requestUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${upstream.apiKey.trim()}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: requestBody,
        signal: budget.signal,
      })
    } catch (error) {
      const network = networkErrorFields(error)
      const failure = isBudgetTimeout(error)
        ? new ImageGenError(`上游接口响应超时（${Math.round(upstreamTimeoutMs(request) / 1000)} 秒）`, 'upstream-timeout')
        : signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : new ImageGenError(
            `无法连接上游接口：${network.detail}${network.errorCode === undefined ? '' : ` [${network.errorCode}]`} · 请求地址 ${displayUrl(requestUrl)}`,
            'upstream-unreachable',
          )
      recordFailure(context, failure)
      throw failure
    }

    let payload: unknown
    // Parsing reads the RAW body: a chat image response carries base64 images.
    const responseText = await readResponseText(response)
    try {
      payload = JSON.parse(responseText)
    } catch (error) {
      const failure = isBudgetTimeout(error)
        ? new ImageGenError(`上游接口响应超时（${Math.round(upstreamTimeoutMs(request) / 1000)} 秒）`, 'upstream-timeout')
        : signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : new ImageGenError(`上游接口返回了非 JSON 响应（HTTP ${response.status}）`, 'upstream-invalid', response.status)
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }
    if (!response.ok || payload === null || typeof payload !== 'object') {
      const failure = new ImageGenError(
        `${upstreamMessage(payload, response.status)}（HTTP ${response.status} · ${displayUrl(requestUrl)}）`,
        'upstream-rejected',
        response.status,
      )
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }

    const items = chatImageItemsOf(payload as Record<string, unknown>)
    if (items.length === 0) {
      const detail = chatErrorTextOf(payload as Record<string, unknown>)
      const failure = new ImageGenError(detail?.slice(0, 1200) || 'Chat Completions 响应中没有可用的图片结果', 'upstream-empty')
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }
    return await Promise.all(items.map(item => normalizeItem(item, upstream, signal)))
  } finally {
    budget.dispose()
  }
}

/** Run N parallel Chat Completions image calls and flatten the result. */
async function generateChatCompletionImages(
  upstream: UpstreamConfig,
  baseUrl: string,
  request: GenerateRequest,
  signal?: AbortSignal,
): Promise<GenerateResult> {
  const count = effectiveCount(request)
  const settled = await Promise.allSettled(
    Array.from({ length: count }, () => withTransientRetry(() => requestOneChatImage(upstream, baseUrl, request, signal), signal)),
  )
  return fanOutResult(settled, count)
}

/** Narrow an unknown JSON value to a plain record. */
function geminiRecordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** Resolve the native Gemini generateContent endpoint for a channel base URL.
 *  Accepts /v1beta roots, /v1 roots (normalized to /v1beta), bare hosts, a
 *  .../models root, or a full `:generateContent` URL when apiUrlFull is on. */
function geminiEndpointUrl(upstream: UpstreamConfig, baseUrl: string, model: string): string {
  if (upstream.apiUrlFull === true) return baseUrl
  if (/:generateContent\/?$/i.test(baseUrl)) return baseUrl
  const catalogModel = model.trim().replace(/^models\//, '')
  const suffix = `/models/${catalogModel.split('/').map(segment => encodeURIComponent(segment)).join('/')}:generateContent`
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    return `${baseUrl.replace(/\/+$/, '')}${suffix}`
  }
  let path = url.pathname.replace(/\/+$/, '')
  if (path === '' || path === '/') path = '/v1beta'
  else if (/\/v1$/.test(path)) path = `${path.slice(0, -3)}/v1beta`
  if (/\/models$/.test(path)) path = path.slice(0, -'/models'.length)
  url.pathname = `${path}${suffix}`
  url.search = ''
  url.hash = ''
  return url.toString()
}

/** The parts array shared by native text-to-image and editing requests. */
function geminiRequestParts(request: GenerateRequest): Array<Record<string, unknown>> {
  const parts: Array<Record<string, unknown>> = [{ text: request.prompt }]
  if (request.mode !== 'edit') return parts
  if (typeof request.image !== 'string' || request.image === '') {
    throw new ImageGenError('图生图需要上传参考图片', 'edit-image-missing')
  }
  for (const reference of [request.image, ...(request.images ?? [])]) {
    if (typeof reference !== 'string' || reference === '') continue
    const parsed = parseDataUrl(reference)
    if (parsed === undefined) throw new ImageGenError('参考图片格式无效', 'edit-image-invalid')
    parts.push({ inlineData: { mimeType: parsed.mime, data: parsed.base64 } })
  }
  return parts
}

/** The first candidate's content parts from a Gemini generateContent reply. */
function geminiResponseParts(payload: Record<string, unknown>): Array<Record<string, unknown>> {
  const candidates = Array.isArray(payload.candidates) ? payload.candidates : []
  const candidate = candidates.map(geminiRecordOf).find(value => value !== undefined)
  const content = geminiRecordOf(candidate?.content)
  const parts = content?.parts
  if (!Array.isArray(parts)) return []
  return parts.map(geminiRecordOf).filter((part): part is Record<string, unknown> => part !== undefined)
}

/** One inline image part (camelCase and snake_case variants both occur). */
function geminiImageItem(part: Record<string, unknown>): { b64: string; mime: string } | undefined {
  const inline = geminiRecordOf(part.inlineData) ?? geminiRecordOf(part.inline_data)
  if (inline === undefined) return undefined
  const data = inline.data
  if (typeof data !== 'string' || data === '') return undefined
  const mime = typeof inline.mimeType === 'string'
    ? inline.mimeType
    : typeof inline.mime_type === 'string' ? inline.mime_type : 'image/png'
  return { b64: data, mime }
}

/** Explain an image-less Gemini reply: refusal text, block reason or finish reason. */
function geminiFailureText(payload: Record<string, unknown>, parts: Array<Record<string, unknown>>): string {
  const feedback = geminiRecordOf(payload.promptFeedback)
  const blockReason = typeof feedback?.blockReason === 'string' ? feedback.blockReason : ''
  const candidates = Array.isArray(payload.candidates) ? payload.candidates : []
  const finishReason = typeof geminiRecordOf(candidates[0])?.finishReason === 'string' ? String(geminiRecordOf(candidates[0])?.finishReason) : ''
  const text = parts.map(part => typeof part.text === 'string' ? part.text : '').join(' ').trim()
  const reason = blockReason !== '' ? `拦截原因：${blockReason}` : finishReason !== '' ? `结束原因：${finishReason}` : ''
  return [text, reason].filter(value => value !== '').join(' · ').slice(0, 1200)
}

/** One native Gemini generateContent image request. */
async function requestOneGeminiImage(
  upstream: UpstreamConfig,
  baseUrl: string,
  request: GenerateRequest,
  signal?: AbortSignal,
): Promise<GeneratedImage[]> {
  const model = wireModel(request)
  const parts = geminiRequestParts(request)
  const generationConfig: Record<string, unknown> = { responseModalities: ['TEXT', 'IMAGE'] }
  const imageConfig: Record<string, unknown> = {}
  // Channel extras stay available, but explicit tool values win afterwards.
  const extra = upstream.extraBody
  const extraGeneration = geminiRecordOf(extra?.generationConfig)
  if (extraGeneration !== undefined) {
    // Deep-merge the nested image block: a request-level size/quality must only
    // replace its own field, not every sibling the channel configured.
    const { imageConfig: nestedImageConfig, ...generationRest } = extraGeneration
    Object.assign(generationConfig, generationRest)
    const nested = geminiRecordOf(nestedImageConfig)
    if (nested !== undefined) Object.assign(imageConfig, nested)
  }
  const extraImageConfig = geminiRecordOf(extra?.imageConfig) ?? geminiRecordOf(extra?.image_config)
  if (extraImageConfig !== undefined) Object.assign(imageConfig, extraImageConfig)
  if (request.size !== '' && request.size !== 'auto') imageConfig.aspectRatio = request.size
  if (request.quality !== '' && request.quality !== 'auto') imageConfig.imageSize = geminiImageSize(model, request.quality)
  if (Object.keys(imageConfig).length > 0) generationConfig.imageConfig = imageConfig
  const body: Record<string, unknown> = { contents: [{ role: 'user', parts }] }
  if (extra !== undefined) {
    for (const [key, value] of Object.entries(extra)) {
      if (['contents', 'generationConfig', 'imageConfig', 'image_config'].includes(key)) continue
      body[key] = value
    }
  }
  body.generationConfig = generationConfig
  const requestUrl = geminiEndpointUrl(upstream, baseUrl, model)
  const requestBody = JSON.stringify(body)
  const budget = requestSignal(signal, upstreamTimeoutMs(request))
  try {
    const context = attemptContext(upstream, request, 'generate', requestUrl, 'POST', requestBody, Date.now())
    let response: Response
    try {
      response = await fetch(requestUrl, {
        method: 'POST',
        headers: {
          ...geminiAuthHeaders(requestUrl, upstream.apiKey),
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: requestBody,
        signal: budget.signal,
      })
    } catch (error) {
      const network = networkErrorFields(error)
      const failure = isBudgetTimeout(error)
        ? new ImageGenError(`上游接口响应超时（${Math.round(upstreamTimeoutMs(request) / 1000)} 秒）`, 'upstream-timeout')
        : signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : new ImageGenError(
            `无法连接上游接口：${network.detail}${network.errorCode === undefined ? '' : ` [${network.errorCode}]`} · 请求地址 ${displayUrl(requestUrl)}`,
            'upstream-unreachable',
          )
      recordFailure(context, failure)
      throw failure
    }

    let payload: unknown
    const responseText = await readResponseText(response)
    try {
      payload = JSON.parse(responseText)
    } catch (error) {
      const failure = isBudgetTimeout(error)
        ? new ImageGenError(`上游接口响应超时（${Math.round(upstreamTimeoutMs(request) / 1000)} 秒）`, 'upstream-timeout')
        : signal?.aborted === true
          ? new ImageGenError('任务已取消', 'cancelled')
          : new ImageGenError(`上游接口返回了非 JSON 响应（HTTP ${response.status}）`, 'upstream-invalid', response.status)
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }
    if (!response.ok || payload === null || typeof payload !== 'object') {
      const failure = new ImageGenError(
        `${upstreamMessage(payload, response.status)}（HTTP ${response.status} · ${displayUrl(requestUrl)}）`,
        'upstream-rejected',
        response.status,
      )
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }

    const record = payload as Record<string, unknown>
    const responseParts = geminiResponseParts(record)
    const images = responseParts.map(geminiImageItem).filter((item): item is GeneratedImage => item !== undefined)
    if (images.length === 0) {
      const detail = geminiFailureText(record, responseParts)
      const failure = new ImageGenError(detail === '' ? 'Gemini 响应中没有可用的图片结果' : detail, 'upstream-empty')
      recordFailure(context, failure, { status: response.status, bodyExcerpt: responseText })
      throw failure
    }
    return images
  } finally {
    budget.dispose()
  }
}

/** Run N parallel native Gemini image calls and flatten the result. */
async function generateGeminiImages(
  upstream: UpstreamConfig,
  baseUrl: string,
  request: GenerateRequest,
  signal?: AbortSignal,
): Promise<GenerateResult> {
  const count = effectiveCount(request)
  const settled = await Promise.allSettled(
    Array.from({ length: count }, () => withTransientRetry(() => requestOneGeminiImage(upstream, baseUrl, request, signal), signal)),
  )
  return fanOutResult(settled, count)
}

/** Check references before any attempt, including native adapters and Agent calls. */
export function validateEditReferences(request: GenerateRequest, limit: number): void {
  if (typeof request.image !== 'string' || request.image === '') {
    throw new ImageGenError('图生图需要上传参考图片', 'edit-image-missing')
  }
  const references = [request.image, ...(request.images ?? []).filter(reference => reference !== '')]
  if (references.length > limit) {
    throw new ImageGenError(`当前渠道和模型最多支持 ${limit} 张参考图，当前 ${references.length} 张`, 'edit-too-many-references')
  }
  let totalBytes = 0
  for (const reference of references) {
    const parsed = parseDataUrl(reference)
    if (parsed === undefined) throw new ImageGenError('参考图片格式无效', 'edit-image-invalid')
    const bytes = Buffer.byteLength(parsed.base64, 'base64')
    if (bytes > EDIT_REFERENCE_MAX_BYTES) throw new ImageGenError('参考图片超过 10MB 上限', 'edit-image-too-large')
    totalBytes += bytes
    if (totalBytes > EDIT_REFERENCE_TOTAL_BYTES) throw new ImageGenError(`参考图片合计超过 ${Math.round(EDIT_REFERENCE_TOTAL_BYTES / 1024 / 1024)}MB 上限`, 'edit-images-too-large')
  }
}

/**
 * Forward one generate request to the configured endpoint. The requested image
 * count is satisfied with N parallel single-image requests (the `n` batch
 * parameter is never sent, because Responses-API-based gateways reject it as
 * `tools[0].n`), then the results are flattened in order.
 */
export async function generateImage(upstream: UpstreamConfig, request: GenerateRequest, options: { signal?: AbortSignal } = {}): Promise<GenerateResult> {
  const configuredBaseUrl = upstream.apiUrl.trim().replace(/\/+$/, '')
  const baseUrl = normalizeModelScopeBaseUrl(configuredBaseUrl, upstream.apiUrlFull === true)
  if (baseUrl === '') throw new ImageGenError('api_url 未配置：请先在「设置 → 生图配置」中填写', 'config-missing')
  if (upstream.apiKey.trim() === '') throw new ImageGenError('api_key 未配置：请先在「设置 → 生图配置」中填写', 'config-missing')
  const protocol = resolveChannelProtocol(baseUrl, upstream.protocol)
  const jsonEdit = request.mode === 'edit' && usesJsonGenerationEdits(upstream)
  if (request.mask !== undefined && (request.mode !== 'edit' || jsonEdit || protocol === 'chat-completions' || protocol === 'gemini' || ['grok', 'nanobanana', 'seedream', 'sensenova', 'qwen', 'minimax', 'zhipu', 'cloudflare'].includes(modelFamily(wireModel(request))))) {
    throw new ImageGenError('当前模型或渠道协议不支持原生遮罩，请选择支持 images/edits 遮罩的 GPT Image 等 API 模型', 'mask-unsupported')
  }
  if (request.mode === 'edit') validateEditReferences(request, upstreamEditReferenceLimit(wireModel(request), upstream))
  if (protocol === 'chat-completions') {
    return finalizeResult(await generateChatCompletionImages(upstream, baseUrl, request, options.signal), request)
  }
  // Google Gemini native generateContent: aspect ratio and clarity are real
  // request fields here (generationConfig.imageConfig), and edits are inline
  // image parts — the only path that can reach 2K/4K/8K through Gemini relays
  // without an OpenAI-compatible Images endpoint.
  if (protocol === 'gemini') {
    return finalizeResult(await generateGeminiImages(upstream, baseUrl, request, options.signal), request)
  }
  if (!jsonEdit && (upstream.preset === 'cloudflare-workers-ai' || modelFamily(wireModel(request)) === 'cloudflare')) {
    return finalizeResult(await generateCloudflareImage(baseUrl, upstream, request, options), request)
  }
  // A complete URL is an explicit escape hatch to the exact provider endpoint:
  // use the generic OpenAI-compatible request shape instead of native family
  // routing or appending another path.
  if (!jsonEdit && upstream.apiUrlFull !== true) {
    const model = wireModel(request)
    const namespace = model.includes('/')
    // Keep qualified relay IDs on Images unless the channel is the native provider.
    const dashscope = upstream.preset === 'aliyun-dashscope-qwen' || /^https?:\/\/dashscope(?:-intl)?\.aliyuncs\.com(?:[:/]|$)/i.test(baseUrl)
    const minimax = upstream.preset === 'minimax-official' || /^https?:\/\/api\.minimax(?:\.io|i\.com)(?:[:/]|$)/i.test(baseUrl)
    // ModelScope exposes Qwen models through the OpenAI-compatible image API,
    // not DashScope's native multimodal-generation contract.
    if (!isModelScopeInference(baseUrl) && isQwenImage(model) && (!namespace || dashscope)) {
      return finalizeResult(await withTransientRetry(() => generateQwenImage(baseUrl, upstream, request, options), options.signal), request)
    }
    if (isMiniMaxImage(model) && (!namespace || /^minimax\//i.test(model) || minimax)) {
      return finalizeResult(await withTransientRetry(() => generateMiniMaxImage(baseUrl, upstream, request, options), options.signal), request)
    }
    if (request.mode === 'edit' && isZhipuImage(wireModel(request))) {
      throw new ImageGenError('智谱 GLM-Image 当前仅支持文生图，请切换到文生图模式或选择支持图生图的模型', 'edit-unsupported')
    }
  }
  const extraBody = upstream.extraBody
  if (extraBody !== undefined && !validImageExtraBody(extraBody)) {
    throw new ImageGenError('渠道额外请求参数必须为不含保留字段的 JSON 对象，且大小不能超过 16 KiB', 'invalid-extra-image-body')
  }
  const requestUpstream = extraBody !== undefined && Object.keys(extraBody).length === 0 ? { ...upstream, extraBody: undefined } : upstream
  const params = effectiveParams(request, requestUpstream)
  const count = effectiveCount(request)
  const settled = await Promise.allSettled(
    Array.from({ length: count }, () => withTransientRetry(() => requestOneImage(baseUrl, requestUpstream, request, params, options.signal), options.signal)),
  )
  return finalizeResult(fanOutResult(settled, count), request)
}

/**
 * The URL actually handed to fetch, with any query string dropped: the
 * diagnostics panel exists to answer "which address did it call", and a signed
 * query would leak credentials into a bug report.
 */
function displayUrl(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return url.split('?')[0] ?? url
  }
}

/**
 * Everything one attempt needs to be recorded on failure. The engine's request
 * sites all share this shape so every failure path lands in the diagnostics
 * buffer with the same fields — the reporter of #38 had no way to tell a bad
 * URL from a refused connection, and that distinction is the whole point.
 */
interface AttemptContext {
  phase: DiagnosticPhase
  channel: string
  model: string
  mode: string
  url: string
  method: string
  hadAuth: boolean
  apiUrlFull?: boolean
  requestExcerpt?: string
  requestBytes?: number
  startedAt: number
}

/** Record a failed attempt against the diagnostics buffer. */
function recordFailure(context: AttemptContext, error: ImageGenError, options: {
  status?: number
  bodyExcerpt?: string
  responseBytes?: number
} = {}): void {
  const network = networkErrorFields(error)
  recordDiagnostic({
    phase: context.phase,
    channel: context.channel,
    model: context.model,
    mode: context.mode,
    url: context.url,
    method: context.method,
    status: options.status,
    errorCode: network.errorCode,
    failureCode: error.code,
    message: error.message,
    bodyExcerpt: options.bodyExcerpt,
    requestExcerpt: context.requestExcerpt,
    requestBytes: context.requestBytes,
    responseBytes: options.responseBytes,
    durationMs: Date.now() - context.startedAt,
    hadAuth: context.hadAuth,
    apiUrlFull: context.apiUrlFull,
  })
}

/** Build the attempt context for one upstream call. */
function attemptContext(
  upstream: UpstreamConfig,
  request: GenerateRequest,
  phase: DiagnosticPhase,
  url: string,
  method: string,
  body: BodyInit | undefined,
  startedAt: number,
): AttemptContext {
  return {
    phase,
    channel: upstream.channelName?.trim() || '默认渠道',
    model: wireModel(request),
    mode: request.mode,
    url: displayUrl(url),
    method,
    hadAuth: upstream.apiKey.trim() !== '',
    ...upstream.apiUrlFull === true ? { apiUrlFull: true } : {},
    requestExcerpt: upstream.extraBody === undefined ? requestExcerptFor(request, body) : undefined,
    requestBytes: bodyByteLength(body),
    startedAt,
  }
}

/**
 * The request excerpt worth keeping. Reference images are stripped (they are
 * megabytes of base64 already summarised by requestBytes), keeping the shape
 * and the prompt so the panel shows what was actually asked for.
 */
function requestExcerptFor(request: GenerateRequest, body: BodyInit | undefined): string | undefined {
  if (typeof body === 'string') return excerptOf(body)
  // multipart edits: no cheap text to quote, so describe the request instead.
  const shape: Record<string, unknown> = {
    mode: request.mode,
    model: wireModel(request),
    prompt: request.prompt,
    size: request.size,
    quality: request.quality,
    n: request.n,
  }
  if (request.image !== undefined) shape.referenceImages = 1 + (request.images?.length ?? 0)
  return excerptOf(shape)
}

/** Human-readable failure message from an upstream error payload. */
function upstreamMessage(payload: unknown, status: number): string {
  if (payload !== null && typeof payload === 'object') {
    const record = payload as Record<string, unknown>
    const error = record.error
    if (error !== null && typeof error === 'object') {
      const message = (error as Record<string, unknown>).message
      if (typeof message === 'string' && message !== '') return message
    }
    if (typeof record.message === 'string' && record.message !== '') return record.message
    if (typeof record.error === 'string' && record.error !== '') return record.error
    // Cloudflare Workers AI reports `{ success: false, errors: [{ code, message }] }`.
    const errors = record.errors
    if (Array.isArray(errors)) {
      const first = errors[0]
      if (first !== null && typeof first === 'object') {
        const message = (first as Record<string, unknown>).message
        if (typeof message === 'string' && message !== '') return message
      }
    }
  }
  return `上游接口拒绝请求（HTTP ${status}）`
}

/** File extension for a MIME type (multipart reference image). */
function extensionOf(mime: string): string {
  switch (mime.split(';')[0]!.trim()) {
    case 'image/jpeg': return 'jpg'
    case 'image/webp': return 'webp'
    case 'image/gif': return 'gif'
    case 'image/png':
    default: return 'png'
  }
}
