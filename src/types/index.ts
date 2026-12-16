/**
 * Prism data types — shared between frontend and Python sidecar.
 * Keep these in sync with `python/prism_sidecar/models.py`.
 */

export type SourceKind = "rss" | "youtube" | "podcast" | "blog" | "x" | "pdf" | "file" | "bilibili" | "arxiv";

export interface Source {
  id: string;
  name: string;
  kind: SourceKind;
  url: string;
  enabled: boolean;
  lastSyncedAt?: string;
  lastError?: string | null;
  itemCount: number;
  /**
   * Per-source config bag, mirrored from the sidecar's
   * `Source.config_json`. For `kind: "bilibili"` this is where the
   * `bvid` (single video) or `mid` (UP 主 submissions) lives — the
   * BilibiliFetcher reads ONLY this bag to decide what to fetch, so
   * the create-source dialog must populate it. (The old top-level
   * `bvid` field was never accepted nor returned by the sidecar;
   * sources created with it silently synced nothing.)
   */
  configJson?: Record<string, unknown>;
}

export type ItemStatus = "unread" | "read" | "archived" | "starred";

export interface ArticleReview {
  labels: string[];
  excerpt: string | null;
  thin: boolean;
  skipped: boolean;
  reason: "empty" | "headline" | "promotion" | null;
}

export interface KnowledgeItem {
  review?: ArticleReview | null;
  content?: string | null;
  id: string;
  sourceId: string;
  sourceName: string;
  url: string;
  // Bilingual fields — v0.2a. The `_en` field is the original; the `_zh`
  // field is filled in by the distiller (DeepSeek in v0.2a). Pre-distilled
  // items only have the `_en` field populated; the back-compat `title` /
  // `summary` / `keyPoints` / `tags` below always carry a displayable value
  // (zh if available, otherwise en).
  titleEn: string;
  titleZh?: string;
  summaryEn?: string;
  summaryZh?: string;
  keyPointsZh?: string[];
  tagsZh?: string[];
  // Back-compat display fields — backend returns titleZh ?? titleEn (and
  // summaryZh ?? summaryEn, keyPointsZh ?? [], tagsZh ?? []) for these so
  // older clients still render correctly. New code should prefer the
  // explicit `_en` / `_zh` fields and pick the active locale.
  title: string;
  summary?: string;
  keyPoints?: string[];
  tags?: string[];
  /**
   * v0.5: user-applied tags (manual curation), distinct from the
   * distiller's auto `tagsZh` above. Editable from the DetailPanel;
   * the inbox can filter by one of these.
   */
  userTags?: string[];
  // Status / meta
  author?: string;
  publishedAt: string;
  fetchedAt: string;
  /**
   * ISO timestamp of when the distiller finished, or undefined if the
   * item is still raw. UI can use this to show a "待提炼" badge.
   */
  distilledAt?: string;
  status: ItemStatus;
  durationSec?: number;
  contentType: "video" | "audio" | "article" | "paper" | "post";
  /**
   * Fetcher-specific metadata, mirrored from the sidecar's
   * `metadata_json`. Bilibili items carry `bvid` here (the
   * DetailPanel uses it to embed the official player iframe);
   * RSS items carry `feed_kind`, etc.
   */
  metadataJson?: Record<string, unknown>;
}

/** GET /api/tags — a user tag and how many items carry it. */
export interface TagCount {
  tag: string;
  count: number;
}

/**
 * GET /api/search/status — whether semantic search is usable and how much
 * is indexed. `available` is the AND of a MiniMax key being configured
 * (`embeddingsConfigured`) and the sqlite-vec extension having loaded
 * (`vecAvailable`). `pending` is distilled items not yet embedded.
 */
export interface SearchStatus {
  available: boolean;
  embeddingsConfigured: boolean;
  vecAvailable: boolean;
  indexed: number;
  pending: number;
}

