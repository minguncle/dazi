#!/usr/bin/env node
// Runs the fact-check prompt over a file of cases with the configured model, the way the server does on a write,
// and prints how each case was judged. A prompt or model change is tried here before it reaches anyone's imports.
//
//   MODEL_BASE_URL=… MODEL_API_KEY=… MODEL_NAME=… [POTLUCK_FACT_CHECK_MODEL=…] node scripts/fact-check-eval.mjs [cases.json] [--json]
//
// The file is { cases: [{ id, expect: 'conflict' | 'no_conflict', expectExistingNo?, new, candidates }] }; without one
// the made-up cases in src/fixtures are used. Exit code 1 when any case is judged differently from what it expects.
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { FACT_CHECK_PROMPT, conflictPointsOf, factCheckInput, factCheckModel } from '../server/fact-conflicts.mjs'
import { createMemoryLlm } from '../server/memory-capture.mjs'

const DEFAULT_CASES = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'fixtures', 'fact-check-cases.json')

/** One case through the model. A failed call or an answer the server would throw away counts as its own outcome. */
export async function judge(llm, item) {
  const started = Date.now()
  let output
  try { output = await llm.distill(FACT_CHECK_PROMPT, factCheckInput(item.new, item.candidates), { timeoutMs: 45_000, retries: 0 }) } catch (error) {
    return { id: item.id, expect: item.expect, got: 'error', pass: false, detail: String(error?.message ?? error), ms: Date.now() - started }
  }
  const points = conflictPointsOf(output, item.candidates)
  if (points === null) return { id: item.id, expect: item.expect, got: 'invalid', pass: false, detail: '模型返回的结构不对', ms: Date.now() - started }
  const got = points.length ? 'conflict' : 'no_conflict'
  const against = points.map(point => point.existingNo)
  // A conflict pinned on the wrong entry would send the question to the wrong person, so it does not pass.
  const pass = got === item.expect && (got !== 'conflict' || item.expectExistingNo === undefined || against.includes(item.expectExistingNo))
  return { id: item.id, expect: item.expect, got, pass, ...(points.length ? { against, question: points[0].question } : {}), ms: Date.now() - started }
}

/** The model client lets three calls through at a time, so the cases can simply all be started. */
export async function evaluate(llm, cases) {
  return Promise.all(cases.map(item => judge(llm, item)))
}

export function summarize(rows) {
  const count = test => rows.filter(test).length
  return {
    total: rows.length, passed: count(row => row.pass),
    // What the people on the receiving end feel: a real conflict let through, or a question nobody should have been asked.
    missed: count(row => row.expect === 'conflict' && row.got === 'no_conflict'),
    falseAlarms: count(row => row.expect === 'no_conflict' && row.got === 'conflict'),
    wrongEntry: count(row => row.expect === 'conflict' && row.got === 'conflict' && !row.pass),
    failedCalls: count(row => row.got === 'error' || row.got === 'invalid'),
  }
}

async function main(argv) {
  const json = argv.includes('--json'), file = argv.find(arg => !arg.startsWith('--')) ?? DEFAULT_CASES
  const llm = createMemoryLlm({ baseUrl: process.env.MODEL_BASE_URL, apiKey: process.env.MODEL_API_KEY, model: factCheckModel() })
  if (!llm) { console.error('没有配置模型：需要 MODEL_BASE_URL、MODEL_API_KEY 和模型名称'); return 2 }
  const data = JSON.parse(await readFile(resolve(file), 'utf8')), cases = Array.isArray(data) ? data : data.cases
  if (!Array.isArray(cases) || !cases.length) { console.error('用例文件里没有 cases'); return 2 }
  const rows = await evaluate(llm, cases), totals = summarize(rows)
  if (json) console.log(JSON.stringify({ model: llm.model, ...totals, rows }, null, 2))
  else {
    for (const row of rows) console.log(`${row.pass ? '通过' : '不符'}  ${row.id}  应为 ${row.expect}，判成 ${row.got}${row.against ? `（指向第 ${row.against.join('、')} 条）` : ''}${row.detail ? `：${row.detail}` : ''}  ${row.ms}ms`)
    console.log(`\n模型 ${llm.model}：${totals.passed}/${totals.total} 通过；漏报 ${totals.missed}，误报 ${totals.falseAlarms}，指错条目 ${totals.wrongEntry}，没判成 ${totals.failedCalls}`)
  }
  return totals.passed === totals.total ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exit(await main(process.argv.slice(2)))
