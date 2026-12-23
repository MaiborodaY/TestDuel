// TestDuel — M5: оркестратор полного цикла (§4) с двухстадийными воротами (§6).
//
// Стадии:
//  - fast (каждый раунд): vitest --coverage (+flaky). Дёшево. Mutation НЕ считается.
//  - candidate-final (только когда reviewer одобрил и fast-ворота зелёные): Stryker (mutation).
//    Выжившие мутанты разбирает reviewer: дыры в тесте возвращаются writer'у, эквивалентные и
//    внеконтрактные не мешают консенсусу. Порог score остаётся предупреждением: мутации показывают
//    пробелы, а не служат целью.
//
// Защиты: keep-best (отдаём лучший измеренный вариант) + ранняя эскалация спора о намерении
// и раунда, после которого выживших мутантов не стало меньше.
// Провайдеры моделей внедряются снаружи (DI).
import path from 'node:path';
import fs from 'node:fs';
import { runSandbox, assertSandboxReady } from './sandbox.ts';
import { evaluateGates, validateVerdict, isAllowedTestPath, defaultTestPath, describeSurvivor, DEFAULT_GATES } from './gates.ts';
import { renderContext } from './context.ts';
import { describeProblems } from './repo-checks.ts';
import type { TargetContext } from './context.ts';
import type { ApprovedTest, CallReviewerOptions, CallWriterOptions, Finding, GateResult, GatesConfig, ReviewerVerdict, RunResult, SuspectedDefect, TestFile, WriterObjection, WriterOutput } from './types.ts';

const OBJECTIVE_FAST = new Set(['tests_pass', 'not_flaky', 'no_focused_tests', 'no_skipped_tests', 'has_assertions', 'no_check_suppressions', 'types_ok', 'lint_ok']);

const SUGGESTIONS: Record<string, string> = {
  tests_pass: 'Исправь тест. Если тест верен по контракту, а код ведёт себя иначе — не подгоняй ожидание: убери тест из файла и опиши его в suspected_defects.',
  types_ok: 'Исправь ошибки типов в тесте. Не подавляй их через any, @ts-ignore или @ts-nocheck.',
  lint_ok: 'Исправь ошибки линтера проекта. Не отключай правила через eslint-disable.',
  no_check_suppressions: 'Убери @ts-ignore, @ts-nocheck и eslint-disable: тест должен проходить проверки проекта честно.',
};

export interface OrchestratorDeps {
  callWriter: (o: CallWriterOptions) => Promise<WriterOutput>;
  callReviewer: (o: CallReviewerOptions) => Promise<ReviewerVerdict>;
}

export interface OrchestratorEvent {
  type: string;
  [k: string]: unknown;
}

export interface RunTargetOptions {
  projectDir: string;
  target: string;
  writerRules: string;
  reviewerRules: string;
  // Контекст репозитория: новый файл теста в принятом в проекте месте, существующие тесты не трогаются.
  // Без него тест кладётся рядом с target (и заменяет одноимённый в рабочей копии).
  context?: TargetContext;
  config?: GatesConfig;
  maxRounds?: number;
  maxPlanRounds?: number;
  onEvent?: (e: OrchestratorEvent) => void;
}

export interface OrchestratorResult {
  target: string;
  outcome: 'accepted' | 'escalated';
  rounds: number;
  testPath: string;
  // Тесты, которые writer считает верными по контракту, но которые падают на текущем коде. Решает человек.
  suspectedDefects: SuspectedDefect[];
  finalTest: string | null;
  finalRun: RunResult | null;
  transcript: OrchestratorEvent[];
}

function gateEvidence(name: string, run: RunResult): string[] {
  if (name === 'tests_pass') return (run.failures ?? []).slice(0, 10).map((f) => `failed: ${f.test}: ${f.message}`);
  if (name === 'types_ok' && run.repo_checks) return describeProblems(run.repo_checks, 'types');
  if (name === 'lint_ok' && run.repo_checks) return describeProblems(run.repo_checks, 'lint');
  return (run.mutation?.survivors ?? []).map(describeSurvivor);
}

// Нарушения объективных ворот → findings для writer.
function gateFindings(gate: GateResult, run: RunResult): Finding[] {
  return gate.blocking_failures.map((name, i) => ({
    id: `G${i + 1}`,
    severity: 'major',
    rule: name,
    location: run.target,
    issue: gate.checks.find((c) => c.name === name)?.detail ?? name,
    evidence: gateEvidence(name, run),
    suggestion: SUGGESTIONS[name] ?? 'Устранить нарушение объективных ворот.',
  }));
}

