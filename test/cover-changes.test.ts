// The whole cover command in branch mode, without models (--drafts): from comparison with the base to the overall summary.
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

test('branch: a queue of changed files, a test for each, a failure on one does not stop the rest', () => {
  const dir = gitProject();
  // in the branch: a new function in an old file and two new files; ready tests for only two of the three
  fs.appendFileSync(path.join(dir, 'src/math.ts'), '\nexport function isEven(n: number): boolean {\n  return n % 2 === 0;\n}\n');
  fs.writeFileSync(path.join(dir, 'src/double.ts'), 'export function double(n: number): number {\n  return n * 2;\n}\n');
  fs.writeFileSync(path.join(dir, 'src/ids.ts'), 'export function nextId(n: number): number {\n  return n + 1;\n}\n');
  const drafts = fixtureDir({ 'src/double.test.ts': goodDraft, 'src/math.extra.test.ts': wrongDraft });
  const out = fixtureDir({});
  const before = footprint(dir);

  const res = cover('--repo', dir, '--base', 'HEAD', '--drafts', drafts, '--out', out);
  const log = res.stdout;

  assert.equal(footprint(dir), before, 'the repository is untouched');
  assert.equal(res.status, 1, log + res.stderr); // not everything passed
  assert.match(log, /Need tests \(3\):\n {2}src\/double\.ts — changed lines without tests: 3 of 3\n {2}src\/ids\.ts — changed lines without tests: 3 of 3\n {2}src\/math\.ts — changed lines without tests: 2 of 3\n/);
  assert.match(log, /\[2\/3\] src\/ids\.ts[\s\S]*no draft for this file: expected .*src\/ids\.test\.ts[\s\S]*\[3\/3\] src\/math\.ts/);
  assert.match(log, /Total files 3: passed the checks 1, did not pass 1, not started 1\./);

  // a passing test goes under tests/ at its repository path; a failing one does not get there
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

  // the same result as pages for a person: an index over the files and a report for each file that got a result
  assert.ok(log.includes(`Report to open in a browser: ${path.join(out, 'report.html')}\n`), log);
  assert.ok(log.includes(`Report to open in a browser: ${path.join(out, 'files/01-src-double/report.html')}\n`), log);
  const index = read('report.html');
  assert.match(index, /Some files need a look<\/span> <span>3 files in this run\.<\/span>/);
  assert.match(index, /<td><code>src\/double\.ts<\/code><\/td><td><span class="chip good small">.*?Passed<\/span><\/td><td class="num">1<\/td>/);
  assert.ok(index.includes('<a href="files/01-src-double/report.html">report</a>'), index);
  assert.match(index, /Not started<\/span><span class="where">no draft for this file/);
  const page = read('files/01-src-double/report.html');
  assert.match(page, /<div class="label">Changed lines run<\/div><div class="value">3 of 3<\/div><div class="sub">was 0 of 3<\/div>/);
  // what the pages are built from besides the result is saved with it
  const meta = JSON.parse(read('files/01-src-double/result.json')).meta;
  // the baseline is the file as the check before the run leaves it: an empty test that imports the module runs its first line
  assert.deepEqual({ ...meta, generatedAt: null }, { draft: true, notes: [], generatedAt: null, models: null, baseline: { line: 33.33, branch: 100, changed: { covered: 0, executable: 3 } } });
  assert.ok(!Number.isNaN(Date.parse(meta.generatedAt)), meta.generatedAt);
  const saved = JSON.parse(read('index.json'));
  assert.deepEqual(saved.rows.map((row: { file: string; status: string; dir: string | null }) => [row.file, row.status, row.dir]),
    [['src/double.ts', 'accepted', 'files/01-src-double'], ['src/ids.ts', 'blocked', null], ['src/math.ts', 'not_accepted', 'files/03-src-math']]);
  assert.deepEqual(saved.leftOut, []);

  // and the pages can be rebuilt later from what the run saved: the same pages, the file that was not started included
  fs.rmSync(path.join(out, 'files/01-src-double/report.html'));
  fs.rmSync(path.join(out, 'report.html'));
  const rebuilt = spawnSync(path.join(root, 'node_modules/.bin/tsx'), ['run-report.ts', out], { cwd: root, encoding: 'utf8' });
  assert.equal(rebuilt.status, 0, rebuilt.stdout + rebuilt.stderr);
  assert.equal(read('files/01-src-double/report.html'), page);
  assert.equal(read('report.html'), index);
});

