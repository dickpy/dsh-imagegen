import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { appendGallery, clearGallery, listGalleryContents, updateGalleryFolders, updateGalleryTags } from '../src/gallery-store.ts'
import { setImageDataRoot } from '../src/image-storage-path.ts'

const asset = (id, content = id) => ({
  id, createdAt: 1, mode: 'text', model: 'model', prompt: id, size: '1:1', quality: '', detail: '', n: 1,
  images: [{ b64: Buffer.from(content).toString('base64'), mime: 'image/png' }],
})

async function temporaryGallery(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-gallery-folders-'))
  setImageDataRoot(root)
  t.after(async () => { setImageDataRoot(undefined); await rm(root, { recursive: true, force: true }) })
  return path.join(root, 'gallery')
}

test('legacy entries remain unfiled and moving batches preserves files and tags', async t => {
  const gallery = await temporaryGallery(t)
  const indexPath = path.join(gallery, 'index.json')
  await mkdir(path.join(gallery, 'images'), { recursive: true })
  await writeFile(path.join(gallery, 'images', 'legacy-0.png'), 'old image')
  const { images, ...legacy } = asset('legacy')
  await writeFile(indexPath, JSON.stringify({ entries: [{
    ...legacy, images: [{ file: 'legacy-0.png', mime: images[0].mime }], tags: ['archive'],
  }] }))
  const old = await listGalleryContents()
  assert.deepEqual(old.folders, [])
  assert.equal(old.entries[0].folderId, undefined)

  const { folders: [folder] } = await updateGalleryFolders({ action: 'create', name: ' Product ' })
  await assert.rejects(updateGalleryFolders({ action: 'create', name: 'product' }), { code: 'gallery-folder-duplicate' })
  await appendGallery(asset('second'))
  await assert.rejects(updateGalleryFolders({ action: 'move', folderId: folder.id, entryIds: ['second', 'missing'] }), { code: 'gallery-entry-missing' })
  assert.equal((await listGalleryContents()).entries[0].folderId, undefined)
  const moved = await updateGalleryFolders({ action: 'move', folderId: folder.id, entryIds: ['legacy', 'second', 'second'] })
  assert.ok(moved.entries.every(entry => entry.folderId === folder.id))
  assert.equal(moved.entries.find(entry => entry.id === 'legacy').images[0].url, old.entries[0].images[0].url)
  const renamed = await updateGalleryFolders({ action: 'rename', folderId: folder.id, name: 'Posters' })
  assert.deepEqual(renamed.folders, [{ id: folder.id, name: 'Posters' }])
  const disk = JSON.parse(await readFile(indexPath, 'utf8'))
  assert.deepEqual(disk.folders, renamed.folders)
  assert.ok(disk.entries.every(entry => entry.folderId === folder.id))

  const removed = await updateGalleryFolders({ action: 'remove', folderId: folder.id })
  assert.deepEqual(removed.folders, [])
  assert.ok(removed.entries.every(entry => entry.folderId === undefined))
  assert.deepEqual(removed.entries.find(entry => entry.id === 'legacy').tags, ['archive'])
  assert.equal(await readFile(path.join(gallery, 'images', 'legacy-0.png'), 'utf8'), 'old image')
  assert.deepEqual((await readdir(path.join(gallery, 'images'))).sort(), ['legacy-0.png', 'second-0.png'])
})

test('repeated saves reuse the asset and metadata edits preserve folder definitions', async t => {
  const gallery = await temporaryGallery(t)
  const first = await updateGalleryFolders({ action: 'create', name: 'First' })
  const second = await updateGalleryFolders({ action: 'create', name: 'Second' })
  const [firstFolder, secondFolder] = second.folders
  await assert.rejects(appendGallery(asset('missing-folder'), { folderId: 'missing', tags: [] }), { code: 'gallery-folder-missing' })
  await appendGallery(asset('original'), { folderId: firstFolder.id, tags: [' blue ', 'blue'] })
  const saved = await appendGallery(asset('duplicate', 'original'), { folderId: secondFolder.id, tags: ['blue', 'product'] })
  assert.equal(saved.added, false)
  assert.deepEqual(saved.entries.map(({ id, folderId, tags }) => ({ id, folderId, tags })), [
    { id: 'original', folderId: secondFolder.id, tags: ['blue', 'product'] },
  ])
  assert.deepEqual(await readdir(path.join(gallery, 'images')), ['original-0.png'])
  assert.equal((await appendGallery(asset('fast-save', 'original'))).entries[0].folderId, secondFolder.id)
  await Promise.all([
    updateGalleryTags('original', ['new tag']),
    updateGalleryFolders({ action: 'move', folderId: firstFolder.id, entryIds: ['original'] }),
  ])
  const contents = await listGalleryContents()
  assert.equal(contents.entries[0].folderId, first.folders[0].id)
  assert.deepEqual(contents.entries[0].tags, ['new tag'])
  await clearGallery()
  assert.deepEqual(await listGalleryContents(), { entries: [], folders: second.folders })
})
