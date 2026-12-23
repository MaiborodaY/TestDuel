// "As in a pull request" mode on a copy of sample-project (its own coverage and Stryker, no tools cache).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { analyzeGaps } from '../src/gaps.ts';
import { renderGapReport } from '../src/gaps-report.ts';
import { footprint, gitProject } from './helpers.ts';

test('finds uncovered code and a weak check in changed lines without touching the repository', () => {
  const dir = gitProject();
  const mathFile = path.join(dir, 'src/math.ts');
  fs.appendFileSync(mathFile, [
    '', 'export function double(n: number): number {', '  return n * 2;', '}',
    '', 'export function isEven(n: number): boolean {', '  return n % 2 === 0;', '}', '',
  ].join('\n'));
  // there is a test, but a weak one: 0 * 2 and 0 / 2 are indistinguishable
  fs.writeFileSync(path.join(dir, 'src/double.test.ts'), "import { it, expect } from 'vitest';\nimport { double } from './math';\nit('doubles zero', () => { expect(double(0)).toBe(0); });\n");
  const lineOf = (text: string): number => fs.readFileSync(mathFile, 'utf8').split('\n').findIndex((l) => l.includes(text)) + 1;
  const before = footprint(dir);

  const report = analyzeGaps({ projectDir: dir, base: 'HEAD' });

  assert.equal(footprint(dir), before);
  assert.deepEqual({ total: report.tests.total, failed: report.tests.failed, files: report.tests.files }, { total: 7, failed: 0, files: 2 });
  assert.equal(report.tools.from_cache, false);

  assert.deepEqual(report.changed?.tests, ['src/double.test.ts']);
  assert.equal(report.changed?.source.length, 1);
  const math = report.changed!.source[0];
  assert.equal(math.file, 'src/math.ts');
  assert.deepEqual(math.untested_functions, ['isEven']);
  const missed = math.uncovered.flatMap(([s, e]) => Array.from({ length: e - s + 1 }, (_, i) => s + i));
  assert.ok(missed.includes(lineOf('n % 2')), 'the body of isEven must be among the uncovered lines');
  assert.ok(!missed.includes(lineOf('n * 2')), 'the body of double was executed');
  assert.ok(missed.every((l) => l >= lineOf('function isEven')), `uncovered lines are only in isEven: ${missed}`);

  // Mutations cover changed lines only: the two long-surviving clamp mutants do not get here.
  assert.equal(report.mutation?.status, 'ok', report.mutation?.error);
  assert.deepEqual(report.mutation!.survivors.map((s) => [s.file, s.line, s.mutator]), [['src/math.ts', lineOf('n * 2'), 'ArithmeticOperator']]);
  const [counts] = report.mutation!.files;
  assert.equal(counts.no_coverage > 0, true); // isEven: mutants without coverage
  // Stryker itself mutated only the changed lines, not the whole file (otherwise a run on large files is expensive)
  assert.equal(report.mutation!.mutants_run, counts.killed + counts.survived + counts.no_coverage);

  const md = renderGapReport(report);
  assert.match(md, /## Changed code since `HEAD`/);
  assert.match(md, /`isEven`/);
  assert.match(md, /### Survived in `src\/math.ts` \(1\)/);
  assert.match(md, new RegExp(`\\| ${lineOf('n * 2')} \\| ArithmeticOperator \\| \`n / 2\` \\|`));
});
