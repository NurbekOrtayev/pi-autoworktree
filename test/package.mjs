import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Test the actual distribution outside the development tree and its dependencies.
const dir = await mkdtemp(join(tmpdir(), 'pi-autoworktree-package-'));
try {
  const output = execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', dir], { encoding: 'utf8' });
  const [packed] = JSON.parse(output);
  assert.deepEqual(packed.files.map(file => file.path).sort(), [
    'CHANGELOG.md', 'LICENSE', 'README.md', 'index.ts', 'package.json',
    'src/lease.ts', 'src/routing.ts', 'src/workspace.ts',
  ]);
  execFileSync('tar', ['-xzf', join(dir, packed.filename), '-C', dir]);
  console.log(`Testing ${packed.filename} (${packed.size} bytes)`);
  execFileSync(process.execPath, ['--test', 'test/pi.test.mjs'], {
    stdio: 'inherit',
    env: { ...process.env, PI_WT_TEST_ENTRY: join(dir, 'package', 'index.ts') },
  });
} finally {
  await rm(dir, { recursive: true, force: true });
}
