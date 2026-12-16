/**
 * HTTP contract for the history category routes against the built plugin
 * bundle: append, create a category, assign an entry, list and delete it.
 * DSH_HOME points the bundled store at a temporary directory.
 */
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test, { after } from 'node:test'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-history-category-routes-'))
process.env.DSH_HOME = root
const { makeRoutes } = await import('../lib/index.js')

after(async () => { await fs.rm(root, { recursive: true, force: true }) })

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

async function invoke(route, body) {
  const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
    headers: { host: 'localhost:3000', 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
    method: 'POST',
    url: route.path,
  })
  let status
  let content
  await route.handler(request, { writeHead(value) { status = value }, end(value) { content = value } })
  return { status, body: JSON.parse(content) }
}

test('category routes create, assign, list and delete through the built host bundle', async () => {
  const routes = makeRoutes({
    settings: { describe: () => [], mutate: async () => {} },
    resolve: () => ({ apiUrl: '', apiKey: '' }),
  })
  const append = routes.find(route => route.path.endsWith('/history/append'))
  const categories = routes.find(route => route.path.endsWith('/history/categories'))
  const assign = routes.find(route => route.path.endsWith('/history/assign'))
  const title = routes.find(route => route.path.endsWith('/history/title'))
  assert.ok(append && categories && assign && title)

  const appended = await invoke(append, { entry: {
    id: 'route-entry', createdAt: Date.now(), mode: 'text', model: 'gpt-image-2', prompt: 'route test',
    size: '1:1', quality: '1k', detail: '', n: 1, images: [{ b64: PNG, mime: 'image/png' }],
  } })
  assert.equal(appended.body.ok, true)

  // A generation can be appended directly into a folder.
  const directCategory = await invoke(categories, { op: 'create', name: ' 直接归类 ' })
  const direct = await invoke(append, { entry: {
    id: 'route-direct', createdAt: Date.now(), mode: 'text', model: 'gpt-image-2', prompt: 'direct folder',
    size: '1:1', quality: '1k', detail: '', n: 1, categoryId: directCategory.body.category.id,
    images: [{ b64: PNG, mime: 'image/png' }],
  } })
  assert.equal(direct.body.ok, true)
  const historyList = routes.find(route => route.path.endsWith('/history/list'))
  const rows = await invoke(historyList, {})
  assert.equal(rows.body.entries.find(row => row.id === 'route-direct')?.categoryId, directCategory.body.category.id, JSON.stringify(rows.body.entries.map(e=>[e.id,e.categoryId])))
  await invoke(categories, { op: 'delete', id: directCategory.body.category.id })

  const created = await invoke(categories, { op: 'create', name: ' 角色 ' })
  assert.equal(created.body.ok, true)
  assert.equal(created.body.category.name, '角色')
  const categoryId = created.body.category.id
  const child = await invoke(categories, { op: 'create', name: '子类', parentId: categoryId })
  assert.equal(child.body.category.parentId, categoryId)
  const childId = child.body.category.id
  assert.equal((await invoke(categories, { op: 'list' })).body.categories.length, 2)

  const assigned = await invoke(assign, { ids: ['route-entry'], categoryId: childId })
  assert.equal(assigned.body.entries.find(entry => entry.id === 'route-entry')?.categoryId, childId)
  assert.equal((await invoke(assign, { ids: [], categoryId })).body.code, 'bad-request')

  const deleted = await invoke(categories, { op: 'delete', id: categoryId })
  assert.equal(deleted.body.entries.find(entry => entry.id === 'route-entry')?.categoryId, childId)
  assert.equal(deleted.body.categories.find(category => category.id === childId)?.parentId, undefined)

  const deletedChild = await invoke(categories, { op: 'delete', id: childId })
  assert.equal(deletedChild.body.entries.find(entry => entry.id === 'route-entry')?.categoryId, undefined)
  assert.equal(deletedChild.body.categories.length, 0)

  const renamed = await invoke(title, { ids: ['route-entry'], title: '自定义标题' })
  assert.equal(renamed.body.entries.find(entry => entry.id === 'route-entry')?.title, '自定义标题')
  assert.equal((await invoke(title, { ids: ['route-entry'], title: '' })).body.entries.find(entry => entry.id === 'route-entry')?.title, undefined)
})
