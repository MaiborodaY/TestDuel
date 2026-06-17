// TestDuel — объективные ворота + инвариант вердикта. Чистые функции, без LLM.
import type { RunResult, ReviewerVerdict, GateResult, GateCheck, GatesConfig } from './types.ts';

export const DEFAULT_GATES: GatesConfig = {
  tests_pass: true,
  coverage: { mode: 'target_delta', min_line_delta: 0, min_branch_delta: 0 },
  mutation: { min_score: 70, enforcement: 'warning' },
};

// Лёгкие статик-проверки текста теста (надёжная версия — eslint-plugin-vitest).
export function staticChecks(testContent: string): GateCheck[] {
  return [
    { name: 'no_focused_tests', passed: !/\b(it|describe|test)\.only\b/.test(testContent), blocking: true, detail: 'нет .only' },
    { name: 'no_skipped_tests', passed: !(/\b(it|describe|test)\.skip\b/.test(testContent) || /\bxit\b|\bxdescribe\b/.test(testContent)), blocking: true, detail: 'нет .skip / xit' },
    { name: 'has_assertions', passed: /\bexpect\s*\(/.test(testContent), blocking: true, detail: 'есть expect()' },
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

  const cov = runResult.coverage;
  const base = baseline?.coverage ?? { target_line: 0, target_branch: 0, target_funcs: 0 };
  const lineDelta = (cov?.target_line ?? 0) - (base.target_line ?? 0);
  const branchDelta = (cov?.target_branch ?? 0) - (base.target_branch ?? 0);
  checks.push({ name: 'coverage_line_delta', passed: lineDelta >= config.coverage.min_line_delta, blocking: true, detail: `Δline=${lineDelta} (>= ${config.coverage.min_line_delta})` });
  checks.push({ name: 'coverage_branch_delta', passed: branchDelta >= config.coverage.min_branch_delta, blocking: true, detail: `Δbranch=${branchDelta} (>= ${config.coverage.min_branch_delta})` });

  // mutation проверяем только если она измерялась (candidate-final). На fast-стадии mutation=null → пропускаем.
  if (runResult.mutation) {
    const score = runResult.mutation.score ?? 0;
    const minScore = config.mutation.min_score;
    const enforcement = config.mutation.enforcement;
    checks.push({
      name: 'mutation_score',
      passed: score >= minScore,
      blocking: enforcement === 'blocking',
      enforcement,
      detail: `score=${score}% (>= ${minScore}%)${enforcement === 'warning' ? ' [warning]' : ''}`,
    });
  }

  const blocking_failures = checks.filter((c) => c.blocking && !c.passed).map((c) => c.name);
  const warnings = checks.filter((c) => !c.blocking && !c.passed).map((c) => c.name);
  return { passed: blocking_failures.length === 0, blocking_failures, warnings, checks };
}

// Инвариант §5.3: при наличии blocker/major вердикт обязан быть request_changes.
export function validateVerdict(verdict: ReviewerVerdict): { ok: boolean; verdict: ReviewerVerdict } {
  const severities = (verdict.findings || []).map((f) => f.severity);
  const hasBlocking = severities.some((s) => s === 'blocker' || s === 'major');
  const violated = hasBlocking && verdict.verdict !== 'request_changes';
  const corrected: ReviewerVerdict = violated ? { ...verdict, verdict: 'request_changes', invariant_corrected: true } : verdict;
  return { ok: !violated, verdict: corrected };
}
