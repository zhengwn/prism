import { expect, test } from "@playwright/test";
import { HEALTH, installSidecarMock, ITEMS } from "./mock-sidecar";

test.beforeEach(async ({ page }) => {
  await installSidecarMock(page);
});

test("does not show a disconnected workspace during a slow start, even after skipping the guide", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("prism-guide-dismissed", "1"));
  let ready = false;
  let prematureReads = 0;
  await page.route("**/api/items**", (r) => {
    if (!ready) prematureReads++;
    return r.fulfill({ json: ITEMS });
  });
  await page.route("**/health", (r) => ready
    ? r.fulfill({ json: { ...HEALTH, itemsCount: 0 } })
    : r.abort("connectionrefused"));
  await page.clock.install();
  await page.goto("/");
  await expect(page.getByTestId("startup")).toBeVisible();
  await page.clock.fastForward(6500);
  await expect(page.getByText(/Still opening/)).toBeVisible();
  await expect(page.getByRole("navigation")).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(prematureReads).toBe(0);
  ready = true;
  await expect(page.getByTestId("inbox")).toBeVisible();
  await expect(page.getByText("Local service connected")).toBeVisible();
});

for (const delay of [6500, 31000]) {
  test(`continues startup while hidden when the service becomes ready after ${delay}ms`, async ({ page }) => {
    let ready = false;
    await page.route("**/health", (route) =>
      route.fulfill({ json: { ...HEALTH, ok: ready, itemsCount: 0 } }));
    await page.clock.install();
    const firstCheck = page.waitForResponse("**/health");
    await page.goto("/");
    await firstCheck;
    await expect(page.getByTestId("startup")).toBeVisible();
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.clock.fastForward(delay);
    await expect(page.getByRole("navigation")).toHaveCount(0);
    ready = true;
    await expect(page.getByTestId("guide")).toBeVisible({ timeout: 7000 });
    expect(await page.evaluate(() => document.visibilityState)).toBe("hidden");
  });
}

test("times out, permits retry and recovers automatically if the service starts later", async ({ page }) => {
  let ready = false;
  await page.clock.install();
  await page.route("**/health", (r) => r.fulfill({ json: { ...HEALTH, ok: ready, itemsCount: 0 } }));
  await page.goto("/");
  await expect(page.getByTestId("startup")).toBeVisible();
  await page.clock.fastForward(31000);
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("link", { name: "Open settings" })).toHaveAttribute("href", "/settings");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.clock.fastForward(31000);
  await expect(page.getByRole("alert")).toBeVisible();
  ready = true;
  await expect(page.getByTestId("guide")).toBeVisible({ timeout: 7000 });
});

test("inbox uses available width, retains filters and releases the reading pane on close", async ({ page }) => {
  await page.route("**/api/items/item_1", (r) => r.fulfill({ json: { ...ITEMS[0], status: "read" } }));
  await page.route("**/api/tags", (r) => r.fulfill({ json: [{ tag: "Research", count: 1 }] }));
  await page.route("**/api/search/status", (r) => r.fulfill({ json: { available: true, pending: 3 } }));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  const inbox = page.getByTestId("inbox");
  const row = page.getByTestId("inbox-item").first();
  await expect(row).toBeVisible();
  expect((await row.boundingBox())!.width).toBeGreaterThan(1000);
  await expect(page.getByTestId("distill-progress-bar")).toHaveCount(0);
  await page.getByTestId("toggle-filters").click();
  await page.getByTestId("tag-filter-Research").click();
  await page.getByTestId("search-mode-semantic").click();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("toggle-filters")).toContainText("Research");
  await row.click();
  await expect(page.getByTestId("detail-star-toggle")).toBeVisible();
  expect((await row.boundingBox())!.width).toBeGreaterThan(590);
  await page.setViewportSize({ width: 960, height: 600 });
  expect((await inbox.boundingBox())!.width).toBeGreaterThan(400);
  expect(await inbox.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.getByRole("button", { name: "Close", exact: true }).click();
  expect((await row.boundingBox())!.width).toBeGreaterThan(720);
  await page.getByRole("combobox", { name: "Sources" }).selectOption("src_hn");
  await expect(page.getByRole("combobox", { name: "Sources" })).toHaveValue("src_hn");
});
