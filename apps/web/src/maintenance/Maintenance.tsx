import { ArrowRight, RefreshCw, ShieldCheck, TriangleAlert } from 'lucide-react';
import type { InspectionResult, MaintenanceRun, MaintenanceStatus } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';
import { Size } from '@/sources/Attachments';
import type { useMaintenance } from './useMaintenance';

function Timestamp({ value }: { value: number }) {
  const { language } = useLanguage();
  const date = new Date(value);
  return <time dateTime={date.toISOString()}>{date.toLocaleString(language === 'zh' ? 'zh-CN' : 'en', {
    dateStyle: 'medium', timeStyle: 'medium',
  })}</time>;
}

function Evidence({ result }: { result: InspectionResult }) {
  const { language, t } = useLanguage();
  return <p className="text-xs leading-5 text-muted">
    {t('maintenance.scope', { schema: result.schema, files: result.files.toLocaleString(language) })}{' · '}
    <Size bytes={result.bytes} />
  </p>;
}

function Schedule({ name, run, inspection }: {
  name: 'backup' | 'check'; run: MaintenanceRun; inspection?: InspectionResult | null;
}) {
  const { t } = useLanguage();
  return <section className="min-w-0 space-y-2 border-t border-line pt-4">
    <h2 className="font-semibold text-ink">{t('maintenance.' + name)}</h2>
    {!run.intervalHours ? <>
      <p className="text-muted">{t('maintenance.' + name + 'Off')}</p>
      {run.error && <p role="alert" className="text-warning">{t('maintenance.pausedError')}{' '}
        {t('maintenance.issue.' + run.error)}</p>}
    </> : <>
      <p className="text-muted">{t('maintenance.' + name + 'Scope')}</p>
      {run.error && <p role="alert" className="text-warning">{t('maintenance.issue.' + run.error)}</p>}
      <dl className="space-y-1 tabular-nums">
        <div className="flex flex-wrap justify-between gap-x-3">
          <dt>{t('maintenance.interval')}</dt><dd>{run.intervalHours}</dd>
        </div>
        {(['lastAttempt', 'lastSuccess', 'nextAt'] as const).map(key => {
          const date = key === 'nextAt' && run.lastAttempt !== null && run.nextAt !== null && run.nextAt <= run.lastAttempt
            ? null : run[key];
          return <div key={key} className="flex flex-wrap justify-between gap-x-3">
            <dt>{t('maintenance.' + key)}</dt>
            <dd>{date !== null ? <Timestamp value={date} /> : t(key === 'nextAt' ? 'maintenance.pending' : 'maintenance.none')}</dd>
          </div>;
        })}
      </dl>
      {inspection && <Evidence result={inspection} />}
    </>}
  </section>;
}

function Recovery({ latest }: Pick<MaintenanceStatus, 'latest'>) {
  const { t } = useLanguage();
  return <section className="mt-6 space-y-2 rounded-xl bg-sidebar p-5">
    <h2 className="flex items-center gap-2 font-semibold text-ink">
      {latest && <ShieldCheck size={18} className="shrink-0 text-accent" />}{t('maintenance.point')}
    </h2>
    {latest ? <>
      <p className="text-xl font-semibold tabular-nums text-ink"><Timestamp value={latest.createdAt} /></p>
      <p className="text-muted">{t('maintenance.pointHint')}</p>
      <dl className="space-y-1">
        <div className="flex flex-wrap gap-x-4"><dt>{t('maintenance.name')}</dt>
          <dd className="font-mono wrap-anywhere text-ink">{latest.name}</dd></div>
        <div className="flex flex-wrap gap-x-4"><dt>{t('maintenance.verified')}</dt>
          <dd><Timestamp value={latest.verifiedAt} /></dd></div>
      </dl>
      <Evidence result={latest} />
    </> : <p className="text-muted">{t('maintenance.noBackup')}</p>}
  </section>;
}

