import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { usePrismStore } from "@/store";
import type { KnowledgeItem } from "@/types";
import { KnowledgePage } from "../KnowledgePage";

vi.mock("@/lib/api", () => ({
  api: {
    listNotes: vi.fn(async () => []),
    saveNote: vi.fn(),
    listItems: vi.fn(),
    listUnits: async () => [],
    unitProblems: async () => [],
    savedQuestions: async () => [],
    getSyncJobs: async () => [],
    health: async () => ({ ok: true, distillerConfigured: true }),
    privacy: async () => ({ distillation: true, vectors: true, answers: true, webhooks: true }),
    processing: async () => ({ configured: true, pausedSources: [] }),
  },
}));

const archive: KnowledgeItem[] = Array.from({ length: 201 }, (_, i) => {
  const number = i + 1;
  return {
    id: `article-${number}`,
    sourceId: "archive",
    sourceName: "Archive",
    url: `https://example.com/article/${number}`,
    title: `Article ${number}`,
    titleEn: `Article ${number}`,
    publishedAt: "2026-07-10T10:00:00Z",
    fetchedAt: "2026-07-10T10:00:00Z",
    contentType: "article",
    status: "unread",
  };
});

function renderKnowledge() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter><KnowledgePage /></MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByText("knowledge.title"));
}

const loadMore = { name: "inbox.loadMore" };

describe("KnowledgePage pagination and search", () => {
  beforeEach(() => {
    vi.mocked(api.listItems).mockReset();
    usePrismStore.setState({ knowledgeQuery: "" });
  });

  it("distinguishes a raw preview from a generated summary", async () => {
    vi.mocked(api.listItems).mockResolvedValueOnce([
      { ...archive[0], summaryEn: "Unprocessed snippet" },
      { ...archive[1], distilledAt: "2026-07-10T11:00:00Z", summaryEn: "Article summary" },
    ]);
    renderKnowledge();
    expect(await screen.findByText("Article summary")).toBeVisible();
    expect(screen.getByText("inbox.pendingDistill")).toBeVisible();
    expect(screen.queryByText("Unprocessed snippet")).toBeNull();
  });

  it("loads entries beyond the old 200-item limit while preserving source groups", async () => {
    vi.mocked(api.listItems).mockImplementation(async ({ limit = 200, offset = 0 } = {}) =>
      archive.slice(offset, offset + limit),
    );
    renderKnowledge();

    for (const offset of [50, 100, 150, 200]) {
      fireEvent.click(await screen.findByRole("button", loadMore));
      await screen.findByText(`Article ${offset + 1}`);
      expect(api.listItems).toHaveBeenLastCalledWith({ q: undefined, limit: 50, offset });
    }

    expect(screen.getByText("Article 1")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Archive" })).toBeInTheDocument();
    expect(screen.queryByRole("button", loadMore)).not.toBeInTheDocument();
  });

  it("searches the server from the first page even after browsing more entries", async () => {
    vi.mocked(api.listItems).mockImplementation(async ({ q, limit = 200, offset = 0 } = {}) => {
      const matches = q === "old topic" ? [archive[200]] : archive;
      return matches.slice(offset, offset + limit);
    });
    renderKnowledge();

    fireEvent.click(await screen.findByRole("button", loadMore));
    await screen.findByText("Article 51");
    expect(screen.queryByText("Article 201")).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole("textbox"), { target: { value: " old topic " } });

    await screen.findByText("Article 201");
    expect(api.listItems).toHaveBeenLastCalledWith({ q: "old topic", limit: 50, offset: 0 });
    expect(screen.queryByText("Article 1")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", loadMore)).not.toBeInTheDocument();
  });

  it("keeps loaded entries and lets the user retry a failed page", async () => {
    vi.mocked(api.listItems)
      .mockResolvedValueOnce(archive.slice(0, 50))
      .mockRejectedValueOnce(new Error("Sidecar unavailable"))
      .mockResolvedValueOnce(archive.slice(50, 51));
    renderKnowledge();

    fireEvent.click(await screen.findByRole("button", loadMore));
    expect(await screen.findByRole("alert")).toHaveTextContent("knowledge.loadMoreError");
    expect(screen.getByText("Article 1")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", loadMore));
    expect(await screen.findByText("Article 51")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
