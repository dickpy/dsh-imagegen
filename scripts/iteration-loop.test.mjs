import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { appendHistory, listHistory, readHistoryImage, readHistoryThumb, saveHistoryThumb, removeHistory, removeHistoryMany, clearHistory } from '../src/history-store.ts'
import { refNameForIndex, sanitizeRefName, splitRefNames, REF_NAME_MAX_CHARS } from '../src/ref-name.ts'
import { setImageDataRoot } from '../src/image-storage-path.ts'
import { registerEditImageCommand, latestSessionImage } from '../src/edit-image-command.ts'
import { submitAgentImageEdit } from '../src/agent-image-tools.ts'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='
const image = { b64: png, mime: 'image/png' }
const entry = { id: 'root', createdAt: 1, mode: 'text', model: 'gpt-image-2', prompt: 'one', size: '1:1', quality: '1k', detail: '', n: 1, images: [image, image] }
const ref = id => ({ attachmentId: id, mediaType: 'image/png', bytes: 70, width: 1, height: 1 })
const channel = { id: 'one', name: 'One', apiUrl: 'https://example.test/v1', apiKey: 'test', models: [{ alias: 'text only', id: 'glm-image' }, { alias: 'editable', id: 'gpt-image-2' }] }
const config = () => ({ enabled: true, allowAgentImageGeneration: true, channels: [channel], defaultChannelId: 'one', defaultModel: 'text only' })
function runtime() {
  const requests = []
  let task
  return { requests, queue: {
    submit(request) { requests.push(request); task = { id: 'task', request, status: 'completed', result: { images: [image] } }; return task },
    getFull: async id => task.id === id ? task : undefined, subscribe: () => () => {}, cancel() {},
  } }
}

test('history persists lazy references, exact parent image and a shared branch root; deletion cleans references', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-iteration-'))
  setImageDataRoot(root)
  try {
    await appendHistory(entry)
    await appendHistory({ ...entry, id: 'second', mode: 'edit', parentId: 'root', parentImageIndex: 1, refs: Array.from({ length: 14 }, () => image) })
    await appendHistory({ ...entry, id: 'third', mode: 'edit', parentId: 'second', refs: [image] })
    await appendHistory({ ...entry, id: 'branch', mode: 'edit', parentId: 'second', refs: [image] })
    const entries = await listHistory()
    assert.equal(entries[0].threadId, 'root')
    assert.equal(entries[1].threadId, 'root')
    assert.equal(entries[2].parentImageIndex, 1)
    assert.equal(entries[2].refs.length, 14)
    assert.ok(!JSON.stringify(entries).includes(png), 'lists carry no bytes')
    const file = entries[2].refs[13].url.split('/history/image/')[1]
    assert.equal((await readHistoryImage(file)).data.toString('base64'), png)
    const index = JSON.parse(await readFile(path.join(root, 'index.json'), 'utf8'))
    assert.ok(!JSON.stringify(index).includes(png), 'index stores filenames only')
    assert.equal((await readHistoryImage('../index.json')), undefined)
    await removeHistory('second')
    assert.equal(await readHistoryImage(file), undefined)
    assert.equal((await listHistory())[0].threadId, 'root', 'deleting an ancestor keeps recorded provenance')
    await clearHistory()
    assert.deepEqual(await listHistory(), [])
  } finally { setImageDataRoot(undefined); await rm(root, { recursive: true, force: true }) }
})

test('invalid parent image indices do not create false lineage and legacy records still load', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-iteration-'))
  setImageDataRoot(root)
  try {
    await appendHistory(entry)
    await appendHistory({ ...entry, id: 'bad', mode: 'edit', parentId: 'root', parentImageIndex: 99 })
    assert.equal((await listHistory())[0].parentId, undefined)
    assert.equal((await listHistory())[1].id, 'root')
  } finally { setImageDataRoot(undefined); await rm(root, { recursive: true, force: true }) }
})

