/**
 * Shared host-side generation runtime. Both the browser routes and Agent tools
 * submit to this one queue so persisted history and cancellation semantics stay
 * identical regardless of where a request originated.
 *
 * Requests carry a channel id (host-filled by the route/tool resolution); the
 * runtime picks that channel's upstream credentials, otherwise the default
 * channel, and records a channel snapshot on the history entry so usage
 * counters and filters survive channel deletion.
 */

import { randomUUID } from 'node:crypto'
import { fanOutResult, generateImage, ImageGenError, validateEditReferences, type UpstreamConfig } from './engine.ts'
import { detectImageMime } from './image-format.ts'
import { SUBSCRIPTION_EDIT_REFERENCE_LIMIT } from './edit-reference-policy.ts'
import { imageDimensions } from './image-dimensions.ts'
import { vendorOf, type SubscriptionManager, type SubscriptionReferenceImage } from './subscription/manager.ts'
import { appendHistory } from './history-store.ts'
import { GenerationTaskQueue } from './task-queue.ts'
import type { ChannelConfig, GenerateRequest, GenerateResult, HistoryEntry, HistoryEntryInput, SubscriptionProvider } from './protocol.ts'

/** A channel with its resolved API key (the settings doc holds the key
 *  separately so redacted reads never expose it). */
export interface RuntimeChannel extends ChannelConfig {
  apiKey: string
}

/** The resolved channels view the runtime picks upstream credentials from. */
export interface ChannelsView {
  channels: RuntimeChannel[]
  defaultChannelId: string
  /** Budget for downloading one result image, in milliseconds (user setting). */
  downloadTimeoutMs?: number
}

export interface HistorySink {
  append(entry: HistoryEntryInput): Promise<HistoryEntry[]>
}

export class ImageGenerationRuntime {
  readonly queue: GenerationTaskQueue

  constructor(
    private readonly resolve: () => ChannelsView,
    private readonly history: HistorySink = { append: appendHistory },
    private readonly subscriptions?: SubscriptionManager,
  ) {
    // Every task runs in parallel up to this small host-wide limit; a
    // four-model comparison fits within it in a single wave.
    this.queue = new GenerationTaskQueue((request, signal) => this.run(request, signal), 4)
  }

  async run(request: GenerateRequest, signal?: AbortSignal): Promise<GenerateResult> {
    const view = this.resolve()
    // Queued tasks and retries carry a resolved snapshot. Never migrate them
    // to another provider or model when the settings change before execution.
    const channel = request.channelId
      ? view.channels.find(candidate => candidate.id === request.channelId)
      : view.channels.find(candidate => candidate.id === view.defaultChannelId) ?? view.channels[0]
    if (channel === undefined) {
      if (request.channelId) throw new ImageGenError('原生图渠道已不存在，请重新选择渠道和模型', 'channel-not-found')
      throw new ImageGenError('尚未配置任何渠道：请先打开「设置 → 生图配置」添加渠道并填写 API 地址与密钥', 'no-channels')
    }
    const mapping = channel.models.find(model => model.alias === request.model.trim())
    // Legacy callers may pass only a raw model and an empty channel catalog.
    // A host-resolved alias always has an upstream snapshot, even if alias=id.
    if (request.channelId && (request.upstream !== undefined || channel.models.length > 0)
      && (!mapping || (request.upstream !== undefined && request.upstream !== mapping.id))) {
      throw new ImageGenError(`渠道「${channel.name}」的模型映射已变更，请重新选择模型`, 'model-mapping-changed')
    }
    if (mapping !== undefined && request.upstream === undefined) request = { ...request, upstream: mapping.id }
    const started = performance.now()
    const createdAt = Date.now()
    const generated = channel.auth === 'subscription' && channel.subscription !== undefined
      ? await this.generateSubscription(channel.subscription, request, signal)
      : await generateImage({ apiUrl: channel.apiUrl, apiKey: channel.apiKey, apiUrlFull: channel.apiUrlFull, editViaGenerations: channel.editViaGenerations, protocol: channel.protocol, preset: channel.preset, channelName: channel.name, extraBody: channel.extraBody, ...channel.watermark === false ? { watermark: false } : {}, ...channel.promptExtend === false ? { promptExtend: false } : {}, ...view.downloadTimeoutMs === undefined ? {} : { downloadTimeoutMs: view.downloadTimeoutMs } } satisfies UpstreamConfig, request, { signal })
    const durationMs = Math.max(0, Math.round(performance.now() - started))
    const result: GenerateResult = {
      ...generated,
      images: generated.images.map(image => ({ ...image, durationMs, ...imageDimensions(Buffer.from(image.b64, 'base64')), model: request.model, channelId: channel.id, channel: channel.name, upstream: request.upstream ?? request.model })),
    }
    const historyId = randomUUID()
    result.images = result.images.map((image, index) => ({ ...image, historyId, historyImageIndex: index }))
    try {
      const history = await this.history.append({
        id: historyId,
        createdAt,
        mode: request.mode,
        model: request.model,
        prompt: request.prompt,
        size: request.size,
        quality: request.quality,
        detail: request.detail,
        n: request.n,
        images: result.images,
        ...(request.mode === 'edit' ? {
          parentId: request.parentId,
          parentImageIndex: request.parentImageIndex,
          refs: [request.image, ...(request.images ?? [])].flatMap(url => {
            const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/u.exec(url ?? '')
            return match ? [{ mime: match[1]!, b64: match[2]! }] : []
          }),
        } : {}),
        ...request.categoryId === undefined ? {} : { categoryId: request.categoryId },
        ...request.refName === undefined ? {} : { refName: request.refName },
        channelId: channel.id,
        channel: channel.name,
        ...request.comparisonId === undefined ? {} : { comparisonId: request.comparisonId },
        ...request.comparisonModels === undefined ? {} : { comparisonModels: request.comparisonModels },
        ...request.workflow === undefined ? {} : { workflow: request.workflow },
        ...request.projectId === undefined ? {} : { projectId: request.projectId },
        ...request.projectName === undefined ? {} : { projectName: request.projectName },
        ...request.slotKey === undefined ? {} : { slotKey: request.slotKey },
        ...request.slotLabel === undefined ? {} : { slotLabel: request.slotLabel },
        ...request.canvas === undefined ? {} : { canvas: request.canvas },
      })
      return { ...result, history }
    } catch (error) {
      return { ...result, historyError: error instanceof Error ? error.message : String(error) }
    }
  }

