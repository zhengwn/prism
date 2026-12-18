import { test, expect } from "@playwright/test";
import { installSidecarMock, ITEMS, SOURCES } from "./mock-sidecar";

/**
 * Prism frontend smoke E2E (v0.2c).
 *
 * Exercises the real React UI against a mocked sidecar HTTP contract
 * (see mock-sidecar.ts). See playwright.config.ts for the Tauri-shell
 * caveat — these run in Chromium against the Vite dev server, not the
 * native webview.
 */

test.beforeEach(async ({ page }) => {
  await installSidecarMock(page);
});

test("inbox loads and renders distilled items", async ({ page }) => {
  await page.goto("/inbox");

  // Under the pinned en-US locale the UI language is English, so the item
  // list shows `titleEn` (see InboxPage's title picker).
  await expect(page.getByText("A new open-source LLM drops")).toBeVisible();
  await expect(page.getByText("Notes on prompting")).toBeVisible();

  // The manual sync control is present.
  await expect(page.getByTestId("sync-now-button")).toBeVisible();
});

test.describe("Chinese UI", () => {
  // navigator.language starts with "zh" → detectInitialLanguage() returns "zh".
  test.use({ locale: "zh-CN" });

  test("partial sync links to a single-source retry and keeps the failure history", async ({ page }) => {
    const failed = {
      jobId: "partial", status: "error", startedAt: "2026-12-16T00:00:00Z",
      sourcesDone: 1, sourcesTotal: 1, itemsNew: 1, itemsDistilled: 0,
      failedFetch: 0, failedInsert: 1, failedDistill: 0, error: "insert: OperationalError",
    };
    let retried = false;
    await page.route("**/api/sync", (r) => r.fulfill({ json: failed }));
    await page.route("**/api/sources", (r) => r.fulfill({
      json: [{ ...SOURCES[0], lastError: retried ? null : failed.error }],
    }));
    await page.route("**/api/sync/history?*", (r) =>
      r.fulfill({ json: [{ ...failed, id: 1, sourceId: "src_hn" }] }));
    await page.route("**/api/sync/src_hn", (r) => {
      retried = true;
      return r.fulfill({ json: { ...failed, jobId: "retry", status: "done", failedInsert: 0, error: null } });
    });
    await page.goto("/inbox");
    await page.getByTestId("sync-now-button").click();
    await expect(page.getByTestId("activity-dot")).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await page.getByRole("button", { name: "通知中心", exact: true }).first().click();
    const panel = page.getByRole("dialog");
    await expect(panel).toContainText("同步部分完成");
    await expect(panel).toContainText("入库失败 1 篇");
    await expect(panel).not.toContainText("抓取失败 0");
    await expect(panel.getByText("insert: OperationalError")).not.toBeVisible();
    await panel.getByText("查看详情").click();
    await expect(panel.getByText("insert: OperationalError")).toBeVisible();
    await page.getByRole("link", { name: "查看并重试失败的信息源" }).click();
    await page.getByRole("button", { name: "重试该源" }).click();
    await expect(page.getByText("insert: OperationalError")).toHaveCount(0);
    await page.getByText(/最近失败记录/).click();
    await expect(page.getByText("insert: OperationalError")).toBeVisible();
  });

  test("inbox renders the distilled Chinese titles", async ({ page }) => {
    await page.goto("/inbox");

    // The whole point of the distill pipeline: a zh UI reads `titleZh`.
    await expect(page.getByText("一个新的开源大模型发布")).toBeVisible();
    await expect(page.getByText("关于提示词的笔记")).toBeVisible();
  });
});

test("manual sync fires and surfaces a result toast", async ({ page }) => {
  await page.goto("/inbox");

  const syncCall = page.waitForRequest(
    (req) => req.url().endsWith("/api/sync") && req.method() === "POST",
  );
  await page.getByTestId("sync-now-button").click();
  await syncCall;

  // The job resolves to `done` immediately (mock), so the result toast appears.
  await expect(page.getByTestId("sync-toast")).toBeVisible();
});

test("add-source dialog can create an X source with a bridge feed", async ({ page }) => {
  await page.goto("/sources");

  // Existing seed sources render.
  await expect(page.getByText("Hacker News")).toBeVisible();

  await page.getByTestId("add-source-button").click();
  await expect(page.getByTestId("add-source-dialog")).toBeVisible();

  await page.getByTestId("add-source-name").fill("Simon on X");
  await page.getByTestId("add-source-kind").selectOption("x");
  await page
    .getByTestId("add-source-url")
    .fill("https://rsshub.example.com/twitter/user/simonw");

  // Assert the create call carries kind=x and the bridge feed_url config.
  const createReq = page.waitForRequest(
    (req) => req.url().endsWith("/api/sources") && req.method() === "POST",
  );
  await page.getByTestId("add-source-submit").click();
  const req = await createReq;
  const body = JSON.parse(req.postData() || "{}");
  expect(body.kind).toBe("x");
  expect(body.configJson).toMatchObject({
    feed_url: "https://rsshub.example.com/twitter/user/simonw",
  });
});

