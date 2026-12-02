import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  InputError, LEGACY_AGENT_MEMORY_DIR, openDb, requireText,
  resolveEvolveStorage, stripBom,
} from '../common.js';
import type { KnowledgePriorReuse, KnowledgeReadsReceipt } from '../knowledge-reads.js';
import type { ConversationMessage } from '../memory.js';
import type { WikiPrior } from '../workflow-knowledge.js';
import {
  workflowHash, workflowHeader, workflowMeta, workflowPath, workflowRecord,
  type ArtifactType, type WorkflowSkill,
} from '../workflow-skills.js';

export type StepStatus = 'pending' | 'running' | 'completed' | 'skipped';
export type RunStatus = 'running' | 'blocked' | 'failed' | 'cancelled' | 'sealed';

export interface BoundaryContract {
  in_scope?: string[];
  out_of_scope?: string[];
  constraints?: string[];
  definition_of_done?: string;
}

export interface SessionGoal {
  id: string;
  goal: string;
  boundary?: string;
  done_when?: string;
  evidence?: string;
  lifecycle?: string[];
  status?: string;
}

export interface SessionAmendment {
  id: string;
  recorded_at: string;
  previous_objective: string;
  objective: string;
  definition_of_done?: string;
  evidence: string[];
  reason?: string;
}

export interface SessionPolicy {
  auto_mode?: boolean;
  goal_mode?: boolean;
}

export interface WorkflowStep {
  id: string;
  command: string;
  args: string[];
  kind?: 'step' | 'decision';
  retry_max?: number;
  decision_ref?: string;
  stage?: string;
  goal_ref?: string;
}

export interface Step extends WorkflowStep {
  status: StepStatus;
  run_id?: string;
  decision?: 'proceed' | 'fix' | 'escalate';
  confidence?: number;
}

export interface Assignment {
  id: string;
  role: string;
  path: string;
  result?: { summary: string; sha256: string };
  cancellation?: string;
}

export interface Artifact extends ArtifactType {
  id: string;
  path: string;
  run_id: string;
  sha256: string;
  derived_from: string[];
  status: 'sealed';
  wiki_priors?: true;
}

export interface Run {
  id: string;
  owner: string;
  step_id: string;
  status: RunStatus;
  revision: number;
  skill: WorkflowSkill;
  task: { command: string; args: string[]; goal: string };
  inputs: string[];
  input_aliases: Record<string, string>;
  reads: Record<string, string>;
  retry_of_run_id?: string;
  started_at?: string;
  summary?: string;
  finished_at?: string;
  verdict?: 'done' | 'done_with_concerns';
  knowledge_reads?: KnowledgeReadsReceipt;
  closeout_evidence?: string;
  wiki_priors?: WikiPrior[];
  priors_reuse?: KnowledgePriorReuse[];
  assignments?: Record<string, Assignment>;
}

export interface Session {
  schema_version: 'evolve-session/1.0';
  id: string;
  objective: string;
  definition_of_done: string;
  boundary_contract?: BoundaryContract;
  goals?: SessionGoal[];
  amendments?: SessionAmendment[];
  policy?: SessionPolicy;
  status: 'open' | 'completed';
  revision: number;
  created_at: string;
  completed_at?: string;
  steps: Step[];
  runs: Run[];
  aliases: Record<string, string>;
  artifacts: Record<string, Artifact>;
}

export interface Mutation {
  actor: string;
  requestId?: string;
  revision?: number;
  runRevision?: number;
  evidence?: string[];
  reason?: string;
}

export interface Publication {
  artifact: Artifact;
  bytes: Buffer;
}

export interface NativeCloseoutJob {
  receipt_id: string;
  session_id: string;
  project: string;
  receipt: ReturnType<typeof evolveSessionReceipt>;
  state: 'pending' | 'running' | 'failed' | 'done';
  attempts: number;
  last_error: string | null;
  updated_at: string;
}

export const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024;

export function workflowId(value: unknown, label: string): string {
  const id = requireText(value, label);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(id) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|constructor|prototype)$/i.test(id)) {
    throw new InputError('Invalid ' + label + ': ' + id);
  }
  return id;
}

export function changed(id: string, expected: number | undefined, actual: number): void {
  if (expected !== undefined && expected !== actual) {
    throw new InputError('REVISION_CONFLICT ' + id + ': expected ' + expected + ', current ' + actual);
  }
}

export function findRun(session: Session, runId: string): Run {
  const run = session.runs.find(item => item.id === runId);
  if (!run) throw new InputError('Run not found: ' + runId);
  return run;
}

/** 生成 Session 内递增的 Run 编号（run-001 起），兼容历史 run-<uuid> 记录与已有目录。 */
export function nextRunId(session: Session, dirExists: (runId: string) => boolean): string {
  let max = 0;
  for (const run of session.runs) {
    const match = /^run-(\d+)$/.exec(run.id);
    if (match) {
      const n = Number(match[1]);
      if (Number.isSafeInteger(n) && n > max) max = n;
    }
  }
  let next = max + 1;
  let candidate = `run-${String(next).padStart(3, '0')}`;
  while (session.runs.some(run => run.id === candidate) || dirExists(candidate)) {
    next++;
    candidate = `run-${String(next).padStart(3, '0')}`;
  }
  return candidate;
}

