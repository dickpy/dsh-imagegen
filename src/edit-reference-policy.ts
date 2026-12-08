import { describeModel } from './model-catalog.ts'
import { resolveChannelProtocol, type ChannelConfig } from './protocol.ts'

export const EDIT_REFERENCE_LIMIT = 10
export const EDIT_REFERENCE_MAX_BYTES = 10 * 1024 * 1024
// Base64 expansion of 16 MiB leaves room in the host's 24 MiB JSON envelope.
export const EDIT_REFERENCE_TOTAL_BYTES = 16 * 1024 * 1024
export const SUBSCRIPTION_EDIT_REFERENCE_LIMIT = 5

type EditChannel = Partial<Pick<ChannelConfig, 'apiUrl' | 'apiUrlFull' | 'protocol' | 'auth' | 'preset' | 'editViaGenerations'>>

/** Only API-key Images channels can opt into the single-image JSON protocol. */
export function usesJsonGenerationEdits(channel: EditChannel = {}): boolean {
  return channel.editViaGenerations === true && channel.auth !== 'subscription'
    && resolveChannelProtocol(channel.apiUrl ?? '', channel.protocol) === 'images'
}

export function channelModelSupportsEdit(model: string, channel: EditChannel = {}): boolean {
  return usesJsonGenerationEdits(channel) || describeModel(model).supportsEdit
}

/** Adapter limits, not a promise that every compatible upstream accepts ten. */
export function upstreamEditReferenceLimit(model: string, channel: EditChannel = {}): number {
  if (channel.auth === 'subscription') return SUBSCRIPTION_EDIT_REFERENCE_LIMIT
  if (resolveChannelProtocol(channel.apiUrl ?? '', channel.protocol) === 'chat-completions') return EDIT_REFERENCE_LIMIT
  if (usesJsonGenerationEdits(channel)) return 1 // #117 defines one string-valued image, not an array.
  const { family } = describeModel(model)
  if (channel.preset === 'cloudflare-workers-ai' || ['grok', 'nanobanana', 'dall-e', 'cloudflare'].includes(family)) return 1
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
