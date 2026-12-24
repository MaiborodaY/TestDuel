// Branch mode: a test is written for the lines changed relative to the base branch, and accepted on those same lines.
import { describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildContext, changeFor, renderContext } from '../src/context.ts';
import { analyzeGaps } from '../src/gaps.ts';
import { renderCoverSummary } from '../src/cover.ts';
import { evaluateGates } from '../src/gates.ts';
import { runTarget } from '../src/orchestrator.ts';
import { planChanges, renderChangeSummary } from '../src/pr.ts';
import { userPrompt as reviewerPrompt } from '../src/reviewer-claude.ts';
import { runSandbox } from '../src/sandbox.ts';
import type { ChangedFileGap, GapReport } from '../src/gaps.ts';
import type { ChangeOutcome } from '../src/pr.ts';
import type { LineRange } from '../src/git.ts';
import type { RunResult } from '../src/types.ts';
import { gitProject, projectCopy, recordingReviewer, sampleProject, stubWriter } from './helpers.ts';

// The branch adds a function to the long-standing math.ts (26 lines, with its own tests): lines 27-30.
const math = fs.readFileSync(path.join(sampleProject, 'src/math.ts'), 'utf8');
const withIsEven = `${math}\nexport function isEven(n: number): boolean {\n  return n % 2 === 0;\n}\n`;
const focus: LineRange[] = [[27, 30]];
const head = "import { it, expect } from 'vitest';\nimport { isEven } from './math';\n\n";
const weak = `${head}it('recognises an even number', () => {\n  expect(isEven(4)).toBe(true);\n});\n`;
const strong = `${weak}\nit('rejects an odd number', () => {\n  expect(isEven(3)).toBe(false);\n});\n`;
const extra = (content: string) => ({ path: 'src/math.extra.test.ts', content });
const lineOf = (s: { location: string }): number => Number(s.location.split(':')[1]);

describe('run on changed lines', { concurrency: true }, () => {
  it('mutations and coverage are counted on changed lines only', () => {
    const projectDir = projectCopy({ 'src/math.ts': withIsEven });
    const options = { projectDir, targetFile: 'src/math.ts', testFile: extra(weak), flakyRuns: 1, relatedTests: ['src/math.test.ts'] };
    const scoped = runSandbox({ ...options, focus });
    const whole = runSandbox(options);

    // v8 counts every line of the function (28-30) as executable; the empty line 27 is not
    assert.deepEqual(scoped.coverage?.changed, { executable: 3, covered: 3, uncovered: [] });
    assert.equal(whole.coverage?.changed, undefined);

    // the weak test cannot tell `n % 2 === 0` from `true`; old surviving mutants of clamp are out of scope
    assert.equal(scoped.mutation?.mode, 'changed_lines');
    assert.deepEqual(scoped.mutation?.survivors.map((s) => [lineOf(s), s.replacement]), [[29, 'true']]);
    assert.ok(whole.mutation!.survivors.some((s) => lineOf(s) < 27), 'over the whole file the old clamp mutants show up too');
    assert.ok(scoped.mutation!.killed + scoped.mutation!.survived < whole.mutation!.killed + whole.mutation!.survived);
  });

  it('an uncovered changed line is visible before and after the new test', () => {
    const projectDir = projectCopy({ 'src/math.ts': withIsEven });
    const untouched = "import { it, expect } from 'vitest';\nimport { sum } from './math';\n\nit('adds', () => {\n  expect(sum([1, 2])).toBe(3);\n});\n";
    const run = runSandbox({ projectDir, targetFile: 'src/math.ts', testFile: extra(untouched), flakyRuns: 1, focus });
    // the function declaration runs when the module loads, the body never does
    assert.deepEqual(run.coverage?.changed, { executable: 3, covered: 1, uncovered: [[29, 30]] });
    // and the mutants there are "code was not executed", not "executed, but the tests did not detect it"
    assert.deepEqual(run.mutation?.survivors.map((s) => s.status), Array(5).fill('NoCoverage'));
    assert.deepEqual({ survived: run.mutation?.survived, no_coverage: run.mutation?.no_coverage, score: run.mutation?.score }, { survived: 0, no_coverage: 5, score: 0 });
  });

  it('the loop accepts a test on changed lines without requiring the old gaps of the file to be closed', async () => {
    const projectDir = projectCopy({ 'src/math.ts': withIsEven });
    const context = buildContext(projectDir, 'src/math.ts', { uncovered: [[29, 29]], untested_functions: ['isEven'], survivors: [] }, focus);
    assert.equal(context.testPath, 'src/math.extra.test.ts'); // math.test.ts already exists and is not overwritten

    const { callWriter } = stubWriter(extra(strong));
    const reviewer = recordingReviewer();
    const res = await runTarget({ callWriter, callReviewer: reviewer.callReviewer }, { projectDir, target: 'src/math.ts', context, writerRules: '', reviewerRules: '' });

    assert.equal(res.outcome, 'accepted');
    assert.equal(res.finalRun?.mutation?.mode, 'changed_lines');
    assert.deepEqual(res.finalRun?.mutation?.survivors, []);
    assert.deepEqual(res.finalRun?.coverage?.changed, { executable: 3, covered: 3, uncovered: [] });
    // the reviewer saw what was measured for the change and did not have to sort through clamp mutants
    assert.deepEqual(reviewer.calls.find((c) => c.phase === 'code_review')?.runResult?.coverage?.changed, { executable: 3, covered: 3, uncovered: [] });
    assert.equal(reviewer.calls.filter((c) => c.runResult?.stage === 'candidate_final').length, 0);
  });
});

