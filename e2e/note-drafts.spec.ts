import { expect, test, type Page } from "@playwright/test";
import { HEALTH, installSidecarMock } from "./mock-sidecar";

const body = (page: Page) => page.getByLabel("Body (Markdown)");
const click = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).click();

test.beforeEach(async ({ page }) => {
  await installSidecarMock(page);
  await page.goto("/inbox");
  await click(page, "Quick note");
});

test("protects incomplete notes and restores details without writing to the library", async ({ page }) => {
  const writes: string[] = [];
  page.on("request", req => { if (req.method() !== "GET" && req.url().includes("/api/notes")) writes.push(req.method()); });
  await body(page).fill("Local only");
  await page.getByText("Details and sources (optional)").click();
  await page.getByLabel("Tags (comma-separated)").fill("one，two, ");
  await click(page, "Add material");
  await page.getByLabel("Original text").fill("Excerpt");
  await page.keyboard.press("Escape");
  await click(page, "Continue editing");
  await expect(body(page)).toHaveValue("Local only");
  await click(page, "Close");
  await click(page, "Keep draft");
  await page.reload();
  await click(page, "Quick note");
  await expect(body(page)).toHaveValue("Local only");
  await page.getByText("Details and sources (optional)").click();
  await expect(page.getByLabel("Tags (comma-separated)")).toHaveValue("one，two, ");
  await expect(page.getByLabel("Original text")).toHaveValue("Excerpt");
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await click(page, "Close");
  await click(page, "Discard draft");
  await click(page, "Quick note");
  await expect(body(page)).toHaveValue("");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(writes).toEqual([]);
});

test("reload, profile switch, failed save and successful save", async ({ page }) => {
  await body(page).fill("First library");
  await page.route("**/health", r => r.fulfill({ json: { ...HEALTH, dbPath: "/tmp/second.db" } }));
  await page.reload();
  await click(page, "Quick note");
  await expect(body(page)).toHaveValue("");
  await page.route("**/health", r => r.fulfill({ json: HEALTH }));
  await page.route("**/api/notes", r => r.fulfill({ status: 500, json: {} }));
  await page.reload();
  await click(page, "Quick note");
  await expect(body(page)).toHaveValue("First library");
  await click(page, "Save");
  await expect(page.getByRole("dialog").getByRole("alert")).toBeVisible();
  await page.reload();
  await click(page, "Quick note");
  await expect(body(page)).toHaveValue("First library");
  await page.route("**/api/notes", r => r.fulfill({ status: 201, json: { id: "saved" } }));
  await click(page, "Save");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await click(page, "Quick note");
  await expect(body(page)).toHaveValue("");
});

test("storage failure keeps the editor open and saving to the library still works", async ({ page }) => {
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("prism.note-draft.")) throw new DOMException("Full", "QuotaExceededError");
      original.call(this, key, value);
    };
  });
  await body(page).fill("Not yet saved");
  await expect(page.getByRole("alert")).toContainText("Could not keep");
  await page.keyboard.press("Escape");
  await click(page, "Keep draft");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(body(page)).toHaveValue("Not yet saved");
  await page.route("**/api/notes", r => r.fulfill({ status: 201, json: { id: "ok" } }));
  await click(page, "Save");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("a stale window cannot replace or discard another window's draft", async ({ page, context }) => {
  await body(page).fill("First edit");
  const other = await context.newPage();
  await installSidecarMock(other);
  await other.goto("/inbox");
  await click(other, "Quick note");
  await expect(body(other)).toHaveValue("First edit");
  await body(other).fill("Second edit");
  await body(page).fill("Concurrent edit");
  await expect(page.getByRole("alert")).toContainText("Could not keep");
  await click(page, "Close");
  await click(page, "Discard draft");
  await click(page, "Quick note");
  await expect(body(page)).toHaveValue("Second edit");
});
