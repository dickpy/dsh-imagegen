import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { startHistoryFixture } from './history-fixture.mjs'

const require = process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES
  ? createRequire(`${process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES}/.gallery-test.cjs`)
  : createRequire(import.meta.url)
const { chromium } = require('playwright')
const root = await mkdtemp(path.join(tmpdir(), 'dsh-gallery-browser-'))
process.env.DSH_HOME = root
let server, browser
try {
  const { makeRoutes } = await import('../lib/index.js')
  const routes = makeRoutes({ resolve: () => ({ apiUrl: '', apiKey: '' }) })
    .filter(route => route.path.startsWith('/api/dsh-imagegen/gallery/'))
  const fixture = await startHistoryFixture({ routes })
  const { base, entries, assets } = fixture
  server = fixture.server
  entries[0].images.push(entries[1].images[0])
  entries[0].n = 2
  const executablePath = process.env.GENERATION_CHROMIUM_PATH
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath, args: ['--no-sandbox', '--disable-dev-shm-usage'] } : {}) })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => {
    sessionStorage.setItem('dsh-imagegen:studio-runs:v1', JSON.stringify({
      text: { id: 'live-run', mode: 'text', prompt: 'Latest live task', sourceTaskId: 'live',
        slots: [{ id: 'live:0', taskId: 'live', imageIndex: 0, model: 'gpt-image-2', channelId: 'one', status: 'completed' }] },
      edit: null,
    }))
  })
  await page.goto(base)

  const button = name => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const chooseDestination = name => dialog.getByLabel('目标目录').selectOption({ label: name })
  const contents = async () => (await page.request.post(`${base}/api/dsh-imagegen/gallery/list`)).json()
  const openSave = async card => {
    await card.hover()
    await card.locator('[data-result-menu]').click()
    await page.getByRole('menuitem', { name: '收藏到目录', exact: true }).click()
    await dialog.waitFor()
  }
  const save = async tags => {
    await dialog.getByLabel('标签（可选）').fill(tags)
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
  }
  const galleryRoutes = routes.filter(route => route.path.endsWith('/gallery/tags'))
  let failedTag = ''
  await page.route('**/api/dsh-imagegen/gallery/tags', async route => {
    if (failedTag !== '' && route.request().postDataJSON().id === failedTag) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, code: 'gallery-failed', message: 'fixture tag failure' }) })
    }
    return route.fallback()
  })
  assert.equal(galleryRoutes.length, 1, 'the fixture exposes the real gallery tag route')

  await openSave(page.locator('[data-studio-slot]').first())
  await chooseDestination('新建目录…')
  await dialog.getByLabel('目录名称').fill('海报')
  await save('品牌，主图')

  await page.locator('[data-dsh-imagegen-history-main]').filter({ hasText: 'History text-a' }).click()
  const cards = page.locator('[data-result-preview-grid] [data-result-card]')
  await openSave(cards.nth(0))
  await chooseDestination('海报')
  await save('室内')

  await openSave(cards.nth(1))
  await chooseDestination('新建目录…')
  await dialog.getByLabel('目录名称').fill('产品')
  await save('商品')

  const before = await contents()
  assert.equal(before.entries.length, 3)
  const original = before.entries.find(entry => entry.tags?.includes('室内'))
  const other = before.entries.find(entry => entry.tags?.includes('商品'))
  assert.notEqual(original.folderId, other.folderId)
  assert.deepEqual(Buffer.from(await (await page.request.get(base + original.images[0].url)).body()), assets['text-a'])
  assert.deepEqual(Buffer.from(await (await page.request.get(base + other.images[0].url)).body()), assets['text-b'])
  assert.deepEqual(before.entries.find(entry => entry.tags?.includes('品牌')).tags, ['品牌', '主图'])

  await openSave(cards.nth(0))
  await chooseDestination('产品')
  await save('室内, 推荐')
  const after = await contents()
  assert.equal(after.entries.length, 3)
  assert.equal(after.entries.find(entry => entry.id === original.id).folderId, other.folderId)
  assert.deepEqual(after.entries.find(entry => entry.id === original.id).tags, ['室内', '推荐'])

  await page.getByRole('tab', { name: '素材库' }).click()
  await button('产品').click()
  const thumbnails = page.locator('article').filter({ has: page.locator('[data-gallery-add-canvas]') })
  assert.equal(await thumbnails.count(), 2)
  await button('推荐').first().click()
  assert.equal(await thumbnails.count(), 1, 'tag filters apply within the selected folder')
  const search = page.getByRole('textbox', { name: '搜索作品或模型…' })
  await search.fill('no match')
  assert.equal(await thumbnails.count(), 0, 'keyword search combines with tag and folder')
  await search.clear()
  await button('产品').click()

  await button('重命名目录').click()
  await dialog.getByLabel('目录名称').fill('产品归档')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  await button('新建目录').click()
  await dialog.getByLabel('目录名称').fill('待选')
  await dialog.getByRole('button', { name: '新建目录', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  await button('产品归档').click()
  await thumbnails.nth(0).getByRole('checkbox').check()
  await thumbnails.nth(1).getByRole('checkbox').check()
  await button('移动到目录').click()
  await chooseDestination('待选')
  await dialog.getByRole('button', { name: '移动到目录', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(await thumbnails.count(), 0)

  await page.reload()
  await page.getByRole('tab', { name: '素材库' }).click()
  await button('待选').click()
  assert.equal(await thumbnails.count(), 2)
  const disk = JSON.parse(await readFile(path.join(root, 'dsh-imagegen/gallery/index.json'), 'utf8'))
  const selected = disk.folders.find(folder => folder.name === '待选')
  assert.equal(disk.entries.filter(entry => entry.folderId === selected.id).length, 2)
  await button('删除目录').click()
  await dialog.getByRole('button', { name: '删除目录', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(await button('待选').count(), 0)
  assert.equal(await button('未分类').getAttribute('aria-pressed'), 'true')
  assert.equal(await thumbnails.count(), 2)
  const diskBeforeTags = JSON.parse(await readFile(path.join(root, 'dsh-imagegen/gallery/index.json'), 'utf8'))
  const selectedIds = diskBeforeTags.entries.map(entry => entry.id)
  const first = diskBeforeTags.entries.find(entry => entry.id === selectedIds[0])
  const second = diskBeforeTags.entries.find(entry => entry.id === selectedIds[1])
  failedTag = second.id
  await thumbnails.nth(0).getByRole('checkbox').check()
  await thumbnails.nth(1).getByRole('checkbox').check()
  await page.getByRole('textbox', { name: '标签，用逗号分隔' }).fill('批量标签')
  await button('添加标签').click()
  await page.getByText('已为 1/2 张图片添加标签，其余未保存。').waitFor()
  const diskAfterTags = JSON.parse(await readFile(path.join(root, 'dsh-imagegen/gallery/index.json'), 'utf8'))
  assert.deepEqual(diskAfterTags.entries.find(entry => entry.id === first.id).tags, [...(first.tags ?? []), '批量标签'])
  assert.deepEqual(diskAfterTags.entries.find(entry => entry.id === second.id).tags, second.tags ?? [])
  assert.match(await thumbnails.nth(0).innerText(), /批量标签/, 'the successful tag is visible after a partial failure')
  assert.deepEqual(errors, [])
  console.log('Chromium gallery folders passed: live and history saves, deduplication, filters, rename, batch move, and durable folder deletion.')
} finally {
  await browser?.close()
  if (server) await new Promise(resolve => server.close(resolve))
  await rm(root, { recursive: true, force: true })
}
