// TestDuel — M5 демо: полный цикл writer ↔ reviewer до консенсуса. Запуск: npm run m5
// Env: OPENAI_API_KEY, OPENAI_WRITER_MODEL (+ ANTHROPIC_* или REVIEWER_PROVIDER=openai).
import path from 'node:path';
import url from 'node:url';
import fs from 'node:fs';
import { runTarget } from '../src/orchestrator.ts';
import { printEvent } from '../src/events.ts';
import { callWriter } from '../src/writer-openai.ts';
import { callReviewer as reviewerClaude } from '../src/reviewer-claude.ts';
import { callReviewer as reviewerOpenAI } from '../src/reviewer-openai.ts';

const __dirname = path.join(path.dirname(url.fileURLToPath(import.meta.url)), '..'); // корень проекта
const projectDir = path.join(__dirname, 'sample-project');
const writerRules = fs.readFileSync(path.join(__dirname, 'rules', 'writer.md'), 'utf8');
const reviewerRules = fs.readFileSync(path.join(__dirname, 'rules', 'reviewer.md'), 'utf8');

const provider = (process.env.REVIEWER_PROVIDER || 'anthropic').toLowerCase();
const callReviewer = provider === 'openai' ? reviewerOpenAI : reviewerClaude;

console.log(`M5 — полный цикл (writer=OpenAI, reviewer=${provider})\n`);
if (provider === 'openai') console.log('[!] reviewer на OpenAI — кросс-модельность отключена (тестовый режим).\n');

const result = await runTarget({ callWriter, callReviewer }, {
  projectDir,
  target: 'src/math.ts',
  writerRules,
  reviewerRules,
  onEvent: printEvent,
});

if (result.finalRun?.raw.stryker_error) console.log(`\nStryker не дал отчёта:\n${result.finalRun.raw.stryker_error}`);
console.log(`\nИТОГ: ${result.outcome.toUpperCase()} за ${result.rounds} раунд(ов).`);

const outDir = path.join(__dirname, 'runs');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'm5-result.json'), JSON.stringify(result, null, 2));
if (result.finalTest) fs.writeFileSync(path.join(outDir, 'm5-final.test.ts'), result.finalTest);
console.log('Сохранено → runs/m5-result.json, runs/m5-final.test.ts');
