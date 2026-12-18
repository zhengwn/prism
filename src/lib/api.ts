/**
 * Prism API client.
 *
 * Two transport layers:
 *   - HTTP: hits the Python sidecar at `SIDECAR_BASE` (loopback only).
 *   - Tauri invoke: for things the webview can't/shouldn't do via HTTP.
 *     The desktop shell provides the sidecar connection and keystore
 *     commands. Browser dev uses the configured HTTP endpoint.
 */

import { invoke } from "@tauri-apps/api/core";
import type {
  Answer,
  AgentAccess, AgentAction, AgentGrant, AgentMode, AgentRecord, AgentState, AgentChanges, AgentProposal,
  OutboundChoices,
  Question,
  SavedQuestion,
  Evidence,
  BackupInfo,
  EventFeed,
  EventEdit,
  Edition,
  ProcessingStatus,
  ProcessingControl,
  RetryTask,
  DistillProgress,
  ItemStatus,
  KnowledgeItem,
  KnowledgeUnit,
  Note,
  NoteDraft,
  UnitDraft,
  UnitReview,
  UnitLink,
  Relation,
  ProblemSummary,
  LlmConfig,
  LlmConfigUpdate,
  PrismHealth,
  ProviderSchema,
  SearchStatus,
  Source,
  SyncLogEntry,
  SyncResult,
  TagCount,
} from "@/types";

const SIDECAR_BASE = import.meta.env.VITE_PRISM_SIDECAR_URL ?? "http://127.0.0.1:8765";

class PrismAPIError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = "PrismAPIError";
  }
}

/**
 * Loopback API token (v0.5.x). The Tauri shell generates a per-app-run
 * token, injects it into the sidecar's env, and exposes it via the
 * `get_sidecar_url` command; the sidecar rejects requests without it so
 * arbitrary local processes can't drive the API. Fetched lazily once
 * and cached (the token is stable for the whole app run, across
 * sidecar restarts). Pure-Vite dev has no Tauri shell AND no token env
 * on the manually-started sidecar, so both sides degrade to "no auth"
 * together.
 */
