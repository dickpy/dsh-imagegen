/** Copy from a user click, falling back when the host denies Clipboard API access. */
export async function copyPromptText(text: string): Promise<boolean> {
  if (!text.trim()) return false
  try {
    if (navigator.clipboard?.writeText !== undefined) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch { /* Host clipboard may be restricted even when the API exists. */ }

  if (typeof document.execCommand !== 'function') return false
  const previousFocus = document.activeElement
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.readOnly = true
  textarea.setAttribute('aria-hidden', 'true')
  Object.assign(textarea.style, { position: 'fixed', left: '0', top: '0', opacity: '0', pointerEvents: 'none' })
  document.body.appendChild(textarea)
  try {
    textarea.focus({ preventScroll: true })
    textarea.select()
    textarea.setSelectionRange(0, text.length)
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    textarea.remove()
    if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus({ preventScroll: true })
  }
}
