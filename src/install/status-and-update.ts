import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { InputError, RM_RETRY_OPTIONS } from '../common.js';
import {
  hasEvolveAgentFiles,
  installAgentsToTarget,
  summarizeAgentResults,
  targetAgentStatuses,
} from './agents.js';
import {
  copyDirectoryAtomicContent,
  directorySha256,
  listChangedFiles,
  readManifest,
  readManifestWithError,
  skillVersion,
  stageAndSyncDirectory,
  updateSkillRecord,
  validateInstallDirectory,
  writeManifest,
} from './fs-sync.js';
import { activeInstructionLabels, managedInstructionStatus, provisionInstructions } from './instructions.js';
import { applyPluginTargets, hasPluginManifest, installPlugins, resolvePluginTarget } from './plugins.js';
import {
  bundle,
  bundlePackageVersion,
  hasEvolveSkillFiles,
  installHosts,
  manifestPath,
  parseInstallHosts,
  projectRootTarget,
  retiredShippedSkills,
  scopeAndHost,
  selectSkills,
  shippedSkills,
  source,
  workflowDocuments,
  workflowTitle,
  type InstallHost,
  type InstallOptions,
  type InstallScope,
  type InstallSkillsOptions,
  type InstallTarget,
  type InstalledSkillRecord,
  type SkillInstallStatus,
  type UpdateOptions,
} from './targets.js';

function installSkillsToTarget(
  target: InstallTarget,
  scope: InstallScope,
  projectRoot: string,
  requested: string[],
  options: InstallSkillsOptions = {},
) {
  const shipped = shippedSkills();
  const skills = selectSkills(shipped, requested);
  const skillsDir = target.skillsDir;
  validateInstallDirectory(target.installBase, skillsDir, 'Skills');
  mkdirSync(skillsDir, { recursive: true });

  const filePath = manifestPath(projectRoot, scope);
  const manifest = readManifest(filePath);
  const targetKey = resolve(skillsDir);
  const existingRecord = manifest.targets[targetKey];
  const skillRecords: Record<string, InstalledSkillRecord> = { ...(existingRecord?.skills ?? {}) };
  const now = new Date().toISOString();

  const installed: string[] = [];
  const upgraded: string[] = [];
  const kept: string[] = [];

  for (const name of skills) {
    const dest = join(skillsDir, name);
    const sourceDir = join(source, name);
    const bundleHash = directorySha256(sourceDir);
    const bundleVer = skillVersion(sourceDir);
    const destInfo = lstatSync(dest, { throwIfNoEntry: false });

    if (destInfo?.isSymbolicLink()) throw new InputError('Use a regular skill directory: ' + dest);
    if (destInfo && !existsSync(join(dest, 'SKILL.md')) && !options.force) {
      throw new InputError('Existing directory has no SKILL.md: ' + dest);
    }

    const exists = Boolean(destInfo);
    const currentDiskHash = destInfo?.isDirectory() ? directorySha256(dest) : undefined;
    const isSameContent = Boolean(currentDiskHash && currentDiskHash === bundleHash);
    const shouldReplace = exists && (options.force || (options.upgrade && !isSameContent));

    if (!exists || shouldReplace) {
      stageAndSyncDirectory({
        parentDir: skillsDir,
        stagePrefix: '.evolve-install-',
        itemName: name,
        dest,
        exists,
        prepareStaged: staged => copyDirectoryAtomicContent(sourceDir, staged),
      });
      if (exists) upgraded.push(name);
      else installed.push(name);
      updateSkillRecord(skillRecords, name, bundleVer, bundleHash, now);
    } else {
      kept.push(name);
      // 补录历史未建档的已存在 Skill，便于后续状态检查与升级识别。
      if (!skillRecords[name]) {
        updateSkillRecord(skillRecords, name, skillVersion(dest), currentDiskHash!, now);
      }
    }
  }

  const pruned: string[] = [];
  if (options.prune) {
    const shippedSet = new Set(shipped);
    const candidates = new Set([
      ...Object.keys(skillRecords).filter(name => !shippedSet.has(name)),
      ...retiredShippedSkills,
    ]);
    validateInstallDirectory(target.installBase, skillsDir, 'Skills');
    const targets = [...candidates].sort().map(name => {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.endsWith('.')) {
        throw new InputError('Invalid Skill name in install manifest: ' + name);
      }
      const dest = resolve(skillsDir, name);
      if (dirname(dest) !== resolve(skillsDir)) {
        throw new InputError('Prune target must be inside the skills directory: ' + name);
      }
      return { name, dest };
    });
    for (const { name, dest } of targets) {
      const info = lstatSync(dest, { throwIfNoEntry: false });
      if (info && !info.isSymbolicLink() && info.isDirectory()) {
        if (dirname(realpathSync(dest)) !== realpathSync(skillsDir)) {
          throw new InputError('Prune target must be inside the skills directory: ' + name);
        }
        rmSync(dest, { recursive: true, force: true, ...RM_RETRY_OPTIONS });
        pruned.push(name);
      }
      delete skillRecords[name];
    }
  }

  const agentInstall = installAgentsToTarget(target, target.installBase, existingRecord?.agents ?? {}, now, options);

  manifest.targets[targetKey] = {
    scope,
    host: target.host ?? null,
    skills_dir: skillsDir,
    agents_dir: target.agentsDir,
    instructions: target.instructions,
    updated_at: now,
    package_version: bundlePackageVersion(),
    skills: skillRecords,
    agents: agentInstall.records,
  };
  writeManifest(filePath, manifest);

  return {
    skills,
    installed,
    upgraded,
    kept,
    pruned,
    agents_dir: agentInstall.agents_dir,
    agents: {
      names: agentInstall.agents,
      installed: agentInstall.installed,
      upgraded: agentInstall.upgraded,
      kept: agentInstall.kept,
      pruned: agentInstall.pruned,
    },
    manifest_path: filePath,
  };
}