test('concurrent history writes retain entries and image files beyond the former 50-entry limit', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-history-retention-'))
  setImageDataRoot(root)
  try {
    await appendHistory({ ...entry, mode: 'edit', refs: [image] })
    await Promise.all(Array.from({ length: 55 }, (_, index) =>
      appendHistory({ ...entry, id: `new-${index}`, createdAt: index + 2, images: [image] })))
    const entries = await listHistory()
    assert.equal(entries.length, 56)
    assert.equal(entries.at(-1).id, 'root')
    assert.equal((await readHistoryImage('root-0.png')).data.toString('base64'), png)
    assert.equal((await readHistoryImage('refs/root-ref-0.png')).data.toString('base64'), png)
    await appendHistory({ ...entry, id: 'new-0' })
    assert.equal((await listHistory()).length, 56, 'retrying the same entry is idempotent')
    await removeHistory('root')
    assert.equal(await readHistoryImage('root-0.png'), undefined)
    assert.equal(await readHistoryImage('refs/root-ref-0.png'), undefined)
    assert.equal((await listHistory()).length, 55)
  } finally { setImageDataRoot(undefined); await rm(root, { recursive: true, force: true }) }
})

test('batch removal deletes several history entries and their files in one write', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-history-batch-'))
  setImageDataRoot(root)
  try {
    await appendHistory({ ...entry, id: 'batch-a', mode: 'edit', refs: [image] })
    await appendHistory({ ...entry, id: 'batch-b' })
    await appendHistory({ ...entry, id: 'batch-c', mode: 'edit', refs: [image] })
    const remaining = await removeHistoryMany(['batch-a', 'batch-c', 'batch-a'])
    assert.deepEqual(remaining.map(item => item.id), ['batch-b'])
    assert.equal(await readHistoryImage('refs/batch-a-ref-0.png'), undefined)
    assert.equal(await readHistoryImage('refs/batch-c-ref-0.png'), undefined)
    assert.equal((await listHistory()).length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('invalid indexes and failed commits preserve existing history and image files', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-history-recovery-'))
  setImageDataRoot(root)
  try {
    await appendHistory(entry)
    const index = path.join(root, 'index.json')
    const original = await readFile(index, 'utf8')
    const next = { ...entry, id: 'next', mode: 'edit', refs: [image] }
    for (const invalid of ['{"entries":[', '{"entries":[null]}']) {
      await writeFile(index, invalid)
      await assert.rejects(listHistory, /History index is invalid/)
      await assert.rejects(appendHistory(next), /History index is invalid/)
      assert.equal(await readFile(index, 'utf8'), invalid)
    }
    await writeFile(index, original)
    const blocked = `${index}.tmp-${process.pid}`
    await mkdir(blocked)
    await assert.rejects(appendHistory(next))
    await assert.rejects(removeHistory('root'))
    await assert.rejects(clearHistory())
    assert.equal(await readFile(index, 'utf8'), original)
    assert.ok(await readHistoryImage('root-0.png'))
    assert.equal(await readHistoryImage('next-0.png'), undefined)
    assert.equal(await readHistoryImage('refs/next-ref-0.png'), undefined)
    await rmdir(blocked)
    await appendHistory(next)
    assert.deepEqual((await listHistory()).map(item => item.id), ['next', 'root'])
  } finally { setImageDataRoot(undefined); await rm(root, { recursive: true, force: true }) }
})

test('command edit falls back from a text-only upstream and preserves reference dimensions', async () => {
  const run = runtime()
  await submitAgentImageEdit({ readImage: async source => ({ ref: source, data: Buffer.from(png, 'base64') }) }, run, config, { prompt: 'night', sourceImage: { ...ref('source'), width: 300, height: 400 } })
  assert.equal(run.requests[0].model, 'editable')
  assert.equal(run.requests[0].size, '3:4')
  assert.equal(run.requests[0].quality, '1k')
  await assert.rejects(() => submitAgentImageEdit({}, run, () => ({ ...config(), channels: [{ ...channel, models: channel.models.slice(0, 1) }] }), { prompt: 'night', sourceImage: ref('source') }), { code: 'edit-model-unavailable' })
})

test('two consecutive edit commands use the newly committed result, and explicit invocation images take priority', async () => {
  const run = runtime(), sources = [], messages = [{ content: [{ type: 'image', attachment: ref('original') }] }]
  let handler, serial = 0
  const ctx = {
    commands: { register(definition) { handler = definition.handler; return () => {} } },
    attachments: {
      readImage: async source => { sources.push(source.attachmentId); return { ref: source, data: Buffer.from(png, 'base64') } },
      saveImages: async () => [ref(`result-${++serial}`)],
    },
  }
  registerEditImageCommand(ctx, run, config)
  const invocation = { rawInput: 'night', signal: new AbortController().signal, agent: { id: 'session', session: {
    deriveMessages: () => messages, append(type, message) { assert.equal(type, 'user/message'); messages.push(message) },
  } } }
  assert.equal((await handler(invocation)).kind, 'success')
  assert.equal(latestSessionImage(messages).attachmentId, 'result-1')
  assert.equal((await handler({ ...invocation, rawInput: 'fog' })).kind, 'success')
  assert.deepEqual(sources, ['original', 'result-1'])
  await handler({ ...invocation, attachments: [{ type: 'image', attachment: ref('explicit') }] })
  assert.equal(sources.at(-1), 'explicit')
})

test('refName growth is bounded, de-duplicated and repaired in legacy history indexes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-refname-'))
  setImageDataRoot(root)
  try {
    // Reproduce the exponential growth from repeatedly restoring N references.
    let grown = ['one.png', 'two.png', 'three.png', 'four.png', 'five.png'].join('、')
    for (let round = 0; round < 5; round++) {
      grown = [0, 1, 2, 3, 4].map(index => `${grown}-${index + 1}`).join('、')
    }
    assert.ok(grown.length > 20_000, 'legacy payload actually bloated')
    assert.equal(sanitizeRefName(grown).length <= REF_NAME_MAX_CHARS, true)
    assert.equal(refNameForIndex(grown, 0).length <= 120, true)
    assert.equal(refNameForIndex(undefined, 3), 'reference-4')

    await appendHistory({ ...entry, id: 'legacy', mode: 'edit' })
    const index = path.join(root, 'index.json')
    const stored = JSON.parse(await readFile(index, 'utf8'))
    stored.entries[0].refName = grown
    await writeFile(index, JSON.stringify(stored))
    assert.ok((await readFile(index, 'utf8')).length > 20_000, 'legacy index holds the raw bloated value')
    const listed = await listHistory()
    assert.ok(listed[0].refName.length <= REF_NAME_MAX_CHARS, 'wire response is bounded')
    assert.ok((await readFile(index, 'utf8')).length < 2048, 'the first list compacts the on-disk index')
    assert.equal((await listHistory())[0].refName, listed[0].refName)
  } finally { setImageDataRoot(undefined); await rm(root, { recursive: true, force: true }) }
})

