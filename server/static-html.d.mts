export interface StaticHtmlOptions {
  sourceUrl?: string
  finalUrl?: string
  filename?: string
  title?: string
  maxPartChars?: number
}
export interface StaticHtmlResult {
  title: string
  markdown: string
  provenance: string
  content: string
  maxPartChars: number
  warnings: string[]
  literals: Array<{ name: string; value: unknown }>
  source: { kind: 'web' | 'local-file'; sourceUrl: string | null; finalUrl: string | null; name: string | null }
  parts: Array<{ title: string; markdown: string }>
}
export function convertStaticHtml(html: string, options?: StaticHtmlOptions): StaticHtmlResult
