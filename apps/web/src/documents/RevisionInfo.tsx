import type { LibraryPage } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';

export function RevisionInfo({ page, username }: { page: LibraryPage; username: string }) {
  const { t, language } = useLanguage();
  return t('pages.metadata', {
    username: page.agentName ? t('agents.author', { name: page.agentName }) : username,
    version: page.version,
    time: new Date(page.updatedAt).toLocaleString(language === 'zh' ? 'zh-CN' : 'en', {
      dateStyle: 'medium', timeStyle: 'short',
    }),
  });
}
