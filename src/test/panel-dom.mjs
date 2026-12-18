import { Session } from 'node:inspector'
import { setTimeout as delay } from 'node:timers/promises'
import { Script } from 'node:vm'
import { JSDOM } from 'jsdom'
import { beforeEach } from 'vitest'

// Each page opens a fresh JS realm and renders real markup. Closed realms and
// discarded DOM trees can build up before V8's next full collection.
export async function collectPanelGarbage(heapBudget = 128 * 1024 * 1024) {
  if (process.memoryUsage().heapUsed < heapBudget) return
  const session = new Session()
  session.connect()
  try {
    await new Promise((resolve, reject) => {
      session.post('HeapProfiler.collectGarbage', error => error ? reject(error) : resolve())
    })
  } finally {
    session.disconnect()
  }
}

beforeEach(() => collectPanelGarbage(96 * 1024 * 1024))

export function openTestDom(onTestFinished, html, options, { beforeClose, settleMs = 0 } = {}) {
  const dom = new JSDOM(html, options)
  onTestFinished(async () => {
    try {
      await beforeClose?.()
      if (settleMs) {
        // Let the current long poll finish before closing the window.
        dom.window.fetch = () => new Promise(() => {})
        await delay(settleMs)
      }
    } finally {
      dom.window.close()
    }
  })
  return dom
}

// These DOM tests drive behavior and supply their own geometry. The panel's
// stylesheet is large, and JSDOM parses a separate copy for every window.
export function openPanelDom(onTestFinished, html, options, cleanup) {
  let source
  const markup = html
    .replace(/(<style nonce="[^"]*">)[\s\S]*?(<\/style>)/, '$1$2')
    .replace(/(<script nonce="[^"]*">)([\s\S]*?)(<\/script>)/, (_, open, script, close) => {
      source = script
      return open + close
    })
  const dom = openTestDom(onTestFinished, markup, options, cleanup)
  // The tests compile this script explicitly. Attach the text after parsing
  // the markup to avoid tokenizing the same large script in each window.
  if (source !== undefined) {
    dom.window.document.querySelector('script[nonce]').textContent = source.replace(/\r\n?/g, '\n')
  }
  return dom
}

// The inline panel script is large, and most cases in a file execute the
// same source. Share the compiled script while keeping each window isolated.
let lastSource, lastScript
export function runPanelScript(dom, source) {
  if (source !== lastSource) {
    lastScript = new Script(source, { filename: 'panel.html' })
    lastSource = source
  }
  return lastScript.runInContext(dom.getInternalVMContext())
}
