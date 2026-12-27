import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { Attachment, DocumentAnchor, LibraryPage, SourceSnapshot } from '@prism/contracts';
import { internalPath, literalAutolink, parseMarkdown } from '@prism/markdown';
import { AgentError } from './agents.js';
import type { DocumentStore } from './documents.js';
import { identifier, PageError } from './page-input.js';

export type ExportFile = { path: string; content: string | Attachment };

type RecordFile = {
  path: string;
  fixed: boolean;
  backlinks: Set<string>;
  history: Set<string>;
};
type Edit = { start: number; end: number; value: string };
type Document = RecordFile & {
  kind: 'document';
  data: LibraryPage;
  anchors: Map<string, DocumentAnchor>;
  referenced: Set<string>;
  children: Document[];
  edits: Edit[];
  outgoing: Set<string>;
  citations: string[];
  related: string[];
  unavailable: boolean;
};
type Source = RecordFile & { kind: 'source'; data: SourceSnapshot };
type Item = Document | Source;
const index = 'index.md';

// Keep the logical ID, not the content digest, in each name. Equal-title siblings,
// normalization/case collisions and distinct attachments with identical bytes are independent.
function suffix(id: string) {
  return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
    ? id : createHash('sha256').update(id).digest('hex');
}

function stem(title: string, id: string) {
  const text = title.normalize('NFKC').replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '');
  const prefix = Array.from(text).slice(0, 24);
  // Some filesystems decompose Hangul and accented characters when storing names.
  while (Buffer.byteLength(prefix.join('').normalize('NFD')) > 128) prefix.pop();
  // A case-only rename must not alias the old managed path on a case-insensitive volume.
  const spelling = createHash('sha256').update(title).digest('hex').slice(0, 12);
  return (prefix.join('') || 'item') + '--' + spelling + '--' + suffix(id);
}

function attachmentPath(file: Attachment) {
  const ext = /(?:\.(?:tar\.)?[A-Za-z0-9]{1,16})$/i.exec(file.name)?.[0] ?? '';
  return 'attachments/' + stem(file.name.slice(0, file.name.length - ext.length), file.id) + ext;
}

function documentPath(parent: Document | undefined, title: string, id: string) {
  const dir = parent ? parent.path.slice(0, -3) : 'documents';
  const name = stem(title, id) + '.md';
  const path = dir + '/' + name;
  // Deep trees retain parent and child links even when the directory chain must restart.
  return parent && Buffer.byteLength(path.normalize('NFD')) > 640
    ? 'documents/_deep/' + suffix(parent.data.id) + '/' + name : path;
}

function relative(from: string, to: string) {
  const path = posix.relative('/' + posix.dirname(from), '/' + to).split('/').map(encodeURIComponent).join('/');
  return path.startsWith('../') ? path : './' + path;
}

function literal(text: string) {
  return text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').replace(/[\\`*_~|[\]<>!&]/g, '\\$&');
}

function link(from: string, target: Item, fragment = '') {
  const { title, version } = target.data;
  return '[' + literal(title) + (target.fixed ? ' · 固定 v' : ' · v') + version + '](' + relative(from, target.path) + fragment + ')';
}

function metadata(fields: Record<string, unknown>) {
  // JSON strings are valid in YAML. Keep untrusted labels inert even in a viewer
  // that treats the front matter as Markdown, without changing the decoded values.
  const lines = Object.entries(fields).map(([key, value]) => {
    const json = JSON.stringify(value).replace(/"(?:[^"\\]|\\.)*"/g, token =>
      token.replace(/[<>\x60[\]\u2028\u2029]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')));
    return key + ': ' + json;
  });
  return ['---', ...lines, '---'].join('\n');
}

