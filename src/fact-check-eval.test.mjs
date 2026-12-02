// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { readFile } from 'node:fs/promises'
import { evaluate, judge, summarize } from '../scripts/fact-check-eval.mjs'
import { FACT_CHECK_PROMPT } from '../server/fact-conflicts.mjs'

const { cases } = JSON.parse(await readFile(new URL('./fixtures/fact-check-cases.json', import.meta.url), 'utf8'))
const byId = id => cases.find(item => item.id === id)
const says = (no, verdict = 'conflict') => ({ claims: [{ object: '对象', statement: '说法', time: '现状', verdict, reason: '理由',
  ...(verdict === 'conflict' ? { conflict: { question: '哪个对？', new_quote: '新', existing_no: no, existing_quote: '旧', existing_time: '现状' } } : {}) }] })

it('ships cases that are made up, cover the rules of the prompt, and are well formed', () => {
  expect(cases.length).toBeGreaterThanOrEqual(12)
  for (const item of cases) {
    expect(['conflict', 'no_conflict']).toContain(item.expect)
    expect(Boolean(item.id && item.why && item.new.title && item.new.body)).toBe(true)
    expect(item.candidates.map(candidate => candidate.no)).toEqual(item.candidates.map((_candidate, at) => at + 1))
    if (item.expect === 'conflict') expect(item.candidates.map(candidate => candidate.no)).toContain(item.expectExistingNo)
  }
  expect(cases.filter(item => item.expect === 'conflict')).toHaveLength(3)
})

it('asks the model what the server asks it, one case a call', async () => {
  const llm = { distill: vi.fn(async () => ({ claims: [] })) }, item = byId('plan-claimed-done')
  await judge(llm, item)
  const [system, user, options] = llm.distill.mock.calls[0]
  expect(system).toBe(FACT_CHECK_PROMPT)
  expect(JSON.parse(user)).toEqual({ new: item.new, candidates: item.candidates.map(({ no, title, kind, author, stored, abstract, excerpt }) => ({ no, title, kind, author, stored, abstract, excerpt })) })
  expect(options).toEqual({ timeoutMs: 45_000, retries: 0 })
})

it('passes a case only when the model judges it as expected and, for a conflict, points at the right entry', async () => {
  const item = byId('plan-claimed-done'), calm = byId('plan-not-executed')
  expect(await judge({ distill: async () => says(item.expectExistingNo) }, item)).toMatchObject({ got: 'conflict', pass: true, against: [item.expectExistingNo], question: '哪个对？' })
  const other = item.candidates.find(candidate => candidate.no !== item.expectExistingNo).no
  expect(await judge({ distill: async () => says(other) }, item)).toMatchObject({ got: 'conflict', pass: false, against: [other] })
  expect(await judge({ distill: async () => says(1, 'update') }, item)).toMatchObject({ got: 'no_conflict', pass: false })
  expect(await judge({ distill: async () => says(1, 'consistent') }, calm)).toMatchObject({ got: 'no_conflict', pass: true })
  expect(await judge({ distill: async () => says(1) }, calm)).toMatchObject({ got: 'conflict', pass: false })
  // What the server would throw away is an outcome of its own, never a pass.
  expect(await judge({ distill: async () => ({ verdict: 'conflict' }) }, calm)).toMatchObject({ got: 'invalid', pass: false })
  expect(await judge({ distill: async () => { throw new Error('模型接口返回 500') } }, calm)).toMatchObject({ got: 'error', pass: false, detail: '模型接口返回 500' })
  expect(await judge({ distill: async () => says(99) }, item)).toMatchObject({ got: 'no_conflict', pass: false })
})

it('counts what people would feel: conflicts let through, questions nobody should have been asked, the wrong entry blamed', async () => {
  const conflicts = cases.filter(item => item.expect === 'conflict')
  // A model that finds everything consistent misses every conflict; one that blames the first candidate every time raises false alarms.
  const quiet = summarize(await evaluate({ distill: async () => says(1, 'consistent') }, cases))
  expect(quiet).toEqual({ total: cases.length, passed: cases.length - conflicts.length, missed: conflicts.length, falseAlarms: 0, wrongEntry: 0, failedCalls: 0 })
  const loud = summarize(await evaluate({ distill: async () => says(1) }, cases))
  const rightByLuck = conflicts.filter(item => item.expectExistingNo === 1).length
  expect(loud).toEqual({ total: cases.length, passed: rightByLuck, missed: 0, falseAlarms: cases.length - conflicts.length, wrongEntry: conflicts.length - rightByLuck, failedCalls: 0 })
  expect(summarize(await evaluate({ distill: async () => { throw new Error('down') } }, cases)).failedCalls).toBe(cases.length)
})
