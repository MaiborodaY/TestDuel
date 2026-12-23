// An "evil" generated test tries to get at the keys. A green run = it did not.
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
  + "it('project .env', () => { expect(fs.existsSync('.env')).toBe(false); });\n";
const HOST = `it('host file', () => { expect(fs.existsSync('${hostFile}')).toBe(false); });\n`;
const DEEP = `
it('environment of other processes', () => {
  const seen = fs.readdirSync('/proc').filter((p) => /^\\d+$/.test(p)).map((p) => {
    try { return fs.readFileSync('/proc/' + p + '/environ', 'utf8'); } catch { return ''; }
  });
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.join()).not.toContain('${SECRET}');
});
it('node_modules is read-only', () => {
  expect(() => fs.appendFileSync('node_modules/vitest/package.json', ' ')).toThrow(/EROFS/);
});
it('no network', async () => {
  const code = await new Promise((resolve) => {
    net.connect(443, '1.1.1.1').on('connect', () => resolve('connected')).on('error', (e) => resolve(e.code));
  });
  expect(code).toBe('ENETUNREACH');
});
`;
const run = (content: string) => runSandbox({
  projectDir, targetFile: 'src/math.ts', testFile: { path: 'src/evil.test.ts', content: HEADER + content }, flakyRuns: 1, withMutation: false,
}).tests_pass;

test('docker: keys, host files, node_modules and network are inaccessible', () => {
  assert.equal(run(ENV + HOST + DEEP), true);
});

test('process: no keys in env, but host files are visible (so not the default mode)', () => {
  process.env.TESTDUEL_ISOLATION = 'process';
  try {
    assert.equal(run(ENV), true);
    assert.equal(run(HOST), false); // also a control: the probe really finds the secret
  } finally {
    delete process.env.TESTDUEL_ISOLATION;
  }
});

test('unavailable Docker is an error, not a silent run without isolation', () => {
  const PATH = process.env.PATH;
  process.env.TESTDUEL_DOCKER_IMAGE = 'testduel/other'; // resets the readiness cache
  process.env.PATH = '/nonexistent';
  try {
    assert.throws(() => run(ENV), /Docker is unavailable/);
  } finally {
    process.env.PATH = PATH;
    delete process.env.TESTDUEL_DOCKER_IMAGE;
  }
});
