import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, Workspace } from '../src/workspace.ts';

export async function fixture(t, swiftSource) {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'pi-wt-test-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const source = join(tmp, "sample repo's");
  const root = join(tmp, 'test worktrees');
  await mkdir(join(source, 'lib'), { recursive: true });
  await git(source, 'init', '--quiet', '-b', 'main');
  await git(source, 'config', 'user.name', 'Fixture');
  await git(source, 'config', 'user.email', 'fixture@example.invalid');
  await git(source, 'config', 'commit.gpgSign', 'false');
  await writeFile(join(source, 'lib', 'file'), 'original\n');
  await writeFile(join(source, '.gitignore'), 'ignored\n');
  if (swiftSource !== undefined) await writeFile(join(source, 'lib/Example.swift'), swiftSource);
  await git(source, 'add', '.');
  await git(source, 'commit', '--quiet', '-m', 'fixture');
  const open = (id = 'one', options = {}, cwd = source) => Workspace.open(cwd, id, { root, trusted: true, ...options });
  return { tmp, source, root, open };
}
