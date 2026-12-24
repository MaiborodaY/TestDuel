// TestDuel — rebuilds report.html for a finished run from what the run saved. No models are called and nothing is run again.
//   npm run report -- <run directory>     (a directory that `npm run cover` wrote, for one file or for a branch)
import fs from 'node:fs';
import path from 'node:path';
import { renderCoverReport, renderIndexReport, reportHref } from './src/report-html.ts';
import type { IndexData, IndexRow, ReportMeta } from './src/report-html.ts';
import type { OrchestratorResult } from './src/orchestrator.ts';

const DRAFT_REVIEW = 'Draft mode: no model reviewed this test.';

function load(dir: string): { result: OrchestratorResult; meta: ReportMeta } {
  const file = path.join(dir, 'result.json');
  let saved: (OrchestratorResult & { meta?: ReportMeta }) | null;
  try {
    saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file} cannot be read: ${(e as Error).message}`);
  }
  const { meta = {}, ...result } = saved ?? ({} as OrchestratorResult & { meta?: ReportMeta });
  // the fields the page reads without a guard
  const whole = Array.isArray(result.transcript) && typeof result.target === 'string' && typeof result.testPath === 'string'
    && Array.isArray(result.suspectedDefects) && typeof result.rounds === 'number' && 'finalRun' in result && 'finalTest' in result;
  if (!whole) throw new Error(`${file} is not the result of a TestDuel run, or it is incomplete`);
  return {
    result,
    meta: {
      // Results written before the report existed carry no meta: what can be told from the record itself is filled in.
      // A draft whose run failed has no code review, but the plan review of draft mode carries the same sentence.
      draft: result.transcript.some((e) => (e.type === 'review' || e.type === 'plan_review') && e.summary === DRAFT_REVIEW),
      generatedAt: fs.statSync(file).mtime.toISOString(),
      ...meta,
    },
  };
}

function write(file: string, html: string): void {
  fs.writeFileSync(file, html);
  console.log(`Report: ${file}`);
}

// The page of one file; an error in a result names the file it came from.
function build(dir: string): { result: OrchestratorResult; meta: ReportMeta } {
  const loaded = load(dir);
  try {
    write(path.join(dir, 'report.html'), renderCoverReport(loaded.result, loaded.meta));
  } catch (e) {
    throw new Error(`${path.join(dir, 'result.json')} does not hold what the report needs: ${(e as Error).message}`);
  }
  return loaded;
}

const dir = process.argv[2] ? path.resolve(process.argv[2]) : null;
if (!dir || !fs.existsSync(dir)) {
  console.error('Usage: npm run report -- <run directory>   (a directory written by `npm run cover`, usually under runs/cover)');
  process.exit(2);
}

try {
  const perFile = path.join(dir, 'files');
  const top = path.join(dir, 'report.html');
  const saved = path.join(dir, 'index.json');
  if (fs.existsSync(path.join(dir, 'result.json'))) {
    build(dir);
  } else if (fs.existsSync(saved)) {
    // A branch run: one directory per file that got a result, and an index over all the files of the run.
    // The run recorded what the index holds besides those results: the files not started, failed or left out.
    let index: IndexData;
    try {
      index = JSON.parse(fs.readFileSync(saved, 'utf8'));
    } catch (e) {
      throw new Error(`${saved} cannot be read: ${(e as Error).message}`);
    }
    if (!index || typeof index.title !== 'string' || !Array.isArray(index.rows)) throw new Error(`${saved} is not the index of a TestDuel run`);
    const rows: IndexRow[] = index.rows.map((row) => {
      const at = row.dir ? path.resolve(dir, ...row.dir.split('/')) : null;
      if (at && !at.startsWith(dir + path.sep)) throw new Error(`${saved}: "${row.dir}" points outside the run directory`);
      const result = at ? build(at).result : null;
      return { file: row.file, status: row.status, blockers: row.blockers ?? [], result, href: row.dir ? reportHref(row.dir) : null, before: row.before ?? null };
    });
    write(top, renderIndexReport(index.title, rows, index.meta ?? {}, index.leftOut ?? []));
  } else if (fs.existsSync(perFile)) {
    // A branch run of a version that kept no index.json. The directories hold only the files that got a result, so an
    // index made from them would drop the files not started and could call the run complete: the index is left alone.
    const names = fs.readdirSync(perFile).sort().filter((name) => fs.existsSync(path.join(perFile, name, 'result.json')));
    if (names.length === 0) throw new Error(`no result.json under ${perFile}: the run did not get as far as a result for any file`);
    for (const name of names) build(path.join(perFile, name));
    console.log(fs.existsSync(top)
      ? `The index ${top} was left as it is: this run kept no index.json, and the files without a result are recorded only there.`
      : `No index was written: this run kept no index.json, and without it the files that were not started or were left out are not known. See summary.md in ${dir}.`);
  } else {
    throw new Error(`no result.json in ${dir}: a dry run and a run that was not started leave none`);
  }
} catch (e) {
  console.error(`Cannot build the report: ${(e as Error).message}`);
  process.exit(1);
}
