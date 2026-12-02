import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished, test } from 'vitest';
import { zstdCompressSync } from 'node:zlib';
import { install } from '../server/skill-assets/dsh-plugin/index.mjs';
import { readSession, recentSessions } from '../server/skill-assets/dsh_history.mjs';

const here = tmpdir();
const user = (text, kind = 'user') => ({
  id: 'user-1', role: 'user', source: { kind }, content: [{ type: 'text', text }],
});
const assistant = text => ({ role: 'assistant', content: [{ type: 'text', text }] });

async function fixture(t, options = {}) {
  const home = await mkdtemp(join(here, '.test-'));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  if (!options.missing) {
    await mkdir(join(home, '.potluck'));
    await writeFile(join(home, '.potluck', 'dsh-plugin.json'), JSON.stringify({ python: 'python-test', vault: 'vault-test.py' }));
  }
  const handlers = new Map(), calls = [];
  const ctx = { on(event, fn, config) { handlers.set(event, fn); if (event === 'agent/pre-step') assert.deepEqual(config, { prepend: true }); } };
  function child(call) {
    const process = new EventEmitter();
    process.stdin = new EventEmitter();
    process.stdin.end = input => { call.payload = JSON.parse(input); };
    process.unref = () => { call.unref = true; };
    call.child = process;
    return process;
  }
  const execFile = (file, args, config, callback) => {
    const call = { file, args, config };
    calls.push(call);
    const process = child(call);
    queueMicrotask(() => callback(options.error || null, options.stdout ?? JSON.stringify({ hookSpecificOutput: { additionalContext: '测试记忆' } })));
    return process;
  };
  const spawn = (file, args, config) => {
    if (options.spawnError) throw new Error('spawn failed');
    const call = { file, args, config };
    calls.push(call);
    return child(call);
  };
  install(ctx, { home, execFile, spawn, createUserMessage: input => ({ id: 'injected', role: 'user', ...input }), ...options.dependencies });
  const session = { id: 'test-session', header: { cwd: 'test-workspace' } };
  const event = (type, data) => handlers.get('session/event')(session, { type, data });
  const flush = () => handlers.get('session/flush')(session);
  const step = (decision, signal = { aborted: false }) => handlers.get('agent/pre-step')({ agent: { session }, signal }, async () => decision);
  return { home, handlers, calls, session, event, flush, step, transcript: join(home, '.potluck', 'dsh', 'test-session.jsonl') };
}

test('recall runs after next, uses only real input and appends a constructor-created message', async t => {
  const f = await fixture(t);
  const decision = { kind: 'enter', startsRequestSeries: true, messages: [user('真实问题'), user('时钟', 'time-context'), user('插件', 'plugin:other'), user('工具', 'tool')] };
  const result = await f.step(decision);
  assert.equal(result.startsRequestSeries, true);
  assert.equal(decision.messages.length, 4);
  assert.deepEqual(result.messages.slice(0, 4), decision.messages);
  assert.deepEqual(result.messages[4], { id: 'injected', role: 'user', content: [{ type: 'text', text: '测试记忆' }], source: { kind: 'plugin:potluck-memory', plugin: 'potluck-memory' } });
  const call = f.calls[0];
  assert.equal(call.file, 'python-test');
  assert.deepEqual(call.args, ['vault-test.py', 'hook', 'recall', '--agent', 'dsh']);
  assert.equal(call.config.timeout, 8000);
  assert.equal(call.config.windowsHide, true);
  assert.equal(call.config.env.PYTHONIOENCODING, 'utf-8');
  assert.deepEqual(call.payload, { prompt: '真实问题', session_id: 'test-session', cwd: 'test-workspace' });
});

test('steps without fresh user text, aborted steps and non-enter decisions skip recall', async t => {
  const f = await fixture(t);
  for (const decision of [
    { kind: 'stop' }, { kind: 'enter', messages: [] },
    { kind: 'enter', messages: [assistant('继续'), user('工具结果', 'tool'), user('时间', 'time-context')] },
  ]) assert.equal(await f.step(decision), decision);
  const decision = { kind: 'enter', messages: [user('问题')] };
  assert.equal(await f.step(decision, { aborted: true }), decision);
  assert.equal(f.calls.length, 0);
});

test('recall timeout, invalid output, empty context and constructor errors preserve the decision', async t => {
  for (const options of [
    { error: new Error('timeout') }, { stdout: 'bad JSON' }, { stdout: '{}' },
    { stdout: '{"hookSpecificOutput":{"additionalContext":42}}' },
    { dependencies: { execFile() { throw new Error('missing python'); } } },
    { dependencies: { createUserMessage() { throw new Error('peer unavailable'); } } },
  ]) {
    const f = await fixture(t, options);
    const decision = { kind: 'enter', messages: [user('问题')] };
    assert.equal(await f.step(decision), decision);
  }
});

test('upstream next errors still propagate, and aborting during recall prevents injection', async t => {
  const f = await fixture(t);
  const hook = f.handlers.get('agent/pre-step');
  await assert.rejects(hook({ agent: { session: f.session } }, async () => { throw new Error('agent failure'); }), /agent failure/);
  const signal = { aborted: false };
  const decision = { kind: 'enter', messages: [user('问题')] };
  const pending = f.step(decision, signal);
  signal.aborted = true;
  assert.equal(await pending, decision);
});

