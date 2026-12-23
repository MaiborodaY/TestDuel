// TestDuel — недостающие тесты для одного файла или для изменений ветки: GPT пишет, Claude проверяет, арбитр — прогон.
// Один файл:
//   npm run cover -- --repo ../your-repo --target src/path/to/file.ts --dry-run   без моделей и ключей
//   npm run cover -- --repo ../your-repo --target src/path/to/file.ts             с моделями (ключи в .env)
//   npm run cover -- --repo ../your-repo --target <файл> --draft <готовый тест>               цикл без моделей и ключей
//     (несколько --draft — черновики по раундам: незамеченные мутанты возвращаются, берётся следующий)
// Ветка (пул-реквест): тесты на изменённые строки каждого файла, которому их не хватает
//   npm run cover -- --repo ../your-repo --base origin/main --dry-run                      план: что возьмём, что пропустим и почему
//   npm run cover -- --repo ../your-repo --base origin/main                                с моделями (ключи в .env)
//   npm run cover -- --repo ../your-repo --base origin/main --drafts <каталог>             без моделей: тесты из <каталог>/<путь нового теста>
//     (--target <файл> вместе с --base — только этот файл; --max-files N — не больше N файлов за запуск, по умолчанию 5)
// Доп.: --report <report.json> (готовый отчёт gaps вместо нового анализа) | --max-rounds N | --out <dir>
// Целевой репозиторий только читается: всё, что получилось, лежит в runs/cover/.
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';
import { parseArgs } from 'node:util';
import { analyzeGaps } from './src/gaps.ts';
import type { GapReport } from './src/gaps.ts';
import { buildContext, changeFor, gapFor, renderContext } from './src/context.ts';
import type { TargetContext, TargetGap } from './src/context.ts';
import { draftModels, renderCoverSummary, smokeProblems, smokeTest } from './src/cover.ts';
import type { Check } from './src/repo-checks.ts';
import { printEvent } from './src/events.ts';
import { SOURCE_RE, TEST_RE } from './src/files.ts';
import { formatRanges } from './src/git.ts';
import type { LineRange } from './src/git.ts';
import { runTarget } from './src/orchestrator.ts';
import type { OrchestratorResult } from './src/orchestrator.ts';
import { planChanges, renderChangeSummary } from './src/pr.ts';
import type { ChangeOutcome, ChangePlan, ChangeTarget } from './src/pr.ts';
import { guidelinesFile, loadRules } from './src/rules.ts';
import { detectUiSupport, uiNote } from './src/ui.ts';
import type { RunResult } from './src/types.ts';
import { callWriter, systemPrompt, userPrompt } from './src/writer-openai.ts';
import { callReviewer as reviewerClaude } from './src/reviewer-claude.ts';
import { callReviewer as reviewerOpenAI } from './src/reviewer-openai.ts';

const { values } = parseArgs({
  options: {
    repo: { type: 'string' },
    target: { type: 'string' },
    base: { type: 'string' },
    report: { type: 'string' },
    'dry-run': { type: 'boolean' },
    draft: { type: 'string', multiple: true },
    drafts: { type: 'string' },
    'max-rounds': { type: 'string' },
    'max-files': { type: 'string' },
    out: { type: 'string' },
  },
});
const fail = (message: string): never => {
  console.error(message);
  process.exit(2);
};
if (!values.repo || (!values.target && !values.base)) {
  fail('Укажите репозиторий и что покрывать тестами:\n  один файл: npm run cover -- --repo <путь> --target <файл> [--dry-run | --draft <готовый тест>]\n  изменения ветки: npm run cover -- --repo <путь> --base <ветка> [--dry-run | --drafts <каталог>]');
}
if (values.drafts && !values.base) fail('--drafts <каталог> — для режима ветки (--base). Для одного файла: --draft <готовый тест>.');
if (values.draft && (values.drafts || (values.base && !values.target))) fail('--draft <готовый тест> — для одного файла (--target). Для ветки: --drafts <каталог>, тесты в нём лежат по путям новых тестов.');