test('the gap report does not pass off unexecuted code as a weak check', () => {
  // the branch has one new function that nobody calls: in this case Stryker runs all tests on every mutant
  const dir = gitProject();
  fs.writeFileSync(path.join(dir, 'src/math.ts'), withIsEven);
  const report = analyzeGaps({ projectDir: dir, base: 'HEAD' });

  assert.deepEqual(report.mutation?.survivors, []);
  assert.deepEqual(report.mutation?.files, [{ file: 'src/math.ts', killed: 0, survived: 0, no_coverage: 5, ignored: 0, score: 0 }]);
  assert.deepEqual(planChanges(report).targets, [{ file: 'src/math.ts', kind: 'logic', executable: 3, missed: 2, survivors: 0 }]);
});

test('a change with nothing to mutate counts as checked, not as "not measured"', () => {
  const dir = gitProject();
  fs.writeFileSync(path.join(dir, 'src/math.ts'), `${math}\nexport const LIMIT = 10;\n`); // runs when the tests load the module
  const report = analyzeGaps({ projectDir: dir, base: 'HEAD' });

  assert.deepEqual(report.mutation?.files, [{ file: 'src/math.ts', killed: 0, survived: 0, no_coverage: 0, ignored: 0, score: null }]);
  assert.deepEqual(planChanges(report), {
    targets: [], skipped: [{ file: 'src/math.ts', reason: 'existing tests run every changed line, and there is nothing to mutate in them' }],
  });
});

