import { useEffect, useMemo, useState } from 'react';
import type { MaintenanceStatus } from '@prism/contracts';

type Fields = Record<string, unknown>;
const fields = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value);
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const time = (value: unknown) => typeof value === 'number' && count(value) && Number.isFinite(new Date(value).getTime());

function validRun(run: unknown) {
  return fields(run) && count(run.intervalHours) &&
    [run.lastAttempt, run.lastSuccess, run.nextAt].every(value => value === null || time(value)) &&
    (run.error === null || (typeof run.error === 'string' && [
      'database', 'index', 'attachments', 'backup', 'space', 'rehearsal', 'catalog', 'retention', 'interrupted', 'worker',
    ].includes(run.error)));
}

function validInspection(item: unknown) {
  return fields(item) && count(item.schema) && count(item.files) && count(item.bytes);
}

// Only the issued backup name is displayable. Never surface an arbitrary diagnostic or a path.
function valid(data: unknown): data is MaintenanceStatus {
  if (!fields(data)) return false;
  const { state, task, check, backup, inspection, latest, disk, retention } = data;
  return typeof state === 'string' && ['disabled', 'running', 'idle', 'failed'].includes(state)
    && (task === null || (typeof task === 'string' && ['backup', 'check', 'rehearsal', 'retention'].includes(task)))
    && validRun(check) && validRun(backup)
    && (inspection === null || validInspection(inspection))
    && (latest === null || (fields(latest) && validInspection(latest) && typeof latest.name === 'string'
      && /^prism-\d+-[a-zA-Z0-9]{6}$/.test(latest.name) && time(latest.createdAt) && time(latest.verifiedAt)))
    && fields(disk) && count(disk.minimum) && [disk.data, disk.backup].every(item => item === null ||
      (fields(item) && count(item.available) && count(item.total) && typeof item.low === 'boolean'))
    && fields(retention) && typeof retention.prune === 'boolean'
    && [retention.keep, retention.count, retention.excess, retention.invalid].every(count);
}

export function useMaintenance(active: boolean, paused: boolean, expired: () => void) {
  const [attempt, setAttempt] = useState(0);
  // Sidebar warnings can outlive a navigation, but opening or refreshing the
  // detailed view needs a new response before showing a recovery point.
  const scope = useMemo(() => ({ active, paused, attempt }), [active, paused, attempt]);
  const [result, setResult] = useState<{ scope: typeof scope; data: MaintenanceStatus | null }>();

  useEffect(() => {
    if (scope.paused) return;
    const controller = new AbortController();
    let timer: number | undefined;
    let pending = false;
    async function poll() {
      if (pending || document.hidden) return;
      pending = true;
      window.clearTimeout(timer);
      let delay = 30_000;
      try {
        const response = await fetch('/api/v1/maintenance', {
          cache: 'no-store', credentials: 'same-origin', redirect: 'error',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        });
        if (controller.signal.aborted) return;
        // Recheck the owner session. If it is still valid, keep polling.
        if (response.status === 401) expired();
        if (!response.ok) throw new Error();
        const data: unknown = await response.json();
        if (controller.signal.aborted) return;
        if (!valid(data)) throw new Error();
        setResult({ scope, data });
        if (data.state === 'disabled' && !data.disk.data) return;
        if (scope.active && data.state === 'running') delay = 3000;
      } catch {
        if (controller.signal.aborted) return;
        // A failed poll cannot confirm that the previous recovery point still exists.
        setResult({ scope, data: null });
      } finally {
        pending = false;
      }
      timer = window.setTimeout(poll, delay);
    }
    void poll();
    document.addEventListener('visibilitychange', poll);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [scope, expired]);

  const latest = result?.data;
  const warning = latest === null || Boolean(latest && (latest.state === 'failed' || latest.check.error || latest.backup.error
    || latest.disk.data?.low || latest.disk.backup?.low || latest.retention.invalid));
  const current = result?.scope === scope ? result.data : undefined;
  return { status: current ?? undefined, busy: current === undefined, failed: current === null, warning,
    refresh: () => setAttempt(n => n + 1) };
}