const maxFiles = values['max-files'] === undefined ? undefined : Number(values['max-files']);
if (maxFiles !== undefined && !(Number.isInteger(maxFiles) && maxFiles > 0)) fail(`--max-files: нужно целое число больше нуля, получено "${values['max-files']}".`);

const projectDir = path.resolve(values.repo!);
const base = values.base ?? null;
let only: string | null = null;
if (values.target) {
  only = path.relative(projectDir, path.resolve(projectDir, values.target)).split(path.sep).join('/');
  if (only.startsWith('..') || !fs.statSync(path.join(projectDir, only), { throwIfNoEntry: false })?.isFile()) fail(`Нет такого файла в репозитории: ${values.target}`);
  if (!SOURCE_RE.test(only) || TEST_RE.test(only)) fail(`Нужен файл с кодом (не тест): ${only}`);
}

const dryRun = values['dry-run'] === true;
// Готовые тесты вместо пишущей модели; проверяющая модель тогда тоже не вызывается.
const draftFiles = values.draft ? values.draft.map((f) => fs.readFileSync(path.resolve(f), 'utf8')) : null; // по одному на раунд
const draftsDir = values.drafts ? path.resolve(values.drafts) : null;                                       // по одному на файл
if (draftsDir && !fs.statSync(draftsDir, { throwIfNoEntry: false })?.isDirectory()) fail(`Нет такого каталога: ${values.drafts}`);
const withoutModels = draftFiles !== null || draftsDir !== null;
const provider = (process.env.REVIEWER_PROVIDER || 'anthropic').toLowerCase();
const needed = ['OPENAI_API_KEY', 'OPENAI_WRITER_MODEL', ...(provider === 'openai' ? [] : ['ANTHROPIC_API_KEY', 'ANTHROPIC_REVIEWER_MODEL'])];
const missing = needed.filter((name) => !process.env[name]);
if (!dryRun && !withoutModels && missing.length > 0) {
  fail(`В .env не заполнено: ${missing.join(', ')}. Без моделей: добавьте --dry-run или ${base && !only ? '--drafts <каталог с готовыми тестами>' : '--draft <готовый тест>'}.`);
}

// 1. Где пробелы: готовый отчёт или свежий анализ. Для одного файла — покрытие по репозиторию и мутации
//    по этому файлу; для ветки — покрытие и мутации только по изменённым строкам.
let report: GapReport;
if (values.report) {
  report = JSON.parse(fs.readFileSync(values.report, 'utf8')) as GapReport;
  if (report.repo.path !== projectDir) fail(`Отчёт ${values.report} снят с другого каталога: ${report.repo.path}`);
  if (base && report.base?.ref !== base) fail(`Отчёт ${values.report} снят ${report.base ? `относительно ${report.base.ref}` : 'без --base'}, а нужен относительно ${base}.`);
  console.log(`Беру пробелы из отчёта от ${report.generated_at}.`);
} else {
  try {
    report = analyzeGaps({ projectDir, ...(base ? { base } : { mutate: [only!] }), onProgress: (m) => console.log(m) });
  } catch (e) {
    report = fail((e as Error).message);
  }
}

