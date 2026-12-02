// Runs in a worker thread (message-file-index.mjs, parseIsolated): one file in, its text out. The thread has a heap
// limit of its own, so a file that needs too much takes this thread down and not the server.
import { parentPort, workerData } from 'node:worker_threads'
import { parseFile } from './file-parse.mjs'
import { errorMessage } from './i18n/index.mjs'

try {
  // The entry gets its own title and a line about the attachment, so a web page comes back as its body alone; what
  // the conversion writes of its own is in `locale`, the language of whoever files it.
  const text = await parseFile(Buffer.from(workerData.bytes.buffer, workerData.bytes.byteOffset, workerData.bytes.byteLength), workerData.name, { bodyOnly: true, locale: workerData.locale })
  parentPort.postMessage({ text: String(text ?? '') })
} catch (error) {
  // Only words cross back: a refusal with words of its own (appError) is said in that same language.
  parentPort.postMessage({ error: (error?.i18nKey ? errorMessage(error, workerData.locale) : String(error?.message ?? error)).slice(0, 300) })
}
