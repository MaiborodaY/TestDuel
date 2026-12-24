// TestDuel — M4 demo: the reviewer reviews the test from M3. Run: npm run m4
// Env: ANTHROPIC_API_KEY + ANTHROPIC_REVIEWER_MODEL  (or REVIEWER_PROVIDER=openai + OPENAI_*).
// Precondition: npm run m3 first (runs/m3-*.json are needed).
import path from 'node:path';
import url from 'node:url';
import fs from 'node:fs';
import { callReviewer as callReviewerClaude } from '../src/reviewer-claude.ts';
import { callReviewer as callReviewerOpenAI } from '../src/reviewer-openai.ts';
import { validateVerdict } from '../src/gates.ts';
import type { WriterOutput, RunResult } from '../src/types.ts';

const __dirname = path.join(path.dirname(url.fileURLToPath(import.meta.url)), '..'); // project root
const projectDir = path.join(__dirname, 'sample-project');
const target = 'src/math.ts';
const targetSource = fs.readFileSync(path.join(projectDir, target), 'utf8');
const rules = fs.readFileSync(path.join(__dirname, 'rules', 'reviewer.md'), 'utf8');

const runsDir = path.join(__dirname, 'runs');
const writerOut = JSON.parse(fs.readFileSync(path.join(runsDir, 'm3-writer-output.json'), 'utf8')) as { code: WriterOutput };
const runResult = JSON.parse(fs.readFileSync(path.join(runsDir, 'm3-run_result.json'), 'utf8')) as RunResult;
const testCode = writerOut.code.files[0].content;

// provider: 'anthropic' (real cross-model mode) or 'openai' (test mode)
const provider = (process.env.REVIEWER_PROVIDER || 'anthropic').toLowerCase();
const modelHint = provider === 'openai'
  ? (process.env.OPENAI_REVIEWER_MODEL || process.env.OPENAI_WRITER_MODEL)
  : process.env.ANTHROPIC_REVIEWER_MODEL;
console.log(`M4 — reviewer (provider=${provider}, model=${modelHint})\n`);
if (provider === 'openai') console.log('⚠ reviewer on OpenAI — cross-model review is off (test mode).\n');

const callReviewer = provider === 'openai' ? callReviewerOpenAI : callReviewerClaude;
const verdict = await callReviewer({ phase: 'code_review', target, targetSource, testCode, runResult, rules });
const checked = validateVerdict(verdict);

console.log('VERDICT:', JSON.stringify(checked.verdict, null, 2));
if (!checked.ok) console.log(`\n⚠ The verdict did not follow from the severities of its findings — the orchestrator reinterpreted it as ${checked.verdict.verdict}.`);

fs.writeFileSync(path.join(runsDir, 'm4-verdict.json'), JSON.stringify(checked.verdict, null, 2));
console.log('\nSaved → runs/m4-verdict.json');
