import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { InputError, stripBom } from './common.js';
import { parseFrontmatter, readSources } from './upstream/frontmatter.js';
import type { LlmClient } from './upstream/llm.js';
import { readWikiEntryMetadata, type WikiEntryMetadata } from './wiki-entry.js';

export interface WikiPage {
  id: string;
  title: string;
  type: string;
  path: string;
  snippet: string;
  sources: string[];
  entry?: WikiEntryMetadata;
}

export interface WikiPageFile extends WikiPage {
  body: string;
  tags: string[];
  links: string[];
  updatedAt: string;
  hasExplicitTimestamp: boolean;
}

export interface WikiIngestOptions {
  llm: LlmClient;
  mode?: 'two-stage' | 'single-stage';
  propose?: boolean;
}

/** `wiki-change` 与 `wiki-ingest` 依赖的最小索引仓储接口，避免循环依赖 `Wiki` 实现。 */
export interface WikiIndexTarget {
  readonly root: string;
  build(): { pages: number; edges: number };
  getEntriesByExactBody(body: string): ReadonlyArray<{ id: string }>;
  getEntry(id: string): { id: string; body: string; entry?: WikiEntryMetadata } | null;
}

export const structuralPages = new Set(['wiki/index.md', 'wiki/schema.md', 'wiki/purpose.md', 'wiki/log.md', 'wiki/overview.md']);

function resolvePageUpdatedAt(frontmatter: Record<string, unknown>, fullPath: string): { updatedAt: string; explicit: boolean } {
  for (const field of [frontmatter.timestamp, frontmatter.date]) {
    if (typeof field === 'string' && field.trim()) {
      const parsed = Date.parse(field.trim());
      if (Number.isFinite(parsed)) return { updatedAt: new Date(parsed).toISOString(), explicit: true };
    } else if (field instanceof Date && Number.isFinite(field.getTime())) {
      return { updatedAt: field.toISOString(), explicit: true };
    }
  }
  return { updatedAt: statSync(fullPath).mtime.toISOString(), explicit: false };
}

export function readWikiPages(root: string, entriesOnly = false): WikiPageFile[] {
  const pages: WikiPageFile[] = [];
  function walk(dir: string, prefix: string) {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const path = `${prefix}/${entry.name}`;
      if (!entriesOnly && entry.isDirectory() && entry.name !== 'media') walk(full, path);
      if (!entry.isFile() || !/\.md$/i.test(entry.name) || structuralPages.has(path.toLowerCase())) continue;
      const content = stripBom(readFileSync(full, 'utf8'));
      const { frontmatter, body } = parseFrontmatter(content);
      const title = typeof frontmatter.title === 'string' && frontmatter.title.trim()
        ? frontmatter.title.trim()
        : body.match(/^#\s+(.+)$/m)?.[1].trim() || basename(entry.name).replace(/\.md$/i, '').replaceAll('-', ' ');
      const snippet = typeof frontmatter.description === 'string' && frontmatter.description.trim()
        ? frontmatter.description.trim()
        : [...body.replace(/^#+\s+.*$/gm, '').trim()].slice(0, 160).join('').replace(/\s+/g, ' ');
      const entryMeta = path.startsWith('wiki/entries/') ? readWikiEntryMetadata(path, frontmatter, body) : undefined;
      const rawTags = Array.isArray(frontmatter.tags) ? frontmatter.tags.filter((item): item is string => typeof item === 'string') : [];
      const tags = [...new Set([...rawTags, ...(entryMeta?.keywords ?? []), ...(entryMeta?.categories ?? [])])];
      const resolvedTime = resolvePageUpdatedAt(frontmatter, full);
      pages.push({
        id: path.slice(5, -3), title, type: frontmatter.type.toLowerCase(), path, snippet,
        sources: readSources(content), body, tags,
        updatedAt: resolvedTime.updatedAt, hasExplicitTimestamp: resolvedTime.explicit,
        ...(entryMeta ? { entry: entryMeta } : {}),
        links: [...body.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g)].map(link => link[1].trim()),
      });
    }
  }
  if (entriesOnly) {
    const wiki = lstatSync(join(root, 'wiki'), { throwIfNoEntry: false });
    if (!wiki) return pages;
    const entries = wiki.isDirectory() ? lstatSync(join(root, 'wiki', 'entries'), { throwIfNoEntry: false }) : undefined;
    if (!wiki.isDirectory() || (entries && !entries.isDirectory())) throw new InputError('Expected a regular Wiki entries directory');
    if (entries) walk(join(root, 'wiki', 'entries'), 'wiki/entries');
  } else {
    walk(join(root, 'wiki'), 'wiki');
  }
  return pages;
}