test('capture appends real user/assistant text in order, ignores synthetic/tool messages and detaches', async t => {
  const f = await fixture(t);
  f.event('user/message', user('用户正文'));
  for (const kind of ['plugin', 'plugin:potluck-memory', 'plugin:other', 'time-context', 'runtime-context', 'skill-catalog', 'user-approval', 'schedule', 'tool']) {
    f.event('user/message', user('忽略', kind));
  }
  f.event('tool/result', { message: user('工具结果') });
  f.event('assistant/message', { message: { ...assistant('忽略'), source: { kind: 'plugin:other' } } });
  f.event('assistant/message', { message: { role: 'assistant', content: [{ type: 'reasoning', text: '不捕获思考' }, { type: 'text', text: '助手正文' }] } });
  await f.event('turn/end', {});
  const rows = (await readFile(f.transcript, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows, [{ role: 'user', text: '用户正文' }, { role: 'assistant', text: '助手正文' }]);
  assert.equal(f.calls.length, 1);
  const call = f.calls[0];
  assert.deepEqual(call.args, ['vault-test.py', 'hook', 'capture', '--agent', 'dsh']);
  assert.deepEqual(call.payload, { session_id: 'test-session', transcript_path: f.transcript, cwd: 'test-workspace' });
  assert.equal(call.config.detached, true);
  assert.equal(call.config.windowsHide, true);
  assert.deepEqual(call.config.stdio, ['pipe', 'ignore', 'ignore']);
  assert.equal(call.config.env.PYTHONIOENCODING, 'utf-8');
  assert.equal(call.unref, true);
  await f.flush();
  assert.equal(f.calls.length, 1);
  f.event('user/message', { role: 'user', content: '无 source 的旧消息' });
  await f.flush();
  assert.equal(f.calls.length, 2);
  assert.equal((await readFile(f.transcript, 'utf8')).trim().split('\n').length, 3);
});

test('capture spawn/pipe failures and transcript write failures never reject event handlers', async t => {
  const failed = await fixture(t, { spawnError: true });
  await failed.event('user/message', user('问题'));
  await failed.flush();
  assert.match(await readFile(failed.transcript, 'utf8'), /问题/);
  const f = await fixture(t);
  await f.event('user/message', user('问题'));
  await f.flush();
  f.calls[0].child.emit('error', new Error('process error'));
  f.calls[0].child.stdin.emit('error', new Error('pipe error'));
  await f.flush();
  assert.equal(f.calls.length, 2);
  const unwritable = await fixture(t);
  await writeFile(join(unwritable.home, '.potluck', 'dsh'), 'blocked');
  await unwritable.event('user/message', user('问题'));
  await unwritable.flush();
  assert.equal(unwritable.calls.length, 0);
});

test('missing configuration is silent and does not register hooks, spawn or write transcripts', async t => {
  const f = await fixture(t, { missing: true });
  assert.equal(f.handlers.size, 0);
  assert.equal(f.calls.length, 0);
  await assert.rejects(readFile(f.transcript), { code: 'ENOENT' });
});

test('history decodes concatenated frames, split UTF-8/JSON lines and only real users', async t => {
  const f = await fixture(t, { missing: true });
  const directory = join(f.home, 'session-fixture');
  await mkdir(directory);
  const file = join(directory, 'session.v4.jsonl.zstd');
  const header = Buffer.from('{"type":"session","id":"fixture-id"}\n');
  const events = [
    { type: 'user/message', data: user('真实发言') },
    { type: 'user/message', data: user('忽略', 'time-context') },
    { type: 'user/message', data: user('忽略', 'plugin:potluck-memory') },
    { type: 'user/message', data: user('忽略', 'tool') },
    { type: 'tool/result', data: { message: user('忽略') } },
    { type: 'assistant/message', data: { message: assistant('忽略') } },
    { type: 'user/message', data: { role: 'user', content: '旧消息' } },
  ];
  const body = Buffer.from(events.map(event => JSON.stringify(event)).join('\n'));
  const split = body.indexOf(Buffer.from('真实')) + 1;
  await writeFile(file, Buffer.concat([header, body.subarray(0, split), body.subarray(split)].map(buffer => zstdCompressSync(buffer))));
  assert.deepEqual(await readSession(file), [
    { session: 'fixture-id', role: 'user', text: '真实发言' },
    { session: 'fixture-id', role: 'user', text: '旧消息' },
  ]);
  await writeFile(file, Buffer.concat([zstdCompressSync(header), Buffer.from('corrupt')]));
  await assert.rejects(readSession(file));
});

test('history selects the most recently modified session files across workspaces', async t => {
  const f = await fixture(t, { missing: true });
  const files = [];
  for (let i = 0; i < 3; i++) {
    const directory = join(f.home, `workspace-${i}`, `session-${i}`);
    await mkdir(directory, { recursive: true });
    const file = join(directory, 'session.v4.jsonl.zstd');
    await writeFile(file, zstdCompressSync(Buffer.from('{"session":1}\n')));
    await utimes(file, 1000 + i, 1000 + i);
    files.push(file);
  }
  assert.deepEqual(await recentSessions(f.home, 2), [files[2], files[1]]);
});
