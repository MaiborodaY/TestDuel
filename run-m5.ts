// TestDuel — M5 демо: полный цикл writer ↔ reviewer до консенсуса. Запуск: npm run m5
// Env: OPENAI_API_KEY, OPENAI_WRITER_MODEL (+ ANTHROPIC_* или REVIEWER_PROVIDER=openai).
import path from 'node:path';
import url from 'node:url';
import fs from 'node:fs';
import { runTarget } from './src/orchestrator.ts';
import type { OrchestratorEvent } from './src/orchestrator.ts';
import { callWriter } from './src/writer-openai.ts';
import { callReviewer as reviewerClaude } from './src/reviewer-claude.ts';
import { callReviewer as reviewerOpenAI } from './src/reviewer-openai.ts';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const projectDir = path.join(__dirname, 'sample-project');
const writerRules = fs.readFileSync(path.join(__dirname, 'rules', 'writer.md'), 'utf8');
const reviewerRules = fs.readFileSync(path.join(__dirname, 'rules', 'reviewer.md'), 'utf8');

const provider = (process.env.REVIEWER_PROVIDER || 'anthropic').toLowerCase();
const callReviewer = provider === 'openai' ? reviewerOpenAI : reviewerClaude;

console.log(`M5 — полный цикл (writer=OpenAI, reviewer=${provider})\n`);
if (provider === 'openai') console.log('[!] reviewer на OpenAI — кросс-модельность отключена (тестовый режим).\n');

function pretty(e: OrchestratorEvent): void {
  switch (e.type) {
    case 'plan':
      console.log('PLAN:', (e.test_intent as { behavior?: string } | null)?.behavior ?? '(нет)');
      break;
    case 'plan_review':
      console.log(`  plan_review -> ${e.verdict} (${e.findings} замечаний)`);
      break;
    case 'run':
      console.log(`\n[round ${e.round}] (fast) tests_pass=${e.tests_pass} gate_passed=${e.gate_passed} blocking=${JSON.stringify(e.blocking_failures)}`);
      break;
    case 'candidate_final':
      console.log(`  candidate-final: mutation=${e.mutation_score}% gate_passed=${e.gate_passed} blocking=${JSON.stringify(e.blocking_failures)}`);
      break;
    case 'review':
      console.log(`  review -> ${e.verdict}; findings=${JSON.stringify(e.findings)}`);
      break;
    case 'writer_reply':
      console.log(`  writer -> ${JSON.stringify(e.replies)}`);
      break;
    case 'consensus':
      console.log(`\n=== КОНСЕНСУС на раунде ${e.round} ===`);
      break;
    case 'escalate':
      console.log(`\n=== ЭСКАЛАЦИЯ (${e.reason}); открытые: ${JSON.stringify(e.open_findings)} ===`);
      break;
    default:
      break;
  }
}

const result = await runTarget({ callWriter, callReviewer }, {
  projectDir,
  target: 'src/math.ts',
  writerRules,
  reviewerRules,
  onEvent: pretty,
});

console.log(`\nИТОГ: ${result.outcome.toUpperCase()} за ${result.rounds} раунд(ов).`);

const outDir = path.join(__dirname, 'runs');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'm5-result.json'), JSON.stringify(result, null, 2));
if (result.finalTest) fs.writeFileSync(path.join(outDir, 'm5-final.test.ts'), result.finalTest);
console.log('Сохранено → runs/m5-result.json, runs/m5-final.test.ts');
