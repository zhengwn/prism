import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft, Bot, DatabaseBackup, Library, ChevronRight, FilePenLine, FilePlus2, Files, FileStack, FolderInput, History, ListChecks, ListTree,
  HardDrive, LockKeyhole, LogOut, Menu, Pencil, Plus, ScrollText, Search, Share2, Trash2, X,
} from 'lucide-react';
import type { LibraryPage, Template } from '@prism/contracts';
import { AgentDialog } from '@/agents/AgentDialog';
import { OAuthConsent } from '@/agents/OAuthConsent';
import type { useSession } from '@/auth/useSession';
import { useLanguage } from '@/hooks/useLanguage';
import { Preferences } from '@/components/Preferences';
import { ExportStatus } from '@/components/ExportStatus';
import { ServiceStatus } from '@/components/ServiceStatus';
import { Maintenance } from '@/maintenance/Maintenance';
import { useMaintenance } from '@/maintenance/useMaintenance';
import { Changes, ConfirmRevision } from '@/reviews/Changes';
import { Proposals } from '@/reviews/Proposals';
import { SourceLibrary } from '@/sources/SourceLibrary';
import { AttachmentStorage } from '@/sources/AttachmentStorage';
import { Skills } from '@/skills/Skills';
import { SearchPage, type SearchInput } from '@/search/SearchPage';
import { RelatedLink } from '@/search/RelatedLink';
import { Editor } from './Editor';
import { Evidence } from './Evidence';
import { References } from './References';
import { Metadata } from './Metadata';
import { Templates } from './Templates';
import { PageList } from './PageList';
import { RevisionInfo } from './RevisionInfo';
import { RevisionHistory } from './RevisionHistory';
import { TreeDialog } from './TreeDialog';
import { RetainedDraft, Trash, TrashDialog } from './Trash';
import { useLibrary } from './useLibrary';

type Auth = ReturnType<typeof useSession>;

function TreeActions({ page, library }: { page: LibraryPage; library: ReturnType<typeof useLibrary> }) {
  const { t } = useLanguage();
  const [mode, setMode] = useState<'permissions' | 'move'>();
  return <>
    <button className="flex items-center gap-1.5 py-2 text-muted hover:text-accent"
      onClick={() => setMode('permissions')}><LockKeyhole size={15} />{t('tree.permissions')}</button>
    <button className="flex items-center gap-1.5 py-2 text-muted hover:text-accent"
      onClick={() => setMode('move')}><FolderInput size={15} />{t('tree.move')}</button>
    <button className="flex items-center gap-1.5 py-2 text-muted hover:text-warning disabled:opacity-50"
      disabled={library.saving || Boolean(library.evidence.draft)} onClick={() => library.setTrashAction({ id: page.id, operation: 'trash' })}>
      <Trash2 size={15} />{t('trash.remove')}
    </button>
    {mode && <TreeDialog key={mode} mode={mode} page={page} expired={library.expired}
      onClose={() => setMode(undefined)} onSaved={mode === 'move' ? library.moved : library.retry} />}
  </>;
}

