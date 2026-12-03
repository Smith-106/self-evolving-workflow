import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { InputError, RM_RETRY_OPTIONS, renameWithRetry, stripBom, writeJsonAtomic } from '../common.js';
import {
  INSTALL_MANIFEST_VERSION,
  bundlePackageVersion,
  type InstallManifest,
  type InstalledSkillRecord,
} from './targets.js';

export function directorySha256(rootDir: string): string {
  const hash = createHash('sha256');
  const walk = (dir: string, prefix: string) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        hash.update(`dir:${rel}\n`);
        walk(full, rel);
      } else if (entry.isFile()) {
        hash.update(`file:${rel}\n`);
        hash.update(readFileSync(full));
      }
    }
  };
  walk(rootDir, '');
  return hash.digest('hex');
}

/** 检测目录树内是否包含任意符号链接。 */
export function hasNestedSymlink(rootDir: string): boolean {
  const walk = (dir: string): boolean => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const info = lstatSync(full);
      if (info.isSymbolicLink()) return true;
      if (info.isDirectory() && walk(full)) return true;
    }
    return false;
  };
  return walk(rootDir);
}

/** 递归校验源目录树不含符号链接，避免将未校验软链复制进宿主安装目录。 */
export function assertTreeHasNoSymlinks(rootDir: string): void {
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const info = lstatSync(full);
      if (info.isSymbolicLink()) {
        throw new InputError(`Symbolic links are not allowed inside Skill packages: ${full}`);
      }
      if (info.isDirectory()) walk(full);
    }
  };
  walk(rootDir);
}

/** 对比两个目录树的相对文件哈希，列出新增、删除或变更的相对路径。 */
export function listChangedFiles(bundleDir: string, diskDir: string): string[] {
  const collect = (rootDir: string): Map<string, string> => {
    const map = new Map<string, string>();
    const walk = (dir: string, prefix: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isSymbolicLink()) continue;
        const full = join(dir, entry.name);
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(full, rel);
        else if (entry.isFile()) map.set(rel, createHash('sha256').update(readFileSync(full)).digest('hex'));
      }
    };
    if (existsSync(rootDir)) walk(rootDir, '');
    return map;
  };
  const a = collect(bundleDir);
  const b = collect(diskDir);
  const changed = new Set<string>();
  for (const [k, v] of a) if (b.get(k) !== v) changed.add(k);
  for (const k of b.keys()) if (!a.has(k)) changed.add(k);
  return [...changed].sort();
}

export function skillVersion(skillDir: string, warnings?: string[]): string {
  const entry = join(skillDir, 'SKILL.md');
  if (existsSync(entry)) {
    const text = stripBom(readFileSync(entry, 'utf8'));
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    if (match) {
      try {
        const parsed = parseYaml(match[1]) as { version?: unknown } | null;
        if (typeof parsed?.version === 'string' && parsed.version.trim()) return parsed.version.trim();
        if (typeof parsed?.version === 'number') return String(parsed.version);
      } catch (error) {
        const msg = `Invalid SKILL.md frontmatter version in ${entry}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`;
        warnings?.push(msg);
      }
    }
  }
  return bundlePackageVersion();
}

export function readManifestWithError(path: string): { manifest: InstallManifest; manifestError?: string } {
  if (!existsSync(path)) return { manifest: { schema_version: INSTALL_MANIFEST_VERSION, targets: {} } };
  try {
    const parsed = JSON.parse(stripBom(readFileSync(path, 'utf8'))) as Partial<InstallManifest>;
    if (parsed.schema_version === INSTALL_MANIFEST_VERSION && parsed.targets && typeof parsed.targets === 'object' && !Array.isArray(parsed.targets)) {
      return {
        manifest: {
          schema_version: INSTALL_MANIFEST_VERSION,
          targets: parsed.targets,
          ...(parsed.plugins && typeof parsed.plugins === 'object' && !Array.isArray(parsed.plugins) ? { plugins: parsed.plugins } : {}),
        },
      };
    }
    return {
      manifest: { schema_version: INSTALL_MANIFEST_VERSION, targets: {} },
      manifestError: `Unsupported install manifest schema in ${path}`,
    };
  } catch (error) {
    return {
      manifest: { schema_version: INSTALL_MANIFEST_VERSION, targets: {} },
      manifestError: `Corrupt install manifest ${path}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export function readManifest(path: string): InstallManifest {
  return readManifestWithError(path).manifest;
}

export function writeManifest(path: string, manifest: InstallManifest): void {
  writeJsonAtomic(path, manifest);
}

/** 无条件校验安装父目录链和真实解析路径均不包含软链越界。 */
export function validateInstallDirectory(base: string, targetDir: string, label = 'Skills'): void {
  const root = resolve(base);
  const resolvedTarget = resolve(targetDir);
  if (root === resolvedTarget) return;
  const rel = relative(root, resolvedTarget);
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) {
    throw new InputError(`${label} directory must be inside the installation root`);
  }
  let current = root;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (info && (info.isSymbolicLink() || !info.isDirectory())) {
      throw new InputError('Use regular installation directories: ' + current);
    }
  }
  if (existsSync(resolvedTarget)) {
    const actual = relative(realpathSync(root), realpathSync(resolvedTarget));
    if (!actual || isAbsolute(actual) || actual === '..' || actual.startsWith('..' + sep)) {
      throw new InputError(`${label} directory must be inside the installation root`);
    }
  }
}

/** 将备份放在独立同级路径而非会被 `finally` 清理的 `stage` 目录内，确保回滚失败时原目录仍可恢复。 */
export function replacePathAtomic(staged: string, dest: string, backup = false): void {
  if (!backup) {
    renameWithRetry(staged, dest);
    return;
  }
  const backupPath = `${dest}.evolve-backup-${process.pid}-${randomUUID().slice(0, 6)}`;
  renameWithRetry(dest, backupPath);
  try {
    renameWithRetry(staged, dest);
  } catch (error) {
    if (!existsSync(dest) && existsSync(backupPath)) {
      renameWithRetry(backupPath, dest);
    }
    throw error;
  }
  rmSync(backupPath, { recursive: true, force: true, ...RM_RETRY_OPTIONS });
}

export function stageAndSyncDirectory(options: {
  parentDir: string;
  stagePrefix: string;
  itemName: string;
  dest: string;
  exists: boolean;
  prepareStaged: (stagedPath: string) => void;
}): void {
  const stage = mkdtempSync(join(options.parentDir, options.stagePrefix));
  try {
    const staged = join(stage, options.itemName);
    options.prepareStaged(staged);
    replacePathAtomic(staged, options.dest, options.exists);
  } finally {
    if (dirname(stage) === options.parentDir) {
      rmSync(stage, { recursive: true, force: true, ...RM_RETRY_OPTIONS });
    }
  }
}

export function updateSkillRecord(
  records: Record<string, InstalledSkillRecord>,
  name: string,
  version: string,
  sha256: string,
  now: string,
): void {
  const prev = records[name];
  records[name] = {
    version,
    sha256,
    installed_at: prev?.installed_at ?? now,
    updated_at: now,
  };
}

export function copyDirectoryAtomicContent(sourceDir: string, staged: string): void {
  assertTreeHasNoSymlinks(sourceDir);
  cpSync(sourceDir, staged, { recursive: true, force: false, errorOnExist: true });
}
