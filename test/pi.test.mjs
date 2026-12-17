import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { git } from '../src/workspace.ts';
import { fixture } from './fixture.mjs';

function client({ source, root, tmp }, label, sessionFile) {
  const extensions = (process.env.PI_WT_TEST_EXTENSIONS ?? '').split(':').filter(Boolean);
  const entry = process.env.PI_WT_TEST_ENTRY ?? 'index.ts';
  if (process.env.PI_WT_TEST_FIRST) extensions.unshift(entry);
  else extensions.push(entry);
  const child = spawn(process.execPath, [resolve('node_modules/@earendil-works/pi-coding-agent/dist/cli.js'),
    ...(sessionFile ? ['--session', sessionFile] : []),
    '--mode', 'rpc', '--no-extensions', '--no-skills', '--no-context-files', '--no-approve',
    ...extensions.flatMap(path => ['-e', resolve(path)]),
    '-e', resolve('test/scripted-provider.ts'),
    '--provider', 'scripted', '--model', 'local'], {
    cwd: source, env: { PATH: process.env.PATH, HOME: tmp, PI_CODING_AGENT_DIR: join(tmp, label),
      PI_AUTOWORKTREE_ROOT: root, PI_SKIP_VERSION_CHECK: '1', GIT_CONFIG_NOSYSTEM: '1' },
  });
  const messages = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  async function until(match) {
    for (;;) {
      const { value, done } = await messages.next();
      if (done) throw new Error(`Pi exited: ${stderr.slice(-800)}`);
      const event = JSON.parse(value);
      if (event.type === 'extension_error' || (event.type === 'response' && !event.success)) throw new Error(JSON.stringify(event).slice(0, 800));
      if (match(event)) return event;
    }
  }
  async function request(type, data = {}) {
    child.stdin.write(`${JSON.stringify({ type, ...data })}\n`);
    return (await until(e => e.type === 'response' && e.command === type)).data;
  }
  return {
    request,
    async call(...calls) {
      await request('prompt', { message: JSON.stringify(calls) });
      const events = [];
      const end = await until(event => {
        if (event.type === 'tool_execution_end') events.push(event);
        return event.type === 'agent_end';
      });
      assert.equal(events.length, calls.length, JSON.stringify(end.messages?.at(-1)).slice(0, 500));
      for (const event of events) assert.ok(!event.isError, JSON.stringify(event.result).slice(0, 800));
      return events.map(e => e.result.content[0].text);
    },
    async close(signal = 'SIGTERM') {
      if (child.exitCode !== null || child.signalCode) return;
      const closed = once(child, 'close');
      child.kill(signal);
      await closed;
    },
  };
}

test('Pi RPC: two simultaneous agents, reads, edits, bash, new_session and switch_session', { timeout: 30000 }, async t => {
  const repo = await fixture(t);
  const a = client(repo, 'agent-a');
  const b = client(repo, 'agent-b');
  try {
    const original = join(repo.source, 'lib/file');
    const [content] = await a.call(['read', { path: original }]);
    assert.match(content, /original/);
    assert.equal((await git(repo.source, 'worktree', 'list')).split('\n').length, 1);
    await Promise.all([
      a.call(['edit', { path: original, edits: [{ oldText: 'original', newText: 'alpha' }] }]),
      b.call(['write', { path: 'lib/file', content: 'beta' }]),
    ]);
    assert.equal((await git(repo.source, 'worktree', 'list')).split('\n').length, 3);
    const results = await a.call(['read', { path: 'lib/file' }], ['bash', { command: 'cat lib/file' }]);
    for (const result of results) assert.match(result, /alpha/);
    const userBash = await a.request('bash', { command: 'cat lib/file' });
    assert.equal(userBash.exitCode, 0);
    assert.match(userBash.output, /alpha/);
    if (process.platform === 'darwin') {
      const attempt = await a.request('bash', { command: `echo bad > "${original}"` });
      assert.notEqual(attempt.exitCode, 0);
    }
    assert.match((await b.call(['read', { path: original }]))[0], /beta/);
    assert.equal(await readFile(original, 'utf8'), 'original\n');
    const { sessionFile } = await a.request('get_state');
    assert.ok(sessionFile);
    assert.equal((await a.request('new_session')).cancelled, false);
    assert.match((await a.call(['read', { path: 'lib/file' }]))[0], /original/);
    await a.call(['write', { path: 'lib/file', content: 'gamma' }]);
    assert.equal((await git(repo.source, 'worktree', 'list')).split('\n').length, 4);
    assert.equal((await a.request('switch_session', { sessionPath: sessionFile })).cancelled, false);
    assert.match((await a.call(['read', { path: original }]))[0], /alpha/);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});

test('Pi RPC: manual creation, SIGKILL and resume reuse the same checkout', { timeout: 30000 }, async t => {
  const repo = await fixture(t);
  const first = client(repo, 'recovery');
  let resumed;
  try {
    await first.request('prompt', { message: '/wt create' });
    assert.equal((await git(repo.source, 'worktree', 'list')).split('\n').length, 2);
    await first.call(['write', { path: 'saved', content: 'recover me' }]);
    const { sessionFile } = await first.request('get_state');
    assert.ok(sessionFile);
    await first.close('SIGKILL');
    resumed = client(repo, 'recovery', sessionFile);
    assert.match((await resumed.call(['read', { path: 'saved' }]))[0], /recover me/);
    assert.equal((await git(repo.source, 'worktree', 'list')).split('\n').length, 2);
  } finally {
    await first.close();
    await resumed?.close();
  }
});

if (process.env.PI_WT_TEST_EXTENSIONS?.includes('context-mode') && process.platform === 'darwin') {
  test('context-mode: inspections stay lazy, commands and batches use the owned tree', { timeout: 45000 }, async t => {
    const repo = await fixture(t);
    const pi = client(repo, 'context');
    try {
      const run = async code => (await pi.call(['ctx_execute', { language: 'shell', code }]))[0];
      assert.match(await run('cat lib/file'), /original/);
      assert.equal((await git(repo.source, 'worktree', 'list')).split('\n').length, 1);
      await run('printf owned > lib/file');
      assert.match((await pi.call(['read', { path: 'lib/file' }]))[0], /owned/);
      await pi.call(['ctx_batch', { commands: ['cat lib/file', 'printf batched > lib/file'], queries: ['owned'] }]);
      assert.match(await run('cat lib/file'), /batched/);
      assert.equal(await readFile(join(repo.source, 'lib/file'), 'utf8'), 'original\n');
    } finally {
      await pi.close();
    }
  });
}

if (process.env.PI_WT_TEST_SWIFT) {
  test('Xcode: compile a local Swift fixture for the iOS Simulator inside a routed shell', { timeout: 120000 }, async t => {
    const original = await readFile(process.env.PI_WT_TEST_SWIFT, 'utf8');
    const repo = await fixture(t, original);
    const pi = client(repo, 'swift');
    try {
      await pi.call(['write', { path: 'lib/Example.swift', content: `${original}\n// isolated edit\n` }]);
      const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
      const command = `xcrun --sdk iphonesimulator swiftc -target ${arch}-apple-ios18.0-simulator -module-cache-path .cache -c lib/Example.swift -o Example.o && test -s Example.o && echo compiled`;
      assert.match((await pi.call(['bash', { command }]))[0], /compiled/);
      assert.equal(await readFile(join(repo.source, 'lib/Example.swift'), 'utf8'), original);
      assert.equal(await git(repo.source, 'status', '--porcelain'), '');
    } finally {
      await pi.close();
    }
  });
}
