# Changelog

## 0.1.0

- First stable release. Install with `pi install npm:pi-autoworktree`.
- No runtime changes since the release candidate.

## 0.1.0-beta.1

- Create a session-owned Git worktree on the first mutation, or manually with `/wt create`.
- Resume an existing checkout after session switches or an interrupted process.
- Route built-in file tools, Bash, user shell commands, and supported context-mode shell calls.
- Restrict macOS shell writes and supply a private temporary directory for compiler jobs.
- Confirm clean checkout removal without deleting the branch.
