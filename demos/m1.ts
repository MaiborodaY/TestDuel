// TestDuel — M1 демо (без LLM). Запуск: npm run m1  (или npx tsx demos/m1.ts)
import path from 'node:path';
import url from 'node:url';
import fs from 'node:fs';
import { runSandbox } from '../src/sandbox.ts';
import type { TestFile } from '../src/types.ts';

const __dirname = path.join(path.dirname(url.fileURLToPath(import.meta.url)), '..'); // корень проекта
const projectDir = path.join(__dirname, 'sample-project');

const mockWriterTest: TestFile = {
  path: 'src/math.test.ts',
  content: `import { describe, it, expect } from 'vitest';
import { sum } from './math';

describe('sum (mocked writer)', () => {
  it('returns 0 for an empty array', () => { expect(sum([])).toBe(0); });
  it('adds positive numbers', () => { expect(sum([1, 2, 3])).toBe(6); });
});
`,
};

console.log('TestDuel M1 — запускаю sandbox (без LLM)...\n');
const result = runSandbox({ projectDir, targetFile: 'src/math.ts', testFile: mockWriterTest });

const outPath = path.join(__dirname, 'runs', 'm1-run_result.json');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(result, null, 2));

console.log(JSON.stringify(result, null, 2));
console.log('\nСохранено -> runs/m1-run_result.json');
