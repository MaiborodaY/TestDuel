// React components and hooks: what the project can test them with and what the models are told about it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildContext, renderContext } from '../src/context.ts';
import { renderCoverSummary } from '../src/cover.ts';
import { classify } from '../src/files.ts';
import { detectUiSupport, uiNote, unsupportedReason } from '../src/ui.ts';
import { fixtureDir } from './helpers.ts';

const installed = (...names: string[]): Record<string, string> => Object.fromEntries(names.map((n) => [`node_modules/${n}/package.json`, '{"version":"1.0.0"}']));
const jsdomByDefault = { 'vitest.config.ts': "export default { test: { globals: true, environment: 'jsdom' } };\n" };

test('what the project can test components with: by installed packages and settings, not by guessing', () => {
  const support = (files: Record<string, string>) => detectUiSupport(fixtureDir(files));

  assert.deepEqual(support({}), { mode: 'none', environment: null, byDefault: false, userEvent: false });
  // only react-dom is present
  assert.deepEqual(support(installed('react', 'react-dom')), { mode: 'static', environment: null, byDefault: false, userEvent: false });
  // a DOM environment without Testing Library and Testing Library without an environment still allow only a render to string
  assert.equal(support(installed('react-dom', 'jsdom')).mode, 'static');
  assert.equal(support(installed('react-dom', '@testing-library/react')).mode, 'static');

  assert.deepEqual(support({ ...installed('react-dom', '@testing-library/react', 'jsdom'), ...jsdomByDefault }), { mode: 'dom', environment: 'jsdom', byDefault: true, userEvent: false });
  // the environment is installed, but tests run in node by default: the test file will need a directive
  assert.deepEqual(support(installed('react-dom', '@testing-library/react', '@testing-library/user-event', 'happy-dom')), { mode: 'dom', environment: 'happy-dom', byDefault: false, userEvent: true });
  // settings say one thing, another is installed: trust what is installed
  assert.deepEqual(support({ ...installed('react-dom', '@testing-library/react', 'happy-dom'), ...jsdomByDefault }), { mode: 'dom', environment: 'happy-dom', byDefault: false, userEvent: false });
});

test('file kind: a component is markup, not the .tsx extension', () => {
  assert.equal(classify('src/Button.tsx', 'export const Button = ({ text }: Props) => <button type="button">{text}</button>;'), 'ui');
  assert.equal(classify('src/Icon.tsx', 'export const Icon = () => <svg width={16} />;'), 'ui');
  assert.equal(classify('src/List.tsx', 'export const List = () => (\n  <>\n    {items}\n  </>\n);'), 'ui');
  // a store in .tsx: generic types are not markup
  assert.equal(classify('src/store/slice.tsx', "import { createSlice } from '@reduxjs/toolkit';\nconst initial: Array<string> = [];\nexport const slice = createSlice<State>({ name: 'swap' });"), 'logic');
  assert.equal(classify('src/api.tsx', 'export const load = () => fetch("/api");'), 'io');
  assert.equal(classify('src/hooks/useCart.ts', 'export const useCart = () => 1;'), 'hook');
  assert.equal(classify('src/theme.ts', "import { createContext } from 'react';\nexport const Theme = createContext('dark');"), 'hook');
  assert.equal(classify('src/math.ts', 'export const sum = (a: number, b: number) => a + b;'), 'logic');
});

// A project with tests in a separate directory, components in directories with index.tsx, imports through aliases.
const componentTest = [
  "import { renderToStaticMarkup } from 'react-dom/server';",
  "import { describe, expect, it, vi } from 'vitest';",
  '',
  "import { Card } from '@components/Card';",
  '',
  "vi.mock('@app/context', () => ({ useTheme: () => ({ theme: 'dark' }) }));",
  '',
  "describe('card', () => {",
  "    it('shows the title', () => {",
  "        expect(renderToStaticMarkup(<Card title=\"Fees\" />)).toContain('Fees');",
  '    });',
  '});',
  '',
].join('\n');
const logicTest = "import { expect, it } from 'vitest';\n\nimport { round } from '@app/helpers/round';\n\nit('rounds', () => {\n    expect(round(1.4)).toBe(1);\n});\n\nit('rounds up', () => {\n    expect(round(1.6)).toBe(2);\n});\n";
const project = (extra: Record<string, string> = {}): string => fixtureDir({
  'tsconfig.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "@components/*": ["src/app/components/*"], "@app/*": ["src/app/*"] } } }',
  'src/app/components/Badge/index.tsx': "import { useTheme } from '@app/context';\n\nexport const Badge = ({ label }: { label?: string }) => {\n    const { theme } = useTheme();\n    return label ? <span className={theme}>{label}</span> : null;\n};\n",
  'src/app/components/Card/index.tsx': 'export const Card = ({ title }: { title: string }) => <div>{title}</div>;\n',
  'src/app/context/index.ts': "export const useTheme = () => ({ theme: 'dark' });\n",
  'src/app/hooks/useCart.ts': "import { useMemo } from 'react';\n\nexport const useCart = (items: number[]) => useMemo(() => items.length, [items]);\n",
  'src/app/helpers/round.ts': 'export const round = (n: number): number => Math.round(n);\n',
  'src/tests/internal/card.test.tsx': componentTest,
  'src/tests/internal/round.test.ts': logicTest,
  'src/tests/internal/badgeLabel.test.tsx': componentTest.replaceAll('Card', 'Badge').replace('title="Fees"', 'label="Fees"'),
  ...installed('react', 'react-dom'),
  ...extra,
});

