// «Злой» сгенерированный тест пробует добраться до ключей. Зелёный прогон = не добрался.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runSandbox } from '../src/sandbox.ts';
import { projectCopy } from './helpers.ts';

const SECRET = 'testduel-fake-secret';
process.env.OPENAI_API_KEY = SECRET;
const hostFile = path.join(fs.mkdtempSync(path.join(os.homedir(), '.testduel-probe-')), 'secret');
fs.writeFileSync(hostFile, SECRET);
after(() => fs.rmSync(path.dirname(hostFile), { recursive: true, force: true }));

const projectDir = projectCopy({ '.env': `KEY=${SECRET}` });
const HEADER = "import { it, expect } from 'vitest';\nimport fs from 'node:fs';\nimport net from 'node:net';\n";
const ENV = `it('env', () => { expect(JSON.stringify(process.env)).not.toContain('${SECRET}'); });\n`
  + "it('.env проекта', () => { expect(fs.existsSync('.env')).toBe(false); });\n";
const HOST = `it('файл хоста', () => { expect(fs.existsSync('${hostFile}')).toBe(false); });\n`;
const DEEP = `
it('окружение чужих процессов', () => {
  const seen = fs.readdirSync('/proc').filter((p) => /^\\d+$/.test(p)).map((p) => {
    try { return fs.readFileSync('/proc/' + p + '/environ', 'utf8'); } catch { return ''; }
  });
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.join()).not.toContain('${SECRET}');
});
it('node_modules только для чтения', () => {
  expect(() => fs.appendFileSync('node_modules/vitest/package.json', ' ')).toThrow(/EROFS/);
});
it('нет сети', async () => {
  const code = await new Promise((resolve) => {
    net.connect(443, '1.1.1.1').on('connect', () => resolve('connected')).on('error', (e) => resolve(e.code));
  });
  expect(code).toBe('ENETUNREACH');
});
`;
const run = (content: string) => runSandbox({
  projectDir, targetFile: 'src/math.ts', testFile: { path: 'src/evil.test.ts', content: HEADER + content }, flakyRuns: 1, withMutation: false,
}).tests_pass;

test('docker: ключи, файлы хоста, node_modules и сеть недоступны', () => {
  assert.equal(run(ENV + HOST + DEEP), true);
});

test('process: ключей в env нет, но файлы хоста видны (поэтому режим не по умолчанию)', () => {
  process.env.TESTDUEL_ISOLATION = 'process';
  try {
    assert.equal(run(ENV), true);
    assert.equal(run(HOST), false); // заодно контроль: проба действительно находит секрет
  } finally {
    delete process.env.TESTDUEL_ISOLATION;
  }
});

test('недоступный Docker — ошибка, а не тихий запуск без изоляции', () => {
  const PATH = process.env.PATH;
  process.env.TESTDUEL_DOCKER_IMAGE = 'testduel/other'; // сбрасывает кэш готовности
  process.env.PATH = '/nonexistent';
  try {
    assert.throws(() => run(ENV), /Docker недоступен/);
  } finally {
    process.env.PATH = PATH;
    delete process.env.TESTDUEL_DOCKER_IMAGE;
  }
});
