// Режим «как в пул-реквесте» на копии sample-project (свои coverage и Stryker, без кэша инструментов).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { analyzeGaps } from '../src/gaps.ts';
import { renderGapReport } from '../src/gaps-report.ts';
import { footprint, gitProject } from './helpers.ts';

test('находит в изменённых строках непокрытый код и слабую проверку, не трогая репозиторий', () => {
  const dir = gitProject();
  const mathFile = path.join(dir, 'src/math.ts');
  fs.appendFileSync(mathFile, [
    '', 'export function double(n: number): number {', '  return n * 2;', '}',
    '', 'export function isEven(n: number): boolean {', '  return n % 2 === 0;', '}', '',
  ].join('\n'));
  // тест есть, но слабый: 0 * 2 и 0 / 2 неразличимы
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
  assert.ok(missed.includes(lineOf('n % 2')), 'тело isEven должно быть в непокрытых');
  assert.ok(!missed.includes(lineOf('n * 2')), 'тело double выполнялось');
  assert.ok(missed.every((l) => l >= lineOf('function isEven')), `непокрытое только в isEven: ${missed}`);

  // Мутации — только по изменённым строкам: два давно выживших мутанта clamp сюда не попадают.
  assert.equal(report.mutation?.status, 'ok', report.mutation?.error);
  assert.deepEqual(report.mutation!.survivors.map((s) => [s.file, s.line, s.mutator]), [['src/math.ts', lineOf('n * 2'), 'ArithmeticOperator']]);
  const [counts] = report.mutation!.files;
  assert.equal(counts.no_coverage > 0, true); // isEven: мутанты без покрытия
  // Stryker и сам мутировал только изменённые строки, а не весь файл (иначе прогон на больших файлах дорог)
  assert.equal(report.mutation!.mutants_run, counts.killed + counts.survived + counts.no_coverage);

  const md = renderGapReport(report);
  assert.match(md, /## Changed code since `HEAD`/);
  assert.match(md, /`isEven`/);
  assert.match(md, /### Survived in `src\/math.ts` \(1\)/);
  assert.match(md, new RegExp(`\\| ${lineOf('n * 2')} \\| ArithmeticOperator \\| \`n / 2\` \\|`));
});
