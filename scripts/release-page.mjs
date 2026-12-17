// Assemble a local, reviewable download directory. No deployment or external assets.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const { version } = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
if (!/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(version)) throw Error("Expected major.minor.patch");
const out = resolve(root, "release", "v" + version);
const reference = resolve(root, "python/build/reference");
const targets = [
  ["macOS", "Apple Silicon · ARM64", "dmg", `Prism_${version}_aarch64.dmg`],
  ["Windows", "x64 · NSIS", "nsis", `Prism_${version}_x64-setup.exe`],
];
await mkdir(out, { recursive: true });
const cards = [];
const packages = [];
for (const [platform, arch, folder, file] of targets) {
  const path = resolve(root, "src-tauri/target/release/bundle", folder, file);
  let details = '<span class="pending">等待平台验收</span>';
  const info = await stat(path).catch((err) => { if (err.code !== "ENOENT") throw err; });
  if (info) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    const sha256 = hash.digest("hex");
    if ((await readFile(path + ".sha256", "utf8")).trim() !== sha256 + "  " + file) {
      throw Error("Installer checksum mismatch: " + file);
    }
    for (const suffix of ["", ".sha256"]) await copyFile(path + suffix, resolve(out, file + suffix));
    packages.push({ file, platform, arch, sha256, bytes: info.size });
    details = `<a download class="button" href="${file}">下载 ${folder === "dmg" ? "DMG" : "EXE"} ↓</a>
      <small>${(info.size/1048576).toFixed(1)} MiB · <a download href="${file}.sha256">SHA-256 校验文件</a></small>
      <code class="digest">${sha256}</code>`;
  }
  cards.push(`<article><h2>${platform}</h2><p>${arch}</p>${details}</article>`);
}
if (!packages.length) throw Error("No matching installer found");
await writeFile(resolve(out, "manifest.json"), JSON.stringify({ version, channel: "candidate", packages }, null, 2));
for (const name of ["openapi.json", "mcp-tools.json"]) {
  const file = resolve(reference, name);
  const spec = JSON.parse(await readFile(file, "utf8"));
  if ((spec.info?.version ?? spec.version) !== version) throw Error("Stale reference: " + name);
  await copyFile(file, resolve(out, name));
}
await copyFile(resolve(root, "public/favicon.svg"), resolve(out, "prism.svg"));
const notices = ["LICENSE", "THIRD_PARTY_NOTICES.md", "THIRD_PARTY_LICENSES.txt"];
for (const name of notices) await copyFile(resolve(reference, name), resolve(out, name));
const docs = {
  MANUAL: "用户手册", TRIAL: "升级与恢复", RELEASE: "版本说明",
  REFERENCE: "MCP 与 HTTP 接口", PRIVACY: "隐私政策草案", TERMS: "服务条款草案",
};
const css = `
:root{color-scheme:light dark;--paper:#f5f7fa;--card:white;--ink:#142439;--soft:#52657d;--line:#d5dfea;--accent:#2e46ad;--on:white}
@media(prefers-color-scheme:dark){:root{--paper:#0e1623;--card:#162233;--ink:#ecf1fb;--soft:#bccae0;--line:#344960;--accent:#acc5ff;--on:#101b39}}
*{box-sizing:border-box}body{background:var(--paper);color:var(--ink);font:16px/1.7 system-ui,sans-serif;margin:0}main{max-width:960px;margin:auto;padding:28px clamp(20px,5vw,60px) 50px}a{color:var(--accent);text-underline-offset:4px}
header,footer{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;color:var(--soft);font-size:14px}
.brand{display:flex;align-items:center;gap:9px;text-decoration:none;font-weight:700;color:var(--ink);font-size:22px}
header{border-bottom:1px solid var(--line);padding-bottom:14px}footer{border-top:1px solid var(--line);padding-top:20px;margin-top:32px}
h1,h2{line-height:1.25;letter-spacing:-.03em}h1{font-size:clamp(30px,5vw,48px);margin:40px 0 16px}h2{font-size:22px;margin:32px 0 12px}
.lead{max-width:43em;color:var(--soft)}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,290px),1fr));gap:16px;margin:26px 0}
article{padding:24px;background:var(--card);border:1px solid var(--line);border-radius:16px;min-width:0}article h2{margin:0}article p{margin:6px 0 18px;color:var(--soft)}
.button,.pending{display:inline-block;padding:10px 18px;font-weight:600;border-radius:10px;text-decoration:none}.button{color:var(--on);background:var(--accent)}.pending{background:var(--paper);color:var(--soft)}
small,.digest{display:block;margin-top:12px;color:var(--soft)}.digest{font-size:12px;overflow-wrap:anywhere}nav{display:flex;gap:12px 24px;flex-wrap:wrap}
code,pre{font:14px/1.6 ui-monospace,monospace;overflow-wrap:anywhere}pre{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px;overflow:auto}li{margin:8px 0}p{overflow-wrap:anywhere}
`;
function page(title, content) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Prism</title><link rel="icon" href="prism.svg"><style>${css}</style><main>
<header><a class="brand" href="index.html"><img src="prism.svg" width="30" alt="">Prism</a><span>试用构建　${version}</span></header>
${content}
<footer><a href="index.html">下载与文档</a><span>本地试用 · 未正式发布</span></footer></main></html>`;
}
// Limited to the headings, lists, code and internal links used in the bundled guides.
const escape = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
function render(markdown) {
  let fence = false, list = "";
  const lines = [];
  const close = () => { if (list) lines.push(`</${list}>`); list = ""; };
  for (const line of markdown.split("\n")) {
    if (line.startsWith("```")) {
      close(); lines.push(fence ? "</code></pre>" : "<pre><code>"); fence = !fence; continue;
    }
    if (fence) { lines.push(escape(line)); continue; }
    const kind = /^\d+\. /.test(line) ? "ol" : line.startsWith("- ") ? "ul" : "";
    if (kind !== list) { close(); if (kind) lines.push(`<${kind}>`); list = kind; }
    if (!line) continue;
    const tag = kind ? "li" : line.startsWith("## ") ? "h2" : line.startsWith("# ") ? "h1" : "p";
    const text = escape(line.replace(/^(?:\d+\.|-|##?) /, ""))
      .replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/\[([^\]]+)\]\(([A-Z]+)\.md\)/g, '<a href="$2.html">$1</a>');
    lines.push(`<${tag}>${text}</${tag}>`);
  }
  close();
  return lines.join("\n");
}
for (const [key,title] of Object.entries(docs)) {
  const md = await readFile(resolve(reference, key + ".md"), "utf8");
  await writeFile(resolve(out, key + ".html"), page(title, render(md)));
}
const links = Object.entries(docs).map(([key,title]) => `<a href="${key}.html">${title}</a>`).join("");
await writeFile(resolve(out, "index.html"), page("本地试用下载", `
<h1>Refract the noise.<br>Illuminate the signal.</h1>
<p class="lead">Prism 是本地优先的个人知识底座。阅读 AI 简报，记录有依据的方法与经验，在应用或 MCP 中按问题查证。</p>
<div class="grid">${cards.join("")}</div>
<p class="lead"><strong>安装前请备份。</strong> 试用包未进行发行签名或公证，不自动更新。请核对来源与校验值，参阅<a href="TRIAL.html">安装与回退指南</a>。</p>
<h2>开始使用</h2><nav>${links}</nav>
<h2>软件许可</h2><nav><a download href="LICENSE">GPL-3.0-or-later</a><a download href="THIRD_PARTY_NOTICES.md">第三方软件声明</a><a download href="THIRD_PARTY_LICENSES.txt">第三方许可与署名</a></nav>
<h2>开发者资源</h2><nav><a download href="openapi.json">OpenAPI</a><a download href="mcp-tools.json">MCP 工具定义</a><a href="manifest.json">构建清单</a></nav>`));
console.log(`Local release preview: ${out}/index.html`);
