import assert from 'node:assert/strict'
import { JSDOM, VirtualConsole } from 'jsdom'
import { startHistoryFixture } from './history-fixture.mjs'

const { server, base, assets, entries, delays, settingsMutations, requests } = await startHistoryFixture()
let page
async function openPage(savedSelection, seedLive = false, settings = false) {
  const errors = [], console = new VirtualConsole()
  console.on('jsdomError', error => errors.push(error.message))
  const dom = await JSDOM.fromURL(settings ? `${base}/?settings` : base, {
    resources: 'usable', runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: console,
    beforeParse(window) {
      window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
      window.fetch = async (url, init) => {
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
  /** Result actions live in the image's right-click menu. */
  const openResultMenu = async action => {
    const image = document.querySelector('[data-result-preview-grid] img')
    assert.ok(image, 'a result image is on screen')
    image.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 60 }))
    await waitFor(() => document.querySelector(`[data-image-action-menu] [data-menu-action="${action}"]`), `${action} menu item appears`)
    click(document.querySelector(`[data-image-action-menu] [data-menu-action="${action}"]`))
  }
  const history = id => [...document.querySelectorAll('[data-dsh-imagegen-history-main]')].find(element => element.textContent.includes(`History ${id}`))
  const images = () => [...document.querySelectorAll('[data-result-preview-grid] img')]
  const expectImage = async id => {
    await waitFor(() => images().some(image => image.src.endsWith(assets[id].toString('base64'))), `selected ${id} pixels are shown`)
    assert.equal(images().length, 1)
  }
  return { dom, window, document, waitFor, click, button, openResultMenu, history, images, expectImage, errors }
}

try {
  const child = entries.find(entry => entry.id === 'edit')
  child.parentId = 'text-a'; child.parentImageIndex = 0; child.threadId = 'text-a'
  child.refs = [{ url: '/history/image/text-a.png', mime: 'image/png' }]
  child.model = 'gpt-image-2'; child.channelId = 'two'
  page = await openPage(JSON.stringify({ mode: 'edit', ids: { text: null, edit: 'edit' } }))
  await page.expectImage('edit')
  await page.waitFor(() => page.document.querySelector('[data-edit-reference] img'), 'reload restores reference pixels')
  assert.ok(page.document.querySelector('[data-edit-reference] img').src.endsWith(assets['text-a'].toString('base64')))
  assert.equal(page.document.querySelector('textarea').value, child.prompt)
  assert.ok(page.document.querySelector('[data-iteration-versions]'), 'history groups a thread')
  await page.openResultMenu('edit')
  await page.waitFor(() => page.document.querySelector('[data-edit-reference] img').src.endsWith(assets.edit.toString('base64')), 'continue editing uses the output, not its input')
  const textarea = page.document.querySelector('textarea')
  assert.equal(textarea.value, '', 'new edit instruction is independent of the original prompt')
  const setter = Object.getOwnPropertyDescriptor(page.window.HTMLTextAreaElement.prototype, 'value').set
  setter.call(textarea, 'add fog')
  textarea.dispatchEvent(new page.window.Event('input', { bubbles: true }))
  page.click(page.button('开始生成'))
  await page.waitFor(() => requests.length > 0, 'next round submits')
  assert.equal(requests[0].mode, 'edit')
  assert.equal(requests[0].parentId, 'edit')
  assert.equal(requests[0].parentImageIndex, 0)
  assert.equal(requests[0].model, 'gpt-image-2')
  assert.equal(requests[0].channelId, 'two')
  assert.equal(requests[0].quality, '2k')
  assert.equal(requests[0].size, '16:9')
  assert.ok(requests[0].image.endsWith(assets.edit.toString('base64')))
  assert.equal(requests[0].mask, undefined)
  assert.deepEqual(page.errors, [])
  page.dom.window.close()
  page = await openPage()
  await page.waitFor(() => page.document.querySelector('[data-iteration-version="text-a"]'), 'root version remains selectable')
  page.click(page.document.querySelector('[data-iteration-version="text-a"]'))
  await page.expectImage('text-a')
  const activeVersion = page.document.querySelector('[data-iteration-version][aria-pressed=true]')
  assert.equal(activeVersion.dataset.iterationVersion, 'text-a')
  assert.equal(activeVersion.textContent, 'V1')
  await page.openResultMenu('edit')
  await page.waitFor(() => page.document.querySelector('[data-edit-reference] img'), 'branch reference loaded')
  assert.ok(page.document.querySelector('[data-edit-reference] img').src.endsWith(assets['text-a'].toString('base64')))
  assert.deepEqual(page.errors, [])
  console.log('PASS iteration DOM E2E: reload inputs, thread grouping, per-version branch, continue output, inherited parameters and exact parent submission')
  page.dom.window.close()

  // Start with a valid input and an output just over the reference limit.
  // The old input must never be submitted by an unconfirmed Generate click.
  const limit = 10 * 1024 * 1024
  assets.edit = Buffer.alloc(limit + 1, 33)
  const selection = JSON.stringify({ mode: 'edit', ids: { text: null, edit: 'edit' } })
  page = await openPage(selection)
  await page.expectImage('edit')
  const input = () => page.document.querySelector('[data-edit-reference] img')
  await page.waitFor(input, 'input restored before failed replacement')
  await page.openResultMenu('edit')
  await page.waitFor(() => page.document.querySelector('[role=alert]'), 'failed replacement is visible')
  assert.ok(input().src.endsWith(assets['text-a'].toString('base64')))
  assert.equal(page.document.querySelector('textarea').value, child.prompt)
  const before = requests.length
  const prompts = []
  page.window.confirm = message => { prompts.push(message); return false }
  page.click(page.button('开始生成'))
  assert.equal(prompts.length, 1)
  assert.match(prompts[0], /原有参考图/)
  assert.equal(requests.length, before)
  page.window.confirm = message => { prompts.push(message); return true }
  page.click(page.button('开始生成'))
  await page.waitFor(() => requests.length === before + 1, 'only the explicitly confirmed edit is submitted')
  assert.equal(prompts.length, 2)
  assert.ok(requests.at(-1).image.endsWith(assets['text-a'].toString('base64')))
  assert.deepEqual(page.errors, [])
  page.dom.window.close()

  assets.edit = Buffer.alloc(limit, 33)
  page = await openPage(selection)
  await page.expectImage('edit')
  await page.waitFor(input, 'old reference restored')
  await page.openResultMenu('edit')
  const exact = assets.edit.toString('base64')
  await page.waitFor(() => input()?.src.endsWith(exact), 'exact-limit image replaces the old input')
  assert.equal(page.document.querySelector('textarea').value, '')
  assert.equal(page.document.querySelector('[role=alert]'), null)
  assert.deepEqual(page.errors, [])
  console.log('PASS iteration DOM E2E: exact-limit replacement and explicit consent after an oversized output')
} finally { page?.dom.window.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
