// Shared by the orchestrator tests: a copy of sample-project and stub models. No API requests are made.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';
import type { CallReviewerOptions, CallWriterOptions, ResponseToFinding, ReviewerVerdict, SuspectedDefect, TestFile, WriterOutput } from '../src/types.ts';

const root = path.join(path.dirname(url.fileURLToPath(import.meta.url)), '..');
export const sampleProject = path.join(root, 'sample-project');
export const goodTest = fs.readFileSync(path.join(sampleProject, 'src/math.test.ts'), 'utf8');

export function projectCopy(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'testduel-fixture-'));
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ['src', 'package.json', 'tsconfig.json', 'vitest.config.ts', 'stryker.config.json']) {
    fs.cpSync(path.join(sampleProject, name), path.join(dir, name), { recursive: true });
  }
  fs.symlinkSync(path.join(sampleProject, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  return dir;
}

// The writer returns the drafts in turn (the last one repeats) and remembers what it was called with.
export type Draft = TestFile & { suspected_defects?: SuspectedDefect[]; replies?: ResponseToFinding[] };

export function stubWriter(...drafts: Draft[]) {
  const calls: CallWriterOptions[] = [];
  const callWriter = async (o: CallWriterOptions): Promise<WriterOutput> => {
    calls.push(o);
    const reply = { phase: o.phase, target: o.target, test_intent: null, response_to_findings: [] };
    if (o.phase === 'plan') return { ...reply, files: [], suspected_defects: [] };
    const n = calls.filter((c) => c.phase === 'code').length;
    const { suspected_defects = [], replies = [], ...file } = drafts[Math.min(n, drafts.length) - 1];
    return { ...reply, response_to_findings: replies, files: [{ ...file, operation: 'upsert' }], suspected_defects };
  };
  return { callWriter, calls };
}

// A review request in which every part the prompt is built from carries its own mark: a reviewer module that drops
// one of them on the way to the model sends a request without that mark.
export const reviewMarks = ['RULES-MARK', 'TARGET-MARK', 'SOURCE-MARK', 'TEST-MARK', 'CONTEXT-MARK', 'CHECKS-MARK', 'DEFECT-MARK', 'OBJECTION-MARK', 'FINDING-MARK', 'PREVIOUS-MARK'];
export function markedReview(): CallReviewerOptions {
  return {
    phase: 'code_review', target: 'src/TARGET-MARK.ts', targetSource: 'SOURCE-MARK', testCode: 'TEST-MARK', rules: 'RULES-MARK', model: 'stub',
    context: 'CONTEXT-MARK',
    runResult: {
      target: 'src/math.ts', stage: 'fast', tests_pass: true, flaky: false,
      coverage: { target_line: 100, target_branch: 100, target_funcs: 100 }, mutation: null,
      raw: { vitest_runs: [0], stryker_exit: null },
      repo_checks: { format: 'applied', types: { status: 'ok', problems: [] }, lint: { status: 'skipped', reason: 'CHECKS-MARK', problems: [] } },
    },
    suspectedDefects: [{ title: 'DEFECT-MARK', test_name: 'does x', contract: 'C', observed: 'O', test_code: 'it()', run_failure: null }],
    writerObjections: [{ issue: 'no test for zero', rationale: 'OBJECTION-MARK' }],
    previousFindings: [{ id: 'F1', severity: 'major', rule: 'cases', location: 'a.test.ts', issue: 'FINDING-MARK', evidence: [], suggestion: '' }],
    previousTest: 'PREVIOUS-MARK',
  };
}

export const approvingReviewer = async (o: CallReviewerOptions): Promise<ReviewerVerdict> => (
  { phase: o.phase, verdict: 'approve', summary: 'ok', findings: [] }
);

export function recordingReviewer() {
  const calls: CallReviewerOptions[] = [];
  const callReviewer = (o: CallReviewerOptions): Promise<ReviewerVerdict> => {
    calls.push(o);
    return approvingReviewer(o);
  };
  return { callReviewer, calls };
}

// A directory with the given files (not a git repository).
export function fixtureDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'testduel-fixture-'));
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

export function git(dir: string, ...args: string[]): string {
  const res = spawnSync('git', ['-C', dir, '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout;
}

// A copy of sample-project as a separate git repository with a single commit.
export function gitProject(files: Record<string, string> = {}): string {
  const dir = projectCopy({ '.gitignore': 'node_modules\n', ...files });
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

// Everything a run could leave behind in someone else's repository.
export function footprint(dir: string): string {
  return git(dir, 'status', '--porcelain', '--ignored') + fs.readdirSync(dir).sort().join(',');
}
