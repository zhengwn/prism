import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { installSidecarMock, ITEMS, HEALTH } from "./mock-sidecar";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

for (const lang of ["zh", "en"]) {
  test.describe(`Project library · ${lang}`, () => {
    const zh = lang === "zh";
    test.use({ locale: zh ? "zh-CN" : "en-US", viewport: { width: zh ? 1220 : 1340, height: 780 }, timezoneId: "UTC" });

    test("traces a practical method to the passage, then reads a project record", async ({ page }) => {
      await installSidecarMock(page);
      await page.route("http://127.0.0.1:8765/health", r => r.fulfill({ json: { ...HEALTH, version } }));
      await page.emulateMedia({ colorScheme: "light" });
      const time = "2026-12-15T09:30:00Z";
      const question = zh ? "如何避免网络重试产生重复订单？" : "How can we retry an order without creating a duplicate?";
      const article = zh ? "订单服务的重试与恢复" : "Retrying an order after a timeout";
      const title = zh ? "用稳定的请求编号识别重试" : "Keep the same request ID across retries";
      const quote = zh ? "服务端保存请求编号与订单的对应关系。再次收到同一编号时，直接返回已有订单。" :
        "The server stores the request ID alongside the order. A second request with that ID returns the existing order.";
      const claim = zh ? "首次提交前生成唯一编号。网络超时后重试，沿用同一编号。" :
        "Generate a unique ID before submitting the order. Reuse it if the request times out.";
      const source = zh ? "工程手记" : "Engineering Notes";
      const unit = {
        id: "retry", itemId: "item_1", title, problem: question, claim, quote, kind: "method",
        articleTitle: article, sourceName: source, state: "confirmed", revision: 2, updatedAt: time,
        conditions: zh ? "同一次操作，订单内容保持不变。" : "The order contents must stay the same.",
        limitations: zh ? "编号过期后，需要先查询订单状态。" : "Check the order status after the ID expires.",
      };
      const content = zh ? "用户点击提交后，客户端可能在收到响应之前断开连接。此时无法仅凭超时判断订单是否已创建。" :
        "A client can lose its connection before receiving a response. A timeout alone cannot tell us whether the order exists.";
      const detail = { ...ITEMS[0], status: "read", title: article, titleZh: article, titleEn: article,
        author: source, publishedAt: time, sourceName: source, summary: claim, summaryEn: claim, summaryZh: claim,
        content: [content, quote, unit.limitations].join("\n\n"), keyPoints: [], keyPointsZh: [],
        tags: ["API", "HTTP"], tagsZh: ["API", "HTTP"] };
      await page.route("**/api/items/item_1", r => r.fulfill({ json: detail }));
      await page.route("**/api/units**", r => r.fulfill({ json: r.request().url().endsWith("/problems")
        ? [{ problem: question, confirmed: 1, candidates: 0 }] : [unit] }));
      await page.goto("/knowledge");
      await page.getByRole("combobox").first().selectOption(question);
      await page.getByTestId("unit-locate").click();
      await expect(page.locator("aside mark")).toHaveText(quote);
      const capture = async (name: string) => {
        if (process.env.PRISM_SCREENSHOTS === "1") {
          await expect(page.getByText(version, { exact: true })).toBeVisible();
          await page.mouse.move(0, 0);
          await page.screenshot({ path: `docs/screenshots/${name}-${lang}.png`, animations: "disabled" });
        }
      };
      await capture("knowledge");
      await page.route("**/api/agents", r => r.fulfill({ json: { projects: [{ id: "p", name: "Atlas" }], grants: [] } }));
      await page.route("**/api/agent-records**", r => r.fulfill({ json: [{
        id: "sample", projectId: "p", agentId: "1ae432bf", author: "Build Agent", mode: "pending",
        createdAt: time, reviewedAt: time, confirmedAt: time, state: "accepted", revision: 2, editedAt: time,
        content: {
          task: zh ? "验证桌面安装包能否在新设备上启动" : "Check that the desktop app starts on a clean device",
          body: zh ? "本机能启动，但另一台没有开发工具的电脑缺少运行时。" : "The build worked locally but depended on a runtime missing on the test device.",
          attempts: zh ? "重新构建前端后，后台服务仍然无法启动。" : "Rebuilding the UI alone did not fix the background service.",
          method: zh ? "将运行时和后台服务一起打包，在隔离环境安装并检查健康接口。" : "Bundle the runtime with the service. Install in isolation and check local health.",
          result: zh ? "离线启动成功，退出后端口已释放。" : "The app started offline and released its port on exit.",
          verification: "macOS · Apple Silicon", limitations: zh ? "Windows 仍需单独验证。" : "Windows has not been tested yet.",
        },
      }] }));
      await page.emulateMedia({ colorScheme: "dark" });
      await page.reload();
      await page.getByRole("button", { name: zh ? "Agent 记录" : "Agent records" }).click();
      await expect(page.getByText("macOS · Apple Silicon")).toBeVisible();
      await expect(page.locator("html")).toHaveClass(/dark/);
      await capture("project");
    });
  });
}

test("video details make no player request until explicitly loaded", async ({ page }) => {
  await installSidecarMock(page);
  const video = { ...ITEMS[0], url: "https://youtu.be/a0Bc_DEF123", status: "read", contentType: "video" };
  await page.route("**/api/items/item_1", r => r.fulfill({ json: video }));
  const requests: string[] = [];
  await page.route("https://www.youtube-nocookie.com/**", r => {
    requests.push(r.request().url());
    return r.fulfill({ contentType: "text/html", body: "<title>Offline fixture</title>" });
  });
  await page.goto("/inbox");
  await page.getByText(video.titleEn).click();
  await expect(page.getByRole("button", { name: "Load player" })).toBeVisible();
  await expect(page.locator("iframe")).toHaveCount(0);
  expect(requests).toHaveLength(0);
  await page.getByRole("button", { name: "Load player" }).click();
  await expect.poll(() => requests.length).toBe(1);
  await page.getByRole("button", { name: "Close player" }).click();
  await expect(page.locator("iframe")).toHaveCount(0);
});