export interface PrismHealth {
  ok: boolean;
  version: string;
  sourcesCount: number;
  itemsCount: number;
  distillerConfigured: boolean;
  dbPath: string;
  uptimeSec: number;
}

interface SyncCounts {
  itemsNew: number;
  itemsDistilled: number;
  // Optional when connected to an older sidecar.
  failedFetch?: number;
  failedInsert?: number;
  failedDistill?: number;
}

/**
 * Result of POST /api/sync. v0.2b returns immediately with
 * `status="running"` and the pipeline runs in the background —
 * the inbox polls GET /api/sync/{jobId} until `status` flips to
 * one of the terminal values (done / error / cancelled). The
 * shape matches the sidecar's `SyncResult` Pydantic model and
 * is also used as the type for the polled intermediate states.
 */
export interface SyncResult extends SyncCounts {
  jobId: string;
  sourceId?: string;
  startedAt: string;
  finishedAt?: string | null;
  status: SyncJobStatus;
  sourcesTotal: number;
  sourcesDone: number;
  failedSources?: number;
  error?: string | null;
}

/**
 * Status of an in-flight (or completed) sync job. v0.2b added
 * "cancelled" so the UI can distinguish a user-initiated stop
 * from a pipeline error.
 */
export type SyncJobStatus = "pending" | "running" | "done" | "error" | "cancelled";

/**
 * One entry from GET /api/sync/history. v0.2b: shape mirrors the
 * sidecar's `SyncLogEntry` model (one row per source, NOT per
 * job). If we ever need a true per-job history view we'll add a
 * separate endpoint rather than overloading this one.
 */
export interface SyncLogEntry extends SyncCounts {
  id: number;
  sourceId?: string;
  startedAt: string;
  finishedAt?: string | null;
  error?: string | null;
}

// ---------- v0.2a — LLM provider settings ----------

/**
 * The set of providers the sidecar supports. Adding a new provider requires
 * updating both the Python registry (`python/prism_sidecar/distillers/`) and
 * the i18n hint strings in `src/i18n/{en,zh}.json`.
 */
export type ProviderId = "deepseek" | "minimax";

/**
 * A single configurable field on a provider's settings form. The `name` is
 * the machine key (the API field the sidecar expects); the rest is i18n / UX.
 */
export interface ProviderField {
  name: "api_key" | "model" | "base_url";
  label: string;
  required: boolean;
  default?: string;
  placeholder?: string;
}

/**
 * Schema describing one LLM provider, returned by GET /api/settings/providers
 * and the `get_provider_schema` Tauri command. The UI uses this to know which
 * fields to render and what placeholders / hints to show.
 */
export interface ProviderSchema {
  id: ProviderId;
  label: string;
  hint: string;
  requiresKey: boolean;
  defaultModel: string;
  fields: ProviderField[];
}

/**
 * The currently active LLM configuration. Returned by GET /api/settings/llm
 * and `get_llm_config`. The API key is NEVER returned — the UI only knows
 * `configured: boolean` plus the trailing 4 chars (`keyLast4`) and the
 * total length (`keyLength`) so the Settings page can render a
 * length-matched password mask inside the password input. Storing /
 * clearing the key goes through the Tauri keystore.
 */
export interface LlmConfig {
  provider: ProviderId;
  configured: boolean;
  keyLast4?: string;
  keyLength?: number;
  model?: string;
  baseUrl?: string;
}

/**
 * Live progress snapshot for the distill pipeline. Returned by
 * `GET /api/distill/status` and emitted as `data:` events on
 * `GET /api/distill/status/stream` (Server-Sent Events).
 *
 * Shape notes:
 * - `isRunning` is the master switch — when `false`, the UI hides
 *   the progress bar and stops animating.
 * - `pending` is the best-effort count set by the run-start
 *   (known for redistill; 0 for sync, where the exact count isn't
 *   known until each source is fetched). The UI should treat
 *   `pending === 0` as "indeterminate" and show a spinner without
 *   a percentage.
 * - `distilled` + `failed` are running counters — they only ever
 *   go up during a run.
 * - `currentTitle` / `currentSource` describe the item currently
 *   being distilled, so the UI can show "正在蒸馏: <title>"
 *   instead of an anonymous counter.
 * - `lastError` carries a short error tag (e.g. "key_invalid")
 *   when the run ended unsuccessfully. The UI uses it to show a
 *   useful toast.
 */
