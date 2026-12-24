// TestDuel — objective gates + verdict invariant. Pure functions, no LLM.
import type { RunResult, ReviewerVerdict, GateResult, GateCheck, GatesConfig, Survivor } from './types.ts';

export const DEFAULT_GATES: GatesConfig = {
  tests_pass: true,
  coverage: { mode: 'target_delta', min_line_delta: 0, min_branch_delta: 0 },
  mutation: { min_score: 70, enforcement: 'warning' },
};

// Allowed-paths (spec §5.1): the writer may touch only tests. The path comes from the model, so
// `..` segments and node_modules (links to real packages there) are forbidden, not normalized.
export function isAllowedTestPath(file: string): boolean {
  if (!file || file.startsWith('/') || /[\\\0:]/.test(file)) return false;
  const parts = file.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..' || p === 'node_modules')) return false;
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(file) || (parts[0] === 'test-utils' && parts.length > 1);
}

// One line about a mutant the tests did not detect: for writer, reviewer and the report.
export function describeSurvivor(s: Survivor): string {
  const replacement = s.replacement ? ` -> \`${s.replacement.replace(/\s+/g, ' ').slice(0, 160)}\`` : '';
  return `survived_mutant: ${s.mutator} @ ${s.location} (${s.status})${replacement}`;
}

// Where to put the test if the project suggests nothing else: next to target.
export const defaultTestPath = (target: string): string => target.replace(/\.([cm]?[jt]sx?)$/, '.test.$1');

// Light static checks of the test text (the robust version is eslint-plugin-vitest).
export function staticChecks(testContent: string): GateCheck[] {
  return [
    { name: 'no_focused_tests', passed: !/\b(it|describe|test)\.only\b/.test(testContent), blocking: true, detail: 'no .only' },
    { name: 'no_skipped_tests', passed: !(/\b(it|describe|test)\.skip\b/.test(testContent) || /\bxit\b|\bxdescribe\b/.test(testContent)), blocking: true, detail: 'no .skip / xit' },
    { name: 'has_assertions', passed: /\bexpect\s*\(/.test(testContent), blocking: true, detail: 'has expect()' },
    // otherwise type and linter checks are bypassed with one line
    { name: 'no_check_suppressions', passed: !/@ts-ignore|@ts-nocheck|eslint-disable/.test(testContent), blocking: true, detail: 'no @ts-ignore / @ts-nocheck / eslint-disable' },
  ];
}

export interface EvaluateGatesOptions {
  runResult: RunResult;
  baseline?: RunResult | null;
  testContent?: string;
  config?: GatesConfig;
}

export function evaluateGates({
  runResult,
  baseline = null,
  testContent = '',
  config = DEFAULT_GATES,
}: EvaluateGatesOptions): GateResult {
  const checks: GateCheck[] = [];

  checks.push({ name: 'tests_pass', passed: runResult.tests_pass === true, blocking: true, detail: `tests_pass=${runResult.tests_pass}` });
  checks.push({ name: 'not_flaky', passed: runResult.flaky !== true, blocking: true, detail: `flaky=${runResult.flaky === true}` });

  if (testContent) for (const c of staticChecks(testContent)) checks.push(c);

  // The repository's own checks. "Not checked" (no tool, file excluded by settings) is not a failure.
  const repo = runResult.repo_checks;
  if (repo) {
    checks.push({ name: 'types_ok', passed: repo.types.status !== 'failed', blocking: true, detail: `type errors in the test: ${repo.types.problems.length}` });
    checks.push({ name: 'lint_ok', passed: repo.lint.status !== 'failed', blocking: true, detail: `linter errors in the test: ${repo.lint.problems.length}` });
  }

  const cov = runResult.coverage;
  const base = baseline?.coverage ?? { target_line: 0, target_branch: 0, target_funcs: 0 };
  const lineDelta = (cov?.target_line ?? 0) - (base.target_line ?? 0);
  const branchDelta = (cov?.target_branch ?? 0) - (base.target_branch ?? 0);
  checks.push({ name: 'coverage_line_delta', passed: lineDelta >= config.coverage.min_line_delta, blocking: true, detail: `Δline=${lineDelta} (>= ${config.coverage.min_line_delta})` });
  checks.push({ name: 'coverage_branch_delta', passed: branchDelta >= config.coverage.min_branch_delta, blocking: true, detail: `Δbranch=${branchDelta} (>= ${config.coverage.min_branch_delta})` });

  // Mutation is computed only at candidate-final. There its absence (Stryker crashed) is a failure under any
  // enforcement: warning softens a low score but does not cancel the measurement itself.
  if (runResult.stage === 'candidate_final') {
    checks.push({ name: 'mutation_measured', passed: runResult.mutation !== null, blocking: true, detail: `stryker_exit=${runResult.raw.stryker_exit}` });
  }
  if (runResult.mutation) {
    const { score } = runResult.mutation; // null — no mutants in the checked scope: nothing to measure
    const minScore = config.mutation.min_score;
    const enforcement = config.mutation.enforcement;
    checks.push({
      name: 'mutation_score',
      passed: score === null || score >= minScore,
      blocking: enforcement === 'blocking',
      enforcement,
      detail: score === null ? 'no mutants in the checked scope' : `score=${score}% (>= ${minScore}%)${enforcement === 'warning' ? ' [warning]' : ''}`,
    });
  }

  const blocking_failures = checks.filter((c) => c.blocking && !c.passed).map((c) => c.name);
  const warnings = checks.filter((c) => !c.blocking && !c.passed).map((c) => c.name);
  return { passed: blocking_failures.length === 0, blocking_failures, warnings, checks };
}

// Invariant §5.3, both ways: with a blocker/major present the verdict is request_changes, and findings that are all
// minor/nit do not send the test back. The reviewer sets severities by its rules and the verdict follows from them:
// otherwise a finding lowered to minor (reviewer rule 11) would still cost a round, and mutation would never be measured.
// A verdict without findings is the reviewer's own.
export function validateVerdict(verdict: ReviewerVerdict): { ok: boolean; verdict: ReviewerVerdict } {
  const findings = verdict.findings || [];
  const hasBlocking = findings.some((f) => f.severity === 'blocker' || f.severity === 'major');
  const expected = hasBlocking ? 'request_changes' : findings.length > 0 ? 'approve' : verdict.verdict;
  if (expected === verdict.verdict) return { ok: true, verdict };
  return { ok: false, verdict: { ...verdict, verdict: expected, invariant_corrected: true } };
}