function Retention({ retention }: Pick<MaintenanceStatus, 'retention'>) {
  const { t } = useLanguage();
  return <section className="mt-7 space-y-2 border-t border-line pt-4">
    <h2 className="font-semibold text-ink">{t('maintenance.retention')}</h2>
    <p>{t(retention.prune ? 'maintenance.prune' : 'maintenance.preview', { keep: retention.keep })}</p>
    <p>{t('maintenance.counts', { managed: retention.count, excess: retention.excess })}</p>
    {retention.invalid > 0 && <p role="alert" className="text-warning">
      {t('maintenance.invalid', { invalid: retention.invalid })}
    </p>}
    <p className="text-xs text-muted">{t('maintenance.manual')}</p>
  </section>;
}

function Disks({ disk, backup }: Pick<MaintenanceStatus, 'disk' | 'backup'>) {
  const { t } = useLanguage();
  return <section className="mt-7 border-t border-line pt-4">
    <h2 className="font-semibold text-ink">{t('maintenance.space')}</h2>
    <p className="mt-1 text-muted">{t('maintenance.threshold')} <Size bytes={disk.minimum} /></p>
    <dl className="mt-3 divide-y divide-line">
      {(['data', 'backup'] as const).map(place => {
        if (place === 'backup' && !backup.intervalHours && !disk.backup) return null;
        const volume = disk[place];
        return <div key={place} className="flex flex-wrap justify-between gap-x-4 gap-y-1 py-2">
          <dt className="font-medium text-ink">{t('maintenance.' + place + 'Disk')}</dt>
          <dd className="flex flex-wrap gap-x-4 tabular-nums">
            {volume ? <>
              <span>{t('maintenance.available')} <Size bytes={volume.available} /></span>
              <span className="text-muted">{t('maintenance.total')} <Size bytes={volume.total} /></span>
            </> : t('maintenance.diskUnknown')}
          </dd>
          {volume?.low && <dd className="w-full text-warning">{t('maintenance.low')}</dd>}
        </div>;
      })}
    </dl>
    <a className="mt-3 inline-flex items-center gap-1.5 text-accent hover:underline" href="#storage">
      {t('maintenance.inventory')}<ArrowRight size={15} />
    </a>
  </section>;
}

export function Maintenance({ status, busy, failed, refresh }: ReturnType<typeof useMaintenance>) {
  const { t } = useLanguage();
  const loading = busy || (!status && !failed);
  return <div className="text-sm leading-6">
    <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-3xl font-bold tracking-tight text-ink">{t('maintenance.title')}</h1>
      <button type="button" disabled={loading} className="flex items-center gap-2 py-2 text-accent hover:underline disabled:opacity-50"
        onClick={refresh}><RefreshCw size={15} className={loading ? 'motion-safe:animate-spin' : ''} />{t('maintenance.refresh')}</button>
    </div>
    {failed && <p role="alert" className="mb-4 text-warning">{t('maintenance.unavailable')}</p>}
    {!status ? loading && <p role="status">{t('pages.loading')}</p> : <>
      {status.state === 'disabled' ? <p className="mt-6 rounded-xl bg-sidebar p-5">{t('maintenance.disabled')}</p> : <>
        <p className="text-muted">{t('maintenance.intro')}</p>
        {status.state === 'running' && <p role="status" className="mt-3 text-accent">
          {t('maintenance.task.' + (status.task ?? 'running'))}
        </p>}
        {status.state === 'failed' && <p role="alert" className="mt-3 flex items-center gap-2 font-medium text-warning">
          <TriangleAlert size={17} className="shrink-0" />{t('maintenance.failed')}
        </p>}
        {status.backup.intervalHours > 0 && <Recovery latest={status.latest} />}
        <div className="mt-7 grid gap-7 md:grid-cols-2">
          <Schedule name="backup" run={status.backup} />
          <Schedule name="check" run={status.check} inspection={status.inspection} />
        </div>
        {status.backup.intervalHours > 0 && <Retention retention={status.retention} />}
      </>}
      {(status.disk.data || status.state !== 'disabled') && <Disks disk={status.disk} backup={status.backup} />}
      <p className="mt-7 border-t border-line pt-4 text-xs leading-5 text-muted">{t('maintenance.export')}</p>
    </>}
  </div>;
}
