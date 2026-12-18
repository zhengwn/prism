import { expect, test } from "@playwright/test";
import { HEALTH, ITEMS, SOURCES, installSidecarMock } from "./mock-sidecar";

test.use({ viewport: { width: 960, height: 600 } });
test.beforeEach(async ({ page }) => {
  await installSidecarMock(page);
});

test("the guide offers offline capture and a direct way back to the saved note", async ({ page }) => {
  const calls: string[] = [];
  const notes: Record<string, unknown>[] = [];
  page.on("request", req => {
    if (req.method() === "POST" && !req.url().endsWith("/api/notes")) calls.push(req.url());
  });
  await page.route("**/health", r => r.fulfill({ json: { ...HEALTH, itemsCount: 0, distillerConfigured: false } }));
  await page.route("**/api/sources", r => r.fulfill({ json: [] }));
  await page.route("**/api/notes**", r => {
    if (r.request().method() === "POST") {
      notes.push({ ...r.request().postDataJSON(), id: "first", revision: 1, author: "user",
        createdAt: "2026-12-18", updatedAt: "2026-12-18" });
      return r.fulfill({ json: notes[0], status: 201 });
    }
    return r.fulfill({ json: notes });
  });
  await page.goto("/");
  await expect(page.getByText("Add a source or enable an existing subscription")).toBeVisible();
  await expect(page.getByText(/starter subscriptions are enabled/)).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await page.getByRole("button", { name: "Write a note" }).click();
  await page.getByLabel("Body (Markdown)").fill("My first private note");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("link", { name: "View private notes" }).click();
  await expect(page.getByRole("button", { name: /My first private note/ })).toBeVisible();
  expect(calls).toEqual([]);
});

test("the guide keeps both paths and source controls above the fold", async ({ page }) => {
  await page.route("**/api/sources", r => r.fulfill({ json: [
    SOURCES[0], { ...SOURCES[1], id: "src_simon" }, { ...SOURCES[0], id: "src_huggingface" },
  ] }));
  await page.goto("/start");
  await expect(page.getByRole("button", { name: "Write a note" })).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("combobox", { name: "Choose an enabled source" })).toBeInViewport({ ratio: 1 });
  await expect(page.getByTestId("guide-add")).toBeInViewport({ ratio: 1 });
  await page.getByRole("button", { name: /Industry news/ }).click();
  await expect(page.getByTestId("guide-sync")).toBeInViewport();
});

test("settings navigation stays reachable and preserves unsaved edits", async ({ page }) => {
  await page.goto("/settings#model");
  await expect(page.getByTestId("provider-select")).toBeInViewport();
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  const model = page.getByTestId("provider-model");
  await model.fill("local-draft");
  for (const id of ["privacy", "backup", "service", "connections", "general", "model"]) {
    const link = nav.locator(`[href="/settings#${id}"]`);
    await expect(link).toBeInViewport();
    await link.click();
    await expect(page.locator("#" + id)).toBeInViewport();
    await expect(link).toHaveAttribute("aria-current", "location");
  }
  await expect(model).toHaveValue("local-draft");
  await nav.locator('[href="/settings#backup"]').click();
  await page.reload();
  await expect(page.locator("#backup")).toBeInViewport();
});

test("Chinese source status and channel identifier stay readable with a long title", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("prism-language", "zh"));
  await page.emulateMedia({ colorScheme: "dark" });
  await page.route("**/api/sources", r => r.fulfill({json: [{...SOURCES[0],kind:"bilibili",
    name:"机器之心 · 人工智能资讯与最新论文解读", url:"https://space.bilibili.com/31703119",
    configJson:{mid:"31703119"}},SOURCES[1]]}));
  await page.goto("/sources");
  const badge = page.getByTestId("source-bilibili-badge");
  await expect(badge).toContainText("31703119");
  for (const el of [badge, page.getByText("已启用", {exact:true}).first()]) {
    expect(await el.evaluate(e => e.clientHeight <= parseFloat(getComputedStyle(e).lineHeight) + 6)).toBe(true);
  }
  await expect(page.getByTestId("toggle-source").first()).toBeInViewport();
});

test("settings and sources stay inside the remaining pane when article details are open", async ({page}) => {
  await page.route("**/api/items/item_1", r => r.fulfill({ json: { ...ITEMS[0], status: "read" } }));
  await page.goto("/inbox");
  await page.getByTestId("inbox-item").first().click();
  await expect(page.getByTestId("detail-star-toggle")).toBeVisible();
  for (const name of ["Sources", "Settings", "Getting started"]) {
    await page.getByRole("link", { name, exact: true }).click();
    await expect(page.locator("main h2").first()).toBeVisible();
    const search = page.getByTestId("command-palette-trigger").locator("span");
    expect(await search.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await page.locator("main").evaluate(el => {
      const bounds = el.getBoundingClientRect();
      return [...el.querySelectorAll("button, input, select, a")].every(control => {
        const rect = control.getBoundingClientRect();
        return !rect.width || (rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1);
      });
    })).toBe(true);
    await expect(page.getByTestId("detail-star-toggle")).toBeVisible();
  }
});

test("empty inbox restores the guide draft without syncing or leaving the page", async ({ page }) => {
  await page.route("**/api/items**", r => r.fulfill({ json: [] }));
  await page.goto("/start");
  await page.getByRole("button", { name: "Write a note" }).click();
  await page.getByLabel("Body (Markdown)").fill("Offline draft");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Keep draft" }).click();
  await page.getByRole("button", { name: "Skip guide" }).click();
  await page.getByRole("button", { name: "Write a note" }).click();
  await expect(page.getByLabel("Body (Markdown)")).toHaveValue("Offline draft");
  await expect(page).toHaveURL(/\/inbox$/);
});

test("keyboard navigation and scrolling reflect the active settings section", async ({ page }) => {
  await page.goto("/settings");
  const privacy = page.locator('a[href="/settings#privacy"]');
  await privacy.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#privacy")).toBeFocused();
  await expect(privacy).toHaveAttribute("aria-current", "location");
  await page.locator("#service").evaluate(el => el.scrollIntoView());
  await expect(page.locator('a[href="/settings#service"]')).toHaveAttribute("aria-current", "location");
  await expect(privacy).toBeInViewport();
});

test("the guide observes a completed local sync even while the window is hidden", async ({ page }) => {
  const job = { jobId: "compact", status: "running", sourcesTotal: 1, sourcesDone: 0, itemsNew: 0 };
  let polls = 0;
  await page.route("**/api/sync/src_hn", route => route.fulfill({ json: job }));
  await page.route("**/api/sync/compact", route => route.fulfill({
    json: ++polls === 1 ? job : { ...job, status: "done", sourcesDone: 1 },
  }));
  await page.route("**/api/items?*", route => route.fulfill({ json: [] }));
  await page.goto("/start");
  await page.getByRole("button", { name: /Industry news/ }).click();
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.getByTestId("guide-sync").click();
  await expect(page.getByText(/No reports were found/)).toBeVisible();
  expect(polls).toBeGreaterThanOrEqual(2);
});
