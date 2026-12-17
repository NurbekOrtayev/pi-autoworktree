import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile, unlink, symlink, link, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { git, Workspace } from '../src/workspace.ts';
import { acquire } from '../src/lease.ts';
import { routeContext, routeFile, routeShell, inspection } from '../src/routing.ts';
import { fixture } from './fixture.mjs';

async function shell(ws, cmd) {
  const result = await promisify(execFile)('/bin/bash', ['-c', await routeShell(ws, cmd)], { cwd: ws.cwd });
  return result.stdout.trim();
}

test('no repo: pass through; read-only session: no directories or leases', async t => {
  const { source, root, tmp, open } = await fixture(t);
  assert.equal(await Workspace.open(tmp, 'id', {}), undefined);
  const ws = await open();
  assert.equal(await routeFile(ws, 'lib/file', false), join(source, 'lib/file'));
  assert.equal(await shell(ws, 'git status --short'), '');
  assert.equal(await shell(ws, 'cat lib/file | head -1'), 'original');
  assert.equal(ws.current, undefined);
  await assert.rejects(readdir(root), { code: 'ENOENT' });
  await assert.rejects(readdir(join(source, '.git', 'pi-autoworktree')), { code: 'ENOENT' });
});

test('concurrent first mutations share one tree, different sessions get distinct branches', async t => {
  const { source, open } = await fixture(t);
  const a = await open('a', {}, join(source, 'lib'));
  const b = await open('b');
  const [a1, a2, b1] = await Promise.all([
    routeFile(a, 'file', true), routeFile(a, `@${join(source, 'lib/file')}`, true),
    routeFile(b, 'lib/file', true),
  ]);
  assert.equal(a1, a2);
  assert.notEqual(a1, b1);
  assert.notEqual(a.current.branch, b.current.branch);
  assert.equal((await git(source, 'worktree', 'list', '--porcelain')).match(/^worktree /gm).length, 3);
  await writeFile(a1, 'changed');
  assert.equal(await shell(a, 'cat file'), 'changed');
  assert.equal(await readFile(b1, 'utf8'), 'original\n');
  assert.equal(await readFile(join(source, 'lib/file'), 'utf8'), 'original\n');
  assert.equal(await routeFile(a, join(source, 'lib/file'), false), a1);
  await assert.rejects(routeFile(a, b1, true), /outside/);
  await assert.rejects(open('a'), /already open/);
  await a.close();
  const resumed = await open('a');
  assert.equal(resumed.current.path, a.current.path);
  assert.equal(await shell(resumed, 'cat lib/file'), 'changed');
  await resumed.close();
  await b.close();
});

test('exclusive live lease and crash recovery', async t => {
  const { tmp } = await fixture(t);
  const path = join(tmp, 'lock');
  await mkdir(path);
  await writeFile(join(path, `${encodeURIComponent(hostname())}:2147483647:dead`), '');
  const attempts = await Promise.allSettled(Array.from({ length: 8 }, () => acquire(path)));
  const owners = attempts.filter(r => r.status === 'fulfilled');
  assert.equal(owners.length, 1);
  await owners[0].value();
  await (await acquire(path))();
});

test('blocks traversal, metadata, linked targets, dirty source and changed branch', async t => {
  const { open, source, tmp } = await fixture(t);
  const ws = await open();
  await writeFile(join(source, 'lib/file'), 'not committed');
  await assert.rejects(routeFile(ws, 'lib/file', true), /uncommitted/);
  for (const path of ['../escape', '.GIT/config', `file://${tmp}/other`, 'lib/\u00a0file']) {
    await assert.rejects(routeFile(ws, path, true));
  }
  assert.equal(ws.current, undefined);
  const tree = await ws.ensure();
  await symlink(source, join(tree.path, 'outside'));
  await symlink(join(tmp, 'missing'), join(tree.path, 'dangling'));
  await link(join(source, 'lib/file'), join(tree.path, 'hard'));
  for (const path of ['outside/lib/file', 'dangling', 'hard']) {
    await assert.rejects(routeFile(ws, path, true), /link/);
  }
  await git(tree.path, 'switch', '-c', 'different');
  await assert.rejects(routeFile(ws, 'file', true), /identity/);
  await assert.rejects(ws.cleanup(), /identity/);
  assert.equal(await readFile(join(source, 'lib/file'), 'utf8'), 'not committed');
});

