import { t } from '@/i18n'

/** The hint in a credential field: what is saved, or the field's own hint. Called where the field is drawn. */
export function secretPlaceholder(hasStoredSecret: boolean, emptyPlaceholder: string) {
  return hasStoredSecret ? t('common.secret.saved') : emptyPlaceholder
}

export function nextStoredSecretState(previouslyStored: boolean, draftValue: string) {
  return previouslyStored || Boolean(draftValue)
}
