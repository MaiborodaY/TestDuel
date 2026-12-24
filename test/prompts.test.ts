import { test } from 'node:test';
import assert from 'node:assert/strict';
import { systemPrompt as reviewerSystem, userPrompt as reviewerPrompt } from '../src/reviewer-claude.ts';
import { userPrompt as writerPrompt } from '../src/writer-openai.ts';
import path from 'node:path';
import { guidelinesFile, loadRules } from '../src/rules.ts';
import { fixtureDir } from './helpers.ts';
import type { RunResult } from '../src/types.ts';

const base = { target: 'src/a.ts', targetSource: 'export const a = 1;' };
const fastRun: RunResult = {
  target: 'src/a.ts', stage: 'fast', tests_pass: true, flaky: false,
  coverage: { target_line: 100, target_branch: 100, target_funcs: 100 }, mutation: null,
  raw: { vitest_runs: [0], stryker_exit: null },
};

test('reviewer is not told "no surviving mutants" when mutations were not measured', () => {
  const fast = reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: fastRun });
  assert.match(fast, /mutation: not measured at this stage/);
  assert.doesNotMatch(fast, /no surviving mutants/);

  const measured = reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: {
    ...fastRun, stage: 'candidate_final',
    mutation: { mode: 'full', score: 50, killed: 1, timeout: 0, survived: 1, no_coverage: 0, survivors: [{ mutator: 'EqualityOperator', location: 'src/a.ts:1:1', status: 'Survived', replacement: 'a  <=\n b' }] },
  } });
  assert.match(measured, /survived_mutant: EqualityOperator @ src\/a\.ts:1:1 \(Survived\) -> `a <= b`/);
});

test('with surviving mutants the reviewer is asked to decide on each one, not to do a general review', () => {
  const survivor = { mutator: 'ConditionalExpression', location: 'src/a.ts:2:3', status: 'Survived' as const, replacement: 'false' };
  const withSurvivors = (n: number): RunResult => ({
    ...fastRun, stage: 'candidate_final',
    mutation: { mode: 'target_file', score: 50, killed: n, timeout: 0, survived: n, no_coverage: 0, survivors: Array.from({ length: n }, () => survivor) },
  });
  const triage = reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: withSurvivors(1) });
  assert.match(triage, /Now decide only on the surviving mutants, for each of them:/);
  assert.match(triage, /Mutants that expose the same missing case make one finding, with the survived_mutant line of each of them in evidence\./);
  assert.doesNotMatch(triage, /Review the test against the rules/);

  // without surviving mutants: an ordinary review
  assert.match(reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: withSurvivors(0) }), /Review the test against the rules/);

  // a long list is cut off, but the reviewer knows there is more
  const many = reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: withSurvivors(61) });
  assert.equal(many.split('survived_mutant:').length - 1, 60);
  assert.match(many, /\.\.\. and 1 more\n/);
});

test('reviewer sees the argument the writer gave for a rejected finding', () => {
  const prompt = reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: fastRun, writerObjections: [{ issue: 'no test for zero', rationale: 'zero is rejected upstream' }] });
  assert.match(prompt, /- finding: no test for zero\n  writer's argument: zero is rejected upstream/);
  assert.doesNotMatch(reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: fastRun }), /The writer rejected/);
});

test('reviewer sees the suspected defects reported by the writer and what confirms them', () => {
  const defect = { title: 'T', test_name: 'does x', contract: 'C', observed: 'O', test_code: 'it("does x")' };
  const confirmed = reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: fastRun, suspectedDefects: [{ ...defect, run_failure: 'expected 1 to be 2' }] });
  assert.match(confirmed, /- T \(test "does x"\)[\s\S]*failure in the run: expected 1 to be 2/);
  const unconfirmed = reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: fastRun, suspectedDefects: [{ ...defect, run_failure: null }] });
  assert.match(unconfirmed, /failure in the run: not confirmed by a run/);
  assert.doesNotMatch(reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: fastRun }), /Suspected code defects/);
});

