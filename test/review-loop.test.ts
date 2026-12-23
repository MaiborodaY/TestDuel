// Спор или работа: когда цикл останавливается на замечаниях reviewer и что при этом получает человек.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderCoverSummary } from '../src/cover.ts';
import { runTarget } from '../src/orchestrator.ts';
import type { CallReviewerOptions, CallWriterOptions, Finding, ReviewerVerdict, Severity, WriterOutput } from '../src/types.ts';
import { projectCopy, stubWriter } from './helpers.ts';
import type { Draft } from './helpers.ts';

const source = '/** Fee for an amount: one percent, but never less than 1. */\nexport function fee(amount: number): number {\n  const value = amount / 100;\n  return value < 1 ? 1 : value;\n}\n';
const head = "import { it, expect } from 'vitest';\nimport { fee } from './fee';\n\n";
const weak = `${head}it('charges one percent', () => { expect(fee(500)).toBe(5); });\n`;          // 2 мутанта выживают
const wider = `${weak}it('charges one percent of a larger amount', () => { expect(fee(900)).toBe(9); });\n`;
const better = `${weak}it('charges at least one', () => { expect(fee(50)).toBe(1); });\n`;       // остаётся эквивалентный мутант
const failing = `${head}it('charges two percent', () => { expect(fee(500)).toBe(10); });\n`;
const file = (content: string): Draft => ({ path: 'src/fee.test.ts', content });

const finding = (id: string, severity: Severity = 'major'): Finding => ({ id, severity, rule: 'cases', location: 'src/fee.test.ts', issue: `issue ${id}`, evidence: [], suggestion: `fix ${id}` });

// Reviewer по сценарию: на каждое ревью без мутантов (fast) и на каждый разбор мутантов (triage) — следующий набор
// замечаний; пустой набор — approve. Последний набор повторяется; без сценария разбора мутанты не оспариваются.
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
const run = (deps: Deps, maxRounds?: number) => runTarget(deps, { projectDir: projectCopy({ 'src/fee.ts': source }), target: 'src/fee.ts', writerRules: '', reviewerRules: '', maxRounds });
const types = (res: Awaited<ReturnType<typeof run>>) => res.transcript.map((e) => e.type);
const reason = (res: Awaited<ReturnType<typeof run>>) => res.transcript.find((e) => e.type === 'escalate')?.reason;

