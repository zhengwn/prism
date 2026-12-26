import { useEffect, useRef, useState } from 'react';
import { Download, Paperclip, X } from 'lucide-react';
import { sourceLimits, type Attachment } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';
import { downloadFile, SourceError, uploadLimits, type UploadLimits } from './api';

function Size({ bytes }: { bytes: number }) {
  const { language, t } = useLanguage();
  const unit = bytes >= 1024 ** 2 ? 'mib' : bytes >= 1024 ? 'kib' : 'bytes';
  const scale = unit === 'mib' ? 1024 ** 2 : unit === 'kib' ? 1024 : 1;
  return t('sources.' + unit, { amount: (bytes / scale).toLocaleString(language, { maximumFractionDigits: 2 }) });
}

function AttachmentRow({ file, expired }: { file: Attachment; expired?: (() => void) | undefined }) {
  const { t } = useLanguage();
  const pending = useRef<AbortController | null>(null);
  const [status, setStatus] = useState<'idle' | 'downloading' | 'failed' | 'integrity'>('idle');
  useEffect(() => () => pending.current?.abort(), []);
  async function download() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setStatus('downloading');
    try {
      await downloadFile(file, controller.signal);
      setStatus('idle');
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof SourceError && error.reason === 'expired') expired?.();
      setStatus(error instanceof SourceError && error.reason === 'integrity' ? 'integrity' : 'failed');
    } finally {
      pending.current = null;
    }
  }
  return <li className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3 text-sm">
    <Paperclip className="shrink-0 text-muted" size={15} />
    <bdi className="min-w-0 flex-1 wrap-anywhere font-medium text-ink">{file.name}</bdi>
    <span className="text-xs text-muted"><Size bytes={file.size} /></span>
    <button type="button" className="inline-flex items-center gap-1 text-accent hover:underline disabled:opacity-60"
      aria-label={t('sources.downloadName', { name: file.name })} onClick={download} disabled={status === 'downloading'}>
      <Download size={15} />{t(status === 'downloading' ? 'sources.downloading' :
        status === 'idle' ? 'sources.download' : 'auth.retry')}
    </button>
    {(status === 'failed' || status === 'integrity') && <p role="alert" className="w-full text-xs text-warning">
      {t(status === 'integrity' ? 'sources.integrity' : 'sources.downloadFailed')}
    </p>}
  </li>;
}

export function Attachments({ items, expired }: { items: Attachment[]; expired?: () => void }) {
  const { t } = useLanguage();
  if (!items.length) return null;
  return <ul aria-label={t('sources.attachments')} className="divide-y divide-line">
    {items.map(file => <AttachmentRow key={file.id} file={file} expired={expired} />)}
  </ul>;
}

type FileProps = {
  files: File[];
  existing: number;
  onChange: (files: File[]) => void;
  expired: () => void;
};

export function FilePicker({ files, existing, onChange, expired }: FileProps) {
  const { t } = useLanguage();
  const [limits, setLimits] = useState<UploadLimits>();
  const [error, setError] = useState<'limits' | 'tooLarge' | 'tooMany' | 'name'>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void uploadLimits(controller.signal).then(data => {
      if (!controller.signal.aborted) setLimits(data);
    }, reason => {
      if (controller.signal.aborted) return;
      if (reason instanceof SourceError && reason.reason === 'expired') expired();
      setError('limits');
    });
    return () => controller.abort();
  }, [expired, attempt]);

  function choose(selected: File[]) {
    if (!limits || !selected.length) return;
    if (existing + selected.length + files.length > sourceLimits.files) return setError('tooMany');
    if (selected.some(f => f.size > limits.maxBytes)) return setError('tooLarge');
    if (selected.some(f => f.name.length > sourceLimits.attachmentName)) return setError('name');
    setError(undefined);
    onChange([...files, ...selected]);
  }

  return <div className="min-w-0">
    {limits && <div className="flex flex-wrap items-center gap-3">
      <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-line px-3 py-2 font-medium hover:bg-sidebar focus-within:outline-2 focus-within:outline-accent">
        <Paperclip size={15} />{t('sources.choose')}
        <input type="file" multiple className="sr-only" onChange={event => {
          choose(Array.from(event.currentTarget.files ?? []));
          event.currentTarget.value = '';
        }} />
      </label>
      <p className="text-xs text-muted">{t('sources.limit')}{' '}<Size bytes={limits.maxBytes} /></p>
    </div>}
    {error === 'limits' ? <p role="alert" className="text-warning">
      {t('sources.limitsFailed')}{' '}<button type="button" className="underline" onClick={() => {
        setError(undefined);
        setAttempt(n => n + 1);
      }}>{t('auth.retry')}</button>
    </p> : !limits ? <p role="status">{t('pages.loading')}</p> : error &&
      <p role="alert" className="mt-2 text-xs text-warning">{t('sources.' + error, sourceLimits)}</p>}
    <ul className="divide-y divide-line">
      {files.map((file, index) => <li key={index} className="flex items-center gap-3 py-2">
        <bdi className="min-w-0 flex-1 wrap-anywhere">{file.name}</bdi>
        <span className="text-xs text-muted"><Size bytes={file.size} /></span>
        <button type="button" aria-label={t('sources.remove', { name: file.name })}
          className="rounded-md p-1 text-muted hover:text-warning" onClick={() => {
            setError(undefined);
            onChange(files.filter((_, i) => i !== index));
          }}><X size={16} /></button>
      </li>)}
    </ul>
  </div>;
}
