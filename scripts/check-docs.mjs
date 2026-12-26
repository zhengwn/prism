import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import assert from 'node:assert/strict';

const read = file => readFileSync(file, 'utf8');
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
for (const file of ['README.md', 'docs/README.en.md', 'docs/ROADMAP.md', 'docs/ARCHITECTURE.md']) {
  assert(read(file).includes(version), file + ' missing service version');
}
assert(existsSync('docs/PLAN-' + version + '.md'), 'Missing development plan');

function keys(data, prefix = '') {
  return Object.entries(data).flatMap(([key, value]) => typeof value === 'string'
    ? [prefix + key] : keys(value, prefix + key + '.')).sort();
}
const locale = language => json('apps/web/src/i18n/' + language + '.json');
assert.deepEqual(keys(locale('en')), keys(locale('zh')), 'Unpaired translations');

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
