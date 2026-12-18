import { useActivity } from "@/store/activity";
import { MemoryRouter } from "react-router-dom";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { InboxPage } from "../InboxPage";
import { usePrismStore } from "@/store";
import * as api from "@/lib/api";
import type { KnowledgeItem, Source, SyncResult } from "@/types";

// Mock the whole api module — the InboxPage only needs the queries
// (listItems / listSources) to render and the syncAll() promise to drive
// the Sync button's state machine. The distill-progress hook is also
// consumed now (for the live progress strip), so we mock the new
// endpoints with no-op defaults that resolve to an "idle" snapshot.
vi.mock("@/lib/api", () => ({
  api: {
    health: async () => ({ ok: true, distillerConfigured: true }),
    privacy: async () => ({ distillation: true, vectors: true, answers: true, webhooks: true }),
    processing: async () => ({ configured: true, pausedSources: [] }),
    listItems: vi.fn(),
    listSources: vi.fn(),
    listTags: vi.fn(),
    searchStatus: vi.fn(),
    semanticSearch: vi.fn(),
    reindexSemantic: vi.fn(),
    syncAll: vi.fn(),
    // v0.2b: the page polls getSyncStatus to know when a fire-and-
    // forget sync finishes. Default mock: returns a job that's
    // already done, so the post-click poll loop exits after one tick.
    getSyncStatus: vi.fn(),
    cancelSync: vi.fn(),
    getDistillStatus: vi.fn(() =>
      Promise.resolve({
        isRunning: false,
        pending: 0,
        distilled: 0,
        failed: 0,
        currentTitle: null,
        currentSource: null,
        startedAt: null,
        finishedAt: null,
        lastEventAt: 0,
        lastError: null,
      }),
    ),
    subscribeDistillProgress: vi.fn(() => () => {}),
  },
  SIDECAR_BASE: "http://127.0.0.1:8765",
  PrismAPIError: class PrismAPIError extends Error {
    constructor(public status: number, message: string) {
      super(message);
      this.name = "PrismAPIError";
    }
  },
}));

const FAKE_SOURCES: Source[] = [
  { id: "src-1", name: "Hacker News", kind: "x", url: "https://hn.example", enabled: true, itemCount: 3 },
  { id: "src-2", name: "Simon Willison", kind: "rss", url: "https://simon.example", enabled: true, itemCount: 2 },
];

const FAKE_ITEMS: KnowledgeItem[] = [
  {
    id: "it-1",
    sourceId: "src-1",
    sourceName: "Hacker News",
    url: "https://hn.example/1",
    titleEn: "Hello",
    titleZh: "你好",
    title: "你好",
    summaryEn: "summary",
    summaryZh: "摘要",
    summary: "摘要",
    keyPointsZh: ["要点1"],
    keyPoints: ["要点1"],
    tagsZh: ["标签1"],
    tags: ["标签1"],
    publishedAt: new Date().toISOString(),
    fetchedAt: new Date().toISOString(),
    status: "unread",
    contentType: "post",
  },
];

function renderWithQuery(ui: React.ReactNode) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

