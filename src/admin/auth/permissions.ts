/**
 * Who may use the Potluck management page: one question, put to the Potluck server itself, is the person signed in in this
 * browser a Potluck administrator. An administrator holds every capability, so the pages' `hasCapability` / `canAct`
 * checks show what an administrator may do; anyone else never gets past AdminApp.vue. This only decides what the page
 * shows: every management request is checked again by the server (platform-management-auth.mjs).
 */
import { reactive } from 'vue'
import { currentUser } from './session'

export const permissionState = reactive({
  status: 'idle' as 'idle' | 'loading' | 'ready' | 'unauthenticated' | 'forbidden' | 'unavailable',
  user: null as null | { id: string; name: string; isAdmin: boolean },
})
let pending: Promise<void> | null = null

export function hasCapability(_code: string): boolean { return permissionState.status === 'ready' }
export function canAct(_moduleCode: string, _action: string): boolean { return permissionState.status === 'ready' }
export function clearPermissionContext(status: typeof permissionState.status = 'idle') {
  permissionState.status = status
  permissionState.user = null
}

/** Asks who is signed in. Nobody: 'unauthenticated', and the page shows its sign-in form. */
export function loadPermissionContext(): Promise<void> {
  if (pending) return pending
  permissionState.status = 'loading'
  permissionState.user = null
  pending = (async () => {
    const user = await currentUser()
    if (!user) { permissionState.status = 'unauthenticated'; return }
    if (!user.id || user.isAdmin !== true) {
      permissionState.status = 'forbidden'
      permissionState.user = user.id ? { id: String(user.id), name: String(user.name || user.id), isAdmin: false } : null
      return
    }
    permissionState.user = { id: String(user.id), name: String(user.name || user.id), isAdmin: true }
    permissionState.status = 'ready'
  })().catch(error => {
    permissionState.user = null
    permissionState.status = 'unavailable'
    throw error
  }).finally(() => { pending = null })
  return pending
}

// A management request answered 401 means the session has ended (signed out elsewhere, run out, password changed):
// back to the sign-in form, whatever page was open.
if (typeof window !== 'undefined') window.addEventListener('potluck:authorization-failed', () => {
  if (permissionState.status === 'ready') clearPermissionContext('unauthenticated')
})
