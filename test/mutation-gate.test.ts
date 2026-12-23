import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTarget } from '../src/orchestrator.ts';
import { runSandbox } from '../src/sandbox.ts';
import { approvingReviewer, goodTest, projectCopy, stubWriter } from './helpers.ts';

test('a crashed Stryker gives no accepted and does not run writer for nothing', async () => {
  // Stryker plugins do not load: tests are green but there is no mutation report
  const projectDir = projectCopy({ 'stryker.config.json': '{"plugins":["does-not-exist"]}' });
  const { callWriter, calls } = stubWriter({ path: 'src/math.test.ts', content: goodTest });
  const res = await runTarget({ callWriter, callReviewer: approvingReviewer }, { projectDir, target: 'src/math.ts', writerRules: '', reviewerRules: '' });

  assert.equal(res.outcome, 'escalated');
  assert.equal(res.transcript.at(-1)?.reason, 'mutation_unavailable');
  assert.match(res.finalRun?.raw.stryker_error ?? '', /Cannot find TestRunner plugin/);
  assert.equal(res.finalTest, goodTest);
  assert.equal(calls.length, 2); // plan + one draft
});

test('target is mutated, not the file from stryker.config', () => {
  const projectDir = projectCopy({ 'src/inc.ts': 'export const inc = (n: number): number => n + 1;\n' });
  const content = "import { it, expect } from 'vitest';\nimport { inc } from './inc';\nit('inc', () => { expect(inc(1)).toBe(2); });\n";
  const run = runSandbox({ projectDir, targetFile: 'src/inc.ts', testFile: { path: 'src/inc.test.ts', content }, flakyRuns: 1 });
  assert.equal(run.mutation?.score, 100);
  assert.ok((run.mutation?.killed ?? 0) < 5, 'math.ts mutants got into the report');
});