test('writer gets the test path from the project context, and next to target without it', () => {
  const withContext = writerPrompt({ ...base, phase: 'code', testPath: 'tests/a.test.ts', context: '## Repository context' });
  assert.match(withContext, /## Repository context[\s\S]*Put the test in "tests\/a\.test\.ts"/);
  assert.doesNotMatch(withContext, /importing from/);

  assert.match(writerPrompt({ ...base, phase: 'code' }), /Put the test in "src\/a\.test\.ts", importing from "\.\/a"/);
  assert.match(writerPrompt({ ...base, target: 'src/B.tsx', phase: 'code' }), /Put the test in "src\/B\.test\.tsx", importing from "\.\/B"/);
});

test('role rules: the guidelines plus the writer or reviewer rules', () => {
  const guidelines = path.join(fixtureDir({ 'team.md': '# Team testing principles\n\nTest behavior, not implementation.\n' }), 'team.md');
  const writer = loadRules('writer', guidelines);
  assert.match(writer, /^# Team testing principles\n\nTest behavior, not implementation\.\n\n/);
  assert.match(writer, /# Writer rules/);
  assert.doesNotMatch(writer, /# Reviewer rules/);
  assert.match(loadRules('reviewer', guidelines), /# Reviewer rules/);

  // no guidelines: only the role rules are sent
  assert.match(loadRules('writer', null), /^# Writer rules/);

  // a file named in the settings is used; named but not found is an error, not silent work without rules
  assert.equal(guidelinesFile({ TESTDUEL_GUIDELINES: guidelines }), guidelines);
  assert.throws(() => guidelinesFile({ TESTDUEL_GUIDELINES: `${guidelines}.missing` }), /TESTDUEL_GUIDELINES: file not found/);
});

test('the rules the fixes of the loop rest on are in the rule files and in the reviewer request', () => {
  const reviewer = loadRules('reviewer', null);
  // what a blocking missing case is
  assert.match(reviewer, /3\. \*\*Case completeness\*\*[^\n]*A missing case is a hole \(`major`\) only when no test exercises that class of input or that boundary/);
  assert.match(reviewer, /One more value of a class that a test already exercises \(same branch, same kind of outcome\) is not a hole: `minor` at most\. This rule is for reviews without mutation data: a surviving mutant that a test can kill is a hole by rule 9, even when the case that kills it is one more value of a class already exercised\.\n/);
  // every missing case in the first review, and what may still block later
  const rule11 = /11\. \*\*All missing cases in the first review\.\*\*[^\n]*/.exec(reviewer)?.[0] ?? '';
  assert.match(rule11, /In the first review of a test, name every missing case you see\./);
  assert.match(rule11, /only if it is a previous `blocker`\/`major` finding that is still open, or if the writer's changes created it/);
  assert.match(rule11, /that you did not name then is `minor` at most, and a previous `minor` finding stays `minor`\./);
  assert.match(rule11, /This limit covers missing cases, that is, a correct assertion that needs one more input to catch a breakage\. An assertion that contradicts the contract, cannot fail \(rule 4\) or is not deterministic or isolated \(rule 5\) is a defect of the test, and may be raised in any review before the approval\. Once a variant has been approved, the closing instruction of the request says what may still be raised\./);
  assert.match(rule11, /Surviving mutants are judged by rule 9 whenever mutation data arrives\./);
  // the verdict follows from the severities, both ways; the same is said in the request
  assert.match(reviewer, /\*\*Invariant:\*\* with at least one `blocker`\/`major`, `verdict = request_changes`\. In a code review with only `minor`\/`nit` findings, `verdict = approve`: they are recorded as notes for a human and do not send the test back to the writer\. Findings on a plan, whatever their severity, go to the writer together with the request for the first test\.\n$/);
  const system = reviewerSystem(reviewer);
  assert.ok(system.includes(reviewer));
  // what happens to minor findings is said of a code review only: findings on a plan all go to the writer
  assert.match(system, /Invariant: if there is at least one finding with severity=blocker or major, then verdict=request_changes\.\nIn a code review, if every finding is minor or nit, then verdict=approve: such findings are recorded as notes for a human and do not send the test back to the writer\.\nFindings on a plan, whatever their severity, go to the writer together with the request for the first test\.\n/);

  assert.match(loadRules('writer', null), /One behavior under test per `it\(\)`\./);
});

test('reviewer knows that types and lint were checked with the tools of the repository', () => {
  const checked: RunResult = { ...fastRun, repo_checks: { format: 'applied', types: { status: 'ok', problems: [] }, lint: { status: 'skipped', reason: 'no ESLint configuration', problems: [] } } };
  const prompt = reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: checked });
  assert.match(prompt, /tests_pass: true\nflaky: false\nrepository checks for the test file \(with the repository's own tools; a test with errors does not reach review\): types ok; lint not checked \(no ESLint configuration\); formatted with the repository's Prettier\n/);

  // no checks were run, so there is no line about them
  assert.doesNotMatch(reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: fastRun }), /repository checks/);
});

test('reviewer sees the findings of the previous review and repeats unfixed ones with the same id', () => {
  const finding = (id: string, severity: 'major' | 'minor', issue: string) => ({ id, severity, rule: 'cases', location: 'a.test.ts', issue, evidence: [], suggestion: '' });
  const prompt = reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: fastRun, previousFindings: [finding('F1', 'major', 'zero is not tested'), finding('F2', 'minor', 'vague test name')] });
  assert.match(prompt, /Findings of the previous review of this test \(the writer responded to them and updated the test\):\n- \[F1\] \(major\) zero is not tested\n- \[F2\] \(minor\) vague test name\nIf a finding is still not fixed, repeat it with the same id\. Do not repeat fixed ones\. Give new findings new ids\.\n/);

  assert.doesNotMatch(reviewerPrompt({ ...base, phase: 'code_review', testCode: 'it()', runResult: fastRun }), /previous review/);
});

test('a review must name every missing case at once; a repeat review sees the previous variant and blocks on a missing case only if it is open or new', () => {
  const first = reviewerPrompt({ ...base, phase: 'code_review', testCode: "it('new')", runResult: fastRun });
  assert.match(first, /Review the test against the rules\. Name every missing case you see in this review:\nin a later review a case that is already missing now and that you did not name is minor at most\.\n/);
  assert.doesNotMatch(first, /This is a repeat review|The variant that review looked at/);

  const previousFindings = [{ id: 'F1', severity: 'major' as const, rule: 'cases', location: 'a.test.ts', issue: 'zero is not tested', evidence: [], suggestion: '' }];
  const repeat = reviewerPrompt({ ...base, phase: 'code_review', testCode: "it('new')", runResult: fastRun, previousFindings, previousTest: "it('old')" });
  assert.ok(repeat.includes("Give new findings new ids.\nThe variant that review looked at:\n```ts\nit('old')\n```\n\n"), repeat);
  assert.ok(repeat.includes([
    'Review the test against the rules. This is a repeat review: check that the previous findings are closed by checking behavior from the contract,',
    'not by fitting the test to the implementation, and that the changes did not weaken earlier checks.',
    'A missing case is blocker/major only if it is a previous blocker/major finding that is still open or if the changes created it.',
    'A case that was already missing in the variant of the previous review and that you did not name then is minor at most, and a previous minor finding stays minor.',
    'A defect in what the test does assert (an assertion that contradicts the contract, cannot fail, or is not deterministic) may be raised whenever you see it.',
    'Return verdict + findings (with evidence). phase="code_review".',
  ].join('\n')), repeat);
  assert.doesNotMatch(repeat, /Name every missing case you see in this review/);

  // after approval the comparison is with the approved variant, and the instruction is the one about changes;
  // a second review of those changes also sees the variant the first one looked at, and may not hand out its findings in portions either
  const approved = { test: "it('approved')", findings: previousFindings };
  const change = reviewerPrompt({ ...base, phase: 'code_review', testCode: "it('new')", runResult: fastRun, previousFindings, previousTest: "it('old')", approved });
  assert.match(change, /Review only what changed relative to the approved variant/);
  assert.ok(change.includes("Approved variant:\n```ts\nit('approved')\n```\n"), change);
  assert.ok(change.includes("The variant that review looked at:\n```ts\nit('old')\n```\n"), change);
  assert.ok(change.includes('If findings of a previous review of these changes are listed above: a case that was already missing in the variant of that review\nand that you did not name then is minor at most.\n'), change);
  assert.doesNotMatch(change, /This is a repeat review|Name every missing case you see in this review/);
});

test('writer writes the first test from its own plan and the findings on it', () => {
  const plan = { behavior: 'fee is one percent, at least 1', cases: ['500 -> 5'], assertions: ['toBe(5)'] };
  const planFindings = [
    { id: 'P1', severity: 'major' as const, rule: 'cases', location: 'plan', issue: 'the minimum fee is missing', evidence: [], suggestion: 'add an amount below 100' },
    { id: 'P2', severity: 'minor' as const, rule: 'cases', location: 'plan', issue: 'no negative amount', evidence: [], suggestion: '' },
  ];
  const first = writerPrompt({ ...base, phase: 'code', plan, planFindings });
  assert.ok(first.includes(`Your test plan (test_intent); write the test from it:\n\`\`\`json\n${JSON.stringify(plan, null, 2)}\n\`\`\``), first);
  assert.ok(first.includes('Reviewer findings on the plan; take them into account in the test:\n- (major) the minimum fee is missing Suggestion: add an amount below 100\n- (minor) no negative amount\n\nThis is the first draft'), first);

  // plan approved with no findings: no findings section
  assert.doesNotMatch(writerPrompt({ ...base, phase: 'code', plan }), /Reviewer findings on the plan/);
  // later rounds follow the code review verdict, not the plan
  const next = writerPrompt({ ...base, phase: 'code', plan, planFindings, currentTest: 'it()', verdict: { phase: 'code_review', verdict: 'request_changes', summary: 's', findings: [] } });
  assert.doesNotMatch(next, /Your test plan|Reviewer findings on the plan/);
});

test('after approval the reviewer judges only what changed', () => {
  const approved = { test: "it('old')", findings: [{ id: 'M1', severity: 'major' as const, rule: 'mutation', location: 'src/a.ts:1:1', issue: 'the minimum fee is not tested', evidence: [], suggestion: '' }] };
  const prompt = reviewerPrompt({ ...base, phase: 'code_review', testCode: "it('new')", runResult: fastRun, approved });
  assert.ok(prompt.includes("The review has already approved an earlier variant of this test. The writer then changed the test to close these findings about mutations and coverage:\n- [M1] the minimum fee is not tested\nApproved variant:\n```ts\nit('old')\n```\n"), prompt);
  assert.doesNotMatch(prompt, /The variant that review looked at|Findings of the previous review/);
  assert.match(prompt, /Review only what changed relative to the approved variant[\s\S]*The parts that did not change are already approved:\ndo not raise new findings above minor on them\./);
  assert.doesNotMatch(prompt, /Review the test against the rules/);

  // the first review covers the whole test
  const first = reviewerPrompt({ ...base, phase: 'code_review', testCode: "it('new')", runResult: fastRun });
  assert.match(first, /Review the test against the rules/);
  assert.doesNotMatch(first, /already approved|Review only what changed/);
});
