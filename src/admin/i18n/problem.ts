/**
 * What a page shows when something did not work. Words from the server arrive in the page's language already (every
 * call says it in X-Potluck-Lang) and are shown as they came; the page's own words are kept as a key, so a message
 * still on screen is drawn again in the new language after a switch. A toast says its words once and is not redrawn.
 */
import { t, type Params } from './index'

/** An error the page raises itself: its key and params; `message` is the text in the language of the moment. */
export class LocalizedError extends Error {
  constructor(readonly key: string, readonly params?: Params) {
    super(t(key, params))
    this.name = 'LocalizedError'
  }
}

/** A message for the screen: the server's words as they are, or the page's own by key. '' is none. */
export type Problem = string | { key: string; params?: Params }

export const problemOf = (error: unknown): Problem => error instanceof LocalizedError
  ? { key: error.key, ...(error.params ? { params: error.params } : {}) }
  : error instanceof Error ? error.message : String(error)

/** The words of a problem in the language shown now. */
export const say = (problem: Problem | null | undefined): string => !problem ? '' : typeof problem === 'string' ? problem : t(problem.key, problem.params)

/** An error's words for a toast, in the language of the moment. */
export const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)
