import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTarget } from '../src/orchestrator.ts';
import { runSandbox } from '../src/sandbox.ts';
import { approvingReviewer, goodTest, sampleProject, stubWriter } from './helpers.ts';

const options = { projectDir: sampleProject, target: 'src/math.ts', writerRules: '', reviewerRules: '' };

test('replacing production code is rejected without running, writer gets the reason and corrects itself', async () => {
  const { callWriter, calls } = stubWriter({ path: 'src/math.ts', content: '// expect(' }, { path: 'src/math.test.ts', content: goodTest });
  const res = await runTarget({ callWriter, callReviewer: approvingReviewer }, options);

  assert.equal(res.outcome, 'accepted');
  assert.equal(res.rounds, 2);
  assert.equal(res.finalRun?.mutation?.score, 83.33);
  assert.deepEqual(res.transcript.filter((e) => e.type === 'rejected_paths').map((e) => e.paths), [['src/math.ts']]);
  assert.equal(calls[2].verdict?.findings[0].rule, 'allowed_paths');
  assert.equal(calls[2].currentTest, ''); // the rejected file is not passed off as the current test
});

test('if writer persists there is no result: nothing is passed off as a test', async () => {
  const { callWriter } = stubWriter({ path: '../evil.test.ts', content: goodTest });
  const res = await runTarget({ callWriter, callReviewer: approvingReviewer }, { ...options, maxRounds: 2 });
  assert.equal(res.outcome, 'escalated');
  assert.equal(res.finalTest, null);
});

test('sandbox itself refuses to write outside tests', () => {
  assert.throws(() => runSandbox({ projectDir: sampleProject, targetFile: 'src/math.ts', testFile: { path: 'src/math.ts', content: '' } }), /Path outside those allowed for tests:/);
});
