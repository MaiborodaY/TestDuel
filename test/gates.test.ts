import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateGates, isAllowedTestPath } from '../src/gates.ts';
import type { RunResult } from '../src/types.ts';

test('isAllowedTestPath: пропускает только тесты внутри проекта', () => {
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

test('mutation обязательна на candidate-final и не требуется на fast', () => {
  assert.equal(evaluateGates({ runResult: run({}) }).passed, true);
  assert.deepEqual(evaluateGates({ runResult: run({ stage: 'candidate_final' }) }).blocking_failures, ['mutation_measured']);
});