export interface DistillProgress {
  isRunning: boolean;
  pending: number;
  distilled: number;
  failed: number;
  currentTitle?: string | null;
  currentSource?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  lastEventAt?: number;
  lastError?: string | null;
}

/**
 * Payload for `setLlmConfig` — what the Settings UI sends to save a new
 * provider. All fields except `provider` are optional because the user may
 * only be flipping the dropdown (in which case the existing key / model /
 * base_url stay intact).
 */
export interface LlmConfigUpdate {
  provider: ProviderId;
  apiKey?: string;
  model?: string;
  baseUrl?: string;
}

export interface ProcessingCounts {
  queued: number;
  running: number;
  done: number;
  failed: number;
  cancelled: number;
}

export interface ProcessingStatus {
  distill: ProcessingCounts;
  embed: ProcessingCounts;
  pausedSources: string[];
  dailyLimit: number;
  used: number;
  configured: boolean;
  vectorsAvailable: boolean;
  keyInvalid: boolean;
}

export interface RetryTask {
  itemId: string;
  stage: "distill" | "embed";
  title: string;
  source: string;
  state: "failed" | "cancelled";
  attempts: number;
  error: string | null;
}

export type ProcessingControl =
  | { action: "retryTask"; itemId: string; stage: RetryTask["stage"] }
  | { action: "cancel" | "retry" }
  | { action: "pause" | "resume"; sourceId: string }
  | { action: "limit"; dailyLimit: number };

export interface BackupInfo {
  notes?: number;
  agentRecords?: number;
  units?: number;
  path: string | null;
  checksum: string;
  sources: number;
  items: number;
  tags: number;
}

export interface EventArticle {
  itemId: string;
  sourceId: string;
  sourceName: string;
  publishedAt: string;
  url: string;
  title: string;
  titleZh: string | null;
  summaryZh: string | null;
}

export interface NewsEvent {
  eventId: string;
  kind: "new" | "update" | "timeline";
  firstDay: string;
  muted: boolean;
  topics: string[];
  articles: EventArticle[];
  changes: { text: string; itemIds: string[] }[];
}

export interface EventFeed {
  day: string | null;
  events: NewsEvent[];
  total: number;
  topics: string[];
}

export type EventEdit =
  | { action: "mute" | "unmute"; eventId: string }
  | { action: "split"; eventId: string; itemIds: string[] }
  | { action: "merge"; eventId: string; targetId: string };

export interface Edition {
  day: string;
  count: number;
}

export interface Question {
  question: string;
  fromDay: string | null;
  toDay: string | null;
  sourceId: string | null;
  tag: string | null;
  eventId: string | null;
  limit: number;
  language: "zh" | "en";
  semantic: boolean;
  generate: boolean;
}

export type Nature = "statement" | "opinion" | "inference";
export interface UnitCitation extends KnowledgeUnit {
  day: string;
  eventId: string;
  nature: Nature;
  usable: boolean;
  exactProblem: boolean;
}

export interface Evidence {
  nature?: Nature;
  itemId: string;
  eventId: string;
  sourceId: string;
  sourceName: string;
  title: string;
  url: string;
  publishedAt: string;
  day: string;
  excerpt: string;
  origin: "content" | "summary" | "title";
  match: "keyword" | "semantic" | "both";
}

export interface Claim {
  nature?: Nature;
  text: string;
  itemId: string;
  quote: string;
}

