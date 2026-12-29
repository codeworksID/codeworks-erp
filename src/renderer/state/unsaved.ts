/**
 * Unsaved work, for everything that leaves the screen as a whole: switching
 * company, signing out, closing the window. Forms (`useUnsavedChangesGuard`)
 * and dialogs answer a cancelable `beforeunload` event, the same one a reload
 * sends, so nothing has to be registered here.
 */
import { confirmAction } from '@renderer/components/ui/confirm-host'
import { activeT } from '@renderer/i18n/active'

let letThrough = false
let asking = false

/**
 * Stop forms from holding up the next reload: the person has answered, or
 * the data behind the screen is already gone.
 */
export function letNextUnloadThrough(on = true): void {
  letThrough = on
}

/** The router shows its own question; while it is open no other is asked. */
export function markAsking(open: boolean): void {
  asking = open
}

/** For `beforeunload` listeners: hold the window back, unless told not to. */
export function holdUnload(e: Event): void {
  if (!letThrough) e.preventDefault()
}

function hasUnsavedWork(): boolean {
  const question = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(question)
  return question.defaultPrevented
}

/**
 * True when the app may leave the screen: nothing is unsaved, or the person
 * chose to discard it. Call it before anything changes. While the question
 * is already open a second call answers false.
 */
export async function askToLeave(): Promise<boolean> {
  if (!hasUnsavedWork()) return true
  if (asking) return false
  asking = true
  const t = activeT()
  try {
    return await confirmAction({
      title: t?.('ui.unsaved.title') ?? 'Discard unsaved changes?',
      body: t?.('ui.unsaved.dialogBody'),
      confirm: t?.('ui.unsaved.discard') ?? 'Discard changes',
      cancel: t?.('ui.unsaved.keep'),
    })
  } finally {
    asking = false
  }
}
