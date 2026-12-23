import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lineHits, lineTotals, parseCoverageFinal } from '../src/coverage.ts';

const loc = (start: number, end: number) => ({ start: { line: start, column: 0 }, end: { line: end, column: 1 } });
const json = {
  '/work/src/a.ts': {
    path: '/work/src/a.ts',
    // 1: a called function on lines 1-6; inside it an unexecuted branch 3-4 and an executed line 5
    statementMap: { 0: loc(1, 6), 1: loc(3, 4), 2: loc(5, 5), 3: loc(5, 5) },
    s: { 0: 2, 1: 0, 2: 0, 3: 7 },
    fnMap: { 0: { name: 'used', decl: loc(1, 1), loc: loc(1, 6) }, 1: { name: 'unused', decl: loc(8, 8), loc: loc(8, 9) } },
    f: { 0: 2, 1: 0 },
  },
  '/elsewhere/b.ts': { path: '/elsewhere/b.ts', statementMap: {}, s: {}, fnMap: {}, f: {} },
};

test('a line is judged by the narrowest statement, not the enclosing one', () => {
  const files = parseCoverageFinal(json, '/work');
  assert.deepEqual([...files.keys()], ['src/a.ts']);
  const cov = files.get('src/a.ts')!;
  assert.equal(lineHits(cov, 2), 2);    // only the outer statement
  assert.equal(lineHits(cov, 4), 0);    // inside an unexecuted branch, although the function was called
  assert.equal(lineHits(cov, 5), 7);    // two statements on the line: one executed is enough
  assert.equal(lineHits(cov, 7), null); // not executable
  assert.deepEqual(lineTotals(cov), { total: 3, covered: 2 });
  assert.deepEqual(cov.functions.map((f) => [f.name, f.line, f.endLine, f.count]), [['used', 1, 6, 2], ['unused', 8, 9, 0]]);
});
