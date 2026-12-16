/** Actual React panel, history API client and sidebar mount in Chromium. */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { addPaginatedHistory, startHistoryFixture } from './history-fixture.mjs'
const require = createRequire(import.meta.url)
const runtime = process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES ? createRequire(`${process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES}/.history-test.cjs`) : require
const { chromium } = runtime('playwright')

const { server, base, assets, entries, task, delays, settingsMutations } = await startHistoryFixture()
if (process.argv.includes('--serve')) {
  delays.set('text-a', 700)
  console.log(base)
  await new Promise(() => {})
}
let browser, page
try {
  browser = await chromium.launch({ headless: true, ...(process.env.GENERATION_CHROMIUM_PATH ? { executablePath: process.env.GENERATION_CHROMIUM_PATH, args: ['--no-sandbox', '--disable-dev-shm-usage'] } : {}) })
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(8000)
  await page.addInitScript(() => {
    if (sessionStorage.getItem('fixture-seeded')) return
    sessionStorage.setItem('fixture-seeded', 'true')
    sessionStorage.setItem('dsh-imagegen:studio-runs:v1', JSON.stringify({ text: { id: 'live-run', mode: 'text', prompt: 'Latest live task', sourceTaskId: 'live', slots: [{ id: 'live:0', taskId: 'live', imageIndex: 0, model: 'gpt-image-2', channelId: 'one', status: 'completed' }] }, edit: null }))
  })
  await page.goto(base)
  const row = id => page.locator('[data-dsh-imagegen-history-main]').filter({ hasText: `History ${id}` })
  const resultImages = () => page.locator('[data-result-preview-grid] img')
  const expectImage = async id => {
    await page.waitForFunction(b64 => [...document.querySelectorAll('[data-result-preview-grid] img')].some(image => image.src.endsWith(b64)), assets[id].toString('base64'))
    assert.equal(await resultImages().count(), 1)
  }
  await expectImage('live')
  const liveWheel = page.locator('[data-history-wheel]')
  await liveWheel.hover()
  await page.mouse.wheel(0, 300)
  await page.waitForTimeout(320)
  await expectImage('live')

  // #79: the native tree can have a small intrinsic/max height and an outer
  // wheel interceptor. History must fill the sidebar and own scroll gestures.
  await page.setViewportSize({ width: 1440, height: 720 })
  await page.locator('.host_regionArea').evaluate(element => {
    element.style.maxHeight = '220px'; element.style.flex = '0 0 auto'
    window.fixtureWheelBlocker = event => event.preventDefault()
    element.parentElement.addEventListener('wheel', window.fixtureWheelBlocker)
  })
  const historyList = page.locator('[data-history-list]')
  assert.ok((await historyList.boundingBox()).height > 250, 'history uses the remaining sidebar height')
  await historyList.hover()
  await page.mouse.wheel(0, 500)
  await page.waitForFunction(() => document.querySelector('[data-history-list]').scrollTop > 0)
  await page.locator('.host_regionArea').evaluate(element => {
    element.style.maxHeight = ''; element.style.flex = ''
    element.parentElement.removeEventListener('wheel', window.fixtureWheelBlocker)
  })
  await page.setViewportSize({ width: 1440, height: 1000 })
  await historyList.evaluate(element => { element.scrollTop = 0 })

  // #75: the launcher is a registered panel row, so the studio never competes
  // with the native New Session action for its track; the history surface is an
  // overlay inside the workspace region.
  for (const width of [260, 220]) {
    await page.locator('.host_sidebarCol').evaluate((element, value) => { element.style.width = `${value}px` }, width)
    const geometry = await page.evaluate(() => {
      const region = document.querySelector('.host_regionArea'), button = document.querySelector('.host_newSession')
      const style = getComputedStyle(button), rect = button.getBoundingClientRect(), label = button.firstElementChild.lastElementChild.getBoundingClientRect()
      const horizontalChrome = ['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth'].reduce((total, name) => total + parseFloat(style[name]), 0)
      return { historyHostInRegion: document.querySelector('[data-dsh-imagegen-history-host]')?.parentElement === region, width: rect.width, innerWidth: rect.width - horizontalChrome, contentWidth: button.firstElementChild.getBoundingClientRect().width, labelFits: label.left >= rect.left && label.right <= rect.right }
    })
    console.log('Sidebar geometry:', JSON.stringify({ sidebarWidth: width, ...geometry }))
    assert.equal(geometry.historyHostInRegion, true, 'the history surface lives in the workspace region')
    assert.ok(geometry.width >= width - 60, JSON.stringify(geometry))
    assert.ok(Math.abs(geometry.innerWidth - geometry.contentWidth) < 1, 'container-query content fills the button content box')
    assert.equal(geometry.labelFits, true, 'the full native action label stays inside the button')
    const card = page.locator('[data-history-entry-ids="text-a"]')
    const controls = await Promise.all(['[data-history-started-at]', '[data-history-actions-toggle]', '[data-history-delete]'].map(selector => card.locator(selector).boundingBox()))
    const centers = controls.map(rect => rect.y + rect.height / 2)
    assert.ok(Math.max(...centers) - Math.min(...centers) < 1, 'date and actions share a row')
    assert.ok(controls[0].x + controls[0].width <= controls[1].x, 'the timestamp fits before the actions')
    const thumb = await card.locator('img').boundingBox()
    const info = await card.locator('[data-history-started-at]').locator('..').boundingBox()
    assert.equal(thumb.y, info.y)
    assert.equal(thumb.height, info.height, 'the thumbnail matches all three lines')
    assert.ok(controls[0].x >= thumb.x + thumb.width, 'the timestamp stays beside the thumbnail')
  }
  await page.getByRole('button', { name: '新建会话', exact: true }).click()
  assert.equal(await page.evaluate(() => window.nativeSessions), 1)
  await page.evaluate(() => {
    const row = document.querySelector('.host_newSessionRow'), wrapper = document.createElement('section')
    row.before(wrapper); wrapper.append(row)
  })
  await page.waitForTimeout(80)
  assert.equal(await page.locator('[data-dsh-imagegen-history-host]').count(), 1, 'observer repair stays idempotent')
  assert.equal(await page.evaluate(() => document.querySelector('[data-dsh-imagegen-history-host]').parentElement.classList.contains('host_regionArea')), true, 'a rewrapped native action never moves the history surface')
  await page.locator('.host_sidebarCol').evaluate(element => { element.style.width = '260px' })

  // #72: clear a live board before hydrating a selected history record.
  delays.set('text-a', 550)
  await row('text-a').click()
  await page.locator('[data-history-loading]').waitFor()
  assert.equal(await page.locator('[data-studio-run]').count(), 0)
  assert.equal(await resultImages().count(), 0, 'old task images never wear the new selection highlight')
  await expectImage('text-a')
  const startedAt = page.locator('[data-history-entry-ids="text-a"] [data-history-started-at]')
  const time = await startedAt.getAttribute('datetime')
  assert.equal(time, new Date(entries[0].createdAt).toISOString())
  assert.match(await startedAt.textContent(), /^2026-11-13 \d{2}:\d{2}$/)
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await resultImages().click()
  const copyPrompt = page.locator('[data-copy-preview-prompt]')
  await copyPrompt.click()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), entries[0].prompt)
  // In particular, a browser can expose Clipboard.writeText but reject an attempt.
  await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw new Error('simulated clipboard denial') } })
  await page.evaluate(() => {  Object.getPrototypeOf(navigator.clipboard).writeText.call(navigator.clipboard, 'previous clipboard contents') })
  await copyPrompt.click()
  await page.waitForFunction(expected => navigator.clipboard.readText().then(actual => actual === expected), entries[0].prompt)
  await page.getByRole('button', { name: '关闭', exact: true }).click()

  const resultWheel = page.locator('[data-history-wheel]')
  await resultWheel.hover()
  await page.mouse.wheel(0, 300)
  await page.waitForTimeout(320)
  await expectImage('text-a')
  await page.mouse.wheel(0, -300)
  await page.waitForTimeout(320)
  await expectImage('text-a')

  await page.locator('[data-dsh-imagegen-history-main]').filter({ hasText: 'Saved live task' }).click()
  await expectImage('live')
  await page.locator('[data-studio-run] [data-result-open]').click({ button: 'right' })
  await page.getByRole('menuitem', { name: '继续编辑', exact: true }).waitFor()
  await page.keyboard.press('Escape')

  // Constrain the flyout so a real wheel gesture is required even with two models.
  const picker = page.getByRole('button', { name: /^模型:/ })
  await picker.click()
  await page.getByRole('menuitemradio', { name: 'Provider A', exact: true }).click()
  const flyout = page.getByRole('menu', { name: /^模型:/ })
  await flyout.evaluate(element => { element.style.maxHeight = '55px' })
  await flyout.hover()
  await page.mouse.wheel(0, 300)
  await page.waitForFunction(() => document.querySelector('[role="menu"][aria-label^="模型:"]')?.scrollTop > 0)
  await flyout.getByRole('menuitemradio', { name: 'gpt-image-2.5-flare', exact: true }).click()
  assert.match(await picker.getAttribute('aria-label'), /gpt-image-2\.5-flare/)

  // An older request completing last must not replace the latest selection.
  await row('text-a').click()
  await page.locator('[data-history-loading]').waitFor()
  await row('text-b').click()
  await expectImage('text-b')
  await page.waitForTimeout(650)
  await expectImage('text-b')
  assert.equal(await row('text-b').getAttribute('aria-current'), 'true')

  // Text/edit selection and images stay independent, including after restart.
  await row('edit').click()
  await expectImage('edit')
  await page.getByRole('button', { name: '文生图', exact: true }).click()
  await expectImage('text-b')
  assert.equal(await row('text-b').getAttribute('aria-current'), 'true')
  await page.getByRole('button', { name: '图生图', exact: true }).click()
  await expectImage('edit')
  await page.evaluate(() => {
    sessionStorage.removeItem('dsh-imagegen:studio-runs:v1')
  })
  await page.reload()
  await expectImage('edit')
  assert.equal(await row('edit').getAttribute('aria-current'), 'true')
  await page.getByRole('button', { name: '文生图', exact: true }).click()
  await expectImage('text-b')
  const saved = await page.evaluate(() => localStorage.getItem('dsh-imagegen:history-selection:v1'))
  assert.deepEqual(JSON.parse(saved).ids, { text: 'text-b', edit: 'edit' })
  assert.ok(!saved.includes('base64') && !saved.includes('History '))

  // Superseding a pending load in another mode remains recoverable.
  await row('text-a').click()
  await page.locator('[data-history-loading]').waitFor()
  await row('edit').click()
  await expectImage('edit')
  await page.getByRole('button', { name: '文生图', exact: true }).click()
  await expectImage('text-a')

  await row('missing').click()
  await page.getByRole('alert').waitFor()
  assert.equal(await resultImages().count(), 0, 'a failed history read never falls back to another task image')
  await row('text-a').click()
  await page.locator('[data-history-loading]').waitFor()
  await page.locator('[data-history-new]').click()
  await page.waitForTimeout(650)
  assert.equal(await resultImages().count(), 0, 'new creation invalidates the pending history load')
  assert.equal(await page.locator('[data-dsh-imagegen-history-main][aria-current=true]').count(), 0)
  assert.deepEqual(errors, [])
  mkdirSync(new URL('../.test-artifacts', import.meta.url), { recursive: true })
  await row('text-b').click()
  await expectImage('text-b')
  await page.screenshot({ path: fileURLToPath(new URL('../.test-artifacts/history-sidebar.png', import.meta.url)) })
  console.log('PASS history/sidebar Chromium: independent mode results, exact selection, async races, restart, load failure, reset, timestamps, DSH 0.2.2 flex geometry and wrapper repair')

  addPaginatedHistory(entries)
  await page.setViewportSize({ width: 1440, height: 720 })
  await page.reload()
  await page.locator('.host_sidebarCol').evaluate(element => { element.style.width = '220px' })
  const pager = page.getByRole('navigation', { name: '历史记录分页' })
  const pageNumber = pager.getByRole('spinbutton', { name: '页码' })
  const nextPage = pager.getByRole('button', { name: '下一页' })
  const historyRows = page.locator('[data-dsh-imagegen-history-main]')
  await pager.waitFor()
  assert.equal(await historyRows.count(), 10)
  await historyRows.nth(2).click()
  await page.waitForTimeout(120)
  await historyList.evaluate(element => { element.scrollTop = element.scrollHeight })
  const bottomBefore = await historyList.evaluate(element => element.scrollTop)
  await page.waitForTimeout(1800)
  const bottomAfter = await historyList.evaluate(element => element.scrollTop)
  assert.ok(bottomBefore > 0, 'the history list scrolls to its bottom')
  assert.ok(Math.abs(bottomAfter - bottomBefore) <= 2, 'background refreshes never pull a scrolled-to-bottom history list back to the active row')
  await historyList.evaluate(element => { element.scrollTop = 120 })
  const [listRect, pagerRect] = await Promise.all([historyList.boundingBox(), pager.boundingBox()])
  assert.ok(pagerRect.y >= listRect.y + listRect.height && pagerRect.y + pagerRect.height <= 720, 'pager stays visible below the scrolling list')
  await nextPage.click()
  assert.equal(await pageNumber.inputValue(), '2')
  assert.equal(await historyList.evaluate(element => element.scrollTop), 0)
  await pageNumber.fill('3')
  await pageNumber.press('Enter')
  const archivedRow = historyRows.filter({ hasText: 'Archive record 16' })
  await archivedRow.waitFor()
  assert.equal(await historyRows.count(), 1)
  assert.equal(await nextPage.isDisabled(), true)
  await archivedRow.click()
  await page.waitForTimeout(300)
  const crossPageWheel = page.locator('[data-history-wheel]')
  await crossPageWheel.hover()
  await page.mouse.wheel(0, 300)
  await page.waitForTimeout(450)
  assert.equal(await pageNumber.inputValue(), '3', 'wheel over the result does not change the history page')
  const currentHistoryRow = page.locator('[data-dsh-imagegen-history-main][aria-current="true"]')
  await currentHistoryRow.waitFor()
  assert.match(await currentHistoryRow.innerText(), /Archive record 16/, 'wheel over the result keeps the selected record')
  await page.waitForFunction(() => document.querySelector('[data-dsh-imagegen-history-main][aria-current="true"]') !== null)
  const [historyListRect, currentRowRect] = await Promise.all([historyList.boundingBox(), currentHistoryRow.boundingBox()])
  assert.ok(currentRowRect.y >= historyListRect.y - 1 && currentRowRect.y + currentRowRect.height <= historyListRect.y + historyListRect.height + 1, 'the active history row is scrolled into view after the page change')
  await page.screenshot({ path: fileURLToPath(new URL('../.test-artifacts/history-pagination.png', import.meta.url)) })

  const query = page.getByRole('textbox', { name: '搜索提示词或模型…' })
  await query.fill('Archive record 16')
  await pager.waitFor({ state: 'hidden' })
  assert.equal(await archivedRow.count(), 1, 'search reaches records from any page')
  await query.clear()
  await pager.waitFor()
  assert.equal(await pageNumber.inputValue(), '1')
  assert.equal(await archivedRow.count(), 0)
  await page.getByRole('button', { name: '比例筛选' }).click()
  await page.getByRole('option', { name: '3:2', exact: true }).click()
  await pager.waitFor({ state: 'hidden' })
  assert.equal(await archivedRow.count(), 1, 'ratio filtering applies before pagination')
  await page.getByRole('button', { name: '比例筛选' }).click()
  await page.getByRole('option', { name: '全部比例', exact: true }).click()
  await pager.waitFor()
  await page.getByRole('button', { name: '模型筛选' }).click()
  await page.getByRole('option', { name: '全部模型', exact: true }).click()
  assert.deepEqual(errors, [])
  console.log('PASS history pagination Chromium: fixed footer, wheel position reset, direct jump, global search and ratio filter')

  // #73: exercise the actual settings controller, staging and HTTP save path.
  await page.goto(`${base}/?settings`)
  await page.getByRole('button', { name: /SenseNova relay/ }).click()
  let dialog = page.getByRole('dialog', { name: '渠道 · SenseNova relay', exact: true })
  await dialog.waitFor()
  const hint = await dialog.locator('[data-watermark-hint]').innerText()
  assert.ok(hint.includes('SenseNova image') && !hint.includes('GPT fallback'))
  await dialog.getByLabel('图片添加「AI 生成」水印', { exact: true }).uncheck()
  await dialog.getByLabel('上游自动优化提示词', { exact: true }).uncheck()
  const save = page.waitForResponse(response => response.url().endsWith('/settings/mutate'))
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await save
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  const written = settingsMutations.flatMap(batch => batch.ops ?? []).find(op => op.path[0] === 'channels')?.value
  assert.equal(written.find(channel => channel.id === 'sense').watermark, false)
  assert.equal(written.find(channel => channel.id === 'sense').promptExtend, false)
  await page.reload()
  await page.getByRole('button', { name: /SenseNova relay/ }).click()
  dialog = page.getByRole('dialog', { name: '渠道 · SenseNova relay', exact: true })
  assert.equal(await dialog.getByLabel('图片添加「AI 生成」水印', { exact: true }).isChecked(), false)
  assert.equal(await dialog.getByLabel('上游自动优化提示词', { exact: true }).isChecked(), false)
  await page.screenshot({ path: fileURLToPath(new URL('../.test-artifacts/sensenova-settings.png', import.meta.url)) })
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await page.getByRole('button', { name: /OpenAI channel/ }).click()
  dialog = page.getByRole('dialog', { name: '渠道 · OpenAI channel', exact: true })
  assert.equal(await dialog.locator('[data-watermark-hint]').count(), 0, 'unrelated models do not advertise unsupported switches')
  assert.deepEqual(errors, [])
  console.log('PASS channel settings Chromium: capability-aware hints, SenseNova switches, saved HTTP payload, reload persistence and unrelated model isolation')
  // The expanded DSH sidebar uses a grid scrollport for the launcher list and
  // sessions. Its gutters must survive when the studio keeps that list visible.
  await page.goto(`${base}/?host`)
  await page.locator('[data-dsh-imagegen-history-host]').waitFor()
  await page.addStyleTag({ content: `
    :root { --dsw-alias-interactive-bg-hover: rgb(225, 229, 235); }
    .host_scrollArea[data-sidebar-scrollport] {
      display: grid;
      grid-template-columns: 4px minmax(0, 1fr);
      grid-template-rows: 8px max-content 2px max-content;
      margin-left: -4px;
    }
    .host_panelList { grid-area: 2 / 2; }
    .host_regionArea { grid-area: 4 / 2; }
  ` })
  const sidebar = await page.evaluate(() => {
    const root = document.documentElement
    const scrollport = document.querySelector('.host_scrollArea')
    const icon = document.querySelector('[data-dsh-imagegen-panel-icon]')
    const row = icon.closest('button')
    scrollport.setAttribute('data-sidebar-scrollport', '')
    row.classList.add('host_panelEntry')
    const position = () => { const { x, y } = row.getBoundingClientRect(); return [x, y] }

    root.removeAttribute('data-dsh-imagegen-active')
    const before = position()
    const idle = getComputedStyle(row).backgroundColor
    root.setAttribute('data-dsh-imagegen-active', '')
    icon.setAttribute('data-active', '')
    const open = position()
    const selected = getComputedStyle(row).backgroundColor
    const historyHeight = document.querySelector('[data-dsh-imagegen-history-host]').getBoundingClientRect().height
    root.setAttribute('data-dsh-imagegen-sidebar-takeover', '')
    const takeover = {
      list: getComputedStyle(document.querySelector('.host_panelList')).display,
      scrollport: getComputedStyle(scrollport).display,
    }
    return { before, idle, open, selected, historyHeight, takeover }
  })
  assert.deepEqual(sidebar.open, sidebar.before, 'opening the studio keeps the launcher under the pointer')
  assert.equal(sidebar.idle, 'rgba(0, 0, 0, 0)')
  assert.equal(sidebar.selected, 'rgb(225, 229, 235)', 'the launcher takes the native active color')
  assert.ok(sidebar.historyHeight > 250, 'the history fills the remaining grid track')
  assert.deepEqual(sidebar.takeover, { list: 'none', scrollport: 'flex' }, 'takeover keeps the full flex scrollport for history')
  console.log('PASS native scrollport: steady launcher, selected color, and history in both sidebar modes')

  const legacyImage = (id, width, height) => {
    assets[id] = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="steelblue"/></svg>`)
    return { url: `/history/image/${id}.png`, mime: 'image/svg+xml', revisedPrompt: 'Fixture prompt' }
  }
  const first = legacyImage('first-wide', 640, 360)
  const second = legacyImage('second-wide', 480, 320)
  const portrait = legacyImage('portrait', 360, 640)
  const portraitB = legacyImage('portrait-b', 360, 640)
  const portraitC = legacyImage('portrait-c', 360, 640)
  entries.unshift(
    { ...entries[0], id: 'layout-wide', prompt: 'Legacy wide pair', createdAt: Date.now(), n: 2, images: [first, second] },
    { ...entries[0], id: 'layout-mixed', prompt: 'Legacy mixed pair', createdAt: Date.now() - 1, n: 2, images: [first, portrait] },
    { ...entries[0], id: 'layout-portraits', prompt: 'Legacy portrait trio', createdAt: Date.now() - 2, n: 3, images: [portrait, portraitB, portraitC] },
  )
  await page.reload()
  await page.setViewportSize({ width: 1440, height: 840 })
  await page.goto(base)
  await page.getByRole('spinbutton', { name: '页码' }).fill('1').catch(() => {})
  await page.getByRole('spinbutton', { name: '页码' }).press('Enter').catch(() => {})
  await page.locator('[data-dsh-imagegen-history-main]').first().waitFor()
  await page.locator('[data-dsh-imagegen-history-main]').filter({ hasText: 'Legacy wide pair' }).waitFor()
  await page.locator('[data-dsh-imagegen-history-main]').filter({ hasText: 'Legacy wide pair' }).click()
  const grid = page.locator('[data-result-preview-grid]')
  const media = grid.locator('[data-result-media]')
  const waitForDimensions = expected => page.waitForFunction(values => {
    const dimensions = [...document.querySelectorAll('[data-result-preview-grid] [data-image-dimensions]')]
    return dimensions.length === values.length && dimensions.every((element, index) => element.textContent === values[index])
  }, expected)
  await waitForDimensions(['640 × 360', '480 × 320'])
  const geometry = () => media.evaluateAll(elements => elements.map(el => {
    const { x, width, height, y } = el.getBoundingClientRect()
    return { x, width, height, y }
  }))
  await grid.evaluate(element => { element.style.width = '480px' })
  const wide = await geometry()
  const centerY = item => item.y + item.height / 2
  assert.ok(wide[0].x < wide[1].x, 'landscapes remain side by side with space to compare')
  assert.ok(Math.abs(centerY(wide[0]) - centerY(wide[1])) < 2, 'the landscape pair shares a vertical center')
  await grid.evaluate(element => { element.style.width = '400px' })
  const narrow = await geometry()
  assert.ok(narrow[1].y > narrow[0].y + narrow[0].height, 'two landscapes stack in a narrow result sheet')
  assert.ok(narrow[0].width > wide[0].width, 'stacking widens the first preview')
  assert.ok(Math.abs(narrow[0].width - narrow[0].height * 16 / 9) < 2, 'the caption and metadata fit outside the picture')
  await page.getByRole('button', { name: /Legacy mixed pair/ }).click()
  await waitForDimensions(['640 × 360', '360 × 640'])
  await grid.evaluate(element => { element.style.width = '400px' })
  const mixed = await geometry()
  assert.ok(mixed[0].x < mixed[1].x, 'mixed images use the original order and stay side by side')
  assert.ok(Math.abs(centerY(mixed[0]) - centerY(mixed[1])) < 2, 'the mixed pair shares a vertical center')
  assert.ok(Math.abs(mixed[1].width - mixed[1].height * 9 / 16) < 2, 'the legacy portrait keeps its decoded ratio')
  await page.getByRole('button', { name: /Legacy portrait trio/ }).click()
  await waitForDimensions(['360 × 640', '360 × 640', '360 × 640'])
  const trio = await geometry()
  assert.equal(trio.length, 3)
  assert.ok(Math.abs(trio[0].y - trio[1].y) < 1, 'three portrait cards share the first row')
  assert.ok(Math.abs(trio[1].y - trio[2].y) < 1, 'three portrait cards share the first row')
  assert.ok(trio[2].x > trio[1].x, 'the three portrait cards fill the width instead of leaving a half-empty second row')
  console.log('PASS result sheet: legacy dimensions, image fit, width-aware landscape pairs and dynamic portrait rows')

  // Batch delete + folder expansion: select whole history groups, not every
  // image row, so a thread with several versions disappears in one request.
  await page.goto(base)
  const batchSearch = page.getByRole('textbox', { name: '搜索提示词或模型…' })
  await batchSearch.fill('Archive record 16')
  const folder = page.locator('[data-history-group][data-has-versions]').first()
  await folder.waitFor()
  assert.equal(await folder.locator('[data-dsh-imagegen-history-main] svg').count(), 0, 'versioned titles have no folder icon')
  assert.equal(await folder.locator('[data-history-expand]').count(), 0)
  const more = folder.locator('[data-history-actions-toggle]')
  const folderExpand = page.locator('[role="menu"] [data-history-expand]')
  const folderVersions = folder.locator('[data-iteration-versions]')
  const versionsBefore = await folderVersions.count()
  await more.click()
  await folderExpand.click()
  await page.waitForTimeout(120)
  assert.equal(await folderVersions.count(), versionsBefore === 1 ? 0 : 1, 'folder versions collapse and expand')
  if (versionsBefore === 0) {
    await more.click()
    await folderExpand.click()
    await page.waitForTimeout(120)
  }
  await batchSearch.clear()
  await page.locator('[data-history-group]').nth(1).waitFor()
  await page.locator('[data-history-batch]').click()
  await page.locator('[data-history-bulk-bar]').waitFor()
  const groupRows = page.locator('[data-history-group]')
  await groupRows.nth(0).locator('[data-history-group-select]').check()
  await groupRows.nth(1).locator('[data-history-group-select]').check()
  const selectedKeys = await groupRows.evaluateAll(elements => elements
    .filter(element => element.querySelector('[data-history-group-select]:checked'))
    .map(element => element.getAttribute('data-history-group')))
  assert.equal(selectedKeys.length, 2)
  assert.ok((await page.locator('[data-history-bulk-bar]').innerText()).includes('已选 2 个'))
  page.once('dialog', dialog => { void dialog.accept() })
  const removed = page.waitForResponse(response => response.url().endsWith('/history/remove') && response.request().postDataJSON()?.ids?.length >= 2)
  await page.getByRole('button', { name: '删除选中', exact: true }).click()
  await removed
  await page.waitForFunction(keys => keys.every(key => ![...document.querySelectorAll('[data-history-group]')].some(element => element.getAttribute('data-history-group') === key)), selectedKeys)
  assert.equal(await page.locator('[data-history-bulk-bar]').count(), 0, 'batch mode closes after deletion')
  assert.deepEqual(errors, [])
  await page.screenshot({ path: fileURLToPath(new URL('../.test-artifacts/history-batch-delete.png', import.meta.url)) })
  console.log('PASS history batch delete Chromium: folder expansion, multi-group selection and one-shot removal')

  // Category cards enter with compositor-only motion and honor reduced motion.
  const post = async (path, body) => (await (await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json())
  const motionCategory = await post('/api/dsh-imagegen/history/categories', { op: 'create', name: '动效' })
  await post('/api/dsh-imagegen/history/assign', { ids: ['text-a'], categoryId: motionCategory.category.id })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto(base)
  const motionCaret = page.locator(`[data-history-category-caret="${motionCategory.category.id}"]`)
  await motionCaret.click()
  await page.waitForFunction(() => document.querySelector('[data-history-category-cards]')?.getAnimations().length > 0)
  const motion = await page.locator('[data-history-category-cards]').evaluate(element => {
    const animation = element.getAnimations()[0]
    animation.pause()
    animation.currentTime = 0
    const first = getComputedStyle(element).opacity
    animation.finish()
    return { first, last: getComputedStyle(element).opacity, layout: animation.effect.getKeyframes().some(frame => 'clipPath' in frame || 'height' in frame) }
  })
  assert.equal(motion.first, '0', 'category cards fade in')
  assert.equal(motion.last, '1')
  assert.equal(motion.layout, false, 'the reveal does not animate layout properties')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.locator('[data-history-category-all]').click()
  await motionCaret.click()
  await page.waitForTimeout(20)
  assert.equal(await page.locator('[data-history-category-cards]').evaluate(element => element.getAnimations().length), 0, 'reduced motion skips the reveal')
} catch (error) {
  if (page) { mkdirSync(new URL('../.test-artifacts', import.meta.url), { recursive: true }); await page.screenshot({ path: fileURLToPath(new URL('../.test-artifacts/history-failure.png', import.meta.url)) }) }
  throw error
} finally { await browser?.close(); await new Promise(resolve => server.close(resolve)) }
