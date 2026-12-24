// The result of a run as a page for a person: what it leads with, what it must not hide, and that no text from the
// run can break out of the page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { renderCoverSummary } from '../src/cover.ts';
import { renderCoverReport, renderIndexReport } from '../src/report-html.ts';
import type { OrchestratorResult } from '../src/orchestrator.ts';
import { fixtureDir, sampleProject } from './helpers.ts';

const root = path.dirname(sampleProject);
const finding = (id: string, severity: string, issue: string) => ({ id, severity, rule: 'cases', location: 'src/fee.test.ts', issue });
const fastRun = (round: number, total: number) => ({ type: 'run', round, stage: 'fast', tests_pass: true, flaky: false, tests: { total, failed: 0 }, gate_passed: true, blocking_failures: [] });
const measured = (round: number, survivors: number) => ({ type: 'candidate_final', round, mutation_score: 0, mutants: 6, survivors, gate_passed: true, blocking_failures: [], warnings: [] });
const review = (round: number, stage: string, verdict: string, summary: string, findings: ReturnType<typeof finding>[] = []) => ({ type: 'review', round, stage, verdict, summary, findings });

// Accepted in two rounds: the first review approved with a note, mutation testing found a hole, the writer closed it.
function accepted(over: Partial<OrchestratorResult> = {}): OrchestratorResult {
  return {
    target: 'src/fee.ts', outcome: 'accepted', rounds: 2, testPath: 'src/fee.test.ts', suspectedDefects: [],
    finalTest: "it('charges one percent', () => {\n  expect(fee(500)).toBe(5);\n});\n",
    finalRun: {
      target: 'src/fee.ts', stage: 'candidate_final', tests_pass: true, flaky: false, tests: { total: 12, failed: 0 },
      coverage: { target_line: 100, target_branch: 87.5, target_funcs: 100 },
      mutation: { mode: 'target', score: 83.33, killed: 5, timeout: 0, survived: 1, no_coverage: 0, survivors: [{ mutator: 'EqualityOperator', location: 'src/fee.ts:4:10', replacement: 'value <= 1', status: 'Survived' }] },
      raw: { vitest_runs: [0, 0], stryker_exit: 0 },
    },
    transcript: [
      { type: 'plan', test_intent: null },
      { type: 'plan_review', verdict: 'request_changes', summary: 'the minimum is not planned', findings: 1 },
      fastRun(0, 10),
      review(0, 'fast', 'approve', 'covers the contract', [finding('sign-at-zero', 'minor', 'no case with a sign')]),
      measured(0, 2),
      review(0, 'candidate_final', 'request_changes', 'one hole', [finding('M1', 'major', 'the minimum fee is not tested')]),
      { type: 'writer_reply', round: 1, replies: [{ id: 'M1', stance: 'accept' }] },
      fastRun(1, 12),
      review(1, 'fast', 'approve', 'the hole is closed'),
      measured(1, 1),
      review(1, 'candidate_final', 'approve', 'the last mutant is equivalent', [finding('E1', 'minor', 'equivalent mutant')]),
      { type: 'consensus', round: 1 },
    ],
    ...over,
  };
}

const tileOf = (html: string, label: string): string | undefined => new RegExp(`<div class="label">${label}</div><div class="value">([^<]*)</div><div class="sub">([^<]*)</div>`).exec(html)?.slice(1).join(' | ');

