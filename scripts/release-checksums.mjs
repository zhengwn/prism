// Emit a portable checksum next to the exact installer for this host/version.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
const { version } = manifest;
const files = {
  "darwin-arm64": `dmg/Prism_${version}_aarch64.dmg`,
  "win32-x64": `nsis/Prism_${version}_x64-setup.exe`,
};
const file = files[`${process.platform}-${process.arch}`];
if (!file) throw new Error("Expected macOS arm64 or Windows x64");
const path = resolve(root, "src-tauri/target/release/bundle", file);
const hash = createHash("sha256");
for await (const chunk of createReadStream(path)) hash.update(chunk);
const digest = hash.digest("hex");
await writeFile(path + ".sha256", `${digest}  ${basename(file)}\n`, "utf8");
console.log(`${digest}  ${path}`);