test('one file: the result folder holds the test, the summary and the page, and the repository is untouched', () => {
  const draft = fixtureDir({ 'clamp.test.ts': "import { it, expect } from 'vitest';\nimport { clamp } from './math';\n\nit('keeps a value inside the range', () => {\n  expect(clamp(5, 0, 10)).toBe(5);\n});\n" });
  const dir = gitProject();
  const out = fixtureDir({});
  const before = footprint(dir);

  const res = cover('--repo', dir, '--target', 'src/math.ts', '--draft', path.join(draft, 'clamp.test.ts'), '--out', out);

  assert.equal(footprint(dir), before, 'the repository is untouched');
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const read = (name: string): string => fs.readFileSync(path.join(out, name), 'utf8');
  // the file's existing tests are there already, so the new one goes next to them
  assert.equal(read('src/math.extra.test.ts'), fs.readFileSync(path.join(draft, 'clamp.test.ts'), 'utf8'));
  assert.ok(res.stdout.includes(`Report to open in a browser: ${path.join(out, 'report.html')}\n`), res.stdout);
  assert.match(res.stdout, /\nRESULT: the test pass(es, but some mutants were not detected|ed the checks)/);

  const saved = JSON.parse(read('result.json'));
  assert.equal(saved.outcome, 'accepted');
  assert.equal(saved.meta.draft, true);
  assert.equal(saved.meta.models, null);
  // the target before the new test, as the existing tests leave it
  assert.equal(typeof saved.meta.baseline.line, 'number');
  assert.equal(typeof saved.meta.baseline.branch, 'number');
  assert.equal(saved.meta.baseline.changed, null);

  const page = read('report.html');
  assert.match(page, /<h1><code>src\/math\.ts<\/code><\/h1>/);
  assert.match(page, /Draft mode: the test was taken from a file; no model wrote or reviewed it\./);
  assert.ok(page.includes(`<div class="label">Line coverage</div><div class="value">${saved.finalRun.coverage.target_line}%</div><div class="sub">was ${saved.meta.baseline.line}% before</div>`), page.slice(0, 3000));
  assert.match(read('summary.md'), /^# TestDuel: tests for `src\/math\.ts`\n\n> Draft mode: /);
});

test('a round limit that is not a whole number above zero is refused at once', () => {
  for (const value of ['4x', '0', '2.5', '-1', '']) {
    const res = cover('--repo', sampleProject, '--target', 'src/math.ts', `--max-rounds=${value}`);
    assert.equal(res.status, 2, value);
    assert.ok(res.stderr.includes(`--max-rounds: expected an integer greater than zero, got "${value}".`), res.stderr);
    assert.equal(res.stdout, '');
  }
});

test('branch, dry run: a plan without running models and without ready tests', () => {
  const dir = gitProject();
  fs.writeFileSync(path.join(dir, 'src/double.ts'), 'export function double(n: number): number {\n  return n * 2;\n}\n');
  // a component in a project without react-dom: nothing to render it with, so it is not queued
  fs.writeFileSync(path.join(dir, 'src/Badge.tsx'), 'export const Badge = ({ text }: { text: string }) => <span>{text}</span>;\n');
  const out = fixtureDir({});

  const res = cover('--repo', dir, '--base', 'HEAD', '--dry-run', '--out', out);

  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /Need tests \(1\):\n {2}src\/double\.ts/);
  assert.match(res.stdout, /src\/Badge\.tsx — React component: `react-dom` is not installed, so a test has nothing to render it with/);
  assert.match(res.stdout, /Dry run: files ready for work 1 of 1, not started 0\. No models were called\./);
  const request = fs.readFileSync(path.join(out, 'files/01-src-double/writer-request.md'), 'utf8');
  assert.match(request, /`src\/double\.ts` is new in this branch, so the scope is the whole file\./);
  assert.equal(fs.existsSync(path.join(out, 'tests')), false);
  assert.equal(fs.existsSync(path.join(out, 'report.html')), false); // nothing ran, so there is nothing to report
  assert.match(fs.readFileSync(path.join(out, 'summary.md'), 'utf8'), /\| `src\/double\.ts` \| planned \| 0 of 3 \|/);
});

test('branch: a clear refusal instead of a stack trace when the base branch is missing or the file has not changed', () => {
  const dir = gitProject();
  const missing = cover('--repo', dir, '--base', 'no-such-branch', '--dry-run');
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /^No common ancestor with "no-such-branch"/);

  const limit = cover('--repo', dir, '--base', 'HEAD', '--max-files', 'all', '--dry-run');
  assert.equal(limit.status, 2);
  assert.match(limit.stderr, /--max-files: expected an integer greater than zero, got "all"/);

  const unchanged = cover('--repo', dir, '--base', 'HEAD', '--target', 'src/math.ts', '--dry-run');
  assert.equal(unchanged.status, 2, unchanged.stdout + unchanged.stderr);
  assert.match(unchanged.stderr, /File src\/math\.ts has not changed relative to HEAD\./);
});
