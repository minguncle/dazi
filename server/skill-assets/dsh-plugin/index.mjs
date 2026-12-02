import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const name = 'potluck-memory';
export const inject = ['agents', 'sessions'];

function realMessage(message) {
  if (!['user', 'assistant'].includes(message?.role)) return false;
  const kind = message.source?.kind;
  if (kind === 'tool' || kind === 'plugin' || kind?.startsWith('plugin:')) return false;
  return message.role !== 'user' || typeof kind !== 'string' || kind === 'user';
}

function messageText(message) {
  if (typeof message.content === 'string') return message.content.trim();
  return (message.content || []).filter(part => part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('\n').trim();
}

function recall(config, payload, execute) {
  return new Promise(resolve => {
    try {
      const child = execute(config.python, [config.vault, 'hook', 'recall', '--agent', 'dsh'],
        { timeout: 8000, maxBuffer: 1024 * 1024, windowsHide: true, encoding: 'utf8',
          env: { ...process.env, PYTHONIOENCODING: 'utf-8' } }, (error, stdout) => {
          if (error) return resolve('');
          try {
            const context = JSON.parse(stdout).hookSpecificOutput?.additionalContext;
            resolve(typeof context === 'string' ? context.trim() : '');
          } catch { resolve(''); }
        });
      child.stdin.on('error', () => resolve(''));
      child.stdin.end(JSON.stringify(payload));
    } catch { resolve(''); }
  });
}

export function install(ctx, dependencies = {}) {
  const home = dependencies.home ?? homedir();
  const execute = dependencies.execFile ?? execFile;
  const launch = dependencies.spawn ?? spawn;
  const createMessage = dependencies.createUserMessage ?? (async input => {
    // Host package, resolved at run time from the DSH profile; bundlers must not look for it.
    const host = '@deepseek-ai/dsh-llm';
    const { createUserMessage } = await import(/* @vite-ignore */ host);
    return createUserMessage(input);
  });
  let config;
  try {
    config = JSON.parse(readFileSync(join(home, '.potluck', 'dsh-plugin.json'), 'utf8'));
    if (typeof config.python !== 'string' || !config.python.trim()
      || typeof config.vault !== 'string' || !config.vault.trim()) return;
  } catch { return; }

  const states = new WeakMap();
  const directory = join(home, '.potluck', 'dsh');
  function stateFor(session) {
    let state = states.get(session);
    if (!state) {
      const id = String(session.id);
      const fileId = /^[a-zA-Z0-9_-]+$/.test(id) ? id : createHash('sha256').update(id).digest('hex');
      state = {
        session_id: id, cwd: session.header?.cwd || process.cwd(),
        transcript_path: join(directory, `${fileId}.jsonl`), queue: Promise.resolve(), dirty: false,
      };
      states.set(session, state);
    }
    return state;
  }

  function capture(state) {
    if (!state.dirty) return;
    const { session_id, transcript_path, cwd } = state;
    try {
      const child = launch(config.python, [config.vault, 'hook', 'capture', '--agent', 'dsh'],
        { detached: true, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'],
          env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
      state.dirty = false;
      child.on('error', () => { state.dirty = true; });
      child.stdin.on('error', () => { state.dirty = true; });
      child.stdin.end(JSON.stringify({ session_id, transcript_path, cwd }));
      child.unref();
    } catch { state.dirty = true; }
  }

  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next();
    try {
      if (decision.kind !== 'enter' || signal?.aborted) return decision;
      // The claimed batch contains new input, not the whole conversation.
      const prompt = (decision.messages || []).filter(message => message.role === 'user' && realMessage(message))
        .map(messageText).filter(Boolean).join('\n\n');
      if (!prompt) return decision;
      const state = stateFor(agent.session);
      const context = await recall(config, { prompt, session_id: state.session_id, cwd: state.cwd }, execute);
      if (!context || signal?.aborted) return decision;
      const message = await createMessage({
        content: [{ type: 'text', text: context }],
        source: { kind: 'plugin:potluck-memory', plugin: name },
      });
      if (signal?.aborted) return decision;
      return { ...decision, messages: [...decision.messages, message] };
    } catch { return decision; }
  }, { prepend: true });

  ctx.on('session/event', (session, event) => {
    try {
      const message = event.type === 'user/message' ? event.data
        : event.type === 'assistant/message' ? event.data?.message : null;
      const text = realMessage(message) ? messageText(message) : '';
      if (!text && event.type !== 'turn/end') return;
      const state = stateFor(session);
      state.queue = state.queue.then(async () => {
        if (text) {
          await mkdir(directory, { recursive: true, mode: 0o700 });
          await appendFile(state.transcript_path, `${JSON.stringify({ role: message.role, text })}\n`, { mode: 0o600 });
          state.dirty = true;
        }
        if (event.type === 'turn/end') capture(state);
      }).catch(() => {});
      return state.queue;
    } catch { /* Memory must not interrupt the agent. */ }
  });

  ctx.on('session/flush', session => {
    try {
      const state = states.get(session);
      if (state) return state.queue = state.queue.then(() => capture(state)).catch(() => {});
    } catch { /* Memory must not interrupt the agent. */ }
  });
}

export function apply(ctx) {
  install(ctx);
}