test('cleanup refuses untracked, ignored and modified files; keeps branch', async t => {
  const { open, source } = await fixture(t);
  const ws = await open();
  const tree = await ws.ensure();
  for (const file of ['ignored', 'untracked', 'lib/file']) {
    await writeFile(join(tree.path, file), 'data');
    await assert.rejects(ws.cleanup(), /Cleanup refused/);
    if (file === 'lib/file') await writeFile(join(tree.path, file), 'original\n');
    else await unlink(join(tree.path, file));
  }
  await git(tree.path, 'update-index', '--assume-unchanged', 'lib/file');
  await assert.rejects(ws.cleanup(), /hidden/);
  await git(tree.path, 'update-index', '--no-assume-unchanged', 'lib/file');
  await ws.cleanup();
  await assert.rejects(readdir(tree.path), { code: 'ENOENT' });
  assert.equal(await git(source, 'rev-parse', tree.branch), tree.base);
  assert.equal((await open()).current, undefined);
});

test('setup runs once with trust; failures survive restart until explicit retry', async t => {
  const { tmp, open } = await fixture(t);
  const setup = join(tmp, 'setup');
  await writeFile(setup, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const blocked = await open('untrusted', { setup, trusted: false });
  await assert.rejects(blocked.ensure(), /trusted/);
  const ws = await open('trusted', { setup });
  await assert.rejects(ws.ensure(), /Setup failed/);
  await ws.close();
  const resumed = await open('trusted', { setup });
  await assert.rejects(resumed.ensure(), /incomplete/);
  await writeFile(setup, '#!/bin/sh\necho "$PI_WT_BRANCH" >> ran\n');
  await resumed.retry();
  const tree = await resumed.ensure();
  assert.equal(await readFile(join(tree.path, 'ran'), 'utf8'), `${tree.branch}\n`);
});

test('no fallback to source on missing tree or invalid root', async t => {
  const { source, open } = await fixture(t);
  const bad = await open('bad', { root: join(source, 'trees') });
  await assert.rejects(routeFile(bad, 'new-file', true), /outside/);
  await bad.close();
  const ws = await open();
  const tree = await ws.ensure();
  await ws.close();
  await git(source, 'worktree', 'remove', tree.path);
  await assert.rejects(open(), { code: 'ENOENT' });
  assert.equal(await git(source, 'status', '--porcelain'), '');
});

test('inspection conservatively isolates compound/mutating commands', () => {
  for (const cmd of ['git status', 'git log -2', 'rg foo lib | head', 'ls -al']) assert.ok(inspection(cmd));
  for (const cmd of ['touch x', 'git add .', 'ls; touch x', 'ls > x', 'ls $(touch x)', 'git diff --output=x', 'npm test']) assert.ok(!inspection(cmd));
});

test('context-mode: refuse unsupported inputs without creating a worktree', async t => {
  const { open } = await fixture(t);
  const ws = await open();
  for (const options of [{ language: 'python' }, { background: true }, { file: 'lib/file' }]) {
    const input = { language: 'shell', code: 'cat lib/file', ...options };
    await assert.rejects(routeContext(ws, 'ctx_execute', input), /foreground/);
  }
  await assert.rejects(routeContext(ws, 'ctx_batch', { commands: ['pwd', null] }), /commands/);
  const read = { language: 'shell', code: 'cat lib/file' };
  await routeContext(ws, 'ctx_execute', read);
  assert.match(read.code, /cd --/);
  assert.equal(ws.current, undefined);
});

test('macOS: mixed batches and temporary files stay in the same session', { skip: process.platform !== 'darwin' }, async t => {
  const { open } = await fixture(t);
  const ws = await open();
  const batch = { commands: ['pwd', 'echo hello > "$TMPDIR/test"'] };
  await routeContext(ws, 'ctx_batch', batch);
  const execute = async cmd => (await promisify(execFile)('/bin/bash', ['-c', cmd], { cwd: ws.cwd })).stdout.trim();
  assert.equal(await execute(batch.commands[0]), ws.directory);
  await execute(batch.commands[1]);
  assert.equal(await shell(ws, 'cat "$TMPDIR/test"'), 'hello');
  const second = await open('other');
  assert.notEqual(await shell(ws, 'echo "$TMPDIR"'), await shell(second, 'echo "$TMPDIR"'));
  await ws.cleanup();
  await second.cleanup();
});

test('macOS: shell writes only in owned tree; Git can commit there', { skip: process.platform !== 'darwin' }, async t => {
  const { source, open } = await fixture(t);
  const a = await open('a');
  const b = await open('b');
  const other = await b.ensure();
  await shell(a, 'printf changed > lib/file');
  assert.equal(await shell(a, 'cat lib/file'), 'changed');
  for (const dir of [source, other.path]) {
    await assert.rejects(shell(a, `echo forbidden > "${dir}/lib/file"`), /not permitted|denied/i);
    assert.equal(await readFile(join(dir, 'lib/file'), 'utf8'), 'original\n');
  }
  await shell(a, 'git add lib/file && git commit -qm isolated');
  assert.notEqual(await git(a.directory, 'rev-parse', 'HEAD'), await git(source, 'rev-parse', 'HEAD'));
});