  /** Generate images through one logged-in subscription account. */
  private async generateSubscription(provider: SubscriptionProvider, request: GenerateRequest, signal?: AbortSignal): Promise<GenerateResult> {
    if (request.mask !== undefined) throw new ImageGenError('订阅渠道暂不支持原生遮罩，请选择支持 images/edits 遮罩的 API 渠道', 'mask-unsupported')
    const subscriptions = this.subscriptions
    if (subscriptions === undefined) {
      throw new ImageGenError('当前部署未挂载 DSH Credentials，订阅账号不可用', 'subscription-unavailable')
    }
    if (request.mode === 'edit') validateEditReferences(request, SUBSCRIPTION_EDIT_REFERENCE_LIMIT)
    const references = request.mode === 'edit' ? subscriptionReferences(request) : []
    const count = Math.max(1, Math.min(4, Math.trunc(request.n) || 1))
    const settled = await Promise.allSettled(Array.from({ length: count }, async () => {
      const batch = await subscriptions.generate({
        vendor: vendorOf(provider),
        prompt: request.prompt,
        size: request.size,
        quality: request.quality,
        ...(references.length > 0 ? { referenceImages: references } : {}),
        ...(signal === undefined ? {} : { signal }),
      })
      // Validate each response inside its own promise so a malformed batch
      // cannot discard successful siblings before history is saved.
      const images = batch.flatMap(row => {
        const mime = detectImageMime(Buffer.from(row.b64_json, 'base64'))
        return mime === undefined ? [] : [{ b64: row.b64_json, mime, ...row.revisedPrompt === undefined ? {} : { revisedPrompt: row.revisedPrompt } }]
      })
      if (images.length === 0) throw new ImageGenError('订阅图像返回了无法识别的图片格式', 'subscription-invalid-image')
      return images
    }))
    return fanOutResult(settled, count)
  }
}

/** Decode the request's data-URL references into subscription wire images. */
function subscriptionReferences(request: GenerateRequest): SubscriptionReferenceImage[] {
  const references = [request.image, ...(request.images ?? [])]
    .filter((value): value is string => typeof value === 'string' && value !== '')
  return references.map(value => {
      const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,(.*)$/su.exec(value)
      if (match === null || match[1] === undefined || match[2] === undefined) {
        throw new ImageGenError('订阅图生图收到无法解码的参考图片', 'subscription-invalid-reference')
      }
      return { data: Buffer.from(match[2], 'base64'), mediaType: match[1] }
    })
}
