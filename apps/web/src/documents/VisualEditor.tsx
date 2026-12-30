import { createElement, Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { Bold, Code2, Heading2, Italic, Link2, Plus, Strikethrough } from 'lucide-react';
import { editText, parseMarkdown, projectText, sourceOffset } from '@prism/markdown';
import { useLanguage } from '@/hooks/useLanguage';
import {
  blockKey, clearText, emptyTask, replacementLink, selectionPath, textRange, withoutParagraph,
  type BlockKey, type LinkSelection, type MarkdownNode,
} from './visualText';
import './markdown.css';

type TableRow = Extract<MarkdownNode, { type: 'table' }>['children'][number];
type Props = {
  value: string;
  busy: boolean;
  update: (value: string) => void;
  source: (start: number, end: number, reason?: 'join') => void;
  link: (selection: LinkSelection) => void;
};

const commands = [
  ['bold', '**', Bold], ['italic', '*', Italic], ['strike', '~~', Strikethrough],
  ['code', '`', Code2], ['heading', '## ', Heading2],
] as const;

const markTypes = { '**': 'strong', '*': 'emphasis', '~~': 'delete', '`': 'inlineCode', '## ': 'heading' } as const;
type Marker = keyof typeof markTypes;

function formatting(path: MarkdownNode[]) {
  return path.filter(node => node.type !== 'paragraph' && node.type !== 'text')
    .map(node => node.type === 'heading' ? 'h' + node.depth : node.type);
}

function toggleFormat(value: string, left: number, right: number, marker: Marker) {
  // The displayed tree may still be frozen at focus time. Resolve the current draft's actual delimiters.
  const path = selectionPath(value, left, right);
  const leaf = path.at(-1);
  if (leaf?.type !== 'text' || path.some(node => node.type === 'link' || node.type === 'linkReference')) return;
  const kind = markTypes[marker];
  const wrapper = path.findLast(node => node.type === kind);
  const expected = formatting(path.filter(node => node !== wrapper));
  let next: string;
  let delta: number;
  if (wrapper) {
    const index = path.indexOf(wrapper);
    if (leaf.position?.start.offset !== left || leaf.position.end.offset !== right
        || path.slice(index, -1).some(node => !('children' in node) || node.children.length !== 1)) return;
    const start = wrapper.position?.start.offset;
    const end = wrapper.position?.end.offset;
    const inner = path[index + 1]?.position;
    if (start === undefined || end === undefined || inner?.start.offset === undefined || inner.end.offset === undefined) return;
    const opening = value.slice(start, inner.start.offset);
    const closing = value.slice(inner.end.offset, end);
    if (wrapper.type === 'heading') {
      if (wrapper.depth !== 2 || opening !== marker || closing !== '') return;
    } else if (!opening || opening !== closing) return;
    next = value.slice(0, start) + value.slice(inner.start.offset, inner.end.offset) + value.slice(end);
    delta = -opening.length;
  } else {
    const heading = kind === 'heading';
    if (heading && left > 0 && !/[\r\n]/.test(value[left - 1]!)) return;
    next = value.slice(0, left) + marker + value.slice(left, right) + (heading ? '' : marker) + value.slice(right);
    delta = marker.length;
    expected.push(heading ? 'h2' : kind);
  }
  // Markdown may merge adjacent runs of '*' or reinterpret an unwrapped line as a new block.
  const result = selectionPath(next, left + delta, right + delta);
  if (!result.length || formatting(result).sort().join('/') !== expected.sort().join('/')) return;
  return { next, delta };
}

function caption(node: MarkdownNode): ReactNode {
  if ('children' in node) {
    const content = node.children.map((item, i) => <Fragment key={i}>{caption(item)}</Fragment>);
    if (node.type === 'strong') return <strong>{content}</strong>;
    if (node.type === 'emphasis') return <em>{content}</em>;
    if (node.type === 'delete') return <del>{content}</del>;
    return content.length ? content : null;
  }
  if (node.type === 'text' || node.type === 'inlineCode') return node.value;
  if (node.type === 'image' || node.type === 'imageReference') return node.alt ?? '';
  return node.type === 'break' ? ' ' : '';
}

function selectionOffsets(element: HTMLElement) {
  const selection = window.getSelection();
  if (!selection?.rangeCount) return;
  const range = selection.getRangeAt(0);
  if (!element.contains(range.commonAncestorContainer)) return;
  const prefix = range.cloneRange();
  prefix.selectNodeContents(element);
  prefix.setEnd(range.startContainer, range.startOffset);
  const start = prefix.toString().length;
  return { start, end: start + range.toString().length };
}

// GFM treats literal spaces as padding at open edges and inside mark
// delimiters. Encode whitespace-only replacements there, just like newlines.
function cellSource(text: string, protectBlank = false) {
  if (protectBlank && /^[ \t]+$/.test(text)) {
    return text.replace(/[ \t]/g, char => char === ' ' ? '&#32;' : '&#9;');
  }
  return text.replace(/[\\|\n]/g, char => char === '\n' ? '&#10;' : '\\' + char);
}

function leafOffset(element: HTMLElement, raw: string, offset: number) {
  if (element.hasAttribute('data-cell')) {
    const text = element.textContent ?? '';
    const encodedSpaces = /^[ \t]+$/.test(text) && text !== raw;
    if (cellSource(text, encodedSpaces) === raw || (text.endsWith('\n') && cellSource(text.slice(0, -1)) === raw)) {
      return cellSource(text.slice(0, offset), encodedSpaces).length;
    }
  }
  return sourceOffset(raw, offset);
}

// Keep browser undo commands attached to ordinary text. Only replace the
// edited span if the new Markdown splits its range into other nodes.
function VisualLeaf({ split, onBlur, children, nativeCell, ...props }: ComponentProps<'span'> & {
  split: () => boolean; children: string; nativeCell: boolean;
}) {
  const [generation, setGeneration] = useState(0);
  const ref = useRef<HTMLSpanElement>(null);
  // A line break can leave several text nodes in the editable span. Replacing
  // them with one React text node would disconnect the browser's undo group.
  useLayoutEffect(() => {
    const span = ref.current;
    if (!nativeCell || !span || span.textContent === children) return;
    if (children.endsWith('\n') && span.textContent === children + '\n') return;
    span.textContent = children;
  }, [children, generation, nativeCell]);
  return <span {...props} key={generation} ref={ref} onBlur={event => {
    if (split()) setGeneration(n => n + 1);
    onBlur?.(event);
  }}>{nativeCell ? null : children}</span>;
}

type LeafOptions = {
  append?: boolean; cell?: string; separators?: string; blank?: boolean;
  plainCell?: { start: number; end: number; openEdge: boolean; rememberSpaces: (raw: string) => { left: string; right: string } };
};

// GFM omits spaces around cell text from its source positions. Track just
// the spaces the user typed, separately from the table's original padding.
function PlainCell({ source, start, end, text, separators = '', openEdge = false, leaf }: {
  source: string; start: number; end: number; text: string; separators?: string;
  openEdge?: boolean;
  leaf: (start: number, end: number, options: LeafOptions) => ReactNode;
}) {
  const [spaces, setSpaces] = useState({ left: '', right: '', blankOffset: -1 });
  // A whitespace-only value has no text node in GFM. Locate its original
  // editable range relative to the pipe, independent of edits in earlier cells.
  const at = !text && !separators && spaces.blankOffset >= 0
    ? source.lastIndexOf('|', start - 1) + 1 + spaces.blankOffset : -1;
  const blank = at >= 0 && source.slice(at, at + spaces.left.length) === spaces.left;
  const from = blank ? at : start;
  const to = blank ? at + spaces.left.length : end;
  const padded = text && spaces.blankOffset < 0;
  const left = padded && source.slice(start - spaces.left.length, start) === spaces.left ? spaces.left : '';
  const right = padded && source.slice(end, end + spaces.right.length) === spaces.right ? spaces.right : '';
  return leaf(from - left.length, to + right.length, {
    cell: blank ? spaces.left : left + text + right, separators,
    plainCell: {
      start, end, openEdge,
      rememberSpaces(raw) {
        const left = raw.match(/^[ \t]*/)?.[0] ?? '';
        const onlySpaces = !!left && left === raw;
        const right = onlySpaces ? '' : raw.match(/[ \t]*$/)?.[0] ?? '';
        const blankOffset = onlySpaces ? (separators ? 1 : from - source.lastIndexOf('|', from - 1) - 1) : -1;
        const edges = { left, right, blankOffset };
        if (left !== spaces.left || right !== spaces.right || blankOffset !== spaces.blankOffset) setSpaces(edges);
        return edges;
      },
    },
  });
}

function paragraphBreak(source: string) {
  const last = Math.max(source.lastIndexOf('\n'), source.lastIndexOf('\r'));
  const ending = last > 0 && source.slice(last - 1, last + 1) === '\r\n' ? '\r\n' : source[last] ?? '\n';
  if (last !== source.length - 1) return { ending, gap: ending + ending };
  const previous = source.at(-ending.length - 1);
  return { ending, gap: previous === '\r' || previous === '\n' ? '' : ending };
}

export function VisualEditor({ value, update, busy, source, link }: Props) {
  const { t } = useLanguage();
  const editor = useRef<HTMLDivElement>(null);
  const selection = useRef<{ start: number; end: number; atEnd: boolean } | undefined>(undefined);
  const fillers = useRef(new WeakSet<Node>());
  const [hint, setHint] = useState(false);
  const clearedLink = useRef<LinkSelection | undefined>(undefined);
  const clearedBlock = useRef<MarkdownNode[] | undefined>(undefined);
  const insertedColumns = useRef(new WeakMap<HTMLElement, string>());
  // A click blurs the previous span before the browser focuses the new one.
  // Keep the following DOM nodes when the cleared paragraph disappears.
  const [blockKeys, setBlockKeys] = useState<BlockKey[]>([]);
  // While a leaf owns the caret, keep the rendered tree stable, including during IME composition.
  // Every input still updates the same raw Markdown draft that the source view saves.
  const [frozen, setFrozen] = useState<string | null>(null);
  const original = frozen ?? value;
  const ast = useMemo(() => {
    try { return parseMarkdown(original); }
    catch { return undefined; }
  }, [original]);

  const hasTree = Boolean(ast);
  useEffect(() => {
    const root = editor.current;
    if (!root) return;
    // WebKit may send historyUndo to two different cells for a single keystroke.
    // Let the browser update only the first cell in this native editing operation.
    let cell: Element | null = null;
    let timer: number | undefined;
    function limitHistory(event: InputEvent) {
      if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') return;
      const target = event.target instanceof Element ? event.target.closest('td,th') : null;
      if (!target) return;
      if (cell && cell !== target) return event.preventDefault();
      if (cell) return;
      cell = target;
      timer = window.setTimeout(() => { cell = null; }, 0);
    }
    root.addEventListener('beforeinput', limitHistory);
    return () => {
      window.clearTimeout(timer);
      root.removeEventListener('beforeinput', limitHistory);
    };
  }, [hasTree]);

  function format(marker: Marker) {
    const element = document.activeElement;
    const range = element instanceof HTMLElement && element.hasAttribute('data-leaf') && editor.current?.contains(element)
      ? selectionOffsets(element) : undefined;
    if (!range || !(element instanceof HTMLElement) || range.start === range.end) {
      setHint(true);
      return;
    }
    const start = Number(element.dataset.leaf);
    const raw = value.slice(start, value.length - Number(element.dataset.tail));
    let left = start + leafOffset(element, raw, range.start);
    let right = start + leafOffset(element, raw, range.end);
    const selected = value.slice(left, right);
    if (!selected.trim() || /[\n\r]/.test(selected) || (marker === '`' && selected.includes(marker))) {
      setHint(true);
      return;
    }
    left += selected.length - selected.trimStart().length;
    right -= selected.length - selected.trimEnd().length;
    const result = toggleFormat(value, left, right, marker);
    if (!result) {
      setHint(true);
      return;
    }
    const { next, delta } = result;
    element.blur();
    setHint(false);
    setFrozen(null);
    update(next);
    window.requestAnimationFrame(() => {
      const node = editor.current?.querySelector<HTMLElement>('[data-leaf="' + (left + delta) + '"]');
      if (!node?.firstChild) return;
      node.focus();
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(node);
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
  }

  function chooseLink() {
    const element = document.activeElement;
    if (element instanceof HTMLElement && element.hasAttribute('data-leaf') && editor.current?.contains(element)) {
      if (clearedLink.current) return link(clearedLink.current);
      const range = selectionOffsets(element);
      const start = Number(element.dataset.leaf);
      if (range && start <= value.length) {
        const raw = value.slice(start, value.length - Number(element.dataset.tail));
        const left = start + leafOffset(element, raw, range.start);
        const right = start + leafOffset(element, raw, range.end);
        const whole = left === start && right === start + raw.length && right > left
          ? textRange(value, left, right) : undefined;
        link(whole ? replacementLink(value, whole) : { start: left, end: right, gap: element.dataset.gap ?? '' });
        return;
      }
    }
    link({ start: value.length, end: value.length, gap: value ? paragraphBreak(value).gap : '' });
  }

  function rememberSelection(element: HTMLElement) {
    const selected = selectionOffsets(element);
    const length = (element.textContent ?? '').length - Number(!!element.lastChild && fillers.current.has(element.lastChild));
    selection.current = selected && { ...selected, atEnd: selected.end === length };
  }

  function leaf(start: number, end: number, { append, cell, separators = '', blank = false, plainCell }: LeafOptions = {}) {
    const tail = original.length - end;
    const raw = original.slice(start, end);
    const rendered = blank ? '' : cell ?? projectText(raw);
    const { ending, gap } = append ? paragraphBreak(original) : { ending: '\n', gap: separators };
    const pending = gap && value === original ? gap : undefined;
    return <VisualLeaf nativeCell={cell !== undefined} data-leaf={pending ? start : start + gap.length} data-gap={pending}
      data-tail={tail} data-append={append || undefined} data-cell={cell !== undefined || undefined}
      split={() => {
        if (original === value) return false;
        let nextStart = start + separators.length;
        let nextEnd = value.length - tail;
        if (cell !== undefined && nextEnd < nextStart) return false;
        if (plainCell) {
          // GFM trims spaces and tabs only. A full-width space is cell content.
          const { left, right } = plainCell.rememberSpaces(value.slice(nextStart, nextEnd));
          nextStart += left.length;
          nextEnd -= right.length;
          if (nextStart === nextEnd) return false;
        }
        const node = selectionPath(value, nextStart, nextEnd).at(-1);
        return node?.type !== 'text' || node.position?.start.offset !== nextStart || node.position.end.offset !== nextEnd;
      }}
      role="textbox" aria-label={t(append ? 'visual.newParagraph' : 'visual.text')} aria-multiline="true"
      data-placeholder={t(append ? 'visual.newParagraph' : 'pages.placeholder')}
      contentEditable={busy ? false : 'plaintext-only'} suppressContentEditableWarning
      className={blank ? 'visual-text visual-blank whitespace-pre-wrap' : 'visual-text whitespace-pre-wrap'}
      onFocus={() => {
        setFrozen(value);
        setHint(false);
        if (blank && start < end) clearedLink.current = { start, end };
      }}
      onBeforeInput={event => rememberSelection(event.currentTarget)}
      onInput={event => {
        const element = event.currentTarget;
        let text = element.textContent ?? '';
        const segment = blank && original === value ? '' : value.slice(start + gap.length, value.length - tail);
        const input = event.nativeEvent;
        const range = selection.current;
        if (range?.atEnd && input instanceof InputEvent && (input.inputType === 'insertLineBreak' || input.inputType === 'insertParagraph')) {
          // A trailing LF can leave the caret before the break in Chromium,
          // or at the span boundary in WebKit where typing moves before it.
          // Anchor the caret to a filler LF, keeping Firefox's own BR intact.
          const expected = range.start + 1;
          const caret = window.getSelection();
          const afterBreak = caret?.isCollapsed && caret.anchorNode === element
            && caret.anchorOffset === element.childNodes.length && element.lastChild instanceof Text;
          if (text.length === expected && text.endsWith('\n') && (afterBreak || selectionOffsets(element)?.end === range.start)) {
            const line = document.createTextNode('\n');
            element.append(line);
            window.getSelection()?.collapse(line, 0);
            text += '\n';
          }
          if (text.length === expected + 1 && text.endsWith('\n\n') && selectionOffsets(element)?.end === expected) {
            if (element.lastChild) fillers.current.add(element.lastChild);
          }
        } else if (cell !== undefined && input instanceof InputEvent
            && (input.inputType === 'historyUndo' || input.inputType === 'historyRedo')) {
          // WebKit can recreate the line-break nodes instead of reusing them.
          // Only the separate final LF with the caret just before it is a filler.
          const last = element.lastChild;
          const caret = window.getSelection();
          if (last instanceof Text && last.data === '\n' && text.endsWith('\n\n')
              && caret?.isCollapsed && caret.anchorNode === last && caret.anchorOffset === 0) {
            fillers.current.add(last);
          }
        }
        if (element.lastChild && fillers.current.has(element.lastChild) && text.endsWith('\n')) text = text.slice(0, -1);
        const replacement = cell !== undefined ? text === cell ? raw : cellSource(text, !plainCell || plainCell.openEdge)
          : append ? projectText(text).replaceAll('\n', ending) : editText(segment, text, selection.current);
        // The focused tree still describes the original source. Reuse its delimiters if
        // the user types again (or undoes a deletion) before leaving this span.
        clearedLink.current = undefined;
        clearedBlock.current = undefined;
        // Replacing or clearing a whole cell needs its parsed range, not the
        // extra padding retained for native undo.
        const erased = ast && rendered && (!text || text === '[[')
          ? textRange(ast, plainCell?.start ?? start, plainCell?.end ?? end) : undefined;
        if (separators && text) insertedColumns.current.set(element, separators);
        const inserted = insertedColumns.current.get(element);
        if (!text && cell !== undefined && !separators && inserted && input instanceof InputEvent && input.inputType === 'historyUndo'
            && original.slice(start - inserted.length, start) === inserted && /^[ \t]*\|?[ \t]*(?:[\r\n]|$)/.test(original.slice(end))) {
          // Native undo removes the cell text. Remove only the separators created
          // by that input, and only while no later column depends on them.
          update(original.slice(0, start - inserted.length) + original.slice(end));
          clearedLink.current = { start: start - inserted.length, end: start - inserted.length, gap: inserted };
        } else if (!text && erased) {
          const next = clearText(original, erased);
          if (next === undefined) {
            source(erased.from, value.length - (original.length - erased.to), 'join');
            return;
          }
          clearedLink.current = replacementLink(original, erased);
          const block = erased.path[erased.index - 1];
          if (block?.type === 'paragraph' && block.children.length === 1
              && next.length === original.length - (erased.to - erased.from)) {
            clearedBlock.current = erased.path.slice(0, erased.index);
          }
          update(next);
        } else if (!text && !rendered) {
          if (blank && start < end) clearedLink.current = { start, end };
          update(original);
        } else update(original.slice(0, start) + gap + replacement + original.slice(end));
        selection.current = undefined;
        const caret = selectionOffsets(event.currentTarget)?.end ?? text.length;
        if (caret >= 2 && text.slice(caret - 2, caret) === '[[' && event.nativeEvent instanceof InputEvent
            && !event.nativeEvent.isComposing && event.nativeEvent.inputType === 'insertText') {
          const cursor = start + gap.length + leafOffset(element, replacement, caret);
          link(erased ? replacementLink(original, erased) : { start: cursor - 2, end: cursor });
        }
      }}
      onBlur={event => {
        // Give React back the DOM it rendered. A pasted link or trailing break may
        // leave this parsed leaf unchanged, so React would skip replacing its text.
        const element = event.currentTarget;
        const removed = clearedBlock.current;
        if (ast && removed) setBlockKeys(keys => withoutParagraph(keys, ast.children, removed));
        clearedBlock.current = undefined;
        clearedLink.current = undefined;
        if (cell === undefined && element.textContent !== rendered) {
          // Native undo commands retain the text node that received the edit.
          const child = element.firstChild;
          if (rendered && child instanceof Text && child === element.lastChild) child.data = rendered;
          else element.textContent = rendered;
        }
        setFrozen(null);
        selection.current = undefined;
      }}
      onKeyDown={event => {
        if (event.key === 'Enter') rememberSelection(event.currentTarget);
        if (event.nativeEvent.isComposing || !(event.metaKey || event.ctrlKey)) return;
        const key = event.key.toLowerCase();
        if (key !== 'b' && key !== 'i') return;
        event.preventDefault();
        format(key === 'b' ? '**' : '*');
      }}
    >{rendered}</VisualLeaf>;
  }

  function tableCell(row: TableRow, column: number) {
    const cell = row.children[column];
    if (cell) {
      const start = cell.position?.start.offset;
      const end = cell.position?.end.offset;
      if (start === undefined || end === undefined) return null;
      const raw = original.slice(start, end);
      if (!cell.children.length) {
        const padding = raw.match(/^\|?([ \t]*)/)?.[1]?.length ?? 0;
        const at = start + Number(raw.startsWith('|')) + Math.floor(padding / 2);
        return <PlainCell source={original} start={at} end={at} text="" leaf={leaf} />;
      }
      if (cell.children.length === 1) {
        const only = cell.children[0]!;
        const from = only.position?.start.offset;
        const to = only.position?.end.offset;
        if (only.type === 'text' && from !== undefined && to !== undefined) {
          const content = original.slice(from, to);
          if (only.value === content || cellSource(only.value, true) === content) {
            const openEdge = (column === 0 && !raw.startsWith('|'))
              || (column === row.children.length - 1 && !original.slice(to, end).includes('|'));
            return <PlainCell source={original} start={from} end={to} text={only.value} openEdge={openEdge} leaf={leaf} />;
          }
        }
        return render(only, true);
      }
      return cell.children.map((child, i) => <Fragment key={i}>{render(child, true)}</Fragment>);
    }

    const last = row.children.at(-1);
    const start = last?.position?.start.offset;
    const end = row.position?.end.offset;
    if (!last || start === undefined || end === undefined) return null;
    // A final pipe inside text (e.g. a literal escaped pipe) is not a row delimiter.
    const after = last.children.at(-1)?.position?.end.offset ?? start + 1;
    const closing = original.slice(after, end).indexOf('|');
    const at = closing < 0 ? end : after + closing;
    // Leave a trailing backslash in the previous cell instead of escaping the new pipe.
    const space = original[at - 1] === '\\' ? ' ' : '';
    const separators = space + '| '.repeat(column - row.children.length + 1);
    return <PlainCell source={original} start={at} end={at} text="" separators={separators} openEdge={closing < 0} leaf={leaf} />;
  }

  function render(node: MarkdownNode, inCell = false, taskBody = false, keys: BlockKey[] = []): ReactNode {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return null;
    const raw = original.slice(start, end);
    const children = () => 'children' in node && node.children.map((child, i) => {
      const key = blockKey(keys, i);
      const task = node.type === 'listItem' && typeof node.checked === 'boolean' && i === 0;
      return <Fragment key={key.id}>{render(child, inCell, task, key.children)}</Fragment>;
    });
    const fallback = (content: ReactNode) => <button type="button" disabled={busy}
      className="visual-fragment max-w-full text-left" title={t('visual.editSource')}
      onClick={() => source(start, end)}>{content}</button>;
    switch (node.type) {
      case 'paragraph': return <p>{taskBody && raw.trim() === emptyTask
        ? leaf(start, end, { blank: true }) : children()}</p>;
      case 'heading': {
        if (node.children.length) return createElement('h' + node.depth, {}, children());
        const prefix = /^#+[ \t]*/.exec(raw)?.[0] ?? '';
        // Keep the space before optional closing hashes, even for an empty "## ##".
        const at = start + prefix.length - Number(raw[prefix.length] === '#');
        return createElement('h' + node.depth, {}, leaf(at, at, { blank: true, separators: original[at - 1] === '#' ? ' ' : '' }));
      }
      case 'text':
        if (inCell && (node.value === raw || cellSource(node.value, true) === raw)) return leaf(start, end, { cell: node.value });
        return node.value === raw ? leaf(start, end) : fallback(node.value);
      case 'strong':
      case 'emphasis':
      case 'delete': {
        const tag = node.type === 'strong' ? 'strong' : node.type === 'emphasis' ? 'em' : 'del';
        return createElement(tag, {}, children());
      }
      case 'break': return <br />;
      case 'thematicBreak': return <hr />;
      case 'blockquote': return <blockquote>{children()}</blockquote>;
      case 'link':
      case 'linkReference': return fallback(<span className="text-accent underline underline-offset-4">
        {caption(node) || t('visual.editSource')}
      </span>);
      case 'image':
      case 'imageReference': return fallback(t('pages.image', { alt: node.alt ?? '' }));
      case 'inlineCode': return fallback(<code>{node.value}</code>);
      case 'code': return <pre>{fallback(<code>{node.value}</code>)}</pre>;
      case 'list': return node.ordered ? <ol start={node.start ?? 1}>{children()}</ol> : <ul>{children()}</ul>;
      case 'listItem': {
        const task = typeof node.checked === 'boolean' && /^(?:[-*+]|\d+[.)])\s+\[[xX ]\]/.exec(raw);
        return <li className={task ? 'task-list-item' : undefined}>
          {task && <input type="checkbox" disabled={busy} checked={Boolean(node.checked)}
            aria-label={t('visual.toggleTask')} className="accent-accent" onChange={() => {
              const index = start + task[0].length - 2;
              update(value.slice(0, index) + (node.checked ? ' ' : 'x') + value.slice(index + 1));
            }} />}
          {children()}
        </li>;
      }
      case 'table': {
        const [head, ...rows] = node.children;
        if (!head) return fallback(raw);
        const overflow = rows.find(row => row.children.length > head.children.length);
        const cells = (row: TableRow, tag: 'th' | 'td') => head.children.map((_, i) =>
          createElement(tag, { key: i, style: { textAlign: node.align?.[i] ?? undefined } }, tableCell(row, i)));
        return <div>
          {overflow && <p role="alert" className="mb-2 text-sm text-warning">{t('visual.tableOverflow')}{' '}
            <button type="button" disabled={busy} className="text-accent underline" onClick={() =>
              source(overflow.children[head.children.length]?.position?.start.offset ?? start, overflow.position?.end.offset ?? end)
            }>{t('visual.editSource')}</button>
          </p>}
          <div className="overflow-auto"><table>
            <thead><tr>{cells(head, 'th')}</tr></thead>
            <tbody>{rows.map((row, i) => <tr key={i}>{cells(row, 'td')}</tr>)}</tbody>
          </table></div>
        </div>;
      }
      default: return fallback(<code className="whitespace-pre-wrap wrap-anywhere">{raw}</code>);
    }
  }

  if (!ast) return <button className="text-accent" onClick={() => source(0, value.length)}>{t('visual.fallback')}</button>;
  return <>
    <div role="group" aria-label={t('visual.tools')} className="mb-4 flex flex-wrap items-center gap-1 border-b border-line pb-3">
      {commands.map(([action, marker, Icon]) => <button key={action} type="button" disabled={busy}
        className="rounded-md p-2 text-muted hover:bg-selected hover:text-accent" title={t('visual.' + action)}
        aria-label={t('visual.' + action)} onMouseDown={event => event.preventDefault()}
        onClick={() => format(marker)}><Icon size={16} /></button>)}
      <button type="button" disabled={busy} className="rounded-md p-2 text-muted hover:bg-selected hover:text-accent"
        aria-label={t('refs.title')} title={t('refs.title')} onMouseDown={event => event.preventDefault()}
        onClick={chooseLink}><Link2 size={16} /></button>
      <button type="button" className="ml-auto flex items-center gap-1.5 py-2 text-xs text-accent" disabled={busy}
        onClick={() => editor.current?.querySelector<HTMLElement>('.visual-last [data-leaf]')?.focus()}>
        <Plus size={15} />{t('visual.newParagraph')}
      </button>
    </div>
    {hint && <p role="status" className="mb-3 text-sm text-muted">{t('visual.selection')}</p>}
    <div ref={editor} role="region" aria-label={t('visual.body')} className="markdown min-h-[45vh]">
      {ast.children.map((node, i) => {
        const key = blockKey(blockKeys, i);
        return <Fragment key={key.id}>{render(node, false, false, key.children)}</Fragment>;
      })}
      <p className="visual-last">{leaf(original.length, original.length, { append: original.length > 0 })}</p>
    </div>
  </>;
}