test("settings shows sidecar version and the restart control", async ({ page }) => {
  await page.goto("/settings");

  // Health version from the mock, shown in both the sidebar and Settings.
  await expect(page.getByRole("main").getByText("0.2.0", { exact: true })).toBeVisible();

  // Only the desktop shell owns a sidecar process it can restart.
  const restart = page.getByRole("button", { name: /Restart local service|重启本地服务/ });
  await expect(restart).toBeVisible();
  await expect(restart).toBeDisabled();
});

test.describe("command palette (⌘K)", () => {
  test("opens with the shortcut, navigates, and closes on Escape", async ({ page }) => {
    await page.goto("/inbox");

    const palette = page.getByTestId("command-palette");
    await expect(palette).toBeHidden();

    // ControlOrMeta maps to ⌘ on macOS and Ctrl elsewhere — the listener
    // accepts either.
    await page.keyboard.press("ControlOrMeta+KeyK");
    await expect(palette).toBeVisible();

    // Escape closes it.
    await page.keyboard.press("Escape");
    await expect(palette).toBeHidden();

    // Re-open and jump to the Sources page via a navigation command.
    await page.keyboard.press("ControlOrMeta+KeyK");
    await expect(palette).toBeVisible();
    await page.locator('[data-command-item="nav-sources"]').click();

    await expect(page).toHaveURL(/\/sources$/);
    await expect(palette).toBeHidden();
  });

  test("searches items and jumps to one from another page", async ({ page }) => {
    await page.goto("/sources");

    // The decorative ⌘K chip in the top bar is now a real trigger.
    await page.getByTestId("command-palette-trigger").click();
    const palette = page.getByTestId("command-palette");
    await expect(palette).toBeVisible();

    // Typing runs the FTS search (mock returns the seeded items); pick one.
    await page.getByTestId("command-palette-input").fill("open-source");
    const itemEntry = page.locator('[data-command-item="item-item_1"]');
    await expect(itemEntry).toBeVisible();
    await itemEntry.click();

    // Choosing an item lands on the inbox with that item selected.
    await expect(page).toHaveURL(/\/inbox$/);
    await expect(palette).toBeHidden();
  });
});

test("processing controls persist a limit and pause one source independently", async ({ page }) => {
  await page.goto("/settings");
  const limit = page.getByLabel("Daily model call limit");
  await limit.fill("12");
  await page.getByRole("button", { name: "Save limit" }).click();
  await expect(page.getByText("Today 0 / 12 calls")).toBeVisible();
  await page.goto("/sources");
  const pause = page.getByRole("button", { name: "Pause processing after current item" });
  await pause.first().click();
  await expect(pause).toHaveCount(1);
  await page.getByRole("button", { name: "Resume processing" }).click();
  await expect(pause).toHaveCount(2);
});

test("restoring requires a verified preview and a second explicit click", async ({ page }) => {
  let restored = false;
  const info = { sources: 2, items: 3, tags: 1, checksum: "abc", path: null };
  await page.route("**/api/backups/restore**", (r) => {
    restored = r.request().url().includes("confirm=abc");
    return r.fulfill({ json: { ...info, path: restored ? "/tmp/previous.json" : null } });
  });
  await page.goto("/settings");
  await page.locator('input[type="file"]').setInputFiles({
    name: "test.json", mimeType: "application/json", buffer: Buffer.from('{"version":1}'),
  });
  await page.getByRole("button", { name: "Verify and preview" }).click();
  await expect(page.getByText(/2 sources · 3 items/)).toBeVisible();
  await page.locator('a[href="/settings#privacy"]').click();
  await page.locator('a[href="/settings#backup"]').click();
  await expect(page.getByText(/2 sources · 3 items/)).toBeInViewport();
  expect(restored).toBe(false);
  await page.getByRole("button", { name: "Replace library and restore" }).click();
  await expect(page.getByText(/Previous library saved/)).toBeVisible();
  expect(restored).toBe(true);
});

test("raw text is readable while processing is pending", async ({ page }) => {
  const waiting = { ...ITEMS[0], status: "read", distilledAt: null, titleZh: null, summaryZh: null };
  await page.route("**/api/items", (r) => r.fulfill({ json: [waiting] }));
  await page.route("**/api/items/item_1", (r) => r.fulfill({
    json: { ...waiting, content: "Original body, including <b>untrusted markup</b>." },
  }));
  await page.goto("/inbox");
  await page.getByText(waiting.titleEn).first().click();
  await expect(page.getByText("Original body, including <b>untrusted markup</b>.")).toBeVisible();
});