describe("InboxPage — Sync now button", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.api.listItems).mockResolvedValue(FAKE_ITEMS);
    vi.mocked(api.api.listSources).mockResolvedValue(FAKE_SOURCES);
    vi.mocked(api.api.listTags).mockResolvedValue([]);
    vi.mocked(api.api.searchStatus).mockResolvedValue({
      available: false, embeddingsConfigured: false, vecAvailable: true, indexed: 0, pending: 0,
    });
    usePrismStore.setState({ selectedSourceId: null, tagFilter: null, statusFilter: "all", searchMode: "keyword" });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("routes partial results to the activity center without interrupting reading", async () => {
    vi.mocked(api.api.syncAll).mockResolvedValueOnce({
      jobId: "partial", startedAt: new Date().toISOString(), status: "error",
      sourcesTotal: 1, sourcesDone: 1, itemsNew: 1, itemsDistilled: 0,
      failedInsert: 1, failedDistill: 1, failedFetch: 0, error: "RSS: insert: OperationalError",
    });
    renderWithQuery(<MemoryRouter><InboxPage /></MemoryRouter>);
    fireEvent.click(await screen.findByTestId("sync-now-button"));
    await waitFor(() => expect(useActivity.getState().recent[0]?.jobId).toBe("partial"));
    expect(useActivity.getState().toast?.kind).toBe("warning");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("disables the button while syncAll() is in flight", async () => {
    // v0.2b: /api/sync returns immediately with status=running;
    // the page polls getSyncStatus to know when the job settles.
    // We mock the job as "still running" so the button stays in
    // its running state for the duration of the test.
    const runningJob: SyncResult = {
      jobId: "job-1",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      status: "running",
      sourcesTotal: 0,
      sourcesDone: 0,
      itemsNew: 0,
      itemsDistilled: 0,
    };
    vi.mocked(api.api.syncAll).mockResolvedValue(runningJob);
    vi.mocked(api.api.getSyncStatus).mockResolvedValue(runningJob);

    renderWithQuery(<InboxPage />);

    const btn = await screen.findByTestId("sync-now-button");
    expect(btn).not.toBeDisabled();

    fireEvent.click(btn);

    await waitFor(() => {
      expect(btn).toHaveAttribute("data-sync-state", "running");
    });
  });

  it("re-enables the button after syncAll resolves successfully", async () => {
    const runningJob: SyncResult = {
      jobId: "job-1",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      status: "running",
      sourcesTotal: 0,
      sourcesDone: 0,
      itemsNew: 0,
      itemsDistilled: 0,
    };
    vi.mocked(api.api.syncAll).mockResolvedValue(runningJob);
    // First poll returns "running" (so we exercise the loop);
    // every subsequent poll returns "done" with the final stats.
    let pollCount = 0;
    vi.mocked(api.api.getSyncStatus).mockImplementation(async () => {
      pollCount += 1;
      if (pollCount < 2) return runningJob;
      return {
        jobId: "job-1",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        status: "done",
        sourcesTotal: 1,
        sourcesDone: 1,
        itemsNew: 3,
        itemsDistilled: 2,
      };
    });

    renderWithQuery(<InboxPage />);
    const btn = await screen.findByTestId("sync-now-button");
    fireEvent.click(btn);

    // After the poll resolves, the button briefly enters `success`
    // state, then a 2.5s timer drops it back to `idle`. We just
    // assert the post-success re-enable.
    await waitFor(() => {
      expect(btn).toHaveAttribute("data-sync-state", "success");
    });
    expect(btn).not.toBeDisabled();
  });
});

describe("InboxPage — tag filter rail", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.api.listItems).mockResolvedValue(FAKE_ITEMS);
    vi.mocked(api.api.listSources).mockResolvedValue(FAKE_SOURCES);
    vi.mocked(api.api.getDistillStatus).mockResolvedValue({
      isRunning: false, pending: 0, distilled: 0, failed: 0,
      currentTitle: null, currentSource: null, startedAt: null,
      finishedAt: null, lastEventAt: 0, lastError: null,
    });
    vi.mocked(api.api.searchStatus).mockResolvedValue({
      available: false, embeddingsConfigured: false, vecAvailable: true, indexed: 0, pending: 0,
    });
    usePrismStore.setState({ selectedSourceId: null, tagFilter: null, statusFilter: "all", searchMode: "keyword" });
  });

  it("renders user tags and filters items by tag on click", async () => {
    vi.mocked(api.api.listTags).mockResolvedValue([
      { tag: "读过", count: 3 },
      { tag: "重要", count: 1 },
    ]);

    renderWithQuery(<InboxPage />);

    fireEvent.click(await screen.findByTestId("toggle-filters"));
    const tagBtn = await screen.findByTestId("tag-filter-读过");
    expect(tagBtn).toBeInTheDocument();

    fireEvent.click(tagBtn);

    // The click sets the store filter and refetches with the tag param.
    await waitFor(() => {
      expect(usePrismStore.getState().tagFilter).toBe("读过");
    });
    await waitFor(() => {
      expect(api.api.listItems).toHaveBeenCalledWith(
        expect.objectContaining({ tag: "读过" }),
      );
    });

    // Clicking the same tag again clears the filter.
    fireEvent.click(await screen.findByTestId("tag-filter-读过"));
    await waitFor(() => expect(usePrismStore.getState().tagFilter).toBeNull());
  });

  it("hides the tag section when there are no user tags", async () => {
    vi.mocked(api.api.listTags).mockResolvedValue([]);
    renderWithQuery(<InboxPage />);
    // Wait for the page to mount, then assert no tag buttons rendered.
    await screen.findByTestId("sync-now-button");
    expect(screen.queryByTestId("tag-filter-读过")).toBeNull();
  });
});

