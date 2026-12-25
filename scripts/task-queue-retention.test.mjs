import assert from 'node:assert/strict'
import test from 'node:test'
import { GenerationTaskQueue, RETAINED_TERMINAL_TASKS } from '../src/task-queue.ts'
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

test('terminal tasks beyond the retention window are dropped from the queue', async () => {
  const queue = new GenerationTaskQueue(async () => ok, 4)
  // The drain is LIFO (newest submission first), so "last submitted" is not
  // "last finished". Record actual completion times and assert the contract:
  // the retained window is the newest by finish time.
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