describe('замечания reviewer к зелёному тесту', { concurrency: true }, () => {
  it('новые замечания после исправленных — работа: цикл идёт дальше, а не зовёт человека', async () => {
    const { callWriter } = stubWriter(file(weak), file(wider), file(better));
    // во втором ревью существенное замечание новое, а повторяется только мелкое
    const reviewer = scriptedReviewer({ fast: [[finding('A'), finding('N', 'minor')], [finding('B'), finding('N', 'minor')], []] });
    const res = await run({ callWriter, callReviewer: reviewer.callReviewer });

    assert.equal(res.outcome, 'accepted');
    assert.equal(res.rounds, 3);
    assert.equal(res.finalTest, better);
    assert.ok(!types(res).includes('escalate'));

    // каждое следующее ревью знает замечания предыдущего; разбор мутантов идёт без них
    assert.deepEqual(reviewer.fast().map((c) => c.previousFindings?.map((f) => f.id)), [[], ['A', 'N'], ['B', 'N']]);
    assert.deepEqual(reviewer.triage().map((c) => c.previousFindings), [[]]);
  });

  it('reviewer второй раз держит то же существенное замечание — тупик; перед остановкой измерены мутанты', async () => {
    const { callWriter } = stubWriter(file(weak));
    const reviewer = scriptedReviewer({ fast: [[finding('A')]] });
    const res = await run({ callWriter, callReviewer: reviewer.callReviewer });

    assert.equal(res.outcome, 'escalated');
    assert.equal(reason(res), 'subjective_deadlock_gates_green');
    assert.equal(res.rounds, 2);
    assert.equal(reviewer.fast().length, 2);

    // человеку отдан тот же тест, но уже с данными о мутантах
    assert.deepEqual(types(res).slice(-2), ['final_measure', 'escalate']);
    assert.deepEqual(res.transcript.at(-2), { type: 'final_measure', round: 1, tests_pass: true, mutation_score: 66.67, mutants: 6, survivors: 2, kept: true });
    assert.equal(res.finalTest, weak);
    assert.equal(res.finalRun?.stage, 'candidate_final');
    assert.deepEqual(res.finalRun?.mutation?.survivors.map((s) => s.replacement).sort(), ['false', 'value <= 1']);
    assert.ok(res.finalRun?.repo_checks, 'итоги проверок репозитория относятся к тому же тексту теста');

    const summary = renderCoverSummary(res);
    assert.match(summary, /- Outcome: \*\*escalated\*\* \(`subjective_deadlock_gates_green`\)/);
    assert.match(summary, /- Mutation testing of the target: score 66\.67% \(killed 4, survived 2, no coverage 0\); measured after the loop stopped, so the reviewer has not judged these mutants/);
    assert.match(summary, /## Mutants no test noticed\n\n- `src\/fee\.ts:4:10`/);
    assert.match(summary, /## Last review\n\nVerdict: request_changes\. review\n\n- A \(major, cases\)/);
  });

  it('раунды кончились на зелёном тесте: мутанты тоже измерены', async () => {
    const { callWriter } = stubWriter(file(weak), file(wider));
    const res = await run({ callWriter, callReviewer: scriptedReviewer({ fast: [[finding('A')], [finding('B')]] }).callReviewer }, 2);

    assert.equal(res.outcome, 'escalated');
    assert.equal(reason(res), 'max_rounds');
    assert.deepEqual(types(res).slice(-2), ['final_measure', 'escalate']);
    assert.equal(res.finalTest, wider);
    assert.equal(res.finalRun?.mutation?.survivors.length, 2);
  });

  it('раунд с упавшим тестом не стирает прошлые замечания и не считается спором', async () => {
    const { callWriter } = stubWriter(file(weak), file(failing), file(weak), file(better));
    // то же замечание возвращается после неудачной правки: это второй заход, а не второй отказ подряд
    const reviewer = scriptedReviewer({ fast: [[finding('A')], [finding('A')], []] });
    const res = await run({ callWriter, callReviewer: reviewer.callReviewer }, 5);

    assert.equal(res.outcome, 'accepted');
    assert.equal(res.rounds, 4);
    assert.deepEqual(reviewer.fast().map((c) => c.previousFindings?.map((f) => f.id)), [[], ['A'], ['A']]);
  });

  it('после одобрения следующее ревью получает одобренный вариант и судит только изменения', async () => {
    const { callWriter } = stubWriter(file(weak), file(better));
    const hole = finding('M1');
    const reviewer = scriptedReviewer({ fast: [[]], triage: [[hole], []] });
    const res = await run({ callWriter, callReviewer: reviewer.callReviewer });

    assert.equal(res.outcome, 'accepted');
    assert.equal(res.rounds, 2);
    assert.equal(res.finalTest, better);
    // первое ревью — всего теста; второе знает, что одобрено и ради чего тест меняли
    assert.deepEqual(reviewer.fast().map((c) => c.approved), [null, { test: weak, findings: [hole] }]);
    assert.deepEqual(reviewer.fast().map((c) => c.testCode), [weak, better]);
    // разбор мутантов идёт по самим мутантам
    assert.deepEqual(reviewer.triage().map((c) => c.approved), [null, null]);
  });

  it('остановка после правки по мутантам: последний зелёный вариант измерен и отдан, раз он не хуже', async () => {
    const { callWriter } = stubWriter(file(weak), file(better));
    // тест одобрен, мутант возвращён writer; правку reviewer не принял, а раунды кончились
    const reviewer = scriptedReviewer({ fast: [[], [finding('X')]], triage: [[finding('M1')]] });
    const res = await run({ callWriter, callReviewer: reviewer.callReviewer }, 2);

    assert.equal(res.outcome, 'escalated');
    assert.equal(reason(res), 'max_rounds');
    assert.deepEqual(res.transcript.at(-2), { type: 'final_measure', round: 2, tests_pass: true, mutation_score: 83.33, mutants: 6, survivors: 1, kept: true });
    assert.equal(res.finalTest, better);
    assert.deepEqual(res.finalRun?.mutation?.survivors.map((s) => s.replacement), ['value <= 1']);
    assert.match(renderCoverSummary(res), /score 83\.33% \(killed 5, survived 1, no coverage 0\); measured after the loop stopped/);
  });

  it('остановка после правки по мутантам: правка сделала тест слабее — отдан прежний измеренный вариант', async () => {
    const { callWriter } = stubWriter(file(better), file(weak));
    const reviewer = scriptedReviewer({ fast: [[], [finding('X')]], triage: [[finding('M1')]] });
    const res = await run({ callWriter, callReviewer: reviewer.callReviewer }, 2);

    assert.equal(res.outcome, 'escalated');
    assert.deepEqual(res.transcript.at(-2), { type: 'final_measure', round: 2, tests_pass: true, mutation_score: 66.67, mutants: 6, survivors: 2, kept: false });
    assert.equal(res.finalTest, better);
    assert.equal(res.finalRun?.mutation?.score, 83.33);
    // эти мутанты reviewer видел: оговорки об измерении после остановки нет
    assert.doesNotMatch(renderCoverSummary(res), /measured after the loop stopped/);
  });

  it('план и замечания к нему уходят в первый тест, а не пропадают', async () => {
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
