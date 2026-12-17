# pi-autoworktree

Give each [Pi](https://pi.dev/) editing session its own Git branch and worktree. Ask questions and inspect files without creating a checkout. Start editing and Pi routes supported tools into a new worktree based on the current HEAD.

**Beta:** tested with Pi 1.10.0 on macOS. This is a workflow tool, not a security boundary. Review the [limits](#limits-and-recovery) before using it with other extensions.

## Install the beta

```sh
pi install npm:pi-autoworktree@beta
```

Start a new Pi session inside a Git project. Run `/wt status` to verify that the extension loaded. If you already have a local copy, use only one installation at a time. To unregister the npm package, run `pi remove npm:pi-autoworktree`.

## Try one session from source

Start **inside an existing Git working tree with at least one commit**. Use a disposable project first. From this extension's directory:

```sh
extension="$PWD/index.ts"
cd /path/to/project
pi -e "$extension"
```

1. Run `/wt status`. Ask Pi to read a file. No worktree should appear.
2. Ask Pi to edit a tracked file. The status changes to **Isolated**; `/wt status` shows the branch and directory. Inspect changes there, not in the original checkout.
3. Use `/new` and edit the same file. `/wt list` should show two separate checkouts. Resume the first Pi session to return to its changes.

To opt into persistent installation later, use `pi install /absolute/path/to/pi-autoworktree` and restart Pi. To unregister, use `pi remove /absolute/path/to/pi-autoworktree`. Removing the extension does **not** remove any worktrees. Don't load two copies or combine it with another worktree/remote-tool extension.

## Behavior

- `pi`, `/new` and forks start independently. Resuming a saved session restores its checkout. Outside a Git working tree **no protection is active**, even if a later shell command uses `cd` into a repository.
- The first `write`, `edit`, or shell command not recognized as inspection triggers creation. Ordinary `read`, `ls`, `grep`, `find`, `git status` and simple inspection pipelines stay lazy. Unknown commands, including some read-only scripts, can create a worktree. This is tool-based, not a prompt classifier.
- A new checkout uses the source **HEAD at creation time**. Uncommitted, ignored and untracked files are **not copied**. If the first write targets local changes, use `/wt create` and re-read the committed version. Keep source changes separate. Subdirectories are preserved.
- Uses Pi's `tool_call` hook without replacing built-in tools or changing the Pi process directory. Built-in file paths relative to the session or absolute under the original checkout map into the worktree. Writes outside it, through existing links, or into `.git` are refused. Reads of unrelated absolute paths are still possible. Use relative paths in shell commands: absolute paths inside shell text are not rewritten.
- The branch is `pi/<session-hash>-<nonce>`. The extension stores a binding and an exclusive local process lease in the Git common directory under `pi-autoworktree/`. Reopening an active binding is refused. After a dead process, the next local session can reclaim its lease. Use a local POSIX filesystem, not shared or synced storage.
- Shutdown releases the lease; it never merges, commits or deletes the checkout. Review, commit and integrate changes yourself. A branch alone does not preserve uncommitted files.

## Commands

| Command | Action |
| --- | --- |
| `/wt` or `/wt status` | Show current mode and path. |
| `/wt create` | Create early, or reuse this session's worktree. |
| `/wt list` | Show Git's worktree list for this repository. |
| `/wt settings` | Show root, setup script and shell mode. |
| `/wt retry` | Explicitly retry failed setup in the same checkout. |
| `/wt cleanup` | Confirm removal of this session's clean checkout. Keeps the branch. |

Cleanup is interactive, requires an idle session, checks ownership and branch identity, refuses modified, untracked, ignored and status-hidden files, and never uses `--force`. Check `git status --ignored` before cleanup. A later mutation starts a **new** branch from the source HEAD, not the retained branch.

## Configuration

Set environment variables **before** starting Pi. No repository-local setup script is discovered or executed automatically by the extension.

| Variable | Default / meaning |
| --- | --- |
| `PI_AUTOWORKTREE_ROOT` | `~/.local/share/pi-autoworktree`; use an absolute path outside project checkouts. |
| `PI_AUTOWORKTREE_SETUP` | Optional absolute path to an executable (no shell arguments). Runs only for a trusted Pi project, in the new checkout root, with `PI_WT_SOURCE` and `PI_WT_BRANCH`. Timeout: 120 seconds. |
| `PI_AUTOWORKTREE_SHELL` | Unset: macOS `sandbox-exec`, otherwise guarded inspection only. `cwd` explicitly opts into working-directory routing **without** OS write protection. |

A failed setup keeps the checkout but blocks ordinary routed operations until `/wt retry` succeeds or the clean checkout is removed. Only use trusted, idempotent scripts: setup runs with your normal account permissions, **outside** the shell profile. Extension-managed Git operations disable Git hooks. Git filters and existing repository configuration are not sandboxed.

## Tool compatibility

- **context-mode:** `ctx_batch` and foreground `ctx_execute` with `language: "shell"` use the same routing and shell policy as Bash. A mixed read/write batch runs entirely in the isolated checkout. Use relative paths in code; the `file` shortcut, background mode and non-shell runtimes are blocked. Context-mode's own indexes and history are not relocated.
- **macOS builds:** isolated shells get a per-worktree `TMPDIR` inside the linked Git admin directory. Treat this as disposable scratch: Git removes it during cleanup. Point compiler caches and build products into the worktree. For example, use `swiftc -module-cache-path .cache …` and `xcodebuild -derivedDataPath .derived …`. Shared caches can still report permission errors. A successful single-file compile does not establish support for a full Xcode build, signing, or a simulator launch.
- **Pi Lens and subagents:** loading these alongside the extension was tested, not routing their internal operations. Do not let another writer or a child agent edit the same checkout. Give independent writers their own sessions and worktrees.

## Limits and recovery

- On macOS, routed Bash, `!` and `!!` commands run under `/usr/bin/sandbox-exec`. The profile limits file writes to the worktree, its Git admin area, Git objects, the matching branch/ref logs and `/dev/null`. It can block normal builds, temp files, caches and tools that need other locations. There is no automatic fallback if the sandbox fails. It does not isolate reads, network access, subprocess services or shared Git objects. The OS utility is deprecated and may not be available everywhere.
- On Linux the default only permits a narrow list of simple shell inspections. Use built-in file tools for changes. `cwd` mode is for trusted commands only: a shell can still target other paths or use `cd`. Linux was not tested on this machine.
- This is **not** containment for untrusted code. Pi itself, shell prefixes, other extensions, MCP, subagents, and editor integrations can still act in the original directory. The extension blocks several known unroutable tools (`powershell`, `apply_patch`, `ast_grep_replace`, and applying LSP changes). Other custom tools are not automatically routed. Avoid conflicting hooks. File checks run before execution and cannot eliminate filesystem races.
- Do not move a bound checkout or change its branch manually. On a missing checkout or branch mismatch, routed operations stop rather than falling back to the original. Inspect `git worktree list --porcelain`, restore the expected checkout/branch if possible, then restart Pi. Use a new session to work independently. Check for orphaned trees after an interruption during creation or cleanup, or when using ephemeral sessions. Never delete an unknown lease or another session's files.

## Development

Node 22.18+ with native TypeScript stripping, npm and Git are required.

```sh
npm ci --ignore-scripts
npm run check
```

Tests create temporary Git fixtures. Integration tests launch separate Pi RPC processes with isolated homes and a local scripted model. No model account is needed. By default, tests load no third-party extensions. For optional integration checks, set these variables before running `node --test test/pi.test.mjs`:

- `PI_WT_TEST_ENTRY`: path to an unpacked package's `index.ts` (defaults to the development copy).
- `PI_WT_TEST_EXTENSIONS`: colon-separated paths to trusted Pi extensions. Set `PI_WT_TEST_FIRST=1` to test the opposite load order.
- `PI_WT_TEST_SWIFT`: path to a standalone, non-sensitive Swift source file to compile for the iOS Simulator using local Xcode. The test copies it into a temporary fixture only.

## License

[MIT](LICENSE) © 2026 NurbekOrtayev.
