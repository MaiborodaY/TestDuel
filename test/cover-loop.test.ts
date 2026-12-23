import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildContext } from '../src/context.ts';
import { draftModels, renderCoverSummary, smokeTest } from '../src/cover.ts';
import { runTarget } from '../src/orchestrator.ts';
import { goodTest, projectCopy, recordingReviewer, stubWriter } from './helpers.ts';

const header = "import { it, expect } from 'vitest';\nimport { clamp } from './math';\n\n";
const sound = "it('keeps a value equal to the lower bound', () => { expect(clamp(5, 5, 10)).toBe(5); });\n";
// тест другого модуля: в прогон нового теста попадать не должен
const unrelated = { 'src/unrelated.test.ts': "import { it, expect } from 'vitest';\nit('is not about math', () => { expect(1).toBe(1); });\n" };
// тест, который падает на текущем коде: изображает расхождение кода с контрактом
const suspicious = "it('rounds the result to an integer', () => { expect(clamp(7.5, 5, 10)).toBe(8); });\n";

test('новый тест — отдельный файл; падение доходит до writer, а подозрение на дефект — до человека', async () => {
  const projectDir = projectCopy(unrelated);
  const context = buildContext(projectDir, 'src/math.ts');
  const defect = { title: 'clamp does not round', test_name: 'rounds the result to an integer', contract: 'JSDoc', observed: 'returns 7.5', test_code: suspicious };
  const { callWriter, calls } = stubWriter(
    { path: 'src/math.test.ts', content: header + sound },                 // существующий тест: менять нельзя
    { path: 'src/math.extra.test.ts', content: header + sound + suspicious },
    { path: 'src/math.extra.test.ts', content: header + sound, suspected_defects: [defect] },
  );
  const reviewer = recordingReviewer();
  const res = await runTarget({ callWriter, callReviewer: reviewer.callReviewer }, { projectDir, target: 'src/math.ts', writerRules: '', reviewerRules: '', context });

  assert.equal(res.outcome, 'accepted');
  assert.equal(res.testPath, 'src/math.extra.test.ts');
  assert.equal(res.finalTest, header + sound);

  // writer знает, куда писать и что уже проверено
  assert.equal(calls[1].testPath, 'src/math.extra.test.ts');
  assert.match(calls[1].context ?? '', /### Existing tests for this module[\s\S]*`src\/math\.test\.ts`/);

  // попытка переписать существующий тест отклонена без запуска
  assert.deepEqual(res.transcript.filter((e) => e.type === 'rejected_paths').map((e) => e.paths), [['src/math.test.ts']]);
  assert.equal(calls[2].verdict?.findings[0].rule, 'allowed_paths');

  // после падения writer получает имя теста и сообщение, а не только "tests_pass=false"
  const failed = calls[3].verdict?.findings.find((f) => f.rule === 'tests_pass');
  assert.match(failed?.evidence[0] ?? '', /rounds the result to an integer: .*expected 7\.5 to be 8/);

  // подозрение: подтверждено падением из прогона, показано reviewer'у, отдано человеку
  assert.deepEqual(res.suspectedDefects.map((d) => d.title), ['clamp does not round']);
  assert.match(res.suspectedDefects[0].run_failure ?? '', /expected 7\.5 to be 8/);
  const review = reviewer.calls.find((c) => c.phase === 'code_review');
  assert.equal(review?.suspectedDefects?.length, 1);
  assert.match(renderCoverSummary(res), /## Suspected defects in the code[\s\S]*### clamp does not round[\s\S]*Failure in the run: .*expected 7\.5 to be 8/);

  // новый тест шёл вместе с шестью существующими тестами этого файла (без чужих); мутации посчитаны
  assert.deepEqual(res.finalRun?.tests, { total: 7, failed: 0 });
  assert.equal(res.finalRun?.mutation?.score, 83.33);

  // сам проект не тронут
  assert.equal(fs.readFileSync(path.join(projectDir, 'src/math.test.ts'), 'utf8'), goodTest);
  assert.equal(fs.existsSync(path.join(projectDir, 'src/math.extra.test.ts')), false);
});

test('проверка перед платным прогоном: место и импорт будущего теста рабочие', () => {
  const projectDir = projectCopy(unrelated);
  const context = buildContext(projectDir, 'src/math.ts');

  const ok = smokeTest(projectDir, context);
  assert.equal(ok.tests_pass, true);
  assert.deepEqual(ok.tests, { total: 7, failed: 0 });
  assert.equal(ok.coverage?.target_line, 100);

  const broken = smokeTest(projectDir, { ...context, importSpecifier: './no-such-module' });
  assert.equal(broken.tests_pass, false);
  assert.match(broken.failures?.[0].message ?? '', /no-such-module/);
});

test('подозрение без упавшего теста с таким именем помечается как неподтверждённое', async () => {
  const projectDir = projectCopy();
  const defect = { title: 'made up', test_name: 'no such test', contract: 'c', observed: 'o', test_code: 'it()' };
  const { callWriter } = stubWriter({ path: 'src/math.test.ts', content: goodTest, suspected_defects: [defect] });
  const res = await runTarget({ callWriter, callReviewer: recordingReviewer().callReviewer }, { projectDir, target: 'src/math.ts', writerRules: '', reviewerRules: '' });

  assert.equal(res.suspectedDefects[0].run_failure, null);
  assert.match(renderCoverSummary(res), /Failure in the run: not confirmed/);
});

test('режим готового черновика: цикл без моделей проверяет файл теста прогоном и мутациями', async () => {
  const projectDir = projectCopy();
  const context = buildContext(projectDir, 'src/math.ts');
  const run = (content: string) => runTarget(draftModels(context.testPath, [content]), { projectDir, target: 'src/math.ts', writerRules: '', reviewerRules: '', context, maxRounds: 1 });

  const good = await run(header + sound);
  assert.equal(good.outcome, 'accepted');
  assert.equal(good.finalTest, header + sound);
  assert.equal(good.finalRun?.mutation?.score, 83.33);
  const summary = renderCoverSummary(good, { draft: true });
  assert.match(summary, /Outcome: \*\*passed, but 2 mutant\(s\) went unnoticed\*\*/);
  assert.match(summary, /> Draft mode: the test was taken from a file \(one file per round\); no model wrote or reviewed it\./);
  assert.doesNotMatch(summary, /reviewer approved|## Last review/);

  const bad = await run(header + suspicious);
  assert.equal(bad.outcome, 'escalated');
  assert.match(renderCoverSummary(bad, { draft: true }), /\*\*not accepted\*\*[\s\S]*Checks that failed: `tests_pass`[\s\S]*## Failing tests[\s\S]*rounds the result to an integer/);
});
