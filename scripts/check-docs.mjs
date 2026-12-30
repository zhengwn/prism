import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { deploymentBuilds } from './deployment-builds.mjs';

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
const json = file => JSON.parse(read(file));
const version = json('package.json').version;
for (const obsolete of ['package-lock.json', 'python/uv.lock']) {
  assert(!existsSync(obsolete), obsolete + ' belongs to the archived desktop workspace. Use pnpm here.');
}
assert.match(version, /^\d+\.\d+\.\d+$/);
for (const parent of ['apps', 'packages']) {
  for (const item of readdirSync(parent, { withFileTypes: true })) {
    if (!item.isDirectory()) continue;
    const file = join(parent, item.name, 'package.json');
    assert.equal(json(file).version, version, file);
  }
}
assert(read('docs/ARCHITECTURE.md').includes(version), 'Architecture missing service version');
assert(existsSync('docs/PLAN-' + version + '.md'), 'Missing development plan');

// The active milestone may be ahead of the engineering version.
const plan = read('AGENTS.md').match(/\(docs\/(PLAN-\d+\.\d+\.\d+\.md)\)/)?.[1];
assert(plan && existsSync('docs/' + plan), 'Missing active plan in AGENTS.md');
for (const file of ['docs/ARCHITECTURE.md', 'docs/PRODUCT.md', 'docs/CONTRIBUTING.md', 'docs/README.md']) {
  assert(read(file).includes(plan + ')'), file + ' missing link to ' + plan);
}

// Check what readers see before the first section. A link in the footer or a
// version number belonging to the desktop archive cannot stand in for the status.
function overview(file) {
  const intro = read(file).split(/^## /m, 1)[0];
  const manifest = relative(dirname(file), 'package.json').replaceAll('\\', '/');
  assert(intro.includes('[`' + version + '`](' + manifest + ')'), file + ' missing package version ' + version + ' in overview');
  const milestones = [...intro.matchAll(/\[([^\]]+)\]\((?:docs\/)?(PLAN-(\d+\.\d+\.\d+)\.md)\)/g)];
  for (const [, label, target, number] of milestones) {
    assert.equal(label.match(/\d+\.\d+\.\d+/)?.[0], number, file + ' misleading label for ' + target);
  }
  return new Set(milestones.map(match => match[2]));
}
const roadmap = overview('docs/ROADMAP.md');
assert(roadmap.has(plan), 'Roadmap overview missing active plan ' + plan);
for (const file of ['README.md', 'docs/README.en.md']) {
  assert.deepEqual(overview(file), roadmap, file + ' overview milestones differ from the roadmap');
}

// The guide is the build comparison linked from the architecture. Allow extra
// entries and any ordering. Only require coverage for kits the installer names.
const deployment = read('docs/DEPLOY-VERIFY.md');
const comparison = deploymentBuilds(deployment);
const lookup = read('deploy/docker/install.sh').match(/^previous_build\s*\(\)\s*\{([\s\S]*?)^\}/m)?.[1];
const previous = [...(lookup ?? '').matchAll(/\)\s*echo\s+['"]?([a-f0-9]{7,40})\b/g)];
assert(previous.length, 'Unable to read the installer’s previous build IDs');
for (const [, build] of previous) {
  assert(comparison.has(build), 'docs/DEPLOY-VERIFY.md missing installer build ' + build);
}

// The cloud walkthrough and the local demo deliberately store different evidence.
// Check the quoted text against the linked exercise, independent of the answer wording.
const home = read('README.md');
function atlasExcerpt(href) {
  const row = home.split('\n').find(line => line.startsWith('|') && line.includes('](' + href + ')'));
  const excerpt = row?.split('|')[2]?.trim();
  assert(excerpt, 'Missing Atlas evidence for ' + href);
  return excerpt;
}
const firstWrite = [...deployment.matchAll(/```text\n([\s\S]*?)\n *```/g)]
  .map(match => match[1]).find(code => code.includes('prism_create_document'));
const demo = atlasExcerpt('#在本机试用');
assert(firstWrite?.includes(atlasExcerpt('docs/DEPLOY-VERIFY.md#让-agent-写第一篇文档')), 'Missing evidence in first write');
assert(home.split('\n').some(line => line.trimStart().startsWith('> ') && line.includes(demo))
  && !firstWrite.includes(demo), 'The longer Atlas excerpt must come from the local demo');

const schema = read('packages/database/src/schema.ts').match(/export const schemaVersion = (\d+);/)?.[1];
assert(schema, 'Could not determine current SQLite schema');
for (const file of ['README.md', 'docs/README.en.md', 'docs/OPERATIONS.md', 'docs/ARCHITECTURE.md']) {
  const versions = [...read(file).matchAll(/\bschema (\d+)\b/gi)].map(match => Number(match[1]));
  assert.equal(Math.max(...versions), Number(schema), file + ' has a stale SQLite schema');
}

function keys(data, prefix = '') {
  return Object.entries(data).flatMap(([key, value]) => typeof value === 'string'
    ? [prefix + key + ' ' + (value.match(/{{[^}]+}}/g) ?? []).sort().join(' ')]
    : keys(value, prefix + key + '.')).sort();
}
const locale = language => json('apps/web/src/i18n/' + language + '.json');
assert.deepEqual(keys(locale('en')), keys(locale('zh')), 'Unpaired translations or interpolation values');

// Paired locale files can still both be missing a static key used by the UI.
const languages = ['zh', 'en'].map(locale);
const web = 'apps/web/src';
let calls = 0;
for (const name of readdirSync(web, { recursive: true }).filter(name => /\.tsx?$/.test(name))) {
  const file = ts.createSourceFile(name, read(join(web, name)), ts.ScriptTarget.Latest);
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 't') {
      const [key] = node.arguments;
      if (key && ts.isStringLiteralLike(key)) {
        for (const entries of languages) {
          const value = key.text.split('.').reduce((entry, segment) => entry?.[segment], entries);
          assert.equal(typeof value, 'string', name + ' uses missing translation ' + key.text);
        }
        calls++;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
}
console.log('Checked ' + calls + ' static translation calls.');

const markdown = [
  ...readdirSync('.').filter(f => f.endsWith('.md')),
  ...['docs', 'assets', '.github'].flatMap(dir => readdirSync(dir, { recursive: true })
    .filter(f => f.endsWith('.md')).map(f => join(dir, f))),
];
let links = 0;
for (const file of markdown) {
  let fenced = false;
  for (const line of read(file).split('\n')) {
    if (line.startsWith('```')) fenced = !fenced;
    if (fenced) continue;
    for (const [, url] of line.matchAll(/\]\(([^\s)]+)\)/g)) {
      if (/^https?:/.test(url)) continue;
      const [path, anchor] = decodeURIComponent(url).split('#');
      const target = path ? resolve(dirname(file), path) : resolve(file);
      assert(!relative('.', target).startsWith('..') && existsSync(target), file + ' has missing link ' + url);
      if (anchor && target.endsWith('.md')) {
        const ids = Array.from(read(target).matchAll(/^#+ (.+)$/gm), ([, title]) =>
          title.trim().toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, '').replaceAll(' ', '-'));
        assert(ids.includes(anchor), file + ' has missing anchor ' + url);
      }
      links++;
    }
  }
  assert(!fenced, file + ' has unclosed code fence');
  for (const [, sample] of read(file).matchAll(/```json\n([\s\S]*?)\n```/g)) JSON.parse(sample);
}
console.log('Checked ' + markdown.length + ' Markdown files, ' + links + ' links, workspace versions and translations.');
await import('./check-architecture.mjs');