export interface Answer {
  request: Question;
  status: "evidence" | "answered" | "conflict" | "insufficient";
  reason: "local" | "noModel" | "limit" | "unavailable" | "unverified" | "noMatches" | "abstained"
    | "confirmedUnits" | "unitConflict" | "reviewUnits" | "weakSource" | null;
  unitEvidence?: UnitCitation[];
  semanticUsed: boolean;
  evidence: Evidence[];
  claims: Claim[];
  disagreements: Claim[];
  observedAt: string;
}

export interface SavedQuestion {
  id: string;
  request: Question;
  newCount: number;
  seenAt: string;
}

export interface OutboundChoices {
  distillation: boolean;
  vectors: boolean;
  answers: boolean;
  webhooks: boolean;
}

export const unitKinds = ["concept", "method", "lesson", "research", "case"] as const;
export type UnitKind = typeof unitKinds[number];
export type UnitState = "candidate" | "confirmed";
export interface ProblemSummary {
  problem: string;
  confirmed: number;
  candidates: number;
}

export interface UnitDraft {
  itemId: string;
  kind: UnitKind;
  title: string;
  claim: string;
  problem: string;
  principle: string;
  practice: string;
  conditions: string;
  limitations: string;
  quote: string;
  state: UnitState;
}
export interface UnitSnapshot extends UnitDraft {
  id: string;
  revision: number;
  updatedAt: string;
  startPos: number;
  fingerprint: string;
}
export interface KnowledgeUnit extends UnitSnapshot {
  sourceId: string;
  possibleConflict: boolean;
  disputed: boolean;
  outdated: boolean;
  needsReview: boolean;
  links: number;
  historyCount: number;
  sourceName: string;
  articleTitle: string;
  url: string;
}

export const relations = ["support", "supplement", "conflict", "duplicate", "replace"] as const;
export type Relation = typeof relations[number];
export interface UnitLink {
  id: string;
  base: string;
  peer: string;
  baseRevision: number;
  peerRevision: number;
  relation: Relation;
}
export interface UnitComparison {
  unit: KnowledgeUnit;
  link: UnitLink | null;
  stale: boolean;
  suggestion: "duplicate" | "support" | "conflict" | "conditions" | "related";
}
export interface UnitReview {
  history: UnitSnapshot[];
  comparisons: UnitComparison[];
  supportingSources: number;
}

export interface NoteMaterial {
  kind: "task" | "conversation" | "memo";
  source: string;
  text: string;
}

export interface NoteDraft {
  body: string;
  title: string;
  project: string;
  problem: string;
  practice: string;
  conditions: string;
  result: string;
  tags: string[];
  materials: NoteMaterial[];
  extensions: Record<string, unknown>;
}

export interface Note extends NoteDraft {
  id: string;
  revision: number;
  author: "user";
  createdAt: string;
  updatedAt: string;
}

export type AgentMode = "read" | "pending" | "direct";
export type AgentState = "pending" | "accepted" | "rejected";
export type AgentAction = "accept" | "reject" | "confirm";
export interface AgentGrant {
  id: string;
  name: string;
  projectId: string;
  mode: AgentMode;
  canSuggest: boolean;
}
export interface AgentAccess {
  projects: { id: string; name: string }[];
  grants: AgentGrant[];
}
export type AgentChanges = Partial<Record<"body" | "attempts" | "method" | "result" | "verification" | "limitations", string>>;
export interface AgentProposal {
  id: string;
  recordId: string;
  requestId: string;
  agentId: string;
  author: string;
  revision: number;
  changes: AgentChanges;
  state: AgentState;
  createdAt: string;
  reviewedAt: string | null;
}
export interface AgentRecord {
  revision: number;
  editedAt: string | null;
  proposalId: string | null;
  pendingProposals?: number;
  id: string;
  agentId: string;
  projectId: string;
  author: string;
  createdAt: string;
  mode: "pending" | "direct";
  state: AgentState;
  reviewedAt: string | null;
  confirmedAt: string | null;
  content: {
    task: string;
    requestId: string;
    body: string;
    attempts?: string;
    method?: string;
    result?: string;
    verification?: string;
    limitations?: string;
  };
}
