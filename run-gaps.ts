// TestDuel — отчёт о пробелах в тестах (без LLM, ключи не нужны).
//   npm run gaps -- --repo ../your-repo                        весь репозиторий
//   npm run gaps -- --repo ../your-repo --base origin/main  изменения ветки, как в пул-реквесте
// Доп.: --mutate a.ts,b.ts | --mutation-top N | --no-mutation | --out <dir>
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';
import { parseArgs } from 'node:util';
import { analyzeGaps } from './src/gaps.ts';
import { renderGapReport } from './src/gaps-report.ts';

const { values } = parseArgs({
  options: {
    repo: { type: 'string' },
    base: { type: 'string' },
    mutate: { type: 'string' },
    'mutation-top': { type: 'string' },
    'no-mutation': { type: 'boolean' },
    'mutation-timeout': { type: 'string' },
    out: { type: 'string' },
  },
});
if (!values.repo) {
  console.error('Укажите репозиторий: npm run gaps -- --repo <путь> [--base <ветка>]');
  process.exit(2);
}

const report = analyzeGaps({
  projectDir: path.resolve(values.repo),
  base: values.base,
  mutation: !values['no-mutation'],
  mutate: values.mutate?.split(',').map((s) => s.trim()).filter(Boolean),
  mutationTop: values['mutation-top'] ? Number(values['mutation-top']) : undefined,
  mutationTimeoutMin: values['mutation-timeout'] ? Number(values['mutation-timeout']) : undefined,
  onProgress: (m) => console.log(m),
});

const here = path.dirname(url.fileURLToPath(import.meta.url));
const stamp = report.generated_at.replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const outDir = path.resolve(values.out ?? path.join(here, 'runs', 'gaps', `${report.repo.name}-${stamp}`));
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
fs.writeFileSync(path.join(outDir, 'report.md'), renderGapReport(report));

const t = report.tests;
console.log(`\nТесты: ${t.total} в ${t.files} файлах, упало ${t.failed}.`);
console.log(`Покрытие строк: ${report.totals.lines_covered} из ${report.totals.lines_total}; файлов без единого теста: ${report.totals.files_never_loaded} из ${report.totals.files}.`);
if (report.changed) {
  const gaps = report.changed.source.filter((f) => f.executable > f.covered);
  console.log(`Изменённых файлов с невыполненными строками: ${gaps.length} из ${report.changed.source.length}.`);
}
if (report.mutation) {
  console.log(report.mutation.status === 'ok'
    ? `Мутации: выжило ${report.mutation.survivors.length} (${report.mutation.duration_s} с).`
    : `Мутации: без результата (${report.mutation.status}).`);
}
console.log(`\nОтчёт: ${path.join(outDir, 'report.md')}`);
