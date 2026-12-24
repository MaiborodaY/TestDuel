import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { describeSurvivor } from '../src/gates.ts';
import { draftLimits, draftModels } from '../src/cover.ts';
import { runTarget } from '../src/orchestrator.ts';
import type { CallReviewerOptions, Finding, ReviewerVerdict } from '../src/types.ts';
import { projectCopy, stubWriter } from './helpers.ts';

// `value <= 1` — an equivalent mutant (same result when value === 1), `false` — a real hole.
const source = '/** Fee for an amount: one percent, but never less than 1. */\nexport function fee(amount: number): number {\n  const value = amount / 100;\n  return value < 1 ? 1 : value;\n}\n';
const head = "import { it, expect } from 'vitest';\nimport { fee } from './fee';\n\n";
const weakest = `${head}it('returns a number', () => { expect(typeof fee(500)).toBe('number'); });\n`;
const weak = `${head}it('charges one percent', () => { expect(fee(500)).toBe(5); });\n`;
const better = `${weak}it('charges at least one', () => { expect(fee(50)).toBe(1); });\n`;
const file = (content: string) => ({ path: 'src/fee.test.ts', content });

// Reviewer stub: everything but the equivalent mutant is a hole; the writer's argument either convinces it or not.
function mutantReviewer({ convincedByObjections }: { convincedByObjections: boolean }) {
  const calls: CallReviewerOptions[] = [];
  const callReviewer = async (o: CallReviewerOptions): Promise<ReviewerVerdict> => {
    calls.push(o);
    const convinced = convincedByObjections && (o.writerObjections?.length ?? 0) > 0;
    const holes = convinced ? [] : (o.runResult?.mutation?.survivors ?? []).filter((s) => s.replacement !== 'value <= 1');
    const findings: Finding[] = holes.map((s, i) => ({
      id: `M${i + 1}`, severity: 'major', rule: 'mutation', location: s.location,
      issue: 'the minimum fee is not tested', evidence: [describeSurvivor(s)], suggestion: 'add a case below 100',
    }));
    return { phase: o.phase, verdict: findings.length > 0 ? 'request_changes' : 'approve', summary: 'triage', findings };
  };
  return { callReviewer, calls };
}

const run = (callWriter: ReturnType<typeof stubWriter>['callWriter'], callReviewer: ReturnType<typeof mutantReviewer>['callReviewer'], limits: { maxRounds?: number; maxMutantRounds?: number } = {}) => runTarget(
  { callWriter, callReviewer },
  { projectDir: projectCopy({ 'src/fee.ts': source }), target: 'src/fee.ts', writerRules: '', reviewerRules: '', ...limits },
);
const reason = (res: Awaited<ReturnType<typeof run>>) => res.transcript.filter((e) => e.type === 'escalate').at(-1)?.reason;
const survivorsPerCandidate = (res: Awaited<ReturnType<typeof run>>) => res.transcript.filter((e) => e.type === 'candidate_final').map((e) => e.survivors);

