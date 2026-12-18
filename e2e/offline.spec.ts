import { expect, test, type Page } from "@playwright/test";
import { HEALTH, ITEMS, installSidecarMock } from "./mock-sidecar";

const counts = { queued: 0, running: 0, done: 0, failed: 0, cancelled: 0 };
const status = {
  distill: counts, embed: counts, pausedSources: [], dailyLimit: 0, used: 0,
  configured: false, vectorsAvailable: false, keyInvalid: false,
};
const choices = { distillation: true, answers: true, vectors: true, webhooks: true };
const original = { ...ITEMS[0], status: "read", distilledAt: null, summary: null, summaryEn: null,
  summaryZh: null, content: "Original offline passage." };
const request = { question: "Offline passage", semantic: true, generate: true, language: "en",
  fromDay: null, toDay: null, tag: null, sourceId: null, eventId: null, limit: 10 };

test.beforeEach(async ({ page }) => {
  await installSidecarMock(page);
  await page.route("**/health", r => r.fulfill({ json: { ...HEALTH, distillerConfigured: false } }));
  await page.route("**/api/processing", r => r.fulfill({ json: status }));
  await page.route("**/api/items**", r => r.fulfill({ json: [original] }));
  await page.route("**/api/items/item_1", r => r.fulfill({ json: original }));
  await page.route("**/api/qa", r => r.fulfill({ json: {
    request: r.request().postDataJSON(), status: "insufficient", reason: "noMatches",
    evidence: [], unitEvidence: [], claims: [], disagreements: [], semanticUsed: false,
    observedAt: "2026-12-18T00:00:00Z",
  } }));
});

async function localSearch(page: Page) {
  const semantic = page.getByLabel("Include semantic matches");
  const generation = page.getByLabel("Generate a cited answer");
  for (const check of [semantic, generation]) {
    await expect(check).toBeDisabled();
    await expect(check).not.toBeChecked();
  }
  const sent = page.waitForRequest("**/api/qa");
  await page.getByRole("button", { name: "Find evidence" }).click();
  expect((await sent).postDataJSON()).toMatchObject({ question: request.question, semantic: false, generate: false });
  await expect(page.getByText("Insufficient evidence")).toBeVisible();
}

test("without a model, saved originals are readable and setup goes straight to the provider", async ({ page }) => {
  await page.route("**/api/distill/pending-count", r => r.fulfill({json:{pending:1}}));
  await page.goto("/inbox");
  await expect(page.getByTestId("inbox-item")).toContainText("Original saved");
  await page.getByTestId("inbox-item").click();
  await expect(page.getByText(original.content)).toBeVisible();
  await expect(page.getByText("Summary pending")).toHaveCount(0);
  await page.getByRole("link", {name:"Model settings"}).first().click();
  await expect(page.getByTestId("provider-select")).toBeInViewport();
  await expect(page.getByTestId("redistill-pending")).toBeDisabled();
  await page.getByRole("link", {name:"Knowledge", exact:true}).click();
  await page.getByRole("button", {name:/Private notes/}).click();
  await expect(page.getByRole("main").getByText("Original saved", { exact: true })).toBeVisible();
});

test("a saved online question cannot bypass local mode", async ({ page }) => {
  await page.route("**/api/questions", r => r.fulfill({json:[{id:"old",request,newCount:0}]}));
  const revisits: string[] = [];
  page.on("request", r => { if (r.url().endsWith("/old/ask")) revisits.push(r.url()); });
  await page.goto("/ask");
  await page.getByRole("button", {name:request.question,exact:true}).click();
  await localSearch(page);
  expect(revisits).toEqual([]);
});

test("privacy restrictions override configured providers", async ({ page }) => {
  await page.route("**/health", r => r.fulfill({json:HEALTH}));
  await page.route("**/api/processing", r => r.fulfill({json:{...status,configured:true,vectorsAvailable:true}}));
  await page.route("**/api/settings/privacy", r => r.fulfill({json:{...choices,distillation:false,answers:false,vectors:false}}));
  await page.goto("/inbox");
  await expect(page.getByTestId("inbox-item")).toContainText("Original saved");
  await page.getByRole("link", {name:"Ask",exact:true}).click();
  await page.getByTestId("qa-question").fill(request.question);
  await localSearch(page);
});

test("losing network access keeps local evidence available without re-enabling model calls", async ({ page }) => {
  await page.route("**/health", r => r.fulfill({json:HEALTH}));
  await page.route("**/api/processing", r => r.fulfill({json:{...status,configured:true,vectorsAvailable:true}}));
  await page.route("**/api/search/status", r => r.fulfill({json:{available:true,indexed:2}}));
  await page.goto("/ask");
  await expect(page.getByLabel("Generate a cited answer")).toBeChecked();
  await expect(page.getByLabel("Include semantic matches")).toBeChecked();
  await page.getByTestId("qa-question").fill(request.question);
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await localSearch(page);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByLabel("Generate a cited answer")).toBeEnabled();
  await expect(page.getByLabel("Generate a cited answer")).not.toBeChecked();
  await expect(page.getByLabel("Include semantic matches")).not.toBeChecked();
});

