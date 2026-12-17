import { create } from "zustand";
import type { SyncResult } from "@/types";

type Toast = { kind: "success" | "info" | "error" | "warning"; text: string };

interface Activity {
  recent: SyncResult[];
  toast: Toast | null;
  publish: (job: SyncResult) => void;
  notify: (toast: Toast | null) => void;
}

export const useActivity = create<Activity>((set) => ({
  recent: [],
  toast: null,
  publish: (job) => set(({ recent }) => ({
    recent: [job, ...recent.filter((r) => r.jobId !== job.jobId)].slice(0, 20),
  })),
  notify: (toast) => set({ toast }),
}));

export function isPartial(job: SyncResult) {
  return job.itemsNew > 0 || (!!job.failedSources && job.sourcesDone > job.failedSources);
}
