// TestDuel — инструменты анализа для проектов, где их нет. Ставятся в кэш TestDuel, а не в чужой
// репозиторий, и подключаются только внутри sandbox. Сеть нужна один раз на набор версий.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Tools } from './sandbox.ts';

const STRYKER_VERSION = '10.2.0';

export function packageVersion(nodeModules: string, name: string): string | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(nodeModules, name, 'package.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

function cacheRoot(): string {
  return process.env.TESTDUEL_CACHE_DIR
    || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'testduel');
}

// null — у проекта всё своё. Иначе — кэш с недостающим: coverage той же версии, что vitest, и Stryker.
export function ensureAnalysisTools(depsDir: string): Tools | null {
  const vitest = packageVersion(depsDir, 'vitest');
  if (!vitest) throw new Error('Пока поддерживается только Vitest: в node_modules проекта нет пакета vitest.');

  const specs: string[] = [];
  const links: string[] = [];
  if (!packageVersion(depsDir, '@vitest/coverage-v8')) {
    specs.push(`@vitest/coverage-v8@${vitest}`); // версии vitest и coverage обязаны совпадать
    links.push('@vitest/coverage-v8');
  }
  if (!packageVersion(depsDir, '@stryker-mutator/core') || !packageVersion(depsDir, '@stryker-mutator/vitest-runner')) {
    specs.push(`@stryker-mutator/core@${STRYKER_VERSION}`, `@stryker-mutator/vitest-runner@${STRYKER_VERSION}`);
  }
  if (specs.length === 0) return null;

  const key = specs.map((s) => s.replace(/^@/, '').replace(/[/@]/g, '-')).join('+');
  const dir = path.join(cacheRoot(), 'tools', key);
  if (!fs.existsSync(path.join(dir, '.ready'))) {
    const tmp = `${dir}.tmp-${process.pid}`;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ private: true }));
    console.log(`Ставлю инструменты анализа в кэш (один раз): ${specs.join(', ')}`);
    // --legacy-peer-deps: не тянуть второй экземпляр vitest (он peer) — должен использоваться проектный.
    const res = spawnSync('npm', ['install', '--legacy-peer-deps', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', ...specs], { cwd: tmp, encoding: 'utf8' });
    if (res.error || res.status !== 0) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw new Error(`Не удалось установить инструменты анализа: ${(res.error?.message ?? res.stderr).trim().slice(-1500)}`);
    }
    fs.writeFileSync(path.join(tmp, '.ready'), specs.join('\n'));
    // Тот же набор мог одновременно поставить другой запуск: готовый кэш не трогаем, им уже могут пользоваться.
    const ready = (): boolean => fs.existsSync(path.join(dir, '.ready'));
    if (ready()) {
      fs.rmSync(tmp, { recursive: true, force: true });
    } else {
      try {
        fs.rmSync(dir, { recursive: true, force: true }); // недоставленный остаток
        fs.renameSync(tmp, dir);
      } catch (err) {
        fs.rmSync(tmp, { recursive: true, force: true });
        if (!ready()) throw err;
      }
    }
  }
  return { dir: path.join(dir, 'node_modules'), links };
}