for (const [label, override] of [
  ["invalid key", { keyInvalid: true }],
  ["exhausted daily limit", { dailyLimit: 1, used: 1 }],
] as const) {
  test(`local evidence still works with an ${label}`, async ({ page }) => {
    await page.route("**/health", r => r.fulfill({ json: HEALTH }));
    await page.route("**/api/processing", r => r.fulfill({ json: { ...status, configured: true, ...override } }));
    await page.goto("/ask");
    await expect(page.getByText(label === "invalid key" ? /key was rejected/ : /Daily model limit reached/)).toBeVisible();
    await page.getByTestId("qa-question").fill(request.question);
    await localSearch(page);
  });
}

test("a disconnected Sidecar is different from offline reading", async ({ page }) => {
  await page.route("**/health", r => r.abort("connectionrefused"));
  await page.goto("/ask");
  await page.getByTestId("qa-question").fill(request.question);
  await expect(page.getByRole("link", { name: "Local service settings" })).toBeVisible();
  await expect(page.getByTestId("qa-submit")).toBeDisabled();
  await expect(page.getByText(/Local keyword search only/)).toHaveCount(0);
});

test("offline inbox falls back to keyword search and does not send typed text on reconnect", async ({ page }) => {
  await page.route("**/api/search/status", r => r.fulfill({ json: { available: true, indexed: 2 } }));
  await page.route("**/api/processing", r => r.fulfill({ json: { ...status, vectorsAvailable: true } }));
  const calls: string[] = [];
  page.on("request", r => { if (r.url().includes("/api/search/semantic")) calls.push(r.url()); });
  await page.goto("/inbox");
  await page.getByTestId("toggle-filters").click();
  await page.getByTestId("search-mode-semantic").click();
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await expect(page.getByText(/Offline\. Saved articles/)).toBeVisible();
  const local = page.waitForRequest(r => r.url().includes("/api/items?") && new URL(r.url()).searchParams.get("q") === "offline");
  await page.getByTestId("page-filter").fill("offline");
  await local;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByTestId("search-mode-keyword")).toHaveAttribute("aria-pressed", "true");
  expect(calls).toEqual([]);
});

test("a failed semantic query can be retried locally without losing the filter", async ({ page }) => {
  await page.route("**/api/search/status", r => r.fulfill({ json: { available: true, indexed: 2 } }));
  await page.route("**/api/processing", r => r.fulfill({ json: { ...status, vectorsAvailable: true } }));
  let calls = 0;
  await page.route("**/api/search/semantic**", r => {
    calls++;
    return r.fulfill({ status: 503, json: { detail: "Unavailable" } });
  });
  await page.goto("/inbox");
  await page.getByTestId("toggle-filters").click();
  await page.getByTestId("search-mode-semantic").click();
  await page.getByTestId("page-filter").fill("passage");
  await page.getByRole("button", { name: "Use local keyword search" }).click();
  await expect(page.getByTestId("page-filter")).toHaveValue("passage");
  await expect(page.getByTestId("inbox-item")).toBeVisible();
  expect(calls).toBe(1);
});

test("vector-only setup starts local and requires an explicit choice for semantic search", async ({ page }) => {
  await page.route("**/api/search/status", r => r.fulfill({ json: { available: true, indexed: 2 } }));
  await page.route("**/api/processing", r => r.fulfill({ json: { ...status, vectorsAvailable: true } }));
  await page.goto("/ask");
  const matches = page.getByLabel("Include semantic matches");
  await expect(matches).toBeEnabled();
  await expect(matches).not.toBeChecked();
  await expect(page.getByLabel("Generate a cited answer")).toBeDisabled();
  await page.getByTestId("qa-question").fill(request.question);
  await matches.check();
  await expect(page.getByText(/No answer will be generated/)).toBeVisible();
  const sent = page.waitForRequest("**/api/qa");
  await page.getByTestId("qa-submit").click();
  expect((await sent).postDataJSON()).toMatchObject({ semantic: true, generate: false });
});

test("Chinese offline status at minimum width offers local reading and notes", async ({ page }) => {
  await page.setViewportSize({width:960,height:600});
  await page.emulateMedia({ colorScheme: "dark" });
  await page.addInitScript(() => localStorage.setItem("prism-language", "zh"));
  await page.goto("/inbox");
  await expect(page.getByTestId("inbox-item")).toContainText("原文已保存");
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await expect(page.getByText(/当前离线/)).toBeVisible();
  await page.getByRole("button", { name: "随手记", exact: true }).click();
  await expect(page.getByLabel("正文（Markdown）")).toBeEditable();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(960);
});
