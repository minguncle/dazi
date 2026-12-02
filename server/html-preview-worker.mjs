// Runs in a worker thread (html-preview.mjs, htmlPreviewIsolated): one page in, the cleaned page out. The thread has a
// heap limit of its own, so a page that needs too much takes this thread down and not the server.
import { parentPort, workerData } from 'node:worker_threads'
import { PreviewRefused, htmlPreview } from './html-preview.mjs'

try {
  parentPort.postMessage({ html: htmlPreview(Buffer.from(workerData.bytes.buffer, workerData.bytes.byteOffset, workerData.bytes.byteLength)) })
} catch (error) {
  parentPort.postMessage({ error: String(error?.message ?? error).slice(0, 300), refused: error instanceof PreviewRefused, ...(error instanceof PreviewRefused ? { reason: error.reason } : {}), detail: String(error?.detail ?? '').slice(0, 200) })
}
