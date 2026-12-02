import { t } from '@/i18n'

export type ChatErrorMessage = {
  role: 'assistant'
  content: string
  failed: true
}

/** Converts a failed request into a durable conversation item, in the language it failed in (like the rest of the conversation). */
export function createChatErrorMessage(error: unknown): ChatErrorMessage {
  const detail = error instanceof Error ? error.message : String(error)
  return {
    role: 'assistant',
    content: t('chat.failed', { detail }),
    failed: true,
  }
}
