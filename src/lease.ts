import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';

// POSIX rename can replace an empty directory, never a non-empty one. Publish a
// complete lease in one step. A stale reaper only unlinks the exact nonce it saw.
export async function acquire(path: string): Promise<() => Promise<void>> {
  const nonce = randomUUID();
  const name = `${encodeURIComponent(hostname())}:${process.pid}:${nonce}`;
  const candidate = `${path}.${nonce}`;
  await mkdir(candidate, { mode: 0o700 });
  try {
    await writeFile(join(candidate, name), '', { flag: 'wx' });
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await rename(candidate, path);
        return async () => {
          await unlink(join(path, name));
          // Another owner can publish between unlink and rmdir.
          await rmdir(path).catch(ignoreReplaced);
        };
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
      const owners = await readdir(path).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      if (!owners.length) continue;
      const [host, pid] = owners[0].split(':');
      if (owners.length !== 1 || host !== encodeURIComponent(hostname()) || !/^[1-9]\d*$/.test(pid)) {
        throw new Error(`Cannot verify session lease: ${path}`);
      }
      try {
        process.kill(Number(pid), 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        await unlink(join(path, owners[0])).catch(ignoreMissing);
        continue;
      }
      throw new Error(`This session is already open in PID ${pid}. Use /new for a separate worktree.`);
    }
    throw new Error('Session lease busy; try again.');
  } catch (error) {
    await unlink(join(candidate, name)).catch(ignoreMissing);
    await rmdir(candidate);
    throw error;
  }
}

function ignoreMissing(error: NodeJS.ErrnoException) {
  if (error.code !== 'ENOENT') throw error;
}

function ignoreReplaced(error: NodeJS.ErrnoException) {
  if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') ignoreMissing(error);
}
