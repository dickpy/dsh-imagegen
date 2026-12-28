import assert from 'node:assert/strict'
import test from 'node:test'
import { appendCanvasOutput, applyLayerBatch, CanvasDraft } from '../src/client/canvas-session.ts'

const board = id => ({ id, title: id, revision: 4, updatedAt: 10, connections: [], nodes: [
  { id: 'source', type: 'image', metadata: { asset: { assetId: 'asset' } } },
] })
const noop = () => {}

test('a conflict preserves the local draft and never borrows another window’s revision', async () => {
  const editor = new CanvasDraft()
  editor.open(board('A'))
  editor.current = { ...editor.current, title: 'edited' }
  const attempts = []
  await assert.rejects(editor.flush(async (_, revision) => {
    attempts.push(revision)
    throw new Error('conflict')
  }, noop), /conflict/)
  assert.deepEqual(attempts, [4])
  assert.equal(editor.current.title, 'edited')
  assert.equal(editor.dirty, true)
})

test('switching before the debounce fires flushes one draft, including seeded nodes', async () => {
  const editor = new CanvasDraft()
  const stored = board('A')
  editor.open({ ...stored, nodes: [] }, stored)
  const writes = []
  const save = async (draft, revision) => {
    writes.push([draft.id, draft.nodes.length, revision])
    return { ...draft, revision: revision + 1 }
  }
  await editor.flush(save, noop)
  assert.equal(editor.dirty, false)
  await editor.flush(save, noop)
  editor.open(board('B'))
  assert.deepEqual(writes, [['A', 1, 4]])
})

test('auto-save and switching share in-flight writes, then drain late edits in revision order', async () => {
  const editor = new CanvasDraft()
  editor.open(board('A'))
  const writes = []
  let release
  const save = async (draft, revision) => {
    writes.push([draft.title, revision])
    if (writes.length === 1) await new Promise(resolve => { release = resolve })
    return { ...draft, revision: revision + 1 }
  }
  editor.current = { ...editor.current, title: 'one' }
  const timer = editor.flush(save, noop)
  const navigation = editor.flush(save, noop)
  editor.current = { ...editor.current, title: 'two' }
  release()
  await Promise.all([timer, navigation])
  assert.deepEqual(writes, [['one', 4], ['two', 5]])
  assert.equal(editor.current.revision, 6)
  assert.equal(editor.current.title, 'two')
  assert.equal(editor.dirty, false)
})

const batch = {
  canvasId: 'A', sourceId: 'source', assetId: 'asset', nodes: [{ id: 'out', type: 'text' }],
  connections: [{ fromNodeId: 'source', toNodeId: 'out' }],
}

test('skill output belongs to its origin even when node ids coincide, and replay is idempotent', () => {
  const apply = document => appendCanvasOutput(document, batch.canvasId, batch.nodes, batch.connections)
  const b = board('B')
  assert.equal(apply(b), b)
  const a = apply(board('A'))
  assert.equal(a.nodes.length, 2)
  assert.equal(a.connections.length, 1)
  assert.equal(apply(a), a)
  assert.deepEqual(apply({ ...board('A'), nodes: [] }).connections, [])
})

test('layer batches only target the original board, node and asset', () => {
  const a = board('A')
  const b = board('B')
  assert.equal(applyLayerBatch(b, batch), b)
  assert.equal(applyLayerBatch(a, { ...batch, sourceId: 'missing' }), a)
  assert.equal(applyLayerBatch(a, { ...batch, assetId: 'replaced' }), a)
  const result = applyLayerBatch(a, batch)
  assert.deepEqual(result.nodes.map(node => node.id), ['source', 'out'])
  assert.deepEqual(result.connections, batch.connections)
})