export function findStep(session: Session, id: string): Step {
  const step = session.steps.find(item => item.id === id);
  if (!step) throw new InputError('Step not found: ' + id);
  return step;
}

export function isDecisionOnlyStep(step: Pick<WorkflowStep, 'kind' | 'command' | 'decision_ref'>): boolean {
  return step.kind === 'decision' || (!step.command && Boolean(step.decision_ref));
}

export function activeDecision(session: Session): Step | undefined {
  const gated = session.steps.find(step => step.status === 'completed' && step.decision_ref &&
    (step.decision === undefined || step.decision === 'escalate'));
  if (gated) return gated;
  const firstPending = session.steps.find(step => step.status === 'pending');
  return firstPending && isDecisionOnlyStep(firstPending) ? firstPending : undefined;
}

export function nextAction(session: Session) {
  const authority = session.policy?.auto_mode ? 'automatic' : 'manual';
  const active = session.runs.find(run => run.status === 'running' || run.status === 'blocked');
  const decision = activeDecision(session);
  if (session.status === 'completed') return { action: 'end', authority };
  if (active) return { action: active.status === 'running' ? 'execute' : 'recover', run_id: active.id, authority };
  if (decision) return { action: 'decide', decision_ref: decision.decision_ref, authority };
  if (session.steps.some(step => step.status === 'pending')) return { action: 'next', authority };
  return { action: 'complete', authority };
}

export function safeFile(root: string, path: string): Buffer | undefined {
  let file = root;
  for (const part of workflowPath(path).split('/')) {
    file = join(file, part);
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) return;
    if (info.isSymbolicLink()) throw new InputError('Workflow files must be regular entries: ' + path);
  }
  const info = lstatSync(file);
  if (!info.isFile() || info.size > MAX_ARTIFACT_BYTES) throw new InputError('Expected a regular file at most 5 MiB: ' + path);
  const bytes = readFileSync(file);
  if (bytes.length > MAX_ARTIFACT_BYTES) throw new InputError('Workflow file exceeds 5 MiB: ' + path);
  return bytes;
}

export function hasFiles(dir: string): boolean {
  const rootInfo = lstatSync(dir, { throwIfNoEntry: false });
  if (!rootInfo || !rootInfo.isDirectory()) return Boolean(rootInfo);
  for (const name of readdirSync(dir)) {
    const child = join(dir, name);
    const info = lstatSync(child, { throwIfNoEntry: false });
    if (!info) continue;
    if (info.isSymbolicLink() || !info.isDirectory()) return true;
    if (hasFiles(child)) return true;
  }
  return false;
}

export function expandSlot(directory: string, slot: string): string[] {
  if (!slot.includes('{')) return [slot];
  const parent = slot.slice(0, slot.lastIndexOf('/'));
  const dir = join(directory, workflowPath(parent));
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info) return [];
  if (!info.isDirectory()) throw new InputError('Invalid output directory: ' + parent);
  const pattern = slot.slice(parent.length + 1).split(/(\{[a-zA-Z_]+\})/).map(part =>
    part.startsWith('{') ? '[A-Za-z0-9_-]+' : part.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')).join('');
  return readdirSync(dir).filter(path => new RegExp('^' + pattern + '$').test(path)).map(path => parent + '/' + path);
}

export function artifactMetadata(path: string, bytes: Buffer) {
  const text = stripBom(bytes.toString('utf8'));
  if (path.endsWith('.json') || path.endsWith('.ndjson')) {
    const records = path.endsWith('.ndjson') ? text.trim().split(/\r?\n/).map(line => JSON.parse(line)) : [JSON.parse(text)];
    return workflowMeta(workflowRecord(records[0], 'artifact body')._meta);
  }
  return workflowMeta(workflowHeader(text));
}

export function workflowDbPath(root: string): string {
  return resolveEvolveStorage(root, ['workflow.db'], join(resolve(root), LEGACY_AGENT_MEMORY_DIR, 'workflow.db'));
}

export function readEvolveSessions(root: string, id?: string): Session[] {
  const path = workflowDbPath(root);
  if (!existsSync(path)) return [];
  const db = openDb(path, true);
  try {
    const rows = id ? db.prepare('SELECT body FROM sessions WHERE id = ?').all(id)
      : db.prepare('SELECT body FROM sessions ORDER BY id').all();
    return rows.map(row => JSON.parse(String(row.body)) as Session);
  } finally {
    db.close();
  }
}

