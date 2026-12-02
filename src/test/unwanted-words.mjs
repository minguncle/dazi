// What a page must never show a person: a credential (令牌), or the name of an internal tool the code was once tied to
// (the internal skill marketplace, in any spacing or case). The names are put together here, so the published tree does
// not carry them as words.
export const INTERNAL_TOOLS = new RegExp([['Skill', 'Club']].map(parts => parts.join('\\s*')).join('|'), 'i')
export const UNWANTED_WORDS = new RegExp(['令牌', INTERNAL_TOOLS.source].join('|'), 'i')
/** The same, and also `extra` (a regular expression's source): one pattern for a single not.toMatch. */
export const unwantedWordsOr = extra => new RegExp(`${UNWANTED_WORDS.source}|${extra}`, 'i')