// Source snapshots and verbatim quotations are evidence, not Markdown instructions.
function verbatim(text: string) {
  let length = 3;
  for (const run of text.matchAll(/`+/g)) length = Math.max(length, run[0].length + 1);
  const fence = '`'.repeat(length);
  return fence + 'text\n' + text + '\n' + fence;
}

function section(lines: string[], title: string, items: Iterable<string>) {
  const list = Array.from(items, item => '- ' + item);
  if (list.length) lines.push('## ' + title, list.join('\n'));
}

function route(url: string) {
  const match = /^#(doc|source)\/([a-zA-Z0-9_-]{1,128})(?:\/(revisions|snapshots)\/([1-9]\d{0,15}))?(?:\/anchors\/([a-zA-Z0-9_-]{1,128}))?$/.exec(url);
  if (!match) return;
  const document = match[1] === 'doc';
  if (match[3] && match[3] !== (document ? 'revisions' : 'snapshots')) return;
  if (!document && match[5]) return;
  const version = match[4] === undefined ? undefined : Number(match[4]);
  if (version !== undefined && !Number.isSafeInteger(version)) return;
  return { document, id: match[2]!, version, anchor: match[5] };
}

// Rewrite only the destination span. Captions, optional titles, reference syntax,
// examples, fenced code and escaped or entity-encoded lookalikes stay byte-for-byte intact.
function destinations(markdown: string, origin?: string) {
  const stack = parseMarkdown(markdown).children.reverse();
  const definitions = new Set<string>();
  const used = new Set<string>();
  const spans: { start: number; end: number; url: string; definition?: string; auto?: true }[] = [];
  while (stack.length) {
    const node = stack.pop()!;
    if ('children' in node) for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
    if (node.type === 'linkReference') used.add(node.identifier);
    if (node.type !== 'link' && node.type !== 'definition') continue;
    if (node.type === 'definition') {
      if (definitions.has(node.identifier)) continue;
      definitions.add(node.identifier);
    }
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    const url = internalPath(node.url, origin);
    if (start === undefined || end === undefined || !url) continue;
    if (node.type === 'link' && literalAutolink(markdown.slice(start, end), node.url)) {
      spans.push({ start, end, url, auto: true });
      continue;
    }
    const prefix = node.type === 'definition' ? start : node.children.at(-1)?.position?.end.offset ?? start + 1;
    const opening = node.type === 'definition' ? /^\[(?:\\[\s\S]|[^\\\]])*\]:[\t\r\n >]*<?/ : /^\]\([\t\r\n >]*<?/;
    const match = opening.exec(markdown.slice(prefix, end));
    if (!match) continue;
    const offset = prefix + match[0].length;
    if (!markdown.startsWith(node.url, offset)) continue;
    spans.push({ start: offset, end: offset + node.url.length, url,
      ...(node.type === 'definition' && { definition: node.identifier }) });
  }
  return spans.filter(span => !span.definition || used.has(span.definition));
}

function body(doc: Document) {
  const contents: string[] = [];
  const headings: number[] = [];
  for (const anchor of doc.anchors.values()) {
    const heading = anchor.kind === 'section';
    if (!heading && !doc.referenced.has(anchor.id)) continue;
    const id = 'prism-' + identifier(anchor.id);
    const marker = '<a id="' + id + '"></a>';
    doc.edits.push({ start: anchor.start, end: anchor.start, value: heading ? marker + '\n\n' : marker });
    // Only actual ancestors add indentation. A leading H3 or skipped heading
    // level would otherwise turn a Markdown list item into an indented code block.
    if (heading) while (headings.length && headings.at(-1)! >= anchor.depth) headings.pop();
    contents.push('  '.repeat(headings.length) + '- [' + literal(anchor.label || anchor.id) + '](#' + id + ')');
    if (heading) headings.push(anchor.depth);
  }
  let offset = 0;
  const parts: string[] = [];
  for (const edit of doc.edits.sort((a, b) => a.start - b.start || a.end - b.end)) {
    if (offset > edit.start) throw new Error('Overlapping Markdown positions.');
    parts.push(doc.data.markdown.slice(offset, edit.start), edit.value);
    offset = edit.end;
  }
  parts.push(doc.data.markdown.slice(offset));
  return { contents, markdown: parts.join('') };
}

function filesFor(store: DocumentStore, library: string, origin?: string) {
  const documents = new Map<string, Document>();
  const sources = new Map<string, Source>();
  const roots: Document[] = [];

  function document(data: LibraryPage, path: string, fixed: boolean): Document {
    const anchors = store.references.anchors(library, data.id, data.version);
    return {
      kind: 'document', data, path, fixed, anchors: new Map(anchors.map(item => [item.id, item])),
      backlinks: new Set(), history: new Set(), referenced: new Set(), children: [], edits: [],
      outgoing: new Set(), citations: [], related: [], unavailable: false,
    };
  }

  // Use the live tree and owner source catalog only. No grants, credentials or trash enumeration.
  const parents: (Document | undefined)[] = [undefined];
  for (const parent of parents) {
    let after: string | null = null;
    for (;;) {
      const batch = store.children(library, parent?.data.id ?? null, after, 100);
      for (const row of batch) {
        const data = store.read(library, row.id);
        if (!data || documents.has(row.id)) throw new Error('Invalid export tree.');
        const doc = document(data, documentPath(parent, data.title, data.id), false);
        documents.set(data.id, doc);
        (parent?.children ?? roots).push(doc);
        if (row.hasChildren) parents.push(doc);
      }
      if (batch.length < 100) break;
      after = batch.at(-1)!.id;
    }
  }
  let after: string | null = null;
  for (;;) {
    const batch = store.sources.list(library, null, '', after, 100);
    for (const item of batch) {
      const data = store.sources.get(library, item.id);
      if (!data || sources.has(item.id)) throw new Error('Invalid export source.');
      sources.set(item.id, { kind: 'source', data, fixed: false, backlinks: new Set(), history: new Set(),
        path: 'sources/' + stem(data.title, data.id) + '.md' });
    }
    if (batch.length < 100) break;
    after = batch.at(-1)!.id;
  }

  function resolve(isDocument: boolean, id: string, version?: number): Item | undefined {
    const table = isDocument ? documents : sources;
    const current = table.get(id);
    if (!current || version === undefined) return current;
    const key = id + ':' + version;
    const existing = table.get(key);
    if (existing) return existing;
    const path = 'history/' + (isDocument ? 'documents/' : 'sources/') + suffix(id) + '/v' + version + '.md';
    let target: Item;
    if (isDocument) {
      const data = store.read(library, id, version);
      if (!data || data.version !== version) return;
      target = document(data, path, true);
      documents.set(key, target);
    } else {
      const data = store.sources.get(library, id, version);
      if (!data || data.version !== version) return;
      target = { kind: 'source', data, fixed: true, path, backlinks: new Set(), history: new Set() };
      sources.set(key, target);
    }
    current.history.add(link(current.path, target));
    return target;
  }

  // Appending pinned documents while iterating this Map follows transitive references
  // once per (ID, revision), including cycles. Never downgrade a missing pin to the head.
  for (const doc of documents.values()) {
    const { data, path } = doc;
    if (!doc.fixed) for (const id of store.sources.sourceIds(library, data.id)) {
      const source = sources.get(id);
      if (!source) throw new Error('Missing linked source.');
      doc.related.push(link(path, source));
      source.backlinks.add('关联 · ' + link(source.path, doc));
    }
    for (const citation of store.sources.citations(library, data.id, data.version)) {
      const target = resolve(false, citation.sourceId, citation.snapshot);
      const label = target ? link(path, target) : '快照 v' + citation.snapshot + ' 不可用';
      doc.citations.push(label + ' · ' + literal(citation.locator) + (citation.quote ? '\n\n' + verbatim(citation.quote) : ''));
      if (target) target.backlinks.add('引用 · ' + link(target.path, doc));
    }
    for (const { start, end, url, auto } of destinations(data.markdown, origin)) {
      const ref = route(url);
      if (!ref) continue;
      const target = resolve(ref.document, ref.id, ref.version);
      const anchor = ref.anchor && target?.kind === 'document' ? target.anchors.get(ref.anchor) : undefined;
      if (!target || (ref.anchor && !anchor)) {
        doc.unavailable = true;
        doc.edits.push({ start, end, value: auto ? '[引用不可用](#prism-unavailable)' : '#prism-unavailable' });
        continue;
      }
      if (anchor && target.kind === 'document') target.referenced.add(anchor.id);
      const fragment = anchor ? '#prism-' + identifier(anchor.id) : '';
      const href = relative(path, target.path) + fragment;
      doc.edits.push({ start, end, value: auto ? link(path, target, fragment) : href });
      doc.outgoing.add(link(path, target, fragment) + (anchor ? ' · ' + literal(anchor.label) : ''));
      target.backlinks.add(link(target.path, doc));
    }
  }
  return { documents, roots, sources };
}

export function markdownExport(store: DocumentStore, owner: string, origin?: string): ExportFile[] {
  if (typeof owner !== 'string') throw new AgentError('forbidden');
  const library = store.library(owner);
  if (!library) throw new PageError('missing');
  const { documents, roots, sources } = filesFor(store, library, origin);
  const files: ExportFile[] = [];
  const attachments = new Map<string, ExportFile>();
  const catalog = ['# Prism · 离线索引', '请在可信的阅读器中查看原文。打开附件前请核对文件名、大小和 SHA-256。'];
  const tree: string[] = [];
  const stack = roots.map(doc => ({ doc, depth: 0 })).reverse();
  while (stack.length) {
    const { doc, depth } = stack.pop()!;
    tree.push('  '.repeat(Math.min(depth, 12)) + '- ' + link(index, doc));
    for (const child of [...doc.children].reverse()) stack.push({ doc: child, depth: depth + 1 });
  }
  if (tree.length) catalog.push('## 文档', tree.join('\n'));
  section(catalog, '独立资料', [...sources.values()].filter(item => !item.fixed).map(item => link(index, item)));
  const all = [...documents.values(), ...sources.values()];
  section(catalog, '固定历史依据', all.filter(item => item.fixed).map(item => link(index, item)));
  files.push({ path: index, content: catalog.join('\n\n') + '\n' });

  for (const item of all) {
    const { id, title, version } = item.data;
    const { path, fixed } = item;
    const current = item.kind === 'document' ? documents.get(id)! : sources.get(id)!;
    const lines = ['# ' + literal(title), '[离线索引](' + relative(path, index) + ')' +
      (fixed ? ' · 固定 v' + version + ' · 最新版 ' + link(path, current) : ' · v' + version)];
    const shared = { id, title, version, fixed };
    if (item.kind === 'document') {
      const { parentId, tags = [], properties = [], agentName, updatedAt, confirmedAt } = item.data;
      const author = agentName || '所有者';
      const date = new Date(updatedAt).toISOString();
      const [revision] = store.history(library, id, version + 1, 1);
      const restored = revision?.version === version && revision.restoredFrom;
      lines.unshift(metadata({ ...shared, parentId, author, updatedAt: date, tags, properties,
        ...(confirmedAt && { confirmedAt: new Date(confirmedAt).toISOString() }),
        ...(restored && { restoredFrom: restored, restoreReason: revision.restoreReason ?? '' }) }));
      lines.push('修订 · ' + literal(author) + ' · ' + date);
      if (restored) lines.push('恢复自 v' + restored + (revision.restoreReason ? ' · ' + literal(revision.restoreReason) : ''));
      if (parentId) lines.push('当前父文档 · ' + link(path, documents.get(parentId)!));
      if (tags.length) lines.push('标签 · ' + tags.map(literal).join(' · '));
      const states = { unset: '未填写', unverified: '未验证', not_applicable: '不适用' };
      section(lines, '属性', properties.map(prop => literal(prop.name) + ' · ' +
        (prop.state === 'value' ? literal(prop.value) : states[prop.state])));
      section(lines, '子文档', item.children.map(child => link(path, child)));
      section(lines, '关联资料', item.related);
      if (item.citations.length) lines.push('## 固定引文', ...item.citations);
      if (item.unavailable) lines.push('<a id="prism-unavailable"></a>\n\n引用的目标、版本或定位已不可用。');
      section(lines, '出链', item.outgoing);
    } else {
      const { url, author, published, agentName, collectedAt } = item.data;
      const collector = agentName || '所有者';
      const date = new Date(collectedAt).toISOString();
      lines.unshift(metadata({ ...shared, url, author, published, collector, collectedAt: date }));
      lines.push('收录 · ' + literal(collector) + ' · ' + date);
      if (author) lines.push('作者 · ' + literal(author));
      if (published) lines.push('发表 · ' + literal(published));
      if (url) lines.push('原始地址 · ' + literal(url));
    }
    section(lines, '固定历史依据', item.history);
    section(lines, '反向链接', item.backlinks);
    const assets = store.attachments.list(library, item.kind, id, version);
    section(lines, '附件', assets.map(file => {
      const target = attachmentPath(file);
      attachments.set(file.id, { path: target, content: file });
      return '[' + literal(file.name) + '](' + relative(path, target) + ') · ' + file.size + ' B · SHA-256 `' + file.sha256 + '`';
    }));
    if (item.kind === 'document') {
      const { contents, markdown } = body(item);
      if (contents.length) lines.push('## 目录', contents.join('\n'));
      lines.push('## 正文', markdown);
    } else if (item.data.text) lines.push('## 资料原文', verbatim(item.data.text));
    files.push({ path, content: lines.join('\n\n') });
  }
  return [...files, ...attachments.values()];
}
