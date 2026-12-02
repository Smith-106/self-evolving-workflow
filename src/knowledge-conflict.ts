import { exactMemoryValues } from './memory-evidence.js';

export type ConflictRelation = 'same_content' | 'conflict' | 'overlap';
export type ConflictReason = 'exact_duplicate' | 'opposite_stance' | 'value_divergence' | 'high_overlap' | 'subset_containment';
export type KnowledgeStance = 'positive' | 'negative' | 'unknown';

export interface ConflictTarget {
  id: string;
  title?: string;
  content: string;
  scope?: readonly string[];
  sources?: readonly string[];
}

export interface ConflictMatch {
  id: string;
  relation: ConflictRelation;
  reason: ConflictReason;
  score: number;
  sources?: string[];
}

const NEGATIVE_RE = /\b(?:must\s+not|mustn't|should\s+not|shouldn't|do\s+not|don't|never|forbid(?:den)?|prohibit(?:ed)?|avoid|disable(?:d)?)\b|不得|禁止|严禁|不可|不能|切勿|不要|禁用/gu;
const STRONG_POSITIVE_RE = /\b(?:must|required?|require|shall|should|always)\b|必须|应当|应该|需要|务必|始终|总是/u;
const WEAK_POSITIVE_RE = /\b(?:allow(?:ed)?|enable(?:d)?)\b|允许|启用/u;
const STANCE_STRIP_RE = /\b(?:must\s+not|mustn't|should\s+not|shouldn't|do\s+not|don't|never|forbid(?:den)?|prohibit(?:ed)?|avoid|disable(?:d)?|must|required?|require|shall|should|always|allow(?:ed)?|enable(?:d)?)\b|不得|禁止|严禁|不可|不能|切勿|不要|禁用|必须|应当|应该|需要|允许|务必|始终|总是|启用/gu;
const CLAUSE_SPLIT_RE = /[。！？.!?\n;；]+/u;
const MAX_FEATURE_CHARS = 12_000;
const MAX_CLAUSES = 25;

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

function tokens(value: string): Set<string> {
  return new Set(normalizeText(value).match(/\p{Script=Han}|[\p{L}\p{N}_-]+/gu) ?? []);
}

function ngrams(value: string, size = 3, step = 1): Set<string> {
  const compact = normalizeText(value).replace(/\s+/g, '').slice(0, MAX_FEATURE_CHARS);
  if (!compact) return new Set();
  if (compact.length <= size) return new Set([compact]);
  const out = new Set<string>();
  for (let index = 0; index <= compact.length - size; index += step) {
    out.add(compact.slice(index, index + size));
  }
  return out;
}

function overlapCount(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  const [small, big] = left.size <= right.size ? [left, right] : [right, left];
  let overlap = 0;
  for (const item of small) if (big.has(item)) overlap++;
  return overlap;
}

function jaccard(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  const overlap = overlapCount(left, right);
  return overlap / (left.size + right.size - overlap);
}

function dice(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  const overlap = overlapCount(left, right);
  return (2 * overlap) / (left.size + right.size);
}

function setSimilarity(leftTokens: Set<string>, leftNgrams: Set<string>, rightTokens: Set<string>, rightNgrams: Set<string>): number {
  return Math.min(1, 0.55 * jaccard(leftTokens, rightTokens) + 0.45 * dice(leftNgrams, rightNgrams));
}

export function textSimilarity(left: string, right: string): number {
  return Math.min(1, 0.55 * jaccard(tokens(left), tokens(right)) + 0.45 * dice(ngrams(left), ngrams(right)));
}

export function detectStance(value: string): KnowledgeStance {
  const text = normalizeText(value);
  const hasNegative = new RegExp(NEGATIVE_RE.source, NEGATIVE_RE.flags).test(text);
  const withoutNegative = text.replace(NEGATIVE_RE, ' ');
  const hasStrongPositive = STRONG_POSITIVE_RE.test(withoutNegative);
  const hasWeakPositive = WEAK_POSITIVE_RE.test(withoutNegative);
  if (hasNegative && !hasStrongPositive) return 'negative';
  if ((hasStrongPositive || hasWeakPositive) && !hasNegative) return 'positive';
  return 'unknown';
}

function stripStance(value: string): string {
  return normalizeText(value).replace(STANCE_STRIP_RE, ' ').replace(/\s+/g, ' ').trim();
}

function nonOrdinalValues(text: string): string[] {
  return exactMemoryValues(text).filter(token => {
    if (/[.:/%-]/.test(token)) return true;
    const numeric = Number(token);
    if (Number.isFinite(numeric)) return Math.abs(numeric) >= 100;
    return token.length >= 4;
  });
}

function stripExactValues(text: string, values: readonly string[]): string {
  let out = text;
  for (const value of values) {
    out = out.split(value).join(' ');
  }
  return normalizeText(out);
}

interface ClauseFeature {
  stance: Exclude<KnowledgeStance, 'unknown'>;
  subjTokens: Set<string>;
  subjNgrams: Set<string>;
}

interface PreparedFeatures {
  id: string;
  title?: string;
  scope?: readonly string[];
  sources?: string[];
  norm: string;
  compactLength: number;
  stance: KnowledgeStance;
  clauses: ClauseFeature[];
  rawTokens: Set<string>;
  rawNgrams: Set<string>;
  fiveGrams: Set<string>;
  subjTokens: Set<string>;
  subjNgrams: Set<string>;
  values: Set<string>;
  nonValTokens: Set<string>;
  nonValNgrams: Set<string>;
  titleTokens?: Set<string>;
  titleNgrams?: Set<string>;
}

function prepareFeatures(target: ConflictTarget): PreparedFeatures {
  const norm = normalizeText(target.content);
  const compact = norm.replace(/\s+/g, '');
  const stance = detectStance(target.content);
  const subj = stripStance(target.content) || target.content;
  const vals = nonOrdinalValues(target.content);
  const nonValText = stripExactValues(subj, vals);

  const clauses: ClauseFeature[] = [];
  for (const rawClause of target.content.slice(0, MAX_FEATURE_CHARS).split(CLAUSE_SPLIT_RE)) {
    const trimmed = rawClause.trim();
    if (trimmed.length < 6) continue;
    const cStance = detectStance(trimmed);
    if (cStance === 'unknown') continue;
    const cSubj = stripStance(trimmed) || trimmed;
    clauses.push({
      stance: cStance,
      subjTokens: tokens(cSubj),
      subjNgrams: ngrams(cSubj),
    });
    if (clauses.length >= MAX_CLAUSES) break;
  }

  return {
    id: target.id,
    title: target.title,
    scope: target.scope,
    ...(target.sources ? { sources: [...target.sources] } : {}),
    norm,
    compactLength: compact.length,
    stance,
    clauses,
    rawTokens: tokens(target.content),
    rawNgrams: ngrams(target.content),
    fiveGrams: compact.length >= 40 ? ngrams(target.content, 5, 1) : new Set(),
    subjTokens: tokens(subj),
    subjNgrams: ngrams(subj),
    values: new Set(vals),
    nonValTokens: tokens(nonValText),
    nonValNgrams: ngrams(nonValText),
    ...(target.title ? { titleTokens: tokens(target.title), titleNgrams: ngrams(target.title) } : {}),
  };
}

function classifyPrepared(left: PreparedFeatures, right: PreparedFeatures): { relation: ConflictRelation; reason: ConflictReason; score: number } | null {
  if (!left.norm || !right.norm) return null;
  if (left.norm === right.norm) {
    return { relation: 'same_content', reason: 'exact_duplicate', score: 1 };
  }

  // 快速剪枝：若正文几乎无共用词元（且标题无共用词元），不可能达到相似度、包含或冲突阈值。
  if (overlapCount(left.rawTokens, right.rawTokens) < 2 &&
      (!left.titleTokens || !right.titleTokens || overlapCount(left.titleTokens, right.titleTokens) < 1)) {
    return null;
  }

  const subjectSimilarity = setSimilarity(left.subjTokens, left.subjNgrams, right.subjTokens, right.subjNgrams);
  const titleSimilarity = left.titleTokens && left.titleNgrams && right.titleTokens && right.titleNgrams
    ? setSimilarity(left.titleTokens, left.titleNgrams, right.titleTokens, right.titleNgrams)
    : 0;
  const combinedSubject = Math.max(subjectSimilarity, 0.7 * subjectSimilarity + 0.3 * titleSimilarity);

  const oppositeStance = left.stance !== 'unknown' && right.stance !== 'unknown' && left.stance !== right.stance;
  if (oppositeStance && combinedSubject >= 0.45) {
    return { relation: 'conflict', reason: 'opposite_stance', score: combinedSubject };
  }

  // 多句长文本若整段同时出现正负词会导致整段 stance=unknown，回退至分句级相反立场比对。
  if (left.clauses.length > 0 && right.clauses.length > 0 && (left.stance === 'unknown' || right.stance === 'unknown')) {
    let bestClauseScore = 0;
    for (const lc of left.clauses) {
      for (const rc of right.clauses) {
        if (lc.stance === rc.stance) continue;
        if (overlapCount(lc.subjTokens, rc.subjTokens) < 3) continue;
        const sim = setSimilarity(lc.subjTokens, lc.subjNgrams, rc.subjTokens, rc.subjNgrams);
        if (sim >= 0.58 && sim > bestClauseScore) bestClauseScore = sim;
      }
    }
    if (bestClauseScore >= 0.58) {
      return { relation: 'conflict', reason: 'opposite_stance', score: bestClauseScore };
    }
  }

  if (left.values.size > 0 && right.values.size > 0 && left.nonValTokens.size >= 2 && right.nonValTokens.size >= 2) {
    const valuesDiffer = [...left.values].some(item => !right.values.has(item)) ||
      [...right.values].some(item => !left.values.has(item));
    if (valuesDiffer) {
      const templateSimilarity = setSimilarity(left.nonValTokens, left.nonValNgrams, right.nonValTokens, right.nonValNgrams);
      if (templateSimilarity >= 0.75) {
        return { relation: 'conflict', reason: 'value_divergence', score: templateSimilarity };
      }
    }
  }

  const minLen = Math.min(left.compactLength, right.compactLength);
  const maxLen = Math.max(left.compactLength, right.compactLength);
  if (minLen >= 40 && maxLen >= minLen * 1.5 && left.fiveGrams.size >= 5 && right.fiveGrams.size >= 5) {
    const smallGrams = left.fiveGrams.size <= right.fiveGrams.size ? left.fiveGrams : right.fiveGrams;
    const containment = overlapCount(left.fiveGrams, right.fiveGrams) / smallGrams.size;
    if (containment >= 0.5) {
      return { relation: 'overlap', reason: 'subset_containment', score: containment };
    }
  }

  const rawSimilarity = setSimilarity(left.rawTokens, left.rawNgrams, right.rawTokens, right.rawNgrams);
  if (rawSimilarity >= 0.58) {
    return { relation: 'overlap', reason: 'high_overlap', score: rawSimilarity };
  }

  return null;
}

export function scopesOverlap(left?: readonly string[], right?: readonly string[]): boolean {
  if (!left?.length || !right?.length) return true;
  if (left.includes('project') || right.includes('project')) return true;
  const rightSet = new Set(right);
  return left.some(item => rightSet.has(item));
}

export function classifyKnowledgeRelation(
  candidateText: string,
  targetText: string,
  options: { candidateTitle?: string; targetTitle?: string } = {},
): { relation: ConflictRelation; reason: ConflictReason; score: number } | null {
  if (!normalizeText(candidateText) || !normalizeText(targetText)) return null;
  const left = prepareFeatures({ id: 'left', title: options.candidateTitle, content: candidateText });
  const right = prepareFeatures({ id: 'right', title: options.targetTitle, content: targetText });
  return classifyPrepared(left, right);
}

export function findHeuristicConflicts(
  candidate: { id?: string; title?: string; content: string; scope?: readonly string[] },
  targets: readonly ConflictTarget[],
  options: { maxResults?: number } = {},
): ConflictMatch[] {
  const left = prepareFeatures({
    id: candidate.id ?? 'candidate',
    title: candidate.title,
    content: candidate.content,
    scope: candidate.scope,
  });
  const matches: ConflictMatch[] = [];
  for (const target of targets) {
    if (candidate.id && target.id === candidate.id) continue;
    const right = prepareFeatures(target);
    const classified = classifyPrepared(left, right);
    if (!classified) continue;
    if (classified.relation === 'conflict' && !scopesOverlap(candidate.scope, target.scope)) continue;
    matches.push({
      id: target.id,
      relation: classified.relation,
      reason: classified.reason,
      score: classified.score,
      ...(target.sources ? { sources: [...target.sources] } : {}),
    });
  }
  const rank: Record<ConflictRelation, number> = { same_content: 0, conflict: 1, overlap: 2 };
  matches.sort((a, b) =>
    rank[a.relation] - rank[b.relation] || b.score - a.score || a.id.localeCompare(b.id));
  return options.maxResults !== undefined ? matches.slice(0, options.maxResults) : matches;
}

export function findCorpusConflicts(
  records: readonly ConflictTarget[],
  options: { maxPairs?: number; includeContainment?: boolean } = {},
): Array<{ leftId: string; rightId: string; relation: ConflictRelation; reason: ConflictReason; score: number }> {
  const findings: Array<{ leftId: string; rightId: string; relation: ConflictRelation; reason: ConflictReason; score: number }> = [];
  const cap = options.maxPairs ?? 200;
  const prepared = records.map(prepareFeatures);
  for (let i = 0; i < prepared.length; i++) {
    for (let j = i + 1; j < prepared.length; j++) {
      const left = prepared[i];
      const right = prepared[j];
      const classified = classifyPrepared(left, right);
      if (!classified) continue;
      if (classified.relation === 'overlap' && !(options.includeContainment && classified.reason === 'subset_containment')) {
        continue;
      }
      if (classified.relation === 'conflict' && !scopesOverlap(left.scope, right.scope)) continue;
      findings.push({
        leftId: left.id,
        rightId: right.id,
        relation: classified.relation,
        reason: classified.reason,
        score: classified.score,
      });
      if (findings.length >= cap) return findings;
    }
  }
  return findings;
}
