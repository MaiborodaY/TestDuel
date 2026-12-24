// TestDuel — rebuilds report.html for a finished run from its result.json. No models are called and nothing is run again.
//   npm run report -- <run directory>     (a directory that `npm run cover` wrote, for one file or for a branch)
import fs from 'node:fs';
import path from 'node:path';
import { renderCoverReport, renderIndexReport } from './src/report-html.ts';
import type { IndexRow, ReportMeta } from './src/report-html.ts';
import type { OrchestratorResult } from './src/orchestrator.ts';

const DRAFT_REVIEW = 'Draft mode: no model reviewed this test.';

function load(dir: string): { result: OrchestratorResult; meta: ReportMeta } {
  const file = path.join(dir, 'result.json');
  const { meta = {}, ...result } = JSON.parse(fs.readFileSync(file, 'utf8')) as OrchestratorResult & { meta?: ReportMeta };
  if (!Array.isArray(result.transcript) || typeof result.target !== 'string') throw new Error(`${file} is not the result of a TestDuel run`);
  return {
    result,
    meta: {
      // results written before the report existed carry no meta: what can be told from the record itself is filled in
      draft: result.transcript.some((e) => e.type === 'review' && e.summary === DRAFT_REVIEW),
      generatedAt: fs.statSync(file).mtime.toISOString(),
      ...meta,
    },
  };
}

function write(file: string, html: string): void {
  fs.writeFileSync(file, html);
  console.log(`Report: ${file}`);
}

const dir = process.argv[2] ? path.resolve(process.argv[2]) : null;
if (!dir || !fs.existsSync(dir)) {
  console.error('Usage: npm run report -- <run directory>   (a directory written by `npm run cover`, usually under runs/cover)');
  process.exit(2);
}

try {
  const perFile = path.join(dir, 'files');
  if (fs.existsSync(path.join(dir, 'result.json'))) {
    const { result, meta } = load(dir);
    write(path.join(dir, 'report.html'), renderCoverReport(result, meta));
  } else if (fs.existsSync(perFile)) {
    // a branch run: one directory per file, and an index over them
    const rows: IndexRow[] = [];
    let draft = false;
    for (const name of fs.readdirSync(perFile).sort()) {
      if (!fs.existsSync(path.join(perFile, name, 'result.json'))) continue;
      const { result, meta } = load(path.join(perFile, name));
      draft ||= Boolean(meta.draft);
      write(path.join(perFile, name, 'report.html'), renderCoverReport(result, meta));
      rows.push({ file: result.target, status: result.outcome === 'accepted' ? 'accepted' : 'not_accepted', blockers: [], result, href: path.posix.join('files', name, 'report.html'), before: meta.baseline?.changed ?? null });
    }
    if (rows.length === 0) throw new Error(`no result.json under ${perFile}: the run did not get as far as a result for any file`);
    write(path.join(dir, 'report.html'), renderIndexReport(path.basename(dir), rows, { draft, generatedAt: fs.statSync(perFile).mtime.toISOString() }));
  } else {
    throw new Error(`no result.json in ${dir}: a dry run and a run that was not started leave none`);
  }
} catch (e) {
  console.error(`Cannot build the report: ${(e as Error).message}`);
  process.exit(1);
}
