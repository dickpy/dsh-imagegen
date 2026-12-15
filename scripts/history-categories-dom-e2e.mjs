/**
 * History asset-manager DOM E2E: fixed "素材管理" header, nested folders with
 * expand carets, drag-assign into a child, subtree counts, F2 rename, and
 * delete without deleting images.
 */
import assert from 'node:assert/strict'
import { JSDOM, VirtualConsole } from 'jsdom'
import { startHistoryFixture } from './history-fixture.mjs'

const { server, base, entries, categoryFailures, titleFailures } = await startHistoryFixture()

async function openPage() {
  const errors = []
  const vc = new VirtualConsole()
  vc.on('jsdomError', error => errors.push(error.message))
  const dom = await JSDOM.fromURL(`${base}/?takeover`, {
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

try {
  const page = await openPage()
  await page.waitFor(() => page.document.querySelector('[data-history-category-new]'), 'the asset manager section renders')
  assert.equal(page.document.querySelector('[data-history-categories-toggle]'), null, 'the 素材管理 header has no expand arrow')
  assert.match(page.document.querySelector('[data-history-categories]')?.textContent ?? '', /素材管理|Asset manager|Менеджер/, 'the section is labelled')
  const categoryList = page.document.querySelector('[data-history-category-list]')
  assert.ok(categoryList.firstElementChild?.querySelector('[data-history-category-uncategorized]'), 'uncategorized sits above All')
  assert.ok(categoryList.children[1]?.querySelector('[data-history-category-all]'), 'All follows uncategorized')

  // Root category.
  page.click(page.document.querySelector('[data-history-category-new]'))
  await page.waitFor(() => page.document.querySelector('[data-history-category-draft] input'), 'the new-category input appears')
  const draft = page.document.querySelector('[data-history-category-draft]')
  page.setInput(draft.querySelector('input'), '角色')
  page.submit(draft)
  await page.waitFor(() => page.document.querySelector('[data-history-category="cat-1"]'), 'the root category is created')
  const rootRow = page.document.querySelector('[data-history-category="cat-1"]').parentElement
  assert.equal(rootRow.getAttribute('data-depth'), '0')
  assert.equal(rootRow.querySelector('[data-history-category-caret]'), null, 'a leaf category has no expand control')
  assert.ok(page.document.querySelectorAll('[data-dsh-imagegen-history-main]').length > 0, 'history cards stay visible after creating a category')

  // Select the root and create a child under it.
  page.click(page.document.querySelector('[data-history-category="cat-1"]'))
  await page.waitFor(() => page.document.querySelector('[data-history-category="cat-1"]').closest('[data-active]') !== null, 'the root category is selected')
  page.click(page.document.querySelector('[data-history-category-new]'))
  await page.waitFor(() => page.document.querySelector('[data-history-category-draft] input'), 'the child-category input appears')
  const childDraft = page.document.querySelector('[data-history-category-draft]')
  assert.ok(rootRow.nextElementSibling === childDraft, 'the child draft sits directly under its parent')
  assert.equal(childDraft.style.paddingLeft, '0px', 'the child draft shares its parent row indent')
  assert.equal(childDraft.querySelector('svg').getBoundingClientRect().left, rootRow.querySelector('svg').getBoundingClientRect().left, 'the draft folder icon lines up with the parent icon')
  page.setInput(childDraft.querySelector('input'), '子类')
  page.submit(childDraft)
  await page.waitFor(() => page.document.querySelector('[data-history-category="cat-2"]'), 'the child category is created')
  const childRow = page.document.querySelector('[data-history-category="cat-2"]').parentElement
  assert.equal(childRow.getAttribute('data-depth'), '1', 'the child is indented under its parent')
  assert.equal(page.document.querySelector('[data-history-category="cat-1"]').parentElement.querySelector('[data-history-category-caret]').getAttribute('aria-expanded'), 'true', 'the parent shows its child by default')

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
  page.dom.window.close()
  const filteredPage = await openPage()
  await filteredPage.waitFor(() => filteredPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length === 3, 'the filtered fixture loads the grouped records')
  filteredPage.click(filteredPage.document.querySelector('[data-history-category="cat-1"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length === 1, 'the parent shows only its category record')
  const firstCategoryTitle = filteredPage.document.querySelector('[data-history-title]').textContent
  filteredPage.setInput(filteredPage.document.querySelector('[data-history-search]'), firstCategoryTitle)
  await filteredPage.waitFor(() => filteredPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length === 1, 'search keeps the matching category record')
  filteredPage.click(filteredPage.document.querySelector('button[data-dsh-select][aria-label="模型筛选"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"][title="other-model"]'), 'the model menu includes the other model')
  filteredPage.click(filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"][title="other-model"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length === 1, 'category, search and model keep the matching record')
  filteredPage.click(filteredPage.document.querySelector('button[data-dsh-select][aria-label="模型筛选"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"]:first-child'), 'the model menu opens')
  filteredPage.click(filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"]:first-child'))
  filteredPage.setInput(filteredPage.document.querySelector('[data-history-search]'), '')
  await filteredPage.waitFor(() => filteredPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length === 1, 'clearing search restores the category group')
  filteredPage.click(filteredPage.document.querySelector('button[data-dsh-select][aria-label="模型筛选"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"][title="other-model"]'), 'the model menu opens')
  filteredPage.click(filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"][title="other-model"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length === 1, 'model filtering keeps only the matching child record')
  assert.match(filteredPage.document.querySelector('[data-dsh-imagegen-history-main]').textContent, /History text-b/, 'only the matching child model remains')
  filteredPage.click(filteredPage.document.querySelector('button[data-dsh-select][aria-label="模型筛选"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"]:first-child'), 'the model menu opens')
  filteredPage.click(filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"]:first-child'))
  filteredPage.click(filteredPage.document.querySelector('button[data-dsh-select][aria-label="比例筛选"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"][title="4:3"]'), 'the ratio menu opens')
  filteredPage.click(filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"][title="4:3"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length === 1, 'ratio filtering keeps only matching records')
  assert.match(filteredPage.document.querySelector('[data-dsh-imagegen-history-main]').textContent, /model-in-category/)
  assert.doesNotMatch(filteredPage.document.querySelector('[data-dsh-imagegen-history-main]').textContent, /other-model/)
  filteredPage.click(filteredPage.document.querySelector('button[data-dsh-select][aria-label="比例筛选"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"]:first-child'), 'the ratio menu opens')
  filteredPage.click(filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"]:first-child'))
  filteredPage.click(filteredPage.document.querySelector('[data-history-category-all]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length === 3, 'All shows the three filtered groups')
  filteredPage.click(filteredPage.document.querySelector('button[data-dsh-select][aria-label="模型筛选"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"][title="comparison-only-alias"]'), 'the comparison-only alias is filterable')
  filteredPage.click(filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"][title="comparison-only-alias"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length === 1, 'a comparisonModels alias keeps its group')
  assert.match(filteredPage.document.querySelector('[data-dsh-imagegen-history-main]').textContent, /History text-a/, 'the alias filter keeps the comparison entry')
  filteredPage.click(filteredPage.document.querySelector('button[data-dsh-select][aria-label="模型筛选"]'))
  await filteredPage.waitFor(() => filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"]:first-child'), 'the model menu opens')
  filteredPage.click(filteredPage.document.querySelector('[data-dsh-select-menu] [role="option"]:first-child'))
  filteredPage.setInput(filteredPage.document.querySelector('[data-history-search]'), 'comparison-only-alias')
  await filteredPage.waitFor(() => filteredPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length === 1, 'search keeps a comparisonModels alias')
  assert.match(filteredPage.document.querySelector('[data-dsh-imagegen-history-main]').textContent, /History text-a/, 'the alias search keeps the comparison entry')
  filteredPage.setInput(filteredPage.document.querySelector('[data-history-search]'), '')
  await filteredPage.waitFor(() => filteredPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length === 3, 'clearing the alias search restores the groups')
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
  const mutationPage = await openPage()
  await mutationPage.waitFor(() => mutationPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length === 5, 'the mutation fixture reloads the original history')

  // Collapsing the parent hides the child; expanding restores it.
  mutationPage.click(mutationPage.document.querySelector('[data-history-category="cat-1"]').parentElement.querySelector('[data-history-category-caret]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category="cat-2"]') === null, 'collapsing the parent hides the child')
  mutationPage.click(mutationPage.document.querySelector('[data-history-category="cat-1"]').parentElement.querySelector('[data-history-category-caret]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category="cat-2"]'), 'expanding the parent shows the child again')

  // Drag a history card into the child; the parent count includes the subtree.
  mutationPage.click(mutationPage.document.querySelector('[data-history-category-all]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length > 0, 'All shows the history cards for dragging')
  const card = mutationPage.document.querySelectorAll('[data-dsh-imagegen-history-main]')[0].parentElement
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
  await mutationPage.waitFor(() => entries.some(entry => entry.categoryId === 'cat-2'), 'the dragged history row is assigned to the child')
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category="cat-2"]').closest('[data-active]') !== null, 'dropping switches to the child category')
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category="cat-1"]')?.textContent?.includes('3'), 'the parent count includes the child subtree')
  assert.ok(mutationPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length > 0, 'the assigned card stays visible in the child')
  assert.equal(childRowLive.querySelector('[data-history-category-caret]'), null, 'a leaf category has no expand control')
  mutationPage.click(mutationPage.document.querySelector('[data-history-category-all]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length === 5, 'closing the leaf restores All')
  mutationPage.click(mutationPage.document.querySelector('[data-history-category="cat-2"]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length === 2, 'opening the leaf shows its assigned card')

  // F2 on the selected child starts rename.
  mutationPage.click(mutationPage.document.querySelector('[data-history-category="cat-2"]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category="cat-2"]').closest('[data-active]') !== null, 'the child category is selected')
  mutationPage.key(mutationPage.document.querySelector('[data-history-category="cat-2"]'), 'F2')
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category-edit="cat-2"]'), 'F2 starts renaming the selected category')
  const edit = mutationPage.document.querySelector('[data-history-category-edit="cat-2"]')
  assert.ok(edit.parentElement === childRowLive, 'renaming keeps the same indented folder row')
  assert.ok(edit.parentElement.firstElementChild === childCaretSlot, 'the expand slot is shared by the folder and editor')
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
  const historyMain = mutationPage.document.querySelector('[data-dsh-imagegen-history-main]')
  mutationPage.click(historyMain)
  mutationPage.key(historyMain, 'F2')
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-title-edit] input'), 'F2 starts renaming the task title')
  const titleEdit = mutationPage.document.querySelector('[data-history-title-edit]')
  mutationPage.setInput(titleEdit.querySelector('input'), '自定义标题')
  mutationPage.submit(titleEdit)
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-title]')?.textContent === '自定义标题', 'the task title reaches the card')
  assert.equal(entries.some(entry => entry.title === '自定义标题'), true, 'the task title persists on the host')
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-title-edit]') === null, 'the completed title rename closes its editor')
  mutationPage.document.querySelector('[data-history-title]').dispatchEvent(new mutationPage.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-title-edit] input'), 'double-click starts renaming the task title')
  assert.equal(mutationPage.document.querySelector('[data-history-title-edit] input').readOnly, false, 'a completed title rename releases the editor')
  mutationPage.click(mutationPage.document.querySelector('[data-history-title-edit] button[type="button"]'))

  // A failed title rename keeps a retryable draft and reports the host error.
  mutationPage.document.querySelector('[data-history-title]').dispatchEvent(new mutationPage.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }))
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

  // Delete the child; the parent remains and the image returns to All.
  mutationPage.window.confirm = () => true
  mutationPage.click(mutationPage.document.querySelector('[data-history-category-delete="cat-2"]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category="cat-2"]') === null, 'deleting the child removes its row')
  await mutationPage.waitFor(() => entries.filter(entry => entry.categoryId !== undefined).every(entry => entry.categoryId === 'cat-1'), 'deleting the child returns the images to All')
  assert.equal(mutationPage.document.querySelector('[data-history-category="cat-1"]') !== null, true, 'the parent remains after deleting the child')

  mutationPage.click(mutationPage.document.querySelector('[data-history-category-new]'))
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category-draft] input'), 'a new root category draft opens')
  const failedDraft = mutationPage.document.querySelector('[data-history-category-draft]')
  mutationPage.setInput(failedDraft.querySelector('input'), '失败归类')
  mutationPage.submit(failedDraft)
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
  await mutationPage.waitFor(() => mutationPage.document.querySelector('[data-history-category="cat-3"]') === null, 'the failed-assignment category is removed')

  mutationPage.click(mutationPage.document.querySelector('[data-history-category-delete="cat-1"]'))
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
  await actionPage.waitFor(() => actionPage.document.querySelector(`[data-history-category="${actionA}"]`), 'the action category renders')
  actionPage.click(actionPage.document.querySelector(`[data-history-category="${actionA}"]`))
  actionPage.click(actionPage.document.querySelector('button[data-dsh-select][aria-label="模型筛选"]'))
  await actionPage.waitFor(() => actionPage.document.querySelector('[data-dsh-select-menu] [role="option"][title="action-model-b"]'), 'the action model is filterable')
  actionPage.click(actionPage.document.querySelector('[data-dsh-select-menu] [role="option"][title="action-model-b"]'))
  await actionPage.waitFor(() => actionPage.document.querySelectorAll('[data-dsh-imagegen-history-main]').length === 1, 'the action filter narrows the comparison group')
  actionPage.click(actionPage.document.querySelector('[data-history-actions-toggle]'))
  await actionPage.waitFor(() => actionPage.document.querySelector(`[data-history-assign-category="${actionB}"]`), 'the assign menu opens')
  actionPage.click(actionPage.document.querySelector(`[data-history-assign-category="${actionB}"]`))
  await actionPage.waitFor(() => ['action-a', 'action-b', 'action-c'].every(id => entries.find(entry => entry.id === id)?.categoryId === actionB), 'a narrowed comparison group mutates all of its entries')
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
