// TestDuel — M3 демо: GPT-writer → sandbox → ворота. Запуск: npm run m3
// Env: OPENAI_API_KEY, OPENAI_WRITER_MODEL.
import path from 'node:path';
import url from 'node:url';
import fs from 'node:fs';
import { callWriter } from '../src/writer-openai.ts';
import { runSandbox } from '../src/sandbox.ts';
import { evaluateGates, DEFAULT_GATES } from '../src/gates.ts';

const __dirname = path.join(path.dirname(url.fileURLToPath(import.meta.url)), '..'); // корень проекта
const projectDir = path.join(__dirname, 'sample-project');
const target = 'src/math.ts';
const targetSource = fs.readFileSync(path.join(projectDir, target), 'utf8');
const rules = fs.readFileSync(path.join(__dirname, 'rules', 'writer.md'), 'utf8');

console.log(`M3 — GPT-writer (model=${process.env.OPENAI_WRITER_MODEL})\n`);

const plan = await callWriter({ phase: 'plan', target, targetSource, rules });
console.log('PLAN / test_intent:\n', JSON.stringify(plan.test_intent, null, 2), '\n');

const code = await callWriter({ phase: 'code', target, targetSource, rules });
const testFile = code.files[0];
console.log(`WRITER → ${testFile.path} (${testFile.content.length} символов)\n`);

const runResult = runSandbox({ projectDir, targetFile: target, testFile });
const gate = evaluateGates({ runResult, testContent: testFile.content, config: DEFAULT_GATES });

console.log('run_result:', JSON.stringify(runResult, null, 2));
console.log(`\nGATES: passed=${gate.passed} | blocking_failures=${JSON.stringify(gate.blocking_failures)} | warnings=${JSON.stringify(gate.warnings)}`);

const outDir = path.join(__dirname, 'runs');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'm3-writer-output.json'), JSON.stringify({ plan, code }, null, 2));
fs.writeFileSync(path.join(outDir, 'm3-run_result.json'), JSON.stringify(runResult, null, 2));
console.log('\nСохранено → runs/m3-writer-output.json, runs/m3-run_result.json');
