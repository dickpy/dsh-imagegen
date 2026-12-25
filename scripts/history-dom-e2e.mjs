import assert from 'node:assert/strict'
import { JSDOM, VirtualConsole } from 'jsdom'
import { addPaginatedHistory, startHistoryFixture } from './history-fixture.mjs'

const { server, base, assets, entries, delays, settingsMutations } = await startHistoryFixture()
let page
async function openPage(savedSelection, seedLive = false, settings = false) {
  const errors = [], console = new VirtualConsole()
  const removals = []
  console.on('jsdomError', error => errors.push(error.message))
  const dom = await JSDOM.fromURL(settings ? `${base}/?settings` : base, {
    resources: 'usable', runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: console,
    beforeParse(window) {
      window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
      window.fetch = async (url, init) => {
        if (new URL(url, base).pathname.endsWith('/history/remove')) removals.push(JSON.parse(init.body).ids)
        const response = await fetch(new URL(url, base), init)
        response.blob = async () => new window.Blob([await response.arrayBuffer()], { type: response.headers.get('content-type') ?? '' })
        return response
      }
      if (savedSelection) window.localStorage.setItem('dsh-imagegen:history-selection:v1', savedSelection)
      if (seedLive) window.sessionStorage.setItem('dsh-imagegen:studio-runs:v1', JSON.stringify({
        text: { id: 'live-run', mode: 'text', prompt: 'Latest live task', sourceTaskId: 'live', slots: [{ id: 'live:0', taskId: 'live', imageIndex: 0, model: 'gpt-image-2', channelId: 'one', status: 'completed' }] }, edit: null,
      }))
    },
  })
  const { window } = dom, document = window.document
  const waitFor = async (predicate, label) => {
    const deadline = Date.now() + 4000
    while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(predicate(), `${label}; errors=${JSON.stringify(errors)}; visible=${document.body.textContent?.slice(-1800)}`)
  }
  const click = element => { assert.ok(element, 'target exists'); element.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) }
  const button = text => [...document.querySelectorAll('button')].find(element => element.textContent === text)
  const history = id => [...document.querySelectorAll('[data-dsh-imagegen-history-main]')].find(element => element.textContent.includes(`History ${id}`))
  const images = () => [...document.querySelectorAll('[data-result-preview-grid] img')]
  const expectImage = async id => {
    await waitFor(() => images().some(image => image.src.endsWith(assets[id].toString('base64'))), `selected ${id} pixels are shown`)
    assert.equal(images().length, 1)
  }
  return { dom, window, document, waitFor, click, button, history, images, expectImage, errors, removals }
}