interface Job {
  target: string;
  gap: TargetGap | null;
  focus: LineRange[] | null;    // режим ветки: изменённые строки файла
  planned: ChangeTarget | null;
}
let plan: ChangePlan | null = null;
let jobs: Job[];
if (base) {
  plan = planChanges(report, { maxFiles, only: only ?? undefined, ui: detectUiSupport(projectDir).mode });
  if (only && plan.targets.length + plan.skipped.length === 0) fail(`Файл ${only} не менялся относительно ${base}.`);
  const changed = report.changed!;
  console.log(`\nСравнение с ${base} (общая точка ${report.base?.merge_base}): изменено файлов с кодом ${changed.source.length}, тестов ${changed.tests.length}, прочих ${changed.other}.`);
  if (report.mutation && report.mutation.status !== 'ok') console.log(`[!] Мутационные тесты существующих тестов не отработали (${report.mutation.status}): слабые тесты на изменённых строках могли не попасть в список.`);
  else if (report.mutation?.omitted_files) console.log(`[!] Мутационные тесты существующих тестов не дошли до ${report.mutation.omitted_files} изменённых файлов (за один анализ берётся ограниченное число): слабые тесты там могли не попасть в список.`);
  console.log(`Нужны тесты (${plan.targets.length}):`);
  for (const t of plan.targets) console.log(`  ${t.file} — изменённых строк без тестов ${t.missed} из ${t.executable}${t.survivors > 0 ? `, незамеченных мутантов ${t.survivors}` : ''}`);
  console.log(`Оставлено без тестов (${plan.skipped.length}):`);
  for (const s of plan.skipped) console.log(`  ${s.file} — ${s.reason}`);
  jobs = plan.targets.map((t) => ({ target: t.file, ...changeFor(report, t.file)!, planned: t }));
} else {
  jobs = [{ target: only!, gap: gapFor(report, only!), focus: null, planned: null }];
}

const here = path.dirname(url.fileURLToPath(import.meta.url));
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const slug = (file: string): string => file.replace(/\.[^.]+$/, '').split('/').slice(-2).join('-');
const outDir = path.resolve(values.out ?? path.join(here, 'runs', 'cover', `${report.repo.name}-${base ? 'changes' : slug(only!)}-${stamp}`));
fs.mkdirSync(outDir, { recursive: true });
const save = (name: string, content: string): void => {
  fs.mkdirSync(path.dirname(path.join(outDir, name)), { recursive: true });
  fs.writeFileSync(path.join(outDir, name), content);
};

interface FileRun {
  status: ChangeOutcome['status'];
  blockers: string[];
  context: TargetContext | null;
  smoke: RunResult | null;
  result: OrchestratorResult | null;
}
const notes = new Set<string>(); // оговорки для общего итога по ветке
const guidelines = guidelinesFile();
const writerRules = loadRules('writer', guidelines);
const reviewerRules = loadRules('reviewer', guidelines);
console.log(guidelines ? `Правила: общие принципы из ${guidelines} и правила ролей из rules/.` : 'Правила: только правила ролей из rules/ (файла общих принципов нет, см. README).');
const modelEvents = new Set(['plan', 'plan_review', 'review', 'writer_reply', 'consensus', 'escalate']);
// Сколько мутантов тесты заметили; null — мутации не измерялись.
const detected = (run: RunResult | null | undefined): string | null => {
  const m = run?.mutation;
  if (!m) return null;
  const total = m.killed + m.timeout + m.survived + m.no_coverage;
  return total === 0 ? 'Stryker здесь ничего не мутирует, сила теста мутациями не измерена' : `тесты заметили ${m.killed + m.timeout} из ${total}`;
};

