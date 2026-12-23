// Repository checks with fake prettier and eslint (output formats as in the real ones).
// Run without Docker: the fake tools sit in the fixture's node_modules on the host.
process.env.TESTDUEL_ISOLATION = 'process';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { evaluateGates } from '../src/gates.ts';
import { runTarget } from '../src/orchestrator.ts';
import { describeChecks, detectRepoTools, runRepoChecks } from '../src/repo-checks.ts';
import { createWorkspace } from '../src/sandbox.ts';
import type { CallReviewerOptions, ReviewerVerdict, RunResult } from '../src/types.ts';
import { fixtureDir, projectCopy, sampleProject, stubWriter } from './helpers.ts';

// prettier --write <file>: strips trailing whitespace; a file with the SYNTAX marker "fails to parse".
const fakePrettier = `#!/usr/bin/env node
const fs = require('node:fs');
const file = process.argv.at(-1);
const text = fs.readFileSync(file, 'utf8');
if (text.includes('SYNTAX')) { console.error('[error] ' + file + ': SyntaxError: Unexpected token'); process.exit(2); }
fs.writeFileSync(file, text.replace(/[ \\t]+$/gm, ''));
console.log(file + ' 12ms');
`;

// eslint --fix --format json <file>: fixes var → let, complains about console.log (error) and TODO (warning).
const fakeEslint = `#!/usr/bin/env node
const fs = require('node:fs');
const file = process.argv.at(-1);
const filePath = require('node:path').resolve(file);
console.error('(node:1) ExperimentalWarning: Importing JSON modules is an experimental feature');
let text = fs.readFileSync(file, 'utf8');
if (text.includes('CRASH')) { console.error('Oops! Something went wrong! :('); process.exit(2); }
if (file.includes('ignored')) {
  console.log(JSON.stringify([{ filePath, messages: [{ ruleId: null, fatal: false, severity: 1, message: 'File ignored because of a matching ignore pattern. Use "--no-ignore" to disable file ignore settings or use "--no-warn-ignored" to suppress this warning.', nodeType: null }], errorCount: 0, warningCount: 1 }]));
  process.exit(0);
}
text = text.replace(/\\bvar /g, 'let ');
fs.writeFileSync(file, text);
const messages = [];
text.split('\\n').forEach((line, i) => {
  if (line.includes('console.log')) messages.push({ ruleId: 'no-console', severity: 2, message: 'Unexpected console statement.', line: i + 1, column: line.indexOf('console') + 1 });
  if (line.includes('TODO')) messages.push({ ruleId: 'no-warning-comments', severity: 1, message: 'Unexpected todo comment.', line: i + 1, column: 1 });
});
console.log(JSON.stringify([{ filePath, messages, errorCount: messages.filter((m) => m.severity === 2).length }]));
process.exit(messages.some((m) => m.severity === 2) ? 1 : 0);
`;

function withBins(dir: string, nodeModules = path.join(dir, 'node_modules')): string {
  fs.mkdirSync(path.join(nodeModules, '.bin'), { recursive: true });
  for (const [name, source] of [['prettier', fakePrettier], ['eslint', fakeEslint]]) {
    fs.writeFileSync(path.join(nodeModules, '.bin', name), source, { mode: 0o755 });
  }
  return dir;
}

const configured = { '.prettierrc': '{}', 'eslint.config.js': 'export default [];' };

function check(files: Record<string, string>, testPath: string, content: string) {
  const ws = createWorkspace(withBins(fixtureDir({ 'package.json': '{}', ...files })));
  try {
    fs.mkdirSync(path.dirname(path.join(ws.dir, testPath)), { recursive: true });
    fs.writeFileSync(path.join(ws.dir, testPath), content);
    return { checks: runRepoChecks(ws, testPath), after: fs.readFileSync(path.join(ws.dir, testPath), 'utf8') };
  } finally {
    ws.dispose();
  }
}

test('the formatter and autofixes change the file; linter errors block, warnings do not', () => {
  const { checks, after } = check(configured, 'src/a.test.ts', 'var x = 1;   \n// TODO later\nconsole.log(x);\n');

  assert.equal(after, 'let x = 1;\n// TODO later\nconsole.log(x);\n');
  assert.equal(checks.format, 'applied');
  assert.deepEqual(checks.lint, { status: 'failed', problems: [{ line: 3, column: 1, code: 'no-console', message: 'Unexpected console statement.' }] });
  assert.equal(checks.types.status, 'skipped'); // the fixture has no tsconfig.json

  const run = { tests_pass: true, flaky: false, stage: 'fast', coverage: null, mutation: null, raw: {}, repo_checks: checks } as unknown as RunResult;
  assert.deepEqual(evaluateGates({ runResult: run }).blocking_failures, ['lint_ok']);
});

