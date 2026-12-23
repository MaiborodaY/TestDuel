// TestDuel — rules for the models: the team's testing guidelines (if any) + role rules.
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

const dir = path.join(path.dirname(url.fileURLToPath(import.meta.url)), '..', 'rules');

// Each team has its own guidelines, so they are not part of the TestDuel repository: the file is put in rules/
// (that file is in .gitignore) or named in TESTDUEL_GUIDELINES. Without it models get only the role rules.
export function guidelinesFile(env: NodeJS.ProcessEnv = process.env): string | null {
  const named = env.TESTDUEL_GUIDELINES;
  if (named) {
    // an explicitly named file that is not found is a setup error, not a reason to silently write tests without rules
    if (!fs.existsSync(named)) throw new Error(`TESTDUEL_GUIDELINES: file not found: ${named}`);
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