test('the models see the scope: which lines changed, with numbers, and that the gaps are in them', () => {
  const projectDir = projectCopy({ 'src/math.ts': withIsEven, 'src/fresh.ts': 'export function one(): number {\n  return 1;\n}\n' });
  const gap = { uncovered: [[29, 29]] as LineRange[], untested_functions: ['isEven'], survivors: [] };

  const text = renderContext(buildContext(projectDir, 'src/math.ts', gap, focus));
  assert.match(text, /### Scope of this run: the change under review\n\nThis run is about the lines of `src\/math\.ts` that changed in this branch: 27-30\. Write tests for the behavior these lines implement or alter\./);
  assert.ok(text.includes('  28 | export function isEven(n: number): boolean {\n  29 |   return n % 2 === 0;\n  30 | }'), text);
  assert.ok(!text.includes(' | export function clamp'), 'unchanged code does not get into the excerpt');
  assert.match(text, /### Known gaps in the changed lines \(measured by the runner/);
  assert.match(text, /At acceptance, mutation testing runs on the changed lines only\./);

  // an entirely new file: the excerpt would repeat the source
  const fresh = renderContext(buildContext(projectDir, 'src/fresh.ts', null, [[1, 3]]));
  assert.match(fresh, /`src\/fresh\.ts` is new in this branch, so the scope is the whole file\./);
  assert.doesNotMatch(fresh, / {3}1 \| /);

  // regular mode: there is no scope
  const plain = renderContext(buildContext(projectDir, 'src/math.ts', gap));
  assert.doesNotMatch(plain, /Scope of this run|in the changed lines/);
  assert.match(plain, /### Known gaps \(measured by the runner/);
});

// A gaps report with --base, only what the planner needs.
const changedFile = (file: string, o: Partial<ChangedFileGap> = {}): ChangedFileGap => ({
  file, kind: 'logic', measured: true, changed: [[1, 10]], executable: 4, covered: 4, uncovered: [], untested_functions: [], ...o,
});
const reportWith = (source: ChangedFileGap[], mutation: Partial<NonNullable<GapReport['mutation']>> | null = {}): GapReport => ({
  repo: { name: 'shop', path: '/repo', git: { commit: 'abc1234', branch: 'feature/fees', dirty: false } },
  base: { ref: 'origin/main', merge_base: 'def5678' },
  changed: { source, tests: ['src/old.test.ts'], other: 2 },
  mutation: mutation && { status: 'ok', files: [], survivors: [], ...mutation },
} as unknown as GapReport);
const mutated = (file: string, killed: number, survived = 0) => ({ file, killed, survived, no_coverage: 0, ignored: 0, score: 100 });
const survivor = (file: string, line: number) => ({ file, line, mutator: 'ConditionalExpression', replacement: 'true' });

test('files with unchecked changed lines go into work; the rest get a stated reason', () => {
  const report = reportWith([
    changedFile('src/weak.ts'),                                                    // lines are executed, but a mutant survived
    changedFile('src/untested.ts', { covered: 1, uncovered: [[4, 6]] }),           // three lines without tests
    changedFile('src/half.ts', { covered: 3, uncovered: [[9, 9]], kind: 'io' }),
    changedFile('src/done.ts'),
    changedFile('src/consts.ts'),
    changedFile('src/unknown.ts'),
    changedFile('src/types.ts', { executable: 0, covered: 0 }),
    changedFile('src/excluded.ts', { measured: false, executable: 0, covered: 0 }),
    changedFile('src/Button.tsx', { kind: 'ui', covered: 0, uncovered: [[1, 10]] }),
    changedFile('src/useCart.ts', { kind: 'hook', covered: 0, uncovered: [[1, 10]] }),
  ], {
    files: [mutated('src/weak.ts', 3, 1), mutated('src/done.ts', 5), mutated('src/consts.ts', 0), mutated('src/half.ts', 2)],
    survivors: [survivor('src/weak.ts', 3), survivor('src/done.ts', 50)], // line 50 did not change in the branch
  });

  const plan = planChanges(report);
  // first what the tests never reach at all
  assert.deepEqual(plan.targets, [
    { file: 'src/untested.ts', kind: 'logic', executable: 4, missed: 3, survivors: 0 },
    { file: 'src/half.ts', kind: 'io', executable: 4, missed: 1, survivors: 0 },
    { file: 'src/weak.ts', kind: 'logic', executable: 4, missed: 0, survivors: 1 },
  ]);
  assert.deepEqual(Object.fromEntries(plan.skipped.map((s) => [s.file, s.reason])), {
    'src/done.ts': 'already tested: existing tests run every changed line and notice every mutant in them',
    'src/consts.ts': 'existing tests run every changed line, and there is nothing to mutate in them',
    'src/unknown.ts': 'existing tests run every changed line (mutants in them were not measured)',
    'src/types.ts': 'no executable lines changed',
    'src/excluded.ts': "not in the coverage data (excluded by the project's coverage settings, or it has no executable code)",
    'src/Button.tsx': 'React component: `react-dom` is not installed, so a test has nothing to render it with',
    'src/useCart.ts': 'React hook: testing it needs a DOM environment and @testing-library/react, which this repository does not have',
  });

  // there is something to render with, so components go into work; hooks wait for a DOM environment and Testing Library
  const rendered = planChanges(report, { ui: 'static', maxFiles: 10 });
  assert.deepEqual(rendered.targets.map((t) => t.file), ['src/Button.tsx', 'src/untested.ts', 'src/half.ts', 'src/weak.ts']);
  assert.match(rendered.skipped.find((s) => s.file === 'src/useCart.ts')?.reason ?? '', /^React hook: testing it needs a DOM environment/);
  assert.deepEqual(planChanges(report, { ui: 'dom', maxFiles: 10 }).targets.map((t) => t.file), ['src/Button.tsx', 'src/useCart.ts', 'src/untested.ts', 'src/half.ts', 'src/weak.ts']);

  // mutation testing did not reach some files: the reason is stated
  const partial = planChanges({ ...report, mutation: { ...report.mutation!, omitted_files: 2 } });
  assert.equal(partial.skipped.find((s) => s.file === 'src/unknown.ts')?.reason, 'existing tests run every changed line (mutants in them were not measured: the analysis mutates a limited number of files per run)');

  // limit: the excess is not dropped silently
  const limited = planChanges(report, { maxFiles: 1 });
  assert.deepEqual(limited.targets.map((t) => t.file), ['src/untested.ts']);
  assert.deepEqual(limited.skipped.filter((s) => /limit/.test(s.reason)).map((s) => s.file), ['src/half.ts', 'src/weak.ts']);
  assert.equal(limited.skipped.find((s) => s.file === 'src/weak.ts')?.reason, 'over the limit of 1 file(s) per run (--max-files)');
  // and it is marked as needing tests, unlike the files left out because they need none or cannot be taken
  assert.deepEqual(limited.skipped.filter((s) => s.needsTests).map((s) => s.file), ['src/half.ts', 'src/weak.ts']);
  assert.deepEqual(plan.skipped.filter((s) => s.needsTests), []);

  // the file is named explicitly: only it is taken, even if it is a component
  assert.deepEqual(planChanges(report, { only: 'src/Button.tsx' }), {
    targets: [{ file: 'src/Button.tsx', kind: 'ui', executable: 4, missed: 4, survivors: 0 }], skipped: [],
  });
  assert.deepEqual(planChanges(report, { only: 'src/not-changed.ts' }), { targets: [], skipped: [] });
  assert.throws(() => planChanges({ ...report, changed: null }), /built without --base/);
});

test('in branch mode the gaps of a file are only in changed lines', () => {
  const report = reportWith([changedFile('src/a.ts', { changed: [[3, 5], [9, 9]], covered: 2, uncovered: [[4, 5]], untested_functions: ['added'] })], {
    survivors: [survivor('src/a.ts', 9), survivor('src/a.ts', 7), survivor('src/b.ts', 2)], // line 7 did not change
  });
  assert.deepEqual(changeFor(report, 'src/a.ts'), {
    focus: [[3, 5], [9, 9]],
    gap: { uncovered: [[4, 5]], untested_functions: ['added'], survivors: [{ line: 9, mutator: 'ConditionalExpression', replacement: 'true' }] },
  });
  assert.equal(changeFor(report, 'src/b.ts'), null);
});

const run = (o: Partial<RunResult>): RunResult => ({ target: 'src/a.ts', stage: 'candidate_final', tests_pass: true, flaky: false, coverage: null, mutation: null, raw: { vitest_runs: [0], stryker_exit: 0 }, ...o });
const noMutants = { mode: 'changed_lines', score: null, killed: 0, timeout: 0, survived: 0, no_coverage: 0, survivors: [] };

test('nothing to mutate in the changed lines is not a low score', () => {
  const gate = evaluateGates({ runResult: run({ mutation: noMutants }) });
  assert.equal(gate.passed, true);
  assert.deepEqual(gate.warnings, []);
  assert.equal(gate.checks.find((c) => c.name === 'mutation_score')?.detail, 'no mutants in the checked scope');

  // and the file summary says so plainly instead of "100%"
  const summary = renderCoverSummary({ target: 'src/a.ts', outcome: 'accepted', rounds: 1, testPath: 'src/a.test.ts', suspectedDefects: [], finalTest: '', finalRun: run({ mutation: noMutants }), transcript: [] });
  assert.match(summary, /- Mutation testing of the changed lines: Stryker generated no mutants there, so it says nothing about the strength of these tests/);

  // while a real low score is still flagged
  assert.deepEqual(evaluateGates({ runResult: run({ mutation: { ...noMutants, score: 50, killed: 1, survived: 1 } }) }).warnings, ['mutation_score']);
});

test('the reviewer knows what was measured on changed lines rather than the whole file', () => {
  const coverage = { target_line: 40, target_branch: 50, target_funcs: 60, changed: { executable: 6, covered: 4, uncovered: [[12, 13]] as LineRange[] } };
  const prompt = reviewerPrompt({ phase: 'code_review', target: 'src/a.ts', targetSource: '', testCode: '', runResult: run({ coverage, mutation: { ...noMutants, killed: 3, score: 100 } }) });
  assert.match(prompt, /changed lines \(the scope of this review\): executable 6, executed by tests 4; lines not executed: 12-13/);
  assert.match(prompt, /mutation \(changed lines only\): killed 3, survived 0/);

  const whole = reviewerPrompt({ phase: 'code_review', target: 'src/a.ts', targetSource: '', testCode: '', runResult: run({ coverage: { ...coverage, changed: undefined }, mutation: { ...noMutants, mode: 'target_file', killed: 3, score: 100 } }) });
  assert.doesNotMatch(whole, /changed lines/);
});

test('overall branch summary: what happened to each file and what was left', () => {
  const report = reportWith([changedFile('src/fee.ts'), changedFile('src/ids.ts'), changedFile('src/Button.tsx', { kind: 'ui', covered: 0 })]);
  const plan = {
    targets: [{ file: 'src/fee.ts', kind: 'logic' as const, executable: 4, missed: 3, survivors: 0 }, { file: 'src/ids.ts', kind: 'logic' as const, executable: 2, missed: 2, survivors: 0 }],
    skipped: [{ file: 'src/Button.tsx', reason: 'React component: `react-dom` is not installed, so a test has nothing to render it with' }],
  };
  const done = { covered: 4, executable: 4, uncovered: [] };
  const outcomes: ChangeOutcome[] = [
    {
      target: plan.targets[0], status: 'accepted', blockers: [], testPath: 'src/fee.test.ts', dir: 'files/01-src-fee',
      result: { suspectedDefects: [{}], transcript: [], finalRun: run({ coverage: { target_line: 100, target_branch: 100, target_funcs: 100, changed: done }, mutation: { ...noMutants, killed: 5, timeout: 1, score: 100 } }) } as unknown as ChangeOutcome['result'],
    },
    { target: plan.targets[1], status: 'blocked', blockers: ['Cannot find module ./ids\n  at line 2'], testPath: 'src/ids.test.ts', result: null, dir: 'files/02-src-ids' },
  ];

  const text = renderChangeSummary(report, plan, outcomes);
  assert.match(text, /^# TestDuel: tests for the changes in `feature\/fees`\n/);
  assert.match(text, /- Repository: `shop` at `abc1234`, compared with `origin\/main` \(merge base `def5678`\)/);
  assert.match(text, /- Changed: 3 source file\(s\), 1 test file\(s\), 2 other/);
  assert.match(text, /- Result: 1 accepted, 0 need a human, 1 not started/);
  assert.ok(text.includes('| `src/fee.ts` | accepted, 1 suspected defect(s) | 1 of 4 → 4 of 4 | 6 of 6 | `src/fee.test.ts` | [files/01-src-fee](files/01-src-fee/) |'), text);
  assert.ok(text.includes('- `src/ids.ts`: Cannot find module ./ids\n'), text);
  assert.ok(text.includes('- `src/Button.tsx`: React component: `react-dom` is not installed, so a test has nothing to render it with'), text);
  assert.match(text, /## Tests changed in this branch\n\n- `src\/old\.test\.ts`/);
  assert.match(text, /Nothing was written to the repository\. The tests that passed are in `tests\/`/);

  // a file whose loop broke off on an error is not "not started": requests to the models may have been made
  const broken = renderChangeSummary(report, plan, [outcomes[0], { ...outcomes[1], status: 'failed', blockers: ['No usable verdict from the reviewer\n  at line 2'] }]);
  assert.match(broken, /- Result: 1 accepted, 0 need a human, 0 not started, 1 failed during the run\n/);
  assert.ok(broken.includes('| `src/ids.ts` | failed during the run | 0 of 2 |'), broken);
  assert.match(broken, /## Failed during the run\n\nThe loop broke off on an error; requests to the models may have been made before it\.\n\n- `src\/ids\.ts`: No usable verdict from the reviewer\n/);
  assert.doesNotMatch(broken, /## Not started/);
  assert.doesNotMatch(text, /failed during the run/i);

  // dry run: only the plan, no promises
  const dry = renderChangeSummary(report, plan, outcomes.map((o) => ({ ...o, status: 'planned' as const, result: null })), { dryRun: true });
  assert.match(dry, /> Dry run: no model was called and no test was written\./);
  assert.ok(dry.includes('| `src/fee.ts` | planned | 1 of 4 |'), dry);
  assert.doesNotMatch(dry, /Taking the tests|- Result:/);
});
