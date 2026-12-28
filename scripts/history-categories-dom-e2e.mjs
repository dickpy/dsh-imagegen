/**
 * History asset-manager DOM E2E: fixed "素材管理" header, nested folders with
 * expand carets, drag-assign into a child, subtree counts, F2 rename, and
 * delete without deleting images.
 */
import assert from 'node:assert/strict'
import { JSDOM, VirtualConsole } from 'jsdom'
import { startHistoryFixture } from './history-fixture.mjs'

const fixture = await startHistoryFixture()
const { server, base, entries, categoryFailures, titleFailures, requests } = fixture

async function openPage() {
  const errors = []
  const vc = new VirtualConsole()
  vc.on('jsdomError', error => errors.push(error.message))
  const dom = await JSDOM.fromURL(`${base}/?takeover&staleCss`, {
    resources: 'usable',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(window) {
      window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
      window.fetch = async (url, init) => {
        const response = await fetch(new URL(url, base), init)
        response.blob = async () => new window.Blob([await response.arrayBuffer()], { type: response.headers.get('content-type') ?? '' })
        return response
      }
    },
  })
  const { window } = dom
  const document = window.document
  const waitFor = async (predicate, label) => {
    const deadline = Date.now() + 5000
    while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(predicate(), `${label}; errors=${JSON.stringify(errors)}; visible=${document.body.textContent?.slice(-1600)}`)
  }
  const click = element => { assert.ok(element, 'target exists'); element.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) }
  const setInput = (input, value) => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  }
  const submit = form => form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  const key = (element, value) => element.dispatchEvent(new window.KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true }))
  const drag = (element, dataTransfer) => {
    const event = new window.Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'dataTransfer', { value: dataTransfer })
    element.dispatchEvent(event)
  }
  const drop = (element, dataTransfer) => {
    for (const type of ['dragover', 'drop']) {
      const event = new window.Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'dataTransfer', { value: dataTransfer })
      element.dispatchEvent(event)
    }
  }
  return { dom, window, document, waitFor, click, setInput, submit, key, drag, drop, errors }
}

async function browseFolders(page) {
  const tab = () => page.document.querySelector('[data-history-folders]')
  await page.waitFor(tab, 'folder tab available')
  page.click(tab())
  await page.waitFor(() => tab().getAttribute('aria-pressed') === 'true', 'browse folders')
}

