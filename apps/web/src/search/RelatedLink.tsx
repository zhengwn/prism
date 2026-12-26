import { Network } from 'lucide-react';
import type { SearchTarget } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';

export function RelatedLink({ kind, id }: SearchTarget) {
  const { t } = useLanguage();
  return <a href={'#search/' + kind + '/' + id} className="inline-flex items-center gap-1.5 py-2 text-muted hover:text-accent">
    <Network size={15} />{t('search.related')}
  </a>;
}
