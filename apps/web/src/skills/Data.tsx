import type { useList } from './useSkillData';
import { useLanguage } from '@/hooks/useLanguage';

export type Session = { expired: () => void };
export type FormSession = Session & { onDirty: (value: boolean) => void };

export function ListActions({ busy, failed, retry, more }: ReturnType<typeof useList>) {
  const { t } = useLanguage();
  if (failed) return <LoadError retry={retry} />;
  if (busy) return <p className="text-sm text-muted" role="status">{t('pages.loading')}</p>;
  return more && <button type="button" className="py-2 text-sm text-accent hover:underline" onClick={more}>{t('pages.more')}</button>;
}

export function LoadError({ retry }: { retry: () => void }) {
  const { t } = useLanguage();
  return <p className="my-3 text-sm text-warning" role="alert">{t('skills.loadError')}{' '}
    <button type="button" className="underline" onClick={retry}>{t('auth.retry')}</button>
  </p>;
}

export const field = 'mt-1 block min-w-0 w-full rounded-lg border border-line bg-paper px-3 py-2 text-sm text-ink';
export const secondary = 'rounded-lg border border-line bg-paper px-3 py-2 text-sm hover:text-accent disabled:opacity-50';
