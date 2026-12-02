import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import type { DatabaseSync as SqliteDatabaseSync } from 'node:sqlite';

export const EVOLVE_DIR = '.evolve';
export const LEGACY_AGENT_MEMORY_DIR = '.agent-memory';
export const WIN32_TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
export const RENAME_RETRY_DELAYS_MS = [25, 50, 100, 200, 400] as const;
export const RM_RETRY_OPTIONS = { maxRetries: 5, retryDelay: 50 } as const;

let sleepBuffer: Int32Array | undefined;

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  sleepBuffer ??= new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(sleepBuffer, 0, 0, ms);
}

export interface RenameRetryOptions {
  platform?: NodeJS.Platform;
  delaysMs?: readonly number[];
  rename?: (from: string, to: string) => void;
  sleep?: (ms: number) => void;
}

/**
 * Windows 下刚写入的目录或文件可能被 Defender 或宿主文件监听器短暂占用，
 * 导致 MoveFileExW 瞬时返回 EPERM / EBUSY / EACCES；仅在 win32 对瞬态锁码做短退避重试。
 */
export function renameWithRetry(from: string, to: string, options: RenameRetryOptions = {}): void {
  const platform = options.platform ?? process.platform;
  const delays = options.delaysMs ?? RENAME_RETRY_DELAYS_MS;
  const rename = options.rename ?? renameSync;
  const sleep = options.sleep ?? sleepSync;
  for (let attempt = 0; ; attempt += 1) {
    try {
      rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const retryable = platform === 'win32' && typeof code === 'string' && WIN32_TRANSIENT_RENAME_CODES.has(code);
      if (!retryable || attempt >= delays.length) throw error;
      sleep(delays[attempt]);
    }
  }
}

export function stripBom(text: string): string {
  return text.replace(/^\uFEFF/, '');
}

export function sha256Hex(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function sha256Prefixed(value: Buffer | string): string {
  return 'sha256:' + sha256Hex(value);
}

export function assertObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InputError(`Invalid ${label}`);
  }
  return value as Record<string, unknown>;
}

/**
 * 以临时独占写入 + win32 重试重命名原子落盘文本/二进制内容，避免半截文件或瞬态锁冲突。
 */
export function writeTextAtomic(path: string, content: Buffer | string, options?: { mode?: number }): void {
  mkdirSync(dirname(path), { recursive: true, ...(options?.mode !== undefined && process.platform !== 'win32' ? { mode: 0o700 } : {}) });
  const temp = join(dirname(path), `.evolve-${process.pid}-${randomUUID().slice(0, 8)}.tmp`);
  try {
    writeFileSync(temp, content, {
      ...(typeof content === 'string' ? { encoding: 'utf8' as const } : {}),
      flag: 'wx',
      ...(options?.mode !== undefined ? { mode: options.mode } : {}),
    });
    renameWithRetry(temp, path);
  } finally {
    rmSync(temp, { force: true, ...RM_RETRY_OPTIONS });
  }
}

export function writeJsonAtomic(path: string, value: unknown, options?: { mode?: number; compact?: boolean }): void {
  const serialized = options?.compact ? JSON.stringify(value) : JSON.stringify(value, null, 2) + '\n';
  writeTextAtomic(path, serialized, options);
}

/**
 * 解析项目的 `.evolve` 包裹目录。若目标目录本身已名为 `.evolve`（如全局 `~/.evolve`），则直接返回以避免双重嵌套。
 */
export function evolveDir(root: string): string {
  const resolved = resolve(root);
  return basename(resolved) === EVOLVE_DIR ? resolved : join(resolved, EVOLVE_DIR);
}

/**
 * 拼接项目 `.evolve/` 目录下的子路径。
 */
export function evolvePath(root: string, ...segments: string[]): string {
  return join(evolveDir(root), ...segments);
}

/**
 * 优先使用 `.evolve/` 下的新路径；若新路径尚不存在而旧路径已存在，则兼容回退到旧路径。
 */
export function resolveEvolveStorage(root: string, segments: string[], legacyPath?: string): string {
  const target = evolvePath(root, ...segments);
  if (existsSync(target)) return target;
  if (legacyPath && existsSync(legacyPath)) return legacyPath;
  return target;
}

function loadDatabaseSync(): typeof SqliteDatabaseSync {
  const originalEmitWarning = process.emitWarning;
  // 仅在首次加载 node:sqlite 时屏蔽其 ExperimentalWarning，避免污染 stderr 或外层 JSON 解析。
  process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
    const message = typeof warning === 'string' ? warning : warning?.message;
    const type = typeof args[0] === 'string'
      ? args[0]
      : (args[0] as { type?: string } | undefined)?.type ?? (warning as { name?: string })?.name;
    if (type === 'ExperimentalWarning' && message?.includes('SQLite')) return;
    return (originalEmitWarning as (...params: unknown[]) => void).apply(process, [warning, ...args]);
  }) as typeof process.emitWarning;
  try {
    const require = createRequire(import.meta.url);
    return (require('node:sqlite') as typeof import('node:sqlite')).DatabaseSync;
  } finally {
    process.emitWarning = originalEmitWarning;
  }
}

export const DatabaseSync = loadDatabaseSync();

export class InputError extends Error {}
export class NotFoundError extends Error {}

export function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new InputError(`${label} must be a non-empty string`);
  }
  return value.trim();
}

export function searchLimit(limit = 10): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new InputError('limit must be an integer between 1 and 100');
  }
  return limit;
}

export function pageOffset(page: number, limit: number): number {
  const offset = (page - 1) * limit;
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(offset + limit)) {
    throw new InputError('page must be a positive integer with a supported offset');
  }
  return offset;
}

export function pagination(page: number, limit: number, hasNext: boolean) {
  return { page, limit, previousPage: page > 1 ? page - 1 : null, nextPage: hasNext ? page + 1 : null };
}

export function openDb(path: string, readOnly = false): SqliteDatabaseSync {
  const db = new DatabaseSync(path, { readOnly });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    if (!readOnly) db.exec('PRAGMA journal_mode = WAL');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const activeTransactionDepth = new WeakMap<SqliteDatabaseSync, number>();

export function transaction<T>(db: SqliteDatabaseSync, run: () => T): T {
  const depth = activeTransactionDepth.get(db) ?? 0;
  if (depth === 0) {
    db.exec('BEGIN IMMEDIATE');
    activeTransactionDepth.set(db, 1);
    try {
      const result = run();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // 保留导致事务回滚的原始错误，不被二次 ROLLBACK 异常掩盖。
      }
      throw error;
    } finally {
      activeTransactionDepth.delete(db);
    }
  }

  const savepoint = `sp_evolve_${depth}`;
  db.exec(`SAVEPOINT ${savepoint}`);
  activeTransactionDepth.set(db, depth + 1);
  try {
    const result = run();
    db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    return result;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    } catch {
      // 保留导致 savepoint 回滚的原始错误。
    }
    throw error;
  } finally {
    activeTransactionDepth.set(db, depth);
  }
}
