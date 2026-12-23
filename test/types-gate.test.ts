import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildContext } from '../src/context.ts';
import { renderCoverSummary } from '../src/cover.ts';
import { evaluateGates } from '../src/gates.ts';
import { runTarget } from '../src/orchestrator.ts';
import { runSandbox } from '../src/sandbox.ts';
import type { RunResult } from '../src/types.ts';
import { projectCopy, recordingReviewer, stubWriter } from './helpers.ts';

const head = "import { it, expect } from 'vitest';\nimport { clamp } from './math';\n\n";
const sound = "it('keeps a value equal to the lower bound', () => {\n  expect(clamp(5, 5, 10)).toBe(5);\n});\n";
// passes when run (vitest does not check types) but would break the project build
const mistyped = "it('keeps a value equal to the lower bound', () => {\n  const label: string = 5;\n  expect(clamp(label, 5, 10)).toBe(5);\n});\n";

test('a type error the run does not see goes back to writer and does not reach reviewer', async () => {
  const { callWriter, calls } = stubWriter({ path: 'src/math.test.ts', content: head + mistyped }, { path: 'src/math.test.ts', content: head + sound });
  const reviewer = recordingReviewer();
  const res = await runTarget({ callWriter, callReviewer: reviewer.callReviewer }, { projectDir: projectCopy(), target: 'src/math.ts', writerRules: '', reviewerRules: '' });

  // first draft: tests are green, types are not
  const first = res.transcript.find((e) => e.type === 'run');
  assert.equal(first?.tests_pass, true);
  assert.deepEqual(first?.blocking_failures, ['types_ok']);

  const finding = calls[2].verdict?.findings.find((f) => f.rule === 'types_ok');
  assert.deepEqual(finding?.evidence, [
    "type_error at 5:9 TS2322: Type 'number' is not assignable to type 'string'.",
    "type_error at 6:16 TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.",
  ]);
  assert.ok(reviewer.calls.every((c) => !c.testCode.includes('const label')), 'reviewer got a draft with a type error');

  assert.equal(res.outcome, 'accepted');
  assert.equal(res.rounds, 2);
  assert.match(renderCoverSummary(res), /- Repository checks: types ok; lint not checked \(the repository has no ESLint configuration\); not formatted/);
});

test('a file outside the project tsconfig is not type-checked and not blocked', () => {
  const projectDir = projectCopy({ 'tsconfig.json': '{ "compilerOptions": { "strict": true, "skipLibCheck": true, "moduleResolution": "Bundler", "module": "ESNext" }, "include": ["src/math.ts"] }' });
  const run = runSandbox({ projectDir, targetFile: 'src/math.ts', testFile: { path: 'src/math.test.ts', content: head + mistyped }, flakyRuns: 1, withMutation: false, repoChecks: true });

  assert.deepEqual(run.repo_checks?.types, { status: 'skipped', reason: 'tsconfig.json does not include this file', problems: [] });
  assert.equal(evaluateGates({ runResult: run }).passed, true);
});

test('type errors in other project files are not blamed on the new test', () => {
  const projectDir = projectCopy({ 'src/legacy.ts': 'export const legacy: number = "not a number";\n' });
  const run = runSandbox({ projectDir, targetFile: 'src/math.ts', testFile: { path: 'src/math.test.ts', content: head + sound }, flakyRuns: 1, withMutation: false, repoChecks: true });

  assert.deepEqual(run.repo_checks?.types, { status: 'ok', problems: [] });
});

test('checks cannot be disabled with a comment', () => {
  const run = { tests_pass: true, flaky: false, stage: 'fast', coverage: null, mutation: null, raw: {} } as unknown as RunResult;
  for (const dodge of ['// @ts-nocheck', '// @ts-ignore', '/* eslint-disable */']) {
    assert.deepEqual(evaluateGates({ runResult: run, testContent: `${dodge}\nexpect(1).toBe(1);` }).blocking_failures, ['no_check_suppressions'], dodge);
  }
  // a deliberately wrong type in an invalid-input test is a legitimate technique
  assert.equal(evaluateGates({ runResult: run, testContent: '// @ts-expect-error wrong type on purpose\nexpect(1).toBe(1);' }).passed, true);
});

test('models know in advance which project checks await the new test', () => {
  const facts = buildContext(projectCopy(), 'src/math.ts').facts.join('\n');
  assert.match(facts, /The new test file is type-checked with `tsc` \(tsconfig\.json\) by the repository's own tools; errors block acceptance/);
  assert.doesNotMatch(facts, /ESLint|Prettier/);
});
