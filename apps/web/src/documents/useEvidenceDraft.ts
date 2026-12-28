import { useCallback, useEffect, useRef, useState } from 'react';
import type { Citation, CitationRemoval, SourceSummary } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';
import { SourceError, uploadFile } from '@/sources/api';
import { addEvidence, linkedSources, RequestError } from './api';

export type QuoteInput = {
  kind: 'quote'; source: Pick<SourceSummary, 'id' | 'version' | 'title'>; version: number;
  locator: string; quote: string; replace?: CitationRemoval;
};
export type EvidenceInput = QuoteInput | { kind: 'upload'; files: File[]; replace?: { id: string; name: string } }
  | { kind: 'picker' } | { kind: 'unlink' } | { kind: 'remove' };
export type EvidenceChange = { citation: Citation; removeCitation?: CitationRemoval } | { removeCitation: CitationRemoval }
  | { files: File[]; removeAttachmentIds?: string[] } | { sourceId: string; linked: boolean };
export type EvidenceDraft = {
  id: string;
  baseVersion: number;
  sourceVersion: number;
  input: EvidenceInput;
  status: 'editing' | 'sending' | 'unknown' | 'conflict' | 'stale_preview' | 'invalid';
};

// The workspace owns this draft so refreshing a page, even while it is temporarily
// unavailable, cannot drop the files, quote or receipt needed to retry a write.
export function useEvidenceDraft(expired: () => void, refresh: () => void) {
  const { t } = useLanguage();
  const [draft, setDraft] = useState<EvidenceDraft>();
  const active = useRef<AbortController | null>(null);
  const retry = useRef<(() => Promise<void>) | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  const cancel = useCallback(() => {
    retry.current = null;
    setDraft(undefined);
  }, []);

  const status = draft?.status;
  const leave = useCallback(() => {
    if (!status) return true;
    if (active.current || !window.confirm(t(status === 'unknown' ? 'reading.discardUnknown' : 'reading.discard'))) return false;
    cancel();
    return true;
  }, [cancel, status, t]);

  function submit(base: EvidenceDraft, change: EvidenceChange) {
    if (active.current || retry.current) return;
    const { id, baseVersion, sourceVersion } = base;
    const stamp = { baseVersion, requestId: crypto.randomUUID() };
    const uploadIds: string[] = [];
    async function send() {
      if (active.current) return;
      const controller = new AbortController();
      const { signal } = controller;
      active.current = controller;
      setDraft({ ...base, status: 'sending' });
      retry.current = null;
      try {
        if ('linked' in change) {
          await linkedSources(id, signal, { ...stamp, sourceVersion, ...change });
        } else {
          if ('files' in change) {
            for (const file of change.files.slice(uploadIds.length)) uploadIds.push(await uploadFile(file, signal));
            await addEvidence(id, { ...stamp, uploadIds,
              ...(change.removeAttachmentIds && { removeAttachmentIds: change.removeAttachmentIds }) }, signal);
          } else await addEvidence(id, { ...stamp, ...change }, signal);
        }
        if (signal.aborted) return;
        cancel();
        refresh();
      } catch (error) {
        if (signal.aborted) return;
        const reason = error instanceof SourceError || error instanceof RequestError ? error.reason : '';
        if (reason === 'expired') expired();
        if (reason === 'stale_preview' || reason === 'conflict') {
          setDraft({ ...base, status: reason });
          refresh();
        } else if (['invalid', 'too_large', 'missing', 'request_reused'].includes(reason)) {
          setDraft({ ...base, status: 'invalid' });
        } else {
          // Retain the exact stamp and successfully uploaded IDs, even when another
          // author has already advanced the page before the response was lost.
          retry.current = send;
          setDraft({ ...base, status: 'unknown' });
        }
      } finally {
        active.current = null;
      }
    }
    void send();
  }

  return { draft, setDraft, submit, retry: () => void retry.current?.(), cancel, leave };
}
