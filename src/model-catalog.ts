/**
 * Model catalog: protocol-family detection and capability annotation shared by
 * the engine, the settings card, and the panel. Known id patterns map onto the
 * OpenAI-compatible image protocol families this plugin shapes requests for;
 * anything unrecognized falls back to the generic OpenAI protocol (best
 * effort) and is flagged as unknown so the UI can warn without blocking.
 *
 * Framework-free (pure data + regex), safe for the client bundle to inline.
 */

export type ModelFamily = 'gpt-image' | 'dall-e' | 'grok' | 'nanobanana' | 'seedream' | 'sensenova' | 'zhipu' | 'qwen' | 'minimax' | 'cloudflare' | 'unknown'

/** Capability/identity annotation for one model id. */
export interface ModelCatalogEntry {
  /** Family the request is shaped for. */
  family: ModelFamily
  /** Short badge label (en). */
  label: string
  /** Short badge label (zh). */
  labelZh: string
  /** Whether the family is known (false = best-effort OpenAI protocol). */
  known: boolean
  /** Whether the family supports image-to-image edits. */
  supportsEdit: boolean
  /** Whether the family natively takes aspect-ratio dials. */
  supportsAspectRatio: boolean
  /** Whether the image protocol accepts an explicit watermark preference. */
  supportsWatermarkToggle: boolean
  /** Whether the image protocol accepts prompt_extend. */
  supportsPromptExtend: boolean
  /** Quality tiers the family interprets natively. */
  qualityTiers: string[]
}

type OptionalCapabilities = 'supportsWatermarkToggle' | 'supportsPromptExtend'
type FamilyDescription = Omit<ModelCatalogEntry, OptionalCapabilities> & Partial<Pick<ModelCatalogEntry, OptionalCapabilities>>

const ENTRIES: Record<Exclude<ModelFamily, 'unknown'>, Omit<FamilyDescription, 'family'>> = {
  'gpt-image': {
    label: 'gpt-image',
    labelZh: 'GPT 图像',
    known: true,
    supportsEdit: true,
    supportsAspectRatio: false,
    qualityTiers: ['1K', '2K', '4K'],
  },
  'dall-e': {
    label: 'DALL·E',
    labelZh: 'DALL·E',
    known: true,
    supportsEdit: true,
    supportsAspectRatio: false,
    qualityTiers: ['auto'],
  },
  grok: {
    label: 'grok',
    labelZh: 'Grok',
    known: true,
    supportsEdit: true,
    supportsAspectRatio: true,
    qualityTiers: ['1K', '2K'],
  },
  nanobanana: {
    label: 'nanobanana',
    labelZh: 'Nano Banana',
    known: true,
    supportsEdit: true,
    supportsAspectRatio: true,
    qualityTiers: ['1K', '2K', '4K'],
  },
  seedream: {
    label: 'seedream',
    labelZh: 'Seedream',
    known: true,
    supportsEdit: true,
    supportsAspectRatio: true,
    supportsWatermarkToggle: true,
    qualityTiers: ['1K', '2K'],
  },
  sensenova: {
    label: 'SenseNova',
    labelZh: '日日新图像',
    known: true,
    supportsEdit: true,
    supportsAspectRatio: false,
    supportsWatermarkToggle: true,
    supportsPromptExtend: true,
    qualityTiers: ['1K', '2K', '4K'],
  },
  zhipu: {
    label: 'GLM-Image',
    labelZh: '智谱图像',
    known: true,
    supportsEdit: false,
    supportsAspectRatio: false,
    qualityTiers: ['HD'],
  },
  qwen: {
    label: 'qwen-image',
    labelZh: '千问图像',
    known: true,
    supportsEdit: true,
    supportsAspectRatio: true,
    qualityTiers: ['auto'],
  },
  minimax: {
    label: 'MiniMax',
    labelZh: 'MiniMax 图像',
    known: true,
    supportsEdit: true,
    supportsAspectRatio: true,
    qualityTiers: ['auto'],
  },
  cloudflare: {
    label: 'Cloudflare',
    labelZh: 'Cloudflare Workers AI',
    known: true,
    // First release: text-to-image only (FLUX.1 schnell). More capable
    // Workers AI models can opt in when their multipart/img2img adapters land.
    supportsEdit: false,
    // FLUX.1 schnell owns its square output; the adapter reads width/height only
    // for SDXL-style models, so the shared ratio picker stays off for now.
    supportsAspectRatio: false,
    qualityTiers: ['auto'],
  },
}

