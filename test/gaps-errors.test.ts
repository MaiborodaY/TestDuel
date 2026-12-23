// Несостоявшийся прогон — не «тестов нет» и не «всё покрыто».
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { analyzeGaps } from '../src/gaps.ts';
import { renderGapReport } from '../src/gaps-report.ts';
import { gitProject } from './helpers.ts';

test('упавшие тесты: отчёт строится и называет их', () => {
  const dir = gitProject();
  fs.appendFileSync(path.join(dir, 'src/math.test.ts'), "\nit('is wrong on purpose', () => { expect(sum([1])).toBe(2); });\n");
  const report = analyzeGaps({ projectDir: dir, mutation: false });
  assert.deepEqual({ total: report.tests.total, failed: report.tests.failed }, { total: 7, failed: 1 });
  assert.deepEqual(report.tests.failures, [{ file: 'src/math.test.ts', name: 'is wrong on purpose' }]);
  assert.equal(report.totals.lines_covered > 0, true);
  assert.equal(report.mutation, null);
  assert.match(renderGapReport(report), /Some tests fail on this code as is/);
});

test('ни одного теста: ошибка, а не отчёт с нулями', () => {
  const dir = gitProject();
  fs.rmSync(path.join(dir, 'src/math.test.ts'));
  assert.throws(() => analyzeGaps({ projectDir: dir, mutation: false }), /ни одного теста/);
});

test('сломанная конфигурация: ошибка с выводом vitest', () => {
  const dir = gitProject({ 'vitest.config.ts': "throw new Error('broken on purpose');\n" });
  assert.throws(() => analyzeGaps({ projectDir: dir, mutation: false }), /не запустились[\s\S]*broken on purpose/);
});
