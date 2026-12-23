// TestDuel — объективные ворота + инвариант вердикта. Чистые функции, без LLM.
import type { RunResult, ReviewerVerdict, GateResult, GateCheck, GatesConfig, Survivor } from './types.ts';

export const DEFAULT_GATES: GatesConfig = {
  tests_pass: true,
  coverage: { mode: 'target_delta', min_line_delta: 0, min_branch_delta: 0 },
  mutation: { min_score: 70, enforcement: 'warning' },
};

// Allowed-paths (спека §5.1): writer может трогать только тесты. Путь приходит от модели, поэтому
// сегменты `..` и node_modules (там ссылки на реальные пакеты) запрещены, а не нормализуются.
export function isAllowedTestPath(file: string): boolean {
  if (!file || file.startsWith('/') || /[\\\0:]/.test(file)) return false;
  const parts = file.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..' || p === 'node_modules')) return false;
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(file) || (parts[0] === 'test-utils' && parts.length > 1);
}

// Одна строка о мутанте, которого тесты не заметили: для writer, reviewer и отчёта.
export function describeSurvivor(s: Survivor): string {
  const replacement = s.replacement ? ` -> \`${s.replacement.replace(/\s+/g, ' ').slice(0, 160)}\`` : '';
  return `survived_mutant: ${s.mutator} @ ${s.location} (${s.status})${replacement}`;
}

// Куда класть тест, если проект не подсказал иного: рядом с target.
export const defaultTestPath = (target: string): string => target.replace(/\.([cm]?[jt]sx?)$/, '.test.$1');

// Лёгкие статик-проверки текста теста (надёжная версия — eslint-plugin-vitest).
export function staticChecks(testContent: string): GateCheck[] {
  return [
    { name: 'no_focused_tests', passed: !/\b(it|describe|test)\.only\b/.test(testContent), blocking: true, detail: 'нет .only' },
    { name: 'no_skipped_tests', passed: !(/\b(it|describe|test)\.skip\b/.test(testContent) || /\bxit\b|\bxdescribe\b/.test(testContent)), blocking: true, detail: 'нет .skip / xit' },
    { name: 'has_assertions', passed: /\bexpect\s*\(/.test(testContent), blocking: true, detail: 'есть expect()' },
    // иначе проверки типов и линтера обходятся одной строкой
    { name: 'no_check_suppressions', passed: !/@ts-ignore|@ts-nocheck|eslint-disable/.test(testContent), blocking: true, detail: 'нет @ts-ignore / @ts-nocheck / eslint-disable' },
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

  // Проверки самого репозитория. «Не проверялось» (инструмента нет, файл исключён настройками) — не провал.
  const repo = runResult.repo_checks;
  if (repo) {
    checks.push({ name: 'types_ok', passed: repo.types.status !== 'failed', blocking: true, detail: `ошибок типов в тесте: ${repo.types.problems.length}` });
    checks.push({ name: 'lint_ok', passed: repo.lint.status !== 'failed', blocking: true, detail: `ошибок линтера в тесте: ${repo.lint.problems.length}` });
  }

  const cov = runResult.coverage;
  const base = baseline?.coverage ?? { target_line: 0, target_branch: 0, target_funcs: 0 };
  const lineDelta = (cov?.target_line ?? 0) - (base.target_line ?? 0);
  const branchDelta = (cov?.target_branch ?? 0) - (base.target_branch ?? 0);
  checks.push({ name: 'coverage_line_delta', passed: lineDelta >= config.coverage.min_line_delta, blocking: true, detail: `Δline=${lineDelta} (>= ${config.coverage.min_line_delta})` });
  checks.push({ name: 'coverage_branch_delta', passed: branchDelta >= config.coverage.min_branch_delta, blocking: true, detail: `Δbranch=${branchDelta} (>= ${config.coverage.min_branch_delta})` });

  // Mutation считается только на candidate-final. Там её отсутствие (Stryker упал) — провал при любом
  // enforcement: warning смягчает низкий score, но не отменяет само измерение.
  if (runResult.stage === 'candidate_final') {
    checks.push({ name: 'mutation_measured', passed: runResult.mutation !== null, blocking: true, detail: `stryker_exit=${runResult.raw.stryker_exit}` });
  }
  if (runResult.mutation) {
    const { score } = runResult.mutation; // null — в области проверки мутантов нет: измерять нечего
    const minScore = config.mutation.min_score;
    const enforcement = config.mutation.enforcement;
    checks.push({
      name: 'mutation_score',
      passed: score === null || score >= minScore,
      blocking: enforcement === 'blocking',
      enforcement,
      detail: score === null ? 'мутантов в области проверки нет' : `score=${score}% (>= ${minScore}%)${enforcement === 'warning' ? ' [warning]' : ''}`,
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
