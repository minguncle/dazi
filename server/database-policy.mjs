function indexDefinitions(rows) {
  const definitions = new Map()
  for (const row of rows) {
    const definition = definitions.get(row.indexName) ?? []
    definition.push(row)
    definitions.set(row.indexName, definition)
  }
  for (const definition of definitions.values()) {
    definition.sort((left, right) => Number(left.seqInIndex) - Number(right.seqInIndex))
  }
  return definitions
}

function describeIndex(rows) {
  const kind = Number(rows[0]?.nonUnique) === 0 ? 'UNIQUE' : 'NON_UNIQUE'
  const columns = rows.map((row) => `${row.columnName}${row.subPart == null ? '' : `(${row.subPart})`}`).join(', ')
  return `${kind} (${columns || 'no columns'})`
}

/** Classifies existing index metadata without coupling migration tests to SQL statements. */
export function classifyRequiredUniqueIndex(rows, { indexName, column }) {
  const definitions = indexDefinitions(rows)
  for (const [existingName, definition] of definitions) {
    if (definition.length === 1
      && Number(definition[0].nonUnique) === 0
      && Number(definition[0].seqInIndex) === 1
      && definition[0].columnName === column
      && definition[0].subPart == null) {
      return { status: 'satisfied', indexName: existingName }
    }
  }

  const conflict = [...definitions].find(([existingName]) => existingName.toLowerCase() === indexName.toLowerCase())
  if (conflict) return { status: 'conflict', indexName: conflict[0], definition: describeIndex(conflict[1]) }
  return { status: 'missing' }
}
