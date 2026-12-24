// Dispute or work: when the loop stops on reviewer findings and what the human gets then.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderCoverSummary } from '../src/cover.ts';
import { runTarget } from '../src/orchestrator.ts';
import type { CallReviewerOptions, CallWriterOptions, Finding, ReviewerVerdict, Severity, WriterOutput } from '../src/types.ts';
import { projectCopy, stubWriter } from './helpers.ts';
import type { Draft } from './helpers.ts';

const source = '/** Fee for an amount: one percent, but never less than 1. */\nexport function fee(amount: number): number {\n  const value = amount / 100;\n  return value < 1 ? 1 : value;\n}\n';
const head = "import { it, expect } from 'vitest';\nimport { fee } from './fee';\n\n";
const weak = `${head}it('charges one percent', () => { expect(fee(500)).toBe(5); });\n`;          // 2 mutants survive
const wider = `${weak}it('charges one percent of a larger amount', () => { expect(fee(900)).toBe(9); });\n`;
const better = `${weak}it('charges at least one', () => { expect(fee(50)).toBe(1); });\n`;       // an equivalent mutant remains
const failing = `${head}it('charges two percent', () => { expect(fee(500)).toBe(10); });\n`;
const file = (content: string): Draft => ({ path: 'src/fee.test.ts', content });

const finding = (id: string, severity: Severity = 'major'): Finding => ({ id, severity, rule: 'cases', location: 'src/fee.test.ts', issue: `issue ${id}`, evidence: [], suggestion: `fix ${id}` });

// Scripted reviewer: each review without mutants (fast) and each mutant triage (triage) takes the next set
// of findings; an empty set means approve. The last set repeats; with no triage script mutants are not disputed.
function scriptedReviewer({ fast, triage = [] }: { fast: Finding[][]; triage?: Finding[][] }) {
  const calls: CallReviewerOptions[] = [];
  const measured = (c: CallReviewerOptions): boolean => Boolean(c.runResult?.mutation);
  const callReviewer = async (o: CallReviewerOptions): Promise<ReviewerVerdict> => {
    calls.push(o);
    if (o.phase === 'plan_review') return { phase: o.phase, verdict: 'approve', summary: 'ok', findings: [] };
    const script = measured(o) ? triage : fast;
    const n = calls.filter((c) => c.phase === 'code_review' && measured(c) === measured(o)).length;
    const findings = script[Math.min(n, script.length) - 1] ?? [];
    return { phase: o.phase, verdict: findings.length > 0 ? 'request_changes' : 'approve', summary: 'review', findings };
  };
  return {
    callReviewer, calls,
    fast: () => calls.filter((c) => c.phase === 'code_review' && !measured(c)),
    triage: () => calls.filter((c) => c.phase === 'code_review' && measured(c)),
  };
}

type Deps = { callWriter: (o: CallWriterOptions) => Promise<WriterOutput>; callReviewer: (o: CallReviewerOptions) => Promise<ReviewerVerdict> };
const run = (deps: Deps, maxRounds?: number, maxMutantRounds?: number) => runTarget(deps, { projectDir: projectCopy({ 'src/fee.ts': source }), target: 'src/fee.ts', writerRules: '', reviewerRules: '', maxRounds, maxMutantRounds });
const types = (res: Awaited<ReturnType<typeof run>>) => res.transcript.map((e) => e.type);
const reason = (res: Awaited<ReturnType<typeof run>>) => res.transcript.find((e) => e.type === 'escalate')?.reason;

