import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { changedLines, mergeRanges, parseDiff } from '../src/git.ts';
import { git, gitProject } from './helpers.ts';

test('parseDiff: added and changed lines of the new version, deletions do not count', () => {
  const diff = [
    'diff --git a/src/a.ts b/src/a.ts', 'index 1..2 100644', '--- a/src/a.ts', '+++ b/src/a.ts',
    '@@ -3 +3,2 @@ function x()', '+added', '+++ looks like a header but is code',
    '@@ -10,2 +11,0 @@', '-removed', '-removed',
    '@@ -20 +19 @@', '-old', '+new',
    'diff --git a/gone.ts b/gone.ts', 'deleted file mode 100644', '--- a/gone.ts', '+++ /dev/null', '@@ -1,3 +0,0 @@', '-x', '-y', '-z',
    'diff --git a/only removed.ts b/only removed.ts', '--- a/only removed.ts', '+++ b/only removed.ts', '@@ -5 +4,0 @@', '-x',
    'diff --git a/with space.ts b/with space.ts', 'new file mode 100644', '--- /dev/null', '+++ b/with space.ts', '@@ -0,0 +1,4 @@',
  ].join('\n');
  assert.deepEqual([...parseDiff(diff)], [['src/a.ts', [[3, 4], [19, 19]]], ['with space.ts', [[1, 4]]]]);
});

test('mergeRanges merges overlapping and adjacent ranges', () => {
  assert.deepEqual(mergeRanges([[10, 12], [1, 2], [3, 3], [11, 20], [30, 30]]), [[1, 3], [10, 20], [30, 30]]);
});

test('changedLines: as in a pull request: branch commits, uncommitted changes and new files; unrelated commits in base do not count', () => {
  const dir = gitProject();
  const edit = (file: string, change: (s: string) => string): void => {
    fs.writeFileSync(path.join(dir, file), change(fs.readFileSync(path.join(dir, file), 'utf8')));
  };
  git(dir, 'branch', '-m', 'main');
  git(dir, 'switch', '-q', '-c', 'feature');
  edit('src/math.ts', (s) => s.replace('return value;', 'return value; // committed'));
  git(dir, 'commit', '-qam', 'feature work');
  git(dir, 'switch', '-q', 'main');
  edit('package.json', (s) => s.replace('"1.0.0"', '"1.0.1"'));
  git(dir, 'commit', '-qam', 'unrelated work on main');
  git(dir, 'switch', '-q', 'feature');
  edit('src/math.ts', (s) => `// uncommitted\n${s}`);
  fs.writeFileSync(path.join(dir, 'src/new.ts'), 'export const a = 1;\nexport const b = 2;\n');

  const { files } = changedLines(dir, 'main');
  assert.deepEqual(files.get('src/math.ts'), [[1, 1], [26, 26]]);
  assert.deepEqual(files.get('src/new.ts'), [[1, 2]]); // the file has two lines
  assert.equal(files.has('package.json'), false);
  assert.throws(() => changedLines(dir, 'no-such-branch'), /No common ancestor with "no-such-branch"/);
});
