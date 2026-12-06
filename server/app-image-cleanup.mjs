// Pictures apps and webhook bots upload (kb_app_images) are let go once nothing shows them any more (third batch,
// ): a picture uploaded and never sent in a card, a day after the upload; a picture whose messages
// have all gone (recalled, deleted by the person they were for, their card replaced) or whose sender was deleted (an
// app gone, a bot removed), a week after that was first seen. A stopped app's pictures stay: its
// messages still show them, and do again once it is started. A picture sent again in a card meanwhile is in use again.
//
// It runs on the instance that does the background work, a batch at a time by picture id (the pictures themselves are
// never read), only where DAZI_APP_IMAGE_CLEANUP says so: 'on' deletes, 'dry-run' only counts and logs what it
// would do, 'off' does nothing. Unset, it is on in the test environment and off everywhere else (production included).
// A sweep that fails is logged and tried again next time; nothing a person or an app does waits on it.
//
// Before a picture is deleted the sender's own messages are looked over once more for one that still shows it, in case
// a send was never noted (cards sent before this was written): one found makes the picture in use again instead.

export const APP_IMAGE_CLEANUP_SETTING = 'DAZI_APP_IMAGE_CLEANUP'
// Uploaded and never sent: kept this long after the upload. Nothing younger is looked at.
export const ORPHAN_AFTER_MS = 24 * 3_600_000
// Shown by no message any more: kept this long after the sweep first found so.
export const UNUSED_GRACE_MS = 7 * 24 * 3_600_000
const BATCH = 200, DELETES_PER_TICK = 50

/** 'on', 'dry-run' or 'off'. Left unset (or set to anything else) it is on in the test environment only. */
export function appImageCleanupMode(setting, runtime) {
  const value = String(setting ?? '').trim().toLowerCase()
  if (['on', 'off', 'dry-run'].includes(value)) return value
  return runtime === 'test' ? 'on' : 'off'
}

/**
 * store: the picture store (app-callbacks.mjs). references: live(uses) answers which uses still show their picture,
 * scan(senderId, imageId) looks the sender's messages over for it (createAppImageReferences there).
 * mode: 'on' | 'dry-run' | 'off', or a function answering one.
 */
export function createAppImageCleanup({ store, references, mode = 'off', now = () => new Date(), log = console.info, batch = BATCH, deletesPerTick = DELETES_PER_TICK } = {}) {
  let cursor = ''
  // What a dry run found over one whole pass, said once the pass is through.
  let pass = null
  // orphans and unused: deleted (or, in a dry run, would be) for that reason; inGrace: shown nowhere, its week not out yet.
  const blank = () => ({ scanned: 0, kept: 0, young: 0, inGrace: 0, graceStarted: 0, revived: 0, orphans: 0, unused: 0, deleted: 0, bytes: 0 })
  const say = value => log(JSON.stringify(value))

  async function tick() {
    const current = typeof mode === 'function' ? await mode() : mode
    if (current !== 'on' && current !== 'dry-run') return { mode: 'off' }
    const dry = current === 'dry-run', at = now(), tally = blank()
    try {
      const rows = await store.imagesAfter(cursor, batch)
      const uses = rows.length ? await store.imageUses(rows.map(row => row.id)) : []
      const byImage = new Map(rows.map(row => [row.id, []]))
      for (const use of uses) byImage.get(use.imageId)?.push(use)
      const owner = new Map(rows.map(row => [row.id, row.senderId]))
      const live = await references.live(uses.map(use => ({ ...use, senderId: owner.get(use.imageId) })))
      const candidates = []
      for (const row of rows) {
        tally.scanned++
        if (at - row.createdAt < ORPHAN_AFTER_MS) { tally.young++; continue }
        const mine = byImage.get(row.id)
        if (mine.some(use => live.has(`${use.imageId}:${use.messageId}`))) {
          tally.kept++
          if (row.unusedSince && !dry) await store.clearUnused(row.id)
          continue
        }
        if (!row.usedAt && !mine.length && !row.unusedSince) { candidates.push({ row, reason: 'orphan' }); continue }
        if (!row.unusedSince) {
          tally.graceStarted++
          if (!dry) await store.markUnused(row.id, at)
          continue
        }
        // A card naming it sent after it was found unused makes it in use again (the store clears the mark then too).
        if (at - row.unusedSince >= UNUSED_GRACE_MS && (!row.usedAt || row.usedAt < row.unusedSince)) candidates.push({ row, reason: 'unused' })
        else tally.inGrace++
      }
      for (const { row, reason } of candidates.slice(0, deletesPerTick)) {
        const found = await references.scan(row.senderId, row.id)
        if (found.live.length) {
          // A message shows it after all: noted now, and in use again.
          tally.revived++
          if (!dry) {
            await store.noteImageUses(found.live.map(use => ({ imageId: row.id, messageId: use.messageId, place: use.place, createdAt: at })))
            await store.clearUnused(row.id)
          }
          continue
        }
        if (reason === 'orphan' && found.seen) {
          // Named once in a message that is gone now: it was used, so it waits out the week like any other.
          tally.graceStarted++
          if (!dry) await store.markUnused(row.id, at)
          continue
        }
        if (reason === 'orphan') tally.orphans++; else tally.unused++
        if (dry) continue
        if (await store.deleteImage(row.id, reason === 'orphan' ? { orphan: true } : { unusedSince: row.unusedSince })) {
          tally.deleted++
          tally.bytes += row.size
          say({ event: 'app.image.deleted', fileId: row.id, senderId: row.senderId, size: row.size, reason })
        }
      }
      const wrapped = rows.length < batch
      cursor = wrapped ? '' : rows.at(-1).id
      if (dry) {
        pass ??= blank()
        for (const key of Object.keys(tally)) pass[key] += tally[key]
        if (wrapped) { say({ event: 'app.images.cleanup-pass', dryRun: true, ...pass, wouldDelete: pass.orphans + pass.unused }); pass = null }
      } else if (tally.deleted || tally.graceStarted || tally.revived) say({ event: 'app.images.cleanup', dryRun: false, ...tally })
      return { mode: current, ...tally, wrapped }
    } catch (error) {
      say({ event: 'app.images.cleanup-failed', error: String(error?.message ?? error).slice(0, 200) })
      return { mode: current, failed: true }
    }
  }
  return { tick }
}