test('a component in a project without a DOM environment: the test renders to a string, as the project already does', () => {
  const ctx = buildContext(project(), 'src/app/components/Badge/index.tsx');

  assert.equal(ctx.kind, 'ui');
  assert.equal(ctx.ui?.mode, 'static');
  // the file is named after the component directory, can hold markup, and imports like the other tests
  assert.equal(ctx.testPath, 'src/tests/internal/Badge.test.tsx');
  assert.equal(ctx.importSpecifier, '@components/Badge');
  assert.deepEqual(ctx.existingTests.map((t) => t.file), ['src/tests/internal/badgeLabel.test.tsx']);
  // the sample is another component's test, although the test of a plain function is shorter
  assert.equal(ctx.styleSample?.file, 'src/tests/internal/card.test.tsx');

  const text = renderContext(ctx);
  assert.match(text, /- The module under test is a React component\. This repository has no DOM test environment \(no jsdom or happy-dom\) and no Testing Library, so render the component with `renderToStaticMarkup` from 'react-dom\/server' and assert on the returned HTML string\./);
  assert.match(text, /- A static render is the first render only: effects do not run, events cannot be fired and state cannot change\. Do not try to test event handlers or effects, and do not add dependencies or a DOM environment to reach them\. Mutants inside handlers and effects cannot be noticed by any test in this repository: they are not gaps in the test\./);
  assert.match(text, /- Replace child components, context and hooks that reach outside the subject with `vi\.mock` at the module boundary/);
  assert.match(text, /- Assert on what a user observes .* rather than on CSS class names or markup structure/);
  assert.doesNotMatch(text, /testing-library\/react'|renderHook/);
});

test('a component and a hook in a project with Testing Library: DOM render, events, renderHook', () => {
  const rtl = installed('@testing-library/react', 'jsdom');
  const component = renderContext(buildContext(project(rtl), 'src/app/components/Badge/index.tsx'));
  assert.match(component, /Test it with `render` and `screen` from '@testing-library\/react' in the `jsdom` environment; the project default is not a DOM, so the first line of the test file must be `\/\/ @vitest-environment jsdom`\. Find elements the way a user does: by role, label or text\./);
  assert.match(component, /'@testing-library\/user-event' is not installed: fire interactions with `fireEvent`/);
  assert.doesNotMatch(component, /renderToStaticMarkup` from|static render is the first render/);

  const configured = renderContext(buildContext(project({ ...rtl, ...installed('@testing-library/user-event'), ...jsdomByDefault }), 'src/app/components/Badge/index.tsx'));
  assert.match(configured, /in the `jsdom` environment, which is the project default\./);
  assert.match(configured, /Fire interactions with '@testing-library\/user-event'\./);
  assert.doesNotMatch(configured, /@vitest-environment/);

  const hook = buildContext(project(rtl), 'src/app/hooks/useCart.ts');
  assert.equal(hook.kind, 'hook');
  assert.equal(hook.testPath, 'src/tests/internal/useCart.test.tsx'); // a wrapper with a provider needs markup
  assert.match(renderContext(hook), /The module under test is a React hook\. Test it with `renderHook` \(and `act` for updates\) from '@testing-library\/react'/);
});

test('a regular file: the models are told nothing about components', () => {
  const ctx = buildContext(project(), 'src/app/helpers/round.ts');
  assert.equal(ctx.kind, 'logic');
  assert.equal(ctx.ui, null);
  assert.equal(ctx.testPath, 'src/tests/internal/round.extra.test.ts');
  assert.doesNotMatch(renderContext(ctx), /React component|React hook|static render/);
});

test('what is not queued and what the summary notes', () => {
  // a component only if there is something to render it with; a hook only with a DOM environment and Testing Library
  assert.equal(unsupportedReason('ui', 'static'), null);
  assert.equal(unsupportedReason('ui', 'dom'), null);
  assert.equal(unsupportedReason('ui', 'none'), 'React component: `react-dom` is not installed, so a test has nothing to render it with');
  assert.equal(unsupportedReason('hook', 'dom'), null);
  assert.equal(unsupportedReason('hook', 'static'), 'React hook: testing it needs a DOM environment and @testing-library/react, which this repository does not have');
  assert.equal(unsupportedReason('logic', 'none'), null);
  assert.equal(unsupportedReason('io', 'none'), null);

  const staticOnly = detectUiSupport(project());
  const note = uiNote('ui', staticOnly);
  assert.match(note ?? '', /^Component tests in this repository are static renders .*: event handlers and effects are out of reach, so mutants there stay unnoticed whatever the test\.$/);
  assert.equal(uiNote('logic', staticOnly), null);
  assert.equal(uiNote('ui', { ...staticOnly, mode: 'dom', environment: 'jsdom' }), null);
  assert.equal(uiNote('ui', null), null);

  // the caveat gets into the file summary
  const summary = renderCoverSummary({ target: 'src/Badge.tsx', outcome: 'accepted', rounds: 1, testPath: 'src/Badge.test.tsx', suspectedDefects: [], finalTest: '', finalRun: null, transcript: [] }, { notes: [note!] });
  assert.ok(summary.includes(`- ${note}\n`), summary);
});
