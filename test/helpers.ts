// Общее для тестов оркестратора: копия sample-project и модели-заглушки. Запросов к API нет.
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

// Writer отдаёт drafts по очереди (последний повторяется) и запоминает, с чем его вызывали.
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

// Каталог с заданными файлами (не git).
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

// Копия sample-project как отдельный git-репозиторий с одним коммитом.
export function gitProject(files: Record<string, string> = {}): string {
  const dir = projectCopy({ '.gitignore': 'node_modules\n', ...files });
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

// Всё, что прогон мог бы оставить в чужом репозитории.
export function footprint(dir: string): string {
  return git(dir, 'status', '--porcelain', '--ignored') + fs.readdirSync(dir).sort().join(',');
}
