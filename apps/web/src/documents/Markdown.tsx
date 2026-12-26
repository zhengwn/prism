import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useLanguage } from '@/hooks/useLanguage';
import './markdown.css';

export function Preview({ source }: { source: string }) {
  const { t } = useLanguage();
  if (!source) return <p className="text-muted">{t('pages.emptyBody')}</p>;
  return (
    <div className="markdown">
      <Markdown skipHtml remarkPlugins={[remarkGfm]} components={{
        img: ({ alt }) => <span className="text-muted">{t('pages.image', { alt: alt || '' })}</span>,
        a: ({ href, children }) => href && /^https?:\/\//i.test(href)
          ? <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>
          : <span>{children}</span>,
        table: ({ children }) => <div className="overflow-x-auto"><table>{children}</table></div>,
      }}>{source}</Markdown>
    </div>
  );
}
