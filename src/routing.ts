import { mkdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkFile, git, inside, spaces, type Workspace } from './workspace.ts';

export async function routeFile(ws: Workspace, input: string, write: boolean) {
  if (spaces.test(input)) throw new Error('Use ordinary spaces in worktree paths.');
  let raw = input.replace(/^@/, '');
  if (raw === '~' || raw.startsWith('~/')) raw = join(homedir(), raw.slice(1));
  if (raw.startsWith('file://')) raw = fileURLToPath(raw);
  const from = resolve(ws.cwd, raw);
  const origin = inside(ws.source, from);
  const owned = ws.current && inside(ws.current.path, from);
  if (!origin && !owned) {
    if (write) throw new Error('Write outside this session’s repository refused.');
    return from;
  }
  const rel = relative(origin ? ws.source : ws.current!.path, from);
  if (write && !ws.current) {
    await checkFile(ws.source, from);
    const dirty = await git(ws.source, '--literal-pathspecs', 'status', '--porcelain', '--ignored', '--', rel);
    if (dirty) throw new Error('Source path has uncommitted or ignored content. Run /wt create and re-read it from HEAD first.');
  }
  if (write) await ws.ensure();
  else await ws.check();
  const target = join(ws.current?.path ?? ws.source, rel);
  if (write) await checkFile(ws.current!.path, target);
  return target;
}

// A convenience heuristic, not a security boundary. Unknown commands isolate
// first. Do not evaluate or rewrite user shell syntax to discover intent.
export function inspection(command: string) {
  const simple = command.trim();
  if (!simple || /[\n\r;&<>`$()\\]/.test(simple)) return false;
  return simple.split('|').every(part => {
    const line = part.trim();
    if (/^git\s+(status|diff|log|show|branch --show-current|rev-parse|ls-files|grep|worktree list)(\s|$)/.test(line)) {
      return !/--(output|ext-diff|exec|open-files-in-pager|textconv|filters|no-index)|\s-O/.test(line);
    }
    if (/^find(\s|$)/.test(line)) return !/-(delete|exec|ok|fprint|fls)/.test(line);
    if (/^rg(\s|$)/.test(line)) return !/--(pre|hostname-bin)/.test(line);
    return /^(pwd|ls|cat|head|tail|wc|grep|stat|which|whoami|uname|du|cut)(\s|$)/.test(line);
  });
}

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

export function shellMode() {
  if (process.env.PI_AUTOWORKTREE_SHELL === 'cwd') return 'cwd';
  return process.platform === 'darwin' ? 'sandbox-exec' : 'guarded';
}

function profile(ws: Workspace) {
  const tree = ws.current;
  const allowed = ['/dev/null'];
  if (tree) {
    allowed.push(tree.path, tree.admin, join(ws.common, 'objects'));
    // Permit Git to advance this branch, not the source checkout's index/HEAD.
    for (const dir of ['refs/heads', 'logs/refs/heads']) {
      const ref = join(ws.common, dir, tree.branch);
      allowed.push(ref, `${ref}.lock`);
    }
  }
  const rules = allowed.map(path => `(subpath ${JSON.stringify(path)})`).join(' ');
  return `(version 1)(allow default)(deny file-write* (require-not (require-any ${rules})))`;
}

export async function routeContext(ws: Workspace, name: string, input: Record<string, unknown>) {
  if (name === 'ctx_execute') {
    if (input.language !== 'shell' || typeof input.code !== 'string' || input.file !== undefined || input.background) {
      throw new Error('Use foreground ctx_execute with language shell and no file parameter; pass relative paths in code.');
    }
    input.code = await routeShell(ws, input.code);
    return;
  }
  const { commands } = input;
  if (!Array.isArray(commands) || !commands.length || !commands.every(command => typeof command === 'string')) {
    throw new Error('Expected an array of shell commands.');
  }
  // Route the whole batch to one snapshot, even if a read comes before a write.
  if (shellMode() !== 'guarded' && commands.some(command => !inspection(command))) await ws.ensure();
  input.commands = await Promise.all(commands.map(command => routeShell(ws, command)));
}

export async function routeShell(ws: Workspace, command: string) {
  const inspect = inspection(command);
  const mode = shellMode();
  // Without a sandbox only accept a narrow subset, not arbitrary flags,
  // shell expansions, command chains or Git output/external-command options.
  const safe = /^(?:pwd|git status(?: --short)?|git worktree list|(?:ls|cat|head|tail|wc|grep|stat|rg)(?: [a-zA-Z0-9_./-]+)*)$/;
  if (mode === 'guarded' && (!inspect || !command.trim().split('|').every(part => safe.test(part.trim())))) {
    throw new Error('No shell sandbox available. Use edit/write or explicitly opt into PI_AUTOWORKTREE_SHELL=cwd.');
  }
  if (!inspect) await ws.ensure();
  else await ws.check();
  const cwd = ws.directory;
  if (await realpath(cwd) !== cwd) throw new Error('Working directory changed or is a symlink.');
  const sandbox = mode === 'sandbox-exec' ? `/usr/bin/sandbox-exec -p ${quote(profile(ws))} ` : '';
  let env = 'unset OLDPWD; export GIT_OPTIONAL_LOCKS=0;';
  if (mode === 'sandbox-exec' && ws.current) {
    // Give compilers a private scratch area without granting writes to shared /tmp.
    const tmp = join(ws.current.admin, 'pi-tmp');
    await mkdir(tmp, { recursive: true, mode: 0o700 });
    if (await realpath(tmp) !== tmp) throw new Error('Worktree temporary directory changed.');
    env += ` export TMPDIR=${quote(`${tmp}/`)};`;
  }
  return `cd -- ${quote(cwd)} || exit 1\n${env} exec ${sandbox}/bin/bash --noprofile --norc -c ${quote(command)}`;
}
