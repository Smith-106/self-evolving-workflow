import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evolvePath, InputError, stripBom } from '../common.js';
import type { MemoryStore } from '../memory.js';
import type { KnowledgeFilters, KnowledgeLayer, KnowledgeStore } from '../kb.js';
import { KnowledgeReads, validateKnowledgeReads, type KnowledgeReadsReceipt } from '../knowledge-reads.js';
import type { LlmClient } from '../upstream/llm.js';
import { isRepositoryId, isWikiCategory, type WikiContext } from '../wiki-entry.js';
import type { Wiki } from '../wiki.js';
import type { OutputFormat } from '../search-format.js';

export type KnowledgeScope = 'project' | 'global' | 'local';
export type WriteScope = 'project' | 'global';

export interface CliWikiContext extends WikiContext {
  repositoryExplicit?: boolean;
}

interface RawContextFile {
  task?: string;
  paths?: string[];
  categories?: string[];
  repository?: string;
  keyword?: string;
  includePathScoped?: boolean;
}

export interface KnowledgeCliEnv {
  invocation: 'evolve';
  command: string;
  action: string | undefined;
  args: string[];
  values: Record<string, unknown>;
  root: string;
  globalRoot: string;
  scope: KnowledgeScope;
  writeScope: WriteScope;
  writeRoot: string;
  format: OutputFormat;
  verbose: boolean;
  limit?: number;
  page?: number;
  hop?: number;
  kind?: 'episodic' | 'reference' | 'constraint';
  status?: string;
  contextValues: CliWikiContext;
  filters: KnowledgeFilters;
  wiki: Wiki;
  modelClient: () => LlmClient;
  traceFile?: string;
  initialTrace?: KnowledgeReadsReceipt;
  knowledgeReads?: KnowledgeReads;
  hookInput?: unknown;
  print: (result: unknown, pretty?: boolean) => void;
  persistTrace: () => void;
  withTrace: (result: unknown) => unknown;
  openMemory: (layerRoot: string, readOnly: boolean, projectLayer: boolean) => MemoryStore;
  openKnowledge: (writable?: boolean) => KnowledgeStore;
  prefix: () => Array<string>;
}

export function readJsonWithBom(path: string): unknown {
  return JSON.parse(stripBom(readFileSync(path, 'utf8')));
}

export function readContextFile(path: string): RawContextFile {
  const value = readJsonWithBom(path);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InputError('Context file must contain a JSON object');
  }
  const input = value as Record<string, unknown>;
  const list = (field: 'paths' | 'categories'): string[] | undefined => {
    if (input[field] === undefined) return undefined;
    if (!Array.isArray(input[field]) || input[field].some(item => typeof item !== 'string' || !item.trim())) {
      throw new InputError(`Context file ${field} must be a list of non-empty strings`);
    }
    return [...new Set((input[field] as string[]).map(item => item.trim()))];
  };
  const text = (field: 'task' | 'repository' | 'keyword'): string | undefined => {
    if (input[field] === undefined) return undefined;
    if (typeof input[field] !== 'string' || !input[field].trim()) throw new InputError(`Context file ${field} must be a non-empty string`);
    return input[field].trim();
  };
  if (input.includePathScoped !== undefined && typeof input.includePathScoped !== 'boolean') {
    throw new InputError('Context file includePathScoped must be boolean');
  }
  return {
    task: text('task'),
    paths: list('paths'),
    categories: list('categories'),
    repository: text('repository'),
    keyword: text('keyword'),
    ...(input.includePathScoped === undefined ? {} : { includePathScoped: input.includePathScoped as boolean }),
  };
}

function detectRepositoryId(root: string): string | undefined {
  for (const candidate of [evolvePath(root, 'repository.json'), join(resolve(root), '.workflow', 'repository.json')]) {
    if (!existsSync(candidate)) continue;
    try {
      const parsed = readJsonWithBom(candidate) as { repo_id?: unknown };
      if (isRepositoryId(parsed?.repo_id)) return parsed.repo_id;
    } catch {
      // 忽略无法解析的仓储元数据，保留显式参数控制。
    }
  }
  return undefined;
}

