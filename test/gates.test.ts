import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateGates, isAllowedTestPath, validateVerdict } from '../src/gates.ts';
import type { ReviewerVerdict, RunResult, Severity } from '../src/types.ts';

test('isAllowedTestPath: allows only tests inside the project', () => {
  for (const ok of ['src/math.test.ts', 'a/b.spec.tsx', 'x.test.mjs', 'test-utils/factory.ts']) {
    assert.equal(isAllowedTestPath(ok), true, ok);
  }
  for (const bad of [
    '', 'src/math.ts', 'vitest.config.ts', 'package.json', 'test-utils', '/tmp/x.test.ts',
    '../x.test.ts', 'src/../../x.test.ts', 'test-utils/../src/math.ts', './x.test.ts',
    'node_modules/vitest/x.test.ts', 'src\\..\\x.test.ts', 'C:/x.test.ts',
  ]) {
    assert.equal(isAllowedTestPath(bad), false, bad);
  }
});

const run = (over: Partial<RunResult>): RunResult => ({
  target: 'src/math.ts', stage: 'fast', tests_pass: true, flaky: false,
  coverage: { target_line: 100, target_branch: 100, target_funcs: 100 }, mutation: null,
  raw: { vitest_runs: [0, 0], stryker_exit: null }, ...over,
});

test('mutation is required at candidate-final and not on fast', () => {
  assert.equal(evaluateGates({ runResult: run({}) }).passed, true);
  assert.deepEqual(evaluateGates({ runResult: run({ stage: 'candidate_final' }) }).blocking_failures, ['mutation_measured']);
});

test('validateVerdict: the verdict follows from the severities of the findings, both ways', () => {
  const verdict = (v: ReviewerVerdict['verdict'], ...severities: Severity[]): ReviewerVerdict => ({
    phase: 'code_review', verdict: v, summary: 's',
    findings: severities.map((severity, i) => ({ id: `F${i}`, severity, rule: 'r', location: 'l', issue: 'i', evidence: [], suggestion: '' })),
  });
  const check = (v: ReviewerVerdict) => { const out = validateVerdict(v); return [out.verdict.verdict, out.ok, out.verdict.invariant_corrected === true]; };

  // a blocker or a major finding sends the test back, whatever the verdict says
  assert.deepEqual(check(verdict('approve', 'minor', 'major')), ['request_changes', false, true]);
  assert.deepEqual(check(verdict('approve', 'blocker')), ['request_changes', false, true]);
  assert.deepEqual(check(verdict('request_changes', 'major')), ['request_changes', true, false]);
  // findings that are all minor or nit are notes: they do not cost a round
  assert.deepEqual(check(verdict('request_changes', 'minor', 'nit')), ['approve', false, true]);
  assert.deepEqual(check(verdict('approve', 'minor')), ['approve', true, false]);
  // without findings the verdict is the reviewer's own
  assert.deepEqual(check(verdict('request_changes')), ['request_changes', true, false]);
  assert.deepEqual(check(verdict('approve')), ['approve', true, false]);
  // the findings themselves are kept as they were
  assert.deepEqual(validateVerdict(verdict('request_changes', 'minor')).verdict.findings.map((f) => f.severity), ['minor']);
});
