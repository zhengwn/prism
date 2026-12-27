import { useMemo } from 'react';
import Markdown, { type ExtraProps, type Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { DocumentAnchor, DocumentLink } from '@prism/contracts';
import { analyzeMarkdown, internalPath, type parseMarkdown } from '@prism/markdown';
import { useLanguage } from '@/hooks/useLanguage';
import { referencePath } from './referencePath';
import './markdown.css';

type Block = Extract<ReturnType<typeof parseMarkdown>['children'][number], { type: 'heading' | 'paragraph' }>;
type Rehype = NonNullable<Options['remarkRehypeOptions']>;

function highlight(anchor: DocumentAnchor, bom: number): Rehype {
  const render: NonNullable<Rehype['handlers']>['paragraph'] = (state, node: Block) => {
    const heading = node.type === 'heading';
    const selected = anchor.start - bom === node.position?.start.offset
      && (heading ? anchor.kind === 'section' : anchor.kind === 'paragraph' && anchor.end - bom === node.position?.end.offset);
    const children = state.all(node);
    // Tight lists discard the paragraph wrapper, so mark its contents instead.
    const block: NonNullable<ExtraProps['node']> = {
      type: 'element', tagName: heading ? 'h' + node.depth : 'p', properties: {},
      children: selected ? [{
        type: 'element', tagName: 'mark', children,
        properties: {
          'data-prism-anchor': anchor.id, tabIndex: -1,
          className: ['rounded-sm', 'bg-selected', 'text-ink', 'outline-2', 'outline-offset-2', 'outline-accent', 'scroll-mt-24'],
        },
      }] : children,
    };
    state.patch(node, block);
    return state.applyData(node, block);
  };
  return { handlers: { heading: render, paragraph: render } };
}

type Props = { source: string; links?: DocumentLink[] | undefined; anchor?: DocumentAnchor | undefined; origin?: string | undefined };

export function Preview({ source, links, anchor, origin }: Props) {
  const { t } = useLanguage();
  // react-markdown positions omit the initial BOM; the shared parser indexes the original source.
  const bom = source.startsWith('\uFEFF') ? 1 : 0;
  const internal = useMemo(() => {
    if (!source.includes('#source/') && !(links && source.includes('#doc/'))) return;
    const targets = new Map(links?.map(link => [referencePath(link.documentId, link.version, link.anchorId), link]));
    const { links: occurrences, sourceLinks } = analyzeMarkdown(source, origin);
    const hits = new Map<number, { end: number; path: string; target?: DocumentLink | undefined }>();
    for (const { start, end, sourcePath } of sourceLinks) {
      hits.set(start - bom, { end: end - bom, path: sourcePath });
    }
    if (links) for (const { start, end, documentId, version, anchorId } of occurrences) {
      const path = referencePath(documentId, version, anchorId);
      hits.set(start - bom, { end: end - bom, path, target: targets.get(path) });
    }
    return hits;
  }, [source, links, bom, origin]);
  if (!source) return <p className="text-muted">{t('pages.emptyBody')}</p>;
  return (
    <div className="markdown">
      <Markdown skipHtml remarkPlugins={[remarkGfm]} remarkRehypeOptions={anchor ? highlight(anchor, bom) : null} components={{
        img: ({ alt }) => <span className="text-muted">{t('pages.image', { alt: alt || '' })}</span>,
        a: ({ href, children, node }) => {
          const path = href && internalPath(href, origin);
          const hit = internal?.get(node?.position?.start.offset ?? -1);
          if (!hit || hit.end !== node?.position?.end.offset || hit.path !== path) {
            if (path?.startsWith('#source/') || path?.startsWith('#doc/')) return <span>{children}</span>;
            if (href && /^https?:\/\//i.test(href)) return <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>;
            return <span>{children}</span>;
          }
          if (hit.path.startsWith('#source/') || (hit.target && !hit.target.missingAnchor)) return <a href={hit.path}>{children}</a>;
          return <span>{children}<small className="ml-1 text-warning">
            {t(hit.target ? 'refs.anchorUnavailable' : 'refs.unavailable')}
          </small></span>;
        },
        table: ({ children }) => <div className="overflow-x-auto"><table>{children}</table></div>,
      }}>{source}</Markdown>
    </div>
  );
}
