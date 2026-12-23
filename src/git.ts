// TestDuel — reads the git state of the target repository. Read-only commands only.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export type LineRange = [start: number, end: number];

function git(dir: string, args: string[]): string | null {
  const res = spawnSync('git', ['-C', dir, '-c', 'core.quotePath=false', ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return res.error || res.status !== 0 ? null : res.stdout;
}

export interface GitInfo {
  branch: string | null;
  commit: string | null;
  dirty: boolean;
}

export function gitInfo(dir: string): GitInfo | null {
  const commit = git(dir, ['rev-parse', '--short', 'HEAD'])?.trim();
  if (!commit) return null;
  return {
    commit,
    branch: git(dir, ['branch', '--show-current'])?.trim() || null,
    dirty: (git(dir, ['status', '--porcelain', '--', '.'])?.trim() ?? '') !== '',
  };
}

export function mergeRanges(ranges: LineRange[]): LineRange[] {
  const out: LineRange[] = [];
  for (const [s, e] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

export function toRanges(lines: number[]): LineRange[] {
  return mergeRanges(lines.map((l) => [l, l]));
}

export const overlaps = (a: LineRange, ranges: LineRange[]): boolean => ranges.some(([s, e]) => a[0] <= e && a[1] >= s);

// "12-20, 34" for reports and model hints.
export function formatRanges(list: LineRange[], max = 20): string {
  return list.slice(0, max).map(([s, e]) => (s === e ? `${s}` : `${s}-${e}`)).join(', ') + (list.length > max ? ', …' : '');
}

// Parses `git diff --unified=0`: file → ranges of added and changed lines in the new version.
export function parseDiff(text: string): Map<string, LineRange[]> {
  const files = new Map<string, LineRange[]>();
  let current: LineRange[] | null = null;
  let previous = '';
  for (const line of text.split('\n')) {
    // a file header is only the "--- " / "+++ " pair: an added line of code may also start with "+++ "
    const header = line.startsWith('+++ ') && previous.startsWith('--- ');
    previous = line;
    if (header) {
      const name = line.slice(4).replace(/\t.*$/, '');
      current = null;
      if (name.startsWith('b/')) {
        current = [];
        files.set(name.slice(2), current);
      }
      continue;
    }
    const hunk = current && /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && current) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      if (count > 0) current.push([start, start + count - 1]);
    }
  }
  for (const [file, ranges] of files) {
    if (ranges.length === 0) files.delete(file); // deletions only
  }
  return files;
}

export interface Changes {
  mergeBase: string;
  files: Map<string, LineRange[]>;
}

// What changed in the working tree relative to the fork point from base (as in a pull request),
// including uncommitted and new files.
export function changedLines(dir: string, base: string): Changes {
  const mergeBase = git(dir, ['merge-base', base, 'HEAD'])?.trim();
  if (!mergeBase) throw new Error(`No common ancestor with "${base}": check that the branch exists locally (git fetch).`);
  const diff = git(dir, ['diff', '--no-color', '--no-ext-diff', '--unified=0', '--relative', '--src-prefix=a/', '--dst-prefix=b/', mergeBase, '--']);
  if (diff === null) throw new Error('git diff failed.');
  const files = parseDiff(diff);
  for (const file of (git(dir, ['ls-files', '-o', '--exclude-standard', '-z']) ?? '').split('\0').filter(Boolean)) {
    try {
      const lines = fs.readFileSync(path.join(dir, file), 'utf8').replace(/\n$/, '').split('\n').length; // without the empty "line" after the last newline
      files.set(file, [[1, lines]]);
    } catch { /* a directory or an unreadable file */ }
  }
  return { mergeBase: mergeBase.slice(0, 9), files };
}
