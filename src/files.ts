// TestDuel — which target project files count as sources and tests.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const SOURCE_RE = /\.[cm]?[jt]sx?$/;
export const TEST_RE = /[.-](test|spec|bench)\.[cm]?[jt]sx?$|(^|\/)__tests__\//;

// Files git sees (tracked + untracked, but not ignored). null — the directory is not under git.
export function listGitFiles(projectDir: string): string[] | null {
  const res = spawnSync('git', ['-C', projectDir, 'ls-files', '-co', '--exclude-standard', '-z'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (res.error || res.status !== 0) return null;
  const files = res.stdout.split('\0').filter(Boolean);
  return files.length > 0 ? files : null;
}

// Project files without node_modules; outside git — a directory walk.
export function listFiles(projectDir: string): string[] {
  const tracked = listGitFiles(projectDir);
  if (tracked) return tracked.filter((f) => !f.split('/').includes('node_modules'));
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const entry of fs.readdirSync(path.join(projectDir, rel), { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) out.push(child);
    }
  };
  walk('');
  return out;
}

export type FileKind = 'logic' | 'io' | 'hook' | 'ui';

const IO_RE = /\b(window|document|navigator|localStorage|sessionStorage|fetch|XMLHttpRequest|WebSocket)\b|from\s+['"]axios['"]/;
// closing or self-closing tag, fragment: unlike `<T>` this can only be markup
const JSX_RE = /<\/[A-Za-z][\w.]*\s*>|\/>|<>/;

// What kind of file: it determines what to test it with. A .tsx may also hold plain code (store, utilities).
export function classify(file: string, source: string): FileKind {
  if (/\.[cm]?[jt]sx$/.test(file) && JSX_RE.test(source)) return 'ui';
  if (/(^|\/)use[A-Z][^/]*$/.test(file) || /from\s+['"]react['"]/.test(source)) return 'hook';
  return IO_RE.test(source) ? 'io' : 'logic';
}
