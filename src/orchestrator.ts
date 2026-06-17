// TestDuel — M5: оркестратор полного цикла (§4) с двухстадийными воротами (§6).
//
// Стадии:
//  - fast (каждый раунд): vitest --coverage (+flaky). Дёшево. Mutation НЕ считается.
//  - candidate-final (только когда reviewer одобрил и fast-ворота зелёные): Stryker (mutation).
//    Mutation влияет на консенсус только здесь.
//
// Защиты: keep-best-green (не регрессируем ниже рабочего теста) + ранняя эскалация спора о намерении.
// Провайдеры моделей внедряются снаружи (DI).
import path from 'node:path';
import fs from 'node:fs';
import { runSandbox } from './sandbox.ts';
import { evaluateGates, validateVerdict, DEFAULT_GATES } from './gates.ts';
import type {
  CallWriterOptions, CallReviewerOptions, WriterOutput, ReviewerVerdict,
  RunResult, GatesConfig, Finding, GateResult,
} from './types.ts';

const OBJECTIVE_FAST = new Set(['tests_pass', 'not_flaky', 'no_focused_tests', 'no_skipped_tests', 'has_assertions']);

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
  config?: GatesConfig;
  maxRounds?: number;
  maxPlanRounds?: number;
  onEvent?: (e: OrchestratorEvent) => void;
}

export interface OrchestratorResult {
  target: string;
  outcome: 'accepted' | 'escalated';
  rounds: number;
  finalTest: string | null;
  finalRun: RunResult | null;
  transcript: OrchestratorEvent[];
}

// Нарушения объективных ворот → findings для writer.
function gateFindings(gate: GateResult, run: RunResult): Finding[] {
  return gate.blocking_failures.map((name, i) => ({
    id: `G${i + 1}`,
    severity: 'major',
    rule: name,
    location: run.target,
    issue: gate.checks.find((c) => c.name === name)?.detail ?? name,
    evidence: (run.mutation?.survivors ?? []).map((s) => `survived_mutant: ${s.mutator} @ ${s.location} (${s.status})`),
    suggestion: 'Устранить нарушение объективных ворот.',
  }));
}

export async function runTarget(
  { callWriter, callReviewer }: OrchestratorDeps,
  {
    projectDir, target, writerRules, reviewerRules,
    config = DEFAULT_GATES, maxRounds = 4, maxPlanRounds = 2, onEvent = () => {},
  }: RunTargetOptions,
): Promise<OrchestratorResult> {
  const targetSource = fs.readFileSync(path.join(projectDir, target), 'utf8');
  const transcript: OrchestratorEvent[] = [];
  const log = (type: string, data: Record<string, unknown> = {}): void => {
    const e: OrchestratorEvent = { type, ...data };
    transcript.push(e);
    onEvent(e);
  };
  const testPath = target.replace(/\.([cm]?[jt]s)$/, '.test.$1');

  // --- PLAN (plan-first) ---
  const plan = await callWriter({ phase: 'plan', target, targetSource, rules: writerRules });
  log('plan', { test_intent: plan.test_intent });
  for (let i = 0; i < Math.max(1, maxPlanRounds); i++) {
    const pv = await callReviewer({ phase: 'plan_review', target, targetSource, testCode: JSON.stringify(plan.test_intent, null, 2), rules: reviewerRules });
    log('plan_review', { verdict: pv.verdict, summary: pv.summary, findings: pv.findings.length });
    break; // MVP: план не зацикливаем
  }

  // --- CODE-loop ---
  let writerOut = await callWriter({ phase: 'code', target, targetSource, rules: writerRules });
  let test = writerOut.files[0]?.content ?? '';
  let bestGreen: { test: string; run: RunResult } | null = null;
  let greenRcStreak = 0;
  let round = 0;

  for (;;) {
    // fast: vitest + coverage (+flaky), без mutation
    const run = runSandbox({ projectDir, targetFile: target, testFile: { path: writerOut.files[0]?.path ?? testPath, content: test }, withMutation: false });
    const gate = evaluateGates({ runResult: run, testContent: test, config });
    log('run', { round, stage: 'fast', tests_pass: run.tests_pass, flaky: run.flaky, gate_passed: gate.passed, blocking_failures: gate.blocking_failures });
    if (run.tests_pass && gate.passed) bestGreen = { test, run };

    const objectiveFail = !run.tests_pass || gate.blocking_failures.some((n) => OBJECTIVE_FAST.has(n));

    let verdict: ReviewerVerdict | null = null;
    if (!objectiveFail) {
      verdict = validateVerdict(await callReviewer({ phase: 'code_review', target, targetSource, testCode: test, runResult: run, rules: reviewerRules })).verdict;
      log('review', { round, verdict: verdict.verdict, summary: verdict.summary, findings: verdict.findings.map((f) => ({ id: f.id, severity: f.severity, rule: f.rule })) });

      if (verdict.verdict === 'approve' && gate.passed) {
        // CANDIDATE-FINAL: только теперь mutation (Stryker)
        const cand = runSandbox({ projectDir, targetFile: target, testFile: { path: writerOut.files[0]?.path ?? testPath, content: test }, withMutation: true });
        const candGate = evaluateGates({ runResult: cand, testContent: test, config });
        log('candidate_final', { round, mutation_score: cand.mutation?.score ?? null, gate_passed: candGate.passed, blocking_failures: candGate.blocking_failures, warnings: candGate.warnings });
        if (candGate.passed) {
          log('consensus', { round });
          return { target, outcome: 'accepted', rounds: round + 1, finalTest: test, finalRun: cand, transcript };
        }
        // reviewer одобрил, но финальные ворота против → findings (мутанты/покрытие) обратно writer'у
        verdict = { phase: 'code_review', verdict: 'request_changes', summary: 'Финальные ворота не пройдены (mutation/coverage).', findings: gateFindings(candGate, cand) };
        bestGreen = bestGreen ?? { test, run: cand };
      }
    }

    // ранняя эскалация: fast-ворота зелёные, но reviewer 2 раунда подряд request_changes → человек (§7.1)
    if (gate.passed && verdict?.verdict === 'request_changes') {
      greenRcStreak++;
      if (greenRcStreak >= 2) {
        log('escalate', { round, reason: 'subjective_deadlock_gates_green', open_findings: verdict.findings.map((f) => f.id) });
        const keep = bestGreen ?? { test, run };
        return { target, outcome: 'escalated', rounds: round + 1, finalTest: keep.test, finalRun: keep.run, transcript };
      }
    } else {
      greenRcStreak = 0;
    }

    // обратная связь writer'у
    const findings: Finding[] = [];
    if (verdict && verdict.verdict === 'request_changes') findings.push(...verdict.findings);
    if (!gate.passed) findings.push(...gateFindings(gate, run));
    const feedback: ReviewerVerdict = {
      phase: 'code_review', verdict: 'request_changes',
      summary: verdict?.summary ?? 'Не пройдены объективные ворота.', findings,
    };

    round++;
    if (round >= maxRounds) {
      log('escalate', { round, reason: 'max_rounds', open_findings: findings.map((f) => f.id) });
      const keep = bestGreen ?? { test, run };
      return { target, outcome: 'escalated', rounds: round, finalTest: keep.test, finalRun: keep.run, transcript };
    }

    writerOut = await callWriter({ phase: 'code', target, targetSource, rules: writerRules, currentTest: test, verdict: feedback });
    log('writer_reply', { round, replies: (writerOut.response_to_findings ?? []).map((r) => ({ id: r.finding_id, stance: r.stance })) });
    test = writerOut.files[0]?.content ?? test;
  }
}