describe("InboxPage — semantic search", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.api.listItems).mockResolvedValue(FAKE_ITEMS);
    vi.mocked(api.api.semanticSearch).mockResolvedValue(FAKE_ITEMS);
    vi.mocked(api.api.listSources).mockResolvedValue(FAKE_SOURCES);
    vi.mocked(api.api.listTags).mockResolvedValue([]);
    vi.mocked(api.api.reindexSemantic).mockResolvedValue({ available: true, queued: 2, indexed: 0, failed: 0, remaining: 2 });
    vi.mocked(api.api.getDistillStatus).mockResolvedValue({
      isRunning: false, pending: 0, distilled: 0, failed: 0,
      currentTitle: null, currentSource: null, startedAt: null,
      finishedAt: null, lastEventAt: 0, lastError: null,
    });
    usePrismStore.setState({ selectedSourceId: null, tagFilter: null, statusFilter: "all", searchMode: "keyword", searchQuery: "" });
  });

  it("hides the mode toggle when semantic search is unavailable", async () => {
    vi.mocked(api.api.searchStatus).mockResolvedValue({
      available: false, embeddingsConfigured: false, vecAvailable: true, indexed: 0, pending: 0,
    });
    renderWithQuery(<InboxPage />);
    await screen.findByTestId("sync-now-button");
    expect(screen.queryByTestId("search-mode-toggle")).toBeNull();
  });

  it("shows the toggle + a reindex button when available with pending items", async () => {
    vi.mocked(api.api.searchStatus).mockResolvedValue({
      available: true, embeddingsConfigured: true, vecAvailable: true, indexed: 5, pending: 3,
    });
    renderWithQuery(<InboxPage />);

    fireEvent.click(await screen.findByTestId("toggle-filters"));
    expect(await screen.findByTestId("search-mode-toggle")).toBeInTheDocument();
    const reindex = await screen.findByTestId("reindex-semantic");
    fireEvent.click(reindex);
    await waitFor(() => expect(api.api.reindexSemantic).toHaveBeenCalled());
  });

  it("routes a query through semanticSearch when semantic mode is active", async () => {
    vi.mocked(api.api.searchStatus).mockResolvedValue({
      available: true, embeddingsConfigured: true, vecAvailable: true, indexed: 5, pending: 0,
    });
    usePrismStore.setState({ searchMode: "semantic", searchQuery: "neural nets" });
    renderWithQuery(<InboxPage />);

    await waitFor(() =>
      expect(api.api.semanticSearch).toHaveBeenCalledWith(
        expect.objectContaining({ q: "neural nets" }),
      ),
    );
  });

  it("passes the active tag filter through to semanticSearch", async () => {
    // Regression: the semantic path used to omit the tag filter, so the
    // result set silently widened while the tag chip still looked
    // selected. The FTS path always sent it.
    vi.mocked(api.api.searchStatus).mockResolvedValue({
      available: true, embeddingsConfigured: true, vecAvailable: true, indexed: 5, pending: 0,
    });
    usePrismStore.setState({
      searchMode: "semantic",
      searchQuery: "neural nets",
      tagFilter: "读过",
    });
    renderWithQuery(<InboxPage />);

    await waitFor(() =>
      expect(api.api.semanticSearch).toHaveBeenCalledWith(
        expect.objectContaining({ q: "neural nets", tag: "读过" }),
      ),
    );
  });

  it("sends no tag filter to semanticSearch when no tag is selected", async () => {
    vi.mocked(api.api.searchStatus).mockResolvedValue({
      available: true, embeddingsConfigured: true, vecAvailable: true, indexed: 5, pending: 0,
    });
    usePrismStore.setState({ searchMode: "semantic", searchQuery: "neural nets", tagFilter: null });
    renderWithQuery(<InboxPage />);

    await waitFor(() =>
      expect(api.api.semanticSearch).toHaveBeenCalledWith(
        expect.objectContaining({ q: "neural nets" }),
      ),
    );
    const call = vi.mocked(api.api.semanticSearch).mock.calls[0][0];
    expect(call.tag).toBeUndefined();
  });

  it("uses FTS (listItems) when semantic is available but mode is keyword", async () => {
    vi.mocked(api.api.searchStatus).mockResolvedValue({
      available: true, embeddingsConfigured: true, vecAvailable: true, indexed: 5, pending: 0,
    });
    usePrismStore.setState({ searchMode: "keyword", searchQuery: "neural nets" });
    renderWithQuery(<InboxPage />);

    await waitFor(() =>
      expect(api.api.listItems).toHaveBeenCalledWith(expect.objectContaining({ q: "neural nets" })),
    );
    expect(api.api.semanticSearch).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Pagination (v0.5.x) — the inbox used to ask for one hard 200-item page
// with no way to reach anything older.
// ---------------------------------------------------------------------------

/** Build `n` items whose title is unique and language-independent. */
function pagedItems(n: number, offset = 0): KnowledgeItem[] {
  return Array.from({ length: n }, (_, i) => ({
    ...FAKE_ITEMS[0],
    id: `it-${offset + i + 1}`,
    title: `Item ${offset + i + 1}`,
    titleEn: `Item ${offset + i + 1}`,
    titleZh: `Item ${offset + i + 1}`,
  }));
}

describe("InboxPage — pagination", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.api.listSources).mockResolvedValue(FAKE_SOURCES);
    vi.mocked(api.api.listTags).mockResolvedValue([]);
    vi.mocked(api.api.searchStatus).mockResolvedValue({
      available: false, embeddingsConfigured: false, vecAvailable: true, indexed: 0, pending: 0,
    });
    usePrismStore.setState({
      selectedSourceId: null, tagFilter: null, statusFilter: "all",
      searchMode: "keyword", searchQuery: "",
    });
  });

  it("asks for one page at a time instead of a single hard 200-item cap", async () => {
    vi.mocked(api.api.listItems).mockResolvedValue(pagedItems(3));
    renderWithQuery(<InboxPage />);

    await waitFor(() =>
      expect(api.api.listItems).toHaveBeenCalledWith(
        expect.objectContaining({ limit: 50, offset: 0 }),
      ),
    );
  });

  it("shows a load-more button only when the page came back full", async () => {
    // A short page means the sidecar ran out of rows.
    vi.mocked(api.api.listItems).mockResolvedValue(pagedItems(3));
    renderWithQuery(<InboxPage />);

    await screen.findByText("Item 1");
    expect(screen.queryByTestId("load-more")).not.toBeInTheDocument();
  });

  it("appends the next page on click and keeps the pages already loaded", async () => {
    vi.mocked(api.api.listItems).mockImplementation(async (params?: { offset?: number }) => {
      const offset = params?.offset ?? 0;
      return offset === 0 ? pagedItems(50, 0) : pagedItems(2, 50);
    });

    renderWithQuery(<InboxPage />);

    const loadMore = await screen.findByTestId("load-more");
    await screen.findByText("Item 1");

    fireEvent.click(loadMore);

    // The second page is appended…
    await waitFor(() => expect(screen.getByText("Item 51")).toBeInTheDocument());
    // …and the first page is still on screen.
    expect(screen.getByText("Item 1")).toBeInTheDocument();
    // The second page was short, so there is nothing more to load.
    await waitFor(() =>
      expect(screen.queryByTestId("load-more")).not.toBeInTheDocument(),
    );

    // The second request asked for the right offset.
    expect(api.api.listItems).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 50, offset: 50 }),
    );
  });

  it("does not show a load-more button when the first page is empty", async () => {
    vi.mocked(api.api.listItems).mockResolvedValue([]);
    renderWithQuery(<InboxPage />);

    await waitFor(() => expect(api.api.listItems).toHaveBeenCalled());
    expect(screen.queryByTestId("load-more")).not.toBeInTheDocument();
  });
});
