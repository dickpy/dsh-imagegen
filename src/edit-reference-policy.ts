import { describeModel, familyIdOf, isNanoBanana3 } from './model-catalog.ts'
import { resolveChannelProtocol, type ChannelConfig } from './protocol.ts'

export const EDIT_REFERENCE_LIMIT = 10
export const EDIT_REFERENCE_MAX_BYTES = 10 * 1024 * 1024
// 30 MiB of raw references expands to ~40 MiB of base64 in the submit JSON.
// The generate routes use a dedicated 64 MiB envelope so a mask and metadata
// still fit; the general settings routes keep their 24 MiB cap.
export const EDIT_REFERENCE_TOTAL_BYTES = 30 * 1024 * 1024
/** Highest per-model reference count exposed by the current adapters. */
export const MAX_EDIT_REFERENCES = 14
export const SUBSCRIPTION_EDIT_REFERENCE_LIMIT = 5

type EditChannel = Partial<Pick<ChannelConfig, 'apiUrl' | 'apiUrlFull' | 'protocol' | 'auth' | 'preset' | 'editViaGenerations'>>

/** Only API-key Images channels can opt into the single-image JSON protocol. */
export function usesJsonGenerationEdits(channel: EditChannel = {}): boolean {
  return channel.editViaGenerations === true && channel.auth !== 'subscription'
    && resolveChannelProtocol(channel.apiUrl ?? '', channel.protocol) === 'images'
}

export function channelModelSupportsEdit(model: string, channel: EditChannel = {}): boolean {
  return usesJsonGenerationEdits(channel)
    || resolveChannelProtocol(channel.apiUrl ?? '', channel.protocol) === 'gemini'
    || describeModel(model).supportsEdit
}

/** Adapter limits, not a promise that every compatible upstream accepts ten. */
export function upstreamEditReferenceLimit(model: string, channel: EditChannel = {}): number {
  if (channel.auth === 'subscription') return SUBSCRIPTION_EDIT_REFERENCE_LIMIT
  const protocol = resolveChannelProtocol(channel.apiUrl ?? '', channel.protocol)
  if (protocol === 'chat-completions') return EDIT_REFERENCE_LIMIT
  if (protocol === 'gemini') {
    // Gemini 3 image models (Nano Banana 3, gemini-3-pro-image, ...) take 14
    // references natively, and the Nano Banana 2.x aliases do as well; older
    // Gemini image models document three.
    const id = familyIdOf(model)
    return isNanoBanana3(model)
      || /^(?:(?:google-)?gemini-)?nano-?banana-?2(?:\.\d+)?(?:[-_.]|$)/.test(id)
      || /^gemini-3(?:\.\d+)?-(?:pro|flash)(?:-lite)?-image(?:[-_.]|$)/.test(id) ? 14 : 3
  }
  if (usesJsonGenerationEdits(channel)) return 1 // #117 defines one string-valued image, not an array.
  if (channel.preset === 'cloudflare-workers-ai') return 1
  const { family } = describeModel(model)
  if (family === 'nanobanana') return isNanoBanana3(model) ? 14 : 1
  if (['grok', 'dall-e', 'cloudflare'].includes(family)) return 1
  if (!channel.apiUrlFull) {
    const url = channel.apiUrl ?? ''
    let modelScope = false
    try { modelScope = new URL(url).hostname.toLowerCase() === 'api-inference.modelscope.cn' } catch { /* ordinary base URL */ }
    const dashscope = channel.preset === 'aliyun-dashscope-qwen' || /^https?:\/\/dashscope(?:-intl)?\.aliyuncs\.com(?:[:/]|$)/i.test(url)
    const minimax = channel.preset === 'minimax-official' || /^https?:\/\/api\.minimax(?:\.io|i\.com)(?:[:/]|$)/i.test(url)
    if (family === 'qwen' && !modelScope && (!model.includes('/') || dashscope)) return 1
    if (family === 'minimax' && (!model.includes('/') || /^minimax\//i.test(model) || minimax)) return 1
  }
  return EDIT_REFERENCE_LIMIT
}
