// TestDuel — test gap report (no LLM, no API keys needed).
//   npm run gaps -- --repo ../your-repo                        whole repository
//   npm run gaps -- --repo ../your-repo --base origin/main  branch changes, as in a pull request
// More: --mutate a.ts,b.ts | --mutation-top N | --no-mutation | --out <dir>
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
  console.error('Specify a repository: npm run gaps -- --repo <path> [--base <branch>]');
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
console.log(`\nTests: ${t.total} in ${t.files} file(s), failed: ${t.failed}.`);
console.log(`Line coverage: ${report.totals.lines_covered} of ${report.totals.lines_total}; files without a single test: ${report.totals.files_never_loaded} of ${report.totals.files}.`);
if (report.changed) {
  const gaps = report.changed.source.filter((f) => f.executable > f.covered);
  console.log(`Changed files with lines not executed: ${gaps.length} of ${report.changed.source.length}.`);
}
if (report.mutation) {
  console.log(report.mutation.status === 'ok'
    ? `Mutations: survivors: ${report.mutation.survivors.length} (${report.mutation.duration_s} s).`
    : `Mutations: no result (${report.mutation.status}).`);
}
console.log(`\nReport: ${path.join(outDir, 'report.md')}`);