test("briefs show cited updates, full timelines and explicit grouping corrections", async ({ page }) => {
  const day = "2026-12-11";
  const articles = ITEMS.slice(0, 2).map((a) => ({
    itemId: a.id, sourceId: a.sourceId, sourceName: a.sourceName, url: a.url,
    publishedAt: a.publishedAt, title: a.titleEn, titleZh: a.titleZh, summaryZh: a.summaryZh,
  }));
  const entry = { eventId: "evt_demo", firstDay: "2026-12-10", muted: false, topics: [], articles };
  await page.route("**/api/briefs", (r) => r.fulfill({ json: [{ day, count: 1 }] }));
  await page.route("**/api/briefs/**", (r) => r.fulfill({ json: {
    day, topics: [], total: 1, events: [{ ...entry, kind: "update", articles: [articles[0]],
      changes: [{ text: "New benchmark results", itemIds: [articles[0].itemId] }] }],
  } }));
  await page.route("**/api/events?*", (r) => r.fulfill({ json: {
    day: null, topics: [], total: 1, events: [{ ...entry, kind: "timeline", changes: [] }],
  } }));
  await page.route("**/api/events/edit", (r) => r.fulfill({ json: { eventId: "evt_split" } }));
  await page.goto("/inbox");
  await page.getByRole("link", { name: "Briefs" }).click();
  await page.getByLabel("Past briefs").selectOption(day);
  const card = page.getByTestId("event-card");
  await expect(card.getByText("Update", { exact: true })).toBeVisible();
  await expect(card.getByText(/New benchmark results/)).toBeVisible();
  await expect(card.getByRole("link", { name: "Original" })).toHaveAttribute("href", articles[0].url);
  await card.getByRole("button", { name: "Full timeline" }).click();
  await expect(card.getByRole("link", { name: "Original" })).toHaveCount(2);
  await card.getByRole("checkbox").first().check();
  await card.getByRole("button", { name: "Split selected reports" }).click();
  const edit = page.waitForRequest("**/api/events/edit");
  await page.getByRole("button", { name: "Confirm", exact: true }).click();
  expect((await edit).postDataJSON()).toEqual({ action: "split", eventId: "evt_demo", itemIds: [articles[0].itemId] });
});

test("ask applies filters, opens a citation and exports the displayed response", async ({ page }) => {
  const item = { ...ITEMS[0], status: "read", content: "Orion supports 32 languages." };
  const evidence = {
    itemId: item.id, eventId: "evt_orion", sourceId: item.sourceId, sourceName: item.sourceName,
    title: item.titleEn, url: item.url, day: "2026-07-09", publishedAt: item.publishedAt,
    origin: "content", excerpt: item.content, match: "keyword",
  };
  await page.route("**/api/items/item_1", (r) => r.fulfill({ json: item }));
  await page.route("**/api/questions", (r) => r.fulfill({ json: [] }));
  await page.route("**/api/qa", (r) => r.fulfill({ json: {
    request: r.request().postDataJSON(), observedAt: "2026-12-16T12:00:00Z", status: "answered",
    evidence: [evidence], semanticUsed: false, reason: null, disagreements: [],
    claims: [{ text: "32 languages are supported.", quote: item.content, itemId: item.id }],
  } }));
  await page.route("**/api/qa/export", (r) => r.fulfill({ json: { path: "/tmp/notes.md" } }));
  await page.goto("/inbox");
  await page.getByRole("link", { name: "Ask", exact: true }).click();
  await page.getByRole("textbox", { name: "Question", exact: true }).fill("How many languages does Orion support?");
  await page.getByLabel("Published from").fill("2026-07-01");
  await page.getByLabel("Published through").fill("2026-07-31");
  await page.getByRole("combobox", { name: "Source", exact: true }).selectOption(item.sourceId);
  await page.getByPlaceholder("User or AI tag").fill("models");
  const query = page.waitForRequest("**/api/qa");
  await page.getByRole("button", { name: "Ask Prism" }).click();
  expect((await query).postDataJSON()).toMatchObject({
    fromDay: "2026-07-01", toDay: "2026-07-31", tag: "models", sourceId: item.sourceId,
  });
  await expect(page.getByText("32 languages are supported.")).toBeVisible();
  await expect(page.locator("blockquote")).toHaveText(item.content);
  await expect(page.getByRole("link", { name: "Original", exact: true })).toHaveAttribute("href", item.url);
  await page.getByRole("button", { name: "Export Markdown" }).click();
  await expect(page.getByText(/notes.md/)).toBeVisible();
  await page.getByRole("button", { name: /\[1\] Hacker News/ }).click();
  await expect(page.getByText("Original text", { exact: true })).toBeVisible();
});

