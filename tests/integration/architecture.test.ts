import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { expect, test } from 'vitest';

// Run the same CLI as docs:check against isolated workspaces, never editing live sources.
function check(files: Record<string, string>, serverDependencies = { '@prism/core': 'workspace:*' }) {
  using root = mkdtempDisposableSync(join(tmpdir(), 'prism-architecture-'));
  for (const [folder, dependencies] of Object.entries({
    'apps/server': serverDependencies, 'apps/web': {}, 'packages/core': {},
  })) {
    const name = '@prism/' + folder.split('/')[1];
    mkdirSync(join(root.path, folder, 'src'), { recursive: true });
    writeFileSync(join(root.path, folder, 'package.json'), JSON.stringify({ name, dependencies }));
  }
  for (const [file, content] of Object.entries(files)) {
    const path = join(root.path, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  const result = spawnSync(process.execPath, [resolve('scripts/check-architecture.mjs')], {
    cwd: root.path, encoding: 'utf8', timeout: 10000,
  });
  if (result.error) throw result.error;
  return result;
}

test('public imports, local lazy loading and one-way Core assembly remain allowed', () => {
  const result = check({
    'apps/server/src/app.ts': `
      import { createRequire } from 'node:module';
      const version = createRequire(import.meta.url)('../package.json').version;
      import type { Documents } from '@prism/core';
      export const load = () => import('@prism/core');`,
    'apps/web/src/App.tsx': "const view = () => import(('@/Reading' as const));",
    'apps/web/src/Reading.tsx': 'export const Reading = () => null;',
    'packages/core/src/index.ts': "export * from './documents.js'; export * from './library.js';",
    'packages/core/src/documents.ts': "import { createLibrary } from './library.js'; export class Documents {}",
    'packages/core/src/library.ts': "export { createLibrary } from './features/index.js';",
    'packages/core/src/features/index.ts': 'export function createLibrary() {}',
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('7 TypeScript files');
});

test('Core can read its own package metadata without creating a source edge', () => {
  const result = check({
    'packages/core/src/version.ts': `
      import { createRequire } from 'node:module';
      const load = createRequire(import.meta.url);
      export const version = load('../package.json').version;`,
  });
  expect(result.status, result.stderr).toBe(0);
});

test('a local loader does not change the meaning of other bindings with the same name', () => {
  const result = check({
    'apps/server/src/app.ts': `
      import { createRequire } from 'node:module';
      const load = createRequire(import.meta.url);
      const version = load('../package.json').version;
      function render(load: (id: string) => unknown, id: string) { return load(id); }
      function process(require: (key: string) => number) { return require(version); }`,
  });
  expect(result.status, result.stderr).toBe(0);
});

test.each([
  "export type { Person } from '@prism/core/src/person';",
  "type Person = import('../../../packages/core/src/person.js').Person;",
  "import Person = require('../../../packages/core/src/person.js');",
  "void import(`../../../packages/core/src/person.js`);",
  "require.resolve('../../../packages/core/dist/person.js');",
  "const load = createRequire(import.meta.url); load('../../../packages/core/dist/person.js');",
  "import { createRequire as make } from 'node:module'; const load = make(import.meta.url); load(target);",
  "import * as module from 'node:module'; module.createRequire(import.meta.url)(target);",
  "const load = (createRequire(import.meta.url) as NodeRequire); load('../../../packages/core/src/private.js');",
  "function read() { return load.resolve('../../../packages/core/src/private.js'); } const load = createRequire(import.meta.url);",
  "const make = createRequire; const load = make(import.meta.url); load('../../../packages/core/src/private.js');",
  'void import(destination);',
  'void import(`@prism/core/${part}`);',
  'const item = require(name);',
])('cross-package implementation paths and computed module paths are rejected: %s', source => {
  const result = check({ 'apps/server/src/app.ts': "import { createRequire } from 'node:module';\n" + source });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(join('apps', 'server', 'src', 'app.ts') + ':2');
});

test('allowed workspace dependencies still require the workspace protocol', () => {
  const result = check({ 'apps/server/src/app.ts': "import '@prism/core';" }, { '@prism/core': '1.0.0' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Missing workspace dependency');
});

test('a browser alias cannot traverse outside the Web workspace', () => {
  const result = check({ 'apps/web/src/app.tsx': "export * from '@/../../../packages/core/src/index';" });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(join('apps', 'web', 'src', 'app.tsx') + ':1');
});

test.each([
  ['features/search.ts', '../index.js'],
  ['features/search.ts', '../library.js'],
  ['features/search.ts', '../documents.js'],
  ['features/search.ts', '../library.js?variant'],
  ['library.ts', './documents.js'],
  ['documents.ts', './index.js'],
])('Core %s cannot depend back on %s even for types', (file, target) => {
  const result = check({
    'packages/core/src/index.ts': '', 'packages/core/src/library.ts': '', 'packages/core/src/documents.ts': '',
    ['packages/core/src/' + file]: '\nexport type { Store } from ' + JSON.stringify(target) + ';',
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(join(file) + ':2');
  expect(result.stderr).toContain(target);
});

test('a mixed type and runtime Core cycle identifies each edge with the original line number', () => {
  const result = check({
    'packages/core/src/a.ts': "\nimport './b.js';",
    'packages/core/src/b.ts': "\n\nexport type { Store } from './feature/index.js';",
    'packages/core/src/feature/index.ts': "type Store = typeof import('../a.js');",
  });
  expect(result.status).toBe(1);
  expect(result.stderr.replaceAll('\\', '/')).toMatch(/a\.ts:2 -> .*b\.ts:3 -> .*feature\/index\.ts:1 -> .*a\.ts/);
});
