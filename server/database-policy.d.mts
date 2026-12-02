export interface IndexMetadataRow {
  indexName: string
  nonUnique: number | string
  seqInIndex: number | string
  columnName: string
  subPart: number | string | null
}

export type RequiredUniqueIndexClassification =
  | { status: 'satisfied'; indexName: string }
  | { status: 'conflict'; indexName: string; definition: string }
  | { status: 'missing' }

export function classifyRequiredUniqueIndex(
  rows: IndexMetadataRow[],
  required: { indexName: string; column: string },
): RequiredUniqueIndexClassification
