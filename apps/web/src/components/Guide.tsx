import { ArrowUpRight, BookOpen, Library, Network } from 'lucide-react';
import { useLanguage } from '@/hooks/useLanguage';

const chapters = [
  { id: 'welcome', icon: BookOpen },
  { id: 'library', icon: Library },
  { id: 'handoff', icon: Network },
] as const;

export function Guide({ section }: { section: string }) {
  const { t } = useLanguage();
  const chapter = chapters.find(c => c.id === section) ?? chapters[0];
  const title = t(chapter.id + '.title');
  return (
    <article className="mx-auto max-w-3xl px-6 py-10 md:px-10 md:py-16">
      <h1 className="text-3xl font-bold tracking-tight text-ink md:text-4xl">{title}</h1>
      <p className="mt-5 text-base leading-8">{t(chapter.id + '.intro')}</p>
      <h2 className="mb-3 mt-9 text-xl font-semibold text-ink">{t(chapter.id + '.section')}</h2>
      <p className="leading-8">{t(chapter.id + '.body')}</p>
      <blockquote className="mt-5 rounded-r-lg border-l-[3px] border-accent bg-sidebar px-5 py-4 text-[15px] leading-7">
        {t(chapter.id + '.example')}
      </blockquote>
      <h2 className="mb-2 mt-9 text-base font-semibold text-ink">{t(chapter.id + '.more')}</h2>
      {chapters.filter(item => item !== chapter).map(({ id, icon: Icon }) => (
        <a key={id} href={'#' + id} className="flex items-center gap-3 border-b border-line py-3 text-sm text-accent hover:underline">
          <Icon size={16} />{t(id + '.title')}<ArrowUpRight size={15} className="ml-auto" />
        </a>
      ))}
      <p className="mt-6 text-sm leading-6 text-muted">{t(chapter.id + '.note')}</p>
    </article>
  );
}
