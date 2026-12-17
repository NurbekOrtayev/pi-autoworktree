import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { acquire } from './lease.ts';

const run = promisify(execFile);
const hash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24);
const gitEnv = { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };

export async function git(cwd: string, ...args: string[]) {
  const { stdout } = await run('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env: gitEnv, timeout: 120_000, maxBuffer: 8 * 1024 * 1024,
  });
  return stdout.replace(/\n$/, '');
}

export function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function absolute(value: string) {
  const expanded = value.startsWith('~/') ? join(homedir(), value.slice(2)) : value;
  if (!isAbsolute(expanded) || /[\x00-\x1f]/.test(expanded)) throw new Error('Expected an absolute path.');
  return resolve(expanded);
}

export interface Options {
  root?: string;
  setup?: string;
  trusted: boolean;
}

interface Binding {
  path: string;
  branch: string;
  base: string;
  admin: string;
  ready: boolean;
}

export class Workspace {
  readonly source: string;
  readonly common: string;
  readonly cwd: string;
  readonly root: string;
  readonly options: Options;
  private readonly key: string;
  private readonly state: string;
  private release?: () => Promise<void>;
  private binding?: Binding;
  private activating?: Promise<Binding>;

  private constructor(cwd: string, source: string, common: string, id: string, options: Options) {
    this.cwd = cwd;
    this.source = source;
    this.common = common;
    this.options = options;
    this.key = hash(id);
    this.state = join(common, 'pi-autoworktree', this.key);
    this.root = absolute(options.root ?? join(homedir(), '.local/share/pi-autoworktree'));
  }

