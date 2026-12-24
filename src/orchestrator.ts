// TestDuel — M5: orchestrator of the full cycle (§4) with two-stage gates (§6).
//
// Stages:
//  - fast (every round): vitest --coverage (+flaky). Cheap. Mutation is NOT computed.
//  - candidate-final (only when the reviewer approved and fast gates are green): Stryker (mutation).
//    The reviewer triages surviving mutants: holes in the test go back to the writer, equivalent and
//    out-of-contract ones do not block consensus. The score threshold stays a warning: mutations show
//    gaps, they are not the goal.
//
// Safeguards: keep-best (return the best measured variant) + early escalation of a dispute about intent
// and of a round after which the number of surviving mutants did not drop.
// Model providers are injected from outside (DI).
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
  tests_pass: 'Fix the test. If the test is right per the contract but the code behaves differently, do not adjust the expectation: remove the test from the file and describe it in suspected_defects.',
  types_ok: 'Fix the type errors in the test. Do not suppress them with any, @ts-ignore or @ts-nocheck.',
  lint_ok: 'Fix the project linter errors. Do not disable rules with eslint-disable.',
  no_check_suppressions: 'Remove @ts-ignore, @ts-nocheck and eslint-disable: the test must pass the project checks honestly.',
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
  // Repository context: the new test file goes where the project keeps tests, existing tests are not touched.
  // Without it the test is put next to target (and replaces a same-named one in the working copy).
  context?: TargetContext;
  config?: GatesConfig;
  maxRounds?: number;
  // How many rounds past maxRounds the work on a test may take once the review has approved it (mutation is measured only then).
  maxMutantRounds?: number;
  maxPlanRounds?: number;
  onEvent?: (e: OrchestratorEvent) => void;
}

export interface OrchestratorResult {
  target: string;
  outcome: 'accepted' | 'escalated';
  rounds: number;
  testPath: string;
  // Tests the writer considers right per the contract but that fail on the current code. A human decides.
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

// Violations of objective gates → findings for the writer.
function gateFindings(gate: GateResult, run: RunResult): Finding[] {
  return gate.blocking_failures.map((name, i) => ({
    id: `G${i + 1}`,
    severity: 'major',
    rule: name,
    location: run.target,
    issue: gate.checks.find((c) => c.name === name)?.detail ?? name,
    evidence: gateEvidence(name, run),
    suggestion: SUGGESTIONS[name] ?? 'Fix the objective gate violation.',
  }));
}

export async function runTarget(
  { callWriter, callReviewer }: OrchestratorDeps,
  {
    projectDir, target, writerRules, reviewerRules, context,
    config = DEFAULT_GATES, maxRounds = 4, maxMutantRounds = 2, maxPlanRounds = 2, onEvent = () => {},
  }: RunTargetOptions,
): Promise<OrchestratorResult> {
  // A limit that is not a number never stops the loop (`round >= NaN` is false), and every round is a paid request.
  if (!Number.isInteger(maxRounds) || maxRounds < 1) throw new Error(`maxRounds: expected a whole number of at least 1, got ${maxRounds}`);
  if (!Number.isInteger(maxMutantRounds) || maxMutantRounds < 0) throw new Error(`maxMutantRounds: expected a whole number of at least 0, got ${maxMutantRounds}`);
  assertSandboxReady(); // before the first paid request
  const targetSource = fs.readFileSync(path.join(projectDir, target), 'utf8');
  const transcript: OrchestratorEvent[] = [];
  const log = (type: string, data: Record<string, unknown> = {}): void => {
    const e: OrchestratorEvent = { type, ...data };
    transcript.push(e);
    onEvent(e);
  };
  const testPath = context?.testPath ?? defaultTestPath(target);
  const relatedTests = context?.existingTests.map((t) => t.file);
  const focus = context?.focus ?? undefined; // branch mode: mutations and coverage cover changed lines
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
    break; // MVP: no plan loop — findings on the plan go straight into the first test
  }

