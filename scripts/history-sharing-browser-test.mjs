import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { startHistoryFixture } from './history-fixture.mjs'

const runtime = process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES
  ? createRequire(`${process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES}/.history-test.cjs`)
  : createRequire(import.meta.url)
const { chromium } = runtime('playwright')
const { server, base, entries } = await startHistoryFixture()
const artifactDir = new URL('../.test-artifacts/', import.meta.url)

let browser
try {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.GENERATION_CHROMIUM_PATH ? { executablePath: process.env.GENERATION_CHROMIUM_PATH, args: ['--no-sandbox', '--disable-dev-shm-usage'] } : {}),
  })
  const source = entries[0]
  const datedEntries = [8, 14, 0, 21, 17, 26, 10].flatMap((count, index) => count === 0 ? [] : [{
    ...source, id: `stats-${index}`, createdAt: Date.UTC(2026, 10, 23 + index, 2),
    images: Array(count).fill(source.images[0]),
  }])
  entries.splice(0, entries.length, ...datedEntries, { ...source, id: 'older-record', createdAt: Date.UTC(2026, 10, 1, 2) })

  const page = await browser.newPage({ timezoneId: 'Asia/Shanghai', viewport: { width: 1440, height: 900 } })
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.clock.setFixedTime(new Date('2026-11-29T05:00:00Z'))
  const responses = []
  await page.route('**/api/dsh-imagegen/share/upload', async route => {
    responses.push(route.request().postDataBuffer())
    await route.fulfill({ json: { ok: true, link: 'https://ibb.co/test' } })
  })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(base)
  await page.getByRole('button', { name: '生图统计', exact: true }).click()
  const dialog = page.getByRole('dialog')
  assert.match(await dialog.innerText(), /96\s*张/)
  assert.equal(await dialog.getByRole('listitem').count(), 7)
  const heatmap = dialog.locator('[data-stats-heatmap]')
  assert.equal(await heatmap.getByRole('gridcell').count(), 84, 'the heatmap covers 12 weeks')
  assert.equal(await dialog.getByRole('listitem', { name: '25 日：0 张' }).count(), 1)
  mkdirSync(artifactDir, { recursive: true })
  await dialog.screenshot({ path: fileURLToPath(new URL('generation-stats.png', artifactDir)) })

  await dialog.getByRole('button', { name: '本月', exact: true }).click()
  assert.match(await dialog.innerText(), /97\s*张/)
  assert.equal(await dialog.getByRole('listitem').count(), 29)
  await dialog.getByRole('button', { name: '近 7 天', exact: true }).click()
  await dialog.getByRole('button', { name: '分享统计', exact: true }).click()
  const preview = dialog.getByRole('img', { name: '生图统计分享卡' })
  await preview.waitFor()
  const styles = dialog.getByRole('group', { name: '分享卡片风格' })
  assert.equal(await styles.getByRole('button', { name: '奶油橘' }).getAttribute('aria-pressed'), 'true')
  const currentPng = async () => {
    const dataUrl = await preview.evaluate(async image => {
      const blob = await (await fetch(image.src)).blob()
      return await new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result)
        reader.onerror = () => reject(reader.error)
        reader.readAsDataURL(blob)
      })
    })
    return Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64')
  }
  const cream = await currentPng()
  const variants = []
  for (const [button, name] of [['雾紫展签', 'lavender'], ['晴空蓝日历', 'calendar']]) {
    await styles.getByRole('button', { name: button }).click()
    await preview.waitFor()
    assert.equal(await styles.getByRole('button', { name: button }).getAttribute('aria-pressed'), 'true')
    const png = await currentPng()
    assert.equal(png.readUInt32BE(16), 840)
    assert.equal(png.readUInt32BE(20), 1250)
    assert.ok(!png.equals(cream))
    variants.push(png)
    writeFileSync(new URL(`generation-stats-share-${name}.png`, artifactDir), png)
  }
  assert.ok(!variants[0].equals(variants[1]))
  await styles.getByRole('button', { name: '奶油橘' }).click()
  await preview.waitFor()
  await dialog.screenshot({ path: fileURLToPath(new URL('generation-stats-share-picker.png', artifactDir)) })
  assert.equal(responses.length, 0, 'opening or changing templates does not upload a card')
  await dialog.getByRole('button', { name: '复制图片', exact: true }).click()
  await dialog.getByRole('status').filter({ hasText: '图片已复制' }).waitFor()
  const clipboardPng = await page.evaluate(async () => {
    const [entry] = await navigator.clipboard.read()
    const png = await entry.getType('image/png')
    return [...new Uint8Array(await png.arrayBuffer()).slice(0, 24)]
  })
  assert.deepEqual(Buffer.from(clipboardPng).subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  assert.equal(Buffer.from(clipboardPng).readUInt32BE(16), 840)
  assert.equal(Buffer.from(clipboardPng).readUInt32BE(20), 1250)
  await dialog.getByRole('button', { name: '创建分享链接', exact: true }).click()
  assert.equal(await dialog.getByRole('textbox', { name: '分享链接' }).inputValue(), 'https://ibb.co/test')
  assert.equal(responses.length, 1)
  writeFileSync(new URL('generation-stats-share-card.png', artifactDir), responses[0])
  assert.ok(responses[0].equals(cream), 'only the selected template is uploaded')
  await dialog.getByRole('button', { name: '复制链接', exact: true }).click()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'https://ibb.co/test')
  assert.equal(responses.length, 1, 'copying a link does not create another upload')
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })

  await page.locator('[data-dsh-imagegen-history-main]').first().click()
  const result = page.locator('[data-result-preview-grid] img').first()
  await result.click({ button: 'right' })
  await page.getByRole('menuitem', { name: '分享图片' }).click()
  const imageShare = page.getByRole('dialog', { name: '分享图片' })
  await imageShare.getByRole('img', { name: '分享图片' }).waitFor()
  await imageShare.getByRole('button', { name: '创建分享链接', exact: true }).click()
  await imageShare.getByRole('textbox', { name: '分享链接' }).waitFor()
  assert.equal(responses.length, 2)
  assert.equal(responses[1].readUInt32BE(16), 16, 'an ordinary share uploads the original image')
  assert.deepEqual(errors, [])
  console.log('PASS generation statistics, PNG card preview and copy, share link, and original image sharing')
} finally {
  await browser?.close()
  await new Promise(resolve => server.close(resolve))
}