export function cliWikiContext(values: Record<string, unknown>, root: string): CliWikiContext {
  const file = typeof values['context-file'] === 'string' ? readContextFile(values['context-file']) : {};
  const paths = Array.isArray(values.path) ? values.path as string[] : file.paths;
  const rawCategories = Array.isArray(values.category) ? values.category as string[] : file.categories;
  if (rawCategories && !rawCategories.every(isWikiCategory)) throw new InputError('Unknown knowledge category');
  const explicitRepository = typeof values.repository === 'string' ? values.repository : file.repository;
  const repository = explicitRepository ?? detectRepositoryId(root);
  if (repository && !isRepositoryId(repository)) throw new InputError('Expected a persisted repository UUID');
  return {
    task: typeof values.task === 'string' ? values.task : file.task,
    paths,
    categories: rawCategories,
    repository,
    repositoryExplicit: explicitRepository !== undefined,
    keyword: typeof values.keyword === 'string' ? values.keyword : file.keyword,
    includePathScoped: typeof values['include-path-scoped'] === 'boolean'
      ? values['include-path-scoped'] : file.includePathScoped,
  };
}

function decodeWorkspaceCandidate(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  if (value.startsWith('file:')) {
    try {
      return fileURLToPath(value);
    } catch {
      return undefined;
    }
  }
  return value;
}

export function resolveHookRoot(rawRoot: string, input: unknown): string | undefined {
  if (rawRoot !== 'auto') return resolve(rawRoot);
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const event = input as Record<string, unknown>;
  const candidate = decodeWorkspaceCandidate(event.cwd)
    ?? (Array.isArray(event.workspacePaths) ? decodeWorkspaceCandidate(event.workspacePaths[0]) : undefined);
  return candidate && existsSync(candidate) ? resolve(candidate) : undefined;
}

export function commandFlags(flags: Record<string, string | number | boolean | undefined>): string[] {
  return Object.entries(flags).flatMap(([key, value]) => {
    if (value === undefined || value === false) return [];
    if (value === true) return [`--${key}`];
    if (String(value).startsWith('-')) return [`--${key}=${value}`];
    return [`--${key}`, String(value)];
  });
}

export function hasOtherPage(pagination: { previousPage: number | null; nextPage: number | null }): boolean {
  return pagination.previousPage !== null || pagination.nextPage !== null;
}

export function numberOption(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  const text = typeof value === 'string' ? value : String(value);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new InputError(label + ' must be a non-negative integer');
  }
  return Number(text);
}

export function floatOption(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = String(value).trim();
  const parsed = trimmed ? Number(trimmed) : Number.NaN;
  if (!Number.isFinite(parsed)) throw new InputError(label + ' must be a finite number');
  return parsed;
}

export function revisionOption(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const result = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(result)) throw new InputError('Invalid revision: ' + value);
  return result;
}

export function selectOption<T extends string>(value: string | undefined, choices: readonly T[], label: string): T {
  if (choices.some(item => item === value)) return value as T;
  throw new InputError(label + ' must be one of: ' + choices.join(', '));
}

export function initTraceTracker(traceFile: string | undefined, traceFlag: unknown) {
  const initialTrace = traceFile && existsSync(traceFile)
    ? validateKnowledgeReads(readJsonWithBom(traceFile)) : undefined;
  const knowledgeReads = traceFlag || traceFile ? new KnowledgeReads(initialTrace) : undefined;
  const persistTrace = () => {
    if (!knowledgeReads || !traceFile) return;
    mkdirSync(dirname(resolve(traceFile)), { recursive: true });
    writeFileSync(traceFile, JSON.stringify(knowledgeReads.toJSON(), null, 2) + '\n');
  };
  const withTrace = (result: unknown) => {
    if (!knowledgeReads) return result;
    persistTrace();
    return result && typeof result === 'object' && !Array.isArray(result)
      ? { ...result, knowledge_reads: knowledgeReads.toJSON() } : { result, knowledge_reads: knowledgeReads.toJSON() };
  };
  return { initialTrace, knowledgeReads, persistTrace, withTrace };
}

export type LayerFactory = (layerScope: 'project' | 'global', layerRoot: string) => KnowledgeLayer;