export function installSkills(root: string, requested: string[], hostArg?: string, options: InstallSkillsOptions = {}) {
  if (!hostArg) return installSkillsToTarget(projectRootTarget(root), 'project', root, requested, options);
  const selectedHosts = parseInstallHosts(hostArg);
  if (selectedHosts.length === 1) {
    const target = scopeAndHost(root, 'project', selectedHosts[0]);
    const result = installSkillsToTarget(target, 'project', root, requested, options);
    return { ...result, host: target.host, skills_dir: target.skillsDir };
  }
  const targets = selectedHosts.map(host => {
    const target = scopeAndHost(root, 'project', host);
    const result = installSkillsToTarget(target, 'project', root, requested, options);
    return { host: target.host, skills_dir: target.skillsDir, ...result };
  });
  return {
    skills: targets[0].skills,
    installed: [...new Set(targets.flatMap(item => item.installed))],
    upgraded: [...new Set(targets.flatMap(item => item.upgraded))],
    kept: [...new Set(targets.flatMap(item => item.kept))],
    pruned: [...new Set(targets.flatMap(item => item.pruned))],
    agents: summarizeAgentResults(targets),
    manifest_path: targets[0].manifest_path,
    targets,
  };
}

export function installStatus(root: string, options: { scope?: InstallScope; host?: string } = {}) {
  const scope: InstallScope = options.scope ?? 'project';
  const filePath = manifestPath(root, scope);
  const { manifest, manifestError } = readManifestWithError(filePath);
  const shipped = shippedSkills();
  const shippedSet = new Set(shipped);
  const sourceHashCache = new Map<string, string>();
  const sourceVersionCache = new Map<string, string>();
  const warnings: string[] = [];

  for (const name of shipped) {
    const dir = join(source, name);
    sourceHashCache.set(name, directorySha256(dir));
    sourceVersionCache.set(name, skillVersion(dir, warnings));
  }

  let targets: InstallTarget[];
  if (options.host) {
    targets = parseInstallHosts(options.host).map(host => scopeAndHost(root, scope, host));
  } else if (scope === 'user') {
    targets = installHosts.map(host => scopeAndHost(root, scope, host));
  } else {
    const allProjectTargets = [projectRootTarget(root), ...installHosts.map(host => scopeAndHost(root, scope, host))];
    const active = allProjectTargets.filter(target =>
      Boolean(manifest.targets[resolve(target.skillsDir)]) || existsSync(target.skillsDir) || existsSync(target.agentsDir),
    );
    targets = active.length ? active : [projectRootTarget(root)];
  }

  const targetStatuses = targets.map(target => {
    const targetKey = resolve(target.skillsDir);
    const record = manifest.targets[targetKey];
    const trackedSkills = record?.skills ?? {};
    const names = [...new Set([...shipped, ...Object.keys(trackedSkills), ...retiredShippedSkills])].sort();
    const knownNames = new Set(names);
    const untrackedSkills = existsSync(target.skillsDir)
      ? readdirSync(target.skillsDir, { withFileTypes: true })
          .filter(entry => entry.isDirectory() && !knownNames.has(entry.name) && existsSync(join(target.skillsDir, entry.name, 'SKILL.md')))
          .map(entry => entry.name)
          .sort()
      : [];
    const skills = names.flatMap<SkillInstallStatus>(name => {
      const dest = join(target.skillsDir, name);
      const onDisk = existsSync(join(dest, 'SKILL.md'));
      const tracked = trackedSkills[name];
      if (!shippedSet.has(name)) {
        if (!onDisk && !tracked) return [];
        return [{ name, status: 'retired' as const, on_disk: onDisk, tracked_in_manifest: Boolean(tracked) }];
      }
      const sourceDir = join(source, name);
      const bundleHash = sourceHashCache.get(name)!;
      const bundleVer = sourceVersionCache.get(name)!;
      if (!onDisk) {
        return [{
          name,
          status: 'not_installed' as const,
          on_disk: false,
          tracked_in_manifest: Boolean(tracked),
          bundle_version: bundleVer,
          bundle_sha256: bundleHash,
        }];
      }
      const diskHash = directorySha256(dest);
      const status = diskHash === bundleHash ? ('up_to_date' as const) : ('outdated' as const);
      return [{
        name,
        status,
        on_disk: true,
        tracked_in_manifest: Boolean(tracked),
        installed_version: tracked?.version ?? skillVersion(dest, warnings),
        bundle_version: bundleVer,
        installed_sha256: diskHash,
        bundle_sha256: bundleHash,
        ...(status === 'outdated' ? { changed_files: listChangedFiles(sourceDir, dest) } : {}),
      }];
    });
    const agents = targetAgentStatuses(target, record);
    return {
      ...(target.host ? { host: target.host } : {}),
      root: target.target,
      skills_dir: target.skillsDir,
      agents_dir: target.agentsDir,
      instructions: target.instructions,
      instructions_status: managedInstructionStatus(target.instructions,
        activeInstructionLabels(root, scope, target.instructions, [target.skillsLabel])),
      manifest_recorded: Boolean(record),
      package_version: record?.package_version ?? null,
      updated_at: record?.updated_at ?? null,
      summary: {
        up_to_date: skills.filter(item => item.status === 'up_to_date').length,
        outdated: skills.filter(item => item.status === 'outdated').length,
        not_installed: skills.filter(item => item.status === 'not_installed').length,
        retired: skills.filter(item => item.status === 'retired').length,
        untracked: untrackedSkills.length,
      },
      ...(untrackedSkills.length ? { untracked_skills: untrackedSkills } : {}),
      skills,
      agents,
    };
  });

  return {
    schema_version: 'evolve-install-status/1.0',
    scope,
    manifest_path: filePath,
    manifest_exists: existsSync(filePath),
    ...(manifestError ? { manifest_error: manifestError } : {}),
    ...(warnings.length ? { warnings } : {}),
    bundle_version: bundlePackageVersion(),
    targets: targetStatuses,
  };
}

