import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { describeSurvivor } from '../src/gates.ts';
import { draftModels } from '../src/cover.ts';
import { runTarget } from '../src/orchestrator.ts';
import type { CallReviewerOptions, Finding, ReviewerVerdict } from '../src/types.ts';
import { projectCopy, stubWriter } from './helpers.ts';

// `value <= 1` — эквивалентный мутант (при value === 1 результат тот же), `false` — настоящая дыра.
const source = '/** Fee for an amount: one percent, but never less than 1. */\nexport function fee(amount: number): number {\n  const value = amount / 100;\n  return value < 1 ? 1 : value;\n}\n';
const head = "import { it, expect } from 'vitest';\nimport { fee } from './fee';\n\n";
const weakest = `${head}it('returns a number', () => { expect(typeof fee(500)).toBe('number'); });\n`;
const weak = `${head}it('charges one percent', () => { expect(fee(500)).toBe(5); });\n`;
const better = `${weak}it('charges at least one', () => { expect(fee(50)).toBe(1); });\n`;
const file = (content: string) => ({ path: 'src/fee.test.ts', content });

// Reviewer-заглушка: дырой считает всё, кроме эквивалентного мутанта; довод writer'а либо убеждает его, либо нет.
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

const run = (callWriter: ReturnType<typeof stubWriter>['callWriter'], callReviewer: ReturnType<typeof mutantReviewer>['callReviewer']) => runTarget(
  { callWriter, callReviewer },
  { projectDir: projectCopy({ 'src/fee.ts': source }), target: 'src/fee.ts', writerRules: '', reviewerRules: '' },
);
const reason = (res: Awaited<ReturnType<typeof run>>) => res.transcript.filter((e) => e.type === 'escalate').at(-1)?.reason;
const survivorsPerCandidate = (res: Awaited<ReturnType<typeof run>>) => res.transcript.filter((e) => e.type === 'candidate_final').map((e) => e.survivors);

describe('выжившие мутанты в цикле', { concurrency: true }, () => {
  it('дыра возвращается writer, а эквивалентный мутант не мешает принять тест', async () => {
    const { callWriter, calls } = stubWriter(file(weak), file(better));
    const reviewer = mutantReviewer({ convincedByObjections: false });
    const res = await run(callWriter, reviewer.callReviewer);

    assert.equal(res.outcome, 'accepted');
    assert.equal(res.rounds, 2);
    assert.equal(res.finalTest, better);
    assert.deepEqual(survivorsPerCandidate(res), [2, 1]);

    // writer получил мутанта вместе с тем, на что заменили код
    const sent = calls[2].verdict?.findings ?? [];
    assert.equal(sent.length, 1);
    assert.equal(sent[0].evidence[0], 'survived_mutant: ConditionalExpression @ src/fee.ts:4:10 (Survived) -> `false`');

    // оставшийся мутант эквивалентен: reviewer его видел и тест одобрил
    assert.deepEqual(res.finalRun?.mutation?.survivors.map((s) => s.replacement), ['value <= 1']);
    assert.equal(reviewer.calls.filter((c) => c.runResult?.stage === 'candidate_final').length, 2);
  });

  it('несколько раундов, в каждом из которых мутантов становится меньше, — это работа, а не спор', async () => {
    const { callWriter } = stubWriter(file(weakest), file(weak), file(better));
    const res = await run(callWriter, mutantReviewer({ convincedByObjections: false }).callReviewer);

    assert.equal(res.outcome, 'accepted');
    assert.equal(res.rounds, 3);
    assert.deepEqual(survivorsPerCandidate(res), [5, 2, 1]); // arithmetic, true, false, <=, >= → false, <= → <=
    assert.equal(res.finalTest, better);
  });

  it('writer не убрал ни одного мутанта: эскалация вместо спора, отдаётся измеренный вариант', async () => {
    const { callWriter, calls } = stubWriter(file(weak));
    const res = await run(callWriter, mutantReviewer({ convincedByObjections: false }).callReviewer);

    assert.equal(res.outcome, 'escalated');
    assert.equal(reason(res), 'mutation_stalled');
    assert.deepEqual(survivorsPerCandidate(res), [2, 2]);
    assert.equal(calls.filter((c) => c.phase === 'code').length, 2); // одна попытка исправить, не больше
    assert.equal(res.finalTest, weak);
    assert.equal(res.finalRun?.mutation?.score, 66.67);
  });

  it('довод writer по отклонённому замечанию доходит до reviewer, и тот может согласиться', async () => {
    const rationale = 'Amounts below 100 are rejected before this function is called.';
    const { callWriter } = stubWriter(file(weak), { ...file(weak), replies: [{ finding_id: 'M1', stance: 'reject', rationale, action: 'none' }] });
    const reviewer = mutantReviewer({ convincedByObjections: true });
    const res = await run(callWriter, reviewer.callReviewer);

    assert.equal(res.outcome, 'accepted');
    assert.equal(res.rounds, 2);
    assert.deepEqual(reviewer.calls.at(-1)?.writerObjections, [{ issue: 'the minimum fee is not tested', rationale }]);
    assert.equal(res.finalRun?.mutation?.survived, 2); // тест не менялся: принят по доводу, а не по счёту
  });

  it('без моделей: черновики идут по раундам, пока есть следующий — мутанты возвращаются', async () => {
    const drafts = draftModels('src/fee.test.ts', [weak, better]);
    const res = await runTarget(drafts, { projectDir: projectCopy({ 'src/fee.ts': source }), target: 'src/fee.ts', writerRules: '', reviewerRules: '', maxRounds: 2 });

    assert.equal(res.outcome, 'accepted');
    assert.equal(res.rounds, 2);
    assert.deepEqual(survivorsPerCandidate(res), [2, 1]);
    assert.equal(res.finalTest, better);
  });
});