export function listEvolveSessionSummaries(
  db: DatabaseSync,
  filter?: { status?: 'open' | 'completed'; query?: string },
) {
  const query = filter?.query?.trim().toLowerCase();
  const sql = filter?.status
    ? "SELECT body FROM sessions WHERE json_extract(body, '$.status') = ? ORDER BY id"
    : 'SELECT body FROM sessions ORDER BY id';
  const rows = (filter?.status ? db.prepare(sql).all(filter.status) : db.prepare(sql).all()) as Array<{ body: string }>;
  return rows.map(row => {
    const session = JSON.parse(String(row.body)) as Session;
    return {
      id: session.id,
      objective: session.objective,
      status: session.status,
      orchestration_revision: session.revision,
      steps: session.steps,
      ...(session.goals ? { goals: session.goals } : {}),
      ...(session.policy ? { policy: session.policy } : {}),
      continuation: nextAction(session),
    };
  }).filter(item => !query || item.id.toLowerCase().includes(query) || item.objective.toLowerCase().includes(query));
}

/** Run 结局：被重试、失败、阻塞、取消或带顾虑完成均视为非干净结局。 */
export function runOutcome(session: Session, run: Run): 'clean' | 'non_clean' | 'pending' {
  if (run.status === 'failed' || run.status === 'blocked' || run.status === 'cancelled' ||
      run.verdict === 'done_with_concerns' || session.runs.some(other => other.retry_of_run_id === run.id)) {
    return 'non_clean';
  }
  return run.status === 'sealed' ? 'clean' : 'pending';
}

/** Session 完成后提示自进化的信号，供完成回执与提醒共用。 */
export function sessionEvolveSignals(session: Session): string[] {
  const signals: string[] = [];
  if (session.runs.some(run => Boolean(run.retry_of_run_id))) signals.push('run_retry');
  if (session.runs.some(run => run.status === 'failed' || run.status === 'blocked' || run.status === 'cancelled')) {
    signals.push('non_clean_run');
  }
  if (session.runs.some(run => run.verdict === 'done_with_concerns')) signals.push('done_with_concerns');
  if (session.runs.length > 0 && session.runs.every(run => !run.knowledge_reads?.reads.length && !run.knowledge_reads?.searches.length)) {
    signals.push('empty_knowledge_reads');
  }
  return signals;
}

export function evolveSessionReceipt(
  session: Session,
  excludedRunIds: ReadonlySet<string> = new Set(),
): { schema_version: 'evolve-session-completion/1.0'; id: string; session_id: string; recorded_at: string; messages: ConversationMessage[] } {
  if (session.status !== 'completed' || !session.completed_at) {
    throw new InputError('Complete the Evolve Session before harvesting its evidence');
  }
  return {
    schema_version: 'evolve-session-completion/1.0',
    id: workflowHash(JSON.stringify([session.id, session.created_at, session.completed_at, session.revision])).slice(7),
    session_id: session.id,
    recorded_at: session.completed_at,
    messages: session.runs.filter(run => !excludedRunIds.has(run.id)).flatMap(run => {
      const timestamp = run.finished_at ?? session.completed_at!;
      return [
        {
          id: run.id + ':outcome',
          role: 'tool' as const,
          timestamp,
          content: [run.task.command + ' ' + run.status, run.summary, run.retry_of_run_id && 'retries ' + run.retry_of_run_id]
            .filter(Boolean).join('. '),
        },
        ...(run.knowledge_reads ? [{
          id: run.id + ':knowledge-reads',
          role: 'tool' as const,
          timestamp,
          content: JSON.stringify(run.knowledge_reads),
        }] : []),
      ];
    }),
  };
}

export function ensureNativeCloseouts(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS native_closeouts (
    receipt_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, project TEXT NOT NULL,
    receipt TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','running','failed','done')),
    attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, updated_at TEXT NOT NULL,
    FOREIGN KEY(session_id) REFERENCES sessions(id)
  ) STRICT;`);
}

export function readNativeCloseoutJobs(root: string, session?: string): NativeCloseoutJob[] {
  const path = workflowDbPath(root);
  if (!existsSync(path)) return [];
  const db = openDb(path, true);
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'native_closeouts'").get()) return [];
    const rows = session === undefined
      ? db.prepare('SELECT * FROM native_closeouts ORDER BY updated_at, receipt_id').all()
      : db.prepare('SELECT * FROM native_closeouts WHERE session_id = ? ORDER BY updated_at, receipt_id').all(session);
    return rows.map(row => ({ ...row, receipt: JSON.parse(String(row.receipt)) })) as NativeCloseoutJob[];
  } finally {
    db.close();
  }
}

/** The completion receipt is immutable; only the processing state changes. */
export function updateNativeCloseoutJob(
  root: string,
  receiptId: string,
  state: NativeCloseoutJob['state'],
  error?: string,
): void {
  const db = openDb(workflowDbPath(root));
  try {
    db.prepare(`UPDATE native_closeouts SET state = ?, last_error = ?, updated_at = ?,
      attempts = attempts + ? WHERE receipt_id = ? AND state != 'done'`)
      .run(state, error ?? null, new Date().toISOString(), state === 'running' ? 1 : 0, receiptId);
  } finally {
    db.close();
  }
}

export function nativeCloseoutProject(root: string): string {
  return basename(resolve(root));
}