export function Workspace({ username, auth }: { username: string; auth: Auth }) {
  const { t } = useLanguage();
  const library = useLibrary(auth);
  const [showAgents, setShowAgents] = useState(false);
  const [recentSearch, setRecentSearch] = useState<SearchInput>();
  const [navigation, setNavigation] = useState(false);
  const menu = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const close = () => setNavigation(false);
    window.addEventListener('hashchange', close);
    return () => window.removeEventListener('hashchange', close);
  }, []);
  const { key, tree, drafts, draft, page, path, refresh, expired, mcp } = library;
  const maintenance = useMaintenance(key === 'maintenance', Boolean(library.oauth) || auth.busy, expired);
  const up = path.at(library.creating ? -1 : -2);
  const list = { refresh, expired };
  const sendingEvidence = library.evidence.draft?.status === 'sending';
  function logout() {
    const form = library.formDirty.current;
    if (form === 'sending' || (form === 'unknown' && !window.confirm(t('sources.abandon')))) return;
    if ((library.dirty || form === true) && !window.confirm(t('pages.logoutWarning'))) return;
    if (library.evidence.leave()) void auth.run('logout');
  }

  // Keep the library hook mounted so changing the hash cannot discard existing drafts.
  if (library.oauth) return <OAuthConsent key={key} uid={library.oauth} username={username}
    expired={expired} dirty={library.dirty} temporary={Boolean(auth.session?.temporary)} />;

  return (
    <div className="flex min-h-screen flex-col md:grid md:grid-cols-[16rem_minmax(0,1fr)]">
      <aside className="contents flex-col border-line bg-sidebar px-3 py-4 md:sticky md:top-0 md:flex md:h-screen md:border-r"
        onKeyDown={event => {
          if (navigation && event.key === 'Escape') {
            setNavigation(false);
            menu.current?.focus();
          }
        }}>
        <div className="flex items-center justify-between gap-3 bg-sidebar px-4 py-2 md:mb-6 md:px-2 md:py-0">
          <div className="flex items-center gap-1 md:hidden">
            <button className="rounded-lg p-2 text-accent hover:bg-selected" ref={menu}
              aria-expanded={navigation} aria-controls="library-navigation" aria-label={t(navigation ? 'reading.closeNav' : 'reading.openNav')}
              onClick={() => setNavigation(!navigation)}>{navigation ? <X size={20} /> : <Menu size={20} />}</button>
            {!navigation && maintenance.warning && key !== 'maintenance' &&
              <a className="flex items-center gap-1 py-2 text-xs font-medium text-warning" href="#maintenance"
                aria-label={t('maintenance.title') + ' · ' + t('maintenance.warning')}>
                <DatabaseBackup size={16} />{t('maintenance.warning')}
              </a>}
          </div>
          <a href="#home" className="flex items-center gap-2.5 text-xl font-bold tracking-tight text-ink">
            <img src="/favicon.svg" alt="" width={28} height={28} />Prism
          </a>
          <a className="rounded-lg border border-line bg-paper p-1.5 hover:text-accent" href="#new"
            aria-label={t('pages.new')} title={t('pages.new')}><FilePlus2 size={16} /></a>
        </div>
        <nav id="library-navigation" aria-label={t('pages.library')}
          className={'min-h-0 overflow-auto bg-sidebar md:flex-1 max-md:max-h-[60dvh] max-md:px-3 ' +
            (navigation ? 'max-md:py-2' : library.dirty ? 'max-md:max-h-28 max-md:[&>a]:hidden' : 'max-md:hidden')}
          onClick={event => {
            if (navigation && event.target instanceof Element && event.target.closest('a')) {
              setNavigation(false);
              menu.current?.focus({ preventScroll: true });
            }
          }}>
          <a href="#home" aria-current={key === 'home' ? 'page' : undefined}
            className="mb-1 flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium hover:bg-selected aria-[current=page]:bg-selected aria-[current=page]:text-accent">
            <Files size={16} />{t('pages.library')}
          </a>
          <a href="#search" aria-current={library.searching ? 'page' : undefined}
            className="mb-1 flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium hover:bg-selected aria-[current=page]:bg-selected aria-[current=page]:text-accent">
            <Search size={16} />{t('search.title')}
          </a>
          <a href="#sources" aria-current={library.sources ? 'page' : undefined}
            className="mb-1 flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium hover:bg-selected aria-[current=page]:bg-selected aria-[current=page]:text-accent">
            <Library size={16} />{t('sources.library')}
          </a>
          <a href="#skills" aria-current={library.skills ? 'page' : undefined}
            className="mb-1 flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium hover:bg-selected aria-[current=page]:bg-selected aria-[current=page]:text-accent">
            <ScrollText size={16} />{t('skills.title')}
          </a>
          <a href="#changes" aria-current={key === 'changes' ? 'page' : undefined}
            className="mb-1 flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium hover:bg-selected aria-[current=page]:bg-selected aria-[current=page]:text-accent">
            <ListTree size={16} />{t('changes.title')}
          </a>
          <a href="#proposals" aria-current={key === 'proposals' ? 'page' : undefined}
            className="mb-1 flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium hover:bg-selected aria-[current=page]:bg-selected aria-[current=page]:text-accent">
            <ListChecks size={16} />{t('proposals.title')}
          </a>
          <a href="#storage" aria-current={library.storage ? 'page' : undefined}
            className="mb-1 flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium hover:bg-selected aria-[current=page]:bg-selected aria-[current=page]:text-accent">
            <HardDrive size={16} />{t('storage.title')}
          </a>
          <a href="#maintenance" aria-current={key === 'maintenance' ? 'page' : undefined}
            className="mb-1 flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium hover:bg-selected aria-[current=page]:bg-selected aria-[current=page]:text-accent">
            <DatabaseBackup size={16} />{t('maintenance.title')}
            {maintenance.warning && <span className="ml-auto text-xs font-medium text-warning">{t('maintenance.warning')}</span>}
          </a>
          <a href="#trash" aria-current={key === 'trash' ? 'page' : undefined}
            className="mb-5 flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium hover:bg-selected aria-[current=page]:bg-selected aria-[current=page]:text-accent">
            <Trash2 size={16} />{t('trash.title')}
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
          <div className={navigation ? '' : 'max-md:hidden'}>
            <h2 className="mb-2 px-3 text-xs font-medium text-muted">{t('pages.tree')}</h2>
            <PageList parent={null} tree={tree} {...list} />
          </div>
        </nav>
        <div className="order-last mt-5 border-t border-line bg-sidebar px-5 py-4 md:px-2 md:pt-3 md:pb-0">
          <button className="mb-3 flex items-center gap-2 text-sm font-medium hover:text-accent"
            onClick={() => library.setTemplates({})}><FileStack size={17} />{t('templates.title')}</button>
          <button className="mb-3 flex items-center gap-2 text-sm font-medium hover:text-accent"
            onClick={() => setShowAgents(true)}><Bot size={17} />{t('agents.manage')}</button>
          {auth.session?.temporary && (
            <p className="mb-3 rounded-lg bg-selected px-3 py-2 text-xs leading-5 text-accent">
              {t('auth.testNotice')}
            </p>
          )}
          <div className="flex items-center gap-2 text-sm">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-selected font-semibold text-accent">
              {Array.from(username)[0]?.toUpperCase()}
            </span>
            <span className="truncate font-medium text-ink">{username}</span>
            <button className="ml-auto flex shrink-0 items-center gap-1 py-2 text-xs text-muted hover:text-accent"
              disabled={auth.busy || library.saving || sendingEvidence || library.sendingSource}
              onClick={logout}><LogOut size={14} />{t('auth.logout')}</button>
          </div>
          {auth.error && <p role="alert" className="text-xs text-warning">{t('auth.' + auth.error)}</p>}
          <ExportStatus />
          <ServiceStatus />
        </div>
      </aside>
      <main className="min-w-0 flex-1">
        <header className="flex min-h-16 flex-wrap items-center justify-between gap-3 border-b border-line px-6 py-2 md:px-8">
          <a className="flex min-w-0 flex-1 items-center gap-1 text-sm text-muted hover:text-accent sm:hidden"
            href={up ? '#doc/' + up.id : '#home'}>
            {key !== 'home' && <ArrowLeft size={15} className="shrink-0" />}
            <span className="truncate">{up?.title ?? t('pages.library')}</span>
          </a>
          <div className="hidden min-w-0 flex-1 items-center gap-2 overflow-x-auto whitespace-nowrap text-sm text-muted sm:flex">
            <a href="#home" className="hover:text-accent">{t('pages.library')}</a>
            {library.searching && <><ChevronRight size={14} />{t('search.title')}</>}
            {library.skills && <><ChevronRight size={14} />{t('skills.title')}</>}
            {library.storage && <><ChevronRight size={14} />{t('storage.title')}</>}
            {(key === 'changes' || key === 'proposals' || key === 'maintenance') && <><ChevronRight size={14} />{t(key + '.title')}</>}
            {path.map(item => (
              <a href={'#doc/' + item.id} key={item.id} className="flex items-center gap-2 hover:text-accent">
                <ChevronRight size={14} /><span className="max-w-40 truncate">{item.title}</span>
              </a>
            ))}
            {library.creating && <><ChevronRight size={14} />{t('pages.new')}</>}
          </div>
          <Preferences />
        </header>
        <article className={library.revision === undefined ? 'mx-auto max-w-[55rem] px-6 py-10 md:px-12 md:py-14'
          : 'mx-auto max-w-[78rem] px-5 py-7 md:px-8 md:py-10'}>
          {library.error && (
            <div role="alert" className="mb-5 flex flex-wrap items-center gap-3 text-sm text-warning">
              <p>{t('pages.' + library.error)}</p>
              {!path.length && library.evidence.draft && <p>{t('reading.retained')}</p>}
              <button className="text-accent hover:underline" onClick={library.retry}>{t('auth.retry')}</button>
            </div>
          )}
          {library.searching ? <SearchPage key={key} route={key} expired={expired}
            previous={recentSearch} remember={setRecentSearch} /> :
            key === 'changes' ? <Changes key={key} username={username} refresh={refresh} expired={expired} /> :
            key === 'proposals' ? <Proposals refresh={refresh} expired={expired} updated={library.retry} /> :
            library.skills ? <Skills key={key} route={key} onDirty={library.setFormDirty} expired={expired} /> :
            library.sources ? <SourceLibrary key={key} route={key} onDirty={library.setFormDirty} expired={expired} /> :
            library.storage ? <AttachmentStorage key={key} route={key} expired={expired} /> :
            key === 'maintenance' ? <Maintenance {...maintenance} /> :
            key === 'trash' ? <Trash expired={expired} refresh={refresh}
              restore={id => library.setTrashAction({ id, operation: 'restore' })} /> :
            library.loading ? <p className="text-muted">{t('pages.loading')}</p> :
            library.error && !path.length ? draft && <RetainedDraft draft={draft} discard={library.cancel} /> : draft ? (
              <Editor key={key} draft={draft} latest={library.latest} username={username} busy={library.saving} change={library.change}
                save={library.save} cancel={library.cancel} expired={expired} chooseTemplate={apply => library.setTemplates({ apply })} />
            ) : page && library.revision !== undefined ? (
              <RevisionHistory key={page.id} current={page} version={library.revision} username={username}
                hasDraft={Object.hasOwn(drafts, 'doc/' + page.id)} expired={expired}
                restored={library.restored} refresh={library.retry} anchorId={library.anchorId} />
            ) : page ? (
              <>
                <div className="mb-6 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm lg:gap-x-2.5">
                  {mcp && <button className="flex items-center gap-1.5 text-accent hover:underline"
                    onClick={() => setShowAgents(true)}><Share2 size={15} />{t('agents.grant')}</button>}
                  <TreeActions key={page.id} page={page} library={library} />
                  <RelatedLink kind="document" id={page.id} />
                  <a href={'#doc/' + page.id + '/revisions/' + page.version}
                    className="mr-auto flex items-center gap-1.5 py-2 text-muted hover:text-accent">
                    <History size={15} />{t('history.title')}
                  </a>
                  <div className="ml-auto flex flex-wrap items-center gap-2">
                    <a href={'#new/' + page.id} className="flex items-center gap-1.5 rounded-lg border border-line px-3 py-2 hover:bg-sidebar">
                      <Plus size={15} />{t('pages.newChild')}
                    </a>
                    <button className="primary" disabled={sendingEvidence} onClick={library.start}><Pencil size={14} />{t('pages.edit')}</button>
                  </div>
                </div>
                <h1 className="wrap-break-word text-4xl font-bold leading-tight tracking-tight text-ink">{page.title}</h1>
                <p className="mt-3 wrap-break-word text-xs leading-6 text-muted">
                  <RevisionInfo page={page} username={username} />
                </p>
                <ConfirmRevision key={page.id + ':' + page.version} page={page} expired={expired} updated={library.retry} />
                <Metadata value={page} />
                <References page={page} anchorId={library.anchorId} expired={expired} />
                <Evidence key={page.id} page={page} expired={expired}
                  refresh={library.retry} editor={library.evidence} />
                <section className="mt-14 border-t border-line pt-6">
                  <h2 className="mb-2 text-sm font-semibold text-ink">{t('pages.children')}</h2>
                  <PageList key={page.id} parent={page.id} {...list} />
                </section>
              </>
            ) : (
              <>
                <div className="mb-12 flex flex-wrap items-start justify-between gap-5">
                  <h1 className="text-3xl font-bold tracking-tight text-ink">{t('pages.library')}</h1>
                  <button className="inline-flex items-center gap-2 rounded-lg border border-line px-3 py-2 text-sm font-medium text-accent hover:bg-selected"
                    onClick={() => setShowAgents(true)}>
                    {mcp ? <Bot size={16} /> : <LockKeyhole size={16} />}
                    {mcp ? t('agents.setup.open') : t('agents.setup.openOff')}
                  </button>
                </div>
                <Changes key={key} recent username={username} refresh={refresh} expired={expired} />
                <PageList {...list} parent={null} empty={mcp ? t('pages.agentIntro') : undefined} />
              </>
            )}
        </article>
      </main>
      {library.trashAction && <TrashDialog action={library.trashAction} drafts={drafts} expired={expired} navigationGuardRef={library.trashGuard}
        close={() => library.setTrashAction(undefined)} saved={library.trashSaved} refresh={library.retry} />}
      {library.templates && <Templates expired={expired} navigationGuardRef={library.templateGuard}
        onClose={() => library.setTemplates(undefined)}
        {...(library.templates.apply && draft && !library.loading && (!library.error || path.length > 0) && {
          onApply: (item: Template) => {
            library.templates?.apply?.(item);
            library.setTemplates(undefined);
          },
        })} />}
      {showAgents && <AgentDialog key={key + (mcp ? ':on' : ':off')} enabled={mcp} refresh={refresh}
        page={draft || library.revision !== undefined ? undefined : page}
        onClose={() => setShowAgents(false)} expired={expired} />}
    </div>
  );
}
