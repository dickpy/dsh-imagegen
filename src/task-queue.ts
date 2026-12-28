/** In-memory, host-resident image generation queue. */

import { randomUUID } from 'node:crypto'
import { readHistoryTask } from './history-store.ts'
import type { GenerateRequest, GenerateResult, GenerationTask, GenerationTaskSummary } from './protocol.ts'

export type GenerationTaskListener = (task: GenerationTask) => void

/** Terminal task identities retained, including tasks backed by history. */
export const RETAINED_TERMINAL_TASKS = 50

/** Decoded byte budget for terminal inputs (including masks) and results. */
export const MAX_TERMINAL_RESULT_BYTES = 64 * 1024 * 1024

function imageBytes(url: string | undefined): number {
  if (!url) return 0
  return Buffer.byteLength(url.slice(url.indexOf(',') + 1), 'base64')
}

function retainedBytes({ request, result }: GenerationTask): number {
  let bytes = imageBytes(request.image) + imageBytes(request.mask)
  for (const ref of request.images ?? []) bytes += imageBytes(ref)
  for (const image of result?.images ?? []) bytes += Buffer.byteLength(image.b64, 'base64')
  return bytes
}

interface SavedTask {
  historyId: string
  imageCount: number
  refCount: number
  partialError?: string
}

/** Read the live status at call time: cancel() mutates the task object after
 *  runTask started, which TypeScript's local narrowing cannot see. */
function isCancelled(task: GenerationTask): boolean {
  return task.status === 'cancelled'
}

export class GenerationTaskQueue {
  private readonly tasks: GenerationTask[] = []
  private readonly saved = new WeakMap<GenerationTask, SavedTask>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly listeners = new Set<GenerationTaskListener>()
  private running = 0
  // Plain fields assigned in the constructor body: parameter properties are
  // not expressible under Node's strip-only TS mode, which the unit tests use.
  private readonly run: (request: GenerateRequest, signal: AbortSignal) => Promise<GenerateResult>
  private readonly concurrency: number
  private readonly maxTerminalResultBytes: number

  constructor(
    run: (request: GenerateRequest, signal: AbortSignal) => Promise<GenerateResult>,
    concurrency = 1,
    maxTerminalResultBytes = MAX_TERMINAL_RESULT_BYTES,
  ) {
    this.run = run
    this.concurrency = concurrency
    this.maxTerminalResultBytes = Math.max(0, maxTerminalResultBytes)
  }

  list(): GenerationTask[] {
    return this.tasks.map(task => this.snapshot(task))
  }

  /**
   * Bounded poll payload: active tasks plus the newest terminal summaries.
   * Image data and completed results are intentionally omitted.
   */
  summaries(terminalLimit = 100): GenerationTaskSummary[] {
    const limit = Math.max(0, Math.floor(terminalLimit))
    const active = this.tasks.filter(task => task.status === 'queued' || task.status === 'running')
    const terminal = this.tasks.filter(task => task.status !== 'queued' && task.status !== 'running').slice(0, limit)
    const selected = new Set([...active, ...terminal].map(task => task.id))
    return this.tasks.filter(task => selected.has(task.id)).map(task => this.summary(task))
  }

  get(id: string): GenerationTask | undefined {
    const task = this.tasks.find(item => item.id === id)
    return task === undefined ? undefined : this.snapshot(task)
  }

  /** Hydrate on demand without putting evicted bytes back in the queue. */
  async getFull(id: string): Promise<GenerationTask | undefined> {
    const task = this.tasks.find(item => item.id === id)
    if (task === undefined) return undefined
    const saved = this.saved.get(task)
    if (task.result !== undefined || saved === undefined) return this.snapshot(task)
    const restored = await readHistoryTask(saved.historyId)
    const index = this.tasks.indexOf(task)
    if (index < 0) return undefined
    if (restored === undefined || restored.images.length !== saved.imageCount || restored.refs.length !== saved.refCount) {
      // Stop advertising an unavailable result, and never retry an incomplete edit.
      this.tasks.splice(index, 1)
      return undefined
    }
    const full = this.snapshot(task)
    const [first, ...others] = restored.refs
    if (first !== undefined) full.request.image = first
    if (others.length > 0) full.request.images = others
    full.result = { images: restored.images, ...saved.partialError === undefined ? {} : { partialError: saved.partialError } }
    return full
  }