test('a clean file passes, and the report shows it', () => {
  const { checks, after } = check(configured, 'src/a.test.ts', 'let x = 1;\n');
  assert.equal(after, 'let x = 1;\n');
  assert.equal(describeChecks(checks), "types not checked (the repository has no TypeScript configuration); lint ok; already matches the repository's Prettier");
});

test('a file excluded by the project linter settings is not checked and does not block', () => {
  const { checks } = check(configured, 'src/ignored.test.ts', 'console.log(1);\n');
  assert.deepEqual(checks.lint, { status: 'skipped', reason: "the repository's ESLint configuration ignores this file", problems: [] });
});

test('a tool is installed but not configured: the check is not imposed', () => {
  const { checks, after } = check({}, 'src/a.test.ts', 'var x = 1;   \nconsole.log(x);\n');
  assert.equal(after, 'var x = 1;   \nconsole.log(x);\n');
  assert.equal(checks.format, 'skipped');
  assert.equal(checks.lint.reason, 'the repository has no ESLint configuration');
});

test('a crash of the linter or formatter itself is not reported as an error in the test', () => {
  const crashed = check(configured, 'src/a.test.ts', '// CRASH\n').checks;
  assert.equal(crashed.lint.status, 'skipped');
  assert.match(crashed.lint.reason ?? '', /ESLint did not produce a report: .*Oops! Something went wrong/);

  assert.equal(check(configured, 'src/a.test.ts', '// SYNTAX   \n').checks.format, 'skipped');
});

test('which checks the project has', () => {
  assert.deepEqual(detectRepoTools(sampleProject, path.join(sampleProject, 'node_modules')), { prettier: false, eslint: false, tsc: true });
  const dir = withBins(fixtureDir({ 'package.json': '{"prettier": {}, "eslintConfig": {}}' }));
  assert.deepEqual(detectRepoTools(dir, path.join(dir, 'node_modules')), { prettier: true, eslint: true, tsc: false });
});

test('the text after the project formatter becomes the test: the reviewer sees it, and it goes into the result', async () => {
  // node_modules sample-project plus a fake prettier
  const projectDir = projectCopy({ '.prettierrc': '{}' });
  const real = path.join(sampleProject, 'node_modules');
  const nodeModules = path.join(projectDir, 'node_modules');
  fs.rmSync(nodeModules);
  fs.mkdirSync(path.join(nodeModules, '.bin'), { recursive: true });
  for (const entry of fs.readdirSync(real)) if (entry !== '.bin') fs.symlinkSync(path.join(real, entry), path.join(nodeModules, entry));
  for (const bin of fs.readdirSync(path.join(real, '.bin'))) fs.symlinkSync(path.join(real, '.bin', bin), path.join(nodeModules, '.bin', bin));
  fs.writeFileSync(path.join(nodeModules, '.bin', 'prettier'), fakePrettier, { mode: 0o755 });

  const draft = "import { it, expect } from 'vitest';   \nimport { clamp } from './math';\n\nit('keeps the lower bound', () => { expect(clamp(5, 5, 10)).toBe(5); });  \n";
  const formatted = draft.replace(/[ \t]+$/gm, '');
  const reviewed: CallReviewerOptions[] = [];
  const callReviewer = async (o: CallReviewerOptions): Promise<ReviewerVerdict> => {
    reviewed.push(o);
    return { phase: o.phase, verdict: 'request_changes', summary: 'stop here', findings: [] };
  };
  const { callWriter } = stubWriter({ path: 'src/math.test.ts', content: draft });
  const res = await runTarget({ callWriter, callReviewer }, { projectDir, target: 'src/math.ts', writerRules: '', reviewerRules: '', maxRounds: 1 });

  assert.equal(reviewed.find((c) => c.phase === 'code_review')?.testCode, formatted);
  assert.equal(res.finalTest, formatted);
  assert.equal(res.finalRun?.repo_checks?.format, 'applied');
  assert.equal(res.finalRun?.repo_checks?.types.status, 'ok');
});