function applySkillTargets(
  root: string,
  scope: InstallScope,
  targets: InstallTarget[],
  requested: string[],
  options: InstallSkillsOptions,
) {
  const targetResults = targets.map(entry => {
    const result = installSkillsToTarget(entry, scope, root, requested, options);
    return {
      ...(entry.host ? { host: entry.host } : {}),
      root: entry.target,
      skills_dir: entry.skillsDir,
      instructions: entry.instructions,
      skillsLabel: entry.skillsLabel,
      installBase: entry.installBase,
      ...result,
    };
  });
  const instructionGroups = new Map<string, { base: string; labels: string[] }>();
  for (const entry of targetResults) {
    const group = instructionGroups.get(entry.instructions) ?? { base: entry.installBase, labels: [] };
    group.labels.push(entry.skillsLabel);
    instructionGroups.set(entry.instructions, group);
  }
  for (const [instructionsPath, group] of instructionGroups) {
    provisionInstructions(instructionsPath, activeInstructionLabels(root, scope, instructionsPath, group.labels), group.base);
  }
  return targetResults;
}

export async function installWorkflow(root: string, options: InstallOptions) {
  if (options.plugin) return installPlugins(root, options);
  const shipped = shippedSkills();
  let scope: InstallScope = options.scope ?? 'project';
  let selectedHosts = options.host === undefined ? undefined : parseInstallHosts(options.host);
  let useProjectRoot = false;
  let requested = options.skill ?? [];
  if (!options.yes) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new InputError('Use an interactive terminal or pass --yes');
    }
    const ui = createInterface({ input: process.stdin, output: process.stdout });
    try {
      process.stdout.write(workflowTitle + ' installer\n\n');
      if (!options.scope && !selectedHosts) {
        const answer = (await ui.question('Install to [1] project or [2] user profile [1]? ')).trim();
        if (answer && answer !== '1' && answer !== '2') throw new InputError('Choose project (1) or user (2)');
        scope = answer === '2' ? 'user' : 'project';
      }
      if (!selectedHosts) {
        if (scope === 'project') {
          const answer = (await ui.question('Host [1] Codex (.codex), [2] Claude (.claude), [3] Agy (.agents), [4] All or [5] Generic (skills/) [3]? ')).trim() || '3';
          if (!['1', '2', '3', '4', '5'].includes(answer)) {
            throw new InputError('Choose Codex (1), Claude (2), Agy (3), All (4) or Generic (5)');
          }
          if (answer === '5') useProjectRoot = true;
          else selectedHosts = answer === '1' ? ['codex'] : answer === '2' ? ['claude'] : answer === '3' ? ['agy'] : [...installHosts];
        } else {
          const answer = (await ui.question('Host [1] Codex, [2] Claude, [3] Agy or [4] All [1]? ')).trim() || '1';
          if (!['1', '2', '3', '4'].includes(answer)) throw new InputError('Choose Codex (1), Claude (2), Agy (3) or All (4)');
          selectedHosts = answer === '1' ? ['codex'] : answer === '2' ? ['claude'] : answer === '3' ? ['agy'] : [...installHosts];
        }
      }
      const targets = useProjectRoot
        ? [projectRootTarget(root)]
        : selectedHosts!.map(host => scopeAndHost(root, scope, host));
      if (!requested.length) {
        process.stdout.write(shipped.map((name, index) => {
          const present = targets.every(entry => existsSync(join(entry.skillsDir, name, 'SKILL.md')));
          const outdated = present && targets.some(entry =>
            directorySha256(join(entry.skillsDir, name)) !== directorySha256(join(source, name)));
          const tag = outdated ? ' (outdated)' : present ? ' (present)' : '';
          return `  ${index + 1}. ${name}${tag}`;
        }).join('\n') + '\n');
        const answer = (await ui.question('Skill numbers, comma separated [all]? ')).trim();
        if (answer && answer.toLowerCase() !== 'all') {
          const positions = answer.split(',').map(value => value.trim());
          if (positions.some(value => !/^\d+$/.test(value) || !shipped[Number(value) - 1])) {
            throw new InputError('Choose Skill numbers from the list');
          }
          requested = positions.map(value => shipped[Number(value) - 1]);
        }
      }
      const selected = selectSkills(shipped, requested);
      const destination = targets.map(entry => entry.skillsDir).join(', ');
      const verb = options.upgrade ? 'Install/upgrade' : 'Install';
      const answer = (await ui.question(`${verb} ${selected.join(', ')} in ${destination}? [y/N] `)).trim();
      if (!/^y(?:es)?$/i.test(answer)) return { status: 'cancelled' };
    } finally {
      ui.close();
    }
  }
  const targets = useProjectRoot
    ? [projectRootTarget(root)]
    : selectedHosts
      ? selectedHosts.map(host => scopeAndHost(root, scope, host))
      : scope === 'project'
        ? [projectRootTarget(root)]
        : [scopeAndHost(root, scope, 'codex')];
  const targetResults = applySkillTargets(root, scope, targets, requested, {
    upgrade: options.upgrade,
    prune: options.prune,
    force: options.force,
  });
  const skills = targetResults[0].skills;
  const workflows = workflowDocuments().filter(item => skills.includes(item.path.split('/')[1]));
  if (targetResults.length === 1) {
    const [{ skillsLabel: _label, installBase: _base, ...single }] = targetResults;
    return { status: 'installed', scope, ...single, workflows };
  }
  return {
    status: 'installed',
    scope,
    hosts: targetResults.map(item => item.host).filter((item): item is InstallHost => Boolean(item)),
    targets: targetResults.map(({ skillsLabel: _label, installBase: _base, ...item }) => item),
    skills,
    installed: [...new Set(targetResults.flatMap(item => item.installed))],
    upgraded: [...new Set(targetResults.flatMap(item => item.upgraded))],
    kept: [...new Set(targetResults.flatMap(item => item.kept))],
    pruned: [...new Set(targetResults.flatMap(item => item.pruned))],
    agents: summarizeAgentResults(targetResults),
    manifest_path: targetResults[0].manifest_path,
    workflows,
  };
}