  /** Explicit history deletion also invalidates hot results and pending reads. */
  forgetHistory(ids?: readonly string[]): void {
    const targets = ids === undefined ? undefined : new Set(ids)
    for (let index = this.tasks.length - 1; index >= 0; index--) {
      const saved = this.saved.get(this.tasks[index]!)
      if (saved && (!targets || targets.has(saved.historyId))) this.tasks.splice(index, 1)
    }
  }

  /** Observe queue state changes. Listener failures never disrupt generation. */
  subscribe(listener: GenerationTaskListener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  submit(request: GenerateRequest): GenerationTask {
    const task: GenerationTask = { id: randomUUID(), request: { ...request }, status: 'queued', createdAt: Date.now() }
    this.tasks.unshift(task)
    this.publish(task)
    this.drain()
    return this.snapshot(task)
  }

  cancel(id: string): GenerationTask | undefined {
    const task = this.tasks.find(item => item.id === id)
    if (task === undefined || task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') return task
    task.status = 'cancelled'
    task.finishedAt = Date.now()
    this.controllers.get(id)?.abort()
    this.publish(task)
    this.pruneTerminal()
    this.drain()
    return this.snapshot(task)
  }

  retry(id: string): GenerationTask | undefined {
    const previous = this.tasks.find(item => item.id === id)
    if (previous === undefined || (this.saved.has(previous) && previous.result === undefined)) return undefined
    return this.submit(previous.request)
  }

  async retryFull(id: string): Promise<GenerationTask | undefined> {
    const previous = await this.getFull(id)
    return previous === undefined ? undefined : this.submit(previous.request)
  }

  /** Start queued tasks while capacity remains. Plain submissions and
   * comparison batches alike run in parallel up to the host-wide limit, so one
   * slow upstream can no longer hold back unrelated generations. */
  private drain(): void {
    while (this.running < Math.max(1, this.concurrency)) {
      // The UI lists newest first; the worker must start the oldest waiter.
      const task = this.tasks.findLast(item => item.status === 'queued')
      if (task === undefined) return
      this.running += 1
      void this.runTask(task).finally(() => {
        this.running -= 1
        this.drain()
      })
    }
  }

  private async runTask(task: GenerationTask): Promise<void> {
    task.status = 'running'
    task.startedAt = Date.now()
    this.publish(task)
    const controller = new AbortController()
    this.controllers.set(task.id, controller)
    try {
      const result = await this.run(task.request, controller.signal)
      if (!isCancelled(task)) {
        task.status = 'completed'
        // Direct generations return a history snapshot, but the queue must not
        // retain one copy of the whole index for every completed task.
        const { history, ...payload } = result
        task.result = payload
        const historyId = result.images[0]?.historyId
        const row = historyId === undefined ? undefined : history?.find(entry => entry.id === historyId)
        const refCount = (task.request.image ? 1 : 0) + (task.request.images?.length ?? 0)
        if (row && !result.historyError && row.images.length === result.images.length && (row.refs?.length ?? 0) === refCount) {
          this.saved.set(task, { historyId: row.id, imageCount: result.images.length, refCount, partialError: result.partialError })
        }
        task.finishedAt = Date.now()
        this.publish(task)
        this.pruneTerminal()
      }
    } catch (error) {
      if (!isCancelled(task)) {
        task.status = 'failed'
        task.error = error instanceof Error ? error.message : String(error)
        task.finishedAt = Date.now()
        this.publish(task)
        this.pruneTerminal()
      }
    } finally {
      this.controllers.delete(task.id)
    }
  }

  /**
   * Drop terminal tasks beyond the retention window, keeping the most
   * recently finished ones. Active tasks are never touched; a dropped id
   * simply stops appearing in summaries and answers `undefined` from `get`,
   * which the panel already treats the same way as a task pushed out of the
   * bounded poll feed.
   */
  private pruneTerminal(): void {
    const terminal: number[] = []
    for (let index = 0; index < this.tasks.length; index++) {
      const task = this.tasks[index]!
      if (task.status !== 'queued' && task.status !== 'running') terminal.push(index)
    }
    if (terminal.length === 0) return
    // Oldest finished first. The tasks array is newest-submission-first, so
    // the reversed index run breaks full timestamp ties toward dropping the
    // oldest submissions (never the task that just finished on screen).
    const finishedAtOf = (index: number): number => {
      const task = this.tasks[index]!
      return task.finishedAt ?? task.createdAt
    }
    const ordered = terminal.reverse().sort((a, b) =>
      (finishedAtOf(a) - finishedAtOf(b)) || (this.tasks[a]!.createdAt - this.tasks[b]!.createdAt))
    const drop = new Set(ordered.length > RETAINED_TERMINAL_TASKS
      ? ordered.slice(0, ordered.length - RETAINED_TERMINAL_TASKS)
      : [])
    let bytes = ordered.reduce((total, index) => total + (drop.has(index) ? 0 : retainedBytes(this.tasks[index]!)), 0)
    for (const index of ordered) {
      if (bytes <= this.maxTerminalResultBytes) break
      if (drop.has(index)) continue
      const task = this.tasks[index]!
      // Preserve the only copy of a newest unsaved/failed task, even if huge.
      // Persisted results can always be fetched through getFull instead.
      if (index === ordered.at(-1) && !this.saved.has(task)) break
      const size = retainedBytes(task)
      if (size === 0) continue
      bytes -= size
      if (this.saved.has(task)) {
        // The runner or another observer may still own the submitted object.
        const { image: _image, images: _images, ...metadata } = task.request
        task.request = metadata
        delete task.result
        // History has no mask file. Never silently retry an unmasked edit.
        bytes += imageBytes(task.request.mask)
      } else drop.add(index)
    }
    // Only if the remaining masks themselves exhaust the budget do we need
    // to drop masked tasks. Leave smaller, rehydratable tasks intact.
    for (const index of ordered) {
      if (bytes <= this.maxTerminalResultBytes || index === ordered.at(-1)) break
      const mask = this.tasks[index]!.request.mask
      if (!mask || drop.has(index)) continue
      bytes -= imageBytes(mask)
      drop.add(index)
    }
    for (let index = this.tasks.length - 1; index >= 0; index--) {
      if (drop.has(index)) this.tasks.splice(index, 1)
    }
  }

  private publish(task: GenerationTask): void {
    const snapshot = this.snapshot(task)
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch {
        // Observers must not be able to interrupt the queue pump.
      }
    }
  }

  private summary(task: GenerationTask): GenerationTaskSummary {
    const request = { ...task.request }
    delete request.image
    delete request.images
    delete request.mask
    // Reference names grow exponentially on legacy entries; the poll feed is
    // a status channel, not a display-name channel.
    delete request.refName
    return {
      id: task.id,
      request,
      status: task.status,
      createdAt: task.createdAt,
      ...task.startedAt === undefined ? {} : { startedAt: task.startedAt },
      ...task.finishedAt === undefined ? {} : { finishedAt: task.finishedAt },
      ...task.error === undefined ? {} : { error: task.error },
      resultAvailable: task.result !== undefined || this.saved.has(task),
    }
  }

  private snapshot(task: GenerationTask): GenerationTask {
    return {
      ...task,
      request: { ...task.request },
      ...task.result === undefined ? {} : { result: task.result },
    }
  }
}