  static async open(cwd: string, id: string, options: Options) {
    if (['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'].some(key => process.env[key])) {
      throw new Error('Unset Git directory/index overrides before starting Pi.');
    }
    let source: string;
    try {
      source = await git(cwd, 'rev-parse', '--show-toplevel');
    } catch (error) {
      if ((error as { stderr?: string }).stderr?.startsWith('fatal: not a git repository (or any ')) return;
      throw error;
    }
    const common = await realpath(await git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
    const workspace = new Workspace(await realpath(cwd), await realpath(source), common, id, options);
    if (!inside(workspace.source, workspace.cwd)) throw new Error('Unexpected Git working directory.');
    if (await workspace.load()) {
      await workspace.claim();
      try {
        workspace.binding = await workspace.load();
        if (workspace.binding) await workspace.verify(workspace.binding);
      } catch (error) {
        await workspace.close();
        throw error;
      }
    }
    return workspace;
  }

  get current() { return this.binding; }
  get directory() {
    return this.binding ? join(this.binding.path, relative(this.source, this.cwd)) : this.cwd;
  }

  private async claim() {
    if (this.release) return;
    await mkdir(join(this.common, 'pi-autoworktree'), { recursive: true, mode: 0o700 });
    this.release = await acquire(`${this.state}.lock`);
  }

  private async load(): Promise<Binding | undefined> {
    try {
      const value = JSON.parse(await readFile(`${this.state}.json`, 'utf8'));
      if (!value || typeof value.path !== 'string' || !isAbsolute(value.path) ||
          !basename(value.path).startsWith(`${this.key}-`) || value.branch !== `pi/${basename(value.path)}` ||
          typeof value.admin !== 'string' || typeof value.ready !== 'boolean' || !/^[a-f0-9]{40,64}$/.test(value.base)) {
        throw new Error('Invalid worktree binding.');
      }
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }

  private async save(binding: Binding) {
    const temp = `${this.state}.${randomUUID()}`;
    await writeFile(temp, JSON.stringify(binding), { mode: 0o600, flag: 'wx' });
    await rename(temp, `${this.state}.json`);
    this.binding = binding;
  }

  private async verify(tree: Binding) {
    const expected = [tree.admin, tree.path, `refs/heads/${tree.branch}`].join('\n');
    if (await realpath(tree.path) !== tree.path || !inside(join(this.common, 'worktrees'), tree.admin) ||
        await git(tree.path, 'rev-parse', '--absolute-git-dir', '--show-toplevel', '--symbolic-full-name', 'HEAD') !== expected) {
      throw new Error(`Worktree identity changed. Check ${tree.path} and restore ${tree.branch}.`);
    }
  }

  async check() {
    if (!this.binding) return;
    if (!this.release) throw new Error('Worktree lease closed.');
    if (!this.binding.ready) throw new Error(`Setup incomplete in ${this.binding.path}. Use /wt retry or /wt cleanup.`);
    await this.verify(this.binding);
  }

  async ensure(): Promise<Binding> {
    if (this.activating) return this.activating;
    this.activating = this.activate();
    try {
      return await this.activating;
    } finally {
      this.activating = undefined;
    }
  }

  private async activate() {
    await this.claim();
    this.binding ??= await this.load();
    if (this.binding) {
      await this.check();
      return this.binding;
    }
    if (this.options.setup && !this.options.trusted) throw new Error('Setup requires a trusted Pi project.');
    if (inside(this.source, this.root) || inside(this.common, this.root) || spaces.test(this.root)) {
      throw new Error('Choose a worktree root outside the repository and Git metadata, using ordinary spaces.');
    }
    const base = await git(this.source, 'rev-parse', '--verify', 'HEAD^{commit}');
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const folder = join(await realpath(this.root), `${basename(this.source)}-${hash(this.common)}`);
    if (inside(this.source, folder) || inside(this.common, folder)) throw new Error('Worktree root resolves inside the repository.');
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if (await realpath(folder) !== folder) throw new Error('Unsafe worktree parent.');
    const name = `${this.key}-${randomUUID().slice(0, 8)}`;
    const path = join(folder, name);
    const branch = `pi/${name}`;
    await git(this.source, 'worktree', 'add', '--quiet', '-b', branch, path, base);
    const admin = await git(path, 'rev-parse', '--absolute-git-dir');
    const tree = { path, branch, base, admin, ready: !this.options.setup };
    await this.save(tree);
    await this.verify(tree);
    if (!tree.ready) await this.retry();
    return this.binding!;
  }

  async retry() {
    const tree = this.binding;
    if (!tree || tree.ready || !this.release) throw new Error('No pending setup.');
    if (!this.options.setup || !this.options.trusted) throw new Error('Set a setup script and trust this project before retrying.');
    await this.verify(tree);
    try {
      await run(absolute(this.options.setup), [], { cwd: tree.path, timeout: 120_000,
        env: { ...process.env, PI_WT_SOURCE: this.source, PI_WT_BRANCH: tree.branch } });
    } catch {
      throw new Error(`Setup failed in ${tree.path}. Check the script, then use /wt retry.`);
    }
    await this.verify(tree);
    await this.save({ ...tree, ready: true });
  }

  async cleanup() {
    const tree = this.binding;
    if (!tree || !this.release || this.activating) throw new Error('No idle owned worktree.');
    await this.verify(tree);
    const status = await git(tree.path, 'status', '--porcelain=v1', '--ignored', '--untracked-files=all', '--ignore-submodules=none');
    if (status) throw new Error('Cleanup refused: modified, untracked or ignored files exist.');
    // status omits skip-worktree and assume-unchanged entries, including real edits.
    const flags = await git(tree.path, 'ls-files', '-v', '-z');
    if (/(^|\0)[a-zS] /.test(flags)) throw new Error('Cleanup refused: tracked files hidden from Git status.');
    await git(this.source, 'worktree', 'remove', tree.path);
    await unlink(`${this.state}.json`);
    this.binding = undefined;
    await this.close();
  }

  async close() {
    if (this.activating) await this.activating.catch(() => undefined);
    const release = this.release;
    this.release = undefined;
    await release?.();
  }
}

// Pi normalizes unicode spaces even in absolute file arguments. Never validate
// one spelling and pass a different, possibly escaping spelling to a built-in.
export const spaces = /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/;
async function inspect(path: string) {
  return lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
}

export async function checkFile(root: string, file: string) {
  if (!inside(root, file) || file === root || spaces.test(file)) throw new Error('Unsafe worktree path.');
  let current = root;
  for (const part of relative(root, file).split(sep)) {
    if (part.toLowerCase() === '.git') throw new Error('Git metadata cannot be edited.');
    current = join(current, part);
    const stat = await inspect(current);
    if (!stat) continue;
    if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1) || (!stat.isDirectory() && !stat.isFile())) {
      throw new Error(`Refusing link or special file: ${current}`);
    }
    if (stat.isDirectory() && await inspect(join(current, '.git'))) {
      throw new Error(`Nested repository: ${current}`);
    }
  }
}
