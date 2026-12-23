// TestDuel — правила для моделей: общие принципы тестирования команды (если есть) + правила роли.
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

const dir = path.join(path.dirname(url.fileURLToPath(import.meta.url)), '..', 'rules');

// Общие принципы у каждой команды свои, поэтому в репозиторий TestDuel они не входят: файл кладут в rules/
// (он в .gitignore) или называют в TESTDUEL_GUIDELINES. Без него моделям уходят только правила роли.
export function guidelinesFile(env: NodeJS.ProcessEnv = process.env): string | null {
  const named = env.TESTDUEL_GUIDELINES;
  if (named) {
    // названный явно и не найденный файл — ошибка настройки, а не повод молча писать тесты без правил
    if (!fs.existsSync(named)) throw new Error(`TESTDUEL_GUIDELINES: файл не найден: ${named}`);
    return path.resolve(named);
  }
  const local = path.join(dir, 'AUTOMATED_TESTING_GUIDELINES.md');
  return fs.existsSync(local) ? local : null;
}

export function loadRules(role: 'writer' | 'reviewer', guidelines: string | null = guidelinesFile()): string {
  const read = (file: string): string => fs.readFileSync(file, 'utf8').trim();
  const roleRules = read(path.join(dir, `${role}.md`));
  return guidelines ? `${read(guidelines)}\n\n${roleRules}\n` : `${roleRules}\n`;
}
