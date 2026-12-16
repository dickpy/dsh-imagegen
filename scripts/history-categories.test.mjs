/**
 * History category store: persistence, assignment, rename/delete, corrupt-file
 * safety and serialization. Temporary root isolates the user's data.
 */
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after, mock } from 'node:test'
import { setImageDataRoot } from '../src/image-storage-path.ts'
import { HISTORY_CATEGORY_MAX_DEPTH } from '../src/protocol.ts'
import {
  appendHistory,
  assignHistoryCategory,
  createHistoryCategory,
  deleteHistoryCategory,
  listHistory,
  listHistoryCategories,
  renameHistoryCategory,
  renameHistoryTitle,
} from '../src/history-store.ts'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-history-categories-'))
setImageDataRoot(root)

after(async () => { await fs.rm(root, { recursive: true, force: true }) })

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const entry = {
  id: 'entry-1',
  createdAt: Date.now(),
  mode: 'text',
  model: 'gpt-image-2',
  prompt: 'a category test image',
  size: '1:1',
  quality: '1k',
  detail: '',
  n: 1,
  images: [{ b64: PNG, mime: 'image/png' }],
}

test('categories persist, serialize and assign history rows', async () => {
  await appendHistory(entry)
  const [first, second] = await Promise.all([
    createHistoryCategory('角色'),
    createHistoryCategory('场景'),
  ])
  assert.equal(first.categories.length, 1)
  assert.equal(second.categories.length, 2)
  assert.deepEqual((await listHistoryCategories()).map(category => category.name), ['角色', '场景'])

  const categories = await listHistoryCategories()
  const child = await createHistoryCategory('子类', categories[0].id)
  assert.equal(child.category.parentId, categories[0].id)
  assert.equal(child.categories.length, 3)

  const assigned = await assignHistoryCategory(['entry-1'], child.category.id)
  assert.equal(assigned[0].categoryId, child.category.id)
  assert.equal((await listHistory())[0].categoryId, child.category.id)

  await renameHistoryCategory(child.category.id, '人物')
  assert.equal((await listHistoryCategories()).find(category => category.id === child.category.id)?.name, '人物')

  const deleted = await deleteHistoryCategory(categories[0].id)
  assert.equal(deleted.categories.length, 2)
  assert.equal(deleted.categories.find(category => category.id === child.category.id)?.parentId, undefined)
  assert.equal(deleted.entries[0].categoryId, child.category.id)

  const deletedChild = await deleteHistoryCategory(child.category.id)
  assert.equal(deletedChild.categories.length, 1)
  assert.equal(deletedChild.entries[0].categoryId, undefined)
  assert.equal((await listHistory())[0].categoryId, undefined)

  const titled = await renameHistoryTitle(['entry-1'], '自定义标题')
  assert.equal(titled[0].title, '自定义标题')
  const reset = await renameHistoryTitle(['entry-1'], '')
  assert.equal(reset[0].title, undefined)
})

test('an unknown category is rejected instead of creating an orphan assignment', async () => {
  await assert.rejects(assignHistoryCategory(['entry-1'], 'missing-category'), /category not found/)
  await assert.rejects(createHistoryCategory('孤儿', 'missing-category'), /parent category not found/)
  assert.equal((await listHistory())[0].categoryId, undefined)
})

test('category nesting stops at the supported depth', async () => {
  let parent
  for (let depth = 0; depth <= HISTORY_CATEGORY_MAX_DEPTH; depth += 1) {
    const created = await createHistoryCategory(`深度${depth}`, parent)
    parent = created.category.id
  }
  await assert.rejects(createHistoryCategory('过深', parent), /nesting is limited/)
})

test('a corrupt categories file is read-failed without being overwritten', async () => {
  const file = path.join(root, 'categories.json')
  await fs.writeFile(file, '{not json', 'utf8')
  await assert.rejects(listHistoryCategories(), /categories\.json/)
  assert.equal(await fs.readFile(file, 'utf8'), '{not json')
})

test('a failed category deletion leaves history assignments and the catalog unchanged', async () => {
  await fs.rm(path.join(root, 'categories.json'), { force: true })
  const category = await createHistoryCategory('删除保护')
  await assignHistoryCategory(['entry-1'], category.category.id)
  const indexFile = path.join(root, 'index.json')
  const categoriesPath = path.join(root, 'categories.json')
  const beforeIndex = await fs.readFile(indexFile)
  const beforeCategories = await fs.readFile(categoriesPath)
  const originalRename = fs.rename.bind(fs)
  const rename = mock.method(fs, 'rename', async (from, to) => {
    if (to === categoriesPath) throw new Error('injected categories rename failure')
    return originalRename(from, to)
  })
  try {
    await assert.rejects(deleteHistoryCategory(category.category.id), /injected categories rename failure/)
  } finally {
    rename.mock.restore()
  }
  assert.deepEqual(await fs.readFile(indexFile), beforeIndex)
  assert.deepEqual(await fs.readFile(categoriesPath), beforeCategories)
  assert.equal((await listHistory())[0].categoryId, category.category.id)
  assert.ok((await listHistoryCategories()).some(item => item.id === category.category.id))
})

test('an index write failure does not orphan history assignments', async () => {
  await fs.rm(path.join(root, 'categories.json'), { force: true })
  const category = await createHistoryCategory('索引保护')
  await assignHistoryCategory(['entry-1'], category.category.id)
  const indexFile = path.join(root, 'index.json')
  const beforeIndex = await fs.readFile(indexFile)
  const beforeCategories = await fs.readFile(path.join(root, 'categories.json'))
  const rename = mock.method(fs, 'rename', async (from, to) => {
    if (to === indexFile) throw new Error('injected index rename failure')
    return rename.original(from, to)
  })
  try {
    await assert.rejects(deleteHistoryCategory(category.category.id), /injected index rename failure/)
  } finally {
    rename.mock.restore()
  }
  assert.deepEqual(await fs.readFile(indexFile), beforeIndex)
  assert.deepEqual(await fs.readFile(path.join(root, 'categories.json')), beforeCategories)
  assert.equal((await listHistory())[0].categoryId, category.category.id)
  assert.ok((await listHistoryCategories()).some(item => item.id === category.category.id))
})

test('a new generation can be appended straight into a category', async () => {
  const category = await createHistoryCategory('直接归类')
  await appendHistory({ ...entry, id: 'entry-direct', categoryId: category.category.id })
  const saved = (await listHistory()).find(item => item.id === 'entry-direct')
  assert.equal(saved?.categoryId, category.category.id)
})
