import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { GALLERY_FOLDER_NAME_LIMIT, type GalleryContents, type GalleryFolder, type GalleryFolderAction, type GalleryPlacement, type GeneratedImage, type GenerateRequest, type HistoryEntry } from '../protocol.ts'
import { ImageGenApiError } from './api.ts'
import { errorMessage, tt } from './helpers.ts'
import css from './gallery-folder.module.css'

export type GalleryFolderDialogState =
  | { action: 'create' }
  | { action: 'rename' | 'remove'; folder: GalleryFolder }
  | { action: 'move'; entryIds: string[] }
  | { action: 'save'; image: GeneratedImage; source?: GenerateRequest | HistoryEntry }

const NEW_FOLDER = '__new__'

export function splitGalleryTags(input: string): string[] {
  return input.split(/[,，]/).map(tag => tag.trim()).filter(Boolean)
}

function folderError(error: unknown): string {
  if (error instanceof ImageGenApiError) {
    switch (error.code) {
      case 'gallery-folder-name': return tt('gallery.folderInvalid')
      case 'gallery-folder-duplicate': return tt('gallery.folderDuplicate')
      case 'gallery-folder-missing': return tt('gallery.folderMissing')
      case 'gallery-entry-missing': return tt('gallery.folderEntryMissing')
    }
  }
  return errorMessage(error)
}

export function GalleryFolderDialog({ state, folders, onFolders, onSave, onClose }: {
  state: GalleryFolderDialogState
  folders: GalleryFolder[]
  onFolders: (request: GalleryFolderAction, selectCreated?: boolean) => Promise<GalleryContents>
  onSave: (image: GeneratedImage, source: GenerateRequest | HistoryEntry | undefined, placement: GalleryPlacement) => Promise<void>
  onClose: () => void
}): React.JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null)
  const submitting = useRef(false)
  const heading = useId()
  const [name, setName] = useState('folder' in state ? state.folder.name : '')
  const [selected, setSelected] = useState('')
  const [tags, setTags] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const choosing = state.action === 'save' || state.action === 'move'
  const naming = state.action === 'create' || state.action === 'rename' || (choosing && selected === NEW_FOLDER)
  const title = {
    create: tt('gallery.folderCreate'),
    rename: tt('gallery.folderRename'),
    remove: tt('gallery.folderRemove'),
    move: tt('gallery.folderMove'),
    save: tt('gallery.folderSave'),
  }[state.action]

  useEffect(() => {
    const element = dialog.current
    if (element === null) return
    if (typeof element.showModal === 'function') element.showModal()
    else element.setAttribute('open', '')
    return () => { if (typeof element.close === 'function') element.close() }
  }, [])

  const cancel = (): void => { if (!submitting.current) onClose() }
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (submitting.current || (naming && name.trim() === '')) return
    submitting.current = true
    setBusy(true)
    setError('')
    try {
      switch (state.action) {
        case 'create':
          await onFolders({ action: 'create', name }, true)
          break
        case 'rename':
          await onFolders({ action: 'rename', folderId: state.folder.id, name })
          break
        case 'remove':
          await onFolders({ action: 'remove', folderId: state.folder.id })
          break
        case 'save':
        case 'move': {
          let folderId = selected || null
          if (selected === NEW_FOLDER) {
            const { folders: updated } = await onFolders({ action: 'create', name })
            const created = updated.find(folder => folder.name === name.trim())
            if (created === undefined) throw new Error(tt('gallery.folderMissing'))
            folderId = created.id
            setSelected(folderId)
          }
          if (state.action === 'save') {
            await onSave(state.image, state.source, { folderId, tags: splitGalleryTags(tags) })
          } else {
            await onFolders({ action: 'move', folderId, entryIds: state.entryIds })
          }
          break
        }
      }
      onClose()
    } catch (caught) {
      setError(folderError(caught))
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  return createPortal(
    <dialog ref={dialog} className={css.dialog} aria-labelledby={heading}
      onCancel={event => { event.preventDefault(); cancel() }}
      onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
      onClick={event => { if (event.target === event.currentTarget) cancel() }}>
      <form className={css.form} onSubmit={event => { void submit(event) }}>
        <h2 id={heading}>{title}</h2>
        {state.action === 'remove' ? <p>{tt('gallery.folderRemoveConfirm', { name: state.folder.name })}</p> : null}
        {choosing ? <label>
          {tt('gallery.folderDestination')}
          <select value={selected} disabled={busy} onChange={event => { setSelected(event.target.value) }}>
            <option value="">{tt('gallery.folderUnfiled')}</option>
            {folders.map(folder => <option key={folder.id} value={folder.id}>{folder.name}</option>)}
            <option value={NEW_FOLDER}>{tt('gallery.folderCreate')}…</option>
          </select>
        </label> : null}
        {naming ? <label>
          {tt('gallery.folderName')}
          <input value={name} onChange={event => { setName(event.target.value) }}
            maxLength={GALLERY_FOLDER_NAME_LIMIT} required disabled={busy} autoFocus={!choosing} />
        </label> : null}
        {state.action === 'save' ? <label>
          {tt('gallery.folderOptionalTags')}
          <input value={tags} onChange={event => { setTags(event.target.value) }} disabled={busy} placeholder={tt('gallery.tagsPlaceholder')} />
        </label> : null}
        {error === '' ? null : <p className={css.error} role="alert">{error}</p>}
        <footer>
          <button type="button" disabled={busy} onClick={cancel} autoFocus={state.action === 'remove'}>{tt('gallery.tagsCancel')}</button>
          <button type="submit" className={css.primary} data-danger={state.action === 'remove' || undefined}
            disabled={busy || (naming && name.trim() === '')}>
            {state.action === 'save' || state.action === 'rename' ? tt('gallery.tagsSave') : title}
          </button>
        </footer>
      </form>
    </dialog>,
    document.body,
  )
}
