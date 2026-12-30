// docs:check runs before the workspace build. Both supported Node versions
// can load the Markdown parser directly from its TypeScript source.
import { parseMarkdown } from '../packages/markdown/src/parse.ts';

function visibleText(node) {
  if (node.type === 'text') return node.value;
  // A rendered line break is a word boundary even when it has no text node.
  if (node.type === 'break' || (node.type === 'html' && /^<br\b/i.test(node.value))) return '\n';
  // Build labels use inline code. Commands and fenced examples do not count.
  if (node.type === 'inlineCode') return /^[a-f0-9]{7,40}$/.test(node.value) ? node.value : ' ';
  if (!('children' in node)) return '';
  const separator = ['list', 'listItem', 'blockquote', 'table', 'tableRow'].includes(node.type) ? '\n' : '';
  return node.children.map(visibleText).join(separator);
}

export function deploymentBuilds(markdown) {
  const builds = new Set();
  let depth;
  for (const node of parseMarkdown(markdown).children) {
    if (!depth) {
      if (node.type === 'heading' && visibleText(node).startsWith('已装过 v')) depth = node.depth;
      continue;
    }
    if (node.type === 'heading' && node.depth <= depth) break;
    for (const id of visibleText(node).match(/\b[a-f0-9]{7,40}\b/g) ?? []) builds.add(id);
  }
  return builds;
}
