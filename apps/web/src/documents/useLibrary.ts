import { useCallback, useEffect, useRef, useState } from 'react';
import { metadataFields, type LibraryPage, type PageWithAncestors, type Template, type TrashPreview } from '@prism/contracts';
import type { useSession } from '@/auth/useSession';
import { useLanguage } from '@/hooks/useLanguage';
import type { SourceFormState } from '@/sources/SourceEditor';
import { readPath, readRevision, RequestError, savePage } from './api';
import { useEvidenceDraft } from './useEvidenceDraft';
import type { Draft } from './Editor';

function route() {
  const key = window.location.hash.slice(1);
  return /^search(?:\/(?:document|source)\/[a-zA-Z0-9_-]{1,128})?$/.test(key)
    || /^(?:skills|storage)(?:\/[a-zA-Z0-9_-]{1,128})?$/.test(key)
    || key === 'changes' || key === 'proposals' || key === 'maintenance' || key === 'trash'
    || key === 'sources' || key.startsWith('sources/') || key.startsWith('source/')
    || key === 'new' || key.startsWith('new/') || key.startsWith('doc/')
    || /^oauth\/[a-zA-Z0-9_-]{1,128}$/.test(key) ? key : 'home';
}

function edit(page?: LibraryPage, parentId?: string): Draft {
  return {
    title: page?.title ?? '', markdown: page?.markdown ?? '', baseVersion: page?.version ?? 0,
    ...(page && { base: page }),
    requestId: crypto.randomUUID(), ...metadataFields(page), ...(!page && { parentId: parentId || null }),
  };
}

function withNewDraft(drafts: Record<string, Draft>, key: string) {
  const [mode, parentId] = key.split('/');
  if (mode !== 'new' || drafts[key]) return drafts;
  return { ...drafts, [key]: edit(undefined, parentId) };
}

