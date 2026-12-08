import type { RunMode, SizingTier, VerifierDefect, VerifierTier } from './schema.js';
import { builtinModules } from 'node:module';

const STDLIB = new Set([...builtinModules.map((m) => m.replace(/^node:/, '')),
  'zoneinfo', 'sqlite3', 'datetime', 'dataclasses', 'argparse', 'json', 'pathlib', 'typing',
  'unittest', 'asyncio', 'threading', 'multiprocessing', 'concurrent', 'collections', 'itertools',
  'functools', 'hashlib', 'heapq', 're', 'os', 'sys', 'time', 'tempfile', 'shutil', 'uuid',
  'logging', 'tomllib', 'urllib', 'http', 'email', 'calendar', 'decimal', 'math', 'random',
  'csv', 'subprocess', 'contextlib', 'enum', 'copy', 'io', 'pickle', 'socket', 'ssl', 'queue',
  'statistics', 'struct', 'weakref', 'traceback', 'inspect', 'importlib', 'gzip', 'zipfile', 'textwrap']);

const COMMON_DEPENDENCIES = [
  'fastapi', 'django', 'flask', 'sqlalchemy', 'pydantic', 'react', 'express', 'nextjs', 'numpy',
  'pandas', 'redis', 'celery', 'bullmq', 'prisma', 'drizzle',
];
const GENERIC_PACKAGE_WORDS = new Set([
  'dependencies', 'packages', 'library', 'libraries', 'sdk', 'app', 'cli', 'it',
  'data', 'file', 'files', 'module', 'modules', 'requirements',
]);

function isExternalPackage(spec: string): boolean {
  const name = spec.toLowerCase().replace(/[.:]+$/, '');
  return Boolean(name) && !name.startsWith('node:') && !GENERIC_PACKAGE_WORDS.has(name) &&
    !STDLIB.has(name.split(/[./@]/)[0]);
}

