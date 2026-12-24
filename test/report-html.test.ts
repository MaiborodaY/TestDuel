// The result of a run as a page for a person: what it leads with, what it must not hide, and that no text from the
// run can break out of the page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { renderCoverSummary } from '../src/cover.ts';
import { renderCoverReport, renderIndexReport, reportHref } from '../src/report-html.ts';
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
      mutation: { mode: 'target_file', score: 83.33, killed: 4, timeout: 1, survived: 0, no_coverage: 1, survivors: [{ mutator: 'EqualityOperator', location: 'src/fee.ts:4:10', replacement: 'value <= 1', status: 'NoCoverage' }] },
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
  assert.match(html, /<td><code>src\/fee\.ts:4:10<\/code><\/td><td>EqualityOperator <span class="where">no test runs this code<\/span><\/td><td><code>value &lt;= 1<\/code><\/td>/);
  // with nothing left undetected the verdict does not speak of remaining mutants
  const clean = accepted();
  clean.finalRun!.mutation = { ...clean.finalRun!.mutation!, killed: 5, no_coverage: 0, survivors: [] };
  assert.match(renderCoverReport(clean), /Accepted<\/span> <span>The tests pass, the reviewer approved, and mutation testing ran\.<\/span>/);
  assert.equal(tileOf(renderCoverReport(clean), 'Mutants detected'), '6 of 6 | small breaks made in the code');
  assert.doesNotMatch(renderCoverReport(clean), /id="mutants"/);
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
  assert.match(summary, /## Reviewer notes that did not block\n\nAn earlier review approved the test with these notes, so that review did not send them back to the writer\.\n\n- sign-at-zero \(minor, cases\) at src\/fee\.test\.ts: no case with a sign\n$/);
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

  // an id alone does not make two notes the same: reviews that were not shown each other's findings number their own
  const sameId = accepted();
  sameId.transcript = sameId.transcript.map((e) => (e.type === 'review' && e.summary === 'the last mutant is equivalent' ? { ...e, findings: [finding('sign-at-zero', 'minor', 'equivalent mutant')] } : e));
  assert.match(renderCoverSummary(sameId), /## Reviewer notes that did not block\n\n[^\n]*\n\n- sign-at-zero \(minor, cases\) at src\/fee\.test\.ts: no case with a sign\n$/);
  assert.match(renderCoverReport(sameId), /2 reviewer notes<\/span>/);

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
  hostile.finalRun!.repo_checks = { format: 'skipped', types: { status: 'failed', problems: [{ line: 1, column: 1, code: evil, message: evil }] }, lint: { status: 'skipped', reason: evil, problems: [] } };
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

  // a result read back from a file is not held to its types: numbers may be strings
  const numbers = JSON.parse(JSON.stringify(hostile)) as OrchestratorResult;
  Object.assign(numbers, { rounds: evil });
  Object.assign(numbers.finalRun!.tests!, { total: evil, failed: 0 });
  Object.assign(numbers.finalRun!.mutation!, { killed: evil });

  const pages = [
    renderCoverReport(hostile, { notes: [evil], models: { writer: evil, reviewer: evil }, generatedAt: evil }),
    renderCoverReport(hostile, { draft: true, notes: [evil] }),
    renderCoverReport(numbers),
    renderIndexReport(evil, [
      { file: evil, status: 'not_accepted', blockers: [], result: hostile, href: `${evil}/report.html` },
      { file: evil, status: 'not_accepted', blockers: [], result: numbers, href: null },
      { file: evil, status: 'blocked', blockers: [evil], result: null, href: null },
      { file: evil, status: 'failed', blockers: [evil], result: null, href: null },
    ], { notes: [evil] }, [{ file: evil, reason: evil, needsTests: true }]),
  ];
  // the repository's own messages are on the page of the file, as text
  assert.ok(pages[0].includes('<p class="checks">Repository checks: types FAILED (1); lint not checked (&lt;/code&gt;'));
  assert.match(pages[0], /<section class="card" id="checks">.*?<li>type_error at 1:1 &lt;\/code&gt;/s);
  for (const html of pages) {
    assert.doesNotMatch(html, /<script|<img|onerror="/i);
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(html.includes('&amp;amp;&#39;&quot;')); // `&` is escaped too: text that already looks escaped is shown as it was written
    assert.doesNotMatch(html, /&amp;'|&amp;"/);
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
  assert.match(html, /<span class="chip warn big">.*?Needs a human decision<\/span> <span>The loop ran out of rounds before the test was accepted\. The test kept from this run and its numbers are below\.<\/span>/);
  assert.match(html, /Stopped for a human<\/span> <span class="text">The loop ran out of rounds before the test was accepted\. Open: trailing-point\.<\/span>/);
  assert.match(html, /1 open finding<\/span> <a href="#review">from the last review<\/a>/);
  assert.match(html, /<span class="chip warn small">.*?1 mutant<\/span> <a href="#mutants">no test noticed<\/a>: the loop stopped before they were closed/);
  // the variant kept was measured only after the stop: the reviewer never saw its mutants
  const late = renderCoverReport({ ...stopped, transcript: [...stopped.transcript.slice(0, -1), { type: 'final_measure', round: 4, tests_pass: true, mutation_score: 83.33, mutants: 6, survivors: 1, kept: true }, stopped.transcript.at(-1)!] });
  assert.match(late, /no test noticed<\/a>: measured after the loop stopped, so the reviewer has not judged them/);
  assert.match(late, /Measured after the stop<\/span> <span class="text">5 of 6 mutants detected<\/span>/);
  assert.match(html, /<h2>The test kept from this run<\/h2>/);
  // a measurement after the stop that did worse than an earlier variant says which one is shown
  const worse = renderCoverReport({ ...stopped, transcript: [...stopped.transcript.slice(0, -1), { type: 'final_measure', round: 4, tests_pass: true, mutation_score: 50, mutants: 6, survivors: 3, kept: false }, stopped.transcript.at(-1)!] });
  assert.match(worse, /Measured after the stop<\/span> <span class="text">3 of 6 mutants detected; an earlier variant did better and is the one kept<\/span>/);
  assert.match(worse, /no test noticed<\/a>: the loop stopped before they were closed/);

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
  const recovered = stopped([fastRun(0, 12), failedFinal, { type: 'writer_reply', round: 1, replies: [{ id: 'G1', stance: 'accept' }] }, fastRun(1, 12), fastRun(2, 12), fastRun(3, 12), stop]);
  assert.doesNotMatch(renderCoverSummary(recovered), /Checks that failed/);
  const page = renderCoverReport(recovered);
  assert.doesNotMatch(page, /Checks failed<\/span>|Last attempt failed/);
  // the failure is still in the course of the loop, in its own round
  assert.match(page, /<h3>Round 1<\/h3>.*?Final checks failed<\/span> <span class="text">tests_pass, mutation_measured: sent back to the writer<\/span>.*?<h3>Round 2<\/h3>/s);

  // when the loop stops right there, nothing went back to the writer, and the page does not say it did
  const noReport = renderCoverReport(stopped([fastRun(0, 12), { ...failedFinal, blocking_failures: ['mutation_measured'] }, { type: 'escalate', round: 0, reason: 'mutation_unavailable', open_findings: [] }]));
  assert.match(noReport, /Final checks failed<\/span> <span class="text">mutation_measured<\/span>/);
  assert.doesNotMatch(noReport, /sent back to the writer/);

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

  // The last variant passed its fast run and failed its final run, and no other variant was measured: the result is
  // that same text with its fast run. Its final-run failures are its own, not those of "another round".
  const flakyFinal = { type: 'candidate_final', round: 0, mutation_score: null, mutants: null, survivors: 0, gate_passed: false, blocking_failures: ['tests_pass', 'not_flaky', 'mutation_measured'], warnings: [] };
  const sameText = stopped([fastRun(0, 12), flakyFinal, { type: 'final_measure', round: 1, tests_pass: false, mutation_score: null, mutants: null, survivors: null, kept: false }, stop]);
  sameText.finalRun = { ...sameText.finalRun!, stage: 'fast', mutation: null };
  assert.match(renderCoverSummary(sameText), /- Checks that failed: `tests_pass`, `not_flaky`, `mutation_measured` \(in the final run of this test; the numbers below are from its earlier run, which passed\)\n- Rounds: 4\n/);
  assert.doesNotMatch(renderCoverSummary(sameText), /in the last attempt|passes them/);
  assert.match(renderCoverReport(sameText), /Checks failed<\/span> tests_pass, not_flaky, mutation_measured: in the final run of this test; the numbers above are from its earlier run, which passed<\/li>/);
  assert.doesNotMatch(renderCoverReport(sameText), /Last attempt failed/);
  // in draft mode such a draft did not pass
  assert.match(renderCoverReport(sameText, { draft: true }), /Did not pass the checks<\/span> <span>No draft passed the checks\.<\/span>/);

  // an accepted result has nothing to list, whatever happened on the way
  assert.doesNotMatch(renderCoverSummary(accepted({ transcript: [failedRun, ...accepted().transcript] })), /Checks that failed/);
});

test('a verdict that did not follow from its own findings is shown as corrected', () => {
  const run = accepted();
  run.transcript = run.transcript.map((e) => (e.type === 'review' && e.summary === 'covers the contract' ? { ...e, corrected: true } : e));
  const html = renderCoverReport(run);
  assert.match(html, /Review: approved<\/span> <span class="text">covers the contract \(The reviewer asked for changes, but every finding is minor: counted as an approval\.\)<\/span>/);
  assert.equal(html.split('counted as an approval').length, 2); // only the corrected review says so

  // an acceptance that rests on a corrected verdict does not say "the reviewer approved": not in the page, not in the summary
  assert.match(html, /Accepted<\/span> <span>The tests pass, the reviewer approved and judged the remaining mutants harmless, and mutation testing ran\.<\/span>/); // an earlier review was corrected, the last ones were not
  const triaged = accepted();
  triaged.transcript = triaged.transcript.map((e) => (e.type === 'review' && e.summary === 'the last mutant is equivalent' ? { ...e, summary: 'Changes requested: see the findings.', corrected: true } : e));
  const page = renderCoverReport(triaged);
  assert.match(page, /Accepted<\/span> <span>The tests pass and mutation testing ran\. The reviewer asked for changes, but with minor findings only: that counts as an approval, and the findings are below as notes\.<\/span>/);
  assert.match(page, /Mutants: minor findings only<\/span> <span class="text">Changes requested: see the findings\. \(The reviewer asked for changes, but every finding is minor: counted as an approval\.\)<\/span>/);
  assert.match(page, /no test noticed<\/a>: the reviewer rated its findings about them minor, which counts as an approval/);
  assert.doesNotMatch(page, /judged harmless|the reviewer approved/);
  const text = renderCoverSummary(triaged);
  assert.match(text, /- Outcome: \*\*accepted\*\* \(the tests pass and mutation testing ran; the reviewer asked for changes with minor findings only, which counts as an approval: they are listed below as notes\)\n/);
  assert.match(text, /## Last review\n\nVerdict: approve \(the reviewer asked for changes, but every finding is minor: counted as an approval\)\. Changes requested: see the findings\.\n/);
  assert.match(renderCoverSummary(accepted()), /- Outcome: \*\*accepted\*\* \(the tests pass, the reviewer approved and judged the remaining mutants harmless, mutation testing ran\)\n/);
  assert.match(renderCoverSummary(accepted()), /Verdict: approve\. the last mutant is equivalent\n/);

  const stricter = accepted({ outcome: 'escalated', transcript: [fastRun(0, 12), { ...review(0, 'fast', 'request_changes', 'fine', [finding('A', 'major', 'a hole')]), corrected: true }, { type: 'escalate', round: 1, reason: 'max_rounds', open_findings: ['A'] }] });
  assert.match(renderCoverReport(stricter), /Review: changes requested<\/span> <span class="text">fine \(The reviewer approved, but with a blocker or major finding: counted as a request for changes\.\)<\/span>/);
});

test('draft mode shows no model steps, and a run with nothing usable still makes a page', () => {
  const draft = renderCoverReport(accepted(), { draft: true });
  assert.match(draft, /<span class="chip warn big">.*?Passed, mutants left<\/span>/);
  assert.match(draft, /Draft mode: the test was taken from a file; no model wrote or reviewed it\./);
  assert.equal(tileOf(draft, 'Rounds'), '2 | one draft per round');
  assert.doesNotMatch(draft, /Review: |Writer reworked|Plan reviewed|id="review"|judged harmless/);
  assert.match(draft, /Undetected mutants left<\/span> <span class="text">the next draft is taken<\/span>/);
  assert.equal(draft.split('the next draft is taken').length, 2); // said once: after the first draft, a second one was run
  assert.doesNotMatch(draft, /no further draft was run/);
  assert.match(draft, /<span class="chip warn small">.*?1 mutant<\/span> <a href="#mutants">no test noticed<\/a>: in draft mode nobody judges whether they matter/);
  assert.match(renderCoverReport(accepted()), /<span class="chip info small">.*?1 mutant<\/span> <a href="#mutants">no test noticed<\/a>: the reviewer judged them harmless/);

  const cleanDraft = accepted();
  cleanDraft.finalRun!.mutation = { ...cleanDraft.finalRun!.mutation!, killed: 5, no_coverage: 0, survivors: [] };
  assert.match(renderCoverReport(cleanDraft, { draft: true }), /<span class="chip good big">.*?Passed the checks<\/span> <span>The tests pass twice in a row and every mutant was noticed\.<\/span>/);

  // several drafts: the run stops when a later draft fails or does no better, and what it returns may still pass the checks
  const stop = { type: 'escalate', round: 2, reason: 'max_rounds', open_findings: [] };
  const draftReview = (round: number, verdict: string) => review(round, 'candidate_final', verdict, 'Draft mode: no model reviewed this test.');
  const failedRun = { type: 'run', round: 1, stage: 'fast', tests_pass: false, flaky: false, tests: { total: 12, failed: 1 }, gate_passed: false, blocking_failures: ['tests_pass'] };
  const best = accepted({ outcome: 'escalated', transcript: [fastRun(0, 12), measured(0, 1), draftReview(0, 'request_changes'), failedRun, stop] });
  const bestPage = renderCoverReport(best, { draft: true });
  assert.match(bestPage, /<span class="chip warn big">.*?Passed, mutants left<\/span> <span>The draft shown passes the checks, but 1 mutant went unnoticed and no other draft closed more\. In draft mode nobody judges whether they matter\.<\/span>/);
  assert.match(bestPage, /Stopped<\/span> <span class="text">no draft closed every mutant; the best one is shown<\/span>/);
  assert.doesNotMatch(bestPage, /Did not pass the checks|no draft passed the checks/i);
  assert.match(renderCoverSummary(best, { draft: true }), /- Outcome: \*\*passed, but 1 mutant\(s\) went unnoticed\*\*; the draft shown is the best of those run, and no other closed more mutants/);
  // a second draft that leaves as many mutants stops the run: the third is never run, and the page does not say it was
  const stalled = renderCoverReport(accepted({ outcome: 'escalated', transcript: [fastRun(0, 12), measured(0, 1), draftReview(0, 'request_changes'), fastRun(1, 12), measured(1, 1), draftReview(1, 'request_changes'), { ...stop, reason: 'mutation_stalled' }] }), { draft: true });
  assert.equal(stalled.split('the next draft is taken').length, 2);
  assert.match(stalled, /<h3>Round 2<\/h3>.*?Undetected mutants left<\/span> <span class="text">no further draft was run<\/span>/s);

  const redDraft = accepted({ outcome: 'escalated', rounds: 1, transcript: [{ ...failedRun, round: 0 }, { ...stop, round: 1 }] });
  redDraft.finalRun = { ...redDraft.finalRun!, stage: 'fast', tests_pass: false, mutation: null, tests: { total: 12, failed: 1 }, failures: [{ test: 'charges one percent', message: 'expected 5 to be 6' }] };
  assert.match(renderCoverReport(redDraft, { draft: true }), /<span class="chip bad big">.*?Did not pass the checks<\/span> <span>No draft passed the checks\.<\/span>/);
  assert.match(renderCoverReport(redDraft, { draft: true }), /Not accepted<\/span> <span class="text">no draft passed the checks<\/span>/);
  assert.match(renderCoverSummary(redDraft, { draft: true }), /- Outcome: \*\*not accepted\*\*: no draft passed the checks\n/);

  const empty = renderCoverReport(accepted({ outcome: 'escalated', rounds: 1, finalTest: null, finalRun: null, transcript: [{ type: 'escalate', round: 1, reason: 'max_rounds', open_findings: [] }] }));
  assert.match(empty, /Needs a human decision<\/span> <span>The loop ran out of rounds before the test was accepted\. No usable test was produced\.<\/span>/);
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

  const done = [{ file: 'src/a.ts', status: 'accepted' as const, blockers: [], result: changed, href: null }];
  assert.match(renderIndexReport('x', done), /<span class="chip good big">.*?All files done<\/span> <span>1 file in this run\.<\/span>/);
  assert.doesNotMatch(renderIndexReport('x', done), /id="left-out"|id="attention"/);

  // a file whose loop broke off is not "not started": requests may have been paid for
  const broke = renderIndexReport('x', [...done, { file: 'src/d.ts', status: 'failed', blockers: ['No usable verdict from the reviewer\nstack'], result: null, href: null }]);
  assert.match(broke, /<code>src\/d\.ts<\/code><\/td><td><span class="chip bad small">.*?Failed during the run<\/span><span class="where">No usable verdict from the reviewer<\/span>/);
  assert.match(broke, /<span class="chip bad">.*?1 failed during the run<\/span>/);
  assert.match(broke, /Some files need a look/);
  assert.doesNotMatch(broke, /not started/i);

  // changed files the run left out are listed; when some of them need tests too, the run is not called complete
  const covered = { file: 'src/e.ts', reason: 'already tested: existing tests run every changed line and notice every mutant in them' };
  const over = { file: 'src/f.ts', reason: 'over the limit of 1 file(s) per run (--max-files)', needsTests: true };
  const harmless = renderIndexReport('x', done, {}, [covered]);
  assert.match(harmless, /<span class="chip good big">.*?All files done<\/span> <span>1 file in this run\. 1 changed file left out, listed below\.<\/span>/);
  assert.match(harmless, /<section class="card" id="left-out"><h2>Changed files left out<\/h2><ul class="plain"><li><code>src\/e\.ts<\/code> already tested: /);
  const waiting = renderIndexReport('x', done, {}, [covered, over]);
  assert.match(waiting, /<span class="chip warn big">.*?Done, but more files wait<\/span> <span>1 file in this run\. 2 changed files left out, listed below\.<\/span>/);
  assert.match(waiting, /<span class="chip warn small">.*?1 more file needs tests<\/span> left out over the limit of files per run/);
  assert.match(waiting, /<li><code>src\/f\.ts<\/code> over the limit of 1 file\(s\) per run \(--max-files\)<\/li>/);
  assert.doesNotMatch(waiting, /All files done/);

  // the link is a URL: a directory name may hold characters that mean something in one
  assert.equal(reportHref('files/01-c#-parser'), 'files/01-c%23-parser/report.html');
  assert.equal(reportHref('files/02-what?-a%41b'), 'files/02-what%3F-a%2541b/report.html');
  assert.equal(reportHref('files/01-src-double'), 'files/01-src-double/report.html');

  // draft mode has its own words for the rows and the totals
  const draftIndex = renderIndexReport('x', [...done, { file: 'src/b.ts', status: 'not_accepted', blockers: [], result: stopped, href: null }], { draft: true });
  assert.match(draftIndex, /<code>src\/a\.ts<\/code><\/td><td><span class="chip warn small">.*?Passed, mutants left<\/span>/);
  assert.match(draftIndex, /<code>src\/b\.ts<\/code><\/td><td><span class="chip bad small">.*?Did not pass<\/span><\/td>/);
  assert.match(draftIndex, /1 passed the checks<\/span> <span class="chip bad">.*?1 did not pass<\/span>/);
});

test('what a failed run shows: the failing tests, the repository checks, suspected defects, rejected files', () => {
  const run = accepted({
    outcome: 'escalated', rounds: 2,
    suspectedDefects: [{ title: 'fee is zero for one cent', test_name: 'charges at least one cent', contract: 'the fee is never zero', observed: 'fee(1) is 0', test_code: "it('charges at least one cent', () => {});\n", run_failure: null }],
    transcript: [
      { type: 'rejected_paths', round: 0, paths: ['src/fee.ts'] },
      { type: 'suspected_defect', round: 1, title: 'fee is zero for one cent', confirmed_by_run: false },
      { type: 'run', round: 1, stage: 'fast', tests_pass: false, flaky: false, tests: { total: 12, failed: 1 }, failures: [{ test: 'charges one percent', message: 'expected 5 to be 6\nat line 3' }], gate_passed: false, blocking_failures: ['tests_pass', 'types_ok'] },
      { type: 'escalate', round: 2, reason: 'max_rounds', open_findings: ['G1'] },
    ],
  });
  run.finalRun = {
    ...run.finalRun!, stage: 'fast', tests_pass: false, mutation: null, tests: { total: 12, failed: 1 }, failures: [{ test: 'charges one percent', message: 'expected 5 to be 6\nat line 3' }],
    repo_checks: { format: 'applied', types: { status: 'failed', problems: [{ line: 3, column: 9, code: 'TS2322', message: "Type 'Promise<number>' is not assignable to type 'number'." }] }, lint: { status: 'skipped', reason: 'no ESLint configuration', problems: [] } },
  };
  const html = renderCoverReport(run);

  assert.equal(tileOf(html, 'Tests'), '12 | 1 failed');
  assert.equal(tileOf(html, 'Mutants detected'), '– | not measured for this result');
  assert.ok(html.includes("<p class=\"checks\">Repository checks: types FAILED (1); lint not checked (no ESLint configuration); formatted with the repository&#39;s Prettier</p>"));
  const look = html.slice(html.indexOf('id="attention"'), html.indexOf('id="loop"'));
  for (const item of ['1 failing test</span> <a href="#failures">see the messages</a>', "1 problem</span> <a href=\"#checks\">found by the repository's own checks</a>", '1 suspected defect</span> <a href="#defects">in the code: fix the code or correct the contract</a>']) {
    assert.ok(look.includes(item), `"${item}" is missing from what is worth a look`);
  }
  assert.match(look, /Checks failed<\/span> tests_pass/);
  // the course of the loop
  assert.match(html, /Files rejected<\/span> <span class="text">outside the allowed paths: src\/fee\.ts<\/span>/);
  assert.match(html, /Suspected defect in the code<\/span> <span class="text">fee is zero for one cent \(not confirmed by a run\)<\/span>/);
  assert.match(html, /Tests failed<\/span> <span class="text">1 of 12 failed\. Checks that failed: tests_pass, types_ok\.<\/span><div class="fail"><code>charges one percent<\/code> expected 5 to be 6<\/div>/);
  // the sections
  assert.match(html, /<section class="card" id="failures"><h2>Failing tests<\/h2><ul class="plain"><li><code>charges one percent<\/code> expected 5 to be 6<\/li><\/ul>/);
  assert.match(html, /<section class="card" id="checks"><h2>Problems found by the repository&#39;s own checks<\/h2><ul class="plain"><li>type_error at 3:9 TS2322: Type &#39;Promise&lt;number&gt;&#39; is not assignable to type &#39;number&#39;\.<\/li>/);
  assert.match(html, /<section class="card" id="defects"><h2>Suspected defects in the code<\/h2>.*?<h3>fee is zero for one cent<\/h3><dl><dt>Test<\/dt><dd><code>charges at least one cent<\/code><\/dd><dt>Contract<\/dt><dd>the fee is never zero<\/dd><dt>Observed<\/dt><dd>fee\(1\) is 0<\/dd><dt>In the run<\/dt><dd>not confirmed: no run of this test failed under that name<\/dd><\/dl><pre><code>it\(&#39;charges at least one cent&#39;, \(\) =&gt; \{\}\);<\/code><\/pre>/s);

  // a run that failed with no failed test does not say that all tests pass
  const unloaded = accepted({ outcome: 'escalated', rounds: 1, transcript: [{ type: 'run', round: 0, stage: 'fast', tests_pass: false, flaky: false, tests: { total: 5, failed: 0 }, failures: [{ test: 'fee.test.ts', message: 'Failed to resolve import "./feee"' }], gate_passed: false, blocking_failures: ['tests_pass'] }, { type: 'escalate', round: 1, reason: 'max_rounds', open_findings: [] }] });
  unloaded.finalRun = { ...unloaded.finalRun!, stage: 'fast', tests_pass: false, mutation: null, tests: { total: 5, failed: 0 }, failures: [{ test: 'fee.test.ts', message: 'Failed to resolve import "./feee"' }] };
  const page = renderCoverReport(unloaded);
  assert.equal(tileOf(page, 'Tests'), '5 | the run failed, see the messages');
  assert.match(page, /Tests failed<\/span> <span class="text">The run failed without a failed test: a test file did not load, or no test was found\. Checks that failed: tests_pass\.<\/span>/);
  assert.doesNotMatch(page, /all pass|0 of 5 failed/);
  assert.match(renderIndexReport('x', [{ file: 'src/fee.ts', status: 'not_accepted', blockers: [], result: unloaded, href: null }]), /<td class="num">5, the run failed<\/td>/);
  // two runs of the same tests that differ are named as such
  const flaky = renderCoverReport({ ...unloaded, finalRun: { ...unloaded.finalRun!, flaky: true }, transcript: [{ ...unloaded.transcript[0], flaky: true }, unloaded.transcript[1]] });
  assert.equal(tileOf(flaky, 'Tests'), '5 | pass, but two runs differ');
  assert.match(flaky, /Tests failed<\/span> <span class="text">Two runs of the same tests gave different results\./);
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
  // a draft whose run failed was never reviewed: the plan review of draft mode still says what it was
  const oldFailed = accepted({ outcome: 'escalated', transcript: [{ type: 'plan_review', verdict: 'approve', summary: 'Draft mode: no model reviewed this test.', findings: 0 }, { type: 'run', round: 0, stage: 'fast', tests_pass: false, flaky: false, tests: { total: 1, failed: 1 }, gate_passed: false, blocking_failures: ['tests_pass'] }, { type: 'escalate', round: 1, reason: 'max_rounds', open_findings: [] }] });
  const oldFailedDir = fixtureDir({ 'result.json': JSON.stringify(oldFailed) });
  assert.equal(report(oldFailedDir).status, 0);
  assert.match(fs.readFileSync(path.join(oldFailedDir, 'report.html'), 'utf8'), /Draft mode: the test was taken from a file/);

  const nothing = report(fixtureDir({ 'context.md': 'a dry run leaves no result' }));
  assert.equal(nothing.status, 1);
  assert.match(nothing.stderr, /Cannot build the report: no result\.json in /);
  // a file that is not a result, or not a whole one, is named in the error
  for (const [content, message] of [
    ['{"outcome":"accepted"}', 'is not the result of a TestDuel run, or it is incomplete'],
    ['{"target":"src/a.ts","transcript":[]}', 'is not the result of a TestDuel run, or it is incomplete'],
    ['null', 'is not the result of a TestDuel run, or it is incomplete'],
    [JSON.stringify(accepted()).slice(0, 200), 'cannot be read: '],
    [JSON.stringify({ ...accepted(), meta: { notes: null } }), 'does not hold what the report needs: '],
  ]) {
    const dir = fixtureDir({ 'result.json': content });
    const res = report(dir);
    assert.equal(res.status, 1, content.slice(0, 40));
    assert.ok(res.stderr.includes(`Cannot build the report: ${path.join(dir, 'result.json')} ${message}`), res.stderr);
  }
  assert.equal(report(path.join(saved, 'missing')).status, 2);
});

test('npm run report on a branch run keeps the files that have no result of their own', () => {
  const report = (dir: string) => spawnSync(path.join(root, 'node_modules/.bin/tsx'), ['run-report.ts', dir], { cwd: root, encoding: 'utf8' });
  const meta = { draft: true, notes: ['a caveat'], generatedAt: '2026-12-24T02:05:31.000Z' };
  const first = accepted({ target: 'src/c#/parser.ts' });
  const index = {
    title: 'sample, changes against main',
    rows: [
      { file: 'src/c#/parser.ts', status: 'accepted', blockers: [], dir: 'files/01-c#-parser', before: { covered: 0, executable: 3 } },
      { file: 'src/half.ts', status: 'blocked', blockers: ['no draft for this file'], dir: null, before: { covered: 0, executable: 2 } },
    ],
    leftOut: [{ file: 'src/more.ts', reason: 'over the limit of 2 file(s) per run (--max-files)', needsTests: true }],
    meta,
  };
  const dir = fixtureDir({ 'index.json': JSON.stringify(index), 'files/01-c#-parser/result.json': JSON.stringify({ ...first, meta }) });
  const res = report(dir);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(fs.readFileSync(path.join(dir, 'files/01-c#-parser/report.html'), 'utf8'), renderCoverReport(first, meta));
  // the index is the one the run itself would write: the title, the note, the file not started, the file left out
  assert.equal(fs.readFileSync(path.join(dir, 'report.html'), 'utf8'), renderIndexReport(index.title, [
    { file: 'src/c#/parser.ts', status: 'accepted', blockers: [], result: first, href: 'files/01-c%23-parser/report.html', before: { covered: 0, executable: 3 } },
    { file: 'src/half.ts', status: 'blocked', blockers: ['no draft for this file'], result: null, href: null, before: { covered: 0, executable: 2 } },
  ], meta, index.leftOut));
  const html = fs.readFileSync(path.join(dir, 'report.html'), 'utf8');
  assert.match(html, /Some files need a look<\/span> <span>2 files in this run\. 1 changed file left out, listed below\.<\/span>/);
  assert.match(html, /Not started<\/span><span class="where">no draft for this file<\/span>/);

  // a run of a version that saved no index.json: the pages of the files are rebuilt, and the index is not replaced by
  // one made from the directories, which would drop the file not started and call the run complete
  const olderRun = fixtureDir({ 'report.html': 'the index the run wrote', 'files/01-src-a/result.json': JSON.stringify({ ...accepted(), meta }), 'files/02-src-b/context.md': 'not started' });
  const older = report(olderRun);
  assert.equal(older.status, 0, older.stdout + older.stderr);
  assert.equal(fs.readFileSync(path.join(olderRun, 'report.html'), 'utf8'), 'the index the run wrote');
  assert.equal(fs.readFileSync(path.join(olderRun, 'files/01-src-a/report.html'), 'utf8'), renderCoverReport(accepted(), meta));
  assert.match(older.stdout, /The index .*report\.html was left as it is: this run kept no index\.json/);

  // an index that points outside the run directory is refused, and a damaged result names its file
  const outside = report(fixtureDir({ 'index.json': JSON.stringify({ ...index, rows: [{ ...index.rows[0], dir: '../elsewhere' }] }) }));
  assert.equal(outside.status, 1);
  assert.match(outside.stderr, /"\.\.\/elsewhere" points outside the run directory/);
  const damaged = fixtureDir({ 'index.json': JSON.stringify(index), 'files/01-c#-parser/result.json': '{"target":"src/a.ts"}' });
  assert.ok(report(damaged).stderr.includes(`${path.join(damaged, 'files/01-c#-parser/result.json')} is not the result of a TestDuel run, or it is incomplete`));
  assert.ok(!fs.existsSync(path.join(damaged, 'report.html')));
});
