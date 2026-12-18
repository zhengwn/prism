import { expect, test } from "@playwright/test";
import { installSidecarMock, ITEMS } from "./mock-sidecar";

test.beforeEach(async ({ page }) => {
  await installSidecarMock(page);
});

test("global search from settings opens a local note without filtering the inbox", async ({ page }) => {
  const remoteSearches: string[] = [];
  page.on("request", request => {
    if (/semantic|embeddings|\/api\/qa/.test(request.url())) remoteSearches.push(request.url());
  });
  await page.route("**/api/notes**", r => r.fulfill({ json: [{
    id: "n1", title: "Personal memo", body: "PrismLocalCase", tags: [], materials: [], extensions: {},
    project: "", problem: "", practice: "", conditions: "", result: "", revision: 1,
    createdAt: "2026-01-01", updatedAt: "2026-01-01",
  }] }));
  await page.goto("/settings");
  await expect(page.locator("header input")).toHaveCount(0);
  await page.getByRole("button", { name: "Global search", exact: true }).click();
  await page.getByTestId("command-palette-input").fill("PrismLocalCase");
  await page.getByRole("button", { name: /Personal memo/ }).click();
  await expect(page.getByRole("dialog")).toContainText("PrismLocalCase");
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/settings$/);
  await page.getByRole("link", { name: "Inbox" }).click();
  await expect(page.getByLabel("Filter inbox")).toHaveValue("");
  expect(remoteSearches).toEqual([]);
});

test("inbox and briefs have independent filters and clearing an empty result restores the list", async ({ page }) => {
  await page.route("**/api/items**", route => route.fulfill({
    json: new URL(route.request().url()).searchParams.get("q") ? [] : ITEMS,
  }));
  await page.goto("/inbox");
  const inbox = page.getByLabel("Filter inbox");
  await inbox.fill("no-such-item");
  await expect(page.getByRole("button", { name: "Clear all filters" })).toBeVisible();
  await page.getByRole("link", { name: "Briefs" }).click();
  const briefs = page.getByLabel("Filter events");
  await expect(briefs).toHaveValue("");
  await briefs.fill("event");
  await page.getByRole("link", { name: "Inbox" }).click();
  await expect(inbox).toHaveValue("no-such-item");
  await page.getByRole("button", { name: "Clear all filters" }).click();
  await expect(inbox).toHaveValue("");
  await expect(page.getByTestId("inbox-item").first()).toBeVisible();
});

test("library tabs keep separate queries and Escape clears only the current one", async ({ page }) => {
  await page.goto("/knowledge");
  const filter = page.getByTestId("page-filter");
  await filter.fill("unit");
  await page.getByRole("button", { name: /Private notes/ }).click();
  await expect(filter).toHaveValue("");
  await filter.fill("personal");
  await page.getByRole("button", { name: "Agent records", exact: true }).click();
  await expect(filter).toHaveValue("");
  await page.getByRole("button", { name: /Private notes/ }).click();
  await expect(filter).toHaveValue("personal");
  await filter.press("Escape");
  await expect(filter).toHaveValue("");
  await page.getByRole("button", { name: "Knowledge units", exact: true }).click();
  await expect(filter).toHaveValue("unit");
});

test("selecting a global source clears old inbox constraints without carrying over the command", async ({ page }) => {
  await page.goto("/inbox");
  await page.getByLabel("Filter inbox").fill("old keyword");
  await page.getByRole("button", { name: "Starred", exact: true }).click();
  await page.keyboard.press("ControlOrMeta+KeyK");
  await page.getByTestId("command-palette-input").fill("Simon");
  await page.locator('[data-command-item="src-src_simonw"]').click();
  await expect(page.getByLabel("Filter inbox")).toHaveValue("");
  await expect(page.getByRole("button", { name: "All", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("combobox", { name: "Sources" })).toHaveValue("src_simonw");
});

test("a global unit opens the exact passage and keeps the current page", async ({ page }) => {
  const quote = "Retry the same ID";
  await page.route("**/api/items/item_1", r => r.fulfill({
    json: { ...ITEMS[0], status: "read", content: "Context. " + quote },
  }));
  await page.route("**/api/units?**", r => r.fulfill({
    json: [{ id: "retry", itemId: "item_1", title: "Idempotency", quote }],
  }));
  await page.goto("/sources");
  await page.getByTestId("command-palette-trigger").click();
  await page.getByTestId("command-palette-input").fill("Retry");
  await page.locator('[data-command-item="unit-retry"]').click();
  await expect(page.locator("mark")).toHaveText(quote);
  await expect(page).toHaveURL(/\/sources$/);
});

test("Chinese filters fit the minimum window and can be cleared without opening global search", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("prism-language", "zh"));
  await page.setViewportSize({ width: 960, height: 600 });
  await page.emulateMedia({ colorScheme: "dark" });
  for (const route of ["inbox", "briefs", "knowledge"]) {
    await page.goto("/" + route);
    await expect(page.getByRole("button", { name: "全局搜索" })).toBeVisible();
    const filter = page.getByTestId("page-filter");
    await filter.fill("测试");
    await page.getByRole("button", { name: "清空筛选词" }).click();
    await expect(filter).toHaveValue("");
    await expect(filter).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(960);
    await expect(page.getByTestId("command-palette")).toHaveCount(0);
  }
});

test("resetting the knowledge unit filters clears both text and review status", async ({ page }) => {
  await page.goto("/knowledge");
  const status = page.getByLabel("Review status");
  await status.selectOption("confirmed");
  await page.getByLabel("Filter knowledge units").fill("unmatched");
  await page.getByRole("button", { name: "Clear all filters" }).click();
  await expect(status).toHaveValue("");
  await expect(page.getByLabel("Filter knowledge units")).toHaveValue("");
});

test("a failed library search keeps article results available and reports partial failure", async ({ page }) => {
  await page.route("**/api/notes**", route => route.fulfill({ status: 503, json: {} }));
  await page.goto("/ask");
  await page.getByTestId("command-palette-trigger").click();
  await page.getByTestId("command-palette-input").fill("open-source");
  const palette = page.getByTestId("command-palette");
  await expect(palette.getByRole("alert")).toContainText("Some results");
  await expect(palette.locator('[data-command-item="item-item_1"]')).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
});
