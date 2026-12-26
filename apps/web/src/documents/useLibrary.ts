import { useCallback, useEffect, useState } from 'react';
import type { LibraryPage } from '@prism/contracts';
import type { useSession } from '@/auth/useSession';
import { useLanguage } from '@/hooks/useLanguage';
import { readPath, RequestError, savePage } from './api';
import type { Draft } from './Editor';

const route = () => window.location.hash.slice(1) || 'home';

function edit(page?: LibraryPage, parentId?: string): Draft {
  return {
    title: page?.title ?? '', markdown: page?.markdown ?? '', baseVersion: page?.version ?? 0,
    requestId: crypto.randomUUID(), ...(!page && { parentId: parentId || null }),
  };
}

function withNewDraft(drafts: Record<string, Draft>, key: string) {
  const [mode, parentId] = key.split('/');
  if (mode !== 'new' || drafts[key]) return drafts;
  return { ...drafts, [key]: edit(undefined, parentId) };
}

export function useLibrary({ run }: ReturnType<typeof useSession>) {
  const { t } = useLanguage();
  const [key, setKey] = useState(route);
  const [expanded, setExpanded] = useState(new Set<string>());
  const [drafts, setDrafts] = useState(() => withNewDraft({}, key));
  const [saving, setSaving] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [loaded, setLoaded] = useState<{ key: string; path: LibraryPage[]; error?: string }>();
  const expired = useCallback(() => { void run('session'); }, [run]);
  const [mode, id] = key.split('/');
  const creating = mode === 'new';
  const target = (mode === 'doc' || creating) && id ? id : null;
  const path = loaded?.key === key ? loaded.path : [];
  const page = creating ? undefined : path.at(-1);
  const draft = Object.hasOwn(drafts, key) ? drafts[key] : undefined;
  const guide = ['welcome', 'library', 'handoff'].includes(key);
  const dirty = Object.keys(drafts).length > 0;

  useEffect(() => {
    const navigate = () => {
      const next = route();
      setKey(next);
      setDrafts(all => withNewDraft(all, next));
      setLoaded(current => current?.key === next ? current : undefined);
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', navigate);
    return () => window.removeEventListener('hashchange', navigate);
  }, []);

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  useEffect(() => {
    if (!target) return;
    const controller = new AbortController();
    void readPath(target, controller.signal).then(items => {
      if (controller.signal.aborted) return;
      setLoaded({ key, path: items });
      setExpanded(current => {
        const next = new Set(current);
        for (const item of creating ? items : items.slice(0, -1)) next.add(item.id);
        return next;
      });
    }, error => {
      if (controller.signal.aborted) return;
      if (error instanceof RequestError && error.reason === 'expired') expired();
      setLoaded({ key, path: [], error: error instanceof RequestError && error.reason === 'missing' ? 'missing' : 'loadFailed' });
    });
    return () => controller.abort();
  }, [key, target, creating, refresh, expired]);

  useEffect(() => {
    const title = guide ? t(key + '.title') : draft?.title || page?.title || t(creating ? 'pages.new' : 'pages.library');
    document.title = title + ' · Prism';
  }, [guide, key, draft, page, creating, t]);

  function toggle(item: string) {
    setExpanded(previous => {
      const next = new Set(previous);
      if (next.has(item)) next.delete(item);
      else next.add(item);
      return next;
    });
  }

  function change(value: Draft) {
    setDrafts(all => ({ ...all, [key]: value }));
  }

  function forget() {
    setDrafts(all => {
      const copy = { ...all };
      delete copy[key];
      return copy;
    });
  }

  function cancel() {
    if (draft && (draft.title !== (page?.title ?? '') || draft.markdown !== (page?.markdown ?? ''))
        && !window.confirm(t('pages.discard'))) return;
    forget();
    if (creating) location.hash = target ? 'doc/' + target : 'home';
    else setRefresh(n => n + 1);
  }

  async function save() {
    if (!draft || saving || draft.latest) return;
    setSaving(true);
    try {
      const { title, markdown, requestId, baseVersion } = draft;
      const result = await savePage(creating ? null : target, {
        title, markdown, requestId, baseVersion, ...(creating && { parentId: target }),
      });
      forget();
      if (route() === key) {
        const destination = 'doc/' + result.id;
        setLoaded({ key: destination, path: [...(creating ? path : path.slice(0, -1)), result] });
        if (creating) location.replace('#' + destination);
      }
      setRefresh(n => n + 1);
    } catch (error) {
      if (error instanceof RequestError && error.latest) change({ ...draft, latest: error.latest });
      else if (error instanceof RequestError && error.reason === 'expired') expired();
      else change({ ...draft, problem: error instanceof RequestError && error.reason === 'invalid' ? 'invalid' : 'saveFailed' });
    } finally {
      setSaving(false);
    }
  }

  return {
    key, guide, page, path, drafts, draft, dirty, saving, creating, refresh, expired,
    error: loaded?.key === key ? loaded.error : undefined, loading: Boolean(target && loaded?.key !== key),
    retry: () => setRefresh(n => n + 1), start: () => change(edit(page)), change, save, cancel,
    tree: { current: page?.id ?? '', expanded, toggle },
  };
}
