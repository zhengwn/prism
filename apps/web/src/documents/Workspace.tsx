import {
  BookOpen, ChevronRight, FilePenLine, FilePlus2, Files, LockKeyhole, LogOut, Pencil, Plus,
} from 'lucide-react';
import type { useSession } from '@/auth/useSession';
import { useLanguage } from '@/hooks/useLanguage';
import { Guide } from '@/components/Guide';
import { Preferences } from '@/components/Preferences';
import { ServiceStatus } from '@/components/ServiceStatus';
import { Editor } from './Editor';
import { Preview } from './Markdown';
import { PageList } from './PageList';
import { useLibrary } from './useLibrary';

type Auth = ReturnType<typeof useSession>;

export function Workspace({ username, auth }: { username: string; auth: Auth }) {
  const { t, language } = useLanguage();
  const library = useLibrary(auth);
  const { key, tree, drafts, draft, page, guide, path, refresh, expired } = library;
  const list = { refresh, expired };
  const locale = language === 'zh' ? 'zh-CN' : 'en';
  function logout() {
    if (!library.dirty || window.confirm(t('pages.logoutWarning'))) void auth.run('logout');
  }

  return (
    <div className="min-h-screen md:grid md:grid-cols-[16rem_minmax(0,1fr)]">
      <aside className="flex flex-col border-line bg-sidebar px-3 py-4 md:sticky md:top-0 md:h-screen md:border-r">
        <div className="mb-6 flex items-center justify-between px-2">
          <a href="#home" className="flex items-center gap-2.5 text-xl font-bold tracking-tight text-ink">
            <img src="/favicon.svg" alt="" width={28} height={28} />Prism
          </a>
          <a className="rounded-lg border border-line bg-paper p-1.5 hover:text-accent" href="#new"
            aria-label={t('pages.new')} title={t('pages.new')}><FilePlus2 size={16} /></a>
        </div>
        <nav className="min-h-0 flex-1 overflow-auto" aria-label={t('pages.library')}>
          <a href="#home" aria-current={key === 'home' ? 'page' : undefined}
            className="mb-5 flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium hover:bg-selected aria-[current=page]:bg-selected aria-[current=page]:text-accent">
            <Files size={16} />{t('pages.library')}
          </a>
          {library.dirty && (
            <section className="mb-4">
              <h2 className="mb-1 px-3 text-xs text-muted">{t('pages.drafts')}</h2>
              {Object.entries(drafts).map(([link, item]) =>
                <a key={link} href={'#' + link} className="flex items-center gap-2 rounded-lg px-3 py-2 text-sm hover:bg-selected">
                  <FilePenLine size={15} className="shrink-0 text-accent" />
                  <span className="truncate">{item.title || t('pages.untitled')}</span>
                </a>)}
            </section>
          )}
          <h2 className="mb-2 px-3 text-xs font-medium text-muted">{t('pages.tree')}</h2>
          <PageList key={refresh} parent={null} tree={tree} {...list} />
        </nav>
        <div className="mt-5 border-t border-line px-2 pt-3">
          {auth.session?.temporary && (
            <p className="mb-3 rounded-lg bg-selected px-3 py-2 text-xs leading-5 text-accent">
              {t('auth.testNotice')}
            </p>
          )}
          <a href="#welcome" className="mb-3 flex items-center gap-2 text-sm text-muted hover:text-accent">
            <BookOpen size={15} />{t('nav')}
          </a>
          <div className="flex items-center gap-2 text-sm">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-selected font-semibold text-accent">
              {Array.from(username)[0]?.toUpperCase()}
            </span>
            <span className="truncate font-medium text-ink">{username}</span>
            <button className="ml-auto flex shrink-0 items-center gap-1 py-2 text-xs text-muted hover:text-accent"
              disabled={auth.busy || library.saving} onClick={logout}><LogOut size={14} />{t('auth.logout')}</button>
          </div>
          {auth.error && <p role="alert" className="text-xs text-warning">{t('auth.' + auth.error)}</p>}
          <ServiceStatus />
        </div>
      </aside>
      <main className="min-w-0">
        <header className="flex min-h-16 flex-wrap items-center justify-between gap-3 border-b border-line px-6 py-2 md:px-8">
          <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto whitespace-nowrap text-sm text-muted">
            <a href="#home" className="hover:text-accent">{t(guide ? 'nav' : 'pages.library')}</a>
            {path.map(item => (
              <a href={'#doc/' + item.id} key={item.id} className="flex items-center gap-2 hover:text-accent">
                <ChevronRight size={14} /><span className="max-w-40 truncate">{item.title}</span>
              </a>
            ))}
            {(guide || library.creating) && <><ChevronRight size={14} />{t(guide ? key + '.title' : 'pages.new')}</>}
          </div>
          <Preferences />
        </header>
        {guide ? <Guide section={key} /> : (
          <article className="mx-auto max-w-[55rem] px-6 py-10 md:px-12 md:py-14">
            {library.loading ? <p className="text-muted">{t('pages.loading')}</p> :
              library.error ? <div role="alert">
                <p>{t('pages.' + library.error)}</p>
                <button className="mt-4 text-accent" onClick={library.retry}>{t('auth.retry')}</button>
              </div> : draft ? (
                <Editor key={key} draft={draft} busy={library.saving} change={library.change}
                  save={library.save} cancel={library.cancel} />
              ) : page ? (
                <>
                  <div className="mb-6 flex flex-wrap items-center gap-3 text-sm">
                    <span className="mr-auto flex items-center gap-1.5 text-xs text-muted">
                      <LockKeyhole size={14} />{t('pages.private')}
                    </span>
                    <a href={'#new/' + page.id} className="flex items-center gap-1.5 rounded-lg border border-line px-3 py-2 hover:bg-sidebar">
                      <Plus size={15} />{t('pages.newChild')}
                    </a>
                    <button className="primary" onClick={library.start}><Pencil size={14} />{t('pages.edit')}</button>
                  </div>
                  <h1 className="wrap-break-word text-4xl font-bold leading-tight tracking-tight text-ink">{page.title}</h1>
                  <p className="mb-9 mt-3 wrap-break-word text-xs leading-6 text-muted">
                    {t('pages.metadata', { username, version: page.version,
                      time: new Date(page.updatedAt).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }) })}
                  </p>
                  <Preview source={page.markdown} />
                  <section className="mt-14 border-t border-line pt-6">
                    <h2 className="mb-2 text-sm font-semibold text-ink">{t('pages.children')}</h2>
                    <PageList key={page.id + refresh} parent={page.id} {...list} />
                  </section>
                </>
              ) : (
                <>
                  <div className="mb-12 flex flex-wrap items-start justify-between gap-5">
                    <h1 className="text-3xl font-bold tracking-tight text-ink">{t('pages.library')}</h1>
                    <span className="flex items-center gap-1.5 py-2 text-xs text-muted">
                      <LockKeyhole size={14} />{t('pages.private')}
                    </span>
                  </div>
                  <PageList key={refresh} {...list} parent={null} />
                </>
              )}
          </article>
        )}
      </main>
    </div>
  );
}
