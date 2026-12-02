import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { NotFoundError, requireText, stripBom } from '../common.js';
import type { AgentMode, AgentSessionStatus, WorktreeSpec } from '../orchestrator.js';
import { revisionOption, selectOption } from './context.js';

export const agentHelp = [
  'Usage: evolve agent <action> [options]',
  '',
  '  exec <prompt>                  Delegate a turn (--to codex|agy|claude, --mode analysis|write)',
  '  providers                      List supported CLI providers and local availability',
  '  list                           List agent sessions (--to <provider>, --status <status>)',
  '  create <prompt>                Start a persistent session (alias: start; --id <id>)',
  '  get <id>                       Inspect an agent session record (alias: status)',
  '  send <id> <prompt>             Run a follow-up turn in a persistent session',
  '  delete <id>                    Close an agent session (alias: close; --remove-worktree)',
  '  worktree list|remove [<path>]  Inspect or remove Git agent worktrees',
  '',
  'Options:',
  '  --to, --tool <name>            codex (default), agy, claude',
  '  --mode <mode>                  analysis (default, read-only) | write',
  '  --model <model>                Model override',
  '  --cd <dir>                     Working directory relative to --root',
  '  --prompt-file <path>           Read prompt from file relative to --cd',
  '  --session <id> --run <id>      Inject bound Evolve Run context (exec/create)',
  '  --agent-session, --id <id>     Persistent session ID in .evolve/orchestrator.db',
  '  --worktree <name>              Create/run in isolated Git worktree (--isolate auto-names)',
  '  --branch <name>                Branch name for created worktree',
  '  --base-ref <ref>               Base ref for created worktree (default HEAD)',
  '  --keep-worktree                Preserve auto-created worktree after ephemeral exec',
  '  --remove-worktree              Remove worktree on agent delete/close (--force, --delete-branch)',
  '  --stream                       Emit JSONL AgentStreamEvent lines to stdout',
  '  --timeout <ms>                 Turn timeout in milliseconds',
  '',
  'Read the full delegation spec, prompt template, and retry rules:',
  '  evolve skill workflows show agent-usage',
].join('\n');

async function withRunContext(root: string, prompt: string, session?: string, run?: string): Promise<string> {
  if ((session === undefined) !== (run === undefined)) {
    const { InputError } = await import('../common.js');
    throw new InputError('Supply both Session and Run identifiers');
  }
  if (!session || !run) return prompt;
  const { WorkflowStore, workflowId } = await import('../workflow-runtime.js');
  const sessionId = workflowId(session, 'Session ID');
  const runId = workflowId(run, 'Run ID');
  const store = new WorkflowStore(root);
  try {
    const packet = store.brief(sessionId, runId);
    return prompt + '\n\nEvolve Run context: ' + JSON.stringify({
      root, session_id: sessionId, run_id: runId, run_dir: packet.run_dir,
    }) + '\nUse the Evolve CLI to read this Run: evolve run get ' + runId +
      ' --session ' + sessionId + ' --root ' + JSON.stringify(root) +
      '. Resolve knowledge with evolve search "<query>" --mode context --session ' + sessionId +
      ' --reads ' + JSON.stringify(join(packet.run_dir, 'knowledge-reads.json')) +
      '. Read bound Skills and artifacts with evolve run skill-read and evolve run artifact-read.';
  } finally {
    store.close();
  }
}

function buildWorktreeSpec(values: {
  worktree?: string; isolate?: boolean; branch?: string; 'base-ref'?: string;
}): WorktreeSpec | undefined {
  if (!values.worktree && !values.isolate && !values.branch && !values['base-ref']) return undefined;
  return {
    ...(values.worktree ? { name: values.worktree } : {}),
    ...(values.branch ? { branch: values.branch } : {}),
    ...(values['base-ref'] ? { baseRef: values['base-ref'] } : {}),
  };
}

function resolvePromptText(cwd: string, promptFile: string | undefined, args: string[]): string {
  return requireText(promptFile ? stripBom(readFileSync(resolve(cwd, promptFile), 'utf8')) : args.join(' '), 'prompt');
}

export async function runAgentExecCommand(root: string, values: Record<string, unknown>, args: string[]) {
  const { AgentManager } = await import('../orchestrator.js');
  const provider = (values.to as string | undefined) ?? (values.tool as string | undefined) ?? 'codex';
  const mode = selectOption((values.mode as string | undefined) ?? 'analysis', ['analysis', 'write'] as const, 'mode') as AgentMode;
  const cwd = resolve(root, (values.cd as string | undefined) ?? '.');
  const prompt = await withRunContext(
    root,
    resolvePromptText(cwd, values['prompt-file'] as string | undefined, args),
    values.session as string | undefined,
    values.run as string | undefined,
  );
  const worktree = buildWorktreeSpec(values as { worktree?: string; isolate?: boolean; branch?: string; 'base-ref'?: string });
  const timeoutMs = revisionOption(values.timeout as string | undefined);
  const stream = Boolean(values.stream);

  const manager = new AgentManager({ root });
  try {
    const result = await manager.delegate({
      provider,
      prompt,
      cwd,
      mode,
      model: values.model as string | undefined,
      worktree,
      keepWorktree: Boolean(values['keep-worktree']),
      timeoutMs,
      agentSessionId: values['agent-session'] as string | undefined,
      inheritStderr: !stream,
      providerOptions: stream ? { jsonEvents: true } : undefined,
      onEvent: stream ? event => process.stdout.write(JSON.stringify(event) + '\n') : undefined,
    });
    if (stream) return undefined;
    return {
      executor: result.executor,
      output: result.output,
      ...(result.sessionId ? { session_id: result.sessionId } : {}),
      ...(result.externalSessionId ? { external_session_id: result.externalSessionId } : {}),
      ...(result.worktree ? { worktree: result.worktree } : {}),
    };
  } finally {
    await manager.close();
  }
}