export async function runTarget(
  { callWriter, callReviewer }: OrchestratorDeps,
  {
    projectDir, target, writerRules, reviewerRules, context,
    config = DEFAULT_GATES, maxRounds = 4, maxPlanRounds = 2, onEvent = () => {},
  }: RunTargetOptions,
): Promise<OrchestratorResult> {
  assertSandboxReady(); // до первого платного запроса
  const targetSource = fs.readFileSync(path.join(projectDir, target), 'utf8');
  const transcript: OrchestratorEvent[] = [];
  const log = (type: string, data: Record<string, unknown> = {}): void => {
    const e: OrchestratorEvent = { type, ...data };
    transcript.push(e);
    onEvent(e);
  };
  const testPath = context?.testPath ?? defaultTestPath(target);
  const relatedTests = context?.existingTests.map((t) => t.file);
  const focus = context?.focus ?? undefined; // режим ветки: мутации и покрытие — по изменённым строкам
  const writer = { target, targetSource, rules: writerRules, testPath, context: context && renderContext(context) };
  const reviewer = { target, targetSource, rules: reviewerRules, context: writer.context };
  const defects: SuspectedDefect[] = [];

  // --- PLAN (plan-first) ---
  const plan = await callWriter({ ...writer, phase: 'plan' });
  log('plan', { test_intent: plan.test_intent });
  let planFindings: Finding[] = [];
  for (let i = 0; i < Math.max(1, maxPlanRounds); i++) {
    const pv = await callReviewer({ ...reviewer, phase: 'plan_review', testCode: JSON.stringify(plan.test_intent, null, 2) });
    log('plan_review', { verdict: pv.verdict, summary: pv.summary, findings: pv.findings.length });
    planFindings = pv.findings;
    break; // MVP: план не зацикливаем — замечания к нему уходят сразу в первый тест
  }

  // --- CODE-loop ---
  let file: TestFile = { path: testPath, content: '' };
  type Kept = { test: string; run: RunResult; path: string };
  let last: Kept | null = null;
  let bestGreen: Kept | null = null;
  let bestCand: Kept | null = null;                              // лучший вариант с измеренными мутациями
  let prevReview: Finding[] = [];                                // замечания прошлого ревью без данных о мутантах
  let approved: ApprovedTest | null = null;                      // вариант, который ревью уже одобрило, и что writer после этого закрывает
  let openMutants: number | null = null;                         // выживших на прошлом candidate-final
  let objections: WriterObjection[] = [];
  let greenRcStreak = 0;
  let round = 0;

  // Подозрения writer'а копим за все раунды; к каждому прикладываем падение этого теста в предыдущем прогоне.
  const noteDefects = (out: WriterOutput): WriterOutput => {
    for (const d of out.suspected_defects ?? []) {
      if (defects.some((x) => x.test_name === d.test_name && x.title === d.title)) continue;
      const failure = d.test_name ? last?.run.failures?.find((f) => f.test.endsWith(d.test_name)) : undefined;
      defects.push({ ...d, run_failure: failure?.message ?? null });
      log('suspected_defect', { round, title: d.title, test_name: d.test_name, confirmed_by_run: Boolean(failure) });
    }
    return out;
  };
  let writerOut = noteDefects(await callWriter({ ...writer, phase: 'code', plan: plan.test_intent, planFindings }));

  const escalate = (reason: string, rounds: number, open_findings: string[]): OrchestratorResult => {
    let keep = bestCand ?? bestGreen ?? last;
    // Последний зелёный вариант, о мутантах которого данных нет (измеренного нет вовсе или он старше): решать человеку,
    // так пусть решает по фактам, а не по спору моделей, и получит лучший из измеренных вариантов.
    if (bestGreen && !bestGreen.run.mutation && bestGreen.test !== bestCand?.test && reason !== 'mutation_unavailable') {
      const measured = runSandbox({ projectDir, targetFile: target, testFile: { path: bestGreen.path, content: bestGreen.test }, withMutation: true, relatedTests, focus });
      measured.repo_checks = bestGreen.run.repo_checks; // тот же текст теста
      const m = measured.mutation;
      const kept = measured.tests_pass && m !== null && (!bestCand || (m.score ?? 0) >= (bestCand.run.mutation?.score ?? 0));
      log('final_measure', { round, tests_pass: measured.tests_pass, mutation_score: m?.score ?? null, mutants: m ? m.killed + m.timeout + m.survived + m.no_coverage : null, survivors: m?.survivors.length ?? null, kept });
      if (kept) keep = { ...bestGreen, run: measured };
    }
    log('escalate', { round, reason, open_findings });
    return { target, outcome: 'escalated', rounds, testPath, suspectedDefects: defects, finalTest: keep?.test ?? null, finalRun: keep?.run ?? null, transcript };
  };

  // Следующий раунд: findings → writer. Возвращает результат, если раунды кончились.
  const nextRound = async (summary: string, findings: Finding[]): Promise<OrchestratorResult | null> => {
    round++;
    if (round >= maxRounds) return escalate('max_rounds', round, findings.map((f) => f.id));
    const verdict: ReviewerVerdict = { phase: 'code_review', verdict: 'request_changes', summary, findings };
    writerOut = noteDefects(await callWriter({ ...writer, phase: 'code', currentTest: file.content, verdict }));
    const replies = writerOut.response_to_findings ?? [];
    log('writer_reply', { round, replies: replies.map((r) => ({ id: r.finding_id, stance: r.stance })) });
    // отклонённые замечания reviewer увидит вместе с доводом writer'а
    objections = replies.filter((r) => r.stance === 'reject')
      .map((r) => ({ issue: findings.find((f) => f.id === r.finding_id)?.issue ?? r.finding_id, rationale: r.rationale }));
    return null;
  };

  const review = async (testCode: string, runResult: RunResult): Promise<ReviewerVerdict> => {
    // прошлые замечания нужны только ревью без мутантов: разбор мутантов идёт по тесту, который это ревью уже одобрило
    const previousFindings = runResult.mutation ? [] : prevReview;
    const v = validateVerdict(await callReviewer({ ...reviewer, phase: 'code_review', testCode, runResult, suspectedDefects: defects, writerObjections: objections, previousFindings, approved: runResult.mutation ? null : approved })).verdict;
    log('review', { round, stage: runResult.stage, verdict: v.verdict, summary: v.summary, findings: v.findings.map((f) => ({ id: f.id, severity: f.severity, rule: f.rule, location: f.location, issue: f.issue })) });
    return v;
  };

  for (;;) {
    // allowed-paths: файл вне тестов не попадает даже в sandbox; с контекстом разрешён ровно один новый файл
    const rejected = writerOut.files.map((f) => f.path).filter((p) => !isAllowedTestPath(p) || (context && p !== testPath));
    if (rejected.length > 0) {
      log('rejected_paths', { round, paths: rejected });
      greenRcStreak = 0;
      const stop = await nextRound('Файлы вне разрешённых путей отклонены и не запускались.', rejected.map((p, i) => ({
        id: `P${i + 1}`, severity: 'blocker', rule: 'allowed_paths', location: p,
        issue: context ? 'Можно создать только один новый файл теста; существующие файлы не изменяются.' : 'Разрешены только *.test.*, *.spec.* и test-utils/** внутри проекта.',
        evidence: [], suggestion: `Положи тест в "${testPath}".`,
      })));
      if (stop) return stop;
      continue;
    }
    if (writerOut.files[0]) file = { path: writerOut.files[0].path, content: writerOut.files[0].content };

    // fast: проверки репозитория (формат, линтер, типы) + vitest + coverage (+flaky), без mutation
    const run = runSandbox({ projectDir, targetFile: target, testFile: file, withMutation: false, relatedTests, repoChecks: true, focus });
    // дальше везде — текст после форматтера проекта: его запускали, его увидит reviewer, он же итог
    if (run.test_content !== undefined) file = { ...file, content: run.test_content };
    const test = file.content;
    const gate = evaluateGates({ runResult: run, testContent: test, config });
    log('run', { round, stage: 'fast', tests_pass: run.tests_pass, flaky: run.flaky, tests: run.tests, failures: run.failures, repo_checks: run.repo_checks, changed: run.coverage?.changed, gate_passed: gate.passed, blocking_failures: gate.blocking_failures });
    last = { test, run, path: file.path };
    if (run.tests_pass && gate.passed) bestGreen = last;

    const objectiveFail = !run.tests_pass || gate.blocking_failures.some((n) => OBJECTIVE_FAST.has(n));

    let verdict: ReviewerVerdict | null = null;
    let aboutMutants = false; // замечания этого раунда — о выживших мутантах
    if (!objectiveFail) {
      verdict = await review(test, run);

      if (verdict.verdict === 'approve' && gate.passed) {
        // CANDIDATE-FINAL: только теперь mutation (Stryker)
        const cand = runSandbox({ projectDir, targetFile: target, testFile: file, withMutation: true, relatedTests, focus });
        cand.repo_checks = run.repo_checks; // тот же текст теста: проверки репозитория уже пройдены в fast
        const candGate = evaluateGates({ runResult: cand, testContent: test, config });
        const open = cand.mutation?.survivors.length ?? 0;
        const mutants = cand.mutation ? cand.mutation.killed + cand.mutation.timeout + cand.mutation.survived + cand.mutation.no_coverage : null;
        log('candidate_final', { round, mutation_score: cand.mutation?.score ?? null, mutants, survivors: open, gate_passed: candGate.passed, blocking_failures: candGate.blocking_failures, warnings: candGate.warnings });
        if (cand.tests_pass && !cand.mutation) {
          // Тесты зелёные, а Stryker не дал отчёта — сбой инструмента, writer его не исправит. Решает человек.
          bestGreen = { test, run: cand, path: file.path };
          return escalate('mutation_unavailable', round + 1, []);
        }
        if (cand.tests_pass) bestGreen = { test, run: cand, path: file.path }; // тот же текст, но уже с данными о мутантах
        if (candGate.passed) {
          if (!bestCand || (cand.mutation?.score ?? 0) >= (bestCand.run.mutation?.score ?? 0)) bestCand = { test, run: cand, path: file.path };
          // Выжившие мутанты: reviewer решает, какие из них — дыра в тесте.
          if (open > 0) verdict = await review(test, cand);
          if (verdict.verdict === 'approve') {
            log('consensus', { round });
            return { target, outcome: 'accepted', rounds: round + 1, testPath, suspectedDefects: defects, finalTest: test, finalRun: cand, transcript };
          }
          // writer уже отвечал на мутантов, а их не стало меньше: дальше спор, а не работа
          if (openMutants !== null && open >= openMutants) {
            return escalate('mutation_stalled', round + 1, verdict.findings.map((f) => f.id));
          }
          openMutants = open;
          aboutMutants = true;
          approved = { test, findings: verdict.findings };
        } else {
          // финальные ворота против → findings (мутанты/покрытие) обратно writer'у
          verdict = { phase: 'code_review', verdict: 'request_changes', summary: 'Финальные ворота не пройдены (mutation/coverage).', findings: gateFindings(candGate, cand) };
          approved = { test, findings: verdict.findings };
        }
      }
    }

    // ранняя эскалация: fast-ворота зелёные, а reviewer второй раунд подряд держит то же существенное замечание → человек (§7.1).
    // Новые замечания после исправленных — работа, а не спор: её ограничивает max_rounds.
    // Раунд о мутантах сюда не входит: там fast-ревью тест одобрило, а прогресс считается по числу выживших.
    if (gate.passed && verdict?.verdict === 'request_changes' && !aboutMutants) {
      const before = new Set(prevReview.map((f) => f.id));
      const repeated = verdict.findings.some((f) => (f.severity === 'blocker' || f.severity === 'major') && before.has(f.id));
      greenRcStreak = repeated ? greenRcStreak + 1 : 1;
      if (greenRcStreak >= 2) {
        return escalate('subjective_deadlock_gates_green', round + 1, verdict.findings.map((f) => f.id));
      }
    } else {
      greenRcStreak = 0;
    }
    // что reviewer увидит в следующем ревью как «прошлые замечания»; после раунда без ревью остаются прежние
    if (verdict) prevReview = verdict.verdict === 'request_changes' && !aboutMutants ? verdict.findings : [];

    // обратная связь writer'у
    const findings: Finding[] = [];
    if (verdict && verdict.verdict === 'request_changes') findings.push(...verdict.findings);
    if (!gate.passed) findings.push(...gateFindings(gate, run));
    const stop = await nextRound(verdict?.summary ?? 'Не пройдены объективные ворота.', findings);
    if (stop) return stop;
  }
}
