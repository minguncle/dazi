import { ref, watchEffect, type App, type Directive, type Ref } from 'vue'
import { hasCapability } from './permissions'

/**
 * `v-action` / `v-capability`: a control shows only to someone who holds that capability. Here an administrator
 * holds every one of them, so the pages' controls show to administrators, and stay hidden until the administrator
 * check has passed.
 */
export function operationAllowed(capability: string): boolean {
  return typeof capability === 'string' && capability.startsWith('workspace.') && hasCapability(capability)
}

export function installCapabilityControls(app: App) {
  const effects = new WeakMap<HTMLElement, { stop: () => void; value: Ref<string> }>()
  function visible(element: HTMLElement, allowed: boolean) {
    if (!allowed) { element.hidden = true; element.style.setProperty('display', 'none', 'important'); element.setAttribute('aria-disabled', 'true') }
    else { element.hidden = false; element.style.removeProperty('display'); element.removeAttribute('aria-disabled') }
  }
  const directive: Directive<HTMLElement, string> = {
    mounted(element, binding) {
      const initialDisplay = element.style.display
      const value = ref(binding.value)
      const stop = watchEffect(() => {
        const allowed = operationAllowed(value.value)
        visible(element, allowed)
        if (allowed && initialDisplay) element.style.display = initialDisplay
      })
      effects.set(element, { stop, value })
    },
    updated(element, binding) { const effect = effects.get(element); if (effect) effect.value.value = binding.value },
    unmounted(element) { effects.get(element)?.stop(); effects.delete(element) },
  }
  app.directive('action', directive)
  app.directive('capability', directive)
  app.mixin({ methods: { $can: hasCapability } })
}