export async function runAgentSubcommand(
  root: string,
  action: string | undefined,
  args: string[],
  values: Record<string, unknown>,
  print: (value: unknown) => void,
): Promise<void> {
  if (action === 'exec') {
    const delegated = await runAgentExecCommand(root, values, args);
    if (delegated !== undefined) print(delegated);
    return;
  }
  const { AgentManager, agentIdentifier } = await import('../orchestrator.js');
  const manager = new AgentManager({ root });
  try {
    if (action === 'providers') return print(manager.listProviders());
    if (action === 'list') {
      const status = values.status === undefined
        ? undefined
        : selectOption(values.status as string, ['idle', 'running', 'completed', 'interrupted', 'failed', 'closed'] as const, 'agent session status') as AgentSessionStatus;
      return print(manager.listSessions({ provider: (values.to as string | undefined) ?? (values.tool as string | undefined), status }));
    }
    if (action === 'status') {
      const id = agentIdentifier((values.id as string | undefined) ?? (values['agent-session'] as string | undefined) ?? args[0]);
      const record = manager.getSession(id);
      if (!record) throw new NotFoundError(`Agent session not found: ${id}`);
      return print(record);
    }
    if (action === 'close') {
      const id = agentIdentifier((values.id as string | undefined) ?? (values['agent-session'] as string | undefined) ?? args[0]);
      return print(await manager.closeSession(id, {
        removeWorktree: Boolean(values['remove-worktree']),
        forceWorktree: Boolean(values.force),
        deleteBranch: values['delete-branch'] === undefined ? true : Boolean(values['delete-branch']),
      }));
    }
    if (action === 'start') {
      const provider = (values.to as string | undefined) ?? (values.tool as string | undefined) ?? 'codex';
      const mode = selectOption((values.mode as string | undefined) ?? 'analysis', ['analysis', 'write'] as const, 'mode') as AgentMode;
      const cwd = resolve(root, (values.cd as string | undefined) ?? '.');
      const prompt = await withRunContext(
        root,
        resolvePromptText(cwd, values['prompt-file'] as string | undefined, args),
        values.session as string | undefined,
        values.run as string | undefined,
      );
      const worktree = buildWorktreeSpec(values as { worktree?: string; isolate?: boolean; branch?: string; 'base-ref'?: string });
      const timeoutMs = revisionOption(values.timeout as string | undefined);
      const stream = Boolean(values.stream);
      const session = await manager.createSession({
        sessionId: (values.id as string | undefined) ?? (values['agent-session'] as string | undefined),
        provider,
        cwd,
        mode,
        model: values.model as string | undefined,
        worktree,
        timeoutMs,
        persistent: true,
        inheritStderr: !stream,
        providerOptions: stream ? { jsonEvents: true } : undefined,
      });
      const turn = await manager.runTurn(session.id, {
        prompt,
        mode,
        model: values.model as string | undefined,
        timeoutMs,
        onEvent: stream ? event => process.stdout.write(JSON.stringify(event) + '\n') : undefined,
      });
      if (stream) return;
      return print({ session: manager.getSession(session.id) ?? session, turn });
    }
    if (action === 'send') {
      const id = agentIdentifier((values.id as string | undefined) ?? (values['agent-session'] as string | undefined) ?? args[0]);
      const promptArgs = values.id || values['agent-session'] ? args : args.slice(1);
      const cwd = resolve(root, (values.cd as string | undefined) ?? '.');
      const prompt = resolvePromptText(cwd, values['prompt-file'] as string | undefined, promptArgs);
      const mode = values.mode === undefined ? undefined : selectOption(values.mode as string, ['analysis', 'write'] as const, 'mode') as AgentMode;
      const timeoutMs = revisionOption(values.timeout as string | undefined);
      const stream = Boolean(values.stream);
      await manager.resumeSession(id, {
        ...(mode ? { mode } : {}),
        ...(values.model ? { model: values.model as string } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        inheritStderr: !stream,
        ...(stream ? { providerOptions: { jsonEvents: true } } : {}),
      });
      const turn = await manager.runTurn(id, {
        prompt,
        mode,
        model: values.model as string | undefined,
        timeoutMs,
        onEvent: stream ? event => process.stdout.write(JSON.stringify(event) + '\n') : undefined,
      });
      if (stream) return;
      return print({ session: manager.getSession(id), turn });
    }
    if (action === 'worktree') {
      const sub = selectOption(args[0] ?? 'list', ['list', 'remove'] as const, 'worktree action');
      if (sub === 'list') return print(manager.worktrees.list(root));
      const target = requireText(args[1] ?? (values.path as string | undefined), 'worktree path');
      return print(manager.worktrees.remove(resolve(root, target), {
        force: Boolean(values.force),
        deleteBranch: Boolean(values['delete-branch']),
        repoRoot: root,
      }));
    }
    const { InputError } = await import('../common.js');
    throw new InputError('Unknown agent command: ' + (action ?? ''));
  } finally {
    await manager.close();
  }
}