try {
  page = await openPage(undefined, true)
  await page.expectImage('live')
  await page.waitFor(() => JSON.parse(page.window.localStorage.getItem('dsh-imagegen:history-selection:v1'))?.ids?.text === 'live-history', 'completed live board remembers its durable history identity')
  const liveBoard = () => page.document.querySelector('[data-studio-run]')
  const liveRow = () => [...page.document.querySelectorAll('[data-dsh-imagegen-history-main]')].find(element => element.textContent.includes('Saved live task'))
  const resultMenu = () => liveBoard()?.querySelector('[data-result-menu]')
  const continueEdit = () => page.document.querySelector('[data-image-action-menu] [data-menu-action="edit"]')
  page.click(resultMenu())
  await page.waitFor(continueEdit, 'the live board exposes Continue Editing in its result menu')
  page.click(page.history('text-a'))
  await page.expectImage('text-a')
  assert.equal(liveBoard(), null, 'another record owns the canvas while the live board waits in memory')
  page.click(liveRow())
  await page.expectImage('live')
  page.click(resultMenu())
  await page.waitFor(continueEdit, '#91: selecting the board record restores Continue Editing')
  const liveRestart = await openPage(page.window.localStorage.getItem('dsh-imagegen:history-selection:v1'))
  await liveRestart.expectImage('live')
  assert.equal(liveRestart.document.querySelector('[data-studio-run]'), null, 'a full restart recovers outputs from durable history without a session board')
  assert.deepEqual(liveRestart.errors, [])
  liveRestart.dom.window.close()
  await page.waitFor(() => page.history('text-a'), 'history portal mounts in the native sidebar')
  const region = page.document.querySelector('.host_regionArea')
  assert.equal(page.document.querySelector('[data-dsh-imagegen-history-host]').parentElement, region, 'the history surface lives in the workspace region')
  const nativeButton = page.document.querySelector('.host_newSession')
  page.click(nativeButton)
  assert.equal(page.window.nativeSessions, 1, 'the native action retains its own click behavior')
  const wrapper = page.document.createElement('section')
  page.document.querySelector('.host_newSessionRow').before(wrapper); wrapper.append(page.document.querySelector('.host_newSessionRow'))
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(page.document.querySelectorAll('[data-dsh-imagegen-history-host]').length, 1, 'observer repair never duplicates the history surface')
  assert.equal(page.document.querySelector('[data-dsh-imagegen-history-host]').parentElement, region, 'a rewrapped native action never moves the history surface')

  delays.set('text-a', 250)
  page.click(page.history('text-a'))
  await page.waitFor(() => page.document.querySelector('[data-history-loading]'), 'history loads explicitly')
  assert.equal(page.images().length, 0, 'the old board is cleared before hydration')
  assert.equal(page.document.querySelector('[data-studio-run]'), null)
  await page.expectImage('text-a')
  assert.equal(page.history('text-a').closest('[data-history-group]').querySelector('time').dateTime, new Date(entries[0].createdAt).toISOString())
  // Many providers never send revisedPrompt. Persisted original input must
  // remain copyable; Chromium can expose clipboard.writeText but deny writes.
  let fallbackCopy = ''
  Object.defineProperty(page.window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async () => { throw new Error('Clipboard permission denied') } },
  })
  page.document.execCommand = command => {
    assert.equal(command, 'copy')
    fallbackCopy = page.document.activeElement.value
    return true
  }
  page.click(page.images()[0])
  const copyButton = () => page.document.querySelector('[data-copy-preview-prompt]')
  await page.waitFor(copyButton, 'history preview exposes Copy for a record without revisedPrompt')
  page.click(page.history('text-b'))
  await page.expectImage('text-b')
  page.click(copyButton())
  await page.waitFor(() => fallbackCopy === entries[0].prompt, 'rejected Clipboard API falls back to copying the exact original prompt')
  await page.waitFor(() => copyButton().textContent === '已复制', 'copy success is reported only when it succeeds')
  page.document.execCommand = () => false
  page.click(copyButton())
  await page.waitFor(() => page.document.querySelector('[role=dialog] [role=alert]'), 'two denied writes expose manual copy')
  assert.equal(page.document.querySelector('[role=dialog] textarea').value, entries[0].prompt)
  page.click(page.document.querySelector('[role=dialog] button[aria-label="关闭"]'))


  page.click(page.history('text-a'))
  await page.waitFor(() => page.document.querySelector('[data-history-loading]'), 'slow first selection is pending')
  page.click(page.history('text-b'))
  await page.expectImage('text-b')
  await new Promise(resolve => setTimeout(resolve, 300))
  await page.expectImage('text-b')
  assert.equal(page.history('text-b').getAttribute('aria-current'), 'true', 'a stale response cannot replace the new selection')

  page.click(page.history('edit'))
  await page.expectImage('edit')
  page.click(page.button('文生图'))
  await page.expectImage('text-b')
  assert.equal(page.history('text-b').getAttribute('aria-current'), 'true')
  page.click(page.button('图生图'))
  await page.expectImage('edit')
  await new Promise(resolve => setTimeout(resolve, 20))
  const saved = page.window.localStorage.getItem('dsh-imagegen:history-selection:v1')
  assert.deepEqual(JSON.parse(saved), { mode: 'edit', ids: { text: 'text-b', edit: 'edit' } })
  assert.ok(!saved.includes('base64') && !saved.includes('History '))
  assert.deepEqual(page.errors, [])
  page.dom.window.close()

  // A fresh document has no live queue board or image bytes in session storage.
  page = await openPage(saved)
  await page.expectImage('edit')
  assert.equal(page.history('edit').getAttribute('aria-current'), 'true')
  page.click(page.button('文生图'))
  await page.expectImage('text-b')
  page.click(page.history('text-a'))
  await page.waitFor(() => page.document.querySelector('[data-history-loading]'), 'text is pending while switching modes')
  page.click(page.history('edit'))
  await page.expectImage('edit')
  page.click(page.button('文生图'))
  await page.expectImage('text-a')

  page.click(page.history('missing'))
  await page.waitFor(() => page.document.querySelector('[role=alert]'), 'a failed history read is reported')
  assert.equal(page.images().length, 0, 'failed hydration cannot show a different task image')
  page.click(page.history('text-a'))
  await page.waitFor(() => page.document.querySelector('[data-history-loading]'), 'history is pending before reset')
  page.click(page.document.querySelector('[data-history-new]'))
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(page.images().length, 0, 'new creation cancels the old hydration')
  assert.equal(page.document.querySelector('[data-dsh-imagegen-history-main][aria-current=true]'), null)
  assert.deepEqual(page.errors, [])
  console.log('PASS history DOM E2E: exact record pixels, independent mode selection, async races, fresh-document recovery, failures, reset, timestamps and native sidebar wrapper repair')
  page.dom.window.close()

  // A filtered, unfiled iteration still owns its hidden parent. Even accepting
  // every confirmation must not delete an invisible version through either action.
  const parent = entries[0]
  entries.unshift({ ...parent, id: 'crop', size: '1:1', parentId: parent.id, threadId: parent.id })
  page = await openPage()
  const thread = () => page.document.querySelector(`[data-history-group="thread:${parent.id}"]`)
  await page.waitFor(thread, 'unfiled iteration grouped with parent')
  page.click(page.document.querySelector('button[data-dsh-select][aria-label="比例筛选"]'))
  const square = () => page.document.querySelector('[data-dsh-select-menu] [role="option"][title="1:1"]')
  await page.waitFor(square, 'square filter is available')
  page.click(square())
  await page.waitFor(() => thread()?.dataset.historyEntryIds === 'crop', 'only the edited version is visible')
  const warnings = []
  page.window.alert = text => warnings.push(text)
  page.window.confirm = () => true
  page.click(thread().querySelector('[data-history-delete]'))
  assert.deepEqual(page.removals, [], 'single delete must not include a hidden parent')
  page.click(page.document.querySelector('[aria-label="批量选择"]'))
  await page.waitFor(() => thread().querySelector('[data-history-group-select]'), 'selection enabled')
  page.click(thread().querySelector('[data-history-group-select]'))
  const deleteSelected = () => page.document.querySelector('[data-history-bulk-bar] button[data-danger]')
  await page.waitFor(() => !deleteSelected().disabled, 'filtered group selected')
  page.click(deleteSelected())
  assert.deepEqual(page.removals, [], 'bulk delete must not include a hidden parent')
  assert.equal(warnings.length, 2)
  for (const text of warnings) assert.match(text, /1 条记录.*未删除/)
  assert.deepEqual(page.errors, [])
  page.dom.window.close()
  entries.shift()
  console.log('PASS filtered history DOM E2E: no requests for groups with hidden versions')

  addPaginatedHistory(entries)
  page = await openPage()
  const pagination = () => page.document.querySelector('nav[aria-label="历史记录分页"]')
  const pageNumber = () => pagination()?.querySelector('input')
  const pageButton = name => pagination()?.querySelector(`button[aria-label="${name}"]`)
  const rowCount = () => page.document.querySelectorAll('[data-dsh-imagegen-history-main]').length
  await page.waitFor(pagination, 'history pagination appears when there are more than 10 groups')
  assert.equal(rowCount(), 10)
  assert.equal(pageButton('上一页').disabled, true)
  page.click(pageButton('下一页'))
  await page.waitFor(() => pageNumber().value === '2', 'next page is selected')
  assert.equal(rowCount(), 10)
  pageNumber().value = '3'
  pageNumber().form.requestSubmit()
  await page.waitFor(() => pageNumber().value === '3' && rowCount() === 1, 'jump reaches the last page')
  assert.equal(pageButton('下一页').disabled, true)
  assert.equal(page.document.querySelectorAll('[data-iteration-version]').length, 2, 'all versions stay in one history group')
  const oldest = () => page.document.querySelector('[data-dsh-imagegen-history-main]')
  assert.match(oldest().textContent, /Archive record 16/)
  page.click(page.document.querySelector('[data-iteration-version="archive-16"]'))
  await page.expectImage('text-b')
  const archivedSelection = page.window.localStorage.getItem('dsh-imagegen:history-selection:v1')
  page.dom.window.close()
  page = await openPage(archivedSelection)
  await page.expectImage('text-b')
  assert.equal(pageNumber().value, '3')
  assert.equal(oldest().getAttribute('aria-current'), 'true', 'restoration opens the selected record’s page')
  page.dom.window.confirm = () => false
  page.click(page.document.querySelector('[data-history-list] button[aria-label="删除"]'))
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(rowCount(), 1, 'cancelling the delete confirmation keeps the group')
  assert.deepEqual(page.removals, [])
  let deleteConfirms = 0
  page.dom.window.confirm = () => { deleteConfirms += 1; return true }
  page.click(page.document.querySelector('[data-history-list] button[aria-label="删除"]'))
  await page.waitFor(() => pageNumber().value === '2' && rowCount() === 10, 'deleting the last group clamps the current page')
  assert.equal(deleteConfirms, 1, 'deleting a history group asks for confirmation first')
  assert.deepEqual(page.removals, [['archive-16', 'archive-16-edit']])
  assert.equal(pageButton('下一页').disabled, true)
  assert.deepEqual(page.errors, [])
  console.log('PASS history pagination DOM E2E: grouped rows, navigation, page jump, restart and last-page deletion')
  page.dom.window.close()

  page = await openPage(undefined, false, true)
  const senseButton = () => [...page.document.querySelectorAll('button')].find(button => button.textContent.includes('SenseNova relay'))
  await page.waitFor(senseButton, 'real settings card loads through the settings bridge')
  page.click(senseButton())
  await page.waitFor(() => page.document.querySelector('[data-watermark-hint]'), 'SenseNova capability controls appear')
  assert.match(page.document.querySelector('[data-watermark-hint]').textContent, /SenseNova image/)
  const checkbox = text => [...page.document.querySelectorAll('label')].find(label => label.textContent === text)?.querySelector('input')
  page.click(checkbox('图片添加「AI 生成」水印'))
  page.click(checkbox('上游自动优化提示词'))
  const extraBodyInput = page.document.querySelector('textarea[aria-label="额外请求参数（JSON）"]')
  extraBodyInput.closest('details').open = true
  const inputExtraBody = text => {
    const setValue = Object.getOwnPropertyDescriptor(page.window.HTMLTextAreaElement.prototype, 'value').set
    setValue.call(extraBodyInput, text)
    extraBodyInput.dispatchEvent(new page.window.Event('input', { bubbles: true }))
  }
  inputExtraBody('{"model":"ignored"}')
  page.click(page.button('应用 JSON 参数'))
  await page.waitFor(() => extraBodyInput.getAttribute('aria-invalid') === 'true', 'managed fields are rejected by the editor')
  inputExtraBody('{"resolution":"2K","image_size":null,"watermark":false}')
  page.click(page.button('应用 JSON 参数'))
  page.click(page.document.querySelector('[role=dialog] button[aria-label="关闭"]'))
  page.click(page.button('保存'))
  await page.waitFor(() => settingsMutations.some(batch => batch.ops.some(op => op.path[0] === 'channels' && op.value[0].watermark === false && op.value[0].promptExtend === false && op.value[0].extraBody?.resolution === '2K' && op.value[0].extraBody.image_size === null && op.value[0].extraBody.watermark === false)), 'channel preferences persist through the actual controller and HTTP bridge')
  assert.deepEqual(page.errors, [])
  console.log('PASS channel settings DOM E2E: SenseNova capability controls and both preferences persist through the settings bridge')
} finally { page?.dom.window.close(); await new Promise(resolve => server.close(resolve)) }
