import { readFileSync, readdirSync, realpathSync } from 'node:fs';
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

function unwrap(value) {
  while (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isTypeAssertionExpression(value)
    || ts.isSatisfiesExpression(value) || ts.isNonNullExpression(value)) value = value.expression;
  return value;
}

// Resolve declarations instead of collecting loader names file-wide. A function
// can refer to a later declaration or shadow it with a parameter of the same name.
function requireLoader(source, checker) {
  const imports = new Map();
  const remember = (name, role) => imports.set(checker.getSymbolAtLocation(name), role);
  for (const node of source.statements) {
    if (!ts.isImportDeclaration(node) || !['module', 'node:module'].includes(node.moduleSpecifier.text)) continue;
    const bindings = node.importClause?.namedBindings;
    if (node.importClause?.name) remember(node.importClause.name, 'module');
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) remember(bindings.name, 'module');
    else for (const spec of bindings.elements) {
      if ((spec.propertyName ?? spec.name).text === 'createRequire') remember(spec.name, 'factory');
    }
  }

  function role(expr, seen) {
    const node = unwrap(expr);
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      if (!symbol) return node.text === 'require' ? 'loader' : undefined;
      if (imports.has(symbol)) return imports.get(symbol);
      const declaration = symbol.valueDeclaration;
      if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer && !seen.has(symbol)) {
        seen.add(symbol);
        return role(declaration.initializer, seen);
      }
    } else if (ts.isCallExpression(node)) {
      if (role(node.expression, seen) === 'factory') return 'loader';
    } else if (ts.isPropertyAccessExpression(node)) {
      if (node.name.text === 'createRequire' && role(node.expression, seen) === 'module') return 'factory';
      if (node.name.text === 'resolve' && role(node.expression, seen) === 'loader') return 'resolver';
    }
  }
  return node => {
    if (!ts.isCallExpression(node)) return false;
    const kind = role(node.expression, new Set());
    return kind === 'loader' || kind === 'resolver';
  };
}

function moduleSpecifier(node, requireCall) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (ts.isImportTypeNode(node)) return ts.isLiteralTypeNode(node.argument) ? node.argument.literal : node.argument;
  if (requireCall(node) || (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)) {
    return unwrap(node.arguments[0] ?? node);
  }
}

const coreGraph = new Map();
const entryPoints = new Set(['index.ts', 'library.ts', 'documents.ts']);

function localImport(root, pkg, file, target, line, fail) {
  target = target.split(/[?#]/, 1)[0];
  const local = target.startsWith('@/') ? resolve(root, 'src', target.slice(2)) : resolve(dirname(file), target);
  function check(path) {
    const name = relative(root, path);
    if (isAbsolute(name) || name.split(sep).some(part => part === '..' || part === 'node_modules')) {
      fail('Use the public workspace entry point');
    }
  }
  check(local);
  // Resolve emitted .js names, aliases and index modules to their actual TS sources.
  const resolved = ts.resolveModuleName(local, resolve(file), {
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  }, ts.sys).resolvedModule;
  if (!resolved) return; // The compiler handles missing modules and asset declarations.
  const path = realpathSync(resolved.resolvedFileName);
  check(path);
  if (pkg.name !== '@prism/core' || path === resolve(root, 'package.json')) return;
  const from = relative(join(root, 'src'), file);
  const to = relative(join(root, 'src'), path);
  if (to.startsWith('..' + sep)) fail('Core must import its own source directly');
  if (entryPoints.has(to) && from !== 'index.ts' && !(from === 'documents.ts' && to === 'library.ts')) {
    fail('Core modules cannot depend on the public entry, compatibility facade or composition root');
  }
  const edges = coreGraph.get(file) ?? [];
  edges.push({ target: relative(process.cwd(), path), line });
  coreGraph.set(file, edges);
}

// Include type-only edges. A service should never need its own assembly to
// describe a dependency, even when TypeScript erases that import at runtime.
function checkCycles(graph) {
  const complete = new Set();
  const active = new Map();
  const path = [];
  function visit(file) {
    if (complete.has(file)) return;
    if (active.has(file)) {
      const cycle = [...path.slice(active.get(file)), file];
      throw new Error('Core dependency cycle: ' + cycle.join(' -> '));
    }
    active.set(file, path.length);
    for (const edge of graph.get(file) ?? []) {
      path.push(file + ':' + edge.line);
      visit(edge.target);
      path.pop();
    }
    active.delete(file);
    complete.add(file);
  }
  for (const file of graph.keys()) visit(file);
}

function checkSource({ root, pkg, file }, source, checker) {
  const requireCall = requireLoader(source, checker);
  function visit(node) {
    const spec = moduleSpecifier(node, requireCall);
    if (spec) {
      const line = source.getLineAndCharacterOfPosition(spec.getStart(source)).line + 1;
      if (!ts.isStringLiteralLike(spec)) throw new Error(`${file}:${line} Use a literal module specifier`);
      const target = spec.text;
      const fail = reason => { throw new Error(`${file}:${line} ${reason} (${target})`); };
      if (target.startsWith('.') || target.startsWith('@/') || isAbsolute(target)) {
        localImport(root, pkg, file, target, line, fail);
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

const files = [];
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
    for (const file of readdirSync(src, { recursive: true }).sort()) {
      if (!/\.[cm]?tsx?$/.test(file)) continue;
      files.push({ root, pkg, file: join(src, file) });
    }
  }
}
// Bind just the workspace sources. Dependency declarations and installed type
// definitions are unnecessary for recognizing local names and loader aliases.
const program = ts.createProgram(files.map(item => item.file), {
  types: [], noLib: true, noResolve: true, moduleDetection: ts.ModuleDetectionKind.Force,
});
const checker = program.getTypeChecker();
for (const item of files) checkSource(item, program.getSourceFile(item.file), checker);
checkCycles(coreGraph);
console.log(`Checked workspace boundaries in ${files.length} TypeScript files.`);
