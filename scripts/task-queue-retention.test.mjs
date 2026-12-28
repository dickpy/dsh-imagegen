import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { GenerationTaskQueue, RETAINED_TERMINAL_TASKS } from '../src/task-queue.ts'
import { waitForAgentImageTask } from '../src/agent-image-tools.ts'
import { appendHistory, listHistory, removeHistory } from '../src/history-store.ts'
import { setImageDataRoot } from '../src/image-storage-path.ts'
import { sanitizeRefName } from '../src/ref-name.ts'

const ok = { images: [{ b64: 'x', mime: 'image/png' }] }
const requestOf = prompt => ({ mode: 'text', model: 'm', prompt, size: '', quality: '', detail: '', n: 1 })

/** Poll until the predicate holds or the budget runs out. */
async function waitFor(predicate, budgetMs = 5000) {
  const deadline = Date.now() + budgetMs
  for (;;) {
    if (predicate()) return
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('workers start the oldest pending task first while the list remains newest first', async () => {
  const started = []
  const queue = new GenerationTaskQueue(async request => { started.push(request.prompt); return ok }, 4)
  const tasks = Array.from('ABCDEFG', name => queue.submit(requestOf(name)))
  queue.cancel(tasks[5].id)
  assert.equal(queue.summaries().map(task => task.request.prompt).join(''), 'GFEDCBA')
  await waitFor(() => queue.get(tasks[6].id).status === 'completed')
  assert.equal(started.join(''), 'ABCDEG')
})

test('terminal tasks beyond the retention window are dropped from the queue', async () => {
  const queue = new GenerationTaskQueue(async () => ok, 4)
  // Concurrent tasks may finish out of order; retention follows finish time.
  const finishedAt = new Map()
  queue.subscribe(task => { if (task.status === 'completed') finishedAt.set(task.id, task.finishedAt) })
  const total = RETAINED_TERMINAL_TASKS + 10
  const ids = []
  for (let index = 0; index < total; index++) {
    ids.push(queue.submit(requestOf(String(index))).id)
  }
  await waitFor(() => queue.list().every(task => task.status === 'completed'))
  const listed = queue.list()
  assert.equal(listed.length, RETAINED_TERMINAL_TASKS)
  const retainedIds = ids.filter(id => queue.get(id) !== undefined)
  const droppedIds = ids.filter(id => queue.get(id) === undefined)
  assert.equal(retainedIds.length, RETAINED_TERMINAL_TASKS)
  assert.equal(droppedIds.length, total - RETAINED_TERMINAL_TASKS)
  const oldestRetained = Math.min(...retainedIds.map(id => finishedAt.get(id)))
  const newestDropped = Math.max(...droppedIds.map(id => finishedAt.get(id)))
  assert.ok(oldestRetained >= newestDropped, 'every dropped task finished before every retained one')
  const completed = queue.summaries().filter(task => task.status === 'completed')
  assert.equal(completed.length, RETAINED_TERMINAL_TASKS)
})

test('active tasks survive pruning while terminal tasks overflow the window', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const queue = new GenerationTaskQueue(async request => {
    // Only the 'gated' task waits; the rest finish immediately.
    if (request.prompt === 'gated') await gate
    return ok
  }, 2)
  const gated = queue.submit(requestOf('gated'))
  for (let index = 0; index < RETAINED_TERMINAL_TASKS; index++) {
    queue.submit(requestOf(String(index)))
  }
  await waitFor(() => queue.list().filter(task => task.status === 'completed').length === RETAINED_TERMINAL_TASKS)
  assert.equal(queue.get(gated.id)?.status, 'running', 'the active task is never pruned')
  assert.ok(queue.summaries().some(task => task.id === gated.id), 'the poll feed still surfaces the active task')

  release()
  await waitFor(() => queue.get(gated.id)?.status === 'completed')
  assert.notEqual(queue.get(gated.id), undefined, 'the newest terminal task is retained after it finishes')
  assert.equal(queue.list().filter(task => task.status === 'completed').length, RETAINED_TERMINAL_TASKS)
})

test('a dropped terminal task can no longer be retried by id', async () => {
  const queue = new GenerationTaskQueue(async () => ok, 4)
  const total = RETAINED_TERMINAL_TASKS + 1
  const ids = []
  for (let index = 0; index < total; index++) {
    ids.push(queue.submit(requestOf(String(index))).id)
  }
  await waitFor(() => queue.list().every(task => task.status === 'completed'))
  assert.equal(queue.retry(ids[0]), undefined, 'the oldest task is gone')
  assert.notEqual(queue.retry(ids[total - 1]), undefined, 'the newest task still retries')
  await waitFor(() => queue.list().filter(task => task.status === 'completed').length === RETAINED_TERMINAL_TASKS)
})

test('terminal results are evicted by decoded byte budget and summaries drop refName', async () => {
  // 24 KiB of decoded bytes per result and a 60 KiB budget: at most two
  // terminal results can stay resident even though the count cap is 50.
  const big = { images: [{ b64: 'x'.repeat(32 * 1024), mime: 'image/png' }] }
  // Concurrency 1 makes completion order deterministic: newest submission is
  // always the newest finished result.
  const queue = new GenerationTaskQueue(async () => big, 1, 60 * 1024)
  const ids = []
  for (let index = 0; index < 6; index++) {
    ids.push(queue.submit({ ...requestOf(String(index)), refName: `${'a.png、'.repeat(500)}${index}` }).id)
  }
  await waitFor(() => queue.list().every(task => task.status === 'completed'))
  const listed = queue.list()
  assert.equal(listed.length, 2, 'byte budget caps retained results below the count window')
  const retained = ids.filter(id => queue.get(id) !== undefined)
  assert.equal(retained.length, 2)
  assert.deepEqual(new Set(retained), new Set(ids.slice(-2)), 'the newest results are kept')
  assert.equal(queue.summaries().every(summary => summary.request.refName === undefined), true)
  assert.equal(sanitizeRefName('a.png、a.png、b.png'), 'a.png、b.png')
})

test('one oversized batch remains retrievable until a newer result replaces it', async () => {
  const queue = new GenerationTaskQueue(async () => ({ images: [{ b64: 'YWJj', mime: 'image/png' }] }), 1, 2)
  for (const name of ['first', 'second']) {
    const { id } = queue.submit(requestOf(name))
    await waitFor(() => queue.get(id)?.status === 'completed')
    assert.equal(queue.get(id).result.images[0].b64, 'YWJj')
    assert.equal(queue.list().length, 1)
  }
})

test('the terminal budget counts primary, secondary and mask bytes even after failure', async () => {
  const ref = 'data:image/png;base64,YWJj'
  // Three 3-byte inputs. Omitting any one would let both tasks fit.
  const queue = new GenerationTaskQueue(async () => { throw new Error('fake') }, 1, 15)
  const request = { ...requestOf('edit'), mode: 'edit', image: ref, images: [ref], mask: ref }
  const first = queue.submit(request)
  const second = queue.submit(request)
  await waitFor(() => queue.get(second.id)?.status === 'failed')
  assert.equal(queue.get(first.id), undefined)
  assert.equal(queue.get(second.id).request.mask, ref)
})

test('on-demand recovery preserves edit inputs, mask, result lineage and partial errors without resubmitting', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'imagegen-task-'))
  setImageDataRoot(root)
  t.after(async () => { setImageDataRoot(undefined); await rm(root, { recursive: true, force: true }) })
  const inputs = []
  const queue = new GenerationTaskQueue(async request => {
    if (request.prompt === 'next') return { images: [{ b64: 'YWJj', mime: 'image/png' }] }
    inputs.push(request)
    const id = `saved-${inputs.length}`
    const images = [{ historyId: id, historyImageIndex: 0, b64: 'YWJj', mime: 'image/png', durationMs: 123, revisedPrompt: 'ok', width: 1, height: 2 }]
    const refs = [request.image, ...request.images].map(url => ({ mime: 'image/png', b64: url.split(',')[1] }))
    const history = await appendHistory({ ...request, id, createdAt: 1, images, refs })
    return { images, history, partialError: 'one missing' }
  }, 1, 12)
  const edit = { ...requestOf('change'), mode: 'edit', image: 'data:image/png;base64,YWJj', images: ['data:image/png;base64,ZGVm'], mask: 'data:image/png;base64,Z2hp', n: 2 }
  const first = queue.submit(edit)
  await waitFor(() => queue.get(first.id)?.status === 'completed')
  const hot = queue.get(first.id)
  assert.equal(hot.result.history, undefined, 'queue does not pin a full index per result')
  const second = queue.submit(requestOf('next'))
  await waitFor(() => queue.get(second.id)?.status === 'completed')
  assert.equal(queue.get(first.id).result, undefined)
  assert.equal(queue.get(first.id).request.image, undefined)
  assert.equal(queue.get(first.id).request.images, undefined)
  assert.deepEqual(inputs[0], edit, 'eviction does not mutate the request already passed to the runner')
  assert.equal(queue.summaries().find(task => task.id === first.id).resultAvailable, true)
  assert.equal(queue.retry(first.id), undefined, 'never retry a stripped request')
  assert.deepEqual(await queue.getFull(first.id), hot)
  assert.deepEqual(await waitForAgentImageTask({ queue }, first.id), hot, 'Agent waits see a full result after eviction')
  assert.equal(queue.get(first.id).result, undefined, 'hydration does not repopulate the cache')
  assert.equal(inputs.length, 1)
  const retry = await queue.retryFull(first.id)
  await waitFor(() => queue.get(retry.id)?.status === 'completed')
  assert.deepEqual(inputs[1], edit)
  await removeHistory('saved-1')
  assert.equal(await queue.retryFull(first.id), undefined)
  assert.equal(inputs.length, 2, 'deleted history must not regenerate')
  assert.equal(queue.summaries().some(task => task.id === first.id), false)
  assert.equal((await listHistory()).length, 1)
  queue.forgetHistory(['saved-2'])
  assert.equal(await queue.getFull(retry.id), undefined, 'explicit deletion invalidates task lookups')
})

test('a single oversized saved batch is readable but does not keep image bytes resident', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'imagegen-task-'))
  setImageDataRoot(root)
  t.after(async () => { setImageDataRoot(undefined); await rm(root, { recursive: true, force: true }) })
  const images = [{ b64: 'YWJj', mime: 'image/png', historyId: 'big', historyImageIndex: 0 }]
  const queue = new GenerationTaskQueue(async request => ({
    images, history: await appendHistory({ ...request, id: 'big', createdAt: 1, images }),
  }), 1, 2)
  const { id } = queue.submit(requestOf('big'))
  await waitFor(() => queue.get(id)?.status === 'completed')
  assert.equal(queue.get(id).result, undefined)
  assert.equal(queue.summaries()[0].resultAvailable, true)
  assert.deepEqual((await queue.getFull(id)).result.images, images)
  queue.forgetHistory()
  assert.equal(await queue.getFull(id), undefined)
})
