export type InspectionResult = { schema: number; files: number; bytes: number };
export type AutomaticBackup = InspectionResult & {
  name: string;
  createdAt: number;
  verifiedAt: number;
};
export type MaintenanceIssue = 'database' | 'index' | 'attachments' | 'backup' | 'space'
  | 'rehearsal' | 'catalog' | 'retention' | 'interrupted' | 'worker';
export type MaintenanceRun = {
  intervalHours: number;
  lastAttempt: number | null;
  lastSuccess: number | null;
  nextAt: number | null;
  error: MaintenanceIssue | null;
};
export type DiskSpace = { available: number; total: number; low: boolean };
export type MaintenanceStatus = {
  state: 'disabled' | 'idle' | 'running' | 'failed';
  task: 'check' | 'backup' | 'rehearsal' | 'retention' | null;
  check: MaintenanceRun;
  backup: MaintenanceRun;
  inspection: InspectionResult | null;
  latest: AutomaticBackup | null;
  retention: { keep: number; prune: boolean; count: number; excess: number; invalid: number };
  disk: { minimum: number; data: DiskSpace | null; backup: DiskSpace | null };
};