describe('surviving mutants in the loop', { concurrency: true }, () => {
  it('a hole goes back to writer, and an equivalent mutant does not prevent accepting the test', async () => {
    const { callWriter, calls } = stubWriter(file(weak), file(better));
    const reviewer = mutantReviewer({ convincedByObjections: false });
    const res = await run(callWriter, reviewer.callReviewer);

    assert.equal(res.outcome, 'accepted');
    assert.equal(res.rounds, 2);
    assert.equal(res.finalTest, better);
    assert.deepEqual(survivorsPerCandidate(res), [2, 1]);

    // writer got the mutant together with what the code was replaced with
    const sent = calls[2].verdict?.findings ?? [];
    assert.equal(sent.length, 1);
    assert.equal(sent[0].evidence[0], 'survived_mutant: ConditionalExpression @ src/fee.ts:4:10 (Survived) -> `false`');

    // the remaining mutant is equivalent: reviewer saw it and approved the test
    assert.deepEqual(res.finalRun?.mutation?.survivors.map((s) => s.replacement), ['value <= 1']);
    assert.equal(reviewer.calls.filter((c) => c.runResult?.stage === 'candidate_final').length, 2);
  });

  it('several rounds, each with fewer mutants, are work, not a dispute', async () => {
    const { callWriter } = stubWriter(file(weakest), file(weak), file(better));
    const res = await run(callWriter, mutantReviewer({ convincedByObjections: false }).callReviewer);

    assert.equal(res.outcome, 'accepted');
    assert.equal(res.rounds, 3);
    assert.deepEqual(survivorsPerCandidate(res), [5, 2, 1]); // arithmetic, true, false, <=, >= → false, <= → <=
    assert.equal(res.finalTest, better);
  });

  it('approval on the last round leaves two more rounds for the mutants', async () => {
    const { callWriter } = stubWriter(file(weakest), file(weak), file(better));
    const res = await run(callWriter, mutantReviewer({ convincedByObjections: false }).callReviewer, { maxRounds: 1 });

    assert.equal(res.outcome, 'accepted');
    assert.equal(res.rounds, 3); // the only allowed round, then two for the mutants
    assert.deepEqual(survivorsPerCandidate(res), [5, 2, 1]);
    assert.equal(res.finalTest, better);
  });

  it('the extra mutant rounds are limited too: then a human decides, with the best measured variant', async () => {
    const { callWriter, calls } = stubWriter(file(weakest), file(weak), file(better));
    const res = await run(callWriter, mutantReviewer({ convincedByObjections: false }).callReviewer, { maxRounds: 1, maxMutantRounds: 1 });

    assert.equal(res.outcome, 'escalated');
    assert.equal(reason(res), 'max_rounds');
    assert.equal(res.rounds, 2);
    assert.deepEqual(survivorsPerCandidate(res), [5, 2]); // fewer each time: it is the limit that stops the loop, not a stall
    assert.equal(calls.filter((c) => c.phase === 'code').length, 2); // the first test and one fix; the third draft is never asked for
    assert.equal(res.finalTest, weak);
  });

  it('with no rounds past the limit allowed, approval on the last round ends the loop', async () => {
    const { callWriter, calls } = stubWriter(file(weakest), file(better));
    const res = await run(callWriter, mutantReviewer({ convincedByObjections: false }).callReviewer, { maxRounds: 1, maxMutantRounds: 0 });

    assert.equal(res.outcome, 'escalated');
    assert.equal(reason(res), 'max_rounds');
    assert.equal(res.rounds, 1);
    assert.equal(calls.filter((c) => c.phase === 'code').length, 1);
  });

  it('writer removed no mutant: escalation instead of a dispute, the measured variant is returned', async () => {
    const { callWriter, calls } = stubWriter(file(weak));
    const res = await run(callWriter, mutantReviewer({ convincedByObjections: false }).callReviewer);

    assert.equal(res.outcome, 'escalated');
    assert.equal(reason(res), 'mutation_stalled');
    assert.deepEqual(survivorsPerCandidate(res), [2, 2]);
    assert.equal(calls.filter((c) => c.phase === 'code').length, 2); // one attempt to fix, no more
    assert.equal(res.finalTest, weak);
    assert.equal(res.finalRun?.mutation?.score, 66.67);
  });

  it('the argument the writer gave for a rejected finding reaches reviewer, which may agree', async () => {
    const rationale = 'Amounts below 100 are rejected before this function is called.';
    const { callWriter } = stubWriter(file(weak), { ...file(weak), replies: [{ finding_id: 'M1', stance: 'reject', rationale, action: 'none' }] });
    const reviewer = mutantReviewer({ convincedByObjections: true });
    const res = await run(callWriter, reviewer.callReviewer);

    assert.equal(res.outcome, 'accepted');
    assert.equal(res.rounds, 2);
    assert.deepEqual(reviewer.calls.at(-1)?.writerObjections, [{ issue: 'the minimum fee is not tested', rationale }]);
    assert.equal(res.finalRun?.mutation?.survived, 2); // test unchanged: accepted on the argument, not on the count
  });

  it('without models: drafts go round by round, mutants are sent back while a next one exists', async () => {
    const drafts = draftModels('src/fee.test.ts', [weak, better]);
    const res = await runTarget(drafts, { projectDir: projectCopy({ 'src/fee.ts': source }), target: 'src/fee.ts', writerRules: '', reviewerRules: '', ...draftLimits([weak, better]) });

    assert.equal(res.outcome, 'accepted');
    assert.equal(res.rounds, 2);
    assert.deepEqual(survivorsPerCandidate(res), [2, 1]);
    assert.equal(res.finalTest, better);
  });

  it('without models: each draft is run once, also when the first leaves mutants and the second fails', async () => {
    const failing = `${head}it('charges two percent', () => { expect(fee(500)).toBe(10); });\n`;
    assert.deepEqual(draftLimits([weak, failing]), { maxRounds: 2, maxMutantRounds: 0 });
    const res = await runTarget(draftModels('src/fee.test.ts', [weak, failing]), { projectDir: projectCopy({ 'src/fee.ts': source }), target: 'src/fee.ts', writerRules: '', reviewerRules: '', ...draftLimits([weak, failing]) });

    // the first draft counts as approved, and rounds past the limit would run the failing draft again and again
    assert.equal(res.outcome, 'escalated');
    assert.equal(res.rounds, 2);
    assert.deepEqual(res.transcript.filter((e) => e.type === 'run').map((e) => e.tests_pass), [true, false]);
    assert.equal(res.finalTest, weak);
  });
});