export function syncProjectSkills(
  root: string,
  options: { scope?: InstallScope; host?: string; skill?: string[]; force?: boolean } = {},
) {
  const resolvedRoot = resolve(root);
  const projectSkillsDir = join(resolvedRoot, 'skills');
  if (!existsSync(projectSkillsDir)) throw new InputError(`Project skills directory not found: ${projectSkillsDir}`);
  const available = readdirSync(projectSkillsDir, { withFileTypes: true })
    .filter(item => item.isDirectory() && existsSync(join(projectSkillsDir, item.name, 'SKILL.md')))
    .map(item => item.name)
    .sort();
  const requested = options.skill ?? [];
  const selected = requested.length
    ? requested.map(name => {
        if (!available.includes(name)) throw new InputError(`Project Skill package not found: skills/${name}`);
        return name;
      })
    : available;
  if (!selected.length) throw new InputError('No project Skill packages found to sync');

  const scope: InstallScope = options.scope ?? 'project';
  const filePath = manifestPath(resolvedRoot, scope);
  const manifest = readManifest(filePath);
  const hostList = options.host
    ? parseInstallHosts(options.host)
    : installHosts.filter(host => {
        const target = scopeAndHost(resolvedRoot, scope, host);
        return Boolean(manifest.targets[resolve(target.skillsDir)]) || existsSync(target.skillsDir);
      });
  const selectedHosts = hostList.length ? hostList : [...installHosts];
  const now = new Date().toISOString();

  const targetResults = selectedHosts.map(host => {
    const target = scopeAndHost(resolvedRoot, scope, host);
    const skillsDir = target.skillsDir;
    validateInstallDirectory(target.installBase, skillsDir, 'Skills');
    mkdirSync(skillsDir, { recursive: true });
    const targetKey = resolve(skillsDir);
    const existingRecord = manifest.targets[targetKey];
    const skillRecords: Record<string, InstalledSkillRecord> = { ...(existingRecord?.skills ?? {}) };
    const installed: string[] = [];
    const upgraded: string[] = [];
    const kept: string[] = [];

    for (const name of selected) {
      const sourceDir = join(projectSkillsDir, name);
      const dest = join(skillsDir, name);
      const sourceHash = directorySha256(sourceDir);
      const sourceVer = skillVersion(sourceDir);
      const destInfo = lstatSync(dest, { throwIfNoEntry: false });
      if (destInfo?.isSymbolicLink()) throw new InputError('Use a regular skill directory: ' + dest);
      const exists = Boolean(destInfo);
      const currentDiskHash = destInfo?.isDirectory() ? directorySha256(dest) : undefined;
      const isSameContent = Boolean(currentDiskHash && currentDiskHash === sourceHash);
      if (!exists || options.force || !isSameContent) {
        stageAndSyncDirectory({
          parentDir: skillsDir,
          stagePrefix: '.evolve-sync-',
          itemName: name,
          dest,
          exists,
          prepareStaged: staged => copyDirectoryAtomicContent(sourceDir, staged),
        });
        if (exists) upgraded.push(name);
        else installed.push(name);
        updateSkillRecord(skillRecords, name, sourceVer, sourceHash, now);
      } else {
        kept.push(name);
      }
    }

    manifest.targets[targetKey] = {
      scope,
      host,
      skills_dir: skillsDir,
      agents_dir: target.agentsDir,
      instructions: target.instructions,
      updated_at: now,
      package_version: bundlePackageVersion(),
      skills: skillRecords,
      ...(existingRecord?.agents ? { agents: existingRecord.agents } : {}),
    };
    const labels = activeInstructionLabels(resolvedRoot, scope, target.instructions, [target.skillsLabel]);
    provisionInstructions(target.instructions, labels, target.installBase);
    return { host, skills_dir: skillsDir, installed, upgraded, kept };
  });

  writeManifest(filePath, manifest);
  return { status: 'synced', scope, skills: selected, manifest_path: filePath, targets: targetResults };
}

