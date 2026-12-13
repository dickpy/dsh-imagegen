/** Right-side model picker for one comparison run. */
import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { compareKey } from './generation-settings.ts'
import { tt } from './helpers.ts'
import type { ImageModelGroup } from './settings-scope.ts'
import css from './compare-drawer.module.css'

export function CompareDrawer(props: {
  groups: readonly ImageModelGroup[]
  selected: readonly string[]
  enabled: boolean
  onToggleEnabled: (next: boolean) => void
  onToggleModel: (key: string) => void
  onSelectAll: (keys: string[]) => void
  onClear: () => void
  onClose: () => void
}): React.JSX.Element {
  const panel = useRef<HTMLElement>(null)
  const closeRef = useRef(props.onClose)
  closeRef.current = props.onClose
  const allKeys = props.groups.flatMap(group => group.models.map(model => compareKey(group.id, model)))

  useEffect(() => {
    panel.current?.focus()
    const handleKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopImmediatePropagation()
        closeRef.current()
      }
      if (event.key === 'Tab') {
        const controls = [...(panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled)') ?? [])]
        const first = controls[0]
        const last = controls[controls.length - 1]
        if (first === undefined || last === undefined) return
        if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', handleKey, true)
    return () => { window.removeEventListener('keydown', handleKey, true) }
  }, [])

  return createPortal(
    <div className={css.overlay} onPointerDown={event => { if (event.target === event.currentTarget) props.onClose() }}>
      <aside
        ref={panel}
        className={css.drawer}
        role="dialog"
        aria-modal="true"
        aria-label={tt('compare.drawerTitle')}
        tabIndex={-1}
        data-compare-drawer=""
      >
        <header className={css.header}>
          <div>
            <strong>{tt('compare.drawerTitle')}</strong>
            <span>{tt('compare.selectedCount', { count: props.selected.length })}</span>
          </div>
          <button type="button" className={css.close} data-compare-close="" aria-label={tt('preview.close')} onClick={props.onClose}>×</button>
        </header>
        <label className={css.switchRow}>
          <input type="checkbox" checked={props.enabled} onChange={event => { props.onToggleEnabled(event.target.checked) }} />
          <span>{tt('compare.enable')}</span>
        </label>
        <p className={css.hint}>{tt('compare.drawerHint')}</p>
        <div className={css.scroll}>
          {props.groups.length === 0 ? <div className={css.empty}>{tt('compare.empty')}</div> : props.groups.map(group => (
            <section key={group.id || '__default__'} className={css.group} data-compare-channel={group.id}>
              <h4>{group.name || tt('model.channelPlaceholder')}</h4>
              <div className={css.models}>
                {group.models.map(model => {
                  const key = compareKey(group.id, model)
                  const checked = props.selected.includes(key)
                  return (
                    <label key={key} className={css.model} data-compare-model={model} data-checked={checked ? '' : undefined}>
                      <input type="checkbox" checked={checked} onChange={() => { props.onToggleModel(key) }} />
                      <span>{model}</span>
                    </label>
                  )
                })}
              </div>
            </section>
          ))}
        </div>
        <footer className={css.footer}>
          <button type="button" onClick={() => { props.onSelectAll(allKeys) }}>{tt('compare.selectAll')}</button>
          <button type="button" onClick={props.onClear}>{tt('compare.clear')}</button>
          <button type="button" className={css.done} onClick={props.onClose}>{tt('compare.done')}</button>
        </footer>
      </aside>
    </div>,
    document.body,
  )
}