export function useLibrary({ run, session }: ReturnType<typeof useSession>) {
  const { t } = useLanguage();
  const [key, setKey] = useState(route);
  const [expanded, setExpanded] = useState(new Set<string>());
  const revealed = useRef<string | null>(null);
  const [drafts, setDrafts] = useState(() => withNewDraft({}, key));
  const [saving, setSaving] = useState(false);
  const [trashAction, setTrashAction] = useState<Pick<TrashPreview, 'id' | 'operation'>>();
  const trashGuard = useRef<(() => boolean) | undefined>(undefined);
  const [refresh, setRefresh] = useState(0);
  const retry = useCallback(() => setRefresh(n => n + 1), []);
  const [loaded, setLoaded] = useState<{ key: string; target?: PageWithAncestors; error?: string }>();
  const showPath = useCallback((key: string, target: PageWithAncestors) => {
    setLoaded(current => {
      // A replay returns the original revision. A concurrent read may also finish out of order.
      const known = current?.key === key ? current.target : undefined;
      return { key, target: known?.page.id === target.page.id && known.page.version > target.page.version ? known : target };
    });
  }, []);
  const expired = useCallback(() => { void run('session'); }, [run]);
  const evidence = useEvidenceDraft(expired, retry);
  const leaveEvidence = evidence.leave;
  const hasEvidenceDraft = Boolean(evidence.draft);
  const [mode, id, section, number, ...extra] = key.split('/');
  const pinned = mode === 'doc' && section === 'revisions';
  const anchorId = pinned && extra[0] === 'anchors' ? extra[1] ?? ''
    : mode === 'doc' && section === 'anchors' ? (!extra.length && number || '') : undefined;
  const revision = pinned
    ? (number && /^[1-9]\d*$/.test(number) && Number.isSafeInteger(Number(number))
        && (!extra.length || (extra.length === 2 && extra[0] === 'anchors'))
      ? Number(number) : 0) : undefined;
  const mcp = Boolean(session?.localMcp || session?.gatewayMcp);
  const oauth = mode === 'oauth' && mcp ? id : undefined;
  const sources = mode === 'sources' || mode === 'source';
  const searching = mode === 'search';
  const skills = mode === 'skills';
  const storage = mode === 'storage';
  const formDirty = useRef<SourceFormState>(false);
  const [sendingSource, setSendingSource] = useState(false);
  // Keep the template editor separate from the page editor, which may unmount
  // during a refresh (for example if another tab temporarily trashes the page).
  const [templates, setTemplates] = useState<{ apply?: (item: Template) => void }>();
  const templateGuard = useRef<(() => boolean) | undefined>(undefined);
  const setFormDirty = useCallback((state: SourceFormState) => {
    formDirty.current = state;
    setSendingSource(state === 'sending');
  }, []);
  const creating = mode === 'new';
  const target = (mode === 'doc' || creating) && id ? id : null;
  const detail = loaded?.key === key ? loaded.target : undefined;
  const ancestors = detail?.ancestors ?? [];
  const path = detail ? [...ancestors, { id: detail.page.id, title: detail.page.title }] : [];
  const page = creating ? undefined : detail?.page;
  const draft = Object.hasOwn(drafts, key) ? drafts[key] : undefined;
  // A lost response may be our own successful write. Keep the original request retryable.
  const latest = draft && page && !saving && draft.problem !== 'saveFailed'
    && page.version > draft.baseVersion ? page : undefined;
  const dirty = Object.keys(drafts).length > 0;

  useEffect(() => {
    if ((!mcp && key !== 'trash' && revision === undefined) || saving || oauth || trashAction) return;
    let pending: number | undefined;
    const refreshOnReturn = () => {
      if (document.hidden || pending !== undefined) return;
      pending = window.requestAnimationFrame(() => {
        pending = undefined;
        setRefresh(n => n + 1);
      });
    };
    window.addEventListener('focus', refreshOnReturn);
    document.addEventListener('visibilitychange', refreshOnReturn);
    return () => {
      window.removeEventListener('focus', refreshOnReturn);
      document.removeEventListener('visibilitychange', refreshOnReturn);
      if (pending !== undefined) window.cancelAnimationFrame(pending);
    };
  }, [mcp, saving, oauth, key, revision, trashAction]);

  useEffect(() => {
    const navigate = () => {
      const next = route();
      const form = formDirty.current;
      const warning = skills ? 'skills.discard' : form === 'unknown' ? 'sources.abandon' : 'sources.discard';
      if (next !== key && (form === 'sending' || templateGuard.current?.() === false || trashGuard.current?.() === false
          || !leaveEvidence() || (form && !window.confirm(t(warning))))) {
        history.replaceState(null, '', '#' + key);
        return;
      }
      if (next !== key) {
        setTemplates(undefined);
        setFormDirty(false);
        setTrashAction(undefined);
      }
      revealed.current = null;
      setKey(next);
      setDrafts(all => withNewDraft(all, next));
      // Preserve the loaded path and paginated timeline while selecting versions of the same document.
      setLoaded(current => {
        if (current?.key === next) return current;
        const [mode, id] = next.split('/');
        return mode === 'doc' && current?.key.startsWith('doc/') && current.target?.page.id === id
          ? { ...current, key: next } : undefined;
      });
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', navigate);
    return () => window.removeEventListener('hashchange', navigate);
  }, [key, setFormDirty, skills, t, leaveEvidence]);

  useEffect(() => {
    if (!dirty && !sources && !skills && !hasEvidenceDraft) return;
    const warn = (e: BeforeUnloadEvent) => {
      if (!dirty && !formDirty.current && !hasEvidenceDraft) return;
      e.preventDefault();
      e.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, sources, skills, hasEvidenceDraft]);

  useEffect(() => {
    if (!target) return;
    const controller = new AbortController();
    void readPath(target, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      showPath(key, result);
      // Reveal ancestors on navigation, without reopening a manually collapsed branch on refresh.
      if (revealed.current === key) return;
      revealed.current = key;
      setExpanded(current => {
        const next = new Set(current);
        for (const item of result.ancestors) next.add(item.id);
        if (creating) next.add(result.page.id);
        return next;
      });
    }, error => {
      if (controller.signal.aborted) return;
      const reason = error instanceof RequestError ? error.reason : 'unavailable';
      if (reason === 'expired') expired();
      setLoaded(current => reason === 'unavailable' && current?.key === key && current.target
        ? { ...current, error: 'refreshFailed' }
        : { key, error: reason === 'missing' ? 'missing' : 'loadFailed' });
    });
    return () => controller.abort();
  }, [key, target, creating, refresh, expired, showPath]);

  useEffect(() => {
    if (revision !== undefined) return;
    const title = draft?.title || page?.title || t(key === 'changes' || key === 'proposals' || key === 'maintenance' ? key + '.title' :
      storage ? (key === 'storage' ? 'storage.title' : 'storage.uses') :
      skills ? 'skills.title' : searching ? 'search.title' : key === 'trash' ? 'trash.title' :
      sources ? 'sources.library' : oauth ? 'oauth.title' : creating ? 'pages.new' : 'pages.library');
    document.title = title + ' · Prism';
  }, [draft?.title, page?.title, creating, key, oauth, revision, skills, storage, sources, searching, t]);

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
    if (draft && (draft.title !== (page?.title ?? '') || draft.markdown !== (page?.markdown ?? '')
          || JSON.stringify(metadataFields(draft)) !== JSON.stringify(metadataFields(page)))
        && !window.confirm(t('pages.discard'))) return;
    forget();
    if (creating) location.hash = target ? 'doc/' + target : 'home';
    else setRefresh(n => n + 1);
  }

  async function save() {
    if (!draft || saving || latest) return;
    setSaving(true);
    const { title, markdown, requestId, baseVersion } = draft;
    const input = { title, markdown, requestId, baseVersion, ...metadataFields(draft), ...(creating && { parentId: target }) };
    try {
      const result = await savePage(creating ? null : target, input);
      forget();
      if (route() === key) {
        const destination = 'doc/' + result.id;
        showPath(destination, { ancestors: creating ? path : ancestors, page: result });
        if (creating) location.replace('#' + destination);
      }
      setRefresh(n => n + 1);
    } catch (error) {
      if (error instanceof RequestError && error.latest && creating) {
        const destination = 'doc/' + error.latest.id;
        if (drafts[destination]) {
          change({ ...input, problem: 'duplicate' });
          return;
        }
        // The creation may already have been revised by another client. The
        // committed first version is the common ancestor, even after several lost replies.
        let base = error.latest;
        if (base.version !== 1) {
          try {
            base = await readRevision(base.id, 1, new AbortController().signal);
          } catch (failure) {
            if (failure instanceof RequestError && failure.reason === 'expired') expired();
            else change({ ...draft, problem: 'saveFailed' });
            return;
          }
        }
        setDrafts(all => {
          if (all[destination]) return { ...all, [key]: { ...input, problem: 'duplicate' } };
          const updated = { ...all, [destination]: { ...input, base } };
          delete updated[key];
          return updated;
        });
        if (route() === key) location.replace('#' + destination);
        setRefresh(n => n + 1);
      } else if (error instanceof RequestError && error.latest) {
        change({ ...input, ...(draft.base && { base: draft.base }) });
        if (route() === key) showPath(key, { ancestors, page: error.latest });
      } else if (error instanceof RequestError && error.reason === 'expired') expired();
      else change({ ...draft, problem: error instanceof RequestError && error.reason === 'invalid' ? 'invalid' : 'saveFailed' });
    } finally {
      setSaving(false);
    }
  }

  return {
    evidence, trashAction, setTrashAction, trashGuard, templates, setTemplates, templateGuard,
    trashSaved: () => {
      setTrashAction(undefined);
      setRefresh(n => n + 1);
      if (route() === key && trashAction) {
        location.hash = trashAction.operation === 'trash' ? 'trash' : 'doc/' + trashAction.id;
      }
    },
    skills, sources, storage, searching, setFormDirty, formDirty, sendingSource, key, page, path, drafts, draft, latest, dirty, saving, creating, refresh, expired, oauth, mcp, revision, anchorId,
    moved: () => {
      revealed.current = null;
      setRefresh(n => n + 1);
    },
    restored: (result: LibraryPage) => {
      setRefresh(n => n + 1);
      if (route() === key && page) {
        showPath(key, { ancestors, page: result });
        location.hash = 'doc/' + page.id;
      }
    },
    error: loaded?.key === key ? loaded.error : undefined, loading: Boolean(target && loaded?.key !== key),
    retry,
    start: () => {
      if (!page || !evidence.leave()) return;
      const canonical = 'doc/' + page.id;
      setDrafts(all => all[canonical] ? all : { ...all, [canonical]: edit(page) });
      if (key !== canonical) location.hash = canonical;
    },
    change, save, cancel,
    tree: { current: page?.id ?? '', expanded, toggle },
  };
}