test("saved questions open without sending prompts and the timeline uses local search", async ({ page }) => {
  const query = { question: "Orion", fromDay: null, toDay: null, tag: null, sourceId: null, eventId: null,
    limit: 10, semantic: false, generate: false, language: "en" };
  const saved = { request: query, id: "saved-1", newCount: 1, seenAt: "2026-07-03T00:00:00Z" };
  let isSaved = false;
  await page.route("**/api/questions", (r) => {
    if (r.request().method() === "POST") {
      isSaved = true;
      return r.fulfill({ json: { id: saved.id } });
    }
    return r.fulfill({ json: isSaved ? [saved] : [] });
  });
  let asked = false;
  await page.route("**/api/questions/saved-1/ask", (r) => {
    asked = true;
    return r.fulfill({ json: { request: query, status: "insufficient", reason: "noMatches",
      evidence: [], claims: [], disagreements: [], semanticUsed: false, observedAt: saved.seenAt } });
  });
  await page.route("**/api/qa/timeline?*", (r) => r.fulfill({ json: { evidence: [], hasMore: false } }));
  await page.goto("/ask");
  await page.getByRole("textbox", { name: "Question", exact: true }).fill(query.question);
  await page.getByLabel("Include semantic matches").uncheck();
  await page.getByLabel("Generate a cited answer").uncheck();
  await page.getByRole("button", { name: "Save question" }).click();
  await expect(page.getByText("1 new", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Orion", exact: true }).click();
  await page.getByRole("button", { name: "Topic timeline" }).click();
  await expect(page.getByText(/Local keyword matches/)).toBeVisible();
  expect(asked).toBe(false);
  await page.getByRole("button", { name: "Find evidence" }).click();
  await expect(page.getByText("Insufficient evidence")).toBeVisible();
  expect(asked).toBe(true);
});

test.describe("Chinese evidence review", () => {
  test.use({ locale: "zh-CN", colorScheme: "dark" });
  test("shows disagreements with separate original passages and rejects inverted dates", async ({ page }) => {
    const passages = ITEMS.slice(0, 2).map((item, i) => ({
      itemId: item.id, eventId: "topic", sourceId: item.sourceId, sourceName: item.sourceName,
      title: item.titleEn, day: "2026-07-09", publishedAt: item.publishedAt, url: item.url,
      origin: "content", match: "keyword", excerpt: i ? "星河模型支持32种语言。" : "星河模型支持24种语言。",
    }));
    await page.route("**/api/questions", (r) => r.fulfill({ json: [] }));
    await page.route("**/api/qa", (r) => r.fulfill({ json: {
      request: r.request().postDataJSON(), observedAt: "2026-12-16T12:00:00Z", status: "conflict",
      reason: null, semanticUsed: false, claims: [], evidence: passages,
      disagreements: passages.map((e) => ({ text: e.excerpt, quote: e.excerpt, itemId: e.itemId })),
    } }));
    await page.goto("/ask");
    await page.getByRole("textbox", { name: "问题", exact: true }).fill("星河模型支持多少种语言？");
    await page.getByLabel("起始日期").fill("2026-07-10");
    await page.getByLabel("截止日期").fill("2026-07-09");
    await expect(page.getByRole("button", { name: "提问", exact: true })).toBeDisabled();
    await page.getByLabel("起始日期").fill("2026-07-09");
    await page.getByRole("button", { name: "提问", exact: true }).click();
    await expect(page.getByText("来源存在分歧")).toBeVisible();
    await expect(page.locator("blockquote")).toHaveText(passages.map((p) => p.excerpt));
    await expect(page.getByRole("link", { name: "原文", exact: true })).toHaveCount(2);
  });
});

test("review failed processing outside inbox and retry only the requested stage", async ({ page }) => {
  const counts = { queued: 0, running: 0, done: 0, failed: 0, cancelled: 0 };
  let sent: unknown;
  await page.route("**/api/processing", (route) => {
    if (route.request().method() === "POST") sent = route.request().postDataJSON();
    return route.fulfill({ json: { distill: counts, embed: { ...counts, failed: sent ? 0 : 1 },
      pausedSources: [], dailyLimit: 20, used: 3, configured: true, vectorsAvailable: true } });
  });
  await page.route("**/api/processing/tasks?*", (route) => route.fulfill({ json: sent ? [] :
    [{ itemId: "one", stage: "embed", title: "Retry example", attempts: 3, source: "RSS",
      state: "failed", error: "TimeoutError" }] }));
  await page.goto("/sources");
  await page.getByRole("button", { name: "Tasks", exact: true }).click();
  const panel = page.getByRole("dialog");
  await expect(panel.getByText("Retry example")).toBeVisible();
  await expect(panel.getByText("TimeoutError")).not.toBeVisible();
  await panel.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(panel.getByText("Retry example")).toHaveCount(0);
  expect(sent).toEqual({ action: "retryTask", itemId: "one", stage: "embed" });
  await page.keyboard.press("Escape");
  await expect(panel).not.toBeVisible();
});

test("headline-only items stay readable without appearing as pending summaries", async ({ page }) => {
  const title = "Version 2.0 released";
  const item = { ...ITEMS[0], title, titleEn: title, titleZh: null, status: "read", distilledAt: null,
    summaryEn: title, summaryZh: null, summary: title, keyPoints: [], keyPointsZh: [], content: title,
    review: { labels: ["release"], skipped: true, reason: "headline", excerpt: null, thin: true } };
  await page.route("**/api/items**", (r) => r.fulfill({ json: r.request().url().includes("/items/") ? item : [item] }));
  await page.goto("/inbox");
  await expect(page.getByTestId("inbox-item")).toContainText("Original only");
  await page.getByTestId("inbox-item").click();
  await expect(page.getByText("The body repeats the headline. Summarization skipped.")).toBeVisible();
  await expect(page.getByText("Summary", { exact: true })).toHaveCount(0);
});

test("shows only a verbatim review passage and separates it from the summary", async ({ page }) => {
  const passage = "The root cause was a missing transaction between two writes.";
  const article = { ...ITEMS[0], status: "read", content: passage + " Details follow.",
    review: { labels: ["release", "lesson"], skipped: false, reason: null, excerpt: passage, thin: false } };
  await page.route("**/api/items/item_1", (r) => r.fulfill({ json: article }));
  await page.goto("/inbox");
  await page.getByTestId("inbox-item").first().click();
  await page.getByText("Passage to review").click();
  await expect(page.locator("blockquote")).toHaveText(passage);
  article.review.excerpt = "Unsupported text";
  await page.reload();
  await page.getByTestId("inbox-item").first().click();
  await expect(page.getByText("Lesson", { exact: true })).toBeVisible();
  await expect(page.getByText("Passage to review")).toHaveCount(0);
});

test("save a cited candidate, verify it, search, revisit the source and remove only the unit", async ({ page }) => {
  const excerpt = "Reusing a request ID prevents duplicate orders.";
  const article = { ...ITEMS[0], status: "read", content: "🙂 Context. " + excerpt,
    review: { labels: ["lesson"], skipped: false, reason: null, excerpt, thin: false } };
  await page.route("**/api/items/item_1", (route) => route.fulfill({ json: article }));
  let saved: Record<string, unknown> | null = null;
  await page.route("**/api/units**", (route) => {
    const request = route.request();
    if (request.method() === "GET") {
      if (request.url().endsWith("/problems")) return route.fulfill({ json: [] });
      const params = new URL(request.url()).searchParams;
      const visible = saved && (!params.has("state") || params.get("state") === saved.state)
        && (!params.has("kind") || params.get("kind") === saved.kind)
        && String(saved.problem).includes(params.get("q") ?? "");
      return route.fulfill({ json: visible ? [saved] : [] });
    }
    if (request.method() === "DELETE") {
      expect(request.url()).toContain("revision=2");
      saved = null;
      return route.fulfill({ json: { ok: true } });
    }
    const draft = request.postDataJSON();
    expect(draft.quote).toBe(excerpt);
    expect(draft.itemId).toBe(article.id);
    saved = { ...draft, id: "example", sourceName: article.sourceName, articleTitle: article.titleEn,
      updatedAt: "2026-12-16T12:00:00Z", revision: (draft.revision ?? 0) + 1 };
    return route.fulfill({ json: saved });
  });
  await page.goto("/knowledge");
  await page.getByRole("button", { name: "Browse article summaries" }).click();
  await page.getByRole("button", { name: article.titleEn }).click();
  await page.getByRole("button", { name: "Create unit" }).click();
  const form = page.getByRole("dialog");
  await form.getByLabel("Title").fill("Idempotent retries");
  await form.getByLabel("Core claim").fill("Keep the same ID on retries.");
  await form.getByText("Add context", { exact: false }).click();
  await form.getByLabel("Problem").fill("duplicate orders");
  await form.getByLabel("Exact quote", { exact: false }).fill("made up");
  await expect(form.getByRole("button", { name: "Save candidate" })).toBeDisabled();
  await form.getByLabel("Exact quote", { exact: false }).fill(excerpt);
  await form.getByRole("button", { name: "Save candidate" }).click();
  await expect(page.getByText("Saved to library")).toBeVisible();
  await page.getByRole("button", { name: "Knowledge units", exact: true }).click();
  await page.getByRole("button", { name: "Edit and review" }).click();
  await form.getByRole("checkbox").check();
  await form.getByRole("button", { name: "Confirm and save" }).click();
  await page.getByLabel("Review status").selectOption("confirmed");
  await page.getByLabel("Type", { exact: true }).selectOption("lesson");
  await page.getByLabel("Filter knowledge units").fill("duplicate");
  await expect(page.getByRole("article")).toContainText("Idempotent retries");
  await page.getByRole("button", { name: /Locate passage/ }).click();
  await expect(page.locator("mark")).toHaveText(excerpt);
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("button", { name: "Confirm deletion" }).click();
  await expect(page.getByRole("article")).toHaveCount(0);
  await expect(page.locator("mark")).toHaveText(excerpt);
});

test("follow a question, collect local evidence and return to its units after reload", async ({ page }) => {
  const question = "How do we test retries?";
  const article = { ...ITEMS[0], status: "read", content: "Reuse the request ID across retries." };
  let asked = false;
  let request: Record<string, unknown> | undefined;
  let unit: Record<string, unknown> | undefined;
  await page.route("**/api/qa", (r) => { asked = true; return r.abort(); });
  await page.route("**/api/items/item_1", (r) => r.fulfill({ json: article }));
  await page.route("**/api/questions", (r) => {
    if (r.request().method() === "POST") {
      request = r.request().postDataJSON();
      expect(request).toMatchObject({ question, semantic: false, generate: false });
      return r.fulfill({ json: { id: "q" } });
    }
    return r.fulfill({ json: request ? [{ id: "q", request, newCount: 0 }] : [] });
  });
  await page.route("**/api/qa/timeline?*", (r) => {
    expect(r.request().postDataJSON()).toMatchObject({ question, semantic: false, generate: false });
    return r.fulfill({ json: { evidence: [{ itemId: article.id, title: "Retry article",
      excerpt: article.content, sourceName: article.sourceName, origin: "content", url: article.url }], hasMore: false } });
  });
  await page.route("**/api/units**", (r) => {
    if (r.request().url().endsWith("/problems")) {
      return r.fulfill({ json: unit ? [{ problem: question, candidates: 1, confirmed: 0 }] : [] });
    }
    if (r.request().method() === "POST") {
      unit = { ...r.request().postDataJSON(), sourceName: article.sourceName, articleTitle: article.title,
        revision: 1, id: "unit", updatedAt: "2026-12-16T00:00:00Z" };
      return r.fulfill({ json: unit });
    }
    const selected = new URL(r.request().url()).searchParams.get("problem");
    return r.fulfill({ json: selected === question && unit ? [unit] : [] });
  });
  await page.goto("/knowledge");
  await page.getByRole("button", { name: "New question" }).click();
  await page.getByRole("textbox", { name: "New question" }).fill(question);
  await page.getByRole("button", { name: "Save question" }).click();
  await page.getByRole("button", { name: "Find local evidence" }).click();
  await page.getByRole("button", { name: "Retry article" }).click();
  await page.getByRole("button", { name: "Create unit" }).click();
  const editor = page.getByRole("dialog");
  await expect(editor.getByLabel("Problem")).toHaveValue(question);
  await editor.getByLabel("Title").fill("Replayed requests");
  await editor.getByLabel("Core claim").fill("Test a repeated request.");
  await editor.getByLabel("Original text").selectText();
  await editor.getByRole("button", { name: "Use selected text" }).click();
  await editor.getByRole("button", { name: "Save candidate" }).click();
  await expect(page.getByText("Saved to library")).toBeVisible();
  await page.goto("/ask");
  await page.getByRole("button", { name: "Methods and lessons" }).click();
  await expect(page.getByRole("article")).toContainText("Replayed requests");
  await expect(page.getByText(/1 to review for this question/)).toBeVisible();
  expect(asked).toBe(false);
});

test("compare conflicting entries, undo a link and restore a revision", async ({ page }) => {
  const first = { id: "base", itemId: "item_1", title: "Retry policy", kind: "method", state: "confirmed",
    sourceName: "Source A", articleTitle: "Request handling", claim: "Allow 3 retries", conditions: "Test",
    problem: "Retries", quote: "Three attempts", updatedAt: "2026-12-16T00:00:00Z", revision: 2, historyCount: 1 };
  const peer = { ...first, id: "peer", sourceName: "Source B", claim: "Allow 5 retries", revision: 1, title: "Retry limits" };
  const old = { ...first, revision: 1, claim: "Allow 2 retries" };
  let linked = false;
  let restored = false;
  await page.route("**/api/units**", (r) => {
    const url = new URL(r.request().url());
    if (url.pathname.endsWith("/problems")) return r.fulfill({ json: [] });
    if (url.pathname.endsWith("/links")) {
      expect(r.request().postDataJSON()).toEqual({ baseRevision: 2, peerRevision: 1, peer: "peer", relation: "conflict" });
      linked = true;
      return r.fulfill({ json: { id: "link" } });
    }
    if (url.pathname.endsWith("/links/link") && r.request().method() === "DELETE") {
      linked = false;
      return r.fulfill({ json: { ok: true } });
    }
    if (url.pathname.endsWith("/restore/1")) {
      expect(url.searchParams.get("revision")).toBe("2");
      restored = true;
      return r.fulfill({ json: { ...old, revision: 3 } });
    }
    if (url.pathname.endsWith("/review")) return r.fulfill({ json: {
      history: restored ? [first, old] : [old], supportingSources: 1,
      comparisons: [{ unit: peer, suggestion: "conflict", stale: false,
        link: linked ? { id: "link", base: first.id, relation: "conflict" } : null }],
    } });
    return r.fulfill({ json: [{ ...(restored ? { ...old, revision: 3 } : first), possibleConflict: !linked, disputed: linked }] });
  });
  await page.goto("/knowledge");
  await page.getByRole("button", { name: /Possible conflict/ }).click();
  await expect(page.getByText(peer.claim)).toBeVisible();
  await page.getByLabel("How does this entry relate to the current claim?").selectOption("conflict");
  await page.getByRole("button", { name: "Confirm link" }).click();
  await expect(page.getByText("Disputed", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Remove link" }).click();
  await expect(page.getByText("Disputed", { exact: true })).not.toBeVisible();
  await page.getByRole("button", { name: /Revision history/ }).click();
  await page.locator("summary").filter({ hasText: "Revision 1" }).click();
  await expect(page.getByText("Now · Allow 3 retries")).toBeVisible();
  await page.getByRole("button", { name: "Restore this version" }).click();
  await page.getByRole("button", { name: "Confirm restore" }).click();
  await expect(page.getByText("Current revision 3")).toBeVisible();
  await expect(page.getByRole("article").locator("> p").first()).toHaveText(old.claim);
});

test("knowledge answers cite the exact passage and refresh locally after correction", async ({ page }) => {
  const question = "How do we retry?";
  const quote = "Keep the same request identifier.";
  const article = { ...ITEMS[0], status: "read", content: "Context. " + quote };
  const unit = { id: "note", itemId: article.id, title: "Retry policy", kind: "method", problem: question,
    state: "confirmed", sourceName: article.sourceName, articleTitle: article.titleEn, claim: "Retry with the same ID.",
    practice: "Record the request ID.", conditions: "For one operation", limitations: "Expires tomorrow",
    principle: "", nature: "statement", revision: 2, usable: true, exactProblem: true, quote, day: "2026-12-16" };
  let queries = 0;
  await page.route("**/api/items/item_1", (r) => r.fulfill({ json: article }));
  await page.route("**/api/qa", (r) => {
    const request = r.request().postDataJSON();
    if (++queries > 1) expect(request).toMatchObject({ generate: false, semantic: false });
    return r.fulfill({ json: { request, observedAt: String(queries), status: "evidence",
      reason: "confirmedUnits", unitEvidence: [unit], claims: [], disagreements: [], evidence: [] } });
  });
  await page.route("**/api/units/note", (r) => {
    const draft = r.request().postDataJSON();
    expect(draft.revision).toBe(2);
    unit.claim = draft.claim;
    unit.revision++;
    return r.fulfill({ json: unit });
  });
  await page.route("**/api/units/note/review?*", (r) => r.fulfill({
    json: { comparisons: [], history: [], supportingSources: 1 },
  }));
  await page.goto("/ask");
  await page.getByRole("textbox", { name: "Question", exact: true }).fill(question);
  await page.getByRole("button", { name: "Ask Prism" }).click();
  const card = page.getByTestId("unit-answer");
  await expect(card).toContainText("Revision 2");
  await expect(card).toContainText(unit.conditions);
  await card.getByRole("button", { name: "Links and history" }).click();
  await expect(card.getByText("Compare sources")).toBeVisible();
  await card.getByRole("button", { name: /Locate passage/ }).click();
  await expect(page.locator("mark")).toHaveText(quote);
  await card.getByRole("button", { name: "Review and correct" }).click();
  await page.getByTestId("unit-claim").fill("Use one ID per operation.");
  await page.getByTestId("unit-save").click();
  await expect(card).toContainText("Revision 3");
  await expect(card).toContainText("Use one ID per operation.");
  expect(queries).toBe(2);
});

test("quick notes stay local, preserve Markdown and keep a conflicting draft", async ({ page }) => {
  const body = "# Private example\n- offline\n```js\n  test()\n```";
  const time = "2026-12-16T00:00:00Z";
  const notes: Record<string, unknown>[] = [];
  await page.route("**/api/notes**", async route => {
    const req = route.request();
    if (req.method() === "POST") {
      notes.push({ ...req.postDataJSON(), id: "abc", author: "user", revision: 1, createdAt: time, updatedAt: time });
      return route.fulfill({ json: notes[0], status: 201 });
    }
    if (req.method() === "PUT") {
      expect(req.postDataJSON().revision).toEqual(1);
      return route.fulfill({ status: 409, json: { detail: { ...notes[0], revision: 2, body: "Other edit" } } });
    }
    return route.fulfill({ json: notes });
  });
  await page.goto("/inbox");
  await page.getByRole("button", { name: "Quick note" }).click();
  await page.getByLabel("Body (Markdown)").fill(body);
  await page.getByRole("button", {name: "Save", exact: true}).click();
  await expect(page.getByText(/Saved to Private/)).toBeVisible();
  await page.goto("/knowledge");
  await page.getByRole("button", { name: /Private notes/ }).click();
  await page.getByLabel("Filter notes and summaries").fill("Private");
  await page.waitForResponse(r => r.url().includes("/api/notes?q=Private"));
  await page.getByRole("button", {name: /Private example/}).click();
  await expect(page.getByRole("heading", {name: "Private example"})).toBeVisible();
  await page.getByRole("button", {name: "Edit", exact: true}).click();
  await expect(page.getByLabel("Body (Markdown)")).toHaveValue(body);
  await page.getByLabel("Body (Markdown)").fill("My draft");
  await page.getByRole("button", {name: "Save", exact: true}).click();
  await expect(page.getByText("Other edit", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Body (Markdown)")).toHaveValue("My draft");
  await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Keep draft" }).click();
  notes[0] = { ...notes[0], body: "Other edit", revision: 2 };
  await page.reload();
  await page.getByRole("button", { name: /Private notes/ }).click();
  await page.getByRole("button", { name: /Other edit/ }).click();
  await expect(page.getByLabel("Body (Markdown)")).toHaveValue("My draft");
  await expect(page.getByRole("button", { name: "Save as new note" })).toBeVisible();
  await page.getByRole("button", { name: "Save as new note" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(notes[0].body).toBe("Other edit");
  expect(notes[1].body).toBe("My draft");
  await page.getByRole("link", { name: /Inbox/ }).click();
  await expect(page.getByLabel("Filter inbox")).toHaveValue("");
});

test("admitting an Agent record leaves confirmation as a separate user action", async ({ page }) => {
  const now = "2026-12-16T00:00:00Z";
  const row = {
    id: "r", revision: 1, author: "Build client", agentId: "client-id", projectId: "p", mode: "pending",
    state: "pending", createdAt: now, reviewedAt: "", confirmedAt: "",
    content: { task: "Release", body: "Try a clean installation", verification: "macOS only" },
  };
  await page.route("**/api/agents", r => r.fulfill({ json: { projects: [{ id: "p", name: "Sample" }], grants: [] } }));
  await page.route("**/api/agent-records**", r => {
    const url = new URL(r.request().url());
    if (r.request().method() === "POST") {
      if (url.pathname.endsWith("/accept")) {
        row.state = "accepted";
        row.reviewedAt = now;
      } else if (url.pathname.endsWith("/confirm")) row.confirmedAt = now;
      return r.fulfill({ json: row });
    }
    return r.fulfill({ json: url.searchParams.get("state") === row.state ? [row] : [] });
  });
  await page.goto("/knowledge");
  await page.getByRole("button", { name: "Agent records" }).click();
  await page.getByRole("button", { name: "Pending review" }).click();
  await expect(page.getByText(/Sample · Build client/)).toBeVisible();
  await expect(page.getByText("macOS only")).toBeVisible();
  await page.getByRole("button", { name: "Admit to project" }).click();
  await expect(page.getByText("macOS only")).toHaveCount(0);
  await page.getByRole("button", { name: "Admitted" }).click();
  await expect(page.getByText("Unconfirmed")).toBeVisible();
  await page.getByRole("button", { name: "Confirm conclusion" }).click();
  await expect(page.getByText(/Confirmed by user/)).toBeVisible();
});

test("project suggestions require review and corrections retain prior versions", async ({ page }) => {
  const now = "2026-12-16T00:00:00Z";
  const first = {
    id: "demo", agentId: "agent-a", author: "Agent A", projectId: "p", mode: "direct",
    state: "accepted", revision: 1, createdAt: now, confirmedAt: now, pendingProposals: 1,
    content: { task: "Build", body: "First draft", requestId: "initial" },
  };
  const history = [first];
  const proposal = {
    id: "idea", agentId: "agent-b", author: "Agent B", revision: 1, createdAt: now,
    changes: { body: "Check on a clean system" }, state: "pending",
  };
  await page.route("**/api/agents", r => r.fulfill({ json: { projects: [{ id: "p", name: "Demo" }], grants: [] } }));
  await page.route("**/api/agent-records**", async route => {
    const req = route.request();
    if (req.url().endsWith("/history")) return route.fulfill({ json: { history, proposals: [proposal] } });
    if (req.method() === "PUT") {
      expect(req.postDataJSON()).toEqual({ revision: 2, changes: { body: "Verified on macOS" } });
      history.unshift({ ...history[0], revision: 3, content: { ...first.content, ...req.postDataJSON().changes } });
      return route.fulfill({ json: history[0] });
    }
    return route.fulfill({ json: [history[0]] });
  });
  await page.route("**/api/agent-proposals/idea/accept", route => {
    proposal.state = "accepted";
    history.unshift({ ...first, revision: 2, confirmedAt: "", pendingProposals: 0,
      content: { ...first.content, ...proposal.changes } });
    return route.fulfill({ json: proposal });
  });
  await page.goto("/knowledge");
  await page.getByRole("button", { name: "Agent records" }).click();
  await page.getByRole("button", { name: /Revisions and suggestions/ }).click();
  await expect(page.getByText(/Suggested edit · Agent B/)).toBeVisible();
  await page.getByRole("button", { name: "Apply suggestion" }).click();
  await expect(page.getByText("Build · v2")).toBeVisible();
  await expect(page.getByText("Unconfirmed", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Correct record" }).click();
  await page.getByRole("textbox", { name: "Body", exact: true }).fill("Verified on macOS");
  await page.getByRole("button", { name: "Save revision" }).click();
  await expect(page.getByText("Build · v3")).toBeVisible();
  await page.locator("summary").filter({ hasText: /^v2/ }).click();
  await expect(page.locator("details[open]")).toContainText("Check on a clean system");
});