test('the report leads with the outcome and the numbers a person asks about', () => {
  const html = renderCoverReport(accepted(), {
    models: { writer: 'writer-model', reviewer: 'reviewer-model' }, generatedAt: '2026-12-24T02:05:31.000Z',
    baseline: { line: 41.02, branch: 30, changed: null },
  });

  assert.match(html, /<span class="chip good big">.*?Accepted<\/span> <span>The tests pass, the reviewer approved and judged the remaining mutants harmless, and mutation testing ran\.<\/span>/);
  assert.match(html, /<h1><code>src\/fee\.ts<\/code><\/h1>/);
  assert.ok(html.includes('writer <strong>writer-model</strong> · reviewer <strong>reviewer-model</strong>'));
  assert.ok(html.includes('2026-12-24 02:05 UTC'));
  // one plan, one plan review, two tests written, four reviews
  assert.equal(tileOf(html, 'Rounds'), '2 | 8 requests to the models');
  assert.equal(tileOf(html, 'Tests'), '12 | all pass');
  assert.equal(tileOf(html, 'Line coverage'), '100% | was 41.02% before');
  assert.equal(tileOf(html, 'Branch coverage'), '87.5% | was 30% before');
  assert.equal(tileOf(html, 'Mutants detected'), '5 of 6 | small breaks made in the code');
  assert.match(html, /aria-label="Mutants detected" aria-valuemin="0" aria-valuemax="100" aria-valuenow="83"><span style="width:83\.3%">/);

  // the course of the loop, round by round, in order
  const story = html.slice(html.indexOf('id="loop"'), html.indexOf('id="mutants"'));
  const order = ['<h3>Plan</h3>', 'Plan reviewed', '<h3>Round 1</h3>', 'Tests passed', 'Review: approved', '4 of 6 mutants detected, 2 not', 'Mutants: holes to close', '<h3>Round 2</h3>', 'Writer reworked the test', 'accepted 1 of 1 finding', '5 of 6 mutants detected, 1 not', 'Mutants judged harmless', '<h3>Result</h3>', 'Accepted'];
  let at = 0;
  for (const part of order) {
    const found = story.indexOf(part, at);
    assert.ok(found >= 0, `"${part}" is missing or out of order`);
    at = found + part.length;
  }

  // the undetected mutant and the test itself are on the page
  assert.match(html, /<td><code>src\/fee\.ts:4:10<\/code><\/td><td>EqualityOperator<\/td><td><code>value &lt;= 1<\/code><\/td>/);
  assert.ok(html.includes('Belongs at <code>src/fee.test.ts</code>; 3 lines.'));
  assert.ok(html.includes('expect(fee(500)).toBe(5);'));
});

