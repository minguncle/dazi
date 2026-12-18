// Ordered structured evidence for both the write path and legacy reads.
// The database selector compiles this table so changing a rule changes both stores.
export const nodeLabels = Object.freeze({
  assign: 'groups.node.assign', deliver: 'groups.node.deliver', ask: 'groups.node.ask', stuck: 'groups.node.stuck', decline: 'groups.node.decline',
  accept: 'groups.node.accept', return: 'groups.node.return', close: 'groups.node.close', notify: 'groups.node.notify', process: 'groups.node.process',
})

const rules = [
  ['assign', { kind: 'task' }],
  ['deliver', { kind: 'report', reportState: 'done' }],
  ['decline', { kind: 'report', reportState: 'declined' }],
  ['decline', { kind: 'report', reportState: 'cancelled' }],
  ['stuck', { kind: 'report', stuck: true }],
  ['process', { kind: 'report' }],
  ['ask', { call: true }],
  ['close', { laneAction: 'close' }],
  ['decline', { laneAction: 'cancel' }],
  ['return', { verdict: 'revise' }],
  ['accept', { verdict: 'accept' }],
  ['deliver', { ai: true, deliver: true }],
  ['stuck', { ai: true, stuck: true }],
  ['notify', { ai: true, humanNotice: true }],
  ['notify', { ai: true, forPeople: true }],
  ['notify', { ai: true, namedPerson: true }],
].map(([node, fields]) => ({ node, tests: Object.entries(fields) }))

const presence = ['join', 'leave', 'offline']
const names = { reportState: 'reportMeta.state', call: 'call／seatCall', ai: 'AI', namedPerson: 'mentions: human' }

export function isLaneAI(message) {
  const marks = message.marks_json ?? message.marks ?? {}
  if (message.system || (message.from_id ?? message.fromId) === 'dazi' || message.fromApp || message.fromBot ||
      marks.app || marks.bot || marks.goalEvent || message.goalEvent) return false
  const by = marks.by ?? message.by
  return Boolean(message.fromAgent || message.from_agent || by === 'agent' || marks.duty ||
    (!by && (marks.lane ?? message.lane) === 'side' && (marks.own ?? message.ownTalk) !== 'answer'))
}

export function classifyNode(message) {
  const marks = message.marks_json ?? message.marks ?? {}
  if (message.recalled || message.recalled_at) return { node: 'process', basis: 'recalled' }
  if (marks.own || message.ownTalk) return { node: 'process', basis: `own=${marks.own || message.ownTalk}` }
  if (marks.nudge || message.nudge) return { node: 'process', basis: 'nudge' }
  const goalWhat = marks.goalWhat ?? message.goalWhat
  if (presence.includes(goalWhat)) return { node: 'process', basis: `goalWhat=${goalWhat}` }
  if (Object.hasOwn(nodeLabels, marks.node)) return { node: marks.node, basis: 'marks.node' }

  const facts = {
    ...marks, kind: message.kind, reportState: (marks.reportMeta ?? message.reportMeta)?.state,
    call: marks.call ?? message.seatCall, laneAction: marks.laneAction ?? message.laneAction,
    verdict: marks.verdict ?? message.verdict, ai: isLaneAI(message),
    forPeople: marks.forPeople ?? message.forPeople, humanNotice: marks.humanNotice ?? message.humanNotice,
    namedPerson: (message.mentions_json ?? message.mentions ?? []).some(p =>
      p?.id && p.id !== (message.from_id ?? message.fromId) && !p.agents?.length),
  }
  for (const { node, tests } of rules) {
    if (tests.every(([key, value]) => facts[key] === value)) {
      return { node, basis: tests.map(([key, value]) => `${names[key] || key}=${value}`).join(', ') }
    }
  }
  return { node: 'process', basis: 'No node fields' }
}

export function laneNodeSql(x) {
  const field = key => `JSON_UNQUOTE(JSON_EXTRACT(${x}marks_json,'$.${key}'))`
  const ai = `(${x}from_id<>'dazi' AND NOT JSON_CONTAINS_PATH(COALESCE(${x}marks_json,JSON_OBJECT()),'one','$.app','$.bot','$.goalEvent')
    AND (COALESCE(${x}from_agent,'')<>'' OR ${field('by')}='agent' OR JSON_EXTRACT(${x}marks_json,'$.duty') IS NOT NULL
      OR (${field('by')} IS NULL AND ${field('lane')}='side' AND COALESCE(${field('own')},'')<>'answer')))`
  const namedPerson = `EXISTS (SELECT 1 FROM JSON_TABLE(${x}mentions_json,'$[*]'
    COLUMNS(uid VARCHAR(128) PATH '$.id', seat INT EXISTS PATH '$.agents[0]')) p WHERE p.uid<>${x}from_id AND p.seat=0)`
  const expressions = { kind: x + 'kind', reportState: field('reportMeta.state'), ai, namedPerson }
  const cases = rules.map(({ node, tests }) => {
    const conditions = tests.map(([key, value]) =>
      key === 'ai' || key === 'namedPerson' ? expressions[key] : `${expressions[key] || field(key)}='${value}'`)
    return `WHEN ${conditions.join(' AND ')} THEN '${node}'`
  })
  const inList = values => values.map(value => `'${value}'`).join(',')
  return `(CASE WHEN ${x}recalled_at IS NOT NULL OR COALESCE(${field('own')},'')<>'' OR JSON_EXTRACT(${x}marks_json,'$.nudge') IS NOT NULL
    OR ${field('goalWhat')} IN (${inList(presence)}) THEN 'process'
    WHEN ${field('node')} IN (${inList(Object.keys(nodeLabels))}) THEN ${field('node')}
    ${cases.join(' ')} ELSE 'process' END)`
}

export function explainNode(message) {
  const resolved = classifyNode(message)
  if (resolved.basis !== 'marks.node') return resolved
  const key = message.marks_json ? 'marks_json' : 'marks'
  const { node, ...source } = message[key]
  const inferred = classifyNode({ ...message, [key]: source })
  const basis = inferred.node === node ? inferred.basis : `Inferred: ${inferred.node}（${inferred.basis}）`
  return { node, basis: `marks.node=${node}，${basis}` }
}
