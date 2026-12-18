// What hidden-notes.mjs asks of its table, kept in memory.
export function hiddenPool() {
  const rows = new Map()
  return { rows, query: async (sql, p = []) => {
    if (sql.startsWith('SELECT uri_hash')) return [p[0].filter(h => rows.has(h)).map(uri_hash => ({ uri_hash }))]
    if (sql.startsWith('INSERT IGNORE')) { for (const [uri_hash, project_id, uri, batch, reason, state_before, hidden_at] of p[0]) if (!rows.has(uri_hash)) rows.set(uri_hash, { uri_hash, project_id, uri, batch, reason, state_before, hidden_at, tagged_at: null }); return [{}] }
    if (sql.startsWith('SELECT * FROM kb_hidden_notes')) return [[...rows.values()].filter(r => r.batch === p[0] && (!sql.includes('tagged_at IS NULL') || !r.tagged_at))]
    if (sql.startsWith('SELECT uri FROM kb_hidden_notes')) return [[...rows.values()].filter(r => r.uri.startsWith('taken-back/')).sort((a, b) => a.hidden_at - b.hidden_at).map(r => ({ uri: r.uri }))]
    if (sql.startsWith('UPDATE kb_hidden_notes SET hidden_at')) { p[1].forEach(h => { if (rows.has(h)) rows.get(h).hidden_at = p[0] }); return [{}] }
    if (sql.startsWith('UPDATE')) { const row = rows.get(p.at(-1)); row.tagged_at = p[0]; if (p.length === 3) row.state_before = p[1]; return [{}] }
    if (sql.startsWith('DELETE') && sql.includes("batch LIKE 'taken-back:%'")) { const row = rows.get(p[0]); if (row?.batch.startsWith('taken-back:') && row.batch !== p[1]) rows.delete(p[0]); return [{}] }
    if (sql.startsWith('DELETE')) { p[0].forEach(h => rows.delete(h)); return [{}] }
    if (sql.startsWith('SELECT batch')) return [[]]
    if (sql.startsWith('SELECT project_id, uri, batch')) return [[...rows.values()].filter(r => r.batch.startsWith('taken-back:') && !r.uri.startsWith('taken-back/')).map(r => ({ project_id: r.project_id, uri: r.uri, batch: r.batch }))]
    throw new Error(sql)
  } }
}
