// TestDuel — разбор coverage-final.json (формат istanbul, его пишет и v8-провайдер vitest).
import { toRanges } from './git.ts';
import type { LineRange } from './git.ts';

export interface FunctionCoverage {
  name: string;
  line: number;
  endLine: number;
  count: number;
}

export interface FileCoverage {
  statements: { start: number; end: number; count: number }[];
  functions: FunctionCoverage[];
  lines: Map<number, number>; // строка начала statement → сколько раз выполнялась (как считает istanbul)
}

export function parseCoverageFinal(json: Record<string, any>, root: string): Map<string, FileCoverage> {
  const prefix = root.endsWith('/') ? root : `${root}/`;
  const out = new Map<string, FileCoverage>();
  for (const data of Object.values(json)) {
    const file = String(data.path).replace(/\\/g, '/');
    if (!file.startsWith(prefix)) continue;
    const statements = Object.entries<any>(data.statementMap ?? {}).map(([id, loc]) => ({
      start: loc.start.line, end: loc.end.line ?? loc.start.line, count: data.s?.[id] ?? 0,
    }));
    const lines = new Map<number, number>();
    for (const s of statements) lines.set(s.start, Math.max(lines.get(s.start) ?? 0, s.count));
    const functions = Object.entries<any>(data.fnMap ?? {}).map(([id, fn]) => ({
      name: fn.name, line: fn.loc?.start.line ?? fn.decl.start.line, endLine: fn.loc?.end.line ?? fn.decl.end.line, count: data.f?.[id] ?? 0,
    }));
    out.set(file.slice(prefix.length), { statements, functions, lines });
  }
  return out;
}

// Сколько раз выполнялась строка: по самому узкому statement, который её содержит.
// null — строка не исполняемая (комментарий, тип, пустая).
export function lineHits(cov: FileCoverage, line: number): number | null {
  let best: { size: number; count: number } | null = null;
  for (const s of cov.statements) {
    if (line < s.start || line > s.end) continue;
    const size = s.end - s.start;
    if (!best || size < best.size) best = { size, count: s.count };
    else if (size === best.size) best.count = Math.max(best.count, s.count);
  }
  return best ? best.count : null;
}

export function lineTotals(cov: FileCoverage): { total: number; covered: number } {
  let covered = 0;
  for (const count of cov.lines.values()) if (count > 0) covered++;
  return { total: cov.lines.size, covered };
}

export interface RangeCoverage {
  executable: number; // исполняемых строк в заданных диапазонах
  covered: number;    // из них выполнялась хотя бы раз
  uncovered: LineRange[];
}

// Покрытие заданных строк файла (в режиме ветки — изменённых).
export function rangeCoverage(cov: FileCoverage, ranges: LineRange[]): RangeCoverage {
  const missed: number[] = [];
  let executable = 0;
  let covered = 0;
  const last = Math.max(0, ...cov.statements.map((s) => s.end));
  for (const [start, end] of ranges) {
    for (let line = start; line <= Math.min(end, last); line++) {
      const hits = lineHits(cov, line);
      if (hits === null) continue;
      executable++;
      if (hits > 0) covered++;
      else missed.push(line);
    }
  }
  return { executable, covered, uncovered: toRanges(missed) };
}
