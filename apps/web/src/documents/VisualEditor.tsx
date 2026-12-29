import { createElement, Fragment, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { Bold, Code2, Heading2, Italic, Link2, Plus, Strikethrough } from 'lucide-react';
import { editText, parseMarkdown, projectText, sourceOffset } from '@prism/markdown';
import { useLanguage } from '@/hooks/useLanguage';
import './markdown.css';

type MarkdownNode = ReturnType<typeof parseMarkdown>['children'][number];
type TableRow = Extract<MarkdownNode, { type: 'table' }>['children'][number];
type EmptyEdit = { start: number; end: number; leading?: boolean; trailing?: boolean };
type Props = {
  value: string;
  busy: boolean;
  update: (value: string) => void;
  source: (start: number, end: number) => void;
  link: (selection: { start: number; end: number; gap?: string }) => void;
};

const commands = [
  ['bold', '**', Bold], ['italic', '*', Italic], ['strike', '~~', Strikethrough],
  ['code', '`', Code2], ['heading', '## ', Heading2],
] as const;

const markTypes = { '**': 'strong', '*': 'emphasis', '~~': 'delete', '`': 'inlineCode', '## ': 'heading' } as const;
type Marker = keyof typeof markTypes;

function selectionPath(source: string, left: number, right: number) {
  let nodes: MarkdownNode[];
  try { nodes = parseMarkdown(source).children; }
  catch { return []; }
  const path: MarkdownNode[] = [];
  while (nodes.length) {
    const parent = nodes.find(node => (node.position?.start.offset ?? Infinity) <= left
      && (node.position?.end.offset ?? -1) >= right);
    if (!parent) break;
    path.push(parent);
    if (!('children' in parent)) break;
    nodes = parent.children;
  }
  return path;
}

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

function caption(node: MarkdownNode): string {
  if ('children' in node) return node.children.map(caption).join('');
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

// A literal pipe or newline in an editable GFM cell must not change the grid.
function cellSource(text: string) {
  return text.replace(/[\\|\n]/g, char => char === '\n' ? '&#10;' : '\\' + char);
}

function leafOffset(element: HTMLElement, raw: string, offset: number) {
  if (element.hasAttribute('data-cell')) {
    const text = element.textContent ?? '';
    if (cellSource(text) === raw || (text.endsWith('\n') && cellSource(text.slice(0, -1)) === raw)) {
      return cellSource(text.slice(0, offset)).length;
    }
  }
  return sourceOffset(raw, offset);
}

// Keep browser undo commands attached to ordinary text. Only replace the
// edited span if the new Markdown splits its range into other nodes.
function VisualLeaf({ split, onBlur, ...props }: ComponentProps<'span'> & { split: () => boolean }) {
  const [generation, setGeneration] = useState(0);
  return <span {...props} key={generation} onBlur={event => {
    if (split()) setGeneration(n => n + 1);
    onBlur?.(event);
  }} />;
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
  const filler = useRef<Node | null>(null);
  const [hint, setHint] = useState(false);
  // While a leaf owns the caret, keep the rendered tree stable, including during IME composition.
  // Every input still updates the same raw Markdown draft that the source view saves.
  const [frozen, setFrozen] = useState<string | null>(null);
  const original = frozen ?? value;
  const ast = useMemo(() => {
    try { return parseMarkdown(original); }
    catch { return undefined; }
  }, [original]);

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
      const range = selectionOffsets(element);
      const start = Number(element.dataset.leaf);
      if (range && start <= value.length) {
        const raw = value.slice(start, value.length - Number(element.dataset.tail));
        link({ start: start + leafOffset(element, raw, range.start), end: start + leafOffset(element, raw, range.end),
          gap: element.dataset.gap ?? '' });
        return;
      }
    }
    link({ start: value.length, end: value.length, gap: value ? paragraphBreak(value).gap : '' });
  }

  function rememberSelection(element: HTMLElement) {
    const selected = selectionOffsets(element);
    const length = (element.textContent ?? '').length - Number(!!filler.current && filler.current === element.lastChild);
    selection.current = selected && { ...selected, atEnd: selected.end === length };
  }

  function leaf(start: number, end: number, { append, cell, empty, separators = '' }: {
    append?: boolean; cell?: string; empty?: EmptyEdit | undefined; separators?: string;
  } = {}) {
    const tail = original.length - end;
    const raw = original.slice(start, end);
    const rendered = cell ?? projectText(raw);
    const { ending, gap } = append ? paragraphBreak(original) : { ending: '\n', gap: separators };
    const pending = gap && value === original ? gap : undefined;
    const left = empty ? empty.start + Number(!!empty.leading) : start;
    const right = empty ? original.length - empty.end + Number(!!empty.trailing) : tail;
    const cleared = empty && value !== original && value.length === left + right
      && (!empty.leading || value[left - 1] === '|') && (!empty.trailing || value[left] === '|');
    return <VisualLeaf data-leaf={cleared ? left : pending ? start : start + gap.length} data-gap={pending}
      data-tail={cleared ? right : tail} data-append={append || undefined} data-cell={cell !== undefined || undefined}
      split={() => {
        if (original === value) return false;
        if (cleared) return true;
        const nextStart = start + separators.length;
        const nextEnd = value.length - tail;
        const node = selectionPath(value, nextStart, nextEnd).at(-1);
        return node?.type !== 'text' || node.position?.start.offset !== nextStart || node.position.end.offset !== nextEnd;
      }}
      role="textbox" aria-label={t(append ? 'visual.newParagraph' : 'visual.text')} aria-multiline="true"
      data-placeholder={t(append ? 'visual.newParagraph' : 'pages.placeholder')}
      contentEditable={busy ? false : 'plaintext-only'} suppressContentEditableWarning
      className="visual-text whitespace-pre-wrap" onFocus={() => { setFrozen(value); setHint(false); }}
      onBeforeInput={event => rememberSelection(event.currentTarget)}
      onInput={event => {
        const element = event.currentTarget;
        let text = element.textContent ?? '';
        const segment = value.slice(start + gap.length, value.length - tail);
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
            filler.current = element.lastChild;
          }
        }
        if (filler.current && filler.current === element.lastChild && text.endsWith('\n')) text = text.slice(0, -1);
        const replacement = cell !== undefined ? text === cell ? raw : cellSource(text)
          : append ? projectText(text).replaceAll('\n', ending) : editText(segment, text, selection.current);
        // The focused tree still describes the original source. Reuse its delimiters if
        // the user types again (or undoes a deletion) before leaving this span.
        if (!text && empty) update(original.slice(0, empty.start) + (empty.leading ? '|' : '')
          + (empty.trailing ? '|' : '') + original.slice(empty.end));
        else update(original.slice(0, start) + (text ? gap + replacement : '') + original.slice(end));
        selection.current = undefined;
        const caret = selectionOffsets(event.currentTarget)?.end ?? text.length;
        if (caret >= 2 && text.slice(caret - 2, caret) === '[[' && event.nativeEvent instanceof InputEvent
            && !event.nativeEvent.isComposing && event.nativeEvent.inputType === 'insertText') {
          const end = start + gap.length + leafOffset(element, replacement, caret);
          link({ start: end - 2, end });
        }
      }}
      onBlur={event => {
        // Give React back the DOM it rendered. A pasted link or trailing break may
        // leave this parsed leaf unchanged, so React would skip replacing its text.
        const element = event.currentTarget;
        if (element.textContent !== rendered) {
          // Native undo commands retain the text node that received the edit.
          const child = element.firstChild;
          if ((rendered || cell !== undefined) && child instanceof Text && child === element.lastChild) child.data = rendered;
          else element.textContent = rendered;
        }
        filler.current = null;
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
        return leaf(at, at, { cell: '' });
      }
      // If a row omits its outer pipes, keep the first and last cells distinct
      // when their only content is removed. This also preserves the header width.
      if (cell.children.length > 1) return cell.children.map((child, i) => <Fragment key={i}>{render(child, true)}</Fragment>);
      const only = cell.children[0]!;
      const from = only.position?.start.offset;
      const to = only.position?.end.offset;
      let empty: EmptyEdit | undefined;
      if (from !== undefined && to !== undefined) {
        const leading = column === 0 && !raw.startsWith('|');
        const trailing = column === row.children.length - 1 && !original.slice(to, end).includes('|');
        if (leading || trailing) empty = { start: from, end: to, leading, trailing };
      }
      return render(only, true, empty);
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
    return leaf(at, at, { cell: '', separators });
  }

  function render(node: MarkdownNode, inCell = false, empty?: EmptyEdit): ReactNode {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return null;
    const raw = original.slice(start, end);
    const children = (onClear?: EmptyEdit) => 'children' in node && node.children.map((child, i) =>
      <Fragment key={i}>{render(child, inCell, node.children.length === 1 ? onClear : undefined)}</Fragment>);
    const fallback = (content: ReactNode) => <button type="button" disabled={busy}
      className="visual-fragment max-w-full text-left" title={t('visual.editSource')}
      onClick={() => source(start, end)}>{content}</button>;
    switch (node.type) {
      case 'paragraph': return <p>{children()}</p>;
      case 'heading': return createElement('h' + node.depth, {}, children());
      case 'text':
        if (inCell && (node.value === raw || cellSource(node.value) === raw)) return leaf(start, end, { cell: node.value, empty });
        return node.value === raw ? leaf(start, end, { empty }) : fallback(node.value);
      case 'strong':
      case 'emphasis':
      case 'delete': {
        const tag = node.type === 'strong' ? 'strong' : node.type === 'emphasis' ? 'em' : 'del';
        return createElement(tag, {}, children(empty ?? { start, end }));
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
      {ast.children.map((node, i) => <Fragment key={i}>{render(node)}</Fragment>)}
      <p className="visual-last">{leaf(original.length, original.length, { append: original.length > 0 })}</p>
    </div>
  </>;
}