export function needsDependencyResearch(goal: string, manifestDependencies: readonly string[] = []): boolean {
  if (/\b(?:only\s+(?:the\s+)?(?:python|node|go|rust)?\s*standard\s+library|stdlib[\s-]only|no\s+(?:external|third[- ]party)\s+(?:dependencies|packages|libraries))\b/i.test(goal)) return false;

  // Declarations are context, not evidence that the goal uses a package.
  const goalTokens = goal.toLowerCase().match(/[-@\w][\w./:@-]*/g) ?? [];
  if ([...manifestDependencies, ...COMMON_DEPENDENCIES].some((spec) => {
    const name = spec.trim().toLowerCase();
    return isExternalPackage(name) && goalTokens.some((token) =>
      token.replace(/[.:]+$/, '') === name || token.startsWith(`${name}@`) || token.startsWith(`${name}/`));
  })) return true;

  // Prefer explicit package syntax to broad prose such as "import data" or "install the CLI".
  const explicitPackages = [
    ...goal.matchAll(/\b(?:import|install|require|using|use|dependency|package|library|sdk)\s*(?:\(\s*)?["'`]([@\w][\w./:@-]*)["'`]/gi),
    ...goal.matchAll(/\b(?:pip3?\s+install|(?:npm|pnpm|yarn)\s+(?:install|add)|cargo\s+add|go\s+get|(?:dependency|package|library|sdk)\s+named)\s+([@\w][\w./:@-]*)/gi),
    ...goal.matchAll(/^\s*(?:please\s+)?(?:import|install)\s+([@\w][\w./:@-]*)\s*[.!]?\s*$/gim),
    ...goal.matchAll(/^\s*from\s+([@\w][\w./:@-]*)\s+import\b/gim),
  ];
  if (explicitPackages.some((match) => isExternalPackage(match[1]))) return true;

  // Merely designing a versioned API is not a documentation question. Prefer local probes for runtime facts.
  return !/\b(?:local (?:runtime|interpreter|probe|installation|environment)|standard library|stdlib|built[- ]in)\b/i.test(goal) &&
    /\b(?:external|third[- ]party|vendor|upstream|packages?|librar(?:y|ies)|sdk|dependenc(?:y|ies)|api version|latest api|official (?:api )?(?:docs|documentation))\b/i.test(goal) &&
    /\b(?:api|versions?|releases?|compatibilit\w*|install\w*|deprecat\w*|breaking changes?)\b/i.test(goal) &&
    /\b(?:research|look up|verify|check|confirm|find|identify|investigate|determine|which|what|whether|latest|unknown|uncertain|undocumented|incompatible|fail(?:s|ed|ure)?)\b/i.test(goal);
}

export function planningComplexity(goal: string, largeModules: Array<{ path: string; lines: number }>): {
  minimumTier: 'small' | 'medium' | 'large'; refactoringHint: string | null;
} {
  const boundaries = [/persist|sqlite|database/i, /concurren|thread|async|parallel/i,
    /multi.?tenan|tenant isolat/i, /versioned.?api|api.?version|backward.?compatib/i]
    .filter((pattern) => pattern.test(goal)).length;
  return { minimumTier: boundaries >= 3 ? 'large' : boundaries || largeModules.length ? 'medium' : 'small',
    refactoringHint: largeModules.length ? `Consider splitting core modules above 450 LOC: ${largeModules.map((m) => m.path).join(', ')}.` : null };
}

export interface VerifierClassificationInput {
  mode: RunMode;
  verifierModelConfigured: boolean;
  sizingTier: SizingTier;
  isPhaseZero: boolean;
  isIntegrationPass: boolean;
  retryCount: number;
  changedFiles: string[];
  changedLines: number;
  productionChangedLines?: number;
  diffText: string;
  lockedContractPaths: string[];
  deterministicPassed: boolean;
  allowSmallSkip?: boolean;
  maxMediumLines?: number;
  maxMediumFiles?: number;
  mediumFirst?: boolean;
  priorMediumRejection?: boolean;
}

export interface VerifierClassificationResult {
  tier: VerifierTier;
  reasons: string[];
}

const SENSITIVE_PATH_PATTERN =
  /(^|\/)(auth|security|crypto|secret|token|jwt|oauth|migrat|billing|payment|stripe|lock|mutex|concurren|permission|sandbox|config|harness|orchestrator)([^a-z0-9]|$)/i;

const CONTRACT_PATH_PATTERN =
  /(^|\/)(schema|schemas|contract|contracts|types|interfaces|openapi|proto|prisma|migrations?)(\/|\.|$)/i;

const PUBLIC_EXPORT_DIFF_PATTERN =
  /^[+-]\s*(?:export\s+(?:declare\s+)?(?:interface|type|class|function|const|enum|async\s+function)|class\s+\w+\s*\(\s*(?:Protocol|BaseModel)\b|pub\s+(?:struct|enum|trait|fn)\b|type\s+\w+\s+struct\b)/m;

function normalizeRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Return true for test or documentation files so adding tests/README does not inflate
 * production-code diff thresholds into `verifier_high`.
 */
export function isTestOrDocPath(relPath: string): boolean {
  const norm = normalizeRel(relPath).toLowerCase();
  if (norm.endsWith('.md')) return true;
  if (/(^|\/)(tests?|__tests__|specs?|docs?)(\/|$)/.test(norm)) return true;
  if (/\.(test|spec)\.[a-z0-9]+$/.test(norm)) return true;
  if (/(^|\/)test_[^/]+\.py$/.test(norm)) return true;
  return false;
}

/**
 * Deterministic `autoclassify` router deciding `skipped` | `medium` | `high`
 * before spawning an LLM verifier. Never wastes an LLM call for routing.
 */
export function classifyVerifierTier(
  input: VerifierClassificationInput,
): VerifierClassificationResult {
  if (input.mode === 'plan' && !input.verifierModelConfigured) {
    return {
      tier: 'skipped',
      reasons: ['verifier_disabled_in_plan_mode'],
    };
  }

  const maxMediumLines = input.maxMediumLines ?? 400;
  const maxMediumFiles = input.maxMediumFiles ?? 6;
  const normalizedChanged = input.changedFiles.map(normalizeRel);
  const lockedSet = new Set(input.lockedContractPaths.map(normalizeRel));
  const effectiveChangedLines = input.productionChangedLines ?? input.changedLines;
  const productionChangedFiles = normalizedChanged.filter((f) => !isTestOrDocPath(f));

  if (input.mediumFirst && (input.isIntegrationPass || input.sizingTier === 'large' || input.priorMediumRejection)) {
    return { tier: 'high', reasons: [input.isIntegrationPass ? 'final_integration_verification' :
      input.priorMediumRejection ? 'prior_medium_rejection' : 'large_tier'] };
  }

  const highReasons: string[] = [];
  if (input.isIntegrationPass) {
    highReasons.push('final_integration_verification');
  }
  if (input.retryCount >= 2) {
    highReasons.push('retry_count_ge_2');
  }
  if (input.isPhaseZero || normalizedChanged.some((f) => lockedSet.has(f))) {
    highReasons.push('phase0_or_locked_contract_modified');
  }
  if (normalizedChanged.some((f) => SENSITIVE_PATH_PATTERN.test(f))) {
    highReasons.push('sensitive_path_touched');
  }
  if (
    normalizedChanged.some((f) => CONTRACT_PATH_PATTERN.test(f)) ||
    PUBLIC_EXPORT_DIFF_PATTERN.test(input.diffText)
  ) {
    highReasons.push('public_api_or_contract_changed');
  }
  if (effectiveChangedLines > maxMediumLines || productionChangedFiles.length > maxMediumFiles) {
    highReasons.push('diff_size_threshold_exceeded');
  }

  if (!input.mediumFirst && highReasons.length > 0) {
    return {
      tier: 'high',
      reasons: highReasons,
    };
  }

  const allowSmallSkip = input.allowSmallSkip ?? true;
  if (
    allowSmallSkip &&
    // A medium-first audit still needs this risk screen before it can be omitted.
    highReasons.length === 0 &&
    input.retryCount === 0 &&
    !input.priorMediumRejection &&
    input.mode === 'orchestrator' &&
    input.sizingTier === 'small' &&
    input.deterministicPassed &&
    normalizedChanged.length > 0 &&
    input.changedLines > 0 &&
    normalizedChanged.length <= 2 &&
    input.changedLines <= 25
  ) {
    return {
      tier: 'skipped',
      reasons: ['trivial_small_diff_tests_passed'],
    };
  }

  return {
    tier: 'medium',
    reasons: ['standard_phase_verification'],
  };
}

interface SignatureRetryDiff {
  diffText: string;
  truncated: boolean;
  changedFiles: readonly string[];
  excludedStatLines: readonly string[];
  linesAdded: number;
  linesDeleted: number;
}

export interface SignatureOnlyRetryCandidate {
  path: string;
  symbol: string;
  line: number;
  annotation: string;
  expectedAnnotation?: string;
}

const PYTHON_DEF_PREFIX = /^[ \t]*(?:async[ \t]+)?def[ \t]+([A-Za-z_]\w*)[ \t]*\(/;
const BUILTIN_TYPES = new Set(['None', 'bool', 'int', 'float', 'complex', 'str', 'bytes', 'object']);
const BUILTIN_GENERICS = new Set(['list', 'tuple', 'dict', 'set', 'frozenset', 'type']);

/** Only admit inert-looking type syntax; binding/runtime validation belongs to the focused probe. */
function canonicalAnnotation(text: string): string | null {
  if (text.length > 500) return null;
  const tokens = text.match(/[A-Za-z_]\w*|[^\s]/g) ?? [];
  let pos = 0;
  function readAtom(depth: number): 'builtin' | 'named' | null {
    if (depth > 8) return null;
    const name = tokens[pos++];
    if (!name) return null;
    const generic = BUILTIN_GENERICS.has(name);
    if (tokens[pos] === '[') {
      if (!generic) return null;
      do {
        pos++;
        if (!readUnion(depth + 1)) return null;
      } while (tokens[pos] === ',');
      return tokens[pos++] === ']' ? 'builtin' : null;
    }
    if (generic || BUILTIN_TYPES.has(name)) return 'builtin';
    // User-defined names may be used as parameters/toplevel leaves, but not as operators.
    return /^[A-Z]\w*$/.test(name) && name !== 'True' && name !== 'False' ? 'named' : null;
  }
  function readUnion(depth: number): 'builtin' | 'named' | null {
    const first = readAtom(depth);
    if (!first) return null;
    while (tokens[pos] === '|') {
      pos++;
      if (first !== 'builtin' || readAtom(depth) !== 'builtin') return null;
    }
    return first;
  }
  return readUnion(0) && pos === tokens.length ? tokens.join('') : null;
}

function closesParameterList(text: string): boolean {
  const expected: string[] = [];
  // Only locating the outer parenthesis, not parsing arbitrary Python defaults.
  for (const match of text.matchAll(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|[()[\]{}'"#]/g)) {
    const token = match[0];
    if (token.length > 1) continue; // A quoted default, unchanged by the patch.
    if (token === '(') expected.push(')');
    else if (token === '[') expected.push(']');
    else if (token === '{') expected.push('}');
    else if (token !== expected.pop()) return false;
    else if (expected.length === 0) return match.index + 1 === text.length;
  }
  return false;
}

/**
 * Recognize only one added Python return annotation, with unchanged parameters/body.
 * A match is a candidate, not permission to reuse gate evidence: the engine must
 * validate provenance/snapshot, the expected signature and a fresh focused probe.
 */
export function matchSignatureOnlyRetry(
  fixDiff: SignatureRetryDiff,
  priorBlockingDefects: readonly VerifierDefect[],
  ownedPaths: readonly string[],
  lockedContractPaths: readonly string[],
): SignatureOnlyRetryCandidate | null {
  if (fixDiff.truncated || fixDiff.excludedStatLines.length || fixDiff.changedFiles.length !== 1 ||
      fixDiff.linesAdded !== 1 || fixDiff.linesDeleted !== 1 || priorBlockingDefects.length !== 1) return null;
  const path = normalizeRel(fixDiff.changedFiles[0]);
  if (!/^(?:[\w.-]+\/)*[\w.-]+\.py$/.test(path) || path.split('/').some((part) => part === '.' || part === '..') ||
      isTestOrDocPath(path) || !ownedPaths.some((owned) => normalizeRel(owned) === path) ||
      lockedContractPaths.some((locked) => normalizeRel(locked).toLowerCase() === path.toLowerCase())) return null;
  const prior = priorBlockingDefects[0];
  if (prior.severity !== 'blocking' || prior.category !== 'contract_violation') return null;
  const location = /^(.+?):(\d+)(?::\d+)?(?:-(\d+))?$/.exec(prior.location.trim());
  if (!location || normalizeRel(location[1]) !== path) return null;

  const patch = fixDiff.diffText.split(/\r?\n/);
  if (patch.at(-1) === '') patch.pop();
  if (patch.shift() !== `diff --git a/${path} b/${path}`) return null;
  // Git can include a content index; any other metadata (mode/rename/new/deleted) disqualifies.
  if (/^index [0-9a-f]+\.\.[0-9a-f]+ 100(?:644|755)$/.test(patch[0] ?? '')) patch.shift();
  if (patch.shift() !== `--- a/${path}` || patch.shift() !== `+++ b/${path}`) return null;
  const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(patch.shift() ?? '');
  if (!hunk) return null;
  const startLine = Number(hunk[3]);
  if (!Number.isSafeInteger(startLine) || startLine < 1 || Number(hunk[1]) !== startLine ||
      Number(hunk[2] ?? 1) !== patch.length - 1 || Number(hunk[4] ?? 1) !== patch.length - 1) return null;
  const editAt = patch.findIndex((line) => line.startsWith('-'));
  if (editAt < 0 || !patch[editAt + 1]?.startsWith('+') ||
      patch.some((line, i) => i !== editAt && i !== editAt + 1 && !line.startsWith(' '))) return null;

  const oldClose = /^(.*\)):([ \t]*)$/.exec(patch[editAt].slice(1));
  if (!oldClose) return null;
  const [, signature, trailing] = oldClose;
  const added = patch[editAt + 1].slice(1);
  if (!added.startsWith(signature)) return null;
  const newAnnotation = /^[ \t]+->[ \t]+(.+):([ \t]*)$/.exec(added.slice(signature.length));
  if (!newAnnotation || newAnnotation[2] !== trailing) return null;
  const annotation = newAnnotation[1].trim();
  const canonical = canonicalAnnotation(annotation);
  if (!canonical) return null;

  // For a multiline header, the unchanged context must contain the opening def line.
  let declarationAt = editAt;
  let declaration = PYTHON_DEF_PREFIX.exec(signature);
  while (!declaration && declarationAt > 0) {
    declaration = PYTHON_DEF_PREFIX.exec(patch[--declarationAt].slice(1));
  }
  if (!declaration) return null;
  const header = [...patch.slice(declarationAt, editAt).map((line) => line.slice(1)), signature].join('\n');
  if (!closesParameterList(header.slice(declaration[0].length - 1))) return null;
  const symbol = declaration[1];
  const line = startLine + editAt;
  const firstFindingLine = Number(location[2]);
  const lastFindingLine = Number(location[3] ?? location[2]);
  if (!Number.isSafeInteger(line) || firstFindingLine < startLine + declarationAt ||
      lastFindingLine > line || lastFindingLine < firstFindingLine) return null;
  const finding = `${prior.description}\n${prior.required_fix}`;
  if (!new RegExp(`\\b${symbol}\\b`).test(finding) ||
      !/(?:\breturn[- ](?:type|annotation)\b|\bannotate\b[^\r\n]*->)/i.test(finding)) return null;

  // Only normalize spelling/whitespace, never infer the expectation from the proposed fix.
  const [, expectedTail, secondArrow] = prior.required_fix.split('->');
  if (secondArrow !== undefined) return null;
  if (expectedTail === undefined) return { path, symbol, line, annotation };
  const expectedAnnotation = expectedTail.trim().replace(/^`/, '')
    .split(/`|\s+(?:without|while)\s+/i)[0].trim().replace(/[.:]$/, '');
  if (canonicalAnnotation(expectedAnnotation) !== canonical) return null;
  return { path, symbol, line, annotation, expectedAnnotation };
}
