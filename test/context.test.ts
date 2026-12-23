import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildContext, gapFor, renderContext } from '../src/context.ts';
import type { GapReport } from '../src/gaps.ts';
import { fixtureDir } from './helpers.ts';

const vitestTest = (spec: string, name: string): string => [
  "import { describe, expect, it } from 'vitest';",
  `import { ${name} } from '${spec}';`,
  '',
  `describe('${name}', () => {`,
  "    it('returns a value', () => {",
  `        expect(${name}(1)).toBe(1);`,
  '    });',
  '',
  "    it('returns another value', () => {",
  `        expect(${name}(2)).toBe(2);`,
  '    });',
  '});',
  '',
].join('\n');

// Тесты в отдельном каталоге, импорты через алиасы; tsconfig с комментарием и висячими запятыми.
const separate = (): string => fixtureDir({
  'tsconfig.json': '{\n  // paths\n  "compilerOptions": { "baseUrl": ".", "paths": { "@app/*": ["src/app/*"], "@/*": ["src/*"], }, },\n}\n',
  'src/app/helpers/price.ts': "import limits from '@app/configs/limits.json';\nimport { round } from './round';\nimport { formatUnits } from 'viem';\nimport './price.scss';\n\nexport const price = (n: number): number => round(n) + limits.MIN;\n",
  'src/app/helpers/round.ts': 'export const round = (n: number): number => Math.round(n);\n',
  'src/app/helpers/fee.ts': 'export const fee = (n: number): number => n / 100;\n',
  'src/app/helpers/price.scss': '.price { color: red; }\n',
  'src/app/configs/limits.json': '{ "MIN": 1 }\n',
  'src/tests/internal/price.test.ts': vitestTest('@app/helpers/price', 'price'),
  'src/tests/internal/round.test.ts': vitestTest('@app/helpers/round', 'round'),
  'src/tests/internal/unrelated.test.ts': vitestTest('@/models/unrelated', 'unrelated'),
});

test('тесты в отдельном каталоге: новый файл кладётся туда же, импорт через алиас проекта', () => {
  const ctx = buildContext(separate(), 'src/app/helpers/fee.ts');
  assert.equal(ctx.testPath, 'src/tests/internal/fee.test.ts');
  assert.equal(ctx.importSpecifier, '@app/helpers/fee');
  assert.deepEqual(ctx.existingTests, []);
  assert.ok(ctx.facts.includes("Tests import `describe`, `it` and `expect` from 'vitest' explicitly."));
  assert.ok(ctx.facts.includes('Test files live in `src/tests/internal/`, apart from the code they test.'));
});

test('существующий тест файла не занимается: новый получает имя .extra, старый уходит в контекст', () => {
  const ctx = buildContext(separate(), 'src/app/helpers/price.ts');
  assert.equal(ctx.testPath, 'src/tests/internal/price.extra.test.ts');
  assert.deepEqual(ctx.existingTests.map((t) => t.file), ['src/tests/internal/price.test.ts']);
  // локальные модули и JSON, которые импортирует target; пакеты и стили не нужны
  assert.deepEqual(ctx.related.map((r) => r.file), ['src/app/configs/limits.json', 'src/app/helpers/round.ts']);
  // образец стиля — чужой тест на соседний модуль, а не тест самого target
  assert.equal(ctx.styleSample?.file, 'src/tests/internal/round.test.ts');
});

test('тесты рядом с кодом, без алиасов и без импорта vitest', () => {
  const dir = fixtureDir({
    'src/lib/a.ts': 'export const a = 1;\n',
    'src/lib/a.test.ts': "import { a } from './a';\n\nit('a', () => {\n  expect(a).toBe(1);\n});\n",
    'src/widgets/Button/index.tsx': 'export const Button = () => null;\n',
  });
  const button = buildContext(dir, 'src/widgets/Button/index.tsx');
  assert.equal(button.testPath, 'src/widgets/Button/Button.test.tsx');
  assert.equal(button.importSpecifier, './index');
  assert.ok(button.facts.includes('Tests rely on Vitest globals and do not import `describe`, `it` or `expect`.'));
  assert.ok(button.facts.includes('Test files live next to the code they test.'));

  const a = buildContext(dir, 'src/lib/a.ts');
  assert.equal(a.testPath, 'src/lib/a.extra.test.ts');
  assert.equal(a.importSpecifier, './a');
});

test('если заняты оба имени, существующий тест не перезаписывается', () => {
  const dir = fixtureDir({ 'a.ts': '', 'a.test.ts': "import './a';\n", 'a.extra.test.ts': "import './a';\n" });
  assert.throws(() => buildContext(dir, 'a.ts'), /некуда положить/);
});

test('пробелы из отчёта попадают в текст для модели', () => {
  const report = {
    files: [{ file: 'src/app/helpers/price.ts', kind: 'logic', lines_total: 6, lines_covered: 4, uncovered: [[3, 4], [6, 6]], untested_functions: ['price'] }],
    mutation: { survivors: [
      { file: 'src/app/helpers/price.ts', line: 6, mutator: 'ArithmeticOperator', replacement: 'round(n) - limits.MIN' },
      { file: 'src/app/helpers/round.ts', line: 1, mutator: 'BlockStatement', replacement: '{}' },
    ] },
  } as unknown as GapReport;
  const text = renderContext(buildContext(separate(), 'src/app/helpers/price.ts', gapFor(report, 'src/app/helpers/price.ts')));

  assert.match(text, /Lines no test executes: 3-4, 6\./);
  assert.match(text, /Functions no test calls: `price`\./);
  assert.match(text, /Survived mutant at line 6: ArithmeticOperator, replaced with `round\(n\) - limits\.MIN`/);
  assert.doesNotMatch(text, /BlockStatement/); // мутант другого файла
  assert.match(text, /Write the new test file at `src\/tests\/internal\/price\.extra\.test\.ts`/);
  assert.match(text, /Import the module under test from `@app\/helpers\/price`/);
  assert.equal(gapFor(report, 'src/app/helpers/fee.ts'), null);
});