function detectScopeTargets(root: string, scope: InstallScope, hostFilter?: InstallHost[]) {
  const manifest = readManifest(manifestPath(root, scope));
  const hostsToCheck = hostFilter ?? [...installHosts];
  const skillTargets: InstallTarget[] = [];

  if (scope === 'project' && !hostFilter) {
    const rootTarget = projectRootTarget(root);
    if (resolve(rootTarget.skillsDir) !== resolve(source)) {
      const recorded = Boolean(manifest.targets[resolve(rootTarget.skillsDir)]);
      if (recorded || hasEvolveSkillFiles(rootTarget.skillsDir) || hasEvolveAgentFiles(rootTarget.agentsDir, undefined)) {
        skillTargets.push(rootTarget);
      }
    }
  }

  for (const host of hostsToCheck) {
    const target = scopeAndHost(root, scope, host);
    const recorded = Boolean(manifest.targets[resolve(target.skillsDir)]);
    if (recorded || existsSync(target.skillsDir) || existsSync(target.agentsDir)) {
      skillTargets.push(target);
    }
  }

  const pluginHosts: InstallHost[] = [];
  for (const host of hostsToCheck) {
    const resolved = resolvePluginTarget(root, scope, host);
    const recorded = Boolean(manifest.plugins?.[resolve(resolved.pluginDir)]);
    if (recorded || hasPluginManifest(resolved.pluginDir)) {
      pluginHosts.push(host);
    }
  }

  return { skillTargets, pluginHosts };
}

