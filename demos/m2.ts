// TestDuel — M2 демо: ворота к run_result (без LLM). Запуск: npm run m2
import path from 'node:path';
import url from 'node:url';
import { runSandbox } from '../src/sandbox.ts';
import { evaluateGates, DEFAULT_GATES } from '../src/gates.ts';
import type { TestFile, GatesConfig } from '../src/types.ts';

const __dirname = path.join(path.dirname(url.fileURLToPath(import.meta.url)), '..'); // корень проекта
const projectDir = path.join(__dirname, 'sample-project');

const mockTest: TestFile = {
  path: 'src/math.test.ts',
  content: `import { describe, it, expect } from 'vitest';
import { sum } from './math';

describe('sum (mocked writer)', () => {
  it('returns 0 for an empty array', () => { expect(sum([])).toBe(0); });
  it('adds positive numbers', () => { expect(sum([1, 2, 3])).toBe(6); });
});
`,
};

console.log('TestDuel M2 — прогон sandbox + ворота...\n');
const runResult = runSandbox({ projectDir, targetFile: 'src/math.ts', testFile: mockTest });
console.log(`mutation score = ${runResult.mutation?.score}%, tests_pass = ${runResult.tests_pass}\n`);

const warn = evaluateGates({ runResult, testContent: mockTest.content, config: DEFAULT_GATES });

const blockingConfig: GatesConfig = { ...DEFAULT_GATES, mutation: { ...DEFAULT_GATES.mutation, enforcement: 'blocking' } };
const block = evaluateGates({ runResult, testContent: mockTest.content, config: blockingConfig });

console.log('[warning  mode] passed =', warn.passed, '| blocking_failures =', warn.blocking_failures, '| warnings =', warn.warnings);
console.log('[blocking mode] passed =', block.passed, '| blocking_failures =', block.blocking_failures);

console.log('\nДетали проверок:');
for (const c of warn.checks) console.log(`  ${c.passed ? 'PASS' : 'FAIL'}  ${c.name.padEnd(22)} :: ${c.detail}`);