type SidecarConnection = { url: string; token?: string; mcpCommand?: string; mcpDataDir?: string };
let sidecarConnection: Promise<SidecarConnection> | undefined;
function getSidecarConnection(): Promise<SidecarConnection> {
  if (!isTauri()) return Promise.resolve({ url: SIDECAR_BASE });
  if (!sidecarConnection) {
    sidecarConnection = invoke<SidecarConnection>("get_sidecar_url").catch((error) => {
      sidecarConnection = undefined;
      throw error;
    });
  }
  return sidecarConnection;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const { url, token } = await getSidecarConnection();
  const headers = new Headers(init?.headers);
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  if (token) headers.set("X-Prism-Token", token);
  const res = await fetch(`${url}${path}`, {
    ...init,
    redirect: "error",
    cache: "no-store",
    headers,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    throw new PrismAPIError(res.status, text || res.statusText);
  }
  return res.json() as Promise<T>;
}

/**
 * Detect whether we're running inside a Tauri webview. In pure Vite dev
 * (or a regular browser) the global is undefined and `invoke()` would
 * throw a noisy "window.__TAURI_INTERNALS__ is undefined" — guard the
 * keychain calls with this.
 */
export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export const api = {
  agentAccess: () => request<AgentAccess>("/api/agents"),
  issueAgent: (grant: { name: string; mode: AgentMode; canSuggest: boolean; projectId?: string; newProject?: string }) =>
    request<{ grant: AgentGrant; token: string }>("/api/agents", { method: "POST", body: JSON.stringify(grant) }),
  revokeAgent: (id: string) => request<{ ok: boolean }>(`/api/agents/${id}`, { method: "DELETE" }),
  agentRecords: (state: AgentState, q: string, offset: number) =>
    request<AgentRecord[]>(`/api/agent-records?state=${state}&q=${encodeURIComponent(q)}&offset=${offset}&limit=30`),
  reviewAgent: (id: string, action: AgentAction, revision: number) =>
    request<AgentRecord>(`/api/agent-records/${id}/${action}?revision=${revision}`, { method: "POST" }),
  agentHistory: (id: string) =>
    request<{ history: AgentRecord[]; proposals: AgentProposal[] }>(`/api/agent-records/${id}/history`),
  editAgent: (id: string, revision: number, changes: AgentChanges) =>
    request<AgentRecord>(`/api/agent-records/${id}`, {
      method: "PUT", body: JSON.stringify({ revision, changes }),
    }),
  decideProposal: (id: string, action: "accept" | "reject") =>
    request<AgentProposal>(`/api/agent-proposals/${id}/${action}`, { method: "POST" }),

  listNotes: (q: string, offset: number, limit: number) =>
    request<Note[]>(`/api/notes?q=${encodeURIComponent(q)}&offset=${offset}&limit=${limit}`),
  noteHistory: (id: string) => request<Note[]>(`/api/notes/${id}/history`),
  saveNote: (draft: NoteDraft, note?: Note) =>
    request<Note>(note ? `/api/notes/${note.id}` : "/api/notes", {
      method: note ? "PUT" : "POST",
      body: JSON.stringify({ ...draft, revision: note?.revision }),
    }),
  restoreNote: (note: Note, target: number) =>
    request<Note>(`/api/notes/${note.id}/restore/${target}?revision=${note.revision}`, { method: "POST" }),

  // ----- Health -----
  health: async () => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 4000);
    try {
      const health = await request<PrismHealth>("/health", { signal: controller.signal, cache: "no-store" });
      if (!health.ok || typeof health.itemsCount !== "number") throw new Error("Prism is not ready");
      return health;
    } finally {
      window.clearTimeout(timer);
    }
  },
  sidecarEndpoint: async () => (await getSidecarConnection()).url,
  devProjectServer: async () => {
    const { mcpDataDir } = await getSidecarConnection();
    return { command: "prism-mcp", args: mcpDataDir ? ["--data-dir", mcpDataDir] : [] };
  },
  mcpConfig: async () => {
    const { mcpCommand, mcpDataDir } = await getSidecarConnection();
    if (!mcpCommand) return null;
    const args = mcpDataDir ? ["mcp", "--data-dir", mcpDataDir] : ["mcp"];
    return JSON.stringify({ mcpServers: { prism: { command: mcpCommand, args } } }, null, 2);
  },

  // ----- Sources -----
  listSources: () => request<Source[]>("/api/sources"),
  getSource: (id: string) => request<Source>(`/api/sources/${id}`),
  /**
   * Create a source. The body keys must match the sidecar's
   * `SourceCreate` model (camelCase aliases): `name`, `kind`, `url`,
   * `enabled`, `configJson`. Anything else is silently ignored by
   * Pydantic — which is exactly how the old top-level `bvid` field
   * got dropped and Bilibili sources ended up with an empty
   * `config_json` (and synced nothing). For `kind: "bilibili"` the
   * caller MUST put `{ bvid }` or `{ mid }` into `configJson`; the
   * `BilibiliFetcher` dispatches on that bag alone.
   */
  createSource: (
    data: Omit<Source, "id" | "itemCount" | "lastSyncedAt" | "lastError">,
  ) =>
    request<Source>("/api/sources", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  patchSource: (
    id: string,
    data: Partial<Pick<Source, "name" | "url" | "enabled" | "configJson">>,
  ) =>
    request<Source>(`/api/sources/${id}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  deleteSource: (id: string) =>
    request<{ ok: true }>(`/api/sources/${id}`, { method: "DELETE" }),

  // ----- Items -----
  /**
   * GET /api/items — server-side filtering. The query string keys MUST
   * match the FastAPI parameter names exactly (`source_id`, `status`,
   * `q`, `limit`, `offset`) — FastAPI does not camelCase-alias query
   * params. The inbox and knowledge base pass a page size and offset
   * to load additional results.
   */
  listItems: (params?: {
    sourceId?: string;
    status?: string;
    q?: string;
    tag?: string;
    limit?: number;
    offset?: number;
  }) => {
    const search = new URLSearchParams();
    if (params?.sourceId) search.set("source_id", params.sourceId);
    if (params?.status && params.status !== "all") search.set("status", params.status);
    if (params?.q) search.set("q", params.q);
    if (params?.tag) search.set("tag", params.tag);
    search.set("limit", String(params?.limit ?? 200));
    if (params?.offset) search.set("offset", String(params.offset));
    const qs = search.toString();
    return request<KnowledgeItem[]>(`/api/items${qs ? `?${qs}` : ""}`);
  },
  unitReview: (unit: KnowledgeUnit) =>
    request<UnitReview>(`/api/units/${unit.id}/review?revision=${unit.revision}`),
  linkUnits: (base: KnowledgeUnit, peer: KnowledgeUnit, relation: Relation) =>
    request<UnitLink>(`/api/units/${base.id}/links`, { method: "POST", body: JSON.stringify({
      peer: peer.id, baseRevision: base.revision, peerRevision: peer.revision, relation,
    }) }),
  unlinkUnit: (unit: KnowledgeUnit, link: UnitLink) =>
    request<{ ok: boolean }>(`/api/units/${unit.id}/links/${link.id}`, { method: "DELETE" }),
  restoreUnit: (unit: KnowledgeUnit, revision: number) =>
    request<KnowledgeUnit>(`/api/units/${unit.id}/restore/${revision}?revision=${unit.revision}`, { method: "POST" }),
  unitProblems: () => request<ProblemSummary[]>("/api/units/problems"),
  listUnits: (q: string, kind: string, state: string, offset: number, problem: string, limit = 40) => {
    const params = new URLSearchParams({ q, limit: String(limit), offset: String(offset) });
    if (problem) params.set("problem", problem);
    if (kind) params.set("kind", kind);
    if (state) params.set("state", state);
    return request<KnowledgeUnit[]>(`/api/units?${params}`);
  },
  saveUnit: (draft: UnitDraft, existing?: KnowledgeUnit) =>
    request<KnowledgeUnit>(existing ? `/api/units/${encodeURIComponent(existing.id)}` : "/api/units", {
      method: existing ? "PUT" : "POST",
      body: JSON.stringify(existing ? { ...draft, revision: existing.revision } : draft),
    }),
  deleteUnit: (unit: KnowledgeUnit) =>
    request<{ ok: boolean }>(`/api/units/${encodeURIComponent(unit.id)}?revision=${unit.revision}`, { method: "DELETE" }),

  getItem: (id: string) => request<KnowledgeItem>(`/api/items/${id}`),
  /**
   * PATCH /api/items/{id} — set the read/starred/archived status.
   * This is the write path behind the inbox status filters.
   */
  updateItemStatus: (id: string, status: ItemStatus) =>
    request<KnowledgeItem>(`/api/items/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ status }),
    }),

  // ----- User tags (v0.5) -----
  /** GET /api/tags — every user tag with its item count. */
  listTags: () => request<TagCount[]>("/api/tags"),
  /** POST /api/items/{id}/tags — attach a user tag (idempotent). */
  addItemTag: (id: string, tag: string) =>
    request<KnowledgeItem>(`/api/items/${id}/tags`, {
      method: "POST",
      body: JSON.stringify({ tag }),
    }),
  /** DELETE /api/items/{id}/tags/{tag} — remove a user tag (idempotent). */
  removeItemTag: (id: string, tag: string) =>
    request<KnowledgeItem>(
      `/api/items/${id}/tags?${new URLSearchParams({ tag })}`,
      { method: "DELETE" },
    ),

  // ----- Semantic search (v0.5) -----
  /** GET /api/search/status — availability + indexed/pending counts. */
  searchStatus: () => request<SearchStatus>("/api/search/status"),
  /** POST /api/search/reindex — embed distilled items missing a vector. */
  reindexSemantic: (batchLimit?: number) =>
    request<{ available: boolean; queued: number; indexed: number; failed: number; remaining: number }>(
      `/api/search/reindex${batchLimit ? `?batch_limit=${batchLimit}` : ""}`,
      { method: "POST" },
    ),
  /**
   * GET /api/search/semantic — nearest items to `q` by embedding. Returns
   * an empty list when semantic search is unavailable (the caller should
   * fall back to the FTS `listItems`).
   *
   * The filter set (source / status / tag) MUST match `listItems` — the
   * backend applies all three in both paths, so a filter left out here
   * silently widens the result set instead of narrowing it.
   */
  semanticSearch: (params: {
    q: string;
    limit?: number;
    offset?: number;
    sourceId?: string;
    status?: string;
    tag?: string;
  }) => {
    const search = new URLSearchParams();
    search.set("q", params.q);
    search.set("limit", String(params.limit ?? 200));
    if (params.offset) search.set("offset", String(params.offset));
    if (params.sourceId) search.set("source_id", params.sourceId);
    if (params.status && params.status !== "all") search.set("status", params.status);
    if (params.tag) search.set("tag", params.tag);
    return request<KnowledgeItem[]>(`/api/search/semantic?${search.toString()}`);
  },

  // ----- Sync -----
  /**
   * POST /api/sync starts a background job. Poll it by job id for the
   * final status and counters.
   */
  syncAll: () => request<SyncResult>("/api/sync", { method: "POST" }),
  /** POST /api/sync/{sourceId} — sync a single source. */
  syncOne: (sourceId: string) =>
    request<SyncResult>(`/api/sync/${sourceId}`, { method: "POST" }),
  /** GET /api/sync/{jobId} — poll status of a sync job. */
  getSyncStatus: (jobId: string) => request<SyncResult>(`/api/sync/${jobId}`),
  /**
   * POST /api/sync/{jobId}/cancel — ask the sidecar to stop a
   * running sync at the next source boundary. The endpoint is
   * best-effort: it sets a flag, the pipeline observes it
   * between sources and bails. The job status becomes "cancelled"
   * once the flag is picked up. Returns 404 if the job id
   * doesn't exist, 409 if the job has already finished.
   */
  cancelSync: (jobId: string) =>
    request<{ jobId: string; cancelled: boolean }>(
      `/api/sync/${jobId}/cancel`,
      { method: "POST" },
    ),
  /** GET /api/sync/history?limit=N — list recent per-source sync log rows. */
  getSyncHistory: (limit = 10, sourceId?: string, failuresOnly = false) => {
    const params = new URLSearchParams({ limit: String(limit) });
    if (sourceId) params.set("sourceId", sourceId);
    if (failuresOnly) params.set("failuresOnly", "true");
    return request<SyncLogEntry[]>(`/api/sync/history?${params}`);
  },
  /**
   * GET /api/sync/jobs?limit=N — recent sync RUNS (aggregated per job,
   * newest first). The notification hook polls this to detect a background
   * sync that brought in new items.
   */
  getSyncJobs: (limit?: number) =>
    request<SyncResult[]>(`/api/sync/jobs${limit ? `?limit=${limit}` : ""}`),

  ask: (question: Question) => request<Answer>("/api/qa", { method: "POST", body: JSON.stringify(question) }),
  timeline: (question: Question, offset: number) =>
    request<{ evidence: Evidence[]; hasMore: boolean }>(`/api/qa/timeline?offset=${offset}`,
      { method: "POST", body: JSON.stringify(question) }),
  exportAnswer: (answer: Answer) => request<{ path: string }>("/api/qa/export",
    { method: "POST", body: JSON.stringify(answer) }),
  savedQuestions: () => request<SavedQuestion[]>("/api/questions"),
  saveQuestion: (question: Question) => request<{ id: string }>("/api/questions",
    { method: "POST", body: JSON.stringify(question) }),
  revisit: (id: string) => request<Answer>(`/api/questions/${encodeURIComponent(id)}/ask`, { method: "POST" }),
  forgetQuestion: (id: string) => request<{ ok: boolean }>(`/api/questions/${encodeURIComponent(id)}`, { method: "DELETE" }),

  editions: () => request<Edition[]>("/api/briefs"),
  generateBrief: (day: string) => request<EventFeed>(`/api/briefs/${day}`, { method: "POST" }),
  eventFeed: (options: {
    day?: string; eventId?: string; includeMuted: boolean; q: string;
    interest: boolean; limit: number; offset: number;
  }) => {
    const { day, eventId, includeMuted, interest, q, limit, offset } = options;
    const params = new URLSearchParams({
      includeMuted: String(includeMuted), interest: String(interest), q,
      limit: String(limit), offset: String(offset),
    });
    if (eventId) params.set("eventId", eventId);
    return request<EventFeed>(`${day ? `/api/briefs/${day}` : "/api/events"}?${params}`);
  },
  editEvent: (edit: EventEdit) => request<{ eventId: string }>("/api/events/edit", {
    method: "POST", body: JSON.stringify(edit),
  }),
  followTopic: (topic: string, following: boolean) =>
    request<{ ok: boolean }>("/api/events/topics", {
      method: "POST", body: JSON.stringify({ topic, following }),
    }),

  privacy: () => request<OutboundChoices>("/api/settings/privacy"),
  setPrivacy: (choices: OutboundChoices) => request<OutboundChoices>("/api/settings/privacy", {
    method: "PUT", body: JSON.stringify(choices),
  }),
  retryTasks: (limit: number, offset: number) =>
    request<RetryTask[]>(`/api/processing/tasks?limit=${limit}&offset=${offset}`),
  processing: () => request<ProcessingStatus>("/api/processing"),
  controlProcessing: (cmd: ProcessingControl) =>
    request<ProcessingStatus>("/api/processing", { method: "POST", body: JSON.stringify(cmd) }),
  createBackup: () => request<BackupInfo>("/api/backups", { method: "POST" }),
  restoreBackup: (file: File, checksum?: string) =>
    request<BackupInfo>(`/api/backups/restore${checksum ? `?confirm=${encodeURIComponent(checksum)}` : ""}`,
      { method: "POST", body: file }),

  // ----- Distill -----
  /**
   * GET /api/distill/pending-count — how many items are waiting to be
   * distilled. Used by the Settings "重蒸馏所有 pending" button to show
   * the user how much work is queued.
   */
  getPendingDistillCount: () =>
    request<{ pending: number }>("/api/distill/pending-count"),
  /**
   * POST /api/distill/redistill — start a BACKGROUND re-distill of every
   * item with `distilled_at IS NULL`. Use cases:
   *   - user just configured a provider for the first time
   *   - user's key expired / ran out and they want a clean re-run
   * v0.5.x: returns immediately with `background: true` and
   * `startedPending` set (a big batch is hours of serial LLM calls — no
   * HTTP request should sit on that). Live counters and the final
   * outcome (including a mid-run key-invalid, via `lastError`) come
   * through the distill progress stream / GET /api/distill/status.
   */
  redistill: () =>
    request<{
      startedPending: number;
      startedAt: string;
      distilled: number;
      failed: number;
      keyInvalid: boolean;
      error?: string;
      sampleFailures: string[];
      background: boolean;
    }>("/api/distill/redistill", { method: "POST" }),
  /**
   * GET /api/distill/status — one-shot snapshot of the current distill
   * run. Same shape as the SSE stream's per-event payload, so the
   * frontend can use a single `DistillProgress` type for both the
   * initial poll and the live updates. When no run is in flight the
   * response is `{isRunning: false, ...}` — an "idle" state the UI
   * can render as a hidden progress bar.
   */
  getDistillStatus: () => request<DistillProgress>("/api/distill/status"),

  // ----- LLM provider settings (v0.2a) -----
  /**
   * The desktop provider picker uses the shell's schema so it works
   * while the sidecar is stopped or restarting.
   */
  listProviders: () => isTauri()
    ? invoke<ProviderSchema[]>("get_provider_schema")
    : request<ProviderSchema[]>("/api/settings/providers"),
  /**
   * GET /api/settings/llm — current active provider and whether an API
   * key is configured. The key itself is NEVER returned. In the Tauri
   * build this hits the `get_llm_config` command which reads the
   * keystore; in pure Vite dev it falls back to the sidecar HTTP
   * endpoint.
   */
  getLlmConfig: async (): Promise<LlmConfig> => {
    if (isTauri()) return invoke<LlmConfig>("get_llm_config");
    return request<LlmConfig>("/api/settings/llm");
  },
  /**
   * Manually restart the Python sidecar (Tauri only).
   *
   * The Tauri command resolves after the replacement process spawns.
   * Browser dev runs the sidecar as a separate process.
   */
  restartSidecar: async (): Promise<void> => {
    if (isTauri()) {
      await invoke("restart_sidecar");
      return;
    }
    console.warn(
      "[prism] restartSidecar is a no-op in browser dev; the sidecar is " +
      "managed externally (npm run sidecar:dev).",
    );
  },
  /**
   * Save the active LLM configuration.
   *
   * Two paths:
   *   - Tauri: invokes `set_llm_config` which writes the key into the
   *     local keystore and asks Tauri to restart the sidecar (so the new
   *     env vars take effect). This is the only path that persists the
   *     API key.
   *   - Vite dev: POST to the sidecar HTTP endpoint. The sidecar updates
   *     its in-memory active provider; the key is NOT persisted
   *     anywhere (the keystore isn't accessible from the browser
   *     outside of Tauri). Good enough for UI iteration.
   */
  setLlmConfig: (update: LlmConfigUpdate): Promise<LlmConfig> => {
    if (isTauri()) {
      return invoke<LlmConfig>("set_llm_config", { config: update });
    }
    // Vite dev fallback. The sidecar HTTP endpoint rejects any body
    // containing `apiKey` with a 400 ("keys never transit HTTP") — the
    // old code forwarded the field anyway, so saving a key in pure-Vite
    // dev always produced the red error toast (ROADMAP: "Vite 调试下
    // setApiKey 抛错"). Strip it and warn instead: provider/model
    // changes still apply; key persistence genuinely needs Tauri.
    const { apiKey, ...rest } = update;
    if (apiKey) {
      console.warn(
        "[prism] API key can only be saved from the Tauri app (local keystore); " +
        "ignoring the key in browser dev. Provider/model changes still apply.",
      );
    }
    return request<LlmConfig>("/api/settings/llm", {
      method: "POST",
      body: JSON.stringify(rest),
    });
  },

  // ----- Distill progress (SSE) ----------------------------------------
  /**
   * Subscribe to the distill progress stream. The browser's
   * `EventSource` auto-reconnects on transient errors; we just need
   * to forward each `data:` payload to the supplied callback.
   *
   * Returns a cleanup function that closes the underlying
   * connection. Use this in a `useEffect`'s teardown so the stream
   * is closed when the consuming component unmounts.
   *
   * The stream is sidecar-only — when we're running inside the
   * Tauri webview and the sidecar isn't up yet (e.g. first launch)
   * the EventSource will fail to connect; we swallow that and let
   * the caller decide whether to surface a fallback message.
   */
  subscribeDistillProgress(
    onProgress: (snap: DistillProgress) => void,
  ): () => void {
    // EventSource cannot set custom headers, so the loopback token
    // rides in the query string (the sidecar's auth middleware accepts
    // either). Token fetch is async — the stream opens right after it
    // resolves; `closed` covers an unmount racing that resolution.
    let es: EventSource | null = null;
    let closed = false;
    void getSidecarConnection().then(({ url, token }) => {
      if (closed) return;
      const qs = token ? `?token=${encodeURIComponent(token)}` : "";
      es = new EventSource(`${url}/api/distill/status/stream${qs}`);
      es.onmessage = (ev) => {
        try {
          const snap = JSON.parse(ev.data) as DistillProgress;
          onProgress(snap);
        } catch (err) {
          console.error("[prism] malformed distill progress event:", err, ev.data);
        }
      };
      es.onerror = () => {
        // EventSource auto-reconnects. We don't need to do anything
        // here; the next `onmessage` will resume. Logging once is
        // enough to make a stuck stream debuggable.
        console.warn("[prism] distill progress stream error; EventSource will retry");
      };
    }).catch((error) => {
      if (!closed) console.error("[prism] could not open distill progress stream:", error);
    });
    return () => {
      closed = true;
      es?.close();
    };
  },
};

export { PrismAPIError, SIDECAR_BASE };
