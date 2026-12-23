// TestDuel — what the project can test React components and hooks with. We add no dependencies to their project:
// the test must pass in its CI as is, so it is written with what the project already has installed.
import fs from 'node:fs';
import path from 'node:path';
import type { FileKind } from './files.ts';

export interface UiSupport {
  // dom    — Testing Library and a DOM environment: render, events, hooks (renderHook);
  // static — react-dom only: render to a string on the server, first render without events and effects;
  // none   — nothing to render with.
  mode: 'dom' | 'static' | 'none';
  environment: 'jsdom' | 'happy-dom' | null; // DOM environment installed in the project
  byDefault: boolean;                        // it is also set in vitest config: no directive needed in the test file
  userEvent: boolean;                        // @testing-library/user-event is present
}

const CONFIGS = ['vitest.config', 'vite.config'].flatMap((name) => ['.ts', '.mts', '.js', '.mjs'].map((ext) => name + ext));

export function detectUiSupport(projectDir: string, nodeModules = path.join(projectDir, 'node_modules')): UiSupport {
  const has = (pkg: string): boolean => fs.existsSync(path.join(nodeModules, pkg, 'package.json'));
  let configured: 'jsdom' | 'happy-dom' | null = null;
  for (const name of CONFIGS) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(projectDir, name), 'utf8');
    } catch {
      continue;
    }
    const found = /\benvironment\s*:\s*['"](jsdom|happy-dom)['"]/.exec(text);
    if (found) {
      configured = found[1] as 'jsdom' | 'happy-dom';
      break;
    }
  }
  const environment = configured && has(configured) ? configured : has('jsdom') ? 'jsdom' : has('happy-dom') ? 'happy-dom' : null;
  return {
    mode: has('@testing-library/react') && environment ? 'dom' : has('react-dom') ? 'static' : 'none',
    environment,
    byDefault: environment !== null && environment === configured,
    userEvent: has('@testing-library/user-event'),
  };
}

const MOCKS = 'Replace child components, context and hooks that reach outside the subject with `vi.mock` at the module boundary, the way existing component tests in this repository do. Use doubles to isolate the subject, never to replace it.';
const VISIBLE = 'Assert on what a user observes (text, links, attributes such as `disabled` or `aria-*`) rather than on CSS class names or markup structure, unless nothing else shows the behavior.';
const STATIC_LIMIT = 'A static render is the first render only: effects do not run, events cannot be fired and state cannot change. Do not try to test event handlers or effects, and do not add dependencies or a DOM environment to reach them. Mutants inside handlers and effects cannot be noticed by any test in this repository: they are not gaps in the test.';

// What to tell the models about testing a component or hook in this project (same for writer and reviewer).
export function uiFacts(kind: FileKind, ui: UiSupport): string[] {
  if (kind !== 'ui' && kind !== 'hook') return [];
  if (ui.mode === 'dom') {
    const environment = ui.byDefault
      ? `in the \`${ui.environment}\` environment, which is the project default`
      : `in the \`${ui.environment}\` environment; the project default is not a DOM, so the first line of the test file must be \`// @vitest-environment ${ui.environment}\``;
    return [
      kind === 'ui'
        ? `The module under test is a React component. Test it with \`render\` and \`screen\` from '@testing-library/react' ${environment}. Find elements the way a user does: by role, label or text.`
        : `The module under test is a React hook. Test it with \`renderHook\` (and \`act\` for updates) from '@testing-library/react' ${environment}.`,
      ui.userEvent
        ? "Fire interactions with '@testing-library/user-event'."
        : "'@testing-library/user-event' is not installed: fire interactions with `fireEvent` from '@testing-library/react'.",
      MOCKS, ...(kind === 'ui' ? [VISIBLE] : []),
    ];
  }
  if (ui.mode === 'static') {
    return [
      kind === 'ui'
        ? "The module under test is a React component. This repository has no DOM test environment (no jsdom or happy-dom) and no Testing Library, so render the component with `renderToStaticMarkup` from 'react-dom/server' and assert on the returned HTML string."
        : "The module under test is a React hook. This repository has no DOM test environment and no Testing Library, so `renderHook` is unavailable: the hook can only be observed through a small probe component rendered with `renderToStaticMarkup` from 'react-dom/server'.",
      STATIC_LIMIT, MOCKS, ...(kind === 'ui' ? [VISIBLE] : []),
    ];
  }
  return [`The module under test is a React ${kind === 'ui' ? 'component' : 'hook'}, but \`react-dom\` is not installed, so nothing can render it in a test. Test only what can be called as a plain function.`];
}

// Why a file of this kind is not queued in this project; null — it is queued.
export function unsupportedReason(kind: FileKind, mode: UiSupport['mode']): string | null {
  if (kind === 'ui' && mode === 'none') return 'React component: `react-dom` is not installed, so a test has nothing to render it with';
  if (kind === 'hook' && mode !== 'dom') return 'React hook: testing it needs a DOM environment and @testing-library/react, which this repository does not have';
  return null;
}

// Caveat for a human in the summaries: what component tests in this project cannot check.
export function uiNote(kind: FileKind, ui: UiSupport | null): string | null {
  if (!ui || ui.mode !== 'static' || (kind !== 'ui' && kind !== 'hook')) return null;
  return 'Component tests in this repository are static renders (it has no DOM test environment and no Testing Library): event handlers and effects are out of reach, so mutants there stay unnoticed whatever the test.';
}
