// Verify the actual offline handoff, not the source template.
import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";

const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url)));
const root = new URL(`../release/v${version}/`, import.meta.url);
const manifest = JSON.parse(await readFile(new URL("manifest.json", root)));
assert.equal(manifest.version, version);
const notices = ["LICENSE", "THIRD_PARTY_NOTICES.md", "THIRD_PARTY_LICENSES.txt"];
for (const file of notices) {
  assert.deepEqual(await readFile(new URL(file, root)), await readFile(new URL("../" + file, import.meta.url)));
}
const browser = await chromium.launch();
try {
  for (const width of [375, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 840 }, colorScheme: width === 375 ? "dark" : "light" });
    await page.goto(new URL("index.html", root).href);
    assert.equal(await page.locator("article a.button").count(), manifest.packages.length);
    for (const pkg of manifest.packages) {
      assert.equal(await page.locator(`a[download][href="${pkg.file}"]`).count(), 1);
      assert.ok((await page.locator("main").innerText()).includes(pkg.sha256));
    }
    for (const file of notices) assert.equal(await page.locator(`a[download][href="${file}"]`).count(), 1);
    const docs = await page.locator("nav a[href$='.html']").evaluateAll((a) => a.map((link) => link.href));
    assert.equal(docs.length, 6);
    for (const url of [page.url(), ...docs]) {
      await page.goto(url);
      assert.equal(await page.locator("h1").count(), 1);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), url);
      for (const href of await page.locator("a").evaluateAll((a) => a.map((link) => link.href))) {
        assert.ok(href.startsWith(root.href), href);
        await access(new URL(href));
      }
    }
    await page.close();
    console.log(`Verified download manifest, document links and ${width}px layout`);
  }
} finally {
  await browser.close();
}
