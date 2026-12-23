// Команда cover в режиме ветки целиком, без моделей (--drafts): от сравнения с базой до общего итога.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fixtureDir, footprint, gitProject, sampleProject } from './helpers.ts';

const root = path.dirname(sampleProject);
const cover = (...args: string[]) => spawnSync(path.join(root, 'node_modules/.bin/tsx'), ['run-cover.ts', ...args], { cwd: root, encoding: 'utf8' });

const goodDraft = "import { it, expect } from 'vitest';\nimport { double } from './double';\n\nit('doubles a number', () => {\n  expect(double(3)).toBe(6);\n});\n";
const wrongDraft = "import { it, expect } from 'vitest';\nimport { isEven } from './math';\n\nit('calls three even', () => {\n  expect(isEven(3)).toBe(true);\n});\n";

test('ветка: очередь изменённых файлов, тест на каждый, сбой на одном не останавливает остальные', () => {
  const dir = gitProject();
  // в ветке: новая функция в старом файле и два новых файла; готовых тестов — только на два из трёх
  fs.appendFileSync(path.join(dir, 'src/math.ts'), '\nexport function isEven(n: number): boolean {\n  return n % 2 === 0;\n}\n');
  fs.writeFileSync(path.join(dir, 'src/double.ts'), 'export function double(n: number): number {\n  return n * 2;\n}\n');
  fs.writeFileSync(path.join(dir, 'src/ids.ts'), 'export function nextId(n: number): number {\n  return n + 1;\n}\n');
  const drafts = fixtureDir({ 'src/double.test.ts': goodDraft, 'src/math.extra.test.ts': wrongDraft });
  const out = fixtureDir({});
  const before = footprint(dir);

  const res = cover('--repo', dir, '--base', 'HEAD', '--drafts', drafts, '--out', out);
  const log = res.stdout;

  assert.equal(footprint(dir), before, 'репозиторий не тронут');
  assert.equal(res.status, 1, log + res.stderr); // не всё прошло
  assert.match(log, /Нужны тесты \(3\):\n {2}src\/double\.ts — изменённых строк без тестов 3 из 3\n {2}src\/ids\.ts — изменённых строк без тестов 3 из 3\n {2}src\/math\.ts — изменённых строк без тестов 2 из 3\n/);
  assert.match(log, /\[2\/3\] src\/ids\.ts[\s\S]*no draft for this file: expected .*src\/ids\.test\.ts[\s\S]*\[3\/3\] src\/math\.ts/);
  assert.match(log, /Файлов 3: прошли проверки 1, не прошли 1, не начато 1\./);

  // прошедший тест — под tests/ по пути в репозитории; не прошедший туда не попадает
  const read = (name: string): string => fs.readFileSync(path.join(out, name), 'utf8');
  assert.equal(read('tests/src/double.test.ts'), goodDraft);
  assert.equal(read('not-accepted/src/math.extra.test.ts'), wrongDraft);
  assert.deepEqual(fs.readdirSync(path.join(out, 'tests/src')), ['double.test.ts']);

  const summary = read('summary.md');
  assert.match(summary, /- Result: 1 passed, 1 not accepted, 1 not started/);
  assert.ok(summary.includes('| `src/double.ts` | passed | 0 of 3 → 3 of 3 | 2 of 2 | `src/double.test.ts` | [files/01-src-double](files/01-src-double/) |'), summary);
  assert.ok(summary.includes('| `src/math.ts` | not accepted | 1 of 3 → 3 of 3 | not measured | `src/math.extra.test.ts` |'), summary);
  assert.match(summary, /## Not started\n\n- `src\/ids\.ts`: no draft for this file/);

  const details = read('files/01-src-double/summary.md');
  assert.match(details, /- Changed lines: tests run 3 of 3 executable line\(s\)/);
  assert.match(details, /- Mutation testing of the changed lines: score 100%/);
});

test('ветка, пробный режим: план без запуска моделей и без готовых тестов', () => {
  const dir = gitProject();
  fs.writeFileSync(path.join(dir, 'src/double.ts'), 'export function double(n: number): number {\n  return n * 2;\n}\n');
  // компонент в проекте, где нет react-dom: рендерить нечем, в очередь не идёт
  fs.writeFileSync(path.join(dir, 'src/Badge.tsx'), 'export const Badge = ({ text }: { text: string }) => <span>{text}</span>;\n');
  const out = fixtureDir({});

  const res = cover('--repo', dir, '--base', 'HEAD', '--dry-run', '--out', out);

  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /Нужны тесты \(1\):\n {2}src\/double\.ts/);
  assert.match(res.stdout, /src\/Badge\.tsx — React component: `react-dom` is not installed, so a test has nothing to render it with/);
  assert.match(res.stdout, /Пробный режим: к работе готово файлов 1 из 1, не начато 0\. Модели не вызывались\./);
  const request = fs.readFileSync(path.join(out, 'files/01-src-double/writer-request.md'), 'utf8');
  assert.match(request, /`src\/double\.ts` is new in this branch, so the scope is the whole file\./);
  assert.equal(fs.existsSync(path.join(out, 'tests')), false);
  assert.match(fs.readFileSync(path.join(out, 'summary.md'), 'utf8'), /\| `src\/double\.ts` \| planned \| 0 of 3 \|/);
});

test('ветка: понятный отказ вместо трассировки, когда базовой ветки нет или файл не менялся', () => {
  const dir = gitProject();
  const missing = cover('--repo', dir, '--base', 'no-such-branch', '--dry-run');
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /^Не найдена общая точка с "no-such-branch"/);

  const limit = cover('--repo', dir, '--base', 'HEAD', '--max-files', 'all', '--dry-run');
  assert.equal(limit.status, 2);
  assert.match(limit.stderr, /--max-files: нужно целое число больше нуля, получено "all"/);

  const unchanged = cover('--repo', dir, '--base', 'HEAD', '--target', 'src/math.ts', '--dry-run');
  assert.equal(unchanged.status, 2, unchanged.stdout + unchanged.stderr);
  assert.match(unchanged.stderr, /Файл src\/math\.ts не менялся относительно HEAD\./);
});
