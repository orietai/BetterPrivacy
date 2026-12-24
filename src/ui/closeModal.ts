/**
 * Closes a confirmation modal by the key showConfirmationModal returned.
 *
 * Discord's modal actions export mangled names, so `getByKeys('openModal',
 * 'closeModal')` finds nothing there: look them up by source, the way
 * BetterDiscord itself does. A host that offers `BdApi.UI.closeModal` (the
 * Vencord shim) is used first. Best effort: a no-op when the modal is already
 * gone or no close action is found.
 */

import { PLUGIN_NAME } from '../types'

let warned = false

function closeAction(): ((key: string) => void) | null {
  const ui = BdApi.UI as any
  if (typeof ui?.closeModal === 'function') return (key) => ui.closeModal(key)
  const webpack = BdApi.Webpack as any
  const byStrings = webpack?.Filters?.byStrings
  const mangled = typeof webpack?.getMangled === 'function' && typeof byStrings === 'function'
    ? webpack.getMangled('?.stackNextByDefault', { closeModal: byStrings('.setState', '.getState()[') })
    : null
  const close = mangled?.closeModal ?? webpack?.getByKeys?.('openModal', 'closeModal')?.closeModal
  return typeof close === 'function' ? (key) => close(key) : null
}

export function closeModalByKey(key: unknown): void {
  if (typeof key !== 'string' || !key) return
  try {
    const close = closeAction()
    if (close) close(key)
    else if (!warned) {
      warned = true
      console.warn(`[${PLUGIN_NAME}] modal close action not found; dialogs close from their own buttons only`)
    }
  } catch { /* Closing is best effort; the operation has already settled. */ }
}
