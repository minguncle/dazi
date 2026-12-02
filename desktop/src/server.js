const address = document.getElementById('address')
const save = document.getElementById('save')
const statusLine = document.getElementById('status')
const invoke = (command, args) => window.__TAURI_INTERNALS__.invoke(command, args)

const picker = document.getElementById('language')
picker.value = language
picker.onchange = async () => {
  picker.disabled = true
  try {
    if (window.__TAURI_INTERNALS__) await invoke('set_ui_language', { language: picker.value })
    applyLanguage(picker.value)
  } catch (error) { statusLine.textContent = String(error); picker.value = language }
  finally { picker.disabled = false }
}

if (window.__TAURI_INTERNALS__) invoke('current_server').then(origin => {
  address.value = origin
  save.disabled = false
}).catch(error => { statusLine.textContent = String(error) })

document.getElementById('server-form').addEventListener('submit', async event => {
  event.preventDefault()
  save.disabled = true
  statusLine.textContent = t('server.saving')
  try {
    await invoke('switch_server', { address: address.value.trim() })
  } catch (error) {
    statusLine.textContent = String(error)
    save.disabled = false
  }
})