test('the page is self-contained: no script, no network, both color modes', () => {
  const html = renderCoverReport(accepted());
  assert.doesNotMatch(html, /<script|<link|<img|<iframe|@import|url\(/i);
  assert.doesNotMatch(html, /(?:src|href)="(?:https?:)?\/\//i);
  assert.ok(html.includes('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">'));
  assert.match(html, /@media \(prefers-color-scheme:dark\)/);
  // without the facts that only the run knows, the tiles say what the number is of
  assert.equal(tileOf(html, 'Line coverage'), '100% | of the target file');
  assert.doesNotMatch(html, /writer <strong>/);
});

test('notes of an approving review reach the person, in the summary and in the report', () => {
  const summary = renderCoverSummary(accepted());
  assert.match(summary, /## Last review\n\nVerdict: approve\. the last mutant is equivalent\n\n- E1 \(minor, cases\) at src\/fee\.test\.ts: equivalent mutant\n/);
  assert.match(summary, /## Reviewer notes that did not block\n\nAn earlier review approved the test with these notes\. The writer was not asked to act on them\.\n\n- sign-at-zero \(minor, cases\) at src\/fee\.test\.ts: no case with a sign\n$/);
  // a finding that went back to the writer is not a note, and the last review is not listed twice
  assert.equal(summary.split('- M1 ').length, 1);
  assert.equal(summary.split('- E1 ').length, 2);

  const html = renderCoverReport(accepted());
  const reviewed = html.slice(html.indexOf('id="review"'), html.indexOf('id="test"'));
  assert.match(reviewed, /<strong>Last review: approved\.<\/strong> the last mutant is equivalent/);
  assert.match(reviewed, /<h3>Notes that did not block<\/h3>.*?<span class="id">sign-at-zero<\/span> no case with a sign/);
  assert.doesNotMatch(reviewed, /M1/);
  assert.match(html, /2 reviewer notes<\/span> <a href="#review">that did not block the test<\/a>/);

  // a note that the last review repeats is shown once, with that review
  const repeated = accepted();
  repeated.transcript = repeated.transcript.map((e) => (e.type === 'review' && e.summary === 'the last mutant is equivalent' ? { ...e, findings: [finding('sign-at-zero', 'minor', 'no case with a sign')] } : e));
  assert.doesNotMatch(renderCoverSummary(repeated), /Reviewer notes that did not block/);
  assert.doesNotMatch(renderCoverReport(repeated), /Notes that did not block/);

  // in draft mode nobody reviewed anything
  assert.doesNotMatch(renderCoverSummary(accepted(), { draft: true }), /Reviewer notes|Last review/);
});

test('text from the run cannot break out of the page', () => {
  const evil = '</code></pre><script>alert(1)</script><img src=x onerror="alert(2)">&amp;\'"';
  const hostile = accepted({
    target: `src/${evil}.ts`, testPath: `src/${evil}.test.ts`, finalTest: `// ${evil}\n`,
    suspectedDefects: [{ title: evil, test_name: evil, contract: evil, observed: evil, test_code: evil, run_failure: evil }],
  });
  hostile.finalRun!.mutation!.survivors = [{ mutator: evil, location: evil, replacement: evil, status: 'Survived' }];
  hostile.finalRun!.tests_pass = false;
  hostile.finalRun!.failures = [{ test: evil, message: evil }];
  hostile.transcript = [
    { type: 'plan_review', verdict: 'request_changes', summary: evil, findings: 1 },
    { type: 'run', round: 0, tests_pass: false, tests: { total: 1, failed: 1 }, failures: [{ test: evil, message: evil }], gate_passed: false, blocking_failures: [evil] },
    { type: 'rejected_paths', round: 0, paths: [evil] },
    { type: 'suspected_defect', round: 0, title: evil, confirmed_by_run: false },
    review(0, 'fast', 'approve', evil, [{ id: evil, severity: evil, rule: evil, location: evil, issue: evil }]),
    review(0, 'candidate_final', 'request_changes', evil, [{ id: `${evil}2`, severity: 'major', rule: evil, location: evil, issue: evil }]),
    { type: 'escalate', round: 1, reason: evil, open_findings: [evil] },
  ];
  hostile.outcome = 'escalated';

  for (const html of [
    renderCoverReport(hostile, { notes: [evil], models: { writer: evil, reviewer: evil }, generatedAt: evil }),
    renderCoverReport(hostile, { draft: true, notes: [evil] }),
    renderIndexReport(evil, [
      { file: evil, status: 'not_accepted', blockers: [], result: hostile, href: `${evil}/report.html` },
      { file: evil, status: 'blocked', blockers: [evil], result: null, href: null },
    ], { notes: [evil] }),
  ]) {
    assert.doesNotMatch(html, /<script|<img|onerror="/i);
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    // every tag on the page is one the report itself writes
    const tags = new Set([...html.matchAll(/<\/?([a-z][a-z0-9]*)/gi)].map((m) => m[1].toLowerCase()));
    const allowed = ['html', 'head', 'meta', 'title', 'style', 'body', 'main', 'header', 'footer', 'section', 'div', 'span', 'p', 'h1', 'h2', 'h3', 'a', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'pre', 'code', 'details', 'summary', 'strong'];
    assert.deepEqual([...tags].filter((t) => !allowed.includes(t)), []);
  }
});

test('a run that stopped says why and what is open', () => {
  const stopped = accepted({ outcome: 'escalated', rounds: 4 });
  stopped.transcript = [
    fastRun(3, 21),
    review(3, 'fast', 'approve', 'fine'),
    measured(3, 2),
    review(3, 'candidate_final', 'request_changes', 'a hole', [finding('trailing-point', 'major', 'a trailing point is not tested')]),
    { type: 'escalate', round: 4, reason: 'max_rounds', open_findings: ['trailing-point'] },
  ];
  const html = renderCoverReport(stopped);
  assert.match(html, /<span class="chip warn big">.*?Needs a human decision<\/span> <span>The loop ran out of rounds before the test was accepted\. The last version of the test and its numbers are below\.<\/span>/);
  assert.match(html, /Stopped for a human<\/span> <span class="text">The loop ran out of rounds before the test was accepted\. Open: trailing-point\.<\/span>/);
  assert.match(html, /1 open finding<\/span> <a href="#review">from the last review<\/a>/);
  assert.match(html, /<span class="chip warn small">.*?1 mutant<\/span> <a href="#mutants">no test noticed<\/a>: the loop stopped before they were closed/);
  // the variant kept was measured only after the stop: the reviewer never saw its mutants
  const late = renderCoverReport({ ...stopped, transcript: [...stopped.transcript.slice(0, -1), { type: 'final_measure', round: 4, tests_pass: true, mutation_score: 83.33, mutants: 6, survivors: 1, kept: true }, stopped.transcript.at(-1)!] });
  assert.match(late, /no test noticed<\/a>: measured after the loop stopped, so the reviewer has not judged them/);
  assert.match(late, /Measured after the stop<\/span> <span class="text">5 of 6 mutants detected<\/span>/);
  assert.match(html, /<h2>The last version of the test<\/h2>/);

  // each way of stopping has its own sentence; an unknown one is shown as it is
  const because = (reason: string): string => renderCoverReport({ ...stopped, transcript: [{ type: 'escalate', round: 2, reason, open_findings: [] }] });
  assert.match(because('subjective_deadlock_gates_green'), /The writer argued against a finding and the reviewer raised it again: the models disagree\./);
  assert.match(because('mutation_stalled'), /The writer changed the test, but no fewer mutants went unnoticed\./);
  assert.match(because('mutation_unavailable'), /The tests pass, but mutation testing produced no report\./);
  assert.match(because('something_new'), /The loop stopped \(something_new\)\./);
});

test('the checks listed are those of the result; what failed only in the last attempt is said separately', () => {
  const failedFinal = { type: 'candidate_final', round: 0, mutation_score: null, mutants: null, survivors: 0, gate_passed: false, blocking_failures: ['tests_pass', 'mutation_measured'], warnings: [] };
  const failedRun = { type: 'run', round: 3, stage: 'fast', tests_pass: false, flaky: false, tests: { total: 12, failed: 1 }, gate_passed: false, blocking_failures: ['tests_pass'] };
  const stop = { type: 'escalate', round: 4, reason: 'max_rounds', open_findings: [] };
  const stopped = (transcript: OrchestratorResult['transcript']) => accepted({ outcome: 'escalated', rounds: 4, transcript });

  // an early candidate failed its final checks, later rounds were green: nothing fails in what is returned or in the last attempt
  const recovered = stopped([fastRun(0, 12), failedFinal, fastRun(1, 12), fastRun(2, 12), fastRun(3, 12), stop]);
  assert.doesNotMatch(renderCoverSummary(recovered), /Checks that failed/);
  const page = renderCoverReport(recovered);
  assert.doesNotMatch(page, /Checks failed<\/span>|Last attempt failed/);
  // the failure is still in the course of the loop, in its own round
  assert.match(page, /<h3>Round 1<\/h3>.*?Final checks failed<\/span> <span class="text">tests_pass, mutation_measured: sent back to the writer<\/span>.*?<h3>Round 2<\/h3>/s);

  // the last attempt failed, and an earlier green variant is what is returned: the numbers and the checks are that variant's
  const older = stopped([fastRun(0, 12), measured(0, 1), failedRun, stop]);
  const summary = renderCoverSummary(older);
  assert.doesNotMatch(summary, /- Checks that failed: /);
  assert.match(summary, /- Checks that failed in the last attempt: `tests_pass`; the result shown here is from another round or run, and passes them\n- Rounds: 4\n/);
  assert.match(summary, /- Test run: 12 test\(s\), 0 failed/);
  assert.match(renderCoverReport(older), /Last attempt failed<\/span> tests_pass: the result shown here is from another round or run, and passes them/);

  // what is returned fails itself
  const red = stopped([failedRun, stop]);
  red.finalRun = { ...red.finalRun!, stage: 'fast', tests_pass: false, mutation: null, tests: { total: 12, failed: 1 }, failures: [{ test: 'charges one percent', message: 'expected 5 to be 6' }] };
  assert.match(renderCoverSummary(red), /- Checks that failed: `tests_pass`\n- Rounds: 4\n/);
  assert.doesNotMatch(renderCoverSummary(red), /in the last attempt/);
  assert.match(renderCoverReport(red), /Checks failed<\/span> tests_pass<\/li>/);

  // an accepted result has nothing to list, whatever happened on the way
  assert.doesNotMatch(renderCoverSummary(accepted({ transcript: [failedRun, ...accepted().transcript] })), /Checks that failed/);
});

test('a verdict that did not follow from its own findings is shown as corrected', () => {
  const run = accepted();
  run.transcript = run.transcript.map((e) => (e.type === 'review' && e.summary === 'covers the contract' ? { ...e, corrected: true } : e));
  const html = renderCoverReport(run);
  assert.match(html, /Review: approved<\/span> <span class="text">covers the contract \(The reviewer asked for changes, but every finding is minor: counted as an approval\.\)<\/span>/);
  assert.equal(html.split('counted as an approval').length, 2); // only the corrected review says so

  const stricter = accepted({ outcome: 'escalated', transcript: [fastRun(0, 12), { ...review(0, 'fast', 'request_changes', 'fine', [finding('A', 'major', 'a hole')]), corrected: true }, { type: 'escalate', round: 1, reason: 'max_rounds', open_findings: ['A'] }] });
  assert.match(renderCoverReport(stricter), /Review: changes requested<\/span> <span class="text">fine \(The reviewer approved, but with a blocker or major finding: counted as a request for changes\.\)<\/span>/);
});

test('draft mode shows no model steps, and a run with nothing usable still makes a page', () => {
  const draft = renderCoverReport(accepted(), { draft: true });
  assert.match(draft, /<span class="chip warn big">.*?Passed, mutants left<\/span>/);
  assert.match(draft, /Draft mode: the test was taken from a file; no model wrote or reviewed it\./);
  assert.equal(tileOf(draft, 'Rounds'), '2 | one draft per round');
  assert.doesNotMatch(draft, /Review: |Writer reworked|Plan reviewed|id="review"|judged harmless/);
  assert.match(draft, /Undetected mutants sent back<\/span> <span class="text">the next draft is taken<\/span>/);
  assert.match(draft, /<span class="chip warn small">.*?1 mutant<\/span> <a href="#mutants">no test noticed<\/a>: in draft mode nobody judges whether they matter/);
  assert.match(renderCoverReport(accepted()), /<span class="chip info small">.*?1 mutant<\/span> <a href="#mutants">no test noticed<\/a>: the reviewer judged them harmless/);

  const empty = renderCoverReport(accepted({ outcome: 'escalated', rounds: 1, finalTest: null, finalRun: null, transcript: [{ type: 'escalate', round: 1, reason: 'max_rounds', open_findings: [] }] }));
  assert.match(empty, /No test<\/span> nothing usable was produced/);
  assert.equal(tileOf(empty, 'Tests'), undefined);
  assert.doesNotMatch(empty, /id="test"|id="mutants"/);
});

test('several files: one row per file with its result and a link to its report', () => {
  const stopped = accepted({ target: 'src/b.ts', outcome: 'escalated', transcript: [{ type: 'escalate', round: 4, reason: 'max_rounds', open_findings: [] }] });
  const changed = accepted({ target: 'src/a.ts' });
  changed.finalRun!.coverage!.changed = { covered: 3, executable: 3, uncovered: [] };
  const html = renderIndexReport('sample, changes against main', [
    { file: 'src/a.ts', status: 'accepted', blockers: [], result: changed, href: 'files/01-a/report.html', before: { covered: 0, executable: 3 } },
    { file: 'src/b.ts', status: 'not_accepted', blockers: [], result: stopped, href: 'files/02-b/report.html' },
    { file: 'src/c.ts', status: 'blocked', blockers: ['no draft for this file\nsecond line'], result: null, href: null },
  ], { generatedAt: '2026-12-24T02:05:31.000Z' });

  assert.match(html, /<h1>sample, changes against main<\/h1>/);
  assert.match(html, /<span class="chip warn big">.*?Some files need a look<\/span> <span>3 files in this run\.<\/span>/);
  assert.match(html, /1 accepted<\/span> <span class="chip warn">.*?1 need a human<\/span> <span class="chip mute">.*?1 not started<\/span>/);
  assert.match(html, /<td><code>src\/a\.ts<\/code><\/td><td><span class="chip good small">.*?Accepted<\/span><\/td><td class="num">2<\/td><td class="num">12<\/td><td class="num">0 of 3 → 3 of 3<\/td><td class="num">5 of 6<\/td><td><a href="files\/01-a\/report\.html">report<\/a><\/td>/);
  assert.match(html, /<code>src\/b\.ts<\/code><\/td><td><span class="chip warn small">.*?Needs a human<\/span><span class="where">The loop ran out of rounds before the test was accepted\.<\/span>/);
  assert.match(html, /<code>src\/c\.ts<\/code><\/td><td><span class="chip mute small">.*?Not started<\/span><span class="where">no draft for this file<\/span><\/td><td class="num"><\/td>/);

  assert.match(renderIndexReport('x', [{ file: 'src/a.ts', status: 'accepted', blockers: [], result: changed, href: null }]), /<span class="chip good big">.*?All files done<\/span>/);
});

test('npm run report rebuilds the page from a saved result, and says what is wrong when it cannot', () => {
  const report = (dir: string) => spawnSync(path.join(root, 'node_modules/.bin/tsx'), ['run-report.ts', dir], { cwd: root, encoding: 'utf8' });
  const meta = { draft: false, notes: ['a caveat'], generatedAt: '2026-12-24T02:05:31.000Z', models: { writer: 'writer-model', reviewer: 'reviewer-model' }, baseline: { line: 41.02, branch: null, changed: null } };

  const saved = fixtureDir({ 'result.json': JSON.stringify({ ...accepted(), meta }) });
  const res = report(saved);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.ok(res.stdout.includes(`Report: ${path.join(saved, 'report.html')}`));
  assert.equal(fs.readFileSync(path.join(saved, 'report.html'), 'utf8'), renderCoverReport(accepted(), meta));

  // a result written before the report existed has no meta: draft mode is told from the record
  const old = accepted();
  old.transcript = [fastRun(0, 12), review(0, 'fast', 'approve', 'Draft mode: no model reviewed this test.'), measured(0, 1), { type: 'consensus', round: 0 }];
  const oldDir = fixtureDir({ 'result.json': JSON.stringify(old) });
  assert.equal(report(oldDir).status, 0);
  assert.match(fs.readFileSync(path.join(oldDir, 'report.html'), 'utf8'), /Draft mode: the test was taken from a file/);

  const nothing = report(fixtureDir({ 'context.md': 'a dry run leaves no result' }));
  assert.equal(nothing.status, 1);
  assert.match(nothing.stderr, /Cannot build the report: no result\.json in /);
  const broken = report(fixtureDir({ 'result.json': '{"outcome":"accepted"}' }));
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /is not the result of a TestDuel run/);
  assert.equal(report(path.join(saved, 'missing')).status, 2);
});
