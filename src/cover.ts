// TestDuel — missing tests for one file of the target repository: the part that needs no models.
import { describeSurvivor, evaluateGates } from './gates.ts';
import { formatRanges } from './git.ts';
import { describeChecks, describeProblems } from './repo-checks.ts';
import { runSandbox } from './sandbox.ts';
import type { TargetContext } from './context.ts';
import type { OrchestratorDeps, OrchestratorResult } from './orchestrator.ts';
import type { Finding, RunResult } from './types.ts';

// Check before the first paid request: a test in the future file's place sees the target, and the existing
// tests of this file pass. Otherwise the models will try to fix what they cannot fix.
export function smokeTest(projectDir: string, ctx: TargetContext): RunResult {
  const content = [
    "import { expect, it } from 'vitest';",
    `import * as target from '${ctx.importSpecifier}';`,
    '',
    "it('loads the module under test', () => {",
    "    expect(typeof target).toBe('object');",
    '});',
    '',
  ].join('\n');
  return runSandbox({
    projectDir, targetFile: ctx.target, testFile: { path: ctx.testPath, content },
    flakyRuns: 1, withMutation: false, relatedTests: ctx.existingTests.map((t) => t.file), repoChecks: true,
  });
}

// Why the trial test is unusable; empty — we can start.
export function smokeProblems(run: RunResult): string[] {
  const problems = run.tests_pass ? [] : (run.failures ?? []).map((f) => `${f.test}: ${f.message}`);
  if (run.repo_checks) problems.push(...describeProblems(run.repo_checks, 'types'), ...describeProblems(run.repo_checks, 'lint'));
  return problems;
}

// Model-free loop: ready test files instead of the writer (one per round), and instead of the reviewer a simple
// rule: while a next draft exists, every undetected mutant counts as a hole. Everything objective
// remains: run, gates, mutations. This lets you check your own test and watch the loop without API keys.
export function draftModels(testPath: string, drafts: string[]): OrchestratorDeps {
  let used = 0;
  return {
    callWriter: async (o) => {
      if (o.phase === 'code') used++;
      return {
        phase: o.phase, target: o.target, test_intent: null, response_to_findings: [], suspected_defects: [],
        files: o.phase === 'code' ? [{ path: testPath, operation: 'upsert', content: drafts[Math.min(used, drafts.length) - 1] }] : [],
      };
    },
    callReviewer: async (o) => {
      const survivors = used < drafts.length ? o.runResult?.mutation?.survivors ?? [] : [];
      return {
        phase: o.phase, verdict: survivors.length > 0 ? 'request_changes' : 'approve', summary: 'Draft mode: no model reviewed this test.',
        findings: survivors.map((s, i) => ({
          id: `M${i + 1}`, severity: 'major', rule: 'mutation', location: s.location,
          issue: 'No test notices this change.', evidence: [describeSurvivor(s)], suggestion: 'Add a case that fails when the code is changed this way.',
        })),
      };
    },
  };
}

// Limits of the model-free loop: exactly one round per draft. A draft that leaves mutants counts as approved, so
// without the second limit the rounds past maxRounds would run the last draft again and again.
export const draftLimits = (drafts: string[]): { maxRounds: number; maxMutantRounds: number } => ({ maxRounds: drafts.length, maxMutantRounds: 0 });

const fence = (code: string): string[] => ['```ts', code.trim(), '```', ''];

// Which objective checks the result itself does not pass, and which failed in the loop's last attempt but not in the
// result. The two differ when the loop stops and returns something other than its last attempt: an earlier variant, or
// the same text run again. The numbers a person reads are the result's, so the checks next to them must be too.
// (The default gates are used: the transcript does not say which variant an event belongs to, and `cover` sets no others.)
export function failedChecks(r: OrchestratorResult): { result: string[]; lastAttempt: string[] } {
  const result = r.finalRun ? evaluateGates({ runResult: r.finalRun, testContent: r.finalTest ?? '' }).blocking_failures : [];
  const attempt = r.transcript.filter((e) => e.type === 'run' || e.type === 'candidate_final').at(-1) as { blocking_failures?: string[] } | undefined;
  const lastAttempt = r.outcome === 'accepted' ? [] : (attempt?.blocking_failures ?? []).filter((name) => !result.includes(name));
  return { result, lastAttempt };
}

type LoggedFinding = Pick<Finding, 'id' | 'severity' | 'rule' | 'location' | 'issue'>;
interface LoggedReview { verdict: string; summary: string; findings: LoggedFinding[] }

// Notes of the reviews that approved the test, other than the last review. An approving review sends nothing back to
// the writer, so nobody acted on its notes, and a later round would hide them from the person who reads the result.
export function approvalNotes(r: OrchestratorResult): LoggedFinding[] {
  const reviews = r.transcript.filter((e) => e.type === 'review') as unknown as LoggedReview[];
  const notes = new Map<string, LoggedFinding>();
  for (const review of reviews.slice(0, -1)) {
    if (review.verdict === 'approve') for (const f of review.findings ?? []) notes.set(f.id, f);
  }
  for (const f of reviews.at(-1)?.findings ?? []) notes.delete(f.id); // the last review repeats it: it is shown there
  return [...notes.values()];
}