test('history thumbnails cache small JPEGs and are cleaned up with their entries', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-thumbs-'))
  setImageDataRoot(root)
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9])
  const dataUrl = `data:image/jpeg;base64,${jpeg.toString('base64')}`
  try {
    assert.equal(await readHistoryThumb('root-0.jpg'), undefined, 'cold cache returns no thumbnail')
    assert.equal(await saveHistoryThumb('../index.json', dataUrl), undefined)
    assert.equal(await saveHistoryThumb('root-0.png', 'data:image/png;base64,AAAA'), undefined)
    assert.equal(await saveHistoryThumb('root-0.png', dataUrl), 'root-0.jpg')
    assert.deepEqual(await readHistoryThumb('root-0.jpg'), jpeg)
    // Original bytes stay untouched by the thumbnail cache.
    await appendHistory(entry)
    assert.equal((await readHistoryImage('root-0.png')).data.toString('base64'), png)
    assert.equal((await listHistory())[0].images[0].thumbUrl, '/api/dsh-imagegen/history/thumb/root-0.jpg')
    await removeHistory('root')
    assert.equal(await readHistoryThumb('root-0.jpg'), undefined)
    await saveHistoryThumb('root-0.png', dataUrl)
    await clearHistory()
    assert.equal(await readHistoryThumb('root-0.jpg'), undefined)
  } finally { setImageDataRoot(undefined); await rm(root, { recursive: true, force: true }) }
})