/**
 * Auto-detect installed project and user Skill/Plugin targets and update them
 * non-interactively with `--upgrade --prune --yes` semantics, or quick-install
 * when no targets exist yet.
 */
export function updateWorkflow(root: string, options: UpdateOptions = {}) {
  const resolvedRoot = resolve(root);
  const requestedSkills = options.skill ?? [];
  const selectedSkills = selectSkills(shippedSkills(), requestedSkills);
  const requestedHosts = options.host === undefined ? undefined : parseInstallHosts(options.host);
  const scopesToScan: InstallScope[] = options.scope ? [options.scope] : ['project', 'user'];

  const plan = new Map<InstallScope, { skillTargets: InstallTarget[]; pluginHosts: InstallHost[] }>();
  for (const scope of scopesToScan) {
    const detected = detectScopeTargets(resolvedRoot, scope, requestedHosts);
    plan.set(scope, {
      skillTargets: options.plugin ? [] : detected.skillTargets,
      pluginHosts: detected.pluginHosts,
    });
  }

  const hasDetectedTargets = [...plan.values()].some(
    entry => entry.skillTargets.length > 0 || entry.pluginHosts.length > 0,
  );
  const mode: 'detected' | 'quick_install' = hasDetectedTargets ? 'detected' : 'quick_install';

  if (options.scope) {
    const entry = plan.get(options.scope)!;
    if (requestedHosts) {
      for (const host of requestedHosts) {
        if (options.plugin) {
          if (!entry.pluginHosts.includes(host)) entry.pluginHosts.push(host);
        } else if (!entry.skillTargets.some(item => item.host === host) && !entry.pluginHosts.includes(host)) {
          entry.skillTargets.push(scopeAndHost(resolvedRoot, options.scope, host));
        }
      }
    } else if (entry.skillTargets.length === 0 && entry.pluginHosts.length === 0) {
      if (options.plugin) {
        entry.pluginHosts.push(...installHosts);
      } else if (options.scope === 'user') {
        entry.skillTargets.push(...installHosts.map(host => scopeAndHost(resolvedRoot, 'user', host)));
      } else {
        const rootTarget = projectRootTarget(resolvedRoot);
        if (resolve(rootTarget.skillsDir) === resolve(source)) {
          throw new InputError('Specify --host codex|claude|agy|all when updating project scope inside the source repository');
        }
        entry.skillTargets.push(rootTarget);
      }
    }
  } else if (requestedHosts && !hasDetectedTargets) {
    const projectDetected = resolve(resolvedRoot) !== resolve(bundle) ? detectScopeTargets(resolvedRoot, 'project') : undefined;
    const targetScope: InstallScope = projectDetected && (projectDetected.skillTargets.length > 0 || projectDetected.pluginHosts.length > 0)
      ? 'project'
      : 'user';
    const entry = plan.get(targetScope)!;
    if (options.plugin) entry.pluginHosts.push(...requestedHosts);
    else entry.skillTargets.push(...requestedHosts.map(host => scopeAndHost(resolvedRoot, targetScope, host)));
  } else if (!hasDetectedTargets) {
    const entry = plan.get('user')!;
    if (options.plugin) entry.pluginHosts.push(...installHosts);
    else entry.skillTargets.push(...installHosts.map(host => scopeAndHost(resolvedRoot, 'user', host)));
  }

  const skillTargetResults: Array<Record<string, unknown> & {
    scope: InstallScope;
    installed: string[];
    upgraded: string[];
    kept: string[];
    pruned: string[];
    agents: { names: string[]; installed: string[]; upgraded: string[]; kept: string[]; pruned: string[] };
  }> = [];

  const pluginTargetResults: Array<Record<string, unknown> & {
    scope: InstallScope;
    host: InstallHost;
    action_status: 'installed' | 'upgraded' | 'kept';
  }> = [];

  for (const scope of scopesToScan) {
    const entry = plan.get(scope);
    if (!entry) continue;
    if (entry.skillTargets.length > 0) {
      const results = applySkillTargets(resolvedRoot, scope, entry.skillTargets, requestedSkills, {
        upgrade: true,
        prune: true,
        force: options.force,
      });
      for (const { skillsLabel: _label, installBase: _base, ...item } of results) {
        skillTargetResults.push({ scope, ...item });
      }
    }
    if (entry.pluginHosts.length > 0) {
      const { filePath, targetResults } = applyPluginTargets(resolvedRoot, scope, entry.pluginHosts, selectedSkills, {
        upgrade: true,
        force: options.force,
      });
      for (const item of targetResults) {
        pluginTargetResults.push({ scope, manifest_path: filePath, ...item });
      }
    }
  }

  const touchedScopes = scopesToScan.filter(scope => {
    const entry = plan.get(scope);
    return Boolean(entry && (entry.skillTargets.length > 0 || entry.pluginHosts.length > 0));
  });

  return {
    status: 'updated' as const,
    mode,
    bundle_version: bundlePackageVersion(),
    scopes: touchedScopes,
    skills: {
      targets: skillTargetResults,
      installed: [...new Set(skillTargetResults.flatMap(item => item.installed))],
      upgraded: [...new Set(skillTargetResults.flatMap(item => item.upgraded))],
      kept: [...new Set(skillTargetResults.flatMap(item => item.kept))],
      pruned: [...new Set(skillTargetResults.flatMap(item => item.pruned))],
      agents: summarizeAgentResults(skillTargetResults),
    },
    plugins: {
      targets: pluginTargetResults,
      installed: pluginTargetResults.filter(item => item.action_status === 'installed').map(item => `${item.scope}:${item.host}`),
      upgraded: pluginTargetResults.filter(item => item.action_status === 'upgraded').map(item => `${item.scope}:${item.host}`),
      kept: pluginTargetResults.filter(item => item.action_status === 'kept').map(item => `${item.scope}:${item.host}`),
    },
  };
}