  // --- CODE-loop ---
  let file: TestFile = { path: testPath, content: '' };
  type Kept = { test: string; run: RunResult; path: string };
  let last: Kept | null = null;
  let bestGreen: Kept | null = null;
  let bestCand: Kept | null = null;                              // best variant with measured mutations
  let prevReview: Finding[] = [];                                // findings of the last review without mutant data
  let prevTest: string | null = null;                            // the variant that review looked at
  let approved: ApprovedTest | null = null;                      // variant the review already approved, and what the writer is closing since
  let openMutants: number | null = null;                         // survivors at the previous candidate-final
  // Findings the writer rejected, each waiting for the review that can answer it: a finding of the review without
  // mutation data goes to the next such review, a finding that came after an approval (mutants, final gates) to the
  // next mutant triage. Sent to the other one, an objection would sit next to an instruction it contradicts.
  let objections: (WriterObjection & { toTriage: boolean })[] = [];
  let rejectedIds = new Set<string>();                           // ids of the rejected findings of the last review without mutation data
  let round = 0;
  let extraMutantRounds = 0;                                     // rounds past maxRounds used after an approval

  // The writer's suspicions accumulate over all rounds; each gets this test's failure from the previous run.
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
    // The last green variant has no mutant data (nothing was measured, or the measured one is older): a human decides,
    // so let them decide on facts, not on a dispute between models, and get the best of the measured variants.
    if (bestGreen && !bestGreen.run.mutation && bestGreen.test !== bestCand?.test && reason !== 'mutation_unavailable') {
      const measured = runSandbox({ projectDir, targetFile: target, testFile: { path: bestGreen.path, content: bestGreen.test }, withMutation: true, relatedTests, focus });
      measured.repo_checks = bestGreen.run.repo_checks; // same test text
      const m = measured.mutation;
      const kept = measured.tests_pass && m !== null && (!bestCand || (m.score ?? 0) >= (bestCand.run.mutation?.score ?? 0));
      log('final_measure', { round, tests_pass: measured.tests_pass, mutation_score: m?.score ?? null, mutants: m ? m.killed + m.timeout + m.survived + m.no_coverage : null, survivors: m?.survivors.length ?? null, kept });
      if (kept) keep = { ...bestGreen, run: measured };
    }
    log('escalate', { round, reason, open_findings });
    return { target, outcome: 'escalated', rounds, testPath, suspectedDefects: defects, finalTest: keep?.test ?? null, finalRun: keep?.run ?? null, transcript };
  };

  // Next round: findings → writer. Returns a result if the rounds are over.
  // Mutation is measured only after the review approves, so an approval on the last round would leave no round for what
  // mutation then shows. Once a variant has been approved, the work on it may go past maxRounds, at most maxMutantRounds
  // times, whatever those rounds are spent on (the fix for a mutant may itself fail a check). Before the first approval
  // maxRounds is a hard limit.
  const nextRound = async (summary: string, findings: Finding[], afterApproval = false): Promise<OrchestratorResult | null> => {
    round++;
    if (round >= maxRounds) {
      if (!approved || extraMutantRounds >= maxMutantRounds) return escalate('max_rounds', round, findings.map((f) => f.id));
      extraMutantRounds++;
    }
    const verdict: ReviewerVerdict = { phase: 'code_review', verdict: 'request_changes', summary, findings };
    writerOut = noteDefects(await callWriter({ ...writer, phase: 'code', currentTest: file.content, verdict }));
    const replies = writerOut.response_to_findings ?? [];
    log('writer_reply', { round, replies: replies.map((r) => ({ id: r.finding_id, stance: r.stance })) });
    // The reviewer will see rejected findings together with the writer's argument. They are kept until the review they
    // are meant for has seen them: a round whose run fails has no review, and the writer's replies in the next round
    // are about that failure.
    const rejections = replies.filter((r) => r.stance === 'reject');
    objections = [...objections, ...rejections.map((r) => ({ issue: findings.find((f) => f.id === r.finding_id)?.issue ?? r.finding_id, rationale: r.rationale, toTriage: afterApproval }))];
    if (!afterApproval) rejectedIds = new Set([...rejectedIds, ...rejections.map((r) => r.finding_id)]);
    return null;
  };

  const review = async (testCode: string, runResult: RunResult): Promise<ReviewerVerdict> => {
    // previous findings and the variant they were about are only for a review without mutants: triage goes over the test that review already approved
    const triage = Boolean(runResult.mutation);
    const previousFindings = triage ? [] : prevReview;
    const previousTest = previousFindings.length > 0 ? prevTest : null;
    const writerObjections = objections.filter((o) => o.toTriage === triage).map(({ issue, rationale }) => ({ issue, rationale }));
    // copies: the lists the loop goes on changing must not change under a reviewer that keeps what it was given
    const { verdict: v, ok } = validateVerdict(await callReviewer({ ...reviewer, phase: 'code_review', testCode, runResult, suspectedDefects: [...defects], writerObjections, previousFindings, previousTest, approved: triage ? null : approved }));
    objections = objections.filter((o) => o.toTriage !== triage); // this review has seen its own
    // corrected: the reviewer's verdict did not follow from the severities of its own findings, and the severities won
    log('review', { round, stage: runResult.stage, verdict: v.verdict, summary: v.summary, findings: v.findings.map((f) => ({ id: f.id, severity: f.severity, rule: f.rule, location: f.location, issue: f.issue })), ...(ok ? {} : { corrected: true }) });
    return v;
  };

  for (;;) {
    // allowed-paths: a non-test file never gets even into the sandbox; with context exactly one new file is allowed
    const rejected = writerOut.files.map((f) => f.path).filter((p) => !isAllowedTestPath(p) || (context && p !== testPath));
    if (rejected.length > 0) {
      log('rejected_paths', { round, paths: rejected });
      const stop = await nextRound('Files outside the allowed paths were rejected and not run.', rejected.map((p, i) => ({
        id: `P${i + 1}`, severity: 'blocker', rule: 'allowed_paths', location: p,
        issue: context ? 'Only one new test file may be created; existing files are not modified.' : 'Only *.test.*, *.spec.* and test-utils/** inside the project are allowed.',
        evidence: [], suggestion: `Put the test in "${testPath}".`,
      })));
      if (stop) return stop;
      continue;
    }
    if (writerOut.files[0]) file = { path: writerOut.files[0].path, content: writerOut.files[0].content };

    // fast: repository checks (format, linter, types) + vitest + coverage (+flaky), no mutation
    const run = runSandbox({ projectDir, targetFile: target, testFile: file, withMutation: false, relatedTests, repoChecks: true, focus });
    // from here on, the text after the project formatter: it was run, the reviewer sees it, it is the result
    if (run.test_content !== undefined) file = { ...file, content: run.test_content };
    const test = file.content;
    const gate = evaluateGates({ runResult: run, testContent: test, config });
    log('run', { round, stage: 'fast', tests_pass: run.tests_pass, flaky: run.flaky, tests: run.tests, failures: run.failures, repo_checks: run.repo_checks, changed: run.coverage?.changed, gate_passed: gate.passed, blocking_failures: gate.blocking_failures });
    last = { test, run, path: file.path };
    if (run.tests_pass && gate.passed) bestGreen = last;

    const objectiveFail = !run.tests_pass || gate.blocking_failures.some((n) => OBJECTIVE_FAST.has(n));

    let verdict: ReviewerVerdict | null = null;
    let reviewed = false;      // a review took place this round and saw the writer's objections
    let afterApproval = false; // this round's findings came after the review approved: surviving mutants or failed final gates
    if (!objectiveFail) {
      verdict = await review(test, run);
      reviewed = true;

      if (verdict.verdict === 'approve' && gate.passed) {
        // CANDIDATE-FINAL: only now mutation (Stryker)
        const cand = runSandbox({ projectDir, targetFile: target, testFile: file, withMutation: true, relatedTests, focus });
        cand.repo_checks = run.repo_checks; // same test text: repository checks already passed in fast
        const candGate = evaluateGates({ runResult: cand, testContent: test, config });
        const open = cand.mutation?.survivors.length ?? 0;
        const mutants = cand.mutation ? cand.mutation.killed + cand.mutation.timeout + cand.mutation.survived + cand.mutation.no_coverage : null;
        log('candidate_final', { round, mutation_score: cand.mutation?.score ?? null, mutants, survivors: open, gate_passed: candGate.passed, blocking_failures: candGate.blocking_failures, warnings: candGate.warnings });
        if (cand.tests_pass && !cand.mutation) {
          // Tests are green but Stryker gave no report — a tool failure the writer cannot fix. A human decides.
          bestGreen = { test, run: cand, path: file.path };
          return escalate('mutation_unavailable', round + 1, []);
        }
        if (cand.tests_pass) bestGreen = { test, run: cand, path: file.path }; // same text, but now with mutant data
        if (candGate.passed) {
          if (!bestCand || (cand.mutation?.score ?? 0) >= (bestCand.run.mutation?.score ?? 0)) bestCand = { test, run: cand, path: file.path };
          // Surviving mutants: the reviewer decides which of them are a hole in the test.
          if (open > 0) verdict = await review(test, cand);
          if (verdict.verdict === 'approve') {
            log('consensus', { round });
            return { target, outcome: 'accepted', rounds: round + 1, testPath, suspectedDefects: defects, finalTest: test, finalRun: cand, transcript };
          }
          // the writer already addressed mutants and they did not drop: from here it is a dispute, not work
          if (openMutants !== null && open >= openMutants) {
            return escalate('mutation_stalled', round + 1, verdict.findings.map((f) => f.id));
          }
          openMutants = open;
          afterApproval = true;
          // what the writer is asked to close: an equivalent mutant is a note (rule 9), and nobody changes the test for it
          approved = { test, findings: verdict.findings.filter((f) => f.severity === 'blocker' || f.severity === 'major') };
        } else {
          // final gates failed → findings (mutants/coverage) back to the writer. They are the orchestrator's, not the
          // reviewer's: the review approved this variant, so they are neither a dispute nor "the previous review".
          verdict = { phase: 'code_review', verdict: 'request_changes', summary: 'Final gates not passed (mutation/coverage).', findings: gateFindings(candGate, cand) };
          afterApproval = true;
          approved = { test, findings: verdict.findings };
        }
      }
    }

    // Early escalation (§7.1): the fast gates are green, the writer argued against a substantial finding, and the
    // reviewer, having read the argument, raised the finding again. That is a dispute between the models: a human decides.
    // A finding the writer accepted but has not closed yet is work, like new findings after fixed ones: the reviewer
    // names every missing case at once, so one of several may well stay open after the first attempt; max_rounds limits that.
    // Findings that came after an approval do not count here: the review approved the test, and progress is the survivor count.
    if (gate.passed && verdict?.verdict === 'request_changes' && !afterApproval) {
      const before = new Set(prevReview.map((f) => f.id));
      const disputed = verdict.findings.some((f) => (f.severity === 'blocker' || f.severity === 'major') && before.has(f.id) && rejectedIds.has(f.id));
      if (disputed) return escalate('subjective_deadlock_gates_green', round + 1, verdict.findings.map((f) => f.id));
    }
    if (reviewed) rejectedIds = new Set(); // the review without mutation data has answered them
    // what the reviewer gets as "previous findings" next time; after a round without review the old ones remain
    if (verdict) {
      prevReview = verdict.verdict === 'request_changes' && !afterApproval ? verdict.findings : [];
      prevTest = prevReview.length > 0 ? test : null;
    }

    // feedback to the writer
    const findings: Finding[] = [];
    if (verdict && verdict.verdict === 'request_changes') findings.push(...verdict.findings);
    if (!gate.passed) findings.push(...gateFindings(gate, run));
    const stop = await nextRound(verdict?.summary ?? 'Objective gates not passed.', findings, afterApproval);
    if (stop) return stop;
  }
}