// Один файл от контекста до результата. dir — куда класть подробности (в режиме ветки у каждого файла свой каталог).
async function coverFile(job: Job, dir: string): Promise<FileRun> {
  const { target } = job;
  const at = (name: string): string => path.join(dir, name);
  const notStarted = (blockers: string[], context: TargetContext | null = null, smoke: RunResult | null = null): FileRun => {
    // для одного файла это отказ команды, для ветки — обычный результат по одному из файлов
    const print = base ? console.log : console.error;
    print('Не начато, модели не вызывались:');
    for (const b of blockers) print(`  ${b.split('\n').slice(0, 6).join('\n    ')}`);
    return { status: 'blocked', blockers, context, smoke, result: null };
  };

  // 2. Контекст репозитория для моделей.
  let context: TargetContext;
  try {
    context = buildContext(projectDir, target, job.gap, job.focus);
  } catch (e) {
    return notStarted([(e as Error).message]);
  }
  const contextText = renderContext(context);
  const sent = [target, ...context.related.map((s) => s.file), ...context.existingTests.map((s) => s.file), ...(context.styleSample ? [context.styleSample.file] : [])];
  console.log(`Новый тест: ${context.testPath} (импорт из '${context.importSpecifier}')`);
  console.log(`Существующие тесты этого файла: ${context.existingTests.map((t) => t.file).join(', ') || 'нет'}`);
  if (context.focus) console.log(`Изменённые строки: ${formatRanges(context.focus)}.`);
  if (context.ui) {
    const what = context.kind === 'ui' ? 'Компонент' : 'Хук';
    console.log(context.ui.mode === 'dom' ? `${what}: тест через Testing Library в окружении ${context.ui.environment}.`
      : context.ui.mode === 'static' ? `${what}: в проекте нет DOM-окружения и Testing Library, тест — рендер в строку (react-dom/server); клики и эффекты проверить нечем.`
        : `${what}: в проекте нет react-dom, отрендерить его в тесте нечем.`);
  }
  const note = uiNote(context.kind, context.ui); // оговорка для итогов: чего тест здесь проверить не может
  if (note) notes.add(note);
  const before = job.planned ? `${job.planned.executable - job.planned.missed} из ${job.planned.executable}` : null; // по существующим тестам
  if (before) console.log(`Существующие тесты выполняют изменённых строк: ${before}.`);
  if (context.gap) {
    const lines = context.gap.uncovered.reduce((n, [s, e]) => n + e - s + 1, 0);
    console.log(`Пробелы${context.focus ? ' в изменённых строках' : ''}: невыполненных строк ${lines}, невызванных функций ${context.gap.untested_functions.length}, выживших мутантов ${context.gap.survivors.length}.`);
  }

  let drafts = draftFiles;
  let draftSource = values.draft?.join(', затем из ') ?? '';
  if (draftsDir) {
    draftSource = path.join(draftsDir, context.testPath);
    if (!fs.existsSync(draftSource)) return notStarted([`no draft for this file: expected ${draftSource}`], context);
    drafts = [fs.readFileSync(draftSource, 'utf8')];
  }

  // 3. До первого платного запроса: тест в выбранном месте запускается, существующие тесты проходят,
  //    проверки самого репозитория (формат, линтер, типы) на пустом тесте чистые.
  console.log('\nПроверяю, что тест в этом месте запускается и проходит проверки репозитория...');
  const smoke = smokeTest(projectDir, context);
  const blockers = smokeProblems(smoke);
  if (blockers.length > 0) return notStarted(blockers, context, smoke);
  console.log(`Запускается: тестов ${smoke.tests?.total}, покрытие строк файла сейчас ${smoke.coverage?.target_line ?? '?'}%.`);
  if (smoke.repo_checks) {
    const active = (name: string, check: Check): string => (check.status === 'skipped' ? `${name} — нет (${check.reason})` : `${name} — да`);
    const { types, lint, format } = smoke.repo_checks;
    console.log(`Проверки репозитория для нового теста: ${active('типы', types)}; ${active('линтер', lint)}; форматирование — ${format === 'skipped' ? 'нет' : 'по Prettier проекта'}.`);
  }
  save(at('context.md'), contextText);

  if (dryRun) {
    const request = { system: systemPrompt(writerRules), user: userPrompt({ phase: 'code', target, targetSource: context.targetSource, testPath: context.testPath, context: contextText }) };
    save(at('writer-request.md'), `# System\n\n${request.system}\n\n# User\n\n${request.user}\n`);
    console.log('\nПробный режим: модели не вызывались.');
    console.log(`В запросы моделям уйдёт содержимое файлов: ${sent.join(', ')}.`);
    console.log(`Первый запрос пишущей модели: ${request.system.length + request.user.length} символов, целиком в ${path.join(outDir, at('writer-request.md'))}`);
    return { status: 'planned', blockers: [], context, smoke, result: null };
  }

  // 4. Цикл writer ↔ reviewer (или готовый тест вместо моделей).
  const scope = context.focus ? 'изменённым строкам' : 'файлу';
  if (drafts !== null) {
    console.log(`\nБез моделей: тест взят из ${draftSource}. Прогон дважды, затем мутации по ${scope}...`);
  } else {
    console.log(`\nwriter=${process.env.OPENAI_WRITER_MODEL}, reviewer=${provider === 'openai' ? process.env.OPENAI_REVIEWER_MODEL || process.env.OPENAI_WRITER_MODEL : process.env.ANTHROPIC_REVIEWER_MODEL}`);
    if (provider === 'openai') console.log('[!] reviewer на OpenAI: проверяет та же компания, что и пишет (тестовый режим).');
  }
  const models = drafts !== null
    ? draftModels(context.testPath, drafts)
    : { callWriter, callReviewer: provider === 'openai' ? reviewerOpenAI : reviewerClaude };
  const result = await runTarget(models, {
    projectDir, target, context, writerRules, reviewerRules,
    maxRounds: drafts !== null ? drafts.length : values['max-rounds'] ? Number(values['max-rounds']) : undefined,
    onEvent: (e) => {
      if (drafts === null || !modelEvents.has(e.type)) printEvent(e);
      else if (e.type === 'review' && e.verdict === 'request_changes') console.log(`  незамеченные мутанты (${(e.findings as unknown[]).length}) возвращены на доработку: берётся следующий черновик`);
    },
  });

  save(at('result.json'), JSON.stringify(result, null, 2));
  save(at('summary.md'), renderCoverSummary(result, { draft: drafts !== null, notes: note ? [note] : [] }));

  const accepted = result.outcome === 'accepted';
  console.log(drafts !== null
    ? `\nИТОГ: ${!accepted ? 'тест НЕ прошёл проверки' : result.finalRun?.mutation?.survivors.length ? 'тест проходит, но часть мутантов не замечена (без моделей решать, важны ли они, некому)' : 'тест прошёл проверки'}.`
    : `\nИТОГ: ${result.outcome.toUpperCase()} за ${result.rounds} раунд(ов).`);
  const final = result.finalRun;
  const after = final?.coverage?.changed;
  if (after) console.log(`Изменённые строки: тесты выполняют ${after.covered} из ${after.executable} (до этого ${before ?? '?'}).`);
  if (final?.coverage) console.log(`Покрытие файла: строки ${final.coverage.target_line}%, ветви ${final.coverage.target_branch}% (до этого строки ${smoke.coverage?.target_line ?? '?'}%).`);
  if (final?.mutation) {
    console.log(`Мутации${context.focus ? ' в изменённых строках' : ''}: ${detected(final)}.`);
    for (const s of final.mutation.survivors.slice(0, 5)) console.log(`  не замечено: ${s.location} ${s.mutator}${s.replacement ? ` -> ${s.replacement.replace(/\s+/g, ' ').slice(0, 100)}` : ''}`);
  }
  if (final?.raw.stryker_error) console.log(`Stryker не дал отчёта:\n${final.raw.stryker_error}`);
  if (result.suspectedDefects.length > 0) console.log(`Подозрений на дефект в коде: ${result.suspectedDefects.length}. Они в summary.md, решать вам.`);
  console.log(`Подробности: ${path.join(outDir, at('summary.md'))}`);
  return { status: accepted ? 'accepted' : 'not_accepted', blockers: [], context, smoke, result };
}

