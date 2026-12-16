import { test, expect } from "@playwright/test";
import { installSidecarMock, HEALTH, ITEMS } from "./mock-sidecar";

test.beforeEach(async ({ page }) => {
  await installSidecarMock(page);
});

test("an existing library starts in the inbox and can reopen the guide", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/inbox$/);
  await page.getByRole("link", { name: "Getting started" }).click();
  await expect(page.getByTestId("guide")).toBeVisible();
  await page.getByRole("button", { name: "Skip guide" }).click();
  await page.route("**/health", (r) => r.fulfill({ json: { ...HEALTH, itemsCount: 0 } }));
  await page.goto("/");
  await expect(page).toHaveURL(/\/inbox$/);
});

test("new user can collect, open a brief, find local evidence and save a backup without a key", async ({ page }) => {
  const item = { ...ITEMS[0], sourceId: "src_new", sourceName: "My RSS", distilledAt: null, titleZh: null };
  await page.route("**/health", (r) => r.fulfill({ json: { ...HEALTH, itemsCount: 0, distillerConfigured: false } }));
  await page.route("**/api/items?*", (r) => r.fulfill({ json: [item] }));
  await page.route("**/api/briefs/**", (r) => r.fulfill({ json: {
    day: "2026-07-09", topics: [], total: 1, events: [{
      eventId: "event", kind: "new", articles: [{ ...item, itemId: item.id, title: item.titleEn }],
    }],
  } }));
  await page.route("**/api/qa", (r) => r.fulfill({ json: {
    status: "evidence", evidence: [{ ...item, itemId: item.id, excerpt: "Local test passage" }],
  } }));
  await page.route("**/api/backups", (r) => r.fulfill({ json: { path: "/test/prism-backup.json" } }));
  await page.goto("/");
  await page.getByTestId("guide-add").click();
  await page.getByTestId("add-source-name").fill("My RSS");
  await page.getByTestId("add-source-url").fill("https://example.org/feed");
  await page.getByTestId("add-source-submit").click();
  const sync = page.waitForRequest("**/api/sync/src_new");
  await page.getByTestId("guide-sync").click();
  await sync;
  await page.getByTestId("guide-read").click();
  await expect(page.getByText("New event", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Original" })).toHaveAttribute("href", item.url);
  await page.getByTestId("guide-check").click();
  const request = page.waitForRequest("**/api/qa");
  await page.getByTestId("guide-find").click();
  expect((await request).postDataJSON()).toMatchObject({ sourceId: "src_new", generate: false, semantic: false });
  await expect(page.getByText("Local test passage")).toBeVisible();
  await page.getByTestId("guide-protect").click();
  await page.getByTestId("guide-backup").click();
  await expect(page.getByText(/prism-backup.json/)).toBeVisible();
  await page.getByTestId("guide-finish").click();
  await expect(page).toHaveURL(/\/inbox$/);
});

test("an empty sync permits changing subscriptions, privacy controls persist", async ({ page }) => {
  await page.route("**/api/items?*", (r) => r.fulfill({ json: [] }));
  await page.goto("/start");
  await page.getByRole("button", { name: /Industry news/ }).click();
  await page.getByTestId("guide-sync").click();
  await expect(page.getByText(/No reports were found/)).toBeVisible();
  await page.getByRole("button", { name: "Change source" }).click();
  await expect(page.getByTestId("guide-add")).toBeVisible();
  await page.goto("/settings");
  const toggle = page.getByRole("switch", { name: "Online distillation" });
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await page.reload();
  await expect(toggle).not.toBeChecked();
  await expect(page.getByRole("switch", { name: "Webhook delivery" })).toBeChecked();
});
