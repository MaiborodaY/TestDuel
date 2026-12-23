// TestDuel — какие файлы целевого проекта считать исходниками и тестами.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const SOURCE_RE = /\.[cm]?[jt]sx?$/;
export const TEST_RE = /[.-](test|spec|bench)\.[cm]?[jt]sx?$|(^|\/)__tests__\//;

// Файлы, которые видит git (tracked + untracked, но не ignored). null — каталог не под git.
export function listGitFiles(projectDir: string): string[] | null {
  const res = spawnSync('git', ['-C', projectDir, 'ls-files', '-co', '--exclude-standard', '-z'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (res.error || res.status !== 0) return null;
  const files = res.stdout.split('\0').filter(Boolean);
  return files.length > 0 ? files : null;
}

// Файлы проекта без node_modules; вне git — обход каталога.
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
// закрывающий или самозакрывающийся тег, фрагмент: в отличие от `<T>` это только разметка
const JSX_RE = /<\/[A-Za-z][\w.]*\s*>|\/>|<>/;

// Что за файл: от этого зависит, чем его тестировать. В .tsx бывает и обычный код (хранилище, утилиты).
export function classify(file: string, source: string): FileKind {
  if (/\.[cm]?[jt]sx$/.test(file) && JSX_RE.test(source)) return 'ui';
  if (/(^|\/)use[A-Z][^/]*$/.test(file) || /from\s+['"]react['"]/.test(source)) return 'hook';
  return IO_RE.test(source) ? 'io' : 'logic';
}