if (!base) {
  // Один файл: всё лежит прямо в каталоге результата.
  const job = jobs[0];
  console.log(`\nФайл: ${job.target}`);
  const run = await coverFile(job, '');
  if (run.status === 'blocked') process.exit(1);
  if (run.status === 'planned') {
    console.log(`Не заполнено в .env для настоящего прогона: ${missing.join(', ') || 'всё заполнено'}.`);
    process.exit(0);
  }
  const result = run.result!;
  if (result.finalTest !== null) save(result.testPath, result.finalTest);
  if (result.finalTest !== null && run.status === 'accepted') {
    console.log(`Тест: ${path.join(outDir, result.testPath)}`);
    console.log(`В репозиторий он не записан. Чтобы взять его: cp ${path.join(outDir, result.testPath)} ${path.join(projectDir, result.testPath)}`);
  } else if (result.finalTest !== null) {
    console.log(`Последний вариант теста (не принят): ${path.join(outDir, result.testPath)}`);
  }
  process.exit(run.status === 'accepted' ? 0 : 1);
}

// Ветка: файлы по очереди; сбой на одном не останавливает остальные.
const outcomes: ChangeOutcome[] = [];
for (const [i, job] of jobs.entries()) {
  console.log(`\n───── [${i + 1}/${jobs.length}] ${job.target}`);
  const dir = path.join('files', `${String(i + 1).padStart(2, '0')}-${slug(job.target)}`);
  let run: FileRun;
  try {
    run = await coverFile(job, dir);
  } catch (e) {
    // сбой инструмента или модели на одном файле: записать и идти дальше
    console.error(`Сбой на этом файле: ${(e as Error).message}`);
    run = { status: 'blocked', blockers: [(e as Error).message], context: null, smoke: null, result: null };
  }
  const test = run.result?.finalTest ?? null;
  if (test !== null) save(path.join(run.status === 'accepted' ? 'tests' : 'not-accepted', run.result!.testPath), test);
  outcomes.push({
    target: job.planned!, status: run.status, blockers: run.blockers, testPath: run.context?.testPath ?? null, result: run.result, dir,
  });
}