describe('reviewer findings on a green test', { concurrency: true }, () => {
  it('new findings after fixed ones are work: the loop goes on instead of calling a human', async () => {
    const { callWriter } = stubWriter(file(weak), file(wider), file(better));
    // in the second review the major finding is new, only the minor one repeats
    const reviewer = scriptedReviewer({ fast: [[finding('A'), finding('N', 'minor')], [finding('B'), finding('N', 'minor')], []] });
    const res = await run({ callWriter, callReviewer: reviewer.callReviewer });

    assert.equal(res.outcome, 'accepted');
    assert.equal(res.rounds, 3);
    assert.equal(res.finalTest, better);
    assert.ok(!types(res).includes('escalate'));

    // each next review knows the previous findings; mutant triage runs without them
    assert.deepEqual(reviewer.fast().map((c) => c.previousFindings?.map((f) => f.id)), [[], ['A', 'N'], ['B', 'N']]);
    assert.deepEqual(reviewer.triage().map((c) => c.previousFindings), [[]]);
    // and the variant those findings were about, to see what the writer changed since
    assert.deepEqual(reviewer.fast().map((c) => c.previousTest), [null, weak, wider]);
    assert.deepEqual(reviewer.triage().map((c) => c.previousTest), [null]);
  });

  it('reviewer holds the same major finding a second time: deadlock; mutants are measured before stopping', async () => {
    const { callWriter } = stubWriter(file(weak));
    const reviewer = scriptedReviewer({ fast: [[finding('A')]] });
    const res = await run({ callWriter, callReviewer: reviewer.callReviewer });

    assert.equal(res.outcome, 'escalated');
    assert.equal(reason(res), 'subjective_deadlock_gates_green');
    assert.equal(res.rounds, 2);
    assert.equal(reviewer.fast().length, 2);

    // the human gets the same test, now with mutant data
    assert.deepEqual(types(res).slice(-2), ['final_measure', 'escalate']);
    assert.deepEqual(res.transcript.at(-2), { type: 'final_measure', round: 1, tests_pass: true, mutation_score: 66.67, mutants: 6, survivors: 2, kept: true });
    assert.equal(res.finalTest, weak);
    assert.equal(res.finalRun?.stage, 'candidate_final');
    assert.deepEqual(res.finalRun?.mutation?.survivors.map((s) => s.replacement).sort(), ['false', 'value <= 1']);
    assert.ok(res.finalRun?.repo_checks, 'the repository check results belong to the same test text');

    const summary = renderCoverSummary(res);
    assert.match(summary, /- Outcome: \*\*escalated\*\* \(`subjective_deadlock_gates_green`\)/);
    assert.match(summary, /- Mutation testing of the target: score 66\.67% \(killed 4, survived 2, no coverage 0\); measured after the loop stopped, so the reviewer has not judged these mutants/);
    assert.match(summary, /## Mutants no test noticed\n\n- `src\/fee\.ts:4:10`/);
    assert.match(summary, /## Last review\n\nVerdict: request_changes\. review\n\n- A \(major, cases\)/);
  });

  it('rounds ran out on a green test: mutants are measured too', async () => {
    const { callWriter } = stubWriter(file(weak), file(wider));
    const res = await run({ callWriter, callReviewer: scriptedReviewer({ fast: [[finding('A')], [finding('B')]] }).callReviewer }, 2);

    assert.equal(res.outcome, 'escalated');
    assert.equal(reason(res), 'max_rounds');
    assert.deepEqual(types(res).slice(-2), ['final_measure', 'escalate']);
    assert.equal(res.finalTest, wider);
    assert.equal(res.finalRun?.mutation?.survivors.length, 2);
  });

  it('approval on the last round: the writer still gets a round for the mutants found after it', async () => {
    const { callWriter } = stubWriter(file(weak), file(wider), file(better));
    // two rounds allowed: a finding, then approval; mutation is measured only now and shows a hole
    const reviewer = scriptedReviewer({ fast: [[finding('A')], []], triage: [[finding('M1')], []] });
    const res = await run({ callWriter, callReviewer: reviewer.callReviewer }, 2);

    assert.equal(res.outcome, 'accepted');
    assert.equal(res.rounds, 3); // one round past the limit
    assert.equal(res.finalTest, better);
    assert.ok(!types(res).includes('escalate'));
    assert.deepEqual(res.transcript.filter((e) => e.type === 'candidate_final').map((e) => e.survivors), [2, 1]);
  });

  it('a fix for the mutants that fails its own run still gets a round past the limit', async () => {
    const { callWriter } = stubWriter(file(weak), file(failing), file(better));
    // approved on the only allowed round; the first fix for the mutant does not pass, the second does
    const reviewer = scriptedReviewer({ fast: [[]], triage: [[finding('M1')], []] });
    const res = await run({ callWriter, callReviewer: reviewer.callReviewer }, 1);

    assert.equal(res.outcome, 'accepted');
    assert.equal(res.rounds, 3); // two rounds past the limit
    assert.equal(res.finalTest, better);
    assert.deepEqual(res.transcript.filter((e) => e.type === 'run').map((e) => e.tests_pass), [true, false, true]);
  });

  it('the rounds past the limit are counted whatever they are spent on', async () => {
    const { callWriter, calls } = stubWriter(file(weak), file(better));
    // approved on the only allowed round; the reviewer does not accept the fix for the mutant, and one extra round is all there is
    const reviewer = scriptedReviewer({ fast: [[], [finding('X')]], triage: [[finding('M1')]] });
    const res = await run({ callWriter, callReviewer: reviewer.callReviewer }, 1, 1);

    assert.equal(res.outcome, 'escalated');
    assert.equal(reason(res), 'max_rounds');
    assert.equal(res.rounds, 2);
    assert.equal(calls.filter((c) => c.phase === 'code').length, 2); // the first test and the fix; no third request
    assert.deepEqual(res.transcript.find((e) => e.type === 'escalate')?.open_findings, ['X']);
    assert.equal(res.finalTest, better);
  });

  it('a round with a failing test does not erase previous findings and does not count as a dispute', async () => {
    const { callWriter } = stubWriter(file(weak), file(failing), file(weak), file(better));
    // the same finding returns after a failed fix: a second attempt, not a second refusal in a row
    const reviewer = scriptedReviewer({ fast: [[finding('A')], [finding('A')], []] });
    const res = await run({ callWriter, callReviewer: reviewer.callReviewer }, 5);

    assert.equal(res.outcome, 'accepted');
    assert.equal(res.rounds, 4);
    assert.deepEqual(reviewer.fast().map((c) => c.previousFindings?.map((f) => f.id)), [[], ['A'], ['A']]);
    // the variant shown with them is the one the review looked at, not the one that failed in between
    assert.deepEqual(reviewer.fast().map((c) => c.previousTest), [null, weak, weak]);
  });

  it('after approval the next review gets the approved variant and judges only the changes', async () => {
    const { callWriter } = stubWriter(file(weak), file(better));
    const hole = finding('M1');
    const reviewer = scriptedReviewer({ fast: [[]], triage: [[hole], []] });
    const res = await run({ callWriter, callReviewer: reviewer.callReviewer });

    assert.equal(res.outcome, 'accepted');
    assert.equal(res.rounds, 2);
    assert.equal(res.finalTest, better);
    // the first review covers the whole test; the second knows what was approved and why the test changed
    assert.deepEqual(reviewer.fast().map((c) => c.approved), [null, { test: weak, findings: [hole] }]);
    assert.deepEqual(reviewer.fast().map((c) => c.testCode), [weak, better]);
    // mutant triage goes by the mutants themselves
    assert.deepEqual(reviewer.triage().map((c) => c.approved), [null, null]);
  });

  it('stop after a mutant fix: the last green variant is measured and returned, as it is no worse', async () => {
    const { callWriter } = stubWriter(file(weak), file(better));
    // test approved, mutant sent back to writer; reviewer did not accept the fix and rounds ran out
    const reviewer = scriptedReviewer({ fast: [[], [finding('X')]], triage: [[finding('M1')]] });
    const res = await run({ callWriter, callReviewer: reviewer.callReviewer }, 2, 0); // no rounds past the limit: this is about what is returned on a stop

    assert.equal(res.outcome, 'escalated');
    assert.equal(reason(res), 'max_rounds');
    assert.deepEqual(res.transcript.at(-2), { type: 'final_measure', round: 2, tests_pass: true, mutation_score: 83.33, mutants: 6, survivors: 1, kept: true });
    assert.equal(res.finalTest, better);
    assert.deepEqual(res.finalRun?.mutation?.survivors.map((s) => s.replacement), ['value <= 1']);
    assert.match(renderCoverSummary(res), /score 83\.33% \(killed 5, survived 1, no coverage 0\); measured after the loop stopped/);
  });

  it('stop after a mutant fix: the fix made the test weaker, so the earlier measured variant is returned', async () => {
    const { callWriter } = stubWriter(file(better), file(weak));
    const reviewer = scriptedReviewer({ fast: [[], [finding('X')]], triage: [[finding('M1')]] });
    const res = await run({ callWriter, callReviewer: reviewer.callReviewer }, 2, 0); // no rounds past the limit: this is about what is returned on a stop

    assert.equal(res.outcome, 'escalated');
    assert.deepEqual(res.transcript.at(-2), { type: 'final_measure', round: 2, tests_pass: true, mutation_score: 66.67, mutants: 6, survivors: 2, kept: false });
    assert.equal(res.finalTest, better);
    assert.equal(res.finalRun?.mutation?.score, 83.33);
    // the reviewer saw these mutants: no caveat about measuring after the stop
    assert.doesNotMatch(renderCoverSummary(res), /measured after the loop stopped/);
  });

  it('the plan and the findings on it go into the first test instead of being lost', async () => {
    const intent = { behavior: 'fee is one percent, at least 1', cases: ['500 -> 5'], assertions: ['toBe(5)'] };
    const stub = stubWriter(file(better));
    const callWriter = async (o: CallWriterOptions): Promise<WriterOutput> => {
      const out = await stub.callWriter(o);
      return o.phase === 'plan' ? { ...out, test_intent: intent } : out;
    };
    const planFinding = finding('P1');
    const callReviewer = async (o: CallReviewerOptions): Promise<ReviewerVerdict> => (o.phase === 'plan_review'
      ? { phase: o.phase, verdict: 'request_changes', summary: 'plan', findings: [planFinding] }
      : { phase: o.phase, verdict: 'approve', summary: 'ok', findings: [] });
    const res = await run({ callWriter, callReviewer });

    assert.equal(res.outcome, 'accepted');
    const [planCall, firstCode] = stub.calls;
    assert.equal(planCall.phase, 'plan');
    assert.equal(planCall.plan, undefined);
    assert.deepEqual(firstCode.plan, intent);
    assert.deepEqual(firstCode.planFindings, [planFinding]);
  });
});
