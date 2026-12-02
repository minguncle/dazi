import { readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';

function userText(message) {
  if (message?.role !== 'user') return '';
  const kind = message.source?.kind;
  if (typeof kind === 'string' && kind !== 'user') return '';
  if (typeof message.content === 'string') return message.content.trim();
  return (message.content || []).filter(part => part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('\n').trim();
}

export async function readSession(file) {
  const compressed = await readFile(file);
  const decoder = new StringDecoder('utf8');
  const rows = [];
  let session = basename(dirname(file)).replace(/^session-/, '');
  let pending = '';
  function line(value) {
    if (!value.trim()) return;
    const event = JSON.parse(value);
    if (event.type === 'session' && event.id) session = String(event.id);
    if (event.type !== 'user/message') return;
    const text = userText(event.data);
    if (text) rows.push({ session, role: 'user', text });
  }
  // Node 22's synchronous decoder stops after one frame; bytesWritten is input consumed.
  for (let offset = 0; offset < compressed.length;) {
    const { buffer, engine } = zstdDecompressSync(compressed.subarray(offset), { info: true });
    if (!engine.bytesWritten) throw new Error('Empty Zstandard frame');
    offset += engine.bytesWritten;
    pending += decoder.write(buffer);
    let end;
    while ((end = pending.indexOf('\n')) !== -1) {
      line(pending.slice(0, end));
      pending = pending.slice(end + 1);
    }
  }
  line(pending + decoder.end());
  return rows;
}

export async function recentSessions(root, limit) {
  const files = [];
  for (const workspace of await readdir(root, { withFileTypes: true })) {
    if (!workspace.isDirectory()) continue;
    const directory = join(root, workspace.name);
    try {
      for (const session of await readdir(directory, { withFileTypes: true })) {
        if (!session.isDirectory() || !session.name.startsWith('session-')) continue;
        const file = join(directory, session.name, 'session.v4.jsonl.zstd');
        try { files.push({ file, modified: (await stat(file)).mtimeMs }); }
        catch (error) { process.stderr.write(`跳过会话 ${session.name}：${error.code || '读取失败'}\n`); }
      }
    } catch (error) { process.stderr.write(`跳过工作区：${error.code || '读取失败'}\n`); }
  }
  return files.sort((a, b) => b.modified - a.modified).slice(0, limit).map(entry => entry.file);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--sessions' || !/^[1-9]\d*$/.test(args[1]))) {
    throw new Error('用法：node dsh_history.mjs [--sessions 20]');
  }
  const limit = args.length ? Number(args[1]) : 20;
  if (!Number.isSafeInteger(limit)) throw new Error('会话数量必须是正整数');
  const root = join(homedir(), '.dsh', 'sessions');
  for (const file of await recentSessions(root, limit)) {
    try {
      const rows = await readSession(file);
      for (const row of rows) process.stdout.write(`${JSON.stringify(row)}\n`);
    } catch (error) {
      process.stderr.write(`跳过会话 ${basename(dirname(file))}：${error.code || '历史格式无效'}\n`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.stdout.on('error', error => {
    if (error.code === 'EPIPE') process.exit(0);
    process.stderr.write(`输出失败：${error.code || '未知错误'}\n`);
    process.exit(1);
  });
  main().catch(error => {
    process.stderr.write(`${error.code || error.message}\n`);
    process.exitCode = 1;
  });
}
