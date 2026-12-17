import { basename } from 'node:path';
import { createLocalBashOperations, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { git, Workspace } from './src/workspace.ts';
import { routeFile, routeShell, routeContext, shellMode } from './src/routing.ts';

const files = new Set(['write', 'edit', 'read', 'grep', 'find', 'ls']);
const unsupported = new Set(['powershell', 'apply_patch', 'ast_grep_replace']);
const contextTools = new Set(['ctx_execute', 'ctx_batch']);
const brief = (error: unknown) => error instanceof Error ? error.message : String(error);
const help = '/wt status | create | list | retry | cleanup | settings';

export default function autoworktree(pi: ExtensionAPI) {
  let ws: Workspace | undefined;
  let problem: string | undefined = 'Session has not started.';
  let firstMutation: string | undefined;

  function status() {
    if (problem) return `Worktree unavailable: ${problem}`;
    if (!ws) return 'Not in a Git working tree. Pi tools are unchanged.';
    const tree = ws.current;
    return tree ? `${tree.ready ? 'Isolated' : 'Setup pending'} · ${tree.branch}\n${ws.directory}`
      : `Read only · ${ws.source}\nFirst write creates a worktree from HEAD.`;
  }

  function refresh(ctx: ExtensionContext) {
    const tree = ws?.current;
    const label = problem ? 'WT · blocked' : tree ? `${tree.ready ? 'Isolated' : 'Setup pending'} · ${tree.branch}`
      : ws ? `Read only · ${basename(ws.source)}` : undefined;
    ctx.ui.setStatus('pi-autoworktree', label);
  }

  pi.on('session_start', async (_, ctx) => {
    try {
      ws = await Workspace.open(ctx.cwd, ctx.sessionManager.getSessionId(), {
        root: process.env.PI_AUTOWORKTREE_ROOT,
        setup: process.env.PI_AUTOWORKTREE_SETUP,
        trusted: ctx.isProjectTrusted(),
      });
      problem = undefined;
    } catch (error) {
      problem = brief(error);
      ctx.ui.notify(status(), 'error');
    }
    refresh(ctx);
  });

  pi.on('session_shutdown', async () => {
    problem = 'Session has ended.';
    await ws?.close();
    ws = undefined;
  });

  pi.on('before_agent_start', event => {
    if (!ws && !problem) return;
    const guidance = [status(), 'Use repository-relative paths. Built-in file tools and bash are routed automatically.',
      'Use read, grep, find, ls and simple inspection commands for research. Changes start from committed HEAD, not local edits.',
      'Use only routed tools for changes. For context-mode use ctx_batch or foreground ctx_execute with language shell and no file parameter.',
      `Shell mode: ${shellMode()}. Report the isolated branch and path after changes.`];
    return { systemPrompt: `${event.systemPrompt}\n\n[pi-autoworktree]\n${guidance.join('\n')}` };
  });

  async function route(ctx: ExtensionContext, name: string, input: Record<string, unknown>) {
    const externalWrite = name === 'lsp_navigation' && input.apply === true;
    if (!files.has(name) && name !== 'bash' && !contextTools.has(name) && !unsupported.has(name) && !externalWrite) return;
    if (problem) throw new Error(problem);
    if (!ws) return;
    if (unsupported.has(name) || externalWrite) throw new Error(`${name} cannot be routed safely. Use built-in tools or bash.`);
    const previous = ws.current;
    try {
      if (contextTools.has(name)) {
        await routeContext(ws, name, input);
      } else if (name === 'bash') {
        if (typeof input.command !== 'string') throw new Error('Expected a shell command.');
        input.command = await routeShell(ws, input.command);
      } else {
        const write = name === 'write' || name === 'edit';
        if (write && !input.path) throw new Error('Missing output path.');
        input.path = await routeFile(ws, String(input.path || '.'), write);
      }
    } finally {
      if (ws.current !== previous) {
        refresh(ctx);
        ctx.ui.notify(status(), 'info');
      }
    }
  }

  pi.on('tool_call', async (event, ctx) => {
    try {
      const before = ws?.current;
      await route(ctx, event.toolName, event.input);
      if (!before && ws?.current?.ready) firstMutation = event.toolCallId;
    } catch (error) {
      return { block: true, reason: `pi-autoworktree: ${brief(error)}` };
    }
  });

  // The first change can happen mid-turn, before the next prompt refresh.
  pi.on('tool_result', event => {
    if (event.toolCallId !== firstMutation || !ws?.current) return;
    firstMutation = undefined;
    return {
      content: [...event.content, { type: 'text', text: `[pi-autoworktree] ${status()}\nBase: ${ws.current.base}. Local source edits were not copied.` }],
      structuredContent: event.structuredContent,
    };
  });

  pi.on('user_bash', (_, ctx) => {
    if (!ws && !problem) return;
    const local = createLocalBashOperations();
    return { operations: {
      async exec(command, cwd, options) {
        const input = { command };
        await route(ctx, 'bash', input);
        return local.exec(input.command, cwd, options);
      },
    } };
  });

  pi.registerCommand('wt', {
    description: help,
    async handler(args, ctx) {
      const action = args.trim() || 'status';
      if (!ws || problem) return ctx.ui.notify(status(), problem ? 'error' : 'info');
      try {
        if (['create', 'retry', 'cleanup'].includes(action) && !ctx.isIdle()) throw new Error('Wait until Pi is idle.');
        switch (action) {
          case 'create': await ws.ensure(); break;
          case 'retry': await ws.retry(); break;
          case 'cleanup': {
            const tree = ws.current;
            if (!tree || !ctx.hasUI) throw new Error('Cleanup requires an owned worktree and interactive confirmation.');
            if (!await ctx.ui.confirm('Remove clean worktree?', `${tree.path}\nBranch ${tree.branch} will be kept.`)) return;
            await ws.cleanup();
            break;
          }
          case 'list': return ctx.ui.notify(await git(ws.source, 'worktree', 'list'), 'info');
          case 'settings': return ctx.ui.notify(`Root: ${ws.root}\nSetup: ${ws.options.setup ?? 'none'}\nShell: ${shellMode()}`, 'info');
          case 'status': break;
          default: return ctx.ui.notify(help, 'info');
        }
        ctx.ui.notify(status(), 'info');
      } catch (error) {
        ctx.ui.notify(brief(error), 'error');
      } finally {
        refresh(ctx);
      }
    },
  });
}
