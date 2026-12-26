import { lazy, Suspense, useEffect } from 'react';
import { useLanguage } from '@/hooks/useLanguage';
import { OwnerForm } from '@/auth/OwnerForm';
import { useSession } from '@/auth/useSession';
import { Preferences } from '@/components/Preferences';
import { ServiceStatus } from '@/components/ServiceStatus';

const Workspace = lazy(() => import('@/documents/Workspace').then(module => ({ default: module.Workspace })));

export function App() {
  const { t, language } = useLanguage();
  const auth = useSession();
  const { session } = auth;
  useEffect(() => {
    document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en';
    if (session?.state !== 'authenticated') document.title = t('auth.access') + ' · Prism';
  }, [language, session, t]);

  if (session?.state !== 'authenticated') return (
    <div className="flex min-h-screen flex-col">
      <header className="flex flex-wrap items-center justify-between gap-3 px-6 py-4 md:px-10">
        <div className="flex items-center gap-2.5 text-xl font-bold tracking-tight text-ink">
          <img src="/favicon.svg" alt="" width={28} height={28} />Prism
        </div>
        <Preferences />
      </header>
      <main className="flex flex-1 items-center justify-center px-6 py-8">
        <OwnerForm auth={auth} />
      </main>
      <footer className="flex justify-center pb-5"><ServiceStatus /></footer>
    </div>
  );

  return <Suspense fallback={<p className="p-8 text-muted">{t('pages.loading')}</p>}>
    <Workspace username={session.username} auth={auth} />
  </Suspense>;
}