save('gaps.json', JSON.stringify(report, null, 2));
save('summary.md', renderChangeSummary(report, plan!, outcomes, { draft: withoutModels, dryRun, notes: [...notes] }));

const count = (status: ChangeOutcome['status']): number => outcomes.filter((o) => o.status === status).length;
console.log('\n═════ ИТОГ по изменениям');
if (jobs.length === 0) {
  console.log('По этим измерениям новым тестам взяться неоткуда: см. список оставленных файлов выше.');
} else if (dryRun) {
  console.log(`Пробный режим: к работе готово файлов ${count('planned')} из ${jobs.length}, не начато ${count('blocked')}. Модели не вызывались.`);
  console.log(`Не заполнено в .env для настоящего прогона: ${missing.join(', ') || 'всё заполнено'}.`);
} else {
  console.log(`Файлов ${jobs.length}: ${withoutModels ? 'прошли проверки' : 'принято'} ${count('accepted')}, ${withoutModels ? 'не прошли' : 'решать человеку'} ${count('not_accepted')}, не начато ${count('blocked')}.`);
  for (const o of outcomes) {
    const after = o.result?.finalRun?.coverage?.changed;
    const label = { accepted: withoutModels ? 'прошёл проверки' : 'принят', not_accepted: withoutModels ? 'не прошёл' : 'решать человеку', blocked: 'не начато', planned: 'план' }[o.status];
    const lines = after ? `; изменённые строки: ${o.target.executable - o.target.missed} из ${o.target.executable} → ${after.covered} из ${after.executable}` : '';
    const mutants = detected(o.result?.finalRun);
    console.log(`  ${o.target.file}: ${label}${lines}${mutants ? `; мутанты: ${mutants}` : ''}`);
  }
}
console.log(`Общий итог: ${path.join(outDir, 'summary.md')}`);
if (count('accepted') > 0) {
  console.log(`Тесты, прошедшие проверки: ${path.join(outDir, 'tests')}. В репозиторий они не записаны.`);
  console.log(`Чтобы взять все сразу: cp -r ${path.join(outDir, 'tests')}/. ${projectDir}/`);
}
process.exit(dryRun || outcomes.every((o) => o.status === 'accepted') ? 0 : 1);