try {
  const page = await openPage()
  await page.waitFor(() => page.document.querySelector('[data-history-category-new]'), 'the asset manager section renders')
  assert.equal(page.document.querySelector('[data-history-categories-toggle]'), null, 'the 素材管理 header has no expand arrow')
  assert.doesNotMatch(page.document.querySelector('[data-history-categories]').textContent, /素材管理|Asset manager|Менеджер/)
  const categoryList = page.document.querySelector('[data-history-category-list]')
  const filters = page.document.querySelector('[data-history-category-filters]')
  const styles = page.document.querySelectorAll('style[data-plugin-css="@dickpy/dsh-imagegen/panel.module.css"]')
  assert.equal(styles.length, 1)
  assert.ok(styles[0].textContent.includes(filters.className), 'replace stale sidebar styles after a plugin update')
  assert.ok(filters.firstElementChild.querySelector('[data-history-category-all]'))
  assert.ok(filters.children[1].querySelector('[data-history-category-uncategorized]'))
  assert.ok(filters.nextElementSibling.querySelector('[data-history-category-new]'))
  assert.equal(filters.nextElementSibling.nextElementSibling, categoryList)

  page.click(filters.querySelector('[data-history-folders]'))
  // Root category.
  page.click(page.document.querySelector('[data-history-category-new]'))
  await page.waitFor(() => page.document.querySelector('[data-history-category-draft] input'), 'the new-category input appears')
  const draft = page.document.querySelector('[data-history-category-draft]')
  page.setInput(draft.querySelector('input'), '角色')
  page.click(draft.querySelector('button'))
  await page.waitFor(() => page.document.querySelector('[data-history-category="cat-1"]'), 'the root category is created')
  const rootRow = page.document.querySelector('[data-history-category="cat-1"]').parentElement
  assert.equal(rootRow.getAttribute('data-depth'), '0')
  assert.ok(rootRow.querySelector('[data-history-category-caret]').disabled, 'an empty folder keeps a disabled arrow')
  assert.ok(page.document.querySelectorAll('[data-dsh-imagegen-history-main]').length > 0, 'history cards stay visible after creating a category')

  // Select the root and create a child under it.
  page.click(page.document.querySelector('[data-history-category="cat-1"]'))
  await page.waitFor(() => page.document.querySelector('[data-history-category="cat-1"]').closest('[data-active]') !== null, 'the root category is selected')
  assert.equal(page.document.querySelector('[data-history-category-new]').textContent, '新建分类')
  page.click(page.document.querySelector('[data-history-category-new]'))
  await page.waitFor(() => page.document.querySelector('[data-history-category-draft] input'), 'a second root draft opens')
  const secondDraft = page.document.querySelector('[data-history-category-draft]')
  assert.equal(categoryList.firstElementChild, secondDraft)
  page.setInput(secondDraft.querySelector('input'), '子类')
  page.key(secondDraft.querySelector('input'), 'Enter')
  await page.waitFor(() => page.document.querySelector('[data-history-category="cat-2"]'), 'the second category is created')
  assert.equal(page.document.querySelector('[data-history-category="cat-2"]').parentElement.getAttribute('data-depth'), '0')
  const legacyChild = fixture.categories.find(item => item.id === 'cat-2')
  assert.equal(legacyChild.parentId, undefined)
  legacyChild.parentId = 'cat-1'

  entries[1].categoryId = 'cat-1'
  entries[2].categoryId = 'cat-2'
  entries[0].comparisonId = 'category-filter-group'
  entries[0].comparisonModels = ['gpt-image-2', 'other-model', 'comparison-only-alias']
  entries[1].comparisonId = 'category-filter-group'
  entries[1].comparisonModels = ['model-in-category', 'other-model']
  entries[2].comparisonId = 'category-filter-group'
  entries[2].comparisonModels = ['model-other']
  entries[1].model = 'model-in-category'
  entries[2].model = 'model-other'
  entries[1].size = '4:3'
  entries[2].size = '16:9'
  entries[2].images = [
    { url: '/history/image/text-a.png', mime: 'image/png' },
    { url: '/history/image/text-b.png', mime: 'image/png' },
    { url: '/history/image/edit.png', mime: 'image/png' },
  ]
  page.dom.window.close()
  const filteredPage = await openPage()
  await browseFolders(filteredPage)
  await filteredPage.waitFor(() => filteredPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length === 4, 'Folders shows expanded category cards and the two unfiled records')
  assert.equal(filteredPage.document.querySelector('[data-history-category="cat-2"] .tJ0XhW_historyCategoryCount, [data-history-category="cat-2"]')?.textContent?.endsWith('1'), true, 'category counts tasks, not images')
  assert.equal(filteredPage.document.querySelector('[data-history-category-all]')?.textContent, '全部3', 'All counts task groups, not images')
  filteredPage.click(filteredPage.document.querySelector('[data-history-category="cat-1"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelectorAll('[data-history-list] > [data-history-group]').length === 0, 'selecting the parent does not reveal filed cards')
  filteredPage.click(filteredPage.document.querySelector('[data-history-category-all]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelector('[data-history-category-all]').getAttribute('aria-pressed') === 'true', 'All is selected before filtering folder cards')
  await browseFolders(filteredPage)
  filteredPage.click(filteredPage.document.querySelector('[data-history-category-caret="cat-1"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelector('[data-history-category-cards="cat-1"] [data-history-title]'), 'the parent category opens for filtered search')
  const firstCategoryTitle = filteredPage.document.querySelector('[data-history-category-cards="cat-1"] [data-history-title]').textContent
  filteredPage.setInput(filteredPage.document.querySelector('[data-history-search]'), firstCategoryTitle)
  await filteredPage.waitFor(() => filteredPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length >= 1, 'search keeps matching category records')
  filteredPage.click(filteredPage.document.querySelector('button[data-dsh-select][aria-label="模型筛选"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"][title="other-model"]'), 'the model menu includes the other model')
  filteredPage.click(filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"][title="other-model"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length >= 1, 'category, search and model keep matching records')
  filteredPage.click(filteredPage.document.querySelector('button[data-dsh-select][aria-label="模型筛选"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"]:first-child'), 'the model menu opens')
  filteredPage.click(filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"]:first-child'))
  filteredPage.setInput(filteredPage.document.querySelector('[data-history-search]'), '')
  await filteredPage.waitFor(() => filteredPage.document.querySelectorAll('[data-history-list] > [data-history-group]').length === 0, 'clearing search keeps the selected folder closed')
  filteredPage.click(filteredPage.document.querySelector('button[data-dsh-select][aria-label="模型筛选"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"][title="other-model"]'), 'the model menu opens')
  filteredPage.click(filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"][title="other-model"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelectorAll('[data-history-list] > [data-history-group]').length === 0, 'model filtering keeps the selected folder closed')
  filteredPage.click(filteredPage.document.querySelector('button[data-dsh-select][aria-label="模型筛选"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"]:first-child'), 'the model menu opens')
  filteredPage.click(filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"]:first-child'))
  filteredPage.click(filteredPage.document.querySelector('button[data-dsh-select][aria-label="比例筛选"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"][title="4:3"]'), 'the ratio menu opens')
  filteredPage.click(filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"][title="4:3"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelectorAll('[data-history-list] > [data-history-group]').length === 0, 'ratio filtering keeps the selected folder closed')
  filteredPage.click(filteredPage.document.querySelector('button[data-dsh-select][aria-label="比例筛选"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"]:first-child'), 'the ratio menu opens')
  filteredPage.click(filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"]:first-child'))
  filteredPage.click(filteredPage.document.querySelector('[data-history-category-all]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelector('[data-history-category-caret="cat-1"]').getAttribute('aria-expanded') === 'false', 'All folds the category tree')
  assert.equal(filteredPage.document.querySelectorAll('[data-history-list] > [data-history-group]').length, 3, 'All shows every task group')
  filteredPage.click(filteredPage.document.querySelector('[data-history-category-caret="cat-1"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelector('[data-history-category-caret="cat-2"]'), 'the child folder reopens')
  filteredPage.click(filteredPage.document.querySelector('[data-history-category-caret="cat-2"]'))
  filteredPage.setInput(filteredPage.document.querySelector('[data-history-search]'), 'no folder match')
  await filteredPage.waitFor(() => filteredPage.document.querySelectorAll('[data-history-category-cards] [data-history-group]').length === 0, 'search filters category cards')
  await filteredPage.waitFor(() => (filteredPage.document.body.textContent ?? '').includes('没有匹配'), 'filtered category reports no matches')
  filteredPage.setInput(filteredPage.document.querySelector('[data-history-search]'), '')
  filteredPage.click(filteredPage.document.querySelector('[data-history-category-all]'))

  // Generating inside a selected folder files the new task into it.
  const promptBox = filteredPage.document.querySelector('textarea[placeholder]')
  const setPrompt = (value) => {
    Object.getOwnPropertyDescriptor(filteredPage.window.HTMLTextAreaElement.prototype, 'value').set.call(promptBox, value)
    promptBox.dispatchEvent(new filteredPage.window.Event('input', { bubbles: true }))
  }
  setPrompt('分类内生成')
  filteredPage.click(filteredPage.document.querySelector('[data-history-category="cat-1"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelector('[data-history-category="cat-1"]').getAttribute('aria-pressed') === 'true', 'the target folder is selected')
  const generateButton = [...filteredPage.document.querySelectorAll('button')].find(button => button.textContent?.trim() === '开始生成')
  filteredPage.click(generateButton)
  await filteredPage.waitFor(() => requests.some(request => request.prompt === '分类内生成'), 'the folder generation is submitted')
  assert.equal(requests.find(request => request.prompt === '分类内生成')?.categoryId, 'cat-1', 'the new task lands in the selected folder: ' + JSON.stringify(requests.find(request => request.prompt === '分类内生成')))
  await filteredPage.waitFor(() => filteredPage.document.querySelector('[data-history-category-cards="cat-1"]'), 'submitting the task opens its target folder')

  // A blank click clears the folder; the next run goes to the normal list.
  const beforeBlank = [...filteredPage.document.querySelectorAll('[data-history-group]')]
  assert.ok(beforeBlank.length > 0, 'the selected folder shows its cards before deselection')
  filteredPage.click(filteredPage.document.querySelector('[data-history-list]'))
  await filteredPage.waitFor(() => !filteredPage.document.querySelector('[data-history-category][aria-pressed=true]'), 'blank space clears the folder selection')
  const afterBlank = [...filteredPage.document.querySelectorAll('[data-history-group]')]
  assert.deepEqual(afterBlank.map(node => node.getAttribute('data-history-group')), beforeBlank.map(node => node.getAttribute('data-history-group')))
  setPrompt('空白处生成')
  filteredPage.click(generateButton)
  await filteredPage.waitFor(() => requests.some(request => request.prompt === '空白处生成'), 'the root generation is submitted')
  assert.equal(requests.find(request => request.prompt === '空白处生成')?.categoryId, undefined, 'no folder id after deselecting')
  filteredPage.click(filteredPage.document.querySelector('button[data-dsh-select][aria-label="模型筛选"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"][title="comparison-only-alias"]'), 'the comparison-only alias is filterable')
  filteredPage.click(filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"][title="comparison-only-alias"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length === 1, 'a comparisonModels alias keeps its group')
  assert.ok([...filteredPage.document.querySelectorAll('[data-dsh-imagegen-history-main]')].some(row => /History text-a/.test(row.textContent)), 'the alias filter keeps the comparison entry')
  filteredPage.click(filteredPage.document.querySelector('button[data-dsh-select][aria-label="模型筛选"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"]:first-child'), 'the model menu opens')
  filteredPage.click(filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"]:first-child'))
  filteredPage.setInput(filteredPage.document.querySelector('[data-history-search]'), 'comparison-only-alias')
  await filteredPage.waitFor(() => filteredPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length === 1, 'All displays the matching comparison once')
  assert.ok([...filteredPage.document.querySelectorAll('[data-dsh-imagegen-history-main]')].some(row => /History text-a/.test(row.textContent)), 'the alias search keeps the comparison entry')
  filteredPage.setInput(filteredPage.document.querySelector('[data-history-search]'), '')
  await filteredPage.waitFor(() => filteredPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length === 3, 'clearing the alias search restores all groups')
  // Let the menu-close microtasks settle before the jsdom window is torn down.
  await new Promise(resolve => setTimeout(resolve, 500))
  filteredPage.dom.window.close()
  delete entries[0].comparisonId
  delete entries[0].comparisonModels
  delete entries[1].comparisonId
  delete entries[1].comparisonModels
  delete entries[2].comparisonId
  delete entries[2].comparisonModels
  entries[1].model = 'gpt-image-2'
  entries[2].model = 'gpt-image-2'
  entries[1].size = '16:9'
  entries[2].size = '16:9'
  let mutationPage = await openPage()
  await browseFolders(mutationPage)
  await mutationPage.waitFor(() => mutationPage.document.querySelectorAll('[data-history-list] > [data-history-group]').length === 3, 'filed cards leave the outer list')
  assert.equal(mutationPage.document.querySelectorAll('[data-history-category-cards="cat-1"] [data-history-group]').length, 1, 'the expanded parent shows its filed card')

  // Collapsing the parent hides the child; expanding restores it.
  mutationPage.click(mutationPage.document.querySelector('[data-history-category="cat-1"]').parentElement.querySelector('[data-history-category-caret]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category="cat-2"]') === null, 'collapsing the parent hides the child')
  mutationPage.click(mutationPage.document.querySelector('[data-history-category="cat-1"]').parentElement.querySelector('[data-history-category-caret]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category="cat-2"]'), 'expanding the parent shows the child again')
  assert.equal(mutationPage.document.querySelector('[data-history-category="cat-1"]').getAttribute('aria-pressed'), 'true', 'opening a folder selects it')

  // Drag a history card into the child; the parent count includes the subtree.
  mutationPage.click(mutationPage.document.querySelector('[data-history-category-all]'))
  await mutationPage.waitFor(() => !mutationPage.document.querySelector('[data-history-category="cat-2"]'), 'clicking the active All button also collapses folders')
  mutationPage.dom.window.close()
  mutationPage = await openPage()
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category="cat-2"]') && mutationPage.document.querySelector('[data-history-entry-ids="missing"]'), 'existing nested folders still support dragging')
  const card = mutationPage.document.querySelector('[data-history-entry-ids="missing"]')
  const dataTransfer = {
    types: ['application/x-dsh-imagegen-history'],
    effectAllowed: '',
    dropEffect: '',
    data: new Map(),
    setData(type, value) { this.data.set(type, value) },
    getData(type) { return this.data.get(type) ?? '' },
  }
  mutationPage.drag(card, dataTransfer)
  const childRowLive = mutationPage.document.querySelector('[data-history-category="cat-2"]').parentElement
  const childCaretSlot = childRowLive.firstElementChild
  mutationPage.drop(childRowLive, dataTransfer)
  await mutationPage.waitFor(() => entries.filter(entry => entry.categoryId === 'cat-2').length === 2, 'the dragged history row is assigned to the child')
  await mutationPage.waitFor(() => !mutationPage.document.querySelector('[data-history-category-new]').disabled, 'assignment completes')
  assert.equal(mutationPage.document.querySelector('[data-history-category-all]').getAttribute('aria-pressed'), 'true')
  assert.ok(mutationPage.document.querySelector('[data-history-category="cat-1"]').textContent.includes('3'), 'the parent count includes the child subtree')
  mutationPage.click(childCaretSlot)
  await mutationPage.waitFor(() => mutationPage.document.querySelectorAll('[data-history-category-cards="cat-2"] [data-history-group]').length === 2, 'the filed cards render inside the child folder')
  assert.equal(mutationPage.document.querySelector('[data-history-category="cat-2"]').getAttribute('aria-pressed'), 'true', 'opening a child selects it')
  assert.equal(mutationPage.document.querySelectorAll('[data-history-category-cards="cat-2"] [data-dsh-imagegen-history-main]').length, 2, 'folder cards keep the normal card controls')
  const parentFolderCaret = mutationPage.document.querySelector('[data-history-category-caret="cat-1"]')
  mutationPage.click(parentFolderCaret)
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category="cat-2"]') === null, 'the parent closes')
  mutationPage.click(parentFolderCaret)
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category="cat-2"]'), 'the parent reopens with another folder still expanded')
  assert.equal(mutationPage.document.querySelectorAll('[data-history-category-cards="cat-2"] [data-history-group]').length, 2)
  mutationPage.click(mutationPage.document.querySelector('[data-history-category-uncategorized]'))
  await mutationPage.waitFor(() => !mutationPage.document.querySelector('[data-history-category="cat-2"]'), 'Uncategorized folds the tree')
  mutationPage.click(mutationPage.document.querySelector('[data-history-category-all]'))
  mutationPage.click(mutationPage.document.querySelector('[data-history-category-caret="cat-1"]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category-caret="cat-2"]')?.getAttribute('aria-expanded') === 'false', 'the nested folder stays closed')
  assert.equal(mutationPage.document.querySelector('[data-history-category-cards="cat-2"]'), null)
  mutationPage.click(mutationPage.document.querySelector('[data-history-category="cat-2"]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category="cat-2"]').getAttribute('aria-pressed') === 'true', 'the folder is selected')
  assert.equal(mutationPage.document.querySelector('[data-history-category-caret="cat-2"]').getAttribute('aria-expanded'), 'false')
  assert.equal(mutationPage.document.querySelector('[data-history-category-cards="cat-2"]'), null, 'selection alone keeps the cards closed')
  mutationPage.click(mutationPage.document.querySelector('[data-history-category-caret="cat-2"]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelectorAll('[data-history-list] > [data-history-group]').length === 0, 'opening the leaf keeps filed cards inside folders')

  // F2 on the selected child starts rename.
  mutationPage.click(mutationPage.document.querySelector('[data-history-category="cat-2"]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category="cat-2"]').closest('[data-active]') !== null, 'the child category is selected')
  mutationPage.key(mutationPage.document.querySelector('[data-history-category="cat-2"]'), 'F2')
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category-edit="cat-2"]'), 'F2 starts renaming the selected category')
  const edit = mutationPage.document.querySelector('[data-history-category-edit="cat-2"]')
  assert.equal(edit.parentElement.getAttribute('data-depth'), '1', 'renaming keeps the indented folder row')
  assert.equal(edit.parentElement.firstElementChild.getAttribute('data-history-category-caret'), 'cat-2', 'the editor keeps the folder arrow')
  assert.equal(edit.querySelector('input').selectionEnd, '子类'.length, 'the current name is selected for replacement')
  mutationPage.setInput(edit.querySelector('input'), '子类改名')
  mutationPage.submit(edit)
  mutationPage.submit(edit)
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category="cat-2"]')?.textContent?.includes('子类改名'), 'a duplicate submit keeps the last edited name')
  mutationPage.document.querySelector('[data-history-category="cat-2"]').dispatchEvent(new mutationPage.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category-edit="cat-2"]'), 'double-click starts renaming the category')
  const raceEdit = mutationPage.document.querySelector('[data-history-category-edit="cat-2"]')
  mutationPage.setInput(raceEdit.querySelector('input'), '竞态旧名称')
  mutationPage.submit(raceEdit)
  mutationPage.setInput(raceEdit.querySelector('input'), '竞态新名称')
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category="cat-2"]')?.textContent?.includes('竞态旧名称'), 'rename submits the name captured at submit time')
  mutationPage.document.querySelector('[data-history-category="cat-2"]').dispatchEvent(new mutationPage.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category-edit="cat-2"]'), 'a new edit starts after the first rename')
  let failedEdit = mutationPage.document.querySelector('[data-history-category-edit="cat-2"]')
  assert.ok(failedEdit, 'the rename draft exists before the failed request')
  mutationPage.setInput(failedEdit.querySelector('input'), '不会保存')
  categoryFailures.set('cat-2', 'fixture rename failed')
  mutationPage.submit(failedEdit)
  await mutationPage.waitFor(() => mutationPage.document.body.textContent.includes('fixture rename failed'), 'the failed rename reports its error')
  failedEdit = mutationPage.document.querySelector('[data-history-category-edit="cat-2"]')
  assert.ok(failedEdit, 'failed rename leaves the draft editable')
  categoryFailures.delete('cat-2')
  mutationPage.key(failedEdit.querySelector('input'), 'Escape')
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category="cat-2"]')?.textContent?.includes('竞态旧名称'), 'Escape cancels the failed edit')
  assert.equal(mutationPage.document.querySelector('[data-history-category-rename="cat-2"]'), null, 'the pencil button is gone')
  mutationPage.document.querySelector('[data-history-category="cat-2"]').dispatchEvent(new mutationPage.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category-edit="cat-2"]'), 'double-click starts renaming the category')
  const cancelInput = mutationPage.document.querySelector('[data-history-category-edit="cat-2"] input')
  mutationPage.setInput(cancelInput, '取消修改')
  mutationPage.key(cancelInput, 'Escape')
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category="cat-2"]')?.textContent?.includes('竞态旧名称'), 'Escape keeps the saved name')

  // F2 on the selected task title renames the history title; double-click does too.
  mutationPage.click(mutationPage.document.querySelector('[data-history-category-all]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-entry-ids="text-a"]'), 'All shows the unfiled card')
  const historyMain = mutationPage.document.querySelector('[data-history-entry-ids="text-a"] [data-dsh-imagegen-history-main]')
  mutationPage.click(historyMain)
  mutationPage.key(historyMain, 'F2')
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-title-edit] input'), 'F2 starts renaming the task title')
  const titleEdit = mutationPage.document.querySelector('[data-history-title-edit]')
  mutationPage.setInput(titleEdit.querySelector('input'), '自定义标题')
  mutationPage.submit(titleEdit)
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-entry-ids="text-a"] [data-history-title]')?.textContent === '自定义标题', 'the task title reaches the card')
  assert.equal(entries.some(entry => entry.title === '自定义标题'), true, 'the task title persists on the host')
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-title-edit]') === null, 'the completed title rename closes its editor')
  mutationPage.document.querySelector('[data-history-entry-ids="text-a"] [data-history-title]').dispatchEvent(new mutationPage.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-title-edit] input'), 'double-click starts renaming the task title')
  assert.equal(mutationPage.document.querySelector('[data-history-title-edit] input').readOnly, false, 'a completed title rename releases the editor')
  mutationPage.click(mutationPage.document.querySelector('[data-history-title-edit] button[type="button"]'))

  // A failed title rename keeps a retryable draft and reports the host error.
  mutationPage.document.querySelector('[data-history-entry-ids="text-a"] [data-history-title]').dispatchEvent(new mutationPage.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-title-edit] input'), 'the retryable title rename starts')
  const failedTitle = mutationPage.document.querySelector('[data-history-title-edit]')
  mutationPage.setInput(failedTitle.querySelector('input'), '失败标题草稿')
  titleFailures.set('text-a', 'fixture title rename failed')
  mutationPage.submit(failedTitle)
  await mutationPage.waitFor(() => mutationPage.document.body.textContent.includes('fixture title rename failed'), 'the failed title rename reports its error')
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-title-edit] input')?.readOnly === false, 'the failed title rename releases busy state')
  assert.equal(mutationPage.document.querySelector('[data-history-title-edit] input').value, '失败标题草稿', 'the failed title rename keeps the draft')
  titleFailures.delete('text-a')
  mutationPage.key(mutationPage.document.querySelector('[data-history-title-edit] input'), 'Escape')
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-title-edit]') === null, 'Escape closes the failed title draft')

  // A nonmatching search in a non-empty category reports no matches, not an empty category.
  mutationPage.setInput(mutationPage.document.querySelector('[data-history-search]'), '没有这张图')
  await mutationPage.waitFor(() => (mutationPage.document.body.textContent ?? '').includes('没有匹配'), 'a filtered-empty category reports no matches')
  mutationPage.setInput(mutationPage.document.querySelector('[data-history-search]'), '')
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category-delete="cat-2"]'), 'the parent is open after searching')

  // Delete the child; the parent remains and the image returns to All.
  mutationPage.click(mutationPage.document.querySelector('[data-history-category-delete="cat-2"]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-category-confirm-delete]'), 'deleting a category asks for confirmation')
  assert.ok(mutationPage.document.querySelector('body > dialog[open][role="alertdialog"]'))
  mutationPage.click(mutationPage.document.querySelector('[data-category-confirm-cancel]'))
  await mutationPage.waitFor(() => !mutationPage.document.querySelector('[data-category-confirm-delete]'), 'cancel closes the dialog')
  mutationPage.click(mutationPage.document.querySelector('[data-history-category-delete="cat-2"]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-category-confirm-delete]'), 'the dialog reopens after cancellation')
  assert.ok(mutationPage.document.querySelector('[data-history-category="cat-2"]'), 'the category stays until the dialog is confirmed')
  mutationPage.click(mutationPage.document.querySelector('[data-category-confirm-delete]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category="cat-2"]') === null, 'deleting the child removes its row')
  await mutationPage.waitFor(() => entries.filter(entry => entry.categoryId !== undefined).every(entry => entry.categoryId === 'cat-1'), 'deleting the child returns its tasks to Uncategorized')
  assert.equal(mutationPage.document.querySelector('[data-history-category="cat-1"]') !== null, true, 'the parent remains after deleting the child')

  mutationPage.click(mutationPage.document.querySelector('[data-history-category-new]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category-draft] input'), 'a new root category draft opens')
  const failedDraft = mutationPage.document.querySelector('[data-history-category-draft]')
  mutationPage.setInput(failedDraft.querySelector('input'), '失败归类')
  mutationPage.click(failedDraft.querySelector('button'))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category="cat-3"]'), 'the category for the failed assignment exists')
  categoryFailures.set('cat-3', 'fixture assign failed')
  entries.push({ ...entries[0], id: 'arrived-during-failure', prompt: 'Arrived during failure' })
  mutationPage.click(mutationPage.document.querySelector('[data-history-category-all]'))
  const beforeFailure = mutationPage.document.querySelector('[data-history-entry-ids="text-a"]')?.parentElement
  assert.ok(beforeFailure, 'the source card exists')
  const transfer = {
    types: ['application/x-dsh-imagegen-history'], effectAllowed: '', dropEffect: '', data: new Map([['application/x-dsh-imagegen-history', JSON.stringify(['text-a'])]]),
    setData(type, value) { this.data.set(type, value) }, getData(type) { return this.data.get(type) ?? '' },
  }
  mutationPage.drag(beforeFailure, transfer)
  mutationPage.drop(mutationPage.document.querySelector('[data-history-category="cat-3"]').parentElement, transfer)
  await mutationPage.waitFor(() => mutationPage.document.body.textContent.includes('fixture assign failed'), 'the failed assignment reports its error')
  assert.equal(entries.find(entry => entry.id === 'text-a').categoryId, undefined, 'the failed assignment does not change the host')
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-entry-ids="arrived-during-failure"]'), 'a record added during the request survives the rollback')
  categoryFailures.delete('cat-3')
  mutationPage.click(mutationPage.document.querySelector('[data-history-category-delete="cat-3"]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-category-confirm-delete]'), 'the delete dialog opens')
  mutationPage.click(mutationPage.document.querySelector('[data-category-confirm-delete]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category="cat-3"]') === null, 'the failed-assignment category is removed')

  mutationPage.click(mutationPage.document.querySelector('[data-history-category-delete="cat-1"]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-category-confirm-delete]'), 'the delete dialog opens')
  mutationPage.click(mutationPage.document.querySelector('[data-category-confirm-delete]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category="cat-1"]') === null, 'deleting the parent removes its row')
  assert.equal(mutationPage.document.querySelector('[data-history-category-all]').textContent?.includes('6'), true, 'the All count keeps every image')
  assert.deepEqual(mutationPage.errors, [])
  mutationPage.dom.window.close()

  // A filter that narrows a comparison group must not narrow its mutations.
  const post = async (path, body) => {
    const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return await response.json()
  }
  const actionCategory = await post('/api/dsh-imagegen/history/categories', { op: 'create', name: '动作保护一' })
  const actionTarget = await post('/api/dsh-imagegen/history/categories', { op: 'create', name: '动作保护二' })
  const actionA = actionCategory.category.id
  const actionB = actionTarget.category.id
  for (const [id, model, offset] of [['action-a', 'action-model-a', 1], ['action-b', 'action-model-b', 2], ['action-c', 'action-model-c', 3]]) {
    entries.push({ ...entries[0], id, prompt: `Action ${id}`, model, comparisonId: 'action-filter-group', comparisonModels: ['action-model-a', 'action-model-b', 'action-model-c'], createdAt: entries[0].createdAt + offset, categoryId: undefined, title: undefined })
  }
  await post('/api/dsh-imagegen/history/assign', { ids: ['action-a', 'action-b'], categoryId: actionA })
  const actionPage = await openPage()
  await browseFolders(actionPage)
  await actionPage.waitFor(() => actionPage.document.querySelector(`[data-history-category="${actionA}"]`), 'the action category renders')
  actionPage.click(actionPage.document.querySelector(`[data-history-category-caret="${actionA}"]`))
  await actionPage.waitFor(() => actionPage.document.querySelector(`[data-history-category-cards="${actionA}"] [data-history-group]`), 'the filed comparison card renders inside its folder')
  assert.equal(actionPage.document.querySelectorAll(`[data-history-category-cards="${actionA}"] [data-dsh-imagegen-history-main]`).length, 1)
  actionPage.click(actionPage.document.querySelector(`[data-history-category="${actionA}"]`))
  actionPage.click(actionPage.document.querySelector('button[data-dsh-select][aria-label="模型筛选"]'))
  await actionPage.waitFor(() => actionPage.document.querySelector('[data-dsh-select-menu] [role="option"][title="action-model-b"]'), 'the action model is filterable')
  actionPage.click(actionPage.document.querySelector('[data-dsh-select-menu] [role="option"][title="action-model-b"]'))
  await actionPage.waitFor(() => actionPage.document.querySelector(`[data-history-category-cards="${actionA}"] [data-history-group="action-filter-group"]`), 'the action filter keeps the filed group')
  const actionGroup = actionPage.document.querySelector(`[data-history-category-cards="${actionA}"] [data-history-group="action-filter-group"]`)
  assert.ok(actionGroup, 'the narrowed folder group is visible')
  actionPage.click(actionGroup.querySelector('[data-history-actions-toggle]'))
  await actionPage.waitFor(() => actionPage.document.querySelector(`[data-history-assign-category="${actionB}"]`), 'the assign menu opens')
  actionPage.click(actionPage.document.querySelector(`[data-history-assign-category="${actionB}"]`))
  await actionPage.waitFor(() => ['action-a', 'action-b', 'action-c'].every(id => entries.find(entry => entry.id === id)?.categoryId === actionB), 'a narrowed comparison group mutates all of its entries')
  actionPage.click(actionPage.document.querySelector('[data-history-category-all]'))
  await actionPage.waitFor(() => actionPage.document.querySelector('[data-history-category-all]').getAttribute('aria-pressed') === 'true', 'All is selected')
  assert.equal(actionPage.document.querySelector(`[data-history-category-caret="${actionB}"]`).getAttribute('aria-expanded'), 'false', 'All collapses folders even with a model filter')
  actionPage.click(actionPage.document.querySelector(`[data-history-category-caret="${actionB}"]`))
  await actionPage.waitFor(() => actionPage.document.querySelector(`[data-history-category-cards="${actionB}"] [data-history-group]`), 'the moved comparison card renders inside its new folder')
  assert.equal(actionPage.document.querySelectorAll(`[data-history-category-cards="${actionB}"] [data-dsh-imagegen-history-main]`).length, 1)
  assert.deepEqual(actionPage.errors, [])
  // Let the assignment response and React microtasks settle before tearing the
  // jsdom window down; closing while a queued update is pending throws inside
  // jsdom's queueMicrotask reporter.
  await new Promise(resolve => setTimeout(resolve, 500))
  actionPage.dom.window.close()
  console.log('PASS history categories DOM E2E: fixed header, nested carets, drag-assign, subtree counts, F2 rename and delete without deleting images')
} finally {
  await new Promise(resolve => server.close(resolve))
}