/** Documented upstream prompt hard limits (UTF-16 code units). The engine
 *  fast-fails on these before any network call and the panel counter shows
 *  them live; families absent here have no documented limit. */
const PROMPT_CHAR_LIMITS: Partial<Record<Exclude<ModelFamily, 'unknown'>, number>> = {
  // MiniMax image-01 rejects prompts >= 1500 chars upstream (base_resp 2013).
  minimax: 1500,
}

/** The documented prompt character limit for a model id, or null when the
 *  family has no known limit. Single source of truth for engine enforcement
 *  and the panel's live counter. */
export function promptCharLimit(model: string): number | null {
  const { family } = describeModel(model)
  return (family !== 'unknown' ? PROMPT_CHAR_LIMITS[family] : undefined) ?? null
}

/** Official Gemini image ids served by Nano Banana gateways. */
const NANOBANANA_GEMINI_IDS = new Set([
  'gemini-nano-banana-3',
  'gemini-nano-banana-3-preview',
  'gemini-3-pro-image',
  'gemini-3-pro-image-preview',
  'gemini-3.1-flash-image',
  'gemini-3.1-flash-image-preview',
  'gemini-3.1-flash-lite-image',
  'gemini-2.5-flash-image',
])

// Normalize for classification only. Relays require the original catalog ID.
export function familyIdOf(model: string): string {
  const trimmed = model.trim().toLowerCase()
  if (trimmed.startsWith('@cf/')) return trimmed
  const id = trimmed.slice(trimmed.lastIndexOf('/') + 1).replace(/^sensenova:(?=sensenova-u)/, '')
  return id.split(/[:#]/, 1)[0]
}

export const BASE_IMAGE_RATIOS = ['1:1', '3:4', '4:3', '9:16', '2:3', '3:2', '16:9', '21:9'] as const
const EXTRA_NANO_RATIOS = ['4:5', '5:4'] as const
const EXTREME_NANO_RATIOS = ['1:4', '4:1', '1:8', '8:1'] as const
const EXTENDED_BASE_RATIOS = [...BASE_IMAGE_RATIOS, ...EXTRA_NANO_RATIOS] as const
const EXTENDED_NANO_RATIOS = [...EXTENDED_BASE_RATIOS, ...EXTREME_NANO_RATIOS] as const

/** Nano Banana 3 ids: official Gemini name, relay aliases, and Runware's
 *  prefixed variant (`google-gemini-nano-banana-3`). Classification only;
 *  requests always keep the user's original model id. */
export function isNanoBanana3(model: string): boolean {
  return /^(?:(?:google-)?gemini-)?nano-?banana-?3(?:\.\d+)?(?:[-_.]|$)/.test(familyIdOf(model))
}

/**
 * Highest native `imageSize` tier one Gemini image model accepts.
 *
 * Upstream facts (Gemini image generation docs): 2.5 Flash Image and the 3.1
 * Flash Lite image model output 1K only; the 3 Pro / 3.1 Flash / Nano Banana
 * 2.x family accepts up to 4K; only Nano Banana 3 documents 8K. Request
 * shaping clamps to this cap instead of letting the gateway reject the call.
 */
export function geminiImageSizeCap(model: string): '1K' | '4K' | '8K' {
  const id = familyIdOf(model)
  if (isNanoBanana3(id)) return '8K'
  if (/^gemini-2\.5-flash-image(?:[-_.]|$)/.test(id) || /(?:^|-)lite(?:-|$)/.test(id)) return '1K'
  return '4K'
}

/** Quality tiers a Gemini image model documents, highest first. */
function geminiQualityTiers(model: string): string[] {
  switch (geminiImageSizeCap(model)) {
    case '1K': return ['1K']
    case '8K': return ['1K', '2K', '4K', '8K']
    default: return ['1K', '2K', '4K']
  }
}

/** The panel's base choices plus the ratios exposed by the resolved Nano model. */
export function imageRatiosFor(model: string): readonly string[] {
  if (modelFamily(model) !== 'nanobanana') return BASE_IMAGE_RATIOS
  const id = familyIdOf(model)
  if ((/^(?:(?:google-)?gemini-)?nano-?banana-?[23](?:\.\d+)?(?:[-_.]|$)/.test(id)
    || /^gemini-3\.1-flash-image(?:[-_.]|$)/.test(id))
    && !/(?:^|-)lite(?:-|$)/.test(id)) {
    return EXTENDED_NANO_RATIOS
  }
  return EXTENDED_BASE_RATIOS
}

export const ALL_IMAGE_RATIOS = EXTENDED_NANO_RATIOS

/** Wan 2.7 image models (wan2.7-image / wan2.7-image-pro) speak the same
 *  DashScope native synchronous multimodal-generation contract as Qwen-Image:
 *  the same endpoint, messages body and response envelope. They share the
 *  'qwen' protocol family for routing and edit capabilities, while the label
 *  keeps their own brand in the UI. */
export function isWan27Image(model: string): boolean {
  return /^wan2\.7-image(?:[-_.]|$)/i.test(familyIdOf(model))
}

/** Classify one upstream model id into its request-shaping family. */
function describeFamily(model: string): FamilyDescription {
  const id = familyIdOf(model)
  if (/^gpt-image/i.test(id)) return { family: 'gpt-image', ...ENTRIES['gpt-image'] }
  if (/^dall-e/i.test(id)) return { family: 'dall-e', ...ENTRIES['dall-e'] }
  if (/^grok-imagine(?:-|$)/.test(id)) return { family: 'grok', ...ENTRIES.grok }
  if (/^(?:(?:google-)?gemini-)?nano-?banana/i.test(id) || NANOBANANA_GEMINI_IDS.has(id)) {
    return {
      family: 'nanobanana',
      ...ENTRIES.nanobanana,
      qualityTiers: geminiQualityTiers(id),
      ...isNanoBanana3(id) ? { label: 'Nano Banana 3', labelZh: 'Nano Banana 3' } : {},
    }
  }
  if (/^(?:doubao-)?seedream/i.test(id)) return { family: 'seedream', ...ENTRIES.seedream }
  if (/^(?:sensenova[/:])?sensenova-u(?:\d|[-_.]|$)/i.test(id)) return { family: 'sensenova', ...ENTRIES.sensenova }
  if (/^(?:glm-image|cogview(?:-|$))/i.test(id)) return { family: 'zhipu', ...ENTRIES.zhipu }
  if (/^qwen-image(?:[-_.]|$)/i.test(id)) return { family: 'qwen', ...ENTRIES.qwen }
  if (isWan27Image(id)) return { family: 'qwen', ...ENTRIES.qwen, label: 'Wan 2.7', labelZh: '万相 2.7' }
  if (/^(?:minimax[-_/])?image-\d+/i.test(id)) return { family: 'minimax', ...ENTRIES.minimax }
  if (/^@cf\//i.test(id)) return { family: 'cloudflare', ...ENTRIES.cloudflare }
  return { family: 'unknown', label: 'unknown', labelZh: '未知协议', known: false, supportsEdit: true, supportsAspectRatio: false, qualityTiers: [] }
}

/** Shared capability source for request shaping and channel controls. */
export function describeModel(model: string): ModelCatalogEntry {
  return { supportsWatermarkToggle: false, supportsPromptExtend: false, ...describeFamily(model) }
}

/** Conservative fallback for providers whose /models response only has ids.
 *  Metadata-aware filtering lives in prompt-enhancer.ts; this catches common
 *  image model naming conventions without treating every unknown model as an
 *  image model. */
export function isLikelyImageModelId(model: string): boolean {
  const family = describeModel(model).family
  if (family !== 'unknown') return true
  return /(?:^|[-_.])(?:image|img|diffusion|flux|cogview|imagen|seedream|nanobanana|grok-imagine|dall-e|stable-diffusion|sdxl|pixart|kolors|ideogram|midjourney|recraft|hunyuan|jimeng|wanx|hidream|playground)(?:$|[-_.])/i.test(familyIdOf(model))
}

/** The family a model id routes its request through. */
export function modelFamily(model: string): ModelFamily {
  return describeModel(model).family
}