// Summary for a human (in English: it goes into reports and pull requests).
// draft: the test was taken from a file, no models were involved (draftModels).
export function renderCoverSummary(r: OrchestratorResult, { draft = false, notes = [] }: { draft?: boolean; notes?: string[] } = {}): string {
  const run = r.finalRun;
  const last = <T>(type: string): T | undefined => r.transcript.filter((e) => e.type === type).at(-1) as T | undefined;
  const out = [`# TestDuel: tests for \`${r.target}\``, ''];

  if (draft) out.push('> Draft mode: the test was taken from a file (one file per round); no model wrote or reviewed it. The test run, coverage and mutation results are real.', '');
  if (r.outcome === 'accepted') {
    const unnoticed = run?.mutation?.survivors.length ?? 0;
    if (!draft) out.push(`- Outcome: **accepted** (the tests pass, the reviewer approved${unnoticed > 0 ? ' and judged the remaining mutants harmless' : ''}, mutation testing ran)`);
    else if (unnoticed === 0) out.push('- Outcome: **passed** (the tests pass twice in a row, every mutant was noticed)');
    else out.push(`- Outcome: **passed, but ${unnoticed} mutant(s) went unnoticed** (in draft mode nobody judges whether they matter; see the list below)`);
  } else {
    out.push(draft
      ? '- Outcome: **not accepted**: the draft did not pass the checks'
      : `- Outcome: **escalated** (\`${last<{ reason: string }>('escalate')?.reason}\`): a human has to decide`);
  }
  const checks = failedChecks(r);
  const names = (list: string[]): string => list.map((c) => `\`${c}\``).join(', ');
  if (checks.result.length > 0) out.push(`- Checks that failed: ${names(checks.result)}`);
  if (checks.lastAttempt.length > 0) out.push(`- Checks that failed in the last attempt: ${names(checks.lastAttempt)}; the result shown here is from another round or run, and passes them`);
  if (!draft || r.rounds > 1) out.push(`- Rounds: ${r.rounds}`);
  out.push(`- New test file: \`${r.testPath}\`${r.finalTest === null ? ' (nothing usable was produced)' : ''}`);
  if (run) {
    out.push(`- Test run: ${run.tests?.total ?? '?'} test(s), ${run.tests?.failed ?? '?'} failed${run.flaky ? ', results differ between two runs (flaky)' : ''}`);
    if (run.repo_checks) out.push(`- Repository checks: ${describeChecks(run.repo_checks)}`);
    const c = run.coverage;
    if (c?.changed) out.push(`- Changed lines: tests run ${c.changed.covered} of ${c.changed.executable} executable line(s)${c.changed.uncovered.length > 0 ? `; not run: ${formatRanges(c.changed.uncovered)}` : ''}`);
    if (c) out.push(`- Target coverage${c.changed ? ' (whole file)' : ''}: lines ${c.target_line}%, branches ${c.target_branch}%, functions ${c.target_funcs}%`);
    const m = run.mutation;
    const scope = m?.mode === 'changed_lines' ? 'the changed lines' : 'the target';
    if (!m) out.push('- Mutation testing: not measured for this result');
    else if (m.score === null) out.push(`- Mutation testing of ${scope}: Stryker generated no mutants there, so it says nothing about the strength of these tests`);
    else out.push(`- Mutation testing of ${scope}: score ${m.score}% (killed ${m.killed}, survived ${m.survived}, no coverage ${m.no_coverage})${last<{ kept: boolean }>('final_measure')?.kept ? '; measured after the loop stopped, so the reviewer has not judged these mutants' : ''}`);
  }
  for (const note of notes) out.push(`- ${note}`);
  out.push('');

  if (r.suspectedDefects.length > 0) {
    out.push('## Suspected defects in the code', '');
    out.push('These tests follow the contract but fail on the current code. They were left out of the test file instead of being adapted to the behavior. Decide for each: fix the code, or correct the contract.', '');
    for (const d of r.suspectedDefects) {
      out.push(`### ${d.title}`, '');
      out.push(`- Test: \`${d.test_name}\``);
      out.push(`- Contract: ${d.contract}`);
      out.push(`- Observed: ${d.observed}`);
      out.push(d.run_failure ? `- Failure in the run: ${d.run_failure.split('\n')[0]}` : '- Failure in the run: not confirmed (no run of this test failed with that name)');
      out.push('', ...fence(d.test_code));
    }
  }

  if (run && !run.tests_pass && run.failures?.length) {
    out.push('## Failing tests', '');
    for (const f of run.failures.slice(0, 20)) out.push(`- \`${f.test}\`: ${f.message.split('\n')[0]}`);
    out.push('');
  }

  const repoProblems = run?.repo_checks ? [...describeProblems(run.repo_checks, 'types'), ...describeProblems(run.repo_checks, 'lint')] : [];
  if (repoProblems.length > 0) {
    out.push("## Problems found by the repository's own checks", '', ...repoProblems.map((p) => `- ${p}`), '');
  }

  const survivors = run?.mutation?.survivors ?? [];
  if (survivors.length > 0) {
    out.push('## Mutants no test noticed', '');
    for (const s of survivors.slice(0, 30)) out.push(`- \`${s.location}\` ${s.mutator} (${s.status})${s.replacement ? `, replaced with \`${s.replacement.replace(/\s+/g, ' ').slice(0, 160)}\`` : ''}`);
    if (survivors.length > 30) out.push(`- … and ${survivors.length - 30} more (see result.json)`);
    out.push('');
  }

  const review = last<LoggedReview>('review');
  if (review && !draft) {
    out.push('## Last review', '', `Verdict: ${review.verdict}. ${review.summary}`, '');
    for (const f of review.findings) out.push(`- ${f.id} (${f.severity}, ${f.rule}) at ${f.location}: ${f.issue}`);
    if (review.findings.length > 0) out.push('');
  }
  const earlier = draft ? [] : approvalNotes(r);
  if (earlier.length > 0) {
    out.push('## Reviewer notes that did not block', '', 'An earlier review approved the test with these notes. The writer was not asked to act on them.', '');
    for (const f of earlier) out.push(`- ${f.id} (${f.severity}, ${f.rule}) at ${f.location}: ${f.issue}`);
    out.push('');
  }
  return out.join('\n');
}
