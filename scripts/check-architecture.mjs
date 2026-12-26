import { readFileSync, readdirSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

// Keep the allowed directions independent of package.json so adding a dependency
// cannot silently introduce a new edge between layers.
const dependencies = {
  '@prism/server': ['@prism/contracts', '@prism/core', '@prism/database', '@prism/mcp'],
  '@prism/web': ['@prism/contracts', '@prism/markdown'],
  '@prism/markdown': [],
  '@prism/contracts': [],
  '@prism/core': ['@prism/contracts', '@prism/markdown'],
  '@prism/database': ['@prism/contracts', '@prism/markdown'],
  '@prism/mcp': ['@prism/contracts', '@prism/core'],
};

function allowed(name, target) {
  if (target.startsWith('@prism/')) return dependencies[name].includes(target);
  if (isBuiltin(target) && (['@prism/web', '@prism/contracts', '@prism/markdown'].includes(name))) return false;
  if (/^(?:node:sqlite|sqlite3?|better-sqlite3)(\/|$)/.test(target)) return name === '@prism/database';
  if (/^(?:fastify|@fastify)(\/|$)/.test(target)) return name === '@prism/server';
  if (/^(?:(?:node:)?(?:http|https|http2)|@modelcontextprotocol)(\/|$)/.test(target)) {
    return name === '@prism/server' || name === '@prism/mcp';
  }
  return true;
}

function moduleSpecifier(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
  if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) return node.arguments[0];
}

function checkSource(root, pkg, file) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  function visit(node) {
    const spec = moduleSpecifier(node);
    if (spec && ts.isStringLiteralLike(spec)) {
      const target = spec.text;
      const line = source.getLineAndCharacterOfPosition(spec.getStart(source)).line + 1;
      const fail = reason => { throw new Error(`${file}:${line} ${reason} (${target})`); };
      if (target.startsWith('.') || target.startsWith('@/') || isAbsolute(target)) {
        const path = target.startsWith('@/') ? resolve(root, 'src', target.slice(2)) : resolve(dirname(file), target);
        const local = relative(root, path);
        if (isAbsolute(local) || local.split(sep).some(part => part === '..' || part === 'node_modules')) {
          fail('Use the public workspace entry point');
        }
      } else if (target.startsWith('file:') || !allowed(pkg.name, target)) {
        fail(pkg.name + ' cannot import this module');
      } else if (target.startsWith('@prism/') && !pkg.dependencies?.[target]?.startsWith('workspace:')) {
        fail('Missing workspace dependency');
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

let checked = 0;
for (const parent of ['apps', 'packages']) {
  for (const dir of readdirSync(parent, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const root = join(parent, dir.name);
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    if (!Object.hasOwn(dependencies, pkg.name)) throw new Error('Missing architecture rule for ' + root);
    for (const target of Object.keys(pkg.dependencies ?? {})) {
      if (!allowed(pkg.name, target)) throw new Error(`${root}/package.json cannot depend on ${target}`);
    }
    const src = join(root, 'src');
    for (const file of readdirSync(src, { recursive: true })) {
      if (!/\.[cm]?tsx?$/.test(file)) continue;
      checkSource(root, pkg, join(src, file));
      checked++;
    }
  }
}
console.log(`Checked workspace boundaries in ${checked} TypeScript files.`);
